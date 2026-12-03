/**
 * Executor de pausa, separado do heartbeat. Só age sobre intenções registradas por ele e revalida a
 * evidência antes de cada escrita. Pausa primeiro as campanhas (interrompe o gasto), depois os conjuntos.
 * Nunca ativa nada.
 */
import type { GuardConfig } from "./config.ts";
import { campaignCodes, resolveMapping } from "./match.ts";
import { MetaError, type MetaClient, type MetaObject } from "./meta-client.ts";
import type { Action, AdAccount, CampaignLink, GuardStore, Intent, NewAction, Settings } from "./types.ts";

export const LEASE_MS = 3 * 60_000;
const MIN = 60_000;
const RETRY_BACKOFF_MS = [MIN, 2 * MIN, 4 * MIN, 8 * MIN, 16 * MIN];

export interface ExecutorDeps {
  store: GuardStore;
  config: GuardConfig;
  now: () => Date;
  runId: string;
  createClient: (token: string, allowWrites: boolean) => MetaClient;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export interface RunSummary {
  processed: number;
  writes: number;
  plan: Action[];
  skipped: { intent: string; reason: string }[];
}

type Verdict = { go: true } | { go: false; status?: Intent["status"]; reason: string };

/** A queda ainda é verdadeira e recente? Chamado antes de cada escrita e de cada retry. */
async function revalidate(deps: ExecutorDeps, intent: Intent): Promise<Verdict> {
  const { store, config } = deps;
  const now = deps.now().getTime();
  const settings: Settings | null = await store.getSettings(intent.organization_id);
  if (!settings) return { go: false, reason: "organization_disabled" };
  if (!settings.last_heartbeat_at || now - Date.parse(settings.last_heartbeat_at) > config.maxEvidenceAgeMs) {
    return { go: false, reason: "heartbeat_stale" };
  }
  if (settings.uazapi_unhealthy_until && Date.parse(settings.uazapi_unhealthy_until) > now) {
    return { go: false, reason: "uazapi_unhealthy" };
  }
  // enforcing = já aprovada pelo fluxo antes do disparo; o disjuntor suspende NOVAS pausas
  if (settings.breaker_tripped_at && intent.status !== "enforcing") {
    const approvedAfter = intent.approved_at && Date.parse(intent.approved_at) > Date.parse(settings.breaker_tripped_at);
    if (!approvedAfter) return { go: false, status: "held", reason: "circuit_breaker" };
  }
  const streak = await store.getStreak(intent.connection_id);
  if (!streak || streak.generation !== intent.generation) return { go: false, status: "cancelled", reason: "reconnected" };
  const episode = await store.getEpisode(intent.episode_id);
  if (!episode || episode.state === "closed") return { go: false, status: "cancelled", reason: "episode_closed" };
  if (episode.recovered_since) return { go: false, reason: "recovering" };
  // já em reforço: basta a última resposta válida ser desconexão e recente
  const enough = intent.status === "enforcing" ? streak.streak >= 1 : streak.streak >= config.confirmations;
  if (!enough) return { go: false, reason: "sequence_interrupted" };
  if (!streak.last_disconnect_at || now - Date.parse(streak.last_disconnect_at) > config.maxEvidenceAgeMs) {
    return { go: false, reason: "evidence_stale" };
  }
  const instances = await store.listInstances(intent.organization_id);
  // o webhook pode ter visto a reconexão antes da próxima consulta do episódio
  if (instances.find((i) => i.id === intent.connection_id)?.last_real_whatsapp_state === "CONNECTED") {
    return { go: false, reason: "instance_reports_connected" };
  }
  const mapping = resolveMapping(intent.connection_id, await store.listChipCodes(intent.organization_id), instances);
  if (!mapping.ok) return { go: false, status: "blocked", reason: mapping.reason };
  if (mapping.code !== intent.ad_code) return { go: false, status: "blocked", reason: "code_changed" };
  return { go: true };
}

interface Account extends AdAccount {
  client: MetaClient;
  campaigns?: MetaObject[];
  stopped?: boolean;
}

interface Target {
  account: Account;
  campaignId: string;
  name: string;
  source: "name" | "manual";
}

interface Ctx {
  deps: ExecutorDeps;
  intent: Intent;
  connectionName: string;
  actions: Action[];
  summary: RunSummary;
  retryAt: number | null;
  halted: boolean;
}

const backoff = (attempts: number) => RETRY_BACKOFF_MS[Math.min(Math.max(attempts, 1) - 1, RETRY_BACKOFF_MS.length - 1)];
const later = (ctx: Ctx, ms: number) => {
  const at = ctx.deps.now().getTime() + ms;
  ctx.retryAt = ctx.retryAt === null ? at : Math.min(ctx.retryAt, at);
};

async function notify(ctx: Ctx, kind: string, key: string, message: string) {
  if (ctx.intent.dry_run && !ctx.deps.config.notifyInDryRun) return;
  await ctx.deps.store.enqueueNotification({
    organization_id: ctx.intent.organization_id,
    kind,
    dedupe_key: ctx.intent.dry_run ? `dry:${key}` : key,
    message: ctx.intent.dry_run ? `🧪 *SIMULAÇÃO* (nada foi alterado)\n${message}` : message,
  });
}

async function accountError(ctx: Ctx, account: Account, e: unknown) {
  const err = e instanceof MetaError ? e : new MetaError("other", "unexpected");
  ctx.deps.log("meta_error", { account: account.ad_account_id, kind: err.kind, code: err.code, intent: ctx.intent.id });
  const hour = ctx.deps.now().toISOString().slice(0, 13);
  if (err.kind === "token") {
    account.stopped = true;
    later(ctx, 15 * MIN);
    await notify(ctx, "token_invalid", `token:${account.ad_account_id}:${hour}`, `🔑 *Token da Meta inválido ou expirado*\nConta ${account.name}. A pausa automática não está funcionando.`);
    return;
  }
  if (err.kind === "rate_limit") {
    account.stopped = true;
    later(ctx, err.retryAfterMs ?? backoff(ctx.intent.attempts + 1));
    return;
  }
  later(ctx, err.retryAfterMs ?? backoff(ctx.intent.attempts + 1));
  await notify(ctx, "meta_failure", `meta:${account.ad_account_id}:${err.code}:${hour}`, `❌ *Falha na Meta* (conta ${account.name}, ${err.code}). Chip ${ctx.connectionName}: nova tentativa programada.`);
}

function latestFor(ctx: Ctx, objectId: string): Action | undefined {
  return ctx.actions.filter((a) => a.object_id === objectId).sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1);
}

