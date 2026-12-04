/** Banco e Meta em memória para testes e simulação. Nunca usado em produção. */
import type { ChipCode, InstanceRef } from "./match.ts";
import { MetaError, type MetaClient, type MetaObject } from "./meta-client.ts";
import type { Streak } from "./streak.ts";
import { type Action, type AdAccount, type CampaignLink, type GuardStore, type Intent, LeaseLostError, type Notification, type Settings } from "./types.ts";

export class MemStore implements GuardStore {
  settings = new Map<string, Settings>();
  streaks = new Map<string, Streak>();
  instances: (InstanceRef & { organization_id: string })[] = [];
  codes: (ChipCode & { organization_id: string })[] = [];
  accounts: (AdAccount & { organization_id: string })[] = [];
  tokens = new Map<string, string>();
  links: CampaignLink[] = [];
  intents: Intent[] = [];
  actions: Action[] = [];
  notifications: Notification[] = [];
  seq = 0;
  /** relógio das posses (no banco real é o do próprio banco) */
  clock: () => number = () => Date.now();
  private copy = <T>(v: T): T => (v == null ? v : structuredClone(v));
  private id = (p: string) => `${p}-${++this.seq}`;

  getSettings(o: string) { return Promise.resolve(this.copy(this.settings.get(o) ?? null)); }
  listOrganizations() { return Promise.resolve([...this.settings.keys()]); }
  touchHeartbeat(o: string, at: Date) {
    const s = this.settings.get(o)!;
    if (!s.last_heartbeat_at || Date.parse(s.last_heartbeat_at) < at.getTime()) s.last_heartbeat_at = at.toISOString();
    return Promise.resolve();
  }
  getStreak(c: string) { return Promise.resolve(this.copy(this.streaks.get(c) ?? null)); }
  listStreaks(o: string) { return Promise.resolve(this.copy([...this.streaks.values()].filter((s) => s.organization_id === o))); }
  saveStreaks(rows: Streak[]) {
    const saved: string[] = [];
    for (const s of rows) {
      const cur = this.streaks.get(s.connection_id);
      if (cur && !(cur.version === s.version - 1 && cur.updated_at < s.updated_at)) continue;
      this.streaks.set(s.connection_id, this.copy(s));
      saved.push(s.connection_id);
    }
    return Promise.resolve(saved);
  }
  listInstances(o: string) { return Promise.resolve(this.copy(this.instances.filter((i) => i.organization_id === o))); }
  listChipCodes(o: string) { return Promise.resolve(this.copy(this.codes.filter((i) => i.organization_id === o))); }
  listAccounts(o: string) { return Promise.resolve(this.copy(this.accounts.filter((i) => i.organization_id === o))); }
  getAccountToken(_o: string, a: string) { return Promise.resolve(this.tokens.get(a) ?? null); }
  blockAccount(o: string, a: string, until: string) {
    this.accounts.find((x) => x.organization_id === o && x.ad_account_id === a)!.blocked_until = until;
    return Promise.resolve();
  }
  listLinks(_o: string) { return Promise.resolve(this.copy(this.links)); }
  saveLink(_o: string, l: CampaignLink) { if (!this.links.some((x) => x.campaign_id === l.campaign_id)) this.links.push(this.copy(l)); return Promise.resolve(); }
  openIntent(i: Parameters<GuardStore["openIntent"]>[0]): Promise<Intent | null> {
    const st = this.streaks.get(i.connection_id);
    if (!st || st.down_id !== i.episode_id || !st.confirmed_at || st.stale) return Promise.resolve(null);
    const cur = this.intents.find((x) => x.episode_id === i.episode_id && x.dry_run === i.dry_run);
    if (cur) {
      if (cur.status !== "blocked" || i.status === "blocked") return Promise.resolve(null);
      Object.assign(cur, i, { version: cur.version + 1 });
      return Promise.resolve(this.copy(cur));
    }
    const intent: Intent = {
      ...i, id: this.id("intent"), version: 0, attempts: 0, approved_at: null, created_at: new Date(this.seq).toISOString(),
      lease_owner: null, lease_until: null, fence: 0,
    };
    this.intents.push(intent);
    return Promise.resolve(this.copy(intent));
  }
  listOpenIntents(o: string) {
    return Promise.resolve(this.copy(this.intents.filter((i) => i.organization_id === o && ["pending", "enforcing", "held", "blocked"].includes(i.status))));
  }
  listIntentsByStatus(o: string, s: Intent["status"][]) { return Promise.resolve(this.copy(this.intents.filter((i) => i.organization_id === o && s.includes(i.status)))); }
  private alive(i: { lease_until: string | null }) { return !!i.lease_until && Date.parse(i.lease_until) > this.clock(); }
  private owned(i: Intent) {
    return this.intents.find((x) => x.id === i.id && x.lease_owner === i.lease_owner && x.fence === i.fence);
  }
  claimIntent(i: Intent, owner: string, ttl: number, due: Date) {
    const cur = this.intents.find((x) => x.id === i.id);
    if (!cur || !["pending", "enforcing", "recovered"].includes(cur.status)) return Promise.resolve(null);
    if (cur.lease_until && Date.parse(cur.lease_until) > this.clock()) return Promise.resolve(null);
    if (!cur.next_attempt_at || Date.parse(cur.next_attempt_at) > due.getTime()) return Promise.resolve(null);
    Object.assign(cur, { lease_owner: owner, lease_until: new Date(this.clock() + ttl).toISOString(), fence: cur.fence + 1 });
    return Promise.resolve(this.copy(cur));
  }
  renewLease(i: Intent, ttl: number) {
    const cur = this.owned(i);
    if (!cur || !this.alive(cur)) return Promise.resolve(false);
    cur.lease_until = new Date(this.clock() + ttl).toISOString();
    return Promise.resolve(true);
  }
  releaseLease(i: Intent) {
    const cur = this.owned(i);
    if (cur) Object.assign(cur, { lease_owner: null, lease_until: null });
    return Promise.resolve();
  }
  authorizeWrite(i: Intent, actionId: string, ttl: number, minEvidence: Date) {
    const cur = this.owned(i);
    if (!cur || !this.alive(cur)) return Promise.resolve("lease_lost");
    if (cur.dry_run) return Promise.resolve("dry_run");
    if (!["pending", "enforcing"].includes(cur.status)) return Promise.resolve("intent_closed");
    if (!this.settings.get(cur.organization_id)?.writes_enabled) return Promise.resolve("kill_switch");
    const st = this.streaks.get(cur.connection_id);
    if (!st || st.down_id !== cur.episode_id) return Promise.resolve("reconnected");
    if (!st.confirmed_at || st.stale) return Promise.resolve("reconfirming");
    if (Date.parse(st.updated_at) < minEvidence.getTime()) return Promise.resolve("evidence_stale");
    if (this.instances.find((x) => x.id === cur.connection_id)?.last_real_whatsapp_state === "CONNECTED") {
      return Promise.resolve("instance_reports_connected");
    }
    cur.lease_until = new Date(this.clock() + ttl).toISOString();
    const action = this.actions.find((a) => a.id === actionId && a.intent_id === cur.id && ["planned", "retry", "unconfirmed"].includes(a.result));
    if (!action) return Promise.resolve("action_closed");
    Object.assign(action, { write_sent: true, fence: cur.fence });
    return Promise.resolve("ok");
  }
  updateIntent(i: Intent, p: Partial<Intent>, n?: Notification | null) {
    const cur = this.owned(i);
    const to = p.status ?? cur?.status;
    const allowed = to === cur?.status ||
      (["pending", "enforcing"].includes(cur?.status ?? "") && ["pending", "enforcing", "blocked", "cancelled", "recovered"].includes(to!));
    if (!cur || !this.alive(cur) || cur.version !== i.version || !allowed) return Promise.resolve(null);
    Object.assign(cur, p, { version: cur.version + 1 });
    if (n) this.enqueueNotification(n);
    return Promise.resolve(this.copy(cur));
  }
  closeOnReconnect(id: string, now: Date) {
    const cur = this.intents.find((x) => x.id === id);
    if (!cur || !["pending", "enforcing", "held", "blocked"].includes(cur.status)) return Promise.resolve(null);
    if (this.streaks.get(cur.connection_id)?.down_id === cur.episode_id) return Promise.resolve(null);
    const status = !cur.dry_run || this.actions.some((a) => a.intent_id === id) ? "recovered" as const : "cancelled" as const;
    Object.assign(cur, { status, status_reason: "reconnected", next_attempt_at: status === "recovered" ? now.toISOString() : null, version: cur.version + 1 });
    return Promise.resolve(status);
  }
  listActions(id: string) { return Promise.resolve(this.copy(this.actions.filter((a) => a.intent_id === id))); }
  private fenced(intentId: string, fence: number) {
    const i = this.intents.find((x) => x.id === intentId);
    if (!i || i.fence !== fence || !this.alive(i)) throw new LeaseLostError();
  }
  private episodeOpen(intentId: string) {
    const i = this.intents.find((x) => x.id === intentId)!;
    if (!["pending", "enforcing"].includes(i.status) || this.streaks.get(i.connection_id)?.down_id !== i.episode_id) {
      throw new LeaseLostError();
    }
  }
  async createAction(a: Parameters<GuardStore["createAction"]>[0]) {
    this.fenced(a.intent_id, a.fence);
    this.episodeOpen(a.intent_id);
    const cur = this.actions.find((x) => x.idempotency_key === a.idempotency_key) ??
      this.actions.find((x) => x.intent_id === a.intent_id && x.object_id === a.object_id && ["planned", "retry", "unconfirmed"].includes(x.result));
    if (cur) return this.copy(cur);
    const action = { ...a, id: this.id("action") };
    this.actions.push(action);
    return this.copy(action);
  }
  async updateAction(id: string, p: Parameters<GuardStore["updateAction"]>[1]) {
    const cur = this.actions.find((x) => x.id === id)!;
    this.fenced(cur.intent_id, p.fence);
    if (p.write_sent && !cur.write_sent) this.episodeOpen(cur.intent_id);
    Object.assign(cur, p);
    return this.copy(cur);
  }
  enqueueNotification(n: Notification) {
    if (this.notifications.some((x) => x.dedupe_key === n.dedupe_key)) return Promise.resolve(false);
    this.notifications.push(n);
    return Promise.resolve(true);
  }
}

