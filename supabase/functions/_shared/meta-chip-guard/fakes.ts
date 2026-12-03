/** Banco e Meta em memória para testes e simulação. Nunca usado em produção. */
import type { ChipCode, InstanceRef } from "./match.ts";
import { MetaError, type MetaClient, type MetaObject } from "./meta-client.ts";
import type { Streak } from "./streak.ts";
import type { Action, AdAccount, CampaignLink, GuardStore, Intent, Notification, Settings } from "./types.ts";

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
  private copy = <T>(v: T): T => (v == null ? v : structuredClone(v));
  private id = (p: string) => `${p}-${++this.seq}`;

  getSettings(o: string) { return Promise.resolve(this.copy(this.settings.get(o) ?? null)); }
  listOrganizations() { return Promise.resolve([...this.settings.keys()]); }
  patchSettings(o: string, p: Partial<Settings>) { this.settings.set(o, { ...this.settings.get(o)!, ...p }); return Promise.resolve(); }
  getStreak(c: string) { return Promise.resolve(this.copy(this.streaks.get(c) ?? null)); }
  listStreaks(o: string) { return Promise.resolve(this.copy([...this.streaks.values()].filter((s) => s.organization_id === o))); }
  saveStreaks(rows: Streak[]) {
    for (const s of rows) {
      const cur = this.streaks.get(s.connection_id);
      if (!cur || cur.updated_at <= s.updated_at) this.streaks.set(s.connection_id, this.copy(s));
    }
    return Promise.resolve();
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
  createIntent(i: Parameters<GuardStore["createIntent"]>[0]) {
    const cur = this.intents.find((x) => x.episode_id === i.episode_id && x.dry_run === i.dry_run);
    if (cur) return Promise.resolve({ created: false, intent: this.copy(cur) });
    const intent: Intent = { ...i, id: this.id("intent"), version: 0, attempts: 0, approved_at: null, created_at: new Date(this.seq).toISOString() };
    this.intents.push(intent);
    return Promise.resolve({ created: true, intent: this.copy(intent) });
  }
  listOpenIntents(o: string) {
    return Promise.resolve(this.copy(this.intents.filter((i) => i.organization_id === o && ["pending", "enforcing", "held", "blocked"].includes(i.status))));
  }
  listIntentsByStatus(o: string, s: Intent["status"][]) { return Promise.resolve(this.copy(this.intents.filter((i) => i.organization_id === o && s.includes(i.status)))); }
  claimIntent(i: Intent, now: Date, lease: number) { return this.updateIntent(i, { next_attempt_at: new Date(now.getTime() + lease).toISOString() }); }
  updateIntent(i: Intent, p: Partial<Intent>) {
    const cur = this.intents.find((x) => x.id === i.id);
    if (!cur || cur.version !== i.version) return Promise.resolve(null);
    Object.assign(cur, p, { version: cur.version + 1 });
    return Promise.resolve(this.copy(cur));
  }
  listActions(id: string) { return Promise.resolve(this.copy(this.actions.filter((a) => a.intent_id === id))); }
  createAction(a: Parameters<GuardStore["createAction"]>[0]) {
    const cur = this.actions.find((x) => x.idempotency_key === a.idempotency_key);
    if (cur) return Promise.resolve(this.copy(cur));
    const action = { ...a, id: this.id("action") };
    this.actions.push(action);
    return Promise.resolve(this.copy(action));
  }
  updateAction(id: string, p: Partial<Action>) {
    const cur = this.actions.find((x) => x.id === id)!;
    Object.assign(cur, p);
    return Promise.resolve(this.copy(cur));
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
  failAdSets: MetaError | null = null;
  constructor(public campaigns: FakeCampaign[]) {}

  find(id: string): { status: string } | undefined {
    for (const c of this.campaigns) {
      if (c.id === id) return c;
      const s = c.adsets.find((a) => a.id === id);
      if (s) return s;
    }
  }

  client(allowWrites: boolean): MetaClient {
    const guard = () => { if (this.failAll) throw this.failAll; this.reads++; };
    return {
      listCampaigns: async (acc) => {
        guard();
        return this.campaigns.filter((c) => c.account === acc && c.status === "ACTIVE").map((c): MetaObject => ({ id: c.id, name: c.name, status: c.status }));
      },
      listAdSets: async (id) => {
        guard();
        if (this.failAdSets) throw this.failAdSets;
        return this.campaigns.find((c) => c.id === id)!.adsets.map((s) => ({ ...s, campaign_id: id }));
      },
      getObjects: async (ids) => {
        guard();
        return Object.fromEntries(ids.map((id) => [id, { id, status: this.find(id)!.status }]));
      },
      pause: async (id) => {
        if (!allowWrites) throw new MetaError("other", "writes_disabled_dry_run");
        guard();
        const queued = this.failPause.get(id)?.shift();
        if (queued) throw queued;
        this.writes.push(id);
        this.find(id)!.status = "PAUSED";
      },
    };
  }
}
