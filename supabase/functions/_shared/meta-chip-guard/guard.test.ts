import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { processDueEpisodes } from "../connection-alerts/episode.ts";
import { type GuardConfig, loadGuardConfig } from "./config.ts";
import { runExecutor } from "./executor.ts";
import { type FakeCampaign, FakeMeta, MemStore } from "./fakes.ts";
import { campaignCodes, resolveMapping, suggestInstanceCode } from "./match.ts";
import { createMetaClient, MetaError } from "./meta-client.ts";
import { recordGuardObservations } from "./record.ts";
import { nextStreak, type Observation, type ObservationKind, observationFromStatus, type Streak } from "./streak.ts";

const ORG = "org-1";
const MIN = 60_000;
const T0 = Date.parse("2026-12-05T12:00:00Z");
const ACC = ["1486618722098425", "1021757793955471"];
/** formato observado em chip realmente caído */
const DOWN = { status: { connected: false, loggedIn: false, resetting: false }, instance: { status: "disconnected", lastDisconnectReason: "401: logged out from another device" } };
const UP = { status: { connected: true, loggedIn: true, resetting: false }, instance: { status: "connected" } };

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
  store.clock = () => now;
  let seq = 0;
  store.settings.set(ORG, { organization_id: ORG, activated_at: new Date(T0 - MIN).toISOString(), writes_enabled: true, real_activated_at: new Date(T0 - MIN).toISOString(), last_heartbeat_at: null });
  for (const a of ACC) { store.accounts.push({ organization_id: ORG, ad_account_id: a, name: a, blocked_until: null }); store.tokens.set(a, "token"); }
  const log = () => {};
  const instance = (id: string) => store.instances.find((i) => i.id === id)!;
  const beat = async (probes: [string, ObservationKind][], advance = 61_000) => {
    now += advance;
    const observations: Observation[] = probes.map(([c, kind]) => {
      // o heartbeat real também grava o estado no cadastro
      if (kind !== "inconclusive") instance(c).last_real_whatsapp_state = kind === "connected" ? "CONNECTED" : "DISCONNECTED";
      return { organization_id: ORG, connection_id: c, kind, detail: kind, at: new Date(now) };
    });
    await recordGuardObservations({ store, config, now: () => new Date(now), log, newId: () => `down-${++seq}` }, observations);
  };
  /** registra o chip; por padrão o guard já o viu conectado (queda "nova") */
  const chip = async (id: string, code: string | null, seenConnected = true) => {
    store.instances.push({ organization_id: ORG, id, name: `chip${code}`, phone_number: `55${id}`, archived_at: null, last_real_whatsapp_state: "CONNECTED" });
    if (code) store.codes.push({ organization_id: ORG, connection_id: id, ad_code: code, status: "confirmed" });
    if (seenConnected) await beat([[id, "connected"]], 1000);
  };
  const down = async (id: string, times: number) => { for (let i = 0; i < times; i++) await beat([[id, "disconnected"]]); };
  const run = () => runExecutor({ store, config, now: () => new Date(now), runId: "run", createClient: (_t, w, before) => meta.client(w, before), log });
  /** passa o tempo com o chip ainda caído e roda o executor */
  const cycle = async (id: string, ms = MIN) => { await beat([[id, "disconnected"]], ms); const r = await run(); return r; };
  const status = (id: string) => meta.find(id)!.status;
  const observe = async (c: string, detail: string) => {
    now += 61_000;
    await recordGuardObservations({ store, config, now: () => new Date(now), log, newId: () => `down-${++seq}` },
      [{ organization_id: ORG, connection_id: c, kind: "inconclusive", detail, at: new Date(now) }]);
  };
  return { store, meta, config, chip, beat, down, run, cycle, status, tick: (ms: number) => { now += ms; }, observe, now: () => now };
}

Deno.test("config: desligado e em simulação por padrão; nunca menos de 4 confirmações", () => {
  const c = loadGuardConfig(() => undefined);
  assertEquals([c.enabled, c.dryRun, c.confirmations], [false, true, 4]);
  assertEquals(loadGuardConfig((k) => ({ META_CHIP_GUARD_CONFIRMATIONS: "1", META_CHIP_GUARD_DRY_RUN: "False" })[k]).confirmations, 4);
  assertEquals(loadGuardConfig((k) => ({ META_CHIP_GUARD_DRY_RUN: "False" })[k]).dryRun, true);
});

