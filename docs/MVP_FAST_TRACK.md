# MVP Fast Track — Solo Developer Quick Start

**Document Version:** 1.3 | **Date:** 2026-12-18
**Objective:** get from unzip to a hearing-it-with-your-own-ears audio PoC in one sitting, then to a deployed MVP-Lite in ~8 focused days, without violating a single security or audio-safety invariant. Full ticket detail: `docs/DEVELOPMENT_PLAN.md`; milestones: `docs/ROADMAP.md`.

---

## 1. Golden Rule: Vertical Slices, Audio First

| Slice | Tickets | What ships | Hard exit test |
| :---: | :--- | :--- | :--- |
| **0 — Audio PoC** | T0.0–T0.4 | Scaffold, `MediaService`, `/poc/host`, `/poc/speaker`, tunnel | **Real phone on 4G speaks clearly out of the laptop** |
| **1 — Control & mutex** | T1.1–T1.7 | Postgres + invariants, rooms, sockets, queue, approve/cut, reaper | **Race test ×100 green; restart mid-session leaves no hot speaker** |
| **2 — UIs** | T1.8–T1.10 | Host Console, mobile attendee flow, audit | **Host approves A → hears A → B blocked → Space cuts A → approves B** |
| **3 — Ship** | T2.1, T2.3, T2.6 | Reconnect, projector, deploy | **Public HTTPS URL works on an external phone over cellular** |
| **4 — Polish** | T2.2, T2.4, T2.5, T2.7 | DSP, self-test, diagnostics, Playwright, device QA | **Self-test < 30 s; matrix rows 1–5 logged** |

---

## 2. Hour-0 Commands

```bash
# Prereqs: Node >= 24.11 (nvm use), pnpm >= 10 (corepack enable), Docker
cp .env.example .env          # fill SESSION_JWT_SECRET, INVITE_HMAC_SECRET (openssl rand -hex 32) + LiveKit Cloud keys
docker compose up -d postgres # Postgres 16 on :5432 (also creates micrelay_test)
node scripts/check_consistency.mjs
pnpm install                  # after T0.1 scaffolds apps/*; then: pnpm db:init (T1.1)
# Open this folder in Antigravity, then type:  /bootstrap   then   /phase-0-audio-poc
```
LiveKit Cloud: create a free **Build** project at cloud.livekit.io → copy `wss://…livekit.cloud`, API key, secret into `.env` (server-side only).

---

## 3. Testing on a Real Phone During Development

`getUserMedia` needs HTTPS (or localhost), so a LAN `http://192.168…` URL will **not** work on a phone. Use a free tunnel to the Vite dev server:
```bash
cloudflared tunnel --url http://localhost:5173   # prints https://<random>.trycloudflare.com
```
Vite must allow that host (`server.allowedHosts: ['.trycloudflare.com']`, set in T0.1). The tunnel covers HTTPS for the page; media itself flows phone → LiveKit Cloud → host, so you are also testing the real TURN/NAT path. Test the phone on **cellular**, not just Wi-Fi.

---

## 4. Deployment Stack (details in `docs/DEPLOYMENT.md`)

| Purpose | Free / demo | Real events (recommended) |
| :--- | :--- | :--- |
| App (API + static SPA + Socket.IO, **one service**) | Render free (sleeps after 15 min idle, ~1 min wake) | Render Starter ~$7/mo, or a small VPS (~$5–7/mo) |
| Postgres 16 | Neon free (autosuspends when idle) | Neon free/paid or same VPS |
| Media SFU + TURN | LiveKit Cloud Build (free) | Same; self-host only at Phase 4 |

Socket.IO needs a persistent Node process — never put `apps/api` on serverless functions.

---

## 5. Leave Out Until After Launch
User accounts/OAuth/orgs (T4.1) · Redis · self-hosted LiveKit · recording / AI captions / summaries (Phase 5) · OBS/Zoom mix-minus · analytics dashboards · i18n beyond Unicode-safe names.

---

## 6. Appendix — Compressed 72-Hour Hackathon Variant (Banao Express)
Solo in 72 h is a stretch; if you must: run M0–M3 as written but **skip** the optional webhook (`ack-live` is already the primary path), T2.2, T2.4, T2.5, T2.7; deploy at hour ~56; record the 90-second demo video from the Space-cut flow. Keep every "never cut" item from `docs/ROADMAP.md` §3.
