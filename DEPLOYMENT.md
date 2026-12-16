# ServiceOps Deployment Guide

The maintained production path is AWS ECS Fargate with RDS PostgreSQL, EFS, and an Application Load Balancer. For a self-managed install, use Docker Compose. The previous Vercel + Render walkthrough has been removed because this repository no longer contains `render.yaml`.

See the detailed AWS guide in [`docs/ServiceOps_AWS_Production_Deployment_Guide.md`](docs/ServiceOps_AWS_Production_Deployment_Guide.md).

## Administrator account

Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` as deployment secrets before starting the backend. The backend creates one administrator account on first startup and stores the password as an Argon2id hash. It does not print the password or reset it on subsequent restarts. The initializer also creates the role and permission records required by authentication. It does not insert sample users, tickets, categories, or SLA policies.

For AWS deployments, `scripts/deploy-aws.sh` accepts those variables and writes them to AWS Secrets Manager through CloudFormation. For Docker Compose, put them in the local `.env` file. Use a unique password of at least 12 characters.

## Docker Compose

1. Copy `.env.example` to `.env`.
2. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD`; replace database and JWT/cookie secrets with unique production values.
3. Configure `CORS_ORIGIN`, `FRONTEND_URL`, and TLS termination for the deployment domain.
4. Start the stack with `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`.
5. Check `https://<domain>/api/v1/health/liveness` and `https://<domain>/api/v1/health/readiness`.

The backend currently synchronizes its Prisma schema with `prisma db push` when `RUN_DB_INIT=true` (the default). There is no checked-in `prisma/migrations` history yet, so schema upgrades are not fully controlled. Back up the database before deploying schema changes. `RUN_DB_INIT=false` skips schema synchronization and should only be used after applying the matching schema separately. Do not expose PostgreSQL or Redis directly to the public internet.

## Environment variables

### Required for the backend

- `DATABASE_URL`
- `JWT_ACCESS_SECRET`
- `JWT_REFRESH_SECRET`
- `COOKIE_SECRET`
- `ADMIN_EMAIL`
- `ADMIN_PASSWORD`

### Deployment-dependent

- `CORS_ORIGIN`: exact frontend origin(s), not `*` for a public production deployment.
- `FRONTEND_URL`: public frontend origin for email links.
- `COOKIE_SECURE=true` when serving HTTPS.
- `REDIS_ENABLED`, `REDIS_HOST`, and `REDIS_PASSWORD` if Redis is enabled.
- `BREVO_API_KEY` and sender settings if transactional email is required.

## Deployment readiness notes

- Do not run `prisma/seed.ts` in production. It is a development/test fixture script and refuses `NODE_ENV=production`.
- Keep administrator secrets in the deployment secret manager; changing the secret value later does not change the existing database password. Use the application's password reset/change flow to rotate it.
- Configure database backups and test a restore before handling production data. Persistent uploads require EFS or an equivalent persistent volume.
- The repository's CI workflows run tests and builds; deployment still requires valid AWS credentials, account resources, domain/TLS configuration, and populated deployment secrets.
