# Technical Design Document (TDD) — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18 | **Status:** Implementation blueprint  
**Purpose:** Concrete module boundaries, transaction algorithms, WebRTC/Socket.IO sequences, and audio engine design for immediate coding.

---

## 1. Monorepo Structure & Package Responsibilities

```text
micrelay/
├── apps/
│   ├── web/                          # Vite 8 + React 19 + React Router + Tailwind 4 (SPA, ADR-016)
│   │   ├── index.html
│   │   ├── vite.config.ts            # dev proxy /api + /socket.io -> :4000; server.allowedHosts for tunnels
│   │   └── src/
│   │       ├── main.tsx              # Router: / , /join/:code , /host/:roomId , /projector/:roomId , /poc/*
│   │       ├── pages/                # Landing, Join, HostConsole, Projector, PocHost, PocSpeaker (dev only)
│   │       ├── lib/
│   │       │   ├── apiClient.ts      # Typed REST client validating with @micrelay/contracts
│   │       │   ├── session.ts        # Persist/restore host, projector, participant tokens (see §2.7)
│   │       │   ├── socketClient.ts   # Socket.IO wrapper + backoff/jitter + snapshot sync
│   │       │   ├── livekitClient.ts  # LiveKit Room connect/publish/subscribe wrapper
│   │       │   └── hostAudioEngine.ts# Web Audio graph (HPF, compressor, gain, VU meter, optional sinkId)
│   │       └── components/           # HoldToTalkButton, QueueList, AudioMeter, QrCard
│   └── api/                          # Express 5 + Socket.IO 4.8 + Prisma 7 + LiveKit Server SDK
│       └── src/
│           ├── server.ts             # HTTP server + Express + Socket.IO bootstrap + static SPA + shutdown hooks
│           ├── config/env.ts         # Zod-validated environment & YAML policy loader
│           ├── middleware/           # authHost, authParticipant, rateLimiter, errorHandler
│           ├── routes/               # rooms.ts, webhooks.ts (LiveKit), health.ts
│           ├── services/
│           │   ├── roomService.ts        # Room lifecycle, invite HMAC, sessions/tokens, TTL
│           │   ├── queueService.ts       # Deterministic sequence_no, idempotent requests
│           │   ├── moderationService.ts  # Atomic approve mutex + fail-closed cut/revoke/finish/remove/end
│           │   ├── reaperService.ts      # Persisted-deadline enforcement + boot recovery (§2.6)
│           │   └── media/MediaService.ts # ONLY module allowed to import livekit-server-sdk
│           └── realtime/socketGateway.ts # Socket.IO auth, room fan-out, snapshot handler, event rate limits
├── packages/contracts/src/           # Shared Zod schemas, DTOs, Socket.IO event constants, LIMITS
├── database/
│   ├── prisma/schema.prisma          # Authoritative Prisma schema
│   └── sql/001_partial_unique_active_speaker.sql   # Shipped as its own `<ts>_invariants` migration (ADR-018)
├── configs/                          # room_policy.yaml, audio_dsp.yaml, agent.yaml
├── infrastructure/                   # livekit/livekit.yaml, postgres/init-test-db.sql, nginx/ (Phase 4)
├── scripts/                          # check_consistency.mjs, init_db.mjs, create_invariants_migration.mjs
└── tests/                            # unit/, integration/, e2e/, load/
```

---

## 2. Core Component Designs

### 2.1 `MediaService` Interface (`apps/api/src/services/media/MediaService.ts`)

Isolates LiveKit completely behind a provider-agnostic TypeScript interface (ADR-002). **These method names are canonical everywhere in the repo.**

```typescript
export interface MediaGrantResult {
  livekitUrl: string;
  token: string;
  expiresAt: string;
}

export interface IMediaService {
  ensureRoom(livekitRoomName: string): Promise<void>;
  createHostReceiveToken(livekitRoomName: string, hostIdentity: string): Promise<MediaGrantResult>;
  createSpeakerPublishToken(
    livekitRoomName: string,
    participantIdentity: string,
    ttlSeconds: number
  ): Promise<MediaGrantResult>;
  revokeSpeakerPublish(livekitRoomName: string, participantIdentity: string): Promise<void>;
  removeParticipant(livekitRoomName: string, participantIdentity: string, opts?: { revokeToken?: boolean }): Promise<void>;
  closeRoom(livekitRoomName: string): Promise<void>;
}
```

