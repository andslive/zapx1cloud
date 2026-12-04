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
async function assert_rejects(fn: () => Promise<unknown>, includes: string) {
  try { await fn(); } catch (e) { assert(String((e as Error).message).includes(includes), (e as Error).message); return; }
  throw new Error(`deveria ter falhado: ${includes}`);
}
const count = async (q: string) => Number(await sql(q));

// ---------- UazAPI e Meta falsas ----------
type Mode = "up" | "hang" | "down" | "timeout" | "500" | "401" | "hibernated" | "connecting" | "partial";
const uaz = new Map<string, Mode>();
/** latência simulada de cada serviço (ms) e roteiro por consulta: usado para respostas fora de ordem */
const lag = { uaz: 0, meta: 0, db: 0, webhook: 0 };
const script = new Map<string, { mode: Mode; delay: number }[]>();
const stats = { db: 0, firstPostAt: 0 };
/** falhas injetadas no banco: sem a migration de ordem; gravação da instância falhando */
const broken = { noClock: false, clockError: false, instanceWrite: false };
/** resposta de /instance/list (botão sincronizar) e de /instance/connect */
const list = { items: [] as Record<string, unknown>[], delay: 0, connectQr: false };
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** pendurado até o prazo de quem chamou (sem prazo, o teste trava: é o que se quer provar) */
const hang = (signal?: AbortSignal | null) =>
  new Promise<never>((_, reject) => {
    const keep = setInterval(() => {}, 1000);
    signal?.addEventListener("abort", () => { clearInterval(keep); reject(signal.reason); });
  });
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
  loseResponse: new Set<string>(),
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
    stats.firstPostAt ||= performance.now();
    meta.find(id).status = new URLSearchParams(body).get("status")!;
    await meta.onPost?.();
    // processado pela Meta, resposta perdida
    if (meta.loseResponse.delete(id)) throw new DOMException("timeout", "TimeoutError");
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
    stats.db++;
    if (lag.db) await pause(lag.db);
    if (broken.noClock && url.pathname.endsWith("/rpc/evolution_state_clock")) return Response.json({ code: "PGRST202" }, { status: 404 });
    if (broken.clockError && url.pathname.endsWith("/rpc/evolution_state_clock")) return Response.json({ code: "XX000" }, { status: 500 });
    if (broken.instanceWrite && url.pathname.endsWith("/evolution_instances") && (req?.method ?? init.method) === "PATCH") {
      return Response.json({ code: "XX000", message: "falha injetada" }, { status: 500 });
    }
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
    if (url.pathname === "/instance/list") {
      const reply = [...list.items];
      if (list.delay) await pause(list.delay);
      return Response.json(reply);
    }
    if (url.pathname === "/instance/connect" && list.connectQr) {
      if (list.delay) await pause(list.delay);
      return Response.json({ qrcode: "q".repeat(40) });
    }
    if (url.pathname !== "/instance/status") {
      if (lag.webhook < 0) return await hang(init.signal);
      return Response.json({});
    }
    uazCalls++;
    const token = new Headers(init.headers).get("token")!;
    const step = script.get(token)?.shift();
    const mode = step?.mode ?? uaz.get(token) ?? "up";
    if (mode === "hang") return await hang(init.signal);
    const delay = step?.delay ?? lag.uaz;
    if (delay) await pause(delay);
    return uazReply(mode);
  }
  if (url.host === "graph.facebook.com") {
    if (lag.meta) await pause(lag.meta);
    return await graph(url, init);
  }
  throw new Error(`rede bloqueada no teste: ${url.host}`);
}) as typeof fetch;
(globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => background.push(p) };
(Deno as any).serve = (h: any) => { handlers.push(h); return {}; };
const quiet = { log: console.log, error: console.error, warn: console.warn };
console.log = console.error = console.warn = () => {};
await import("../../supabase/functions/uazapi-heartbeat/index.ts");
await import("../../supabase/functions/meta-chip-guard/index.ts");
await import("../../supabase/functions/whatsapp-proxy/index.ts"); // handlers[2]
const webhook = await import("../../supabase/functions/uazapi-webhook/index.ts");

// ---------- cenário ----------
const ORG = "00000000-0000-0000-0000-0000000000a1";
const ORG2 = "00000000-0000-0000-0000-0000000000b2";
const ACC = "1486618722098425";
const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const env = (name: string, value: string) => Deno.env.set(`META_CHIP_GUARD_${name}`, value);

async function setup(chips: number[], opts: { dryRun?: boolean; writes?: boolean; neverEnabled?: boolean } = {}) {
  offset += 24 * 60 * MIN; // isola do cenário anterior
  env("ENABLED", "true"); env("DRY_RUN", String(opts.dryRun ?? false));
  await sql(`truncate public.meta_guard_settings, public.meta_guard_chip_codes, public.meta_guard_ad_accounts, public.meta_guard_campaign_links,
    public.meta_guard_streaks, public.meta_guard_actions, public.meta_guard_intents, public.meta_guard_notifications,
    public.evolution_instances, public.organizations, public.profiles, public.user_roles, public.platform_settings,
    public.connection_disconnect_episodes cascade; delete from vault.secrets`);
  await sql(`insert into public.platform_settings (uazapi_url) values ('http://uaz.local')`);
  await sql(`insert into public.organizations (id, name, admin_status_notify_phone, admin_status_alerts_enabled) values
    ('${ORG}','a','5511999990000',true), ('${ORG2}','b','5511999990001',true)`);
  uaz.clear(); script.clear(); Object.assign(lag, { uaz: 0, meta: 0, db: 0, webhook: 0 }); meta.loseResponse.clear(); meta.campaigns = []; meta.adsets = []; meta.posts = []; meta.fail.clear(); meta.down = false; meta.onPost = null;
  sentMessages.length = 0; guardResponses = []; broken.noClock = broken.clockError = broken.instanceWrite = false;
  Object.assign(list, { items: [], delay: 0, connectQr: false });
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
  // a escrita já foi liberada uma vez (primeira ativação); writes:false = chave de emergência desligada depois
  const never = opts.neverEnabled || opts.dryRun;
  await sql(`insert into public.meta_guard_settings (organization_id, activated_at, writes_enabled) values ('${ORG}', '${new Date(Date.now() - MIN).toISOString()}', ${!never})`);
  if (!never && opts.writes === false) await sql(`update public.meta_guard_settings set writes_enabled = false`);
  await sql(`insert into public.meta_guard_ad_accounts (organization_id, ad_account_id, name, enabled) values ('${ORG}','${ACC}','ATZ',true)`);
  await sql(`select public.set_meta_guard_token('${ORG}','${ACC}','token-falso-de-teste-000000000')`);
}

