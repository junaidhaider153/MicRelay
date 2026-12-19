# Antigravity Master Prompt — MicRelay (v1.3, solo developer)

Reusable prompts live as **workflows** in `.agents/workflows/*.md` (slash commands) and guardrail **skills** in `.agents/skills/`. `AGENTS.md` and `.agents/rules/*.md` load automatically.

## First Message In A New Workspace
> Read `AGENTS.md`, `.agents/rules/*.md`, `configs/*.yaml`, `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md`, `docs/MVP_FAST_TRACK.md`. Run `/bootstrap`. Then run `/phase-0-audio-poc` for ticket T0.1 only: show me a plan and wait for approval. Do not install any dependency outside `docs/TRD.md` §8. Do not build anything from Phase 1 yet.

## Workflow Map

| Command | Purpose | Tickets |
| :--- | :--- | :--- |
| `/bootstrap` | Verify Node/pnpm/Docker/.env/consistency | T0.0 |
| `/next-ticket` | Pick → plan → approve → implement → gate | any |
| `/phase-0-audio-poc` | Scaffold + prove phone→LiveKit→host audio | T0.1–T0.4 |
| `/phase-1-mvp-core` | DB mutex, rooms, queue, approve/cut/recovery, UIs | T1.1–T1.10 |
| `/phase-2-reliability-dsp` | Reconnect, projector, deploy, DSP, self-test, E2E | T2.1–T2.7 |
| `/phase-3-venue-pilot` | Load/network/acoustic evidence | T3.1–T3.4 |
| `/phase-4-prod-hardening` | Accounts, purge, self-host, runbook | T4.1–T4.4 |
| `/phase-5-ai-agent` | Opt-in AI | T5.1–T5.4 |
| `/audit-mutex-security`, `/scope-guard`, `/docs-sync` | Guardrails | — |

## Rules For Every Session
1. One ticket per conversation. 2. Plan → approval → implement. 3. `pnpm run gate` before commit. 4. The Phase 0 human gate (real phone on cellular) must pass before Phase 1. 5. Never cut an item listed under "Never cut" in `docs/ROADMAP.md` §3.

## Time-Boxed Variant
See `docs/MVP_FAST_TRACK.md` §6 (compressed 72-hour hackathon variant) and the cut list in `docs/ROADMAP.md` §3.
