/**
 * Ordem temporal do estado das instâncias (migration 20261204100000). Quem grava o resultado de uma consulta (heartbeat,
 * webhook, proxy) declara o horário em que ela começou; o banco descarta a gravação inteira se já houver estado mais novo.
 */
export interface StateOrder {
  /** false = migration ainda não aplicada: grava como antes, sem proteção de ordem */
  enabled: boolean;
  /** diferença entre o relógio do banco e o desta execução */
  offsetMs: number;
}

export type StateWrite =
  | { result: "applied"; row: Record<string, any> }
  | { result: "stale" }
  | { result: "error" };

export async function loadStateOrder(db: any, log: (event: string, fields: Record<string, unknown>) => void): Promise<StateOrder> {
  const { data, error } = await db.rpc("evolution_state_clock");
  // medido na volta: na dúvida a observação fica um pouco mais ANTIGA, nunca mais nova
  const offsetMs = Date.parse(data) - Date.now();
  if (!error && Number.isFinite(offsetMs)) return { enabled: true, offsetMs };
  const missing = error?.code === "PGRST202";
  log("state_clock_unavailable", { code: error?.code ?? "invalid", ordering: !missing });
  return { enabled: !missing, offsetMs: 0 };
}

export const observedNow = (order: StateOrder) => new Date(Date.now() + order.offsetMs);

export async function writeInstanceState(
  db: any,
  order: StateOrder,
  id: string,
  observedAt: Date,
  patch: Record<string, unknown>,
): Promise<StateWrite> {
  const payload = order.enabled ? { ...patch, pending_observed_at: observedAt.toISOString() } : patch;
  const { data, error } = await db.from("evolution_instances").update(payload).eq("id", id).select("*");
  if (error) {
    console.error("[instance-state] write failed:", error.code ?? error.message);
    return { result: "error" };
  }
  return data?.length ? { result: "applied", row: data[0] } : { result: "stale" };
}