Deno.test("config: simulação e modo real só com DRY_RUN declarado; ausente ou inválido deixa parado", () => {
  const load = (dry?: string) => {
    const c = loadGuardConfig((k) => ({ META_CHIP_GUARD_ENABLED: "true", META_CHIP_GUARD_DRY_RUN: dry })[k]);
    return [c.enabled, c.dryRun, c.misconfigured];
  };
  assertEquals(load("true"), [true, true, false]);
  assertEquals(load("false"), [true, false, false]);
  for (const bad of [undefined, "", "TRUE", "False", "0", "sim"]) assertEquals(load(bad), [false, true, true], String(bad));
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

Deno.test("resposta da UazAPI: só a queda completa e coerente conta", () => {
  const kind = (body: any, ok = true, http = 200) => observationFromStatus({ id: "c", organization_id: ORG }, ok, http, body, new Date(T0)).kind;
  assertEquals(kind(DOWN), "disconnected");
  assertEquals(kind(UP), "connected");
  const st = (s: object, i: string | undefined = "disconnected") => ({ status: { connected: false, loggedIn: false, resetting: false, ...s }, instance: i ? { status: i } : {} });
  for (const body of [
    st({ loggedIn: true }), st({ loggedIn: undefined }), st({ resetting: true }), st({}, "connecting"), st({}, "hibernated"),
    st({}, "connected"), st({}, "qualquer"), st({}, ""), { instance: { status: "disconnected" } }, { state: "close" }, {},
  ]) assertEquals(kind(body), "inconclusive", JSON.stringify(body));
  for (const http of [401, 403, 500, 502]) assertEquals(kind(DOWN, false, http), "inconclusive");
  const obs = observationFromStatus({ id: "c", organization_id: ORG }, true, 200, DOWN, new Date(T0));
  assert(obs.detail.includes("instance=DISCONNECTED") && obs.detail.includes("401: logged out"));
});

Deno.test("anti-oscilação antes da confirmação; depois dela a queda fica travada até CONNECTED", () => {
  let s: Streak | null = null;
  let at = T0;
  const feed = (kind: ObservationKind, advance = 61_000) => {
    at += advance;
    s = nextStreak(s, { organization_id: ORG, connection_id: "c", kind, detail: kind, at: new Date(at) }, 4, () => "d1");
    return s;
  };
  feed("connected");
  for (let i = 0; i < 3; i++) feed("disconnected");
  assertEquals([s!.streak, s!.confirmed_at], [3, null]);
  assertEquals([feed("inconclusive").streak, s!.down_id], [0, null]);
  for (let i = 0; i < 3; i++) feed("disconnected");
  assertEquals(feed("disconnected", 10_000).streak, 3, "consulta repetida não conta");
  assert(feed("disconnected").confirmed_at);
  assertEquals([feed("inconclusive").streak, !!s!.confirmed_at, s!.down_id], [0, true, "d1"]);
  assertEquals(feed("disconnected", 20 * MIN).stale, true, "lacuna longa exige reconfirmar");
  for (let i = 0; i < 3; i++) feed("disconnected");
  assertEquals(s!.stale, false);
  assertEquals([feed("connected").down_id, s!.confirmed_at], [null, null]);
  const late = { organization_id: ORG, connection_id: "c", kind: "disconnected" as const, detail: "", at: new Date(T0) };
  assertEquals(nextStreak(s, late, 4, () => "x"), s);
});

Deno.test("1, 2 ou 3 confirmações não criam intenção; a 4ª cria já executável, sem espera nem aprovação", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 3);
  assertEquals(w.store.intents.length, 0);
  await w.down("c81", 1);
  assertEquals(w.store.intents.map((i) => [i.status, i.next_attempt_at]), [["pending", new Date(w.now()).toISOString()]]);
  await w.run();
  assertEquals(w.meta.writes, ["900001", "700001"]);
});

