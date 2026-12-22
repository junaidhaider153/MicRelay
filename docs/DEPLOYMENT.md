# Deployment Guide — MicRelay (MVP, Single Service)

**Document Version:** 1.5 | **Date:** 2026-12-23 | **Ticket:** T2.6 | **Decision:** ADR-016, ADR-017, ADR-028

One persistent Node process serves `/api/*`, `/socket.io/*`, and the built SPA from the same origin, backed by managed PostgreSQL and LiveKit Cloud. The primary free/trial target is **Netlify Server** (`netlify.toml` + `netlify/server/index.mjs`, ADR-028), while the root `Dockerfile` remains the container fallback for always-on VPS / Railway / Render deployments.

## 1. Hosting Options (re-check pricing & Early Access limits before live events)

| Option | Cost | Behavior | Use for |
| :--- | :--- | :--- | :--- |
| **Netlify Server (Free)** | $0 (300 credits/mo) | CDN serves `apps/web/dist`; 1 `small` instance (`fra` or `cmh`, 32 concurrent HTTP reqs); 30-min connection cap; 8 h instance recycle; 5-min idle sleep | Demos, pilot trials, small sessions (re-check GA limits after 7 Jan 2027) |
| **Railway Hobby / Render Starter / small VPS (Docker)** | ≈ $5–7/mo | Always on, no 30-min socket recycle or 5-min sleep | **Any mission-critical live event** |
| Vercel / Netlify serverless Functions for the API | — | **Do not use**: no persistent Socket.IO / shared in-memory state | Never for `apps/api` |

**Database choices (both work with Prisma 7 + `@prisma/adapter-pg` + partial unique indexes):**
- **Neon Free Postgres:** Use the **direct** connection string (`?sslmode=require`). Autosuspends when idle (~5 min) and **auto-wakes automatically** on the first SQL query (~0.5–2 s).
- **Supabase Free Postgres:** Use the **IPv4 Session Pooler** connection string (`aws-0-<region>.pooler.supabase.com:5432`, `?sslmode=require`). Do **not** use the Transaction Pooler (`6543`, breaks `prisma migrate deploy`) or the IPv6-only Direct host (`db.<ref>.supabase.co:5432`) on IPv4-only hosts. Note: Supabase Free **pauses after 7 days of inactivity** and requires a manual Dashboard restore before an event or deploy.

## 2. Environment Variables (set in the platform dashboard — same names as `.env.example`)
`NODE_ENV=production`, `SERVE_WEB=true`, `TRUST_PROXY=0` *(verify real visitor `req.ip` across two networks first, then adjust to the exact proxy hop count, typically `1`)*, `PUBLIC_APP_URL=https://<your-site>`, `DATABASE_URL` (Neon **direct** URL or Supabase **Session Pooler port 5432** URL), `SESSION_JWT_SECRET`, `INVITE_HMAC_SECRET` (each `openssl rand -hex 32`), `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_WEBHOOKS_ENABLED=true` *(after adding the LiveKit webhook URL in Step 3)*, `MAX_REMOTE_LISTENERS_PER_ROOM=25` *(set `0` to disable remote listeners for PA-only events)*, `LOG_LEVEL=info`. Never put secrets in the web bundle or any `VITE_*` variable.

## 3. Netlify Server Deployment Steps (ADR-028)
1. **Provision Database:** Create a Neon project (copy direct URL) or Supabase project (copy **Session Pooler port 5432** URL). Export any data needed from Railway before its trial expires.
2. **Connect Repository to Netlify:** Netlify automatically reads `netlify.toml` (`[build]`, `[context.production]` with `prisma migrate deploy`, `[server]` with `region = "fra"`, `size = "small"`, `includedFiles = ["configs/**", "apps/web/dist/**"]`, and mirrored `[[headers]]` CSP) and `netlify/server/index.mjs`.
3. **Configure Secrets & LiveKit Webhook:** Set all Section 2 env vars in Netlify site settings. In LiveKit Cloud → project → Webhooks, point the webhook URL to `https://<your-site>/api/v1/webhooks/livekit` (signed with the same LiveKit API key/secret) and set `LIVEKIT_WEBHOOKS_ENABLED=true`.
4. **Calibrate `TRUST_PROXY`:** Start with `TRUST_PROXY=0`, verify `req.ip` from two distinct networks, then set `TRUST_PROXY` to the exact hop count so per-IP rate limits see real client IPs.
5. **Run Acceptance Verification (keep Railway live until all pass):**
   - `GET /api/v1/health` reports `databaseConfigured: true`, `databaseConnected: true`, `livekitConfigured: true`; hard-refreshing `/join/<code>` serves the SPA cleanly.
   - Response headers on `/` and `/join/<code>` include `Content-Security-Policy` (allowing `ws: wss: https:` and Google Fonts).
   - Two physical phones on cellular join, speak, and are muted/cut; LiveKit webhook events arrive cleanly.
   - A client held open past Netlify's 30-minute connection limit reconnects and reconciles state via `room:snapshot`.
   - After a redeploy, boot recovery (`reaperService.boot()` + `socketGateway.reconcileBootPresence()`) leaves zero active speakers and resets stale presence.
   - Repeat a load test (`tests/load/control_plane_200.js`) at your expected audience size.

## 4. Pre-Event Checklist (30 minutes before)
- Open `/api/v1/health` (wakes a sleeping free instance and verifies DB — especially important if using Supabase Free after idle days).
- Host laptop: wired network, plugged in, sleep disabled, own browser window, Memory Saver exclusion, *Start Audio Engine*, test tone through the PA, VU meter moves.
- Projector link opened on the second display; QR scannable from the back row.
- Two phones (Android + iPhone) complete join → approve → speak → cut (plus in-room echo check if enabling Host Talkback).
- Physical mixer mute within reach (software is not the only safety).
- LiveKit Cloud Build plan: 5,000 participant-minutes/month and 100 concurrent participants; verify `MAX_REMOTE_LISTENERS_PER_ROOM` fits your budget before large events.

## 5. Rollback & Container Fallback
Keep the previous deploy (or Railway while migrating) for instant rollback. Migrations are forward-only and additive during the MVP. Deploying while a speaker is live ends their turn (`SERVER_RECOVERY`) — **never deploy during an event**. The root `Dockerfile` remains verified for single-container deploys on Railway Hobby, Render Starter, Fly.io, or a VPS.

## 6. Later (Phase 4)
`docker-compose.prod.yml` on a VPS with Caddy/Nginx TLS, self-hosted LiveKit (open `50000-60000/UDP`, `7881/TCP`, `5349/TCP`, pin the image tag), nightly `pg_dump`, restore drill (T4.3–T4.4).
