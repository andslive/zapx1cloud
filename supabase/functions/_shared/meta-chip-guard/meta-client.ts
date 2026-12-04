/**
 * Cliente mínimo da Marketing API: listar campanhas/conjuntos, ler status e pausar.
 * Não existe método de ativar. Com allowWrites=false (simulação) qualquer escrita lança antes da rede.
 * O token vai só no cabeçalho Authorization; nunca em URL, log ou mensagem de erro.
 */
export interface MetaObject {
  id: string;
  name?: string;
  status: string; // status CONFIGURADO
  effective_status?: string;
  campaign_id?: string;
}

export interface MetaClient {
  listCampaigns(accountId: string): Promise<MetaObject[]>;
  listAdSets(campaignId: string): Promise<MetaObject[]>;
  getObjects(ids: string[]): Promise<Record<string, MetaObject>>;
  pause(objectId: string): Promise<void>;
}

export type MetaErrorKind = "token" | "permission" | "rate_limit" | "transient" | "other";

export class MetaError extends Error {
  constructor(public kind: MetaErrorKind, public code: string, public retryAfterMs: number | null = null) {
    super(`meta_${kind}:${code}`);
    this.name = "MetaError";
  }
}

const HOST = "graph.facebook.com";
const MAX_PAGES = 40;
const LIVE_CAMPAIGN_STATUSES = ["ACTIVE", "IN_PROCESS", "WITH_ISSUES"];

export function classifyMetaError(httpStatus: number, body: any, headers?: Headers): MetaError {
  const e = body?.error ?? {};
  const code = Number(e.code ?? 0);
  const label = `${e.code ?? "http_" + httpStatus}${e.error_subcode ? "/" + e.error_subcode : ""}`;
  const retry = retryAfterMs(headers);
  if (code === 190 || code === 102) return new MetaError("token", label);
  if ([4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014)) return new MetaError("rate_limit", label, retry);
  if (code === 10 || (code >= 200 && code <= 299)) return new MetaError("permission", label);
  if (e.is_transient === true || code === 1 || code === 2 || httpStatus >= 500) return new MetaError("transient", label, retry);
  return new MetaError("other", label);
}

function retryAfterMs(headers?: Headers): number | null {
  if (!headers) return null;
  let ms = 0;
  try {
    const buc = JSON.parse(headers.get("x-business-use-case-usage") ?? "{}");
    for (const list of Object.values(buc) as any[]) {
      for (const item of list) ms = Math.max(ms, Number(item?.estimated_time_to_regain_access ?? 0) * 60_000);
    }
    const acc = JSON.parse(headers.get("x-ad-account-usage") ?? "{}");
    ms = Math.max(ms, Number(acc?.reset_time_duration ?? 0) * 1000);
  } catch { /* cabeçalho ilegível: usa o backoff */ }
  return ms > 0 ? ms : null;
}

const digits = (id: string) => {
  if (!/^\d{5,25}$/.test(id)) throw new MetaError("other", "invalid_object_id");
  return id;
};

export function createMetaClient(opts: {
  token: string;
  version: string;
  allowWrites: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** antes de cada LEITURA (inclusive cada página): o executor renova a posse aqui. Nunca antes do POST. */
  beforeRequest?: () => Promise<void>;
}): MetaClient {
  const f = opts.fetchImpl ?? fetch;
  const base = `https://${HOST}/${opts.version}`;

  async function call(url: string, init: RequestInit = {}): Promise<any> {
    // só antes de LEITURAS: entre a autorização e o POST não pode haver nada
    if ((init.method ?? "GET") === "GET") await opts.beforeRequest?.();
    let res: Response;
    try {
      res = await f(url, {
        ...init,
        redirect: "error",
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${opts.token}` },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (e) {
      // resultado desconhecido: quem escreveu precisa reler o status antes de repetir
      throw new MetaError("transient", (e as Error)?.name === "TimeoutError" ? "timeout" : "network");
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.error) throw classifyMetaError(res.status, body, res.headers);
    if (body === null) throw new MetaError("transient", "invalid_body");
    return body;
  }

  async function paginate(firstUrl: string): Promise<MetaObject[]> {
    const out: MetaObject[] = [];
    let url: string | null = firstUrl;
    for (let page = 0; url; page++) {
      if (page >= MAX_PAGES) throw new MetaError("other", "too_many_pages");
      const body: any = await call(url);
      if (!Array.isArray(body.data)) throw new MetaError("transient", "invalid_body");
      out.push(...body.data);
      url = null;
      if (body.paging?.next) {
        const next = new URL(String(body.paging.next));
        if (next.protocol !== "https:" || next.host !== HOST) throw new MetaError("other", "unexpected_paging_host");
        next.searchParams.delete("access_token");
        url = next.toString();
      }
    }
    return out;
  }

  return {
    listCampaigns(accountId) {
      const q = new URLSearchParams({
        fields: "id,name,status,effective_status",
        effective_status: JSON.stringify(LIVE_CAMPAIGN_STATUSES),
        limit: "200",
      });
      return paginate(`${base}/act_${digits(accountId)}/campaigns?${q}`);
    },
    async listAdSets(campaignId) {
      const q = new URLSearchParams({ fields: "id,name,campaign_id,status,effective_status", limit: "200" });
      const sets = await paginate(`${base}/${digits(campaignId)}/adsets?${q}`);
      // vínculo pelo campaign_id, nunca pelo nome
      return sets.filter((s) => s.campaign_id === campaignId);
    },
    async getObjects(ids) {
      const out: Record<string, MetaObject> = {};
      for (let i = 0; i < ids.length; i += 50) {
        const chunk = ids.slice(i, i + 50).map(digits);
        const q = new URLSearchParams({ ids: chunk.join(","), fields: "id,status,effective_status" });
        Object.assign(out, await call(`${base}/?${q}`));
      }
      return out;
    },
    async pause(objectId) {
      if (!opts.allowWrites) throw new MetaError("other", "writes_disabled_dry_run");
      const body = await call(`${base}/${digits(objectId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ status: "PAUSED" }).toString(),
      });
      if (body.success !== true) throw new MetaError("transient", "pause_not_acknowledged");
    },
  };
}
