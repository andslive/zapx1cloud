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
| webhook, mensagem | não consulta nem grava estado; só trata como conectada em memória | o heartbeat reconcilia (~1 min) |
| webhook, QR | guarda o QR; `qr_pending` só se não estiver `connected` | hora da gravação |
| proxy, sincronizar | `/instance/list` | início da consulta |
| proxy, conectar | guarda o QR; `qr_pending` | início do pedido |
| `uazapi-send`, saúde do webhook, arquivar, painel, inserts | não gravam estado de conexão | — |

- A UazAPI não informa horário de emissão nem sequência no evento `connection` (documentação), por isso o texto do evento
  não é gravado. Evento de queda sem resposta da consulta ainda abre a suspeita de alerta.
- Sem a migration, todos gravam sem a coluna, como hoje (sem proteção de ordem), o heartbeat responde
  `state_ordering: false` e o guard não recebe observações.
- Custo: o heartbeat faz 1 gravação a mais por instância por tick; evento de conexão faz 1 consulta; sincronizar passa a
  datar (e gravar) todas as linhas listadas.
- Consultas de evento: uma por instância em voo (eventos durante ela pedem só mais uma rodada), no máximo 5 por isolate.
  A deduplicação é por isolate; consulta repetida entre isolates é inofensiva pela ordenação. Nada é persistido: se o
  trabalho for interrompido, o heartbeat grava o estado e abre a suspeita no ciclo seguinte.
- Instância marcada como não conectada que recebe mensagens só volta a `connected` quando o heartbeat (ou um evento de
  conexão) tiver resposta. Enquanto isso, envio manual, `webhook-receiver` e avisos administrativos, que escolhem por
  status, não a usam. As respostas do atendimento não filtram por esse status.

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

Pré-condição: heartbeat publicado ainda igual à base `2e68d1f`. **`origin/main` não contém o heartbeat publicado: publicar
sempre do commit aprovado desta branch.**

Etapa A, estado das conexões (pode ir sozinha, guard desligado):

1. Aplicar **somente** `20261204100000_instance_state_ordering.sql`, em transação única, antes das funções (nunca
   `db push`).
2. Publicar `uazapi-heartbeat`, depois `uazapi-webhook` (`--no-verify-jwt`, como hoje) e `whatsapp-proxy`, sem variáveis.
   Conferir: heartbeat 200 com `state_ordering: true`, mensagem recebida processada, sincronizar funcionando.

Etapa B, guard em simulação:

1. Aplicar `20261204000000_meta_chip_guard.sql`, em transação única.
2. Publicar `meta-chip-guard` (o heartbeat já publicado na etapa A fica inativo para o guard até a variável).
3. Cadastrar contas, tokens e códigos de chip (conferidos um a um):

```sql
INSERT INTO meta_guard_chip_codes (connection_id, organization_id, ad_code, status, confirmed_by)
VALUES ('<conexão>', '<org>', '81', 'confirmed', '<quem>');
```

4. `INSERT INTO meta_guard_settings (organization_id, activated_at) VALUES ('<org>', now());` (`writes_enabled` fica false)
5. Definir **primeiro** `META_CHIP_GUARD_DRY_RUN=true` (explícito) e depois `META_CHIP_GUARD_ENABLED=true`.

Conferir antes de considerar a simulação no ar (qualquer item diferente: `ENABLED=false`):

- resposta de `meta-chip-guard`: `enabled: true, dry_run: true, writes: 0`; sem log `misconfigured`;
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

Guard:

1. Parar escritas na hora: `UPDATE meta_guard_settings SET writes_enabled = false;` (um POST já em voo não é recolhível).
2. `META_CHIP_GUARD_ENABLED=false` (ou ausente).
3. As tabelas podem ficar.

Estado das conexões, por componente (cada função volta sozinha para o código de `2e68d1f`):

1. `uazapi-webhook` (manter `--no-verify-jwt`), `whatsapp-proxy`, `uazapi-heartbeat`.
2. Só depois, se necessário: `DROP TRIGGER aa_evolution_instances_state_order ON public.evolution_instances;`
   `DROP FUNCTION public.evolution_instance_state_order(); DROP FUNCTION public.evolution_state_clock();`
   As colunas podem ficar. Funções novas sem a migration voltam a gravar sem a coluna.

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
- QR que chega atrasado para instância não conectada ainda grava `qr_pending` pela hora da gravação.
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
