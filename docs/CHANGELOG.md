# Changelog & Verification Audits — MicRelay Documentation Package

## v1.4 Independent Review (2026-12-18 — From v1.3 to v1.4)

Full findings: `docs/AUDIT_REPORT_v1.4.md`. Highlights: **per-session LiveKit speaker identity + `revokeTokenTs` as bigint seconds** (re-approval after a cut no longer fails, ADR-023); **host `ack-live` is the primary arm confirmation, webhook optional** (ADR-024); invite token moved to the URL **fragment** (ADR-025) and `public_code` risk stated honestly; **guard against Prisma dropping the partial-index invariants** (docs + checker rule); schedule realism buffer (×1.5); new `docs/START_HERE.md` solo runbook; consistency checker v1.4 (4 new rules). No scope or architecture changes.

## v1.3 Solo-Developer Audit (2026-12-18 — From v1.2 to v1.3)

Full findings: `docs/AUDIT_REPORT_v1.3.md`. Highlights: restart-safe speaker lifecycle (persisted deadlines, reaper, recovery); `rooms.locked` split from status; separate invariants migration; arm-then-talk PTT; Vite SPA served by the API (one deployable); new endpoints (`finish`, `complete`, `host-token`, `ack-live` documented); `idempotencyKey` naming fix; session persistence; Unicode-safe names; dependency allowlist and supply-chain policy; integration tests in the gate; Antigravity workflows + 12,000-char limits; solo roadmap, ticket backlog with estimates and a cut line; `docs/DEPLOYMENT.md`; consistency checker v1.3.


## v1.2 Audit & Hardening (2026-12-18 — From v1.1 to v1.2)

v1.2 independently audited every v1.1 change against live December 2026 npm/official docs and tightened security, contract completeness, and Prisma 7 operational scripts before Hour-0 coding begins.

### Defects fixed in v1.2

| # | Severity | Defect in v1.1 | Fix in v1.2 |
| :-: | :-: | :--- | :--- |
| 1 | **Blocker** | `AGENTS.md`, `TRD.md`, `ADR-011`, and `RESEARCH_AND_VERIFICATION.md` pinned `livekit-server-sdk ^2.21.0`, which is not published on npm (latest published release as of 18 Dec 2026 is `2.20.2`), risking immediate `pnpm install` failure in `T0.2`. | Corrected pin to `livekit-server-sdk ^2.20.2` and `livekit-client ^2.26.2` (which fixes Chrome 160 media subscription and resolves `2.26.2+`). |
| 2 | **High** | `SpeakerApprovedPayloadSchema` carried optional `livekitToken` on the same shared schema used for both room-wide broadcast and private speaker emit, risking accidental credential leakage to all attendees. | Split into `SpeakerApprovedPublicPayloadSchema` (ZERO token fields, emitted on `speaker:approved`) and `SpeakerApprovedPrivatePayloadSchema` (emitted EXCLUSIVELY to `participant:<id>` on `speaker:grant`). Added full typed Socket.IO maps & missing REST DTOs in `@micrelay/contracts`. |
| 3 | **High** | `/projector/[roomId]` had no read-only auth mechanism (putting privileged `hostToken` on an unattended projector display is a security risk), and `spotlightRequestId` / `POST /spotlight` were referenced in `UI_SPEC.md` but absent from `schema.prisma`, `API_DOCUMENTATION.md`, and `RoomSnapshotSchema`. | Added read-only `projectorToken` (`aud: "micrelay:projector"`, ADR-015), `rooms.spotlight_request_id`, `POST /api/v1/rooms/:roomId/spotlight`, and `spotlight:updated` event. |
| 4 | **High** | `POST /api/v1/rooms/:roomId/lock` was specified as a toggle, making network retries non-idempotent (could accidentally unlock a locked room). | Changed to idempotent `{ "locked": boolean }` (`LockRoomBodySchema`). |
| 5 | **Medium** | `package.json` lacked `"type": "module"`, `"db:deploy": "prisma migrate deploy"` (needed for CI/Neon/Supabase), and `pnpm db:init` was non-idempotent on a fresh git clone once migrations already existed. Also Prisma 7 requires Node `>=24.11` on Node 24. | Added `"type": "module"`, `"db:deploy"`, idempotent `scripts/init_db.mjs`, `Makefile` DB targets, Node `>=24.11.0 <27.0.0` (`.nvmrc: 24.11`), and explicit `@prisma/client ~7.10.1` + `@prisma/adapter-pg ~7.10.1` pinning. |
| 6 | **Medium** | `track_live_at` / `speaker:started` had no explicit LiveKit webhook specification. | Documented `POST /api/v1/webhooks/livekit` (`Content-Type: application/webhook+json`, verified via `WebhookReceiver`) plus host-authenticated local-dev fallback in `TDD.md` §2.3b. |
| 7 | **Minor** | Editorial drift: `TRD.md` still listed TypeScript `^5.8.0` (Prisma 7 needs `>=5.9`); `DATABASE_SCHEMA.md` jumped from `## 4` to `## 8`; `packages/contracts/package.json` had `"license": "ISC"` + empty npm init fields; LiveKit coding-agent skill command used `lk skills install --global` instead of official `npx skills add livekit/agent-skills` + `https://docs.livekit.io/mcp/`. | Synchronized all versions to v1.2, fixed H2 numbering (now enforced by `check_consistency.mjs`), fixed MIT license & `exports` in `@micrelay/contracts`, updated LiveKit skill/MCP commands, and added `.gitkeep` to scaffold directories. |

