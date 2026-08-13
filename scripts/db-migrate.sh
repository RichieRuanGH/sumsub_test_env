#!/usr/bin/env bash
# Apply pending SQL files from docker/migrations/ to the compose postgres service.
# Tracks applied files in schema_migrations so each file runs at most once.
#
# Usage (repo root or /opt/app on EC2):
#   ./scripts/db-migrate.sh
#
# Convention for future schema changes:
#   1. Add docker/migrations/NNN_description.sql  (next number after the latest)
#   2. Prefer idempotent DDL (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS)
#   3. Commit + push dev → CI deploy runs this script automatically
#
# Fresh empty volumes still also load top-level docker/init*.sql via
# docker-entrypoint-initdb.d; this runner is for upgrades on existing DBs.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MIG_DIR="${MIG_DIR:-$ROOT/docker/migrations}"
COMPOSE_DIR="${COMPOSE_DIR:-$ROOT}"
PG_SERVICE="${PG_SERVICE:-postgres}"
PG_USER="${PG_USER:-sumsub_user}"
PG_DB="${PG_DB:-sumsub_testdb}"

cd "$COMPOSE_DIR"

if [ ! -d "$MIG_DIR" ]; then
  echo "error: migrations dir not found: $MIG_DIR" >&2
  exit 1
fi

psql_c() {
  docker compose exec -T "$PG_SERVICE" \
    psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 "$@"
}

echo "==> waiting for postgres ($PG_SERVICE)..."
for i in $(seq 1 30); do
  if docker compose exec -T "$PG_SERVICE" pg_isready -U "$PG_USER" -d "$PG_DB" >/dev/null 2>&1; then
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "error: postgres not ready" >&2
    exit 1
  fi
  sleep 2
done

echo "==> ensuring schema_migrations table"
psql_c <<'SQL'
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename   TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
SQL

shopt -s nullglob
files=("$MIG_DIR"/*.sql)
if [ ${#files[@]} -eq 0 ]; then
  echo "==> no migration files in $MIG_DIR"
  exit 0
fi

applied=0
skipped=0
for f in $(printf '%s\n' "${files[@]}" | sort); do
  name="$(basename "$f")"
  already="$(psql_c -tAc "SELECT 1 FROM schema_migrations WHERE filename = '${name//\'/\'\'}'" | tr -d '[:space:]')"
  if [ "$already" = "1" ]; then
    echo "skip  $name"
    skipped=$((skipped + 1))
    continue
  fi

  echo "apply $name"
  # Apply file then record — if SQL fails, filename is not recorded and CI fails.
  psql_c < "$f"
  psql_c -c "INSERT INTO schema_migrations (filename) VALUES ('${name//\'/\'\'}');"
  applied=$((applied + 1))
done

echo "==> done: applied=$applied skipped=$skipped"
