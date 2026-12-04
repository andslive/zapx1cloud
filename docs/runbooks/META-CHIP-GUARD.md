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
- O executor toma a intenção por 60 s (relógio do banco) e renova antes de cada LEITURA na Meta. A última operação
  antes de um POST é a autorização atômica (posse, chave de emergência, queda atual, cadastro não CONNECTED), que na
  mesma transação marca a ação como enviada. Autorização que demorar mais de 5 s não é usada.
- Ação nova e envio novo exigem o episódio aberto (o banco recusa). Resultado tardio de envio já feito continua
  registrável, sem reabrir o episódio.
- Não há garantia de exatamente-uma-vez: um POST já em voo não é recolhível e pode repetir `PAUSED` (idempotente). Se a
  execução morrer entre a autorização e o POST, a ação fica marcada como enviada; o próximo lê o status real e repete.
- Heartbeat: `/instance/status`, verificação de webhook e reconexão de ghost têm prazo de 10 s. O guard começa assim
  que as respostas de status chegam, sem esperar o resto da varredura.

## Ordem do estado da instância

Migration `20261204100000_instance_state_ordering.sql` (altera `evolution_instances`; independe do guard).

Regra: o que grava estado de conexão é uma observação com horário de INÍCIO conhecido (relógio do banco). O que já tem
estado mais novo é descartado.

| Caminho | Observação | Ordenação |
|---|---|---|
| heartbeat | `/instance/status` | início da consulta; recusada não gera alerta, presença, ghost nem guard |
| webhook, evento de conexão | responde já; em segundo plano (`EdgeRuntime.waitUntil`) consulta `/instance/status` (8 s) | início da consulta; inconclusivo não grava |
| webhook, mensagem | não consulta nem grava estado; só trata como conectada em memória; telefone gravado em segundo plano | o heartbeat reconcilia (~1 min) |
| webhook, QR | guarda o QR; `qr_pending` só se o status não for `connected`, `online` nem `disconnected` | hora do recebimento, só com a ordenação ativa |
| proxy, sincronizar | `/instance/list` | início da consulta |
| proxy, conectar | guarda o QR; `qr_pending` | início do pedido |
| `uazapi-send`, saúde do webhook, arquivar, painel, inserts | não gravam estado de conexão | — |

- A UazAPI não informa horário de emissão nem sequência no evento `connection` (documentação), por isso o texto do evento
  não é gravado. Evento de queda sem resposta da consulta ainda abre a suspeita de alerta.
- `evolution_state_clock()` só devolve horário com o gatilho presente e ativo. Webhook e proxy gravam estado
  **somente** nesse caso. Situações:

| Situação | heartbeat | webhook e proxy | guard |
|---|---|---|---|
| pronta | grava ordenado | gravam ordenado | ativo |
| ausente (sem migration, ou gatilho removido/desabilitado) | grava como hoje (é o único reconciliador) | não gravam estado; o QR continua guardado | parado; o banco recusa autorizar |
| relógio ilegível (erro) | declara horário envelhecido em 5 s; o gatilho ordena | não gravam | parado |

  O heartbeat responde `state_ordering: false` nas duas últimas, e há o log `state_ordering_not_ready` (no máximo um
  por situação a cada 10 min por isolate). Mensagens não consultam o relógio.
- Custo: o heartbeat faz 1 gravação a mais por instância por tick; evento de conexão faz 1 consulta; sincronizar passa a
  datar (e gravar) todas as linhas listadas.
- Consultas de evento: uma por instância em voo (eventos durante ela pedem só mais uma rodada, até 3), no máximo 5 por
  isolate. `/instance/status` tem prazo de 8 s e cada chamada ao banco do trabalho de fundo, 5 s. A vaga só é liberada
  por quem a ocupou. A deduplicação é por isolate (não é global); consulta repetida entre isolates é inofensiva pela
  ordenação, e o volume observado de eventos de conexão é baixo. Nada é persistido: se o trabalho for interrompido ou
  pulado pelo teto, o heartbeat grava o estado e abre a suspeita no ciclo seguinte.
- Instância marcada como não conectada que recebe mensagens só volta a `connected` quando o heartbeat (ou um evento de
  conexão) tiver resposta. Funil, Aguardar Resposta, comprovante, IA e o envio manual de conversa já vinculada à
  conexão não dependem desse status. Só quem **escolhe** uma instância por status a ignora nesse intervalo: envio manual
  de conversa sem conexão vinculada, `webhook-receiver` sem instância preferida, pós-venda e avisos administrativos.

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
| `META_CHIP_GUARD_ENABLED` | `false` | só `true` liga, e só com `DRY_RUN` declarado |
| `META_CHIP_GUARD_DRY_RUN` | sem padrão | obrigatório: `true` simula, `false` escreve; ausente ou inválido deixa o guard parado (log `misconfigured`) |
| `META_CHIP_GUARD_NOTIFY_IN_DRY_RUN` | `false` | só `true` envia avisos em simulação |
| `META_CHIP_GUARD_CONFIRMATIONS` | `4` | mínimo 4 |
| `META_CHIP_GUARD_MASS_DISCONNECT_THRESHOLD` / `_WINDOW_MINUTES` | `4` / `10` | só alerta |
| `META_CHIP_GUARD_GRAPH_VERSION` | `v27.0` | |
| `meta_guard_settings.writes_enabled` | `false` | chave de emergência no banco, lida antes de cada POST |

