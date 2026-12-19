# Technical Requirements Document (TRD) — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18 | **Status:** Pre-development engineering baseline  
**Single Source of Truth Configs:** `configs/room_policy.yaml`, `configs/audio_dsp.yaml`, `configs/agent.yaml`

---

## 1. Verified Technology Stack & Rationale (December 2026)

Versions were checked against the live npm registry and official docs on **18 December 2026** (see `docs/RESEARCH_AND_VERIFICATION.md`). Docs specify **ranges**; `pnpm-lock.yaml` is the source of truth for exact versions.

| Layer | Technology | Pinned Baseline | Engineering Rationale |
| :--- | :--- | :--- | :--- |
| **Runtime** | Node.js LTS | `>=24.11.0 <27.0.0` (`.nvmrc`: `24`) | 24.11.0 is the first Node 24 **LTS** release, so the floor guarantees LTS. (Prisma 7 itself supports Node `^20.19 \|\| ^22.12 \|\| >=24.0` — the floor is an LTS policy, not a Prisma requirement.) |
| **Monorepo / Pkg** | pnpm workspaces | `pnpm >=10` (`packageManager: pnpm@10.34.10`) | Deterministic installs, `workspace:` protocol. pnpm 10 blocks dependency install scripts by default → `onlyBuiltDependencies` allowlist; `minimumReleaseAge` delays brand-new releases (supply chain). |
| **Language** | TypeScript | `~5.9.3` (`strict: true`) | TypeScript 7.x is npm `latest` but toolchain support is unproven for this stack; stay on 5.9 for the MVP, revisit after launch. |
| **Frontend** | Vite + React + React Router + Tailwind | Vite `^8`, React `^19`, `react-router` `^8` (library mode), Tailwind `^4` (`@tailwindcss/vite`) | **ADR-016:** every screen is a client-rendered, WebRTC/WebSocket-heavy page with no SEO need, so an SPA served by the API gives ONE deployable, same-origin (no CORS), and no framework security-advisory treadmill. |
| **Control Backend** | Express + TypeScript | Express `^5.2` (npm `latest` 5.3.0) | Native async error propagation. **Express 5 path syntax:** wildcards must be named (`/{*splat}`); `app.get("*")` throws. Dev: `tsx watch`; prod: `tsup` bundle (inlines `@micrelay/contracts`). |
| **Control Realtime** | Socket.IO | `^4.8.4` | Authenticated room presence, deterministic queue broadcasts, exponential reconnect, and snapshot reconciliation. |
| **Runtime Validation** | Zod | `^4.6.0` | Shared runtime schema parsing in `@micrelay/contracts` for all REST and Socket.IO payloads. |
| **Media SFU** | LiveKit | `livekit-server-sdk ^2.20.2` (2.21.0 published 18 Dec 2026 — held back by `minimumReleaseAge`), `livekit-client ^2.26.2` | Apache-2.0 SFU. Wrapped behind `MediaService` (ADR-002). `removeParticipant(..., { revokeTokenTs })` exists in the SDK (LiveKit Cloud only). |
| **Database** | PostgreSQL 16 + Prisma ORM | `prisma ~7.10.1`, `@prisma/client ~7.10.1`, `@prisma/adapter-pg ~7.10.1`, `pg ^8.13` | `prisma@latest` on npm is **8.0.0-rc.45** (release candidate) — never run an unpinned `pnpm add prisma`. ACID, `SELECT … FOR UPDATE`, partial unique indexes shipped as a **separate invariants migration** (ADR-018). Prisma 7.4+ has a `partialIndexes` *preview* feature; deliberately not used for a safety-critical invariant. |
| **Auth tokens** | `jose` | `^6` | Sign/verify host, projector, participant JWTs (HS256, `SESSION_JWT_SECRET`). |
| **Logging** | pino | `^10` | Structured logs with redaction of tokens/secrets (`NFR-06`). |
| **Cache / Fan-out** | Redis | **Deferred (Post-MVP)** | Single control node + PostgreSQL handles MVP cleanly (ADR-007). Required only for multi-instance Socket.IO adapter or distributed self-hosted LiveKit. |
| **TURN Relay** | LiveKit Embedded TURN / Cloud TURN | Managed Cloud (Sprint); Embedded TURN (Self-hosted Pilot) | Avoids operating a separate Coturn cluster in MVP; mandatory fallback for CGNAT and university firewalls. |
| **Testing** | Vitest, Playwright, k6 | Latest stable | Unit & DB concurrency integration (Vitest), browser E2E (Playwright), 50–200 control-plane load tests (k6). |

