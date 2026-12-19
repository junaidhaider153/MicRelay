---
description: Pick, plan and implement the next unfinished ticket from docs/DEVELOPMENT_PLAN.md
---
# /next-ticket — One-Ticket Delivery Loop

1. Read `docs/DEVELOPMENT_PLAN.md`; identify the first ticket whose dependencies are done and that is not ticked in `docs/ROADMAP.md` progress notes / git log (`[T#.#]` commit tags). State the ticket id.
2. Read only the docs sections that ticket cites (TDD/API/DB/UI/SRS) plus `AGENTS.md`.
3. Write a concise plan: files to create/change, tests to add, risks. **Stop and wait for approval.**
4. Implement test-first where the plan lists invariants (mutex, cut, recovery, security).
5. Run `pnpm run gate:quick` repeatedly; run `pnpm run gate` before finishing.
6. Run `/scope-guard`, then `/docs-sync` if any endpoint, event, column or env var changed.
7. Propose the commit message `type(scope): summary [T#.#]` and list manual acceptance checks from the ticket row.
