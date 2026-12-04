# Pausa automática de campanhas Meta quando o chip cai

Estado: branch `agent/meta-chip-guard-20261203`, **não publicado e não ativado**. Cada passo de produção exige
autorização vinculada ao hash do commit; o veredito da última revisão independente está no relatório da fase.

## Como funciona

1. O heartbeat usa a MESMA resposta de `/instance/status` que já consulta (nenhuma consulta extra). Só conta como queda:
   `connected=false`, `loggedIn=false`, `resetting` diferente de true e `instance.status` de queda. Timeout, erro,
   401/403/5xx, resposta incompleta, CONNECTING, HIBERNATED e desconhecido interrompem a sequência. Reconexão também
   exige resposta coerente (`connected=true` com `loggedIn=false` não vale).
2. 4 seguidas (intervalo mínimo de 45 s) confirmam a queda. Depois disso só um CONNECTED a desfaz. Não importa quanto
   tempo a UazAPI ficou sem responder antes: se o chip foi visto conectado depois da ativação, a queda pausa sozinha.
3. O heartbeat grava a intenção e chama a função `meta-chip-guard` na mesma execução (sem cron próprio).
4. O executor pausa primeiro todas as campanhas ACTIVE com o código exato (de todos os chips), depois os conjuntos
   ACTIVE por `campaign_id`. Revalida antes de cada escrita. Sem teto de tentativas ou de re-pausas. Só envia PAUSED.
5. Reconexão: encerra o episódio e avisa o que ficou pausado. Nada é reativado.

## Concorrência e prazos

- Cada observação é datada pelo INÍCIO da consulta. O banco só aceita estado calculado sobre a versão atual
  (compare-and-set) e de consulta mais nova; o que for recusado é relido e recalculado, e não gera efeito.
- A intenção só nasce se, com a contagem travada, aquela ainda é a queda atual.
- O executor toma a intenção por 60 s (relógio do banco), renova antes de cada chamada à Meta e, antes de cada POST,
  pede autorização atômica (posse, chave de emergência, queda atual). Perdeu a posse: para e não grava mais nada
  (o banco recusa). Execução morta: outra assume em até 60 s.
- Não há garantia de exatamente-uma-vez: um POST já em voo pode repetir `PAUSED` (idempotente). Antes de repetir, o
  status real é lido.
- Heartbeat: `/instance/status`, verificação de webhook e reconexão de ghost têm prazo de 10 s. O guard começa assim
  que as respostas de status chegam, sem esperar o resto da varredura.

## Ordem do estado da instância

Migration `20261204100000_instance_state_ordering.sql` (altera `evolution_instances`; vale com o guard desligado).

- O heartbeat declara o início da consulta (relógio do banco). Se já há estado mais novo, a gravação é descartada: sem
  alerta, presença, recuperação de ghost nem contagem no guard.
- Webhook e proxy não mudaram: nunca são recusados e a mudança de estado vale pela hora da GRAVAÇÃO. **Evento de conexão
  entregue com atraso ainda pode sobrescrever o estado até o heartbeat seguinte** (~60 s); o log não guarda horário do evento.
- Resposta do heartbeat traz `state_ordering`. `false` = migration ausente, gravando sem proteção.
- Custo: 1 gravação a mais por instância por tick, mais 1 leitura do relógio.

## Posse da intenção

Toda escrita na intenção é por função do banco (o `service_role` não tem UPDATE na tabela). O executor precisa de posse
vigente (não basta ser o último dono), e o aviso de resultado entra na mesma transação.

## Timeouts do pg_net

O agendador espera 5 s e desiste; a função continua. O pg_net envia em lotes: um job lento atrasa o lote seguinte em
até 5 s. `status_code` nulo em `net._http_response` não significa que o heartbeat falhou. Aumentar
`timeout_milliseconds` do cron é mudança de produção, ainda não feita.

Alertas ao dono: falha/limite/token ("campanha possivelmente gastando"), 3 re-pausas em 60 min, 4+ quedas em 10 min,
UazAPI sem resposta para metade dos conectados, chip sem vínculo seguro. Nenhum deles bloqueia pausa.

