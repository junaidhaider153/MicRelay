# Development Roadmap — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18 | **Context:** solo developer using Antigravity; goal = ship a working, honest MVP as fast as realistically possible.
**Guiding principle:** prove real phone-to-speaker audio *before* building dashboards, accounts, or AI. Every milestone ends with a demo you can show and a tag you can return to.

---

## 1. Milestones (Prioritized, With Go/No-Go Gates)

| # | Milestone | Tickets | Est. (focused h) | Day | Gate / exit criterion | Pri |
| :-: | :--- | :--- | :-: | :-: | :--- | :-: |
| **M0** | Bootstrap | T0.0 | 0.5 | 0 | `check_consistency` green; Postgres up; LiveKit Cloud keys in `.env` | P0 |
| **M1** | **Audio PoC** | T0.1–T0.4 | 12 | 1–2 | **GO/NO-GO:** real phone on 4G speaks intelligibly out of the laptop (via tunnel). Do not start M2 until true. | P0 |
| **M2** | Control core + mutex | T1.1–T1.7 | 26 | 3–5 | Race test green ×100; cut fails closed; restart mid-session leaves no hot speaker | P0 |
| **M3** | Host + attendee UIs | T1.8–T1.10 | 15 | 6–7 | Two phones + host complete the full moderated flow locally; audit passes | P0 |
| **M4** | **MVP-Lite ships** | T2.1, T2.3, T2.6 | 9 | 8 | Public HTTPS URL works from an external phone on cellular; tag `m4-lite` | P0 |
| **M5** | **Tier A / `v1.0.0-mvp`** | T2.2, T2.4, T2.5, T2.7 | 15 | 9–10 | Self-test < 30 s, Playwright smoke green, device matrix rows 1–5 logged | P1 |
| **M6** | Venue pilot | T3.1–T3.4 | 16 | +2–3 | Measured reports in `reports/`; AV checklist published | P1 |
| **M7** | Production hardening | T4.1–T4.4 | — | on demand | Clean-room deploy + backup/restore drill | P1 |
| **M8** | Opt-in AI | T5.1–T5.4 | — | after privacy review | Consent UX + organizer demand validated | P2 |

*Days assume 7–8 focused hours/day with Antigravity doing most typing. After M1, replace these estimates with your measured pace.*

---

### 1.1 Planning Range (v1.4 realism buffer)
The hour figures above are *best-case with a fast agent*. WebRTC on real phones (iOS Safari mic/gesture rules, TURN, tunnels) and two UIs are where solo projects slip. Plan with a range and re-baseline after M1:

| Tier | Best case | Plan with (×1.5) | Calendar at 4–5 h/day (student schedule) |
| :--- | :-: | :-: | :-: |
| MVP-Lite (M0–M4) | ~60 h | **~90 h** | ~3 weeks |
| Tier A / `v1.0.0-mvp` (M5) | ~75 h | **~110 h** | ~3.5–4 weeks |

At 7–8 h/day the same ranges are ~12 and ~15 working days. Exams and deadlines move the calendar, not the order: **M1 is the only milestone worth starting before you have a free block of 2–3 days.**

---

## 2. Critical Path (Solo Order)

`T0.1 → T0.2 → T0.3 → T0.4 (GATE) → T1.1 → T1.2 → T1.3 → T1.4 → T1.5 → T1.6 → T1.7 → T1.8 → T1.9 → T1.10 → T2.1 → T2.3 → T2.6 (MVP-Lite) → T2.2/T2.4/T2.5 → T2.7`

Why this order: the riskiest unknowns (WebRTC on real phones, TURN, iOS Safari) are retired first; the mutex and fail-closed cut come before any UI that depends on them; UI is built last against a tested API.

Parallelism: none needed. Use idle agent time (waiting for a plan or test run) to write the next ticket's acceptance checks, not to start another ticket.

---

## 3. Scope Cut List (If Time Compresses — cut in this order)

1. T2.5 diagnostics drawer (keep host VU meter).
2. T2.4 Solo Self-Test (keep a one-paragraph README demo script).
3. T2.2 DSP (keep gain slider + panic mute + test tone; DSP default is *bypass* anyway).
4. Projector text spotlight animation (keep plain list in Host Console).
5. Playwright (keep the Vitest integration suite and the manual device matrix).

**Never cut:** PostgreSQL mutex + partial unique index, fail-closed Cut (+ Space shortcut), boot-time recovery (T1.7), short-TTL tokens, honest-claims discipline.

---

## 4. Top Risk Register

| Risk | Sev. | Mitigation |
| :--- | :-: | :--- |
| Phone audio blocked by CGNAT / campus firewall (UDP) | Critical | LiveKit Cloud TURN/TLS; test on cellular in M1; never assume STUN-only works |
| PA feedback / delayed self-audio | Critical | PTT-only, close-mic prompt, speaker `canSubscribe:false`, conservative gain, physical mixer mute |
| Approval race / dual speakers | Critical | `FOR UPDATE` + partial unique index; race test ×100 in gate |
| API restart / deploy mid-session leaves a hot speaker | High | Persisted deadlines + reaper + boot recovery (T1.7); graceful shutdown cuts speaker |
| iOS Safari mic/audio quirks, backgrounding | High | Gesture-armed mic, foreground guidance, physical iPhone test in M1 |
| Free-tier cold starts (Render sleeps after 15 min idle; ~1 min wake) | High | Wake the service 5 min before demos, or use an always-on ~$5–7/mo instance for real events (`docs/DEPLOYMENT.md`) |
| Neon free Postgres autosuspend adds first-query latency; always-polling would burn compute hours | Medium | Reaper polls only while a speaker session is active; idle API issues no timer queries |
| LiveKit token reuse after removal | High | `revokeTokenTs` (Cloud), 180 s TTL, per-participant identity, webhook reaper kicks unknown rejoins |
| AI agent scope drift / unapproved dependencies | Medium | Dependency allowlist (TRD §8), `/scope-guard`, one ticket per chat |
| Supply-chain (fresh malicious npm release) | Medium | pnpm `minimumReleaseAge`, frozen lockfile, install scripts allowlisted |
| LiveKit Cloud Build caps (5,000 participant-min/mo, 100 concurrent) | Low | Only host + 1 speaker connect; host connects only after *Start Audio Engine* and leaves on End |

---

## 5. Definition of Done (`v1.0.0-mvp`)
- `pnpm run gate` green in CI (consistency, lint, typecheck, unit **and** integration incl. mutex race, security cut, recovery).
- Public HTTPS deployment: Android Chrome + iOS Safari voice path into host speakers, including one cellular run and one UDP-blocked/TURN-TLS run.
- Self-test (or documented demo script) works from an external phone.
- `README.md` lists known limitations and **no unmeasured** capacity/latency/feedback claims.
