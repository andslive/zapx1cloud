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
\i /it/migration.sql
RESET ROLE;
ALTER ROLE authenticator PASSWORD 'x';
