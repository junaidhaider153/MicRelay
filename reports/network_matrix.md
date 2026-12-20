# Cross-Device & Network Verification Matrix (T2.7 / T3.2)

**Status:** Unpopulated template — fill in **ONLY** with real measured observations from physical devices (`AGENTS.md` §1.6, `docs/TESTING_STRATEGY.md` §3). Never pre-fill or fabricate measurements.

---

## 1. Environment

| Field | Value |
| :--- | :--- |
| **Deployed App URL** | _TBD_ |
| **Commit / Tag** | _TBD_ |
| **Date (UTC)** | _TBD_ |
| **Host Laptop / OS / Browser / Network** | _TBD_ (prefer wired Ethernet for host) |
| **LiveKit Region / Plan** | _TBD_ |

---

## 2. Field Test Procedure (Run for Every Row Below)

1. **Host Setup:** Open the deployed app on the host laptop, create a room, click **Start Audio Engine**, verify **Play Test Tone**, and open the **Telemetry** drawer so ICE candidate type / ICE RTT / jitter / packet loss are visible.
2. **Attendee Join & Timing:** Open the room join URL on the physical phone (append `?diag=1` to display the phone's ICE candidate pill; append `?forceRelay=1` for **Row 5** TURN/TLS relay-only testing). Start a stopwatch from page load to `"Raise Hand to Speak"` visible (target `< 10s`). Verify `#t=` is stripped from the URL bar and zero mic prompt appears on join.
3. **Approve → Arm-then-Talk:** Raise hand → click **Approve** on laptop → tap **ENABLE MIC** on phone (verify explicit browser mic consent prompt; on at least one device test denying once to verify the Chrome/Safari recovery modal works).
4. **PTT & Stuck-Mic Safety:** Press and hold **HOLD TO TALK** for 5+ seconds while speaking ~3 inches from the phone (confirm clean intelligible audio on host speakers and zero context menu / text selection). Release and confirm immediate silence. Also verify switching tabs or locking the phone screen while holding immediately mutes.
5. **Emergency Mute & Quick Re-Approve (ADR-023):** While speaking, press **Spacebar** on the host laptop → confirm immediate silence and phone returns to Waiting Room. Immediately raise hand again on the **same phone** and re-approve within 60 seconds → confirm reconnect succeeds cleanly.
6. **Record Real Observations:** Copy exact ICE candidate type (`host`/`srflx`/`prflx`/`relay`), protocol (`UDP`/`TCP`), ICE RTT (explicitly transport RTT, not acoustic latency), and pass/fail notes into the matrix below.

---

## 3. Required Device & Network Matrix (Rows 1–5)

| # | Device & Browser | Network Path | Join Time (<10s?) | Phone ICE Candidate (`host`/`srflx`/`relay`) | Host ICE / Jitter / Loss | Audio Quality, PTT & Re-Approve (<60s) | Pass / Notes |
| :-: | :--- | :--- | :---: | :---: | :---: | :--- | :---: |
| **1** | Android Chrome (model + version: _TBD_) | Campus Wi-Fi → SFU → Host Ethernet | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **2** | Android Chrome (model + version: _TBD_) | 4G/5G Mobile Data → SFU → Host Ethernet | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **3** | iPhone Safari (model + iOS version: _TBD_) | 4G/5G Mobile Data → SFU → Host Ethernet | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **4** | iPhone Safari (model + iOS version: _TBD_) | Campus Wi-Fi → SFU → Host Ethernet | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **5** | Mobile Client (model + browser: _TBD_) | UDP-blocked firewall OR `?forceRelay=1` (TURN/TLS `relay` only) | _TBD_ | _TBD_ (must be `relay`) | _TBD_ | _TBD_ | _TBD_ |

---

## 4. Issues Found & Mitigations

- **Android Chrome notes:** _TBD_
- **iOS Safari notes:** _TBD_
- **Campus Wi-Fi / Firewall / TURN-TLS notes:** _TBD_
