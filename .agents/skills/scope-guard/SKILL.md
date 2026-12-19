---
name: scope-guard
description: "Guardrail: halts scope creep during development by checking every file and dependency against the active ticket and MVP boundaries."
---
# /scope-guard — MVP Scope Guard

Pause and audit the current working diff:
1. Which ticket (`T#.#`) in `docs/DEVELOPMENT_PLAN.md` owns every modified file? Revert anything outside the active ticket.
2. Are any non-MVP features creeping into Phases 0–3 (video tracks, multi-speaker mixing/MCU, audio recording, AI summaries/transcription, billing, Redis, Coturn)? Strip them immediately.
3. Are all new packages MIT/Apache-2.0/ISC licensed and on the allowlist in `docs/TRD.md` §8?
4. Does `apps/api` keep LiveKit isolated inside `MediaService.ts`?
Run `pnpm run gate` and report what was trimmed.
