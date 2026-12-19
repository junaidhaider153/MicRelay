# Product Requirements Document (PRD) — MicRelay

**Product Name:** MicRelay — Zero-Install Browser Audience Microphone Platform  
**Document Version:** 1.3 | **Date:** 2026-12-18 | **Status:** Pre-development baseline (development-ready)  
**Product Promise:** *Your audience is the microphone.* Attendees join through a QR code, request the floor, and speak through their phones only after host authorization.  
**Companion Docs:** `docs/TRD.md`, `docs/TDD.md`, `docs/SRS.md`, `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md`, `docs/AI_AGENT_ARCHITECTURE.md`, `docs/UI_SPEC.md`

---

## 1. Executive Summary & Vision

In university seminars, lectures, corporate town halls, workshops, and community meetups (50–200 attendees), Q&A sessions routinely stall because one or two handheld wireless microphones must be walked down aisles between seats. This interrupts event momentum, consumes volunteer labor, discourages questions from attendees seated far from aisles, and leaves un-miked audience questions completely inaudible on livestreams and recordings.

**MicRelay** transforms the smartphones already in attendees' pockets into controlled, temporary audience microphones—with **zero app installation** and **zero attendee accounts**. A host opens a room on a stage laptop connected to the venue's existing mixer/PA system and projects a QR code. Attendees scan the QR code to join on the lightweight control plane (HTTPS/WSS), raise a hand or submit a typed question, and wait in a deterministic server-ordered queue. Only when the host explicitly approves a speaker does the backend authorize a short-lived WebRTC audio publish grant through a Selective Forwarding Unit (LiveKit SFU), allowing that single attendee to speak via Push-to-Talk (PTT) straight into the room's PA system.

MicRelay replaces the physical **audience microphone handoff**, NOT the venue's sound reinforcement system (mixer, amplifier, loudspeakers, or presenter microphones).

---

## 2. Target Users, Roles & Trust Boundaries

| Role | Primary Goals | Core Responsibilities | Trust Boundary |
| :--- | :--- | :--- | :--- |
| **Organizer** *(Phase 4)* | Provision rooms for societies, departments, or corporate teams | Create workspaces, configure policies, appoint room hosts | Authenticated account; organization-scoped permissions |
| **Host / Moderator** | Keep Q&A orderly, fast, and troll-free | Create room, launch audio engine, display QR/Projector mode, approve/reject queue, cut active speaker (`Spacebar`), lock/end room | Authenticated privileged session; room-scoped authority |
| **Audience Participant** | Ask a question effortlessly from any seat without downloading an app | Scan QR or enter 6-char code, enter display name (+ optional seat/row), raise hand or submit text question, hold-to-talk when approved | **Untrusted client**; zero self-granted media publish authority |
| **AV Technician** | Prevent PA feedback, clipping, and speaker blowouts | Connect host laptop via USB audio interface to mixer line input, manage channel gain, maintain independent physical hardware mute/fader | Physical control over venue audio path |
| **Host Laptop** | Reliable bridge from digital WebRTC stream to venue PA | Connect receive-only to LiveKit SFU, run optional Web Audio level meter/DSP, output via OS default audio device | Trusted event endpoint (still subject to OS/browser audio config) |

---

## 3. Problem Validation & Market Positioning

### 3.1 Real-World Pain Points Solved
1. **Mic-runner latency & friction:** Passing handheld mics across auditorium rows disrupts Q&A flow and requires dedicated volunteers.
2. **Shy & back-row exclusion:** Attendees far from aisles or hesitant to draw attention skip asking questions; combining **Voice Hand-Raise** and **Typed Text Questions** in one moderated queue lowers participation friction.
3. **Hybrid / livestream audio blind spot (Post-MVP expansion):** Because the host laptop receives a clean digital stream, MicRelay establishes a foundation for routing audience audio to both PA and OBS/Zoom via dedicated multi-output/mix-minus audio interfaces.
4. **Hardware cost & maintenance burden:** Dedicated phone-as-mic hardware boxes, throwable DECT microphones, and ceiling beamforming arrays require capital procurement, charging, and maintenance out of reach for student societies, workshops, and mid-size venues.

### 3.2 Venue Scope & Honest Positioning
* **Ideal Target Venues:** Classrooms, university seminar halls, startup demo days, workshops, corporate all-hands, and medium auditoriums (50–200 attendees) equipped with a conventional mixer and PA system.
* **Explicitly Out of Scope:** Concerts, musical performances, large outdoor rallies, or broadcast environments demanding ultra-low hardware RF latency.
* **Evidence Discipline:** Quantitative market size, competitor pricing, and participation uplift claims from early brainstorming are treated as **unverified hypotheses** until confirmed via dated primary sources and 5–10 organizer/AV interviews (`docs/RESEARCH_AND_VERIFICATION.md`).

---

## 4. Product Scope: Strict MVP vs. Post-MVP