**LiveKit Implementation Details (`LiveKitMediaService`):**
- `createHostReceiveToken`: grant `{ roomJoin: true, room, canPublish: false, canSubscribe: true, canPublishData: false }`. Re-issued on demand by `POST /api/v1/rooms/:roomId/media/host-token`.
- `createSpeakerPublishToken`: grant `{ roomJoin: true, room, canPublish: true, canSubscribe: false, canPublishData: false, canPublishSources: [TrackSource.MICROPHONE] }`, `ttl: 180 s`, identity = **per-session** `<participants.livekit_identity>.<first 8 hex of speaking_sessions.id>` (ADR-023; derive it with one helper, e.g. `speakerIdentity(participant, sessionId)`).
- `revokeSpeakerPublish`: `roomService.updateParticipant(room, identity, { permission: { canPublish: false, canSubscribe: false, canPublishData: false } })` (unpublishes active tracks immediately), then `removeParticipant(room, identity, { revokeToken: true })`.
- `removeParticipant` calls `roomService.removeParticipant(room, identity, { revokeTokenTs })` **on LiveKit Cloud**, where `revokeTokenTs` is a **`bigint` Unix timestamp in SECONDS** (e.g. `BigInt(Math.floor(Date.now() / 1000))`; `Date.now()` milliseconds is wrong and would revoke every future token). If omitted, LiveKit defaults it to *server-now + ~1 min leeway*, so any token minted in the next minute for the **same identity** is also rejected — that is why speaker identities are per-session (ADR-023): cutting a speaker never blocks re-approving the same person a moment later (option exists in `livekit-server-sdk` ≥ 2.20; Cloud only). Self-hosted: omit and rely on the webhook reaper (§2.6). Treat `404 participant not found` as success (speaker never connected).
- Verify exact option names against the installed SDK typings and the LiveKit docs MCP before coding (SDK releases are frequent).

---

### 2.2 Atomic Speaker Approval Mutex (`moderationService.approveRequest`)

Route: `POST /rooms/:roomId/requests/:requestId/approve`, body `{ idempotencyKey }` (`requestId` is the **route param** = target row id).

```text
1. Validate host JWT (aud micrelay:host, sub = roomId) + Zod body { idempotencyKey, reason? }.
2. Idempotency: if speaking_sessions exists with (room_id, idempotency_key), return its existing grant.
3. BEGIN PostgreSQL Transaction:
   a. SELECT * FROM rooms WHERE id = $roomId FOR UPDATE;
   b. Assert room.status = 'OPEN' (reject 409 ROOM_REVOKING / ROOM_ENDED). `locked` only pauses NEW joins and NEW requests;
      the host may still approve requests that were already queued.
   c. Assert room.active_speaker_id IS NULL (reject 409 ACTIVE_SPEAKER_EXISTS).
   d. SELECT * FROM speaker_requests WHERE id = $requestId AND room_id = $roomId FOR UPDATE;
   e. Assert status = 'QUEUED' and request_type = 'VOICE' (else 409 REQUEST_NOT_ACTIONABLE).
   f. Assert participant.connection_state = 'CONNECTED' (else 409 PARTICIPANT_NOT_CONNECTED).
   g. INSERT INTO speaking_sessions (room_id, participant_id, request_id, idempotency_key,
        arm_deadline_at = NOW() + approval_grace_seconds, ended_at = NULL);
      -- Backstopped by partial unique index one_active_speaker_per_room.
      -- Map PostgreSQL error 23505 on that index to 409 ACTIVE_SPEAKER_EXISTS (verified: without the row lock the
      -- index alone still lets exactly one writer win).
   h. UPDATE speaker_requests SET status = 'APPROVED';
   i. UPDATE rooms SET active_speaker_id = $participantId, version = version + 1, last_activity_at = NOW();
   j. INSERT INTO audit_logs (room_id, actor_type='HOST', action='SPEAKER_APPROVED', subject_id, metadata);
4. COMMIT.
5. MediaService.createSpeakerPublishToken(room.livekitRoomName, speakerIdentity(participant, session.id), 180).
   - ON FAILURE: compensating tx — close the session (end_reason 'MEDIA_GRANT_FAILED'), request back to 'QUEUED',
     rooms.active_speaker_id = NULL, version + 1. Return 503 MEDIA_UNAVAILABLE. DO NOT emit speaker:approved.
6. Emit `speaker:grant` (private payload WITH livekitToken/livekitUrl/tokenExpiresAt/armDeadlineAt) ONLY to `participant:<id>`.
7. Emit `speaker:approved` (public payload, ZERO token fields) + `queue:updated` to `room:<roomId>`.
8. reaperService.track(sessionId) — deadlines are already persisted; no in-memory-only timers (§2.6).
```

---

### 2.3 Fail-Closed Speaker End Flow (`moderationService.endActiveSession(reason)`)

One internal function serves **host cut**, **speaker finish**, **timeout**, **grace expiry**, **disconnect**, **participant removal**, **room end**, and **server recovery**; only `reason` differs.

