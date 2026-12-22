# Testing, Verification & Acceptance Strategy — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18  
**Core Rule:** *No capacity, latency, or feedback-immunity claim without measured evidence saved in `reports/`.*

---

## 1. Testing Pyramid & Tooling

| Layer | Scope | Tooling | Runs In CI? |
| :--- | :--- | :--- | :---: |
| **Static & Doc Gate** | Antigravity rules/skills, SQL invariant presence, YAML configs, ESLint, `tsc --noEmit` | `check_consistency.mjs`, ESLint, TypeScript | Yes (Every PR) |
| **Unit Tests** | Room state machine, queue ordering, Zod schemas, `MediaService` token grants (mocked SDK), PTT state transitions | Vitest | Yes (Every PR) |
| **Integration Tests** | PostgreSQL transactions, `one_active_speaker_per_room` partial unique race, fail-closed cut, rate limits, Socket.IO snapshots | Vitest + Supertest + real PostgreSQL (`TEST_DATABASE_URL`; CI service container) | **Yes — part of `pnpm run gate`** (CI Postgres) |
| **Adversarial Security** | Unauthorized publish attempts, forged `actorId`, QR brute-force, concurrent dual-approval races, stale JWT reconnect | Vitest + LiveKit test room | Yes |
| **Browser E2E (smoke only)** | 3 specs: `join-and-queue`, `approve-and-cut`, `reconnect` (Chromium only) | Playwright (`--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`) | PR optional / Nightly |
| **Control Load Test** | 50, 100, and 200 concurrent Socket.IO control joins, burst hand raises, reconnect storms | k6 (`tests/load/control_plane_200.js`) | Manual / Pilot Gate |
| **Cross-Device & Network** | Physical Android Chrome & iOS Safari across Campus Wi-Fi, 4G/5G, and UDP-blocked TURN/TLS | Physical devices + network shaping | Manual / Pilot Gate |
| **Real-Room Acoustic** | Actual PA speakers + USB interface + mixer: end-to-end latency (clap/pulse) and feedback margin | Independent acoustic recorder + AV tech | Manual / Venue Gate |

---

## 2. Mandatory Automated Test Cases (Must Pass Before MVP Tag)

### 2.1 Single-Speaker Mutex Concurrency Test (`tests/integration/mutex_race.test.ts`)
- Seed 1 `OPEN` room and 2 `QUEUED` voice participants (`A` and `B`).
- Fire `POST /requests/A/approve` and `POST /requests/B/approve` simultaneously via `Promise.all()`.
- **Assert:** Exactly ONE returns `200 OK`, the other returns `409 CONFLICT` (`ACTIVE_SPEAKER_EXISTS`), `speaking_sessions WHERE ended_at IS NULL` has `COUNT(*) === 1`, and `MediaService.createSpeakerPublishToken` was invoked exactly once.
- **Direct DB Invariant Check:** Attempt a raw SQL `INSERT` of a second `ended_at IS NULL` row for the same `room_id` -> MUST fail with PostgreSQL error code `23505` (`one_active_speaker_per_room`).

### 2.2 Fail-Closed Cut & Stale Reconnect Test (`tests/integration/security_cut.test.ts`)
- Approve participant `A`; mock `MediaService.revokeSpeakerPublish` to throw a timeout on cut.
- **Assert:** Room stays in `REVOKING`, subsequent `POST /requests/B/approve` returns `409 ROOM_REVOKING` (fail-closed), and `audit_logs` records the failure.
- When `MediaService.revokeSpeakerPublish` succeeds: `speaking_sessions.ended_at` is populated, `rooms.active_speaker_id === null`, `rooms.status === 'OPEN'`, and `speaker:ended` is emitted.
- Simulate participant `A` disconnecting and reconnecting -> `room:snapshot` returns `activeSpeaker: null`; `A` does NOT silently regain `APPROVED` or `SPEAKING`.

