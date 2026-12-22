# API & Real-Time WebSocket Contract — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18  
**Shared Runtime Schemas:** `packages/contracts/src/schemas.ts`, `packages/contracts/src/events.ts`  
**Base URL:** `/api/v1` (Express 5, same origin as the SPA — no CORS in production; Vite proxies in dev) | **Realtime Namespace:** Socket.IO `/` (authenticated handshake)

---

## 1. Global Conventions & Error Envelope

* **Authentication:**
  * Host endpoints require `Authorization: Bearer <host_jwt>` (`aud: "micrelay:host"`).
  * Projector display uses a read-only `Authorization: Bearer <projector_jwt>` (`aud: "micrelay:projector"`) — can read `GET /snapshot` and subscribe to public room Socket.IO events, with ZERO moderation privileges (ADR-015).
  * Participant endpoints require `Authorization: Bearer <participant_jwt>` (`aud: "micrelay:participant"`).
  * `actorId` and `role` are ALWAYS derived from the verified JWT — never accepted from request bodies.
* **Idempotency & naming:** `requestId` always means the **server row id** of a queue item (route param / `queue:cancel`). Client retry safety uses a client-generated UUID `idempotencyKey` in the body of every mutating call (`requests`, `approve`, `reject`, `complete`, `cut`, `finish`, `remove`).
* **Token lifecycle:** host, projector and participant JWTs live `auth.*_session_ttl_hours` (default 12 h) and never outlive the room. Clients persist them (`docs/TDD.md` §2.7): host `localStorage`, projector URL fragment (`#pt=`), attendee `localStorage`. Tokens are never placed in query strings or logs. LiveKit join tokens are separate, short-lived media tokens (host: `POST …/media/host-token`; speaker: 180 s via `speaker:grant`).
* **Proxy awareness:** the API sets `trust proxy` so rate limits use the real client IP behind the hosting platform.
* **Standard Error Response Envelope:**
```json
{
  "error": {
    "code": "ACTIVE_SPEAKER_EXISTS",
    "message": "Another participant is already authorized to speak in this room.",
    "details": {
      "roomId": "9f2a...",
      "roomStateVersion": 14
    }
  }
}
```
Common error codes: `VALIDATION_ERROR` (400), `UNAUTHORIZED` (401), `FORBIDDEN` (403), `ROOM_NOT_FOUND` (404), `ROOM_LOCKED` (409), `ROOM_REVOKING` (409), `ACTIVE_SPEAKER_EXISTS` (409), `REQUEST_NOT_FOUND` (404), `REQUEST_NOT_ACTIONABLE` (409), `PARTICIPANT_NOT_CONNECTED` (409), `NOT_ACTIVE_SPEAKER` (403), `PARTICIPANT_REMOVED` (403), `RATE_LIMITED` (429), `MEDIA_UNAVAILABLE` (503). PostgreSQL `23505` on `one_active_speaker_per_room` is always mapped to `ACTIVE_SPEAKER_EXISTS`.

---

## 2. REST API Endpoint Reference (`/api/v1`)

### 2.1 System Health
* **`GET /api/v1/health`** (Public)
  * Returns DB connectivity, LiveKit configuration readiness (without secrets), and build version.

### 2.2 Room Lifecycle
| Method & Route | Actor | Purpose |
| :--- | :--- | :--- |
| `POST /api/v1/rooms` | Host | Create room; returns `roomId`, `publicCode` (6 chars), `inviteUrl` (192-bit token), `hostToken`, read-only `projectorToken`, and host receive-only `livekitToken`. |
| `GET /api/v1/rooms/:roomId` | Host | Fetch full host moderation state, room metadata, and audit summary. |
| `POST /api/v1/rooms/:roomId/join` | Public / Attendee | Join by `inviteToken` (read from the URL fragment `#t=`, sent in the JSON body) or `publicCode` + `displayName` (+ optional `seatLabel`). Rate-limited (`300/min/IP` for shared venue Wi-Fi NATs). Returns ephemeral `participantToken` and initial `snapshot`. **Zero LiveKit credentials issued.** |
| `GET /api/v1/rooms/lookup/:publicCode` | Public | Rate-limited (`20 failed lookups/min/IP`; successful lookups are skipped so shared venue Wi-Fi is not throttled) lookup converting 6-char short code into `roomId` and room title/status (never leaks host secrets). |
| `GET /api/v1/rooms/:roomId/snapshot` | Host / Participant | Authoritative `RoomSnapshot` + `roomStateVersion` for initial render and reconnect reconciliation. |
| `POST /api/v1/rooms/:roomId/lock` | Host | Idempotently set `rooms.locked` (`{ "locked": true | false }`, `LockRoomBodySchema`). Locked rooms reject new joins and new requests; already-queued requests can still be approved. |
| `POST /api/v1/rooms/:roomId/media/host-token` | Host | Issue a fresh host LiveKit token (`canSubscribe: true`, mic-only `canPublish: true` for opt-in Talkback PTT; call after *Start Audio Engine* and after any page refresh; ADR-027). |
| `POST /api/v1/rooms/:roomId/media/listener-token` | Participant | Opt-in (OFF by default) strict receive-only LiveKit token (`canPublish: false, canSubscribe: true`) for hybrid/remote attendees to hear Host Talkback; enforced under server cap `MAX_REMOTE_LISTENERS_PER_ROOM` (default `25`, returns `429 RATE_LIMITED` when full or disabled; ADR-027). |
| `POST /api/v1/rooms/:roomId/spotlight` | Host | Spotlight a queued `TEXT` question on `/projector/:roomId` (`{ "requestId": "<uuid>" | null }`, `SpotlightTextBodySchema`). |
| `POST /api/v1/rooms/:roomId/end` | Host | Terminate room (`ENDED`), revoke active speaker, close LiveKit room, broadcast `room:ended`. |