function replace(ctx: Ctx, a: Action) {
  const i = ctx.actions.findIndex((x) => x.id === a.id);
  if (i >= 0) ctx.actions[i] = a;
  else ctx.actions.push(a);
}

/** Registra o objeto ANTES de escrever, preservando o status original. Devolve null se não há o que fazer. */
async function plan(
  ctx: Ctx,
  account: Account,
  obj: { type: "campaign" | "adset"; id: string; name: string; campaignId: string; statusBefore: string; source: "name" | "manual" },
): Promise<Action | null> {
  const { deps, intent } = ctx;
  const previous = latestFor(ctx, obj.id);
  if (previous && ["planned", "retry", "unconfirmed"].includes(previous.result)) return previous;
  if (previous && (previous.result === "failed" || previous.result === "conflict")) return null;
  if (previous && intent.dry_run) return null;

  let kind: "pause" | "repause" = "pause";
  if (previous && previous.result === "paused") {
    // alguém reativou o que a automação pausou
    kind = "repause";
    const since = deps.now().getTime() - deps.config.conflictWindowMs;
    const repeats = ctx.actions.filter((a) => a.object_id === obj.id && a.kind === "repause" && Date.parse(a.created_at) >= since).length;
    const conflict = repeats >= deps.config.conflictCount;
    await notify(
      ctx,
      conflict ? "conflict" : "reactivation",
      conflict ? `conflict:${intent.id}:${obj.id}` : `reactivation:${intent.id}:${Math.floor(deps.now().getTime() / (30 * MIN))}`,
      conflict
        ? `🚨 *CRÍTICO: disputa com outra automação*\n"${obj.name}" foi reativada ${repeats + 1} vezes com o chip ${ctx.connectionName} desconectado. A automação PAROU de pausar este item: revise manualmente (ele pode estar gastando).`
        : `🔁 *Reativação com chip desconectado*\n"${obj.name}" (chip ${ctx.connectionName}) foi reativada e será pausada novamente.`,
    );
    if (conflict) {
      replace(ctx, await deps.store.updateAction(previous.id, { result: "conflict" }));
      return null;
    }
  }

  const cycle = ctx.actions.filter((a) => a.object_id === obj.id).length;
  const action: NewAction = {
    intent_id: intent.id,
    organization_id: intent.organization_id,
    connection_id: intent.connection_id,
    ad_code: intent.ad_code!,
    episode_id: intent.episode_id,
    ad_account_id: account.ad_account_id,
    campaign_id: obj.campaignId,
    adset_id: obj.type === "adset" ? obj.id : null,
    object_type: obj.type,
    object_id: obj.id,
    object_name: obj.name,
    kind,
    status_before: obj.statusBefore,
    status_requested: "PAUSED",
    status_confirmed: null,
    reason: "CHIP_DISCONNECTED",
    result: intent.dry_run ? "dry_run" : "planned",
    attempts: 0,
    write_sent: false,
    error_code: null,
    idempotency_key: `${intent.id}:${obj.id}:${cycle}`,
    association_source: obj.source,
    run_id: deps.runId,
    dry_run: intent.dry_run,
    created_at: deps.now().toISOString(),
    confirmed_at: null,
  };
  const saved = await deps.store.createAction(action);
  replace(ctx, saved);
  if (intent.dry_run) ctx.summary.plan.push(saved);
  return saved;
}

