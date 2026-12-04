/**
 * Contagem de confirmações para PAUSA, independente do ALERTA (que não muda).
 * Anti-oscilação só ANTES da confirmação; depois de confirmada, a queda fica travada até uma resposta CONNECTED.
 */
import { classifyStatus } from "../connection-alerts/status.ts";

export const MIN_SPACING_MS = 45_000;
export const STALE_GAP_MS = 10 * 60_000;

export type ObservationKind = "connected" | "disconnected" | "inconclusive";

export interface Observation {
  organization_id: string;
  connection_id: string;
  kind: ObservationKind;
  /** estado explícito, instance.status bruto e motivo informado (para auditoria) */
  detail: string;
  /** INÍCIO da consulta: resposta travada que chega depois nunca vence uma consulta mais nova */
  at: Date;
}

export interface Streak {
  connection_id: string;
  organization_id: string;
  /** identificador desta queda (nasce na 1ª desconexão, morre na reconexão) */
  down_id: string | null;
  streak: number;
  confirmed_at: string | null;
  /** houve lacuna sem observação: exige reconfirmar antes de agir */
  stale: boolean;
  /** última vez que o guard viu CONNECTED */
  armed_at: string | null;
  outage_started_at: string | null;
  last_disconnect_at: string | null;
  last_result: string;
  /** início da consulta que gerou este estado */
  updated_at: string;
  /** compare-and-set entre execuções do heartbeat */
  version: number;
}

const DOWN_INSTANCE_STATES = new Set(["DISCONNECTED", "CLOSE", "CLOSED", "LOGGED_OUT", "LOGGEDOUT", "OFFLINE"]);

const safeText = (v: unknown) => (typeof v === "string" ? v.replace(/\d{6,}/g, "<num>").slice(0, 60) : "");

/**
 * A partir da MESMA resposta de /instance/status que o heartbeat já obteve. Queda só vale com a resposta completa e
 * coerente (o formato observado em chips realmente caídos): connected=false, loggedIn=false, sem reset em curso e
 * instance.status de queda. O resto é inconclusivo.
 */
export function observationFromStatus(
  conn: { id: string; organization_id: string },
  httpOk: boolean,
  httpStatus: number,
  body: any,
  at: Date,
): Observation {
  const base = classifyStatus(httpOk, httpStatus, body);
  let kind: ObservationKind = base.kind;
  let detail = base.kind === "inconclusive" ? base.reason : base.state;
  const raw = safeText(body?.instance?.status).toUpperCase();
  if (kind === "connected") {
    // resposta contraditória não desfaz uma queda nem arma uma nova
    const s = body?.status;
    if (s?.connected === false || s?.loggedIn === false || DOWN_INSTANCE_STATES.has(raw)) kind = "inconclusive";
  }
  if (kind === "disconnected") {
    const s = body?.status;
    const coherent = !!s && typeof s === "object" && s.connected === false && s.loggedIn === false && s.resetting !== true &&
      DOWN_INSTANCE_STATES.has(raw);
    if (!coherent) kind = "inconclusive";
  }
  if (raw) detail = `${detail}/instance=${raw}`;
  const reason = safeText(body?.instance?.lastDisconnectReason);
  if (kind === "disconnected" && reason) detail = `${detail}/motivo=${reason}`;
  return { organization_id: conn.organization_id, connection_id: conn.id, kind, detail, at };
}

/** Comunicação falhou: nunca é evidência de queda. */
export function inconclusiveObservation(conn: { id: string; organization_id: string }, reason: string, at: Date): Observation {
  return { organization_id: conn.organization_id, connection_id: conn.id, kind: "inconclusive", detail: reason, at };
}

export function nextStreak(prev: Streak | null, obs: Observation, confirmations: number, newId: () => string): Streak {
  // consulta que não começou depois da que gerou o estado (atrasada ou repetida) nunca altera nada
  if (prev && obs.at.getTime() <= Date.parse(prev.updated_at)) return prev;
  const at = obs.at.toISOString();
  const s: Streak = prev ? { ...prev } : {
    connection_id: obs.connection_id, organization_id: obs.organization_id, down_id: null, streak: 0, confirmed_at: null,
    stale: false, armed_at: null, outage_started_at: null, last_disconnect_at: null, last_result: "", updated_at: at, version: 0,
  };
  const gap = !!prev && obs.at.getTime() - Date.parse(prev.updated_at) > STALE_GAP_MS;
  if (gap) {
    s.streak = 0;
    if (s.confirmed_at) s.stale = true;
    else s.down_id = null;
  }
  s.updated_at = at;
  s.version = (prev?.version ?? 0) + 1;
  s.last_result = `${obs.kind}:${obs.detail}`;

  if (obs.kind === "connected") {
    return { ...s, down_id: null, streak: 0, confirmed_at: null, stale: false, armed_at: at, outage_started_at: null, last_disconnect_at: null };
  }
  if (obs.kind === "inconclusive") {
    s.streak = 0; // interrompe a sequência, mas não é reconexão: uma queda já confirmada continua confirmada
    if (!s.confirmed_at) s.down_id = null;
    return s;
  }
  if (!gap && s.streak > 0 && s.last_disconnect_at && obs.at.getTime() - Date.parse(s.last_disconnect_at) < MIN_SPACING_MS) {
    return prev!; // consulta repetida não conta
  }
  s.streak += 1;
  s.down_id ??= newId();
  s.outage_started_at ??= at;
  s.last_disconnect_at = at;
  if (s.streak >= confirmations) {
    s.confirmed_at ??= at;
    s.stale = false;
  }
  return s;
}

/**
 * Pausa automática só para queda que o guard viu acontecer depois da ativação (viu CONNECTED depois dela). Quanto tempo
 * a UazAPI ficou sem responder no meio não importa. O que nunca foi visto conectado desde então é passivo.
 */
export function isFreshOutage(s: Streak, activatedAt: string | null): boolean {
  if (!activatedAt || !s.armed_at || !s.outage_started_at) return false;
  return Date.parse(s.armed_at) >= Date.parse(activatedAt);
}

/** Em modo real, a linha de corte também é a primeira vez que a escrita foi liberada. Sem ela, tudo é passivo. */
export function activationCutoff(
  settings: { activated_at: string | null; real_activated_at: string | null },
  dryRun: boolean,
): string | null {
  const { activated_at: a, real_activated_at: r } = settings;
  if (dryRun) return a;
  if (!a || !r) return null;
  return Date.parse(a) >= Date.parse(r) ? a : r;
}
