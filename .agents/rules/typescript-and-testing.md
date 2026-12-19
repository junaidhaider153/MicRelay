---
trigger: always_on
description: "Strict TypeScript, Zod contract validation, Express v5, and quality gate rules."
---
# TypeScript, Contracts & Quality Rules

1. **TypeScript Strictness:** `strict: true`, `noUncheckedIndexedAccess: true`, zero `any` in production code (`apps/api`, `apps/web`, `packages/contracts`).
2. **Shared Runtime Validation:** Every REST request body, query param, and Socket.IO payload MUST be parsed with Zod schemas exported from `@micrelay/contracts`.
3. **Express v5 Conventions:** Use Express 5 native async error propagation; do NOT use legacy Express 4 regex sub-expressions in route paths (`/:id(\d+)` is invalid in Express 5; validate params with Zod instead).
4. **Server-Authoritative State:** Derive `actorId` and `role` solely from verified session tokens. Assign queue `sequence_no` and `room.version` strictly on the server inside DB transactions.
5. **Idempotency:** All mutating host/participant commands (`raise-hand`, `approve`, `reject`, `complete`, `cut`, `finish`, `remove`) MUST require a client-generated `idempotencyKey` UUID for safe retries (`requestId` always means the server row id).
6. **Express 5 wildcard:** named wildcards only (`/{*splat}`); `"*"` throws.
7. **Honest Reporting:** Never claim unverified latency, concurrency, or market metrics in code comments, UI copy, or documentation.
