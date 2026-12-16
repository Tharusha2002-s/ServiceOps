#!/usr/bin/env bash
# ==============================================================================
# ServiceOps Production Post-Deployment DevOps Verification Suite
# Supports both local/EC2 Docker Compose (--local) and remote AWS ALB/URL (--url)
# Usage:
#   ./scripts/verify-deployment.sh
#   ./scripts/verify-deployment.sh --url https://serviceops.example.com
# ==============================================================================
set -u

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

TARGET_URL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --url)
      TARGET_URL="${2%/}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

PASSED=0
FAILED=0
TOTAL=0

check_result() {
  local test_name="$1"
  local status="$2"
  local details="${3:-}"
  TOTAL=$((TOTAL + 1))
  if [ "$status" -eq 0 ]; then
    PASSED=$((PASSED + 1))
    echo -e "  [${GREEN} PASS ${NC}] ${BOLD}${test_name}${NC} ${details}"
  else
    FAILED=$((FAILED + 1))
    echo -e "  [${RED} FAIL ${NC}] ${BOLD}${test_name}${NC} ${details}"
  fi
}

echo -e "\n${CYAN}==============================================================================${NC}"
echo -e "${CYAN}${BOLD}       ServiceOps Production AWS DevOps Health & Connectivity Audit           ${NC}"
echo -e "${CYAN}==============================================================================${NC}\n"

if [ -n "$TARGET_URL" ]; then
  echo -e "${YELLOW}─── Remote AWS Endpoint Verification (${TARGET_URL}) ─────────────────────────${NC}"

  LIVENESS_CODE=$(curl -s -o /dev/null -w "%{http_code}" "${TARGET_URL}/api/v1/health/liveness" 2>/dev/null || echo "000")
  [ "$LIVENESS_CODE" = "200" ] && check_result "ALB/Ingress Liveness Probe" 0 "(HTTP 200 OK)" || check_result "ALB/Ingress Liveness Probe" 1 "(HTTP ${LIVENESS_CODE})"

  READINESS_CODE=$(curl -s -o /dev/null -w "%{http_code}" "${TARGET_URL}/api/v1/health/readiness" 2>/dev/null || echo "000")
  [ "$READINESS_CODE" = "200" ] && check_result "Database Readiness Probe" 0 "(HTTP 200 READY)" || check_result "Database Readiness Probe" 1 "(HTTP ${READINESS_CODE})"

  DB_HEALTH=$(curl -s "${TARGET_URL}/api/v1/health" 2>/dev/null || echo "")
  if echo "$DB_HEALTH" | grep -qi '"status":"UP"'; then
    check_result "Backend-to-PostgreSQL Health" 0 "Active & Verified via /api/v1/health"
  else
    check_result "Backend-to-PostgreSQL Health" 1 "Unexpected payload: ${DB_HEALTH}"
  fi

  UI_CODE=$(curl -s -o /dev/null -w "%{http_code}" "${TARGET_URL}/" 2>/dev/null || echo "000")
  if [ "$UI_CODE" = "200" ] || [ "$UI_CODE" = "307" ] || [ "$UI_CODE" = "308" ]; then
    check_result "Frontend Web UI" 0 "(HTTP ${UI_CODE})"
  else
    check_result "Frontend Web UI" 1 "(HTTP ${UI_CODE})"
  fi

  OUTAGE_CODE=$(curl -s -o /dev/null -w "%{http_code}" "${TARGET_URL}/api/v1/incidents/active-outage" 2>/dev/null || echo "000")
  [ "$OUTAGE_CODE" = "200" ] && check_result "Public Outage Feed" 0 "(HTTP 200 OK)" || check_result "Public Outage Feed" 1 "(HTTP ${OUTAGE_CODE})"
