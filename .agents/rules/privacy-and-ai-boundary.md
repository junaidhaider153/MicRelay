---
trigger: always_on
description: "Zero default audio recording (ADR-008) and strict Phase 5 gating for AI agent features."
---
# Privacy & Post-MVP AI Boundary Rules

1. **No Recording by Default (ADR-008):** Do NOT record, buffer to disk, or stream raw microphone audio to third-party STT/LLM APIs in Phases 0–4.
2. **Phase 5 Gate:** `configs/agent.yaml` MUST keep `post_mvp_voice_agent.enabled: false` until MVP + Venue Pilot gates are signed off.
3. **Human Host Authority:** Even in Phase 5, AI agents NEVER autonomously approve, reject, or cut speakers. Human hosts retain 100% floor authority.
4. **Clean Logs:** Never log JWT tokens, LiveKit API secrets, invite tokens, or raw audio frames. Audit logs store moderation metadata only (`actor_type`, `actor_id`, `action`, `subject_id`, `room_id`, `created_at`).
