/**
 * UazAPI Webhook - OFFICIAL ENTRANCE
 * This is the primary handler for all incoming WhatsApp messages and events.
 * It normalizes payloads from UazAPI and processes them into the CRM.
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { reportSuspectedDisconnect } from "../_shared/connection-alerts/store.ts";
import { observationFromStatus, type ObservationKind } from "../_shared/meta-chip-guard/streak.ts";
import { loadStateOrder, observedNow, type StateWrite, writeOrderedState } from "../_shared/instance-state-order.ts";
import { encodeBase64 } from "https://deno.land/std@0.207.0/encoding/base64.ts";
import { normalizePhoneBR, phoneVariantsBR } from "../_shared/phone.ts";
import {
  persistLidEvidence,
  resolveStoredRemoteJid,
  resolveWebhookSendTarget, recoverPeerJidWhenChatIsOwn } from "../_shared/uazapi-recipient.ts";
import { runChargeBlock } from "../_shared/payment-gateways/charge-block.ts";
import { evaluateReceiptGate } from "../_shared/payment-gateways/receipt-gate.ts";
import { extractClavesRastreo, matchReceiptToPayment } from "../_shared/payment-gateways/receipt-match.ts";
import { reconcileCharge } from "../_shared/payment-gateways/reconcile.ts";
import { startTyping } from "../_shared/presence.ts";
import { waitKeyOf } from "../_shared/funnel-resume.ts";
import { claimLossIsFinal, claimWait, releaseTimeoutWithoutPath } from "../_shared/wait-claim.ts";
import { resolveAIProvider } from "../_shared/ai-credentials.ts";
import { isConversationIsolationEnabled } from "../_shared/conversation-isolation-flags.ts";
import { format } from "https://deno.land/std@0.207.0/datetime/mod.ts";
import {
  classifyReceiptMediaReadOnly,
  conversationUnchanged,
  deterministicRecoveryEventId,
  outboundCountUnchanged,
  resolveOriginalEventTime,
} from "../_shared/receipt-recovery.ts";
import { parseMoneyAmount } from "../_shared/money-normalize.ts";
import { runPinWithFallback } from "./pin-fallback.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

/** Normaliza texto para comparação de gatilhos. */
function normalizeForMatch(text: any): string {
  const str = typeof text === "string"
    ? text
    : (typeof text === "object" && text !== null
      ? JSON.stringify(text)
      : String(text || ""));

  return str
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, "")
    .trim();
}

/** Hash normalizado de uma resposta para dedup curto-prazo. */
function normalizeResponseHash(text: any): string {
  const str = typeof text === "string"
    ? text
    : (typeof text === "object" && text !== null
      ? JSON.stringify(text)
      : String(text || ""));

  return str
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Redige recursivamente qualquer valor que pareça credencial (token da
 * instância, chaves de API, etc.) antes que um payload/objeto de erro seja
 * logado ou persistido. Nunca confiar que quem chama já sanitizou — esta
 * função é a última linha de defesa em qualquer ponto que grave/imprima
 * dado vindo de fora (payload da UazAPI, mensagens de exceção).
 */
const SECRET_KEY_PATTERN =
  /^(token|instance_token|apikey|api_key|authorization|access_token|secret|password|client_secret|refresh_token|cookie|set-cookie|x-api-key)$/i;
const REDACT_MAX_DEPTH = 6;
const REDACT_MAX_STRING_LEN = 2000;

export function redactSecrets(value: any, depth = 0, seen: WeakSet<object> = new WeakSet()): any {
  if (depth > REDACT_MAX_DEPTH) return "[MAX_DEPTH]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > REDACT_MAX_STRING_LEN
      ? value.slice(0, REDACT_MAX_STRING_LEN) + "…[TRUNCATED]"
      : value;
  }
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((v) => redactSecrets(v, depth + 1, seen));
  }
  // `Error` nativo: `message`/`stack`/`name` não são enumeráveis, então
  // `Object.keys(err)` sozinho produz `{}` — perdendo o diagnóstico sem
  // motivo (achado da revisão do diff). Extrai essas 3 explicitamente,
  // preservando qualquer propriedade extra enumerável (ex.: erros
  // customizados/do client Supabase que anexam `code`/`details`/`hint`),
  // que já passa pela mesma sanitização por nome de chave abaixo.
  const out: Record<string, any> = value instanceof Error
    ? { name: value.name, message: redactSecrets(value.message, depth + 1, seen), stack: value.stack }
    : {};
  for (const key of Object.keys(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactSecrets(value[key], depth + 1, seen);
    }
  }
  return out;
}

/** Log for Webhook Health and Audit - Optimized with UPSERT and 60s throttle */
async function logWebhookHealth(supabase: any, data: {
  phone?: string;
  connection_id?: string;
  message_id?: string;
  message_type?: string;
  webhook_received?: boolean;
  processed?: boolean;
  flow_started?: boolean;
  pixel_sent?: boolean;
  error?: string;
  raw_payload?: any;
}) {
  if (!data.connection_id) return null;

  try {
    // Optimization: UPSERT by connection_id to avoid row explosion
    // Also skip raw_payload unless there is an error to save I/O.
    // Sanitizado incondicionalmente (defesa em profundidade) — nunca confiar
    // que o chamador já removeu token/credenciais do payload bruto, já que
    // esta é a única função que persiste raw_payload em disco.
    const cleanData = {
      ...data,
      raw_payload: data.error ? redactSecrets(data.raw_payload) : { summary: "payload_hidden_for_performance" },
      updated_at: new Date().toISOString()
    };

    const { data: upserted, error } = await supabase.from("webhook_health").upsert({
      connection_id: data.connection_id,
      ...cleanData
    }, { onConflict: 'connection_id' }).select("id").single();
    
    if (error) {
      console.error("[webhook-health] upsert error:", error);
      return null;
    }
    return upserted.id;
  } catch (e) {
    console.error("[webhook-health] exception:", e);
    return null;
  }
}

async function updateWebhookHealth(supabase: any, id: string, updates: Partial<{
  processed: boolean;
  flow_started: boolean;
  pixel_sent: boolean;
  error: string;
}>) {
  if (!id) return;
  try {
    await supabase.from("webhook_health").update(updates).eq("id", id);
  } catch (e) {
    console.error("[webhook-health] update exception:", e);
  }
}




/** Verifica se é uma URL de mídia do WhatsApp (encriptada). */
const isWhatsappEncryptedUrl = (u?: string | null) =>
  !!u && /(mmg\.whatsapp\.net|media\.fmaa|whatsapp\.net)/i.test(u);

/**
 * Refreshes a Supabase Storage URL by generating a new Signed URL.
 * This ensures the URL is valid and contains a fresh token.
 */
async function refreshStorageUrl(supabase: any, originalUrl: string): Promise<string> {
  if (!originalUrl || !originalUrl.includes(".supabase.co/storage/v1/object/")) {
    return originalUrl;
  }

  try {
    const urlObj = new URL(originalUrl);
    // Path format: /storage/v1/object/(public|authenticated|sign)/bucket/path/to/file
    const parts = urlObj.pathname.split("/storage/v1/object/")[1]?.split("/");
    if (!parts || parts.length < 2) return originalUrl;

    // The first part is 'public', 'authenticated', or 'sign'
    const bucket = parts[1];
    const filePath = decodeURIComponent(parts.slice(2).join("/"));

    if (!bucket || !filePath) return originalUrl;

    console.log(`[uazapi-webhook] [REFRESH] Refreshing URL for bucket=${bucket} path=${filePath}`);
    
    // Generate a fresh signed URL (valid for 1 hour)
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(filePath, 3600);
    
    if (error) {
      console.warn(`[uazapi-webhook] [REFRESH] Failed to create signed URL for ${filePath}:`, error.message);
      return originalUrl;
    }
    
    console.log(`[uazapi-webhook] [REFRESH] New Signed URL generated successfully`);
    return data.signedUrl;
  } catch (e) {
    console.error("[uazapi-webhook] [REFRESH] Error refreshing storage URL:", e);
    return originalUrl;
  }
}

/**
 * Validates a URL by performing a HEAD request.
 */
async function validateUrl(url: string): Promise<{ ok: boolean; status: number; size?: number; contentType?: string }> {
  try {
    const res = await fetch(url, { method: 'HEAD' });
    const size = parseInt(res.headers.get('content-length') || '0');
    const contentType = res.headers.get('content-type') || undefined;
    return { 
      ok: res.ok, 
      status: res.status,
      size: size > 0 ? size : undefined,
      contentType
    };
  } catch (e) {
    return { ok: false, status: 0 };
  }
}


/** Tenta gravar message_id em processed_messages. Retorna true se for duplicado. */
async function isDuplicateInboundMessage(
  supabase: any,
  instanceId: string | null,
  remoteJid: string | null,
  messageId: string | null,
): Promise<boolean> {
  if (!messageId) return false;
  const { error } = await supabase.from("processed_messages").insert({
    instance_id: instanceId,
    remote_jid: remoteJid,
    message_id: messageId,
  });
  if (!error) return false;
  // 23505 = unique violation → já processado
  if ((error as any).code === "23505") return true;
  // Em outros erros, deixa passar (fail-open) para não travar o webhook.
  console.warn(
    "[anti-spam] processed_messages insert non-unique error:",
    (error as any).message,
  );
  return false;
}

/**
 * Somente leitura (não registra nada): a mensagem já foi aceita antes? Usado para NÃO iniciar funil
 * numa reentrega do mesmo webhook — o dedup que registra a mensagem roda depois da resolução do
 * funil, e sem esta checagem uma reentrega fixaria o funil e seria descartada como duplicada,
 * deixando o funil fixado sem execução.
 */
async function wasInboundMessageAlreadyProcessed(
  supabase: any,
  instanceId: string | null,
  messageId: string | null,
): Promise<boolean> {
  if (!messageId || !instanceId) return false;
  const { data, error } = await supabase
    .from("processed_messages")
    .select("message_id")
    .eq("instance_id", instanceId)
    .eq("message_id", messageId)
    .limit(1)
    .maybeSingle();
  if (error) return false; // fail-open: o dedup posterior continua valendo
  return !!data;
}

// ─────────────────────────────────────────────────────────────────────────
// Roteamento de funil por conexão (decisão canônica única).
//
// Precedência: (1) funil já fixado na conversa/execução — NÃO passa por aqui,
// os call sites só chamam isto quando vão decidir um funil NOVO; (2) funil
// padrão configurado em evolution_instances.default_funnel_id. Não existe
// mais um passo (3) de fallback organizacional — "sem funil selecionado"
// (`default_funnel_id = null`) e "funil selecionado mas inválido/inativo/
// excluído" resultam ambos em NENHUMA automação, nunca num catch-all
// (capture_funnels.channels->whatsapp, "Funil > Canais" deixou de ser
// consultado por aqui — decisão de produto aprovada).
//
// Deixa preparado (sem implementar) um degrau futuro de precedência por
// origem/oferta/anúncio ANTES do padrão da conexão — ver FUTURE_AD_OFFER_RULE.
// ─────────────────────────────────────────────────────────────────────────
type FunnelCandidate = {
  id: string;
  start_block_id: string | null;
  channels?: any;
  allow_reentry?: boolean;
  status?: string;
};
// FASE — remoção do fallback organizacional implícito (decisão de produto
// aprovada: "sem funil selecionado" deve significar literalmente nenhuma
// automação, nunca escolher automaticamente o primeiro funil ativo/catch-all
// da organização). `legacy_fallback` como ORIGEM ATIVA (consultar todos os
// funis ativos da org) fica morto para os 3 call sites reais deste arquivo
// — todos sempre passam `connectionId`. Esse valor de origem some do union
// type porque nenhum caminho de retorno o produz mais.
type FunnelResolutionOrigin =
  | "connection_assignment"
  | "no_funnel_selected"
  | "funnel_reference_invalid"
  | "connection_not_found"
  | "resolution_error";

export type FunnelGateResult =
  // gated=true: linha inserida em lead_funnel_history (historyId devolvido
  // para permitir compensação — ver releaseFunnelRunGate), dedupe protegido.
  | { acquired: true; gated: true; historyId: string }
  // gated=false: SÓ ocorre em legacyMode (rollout gradual da feature flag,
  // ver conversation_isolation_feature_flags) — replica o comportamento
  // pré-existente sem nenhuma proteção de dedupe. Nunca ocorre fora do
  // legacyMode.
  | { acquired: true; gated: false }
  | { acquired: false; reason: "already_running" }
  // rejectIfStarted: o lead já iniciou este funil (running/completed/stopped/abandoned).
  | { acquired: false; reason: "already_started"; status: string }
  | { acquired: false; reason: "missing_lead_id" }
  | { acquired: false; reason: "error"; message: string };

/**
 * Gate atômico de execução de funil (decisão de produto 2026-08-27, achado:
 * o mesmo lead podia iniciar o mesmo funil em paralelo em duas conexões
 * diferentes, sem nenhuma garantia atômica — a checagem "já completou?" não
 * cobre "já está running agora"). O ledger `lead_funnel_history` deixa de
 * ser só telemetria e passa a ser o próprio mecanismo de exclusão mútua:
 * o INSERT com status='running' É a aquisição do direito de iniciar. Se o
 * índice único parcial `idx_lead_funnel_history_one_running` (migration
 * 20260827150100, ainda não aplicada em produção) já existir, um segundo
 * INSERT concorrente para o mesmo (lead_id, funnel_id) falha com 23505 —
 * tratado aqui como "already_running", nunca como erro genérico.
 *
 * Regra de produto (revisão adversarial 2026-08-27): nenhum funil automático
 * inicia sem uma identidade de lead capaz de participar do gate. Os 3 call
 * sites reais (reopen/existing/new) SEMPRE resolvem ou criam um lead antes
 * de tentar disparar um funil — mensagens de grupo (`@g.us`) são descartadas
 * bem antes de chegar aqui, então não existe caso legítimo de "conversa 1:1
 * sem lead". `leadId` ausente aqui só pode significar falha transitória
 * (erro ao criar o lead) ou corrida — em ambos os casos, falha fechada.
 *
 * Contrato: o chamador NUNCA deve setar current_flow_id/current_block_id
 * nem enviar qualquer bloco antes de checar `acquired === true` aqui.
 */
export async function acquireFunnelRunGate(
  supabase: any,
  { leadId, funnelId, legacyMode, rejectIfStarted }: {
    leadId: string | null | undefined;
    funnelId: string;
    legacyMode?: boolean;
    // Regra "cada lead inicia cada funil uma única vez" (entrada AUTOMÁTICA): qualquer histórico
    // running/completed/stopped/abandoned do mesmo (lead, funil) bloqueia, mesmo antigo. Necessário
    // porque o trigger de produção (20261102140000) marca como 'stopped' o funil que sai da conversa;
    // antes, a linha ficava 'running' e o índice único bloqueava a volta por acidente. 'released',
    // 'reserved' e 'cancelled' não contam como iniciado. Reinício manual do operador não passa por aqui.
    rejectIfStarted?: boolean;
  },
): Promise<FunnelGateResult> {
  if (rejectIfStarted && leadId) {
    const { data: started, error: startedErr } = await supabase
      .from("lead_funnel_history")
      .select("id, status")
      .eq("lead_id", leadId)
      .eq("funnel_id", funnelId)
      .in("status", ["running", "completed", "stopped", "abandoned"])
      .limit(1);
    if (startedErr) {
      console.error(
        "[FUNNEL_GATE] db_error checking started history — funnel NOT started (fail-closed):",
        JSON.stringify({ lead_id: leadId, funnel_id: funnelId, message: (startedErr as any)?.message }),
      );
      return { acquired: false, reason: "error", message: (startedErr as any)?.message || String(startedErr) };
    }
    if (Array.isArray(started) && started.length > 0) {
      console.log(
        "[FUNNEL_GATE] already_started — entrada automática bloqueada (histórico existente):",
        JSON.stringify({ lead_id: leadId, funnel_id: funnelId, status: started[0]?.status }),
      );
      return { acquired: false, reason: "already_started", status: String(started[0]?.status ?? "") };
    }
  }

  // legacyMode: rollout gradual via conversation_isolation_feature_flags
  // (migration 20260827145000). Enquanto a flag estiver desligada para a
  // organização, replica EXATAMENTE o comportamento pré-existente
  // (be3116b): insere em lead_funnel_history só se houver lead_id, ignora
  // qualquer conflito (catch/noop), nunca bloqueia o início do funil.
  // Existe só para permitir aplicar 150200 (drop do índice antigo) somente
  // depois que 100% das organizações relevantes já estiverem na flag nova
  // — nunca para contornar o gate em produção já migrada.
  if (legacyMode) {
    if (leadId) {
      try {
        await supabase.from("lead_funnel_history").insert({
          lead_id: leadId,
          funnel_id: funnelId,
          status: "running",
          started_at: new Date().toISOString(),
        });
      } catch (_) { /* legado: mesmo comportamento de be3116b, sem gate */ }
    }
    return { acquired: true, gated: false };
  }

  if (!leadId) {
    console.error(
      "[FUNNEL_GATE] missing_lead_id — funnel NOT started (fail-closed, nenhum caso legítimo comprovado):",
      JSON.stringify({ funnel_id: funnelId }),
    );
    return { acquired: false, reason: "missing_lead_id" };
  }

  const { data, error } = await supabase
    .from("lead_funnel_history")
    .insert({
      lead_id: leadId,
      funnel_id: funnelId,
      status: "running",
      started_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (!error) {
    return { acquired: true, gated: true, historyId: data.id };
  }

  if ((error as any).code === "23505") {
    console.log(
      "[FUNNEL_GATE] already_running — segunda execução automática bloqueada:",
      JSON.stringify({ lead_id: leadId, funnel_id: funnelId }),
    );
    return { acquired: false, reason: "already_running" };
  }

  // Fail-closed: qualquer outro erro de banco NUNCA inicia o funil.
  // Deliberadamente SEM catch silencioso — este é o gate autoritativo.
  console.error(
    "[FUNNEL_GATE] db_error acquiring run gate — funnel NOT started (fail-closed):",
    JSON.stringify({ lead_id: leadId, funnel_id: funnelId, message: (error as any)?.message }),
  );
  return { acquired: false, reason: "error", message: (error as any)?.message || String(error) };
}

/**
 * Compensação: usada quando o gate foi adquirido (linha 'running' inserida)
 * mas o funil acabou não sendo efetivamente fixado na conversa (ex.: perdeu
 * a corrida de CAS para outra mensagem quase simultânea NA MESMA conversa).
 * Sem isso, a linha 'running' órfã bloquearia para sempre uma nova tentativa
 * legítima do mesmo (lead_id, funnel_id) em qualquer conexão.
 */
export async function releaseFunnelRunGate(
  supabase: any,
  historyId: string,
): Promise<void> {
  const { error } = await supabase
    .from("lead_funnel_history")
    .delete()
    .eq("id", historyId);
  if (error) {
    console.error(
      "[FUNNEL_GATE] failed to release orphaned running row (compensation failed):",
      JSON.stringify({ historyId, message: error.message }),
    );
  } else {
    console.log(
      "[FUNNEL_GATE] released orphaned running row (lost CAS pin race on same conversation):",
      JSON.stringify({ historyId }),
    );
  }
}

export async function resolveFunnelCandidates(
  supabase: any,
  { organizationId, connectionId }: { organizationId: string; connectionId: string | null },
): Promise<{ candidates: FunnelCandidate[]; origin: FunnelResolutionOrigin }> {
  // FUTURE_AD_OFFER_RULE: um resolvedor por origem/oferta/anúncio específico
  // (ctwa_clid, campanha etc.) entraria aqui, ANTES do default da conexão.
  // Não implementado nesta fase — sem evidência/escopo aprovado.

  // Sem connectionId: falha fechada, nunca escolhe funil organizacional.
  // Nenhum dos 3 call sites reais chama esta função sem connectionId hoje —
  // mantido apenas por segurança de assinatura/uso futuro, documentado como
  // tal (ver auditoria: Fase 2).
  if (!connectionId) {
    return { candidates: [], origin: "connection_not_found" };
  }

  // Filtra também por organization_id (achado da revisão do diff — este
  // resolvedor é exportado/reutilizável; sem esse filtro, um connectionId
  // de outra organização ainda resolveria, dependendo só de quem chama
  // passar o organizationId certo). Isolamento explícito na própria query,
  // não só implícito no comportamento dos call sites atuais.
  const { data: conn, error: connErr } = await supabase
    .from("evolution_instances")
    .select("default_funnel_id")
    .eq("id", connectionId)
    .eq("organization_id", organizationId)
    .maybeSingle();

  // Erro técnico de consulta NUNCA é confundido com "conexão não encontrada"
  // ou "sem funil" — achado da revisão do diff: antes, uma falha transitória
  // do banco silenciosamente virava um estado de configuração do usuário,
  // escondendo indisponibilidade/erro de permissão/schema como se fosse
  // decisão de produto.
  if (connErr) {
    console.error(
      "[FUNNEL_RESOLUTION] db error resolving connection — no automation started, not treated as config state:",
      JSON.stringify({ connectionId, message: connErr.message }),
    );
    return { candidates: [], origin: "resolution_error" };
  }

  if (!conn) {
    // Conexão não encontrada (ou pertence a outra organização) — falha
    // fechada, sem selecionar funil organizacional (requisito explícito da
    // correção).
    return { candidates: [], origin: "connection_not_found" };
  }

  if (conn.default_funnel_id === null) {
    // Regra de produto: "sem funil selecionado" = nenhuma automação.
    return { candidates: [], origin: "no_funnel_selected" };
  }

  const { data: funnel, error: funnelErr } = await supabase
    .from("capture_funnels")
    .select("id, start_block_id, channels, allow_reentry, status")
    .eq("id", conn.default_funnel_id)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (funnelErr) {
    console.error(
      "[FUNNEL_RESOLUTION] db error resolving funnel — no automation started, not treated as config state:",
      JSON.stringify({ connectionId, defaultFunnelId: conn.default_funnel_id, message: funnelErr.message }),
    );
    return { candidates: [], origin: "resolution_error" };
  }

  if (funnel && funnel.status === "active") {
    return { candidates: [funnel as FunnelCandidate], origin: "connection_assignment" };
  }

  // default_funnel_id aponta para um funil inexistente/inativo/excluído.
  // Decisão de produto aprovada: tratado igual a "sem funil" — nenhuma
  // automação, NUNCA cai para o catch-all organizacional. Origem própria
  // (`funnel_reference_invalid`) preserva a distinção para observabilidade
  // (achado da auditoria: hoje isso é um estado de configuração quebrada
  // silencioso — vale um alerta operacional separado, fora de escopo aqui).
  console.warn(
    "[FUNNEL_RESOLUTION] connection has default_funnel_id but funnel is missing/inactive — no automation started (legacy org-wide fallback removed):",
    JSON.stringify({ connectionId, defaultFunnelId: conn.default_funnel_id, found: !!funnel, status: funnel?.status }),
  );
  return { candidates: [], origin: "funnel_reference_invalid" };
}

/**
 * Fixa current_flow_id/current_block_id de forma atômica via compare-and-swap:
 * o UPDATE só é aplicado se o valor atual de current_flow_id ainda bater com o
 * que foi lido no snapshot (expectedPriorFlowId). Se outra requisição venceu a
 * corrida, retorna won=false com o valor já persistido — o chamador deve usar
 * esse valor em vez de tentar sobrescrever.
 */
async function pinConversationFunnelCAS(
  supabase: any,
  conversationId: string,
  expectedPriorFlowId: string | null,
  updateData: Record<string, unknown>,
): Promise<{
  won: boolean;
  current_flow_id: string | null;
  current_block_id: string | null;
}> {
  let q = supabase.from("webchat_conversations").update(updateData).eq("id", conversationId);
  q = expectedPriorFlowId === null
    ? q.is("current_flow_id", null)
    : q.eq("current_flow_id", expectedPriorFlowId);

  const { data, error } = await q.select("current_flow_id, current_block_id").maybeSingle();
  if (error) throw error;

  if (data) {
    return { won: true, current_flow_id: data.current_flow_id, current_block_id: data.current_block_id };
  }

  console.warn(
    "[FUNNEL_RESOLUTION] lost pinning race for conversation, adopting persisted value:",
    JSON.stringify({ conversationId, expectedPriorFlowId }),
  );
  const { data: latest } = await supabase
    .from("webchat_conversations")
    .select("current_flow_id, current_block_id")
    .eq("id", conversationId)
    .maybeSingle();
  return {
    won: false,
    current_flow_id: latest?.current_flow_id ?? null,
    current_block_id: latest?.current_block_id ?? null,
  };
}

/**
 * Fixa current_flow_id/current_block_id via compare-and-swap na coluna status
 * (usado ao reabrir uma conversa fechada, onde current_flow_id é
 * intencionalmente sobrescrito — o guard é "ainda está closed?").
 */
async function pinConversationFunnelOnReopenCAS(
  supabase: any,
  conversationId: string,
  updateData: Record<string, unknown>,
): Promise<{
  won: boolean;
  current_flow_id: string | null;
  current_block_id: string | null;
  status: string | null;
}> {
  const { data, error } = await supabase
    .from("webchat_conversations")
    .update(updateData)
    .eq("id", conversationId)
    .eq("status", "closed")
    .select("current_flow_id, current_block_id, status")
    .maybeSingle();
  if (error) throw error;

  if (data) {
    return { won: true, current_flow_id: data.current_flow_id, current_block_id: data.current_block_id, status: data.status };
  }

  console.warn(
    "[FUNNEL_RESOLUTION] lost reopen-pinning race for conversation, adopting persisted value:",
    JSON.stringify({ conversationId }),
  );
  const { data: latest } = await supabase
    .from("webchat_conversations")
    .select("current_flow_id, current_block_id, status")
    .eq("id", conversationId)
    .maybeSingle();
  return {
    won: false,
    current_flow_id: latest?.current_flow_id ?? null,
    current_block_id: latest?.current_block_id ?? null,
    status: latest?.status ?? null,
  };
}

// [FASE 23.2] TTL do buffer de comprovante pendente (__pending_receipt_media).
// Era 10 min hardcoded no replay; comprovante real chegou 52 min antes do bloco
// e expirou. 60 min cobre os casos observados sem reter mídia indefinidamente.
const PENDING_RECEIPT_MEDIA_TTL_MS = 60 * 60 * 1000;

/** Tenta adquirir lock por conversa de forma ATÔMICA via RPC. Retorna true se conseguiu. */
async function acquireConversationLock(
  supabase: any,
  conversationId: string,
  ttlMs = 30_000,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("try_acquire_conversation_lock", {
    p_conv: conversationId,
    p_ttl_ms: ttlMs,
  });
  if (error) {
    console.warn("[anti-spam] lock acquire rpc error:", error.message);
    return true; // fail-open: prefere responder a travar tudo
  }
  return data === true;
}

async function releaseConversationLock(
  supabase: any,
  conversationId: string,
): Promise<void> {
  try {
    await supabase
      .from("conversation_processing_locks")
      .delete()
      .eq("conversation_id", conversationId);
  } catch (_) { /* best-effort */ }
}

/** Verifica se já enviamos uma resposta com mesmo hash nos últimos windowMs. */
async function isDuplicateResponse(
  supabase: any,
  conversationId: string,
  text: string,
  windowMs: number,
): Promise<boolean> {
  if (!text || !conversationId || windowMs <= 0) return false;
  const hash = normalizeResponseHash(text);
  if (!hash) return false;
  const since = new Date(Date.now() - windowMs).toISOString();
  const { data } = await supabase
    .from("sent_responses")
    .select("id")
    .eq("conversation_id", conversationId)
    .eq("response_hash", hash)
    .gte("created_at", since)
    .limit(1)
    .maybeSingle();
  return !!data?.id;
}

async function recordSentResponse(
  supabase: any,
  conversationId: string,
  text: string,
): Promise<void> {
  try {
    const hash = normalizeResponseHash(text);
    if (!hash) return;
    await supabase.from("sent_responses").insert({
      conversation_id: conversationId,
      response_hash: hash,
      response_text: (text || "").slice(0, 2000),
    });
  } catch (_) { /* best-effort */ }
}

/**
 * Evento de conexão da UazAPI não tem horário nem sequência e pode chegar atrasado, repetido ou fora de ordem: ele só
 * dispara uma consulta direta. Grava-se o resultado DELA, datado pelo início da consulta. Inconclusivo não grava nada.
 */
async function reconcileInstanceState(
  supabase: any,
  instance: Record<string, any>,
  timeoutMs: number,
): Promise<{ kind: ObservationKind; write: StateWrite["result"] | null }> {
  const { data: settings, error: settingsError } = await supabase.from("platform_settings").select("uazapi_url").maybeSingle();
  // sem saber o endereço configurado, o token não é enviado ao endereço padrão
  if (settingsError) return { kind: "inconclusive", write: null };
  const order = await loadStateOrder(supabase, (event, fields) => console.warn(`[uazapi-webhook] ${event}`, fields));
  const askedAt = observedNow(order);
  // mesma regra de coerência do heartbeat: resposta contraditória ou incompleta é inconclusiva
  let kind: ObservationKind = "inconclusive";
  try {
    const base = String(settings?.uazapi_url || "https://crmx1.uazapi.com").replace(/\/$/, "");
    const res = await fetch(`${base}/instance/status`, {
      headers: { token: instance.instance_token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => null);
    kind = observationFromStatus(
      { id: instance.id, organization_id: instance.organization_id },
      res.ok, res.status, body, askedAt,
    ).kind;
  } catch {
    // timeout ou rede: inconclusivo
  }
  if (kind === "inconclusive") return { kind, write: null };
  const at = askedAt.toISOString();
  const patch = kind === "connected"
    ? { status: "connected", last_real_whatsapp_state: "CONNECTED", last_real_whatsapp_ping: at, last_connected_at: at, qr_code: null }
    : { status: "disconnected", last_real_whatsapp_state: "DISCONNECTED", last_real_whatsapp_ping: at };
  const written = await writeOrderedState(supabase, order, instance.id, askedAt, patch);
  return { kind, write: written.result };
}

/**
 * Mensagem recebida de uma instância não marcada como conectada: grava o telefone e trata a instância como conectada SÓ
 * em memória, para este evento. Nenhuma consulta de status aqui (a mensagem pode ser antiga e não pode esperar): o
 * heartbeat consulta todas as instâncias a cada minuto e grava o estado.
 */
export async function autoCorrectInstance(
  supabase: any,
  instance: Record<string, any>,
  kind: "message" | "connection",
  phone: unknown,
) {
  const digits = phone ? String(phone).replace(/\D/g, "") : "";
  if (digits && digits !== instance.phone_number) {
    // o evento usa a memória; a gravação não segura a resposta (o heartbeat também grava o telefone)
    instance.phone_number = digits;
    await inBackground(savePhone(backgroundClient(supabase), instance.id, digits));
  }
  if (kind === "message") instance.status = "connected";
}

async function savePhone(supabase: any, instanceId: string, digits: string) {
  const { error } = await supabase.from("evolution_instances").update({ phone_number: digits }).eq("id", instanceId);
  if (error) console.warn("[uazapi-webhook] phone update failed:", error.code ?? error.message);
}

/** Termina depois da resposta (`EdgeRuntime.waitUntil`); sem esse recurso, aguarda. */
async function inBackground(work: Promise<unknown>) {
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(work);
  else await work;
}

/** prazo de cada chamada ao banco do trabalho de fundo: nada fica pendurado segurando a instância */
const BACKGROUND_DB_TIMEOUT_MS = 5_000;
let boundedDb: any = null;
function backgroundClient(fallback: any): any {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return fallback;
  // `abort()` sem motivo gera AbortError, que o postgrest-js não repete (com TimeoutError a leitura seria refeita)
  boundedDb ??= createClient(url, key, {
    global: {
      fetch: async (input: Request | URL | string, init: RequestInit = {}) => {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), BACKGROUND_DB_TIMEOUT_MS);
        try {
          const res = await fetch(input, { ...init, signal: deadline.signal });
          // lê o corpo dentro do prazo; depois disto o cronômetro não alcança mais nada
          const body = await res.arrayBuffer();
          return new Response([204, 205, 304].includes(res.status) ? null : body, res);
        } finally {
          clearTimeout(timer);
        }
      },
    },
  });
  return boundedDb;
}

/** eventos que, sem resposta da consulta, ainda levantam a suspeita de queda */
const SUSPECT_STATES = ["close", "disconnected", "logged_out", "offline"];
const MAX_STATE_CHECKS = 5;
const STATE_CHECK_ROUNDS = 3;
type StateCheck = { next: { instance: Record<string, any>; state: string } | null };
const stateChecks = new Map<string, StateCheck>();

/**
 * Trabalho de fundo de um evento de conexão. Por instância, uma consulta em voo (neste isolate): eventos que chegam
 * durante ela pedem só mais uma rodada no fim. Não persiste nada: se for interrompido, o heartbeat grava o estado e
 * abre a suspeita no minuto seguinte. A entrada só é liberada por quem a criou: com o client de prazo curto todo
 * trabalho termina; se algo ainda assim não terminar, a vaga fica ocupada (nunca há segunda consulta nem passa do teto).
 */
export async function scheduleConnectionCheck(
  supabase: any,
  instance: Record<string, any>,
  newState: string,
): Promise<void> {
  const current = stateChecks.get(instance.id);
  if (current) {
    // um evento de queda pendente não é substituído por um que não é de queda
    if (!current.next || SUSPECT_STATES.includes(newState.toLowerCase())) current.next = { instance, state: newState };
    return;
  }
  if (stateChecks.size >= MAX_STATE_CHECKS) {
    console.warn("[uazapi-webhook] state check skipped: concurrency limit");
    const wasConnected = instance.status === "connected" || instance.status === "open";
    if (wasConnected && SUSPECT_STATES.includes(newState.toLowerCase())) {
      await reportSuspectedDisconnect(supabase, {
        organization_id: instance.organization_id, connection_id: instance.id, connection_name: instance.name, source: "webhook",
      }).catch((err) => console.error("[admin-alert] Error handling status change:", err));
    }
    return;
  }
  const entry: StateCheck = { next: { instance, state: newState } };
  stateChecks.set(instance.id, entry);
  try {
    for (let round = 0; entry.next && round < STATE_CHECK_ROUNDS; round++) {
      const job = entry.next;
      entry.next = null;
      await handleAdminStatusAlert(supabase, job.instance, job.state);
    }
  } finally {
    stateChecks.delete(instance.id);
  }
}

/**
 * QR sempre é guardado. O evento não traz horário e pode chegar atrasado: nunca substitui um estado vindo de consulta
 * (conectada ou desconectada). Só marca `qr_pending` nos demais, com a ordenação ativa.
 */
export async function applyQrEvent(supabase: any, instanceId: string, qr: string) {
  await supabase.from("evolution_instances")
    .update({ qr_code: qr, qr_code_updated_at: new Date().toISOString() })
    .eq("id", instanceId);
  const order = await loadStateOrder(supabase, (event, fields) => console.warn(`[uazapi-webhook] ${event}`, fields));
  await writeOrderedState(
    supabase,
    order,
    (query) => query.eq("id", instanceId).or("status.is.null,status.not.in.(connected,online,disconnected)"),
    observedNow(order),
    { status: "qr_pending" },
  );
}

/**
 * Admin Notification Logic for Connection Status Changes.
 *
 * Recebe a instância JÁ RESOLVIDA pelo chamador (via resolveInstanceForEvent)
 * em vez de resolvê-la de novo por `instance_id` — evita uma segunda
 * resolução potencialmente divergente da primeira (achado da revisão do
 * plano: nunca ter dois caminhos de resolução de instância independentes
 * para o mesmo evento).
 */
export async function handleAdminStatusAlert(
  supabase: any,
  instance: Record<string, any>,
  newState: string,
) {
  try {
    if (!instance) return;

    const oldStatus = instance.status;
    const orgId = instance.organization_id;

    // O estado gravado vem da consulta, nunca do texto do evento
    const { kind, write } = await reconcileInstanceState(supabase, instance, 8_000);

    // Mudança de status NÃO envia mais WhatsApp nem grava alerta pendente (isso gerava ruído a cada oscilação da
    // UazAPI). Uma queda explícita apenas REGISTRA a suspeita (idempotente, uma por conexão); o aviso só sai se o
    // heartbeat confirmar a desconexão por 2 consultas diretas, após 5 min (_shared/connection-alerts/episode.ts).
    const wasConnected = oldStatus === "connected" || oldStatus === "open";
    // sem resposta da consulta, o evento de queda ainda levanta a suspeita (o episódio confirma por consultas próprias)
    const dropped = kind === "inconclusive"
      ? SUSPECT_STATES.includes(newState.toLowerCase())
      // `skipped`: sem ordenação o estado não é gravado, mas a queda confirmada pela consulta continua suspeita
      : kind === "disconnected" && (write === "applied" || write === "skipped");
    if (wasConnected && dropped) {
      await reportSuspectedDisconnect(supabase, {
        organization_id: orgId, connection_id: instance.id, connection_name: instance.name, source: "webhook",
      });
    }
  } catch (err) {
    console.error("[admin-alert] Error handling status change:", err);
  }
}


/**
 * Adapter that normalizes incoming webhook payloads from BOTH:
 *  - UazAPI v2 (Node.js): events like MESSAGES_UPSERT, CONNECTION_UPDATE, ...
 *  - UazAPI: events like Message, SendMessage, Connected, QRCode, ...
 *
 * Returns a normalized shape that the rest of the handler understands:
 *   { kind: 'message' | 'connection' | 'qrcode' | 'unknown',
 *     instance: <name or uuid>, ...event-specific fields }
 */
type MediaInfo = {
  type: "audio" | "image" | "video" | "document" | "sticker";
  mime?: string;
  caption?: string;
  // One of the following will be present (provider-dependent)
  url?: string;
  base64?: string;
  // For UazAPI v2 we may need to call /chat/getBase64FromMediaMessage with the messageId.
  needsDownload?: boolean;
  // Raw whatsmeow message object (audioMessage / imageMessage) — required for
  // UazAPI's /message/downloadimage endpoint, which expects mediaKey,
  // directPath, fileEncSHA256, fileSHA256, fileLength, mimetype and url.
  rawMessage?: any;
};

type Normalized =
  | {
    kind: "message";
    instance: string;
    fromMe: boolean;
    senderType?: string;
    direction?: string;
    remoteJid: string;
    lidJid?: string;
    pushName: string;
    messageId: string;
    content: string;
    media?: MediaInfo;
    contextInfo?: any;
    createdAt?: number; // Unix timestamp in seconds
    referral?: any;
    /** Id do botão/linha de lista tocado pelo lead (resposta a /send/menu). */
    buttonId?: string;
  }
  | {
    kind: "message_delete";
    instance: string;
    messageId: string;
    remoteJid: string;
  }
  | {
    kind: "connection";
    instance: string;
    state: "open" | "connecting" | "close" | "refused" | "disconnected" | "error" | "logged_out" | "waiting_qr";
    phone?: string;
  }
  | { kind: "qrcode"; instance: string; qr: string }
  | { kind: "unknown"; instance: string; event: string };

function normalizeInstanceName(value?: string | null) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    // Handle common typos like chipp221 -> chip221
    .replace(/^chi+p+/i, 'chip');
}

/**
 * FASE 28: normaliza message_id para o "id puro" do WhatsApp.
 * Linhas antigas de whatsapp_message_retries (e alguns payloads UazAPI)
 * usam o formato composto "jid:id" (ex.: "5511...@s.whatsapp.net:3EB0...").
 * IDs puros do WhatsApp não contêm ":" precedido de jid, então só corta
 * quando o prefixo antes do último ":" contém "@".
 */
function normalizePureMessageId(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const lastColon = s.lastIndexOf(":");
  if (lastColon > 0 && s.slice(0, lastColon).includes("@")) {
    return s.slice(lastColon + 1);
  }
  return s;
}

function extractString(val: any): string {
  if (val == null) return "";
  if (typeof val === "string") return val.trim();
  if (typeof val === "object") {
    // Candidates for ID in various UazAPI/Uazapi/whatsmeow structures.
    // We prioritize JID/Phone fields over internal IDs like 'id'.
    const id = val.wa_chatid || val.wa_chatId || val.chatid || val.chatId ||
      val.remoteJid || val.remoteJID || val.jid || val.JID ||
      val.sender_pn || val.sender || val.Sender ||
      val.number || val.phone || val.id || val.user || val.Chat || "";

    if (typeof id === "string") return id.trim();
    if (typeof id === "object") return extractString(id);
  }
  return String(val).trim();
}

function extractInstance(payload: any): string {
  // Try every known location across UazAPI v2, UazAPI and Uazapi payload shapes
  const candidates = [
    payload?.instance,
    payload?.instanceName,
    payload?.Instance,
    payload?.instance_name,
    payload?.instanceId,
    payload?.instance_id,
    payload?.session,
    payload?.SessionID,
    payload?.session_id,
    typeof payload?.instance === "object"
      ? (payload?.instance?.instanceName || payload?.instance?.name ||
        payload?.instance?.id)
      : null,
    payload?.data?.instance,
    payload?.data?.Instance,
    payload?.data?.instanceName,
    payload?.data?.instance_name,
    payload?.data?.instanceId,
    payload?.data?.instance_id,
    payload?.data?.session,
    typeof payload?.data?.instance === "object"
      ? (payload?.data?.instance?.name || payload?.data?.instance?.instanceName)
      : null,
    payload?.sender?.instance,
  ];
  for (const c of candidates) {
    const s = extractString(c);
    if (s) return normalizeInstanceName(s);
  }
  return "";
}

/**
 * Extrai o token de instância do payload da UazAPI — confirmado por captura
 * real (SSE) como campo raiz `token`. Deliberadamente restrito a esse único
 * campo (não tenta "variantes adivinhadas") para não confundir token de
 * identidade da instância com outras chaves.
 */
export function extractInstanceToken(payload: any): string {
  return extractString(payload?.token);
}

// NOTA (desvio deliberado da revisão do plano): a revisão sugeriu selecionar
// colunas explícitas, sem `instance_token`, para reduzir exposição acidental.
// Não é viável aqui: o restante deste arquivo (bem maior que o trecho de
// resolução) usa `instance.instance_token` para chamar de volta a API da
// UazAPI (download de mídia, presence, foto de perfil, etc.) e depende de
// várias outras colunas de `evolution_instances` que não seria seguro
// enumerar exaustivamente sem risco real de quebrar algo 3000+ linhas
// abaixo. Mantido `select("*")`, como já era — a proteção contra vazamento
// de token continua vindo de `redactSecrets` em todo ponto que loga/persiste
// o objeto, não da omissão da coluna na consulta.
const INSTANCE_RESOLUTION_COLUMNS = "*";

type InstanceResolutionReason =
  | "resolved_by_token"
  | "resolved_by_resume_context"
  | "missing_token"
  | "unknown_token"
  | "token_conflict"
  | "unsupported_provider"
  | "inactive_instance"
  | "organization_mismatch"
  | "error";

type InstanceResolutionResult =
  | { instance: Record<string, any>; reason: "resolved_by_token" | "resolved_by_resume_context" }
  | { instance: null; reason: Exclude<InstanceResolutionReason, "resolved_by_token" | "resolved_by_resume_context"> };

/**
 * Só `provider=uazapi` (null/'' tratados como legado-uazapi, nunca outro
 * provider por omissão) pode ser resolvido por `resolveInstanceForEvent` —
 * nunca uma instância Meta/HookCloud, mesmo que o token bata por acidente
 * (não deveria, tokens não são compartilhados entre providers, mas a
 * checagem é explícita em vez de depender dessa garantia implícita).
 */
function isUazapiProviderInstance(candidate: Record<string, any> | null | undefined): boolean {
  if (!candidate) return false;
  const provider = candidate.provider;
  if (provider === null || provider === undefined || provider === "") return true;
  return provider === "uazapi";
}

/**
 * ÚNICO ponto de resolução de instância/organização para eventos de webhook
 * da UazAPI (exceto ACK, que agora reusa a instância já resolvida aqui —
 * ver item B do hotfix — em vez de ficar fora deste caminho).
 *
 * Dois domínios completamente separados:
 *
 *   1. `payload.__is_resume === true` (ação interna `resume_funnel`, já
 *      autenticada por Bearer service-role no gate do topo do handler —
 *      item A): confia em `payload.instance`, que o próprio handler setou a
 *      partir de `conv.evolution_instance_id` — uma coluna do NOSSO banco,
 *      nunca do corpo da requisição externa. Resolve por `id`, sem token,
 *      sem checagem de provider/archived_at (a conversa já pertence a essa
 *      instância por definição, não há ambiguidade a resolver). Instância
 *      não encontrada aqui é sempre `error` (fail-closed) — nunca deveria
 *      acontecer, dado que `conv.evolution_instance_id` é uma FK.
 *   2. Tráfego externo genuíno: token obrigatório e não vazio
 *      (`payload.token` → `evolution_instances.instance_token`) — SEM
 *      NENHUM fallback por nome/instance_id/metadata (removido fisicamente
 *      desta correção, junto com `extractRawInstanceIdentifier`). Token
 *      ausente, desconhecido ou em conflito falha fechada, sempre com
 *      recusa determinística (200, nunca mutação de negócio). Resolve só
 *      `provider=uazapi` — qualquer outro provider (Meta Cloud, HookCloud)
 *      falha fechada (`unsupported_provider`), mesmo com token exato.
 *      Instância arquivada (`archived_at IS NOT NULL`, não mais
 *      `is_active`) tenta redirecionar para uma parceira `archived_at IS
 *      NULL` do MESMO telefone, MESMA organização e MESMO provider (uazapi)
 *      antes de desistir — sem parceira única, falha fechada
 *      (`inactive_instance`). `payload.organization_id`, quando presente e
 *      divergente da organização resolvida, falha fechada
 *      (`organization_mismatch`) — checado depois da resolução, nunca usado
 *      para escolher entre candidatos.
 *
 * Erro técnico de consulta (`reason: "error"`) é sempre distinto de recusa
 * determinística — o chamador traduz `error` para 503 (nunca 200, para não
 * fazer a UazAPI desistir de reentregar por uma indisponibilidade
 * momentânea do Supabase) e qualquer outra recusa para 200 (são definitivas
 * por natureza, reenviar não mudaria o resultado). Nenhum caminho aqui faz
 * mutação de negócio — só leitura.
 */
export async function resolveInstanceForEvent(
  supabase: any,
  payload: any,
): Promise<InstanceResolutionResult> {
  if ((payload as any)?.__is_resume) {
    const instanceId = extractString((payload as any)?.instance);
    if (!instanceId) return { instance: null, reason: "error" };
    const { data: rows, error } = await supabase
      .from("evolution_instances")
      .select(INSTANCE_RESOLUTION_COLUMNS)
      .eq("id", instanceId);
    if (error) return { instance: null, reason: "error" };
    if (!rows || rows.length !== 1) return { instance: null, reason: "error" };
    return { instance: rows[0], reason: "resolved_by_resume_context" };
  }

  const token = extractInstanceToken(payload);
  if (!token) return { instance: null, reason: "missing_token" };

  const { data: rows, error } = await supabase
    .from("evolution_instances")
    .select(INSTANCE_RESOLUTION_COLUMNS)
    .eq("instance_token", token);

  if (error) return { instance: null, reason: "error" };
  if (!rows || rows.length === 0) return { instance: null, reason: "unknown_token" };
  if (rows.length > 1) return { instance: null, reason: "token_conflict" };
  let candidate: Record<string, any> = rows[0];

  if (!isUazapiProviderInstance(candidate)) {
    return { instance: null, reason: "unsupported_provider" };
  }

  if (candidate.archived_at) {
    const { data: activePartners, error: partnerErr } = await supabase
      .from("evolution_instances")
      .select(INSTANCE_RESOLUTION_COLUMNS)
      .is("archived_at", null)
      .eq("phone_number", candidate.phone_number)
      // Mesma organização obrigatória — sem isso, o redirect podia
      // atravessar organizações (duas orgs com instâncias no mesmo número).
      .eq("organization_id", candidate.organization_id);
    if (partnerErr) return { instance: null, reason: "error" };
    const uazapiPartners = (activePartners || []).filter(isUazapiProviderInstance);
    if (uazapiPartners.length === 1 && candidate.phone_number) {
      candidate = uazapiPartners[0];
    } else {
      return { instance: null, reason: "inactive_instance" };
    }
  }

  const payloadOrgId = extractString(payload?.organization_id);
  if (payloadOrgId && payloadOrgId !== candidate.organization_id) {
    return { instance: null, reason: "organization_mismatch" };
  }

  return { instance: candidate, reason: "resolved_by_token" };
}

function normalizeQrString(value: any): string | null {
  const raw = extractString(value);
  if (raw.length <= 20) return null;

  // UazAPI sometimes sends a display PNG and the real WhatsApp pairing
  // payload joined by "|". Encoding the whole string produces an invalid QR.
  const pipeIndex = raw.indexOf("|");
  if (pipeIndex >= 0) {
    const afterPipe = raw.slice(pipeIndex + 1).trim();
    if (afterPipe.length > 20) return afterPipe;
    const beforePipe = raw.slice(0, pipeIndex).trim();
    if (beforePipe.length > 20) return beforePipe;
  }

  return raw;
}

function extractReferral(payload: any): any | null {
  if (!payload) return null;
  const findIn = (obj: any): any | null => {
    if (!obj || typeof obj !== "object") return null;
    if (obj.referral) return obj.referral;
    for (const key in obj) {
      if (key === "raw_payload" || key === "data") continue; // Avoid cycles if any
      const found = findIn(obj[key]);
      if (found) return found;
    }
    return null;
  };
  return findIn(payload);
}

function extractCTWA(payload: any): { isCtwa: boolean; ctwaData: any; rawContext: any } {
  const result = {
    isCtwa: false,
    ctwaData: {} as any,
    rawContext: null as any
  };

  if (!payload || typeof payload !== "object") return result;

  // Multi-path search for contextInfo/referral
  const searchPaths = [
    payload?.message?.contextInfo,
    payload?.message?.content?.contextInfo,
    payload?.data?.message?.contextInfo,
    payload?.data?.message?.content?.contextInfo,
    payload?.event?.Message?.contextInfo,
    payload?.event?.Message?.content?.contextInfo,
    payload?.contextInfo,
    payload?.data?.contextInfo
  ];

  let context: any = null;
  for (const p of searchPaths) {
    if (p && typeof p === "object") {
      // Check if it's a valid contextInfo (has any of the target keys)
      if (p.externalAdReply || p.ctwaPayload || p.conversionData || p.entryPointConversionSource) {
        context = p;
        break;
      }
    }
  }

  const referral = extractReferral(payload);
  const ad = context?.externalAdReply;

  // Rule: Detection is positive if ANY of these exist
  const isCtwa = !!(
    context?.ctwaPayload || 
    context?.conversionData || 
    context?.entryPointConversionSource || 
    ad || 
    referral?.ctwa_clid
  );

  if (isCtwa) {
    result.isCtwa = true;
    result.rawContext = context;

    // Map contextInfo fields
    if (context?.ctwaPayload) result.ctwaData.ctwa_payload = String(context.ctwaPayload);
    if (context?.ctwaSignals) result.ctwaData.ctwa_signals = String(context.ctwaSignals);
    if (context?.conversionData) result.ctwaData.conversion_data = String(context.conversionData);
    if (context?.conversionSource) result.ctwaData.conversion_source = String(context.conversionSource);
    if (context?.conversionDelaySeconds != null) result.ctwaData.conversion_delay_seconds = Number(context.conversionDelaySeconds);
    if (context?.entryPointConversionSource) result.ctwaData.entry_point_conversion_source = String(context.entryPointConversionSource);
    if (context?.entryPointConversionApp) result.ctwaData.entry_point_conversion_app = String(context.entryPointConversionApp);
    if (context?.entryPointConversionDelaySeconds != null) result.ctwaData.entry_point_conversion_delay_seconds = Number(context.entryPointConversionDelaySeconds);

    if (ad) {
      // ctwaClid lives inside externalAdReply (camelCase) — primary source for Meta attribution
      if (ad.ctwaClid) result.ctwaData.ctwa_clid = String(ad.ctwaClid);
      if (ad.sourceID) result.ctwaData.ad_source_id = String(ad.sourceID);
      if (ad.sourceType) result.ctwaData.ad_source_type = String(ad.sourceType);
      if (ad.title) result.ctwaData.ad_headline = String(ad.title);
      if (ad.body) result.ctwaData.ad_body = String(ad.body);
      if (ad.sourceApp) result.ctwaData.ad_source_app = String(ad.sourceApp);
      if (ad.sourceURL) result.ctwaData.ad_source_url = String(ad.sourceURL);
      if (ad.mediaType) result.ctwaData.ad_media_type = String(ad.mediaType);
      if (ad.mediaURL) result.ctwaData.ad_media_url = String(ad.mediaURL);
    }

    // Fallback: top-level referral (provider sometimes flattens)
    if (!result.ctwaData.ctwa_clid && referral?.ctwa_clid) result.ctwaData.ctwa_clid = String(referral.ctwa_clid);
  }

  return result;
}


function normalizePayload(payload: any): Normalized | null {

  if (payload.__is_resume) {
    return {
      kind: "message",
      instance: payload.instance || extractInstance(payload),
      fromMe: false,
      remoteJid: payload.remoteJid || "",
      pushName: "Resume",
      messageId: "resume-" + Date.now(),
      content: "",
    };
  }
  const eventRaw = payload.event || payload.EventType || payload.type ||
    payload.Event || "";
  const event = typeof eventRaw === "string" ? eventRaw : "";
  const instance: string = extractInstance(payload);

  if (!instance) return null;
  const data = payload.data || payload;
  const referral = extractReferral(payload);


  // Helper: extract media info from a whatsmeow-style message object.
  // Audio is the most common multimodal input we get from leads.
  function extractMedia(message: any): MediaInfo | undefined {
    if (!message) return undefined;

    // Handle nested 'content' (common in Uazapi/UazAPI)
    if (
      message.content && typeof message.content === "object" &&
      !message.imageMessage && !message.audioMessage
    ) {
      const fromContent = extractMedia(message.content);
      if (fromContent) return fromContent;
    }

    const audio = message.audioMessage;
    const image = message.imageMessage;
    const video = message.videoMessage;
    const doc = message.documentMessage;

    const pickUrl = (m: any): string | undefined =>
      m?.url || m?.URL || m?.directPath || m?.DirectPath || undefined;
    // Some UazAPI payloads embed the base64 directly; capture both naming styles.
    const pickBase64 = (m: any): string | undefined =>
      typeof m?.base64 === "string"
        ? m.base64
        : typeof m?.Base64 === "string"
        ? m.Base64
        : typeof m?.media === "string"
        ? m.media
        : typeof m?.Media === "string"
        ? m.Media
        : undefined;

    if (audio) {
      const b64 = pickBase64(audio);
      const url = pickUrl(audio);
      return {
        type: "audio",
        mime: audio.mimetype || audio.Mimetype || "audio/ogg",
        url,
        base64: b64,
        needsDownload: !b64 && !url,
        rawMessage: audio,
      };
    }
    if (image) {
      const b64 = pickBase64(image);
      const url = pickUrl(image);
      return {
        type: "image",
        mime: image.mimetype || image.Mimetype || "image/jpeg",
        caption: image.caption || image.Caption || "",
        url,
        base64: b64,
        needsDownload: !b64 && !url,
        rawMessage: image,
      };
    }
    if (video) {
      const b64 = pickBase64(video);
      const url = pickUrl(video);
      return {
        type: "video",
        mime: video.mimetype || video.Mimetype || "video/mp4",
        caption: video.caption || video.Caption || "",
        url,
        base64: b64,
        needsDownload: !b64 && !url,
        rawMessage: video,
      };
    }
    if (doc) {
      const b64 = pickBase64(doc);
      const url = pickUrl(doc);
      return {
        type: "document",
        mime: doc.mimetype || doc.Mimetype || "application/octet-stream",
        caption: doc.fileName || doc.FileName || doc.title || doc.Title || "",
        url,
        base64: b64,
        needsDownload: !b64 && !url,
        rawMessage: doc,
      };
    }
    const sticker = message.stickerMessage;
    if (sticker) {
      const b64 = pickBase64(sticker);
      const url = pickUrl(sticker);
      return {
        type: "sticker",
        mime: sticker.mimetype || sticker.Mimetype || "image/webp",
        url,
        base64: b64,
        needsDownload: !b64 && !url,
        rawMessage: sticker,
      };
    }

    // Flat whatsmeow media object (Uazapi / UazAPI can sometimes deliver this)
    const flatUrl = pickUrl(message);
    const flatMime = message.mimetype || message.Mimetype;
    if (flatUrl && flatMime) {
      const type = flatMime.startsWith("audio/")
        ? "audio"
        : flatMime.startsWith("image/")
        ? "image"
        : flatMime.startsWith("video/")
        ? "video"
        : flatMime.startsWith("application/")
        ? "document"
        : flatMime.includes("webp")
        ? "sticker"
        : "document";
      return {
        type: type as any,
        mime: flatMime,
        caption: message.caption || message.Caption || "",
        url: flatUrl,
        base64: pickBase64(message),
        // If we have a URL from a known provider (Uazapi/UazAPI), we might still need to download it
        // via our proxy to include authentication headers.
        needsDownload: !pickBase64(message),
        rawMessage: message,
      };
    }

    return undefined;
  }

  // ---- v2 events (UazAPI v2 / Uazapi) ----
  // Some providers like Uazapi might omit the "event" field in some payloads or use "EventType".
  // If we have data.key and data.message, it's definitely a message.
  if (
    event === "messages.upsert" ||
    event === "MESSAGES_UPSERT" ||
    event === "messages" ||
    event === "Message" ||
    event === "message" ||
    (!event && data.key && data.message)
  ) {
    // Uazapi Go often nests the whatsmeow message inside payload.message
    // Some versions of Uazapi also flatten the payload.
    // ADDED: Check if data.content is a JSON string of a media message
    let actualData = data;
    if (
      typeof data.content === "string" && data.content.trim().startsWith("{")
    ) {
      try {
        const parsed = JSON.parse(data.content);
        if (
          parsed.URL || parsed.url || parsed.directPath ||
          parsed.imageMessage || parsed.audioMessage
        ) {
          actualData = { ...data, ...parsed };
        }
      } catch (_) { /* ignore */ }
    }

    const messages = Array.isArray(actualData.messages)
      ? actualData.messages
      : (actualData.message && typeof actualData.message === "object" &&
          actualData.message.key
        ? [actualData.message]
        : [actualData]);

    const msg = messages[0];
    if (!msg) return null;

    const key = msg.key || {};
    const contextInfo = msg.message?.contextInfo || data.contextInfo ||
      msg.contextInfo;
    const media = extractMedia(msg.message || msg);

    // Fallback candidates for remoteJid: Uazapi sometimes uses 'chat' or 'sender'
    const remoteJid = extractString(
      msg.chatid ||
        msg.sender_pn ||
        msg.remoteJid ||
        msg.jid ||
        data.wa_chatid ||
        data.chatid ||
        data.chat?.wa_chatid ||
        data.chat?.chatid ||
        key.remoteJid ||
        data.remoteJid ||
        data.chat ||
        data.sender ||
        data.from ||
        data.JID ||
        data.jid ||
        data.event?.Chat ||
        data.event?.Sender ||
        data.event?.remoteJid ||
        msg.remoteJid ||
        msg.chat ||
        msg.sender ||
        msg.JID ||
        msg.jid ||
        "",
    );

    // Fallback candidates for pushName
    const pushName = extractString(
      msg.pushName ||
        msg.message?.senderName ||
        msg.message?.pushName ||
        data.chat?.name ||
        data.pushName ||
        data.name ||
        data.senderName ||
        "",
    );

    // Fallback candidates for messageId
    const messageId = extractString(
      key.id ||
        msg.message?.id ||
        msg.message?.messageid ||
        msg.message?.messageId ||
        data.messageId ||
        data.id ||
        msg.id ||
        msg.messageid ||
        "",
    );

    // Fallback for content: Uazapi sometimes flattens the message text or nests it differently
    const rawContent = msg.message?.conversation ||
      msg.message?.extendedTextMessage?.text ||
      msg.message?.content ||
      msg.message?.text ||
      msg.message?.body ||
      msg.message?.imageMessage?.caption ||
      msg.message?.videoMessage?.caption ||
      msg.message?.documentMessage?.caption ||
      (typeof msg.message === "string" ? msg.message : null) ||
      (typeof data.message === "string" ? data.message : null) ||
      data.content ||
      data.text ||
      data.body ||
      msg.body ||
      msg.text ||
      msg.content ||
      (typeof data.content === "object" && data.content?.text
        ? data.content.text
        : null) ||
      "";

    // If rawContent is (or looks like) a wrapped object {text, contextInfo, ...}, unwrap to text
    const unwrapText = (val: any): string => {
      if (val == null) return "";
      if (typeof val === "string") {
        const t = val.trim();
        if (t.startsWith("{") && t.includes('"text"')) {
          try {
            const parsed = JSON.parse(t);
            if (
              parsed && typeof parsed === "object" &&
              typeof parsed.text === "string"
            ) {
              return parsed.text;
            }
          } catch (_) { /* not JSON, keep raw */ }
        }
        return val;
      }
      if (typeof val === "object") {
        if (typeof val.text === "string") return val.text;
        if (typeof val.body === "string") return val.body;
        if (typeof val.caption === "string") return val.caption;
        return JSON.stringify(val);
      }
      return String(val);
    };
    const content = unwrapText(rawContent);

    // Fallback labels for media if no text content
    const mediaContent = content || (
      media?.type === "audio"
        ? "[áudio]"
        : media?.type === "image"
        ? "[imagem]"
        : media?.type === "video"
        ? "[vídeo]"
        : media?.type === "document"
        ? "[documento]"
        : ""
    );

    return {
      kind: "message",
      instance,
      fromMe: key.fromMe === true ||
        data.fromMe === true ||
        msg.fromMe === true ||
        msg.IsFromMe === true ||
        data.isFromMe === true ||
        data.IsFromMe === true ||
        (data.event && data.event.IsFromMe === true) ||
        (msg.key && msg.key.fromMe === true) ||
        (data.message && data.message.fromMe === true) ||
        (msg.message && msg.message.fromMe === true) ||
        data.is_from_me === true ||
        data.from_me === true ||
        data.Direction === "outbound" ||
        data.direction === "outbound" ||
        data.sender_type === "bot",
      senderType: data.sender_type || (key.fromMe ? "bot" : "visitor"),
      direction: data.direction || data.Direction ||
        (key.fromMe ? "outbound" : "inbound"),
      remoteJid,
      pushName,
      messageId,
      content: mediaContent,
      media,
      contextInfo,
      createdAt: Number(
        msg.messageTimestamp || data.messageTimestamp || data.timestamp ||
          Math.floor(Date.now() / 1000),
      ),
      referral,
      buttonId: extractString(
        msg.buttonOrListid || msg.message?.buttonOrListid || data.buttonOrListid ||
          msg.message?.buttonsResponseMessage?.selectedButtonId ||
          msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
          msg.message?.selectedButtonId || msg.message?.selectedID || "",
      ),
    };
  }

  // ---- Message Status (ACK) events ----
  if (
    event === "messages.update" || event === "MESSAGES_UPDATE" ||
    event === "MessageStatus" || event === "message_status"
  ) {
    const statusData = data.status || data;
    const messageId = extractString(statusData.id || statusData.messageId || statusData.key?.id || "");
    const status = statusData.status || statusData.state || "";
    const ack = typeof status === "number" ? status : (
      status === "delivered" ? 3 : (status === "read" ? 4 : (status === "sent" ? 2 : 0))
    );

    if (messageId && ack > 0) {
      return {
        kind: "ack" as any,
        instance,
        messageId,
        messageIds: [messageId],
        ack,
        remoteJid: extractString(statusData.remoteJid || statusData.key?.remoteJid || statusData.participant || ""),
      } as any;
    }
  }

  // ---- FASE 28: UazAPI receipt ACKs (Type: Delivered/Read + MessageIDs[]) ----
  // whatsmeow-style receipts chegam com um array de IDs por evento. Detecção
  // por shape (MessageIDs[] + Type) porque o nome do evento varia entre
  // versões (ReadReceipt / Receipt / messages_update).
  {
    const receiptData = data.event && typeof data.event === "object" ? data.event : data;
    const rawIds = receiptData?.MessageIDs || receiptData?.messageIds || receiptData?.messageIDs;
    if (Array.isArray(rawIds) && rawIds.length > 0) {
      const receiptType = String(receiptData.Type ?? receiptData.type ?? "").toLowerCase();
      // whatsmeow usa Type "" para delivered; UazAPI manda "Delivered"/"Read".
      const ack = receiptType === "read" || receiptType === "readself" || receiptType === "played"
        ? 4
        : receiptType === "delivered" || receiptType === ""
        ? 3
        : 0;
      if (ack > 0) {
        const messageIds = rawIds
          .map((id: unknown) => normalizePureMessageId(id))
          .filter(Boolean);
        if (messageIds.length > 0) {
          return {
            kind: "ack" as any,
            instance,
            messageId: messageIds[0],
            messageIds,
            ack,
            remoteJid: extractString(
              receiptData.Chat || receiptData.chat || receiptData.Sender || receiptData.sender || "",
            ),
          } as any;
        }
      }
    }
  }

  if (
    event === "messages.delete" || event === "MESSAGES_DELETE" ||

    event === "MessageRevoke"
  ) {
    const messageId = extractString(
      data.id || data.key?.id || data.messageId || "",
    );
    const remoteJid = extractString(
      data.remoteJid || data.key?.remoteJid || data.chat || "",
    );
    if (messageId) {
      return { kind: "message_delete", instance, messageId, remoteJid };
    }
  }

  if (
    event === "connection.update" || event === "CONNECTION_UPDATE" ||
    event === "connection" || event === "INSTANCE_UPDATE" ||
    event === "Connected" || event === "Disconnected" || event === "LoggedOut"
  ) {
    let state = data.state || data.status || data.connectionStatus || "";
    
    // Explicit events from Uazapi
    if (event === "Connected") state = "open";
    if (event === "Disconnected") state = "close";
    if (event === "LoggedOut") state = "logged_out";

    const isOpen = state === "open" || state === "connected" ||
      state === "CONNECTED" || state === "OPEN" || state === "online";
    const isConnecting = state === "connecting" || state === "CONNECTING";
    
    const finalState = isOpen ? "open" : isConnecting ? "connecting" : (state || "close");

    return {
      kind: "connection",
      instance,
      state: finalState as any,
      phone: data.wuid || data.number || data.phoneNumber || data.jid,
    };
  }

  if (
    event === "qrcode.updated" || event === "QRCODE_UPDATED" ||
    event === "qrcode" || event === "QRCODE"
  ) {
    const qrRaw = data.qrcode?.base64 || data.qrcode?.code || data.base64 ||
      data.code || data.qrcode || data.qr;
    return { kind: "qrcode", instance, qr: normalizeQrString(qrRaw) || "" };
  }

  // ---- UazAPI events ----
  // Message / SendMessage payloads carry whatsmeow Info + Message structures.
  if (event === "Message" || event === "SendMessage") {
    const info = data.Info || data.info || {};
    const message = data.Message || data.message || {};
    const sender: string = info.Sender || info.sender || info.RemoteJid || "";
    const rawRemoteJid: string = info.Chat || info.RemoteJid || sender || "";
    const fromMe: boolean =
      !!(info.IsFromMe ?? info.isFromMe ?? event === "SendMessage");

    // Resolver JID @lid → JID @s.whatsapp.net (telefone real) quando whatsmeow envia o "Alt".
    // Em fromMe, o destino real (telefone) vem em RecipientAlt/RecipientPn/ChatAlt.
    // Em inbound, o sender real vem em SenderAlt/SenderPn.
    const altJidCandidates = fromMe
      ? [
        info.RecipientAlt,
        info.RecipientPn,
        info.ChatAlt,
        info.recipientAlt,
        info.recipientPn,
        info.chatAlt,
      ]
      : [info.SenderAlt, info.SenderPn, info.senderAlt, info.senderPn];
    const altPhoneJid = altJidCandidates.find(
      (j: any) => typeof j === "string" && j.includes("@s.whatsapp.net"),
    ) as string | undefined;

    // Preferimos o JID telefônico real; mantemos o LID como referência separada.
    const remoteJid = altPhoneJid || rawRemoteJid;
    const lidJid = rawRemoteJid.includes("@lid")
      ? rawRemoteJid
      : (altJidCandidates.find((j: any) =>
        typeof j === "string" && j.includes("@lid")
      ) as string | undefined);

    const content = message.conversation ||
      message.extendedTextMessage?.text ||
      message.imageMessage?.caption ||
      message.videoMessage?.caption ||
      (message.audioMessage ? "[áudio]" : "") ||
      (message.imageMessage ? "[imagem]" : "") ||
      (message.videoMessage ? "[vídeo]" : "") ||
      (message.documentMessage ? "[documento]" : "") ||
      "";

    const media = extractMedia(message);
    const contextInfo = message.contextInfo || data.contextInfo;

    return {
      kind: "message",
      instance,
      fromMe,
      remoteJid,
      lidJid,
      pushName: info.PushName || info.pushName || "",
      messageId: info.ID || info.id || "",
      content,
      media,
      contextInfo,
      referral,
    };


  }

  if (event === "Connected" || event === "PairSuccess") {
    return {
      kind: "connection",
      instance,
      state: "open",
      phone: data.JID || data.jid,
    };
  }
  if (event === "LoggedOut" || event === "Disconnected") {
    return { kind: "connection", instance, state: "close" };
  }
  if (event === "QRCode" || event === "QR" || event === "QRCodeUpdated") {
    // UazAPI can deliver the QR in many shapes. Walk the payload and pick
    // the first usable string. Accept BOTH a base64 PNG (data:image/...) and
    // the raw whatsmeow pairing string (e.g. "2@xyz,abc==,def==,1") — the
    // frontend renders raw strings via api.qrserver.com and base64 directly.
    const candidates = [
      data.QRCode,
      data.qrcode,
      data.qr,
      data.Qr,
      data.code,
      data.Code,
      data.base64,
      data.Base64,
      data?.qrcode?.base64,
      data?.qrcode?.code,
      data?.QRCode?.Base64,
      data?.QRCode?.Code,
      data?.data?.qrcode,
      data?.data?.base64,
      data?.data?.code,
      payload.QRCode,
      payload.qrcode,
      payload.qr,
      payload.code,
      payload.base64,
    ];
    let qr = "";
    for (const c of candidates) {
      const normalizedQr = normalizeQrString(c);
      if (normalizedQr) {
        qr = normalizedQr;
        break;
      }
    }
    if (!qr) {
      try {
        console.warn(
          "[uazapi-webhook] QRCode event sem QR extraível — payload:",
          JSON.stringify(payload).slice(0, 2000),
        );
      } catch { /* ignore */ }
    }
    return { kind: "qrcode", instance, qr };
  }

  return { kind: "unknown", instance, event };
}

// ---------- Multimodal helpers ----------------------------------------------
// Helper: convert array-of-ints (whatsmeow JSON) OR base64 string to base64.
function toBase64(value: any): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") {
    // Accept raw base64 and data URLs returned by some UazAPI builds.
    return value.includes(",") ? value.split(",", 2)[1] : value;
  }
  if (Array.isArray(value)) {
    return bytesToBase64(new Uint8Array(value));
  }
  if (value instanceof Uint8Array) {
    return bytesToBase64(value);
  }
  if (Array.isArray(value?.data)) {
    return bytesToBase64(new Uint8Array(value.data));
  }
  return undefined;
}

// Magic-byte sniffer: returns true if the buffer looks like a valid decrypted
// audio/image format (OggS, JPEG, PNG, WebP, MP3, etc.). Used to refuse
// passing still-encrypted WhatsApp blobs to OpenAI.
function looksDecrypted(b64: string): boolean {
  if (!b64 || b64.length < 16) return false;
  try {
    const head = atob(b64.slice(0, 32));
    const bytes = new Uint8Array(head.length);
    for (let i = 0; i < head.length; i++) bytes[i] = head.charCodeAt(i);
    const ascii = (i: number, n: number) =>
      String.fromCharCode(...Array.from(bytes.subarray(i, i + n)));
    // Images
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return true; // JPEG
    }
    if (
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) return true; // PNG
    if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return true;
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return true;
    // Audio
    if (ascii(0, 4) === "OggS") return true;
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return true;
    if (ascii(0, 4) === "fLaC") return true;
    if (ascii(0, 3) === "ID3") return true;
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return true; // MP3 sync
    if (ascii(4, 4) === "ftyp") return true; // M4A/MP4
    if (
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    ) return true; // WebM
    // Documents
    if (
      bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 &&
      bytes[3] === 0x46
    ) return true; // PDF
    return false;
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function bytesFromAny(value: any): Uint8Array | null {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    return new Uint8Array(value.map((n) => Number(n) & 0xff));
  }
  if (Array.isArray(value?.data)) {
    return new Uint8Array(value.data.map((n: any) => Number(n) & 0xff));
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
      const bin = atob(padded.includes(",") ? padded.split(",", 2)[1] : padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

function pickRaw(rawMessage: any, ...names: string[]): any {
  for (const name of names) {
    const v = rawMessage?.[name] ??
      rawMessage?.[name.charAt(0).toUpperCase() + name.slice(1)] ??
      rawMessage?.[name.toUpperCase()];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

async function decryptWhatsAppMedia(
  rawMessage: any,
  mediaType?: string,
): Promise<{ base64: string; mime?: string } | null> {
  if (!rawMessage) return null;

  const mediaKey = bytesFromAny(pickRaw(rawMessage, "mediaKey"));
  const directPath = String(pickRaw(rawMessage, "directPath") || "").trim();
  const url = String(pickRaw(rawMessage, "url") || "").trim();
  const mediaUrl = url ||
    (directPath
      ? `https://mmg.whatsapp.net${
        directPath.startsWith("/") ? directPath : `/${directPath}`
      }`
      : "");
  if (!mediaKey || !mediaUrl) {
    console.warn(
      `[uazapi-webhook] local media decrypt skipped: mediaKey=${!!mediaKey} mediaUrl=${!!mediaUrl} rawKeys=${
        Object.keys(rawMessage || {}).slice(0, 20).join(",")
      }`,
    );
    return null;
  }

  const encryptedResp = await fetch(mediaUrl);
  if (!encryptedResp.ok) {
    console.warn(
      `[uazapi-webhook] local media fetch failed: ${encryptedResp.status}`,
    );
    return null;
  }
  const encrypted = new Uint8Array(await encryptedResp.arrayBuffer());
  if (encrypted.byteLength <= 16) return null;

  const infoByType: Record<string, string> = {
    image: "WhatsApp Image Keys",
    audio: "WhatsApp Audio Keys",
    video: "WhatsApp Video Keys",
    document: "WhatsApp Document Keys",
    sticker: "WhatsApp Image Keys",
  };
  const infos = Array.from(
    new Set([
      mediaType ? infoByType[mediaType] : null,
      "WhatsApp Image Keys",
      "WhatsApp Audio Keys",
      "WhatsApp Video Keys",
      "WhatsApp Document Keys",
    ].filter(Boolean) as string[]),
  );

  for (const info of infos) {
    try {
      const keyMaterial = await crypto.subtle.importKey(
        "raw",
        mediaKey,
        "HKDF",
        false,
        ["deriveBits"],
      );
      const expanded = new Uint8Array(
        await crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: new Uint8Array(32),
            info: new TextEncoder().encode(info),
          },
          keyMaterial,
          112 * 8,
        ),
      );
      const iv = expanded.slice(0, 16);
      const cipherKey = expanded.slice(16, 48);
      const macKey = expanded.slice(48, 80);
      const ciphertext = encrypted.slice(0, encrypted.byteLength - 10);
      const mac = encrypted.slice(encrypted.byteLength - 10);
      const hmacKey = await crypto.subtle.importKey(
        "raw",
        macKey,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const checkPayload = new Uint8Array(
        iv.byteLength + ciphertext.byteLength,
      );
      checkPayload.set(iv, 0);
      checkPayload.set(ciphertext, iv.byteLength);
      const digest = new Uint8Array(
        await crypto.subtle.sign("HMAC", hmacKey, checkPayload),
      );
      const macOk = mac.every((b, i) => b === digest[i]);
      if (!macOk) continue;

      const aesKey = await crypto.subtle.importKey(
        "raw",
        cipherKey,
        { name: "AES-CBC" },
        false,
        ["decrypt"],
      );
      const clear = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-CBC", iv },
          aesKey,
          ciphertext,
        ),
      );
      const b64 = bytesToBase64(clear);
      if (looksDecrypted(b64)) {
        const mime = pickRaw(rawMessage, "mimetype") || undefined;
        console.log(
          `[uazapi-webhook] ✅ media decrypted locally (${info}, ${b64.length} chars b64, mime=${mime})`,
        );
        return { base64: b64, mime };
      }
    } catch (e) {
      console.warn(
        `[uazapi-webhook] local decrypt attempt failed (${info}):`,
        (e as any)?.message || String(e),
      );
    }
  }

  console.warn(
    "[uazapi-webhook] local media decrypt failed for all key derivations",
  );
  return null;
}

// Try to download decrypted media bytes from UazAPI.
// WhatsApp media is end-to-end encrypted: providers MUST decrypt using the
// per-message mediaKey. We try, in order:
//   1. /chat/getBase64FromMediaMessage (UazAPI canonical, decrypts)
//   2. /chat/getBase64                 (alias on some installs)
//   3. /message/downloadMedia          (newer UazAPI alias)
//   4. /message/downloadAudio | /message/downloadImage  (typed endpoints)
//   5. /message/downloadimage          (legacy lowercase used previously)
// After download, we validate the magic bytes — if the blob still looks
// encrypted (e.g. starts with `e0eeb612...`), we reject and try the next.
async function downloadMediaBase64(
  evoUrl: string,
  apikeys: string[],
  rawMessage: any,
  fallbackMessageId?: string,
  mediaType?: "audio" | "image" | "video" | "document" | "sticker",
  remoteJid?: string,
  instanceNameOrId?: string,
  instanceUuid?: string,
): Promise<{ base64: string; mime?: string } | null> {
  const keys = Array.from(
    new Set(apikeys.map((k) => String(k || "").trim()).filter(Boolean)),
  );
  const local = await decryptWhatsAppMedia(rawMessage, mediaType);
  if (local) return local;
  if (!evoUrl || keys.length === 0) return null;

  type Attempt = { path: string; body: any; headers?: Record<string, string> };
  const attempts: Attempt[] = [];

  // 0. If we have a direct URL, try it first with authentication headers.
  const directUrl = String(pickRaw(rawMessage, "url") || "").trim();
  if (directUrl && directUrl.startsWith("http")) {
    attempts.push({ path: directUrl, body: null });
  }

  // Build the payload UazAPI expects (DownloadImageStruct).
  const fields = [
    "mediaKey",
    "directPath",
    "fileEncSHA256",
    "fileSHA256",
    "fileLength",
    "mimetype",
    "url",
  ];
  const mediaPayload: Record<string, any> = {};
  if (rawMessage) {
    for (const f of fields) {
      const v = rawMessage[f] ??
        rawMessage[f.charAt(0).toUpperCase() + f.slice(1)];
      if (v !== undefined && v !== null) mediaPayload[f] = v;
    }
  }

  // Build the standard whatsmeow message envelope used by /chat/getBase64FromMediaMessage.
  const messageKey = fallbackMessageId
    ? { id: fallbackMessageId, remoteJid: remoteJid || "", fromMe: false }
    : null;
  const messageEnvelope = rawMessage
    ? {
      key: messageKey,
      message: mediaType === "audio"
        ? { audioMessage: rawMessage }
        : mediaType === "image"
        ? { imageMessage: rawMessage }
        : mediaType === "document"
        ? { documentMessage: rawMessage }
        : { mediaMessage: rawMessage },
    }
    : (messageKey ? { key: messageKey } : null);

  const instanceCandidates = Array.from(
    new Set([instanceNameOrId, instanceUuid].filter(Boolean).map(String)),
  );

  // 1+2: canonical decrypting endpoints (need full message envelope)
  if (messageEnvelope) {
    for (const inst of instanceCandidates) {
      const encoded = encodeURIComponent(inst);
      attempts.push({
        path: `/chat/getBase64FromMediaMessage/${encoded}`,
        body: { message: messageEnvelope, convertToMp4: false },
      });
      if (fallbackMessageId) {
        attempts.push({
          path: `/chat/getBase64FromMediaMessage/${encoded}`,
          body: { message: { key: messageKey }, convertToMp4: false },
        });
      }
    }
    attempts.push({
      path: "/chat/getBase64FromMediaMessage",
      body: { message: messageEnvelope, convertToMp4: false },
    });
    if (fallbackMessageId) {
      attempts.push({
        path: "/chat/getBase64FromMediaMessage",
        body: { message: { key: messageKey }, convertToMp4: false },
      });
    }
    attempts.push({
      path: "/chat/getBase64",
      body: { message: messageEnvelope },
    });
  }

  // 3: newer UazAPI alias accepting the raw media object
  if (Object.keys(mediaPayload).length > 0) {
    attempts.push({ path: "/message/downloadMedia", body: mediaPayload });
    // 4: typed endpoints (preferred for audio/image specifically)
    if (mediaType === "audio") {
      attempts.push({ path: "/message/downloadAudio", body: mediaPayload });
    } else if (mediaType === "image") {
      attempts.push({ path: "/message/downloadImage", body: mediaPayload });
    } else if (mediaType === "document") {
      attempts.push({ path: "/message/downloadDocument", body: mediaPayload });
    }
    // 5: legacy lowercase (was used before — kept as last resort)
    attempts.push({ path: "/message/downloadimage", body: mediaPayload });
    // 6: Uazapi specifics
    attempts.push({ path: "/message/download", body: mediaPayload });
    attempts.push({ path: "/chat/download", body: mediaPayload });
    for (const inst of instanceCandidates) {
      const encoded = encodeURIComponent(inst);
      attempts.push({
        path: `/message/download/${encoded}`,
        body: mediaPayload,
      });
    }
  }

  for (const a of attempts) {
    for (const apikey of keys) {
      try {
        const isDirectUrl = a.path.startsWith("http");
        const fetchUrl = isDirectUrl ? a.path : `${evoUrl}${a.path}`;

        const res = await fetch(fetchUrl, {
          method: isDirectUrl ? "GET" : "POST",
          headers: {
            "Content-Type": "application/json",
            apikey,
            "token": apikey,
            "Authorization": `Bearer ${apikey}`,
            "instanceId": instanceUuid || instanceNameOrId || "",
            "instanceName": instanceNameOrId || "",
            ...(instanceUuid ? { "instance-id": instanceUuid } : {}),
            ...(instanceNameOrId ? { "instance": instanceNameOrId } : {}),
            ...(a.headers || {}),
          },
          body: isDirectUrl ? undefined : JSON.stringify(a.body),
        });
        if (!res.ok) {
          const t = await res.text().catch(() => "");
          if (!isDirectUrl) {
            console.warn(
              `[uazapi-webhook] ${a.path} failed: ${res.status} ${
                t.slice(0, 200)
              } (instance: ${instanceNameOrId})`,
            );
          }
          continue;
        }
        const contentType = res.headers.get("content-type") || "";
        let b64 = "";
        let mime = "";

        if (contentType.includes("application/json")) {
          const data = await res.json().catch(() => null);
          const candidate = data?.data?.base64 || data?.data?.image ||
            data?.data?.file || data?.data?.media ||
            data?.base64 || data?.Base64 || data?.image || data?.file ||
            data?.body || data?.media ||
            (typeof data === "string" ? data : null);
          b64 = toBase64(candidate) || "";
          mime = data?.mimetype || data?.Mimetype || data?.mime ||
            (rawMessage?.mimetype) || undefined;
        } else {
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          if (bytes.length > 50) {
            b64 = encodeBase64(bytes);
            mime = contentType || (rawMessage?.mimetype) || undefined;
          }
        }

        if (!b64 || b64.length < 50) {
          console.warn(
            `[uazapi-webhook] ${a.path}: no usable base64 (content-type=${contentType})`,
          );
          continue;
        }

        // VALIDATE: are the bytes actually decrypted?
        if (!looksDecrypted(b64)) {
          console.warn(
            `[uazapi-webhook] ${a.path}: bytes look ENCRYPTED; trying next endpoint`,
          );
          continue;
        }

        console.log(
          `[uazapi-webhook] ✅ media downloaded via ${a.path} (${b64.length} chars b64, mime=${mime})`,
        );
        return { base64: b64, mime };
      } catch (e) {
        console.warn(
          `[uazapi-webhook] ${a.path} exception:`,
          (e as any)?.message,
        );
      }
    }
  }

  console.error("[uazapi-webhook] all media download attempts failed");
  return null;
}

// Decode base64 → Uint8Array (chunked, safe for large media).
function base64ToUint8(b64: string): Uint8Array {
  const cleaned = b64.includes(",") ? b64.split(",", 2)[1] : b64;
  const bin = atob(cleaned);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Map a mime type to a sensible file extension for storage paths.
function extFromMime(mime?: string, fallback = "bin"): string {
  if (!mime) return fallback;
  const m = mime.toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("wav")) return "wav";
  if (m.includes("m4a") || m.includes("mp4a")) return "m4a";
  if (m.includes("mp4")) return "mp4";
  if (m.includes("webm")) return "webm";
  if (m.includes("pdf")) return "pdf";
  if (m.includes("msword")) return "doc";
  if (m.includes("officedocument.wordprocessingml")) return "docx";
  if (m.includes("ms-excel")) return "xls";
  if (m.includes("officedocument.spreadsheetml")) return "xlsx";
  if (m.includes("zip")) return "zip";
  return fallback;
}

// Upload decrypted inbound media bytes to the public `chat-media` bucket
// and return the public URL. The webhook is reentrant — same messageId always
// maps to the same path so duplicates upsert harmlessly.
async function uploadInboundMediaToStorage(
  supabase: any,
  organizationId: string,
  conversationId: string,
  messageId: string | undefined,
  bytes: Uint8Array,
  mime: string,
  filename?: string | null,
): Promise<string | null> {
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const safeName = (filename || "").replace(/[^\w.\-]+/g, "_").slice(0, 80);
    const ext = extFromMime(
      mime,
      safeName.includes(".") ? safeName.split(".").pop()! : "bin",
    );
    const baseId = (messageId || crypto.randomUUID()).replace(
      /[^a-zA-Z0-9_-]+/g,
      "_",
    );
    const finalName = safeName ? `${baseId}-${safeName}` : `${baseId}.${ext}`;
    const path =
      `whatsapp-inbound/${organizationId}/${conversationId}/${finalName}`;
    const ab = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(ab).set(bytes);
    const { error } = await supabase.storage
      .from("chat-media")
      .upload(path, ab, {
        contentType: mime || "application/octet-stream",
        upsert: true,
      });
    if (error) {
      console.warn("[uazapi-webhook] storage upload failed:", error.message);
      return null;
    }
    const publicUrl =
      `${supabaseUrl}/storage/v1/object/public/chat-media/${path}`;
    console.log(
      `[uazapi-webhook] ✅ media uploaded to storage (${bytes.byteLength}B, ${mime}) → ${path}`,
    );
    return publicUrl;
  } catch (e: any) {
    console.warn(
      "[uazapi-webhook] storage upload exception:",
      e?.message || String(e),
    );
    return null;
  }
}

// Calls the process-media-message edge function (Whisper for audio, GPT-4o-mini for images).
// Returns the textual representation that should become the message content.
async function processMediaToText(
  supabaseUrl: string,
  serviceKey: string,
  payload: {
    kind: "audio" | "image" | "document";
    base64?: string;
    url?: string;
    mime?: string;
    caption?: string;
    filename?: string;
    organization_id?: string;
  },
): Promise<string | null> {
  const MAX_ATTEMPTS = 3;
  const BACKOFF_MS = [0, 1500, 4000];
  const TIMEOUT_MS = 45_000;

  const sizeHint =
    typeof payload.base64 === "string" ? Math.floor(payload.base64.length * 0.75) : undefined;
  const ctx = {
    kind: payload.kind,
    mime: payload.mime || null,
    filename: (payload as any).filename || null,
    size: sizeHint,
    has_url: !!payload.url,
    has_base64: !!payload.base64,
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (BACKOFF_MS[attempt - 1] > 0) {
      await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt - 1]));
    }
    try {
      const res = await fetch(
        `${supabaseUrl}/functions/v1/process-media-message`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${serviceKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        console.warn(
          `[uazapi-webhook] process-media-message FAIL attempt=${attempt}/${MAX_ATTEMPTS}`,
          JSON.stringify({
            http_status: res.status,
            body_preview: JSON.stringify(data)?.slice(0, 300) || null,
            ...ctx,
          }),
        );
        continue;
      }
      const text = String(data.text || "").trim();
      if (!text) {
        console.warn(
          `[uazapi-webhook] process-media-message EMPTY_TEXT attempt=${attempt}/${MAX_ATTEMPTS}`,
          JSON.stringify(ctx),
        );
        continue;
      }
      if (attempt > 1) {
        console.log(
          `[uazapi-webhook] process-media-message OK_ON_RETRY attempt=${attempt}/${MAX_ATTEMPTS}`,
          JSON.stringify({ ...ctx, text_len: text.length }),
        );
      }
      return text;
    } catch (e: any) {
      console.warn(
        `[uazapi-webhook] process-media-message EXCEPTION attempt=${attempt}/${MAX_ATTEMPTS}`,
        JSON.stringify({
          exception_name: e?.name || null,
          exception_message: e?.message || String(e),
          ...ctx,
        }),
      );
    }
  }

  console.error(
    `[uazapi-webhook] process-media-message GIVE_UP after ${MAX_ATTEMPTS} attempts — falling back to placeholder`,
    JSON.stringify(ctx),
  );
  return null;
}

async function classifyAnswer(
  promptTemplate: string,
  resolvedText: string,
  imageUrl: string,
  organization_id: string,
  replaceVars: (txt: any) => any,
): Promise<"sim" | "nao"> {
  try {
    const finalPrompt = replaceVars(promptTemplate)
      .replace(/{{variavel}}/g, resolvedText)
      .replace(/{{variable}}/g, resolvedText)
      .replace(/{{input}}/g, resolvedText);

    console.log("[uazapi-webhook] pergunta_ai_prompt_final:", finalPrompt);

    // Resolve the AI provider
    let aiApiKey = Deno.env.get("LOVABLE_API_KEY") || "";
    let aiUrl = "https://ai.gateway.lovable.dev/v1/chat/completions";
    let aiModel = "openai/gpt-4o-mini";

    try {
      // FIX: "chat" is not a valid capability in ai-credentials.ts, using "agent_chat"
      const resolved = await resolveAIProvider(organization_id, "agent_chat");
      aiApiKey = resolved.apiKey;
      const isOpenAI = aiApiKey.startsWith("sk-");
      aiUrl = isOpenAI ? "https://api.openai.com/v1/chat/completions" : aiUrl;
      aiModel = resolved.model || aiModel;
    } catch (e) {
      console.warn(
        "[uazapi-webhook] classifyAnswer: resolveAIProvider failed",
        e,
      );
      console.log(
        "[uazapi-webhook] pergunta_ai_error:",
        e.message || String(e),
      );
    }

    const messages: any[] = [];
    if (imageUrl) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: finalPrompt },
          { type: "image_url", image_url: { url: imageUrl } },
        ],
      });
      if (!aiModel.includes("gpt-4o") && !aiModel.includes("vision")) {
        aiModel = "openai/gpt-4o-mini";
      }
    } else {
      messages.push({ role: "user", content: finalPrompt });
    }

    const isGPT5 = aiModel.startsWith("gpt-5") || aiModel.includes("/gpt-5");

    const requestBody: any = {
      model: aiModel,
      messages: messages,
    };

    if (!isGPT5) {
      requestBody.temperature = 0;
    }

    console.log("[uazapi-webhook] pergunta_ai_openai_request:", {
      provider: aiUrl.includes("openai.com") ? "openai" : "lovable",
      model: aiModel,
      temperature: isGPT5 ? undefined : 0,
      max_tokens: null, // Not explicitly set
    });

    console.log(
      "[uazapi-webhook] pergunta_ai_openai_request_final:",
      JSON.stringify(requestBody, null, 2),
    );

    const aiResp = await fetch(aiUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${aiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });

    if (aiResp.ok) {
      const aiData = await aiResp.json();
      const rawResult = (aiData.choices[0].message.content || "").trim();
      console.log(
        "[uazapi-webhook] pergunta_ai_openai_raw_response:",
        rawResult,
      );

      const normalizedResult = rawResult.toLowerCase();

      const positivePatterns = ["#sim", "sim", "yes", "positive", "positivo"];
      const negativePatterns = [
        "#não",
        "#nao",
        "não",
        "nao",
        "no",
        "negative",
        "negativo",
      ];

      let classification: "sim" | "nao" = "nao";
      if (
        positivePatterns.some((p) =>
          normalizedResult === p || normalizedResult.startsWith(p + " ")
        )
      ) {
        classification = "sim";
      }

      console.log(
        "[uazapi-webhook] pergunta_ai_normalized_response:",
        classification === "sim" ? "#sim" : "#não",
      );
      return classification;
    } else {
      const errorText = await aiResp.text();
      console.error("[uazapi-webhook] classifyAnswer AI error:", errorText);
      console.log(
        "[uazapi-webhook] pergunta_ai_error:",
        `AI request failed: ${aiResp.status} ${errorText}`,
      );
      return "nao";
    }
  } catch (e) {
    console.error("[uazapi-webhook] classifyAnswer error:", e);
    console.log("[uazapi-webhook] pergunta_ai_error:", e.message || String(e));
    return "nao";
  }
}

// ============================================================================
// Facebook Pixel Conversions API Helpers
// ============================================================================

async function hashData(data: string): Promise<string> {
  const normalized = (data || "").trim().toLowerCase().replace(/\+/g, "");
  const msgUint8 = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest("SHA-256", msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendFacebookConversion(
  pixelId: string,
  accessToken: string,
  eventName: string,
  userData: {
    phone?: string;
    email?: string;
    fn?: string;
    external_id?: string;
    fbc?: string;
    fbp?: string;
    client_ip_address?: string;
    client_user_agent?: string;
    // [FASE 24] Atribuição CTWA (Meta CAPI business messaging): vão em
    // user_data em TEXTO PLANO (sem hash), conforme spec. custom_data.ctwa_clid
    // é ignorado pelo matching — por isso a atribuição parava em ~74%.
    ctwa_clid?: string;
    page_id?: string;
  },
  customData: {
    value?: number;
    currency?: string;
    campaign_id?: string;
    campaign_name?: string;
    adset_id?: string;
    adset_name?: string;
    ad_id?: string;
    ad_name?: string;
    ctwa_clid?: string;
    ad_source_id?: string;
    ad_source_type?: string;
    ad_source_url?: string;
    ad_headline?: string;
    entry_point_conversion_source?: string;
    entry_point_conversion_app?: string;
  },
  options?: {
    testEventCode?: string;
    actionSource?: string;
    eventId?: string;
    // FASE 2 — recuperação: horário REAL do evento (unix seconds), usado no
    // lugar de Date.now(). Só passado pelo caminho de recuperação; tráfego
    // normal continua usando o horário atual (comportamento inalterado).
    eventTimeUnixSeconds?: number;
  },
) {
  const url =
    `https://graph.facebook.com/v18.0/${pixelId}/events?access_token=${accessToken}`;

  const user_data: any = {};
  if (userData.phone) user_data.ph = [await hashData(userData.phone)];
  if (userData.email) user_data.em = [await hashData(userData.email)];
  if (userData.fn) user_data.fn = [await hashData(userData.fn)];
  if (userData.external_id) {
    user_data.external_id = [await hashData(userData.external_id)];
  }
  if (userData.fbc) user_data.fbc = userData.fbc;
  if (userData.fbp) user_data.fbp = userData.fbp;
  if (userData.client_ip_address) user_data.client_ip_address = userData.client_ip_address;
  if (userData.client_user_agent) user_data.client_user_agent = userData.client_user_agent;
  // [FASE 24] CTWA em user_data (plano, sem hash) — chave da atribuição
  // determinística no Gerenciador para eventos de business messaging.
  if (userData.ctwa_clid) user_data.ctwa_clid = userData.ctwa_clid;
  if (userData.page_id) user_data.page_id = userData.page_id;

  const custom_data: any = {};
  if (customData.value !== undefined) custom_data.value = customData.value;
  if (customData.currency) custom_data.currency = customData.currency;
  if (customData.campaign_id) custom_data.campaign_id = customData.campaign_id;
  if (customData.campaign_name) custom_data.campaign_name = customData.campaign_name;
  if (customData.adset_id) custom_data.adset_id = customData.adset_id;
  if (customData.adset_name) custom_data.adset_name = customData.adset_name;
  if (customData.ad_id) custom_data.ad_id = customData.ad_id;
  if (customData.ad_name) custom_data.ad_name = customData.ad_name;
  if (customData.ctwa_clid) custom_data.ctwa_clid = customData.ctwa_clid;
  if (customData.ad_source_id) custom_data.ad_source_id = customData.ad_source_id;
  if (customData.ad_source_type) custom_data.ad_source_type = customData.ad_source_type;
  if (customData.ad_source_url) custom_data.ad_source_url = customData.ad_source_url;
  if (customData.ad_headline) custom_data.ad_headline = customData.ad_headline;
  if (customData.entry_point_conversion_source) custom_data.entry_point_conversion_source = customData.entry_point_conversion_source;
  if (customData.entry_point_conversion_app) custom_data.entry_point_conversion_app = customData.entry_point_conversion_app;

  const event_id = options?.eventId || `capi_${crypto.randomUUID()}`;
  const action_source = options?.actionSource || "system_generated";
  const event_time = options?.eventTimeUnixSeconds ?? Math.floor(Date.now() / 1000);

  const eventBody: any = {
    event_name: eventName,
    event_time,
    event_id,
    action_source,
    user_data,
    custom_data,
  };
  // [FASE 24] Spec de business messaging exige o canal no nível do evento.
  if (action_source === "business_messaging") {
    eventBody.messaging_channel = "whatsapp";
  }

  const payload: any = { data: [eventBody] };

  if (options?.testEventCode) {
    payload.test_event_code = options.testEventCode;
  }

  const doPost = async (body: any) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const respText = await response.text();
    let respData: any = {};
    try {
      respData = JSON.parse(respText);
    } catch {
      respData = { raw: respText };
    }
    return { ok: response.ok, respData, respText };
  };

  try {
    const first = await doPost(payload);
    if (first.ok) {
      console.log("[facebook-pixel] Event sent:", eventName, "action_source:", action_source, "ctwa_clid:", user_data.ctwa_clid ? "yes" : "no");
      return { success: true, payload, response: first.respData };
    }
    console.error("[facebook-pixel] API error:", first.respText);

    // [FASE 24] Fallback de segurança: se o formato business_messaging for
    // rejeitado pelo Graph (ex.: ctwa_clid expirado/inválido, page_id não
    // vinculado ao dataset), reenvia UMA vez no formato legado ("chat",
    // sem ctwa/page em user_data), com o MESMO event_id — garante que a
    // compra nunca deixe de ser contabilizada por causa da atribuição.
    if (action_source === "business_messaging") {
      const legacyUserData: any = { ...user_data };
      delete legacyUserData.ctwa_clid;
      delete legacyUserData.page_id;
      const legacyPayload: any = {
        data: [{
          event_name: eventName,
          event_time,
          event_id,
          action_source: "chat",
          user_data: legacyUserData,
          custom_data,
        }],
      };
      if (options?.testEventCode) {
        legacyPayload.test_event_code = options.testEventCode;
      }
      console.warn("[facebook-pixel] business_messaging_rejected_fallback_chat", JSON.stringify({ event_id, first_error: first.respData?.error?.message || null }));
      const second = await doPost(legacyPayload);
      if (second.ok) {
        console.log("[facebook-pixel] Event sent (fallback chat):", eventName, "event_id:", event_id);
        return { success: true, payload: legacyPayload, response: { ...second.respData, fallback_used: "chat", first_error: first.respData?.error || null } };
      }
      console.error("[facebook-pixel] fallback API error:", second.respText);
      return { success: false, payload: legacyPayload, response: second.respData };
    }

    return { success: false, payload, response: first.respData };
  } catch (e) {
    console.error("[facebook-pixel] fetch exception:", e);
    return { success: false, payload, error: String(e) };
  }
}

// ─────────────────────────────────────────────────────────────────────
// AUTENTICAÇÃO INTERNA DE `resume_funnel` (hotfix/uazapi-ack-auth-isolation
// -20260828, item A). Achado da auditoria: nenhuma das 3 actions internas
// (`resume_funnel`, `execute_recovery`, `execute_silent_recovery`) tinha
// qualquer verificação de credencial — `verify_jwt:false` nesta function
// (necessário para o tráfego real da UazAPI, que não carrega JWT Supabase)
// deixava `resume_funnel` alcançável por qualquer requisição HTTP não
// autenticada, bastando um `conversationId` (não secreto — trafega em
// logs/URLs do painel) de QUALQUER organização, para forçar o bot a
// enviar uma mensagem real a um lead real fora de ordem.
// `execute_recovery`/`execute_silent_recovery` não têm nenhum chamador
// real: 0 linhas em `receipt_recovery_requests` nos últimos 30 dias
// (consulta agregada, sem PII) — só existiam para o incidente histórico
// de crédito OpenAI (2026-07-26/27), já terminal. Removidas da superfície
// aceita (o código dos dois handlers permanece abaixo, agora
// definitivamente inalcançável — não deletado nesta correção para não
// tocar lógica de recibos fora do escopo autorizado desta entrega).
//
// Os 3 chamadores reais de `resume_funnel` (`funnel-resume-cron`,
// `funnel-job-runner`, `webchat-inbox`) já enviam
// `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` hoje — confirmado
// lendo o código-fonte de cada um: nenhum dos três teve a região que monta
// esse header modificada em nenhum commit, em nenhuma branch, desde o
// commit inicial deste repositório. Nenhuma mudança é necessária nesses 3
// arquivos. `apikey` sozinho nunca autentica — só
// `Authorization: Bearer <token exato>` conta.
export function extractBearerTokenForInternalAuth(
  authorizationHeader: string | null | undefined,
): string | null {
  if (typeof authorizationHeader !== "string") return null;
  const match = /^Bearer ([^\s]+)$/.exec(authorizationHeader);
  if (!match) return null;
  const token = match[1];
  return token.length > 0 ? token : null;
}

function timingSafeEqualStringForInternalAuth(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) {
    // Ainda percorre `b` inteiro comparando contra `a` (módulo do tamanho
    // de `a`) para não vazar o tamanho de forma óbvia via contagem de
    // iterações — proteção best-effort, não uma prova formal de
    // constant-time em JS/V8. Mesmo padrão de `resolveInstanceForEvent`
    // (nenhum mecanismo novo introduzido).
    let dummy = 0;
    for (let i = 0; i < bBytes.length; i++) {
      dummy |= bBytes[i] ^ (aBytes[i % Math.max(aBytes.length, 1)] || 0);
    }
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i] ^ bBytes[i];
  return diff === 0;
}

export type ResumeFunnelInternalAuthResult = "match" | "missing" | "invalid";

/**
 * Prova, em tempo constante, que o chamador possui exatamente o
 * `SUPABASE_SERVICE_ROLE_KEY` via header `Authorization: Bearer <token>`.
 * Nunca loga o header nem o valor comparado. Ambiente sem o secret
 * configurado falha fechada (`"invalid"`, nunca autentica por omissão).
 */
export function evaluateResumeFunnelInternalAuth(
  authorizationHeader: string | null | undefined,
  expectedServiceRoleKey: string | null | undefined,
): ResumeFunnelInternalAuthResult {
  try {
    if (
      typeof expectedServiceRoleKey !== "string" ||
      expectedServiceRoleKey.length === 0
    ) {
      return "invalid";
    }
    const bearer = extractBearerTokenForInternalAuth(authorizationHeader);
    if (bearer === null) return "missing";
    return timingSafeEqualStringForInternalAuth(expectedServiceRoleKey, bearer)
      ? "match"
      : "invalid";
  } catch {
    // Nunca deixa um erro inesperado (ex.: header exótico) autenticar por
    // omissão nem derrubar o handler — falha fechada.
    return "invalid";
  }
}
// ─────────────────────────────────────────────────────────────────────

// `Deno.serve` só roda quando este arquivo é o módulo principal (mesmo
// padrão já usado em uazapi-send/index.ts) — permite importar as funções
// exportadas (resolveInstanceForEvent, redactSecrets, etc.) em testes
// unitários sem abrir uma porta de rede real no processo de teste.
export async function handleWebhookRequest(req: Request) {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceKey);

    const url = new URL(req.url);
    const queryAction = url.searchParams.get("action");
    const payload = await req.json().catch(() => ({}));
    const action = queryAction || payload.action;

    // [INTERNAL_ACTION_AUTH] Roda ANTES de qualquer leitura, lease ou
    // mutação — inclusive antes do INSERT em webhook_logs logo abaixo. O
    // tráfego externo sem `action` (UazAPI real) nunca passa por este
    // bloco. Allowlist estrita: só `resume_funnel` (autenticada abaixo)
    // passa. Qualquer outra action não vazia é rejeitada aqui,
    // incondicionalmente — inclusive `execute_recovery`,
    // `execute_silent_recovery` e `debug-insert-tracking` (removida
    // fisicamente desta correção, junto com seu helper e as 2 ocorrências
    // do branch: achado da auditoria — sem chamador legítimo, presente ou
    // histórico, e alcançável sem nenhuma autenticação; o helper inseria
    // em `lead_tracking` sem `organization_id`, e o trigger
    // `tr_propagate_lead_attribution`, ativo hoje, propaga `source` do
    // payload do cliente para `leads.source` — escrita cross-tenant real
    // dado qualquer `lead_id` existente, não hipotética. Mesmo achado e
    // mesma correção já aplicada independentemente em origin/main, commit
    // 1d2ec5a, Fase 19O).
    if (
      typeof action === "string" && action.length > 0 &&
      action !== "resume_funnel" && action !== "execute_recovery"
    ) {
      return new Response(
        JSON.stringify({ ok: false, error: "unsupported_action" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    if (action === "resume_funnel") {
      const internalAuthResult = evaluateResumeFunnelInternalAuth(
        req.headers.get("Authorization"),
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
      );
      if (internalAuthResult !== "match") {
        // Nunca loga o header, o segredo, o tamanho ou qualquer fragmento
        // — só a classificação (missing/invalid), suficiente para
        // diagnóstico sem expor nada sensível.
        console.warn(
          "[uazapi-webhook] resume_funnel internal auth rejected:",
          internalAuthResult,
        );
        return new Response(
          JSON.stringify({ ok: false, error: "unauthorized" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    // `execute_recovery` (recuperação controlada de comprovantes — incidente de
    // crédito OpenAI) é aceita SOMENTE com a mesma credencial interna de
    // serviço exigida por `resume_funnel`. `execute_silent_recovery` segue
    // bloqueada na allowlist acima.
    if (action === "execute_recovery") {
      const recoveryAuthResult = evaluateResumeFunnelInternalAuth(
        req.headers.get("Authorization"),
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
      );
      if (recoveryAuthResult !== "match") {
        console.warn(
          "[uazapi-webhook] execute_recovery internal auth rejected:",
          recoveryAuthResult,
        );
        return new Response(
          JSON.stringify({ ok: false, error: "unauthorized" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    let healthId: string | null = null;
    let norm: Normalized | null = null;

    // 1. RAW WEBHOOK LOG FIRST (PERSISTÊNCIA BRUTA)
    console.log('[UAZAPI_INBOUND_RAW_PAYLOAD]', JSON.stringify(redactSecrets(payload)).slice(0, 5000));
    let logRecordId: string | null = null;
    try {
      const rawEventType = payload.event || payload.type || payload.Event || payload.EventType || "unknown";
      const rawInstanceName = extractInstance(payload);
      const rawMessageId = payload.data?.key?.id || payload.messageId || payload.id;
      const rawPhone = payload.data?.key?.remoteJid || payload.remoteJid || payload.phone || payload.chatid;

      // organization_id NUNCA é confiado a partir do payload externo — só é
      // preenchido depois que resolveInstanceForEvent resolver a instância
      // com sucesso (ver bloco de resolução mais abaixo). payload.organization_id,
      // quando presente, só serve como sinal de divergência (organization_mismatch),
      // nunca como fonte de identidade gravada aqui.
      const { data: logData, error: logError } = await supabase.from("webhook_logs").insert({
        request_id: crypto.randomUUID(),
        event_type: typeof rawEventType === 'string' ? rawEventType : JSON.stringify(rawEventType),
        instance_name: String(rawInstanceName || ""),
        // raw_payload: payload, // Skip full payload initially for I/O efficiency
        raw_payload: { summary: "received" },
        phone: rawPhone ? String(rawPhone).split("@")[0] : null,
        messageid: rawMessageId ? String(rawMessageId) : null,
        processing_status: 'received',
        organization_id: null
      }).select("id").single();


      if (logError) {
        console.error("[uazapi-webhook] CRITICAL: Failed to save raw webhook log:", logError);
      } else {
        logRecordId = logData.id;
      }
    } catch (e) {
      console.error("[uazapi-webhook] Exception saving raw log:", e);
    }

    healthId = await logWebhookHealth(supabase, {
      raw_payload: payload,
      webhook_received: true,
      connection_id: extractInstance(payload),
      message_id: payload.data?.key?.id || payload.messageId || payload.id,
      message_type: payload.event || payload.type
    });

    // ============================================================
    // ACTION: execute_recovery — FASE 2 (recuperação controlada do
    // incidente de crédito OpenAI, 2026-07-26/27). NÃO usado pelo tráfego
    // normal. Só aceita `recoveryId`; toda a identidade real (message_id
    // original, conversationId, mídia, bloco esperado) é carregada do
    // banco (receipt_recovery_requests), nunca confiada ao payload
    // externo. Reivindicação atômica via UPDATE...WHERE status='pending'
    // impede que duas chamadas concorrentes (cron + manual, ou dois
    // disparos manuais) processem o mesmo caso.
    // ============================================================
    if (action === "execute_recovery" && (payload as any).recoveryId) {
      const recoveryId = (payload as any).recoveryId;
      console.log("[uazapi-webhook] action: execute_recovery for", recoveryId);

      // 1) Reivindicação atômica — compare-and-set real via UPDATE...WHERE.
      //    Se outra chamada já reivindicou, updated retorna 0 linhas.
      const { data: claimed, error: claimErr } = await supabase
        .from("receipt_recovery_requests")
        .update({ status: "claimed", claimed_at: new Date().toISOString() })
        .eq("id", recoveryId)
        .eq("status", "pending")
        .select("*")
        .maybeSingle();

      if (claimErr || !claimed) {
        return new Response(
          JSON.stringify({
            ok: true,
            skipped: "already_claimed_or_not_pending",
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // FASE 2.1 — lease compartilhado por conversa (migration
      // 20260727141449): o mesmo mecanismo que funnel-resume-cron e
      // resume_funnel manual usam. Se o cron já detém o lease desta
      // conversa neste exato momento, esta chamada recua sem tocar em
      // nada (devolve a linha de recovery para 'pending' — pode ser
      // retentada depois).
      const { data: leaseToken } = await supabase.rpc("acquire_conversation_lease", {
        p_conversation_id: (claimed as any).conversation_id,
        p_owner: "recovery",
        p_lease_seconds: 600,
      });
      if (!leaseToken) {
        await supabase.from("receipt_recovery_requests").update({
          status: "pending",
          claimed_at: null,
        }).eq("id", recoveryId);
        return new Response(
          JSON.stringify({ ok: true, skipped: "conversation_lease_held_by_other_owner" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      const releaseLease = async () => {
        await supabase.rpc("release_conversation_lease", {
          p_conversation_id: (claimed as any).conversation_id,
          p_token: leaseToken,
        });
      };

      const markTerminal = async (status: "done" | "failed" | "skipped", result: Record<string, any>) => {
        await supabase.from("receipt_recovery_requests").update({
          status,
          result: { ...(traceState as any), ...result },
          completed_at: new Date().toISOString(),
        }).eq("id", recoveryId);
        await releaseLease();
      };

      // FASE 2.3 — instrumentação de diagnóstico. Como os logs da Edge
      // Function têm retenção curta (~1min neste ambiente), gravamos
      // checkpoints direto em receipt_recovery_requests.result — sobrevive
      // à execução. `traceId` correlaciona todos os checkpoints de uma
      // mesma tentativa. Nunca grava mídia, URL assinada, JWT, chave ou
      // payload bancário — só nomes de checkpoint e ids técnicos.
      const traceId = crypto.randomUUID();
      const traceState: Record<string, any> = {
        trace_id: traceId,
        last_checkpoint: "execute_recovery_entered",
        reached_ai_receipt: false,
        pending_media_found: false,
        decision_created: false,
        purchase_persisted: false,
        meta_status: null,
      };
      const checkpoint = async (name: string, extra?: Record<string, any>) => {
        traceState.last_checkpoint = name;
        if (extra) Object.assign(traceState, extra);
        try {
          await supabase.from("receipt_recovery_requests").update({
            result: { ...traceState },
          }).eq("id", recoveryId);
        } catch { /* best-effort, não pode quebrar o fluxo real */ }
      };
      (payload as any).__recovery_checkpoint = checkpoint;
      await checkpoint("lease_acquired", { trace_id: traceId });

      // 2) Reverificar guardas a partir do estado ATUAL do banco (não do
      //    snapshot da criação da linha de recuperação).
      const { data: convNow } = await supabase
        .from("webchat_conversations")
        .select("id, status, current_block_id, current_flow_id, flow_variables, flow_completed, visitor_phone_normalized, evolution_instance_id")
        .eq("id", (claimed as any).conversation_id)
        .maybeSingle();

      const { count: purchaseCountNow } = await supabase
        .from("purchase_audit")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", (claimed as any).conversation_id)
        .gte("created_at", (claimed as any).original_message_created_at);

      const { count: terminalDecisionCountNow } = await supabase
        .from("ai_receipt_audits")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", (claimed as any).conversation_id)
        .neq("decision", "ai_receipt_enter")
        .gte("created_at", (claimed as any).original_message_created_at);

      let skipReason: string | null = null;
      if (!convNow) skipReason = "conversation_not_found";
      else if (convNow.status !== "bot_active") skipReason = `status_${convNow.status}`;
      else if (convNow.flow_completed) skipReason = "flow_already_completed";
      else if (convNow.current_block_id !== (claimed as any).expected_block_id) {
        skipReason = "conversation_advanced_since_snapshot";
      } else if ((purchaseCountNow || 0) > 0) skipReason = "purchase_already_exists";
      else if ((terminalDecisionCountNow || 0) > 0) skipReason = "terminal_decision_already_exists";

      if (skipReason) {
        await markTerminal("skipped", { reason: skipReason });
        return new Response(
          JSON.stringify({ ok: true, skipped: skipReason }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      await checkpoint("guards_passed", {
        expected_block_id: (claimed as any).expected_block_id,
        conv_current_block_id: convNow?.current_block_id,
      });

      // 3) FASE 2.3 — CORRIGIDO (causa-raiz do 2º piloto): NÃO tocar em
      //    bot_locked_until aqui. `ai_receipt` está em `inputTypes`
      //    (linha ~5472/5572), então blocos de resume tratam esse campo
      //    como o timeout de uma pergunta em espera (`isAtInputBlock &&
      //    isResume`, ~linha 6078-6280): se `bot_locked_until`/
      //    `waitingInput.timeout_at` está no FUTURO, o código conclui
      //    "ainda não é hora do timeout" e força `currentBlock = null`
      //    (~linha 6280), pulando o loop de blocos inteiro — foi
      //    exatamente isso que fez o 2º piloto retornar
      //    {"ok":true,"funnel":true} sem nunca alcançar `case
      //    "ai_receipt"`. O isolamento contra o cron já é feito de forma
      //    atômica e correta por `conversation_processing_leases`
      //    (acquire_conversation_lease) — não precisa (e não pode) também
      //    usar bot_locked_until para isso.
      const flowVarsForRecovery: any = { ...((convNow as any)?.flow_variables || {}) };
      flowVarsForRecovery.__pending_receipt_media = {
        url: (claimed as any).media_url,
        mime: (claimed as any).media_mime,
        type: (claimed as any).media_type,
        message_id: (claimed as any).original_message_id,
        received_at: new Date().toISOString(),
        ocr_text: null,
        raw_message: null,
        original_text_preview: null,
      };

      await supabase.from("webchat_conversations").update({
        flow_variables: flowVarsForRecovery,
      }).eq("id", (claimed as any).conversation_id);

      // 4) Delegar no MESMO caminho de execução do funil que resume_funnel
      //    já usa em produção (spoof de payload) — nenhuma lógica de bloco
      //    nova é criada. `__recovery_context` é lido logo após
      //    normalizePayload() para sobrescrever norm.messageId com o
      //    original (ver abaixo) e, dentro do bloco `pixel`, para gerar
      //    event_id/event_time determinísticos.
      (payload as any).__is_resume = true;
      (payload as any).__conv_override = convNow;
      (payload as any).instance = (convNow as any).evolution_instance_id;
      (payload as any).remoteJid = (convNow as any).visitor_phone_normalized;
      (payload as any).__recovery_context = {
        recoveryId,
        originalMessageId: (claimed as any).original_message_id,
        originalMessageCreatedAt: (claimed as any).original_message_created_at,
        organizationId: (claimed as any).organization_id,
        conversationId: (claimed as any).conversation_id,
        pixelBlockId: null, // resolvido dentro do bloco pixel, no momento em que ele executa
        incidentTag: (claimed as any).incident_tag,
        // item 9/10 — reaproveita o event_id de uma tentativa anterior em
        // vez de derivar um novo, quando a linha de recovery foi criada
        // para um caso de "Purchase ausente" com tentativa prévia.
        reuseEventId: (claimed as any).reuse_event_id || null,
      };
      (payload as any).__recovery_mark_terminal = markTerminal;
      await checkpoint("delegating_to_funnel_loop");
    }

    // ============================================================
    // ACTION: execute_silent_recovery — FASE 2.4. Único caminho que
    // pode gerar uma venda para o backlog histórico do incidente de
    // crédito OpenAI SEM reexecutar o funil (o 3º piloto provou que
    // reexecutar o funil funciona, mas envia mensagens reais ao cliente
    // — inaceitável para recuperação retroativa de casos de ~1 dia
    // atrás). Este bloco NUNCA chama normalizePayload, NUNCA entra no
    // loop de blocos, NUNCA empurra em chunksToSend, NUNCA chama
    // uazapi-send, NUNCA toca flow_variables/current_block_id/
    // bot_locked_until da conversa. Só lê o necessário, classifica via
    // OCR (mesma função read-only do receipt-classify-admin), persiste
    // a venda canônica via record_purchase_result e envia à Meta.
    // ============================================================
    if (action === "execute_silent_recovery" && (payload as any).recoveryId) {
      const recoveryId = (payload as any).recoveryId;
      const outboundBaselineErr: string[] = [];
      console.log("[uazapi-webhook] action: execute_silent_recovery for", recoveryId);

      const { data: flagRow } = await supabase
        .from("recovery_feature_flags")
        .select("enabled")
        .eq("key", "silent_purchase_recovery_enabled")
        .maybeSingle();
      if (!flagRow?.enabled) {
        return new Response(
          JSON.stringify({ ok: true, skipped: "silent_recovery_feature_flag_disabled" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      const { data: claimed, error: claimErr } = await supabase
        .from("receipt_recovery_requests")
        .update({ status: "claimed", claimed_at: new Date().toISOString() })
        .eq("id", recoveryId)
        .eq("status", "pending")
        .eq("retry_blocked", false)
        .eq("silent_mode_enabled", true)
        .select("*")
        .maybeSingle();

      if (claimErr || !claimed) {
        return new Response(
          JSON.stringify({ ok: true, skipped: "already_claimed_not_pending_or_silent_mode_not_enabled" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      const traceId = crypto.randomUUID();
      const traceState: Record<string, any> = {
        trace_id: traceId,
        mode: "silent_purchase_recovery",
        last_checkpoint: "claimed",
        outbound_attempted: false,
        ocr_confirmed: false,
        duplicate_check_passed: false,
        purchase_persisted: false,
        meta_status: null,
      };
      const checkpoint = async (name: string, extra?: Record<string, any>) => {
        traceState.last_checkpoint = name;
        if (extra) Object.assign(traceState, extra);
        try {
          await supabase.from("receipt_recovery_requests").update({ result: { ...traceState } }).eq("id", recoveryId);
        } catch { /* best-effort */ }
      };

      const { data: leaseToken } = await supabase.rpc("acquire_conversation_lease", {
        p_conversation_id: (claimed as any).conversation_id,
        p_owner: "silent_recovery",
        p_lease_seconds: 300,
      });
      if (!leaseToken) {
        await supabase.from("receipt_recovery_requests").update({ status: "pending", claimed_at: null }).eq("id", recoveryId);
        return new Response(
          JSON.stringify({ ok: true, skipped: "conversation_lease_held_by_other_owner" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      const releaseLease = async () => {
        await supabase.rpc("release_conversation_lease", {
          p_conversation_id: (claimed as any).conversation_id,
          p_token: leaseToken,
        });
      };
      const markTerminal = async (status: "done" | "failed" | "skipped", extra: Record<string, any>) => {
        await supabase.from("receipt_recovery_requests").update({
          status,
          result: { ...traceState, ...extra },
          completed_at: new Date().toISOString(),
        }).eq("id", recoveryId);
        await releaseLease();
      };
      // Guarda final explícita: qualquer código que tentasse enfileirar
      // outbound chamaria isto primeiro. Não é usada em lugar nenhum do
      // fluxo abaixo — a prova de "zero outbound" é estrutural (nenhuma
      // chamada a chunksToSend/uazapi-send existe neste bloco), e esta
      // função é o backstop caso um humano adicione uma no futuro.
      const forbidOutbound = async (where: string) => {
        await checkpoint("outbound_blocked", { outbound_attempted: true, blocked_at: where });
        await markTerminal("failed", { reason: `outbound_attempted_at_${where}` });
        throw new Error(`FASE 2.4 VIOLATION: outbound attempted in silent recovery at ${where}`);
      };
      void forbidOutbound; // referenciado só para não ser tree-shaken/linted como não usado

      await checkpoint("lease_acquired");

      // 2) Guardas — mesmas de execute_recovery, relidas do estado ATUAL.
      const { data: convNow } = await supabase
        .from("webchat_conversations")
        .select("id, status, current_block_id, current_flow_id, flow_completed, lead_id, organization_id")
        .eq("id", (claimed as any).conversation_id)
        .maybeSingle();
      const { count: purchaseCountNow } = await supabase
        .from("purchase_audit")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", (claimed as any).conversation_id)
        .gte("created_at", (claimed as any).original_message_created_at);

      let skipReason: string | null = null;
      if (!convNow) skipReason = "conversation_not_found";
      else if (convNow.current_block_id !== (claimed as any).expected_block_id) skipReason = "conversation_advanced_since_snapshot";
      else if ((purchaseCountNow || 0) > 0) skipReason = "purchase_already_exists";

      if (skipReason) {
        await markTerminal("skipped", { reason: skipReason });
        return new Response(JSON.stringify({ ok: true, skipped: skipReason }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      await checkpoint("guards_passed");

      // Snapshot ANTES — usado na validação pós-execução (conversa e
      // contadores de outbound devem ficar bit-a-bit idênticos).
      const { data: convBefore } = await supabase
        .from("webchat_conversations")
        .select("current_block_id, flow_variables, bot_locked_until, updated_at")
        .eq("id", (claimed as any).conversation_id)
        .maybeSingle();
      const { count: outboundBefore } = await supabase
        .from("webchat_messages")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", (claimed as any).conversation_id)
        .eq("direction", "outbound");

      // 3) Reclassificação OCR/E2E — mesma função read-only usada no
      //    piloto de auditoria (receipt-classify-admin), chamada aqui
      //    diretamente (sem HTTP, mesma Edge Function já tem o secret).
      const openaiKey = Deno.env.get("OPENAI_API_KEY");
      if (!openaiKey) {
        await markTerminal("failed", { reason: "openai_key_missing" });
        return new Response(JSON.stringify({ ok: true, failed: "openai_key_missing" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const classification = await classifyReceiptMediaReadOnly(
        (claimed as any).media_url,
        (claimed as any).media_type,
        openaiKey,
      );
      if ("error" in classification) {
        await markTerminal("failed", { reason: `classification_error_${classification.error}` });
        return new Response(JSON.stringify({ ok: true, failed: "classification_error" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      await checkpoint("ocr_completed", {
        is_receipt: classification.is_provavel_comprovante,
        confidence: classification.confidence,
        value: classification.valor,
      });
      if (!classification.is_provavel_comprovante || classification.confidence !== "alta") {
        await markTerminal("failed", { reason: "ocr_not_confident_receipt" });
        return new Response(JSON.stringify({ ok: true, failed: "ocr_not_confident_receipt" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const numericValue = typeof classification.valor === "number" ? classification.valor : NaN;
      if (isNaN(numericValue) || numericValue <= 0) {
        await markTerminal("failed", { reason: "ocr_value_invalid" });
        return new Response(JSON.stringify({ ok: true, failed: "ocr_value_invalid" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      await checkpoint("ocr_confirmed", { ocr_confirmed: true });

      // 4) event_id/event_time determinísticos + janela da Meta.
      const recoveryEventId = (claimed as any).reuse_event_id || await deterministicRecoveryEventId({
        organizationId: (claimed as any).organization_id,
        conversationId: (claimed as any).conversation_id,
        pixelBlockId: "silent_recovery",
        originalMessageId: (claimed as any).original_message_id,
      });
      const evt = resolveOriginalEventTime((claimed as any).original_message_created_at);
      if (!evt.ok) {
        await markTerminal("failed", { reason: `event_time_rejected_${evt.reason}` });
        return new Response(JSON.stringify({ ok: true, failed: "event_time_rejected" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const eventOccurredAtIso = new Date(evt.eventTimeUnixSeconds * 1000).toISOString();

      // 5) Duplicidade / sucesso anterior — checagem amigável antes do
      //    índice único (que ainda é a trava real de banco).
      const { data: existingByEventId } = await supabase
        .from("purchase_audit")
        .select("id, meta_status")
        .eq("event_id", recoveryEventId)
        .eq("meta_status", "success")
        .maybeSingle();
      if (existingByEventId) {
        await markTerminal("skipped", { reason: "event_id_already_succeeded_no_resend" });
        return new Response(JSON.stringify({ ok: true, skipped: "event_id_already_succeeded" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      await checkpoint("duplicate_check_passed", { duplicate_check_passed: true });

      // 6) Resolver bloco pixel a jusante (sem executar o funil) e
      //    integração ativa — mesma lógica do bloco `pixel` em produção,
      //    só que lida diretamente do flow_blocks em vez de via loop.
      const { data: flowRow } = await supabase
        .from("capture_funnels")
        .select("flow_blocks")
        .eq("id", (convNow as any).current_flow_id)
        .maybeSingle();
      const flowBlocksArr: any[] = ((flowRow as any)?.flow_blocks || []) as any[];
      const findBlockSilent = (id: string | null) => id ? flowBlocksArr.find((bl) => bl.id === id) : null;
      const aiReceiptBlock = findBlockSilent((claimed as any).expected_block_id);
      let pixelBlock: any = null;
      {
        let hopId = aiReceiptBlock?.data?.true_next_block_id || aiReceiptBlock?.next_block_id || null;
        for (let hop = 0; hop < 5 && hopId; hop++) {
          const b = findBlockSilent(hopId);
          if (!b) break;
          if (b.type === "pixel") { pixelBlock = b; break; }
          hopId = b.data?.true_next_block_id || b.next_block_id || null;
        }
      }
      if (!pixelBlock) {
        await markTerminal("failed", { reason: "downstream_pixel_block_not_found" });
        return new Response(JSON.stringify({ ok: true, failed: "downstream_pixel_block_not_found" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const pageId = pixelBlock.data?.pixel_page_id;
      const blockPixelId = pixelBlock.data?.pixel_name || pixelBlock.data?.pixel_id;
      let integQuery = supabase.from("facebook_lead_integrations").select("pixel_id, pixel_access_token, page_id").eq("is_active", true);
      integQuery = pageId ? integQuery.eq("page_id", pageId) : integQuery.eq("pixel_id", blockPixelId);
      const { data: integ } = await integQuery.maybeSingle();
      if (!integ?.pixel_id || !integ?.pixel_access_token) {
        await markTerminal("failed", { reason: "pixel_integration_not_found" });
        return new Response(JSON.stringify({ ok: true, failed: "pixel_integration_not_found" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      // 7) Atribuição — mesma cadeia de fallback do bloco pixel ao vivo,
      //    sem flow_variables (não existem fora do funil): conv.ctwa_data
      //    → lead_tracking → leads.
      const leadId = (convNow as any).lead_id;
      const { data: leadRow } = leadId ? await supabase
        .from("leads")
        .select("phone, email, name, fbclid, ctwa_clid, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, ad_source_app, ad_source_url, entry_point_conversion_source, ctwa_detected, created_at")
        .eq("id", leadId).maybeSingle() : { data: null };
      const { data: lt } = leadId ? await supabase
        .from("lead_tracking")
        .select("fbclid, ctwa_clid, campaign_id, campaign_name, adset_id, adset_name, ad_source_id, ad_source_type, ad_source_url, ad_headline, entry_point_conversion_source, entry_point_conversion_app, created_at")
        .eq("lead_id", leadId).order("created_at", { ascending: false }).limit(1).maybeSingle() : { data: null };
      const pick = (...vals: any[]): string | undefined => {
        for (const v of vals) if (v !== undefined && v !== null && String(v).trim() !== "") return String(v);
        return undefined;
      };
      const ctwa_clid = pick(lt?.ctwa_clid, leadRow?.ctwa_clid);
      const fbclid = pick(lt?.fbclid, leadRow?.fbclid);
      const isCtwa = !!(ctwa_clid || leadRow?.ctwa_detected);
      const action_source = ctwa_clid ? "business_messaging" : (isCtwa ? "chat" : "system_generated");
      const leadCreatedAt = leadRow?.created_at;
      const fbc = fbclid ? `fb.1.${leadCreatedAt ? new Date(leadCreatedAt).getTime() : Date.now()}.${fbclid}` : undefined;

      await checkpoint("attribution_resolved", { action_source });

      // 8) Envio real à Meta — mesma função usada pelo tráfego normal.
      const currency = pixelBlock.data?.pixel_currency || "BRL";
      const result = await sendFacebookConversion(
        integ.pixel_id,
        integ.pixel_access_token,
        "Purchase",
        {
          phone: leadRow?.phone || undefined,
          email: leadRow?.email || undefined,
          fn: leadRow?.name || undefined,
          external_id: leadId,
          fbc,
          ctwa_clid,
          page_id: (integ as any)?.page_id || undefined,
        },
        {
          value: numericValue,
          currency,
          campaign_id: pick(lt?.campaign_id, leadRow?.campaign_id),
          campaign_name: pick(lt?.campaign_name, leadRow?.campaign_name),
          adset_id: pick(lt?.adset_id, leadRow?.adset_id),
          adset_name: pick(lt?.adset_name, leadRow?.adset_name),
          ctwa_clid,
          ad_source_id: lt?.ad_source_id,
          ad_source_type: lt?.ad_source_type,
          ad_source_url: pick(lt?.ad_source_url, leadRow?.ad_source_url),
          entry_point_conversion_source: pick(lt?.entry_point_conversion_source, leadRow?.entry_point_conversion_source),
        },
        {
          actionSource: action_source,
          eventId: recoveryEventId,
          eventTimeUnixSeconds: evt.eventTimeUnixSeconds,
        },
      );
      await checkpoint("meta_call_completed", { meta_status: result.success ? "success" : "failed" });

      // 9) Persistência canônica — mesma RPC usada pelo tráfego normal.
      const { error: recordErr } = await supabase.rpc("record_purchase_result", {
        p_conversation_id: (claimed as any).conversation_id,
        p_lead_id: leadId,
        p_pixel_block_id: pixelBlock.id,
        p_pixel_id: integ.pixel_id,
        p_event_name: "Purchase",
        p_event_id: result.payload?.data?.[0]?.event_id || recoveryEventId,
        p_event_occurred_at: eventOccurredAtIso,
        p_meta_success: result.success,
        p_fbtrace_id: result.response?.fbtrace_id,
        p_purchase_value: numericValue,
        p_currency: currency,
        p_action_source: action_source,
        p_campaign_id: pick(lt?.campaign_id, leadRow?.campaign_id),
        p_campaign_name: pick(lt?.campaign_name, leadRow?.campaign_name),
        p_adset_id: pick(lt?.adset_id, leadRow?.adset_id),
        p_adset_name: pick(lt?.adset_name, leadRow?.adset_name),
        p_ctwa_clid: ctwa_clid,
        p_ad_source_id: lt?.ad_source_id,
        p_ad_source_type: lt?.ad_source_type,
        p_entry_point_conversion_source: pick(lt?.entry_point_conversion_source, leadRow?.entry_point_conversion_source),
        p_phone: leadRow?.phone,
        p_customer_name: leadRow?.name,
        p_raw_payload: result.payload,
        p_raw_response: result.response,
        p_recovery_metadata: {
          recovery_id: recoveryId,
          source_message_id: (claimed as any).original_message_id,
          recovered_from_openai_credit_incident: true,
          mode: "silent_purchase_recovery",
        },
      });
      if (recordErr) {
        await markTerminal("failed", { reason: `record_purchase_result_error_${recordErr.message}` });
        return new Response(JSON.stringify({ ok: true, failed: "record_purchase_result_error" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      await checkpoint("purchase_persist_attempted", { purchase_persisted: true });

      // 10) Validação pós-execução: conversa e contador de outbound
      //     precisam estar EXATAMENTE iguais ao snapshot de antes.
      const { data: convAfter } = await supabase
        .from("webchat_conversations")
        .select("current_block_id, flow_variables, bot_locked_until")
        .eq("id", (claimed as any).conversation_id)
        .maybeSingle();
      const { count: outboundAfter } = await supabase
        .from("webchat_messages")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", (claimed as any).conversation_id)
        .eq("direction", "outbound");

      const conversationUnchangedResult = conversationUnchanged(
        {
          currentBlockId: convBefore?.current_block_id,
          flowVariables: convBefore?.flow_variables,
          botLockedUntil: convBefore?.bot_locked_until,
        },
        {
          currentBlockId: convAfter?.current_block_id,
          flowVariables: convAfter?.flow_variables,
          botLockedUntil: convAfter?.bot_locked_until,
        },
      );
      const outboundUnchanged = outboundCountUnchanged(outboundBefore || 0, outboundAfter || 0);

      if (!conversationUnchangedResult || !outboundUnchanged) {
        // Não deveria ser possível chegar aqui (nada neste bloco escreve em
        // webchat_conversations/webchat_messages) — se acontecer, é sinal
        // de regressão externa concorrente, não deste código. Reportado,
        // não silenciado.
        await markTerminal("failed", {
          reason: "post_execution_invariant_violated",
          conversation_unchanged: conversationUnchangedResult,
          outbound_unchanged: outboundUnchanged,
          outbound_before: outboundBefore,
          outbound_after: outboundAfter,
        });
        return new Response(JSON.stringify({ ok: true, failed: "post_execution_invariant_violated" }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      await markTerminal(result.success ? "done" : "failed", {
        meta_success: result.success,
        event_id: result.payload?.data?.[0]?.event_id || recoveryEventId,
        value: numericValue,
        conversation_unchanged: true,
        outbound_unchanged: true,
        outbound_before: outboundBefore,
        outbound_after: outboundAfter,
      });

      return new Response(
        JSON.stringify({
          ok: true,
          mode: "silent_purchase_recovery",
          trace_id: traceId,
          purchase_persisted: true,
          meta_status: result.success ? "success" : "failed",
          outbound_attempted: false,
          conversation_unchanged: true,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // ACTION: resume_funnel (manual or cron)
    if (action === "resume_funnel" && payload.conversationId) {
      const conversationId = payload.conversationId;
      console.log("[uazapi-webhook] action: resume_funnel for", conversationId);

      // TRIGGER: do NOT clear lock here! The funnel engine will clear it after re-verifying if a message arrived.
      // This prevents updating updated_at prematurely and causing race conditions with inbound messages.

      // Trigger funnel engine by spoofing a dummy normalized payload
      let { data: conv } = await supabase
        .from("webchat_conversations")
        .select(
          "visitor_phone_normalized, evolution_instance_id, organization_id, visitor_name, current_flow_id, current_block_id, status, flow_source, flow_completed, flow_variables, lead_id, metadata",
        )
        .eq("id", conversationId)
        .single();

      if (!conv) return new Response("Conv not found", { status: 404 });

      // O cron envia a espera para a qual agendou este timeout. Se a conversa já
      // seguiu (resposta do lead, outro bloco, outra execução), a chave não bate e
      // este timeout antigo é descartado SEM tocar em nada. Chamadas sem
      // `expected_wait` (retomada manual/legada) mantêm o comportamento anterior.
      const _expectedWaitKey = (payload as any).expected_wait?.wait_key;
      if (typeof _expectedWaitKey === "string" && waitKeyOf(conv as any) !== _expectedWaitKey) {
        console.log("[uazapi-webhook] resume_funnel stale_resume (espera mudou desde o agendamento)", conversationId);
        return new Response(JSON.stringify({ ok: true, skipped: "stale_resume" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // FASE 2.1 — mesmo lease compartilhado usado por execute_recovery.
      // Se uma recuperação detém o lease desta conversa agora, este
      // resume (cron ou manual) recua sem tocar em nada — o cron tentará
      // de novo no próximo minuto. TTL curto (90s): cobre a duração de um
      // resume_funnel; liberado explicitamente no caminho ghost-guard, e
      // por TTL no caminho de sucesso (a execução completa do funil pode
      // continuar por várias etapas depois deste ponto, sem um único
      // "fim de request" fácil de instrumentar sem tocar tráfego ao vivo).
      const { data: _resumeLeaseToken } = await supabase.rpc("acquire_conversation_lease", {
        p_conversation_id: conversationId,
        p_owner: "resume_funnel", // cron e resume manual passam pelo mesmo action; não dá para distinguir a esta altura sem alterar o contrato do cron
        p_lease_seconds: 90,
      });
      if (!_resumeLeaseToken) {
        return new Response(
          JSON.stringify({ ok: true, skipped: "conversation_lease_held_by_other_owner" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // ============================================================
      // GHOST GUARD: detect impossible-to-resume conversations and
      // release bot_locked_until + waiting_input WITHOUT sending any
      // message, advancing any block, firing any pixel or touching
      // the conversation history. Pure slot release.
      // ============================================================
      const ghostReleaseSlot = async (reason: string) => {
        try {
          const cleanedVars = { ...((conv as any).flow_variables || {}) };
          delete cleanedVars["__waiting_input"];
          delete cleanedVars["waiting_for_input"];
          await supabase
            .from("webchat_conversations")
            .update({
              bot_locked_until: null,
              flow_variables: cleanedVars,
            })
            .eq("id", conversationId);
          console.log(
            "[uazapi-webhook] ghost_cleanup_invalid_resume_state",
            JSON.stringify({
              conversation_id: conversationId,
              lead_id: (conv as any).lead_id,
              reason,
              chip: (conv as any).evolution_instance_id,
              current_flow_id: (conv as any).current_flow_id,
              current_block_id: (conv as any).current_block_id,
            }),
          );
        } catch (e) {
          console.warn(
            "[uazapi-webhook] ghost_cleanup_invalid_resume_state_failed:",
            (e as any)?.message || e,
          );
        }
      };

      let ghostReason: string | null = null;
      if (!(conv as any).evolution_instance_id) ghostReason = "instance_missing";
      else if (!(conv as any).current_flow_id) ghostReason = "flow_id_missing";
      else if (!(conv as any).current_block_id) ghostReason = "block_id_missing";
      else if ((conv as any).status !== "bot_active") ghostReason = `status_${(conv as any).status}`;
      else if ((conv as any).flow_source !== "funnel") ghostReason = "flow_source_not_funnel";
      else if ((conv as any).flow_completed === true) ghostReason = "flow_already_completed";
      else {
        const { data: flowRow } = await supabase
          .from("capture_funnels")
          .select("id, status, flow_blocks")
          .eq("id", (conv as any).current_flow_id)
          .maybeSingle();
        if (!flowRow) ghostReason = "flow_record_missing";
        else if ((flowRow as any).status !== "active") ghostReason = `flow_status_${(flowRow as any).status}`;
        else {
          const flowBlocks = ((flowRow as any).flow_blocks || []) as any[];
          const blockExists = Array.isArray(flowBlocks) &&
            flowBlocks.some((b: any) => b?.id === (conv as any).current_block_id);
          if (!blockExists) ghostReason = "block_missing_in_flow";
        }
      }

      if (ghostReason) {
        await ghostReleaseSlot(ghostReason);
        await supabase.rpc("release_conversation_lease", {
          p_conversation_id: conversationId,
          p_token: _resumeLeaseToken,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            skipped: "ghost_cleanup_invalid_resume_state",
            reason: ghostReason,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      (payload as any).__is_resume = true;
      (payload as any).__conv_override = conv;
      (payload as any).instance = (conv as any).evolution_instance_id;
      // Destino da retomada: dígitos guardados, EXCETO quando a conversa tem a
      // evidência de que o identificador é um LID (metadata.wa_lid == identificador
      // guardado, gravado a partir do chatid `<lid>@lid` do provedor).
      (payload as any).remoteJid = resolveStoredRemoteJid(
        (conv as any).visitor_phone_normalized,
        (conv as any).metadata,
      );
    }

    norm = normalizePayload(payload);
    // FASE 2.1 — CORRIGIDO após teste real em produção (piloto):
    // sobrescrever norm.messageId AQUI, antes do guard INBOUND DEDUP
    // (processed_messages, ~10 linhas abaixo), faz o guard enxergar o
    // message_id ORIGINAL — que já está em processed_messages desde a 1ª
    // tentativa (a que falhou silenciosamente) — e abortar com
    // "duplicate_message_id" antes de chegar em qualquer lógica de
    // recuperação. O guard não tem exceção para __is_resume (é
    // incondicional). Correção: a substituição some daqui e passa a
    // acontecer só imediatamente antes do bloco `ai_receipt` processar o
    // replay (ver `[AI_RECEIPT_PENDING_MEDIA_REPLAY]`), depois que os
    // guards de dedup de mensagem NOVA já rodaram com o id sintético do
    // resume (que nunca colide, por ser gerado na hora).
    console.log("[uazapi-webhook] normalized:", JSON.stringify(norm));

    const rawEvent = payload.event || payload.type || payload.Event ||
      payload.EventType;
    const rawInstance = extractInstance(payload);
    console.log(
      "[uazapi-webhook] raw event:",
      rawEvent,
      "instance:",
      rawInstance || "<MISSING>",
    );

    if (
      rawEvent === "messages" || rawEvent === "MESSAGES_UPSERT" || !rawEvent
    ) {
      try {
        console.log(
          "[uazapi-webhook] incoming payload dump:",
          JSON.stringify(redactSecrets(payload)).slice(0, 4000),
        );
      } catch (e) {
        console.warn("[uazapi-webhook] payload dump error:", e);
      }
    }

    // [B1 — item B do hotfix] Movido para ANTES da resolução de instância
    // (era depois, junto com health tracking/status do log) — evento
    // ilegível não tem nada a resolver; falha fechada e some daqui sem
    // gastar uma consulta ao banco à toa. Somente leitura: nenhuma mutação
    // de negócio, só o log sanitizado e o retorno 200 já existentes.
    if (!norm && !(payload as any).__is_resume) {
      // Log sanitizado (sem token) para identificar onde a instância deveria estar.
      try {
        const dump = JSON.stringify(redactSecrets(payload)).slice(0, 4000);
        console.warn("[uazapi-webhook] missing instance — payload dump:", dump);
      } catch {
        console.warn(
          "[uazapi-webhook] missing instance — payload not serializable",
        );
      }
      // Return 200 so UazAPI does not retry indefinitely
      return new Response(
        JSON.stringify({ ok: true, ignored: "missing_instance" }),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // [B2 — item B do hotfix] ACK movido para depois da resolução de
    // instância (ver abaixo, logo após const instance = resolution.instance)
    // -- precisa da instância já autenticada para escopar as escritas.

    // [ÚNICA RESOLUÇÃO DE INSTÂNCIA/ORGANIZAÇÃO POR REQUEST]
    // ACK agora passa por esta mesma resolução (movido para depois dela —
    // ver `const instance = resolution.instance` e o bloco de ACK logo
    // abaixo, item B2) — não é mais um caminho de exceção. Substitui os
    // lookups fragmentados por nome/instance_id que existiam aqui (health
    // tracking) e mais abaixo (bloco de mensagem) — antes eram DUAS
    // consultas independentes, cada uma podendo resolver para instâncias
    // diferentes. Token obrigatório, sem fallback (item B1) — falha
    // fechada em token ausente/desconhecido/em conflito, provider não
    // suportado, instância arquivada sem parceira, ou organização
    // divergente. O isolamento por instância/organização do ACK
    // (processed_messages/whatsapp_message_retries por instance_id+
    // organization_id, webchat_messages por conversation_id escopado) já
    // está aplicado — item B2 deste hotfix, incluído neste commit.
    //
    // `norm` é sempre não nulo aqui — o caso `!norm && !__is_resume` já
    // retornou 200 mais acima (movido para antes desta resolução, item
    // B1), então a resolução nunca é chamada para um evento ilegível.
    const resolution = await resolveInstanceForEvent(supabase, payload);

    // [WEBHOOK_HEALTH_TRACKING] Update last_webhook_event_at for the instance
    if (resolution.instance) {
      const { error: healthErr } = await supabase.from("evolution_instances")
        .update({
          last_webhook_event_at: new Date().toISOString(),
          webhook_status: 'ok' // If we are receiving events, it's OK
        })
        .eq("id", resolution.instance.id);

      if (healthErr) console.warn("[uazapi-webhook] Failed to update webhook health:", healthErr.message);
    }

    // 2. ATUALIZAR STATUS DO LOG (LEAD RESOLVED/RECEIVED)
    // Corrigido: só marca 'processed' DEPOIS de resolveInstanceForEvent ter
    // sucesso — antes este bloco rodava incondicionalmente aqui, ANTES da
    // resolução de instância (mais abaixo), e mentia "processed" mesmo
    // quando a resolução ia falhar em seguida (causa raiz do bug investigado
    // nesta sessão: instâncias com espaço no nome nunca resolviam, mas o log
    // já dizia sucesso). "processed" continua significando apenas "evento
    // interpretado e instância/organização identificadas" — não é uma
    // promessa de que lead/conversa/funil terminaram de processar.
    if (logRecordId) {
      try {
        if (resolution.instance) {
          const updateData: any = {
            processing_status: 'processed',
            organization_id: resolution.instance.organization_id,
            raw_payload: { summary: "processed_successfully" }, // Keep it small on success
          };
          if (norm && norm.kind === "message") {
            updateData.phone = norm.remoteJid.split("@")[0];
            updateData.messageid = norm.messageId;
            updateData.from_me = norm.fromMe;
            updateData.message_type = norm.media?.type || "text";
            updateData.chatid = norm.remoteJid;
          }
          await supabase.from("webhook_logs").update(updateData).eq("id", logRecordId);
        } else {
          // Achado da revisão do diff: erro técnico de consulta ("error")
          // não é a mesma coisa que uma recusa determinística (token
          // desconhecido, ambíguo, organização divergente etc.) — precisa
          // de status próprio para não se confundir com "não existe/não
          // se aplica" nas métricas.
          await supabase.from("webhook_logs").update({
            processing_status: resolution.reason === "error" ? 'error' : 'ignored',
            error_message: resolution.reason,
            raw_payload: { summary: resolution.reason === "error" ? "error" : "ignored" },
          }).eq("id", logRecordId);
        }
      } catch (e) {
        console.warn("[uazapi-webhook] failed to update log status:", (e as any)?.message || String(e));
      }
    }

    if (norm && healthId) {
      await updateWebhookHealth(supabase, healthId, {
        phone: norm.kind === "message" ? norm.remoteJid : undefined,
        message_id: norm.kind === "message" ? norm.messageId : undefined,
        message_type: norm.kind,
        error: resolution.instance ? undefined : resolution.reason,
      });
    }


    // (item B1: a checagem `!norm && !__is_resume` foi movida para antes da
    // resolução de instância — ver acima, logo após o payload dump — em vez
    // de repetida aqui.)

    // Resolução de instância/organização já foi feita acima (uma única vez
    // por request, em `resolution`) — inclui o redirect por telefone para
    // instância arquivada (preservado, escopado por organização) e falha
    // fechada em qualquer ambiguidade real.
    if (!resolution.instance) {
      console.warn(
        "[uazapi-webhook] instance resolution failed",
        {
          event_type: rawEvent || null,
          reason: resolution.reason,
          had_token: !!extractInstanceToken(payload),
        },
      );
      // Achado da revisão do diff: falha TÉCNICA (erro de consulta) não pode
      // responder 200 — a UazAPI entenderia como entregue e nunca
      // reenviaria, perdendo o evento definitivamente numa indisponibilidade
      // momentânea do Supabase. Só as recusas determinísticas (token
      // desconhecido/conflitante, instância ambígua/inativa, organização
      // divergente, identificador ausente) retornam 200 — são definitivas
      // por natureza, reenviar não mudaria o resultado.
      if (resolution.reason === "error") {
        return new Response(
          JSON.stringify({ ok: false, error: "instance_resolution_error" }),
          { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, ignored: true, reason: resolution.reason }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const instance = resolution.instance;

    // 3. PROCESSAR EVENTOS DE ACK (item B2 do hotfix — movido para depois
    // da resolução de instância: precisa de `instance` já autenticada para
    // escopar todas as escritas. ACK exige o mesmo token obrigatório de
    // qualquer outro evento externo UazAPI agora — nenhuma exceção mais
    // (validado por telemetria real de produção antes desta correção ser
    // escrita: probe temporária hotfix/uazapi-ack-token-presence-probe
    // -20260828, ~2950 amostras maduras, 100% com token presente — a probe
    // e sua escrita extra em webhook_logs.parsed_fields.ack_token_probe não
    // fazem parte do código final, removidas por completo nesta correção;
    // a branch/commit 133d22f, onde a probe está deployada como v28,
    // permanece preservada separadamente para rollback/rastreabilidade).
    // FASE 28: fora do gate rawEvent === "messages" — receipts UazAPI
    // (Delivered/Read + MessageIDs[]) chegam com outros nomes de evento.
    if ((norm as any).kind === "ack") {
      const ackEvent = norm as any;

      const ackIds: string[] = (
        Array.isArray(ackEvent.messageIds) && ackEvent.messageIds.length > 0
          ? ackEvent.messageIds
          : [ackEvent.messageId]
      )
        .map((id: unknown) => normalizePureMessageId(id))
        .filter(Boolean);

      console.log(
        `[uazapi-webhook] processing ack ${ackEvent.ack} for ${ackIds.length} message(s), instance ${instance.id}:`,
        ackIds.join(","),
      );

      // Resolve, uma única vez por request (não por ackId), as conversas
      // que pertencem à instância autenticada — usadas para escopar o
      // UPDATE em webchat_messages abaixo. `connection_id` é a coluna
      // ativamente escrita hoje (confirmado por auditoria de produção:
      // 44.052 linhas, connection_id superset de evolution_instance_id,
      // zero divergência entre as duas onde ambas existem) —
      // `evolution_instance_id` incluído por segurança (linhas antigas que
      // só têm essa coluna preenchida), deduplicado via Set.
      let scopedConversationIds: string[] = [];
      {
        const [byConnection, byEvolutionInstance] = await Promise.all([
          supabase.from("webchat_conversations").select("id").eq("connection_id", instance.id),
          supabase.from("webchat_conversations").select("id").eq("evolution_instance_id", instance.id),
        ]);
        if (byConnection.error || byEvolutionInstance.error) {
          console.warn(
            "[uazapi-webhook] ack conversation scope lookup failed (webchat_messages update will be skipped this request):",
            byConnection.error?.message || byEvolutionInstance.error?.message,
          );
        }
        scopedConversationIds = Array.from(new Set([
          ...((byConnection.data || []).map((r: any) => r.id)),
          ...((byEvolutionInstance.data || []).map((r: any) => r.id)),
        ]));
      }

      for (const ackId of ackIds) {
        // Tolerante: falha em um ID não pode travar os demais nem o webhook.
        try {
          // Atualizar status na tabela processed_messages — escopado pela
          // instância autenticada, nunca um filtro global por message_id
          // (achado da revisão: token de uma instância nunca pode alterar
          // uma mensagem de outra instância/organização).
          await supabase.from("processed_messages")
            .update({
              ack: ackEvent.ack,
              ack_at: new Date().toISOString(),
            })
            .eq("message_id", ackId)
            .eq("instance_id", instance.id);

          // Remover do controle de retentativas se entregue ou lido
          if (ackEvent.ack >= 3) {
            const { error: delErr } = await supabase.from("whatsapp_message_retries")
              .delete()
              .eq("message_id", ackId)
              .eq("instance_id", instance.id)
              .eq("organization_id", instance.organization_id);
            if (delErr) {
              console.warn(`[uazapi-webhook] retry delete failed for ${ackId}:`, delErr.message);
            }

            // COMPAT TEMPORÁRIA (FASE 28): linhas antigas gravadas como
            // "jid:id". Remover este LIKE após a fila legada drenar.
            // Hardening: só roda o LIKE com id de charset seguro — "%" no
            // padrão faria o LIKE casar (e apagar) linhas de outras
            // mensagens. Id fora do padrão fica só com o DELETE por
            // igualdade acima. "_" é permitido mas escapado (curinga LIKE).
            // Escopado pela mesma instância/organização do delete acima.
            if (/^[A-Za-z0-9=_-]+$/.test(ackId)) {
              const { error: legacyDelErr } = await supabase.from("whatsapp_message_retries")
                .delete()
                .like("message_id", `%:${ackId.replace(/_/g, "\\_")}`)
                .eq("instance_id", instance.id)
                .eq("organization_id", instance.organization_id);
              if (legacyDelErr) {
                console.warn(`[uazapi-webhook] legacy retry delete failed for ${ackId}:`, legacyDelErr.message);
              }
            } else {
              console.warn(`[uazapi-webhook] legacy LIKE skipped for unsafe ackId: ${JSON.stringify(ackId).slice(0, 80)}`);
            }

            // Atualizar status na webchat_messages para refletir no UI —
            // escopado às conversas da instância autenticada
            // (scopedConversationIds), nunca um `.or()` global por
            // message_id sozinho. Nunca roda `.in()` vazio: sem nenhuma
            // conversa vinculada a esta instância, pula o UPDATE.
            // FASE 28.1: só a coluna status — delivered_at/read_at não
            // existem na tabela e faziam o UPDATE inteiro falhar em silêncio.
            if (scopedConversationIds.length > 0) {
              const { error: uiErr } = await supabase.from("webchat_messages")
                .update({
                  status: ackEvent.ack === 4 ? "read" : "delivered",
                })
                .in("conversation_id", scopedConversationIds)
                .or(`metadata->>evolution_message_id.eq."${ackId}",metadata->>external_id.eq."${ackId}"`);
              if (uiErr) {
                console.warn(`[uazapi-webhook] webchat status update failed for ${ackId}:`, uiErr.message);
              }
            }
          }
        } catch (ackErr) {
          console.warn(
            `[uazapi-webhook] ack handling failed for ${ackId}:`,
            (ackErr as any)?.message || ackErr,
          );
        }
      }

      return new Response(
        JSON.stringify({ ok: true, task: "ack_processed", count: ackIds.length }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Rollout gradual (migration 20260827145000, conversation_isolation_feature_flags):
    // enquanto desligada para a organização, o comportamento é idêntico ao
    // legado (be3116b) — necessário para poder aplicar 150000/150100 e
    // publicar esta function ANTES do DROP do índice antigo
    // (webchat_conv_open_phone_unique), sem depender de reentrega da UazAPI
    // para nenhuma organização ainda não migrada.
    // `as any`: mesma instanciação genérica excessivamente profunda de
    // @supabase/supabase-js já contornada em startTyping() neste arquivo
    // (duas instanciações distintas resolvidas via esm.sh) — não é uma
    // mudança de comportamento, só evita o erro de tipo pré-existente.
    const conversationIsolationEnabled = await isConversationIsolationEnabled(
      supabase as any,
      instance.organization_id,
    );

    console.log("[INBOUND_INSTANCE_RESOLUTION] SUCCESS", {
      instance_id: instance.id,
      name: instance.name,
      org_id: instance.organization_id,
      is_active: instance.is_active
    });

    console.log(
      `[uazapi-webhook] instance found: ${instance.name} (ID: ${instance.id}, Status: ${instance.status})`,
    );

    // Safeguard: If we receive any event for this instance, and it's not marked as connected,
    // we should consider it connected if the event is a message or a successful connection.
    // Para o processamento DESTE evento vale em memória; o estado no banco vem de consulta direta, nunca daqui.
    if (
      instance.status !== "connected" &&
      (norm.kind === "message" ||
        (norm.kind === "connection" && norm.state === "open"))
    ) {
      const phone = norm.kind === "connection"
        ? norm.phone
        : (payload.owner || payload.instance_phone);
      // evento de conexão: a consulta é agendada logo abaixo, sem segurar a resposta
      await autoCorrectInstance(supabase, instance, norm.kind, phone);
    }

    // ---- MESSAGE DELETE (Sync from WhatsApp) ----
    if (norm.kind === "message_delete") {
      console.log(
        `[uazapi-webhook] Deleting message ${norm.messageId} from ${norm.remoteJid}`,
      );
      // Mark as deleted in our DB if found via evolution_message_id
      await supabase
        .from("webchat_messages")
        .update({ is_deleted: true })
        .filter("metadata->>evolution_message_id", "eq", norm.messageId);

      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (norm.kind === "connection") {
      // a resposta ao provedor não espera a consulta de status
      await inBackground(scheduleConnectionCheck(backgroundClient(supabase), instance, norm.state));
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- QR CODE ----
    if (norm.kind === "qrcode") {
      if (norm.qr) await applyQrEvent(supabase, instance.id, norm.qr);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- MESSAGE ----
    if (norm.kind === "message") {
      let remoteJid = String(norm.remoteJid || "");
      {
        // Chat do provedor apontando para o número do PRÓPRIO chip (ver recoverPeerJidWhenChatIsOwn): sem isto a
        // resposta do lead é descartada como eco do aparelho. Só age quando o remetente derivado == número do chip.
        const ownDigits = String(instance.phone_number || "").replace(/\D/g, "");
        const derivedDigits = remoteJid.split("@")[0].split(":")[0].replace(/\D/g, "");
        if (ownDigits && derivedDigits === ownDigits && remoteJid.toLowerCase().endsWith("@s.whatsapp.net")) {
          const peer = recoverPeerJidWhenChatIsOwn(payload, ownDigits);
          if (peer) {
            console.warn("[uazapi-webhook] chat_id_is_own_number_recovered:", JSON.stringify({
              from_me: (norm as any).fromMe === true,
              recovered_kind: peer.toLowerCase().endsWith("@lid") ? "lid" : "phone",
              message_id: (norm as any).messageId || null,
            }));
            remoteJid = peer;
            (norm as any).remoteJid = peer;
          }
        }
      }

      // 1) Get or create conversation
      // We look up conversation early to check for smart pause lock
      // Use phone-based lookup instead of non-existent external_id
      const remotePhoneRawCheck = remoteJid.split("@")[0].split(":")[0];
      const remotePhoneDigitsCheck = remotePhoneRawCheck.replace(/\D/g, "");
      const isActuallyPhoneCheck = !remoteJid.includes("@lid") &&
        remotePhoneDigitsCheck.length >= 8 && /^\d+$/.test(remotePhoneRawCheck);
      const phoneCanonicalCheck = isActuallyPhoneCheck
        ? (normalizePhoneBR(remotePhoneDigitsCheck) || remotePhoneDigitsCheck)
        : remotePhoneRawCheck;

      const { data: convCheck } = await supabase
        .from("webchat_conversations")
        .select("id, status, bot_locked_until, flow_source, current_block_id")
        .eq("organization_id", instance.organization_id)
        .eq("visitor_phone_normalized", phoneCanonicalCheck)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (
        convCheck?.bot_locked_until && !norm.fromMe &&
        !(payload as any).__is_resume
      ) {
        // Se for um funil, deixamos o motor do funil decidir se bloqueia ou não (ex: timeout de pergunta permite interrupção)
        if (convCheck.flow_source !== "funnel") {
          const lockUntil = new Date(convCheck.bot_locked_until);
          if (lockUntil > new Date()) {
            console.log(
              "[uazapi-webhook] ignoring inbound due to smart pause lock until",
              convCheck.bot_locked_until,
            );
            return new Response(
              JSON.stringify({ ok: true, ignored: "smart_pause" }),
              {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }
        }
      }

      const remoteIsLid = remoteJid.includes("@lid");
      const lidJid = norm.lidJid || (remoteIsLid ? remoteJid : undefined);
      const lidId = lidJid ? lidJid.split("@")[0].split(":")[0] : undefined;
      // Se só temos @lid (sem telefone real resolvido), usamos o LID como identificador.
      // Modificamos para aceitar strings longas (JID/LID) como identificador principal se não for um telefone óbvio.
      const remotePhoneRaw = remoteJid.split("@")[0].split(":")[0];
      const remotePhoneDigits = remotePhoneRaw.replace(/\D/g, "");

      // Se a string original tiver letras ou for muito diferente de um telefone, preservamos ela toda.
      // O identificador "phone" no lead agora pode ser um JID/LID completo.
      const isActuallyPhone = !remoteIsLid && remotePhoneDigits.length >= 8 &&
        /^\d+$/.test(remotePhoneRaw);

      const remotePhone = isActuallyPhone ? remotePhoneDigits : remotePhoneRaw;
      const instancePhone = (instance.phone_number || "").replace(/\D/g, "");
      const remotePhoneCandidates = isActuallyPhone
        ? phoneVariantsBR(remotePhone)
        : [remotePhone];
      const remotePhoneCanonical = isActuallyPhone
        ? (normalizePhoneBR(remotePhone) || remotePhone)
        : remotePhone;

      // fromMe = mensagem partiu do APARELHO conectado.
      const isFromDevice = norm.fromMe ||
        (!!instancePhone && remotePhone === instancePhone);

      if (healthId) {
        await updateWebhookHealth(supabase, healthId, {
          processed: true
        });
      }

      console.log(
        "[uazapi-webhook] decision:",

        JSON.stringify({
          event: rawEvent,
          instanceName: instance.name,
          instanceId: instance.instance_id,
          IsFromMe: norm.fromMe,
          Sender: remoteJid,
          lidJid,
          instance_phone_db: instancePhone,
          remotePhone,
          decision: isFromDevice ? "device_outbound" : "insert_inbound",
          contentPreview: (typeof norm.content === "string" ? norm.content : "")
            .slice(0, 80),
        }),
      );

      if (remoteJid.endsWith("@g.us")) {
        console.log("[uazapi-webhook] skipped: group");
        return new Response(JSON.stringify({ ok: true, skipped: "group" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Mensagem vinda do APARELHO conectado → outbound externo (dono digitou no celular)
      if (isFromDevice) {
        try {
          // Eventos de eco sem destinatário claro
          if (!remotePhone && !lidId) {
            console.log(
              "[uazapi-webhook] external_outbound: skip self_echo_no_target",
            );
            return new Response(
              JSON.stringify({ ok: true, skipped: "self_echo_no_target" }),
              {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }
          if (remotePhone && remotePhone === instancePhone) {
            console.log(
              "[uazapi-webhook] external_outbound: skip self_echo (same phone)",
            );
            return new Response(
              JSON.stringify({ ok: true, skipped: "self_echo_no_target" }),
              {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }

          // Dedupe 1: external_id idêntico (mensagem já gravada anteriormente por nós)
          if (norm.messageId) {
            const { data: existingMsg } = await supabase
              .from("webchat_messages")
              .select("id")
              .eq("metadata->>external_id", norm.messageId)
              .limit(1)
              .maybeSingle();
            if (existingMsg?.id) {
              console.log(
                "[uazapi-webhook] external_outbound: dedupe_external_id_match",
                norm.messageId,
              );
              return new Response(
                JSON.stringify({ ok: true, skipped: "outbound_echo" }),
                {
                  headers: {
                    ...corsHeaders,
                    "Content-Type": "application/json",
                  },
                },
              );
            }
          }

          // Localiza conversa: por telefone real OU por LID já registrado em metadata.
          const targetPhone = remotePhoneCanonical;
          let convOut: { id: string; status?: string } | null = null;

          if (remotePhoneCanonical) {
            const { data: existingConvOut } = await supabase
              .from("webchat_conversations")
              .select("id, status")
              .eq("organization_id", instance.organization_id)
              .eq("channel", "whatsapp")
              .eq("visitor_phone_normalized", remotePhoneCanonical)
              .order("status", { ascending: true })
              .order("last_message_at", { ascending: false, nullsFirst: false })
              .limit(1)
              .maybeSingle();
            convOut = existingConvOut as any;
          }

          // Fallback: só temos LID — tenta achar conversa que já tenha esse LID guardado.
          if (!convOut?.id && lidId) {
            const { data: convByLid } = await supabase
              .from("webchat_conversations")
              .select("id, status")
              .eq("organization_id", instance.organization_id)
              .eq("channel", "whatsapp")
              .eq("metadata->>wa_lid", lidId)
              .order("last_message_at", { ascending: false, nullsFirst: false })
              .limit(1)
              .maybeSingle();
            convOut = convByLid as any;
          }

          // Dedupe 2 (após localizar conv): mesmo conteúdo outbound nos últimos 60s nesta conv
          if (convOut?.id && norm.content) {
            const since = new Date(Date.now() - 60_000).toISOString();
            const { data: recentSameContent } = await supabase
              .from("webchat_messages")
              .select("id")
              .eq("conversation_id", convOut.id)
              .eq("direction", "outbound")
              .eq("content", norm.content)
              .gte("created_at", since)
              .limit(1)
              .maybeSingle();
            if (recentSameContent?.id) {
              console.log(
                "[uazapi-webhook] external_outbound: dedupe_recent_content_match",
              );
              return new Response(
                JSON.stringify({ ok: true, skipped: "outbound_echo_content" }),
                {
                  headers: {
                    ...corsHeaders,
                    "Content-Type": "application/json",
                  },
                },
              );
            }
          }

          if (convOut?.id && convOut.status === "closed") {
            await supabase
              .from("webchat_conversations")
              .update({
                status: "human_active",
                closed_at: null,
                evolution_instance_id: instance.id,
              })
              .eq("id", convOut.id);
          }

          // Persiste o LID na conversa achada por telefone (pra próximos eventos só com @lid casarem).
          if (convOut?.id && lidId) {
            const { data: convRow } = await supabase
              .from("webchat_conversations")
              .select("metadata")
              .eq("id", convOut.id)
              .maybeSingle();
            const meta = (convRow?.metadata as any) || {};
            if (meta.wa_lid !== lidId) {
              await supabase
                .from("webchat_conversations")
                .update({ metadata: { ...meta, wa_lid: lidId } })
                .eq("id", convOut.id);
            }
          }

          // Sem telefone real e sem match por LID → não criar conversa fantasma.
          if (!convOut?.id && !remotePhoneCanonical) {
            console.log(
              "[uazapi-webhook] external_outbound: skip lid_no_phone",
              { lidId },
            );
            return new Response(
              JSON.stringify({ ok: true, skipped: "lid_no_phone" }),
              {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }

          if (!convOut?.id) {
            const { data: newLead, error: newLeadErr } = await supabase
              .from("leads")
              .insert({
                organization_id: instance.organization_id,
                name: norm.pushName || targetPhone,
                phone: targetPhone,
                source: "whatsapp",
              })
              .select("id")
              .single();
            if (newLeadErr) {
              console.error(
                "[uazapi-webhook] external_outbound: lead_insert_error",
                newLeadErr.message,
              );
            }

            const { data: newConv, error: newConvErr } = await supabase
              .from("webchat_conversations")
              .insert({
                organization_id: instance.organization_id,
                channel: "whatsapp",
                visitor_phone: targetPhone,
                visitor_name: norm.pushName || targetPhone,
                status: "human_active",
                evolution_instance_id: instance.id,
                lead_id: newLead?.id || null,
                last_message_at: new Date().toISOString(),
                metadata: lidId ? { wa_lid: lidId } : {},
              })
              .select("id")
              .single();
            if (newConvErr && (newConvErr as any).code === "23505") {
              const { data: race } = await supabase
                .from("webchat_conversations")
                .select("id")
                .eq("organization_id", instance.organization_id)
                .eq("channel", "whatsapp")
                .eq("visitor_phone_normalized", remotePhoneCanonical)
                .neq("status", "closed")
                .limit(1)
                .maybeSingle();
              convOut = race as any;
              console.log(
                "[uazapi-webhook] external_outbound: conv_race_resolved",
                convOut?.id,
              );
            } else if (newConvErr) {
              console.error(
                "[uazapi-webhook] external_outbound: conv_insert_error",
                newConvErr.message,
              );
            } else {
              convOut = newConv as any;
              console.log(
                "[uazapi-webhook] external_outbound: conv_created",
                convOut?.id,
              );
            }
          } else {
            console.log(
              "[uazapi-webhook] external_outbound: conv_found",
              convOut.id,
            );
          }

          if (convOut?.id) {
            const mediaInfo = norm.media
              ? {
                media_url: norm.media.url || null,
                media_type: norm.media.type || null,
              }
              : null;
            const { data: insertedAgentMsg, error: insertErr } = await supabase
              .from("webchat_messages")
              .insert({
                conversation_id: convOut.id,
                sender_type: "agent",
                direction: "outbound",
                content: norm.content || (norm.media ? "[mídia]" : ""),
                content_type: norm.media?.type === "image"
                  ? "image"
                  : norm.media?.type === "audio"
                  ? "audio"
                  : norm.media
                  ? "file"
                  : "text",
                metadata: {
                  external_id: norm.messageId,
                  source: "external_device",
                  from_device: true,
                  ...(mediaInfo || {}),
                },
              })
              .select("*")
              .single();

            if (insertErr) {
              console.error(
                "[uazapi-webhook] external_outbound: insert_error",
                insertErr.message,
                JSON.stringify(insertErr),
              );
              return new Response(
                JSON.stringify({ ok: false, error: insertErr.message }),
                {
                  status: 500,
                  headers: {
                    ...corsHeaders,
                    "Content-Type": "application/json",
                  },
                },
              );
            }

            console.log(
              "[uazapi-webhook] external_outbound: insert_ok",
              JSON.stringify({
                message_id: insertedAgentMsg?.id,
                conversation_id: convOut.id,
              }),
            );

            await supabase
              .from("webchat_conversations")
              .update({ last_message_at: new Date().toISOString() })
              .eq("id", convOut.id);

            // Broadcast realtime → painel atualiza na hora
            if (insertedAgentMsg) {
              try {
                const ch = supabase.channel(`conversation:${convOut.id}`);
                await ch.send({
                  type: "broadcast",
                  event: "new_message",
                  payload: insertedAgentMsg,
                });
                await supabase.removeChannel(ch);
              } catch (e) {
                console.error(
                  "[uazapi-webhook] broadcast (agent) non-fatal:",
                  e,
                );
              }
            }
          }

          return new Response(
            JSON.stringify({ ok: true, stored: "external_outbound" }),
            {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        } catch (e: any) {
          console.error(
            "[uazapi-webhook] external_outbound: exception",
            e?.message || String(e),
            e?.stack || "",
          );
          return new Response(
            JSON.stringify({
              ok: false,
              error: e?.message || "external_outbound exception",
            }),
            {
              status: 500,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      }

      const phone = remotePhone;
      // Destino de ENVIO: contato identificado só por LID (sem telefone do
      // provedor) é roteado pelo próprio `<lid>@lid`; o `phone` acima (parte
      // numérica do LID) NUNCA deve ser usado como número de telefone.
      const sendTo = resolveWebhookSendTarget(remoteJid, phone);
      const phoneCandidates = remotePhoneCandidates;
      const phoneCanonical = remotePhoneCanonical;
      if (!phone) {
        console.log(
          "[uazapi-webhook] skipped: no_phone (LID-only inbound), remoteJid was:",
          remoteJid,
          "lid:",
          lidId,
        );
        return new Response(JSON.stringify({ ok: true, skipped: "no_phone" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const senderName = norm.pushName || phone;
      console.log(
        "[uazapi-webhook] processing message from phone:",
        phone,
        "name:",
        senderName,
      );

      // Find or create conversation for this phone + org + CONEXÃO.
      // Decisão de produto (auditoria 2026-08-27, achado: mensagem do
      // chip17new sendo anexada à conversa da instância piloto): cada
      // conexão tem sua própria conversa. O lead continua compartilhado por
      // telefone dentro da organização, mas NUNCA reutilizamos, movemos ou
      // sobrescrevemos automaticamente uma conversa de outra conexão — nem
      // mesmo quando a conexão antiga está inativa/arquivada. Migração de
      // histórico entre conexões é, deliberadamente, uma operação manual
      // futura, fora deste webhook.
      let conversationId: string | null = null;
      const inboundAlreadyProcessed = await wasInboundMessageAlreadyProcessed(
        supabase,
        instance.id,
        norm.messageId || null,
      );
      if (inboundAlreadyProcessed) {
        console.log("[FUNNEL_ENTRY] skip_entry_redelivered_message", JSON.stringify({ message_id: norm.messageId }));
      }
      let existing: { id: string } | null = null;

      // Busca por telefone NORMALIZADO (canonical BR) + MESMA conexão que
      // recebeu este evento. Aceita também conversa FECHADA do mesmo número
      // NESTA conexão e reabre — assim nunca duplicamos dentro da mesma
      // conexão. Não há fallback para "qualquer conversa aberta do mesmo
      // telefone" em outra conexão — isso é proibido por decisão de produto.
      //
      // legacyMode (flag desligada para a org): replica a busca antiga,
      // sem filtro de connection_id — rollout gradual, ver
      // conversation_isolation_feature_flags.
      let existingByPhoneQuery = supabase
        .from("webchat_conversations")
        .select(
          "id, status, lead_id, current_flow_id, flow_completed, product_id",
        )
        .eq("organization_id", instance.organization_id)
        .eq("channel", "whatsapp")
        .eq("visitor_phone_normalized", phoneCanonical);
      if (conversationIsolationEnabled) {
        existingByPhoneQuery = existingByPhoneQuery.eq("connection_id", instance.id);
      } else {
        existingByPhoneQuery = existingByPhoneQuery.order("evolution_instance_id", { ascending: false, nullsFirst: false });
      }
      const { data: existingByPhone } = await existingByPhoneQuery
        .order("product_id", { ascending: false, nullsFirst: false })
        .order("status", { ascending: true }) // 'closed' fica por último
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingByPhone?.id) {
        existing = { id: existingByPhone.id };
        if ((existingByPhone as any).status === "closed") {
          // Check if there is an active funnel for this channel to restart it
          let funnelToRunReopen:
            | { id: string; start_block_id: string | null }
            | null = null;
          let funnelToRunReopenGateHistoryId: string | null = null;
          let funnelResolutionOriginReopen: FunnelResolutionOrigin = "connection_not_found";
          try {
            const { candidates, origin } = await resolveFunnelCandidates(supabase, {
              organizationId: instance.organization_id,
              connectionId: instance.id,
            });
            funnelResolutionOriginReopen = origin;

            const normMsgReopen = normalizeForMatch(norm.content || "");
            for (const cand of candidates || []) {
              const wa = (cand as any).channels?.whatsapp;
              // Gate de canal ("Funil > Canais") removido: `candidates` só vem
              // não-vazio para origin "connection_assignment" agora — a
              // decisão explícita da conexão nunca precisou desse filtro (ver
              // resolveFunnelCandidates). Não há mais origem que produza um
              // catch-all organizacional para filtrar aqui.

              // Detect ad-trigger keyword match for this candidate
              const kw = wa?.trigger_keywords || wa?.keywords || "";
              const kwList = typeof kw === "string"
                ? kw.split(",").map((k: string) => normalizeForMatch(k)).filter((k: string) => k.length > 0)
                : (Array.isArray(kw) ? kw.map((k: any) => normalizeForMatch(String(k))) : []);
              const isKeywordMatchReopen = kwList.length > 0 &&
                kwList.some((k: string) => normMsgReopen === k || normMsgReopen.includes(k));

              // NEW: check if lead already completed this funnel
              const leadId = (existingByPhone as any).lead_id;
              if (leadId && !(cand as any).allow_reentry) {
                const { data: leadRow } = await supabase
                  .from("leads")
                  .select("funnels_completed")
                  .eq("id", leadId)
                  .maybeSingle();

                const { data: history } = await supabase
                  .from("lead_funnel_history")
                  .select("id")
                  .eq("lead_id", leadId)
                  .eq("funnel_id", cand.id)
                  .eq("status", "completed")
                  .limit(1)
                  .maybeSingle();

                const isAlreadyCompletedOnLead = Array.isArray(leadRow?.funnels_completed) && 
                  leadRow.funnels_completed.includes(cand.id);

                if (history || isAlreadyCompletedOnLead) {
                  if (!isKeywordMatchReopen) {
                    console.log(
                      `[uazapi-webhook] funnel_blocked_already_completed: funnel ${cand.id} already completed by lead ${leadId} (reopen)`,
                    );
                    continue;
                  }
                  console.log(
                    `[AD_TRIGGER_REENTRY_ALLOWED] funnel=${cand.id} lead=${leadId} conv=${existingByPhone.id} ctx=reopen`,
                  );
                }
              }

              // Gate atômico: adquire o direito de rodar ANTES de setar
              // qualquer coisa na conversa. Se outra conexão já está com
              // este (lead_id, funnel_id) running, não inicia aqui.
              if (inboundAlreadyProcessed) continue;
              const reopenGate = await acquireFunnelRunGate(supabase, {
                leadId,
                funnelId: cand.id,
                legacyMode: !conversationIsolationEnabled,
                rejectIfStarted: true,
              });
              if (!reopenGate.acquired) {
                console.log(
                  "[FUNNEL_RESOLUTION] gate not acquired (reopen) — automação não iniciada nesta conexão:",
                  JSON.stringify({ reason: (reopenGate as any).reason, lead_id: leadId, funnel_id: cand.id, conversation_id: existingByPhone.id, ctx: "reopen" }),
                );
                continue;
              }
              if (reopenGate.gated) {
                funnelToRunReopenGateHistoryId = reopenGate.historyId;
              }

              funnelToRunReopen = {
                id: cand.id,
                start_block_id: (cand as any).start_block_id || null,
              };
              break;
            }

          } catch (e: any) {
            console.warn(
              "[uazapi-webhook] funnel lookup error (reopen):",
              e?.message || String(e),
            );
          }

          const updatePayload: any = {
            status: "human_active",
            closed_at: null,
            evolution_instance_id: instance.id,
          };

          if (funnelToRunReopen && funnelToRunReopen.start_block_id) {
            updatePayload.status = "bot_active";
            updatePayload.current_flow_id = funnelToRunReopen.id;
            updatePayload.current_block_id = funnelToRunReopen.start_block_id;
            updatePayload.flow_variables = {};
            updatePayload.flow_completed = false;
            updatePayload.flow_source = "funnel";
            updatePayload.current_agent_id = null;
            (payload as any).__is_new_funnel = true;
            console.log(
              "[FUNNEL_RESOLUTION]",
              JSON.stringify({
                origin: funnelResolutionOriginReopen,
                organization_id: instance.organization_id,
                connection_id: instance.id,
                conversation_id: existingByPhone.id,
                funnel_id: funnelToRunReopen.id,
                message_id: norm.messageId,
                ctx: "reopen",
              }),
            );
          }

          // Reabre a mesma conversa em vez de criar uma nova: preserva histórico.
          // CAS em status='closed': se outra requisição concorrente já reabriu
          // esta mesma conversa, não sobrescrevemos o funil que ela já fixou.
          let reopenAttempt = await runPinWithFallback(
            () => pinConversationFunnelOnReopenCAS(supabase, existingByPhone.id, updatePayload),
            { label: "reopen" },
          );
          if (!reopenAttempt.ok && funnelToRunReopen) {
            // K8: recusa (P0001) ou deadlock esgotado ao fixar o funil. Libera o gate (sem linha
            // 'running' órfã) e reabre a conversa SEM funil, preservando a mensagem recebida.
            console.warn(
              "[FUNNEL_ENTRY] pin_failed_fallback_no_funnel",
              JSON.stringify({ ctx: "reopen", conversation_id: existingByPhone.id, funnel_id: funnelToRunReopen.id, kind: reopenAttempt.kind }),
            );
            if (funnelToRunReopenGateHistoryId) {
              await releaseFunnelRunGate(supabase, funnelToRunReopenGateHistoryId);
              funnelToRunReopenGateHistoryId = null;
            }
            funnelToRunReopen = null;
            delete (payload as any).__is_new_funnel;
            for (const k of ["current_flow_id", "current_block_id", "flow_variables", "flow_completed", "flow_source", "current_agent_id"]) {
              delete updatePayload[k];
            }
            updatePayload.status = "human_active";
            reopenAttempt = await runPinWithFallback(
              () => pinConversationFunnelOnReopenCAS(supabase, existingByPhone.id, updatePayload),
              { label: "reopen_no_funnel" },
            );
          }
          if (!reopenAttempt.ok) throw reopenAttempt.error;
          const reopenResult = reopenAttempt.value;
          if (!reopenResult.won) {
            console.warn(
              "[FUNNEL_RESOLUTION] reopen race lost — conversation already reopened by a concurrent request:",
              JSON.stringify({ conversation_id: existingByPhone.id, persisted_flow_id: reopenResult.current_flow_id }),
            );
            // Perdemos a corrida de CAS na MESMA conversa: o funil que
            // adquirimos o gate para rodar não foi de fato fixado. Libera a
            // linha 'running' órfã para não bloquear uma tentativa futura
            // legítima do mesmo (lead_id, funnel_id).
            if (funnelToRunReopenGateHistoryId) {
              await releaseFunnelRunGate(supabase, funnelToRunReopenGateHistoryId);
            }
          }
          console.log(
            "[uazapi-webhook] reopened closed conversation for phone:",
            phoneCanonical,
            "status:",
            updatePayload.status,
          );
        }
      }

      // Telemetria: com conversa por conexão, é NORMAL um mesmo telefone ter
      // mais de uma conversa aberta simultânea (uma por conexão). Isto é
      // apenas contagem informativa, não um alerta de duplicidade indevida.
      try {
        const { count: openCount } = await supabase
          .from("webchat_conversations")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", instance.organization_id)
          .in("visitor_phone", phoneCandidates)
          .eq("channel", "whatsapp")
          .neq("status", "closed");
        if ((openCount ?? 0) > 1) {
          console.log(
            `[uazapi-webhook] phone=${phone} has ${openCount} open conversations across connections (expected with per-connection conversations)`,
          );
        }
      } catch (_) { /* non-fatal */ }

      if (existing) {
        conversationId = existing.id;

        // Ensure lead_id is linked if missing (fix for leads not appearing in Central)
        const { data: convData } = await supabase
          .from("webchat_conversations")
          .select("lead_id, status, current_flow_id, current_block_id")
          .eq("id", existing.id)
          .maybeSingle();

        if (convData && !convData.lead_id) {
          console.log(
            "[uazapi-webhook] existing conv missing lead_id → looking up/creating lead",
          );
          let { data: lead } = await supabase
            .from("leads")
            .select("id")
            .eq("organization_id", instance.organization_id)
            .eq("phone_normalized", phoneCanonical)
            .limit(1)
            .maybeSingle();

          if (!lead?.id) {
            // Resolve default stage for this product
            let defaultStageId: string | null = null;
            const pid = convData?.product_id;
            if (pid) {
              const { data: stages } = await supabase
                .from("pipeline_stages")
                .select("id")
                .eq("product_id", pid)
                .order("order_index", { ascending: true })
                .limit(1);
              defaultStageId = stages?.[0]?.id || null;
            }

            const { data: createdLead } = await supabase
              .from("leads")
              .insert({
                organization_id: instance.organization_id,
                name: senderName || phoneCanonical,
                phone: phoneCanonical,
                source: "whatsapp",
                lead_origin: "whatsapp",
                product_id: pid,
                current_stage_id: defaultStageId,
                last_contact_at: new Date().toISOString(),
              })
              .select("id")
              .single();
            lead = createdLead;
          }

          if (lead?.id) {
            await supabase
              .from("webchat_conversations")
              .update({ lead_id: lead.id, connection_id: instance.id })
              .eq("id", existing.id);

            await supabase
              .from("leads")
              .update({ connection_id: instance.id })
              .eq("id", lead.id);

            // Achado da revisão adversarial 2026-08-27: sem isto, o
            // `convData` local seguia com lead_id nulo mesmo depois de
            // vincularmos/criarmos o lead na linha acima — o gate de funil
            // logo abaixo lê `convData?.lead_id`, e um valor stale aqui
            // faria o funil iniciar SEM proteção de dedupe justamente no
            // caso em que um lead novo acabou de ser criado.
            if (convData) {
              (convData as any).lead_id = lead.id;
            }

            console.log(
              "[uazapi-webhook] linked missing lead_id to existing conv:",
              lead.id,
            );
          }
        }

        // ---- FUNNEL TRIGGER FOR EXISTING CONVERSATION ----
        // If the conversation is waiting human, or bot active without block,
        // or if the message matches a trigger keyword, (re)trigger the funnel.
        const normMsg = normalizeForMatch(norm.content || "");
        let funnelToRunExisting:
          | { id: string; start_block_id: string | null }
          | null = null;
        let funnelToRunExistingGateHistoryId: string | null = null;

        let funnelResolutionOriginExisting: FunnelResolutionOrigin = "connection_not_found";
        try {
          const { candidates: funnels, origin } = await resolveFunnelCandidates(supabase, {
            organizationId: instance.organization_id,
            connectionId: instance.id,
          });
          funnelResolutionOriginExisting = origin;

          for (const cand of funnels || []) {
            const wa = (cand as any).channels?.whatsapp;
            // Gate de canal removido: `candidates` só vem não-vazio para
            // origin "connection_assignment" — ver resolveFunnelCandidates.

            const keywords = wa?.trigger_keywords || wa?.keywords || "";
            const keywordList = typeof keywords === "string"
              ? keywords.split(",").map((k) => normalizeForMatch(k)).filter(
                (k) => k.length > 0,
              )
              : (Array.isArray(keywords)
                ? keywords.map((k) => normalizeForMatch(String(k)))
                : []);

            const isKeywordMatch = keywordList.length > 0 &&
              keywordList.some((k) => normMsg === k || normMsg.includes(k));

            // Re-trigger conditions:
            // 1) Keyword match (highest priority, even if human_active)
            // 2) Stuck/Waiting (only if no other funnel is active)
            const isStuckOrWaiting = !convData?.flow_completed &&
              (convData?.status === "waiting_human" ||
                (convData?.status === "bot_active" &&
                  !convData?.current_block_id));

            if (
              isKeywordMatch || (isStuckOrWaiting && keywordList.length === 0)
            ) {
              // Check if already completed
              if (convData?.lead_id && !(cand as any).allow_reentry) {
                const { data: leadRow } = await supabase
                  .from("leads")
                  .select("funnels_completed")
                  .eq("id", convData.lead_id)
                  .maybeSingle();

                const { data: history } = await supabase
                  .from("lead_funnel_history")
                  .select("id")
                  .eq("lead_id", convData.lead_id)
                  .eq("funnel_id", cand.id)
                  .in("status", ["completed", "stopped"])
                  .limit(1)
                  .maybeSingle();

                const isAlreadyCompletedOnLead = Array.isArray(leadRow?.funnels_completed) && 
                  leadRow.funnels_completed.includes(cand.id);

                if (history || isAlreadyCompletedOnLead) {
                  if (!isKeywordMatch) {
                    console.log(
                      `[uazapi-webhook] funnel_blocked_already_completed: funnel ${cand.id} already completed/stopped by lead ${convData.lead_id} (existing)`,
                    );
                    continue;
                  }
                  console.log(
                    `[AD_TRIGGER_REENTRY_ALLOWED] funnel=${cand.id} lead=${convData.lead_id} conv=${existing.id} ctx=existing`,
                  );
                }

              }

              // Gate atômico: adquire o direito de rodar ANTES de setar
              // qualquer coisa na conversa. Se outra conexão já está com
              // este (lead_id, funnel_id) running, não inicia aqui.
              if (inboundAlreadyProcessed) continue;
              const existingGate = await acquireFunnelRunGate(supabase, {
                leadId: convData?.lead_id,
                funnelId: cand.id,
                legacyMode: !conversationIsolationEnabled,
                rejectIfStarted: true,
              });
              if (!existingGate.acquired) {
                console.log(
                  "[FUNNEL_RESOLUTION] gate not acquired (existing) — automação não iniciada nesta conexão:",
                  JSON.stringify({ reason: (existingGate as any).reason, lead_id: convData?.lead_id, funnel_id: cand.id, conversation_id: existing.id, ctx: "existing" }),
                );
                continue;
              }
              if (existingGate.gated) {
                funnelToRunExistingGateHistoryId = existingGate.historyId;
              }

              funnelToRunExisting = {
                id: cand.id,
                start_block_id: (cand as any).start_block_id || null,
              };
              break;
            }
          }

          if (funnelToRunExisting && funnelToRunExisting.start_block_id) {
            (payload as any).__is_new_funnel = true;
            (payload as any).__trigger_message_id = norm.messageId;
            const updateData: any = {
              status: "bot_active",
              current_flow_id: funnelToRunExisting.id,
              current_block_id: funnelToRunExisting.start_block_id,
              flow_variables: {},
              flow_completed: false,
              flow_source: "funnel",
              current_agent_id: null,
              bot_locked_until: null,
            };
            // CAS: só fixa se current_flow_id ainda for o mesmo do snapshot lido
            // em convData — evita duas mensagens quase simultâneas iniciarem
            // funis diferentes para a mesma conversa.
            const pinAttempt = await runPinWithFallback(
              () => pinConversationFunnelCAS(supabase, existing.id, convData?.current_flow_id ?? null, updateData),
              { label: "existing" },
            );
            if (!pinAttempt.ok) {
              // K8: recusa (P0001) ou deadlock esgotado. O UPDATE foi revertido: a conversa segue como
              // estava, a mensagem é processada normalmente e a linha 'running' do gate é liberada.
              console.warn(
                "[FUNNEL_ENTRY] pin_failed_fallback_no_funnel",
                JSON.stringify({ ctx: "existing", conversation_id: existing.id, funnel_id: funnelToRunExisting.id, kind: pinAttempt.kind }),
              );
              if (funnelToRunExistingGateHistoryId) {
                await releaseFunnelRunGate(supabase, funnelToRunExistingGateHistoryId);
                funnelToRunExistingGateHistoryId = null;
              }
              delete (payload as any).__is_new_funnel;
              delete (payload as any).__trigger_message_id;
            }
            // Em falha, segue como "corrida perdida": mantém o funil atual da conversa, sem execução nova.
            const pinResult = pinAttempt.ok
              ? pinAttempt.value
              : { won: false, current_flow_id: convData?.current_flow_id ?? null, current_block_id: convData?.current_block_id ?? null };
            const wonPinning = pinResult.won;
            const finalFunnelId = wonPinning ? funnelToRunExisting.id : pinResult.current_flow_id;

            console.log(
              "[FUNNEL_RESOLUTION]",
              JSON.stringify({
                origin: funnelResolutionOriginExisting,
                organization_id: instance.organization_id,
                connection_id: instance.id,
                conversation_id: existing.id,
                funnel_id: finalFunnelId,
                message_id: norm.messageId,
                ctx: "existing",
                won_pinning_race: wonPinning,
              }),
            );

            // O registro em lead_funnel_history já foi feito pelo gate
            // atômico (acquireFunnelRunGate), ANTES de tentarmos fixar o
            // funil na conversa. Se perdemos a corrida de CAS na MESMA
            // conversa (outra mensagem quase simultânea já fixou outro
            // valor), o funil que adquirimos o gate para rodar não foi de
            // fato iniciado aqui — libera a linha 'running' órfã para não
            // bloquear uma tentativa futura legítima do mesmo par
            // (lead_id, funnel_id).
            if (!wonPinning && funnelToRunExistingGateHistoryId) {
              await releaseFunnelRunGate(supabase, funnelToRunExistingGateHistoryId);
            }

            console.log(
              "[uazapi-webhook] (re)triggered funnel for existing conversation:",
              funnelToRunExisting.id,
              wonPinning ? "" : "(lost pinning race, adopted persisted funnel)",
            );

          }
        } catch (e) {
          console.warn(
            "[uazapi-webhook] error checking for funnel re-trigger:",
            e,
          );
        }

        // Read current_agent_id + agent_type + orchestrator state to decide whether
        // we can/should reassign an instance-bound agent here.
        const { data: currentConv } = await supabase
          .from("webchat_conversations")
          .select(
            "current_agent_id, orchestrator_state, product_agents:current_agent_id(agent_type, is_active)",
          )
          .eq("id", existing.id)
          .maybeSingle();

        const currentAgentInfo = (currentConv as any)?.product_agents;
        const isManualAdminOverride =
          currentAgentInfo?.agent_type === "admin" &&
          currentAgentInfo?.is_active === true;

        // Check if the org uses an Orchestrator. When enabled, the Orchestrator owns
        // the routing and we MUST NOT pre-assign instance-bound agents while the
        // conversation is still in triage / quick-menu states. Otherwise the lead
        // would be answered by an SDR before going through the welcome flow.
        const { data: orchCfg } = await supabase
          .from("organization_orchestrator_config")
          .select("is_enabled, orchestrator_agent_id")
          .eq("organization_id", instance.organization_id)
          .maybeSingle();
        const orchActive =
          !!(orchCfg?.is_enabled && orchCfg?.orchestrator_agent_id);
        const convState = (currentConv as any)?.orchestrator_state || null;

        // Auto-reset for stale conversations: if the orchestrator is active and
        // the lead has been silent for a long time, force the conversation back
        // into triage so the welcome flow runs again. This makes "returning leads"
        // pass through the orchestrator on every reactivation, as required.
        let stateAfterReset = convState;
        let didResetForStale = false;
        if (orchActive && !isManualAdminOverride) {
          try {
            const { data: lastOutboundEW } = await supabase
              .from("webchat_messages")
              .select("created_at")
              .eq("conversation_id", existing.id)
              .eq("direction", "outbound")
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();
            const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
            const lastT = (lastOutboundEW as any)?.created_at
              ? new Date((lastOutboundEW as any).created_at).getTime()
              : 0;
            if (lastT > 0 && Date.now() - lastT > SIX_HOURS_MS) {
              didResetForStale = true;
              stateAfterReset = null;
              console.log(
                "[uazapi-webhook] existing conv: silence>6h → resetting orchestrator",
              );
            }
          } catch (_) { /* non-fatal */ }
        }

        const inTriageStates = orchActive &&
          (stateAfterReset === null || stateAfterReset === "triagem" ||
            stateAfterReset === "aguardando_menu");

        const updatePayload: any = {
          connection_id: instance.id,
          evolution_instance_id: instance.id,
          // a retomada (cron/timeout) é um pseudo-evento: não é atividade do lead
          ...((payload as any).__is_resume ? {} : { last_message_at: new Date().toISOString() }),
        };


        if (didResetForStale) {
          updatePayload.orchestrator_state = null;
          updatePayload.orchestrator_context = null;
          updatePayload.orchestrator_question_count = 0;
          updatePayload.current_agent_id = null;
        }

        if (isManualAdminOverride) {
          console.log(
            "[uazapi-webhook] preserving admin agent override:",
            (currentConv as any)?.current_agent_id,
          );
        } else if (inTriageStates) {
          // Orchestrator is in charge — leave current_agent_id untouched (likely null)
          // so the orchestrator can route fresh based on the lead's message.
          console.log(
            "[uazapi-webhook] existing conv in triage → letting orchestrator route",
          );
        } else {
          // No orchestrator (or already in active attendance with a specialist):
          // safe to bind the conversation to the instance-bound agent if we have one.
          const { data: instanceBoundAgent } = await supabase
            .from("product_agents")
            .select("id")
            .eq("evolution_instance_id", instance.id)
            .eq("is_active", true)
            .order("is_default", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (instanceBoundAgent?.id) {
            updatePayload.current_agent_id = instanceBoundAgent.id;
            console.log(
              "[uazapi-webhook] existing conv → reassigning to bound agent:",
              instanceBoundAgent.id,
            );
          }
        }
        await supabase
          .from("webchat_conversations")
          .update(updatePayload)
          .eq("id", existing.id);

          // PERSIST TRACKING FOR EXISTING CONVERSATION
          // Every inbound message must create a lead_tracking record.
          const currentLeadId = (existing as any).lead_id || (convData as any)?.lead_id;
          if (currentLeadId) {
            const { isCtwa, ctwaData, rawContext } = extractCTWA(payload);
            const referral = extractReferral(payload);

            const resolvedCtwaClid = ctwaData.ctwa_clid || referral?.ctwa_clid || null;
            const detectedSource = isCtwa ? "facebook_ads_whatsapp" : (resolvedCtwaClid ? "facebook_ads_whatsapp" : (referral ? "facebook_ads_referral" : "whatsapp_organic"));

            const tracking = {
              lead_id: currentLeadId,
              phone: phoneCanonical,
              organization_id: instance.organization_id,
              fbclid: (referral?.fbclid) || null,
              ctwa_clid: resolvedCtwaClid,
              campaign_id: (referral?.campaign_id) || null,
              campaign_name: (referral?.campaign_name) || null,
              adset_id: (referral?.adset_id) || null,
              adset_name: (referral?.adset_name) || null,
              ad_id: (referral?.ad_id) || null,
              ad_name: (referral?.ad_name) || (ctwaData.ad_headline) || null,
              source: detectedSource,
              utm_source: (referral?.source) || (ctwaData.ad_source_app) || null,
              utm_medium: (referral?.medium) || null,
              utm_campaign: (referral?.campaign) || null,
              utm_term: (referral?.term) || null,
              utm_content: (referral?.content) || null,
              referral_ctwa_clid: resolvedCtwaClid,
              raw_payload: payload || {},
              raw_ctwa_payload: rawContext || null,
              ...ctwaData,
            };

            const leadUpdate: any = {
              connection_id: instance.id,
              source: detectedSource,
              ctwa_detected: isCtwa ? true : undefined,
            };
            if (tracking.fbclid) leadUpdate.fbclid = tracking.fbclid;
            if (tracking.ctwa_clid) leadUpdate.ctwa_clid = tracking.ctwa_clid;
            if (tracking.campaign_id) leadUpdate.campaign_id = tracking.campaign_id;
            if (tracking.campaign_name) leadUpdate.campaign_name = tracking.campaign_name;
            if (tracking.adset_id) leadUpdate.adset_id = tracking.adset_id;
            if (tracking.ad_id) leadUpdate.ad_id = tracking.ad_id;
            if (tracking.ad_name) leadUpdate.ad_name = tracking.ad_name;

            if (isCtwa) {
              if (ctwaData.ad_headline) leadUpdate.ad_headline = ctwaData.ad_headline;
              if (ctwaData.ad_body) leadUpdate.ad_body = ctwaData.ad_body;
              if (ctwaData.ad_source_app) leadUpdate.ad_source_app = ctwaData.ad_source_app;
              if (ctwaData.ad_source_url) leadUpdate.ad_source_url = ctwaData.ad_source_url;
              if (ctwaData.entry_point_conversion_source) leadUpdate.entry_point_conversion_source = ctwaData.entry_point_conversion_source;

              console.log("[uazapi-webhook] ctwa_detected", {
                phone: phoneCanonical,
                lead_id: currentLeadId,
                ctwa_clid: tracking.ctwa_clid,
                ad_source_id: ctwaData.ad_source_id,
                ad_source_type: ctwaData.ad_source_type,
                source_app: ctwaData.ad_source_app,
                headline: ctwaData.ad_headline,
              });

              // Snapshot CTWA on the conversation itself
              const { error: convCtwaErr } = await supabase
                .from("webchat_conversations")
                .update({ ctwa_data: { ...ctwaData, ctwa_clid: tracking.ctwa_clid, detected_at: new Date().toISOString() } })
                .eq("id", existing.id);
              if (convCtwaErr) console.error("[uazapi-webhook] ctwa_conv_snapshot_failed:", convCtwaErr);
            }

            const { error: trackErr } = await supabase.from("lead_tracking").insert(tracking);
            if (trackErr) {
              console.error("[uazapi-webhook] attribution_tracking_insert_failed:", trackErr, { lead_id: currentLeadId, ctwa_clid: tracking.ctwa_clid });
            } else {
              console.log("[uazapi-webhook] lead_tracking_inserted (existing conv)", { lead_id: currentLeadId, isCtwa, ctwa_clid: tracking.ctwa_clid });
            }

            const { data: currentLead, error: leadFetchErr } = await supabase.from("leads").select("source").eq("id", currentLeadId).single();
            if (leadFetchErr) console.error("[uazapi-webhook] lead_fetch_failed:", leadFetchErr);
            const { error: leadUpdErr } = await supabase.from("leads").update(leadUpdate).eq("id", currentLeadId);
            if (leadUpdErr) {
              console.error("[uazapi-webhook] attribution_lead_update_failed:", leadUpdErr, { lead_id: currentLeadId });
            } else if (isCtwa && currentLead?.source !== detectedSource) {
              console.log("[uazapi-webhook] ctwa_lead_updated", {
                lead_id: currentLeadId,
                previous_source: currentLead?.source,
                new_source: detectedSource,
              });
            }
          }


      } else {
        const { data: widget } = await supabase
          .from("webchat_widgets")
          .select("id, product_id")
          .eq("organization_id", instance.organization_id)
          .eq("is_active", true)
          .limit(1)
          .maybeSingle();

        // Lookup do lead pelo telefone NORMALIZADO (anti-duplicação por DDI/9 móvel)
        let { data: lead } = await supabase
          .from("leads")
          .select("id, name, funnels_completed")
          .eq("organization_id", instance.organization_id)
          .eq("phone_normalized", phoneCanonical)
          .limit(1)
          .maybeSingle();

        // Auto-create lead if none exists for this contact (no manual linking).
        if (!lead?.id) {
          try {
            // Resolve default stage for this product
            let defaultStageId: string | null = null;
            const pid = (widget as any)?.product_id;
            if (pid) {
              const { data: stages } = await supabase
                .from("pipeline_stages")
                .select("id")
                .eq("product_id", pid)
                .order("order_index", { ascending: true })
                .limit(1);
              defaultStageId = stages?.[0]?.id || null;
            }

            const { data: createdLead, error: createLeadErr } = await supabase
              .from("leads")
              .insert({
                organization_id: instance.organization_id,
                name: senderName || phoneCanonical,
                phone: phoneCanonical,
                source: "whatsapp",
                lead_origin: "whatsapp",
                product_id: pid,
                current_stage_id: defaultStageId,
                last_contact_at: new Date().toISOString(),
              })
              .select("id, name")
              .single();
            if (createLeadErr) {
              // 23505 → outro fluxo criou simultaneamente; recupera o existente
              if ((createLeadErr as any).code === "23505") {
                const { data: race } = await supabase
                  .from("leads")
                  .select("id, name")
                  .eq("organization_id", instance.organization_id)
                  .eq("phone_normalized", phoneCanonical)
                  .limit(1)
                  .maybeSingle();
                lead = race as any;
                console.log("[INBOUND_LEAD_CREATED_OR_UPDATED] FOUND (RACE)", { lead_id: lead?.id });
              } else {
                console.error(
                  "[uazapi-webhook] auto-create lead failed (non-fatal):",
                  createLeadErr,
                );
              }
            } else {
              lead = createdLead;
              console.log("[INBOUND_LEAD_CREATED_OR_UPDATED] CREATED", { lead_id: lead?.id });
            }

            // Always try to update/persist tracking if a lead exists (new or returning)
            if (lead?.id) {
              const referral = (norm as any).referral;

              // Unified CTWA extraction (raw payload always wins over normalized,
              // since UazAPI keeps CTWA fields at message.content.contextInfo).
              const { isCtwa, ctwaData, rawContext } = extractCTWA(payload);
              const resolvedCtwaClid = ctwaData.ctwa_clid || referral?.ctwa_clid || null;
              const detectedSource = isCtwa ? "facebook_ads_whatsapp" : (resolvedCtwaClid ? "facebook_ads_whatsapp" : (referral ? "facebook_ads_referral" : "whatsapp_organic"));

              const tracking = {
                lead_id: lead.id,
                phone: phoneCanonical,
                organization_id: instance.organization_id,
                fbclid: (referral?.fbclid) || null,
                ctwa_clid: resolvedCtwaClid,
                campaign_id: (referral?.campaign_id) || null,
                campaign_name: (referral?.campaign_name) || null,
                adset_id: (referral?.adset_id) || null,
                adset_name: (referral?.adset_name) || null,
                ad_id: (referral?.ad_id) || null,
                ad_name: (referral?.ad_name) || (ctwaData.ad_headline) || null,
                source: detectedSource,
                utm_source: (referral?.source) || (ctwaData.ad_source_app) || null,
                utm_medium: (referral?.medium) || null,
                utm_campaign: (referral?.campaign) || null,
                utm_term: (referral?.term) || null,
                utm_content: (referral?.content) || null,
                referral_ctwa_clid: resolvedCtwaClid,
                raw_payload: payload || {},
                raw_ctwa_payload: rawContext || null,
                ...ctwaData,
              };

              const leadUpdate: any = {
                connection_id: instance.id,
              };

              if (isCtwa || lead.source === "whatsapp_organic" || !lead.source) {
                leadUpdate.source = detectedSource;
              }

              if (tracking.fbclid) leadUpdate.fbclid = tracking.fbclid;
              if (tracking.ctwa_clid) leadUpdate.ctwa_clid = tracking.ctwa_clid;
              if (tracking.campaign_id) leadUpdate.campaign_id = tracking.campaign_id;
              if (tracking.campaign_name && !lead.campaign_name) leadUpdate.campaign_name = tracking.campaign_name;
              if (tracking.adset_id) leadUpdate.adset_id = tracking.adset_id;
              if (tracking.adset_name && !lead.adset_name) leadUpdate.adset_name = tracking.adset_name;
              if (tracking.ad_id) leadUpdate.ad_id = tracking.ad_id;
              if (tracking.ad_name && !lead.ad_name) leadUpdate.ad_name = tracking.ad_name;

              if (isCtwa) {
                if (ctwaData.ad_headline) leadUpdate.ad_headline = ctwaData.ad_headline;
                if (ctwaData.ad_body) leadUpdate.ad_body = ctwaData.ad_body;
                if (ctwaData.ad_source_app) leadUpdate.ad_source_app = ctwaData.ad_source_app;
                if (ctwaData.ad_source_url) leadUpdate.ad_source_url = ctwaData.ad_source_url;
                if (ctwaData.entry_point_conversion_source) leadUpdate.entry_point_conversion_source = ctwaData.entry_point_conversion_source;
                leadUpdate.ctwa_detected = true;

                console.log("[uazapi-webhook] ctwa_detected (new lead)", {
                  phone: phoneCanonical,
                  lead_id: lead.id,
                  ctwa_clid: tracking.ctwa_clid,
                  ad_source_id: ctwaData.ad_source_id,
                  ad_source_type: ctwaData.ad_source_type,
                  source_app: ctwaData.ad_source_app,
                  headline: ctwaData.ad_headline,
                });
              }

              const { error: trackErr } = await supabase.from("lead_tracking").insert(tracking);
              if (trackErr) {
                console.error("[uazapi-webhook] attribution_tracking_insert_failed (new lead path):", trackErr, { lead_id: lead.id, ctwa_clid: tracking.ctwa_clid });
              } else {
                console.log("[uazapi-webhook] lead_tracking_inserted (new lead)", { lead_id: lead.id, isCtwa, ctwa_clid: tracking.ctwa_clid });
              }

              const { error: leadUpdErr } = await supabase.from("leads").update(leadUpdate).eq("id", lead.id);
              if (leadUpdErr) {
                console.error("[uazapi-webhook] attribution_lead_update_failed (new lead path):", leadUpdErr, { lead_id: lead.id });
              }

              // Stash so the new-conversation insert below can persist ctwa_data on the conv row
              (lead as any).__ctwa_snapshot = isCtwa ? { ...ctwaData, ctwa_clid: tracking.ctwa_clid, detected_at: new Date().toISOString() } : null;
            }


          } catch (e) {
            console.error(
              "[uazapi-webhook] auto-create lead error (non-fatal):",
              e,
            );
          }
        }

        // Decide initial status: if product has an active AI agent, start in bot_active
        let initialStatus = "human_active";
        let initialAgentId: string | null = null;
        let productResolvedId: string | null = (widget as any)?.product_id ??
          null;

        // PRIORITY 1 (ALWAYS): agent explicitly bound to THIS UazAPI instance.
        // A dedicated WhatsApp number means the customer is talking to a SPECIFIC
        // product/agent — the orchestrator must NEVER override this, otherwise a
        // number dedicated to "Product A" could end up being answered by an agent
        // from "Product B", which is exactly the bug we just fixed.
        const { data: instanceBoundAgent } = await supabase
          .from("product_agents")
          .select("id, product_id")
          .eq("evolution_instance_id", instance.id)
          .eq("is_active", true)
          .order("is_default", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (instanceBoundAgent?.id) {
          initialStatus = "bot_active";
          initialAgentId = instanceBoundAgent.id;
          if (instanceBoundAgent.product_id) {
            productResolvedId = instanceBoundAgent.product_id;
          }
          console.log(
            "[uazapi-webhook] new conv → instance-bound agent (lock):",
            initialAgentId,
            "product:",
            productResolvedId,
          );
        } else {
          // No agent dedicated to this WhatsApp number → fall back to orchestrator
          // (when enabled) or to product default agent (legacy).
          const { data: orchCfgNew } = await supabase
            .from("organization_orchestrator_config")
            .select("is_enabled, orchestrator_agent_id")
            .eq("organization_id", instance.organization_id)
            .maybeSingle();
          const orchActiveNew =
            !!(orchCfgNew?.is_enabled && orchCfgNew?.orchestrator_agent_id);

          if (orchActiveNew) {
            initialStatus = "bot_active";
            initialAgentId = null;
            if (!productResolvedId) {
              const { data: anyProd } = await supabase
                .from("products")
                .select("id")
                .eq("organization_id", instance.organization_id)
                .eq("is_active", true)
                .order("created_at", { ascending: true })
                .limit(1)
                .maybeSingle();
              productResolvedId = anyProd?.id || null;
            }
            console.log(
              "[uazapi-webhook] new conv → no instance lock; orchestrator will triage",
            );
          } else if (productResolvedId) {
            // Priority 2: default agent of the widget's product (legacy behavior)
            const { data: defAgent } = await supabase
              .from("product_agents")
              .select("id")
              .eq("product_id", productResolvedId)
              .eq("is_default", true)
              .eq("is_active", true)
              .maybeSingle();
            let agent = defAgent;
            if (!agent) {
              const { data: anyAgent } = await supabase
                .from("product_agents")
                .select("id")
                .eq("product_id", productResolvedId)
                .eq("is_active", true)
                .order("created_at", { ascending: true })
                .limit(1)
                .maybeSingle();
              agent = anyAgent;
            }
            if (agent?.id) {
              initialStatus = "bot_active";
              initialAgentId = agent.id;
            }
          }

          // Priority 3 (FINAL FALLBACK): no instance-lock, no orchestrator, no
          // widget product_id resolved. Pick ANY active agent of the org with a
          // product_id so the bot can at least respond instead of going silent.
          // Without this, conversations end up with status=bot_active but
          // agent_id=null/product_id=null and webchat-bot just skips ("no product_id").
          if (!initialAgentId) {
            const { data: orgFallbackAgent } = await supabase
              .from("product_agents")
              .select("id, product_id")
              .eq("organization_id", instance.organization_id)
              .eq("is_active", true)
              .not("product_id", "is", null)
              .order("is_default", { ascending: false })
              .order("created_at", { ascending: true })
              .limit(1)
              .maybeSingle();
            if (orgFallbackAgent?.id) {
              initialStatus = "bot_active";
              initialAgentId = orgFallbackAgent.id;
              productResolvedId = orgFallbackAgent.product_id;
              console.log(
                "[uazapi-webhook] new conv → org-wide fallback agent:",
                initialAgentId,
                "product:",
                productResolvedId,
              );
            }
          }
        }

        // ---- FUNNEL TRIGGER (funil explicitamente selecionado na conexão) ----
        // resolveFunnelCandidates só devolve candidato quando default_funnel_id
        // aponta para um funil ativo desta conexão — não há mais busca por
        // canal WhatsApp habilitado/compatível com "qualquer instância".
        let funnelToRun: { id: string; start_block_id: string | null } | null =
          null;
        let funnelToRunGateHistoryId: string | null = null;
        let funnelResolutionOriginNew: FunnelResolutionOrigin = "connection_not_found";
        try {
          const { candidates, origin } = await resolveFunnelCandidates(supabase, {
            organizationId: instance.organization_id,
            connectionId: instance.id,
          });
          funnelResolutionOriginNew = origin;

          const normMsg = normalizeForMatch(norm.content || "");
          for (const cand of candidates || []) {
            const wa = (cand as any).channels?.whatsapp;
            // Gate de canal removido: `candidates` só vem não-vazio para
            // origin "connection_assignment" — ver resolveFunnelCandidates.

            const keywords = wa?.trigger_keywords || wa?.keywords || "";
            const keywordList = typeof keywords === "string"
              ? keywords.split(",").map((k) => normalizeForMatch(k)).filter(
                (k) => k.length > 0,
              )
              : (Array.isArray(keywords)
                ? keywords.map((k) => normalizeForMatch(String(k)))
                : []);

            const isMatch = keywordList.length > 0
              ? keywordList.some((k) => normMsg === k || normMsg.includes(k))
              : true; // Catch-all trigger if no keywords

            if (!isMatch) continue;

            // NEW: check if lead already completed this funnel
            if (lead?.id && !(cand as any).allow_reentry) {
              const { data: history } = await supabase
                .from("lead_funnel_history")
                .select("id")
                .eq("lead_id", lead.id)
                .eq("funnel_id", cand.id)
                .eq("status", "completed")
                .limit(1)
                .maybeSingle();

              // Check if funnel ID is in funnels_completed array on lead
              const isAlreadyCompletedOnLead = Array.isArray(lead.funnels_completed) && 
                lead.funnels_completed.includes(cand.id);

              if ((history || isAlreadyCompletedOnLead) && keywordList.length === 0) {
                console.log(
                  `[uazapi-webhook] funnel_blocked_already_completed: funnel ${cand.id} already completed by lead ${lead.id} (new)`,
                );
                continue;
              }
            }

            // Gate atômico: adquire o direito de rodar ANTES de setar
            // qualquer coisa na conversa nova. Se outra conexão já está com
            // este (lead_id, funnel_id) running, não inicia aqui.
            if (inboundAlreadyProcessed) continue;
            const newGate = await acquireFunnelRunGate(supabase, {
              leadId: lead?.id,
              funnelId: cand.id,
              legacyMode: !conversationIsolationEnabled,
                rejectIfStarted: true,
            });
            if (!newGate.acquired) {
              console.log(
                "[FUNNEL_RESOLUTION] gate not acquired (new) — automação não iniciada nesta conexão:",
                JSON.stringify({ reason: (newGate as any).reason, lead_id: lead?.id, funnel_id: cand.id, ctx: "new" }),
              );
              continue;
            }
            if (newGate.gated) {
              funnelToRunGateHistoryId = newGate.historyId;
            }

            funnelToRun = {
              id: cand.id,
              start_block_id: (cand as any).start_block_id || null,
            };
            break;
          }
        } catch (e: any) {
          console.warn(
            "[uazapi-webhook] funnel lookup error:",
            e?.message || String(e),
          );
        }

        // Resolve setor padrão da organização (ou o primeiro ativo)
        let defaultSectorId: string | null = null;
        try {
          const { data: sectors } = await supabase
            .from("sectors")
            .select("id, is_default")
            .eq("organization_id", instance.organization_id)
            .eq("is_active", true)
            .order("is_default", { ascending: false })
            .order("created_at", { ascending: true });

          defaultSectorId = sectors?.[0]?.id || null;
        } catch (_) { /* noop */ }

        const newConv: any = {
          organization_id: instance.organization_id,
          visitor_id: crypto.randomUUID(),
          channel: "whatsapp",
          status: initialStatus,
          visitor_phone: phoneCanonical,
          visitor_name: lead?.name || senderName,
          connection_id: instance.id,
          evolution_instance_id: instance.id,
          last_message_at: new Date().toISOString(),
          // Phase 1: Atribuição Completa
          flow_variables: {
            fbclid: ((norm as any).referral?.fbclid) || null,
            ctwa_clid: ((norm as any).referral?.ctwa_clid) || null,
            campaign_id: ((norm as any).referral?.campaign_id) || null,
            campaign_name: ((norm as any).referral?.campaign_name) || null,
            adset_id: ((norm as any).referral?.adset_id) || null,
            adset_name: ((norm as any).referral?.adset_name) || null,
            ad_id: ((norm as any).referral?.ad_id) || null,
            ad_name: ((norm as any).referral?.ad_name) || null,
            source: ((norm as any).referral?.source) || null,
            medium: ((norm as any).referral?.medium) || null,
            campaign: ((norm as any).referral?.campaign) || null,
            term: ((norm as any).referral?.term) || null,
            content: ((norm as any).referral?.content) || null,
            lead_created_at: new Date().toISOString()
          }
        };

        if (widget?.id) newConv.widget_id = widget.id;
        if (lead?.id) newConv.lead_id = lead.id;
        if (initialAgentId) newConv.current_agent_id = initialAgentId;
        if (defaultSectorId) newConv.sector_id = defaultSectorId;

        // Persist CTWA snapshot captured during lead creation
        const ctwaSnapshot = (lead as any)?.__ctwa_snapshot;
        if (ctwaSnapshot) newConv.ctwa_data = ctwaSnapshot;

        // Cópia sem funil, usada no fallback de K8 (recusa/deadlock ao fixar o funil na criação).
        const newConvNoFunnel: any = structuredClone(newConv);

        // If a funnel matches, the funnel takes over: bot_active + flow state set
        if (funnelToRun && funnelToRun.start_block_id) {
          newConv.status = "bot_active";

          newConv.current_flow_id = funnelToRun.id;
          newConv.current_block_id = funnelToRun.start_block_id;
          newConv.flow_variables = {};
          newConv.flow_completed = false;
          newConv.flow_source = "funnel";
          // The funnel controls the conversation; agent only takes over via ai_takeover/agent_switch.
          newConv.current_agent_id = null;
          (payload as any).__is_new_funnel = true;
          (payload as any).__trigger_message_id = norm.messageId;
          console.log(
            "[uazapi-webhook] funnel matched → starting funnel run",
            JSON.stringify({
              funnel_id: funnelToRun.id,
              start_block_id: funnelToRun.start_block_id,
            }),
          );
          console.log(
            "[FUNNEL_RESOLUTION]",
            JSON.stringify({
              origin: funnelResolutionOriginNew,
              organization_id: instance.organization_id,
              connection_id: instance.id,
              funnel_id: funnelToRun.id,
              message_id: norm.messageId,
              ctx: "new",
            }),
          );
        }

        const insertConv = async (row: any) => {
          const r = await supabase.from("webchat_conversations").insert(row).select("id").single();
          // O deadlock chega como erro do PostgREST; relança para o retry limitado tratar.
          if (r.error && (r.error.code === "40P01" || /deadlock detected/i.test(String(r.error.message ?? "")))) throw r.error;
          return r;
        };
        let insertAttempt = await runPinWithFallback(() => insertConv(newConv), { label: "new" });
        let insertRes: any = insertAttempt.ok ? insertAttempt.value : { data: null, error: insertAttempt.error };
        const refusedByPin = !!(insertRes.error && funnelToRun && insertRes.error.code !== "23505");
        if (refusedByPin) {
          // K8: o INSERT com funil foi recusado (P0001 do trigger) ou deu deadlock esgotado; a conversa
          // NÃO foi criada. Libera o gate e cria a conversa SEM funil, para a mensagem recebida ser salva.
          console.warn(
            "[FUNNEL_ENTRY] pin_failed_fallback_no_funnel",
            JSON.stringify({ ctx: "new", funnel_id: funnelToRun!.id, code: insertRes.error.code ?? null }),
          );
          if (funnelToRunGateHistoryId) {
            await releaseFunnelRunGate(supabase, funnelToRunGateHistoryId);
            funnelToRunGateHistoryId = null;
          }
          funnelToRun = null;
          delete (payload as any).__is_new_funnel;
          delete (payload as any).__trigger_message_id;
          insertAttempt = await runPinWithFallback(() => insertConv(newConvNoFunnel), { label: "new_no_funnel" });
          insertRes = insertAttempt.ok ? insertAttempt.value : { data: null, error: insertAttempt.error };
        }
        const { data: created, error: convErr } = insertRes;

        if (created?.id) {
          conversationId = created.id;
          console.log("[INBOUND_CONVERSATION_CREATED_OR_UPDATED] CREATED", {
            conversation_id: conversationId,
            lead_id: lead?.id,
            connection_id: instance.id
          });
          
          // O registro em lead_funnel_history já foi feito pelo gate
          // atômico (acquireFunnelRunGate) antes de `newConv` ser montado —
          // aqui só logamos, sem inserir de novo.
          if (lead?.id && funnelToRun) {
            console.log("[INBOUND_FUNNEL_TRIGGERED] SUCCESS", {
              funnel_id: funnelToRun.id,
              lead_id: lead.id
            });
          } else if (lead?.id && !funnelToRun) {
            console.log("[INBOUND_FUNNEL_NOT_TRIGGERED] Reason: No matching funnel found for connection/content");
          }
        }

        if (convErr) {
          // A conversa com o funil que adquirimos o gate para rodar NÃO foi
          // criada — libera a linha 'running' órfã antes de decidir o que
          // fazer com o erro (fail-closed: nunca deixa o ledger mentir).
          if (funnelToRunGateHistoryId) {
            await releaseFunnelRunGate(supabase, funnelToRunGateHistoryId);
          }

          if ((convErr as any).code === "23505") {
            // Race com outro fluxo — reusar conversa existente do mesmo
            // telefone NESTA MESMA CONEXÃO (nunca de outra conexão — Parte
            // A). Em legacyMode (flag desligada), replica a busca antiga
            // sem filtro de connection_id — inclusive cobre o conflito
            // vindo do índice ANTIGO (webchat_conv_open_phone_unique,
            // sem connection_id na chave), que só pode ocorrer enquanto
            // 150200 (DROP do índice antigo) ainda não foi aplicada.
            let raceQuery = supabase
              .from("webchat_conversations")
              .select("id")
              .eq("organization_id", instance.organization_id)
              .eq("channel", "whatsapp")
              .eq("visitor_phone_normalized", phoneCanonical);
            if (conversationIsolationEnabled) {
              raceQuery = raceQuery.eq("connection_id", instance.id);
            }
            const { data: race } = await raceQuery
              .neq("status", "closed")
              .order("last_message_at", { ascending: false, nullsFirst: false })
              .limit(1)
              .maybeSingle();
            if (race?.id) {
              conversationId = race.id;
              console.log(
                "[uazapi-webhook] reused conversation after 23505 race (same connection):",
                conversationId,
              );
            } else {
              console.error(
                "[uazapi-webhook] conv create error (23505 no race row):",
                convErr,
              );
              return new Response(
                JSON.stringify({ ok: false, error: convErr.message }),
                {
                  status: 500,
                  headers: {
                    ...corsHeaders,
                    "Content-Type": "application/json",
                  },
                },
              );
            }
          } else {
            console.error("[uazapi-webhook] conv create error:", convErr);
            return new Response(
              JSON.stringify({ ok: false, error: convErr.message }),
              {
                status: 500,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }
        } else {
          conversationId = created.id;
        }

        console.log(
          "[uazapi-webhook] new conversation created",
          JSON.stringify({
            id: conversationId,
            status: initialStatus,
            agent_id: initialAgentId,
            phone,
          }),
        );

        // Fire-and-forget: enrich with WhatsApp profile picture (best effort, non-blocking).
        // Pulled from UazAPI: GET /chat/findContacts or /chat/fetchProfilePictureUrl.
        try {
          const { data: cfg } = await supabase
            .from("integration_settings")
            .select("settings")
            .eq("organization_id", instance.organization_id)
            .eq("integration_type", "whatsapp_provider")
            .maybeSingle();
          const settings = (cfg as any)?.settings || {};
          let evoUrl = String(settings.evolution_go_url || "").replace(
            /\/$/,
            "",
          );
          let apiKey: string | undefined = instance.instance_token ||
            settings.evolution_go_global_api_key;
          if (!evoUrl || !apiKey) {
            const { data: platformCfg } = await supabase
              .from("platform_settings")
              .select("evolution_go_url, evolution_go_global_api_key")
              .limit(1)
              .maybeSingle();
            evoUrl = evoUrl ||
              String((platformCfg as any)?.evolution_go_url || "").replace(
                /\/$/,
                "",
              );
            apiKey = apiKey ||
              (platformCfg as any)?.evolution_go_global_api_key;
          }
          if (evoUrl && apiKey && instance.name) {
            const picResp = await fetch(
              `${evoUrl}/chat/fetchProfilePictureUrl/${
                encodeURIComponent(instance.name)
              }`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json", apikey: apiKey },
                body: JSON.stringify({ number: phone }),
              },
            );
            if (picResp.ok) {
              const picJson = await picResp.json().catch(() => null);
              const picUrl: string | undefined = picJson?.profilePictureUrl ||
                picJson?.profile_picture_url || picJson?.url;
              if (picUrl && /^https?:\/\//.test(picUrl)) {
                await supabase
                  .from("webchat_conversations")
                  .update({ visitor_avatar_url: picUrl })
                  .eq("id", conversationId);
                console.log(
                  "[uazapi-webhook] saved visitor_avatar_url for",
                  conversationId,
                );
              }
            } else {
              console.log(
                "[uazapi-webhook] profile pic lookup status",
                picResp.status,
              );
            }
          }
        } catch (picErr) {
          console.warn(
            "[uazapi-webhook] profile pic lookup failed (non-fatal):",
            picErr,
          );
        }

        // Safety net: fecha qualquer outra conversa aberta do mesmo telefone normalizado.
        // Não fecha conversa com funil em execução: em mensagens simultâneas (produção não tem
        // índice único de conversa aberta por telefone) cada requisição fecharia a conversa da
        // outra e o funil vencedor ficaria fixado numa conversa fechada, sem enviar nada, com o
        // histórico 'running' impedindo o lead de iniciar esse funil novamente.
        const { error: closeErr } = await supabase
          .from("webchat_conversations")
          .update({ status: "closed", closed_at: new Date().toISOString() })
          .eq("organization_id", instance.organization_id)
          .eq("visitor_phone_normalized", phoneCanonical)
          .eq("channel", "whatsapp")
          .neq("status", "closed")
          .neq("id", conversationId)
          .or("current_flow_id.is.null,flow_completed.eq.true");
        if (closeErr) {
          console.warn(
            "[uazapi-webhook] close duplicates warn:",
            closeErr.message,
          );
        }
      }

      // ---- MULTIMODAL ENRICHMENT (audio / image / video / document / sticker) ----
      // For ALL inbound media we attempt to:
      //   1. Decrypt / download the bytes (local HKDF/AES, then UazAPI fallbacks).
      //   2. Upload the decrypted bytes to the public `chat-media` bucket so the
      //      Inbox can render them (the original WhatsApp URL is an encrypted
      //      `.enc` blob and never works as an <img>/<video> src).
      //   3. For audio/image: also call process-media-message (Whisper / Vision)
      //      to enrich the textual content the agent will read.
      //
      // mediaMeta is the canonical payload consumed by `extractMedia()` on the
      // front-end (src/lib/messageMedia.ts) → Inbox renders audio player, image,
      // video player, document chip, sticker.
      // isWhatsappEncryptedUrl was moved to a more global scope for reuse

      const mediaMeta: any = norm.media
        ? {
          kind: norm.media.type,
          mime: norm.media.mime || null,
          // Start with whatever URL the webhook gave us, but null it out if
          // it's a WhatsApp-encrypted URL (which the browser cannot render).
          // Storage upload below will overwrite this with a public URL.
          url: isWhatsappEncryptedUrl(norm.media.url)
            ? null
            : (norm.media.url || null),
          caption: (norm.media as any).caption || null,
          filename: (norm.media as any).rawMessage?.fileName ||
            (norm.media as any).rawMessage?.FileName ||
            null,
          size_bytes: Number(
            (norm.media as any).rawMessage?.fileLength ||
              (norm.media as any).rawMessage?.FileLength ||
              0,
          ) || null,
          duration_ms: norm.media.type === "audio" &&
              (norm.media as any).rawMessage?.seconds
            ? Number((norm.media as any).rawMessage.seconds) * 1000
            : norm.media.type === "video" &&
                (norm.media as any).rawMessage?.seconds
            ? Number((norm.media as any).rawMessage.seconds) * 1000
            : null,
          width: Number(
            (norm.media as any).rawMessage?.width ||
              (norm.media as any).rawMessage?.Width ||
              0,
          ) || null,
          height: Number(
            (norm.media as any).rawMessage?.height ||
              (norm.media as any).rawMessage?.Height ||
              0,
          ) || null,
        }
        : null;

      let processedContent = norm.content;
      let processedKind: "audio" | "image" | null = null;

      if (norm.media) {
        try {
          // 1) Resolve agent (for audio/image AI toggles only).
          const { data: convAgent } = await supabase
            .from("webchat_conversations")
            .select("current_agent_id")
            .eq("id", conversationId)
            .maybeSingle();
          let agentId: string | null = (convAgent as any)?.current_agent_id ||
            null;
          if (!agentId) {
            const { data: ia } = await supabase
              .from("product_agents")
              .select("id")
              .eq("evolution_instance_id", instance.id)
              .eq("is_active", true)
              .order("created_at", { ascending: true })
              .limit(1)
              .maybeSingle();
            agentId = (ia as any)?.id || null;
          }
          let canAudio = true;
          let canImage = true;
          if (agentId) {
            const { data: ag } = await supabase
              .from("product_agents")
              .select("enable_audio_transcription, enable_image_vision")
              .eq("id", agentId)
              .maybeSingle();
            if (ag) {
              canAudio = (ag as any).enable_audio_transcription !== false;
              canImage = (ag as any).enable_image_vision !== false;
            }
          }

          // 2) Download / decrypt bytes (always for any media type).
          let b64 = norm.media.base64;
          let mime = norm.media.mime;
          let mediaUrl =
            norm.media.url && !isWhatsappEncryptedUrl(norm.media.url)
              ? norm.media.url
              : undefined;

          // Resolve UazAPI config (needed for media download)
          const { data: cfg } = await supabase
            .from("integration_settings")
            .select("settings")
            .eq("organization_id", instance.organization_id)
            .eq("integration_type", "whatsapp_provider")
            .maybeSingle();
          const settings = (cfg as any)?.settings || {};
          let resolvedEvoUrl = String(settings.evolution_go_url || "").replace(
            /\/$/,
            "",
          );
          const resolvedApiKeys = [
            instance.instance_token,
            settings.evolution_go_global_api_key,
          ];
          if (!resolvedEvoUrl || resolvedApiKeys.every((k) => !k)) {
            const { data: platformCfg } = await supabase
              .from("platform_settings")
              .select("evolution_go_url, evolution_go_global_api_key")
              .limit(1)
              .maybeSingle();
            resolvedEvoUrl = resolvedEvoUrl ||
              String((platformCfg as any)?.evolution_go_url || "").replace(
                /\/$/,
                "",
              );
            resolvedApiKeys.push(
              (platformCfg as any)?.evolution_go_global_api_key,
            );
          }

          if (!b64) {
            const dl = await downloadMediaBase64(
              resolvedEvoUrl,
              resolvedApiKeys,
              norm.media.rawMessage,
              norm.messageId,
              norm.media.type,
              norm.remoteJid,
              instance.name || norm.instance,
              instance.instance_id,
            );
            if (dl) {
              b64 = dl.base64;
              norm.media.base64 = dl.base64; // Store back so ai_receipt block can use it
              if (dl.mime) mime = dl.mime;
              mediaUrl = undefined;
            }
          }

          // 3) Upload decrypted bytes to Storage so the Inbox can render them.
          if (b64) {
            try {
              const bytes = base64ToUint8(b64);
              const finalMime = mime || mediaMeta?.mime ||
                "application/octet-stream";
              const publicUrl = await uploadInboundMediaToStorage(
                supabase,
                instance.organization_id,
                conversationId,
                norm.messageId,
                bytes,
                finalMime,
                mediaMeta?.filename,
              );
              if (publicUrl && mediaMeta) {
                mediaMeta.url = publicUrl;
                mediaMeta.mime = finalMime;
                if (!mediaMeta.size_bytes) {
                  mediaMeta.size_bytes = bytes.byteLength;
                }
              }
            } catch (upErr: any) {
              console.warn(
                "[uazapi-webhook] media upload pipeline failed:",
                upErr?.message || String(upErr),
              );
            }
          } else if (mediaMeta && isWhatsappEncryptedUrl(norm.media.url)) {
            // No bytes AND original URL is encrypted → frontend cannot render.
            mediaMeta.url = null;
          }

          // 4) AI text enrichment (audio Whisper / image Vision only).
          const fileName = (norm.media as any).rawMessage?.fileName ||
            (norm.media as any).rawMessage?.FileName || "";
          const isPdf = norm.media.type === "document" &&
            (mime === "application/pdf" ||
              fileName.toLowerCase().endsWith(".pdf") ||
              norm.media.caption?.toLowerCase()?.endsWith(".pdf") ||
              norm.media.mime === "application/pdf" ||
              (b64 && b64.startsWith("JVBERi"))); // Magic bytes for PDF (%PDF) in base64

          // AI text enrichment is allowed for images, audio, and documents (PDFs).
          // Per user request, audio MUST be transcribed to be understood by the AI receipt block.
          const aiAllowed = (norm.media.type === "image" && canImage) ||
            (norm.media.type === "audio" && canAudio) ||
            (norm.media.type === "document" && isPdf && canImage); // Treat PDF as image-like vision task if possible


          if (aiAllowed) {
            if (b64 || mediaUrl) {
              const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
              const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
              const text = await processMediaToText(supabaseUrl, serviceKey, {
                kind: norm.media.type as "audio" | "image" | "document",
                base64: b64,
                url: mediaUrl,
                mime,
                organization_id: instance.organization_id,
              });
              if (text) {
                processedKind = norm.media.type as
                  | "audio"
                  | "image"
                  | "document";

                if (norm.media.type === "audio") {
                  processedContent = `🎙️ [Áudio]: ${text}`;
                } else if (norm.media.type === "image") {
                  processedContent = norm.media.caption
                    ? `🖼️ Imagem (legenda: "${norm.media.caption}"): ${text}`
                    : `🖼️ Imagem: ${text}`;
                } else if (norm.media.type === "document") {
                  const fname = mediaMeta?.filename || "documento.pdf";
                  processedContent = `📎 Documento (${fname}): ${text}`;
                }

                console.log(
                  `[uazapi-webhook] media processed (${norm.media.type}): ${
                    text.slice(0, 80)
                  }...`,
                );
              } else {
                if (norm.media.type === "audio") {
                  processedContent = `🎙️ [Áudio recebido]`;
                } else if (norm.media.type === "image") {
                  processedContent = norm.media.caption
                    ? `🖼️ [Imagem]: ${norm.media.caption}`
                    : `🖼️ [Imagem recebida]`;
                } else if (norm.media.type === "document") {
                  processedContent = `📎 [Documento recebido]`;
                }
                console.warn(
                  `[uazapi-webhook] media NOT processed by process-media-message (${norm.media.type}); using fallback placeholder`,
                );
              }
            } else {
              if (norm.media.type === "audio") {
                processedContent = `🎙️ [Áudio: sem dados]`;
              } else if (norm.media.type === "image") {
                processedContent = `🖼️ [Imagem: sem dados]`;
              } else if (norm.media.type === "document") {
                processedContent = `📎 [PDF: sem dados]`;
              } else {
                processedContent = `📦 [Mídia: sem dados]`;
              }
              console.warn(
                `[uazapi-webhook] media has no b64 nor url; using fallback placeholder (${norm.media.type})`,
              );
            }
          } else {
            const fname = mediaMeta?.filename;
            if (norm.media.type === "audio") {
              processedContent = `🎙️ [Áudio recebido]`;
            } else if (norm.media.type === "image") {
              processedContent = norm.media.caption
                ? `🖼️ Imagem (legenda: "${norm.media.caption}")`
                : `🖼️ [Imagem recebida]`;
            } else if (norm.media.type === "video") {
              processedContent = norm.media.caption
                ? `🎥 Vídeo (legenda: "${norm.media.caption}")`
                : `🎥 [Vídeo enviado pelo cliente]`;
            } else if (norm.media.type === "document") {
              processedContent = fname
                ? `📎 Documento: ${fname}`
                : `📎 [Documento enviado pelo cliente]`;
            } else if (norm.media.type === "sticker") {
              processedContent = `🟡 [Figurinha enviada pelo cliente]`;
            }
          }
        } catch (e: any) {
          console.warn(
            "[uazapi-webhook] media processing failed:",
            e?.message || String(e),
          );
          if (norm.media.type === "audio") {
            processedContent = `🎙️ [Áudio: erro]`;
          } else if (norm.media.type === "image") {
            processedContent = `🖼️ [Imagem: erro]`;
          } else if (norm.media.type === "video") {
            processedContent = `🎥 [Vídeo: erro]`;
          } else if (norm.media.type === "document") {
            processedContent = `📎 [Documento: erro]`;
          } else {
            processedContent = `📎 [Mídia: erro]`;
          }
        }
      }

      // ============================================================
      // INBOUND DEDUP — UazAPI pode reentregar o mesmo webhook
      // várias vezes (timeout do nosso handler). Camadas:
      //  1) processed_messages (UNIQUE instance_id+message_id) → barra retries
      //     antes de qualquer trabalho pesado. TTL de 24h.
      //  2) webchat_messages.metadata->>evolution_message_id → 2ª barreira.
      // ============================================================
      if (norm.messageId) {
        const isDup = await isDuplicateInboundMessage(
          supabase,
          instance.id,
          remotePhone || null,
          norm.messageId,
        );
        if (isDup) {
          console.log(
            "[uazapi-webhook] skip: duplicate_message_id",
            norm.messageId,
          );
          return new Response(
            JSON.stringify({ ok: true, skipped: "duplicate_message_id" }),
            {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
        const { data: dup } = await supabase
          .from("webchat_messages")
          .select("id")
          .eq("conversation_id", conversationId)
          .eq("metadata->>evolution_message_id", norm.messageId)
          .limit(1)
          .maybeSingle();
        if (dup?.id) {
          console.log(
            "[uazapi-webhook] skip: inbound duplicate (evolution_message_id match)",
            norm.messageId,
          );
          return new Response(
            JSON.stringify({ ok: true, skipped: "inbound_duplicate" }),
            {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      }

      let savedMessageCreatedAt: string | null = null;
      let savedMessageId: string | null = null;

      // Grava msg inbound no Inbox (visitor → bot)
      // IGNORAMOS inserção se for uma retomada interna (resume)
      if (!(payload as any).__is_resume) {
        const insertPayload = {
          conversation_id: conversationId,
          content: processedContent,
          sender_type: "visitor",
          direction: "inbound",
          metadata: {
            evolution_message_id: norm.messageId,
            evolution_instance_id: instance.id,
            sender_name: senderName,
            ...(mediaMeta ? { media: mediaMeta } : {}),
            ...(processedKind ? { multimodal_processed: processedKind } : {}),
          },
        };

        try {
          const { data: inserted, error: insertErr } = await supabase
            .from("webchat_messages")
            .insert(insertPayload)
            .select("*")
            .single();

          if (insertErr) {
            // Race: outra invocação concorrente já gravou esta mesma msg
            // (índice único parcial garante unicidade no banco).
            if ((insertErr as any).code === "23505") {
              console.log(
                "[uazapi-webhook] skip: inbound duplicate (unique index)",
                norm.messageId,
              );
              return new Response(
                JSON.stringify({ ok: true, skipped: "inbound_duplicate_race" }),
                {
                  status: 200,
                  headers: {
                    ...corsHeaders,
                    "Content-Type": "application/json",
                  },
                },
              );
            }
            console.error(
              "[uazapi-webhook] insert_result: error",
              JSON.stringify({
                error: insertErr.message,
                code: insertErr.code,
                details: insertErr.details,
                hint: insertErr.hint,
                conversation_id: conversationId,
                content_preview:
                  (typeof norm.content === "string" ? norm.content : "").slice(
                    0,
                    80,
                  ),
              }),
            );
            return new Response(
              JSON.stringify({ ok: false, error: insertErr.message }),
              {
                status: 500,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }

          savedMessageCreatedAt = inserted?.created_at ?? null;
          savedMessageId = inserted?.id ?? null;
          console.log(
            "[uazapi-webhook] insert_result: ok",
            JSON.stringify({
              message_id: inserted?.id,
              conversation_id: conversationId,
            }),
          );

          // Evidência do LID (ver _shared/uazapi-recipient.ts): grava o `chatid`
          // `<lid>@lid` do provedor na conversa, para caminhos que reconstroem o
          // destino do que está guardado (retomada por cron/timeout). Melhor esforço.
          await persistLidEvidence(supabase, conversationId, remoteJid, phone);

          // Broadcast realtime → o painel (SellerInbox) escuta `conversation:{id}`
          // e adiciona a mensagem na cache instantaneamente. Sem isso, a janela
          // de chat fica congelada até o usuário recarregar / trocar de conversa.
          if (inserted) {
            try {
              const ch = supabase.channel(`conversation:${conversationId}`);
              await ch.send({
                type: "broadcast",
                event: "new_message",
                payload: inserted,
              });
              await supabase.removeChannel(ch);
            } catch (e) {
              console.error(
                "[uazapi-webhook] broadcast (visitor) non-fatal:",
                e,
              );
            }
          }
        } catch (e: any) {
          console.error(
            "[uazapi-webhook] insert_result: exception",
            e?.message || String(e),
          );
          return new Response(
            JSON.stringify({
              ok: false,
              error: e?.message || "insert exception",
            }),
            {
              status: 500,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      }

      // ===== Booking reply detection (non-blocking) =====
      // If this inbound number has an active booking awaiting confirmation,
      // parse 1/2/3 (or text) and update the booking accordingly.
      try {
        const phoneDigits = (remotePhone || "").replace(/\D/g, "");
        if (phoneDigits) {
          // Match by suffix (last 10 digits) to be tolerant to DDI variations.
          const suffix = phoneDigits.slice(-10);
          const { data: bookings } = await supabase
            .from("booking_requests")
            .select("id, organization_id, status, guest_phone, host_user_id")
            .in("status", [
              "confirmacao_enviada",
              "lembrete_enviado",
              "confirmed",
              "agendado",
            ])
            .order("start_time", { ascending: false })
            .limit(20);

          const target = (bookings || []).find((b: any) =>
            (b.guest_phone || "").replace(/\D/g, "").endsWith(suffix)
          );

          if (target) {
            const text = (norm.content || "").trim().toLowerCase();
            let newStatus: string | null = null;
            if (/^1\b|^confirm/i.test(text)) newStatus = "confirmado";
            else if (/^2\b|reagend/i.test(text)) {
              newStatus = "reagendamento_solicitado";
            } else if (/^3\b|cancel/i.test(text)) newStatus = "cancelado";

            const updates: Record<string, any> = {
              last_reply_at: new Date().toISOString(),
              last_reply_text: norm.content || "",
            };
            if (newStatus) {
              updates.status = newStatus;
              if (newStatus === "confirmado") {
                updates.confirmed_at = new Date().toISOString();
              }
            }

            await supabase.from("booking_requests").update(updates).eq(
              "id",
              target.id,
            );
            await supabase.from("booking_logs").insert({
              booking_id: target.id,
              organization_id: target.organization_id,
              type: "reply_received",
              channel: "whatsapp",
              payload: { text: norm.content, parsed_status: newStatus },
            });
            console.log(
              `[uazapi-webhook] booking reply matched id=${target.id} -> ${
                newStatus || "noop"
              }`,
            );
          }
        }
      } catch (e: any) {
        console.warn(
          "[uazapi-webhook] booking reply hook failed:",
          e?.message || String(e),
        );
      }

      // ───────────────────────────────────────────────────────────────
      // [AI_RECEIPT_PENDING_MEDIA v2 — FASE 23.2] Buffer de comprovante
      // ANTES do grouping e do lock de conversa. A invocação de uma mídia
      // pode ser descartada pelo grouping (o texto seguinte assume o turno,
      // return "debounced" abaixo) ou pelo lock ("conversation_locked") —
      // e nesses retornos o save antigo (pós-lock) nunca rodava, perdendo
      // o comprovante. Também salva quando a conversa JÁ está no bloco
      // ai_receipt (o guard notYetAtAiReceipt do save antigo descartava
      // exatamente os comprovantes enviados na hora certa). Persiste o
      // texto OCR já extraído acima (processedContent) para o replay do
      // bloco reconhecer sem precisar re-baixar a mídia.
      // Substitui o buffer antigo pós-lock (removido).
      // ───────────────────────────────────────────────────────────────
      try {
        const RECEIPT_MIME_ALLOWLIST = new Set([
          "application/pdf",
          "image/jpeg",
          "image/jpg",
          "image/png",
        ]);
        const _normAny: any = norm as any;
        const isInboundLead = _normAny?.kind === "message" &&
          _normAny?.fromMe === false &&
          (_normAny?.direction === "inbound" || !_normAny?.direction) &&
          (_normAny?.senderType === "visitor" || !_normAny?.senderType);
        const mediaType = _normAny?.media?.type || null;
        const mediaMime = String(
          _normAny?.media?.mime || _normAny?.media?.mimetype || "",
        ).toLowerCase().split(";")[0].trim();
        const mediaUrl = _normAny?.media?.url || null;
        const isReceiptCandidate = isInboundLead &&
          !!_normAny?.media &&
          (mediaType === "document" || mediaType === "image") &&
          RECEIPT_MIME_ALLOWLIST.has(mediaMime) &&
          !!mediaUrl;

        if (isReceiptCandidate && conversationId) {
          const { data: _convRow } = await supabase
            .from("webchat_conversations")
            .select("flow_variables, flow_completed, status, current_flow_id")
            .eq("id", conversationId)
            .maybeSingle();
          const convActive = !!_convRow &&
            !(_convRow as any).flow_completed &&
            (_convRow as any).status !== "closed" &&
            !!(_convRow as any).current_flow_id;
          if (convActive) {
            const flowVarsExisting: any = (_convRow as any).flow_variables ||
              {};
            // OCR real ≥ 40 chars úteis; placeholders curtos do pipeline
            // ("📎 [Documento recebido]", "🖼️ [Imagem: erro]" etc.) NÃO são
            // gravados — replay com placeholder não reconhece nada.
            const _ocrText =
              (typeof processedContent === "string" &&
                  processedContent.trim().length >= 40 &&
                  processedContent !== _normAny?.content)
                ? processedContent.slice(0, 2000)
                : null;
            // URL pública do Storage (mediaMeta.url) quando disponível: a
            // norm.media.url original pode ser a criptografada do WhatsApp,
            // que o fetch do bloco ai_receipt pula (isWhatsappEncryptedUrl).
            const _publicUrl =
              (mediaMeta?.url && !isWhatsappEncryptedUrl(mediaMeta.url))
                ? mediaMeta.url
                : mediaUrl;
            // rawMessage habilita o fallback downloadMediaBase64 do bloco
            // quando não há OCR nem URL pública utilizável (cap de tamanho
            // p/ não inflar flow_variables).
            let _rawMessage: any = null;
            try {
              const _rm = _normAny?.media?.rawMessage;
              if (_rm && JSON.stringify(_rm).length <= 20000) _rawMessage = _rm;
            } catch (_) { /* noop */ }
            const pendingPayload = {
              url: _publicUrl,
              mime: mediaMime,
              type: mediaType,
              message_id: _normAny?.messageId || null,
              received_at: new Date().toISOString(),
              ocr_text: _ocrText,
              raw_message: _rawMessage,
              original_text_preview: typeof _normAny?.content === "string"
                ? String(_normAny.content).slice(0, 200)
                : null,
            };
            flowVarsExisting.__pending_receipt_media = pendingPayload;
            await supabase
              .from("webchat_conversations")
              .update({ flow_variables: flowVarsExisting })
              .eq("id", conversationId);
            console.log(
              "[AI_RECEIPT_PENDING_MEDIA_SAVED_V2]",
              JSON.stringify({
                conversation_id: conversationId,
                type: mediaType,
                mime: mediaMime,
                message_id: pendingPayload.message_id,
                has_ocr_text: !!_ocrText,
                ocr_len: _ocrText ? _ocrText.length : 0,
              }),
            );
          }
        }
      } catch (pendingErr) {
        console.warn(
          "[AI_RECEIPT_PENDING_MEDIA_SAVE_V2_FAILED]",
          String(pendingErr),
        );
      }

      // ============================================================
      // BUFFER CURTO (humanização sem queimar tempo)
      // ============================================================
      // Lê configurações de humanização da org. Janela padrão = 3s.
      // Teto absoluto = 8s desde a 1ª msg do burst — nunca mais que isso.
      // Loop: dorme em fatias de 1s; se chegou nova msg do visitor, deferimos
      // para a invocação dessa nova msg (que vai re-medir o teto).
      let groupingEnabled = true;
      let groupingWindowMs = 200; // Reduzido de 500ms para 200ms
      let groupingMaxMs = 3000; // Reduzido de 4000ms para 3000ms
      let presenceEnabledOrg = true;
      try {
        const { data: orgRow } = await supabase
          .from("organizations")
          .select(
            "ai_grouping_enabled, ai_grouping_window_ms, ai_grouping_max_ms, ai_debounce_ms, presence_enabled",
          )
          .eq("id", instance.organization_id)
          .maybeSingle();
        if (orgRow) {
          if (orgRow.ai_grouping_enabled === false) groupingEnabled = false;
          if (orgRow.ai_grouping_window_ms != null) {
            groupingWindowMs = Math.max(
              0,
              Math.min(8000, Number(orgRow.ai_grouping_window_ms)),
            );
          } else if (orgRow.ai_debounce_ms != null) {
            // Fallback compatível com config antiga, mas com TETO de 8s.
            groupingWindowMs = Math.max(
              0,
              Math.min(8000, Number(orgRow.ai_debounce_ms)),
            );
          }
          if (orgRow.ai_grouping_max_ms != null) {
            groupingMaxMs = Math.max(
              groupingWindowMs,
              Math.min(8000, Number(orgRow.ai_grouping_max_ms)),
            );
          }
          if ((orgRow as any).presence_enabled === false) {
            presenceEnabledOrg = false;
          }
        }
      } catch (_) { /* keep defaults */ }

      if (groupingEnabled && groupingWindowMs > 0 && savedMessageCreatedAt) {
        const startedAt = Date.now();
        const tickMs = 1000;
        let lastSeenAt = savedMessageCreatedAt;
        let lastSeenId = savedMessageId ||
          "00000000-0000-0000-0000-000000000000";
        let deferred = false;
        let extensions = 0;
        console.log(
          "[uazapi-webhook] grouping start",
          JSON.stringify({ window: groupingWindowMs, max: groupingMaxMs }),
        );

        // Rolling window: a cada msg nova do visitor, estende a espera até o teto absoluto (max).
        // Se outra invocação posterior assumir o turno, abortamos esta.
        while ((Date.now() - startedAt) < groupingMaxMs) {
          const remainingToWindow = groupingWindowMs -
            (Date.now() - startedAt) + extensions * groupingWindowMs;
          const remainingToMax = groupingMaxMs - (Date.now() - startedAt);
          const wait = Math.max(
            0,
            Math.min(tickMs, remainingToWindow, remainingToMax),
          );
          if (wait <= 0) break;
          await new Promise((r) => setTimeout(r, wait));

          const { data: newer } = await supabase
            .from("webchat_messages")
            .select("id, created_at")
            .eq("conversation_id", conversationId)
            .eq("sender_type", "visitor")
            .gte("created_at", lastSeenAt)
            .order("created_at", { ascending: false })
            .limit(5);

          const arrived = (newer || []).filter((m: any) => {
            if (!m) return false;
            if (m.created_at > lastSeenAt) return true;
            if (m.created_at === lastSeenAt && m.id > lastSeenId) return true;
            return false;
          });

          if (arrived.length > 0) {
            // Nova mensagem do visitor → estende janela. A invocação mais nova
            // assume o turno: se esta não for a mais antiga, abortamos.
            const newest = arrived[0];
            lastSeenAt = newest.created_at;
            lastSeenId = newest.id;
            extensions += 1;
            deferred = true; // outra invocação (gerada pela msg nova) cuidará da resposta
            console.log(
              "[uazapi-webhook] grouping: newer msg arrived, deferring to it",
            );
            break;
          }
        }

        if (deferred) {
          return new Response(JSON.stringify({ ok: true, debounced: true }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        console.log(
          "[uazapi-webhook] grouping done",
          JSON.stringify({ waitedMs: Date.now() - startedAt }),
        );
      }

      // ---- BOT TRIGGER ----
      // If conversation is in bot_active mode, run the funnel engine OR delegate to webchat-bot.
      try {
        let { data: conv } = await supabase
          .from("webchat_conversations")
          .select(
            "id, status, widget_id, visitor_name, current_agent_id, lead_id, current_flow_id, current_block_id, flow_variables, flow_completed, flow_source, orchestrator_state, bot_locked_until, webchat_widgets(product_id)",
          )
          .eq("id", conversationId)
          .maybeSingle();

        // Smart Pause check
        // Smart Pause check (skipped for funnel resumes and will be refined inside funnel engine)
        if (
          conv?.bot_locked_until && !(payload as any).__is_resume &&
          (conv as any).flow_source !== "funnel"
        ) {
          const lockTime = new Date(conv.bot_locked_until).getTime();
          if (Date.now() < lockTime) {
            console.log(
              "[uazapi-webhook] skip: bot locked until",
              conv.bot_locked_until,
            );
            return new Response(
              JSON.stringify({ ok: true, skipped: "bot_locked" }),
              {
                status: 200,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }
        }

        // ---- FUNNEL ENGINE (WhatsApp) ----
        // If the conversation is bound to a funnel and the flow is not completed,
        // execute the next blocks here. Agents take over only when blocks
        // ai_takeover/agent_switch/handoff/end are reached, or when flow finishes.
        if (
          conv &&
          conv.status === "bot_active" &&
          (conv as any).flow_source === "funnel" &&
          (conv as any).current_flow_id &&
          (conv as any).current_block_id &&
          !(conv as any).flow_completed
        ) {
          const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
          const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

          const isResume = (payload as any).__is_resume === true;
          const isNewFunnel = (payload as any).__is_new_funnel === true;

          // GLOBAL STOP GUARD
          if ((conv as any).flow_variables?.__manual_stop === true) {
            console.log(`[uazapi-webhook] funnel_run_skipped: manual_stop detected for ${conversationId}`);
            if (lockAcquired) await releaseConversationLock(supabase, conversationId);
            return new Response(JSON.stringify({ ok: true, skipped: "manual_stop" }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }

          // Acquire lock for funnel processing to prevent race conditions
          // If it's an inbound message, we retry a few times to avoid discarding a valid answer
          // while the resume-cron is running.
          let lockAcquired = false;
          const maxRetries = (isResume || isNewFunnel) ? 1 : 5;

          const waitingInputPre = (conv as any).flow_variables?.__waiting_input;
          const isAtInputBlockPre = !!waitingInputPre &&
            waitingInputPre.answered !== true;
          const isLeadMessagePre = norm.kind === "message" && !norm.fromMe &&
            !isResume && !isNewFunnel;

          // SPECIAL CASE: If it's a lead answer for a question, we BYPASS the lock failure
          // because lead answers MUST always have priority and must NOT be lost due to cron locks.
          let forceProcessing = false;
          if (isAtInputBlockPre && isLeadMessagePre) {
            forceProcessing = true;
            console.log(
              "[uazapi-webhook] input_answer_priority: bypassing lock attempt for",
              conversationId,
            );
          }

          if (!forceProcessing) {
            for (let i = 0; i < maxRetries; i++) {
              lockAcquired = await acquireConversationLock(
                supabase,
                conversationId,
                60_000,
              );
              if (lockAcquired) break;
              if (i < maxRetries - 1) {
                console.log(
                  `[uazapi-webhook] funnel_run: lock retry ${
                    i + 1
                  }/${maxRetries} for ${conversationId}`,
                );
                await new Promise((r) => setTimeout(r, 1000));
              }
            }
          }

          if (!lockAcquired && !forceProcessing) {
            console.log(
              "[uazapi-webhook] funnel_run: skip (conversation locked by another job)",
            );
            return new Response(
              JSON.stringify({ ok: true, skipped: "conversation_locked" }),
              {
                status: 200,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              },
            );
          }

          // If we are forcing processing without a lock, or if we got the lock but want to be sure,
          // re-fetch the conversation to avoid race conditions.
          if (
            forceProcessing || (lockAcquired && (isLeadMessagePre || isResume))
          ) {
            const { data: freshConv } = await supabase
              .from("webchat_conversations")
              .select("*")
              .eq("id", conversationId)
              .single();
            if (freshConv) {
              (conv as any) = freshConv;
              console.log(
                "[uazapi-webhook] conversation_refreshed_for_priority_processing",
              );
            }
          }

          const { data: funnel } = await supabase
            .from("capture_funnels")
            .select("id, name, flow_blocks")
            .eq("id", (conv as any).current_flow_id)
            .maybeSingle();

          const blocks: any[] = ((funnel as any)?.flow_blocks || []) as any[];
          const findBlock = (
            id: string | null,
          ) => (id ? blocks.find((b) => b.id === id) : null);

          let currentBlock: any = findBlock((conv as any).current_block_id);

          // [AI_RECEIPT_PENDING_MEDIA — FASE 23.2] O buffer de comprovante
          // agora é salvo ANTES do grouping/lock (v2, mais acima), pois os
          // returns de defer ("debounced") e de lock ("conversation_locked")
          // impediam este ponto de rodar e o comprovante era perdido.

          // Refined lock check for funnels (smart pause / timeout)
          if (conv?.bot_locked_until && !(payload as any).__is_resume) {
            const lockTime = new Date(conv.bot_locked_until).getTime();
            if (Date.now() < lockTime) {
              // If it's an interactive block waiting for the lead, allow incoming messages even while
              // bot_locked_until is set for the timeout window. Lead answers must wake the block up.
              const interuptable = [
                "input",
                "question",
                "pergunta",
                "user_input",
                "wait_input",
                "wait_response",
                "ia_pergunta",
                "buttons",
                "ai_receipt",
              ].includes(currentBlock?.type);
              if (
                forceProcessing ||
                (interuptable && !currentBlock.data?.message_buffer_enabled)
              ) {
                console.log(
                  "[uazapi-webhook] bot_locked_until set for timeout, but processing incoming message anyway",
                );
              } else {
                console.log(
                  "[uazapi-webhook] funnel skip: bot locked until",
                  conv.bot_locked_until,
                );
                if (lockAcquired) {
                  await releaseConversationLock(supabase, conversationId);
                }
                return new Response(
                  JSON.stringify({ ok: true, skipped: "bot_locked" }),
                  {
                    status: 200,
                    headers: {
                      ...corsHeaders,
                      "Content-Type": "application/json",
                    },
                  },
                );
              }
            }
          }
          let flowVariables: Record<string, any> = {
            ...(((conv as any).flow_variables) || {}),
          };

          // CRITICAL: Merge in lead's custom fields to make variables "global and reusable"
          if (conv.lead_id && !isResume) {
            try {
              const { data: lead } = await supabase.from("leads").select(
                "custom_fields, name, email, phone, fbclid, ctwa_clid, campaign_id, adset_id, ad_id, created_at",
              ).eq("id", conv.lead_id).maybeSingle();
              if (lead) {
                // Known fields map
                const leadData: Record<string, any> = {
                  nome: lead.name,
                  email: lead.email,
                  telefone: lead.phone,
                  fbclid: lead.fbclid,
                  ctwa_clid: lead.ctwa_clid,
                  campaign_id: lead.campaign_id,
                  adset_id: lead.adset_id,
                  ad_id: lead.ad_id,
                  lead_created_at: lead.created_at,
                  ...(lead.custom_fields || {}),
                };
                // Fill in only if not already in flowVariables to prioritize current session
                Object.entries(leadData).forEach(([k, v]) => {
                  if (
                    v !== null && v !== undefined &&
                    flowVariables[k] === undefined
                  ) {
                    flowVariables[k] = v;
                  }
                });
                console.log(
                  "[uazapi-webhook] lead_data_merged_to_flow_vars:",
                  Object.keys(leadData),
                );
              }
            } catch (e) {
              console.warn("[uazapi-webhook] lead_merge_error:", e);
            }
          }

          // Make sure current user message is always available as 'resposta' globally
          // ONLY if we are currently at an input block, to avoid polluting from trigger messages.
          // CRITICAL: We also ignore messages that arrived before or very close to the question_sent_at.
          if (norm.kind === "message" && !norm.fromMe && !isResume) {
            const inputTypes = ["input", "question", "pergunta", "user_input", "wait_input", "wait_response", "ia_pergunta", "ai_receipt"];
            const isAtInput = currentBlock && inputTypes.includes(String(currentBlock.type).toLowerCase());
            
            const qSentAtMs = (conv as any).flow_variables?.__waiting_input?.question_sent_at 
              ? new Date((conv as any).flow_variables.__waiting_input.question_sent_at).getTime() 
              : 0;
            const msgAtMs = (norm as any).createdAt ? (norm as any).createdAt * 1000 : Date.now();
            
            // CRITICAL: Check if this message was already consumed as an answer
            const consumedIds = (conv as any).flow_variables?.__consumed_input_message_ids || [];
            const alreadyConsumed = norm.messageId && consumedIds.includes(norm.messageId);

            const isValidTime = qSentAtMs > 0 && msgAtMs > (qSentAtMs + 800);

            if (isAtInput && isValidTime && !alreadyConsumed) {
              const incomingContent = processedContent || norm.content || "";
              if (incomingContent) {
                flowVariables["resposta"] = incomingContent;
                console.log("[uazapi-webhook] resposta_var_updated:", incomingContent.slice(0, 50));
              }
            } else if (isAtInput) {
              console.log("[uazapi-webhook] resposta_var_update_skipped:", { qSentAtMs, msgAtMs, alreadyConsumed });
            }
          }

          let chunksToSend: {
            type: string;
            payload: any;
            show_typing?: boolean;
            typing_duration?: number;
            delay?: number;
            reply_to_message?: boolean;
            source_block_id?: string;
          }[] = [];
          if (healthId) {
            await updateWebhookHealth(supabase, healthId, {
              flow_started: true
            });
          }
          let nextBlockId: string | null = (conv as any).current_block_id;

          let flowCompleted = false;

          // DIAGNOSTIC LOGGING FOR INBOUND
          if (
            norm.kind === "message" && !norm.fromMe && !isResume && !isNewFunnel
          ) {
            console.log("[uazapi-webhook] inbound_diagnostic:", {
              conversation_id: conversationId,
              current_flow_id: (conv as any).current_flow_id,
              current_block_id: (conv as any).current_block_id,
              current_block_type: currentBlock?.type,
              bot_locked_until: conv?.bot_locked_until,
              waiting_input: flowVariables["__waiting_input"],
              received_message: norm.content?.slice(0, 100),
            });
          }

          let handoffToAgent: string | null = null;
          let releaseToOrchestrator = false;
          let closeConversation = false;
          let pendingDelayMs = 0;
          // Espera CRIADA NESTA execução (bloco, duração configurada e instante de entrada). Só ela pode ter o
          // prazo re-ancorado após o envio; esperas pré-existentes (mensagem solta, reentrada) nunca são estendidas.
          let waitCreatedHere: { blockId: string; timeoutMs: number; entryMs: number } | null = null;
          let advancedByInteraction = false;
          let updatedBotLockedUntil = conv?.bot_locked_until || null;
          let receiptRecognizedThisLoop = false;
          let pixelEnteredThisLoop = false;
          const replaceVars = (txt: any) => {
            if (typeof txt !== "string") return txt;
            let result = txt;
            for (const [key, value] of Object.entries(flowVariables)) {
              const reg = new RegExp(`{{${key}}}`, "g");
              if (typeof value === "string" || typeof value === "number") {
                result = result.replace(reg, String(value));
              } else if (value && typeof value === "object") {
                // If it's a media object, try to use its text representation
                const textVal = value.text || value.transcription ||
                  (value.type ? `[${value.type}]` : JSON.stringify(value));
                result = result.replace(reg, String(textVal));
              }
            }
            // Standard variables
            result = result.replace(
              /{{contact_name}}/g,
              (conv as any).contact_name || "",
            );
            result = result.replace(
              /{{name}}/g,
              (conv as any).contact_name || "",
            );
            result = result.replace(
              /{{lead_name}}/g,
              (conv as any).contact_name || "",
            );
            // Variáveis da cobrança (`{{gateway.payment_code}}` etc.) vivem em __gateway: não passam
            // por syncFlowVarsToLead (prefixo "__"), logo nunca são gravadas nos campos do lead.
            {
              const _gwVars = flowVariables["__gateway"];
              if (_gwVars && typeof _gwVars === "object") {
                result = result.replace(
                  /{{\s*gateway\.([a-z_]+)\s*}}/g,
                  (_m: string, k: string) => (_gwVars[k] != null ? String(_gwVars[k]) : ""),
                );
              }
            }
            // [FIX 18/18.1] Nunca vazar placeholders não resolvidos ({{ai.response}} etc.)
            // ao usuário: qualquer {{token}} restante vira string vazia.
            result = result.replace(/{{\s*[\w.]+\s*}}/g, "");
            return result;
          };

          // 1) Consume user's message if at a question/input block
          const inputTypes = [
            "input",
            "question",
            "pergunta",
            "user_input",
            "wait_input",
            "wait_response",
            "ia_pergunta",
            "ai_receipt",
            "charge",
            "buttons",
          ];
          const isAtInputBlock = currentBlock &&
            inputTypes.includes(String(currentBlock.type).toLowerCase());
          const waitingInput = flowVariables["__waiting_input"];

          if (!Array.isArray(flowVariables["__consumed_input_message_ids"])) {
            flowVariables["__consumed_input_message_ids"] = [];
          }
          const consumedIds = flowVariables["__consumed_input_message_ids"];
          const isAlreadyConsumed = norm.messageId &&
            consumedIds.includes(norm.messageId);

          // Check if this message matches the funnel trigger keywords
          // If it does, we ONLY check if NOT at an input block
          let isTriggerMessage = false;
          if (funnel && !isNewFunnel && !isResume && !isAtInputBlock) {
            const { matchesTrigger } = await import("./funnel-matcher.ts");
            isTriggerMessage = matchesTrigger(norm.content, funnel);
          }

          const normCreatedAtMs = (norm as any).createdAt
            ? (norm as any).createdAt * 1000
            : Date.now();
          const questionSentAtMs =
            (waitingInput?.block_id === currentBlock?.id &&
                waitingInput?.question_sent_at)
              ? new Date(waitingInput.question_sent_at).getTime()
              : 0;

          // CRITICAL: A response is ONLY valid if it arrived AFTER the question was sent.
          // If no question was sent yet (questionSentAtMs === 0), it CANNOT be a response.
          const isResponseAfterQuestion = questionSentAtMs > 0 &&
            normCreatedAtMs > (questionSentAtMs + 1000);

          const isSameAsTrigger =
            waitingInput?.trigger_message_id === norm.messageId;

          // Content comparison to avoid echos
          const isEchoContent = waitingInput?.question_text &&
            norm.content?.trim() === waitingInput.question_text.trim();

          // Decide if this is a response to a question
          const isLeadMessage = norm.kind === "message" &&
            norm.fromMe === false &&
            (norm.senderType === "visitor" || !norm.senderType) &&
            (norm.direction === "inbound" || !norm.direction) &&
            !isResume &&
            !isNewFunnel;

          if (isAtInputBlock && !isResume && !isNewFunnel) {
            if (!isLeadMessage) {
              console.log(
                "[uazapi-webhook] question_echo_ignored: fromMe/type mismatch",
                {
                  fromMe: norm.fromMe,
                  senderType: norm.senderType,
                  direction: norm.direction,
                  messageId: norm.messageId,
                },
              );
            } else if (isAlreadyConsumed) {
              console.log(
                "[uazapi-webhook] input_message_already_consumed_ignored:",
                {
                  messageId: norm.messageId,
                },
              );
            } else if (isEchoContent) {
              console.log(
                "[uazapi-webhook] question_echo_ignored: content match",
                {
                  content: norm.content?.slice(0, 50),
                },
              );
            } else if (!isResponseAfterQuestion && questionSentAtMs > 0) {
              console.log(
                "[uazapi-webhook] question_echo_ignored: too early (before question_sent_at)",
                {
                  normCreatedAt: new Date(normCreatedAtMs).toISOString(),
                  questionSentAt: new Date(questionSentAtMs).toISOString(),
                },
              );
            }
          }

          console.log("[uazapi-webhook] answer_processing_eval:", {
            isAtInputBlock,
            isLeadMessage,
            isSameAsTrigger,
            isEchoContent,
            isResponseAfterQuestion,
            isAlreadyConsumed,
            questionSentAtMs,
            normCreatedAtMs,
            waitingInput_block_id: waitingInput?.block_id,
            currentBlock_id: currentBlock?.id,
            norm_message_id: norm.messageId,
          });

          if (
            isAtInputBlock && isLeadMessage && !isSameAsTrigger &&
            !isEchoContent && isResponseAfterQuestion && !isAlreadyConsumed
          ) {
            // Check if it's a valid response time-wise (if we have metadata)
            // Or if metadata is missing, we trust the current state (fallback)
            const questionSentAt = waitingInput?.question_sent_at;
            const canProcessAnswer = !questionSentAt || isResponseAfterQuestion;

            if (canProcessAnswer) {
              const waitingBlockId = waitingInput?.block_id || currentBlock?.id;

              // Fallback for variable name: check multiple fields
              const varName = (waitingInput?.variable_name ||
                currentBlock?.data?.ia_pergunta_variable ||
                currentBlock?.data?.variable_name ||
                currentBlock?.data?.input_variable ||
                currentBlock?.data?.name ||
                "resposta").toString().replace(/{{|}}/g, "");

              console.log("[uazapi-webhook] question_answer_received:", {
                block_id: waitingBlockId,
                variable: varName,
                message_type: norm.media?.type || "text",
                content_preview: norm.content?.slice(0, 50),
              });

              let savedValue: any = null;

              // Handle different media types for input
              if (norm.media?.type === "audio") {
                const transcription = (norm as any).transcription ||
                  (norm.media as any).transcription || (norm.media as any).text;
                const url = norm.media.url || "";
                savedValue = {
                  type: "audio",
                  text: transcription || "",
                  media_url: url,
                  message_id: norm.messageId,
                  rawMessage: norm.media.rawMessage,
                  mime: norm.media.mime,
                };
              } else if (norm.media?.type === "image") {
                const url = norm.media.url || "";
                savedValue = {
                  type: "image",
                  text: norm.content || "",
                  media_url: url,
                  message_id: norm.messageId,
                  rawMessage: norm.media.rawMessage,
                  mime: norm.media.mime,
                };
              } else if (norm.media?.type === "document") {
                const url = norm.media.url || "";
                const filename = norm.media.fileName || "";
                savedValue = {
                  type: "document",
                  text: filename,
                  media_url: url,
                  message_id: norm.messageId,
                  rawMessage: norm.media.rawMessage,
                  mime: norm.media.mime,
                };
              } else if (norm.media?.type === "video") {
                const url = norm.media.url || "";
                savedValue = {
                  type: "video",
                  text: norm.content || "",
                  media_url: url,
                  message_id: norm.messageId,
                  rawMessage: norm.media.rawMessage,
                  mime: norm.media.mime,
                };
              } else if (norm.media?.type === "sticker") {
                savedValue = {
                  type: "sticker",
                  message_id: norm.messageId,
                  rawMessage: norm.media.rawMessage,
                  mime: norm.media.mime,
                };
              } else {
                savedValue = processedContent || norm.content || "";
              }

              // Botões / Menu: a resposta (número ou texto da opção) vira o valor da opção e define a saída.
              let _btnInvalid = false;
              let _btnRoute: string | null = null;
              if (currentBlock?.type === "buttons") {
                const _bopts: any[] = currentBlock.data?.options || [];
                const _raw = typeof savedValue === "string" ? savedValue.trim() : "";
                const _normTxt = (t: any) => String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
                let _hit: any = null;
                const _bid = String((norm as any)?.buttonId || "");
                if (_bid) _hit = _bopts.find((o: any) => String(o.id) === _bid) || null;
                if (_hit) {
                  // clique no botão: o id identifica a opção
                } else if (/^\d{1,2}$/.test(_raw) && Number(_raw) >= 1 && Number(_raw) <= _bopts.length) {
                  _hit = _bopts[Number(_raw) - 1];
                } else if (_raw) {
                  const _n = _normTxt(_raw);
                  _hit = _bopts.find((o: any) => _normTxt(o.label) === _n || (o.value != null && _normTxt(o.value) === _n)) || null;
                }
                if (_hit) {
                  savedValue = String(_hit.value != null && String(_hit.value) !== "" ? _hit.value : _hit.label);
                  _btnRoute = _hit.next_block_id || null;
                } else {
                  _btnInvalid = true;
                }
              }

              // Update both the specific variable and the global "resposta" variable
              if (!_btnInvalid) {
                flowVariables[varName] = savedValue;
                flowVariables["resposta"] = savedValue;

                // Sincroniza imediatamente com o lead
                await syncFlowVarsToLead(
                  supabase,
                  conversationId,
                  flowVariables,
                  { onlyKeys: [varName, "resposta"] },
                );
              }

              console.log(
                "[uazapi-webhook] question_answer_saved_variable:",
                varName,
                "and global resposta =",
                typeof savedValue === "object"
                  ? JSON.stringify(savedValue).slice(0, 100)
                  : String(savedValue).slice(0, 100),
              );

              // [FASE 2.1] Se estamos em um bloco ai_receipt, NÃO seguir pelo caminho genérico
              // de "answer-success" (que avançaria direto para success_next_block_id pulando
              // o case "ai_receipt"). Forçamos a re-entrada no mesmo bloco para que o handler
              // de ai_receipt processe OCR/regex/LLM/fallback e grave as variáveis.
              if (currentBlock?.type === 'buttons' && _btnInvalid) {
                // Resposta que não corresponde a nenhuma opção: não grava variável, repete o menu.
                if (norm.messageId && !consumedIds.includes(norm.messageId)) {
                  consumedIds.push(norm.messageId);
                  flowVariables["__consumed_input_message_ids"] = consumedIds;
                }
                nextBlockId = currentBlock.id;
                advancedByInteraction = true;
              } else if (currentBlock?.type === 'ai_receipt' || currentBlock?.type === 'charge') {
                console.log('[AI_RECEIPT_INBOUND_ROUTE_ENTERED]', {
                  conversation_id: conversationId,
                  block_id: currentBlock.id,
                  has_media: !!norm.media,
                  media_type: norm.media?.type || null,
                  message_id: norm.messageId || null,
                });
                console.log('[AI_RECEIPT_BYPASS_PREVENTED]', {
                  block_id: currentBlock.id,
                  reason: 'force_case_ai_receipt_processing',
                });
                nextBlockId = currentBlock.id;
                advancedByInteraction = true;
                // currentBlock permanece o mesmo: o loop entrará em case "ai_receipt"
                // com hasFreshLeadMessage=true e executará a lógica completa.
              } else {

              // Buffer Logic: only buffer extra messages while we were already waiting.
              // The first valid answer must still advance the flow.
              if (
                currentBlock?.data?.message_buffer_enabled &&
                currentBlock?.data?.message_buffer_seconds &&
                flowVariables["__waiting_input"]?.buffer_collecting === true
              ) {
                const existing = typeof flowVariables[varName] === "string"
                  ? flowVariables[varName]
                  : "";
                const incoming = typeof savedValue === "string"
                  ? savedValue
                  : ((processedContent || norm.content || "") as string);
                flowVariables[varName] = existing
                  ? (existing + "\n" + incoming)
                  : incoming;
                flowVariables["resposta"] = flowVariables[varName];
                const lockUntil = new Date(
                  Date.now() +
                    (currentBlock.data.message_buffer_seconds * 1000),
                ).toISOString();
                await supabase.from("webchat_conversations").update({
                  flow_variables: flowVariables,
                  bot_locked_until: lockUntil,
                }).eq("id", conversationId);
                console.log(
                  "[uazapi-webhook] message buffered, lock until:",
                  lockUntil,
                );
                if (lockAcquired) {
                  await releaseConversationLock(supabase, conversationId);
                }
                return new Response(
                  JSON.stringify({ ok: true, buffered: true }),
                  {
                    headers: {
                      ...corsHeaders,
                      "Content-Type": "application/json",
                    },
                  },
                );
              }

              if (typeof flowVariables[varName] === "string") {
                const val = flowVariables[varName];
                if (/^\S+@\S+\.\S+$/.test(val)) flowVariables["email"] = val;
                if (/^\+?\d[\d\s().-]{6,}$/.test(val)) {
                  flowVariables["telefone"] = val;
                }
              }

              // Handle reaction
              if (currentBlock?.data?.react_to_message && norm.messageId) {
                chunksToSend.push({
                  type: "reaction",
                  payload: {
                    reaction: currentBlock.data.reaction_emoji || "✅",
                    key: {
                      remoteJid: norm.remoteJid,
                      fromMe: norm.fromMe,
                      id: norm.messageId,
                    },
                  },
                  delay: 0,
                  source_block_id: currentBlock.id,
                });
              }

              // ADVANCE: Inbound response MUST use success paths
              // Rules for Unified Pergunta: sim_next_block_id/nao_next_block_id based on AI classification

              const hasAIConfig = !!(currentBlock.data?.ia_pergunta_prompt ||
                currentBlock.data?.sim_next_block_id ||
                currentBlock.data?.nao_next_block_id);

              if (hasAIConfig) {
                console.log(
                  "[uazapi-webhook] pergunta_ai_started:",
                  currentBlock.id,
                );
                console.log(
                  "[uazapi-webhook] pergunta_ai_variable_name:",
                  varName,
                );

                let resolvedText = "";
                let imageUrl = "";
                const variableValue = flowVariables[varName];
                console.log(
                  "[uazapi-webhook] pergunta_ai_variable_value:",
                  `${varName} = ${
                    typeof variableValue === "object"
                      ? JSON.stringify(variableValue)
                      : variableValue
                  }`,
                );

                if (
                  typeof variableValue === "object" && variableValue !== null
                ) {
                  const mediaType = variableValue.type;
                  const mediaUrl = variableValue.media_url;
                  const existingText = variableValue.text;

                  if (
                    mediaType === "audio" &&
                    currentBlock.data?.ia_pergunta_understand_audio !== false
                  ) {
                    if (existingText) {
                      resolvedText = existingText;
                    } else if (mediaUrl) {
                      const transcription = await processMediaToText(
                        supabaseUrl,
                        serviceKey,
                        {
                          kind: "audio",
                          url: mediaUrl,
                          organization_id: (conv as any).organization_id,
                        },
                      );
                      resolvedText = transcription || "[áudio sem transcrição]";
                    }
                  } else if (
                    mediaType === "image" &&
                    currentBlock.data?.ia_pergunta_understand_image !== false
                  ) {
                    imageUrl = mediaUrl;
                    resolvedText = existingText || "";
                  } else {
                    resolvedText = existingText ||
                      (mediaType ? `[${mediaType}]` : "");
                  }
                } else {
                  resolvedText = String(variableValue || "");
                }

                // If resolvedText is empty but we have processedContent/norm.content, use it as fallback
                if (!resolvedText && !imageUrl) {
                  resolvedText = processedContent || (typeof norm.content === "string" ? norm.content : "");
                  console.log("[uazapi-webhook] pergunta_ai_resolved_text_fallback:", resolvedText);
                }

                if (!resolvedText && !imageUrl && !isResume) {
                  console.warn("[uazapi-webhook] pregunta_ai_aborted: no text or image to classify");
                  if (lockAcquired) {
                    await releaseConversationLock(supabase, conversationId);
                  }
                  return new Response(JSON.stringify({ ok: true, error: "no_content_to_classify" }), {
                    headers: { ...corsHeaders, "Content-Type": "application/json" },
                  });
                }

                const promptTemplate = currentBlock.data?.ia_pergunta_prompt ||
                  `Você é um classificador de resposta de lead.
Analise a mensagem abaixo e responda exclusivamente com uma das opções:

#sim
#não

Regras:
- Responda #sim se o lead demonstrou interesse, concordância, autorização, confirmação, aceitação ou intenção positiva.
- Responda #não se o lead recusou, negou, demonstrou desinteresse, pediu para parar, reclamou ou respondeu negativamente.
- Se a resposta for ambígua, curta, áudio sem transcrição ou impossível de entender, responda #não.
- Não explique.
- Não adicione texto fora de #sim ou #não.

Mensagem do lead:
{{variavel}}`;

                const aiClass = await classifyAnswer(
                  promptTemplate,
                  resolvedText,
                  imageUrl,
                  (conv as any).organization_id,
                  replaceVars,
                );
                console.log(
                  "[uazapi-webhook] question_ai_classification:",
                  aiClass,
                );
                console.log(
                  "[uazapi-webhook] pergunta_ai_route_selected:",
                  `route = ${aiClass === "sim" ? "sim" : "nao"}`,
                );

                if (aiClass === "sim") {
                  nextBlockId = currentBlock.data?.sim_next_block_id ||
                    currentBlock.data?.true_next_block_id ||
                    currentBlock.data?.success_next_block_id ||
                    currentBlock.next_block_id;
                } else {
                  nextBlockId = currentBlock.data?.nao_next_block_id ||
                    currentBlock.data?.false_next_block_id || null;
                }
              } else {
                // Fallback to standard routing if no AI config.
                // Aguarda Resposta has one success output: the normal Próximo Bloco / next_block_id.
                nextBlockId = waitingInput?.success_next_block_id ||
                  currentBlock?.next_block_id ||
                  currentBlock?.data?.true_next_block_id ||
                  currentBlock?.data?.success_next_block_id ||
                  currentBlock?.data?.sim_next_block_id ||
                  null;
              }

              if (currentBlock?.type === "buttons" && _btnRoute) nextBlockId = _btnRoute;

              console.log("[uazapi-webhook] question_success_execute:", {
                waiting_block_id: waitingBlockId,
                next_block_id: nextBlockId,
                hasAIConfig,
                waitingInput_success_id: waitingInput?.success_next_block_id,
                currentBlock_true_id: currentBlock?.data?.true_next_block_id,
                currentBlock_success_id: currentBlock?.data
                  ?.success_next_block_id,
              });

              if (!nextBlockId) {
                console.error(
                  "[uazapi-webhook] input_success_error: nextBlockId is empty",
                  {
                    block_id: currentBlock?.id,
                    block_data: currentBlock?.data,
                  },
                );
              }

              // Reivindica ATOMICAMENTE a espera antes de avançar (e de qualquer
              // envio): se um timeout já a reivindicou, esta resposta não avança a
              // mesma espera uma segunda vez.
              if (!(payload as any).__recovery_context && waitingInput?.question_sent_at) {
                const _aclaim = await claimWait(supabase, {
                  conversationId: conversationId as string,
                  expectedBlockId: waitingInput?.block_id || (conv as any).current_block_id,
                  by: "answer",
                  nowMs: Date.now(),
                });
                if (!_aclaim.won && !claimLossIsFinal("answer", _aclaim)) {
                  // falha de infraestrutura: NÃO descarta a resposta do lead (comportamento anterior)
                  console.warn("[uazapi-webhook] question_answer_claim_unavailable (segue sem a proteção):", _aclaim.reason);
                }
                if (!_aclaim.won && claimLossIsFinal("answer", _aclaim)) {
                  if (lockAcquired) {
                    await releaseConversationLock(supabase, conversationId as string);
                  }
                  console.log("[uazapi-webhook] question_answer_claim_lost:", _aclaim.reason);
                  return new Response(
                    JSON.stringify({ ok: true, skipped: "wait_already_claimed", reason: _aclaim.reason }),
                    { headers: { ...corsHeaders, "Content-Type": "application/json" } },
                  );
                }
              }

              // Mark as answered and record metadata
              flowVariables["__waiting_input"] = {
                ...(waitingInput || {}),
                block_id: waitingBlockId,
                variable_name: varName,
                answered: true,
                answered_at: new Date().toISOString(),
                answer_text: flowVariables[varName],
                answer_message_id: norm.messageId,
              };

              // Track consumed message IDs to prevent re-use in multiple questions
              if (norm.messageId) {
                if (!consumedIds.includes(norm.messageId)) {
                  consumedIds.push(norm.messageId);
                  flowVariables["__consumed_input_message_ids"] = consumedIds;
                  console.log(
                    "[uazapi-webhook] input_message_consumed:",
                    norm.messageId,
                  );
                }
              }

              updatedBotLockedUntil = null; // Clear timeout
              advancedByInteraction = true;

              console.log(
                "[uazapi-webhook] question_success_after_new_message_only:",
                {
                  block_id: waitingBlockId,
                  next_block_id: nextBlockId,
                  messageId: norm.messageId,
                },
              );

              console.log(
                "[uazapi-webhook] input_success_path_advancing_to:",
                nextBlockId,
              );

              // Important: find the actual block object for the next loop
              currentBlock = findBlock(nextBlockId);
              } // [FASE 2.1] close: else branch para blocos não-ai_receipt
            } else {
              console.log(
                "[uazapi-webhook] input_answer_rejected: too early (before question_sent_at)",
              );
            }
          } else if (
            isResume && (payload as any).paymentResume === true &&
            (currentBlock?.type === "ai_receipt" || currentBlock?.type === "charge")
          ) {
            // Retomada disparada pela confirmação/instruções do gateway: NÃO é timeout de pergunta.
            // Cai direto no loop; o gate de `ai_receipt` / o bloco `charge` decidem a saída.
            console.log("[payments] payment_resume_enter", {
              block_id: currentBlock?.id,
              type: currentBlock?.type,
            });
            delete flowVariables["__waiting_input"];
            delete flowVariables["waiting_for_input"];
          } else if (
            isAtInputBlock && isResume &&
            !(payload as any).__recovery_context
          ) {
            // FASE 2.3 — causa-raiz do 2º piloto: este bloco de
            // pré-checagem (question/timeout) existe para o ciclo real de
            // "pergunta em espera" do funil, e sua lógica de timeout pode
            // desviar `currentBlock` para o `false_next_block_id`/
            // `timeout_next_block_id` configurado no bloco — que para
            // este `ai_receipt` específico é um bloco tipo `message`, não
            // outro `ai_receipt`. Chamadas de recuperação (`execute_recovery`)
            // reusam `__is_resume=true` para reaproveitar o restante do
            // caminho oficial, mas NÃO devem entrar nesta pré-checagem —
            // elas precisam cair direto no loop de blocos abaixo, onde
            // `case "ai_receipt"` já tem sua própria lógica de replay do
            // pending-media, independente de qualquer estado de
            // `__waiting_input`/timeout.
            console.log("[uazapi-webhook] resume_input_block_check:", {
              block_id: currentBlock?.id,
              waiting_input: waitingInput,
              now: new Date().toISOString(),
            });
            const now = Date.now();
            const timeoutAtMs = waitingInput?.timeout_at
              ? new Date(waitingInput.timeout_at).getTime()
              : (conv?.bot_locked_until
                ? new Date(conv.bot_locked_until).getTime()
                : 0);

            // CRITICAL: Before executing timeout, check if an answer was ALREADY saved
            const varName = waitingInput?.variable_name ||
              currentBlock?.data?.variable_name ||
              currentBlock?.data?.input_variable ||
              currentBlock?.data?.name ||
              "resposta";
            // PHASE 2.3C: For ai_receipt, NEVER trust residual flowVariables[varName] —
            // it reuses "resposta" from the prior wait_response and would always look
            // "already answered" on first resume. Only the explicit answered flag or a
            // post-WAIT_START answer_message_id count as a real answer.
            const isAiReceiptBlock = currentBlock?.type === "ai_receipt";
            const waitStartMs = waitingInput?.question_sent_at
              ? new Date(waitingInput.question_sent_at).getTime()
              : 0;
            const answerMsgAtMs = waitingInput?.answer_message_at
              ? new Date(waitingInput.answer_message_at).getTime()
              : 0;
            const hasPostWaitAnswerMsg = !!waitingInput?.answer_message_id &&
              (answerMsgAtMs === 0 || answerMsgAtMs >= waitStartMs);

            const alreadyAnswered = isAiReceiptBlock
              ? (waitingInput?.answered === true || hasPostWaitAnswerMsg)
              : (waitingInput?.answered === true || (
                flowVariables[varName] !== undefined &&
                flowVariables[varName] !== null &&
                flowVariables[varName] !== "" &&
                flowVariables[varName] !== "..." &&
                flowVariables[varName] !== "waiting..." &&
                flowVariables[varName] !== "pode enviar?" && // Extra guard: never treat question text as answer
                flowVariables[varName] !== waitingInput?.question_text
              ));

            if (isAiReceiptBlock) {
              console.log("[AI_RECEIPT_ALREADY_ANSWERED_CHECK]", {
                conversation_id: conversationId,
                block_id: currentBlock?.id,
                answered_flag: waitingInput?.answered,
                has_post_wait_answer_msg: hasPostWaitAnswerMsg,
                already_answered: alreadyAnswered,
              });
            }

            // GHOST CLEANUP HELPER: clears bot_locked_until + __waiting_input so the
            // conversation does not reappear in the resume-cron backlog indefinitely.
            const cleanupGhost = async (reason: string) => {
              try {
                const cleanedVars = { ...(flowVariables || {}) };
                delete cleanedVars["__waiting_input"];
                delete cleanedVars["waiting_for_input"];
                await supabase
                  .from("webchat_conversations")
                  .update({
                    bot_locked_until: null,
                    flow_variables: cleanedVars,
                  })
                  .eq("id", conversationId);
                console.log(
                  `[uazapi-webhook] ghost_cleanup_done (${reason}) for conv ${conversationId}`,
                );
              } catch (e) {
                console.warn(
                  `[uazapi-webhook] ghost_cleanup_failed (${reason}):`,
                  e,
                );
              }
            };

            if (alreadyAnswered) {
              console.log(
                "[uazapi-webhook] resume_funnel_aborted: answer already detected",
                {
                  block_id: currentBlock?.id,
                  variable: varName,
                  answered_flag: waitingInput?.answered,
                },
              );

              await cleanupGhost("already_handled_by_inbound");

              if (lockAcquired) {
                await releaseConversationLock(supabase, conversationId);
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  skipped: "already_handled_by_inbound",
                  ghost_cleaned: true,
                }),
                {
                  headers: {
                    ...corsHeaders,
                    "Content-Type": "application/json",
                  },
                },
              );
            } else if (now >= timeoutAtMs) {
              // EXTRA CHECK: Verify if there are any inbound messages after question_sent_at
              const { data: recentMessages } = await supabase
                .from("webchat_messages")
                .select("id, content, created_at")
                .eq("conversation_id", conversationId)
                .eq("direction", "inbound")
                .gt(
                  "created_at",
                  waitingInput?.question_sent_at || new Date(0).toISOString(),
                )
                .order("created_at", { ascending: false })
                .limit(1);

              if (recentMessages && recentMessages.length > 0) {
                // A mensagem do lead é gravada logo na chegada; a execução que a
                // consome (agrupamento, classificação) ainda pode estar em andamento.
                // Limpar a espera agora descartaria a RESPOSTA do lead. Só limpamos
                // se a mensagem for antiga o bastante para essa execução já ter
                // terminado; se for recente, o timeout recua sem tocar em nada.
                const _inboundAgeMs = Date.now() - Date.parse(String((recentMessages[0] as any).created_at ?? ""));
                if (Number.isFinite(_inboundAgeMs) && _inboundAgeMs < 60_000) {
                  if (lockAcquired) {
                    await releaseConversationLock(supabase, conversationId as string);
                  }
                  return new Response(
                    JSON.stringify({ ok: true, skipped: "inbound_in_flight" }),
                    { headers: { ...corsHeaders, "Content-Type": "application/json" } },
                  );
                }
                console.log(
                  "[uazapi-webhook] timeout_aborted: recent inbound message detected",
                  recentMessages[0].id,
                );
                await cleanupGhost("recent_message_detected");
                if (lockAcquired) {
                  await releaseConversationLock(supabase, conversationId);
                }
                return new Response(
                  JSON.stringify({
                    ok: true,
                    skipped: "recent_message_detected",
                    ghost_cleaned: true,
                  }),
                  {
                    headers: {
                      ...corsHeaders,
                      "Content-Type": "application/json",
                    },
                  },
                );
              }

              // TIMEOUT REACHED
              console.log(
                "[uazapi-webhook] question_timeout_no_answer:",
                currentBlock?.id,
              );
              console.log("[uazapi-webhook] question_timeout_execute:", {
                block_id: currentBlock?.id,
                timeout_at: waitingInput?.timeout_at,
                now: new Date().toISOString(),
                timeout_next_block_id: waitingInput?.timeout_next_block_id ||
                  currentBlock?.data?.false_next_block_id ||
                  currentBlock?.data?.timeout_next_block_id,
                is_nnn: (waitingInput?.timeout_next_block_id ||
                  currentBlock?.data?.false_next_block_id ||
                  currentBlock?.data?.timeout_next_block_id) ===
                  "block_1780197052355_26era1814",
              });

              // CRITICAL: Timeout NUNCA pode usar caminhos de sucesso
              // Rules: false_next_block_id -> timeout_next_block_id
              nextBlockId = waitingInput?.timeout_next_block_id ||
                currentBlock?.data?.false_next_block_id ||
                currentBlock?.data?.timeout_next_block_id ||
                null;

              console.log(
                "[uazapi-webhook] question_timeout_next_id:",
                nextBlockId,
              );

              if (!nextBlockId) {
                console.error(
                  "[uazapi-webhook] question_timeout_missing_next_id: no path configured for timeout",
                  {
                    block_id: currentBlock?.id,
                    data: currentBlock?.data,
                  },
                );
                // Sem caminho de timeout: NADA a executar. Nunca enviar conteúdo de
                // "sucesso" por engano; também não deixar o timer vencido para sempre
                // (isso fazia a conversa ser reescolhida a cada ciclo). Libera o timer,
                // sem enviar nada, sem avançar bloco e sem tocar em last_message_at; a
                // espera segue aberta para uma resposta futura do lead.
                const _rel = await releaseTimeoutWithoutPath(supabase, {
                  conversationId: conversationId as string,
                  expectedBlockId: (conv as any).current_block_id,
                  expectedWaitKey: (payload as any).expected_wait?.wait_key ?? null,
                  nowMs: Date.now(),
                });
                if (lockAcquired) {
                  await releaseConversationLock(supabase, conversationId);
                }
                const _relBody = _rel === "released"
                  ? { ok: true, skipped: "timeout_no_path_released" }
                  : _rel === "stale"
                  ? { ok: true, skipped: "stale_resume" }
                  : _rel === "already_claimed" || _rel === "conflict"
                  ? { ok: true, skipped: "wait_already_claimed" }
                  : { ok: true, error: "timeout_release_failed" };
                return new Response(JSON.stringify(_relBody), {
                  headers: { ...corsHeaders, "Content-Type": "application/json" },
                });
              }

              // Reivindica ATOMICAMENTE esta espera ANTES de qualquer envio: se a
              // resposta do lead (ou outra retomada) já a reivindicou, ou se a espera
              // já mudou, este timeout recua sem enviar nada (nada de avanço duplo).
              const _tclaim = await claimWait(supabase, {
                conversationId: conversationId as string,
                expectedBlockId: (conv as any).current_block_id,
                expectedWaitKey: (payload as any).expected_wait?.wait_key ?? null,
                by: "timeout",
                nowMs: Date.now(),
                // o timeout vai AVANÇAR (e enviar): a conversa sobe na caixa de entrada como antes
                extra: { last_message_at: new Date().toISOString() },
              });
              if (!_tclaim.won) {
                if (lockAcquired) {
                  await releaseConversationLock(supabase, conversationId as string);
                }
                console.log("[uazapi-webhook] question_timeout_claim_lost:", _tclaim.reason);
                const _cb = _tclaim.reason === "stale"
                  ? { ok: true, skipped: "stale_resume" }
                  : _tclaim.reason === "already_claimed" || _tclaim.reason === "conflict"
                  ? { ok: true, skipped: "wait_already_claimed" }
                  : { ok: true, error: "timeout_claim_failed" };
                return new Response(JSON.stringify(_cb), {
                  headers: { ...corsHeaders, "Content-Type": "application/json" },
                });
              }

              // Clear waiting state
              delete flowVariables["__waiting_input"];
              delete flowVariables["waiting_for_input"];

              // Clear lock
              updatedBotLockedUntil = null;
              currentBlock = findBlock(nextBlockId);
            } else {
              // NOT YET TIMEOUT
              console.log("[uazapi-webhook] question_block_still_waiting:", {
                block_id: waitingInput?.block_id,
                timeout_at: waitingInput?.timeout_at,
                remaining_ms: timeoutAtMs - now,
              });
              updatedBotLockedUntil = waitingInput?.timeout_at;
              currentBlock = null; // stop loop
            }
          }

          // 2) Walk passive blocks and emit chunks until we need user input or a release
          let safety = 0;
          if (!isResume && !isNewFunnel) {
            console.log("[uazapi-webhook] funnel_started_normal:", {
              conversation_id: conversationId,
              current_block_id: currentBlock?.id,
            });
          }
          console.log(
            `[uazapi-webhook] funnel_run_loop_start: conversation=${conversationId} start_block=${currentBlock?.id}`,
          );
          let loop_iteration = 0;
          while (currentBlock && safety < 100) {
            safety++;
            loop_iteration++;
            const b = currentBlock;
            console.log(
              `[uazapi-webhook] loop_iteration=${loop_iteration} block_id=${b.id} type=${b.type} data=${
                JSON.stringify(b.data)
              } nextBlockId_before=${nextBlockId}`,
            );

            // STOP GUARD WITHIN LOOP
            const { data: loopConv } = await supabase
              .from("webchat_conversations")
              .select("flow_variables, status")
              .eq("id", conversationId)
              .single();
            
            if (loopConv?.flow_variables?.__manual_stop === true || loopConv?.status !== 'bot_active') {
              console.log(`[uazapi-webhook] loop_break: manual_stop or status_change detected for ${conversationId}`);
              currentBlock = null;
              break;
            }

            switch (String(b.type).toLowerCase()) {
              case "message": {
                if (b.data?.content) {
                  const delay = b.data.delay_ms || 0;
                  const typing_duration_raw = b.data.typing_duration_ms ?? 2000;
                  const show_typing = b.data.show_typing ?? true;
                  
                  // NEW LOGIC: Presence must be part of delay, never sum.
                  const total_wait_ms = delay;
                  const typing_duration = Math.min(typing_duration_raw, total_wait_ms);
                  const payload = { text: replaceVars(b.data.content) };
                  
                  console.log(`[uazapi-webhook] presence_config_loaded: block_id=${b.id} block_type=message show_typing=${show_typing} configured_typing=${typing_duration_raw}ms resolved_typing=${typing_duration}ms total_delay=${total_wait_ms}ms`);
                  if (typing_duration_raw > total_wait_ms) console.log(`[uazapi-webhook] timing_overlap_resolved: block_id=${b.id} typing reduced to match total delay`);

                  chunksToSend.push({
                    type: "text",
                    payload: payload,
                    show_typing: show_typing,
                    typing_duration: typing_duration,
                    delay: pendingDelayMs + total_wait_ms,
                    reply_to_message: b.data.reply_to_message,
                    source_block_id: b.id,
                  });
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "image": {
                if (b.data?.image_url) {
                  const delay = b.data.delay_ms || 0;
                  const payload = {
                    url: b.data.image_url,
                    type: "image",
                    caption: replaceVars(b.data.content || ""),
                    image_alt: b.data.image_alt,
                  };
                  console.log(
                    `[uazapi-webhook] chunk_push source_block_id=${b.id} type=media_image payload=${
                      JSON.stringify(payload)
                    }`,
                  );
                  chunksToSend.push({
                    type: "media",
                    payload: payload,
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                    source_block_id: b.id,
                  });
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "video": {
                const delay = b.data?.delay_ms || 0;
                const payload = {
                  url: b.data.video_url,
                  type: "video",
                  caption: replaceVars(b.data.content || ""),
                };
                console.log(
                  `[uazapi-webhook] chunk_push source_block_id=${b.id} type=media_video payload=${
                    JSON.stringify(payload)
                  }`,
                );
                if (
                  b.data?.video_url &&
                  (b.data.video_type === "file" || !b.data.video_type)
                ) {
                  chunksToSend.push({
                    type: "media",
                    payload: payload,
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                  });
                } else if (b.data?.video_url) {
                  // External link for YouTube/Vimeo
                  const textPayload = {
                    text: (b.data.content
                      ? replaceVars(b.data.content) + "\n"
                      : "") + b.data.video_url,
                  };
                  console.log(
                    `[uazapi-webhook] chunk_push source_block_id=${b.id} type=text_video_link payload=${
                      JSON.stringify(textPayload)
                    }`,
                  );
                  chunksToSend.push({
                    type: "text",
                    payload: textPayload,
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                  });
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "audio": {
                if (b.data?.audio_url) {
                  const delay = b.data.delay_ms || 0;
                  const show_typing = b.data.show_typing ?? true;
                  const typing_duration_raw = b.data.typing_duration_ms ?? 6000;
                  
                  // NEW LOGIC: Presence must be part of delay, never sum.
                  const total_wait_ms = delay;
                  const typing_duration = Math.min(typing_duration_raw, total_wait_ms);
                  
                  console.log(`[uazapi-webhook] presence_config_loaded: block_id=${b.id} block_type=audio show_typing=${show_typing} configured_recording=${typing_duration_raw}ms resolved_recording=${typing_duration}ms total_delay=${total_wait_ms}ms`);
                  if (typing_duration_raw > total_wait_ms) console.log(`[uazapi-webhook] timing_overlap_resolved: block_id=${b.id} recording reduced to match total delay`);

                  chunksToSend.push({
                    type: "audio",
                    payload: {
                      url: b.data.audio_url,
                      ptt: b.data.ptt !== false,
                    },
                    show_typing: show_typing,
                    typing_duration: typing_duration,
                    delay: pendingDelayMs + total_wait_ms,
                  });
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "document": {
                const docs = b.data?.document_urls || (b.data?.document_url
                  ? [{
                    url: b.data.document_url,
                    name: b.data.file_name || "documento.pdf",
                  }]
                  : []);

                if (docs.length > 0) {
                  const delay = b.data.delay_ms || 0;
                  for (let dIdx = 0; dIdx < docs.length; dIdx++) {
                    const doc = docs[dIdx];
                    chunksToSend.push({
                      type: "media",
                      payload: {
                        url: doc.url,
                        type: "document",
                        fileName: doc.name,
                        caption: dIdx === docs.length - 1
                          ? replaceVars(b.data.content || "")
                          : "",
                      },
                      show_typing: b.data.show_typing,
                      typing_duration: b.data.typing_duration_ms,
                      delay: dIdx === 0 ? pendingDelayMs + delay : 1000, // Small gap between multiple files
                    });
                  }
                } else {
                  console.warn(
                    `[uazapi-webhook] document block skipped: empty document_url(s) (block: ${b.id})`,
                  );
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "link": {
                if (b.data?.link_url) {
                  const delay = b.data.delay_ms || 0;
                  chunksToSend.push({
                    type: "text",
                    payload: {
                      text: (b.data.link_title
                        ? `*${replaceVars(b.data.link_title)}*\n`
                        : "") +
                        (b.data.link_description
                          ? replaceVars(b.data.link_description) + "\n"
                          : "") +
                        b.data.link_url,
                    },
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                  });
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "pix_button": {
                if (b.data?.pix_key && b.data?.pix_type) {
                  console.log(`[pix_button_block_enter] flow_id=${funnel.id} block_id=${b.id} conversation_id=${conversationId}`);
                  const delay = b.data.delay_ms || 0;
                  
                  const pixPayload = {
                    pixType: b.data.pix_type,
                    pixKey: replaceVars(b.data.pix_key),
                    pixName: replaceVars(b.data.pix_name || "Pix"),
                    merchantName: replaceVars(b.data.pix_name || "Pix"), // UazAPI use merchantName
                    allow_pix_text_fallback: (b.data as any).allow_pix_text_fallback ?? true
                  };

                  console.log(`[pix_button_payload_final] flow_id=${funnel.id} payload=${JSON.stringify(pixPayload)}`);

                  chunksToSend.push({
                    type: "pix_button",
                    payload: pixPayload,
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                    source_block_id: b.id
                  });
                } else {
                  console.warn(`[pix_button_validation_failed] flow_id=${funnel.id} block_id=${b.id} - Missing pix_key or pix_type`);
                }
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "copy_button": {
                const copyLabel = replaceVars(b.data?.copy_label || "");
                const copyValue = replaceVars(b.data?.copy_value || "");
                const copyCaption = replaceVars(b.data?.copy_caption || "");
                if (copyLabel.trim() && copyValue.trim()) {
                  const delay = b.data.delay_ms || 0;
                  console.log(`[copy_button_block_enter] flow_id=${funnel.id} block_id=${b.id} conversation_id=${conversationId} has_image=${!!b.data?.image_url}`);
                  chunksToSend.push({
                    type: "copy_button",
                    // `url` (imagem) passa pelo refresh/validação de mídia do loop de envio.
                    payload: {
                      url: replaceVars(b.data?.image_url || "").trim() || undefined,
                      label: copyLabel,
                      value: copyValue,
                      caption: copyCaption.trim() || undefined,
                    },
                    show_typing: false,
                    delay: pendingDelayMs + delay,
                    source_block_id: b.id,
                  });
                } else {
                  console.warn(`[copy_button_validation_failed] flow_id=${funnel.id} block_id=${b.id} - Missing copy_label or copy_value`);
                }
                // Não espera o clique: segue para o próximo bloco.
                pendingDelayMs = 0;
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "charge": {
                // Bloco Cobrança: gera o instrumento, guarda `gateway.*` na execução e avança.
                // O envio da mensagem e a espera pelo pagamento acontecem nos blocos seguintes.
                const _answer = typeof flowVariables["__charge_answer"] === "string"
                  ? String(flowVariables["__charge_answer"]).trim()
                  : "";
                const _need = flowVariables["__charge_need"];
                if (_answer && _need === "name") flowVariables["__charge_asked_name"] = _answer;
                if (_answer && _need === "email") {
                  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(_answer)) flowVariables["__charge_asked_email"] = _answer;
                }
                if (_answer) {
                  // A resposta ao pedido de nome/e-mail foi consumida AQUI: o bloco seguinte (ex.: Reconhecer
                  // comprovante) não pode tratá-la como mensagem nova do lead.
                  const _mid = (norm as any)?.messageId;
                  if (!Array.isArray(flowVariables["__consumed_input_message_ids"])) flowVariables["__consumed_input_message_ids"] = [];
                  if (_mid && !flowVariables["__consumed_input_message_ids"].includes(_mid)) flowVariables["__consumed_input_message_ids"].push(_mid);
                }
                delete flowVariables["__charge_answer"];
                delete flowVariables["__charge_need"];

                const _cb = await runChargeBlock({
                  sb: supabase,
                  fetch: (u, i) => fetch(u, i),
                  blockId: b.id,
                  blockData: b.data || {},
                  conversationId: conversationId as string,
                  flowId: (funnel as any).id,
                  organizationId: (conv as any).organization_id,
                  leadId: (conv as any).lead_id || null,
                  whatsappDisplayName: (conv as any).visitor_name || (conv as any).contact_name || null,
                  flowVariables,
                  replaceVars,
                });
                console.log("[payments] charge_block_outcome", { block_id: b.id, kind: _cb.kind, need: (_cb as any).need });

                if (_cb.kind === "need_input") {
                  const _ask = _cb.need === "name"
                    ? (b.data?.ask_name_message || "¿Cuál es tu nombre completo?")
                    : (b.data?.ask_email_message || "¿Cuál es tu correo electrónico?");
                  chunksToSend.push({
                    type: "text",
                    payload: { text: replaceVars(_ask) },
                    show_typing: b.data?.show_typing,
                    delay: pendingDelayMs,
                    source_block_id: b.id,
                  });
                  const _nowIso = new Date().toISOString();
                  flowVariables["__charge_need"] = _cb.need;
                  flowVariables["waiting_for_input"] = true;
                  flowVariables["__waiting_input"] = {
                    block_id: b.id,
                    variable_name: "__charge_answer",
                    question_sent_at: _nowIso,
                    question_text: replaceVars(_ask),
                    timeout_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
                    is_timeout: false,
                    success_next_block_id: b.id,
                    timeout_next_block_id: null,
                    question_sent: true,
                    answered: false,
                    answer_text: null,
                    answered_at: null,
                    trigger_message_id: (norm as any)?.messageId || null,
                  };
                  pendingDelayMs = 0;
                  nextBlockId = b.id;
                  await supabase.from("webchat_conversations").update({
                    flow_variables: flowVariables,
                    current_block_id: b.id,
                    flow_completed: false,
                  }).eq("id", conversationId);
                  currentBlock = null;
                  safety = 1000;
                  break;
                }

                // Variáveis sobrevivem à pausa/retomada (flow_variables da conversa), fora dos campos do lead.
                flowVariables["__gateway"] = { ..._cb.vars, charge_id: (_cb as any).chargeId ?? _cb.vars.charge_id };

                if (_cb.kind === "awaiting_instructions") {
                  // Voucher ainda incompleto: não avança; o evento do gateway retoma a mesma execução.
                  pendingDelayMs = 0;
                  nextBlockId = b.id;
                  await supabase.from("webchat_conversations").update({
                    flow_variables: flowVariables,
                    current_block_id: b.id,
                    flow_completed: false,
                  }).eq("id", conversationId);
                  currentBlock = null;
                  safety = 1000;
                  break;
                }

                pendingDelayMs = 0;
                nextBlockId = (_cb.kind === "error" && b.data?.error_next_block_id)
                  ? b.data.error_next_block_id
                  : (b.next_block_id || null);
                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "pixel": {
                pixelEnteredThisLoop = true;
                const pageId = b.data?.pixel_page_id;
                const blockPixelId = b.data?.pixel_name || b.data?.pixel_id;
                const eventName = b.data.pixel_event_type || b.data.event_name || "Purchase";
                console.log(`[pixel_block_enter] conversation: ${conversationId}, block: ${b.id}, event: ${eventName}, pageId: ${pageId}, blockPixelId: ${blockPixelId}`);
                
                if (pageId || blockPixelId) {
                  try {
                    // Phase 4: Deduplication
                    // Critério: conversation_id + pixel_block_id
                    const { data: existingPurchase } = await supabase
                      .from("purchase_audit")
                      .select("id")
                      .eq("conversation_id", conversationId)
                      .eq("pixel_block_id", b.id)
                      .eq("purchase_status", "success")
                      .maybeSingle();

                    if (existingPurchase) {
                      console.log(`[pixel_dedup_blocked] PURCHASE_DUPLICATE_BLOCKED for block ${b.id}`);
                      await supabase.from("purchase_audit").insert({
                        conversation_id: conversationId,
                        lead_id: (conv as any).lead_id,
                        pixel_block_id: b.id,
                        event_name: eventName,
                        purchase_status: "duplicate",
                        purchase_source: "webhook"
                      });
                      nextBlockId = b.next_block_id || null;
                      currentBlock = findBlock(nextBlockId);
                      break;
                    }

                    // Phase 5: Validation
                    const valueRaw = b.data.pixel_item_value;
                    let valueStr = valueRaw ? replaceVars(valueRaw) : undefined;
                    
                    if (valueRaw && valueStr === valueRaw && flowVariables[valueRaw] !== undefined) {
                      valueStr = String(flowVariables[valueRaw]);
                    }

                    // Cobrança por gateway paga e entregue NESTA execução: valor e moeda vêm da cobrança.
                    // Só atua quando há __gateway.status === "paid"; fora disso o bloco se comporta como antes.
                    const _gwPix: any = (flowVariables as any).__gateway;
                    const _gwPixPaid = _gwPix && _gwPix.status === "paid" && _gwPix.value != null && _gwPix.currency ? _gwPix : null;
                    if (_gwPixPaid && (!valueStr || !Number.isFinite(parseFloat(String(valueStr).replace(",", "."))))) {
                      valueStr = String(_gwPixPaid.value);
                    }
                    const numericValue = valueStr ? parseFloat(valueStr.replace(",", ".")) : NaN;
                    if (eventName === "Purchase" && (isNaN(numericValue) || numericValue <= 0)) {
                      console.error(`[pixel_value_invalid] PIXEL_VALUE_INVALID: ${valueStr}`);
                      await supabase.from("purchase_audit").insert({
                        conversation_id: conversationId,
                        lead_id: (conv as any).lead_id,
                        pixel_block_id: b.id,
                        event_name: eventName,
                        purchase_status: "failed",
                        purchase_source: "webhook",
                        error_details: { error_code: "PIXEL_VALUE_INVALID", value: valueStr }
                      });
                      nextBlockId = b.next_block_id || null;
                      currentBlock = findBlock(nextBlockId);
                      break;
                    }

                    // 2. Find integration
                    let query = supabase.from("facebook_lead_integrations").select("pixel_id, pixel_access_token, page_id").eq("is_active", true);
                    if (pageId) {
                      query = query.eq("page_id", pageId);
                    } else if (blockPixelId) {
                      query = query.eq("pixel_id", blockPixelId);
                    }

                    const { data: integ } = await query.maybeSingle();

                    if (integ?.pixel_id && integ?.pixel_access_token) {
                      // Moeda da cobrança paga (MXN) prevalece sobre o padrão BRL do bloco; sem gateway, inalterado.
                      const currency = (_gwPixPaid ? String(_gwPixPaid.currency) : null) || b.data.pixel_currency || "BRL";
                      const leadPhone = flowVariables["telefone"] || flowVariables["phone"] || remotePhoneCanonical;
                      const leadEmail = flowVariables["email"];
                      const leadName = flowVariables["nome"] || flowVariables["name"] || norm.pushName;

                      const external_id = (conv as any).lead_id;

                      // ──────────────────────────────────────────────────────────
                      // Attribution fallback chain (Phase 2)
                      //   flow_variables → conv.ctwa_data → lead_tracking → leads
                      // Never overwrite a present value with null/empty.
                      // ──────────────────────────────────────────────────────────
                      const fv = flowVariables || {};
                      const convCtwa = ((conv as any).ctwa_data || {}) as Record<string, any>;

                      let leadRow: any = null;
                      let lt: any = null;
                      try {
                        if (external_id) {
                          const { data: lr } = await supabase
                            .from("leads")
                            .select("phone, email, name, fbclid, ctwa_clid, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, ad_headline, ad_source_app, ad_source_url, entry_point_conversion_source, ctwa_detected, created_at")
                            .eq("id", external_id)
                            .maybeSingle();
                          leadRow = lr;

                          const { data: lts } = await supabase
                            .from("lead_tracking")
                            .select("fbclid, ctwa_clid, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, ad_source_id, ad_source_type, ad_source_url, ad_headline, ad_source_app, entry_point_conversion_source, entry_point_conversion_app, source, created_at")
                            .eq("lead_id", external_id)
                            .order("created_at", { ascending: false })
                            .limit(1)
                            .maybeSingle();
                          lt = lts;
                        }
                      } catch (e) {
                        console.error("[pixel_attribution_lookup_failed]", e);
                      }

                      const pick = (...vals: any[]): string | undefined => {
                        for (const v of vals) {
                          if (v !== undefined && v !== null && String(v).trim() !== "" && String(v) !== "undefined" && String(v) !== "null") {
                            return String(v);
                          }
                        }
                        return undefined;
                      };

                      const fbclid     = pick(fv.fbclid,         convCtwa.fbclid,       lt?.fbclid,       leadRow?.fbclid);
                      const ctwa_clid  = pick(fv.ctwa_clid,      convCtwa.ctwa_clid,    lt?.ctwa_clid,    leadRow?.ctwa_clid);
                      const campaign_id   = pick(fv.campaign_id,    lt?.campaign_id,    leadRow?.campaign_id);
                      const campaign_name = pick(fv.campaign_name,  lt?.campaign_name,  leadRow?.campaign_name);
                      const adset_id      = pick(fv.adset_id,       lt?.adset_id,       leadRow?.adset_id);
                      const adset_name    = pick(fv.adset_name,     lt?.adset_name,     leadRow?.adset_name);
                      const ad_id         = pick(fv.ad_id,          lt?.ad_id,          leadRow?.ad_id);
                      const ad_name       = pick(fv.ad_name,        lt?.ad_name,        leadRow?.ad_name);
                      const ad_source_id  = pick(convCtwa.ad_source_id, lt?.ad_source_id);
                      const ad_source_type = pick(convCtwa.ad_source_type, lt?.ad_source_type);
                      const ad_source_url = pick(convCtwa.ad_source_url, lt?.ad_source_url, leadRow?.ad_source_url);
                      const ad_headline   = pick(convCtwa.ad_headline,   lt?.ad_headline,   leadRow?.ad_headline);
                      const entry_point_conversion_source = pick(convCtwa.entry_point_conversion_source, lt?.entry_point_conversion_source, leadRow?.entry_point_conversion_source);
                      const entry_point_conversion_app    = pick(convCtwa.entry_point_conversion_app,    lt?.entry_point_conversion_app);
                      const fbp = pick(fv.fbp, convCtwa.fbp);
                      const client_ip_address = pick(fv.client_ip_address, fv.ip);
                      const client_user_agent = pick(fv.client_user_agent, fv.user_agent);

                      const leadCreatedAt = fv.lead_created_at || leadRow?.created_at;
                      const creationTime = leadCreatedAt ? new Date(leadCreatedAt).getTime() : Date.now();
                      const fbc = fbclid ? `fb.1.${creationTime}.${fbclid}` : undefined;

                      // [FASE 24] Com ctwa_clid → "business_messaging" + user_data.ctwa_clid
                      // + page_id + messaging_channel (spec CAPI p/ CTWA; atribuição
                      // determinística no Gerenciador). Sem ctwa_clid → comportamento
                      // anterior (chat/system_generated, matching por telefone).
                      const isCtwa = !!(ctwa_clid || convCtwa.ctwa_payload || entry_point_conversion_source === "ctwa_ad" || leadRow?.ctwa_detected);
                      const action_source = ctwa_clid
                        ? "business_messaging"
                        : (isCtwa ? "chat" : "system_generated");

                      console.log(`[pixel_attribution_resolved] ctwa_clid=${ctwa_clid || "-"} ad_source_id=${ad_source_id || "-"} action_source=${action_source} sources={fv:${!!fv.ctwa_clid},conv:${!!convCtwa.ctwa_clid},lt:${!!lt?.ctwa_clid},lead:${!!leadRow?.ctwa_clid}}`);

                      // ─────────────────────────────────────────────────
                      // FASE 2 — recuperação: event_id/event_time
                      // determinísticos, derivados do message_id e do
                      // horário ORIGINAIS (nunca de Date.now()/UUID
                      // aleatório). Só ativa quando a execução veio de
                      // execute_recovery (__recovery_context presente).
                      // Tráfego normal (recoveryCtx undefined) segue 100%
                      // inalterado: event_id aleatório, event_time = agora.
                      // ─────────────────────────────────────────────────
                      const recoveryCtx = (payload as any).__recovery_context;
                      let recoveryEventId: string | undefined;
                      let recoveryEventTimeSeconds: number | undefined;
                      if (recoveryCtx) {
                        // item 9/10 — reaproveita o event_id de uma
                        // tentativa anterior quando presente; nunca gera um
                        // novo event_id para um caso que já teve tentativa.
                        recoveryEventId = recoveryCtx.reuseEventId ||
                          await deterministicRecoveryEventId({
                            organizationId: recoveryCtx.organizationId,
                            conversationId: recoveryCtx.conversationId,
                            pixelBlockId: b.id,
                            originalMessageId: recoveryCtx.originalMessageId,
                          });
                        const evt = resolveOriginalEventTime(recoveryCtx.originalMessageCreatedAt);
                        if (!evt.ok) {
                          console.error("[RECOVERY_EVENT_TIME_REJECTED]", JSON.stringify({
                            conversation_id: conversationId,
                            recovery_id: recoveryCtx.recoveryId,
                            reason: evt.reason,
                          }));
                          if ((payload as any).__recovery_mark_terminal) {
                            await (payload as any).__recovery_mark_terminal("failed", {
                              reason: `event_time_rejected_${evt.reason}`,
                            });
                          }
                          nextBlockId = b.next_block_id || null;
                          currentBlock = findBlock(nextBlockId);
                          break;
                        }
                        recoveryEventTimeSeconds = evt.eventTimeUnixSeconds;
                      }

                      const result = await sendFacebookConversion(
                        integ.pixel_id,
                        integ.pixel_access_token,
                        eventName,
                        {
                          phone: leadPhone,
                          email: leadEmail,
                          fn: leadName,
                          external_id,
                          fbc,
                          fbp,
                          client_ip_address,
                          client_user_agent,
                          // [FASE 24] atribuição CTWA no user_data (texto plano)
                          ctwa_clid,
                          page_id: (integ as any)?.page_id || undefined,
                        },
                        {
                          value: isNaN(numericValue) ? undefined : numericValue,
                          currency,
                          campaign_id,
                          campaign_name,
                          adset_id,
                          adset_name,
                          ad_id,
                          ad_name,
                          ctwa_clid,
                          ad_source_id,
                          ad_source_type,
                          ad_source_url,
                          ad_headline,
                          entry_point_conversion_source,
                          entry_point_conversion_app,
                        },
                        {
                          actionSource: action_source,
                          ...(recoveryCtx
                            ? {
                              eventId: recoveryEventId,
                              eventTimeUnixSeconds: recoveryEventTimeSeconds,
                            }
                            : {}),
                        },
                      );

                      if (healthId) {
                        await updateWebhookHealth(supabase, healthId, {
                          pixel_sent: result.success,
                        });
                      }

                      console.log(`[pixel_payload_final] ${JSON.stringify(result.payload)}`);
                      console.log(`[pixel_meta_response] ${JSON.stringify(result.response)}`);

                      // FASE 2.1 — writer único: uma única chamada RPC
                      // (record_purchase_result, migration 20260727141449)
                      // grava purchase_audit (1 linha por event_id, sucesso
                      // nunca regride) E pixel_event_logs (histórico de toda
                      // tentativa) atomicamente. Tráfego normal e
                      // recuperação chamam exatamente a mesma função — não
                      // existe mais um segundo caminho de escrita (antes:
                      // insert direto + trigger).
                      const _eventOccurredAtIso = recoveryCtx
                        ? new Date((recoveryEventTimeSeconds || 0) * 1000).toISOString()
                        : new Date().toISOString();
                      const { error: _recordErr } = await supabase.rpc("record_purchase_result", {
                        p_conversation_id: conversationId,
                        p_lead_id: external_id,
                        p_pixel_block_id: b.id,
                        p_pixel_id: integ.pixel_id,
                        p_event_name: eventName,
                        p_event_id: result.payload?.data?.[0]?.event_id,
                        p_event_occurred_at: _eventOccurredAtIso,
                        p_meta_success: result.success,
                        p_fbtrace_id: result.response?.fbtrace_id,
                        p_purchase_value: isNaN(numericValue) ? null : numericValue,
                        p_currency: currency,
                        p_action_source: action_source,
                        p_campaign_id: campaign_id,
                        p_campaign_name: campaign_name,
                        p_adset_id: adset_id,
                        p_adset_name: adset_name,
                        p_ad_id: ad_id,
                        p_ad_name: ad_name,
                        p_ctwa_clid: ctwa_clid,
                        p_ad_source_id: ad_source_id,
                        p_ad_source_type: ad_source_type,
                        p_entry_point_conversion_source: entry_point_conversion_source,
                        p_connection_id: instance,
                        p_flow_execution_id: flowVariables["__flow_execution_id"],
                        p_phone: leadPhone,
                        p_customer_name: leadName,
                        p_raw_payload: result.payload,
                        p_raw_response: result.response,
                        p_recovery_metadata: recoveryCtx
                          ? {
                            recovery_id: recoveryCtx.recoveryId,
                            source_message_id: recoveryCtx.originalMessageId,
                            recovered_from_openai_credit_incident: true,
                          }
                          : null,
                      });
                      if (_recordErr) {
                        console.error("[RECORD_PURCHASE_RESULT_FAILED]", JSON.stringify({
                          conversation_id: conversationId,
                          error: _recordErr.message,
                        }));
                      }
                      if (recoveryCtx && (payload as any).__recovery_checkpoint) {
                        await (payload as any).__recovery_checkpoint(
                          "purchase_persist_attempted",
                          {
                            purchase_persisted: !_recordErr,
                            meta_status: result.success ? "success" : "failed",
                            event_id: recoveryEventId,
                          },
                        );
                      }

                      if (recoveryCtx && (payload as any).__recovery_mark_terminal) {
                        await (payload as any).__recovery_mark_terminal(
                          result.success ? "done" : "failed",
                          {
                            meta_success: result.success,
                            event_id: recoveryEventId,
                            value: isNaN(numericValue) ? null : numericValue,
                          },
                        );
                      }
                    }
                  } catch (e) {
                    console.error("[facebook-pixel] exception:", e);
                  }
                }
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }

              case "delay": {
                if (b.data?.is_smart_pause) {
                  const ms = b.data?.delay_ms || 5000;
                  const lockUntil = new Date(Date.now() + ms).toISOString();
                  nextBlockId = b.next_block_id || null;
                  updatedBotLockedUntil = lockUntil;
                  console.log(
                    "[uazapi-webhook] smart pause activated until",
                    lockUntil,
                  );
                  currentBlock = null;
                  break;
                }
                
                let ms = 5000;
                const data = b.data || {};
                const isRandom = data.delay_random !== false; 
                
                if (isRandom) {
                  const min = Number(data.delay_min ?? 5) * 1000;
                  const max = Number(data.delay_max ?? 16) * 1000;
                  ms = Math.floor(Math.random() * (max - min + 1)) + min;
                  console.log(`[uazapi-webhook] timing_block_enter: block_id=${b.id} block_type=delay conversation_id=${conversationId} delay_random=true min=${min/1000}s max=${max/1000}s resolved=${ms/1000}s`);
                } 
                else if (data.delay_seconds !== undefined) {
                  ms = Number(data.delay_seconds) * 1000;
                  console.log(`[uazapi-webhook] timing_block_enter: block_id=${b.id} block_type=delay conversation_id=${conversationId} delay_random=false delay_seconds=${ms/1000}s`);
                }
                else {
                  ms = 5000;
                  console.log(`[uazapi-webhook] timing_block_enter: block_id=${b.id} block_type=delay conversation_id=${conversationId} fallback_delay=5s`);
                }

                // Reset typing configuration for the next block
                pendingDelayMs = ms;
                
                // CRITICAL: A 'delay' block must act as a sequence breaker ONLY if it's very significant (> 15s)
                // so it doesn't just add to pendingDelayMs and get skipped by Edge Function timeout.
                // We increase this threshold because pg_cron runs every 1 minute, which causes huge delays.
                if (ms > 15000) {
                  const lockUntil = new Date(Date.now() + ms).toISOString();
                  nextBlockId = b.next_block_id || null;
                  updatedBotLockedUntil = lockUntil;
                  console.log(`[uazapi-webhook] pause_delay_resolved: block_id=${b.id} resolved_delay=${ms/1000}s significant_delay=true -> scheduling resume via lockUntil`);
                  
                  // NEW: Send presence even during significant delay if requested
                  if (data.show_typing !== false && remoteJid) {
                    const presenceType = data.is_audio_delay ? "recording" : "composing";
                    const presence_payload = {
                      state: presenceType,
                      presence: presenceType,
                      delay: ms,
                      duration_ms: ms,
                      skip_warmup: true,
                    };
                    console.log(`[uazapi-webhook] presence_endpoint_called: block_id=${b.id} presence_type=${presenceType} presence_duration=${ms/1000}s payload=${JSON.stringify(presence_payload)}`);
                    
                    await fetch(`${supabaseUrl}/functions/v1/uazapi-send`, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${serviceKey}`,
                        apikey: serviceKey,
                      },
                      body: JSON.stringify({
                        organization_id: (conv as any).organization_id,
                        instance_id: instance.id,
                        type: "presence",
                        to: remoteJid,
                        payload: presence_payload,
                      }),
                    }).catch((e) => console.warn("[uazapi-webhook] presence call failed (significant delay):", e));
                  }

                  pendingDelayMs = 0; // Reset as it's handled by lock
                  currentBlock = null;
                  break;
                }

                nextBlockId = b.next_block_id || null;
                nextBlockId = b.next_block_id || null;

                // Safety: if cumulative delay is too high (> 30s), auto-pause and resume later via cron
                if (pendingDelayMs >= 30000) {
                  const lockUntil = new Date(Date.now() + pendingDelayMs)
                    .toISOString();
                  updatedBotLockedUntil = lockUntil;
                  console.log(
                    `[uazapi-webhook] cumulative delay too high (${pendingDelayMs}ms), auto-pausing until`,
                    lockUntil,
                  );
                  currentBlock = null; // stop loop and persist state
                  break;
                }

                currentBlock = findBlock(nextBlockId);
                break;
              }
              case "question":
              case "input":
              case "pergunta":
              case "user_input":
              case "wait_input":
              case "wait_response":
              case "ia_pergunta": {
                // Idempotency check: if we are already waiting for this block, don't resend
                const existingWaiting = flowVariables["__waiting_input"];
                if (
                  existingWaiting && existingWaiting.block_id === b.id &&
                  existingWaiting.answered === false
                ) {
                  console.log(
                    `[uazapi-webhook] question_already_waiting_skip_resend: block_id=${b.id}`,
                  );
                  currentBlock = null;
                  safety = 1000;
                  break;
                }

                console.log(
                  `[uazapi-webhook] question_block_enter: block_id=${b.id} data=${
                    JSON.stringify(b.data)
                  }`,
                );

                const varName =
                  (b.data?.ia_pergunta_variable || b.data?.variable_name ||
                    b.data?.input_variable || b.data?.name ||
                    b.data?.input_type || "resposta").toString().replace(
                      /{{|}}/g,
                      "",
                    );
                const qContent = b.data?.content ||
                  b.data?.ia_pergunta_question || b.data?.question ||
                  b.data?.message;
                const isResumeLocal = (payload as any).__is_resume;

                // CRITICAL FIX: Clear the variable when entering the block to ensure we wait for fresh input.
                // This prevents the loop from thinking it's already answered if the same variable was used before.
                if (!isResumeLocal) {
                  console.log(
                    `[uazapi-webhook] question_clearing_variable: ${varName}`,
                  );
                  flowVariables[varName] = "waiting..."; // More distinct placeholder
                  flowVariables["resposta"] = "waiting...";
                }

                // React if enabled (only if we have an incoming message to react to)
                if (
                  b.data?.react_to_message && norm.messageId && !isResumeLocal
                ) {
                  const reactionPayload = {
                    reaction: b.data.reaction_emoji || "✅",
                    key: {
                      remoteJid: norm.remoteJid,
                      fromMe: norm.fromMe,
                      id: norm.messageId,
                    },
                  };
                  chunksToSend.push({
                    type: "reaction",
                    payload: reactionPayload,
                    delay: 0,
                    source_block_id: b.id,
                  });
                }

                let qText = "";
                if (qContent && !isResumeLocal) {
                  qText = replaceVars(qContent);
                  const delay = b.data.delay_ms || 0;
                  const textPayload = { text: qText };
                  chunksToSend.push({
                    type: "text",
                    payload: textPayload,
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                    reply_to_message: b.data.reply_to_message,
                    source_block_id: b.id,
                  });
                  console.log(
                    "[uazapi-webhook] question_sent_once:",
                    b.id,
                    qText.slice(0, 30),
                  );
                } else if (b.data?.placeholder && !isResumeLocal) {
                  qText = replaceVars(b.data.placeholder);
                  const delay = b.data.delay_ms || 0;
                  const textPayload = { text: qText };
                  chunksToSend.push({
                    type: "text",
                    payload: textPayload,
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                    delay: pendingDelayMs + delay,
                    reply_to_message: b.data.reply_to_message,
                  });
                  console.log(
                    "[uazapi-webhook] question_sent_once:",
                    b.id,
                    qText.slice(0, 30),
                  );
                }

                // Timeout setup
                const unit = b.data?.timeout_unit || b.data?.delay_unit ||
                  "minutes";
                const val = b.data?.timeout_value || b.data?.timeout ||
                  b.data?.delay || b.data?.conditional_delay ||
                  (unit === "minutes" ? 1 : 10);
                let ms = Number(val) * 1000;
                if (unit === "minutes") ms *= 60;
                else if (unit === "hours") ms *= 3600;
                else if (unit === "days") ms *= 86400;

                if (b.data?.wait_indefinitely) ms = 365 * 24 * 3600 * 1000;

                const nowTs = Date.now();
                const lockUntil = new Date(nowTs + ms).toISOString();
                updatedBotLockedUntil = lockUntil;
                if (!b.data?.wait_indefinitely && Number.isFinite(ms) && ms > 0) {
                  waitCreatedHere = { blockId: b.id, timeoutMs: ms, entryMs: nowTs };
                }

                const success_next_block_id = b.data?.true_next_block_id ||
                  b.data?.success_next_block_id || b.next_block_id || null;
                const timeout_next_block_id = b.data?.timeout_next_block_id ||
                  b.data?.false_next_block_id || null;

                // Explicitly REPLACE waiting state
                flowVariables["waiting_for_input"] = true;
                flowVariables["__waiting_input"] = {
                  block_id: b.id,
                  variable_name: varName,
                  question_sent_at: new Date(nowTs).toISOString(),
                  question_text: qText,
                  timeout_at: lockUntil,
                  is_timeout: false, // Start with false, resume-cron sets to true if it fires

                  success_next_block_id: success_next_block_id,
                  timeout_next_block_id: timeout_next_block_id,
                  question_sent: true,
                  answered: false,
                  answer_text: null,
                  answered_at: null,
                  trigger_message_id: norm.messageId || null,
                };

                console.log("[uazapi-webhook] question_wait_started:", {
                  block_id: b.id,
                  success_next_block_id,
                  timeout_next_block_id,
                  timeout_at: lockUntil,
                  timeoutMs: ms,
                  unit: unit,
                });

                pendingDelayMs = 0;
                nextBlockId = b.id;

                // PERSIST and STOP
                const updatePatch: any = {
                  flow_variables: flowVariables,
                  current_block_id: b.id,
                  flow_completed: false,
                  bot_locked_until: lockUntil,
                };
                await supabase.from("webchat_conversations").update(updatePatch)
                  .eq("id", conversationId);

                console.log(
                  "[uazapi-webhook] question_hard_pause_return:",
                  b.id,
                );

                currentBlock = null;
                safety = 1000;
                break;
              }
              case "buttons": {
                const opts: any[] = b.data?.options || [];
                const header = replaceVars(
                  b.data?.content || "Escolha uma opção:",
                );
                chunksToSend.push({
                  // Botões de resposta reais do WhatsApp (≤3) ou lista (4–10); reserva numerada no envio.
                  type: "quick_buttons",
                  payload: {
                    text: header,
                    options: opts.map((o: any) => ({
                      id: String(o.id),
                      label: `${o.emoji ? o.emoji + " " : ""}${replaceVars(o.label)}`,
                    })),
                  },
                  show_typing: b.data.show_typing,
                  typing_duration: b.data.typing_duration_ms,
                  source_block_id: b.id,
                });
                pendingDelayMs = 0;
                nextBlockId = b.id; // wait here for next user message
                // Espera a escolha do lead (número ou texto da opção) e grava na variável configurada.
                {
                  const _bnow = new Date().toISOString();
                  const _bvar = String(b.data?.variable_name || "resposta").replace(/{{|}}/g, "") || "resposta";
                  flowVariables["waiting_for_input"] = true;
                  flowVariables["__waiting_input"] = {
                    block_id: b.id,
                    variable_name: _bvar,
                    question_sent_at: _bnow,
                    question_text: header,
                    timeout_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
                    is_timeout: false,
                    success_next_block_id: b.next_block_id || null,
                    timeout_next_block_id: null,
                    question_sent: true,
                    answered: false,
                    answer_text: null,
                    answered_at: null,
                    trigger_message_id: (norm as any)?.messageId || null,
                  };
                  await supabase.from("webchat_conversations").update({
                    flow_variables: flowVariables,
                    current_block_id: b.id,
                    flow_completed: false,
                  }).eq("id", conversationId);
                }
                currentBlock = null;
                safety = 1000;
                break;
              }
              case "ai_receipt": {
                // ─────────────────────────────────────────────────────────
                // Cobrança vinculada (gateway): a saída de sucesso depende SÓ da confirmação do
                // gateway. Sem cobrança vinculada, `_gateDecision = none` e nada muda (Bre-B fixo).
                // ─────────────────────────────────────────────────────────
                let _chargeLinked = false;
                {
                  const _gwLink = (flowVariables as any)["__gateway"];
                  // SPEI de CLABE fixa: a clave de rastreo do comprovante é cruzada (igualdade exata) com `data.reference` de um
                  // `payment.paid` JÁ validado pela LeonaPay. Se o evento já chegou, vincula aqui (sem retomar: já estamos dentro da
                  // execução) e o gate abaixo entrega pela cobrança paga do pedido; se ainda não chegou, a clave fica guardada e o
                  // payments-webhook vincula (com retomada única) quando o evento chegar. Falha aqui nunca derruba o bloco.
                  if (_gwLink?.charge_id) {
                    try {
                      const _claves = extractClavesRastreo([processedContent, norm.content].filter((x) => typeof x === "string").join("\n"));
                      if (_claves.length > 0) {
                        const _m = await matchReceiptToPayment({ supabase, resume: async () => {} }, {
                          conversationId, claves: _claves, messageId: (norm as any)?.messageId ?? null,
                          receiptText: [processedContent, norm.content].filter((x) => typeof x === "string").join("\n"),
                          expectedDestinationTail: Deno.env.get("SPEI_DESTINATION_TAIL") || null,
                        });
                        console.log("[payments] receipt_clave_match", { block_id: b.id, status: _m.status, reason: (_m as any).reason });
                        await supabase.from("ai_receipt_audits").insert({
                          conversation_id: conversationId, lead_id: (conv as any).lead_id || null, organization_id: (conv as any).organization_id || null,
                          funnel_id: (conv as any).current_flow_id || null, block_id: b.id, message_id: (norm as any)?.messageId || null,
                          source: "payment_clave", decision: `payment_clave_${_m.status}`, error: (_m as any).reason ?? null,
                          metadata: { claves_count: _claves.length, tails: _claves.map((c) => c.slice(-4)), partial: (_m as any).partial ?? null },
                        });
                      }
                    } catch (_e) { console.warn("[payments] receipt_clave_match_failed", String((_e as any)?.message ?? _e).slice(0, 120)); }
                  }
                  const _gateDecision = await evaluateReceiptGate({
                    loadCharge: async (id) => {
                      const { data } = await supabase.from("payment_charges").select("id, status, amount, paid_amount, consumed_at, consumed_block_id").eq("id", id).maybeSingle();
                      return data ?? null;
                    },
                    findDeliverableInOrder: async (orderRef) => {
                      if (!orderRef) return null;
                      const { data } = await supabase.from("payment_charges").select("id, amount, paid_amount")
                        .eq("order_ref", orderRef) // order_ref = conversa:funil (UUIDs): já é específico da execução
                        .eq("status", "paid").is("consumed_at", null).order("paid_at", { ascending: true }).limit(1);
                      return (data && data[0]) ?? null;
                    },
                    consume: async (id, blk) => {
                      const { data } = await supabase.rpc("payment_charge_consume", { p_charge_id: id, p_block_id: blk });
                      return data === true;
                    },
                    reconcile: async (id) => {
                      // Já estamos DENTRO da execução: a "retomada" do settle é no-op.
                      await reconcileCharge({ supabase, fetch: (u, i) => fetch(u, i), resume: async () => {} }, id);
                    },
                  }, {
                    chargeId: _gwLink?.charge_id ?? null,
                    orderRef: _gwLink?.order_ref ?? null,
                    blockId: b.id,
                    leadSentReceipt: !!(norm as any)?.media,
                    paymentResume: (payload as any).paymentResume === true,
                  });
                  if (_gateDecision.decision !== "none") {
                    _chargeLinked = true;
                    console.log("[payments] receipt_gate", { block_id: b.id, decision: _gateDecision.decision, status: (_gateDecision as any).status });
                    if (_gwLink) (flowVariables as any)["__gateway"] = { ..._gwLink, status: _gateDecision.decision === "success" ? "paid" : (_gateDecision as any).status };
                  }
                  if (_gateDecision.decision === "success") {
                    const _gwNext = b.data?.receipt_success_block_id || b.data?.true_next_block_id || b.next_block_id || null;
                    (flowVariables as any)["__gateway"] = { ...(flowVariables as any)["__gateway"], status: "paid", value: _gateDecision.paidAmount, currency: "MXN" /* única moeda permitida em payment_charges (CHECK) */ };
                    delete (flowVariables as any).__waiting_input;
                    delete (flowVariables as any).waiting_for_input;
                    delete (flowVariables as any).__pending_receipt_media;
                    try {
                      await supabase.from("webchat_conversations").update({
                        current_block_id: _gwNext,
                        flow_variables: flowVariables,
                        updated_at: new Date().toISOString(),
                      }).eq("id", conversationId);
                    } catch (_e) { /* best-effort: o próprio loop persiste ao final */ }
                    nextBlockId = _gwNext;
                    currentBlock = _gwNext ? findBlock(_gwNext) : null;
                    break;
                  }
                }
                // ─────────────────────────────────────────────────────────
                // [FASE 27] Hardening do parser de valores. Helpers usados
                // pelos 3 caminhos que gravam valorcomprovante (VPS2,
                // determinístico, IA). Valor acima do limite passa por
                // releitura; se irresolvível e houver valores aceitos, cai
                // no menor valor aceito — nunca envia valor absurdo à Meta.
                // ─────────────────────────────────────────────────────────
                const _parseBRLNumbers = (txt: string): number[] => {
                  const out: number[] = [];
                  const re = /R\$\s*([0-9]+(?:\.[0-9]{3})*(?:[.,][0-9]{1,2})?)/g;
                  let m: RegExpExecArray | null;
                  while ((m = re.exec(txt || ""))) {
                    let raw = m[1];
                    if (raw.includes(",") && raw.includes(".")) raw = raw.replace(/\./g, "").replace(",", ".");
                    else if (raw.includes(",")) raw = raw.replace(",", ".");
                    const v = parseFloat(raw);
                    if (Number.isFinite(v) && v > 0) out.push(Number(v.toFixed(2)));
                  }
                  return Array.from(new Set(out));
                };
                const _receiptAcceptedValues: number[] = (() => {
                  let acc: number[] = [];
                  const _accRaw: any = b.data?.accepted_values;
                  if (Array.isArray(_accRaw)) {
                    acc = _accRaw
                      .map((v: any) => parseFloat(String(v).replace(",", ".")))
                      .filter((n: number) => Number.isFinite(n) && n > 0)
                      .map((n: number) => Number(n.toFixed(2)));
                  }
                  if (acc.length === 0 && b.data?.expected_value != null) {
                    const ev = parseFloat(String(b.data.expected_value).replace(",", "."));
                    if (Number.isFinite(ev) && ev > 0) acc = [Number(ev.toFixed(2))];
                  }
                  if (acc.length === 0 && typeof b.data?.receipt_prompt === "string") {
                    acc = _parseBRLNumbers(b.data.receipt_prompt);
                  }
                  return acc;
                })();
                const HIGH_VALUE_THRESHOLD =
                  Number(b.data?.high_value_threshold) > 0
                    ? Number(b.data.high_value_threshold)
                    : 100;
                const reprocessHighAmount = (
                  firstAmount: number,
                  rawAmountText: string,
                  ocrText: string,
                  acceptedValues: number[],
                  amountSource: "vps" | "deterministic_parser" | "ai",
                ) => {
                  const out = {
                    amount: firstAmount,
                    high_value_reprocessed: false,
                    resolved: true,
                    first_amount: firstAmount,
                    second_amount: null as number | null,
                    raw_amount_text: rawAmountText,
                    amount_source: amountSource,
                    amount_correction_reason: null as string | null,
                    reprocess_reason: null as string | null,
                  };
                  if (!(firstAmount > HIGH_VALUE_THRESHOLD)) return out;
                  out.high_value_reprocessed = true;
                  out.reprocess_reason = "amount_above_threshold";

                  // Passo 1 — prioridade absoluta: padrões explícitos
                  // "R$ xx,xx" (vírgula decimal) no OCR completo.
                  const explicit: number[] = [];
                  const re = /R\$\s*(\d{1,3}(?:\.\d{3})*,\d{2})\b/g;
                  let m: RegExpExecArray | null;
                  while ((m = re.exec(ocrText || ""))) {
                    const v = parseFloat(m[1].replace(/\./g, "").replace(",", "."));
                    if (Number.isFinite(v) && v > 0 && v <= HIGH_VALUE_THRESHOLD) explicit.push(v);
                  }
                  const pick =
                    explicit.find((v) => acceptedValues.some((a) => Math.abs(a - v) <= 0.01)) ??
                    explicit.find((v) => Math.abs(v * 100 - firstAmount) <= 1) ??
                    (new Set(explicit).size === 1 ? explicit[0] : undefined);

                  // Passo 2 — heurística ÷100 contra a lista de valores aceitos.
                  const div100 = Number((firstAmount / 100).toFixed(2));
                  const second = pick ??
                    (acceptedValues.some((a) => Math.abs(a - div100) <= 0.01) ? div100 : undefined);

                  if (second !== undefined) {
                    out.amount = Number(second.toFixed(2));
                    out.second_amount = out.amount;
                    out.amount_correction_reason = pick !== undefined
                      ? "explicit_brl_pattern"
                      : "divided_by_100_matches_accepted";
                  } else if (acceptedValues.length > 0) {
                    // Releitura não resolveu: fallback seguro para o menor
                    // valor aceito do bloco — jamais o valor absurdo.
                    out.amount = Number(Math.min(...acceptedValues).toFixed(2));
                    out.second_amount = out.amount;
                    out.resolved = false;
                    out.amount_correction_reason = "fallback_to_expected_amount";
                  } else {
                    out.resolved = false; // irresolvível sem lista: mantém e audita
                  }
                  return out;
                };
                const _auditHighValue = async (corr: any) => {
                  try {
                    console.log("[AI_RECEIPT_HIGH_VALUE_REPROCESSED]", JSON.stringify({
                      conversation_id: conversationId,
                      block_id: b.id,
                      ...corr,
                    }));
                    await supabase.from("ai_receipt_audits").insert({
                      conversation_id: conversationId,
                      lead_id: (conv as any).lead_id || null,
                      organization_id: (conv as any).organization_id || null,
                      funnel_id: (conv as any).current_flow_id || null,
                      block_id: b.id,
                      message_id: ((norm as any)?.messageId as string) || null,
                      source: corr.amount_source,
                      decision: "high_value_reprocessed",
                      value: Number(corr.amount).toFixed(2),
                      metadata: {
                        high_value_reprocessed: true,
                        first_amount: corr.first_amount,
                        second_amount: corr.second_amount,
                        raw_amount_text: String(corr.raw_amount_text || "").slice(0, 80),
                        amount_source: corr.amount_source,
                        amount_correction_reason: corr.amount_correction_reason,
                        reprocess_reason: corr.reprocess_reason,
                        resolved: corr.resolved,
                        threshold: HIGH_VALUE_THRESHOLD,
                      },
                    });
                  } catch (_hvErr) { /* best-effort */ }
                };
                // ─────────────────────────────────────────────────────────
                // Fase G.1 — Curto-circuito controlado: consumir resultado
                // oficial da VPS2 (tabela vps_receipt_results). Triplo guard:
                // flag global + allowlist de instância + allowlist de funil.
                // Qualquer falha/timeout → fallback automático ao caminho
                // legado abaixo (fail-open). Nenhuma alteração em Pixel,
                // CAPI, Purchase, Leads, Inbox, Conversations, WhatsApp.
                // ─────────────────────────────────────────────────────────
                try {
                  const { isVpsReceiptEnabled, pollVpsReceiptResult } =
                    await import("../_shared/vps-receipt-bridge.ts");
                  const _gate = isVpsReceiptEnabled(
                    (instance as any)?.name ?? null,
                    (funnel as any)?.name ?? null,
                  );
                  if (_chargeLinked) {
                    // cobrança vinculada: sem atalho VPS — a confirmação vem do gateway
                  } else if (!_gate.enabled) {
                    console.log("[VPS_RECEIPT_BYPASS]", JSON.stringify({
                      conversation_id: conversationId,
                      block_id: b.id,
                      reason: _gate.reason,
                      instance: (instance as any)?.name ?? null,
                      funnel: (funnel as any)?.name ?? null,
                    }));
                  } else if (norm.messageId) {
                    const _vps = await pollVpsReceiptResult(supabase, {
                      messageId: String(norm.messageId),
                    });
                    if (!_vps) {
                      console.log("[VPS_RECEIPT_FALLBACK]", JSON.stringify({
                        conversation_id: conversationId,
                        block_id: b.id,
                        reason: "vps_timeout_fallback",
                        message_id: norm.messageId,
                      }));
                    } else if (_vps.is_receipt === false) {
                      console.log("[VPS_RECEIPT_NOT_RECEIPT]", JSON.stringify({
                        conversation_id: conversationId,
                        block_id: b.id,
                        message_id: norm.messageId,
                      }));
                      // VPS classificou como não-comprovante: respeitamos e
                      // caímos no caminho legado (que tem suas próprias
                      // rotinas de objeção/buffer/figurinha etc.).
                    } else {
                      // HIT — usar resultado oficial da VPS2.
                      const _nameVar =
                        b.data?.receipt_name_var || "nomecomprovante";
                      const _valueVar =
                        b.data?.receipt_value_var || "valorcomprovante";
                      const _vpsName = (_vps.customer_name ?? "").toString().trim();
                      let _vpsAmount = _vps.amount != null
                        ? Number(_vps.amount)
                        : null;
                      // [FASE 27] Releitura de valor alto antes de gravar.
                      if (_vpsAmount != null && !Number.isNaN(_vpsAmount)) {
                        const _hvOcr = [processedContent, (norm as any)?.content]
                          .filter((p) => typeof p === "string" && p.trim().length > 0 && !p.trim().startsWith("{"))
                          .join("\n");
                        const _corr = reprocessHighAmount(
                          _vpsAmount, String(_vps.amount), _hvOcr,
                          _receiptAcceptedValues, "vps",
                        );
                        if (_corr.high_value_reprocessed) {
                          _vpsAmount = _corr.amount;
                          await _auditHighValue(_corr);
                        }
                      }
                      const _vpsValueStr = _vpsAmount != null && !Number.isNaN(_vpsAmount)
                        ? _vpsAmount.toFixed(2)
                        : "";

                      flowVariables[_nameVar] = _vpsName;
                      flowVariables[_valueVar] = _vpsValueStr;
                      (flowVariables as any).comprovante_identified = true;
                      flowVariables["ai.response"] = "";

                      if (!Array.isArray(flowVariables["__consumed_input_message_ids"])) {
                        flowVariables["__consumed_input_message_ids"] = [];
                      }
                      if (
                        norm.messageId &&
                        !flowVariables["__consumed_input_message_ids"].includes(norm.messageId)
                      ) {
                        flowVariables["__consumed_input_message_ids"].push(norm.messageId);
                      }

                      // Limpa estados de espera/buffer relacionados a este bloco.
                      try {
                        delete (flowVariables as any).__waiting_input;
                        delete (flowVariables as any).waiting_for_input;
                        delete (flowVariables as any).waiting_question_sent_at;
                        if ((flowVariables as any).__pending_receipt_media) {
                          delete (flowVariables as any).__pending_receipt_media;
                        }
                      } catch (_) { /* noop */ }

                      // Atualiza metadata do lead (best-effort).
                      if ((conv as any).lead_id) {
                        try {
                          const { data: _lead } = await supabase
                            .from("leads")
                            .select("metadata")
                            .eq("id", (conv as any).lead_id)
                            .single();
                          await supabase.from("leads").update({
                            metadata: {
                              ...(_lead?.metadata || {}),
                              [_nameVar]: _vpsName,
                              [_valueVar]: _vpsValueStr,
                              last_receipt_at: new Date().toISOString(),
                              last_receipt_source: "vps2-pilot",
                            },
                          }).eq("id", (conv as any).lead_id);
                        } catch (_leadErr) { /* best-effort */ }
                      }

                      const _vpsNext =
                        b.data?.receipt_success_block_id ||
                        b.data?.true_next_block_id ||
                        b.next_block_id ||
                        null;

                      // Checkpoint imediato — evita race com 2º webhook.
                      try {
                        await supabase
                          .from("webchat_conversations")
                          .update({
                            current_block_id: _vpsNext,
                            flow_variables: flowVariables,
                            updated_at: new Date().toISOString(),
                          })
                          .eq("id", conversationId);
                      } catch (_persistErr) {
                        console.warn(
                          "[VPS_RECEIPT_PERSIST_FAILED]",
                          (_persistErr as Error)?.message,
                        );
                      }

                      console.log("[VPS_RECEIPT_HIT]", JSON.stringify({
                        conversation_id: conversationId,
                        block_id: b.id,
                        message_id: norm.messageId,
                        pix_id: _vps.pix_id,
                        amount: _vpsValueStr,
                        customer_name: _vpsName?.slice(0, 60),
                        next_block_id: _vpsNext,
                        confidence: _vps.confidence,
                        source: "vps2-pilot",
                      }));

                      (receiptRecognizedThisLoop as any) = true;
                      nextBlockId = _vpsNext;
                      currentBlock = _vpsNext ? findBlock(_vpsNext) : null;
                      break;
                    }
                  }
                } catch (_vpsErr) {
                  console.warn(
                    "[VPS_RECEIPT_BRIDGE_ERROR]",
                    (_vpsErr as Error)?.message,
                  );
                  // segue para o caminho legado abaixo
                }
                // ─────────────────────────────────────────────────────────
                // Caminho legado original (inalterado a partir daqui).
                // ─────────────────────────────────────────────────────────
                // ───────────────────────────────────────────────────────
                // [AI_RECEIPT_PENDING_MEDIA_REPLAY] Recupera comprovante
                // enviado pelo lead ANTES do flow chegar aqui.
                // Se a mensagem atual não trouxe mídia mas o buffer tem
                // um PDF/imagem válido (< PENDING_RECEIPT_MEDIA_TTL_MS),
                // reinjeta em norm.media E injeta o texto OCR salvo em
                // processedContent — sem isso o bloco processava só o
                // texto do gatilho e o comprovante nunca era lido
                // ([FASE 23.2]: replays com OCR = "Vc recebeu?").
                // ───────────────────────────────────────────────────────
                // FASE 2.1 — override do messageId original acontece SÓ
                // aqui, depois de todos os guards de dedup de mensagem NOVA
                // (que já rodaram com sucesso usando o id sintético do
                // resume). A partir daqui, _auditReceipt e o bloco `pixel`
                // (via norm.messageId) usam o id original.
                if ((payload as any).__recovery_context?.originalMessageId) {
                  (norm as any).messageId =
                    (payload as any).__recovery_context.originalMessageId;
                  if ((payload as any).__recovery_checkpoint) {
                    await (payload as any).__recovery_checkpoint(
                      "reached_ai_receipt_case",
                      { reached_ai_receipt: true, block_id: b.id },
                    );
                  }
                }
                let _replayedFromPending = false;
                try {
                  const pending: any =
                    (flowVariables as any).__pending_receipt_media;
                  const hasIncomingMedia = !!(norm as any)?.media;
                  if (
                    (payload as any).__recovery_checkpoint &&
                    (payload as any).__recovery_context
                  ) {
                    await (payload as any).__recovery_checkpoint(
                      "pending_media_lookup",
                      {
                        pending_media_found: !!(pending && pending.url && !hasIncomingMedia),
                        has_incoming_media: hasIncomingMedia,
                      },
                    );
                  }
                  if (pending && pending.url && !hasIncomingMedia) {
                    const ageMs = Date.now() -
                      new Date(pending.received_at || 0).getTime();
                    if (ageMs >= 0 && ageMs <= PENDING_RECEIPT_MEDIA_TTL_MS) {
                      (norm as any).media = {
                        type: pending.type || "document",
                        url: pending.url,
                        mime: pending.mime,
                        caption: "",
                        needsDownload: false,
                        // [FASE 23.2] rawMessage/messageId habilitam o
                        // fallback downloadMediaBase64 do bloco quando não
                        // há ocr_text nem URL pública utilizável.
                        rawMessage: pending.raw_message || undefined,
                        messageId: pending.message_id || undefined,
                      };
                      // [FASE 23.2] OCR do comprovante salvo no buffer →
                      // alimenta o extrator determinístico e o prompt da IA.
                      if (
                        typeof pending.ocr_text === "string" &&
                        pending.ocr_text.trim().length > 0
                      ) {
                        processedContent = pending.ocr_text;
                      }
                      _replayedFromPending = true;
                      console.log("[AI_RECEIPT_PENDING_MEDIA_REPLAY]",
                        JSON.stringify({
                          conversation_id: conversationId,
                          block_id: b.id,
                          age_ms: ageMs,
                          has_ocr_text: !!pending.ocr_text,
                          media: pending,
                        }));
                    } else {
                      console.log("[AI_RECEIPT_PENDING_MEDIA_EXPIRED]",
                        JSON.stringify({
                          conversation_id: conversationId,
                          block_id: b.id,
                          age_ms: ageMs,
                          received_at: pending.received_at,
                        }));
                      delete (flowVariables as any).__pending_receipt_media;
                    }
                  }
                } catch (replayErr) {
                  console.warn("[AI_RECEIPT_PENDING_MEDIA_REPLAY_FAILED]",
                    String(replayErr));
                }

                // ───────────────────────────────────────────────────────
                // [COMPROVANTE_UNSUPPORTED_MEDIA_IGNORED]
                // Guarda restrita ao bloco ai_receipt: figurinhas (sticker),
                // image/webp, image/gif, vídeo sem caption útil e
                // application/octet-stream com extensão .gif/.webp NÃO
                // disparam OCR/vision/IA, não avançam o funil e não são
                // salvos como __pending_receipt_media. No máximo 1 resposta
                // fixa por inbound (idempotência 5 min).
                // JPG/JPEG/PNG/PDF de comprovante real seguem intactos.
                // ───────────────────────────────────────────────────────
                try {
                  const _mediaAny: any = (norm as any)?.media;
                  if (_mediaAny && !_replayedFromPending) {
                    const _mediaMime = String(_mediaAny?.mime || _mediaAny?.mimetype || "")
                      .toLowerCase().split(";")[0].trim();
                    const _mediaType = String(_mediaAny?.type || "").toLowerCase();
                    const _mediaUrl = String(_mediaAny?.url || "");
                    const _mediaCaption = String(
                      _mediaAny?.caption || (typeof norm.content === "string" ? norm.content : "") || ""
                    ).trim();
                    const _isSticker = _mediaAny?.isSticker === true
                      || _mediaType === "sticker"
                      || !!_mediaAny?.rawMessage?.stickerMessage;
                    const _isWebp = _mediaMime === "image/webp";
                    const _isGif = _mediaMime === "image/gif" || _mediaAny?.isGif === true;
                    const _isVideoNoCaption = (_mediaType === "video" || _mediaMime.startsWith("video/"))
                      && _mediaCaption.length < 3;
                    const _isOctetSusp = _mediaMime === "application/octet-stream"
                      && /\.(gif|webp)(\?|#|$)/i.test(_mediaUrl);
                    const _isUnsupportedReceipt = _isSticker || _isWebp || _isGif
                      || _isVideoNoCaption || _isOctetSusp;

                    if (_isUnsupportedReceipt) {
                      const _inboundMsgId = norm.messageId || "no_msg_id";
                      const _unsupKey =
                        `unsupported_media::${conversationId}::${_inboundMsgId}`;
                      let _alreadyHandled = false;
                      try {
                        _alreadyHandled = await isDuplicateResponse(
                          supabase, conversationId, _unsupKey, 300_000,
                        );
                      } catch (_) { _alreadyHandled = false; }

                      console.log("[COMPROVANTE_UNSUPPORTED_MEDIA_IGNORED]",
                        JSON.stringify({
                          conversation_id: conversationId,
                          block_id: b.id,
                          inbound_message_id: _inboundMsgId,
                          mime: _mediaMime,
                          type: _mediaType,
                          sticker: _isSticker,
                          gif: _isGif,
                          webp: _isWebp,
                          video_no_caption: _isVideoNoCaption,
                          octet_susp: _isOctetSusp,
                          idempotent_block: _alreadyHandled,
                        }));

                      // Marca inbound como consumido para que nenhum outro
                      // bloco/orquestrador reprocesse esta mensagem.
                      if (!Array.isArray(flowVariables["__consumed_input_message_ids"])) {
                        flowVariables["__consumed_input_message_ids"] = [];
                      }
                      if (norm.messageId
                        && !flowVariables["__consumed_input_message_ids"].includes(norm.messageId)) {
                        flowVariables["__consumed_input_message_ids"].push(norm.messageId);
                      }
                      // Garante que não fica buffer pendente desta mídia inválida.
                      if ((flowVariables as any).__pending_receipt_media) {
                        delete (flowVariables as any).__pending_receipt_media;
                      }

                      if (!_alreadyHandled) {
                        const _fixedMsg = "Não consegui identificar o comprovante nessa imagem. Pode me enviar o print ou foto do comprovante Pix, por favor? 🙏";
                        chunksToSend.push({
                          type: "text",
                          payload: { text: _fixedMsg },
                          source_block_id: b.id,
                          delay: pendingDelayMs,
                        });
                        pendingDelayMs = 0;
                        try {
                          await recordSentResponse(supabase, conversationId, _unsupKey);
                        } catch (_) { /* best-effort */ }
                      }

                      // Permanece no bloco; não chama IA/OCR; não avança.
                      nextBlockId = b.id;
                      try {
                        await supabase.from("webchat_conversations").update({
                          flow_variables: flowVariables,
                          current_block_id: b.id,
                          flow_completed: false,
                        }).eq("id", conversationId);
                      } catch (_persistErr) {
                        console.warn("[COMPROVANTE_UNSUPPORTED_MEDIA_PERSIST_FAILED]",
                          String(_persistErr));
                      }
                      currentBlock = null;
                      safety = 1000;
                      break;
                    }
                  }
                } catch (_unsupErr) {
                  console.warn("[COMPROVANTE_UNSUPPORTED_MEDIA_GUARD_FAILED]",
                    String(_unsupErr));
                }



                // Se acabamos de chegar neste bloco vindo de outro, enviia instrução e PAUSA para aguardar.
                // Mas se b.id já era o current_block_id da conversa, significa que o usuário ACABOU de enviar
                // a resposta (comprovante/texto/áudio) e agora devemos processar com IA.
                // MELHORIA: Se acabamos de receber uma mensagem do lead, não pausamos, processamos imediatamente.
                // [FASE 2.2] Impede reuso de mensagem já consumida por bloco de entrada anterior
                // no mesmo ciclo (ex.: wait_response → ai_receipt). Sem isso, o ai_receipt
                // processaria imediatamente a mensagem que acabou de ser gravada em "resposta".
                const _consumedIdsForFresh = Array.isArray(flowVariables["__consumed_input_message_ids"])
                  ? flowVariables["__consumed_input_message_ids"]
                  : [];
                const _msgAlreadyConsumed = !!(norm.messageId && _consumedIdsForFresh.includes(norm.messageId));
                const _msgIsPriorAnswer = !!(
                  norm.messageId &&
                  flowVariables["__waiting_input"]?.answer_message_id === norm.messageId &&
                  flowVariables["__waiting_input"]?.block_id !== b.id
                );
                // Replay de mídia pendente conta como "fresh lead message" para
                // que o flow processe o comprovante imediatamente em vez de pausar.
                const hasFreshLeadMessage = _replayedFromPending || (
                  isLeadMessage && !isResume && !isNewFunnel
                    && !_msgAlreadyConsumed && !_msgIsPriorAnswer
                );
                if (_msgAlreadyConsumed || _msgIsPriorAnswer) {
                  console.log("[AI_RECEIPT_PRIOR_MESSAGE_IGNORED]", JSON.stringify({
                    conversation_id: conversationId,
                    block_id: b.id,
                    message_id: norm.messageId,
                    reason: _msgAlreadyConsumed ? "already_consumed" : "prior_answer_message_id",
                  }));
                }
                if (b.id !== (conv as any).current_block_id && !hasFreshLeadMessage) {
                  if (b.data?.content) {
                    chunksToSend.push({
                      type: "text",
                      payload: { text: replaceVars(b.data.content) },
                      show_typing: b.data?.show_typing,
                      typing_duration: b.data?.typing_duration_ms,
                      delay: pendingDelayMs,
                    });
                  }

                  // Timeout opt-in: só ativa quando explicitamente habilitado pelo editor.
                  // Caso contrário, mantém o comportamento legado (sem timeout, sem lock).
                  const timeoutEnabled = b.data?.timeout_enabled === true;
                  const timeoutValRaw = Number(b.data?.timeout_value);
                  const timeoutValid = timeoutEnabled && Number.isFinite(timeoutValRaw) && timeoutValRaw > 0;

                  let lockUntil: string | null = null;
                  let timeoutAtIso: string | null = null;
                  let timeoutMs = 0;
                  let timeoutUnit = "";
                  if (timeoutValid) {
                    timeoutUnit = b.data?.timeout_unit || "minutes";
                    let ms = timeoutValRaw * 1000;
                    if (timeoutUnit === "minutes") ms *= 60;
                    else if (timeoutUnit === "hours") ms *= 3600;
                    else if (timeoutUnit === "days") ms *= 86400;
                    timeoutMs = ms;
                    lockUntil = new Date(Date.now() + ms).toISOString();
                    timeoutAtIso = lockUntil;
                    updatedBotLockedUntil = lockUntil;
                    waitCreatedHere = { blockId: b.id, timeoutMs: ms, entryMs: Date.now() };
                  } else {
                    updatedBotLockedUntil = null; // legado: não trava o bot
                  }

                  // Saída cinza dedicada: APENAS timeout_next_block_id.
                  // false_next_block_id continua exclusivo da saída vermelha (resposta inválida).
                  const timeoutNextBlockId = timeoutValid
                    ? (b.data?.timeout_next_block_id || null)
                    : null;

                  const nowTs = Date.now();
                  flowVariables["waiting_for_input"] = true;
                  flowVariables["__waiting_input"] = {
                    block_id: b.id,
                    variable_name: b.data?.receipt_variable_name || "resposta",
                    question_sent_at: new Date(nowTs - 2000).toISOString(), // Subtract 2s to allow immediate response matching
                    question_text: b.data?.content ? replaceVars(b.data.content) : "Aguardando comprovante",
                    timeout_at: timeoutAtIso,
                    is_timeout: false,

                    success_next_block_id: b.data?.true_next_block_id || b.next_block_id || null,
                    timeout_next_block_id: timeoutNextBlockId,
                    question_sent: true,
                    answered: false,
                    trigger_message_id: norm.messageId || null,
                  };

                  console.log("[AI_RECEIPT_WAIT_START]", JSON.stringify({
                    conversation_id: conversationId,
                    lead_id: (conv as any).lead_id || null,
                    funnel_id: (conv as any).current_flow_id || null,
                    block_id: b.id,
                    timeout_enabled: timeoutEnabled,
                    timeout_at: timeoutAtIso,
                    current_block_id: b.id,
                    next_block_id: b.id,
                  }));
                  if (timeoutValid) {
                    console.log("[AI_RECEIPT_TIMEOUT_SCHEDULED]", JSON.stringify({
                      conversation_id: conversationId,
                      lead_id: (conv as any).lead_id || null,
                      funnel_id: (conv as any).current_flow_id || null,
                      block_id: b.id,
                      timeout_at: timeoutAtIso,
                      timeout_ms: timeoutMs,
                      timeout_unit: timeoutUnit,
                      timeout_next_block_id: timeoutNextBlockId,
                    }));
                  }

                  pendingDelayMs = 0;
                  nextBlockId = b.id; // estaciona aqui para aguardar a próxima mensagem do lead

                  // PERSIST and STOP
                  await supabase.from("webchat_conversations").update({
                    flow_variables: flowVariables,
                    current_block_id: b.id,
                    flow_completed: false,
                    bot_locked_until: lockUntil,
                  }).eq("id", conversationId);

                  currentBlock = null;
                  safety = 1000;
                  break;
                }

                const receiptVar = b.data?.receipt_variable_name || "resposta";
                const contentVal = flowVariables[receiptVar] ||
                  flowVariables["resposta"] ||
                  processedContent || norm.content || "";
                
                // Extração robusta de mídia da variável ou do payload atual
                let mediaFromVar = null;
                try {
                  // Se for string que parece JSON, tenta parsear
                  const valToParse = typeof contentVal === "string" && (contentVal.trim().startsWith("{") || contentVal.trim().startsWith("["))
                    ? JSON.parse(contentVal)
                    : contentVal;
                    
                  if (valToParse && typeof valToParse === "object" && !Array.isArray(valToParse)) {
                    // Se já for o objeto normalizado que salvamos no CRM
                    if (valToParse.type) {
                      mediaFromVar = { ...valToParse };
                      
                      // UazAPI salva o JSON bruto da mídia no campo 'text' às vezes
                      if (typeof mediaFromVar.text === "string" && mediaFromVar.text.trim().startsWith("{")) {
                        try {
                          const inner = JSON.parse(mediaFromVar.text);
                          if (inner.URL || inner.url || inner.directPath || inner.imageMessage || inner.audioMessage) {
                            mediaFromVar.url = inner.URL || inner.url || inner.directPath || mediaFromVar.url;
                            mediaFromVar.rawMessage = inner.imageMessage || inner.audioMessage || inner.documentMessage || inner;
                          }
                        } catch (_) { /* ignore */ }
                      }
                      
                      // Se o objeto tiver media_url em vez de url (compatibilidade CRM)
                      if (mediaFromVar.media_url && !mediaFromVar.url) {
                        mediaFromVar.url = mediaFromVar.media_url;
                      }
                    } 
                    // Se for o objeto de mídia bruto do WhatsApp (ex: imageMessage)
                    else {
                      const whatsappMedia = valToParse.imageMessage || valToParse.audioMessage || valToParse.documentMessage || (valToParse.url ? valToParse : null);
                      if (whatsappMedia) {
                        mediaFromVar = {
                          type: valToParse.imageMessage ? "image" : (valToParse.audioMessage ? "audio" : (valToParse.documentMessage ? "document" : "image")),
                          url: whatsappMedia.url || whatsappMedia.URL || whatsappMedia.directPath,
                          rawMessage: whatsappMedia,
                          mime: whatsappMedia.mimetype
                        };
                      }
                    }
                  }
                } catch (_) { /* não é JSON ou erro no parse */ }

                const effectiveMedia = norm.media || (mediaFromVar ? {
                  type: mediaFromVar.type || "image",
                  url: mediaFromVar.url || mediaFromVar.media_url,
                  caption: mediaFromVar.caption || mediaFromVar.text || "",
                  mime: mediaFromVar.mime || (mediaFromVar.type === "image" ? "image/jpeg" : undefined),
                  base64: mediaFromVar.base64 || mediaFromVar.media,
                  rawMessage: mediaFromVar.rawMessage,
                  messageId: mediaFromVar.message_id || mediaFromVar.messageId
                } : null);

                // Melhoria na extração do texto da variável para não confundir a IA com JSON bruto
                let contentText = (typeof contentVal === "string" && !contentVal.trim().startsWith("{"))
                  ? contentVal
                  : (contentVal?.text || (effectiveMedia ? `[Arquivo de mídia enviado: ${effectiveMedia.type}]` : String(contentVal)));
                
                // Se a variável 'resposta' for um PDF enviado pelo bot (ex: link do drive), ignore para não confundir
                if (typeof contentText === "string" && contentText.includes("drive.google.com")) {
                  contentText = "[Link de material enviado anteriormente]";
                }

                // [FASE 1] Detectar OCR/multimodal já presente em processedContent/norm.content e
                // substituir o JSON cru da mídia (URL/mediaKey/SHA) por texto OCR legível.
                const ocrCandidate: string = (typeof processedContent === "string" && processedContent.trim().length > 0
                  ? processedContent
                  : (typeof norm.content === "string" ? norm.content : "")) || "";
                const looksLikeOcr = /🖼️|Valor\s*:|Pagador\s*:|Comprovante|Pix|PIX/i.test(ocrCandidate)
                  && !ocrCandidate.trim().startsWith("{")
                  && !/mediaKey|fileSHA256|mmg\.whatsapp\.net/i.test(ocrCandidate);
                const contentTextLooksLikeMediaJson = typeof contentText === "string"
                  && (/mediaKey|fileSHA256|mmg\.whatsapp\.net|directPath/i.test(contentText)
                      || (contentText.trim().startsWith("{") && /"URL"|"url"/.test(contentText)));
                if (looksLikeOcr && contentTextLooksLikeMediaJson) {
                  console.log("[AI_RECEIPT_OCR_TEXT_DETECTED]", { ocr_len: ocrCandidate.length });
                  console.log("[AI_RECEIPT_MEDIA_JSON_SUPPRESSED]", { original_len: (contentText as string).length });
                  contentText = ocrCandidate;
                }

                const normalizeDeterministicReceiptValue = (rawValue: string): string => {
                  // Interpretação única BRL/COP (ver _shared/money-normalize.ts): "10.000" = 10000,
                  // nunca 10. Ambíguo/inválido => "" (sem valor).
                  const parsed = parseMoneyAmount(rawValue);
                  return parsed !== null ? parsed.toFixed(2) : "";
                };

                const extractDeterministicReceiptFromOcr = (ocrText: string) => {
                  const text = String(ocrText || "");
                  // [FASE 2.1] Tolerar markdown: **Valor:** 316.00 | Valor:** 316.00 | Valor: **316.00**
                  // e variações de label para o pagador: "Nome do Pagador" | "Pagador" | "Nome"
                  const valueRe = /(?:^|\n|\b)(?:[-•*]\s*)?(?:\d+[.)]\s*)?\*{0,2}\s*Valor(?:\s+(?:pago|total|do\s+pagamento))?\s*\*{0,2}\s*[:\-]\s*\*{0,2}\s*(?:R\$\s*)?([0-9][0-9.,]*)\s*\*{0,2}/i;
                  const nameRe = /(?:^|\n)\s*(?:[-•*]\s*)?(?:\d+[.)]\s*)?\*{0,2}\s*(?:Nome\s+do\s+Pagador|Pagador|Nome)\s*\*{0,2}\s*[:\-]\s*\*{0,2}\s*([^\n\r]+)/i;
                  const valueMatch = text.match(valueRe);
                  const nameMatch = text.match(nameRe);
                  const extractedValue = valueMatch ? normalizeDeterministicReceiptValue(valueMatch[1]) : "";
                  const extractedName = nameMatch
                    ? String(nameMatch[1] || "")
                      .replace(/\*{1,2}/g, "")
                      .replace(/\s+(?:\d+[.)]\s*)?(?:Data(?:\s+e\s+Hora)?|Valor|CPF|CNPJ|Banco)\b.*$/i, "")
                      .trim()
                    : "";
                  const hasReceiptSignals = /\*{0,2}\s*Valor\s*\*{0,2}\s*:|\*{0,2}\s*(?:Nome\s+do\s+)?Pagador\s*\*{0,2}\s*:|\*{0,2}\s*Data\s+e\s+Hora\s*\*{0,2}\s*:/i.test(text);
                  const rawMatchText = `${valueMatch?.[0] || ""} ${nameMatch?.[0] || ""}`;
                  const hasMarkdown = /\*\*/.test(rawMatchText);
                  if (extractedValue || extractedName) {
                    console.log("[AI_RECEIPT_MARKDOWN_REGEX_MATCH]", {
                      has_markdown: hasMarkdown,
                      raw_value: valueMatch?.[1] || "",
                      raw_name: nameMatch?.[1]?.slice(0, 80) || "",
                      value: extractedValue,
                      name: extractedName,
                    });
                  }
                  return {
                    source_len: text.length,
                    has_receipt_signals: hasReceiptSignals,
                    has_date: /Data\s+e\s+Hora\s*\*{0,2}\s*:/i.test(text),
                    raw_value: valueMatch?.[1] || "",
                    value: extractedValue,
                    name: extractedName,
                  };
                };

                const deterministicOcrText = [processedContent, norm.content, contentText]
                  .filter((part) => typeof part === "string" && part.trim().length > 0 && !part.trim().startsWith("{"))
                  .join("\n");
                const deterministicExtraction = extractDeterministicReceiptFromOcr(deterministicOcrText);
                console.log("[AI_RECEIPT_DETERMINISTIC_EXTRACTION]", deterministicExtraction);

                // ───────────────────────────────────────────────────────────
                // [AI_RECEIPT_DETERMINISTIC_SHORTCUT] — Atalho conservador (A)
                // Quando o OCR/texto já trouxer COMPROVANTE IDENTIFICADO com
                // valor + nome válidos e o valor casar com a lista aceita pelo
                // bloco/funil/produto, segue rota verde SEM chamar IA.
                // Não interfere em mídia/IA quando os critérios não baterem.
                // ───────────────────────────────────────────────────────────
                // FASE 2 — captura ANTES da definição de _auditReceipt, cujo
                // parâmetro se chama `payload` e sombrearia o `payload` do
                // request externo (o que carrega __recovery_context).
                const _outerRecoveryCtx = (payload as any).__recovery_context;
                const _auditReceipt = async (auditPayload: Record<string, any>) => {
                  try {
                    await supabase.from("ai_receipt_audits").insert({
                      conversation_id: conversationId,
                      lead_id: (conv as any).lead_id || null,
                      organization_id: (conv as any).organization_id || null,
                      funnel_id: (conv as any).current_flow_id || null,
                      block_id: b.id,
                      message_id: norm.messageId || null,
                      ocr_text_preview: String(deterministicOcrText || "").slice(0, 500),
                      ...(_outerRecoveryCtx
                        ? {
                          recovery_metadata: {
                            recovery_id: _outerRecoveryCtx.recoveryId,
                            source_message_id: _outerRecoveryCtx.originalMessageId,
                            recovered_from_openai_credit_incident: true,
                          },
                        }
                        : {}),
                      ...auditPayload,
                    });
                    if (
                      _outerRecoveryCtx && (payload as any).__recovery_checkpoint &&
                      auditPayload?.decision && auditPayload.decision !== "ai_receipt_enter"
                    ) {
                      await (payload as any).__recovery_checkpoint(
                        "terminal_decision_created",
                        { decision_created: true, decision: auditPayload.decision, route: auditPayload.route },
                      );
                    }
                  } catch (_auditErr) { /* best-effort */ }
                };

                // [AI_RECEIPT_ENTER_DEDUP — FASE 23.2] Guard anti-loop: a
                // MESMA mensagem não pode reprocessar este bloco em janela
                // curta (caso real: 101 ai_receipt_enter em 45s vindos de 3
                // message_ids). Comprovante novo = message_id novo → passa.
                // Fail-open: erro na consulta não bloqueia o fluxo.
                const _enterMsgId: string | null =
                  ((norm as any)?.messageId as string) || null;
                if (_enterMsgId && !_replayedFromPending) {
                  let _enterDup = false;
                  try {
                    const _dupSince = new Date(Date.now() - 60_000)
                      .toISOString();
                    const { data: _dupRows } = await supabase
                      .from("ai_receipt_audits")
                      .select("id")
                      .eq("conversation_id", conversationId)
                      .eq("block_id", b.id)
                      .eq("message_id", _enterMsgId)
                      .eq("decision", "ai_receipt_enter")
                      .gte("created_at", _dupSince)
                      .limit(1);
                    _enterDup = !!(_dupRows && _dupRows.length > 0);
                  } catch (_dedupErr) { /* fail-open */ }
                  if (_enterDup) {
                    console.log(
                      "[AI_RECEIPT_ENTER_DUPLICATE_SKIPPED]",
                      JSON.stringify({
                        conversation_id: conversationId,
                        block_id: b.id,
                        message_id: _enterMsgId,
                      }),
                    );
                    // Mesmo idioma do deterministic_dedup_blocked: fica no
                    // bloco, não chama IA, não avança, não responde.
                    nextBlockId = b.id;
                    currentBlock = null;
                    safety = 1000;
                    break;
                  }
                }

                await _auditReceipt({
                  source: "enter",
                  decision: "ai_receipt_enter",
                  metadata: {
                    has_media: !!(norm as any)?.media,
                    replayed_from_pending: _replayedFromPending,
                    det_value: deterministicExtraction.value,
                    det_name_len: (deterministicExtraction.name || "").length,
                    det_has_signals: deterministicExtraction.has_receipt_signals,
                  },
                });

                try {
                  const _detVal = parseFloat(String(deterministicExtraction.value || "").replace(",", "."));
                  const _detName = String(deterministicExtraction.name || "").trim();
                  const _ocrText = String(deterministicOcrText || "");
                  const _extSignalsRe = /COMPROVANTE IDENTIFICADO|Valor\s*:|Nome do Pagador|Pagador\s*:|Pix Enviado|Efetivada|ID transa[cç][aã]o|Institui[cç][aã]o/i;
                  const _hasSignals = _extSignalsRe.test(_ocrText) || deterministicExtraction.has_receipt_signals === true;

                  const _shortAckRe = /^(obg|obgda|obrigad[ao]|j[áa]\s*mandei|enviei|ok|valeu|tmj|mandei|pronto)\b\.?$/i;
                  const _curText = String((norm as any)?.content || "").trim();
                  const _curIsShortAck =
                    _curText.length > 0 && _curText.length <= 25 &&
                    _shortAckRe.test(_curText) && !_extSignalsRe.test(_curText);

                  // Lista de valores aceitos: calculada uma única vez no topo
                  // do case (FASE 27) e compartilhada pelos 3 caminhos.
                  const _acceptedValues: number[] = _receiptAcceptedValues;

                  if (!_chargeLinked && _hasSignals && _detName.length >= 3 && Number.isFinite(_detVal) && _detVal > 0) {
                    await _auditReceipt({
                      source: "deterministic",
                      identified: false,
                      name: _detName,
                      value: _detVal.toFixed(2),
                      decision: "deterministic_extracted",
                      metadata: { accepted_values: _acceptedValues, cur_text: _curText.slice(0, 80) },
                    });

                    if (_curIsShortAck) {
                      console.log("[AI_RECEIPT_DETERMINISTIC_SHORT_ACK_IGNORED]", {
                        value: _detVal, name: _detName.slice(0, 40), cur_text: _curText.slice(0, 40),
                      });
                      await _auditReceipt({
                        source: "deterministic", identified: false, name: _detName, value: _detVal.toFixed(2),
                        route: "stay", decision: "ignored_short_ack_over_ocr",
                        metadata: { cur_text: _curText.slice(0, 80) },
                      });
                      // Segue para o fluxo IA normal abaixo (não força break).
                    } else {
                      // [FASE 27] Releitura de valor alto ANTES de aceitar:
                      // corrige vírgula perdida (990 → 9,90) ou cai no menor
                      // valor aceito. É o valor final que segue para
                      // flowVariables, lead e Meta.
                      const _hvCorr = reprocessHighAmount(
                        _detVal,
                        String(deterministicExtraction.raw_value || ""),
                        _ocrText,
                        _acceptedValues,
                        "deterministic_parser",
                      );
                      const _detValFinal = _hvCorr.amount;
                      if (_hvCorr.high_value_reprocessed) await _auditHighValue(_hvCorr);

                      // [FIX pague-o-que-puder] Aceitar QUALQUER valor positivo desde que
                      // haja evidências de comprovante + nome (>=3) + valor > 0. A lista
                      // accepted_values é apenas informativa e não bloqueia rota verde.
                      const _matched = _acceptedValues.length === 0
                        ? null
                        : _acceptedValues.find((av) => Math.abs(av - _detValFinal) <= 0.01);

                      console.log("[DEPLOY_MARKER_ANY_AMOUNT_ACTIVE]", { build: "6f860259", ts: new Date().toISOString() });
                      console.log("[AI_RECEIPT_VALUE_ACCEPTED_ANY_AMOUNT]", {
                        value: _detValFinal, accepted_values: _acceptedValues, matched_value: _matched,
                      });
                      await _auditReceipt({
                        source: "deterministic", identified: true, name: _detName, value: _detValFinal.toFixed(2),
                        route: "info", decision: "receipt_value_accepted_any_amount",
                        metadata: { accepted_values: _acceptedValues, matched_value: _matched },
                      });

                      {
                        // Idempotência por hash do OCR (10 min).
                        let _ocrHash = "";
                        try {
                          const _buf = await crypto.subtle.digest(
                            "SHA-256", new TextEncoder().encode(_ocrText.slice(0, 500)),
                          );
                          _ocrHash = Array.from(new Uint8Array(_buf))
                            .map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
                        } catch (_) { _ocrHash = String(Date.now()); }
                        const _detKey = `ai_receipt_deterministic::${conversationId}::${_ocrHash}`;

                        let _dup = false;
                        try { _dup = await isDuplicateResponse(supabase, conversationId, _detKey, 600_000); } catch (_) {}
                        if (_dup) {
                          console.log("[AI_RECEIPT_DETERMINISTIC_DEDUP_BLOCKED]", { key: _detKey });
                          await _auditReceipt({
                            source: "deterministic", identified: true, name: _detName, value: _detValFinal.toFixed(2),
                            route: "none", decision: "deterministic_dedup_blocked",
                            metadata: { ocr_hash: _ocrHash },
                          });
                          // Não chama IA, não avança, fica no bloco.
                          nextBlockId = b.id;
                          currentBlock = null;
                          safety = 1000;
                          break;
                        }
                        try { await recordSentResponse(supabase, conversationId, _detKey); } catch (_) {}

                        const _nameVar = b.data?.receipt_name_var || "nomecomprovante";
                        const _valueVar = b.data?.receipt_value_var || "valorcomprovante";
                        const _finalValue = _detValFinal.toFixed(2);
                        flowVariables[_nameVar] = _detName;
                        flowVariables[_valueVar] = _finalValue;
                        (flowVariables as any).comprovante_identified = true;
                        flowVariables["ai.response"] = "";

                        if (!Array.isArray(flowVariables["__consumed_input_message_ids"])) {
                          flowVariables["__consumed_input_message_ids"] = [];
                        }
                        if (norm.messageId && !flowVariables["__consumed_input_message_ids"].includes(norm.messageId)) {
                          flowVariables["__consumed_input_message_ids"].push(norm.messageId);
                        }

                        if ((conv as any).lead_id) {
                          try {
                            const { data: _lead } = await supabase.from("leads")
                              .select("metadata").eq("id", (conv as any).lead_id).single();
                            await supabase.from("leads").update({
                              metadata: {
                                ...(_lead?.metadata || {}),
                                [_nameVar]: _detName,
                                [_valueVar]: _finalValue,
                                last_receipt_at: new Date().toISOString(),
                              },
                            }).eq("id", (conv as any).lead_id);
                          } catch (_leadErr) { /* best-effort */ }
                        }

                        const _greenNext = b.data?.true_next_block_id || b.next_block_id || null;
                        console.log("[AI_RECEIPT_DETERMINISTIC_GREEN_ROUTE]", {
                          conversation_id: conversationId,
                          block_id: b.id,
                          value: _finalValue,
                          name: _detName.slice(0, 60),
                          next_block_id: _greenNext,
                          matched_value: _matched,
                        });
                        console.log("[AI_RECEIPT_ROUTE_DECISION]", JSON.stringify({
                          route: "green",
                          reason: "deterministic_ocr_shortcut",
                          next_block_id: _greenNext,
                          saved_ai_response: false,
                        }));
                        await _auditReceipt({
                          source: "deterministic",
                          identified: true,
                          name: _detName,
                          value: _finalValue,
                          route: "green",
                          decision: "deterministic_green_route",
                          metadata: {
                            accepted_values: _acceptedValues,
                            matched_value: _matched,
                            ocr_hash: _ocrHash,
                            next_block_id: _greenNext,
                          },
                        });

                        receiptRecognizedThisLoop = true;
                        nextBlockId = _greenNext;

                        // [FIX v2] Persistir IMEDIATAMENTE o avanço para evitar
                        // race com segunda chamada concorrente do webhook (mesmo PDF
                        // dispara 2x em ~250ms). Sem checkpoint, a 2ª call lê
                        // current_block_id antigo (ai_receipt), cai em
                        // deterministic_dedup_blocked com nextBlockId=b.id e
                        // sobrescreve o avanço quando persiste no final.
                        const _greenNextBlock = _greenNext ? findBlock(_greenNext) : null;
                        currentBlock = _greenNextBlock;
                        const _oldBlockId = b.id;
                        const _waitingInputBlockId =
                          (flowVariables as any)?.__waiting_input?.block_id || null;

                        // Limpar __waiting_input para impedir que o handler do
                        // wait_response trate qualquer próximo inbound como resposta
                        // ainda em rota vermelha desse ai_receipt.
                        try {
                          delete (flowVariables as any).__waiting_input;
                          delete (flowVariables as any).waiting_for_input;
                          delete (flowVariables as any).waiting_question_sent_at;
                        } catch (_) { /* noop */ }

                        // Limpar buffer pendente de mídia.
                        try {
                          if ((flowVariables as any).__pending_receipt_media) {
                            delete (flowVariables as any).__pending_receipt_media;
                          }
                        } catch (_) { /* noop */ }

                        // CHECKPOINT: persistir current_block_id + flow_variables
                        // antes de continuar o loop, antes de qualquer reentrada
                        // concorrente, antes de qualquer dedup.
                        let _dbCurrentBlockIdAfter: string | null = null;
                        let _dbWaitingInputAfter: any = null;
                        try {
                          await supabase
                            .from("webchat_conversations")
                            .update({
                              current_block_id: _greenNext,
                              flow_variables: flowVariables,
                              updated_at: new Date().toISOString(),
                            })
                            .eq("id", conversationId);

                          // Post-check
                          const { data: _checkRow } = await supabase
                            .from("webchat_conversations")
                            .select("current_block_id, flow_variables")
                            .eq("id", conversationId)
                            .maybeSingle();
                          _dbCurrentBlockIdAfter = (_checkRow as any)?.current_block_id || null;
                          _dbWaitingInputAfter =
                            (_checkRow as any)?.flow_variables?.__waiting_input || null;

                          if (_dbCurrentBlockIdAfter !== _greenNext) {
                            console.error("[AI_RECEIPT_DETERMINISTIC_GREEN_PERSIST_FAILED]", JSON.stringify({
                              conversation_id: conversationId,
                              expected_block_id: _greenNext,
                              db_current_block_id: _dbCurrentBlockIdAfter,
                              waiting_input_db: _dbWaitingInputAfter,
                            }));
                            await _auditReceipt({
                              source: "deterministic",
                              identified: true,
                              name: _detName,
                              value: _finalValue,
                              route: "green",
                              decision: "deterministic_green_persist_failed",
                              error: "db_current_block_id_mismatch",
                              metadata: {
                                expected: _greenNext,
                                db_current_block_id: _dbCurrentBlockIdAfter,
                              },
                            });
                          }
                        } catch (_persistErr) {
                          console.error("[AI_RECEIPT_DETERMINISTIC_GREEN_PERSIST_FAILED]", String(_persistErr));
                          await _auditReceipt({
                            source: "deterministic",
                            identified: true,
                            name: _detName,
                            value: _finalValue,
                            route: "green",
                            decision: "deterministic_green_persist_failed",
                            error: String(_persistErr).slice(0, 500),
                            metadata: {},
                          });
                        }

                        const _consumedCount = Array.isArray(
                          flowVariables["__consumed_input_message_ids"],
                        )
                          ? flowVariables["__consumed_input_message_ids"].length
                          : 0;
                        console.log("[AI_RECEIPT_DETERMINISTIC_GREEN_PERSISTED]", JSON.stringify({
                          conversation_id: conversationId,
                          old_current_block_id: _oldBlockId,
                          waiting_input_block_id: _waitingInputBlockId,
                          green_next_block_id: _greenNext,
                          current_block_id_after_update: _greenNext,
                          db_current_block_id_after_update: _dbCurrentBlockIdAfter,
                          message_id: norm.messageId || null,
                          name: _detName.slice(0, 60),
                          value: _finalValue,
                          consumed_message_ids_count: _consumedCount,
                          continue_loop: !!_greenNextBlock,
                        }));
                        await _auditReceipt({
                          source: "deterministic",
                          identified: true,
                          name: _detName,
                          value: _finalValue,
                          route: "green",
                          decision: "deterministic_green_persisted",
                          metadata: {
                            old_current_block_id: _oldBlockId,
                            waiting_input_block_id: _waitingInputBlockId,
                            green_next_block_id: _greenNext,
                            db_current_block_id_after_update: _dbCurrentBlockIdAfter,
                            consumed_message_ids_count: _consumedCount,
                            continue_loop: !!_greenNextBlock,
                          },
                        });
                        // break: sai do switch; loop continua em _greenNext (Pixel/Purchase).
                        break;
                      }
                    }
                  }
                } catch (_detErr) {
                  console.warn("[AI_RECEIPT_DETERMINISTIC_SHORTCUT_FAILED]", String(_detErr));
                  await _auditReceipt({
                    source: "deterministic", decision: "shortcut_exception",
                    error: String(_detErr).slice(0, 500), metadata: {},
                  });
                }


                const hasMedia = !!effectiveMedia && (
                  (effectiveMedia.type === "image" &&
                    b.data?.receipt_understand_image !== false) ||
                  (effectiveMedia.type === "audio" &&
                    b.data?.receipt_understand_audio !== false) ||
                  (effectiveMedia.type === "document" &&
                    b.data?.receipt_understand_pdf !== false)
                );

                console.log(
                  "[uazapi-webhook] [receipt_recognition_start] block_id:",
                  b.id,
                  "conversation_id:",
                  conversationId,
                  "media_type:",
                  effectiveMedia?.type,
                );
                console.log("[AI_RECEIPT_PDF_AUDIT_START]", JSON.stringify({
                  block_id: b.id,
                  conversation_id: conversationId,
                  lead_id: (conv as any).lead_id || null,
                  message_id: norm.messageId || null,
                  inbound_text_preview: typeof norm.content === "string" ? String(norm.content).slice(0, 200) : null,
                  processed_content_preview: typeof processedContent === "string" ? processedContent.slice(0, 200) : null,
                  norm_media_present: !!norm.media,
                  media_from_var_present: !!mediaFromVar,
                }));
                console.log("[AI_RECEIPT_PDF_MEDIA]", JSON.stringify({
                  effective_media_present: !!effectiveMedia,
                  type: effectiveMedia?.type || null,
                  mime: (effectiveMedia as any)?.mime || null,
                  url: effectiveMedia?.url || null,
                  has_base64: !!(effectiveMedia as any)?.base64,
                  base64_len: (effectiveMedia as any)?.base64?.length || 0,
                  has_rawMessage: !!(effectiveMedia as any)?.rawMessage,
                  caption: (effectiveMedia as any)?.caption || null,
                  text_field: (effectiveMedia as any)?.text || null,
                  receipt_understand_pdf: b.data?.receipt_understand_pdf,
                  hasMedia_resolved: hasMedia,
                }));


                try {
                  // [FIX 18.1] Guard de LOVABLE_API_KEY removido APENAS deste fluxo ai_receipt:
                  // a chave/provider reais são resolvidos por applyProviderModel abaixo
                  // (openai -> OPENAI_API_KEY; gemini/lovable -> gateway Lovable). Assim o bloco
                  // configurado como OpenAI não é mais barrado por falta de LOVABLE_API_KEY.
                  // Uma falha real de credencial/IA cai no catch com fallback seguro.

                  // Substitui variáveis no prompt também para garantir que referências como {{nome}} funcionem
                  // Removemos redundâncias e focamos no objetivo
                  const blockPrompt = replaceVars(b.data?.receipt_prompt || "Você é Sandra, uma assistente virtual.");

                  const messages: any[] = [
                    {
                      role: "system",
                      content: `${blockPrompt}


### INSTRUÇÕES DE EXTRAÇÃO (AGILIDADE E PRECISÃO)
1. Sua prioridade absoluta é a IMAGEM/PDF ANEXADO **ou** o TEXTO OCR/MULTIMODAL já extraído (ex.: "🖼️ Imagem: 1. Valor: ... 2. Nome do Pagador: ..."). Trate o texto OCR como evidência equivalente ao anexo.
2. Ignore valores de exemplo citados nas regras (como R$ 10,00) se eles forem diferentes do valor no comprovante real.
3. Extraia o NOME completo do pagador e o VALOR exato pago.
4. "identified": deve ser true se houver anexo real de comprovante (Pix, transferência, depósito) **OU** se o texto OCR/multimodal contiver evidências claras de pagamento (valor + nome do pagador, ou menção a Pix/InfinitePay/Nubank/Mercado Pago/transferência/depósito com valor).
5. Se "identified" for true, o campo "response" DEVE ser obrigatoriamente vazio "". Não envie nenhuma mensagem de texto.
6. Se não for um comprovante, "identified" deve ser false e "response" deve conter a resposta curta de acordo com as REGRAS.
7. Se o anexo/OCR estiver ilegível ou incompleto, "identified" deve ser false e "response" deve pedir um novo envio nítido.
8. Se o conteúdo extraído de PDF/OCR contiver "Pix Enviado", "Efetivada", valor em R$, recebedor, ID de transação e instituição bancária, considere comprovante válido mesmo que o nome apareça quebrado em várias linhas. Recombine o nome do recebedor/pagador em uma única linha.


### REQUISITO DE SAÍDA:
Responda APENAS com um objeto JSON válido.

FORMATO JSON:
{
  "identified": true,
  "name": "Nome Completo do Pagador",
  "value": "10.00",
  "response": ""
}`,
                    },
                  ];

                  const userContent: any[] = [];
                  let pdfUnreadableForReceipt = false;
                  
                  // Inclusão do contexto da mensagem enviada anteriormente
                  if (b.data?.receipt_sent_message) {
                    const sentMsg = replaceVars(b.data.receipt_sent_message);
                    userContent.push({
                      type: "text",
                      text: `Contexto (Mensagem que o bot enviou antes): ${sentMsg}`
                    });
                  }

                  // Limpeza do contentText para evitar que a IA tente seguir links
                  let displayContent = contentText;
                  if (typeof contentText === "string" && (
                    contentText.startsWith("http") || 
                    contentText.includes("mmg.whatsapp.net") ||
                    /\.(jpg|jpeg|png|pdf|webp|ogg|mp3|mp4|enc)$/i.test(contentText)
                  )) {
                    displayContent = `[Arquivo de mídia fornecido - Analise a IMAGEM ANEXADA em vez de links]`;
                  }

                  userContent.push({
                    type: "text",
                    text:
                      `Conteúdo da variável ${receiptVar}: ${displayContent}\n\nMensagem atual do usuário: ${
                        processedContent || norm.content || (hasMedia ? "[Arquivo de mídia enviado]" : "")
                      }`,
                  });

                  if (hasMedia && effectiveMedia) {
                    let mediaData = "";
                    if (effectiveMedia.base64) {
                      mediaData = effectiveMedia.base64;
                    } else if (effectiveMedia.url && !isWhatsappEncryptedUrl(effectiveMedia.url)) {
                      try {
                        console.log("[uazapi-webhook] ai_receipt: fetching public media url", effectiveMedia.url);
                        const resp = await fetch(effectiveMedia.url);
                        if (resp.ok) {
                          const buffer = await resp.arrayBuffer();
                          mediaData = encodeBase64(buffer);
                          console.log("[uazapi-webhook] ai_receipt: success fetching public media", { b64Len: mediaData.length });
                        } else {
                          console.warn("[uazapi-webhook] ai_receipt: failed to fetch public media url, status:", resp.status);
                        }
                      } catch (err) {
                        console.warn("[uazapi-webhook] ai_receipt: error fetching public media url", err);
                      }
                    } 
                    
                    if (!mediaData && effectiveMedia.rawMessage) {
                      console.log("[uazapi-webhook] ai_receipt: attempting downloadMediaBase64", { mediaType: effectiveMedia.type });
                      const dl = await downloadMediaBase64(
                        resolvedEvoUrl,
                        resolvedApiKeys,
                        effectiveMedia.rawMessage,
                        (effectiveMedia as any).messageId || norm.messageId,
                        effectiveMedia.type as any,
                        norm.remoteJid,
                        instance.name || norm.instance,
                        instance.instance_id,
                      );

                      if (dl?.base64) {
                        mediaData = dl.base64;
                      } else {
                        console.warn(
                          "[uazapi-webhook] ai_receipt: could not download media for IA",
                        );
                      }
                    }

                    if (mediaData) {
                      console.log(
                        "[uazapi-webhook] ai_receipt: sending media to IA",
                        { type: effectiveMedia.type, b64Len: mediaData.length },
                      );
                      console.log("[AI_RECEIPT_PDF_DOWNLOAD]", JSON.stringify({
                        type: effectiveMedia.type,
                        mime: (effectiveMedia as any).mime || null,
                        b64_len: mediaData.length,
                        source: (effectiveMedia as any).base64 ? "inline_base64"
                          : (effectiveMedia.url && !isWhatsappEncryptedUrl(effectiveMedia.url) ? "public_url_fetch" : "downloadMediaBase64"),
                      }));

                      // Use proper vision block for images only. 
                      // PDFs are NOT supported via image_url in chat/completions.
                      if (effectiveMedia.type === "image") {
                        const mime = effectiveMedia.mime || "image/jpeg";
                        userContent.push({
                          type: "image_url",
                          image_url: {
                            url: `data:${mime};base64,${mediaData}`,
                          },
                        });
                      } else if (
                        effectiveMedia.type === "audio" &&
                        b.data?.receipt_understand_audio !== false
                      ) {
                        userContent.push({
                          type: "text",
                          text: "[O usuário enviou um áudio]",
                        });
                      } else if (
                        effectiveMedia.type === "document"
                      ) {
                        const isPDF = effectiveMedia.mime === "application/pdf" || (effectiveMedia.text || "").toLowerCase().endsWith(".pdf");
                        // Tenta extrair o texto do PDF e injetar no contexto antes de chamar a IA.
                        // Isso garante que QUALQUER provedor configurado no bloco (OpenAI/GPT inclusive)
                        // consiga ler o comprovante, já que /chat/completions OpenAI não aceita PDF via image_url.
                        let pdfText = "";
                        if (isPDF) {
                          try {
                            const binStr = atob(mediaData);
                            const pdfBytes = new Uint8Array(binStr.length);
                            for (let i = 0; i < binStr.length; i++) pdfBytes[i] = binStr.charCodeAt(i);
                            console.log("[AI_RECEIPT_PDF_BYTES]", JSON.stringify({ bytes: pdfBytes.byteLength, expected_public_url: effectiveMedia.url || null }));
                            const { extractText, getDocumentProxy } = await import("https://esm.sh/unpdf@0.12.1");
                            const doc = await getDocumentProxy(pdfBytes);
                            try {
                              const { text } = await extractText(doc, { mergePages: true });
                              pdfText = Array.isArray(text) ? text.join("\n") : String(text || "");
                            } catch (_) { /* fallback abaixo */ }
                            if (pdfText.trim().length < 5) {
                              const pages: string[] = [];
                              for (let i = 1; i <= Math.min(doc.numPages, 10); i++) {
                                try {
                                  const pg = await doc.getPage(i);
                                  const content = await pg.getTextContent();
                                  pages.push(content.items.map((it: any) => it.str).join(" "));
                                } catch (_) {}
                              }
                              pdfText = pages.join("\n");
                            }
                            console.log("[uazapi-webhook] ai_receipt: PDF text extracted", { len: pdfText.length, pages: doc.numPages });
                            console.log("[AI_RECEIPT_PDF_OCR]", JSON.stringify({
                              extracted_len: pdfText.length,
                              pages: doc.numPages,
                              preview: pdfText.slice(0, 600),
                              will_inject_to_llm: pdfText.trim().length >= 20,
                            }));
                            if (pdfText.trim().length < 20) {
                              console.log("[AI_RECEIPT_PDF_FALLBACK_START]", JSON.stringify({ reason: "unpdf_text_too_short", extracted_len: pdfText.trim().length, bytes: pdfBytes.byteLength }));
                              const fallbackText = await processMediaToText(supabaseUrl, serviceKey, {
                                kind: "document",
                                base64: mediaData,
                                mime: "application/pdf",
                                filename: effectiveMedia.text || effectiveMedia.caption || "documento.pdf",
                                organization_id: (conv as any).organization_id,
                              });
                              if (fallbackText && fallbackText.trim().length >= 20) {
                                pdfText = fallbackText.trim();
                                console.log("[AI_RECEIPT_PDF_FALLBACK_OK]", JSON.stringify({ extracted_len: pdfText.length, preview: pdfText.slice(0, 600) }));
                              } else {
                                pdfUnreadableForReceipt = true;
                                console.warn("[AI_RECEIPT_PDF_UNREADABLE]", JSON.stringify({ reason: "fallback_empty_or_short", fallback_len: fallbackText?.trim().length || 0, bytes: pdfBytes.byteLength }));
                              }
                            }

                          } catch (pdfErr) {
                            console.warn("[uazapi-webhook] ai_receipt: PDF extraction failed", pdfErr);
                            pdfUnreadableForReceipt = true;
                          }
                        }
                        if (pdfText && pdfText.trim().length >= 20) {
                          userContent.push({
                            type: "text",
                            text: `Conteúdo extraído do PDF do comprovante (anexo do usuário):\n"""\n${pdfText.slice(0, 8000)}\n"""\nUse APENAS esse conteúdo para identificar valor, pagador e data.`,
                          });
                        } else {
                          userContent.push({
                            type: "text",
                            text: `[O usuário enviou um documento ${isPDF ? "PDF" : ""} (${
                              effectiveMedia.text || effectiveMedia.caption || "sem nome"
                            })] - Não foi possível extrair texto confiável do anexo; NÃO trate como objeção comum.`,
                          });
                        }
                      }
                    }
                  }

                  messages.push({ role: "user", content: userContent });
                  console.log(
                    "[uazapi-webhook] [receipt_payload_final] payload:",
                    JSON.stringify({
                      media_type: effectiveMedia?.type || null,
                      messages_count: messages.length,
                      user_content_types: userContent.map((c) => c.type),
                    }),
                  );
                  console.log("[AI_RECEIPT_PROMPT_PAYLOAD]", JSON.stringify({
                    messages_count: messages.length,
                    user_content_types: userContent.map((c) => c.type),
                    user_text_preview: userContent
                      .filter((c: any) => c.type === "text")
                      .map((c: any) => String(c.text || "").slice(0, 400))
                  }));

                  if (pdfUnreadableForReceipt) {
                    console.log("[AI_RECEIPT_ROUTE_DECISION]", JSON.stringify({
                      route: "stay",
                      reason: "pdf_unreadable_empty_response",
                      next_block_id: b.id,
                      saved_ai_response: false,
                    }));
                    nextBlockId = b.id;
                  } else {



                  // ============================================================
                  // Resolve AI provider/model com a seguinte prioridade:
                  //   1) Config do PRÓPRIO BLOCO (receipt_ai_provider/model/auth)
                  //   2) Padrão GLOBAL da plataforma: OpenAI GPT-5 Mini (auth global)
                  //   3) Roteamento da organização (resolveAIProvider) como fallback
                  //   4) Lovable Gateway (Gemini) como último recurso
                  // ============================================================

                  let aiApiKey = Deno.env.get("LOVABLE_API_KEY") || "";
                  let aiUrl = "https://ai.gateway.lovable.dev/v1/chat/completions";
                  let aiModel = "google/gemini-2.5-flash"; // fallback último recurso
                  let aiSource: "block" | "platform_default" | "org" | "fallback" = "fallback";

                  // PADRÃO GLOBAL DA PLATAFORMA
                  const PLATFORM_DEFAULT_PROVIDER = "openai";
                  const PLATFORM_DEFAULT_MODEL = "gpt-5-mini";
                  const PLATFORM_DEFAULT_AUTH = "global";

                  // Se o bloco não tem provider configurado, herda o padrão global da plataforma
                  const blockProvider = (b.data?.receipt_ai_provider as string | undefined) || PLATFORM_DEFAULT_PROVIDER;
                  const blockModel = (b.data?.receipt_ai_model as string | undefined) || (b.data?.receipt_ai_provider ? "" : PLATFORM_DEFAULT_MODEL);
                  const blockAuthMode = (b.data?.receipt_ai_auth_mode as string | undefined) || PLATFORM_DEFAULT_AUTH;
                  const blockApiKey = (b.data?.receipt_ai_api_key as string | undefined) || "";
                  const blockHasExplicitConfig = !!(b.data?.receipt_ai_provider);

                  const applyProviderModel = (provider: string, model: string, apiKey: string) => {
                    const isOpenAI = provider === "openai" || apiKey.startsWith("sk-");
                    if (isOpenAI) {
                      aiUrl = "https://api.openai.com/v1/chat/completions";
                      aiApiKey = apiKey;
                      aiModel = model || PLATFORM_DEFAULT_MODEL;
                    } else {
                      // lovable / gemini / qualquer outro -> Gateway Lovable
                      aiUrl = "https://ai.gateway.lovable.dev/v1/chat/completions";
                      aiApiKey = apiKey || Deno.env.get("LOVABLE_API_KEY") || "";
                      if (model) {
                        aiModel = model.includes("/") ? model : (provider === "gemini" ? `google/${model}` : `openai/${model}`);
                      } else {
                        aiModel = "google/gemini-2.5-flash";
                      }
                    }
                  };

                  try {
                    let key = "";
                    if (blockAuthMode === "manual" && blockApiKey) {
                      key = blockApiKey;
                    } else {
                      // global: tenta org_ai_credentials, cai para envs
                      try {
                        const resolved = await resolveAIProvider(
                          instance.organization_id,
                          "image_vision",
                        );
                        if (resolved && (blockProvider === "lovable" || resolved.provider === blockProvider)) {
                          key = resolved.apiKey;
                        }
                      } catch (_) { /* ignora */ }
                      if (!key) {
                        if (blockProvider === "openai") key = Deno.env.get("OPENAI_API_KEY") || "";
                        else if (blockProvider === "gemini") key = Deno.env.get("LOVABLE_API_KEY") || "";
                        else key = Deno.env.get("LOVABLE_API_KEY") || "";
                      }
                    }
                    applyProviderModel(blockProvider, blockModel, key);
                    aiSource = blockHasExplicitConfig ? "block" : "platform_default";
                  } catch (e) {
                    console.warn("[uazapi-webhook] ai_receipt: provider resolve failed, falling back to org", e);
                  }

                  if (aiSource === "fallback") {
                    try {
                      const resolved = await resolveAIProvider(
                        instance.organization_id,
                        "image_vision",
                      );
                      applyProviderModel(resolved.provider, blockModel || resolved.model || "", resolved.apiKey);
                      aiSource = "org";
                    } catch (e) {
                      console.warn(
                        "[uazapi-webhook] ai_receipt: resolveAIProvider failed, falling back to Lovable Gateway",
                        e,
                      );
                    }
                  }

                  console.log("[uazapi-webhook] ai_receipt: provider resolved", {
                    source: aiSource,
                    provider: blockProvider,
                    model: aiModel,
                    auth_mode: blockAuthMode,
                    block_has_explicit_config: blockHasExplicitConfig,
                  });

                  // ============================================================
                  // [COMPROVANTE_AI_CALL_BLOCKED] Trava lógica anti-duplicação
                  // de chamada IA no contexto comprovante. Chave:
                  //   conversation_id + inbound_message_id + receipt_context
                  // TTL: 5 min. Fail-CLOSED: se já houve decisão IA nos últimos
                  // 5 min para este inbound, NÃO chama IA novamente — evita
                  // 2x/3x respostas concorrentes (ai_receipt + ai_takeover +
                  // orquestrador + retry) para o mesmo inbound_message_id.
                  // ============================================================
                  const _inboundMsgIdForLock = norm.messageId || "no_msg_id";
                  const _aiReceiptCallLockKey =
                    `ai_call::ai_receipt_objection::${conversationId}::${_inboundMsgIdForLock}`;
                  let _aiReceiptCallBlocked = false;
                  if (norm.messageId) {
                    try {
                      _aiReceiptCallBlocked = await isDuplicateResponse(
                        supabase,
                        conversationId,
                        _aiReceiptCallLockKey,
                        300_000,
                      );
                    } catch (_lockErr) {
                      _aiReceiptCallBlocked = false; // só fail-open se o check em si falhar
                    }
                  }
                  let aiResp: Response | null = null;
                  if (_aiReceiptCallBlocked) {
                    console.log(
                      "[COMPROVANTE_AI_CALL_BLOCKED]",
                      JSON.stringify({
                        conversation_id: conversationId,
                        inbound_message_id: _inboundMsgIdForLock,
                        block_id: b.id,
                        receipt_context: "ai_receipt_objection",
                        reason: "duplicate_ai_call_within_5min",
                      }),
                    );
                    // Fail-closed: não chama IA, não envia nada novo.
                    // Permanece no bloco aguardando próxima mensagem real.
                    nextBlockId = b.id;
                  } else {
                  // Reserva a chave ANTES do fetch — invocações concorrentes
                  // verão duplicidade e abortarão.
                  if (norm.messageId) {
                    try {
                      await recordSentResponse(
                        supabase,
                        conversationId,
                        _aiReceiptCallLockKey,
                      );
                    } catch (_) { /* best-effort */ }
                  }

                  aiResp = await fetch(aiUrl, {
                    method: "POST",
                    headers: {
                      "Authorization": `Bearer ${aiApiKey}`,
                      "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                      model: aiModel,
                      messages,
                      response_format: { type: "json_object" },
                    }),
                  });

                  if (aiResp && aiResp.ok) {
                    const aiData = await aiResp.json();
                    let aiContent = aiData.choices[0].message.content || "{}";
                    // Strip markdown code blocks if present
                    if (aiContent.includes("```")) {
                      aiContent = aiContent.replace(/```json|```/g, "").trim();
                    }
                    console.log(
                      "[uazapi-webhook] [pixel_meta_response] raw:",
                      aiContent,
                    );
                    console.log("[AI_RECEIPT_RAW_RESULT]", JSON.stringify({ raw_content: String(aiContent).slice(0, 1500) }));
                    const result = JSON.parse(aiContent);

                    console.log("[uazapi-webhook] [receipt_recognition_success] result:", result);
                    console.log("[AI_RECEIPT_LLM_RESULT]", { identified: result?.identified, name: result?.name, value: result?.value, response_preview: typeof result?.response === "string" ? result.response.slice(0, 120) : null });
                    console.log("[AI_RECEIPT_PARSED_RESULT]", JSON.stringify({
                      identified: result?.identified,
                      name: result?.name || "",
                      value: result?.value || "",
                      response: typeof result?.response === "string" ? result.response.slice(0, 300) : "",
                    }));


                    if (result?.identified === false && deterministicExtraction.value && deterministicExtraction.name) {
                      result.identified = true;
                      result.name = deterministicExtraction.name;
                      result.value = deterministicExtraction.value;
                      result.response = "Comprovante identificado com sucesso.";
                      console.log("[AI_RECEIPT_DETERMINISTIC_FALLBACK_APPLIED]", {
                        identified: result.identified,
                        name: result.name,
                        value: result.value,
                        llm_identified: false,
                      });
                    }

                    // [AI_RECEIPT_VALUE_ZERO_GUARD — FASE 23.2] Comprovante
                    // "identificado" com valor 0/vazio NÃO pode avançar rota
                    // verde silenciosamente (caso real: PDF PicPay com OCR
                    // "COMPROVANTE IDENTIFICADO | Valor: 0.00" avançou para
                    // brinde/upsell sem Purchase). 1) fallback regex de moeda
                    // no OCR completo; 2) sem valor → rota vermelha auditada
                    // pedindo reenvio. Não altera comprovantes com valor > 0.
                    try {
                      const _resValNum = parseFloat(
                        String(result.value ?? "")
                          .replace(/[^\d.,]/g, "")
                          .replace(/\.(?=\d{3}(\D|$))/g, "")
                          .replace(",", "."),
                      );
                      if (
                        result.identified === true &&
                        (!Number.isFinite(_resValNum) || _resValNum <= 0)
                      ) {
                        const _ocrFull = String(deterministicOcrText || "");
                        const _moneyRe =
                          /R\$\s*([0-9]+(?:\.[0-9]{3})*(?:[.,][0-9]{1,2})?)|(?:\bvalor\b[^\d]{0,20})([0-9]+(?:\.[0-9]{3})*(?:[.,][0-9]{1,2})?)/gi;
                        let _m: RegExpExecArray | null;
                        let _fallbackVal = 0;
                        while ((_m = _moneyRe.exec(_ocrFull))) {
                          let _raw = String(_m[1] || _m[2] || "");
                          if (_raw.includes(",") && _raw.includes(".")) {
                            _raw = _raw.replace(/\./g, "").replace(",", ".");
                          } else if (_raw.includes(",")) {
                            _raw = _raw.replace(",", ".");
                          }
                          const _v = parseFloat(_raw);
                          if (Number.isFinite(_v) && _v > 0) {
                            _fallbackVal = _v;
                            break;
                          }
                        }
                        if (_fallbackVal > 0) {
                          result.value = _fallbackVal.toFixed(2);
                          console.log(
                            "[AI_RECEIPT_VALUE_ZERO_FALLBACK_APPLIED]",
                            JSON.stringify({ value: result.value }),
                          );
                          await _auditReceipt({
                            source: "value_zero_guard",
                            identified: true,
                            name: result.name || null,
                            value: result.value,
                            decision: "value_zero_regex_fallback",
                            metadata: { llm_identified: true },
                          });
                        } else {
                          console.log(
                            "[AI_RECEIPT_VALUE_ZERO_RED_ROUTE]",
                            JSON.stringify({
                              conversation_id: conversationId,
                              block_id: b.id,
                            }),
                          );
                          await _auditReceipt({
                            source: "value_zero_guard",
                            identified: false,
                            name: result.name || null,
                            value: "0.00",
                            route: "red",
                            decision: "receipt_identified_value_zero",
                            metadata: { llm_identified: true },
                          });
                          result.identified = false;
                          if (
                            !result.response ||
                            !String(result.response).trim()
                          ) {
                            result.response =
                              "Recebi seu comprovante, mas não consegui confirmar o valor pago 😕 Pode me enviar o comprovante completo novamente, por favor? 🙏";
                          }
                        }
                      }
                    } catch (_zeroGuardErr) {
                      console.warn(
                        "[AI_RECEIPT_VALUE_ZERO_GUARD_FAILED]",
                        String(_zeroGuardErr),
                      );
                    }

                    // Importante: Considerar identificado se tiver nome E valor mesmo que a IA oscile no booleano
                    const isIdentified = result.identified === true || (!!result.name && !!result.value && parseFloat(result.value.replace(/[^\d.,]/g, "").replace(",", ".")) > 0);
                    console.log("[AI_RECEIPT_IS_IDENTIFIED_DECISION]", { isIdentified, reason: result.identified === true ? "llm_true" : (isIdentified ? "name_value_fallback" : "llm_false_no_fallback") });




                    if (isIdentified && !_chargeLinked) {
                      receiptRecognizedThisLoop = true;
                      const nameVar = b.data?.receipt_name_var ||
                        "nomecomprovante";
                      const valueVar = b.data?.receipt_value_var ||
                        "valorcomprovante";
                      const extractedName = String(
                        result.name || "Não identificado",
                      ).trim();
                      let extractedValue = String(result.value || "0").trim();

                      // Interpretação única BRL/COP (ver _shared/money-normalize.ts):
                      // "R$ 1.500,00" -> 1500.00 | "$ 10.000" -> 10000.00 | "316" -> 316.00.
                      // Ambíguo/inválido -> 0.00 (como antes).
                      const finalValueNum = parseMoneyAmount(extractedValue) ?? NaN;
                      let finalValue = isNaN(finalValueNum) ? "0.00" : finalValueNum.toFixed(2);

                      // [FASE 27] Releitura de valor alto antes de gravar.
                      if (!isNaN(finalValueNum)) {
                        const _hvCorr = reprocessHighAmount(
                          finalValueNum,
                          String(result.value || ""),
                          String(deterministicOcrText || ""),
                          _receiptAcceptedValues,
                          "ai",
                        );
                        if (_hvCorr.high_value_reprocessed) {
                          finalValue = _hvCorr.amount.toFixed(2);
                          await _auditHighValue(_hvCorr);
                        }
                      }

                      flowVariables[nameVar] = extractedName;
                      flowVariables[valueVar] = finalValue;

                      // Update lead metadata safely
                      if ((conv as any).lead_id) {
                        try {
                          const { data: lead } = await supabase.from("leads")
                            .select("metadata").eq("id", (conv as any).lead_id)
                            .single();
                          console.log(`[receipt_recognition_success] lead_id: ${(conv as any).lead_id}, name: ${extractedName}, value: ${finalValue}`);
                          await supabase.from("leads").update({
                            metadata: {
                              ...(lead?.metadata || {}),
                              [nameVar]: extractedName,
                              [valueVar]: finalValue,
                              last_receipt_at: new Date().toISOString(),
                            },
                          }).eq("id", (conv as any).lead_id);
                        } catch (leadErr) {
                          console.error(
                            "[uazapi-webhook] error updating lead metadata:",
                            leadErr,
                          );
                        }
                      }

                      // Log to agent_action_logs for dashboard analysis
                      try {
                        await supabase.from("agent_action_logs").insert({
                          organization_id: (conv as any).organization_id,
                          conversation_id: conversationId,
                          lead_id: (conv as any).lead_id,
                          action_type: "receipt_extraction",
                          action_data: {
                            block_id: b.id,
                            variable_name: nameVar,
                            value_variable: valueVar,
                          },
                          result: {
                            name: extractedName,
                            value: extractedValue,
                            message_id: norm.messageId,
                          },
                          success: true,
                        });
                      } catch (logErr) {
                        console.warn(
                          "[uazapi-webhook] failed to log receipt action:",
                          logErr,
                        );
                      }

                      // identified as receipt: NO message to lead, just follow routing
                      console.log("[uazapi-webhook] [receipt_next_block_execute] follow success path:", b.data?.true_next_block_id);
                      console.log("[AI_RECEIPT_ROUTE_DECISION]", JSON.stringify({
                        route: "green",
                        reason: "identified_true",
                        next_block_id: b.data?.true_next_block_id || null,
                        saved_ai_response: false,
                      }));
                      nextBlockId = b.data?.true_next_block_id || null;
                    } else {
                      // NOT identified: new routing logic (no engine-side send)
                      const aiResponseText = (result.response || "").trim();
                      if (aiResponseText) {
                        // Expose to red path Mensagem block via {{ai.response}}
                        flowVariables["ai.response"] = aiResponseText;
                        console.log("[uazapi-webhook] [AI_RECEIPT_RESPONSE] follow red path with ai.response var:", b.data?.false_next_block_id);
                        console.log("[AI_RECEIPT_ROUTE_DECISION]", JSON.stringify({
                          route: "red",
                          reason: "identified_false_with_response",
                          next_block_id: b.data?.false_next_block_id || null,
                          saved_ai_response: true,
                          ai_response_preview: aiResponseText.slice(0, 200),
                        }));
                        nextBlockId = b.data?.false_next_block_id || null;
                      } else {
                        // No response → stay on current block so timeout scheduler can act
                        console.log("[uazapi-webhook] [AI_RECEIPT_RESPONSE] empty response → stay on current block for timeout");
                        console.log("[AI_RECEIPT_ROUTE_DECISION]", JSON.stringify({
                          route: "stay",
                          reason: "identified_false_empty_response",
                          next_block_id: b.id,
                          saved_ai_response: false,
                        }));
                        nextBlockId = b.id; // sentinel: persistence keeps current_block_id = b.id
                      }


                    }

                  } else {
                    console.error(
                      "[uazapi-webhook] ai_receipt AI error:",
                      aiResp ? await aiResp.text() : "(no response)",
                    );
                    console.log("[AI_RECEIPT_ROUTE_DECISION]", JSON.stringify({ route: "red", reason: "ai_http_error", next_block_id: b.data?.false_next_block_id || null }));
                    nextBlockId = b.data?.false_next_block_id || null;
                  }
                  } // close [COMPROVANTE_AI_CALL_BLOCKED] else wrapper
                  }
                  console.log("[AI_RECEIPT_PDF_AUDIT_END]", JSON.stringify({ block_id: b.id, conversation_id: conversationId, next_block_id: nextBlockId }));

                } catch (e) {
                  console.error("[uazapi-webhook] ai_receipt exception:", e);
                  // [FIX 18.1] Fallback seguro quando a IA realmente falha: garante que a chave
                  // ai.response exista (vazia) para o renderizador substituir por "" em vez de
                  // vazar o literal {{ai.response}}. Segue a rota não-comprovante (não trava/loopa).
                  if (
                    !(flowVariables as any)["ai.response"] ||
                    !String((flowVariables as any)["ai.response"]).trim()
                  ) {
                    (flowVariables as any)["ai.response"] = "";
                  }
                  nextBlockId = b.data?.false_next_block_id || null;
                }

                // Sempre limpa o buffer pendente após processar ai_receipt
                // (sucesso, falha ou exceção). NÃO dispara verde/Pixel/Purchase
                // — apenas remove a flag para evitar replay duplicado.
                if ((flowVariables as any).__pending_receipt_media) {
                  const _cleared = (flowVariables as any)
                    .__pending_receipt_media;
                  delete (flowVariables as any).__pending_receipt_media;
                  console.log("[AI_RECEIPT_PENDING_MEDIA_CLEARED]",
                    JSON.stringify({
                      conversation_id: conversationId,
                      block_id: b.id,
                      replayed: _replayedFromPending,
                      media_url: _cleared?.url,
                    }));
                }

                // FORCE CLEAR: remoção real da chave JSONB direto no DB, mesmo
                // que o objeto flowVariables em memória não contivesse a flag
                // (race com o side-write de [AI_RECEIPT_PENDING_MEDIA_SAVED]).
                try {
                  const { data: _fvRow } = await supabase
                    .from("webchat_conversations")
                    .select("flow_variables")
                    .eq("id", conversationId)
                    .maybeSingle();
                  const _fvDb: any = (_fvRow as any)?.flow_variables || {};
                  if (
                    _fvDb && typeof _fvDb === "object" &&
                    Object.prototype.hasOwnProperty.call(
                      _fvDb,
                      "__pending_receipt_media",
                    )
                  ) {
                    const _removedUrl = _fvDb?.__pending_receipt_media?.url ||
                      null;
                    delete _fvDb.__pending_receipt_media;
                    await supabase
                      .from("webchat_conversations")
                      .update({ flow_variables: _fvDb })
                      .eq("id", conversationId);
                    if ((flowVariables as any).__pending_receipt_media) {
                      delete (flowVariables as any).__pending_receipt_media;
                    }
                    console.log(
                      "[AI_RECEIPT_PENDING_MEDIA_FORCE_CLEARED]",
                      JSON.stringify({
                        conversation_id: conversationId,
                        block_id: b.id,
                        media_url: _removedUrl,
                      }),
                    );
                  }
                } catch (_forceClearErr) {
                  console.warn(
                    "[AI_RECEIPT_PENDING_MEDIA_FORCE_CLEAR_FAILED]",
                    String(_forceClearErr),
                  );
                }


                 // If "stay on current block" was decided (nextBlockId === b.id), do not advance
                 if (nextBlockId === b.id) {
                   currentBlock = null; // stop loop; persistence keeps current_block_id = b.id
                 } else {
                   currentBlock = findBlock(nextBlockId);
                 }
                break;
              }
              // NOTE: case "ia_pergunta" foi unificado com "pergunta" acima (linha ~3825).
              // O bloco agora SEMPRE espera resposta do lead antes de classificar com IA.

              case "condition": {
                const normalize = (s: any) =>
                  String(s ?? "").toLowerCase().normalize("NFD").replace(
                    /[\u0300-\u036f]/g,
                    "",
                  ).trim();

                const evalRule = (rule: any) => {
                  if (!rule || !rule.variable || !rule.operator) return false;

                  // `gateway.<campo>` (ex.: gateway.value, valor pago) vive em __gateway, não em chave plana.
                  const lhsRaw = String(rule.variable).startsWith("gateway.")
                    ? ((flowVariables as any).__gateway?.[String(rule.variable).slice(8)] ?? "")
                    : flowVariables[rule.variable] || "";
                  const lhs = normalize(lhsRaw);
                  const rhs = normalize(rule.value);

                  switch (rule.operator) {
                    case "equals":
                      return lhs === rhs;
                    case "not_equals":
                      return lhs !== rhs;
                    case "contains":
                      return lhs.includes(rhs);
                    case "greater_than":
                      return Number(lhs) > Number(rhs);
                    case "less_than":
                      return Number(lhs) < Number(rhs);
                    default:
                      return false;
                  }
                };
                
                let truthy = false;
                const conditions = b.data?.conditions;
                
                if (Array.isArray(conditions) && conditions.length > 0) {
                  const logic = b.data?.condition_logic || "all";
                  const results = conditions.map(evalRule);
                  truthy = logic === "any"
                    ? results.some(Boolean)
                    : results.every(Boolean);
                } else if (b.data?.condition) {
                  truthy = evalRule(b.data?.condition);
                }
                
                nextBlockId = (truthy
                  ? b.data?.true_next_block_id
                  : b.data?.false_next_block_id) || null;
                currentBlock = findBlock(nextBlockId);
                break;
              }

              case "ai_takeover":
              case "agent_switch": {
                handoffToAgent = b.data?.agent_id || null;
                releaseToOrchestrator = true;
                flowCompleted = true;
                nextBlockId = null;
                currentBlock = null;
                break;
              }
              case "handoff": {
                if (b.data?.handoff_message) {
                  chunksToSend.push({
                    type: "text",
                    payload: { text: replaceVars(b.data.handoff_message) },
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                  });
                }
                flowCompleted = true;
                nextBlockId = null;
                currentBlock = null;
                // Mark conversation as needing human
                await supabase.from("webchat_conversations").update({
                  status: "human_active",
                  flow_completed: true,
                  current_block_id: null,
                  flow_variables: flowVariables,
                }).eq("id", conversationId);
                break;
              }
              case "end": {
                if (b.data?.success_message) {
                  chunksToSend.push({
                    type: "text",
                    payload: { text: replaceVars(b.data.success_message) },
                    show_typing: b.data.show_typing,
                    typing_duration: b.data.typing_duration_ms,
                  });
                }
                flowCompleted = true;
                closeConversation = true;
                nextBlockId = null;
                currentBlock = null;
                break;
              }
              default: {
                // Unknown/unsupported block in WhatsApp engine — just advance
                console.warn("[uazapi-webhook] unknown_block_type_advancing:", {
                  id: b.id,
                  type: b.type,
                });
                nextBlockId = b.next_block_id || null;
                currentBlock = findBlock(nextBlockId);
              }
            }
            console.log("[uazapi-webhook] funnel_run_after_switch:", {
              after_switch_currentBlock: currentBlock?.id,
              after_switch_nextBlockId: nextBlockId,
            });
          }

          // If nextBlockId is null, it means we reached the end of the sequence.
          // We mark it as completed so it doesn't restart automatically.
          if (nextBlockId === null) {
            flowCompleted = true;
          }

          // 3) Persist flow state
          // [FINALIZAR_FUNIL_HARDENING] When flow completes, sanitize residual
          // WAIT state from flow_variables so nothing reactivates the funnel.
          if (flowCompleted && flowVariables && typeof flowVariables === "object") {
            try {
              delete (flowVariables as any).__waiting_input;
              delete (flowVariables as any).waiting_for_input;
              delete (flowVariables as any).waiting_question_sent_at;
              console.log("[uazapi-webhook] [FINALIZAR_FUNIL_CLEANUP] removed __waiting_input/waiting_for_input from flow_variables");
            } catch (_) { /* noop */ }
          }

          const updatePatch: any = {
            flow_variables: flowVariables,
            current_block_id: nextBlockId,
            flow_completed: flowCompleted,
            bot_locked_until: flowCompleted ? null : updatedBotLockedUntil,
            unread_count_agents: 0, // Auto-mark as read on response
          };
          if (flowCompleted) {
            updatePatch.flow_completed_at = new Date().toISOString();
          }
          if (handoffToAgent) updatePatch.current_agent_id = handoffToAgent;
          if (closeConversation) {
            updatePatch.status = "closed";
            updatePatch.closed_at = new Date().toISOString();
          }
          await supabase.from("webchat_conversations").update(updatePatch).eq(
            "id",
            conversationId,
          );

          // Registrar conclusão no histórico
          if (flowCompleted && (conv as any).current_flow_id && (conv as any).lead_id) {
            try {
              await supabase.from("lead_funnel_history")
                .update({ 
                  status: 'completed', 
                  completed_at: new Date().toISOString() 
                })
                .eq('lead_id', (conv as any).lead_id)
                .eq('funnel_id', (conv as any).current_flow_id)
                .eq('status', 'running');
              
              // Marcar no lead para acesso rápido
              await supabase.rpc('mark_funnel_completed_on_lead', {
                p_lead_id: (conv as any).lead_id,
                p_funnel_id: (conv as any).current_flow_id
              });

              console.log(`[uazapi-webhook] funnel_completed: lead_id=${(conv as any).lead_id} funnel_id=${(conv as any).current_flow_id}`);
            } catch (err) {
              console.warn("[uazapi-webhook] failed to update funnel history:", err);
            }
          }


          // 4) Send chunks via UazAPI — ilimitadas bolhas conforme solicitado
          /* removed anti-spam hard-cap */

          // 4) Send chunks via UazAPI — sequentially to respect order and delays
          let totalWaitTime = 0;
          const MAX_TOTAL_WAIT = 45000; // 45s safety limit for Edge Functions

          let lastChunkWasMedia = false;

          for (let i = 0; i < chunksToSend.length; i++) {
            const chunk = chunksToSend[i];
            const stepId = `step_${i}_${chunk.source_block_id || "inline"}`;
            console.log(`[uazapi-webhook] [STEP_START] ${stepId}`);

            try {
              const isAudio = chunk.type === "audio" ||
                (chunk.payload &&
                  (chunk.payload.ptt || chunk.payload.type === "ptt"));
              const isMedia = chunk.type === "media" || chunk.type === "audio" || (chunk.payload && (chunk.payload.url || chunk.payload.media));
              const presenceType = isAudio ? "recording" : "composing";

              // IDEMPOTENCY CHECK (structural — convId + blockId + url)
              if (chunk.source_block_id) {
                const stepHash = normalizeResponseHash(`${conversationId}_${chunk.source_block_id}_${chunk.payload?.url || ""}`);
                const isDup = await isDuplicateResponse(supabase, conversationId, stepHash, 60000); // 1 min window
                if (isDup) {
                  console.log(`[uazapi-webhook] [IDEMPOTENCY] block ${chunk.source_block_id} already sent recently, skipping.`);
                  continue;
                }
                await recordSentResponse(supabase, conversationId, stepHash);
              }

              // [COMPROVANTE_DUPLICATE_BLOCKED] Conservative content-hash dedup
              // for outbound text/caption: blocks identical content sent to the
              // same conversation within 120s, regardless of (possibly dynamic)
              // source_block_id. Targets the receipt/objection block duplication
              // where the AI generates fresh synthetic block_ids per chunk and
              // the structural dedup above cannot match.
              // Media (URL-based) keeps the structural dedup only — does not
              // interfere with legitimate document/image deliveries.
              try {
                const _outboundText = typeof chunk.payload === "string"
                  ? chunk.payload
                  : (chunk.payload?.text || chunk.payload?.caption || "");
                const _normalizedContent = normalizeResponseHash(_outboundText);
                if (_normalizedContent && _normalizedContent.length >= 6) {
                  // Tag the hash so it does not collide with structural step hashes.
                  const _contentHash = `content::${_normalizedContent}`;
                  // Janela default: 2 min. Apenas para textos fixos de
                  // objeção do bloco Comprovante usamos 5 min, ignorando
                  // o source_block_id (objection chains geram block_ids
                  // sintéticos diferentes para o mesmo texto).
                  const _isReceiptObjection =
                    /n[aã]o consegui identificar o comprovante|n[aã]o (?:é|eh) um comprovante|esse arquivo n[aã]o (?:é|eh) um comprovante/i
                      .test(_outboundText || "");
                  const _dedupWindowMs = _isReceiptObjection ? 300_000 : 120_000;
                  const _isContentDup = await isDuplicateResponse(
                    supabase,
                    conversationId,
                    _contentHash,
                    _dedupWindowMs,
                  );
                  if (_isContentDup) {
                    console.log(
                      `[uazapi-webhook] [COMPROVANTE_DUPLICATE_BLOCKED] conversation=${conversationId} block=${chunk.source_block_id || "inline"} reason=content_hash_match preview="${_outboundText.slice(0, 80).replace(/\n/g, " ")}"`,
                    );
                    continue;
                  }
                  await recordSentResponse(supabase, conversationId, _contentHash);
                }
              } catch (_dedupErr) {
                console.warn("[uazapi-webhook] content_dedup_failed:", (_dedupErr as any)?.message);
              }

              // MEDIA REFRESH & VALIDATION (PROACTIVE)
              if (isMedia && chunk.payload?.url) {
                console.log(`[uazapi-webhook] [MEDIA_UPLOAD] refreshing and validating media for block ${chunk.source_block_id || "inline"}`);
                
                // 1. Refresh URL (Signed URL if Supabase Storage)
                const originalUrl = chunk.payload.url;
                const freshUrl = await refreshStorageUrl(supabase, originalUrl);
                chunk.payload.url = freshUrl;
                
                // 2. Validate URL (HEAD check ONLY for Supabase Storage)
                const isSupabase = freshUrl.includes(".supabase.co");
                if (isSupabase) {
                  const validation = await validateUrl(freshUrl);
                  console.log(`[uazapi-webhook] [MEDIA_VALIDATION] isSupabase=${isSupabase} status=${validation.status} size=${validation.size || "unknown"}`);
                  
                  if (!validation.ok) {
                    console.error(`[uazapi-webhook] [MEDIA_VALIDATION_FAILED] Supabase URL returns ${validation.status}: ${freshUrl}`);
                  }
                } else {
                  console.log(`[uazapi-webhook] [MEDIA_VALIDATION_SKIP] skipping HEAD check for external URL`);
                }
              }

              // 1. Initial Delay & Presence Simulation
              // Presence must happen WITHIN the delay.
              const mandatoryGap = i > 0
                ? (lastChunkWasMedia ? 3000 : 1200)
                : 0;
              
              const total_delay = chunk.delay > 0 
                ? chunk.delay 
                : mandatoryGap;
              
              const show_presence = chunk.show_typing !== false &&
                (chunk.type === "text" || chunk.type === "audio" || chunk.type === "audio_ptt");
              
              const typing_duration = show_presence ? (chunk.typing_duration || 0) : 0;
              const remaining_wait = Math.max(0, total_delay - typing_duration);

              console.log(`[uazapi-webhook] timing_flow: block_id=${chunk.source_block_id || "inline"} total_wait=${total_delay}ms presence=${typing_duration}ms remaining=${remaining_wait}ms`);

              if (show_presence && typing_duration > 0 && totalWaitTime < MAX_TOTAL_WAIT) {
                const typingWait = Math.min(typing_duration, MAX_TOTAL_WAIT - totalWaitTime);
                const presence_payload = {
                  state: presenceType,
                  presence: presenceType,
                  delay: typingWait,
                  duration_ms: typingWait,
                  skip_warmup: true,
                };
                
                console.log(`[uazapi-webhook] presence_start: block_id=${chunk.source_block_id || "inline"} type=${presenceType} duration=${typingWait}ms`);
                
                await fetch(`${supabaseUrl}/functions/v1/uazapi-send`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${serviceKey}`,
                    apikey: serviceKey,
                  },
                  body: JSON.stringify({
                    organization_id: instance.organization_id,
                    instance_id: instance.id,
                    type: "presence",
                    to: remoteJid,
                    payload: presence_payload,
                  }),
                }).catch((e) => console.warn("[uazapi-webhook] presence call failed:", e));

                const startWait = Date.now();
                await new Promise((r) => setTimeout(r, typingWait));
                totalWaitTime += typingWait;
                console.log(`[uazapi-webhook] presence_end: block_id=${chunk.source_block_id || "inline"} real_elapsed=${Date.now() - startWait}ms`);
              }

              if (remaining_wait > 0 && totalWaitTime < MAX_TOTAL_WAIT) {
                const wait = Math.min(remaining_wait, MAX_TOTAL_WAIT - totalWaitTime);
                console.log(`[uazapi-webhook] remaining_wait_start: block_id=${chunk.source_block_id || "inline"} duration=${wait}ms`);
                await new Promise((r) => setTimeout(r, wait));
                totalWaitTime += wait;
              }

              const sendPayload: any = {
                organization_id: instance.organization_id,
                instance_id: instance.id,
                type: chunk.type,
                to: sendTo,
                payload: {
                  ...chunk.payload,
                  quotedMsgId: chunk.reply_to_message
                    ? norm.messageId
                    : undefined,
                  delay: 0,
                  presence: undefined,
                  skip_warmup: true,
                },
              };

              // 2. RETRY LOOP FOR SENDING
              let sendSuccess = false;
              let retryCount = 0;
              const maxRetries = 3;
              let lastSendError = "";

              while (!sendSuccess && retryCount < maxRetries) {
                if (retryCount > 0) {
                  console.log(`[uazapi-webhook] [RETRY] attempt=${retryCount + 1} block_id=${chunk.source_block_id || "inline"}`);
                  // Exponential backoff
                  await new Promise(r => setTimeout(r, 1000 * retryCount));
                }

                console.log(`[uazapi-webhook] [MEDIA_SEND] sending chunk ${i} (attempt ${retryCount + 1}) to ${phone}`);
                
                try {
                  const sendRes = await fetch(
                    `${supabaseUrl}/functions/v1/uazapi-send`,
                    {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${serviceKey}`,
                        apikey: serviceKey,
                      },
                      body: JSON.stringify(sendPayload),
                    },
                  );

                  if (sendRes.ok) {
                    sendSuccess = true;
                    const resJson = await sendRes.json().catch(() => ({}));
                    console.log(`[uazapi-webhook] [MEDIA_DELIVERED] success=true block_id=${chunk.source_block_id || "inline"} msg_id=${resJson.body?.id || resJson.body?.key?.id || "unknown"}`);
                  } else {
                    lastSendError = await sendRes.text();
                    const status = sendRes.status;
                    const isRetryable = status === 429 || status >= 500;
                    
                    console.error(`[uazapi-webhook] [SEND_FAILED] attempt=${retryCount + 1} status=${status} retryable=${isRetryable} error=`, lastSendError);
                    
                    if (isRetryable) {
                      retryCount++;
                    } else {
                      console.warn(`[uazapi-webhook] [SEND_ABORT] non-retryable error (${status}), skipping retries.`);
                      break; 
                    }
                  }
                } catch (sendErr: any) {
                  lastSendError = sendErr.message;
                  console.error(`[uazapi-webhook] [SEND_EXCEPTION] attempt=${retryCount + 1} error=`, sendErr.message);
                  retryCount++;
                }
              }

              if (!sendSuccess) {
                console.error(`[uazapi-webhook] [STEP_FAILED] All attempts failed for block ${chunk.source_block_id || "inline"}. Error: ${lastSendError}`);
                
                // Watchdog - purchase_send_failed
                if (chunk.source_block_id) {
                  const sourceBlock = findBlock(chunk.source_block_id);
                  if (sourceBlock?.type === "pixel") {
                    await supabase.from("purchase_audit").update({
                      purchase_status: "failed",
                      error_details: { error: lastSendError, attempts: retryCount }
                    }).eq("conversation_id", conversationId).eq("pixel_block_id", chunk.source_block_id);
                  }
                }
              }

              lastChunkWasMedia = isMedia;
              console.log(`[uazapi-webhook] [STEP_FINISH] ${stepId}`);

              // Persist message to DB so it shows up in the inbox
              // copy_button: o histórico do CRM mostra só um marcador; o valor a
              // copiar (chave) NÃO é gravado no texto exibido.
              const text = chunk.type === "copy_button"
                ? "[Botão Copiar]"
                : chunk.type === "quick_buttons"
                ? `${chunk.payload?.text || ""}\n` + (chunk.payload?.options || []).map((o: any) => `[${o.label}]`).join(" ")
                : typeof chunk.payload === "string"
                ? chunk.payload
                : (chunk.payload?.text || chunk.payload?.caption || "");
              if (text || chunk.type !== "text") {
                const logTag = chunk.type === "audio" ? "audio_send_after_presence" : "message_send_after_presence";
                console.log(`[uazapi-webhook] ${logTag}: block_id=${chunk.source_block_id || "inline"} type=${chunk.type} conversation_id=${conversationId} total_wait_ms=${chunk.delay} configured_presence_ms=${chunk.typing_duration} send_timestamp=${new Date().toISOString()}`);
                
                await supabase.from("webchat_messages").insert({
                  conversation_id: conversationId,
                  direction: "outbound",
                  sender_type: "bot",
                  content: text,
                  message_type: chunk.type === "media"
                    ? (chunk.payload?.type || "file")
                    : chunk.type,
                  // Antes gravava sempre "sent" (default da coluna), mesmo
                  // quando as 3 tentativas de envio à UazAPI falhavam — o
                  // inbox mostrava a mensagem como entregue sem checar
                  // sendSuccess. Agora reflete o resultado real do envio.
                  status: sendSuccess ? "sent" : "failed",
                  metadata: {
                    funnel_id: funnel.id,
                    block_id: nextBlockId,
                    chunk_index: i,
                    ...(chunk.payload?.url
                      ? { media_url: chunk.payload.url }
                      : {}),
                    ...(sendSuccess ? {} : { send_error: lastSendError }),
                  },
                });
              }
            } catch (sendErr: any) {
              console.error(
                "[uazapi-webhook] funnel_send: exception",
                sendErr?.message || String(sendErr),
              );
            }
          }

          // REFRESH question_sent_at after all messages are sent, so we only count responses AFTER the question is actually out
          if (
            flowVariables["__waiting_input"] &&
            flowVariables["__waiting_input"].answered === false && !isResume
          ) {
            const _nowMs = Date.now();
            const now = new Date(_nowMs).toISOString();
            // O prazo (timeout_at / bot_locked_until) foi calculado na ENTRADA do bloco, ANTES do envio das
            // mensagens deste mesmo passo; uma espera podia vencer antes do tempo configurado depois da
            // pergunta enviada (ex.: 2 min configurados venciam 26-51 s após o envio). Re-ancora no instante
            // em que o envio foi ACEITO pela UazAPI (resposta HTTP do uazapi-send; não é entrega confirmada
            // no WhatsApp): novo prazo = agora + A DURAÇÃO CONFIGURADA NO BLOCO (qualquer unidade/valor).
            // Não se aplica a: timeout desativado, espera indefinida, esperas que não foram criadas nesta
            // execução. O limite MAX_SEND_SHIFT_MS NÃO limita a duração da espera: limita só quanto tempo
            // pode ter passado entre a entrada no bloco e o fim do envio (acima disso algo anormal ocorreu
            // e o prazo gravado é mantido).
            const MAX_SEND_SHIFT_MS = 30 * 60_000;
            const _wi = flowVariables["__waiting_input"];
            let _reanchoredLock: string | null = null;
            if (waitCreatedHere && _wi.block_id === waitCreatedHere.blockId && _wi.timeout_at) {
              const _shift = _nowMs - waitCreatedHere.entryMs;
              if (_shift > 0 && _shift <= MAX_SEND_SHIFT_MS) {
                _reanchoredLock = new Date(_nowMs + waitCreatedHere.timeoutMs).toISOString();
                _wi.timeout_at = _reanchoredLock;
                console.log("[uazapi-webhook] question_deadline_reanchored:", { shift_ms: _shift, timeout_ms: waitCreatedHere.timeoutMs, timeout_at: _reanchoredLock });
              }
            }
            flowVariables["__waiting_input"].question_sent_at = now;
            flowVariables["waiting_question_sent_at"] = now;
            console.log(
              "[uazapi-webhook] question_block_sent_at_refreshed:",
              now,
            );

            // Persist the refreshed question_sent_at immediately so concurrent webhooks see it.
            // Só grava se a conversa AINDA está neste bloco (uma resposta do lead durante o envio pode
            // já ter avançado o funil; não sobrescrever esse avanço).
            try {
              let _upd = supabase.from("webchat_conversations").update({
                flow_variables: flowVariables,
                ...(_reanchoredLock ? { bot_locked_until: _reanchoredLock } : {}),
              }).eq("id", conversationId);
              if (nextBlockId) _upd = _upd.eq("current_block_id", nextBlockId);
              await _upd;
              console.log(
                "[uazapi-webhook] question_block_sent_at_persisted_successfully",
              );
            } catch (persistErr) {
              console.error(
                "[uazapi-webhook] question_block_sent_at_persist_failed:",
                persistErr,
              );
            }
          }

          console.log(
            "[uazapi-webhook] funnel_run: done",
            JSON.stringify({
              chunks: chunksToSend.length,
              next_block_id: nextBlockId,
              flow_completed: flowCompleted,
              handoff_to_agent: handoffToAgent,
              closed: closeConversation,
            }),
          );

          if (receiptRecognizedThisLoop && !pixelEnteredThisLoop) {
            console.error(`[WATCHDOG] [receipt_flow_stuck] conversation: ${conversationId}, receipt recognized but pixel block not entered in same loop.`);
            try {
              await supabase.from("agent_action_logs").insert({
                organization_id: (conv as any).organization_id,
                conversation_id: conversationId,
                lead_id: (conv as any).lead_id,
                action_type: "receipt_flow_stuck",
                action_data: {
                  current_block_id: (conv as any).current_block_id,
                  next_block_id: nextBlockId,
                  debug_version: "WATCHDOG_V1"
                },
                success: false,
                error_message: "Receipt recognized but flow did not reach Pixel block"
              });
            } catch (watchErr) {
              console.error("[WATCHDOG] failed to log stuck flow:", watchErr);
            }
          }

          // 5) Release lock
          if (lockAcquired) {
            await releaseConversationLock(supabase, conversationId);
          }

          // If we are NOT releasing to the orchestrator/agent, stop here
          if (!releaseToOrchestrator) {
            return new Response(JSON.stringify({ ok: true, funnel: true }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          // Otherwise fall through to the normal bot pipeline below so the
          // newly assigned agent can respond on the same incoming message.
        }

        if (conv && conv.status === "bot_active") {
          const productId = (conv as any).webchat_widgets?.product_id;

          // PRIORITY: if THIS instance has a dedicated agent, lock to it and
          // bypass the orchestrator entirely. A WhatsApp number dedicated to a
          // product/agent must NEVER be answered by another product's agent.
          const { data: instanceLockAgent } = await supabase
            .from("product_agents")
            .select("id, product_id")
            .eq("evolution_instance_id", instance.id)
            .eq("is_active", true)
            .order("is_default", { ascending: false })
            .limit(1)
            .maybeSingle();

          let agentId: string | null = null;
          let resolvedProductId: string | null = productId || null;
          let orchOwnsConversation = false;

          if (instanceLockAgent?.id) {
            agentId = instanceLockAgent.id;
            if (instanceLockAgent.product_id) {
              resolvedProductId = instanceLockAgent.product_id;
            }
            // Se a conversa já está com OUTRO agente ATIVO da mesma org (típico
            // após handoff Maria→Sonia), respeite — NÃO force voltar pro instance lock.
            // Só sobrescreve se current_agent_id for null/inválido.
            const currentAgentId = (conv as any).current_agent_id || null;
            if (currentAgentId && currentAgentId !== agentId) {
              const { data: currentAgentRow } = await supabase
                .from("product_agents")
                .select("id, organization_id, is_active")
                .eq("id", currentAgentId)
                .maybeSingle();
              if (
                currentAgentRow?.is_active &&
                currentAgentRow.organization_id === instance.organization_id
              ) {
                agentId = currentAgentRow.id;
                console.log(
                  "[uazapi-webhook] bot_call: respecting current_agent_id (post-handoff):",
                  agentId,
                );
              } else {
                await supabase
                  .from("webchat_conversations")
                  .update({
                    current_agent_id: agentId,
                    orchestrator_state: "em_atendimento",
                  })
                  .eq("id", conversationId);
                console.log(
                  "[uazapi-webhook] bot_call: re-locking conv to instance agent (current invalid):",
                  agentId,
                );
              }
            }
          } else {
            // No instance lock → consider orchestrator
            const { data: orchCfgBot } = await supabase
              .from("organization_orchestrator_config")
              .select("is_enabled, orchestrator_agent_id")
              .eq("organization_id", instance.organization_id)
              .maybeSingle();
            const orchActiveBot =
              !!(orchCfgBot?.is_enabled && orchCfgBot?.orchestrator_agent_id);
            const convOrchState = (conv as any).orchestrator_state || null;
            orchOwnsConversation = orchActiveBot &&
              (convOrchState === null || convOrchState === "triagem" ||
                convOrchState === "aguardando_menu");

            if (!orchOwnsConversation) {
              agentId = (conv as any).current_agent_id || null;
              if (!agentId && resolvedProductId) {
                const { data: defAgent } = await supabase
                  .from("product_agents")
                  .select("id")
                  .eq("product_id", resolvedProductId)
                  .eq("is_default", true)
                  .eq("is_active", true)
                  .maybeSingle();
                agentId = defAgent?.id || null;
              }
              if (!agentId && resolvedProductId) {
                const { data: anyAgent } = await supabase
                  .from("product_agents")
                  .select("id")
                  .eq("product_id", resolvedProductId)
                  .eq("is_active", true)
                  .order("created_at", { ascending: true })
                  .limit(1)
                  .maybeSingle();
                agentId = anyAgent?.id || null;
              }
            } else {
              console.log(
                "[uazapi-webhook] bot_call: orchestrator owns conversation → no agent_id",
              );
            }
          }

          // Derive product_id from agent when only agent_id is known
          if (agentId && !resolvedProductId) {
            const { data: agentRow } = await supabase
              .from("product_agents")
              .select("product_id")
              .eq("id", agentId)
              .maybeSingle();
            if (agentRow?.product_id) {
              resolvedProductId = agentRow.product_id;
              console.log(
                "[uazapi-webhook] bot_call: derived product_id from agent:",
                resolvedProductId,
              );
            }
          }

          // Persist resolved product_id on the conversation so future messages skip resolution
          if (resolvedProductId && !(conv as any).product_id) {
            await supabase
              .from("webchat_conversations")
              .update({ product_id: resolvedProductId })
              .eq("id", conversationId);
          }

          let productIdForBot = resolvedProductId;

          // FINAL FALLBACK: if we still have no product/agent and orchestrator is not active,
          // grab any active agent of the org with a product_id so we never go silent.
          if (!productIdForBot && !orchOwnsConversation && !agentId) {
            const { data: orgFallbackAgent } = await supabase
              .from("product_agents")
              .select("id, product_id")
              .eq("organization_id", instance.organization_id)
              .eq("is_active", true)
              .not("product_id", "is", null)
              .order("is_default", { ascending: false })
              .order("created_at", { ascending: true })
              .limit(1)
              .maybeSingle();
            if (orgFallbackAgent?.id) {
              agentId = orgFallbackAgent.id;
              productIdForBot = orgFallbackAgent.product_id;
              await supabase
                .from("webchat_conversations")
                .update({ current_agent_id: agentId })
                .eq("id", conversationId);
              console.log(
                "[uazapi-webhook] bot_call: org-wide fallback agent applied:",
                agentId,
                "product:",
                productIdForBot,
              );
            }
          }

          if (!productIdForBot && !orchOwnsConversation) {
            console.log(
              "[uazapi-webhook] bot_call: skip (no product_id and no orchestrator)",
            );
          } else {
            const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
            const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

            // ============================================================
            // LOCK POR CONVERSA — impede 2 jobs paralelos para o mesmo lead
            // ============================================================
            let singleProc = true;
            let dedupEnabled = true;
            let dedupWindowMs = 120_000;
            try {
              const { data: orgCfg } = await supabase
                .from("organizations")
                .select(
                  "ai_single_processing_per_conversation, ai_dedup_enabled, ai_dedup_window_ms",
                )
                .eq("id", instance.organization_id)
                .maybeSingle();
              if (orgCfg) {
                if (orgCfg.ai_single_processing_per_conversation === false) {
                  singleProc = false;
                }
                if (orgCfg.ai_dedup_enabled === false) dedupEnabled = false;
                if (orgCfg.ai_dedup_window_ms != null) {
                  dedupWindowMs = Math.max(
                    0,
                    Math.min(600_000, Number(orgCfg.ai_dedup_window_ms)),
                  );
                }
              }
            } catch (_) { /* keep defaults */ }

            let lockAcquired = false;
            if (singleProc) {
              lockAcquired = await acquireConversationLock(
                supabase,
                conversationId,
                30_000,
              );
              if (!lockAcquired) {
                console.log(
                  "[uazapi-webhook] bot_call: skip (conversation locked by another job)",
                );
                return new Response(
                  JSON.stringify({ ok: true, skipped: "conversation_locked" }),
                  {
                    headers: {
                      ...corsHeaders,
                      "Content-Type": "application/json",
                    },
                  },
                );
              }
            }

            // Disponibiliza p/ o restante deste bloco (resp dedup + release)
            (globalThis as any).__convDedup = {
              enabled: dedupEnabled,
              windowMs: dedupWindowMs,
            };

            console.log(
              "[uazapi-webhook] bot_call: invoking",
              JSON.stringify({
                conversation_id: conversationId,
                product_id: productIdForBot,
                agent_id: agentId,
                instance_locked: !!instanceLockAgent?.id,
                lock_acquired: lockAcquired,
              }),
            );

            // ============================================================
            // Agrega TODAS as mensagens do visitor desde a última resposta
            // do bot/agente. Garante que múltiplas mensagens consecutivas
            // virem 1 contexto único para o agente raciocinar.
            // ============================================================
            let aggregatedMessage = processedContent || norm.content;
            try {
              const { data: lastBotMsg } = await supabase
                .from("webchat_messages")
                .select("created_at")
                .eq("conversation_id", conversationId)
                .in("sender_type", ["bot", "agent"])
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();

              let pendingQ = supabase
                .from("webchat_messages")
                .select("content, created_at")
                .eq("conversation_id", conversationId)
                .eq("sender_type", "visitor")
                .order("created_at", { ascending: true });
              if (lastBotMsg?.created_at) {
                pendingQ = pendingQ.gt("created_at", lastBotMsg.created_at);
              }
              const { data: pendingMsgs } = await pendingQ;

              if (pendingMsgs && pendingMsgs.length > 1) {
                aggregatedMessage = pendingMsgs
                  .map((m: any) => String(m.content || "").trim())
                  .filter((s: string) => s.length > 0)
                  .join("\n");
                console.log(
                  "[uazapi-webhook] aggregated",
                  pendingMsgs.length,
                  "visitor msgs into one",
                );
              }
            } catch (aggErr: any) {
              console.warn(
                "[uazapi-webhook] aggregation failed (non-fatal):",
                aggErr?.message,
              );
            }

            const botRes = await fetch(
              `${supabaseUrl}/functions/v1/webchat-bot`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${serviceKey}`,
                  apikey: serviceKey,
                },
                body: JSON.stringify({
                  conversation_id: conversationId,
                  // Send aggregated content so the agent sees the full thought
                  // (e.g. "Boa noite\nTudo bem?\nQuero ver imóveis") at once.
                  message: aggregatedMessage,
                  product_id: productIdForBot,
                  visitor_name: (conv as any).visitor_name || senderName,
                  agent_id: agentId,
                  lead_id: (conv as any).lead_id || null,
                  channel: "whatsapp",
                }),
              },
            );

            const botText = await botRes.text();
            let botData: any = null;
            try {
              botData = botText ? JSON.parse(botText) : null;
            } catch {
              botData = botText;
            }

            if (!botRes.ok) {
              console.error(
                "[uazapi-webhook] bot_call: error",
                JSON.stringify({
                  status: botRes.status,
                  body: typeof botData === "string"
                    ? botData.slice(0, 500)
                    : JSON.stringify(botData).slice(0, 500),
                }),
              );
            } else {
              // Collect responses: prefer chunks, fallback to single message content
              let chunks: string[] =
                Array.isArray(botData?.chunks) && botData.chunks.length > 0
                  ? botData.chunks.filter((c: any) =>
                    typeof c === "string" && c.trim().length > 0
                  )
                  : (botData?.message?.content
                    ? [String(botData.message.content)]
                    : []);

              // Humanization delays (computed by webchat-bot via humanizer)
              const firstDelayMs: number = Number(botData?.delays?.firstMs) ||
                0;
              let betweenDelaysMs: number[] =
                Array.isArray(botData?.delays?.betweenMs)
                  ? botData.delays.betweenMs.map((n: any) => Number(n) || 0)
                  : [];
              let typingMsPerBubble: number[] = Array.isArray(botData?.typingMs)
                ? botData.typingMs.map((n: any) => Number(n) || 0)
                : [];
              const sharedMetadata = botData?.metadata || null;

              // ============================================================
              // CAP de bolhas (defesa em profundidade) — apenas teto absoluto
              // de 4 bolhas para WhatsApp. Não colapsa a decisão do agente.
              // ============================================================
              if (chunks.length > 0) {
                const HARD_TETO = 4;
                if (chunks.length > HARD_TETO) {
                  const head = chunks.slice(0, HARD_TETO - 1);
                  const tail = chunks.slice(HARD_TETO - 1).join("\n\n").trim();
                  chunks = [...head, tail];
                  betweenDelaysMs = betweenDelaysMs.slice(0, HARD_TETO - 1);
                  while (betweenDelaysMs.length < HARD_TETO - 1) {
                    betweenDelaysMs.push(1200);
                  }
                  if (typingMsPerBubble.length > HARD_TETO) {
                    const headT = typingMsPerBubble.slice(0, HARD_TETO - 1);
                    const tailT = typingMsPerBubble.slice(HARD_TETO - 1).reduce(
                      (a, b) => a + b,
                      0,
                    );
                    typingMsPerBubble = [...headT, tailT];
                  }
                  console.log(
                    "[uazapi-webhook] whatsapp hard-cap: chunks reduced to",
                    chunks.length,
                  );
                }
                // Clamp delays entre 800ms e 4000ms
                betweenDelaysMs = betweenDelaysMs.map((n) =>
                  Math.min(4000, Math.max(800, Number(n) || 1200))
                );
              }

              console.log(
                "[uazapi-webhook] bot_call: ok",
                JSON.stringify({
                  chunks_count: chunks.length,
                  first_delay_ms: firstDelayMs,
                  between_delays_ms: betweenDelaysMs,
                }),
              );

              // Initial human-like delay before the first bubble.
              // HARD CAP: 15s — antes era 120s e estava fazendo IA demorar 1-2 min.
              if (firstDelayMs > 0) {
                await new Promise((r) =>
                  setTimeout(r, Math.min(firstDelayMs, 15_000))
                );
              }

              // Toggle "Simular digitando..." do agente liga/desliga a Presence Engine real.
              const agentTypingIndicator = botData?.typingIndicator !== false;

              const sendEvo = async (payloadBody: any) => {
                return await fetch(`${supabaseUrl}/functions/v1/uazapi-send`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${serviceKey}`,
                    apikey: serviceKey,
                  },
                  body: JSON.stringify(payloadBody),
                });
              };

              const dedupCfg = (globalThis as any).__convDedup ||
                { enabled: true, windowMs: 120_000 };

              for (let i = 0; i < chunks.length; i++) {
                const text = chunks[i];

                // 0) DEDUP DE RESPOSTA — não envia se uma resposta igual saiu há pouco
                if (dedupCfg.enabled) {
                  const dup = await isDuplicateResponse(
                    supabase,
                    conversationId,
                    text,
                    dedupCfg.windowMs,
                  );
                  if (dup) {
                    console.log(
                      "[uazapi-webhook] bot_send: skip duplicate_response",
                      text.slice(0, 60),
                    );
                    continue;
                  }
                }

                const isTimeoutResume = (payload as any).__is_resume && (conv as any).flow_variables?.__waiting_input?.is_timeout === true;
                if (isTimeoutResume) {
                  console.log("[uazapi-webhook] bot_send: skipping message delivery due to timeout resume (silent)");
                  continue;
                }

                // 1) "digitando..." REAL no WhatsApp via Presence Engine

                //    (POST /message/presence — UazAPI, com heartbeat a cada 7s)
                const typingMs = Math.max(
                  600,
                  Math.min(
                    typingMsPerBubble[i] || (1500 + text.length * 25),
                    8000,
                  ),
                );
                const presenceEnabled = presenceEnabledOrg &&
                  agentTypingIndicator;
                // `as any`: incompatibilidade de tipos pré-existente entre duas
                // instanciações de SupabaseClient resolvidas separadamente via
                // esm.sh (index.ts e _shared/presence.ts) — não é uma mudança
                // de comportamento, só evita um erro de tipo latente que
                // qualquer edição neste arquivo pode expor (comprovado por
                // bisecção: reproduz mesmo adicionando uma função sem relação
                // nenhuma com este trecho).
                const typingHandle = await startTyping(supabase as any, {
                  organization_id: instance.organization_id,
                  instance_id: instance.id,
                  phone,
                  isAudio: false,
                  enabled: presenceEnabled,
                });
                await new Promise((r) => setTimeout(r, typingMs));

                // 2) Envia o balão
                let externalId: string | null = null;
                try {
                  const sendRes = await sendEvo({
                    organization_id: instance.organization_id,
                    instance_id: instance.id,
                    type: "text",
                    to: sendTo,
                    payload: { text },
                  });
                  const sendBody = await sendRes.text();
                  console.log(
                    "[uazapi-webhook] bot_send chunk",
                    i + 1,
                    "/",
                    chunks.length,
                    "status:",
                    sendRes.status,
                    "body:",
                    sendBody.slice(0, 200),
                  );
                  if (sendRes.ok) {
                    await recordSentResponse(supabase, conversationId, text);
                  }
                  try {
                    const parsed = JSON.parse(sendBody);
                    externalId = parsed?.body?.key?.id ||
                      parsed?.body?.messageId ||
                      parsed?.body?.id ||
                      null;
                  } catch { /* ignore */ }
                } catch (sendErr: any) {
                  console.error(
                    "[uazapi-webhook] bot_send: exception",
                    sendErr?.message || String(sendErr),
                  );
                }

                // 2.5) Encerra "digitando..." (paused) — heartbeat para
                try {
                  await typingHandle.stop();
                } catch { /* noop */ }

                // 3) Persiste 1 linha por chunk no Inbox (espelho fiel do WhatsApp)
                try {
                  const chunkMetadata: Record<string, any> = {
                    chunk_index: i,
                    chunk_total: chunks.length,
                  };
                  if (externalId) chunkMetadata.external_id = externalId;
                  if (sharedMetadata && i === chunks.length - 1) {
                    Object.assign(chunkMetadata, sharedMetadata);
                  }
                  await supabase.from("webchat_messages").insert({
                    conversation_id: conversationId,
                    direction: "outbound",
                    sender_type: "bot",
                    content: text,
                    message_type: "text",
                    metadata: chunkMetadata,
                  });
                } catch (persistErr: any) {
                  console.warn(
                    "[uazapi-webhook] persist chunk: failed (non-fatal)",
                    persistErr?.message,
                  );
                }

                // 4) Pausa humana entre balões — HARD CAP 6s (antes 60s).
                if (i < chunks.length - 1) {
                  const between = betweenDelaysMs[i] ?? 1200;
                  await new Promise((r) =>
                    setTimeout(r, Math.min(between, 6_000))
                  );
                }
              }

              // Atualiza last_message_at depois de todos os chunks
              if (chunks.length > 0) {
                try {
                  await supabase
                    .from("webchat_conversations")
                    .update({
                      last_message_at: new Date().toISOString(),
                      unread_count_agents: 0, // Auto-mark as read on response
                    })
                    .eq("id", conversationId);
                } catch { /* ignore */ }
              }
            }
          }
        } else {
          console.log(
            "[uazapi-webhook] bot_call: skip (status:",
            conv?.status || "unknown",
            ")",
          );
        }
      } catch (botErr: any) {
        // Never break the webhook because of bot errors — UazAPI would retry
        console.error(
          "[uazapi-webhook] bot_call: exception",
          botErr?.message || String(botErr),
        );
      } finally {
        // Sempre libera o lock por conversa (best-effort)
        try {
          await releaseConversationLock(supabase, conversationId);
        } catch (_) {
          /* noop */
        }
      }

      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- UNKNOWN ----
    console.log(
      "[uazapi-webhook] unhandled event:",
      (norm as any).event,
      "instance:",
      norm.instance,
      "payload_keys:",
      Object.keys(payload),
    );
    if (norm.instance) {
      console.log(
        "[uazapi-webhook] unknown event payload dump:",
        JSON.stringify(redactSecrets(payload)).slice(0, 1000),
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err: any) {
    // Sanitizado — bibliotecas de cliente podem incluir detalhes da
    // requisição original (headers, body) num objeto de erro.
    console.error("[uazapi-webhook] error:", redactSecrets(err));
    if (healthId) {
      await updateWebhookHealth(supabase, healthId, {
        error: err.message || String(err)
      });
    }
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

}

if (import.meta.main) Deno.serve(handleWebhookRequest);


/** Helper: Sincroniza variáveis capturadas no fluxo (name, phone, email, etc.) para o lead vinculado. */
async function syncFlowVarsToLead(
  supabase: any,
  conversationId: string,
  flowVariables: Record<string, any>,
  options?: { onlyKeys?: string[] },
): Promise<void> {
  try {
    const { data: conv } = await supabase
      .from("webchat_conversations")
      .select("lead_id, organization_id")
      .eq("id", conversationId)
      .maybeSingle();
    if (!conv?.lead_id) return;

    const KNOWN: Record<string, string> = {
      name: "name",
      nome: "name",
      full_name: "name",
      email: "email",
      "e-mail": "email",
      phone: "phone",
      telefone: "phone",
      whatsapp: "phone",
      celular: "phone",
      company: "company",
      empresa: "company",
      cpf: "cpf",
      cnpj: "cnpj",
    };

    const update: Record<string, any> = {};
    const customFields: Record<string, any> = {};
    let hasCustom = false;

    const entries = Object.entries(flowVariables).filter(([k, v]) => {
      if (k.startsWith("__")) return false;
      if (v == null || String(v).trim() === "") return false;
      if (options?.onlyKeys && !options.onlyKeys.includes(k)) return false;
      return true;
    });

    for (const [rawKey, rawValue] of entries) {
      const key = rawKey.toLowerCase();
      const value = typeof rawValue === "object"
        ? JSON.stringify(rawValue)
        : String(rawValue).trim();
      const mapped = KNOWN[key];
      if (mapped) {
        update[mapped] = value;
      } else {
        customFields[rawKey] = value;
        hasCustom = true;
      }
    }

    if (Object.keys(update).length === 0 && !hasCustom) return;

    if (hasCustom) {
      const { data: leadRow } = await supabase
        .from("leads")
        .select("custom_fields")
        .eq("id", conv.lead_id)
        .maybeSingle();
      update.custom_fields = {
        ...(leadRow?.custom_fields || {}),
        ...customFields,
      };
    }

    await supabase.from("leads").update(update).eq("id", conv.lead_id);
    console.log(
      "[uazapi-webhook] lead_synced:",
      conv.lead_id,
      Object.keys(update),
    );
  } catch (e) {
    console.warn("[uazapi-webhook] sync_lead_error:", e);
  }
}