/** o relógio do banco (só no teste) acompanha o relógio controlado */
const syncClock = () => sql(`update public.it_clock set ms = ${offset}`);

async function heartbeat(modes: Record<number, Mode> = {}, ms = 61_000) {
  for (const [n, m] of Object.entries(modes)) uaz.set(`tok${n}`, m);
  advance(ms);
  await syncClock();
  const t0 = performance.now();
  const res = await handlers[0](new Request("http://sb.local/functions/v1/uazapi-heartbeat", { method: "POST", body: "{}" }));
  const body = await res.json();
  await Promise.all(background.splice(0));
  return { status: res.status, body, t0, ms: performance.now() - t0 };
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

// ---------- Fase 2.2 ----------
const streakRow = (n: number) => sql(`select streak||':'||(confirmed_at is not null)||':'||version from public.meta_guard_streaks where connection_id='${uuid(n)}'`);
const one = async (n: number) => (await sql(`select to_jsonb(i) from public.meta_guard_intents i where connection_id='${uuid(n)}'`));
const post = async () => {
  await syncClock();
  return await handlers[0](new Request("http://sb.local/functions/v1/uazapi-heartbeat", { method: "POST", body: "{}" }));
};
const rpc = async (name: string, args: unknown) => {
  const r = await fetch(`http://sb.local/rest/v1/rpc/${name}`, {
    method: "POST", headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

it("heartbeats sobrepostos: contador atômico, uma intenção, um POST por objeto", async () => {
  await setup([81, 82]);
  await heartbeat();
  await beats({ 81: "down", 82: "down" }, 3);
  advance(61_000);
  lag.db = 5;
  await Promise.all([post(), post(), post(), post()]);
  await Promise.all(background.splice(0));
  assertEquals([await streakRow(81), await streakRow(82)], ["4:true:5", "4:true:5"]);
  assertEquals(await count("select count(*) from public.meta_guard_intents"), 2);
  assertEquals(meta.posts.map((p) => p.id).sort(), ["70000081", "70000082", "90000081", "90000082"]);
  assertEquals(await count("select count(*) from public.meta_guard_actions"), 4);
});

it("resposta DISCONNECTED lenta de execução antiga não desfaz a reconexão vista pela execução mais nova", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 3);
  advance(61_000);
  script.set("tok81", [{ mode: "down", delay: 1500 }, { mode: "up", delay: 0 }]);
  const older = post();
  await pause(400);
  advance(1000);
  const newer = await post();
  await newer.body?.cancel();
  await (await older).body?.cancel();
  await Promise.all(background.splice(0));
  assertEquals(await sql(`select streak||':'||(confirmed_at is null)||':'||(down_id is null) from public.meta_guard_streaks where connection_id='${uuid(81)}'`), "0:true:true");
  assertEquals([await count("select count(*) from public.meta_guard_intents"), meta.posts.length], [0, 0]);
});

it("instância travada: vira inconclusiva no prazo, não segura as demais nem a pausa, e não altera o estado dela", async () => {
  await setup([81, 82, 83, 84]);
  await heartbeat();
  await beats({ 81: "down" }, 3);
  const t0 = performance.now();
  stats.firstPostAt = 0;
  await heartbeat({ 81: "down", 82: "hang", 83: "hang", 84: "hang" });
  const total = performance.now() - t0;
  assert(total >= 9_500 && total < 15_000, `três travadas em paralelo custam um prazo só (${total} ms)`);
  assertEquals([st("90000081"), meta.posts.length], ["PAUSED", 2]);
  assertEquals(await sql(`select streak||':'||last_result from public.meta_guard_streaks where connection_id='${uuid(82)}'`), "0:inconclusive:request_failed");
  assertEquals(await sql(`select last_real_whatsapp_state from public.evolution_instances where id='${uuid(82)}'`), "CONNECTED");
  assertEquals(await count("select count(*) from public.connection_disconnect_episodes where connection_id='" + uuid(82) + "'"), 0);
});

it("webhook check travado não atrasa a pausa", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 3);
  lag.webhook = -1;
  stats.firstPostAt = 0;
  const t0 = performance.now();
  await heartbeat({ 81: "down" });
  const total = performance.now() - t0;
  assert(stats.firstPostAt && stats.firstPostAt - t0 < 3_000, `1º POST em ${stats.firstPostAt - t0} ms`);
  assert(total >= 9_500, "a varredura em si esperou o prazo do webhook");
});

it("mais de 60 min de UazAPI sem resposta e depois 4 confirmações: pausa sozinha", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "500" }, 90);
  assertEquals(meta.posts.length, 0);
  await beats({ 81: "down" }, 4);
  assertEquals([await intents(), meta.posts.length], ["enforcing:-:false", 2]);
});

it("primeira ativação: caído antes de a escrita ser liberada fica retido; a marca não muda ao religar", async () => {
  await setup([81, 82], { neverEnabled: true });
  assertEquals(await sql("select real_activated_at is null from public.meta_guard_settings"), "t");
  await heartbeat();
  await beats({ 81: "down" }, 4);
  assertEquals(await intents(), "held:backlog:false");
  await sql("update public.meta_guard_settings set writes_enabled=true");
  const mark = await sql("select real_activated_at from public.meta_guard_settings");
  assert(mark);
  await beats({}, 3);
  assertEquals(meta.posts.length, 0);
  await sql("update public.meta_guard_settings set writes_enabled=false");
  await sql("update public.meta_guard_settings set writes_enabled=true, real_activated_at=null");
  assertEquals(await sql("select real_activated_at from public.meta_guard_settings"), mark);
  await beats({ 82: "down" }, 4);
  assertEquals(meta.posts.length, 2);
});

