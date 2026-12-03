/** GuardStore sobre supabase-js (service_role). Toda falha lança: nunca é tratada como "nada a fazer". */
import type { Action, GuardStore, Intent } from "./types.ts";

export class GuardStoreError extends Error {
  constructor(public op: string, public code: string) {
    super(`meta_guard_store:${op}:${code}`);
    this.name = "GuardStoreError";
  }
}

const OPEN_STATUSES = ["pending", "enforcing", "held", "blocked", "failed"];

function check<T>(op: string, r: { data: T; error: { code?: string } | null }): T {
  if (r.error) throw new GuardStoreError(op, String(r.error.code ?? "unknown"));
  return r.data;
}

const PAGE = 1000;

/** O PostgREST corta em 1000 linhas: lista incompleta poderia esconder uma instância conectada ou um vínculo. */
async function all(op: string, query: () => any, order: string): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0;; from += PAGE) {
    const rows = check(op, await query().order(order, { ascending: true }).range(from, from + PAGE - 1)) as any[] ?? [];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

export function createSupabaseGuardStore(db: any): GuardStore {
  const table = (name: string) => db.from(`meta_guard_${name}`);
  const episodes = () => db.from("connection_disconnect_episodes");
  const EPISODE = "id,connection_id,state,suspected_at,recovered_since,close_reason";

  return {
    async getSettings(orgId) {
      return check("get_settings", await table("settings").select("*").eq("organization_id", orgId).maybeSingle()) ?? null;
    },
    async listOrganizations() {
      return (await all("list_orgs", () => table("settings").select("organization_id"), "organization_id")).map((r) => r.organization_id);
    },
    async patchSettings(orgId, patch) {
      check("patch_settings", await table("settings").update(patch).eq("organization_id", orgId));
    },
    async getStreak(id) {
      return check("get_streak", await table("streaks").select("*").eq("connection_id", id).maybeSingle()) ?? null;
    },
    async saveStreak(s) {
      check("save_streak", await table("streaks").upsert(s, { onConflict: "connection_id" }));
    },
    async latestEpisode(id) {
      return check("latest_episode", await episodes().select(EPISODE).eq("connection_id", id)
        .order("created_at", { ascending: false }).limit(1).maybeSingle()) ?? null;
    },
    async getEpisode(id) {
      return check("get_episode", await episodes().select(EPISODE).eq("id", id).maybeSingle()) ?? null;
    },
    async recentDisconnects(orgId, since) {
      const rows = await all("recent_disconnects", () => episodes().select("connection_id,close_reason")
        .eq("organization_id", orgId).gte("suspected_at", since.toISOString()), "id");
      return [...new Set(rows.filter((r) => r.close_reason !== "cancelled_recovered").map((r) => r.connection_id as string))];
    },
    async listInstances(orgId) {
      // nunca seleciona instance_token: credencial não é identificador
      return await all("list_instances", () => db.from("evolution_instances")
        .select("id,name,phone_number,archived_at,last_real_whatsapp_state").eq("organization_id", orgId), "id");
    },
    async listChipCodes(orgId) {
      return await all("list_codes", () => table("chip_codes").select("connection_id,ad_code,status").eq("organization_id", orgId), "connection_id");
    },
    async listAccounts(orgId) {
      return await all("list_accounts", () => table("ad_accounts").select("ad_account_id,name").eq("organization_id", orgId).eq("enabled", true), "ad_account_id");
    },
    async getAccountToken(orgId, accountId) {
      const data = check("get_token", await db.rpc("get_meta_guard_token", { p_organization_id: orgId, p_ad_account_id: accountId }));
      return typeof data === "string" && data.length > 0 ? data : null;
    },
    async listLinks(orgId) {
      return await all("list_links", () => table("campaign_links")
        .select("ad_account_id,campaign_id,connection_id,ad_code,source,status").eq("organization_id", orgId), "campaign_id");
    },
    async saveLink(orgId, link) {
      // não sobrescreve vínculo existente (inclusive manual)
      check("save_link", await table("campaign_links").upsert({ organization_id: orgId, ...link },
        { onConflict: "organization_id,campaign_id", ignoreDuplicates: true }));
    },
    async createIntent(i) {
      const r = await table("intents").insert(i).select("*").single();
      if (!r.error) return { created: true, intent: r.data as Intent };
      if (r.error.code !== "23505") throw new GuardStoreError("create_intent", r.error.code ?? "unknown");
      const cur = check("create_intent_lookup", await table("intents").select("*").eq("episode_id", i.episode_id)
        .eq("generation", i.generation).eq("dry_run", i.dry_run).single());
      return { created: false, intent: cur as Intent };
    },
    async openIntents(connectionId) {
      return check("open_intents", await table("intents").select("*").eq("connection_id", connectionId).in("status", OPEN_STATUSES)) ?? [];
    },
    async listIntentsByStatus(orgId, statuses) {
      return await all("list_intents", () => table("intents").select("*").eq("organization_id", orgId).in("status", statuses), "created_at");
    },
    async claimIntent(i, now, leaseMs) {
      const rows = check("claim_intent", await table("intents")
        .update({ version: i.version + 1, next_attempt_at: new Date(now.getTime() + leaseMs).toISOString() })
        .eq("id", i.id).eq("version", i.version).select("*")) as Intent[] ?? [];
      return rows.length === 1 ? rows[0] : null;
    },
    async updateIntent(i, patch) {
      const rows = check("update_intent", await table("intents").update({ ...patch, version: i.version + 1, updated_at: new Date().toISOString() })
        .eq("id", i.id).eq("version", i.version).select("*")) as Intent[] ?? [];
      return rows.length === 1 ? rows[0] : null; // reconexão gravada pelo heartbeat vence o executor
    },
    async listActions(intentId) {
      return await all("list_actions", () => table("actions").select("*").eq("intent_id", intentId), "created_at");
    },
    async createAction(a) {
      const r = await table("actions").insert(a).select("*").single();
      if (!r.error) return r.data as Action;
      if (r.error.code !== "23505") throw new GuardStoreError("create_action", r.error.code ?? "unknown");
      return check("create_action_lookup", await table("actions").select("*").eq("idempotency_key", a.idempotency_key).single()) as Action;
    },
    async updateAction(id, patch) {
      return check("update_action", await table("actions").update(patch).eq("id", id).select("*").single()) as Action;
    },
    async enqueueNotification(n) {
      const r = await table("notifications").insert(n);
      if (!r.error) return true;
      if (r.error.code === "23505") return false;
      throw new GuardStoreError("enqueue_notification", r.error.code ?? "unknown");
    },
  };
}
