---
description: Hour-0 environment verification for MicRelay (no feature code)
---
# /bootstrap — Hour-0 Environment Verification

Do NOT write feature code in this workflow. Verify readiness only:
1. Read `AGENTS.md`, `.agents/rules/*.md`, `configs/*.yaml`, `docs/MVP_FAST_TRACK.md`.
2. Check `node -v` (>=24.11.0 <27), `pnpm -v` (>=10), `docker --version`. Report, do not install.
3. Confirm `.env` exists (copied from `.env.example`) with `DATABASE_URL`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `SESSION_JWT_SECRET`, `INVITE_HMAC_SECRET` set (never print secret values).
4. Run `node scripts/check_consistency.mjs`.
5. Run `docker compose up -d postgres` and confirm `pg_isready`.
6. Summarize readiness and name the next workflow: `/phase-0-audio-poc` (ticket `T0.1`).