it("posse no banco: só o dono atual renova e grava; dono antigo é recusado", async () => {
  await setup([81], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  const i = JSON.parse(await one(81));
  const due = new Date(Date.now() + 5 * MIN).toISOString();
  const claim = (owner: string) => rpc("meta_guard_claim_intent", { p_intent_id: i.id, p_owner: owner, p_ttl_ms: 60000, p_due: due });
  const [a, b] = await Promise.all([claim("a"), claim("b")]);
  assertEquals([a.body, b.body].filter(Boolean).length, 1, "só um assume");
  const first = a.body ?? b.body;
  const renew = (who: any) => rpc("meta_guard_renew_lease", { p_intent_id: i.id, p_owner: who.lease_owner, p_fence: who.fence, p_ttl_ms: 60000 });
  assertEquals((await renew(first)).body, true);
  await sql("update public.meta_guard_intents set lease_until = clock_timestamp() - interval '1 second'"); // venceu
  const second = (await claim("c")).body;
  assertEquals(second.fence, first.fence + 1);
  assertEquals((await renew(first)).body, false);
  const authorize = (who: any, action = "00000000-0000-0000-0000-000000000000") => rpc("meta_guard_authorize_write", {
    p_intent_id: i.id, p_owner: who.lease_owner, p_fence: who.fence, p_ttl_ms: 60000, p_min_evidence: "2000-01-01T00:00:00Z",
    p_action_id: action,
  });
  assertEquals((await authorize(first)).body, "lease_lost");
  assertEquals((await authorize(second)).body, "kill_switch");
  await sql("update public.meta_guard_settings set writes_enabled=true");
  assertEquals((await authorize(second)).body, "action_closed");
  const insert = (fence: number) => sql(`insert into public.meta_guard_actions (intent_id, organization_id, connection_id, ad_code, episode_id,
    ad_account_id, campaign_id, object_type, object_id, object_name, kind, status_before, result, idempotency_key, association_source, run_id, dry_run, fence)
    select id, organization_id, connection_id, ad_code, episode_id, '${ACC}', '90000081', 'campaign', '90000081', 'x', 'pause', 'ACTIVE', 'planned',
    gen_random_uuid()::text, 'name', 'r', false, ${fence} from public.meta_guard_intents`);
  await assert_rejects(() => insert(first.fence), "meta_guard_lease_lost");
  await insert(second.fence);
  const action = await sql("select id from public.meta_guard_actions");
  // o cadastro dizendo CONNECTED barra o envio mesmo que a contagem ainda não saiba
  await sql(`update public.evolution_instances set last_real_whatsapp_state='CONNECTED' where id='${uuid(81)}'`);
  assertEquals((await authorize(second, action)).body, "instance_reports_connected");
  await sql(`update public.evolution_instances set last_real_whatsapp_state='DISCONNECTED' where id='${uuid(81)}'`);
  assertEquals((await authorize(second, action)).body, "ok");
  assertEquals(await sql("select write_sent from public.meta_guard_actions"), "t");
  await assert_rejects(() => insert(second.fence), "meta_guard_actions_one_open");
  await assert_rejects(() => sql(`update public.meta_guard_actions set result='paused', fence=${first.fence}`), "meta_guard_lease_lost");
});

it("posse vencida durante o POST: o novo dono reconcilia; o antigo não grava; nada duplicado no histórico", async () => {
  await setup([81]);
  await heartbeat();
  meta.onPost = async () => {
    meta.onPost = null;
    await sql("update public.meta_guard_intents set lease_until = clock_timestamp() - interval '1 second', next_attempt_at = now() - interval '1 hour'");
    await runGuard();
  };
  await beats({ 81: "down" }, 4);
  await beats({}, 2);
  assertEquals(meta.posts.map((p) => p.id), ["90000081", "70000081"]);
  assertEquals(await sql("select string_agg(object_type||':'||result, ',' order by object_type desc) from public.meta_guard_actions"), "campaign:paused,adset:paused");
});

it("executor interrompido com a posse: ninguém age até vencer; depois conclui", async () => {
  await setup([81], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  await sql("update public.meta_guard_settings set writes_enabled=true");
  await sql("update public.meta_guard_intents set lease_owner='morto', lease_until = clock_timestamp() + interval '1 hour', fence = fence + 1");
  await beats({}, 3);
  assertEquals(meta.posts.length, 0);
  await sql("update public.meta_guard_intents set lease_until = clock_timestamp() - interval '1 second'");
  await heartbeat();
  assertEquals(meta.posts.length, 2);
});

it("POST processado com resposta perdida: reconcilia antes de repetir", async () => {
  await setup([81]);
  await heartbeat();
  meta.loseResponse.add("90000081");
  await beats({ 81: "down" }, 4);
  assertEquals(st("90000081"), "PAUSED");
  await beats({}, 4);
  assertEquals(meta.posts.filter((p) => p.id === "90000081").length, 1);
  assertEquals(await count("select count(*) from public.meta_guard_actions where result='paused'"), 2);
});

it("funções novas são exclusivas do service_role", async () => {
  await setup([81]);
  const anon = await jwt({ role: "anon" });
  for (const fn of ["meta_guard_open_intent", "meta_guard_claim_intent", "meta_guard_authorize_write", "touch_meta_guard_heartbeat"]) {
    assertEquals(await sql(`select bool_or(has_function_privilege('anon', oid, 'execute') or has_function_privilege('authenticated', oid, 'execute')) from pg_proc where proname='${fn}'`), "f", fn);
  }
  const r = await realFetch(`${REST}/rpc/meta_guard_renew_lease`, {
    method: "POST", headers: { Authorization: `Bearer ${anon}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_intent_id: uuid(1), p_owner: "x", p_fence: 1, p_ttl_ms: 1 }),
  });
  assert(r.status >= 400);
  await r.body?.cancel();
});

// ---------- medições locais (IT_PERF=1): latências simuladas, sem limites de requisição da Meta ----------
if (Deno.env.get("IT_PERF")) it("perf: 50, 60 e 100 chips", async () => {
  const out: string[] = [];
  const slow = { uaz: 300, meta: 250, db: 15, webhook: 0 };
  const timed = async (modes: Record<number, Mode> = {}) => {
    stats.db = 0; stats.firstPostAt = 0; const calls = uazCalls, posts = meta.posts.length;
    const { t0, ms } = await heartbeat(modes); // sem o ajuste do relógio do teste
    return {
      ms: Math.round(ms), db: stats.db, uaz: uazCalls - calls, posts: meta.posts.length - posts,
      first: stats.firstPostAt ? Math.round(stats.firstPostAt - t0) : null,
    };
  };
  for (const n of (Deno.env.get("IT_N") ?? "50,60,100").split(",").map(Number)) {
    const chips = Array.from({ length: n - 1 }, (_, i) => i + 2);
    const fresh = async () => { await setup(chips); Object.assign(lag, slow); await heartbeat(); };
    await fresh();
    out.push(`N=${n} tick saudável (guard ligado): ${JSON.stringify(await timed())}`);
    env("ENABLED", "false");
    out.push(`N=${n} tick saudável (guard desligado): ${JSON.stringify(await timed())}`);
    broken.noClock = true; // equivale ao heartbeat anterior: sem relógio e sem reserva
    out.push(`N=${n} tick saudável (guard desligado, sem ordenação): ${JSON.stringify(await timed())}`);
    broken.noClock = false;
    if (Deno.env.get("IT_STEADY")) continue;
    env("ENABLED", "true");
    await beats({ 2: "down" }, 3);
    out.push(`N=${n} 1 queda, 4ª confirmação: ${JSON.stringify(await timed({ 2: "down" }))}`);
    for (const hung of [1, 10]) {
      await fresh();
      const modes: Record<number, Mode> = { 2: "down" };
      for (let i = 0; i < hung; i++) modes[10 + i] = "hang";
      await beats({ 2: "down" }, 3);
      out.push(`N=${n} 1 queda + ${hung} instância(s) travada(s): ${JSON.stringify(await timed(modes))}`);
    }
    for (const dropped of [10, n - 1]) {
      await fresh();
      const modes = Object.fromEntries(chips.slice(0, dropped).map((c) => [c, "down" as Mode]));
      await beats(modes, 3);
      const t0 = performance.now();
      const first = await timed(modes);
      let ticks = 1;
      const campaignsLeft = () => meta.campaigns.filter((c) => c.status === "ACTIVE").length - (n - 1 - dropped);
      const setsLeft = () => meta.adsets.filter((c) => c.status === "ACTIVE").length - (n - 1 - dropped);
      let campaignsDone = campaignsLeft() === 0 ? ticks : 0;
      while (setsLeft() > 0 && ticks < 40) {
        await timed(); ticks++;
        if (!campaignsDone && campaignsLeft() === 0) campaignsDone = ticks;
      }
      out.push(`N=${n} ${dropped} quedas simultâneas: 1ª execução ${JSON.stringify(first)}; campanhas todas pausadas na execução ${campaignsDone}; conjuntos na ${ticks}; tempo de processamento ${Math.round(performance.now() - t0)} ms (sem contar o intervalo do cron)`);
    }
  }
  Deno.stdout.writeSync(new TextEncoder().encode("\nPERF\n" + out.join("\n") + "\nFIMPERF\n"));
});

// ---------- Fase 2.3: achado A (ordem do estado da instância) ----------
const instState = (n: number) => sql(`select status||':'||coalesce(last_real_whatsapp_state,'-') from public.evolution_instances where id='${uuid(n)}'`);
const suspicions = () => count("select count(*) from public.connection_disconnect_episodes");
/** duas varreduras sobrepostas do chip: a que começa primeiro demora a responder */
async function overlap(n: number, slow: Mode, fast: Mode, between: () => Promise<unknown> = async () => {}) {
  advance(61_000);
  script.set(`tok${n}`, [{ mode: slow, delay: 2500 }, { mode: fast, delay: 0 }]); // folga: a nova precisa gravar antes
  const older = post();
  await pause(300);
  advance(2_000);
  await between();
  await post();
  await older;
  await Promise.all(background.splice(0));
}

it("A: DISCONNECTED antigo não sobrescreve CONNECTED mais novo nem abre suspeita", async () => {
  await setup([81]);
  await heartbeat();
  await overlap(81, "down", "up");
  assertEquals(await instState(81), "connected:CONNECTED");
  assertEquals(await suspicions(), 0, "observação velha não gera alerta");
});

it("A: CONNECTED antigo não sobrescreve DISCONNECTED mais novo", async () => {
  await setup([81]);
  await heartbeat();
  await overlap(81, "up", "down");
  assertEquals(await instState(81), "disconnected:DISCONNECTED");
});

/** mesmas colunas que o webhook grava num evento de conexão */
const webhookWrite = (n: number, state: string) =>
  sql(`update public.evolution_instances set status='${state === "open" ? "connected" : "disconnected"}', last_real_whatsapp_state='${state}',
    last_real_whatsapp_ping='${new Date().toISOString()}' where id='${uuid(n)}'`);

it("A: evento do webhook durante uma consulta lenta não é sobrescrito pela consulta antiga", async () => {
  await setup([81]);
  await heartbeat();
  advance(61_000);
  await syncClock();
  script.set("tok81", [{ mode: "up", delay: 900 }]);
  const older = post();
  await pause(300);
  await webhookWrite(81, "close");
  await older;
  await Promise.all(background.splice(0));
  assertEquals(await instState(81), "disconnected:close");
  // a consulta seguinte, iniciada depois do evento, volta a valer
  await heartbeat({ 81: "up" });
  assertEquals(await instState(81), "connected:CONNECTED");
});

it("A: horários da última observação nunca retrocedem, venha de onde vier a gravação", async () => {
  await setup([81]);
  await heartbeat();
  const times = () => sql(`select last_health_at||'|'||last_real_whatsapp_ping from public.evolution_instances where id='${uuid(81)}'`);
  const before = await times();
  await sql(`update public.evolution_instances set last_health_at='2020-01-01', last_real_whatsapp_ping='2020-01-01' where id='${uuid(81)}'`);
  assertEquals(await times(), before);
});

// ---------- Fase 2.3: achado B (posse da intenção) ----------
const { createClient: supabaseClient } = await import("https://esm.sh/@supabase/supabase-js@2");
const { createSupabaseGuardStore } = await import("../../supabase/functions/_shared/meta-chip-guard/store.ts");
const guardStore = () => createSupabaseGuardStore(supabaseClient("http://sb.local", SERVICE));

/** A assume, a posse vence e B assume. Devolve as duas visões da mesma intenção. */
async function takeover() {
  await setup([81], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  const store = guardStore();
  const base = JSON.parse(await one(81));
  const due = new Date(Date.now() + 5 * MIN);
  const old = (await store.claimIntent(base, "antigo", 60_000, due))!;
  await sql("update public.meta_guard_intents set lease_until = clock_timestamp() - interval '1 second'");
  const current = (await store.claimIntent(base, "novo", 60_000, due))!;
  const row = () => sql("select status||':'||coalesce(status_reason,'-')||':'||attempts||':'||coalesce(lease_owner,'-') from public.meta_guard_intents");
  return { store, old, current, row };
}
const attempt = (p: Promise<unknown>) => p.catch(() => null);

it("B: executor sem a posse não registra falha, sucesso nem agendamento na intenção", async () => {
  const { store, old, row } = await takeover();
  const before = await row();
  await attempt(store.updateIntent(old, { status: "pending", status_reason: "unprotected", attempts: 9, next_attempt_at: null }));
  assertEquals(await row(), before, "falha do dono antigo");
  await attempt(store.updateIntent(old, { status: "enforcing", status_reason: null, attempts: 0, next_attempt_at: null }));
  assertEquals(await row(), before, "sucesso do dono antigo");
  await attempt(store.releaseLease(old));
  assertEquals(await row(), before, "não libera a posse do outro");
  assertEquals(await store.renewLease(old, 60_000), false);
});

it("B: posse vencida, mesmo sem outro dono, não renova nem grava", async () => {
  const { store, current, row } = await takeover();
  await sql("update public.meta_guard_intents set lease_until = clock_timestamp() - interval '1 second'");
  const before = await row();
  assertEquals(await store.renewLease(current, 60_000), false);
  await attempt(store.updateIntent(current, { status: "enforcing", attempts: 3 }));
  assertEquals(await row(), before);
  await assert_rejects(() => sql(`insert into public.meta_guard_actions (intent_id, organization_id, connection_id, ad_code, episode_id,
    ad_account_id, campaign_id, object_type, object_id, object_name, kind, status_before, result, idempotency_key, association_source, run_id, dry_run, fence)
    select id, organization_id, connection_id, ad_code, episode_id, '${ACC}', '90000081', 'campaign', '90000081', 'x', 'pause', 'ACTIVE', 'planned',
    gen_random_uuid()::text, 'name', 'r', false, fence from public.meta_guard_intents`), "meta_guard_lease_lost");
});

// ---------- Fase 2.3: casos de borda ----------
it("A: sem a migration o heartbeat grava como antes e avisa na resposta", async () => {
  await setup([81]);
  assertEquals((await heartbeat()).body.state_ordering, true);
  broken.noClock = true;
  assertEquals((await heartbeat({ 81: "down" })).body.state_ordering, false);
  assertEquals([await instState(81), await suspicions()], ["disconnected:DISCONNECTED", 1]);
});

it("A: falha ao gravar o estado não gera alerta e vira inconclusiva para o guard", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 3);
  broken.instanceWrite = true;
  await sql("delete from public.connection_disconnect_episodes");
  await heartbeat();
  assertEquals([meta.posts.length, await suspicions()], [0, 0]);
  assertEquals(await sql(`select (confirmed_at is null)||':'||streak from public.meta_guard_streaks where connection_id='${uuid(81)}'`), "true:0");
});

it("A: observação recusada pelo cadastro não conta no guard (nem confirma nem pausa)", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 3);
  advance(61_000);
  await syncClock();
  script.set("tok81", [{ mode: "down", delay: 900 }]);
  const older = post();
  await pause(300);
  await webhookWrite(81, "open");
  await older;
  await Promise.all(background.splice(0));
  assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_intents")], [0, 0]);
  assertEquals(await sql(`select streak from public.meta_guard_streaks where connection_id='${uuid(81)}'`), "3");
  await heartbeat({ 81: "down" }); // a consulta seguinte, mais nova que o evento, é a 4ª
  assertEquals(meta.posts.length, 2);
});

it("A: horário declarado no futuro não bloqueia as observações seguintes; painel segue editando", async () => {
  await setup([81]);
  await heartbeat();
  await sql(`update public.evolution_instances set pending_observed_at = now() + interval '30 days' where id='${uuid(81)}'`);
  await heartbeat({ 81: "down" });
  assertEquals(await instState(81), "disconnected:DISCONNECTED");
  await sql("grant select, update on public.evolution_instances to authenticated");
  await sql(`set role authenticated; update public.evolution_instances set offer_name='x' where id='${uuid(81)}'`);
  assertEquals(await sql(`select offer_name||':'||(pending_observed_at is null) from public.evolution_instances where id='${uuid(81)}'`), "x:true");
});

it("B: resposta tardia que falha, com a posse já perdida, não registra erro nem alerta", async () => {
  await setup([81]);
  await heartbeat();
  meta.loseResponse.add("90000081");
  meta.onPost = async () => {
    meta.onPost = null;
    await sql("update public.meta_guard_intents set lease_until = clock_timestamp() - interval '1 second', next_attempt_at = now() - interval '1 hour'");
    meta.loseResponse.delete("90000081");
    await runGuard(); // o novo dono reconcilia
    meta.loseResponse.add("90000081"); // e só então a resposta do antigo "se perde"
  };
  await beats({ 81: "down" }, 4);
  assertEquals(await sql("select string_agg(result||':'||attempts||':'||coalesce(error_code,'-'), ',' order by object_type desc) from public.meta_guard_actions"),
    "paused:0:-,paused:0:-");
  assert(!sentMessages.some((m) => m.includes("possivelmente gastando")), sentMessages.join("|"));
  assertEquals(await count("select count(*) from public.meta_guard_notifications where kind='paused'"), 1);
});

it("B: sem UPDATE direto; transição proibida recusada; aviso só junto com a gravação aceita", async () => {
  await setup([81], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  const store = guardStore();
  const base = JSON.parse(await one(81));
  const direct = await fetch(`http://sb.local/rest/v1/meta_guard_intents?id=eq.${base.id}`, {
    method: "PATCH", headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "cancelled" }),
  });
  await direct.body?.cancel();
  assert(direct.status >= 400, String(direct.status));
  const held = (await store.claimIntent(base, "dono", 60_000, new Date(Date.now() + 5 * MIN)))!;
  const note = { organization_id: ORG, kind: "paused", dedupe_key: "t-1", message: "x" };
  const notes = () => count("select count(*) from public.meta_guard_notifications where dedupe_key='t-1'");
  assertEquals(await store.updateIntent({ ...held, version: held.version + 1 }, { status: "enforcing" }, note), null);
  assertEquals(await notes(), 0);
  const recovered = (await store.updateIntent(held, { status: "recovered" }, note))!;
  assertEquals(await notes(), 1);
  assertEquals(await store.updateIntent(recovered, { status: "pending" }), null, "reconectada não volta a pendente");
});

it("B: reconexão só encerra a queda que deixou de ser a atual", async () => {
  await setup([81], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  const store = guardStore();
  const current = JSON.parse(await one(81));
  assertEquals(await store.closeOnReconnect(current.id, new Date()), null, "a queda ainda é a atual");
  await heartbeat({ 81: "up" });
  assertEquals(await sql("select status from public.meta_guard_intents"), "recovered"); // intenção real: sempre avisa
});

it("DRY_RUN: com queda confirmada, reconexão e nova queda, nenhum POST sai", async () => {
  await setup([81], { dryRun: true, writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  await beats({ 81: "up" }, 2);
  await beats({ 81: "down" }, 5);
  assertEquals(meta.posts.length, 0);
  assert(await count("select count(*) from public.meta_guard_actions where dry_run") >= 2);
});

it("A: gravações por mensagem (webhook e envio) não invalidam a consulta em andamento", async () => {
  await setup([81]);
  await heartbeat();
  advance(61_000);
  await syncClock();
  script.set("tok81", [{ mode: "down", delay: 900 }]);
  const older = post();
  await pause(300);
  await sql(`update public.evolution_instances set last_webhook_event_at='${new Date().toISOString()}', webhook_status='ok' where id='${uuid(81)}'`);
  await sql(`update public.evolution_instances set last_health_at='${new Date().toISOString()}', health_data='{"last_msg_id":"m"}' where id='${uuid(81)}'`);
  await older;
  await Promise.all(background.splice(0));
  assertEquals(await instState(81), "disconnected:DISCONNECTED");
});

// ---------- Fase 2.4: caminhos de escrita ----------
const instanceRow = async (n: number) => JSON.parse(await sql(`select to_jsonb(e) from public.evolution_instances e where id='${uuid(n)}'`));
/** o que o webhook faz com um evento de conexão (função real do index.ts) */
const connectionEvent = async (n: number, state: string) => {
  await syncClock();
  await webhook.handleAdminStatusAlert(supabaseClient("http://sb.local", SERVICE), await instanceRow(n), state);
};
const sync = async () => {
  await syncClock();
  const res = await handlers[2](new Request("http://sb.local/functions/v1/whatsapp-proxy", {
    method: "POST", headers: { Authorization: `Bearer ${SERVICE}`, "x-internal-key": SERVICE, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "sync_instances", organization_id: ORG }),
  }));
  return { status: res.status, body: await res.json() };
};
const listItem = (n: number, status: string) => ({ id: `i${n}`, name: `chip${n}`, status, token: `tok${n}` });

for (const [slow, newer, expected] of [
  ["disconnected", "up", "connected:CONNECTED"],
  ["connected", "down", "disconnected:DISCONNECTED"],
] as const) {
  it(`C: lista antiga "${slow}" do botão sincronizar não sobrescreve o heartbeat mais novo`, async () => {
    await setup([81]);
    await heartbeat();
    list.items = [listItem(81, slow)];
    list.delay = 900;
    const older = sync();
    await pause(300);
    advance(2_000);
    uaz.set("tok81", newer);
    await post();
    assertEquals((await older).status, 200);
    await Promise.all(background.splice(0));
    assertEquals(await instState(81), expected);
  });
}

it("C: botão sincronizar sem concorrência continua atualizando o status", async () => {
  await setup([81]);
  await heartbeat();
  list.items = [listItem(81, "disconnected")];
  assertEquals((await sync()).body.ok, true);
  assertEquals((await instanceRow(81)).status, "disconnected");
});

it("W: evento de queda atrasado, com o chip já reconectado, não sobrescreve nem abre suspeita", async () => {
  await setup([81]);
  await heartbeat();
  await sql("delete from public.connection_disconnect_episodes");
  await connectionEvent(81, "close");
  await connectionEvent(81, "close"); // duplicado
  assertEquals([await instState(81), await suspicions()], ["connected:CONNECTED", 0]);
});

it("W: evento de conexão atrasado, com o chip já caído, não volta a CONNECTED", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 2);
  await connectionEvent(81, "open");
  await connectionEvent(81, "open");
  assertEquals(await instState(81), "disconnected:DISCONNECTED");
});

it("H: ação não nasce depois do episódio encerrado; envio não é marcado depois do encerramento", async () => {
  await setup([81], { writes: false });
  await heartbeat();
  await beats({ 81: "down" }, 4);
  const store = guardStore();
  const held = (await store.claimIntent(JSON.parse(await one(81)), "dono", 60_000, new Date(Date.now() + 5 * MIN)))!;
  const insert = (key: string) => sql(`insert into public.meta_guard_actions (intent_id, organization_id, connection_id, ad_code, episode_id,
    ad_account_id, campaign_id, object_type, object_id, object_name, kind, status_before, result, idempotency_key, association_source, run_id, dry_run, fence)
    select id, organization_id, connection_id, ad_code, episode_id, '${ACC}', '${key}', 'campaign', '${key}', 'x', 'pause', 'ACTIVE', 'planned',
    '${key}', 'name', 'r', false, ${held.fence} from public.meta_guard_intents`);
  await insert("11111");
  // reconexão: a contagem já mudou, a intenção ainda não foi encerrada
  await sql(`update public.meta_guard_streaks set down_id = null, confirmed_at = null where connection_id='${uuid(81)}'`);
  await assert_rejects(() => insert("22222"), "meta_guard");
  await assert_rejects(() => sql("update public.meta_guard_actions set write_sent = true where object_id='11111'"), "meta_guard");
  // resultado tardio de algo iniciado antes continua registrável
  await sql("update public.meta_guard_actions set result='unconfirmed', error_code='timeout' where object_id='11111'");
});

const connect = async (n: number) => {
  await syncClock();
  return await handlers[2](new Request("http://sb.local/functions/v1/whatsapp-proxy", {
    method: "POST", headers: { Authorization: `Bearer ${SERVICE}`, "x-internal-key": SERVICE, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "connect_instance", id: uuid(n), organization_id: ORG }),
  }));
};

