---
description: Phase 0 (T0.1-T0.4) - scaffold + prove real phone audio into the host laptop
---
# /phase-0-audio-poc — Audio Proof of Concept

Read `docs/DEVELOPMENT_PLAN.md` (T0.1–T0.4), `docs/TDD.md` §1, §2.1, §2.4, §2.5, `docs/TRD.md` §1 and §8. Do **not** build rooms, queues, auth or database.
1. **T0.1** Scaffold `apps/api` (Express 5, tsx/tsup, Vitest, ESLint flat config, pino, `/api/v1/health`, production static serve with `/{*splat}` fallback) and `apps/web` (Vite 8, React 19, React Router, Tailwind 4, dev proxy `/api` + `/socket.io`, `server.allowedHosts: ['.trycloudflare.com']`). Link `@micrelay/contracts`. Commit `pnpm-lock.yaml`. Only allowlisted deps. `pnpm run gate:quick` green.
2. **T0.2** `MediaService` + `LiveKitMediaService` with unit tests (grants, 180 s TTL, `canSubscribe:false`). Verify option names against installed SDK typings.
3. **T0.3** `/poc/host`: Start Audio Engine -> resume AudioContext -> connect receive-only -> play remote track (muted `<audio>` + MediaStreamSource) -> RMS bar. Dev-only token route.
4. **T0.4** `/poc/speaker`: explicit `getUserMedia` constraints, mute-before-publish arming, hold-to-talk unmute, show `getSettings()` + ICE candidate type.
5. Human gate: real phone on cellular via `cloudflared tunnel --url http://localhost:5173` -> speech intelligible from laptop speakers. Write `reports/phase0_audio_poc.md` (device, browser, network, candidate type, notes). Stop if it fails; do not start Phase 1.
