# AI Agent Architecture & Documentation — MicRelay

**Document Version:** 1.2 | **Date:** 2026-12-18  
**Config Single Source of Truth:** `configs/agent.yaml`  
**Scope Boundary:** This document defines TWO distinct agent architectures:
1. **Part A — Post-MVP Runtime AI Q&A Assistant (`Phase 5`, Strictly Opt-In):** Real-time LiveKit Agents participant for live projector captions, text-question deduplication, and grounded post-event Q&A digests. **Disabled by default in MVP (`ADR-008`).**
2. **Part B — Development-Time AI Coding Agent Workflow (`Phase 0–5`):** How Google Antigravity, Claude Code, Cursor, and LiveKit's Docs MCP server build and verify MicRelay with minimal planning overhead.

---

## Part A: Post-MVP Runtime AI Q&A Assistant (Phase 5 Only)

### A.1 Core Privacy & Authority Invariants
1. **Zero Recording in MVP (`ADR-008`):** `configs/agent.yaml` pins `post_mvp_voice_agent.enabled: false`. No audio is streamed to any STT or LLM provider in Phases 0–4.
2. **Explicit Organizer Opt-In + Attendee Disclosure:** When enabled in Phase 5 (`rooms.ai_captions_enabled = true`), `/join/:code` displays an explicit consent notice before mic capture, and `/projector/:roomId` shows a persistent `LIVE CAPTIONS ACTIVE` badge.
3. **Zero Raw Audio Persistence:** The agent processes ephemeral WebRTC PCM frames in memory and discards audio immediately after transcription (`store_raw_audio: false`). Transcripts auto-purge after 24 hours unless exported by the organizer.
4. **Human Host Floor Authority (`ADR-014`):** The AI agent is **strictly advisory and receive-only**. It NEVER holds `canPublish`, NEVER autonomously approves or cuts speakers, and NEVER modifies the single-speaker mutex.

### A.2 Framework Selection: LiveKit Agents SDK (Verified December 2026)
Because MicRelay already routes approved speaker audio through **LiveKit SFU**, the natural Phase 5 framework is the open-source **LiveKit Agents SDK** (Apache-2.0, Python or Node.js):
- Joins the existing LiveKit room as a programmatic receive-only participant (`identity: "agent-qa-<roomId>"`) ONLY when `rooms.ai_captions_enabled === true`.
- Consumes the single approved speaker's remote audio track directly from the SFU with zero extra microphone setup or browser loopback.
- Uses a modular STT -> LLM pipeline (e.g., Deepgram / Whisper / LiveKit Inference for multilingual English + Urdu/Roman Urdu captioning; Groq or Gemini for fast structured Q&A summarization).
- Publishes live caption text packets via LiveKit Data Channels or the MicRelay Control API to `/projector/:roomId`.

### A.3 Phase 5 Runtime Architecture Diagram

```mermaid
flowchart LR
    SFU["LiveKit SFU<br/>(1 Active Speaker Track)"] -->|"Subscribe Receive-Only<br/>(Only if ai_captions_enabled)"| LKA["LiveKit Agent Worker<br/>(Apache-2.0 SDK)"]
    LKA -->|"Ephemeral PCM<br/>(Zero Disk Storage)"| STT["Streaming STT<br/>(Confidence >= 0.65)"]
    STT -->|"Verified Captions"| PROJ["Projector Live Captions<br/>+ Ephemeral Session Buffer"]
    API["MicRelay Control API<br/>(Text Q&A Queue)"] -->|"Read-Only Tool Calls"| ORCH["Single Typed LLM Orchestrator<br/>(Zod / Pydantic Structured Output)"]
    PROJ -->|"Timestamped Turns"| ORCH
    ORCH -->|"Advisory Duplicate Cluster Badges"| HOST["Host Console<br/>(Human Approves/Rejects)"]
    ORCH -->|"Grounded Post-Event Q&A Digest"| EXP["Organizer Export (Markdown/PDF)<br/>Auto-Purge 24h"]
```

### A.4 Deterministic Tool Catalog & Grounding Policy (Phase 5)
Following evidence-first agent engineering (no ungrounded generation):
- **Tool 1 — `get_room_text_questions(roomId)`:** Reads queued/answered `TEXT` questions from PostgreSQL (`speaker_requests`).
- **Tool 2 — `cluster_similar_questions(questions[])`:** Groups duplicate text questions (e.g., 4 students asking about exam grading) and returns advisory cluster tags for the host console.
- **Tool 3 — `get_session_transcript_turns(roomId)`:** Returns timestamped, speaker-attributed turns with ASR confidence scores.
- **Grounding & Abstention Rules:**
  - Any spoken turn with ASR confidence `< 0.65` is marked `[inaudible / low confidence]` rather than hallucinated.
  - Every bullet in the post-event Q&A digest MUST cite `{ displayName, timestamp, requestType: "VOICE" | "TEXT" }`.
  - No multi-agent swarm frameworks; one deterministic agent worker with strict Zod/Pydantic output schemas.

---

## Part B: Development-Time AI Coding Agent Architecture (Active Now)

MicRelay is structured natively for **Google Antigravity**, **Claude Code**, and **Cursor** so development begins immediately with zero planning drift:

1. **Always-On Constitution (`AGENTS.md`):** Loaded globally into every coding session (< 12,000 characters, no frontmatter). Defines conflict precedence, stack versions, and the 11 non-negotiable invariants.
2. **Scoped Rules (`.agents/rules/*.md`):** Flat directory with `always_on` and `glob` triggers governing WebRTC/mutex security, audio/PTT UX, TypeScript/Express 5 quality, and the Phase 5 AI privacy boundary.
3. **Workflows (`.agents/workflows/*.md`) and Guardrail Skills (`.agents/skills/<name>/SKILL.md`):** Workflows are slash commands: `/bootstrap`, `/next-ticket`, `/phase-0-audio-poc` … `/phase-5-ai-agent`. Guardrail skills `/audit-mutex-security`, `/scope-guard`, `/docs-sync` are auto-matched by description and can also be named explicitly.
4. **Optional LiveKit Docs MCP & Skills:** LiveKit officially ships coding-agent skills (`npx skills add livekit/agent-skills`) and a Docs MCP server (`https://docs.livekit.io/mcp/`) so your coding agent always queries current 2026 LiveKit v2 APIs instead of hallucinating outdated v1 methods.
5. **Automated Consistency Gate (`scripts/check_consistency.mjs`):** Verifies frontmatter, 12,000-character Antigravity rule/workflow limits, `one_active_speaker_per_room` SQL presence, and `configs/*.yaml` invariants on every commit.
