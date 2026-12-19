# Deployment Guide — MicRelay (MVP, Single Service)

**Document Version:** 1.3 | **Date:** 2026-12-18 | **Ticket:** T2.6 | **Decision:** ADR-016, ADR-017

One Node process serves `/api/*`, `/socket.io/*` and the built SPA from the same origin, in front of a managed Postgres and LiveKit Cloud. The `Dockerfile` in the repo root is a **draft** — verify it at T2.6 (first real build).

## 1. Hosting Options (free-tier facts checked 18 Dec 2026; re-check pricing before relying on them)

| Option | Cost | Behavior | Use for |
| :--- | :--- | :--- | :--- |
| **Render free web service** | $0 | Sleeps after ~15 min without traffic; ~1 min cold start; restarts drop WebSockets | Demos/judging if you wake it first |
| **Render Starter / small VPS (e.g. Hetzner CX-class + Docker)** | ≈ $5–7/mo | Always on | **Any real event** |
| Fly.io / Railway | small paid or trial credit | Always on while credit lasts | Alternatives |
| Vercel/Netlify serverless for the API | — | **Do not use**: no persistent WebSockets | Never for `apps/api` |

Pick the region closest to your venue/audience (for South Asia: Singapore, Mumbai or Frankfurt, whichever your host offers). LiveKit Cloud routes media via its own edge.

**Database:** Neon free Postgres (autosuspends when idle — first query after idle is slower; the reaper does not poll while idle). Render's free Postgres expires after 30 days; do not use it for anything you keep.

## 2. Environment Variables (set in the platform dashboard — same names as `.env.example`)
`NODE_ENV=production`, `SERVE_WEB=true`, `TRUST_PROXY=1`, `PUBLIC_APP_URL=https://<your-app-domain>`, `DATABASE_URL` (Neon **direct** URL), `SESSION_JWT_SECRET`, `INVITE_HMAC_SECRET` (each `openssl rand -hex 32`), `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_WEBHOOKS_ENABLED=false` (true only after step 4), `LOG_LEVEL=info`. Never put these in the web bundle or any `VITE_*` variable.

## 3. Steps
1. Create the Neon project; copy the direct connection string.
2. Create the LiveKit Cloud project (Build plan); copy URL/key/secret.
3. Push the repo to GitHub; create a Render **Web Service** from the Dockerfile (health check path `/api/v1/health`); add the env vars; deploy. The container runs `prisma migrate deploy` before starting.
4. *(Optional hardening — skip for the first deploy)* In LiveKit Cloud → project → Webhooks, add `https://<your-app-domain>/api/v1/webhooks/livekit` (signed with the same API key/secret) and set `LIVEKIT_WEBHOOKS_ENABLED=true`. Speaker arming works without it (host `ack-live`, ADR-024).
5. Open the URL on a laptop (host) and an external phone on **cellular**; run the Solo Self-Test (T2.4) or the manual flow.
6. Tag `m4-lite`.

## 4. Pre-Event Checklist (30 minutes before)
- Open `/api/v1/health` (wakes a sleeping free instance; verify DB + LiveKit readiness).
- Host laptop: wired network, plugged in, sleep disabled, own browser window, Memory Saver exclusion, *Start Audio Engine*, test tone through the PA, VU meter moves.
- Projector link opened on the second display; QR scannable from the back row.
- Two phones (Android + iPhone) complete join → approve → speak → cut.
- Physical mixer mute within reach (software is not the only safety).
- LiveKit Cloud Build plan: 5,000 participant-minutes/month and 100 concurrent participants; host + one speaker per event uses a few hundred minutes at most. Check usage in the dashboard before big events.

## 5. Rollback & Safety
Keep the previous Render deploy for instant rollback. Migrations are forward-only and additive during the MVP. Deploying while a speaker is live ends their turn (`SERVER_RECOVERY`) — never deploy during an event.

## 6. Later (Phase 4)
`docker-compose.prod.yml` on a VPS with Caddy/Nginx TLS, self-hosted LiveKit (open `50000-60000/UDP`, `7881/TCP`, `5349/TCP`, pin the image tag), nightly `pg_dump`, restore drill (T4.3–T4.4).
