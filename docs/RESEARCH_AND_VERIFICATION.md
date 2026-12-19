# Research & Verification Log — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18
**Scope:** What was independently checked during the v1.3 audit, **how**, and what could **not** be verified. Prices, free-tier terms and package versions change; re-check anything marked ⚠ before depending on it.

## 1. Verification Method
- **Registry:** live `npm view` queries from the audit sandbox (18 Dec 2026).
- **Typings:** `livekit-server-sdk@2.20.2` and `livekit-client@2.26.3` were installed and their `.d.ts` files inspected.
- **Database:** a real PostgreSQL instance was used to test the invariant SQL (idempotent), the approval race (lock + index, and index alone) and the new invariants-migration script.
- **Contracts:** `tsc --noEmit` plus a runtime test of the Zod schemas (sanitization, Unicode, required keys).
- **Schema:** validated with Prisma's own schema parser (`@prisma/prisma-schema-wasm`). ⚠ The sandbox could not download Prisma's schema-engine binary, so `prisma migrate dev` / `prisma generate` were **not** executed end to end; do that at T1.1 (the scripts are written for it).
- **Docs/web:** official vendor pages and release notes via search.

## 2. Verified Facts (and what they changed)

| Topic | Finding | Source/method | Effect |
| :--- | :--- | :--- | :--- |
| Next.js | 16.5.x current (16.5.3 on npm); monthly security releases | npm + nextjs.org | Informs ADR-016 (SPA instead) |
| Express | `latest` 5.3.0; v5 requires named wildcards (`/{*splat}`) | npm | Rule added to AGENTS/TDD |
| Socket.IO / Zod | 4.8.4 / 4.6.7 | npm | unchanged |
| Prisma | `prisma@latest` = **8.0.0-rc.45** (RC); `@prisma/client@latest` = 7.10.1 | npm | Pin `~7.10.1`, warn against unpinned add |
| Prisma engines | `prisma`/`@prisma/adapter-pg` 7.10.1 support Node `^20.19 \|\| ^22.12 \|\| >=24.0` | npm engines field | **Corrected** v1.2 claim that Prisma 7 needs Node ≥ 24.11; the floor is now an LTS policy |
| Prisma partial indexes | 7.4+ has a `partialIndexes` **preview** feature | Prisma release notes | Considered; rejected for now (ADR-018) |
| LiveKit server SDK | `2.21.0` was published **18 Dec 2026 10:21 UTC** (v1.2 said it did not exist); `removeParticipant` accepts `revokeTokenTs` (Cloud only) | npm + typings | Stale "no ^2.21" guard removed; `minimumReleaseAge` holds new releases ≥ 7 days |
| LiveKit tokens | Expiry only affects the *initial* connection, not reconnects | LiveKit docs | Reframed TTL as a window limiter; added revoke + webhook reaper |
| LiveKit Cloud Build | 5,000 participant-minutes/mo, 100 concurrent ⚠ | LiveKit pricing/quotas pages | Host connects only after *Start Audio Engine* |
| livekit-client | exposes `stopMicTrackOnMute`, `setMicrophoneEnabled`, `setSinkId` | typings | Arm-then-talk + output picker feasible |
| TypeScript | `latest` = 7.1.2 (native port) | npm | Stay on `~5.9.3` for MVP |
| pnpm | `latest` 12.x; 10.34.10 used; pnpm 10 blocks install scripts by default; `minimumReleaseAge` available (≥ 10.16) | npm + real install | `onlyBuiltDependencies`, `minimumReleaseAge`, `packageManager` |
| Vite / React / Tailwind | 8.4.x / 19.3.x / 4.3.x | npm | SPA stack |
| Antigravity | Rules/workflows limited to **12,000 characters**; workflows in `.agents/workflows` are the slash commands; skills in `.agents/skills`; default terminal sandbox may block network | vendor docs/guides ⚠ (secondary sources) | v1.2's "24 KB" limit corrected; skills → workflows |
| Render free | Sleeps after ~15 min idle (~1 min wake) ⚠ | vendor/community posts | ADR-017, `docs/DEPLOYMENT.md` |
| Neon free | Compute autosuspends when idle ⚠ | vendor docs | Reaper polls only while a session is active |
| PostgreSQL | Without the row lock, the partial unique index alone still yields exactly one winner (`23505`) | real DB test | Documented; `23505` → 409 |

## 3. Claims From v1.2 That Were Wrong or Fragile
1. "Prisma 7 requires Node ≥ 24.11" — false (see above).
2. "Rule files up to 24 KB" — false; limit is 12,000 characters.
3. "`livekit-server-sdk ^2.21` does not exist" — true only for part of the day; now published.
4. "`pg` 8.x is still RC" — garbled; `pg 8.x` is the stable line (8.23.x).
5. `embed_invariants.mjs` rewrote the already-applied `init` migration on re-run → checksum drift (replaced, ADR-018).
6. CI `pnpm install --frozen-lockfile || pnpm install` silently disabled the frozen lockfile.
7. The quality gate excluded the integration tests, i.e. the mutex race test was not gated.

## 4. Open Research Questions (resolve on real hardware)
| ID | Question | Resolve at |
| :--- | :--- | :--- |
| RQ-01 | Phone→host latency and intelligibility over cellular and campus Wi-Fi | T0.4, T3.2 |
| RQ-02 | Does publishing an already-muted track avoid an audio blip on Android Chrome and iOS Safari? | T0.4 |
| RQ-03 | iOS Safari: mic stays armed while screen dims / app switches? How long? | T0.4, T2.7 |
| RQ-04 | Real feedback margin with PA + close-mic phone usage | T3.3 |
| RQ-05 | `AudioContext.setSinkId` behavior on the target host laptop/USB interface | T2.2 |
| RQ-06 | Neon cold-start impact on first approve after idle | T2.6 |
| RQ-07 | Is `revokeTokenTs` honored on reconnect in your LiveKit Cloud project? | T1.6 |
| RQ-08 | Mix-minus routing for OBS/Zoom simultaneous with PA (Phase 5) | T5.4 |
