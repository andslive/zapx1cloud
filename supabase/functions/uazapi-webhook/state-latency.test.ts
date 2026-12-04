// deno test --allow-all supabase/functions/uazapi-webhook/state-latency.test.ts
//
// Fase 2.5: a resposta do webhook não espera a consulta de status da UazAPI. Usa o handler REAL com um backend
// falso (PostgREST, funções e UazAPI): nenhuma rede, mensagem ou escrita de verdade.
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";

Deno.env.set("SUPABASE_URL", "http://sb.latency");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test");

const ORG = "11111111-1111-4111-8111-111111111111";
const instances = new Map<string, Record<string, unknown>>();
const instance = (n: number) => ({
  id: `00000000-0000-4000-8000-0000000000${n}`, organization_id: ORG, name: `chip${n}`, instance_token: `tok${n}`,
  provider: "uazapi", status: "disconnected", archived_at: null, phone_number: "5511988880000",
});

let calls: string[] = [];
/** consultas de status penduradas, liberadas pelo teste */
let release: (() => void)[] = [];
const background: Promise<unknown>[] = [];
let statusMode: "hang" | "timeout" | "fail" | "connected" | "bodyHang" = "hang";
/** relógio do banco: ordenação ativa, ausente (migration/gatilho) ou ilegível */
let clock: "ready" | "missing" | "null" | "error" = "ready";
/** chamadas ao banco que nunca respondem (só o prazo de quem chamou as encerra) */
let dbHang: string[] = [];
const pending = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const keep = setInterval(() => {}, 1000);
    const stop = () => { clearInterval(keep); reject(signal.reason); };
    signal.aborted ? stop() : signal.addEventListener("abort", stop);
  });

const originalFetch = globalThis.fetch;
async function fakeFetch(input: Request | URL | string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.pathname === "/instance/status") {
    calls.push(`STATUS ${req.headers.get("token")}`);
    if (statusMode === "timeout") throw new DOMException("timeout", "TimeoutError");
    if (statusMode === "fail") throw new TypeError("network");
    if (statusMode === "hang") await new Promise<void>((resolve) => release.push(resolve));
    if (statusMode === "bodyHang") {
      // cabeçalhos chegam, o corpo não: o prazo da consulta tem de encerrar também a leitura
      return new Response(new ReadableStream({
        start(controller) {
          const keep = setInterval(() => {}, 1000);
          init.signal?.addEventListener("abort", () => { clearInterval(keep); controller.error(init.signal!.reason); });
        },
      }));
    }
    return Response.json({ status: { connected: true, loggedIn: true }, instance: { status: "connected" } });
  }
  if (url.host !== "sb.latency") return Response.json({});
  const [, kind, , name, rpc] = url.pathname.split("/");
  if (kind === "functions") {
    calls.push(`FUNCTION ${name ?? url.pathname.split("/").pop()}`);
    return Response.json({ ok: true });
  }
  const table = name === "rpc" ? `rpc/${rpc}` : name;
  const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const field = table !== "evolution_instances" ? "" : body.includes('"status"') ? " status" : body.includes('"phone_number"') ? " phone" : "";
  const label = `${req.method} ${table}${field}`;
  calls.push(label);
  const one = req.headers.get("accept")?.includes("vnd.pgrst.object");
  if (dbHang.includes(label)) return await pending(init.signal ?? req.signal);
  if (table === "evolution_instances" && req.method === "GET") {
    const token = url.searchParams.get("instance_token")?.replace("eq.", "");
    const rows = [...instances.values()].filter((i) => !token || i.instance_token === token);
    return Response.json(one ? rows[0] ?? null : rows);
  }
  if (table === "platform_settings") return Response.json(one ? { uazapi_url: "http://uaz.latency" } : [{ uazapi_url: "http://uaz.latency" }]);
  if (table.startsWith("rpc/")) {
    if (table === "rpc/evolution_state_clock") {
      if (clock === "missing") return Response.json({ code: "PGRST202", message: "not found" }, { status: 404 });
      if (clock === "error") return Response.json({ code: "XX000", message: "falha" }, { status: 500 });
      return Response.json(clock === "null" ? null : new Date().toISOString());
    }
    return Response.json(null);
  }
  const row = { id: crypto.randomUUID(), organization_id: ORG };
  if (req.method === "POST") return Response.json(one ? row : [row], { status: 201 });
  if (one) return Response.json({ code: "PGRST116", message: "no rows" }, { status: 406 });
  return Response.json([]);
}

const quiet = { log: console.log, warn: console.warn, error: console.error };
function world() {
  globalThis.fetch = fakeFetch as typeof fetch;
  console.log = console.warn = console.error = () => {};
  (globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => background.push(p) };
  instances.clear();
  for (const n of [11, 12, 13, 14, 15, 16, 17]) instances.set(`tok${n}`, instance(n));
  calls = [];
  release = [];
  statusMode = "hang";
  clock = "ready";
  dbHang = [];
}
async function done() {
  statusMode = "connected";
  clock = "ready";
  dbHang = [];
  while (release.length || background.length) {
    release.splice(0).forEach((r) => r());
    await Promise.race([Promise.allSettled(background.splice(0)), new Promise((r) => setTimeout(r, 50))]);
  }
  globalThis.fetch = originalFetch;
  Object.assign(console, quiet);
  delete (globalThis as any).EdgeRuntime;
}

