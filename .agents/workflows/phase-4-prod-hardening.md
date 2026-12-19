---
description: Phase 4 (T4.1-T4.4) - accounts, purge worker, self-hosted LiveKit+TURN, runbook
---
# /phase-4-prod-hardening — Production Hardening

Read `docs/DEVELOPMENT_PLAN.md` (T4.1–T4.4), `docs/ARCHITECTURE.md`, `docs/TRD.md` §3, §9. T4.1 adds `organizations`, `users`, `room_hosts` with a NEW migration (never edit applied ones). T4.2 purge worker. T4.3 `docker-compose.prod.yml` + TLS proxy + self-hosted LiveKit (pin image tag, open UDP 50000-60000, 7881/TCP, 5349/TCP) + backups. T4.4 `docs/OPERATIONS_RUNBOOK.md` + restore drill. Update `docs/DECISION_LOG.md` for every infrastructure choice.
