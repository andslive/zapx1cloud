/**
 * Executor de pausa, separado do heartbeat. Age sobre quedas CONFIRMADAS e protege até a reconexão:
 * sem teto de tentativas ou de re-pausas. Primeiro todas as campanhas (interrompe o gasto), depois os conjuntos.
 * Só sabe PAUSAR.
 */
import type { GuardConfig } from "./config.ts";
import { campaignCodes, resolveMapping } from "./match.ts";
import { MetaError, type MetaClient, type MetaObject } from "./meta-client.ts";
import { connectedNow } from "./record.ts";
import { type Action, type AdAccount, type CampaignLink, type GuardStore, type Intent, LeaseLostError, type NewAction, type Notification } from "./types.ts";

/** posse curta, renovada antes de cada chamada externa (cada uma tem timeout de 15 s) */
export const LEASE_MS = 60_000;
/** autorização que demorar mais que isto não é usada: o POST (timeout de 15 s) precisa caber folgado na posse */
export const SEND_MARGIN_MS = 5_000;
const MIN = 60_000;
const BUCKET = 30 * MIN;
const OPEN_RESULTS = ["planned", "retry", "unconfirmed"];
const backoff = (attempts: number) => Math.min(30_000 * 2 ** (Math.max(attempts, 1) - 1), 5 * MIN);

