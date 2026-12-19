---
description: Phase 5 (T5.1-T5.4) - opt-in LiveKit Agent captions, dedup, grounded digest
---
# /phase-5-ai-agent — Opt-In AI Assistant

Only after privacy review and demand validation. Read `docs/AI_AGENT_ARCHITECTURE.md`, `configs/agent.yaml`, `.agents/rules/privacy-and-ai-boundary.md`. Agent is receive-only, disabled by default, shows consent banners, never stores raw audio, never approves speakers, abstains below confidence `0.65`, and purges transcripts within 24 h.