it("W: consulta sem resposta não grava estado; evento de queda ainda levanta a suspeita", async () => {
  await setup([81]);
  await heartbeat();
  await sql("delete from public.connection_disconnect_episodes");
  uaz.set("tok81", "401");
  await connectionEvent(81, "open");
  assertEquals([await instState(81), await suspicions()], ["connected:CONNECTED", 0]);
  await connectionEvent(81, "close");
  assertEquals([await instState(81), await suspicions()], ["connected:CONNECTED", 1]);
});

it("W: queda confirmada pela consulta grava e levanta uma só suspeita", async () => {
  await setup([81]);
  await heartbeat();
  await sql("delete from public.connection_disconnect_episodes");
  uaz.set("tok81", "down");
  await connectionEvent(81, "LoggedOut".toLowerCase());
  await connectionEvent(81, "close");
  assertEquals([await instState(81), await suspicions()], ["disconnected:DISCONNECTED", 1]);
});

it("W: QR atrasado não substitui conectada nem desconectada; o QR continua guardado", async () => {
  await setup([81]);
  await heartbeat();
  const qr = (code: string) => webhook.applyQrEvent(supabaseClient("http://sb.local", SERVICE), uuid(81), code);
  const row = async () => { const r = await instanceRow(81); return [r.status, r.qr_code]; };
  await qr("qr-1");
  assertEquals(await row(), ["connected", "qr-1"]);
  await beats({ 81: "down" }, 1);
  await qr("qr-2");
  assertEquals(await row(), ["disconnected", "qr-2"]);
  await sql(`update public.evolution_instances set status='created' where id='${uuid(81)}'`);
  await qr("qr-3");
  assertEquals(await row(), ["qr_pending", "qr-3"]);
  await sql(`update public.evolution_instances set status=null where id='${uuid(81)}'`);
  await qr("qr-4");
  assertEquals(await row(), ["qr_pending", "qr-4"]);
});