Deno.test("pausa: todas as campanhas de todos os chips antes dos conjuntos; só o código exato", async () => {
  const w = world([
    camp(1, "CHIP81-a"), camp(2, "CHIP81 — Cópia", { account: ACC[1] }), camp(3, "CHIP8-x"), camp(4, "CHIP810-x"),
    camp(5, "CBO sem chip"), camp(6, "CHIP81 e CHIP12"), camp(7, "CHIP81-pausada", { status: "PAUSED" }), camp(8, "CHIP90-a"),
  ]);
  await w.chip("c81", "81");
  await w.chip("c90", "90");
  for (let i = 0; i < 4; i++) await w.beat([["c81", "disconnected"], ["c90", "disconnected"]]);
  await w.run();
  assertEquals(w.meta.writes, ["900001", "900002", "900008", "700001", "700002", "700008"]);
  for (const id of ["900003", "900004", "900005", "900006", "700007"]) assertEquals(w.status(id), "ACTIVE", id);
  assert(w.store.actions.every((a) => a.result === "paused" && a.status_before === "ACTIVE" && a.status_confirmed === "PAUSED"));
  assertEquals(w.store.notifications.filter((n) => n.kind === "paused").length, 2);
});

Deno.test("muitos chips ao mesmo tempo: todos pausados; só há alerta", async () => {
  const ids = ["81", "82", "83", "84", "85", "86"];
  const w = world(ids.map((n, i) => camp(i + 1, `CHIP${n}-a`)));
  for (const n of ids) await w.chip(n, n);
  for (let i = 0; i < 4; i++) await w.beat(ids.map((n) => [n, "disconnected"]));
  await w.run();
  assertEquals(w.meta.writes.length, 12);
  assert(w.store.notifications.some((n) => n.kind === "mass_disconnect"));
});

Deno.test("UazAPI sem resposta para a maioria: não conta como queda, avisa e não bloqueia quem está comprovadamente caído", async () => {
  const ids = ["81", "82", "83", "84", "85", "86"];
  const w = world(ids.map((n, i) => camp(i + 1, `CHIP${n}-a`)));
  for (const n of ids) await w.chip(n, n);
  for (let i = 0; i < 4; i++) await w.beat(ids.map((n) => [n, n === "81" ? "disconnected" : "inconclusive"]));
  await w.run();
  assertEquals(w.meta.writes, ["900001", "700001"]);
  assertEquals(w.store.intents.length, 1);
  assert(w.store.notifications.some((n) => n.kind === "uazapi_unhealthy"));
});

Deno.test("já pausados não são tocados nem registrados como nossos", async () => {
  const c = camp(1, "CHIP81-a");
  c.adsets.push({ id: "700099", name: "antigo", status: "PAUSED" });
  const w = world([c]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  assert(!w.meta.writes.includes("700099"));
  assert(!w.store.actions.some((a) => a.object_id === "700099"));
});

Deno.test("campanha pausada por terceiros antes da proteção: conjuntos dela ficam como estão", async () => {
  const w = world([camp(1, "CHIP81-a", { status: "PAUSED" })]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  assertEquals(w.meta.writes, []);
});

Deno.test("chip segue caído: sem escritas repetidas; inconclusivo depois de confirmado não desliga a proteção", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  for (let i = 0; i < 3; i++) await w.cycle("c81");
  assertEquals(w.meta.writes.length, 2);
  w.meta.find("900001")!.status = "ACTIVE";
  await w.beat([["c81", "inconclusive"]]);
  await w.run();
  assertEquals(w.status("900001"), "PAUSED");
});

Deno.test("re-pausa não tem limite; depois de 3 em 60 min alerta crítico e continua", async () => {
  const w = world([camp(1, "CHIP81-a", { adsets: [] })]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  for (let i = 0; i < 8; i++) {
    w.meta.find("900001")!.status = "ACTIVE";
    await w.cycle("c81");
    assertEquals(w.status("900001"), "PAUSED", `reativação ${i + 1}`);
  }
  assertEquals(w.meta.writes.length, 9);
  assert(w.store.notifications.some((n) => n.kind === "reactivation"));
  assert(w.store.notifications.some((n) => n.kind === "conflict"));
});

Deno.test("conjunto reativado sob campanha pausada também é pausado de novo", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  w.meta.find("700001")!.status = "ACTIVE";
  await w.cycle("c81");
  assertEquals(w.status("700001"), "PAUSED");
});

Deno.test("falha da Meta nunca é abandonada: alerta crítico, backoff até 5 min e conclui quando voltar", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  w.meta.failPause.set("900001", Array.from({ length: 25 }, () => new MetaError("permission", "200")));
  await w.down("c81", 4);
  await w.run();
  assertEquals([w.status("900001"), w.status("700001")], ["ACTIVE", "PAUSED"]);
  assertEquals(w.store.intents[0].status_reason, "unprotected");
  assert(w.store.notifications.some((n) => n.kind === "unprotected" && n.message.includes("possivelmente gastando")));
  assert(!w.store.notifications.some((n) => n.kind === "paused"));
  for (let i = 0; i < 25; i++) await w.cycle("c81", 5 * MIN);
  assert(w.store.actions[0].attempts >= 25);
  assertEquals(w.status("900001"), "PAUSED");
  assert(w.store.notifications.some((n) => n.kind === "paused"));
});

