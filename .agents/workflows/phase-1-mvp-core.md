---
description: Phase 1 (T1.1-T1.10) - DB mutex, rooms, sockets, queue, approve/cut/recovery, host and mobile UIs
---
# /phase-1-mvp-core — Moderated Q&A Core

Read `docs/DEVELOPMENT_PLAN.md` (T1.1–T1.10), `docs/DATABASE_SCHEMA.md`, `docs/API_DOCUMENTATION.md`, `docs/TDD.md` §2.2–§2.7, `docs/UI_SPEC.md`. One ticket per run (use `/next-ticket`); order:
1. **T1.1** Prisma 7 + `pnpm db:init` (init + separate invariants migration) + `db_invariants` test (`23505`). After ANY later `prisma migrate dev`, delete generated `DROP INDEX` lines for the two invariant indexes (see `docs/DATABASE_SCHEMA.md` §3.1).
2. **T1.2** `jose` auth, `roomService`, REST rooms/join/snapshot/lock/spotlight/end/host-token, HMAC invite, rate limits, `trust proxy`.
3. **T1.3** `socketGateway`: authenticated handshake, channels, presence, snapshots, per-socket token buckets.
4. **T1.4** `queueService`: create/cancel/reject/complete, server `sequence_no`, idempotency.
5. **T1.5** `approveRequest` (FOR UPDATE, persisted `arm_deadline_at`, compensating tx, 23505 mapping) + race test x100.
6. **T1.6** shared fail-closed end flow: cut, finish, remove, end; `security_cut` test.
7. **T1.7** `reaperService`, boot recovery, graceful shutdown, host `ack-live` (primary arm confirmation, ADR-024); `recovery` test. (LiveKit webhook is optional hardening in T2.6.)
8. **T1.8** Host Console (Space = Cut per `docs/UI_SPEC.md`). 9. **T1.9** Mobile attendee (Enable Mic -> Hold to Talk). 10. **T1.10** `/audit-mutex-security`, full `pnpm run gate`, tag `m3-core`.
Never conflate host approval with mic consent; never emit tokens on room-wide events.
