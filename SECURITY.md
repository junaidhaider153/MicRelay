# Security Policy — MicRelay

## Threat Model Priorities
MicRelay bridges untrusted audience smartphones to amplified venue Public Address (PA) systems. The highest-severity security failures are:
1. **Unauthorized Audio Publication:** Any attendee publishing audio to the LiveKit room without server-verified host approval.
2. **Mutex Bypass (Dual Active Speakers):** Concurrent approval race conditions or stale tokens allowing two simultaneous speakers.
3. **Token Reuse After Removal:** A kicked/cut participant rejoining a self-hosted LiveKit room with a previously issued JWT.
4. **Host Impersonation:** Attendee join codes or QR links leaking host credentials or granting moderation privileges.
5. **Silent Audio Capture / Privacy Violation:** Recording or forwarding microphone audio without explicit user consent and visible ON AIR state.

## Security Invariants Enforced in Code
- Server-only `LIVEKIT_API_SECRET`, `SESSION_JWT_SECRET` and `INVITE_HMAC_SECRET` (never in `apps/web`, never in a `VITE_*` variable, never in logs).
- Three-layer single-speaker mutex (PostgreSQL `FOR UPDATE` + partial unique index + LiveKit `canPublish`).
- Short-TTL media tokens (`<= 180s`) and explicit backend re-authorization on reconnect.
- Strict Zod runtime validation on all REST and Socket.IO payloads.
- Rate limiting on room join (`300/min/IP` for shared venue Wi-Fi NATs), code guessing (`20 failed lookups/min/IP`; successful lookups are not throttled), hand raise, and failed auth.

## Reporting a Vulnerability
Please report security issues privately to the repository maintainers before opening a public issue. Include reproduction steps, affected component (`apps/api`, `apps/web`, `LiveKit`), and severity impact.

## Token Model (v1.4)
- Host / projector / participant JWTs (`jose`, HS256, distinct `aud`, 12 h max, never beyond room expiry). Host token persisted in `localStorage`; projector token travels in the URL fragment; neither ever in query strings or logs.
- LiveKit tokens (ADR-027):
  - **Speaker:** `<= 180 s` TTL, `canPublish: true`, `canSubscribe: true` (to hear opt-in Host Talkback), `canPublishData: false`, `canPublishSources: [MICROPHONE]`. Per-session LiveKit identity (ADR-023); private `speaker:grant` only.
  - **Host:** `900 s` TTL (re-issued on demand), `canSubscribe: true`, `canPublish: true` (`canPublishSources: [MICROPHONE]`) for opt-in Hold-to-Reply Talkback (mic never captured until explicitly enabled; local playback auto-mutes while holding PTT).
  - **Opt-in Remote Listener (`POST /media/listener-token`):** OFF by default (zero LiveKit token on `/join`), strict receive-only (`canPublish: false`, `canSubscribe: true`, `canPublishData: false`), server-capped via `MAX_REMOTE_LISTENERS_PER_ROOM` (default `25`; `0` disables for strict PA-only events), and evicted on kick/ban or room end.
  - TTL limits only the initial connect — revoke with `removeParticipant` (+ `revokeTokenTs`, a bigint in **seconds**, on LiveKit Cloud). The webhook reaper is optional hardening.
- Short-code join is an accepted, rate-limited convenience path (32^6 codes); the host can Lock the room; bans are best-effort (no accounts).

## Supply Chain
Frozen lockfile in CI, `minimumReleaseAge` (7 days), install-script allowlist, dependency allowlist (`docs/TRD.md` §8), `pnpm audit` before releases.
