import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { processDueEpisodes } from "../connection-alerts/episode.ts";
import { classifyStatus } from "../connection-alerts/status.ts";
import { type GuardConfig, loadGuardConfig } from "./config.ts";
import { runExecutor } from "./executor.ts";
import { type FakeCampaign, FakeMeta, MemStore } from "./fakes.ts";
import { campaignCodes, resolveMapping, suggestInstanceCode } from "./match.ts";
import { createMetaClient, MetaError } from "./meta-client.ts";
import { probeWithInstanceState } from "./probe.ts";
import { recordGuardObservations, type Sweep } from "./record.ts";
import { nextStreak, type ObservationKind, observationFromProbe, type Streak } from "./streak.ts";

const ORG = "org-1";
const MIN = 60_000;
const T0 = Date.parse("2026-12-05T12:00:00Z");
const ACC = ["1486618722098425", "1021757793955471"];

function camp(n: number, name: string, over: Partial<FakeCampaign> = {}): FakeCampaign {
  return {
    id: `90000${n}`, account: ACC[0], name, status: "ACTIVE",
    adsets: [{ id: `70000${n}`, name: "CHIP16-TAG10-Compra-Compra", status: "ACTIVE" }], ...over,
  };
}

function world(campaigns: FakeCampaign[], env: Record<string, string> = {}) {
  const store = new MemStore();
  const meta = new FakeMeta(campaigns);
  const config: GuardConfig = loadGuardConfig((k) => ({ META_CHIP_GUARD_ENABLED: "true", META_CHIP_GUARD_DRY_RUN: "false", ...env })[k]);
  let now = T0;
  store.settings.set(ORG, {
    organization_id: ORG, activated_at: new Date(T0 - 60 * MIN).toISOString(), breaker_tripped_at: null,
    breaker_reason: null, uazapi_unhealthy_until: null, last_heartbeat_at: null,
  });
  for (const a of ACC) { store.accounts.push({ organization_id: ORG, ad_account_id: a, name: a }); store.tokens.set(a, "token"); }
  const log = () => {};
  const chip = (id: string, code: string | null, suspectedMinAgo = 6) => {
    store.instances.push({ organization_id: ORG, id, name: `chip${code}`, phone_number: `55${id}`, archived_at: null, last_real_whatsapp_state: "DISCONNECTED" });
    if (code) store.codes.push({ organization_id: ORG, connection_id: id, ad_code: code, status: "confirmed" });
    store.episodes.push({ organization_id: ORG, id: `ep-${id}`, connection_id: id, state: "alerted", suspected_at: new Date(now - suspectedMinAgo * MIN).toISOString(), recovered_since: null, close_reason: null });
  };
  const beat = async (probes: [string, ObservationKind, string?][], sweep: Sweep | null = null, advance = 61_000) => {
    now += advance;
    await recordGuardObservations({ store, config, now: () => new Date(now), log },
      probes.map(([c, kind, detail]) => observationFromProbe({ id: c, organization_id: ORG }, { kind, state: detail ?? kind.toUpperCase() }, new Date(now))), sweep);
  };
  const down = async (id: string, times: number) => { for (let i = 0; i < times; i++) await beat([[id, "disconnected"]]); };
  const run = () => runExecutor({ store, config, now: () => new Date(now), runId: "run", createClient: (_t, w) => meta.client(w), log });
  const status = (id: string) => meta.find(id)!.status;
  return { store, meta, config, chip, beat, down, run, status, tick: (ms: number) => { now += ms; }, now: () => now };
}

Deno.test("config: desligado e em simulação por padrão; nunca menos de 4 confirmações", () => {
  const c = loadGuardConfig(() => undefined);
  assertEquals([c.enabled, c.dryRun, c.confirmations, c.massThreshold, c.massWindowMs], [false, true, 4, 4, 10 * MIN]);
  assertEquals(loadGuardConfig((k) => ({ META_CHIP_GUARD_CONFIRMATIONS: "1", META_CHIP_GUARD_DRY_RUN: "False" })[k]).confirmations, 4);
  assertEquals(loadGuardConfig((k) => ({ META_CHIP_GUARD_DRY_RUN: "False" })[k]).dryRun, true);
});