it("W: sem o gatilho o evento de QR guarda o código e não toca no status", async () => {
  await setup([81]);
  await heartbeat();
  await sql(`update public.evolution_instances set status='created' where id='${uuid(81)}'`);
  await trigger("DISABLE");
  try {
    await webhook.applyQrEvent(supabaseClient("http://sb.local", SERVICE), uuid(81), "qr-sem-ordem");
    const r = await instanceRow(81);
    assertEquals([r.status, r.qr_code], ["created", "qr-sem-ordem"]);
  } finally {
    await trigger("ENABLE");
  }
});

it("W: mensagem não consulta nem grava estado; o heartbeat reconcilia no ciclo seguinte", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 1);
  const db = supabaseClient("http://sb.local", SERVICE);
  const held = await instanceRow(81);
  const before = uazCalls;
  for (let i = 0; i < 10; i++) await webhook.autoCorrectInstance(db, { ...held }, "message", "");
  await webhook.autoCorrectInstance(db, held, "message", "5511999990000@s.whatsapp.net");
  assertEquals([uazCalls - before, held.status, await instState(81)], [0, "connected", "disconnected:DISCONNECTED"]);
  uaz.set("tok81", "up");
  advance(61_000);
  await heartbeat();
  assertEquals(await instState(81), "connected:CONNECTED");
});

