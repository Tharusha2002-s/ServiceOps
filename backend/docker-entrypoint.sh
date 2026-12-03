#!/bin/sh
set -e

echo "========================================================"
echo "    ServiceOps Enterprise ITSM Engine — Initializing   "
echo "========================================================"

# 1. Wait for PostgreSQL readiness (supports DATABASE_URL host/port parsing or DB_HOST/DB_PORT)
RESOLVED_DB_HOST="${DB_HOST:-postgres}"
RESOLVED_DB_PORT="${DB_PORT:-5432}"

if [ -n "${DATABASE_URL:-}" ]; then
  PARSED_HOST=$(node -e "try { const u = new URL(process.env.DATABASE_URL); if (u.hostname) console.log(u.hostname); } catch {}")
  PARSED_PORT=$(node -e "try { const u = new URL(process.env.DATABASE_URL); if (u.port) console.log(u.port); } catch {}")
  if [ -n "${PARSED_HOST}" ]; then RESOLVED_DB_HOST="${PARSED_HOST}"; fi
  if [ -n "${PARSED_PORT}" ]; then RESOLVED_DB_PORT="${PARSED_PORT}"; fi
fi

echo "[ServiceOps Entrypoint] Waiting for PostgreSQL at ${RESOLVED_DB_HOST}:${RESOLVED_DB_PORT}..."
until nc -z -w5 "${RESOLVED_DB_HOST}" "${RESOLVED_DB_PORT}" 2>/dev/null || \
      node -e "
        const net = require('net');
        const client = new net.Socket();
        client.connect(Number('${RESOLVED_DB_PORT}'), '${RESOLVED_DB_HOST}', () => {
          client.end();
          process.exit(0);
        });
        client.on('error', () => process.exit(1));
      " 2>/dev/null; do
  echo "[ServiceOps Entrypoint] PostgreSQL is unavailable — waiting 2 seconds..."
  sleep 2
done
echo "[ServiceOps Entrypoint] PostgreSQL is ready!"

# 2. Synchronize database schema via local Prisma CLI (no internet/npx download required)
echo "[ServiceOps Entrypoint] Synchronizing Prisma database schema..."
node node_modules/prisma/build/index.js db push --skip-generate

# 3. Run idempotent bootstrap seed (ensures roles, permissions, categories, SLA policies & admin exist without wiping real data)
echo "[ServiceOps Entrypoint] Verifying bootstrap roles, permissions, categories & SLA policies..."
if [ -f "dist/prisma/seed.js" ]; then
  node dist/prisma/seed.js
else
  echo "[ServiceOps Entrypoint] Error: dist/prisma/seed.js not found!" >&2
  exit 1
fi

echo "========================================================"
echo "    ServiceOps Engine Ready — Launching Server         "
echo "========================================================"

if [ "$1" = "node" ] && [ "$2" = "dist/main" ] && [ ! -f "dist/main.js" ] && [ -f "dist/src/main.js" ]; then
  set -- node dist/src/main.js
fi

exec "$@"