Deno.test("nomes: CHIP8, CHIP81, CHIP810, CHIP1 e CHIP11 não se confundem", () => {
  const code = (n: string) => campaignCodes(n).codes;
  assertEquals(code("CHIP81-TAG10-Conversão — Cópia"), ["81"]);
  assertEquals(code("CHIP810-x"), ["810"]);
  assertEquals(code("CHIP8 oferta"), ["8"]);
  assertEquals(code("CHIP11"), ["11"]);
  assertEquals(code("CHIP01-CO"), ["01"]);
  assertEquals(code("VENDAS-CO-C3-COMPRAS -CHIP69"), ["69"]);
  assertEquals(code("CBO-TAGS-1-X-X-CONVERSAO— C"), []);
  assertEquals(code("MICROCHIP81"), []);
  assertEquals(code("CHIP16-NATAL-COMPRA —N11"), ["16"]);
  assertEquals(campaignCodes("CHIP26novo-x"), { codes: [], suspicious: ["26novo"] });
  assertEquals(code("CHIP12 e CHIP16"), ["12", "16"]);
});

Deno.test("instâncias: sugestão incerta para canal/new/novo; ambiguidade bloqueia", () => {
  assertEquals(suggestInstanceCode("chip81-more-74991203255"), { code: "81", certain: true });
  assertEquals(suggestInstanceCode("canal21"), { code: "21", certain: false });
  assertEquals(suggestInstanceCode("canall32"), { code: "32", certain: false });
  assertEquals(suggestInstanceCode("chip17new"), { code: "17", certain: false });
  assertEquals(suggestInstanceCode("MEU CHIP P/ CLONE"), null);
  const inst = (id: string, name: string, phone: string, state = "DISCONNECTED") => ({ id, name, phone_number: phone, archived_at: null, last_real_whatsapp_state: state });
  const codes = [{ connection_id: "a", ad_code: "55", status: "confirmed" as const }];
  assertEquals(resolveMapping("a", codes, [inst("a", "chip55-CO", "1")]), { ok: true, code: "55" });
  assertEquals(resolveMapping("a", codes, [inst("a", "chip55-CO", "1"), inst("b", "chip55", "1", "CONNECTED")]), { ok: false, reason: "same_phone_connected" });
  assertEquals(resolveMapping("a", codes, [inst("a", "chip55-CO", "1"), inst("b", "chip55x", "2", "CONNECTED")]), { ok: false, reason: "lookalike_instance_connected" });
  assertEquals(resolveMapping("a", [...codes, { connection_id: "b", ad_code: "55", status: "confirmed" }], [inst("a", "x", "1")]), { ok: false, reason: "code_shared_by_instances" });
  assertEquals(resolveMapping("a", [], [inst("a", "chip55", "1")]), { ok: false, reason: "no_confirmed_code" });
});

Deno.test("contagem: timeout, 500, CONNECTING, HIBERNATED e desconhecido interrompem a sequência", () => {
  let s: Streak | null = null;
  let at = T0;
  const feed = (kind: ObservationKind, detail: string) => {
    at += 61_000;
    s = nextStreak(s, observationFromProbe({ id: "c", organization_id: ORG }, { kind, state: detail }, new Date(at)), "ep");
    return s.streak;
  };
  assertEquals([feed("disconnected", "DISCONNECTED"), feed("disconnected", "DISCONNECTED"), feed("disconnected", "DISCONNECTED")], [1, 2, 3]);
  for (const bad of ["timeout", "http_500", "http_401", "http_403", "network_error", "empty_body", "state_CONNECTING", "state_HIBERNATED", "state_UNKNOWN"]) {
    feed("disconnected", "DISCONNECTED");
    assertEquals(feed("inconclusive", bad), 0, bad);
  }
});