it("W: instância em qr_pending volta a connected pelo heartbeat, sem depender do webhook", async () => {
  await setup([81]);
  await heartbeat();
  await sql(`update public.evolution_instances set status='qr_pending' where id='${uuid(81)}'`);
  advance(61_000);
  await heartbeat();
  assertEquals((await instanceRow(81)).status, "connected");
});

it("W: consulta de evento de conexão interrompida não deixa pendência: o heartbeat grava e abre a suspeita", async () => {
  await setup([81]);
  await heartbeat();
  await sql("delete from public.connection_disconnect_episodes");
  advance(61_000);
  // a consulta do webhook nunca volta (equivale ao isolate encerrado antes de gravar)
  script.set("tok81", [{ mode: "hang", delay: 0 }]);
  await syncClock();
  const lost = webhook.scheduleConnectionCheck(supabaseClient("http://sb.local", SERVICE), await instanceRow(81), "connected");
  await pause(300);
  uaz.set("tok81", "down");
  advance(2_000);
  await heartbeat();
  assertEquals([await instState(81), await suspicions()], ["disconnected:DISCONNECTED", 1]);
  await lost; // quando termina (prazo de 8 s), não altera o que o heartbeat gravou
  assertEquals(await instState(81), "disconnected:DISCONNECTED");
});