Deno.test("limite de requisições: não chama a conta antes do prazo da Meta, depois pausa", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  w.store.accounts.splice(1); // o limite é por conta: a outra continua sendo consultada
  await w.chip("c81", "81");
  w.meta.failPause.set("900001", [new MetaError("rate_limit", "80004", 8 * MIN)]);
  await w.down("c81", 4);
  await w.run();
  const reads = w.meta.reads;
  await w.cycle("c81", 3 * MIN);
  assertEquals([w.meta.reads - reads, w.status("900001")], [0, "ACTIVE"]);
  await w.cycle("c81", 6 * MIN);
  await w.cycle("c81");
  assertEquals(w.status("900001"), "PAUSED");
});

Deno.test("falha ao listar conjuntos não impede a campanha e é refeita", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  w.meta.failAdSets = new MetaError("transient", "500");
  await w.down("c81", 4);
  await w.run();
  assertEquals([w.status("900001"), w.status("700001"), w.store.intents[0].status], ["PAUSED", "ACTIVE", "pending"]);
  w.meta.failAdSets = null;
  await w.cycle("c81");
  assertEquals(w.status("700001"), "PAUSED");
});

Deno.test("token inválido: avisa, nada é marcado como pausado e a contagem segue", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  w.meta.failAll = new MetaError("token", "190");
  await w.down("c81", 4);
  await w.run();
  assert(w.store.notifications.some((n) => n.kind === "token_invalid"));
  assertEquals(w.store.actions.length, 0);
  await w.beat([["c81", "disconnected"]]);
  assertEquals(w.store.streaks.get("c81")!.streak, 5);
});

Deno.test("orçamento de tempo esgotado: continua na execução seguinte, sem teto de escritas", async () => {
  const w = world(Array.from({ length: 9 }, (_, i) => camp(i + 1, `CHIP81-${i}`, { adsets: [] })));
  await w.chip("c81", "81");
  await w.down("c81", 4);
  w.config.runBudgetMs = 0;
  await w.run();
  assertEquals(w.meta.writes.length, 0);
  w.config.runBudgetMs = 60_000;
  await w.cycle("c81");
  assertEquals(w.meta.writes.length, 9);
});

Deno.test("reconexão cancela pendente; após pausar lista campanhas e conjuntos e nunca reativa", async () => {
  const a = world([camp(1, "CHIP81-a")]);
  await a.chip("c81", "81");
  await a.down("c81", 4);
  await a.beat([["c81", "connected"]]);
  await a.run();
  assertEquals(a.meta.writes.length, 0);

  const b = world([camp(1, "CHIP81-a")]);
  await b.chip("c81", "81");
  await b.down("c81", 4);
  await b.run();
  await b.beat([["c81", "connected"]]);
  await b.run(); await b.run();
  b.meta.find("900001")!.status = "ACTIVE"; // religada pelo dono
  await b.beat([["c81", "connected"]]); await b.run();
  assertEquals([b.status("900001"), b.status("700001"), b.meta.writes.length], ["ACTIVE", "PAUSED", 2]);
  const msgs = b.store.notifications.filter((n) => n.kind === "reconnected");
  assertEquals(msgs.length, 1);
  assert(msgs[0].message.includes("900001") && msgs[0].message.includes("700001"));
});