Deno.test("connected=false com instance.status hibernated/connecting/desconhecido não conta para a pausa", async () => {
  const kindFor = async (instance: unknown) => {
    let calls = 0;
    const fetchImpl = (() => { calls++; return Promise.resolve(Response.json({ status: { connected: false }, instance })); }) as typeof fetch;
    const { result, instanceState } = await probeWithInstanceState("https://u", "t", { fetchImpl });
    assertEquals(calls, 1, "uma única consulta");
    const obs = observationFromProbe({ id: "c", organization_id: ORG }, result, new Date(T0), instanceState);
    return [result.kind, obs.kind];
  };
  // o alerta continua enxergando queda; só a pausa é mais estrita
  assertEquals(await kindFor({ status: "hibernated" }), ["disconnected", "inconclusive"]);
  assertEquals(await kindFor({ status: "connected" }), ["disconnected", "inconclusive"]);
  assertEquals(await kindFor({ status: "qualquer" }), ["disconnected", "inconclusive"]);
  assertEquals(await kindFor({ status: "connecting" }), ["inconclusive", "inconclusive"]);
  assertEquals(await kindFor({ status: "disconnected" }), ["disconnected", "disconnected"]);
  assertEquals(await kindFor(undefined), ["disconnected", "disconnected"]);
  assertEquals(classifyStatus(true, 200, { instance: { status: "hibernated" } }).kind, "inconclusive");
});

Deno.test("1, 2 ou 3 confirmações não criam intenção; a 4ª cria", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 3);
  assertEquals(w.store.intents.length, 0);
  await w.down("c81", 1);
  assertEquals(w.store.intents.map((i) => i.status), ["pending"]);
});

Deno.test("pausa: campanhas primeiro, conjuntos pelo campaign_id, nada além do código exato", async () => {
  const w = world([
    camp(1, "CHIP81-a"), camp(2, "CHIP81 — Cópia", { account: ACC[1] }), camp(3, "CHIP8-x"), camp(4, "CHIP810-x"),
    camp(5, "CBO sem chip"), camp(6, "CHIP81 e CHIP12"), camp(7, "CHIP81-pausada", { status: "PAUSED" }),
  ]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  const r = await w.run();
  assertEquals(w.meta.writes, ["900001", "900002", "700001", "700002"]);
  assertEquals(r.writes, 4);
  for (const id of ["900003", "900004", "900005", "900006", "700007"]) assertEquals(w.status(id), "ACTIVE", id);
  assertEquals(w.store.intents[0].status, "enforcing");
  assertEquals(w.store.actions.every((a) => a.result === "paused" && a.status_before === "ACTIVE" && a.status_confirmed === "PAUSED"), true);
  assertEquals(w.store.notifications.filter((n) => n.kind === "paused").length, 1);
  assertEquals(w.store.notifications.filter((n) => n.kind === "ambiguous_mapping").length, 1);
});

Deno.test("já pausados não são tocados nem registrados como nossos", async () => {
  const c = camp(1, "CHIP81-a");
  c.adsets.push({ id: "700099", name: "antigo", status: "PAUSED" });
  const w = world([c]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  assert(!w.meta.writes.includes("700099"));
  assert(!w.store.actions.some((a) => a.object_id === "700099"));
});

Deno.test("chip segue caído: sem escritas repetidas", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  const writes = w.meta.writes.length;
  for (let i = 0; i < 3; i++) { await w.beat([["c81", "disconnected"]], null, 2 * MIN); w.tick(4 * MIN); await w.beat([["c81", "disconnected"]]); await w.run(); }
  assertEquals(w.meta.writes.length, writes);
});

Deno.test("reativação é pausada de novo e notificada; disputa repetida vira alerta crítico e para", async () => {
  const w = world([camp(1, "CHIP81-a", { adsets: [] })]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  const cycle = async () => { w.meta.find("900001")!.status = "ACTIVE"; w.tick(6 * MIN); await w.beat([["c81", "disconnected"]]); await w.run(); };
  await cycle();
  assertEquals(w.status("900001"), "PAUSED");
  assertEquals(w.store.actions.at(-1)!.kind, "repause");
  assert(w.store.notifications.some((n) => n.kind === "reactivation"));
  await cycle(); await cycle(); await cycle();
  assertEquals(w.meta.writes.length, 4, "1 pausa + 3 re-pausas; a 4ª reativação não é disputada");
  assertEquals(w.status("900001"), "ACTIVE");
  assert(w.store.notifications.some((n) => n.kind === "conflict"));
  await cycle();
  assertEquals(w.meta.writes.length, 4);
});

Deno.test("conjunto reativado sob campanha pausada também é pausado de novo", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  w.meta.find("700001")!.status = "ACTIVE";
  w.tick(6 * MIN); await w.beat([["c81", "disconnected"]]); await w.run();
  assertEquals(w.status("700001"), "PAUSED");
});

Deno.test("reconexão cancela pendente; após pausar só avisa e nunca reativa", async () => {
  const a = world([camp(1, "CHIP81-a")]);
  a.chip("c81", "81");
  await a.down("c81", 4);
  await a.beat([["c81", "connected"]]);
  await a.run();
  assertEquals([a.store.intents[0].status, a.meta.writes.length], ["cancelled", 0]);

  const b = world([camp(1, "CHIP81-a")]);
  b.chip("c81", "81");
  await b.down("c81", 4);
  await b.run();
  await b.beat([["c81", "connected"]]);
  await b.run(); await b.run();
  assertEquals(b.status("900001"), "PAUSED");
  assertEquals(b.meta.writes.length, 2);
  assertEquals(b.store.notifications.filter((n) => n.kind === "reconnected").length, 1);
});

Deno.test("revalidação: reconexão registrada entre a intenção e a execução, ou evidência velha, impede escrita", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  w.tick(6 * MIN); // heartbeat parado
  await w.run();
  assertEquals(w.meta.writes.length, 0);
  await w.beat([["c81", "inconclusive", "timeout"]]);
  await w.run();
  assertEquals(w.meta.writes.length, 0);
});

