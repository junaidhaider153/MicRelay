# MicRelay — Zero-Install Browser Audience Microphone Platform

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-24%20LTS-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

> **Your audience is the microphone.** Attendees scan a QR code on the stage projector, raise a hand or send a text question from their mobile browser with zero app install, and speak through the venue PA system only after host approval and explicit Push-to-Talk.

> **Status: Tier A Full MVP (`v1.0.0-mvp`) implemented; Phase 3 pilot verification templates ready.** Automated unit, PostgreSQL integration (incl. 100× single-speaker mutex race), and Playwright E2E smoke suites pass. **No capacity, latency, or feedback-immunity figure is claimed until measured on real devices and venues** (`AGENTS.md` §1.6, `docs/TESTING_STRATEGY.md`).

---

## Live Demo

- **Try it live:** [https://micrelayapi-production.up.railway.app](https://micrelayapi-production.up.railway.app)
- **Single-device evaluation:** Click **15-Second Solo Self-Test** on the landing page to test the Host + Attendee audio loop on a single device (or open the generated room link on a phone over cellular).

---

## Architecture in One Glance
- **Control plane (verified locally up to 100 concurrent attendees with all thresholds green; 200-VU stress measured with 100% WS stability and queue p95 744–806 ms — see `reports/load_test_results.md`):** HTTPS/WSS to one Node service (Express 5 + Socket.IO, which also serves the built React SPA). QR join, presence, hand raises, text questions. **No WebRTC media by default.**
- **Media plane (1 approved speaker + 1 host receiver):** on approval the API acquires a three-layer PostgreSQL single-speaker mutex and issues a short-lived LiveKit publish token privately to that one phone (`speaker:grant`). The speaker taps *Enable Mic* (armed, muted), then **holds to talk**.
- **Venue PA:** host laptop receives the track → optional experimental Web Audio chain (bypass by default, ADR-010) → OS output / USB interface → mixer/PA. **Spacebar = emergency Mute/Cut** (fail-closed `REVOKING`, restart-safe).
- **Stack:** Node 24 LTS, pnpm 10, TypeScript 5.9, Vite + React 19 + Tailwind 4, Express 5, Socket.IO 4.8, PostgreSQL 16 + Prisma 7, LiveKit (Cloud first), Zod contracts.

---

## Start Developing (≈ 15 minutes)
```bash
cp .env.example .env                    # secrets: openssl rand -hex 32 ; add LiveKit Cloud URL/key/secret
docker compose up -d postgres           # Postgres 16 (+ empty micrelay_test DB)
pnpm install --frozen-lockfile
pnpm db:init                            # apply schema + partial unique invariant migration
node scripts/check_consistency.mjs      # docs/config/contract consistency
```
1. Read `docs/START_HERE.md` and `docs/MVP_FAST_TRACK.md` (10 min) and skim `docs/ROADMAP.md`.
2. Start local dev servers with `pnpm run dev`, and expose Vite over HTTPS with `cloudflared tunnel --url http://localhost:5173` when testing on a physical phone.
3. Run `pnpm run gate` before every commit.

### Daily Commands
| Command | Purpose |
| :--- | :--- |
| `pnpm run dev` | API (`:4000`) + Vite (`:5173`, proxies `/api` and `/socket.io`) |
| `cloudflared tunnel --url http://localhost:5173` | HTTPS URL for testing on a real phone |
| `pnpm db:init` / `pnpm db:migrate` / `pnpm db:deploy` | First-time setup / later schema changes / CI & production |
| `pnpm run build` | Build production API bundle (`apps/api/dist`) + React SPA (`apps/web/dist`) |
| `pnpm run gate:quick` / `pnpm run gate` | Inner loop / full gate incl. PostgreSQL integration tests (before every commit) |
| `pnpm run test:e2e` | Chromium Playwright smoke tests (`join-and-queue`, `approve-and-cut`, `reconnect`) |
| `pnpm run test:load` | k6 control-plane load test (`tests/load/control_plane_200.js`; requires `k6`) |

---

## Verification Evidence & Pilot Reports

No numeric capacity, acoustic latency, or feedback-margin claim is published here until its report below is populated with real measurements:

| Report / Runbook | Scope | Current Status |
| :--- | :--- | :--- |
| `reports/phase0_audio_poc.md` | Physical phone → laptop audio PoC gate (`T0.4`) | Live iPhone audio verified; structured device table awaiting full fill-in |
| `reports/load_test_results.md` | k6 50 / 100 / 200 VU control-plane capacity (`T3.1`) | **Measured (2026-12-20, local 4-core + Postgres 16 + LiveKit Cloud):** 50 & 100 VUs PASS all gates (`0%` HTTP err, `100%` WS, join p95 `40 ms`, queue p95 `87–114 ms`, RSS `225 MB`); 200 VUs `100%` WS (`0` drops, RSS `289 MB`) with queue p95 `744–806 ms` |
| `reports/network_matrix.md` | Android Chrome & iOS Safari cross-network + TURN/TLS relay matrix (`T2.7`, `T3.2`) | Protocol & `?forceRelay=1&diag=1` tooling ready; measurements **pending** |
| `reports/venue_pilot_report.md` | Auditorium 10-impulse acoustic latency & feedback-margin pilot (`T3.3`) | Protocol ready; physical venue measurements **pending** |
| `docs/AV_OPERATOR_CHECKLIST.md` | Printable pre-event, PA gain-staging, live `REVOKING` drill & teardown checklist (`T3.4`) | Ready for venue operators |

---

## Delivery Plan (details: `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md`)
| Milestone | Outcome | Rough effort* |
| :--- | :--- | :--- |
| M1 Audio PoC | real phone → laptop speakers (go/no-go) | ~12 h |
| M2–M3 Core + UIs | moderated queue, mutex, cut, recovery, host + mobile UIs | ~41 h |
| **M4 MVP-Lite** | deployed on public HTTPS, projector, reconnect | ~9 h (≈ 7–8 working days total) |
| **M5 `v1.0.0-mvp`** | DSP, self-test, diagnostics, Playwright smoke, device matrix | ~15 h (≈ 10 working days total) |

\*Planning heuristics for AI-assisted solo work, not measurements.

---

## Documentation Map
| Document | Purpose |
| :--- | :--- |
| `AGENTS.md`, `.agents/{rules,workflows,skills}`, `ANTIGRAVITY_MASTER_PROMPT.md` | AI-agent constitution, slash-command workflows, guardrails |
| `docs/START_HERE.md` | **One-page solo runbook: should I start, setup, loop, what to verify first** |
| `docs/AV_OPERATOR_CHECKLIST.md` | **Printable AV technician & host pre-event / live emergency checklist** |
| `docs/AUDIT_REPORT_v1.4.md`, `docs/AUDIT_REPORT_v1.3.md` | What was found, fixed and verified in each revision |
| `docs/MVP_FAST_TRACK.md` | Solo quick start, slice plan, phone testing, hosting |
| `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md` | Milestones, risks, cut list, ticket backlog with acceptance criteria |
| `docs/PRD.md`, `docs/SRS.md` | Product scope and formal requirements + traceability |
| `docs/TRD.md`, `docs/TDD.md`, `docs/ARCHITECTURE.md` | Stack, algorithms (mutex, fail-closed end flow, reaper), diagrams |
| `docs/API_DOCUMENTATION.md`, `docs/DATABASE_SCHEMA.md`, `packages/contracts` | REST/Socket.IO contract, schema, shared Zod types |
| `docs/UI_SPEC.md`, `docs/TESTING_STRATEGY.md` | Screens, test pyramid, device matrix, acoustic protocol |
| `docs/DEPLOYMENT.md` | Single-service deploy (Render/Railway/VPS + Neon + LiveKit Cloud), pre-event checklist |
| `docs/DECISION_LOG.md` (ADR-001…025), `docs/RESEARCH_AND_VERIFICATION.md`, `docs/CHANGELOG.md` | Decisions, verification evidence, history |
| `docs/AI_AGENT_ARCHITECTURE.md`, `docs/ANTIGRAVITY_GUIDE.md`, `SECURITY.md` | Phase 5 AI, Antigravity usage, security policy |

## Known Limitations (MVP)
Single-node only; no organizer accounts (host is room-scoped); bans are best-effort; host Web Audio DSP is experimental bypass-by-default and never a brick-wall limiter; no recording or AI features in MVP; control-plane load is measured locally (`reports/load_test_results.md`, clean pass at 50–100 VUs; 200 VUs hits full-queue broadcast latency), while cross-network matrix and physical auditorium acoustic latency/feedback reports remain pending field runs.

## License
MIT — see [LICENSE](LICENSE).