async function execute(ctx: Ctx, account: Account, action: Action): Promise<void> {
  const { deps, intent } = ctx;
  if (intent.dry_run || deps.config.dryRun || account.stopped || ctx.halted) return;
  if (ctx.summary.writes >= deps.config.maxWritesPerRun) { later(ctx, MIN); return; }

  const verdict = await revalidate(deps, ctx.intent);
  if (!verdict.go) {
    ctx.halted = true;
    ctx.summary.skipped.push({ intent: intent.id, reason: verdict.reason });
    later(ctx, MIN);
    return;
  }

  const attempts = action.attempts + 1;
  try {
    const before = (await account.client.getObjects([action.object_id]))[action.object_id];
    if (!before) throw new MetaError("other", "object_not_found");
    if (before.status !== "ACTIVE") {
      // pausado por nós numa tentativa sem resposta × pausado por outra pessoa antes de escrevermos
      const ours = action.write_sent && before.status === "PAUSED";
      replace(ctx, await deps.store.updateAction(action.id, {
        result: ours ? "paused" : "already_paused",
        status_confirmed: before.status,
        confirmed_at: deps.now().toISOString(),
        error_code: null,
      }));
      return;
    }
    // a leitura levou tempo: confirma de novo a queda imediatamente antes de escrever
    const still = await revalidate(deps, ctx.intent);
    if (!still.go) {
      ctx.halted = true;
      ctx.summary.skipped.push({ intent: intent.id, reason: still.reason });
      later(ctx, MIN);
      return;
    }
    replace(ctx, await deps.store.updateAction(action.id, { attempts, write_sent: true }));
    ctx.summary.writes++;
    await account.client.pause(action.object_id);
    const after = (await account.client.getObjects([action.object_id]))[action.object_id];
    if (after?.status === "PAUSED") {
      replace(ctx, await deps.store.updateAction(action.id, {
        result: "paused", status_confirmed: "PAUSED", confirmed_at: deps.now().toISOString(), error_code: null,
      }));
    } else {
      throw new MetaError("transient", "not_confirmed");
    }
  } catch (e) {
    const err = e instanceof MetaError ? e : new MetaError("other", "unexpected");
    const limited = err.kind === "rate_limit" || err.kind === "token";
    const exhausted = !limited && attempts >= deps.config.maxAttempts;
    replace(ctx, await deps.store.updateAction(action.id, {
      result: exhausted ? "failed" : err.code === "not_confirmed" ? "unconfirmed" : "retry",
      attempts: limited ? action.attempts : attempts,
      error_code: err.code,
    }));
    await accountError(ctx, account, err);
  }
}

