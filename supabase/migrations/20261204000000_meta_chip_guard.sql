-- Pausa automática de campanhas Meta quando o chip fica desconectado.
-- ADITIVA: só cria objetos novos. Não altera tabelas existentes, não cria cron e não habilita nenhuma organização
-- (sem linha em meta_guard_settings a funcionalidade não registra nada).

CREATE TABLE public.meta_guard_settings (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  activated_at timestamptz,                 -- quedas já existentes na ativação são passivo para revisão
  writes_enabled boolean NOT NULL DEFAULT false, -- chave de emergência, lida antes de cada escrita na Meta
  -- preenchido pelo banco na PRIMEIRA vez que a escrita é liberada: o que já estava caído antes disso é passivo
  real_activated_at timestamptz,
  last_heartbeat_at timestamptz             -- horário da última observação ACEITA; nunca retrocede
);

CREATE TABLE public.meta_guard_chip_codes (
  connection_id uuid PRIMARY KEY REFERENCES public.evolution_instances(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  ad_code text NOT NULL CHECK (ad_code ~ '^[0-9]{1,6}$'),
  status text NOT NULL DEFAULT 'suggested' CHECK (status IN ('confirmed', 'suggested', 'blocked')),
  confirmed_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX meta_guard_chip_codes_one_confirmed
  ON public.meta_guard_chip_codes (organization_id, ad_code) WHERE status = 'confirmed';

CREATE TABLE public.meta_guard_ad_accounts (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  ad_account_id text NOT NULL CHECK (ad_account_id ~ '^[0-9]{5,25}$'),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  token_secret_ref uuid,
  blocked_until timestamptz,                -- limite de requisições/token
  PRIMARY KEY (organization_id, ad_account_id)
);

CREATE TABLE public.meta_guard_campaign_links (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  campaign_id text NOT NULL,
  ad_account_id text NOT NULL,
  connection_id uuid NOT NULL REFERENCES public.evolution_instances(id) ON DELETE CASCADE,
  ad_code text NOT NULL,
  source text NOT NULL CHECK (source IN ('name', 'manual')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, campaign_id)
);

CREATE TABLE public.meta_guard_streaks (
  connection_id uuid PRIMARY KEY REFERENCES public.evolution_instances(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  down_id uuid,                             -- identifica a queda atual
  streak integer NOT NULL DEFAULT 0,
  confirmed_at timestamptz,
  stale boolean NOT NULL DEFAULT false,
  armed_at timestamptz,                     -- última vez visto CONNECTED
  outage_started_at timestamptz,
  last_disconnect_at timestamptz,
  last_result text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), -- INÍCIO da consulta que gerou o estado
  version integer NOT NULL DEFAULT 1        -- compare-and-set entre execuções do heartbeat
);

CREATE TABLE public.meta_guard_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  -- histórico: sem FK para conexão/episódio, para nunca impedir excluir uma conexão
  connection_id uuid NOT NULL,
  ad_code text,
  episode_id uuid NOT NULL,
  dry_run boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'enforcing', 'held', 'blocked', 'cancelled', 'recovered')),
  status_reason text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  approved_at timestamptz,
  approved_by text,
  version integer NOT NULL DEFAULT 0,
  -- posse do executor (relógio do banco). fence cresce a cada posse e barra o dono anterior
  lease_owner text,
  lease_until timestamptz,
  fence bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (episode_id, dry_run)                -- episode_id = down_id da contagem
);
CREATE INDEX meta_guard_intents_status ON public.meta_guard_intents (organization_id, status);

