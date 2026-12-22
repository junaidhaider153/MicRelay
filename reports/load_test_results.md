# Control-Plane Load Test Results — MicRelay (Ticket T3.1)

**Status:** Measured locally on 2026-12-20 (`50 / 100 / 200 VUs` against single-service production build + local PostgreSQL 16 + real LiveKit Cloud SFU). All values below are verbatim `k6` and OS process measurements (`AGENTS.md` §1.6, `docs/TESTING_STRATEGY.md` §1 & §3 row 6, `docs/SRS.md` NFR-04).

---

## 1. Test Environment

| Field | Value |
| :--- | :--- |
| **Target `BASE_URL`** | `http://127.0.0.1:4000` (`NODE_ENV=production SERVE_WEB=true TRUST_PROXY=1 LOG_LEVEL=warn`) |
| **Commit / Tag** | `4ac3db2` (`main`) |
| **Date (UTC)** | `2026-12-20` |
| **API Host Specs (CPU / RAM / OS)** | Intel Core i5-4670 @ 3.40 GHz (4 cores / 4 threads), 11.8 GB RAM, Windows 10 Pro (`10.0.19045`) |
| **Node.js Version** | `v24.19.0` |
| **PostgreSQL Specs (Local 16 / Neon Tier)** | Local PostgreSQL `16.16` (`localhost:5432`) |
| **`k6` Version** | `v2.4.0` (`windows/amd64`) |
| **Media Mode** | Real LiveKit Cloud (`LIVEKIT_URL` configured; every host `POST /speaker/cut` executed live WAN SFU revocation) |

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

> **Note on Rate Limiting:** `configs/room_policy.yaml` sets `join_per_ip_per_minute: 300`. Local single-machine tests use `SPOOF_CLIENT_IP=true` with `TRUST_PROXY=1` so each VU sends a distinct `X-Forwarded-For` header simulating separate attendee devices. On staging behind a reverse proxy that overwrites `X-Forwarded-For`, set `SPOOF_CLIENT_IP=false` and note any expected `429` behavior if all VUs share one egress IP.

---

## 3. Measured Results Summary (`2026-12-20`, Local Production Build + LiveKit Cloud)

| Metric | 50 VUs | 100 VUs | 200 VUs | Target / Gate |
| :--- | :---: | :---: | :---: | :--- |
| **Overall Threshold Verdict** | **PASS (all gates)** | **PASS (all gates)** | **PARTIAL** *(4 thresholds crossed; see §4)* | All thresholds green |
| **HTTP Error Rate (`http_req_failed`)** | `0.00%` (0 / 257) | `0.00%` (0 / 384) | `0.59%` (4 / 676) | `< 2%` |
| **Unintended 5xx Errors (`http_5xx_errors`)** | `0` | `0` | `4` *(all `status=0` TCP `EOF` resets on loopback; `0` Express 5xx logs)* | `0` |
| **Join Latency p95 / p99 (`join_duration_ms`)** | `36.79 ms` / `66.24 ms` | `40.17 ms` / `86.62 ms` | `408.78 ms` / `959.74 ms` | `p95 < 1000 ms`, `p99 < 2000 ms` |
| **Voice Hand-Raise p95 / p99 (`queue_voice_duration_ms`)** | `53.86 ms` / `70.00 ms` | `87.43 ms` / `115.70 ms` | `743.62 ms` / `1160 ms` *(crossed)* | `p95 < 500 ms`, `p99 < 1000 ms` |
| **Text Question p95 / p99 (`queue_text_duration_ms`)** | `53.75 ms` / `61.01 ms` | `113.81 ms` / `148.34 ms` | `806.20 ms` / `1440 ms` *(crossed)* | `p95 < 500 ms`, `p99 < 1000 ms` |
| **Host Approve p95 (`approve_duration_ms`)** | `39.84 ms` | `84.77 ms` | `820.78 ms` | `p95 < 1500 ms` |
| **Host Mute/Cut p95 (`cut_duration_ms`)** | `1.46 s` | `1.47 s` | `2.45 s` | `p95 < 2500 ms` |
| **WS Connect Success (`ws_connect_success`)** | `100.00%` (110 / 110) | `100.00%` (221 / 221) | `100.00%` (426 / 426) | `>= 98%` |
| **Active Connected / Unexpected Drops (`ws_active_connected` / `ws_dropped_unexpected`)** | `110` / `0` | `221` / `0` | `426` / `0` | `0` unexpected drops |
| **WS Broadcasts Received / Network Transfer (`ws_broadcasts_received` / `data_received`)** | `13,747` / `77 MB` | `37,760` / `252 MB` | `120,118` / `1.6 GB` | Record observed |
| **Host Approve→Mute Cycles Completed (`host_moderation_cycles`)** | `30` (0 mutex errors) | `30` (0 mutex errors) | `24` (0 mutex errors) | `> 0`, zero mutex errors |
| **Peak API Process Avg CPU (4-core) / Peak RSS RAM** | `1.7%` / `166.6 MB` | `2.3%` / `224.9 MB` | `2.9%` / `289.3 MB` | Record observed |
| **PostgreSQL Lock Wait / Server Error Log Notes** | `0` server warnings/errors; sub-55 ms queue p95 | `0` server warnings/errors; sub-115 ms queue p95 | `0` Express 5xx logs; serialized `rooms FOR UPDATE` queue contention + 4 loopback `EOF` resets | Record observed |