async function matchedCampaigns(ctx: Ctx, account: Account, links: CampaignLink[]) {
  const { deps, intent } = ctx;
  account.campaigns ??= await account.client.listCampaigns(account.ad_account_id);
  const out: { campaign: MetaObject; source: "name" | "manual" }[] = [];
  for (const c of account.campaigns) {
    const { codes, suspicious } = campaignCodes(c.name ?? "");
    const link = links.find((l) => l.campaign_id === c.id);
    const mine = intent.ad_code!;
    const byName = codes.includes(mine);
    const lookalike = suspicious.some((s) => s.replace(/\D+$/, "") === mine);
    const linkedHere = link?.connection_id === intent.connection_id;
    if (!byName && !lookalike && !linkedHere) continue;

    let blocked: string | null = null;
    if (link?.status === "blocked") blocked = "link_blocked";
    else if (link?.source === "manual") {
      if (!linkedHere) continue; // vínculo manual com outro chip prevalece
    } else if (codes.length > 1 || (codes.length === 1 && suspicious.length > 0)) blocked = "multiple_codes";
    else if (!byName) blocked = linkedHere ? "name_changed_since_link" : "suspicious_code";
    else if (link && !linkedHere && link.ad_code !== mine) blocked = "linked_to_another_chip";

    if (blocked) {
      await notify(ctx, "ambiguous_mapping", `ambiguous:${c.id}:${blocked}:${intent.episode_id}`, `⚠️ *Campanha não pausada (revisão manual)*\n"${c.name}" — ${blocked}.`);
      continue;
    }
    const source = link?.source === "manual" ? "manual" : "name";
    if (source === "name" && !intent.dry_run) {
      await deps.store.saveLink(intent.organization_id, {
        ad_account_id: account.ad_account_id, campaign_id: c.id, connection_id: intent.connection_id,
        ad_code: mine, source: "name", status: "active",
      });
    }
    out.push({ campaign: c, source });
  }
  return out;
}