const { handleWebhookRequest, scheduleConnectionCheck, applyQrEvent } = await import("./index.ts");

let seq = 0;
const message = (n: number, extra: Record<string, unknown> = {}) => ({
  EventType: "messages", token: `tok${n}`, instanceName: `chip${n}`,
  data: {
    chatid: "5511977770000@s.whatsapp.net", fromMe: false, messageType: "Conversation", text: "oi", messageid: `M${++seq}`,
    senderName: "Lead", messageTimestamp: Date.now(), ...extra,
  },
});
const connection = (n: number, status: string) => ({ EventType: "connection", token: `tok${n}`, instanceName: `chip${n}`, instance: { status }, state: status });
const send = (payload: unknown) =>
  handleWebhookRequest(new Request("http://sb.latency/functions/v1/uazapi-webhook", { method: "POST", body: JSON.stringify(payload) }));
const within = async (p: Promise<Response>, ms = 2_000) => {
  let timer = 0;
  const res = await Promise.race([p, new Promise<null>((r) => timer = setTimeout(() => r(null), ms))]);
  clearTimeout(timer);
  assert(res, `o handler não respondeu em ${ms} ms: está esperando a consulta`);
  return res;
};
const statusCalls = () => calls.filter((c) => c.startsWith("STATUS"));
const stateWrites = () => calls.filter((c) => c === "PATCH evolution_instances status");
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, async fn() { world(); try { await fn(); } finally { await done(); } } });

for (const mode of ["hang", "timeout", "fail"] as const) {
  test(`mensagem de instância marcada desconectada é processada sem consultar status (consulta: ${mode})`, async () => {
    statusMode = mode;
    assertEquals((await within(send(message(11)))).status, 200);
    assertEquals([statusCalls(), stateWrites()], [[], []]);
    assert(calls.includes("POST webchat_messages"), calls.join(" | "));
  });
}

test("dez mensagens seguidas e simultâneas em várias instâncias: nenhuma consulta, nenhuma mensagem perdida", async () => {
  for (let i = 0; i < 10; i++) await within(send(message(11)));
  await Promise.all([11, 12, 13].map((n) => within(send(message(n)))));
  assertEquals([statusCalls(), stateWrites()], [[], []]);
  assertEquals(calls.filter((c) => c === "POST webchat_messages").length, 13);
});

test("mensagem antiga (evento atrasado) não altera o estado de conexão", async () => {
  await within(send(message(11, { messageTimestamp: Date.now() - 86_400_000 })));
  assertEquals([statusCalls(), stateWrites()], [[], []]);
});

test("evento de conexão responde sem esperar a consulta; o resultado é gravado depois", async () => {
  assertEquals((await within(send(connection(11, "connected")))).status, 200);
  assertEquals([background.length, stateWrites()], [1, []]);
  await new Promise((r) => setTimeout(r, 50));
  release.splice(0).forEach((r) => r());
  await Promise.all(background.splice(0));
  assertEquals([statusCalls().length, stateWrites().length], [1, 1]);
});

test("mensagem chega enquanto a consulta de um evento de conexão está pendurada", async () => {
  await within(send(connection(11, "disconnected")));
  await within(send(message(11)));
  assert(calls.includes("POST webchat_messages"));
  assertEquals(statusCalls().length, 1);
});

const tick = () => new Promise((r) => setTimeout(r, 20));
const fresh = (n: number) => ({ ...instances.get(`tok${n}`) }) as Record<string, any>;
const db = () => import("https://esm.sh/@supabase/supabase-js@2").then((m) => m.createClient("http://sb.latency", "service-test"));

test("rajada de eventos da mesma instância: uma consulta em voo e só mais uma ao final", async () => {
  const client = await db();
  const first = scheduleConnectionCheck(client, fresh(11), "connecting");
  await tick();
  await Promise.all(Array.from({ length: 10 }, () => scheduleConnectionCheck(client, fresh(11), "connected")));
  assertEquals(statusCalls().length, 1);
  release.splice(0).forEach((r) => r());
  await tick();
  assertEquals(statusCalls().length, 2);
  release.splice(0).forEach((r) => r());
  await first;
  assertEquals(statusCalls().length, 2);
});

test("no máximo cinco consultas simultâneas; uma instância não segura a outra", async () => {
  const client = await db();
  const running = [11, 12, 13, 14, 15, 16, 17].map((n) => scheduleConnectionCheck(client, fresh(n), "connected"));
  await tick();
  assertEquals(statusCalls().length, 5);
  release.splice(0).forEach((r) => r());
  await Promise.all(running);
});

