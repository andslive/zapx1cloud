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
let statusMode: "hang" | "timeout" | "fail" | "connected" = "hang";

const originalFetch = globalThis.fetch;
async function fakeFetch(input: Request | URL | string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.pathname === "/instance/status") {
    calls.push(`STATUS ${req.headers.get("token")}`);
    if (statusMode === "timeout") throw new DOMException("timeout", "TimeoutError");
    if (statusMode === "fail") throw new TypeError("network");
    if (statusMode === "hang") await new Promise<void>((resolve) => release.push(resolve));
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
  calls.push(`${req.method} ${table}${body.includes('"status"') && table === "evolution_instances" ? " status" : ""}`);
  const one = req.headers.get("accept")?.includes("vnd.pgrst.object");
  if (table === "evolution_instances" && req.method === "GET") {
    const token = url.searchParams.get("instance_token")?.replace("eq.", "");
    const rows = [...instances.values()].filter((i) => !token || i.instance_token === token);
    return Response.json(one ? rows[0] ?? null : rows);
  }
  if (table === "platform_settings") return Response.json(one ? { uazapi_url: "http://uaz.latency" } : [{ uazapi_url: "http://uaz.latency" }]);
  if (table.startsWith("rpc/")) {
    if (table === "rpc/evolution_state_clock") return Response.json(new Date().toISOString());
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
}
async function done() {
  statusMode = "connected";
  while (release.length || background.length) {
    release.splice(0).forEach((r) => r());
    await Promise.race([Promise.allSettled(background.splice(0)), new Promise((r) => setTimeout(r, 50))]);
  }
  globalThis.fetch = originalFetch;
  Object.assign(console, quiet);
  delete (globalThis as any).EdgeRuntime;
}

const { handleWebhookRequest, scheduleConnectionCheck } = await import("./index.ts");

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
