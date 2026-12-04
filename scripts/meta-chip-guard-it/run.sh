#!/usr/bin/env bash
# Teste integrado: Postgres + PostgREST descartáveis, index.ts reais, UazAPI/Meta/uazapi-send falsos. Nada sai da máquina.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$HERE/../.."
NET=mcg-it-net; DB=mcg-it-db; REST=mcg-it-rest; SECRET=mcg-it-secret-0123456789-0123456789
cleanup() { docker stop "$REST" "$DB" >/dev/null 2>&1 || true; docker network remove "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker network create "$NET" >/dev/null
docker run -d --rm --name "$DB" --network "$NET" -e POSTGRES_PASSWORD=x public.ecr.aws/supabase/postgres:17.6.1.156 >/dev/null
PSQL=(docker exec -e PGPASSWORD=x -i "$DB" psql -h localhost -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q)
for _ in $(seq 60); do "${PSQL[@]}" -c "select 1 from vault.secrets limit 1" >/dev/null 2>&1 && break; read -rt 1 <> <(:) || true; done
docker exec "$DB" mkdir -p /it
docker cp "$HERE/columns.sql" "$DB:/it/columns.sql"
docker cp "$ROOT/supabase/migrations/20261204000000_meta_chip_guard.sql" "$DB:/it/migration.sql"
ORDERING="$ROOT/supabase/migrations/20261204100000_instance_state_ordering.sql"
[ -f "$ORDERING" ] || ORDERING=/dev/null   # ausente: reproduz o comportamento anterior
docker exec -i "$DB" sh -c 'cat > /it/ordering.sql' < <(cat "$ORDERING")
"${PSQL[@]}" < "$HERE/stubs.sql" >/dev/null
docker run -d --rm --name "$REST" --network "$NET" -p 127.0.0.1:54399:3000 \
  -e PGRST_DB_URI="postgres://authenticator:x@$DB:5432/postgres" -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_JWT_SECRET="$SECRET" public.ecr.aws/supabase/postgrest:v14.15 >/dev/null
for _ in $(seq 60); do curl -sf -o /dev/null http://127.0.0.1:54399/ && break; read -rt 1 <> <(:) || true; done
IT_REST=http://127.0.0.1:54399 IT_SECRET="$SECRET" IT_DB="$DB" \
  deno test --no-check --allow-env --allow-net --allow-run=docker --allow-read --allow-sys "$@" "$HERE/it.test.ts"
