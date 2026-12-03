# Pausa automática de campanhas Meta quando o chip cai

Estado: implementado em branch, **não publicado e não ativado**. Cada passo de produção abaixo exige autorização
vinculada ao hash do commit revisado.

## Como funciona

1. O heartbeat grava, a partir das consultas que já faz, quantas respostas **explícitas** de desconexão seguidas cada
   chip teve. A regra do alerta atual não mudou.
2. Com 4 seguidas (intervalo mínimo de 59 s) e episódio aberto, cria uma intenção (`meta_guard_intents`).
3. A função `meta-chip-guard` executa: campanhas ativas cujo nome tem o código exato do chip, depois os conjuntos
   dessas campanhas (por `campaign_id`). Revalida a queda antes de cada escrita. Nunca reativa nada.

Não pausa: timeout, erro, 401/403/5xx, CONNECTING, HIBERNATED, estado desconhecido; campanha sem código ou com mais de
um; chip sem código confirmado ou ambíguo; queda anterior à ativação, com mais de 60 min ou já simulada; durante o
disjuntor ou UazAPI instável.

## Variáveis (segredos das Edge Functions)

| Nome | Padrão | |
|---|---|---|
| `META_CHIP_GUARD_ENABLED` | `false` | só `true` liga |
| `META_CHIP_GUARD_DRY_RUN` | `true` | só `false` permite escrita |
| `META_CHIP_GUARD_CONFIRMATIONS` | `4` | mínimo 4 |
| `META_CHIP_GUARD_MASS_DISCONNECT_THRESHOLD` | `4` | |
| `META_CHIP_GUARD_MASS_DISCONNECT_WINDOW_MINUTES` | `10` | |
| `META_CHIP_GUARD_GRAPH_VERSION` | `v27.0` | |

Não há `AUTO_REACTIVATE`: não existe código de reativação.

## Token da Meta

1. Business Manager → Configurações do negócio → Usuários do sistema → criar um usuário do sistema **só para isto**.
2. Adicionar um app do negócio ao usuário e atribuir **apenas** as três contas (1486618722098425, 1021757793955471,
   27923170223983356) com permissão de gerenciar campanhas.
3. Gerar o token com `ads_management`. Não reutilizar token de Pixel/CAPI, WhatsApp ou Claude Desktop.
4. Pedir acesso **Standard/Full** à Marketing API. No acesso limitado (60 pontos / 5 min; escrita = 3) pausar um chip com
   muitas campanhas leva mais de uma janela.
5. Gravar no Vault pelo SQL Editor do Supabase (nunca em chat, arquivo ou histórico de shell). Depois, apagar a consulta
   salva no editor.

```sql
-- uma vez por conta
INSERT INTO meta_guard_ad_accounts (organization_id, ad_account_id, name, enabled)
VALUES ('<org>', '1486618722098425', 'All Things Zen', true);
SELECT set_meta_guard_token('<org>', '1486618722098425', '<colar o token>');
```

A forma exata de gerar um token sem expiração não foi conferida na documentação oficial: confira ao criar.

## Publicação (ordem)

Pré-condições: branch revisada; heartbeat publicado ainda igual à base `2e68d1f`; Supabase CLI logado.

1. Aplicar **somente** `supabase/migrations/20261204000000_meta_chip_guard.sql` (nunca `db push`). É aditiva.
2. Publicar `meta-chip-guard` e `uazapi-heartbeat` do commit aprovado, com a função desligada (sem variáveis).
   Conferir: heartbeat respondendo 200 e alertas normais.
3. Cadastrar contas, tokens e códigos de chip:

```sql
-- conferir um a um; nunca preencher em lote a partir do nome
INSERT INTO meta_guard_chip_codes (connection_id, organization_id, ad_code, status, confirmed_by)
VALUES ('<id da conexão>', '<org>', '81', 'confirmed', '<quem conferiu>');
```

4. Habilitar a organização e ligar em simulação (`ENABLED=true`, `DRY_RUN` ausente):

```sql
INSERT INTO meta_guard_settings (organization_id, activated_at) VALUES ('<org>', now());
```

5. Agendar o executor (mesmo padrão de autenticação dos crons atuais):

```sql
SELECT cron.schedule('meta-chip-guard', '* * * * *', $$
  SELECT net.http_post(
    url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='SUPABASE_URL') || '/functions/v1/meta-chip-guard',
    headers := jsonb_build_object('Content-Type','application/json',
      'Authorization','Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='SUPABASE_SERVICE_ROLE_KEY')),
    body := '{}'::jsonb);
$$);
```

Conferir em `net._http_response` que a resposta é 200. Um `403 forbidden` indica que a chave do Vault difere da
`SUPABASE_SERVICE_ROLE_KEY` da função.

## Critérios para sair da simulação (pelo menos alguns dias e uma queda real)

```sql
-- o que a UazAPI devolve de fato numa queda (confirmar que não vem como hibernated/outro)
SELECT connection_id, streak, last_result, updated_at FROM meta_guard_streaks ORDER BY updated_at DESC;
SELECT status, status_reason, dry_run, count(*) FROM meta_guard_intents GROUP BY 1,2,3;
SELECT object_type, object_name, ad_code, ad_account_id, created_at FROM meta_guard_actions WHERE dry_run ORDER BY created_at DESC;
SELECT uazapi_unhealthy_until, breaker_tripped_at, breaker_reason FROM meta_guard_settings;
```

Além disso: a rotina horária que opera pelo "ads MCP server" precisa ter dono e regra de precedência definidos.

Só então `META_CHIP_GUARD_DRY_RUN=false`. Chips já caídos nesse momento ficam retidos para revisão.

## Operação

```sql
SELECT meta_guard_approve_intent('<intent>', '<quem>');  -- libera UMA intenção retida/bloqueada; ainda revalida a queda
SELECT meta_guard_clear_breaker('<org>');               -- rearma o disjuntor; não libera o acumulado
```

## Rollback

1. `META_CHIP_GUARD_ENABLED=false` (efeito imediato, sem deploy).
2. `SELECT cron.unschedule('meta-chip-guard');`
3. Se necessário, republicar o heartbeat do commit `2e68d1f`.
4. As tabelas podem ficar: nada fora da funcionalidade depende delas.

O que foi pausado **não** volta sozinho. Lista para reativação manual:

```sql
SELECT ad_account_id, object_type, object_id, object_name, confirmed_at
  FROM meta_guard_actions WHERE result = 'paused' AND NOT dry_run ORDER BY confirmed_at DESC;
```

## Limitações conhecidas

- Só campanhas com status configurado `ACTIVE` são tratadas; conjuntos sob uma campanha já pausada por outra pessoa não
  são alterados (reativar essa campanha manualmente faz a automação pausar campanha e conjuntos no ciclo seguinte).
- Após 3 re-pausas do mesmo item em 60 min a automação para de disputar e alerta: o item pode continuar gastando.
- A contagem de re-pausas é por intenção (reinicia após uma reconexão).
- Com o disjuntor disparado, intenções que já estavam em reforço continuam re-pausando.
- Os avisos usam o canal atual (uma instância conectada); sem nenhuma, ficam pendentes e falham após 5 tentativas.
