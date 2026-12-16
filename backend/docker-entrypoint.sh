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

# 2. Synchronize the Prisma schema when explicitly enabled.
if [ "${RUN_DB_INIT:-true}" = "true" ]; then
  echo "[ServiceOps Entrypoint] Synchronizing Prisma database schema..."
  ATTEMPT=1
  until node node_modules/prisma/build/index.js db push --skip-generate; do
    if [ "$ATTEMPT" -ge 3 ]; then
      echo "[ServiceOps Entrypoint] Error: Prisma schema push failed after 3 attempts!" >&2
      exit 1
    fi
    ATTEMPT=$((ATTEMPT + 1))
    echo "[ServiceOps Entrypoint] Schema sync contention — retrying in 3s (attempt ${ATTEMPT}/3)..."
    sleep 3
  done

fi

# 3. Initialize required RBAC metadata and the configured administrator (idempotent).
echo "[ServiceOps Entrypoint] Initializing administrator account and required access-control records..."
if [ -f "dist/prisma/bootstrap-admin.js" ]; then
  BOOTSTRAP_ATTEMPT=1
  until node dist/prisma/bootstrap-admin.js; do
    if [ "$BOOTSTRAP_ATTEMPT" -ge 3 ]; then
      echo "[ServiceOps Entrypoint] Error: Administrator initialization failed after 3 attempts!" >&2
      exit 1
    fi
    BOOTSTRAP_ATTEMPT=$((BOOTSTRAP_ATTEMPT + 1))
    echo "[ServiceOps Entrypoint] Initialization contention — retrying in 3s (attempt ${BOOTSTRAP_ATTEMPT}/3)..."
    sleep 3
  done
else
  echo "[ServiceOps Entrypoint] Error: dist/prisma/bootstrap-admin.js not found!" >&2
  exit 1
fi

echo "========================================================"
echo "    ServiceOps Engine Ready — Launching Server         "
echo "========================================================"

if [ "$1" = "node" ] && [ "$2" = "dist/main" ] && [ ! -f "dist/main.js" ] && [ -f "dist/src/main.js" ]; then
  set -- node dist/src/main.js
fi

exec "$@"
