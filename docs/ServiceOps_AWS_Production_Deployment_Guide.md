# ServiceOps — Enterprise AWS Production Deployment Guide

Complete DevOps blueprint for deploying **ServiceOps** on **Amazon Web Services (AWS)** with high availability, encrypted secrets, persistent attachment storage, and automated verification.

---

## 1. Production AWS Architecture (ECS Fargate + ALB + RDS + EFS)

```text
                             [ End Users / Browsers ]
                                        │
                       HTTPS (443) / WSS (Socket.IO)
                                        ▼
                    +---------------------------------------+
                    |   Route 53 + ACM + Application LB     |
                    |        (Public Multi-AZ Subnets)      |
                    +---------------------------------------+
                       │                                 │
      /api/*, /socket.io/*                             /* (UI)
                       ▼                                 ▼
      +--------------------------------+   +--------------------------------+
      |   Backend ECS Fargate Service  |   |  Frontend ECS Fargate Service  |
      |   (NestJS 10 + Prisma + WS)    |◀──|    (Next.js 14 App Router)     |
      |   Private App Subnets (AZ A/B) |   |   Private App Subnets (AZ A/B) |
      +--------------------------------+   +--------------------------------+
              │                │
              ▼                ▼
      +---------------+  +----------------+
      | RDS Postgres  |  |  Amazon EFS    |
      | 16 (Encrypted)|  | (/app/uploads) |
      +---------------+  +----------------+
```

### Key AWS DevOps Safeguards Built-In
- **Same-Origin Cookies & WebSockets:** ALB routes `/api/*` and `/socket.io/*` to the Backend Target Group (with sticky sessions enabled for Socket.IO polling+upgrade) and `/*` to the Frontend Target Group, preserving `HttpOnly; SameSite=Lax` refresh cookies.
- **Persistent Shared Ticket Attachments:** Amazon EFS (encrypted) mounts at `/app/uploads` across all AZs so uploaded files survive task restarts, scaling, and rolling deployments.
- **Encrypted Credentials & TLS:** Database URL, JWT secrets, Cookie secret, initial administrator email/password, and Brevo API keys are stored in AWS Secrets Manager (`ECSTaskExecutionRole` has explicit least-privilege `GetSecretValue` access). The backend stores only the Argon2id password hash in PostgreSQL. RDS PostgreSQL 16 uses encrypted storage and SSL (`sslmode=require`).
- **Administrator Setup:** Configure `ADMIN_EMAIL` and `ADMIN_PASSWORD` before deployment. Startup creates that administrator and required access-control records; it does not create sample operational records or reset an existing admin password.
- **Safe Concurrent Bootstrapping:** `backend/docker-entrypoint.sh` retries database schema synchronization and idempotent access-control initialization, and `backend/src/main.ts` enables graceful `SIGTERM` shutdown hooks.
- **Zero Chicken-and-Egg Bootstrap:** `infra/aws/cloudformation.yml` creates ECR repositories with `DesiredCount=0` first, and `scripts/deploy-aws.sh` builds/pushes `linux/amd64` images and scales the ECS services to steady state.

---

## 2. Option A: One-Command AWS ECS Fargate Deployment

### Prerequisites
- AWS CLI v2 configured (`aws sts get-caller-identity` succeeds)
- Docker with `buildx` (`linux/amd64` build support)

### Deploy
```bash
chmod +x scripts/deploy-aws.sh scripts/verify-deployment.sh
DB_PASSWORD='YourStrongRDSPassword123!' \
ADMIN_EMAIL='admin@yourdomain.com' \
ADMIN_PASSWORD='choose-a-unique-password-of-12-chars-or-more' \
CORS_ORIGIN='https://support.yourdomain.com' \
./scripts/deploy-aws.sh
```

Optional overrides via environment variables:
- `AWS_REGION=us-east-1`
- `ENV_NAME=serviceops-prod`
- `DESIRED_COUNT=2` (for multi-AZ High Availability)
- `CREATE_NAT_GATEWAY=false` (places ECS tasks in public subnets with ALB-only security group to avoid NAT Gateway hourly cost in dev/staging)
- `CERTIFICATE_ARN=arn:aws:acm:...` (enables HTTPS:443 + HTTP->HTTPS 301 redirect)
- `FRONTEND_URL=https://support.yourdomain.com`
- `ADMIN_EMAIL` and `ADMIN_PASSWORD` (required; stored in AWS Secrets Manager)
- `CORS_ORIGIN=https://support.yourdomain.com` (required; exact frontend origin)
- `BREVO_API_KEY=xkeysib-...`

---

## 3. Option B: Cost-Optimized Single EC2 Deployment (Docker Compose + Nginx)

1. Launch an **Ubuntu 22.04 / 24.04 LTS** EC2 instance (`t3.medium`, 30 GiB gp3).
2. Security Group: allow inbound TCP `80`, `443`, and `22` (restricted to your admin IP).
3. Pass [`infra/aws/ec2-user-data.sh`](../infra/aws/ec2-user-data.sh) as **User Data**.
4. SSH into the instance and verify deployment:
   ```bash
   cd /opt/serviceops && sudo ./scripts/verify-deployment.sh
   ```

---

## 4. Automated CI/CD to AWS (GitHub Actions)

- [`ci.yml`](../.github/workflows/ci.yml) runs backend typecheck, Jest unit tests, Supertest E2E + OWASP checks, and frontend typecheck/lint/build on every push/PR.
- [`aws-deploy.yml`](../.github/workflows/aws-deploy.yml) runs on manual trigger (`workflow_dispatch`) or pushes to `main`/`master` when repository variable `AWS_DEPLOY_ENABLED=true` is set.
- Configure either GitHub OIDC (`secrets.AWS_ROLE_ARN`) or IAM credentials (`secrets.AWS_ACCESS_KEY_ID` + `secrets.AWS_SECRET_ACCESS_KEY`), plus optional `secrets.EC2_HOST` and `secrets.EC2_SSH_KEY` if targeting EC2.

---

## 5. Health Probes & Observability

- **ALB Liveness Target:** `GET /api/v1/health/liveness` &rarr; HTTP 200 `{ "status": "OK" }`
- **Database Readiness Probe:** `GET /api/v1/health/readiness` &rarr; HTTP 200 `{ "status": "READY" }` (returns HTTP 503 if DB unreachable)
- **Full Health Summary:** `GET /api/v1/health` &rarr; `{ "status": "UP", ... }`
- **CloudWatch Logs & Alarms:** Streams to `/ecs/serviceops-prod` with pre-configured ALB 5XX and RDS CPU alarms.
- **Post-Deploy Verification:** `./scripts/verify-deployment.sh --url https://your-alb-or-domain`
