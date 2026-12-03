/**
 * Contagem de confirmações para PAUSA, independente da contagem do ALERTA (que não muda).
 * Só resposta explícita de desconexão soma; inconclusiva zera; conectada zera e inicia nova geração.
 */
export const MIN_SPACING_MS = 59_000;
export const STALE_GAP_MS = 10 * 60_000;

export type ObservationKind = "connected" | "disconnected" | "inconclusive";

export interface Observation {
  organization_id: string;
  connection_id: string;
  kind: ObservationKind;
  /** estado explícito ou motivo da inconclusão */
  detail: string;
  at: Date;
}

export interface Streak {
  connection_id: string;
  organization_id: string;
  episode_id: string | null;
  streak: number;
  generation: number;
  first_disconnect_at: string | null;
  last_disconnect_at: string | null;
  last_result: string;
  updated_at: string;
}

/** `instance.status` compatível com queda. Vazio = a resposta só trouxe o estado explícito. */
const DOWN_STATES = new Set(["", "DISCONNECTED", "CLOSE", "CLOSED", "LOGGED_OUT", "LOGGEDOUT", "OFFLINE", "WAITING_QR"]);

export function observationFromProbe(
  conn: { id: string; organization_id: string },
  probe: { kind: ObservationKind; state?: string; reason?: string },
  at: Date,
  instanceState = "",
): Observation {
  const raw = instanceState.trim().toUpperCase();
  let detail = String(probe.state ?? probe.reason ?? "");
  // Para pausar anúncios, estado transitório, contraditório ou desconhecido nunca é evidência.
  let kind = /HIBERNAT|CONNECTING/i.test(detail) ? "inconclusive" : probe.kind;
  if (kind === "disconnected" && !DOWN_STATES.has(raw)) kind = "inconclusive";
  if (raw) detail = `${detail}/instance=${raw}`; // gravado para conferir na simulação o que a UazAPI devolve
  return { organization_id: conn.organization_id, connection_id: conn.id, kind, detail, at };
}

export function nextStreak(prev: Streak | null, obs: Observation, episodeId: string | null): Streak {
  // gravação atrasada de um tick anterior nunca sobrescreve observação mais nova
  if (prev && obs.at.getTime() < Date.parse(prev.updated_at)) return prev;
  const at = obs.at.toISOString();
  const base: Streak = {
    connection_id: obs.connection_id,
    organization_id: obs.organization_id,
    episode_id: episodeId ?? prev?.episode_id ?? null,
    streak: prev?.streak ?? 0,
    generation: prev?.generation ?? 0,
    first_disconnect_at: prev?.first_disconnect_at ?? null,
    last_disconnect_at: prev?.last_disconnect_at ?? null,
    last_result: `${obs.kind}:${obs.detail}`, // inclui o instance.status bruto, para conferir na simulação
    updated_at: at,
  };
  if (obs.kind === "connected") {
    const wasDown = (prev?.streak ?? 0) > 0 || prev?.last_disconnect_at != null;
    return { ...base, streak: 0, generation: base.generation + (wasDown ? 1 : 0), first_disconnect_at: null, last_disconnect_at: null };
  }
  if (obs.kind === "inconclusive") return { ...base, streak: 0, first_disconnect_at: null };

  const last = prev?.last_disconnect_at ? Date.parse(prev.last_disconnect_at) : NaN;
  const sameEpisode = !prev?.episode_id || !episodeId || prev.episode_id === episodeId;
  const continuing = (prev?.streak ?? 0) > 0 && sameEpisode && obs.at.getTime() - last <= STALE_GAP_MS;
  if (continuing && obs.at.getTime() - last < MIN_SPACING_MS) return prev!; // consulta duplicada não conta
  return {
    ...base,
    streak: continuing ? base.streak + 1 : 1,
    first_disconnect_at: continuing ? base.first_disconnect_at : at,
    last_disconnect_at: at,
  };
}