```text
1. Authorization by caller: host cut/remove/end -> host JWT; finish -> participant JWT must equal active speaker.
2. BEGIN TX:
   a. SELECT * FROM rooms WHERE id = $roomId FOR UPDATE;
   b. If no active session (ended_at IS NULL) and status <> 'REVOKING': return 200 idempotent no-op.
   c. UPDATE rooms SET status = 'REVOKING', version = version + 1;   -- `locked` is untouched, so nothing to "restore".
   d. Load the active speaking_session.
3. COMMIT.  (REVOKING blocks every new approval.)
4. MediaService.revokeSpeakerPublish(...) with `cut_reconciliation_timeout_ms` (8000) and ONE fast retry.
   - IF SFU CONFIRMATION FAILS: stay in REVOKING (fail closed). Emit `control:error` CRITICAL to the host
     ("Mute the physical mixer channel, then Force Reconcile"). The reaper keeps retrying every few seconds.
5. BEGIN TX:
   a. UPDATE speaking_sessions SET ended_at = NOW(), end_reason = $reason;
   b. UPDATE speaker_requests SET status = 'COMPLETED', resolved_at = NOW();
   c. UPDATE rooms SET status = CASE WHEN $reason = 'ROOM_ENDED' THEN 'ENDED' ELSE 'OPEN' END,
                       active_speaker_id = NULL, version = version + 1;
   d. INSERT INTO audit_logs (action 'SPEAKER_CUT' | 'SPEAKER_FINISHED' | ...);
6. COMMIT, then broadcast `speaker:ended` + `queue:updated` with new `roomStateVersion`.
```
Wrappers: `cutActiveSpeaker` (host, `HOST_CUT`), `finishSpeaking` (speaker, `PARTICIPANT_FINISHED`), `removeParticipant` (host; if target is the speaker use `PARTICIPANT_REMOVED`, then mark `REMOVED`/`BANNED`, `MediaService.removeParticipant`), `endRoom` (`ROOM_ENDED`, then `closeRoom`).

---

### 2.3b "Mic Armed" Verification (`speaker:started`, `track_live_at`)

"Armed" = the speaker's microphone track is **published (muted, PTT-ready)**. This starts the slot clock (`slot_deadline_at = track_live_at + max_slot_seconds`), moves the request `APPROVED → SPEAKING`, and broadcasts `speaker:started`.
- **Primary path (always on, ADR-024):** the authenticated Host Console calls `POST /rooms/:roomId/speaker/ack-live` `{ sessionId }` as soon as it sees `TrackSubscribed` for the speaker's identity. The host is the party that actually hears the audio, so this confirms the *whole* path (phone → SFU → host), needs no public URL, and cannot be misconfigured. The server validates that `sessionId` equals the active session and is idempotent. Attendee clients can never self-declare `track_live_at`.
- **Optional hardening (T2.6, `LIVEKIT_WEBHOOKS_ENABLED=true`):** `POST /api/v1/webhooks/livekit` (raw body, `Content-Type: application/webhook+json`, verified with `WebhookReceiver`): `track_published` (same arm transition; first of webhook/ack wins), `participant_left` (end session), `participant_joined` whose identity is not the derived identity of an active session → `removeParticipant` (self-host token-reuse defense). Configure the URL in LiveKit Cloud project settings. The MVP is safe without it: cuts use per-session identities + `revokeTokenTs` (Cloud) and the control-socket disconnect rule.

---

### 2.4 Host Web Audio Engine (`apps/web/src/lib/hostAudioEngine.ts`)

```typescript
export interface HostDspConfig {
  dspEnabled: boolean;        // Defaults to false (bypass) per ADR-010
  hpfHz: number;              // 120 Hz default
  compressorEnabled: boolean; // Experimental smoothing, NOT a brick-wall limiter
  masterGain: number;         // 0.0 - 1.5
  muted: boolean;             // Host instant panic mute
  outputDeviceId?: string;    // Optional (P1): AudioContext.setSinkId on Chromium; Safari/Firefox use OS default
}
```
- **Explicit initialization:** `init()` runs inside the click handler of "Start Audio Engine": `new AudioContext({ latencyHint: "interactive" })`, `await ctx.resume()`, then request the host media token and connect to LiveKit (host only occupies a LiveKit participant-minute after this click).
- **Track attachment:** on `TrackSubscribed` for a remote audio track, attach `track.mediaStreamTrack` to a `MediaStreamAudioSourceNode`, and also attach a muted `<audio>` element (Chromium needs an active element to pump WebRTC audio into Web Audio).
- **Metering:** `AnalyserNode` RMS/peak dBFS at ~30 fps via `requestAnimationFrame`.
- **Test tone:** 440 Hz, −18 dBFS, 800 ms.
- **Host laptop hygiene (documented in UI):** wired power, disable sleep, keep the console in its own window, exclude the site from Chrome Memory Saver; Wake Lock while the console is open.