---

## 4. Observations, Bottlenecks & Follow-Up Actions

- **50 VUs:** Passed every threshold cleanly (`0.00%` HTTP errors, `0` 5xx, `100.00%` WS connect with `0` unexpected drops, `30` live LiveKit Cloud approve→mute cycles, join p95 `36.79 ms`, Peak RSS `166.6 MB`).
- **100 VUs:** Passed every threshold cleanly (`0.00%` HTTP errors, `0` 5xx, `100.00%` WS connect with `0` unexpected drops, `30` live LiveKit Cloud approve→mute cycles, join p95 `40.17 ms`, voice queue p95 `87.43 ms`, text queue p95 `113.81 ms`, approve p95 `84.77 ms`, cut p95 `1.47 s`, Peak RSS `224.9 MB`).
- **200 VUs:** Maintained `100.00%` WebSocket connect stability (`426 / 426` sessions, `0` unexpected drops, `24` mutex-clean moderation cycles, join p95 `408.78 ms`, approve p95 `820.78 ms`, cut p95 `2.45 s`, Peak RSS `289.3 MB`), with `0.59%` HTTP failure rate (`4 / 676`, passing `< 2%`). However, four strict thresholds were crossed:
  1. `queue_voice_duration_ms` (`p95 = 743.62 ms`, `p99 = 1160 ms`) and `queue_text_duration_ms` (`p95 = 806.20 ms`, `p99 = 1440 ms`) exceeded the `500 ms` / `1000 ms` target.
  2. `http_5xx_errors` recorded `4` (`status=0` TCP `EOF` resets on local loopback keep-alive reuse during peak surge — zero Express HTTP `5xx` responses were logged by the server).
- **Bottlenecks Identified (at 200 VUs):**
  1. **Full-queue broadcast amplification (`O(N²)`):** Each queue mutation currently broadcasts the complete queue array to every connected socket (`120,118` frames / `1.6 GB` transferred in ~100 s at 200 VUs, vs. `252 MB` at 100 VUs). Sending incremental queue deltas (or coalesced diffs) in a future optimization will reduce 200-VU bandwidth and event-loop serialization drastically.
  2. **Serialized `rooms FOR UPDATE` row lock during simultaneous queue inserts:** High-burst hand-raises + text questions queue behind the same room row lock used to increment `next_queue_seq`.
  3. **Node `http.Server.keepAliveTimeout` vs. client pool reuse:** Tuning `server.keepAliveTimeout` slightly above client idle timeouts eliminates the `4 / 676` loopback `EOF` connection-reuse resets under burst.
