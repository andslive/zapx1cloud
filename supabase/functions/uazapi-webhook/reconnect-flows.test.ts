// deno test --allow-all supabase/functions/uazapi-webhook/reconnect-flows.test.ts
//
// Atendimento logo após a reconexão: o cadastro ainda diz "disconnected" e o heartbeat não passou. Handler REAL do
// webhook sobre um banco em memória e UazAPI/funções falsas: nenhuma rede, mensagem ou escrita de verdade.
// O mesmo roteiro roda com a instância "connected" e "disconnected" e precisa produzir o mesmo atendimento.
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { rest, type Row } from "./fake-rest.test-support.ts";

Deno.env.set("SUPABASE_URL", "http://sb.flows");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test");

let tables: Record<string, Row[]> = {};
let sends: Row[] = [];
let others: string[] = [];
const background: Promise<unknown>[] = [];
const originalFetch = globalThis.fetch;

const ORG = "11111111-1111-4111-8111-111111111111";
const INSTANCE = "22222222-2222-4222-8222-222222222222";
const FUNNEL = "33333333-3333-4333-8333-333333333333";
const LEAD_PHONE = "5511977770000";

async function fakeFetch(input: Request | URL | string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const text = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;
  if (url.host === "sb.flows" && url.pathname.startsWith("/rest/v1/")) return rest(tables, req, url, body);
  if (url.host === "sb.flows" && url.pathname.startsWith("/functions/v1/")) {
    const name = url.pathname.split("/").pop()!;
    if (name === "uazapi-send") sends.push(body);
    else others.push(name);
    if (name === "webchat-bot") return Response.json({ chunks: ["Resposta da IA"], delays: { firstMs: 0, betweenMs: [] } });
    return Response.json({ success: true, ok: true, external_id: crypto.randomUUID(), message_id: crypto.randomUUID() });
  }
  if (url.host === "uaz.flows") {
    others.push(`uazapi${url.pathname}`);
    return Response.json({});
  }
  others.push(`bloqueado:${url.host}`);
  return Response.json({ error: "rede bloqueada no teste" }, { status: 503 });
}

function seed(status: string, funnel = true) {
  tables = {
    evolution_instances: [{
      id: INSTANCE, organization_id: ORG, name: "chip11", instance_id: "chip11", instance_token: "tok11", provider: "uazapi",
      status, archived_at: null, phone_number: "5511988880000", default_funnel_id: funnel ? FUNNEL : null, is_active: true,
    }],
    // sem funil na conexão quem atende é o agente de IA
    product_agents: funnel ? [] : [{ id: "agente", organization_id: ORG, product_id: "produto", is_active: true, is_default: true }],
    platform_settings: [{ id: "p", uazapi_url: "http://uaz.flows" }],
    capture_funnels: [{
      id: FUNNEL, organization_id: ORG, name: "Funil", status: "active", allow_reentry: false, start_block_id: "ola",
      channels: { whatsapp: { trigger_keywords: "quero" } },
      flow_blocks: [
        { id: "ola", type: "message", data: { content: "Boas-vindas" }, next_block_id: "nome" },
        { id: "nome", type: "wait_response", data: { content: "Qual seu nome?", variable_name: "nome" }, next_block_id: "pague" },
        { id: "pague", type: "message", data: { content: "Envie o comprovante" }, next_block_id: "recibo" },
        { id: "recibo", type: "ai_receipt", data: { content: "Aguardando comprovante" }, next_block_id: null },
      ],
      edges: [],
    }],
  };
  sends = [];
  others = [];
}

const { handleWebhookRequest } = await import("./index.ts");

let seq = 0;
async function inbound(extra: Row) {
  const payload = {
    EventType: "messages", token: "tok11", instanceName: "chip11",
    data: {
      chatid: `${LEAD_PHONE}@s.whatsapp.net`, fromMe: false, messageType: "Conversation", messageid: `FLOW${++seq}`,
      senderName: "Lead", messageTimestamp: Date.now() + seq * 5_000, ...extra,
    },
  };
  const res = await handleWebhookRequest(
    new Request("http://sb.flows/functions/v1/uazapi-webhook", { method: "POST", body: JSON.stringify(payload) }),
  );
  const out = await res.json().catch(() => null);
  await Promise.allSettled(background.splice(0));
  return { status: res.status, out };
}

