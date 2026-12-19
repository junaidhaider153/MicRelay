---
name: audit-mutex-security
description: "Security & concurrency audit guardrail: verifies single-speaker mutex, fail-closed revocation, short token TTLs, Zod validation, and zero secret leakage."
---
# /audit-mutex-security — Adversarial Security & Mutex Audit

Inspect `apps/api/` and `packages/contracts/` against all invariants in `AGENTS.md`:
1. Confirm `approve` uses `SELECT ... FOR UPDATE` AND relies on partial unique index `one_active_speaker_per_room`.
2. Confirm concurrent approval integration test passes (two simultaneous approvals -> exactly 1 `200 OK`, 1 `409 CONFLICT`), and that it still holds with the row lock removed (index-only -> `23505` mapped to 409).
3. Confirm every speaker-end path (cut, finish, timeout, grace expiry, disconnect, kick, room end, recovery) goes through the single fail-closed flow: `REVOKING` -> `MediaService.revokeSpeakerPublish()` -> close session; and stays `REVOKING` if the SFU call fails.
4. Confirm an unapproved participant cannot publish even if a modified client ignores PTT UI and attempts `room.localParticipant.publishTrack()`.
5. Confirm `LIVEKIT_API_SECRET` and `SESSION_JWT_SECRET` never appear in `apps/web` (including `VITE_*` vars and the built `dist/`), API responses, or logs; confirm tokens are never in query strings.
6. Confirm short media token TTL (`<= 180s`) and removed participants cannot be reissued tokens.
7. Confirm restart-safety: persisted deadlines, boot recovery, and graceful shutdown cut any active speaker.
8. Confirm `speaker:grant` is emitted only to `participant:<id>` and `speaker:approved` has zero token fields.
Report pass/fail per check and fix any violation before commit.
