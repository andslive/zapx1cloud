import type { ChipCode, InstanceRef } from "./match.ts";
import type { Streak } from "./streak.ts";

export type IntentStatus = "pending" | "enforcing" | "held" | "blocked" | "cancelled" | "recovered";

export interface Intent {
  id: string;
  organization_id: string;
  connection_id: string;
  ad_code: string | null;
  /** identificador da queda (down_id da contagem) */
  episode_id: string;
  dry_run: boolean;
  status: IntentStatus;
  status_reason: string | null;
  attempts: number;
  next_attempt_at: string | null;
  approved_at: string | null;
  version: number;
  /** posse do executor; fence cresce a cada posse */
  lease_owner: string | null;
  lease_until: string | null;
  fence: number;
  created_at: string;
}

export type NewIntent = Omit<
  Intent,
  "id" | "version" | "created_at" | "attempts" | "approved_at" | "lease_owner" | "lease_until" | "fence"
>;

/** Não existe resultado "desisti": o que não foi pausado continua em retry. */
export type ActionResult = "planned" | "paused" | "already_paused" | "unconfirmed" | "retry" | "dry_run" | "abandoned";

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
  next_attempt_at: string | null;
  /** (campanha) os conjuntos dela já foram listados */
  adsets_listed: boolean;
  idempotency_key: string;
  association_source: "name" | "manual";
  run_id: string;
  dry_run: boolean;
  /** posse sob a qual a linha foi gravada; o banco recusa posse antiga */
  fence: number;
  created_at: string;
  confirmed_at: string | null;
}

export type NewAction = Omit<Action, "id">;

export interface Settings {
  organization_id: string;
  activated_at: string | null;
  /** chave de emergência lida antes de CADA escrita */
  writes_enabled: boolean;
  /** preenchido pelo banco na primeira liberação de escrita */
  real_activated_at: string | null;
  last_heartbeat_at: string | null;
}

export interface AdAccount {
  ad_account_id: string;
  name: string;
  /** limite de requisições/token: não chamar antes disto */
  blocked_until: string | null;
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

export class LeaseLostError extends Error {
  constructor() {
    super("meta_guard_lease_lost");
    this.name = "LeaseLostError";
  }
}

export interface GuardStore {
  getSettings(orgId: string): Promise<Settings | null>;
  listOrganizations(): Promise<string[]>;
  /** Monotônico: nunca retrocede. */
  touchHeartbeat(orgId: string, at: Date): Promise<void>;

  getStreak(connectionId: string): Promise<Streak | null>;
  listStreaks(orgId: string): Promise<Streak[]>;
  /** Em lote, compare-and-set por linha. Devolve os connection_id aceitos. */
  saveStreaks(rows: Streak[]): Promise<string[]>;

  listInstances(orgId: string): Promise<InstanceRef[]>;
  listChipCodes(orgId: string): Promise<ChipCode[]>;
  listAccounts(orgId: string): Promise<AdAccount[]>;
  getAccountToken(orgId: string, accountId: string): Promise<string | null>;
  blockAccount(orgId: string, accountId: string, until: string): Promise<void>;
  listLinks(orgId: string): Promise<CampaignLink[]>;
  saveLink(orgId: string, link: CampaignLink): Promise<void>;

  /**
   * Cria (ou reavalia, se estava blocked) a intenção, só se o episódio ainda é a queda atual confirmada.
   * Idempotente por (episode_id, dry_run). null = nada mudou.
   */
  openIntent(i: NewIntent): Promise<Intent | null>;
  /** pending, enforcing, held e blocked */
  listOpenIntents(orgId: string): Promise<Intent[]>;
  listIntentsByStatus(orgId: string, statuses: IntentStatus[]): Promise<Intent[]>;
  /** Posse com prazo (relógio do banco). null = outro executor está com ela ou não está vencida. */
  claimIntent(i: Intent, owner: string, ttlMs: number, due: Date): Promise<Intent | null>;
  /** false = a posse mudou de mãos. */
  renewLease(i: Intent, ttlMs: number): Promise<boolean>;
  releaseLease(i: Intent): Promise<void>;
  /**
   * Última operação antes de um POST, numa transação: posse, status, chave de emergência, queda atual e cadastro.
   * "ok" já registra a ação como enviada (write_sent).
   */
  authorizeWrite(i: Intent, actionId: string, ttlMs: number, minEvidence: Date): Promise<string>;
  /**
   * Única escrita do executor na intenção: exige posse vigente e a versão lida. O aviso entra na mesma transação.
   * null = recusada.
   */
  updateIntent(i: Intent, patch: Partial<Intent>, notification?: Notification | null): Promise<Intent | null>;
  /** Heartbeat: encerra a intenção se aquela queda deixou de ser a atual. null = nada a fazer. */
  closeOnReconnect(intentId: string, now: Date): Promise<"recovered" | "cancelled" | null>;

  listActions(intentId: string): Promise<Action[]>;
  /** Idempotente por idempotency_key e por ação em aberto do objeto. Lança LeaseLostError se a posse mudou. */
  createAction(a: NewAction): Promise<Action>;
  /** Lança LeaseLostError se a posse mudou. */
  updateAction(id: string, patch: Partial<Action> & { fence: number }): Promise<Action>;

  /** Fila de avisos; a chave repetida é ignorada. */
  enqueueNotification(n: Notification): Promise<boolean>;
}