Deno.test("heartbeat parado: sem evidência recente não há escrita", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  w.tick(11 * MIN);
  await w.run();
  assertEquals(w.meta.writes.length, 0);
});

Deno.test("chave de emergência no banco interrompe imediatamente, no meio da execução", async () => {
  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP81-b")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  const real = w.meta.client(true);
  await runExecutor({
    store: w.store, config: w.config, now: () => new Date(w.now()), runId: "r", log: () => {},
    createClient: () => ({ ...real, pause: async (id) => { await real.pause(id); await Promise.resolve(Object.assign(w.store.settings.get(ORG)!, { writes_enabled: false })); } }),
  });
  assertEquals(w.meta.writes, ["900001"]);
});

Deno.test("reconexão no meio da execução interrompe as escritas seguintes", async () => {
  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP81-b")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  const real = w.meta.client(true);
  await runExecutor({
    store: w.store, config: w.config, now: () => new Date(w.now()), runId: "r", log: () => {},
    createClient: () => ({ ...real, pause: async (id) => { await real.pause(id); await w.beat([["c81", "connected"]], 1000); } }),
  });
  assertEquals(w.meta.writes, ["900001"]);
  await w.run();
  assertEquals(w.meta.writes, ["900001"]);
  assert(w.store.notifications.some((n) => n.kind === "reconnected"));
});

Deno.test("reconexão durante a leitura que antecede o POST, ou já vista no cadastro, impede a escrita", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  const real = w.meta.client(true);
  await runExecutor({
    store: w.store, config: w.config, now: () => new Date(w.now()), runId: "r", log: () => {},
    createClient: () => ({ ...real, getObjects: async (ids) => { const r = await real.getObjects(ids); await w.beat([["c81", "connected"]], 1000); return r; } }),
  });
  assertEquals(w.meta.writes, []);

  const x = world([camp(1, "CHIP81-a")]);
  await x.chip("c81", "81");
  await x.down("c81", 4);
  x.store.instances[0].last_real_whatsapp_state = "CONNECTED";
  await x.run();
  assertEquals(x.meta.writes, []);
});

Deno.test("passivo (já caído quando o guard começou a ver) fica retido, sem pausa em lote nem rajada de avisos", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81", false);
  await w.down("c81", 8);
  await w.run();
  assertEquals(w.store.intents.map((i) => [i.status, i.status_reason]), [["held", "backlog"]]);
  assertEquals([w.meta.writes.length, w.store.notifications.length], [0, 0]);
});

Deno.test("sem código confirmado: bloqueado e avisado; confirmar o código libera sozinho", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", null);
  await w.down("c81", 4);
  await w.run();
  assertEquals(w.store.intents.map((i) => i.status), ["blocked"]);
  assert(w.store.notifications.some((n) => n.kind === "ambiguous_mapping"));
  w.store.codes.push({ organization_id: ORG, connection_id: "c81", ad_code: "81", status: "confirmed" });
  await w.cycle("c81");
  assertEquals(w.meta.writes, ["900001", "700001"]);
});

Deno.test("DRY_RUN: lista o que pausaria, sem escrita; ligar o modo real não pausa em lote o que já estava caído", async () => {
  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP81-b", { account: ACC[1] })], { META_CHIP_GUARD_DRY_RUN: "true" });
  await w.chip("c81", "81");
  await w.down("c81", 4);
  const r = await w.run();
  assertEquals(r.plan.map((a) => a.object_id).sort(), ["700001", "700002", "900001", "900002"]);
  await w.cycle("c81", 6 * MIN);
  assertEquals([w.meta.writes.length, w.store.actions.length, w.store.notifications.length], [0, 4, 0]);
  w.config.dryRun = false;
  await w.down("c81", 6); await w.run();
  assertEquals(w.meta.writes.length, 0);
  assertEquals(w.store.intents.filter((i) => !i.dry_run).map((i) => [i.status, i.status_reason]), [["held", "backlog"]]);
  // próxima queda do mesmo chip já é automática
  await w.beat([["c81", "connected"]]);
  await w.down("c81", 4); await w.run();
  assertEquals(w.meta.writes.length, 4);
});

