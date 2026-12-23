# Software Requirements Specification (SRS) — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18 | **Standard Alignment:** IEEE 830 / ISO 29148 style  
**Scope:** Covers MVP (Phases 0–2), Pilot Verification (Phase 3), Production Hardening (Phase 4), and Post-MVP Opt-In AI Agent (Phase 5).

---

## 1. Functional Requirements (`FR`)

### 1.1 Room Lifecycle & Joining (`FR-ROOM`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-01** | Host creates a room with title and configurable max speaking slot (`15–300s`, default `60s`). | P0 | P1 | Returns `roomId`, 192-bit `inviteToken` (stored HMAC-hashed; carried in the QR URL **fragment** `#t=`, ADR-025), unique 6-char `publicCode`, and host receive-only LiveKit token. |
| **FR-02** | Attendees join via HTTPS QR URL or 6-char short code without app install or account registration. | P0 | P1 | Mobile browser loads join screen over HTTPS; valid invite/code returns ephemeral participant JWT (`aud: micrelay:participant`). |
| **FR-03** | Attendee identity requires only a display name (`1–40` chars) and optional seat/row label (`<= 32` chars). | P0 | P1 | Rejects empty/oversized names via Zod (`400`); stores zero phone/email/student-ID fields. |
| **FR-11** | Host can `LOCK` (halt new joins/requests), `UNLOCK`, or `END` a room at any time. | P0 | P1 | Ending a room immediately revokes any active speaker, closes the LiveKit room, and transitions room to terminal `ENDED`. |
| **FR-13** | Rooms automatically expire after configurable inactivity with zero connected participants (default 120 minutes) or a hard maximum lifetime (default 720 minutes / 12 hours). | P1 | P4 | Boot + hourly purge job deletes rooms past max lifetime or idle with no `CONNECTED` participants (never while `REVOKING` or with an open speaking session), cascading `participants`, `speaker_requests`, `speaking_sessions`, and `audit_logs`. |

### 1.2 Unified Moderated Queue (`FR-QUEUE`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-04** | Joined participant can raise a `VOICE` hand or submit a `TEXT` question (`1–500` chars). | P0 | P1 | Enforced idempotently via client `idempotencyKey` UUID; at most 1 active/queued `VOICE` request per participant per room. |
| **FR-05** | Host views deterministically ordered queue (`sequence_no` assigned by server) and can Approve or Reject voice requests, mark text questions Answered (`complete`), spotlight a text question, and Remove (kick/ban) a participant. | P0 | P1 | Client timestamps never determine queue order; mutations broadcast updated queue with incremented `roomStateVersion`. |
| **FR-14** | Participant can cancel their own `QUEUED` request at any time. | P0 | P1 | `DELETE /api/v1/rooms/:roomId/requests/:requestId` marks request `CANCELLED` and updates host queue immediately. |

### 1.3 Single-Speaker Mutex, PTT & Emergency Cut (`FR-AUDIO`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-06** | At most **one** audience participant may hold media publish authority per room at any time. | P0 | P1 | Concurrent approval race test produces exactly 1 `200 OK` and 1 `409 CONFLICT`; partial unique index blocks duplicate active sessions. |
| **FR-07** | Approved participant transmits voice ONLY after explicit browser mic consent AND holding/activating Push-to-Talk. | P0 | P0/P1 | Releasing PTT, `pointercancel`, `touchcancel`, tab hide, or disconnect immediately stops local publication. |
| **FR-08** | Host can execute Emergency Cut (UI button or `Spacebar`) to immediately revoke publish authority and silence the speaker. | P0 | P1 | Backend sets `REVOKING`, revokes LiveKit `canPublish: false`, removes the media participant (with token revocation on LiveKit Cloud), closes the session, and fails closed if the SFU is unreachable. `Spacebar` never triggers a focused button. |
| **FR-09** | Host browser receives the approved speaker's audio stream and outputs it via OS default audio device (USB interface/mixer/PA). | P0 | P0/P1 | Explicit `"Start Audio Engine"` unlocks `AudioContext`; live RMS/Peak VU meter responds to speech; built-in test tone verifies PA path. |
| **FR-15** | Backend enforces configurable max speaking slot timer (default `60s`) and approval grace timeout (`30s`, time allowed to arm the mic after approval). | P1 | P1 | Expired slots automatically trigger the fail-closed cut flow with `endReason: TIMEOUT`. |

