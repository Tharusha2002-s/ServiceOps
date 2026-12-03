# ServiceOps — Cloud Deployment & Operations Guide (Vercel + Render)

This guide covers deploying and operating the **ServiceOps Enterprise IT Service Management Platform** using **Vercel** (Next.js frontend) and **Render** (NestJS backend API + Managed PostgreSQL).

---

## 1. Architecture Overview

```text
                           [ End Users / Browsers ]
                                      │
          ┌───────────────────────────┴───────────────────────────┐
          │ HTTPS (UI + Same-Origin /api/v1/*)                    │ WSS (Socket.IO Real-Time)
          ▼                                                       ▼
+------------------------------------+             +------------------------------------+
|       Vercel Edge / Next.js        | /api/v1/*   |         Render Web Service         |
|          (`frontend/`)             |────────────▶|        (`serviceops-backend`)      |
|  - App Router UI                   |  Rewrite    |  - NestJS 10 REST API              |
|  - Same-origin auth cookies        |             |  - Socket.IO Gateway               |
+------------------------------------+             |  - SLA Interval Scheduler          |
                                                   +------------------------------------+
                                                              │               │
                                    PostgreSQL 16 (SSL)       │               │ HTTPS REST
                                                              ▼               ▼
                                                   +------------------+  +------------------+
                                                   | Render Postgres  |  |  Brevo Email API |
                                                   | (`serviceops-db`)|  | (Notifications)  |
                                                   +------------------+  +------------------+
```

### Why Vercel + Render?
- **Same-origin API cookies:** [`frontend/next.config.js`](frontend/next.config.js) rewrites `/api/v1/:path*` to `BACKEND_INTERNAL_URL`, so login, logout, and refresh requests stay same-origin on your Vercel domain and preserve `HttpOnly; SameSite=Lax; Secure` refresh cookies across browsers.
- **Persistent backend features:** Render runs the NestJS API as a persistent Node service (`runtime: node` via [`render.yaml`](render.yaml)), keeping Socket.IO connections, SLA background timers (`@nestjs/schedule`), and database pooling working without serverless timeout limits.

---

## 2. Step-by-Step Deployment

### Step 1: Push Your Latest Code to GitHub
Make sure your local branch changes (including `render.yaml` and `frontend/vercel.json`) are committed and pushed to `origin main`.

