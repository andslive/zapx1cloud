// deno test --allow-all supabase/functions/uazapi-webhook/reconnect-send.test.ts
//
// Envio manual do painel logo após a reconexão (cadastro ainda "disconnected"): handlers REAIS de webchat-inbox e
// uazapi-send sobre banco em memória e UazAPI falsa. Nenhuma mensagem de verdade.
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { rest, type Row } from "./fake-rest.test-support.ts";

Deno.env.set("SUPABASE_URL", "http://sb.send");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test");

const ORG = "11111111-1111-4111-8111-111111111111";
const INSTANCE = "22222222-2222-4222-8222-222222222222";
let tables: Record<string, Row[]> = {};
let provider: { path: string; token: string | null }[] = [];

const { handleUazapiSendRequest } = await import("../uazapi-send/index.ts");

// webchat-inbox chama `serve` no próprio módulo: carrega o código real trocando só essa importação
async function loadInbox(): Promise<(r: Request) => Promise<Response>> {
  const functions = new URL("../", import.meta.url);
  const source = (await Deno.readTextFile(new URL("webchat-inbox/index.ts", functions)))
    .replace(/^import \{ serve \} from .*$/m, "const serve = (h: any) => { (globalThis as any).__inbox = h; };")
    .replaceAll('"../_shared/', `"${new URL("_shared/", functions).href}`);
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  await Deno.writeTextFile(file, source);
  await import(`file://${file}`);
  await Deno.remove(file);
  return (globalThis as any).__inbox;
}
const inbox = await loadInbox();

const originalFetch = globalThis.fetch;
async function fakeFetch(input: Request | URL | string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === "sb.send" && url.pathname === "/auth/v1/user") return Response.json({ id: "u1", aud: "authenticated", email: "a@x.test" });
  if (url.host === "sb.send" && url.pathname === "/functions/v1/uazapi-send") return await handleUazapiSendRequest(req);
  const text = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;
  if (url.host === "sb.send" && url.pathname.startsWith("/rest/v1/")) return rest(tables, req, url, body);
  if (url.host === "uaz.send") {
    provider.push({ path: url.pathname, token: req.headers.get("token") });
    return Response.json({ id: "WAMID1", messageid: "WAMID1", status: "connected" });
  }
  return Response.json({});
}

function seed(status: string, linked: boolean) {
  tables = {
    profiles: [{ id: "u1", organization_id: ORG }],
    user_roles: [{ user_id: "u1", role: "admin" }],
    evolution_instances: [{
      id: INSTANCE, organization_id: ORG, name: "chip11", instance_token: "tok11", provider: "uazapi", status,
      archived_at: null, phone_number: "5511988880000", health_data: {},
    }],
    platform_settings: [{ id: "p", uazapi_url: "http://uaz.send" }],
    webchat_conversations: [{
      id: "c1", organization_id: ORG, channel: "whatsapp", visitor_phone: "5511977770000", lead_id: null,
      evolution_instance_id: linked ? INSTANCE : null,
    }],
  };
  provider = [];
}

async function manualSend(extra: Row) {
  const res = await inbox(new Request("http://sb.send/functions/v1/webchat-inbox", {
    method: "POST", headers: { Authorization: "Bearer user-token", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "send", conversation_id: "c1", ...extra }),
  }));
  return { status: res.status, body: await res.json() };
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({
    name, sanitizeOps: false, sanitizeResources: false,
    async fn() {
      const quiet = { log: console.log, warn: console.warn, error: console.error };
      globalThis.fetch = fakeFetch as typeof fetch;
      console.log = console.warn = console.error = () => {};
      try { await fn(); } finally { globalThis.fetch = originalFetch; Object.assign(console, quiet); }
    },
  });

const sends = () => provider.filter((p) => /^\/(send|message)\/(text|media|image)$/.test(p.path));

test("envio manual de texto e de mídia em conversa vinculada não depende do status gravado", async () => {
  seed("disconnected", true);
  const text = await manualSend({ content: "olá" });
  assertEquals([text.status, text.body.success], [200, true], JSON.stringify(text.body));
  const media = await manualSend({ content: "segue", media: { kind: "image", url: "http://media.send/a.jpg", mime: "image/jpeg" } });
  assertEquals([media.status, media.body.success], [200, true], JSON.stringify(media.body));
  assertEquals(sends().map((s) => s.token), ["tok11", "tok11"], JSON.stringify(provider));
  assert(sends().some((s) => /\/(media|image)$/.test(s.path)), JSON.stringify(sends()));
  assertEquals(tables.evolution_instances[0].status, "disconnected");
});

test("limitação conhecida: conversa SEM conexão vinculada só usa instância gravada como conectada", async () => {
  seed("disconnected", false);
  const blocked = await manualSend({ content: "olá" });
  assertEquals([blocked.status, blocked.body.error_code, sends().length], [400, "MISSING_CONNECTION", 0]);
  tables.evolution_instances[0].status = "connected"; // o que o evento de conexão ou o heartbeat gravam
  const after = await manualSend({ content: "olá" });
  assertEquals([after.status, sends().length], [200, 1], JSON.stringify(after.body));
});
