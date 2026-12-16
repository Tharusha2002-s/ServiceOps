#!/bin/bash
# ==============================================================================
# ServiceOps Enterprise ITSM Platform — AWS EC2 UserData Bootstrap Script
# Target: Ubuntu 22.04 / 24.04 LTS on AWS EC2 (t3.medium recommended)
# ==============================================================================
set -euo pipefail

REPO_URL="${SERVICEOPS_REPO_URL:-https://github.com/Tharusha2002-s/ServiceOps.git}"
INSTALL_DIR="/opt/serviceops"

# 1. System updates & swap safety for t3.small / t3.medium Docker builds
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
apt-get install -y curl git openssl ca-certificates gnupg lsb-release ufw

if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2. Install Docker & Docker Compose Plugin
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
  $(lsb_release -cs) stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null

apt-get update -y
apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
usermod -aG docker ubuntu || true

# 3. Firewall hardening (allow SSH, HTTP, HTTPS only)
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# 4. Clone ServiceOps repository
mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"
if [ ! -d ".git" ]; then
  git clone "$REPO_URL" .
fi

# 5. Generate Cryptographic Production Secrets
if [ ! -f ".env" ]; then
  cp .env.example .env
  JWT_ACCESS=$(openssl rand -hex 32)
  JWT_REFRESH=$(openssl rand -hex 32)
  COOKIE_SECRET=$(openssl rand -hex 32)
  PG_PASS=$(openssl rand -hex 16)
  PUBLIC_IP=$(curl -sf http://169.254.169.254/latest/meta-data/public-ipv4 || echo "localhost")

  sed -i "s|prod_access_secret_serviceops_minimum_32_characters_random_hex|${JWT_ACCESS}|g" .env
  sed -i "s|prod_refresh_secret_serviceops_minimum_32_characters_random_hex|${JWT_REFRESH}|g" .env
  sed -i "s|prod_cookie_signing_secret_serviceops_2026_super_secure|${COOKIE_SECRET}|g" .env
  sed -i "s|postgres123|${PG_PASS}|g" .env
  sed -i "s|FRONTEND_URL=http://localhost|FRONTEND_URL=http://${PUBLIC_IP}|g" .env
  chmod 600 .env
fi

# 6. Build and launch stack behind Nginx reverse proxy
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build

# 7. Setup Daily PostgreSQL Backup Cron (02:00 AM UTC)
mkdir -p "${INSTALL_DIR}/backups/postgres"
CRON_ENTRY="0 2 * * * cd ${INSTALL_DIR} && ./scripts/backup-db.sh >> ${INSTALL_DIR}/backups/backup.log 2>&1"
(crontab -l 2>/dev/null | grep -v "backup-db.sh"; echo "$CRON_ENTRY") | crontab -

echo "[ServiceOps AWS Bootstrap] Successfully initialized and running on EC2!"