Deno.test("reconexão no meio da execução interrompe as escritas seguintes", async () => {
  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP81-b")]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  const real = w.meta.client(true);
  await runExecutor({
    store: w.store, config: w.config, now: () => new Date(w.now()), runId: "r", log: () => {},
    createClient: () => ({ ...real, pause: async (id) => { await real.pause(id); await w.beat([["c81", "connected"]], null, 1000); } }),
  });
  assertEquals(w.meta.writes, ["900001"]);
  await w.run();
  assertEquals(w.meta.writes, ["900001"]);
  assert(w.store.notifications.some((n) => n.kind === "reconnected"));
});

Deno.test("disjuntor: 4 chips distintos em 10 min suspendem; repetição do mesmo chip não conta", async () => {
  const one = world([camp(1, "CHIP81-a")]);
  one.chip("c81", "81");
  await one.down("c81", 12);
  assertEquals(one.store.settings.get(ORG)!.breaker_tripped_at, null);

  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP82-a")]);
  for (const n of ["81", "82", "83", "84"]) w.chip(`c${n}`, n, 2);
  for (let i = 0; i < 4; i++) await w.beat(["81", "82", "83", "84"].map((n) => [`c${n}`, "disconnected"]));
  await w.run();
  assert(w.store.settings.get(ORG)!.breaker_tripped_at);
  assertEquals(w.meta.writes.length, 0);
  assertEquals(w.store.intents.map((i) => i.status), ["held", "held", "held", "held"]);
  assertEquals(w.store.notifications.filter((n) => n.kind === "circuit_breaker").length, 1);

  // rearmar não libera o acumulado
  await w.store.patchSettings(ORG, { breaker_tripped_at: null });
  w.tick(15 * MIN);
  await w.beat([["c81", "disconnected"]]);
  await w.run();
  assertEquals(w.meta.writes.length, 0);
  // aprovação individual + revalidação libera só aquela
  const held = w.store.intents.find((i) => i.connection_id === "c81")!;
  Object.assign(held, { status: "pending", approved_at: new Date(w.now()).toISOString(), next_attempt_at: new Date(w.now()).toISOString() });
  for (let i = 0; i < 4; i++) await w.beat([["c81", "disconnected"]]);
  await w.run();
  assertEquals(w.meta.writes, ["900001", "700001"]);
});