---

## 2. Control Plane vs. Media Plane Architecture Requirements

1. **Strict Separation (ADR-003):**
   - Audience browsers connect ONLY to `Express + Socket.IO` (HTTPS/WSS) upon joining.
   - Audience browsers do NOT open a WebRTC `RTCPeerConnection` or connect to LiveKit while waiting in the room or queue.
   - When the host approves participant `P`, the backend issues a short-lived (`<= 180s`) LiveKit JWT scoped exclusively to `room.livekitRoomName` and a **per-session identity** (`<participant.livekitIdentity>.<session id prefix>`, ADR-023) with `{ canPublish: true, canSubscribe: false, canPublishSources: [MICROPHONE] }`.
   - The host laptop joins LiveKit upon room creation as `{ canPublish: false, canSubscribe: true }`.
2. **No Raw Audio Over Control Sockets:**
   - Socket.IO MUST carry JSON control state exclusively. Binary audio frames are transported strictly over WebRTC DTLS-SRTP (Opus).
3. **Provider Abstraction (ADR-002):**
   - `MediaService` interface encapsulates room creation, token issuance, permission update (`canPublish`), track unpublish, and participant removal so `mediasoup` or `Janus` remain drop-in alternatives if future operational metrics warrant migration.

---

## 3. WebRTC, NAT Traversal & Bandwidth Requirements

### 3.1 ICE, STUN, TURN & Firewall Matrix
* **ICE / STUN / TURN:** Mobile cellular carriers (Jazz/Zong/Ufone/Telenor CGNAT) and institutional university Wi-Fi firewalls routinely block direct UDP P2P/SFU paths. Therefore, **TURN/UDP and TURN/TLS (port 443/5349)** fallback is mandatory and explicitly tested.
* **Self-Hosted LiveKit Ports (Pilot Reference):**
  * `7880/TCP`: HTTP/WSS signaling API (behind Nginx TLS termination)
  * `50000–60000/UDP`: Default ICE media UDP range (narrowed to `50000–50100/UDP` in local dev)
  * `7881/TCP`: ICE TCP fallback
  * `7882/UDP`: Optional single-port ICE UDP mux
  * `5349/TCP` (or `443/TCP` without LB): Embedded TURN/TLS
* **Encryption Accuracy:** Standard WebRTC DTLS-SRTP encrypts media in transit between endpoint and SFU. Because the SFU terminates DTLS-SRTP, documentation and UI MUST NOT label this application-level End-to-End Encryption (E2EE). Optional LiveKit E2EE is deferred to post-MVP (`RQ-10`).

### 3.2 Opus Bandwidth & Arithmetic
* Per RFC 7587, Opus speech sweet spots are 16–20 kbps (wideband) and 28–40 kbps (fullband) at 20 ms framing.
* **Corrected Bandwidth Budget:** At an experimental Opus payload target of `24–32 kbps` plus `8–12 kbps` RTP/SRTP/UDP/IP overhead, one active speaker consumes approximately **`32–44 kbps` (~`4.0–5.5 kB/s` decimal)** uplink and downlink (superseding earlier informal "under 4 kB/s" estimates). Measure actual wire bytes during pilot trials.

---

## 4. Audio Capture, Push-to-Talk & Host DSP Specifications

### 4.1 Browser Capture (`getUserMedia`)
* Requires HTTPS (or `localhost`). Request mono audio (`channelCount: { ideal: 1 }`), feature-detecting `echoCancellation`, `noiseSuppression`, and `autoGainControl` via `navigator.mediaDevices.getSupportedConstraints()` so unsupported constraints never throw `OverconstrainedError`.
* Log non-sensitive `MediaStreamTrack.getSettings()` diagnostics (`sampleRate`, `channelCount`, `echoCancellation`) for troubleshooting.
* **iOS Safari / Mobile Lifecycle:**
  * Host must click `"Start Audio Engine"` to create/resume `AudioContext`.
  * Attendee must tap/hold `"HOLD TO TALK"` to satisfy user-activation rules.
  * Feature-detect `navigator.wakeLock.request("screen")` while queued/speaking; treat as a best-effort UX aid and instruct speakers to keep the browser in the foreground.
  * Bind `pointerup`, `pointercancel`, `touchcancel`, `blur`, and `visibilitychange` (hidden) to immediately disable/unpublish local microphone audio.

