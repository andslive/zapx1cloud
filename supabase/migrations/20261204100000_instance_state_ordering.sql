-- Ordem temporal do estado das instâncias: uma observação antiga nunca sobrescreve uma mais nova.
-- Altera public.evolution_instances (2 colunas + 1 gatilho). Aplicar ANTES de publicar o uazapi-heartbeat novo.
--
-- Quem DECLARA o horário da observação (heartbeat: início da consulta, no relógio do banco) preenche
-- pending_observed_at; se já houver estado mais novo, a gravação inteira é descartada (0 linhas).
-- Quem não declara (webhook, proxy) nunca é recusado: a mudança de estado é datada pela hora da gravação.
-- Reversão: DROP TRIGGER aa_evolution_instances_state_order; DROP FUNCTION das duas funções. As colunas podem ficar.

ALTER TABLE public.evolution_instances
  ADD COLUMN state_observed_at timestamptz,
  ADD COLUMN pending_observed_at timestamptz;  -- só de passagem: sempre gravada como NULL

-- Relógio único para ordenar observações E sinal de que a ordenação está de pé: devolve NULL se o gatilho abaixo
-- não existir ou não disparar em sessão normal. Quem grava estado consulta isto antes e, com NULL, não grava.
CREATE FUNCTION public.evolution_state_clock()
RETURNS timestamptz LANGUAGE sql VOLATILE SET search_path = pg_catalog AS $$
  SELECT clock_timestamp() WHERE EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.evolution_instances'::regclass
       AND t.tgname = 'aa_evolution_instances_state_order'
       AND t.tgenabled IN ('O', 'A'))
$$;

CREATE FUNCTION public.evolution_instance_state_order()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  now_ts timestamptz := public.evolution_state_clock();
  declared timestamptz;
BEGIN
  declared := LEAST(NEW.pending_observed_at, now_ts); -- nunca no futuro: não bloquearia as observações seguintes
  IF NEW.pending_observed_at IS NOT NULL THEN
    NEW.pending_observed_at := NULL;
    IF OLD.state_observed_at > declared THEN RETURN NULL; END IF;
    NEW.state_observed_at := declared;
  ELSIF NEW.status IS DISTINCT FROM OLD.status
     OR NEW.last_real_whatsapp_state IS DISTINCT FROM OLD.last_real_whatsapp_state
     OR NEW.last_real_whatsapp_ping IS DISTINCT FROM OLD.last_real_whatsapp_ping THEN
    NEW.state_observed_at := GREATEST(now_ts, OLD.state_observed_at);
  ELSE
    NEW.state_observed_at := OLD.state_observed_at;
  END IF;
  -- horários não retrocedem (GREATEST só quando há os dois valores; limpar com NULL continua possível)
  IF NEW.last_health_at < OLD.last_health_at THEN NEW.last_health_at := OLD.last_health_at; END IF;
  IF NEW.last_real_whatsapp_ping < OLD.last_real_whatsapp_ping THEN NEW.last_real_whatsapp_ping := OLD.last_real_whatsapp_ping; END IF;
  IF NEW.last_connected_at < OLD.last_connected_at THEN NEW.last_connected_at := OLD.last_connected_at; END IF;
  RETURN NEW;
END $$;

-- gatilhos BEFORE rodam em ordem alfabética: este vem antes de "trigger_..." e "update_..."
CREATE TRIGGER aa_evolution_instances_state_order BEFORE UPDATE ON public.evolution_instances
  FOR EACH ROW EXECUTE FUNCTION public.evolution_instance_state_order();

REVOKE ALL ON FUNCTION public.evolution_instance_state_order() FROM PUBLIC, anon, authenticated;