## Variáveis e chaves

| Nome | Padrão | |
|---|---|---|
| `META_CHIP_GUARD_ENABLED` | `false` | só `true` liga |
| `META_CHIP_GUARD_DRY_RUN` | `true` | só `false` permite escrita |
| `META_CHIP_GUARD_CONFIRMATIONS` | `4` | mínimo 4 |
| `META_CHIP_GUARD_MASS_DISCONNECT_THRESHOLD` / `_WINDOW_MINUTES` | `4` / `10` | só alerta |
| `META_CHIP_GUARD_GRAPH_VERSION` | `v27.0` | |
| `meta_guard_settings.writes_enabled` | `false` | chave de emergência no banco, lida antes de cada POST |

## Token da Meta

1. Business Manager → Configurações do negócio → Usuários do sistema: criar um **só para isto** (no acesso limitado há
   1 usuário do sistema + 1 admin).
2. App do mesmo Business, com acesso à Marketing API, instalado nesse usuário.
3. Atribuir **apenas** as contas 1486618722098425, 1021757793955471 e 27923170223983356, com gerenciamento de campanhas.
4. Gerar o token com `ads_management` (a documentação diz que, para contas próprias, o acesso padrão a `ads_read` e
   `ads_management` basta; `business_management` não é exigido por nenhum trecho lido).
5. Validade: a documentação recomenda token de 60 dias (renovar antes de vencer, senão se perde) e também descreve o
   token sem expiração, se o negócio permitir. Para esta proteção, sem expiração evita ficar desprotegido por
   esquecimento; com 60 dias, é obrigatório ter lembrete e rotina de troca.
6. Gravar no Vault pelo SQL Editor (nunca em chat, arquivo ou shell) e apagar a consulta salva:

```sql
INSERT INTO meta_guard_ad_accounts (organization_id, ad_account_id, name, enabled)
VALUES ('<org>', '<conta>', '<nome>', true);
SELECT set_meta_guard_token('<org>', '<conta>', '<colar o token>');
```

7. Validar cada conta em simulação: o executor lista campanhas; falha de token/permissão gera alerta.

Limites (por conta): acesso limitado = 60 pontos, decaimento 300 s, bloqueio 300 s; leitura 1, escrita 3. Acesso total =
9000 pontos, bloqueio 60 s; exige 500 chamadas em 15 dias com menos de 15% de erro. Também: 1 edição por objeto a cada
30 s. Peça o acesso total antes do modo real.

Fontes: developers.facebook.com/docs/marketing-api/overview/rate-limiting, /overview/authorization,
/system-users/install-apps-and-generate-tokens. Não confirmado em documentação: passo a passo da interface para criar o
usuário e atribuir contas.

## Publicação em simulação (ordem)

Pré-condição: heartbeat publicado ainda igual à base `2e68d1f`. **`origin/main` não contém o heartbeat publicado: publicar
sempre do commit aprovado desta branch.**

1. Aplicar **somente**, cada uma em transação única e **antes das funções** (nunca `db push`):
   `20261204100000_instance_state_ordering.sql` e `20261204000000_meta_chip_guard.sql`.
2. Publicar `meta-chip-guard` e `uazapi-heartbeat`, sem variáveis. Conferir heartbeat 200 e alertas normais.
3. Cadastrar contas, tokens e códigos de chip (conferidos um a um):

```sql
INSERT INTO meta_guard_chip_codes (connection_id, organization_id, ad_code, status, confirmed_by)
VALUES ('<conexão>', '<org>', '81', 'confirmed', '<quem>');
```

4. `INSERT INTO meta_guard_settings (organization_id, activated_at) VALUES ('<org>', now());` (`writes_enabled` fica false)
5. `META_CHIP_GUARD_ENABLED=true`, com `DRY_RUN` ausente.

## Antes do modo real