### 4.2 Host-Side Web Audio Graph (Experimental — ADR-010)
```
Remote LiveKit Audio Track
  -> MediaStreamAudioSourceNode
  -> [Bypassable DSP Block]
       1. BiquadFilterNode (highpass, 120 Hz, Q=0.707; test 80-150 Hz)
       2. Optional Soft Noise Gate / Expander (experimental -42 dBFS, 4 dB hysteresis; OFF by default)
       3. DynamicsCompressorNode (threshold -18 dB, ratio 12:1, attack 3ms, release 150ms)
  -> GainNode (Host master level 0.0-1.5 + instant Panic Mute)
  -> AnalyserNode (RMS/Peak VU meter)
  -> AudioContext.destination (Host OS default audio output -> USB Audio Interface -> Venue Mixer)
```
* **Engineering Caveat:** `DynamicsCompressorNode` is a dynamics processor, NOT a guaranteed brick-wall peak limiter. Physical venue mixer gain, hardware limiting, and an independent AV technician mute fader remain the final safety controls against acoustic feedback and clipping.

---

## 5. Security, Concurrency & Token Lifecycle Requirements

1. **Three-Layer Single-Speaker Mutex (ADR-004):**
   - Layer 1: PostgreSQL row-level transaction lock (`SELECT * FROM rooms WHERE id = $1 FOR UPDATE`).
   - Layer 2: Partial unique index `one_active_speaker_per_room` on `speaking_sessions (room_id) WHERE ended_at IS NULL`.
   - Layer 3: LiveKit SFU `canPublish` grant/revoke (`updateParticipant` atomically updates `ParticipantPermission`, and revoking `canPublish` automatically unpublishes published tracks).
2. **Self-Hosted vs. Cloud Token Revocation (Verified December 2026):**
   - LiveKit's official documentation confirms **Access Token Revocation is available on LiveKit Cloud only**. On self-hosted LiveKit, removing a participant or revoking `canPublish` disconnects/unpublishes them immediately, but does NOT invalidate an unexpired JWT if the client attempts to reconnect.
   - **Mandatory Mitigation:**
     1. Issue speaker tokens with short TTL (`<= 180 seconds`, `configs/room_policy.yaml`).
     2. On emergency cut, revoke `canPublish: false` AND call `removeParticipant`.
     3. Never issue a new token to a participant with `connectionState IN ('REMOVED', 'BANNED')`.
     4. On reconnect, clients MUST re-authenticate against the control plane and NEVER automatically reclaim speaking authority.
   5. **Token expiry only gates the *initial* connect** (LiveKit docs: expiration does not affect reconnects of an existing session), so TTL is a window limiter, not a revocation mechanism. On **LiveKit Cloud** pass `revokeTokenTs` (a `bigint` Unix timestamp in **seconds**; LiveKit adds ~1 min leeway if omitted) to `removeParticipant` so earlier tokens are rejected on reconnect — safe to re-approve the same person immediately because each speaking session uses its own LiveKit identity (ADR-023). On **self-hosted**, a webhook reaper (T1.7) re-removes any `participant_joined` whose identity has no active speaking session.
3. **Invitation & Session Security:**
   - QR URL embeds a 192-bit cryptographically random invitation token (stored HMAC-hashed in `rooms.invitation_hash`).
   - 6-character short code (`public_code`, ~30 bits) is a **low-entropy join credential for typing from the projector**: lookup and join are rate-limited (`20`/`30 req/min/IP`). It only grants attendee rights (queue, never media), so the residual risk is junk queue entries — mitigate with *Lock room* and *Kick/Ban*. Never use it for privileged actions. The QR carries the 192-bit invite token in the URL **fragment** (`/join/<code>#t=<token>`, ADR-025), never in a query string.
   - Session lifetimes (`configs/room_policy.yaml` → `auth`): host/projector/participant JWTs default to 12 h and never outlive `rooms.expires_at`; the client persists them (host: `localStorage` per room; projector: URL fragment → `sessionStorage`) so a refresh never loses the session. Host LiveKit join tokens are re-issued on demand by `POST /api/v1/rooms/:roomId/media/host-token`.
   - Host, projector, and attendee ephemeral sessions use distinct signed JWT audiences: `aud: "micrelay:host"` (privileged moderation), `aud: "micrelay:projector"` (read-only stage display — zero moderation rights), and `aud: "micrelay:participant"` (attendee queue & private speaker grant).