it("W: consulta lenta de evento antigo não sobrescreve o heartbeat mais novo", async () => {
  await setup([81]);
  await heartbeat();
  advance(61_000);
  script.set("tok81", [{ mode: "up", delay: 2500 }]);
  await syncClock();
  const older = webhook.scheduleConnectionCheck(supabaseClient("http://sb.local", SERVICE), await instanceRow(81), "connected");
  await pause(300);
  advance(2_000);
  uaz.set("tok81", "down");
  await heartbeat();
  await older;
  assertEquals(await instState(81), "disconnected:DISCONNECTED");
});

it("DRY_RUN não declarado: o guard fica parado, sem contagem, intenção ou POST", async () => {
  await setup([81]);
  await heartbeat();
  for (const value of ["", "TRUE", "1"]) {
    env("DRY_RUN", value);
    await beats({ 81: "down" }, 5);
  }
  assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_intents")], [0, 0]);
  assertEquals(await sql(`select streak from public.meta_guard_streaks where connection_id='${uuid(81)}'`), "0");
});

it("C: QR pedido antes de uma conexão mais nova não volta a instância para qr_pending", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "down" }, 1);
  list.connectQr = true;
  list.delay = 900;
  const older = connect(81);
  await pause(300);
  advance(2_000);
  uaz.set("tok81", "up");
  await post();
  assertEquals((await older).status, 200);
  await Promise.all(background.splice(0));
  assertEquals(await instState(81), "connected:CONNECTED");
});