### Step 2: Deploy Backend + PostgreSQL on Render
1. Open the [Render Dashboard](https://dashboard.render.com/) and click **New +** &rarr; **Blueprint**.
2. Connect your GitHub repository (`ServiceOps`) — Render reads [`render.yaml`](render.yaml) automatically.
3. Review the resources created by the Blueprint:
   - **`serviceops-db`**: Managed PostgreSQL 16 database (`serviceops_db`).
   - **`serviceops-backend`**: Node 20 Web Service with root directory `backend`, build command `npm install --include=dev && npx prisma generate && npm run build`, health check `/api/v1/health/liveness`, and start command `node node_modules/prisma/build/index.js db push --skip-generate && node dist/prisma/seed.js && node dist/src/main.js`.
4. During the initial Blueprint setup prompt, leave `FRONTEND_URL` and optional Brevo variables (`BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `ADMIN_NOTIFICATION_EMAIL`) blank for now (or fill Brevo values if you already have them) and click **Apply**.
5. Once `serviceops-backend` finishes building and turns **Live**, copy its public HTTPS URL (for example, `https://serviceops-backend.onrender.com`).

> [!NOTE]
> Verify your backend health probe right away by opening `https://<your-render-service>.onrender.com/api/v1/health/liveness` — it should return `{ "status": "ok" }`.

### Step 3: Deploy Frontend on Vercel
1. Open the [Vercel Dashboard](https://vercel.com/new) and import your `ServiceOps` GitHub repository.
2. Under **Configure Project**:
   - **Framework Preset:** `Next.js`
   - **Root Directory:** `frontend` (click **Edit** and select `frontend`)
3. Add these **Environment Variables** before clicking **Deploy**:

| Name | Value | Notes |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_API_URL` | `/api/v1` | Keeps auth cookies same-origin through Vercel rewrites |
| `BACKEND_INTERNAL_URL` | `https://<your-render-service>.onrender.com` | Destination for Next.js `/api/v1/:path*` rewrites (no trailing slash) |
| `NEXT_PUBLIC_WS_URL` | `https://<your-render-service>.onrender.com` | Direct browser WebSocket URL for live dashboard & ticket updates |

4. Click **Deploy** and copy your live Vercel URL (for example, `https://serviceops.vercel.app`).

> [!IMPORTANT]
> Next.js reads `BACKEND_INTERNAL_URL` during `next build` to generate rewrite routes. Whenever you change `BACKEND_INTERNAL_URL` or `NEXT_PUBLIC_*` in Vercel, trigger a **Redeploy** so the updated environment values are compiled into the deployment.

### Step 4: Finalize Render Environment Settings
1. Open **Render Dashboard** &rarr; **`serviceops-backend`** &rarr; **Environment**.
2. Set `FRONTEND_URL` to your Vercel URL (e.g., `https://serviceops.vercel.app`) so password-reset links, approval links, and email logos resolve correctly.
3. Optionally restrict `CORS_ORIGIN` from `*` to your exact Vercel domain (e.g., `https://serviceops.vercel.app`, or comma-separated origins if you attach a custom domain).
4. If using transactional emails, set `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, and `ADMIN_NOTIFICATION_EMAIL`.
5. Save changes (Render restarts the backend automatically).

---

## 3. Environment Reference

### Backend (`serviceops-backend` on Render)
- `DATABASE_URL` — Injected automatically from `serviceops-db` via `render.yaml`.
- `NODE_ENV` — `production`
- `COOKIE_SECURE` — `true` (issues `Secure` refresh cookies behind Render's TLS proxy)
- `REDIS_ENABLED` — `false` (uses built-in in-process async email queue fallback cleanly when no Redis instance is attached)
- `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `COOKIE_SECRET` — Auto-generated 256-bit secrets in `render.yaml`
- `CORS_ORIGIN` — `*` initially, or comma-separated allowed frontend origins
- `FRONTEND_URL` — Public Vercel frontend URL (for email links)

### Frontend (`frontend` on Vercel)
- `NEXT_PUBLIC_API_URL=/api/v1`
- `BACKEND_INTERNAL_URL=https://<your-render-service>.onrender.com`
- `NEXT_PUBLIC_WS_URL=https://<your-render-service>.onrender.com`

---

## 4. Monitoring, Health Probes & Verification

- **Liveness Probe:** `GET https://<your-render-service>.onrender.com/api/v1/health/liveness`
- **Database Readiness:** `GET https://<your-render-service>.onrender.com/api/v1/health` (or `https://<your-vercel-domain>/api/v1/health`)
- **Cryptographic Audit Verification:** `GET https://<your-vercel-domain>/api/v1/audit/verify` (authenticated admin request)
- **API Docs (Swagger):** `https://<your-render-service>.onrender.com/docs`

---

## 5. Free-Tier Operational Notes & Backups

- **Cold Starts:** Render's `free` web service plan spins down after 15 minutes of inactivity; the first request after idle takes ~30–50 seconds to wake up.
- **Free Database Retention:** Render's `free` PostgreSQL plan expires 30 days after creation. Upgrade `serviceops-db` to a paid Starter/Basic plan before production retention limits apply.
- **File Uploads:** Render free-tier containers use an ephemeral filesystem (`backend/uploads` clears across restarts/redeploys). Attach a persistent Render Disk (requires a paid web plan) if ticket attachments must survive container rebuilds.
- **Database Backup / Restore Scripts:** Local/manual PostgreSQL dumps can also be managed with [`scripts/backup-db.sh`](scripts/backup-db.sh) and [`scripts/restore-db.sh`](scripts/restore-db.sh).

---

## 6. Bootstrap Administrator Accounts

When `dist/prisma/seed.js` starts against a database with zero System Administrator accounts, it creates two initial bootstrap accounts:

| Role | Email | Password | Action Required |
| :--- | :--- | :--- | :--- |
| **System Administrator** | `admin@serviceops.com` | `Admin@123` | Log in and change password in production |
| **System Administrator** | `admin@serviceops.local` | `Password@123` | Change password or deactivate if unused |