---

## 6. Telemetry & Measurement Discipline

Collect strictly non-PII, non-audio operational telemetry:
* Control plane: active room count, connected Socket.IO clients per room, queue depth, room state version, REST/WS latency, disconnect/reconnect rate.
* Media plane (`RTCPeerConnection.getStats()`): `currentRoundTripTime` (ICE transport diagnostic only — NOT end-to-end audio latency), inbound RTP `jitter`, `packetsLost`, `jitterBufferDelay`, and `selectedCandidatePair` candidate types (`host`, `srflx`, `prflx`, `relay`).
* Audio plane: host RMS/peak level meter readings, approval-to-track-live duration, cut-to-silence duration.

---

## 7. Dependency License Audit

All core dependencies MUST use permissive OSI-approved licenses (**MIT**, **Apache-2.0**, **ISC**, **BSD-3-Clause**):
* Vite (MIT), React (MIT), React Router (MIT), Tailwind CSS (MIT), Express (MIT), Socket.IO (MIT), Zod (MIT), Prisma (Apache-2.0), LiveKit Server & SDKs (Apache-2.0), LiveKit Agents (Apache-2.0, Phase 5), Vitest (MIT), Playwright (Apache-2.0).
* Zero AGPL/GPL production dependencies permitted.

---

## 8. Dependency Allowlist & Supply-Chain Policy

AGENTS.md forbids unapproved dependencies; this is the approved set. Anything else needs a one-line justification in the ticket and an entry here.

| Scope | Packages |
| :--- | :--- |
| `apps/api` runtime | `express`, `socket.io`, `zod` (via contracts), `jose`, `pino`, `helmet`, `express-rate-limit`, `livekit-server-sdk`, `@prisma/client`, `@prisma/adapter-pg`, `pg`, `yaml` (policy loader), `dotenv` |
| `apps/api` dev | `tsx`, `tsup`, `vitest`, `supertest`, `socket.io-client`, `@types/*` |
| `apps/web` runtime | `react`, `react-dom`, `react-router`, `socket.io-client`, `livekit-client`, `qrcode.react`, `@micrelay/contracts` |
| `apps/web` dev | `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `vitest`, `jsdom`, `@testing-library/react` |
| repo dev | `typescript ~5.9`, `eslint` + `typescript-eslint` (flat config; enable `no-floating-promises`, `no-misused-promises`), `prettier`, `@playwright/test` (T2.7), `k6` (binary, T3.1) |

Rules: commit `pnpm-lock.yaml`; CI uses `--frozen-lockfile` with no fallback; keep `minimumReleaseAge` and `onlyBuiltDependencies` in `pnpm-workspace.yaml`; no GPL/AGPL; Socket.IO event rate limiting uses a ~30-line in-memory token bucket (no extra package).

---

## 9. Reliability Requirements (Single-Node, Restart-Safe)

1. **No in-memory-only deadlines.** Approval-grace, slot and disconnect deadlines are columns on `speaking_sessions` (`arm_deadline_at`, `slot_deadline_at`); in-memory timers are only an optimization.
2. **Reaper:** a 1 s interval that runs **only while at least one session is active** (keeps Neon/serverless Postgres able to autosuspend) and cuts expired sessions through the normal fail-closed cut flow.
3. **Boot recovery:** on start, close every `ended_at IS NULL` session and every `REVOKING` room via the cut flow with `SERVER_RECOVERY`, calling LiveKit revoke first.
4. **Graceful shutdown (`SIGTERM`):** stop accepting connections, cut any active speaker, flush audit logs, then exit.
5. Single instance only in MVP; multi-instance requires the Redis adapter (ADR-007).

---

## 10. Hosting Topology
One Node service serves `/api/*`, `/socket.io/*`, and the built SPA (`apps/web/dist`) from the same origin; set `app.set("trust proxy", 1)` behind the platform proxy so per-IP rate limits see real client IPs. Detailed steps and free-tier caveats: `docs/DEPLOYMENT.md`.