async function processIntent(deps: ExecutorDeps, intent: Intent, accounts: Account[], summary: RunSummary): Promise<void> {
  const { store } = deps;
  const connectionName = (await store.listInstances(intent.organization_id)).find((i) => i.id === intent.connection_id)?.name ?? intent.connection_id;
  const ctx: Ctx = { deps, intent, connectionName, actions: await store.listActions(intent.id), summary, retryAt: null, halted: false };

  if (intent.status === "recovered") {
    const paused = ctx.actions.filter((a) => a.result === "paused" || (intent.dry_run && a.result === "dry_run"));
    const names = [...new Set(paused.filter((a) => a.object_type === "campaign").map((a) => a.object_name))];
    for (const a of ctx.actions.filter((x) => ["planned", "retry", "unconfirmed"].includes(x.result))) {
      await store.updateAction(a.id, { result: "abandoned" });
    }
    if (paused.length) {
      await notify(ctx, "reconnected", `reconnected:${intent.id}`,
        `✅ *Chip reconectado: ${connectionName}*\nContinuam pausados pela automação: ${names.length} campanha(s) e ${new Set(paused.filter((a) => a.object_type === "adset").map((a) => a.object_id)).size} conjunto(s). Nada será reativado automaticamente.\n${names.slice(0, 15).join("\n")}`);
    }
    await store.updateIntent(intent, { next_attempt_at: null });
    return;
  }

  const verdict = await revalidate(deps, intent);
  if (!verdict.go) {
    summary.skipped.push({ intent: intent.id, reason: verdict.reason });
    // reconexão vista aqui (e não pelo heartbeat): se já houve escrita, ainda é preciso avisar
    const acted = ctx.actions.some((a) => a.write_sent || a.result === "dry_run");
    const status = verdict.reason === "reconnected" && acted ? "recovered" : verdict.status ?? intent.status;
    await store.updateIntent(intent, {
      status, status_reason: verdict.reason,
      next_attempt_at: ["pending", "enforcing", "recovered"].includes(status) ? new Date(deps.now().getTime() + MIN).toISOString() : null,
    });
    return;
  }

  const links = await store.listLinks(intent.organization_id);
  const found: { account: Account; campaign: MetaObject; source: "name" | "manual" }[] = [];
  for (const account of accounts) {
    if (account.stopped) { later(ctx, MIN); continue; }
    try {
      for (const m of await matchedCampaigns(ctx, account, links)) found.push({ account, ...m });
    } catch (e) {
      await accountError(ctx, account, e);
    }
  }

  // 1º todas as campanhas: interrompe o gasto e usa a cota primeiro no que importa.
  // (pausar a campanha não muda o status configurado dos conjuntos: o original continua legível depois)
  const campaignActions: [Account, Action][] = [];
  const targets = new Map<string, Target>();
  for (const { account, campaign, source } of found) {
    if (campaign.status !== "ACTIVE") continue; // pausada por outra pessoa: nem ela nem os conjuntos são tocados
    const name = campaign.name ?? campaign.id;
    targets.set(campaign.id, { account, campaignId: campaign.id, name, source });
    const action = await plan(ctx, account, { type: "campaign", id: campaign.id, name, campaignId: campaign.id, statusBefore: campaign.status, source });
    if (action) campaignActions.push([account, action]);
  }
  for (const a of ctx.actions.filter((a) => a.object_type === "campaign" && ["planned", "retry", "unconfirmed"].includes(a.result))) {
    const account = accounts.find((x) => x.ad_account_id === a.ad_account_id);
    if (account && !campaignActions.some(([, p]) => p.id === a.id)) campaignActions.push([account, a]);
  }
  for (const [account, action] of campaignActions) await execute(ctx, account, action);

  // 2º conjuntos, sempre pelo campaign_id: das campanhas casadas agora e das que a automação já tentou pausar
  for (const a of ctx.actions.filter((a) => a.object_type === "campaign" && a.write_sent)) {
    const account = accounts.find((x) => x.ad_account_id === a.ad_account_id);
    const listed = ctx.actions.some((x) => x.object_type === "adset" && x.campaign_id === a.campaign_id);
    if (account && !listed && !targets.has(a.campaign_id)) {
      targets.set(a.campaign_id, { account, campaignId: a.campaign_id, name: a.object_name, source: a.association_source });
    }
  }
  if (!ctx.halted) { for (const target of targets.values()) await planAdSets(ctx, target); }
  for (const a of ctx.actions.filter((a) => a.object_type === "adset" && ["planned", "retry", "unconfirmed"].includes(a.result))) {
    const account = accounts.find((x) => x.ad_account_id === a.ad_account_id);
    if (account) await execute(ctx, account, a);
  }

  // 3º reforço: conjuntos que a automação pausou e foram reativados sem a campanha
  if (intent.status === "enforcing" && !intent.dry_run) {
    for (const account of accounts) {
      if (account.stopped) continue;
      const ids = [...new Set(ctx.actions
        .filter((a) => a.object_type === "adset" && a.ad_account_id === account.ad_account_id)
        .map((a) => a.object_id))]
        .filter((id) => latestFor(ctx, id)?.result === "paused");
      if (!ids.length) continue;
      try {
        const current = await account.client.getObjects(ids);
        for (const id of ids) {
          if (current[id]?.status !== "ACTIVE") continue;
          const last = latestFor(ctx, id)!;
          const action = await plan(ctx, account, { type: "adset", id, name: last.object_name, campaignId: last.campaign_id, statusBefore: "ACTIVE", source: last.association_source });
          if (action) await execute(ctx, account, action);
        }
      } catch (e) {
        await accountError(ctx, account, e);
      }
    }
  }

  const unfinished = ctx.actions.some((a) => ["planned", "retry", "unconfirmed"].includes(a.result));
  const complete = !unfinished && ctx.retryAt === null && !ctx.halted;
  const paused = ctx.actions.filter((a) => a.result === "paused");
  // o que ficou sem pausar: esgotou tentativas ou está em disputa (vale o registro mais recente de cada objeto)
  const notPaused = [...new Set(ctx.actions.map((a) => a.object_id))]
    .map((id) => latestFor(ctx, id)!).filter((a) => a.result === "failed" || a.result === "conflict");
  if (complete && !intent.dry_run && paused.length && !notPaused.length) {
    const campaigns = paused.filter((a) => a.object_type === "campaign" && a.kind === "pause");
    const sets = paused.filter((a) => a.object_type === "adset" && a.kind === "pause");
    await notify(ctx, "paused", `paused:${intent.id}`,
      `⏸️ *Pausa automática confirmada*\nChip: ${connectionName} (CHIP${intent.ad_code})\nCampanhas: ${campaigns.length} | Conjuntos: ${sets.length}\nContas: ${[...new Set(paused.map((a) => accounts.find((x) => x.ad_account_id === a.ad_account_id)?.name ?? a.ad_account_id))].join(", ")}`);
  }
  if (intent.dry_run && complete) {
    await notify(ctx, "paused", `paused:${intent.id}`, `Chip ${connectionName}: seriam pausados ${ctx.actions.length} item(ns).`);
  }
  const failed = notPaused.filter((a) => a.result === "failed");
  if (failed.length) {
    await notify(ctx, "meta_failure", `failed:${intent.id}:${failed.length}`, `❌ *Pausa incompleta*: ${failed.length} item(ns) do chip ${connectionName} não puderam ser pausados após ${deps.config.maxAttempts} tentativas.`);
  }

  const next = ctx.retryAt ?? deps.now().getTime() + (complete ? deps.config.enforceIntervalMs : MIN);
  await store.updateIntent(ctx.intent, {
    status: complete || intent.status === "enforcing" ? "enforcing" : "pending",
    status_reason: !complete ? "incomplete" : notPaused.length ? "partial_failure" : null,
    attempts: complete ? 0 : intent.attempts + 1,
    next_attempt_at: new Date(next).toISOString(),
  });
}

