# Development Plan & Ticket Backlog — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18 | **Audience:** one developer + Antigravity agent
**Workflow:** one ticket at a time → plan → approve → implement → `pnpm run gate:quick` (inner loop) → `pnpm run gate` (before commit) → commit `type(scope): summary [T#.#]`.
Use the `/next-ticket` workflow to start each ticket. Estimates are **planning heuristics for AI-assisted solo work, not measurements** — re-baseline after M1.

---

## 1. Delivery Tiers & Cut Line

| Tier | Tickets | Est. focused hours | Calendar (7–8 h/day) | Outcome |
| :--- | :--- | :---: | :---: | :--- |
| **MVP-Lite** (ship first) | `T0.0`–`T1.10`, `T2.1`, `T2.3`, `T2.6` | ~60 | 7–8 days | Moderated voice+text Q&A on public HTTPS, projector, reconnect-safe |
| **Tier A — full MVP (`v1.0.0-mvp`)** | MVP-Lite + `T2.2`, `T2.4`, `T2.5`, `T2.7` | ~75 | 10 days | + host DSP, solo self-test, diagnostics, Playwright smoke, device matrix |
| **Tier B — verified pilot** | `T3.1`–`T3.4` | ~16 | +2–3 days | Measured load/acoustic reports, AV checklist |
| **Tier C — production + AI** | `T4.1`–`T5.4` | — | after demand validated | Accounts, self-host, opt-in AI |

Priority legend: **P0** = needed for MVP-Lite · **P1** = completes Tier A / pilot · **P2** = post-MVP.

---

## 2. Ticket Backlog

### Day 0 — `/bootstrap`
| ID | Pri | Est | Depends | Deliverable & acceptance ("done when") |
| :--- | :-: | :-: | :-: | :--- |
| **T0.0** | P0 | 0.5h | — | Node `>=24.11`, pnpm `>=10`, Docker, `.env` filled, LiveKit Cloud project created, `docker compose up -d postgres` healthy, `node scripts/check_consistency.mjs` green. |

### Phase 0 — Audio Proof of Concept — `/phase-0-audio-poc`
| ID | Pri | Est | Depends | Deliverable & acceptance |
| :--- | :-: | :-: | :-: | :--- |
| **T0.1** | P0 | 3h | T0.0 | Scaffold `apps/api` (Express 5, `tsx watch`, `tsup` build, Vitest, ESLint flat config, pino) and `apps/web` (Vite + React 19 + React Router + Tailwind 4) linked to `@micrelay/contracts`; Vite dev proxy for `/api` + `/socket.io`; `server.allowedHosts` for tunnels; API serves `apps/web/dist` + SPA fallback in production (`/{*splat}`, Express 5 syntax); `/api/v1/health`; `pnpm-lock.yaml` committed; `pnpm run gate:quick` green. |
| **T0.2** | P0 | 2h | T0.1 | `MediaService` (`createHostReceiveToken`, `createSpeakerPublishToken`, `revokeSpeakerPublish`, `removeParticipant`, `ensureRoom`, `closeRoom`) + unit tests with mocked SDK (grants exactly as `docs/TDD.md` §2.1; speaker TTL ≤ 180 s; `canSubscribe:false`; per-session identity helper `speakerIdentity(participant, sessionId)` (ADR-023); `removeParticipant` passes `revokeTokenTs` as `bigint` **seconds**). |
| **T0.3** | P0 | 3h | T0.2 | `/poc/host`: *Start Audio Engine* → `AudioContext.resume()` → connect receive-only → play remote track → RMS bar. Dev-only token route `POST /api/v1/poc/token` (guarded by `NODE_ENV!=='production'`). |
| **T0.4** | P0 | 4h | T0.3 | `/poc/speaker`: explicit `getUserMedia` constraints, **arm-then-talk** (connect + publish muted track; hold button unmutes), shows `getSettings()` and ICE candidate type. **GATE (go/no-go):** real phone on 4G → host laptop speakers, intelligible, over a Cloudflare quick tunnel; record result in `reports/phase0_audio_poc.md`. |

