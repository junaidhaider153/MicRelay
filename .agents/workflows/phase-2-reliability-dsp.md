---
description: Phase 2 (T2.1-T2.7) - reconnect, DSP, projector, self-test, diagnostics, deploy, E2E
---
# /phase-2-reliability-dsp — Reliability, Demo Polish & Deploy

Read `docs/DEVELOPMENT_PLAN.md` (T2.1–T2.7), `docs/TDD.md` §2.4, `docs/UI_SPEC.md`, `docs/DEPLOYMENT.md`, `docs/TESTING_STRATEGY.md`. MVP-Lite order: **T2.1 -> T2.3 -> T2.6**; then T2.2, T2.4, T2.5, T2.7.
- T2.1 Socket.IO backoff+jitter + snapshot reconciliation; never restore stale `APPROVED`/`SPEAKING`.
- T2.2 `hostAudioEngine.ts` (bypass default, HPF 120 Hz, panic mute, optional `setSinkId`).
- T2.3 Projector (token from URL fragment, QR + code, ON AIR, spotlight, reduced motion).
- T2.4 Landing + 15-second Solo Self-Test, DEMO badge. T2.5 diagnostics + Wake Lock + host checklist.
- T2.6 Deploy per `docs/DEPLOYMENT.md`; verify from an external phone on cellular. Tag `m4-lite`.
- T2.7 Playwright smoke (Chromium fake media) + device matrix rows 1–5. Tag `v1.0.0-mvp`.
