import { assert, assertEquals } from "jsr:@std/assert@1";

// ---------- relógio controlável (as 4 confirmações exigem 45 s+ entre si) ----------
const RealDate = Date;
let offset = 0;
(globalThis as any).Date = class extends RealDate {
  constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(RealDate.now() + offset); }
  static override now() { return RealDate.now() + offset; }
};
const advance = (ms: number) => { offset += ms; };
const MIN = 60_000;

// ---------- JWT do PostgREST local ----------
const b64 = (v: Uint8Array | string) =>
  btoa(typeof v === "string" ? v : String.fromCharCode(...v)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
async function jwt(claims: Record<string, unknown>) {
  const data = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(Deno.env.get("IT_SECRET")!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${data}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))))}`;
}
const REST = Deno.env.get("IT_REST")!;
const SERVICE = await jwt({ role: "service_role" });
Deno.env.set("SUPABASE_URL", "http://sb.local");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE);

async function sql(query: string): Promise<string> {
  const p = new Deno.Command("docker", {
    args: ["exec", "-e", "PGPASSWORD=x", Deno.env.get("IT_DB")!, "psql", "-h", "localhost", "-U", "supabase_admin", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qtAc", query],
  });
  const r = await p.output();
  if (!r.success) throw new Error(new TextDecoder().decode(r.stderr));
  return new TextDecoder().decode(r.stdout).trim();
}
const count = async (q: string) => Number(await sql(q));

// ---------- UazAPI e Meta falsas ----------
type Mode = "up" | "down" | "timeout" | "500" | "401" | "hibernated" | "connecting" | "partial";
const uaz = new Map<string, Mode>();
function uazReply(mode: Mode): Response {
  if (mode === "timeout") throw new DOMException("timeout", "TimeoutError");
  if (mode === "500" || mode === "401") return Response.json({ code: Number(mode) }, { status: Number(mode) });
  if (mode === "up") return Response.json({ status: { connected: true, loggedIn: true, resetting: false }, instance: { status: "connected" } });
  if (mode === "partial") return Response.json({ status: { connected: false } });
  const status = mode === "down" ? "disconnected" : mode;
  return Response.json({ status: { connected: false, loggedIn: false, resetting: false }, instance: { status, lastDisconnectReason: "401: logged out from another device" } });
}

interface Obj { id: string; name: string; status: string; account?: string; campaign_id?: string }
const meta = {
  campaigns: [] as Obj[], adsets: [] as Obj[], posts: [] as { id: string; body: string }[], calls: 0,
  fail: new Map<string, { code: number; times: number; headers?: Record<string, string> }>(),
  down: false,
  onPost: null as null | (() => Promise<void>),
  find(id: string) { return [...this.campaigns, ...this.adsets].find((o) => o.id === id)!; },
};
const everPosted: string[] = []; // todos os testes: nada diferente de PAUSED pode sair daqui

async function graph(url: URL, init: RequestInit): Promise<Response> {
  meta.calls++;
  if (meta.down) return Response.json({ error: { code: 2 } }, { status: 503 });
  const parts = url.pathname.split("/").filter(Boolean).slice(1);
  if (init.method === "POST") {
    const id = parts[0], body = String(init.body);
    everPosted.push(body);
    const f = meta.fail.get(id);
    if (f && f.times > 0) { f.times--; return Response.json({ error: { code: f.code } }, { status: 400, headers: f.headers }); }
    meta.posts.push({ id, body });
    meta.find(id).status = new URLSearchParams(body).get("status")!;
    await meta.onPost?.();
    return Response.json({ success: true });
  }
  if (parts[0]?.startsWith("act_")) return Response.json({ data: meta.campaigns.filter((c) => `act_${c.account}` === parts[0] && c.status === "ACTIVE") });
  if (parts[1] === "adsets") return Response.json({ data: meta.adsets.filter((s) => s.campaign_id === parts[0]) });
  return Response.json(Object.fromEntries(url.searchParams.get("ids")!.split(",").map((id) => [id, meta.find(id)])));
}

// ---------- roteador de rede: só o PostgREST local é real ----------
const realFetch = globalThis.fetch;
const sentMessages: string[] = [];
const handlers: ((r: Request) => Promise<Response>)[] = [];
let guardResponses: { status: number; body: any }[] = [];
const background: Promise<unknown>[] = [];
let uazCalls = 0;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const req = input instanceof Request ? input : null;
  const url = new URL(req ? req.url : String(input));
  if (url.host === "sb.local" && url.pathname.startsWith("/rest/v1/")) {
    return await realFetch(`${REST}${url.pathname.slice("/rest/v1".length)}${url.search}`, req ? req : init);
  }
  if (url.host === "sb.local" && url.pathname === "/functions/v1/meta-chip-guard") {
    const res = await handlers[1](new Request(url, init));
    guardResponses.push({ status: res.status, body: await res.clone().json() });
    return res;
  }
  if (url.host === "sb.local" && url.pathname === "/functions/v1/uazapi-send") {
    sentMessages.push(JSON.parse(init.body).payload.text);
    return Response.json({ success: true });
  }
  if (url.host === "sb.local") return Response.json({ success: true });
  if (url.host === "uaz.local") {
    if (url.pathname !== "/instance/status") return Response.json({});
    uazCalls++;
    const token = new Headers(init.headers).get("token")!;
    return uazReply(uaz.get(token) ?? "up");
  }
  if (url.host === "graph.facebook.com") return await graph(url, init);
  throw new Error(`rede bloqueada no teste: ${url.host}`);
}) as typeof fetch;
(globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => background.push(p) };
(Deno as any).serve = (h: any) => { handlers.push(h); return {}; };
const quiet = { log: console.log, error: console.error, warn: console.warn };
console.log = console.error = console.warn = () => {};
await import("../../supabase/functions/uazapi-heartbeat/index.ts");
await import("../../supabase/functions/meta-chip-guard/index.ts");

// ---------- cenário ----------
const ORG = "00000000-0000-0000-0000-0000000000a1";
const ORG2 = "00000000-0000-0000-0000-0000000000b2";
const ACC = "1486618722098425";
const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const env = (name: string, value: string) => Deno.env.set(`META_CHIP_GUARD_${name}`, value);

async function setup(chips: number[], opts: { dryRun?: boolean; writes?: boolean } = {}) {
  offset += 24 * 60 * MIN; // isola do cenário anterior
  env("ENABLED", "true"); env("DRY_RUN", String(opts.dryRun ?? false));
  await sql(`truncate public.meta_guard_settings, public.meta_guard_chip_codes, public.meta_guard_ad_accounts, public.meta_guard_campaign_links,
    public.meta_guard_streaks, public.meta_guard_actions, public.meta_guard_intents, public.meta_guard_notifications,
    public.evolution_instances, public.organizations, public.profiles, public.user_roles, public.platform_settings,
    public.connection_disconnect_episodes cascade; delete from vault.secrets`);
  await sql(`insert into public.platform_settings (uazapi_url) values ('http://uaz.local')`);
  await sql(`insert into public.organizations (id, name, admin_status_notify_phone, admin_status_alerts_enabled) values
    ('${ORG}','a','5511999990000',true), ('${ORG2}','b','5511999990001',true)`);
  uaz.clear(); meta.campaigns = []; meta.adsets = []; meta.posts = []; meta.fail.clear(); meta.down = false; meta.onPost = null;
  sentMessages.length = 0; guardResponses = [];
  const instance = (id: number, name: string, org = ORG) =>
    sql(`insert into public.evolution_instances (id, organization_id, name, instance_id, instance_token, provider, status, last_real_whatsapp_state, phone_number)
      values ('${uuid(id)}','${org}','${name}','i${id}','tok${id}','uazapi','connected','CONNECTED','55${id}')`);
  await instance(1, "controle");
  for (const n of chips) {
    await instance(n, `chip${n}`);
    await sql(`insert into public.meta_guard_chip_codes (connection_id, organization_id, ad_code, status) values ('${uuid(n)}','${ORG}','${n}','confirmed')`);
    meta.campaigns.push({ id: `900000${n}`, name: `CHIP${n}-TAG10-Compra`, status: "ACTIVE", account: ACC });
    meta.adsets.push({ id: `700000${n}`, name: "CHIP16-nome-enganoso", status: "ACTIVE", campaign_id: `900000${n}` });
  }
  await sql(`insert into public.meta_guard_settings (organization_id, activated_at, writes_enabled) values ('${ORG}', '${new Date(Date.now() - MIN).toISOString()}', ${opts.writes ?? true})`);
  await sql(`insert into public.meta_guard_ad_accounts (organization_id, ad_account_id, name, enabled) values ('${ORG}','${ACC}','ATZ',true)`);
  await sql(`select public.set_meta_guard_token('${ORG}','${ACC}','token-falso-de-teste-000000000')`);
}

async function heartbeat(modes: Record<number, Mode> = {}, ms = 61_000) {
  for (const [n, m] of Object.entries(modes)) uaz.set(`tok${n}`, m);
  advance(ms);
  const res = await handlers[0](new Request("http://sb.local/functions/v1/uazapi-heartbeat", { method: "POST", body: "{}" }));
  const body = await res.json();
  await Promise.all(background.splice(0));
  return { status: res.status, body };
}
const beats = async (modes: Record<number, Mode>, times: number) => { for (let i = 0; i < times; i++) await heartbeat(modes); };
const runGuard = async (auth = SERVICE) => {
  const res = await handlers[1](new Request("http://sb.local/functions/v1/meta-chip-guard", { method: "POST", headers: { Authorization: `Bearer ${auth}` } }));
  return { status: res.status, body: await res.json() };
};
const st = (id: string) => meta.find(id).status;
const intents = () => sql(`select coalesce(string_agg(status||':'||coalesce(status_reason,'-')||':'||dry_run, ',' order by created_at, connection_id),'') from public.meta_guard_intents`);

function it(name: string, fn: () => Promise<void>) {
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
}

it("4ª confirmação: o próprio heartbeat grava, dispara o executor, pausa, confirma, registra e notifica", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 3);
  assertEquals([await count("select count(*) from public.meta_guard_intents"), meta.posts.length], [0, 0]);
  assertEquals(await sql(`select streak from public.meta_guard_streaks where connection_id='${uuid(81)}'`), "3");
  const callsBefore = uazCalls;
  await heartbeat();
  assertEquals(uazCalls - callsBefore, 2, "uma consulta por instância: nenhuma consulta extra à UazAPI");
  assertEquals(meta.posts.map((p) => [p.id, p.body]), [["90000081", "status=PAUSED"], ["70000081", "status=PAUSED"]]);
  assertEquals(await sql("select string_agg(object_type||':'||result||':'||status_before||':'||status_confirmed, ',' order by created_at) from public.meta_guard_actions"),
    "campaign:paused:ACTIVE:PAUSED,adset:paused:ACTIVE:PAUSED");
  assertEquals(await intents(), "enforcing:-:false");
  assert(sentMessages.some((m) => m.includes("Pausa automática confirmada")));
  assertEquals(await count("select count(*) from public.meta_guard_notifications where status='sent'"), 1);
});

it("timeout, 500, 401, incompleta, CONNECTING e HIBERNATED nunca confirmam; indisponibilidade geral não pausa", async () => {
  await setup([81, 82, 83, 84, 85]);
  await heartbeat();
  for (const bad of ["timeout", "500", "401", "partial", "connecting", "hibernated"] as Mode[]) {
    await beats({ 81: "down" }, 3);
    await heartbeat({ 81: bad });
  }
  assertEquals(meta.posts.length, 0);
  await beats({ 1: "timeout", 81: "timeout", 82: "500", 83: "timeout", 84: "500", 85: "timeout" }, 6);
  assertEquals([await count("select count(*) from public.meta_guard_intents"), meta.posts.length], [0, 0]);
  assert(await count("select count(*) from public.meta_guard_notifications where kind='uazapi_unhealthy'") >= 1);
});

it("cinco chips caindo juntos: todos pausados, só com alerta", async () => {
  await setup([81, 82, 83, 84, 85]);
  await heartbeat();
  await beats({ 81: "down", 82: "down", 83: "down", 84: "down", 85: "down" }, 4);
  assertEquals(meta.posts.length, 10);
  assertEquals(meta.posts.slice(0, 5).every((p) => p.id.startsWith("9")), true, "campanhas primeiro");
  assertEquals(await count("select count(*) from public.meta_guard_notifications where kind='mass_disconnect'"), 1);
});

it("reconexão antes da execução cancela; durante a execução interrompe; depois só notifica", async () => {
  await setup([81, 82], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  assertEquals(meta.posts.length, 0);
  await heartbeat({ 81: "up" });
  await sql(`update public.meta_guard_settings set writes_enabled = true`);
  await runGuard();
  assertEquals(meta.posts.length, 0);

  meta.campaigns.push({ id: "99999982", name: "CHIP82-b", status: "ACTIVE", account: ACC });
  meta.onPost = async () => { meta.onPost = null; await heartbeat({ 82: "up" }, 1000); };
  await beats({ 82: "down" }, 4);
  assertEquals(meta.posts.length, 1);
  await runGuard();
  assertEquals(meta.posts.length, 1);
  assert(sentMessages.some((m) => m.includes("Chip reconectado: chip82") && m.includes("Nada será reativado")));
});

it("re-pausa sem limite (8 reativações) com alerta crítico; reconexão encerra e nada é reativado", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 4);
  for (let i = 0; i < 8; i++) {
    meta.find("90000081").status = "ACTIVE";
    await heartbeat();
    assertEquals(st("90000081"), "PAUSED", `reativação ${i + 1}`);
  }
  assert(await count("select count(*) from public.meta_guard_notifications where kind='conflict'") >= 1);
  const posts = meta.posts.length;
  await heartbeat({ 81: "up" });
  meta.find("90000081").status = "ACTIVE";
  await beats({}, 3);
  assertEquals([meta.posts.length, st("90000081")], [posts, "ACTIVE"]);
});

it("falha parcial e limite da Meta: crítico, nunca concluído sem confirmação, conclui depois", async () => {
  await setup([81, 82]);
  await heartbeat();
  meta.fail.set("90000081", { code: 80004, times: 1, headers: { "x-ad-account-usage": JSON.stringify({ reset_time_duration: 600 }) } });
  await beats({ 81: "down" }, 4);
  assertEquals(st("90000081"), "ACTIVE");
  assert(sentMessages.some((m) => m.includes("possivelmente gastando")));
  assert(!sentMessages.some((m) => m.includes("Pausa automática confirmada")));
  const calls = meta.calls;
  await heartbeat();
  assertEquals(meta.calls, calls, "conta limitada não é chamada antes do prazo");
  await beats({}, 12);
  assertEquals([st("90000081"), st("70000081")], ["PAUSED", "PAUSED"]);

  meta.fail.set("70000082", { code: 200, times: 8 }); // mais que o antigo limite de 5 tentativas
  await beats({ 82: "down" }, 45);
  assertEquals([st("90000082"), st("70000082")], ["PAUSED", "PAUSED"]);
  assert(await count("select max(attempts) from public.meta_guard_actions") >= 8);
});

it("kill switch no banco vale no meio da execução", async () => {
  await setup([81, 82]);
  await heartbeat();
  meta.onPost = async () => { meta.onPost = null; await sql("update public.meta_guard_settings set writes_enabled=false"); };
  await beats({ 81: "down", 82: "down" }, 4);
  assertEquals(meta.posts.length, 1);
  await beats({}, 3);
  assertEquals(meta.posts.length, 1);
});

it("execuções concorrentes: um único POST por objeto e um registro por objeto", async () => {
  await setup([81, 82], { writes: false });
  await heartbeat();
  await beats({ 81: "down", 82: "down" }, 4);
  await sql("update public.meta_guard_settings set writes_enabled=true");
  advance(31_000);
  await Promise.all([runGuard(), runGuard(), runGuard(), runGuard()]);
  assertEquals(meta.posts.map((p) => p.id).sort(), ["70000081", "70000082", "90000081", "90000082"]);
  assertEquals(await count("select count(*) from public.meta_guard_actions"), 4);
});

it("DRY_RUN não escreve; ligar o modo real retém a queda existente; histórico fica; queda nova é automática", async () => {
  await setup([81], { dryRun: true, writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 8);
  // o alerta de desconexão que já existe segue enviando; o guard em simulação não envia nada
  assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_notifications")], [0, 0]);
  assert(!sentMessages.some((m) => m.includes("Pausa automática") || m.includes("SIMULAÇÃO")), sentMessages.join("|"));
  assertEquals(await count("select count(*) from public.meta_guard_actions where result='dry_run'"), 2);
  env("DRY_RUN", "false");
  await sql("update public.meta_guard_settings set writes_enabled=true");
  await beats({}, 8);
  assertEquals(meta.posts.length, 0);
  assertEquals((await intents()).split(",").sort(), ["enforcing:-:true", "held:backlog:false"]);
  await heartbeat({ 81: "up" });
  await beats({ 81: "down" }, 4);
  assertEquals(meta.posts.length, 2);
  assert(await count("select count(*) from public.meta_guard_intents") >= 3);
});

it("quem já estava caído quando o guard começou a ver fica retido; aprovação individual libera", async () => {
  await setup([81]);
  await beats({ 81: "down" }, 6);
  assertEquals([await intents(), meta.posts.length], ["held:backlog:false", 0]);
  assertEquals(await sql("select public.meta_guard_approve_intent((select id from public.meta_guard_intents), 'teste')"), "t");
  await heartbeat();
  assertEquals(meta.posts.length, 2);
});

it("Meta fora do ar não afeta o heartbeat; erro no registro também não", async () => {
  await setup([81]);
  await heartbeat();
  meta.down = true;
  await beats({ 81: "down" }, 4);
  const r = await heartbeat();
  assertEquals([r.status, r.body.ok], [200, true]);
  assertEquals(await sql(`select last_real_whatsapp_state from public.evolution_instances where id='${uuid(81)}'`), "DISCONNECTED");
  await sql("alter table public.meta_guard_streaks rename to meta_guard_streaks_x");
  const broken = await heartbeat();
  await sql("alter table public.meta_guard_streaks_x rename to meta_guard_streaks");
  assertEquals([broken.status, broken.body.ok], [200, true]);
});

it("desligado: heartbeat não grava nem chama o executor", async () => {
  await setup([81]);
  env("ENABLED", "false");
  await beats({ 81: "down" }, 6);
  assertEquals([await count("select count(*) from public.meta_guard_streaks"), guardResponses.length, meta.calls], [0, 0, meta.calls]);
});

it("gravação atrasada é ignorada pelo banco", async () => {
  await setup([81]);
  await beats({ 81: "down" }, 2);
  const row = JSON.parse(await sql(`select to_jsonb(s) from public.meta_guard_streaks s where connection_id='${uuid(81)}'`));
  const res = await fetch("http://sb.local/rest/v1/rpc/save_meta_guard_streaks", {
    method: "POST", headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE, "Content-Type": "application/json" },
    body: JSON.stringify({ p_rows: [{ ...row, streak: 99, updated_at: "2000-01-01T00:00:00Z" }] }),
  });
  assert(res.ok, await res.text());
  assertEquals(await sql(`select streak from public.meta_guard_streaks where connection_id='${uuid(81)}'`), "2");
});

it("RLS, isolamento por organização, Vault e autenticação do executor", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 4);
  const admin = async (org: string, n: number) => {
    await sql(`insert into public.profiles (id, organization_id) values ('${uuid(n)}','${org}'); insert into public.user_roles values ('${uuid(n)}','admin')`);
    return await jwt({ role: "authenticated", sub: uuid(n) });
  };
  const get = async (token: string, path: string, init: RequestInit = {}) => {
    const r = await realFetch(`${REST}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const a = await admin(ORG, 901), b = await admin(ORG2, 902), anon = await jwt({ role: "anon" });
  assertEquals((await get(a, "/meta_guard_intents")).body.length, 1);
  assertEquals((await get(b, "/meta_guard_intents")).body.length, 0);
  assertEquals((await get(b, "/meta_guard_actions")).body.length, 0);
  for (const t of ["meta_guard_settings", "meta_guard_ad_accounts", "meta_guard_streaks", "meta_guard_chip_codes"]) {
    assert((await get(a, `/${t}`)).status >= 400, t);
  }
  assert((await get(anon, "/meta_guard_intents")).status >= 400);
  assert((await get(a, "/meta_guard_settings", { method: "PATCH", body: JSON.stringify({ writes_enabled: false }) })).status >= 400);
  for (const token of [a, anon]) {
    const args = { method: "POST", body: JSON.stringify({ p_organization_id: ORG, p_ad_account_id: ACC }) };
    assert((await get(token, "/rpc/get_meta_guard_token", args)).status >= 400);
    assert((await get(token, "/rpc/save_meta_guard_streaks", { method: "POST", body: JSON.stringify({ p_rows: [] }) })).status >= 400);
  }
  assert((await get(SERVICE, "/meta_guard_actions?id=not.is.null", { method: "DELETE" })).status >= 400);
  assertEquals((await runGuard(anon)).status, 403);
  assertEquals((await runGuard(a)).status, 403);
});

it("nenhum POST de toda a suíte pediu outra coisa que não PAUSED", async () => {
  assert(everPosted.length > 20);
  assertEquals([...new Set(everPosted)], ["status=PAUSED"]);
  console.log = quiet.log; console.error = quiet.error; console.warn = quiet.warn;
});
