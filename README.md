# MicRelay — Zero-Install Browser Audience Microphone Platform

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-24%20LTS-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

> **Your audience is the microphone.** Attendees scan a QR code on the stage projector, raise a hand or send a text question from their mobile browser with zero app install, and speak through the venue PA system only after host approval and explicit Push-to-Talk.

> **Status: Documentation & Engineering Scaffold v1.4 — solo-developer, Antigravity-ready (pre-development).** Audited 18 Dec 2026 (`docs/AUDIT_REPORT_v1.4.md`, `docs/AUDIT_REPORT_v1.3.md`). **New here? Read `docs/START_HERE.md`.** No capacity, latency or feedback-immunity figure is claimed until measured on real devices and venues (`docs/TESTING_STRATEGY.md`).

---

## Architecture in One Glance
- **Control plane (50–200 audience devices):** HTTPS/WSS to one Node service (Express 5 + Socket.IO, which also serves the built React SPA). QR join, presence, hand raises, text questions. **No WebRTC media by default.**
- **Media plane (1 approved speaker + 1 host receiver):** on approval the API takes a PostgreSQL single-speaker mutex and issues a short-lived LiveKit publish token privately to that one phone. The speaker taps *Enable Mic* (armed, muted), then **holds to talk**.
- **Venue PA:** host laptop receives the track → optional experimental Web Audio chain → OS output → USB interface → mixer/PA. **Space = emergency Cut**, fail-closed, restart-safe.
- **Stack:** Node 24 LTS, pnpm 10, TypeScript 5.9, Vite + React 19 + Tailwind 4, Express 5, Socket.IO 4.8, PostgreSQL 16 + Prisma 7, LiveKit (Cloud first), Zod contracts.

---

## Start Developing (≈ 15 minutes)
```bash
cp .env.example .env                    # secrets: openssl rand -hex 32 ; add LiveKit Cloud URL/key/secret
docker compose up -d postgres           # Postgres 16 (+ empty micrelay_test DB)
node scripts/check_consistency.mjs      # docs/config/contract consistency
```
1. Read `docs/START_HERE.md` and `docs/MVP_FAST_TRACK.md` (10 min) and skim `docs/ROADMAP.md`.
2. Open the folder in **Google Antigravity** (allow npm/Prisma network access for the agent terminal — see `docs/ANTIGRAVITY_GUIDE.md`).
3. Type `/bootstrap`, then `/phase-0-audio-poc` and do **only T0.1**, then `/next-ticket` for each following ticket.
4. **Golden rule:** a real phone on cellular must speak intelligibly out of your laptop (T0.4 gate) before Phase 1 starts.

### Daily commands (available once T0.1 scaffolds the apps)
| Command | Purpose |
| :--- | :--- |
| `pnpm dev` | API (`:4000`) + Vite (`:5173`, proxies `/api` and `/socket.io`) |
| `cloudflared tunnel --url http://localhost:5173` | HTTPS URL for testing on a real phone |
| `pnpm db:init` / `pnpm db:migrate` / `pnpm db:deploy` | first-time setup / later schema changes / CI & production |
| `pnpm run gate:quick` / `pnpm run gate` | inner loop / full gate incl. integration tests (before every commit) |

---

## Delivery Plan (details: `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md`)
| Milestone | Outcome | Rough effort* |
| :--- | :--- | :--- |
| M1 Audio PoC | real phone → laptop speakers (go/no-go) | ~12 h |
| M2–M3 Core + UIs | moderated queue, mutex, cut, recovery, host + mobile UIs | ~41 h |
| **M4 MVP-Lite** | deployed on public HTTPS, projector, reconnect | ~9 h (≈ 7–8 working days total) |
| **M5 `v1.0.0-mvp`** | DSP, self-test, diagnostics, Playwright smoke, device matrix | ~15 h (≈ 10 working days total) |

\*Planning heuristics for AI-assisted solo work, not measurements — re-baseline after M1.

---

## Documentation Map
| Document | Purpose |
| :--- | :--- |
| `AGENTS.md`, `.agents/{rules,workflows,skills}`, `ANTIGRAVITY_MASTER_PROMPT.md` | AI-agent constitution, slash-command workflows, guardrails |
| `docs/START_HERE.md` | **One-page solo runbook: should I start, setup, loop, what to verify first** |
| `docs/AUDIT_REPORT_v1.4.md`, `docs/AUDIT_REPORT_v1.3.md` | What was found, fixed and verified in each revision |
| `docs/MVP_FAST_TRACK.md` | Solo quick start, slice plan, phone testing, hosting |
| `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md` | Milestones, risks, cut list, ticket backlog with acceptance criteria |
| `docs/PRD.md`, `docs/SRS.md` | Product scope and formal requirements + traceability |
| `docs/TRD.md`, `docs/TDD.md`, `docs/ARCHITECTURE.md` | Stack, algorithms (mutex, fail-closed end flow, reaper), diagrams |
| `docs/API_DOCUMENTATION.md`, `docs/DATABASE_SCHEMA.md`, `packages/contracts` | REST/Socket.IO contract, schema, shared Zod types |
| `docs/UI_SPEC.md`, `docs/TESTING_STRATEGY.md` | Screens, test pyramid, device matrix, acoustic protocol |
| `docs/DEPLOYMENT.md` | Single-service deploy (Render/VPS + Neon + LiveKit Cloud), pre-event checklist |
| `docs/DECISION_LOG.md` (ADR-001…025), `docs/RESEARCH_AND_VERIFICATION.md`, `docs/CHANGELOG.md` | Decisions, verification evidence, history |
| `docs/AI_AGENT_ARCHITECTURE.md`, `docs/ANTIGRAVITY_GUIDE.md`, `SECURITY.md` | Phase 5 AI, Antigravity usage, security policy |

## Known Limitations (MVP)
Single-node only; no accounts (host is room-scoped); bans are best-effort; DSP is experimental bypass-by-default; no recording or AI features; no measured capacity/latency claims yet.

## License
MIT — see [LICENSE](LICENSE).