it("C: heartbeat, webhook e botão ao mesmo tempo terminam no estado da consulta mais nova", async () => {
  await setup([81, 82]);
  await heartbeat();
  list.items = [listItem(81, "connected"), listItem(82, "connected")];
  list.delay = 600;
  const old = sync();
  await pause(200);
  advance(2_000);
  uaz.set("tok81", "down");
  await Promise.all([post(), connectionEvent(81, "open"), connectionEvent(81, "close")]);
  await old;
  await Promise.all(background.splice(0));
  assertEquals([await instState(81), await instState(82)], ["disconnected:DISCONNECTED", "connected:CONNECTED"]);
});

it("sem a migration: botão e evento de conexão não gravam estado; o heartbeat continua reconciliando", async () => {
  await setup([81]);
  await heartbeat();
  broken.noClock = true;
  list.items = [listItem(81, "disconnected")];
  await sync();
  assertEquals((await instanceRow(81)).status, "connected", "a lista não grava sem ordenação");
  uaz.set("tok81", "down");
  await connectionEvent(81, "close");
  assertEquals(await instState(81), "connected:CONNECTED", "o webhook não grava sem ordenação");
  const beat = await heartbeat({ 81: "down" });
  assertEquals([beat.body.state_ordering, await instState(81)], [false, "disconnected:DISCONNECTED"]);
});

const trigger = (action: "ENABLE" | "DISABLE") =>
  sql(`alter table public.evolution_instances ${action} trigger aa_evolution_instances_state_order`);

it("rollback parcial (gatilho desabilitado, função presente): ninguém além do heartbeat grava e o guard fica parado", async () => {
  await setup([81]);
  await heartbeat();
  await trigger("DISABLE");
  try {
    assertEquals(await sql("select public.evolution_state_clock() is null"), "t");
    list.items = [listItem(81, "disconnected")];
    await sync();
    uaz.set("tok81", "down");
    await connectionEvent(81, "close");
    list.connectQr = true;
    await connect(81);
    assertEquals(await instState(81), "connected:CONNECTED");
    await beats({ 81: "down" }, 6);
    assertEquals(await instState(81), "disconnected:DISCONNECTED");
    assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_intents")], [0, 0]);
    assertEquals(await sql("select pending_observed_at is null from public.evolution_instances where name='chip81'"), "t");
  } finally {
    await trigger("ENABLE");
  }
});

it("ordenação removida no meio da execução: o banco recusa a autorização seguinte e nada mais vai à Meta", async () => {
  await setup([81, 82]);
  await heartbeat();
  meta.onPost = async () => { meta.onPost = null; await trigger("DISABLE"); };
  try {
    await beats({ 81: "down", 82: "down" }, 4);
    assertEquals(meta.posts.length, 1);
    assert(JSON.stringify(guardResponses.at(-1)?.body.skipped).includes("ordering_unavailable"), JSON.stringify(guardResponses.at(-1)));
    assertEquals(await count("select count(*) from public.meta_guard_actions where write_sent"), 1);
  } finally {
    await trigger("ENABLE");
  }
  await beats({}, 3);
  assertEquals([st("90000081"), st("90000082")], ["PAUSED", "PAUSED"], "com a ordenação de volta a pausa obrigatória segue");
});

it("relógio ilegível: webhook não grava, guard não conta e o heartbeat declara o horário envelhecido", async () => {
  await setup([81]);
  await heartbeat();
  broken.clockError = true;
  uaz.set("tok81", "down");
  await connectionEvent(81, "close");
  assertEquals(await instState(81), "connected:CONNECTED");
  const beat = await heartbeat({ 81: "down" });
  assertEquals([beat.body.state_ordering, await instState(81)], [false, "disconnected:DISCONNECTED"]);
  await beats({ 81: "down" }, 6);
  assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_intents")], [0, 0]);
});

it("H: reconexão com o POST em trânsito: o resultado tardio fica registrado, sem reabrir nem pausar mais", async () => {
  await setup([81]);
  await heartbeat();
  meta.onPost = async () => {
    meta.onPost = null;
    uaz.set("tok81", "up");
    advance(61_000);
    await heartbeat();
  };
  await beats({ 81: "down" }, 4);
  await beats({}, 3);
  assertEquals(meta.posts.map((p) => p.id), ["90000081"]);
  assertEquals(await sql("select string_agg(object_type||':'||result||':'||write_sent, ',') from public.meta_guard_actions"), "campaign:paused:true");
  assertEquals(await sql("select status from public.meta_guard_intents"), "recovered");
});

it("401 numa instância antes conectada: um aviso de monitoramento, nenhuma pausa, estado intacto", async () => {
  await setup([81]);
  await heartbeat();
  await beats({ 81: "401" }, 6);
  assertEquals(await count("select count(*) from public.meta_guard_notifications where kind='monitoring_unavailable'"), 1);
  assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_intents")], [0, 0]);
});

it("W: resposta contraditória (connected=false sem os demais sinais) não grava queda", async () => {
  await setup([81]);
  await heartbeat();
  await sql("delete from public.connection_disconnect_episodes");
  uaz.set("tok81", "partial");
  await connectionEvent(81, "open");
  assertEquals([await instState(81), await suspicions()], ["connected:CONNECTED", 0]);
});

it("sem a migration de ordenação o guard não conta queda nem pausa", async () => {
  await setup([81]);
  await heartbeat();
  broken.noClock = true;
  await beats({ 81: "down" }, 6);
  assertEquals([meta.posts.length, await count("select count(*) from public.meta_guard_intents")], [0, 0]);
});

it("C: resposta antiga do heartbeat não sobrescreve a sincronização mais nova", async () => {
  await setup([81]);
  await heartbeat();
  advance(61_000);
  script.set("tok81", [{ mode: "down", delay: 900 }]);
  const older = post();
  await pause(300);
  advance(2_000);
  list.items = [listItem(81, "connected")];
  await handlers[2](new Request("http://sb.local/functions/v1/whatsapp-proxy", {
    method: "POST", headers: { Authorization: `Bearer ${SERVICE}`, "x-internal-key": SERVICE, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "sync_instances", organization_id: ORG }),
  }));
  await older;
  await Promise.all(background.splice(0));
  assertEquals((await instanceRow(81)).status, "connected");
});

it("nenhum POST de toda a suíte pediu outra coisa que não PAUSED", async () => {
  assert(everPosted.length > 20);
  assertEquals([...new Set(everPosted)], ["status=PAUSED"]);
  console.log = quiet.log; console.error = quiet.error; console.warn = quiet.warn;
});