---

## v1.1 Audit (2026-12-18 — From v1.0 to v1.1)

**Date:** 2026-12-18 | **From:** v1.0 | **To:** v1.1

v1.1 is a verification pass over v1.0: every config, schema and contract was actually executed/validated (not just read), and package versions were checked against the npm registry and LiveKit's published limits on 18 Dec 2026. Scope and architecture are **unchanged** — all fixes are things that would have blocked or slowed the first hour of development.

## Defects fixed

| # | Severity | Defect in v1.0 | Fix in v1.1 |
| :-: | :-: | :--- | :--- |
| 1 | **Blocker** | `docker-compose.yml` mounted `database/sql` into Postgres `initdb.d`. That SQL creates indexes on tables that don't exist yet, so first `docker compose up` would fail/crash-loop. | Mount removed. Invariants are embedded into the initial Prisma migration via `pnpm db:init` (new `scripts/embed_invariants.mjs`). Guarded by the consistency checker. |
| 2 | **Blocker** | `schema.prisma` used `datasource { url = env(...) }` and `prisma-client-js`. Prisma 7+ rejects `url` in the schema (error P1012). | Schema migrated to Prisma 7 (`prisma-client` generator, no `url`), new `prisma.config.ts`, `@prisma/adapter-pg` runtime snippet. Validated against the 7.10 and 8.x schema parsers. |
| 3 | **Blocker** | `packages/contracts` had `"typecheck": "tsc --noEmit"` but no `tsconfig.json` — `pnpm run gate` would fail on the first run. | Added `tsconfig.base.json` + `packages/contracts/tsconfig.json` (strict, `noUncheckedIndexedAccess`). Contracts compile clean. |
| 4 | Medium | Stack pins stale or vague: Prisma "7.x/8.x" (npm `latest` is `8.0.0-rc.45`, a release candidate), Zod 3, LiveKit SDK 2.19. | Pinned Prisma `~7.10.1`, Zod `^4.6` (contracts verified under Zod 4), `livekit-server-sdk ^2.21`. Updated AGENTS.md, TRD, ADR-011, RESEARCH. |
| 5 | Medium | Schema/SRS implied `room_hosts`/`users` are needed at room creation, contradicting "no registration in MVP". | Documented: MVP host = room-scoped signed JWT; `organizations/users/room_hosts` unused until T4.1. SRS traceability corrected. |
| 6 | Minor | `.env.example` `DATABASE_URL` had `?schema=public` (Prisma-1/pg-mismatch footgun with the pg adapter). | Removed. |
| 7 | Info | LiveKit free-plan limits were unverified. | Verified: 100 concurrent participants, 5,000 WebRTC min, 50 GB. Architecture needs only 2 LiveKit participants — documented in RESEARCH + MVP_FAST_TRACK. |

## Verification performed

- `node scripts/check_consistency.mjs` — passes (now also enforces Prisma 7 rules, no `initdb.d` mount, migration invariant).
- `tsc` strict typecheck of `@micrelay/contracts` under Zod 4 / TypeScript 5.9 — passes.
- Prisma schema validation (7.10 + 8.x parsers) — passes; v1.0 schema failed on both.
- **Not verified (needs your machine):** `docker compose up`, `pnpm db:init` against a live Postgres, LiveKit connectivity, any audio/latency claim. These remain gated by Phase 0 and `docs/TESTING_STRATEGY.md`.

## Unchanged (intentionally)
PRD/SRS scope, architecture, ADR-001…010/012…014, API surface, ticket order (`T0.0`–`T5.4`), and the 72-hour fast track.