### Phase 1 — Moderated MVP Core — `/phase-1-mvp-core`
| ID | Pri | Est | Depends | Deliverable & acceptance |
| :--- | :-: | :-: | :-: | :--- |
| **T1.1** | P0 | 2.5h | T0.1 | Prisma 7 wired (`pg` adapter), `pnpm db:init` creates `init` + separate `invariants` migration and applies both; `tests/integration/db_invariants.test.ts`: raw second active session → `23505 one_active_speaker_per_room`; duplicate open voice request → `23505`. Vitest `globalSetup` migrates `TEST_DATABASE_URL`. |
| **T1.2** | P0 | 4h | T1.1 | Auth (`jose`: host/projector/participant JWTs, `docs/API_DOCUMENTATION.md` §1) + `roomService` + REST: `POST /rooms`, `GET /rooms/:id`, `GET /rooms/lookup/:code`, `POST /join`, `GET /snapshot`, idempotent `POST /lock`, `POST /spotlight`, `POST /end` (no speaker logic yet), `POST /media/host-token`; HMAC invite hash; rate limits; `trust proxy`. |
| **T1.3** | P0 | 3h | T1.2 | `socketGateway`: authenticated handshake, channels `room:`/`participant:`/`host:`, presence with `disconnect_grace_seconds`, `room:snapshot`, version-gap resync, per-socket token-bucket limits. |
| **T1.4** | P0 | 3h | T1.3 | `queueService`: create (VOICE/TEXT) with server `sequence_no` + idempotency key, cancel, host `reject`, `complete` (TEXT answered), spotlight; broadcast only after commit. |
| **T1.5** | P0 | 4h | T1.4, T0.2 | `approveRequest` per `docs/TDD.md` §2.2: `FOR UPDATE`, persisted `arm_deadline_at`, compensating tx on media failure, `23505`→`409 ACTIVE_SPEAKER_EXISTS`, private `speaker:grant` + public `speaker:approved`. `tests/integration/mutex_race.test.ts` passes 100× in a loop. |
| **T1.6** | P0 | 4h | T1.5 | `cutActiveSpeaker`, `finishSpeaking`, `removeParticipant`, `endRoom` per `docs/TDD.md` §2.3 (fail-closed `REVOKING`, `revokeTokenTs` on Cloud, `removeParticipant`); `tests/integration/security_cut.test.ts`. **Manual (LiveKit Cloud):** cut a speaker, then re-approve the *same* person within 60 s — they must connect (ADR-023). |
| **T1.7** | P0 | 3h | T1.6 | `reaperService` (persisted deadlines: grace/slot/disconnect), **boot-time recovery**, graceful shutdown, host `ack-live` = primary arm confirmation (ADR-024), per-session speaker identity (ADR-023); `tests/integration/recovery.test.ts` (restart mid-session leaves no hot speaker). |
| **T1.8** | P0 | 6h | T1.6, T0.3 | Host Console `/host/:roomId`: Start Audio Engine + Test Tone + VU, queue (Voice/Text), Approve/Reject/Kick, active-speaker card, **Space = Cut** (global capture handler, see `docs/UI_SPEC.md`), Lock/End, host-token persistence + recovery link, projector link. |
| **T1.9** | P0 | 6h | T1.6, T0.4 | Mobile `/join/:code`: name form (Unicode-safe), token persistence/rejoin, Raise Hand / Ask Text, queue rank, approval alert, **Enable Mic** gesture → arm → **Hold to Talk**, Done button, stuck-PTT guards, mic-denied recovery. |
| **T1.10** | P0 | 3h | T1.7–T1.9 | Run `/audit-mutex-security`; full `pnpm run gate`; fix findings; tag `m3-core`. |

