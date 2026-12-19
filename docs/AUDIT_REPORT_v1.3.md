# Audit Report v1.3 — Solo-Developer Readiness Review

**Date:** 2026-12-18 | **Reviewer role:** architect / WebRTC / full-stack | **Input:** `micrelay-docs-package-v1_2.zip` | **Output:** this package (v1.3)

**Verdict:** the v1.2 package was unusually thorough on security and audio-safety, and those foundations (control/media plane split, three-layer mutex, fail-closed cut, honest-claims discipline, Zod contracts, ADRs) were **kept untouched in intent**. The main problems were (a) it was written for a 3-person, 72-hour team, (b) several real design gaps that would have surfaced mid-build, and (c) a handful of wrong or fragile technical claims. v1.3 fixes those and reshapes the plan for one developer using Antigravity.

---

## 1. Findings By Severity

### Critical (would cause a failed demo or a safety defect)
| # | Finding | Resolution (where) |
| :-: | :--- | :--- |
| C1 | **Deadlines lived in memory** (approval-grace and slot timers). A restart/deploy/free-tier recycle mid-session leaves `active_speaker_id` set and possibly a live publisher. | Persisted `arm_deadline_at` / `slot_deadline_at`, reaper, boot recovery, graceful shutdown (ADR-019; TDD §2.6; T1.7; `recovery` test; FR-20) |
| C2 | **Cut algorithm needed a "previous status" it never stored** (`OPEN` vs `LOCKED`). | `rooms.locked` boolean separate from `status` (`OPEN/REVOKING/ENDED`) (schema, contracts, TDD §2.3) |
| C3 | **Token expiry was treated as revocation.** LiveKit expiry only gates the initial connect, so a removed speaker could reconnect within the TTL. | `revokeTokenTs` (Cloud), `removeParticipant`, webhook reaper rejecting unknown rejoins (TDD §2.1/§2.3b, TRD §5) |
| C4 | **The mutex race test was not in the quality gate** (gate ran unit tests only) and CI's `--frozen-lockfile \|\| pnpm install` defeated the lockfile. | `gate` = quick + integration; CI Postgres service; strict frozen install |
| C5 | `embed_invariants.mjs` edited the already-applied `init` migration on re-runs → Prisma checksum drift. | Separate `<ts>_invariants` migration (ADR-018); verified idempotent |

### High (real functional gaps)
| # | Finding | Resolution |
| :-: | :--- | :--- |
| H1 | First-press latency: connect + mic prompt + publish all happened on the first PTT press (1–3 s, iOS gesture risk). | **Arm-then-talk** (ADR-020); grace 20→30 s; muted-track publish; `speaker:started` = armed |
| H2 | No endpoint for a speaker to **finish**, for a text question to be **answered**, or to **re-issue the host LiveKit token** (token expired after 2 h; host reload broke audio). | Added `/speaker/finish`, `/requests/:id/complete`, `/media/host-token`; `ack-live` now documented in the API doc |
| H3 | No session persistence for host/projector/attendee (refresh = lost host console). | Token storage + recovery spec (TDD §2.7, FR-19); projector token in URL fragment |
| H4 | Spacebar-cut could press a focused **Approve** button. | Capture-phase handler spec (UI_SPEC, rule 6) |
| H5 | `requestId` meant two different things (route row id vs client idempotency key). | `requestId` = row id; `idempotencyKey` = retry key (contracts, API, rules) |
| H6 | Projector "audio visualizer" was impossible without subscribing to audio. | CSS pulse in MVP; optional numeric level relay (`host:level` → `audio:level`) |
| H7 | Disconnect semantics unspecified (offline queued users could be approved; dropped speaker sockets). | FR-21, `disconnect_cut_seconds`, approve asserts `CONNECTED` |
| H8 | No dependency allowlist although AGENTS.md forbids "unapproved" dependencies; no JWT library chosen. | TRD §8 allowlist (`jose`, `pino`, `helmet`, `express-rate-limit`, …) |
| H9 | Free-tier hosting assumptions (Render sleep, Neon autosuspend) were not addressed. | ADR-017, `docs/DEPLOYMENT.md`, reaper idle behavior |

### Medium
| # | Finding | Resolution |
| :-: | :--- | :--- |
| M1 | Two deployables (Vercel + API) → CORS, cross-origin tokens, two hosts, Next.js monthly security releases for an all-client-rendered app. | ADR-016: Vite SPA served by the API, one origin |
| M2 | Unused Phase 4 tables (`organizations`, `users`, `room_hosts`) in the MVP schema. | Removed; added by T4.1 migration (ADR-022) |
| M3 | Unicode names unsafe (bidi/zero-width spoofing) though audience likely uses Urdu/Arabic. | Sanitizing Zod schemas + `dir="auto"` (FR-22) |
| M4 | Missing `trust proxy`, graceful shutdown, structured logging, `/health` usage, socket event rate limiting detail. | TRD §9–§10, API §3.4, NFR-10 |
| M5 | Test DB mechanics undefined. | `TEST_DATABASE_URL`, `micrelay_test`, globalSetup, mock `MediaService` with fault injection |
| M6 | Host laptop hygiene (sleep, tab discard, output device). | Wake Lock, checklist, optional `setSinkId` (T2.2/T2.5) |
| M7 | Skills used as slash commands; Antigravity's documented slash mechanism is workflows; rule size limit mis-stated. | `.agents/workflows`, 12,000-char limits, `/next-ticket` |
| M8 | Supply chain: no lockfile committed, install scripts unconstrained. | Lockfile included, `minimumReleaseAge`, `onlyBuiltDependencies` |

### Low / editorial
Wrong Prisma/Node rationale; garbled `pg` note; stale `^2.21` guard; `one_queued_…` index name (now `one_open_…`); `Room.status` default `OPEN` vs enum `CREATED`; `.nvmrc` `24.11` (now `24`); duplicate planning docs rewritten for one developer; ticket numbers and cross-references now machine-checked.

---

## 2. What Was Deliberately Kept
Three-layer mutex; control/media separation; Zod contracts; separate projector token; short speaker TTL and `canSubscribe:false`; PTT safety rules; DSP bypass default; zero-recording/AI-as-Phase-5; honest-metrics rule; Express + Socket.IO + Postgres + LiveKit; Prisma 7 pin (`~7.10.1`); ADR-001…015.

## 3. Verification Performed (see `docs/RESEARCH_AND_VERIFICATION.md`)
Live registry checks; SDK typings inspection; real-PostgreSQL race + index tests; invariants-migration script test; contracts typecheck + runtime tests; Prisma schema parse; pnpm 10 install with the new workspace policy; consistency checker (now also checks stale terms, ticket IDs, MediaService names, limits parity, ADR numbering). **Not executed here:** `prisma migrate dev/generate` (engine download blocked), Docker build, any browser/WebRTC run — those are the first things to do in T0.1/T1.1/T2.6.

## 4. Recommended Starting Sequence
1. `docker compose up -d postgres`; fill `.env`; `node scripts/check_consistency.mjs`.
2. In Antigravity run `/bootstrap`, then `/phase-0-audio-poc` and do **only T0.1**.
3. Treat the T0.4 phone-on-cellular test as a real go/no-go gate.
4. Re-baseline the estimates in `docs/DEVELOPMENT_PLAN.md` after M1.
