# Audit Report v1.4 — Independent Review of v1.3

**Date:** 2026-12-18 | **Input:** `micrelay-docs-package-v1_3.zip` | **Output:** this package (v1.4)

**Verdict:** v1.3 is a sound, development-ready foundation. Its core design (control/media split, three-layer mutex, fail-closed restart-safe cut, arm-then-talk, one deployable) was **kept unchanged**. This pass independently re-verified v1.3's claims and found one real defect in the revocation design, three smaller design/consistency problems, and one operational trap. v1.4 fixes those, adds a one-page solo runbook, and adds a realism buffer to the schedule.

## 1. Verified (re-run, not just read)
| Check | Result |
| :--- | :--- |
| `node scripts/check_consistency.mjs` | pass (v1.4 adds 4 rules; negative tests confirm each fires) |
| `pnpm install --frozen-lockfile` (pnpm 10.34.10) | pass |
| `@micrelay/contracts` strict typecheck (Zod 4, TS 5.9) | pass |
| `schema.prisma` parsed by the Prisma 7.10 schema engine parser | pass |
| `database/sql/001_…sql` on a real Postgres engine (PGlite) with Prisma-style enum columns | pass: 2nd active session → `23505`; other rooms unaffected; new session allowed after `ended_at`; duplicate open VOICE request → `23505`; TEXT questions and re-requests after `COMPLETED` allowed |
| LiveKit SDK typings (`livekit-server-sdk 2.21.0`, `livekit-client 2.26.3`) | `revokeTokenTs`, `canPublishSources`, `WebhookReceiver.receive`, `LocalTrack.mute()`, `createLocalAudioTrack` all exist as the docs describe — **but see F1** |
| Antigravity layout (`.agents/skills`, `.agents/workflows`, `AGENTS.md`, `/name` invocation) | consistent with Antigravity's published docs |

**Not verifiable here (do on your machine):** `prisma migrate dev/generate` (engine download blocked), the `Dockerfile` build, any browser/WebRTC/iOS behavior, LiveKit Cloud runtime behavior (webhooks, revocation).

## 2. Findings & Resolutions
| # | Sev. | Finding in v1.3 | Resolution |
| :-: | :-: | :--- | :--- |
| F1 | **High** | `removeParticipant({ revokeTokenTs })` was specified as `Date.now()`. The SDK type is **`bigint` Unix seconds** (ms would revoke every future token), and when omitted LiveKit uses *server-now + ~1 min leeway*. With a stable per-participant identity, **cutting a speaker would make re-approving the same person within ~1 minute fail to connect** — a very likely demo scenario ("cut by mistake, approve again"). | ADR-023: **per-session speaker identity** `<participant identity>.<session id prefix>`; `revokeTokenTs` documented as bigint seconds (TDD §2.1, TRD §2/§5, T0.2/T1.6 acceptance, checker stale-term rule, manual re-approve check). |
| F2 | **High** | Arming depended on the LiveKit **webhook** in production (and `ack-live` was disabled when webhooks were on). A mis-typed webhook URL / missing dashboard setup ⇒ every approved speaker hits the 30 s grace expiry and is cut. | ADR-024: host **`ack-live` is the primary path, always on**; webhook becomes optional hardening in T2.6. Removes a public-URL requirement from T1.7 and a deploy-time single point of failure. |
| F3 | Medium | The QR/invite URL put the 192-bit invite token in a **query string** (`?t=`), contradicting invariant 11 (tokens never in query strings/logs). | ADR-025: `/join/<code>#t=<token>` (fragment never reaches server logs/Referer); stale-term check added. |
| F4 | Medium | `public_code` was called "never an authorization secret" yet `POST /join` accepted it alone. | TRD §5 states the truth: low-entropy (~30 bit), rate-limited join credential granting attendee rights only; mitigations = Lock room, Kick/Ban. |
| F5 | Medium | **Prisma may emit `DROP INDEX` for the hand-written partial indexes** in a later, unrelated `migrate dev` (they are not in `schema.prisma`) — silently removing the safety-critical mutex backstop. | `docs/DATABASE_SCHEMA.md` §3.1 procedure; phase-1 workflow note; checker fails if any committed migration drops either index; `db_invariants` test already runs against a freshly migrated DB in the gate. |
| F6 | Medium | Schedule presented best-case hours only; solo WebRTC/iOS work usually slips. | `docs/ROADMAP.md` §1.1: plan with ×1.5 (≈90 h MVP-Lite, ≈110 h Tier A) and an explicit student-schedule calendar. |
| F7 | Low | No single "what do I do first / should I start" page; first-two-tickets verification items were scattered. | New `docs/START_HERE.md` (go/no-go table, one-time setup, per-ticket loop, items to verify on your machine). |

Considered and **left as is:** Node `>=24.11` engine range (Prisma 7.10 also supports Node 20.19+/22.12+, but one pinned LTS avoids version drift; use `nvm install 24`); `minimumReleaseAge` (keep; pin the previous version if a needed package is too new); Dockerfile image size (draft; optimize only after T2.6 works).

## 3. Recommended Start
See `docs/START_HERE.md`. Short version: **start now, but only M1 (T0.0–T0.4)**; treat the real-phone-on-cellular test as the go/no-go gate before building the control plane.
