---
trigger: always_on
description: "Non-negotiable control/media plane separation, single-speaker mutex, and LiveKit token security rules."
---
# WebRTC, Security & Mutex Rules

1. **Control vs. Media Plane (ADR-003, ADR-027):** Audience participants MUST join ONLY via HTTPS/WSS (`Express + Socket.IO`). Never issue a LiveKit token on room join, and never issue a publish-capable grant (`canPublish: true`) to an unapproved attendee. Opt-in remote listeners (OFF by default) may only receive strict receive-only tokens (`canPublish: false, canSubscribe: true`) via `POST /media/listener-token`, capped server-side by `MAX_REMOTE_LISTENERS_PER_ROOM`. Host Talkback is opt-in PTT (`canPublishSources: [MICROPHONE]`), never captures mic until enabled, and mutes local playback while held.
2. **Three-Layer Single-Speaker Mutex:**
   - Acquire `SELECT * FROM rooms WHERE id = $1 FOR UPDATE` inside a PostgreSQL transaction.
   - Rely on partial unique index `one_active_speaker_per_room` (`speaking_sessions (room_id) WHERE ended_at IS NULL`) as the database invariant.
   - Call `MediaService.createSpeakerPublishToken()` AFTER DB commit; on media failure run the compensating transaction (close session `MEDIA_GRANT_FAILED`, reset `active_speaker_id = NULL`, request back to `QUEUED`). Map PG `23505` on the index to `409 ACTIVE_SPEAKER_EXISTS`.
3. **Fail-Closed Speaker End (one flow):** cut, finish, timeout, grace expiry, disconnect, kick, room end and boot recovery all set room status `REVOKING` (the separate `locked` flag is untouched), call `MediaService.revokeSpeakerPublish()`, wait for confirmation (up to `cut_reconciliation_timeout_ms`), close `speaking_sessions`, and ONLY THEN return to `OPEN`. Deadlines live in `speaking_sessions` columns; a reaper + boot recovery enforce them across restarts.
4. **LiveKit Token Hygiene:** `LIVEKIT_API_SECRET` is server-only. Speaker tokens MUST be short-TTL (`<= 180s`, mic-only `canPublish: true, canSubscribe: true`); listener tokens MUST be strict receive-only (`canPublish: false, canSubscribe: true`). TTL only limits the INITIAL connect, so revoke with `removeParticipant(..., { revokeTokenTs })` on LiveKit Cloud and a webhook reaper elsewhere. Never reissue credentials to removed/banned participants (and remove any active `listener_` identity on kick/ban).
5. **No Raw Audio Over Socket.IO:** Never transmit PCM, WAV, or Opus audio payloads over Socket.IO or REST.
6. **Provider Boundary:** Only `apps/api/src/services/media/MediaService.ts` may import `livekit-server-sdk`.