CREATE TABLE public.meta_guard_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id uuid NOT NULL REFERENCES public.meta_guard_intents(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  ad_code text NOT NULL,
  episode_id uuid NOT NULL,
  ad_account_id text NOT NULL,
  campaign_id text NOT NULL,
  adset_id text,
  object_type text NOT NULL CHECK (object_type IN ('campaign', 'adset')),
  object_id text NOT NULL,
  object_name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pause', 'repause')),
  status_before text NOT NULL,
  status_requested text NOT NULL DEFAULT 'PAUSED' CHECK (status_requested = 'PAUSED'),
  status_confirmed text,
  reason text NOT NULL DEFAULT 'CHIP_DISCONNECTED',
  result text NOT NULL CHECK (result IN
    ('planned', 'paused', 'already_paused', 'unconfirmed', 'retry', 'dry_run', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0,
  write_sent boolean NOT NULL DEFAULT false,
  error_code text,
  next_attempt_at timestamptz,
  adsets_listed boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL UNIQUE,
  association_source text NOT NULL CHECK (association_source IN ('name', 'manual')),
  run_id text NOT NULL,
  dry_run boolean NOT NULL,
  fence bigint NOT NULL DEFAULT 0,          -- posse sob a qual a linha foi gravada
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE INDEX meta_guard_actions_intent ON public.meta_guard_actions (intent_id);
-- no máximo uma ação em aberto por objeto da intenção
CREATE UNIQUE INDEX meta_guard_actions_one_open ON public.meta_guard_actions (intent_id, object_id)
  WHERE result IN ('planned', 'retry', 'unconfirmed');

CREATE TABLE public.meta_guard_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'unknown')),
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- RLS: navegador só lê o histórico da própria organização; escrita é exclusiva do service_role.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['settings','chip_codes','ad_accounts','campaign_links','streaks','intents','actions','notifications'] LOOP
    EXECUTE format('ALTER TABLE public.meta_guard_%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.meta_guard_%I FROM PUBLIC, anon, authenticated, service_role', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.meta_guard_%I TO service_role', t);
  END LOOP;
  -- a intenção só muda pelas funções abaixo (posse ou contagem travada): nenhum UPDATE direto
  REVOKE INSERT, UPDATE ON public.meta_guard_intents FROM service_role;
  FOREACH t IN ARRAY ARRAY['intents','actions'] LOOP
    EXECUTE format('GRANT SELECT ON public.meta_guard_%I TO authenticated', t);
    EXECUTE format($p$CREATE POLICY "Admins read own org meta guard" ON public.meta_guard_%I FOR SELECT TO authenticated
      USING (organization_id IN (SELECT organization_id FROM public.profiles WHERE id = auth.uid())
             AND (public.has_role(auth.uid(), 'admin'::public.app_role) OR public.is_super_admin(auth.uid())))$p$, t);
  END LOOP;
END $$;

-- Token da Meta: somente Vault. Nunca fica em tabela, log ou código.
CREATE FUNCTION public.set_meta_guard_token(p_organization_id uuid, p_ad_account_id text, p_token text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_ref uuid;
BEGIN
  IF p_token IS NULL OR length(p_token) < 20 THEN RAISE EXCEPTION 'meta_guard_token_invalid'; END IF;
  SELECT token_secret_ref INTO v_ref FROM public.meta_guard_ad_accounts
   WHERE organization_id = p_organization_id AND ad_account_id = p_ad_account_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'meta_guard_account_not_found'; END IF;
  IF v_ref IS NULL THEN
    v_ref := vault.create_secret(p_token, 'meta_guard_token:' || p_organization_id || ':' || p_ad_account_id, 'meta chip guard');
    UPDATE public.meta_guard_ad_accounts SET token_secret_ref = v_ref
     WHERE organization_id = p_organization_id AND ad_account_id = p_ad_account_id;
  ELSE
    PERFORM vault.update_secret(v_ref, p_token);
  END IF;
END $$;

CREATE FUNCTION public.get_meta_guard_token(p_organization_id uuid, p_ad_account_id text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.decrypted_secret FROM public.meta_guard_ad_accounts a
    JOIN vault.decrypted_secrets s ON s.id = a.token_secret_ref
   WHERE a.organization_id = p_organization_id AND a.ad_account_id = p_ad_account_id AND a.enabled
$$;

-- Gravação em lote da contagem, compare-and-set por linha. Só entra o que foi calculado sobre a versão atual E vem de
-- uma consulta iniciada depois da que gerou o estado. Devolve o que entrou: o resto deve ser relido e recalculado.
CREATE FUNCTION public.save_meta_guard_streaks(p_rows jsonb)
RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO public.meta_guard_streaks AS s
    SELECT * FROM jsonb_populate_recordset(NULL::public.meta_guard_streaks, p_rows) r
    ORDER BY r.connection_id                -- mesma ordem de trava em execuções concorrentes
  ON CONFLICT (connection_id) DO UPDATE SET
    down_id = excluded.down_id, streak = excluded.streak, confirmed_at = excluded.confirmed_at, stale = excluded.stale,
    armed_at = excluded.armed_at, outage_started_at = excluded.outage_started_at,
    last_disconnect_at = excluded.last_disconnect_at, last_result = excluded.last_result, updated_at = excluded.updated_at,
    version = excluded.version
  WHERE s.version = excluded.version - 1 AND s.updated_at < excluded.updated_at AND s.organization_id = excluded.organization_id
  RETURNING s.connection_id
$$;

CREATE FUNCTION public.touch_meta_guard_heartbeat(p_organization_id uuid, p_at timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  UPDATE public.meta_guard_settings SET last_heartbeat_at = GREATEST(COALESCE(last_heartbeat_at, p_at), p_at)
   WHERE organization_id = p_organization_id
$$;

-- Cria (ou reavalia, se estava sem vínculo seguro) a intenção de UMA queda, com a contagem travada: execução atrasada
-- não recria episódio encerrado nem duplica. Devolve NULL quando não há nada a fazer.
CREATE FUNCTION public.meta_guard_open_intent(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r public.meta_guard_intents; v public.meta_guard_intents;
BEGIN
  v := jsonb_populate_record(NULL::public.meta_guard_intents, p);
  PERFORM 1 FROM public.meta_guard_streaks s
    WHERE s.connection_id = v.connection_id AND s.organization_id = v.organization_id AND s.down_id = v.episode_id
      AND s.confirmed_at IS NOT NULL AND NOT s.stale
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO public.meta_guard_intents
    (organization_id, connection_id, ad_code, episode_id, dry_run, status, status_reason, next_attempt_at)
  VALUES (v.organization_id, v.connection_id, v.ad_code, v.episode_id, v.dry_run, v.status, v.status_reason, v.next_attempt_at)
  ON CONFLICT (episode_id, dry_run) DO UPDATE SET
    status = excluded.status, status_reason = excluded.status_reason, ad_code = excluded.ad_code,
    next_attempt_at = excluded.next_attempt_at, version = public.meta_guard_intents.version + 1, updated_at = now()
    WHERE public.meta_guard_intents.status = 'blocked' AND excluded.status <> 'blocked'
  RETURNING * INTO r;
  IF r.id IS NULL THEN RETURN NULL; END IF;
  RETURN to_jsonb(r);
END $$;

-- Posse da intenção. Não mexe em version: a reconexão gravada pelo heartbeat continua vencendo o executor.
CREATE FUNCTION public.meta_guard_claim_intent(p_intent_id uuid, p_owner text, p_ttl_ms integer, p_due timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r public.meta_guard_intents;
BEGIN
  UPDATE public.meta_guard_intents
     SET lease_owner = p_owner, lease_until = clock_timestamp() + make_interval(secs => p_ttl_ms / 1000.0), fence = fence + 1
   WHERE id = p_intent_id AND status IN ('pending', 'enforcing', 'recovered')
     AND (lease_until IS NULL OR lease_until <= clock_timestamp())
     AND next_attempt_at IS NOT NULL AND next_attempt_at <= p_due
  RETURNING * INTO r;
  IF r.id IS NULL THEN RETURN NULL; END IF;
  RETURN to_jsonb(r);
END $$;

CREATE FUNCTION public.meta_guard_renew_lease(p_intent_id uuid, p_owner text, p_fence bigint, p_ttl_ms integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.meta_guard_intents SET lease_until = clock_timestamp() + make_interval(secs => p_ttl_ms / 1000.0)
   WHERE id = p_intent_id AND lease_owner = p_owner AND fence = p_fence AND lease_until > clock_timestamp();
  RETURN FOUND;
END $$;

CREATE FUNCTION public.meta_guard_release_lease(p_intent_id uuid, p_owner text, p_fence bigint)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  UPDATE public.meta_guard_intents SET lease_owner = NULL, lease_until = NULL
   WHERE id = p_intent_id AND lease_owner = p_owner AND fence = p_fence
$$;

-- Última operação antes de um POST, numa transação só: posse, intenção, chave de emergência, queda atual e cadastro; se
-- tudo vale, a própria autorização registra o envio (write_sent). Depois do retorno só existe a chamada HTTP, que não se
-- recolhe. Ordem de travas em todo o guard: contagem -> intenção.

CREATE FUNCTION public.meta_guard_authorize_write(
  p_intent_id uuid, p_owner text, p_fence bigint, p_ttl_ms integer, p_min_evidence timestamptz, p_action_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE i public.meta_guard_intents; s public.meta_guard_streaks; w boolean; real_state text;
BEGIN
  SELECT * INTO s FROM public.meta_guard_streaks WHERE connection_id =
    (SELECT connection_id FROM public.meta_guard_intents WHERE id = p_intent_id) FOR SHARE;
  SELECT * INTO i FROM public.meta_guard_intents WHERE id = p_intent_id FOR UPDATE;
  IF NOT FOUND OR i.lease_owner IS DISTINCT FROM p_owner OR i.fence <> p_fence
     OR i.lease_until IS NULL OR i.lease_until <= clock_timestamp() THEN RETURN 'lease_lost'; END IF;
  IF i.dry_run THEN RETURN 'dry_run'; END IF;
  -- sem a ordenação do estado (migration 20261204100000) nada é escrito na Meta; sem a função, o erro aborta tudo
  IF public.evolution_state_clock() IS NULL THEN RETURN 'ordering_unavailable'; END IF;
  IF i.status NOT IN ('pending', 'enforcing') THEN RETURN 'intent_closed'; END IF;
  SELECT writes_enabled INTO w FROM public.meta_guard_settings WHERE organization_id = i.organization_id;
  IF w IS NOT TRUE THEN RETURN 'kill_switch'; END IF;
  IF s.down_id IS DISTINCT FROM i.episode_id THEN RETURN 'reconnected'; END IF;
  IF s.confirmed_at IS NULL OR s.stale THEN RETURN 'reconfirming'; END IF;
  IF s.updated_at < p_min_evidence THEN RETURN 'evidence_stale'; END IF;
  -- FOR SHARE espera uma gravação em andamento do cadastro e lê o valor novo
  SELECT e.last_real_whatsapp_state INTO real_state FROM public.evolution_instances e WHERE e.id = i.connection_id FOR SHARE;
  IF real_state = 'CONNECTED' THEN RETURN 'instance_reports_connected'; END IF;
  UPDATE public.meta_guard_intents SET lease_until = clock_timestamp() + make_interval(secs => p_ttl_ms / 1000.0)
   WHERE id = p_intent_id;
  UPDATE public.meta_guard_actions SET write_sent = true, fence = i.fence
   WHERE id = p_action_id AND intent_id = p_intent_id AND result IN ('planned', 'retry', 'unconfirmed');
  IF NOT FOUND THEN RETURN 'action_closed'; END IF;
  RETURN 'ok';
END $$;

-- Única escrita do executor na intenção: exige posse vigente, a versão lida e uma transição permitida. O aviso de
-- resultado entra na mesma transação: executor sem a vez não registra sucesso nem falha.
CREATE FUNCTION public.meta_guard_update_intent_leased(
  p_intent_id uuid, p_owner text, p_fence bigint, p_version integer, p_patch jsonb, p_notification jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r public.meta_guard_intents;
BEGIN
  UPDATE public.meta_guard_intents SET
    status = COALESCE(p_patch->>'status', status),
    status_reason = CASE WHEN p_patch ? 'status_reason' THEN p_patch->>'status_reason' ELSE status_reason END,
    attempts = COALESCE((p_patch->>'attempts')::integer, attempts),
    next_attempt_at = CASE WHEN p_patch ? 'next_attempt_at' THEN (p_patch->>'next_attempt_at')::timestamptz ELSE next_attempt_at END,
    version = version + 1, updated_at = now()
  WHERE id = p_intent_id AND lease_owner = p_owner AND fence = p_fence AND version = p_version
    AND lease_until > clock_timestamp()
    AND (COALESCE(p_patch->>'status', status) = status
         OR (status IN ('pending', 'enforcing') AND p_patch->>'status' IN ('pending', 'enforcing', 'blocked', 'cancelled', 'recovered')))
  RETURNING * INTO r;
  IF r.id IS NULL THEN RETURN NULL; END IF;
  IF p_notification IS NOT NULL AND jsonb_typeof(p_notification) = 'object' THEN
    INSERT INTO public.meta_guard_notifications (organization_id, kind, dedupe_key, message)
    VALUES (r.organization_id, p_notification->>'kind', p_notification->>'dedupe_key', p_notification->>'message')
    ON CONFLICT (dedupe_key) DO NOTHING;
  END IF;
  RETURN to_jsonb(r);
END $$;

-- Reconexão vista pelo heartbeat. Trava a contagem e depois a intenção (mesma ordem de meta_guard_open_intent) e só
-- encerra se aquela queda deixou de ser a atual. Não depende de version: não se perde numa corrida com o executor.
CREATE FUNCTION public.meta_guard_close_on_reconnect(p_intent_id uuid, p_now timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE i public.meta_guard_intents; s public.meta_guard_streaks; acted boolean;
BEGIN
  SELECT * INTO i FROM public.meta_guard_intents WHERE id = p_intent_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.meta_guard_streaks WHERE connection_id = i.connection_id FOR UPDATE;
  IF s.down_id = i.episode_id THEN RETURN NULL; END IF;
  SELECT * INTO i FROM public.meta_guard_intents WHERE id = p_intent_id FOR UPDATE;
  IF i.status NOT IN ('pending', 'enforcing', 'held', 'blocked') THEN RETURN NULL; END IF;
  -- real: sempre avisa a reconexão; simulação: só se houve plano
  acted := NOT i.dry_run OR EXISTS (SELECT 1 FROM public.meta_guard_actions a WHERE a.intent_id = i.id);
  UPDATE public.meta_guard_intents SET
    status = CASE WHEN acted THEN 'recovered' ELSE 'cancelled' END, status_reason = 'reconnected',
    next_attempt_at = CASE WHEN acted THEN p_now END, version = version + 1, updated_at = now()
  WHERE id = i.id;
  RETURN CASE WHEN acted THEN 'recovered' ELSE 'cancelled' END;
END $$;

-- Fencing: toda gravação de ação exige a posse ATUAL e VIGENTE da intenção. Ação NOVA (ou envio novo) exige ainda o
-- episódio aberto. Resultado tardio de algo já enviado continua registrável: não reabre nem envia nada.
CREATE FUNCTION public.meta_guard_check_fence()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE f bigint; u timestamptz; st text; conn uuid; ep uuid; down uuid; new_work boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN new_work := true; ELSE new_work := NEW.write_sent AND NOT OLD.write_sent; END IF;
  IF new_work THEN
    SELECT connection_id, episode_id INTO conn, ep FROM public.meta_guard_intents WHERE id = NEW.intent_id;
    SELECT down_id INTO down FROM public.meta_guard_streaks WHERE connection_id = conn FOR SHARE;
  END IF;
  -- a trava de linha impede que outro assuma entre esta conferência e a gravação
  SELECT fence, lease_until, status INTO f, u, st FROM public.meta_guard_intents WHERE id = NEW.intent_id FOR SHARE;
  IF f IS DISTINCT FROM NEW.fence OR u IS NULL OR u <= clock_timestamp() THEN
    RAISE EXCEPTION 'meta_guard_lease_lost' USING ERRCODE = 'P0MG1';
  END IF;
  IF new_work AND (down IS DISTINCT FROM ep OR st NOT IN ('pending', 'enforcing')) THEN
    RAISE EXCEPTION 'meta_guard_episode_closed' USING ERRCODE = 'P0MG1';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER meta_guard_actions_fence BEFORE INSERT OR UPDATE ON public.meta_guard_actions
  FOR EACH ROW EXECUTE FUNCTION public.meta_guard_check_fence();

CREATE FUNCTION public.meta_guard_mark_real_activation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN NEW.real_activated_at := COALESCE(OLD.real_activated_at, NEW.real_activated_at); END IF;
  IF NEW.writes_enabled AND NEW.real_activated_at IS NULL THEN NEW.real_activated_at := now(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER meta_guard_settings_real_activation BEFORE INSERT OR UPDATE ON public.meta_guard_settings
  FOR EACH ROW EXECUTE FUNCTION public.meta_guard_mark_real_activation();

-- Só para o passivo retido (quedas já existentes na ativação). Queda nova não passa por aprovação.
CREATE FUNCTION public.meta_guard_approve_intent(p_intent_id uuid, p_approver text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.meta_guard_intents i
     SET status = 'pending', status_reason = 'approved', approved_at = now(), approved_by = p_approver,
         ad_code = c.ad_code, next_attempt_at = now(), version = i.version + 1, updated_at = now()
    FROM public.meta_guard_chip_codes c
   WHERE i.id = p_intent_id AND i.status IN ('held', 'blocked')
     AND c.connection_id = i.connection_id AND c.status = 'confirmed';
  RETURN FOUND;
END $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'set_meta_guard_token(uuid, text, text)', 'get_meta_guard_token(uuid, text)', 'meta_guard_approve_intent(uuid, text)',
    'save_meta_guard_streaks(jsonb)', 'touch_meta_guard_heartbeat(uuid, timestamptz)', 'meta_guard_open_intent(jsonb)',
    'meta_guard_claim_intent(uuid, text, integer, timestamptz)', 'meta_guard_renew_lease(uuid, text, bigint, integer)',
    'meta_guard_release_lease(uuid, text, bigint)', 'meta_guard_authorize_write(uuid, text, bigint, integer, timestamptz, uuid)',
    'meta_guard_check_fence()', 'meta_guard_mark_real_activation()',
    'meta_guard_update_intent_leased(uuid, text, bigint, integer, jsonb, jsonb)',
    'meta_guard_close_on_reconnect(uuid, timestamptz)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $$;