Deno.test("desligado: nada é registrado nem executado", async () => {
  const w = world([camp(1, "CHIP81-a")], { META_CHIP_GUARD_ENABLED: "false" });
  await w.chip("c81", "81");
  await w.down("c81", 8);
  await w.run();
  assertEquals([w.store.streaks.size, w.store.intents.length, w.meta.writes.length, w.meta.reads], [0, 0, 0, 0]);
});

Deno.test("execuções concorrentes não duplicam pausa nem registro", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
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


Deno.test("campanha pausada por terceiros e religada durante a queda: pausada com os conjuntos", async () => {
  const w = world([camp(1, "CHIP81-a", { status: "PAUSED" })]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.run();
  w.meta.find("900001")!.status = "ACTIVE";
  await w.cycle("c81");
  assertEquals([w.status("900001"), w.status("700001")], ["PAUSED", "PAUSED"]);
});

Deno.test("POST sem resposta seguido de reconexão fica como resultado desconhecido, não como abandonado", async () => {
  const w = world([camp(1, "CHIP81-a", { adsets: [] })]);
  await w.chip("c81", "81");
  w.meta.failPause.set("900001", [new MetaError("transient", "timeout")]);
  await w.down("c81", 4);
  await w.run();
  await w.beat([["c81", "connected"]]);
  await w.run();
  assertEquals(w.store.actions[0].result, "unconfirmed");
  assert(w.store.notifications.find((n) => n.kind === "reconnected")!.message.includes("SEM confirmação"));
});

Deno.test("chave desligada na última leitura antes do envio impede o POST", async () => {
  const w = world([camp(1, "CHIP81-a", { adsets: [] })]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  w.meta.onCall = (op) => {
    if (op === "get") w.store.settings.get(ORG)!.writes_enabled = false;
  };
  await w.run();
  assertEquals([w.meta.writes.length, w.store.actions[0].write_sent], [0, false]);
});

// ---------- Fase 2.2: concorrência do heartbeat, posse do executor e regra dos 60 minutos ----------

/** execução do heartbeat com a hora de INÍCIO da consulta escolhida pelo teste */
function record(w: ReturnType<typeof world>, c: string, kind: ObservationKind, at: number) {
  let seq = 100;
  return recordGuardObservations(
    { store: w.store, config: w.config, now: () => new Date(w.now()), log: () => {}, newId: () => `down-x${++seq}` },
    [{ organization_id: ORG, connection_id: c, kind, detail: kind, at: new Date(at) }],
  );
}

/** roda `other` entre a leitura e a gravação da próxima execução */
function interleave(w: ReturnType<typeof world>, other: () => Promise<unknown>) {
  const original = w.store.listStreaks.bind(w.store);
  w.store.listStreaks = async (org) => {
    w.store.listStreaks = original;
    const read = await original(org);
    await other();
    return read;
  };
}

const streakOf = (w: ReturnType<typeof world>, c: string) => w.store.streaks.get(c)!;

Deno.test("heartbeat concorrente: a mesma queda não conta duas vezes e o contador é atômico", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 2);
  w.tick(61_000);
  const at = w.now();
  interleave(w, () => record(w, "c81", "disconnected", at));
  await record(w, "c81", "disconnected", at + 5);
  assertEquals([streakOf(w, "c81").streak, w.store.intents.length], [3, 0]);
});

Deno.test("heartbeat concorrente: CONNECTED gravado no meio não é sobrescrito por contagem calculada sobre dado velho", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 3);
  w.tick(61_000);
  const at = w.now();
  interleave(w, () => record(w, "c81", "connected", at));
  await record(w, "c81", "disconnected", at + 5_000); // começou depois: conta como 1ª de uma queda nova
  assertEquals([streakOf(w, "c81").streak, streakOf(w, "c81").confirmed_at, w.store.intents.length], [1, null, 0]);
});