#### Example: `POST /api/v1/rooms`
Request:
```json
{ "title": "BSCS Final Year AI Seminar Q&A", "maxSlotSeconds": 60 }
```
Response (`201 Created`):
```json
{
  "roomId": "6b6e0d2e-9c12-4a28-9a51-20c11b021a77",
  "title": "BSCS Final Year AI Seminar Q&A",
  "publicCode": "K7M4P9",
  "inviteUrl": "https://micrelay.app/join/K7M4P9#t=8a7f...192bit",
  "hostToken": "eyJhbGci...",
  "projectorToken": "eyJhbGci...read-only...",
  "hostMedia": {
    "livekitUrl": "wss://project.livekit.cloud",
    "token": "eyJhbGci...receive-only...",
    "expiresAt": "2026-12-18T17:30:00.000Z"
  },
  "snapshot": { "...": "RoomSnapshot" }
}
```

### 2.3 Queue & Moderation Endpoints
| Method & Route | Actor | Purpose |
| :--- | :--- | :--- |
| `POST /api/v1/rooms/:roomId/requests` | Participant | Submit `VOICE` hand-raise or `TEXT` question (`idempotencyKey`, `requestType`, `textBody?`). Idempotent; returns the row `id`. |
| `DELETE /api/v1/rooms/:roomId/requests/:requestId` | Participant | Cancel own pending `QUEUED` request. |
| `POST /api/v1/rooms/:roomId/requests/:requestId/approve` | Host | Atomic mutex transaction -> create `speaking_sessions` -> issue 180s LiveKit publish token -> push privately to speaker. |
| `POST /api/v1/rooms/:roomId/requests/:requestId/reject` | Host | Reject/dismiss a pending request (voice or text) with optional `reason`; writes `audit_logs`. |
| `POST /api/v1/rooms/:roomId/requests/:requestId/complete` | Host | Mark a `TEXT` question answered (`COMPLETED`); clears spotlight if it was spotlighted. |
| `POST /api/v1/rooms/:roomId/speaker/finish` | Active speaker | Speaker ends own turn (`PARTICIPANT_FINISHED`); `403 NOT_ACTIVE_SPEAKER` for anyone else. |
| `POST /api/v1/rooms/:roomId/speaker/ack-live` | Host | **Primary "mic armed" confirmation (ADR-024):** Host Console sends `{ sessionId, idempotencyKey }` when it sees the speaker's track arrive. Always enabled; idempotent; first of ack/webhook wins. |
| `POST /api/v1/rooms/:roomId/speaker/cut` | Host | Fail-closed emergency cut: set `REVOKING` -> revoke LiveKit `canPublish` + `removeParticipant` -> close session -> set `OPEN`. |
| `POST /api/v1/rooms/:roomId/participants/:participantId/remove` | Host | Kick (`ban:false`) or ban (`ban:true`) an attendee; revokes any active speaking slot and rejects the old participant token. Best-effort: a banned person can rejoin as a new participant — use Lock room for hard stops. |
| `POST /api/v1/webhooks/livekit` | LiveKit SFU | **Optional hardening (T2.6).** Signed webhooks (`application/webhook+json`, raw body, `WebhookReceiver`): `track_published` ⇒ same arm transition as `ack-live`; `participant_left` ⇒ end session; `participant_joined` with no matching active session identity ⇒ `removeParticipant`. Returns 404 unless `LIVEKIT_WEBHOOKS_ENABLED=true`. |

---

## 3. Socket.IO Control Event Catalog

### 3.1 Handshake & Authentication
Clients connect with `auth: { token: hostToken | participantToken, roomId }`. The gateway verifies the JWT, checks `participant.connectionState !== 'BANNED'`, joins the socket to:
- Room channel `room:<roomId>` (public room state broadcasts)
- Private socket channel `participant:<participantId>` (used EXCLUSIVELY for delivering the short-lived `livekitToken` on approval)
- Host channel `host:<roomId>` (host-only telemetry and alerts)

### 3.2 Event Inventory