const conversation = () => tables.webchat_conversations?.[0];
const texts = () => sends.map((s) => s.payload?.text ?? s.payload?.caption ?? s.type);
const stored = () => tables.evolution_instances[0];

async function script(status: string, logs: string[], funnel = true) {
  seed(status, funnel);
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = fakeFetch as typeof fetch;
  console.log = console.warn = console.error = (...a: unknown[]) => void logs.push(a.map(String).join(" ").slice(0, 300));
  (globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => background.push(p) };
  const steps: Row[] = [];
  const step = async (label: string, extra: Row) => {
    const before = sends.length;
    const r = await inbound(extra);
    steps.push({
      label, http: r.status, sent: texts().slice(before), instance: sends.at(-1)?.instance_id ?? null, block: conversation()?.current_block_id ?? null,
      name: conversation()?.flow_variables?.nome ?? null, status: stored().status,
    });
  };
  try {
    if (!funnel) await step("pergunta ao agente de IA", { text: "qual o preço?" });
    else {
    await step("inicia funil", { text: "quero" });
    // a resposta só vale depois da pergunta
    const waiting = conversation()?.flow_variables?.__waiting_input;
    if (waiting) waiting.question_sent_at = new Date(Date.now() - 10_000).toISOString();
    await step("responde Aguardar Resposta", { text: "Maria" });
    await step("envia comprovante", {
      messageType: "ImageMessage", text: "",
      content: { imageMessage: { mimetype: "image/jpeg", base64: btoa("comprovante de teste") } },
    });
    }
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(console, quiet);
    delete (globalThis as any).EdgeRuntime;
  }
  const inboundRows = (tables.webchat_messages ?? []).filter((m) => m.direction === "inbound" || m.sender_type === "visitor");
  return {
    steps: steps.map(({ status: _s, ...s }) => s),
    inbound: inboundRows.length,
    audits: (tables.ai_receipt_audits ?? []).length,
    others: [...new Set(others)].sort(),
    statusStored: stored().status,
  };
}

Deno.test({
  name: "após reconexão: funil, Aguardar Resposta e comprovante iguais com o cadastro ainda 'disconnected'",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const connectedLogs: string[] = [];
    const logs: string[] = [];
    const connected = await script("connected", connectedLogs);
    const disconnected = await script("disconnected", logs);
    if (Deno.env.get("FLOW_DEBUG")) console.log(JSON.stringify(disconnected, null, 1), "\n" + logs.join("\n"));
    assertEquals({ ...disconnected, statusStored: null }, { ...connected, statusStored: null });
    // a mensagem sozinha não declara a instância reconectada
    assertEquals(disconnected.statusStored, "disconnected");
    const [start, answer] = disconnected.steps;
    assertEquals(start.sent, ["Boas-vindas", "Qual seu nome?"]);
    assertEquals(start.block, "nome");
    assertEquals(answer.name, "Maria");
    assert(answer.sent.includes("Envie o comprovante"), JSON.stringify(disconnected.steps));
    assert(logs.some((l) => l.includes("ai_receipt")), "o bloco de comprovante não foi exercitado");
    assert(!others.some((o) => o.includes("/instance/status")), "mensagem não pode consultar status");
  },
});

Deno.test({
  name: "após reconexão: resposta automática da IA sai pela mesma instância",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const logs: string[] = [];
    const connected = await script("connected", [], false);
    const disconnected = await script("disconnected", logs, false);
    if (Deno.env.get("FLOW_DEBUG")) console.log(JSON.stringify(disconnected, null, 1), "\n" + logs.join("\n"));
    assertEquals({ ...disconnected, statusStored: null }, { ...connected, statusStored: null });
    assertEquals(disconnected.steps[0].sent, ["Resposta da IA"]);
    assertEquals(disconnected.steps[0].instance, INSTANCE);
    assert(others.includes("webchat-bot"));
  },
});
