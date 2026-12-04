/**
 * Envia a fila de avisos pelo mesmo canal dos alertas (uazapi-send, por uma instância conectada da organização).
 * Resultado desconhecido nunca é reenviado. Não altera os alertas de desconexão existentes.
 */
export async function flushNotifications(
  db: any,
  env: { url: string; serviceKey: string },
  log: (event: string, fields: Record<string, unknown>) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const { data: rows, error } = await db.from("meta_guard_notifications").select("id,organization_id,message,attempts")
    .eq("status", "pending").order("created_at", { ascending: true }).limit(10);
  if (error) throw new Error(`meta_guard_notify:list:${error.code}`);
  let sent = 0;
  for (const n of rows ?? []) {
    const { data: claimed } = await db.from("meta_guard_notifications")
      .update({ status: "sending", attempts: n.attempts + 1 }).eq("id", n.id).eq("status", "pending")
      .eq("attempts", n.attempts).select("id");
    if (!claimed?.length) continue;
    const done = (status: string) => db.from("meta_guard_notifications").update({ status }).eq("id", n.id);

    const { data: org } = await db.from("organizations").select("admin_status_notify_phone,admin_status_alerts_enabled")
      .eq("id", n.organization_id).maybeSingle();
    if (!org?.admin_status_notify_phone || org.admin_status_alerts_enabled === false) { await done("skipped"); continue; }
    const { data: sender } = await db.from("evolution_instances").select("id").eq("organization_id", n.organization_id)
      .eq("status", "connected").eq("last_real_whatsapp_state", "CONNECTED").is("archived_at", null).limit(1).maybeSingle();
    if (!sender) { await done(n.attempts + 1 >= 5 ? "failed" : "pending"); continue; }
    try {
      const res = await fetchImpl(`${env.url}/functions/v1/uazapi-send`, {
        method: "POST",
        signal: AbortSignal.timeout(25_000),
        headers: { Authorization: `Bearer ${env.serviceKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          organization_id: n.organization_id, instance_id: sender.id, type: "text",
          to: org.admin_status_notify_phone, payload: { text: n.message, skip_warmup: true },
        }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success === true) { await done("sent"); sent++; }
      else await done(res.status >= 500 ? "unknown" : n.attempts + 1 >= 3 ? "failed" : "pending");
    } catch {
      await done("unknown");
    }
    log("notification_processed", { id: n.id });
  }
  return sent;
}
