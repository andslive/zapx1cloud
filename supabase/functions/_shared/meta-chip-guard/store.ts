/** GuardStore sobre supabase-js (service_role). Toda falha lança: nunca é tratada como "nada a fazer". */
import { type Action, type GuardStore, type Intent, LeaseLostError } from "./types.ts";

export class GuardStoreError extends Error {
  constructor(public op: string, public code: string) {
    super(`meta_guard_store:${op}:${code}`);
    this.name = "GuardStoreError";
  }
}

const OPEN_STATUSES = ["pending", "enforcing", "held", "blocked"];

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
  return {
    async getSettings(orgId) {
      return check("get_settings", await table("settings").select("*").eq("organization_id", orgId).maybeSingle()) ?? null;
    },
    async listOrganizations() {
      return (await all("list_orgs", () => table("settings").select("organization_id"), "organization_id")).map((r) => r.organization_id);
    },
    async touchHeartbeat(orgId, at) {
      check("touch_heartbeat", await db.rpc("touch_meta_guard_heartbeat", { p_organization_id: orgId, p_at: at.toISOString() }));
    },
    async getStreak(id) {
      return check("get_streak", await table("streaks").select("*").eq("connection_id", id).maybeSingle()) ?? null;
    },
    async listStreaks(orgId) {
      return await all("list_streaks", () => table("streaks").select("*").eq("organization_id", orgId), "connection_id");
    },
    async saveStreaks(rows) {
      if (!rows.length) return [];
      const data = check("save_streaks", await db.rpc("save_meta_guard_streaks", { p_rows: rows })) as unknown[] ?? [];
      return data.map((r: any) => typeof r === "string" ? r : r.save_meta_guard_streaks);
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
      return await all("list_accounts", () => table("ad_accounts").select("ad_account_id,name,blocked_until")
        .eq("organization_id", orgId).eq("enabled", true), "ad_account_id");
    },
    async blockAccount(orgId, accountId, until) {
      // só estende: uma execução antiga não encurta um bloqueio mais novo
      check("block_account", await table("ad_accounts").update({ blocked_until: until })
        .eq("organization_id", orgId).eq("ad_account_id", accountId)
        .or(`blocked_until.is.null,blocked_until.lt.${until}`));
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
    async openIntent(i) {
      return (check("open_intent", await db.rpc("meta_guard_open_intent", { p: i })) as Intent | null) ?? null;
    },
    async listOpenIntents(orgId) {
      return await all("open_intents", () => table("intents").select("*").eq("organization_id", orgId).in("status", OPEN_STATUSES), "id");
    },
    async listIntentsByStatus(orgId, statuses) {
      return await all("list_intents", () => table("intents").select("*").eq("organization_id", orgId).in("status", statuses), "created_at");
    },
    async claimIntent(i, owner, ttlMs, due) {
      return (check("claim_intent", await db.rpc("meta_guard_claim_intent", {
        p_intent_id: i.id, p_owner: owner, p_ttl_ms: ttlMs, p_due: due.toISOString(),
      })) as Intent | null) ?? null;
    },
    async renewLease(i, ttlMs) {
      return check("renew_lease", await db.rpc("meta_guard_renew_lease", {
        p_intent_id: i.id, p_owner: i.lease_owner, p_fence: i.fence, p_ttl_ms: ttlMs,
      })) === true;
    },
    async releaseLease(i) {
      check("release_lease", await db.rpc("meta_guard_release_lease", { p_intent_id: i.id, p_owner: i.lease_owner, p_fence: i.fence }));
    },
    async authorizeWrite(i, actionId, ttlMs, minEvidence) {
      return String(check("authorize_write", await db.rpc("meta_guard_authorize_write", {
        p_intent_id: i.id, p_owner: i.lease_owner, p_fence: i.fence, p_ttl_ms: ttlMs, p_min_evidence: minEvidence.toISOString(),
        p_action_id: actionId,
      })));
    },
    async updateIntent(i, patch, notification) {
      // null = sem a posse, ou o heartbeat mudou a intenção primeiro (a reconexão vence o executor)
      return (check("update_intent", await db.rpc("meta_guard_update_intent_leased", {
        p_intent_id: i.id, p_owner: i.lease_owner, p_fence: i.fence, p_version: i.version, p_patch: patch,
        p_notification: notification ?? null,
      })) as Intent | null) ?? null;
    },
    async closeOnReconnect(intentId, now) {
      return (check("close_on_reconnect", await db.rpc("meta_guard_close_on_reconnect", {
        p_intent_id: intentId, p_now: now.toISOString(),
      })) as "recovered" | "cancelled" | null) ?? null;
    },
    async listActions(intentId) {
      return await all("list_actions", () => table("actions").select("*").eq("intent_id", intentId), "created_at");
    },
    async createAction(a) {
      const r = await table("actions").insert(a).select("*").single();
      if (!r.error) return r.data as Action;
      if (r.error.code === "P0MG1") throw new LeaseLostError();
      if (r.error.code !== "23505") throw new GuardStoreError("create_action", r.error.code ?? "unknown");
      const same = check("create_action_lookup", await table("actions").select("*").eq("idempotency_key", a.idempotency_key).maybeSingle());
      if (same) return same as Action;
      // outra ação em aberto para o mesmo objeto
      return check("create_action_open", await table("actions").select("*").eq("intent_id", a.intent_id).eq("object_id", a.object_id)
        .in("result", ["planned", "retry", "unconfirmed"]).single()) as Action;
    },
    async updateAction(id, patch) {
      const r = await table("actions").update(patch).eq("id", id).select("*").single();
      if (r.error?.code === "P0MG1") throw new LeaseLostError();
      return check("update_action", r) as Action;
    },
    async enqueueNotification(n) {
      const r = await table("notifications").insert(n);
      if (!r.error) return true;
      if (r.error.code === "23505") return false;
      throw new GuardStoreError("enqueue_notification", r.error.code ?? "unknown");
    },
  };
}
