-- a imagem sem o GoTrue traz a versão antiga de auth.uid(); esta é a definição do Supabase hospedado
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(coalesce(current_setting('request.jwt.claim.sub', true), current_setting('request.jwt.claims', true)::jsonb ->> 'sub'), '')::uuid $$;
SET ROLE postgres;
CREATE TYPE public.app_role AS ENUM ('admin', 'agent');
\i /it/columns.sql
CREATE TABLE public.user_roles (user_id uuid, role public.app_role);
CREATE FUNCTION public.has_role(u uuid, r public.app_role) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS
  'SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = u AND role = r)';
CREATE FUNCTION public.is_super_admin(u uuid) RETURNS boolean LANGUAGE sql AS 'SELECT false';
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT SELECT ON public.profiles TO authenticated;
-- gatilhos que a tabela já tem em produção
CREATE FUNCTION public.cancel_redundant_update() RETURNS trigger LANGUAGE plpgsql AS
  $f$ BEGIN IF (NEW IS NOT DISTINCT FROM OLD) THEN RETURN NULL; END IF; RETURN NEW; END; $f$;
CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS
  $f$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $f$;
CREATE TRIGGER trigger_evolution_instances_cancel_redundant_update BEFORE UPDATE ON public.evolution_instances
  FOR EACH ROW EXECUTE FUNCTION public.cancel_redundant_update();
CREATE TRIGGER update_evolution_instances_updated_at BEFORE UPDATE ON public.evolution_instances
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
ALTER TABLE public.platform_settings ADD COLUMN IF NOT EXISTS uazapi_admin_token text, ADD COLUMN IF NOT EXISTS whatsapp_provider text;
\i /it/migration.sql
\i /it/ordering.sql
-- só no teste: o relógio do banco acompanha o relógio controlado do teste
CREATE TABLE public.it_clock (ms bigint NOT NULL);
INSERT INTO public.it_clock VALUES (0);
GRANT SELECT ON public.it_clock TO anon, authenticated, service_role;
CREATE OR REPLACE FUNCTION public.evolution_state_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS
  'SELECT clock_timestamp() + make_interval(secs => (SELECT ms FROM public.it_clock) / 1000.0)
    WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = ''public.evolution_instances''::regclass
      AND t.tgname = ''aa_evolution_instances_state_order'' AND t.tgenabled IN (''O'', ''A''))';
RESET ROLE;
ALTER ROLE authenticator PASSWORD 'x';