### 1.4 Reconnect, Audit & Self-Test (`FR-OPS`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-10** | Reconnecting clients re-authenticate and fetch full `room:snapshot`, never silently regaining expired speaker permission. | P0 | P2 | Disconnect during `SPEAKING` closes session safely; reconnect renders `JOINED` state matching server `version`. |
| **FR-12** | All privileged host actions (`CREATE`, `APPROVE`, `REJECT`, `CUT`, `LOCK`, `END`, `BAN`) are persisted to `audit_logs`. | P0 | P1 | Every audit row contains `room_id`, `actor_type`, `actor_id` (NULL for the room-scoped host in the MVP), `action`, `subject_id`, sanitized `metadata`, and server timestamp. |
| **FR-16** | System provides a Projector Mode view (`/projector/:roomId`) and a Solo Self-Test guide. | P1 | P2 | Projector shows scannable QR, short code, glowing `ON AIR` speaker badge (CSS pulse; optional level meter relayed from the host console); Solo Self-Test validates end-to-end audio in `< 30s`. |
| **FR-18** | The active speaker can end their own turn ("Finish"). | P0 | P1 | `POST /speaker/finish` by the active speaker closes the session with `PARTICIPANT_FINISHED`; any other participant gets `403 NOT_ACTIVE_SPEAKER`. |
| **FR-19** | Sessions survive page refresh: host, projector and attendee restore their state from persisted tokens + `room:snapshot`. | P0 | P1/P2 | Reloading any of the three pages returns to the same role without re-creating the room; expired token falls back to the join form; refreshing the host console never loses host authority. |
| **FR-20** | The system is restart-safe: no API restart, deploy or crash may leave a speaker with live publish authority. | P0 | P1 | Persisted deadlines + boot recovery close every open session with `SERVER_RECOVERY` and revoke at the SFU (`tests/integration/recovery.test.ts`). |
| **FR-21** | Disconnected participants are handled deterministically. | P0 | P1 | Queued voice requests of a participant offline beyond `disconnect_grace_seconds` are auto-cancelled; an active speaker whose socket is gone for `disconnect_cut_seconds` (5 s) is cut with `DISCONNECT`. |
| **FR-22** | Display names and text questions are Unicode-safe and spoof-resistant. | P0 | P1 | Urdu/Arabic/CJK accepted; control, zero-width and bidi-override characters stripped by Zod; UI renders with `dir="auto"`; React escaping, no `dangerouslySetInnerHTML`. |

### 1.5 Post-MVP Opt-In AI Assistant (`FR-AI` — Strictly Phase 5)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-17** | Optional LiveKit Agent provides live projector captions and text-question deduplication when explicitly enabled by organizer. | P2 | P5 | Disabled by default (`configs/agent.yaml`); requires visible consent banner; never stores raw audio; never auto-approves speakers. |

---

## 2. Non-Functional Requirements (`NFR`)