---

### 2.5 Mobile Arm-then-Talk State Machine (`HoldToTalkButton.tsx`, ADR-020)

Rationale: connecting WebRTC and requesting the microphone inside the *first press* adds 1–3 s of latency and trips iOS gesture rules. Instead the speaker **arms** once (a tap), then talks with zero-latency mute toggling.

States: `QUEUED` → `APPROVED_READY` ("Enable Mic" button) → `REQUESTING_MIC` → `CONNECTING_MEDIA` → `ARMED_MUTED` (track published, muted) ⇄ `TRANSMITTING` (button held, unmuted) → `ENDED`.
- **Arming:** on tap run `createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 })`, `await track.mute()` **before** `room.localParticipant.publishTrack(track)` (verify no audio blip in the M1 PoC; fall back to publish-then-mute only if needed). Must complete within `arm_deadline_at` (30 s).
- **Talking:** `pointerdown` → `track.unmute()`; release → `track.mute()`. Mic stays acquired while armed so the OS mic indicator is on; the UI says "Mic ready — hold to talk".
- **Stuck-PTT safeguards:** `pointerup`, `pointercancel`, `touchcancel`, `blur`, `visibilitychange`, `contextmenu` and `lostpointercapture` all mute immediately. Use `touch-action: none` and `user-select: none` on the button.
- **Done button:** "Finish" calls `POST /speaker/finish`.
- **End / disconnect:** on `speaker:ended` or any disconnect, `track.stop()`, `room.disconnect()`, release Wake Lock, show "Reconnecting…" or "Your turn ended".
- **Socket drop while speaking:** server ends the session after `speaking.disconnect_cut_seconds` (5 s) unless the participant reconnects.

---

### 2.6 Reaper, Boot Recovery & Graceful Shutdown (`reaperService.ts`, T1.7)

```text
tick (every reaper_interval_ms=1000, ONLY while tracked sessions exist):
  for each active session (ended_at IS NULL):
    now > arm_deadline_at AND track_live_at IS NULL        -> endActiveSession('GRACE_EXPIRED')
    slot_deadline_at IS NOT NULL AND now > slot_deadline_at -> endActiveSession('TIMEOUT')
    speaker socket gone for > disconnect_cut_seconds        -> endActiveSession('DISCONNECT')
boot():
  SELECT sessions WHERE ended_at IS NULL  +  rooms WHERE status = 'REVOKING'
  -> endActiveSession('SERVER_RECOVERY') for each (revoke at LiveKit first; fail closed)
  -> rooms stuck ENDED/expired are left alone
SIGTERM: stop accepting sockets -> endActiveSession('SERVER_RECOVERY') for active speakers -> flush logs -> exit
```
Idle servers run no timer queries (lets serverless Postgres autosuspend).

---

### 2.7 Client Session Persistence & Recovery

| Actor | Stored | Where | Recovery |
| :--- | :--- | :--- | :--- |
| Host | `hostToken` (+ `projectorToken`) | `localStorage` key `micrelay:host:<roomId>` | Refresh → `GET /rooms/:id` + snapshot; re-click *Start Audio Engine* (gesture required) → fresh host media token. Console offers "Copy host recovery link" (`/host/:roomId#ht=<token>`, fragment is never sent to the server). |
| Projector | `projectorToken` | URL fragment `#pt=` → moved to `sessionStorage`, fragment stripped | Reload keeps working; link shareable to a second display. |
| Attendee | `participantToken` | `localStorage` key `micrelay:p:<roomId>` | Reload → snapshot with stored token; if 401/expired → show join form again (new participant). |

Never log tokens; never put tokens in query strings.

---

## 3. Deployment Design

### 3.1 MVP Deployment (single service)
- `Dockerfile` builds the SPA (`pnpm --filter @micrelay/web build`) and the API bundle (`tsup`), runs `node dist/server.js` (serves `/api`, `/socket.io`, static SPA with `/{*splat}` fallback). One origin ⇒ no CORS, no cross-site cookies.
- Hosting options, free-tier caveats (Render sleeps after 15 min idle; Neon autosuspends), webhook URL and env vars: `docs/DEPLOYMENT.md`.
- Media SFU + TURN → LiveKit Cloud Build (managed TLS, TURN/UDP, TURN/TLS).

### 3.2 Engineering Pilot / Self-Hosted (Phase 4)
- Single Linux VPS, `docker-compose.prod.yml`: Caddy/Nginx TLS → `api` (serving the SPA) + `PostgreSQL 16` + `LiveKit Server` (embedded TURN/TLS; UDP `50000-60000`, `7881/TCP`, `5349/TCP`). Pin the LiveKit image tag.
