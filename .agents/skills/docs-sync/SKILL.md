---
name: docs-sync
description: "Guardrail: synchronizes configs/*.yaml, database/prisma/schema.prisma, packages/contracts, and docs/ then runs check_consistency.mjs."
---
# /docs-sync — Documentation & Contract Sync

1. Run `node scripts/check_consistency.mjs` to detect drift across `AGENTS.md`, `.agents/`, `configs/`, `database/`, `packages/contracts/`, and `docs/`.
2. Verify any new REST endpoint or Socket.IO event is documented in `docs/API_DOCUMENTATION.md` AND defined in `packages/contracts/src/`.
3. Verify any new schema column or index is reflected in `database/prisma/schema.prisma`, `database/sql/`, and `docs/DATABASE_SCHEMA.md`.
4. Verify any architectural change has an entry in `docs/DECISION_LOG.md`.
5. Re-run `node scripts/check_consistency.mjs` until 100% green.
