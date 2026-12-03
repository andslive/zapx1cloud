/**
 * Lado do HEARTBEAT: transforma as respostas que ele já obteve em contagem e intenção de pausa.
 * Não consulta a UazAPI, não chama a Meta, não envia mensagem. Só grava no banco.
 */
import type { GuardConfig } from "./config.ts";
import { resolveMapping } from "./match.ts";
import { isFreshOutage, nextStreak, type Observation, type Streak } from "./streak.ts";
import type { GuardStore, Intent, IntentStatus, Notification, Settings } from "./types.ts";

export interface RecordDeps {
  store: GuardStore;
  config: GuardConfig;
  now: () => Date;
  log: (event: string, fields: Record<string, unknown>) => void;
  newId?: () => string;
}

export const HEALTH_MIN_SAMPLE = 5;
export const HEALTH_RATIO = 0.5;
const HALF_HOUR = 30 * 60_000;

export async function recordGuardObservations(deps: RecordDeps, observations: Observation[]): Promise<void> {
  if (!deps.config.enabled) return;
  for (const orgId of await deps.store.listOrganizations()) {
    const settings = await deps.store.getSettings(orgId);
    if (!settings) continue; // organização não habilitada
    const mine = observations.filter((o) => o.organization_id === orgId);
    if (mine.length) await recordForOrg(deps, settings, mine);
  }
}

async function recordForOrg(deps: RecordDeps, settings: Settings, observations: Observation[]): Promise<void> {
  const { store, config } = deps;
  const orgId = settings.organization_id;
  const now = deps.now();
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const notify = (n: Omit<Notification, "organization_id">) =>
    !config.dryRun || config.notifyInDryRun ? store.enqueueNotification({ organization_id: orgId, ...n }) : Promise.resolve(false);

  const streaks = new Map((await store.listStreaks(orgId)).map((s) => [s.connection_id, s]));
  const changed: Streak[] = [];
  const applied: Observation[] = [];
  let watched = 0, lost = 0;
  for (const obs of observations) {
    const prev = streaks.get(obs.connection_id) ?? null;
    const next = nextStreak(prev, obs, config.confirmations, newId);
    // saúde da UazAPI: só entre os que estavam conectados
    if (prev?.armed_at && !prev.outage_started_at) {
      watched++;
      if (obs.kind === "inconclusive") lost++;
    }
    if (next === prev) continue;
    streaks.set(obs.connection_id, next);
    changed.push(next);
    applied.push(obs);
  }
  await store.saveStreaks(changed);
  await store.patchSettings(orgId, { last_heartbeat_at: now.toISOString() });

  const open = await store.listOpenIntents(orgId);
  let instances: Awaited<ReturnType<GuardStore["listInstances"]>> | null = null;
  let codes: Awaited<ReturnType<GuardStore["listChipCodes"]>> | null = null;

  for (const obs of applied) {
    const streak = streaks.get(obs.connection_id)!;
    const mine = open.filter((i) => i.connection_id === obs.connection_id);

    if (obs.kind === "connected") {
      for (const i of mine) {
        // real: sempre avisa a reconexão; simulação: só se houve plano
        const acted = !i.dry_run || (await store.listActions(i.id)).length > 0;
        await store.updateIntent(i, {
          status: acted ? "recovered" : "cancelled", status_reason: "reconnected",
          next_attempt_at: acted ? now.toISOString() : null,
        });
        deps.log("intent_closed_on_reconnect", { connection_id: obs.connection_id, intent: i.id });
      }
      continue;
    }

    if (!streak.confirmed_at || streak.stale || !streak.down_id) continue;
    const existing = mine.find((i) => i.episode_id === streak.down_id && i.dry_run === config.dryRun);
    if (existing && existing.status !== "blocked") continue;

    instances ??= await store.listInstances(orgId);
    codes ??= await store.listChipCodes(orgId);
    const mapping = resolveMapping(obs.connection_id, codes, instances, connectedNow(streaks, now, config));
    // já simulada antes de ligar o modo real = passivo: não vira pausa em lote
    const simulated = !config.dryRun && mine.some((i) => i.dry_run && i.episode_id === streak.down_id);
    let status: IntentStatus = "pending";
    let reason: string | null = null;
    if (!mapping.ok) { status = "blocked"; reason = mapping.reason; }
    else if (!isFreshOutage(streak, settings.activated_at) || simulated) { status = "held"; reason = "backlog"; }

    let intent: Intent;
    if (existing) {
      if (status === "blocked") continue; // continua sem vínculo seguro
      const updated = await store.updateIntent(existing, {
        status, status_reason: reason, ad_code: mapping.ok ? mapping.code : null,
        next_attempt_at: status === "pending" ? now.toISOString() : null,
      });
      if (!updated) continue;
      intent = updated;
    } else {
      const r = await store.createIntent({
        organization_id: orgId, connection_id: obs.connection_id, ad_code: mapping.ok ? mapping.code : null,
        episode_id: streak.down_id, dry_run: config.dryRun, status, status_reason: reason,
        next_attempt_at: status === "pending" ? now.toISOString() : null,
      });
      if (!r.created) continue;
      intent = r.intent;
    }
    deps.log("intent", { connection_id: obs.connection_id, intent: intent.id, status, reason });
    // passivo da ativação é revisado pelo inventário; queda vista acontecendo e não executada é alerta
    if (status !== "pending" && streak.armed_at) {
      const name = instances.find((i) => i.id === obs.connection_id)?.name ?? obs.connection_id;
      await notify({
        kind: status === "blocked" ? "ambiguous_mapping" : "held",
        dedupe_key: `${status}:${streak.down_id}:${config.dryRun}`,
        message: `🚨 *CRÍTICO: chip desconectado e NÃO protegido*\n${name}: ${reason}. Campanhas dele podem estar gastando; revise agora.`,
      });
    }
  }

  const since = now.getTime() - config.massWindowMs;
  const mass = [...streaks.values()].filter((s) => s.confirmed_at && s.armed_at && Date.parse(s.confirmed_at) >= since).length;
  if (mass >= config.massThreshold) {
    deps.log("mass_disconnect", { chips: mass });
    await notify({
      kind: "mass_disconnect", dedupe_key: `mass:${orgId}:${Math.floor(now.getTime() / HALF_HOUR)}`,
      message: `🚨 *Queda simultânea de ${mass} chips*\nAs pausas seguem normalmente. Confira se não é falha da UazAPI.`,
    });
  }
  if (watched >= HEALTH_MIN_SAMPLE && lost / watched >= HEALTH_RATIO) {
    deps.log("uazapi_unhealthy", { lost, watched });
    await notify({
      kind: "uazapi_unhealthy", dedupe_key: `health:${orgId}:${Math.floor(now.getTime() / HALF_HOUR)}`,
      message: `⚠️ *UazAPI instável* (${lost} de ${watched} consultas sem resposta válida). Quedas novas podem demorar a ser confirmadas.`,
    });
  }
}

/** Conexões que o próprio guard viu conectadas há pouco (não depende do cadastro, que erra em respostas inconclusivas). */
export function connectedNow(streaks: Map<string, Streak>, now: Date, config: GuardConfig): Set<string> {
  return new Set([...streaks.values()]
    .filter((s) => !s.outage_started_at && s.armed_at && now.getTime() - Date.parse(s.armed_at) <= config.maxEvidenceAgeMs)
    .map((s) => s.connection_id));
}