- Corrigir e revisar as duas pendências; observar a simulação com pelo menos uma queda real.
- Conferir o estado bruto das quedas: `SELECT connection_id, streak, confirmed_at, last_result FROM meta_guard_streaks;`
- Revisar o plano: `SELECT object_type, object_name, ad_code, created_at FROM meta_guard_actions WHERE dry_run;`
- Revisar o passivo retido: `SELECT * FROM meta_guard_intents WHERE status IN ('held','blocked');`
- Definir `activated_at = now()` no momento da virada, `writes_enabled = true` e então `DRY_RUN=false`.
  O banco grava `real_activated_at` na primeira vez que `writes_enabled` vira true: quem não foi visto conectado depois
  disso fica retido, sem pausa em lote. Religar a chave depois não muda essa marca.
- Sempre que religar depois de um período desligado, atualizar `activated_at = now()` antes.

Aprovação do passivo (só quedas já existentes): `SELECT meta_guard_approve_intent('<intent>', '<quem>');`

## Rollback

1. Parar escritas na hora: `UPDATE meta_guard_settings SET writes_enabled = false;` (um POST já em voo não é recolhível).
2. `META_CHIP_GUARD_ENABLED=false`.
3. Se necessário, republicar o heartbeat de `2e68d1f`. As tabelas e colunas podem ficar.
4. Para desfazer a ordenação (depois do item 3):
   `DROP TRIGGER aa_evolution_instances_state_order ON public.evolution_instances;`
   `DROP FUNCTION public.evolution_instance_state_order(); DROP FUNCTION public.evolution_state_clock();`

O que foi pausado não volta sozinho:

```sql
SELECT ad_account_id, object_type, object_id, object_name, result, confirmed_at
  FROM meta_guard_actions WHERE NOT dry_run AND (result = 'paused' OR result = 'unconfirmed') ORDER BY confirmed_at DESC;
```

## Pendências abertas (revisão independente da Fase 2.3, não corrigidas)

**Não aprovado para publicação, nem em simulação.**

1. (crítica, modo real) `keepAlive` roda entre `authorizeWrite` e o POST e pode renovar outras posses; se demorar, a
   posse desta vence, `lose()` não interrompe a chamada e o POST sai sem posse (e sem reconferir chave/reconexão).
   Proposta: renovar as demais antes de autorizar; nada entre a autorização e o POST; desistir se a autorização demorar.
2. (alta) `whatsapp-proxy` `sync_instances` (botão sincronizar) grava `status` sem declarar o horário da consulta: uma
   lista antiga sobrescreve estado mais novo. Proposta: declarar o início da consulta (muda e republica o proxy).
3. (alta) Depois da reconexão o executor com posse ainda consegue INSERIR ação no histórico. Proposta: o banco só aceitar
   ação nova com a intenção em `pending`/`enforcing`.

## Limitações conhecidas

- Se a UazAPI responder "desconectado" de forma completa e coerente para todos, todos serão pausados: a API não permite
  distinguir. Há alerta de queda em massa e a chave de emergência.
- Guard desligado por dias e religado sem atualizar `activated_at`: quedas do intervalo contam como novas e pausam.
- Autorização e POST não são uma operação só: a chave de emergência ou a reconexão logo depois da autorização não
  recolhem aquele POST.
- Chip que estava CONNECTED e passa a responder 401 continua exibido como conectado, sem alerta e sem pausa (já é assim
  no heartbeat publicado).
- Aviso que ficar em `sending` porque a execução morreu não é reenviado (para nunca duplicar) nem sinalizado.
- `connection_health` e `ghost_recovery_logs` são diagnóstico e não têm ordenação própria.
- Muitos chips ao mesmo tempo são atendidos em sequência; o que passar de 60 s de execução fica para o próximo minuto.
- Instância cujo token passe a responder 401 nunca é confirmada como caída (401 é inconclusivo).
- Chip que oscila (um CONNECTED a cada poucas consultas) não chega a ser confirmado.
- Campanha mantida pausada por outra pessoa: os conjuntos dela não são tocados.
- Campanha sem código no nome, ou código sem instância confirmada, não é protegida.
- Avisos saem por uma instância conectada; sem nenhuma, falham após 5 tentativas.
- Testes integrados: `scripts/meta-chip-guard-it/run.sh` (exige Docker; usa apenas serviços locais e falsos).
