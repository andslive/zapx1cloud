// deno test --no-check src/lib/funnel-document-limits.test.ts
// Sem imports remotos nem tipos do Deno: o arquivo fica dentro do escopo do tsc (src/) sem gerar erros.
declare const Deno: { test: (name: string, fn: () => void | Promise<void>) => void };

function assert(cond: unknown, msg = "asserção falhou"): void {
  if (!cond) throw new Error(msg);
}
function assertEquals<T>(actual: T, expected: T): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`esperado ${JSON.stringify(expected)}, recebido ${JSON.stringify(actual)}`);
  }
}
async function assertRejects(fn: () => Promise<unknown>, _cls: unknown, contains: string): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(String((e as Error).message).includes(contains), `mensagem sem "${contains}": ${(e as Error).message}`);
    return;
  }
  throw new Error("deveria ter rejeitado");
}
import { FUNNEL_DOCUMENT_MAX_BYTES, FUNNEL_DOCUMENT_MAX_MB, fileTooLargeMessage, formatMB, isWithinSizeLimit } from "./funnel-document-limits.ts";
import { encodeStoragePath, uploadWithProgress } from "./storage-upload-progress.ts";

const MB = 1024 * 1024;

Deno.test("limite do bloco documento é 50 MB, centralizado", () => {
  assertEquals(FUNNEL_DOCUMENT_MAX_MB, 50);
  assertEquals(FUNNEL_DOCUMENT_MAX_BYTES, 52428800);
});

Deno.test("tamanhos pedidos: 15, 16, 25, 49 e exatamente 50 MB passam; 50 MB + 1 byte, 51 e 100 MB bloqueiam", () => {
  for (const mb of [5, 15, 16, 25, 49, 50]) assert(isWithinSizeLimit(mb * MB, FUNNEL_DOCUMENT_MAX_MB), `${mb} MB deveria passar`);
  assert(!isWithinSizeLimit(50 * MB + 1, FUNNEL_DOCUMENT_MAX_MB));
  assert(!isWithinSizeLimit(51 * MB, FUNNEL_DOCUMENT_MAX_MB));
  assert(!isWithinSizeLimit(100 * MB, FUNNEL_DOCUMENT_MAX_MB));
  assert(!isWithinSizeLimit(0, FUNNEL_DOCUMENT_MAX_MB));
  assert(!isWithinSizeLimit(NaN, FUNNEL_DOCUMENT_MAX_MB));
});

Deno.test("limite em bytes do frontend é idêntico ao do bucket product-documents (52428800) e da faixa de 50 MB do Storage", () => {
  assertEquals(FUNNEL_DOCUMENT_MAX_BYTES, 52428800);
  assert(isWithinSizeLimit(52428800, FUNNEL_DOCUMENT_MAX_MB));
  assert(!isWithinSizeLimit(52428801, FUNNEL_DOCUMENT_MAX_MB));
});

Deno.test("limite padrão antigo (15 MB) segue valendo para quem não passa maxSizeMB", () => {
  assert(isWithinSizeLimit(15 * MB, 15));
  assert(!isWithinSizeLimit(16 * MB, 15));
});

Deno.test("mensagem de erro cita nome, tamanho e o limite", () => {
  assertEquals(fileTooLargeMessage("Cartinha.pdf", 120 * MB, 50), "Arquivo Cartinha.pdf muito grande (120,0 MB). Máximo 50MB.");
  assertEquals(formatMB(1.5 * MB), "1,5 MB");
});

Deno.test("caminho do storage é codificado por segmento", () => {
  assertEquals(encodeStoragePath("org/funnels/p/documents/b/1-a b.pdf"), "org/funnels/p/documents/b/1-a%20b.pdf");
});

// ---- XHR falso ----
class FakeXHR {
  status = 0; responseText = ""; timeout = 0;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null; onerror: (() => void) | null = null; ontimeout: (() => void) | null = null; onabort: (() => void) | null = null;
  headers: Record<string, string> = {}; method = ""; url = ""; sent: unknown = null;
  constructor(public script: (x: FakeXHR) => void) {}
  open(m: string, u: string) { this.method = m; this.url = u; }
  setRequestHeader(k: string, v: string) { this.headers[k] = v; }
  send(b: unknown) { this.sent = b; queueMicrotask(() => this.script(this)); }
  abort() { this.onabort?.(); }
}
const run = (script: (x: FakeXHR) => void, extra: Record<string, unknown> = {}) => {
  const x = new FakeXHR(script); const progress: number[] = [];
  const p = uploadWithProgress({
    supabaseUrl: "https://p.supabase.co/", apiKey: "pub", accessToken: "tok", bucket: "funnel-assets",
    path: "org/funnels/p/documents/b/1-a.pdf", file: new Blob([new Uint8Array(1024)]), upsert: true,
    onProgress: (n) => progress.push(n), xhrFactory: () => x as unknown as XMLHttpRequest, ...extra,
  });
  return { x, p, progress };
};

Deno.test("upload ok: progresso, URL, cabeçalhos e multipart com cacheControl 3600", async () => {
  const { x, p, progress } = run((x) => { x.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 }); x.status = 200; x.onload?.(); });
  await p;
  assertEquals(progress, [50, 100]);
  assertEquals(x.method, "POST");
  assertEquals(x.url, "https://p.supabase.co/storage/v1/object/funnel-assets/org/funnels/p/documents/b/1-a.pdf");
  assertEquals(x.headers["x-upsert"], "true");
  assertEquals(x.headers["Authorization"], "Bearer tok");
  assertEquals((x.sent as FormData).get("cacheControl"), "3600");
});

Deno.test("falha de armazenamento (413/403) rejeita com a mensagem do servidor e não resolve", async () => {
  const { p } = run((x) => { x.status = 413; x.responseText = JSON.stringify({ message: "The object exceeded the maximum allowed size" }); x.onload?.(); });
  await assertRejects(() => p, Error, "HTTP 413");
  const r2 = run((x) => { x.status = 403; x.responseText = "<html>"; x.onload?.(); });
  await assertRejects(() => r2.p, Error, "HTTP 403");
});

Deno.test("upload interrompido: erro de rede, timeout e cancelamento rejeitam", async () => {
  await assertRejects(() => run((x) => x.onerror?.()).p, Error, "Falha de rede");
  await assertRejects(() => run((x) => x.ontimeout?.()).p, Error, "Tempo esgotado");
  const ac = new AbortController();
  const r = run(() => { /* nunca responde */ }, { signal: ac.signal });
  queueMicrotask(() => ac.abort());
  await assertRejects(() => r.p, Error, "cancelado");
});

Deno.test("arquivos reais de 15, 16, 25, 49 e 50 MB entram no multipart com o tamanho exato; acima de 50 MB é barrado antes do upload", async () => {
  for (const mb of [15, 16, 25, 49, 50]) {
    const file = new Blob([new Uint8Array(mb * MB)]);
    assert(isWithinSizeLimit(file.size, FUNNEL_DOCUMENT_MAX_MB), `${mb} MB deveria ser aceito`);
    const { x, p } = run((x) => { x.status = 200; x.onload?.(); }, { file });
    await p;
    assertEquals((x.sent as FormData).get("") instanceof Blob ? ((x.sent as FormData).get("") as Blob).size : -1, mb * MB);
  }
  const grande = new Blob([new Uint8Array(51 * MB)]);
  assert(!isWithinSizeLimit(grande.size, FUNNEL_DOCUMENT_MAX_MB), "51 MB deveria ser bloqueado");
});
