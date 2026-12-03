/**
 * Lado do HEARTBEAT: transforma as consultas que ele já fez em contagem e intenção de pausa.
 * Não consulta a UazAPI, não chama a Meta, não envia mensagem. Só grava no banco.
 */
import type { GuardConfig } from "./config.ts";
import { resolveMapping } from "./match.ts";
import { nextStreak, type Observation } from "./streak.ts";
import type { GuardStore, Intent, IntentStatus, Settings } from "./types.ts";

export interface Sweep {
  /** instâncias que responderam / que falharam na varredura principal do heartbeat */
  ok: number;
  failed: number;
  /** conexões que passaram de CONNECTED para desconexão explícita nesta varredura */
  newlyDisconnected: { organization_id: string; connection_id: string }[];
}

export const UNHEALTHY_MIN_SAMPLE = 5;
export const UNHEALTHY_RATIO = 0.5;
export const UNHEALTHY_HOLD_MS = 10 * 60_000;
/** Queda que só chega às 4 confirmações muito depois de começar é passivo, não evento novo. */
export const MAX_EPISODE_AGE_MS = 60 * 60_000;

export interface RecordDeps {
  store: GuardStore;
  config: GuardConfig;
  now: () => Date;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export async function recordGuardObservations(deps: RecordDeps, observations: Observation[], sweep: Sweep | null): Promise<void> {
  if (!deps.config.enabled) return;
  for (const orgId of await deps.store.listOrganizations()) {
    const settings = await deps.store.getSettings(orgId);
    if (!settings) continue; // organização não habilitada
    await recordForOrg(deps, settings, observations.filter((o) => o.organization_id === orgId), sweep);
  }
}

async function recordForOrg(deps: RecordDeps, settings: Settings, observations: Observation[], sweep: Sweep | null): Promise<void> {
  const { store, config } = deps;
  const orgId = settings.organization_id;
  const now = deps.now();
  const patch: Partial<Settings> = { last_heartbeat_at: now.toISOString() };

  const total = sweep ? sweep.ok + sweep.failed : 0;
  if (sweep && total >= UNHEALTHY_MIN_SAMPLE && sweep.failed / total >= UNHEALTHY_RATIO) {
    patch.uazapi_unhealthy_until = new Date(now.getTime() + UNHEALTHY_HOLD_MS).toISOString();
    deps.log("uazapi_unhealthy", { failed: sweep.failed, total });
  }

  // disjuntor ANTES de criar qualquer intenção
  const down = new Set(await store.recentDisconnects(orgId, new Date(now.getTime() - config.massWindowMs)));
  for (const n of sweep?.newlyDisconnected ?? []) if (n.organization_id === orgId) down.add(n.connection_id);
  let tripped = !!settings.breaker_tripped_at;
  if (!tripped && down.size >= config.massThreshold) {
    tripped = true;
    patch.breaker_tripped_at = now.toISOString();
    patch.breaker_reason = `${down.size} chips distintos em ${config.massWindowMs / 60_000} min`;
    deps.log("circuit_breaker_tripped", { chips: down.size });
    for (const i of await store.listIntentsByStatus(orgId, ["pending"])) {
      if (!i.approved_at) await store.updateIntent(i, { status: "held", status_reason: "circuit_breaker" });
    }
    if (!config.dryRun || config.notifyInDryRun) await store.enqueueNotification({
      organization_id: orgId,
      kind: "circuit_breaker",
      dedupe_key: `breaker:${orgId}:${now.toISOString()}`,
      message: `🛑 *Pausa automática suspensa*\n${patch.breaker_reason}. Nenhuma nova pausa será feita até a revisão manual.`,
    });
  }
  await store.patchSettings(orgId, patch);

  for (const obs of observations) {
    const episode = await store.latestEpisode(obs.connection_id);
    const prev = await store.getStreak(obs.connection_id);
    const next = nextStreak(prev, obs, episode?.id ?? null);
    if (next !== prev) await store.saveStreak(next);

    if (obs.kind === "connected") {
      for (const i of await store.openIntents(obs.connection_id)) {
        // intenção que já pausou algo vira "recovered" (o executor avisa); as demais são canceladas
        const acted = (await store.listActions(i.id)).some((a) => a.write_sent || a.result === "dry_run");
        await store.updateIntent(i, {
          status: acted ? "recovered" : "cancelled",
          status_reason: "reconnected",
          next_attempt_at: acted ? now.toISOString() : null,
        });
        deps.log("intent_closed_on_reconnect", { connection_id: obs.connection_id, intent: i.id, acted });
      }
      continue;
    }

    if (obs.kind !== "disconnected" || next.streak < config.confirmations) continue;
    if (!episode || episode.state === "closed") continue;

    const open = await store.openIntents(obs.connection_id);
    const existing = open.find((i) => i.episode_id === episode.id && i.generation === next.generation && i.dry_run === config.dryRun);
    if (existing) continue;

    const instances = await store.listInstances(orgId);
    const mapping = resolveMapping(obs.connection_id, await store.listChipCodes(orgId), instances);
    // não vira pausa automática: queda anterior à ativação, já simulada antes de ligar o modo real, ou antiga
    const backlog = !settings.activated_at || Date.parse(episode.suspected_at) < Date.parse(settings.activated_at) ||
      (!config.dryRun && open.some((i) => i.dry_run && i.episode_id === episode.id)) ||
      obs.at.getTime() - Date.parse(episode.suspected_at) > MAX_EPISODE_AGE_MS;
    let status: IntentStatus = "pending";
    let reason: string | null = null;
    if (!mapping.ok) { status = "blocked"; reason = mapping.reason; }
    else if (backlog) { status = "held"; reason = "backlog"; }
    else if (tripped) { status = "held"; reason = "circuit_breaker"; }

    const { created, intent } = await store.createIntent({
      organization_id: orgId,
      connection_id: obs.connection_id,
      ad_code: mapping.ok ? mapping.code : null,
      episode_id: episode.id,
      generation: next.generation,
      dry_run: config.dryRun,
      status,
      status_reason: reason,
      next_attempt_at: status === "pending" ? now.toISOString() : null,
    });
    if (!created) continue;
    deps.log("intent_created", { connection_id: obs.connection_id, intent: (intent as Intent).id, status, reason });
    if (status === "blocked" && (!config.dryRun || config.notifyInDryRun)) {
      const name = instances.find((i) => i.id === obs.connection_id)?.name ?? obs.connection_id;
      await store.enqueueNotification({
        organization_id: orgId,
        kind: "ambiguous_mapping",
        dedupe_key: `ambiguous:${episode.id}:${config.dryRun}`,
        message: `⚠️ *Chip desconectado sem vínculo seguro com campanhas*\n${name}: ${reason}. Nada foi pausado.`,
      });
    }
  }
}
