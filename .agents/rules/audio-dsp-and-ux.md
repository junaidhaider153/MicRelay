---
trigger: glob
globs: "apps/web/**/*, configs/audio_dsp.yaml"
description: "Browser audio capture, Push-to-Talk, iOS Safari unlock, and experimental DSP guardrails."
---
# Audio, Push-to-Talk & Frontend Rules

1. **Two Distinct Permissions:** Never equate host approval with browser microphone permission. Always explain browser mic consent separately and provide recovery instructions if `NotAllowedError` occurs.
2. **PTT Safety:** Release, `pointercancel`, `touchcancel`, `visibilitychange` (tab hidden), `blur`, or WebSocket disconnect MUST immediately mute/unpublish the local mic track so a stuck touch event never leaves a hot mic.
3. **iOS Safari & Autoplay Compliance:** Host MUST click an explicit `"Start Audio Engine"` button to create/resume `AudioContext`. Attendees MUST tap an explicit *Enable Mic* button after approval (gesture -> `getUserMedia` -> connect -> publish a MUTED track, ADR-020); the Talk button then only mutes/unmutes.
4. **Experimental DSP Disclaimer:** Host-side Web Audio DSP (HPF 120 Hz, optional noise gate, compressor) MUST have a one-click Bypass toggle and NEVER be marketed as a brick-wall peak limiter or feedback-immunity guarantee.
5. **Zero Login Friction for Attendees:** Audience join via QR/short code requires ONLY display name + ephemeral session cookie/token. Never collect phone numbers, emails, or student IDs in MVP.
6. **Host Spacebar Cut:** capture-phase `keydown` for `Space` that calls `preventDefault()`, ignores `event.repeat` and inputs/textareas, and never activates a focused button.
7. **Unicode Names:** render display names/questions with `dir="auto"`, never `dangerouslySetInnerHTML`.
8. **Accessible Projector & Mobile UX:** Projector view must render high-contrast QR + short code + glowing `ON AIR` banner + ON AIR indicator readable from 15 meters away (level meter optional, host-relayed).
