/**
 * Lado do HEARTBEAT: transforma as respostas que ele já obteve em contagem e intenção de pausa.
 * Não consulta a UazAPI, não chama a Meta, não envia mensagem. Só grava no banco.
 */
import type { GuardConfig } from "./config.ts";
import { resolveMapping } from "./match.ts";
import { activationCutoff, isFreshOutage, nextStreak, type Observation, type Streak } from "./streak.ts";
import type { GuardStore, IntentStatus, Notification, Settings } from "./types.ts";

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
/** execuções sobrepostas são poucas; o que sobrar depois disto é reobservado no próximo tick */
const CAS_ATTEMPTS = 5;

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

  // compare-and-set: relê e recalcula o que outra execução gravou no meio. Só o que o banco ACEITOU gera efeito.
  let streaks = new Map<string, Streak>();
  let queue = observations;
  const applied: Observation[] = [];
  let watched = 0, lost = 0;
  for (let attempt = 0; attempt < CAS_ATTEMPTS && queue.length; attempt++) {
    streaks = new Map((await store.listStreaks(orgId)).map((s) => [s.connection_id, s]));
    const changed = new Map<string, { row: Streak; obs: Observation; wasArmed: boolean }>();
    for (const obs of queue) {
      const prev = streaks.get(obs.connection_id) ?? null;
      const next = nextStreak(prev, obs, config.confirmations, newId);
      if (next !== prev) changed.set(obs.connection_id, { row: next, obs, wasArmed: !!prev?.armed_at && !prev.outage_started_at });
    }
    const saved = new Set(await store.saveStreaks([...changed.values()].map((c) => c.row)));
    queue = [];
    for (const [id, c] of changed) {
      if (!saved.has(id)) { queue.push(c.obs); continue; }
      streaks.set(id, c.row);
      applied.push(c.obs);
      // saúde da UazAPI: só entre os que estavam conectados
      if (c.wasArmed) {
        watched++;
        if (c.obs.kind === "inconclusive") lost++;
      }
    }
  }
  if (queue.length) deps.log("streak_conflict", { organization_id: orgId, dropped: queue.length });
  if (!applied.length) return; // nada novo: nem o horário do heartbeat avança
  await store.touchHeartbeat(orgId, new Date(Math.max(...applied.map((o) => o.at.getTime()))));

  const open = await store.listOpenIntents(orgId);
  let instances: Awaited<ReturnType<GuardStore["listInstances"]>> | null = null;
  let codes: Awaited<ReturnType<GuardStore["listChipCodes"]>> | null = null;

  for (const obs of applied) {
    const streak = streaks.get(obs.connection_id)!;
    const mine = open.filter((i) => i.connection_id === obs.connection_id);

    if (obs.kind === "connected") {
      for (const i of mine) {
        const status = await store.closeOnReconnect(i.id, now);
        if (status) deps.log("intent_closed_on_reconnect", { connection_id: obs.connection_id, intent: i.id, status });
      }
      continue;
    }

    // credencial recusada não é queda, mas o chip deixou de ser monitorado: avisa uma vez por dia
    if (obs.kind === "inconclusive" && obs.detail.startsWith("http_401") && streak.armed_at && !streak.confirmed_at) {
      instances ??= await store.listInstances(orgId);
      const name = instances.find((i) => i.id === obs.connection_id)?.name ?? obs.connection_id;
      await notify({
        kind: "monitoring_unavailable", dedupe_key: `auth:${obs.connection_id}:${now.toISOString().slice(0, 10)}`,
        message: `⚠️ *Monitoramento indisponível: ${name}*\nA UazAPI recusou a credencial (401). Isso não conta como queda e as campanhas deste chip não serão pausadas. Confira a instância.`,
      });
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
    else if (!isFreshOutage(streak, activationCutoff(settings, config.dryRun)) || simulated) { status = "held"; reason = "backlog"; }
    if (existing && status === "blocked") continue; // continua sem vínculo seguro

    // o banco confere, com a contagem travada, se esta ainda é a queda atual
    const intent = await store.openIntent({
      organization_id: orgId, connection_id: obs.connection_id, ad_code: mapping.ok ? mapping.code : null,
      episode_id: streak.down_id, dry_run: config.dryRun, status, status_reason: reason,
      next_attempt_at: status === "pending" ? now.toISOString() : null,
    });
    if (!intent) continue;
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
