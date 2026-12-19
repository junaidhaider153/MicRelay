# Antigravity Developer Guide — MicRelay (Solo Workflow)

**Document Version:** 1.3 | **Date:** 2026-12-18

## 1. How This Repo Plugs Into Antigravity

| Layer | File(s) | Behavior |
| :--- | :--- | :--- |
| Always-on constitution | `AGENTS.md` (no frontmatter) | Loaded into every conversation. **Rule files are limited to 12,000 characters each.** |
| Scoped rules | `.agents/rules/*.md` (flat folder) | Frontmatter `trigger: always_on` or `glob`. |
| **Workflows (slash commands)** | `.agents/workflows/*.md` | Type `/name` in the agent chat: `/bootstrap`, `/next-ticket`, `/phase-0-audio-poc` … `/phase-5-ai-agent`. Each ≤ 12,000 chars. |
| Guardrail skills | `.agents/skills/<name>/SKILL.md` | `audit-mutex-security`, `scope-guard`, `docs-sync`; matched by description or named explicitly. |
| Consistency gate | `scripts/check_consistency.mjs` | Validates all of the above plus docs ↔ config ↔ contracts drift. |

(Workflows are the documented explicit-command mechanism in Antigravity; skills are description-triggered. If your Antigravity build also lists skills as slash commands, they work the same way.)

## 2. One-Time Setup (15 minutes)
1. Unzip, `git init`, first commit. Open the folder in Antigravity.
2. **Terminal permissions:** with the default sandboxed terminal preset the agent may have no network, so `pnpm install` fails. Allow `registry.npmjs.org`, `binaries.prisma.sh` (Prisma engines), `github.com`, or run installs yourself in a normal terminal.
3. Optional but recommended: add LiveKit's Docs MCP (`https://docs.livekit.io/mcp/`) so the agent reads current LiveKit v2 APIs instead of guessing.
4. Use a planning-capable model for architecture tickets (T1.5–T1.7) and a fast model for UI tickets; keep **one ticket per conversation** to avoid context drift.
5. Run `/bootstrap`.

## 3. The Daily Loop
```
/next-ticket            # picks the next ticket, reads only cited docs, proposes a plan -> you approve
(agent implements; you review the diff and run the manual acceptance check)
pnpm run gate           # full gate incl. integration tests (docker compose up -d postgres first)
/scope-guard            # trim anything outside the ticket
/docs-sync              # only if endpoints/events/columns/env vars changed
git commit -m "feat(api): ... [T1.5]"
```
Use `/phase-N-*` workflows when you want the whole phase briefing in context (e.g. at the start of M1).

## 4. Prompts To Paste (when not using a workflow)
- **Plan first:** "Read AGENTS.md and `docs/DEVELOPMENT_PLAN.md` ticket T1.5 plus the TDD sections it cites. Propose a plan (files, tests, risks). Do not edit until I approve."
- **Review:** "Run /audit-mutex-security against the current diff and list violations by severity."
- **Debug audio:** "Here is the `getStats()` dump and ICE candidate type from the phone. Diagnose per `docs/TRD.md` §3 without changing the architecture."

## 5. Guardrails Specific To Agent Work
- Never let the agent add dependencies outside `docs/TRD.md` §8 or change `configs/*.yaml` values to make a test pass.
- Always have it write the failing test first for the mutex, cut, recovery and token-leak tickets.
- When the agent proposes "simplifying" the single fail-closed end flow or the persisted deadlines, reject it (ADR-004, ADR-019).
- Verify any LiveKit SDK option name against the installed typings (`node_modules/livekit-server-sdk/dist/*.d.ts`) — SDK releases are frequent.
- Keep AGENTS.md and each rule/workflow under 12,000 characters (`pnpm run check:docs` enforces it).
