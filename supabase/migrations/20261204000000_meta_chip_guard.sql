-- Pausa automática de campanhas Meta quando o chip fica desconectado.
-- ADITIVA: só cria objetos novos. Não altera tabelas existentes, não cria cron e não habilita nenhuma organização
-- (sem linha em meta_guard_settings a funcionalidade não registra nada).

CREATE TABLE public.meta_guard_settings (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  activated_at timestamptz,                 -- quedas anteriores são passivo: exigem aprovação individual
  breaker_tripped_at timestamptz,
  breaker_reason text,
  uazapi_unhealthy_until timestamptz,
  last_heartbeat_at timestamptz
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
  episode_id uuid,
  streak integer NOT NULL DEFAULT 0,
  generation integer NOT NULL DEFAULT 0,
  first_disconnect_at timestamptz,
  last_disconnect_at timestamptz,
  last_result text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.meta_guard_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  -- histórico: sem FK para conexão/episódio, para nunca impedir excluir uma conexão
  connection_id uuid NOT NULL,
  ad_code text,
  episode_id uuid NOT NULL,
  generation integer NOT NULL,
  dry_run boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'enforcing', 'held', 'blocked', 'failed', 'cancelled', 'recovered')),
  status_reason text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  approved_at timestamptz,
  approved_by text,
  version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (episode_id, generation, dry_run)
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
    ('planned', 'paused', 'already_paused', 'unconfirmed', 'retry', 'failed', 'dry_run', 'blocked', 'conflict', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0,
  write_sent boolean NOT NULL DEFAULT false,
  error_code text,
  idempotency_key text NOT NULL UNIQUE,
  association_source text NOT NULL CHECK (association_source IN ('name', 'manual')),
  run_id text NOT NULL,
  dry_run boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE INDEX meta_guard_actions_intent ON public.meta_guard_actions (intent_id);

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

-- Revisão humana. Aprovar libera UMA intenção; o executor ainda revalida a queda antes de qualquer escrita.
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

-- Rearmar o disjuntor NÃO libera as intenções retidas.
CREATE FUNCTION public.meta_guard_clear_breaker(p_organization_id uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  UPDATE public.meta_guard_settings SET breaker_tripped_at = NULL, breaker_reason = NULL
   WHERE organization_id = p_organization_id
$$;

REVOKE ALL ON FUNCTION public.set_meta_guard_token(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_meta_guard_token(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.meta_guard_approve_intent(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.meta_guard_clear_breaker(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_meta_guard_token(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_meta_guard_token(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.meta_guard_approve_intent(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.meta_guard_clear_breaker(uuid) TO service_role;
