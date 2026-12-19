# System Architecture Overview — MicRelay

**Version:** 1.2 | **Date:** 2026-12-18

---

## 1. High-Level Control Plane vs. Media Plane Diagram

```mermaid
flowchart LR
    subgraph Audience["Audience Devices (50-200 Control Connections)"]
        A1["Waiting Attendees<br/>(HTTPS / WSS Only<br/>Zero Media Connection)"]
        A2["1 Approved Speaker<br/>(Explicit Mic Consent<br/>+ Push-to-Talk)"]
    end

    subgraph Control["MicRelay Control Plane (ONE Node.js service: Express 5 + Socket.IO + static SPA)"]
        API["REST API + Socket.IO Gateway<br/>Auth • Queue • Mutex • Audit • Reaper"]
        MS["MediaService Boundary<br/>(LiveKit Server SDK)"]
        PG[("PostgreSQL 16<br/>rooms • participants • requests<br/>speaking_sessions (Partial Unique Index)")]
        API --> PG
        API --> MS
    end

    subgraph Media["Media Plane (LiveKit SFU + STUN/TURN)"]
        SFU["LiveKit SFU<br/>1 Authorized Publisher -> 1 Host Receiver<br/>DTLS-SRTP • Opus • TURN/TLS"]
    end

    subgraph Venue["Stage / Venue AV Chain"]
        HOST["Host Laptop Browser<br/>Receive-Only LiveKit Client<br/>Web Audio Meter + Optional DSP"]
        USB["USB Audio Interface / Line Out"]
        MIX["Venue Mixer + Hardware Mute"]
        PA["Amplifier & PA Loudspeakers"]
        HOST --> USB --> MIX --> PA
    end

    A1 <-->|"HTTPS / WSS Control Events"| API
    A2 <-->|"HTTPS / WSS Control Events"| API
    HOST <-->|"HTTPS / WSS Host Commands"| API
    MS -->|"Server API: Grant / Revoke canPublish"| SFU
    A2 -->|"WebRTC Opus Audio (PTT Held)"| SFU
    SFU -->|"Forwarded Audio Track"| HOST
```

---

## 2. Speaker Approval & Emergency Cut Sequence

```mermaid
sequenceDiagram
    autonumber
    participant Att as Attendee Phone
    participant API as Control Backend (Express/Socket.IO)
    participant DB as PostgreSQL (Mutex)
    participant LK as LiveKit SFU
    participant Host as Host Laptop (PA)

    Att->>API: queue:raise-hand (idempotencyKey)
    API->>DB: INSERT speaker_requests (server sequence_no)
    API-->>Host: queue:updated (roomStateVersion++)

    Host->>API: POST /requests/:requestId/approve (idempotencyKey)
    API->>DB: BEGIN -> SELECT rooms FOR UPDATE -> INSERT speaking_sessions (ended_at=NULL, arm_deadline_at) -> COMMIT
    API->>LK: Create short-TTL token (canPublish=true, 180s)
    API-->>Att: speaker:grant (private socket, short-TTL token + armDeadlineAt)
    API-->>Host: speaker:approved (public, no token)

    Att->>Att: Taps ENABLE MIC (gesture) -> getUserMedia()
    Att->>LK: Connect & publish MUTED Opus track (armed)
    LK-->>API: host ack-live when the speaker track arrives (primary; optional webhook track_published)
    API-->>Host: speaker:started (slot clock begins)
    Att->>LK: Hold-to-talk = unmute (no reconnect delay)
    LK-->>Host: Forward remote audio track -> Web Audio -> Venue PA

    Host->>API: POST /speaker/cut (Spacebar panic cut)
    API->>DB: UPDATE rooms SET status='REVOKING'
    API->>LK: updateParticipant(canPublish=false) + removeParticipant(revokeTokenTs on Cloud)
    LK-->>Host: Track unpublished immediately
    API->>DB: Close speaking_sessions (ended_at=NOW), active_speaker_id=NULL, status='OPEN'
    API-->>Att: speaker:ended (HOST_CUT)
    API-->>Host: speaker:ended + queue:updated
```

---

## 3. Scaling Trajectory

| Stage | Topology | Trigger to Advance |
| :--- | :--- | :--- |
| **Stage 0: MVP / PoC** | ONE Node service (`api` + built SPA) on Render/VPS + Neon Postgres + LiveKit Cloud Free (`docs/DEPLOYMENT.md`) | Verified 1-speaker live audio + 15-second self-test |
| **Stage 1: Venue Pilot** | Single Linux VPS Docker Compose (`Caddy/Nginx` + `api`(+SPA) + `Postgres` + `LiveKit` w/ embedded TURN) OR Managed LiveKit Cloud | Verified 200 control clients + real auditorium PA test |
| **Stage 2: Multi-Instance Control** | Multiple `api` instances behind Nginx + Redis Socket.IO adapter + Managed PostgreSQL | Multiple concurrent events / high availability SLA |
| **Stage 3: Distributed Media** | Multi-node self-hosted LiveKit with Redis room routing OR LiveKit Cloud Scale | Multiple large venues exceeding single SFU node capacity |