- **Conclusion (Honest Capacity Statement for README):**
  - **Verified clean pass at 50 and 100 concurrent WebSocket attendees** (all thresholds green, `0.00%` HTTP error rate, `100.00%` WS connect success, `0` unexpected drops, join p95 `40.17 ms`, queue p95 `87–114 ms`, LiveKit Cloud cut p95 `1.47 s`, Peak RSS `224.9 MB`) on local 4-core hardware + PostgreSQL 16 + LiveKit Cloud.
  - **At 200 concurrent attendees**, WebSocket connections stayed `100.00%` stable (`0` unexpected drops, `289.3 MB` RSS, `24` mutex-clean moderation cycles), while queue write p95 rose to `744–806 ms` (`1.6 GB` full-queue broadcast load) and `4 / 676` (`0.59%`) loopback `EOF` resets occurred — documented transparently until delta-broadcast optimization is implemented.

---

## 5. Post-MR-08 Broadcast Optimization Comparison (`100 VUs`, `2026-12-23`)

After implementing **MR-08** (50 ms per-room monotonic queue coalescing, host-only full `queue:updated`, compact `queue:position` emitted only when an attendee's `(voiceRank, myRequests)` digest changes, compact projector `totalVoiceQueued` updates, and host/projector-only `participant:joined`/`left`), the exact same `100 VU` benchmark (`k6 run -e BASE_URL=http://127.0.0.1:4000 -e TARGET_VUS=100 -e HOLD_SECONDS=60 tests/load/control_plane_200.js`) was repeated on the same machine (`Intel Core i5-4670`, Node `v24.19.0`, local PostgreSQL `16.16`, live LiveKit Cloud SFU):

| Metric (`100 VUs`, `HOLD_SECONDS=60`) | Baseline (`4ac3db2`, `2026-12-20`) | Post-MR-08 (`2026-12-23`) | Change |
| :--- | :---: | :---: | :---: |
| **Overall Threshold Verdict** | **PASS (all gates)** | **PASS (all gates)** | Green |
| **Network Transfer (`data_received`)** | `252 MB` | **`15 MB`** | **-94.0% (16.8× lower)** |
| **WS Broadcasts Received (`ws_broadcasts_received`)** | `37,760` | **`6,708`** | **-82.2% (5.6× fewer)** |
| **Compact `queue:position` Delivered (`ws_queue_position_received`)** | N/A | **`935`** | Targeted rank/self only |
| **Full `queue:updated` Leaked to Attendees (`ws_full_queue_leaked_to_attendees`)** | *(all attendees)* | **`0`** | **0 leaks** |
| **HTTP Error Rate (`http_req_failed`)** | `0.00%` (0 / 384) | **`0.00%` (0 / 385)** | 0 errors |
| **Unintended 5xx Errors (`http_5xx_errors`)** | `0` | **`0`** | 0 errors |
| **Join Latency p95 / p99 (`join_duration_ms`)** | `40.17 ms` / `86.62 ms` | **`35.42 ms` / `44.49 ms`** | -11.8% / -48.6% |
| **Voice Hand-Raise p95 / p99 (`queue_voice_duration_ms`)** | `87.43 ms` / `115.70 ms` | **`42.78 ms` / `69.00 ms`** | -51.1% / -40.4% |
| **Text Question p95 / p99 (`queue_text_duration_ms`)** | `113.81 ms` / `148.34 ms` | **`53.30 ms` / `74.68 ms`** | -53.2% / -49.7% |
| **Host Approve p95 (`approve_duration_ms`)** | `84.77 ms` | **`49.68 ms`** | -41.4% |
| **Host Mute/Cut p95 (`cut_duration_ms`)** | `1.47 s` | **`1.26 s`** | -14.3% |
| **WS Connect Success (`ws_connect_success`)** | `100.00%` (221 / 221) | **`100.00%` (221 / 221)** | `0` unexpected drops |
| **Host Approve→Mute Cycles (`host_moderation_cycles`)** | `30` (0 mutex errors) | **`30` (0 mutex errors)** | Zero missed updates |
| **Peak API Process RSS RAM / Server Logs** | `224.9 MB` / `0` errors | **`200.3 MB` / `0` errors** | -10.9% RSS |