### Phase 2 — Reliability, DSP & Demo Polish — `/phase-2-reliability-dsp`
| ID | Pri | Est | Depends | Deliverable & acceptance |
| :--- | :-: | :-: | :-: | :--- |
| **T2.1** | P0 | 3h | T1.10 | Socket.IO backoff+jitter reconnect + snapshot reconciliation on host, projector, attendee; never restores stale `APPROVED`/`SPEAKING`; `tests/integration/reconnect.test.ts`. |
| **T2.2** | P1 | 4h | T1.8 | `hostAudioEngine.ts`: bypass-by-default HPF 120 Hz, experimental compressor, master gain, panic mute, analyser; optional output-device picker (`AudioContext.setSinkId`, Chromium); UI disclaimer. |
| **T2.3** | P0 | 3h | T1.8 | Projector `/projector/:roomId` (token from URL **fragment**): QR + short code, ON AIR card (CSS pulse; P1: relayed `audio:level`), text spotlight, reduced-motion safe. |
| **T2.4** | P1 | 3h | T1.9 | Landing `/` + Solo Self-Test (15 s) with clearly badged `DEMO` queue walkthrough. |
| **T2.5** | P1 | 3h | T2.2 | Diagnostics drawer (`getStats`: RTT, jitter, loss, candidate type), Wake Lock on host + phone, host "keep awake / disable tab discard" checklist. |
| **T2.6** | P0 | 3h | T1.10 | `Dockerfile`, deploy per `docs/DEPLOYMENT.md` (API+SPA on one service, Neon, LiveKit Cloud + webhook), `/health` check, public HTTPS works from an external phone on cellular. **Optional hardening:** `POST /webhooks/livekit` + webhook URL in LiveKit Cloud (`LIVEKIT_WEBHOOKS_ENABLED=true`). |
| **T2.7** | P1 | 5h | T2.6 | Playwright smoke (`join-and-queue`, `approve-and-cut`, `reconnect`, Chromium fake media) + device matrix rows 1–5 of `docs/TESTING_STRATEGY.md`; tag `v1.0.0-mvp`. |

### Phase 3 — Venue Pilot & Verification — `/phase-3-venue-pilot`
| ID | Pri | Deliverable |
| :--- | :-: | :--- |
| **T3.1** | P1 | k6 50/100/200 control-plane test → `reports/load_test_results.md` |
| **T3.2** | P1 | Physical Android+iOS cross-network matrix → `reports/network_matrix.md` |
| **T3.3** | P1 | Auditorium acoustic latency + feedback-margin test → `reports/venue_pilot_report.md` |
| **T3.4** | P1 | `docs/AV_OPERATOR_CHECKLIST.md`; README metrics from measured data only |

### Phase 4 — Production Hardening — `/phase-4-prod-hardening`
| ID | Pri | Deliverable |
| :--- | :-: | :--- |
| **T4.1** | P1 | Organizer auth + organizations + `room_hosts` (NEW migration adds `organizations`, `users`, `room_hosts`) |
| **T4.2** | P1 | Room expiry + ephemeral data purge worker |
| **T4.3** | P1 | `docker-compose.prod.yml` + Caddy/Nginx TLS + self-hosted LiveKit + embedded TURN/TLS + Postgres backups (pin the LiveKit image tag) |
| **T4.4** | P1 | `docs/OPERATIONS_RUNBOOK.md` + clean-room restore drill |

### Phase 5 — Opt-In AI — `/phase-5-ai-agent`
| ID | Pri | Deliverable |
| :--- | :-: | :--- |
| **T5.1** | P2 | `services/ai-agent/` (LiveKit Agents, receive-only, opt-in) |
| **T5.2** | P2 | Ephemeral live captions with `< 0.65` abstention + consent badges |
| **T5.3** | P2 | Advisory duplicate-question clusters |
| **T5.4** | P2 | Grounded post-event digest + 24 h auto-purge; `RQ-08` mix-minus investigation |

---

## 3. Per-Ticket Definition of Done
1. Only files that belong to the ticket changed (`/scope-guard` clean). 2. New endpoints/events/columns reflected in `docs/API_DOCUMENTATION.md`, `packages/contracts`, `docs/DATABASE_SCHEMA.md` (`/docs-sync`). 3. `pnpm run gate` green. 4. Manual check from the ticket's acceptance column performed. 5. Commit message contains `[T#.#]`; tag milestones (`m1-audio`, `m3-core`, `m4-lite`, `v1.0.0-mvp`).
