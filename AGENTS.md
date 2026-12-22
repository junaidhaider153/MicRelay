# AGENTS.md — MicRelay Engineering Constitution

Always-on rules for every AI coding agent (Google Antigravity, Claude Code, Cursor, Codex) and the human developer. Intentionally has NO YAML frontmatter so Antigravity loads it globally. **Antigravity rule files are limited to 12,000 characters each — keep this file under that** (`check_consistency` enforces it). Phase prompts are workflows in `.agents/workflows/*.md` (slash commands: `/bootstrap`, `/next-ticket`, `/phase-0-audio-poc` ...); guardrail checks are skills in `.agents/skills/`.

**MicRelay** = zero-install, browser-based audience microphone platform. Attendees join via QR code on the control plane (HTTPS/WSS), raise a hand or send a text question, and speak via WebRTC (LiveKit SFU) only after host authorization + explicit Push-to-Talk (PTT). One developer, one ticket at a time.

## 0. Read Order & Conflict Precedence

Read before modifying code: `AGENTS.md` -> `.agents/rules/*.md` -> `configs/*.yaml` -> the sections of `docs/TRD.md`, `docs/TDD.md`, `docs/SRS.md`, `docs/API_DOCUMENTATION.md` that the ticket cites.

Work **one ticket at a time** from `docs/DEVELOPMENT_PLAN.md`. Present a concise plan and wait for approval before editing across multiple packages. Never install a dependency that is not in `docs/TRD.md` §8 and never silently widen MVP scope.

**Conflict Precedence (higher wins; fix drift via `node scripts/check_consistency.mjs`):**
1. `AGENTS.md` + `.agents/rules/*.md`
2. `configs/room_policy.yaml`, `configs/audio_dsp.yaml`, `configs/agent.yaml`
3. `database/prisma/schema.prisma`, `database/sql/*.sql`, `packages/contracts/src/*.ts`
4. `docs/TRD.md`, `docs/TDD.md`, `docs/API_DOCUMENTATION.md`, `docs/DATABASE_SCHEMA.md`
5. `docs/SRS.md`, `docs/PRD.md`, `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md`

## 1. Non-Negotiable Invariants

