# Control-Plane Load Test Results — MicRelay (Ticket T3.1)

**Status:** Unpopulated template — populate **ONLY** with real measured outputs from `k6` runs (`AGENTS.md` §1.6, `docs/TESTING_STRATEGY.md` §1 & §3 row 6, `docs/SRS.md` NFR-04). Never pre-fill or extrapolate unmeasured numbers.

---

## 1. Test Environment

| Field | Value |
| :--- | :--- |
| **Target `BASE_URL`** | _TBD_ (e.g. `http://127.0.0.1:4000` or `https://<staging-host>`) |
| **Commit / Tag** | _TBD_ |
| **Date (UTC)** | _TBD_ |
| **API Host Specs (CPU / RAM / OS)** | _TBD_ |
| **Node.js Version** | _TBD_ |
| **PostgreSQL Specs (Local 16 / Neon Tier)** | _TBD_ |
| **`k6` Version** | _TBD_ |
| **Media Mode** | _TBD_ (e.g. LiveKit Cloud Build or mocked `IMediaService`) |

---

## 2. Exact Run Commands

### Local Single-Service Production Server (with `TRUST_PROXY=1` for per-VU synthetic client IPs)
```bash
pnpm run build
NODE_ENV=production SERVE_WEB=true TRUST_PROXY=1 LOG_LEVEL=warn node apps/api/dist/server.js
```

### Execute Staged 50 / 100 / 200 VU Control-Plane Runs (`tests/load/control_plane_200.js`)
```bash
# 50 concurrent attendees + host moderation loop
k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=50 -e HOLD_SECONDS=60 tests/load/control_plane_200.js

# 100 concurrent attendees + host moderation loop
k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=100 -e HOLD_SECONDS=60 tests/load/control_plane_200.js

# 200 concurrent attendees + host moderation loop
k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=200 -e HOLD_SECONDS=60 tests/load/control_plane_200.js
```

### Staging HTTPS Run (Real Proxy, `SPOOF_CLIENT_IP=false`)
```bash
k6 run -e BASE_URL=https://<your-staging-domain> -e TARGET_VUS=50 -e SPOOF_CLIENT_IP=false -e HOLD_SECONDS=60 tests/load/control_plane_200.js
```

> **Note on Rate Limiting:** `configs/room_policy.yaml` sets `join_per_ip_per_minute: 30`. Local single-machine tests use `SPOOF_CLIENT_IP=true` with `TRUST_PROXY=1` so each VU sends a distinct `X-Forwarded-For` header simulating separate attendee devices. On staging behind a reverse proxy that overwrites `X-Forwarded-For`, set `SPOOF_CLIENT_IP=false` and note any expected `429` behavior if all VUs share one egress IP.

---

## 3. Measured Results Summary (Fill After Running `k6`)

| Metric | 50 VUs | 100 VUs | 200 VUs | Target / Gate |
| :--- | :---: | :---: | :---: | :--- |
| **HTTP Error Rate (`http_req_failed`)** | _TBD_ | _TBD_ | _TBD_ | `< 2%` |
| **Unintended 5xx Errors (`http_5xx_errors`)** | _TBD_ | _TBD_ | _TBD_ | `0` |
| **Join Latency p95 / p99 (`join_duration_ms`)** | _TBD_ | _TBD_ | _TBD_ | `p95 < 1000 ms` |
| **Voice Hand-Raise p95 / p99 (`queue_voice_duration_ms`)** | _TBD_ | _TBD_ | _TBD_ | `p95 < 500 ms` |
| **Text Question p95 / p99 (`queue_text_duration_ms`)** | _TBD_ | _TBD_ | _TBD_ | `p95 < 500 ms` |
| **Host Approve p95 (`approve_duration_ms`)** | _TBD_ | _TBD_ | _TBD_ | `p95 < 1500 ms` |
| **Host Mute/Cut p95 (`cut_duration_ms`)** | _TBD_ | _TBD_ | _TBD_ | `p95 < 2500 ms` |
| **WS Connect Success (`ws_connect_success`)** | _TBD_ | _TBD_ | _TBD_ | `>= 98%` |
| **Active Connected / Unexpected Drops (`ws_active_connected` / `ws_dropped_unexpected`)** | _TBD_ | _TBD_ | _TBD_ | `0` unexpected drops |
| **Host Approve→Mute Cycles Completed (`host_moderation_cycles`)** | _TBD_ | _TBD_ | _TBD_ | `> 0`, zero mutex errors |
| **Peak API Process CPU / RSS RAM** | _TBD_ | _TBD_ | _TBD_ | Record observed |
| **PostgreSQL Lock Wait / Pool Saturation Notes** | _TBD_ | _TBD_ | _TBD_ | Record observed |

---

## 4. Observations, Bottlenecks & Follow-Up Actions

- **50 VUs:** _TBD_
- **100 VUs:** _TBD_
- **200 VUs:** _TBD_
- **Bottlenecks Identified:** _TBD_
- **Conclusion (Honest Capacity Statement for README):** _TBD_