Deno.test("disjuntor conta também as quedas vistas na varredura principal", async () => {
  const w = world([]);
  const newly = ["a", "b", "c", "d"].map((connection_id) => ({ organization_id: ORG, connection_id }));
  await w.beat([], { ok: 10, failed: 0, newlyDisconnected: newly });
  assert(w.store.settings.get(ORG)!.breaker_tripped_at);
});

Deno.test("UazAPI instável na varredura: suspende temporariamente", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 3);
  await w.beat([["c81", "disconnected"]], { ok: 2, failed: 20, newlyDisconnected: [] });
  await w.run();
  assertEquals(w.meta.writes.length, 0);
  assertEquals(w.store.intents[0].status, "pending");
});

Deno.test("passivo (queda anterior à ativação) fica retido, sem pausa em lote", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81", 600);
  await w.down("c81", 8);
  await w.run();
  assertEquals(w.store.intents.map((i) => [i.status, i.status_reason]), [["held", "backlog"]]);
  assertEquals(w.meta.writes.length, 0);
});

Deno.test("sem código confirmado: bloqueado e avisado", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", null);
  await w.down("c81", 6);
  await w.run();
  assertEquals(w.store.intents.map((i) => i.status), ["blocked"]);
  assertEquals(w.meta.writes.length, 0);
});

Deno.test("DRY_RUN: lista o que pausaria e não envia escrita nem aviso", async () => {
  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP81-b", { account: ACC[1] })], { META_CHIP_GUARD_DRY_RUN: "true" });
  w.chip("c81", "81");
  await w.down("c81", 4);
  const r = await w.run();
  assertEquals(r.plan.map((a) => a.object_id).sort(), ["700001", "700002", "900001", "900002"]);
  w.tick(6 * MIN); await w.beat([["c81", "disconnected"]]); await w.run();
  assertEquals([w.meta.writes.length, w.store.actions.length, w.store.notifications.length], [0, 4, 0]);
  // desligar a simulação não executa as intenções simuladas, nem cria pausa real para o chip já caído
  w.config.dryRun = false;
  w.tick(6 * MIN); await w.run();
  await w.down("c81", 6); await w.run();
  assertEquals(w.meta.writes.length, 0);
  assertEquals(w.store.intents.filter((i) => !i.dry_run).map((i) => [i.status, i.status_reason]), [["held", "backlog"]]);
});

Deno.test("desligado: nada é registrado nem executado", async () => {
  const w = world([camp(1, "CHIP81-a")], { META_CHIP_GUARD_ENABLED: "false" });
  w.chip("c81", "81");
  await w.down("c81", 8);
  await w.run();
  assertEquals([w.store.streaks.size, w.store.intents.length, w.meta.writes.length, w.meta.reads], [0, 0, 0, 0]);
});

Deno.test("falha parcial não é sucesso; retry com backoff completa depois; falha nos conjuntos não impede a campanha", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  w.meta.failPause.set("700001", [new MetaError("transient", "timeout")]);
  await w.down("c81", 4);
  await w.run();
  assertEquals(w.status("900001"), "PAUSED");
  assertEquals(w.store.actions.find((a) => a.object_id === "700001")!.result, "retry");
  assertEquals(w.store.intents[0].status, "pending");
  assert(!w.store.notifications.some((n) => n.kind === "paused"));
  w.tick(90_000); await w.beat([["c81", "disconnected"]]); await w.run();
  assertEquals([w.status("700001"), w.store.intents[0].status], ["PAUSED", "enforcing"]);

  const x = world([camp(1, "CHIP81-a")]);
  x.chip("c81", "81");
  x.meta.failAdSets = new MetaError("transient", "500");
  await x.down("c81", 4);
  await x.run();
  assertEquals([x.status("900001"), x.status("700001"), x.store.intents[0].status], ["PAUSED", "ACTIVE", "pending"]);
  x.meta.failAdSets = null;
  x.tick(90_000); await x.beat([["c81", "disconnected"]]); await x.run();
  assertEquals(x.status("700001"), "PAUSED");
});