| Event | Direction | Payload Contract (`@micrelay/contracts`) | Notes |
| :--- | :--- | :--- | :--- |
| `room:join` | Client -> Server | `{ roomId }` | Joins authenticated control room; triggers immediate `room:snapshot`. |
| `room:snapshot:request` | Client -> Server | `{ roomId }` | Called after every Socket.IO reconnect to reconcile state. |
| `room:snapshot` | Server -> Client | `RoomSnapshotEventSchema` | Complete authoritative room, queue (each `QueueItem` includes `connectionState` so the host can display `"Offline"` and disable approval for disconnected rows), activeSpeaker, and `roomStateVersion`. |
| `participant:joined` | Server -> Host & Projector | `EventEnvelopeMeta + ParticipantSummary` | Updates live attendee counter on Host Console & Projector without flooding attendee sockets (MR-08). |
| `participant:left` | Server -> Host & Projector | `EventEnvelopeMeta + { participantId }` | Presence update after disconnect grace check (routed to Host & Projector). At server boot (before listening), stale `CONNECTED` participants are reset to `DISCONNECTED` and placed into the grace window. |
| `queue:raise-hand` | Client -> Server | `{ idempotencyKey }` | Shorthand control event delegating to `queueService.createRequest(VOICE)`. |
| `queue:submit-text` | Client -> Server | `{ idempotencyKey, textBody }` | Shorthand control event delegating to `queueService.createRequest(TEXT)`. |
| `queue:cancel` | Client -> Server | `{ requestId }` | Withdraws pending request. |
| `queue:updated` | Server -> Host | `QueueUpdatedPayloadSchema` | Full queue broadcast **exclusively to `host:<roomId>`** after PostgreSQL commit, coalesced monotonically over rapid bursts (MR-08), including FR-21 disconnect-grace cancellations. |
| `queue:position` | Server -> Attendee / Projector | `QueuePositionPayloadSchema` | Compact queue update (`voiceRank`, `totalVoiceQueued`, `myRequests`) emitted to `participant:<id>` **only** when their own `(voiceRank, myRequests)` changes, and to `projector:<roomId>` (`myRequests: []`) only when `totalVoiceQueued` changes (MR-08). |
| `speaker:approved` | Server -> Room | `SpeakerApprovedPublicPayloadSchema` | Public room announcement (display name, seat, slot duration). **Schema contains ZERO token/URL fields.** |
| `speaker:grant` | Server -> Private Socket | `SpeakerApprovedPrivatePayloadSchema` | **Emitted EXCLUSIVELY to `participant:<id>`.** Carries short-TTL (`<=180s`) `livekitToken`, `livekitUrl`, `tokenExpiresAt`, and `armDeadlineAt` (arm the mic before this). |
| `spotlight:updated` | Server -> Room | `SpotlightUpdatedPayloadSchema` | Updates or clears spotlighted `TEXT` question on Projector Mode. |
| `speaker:started` | Server -> Room | `SpeakerStartedPayloadSchema` (`sessionId`, `participantId`, `trackLiveAt`, `slotDeadlineAt`) | "Mic armed": emitted once the webhook / host ack confirms the speaker track is published (muted, PTT-ready). Slot clock starts here. |
| `speaker:ended` | Server -> Room | `SpeakerEndedPayloadSchema` | Emitted after fail-closed revocation & DB commit. |
| `moderation:cut` | Host -> Server | `{ idempotencyKey }` | Hotkey (`Spacebar`) low-latency alias to `moderationService.cutActiveSpeaker()`. |
| `host:level` | Host -> Server | `AudioLevelPayloadSchema` (`level` 0–1) | **P1, optional.** Host console emits ≤ 8 Hz meter values (numbers only, never audio). |
| `audio:level` | Server -> Projector | `AudioLevelPayloadSchema` | **P1, optional.** Relays host-originated level to projector sockets only; drops events not from the host. |
| `room:locked` | Server -> Room | `EventEnvelopeMeta + { locked: boolean }` | Notifies clients when joins/requests are paused. |
| `room:ended` | Server -> Room | `EventEnvelopeMeta` | Terminal room closure; clients clear local tracks and disable controls. |
| `control:error` | Server -> Client | `{ code, message, idempotencyKey? }` | Non-fatal validation, mutex conflict, or fail-closed SFU alert. |

### 3.3 Ordering & Version Reconciliation Rules
1. Every broadcast carries `eventId` (UUID), `roomId`, `serverTimestamp`, and monotonic `roomStateVersion`.
2. Clients discard any incremental event whose `roomStateVersion <= localVersion`.
3. If a client observes a version gap (`event.roomStateVersion > localVersion + 1`), it immediately emits `room:snapshot:request` to resync from PostgreSQL.

### 3.4 Per-Socket Event Limits
Hand-rolled token bucket per socket (defaults in `configs/room_policy.yaml` → `rate_limits`): `queue:*` 5/10 s, `moderation:cut` 10/10 s (cut is idempotent), `host:level` 10/s, snapshot requests 5/10 s. Excess events get `control:error RATE_LIMITED`; repeated abuse disconnects the socket.