## Token da Meta

1. Business Manager → Configurações do negócio → Usuários do sistema: criar um **só para isto** (no acesso limitado há
   1 usuário do sistema + 1 admin).
2. App do mesmo Business, com acesso à Marketing API, instalado nesse usuário.
3. Atribuir **apenas** as contas 1486618722098425, 1021757793955471 e 27923170223983356 (visualização na simulação; gerenciamento só no modo real).
4. **Na simulação, gerar token só com `ads_read`** e atribuir as contas apenas com permissão de visualização: a
   simulação só lê (campanhas, conjuntos, status). Confira no cadastro que o token realmente não consegue editar. Para o
   modo real, gerar outro token com `ads_management` (a documentação diz que, para contas próprias, o acesso padrão a `ads_read` e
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

Nada daqui é executado sem autorização para o hash exato. **`origin/main` não contém o heartbeat publicado: publicar
sempre do commit aprovado desta branch.** Nunca `supabase db push` nem `--prune`.

Preparação (leitura):

```bash
export REF=ydunpoqdhijhnrarohiz COMMIT=<hash aprovado>
cd /opt/x1zap/zapx1cloud && git fetch origin
git worktree add --detach /tmp/crm-agent-runs/publish-meta-guard "$COMMIT"
cd /tmp/crm-agent-runs/publish-meta-guard && git rev-parse HEAD
supabase link --project-ref $REF
supabase functions list --project-ref $REF   # esperado antes: heartbeat 230, webhook 269, whatsapp-proxy 229
```

Versão diferente da esperada: parar e reconferir a base antes de publicar.

### Etapa A — conexões (guard desligado)

1. Migration de ordem, sozinha e em transação única:

```bash
{ echo 'BEGIN;'; cat supabase/migrations/20261204100000_instance_state_ordering.sql; echo 'COMMIT;'; } > /tmp/ordering.sql
supabase db query --linked -f /tmp/ordering.sql
supabase db query --linked "select public.evolution_state_clock() is not null as pronta;"   # true
```

2. Funções, uma por vez, nesta ordem:

```bash
supabase functions deploy uazapi-heartbeat --project-ref $REF
supabase functions deploy uazapi-webhook --project-ref $REF --no-verify-jwt
supabase functions deploy whatsapp-proxy --project-ref $REF
```

3. Conferir: resposta do cron do heartbeat 200 com `state_ordering: true` (em `net._http_response`); mensagem recebida
   processada; evento de conexão atualiza o status; QR exibido; botão sincronizar; envio manual; nenhum
   `state_ordering_not_ready` nos logs.

```bash
supabase db query --linked "select status_code, left(content,200), created from net._http_response where content like '%state_ordering%' order by created desc limit 3;"
```

### Etapa B — guard em DRY_RUN (autorização própria)

1. Migration do guard:

```bash
{ echo 'BEGIN;'; cat supabase/migrations/20261204000000_meta_chip_guard.sql; echo 'COMMIT;'; } > /tmp/guard.sql
supabase db query --linked -f /tmp/guard.sql
```

2. `supabase functions deploy meta-chip-guard --project-ref $REF` (o heartbeat da etapa A fica inativo para o guard
   até as variáveis).
3. No SQL Editor (nunca em arquivo ou shell): contas e token **somente `ads_read`** (seção "Token da Meta"), códigos de
   chip conferidos um a um e a organização, com `writes_enabled` falso:

```sql
INSERT INTO meta_guard_chip_codes (connection_id, organization_id, ad_code, status, confirmed_by)
VALUES ('<conexão>', '<org>', '81', 'confirmed', '<quem>');
INSERT INTO meta_guard_settings (organization_id, activated_at, writes_enabled) VALUES ('<org>', now(), false);
```

4. Variáveis, **nesta ordem**:

```bash
supabase secrets set META_CHIP_GUARD_DRY_RUN=true --project-ref $REF
supabase secrets set META_CHIP_GUARD_ENABLED=true --project-ref $REF
```

Conferir antes de considerar a simulação no ar (qualquer item diferente: `ENABLED=false`):

- resposta de `meta-chip-guard` (em `net._http_response` ou nos logs): `enabled: true, dry_run: true, writes: 0`; sem log
  `misconfigured`;
- `SELECT organization_id, writes_enabled, real_activated_at FROM meta_guard_settings;` → `false` e nulo;
- `SELECT count(*) FROM meta_guard_actions WHERE write_sent OR NOT dry_run;` → 0.

Camadas que impedem `PAUSED` na simulação: o executor não executa ação simulada; o cliente Meta recusa escrever; o banco
recusa autorizar (`dry_run`, `kill_switch`); o token só lê.

## Antes do modo real

- Observar a simulação com pelo menos uma queda real.
- Conferir o estado bruto das quedas: `SELECT connection_id, streak, confirmed_at, last_result FROM meta_guard_streaks;`
- Revisar o plano: `SELECT object_type, object_name, ad_code, created_at FROM meta_guard_actions WHERE dry_run;`
- Revisar o passivo retido: `SELECT * FROM meta_guard_intents WHERE status IN ('held','blocked');`
- Definir `activated_at = now()` no momento da virada, `writes_enabled = true`, trocar o token por um com `ads_management` e então `DRY_RUN=false`.
  O banco grava `real_activated_at` na primeira vez que `writes_enabled` vira true: quem não foi visto conectado depois
  disso fica retido, sem pausa em lote. Religar a chave depois não muda essa marca.
- Sempre que religar depois de um período desligado, atualizar `activated_at = now()` antes.

Aprovação do passivo (só quedas já existentes): `SELECT meta_guard_approve_intent('<intent>', '<quem>');`

## Rollback

Guard (não afeta atendimento):

1. `UPDATE meta_guard_settings SET writes_enabled = false;` (um POST já em voo não é recolhível).
2. `supabase secrets set META_CHIP_GUARD_ENABLED=false --project-ref $REF`
3. As tabelas e a função podem ficar.

Funções, cada uma voltando sozinha para `2e68d1f`. **Primeiro as funções, só depois o banco:**

```bash
git -C /opt/x1zap/zapx1cloud worktree add --detach /tmp/crm-agent-runs/rollback-2e68d1f 2e68d1f
cd /tmp/crm-agent-runs/rollback-2e68d1f && supabase link --project-ref $REF
supabase functions deploy uazapi-webhook --project-ref $REF --no-verify-jwt   # só o componente com problema
supabase functions deploy whatsapp-proxy --project-ref $REF
supabase functions deploy uazapi-heartbeat --project-ref $REF
```

Banco, só se necessário (as colunas podem ficar):

```sql
DROP TRIGGER aa_evolution_instances_state_order ON public.evolution_instances;
DROP FUNCTION public.evolution_instance_state_order();
DROP FUNCTION public.evolution_state_clock();
```

Se o gatilho for removido ou desabilitado com as funções novas ainda publicadas: webhook e proxy param de gravar estado,
o heartbeat segue gravando e o guard fica parado. Atendimento continua.

O que foi pausado não volta sozinho:

```sql
SELECT ad_account_id, object_type, object_id, object_name, result, confirmed_at
  FROM meta_guard_actions WHERE NOT dry_run AND (result = 'paused' OR result = 'unconfirmed') ORDER BY confirmed_at DESC;
```

## Limitações conhecidas

- Se a UazAPI responder "desconectado" de forma completa e coerente para todos, todos serão pausados: a API não permite
  distinguir. Há alerta de queda em massa e a chave de emergência.
- Guard desligado por dias e religado sem atualizar `activated_at`: quedas do intervalo contam como novas e pausam.
- Autorização e POST não são uma operação só: a chave de emergência ou a reconexão logo depois da autorização não
  recolhem aquele POST.
- Evento de QR não muda instância já `disconnected` (antes passava a `qr_pending`): quem marca `qr_pending` ao reconectar
  é o botão conectar. O QR continua guardado e exibido.
- Consulta da UazAPI que devolva estado velho não é detectável.
- `qr_code` não é ordenado: um QR antigo pode substituir um mais novo na tela (já é assim hoje).
- Evento de queda sem resposta da consulta abre suspeita (como hoje); o alerta só sai se duas consultas diretas
  confirmarem.
- Listagem da Meta é limitada a 40 páginas de 200 objetos por chamada; acima disso a conta é tratada como falha (alerta).
- Chip que passa a responder 401 continua exibido como conectado e não é pausado; com o guard ligado sai um aviso
  "monitoramento indisponível" por dia (em simulação, só se os avisos de simulação estiverem ligados).
- Aviso que ficar em `sending` porque a execução morreu não é reenviado (para nunca duplicar) nem sinalizado.
- `connection_health` e `ghost_recovery_logs` são diagnóstico e não têm ordenação própria.
- Muitos chips ao mesmo tempo são atendidos em sequência; o que passar de 60 s de execução fica para o próximo minuto.
- Chip que oscila (um CONNECTED a cada poucas consultas) não chega a ser confirmado.
- Campanha mantida pausada por outra pessoa: os conjuntos dela não são tocados.
- Campanha sem código no nome, ou código sem instância confirmada, não é protegida.
- Avisos saem por uma instância conectada; sem nenhuma, falham após 5 tentativas.
- Testes integrados: `scripts/meta-chip-guard-it/run.sh` (exige Docker; usa apenas serviços locais e falsos).