Deno.test("retry é limitado", async () => {
  const w = world([camp(1, "CHIP81-a", { adsets: [] })]);
  w.chip("c81", "81");
  w.meta.failPause.set("900001", Array.from({ length: 20 }, () => new MetaError("transient", "500")));
  await w.down("c81", 4);
  for (let i = 0; i < 12; i++) { await w.run(); w.tick(17 * MIN); for (let k = 0; k < 4; k++) await w.beat([["c81", "disconnected"]]); }
  assertEquals(w.store.actions[0].result, "failed");
  assertEquals(w.store.actions[0].attempts, w.config.maxAttempts);
});

Deno.test("limite de requisições respeita o prazo informado pela Meta", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  w.meta.failPause.set("900001", [new MetaError("rate_limit", "80004", 20 * MIN)]);
  await w.down("c81", 4);
  await w.run();
  assert(Date.parse(w.store.intents[0].next_attempt_at!) >= w.now() + 20 * MIN);
});

Deno.test("token inválido: avisa, nada é marcado como pausado e o registro do heartbeat segue", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  w.meta.failAll = new MetaError("token", "190");
  await w.down("c81", 4);
  await w.run();
  assert(w.store.notifications.some((n) => n.kind === "token_invalid"));
  assertEquals(w.store.actions.length, 0);
  await w.beat([["c81", "disconnected"]]);
  assertEquals(w.store.streaks.get("c81")!.streak, 5);
});

Deno.test("execuções concorrentes não duplicam pausa nem registro", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  await Promise.all([w.run(), w.run(), w.run()]);
  assertEquals(w.meta.writes, ["900001", "700001"]);
  assertEquals(w.store.actions.length, 2);
});

Deno.test("alerta existente continua com 2 confirmações (regra não mudou)", async () => {
  const sent: string[] = [];
  let ep: any = {
    id: "e", organization_id: ORG, connection_id: "c", state: "pending", source: "webhook", suspected_at: new Date(T0).toISOString(),
    next_check_at: new Date(T0).toISOString(), confirm_count: 0, last_valid_disconnect_at: null, inconclusive_streak: 0, check_count: 0,
    alert_status: null, alert_attempts: 0, version: 0,
  };
  let now = T0;
  const deps: any = {
    store: {
      listDue: async () => [ep], claim: async () => ep, get: async () => ep,
      update: async (_e: any, p: any) => (ep = { ...ep, ...p, version: ep.version + 1 }),
    },
    now: () => new Date(now), log: () => {},
    loadConnection: async () => ({ id: "c", name: "chip81", organization_id: ORG, archived_at: null, status: "disconnected", last_real_whatsapp_state: "DISCONNECTED" }),
    probe: async () => ({ kind: "disconnected", state: "DISCONNECTED" }),
    getRecipient: async () => ({ phone: "55", enabled: true }),
    sendAlert: async () => { sent.push("alert"); return { outcome: "sent" }; },
  };
  await processDueEpisodes(deps); now += 61_000; await processDueEpisodes(deps);
  assertEquals(sent.length, 1);
});

Deno.test("cliente Meta: paginação, token só no cabeçalho, host validado e simulação sem POST", async () => {
  const seen: { url: string; method: string; auth: string }[] = [];
  const page = (url: string) =>
    url.includes("after=2")
      ? { data: [{ id: "900002", name: "b", status: "ACTIVE" }] }
      : { data: [{ id: "900001", name: "a", status: "ACTIVE" }], paging: { next: "https://graph.facebook.com/v27.0/act_1486618722098425/campaigns?after=2&access_token=SEGREDO" } };
  const fetchImpl = ((url: string, init: any) => {
    seen.push({ url: String(url), method: init?.method ?? "GET", auth: init.headers.Authorization });
    return Promise.resolve(Response.json(page(String(url))));
  }) as typeof fetch;
  const dry = createMetaClient({ token: "SEGREDO", version: "v27.0", allowWrites: false, fetchImpl });
  assertEquals((await dry.listCampaigns("1486618722098425")).map((c) => c.id), ["900001", "900002"]);
  assert(seen.every((s) => !s.url.includes("SEGREDO") && s.auth === "Bearer SEGREDO" && s.method === "GET"));
  const before = seen.length;
  const err = await assertRejects(() => dry.pause("900001"), MetaError);
  assertEquals([seen.length, (err as MetaError).code], [before, "writes_disabled_dry_run"]);

  const evil = createMetaClient({ token: "t", version: "v27.0", allowWrites: false, fetchImpl: (() => Promise.resolve(Response.json({ data: [], paging: { next: "https://evil.example/x" } }))) as typeof fetch });
  await assertRejects(() => evil.listCampaigns("1486618722098425"), MetaError, "unexpected_paging_host");
});

