# START HERE — Solo Developer Runbook (MicRelay)

**Document Version:** 1.4 | **Date:** 2026-12-18 | One page. Read this, then `docs/MVP_FAST_TRACK.md`.

## 1. Should I start now?
**Yes — start with Milestone M1 (Audio PoC, tickets `T0.0`–`T0.4`) only.** It costs roughly 12 focused hours, needs no database design, and answers the one question that can kill the project: *can a real phone on cellular speak intelligibly out of your laptop through LiveKit?* Everything else in the plan is ordinary web engineering that is already specified. Do **not** commit to M2+ (or to any deadline) until the `T0.4` gate passes and you have measured your own pace.

Go / no-go at the end of M1:
| Result | Decision |
| :--- | :--- |
| Android + iPhone voice is clear on 4G through the tunnel | **GO** → M2 |
| Works on Android only | Go, but log the iOS issue in `reports/phase0_audio_poc.md` and fix before M3 |
| Cannot get intelligible audio after ~1 day of debugging | **STOP**; check TURN/TLS, mic constraints, host autoplay; ask for help before building anything else |

## 2. Before the first Antigravity prompt (≈ 45 min, one time)
1. Install **Node 24 LTS** (`nvm install 24`), **pnpm 10** (`corepack enable`), **Docker Desktop**, **cloudflared**.
2. Create a free **LiveKit Cloud** project (Build plan) → copy URL, API key, secret.
3. `cp .env.example .env`; fill the two secrets with `openssl rand -hex 32`; paste the LiveKit values. (Neon, Render and the LiveKit webhook are **not** needed until `T2.6`.)
4. `docker compose up -d postgres` and `node scripts/check_consistency.mjs` (must print PASSED).
5. Open the folder in Antigravity. Allow the agent terminal to reach `registry.npmjs.org` and `binaries.prisma.sh` (Prisma engines), or run installs yourself.
6. Optional: `npx skills add livekit/agent-skills` and add the LiveKit docs MCP (`https://docs.livekit.io/mcp/`) so the agent checks current SDK typings.

## 3. The loop (every ticket)
`/next-ticket` → read the plan the agent proposes → **approve only if every file belongs to the ticket** → `pnpm run gate:quick` while working → `pnpm run gate` before commit → commit `type(scope): summary [T#.#]` → new chat for the next ticket.
Use `/scope-guard` when the diff grows; `/audit-mutex-security` before touching queue/token/moderation code; `/docs-sync` when you change an endpoint, event or column.

## 4. Verify these yourself in the first two tickets (they were checked on paper, not on your machine)
| Where | What to confirm |
| :--- | :--- |
| `T0.1` | `pnpm install --frozen-lockfile` works with the committed lockfile and `minimumReleaseAge` (if a needed package is "too new", pin the previous version rather than disabling the policy). |
| `T0.2` | `livekit-server-sdk` typings: `RemoveParticipantOptions.revokeTokenTs` is `bigint` **seconds**; `TrackSource.MICROPHONE`; `WebhookReceiver.receive`. |
| `T0.4` | `track.mute()` *before* `publishTrack()` produces no audio blip; otherwise publish-then-mute (TDD §2.5). Test on a physical iPhone. |
| `T1.1` | `pnpm db:init` against Docker Postgres creates `init` + `invariants` migrations; after any later `prisma migrate dev`, delete generated `DROP INDEX` lines for the invariant indexes (`docs/DATABASE_SCHEMA.md` §3.1). |
| `T2.6` | First real Docker build of the `Dockerfile` (it is a draft); deploy and test from an external phone on cellular. |

## 5. If you get stuck
Paste the **verbatim** failing output plus the ticket ID into a fresh chat. If it is a design question, look in `docs/DECISION_LOG.md` first — most "why" answers are ADRs. Never widen scope to get unstuck; cut using `docs/ROADMAP.md` §3.