export interface ExecutorDeps {
  store: GuardStore;
  config: GuardConfig;
  now: () => Date;
  runId: string;
  createClient: (token: string, allowWrites: boolean, beforeRequest: () => Promise<void>) => MetaClient;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export interface RunSummary {
  processed: number;
  writes: number;
  plan: Action[];
  skipped: { intent: string; reason: string }[];
}

type Verdict = { go: true } | { go: false; status?: Intent["status"]; reason: string };

/** A queda continua verdadeira? Chamado antes de cada escrita e de cada retry. */
async function revalidate(deps: ExecutorDeps, intent: Intent): Promise<Verdict> {
  const { store, config } = deps;
  const now = deps.now();
  const old = (iso: string | null) => !iso || now.getTime() - Date.parse(iso) > config.maxEvidenceAgeMs;
  const settings = await store.getSettings(intent.organization_id);
  if (!settings) return { go: false, reason: "organization_disabled" };
  if (!intent.dry_run && !settings.writes_enabled) return { go: false, reason: "kill_switch" };
  if (old(settings.last_heartbeat_at)) return { go: false, reason: "heartbeat_stale" };
  const streak = await store.getStreak(intent.connection_id);
  if (!streak || streak.down_id !== intent.episode_id) return { go: false, status: "cancelled", reason: "reconnected" };
  if (!streak.confirmed_at || streak.stale) return { go: false, reason: "reconfirming" };
  if (old(streak.updated_at)) return { go: false, reason: "evidence_stale" };
  const instances = await store.listInstances(intent.organization_id);
  if (instances.find((i) => i.id === intent.connection_id)?.last_real_whatsapp_state === "CONNECTED") {
    return { go: false, reason: "instance_reports_connected" };
  }
  const streaks = new Map((await store.listStreaks(intent.organization_id)).map((s) => [s.connection_id, s]));
  const mapping = resolveMapping(
    intent.connection_id, await store.listChipCodes(intent.organization_id), instances, connectedNow(streaks, now, config),
  );
  if (!mapping.ok) return { go: false, status: "blocked", reason: mapping.reason };
  if (mapping.code !== intent.ad_code) return { go: false, status: "blocked", reason: "code_changed" };
  return { go: true };
}

interface Account extends AdAccount {
  client: MetaClient;
  campaigns?: MetaObject[];
  listFailed?: boolean;
}

interface Ctx {
  deps: ExecutorDeps;
  intent: Intent;
  accounts: Account[];
  connectionName: string;
  actions: Action[];
  summary: RunSummary;
  startedAt: number;
  halted: boolean;
  /** outro executor assumiu: não grava mais nada desta intenção */
  lost: boolean;
  renewedAt: number;
  /** todas as intenções que esta execução detém */
  held: Ctx[];
  /** há algo que deveria estar pausado e não está comprovadamente */
  unprotected: boolean;
  outOfBudget: boolean;
}

function notification(ctx: Ctx, kind: string, key: string, message: string): Notification | null {
  const { deps, intent } = ctx;
  if (intent.dry_run && !deps.config.notifyInDryRun) return null;
  return {
    organization_id: intent.organization_id,
    kind,
    dedupe_key: intent.dry_run ? `dry:${key}` : key,
    message: intent.dry_run ? `🧪 *SIMULAÇÃO* (nada foi alterado)\n${message}` : message,
  };
}

/** Aviso durante a execução: só de quem ainda tem a posse. */
async function notify(ctx: Ctx, kind: string, key: string, message: string) {
  const n = notification(ctx, kind, key, message);
  if (!n || ctx.lost) return;
  if (!await ctx.deps.store.renewLease(ctx.intent, LEASE_MS)) return lose(ctx);
  ctx.renewedAt = ctx.deps.now().getTime();
  await ctx.deps.store.enqueueNotification(n);
}

const bucket = (ctx: Ctx) => Math.floor(ctx.deps.now().getTime() / BUCKET);
const blocked = (ctx: Ctx, a: Account) => !!a.blocked_until && Date.parse(a.blocked_until) > ctx.deps.now().getTime();

async function unprotected(ctx: Ctx, account: Account, why: string, kind = "unprotected") {
  ctx.unprotected = true;
  await notify(ctx, kind, `${kind}:${ctx.intent.id}:${account.ad_account_id}:${bucket(ctx)}`,
    `🚨 *CRÍTICO: campanha possivelmente gastando*\nChip ${ctx.connectionName} desconectado, conta ${account.name}: ${why}. Novas tentativas seguem automaticamente; confira no Gerenciador.`);
}

async function accountError(ctx: Ctx, account: Account, e: unknown) {
  const err = e instanceof MetaError ? e : new MetaError("other", "unexpected");
  ctx.deps.log("meta_error", { account: account.ad_account_id, kind: err.kind, code: err.code, intent: ctx.intent.id });
  if (err.kind === "token" || err.kind === "rate_limit") {
    const wait = err.retryAfterMs ?? (err.kind === "token" ? 5 * MIN : backoff(ctx.intent.attempts + 1));
    account.blocked_until = new Date(ctx.deps.now().getTime() + wait).toISOString();
    await ctx.deps.store.blockAccount(ctx.intent.organization_id, account.ad_account_id, account.blocked_until);
  }
  if (err.kind === "token") return unprotected(ctx, account, "token da Meta inválido ou expirado", "token_invalid");
  return unprotected(ctx, account, err.kind === "rate_limit" ? "limite de requisições da Meta" : `falha da Meta (${err.code})`);
}

/** registro mais recente de cada objeto */
function latest(ctx: Ctx): Action[] {
  const byObject = new Map<string, Action>();
  for (const a of [...ctx.actions].sort((a, b) => a.created_at.localeCompare(b.created_at))) byObject.set(a.object_id, a);
  return [...byObject.values()];
}

function lose(ctx: Ctx) {
  if (ctx.lost) return;
  ctx.lost = ctx.halted = true;
  ctx.summary.skipped.push({ intent: ctx.intent.id, reason: "lease_lost" });
  ctx.deps.log("lease_lost", { intent: ctx.intent.id });
}

/** Mantém todas as posses desta execução. Chamado antes de cada requisição à Meta. */
async function keepAlive(deps: ExecutorDeps, ctxs: Ctx[]) {
  for (const ctx of ctxs) {
    if (ctx.lost || deps.now().getTime() - ctx.renewedAt < LEASE_MS / 3) continue;
    if (await deps.store.renewLease(ctx.intent, LEASE_MS)) ctx.renewedAt = deps.now().getTime();
    else lose(ctx);
  }
}

async function save(ctx: Ctx, id: string, patch: Partial<Action>) {
  const updated = await ctx.deps.store.updateAction(id, { ...patch, fence: ctx.intent.fence });
  const i = ctx.actions.findIndex((a) => a.id === id);
  if (i >= 0) ctx.actions[i] = updated;
  return updated;
}

/** Registra o objeto ANTES de escrever, preservando o status original. */
async function plan(
  ctx: Ctx,
  account: Account,
  obj: { type: "campaign" | "adset"; id: string; name: string; campaignId: string; source: "name" | "manual" },
): Promise<void> {
  const { deps, intent } = ctx;
  if (ctx.lost) return;
  const previous = latest(ctx).find((a) => a.object_id === obj.id);
  if (previous && (OPEN_RESULTS.includes(previous.result) || intent.dry_run)) return;

  let kind: "pause" | "repause" = "pause";
  if (previous?.result === "paused") {
    kind = "repause"; // alguém reativou o que a automação pausou: pausar de novo, sempre
    const since = deps.now().getTime() - deps.config.conflictWindowMs;
    const repeats = 1 + ctx.actions.filter((a) => a.object_id === obj.id && a.kind === "repause" && Date.parse(a.created_at) >= since).length;
    if (repeats >= deps.config.conflictCount) {
      await notify(ctx, "conflict", `conflict:${intent.id}:${obj.id}:${bucket(ctx)}`,
        `🚨 *CRÍTICO: disputa com outra automação ou pessoa*\n"${obj.name}" já foi reativada ${repeats} vezes com o chip ${ctx.connectionName} desconectado. A proteção continua pausando.`);
    } else {
      await notify(ctx, "reactivation", `reactivation:${intent.id}:${obj.id}:${repeats}`,
        `🔁 *Reativação com chip desconectado*\n"${obj.name}" (chip ${ctx.connectionName}) foi reativada e será pausada novamente.`);
    }
  }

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
    status_before: "ACTIVE",
    status_requested: "PAUSED",
    status_confirmed: null,
    reason: "CHIP_DISCONNECTED",
    result: intent.dry_run ? "dry_run" : "planned",
    attempts: 0,
    write_sent: false,
    error_code: null,
    next_attempt_at: null,
    adsets_listed: false,
    idempotency_key: `${intent.id}:${obj.id}:${ctx.actions.filter((a) => a.object_id === obj.id).length}`,
    association_source: obj.source,
    run_id: deps.runId,
    dry_run: intent.dry_run,
    fence: intent.fence,
    created_at: deps.now().toISOString(),
    confirmed_at: null,
  };
  const saved = await deps.store.createAction(action);
  if (!ctx.actions.some((a) => a.id === saved.id)) {
    ctx.actions.push(saved);
    if (intent.dry_run) ctx.summary.plan.push(saved);
  }
}