Deno.test("observação antiga que chega depois não altera nada: nem DISCONNECTED nem CONNECTED, e o horário não retrocede", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 3);
  const old = w.now() - 30_000;
  await w.beat([["c81", "connected"]]);
  const after = { ...streakOf(w, "c81") };
  const heartbeat = w.store.settings.get(ORG)!.last_heartbeat_at;
  await record(w, "c81", "disconnected", old);
  assertEquals(streakOf(w, "c81"), after);
  assertEquals(w.store.settings.get(ORG)!.last_heartbeat_at, heartbeat);

  await w.down("c81", 4);
  const confirmed = { ...streakOf(w, "c81") };
  await record(w, "c81", "connected", old);
  assertEquals(streakOf(w, "c81"), confirmed);
});

Deno.test("execução atrasada não recria episódio encerrado; duas confirmações simultâneas criam uma intenção", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 3);
  w.tick(61_000);
  const at = w.now();
  // entre gravar a 4ª e criar a intenção, o chip reconecta
  const open = w.store.openIntent.bind(w.store);
  w.store.openIntent = async (i) => {
    w.store.openIntent = open;
    await record(w, "c81", "connected", at + 1_000);
    return await open(i);
  };
  await record(w, "c81", "disconnected", at);
  assertEquals(w.store.intents.length, 0);

  w.tick(10_000);
  await w.down("c81", 3);
  w.tick(61_000);
  const t = w.now();
  interleave(w, () => record(w, "c81", "disconnected", t));
  await record(w, "c81", "disconnected", t + 1);
  assertEquals(w.store.intents.length, 1);
});

Deno.test("resposta contraditória não é reconexão", () => {
  const kind = (body: any) => observationFromStatus({ id: "c", organization_id: ORG }, true, 200, body, new Date(T0)).kind;
  for (const body of [
    { status: { connected: true, loggedIn: false }, instance: { status: "connected" } },
    { status: { connected: true, loggedIn: true }, instance: { status: "disconnected" } },
  ]) assertEquals(kind(body), "inconclusive", JSON.stringify(body));
});

Deno.test("mais de 60 min sem resposta e depois 4 confirmações: pausa sem aprovação", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  for (let i = 0; i < 90; i++) await w.beat([["c81", "inconclusive"]]);
  await w.run();
  assertEquals([w.store.intents.length, w.meta.writes.length], [0, 0]);
  await w.down("c81", 4);
  await w.run();
  assertEquals(w.meta.writes, ["900001", "700001"]);

  // o mesmo quando nem o heartbeat rodou por 90 min
  const g = world([camp(1, "CHIP81-a")]);
  await g.chip("c81", "81");
  g.tick(90 * MIN);
  await g.down("c81", 4);
  await g.run();
  assertEquals(g.meta.writes, ["900001", "700001"]);
});

Deno.test("passivo: em modo real, o que já estava caído antes da primeira liberação de escrita fica retido", async () => {
  for (const real of [null, new Date(T0 + 30 * MIN).toISOString()]) {
    const w = world([camp(1, "CHIP81-a")]);
    await w.chip("c81", "81");
    w.store.settings.get(ORG)!.real_activated_at = real;
    await w.down("c81", 4);
    await w.run();
    assertEquals([w.store.intents.map((i) => i.status), w.meta.writes.length], [["held"], 0], String(real));
  }
});

Deno.test("posse: execução longa renova antes de cada chamada e nenhuma outra assume", async () => {
  const w = world([camp(1, "CHIP81-a"), camp(2, "CHIP81-b", { account: ACC[1] })]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  w.config.runBudgetMs = 60 * MIN;
  let concurrent = 0, inside = false;
  w.meta.onCall = async () => {
    if (inside) return;
    inside = true;
    w.tick(14_000); // cada chamada demora quase o prazo dela
    await w.beat([["c81", "disconnected"]], 0);
    concurrent += (await w.run()).processed;
    inside = false;
  };
  await w.run();
  assert(w.now() - T0 > 3 * 60_000, "a execução durou muito mais que a posse de 60 s");
  assertEquals(concurrent, 0);
  assertEquals([...w.meta.writes].sort(), ["700001", "700002", "900001", "900002"]);
});

Deno.test("posse perdida: o dono antigo para, não envia POST e não grava mais nada", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  let snapshot = "";
  w.meta.onCall = (op) => {
    if (op !== "get" || snapshot) return;
    const i = w.store.intents[0];
    Object.assign(i, { lease_owner: "outro", fence: i.fence + 1 });
    snapshot = JSON.stringify([w.store.actions, i]);
  };
  const r = await w.run();
  assertEquals(w.meta.writes, []);
  assert(r.skipped.some((s) => s.reason === "lease_lost"));
  assertEquals(JSON.stringify([w.store.actions, w.store.intents[0]]), snapshot);
});