### 2.3 Security & Token Hygiene Tests
- Participant `B` (not approved) sends `POST /speaker/cut` -> `403 FORBIDDEN`.
- Participant `A` passes forged `participantId` of `B` in cancel request -> ignored/rejected (`403`).
- Shared venue-NAT join & code-lookup limits: `GET /rooms/lookup/:code` (60 valid lookups) and `POST /rooms/:roomId/join` (60 joins) from the same IP return zero `429` responses (`join_per_ip_per_minute: 300`, `codeLookupLimiter` uses `skipSuccessfulRequests: true`), while 20 invalid code lookups return `404` and the 21st invalid code returns `429 RATE_LIMITED`.
- Verify `speaker:approved` broadcast to `room:<id>` matches `SpeakerApprovedPublicPayloadSchema` and NEVER contains `livekitToken`; ONLY private `speaker:grant` to `participant:<id>` includes it.
- Verify `projectorToken` (`aud: "micrelay:projector"`) can read `GET /snapshot` and receive public broadcasts, but receives `403 FORBIDDEN` on `approve`, `cut`, `lock`, `spotlight`, and `end`.
- Verify exact LiveKit JWT grants per role (ADR-027): Host (`canPublish: true`, `canSubscribe: true`, `canPublishData: false`, `canPublishSources: ["microphone"]`), Speaker (`exp - iat <= 180s`, `canPublish: true`, `canSubscribe: true`, `canPublishData: false`, `canPublishSources: ["microphone"]`), and Opt-In Listener (`canPublish: false`, `canSubscribe: true`, `canPublishData: false`, no `canPublishSources`), plus server-side `MAX_REMOTE_LISTENERS_PER_ROOM` cap enforcement (`429 RATE_LIMITED` when full or `0`). Physical in-room echo verification of Host Talkback with a real PA speaker is required alongside MR-03 before enabling Talkback in auditoriums.

---

### 2.4 Restart Recovery Test (`tests/integration/recovery.test.ts`)
Seed an open session + a `REVOKING` room, call `reaperService.boot()`: sessions close with `SERVER_RECOVERY`, `MediaService.revokeSpeakerPublish` (mock) was called first, room returns to `OPEN`; an expired `arm_deadline_at` / `slot_deadline_at` is cut with `GRACE_EXPIRED` / `TIMEOUT`; with the mock failing, the room stays `REVOKING`.

### 2.5 Contract & Sanitization Unit Tests (`tests/unit/contracts.test.ts`)
Names strip zero-width/bidi/control chars and reject empty-after-clean; Urdu names accepted; `CreateRequestBodySchema` TEXT requires `textBody`; unknown body keys cannot set `role`/`actorId`.

### 2.6 DB Invariant Test (`tests/integration/db_invariants.test.ts`)
Second active session per room -> `23505 one_active_speaker_per_room`; duplicate open VOICE request -> `23505 one_open_voice_request_per_participant`; TEXT requests unrestricted. Also run the approve race with the row lock disabled (test hook) and assert the index alone yields exactly one winner.

### 2.7 Test Database Mechanics
`globalSetup` runs `prisma migrate deploy` on `TEST_DATABASE_URL`; each test file truncates tables (`TRUNCATE ... RESTART IDENTITY CASCADE`); use a mocked `MediaService` implementing `IMediaService` (fail-injection flag) — never hit real LiveKit in CI. Run the race test in a 100× loop locally before tagging `m3-core`.

---

## 3. Cross-Device & Network Matrix (Phase 2/3 Verification)

| # | Device & Browser | Network Path | Required Observation |
| :---: | :--- | :--- | :--- |
| 1 | Android Chrome (latest) | Campus Wi-Fi -> SFU -> Host Ethernet | Join `<10s`, intelligible audio, record ICE candidate type |
| 2 | Android Chrome (latest) | 4G/5G Mobile Data -> SFU -> Host Ethernet | CGNAT traversal verified; record `srflx` vs `relay` |
| 3 | iPhone Safari (latest) | 4G/5G Mobile Data -> SFU -> Host Ethernet | Explicit gesture unlock, mic consent recovery, PTT release |
| 4 | iPhone Safari (latest) | Campus Wi-Fi -> SFU -> Host Ethernet | Institutional firewall behavior + tab foreground behavior |
| 5 | Any mobile client | Firewall blocking direct UDP (TURN/TLS only) | Media establishes via `relay` candidate over 443/5349 TCP |
| 6 | 50 / 100 / 200 virtual clients | k6 WebSocket load + 1 live physical speaker | Record API CPU/RAM, Postgres lock wait, WS broadcast p95 |

---

## 4. Physical Acoustic Latency & Feedback Protocol (Phase 3)

Do **NOT** infer end-to-end latency from `RTCIceCandidatePairStats.currentRoundTripTime`. Measure acoustically:
1. Place an independent audio recorder equidistant between the attendee smartphone and the venue PA loudspeaker.
2. Produce 10 repeatable sharp acoustic impulses (clap or click track) ~3 inches from the approved phone mic while PTT is held.
3. Measure the waveform time delta between direct impulse arrival and PA-amplified impulse arrival across front, middle, and rear seating positions.
4. Report **median, p95, and maximum latency** alongside exact phone model, browser version, network path, ICE candidate type, and DSP preset (`bypass` vs `HPF+comp`) in `reports/venue_pilot_report.md`.
5. Verify acceptable feedback margin at realistic speech SPL with close-miking prompt, conservative mixer channel gain, and independent AV technician hardware mute.