Deno.test("cliente Meta: classifica erros e filtra conjuntos de outra campanha", async () => {
  const reply = (status: number, body: unknown) => createMetaClient({ token: "t", version: "v27.0", allowWrites: true, fetchImpl: (() => Promise.resolve(Response.json(body, { status }))) as typeof fetch });
  for (const [code, kind] of [[190, "token"], [200, "permission"], [80004, "rate_limit"], [613, "rate_limit"], [2, "transient"]] as const) {
    const e = await assertRejects(() => reply(400, { error: { code } }).pause("900001"), MetaError);
    assertEquals((e as MetaError).kind, kind);
  }
  const sets = await reply(200, { data: [{ id: "1", campaign_id: "900001", status: "ACTIVE" }, { id: "2", campaign_id: "999999", status: "ACTIVE" }] }).listAdSets("900001");
  assertEquals(sets.map((s) => s.id), ["1"]);
});

Deno.test("tentativas esgotadas em um item: nunca anuncia pausa confirmada", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  w.meta.failPause.set("700001", Array.from({ length: 20 }, () => new MetaError("permission", "200")));
  await w.down("c81", 4);
  for (let i = 0; i < 8; i++) { await w.run(); w.tick(17 * MIN); for (let k = 0; k < 4; k++) await w.beat([["c81", "disconnected"]]); }
  assertEquals(w.status("900001"), "PAUSED");
  assertEquals(w.store.actions.find((a) => a.object_id === "700001")!.result, "failed");
  assert(!w.store.notifications.some((n) => n.kind === "paused"));
  assert(w.store.notifications.some((n) => n.message.includes("Pausa incompleta")));
  assertEquals(w.store.intents[0].status_reason, "partial_failure");
});

Deno.test("observação atrasada não sobrescreve a mais nova; o instance.status fica gravado", () => {
  const conn = { id: "c", organization_id: ORG };
  const up = nextStreak(null, observationFromProbe(conn, { kind: "connected", state: "CONNECTED" }, new Date(T0 + MIN)), "ep");
  const late = observationFromProbe(conn, { kind: "disconnected", state: "DISCONNECTED" }, new Date(T0), "disconnected");
  assertEquals(nextStreak(up, late, "ep"), up);
  assertEquals(nextStreak(null, late, "ep").last_result, "disconnected:DISCONNECTED/instance=DISCONNECTED");
});

Deno.test("reconexão durante a leitura que antecede o POST, ou já vista no cadastro, impede a escrita", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.chip("c81", "81");
  await w.down("c81", 4);
  const real = w.meta.client(true);
  await runExecutor({
    store: w.store, config: w.config, now: () => new Date(w.now()), runId: "r", log: () => {},
    createClient: () => ({ ...real, getObjects: async (ids) => { const r = await real.getObjects(ids); await w.beat([["c81", "connected"]], null, 1000); return r; } }),
  });
  assertEquals(w.meta.writes, []);

  const x = world([camp(1, "CHIP81-a")]);
  x.chip("c81", "81");
  await x.down("c81", 4);
  x.store.instances[0].last_real_whatsapp_state = "CONNECTED";
  await x.run();
  assertEquals(x.meta.writes, []);
});

Deno.test("queda antiga que só agora completa as 4 confirmações (função religada) fica retida", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.store.settings.get(ORG)!.activated_at = new Date(T0 - 48 * 60 * MIN).toISOString();
  w.chip("c81", "81", 24 * 60);
  await w.down("c81", 6);
  await w.run();
  assertEquals(w.store.intents.map((i) => i.status), ["held"]);
  assertEquals(w.meta.writes.length, 0);
});