Deno.test("executor interrompido: a posse vence sozinha e outro conclui", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  await w.store.claimIntent(w.store.intents[0], "morto", 60_000, new Date(w.now()));
  await w.run();
  assertEquals(w.meta.writes, []);
  await w.cycle("c81", 61_000);
  assertEquals(w.meta.writes, ["900001", "700001"]);
});

Deno.test("POST processado com resposta perdida: reconcilia lendo o status, sem repetir o POST", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  w.meta.loseResponse.add("900001");
  await w.down("c81", 4);
  await w.run();
  assertEquals([w.status("900001"), w.store.actions[0].result], ["PAUSED", "retry"]);
  assert(!w.store.notifications.some((n) => n.kind === "paused"));
  await w.cycle("c81");
  assertEquals(w.meta.writes.filter((id) => id === "900001").length, 1);
  assertEquals(w.store.actions[0].result, "paused");
});

Deno.test("chave de emergência ligada entre a revalidação e o envio: a autorização atômica barra o POST", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  const authorize = w.store.authorizeWrite.bind(w.store);
  w.store.authorizeWrite = (i, action, ttl, min) => {
    w.store.settings.get(ORG)!.writes_enabled = false;
    return authorize(i, action, ttl, min);
  };
  const r = await w.run();
  assertEquals([w.meta.writes.length, w.store.actions[0].write_sent], [0, false]);
  assert(r.skipped.some((s) => s.reason === "kill_switch"));
});

Deno.test("cliente Meta: o único corpo de escrita possível é status=PAUSED", async () => {
  const bodies: string[] = [];
  let renewed = 0;
  const client = createMetaClient({
    token: "t", version: "v27.0", allowWrites: true, beforeRequest: () => { renewed++; return Promise.resolve(); },
    fetchImpl: (async (_u: unknown, init: RequestInit) => { bodies.push(String(init.body ?? "")); return Response.json({ success: true, data: [] }); }) as typeof fetch,
  });
  await client.pause("900001");
  await client.listCampaigns("1486618722098425");
  assertEquals(bodies.filter(Boolean), ["status=PAUSED"]);
  assertEquals(renewed, 1); // só a leitura: nada roda entre a autorização e o POST
});

Deno.test("autorização lenta ou posse que muda antes do envio: nenhum POST sai", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  await w.down("c81", 4);
  const authorize = w.store.authorizeWrite.bind(w.store);
  let slow = true;
  w.store.authorizeWrite = async (...args) => {
    const r = await authorize(...args);
    if (slow) {
      slow = false;
      w.tick(70_000); // banco lento: a posse vence depois da autorização
      w.store.settings.get(ORG)!.writes_enabled = false; // e a chave é desligada
    }
    return r;
  };
  await w.run();
  assertEquals(w.meta.writes, []);
});

Deno.test("401 num chip antes conectado avisa uma vez por dia e nunca pausa", async () => {
  const w = world([camp(1, "CHIP81-a")]);
  await w.chip("c81", "81");
  for (let i = 0; i < 6; i++) await w.beat([["c81", "inconclusive"]]);
  assertEquals(w.store.notifications.filter((n) => n.kind === "monitoring_unavailable").length, 0);
  for (let i = 0; i < 6; i++) await w.observe("c81", "http_401");
  assertEquals(w.store.notifications.filter((n) => n.kind === "monitoring_unavailable").length, 1);
  assertEquals([w.store.intents.length, w.meta.writes.length], [0, 0]);
});