else
  # ------------------------------------------------------------------------------
  # 1. CONTAINER INTEGRITY CHECK
  # ------------------------------------------------------------------------------
  echo -e "${YELLOW}─── 1. Docker Containers Status ──────────────────────────────────────────────${NC}"

  for container in serviceops-postgres serviceops-redis serviceops-backend serviceops-frontend serviceops-nginx; do
    if docker ps --format '{{.Names}}' | grep -q "^${container}$"; then
      STATUS=$(docker inspect --format='{{.State.Status}}' "$container")
      check_result "Container: ${container}" 0 "(${STATUS})"
    else
      check_result "Container: ${container}" 1 "(Not Running)"
    fi
  done

  # ------------------------------------------------------------------------------
  # 2. DATABASE & REDIS CONNECTIVITY
  # ------------------------------------------------------------------------------
  echo -e "\n${YELLOW}─── 2. Data & Cache Layer Connectivity ───────────────────────────────────────${NC}"

  if docker exec serviceops-postgres pg_isready -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-serviceops_db}" >/dev/null 2>&1; then
    check_result "PostgreSQL 16 Connection" 0 "Ready & Accepting Queries on port 5432"
  else
    check_result "PostgreSQL 16 Connection" 1 "Database port unreachable or not accepting queries"
  fi

  if docker exec serviceops-redis redis-cli ping 2>/dev/null | grep -q "PONG"; then
    check_result "Redis 7 In-Memory Cache" 0 "Responding with PONG on port 6379"
  else
    check_result "Redis 7 In-Memory Cache" 1 "Redis broker not responding"
  fi

  # ------------------------------------------------------------------------------
  # 3. BACKEND API ENGINE HEALTH
  # ------------------------------------------------------------------------------
  echo -e "\n${YELLOW}─── 3. Backend API Engine & Database Connection ──────────────────────────────${NC}"

  LIVENESS_CODE=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4000/api/v1/health/liveness 2>/dev/null || echo "000")
  [ "$LIVENESS_CODE" = "200" ] && check_result "Backend Liveness Probe" 0 "(HTTP 200 OK)" || check_result "Backend Liveness Probe" 1 "(HTTP ${LIVENESS_CODE})"

  READINESS_CODE=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4000/api/v1/health/readiness 2>/dev/null || echo "000")
  [ "$READINESS_CODE" = "200" ] && check_result "Backend Readiness Probe" 0 "(HTTP 200 READY)" || check_result "Backend Readiness Probe" 1 "(HTTP ${READINESS_CODE})"

  DB_HEALTH=$(curl -s http://localhost:4000/api/v1/health 2>/dev/null || echo "")
  if echo "$DB_HEALTH" | grep -qi '"status":"UP"'; then
    check_result "Backend-to-PostgreSQL Link" 0 "Active & Verified via /api/v1/health"
  else
    check_result "Backend-to-PostgreSQL Link" 1 "Health check endpoint failed"
  fi

  # ------------------------------------------------------------------------------
  # 4. NGINX REVERSE PROXY & INGRESS ROUTING
  # ------------------------------------------------------------------------------
  echo -e "\n${YELLOW}─── 4. Nginx Reverse Proxy & Ingress Routing ─────────────────────────────────${NC}"

  NGINX_API_CODE=$(curl -s -o /dev/null -w "%{http_code}" http://localhost/api/v1/health/liveness 2>/dev/null || echo "000")
  [ "$NGINX_API_CODE" = "200" ] && check_result "Nginx API Reverse Proxy" 0 "Port 80 -> Backend:4000 Routing Functional" || check_result "Nginx API Reverse Proxy" 1 "Port 80 -> Backend:4000 Failed (HTTP ${NGINX_API_CODE})"

  NGINX_UI_CODE=$(curl -s -o /dev/null -w "%{http_code}" http://localhost/ 2>/dev/null || echo "000")
  if [ "$NGINX_UI_CODE" = "200" ] || [ "$NGINX_UI_CODE" = "307" ] || [ "$NGINX_UI_CODE" = "308" ]; then
    check_result "Nginx Frontend Web Proxy" 0 "Port 80 -> Frontend:3000 Serving Next.js (HTTP ${NGINX_UI_CODE})"
  else
    check_result "Nginx Frontend Web Proxy" 1 "Port 80 -> Frontend:3000 Failed (HTTP ${NGINX_UI_CODE})"
  fi

  # ------------------------------------------------------------------------------
  # 5. INITIAL ADMINISTRATOR & AUTHENTICATION READINESS
  # ------------------------------------------------------------------------------
  echo -e "\n${YELLOW}─── 5. User Database & Identity Records ──────────────────────────────────────${NC}"

  ADMIN_COUNT=$(docker exec serviceops-backend node -e "
  const { PrismaClient } = require('@prisma/client');
  const p = new PrismaClient();
  p.user.count({ where: { userRoles: { some: { role: { name: 'SYSTEM_ADMINISTRATOR' } } } } }).then(c => { console.log(c); process.exit(0); }).catch(() => { console.log(-1); process.exit(0); });
  " 2>/dev/null | tr -d '\r\n')

  if [ "${ADMIN_COUNT:-0}" -gt 0 ] 2>/dev/null; then
    check_result "Administrator Account Status" 0 "Verified (${ADMIN_COUNT} administrator account(s) found in database)"
  else
    check_result "Administrator Account Status" 1 "No administrator found. Check ADMIN_EMAIL and backend startup logs."
  fi
fi

# ------------------------------------------------------------------------------
# FINAL AUDIT SUMMARY
# ------------------------------------------------------------------------------
echo -e "\n${CYAN}==============================================================================${NC}"
if [ "$FAILED" -eq 0 ]; then
  echo -e "${GREEN}${BOLD}  AUDIT RESULT: 100% HEALTHY (${PASSED}/${TOTAL} Checks Passed)                     ${NC}"
  echo -e "${CYAN}==============================================================================${NC}"
  exit 0
else
  echo -e "${RED}${BOLD}  AUDIT RESULT: ${FAILED} ISSUES DETECTED (${PASSED}/${TOTAL} Passed)                    ${NC}"
  echo -e "${CYAN}==============================================================================${NC}"
  exit 1
fi