test("consulta que falha libera a instância: o próximo evento consulta de novo", async () => {
  const client = await db();
  statusMode = "fail";
  await scheduleConnectionCheck(client, fresh(11), "connected");
  await scheduleConnectionCheck(client, fresh(11), "connected");
  assertEquals([statusCalls().length, stateWrites()], [2, []]);
});

const clockCalls = () => calls.filter((c) => c.includes("evolution_state_clock"));

for (const mode of ["missing", "null", "error"] as const) {
  test(`sem ordenação (relógio: ${mode}): evento de conexão e QR não gravam status; o QR continua guardado`, async () => {
    clock = mode;
    statusMode = "connected";
    const client = await db();
    await scheduleConnectionCheck(client, fresh(11), "connected");
    assertEquals([statusCalls().length, stateWrites()], [1, []]);
    calls = [];
    await applyQrEvent(client, String(fresh(11).id), "q".repeat(40));
    assertEquals([calls.filter((c) => c.startsWith("PATCH evolution_instances")).length, stateWrites()], [1, []]);
  });

  test(`sem ordenação (relógio: ${mode}): mensagem segue normal e não consulta o relógio`, async () => {
    clock = mode;
    assertEquals((await within(send(message(11)))).status, 200);
    assert(calls.includes("POST webchat_messages"));
    assertEquals([clockCalls(), statusCalls(), stateWrites()], [[], [], []]);
  });
}

test("com a ordenação ativa o QR marca qr_pending", async () => {
  await applyQrEvent(await db(), String(fresh(11).id), "q".repeat(40));
  assertEquals(stateWrites().length, 1);
});

test("diagnóstico de ordenação ausente não repete a cada evento", async () => {
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  clock = "missing";
  statusMode = "connected";
  const client = await db();
  for (let i = 0; i < 5; i++) await scheduleConnectionCheck(client, fresh(11), "connected");
  assert(lines.filter((l) => l.includes("state_ordering_not_ready")).length <= 1, lines.join(" | "));
});

test("gravação do telefone pendurada não segura a mensagem", async () => {
  dbHang = ["PATCH evolution_instances phone"];
  const res = await within(send({ ...message(11), owner: "5511900000000" }), 3_000);
  assertEquals([res.status, background.length], [200, 1]);
  assert(calls.includes("POST webchat_messages"));
  const t0 = performance.now();
  await Promise.all(background.splice(0)); // o prazo de 5 s encerra a chamada pendurada
  assert(performance.now() - t0 < 8_000);
});

for (const [label, arrange] of [
  ["/instance/status sem resposta de cabeçalho", () => { statusMode = "timeout"; }],
  ["corpo de /instance/status que não termina", () => { statusMode = "bodyHang"; }],
  ["leitura das configurações pendurada", () => { statusMode = "connected"; dbHang = ["GET platform_settings"]; }],
  ["relógio do banco pendurado", () => { statusMode = "connected"; dbHang = ["POST rpc/evolution_state_clock"]; }],
  ["gravação do estado pendurada", () => { statusMode = "connected"; dbHang = ["PATCH evolution_instances status"]; }],
] as const) {
  test(`${label}: o trabalho termina e libera a instância`, async () => {
    arrange();
    await within(send(connection(11, "connected")));
    const t0 = performance.now();
    await Promise.all(background.splice(0));
    assert(performance.now() - t0 < 10_000, `${performance.now() - t0} ms`);
    dbHang = [];
    statusMode = "connected";
    calls = [];
    await within(send(connection(11, "connected")));
    await Promise.all(background.splice(0));
    assertEquals(statusCalls().length, 1);
  });
}

test("consulta antiga em voo, mesmo há muito tempo, não permite segunda nem passa do teto de cinco", async () => {
  const client = await db();
  const running = [11, 12, 13, 14, 15].map((n) => scheduleConnectionCheck(client, fresh(n), "connected"));
  await tick();
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60_000;
  try {
    await Promise.all([11, 12, 13, 14, 15, 16, 17].map((n) => {
      const again = scheduleConnectionCheck(client, fresh(n), "connected");
      return n >= 16 ? again : Promise.resolve();
    }));
    assertEquals(statusCalls().length, 5);
  } finally {
    Date.now = realNow;
  }
  statusMode = "connected";
  release.splice(0).forEach((r) => r());
  await Promise.all(running);
  assertEquals(statusCalls().length, 10, "uma rodada a mais por instância que recebeu evento durante a consulta");
});

test("reconexão durante a reconciliação de uma queda: há nova consulta ao final", async () => {
  const client = await db();
  const first = scheduleConnectionCheck(client, fresh(11), "disconnected");
  await tick();
  await scheduleConnectionCheck(client, fresh(11), "connected");
  statusMode = "connected";
  release.splice(0).forEach((r) => r());
  await first;
  assertEquals([statusCalls().length, stateWrites().length], [2, 2]);
});
