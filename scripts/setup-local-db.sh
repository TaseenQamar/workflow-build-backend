#!/usr/bin/env bash
# Start local PostgreSQL + Redis and prepare workflow_db
set -euo pipefail

export PATH="/usr/local/opt/postgresql@16/bin:/opt/homebrew/opt/postgresql@16/bin:$PATH"

echo "==> Starting PostgreSQL@16"
brew services start postgresql@16 || true
echo "==> Starting Redis"
brew services start redis || true

echo "==> Waiting for Postgres..."
for i in $(seq 1 30); do
  if pg_isready -h localhost -p 5432 >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
pg_isready -h localhost -p 5432

psql -h localhost -U postgres -d postgres <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'workflow') THEN
    CREATE ROLE workflow LOGIN PASSWORD 'workflow_password';
  END IF;
END
$$;
SELECT 'CREATE DATABASE workflow_db OWNER workflow'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'workflow_db')\gexec
GRANT ALL PRIVILEGES ON DATABASE workflow_db TO workflow;
SQL

psql -h localhost -U postgres -d workflow_db -c 'GRANT ALL ON SCHEMA public TO workflow;'

cd "$(dirname "$0")/.."
npx prisma db push
echo "==> Database ready: postgresql://workflow:***@localhost:5432/workflow_db"
redis-cli ping || true
