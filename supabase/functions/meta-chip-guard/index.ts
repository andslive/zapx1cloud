/**
 * Executor da pausa automática por chip desconectado. Não monitora conexão e não consulta a UazAPI:
 * consome o que o heartbeat registrou. Somente service_role. Desligado por padrão.
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { loadGuardConfig } from "../_shared/meta-chip-guard/config.ts";
import { runExecutor } from "../_shared/meta-chip-guard/executor.ts";
import { createMetaClient } from "../_shared/meta-chip-guard/meta-client.ts";
import { flushNotifications } from "../_shared/meta-chip-guard/notify.ts";
import { createSupabaseGuardStore } from "../_shared/meta-chip-guard/store.ts";

const log = (event: string, fields: Record<string, unknown>) =>
  console.log(`[META_CHIP_GUARD] ${JSON.stringify({ event, ...fields })}`);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  // verify_jwt aceitaria também a chave anônima: aqui só o service_role
  if (!serviceKey || req.headers.get("Authorization") !== `Bearer ${serviceKey}`) return json({ error: "forbidden" }, 403);

  const config = loadGuardConfig((name) => Deno.env.get(name));
  if (config.misconfigured) log("misconfigured", { reason: "dry_run_not_declared" });
  if (!config.enabled) return json({ ok: true, enabled: false });

  try {
    const db = createClient(url, serviceKey);
    const summary = await runExecutor({
      store: createSupabaseGuardStore(db),
      config,
      now: () => new Date(),
      runId: crypto.randomUUID(),
      createClient: (token, allowWrites, beforeRequest) =>
        createMetaClient({ token, version: config.graphVersion, allowWrites, beforeRequest }),
      log,
    });
    const notified = await flushNotifications(db, { url, serviceKey }, log);
    return json({
      ok: true, enabled: true, dry_run: config.dryRun,
      processed: summary.processed, writes: summary.writes, planned: summary.plan.length, skipped: summary.skipped, notified,
    });
  } catch (e) {
    log("operational_error", { error: (e as Error)?.message });
    return json({ ok: false, error: "meta_chip_guard_failed" }, 500);
  }
});