async function stillDown(ctx: Ctx): Promise<boolean> {
  const verdict = await revalidate(ctx.deps, ctx.intent);
  if (verdict.go) return true;
  ctx.halted = true;
  ctx.summary.skipped.push({ intent: ctx.intent.id, reason: verdict.reason });
  return false;
}

async function execute(ctx: Ctx, action: Action): Promise<void> {
  const { deps, intent } = ctx;
  if (intent.dry_run || deps.config.dryRun || ctx.halted) return;
  const account = ctx.accounts.find((a) => a.ad_account_id === action.ad_account_id);
  if (!account) { ctx.unprotected = true; return; }
  if (blocked(ctx, account)) return unprotected(ctx, account, "aguardando liberação da Meta");
  if (action.next_attempt_at && Date.parse(action.next_attempt_at) > deps.now().getTime()) { ctx.unprotected = true; return; }
  if (deps.now().getTime() - ctx.startedAt >= deps.config.runBudgetMs) { ctx.outOfBudget = true; return; }
  if (!await stillDown(ctx)) return;

  let sent = false;
  try {
    const before = (await account.client.getObjects([action.object_id]))[action.object_id];
    if (!before) throw new MetaError("other", "object_not_found");
    if (before.status !== "ACTIVE") {
      // pausado por nós numa tentativa sem resposta × pausado (ou arquivado) por outra pessoa antes de escrevermos
      await save(ctx, action.id, {
        result: action.write_sent && before.status === "PAUSED" ? "paused" : "already_paused",
        status_confirmed: before.status, confirmed_at: deps.now().toISOString(), error_code: null, next_attempt_at: null,
      });
      return;
    }
    if (!await stillDown(ctx)) return;
    await keepAlive(deps, ctx.held); // as outras posses ANTES: depois da autorização não há mais nada até o POST
    if (ctx.lost) return;
    // autorização atômica no banco (posse, chave de emergência, queda atual, cadastro), que já registra o envio
    const asked = deps.now().getTime();
    const auth = await deps.store.authorizeWrite(intent, action.id, LEASE_MS, new Date(asked - deps.config.maxEvidenceAgeMs));
    if (auth === "lease_lost") return lose(ctx);
    if (auth !== "ok") {
      ctx.halted = true;
      ctx.summary.skipped.push({ intent: intent.id, reason: auth });
      return;
    }
    if (deps.now().getTime() - asked > SEND_MARGIN_MS) {
      ctx.unprotected = true;
      ctx.summary.skipped.push({ intent: intent.id, reason: "authorization_slow" });
      await save(ctx, action.id, { write_sent: action.write_sent }); // certamente não saiu; tenta na próxima
      return;
    }
    ctx.renewedAt = asked;
    const index = ctx.actions.findIndex((a) => a.id === action.id);
    if (index >= 0) ctx.actions[index] = { ...ctx.actions[index], write_sent: true };
    sent = true;
    ctx.summary.writes++;
    await account.client.pause(action.object_id);
    const after = (await account.client.getObjects([action.object_id]))[action.object_id];
    if (after?.status !== "PAUSED") throw new MetaError("transient", "not_confirmed");
    await save(ctx, action.id, {
      result: "paused", status_confirmed: "PAUSED", confirmed_at: deps.now().toISOString(), error_code: null, next_attempt_at: null,
    });
  } catch (e) {
    if (e instanceof LeaseLostError) return lose(ctx);
    if (!(e instanceof MetaError) && !sent) throw e; // falha do banco: não é erro da Meta
    const err = e instanceof MetaError ? e : new MetaError("other", "unexpected");
    const attempts = action.attempts + (err.kind === "rate_limit" || err.kind === "token" ? 0 : 1);
    await save(ctx, action.id, {
      result: sent && err.code === "not_confirmed" ? "unconfirmed" : "retry",
      attempts,
      error_code: err.code,
      next_attempt_at: new Date(deps.now().getTime() + (err.retryAfterMs ?? backoff(attempts))).toISOString(),
    });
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

    let why: string | null = null;
    if (link?.status === "blocked") why = "link_blocked";
    else if (link?.source === "manual") {
      if (!linkedHere) continue; // vínculo manual com outro chip prevalece
    } else if (codes.length > 1 || (codes.length === 1 && suspicious.length > 0)) why = "multiple_codes";
    else if (!byName) why = linkedHere ? "name_changed_since_link" : "suspicious_code";
    else if (link && !linkedHere && link.ad_code !== mine) why = "linked_to_another_chip";

    if (why) {
      await notify(ctx, "ambiguous_mapping", `ambiguous:${c.id}:${why}:${intent.episode_id}`,
        `🚨 *Campanha NÃO pausada (associação ambígua)*\n"${c.name}" — ${why}. Revise agora: pode estar gastando.`);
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

/** 1ª fase: descobre e registra as campanhas ativas do chip. */
async function discover(ctx: Ctx, links: CampaignLink[]) {
  for (const account of ctx.accounts) {
    if (blocked(ctx, account) || account.listFailed) { await unprotected(ctx, account, "não foi possível consultar as campanhas"); continue; }
    try {
      for (const { campaign, source } of await matchedCampaigns(ctx, account, links)) {
        if (campaign.status !== "ACTIVE") continue; // pausada por outra pessoa: nem ela nem os conjuntos são tocados
        await plan(ctx, account, { type: "campaign", id: campaign.id, name: campaign.name ?? campaign.id, campaignId: campaign.id, source });
      }
    } catch (e) {
      if (e instanceof LeaseLostError) { lose(ctx); continue; }
      account.listFailed = true;
      await accountError(ctx, account, e);
    }
  }
}

/** Campanhas que o guard pausou ou ainda tenta pausar e cujos conjuntos não foram listados. */
function campaignsNeedingAdSets(ctx: Ctx): Action[] {
  return latest(ctx).filter((a) =>
    a.object_type === "campaign" && !a.adsets_listed && a.result !== "abandoned" && !(a.result === "already_paused" && !a.write_sent)
  );
}

async function planAdSets(ctx: Ctx) {
  for (const campaign of campaignsNeedingAdSets(ctx)) {
    const account = ctx.accounts.find((a) => a.ad_account_id === campaign.ad_account_id);
    if (!account || ctx.halted) continue;
    if (blocked(ctx, account)) { await unprotected(ctx, account, "conjuntos ainda não consultados"); continue; }
    try {
      for (const s of await account.client.listAdSets(campaign.campaign_id)) {
        if (s.status !== "ACTIVE") continue; // o que já estava pausado não é tocado nem registrado como nosso
        await plan(ctx, account, { type: "adset", id: s.id, name: s.name ?? s.id, campaignId: campaign.campaign_id, source: campaign.association_source });
      }
      await save(ctx, campaign.id, { adsets_listed: true });
    } catch (e) {
      if (e instanceof LeaseLostError) return lose(ctx);
      await accountError(ctx, account, e);
    }
  }
}

/** Conjuntos que a automação pausou e foram reativados sem a campanha. */
async function reinforceAdSets(ctx: Ctx) {
  if (ctx.intent.dry_run || ctx.halted) return;
  for (const account of ctx.accounts) {
    if (blocked(ctx, account)) continue;
    const mine = latest(ctx).filter((a) => a.object_type === "adset" && a.result === "paused" && a.ad_account_id === account.ad_account_id);
    if (!mine.length) continue;
    try {
      const current = await account.client.getObjects(mine.map((a) => a.object_id));
      for (const a of mine) {
        if (current[a.object_id]?.status !== "ACTIVE") continue;
        await plan(ctx, account, { type: "adset", id: a.object_id, name: a.object_name, campaignId: a.campaign_id, source: a.association_source });
      }
    } catch (e) {
      if (e instanceof LeaseLostError) return lose(ctx);
      await accountError(ctx, account, e);
    }
  }
}

const pending = (ctx: Ctx, type: Action["object_type"]) => latest(ctx).filter((a) => a.object_type === type && OPEN_RESULTS.includes(a.result));

async function finalize(ctx: Ctx) {
  const { deps, intent } = ctx;
  if (ctx.lost) return;
  const open = latest(ctx).some((a) => OPEN_RESULTS.includes(a.result)) || campaignsNeedingAdSets(ctx).length > 0;
  const complete = !open && !ctx.unprotected && !ctx.halted && !ctx.outOfBudget;
  const paused = latest(ctx).filter((a) => a.result === (intent.dry_run ? "dry_run" : "paused"));
  let done: Notification | null = null;
  if (complete && paused.length) {
    const accounts = [...new Set(paused.map((a) => ctx.accounts.find((x) => x.ad_account_id === a.ad_account_id)?.name ?? a.ad_account_id))];
    done = notification(ctx, "paused", `paused:${intent.id}`,
      `⏸️ *Pausa automática ${intent.dry_run ? "(seria feita)" : "confirmada"}*\nChip: ${ctx.connectionName} (CHIP${intent.ad_code})\nCampanhas: ${paused.filter((a) => a.object_type === "campaign").length} | Conjuntos: ${paused.filter((a) => a.object_type === "adset").length}\nContas: ${accounts.join(", ")}`);
  }
  await deps.store.updateIntent(intent, {
    status: complete || intent.status === "enforcing" ? "enforcing" : "pending",
    status_reason: complete ? null : ctx.unprotected ? "unprotected" : "incomplete",
    attempts: complete ? 0 : intent.attempts + 1,
    next_attempt_at: new Date(deps.now().getTime() + (ctx.outOfBudget ? 0 : deps.config.enforceIntervalMs)).toISOString(),
  }, done);
}

/** Reconexão: só avisa o que ficou pausado. Nunca reativa. */
async function finishRecovered(ctx: Ctx) {
  const { deps, intent } = ctx;
  // POST já enviado sem resposta continua como resultado desconhecido; só o que nunca saiu é "abandonado"
  for (const a of ctx.actions.filter((a) => OPEN_RESULTS.includes(a.result))) {
    await save(ctx, a.id, { result: a.write_sent ? "unconfirmed" : "abandoned" });
  }
  const unknown = latest(ctx).filter((a) => a.result === "unconfirmed").map((a) => `• ${a.object_name} (${a.object_id})`);
  const paused = latest(ctx).filter((a) => ctx.actions.some((b) => b.object_id === a.object_id && (b.result === "paused" || b.result === "dry_run")));
  const names = (type: Action["object_type"]) => paused.filter((a) => a.object_type === type).map((a) => `• ${a.object_name} (${a.object_id})`);
  const list = paused.length
    ? `Continuam pausados pela automação:\nCampanhas (${names("campaign").length}):\n${names("campaign").slice(0, 20).join("\n")}\nConjuntos (${names("adset").length}):\n${names("adset").slice(0, 20).join("\n")}`
    : unknown.length ? "Nenhuma pausa foi confirmada." : "Nenhum item foi pausado pela automação.";
  const doubt = unknown.length ? `\nPausa enviada SEM confirmação (confira no Gerenciador):\n${unknown.slice(0, 20).join("\n")}` : "";
  await deps.store.updateIntent(intent, { next_attempt_at: null }, notification(ctx, "reconnected", `reconnected:${intent.id}`,
    `✅ *Chip reconectado: ${ctx.connectionName}*\n${list}${doubt}\nNada será reativado automaticamente.`));
}

export async function runExecutor(deps: ExecutorDeps): Promise<RunSummary> {
  const summary: RunSummary = { processed: 0, writes: 0, plan: [], skipped: [] };
  const { store, config } = deps;
  if (!config.enabled) return summary;
  const startedAt = deps.now().getTime();

  for (const orgId of await store.listOrganizations()) {
    const due = (await store.listIntentsByStatus(orgId, ["pending", "enforcing", "recovered"]))
      // intenção de simulação nunca vira escrita real, e vice-versa
      .filter((i) => i.dry_run === config.dryRun && i.next_attempt_at && Date.parse(i.next_attempt_at) <= deps.now().getTime());
    if (!due.length) continue;

    const held: Ctx[] = []; // tudo que esta execução detém, para renovar e devolver
    const accounts: Account[] = [];
    const missingToken: AdAccount[] = [];
    for (const a of await store.listAccounts(orgId)) {
      const token = await store.getAccountToken(orgId, a.ad_account_id);
      if (token) accounts.push({ ...a, client: deps.createClient(token, !config.dryRun, () => keepAlive(deps, held)) });
      else missingToken.push(a);
    }
    const instances = await store.listInstances(orgId);

    const ctxs: Ctx[] = [];
    const guard = async (ctx: Ctx, step: () => Promise<unknown>) => {
      if (ctx.lost) return;
      try {
        await keepAlive(deps, held); // também em passos longos só de banco
        if ((ctx as Ctx).lost) return;
        await step();
      } catch (e) {
        if (e instanceof LeaseLostError) return lose(ctx);
        ctx.halted = true; // falha de banco em uma intenção não derruba as demais
        deps.log("operational_error", { intent: ctx.intent.id, error: (e as Error)?.message });
      }
    };
    try {
      for (const intent of due) {
        await keepAlive(deps, held);
        const claimed = await store.claimIntent(intent, deps.runId, LEASE_MS, deps.now());
        if (!claimed) continue;
        const ctx: Ctx = {
          deps, intent: claimed, accounts, summary, startedAt, halted: false, unprotected: false, outOfBudget: false,
          lost: false, renewedAt: deps.now().getTime(), held,
          connectionName: instances.find((i) => i.id === intent.connection_id)?.name ?? intent.connection_id,
          actions: [],
        };
        held.push(ctx);
        await guard(ctx, async () => {
          ctx.actions = await store.listActions(claimed.id);
          summary.processed++;
          if (claimed.status === "recovered") {
            ctx.halted = true;
            await finishRecovered(ctx);
            return;
          }
          const verdict = await revalidate(deps, claimed);
          if (!verdict.go) {
            ctx.halted = true;
            summary.skipped.push({ intent: claimed.id, reason: verdict.reason });
            const acted = ctx.actions.some((a) => a.write_sent || a.result === "dry_run");
            const status = verdict.reason === "reconnected" && acted ? "recovered" : verdict.status ?? claimed.status;
            await store.updateIntent(claimed, {
              status, status_reason: verdict.reason,
              next_attempt_at: ["pending", "enforcing", "recovered"].includes(status)
                ? new Date(deps.now().getTime() + config.enforceIntervalMs).toISOString()
                : null,
            });
            return;
          }
          for (const a of missingToken) await unprotected(ctx, { ...a, client: null as never }, "conta sem token configurado", "token_invalid");
          ctxs.push(ctx);
        });
      }

      const links = ctxs.length ? await store.listLinks(orgId) : [];
      // todas as campanhas de todos os chips primeiro: é o que interrompe o gasto
      for (const ctx of ctxs) await guard(ctx, () => discover(ctx, links));
      for (const ctx of ctxs) for (const a of pending(ctx, "campaign")) await guard(ctx, () => execute(ctx, a));
      for (const ctx of ctxs) await guard(ctx, () => planAdSets(ctx));
      for (const ctx of ctxs) for (const a of pending(ctx, "adset")) await guard(ctx, () => execute(ctx, a));
      for (const ctx of ctxs) {
        await guard(ctx, async () => {
          await reinforceAdSets(ctx);
          for (const a of pending(ctx, "adset").filter((a) => a.kind === "repause")) await execute(ctx, a);
        });
      }
      for (const ctx of ctxs) await guard(ctx, () => finalize(ctx));
    } finally {
      // devolve as posses; se isto falhar (ou a execução morrer antes), vencem sozinhas em LEASE_MS
      // inclusive as "perdidas": a devolução só vale para o próprio dono e fence, e um episódio encerrado não deve
      // segurar a posse que o aviso de reconexão precisa
      for (const ctx of held) {
        await store.releaseLease(ctx.intent).catch((e) => deps.log("operational_error", { intent: ctx.intent.id, error: (e as Error)?.message }));
      }
    }
  }
  return summary;
}