1. **Control vs. Media Plane (ADR-003, ADR-027):** audience joins ONLY via HTTPS/WSS (zero LiveKit token on `/join`) and NEVER receives a publish-capable LiveKit token before host approval. Host connects to LiveKit after clicking *Start Audio Engine* (`canSubscribe:true`, mic-only `canPublish:true` for opt-in Host Talkback PTT; never captures mic until Talkback is explicitly enabled, and mutes local playback while holding PTT). Approved speakers receive `canPublish:true, canSubscribe:true` (mic-only, TTL `<=180s`) ONLY over private socket event `speaker:grant`, NEVER on room-wide `speaker:approved`. Remote attendees may opt in (OFF by default) to receive-only host audio via `POST /media/listener-token` (`canPublish:false, canSubscribe:true`), enforced under a server-side per-room listener cap (`MAX_REMOTE_LISTENERS_PER_ROOM`, default `25`; `0` disables). Projector uses a read-only `projectorToken`.
2. **Single-Speaker Mutex (ADR-004), three layers:** (a) `SELECT ... FOR UPDATE` on `rooms`, (b) partial unique index `one_active_speaker_per_room`, (c) LiveKit grant/revoke. Map PG `23505` to `409 ACTIVE_SPEAKER_EXISTS`. UI disabled buttons are never a security boundary.
3. **Two Separate Permissions:** browser mic consent (browser/OS) is not publish authority (`canPublish`, backend + SFU). PTT mutes/unmutes a local track; it never grants rights.
4. **Fail-Closed Revocation (ADR-019):** every speaker end (cut, finish, timeout, grace expiry, disconnect, kick, room end, server recovery) uses ONE flow: room `REVOKING` -> `MediaService.revokeSpeakerPublish()` (+ `removeParticipant`, `revokeTokenTs` on LiveKit Cloud) -> close session -> back to `OPEN`. If the SFU is unreachable stay `REVOKING` and alert the host. Token TTL (<=180 s) only limits the initial connect; it is NOT revocation. Deadlines are persisted in the DB (no in-memory-only timers); boot recovery closes orphaned sessions.
5. **No Audio Storage / Silent AI (ADR-008):** no recording or forwarding of raw audio in Phases 0-4. Captions/AI are Phase 5, opt-in, with visible consent.
6. **Honest Metrics:** never claim concurrency, latency or "feedback-free" in UI/README/docs without measured evidence in `reports/`; ICE RTT is not phone-to-PA latency; SFU DTLS-SRTP is not E2EE.
7. **Media Provider Abstraction (ADR-002):** only `apps/api/src/services/media/MediaService.ts` imports `livekit-server-sdk`. Canonical method names: `ensureRoom`, `createHostReceiveToken`, `createListenerReceiveToken`, `createSpeakerPublishToken`, `revokeSpeakerPublish`, `removeParticipant`, `closeRoom`.
8. **DSP Honesty (ADR-010):** host DSP defaults to bypass, is experimental, never a brick-wall limiter.
9. **No raw audio over Socket.IO/REST.** Socket.IO is control-plane only.
10. **Strict TypeScript & shared contracts:** `strict: true`; every REST body, query and Socket.IO payload validated with Zod from `@micrelay/contracts`; never trust client `actorId`/`role`/timestamps. `requestId` = server row id; client retries use `idempotencyKey`.
11. **Secrets & tokens:** secrets server-side only; tokens never in URLs query strings or logs (fragments `#pt=`/`#ht=` are allowed); pino redaction on.

## 2. Tech Stack Baseline (checked 18 Dec 2026; exact versions live in `pnpm-lock.yaml`)

| Layer | Standard | Notes |
| :--- | :--- | :--- |
| Runtime | Node `>=24.11.0 <27` (`.nvmrc`: 24) | 24.11 = first Node 24 LTS |
| Packages | pnpm `>=10` workspaces | `apps/web`, `apps/api`, `packages/contracts`; keep `minimumReleaseAge` + `onlyBuiltDependencies` |
| Web | Vite + React 19 + React Router + Tailwind 4 (SPA, ADR-016) | API serves `apps/web/dist` in production; Vite proxy in dev; Express 5 fallback route is `/{*splat}` |
| API | Express 5 + Socket.IO 4.8 + `jose` + pino + helmet | `tsx watch` dev, `tsup` build; set `trust proxy` |
| Media | LiveKit (`livekit-server-sdk ^2.20.2`, `livekit-client ^2.26.2`) | LiveKit Cloud first; self-host in Phase 4 |
| DB | PostgreSQL 16 + Prisma `~7.10.1` (+ `@prisma/adapter-pg`, `pg`) | `prisma@latest` is an 8.0 RC: never unpinned-add. Invariants = own migration (ADR-018). `pnpm db:init` / `db:migrate` / `db:deploy` |
| Validation | Zod `^4.6` | in `@micrelay/contracts` |
| Tests | Vitest, Playwright (Chromium), k6 | integration tests need `docker compose up -d postgres` |

## 3. Quality Gate

```bash
pnpm run gate:quick   # inner loop: docs consistency + lint + typecheck + unit tests
pnpm run gate         # before EVERY commit: gate:quick + integration tests (mutex race, security cut, recovery)
```
Do NOT mark a ticket done while `pnpm run gate` fails. Commit format: `type(scope): summary [T#.#]` (e.g. `feat(api): enforce pg single-speaker mutex [T1.5]`). If the agent terminal sandbox has no network, allow `registry.npmjs.org` (and `binaries.prisma.sh` for Prisma) or run installs yourself.
