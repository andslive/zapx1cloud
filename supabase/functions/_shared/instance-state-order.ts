/**
 * Ordem temporal do estado das instâncias (migration 20261204100000). Quem grava o resultado de uma consulta (heartbeat,
 * webhook, proxy) declara o horário em que ela começou; o banco descarta a gravação inteira se já houver estado mais novo.
 */
/**
 * ready = migration aplicada e gatilho ativo: a gravação é ordenada.
 * absent = não há ordenação (migration ausente ou gatilho removido). unavailable = não foi possível saber.
 * Só o heartbeat, que é quem reconcilia, grava fora de `ready`.
 */
export interface StateOrder {
  mode: "ready" | "absent" | "unavailable";
  /** diferença entre o relógio do banco e o desta execução */
  offsetMs: number;
}

export type StateWrite =
  | { result: "applied"; row: Record<string, any> }
  | { result: "stale" }
  | { result: "error" }
  /** não gravou porque a ordenação não está disponível */
  | { result: "skipped" };

/** sem leitura do relógio do banco, a observação declarada é envelhecida: na dúvida perde para a que já está lá */
const UNKNOWN_CLOCK_BIAS_MS = -5_000;
const DIAGNOSTIC_EVERY_MS = 10 * 60_000;
const diagnosed = new Map<string, number>();

export async function loadStateOrder(db: any, log: (event: string, fields: Record<string, unknown>) => void): Promise<StateOrder> {
  const { data, error } = await db.rpc("evolution_state_clock");
  // medido na volta: na dúvida a observação fica um pouco mais ANTIGA, nunca mais nova
  const offsetMs = Date.parse(data) - Date.now();
  if (!error && Number.isFinite(offsetMs)) return { mode: "ready", offsetMs };
  // PGRST202 = função inexistente; null sem erro = gatilho ausente ou desabilitado
  const mode = error?.code === "PGRST202" || (!error && data === null) ? "absent" : "unavailable";
  // uma linha por situação a cada 10 min por isolate
  if (Date.now() - (diagnosed.get(mode) ?? -Infinity) >= DIAGNOSTIC_EVERY_MS) {
    diagnosed.set(mode, Date.now());
    log("state_ordering_not_ready", { mode, code: error?.code ?? "no_clock" });
  }
  return { mode, offsetMs: mode === "unavailable" ? UNKNOWN_CLOCK_BIAS_MS : 0 };
}

export const observedNow = (order: StateOrder) => new Date(Date.now() + order.offsetMs);

/** id da instância, ou os filtros da gravação */
export type StateTarget = string | ((query: any) => any);

export async function writeInstanceState(
  db: any,
  order: StateOrder,
  target: StateTarget,
  observedAt: Date,
  patch: Record<string, unknown>,
): Promise<StateWrite> {
  // `absent` não tem a coluna ou o gatilho; nos demais o horário é declarado (sem as colunas, a gravação falha)
  const payload = order.mode === "absent" ? patch : { ...patch, pending_observed_at: observedAt.toISOString() };
  const update = db.from("evolution_instances").update(payload);
  const { data, error } = await (typeof target === "string" ? update.eq("id", target) : target(update)).select("*");
  if (error) {
    console.error("[instance-state] write failed:", error.code ?? error.message);
    return { result: "error" };
  }
  return data?.length ? { result: "applied", row: data[0] } : { result: "stale" };
}

/** Webhook e proxy: gravam estado SOMENTE com a ordenação ativa. Fora disso, quem reconcilia é o heartbeat. */
export async function writeOrderedState(
  db: any,
  order: StateOrder,
  target: StateTarget,
  observedAt: Date,
  patch: Record<string, unknown>,
): Promise<StateWrite> {
  if (order.mode !== "ready") return { result: "skipped" };
  return await writeInstanceState(db, order, target, observedAt, patch);
}
