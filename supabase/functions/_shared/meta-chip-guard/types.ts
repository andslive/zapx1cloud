import type { ChipCode, InstanceRef } from "./match.ts";
import type { Streak } from "./streak.ts";

export type IntentStatus = "pending" | "enforcing" | "held" | "blocked" | "failed" | "cancelled" | "recovered";

export interface Intent {
  id: string;
  organization_id: string;
  connection_id: string;
  ad_code: string | null;
  episode_id: string;
  generation: number;
  dry_run: boolean;
  status: IntentStatus;
  status_reason: string | null;
  attempts: number;
  next_attempt_at: string | null;
  approved_at: string | null;
  version: number;
  created_at: string;
}

export type NewIntent = Omit<Intent, "id" | "version" | "created_at" | "attempts" | "approved_at">;

export type ActionResult =
  | "planned" | "paused" | "already_paused" | "unconfirmed" | "retry" | "failed" | "dry_run" | "blocked" | "conflict" | "abandoned";

export interface Action {
  id: string;
  intent_id: string;
  organization_id: string;
  connection_id: string;
  ad_code: string;
  episode_id: string;
  ad_account_id: string;
  campaign_id: string;
  adset_id: string | null;
  object_type: "campaign" | "adset";
  object_id: string;
  object_name: string;
  kind: "pause" | "repause";
  status_before: string;
  status_requested: "PAUSED";
  status_confirmed: string | null;
  reason: "CHIP_DISCONNECTED";
  result: ActionResult;
  attempts: number;
  /** true quando um POST já foi enviado (mesmo sem resposta) */
  write_sent: boolean;
  error_code: string | null;
  idempotency_key: string;
  association_source: "name" | "manual";
  run_id: string;
  dry_run: boolean;
  created_at: string;
  confirmed_at: string | null;
}

export type NewAction = Omit<Action, "id">;

export interface Settings {
  organization_id: string;
  activated_at: string | null;
  breaker_tripped_at: string | null;
  breaker_reason: string | null;
  uazapi_unhealthy_until: string | null;
  last_heartbeat_at: string | null;
}

export interface EpisodeRef {
  id: string;
  connection_id: string;
  state: "pending" | "alerted" | "closed";
  suspected_at: string;
  recovered_since: string | null;
  close_reason: string | null;
}

export interface AdAccount {
  ad_account_id: string;
  name: string;
}

export interface CampaignLink {
  ad_account_id: string;
  campaign_id: string;
  connection_id: string;
  ad_code: string;
  source: "name" | "manual";
  status: "active" | "blocked";
}

export interface Notification {
  organization_id: string;
  kind: string;
  dedupe_key: string;
  message: string;
}

export interface GuardStore {
  getSettings(orgId: string): Promise<Settings | null>;
  listOrganizations(): Promise<string[]>;
  patchSettings(orgId: string, patch: Partial<Settings>): Promise<void>;

  getStreak(connectionId: string): Promise<Streak | null>;
  saveStreak(s: Streak): Promise<void>;
  latestEpisode(connectionId: string): Promise<EpisodeRef | null>;
  getEpisode(id: string): Promise<EpisodeRef | null>;
  /** Conexões distintas com suspeita desde `since` (exclui as já canceladas por recuperação). */
  recentDisconnects(orgId: string, since: Date): Promise<string[]>;

  listInstances(orgId: string): Promise<InstanceRef[]>;
  listChipCodes(orgId: string): Promise<ChipCode[]>;
  listAccounts(orgId: string): Promise<AdAccount[]>;
  getAccountToken(orgId: string, accountId: string): Promise<string | null>;
  listLinks(orgId: string): Promise<CampaignLink[]>;
  saveLink(orgId: string, link: CampaignLink): Promise<void>;

  /** Idempotente por (episode_id, generation, dry_run). */
  createIntent(i: NewIntent): Promise<{ created: boolean; intent: Intent }>;
  openIntents(connectionId: string): Promise<Intent[]>;
  listIntentsByStatus(orgId: string, statuses: IntentStatus[]): Promise<Intent[]>;
  /** Lock por intenção (compare-and-swap em version + prazo). null = outro executor pegou. */
  claimIntent(i: Intent, now: Date, leaseMs: number): Promise<Intent | null>;
  updateIntent(i: Intent, patch: Partial<Intent>): Promise<Intent | null>;

  listActions(intentId: string): Promise<Action[]>;
  /** Idempotente por idempotency_key. */
  createAction(a: NewAction): Promise<Action>;
  updateAction(id: string, patch: Partial<Action>): Promise<Action>;

  /** Fila de avisos; a chave repetida é ignorada. */
  enqueueNotification(n: Notification): Promise<boolean>;
}