### 4.1 MVP In Scope (Phases 0–2; MVP-Lite = P0 subset, full Tier A = + P1 — see `docs/DEVELOPMENT_PLAN.md` §1)
1. **Instant Room Creation & Secure QR Join:** Host creates a room and receives a high-entropy invitation URL (QR code) plus a 6-character human-readable short code.
2. **Zero-Install, Zero-Account Attendee Join:** Mobile browser (Android Chrome & iOS Safari) joins via HTTPS with display name + optional seat/row label.
3. **Unified Moderated Queue (Voice + Text):** Attendees raise a voice hand or submit a typed text question (up to 500 chars); server assigns deterministic ordering (`sequence_no`).
4. **Server-Enforced Single-Speaker Mutex:** At most **one** audience speaker holds a publish grant per room at any moment, enforced in PostgreSQL (`FOR UPDATE` + partial unique index) and LiveKit SFU (`canPublish`).
5. **Host Approval + Explicit Push-to-Talk (PTT):** Host approves one queued attendee; attendee taps **Enable Mic** (explicit browser mic consent; the mic is armed muted) and then transmits only while pressing/holding Talk, with a **Finish** button to end their own turn.
6. **Emergency Host Cut (`Spacebar`) & Slot Timer:** One-action host cut immediately revokes SFU publish permission, stops audio, and fails closed until reconciled; configurable slot timer (default 60 s, started when the mic is armed) enforced server-side and surviving API restarts.
7. **Host Audio Engine & Level Meter:** Receive-only LiveKit connection, explicit `"Start Audio Engine"` user gesture unlock, live RMS/VU meter, panic mute, optional bypassable experimental DSP (HPF 120 Hz + compressor), and OS default output guidance.
8. **Projector Mode:** High-contrast stage view displaying scannable QR, short code, live `ON AIR` speaker indicator (CSS pulse; optional host-relayed level meter), and spotlighted text question.
9. **Reconnect & Audit Trail:** Exponential-backoff reconnect restoring full authoritative `room:snapshot` without silently restoring stale speaker permissions; timestamped host moderation audit log; host, projector and attendee all survive a page refresh.
10. **Safe by Default:** restart-safe speaker revocation (no hot mic after a crash/deploy), Unicode-safe names (Urdu/Arabic ok), `dir="auto"` rendering.
11. **Solo Judge / AV Pre-Event Self-Test:** Built-in 15-second guided host+phone verification flow so a solo evaluator or AV technician can validate the entire audio path immediately.

### 4.2 Explicitly Deferred (NOT in MVP)
* **Video streams** or screen sharing from attendees.
* **Simultaneous open microphones** (multi-speaker panel mixing / MCU).
* **Audio recording by default** (ADR-008: privacy-first, zero audio stored).
* **AI live captions, transcription, and Q&A summarization** (strictly Phase 5 opt-in with visible consent banners; see `docs/AI_AGENT_ARCHITECTURE.md`).
* **Simultaneous PA + OBS/Zoom mix-minus routing** (Phase 5 dedicated audio routing milestone).
* **Organization multi-tenancy, SSO, billing/subscriptions** (Phase 4/5).
* **Redis multi-node clustering & standalone Coturn** (deferred until horizontal scale demands it; ADR-007).

---

## 5. Core User Journeys

### Journey A: Stage Setup (Host + AV Tech — 90 Seconds)
1. Host opens MicRelay on stage laptop (wired Ethernet preferred), connects USB audio interface to mixer line input.
2. Host creates room ("AI Engineering Seminar Q&A"), clicks **"Start Audio Engine"** (unlocking browser `AudioContext`), and runs the **Audio Output Test Tone** to verify mixer channel level.
3. Host opens the projector link (`/projector/:roomId#pt=…`) on the secondary projector display showing QR code and short code.

### Journey B: Audience Join & Moderated Voice Question
1. Attendee scans projector QR on Android Chrome or iOS Safari (stays on own 4G/5G or campus Wi-Fi).
2. Enters Display Name ("Ali — Row 4") and taps **Join Room** (connects ONLY to control plane WSS; zero media session created).
3. Taps **Raise Hand (Voice)** -> sees live queue position (`#2 in queue`).
4. Host clicks **Approve** -> backend acquires mutex, creates speaking session, sends short-lived LiveKit token solely to Ali's socket.
5. Ali's phone flashes **"Host approved your turn — tap Enable Mic"** (gentle vibration if supported).
6. Ali taps **Enable Mic** (browser mic prompt on first use) -> phone connects to LiveKit and publishes a *muted* track within 30 s ("Mic ready — hold to talk").
7. Ali presses and holds **HOLD TO TALK** -> track unmutes instantly (no connection delay) -> Opus audio streams via the SFU to the Host Laptop -> venue PA. Tip shown: *"Hold phone ~3 inches from mouth"*.
8. Ali releases the button (or taps **Finish**, or the Host presses `Spacebar` to Cut, or the slot timer expires) -> transmission stops, backend revokes `canPublish`, closes the session and releases the mutex for the next speaker.

### Journey C: Shy Attendee Typed Question
1. Attendee taps **Ask via Text**, types question, submits.
2. Question enters the host's unified queue tagged `TEXT`; host can spotlight it on the Projector screen or mark it answered/dismissed.

---

## 6. Provisional Success Metrics & Validation Gates

All targets below are **provisional internal acceptance gates**, NOT claimed production achievements until verified in `reports/`:

| Metric | Provisional Target / Gate | Verification Method |
| :--- | :--- | :--- |
| Phone-to-PA end-to-end latency | Typical `< 300 ms`; p95 `< 500 ms` (stretch p95 `< 200 ms`) | Independent acoustic clap/pulse recording (NOT ICE RTT) |
| Host emergency cut cessation | `< 250 ms` from cut action to audible output stop | Synchronized host/PA audio capture |
| Cold browser join-to-queue | `< 10 seconds` from QR scan to visible queue entry | Stopwatch / Playwright timing on mobile |
| Cross-network connect success | `>= 98%` across Wi-Fi, 4G/5G, and UDP-blocked TURN/TLS | Cross-device test matrix (`docs/TESTING_STRATEGY.md`) |
| Single-speaker mutex invariant | `100%` pass (0 unauthorized publishes, 0 dual active speakers) | Concurrent race + adversarial security tests |
| Control-plane concurrency | `50–200` simultaneous control connections, 1 active publisher | k6 load test with recorded CPU/RAM/latency telemetry |