| ID | Category | Specification | Verification Method |
| :--- | :--- | :--- | :--- |
| **NFR-01** | Security | Host-only moderation enforced server-side; zero secrets in frontend bundle; Zod validation on 100% of API/WS inputs; rate limits per `configs/room_policy.yaml`. | Adversarial integration tests + static check |
| **NFR-02** | Concurrency | Zero race conditions on speaker approval under simultaneous requests. | Automated parallel `Promise.all` Postgres test |
| **NFR-03** | Compatibility | Primary targets: current & previous major versions of Android Chrome, iOS Safari, and Desktop Chrome/Edge. | Physical device matrix (`docs/TESTING_STRATEGY.md`) |
| **NFR-04** | Scale (Control) | Target 50–200 simultaneous Socket.IO control connections per room with 1 active media publisher. | k6 load test (`reports/load_test_results.md`) |
| **NFR-05** | Latency (Provisional) | Provisional internal goal: typical `< 300 ms`, p95 `< 500 ms` phone-mic-to-PA; host cut `< 250 ms`. | Independent acoustic recording test |
| **NFR-06** | Privacy | Zero audio recording in MVP (ADR-008); minimal ephemeral attendee metadata; zero tokens/audio in logs. | Code review + log inspection test |
| **NFR-07** | Maintainability | TypeScript strict mode, modular monorepo, automated CI (`check_consistency`, lint, typecheck, unit **and integration** tests against a Postgres service). | GitHub Actions CI green on every PR |
| **NFR-09** | Supply chain | Committed lockfile, frozen installs in CI, `minimumReleaseAge`, install-script allowlist, dependency allowlist (`docs/TRD.md` §8). | CI + `check_consistency` |
| **NFR-10** | Resilience | Single-node restart-safety (FR-20), graceful `SIGTERM`, structured logs with token redaction, `/api/v1/health` for the platform health check. | Recovery integration test |
| **NFR-08** | Operability | Audio preflight test tone, live host VU meter, ICE/TURN diagnostic panel, and AV Operator Checklist. | Venue pilot sign-off |

---

## 3. Requirements Traceability Matrix

| Req ID | Design Module (`docs/TDD.md`) | Database / Contract | Primary Test Suite |
| :--- | :--- | :--- | :--- |
| FR-01, FR-11 | `apps/api/src/services/roomService.ts` | `rooms` (room-scoped host JWT; `room_hosts` is Phase 4), `CreateRoomBodySchema` | `tests/integration/rooms.test.ts` |
| FR-02, FR-03 | `apps/web/src/pages/Join.tsx` | `participants`, `JoinRoomBodySchema` | `tests/e2e/join-and-queue.spec.ts` |
| FR-04, FR-05, FR-14 | `apps/api/src/services/queueService.ts` | `speaker_requests`, `CreateRequestBodySchema` | `tests/unit/queue.test.ts` |
| FR-06, NFR-02 | `apps/api/src/services/moderationService.ts` | `speaking_sessions` + `one_active_speaker_per_room` | `tests/integration/mutex_race.test.ts` |
| FR-07, FR-09 | `HoldToTalkButton.tsx`, `hostAudioEngine.ts` | `configs/audio_dsp.yaml` | Physical Android/iOS + PA test |
| FR-08, NFR-01 | `moderationService.ts` + `MediaService.ts` | `RoomStatus.REVOKING`, `ModerationActionBodySchema` | `tests/integration/security_cut.test.ts` |
| FR-10 | `socketGateway.ts`, `socketClient.ts` | `RoomSnapshotSchema`, `room:snapshot` | `tests/integration/reconnect.test.ts` |
| FR-12 | `moderationService.ts` | `audit_logs` | `tests/integration/audit.test.ts` |
| NFR-04 | `apps/api` + PostgreSQL | Control-plane Socket.IO + Postgres pool | `tests/load/control_plane_200.js` |
| FR-15, FR-18, FR-20, FR-21 | `moderationService.ts`, `reaperService.ts` | `speaking_sessions.arm_deadline_at`, `slot_deadline_at`, `SessionEndReason` | `tests/integration/recovery.test.ts` |
| FR-19 | `apps/web/src/lib/session.ts`, `socketGateway.ts` | `RoomSnapshotSchema` | `tests/e2e/reconnect.spec.ts` |
| FR-22 | `packages/contracts/src/schemas.ts` | `DisplayNameSchema`, `TextQuestionSchema` | `tests/unit/contracts.test.ts` |