async function planAdSets(ctx: Ctx, target: Target) {
  const { account, campaignId, source } = target;
  if (account.stopped) return;
  try {
    const sets = await account.client.listAdSets(campaignId);
    for (const s of sets) {
      if (s.status !== "ACTIVE") continue; // o que já estava pausado não é tocado nem registrado como nosso
      await plan(ctx, account, { type: "adset", id: s.id, name: s.name ?? s.id, campaignId, statusBefore: s.status, source });
    }
  } catch (e) {
    // falha nos conjuntos não impede parar o gasto na campanha
    await accountError(ctx, account, e);
  }
}

export async function runExecutor(deps: ExecutorDeps): Promise<RunSummary> {
  const summary: RunSummary = { processed: 0, writes: 0, plan: [], skipped: [] };
  const { store, config } = deps;
  if (!config.enabled) return summary;

  for (const orgId of await store.listOrganizations()) {
    const intents = (await store.listIntentsByStatus(orgId, ["pending", "enforcing", "recovered"]))
      .filter((i) => i.next_attempt_at && Date.parse(i.next_attempt_at) <= deps.now().getTime())
      // intenção de simulação nunca vira escrita real, e vice-versa
      .filter((i) => i.dry_run === config.dryRun);
    if (!intents.length) continue;

    const accounts: Account[] = [];
    for (const a of await store.listAccounts(orgId)) {
      const token = await store.getAccountToken(orgId, a.ad_account_id);
      if (!token) {
        deps.log("token_missing", { account: a.ad_account_id });
        if (!config.dryRun || config.notifyInDryRun) await store.enqueueNotification({
          organization_id: orgId, kind: "token_invalid", dedupe_key: `token-missing:${a.ad_account_id}:${deps.now().toISOString().slice(0, 10)}`,
          message: `🔑 *Sem token da Meta* para a conta ${a.name}. Ela não será protegida.`,
        });
        continue;
      }
      accounts.push({ ...a, client: deps.createClient(token, !config.dryRun) });
    }
    for (const intent of intents) {
      if (!accounts.length && intent.status !== "recovered") continue; // o aviso de reconexão não depende de token
      const claimed = await store.claimIntent(intent, deps.now(), LEASE_MS);
      if (!claimed) continue;
      try {
        await processIntent(deps, claimed, accounts, summary);
        summary.processed++;
      } catch (e) {
        deps.log("operational_error", { intent: intent.id, error: (e as Error)?.message });
      }
    }
  }
  return summary;
}
