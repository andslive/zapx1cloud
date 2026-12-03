/**
 * A MESMA consulta de status do alerta, guardando também o `instance.status` bruto: a classificação do alerta
 * reduz `connected:false` a DISCONNECTED mesmo quando a instância está hibernada. Nenhuma chamada extra.
 */
import { probeInstance, type StatusProbe } from "../connection-alerts/status.ts";

export async function probeWithInstanceState(
  uazapiUrl: string,
  token: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ result: StatusProbe; instanceState: string }> {
  const f = opts.fetchImpl ?? fetch;
  let instanceState = "";
  const capture = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await f(input, init);
    const body = await res.clone().json().catch(() => null);
    const raw = body?.instance?.status;
    instanceState = typeof raw === "string" ? raw.slice(0, 40) : "";
    return res;
  }) as typeof fetch;
  const result = await probeInstance(uazapiUrl, token, { ...opts, fetchImpl: capture });
  return { result, instanceState };
}