export interface FakeCampaign { id: string; account: string; name: string; status: string; adsets: { id: string; name: string; status: string }[] }

export class FakeMeta {
  writes: string[] = [];
  reads = 0;
  /** objeto -> erros a lançar nas próximas tentativas de pausa */
  failPause = new Map<string, MetaError[]>();
  failAll: MetaError | null = null;
  /** pausa processada pela Meta, mas a resposta se perde */
  loseResponse = new Set<string>();
  /** roda antes de cada chamada (simula demora, concorrência ou interrupção) */
  onCall: ((op: string, id: string) => void | Promise<void>) | null = null;
  failAdSets: MetaError | null = null;
  constructor(public campaigns: FakeCampaign[]) {}

  find(id: string): { status: string } | undefined {
    for (const c of this.campaigns) {
      if (c.id === id) return c;
      const s = c.adsets.find((a) => a.id === id);
      if (s) return s;
    }
  }

  client(allowWrites: boolean, beforeRequest?: () => Promise<void>): MetaClient {
    const guard = async (op: string, id: string) => {
      if (op !== "pause") await beforeRequest?.(); // como o cliente real: nada antes do POST
      await this.onCall?.(op, id);
      if (this.failAll) throw this.failAll;
      this.reads++;
    };
    return {
      listCampaigns: async (acc) => {
        await guard("campaigns", acc);
        return this.campaigns.filter((c) => c.account === acc && c.status === "ACTIVE").map((c): MetaObject => ({ id: c.id, name: c.name, status: c.status }));
      },
      listAdSets: async (id) => {
        await guard("adsets", id);
        if (this.failAdSets) throw this.failAdSets;
        return this.campaigns.find((c) => c.id === id)!.adsets.map((s) => ({ ...s, campaign_id: id }));
      },
      getObjects: async (ids) => {
        await guard("get", ids.join(","));
        return Object.fromEntries(ids.map((id) => [id, { id, status: this.find(id)!.status }]));
      },
      pause: async (id) => {
        if (!allowWrites) throw new MetaError("other", "writes_disabled_dry_run");
        await guard("pause", id);
        const queued = this.failPause.get(id)?.shift();
        if (queued) throw queued;
        this.writes.push(id);
        this.find(id)!.status = "PAUSED";
        if (this.loseResponse.delete(id)) throw new MetaError("transient", "timeout");
      },
    };
  }
}
