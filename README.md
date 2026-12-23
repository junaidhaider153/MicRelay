<p align="center">
  <img src="apps/web/public/logo.png" alt="MicRelay — Zero-Install Browser Audience Microphone Platform" width="420" />
</p>

# MicRelay — Zero-Install Browser Audience Microphone Platform

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-24%20LTS-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

> **Your audience is the microphone.** Attendees scan a QR code on the stage projector, raise a hand or submit a text question from their mobile browser with zero app install or login, and speak through the venue PA system only after host approval and explicit Push-to-Talk.

> **Status:** Production-ready full MVP (`v1.0.0-mvp`) with a unified Neo-Brutalist frontend, PostgreSQL three-layer single-speaker mutex, fail-closed speaker revocation, coalesced compact Socket.IO queue updates, automatic expired-room data purge, and GitHub Actions CI running unit, PostgreSQL integration, and Playwright Chromium E2E smoke tests. **Every performance metric below comes directly from recorded local benchmarks; live cellular cross-network (`reports/network_matrix.md`) and physical auditorium acoustic pilot (`reports/venue_pilot_report.md`) measurements remain pending field runs** (`AGENTS.md` §1.6).

---

## Live Deployment

- **Live App:** [https://micrelay.netlify.app](https://micrelay.netlify.app)
- **Quick Evaluation:** Click **15-Second Solo Self-Test** on the landing page to walk through the local `DEMO` queue sandbox or launch a live Host + Attendee audio check with your laptop and phone.

---

## Key Features

- **Unified Neo-Brutalist Interface (`apps/web`):** High-contrast cream (`#fefae5`), ink (`#1a1a1a`), sky (`#9cbdf5` / `#a4c6e9`), electric blue (`#4d94ff`), peach (`#fce2ce`), and coral (`#ff735c`) design system with `Anton`, `Inter`, and `JetBrains Mono` typography, instant HTML/CSS boot splash, `React.lazy` route code-splitting, `/privacy` and `404` routes, `ErrorBoundary`, and full `prefers-reduced-motion` support.
- **Control Plane vs. Media Plane Isolation (ADR-003, ADR-027):** Attendees join over HTTPS/WSS with zero LiveKit token on `/join` and zero microphone prompt. Only the single host-approved speaker receives a short-TTL (`<= 180s`) mic-only publish token over private Socket.IO event `speaker:grant` (never on room-wide `speaker:approved`).
- **Three-Layer Single-Speaker Mutex (ADR-004):** `SELECT ... FOR UPDATE` row lock on `rooms`, PostgreSQL partial unique index `one_active_speaker_per_room`, and LiveKit SFU grant/revoke serialization (`PG 23505` mapped to `409 ACTIVE_SPEAKER_EXISTS`).
- **Fail-Closed Emergency Mute (ADR-019):** Every speaker end (Spacebar mute, finish, arm grace expiry, slot timeout, disconnect, kick, room end, boot recovery) transitions the room through `REVOKING`, revokes publish rights + removes the SFU participant, closes the session, and only then returns to `OPEN`.
- **Reliable Host Audio Engine:** Direct unmuted HTML `<audio>` playback in default DSP Bypass mode (and automatic failover on WebAudio/WASAPI device errors), calibrated 440 Hz PCM WAV test tone, opt-in experimental Web Audio DSP (120 Hz HPF + compressor, bypass by default per ADR-010), Chromium `setSinkId` output device switching, opt-in Host Talkback PTT with echo-ducking, and opt-in Remote Host Audio capped server-side (`MAX_REMOTE_LISTENERS_PER_ROOM`, default `25`).
- **Auditorium 16:9 Projector View:** Read-only `#pt=` fragment session (stripped immediately via `replaceState`), generous white quiet-zone QR code, giant 6-char room code, live `ON AIR` banner with relayed audio meter, and spotlighted audience text questions.
- **Privacy & Automatic Retention Purge:** Zero audio recording or AI forwarding (ADR-008), no attendee accounts, capability tokens kept out of query strings, and automatic expired-room cascade purge at boot and hourly.

---

## Architecture in One Glance

```text
Attendee Phones (HTTPS / WSS only) ──► Express 5 + Socket.IO 4.8 (Control Plane) ──► PostgreSQL 16 (Prisma 7)
                                              │  coalesced host queue:updated
                                              │  compact attendee queue:position
                                              │  private speaker:grant (TTL <= 180s)
                                              ▼
Approved Speaker Phone (Arm-then-Talk PTT) ──► LiveKit SFU (WebRTC DTLS-SRTP) ──► Host Console ──► Venue PA
```

- **Stack:** Node 24 LTS, pnpm 10 workspaces, TypeScript 5.9 (`strict: true`), Vite 8 + React 19 + React Router + Tailwind CSS 4, Express 5, Socket.IO 4.8, PostgreSQL 16 + Prisma 7 (`@prisma/adapter-pg`), LiveKit (`livekit-server-sdk` / `livekit-client`), Zod 4 contracts, Vitest, Playwright, k6.

---

## Repository Structure

```text
MicRelay/
├── apps/
│   ├── api/                 # Express 5 REST API, Socket.IO gateway, MediaService, Reaper & Purge services
│   └── web/                 # Vite + React 19 + Tailwind 4 Neo-Brutalist SPA (Host, Attendee, Projector, Landing)
│       └── public/          # Original MicRelay logo.png & icon.png assets
├── packages/
│   └── contracts/           # Shared Zod schemas, limits, error codes & Socket.IO event types (@micrelay/contracts)
├── configs/                 # room_policy.yaml, audio_dsp.yaml, agent.yaml (source of truth)
├── database/                # Prisma 7 schema, migrations & SQL partial unique invariants
├── netlify/server/          # Netlify Server entrypoint wrapping the production Express + Socket.IO app
├── scripts/                 # check_consistency.mjs, init_db.mjs, create_invariants_migration.mjs
├── tests/
│   ├── integration/         # 10 PostgreSQL-backed Vitest suites (mutex race, fail-closed cut, purge, coalescing)
│   ├── e2e/                 # Playwright Chromium smoke tests (join-and-queue, approve-and-cut, reconnect)
│   └── load/                # k6 control-plane surge benchmark (control_plane_200.js)
├── reports/                 # Measured load results & pilot/matrix protocol templates
└── docs/                    # Architecture, TRD, TDD, SRS, API docs, ADRs, Deployment & AV checklists
```

---

## Local Setup & Daily Commands

```bash
cp .env.example .env                    # set SESSION_JWT_SECRET, INVITE_HMAC_SECRET, DATABASE_URL & LiveKit keys
docker compose up -d postgres           # PostgreSQL 16 (+ micrelay_test DB)
pnpm install --frozen-lockfile
pnpm db:init                            # apply Prisma schema + partial unique invariant migration
node scripts/check_consistency.mjs      # verify docs, configs, schema & security contracts
pnpm run dev                            # API (:4000) + Vite (:5173, proxies /api and /socket.io)
```

| Command | Purpose |
| :--- | :--- |
| `pnpm run dev` | Start API (`:4000`) and Vite SPA (`:5173`) |
| `cloudflared tunnel --url http://localhost:5173` | Expose local Vite over HTTPS for real-phone testing |
| `pnpm db:init` / `pnpm db:migrate` / `pnpm db:deploy` | First-time DB init / new migrations / production deploy |
| `pnpm run build` | Build production API (`apps/api/dist`) + code-split Web SPA (`apps/web/dist`) |
| `pnpm run gate:quick` / `pnpm run gate` | Consistency + lint + typecheck + unit tests / full gate incl. PostgreSQL integration tests |
| `pnpm run test:e2e` | Playwright Chromium E2E smoke tests (`join-and-queue`, `approve-and-cut`, `reconnect`) |
| `pnpm run test:load` | k6 control-plane surge benchmark (`tests/load/control_plane_200.js`; requires `k6`) |

---

## Verification Evidence & Honest Status

No unmeasured latency, concurrency, or feedback-immunity claim is made here. All recorded evidence lives in `reports/`:

| Report / Runbook | Scope | Current Status |
| :--- | :--- | :--- |
| `reports/load_test_results.md` | k6 50 / 100 / 200 VU control-plane benchmarks (`T3.1`) + post-MR-08 100-VU comparison | **Measured locally (4-core + Postgres 16 + LiveKit Cloud):** Post-MR-08 100-VU run passed all gates (`0%` HTTP errors, `100%` WS, `0` drops, `0` full-queue leaks to attendees, `30` live approve→mute cycles), cutting `data_received` from `252 MB` → **`15 MB`** (`-94.0%`), `ws_broadcasts_received` from `37,760` → **`6,708`** (`-82.2%`), and voice queue p95 from `87.43 ms` → **`42.78 ms`**. |
| `reports/phase0_audio_poc.md` | Physical phone → laptop audio PoC gate (`T0.4`) | Live iPhone audio verified; structured multi-device table awaiting full fill-in. |
| `reports/network_matrix.md` | Real-device cellular & cross-network + `?forceRelay=1&diag=1` TURN/TLS matrix (`T2.7`, `T3.2`) | Tooling implemented; **real-device cellular verification pending post-launch testing**. |
| `reports/venue_pilot_report.md` | Auditorium acoustic latency & feedback-margin pilot (`T3.3`) | Protocol ready; **physical venue measurements pending**. |
| `docs/AV_OPERATOR_CHECKLIST.md` | Printable pre-event, PA gain-staging, live `REVOKING` drill & teardown guide (`T3.4`) | Ready for venue operators. |

---

## Documentation Map

| Document | Purpose |
| :--- | :--- |
| `AGENTS.md`, `.agents/{rules,workflows,skills}`, `ANTIGRAVITY_MASTER_PROMPT.md` | Engineering constitution, slash-command workflows, guardrails |
| `docs/START_HERE.md`, `docs/MVP_FAST_TRACK.md` | Solo runbook, quick start, phone testing, hosting |
| `docs/AV_OPERATOR_CHECKLIST.md` | Printable AV technician & host pre-event / emergency checklist |
| `docs/DEPLOYMENT.md` | Production deploy guide (Netlify Server / Render / Railway + Supabase/Neon + LiveKit Cloud) |
| `docs/ARCHITECTURE.md`, `docs/TRD.md`, `docs/TDD.md`, `docs/DECISION_LOG.md` | Architecture, stack, mutex/revocation/reaper algorithms, ADRs |
| `docs/API_DOCUMENTATION.md`, `docs/DATABASE_SCHEMA.md`, `packages/contracts` | REST & Socket.IO contracts, schema, shared Zod schemas |
| `docs/PRD.md`, `docs/SRS.md`, `docs/UI_SPEC.md`, `docs/TESTING_STRATEGY.md` | Requirements, UI spec, test pyramid, device & acoustic protocols |
| `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md`, `docs/CHANGELOG.md`, `SECURITY.md` | Milestones, ticket backlog, changelog, security policy |

## Known Limitations (MVP)

Single-node deployment; room-scoped host credentials (no organizer accounts yet); best-effort IP/session bans; host Web Audio DSP is experimental bypass-by-default and never a brick-wall hardware limiter; no audio recording or AI transcription in MVP; live cellular cross-network matrix and physical auditorium acoustic pilot remain pending field measurements.

## License

MIT — see [LICENSE](LICENSE).
