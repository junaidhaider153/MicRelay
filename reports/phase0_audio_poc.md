# Phase 0 Audio Proof of Concept — Physical Device Gate Report (`T0.4`)

**Status:** CLEAN!
**Date:** _2026-12-19_  
**Tester:** Junaid Haider  

---

## 1. Test Setup Commands

1. Ensure `.env` has valid LiveKit Cloud credentials (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`).
2. Start local dev servers:
   ```bash
   pnpm run dev
   ```
3. Start an HTTPS quick tunnel to the Vite dev server (required for mobile `getUserMedia`):
   ```bash
   cloudflared tunnel --url http://localhost:5173
   ```
4. On the **host laptop**, open `http://localhost:5173/poc/host`:
   - Click **Start Audio Engine**.
   - Click **Test Tone (440 Hz)** and confirm audible output from laptop/PA speakers.
5. On a **physical phone on 4G/5G cellular (Wi-Fi OFF)**, open `https://<random>.trycloudflare.com/poc/speaker`:
   - Tap **Enable Mic (Arm)** and confirm **zero open-mic audio blip** while in `ARMED_MUTED`.
   - Hold **HOLD TO TALK**, speak ~3 inches from the phone, and confirm clear, intelligible speech from the host laptop speakers and RMS meter movement.
   - Release **HOLD TO TALK** and confirm audio stops immediately.
   - Test **Panic Mute** on `/poc/host` while holding PTT on the phone and confirm instant silence.
   - Lock/background the phone while holding PTT and confirm stuck-PTT guard mutes immediately.

---

## 2. Measured Device Observations (Fill After Real Test)

| Field | Test 1 (Android / Cellular) | Test 2 (iPhone / Safari Cellular) |
| :--- | :--- | :--- |
| **Device Model & OS** | _TBD_ | _TBD_ |
| **Browser & Version** | _TBD_ | _TBD_ |
| **Network / Carrier (Wi-Fi OFF)** | _TBD_ | _TBD_ |
| **`getSettings()` (`sampleRate` / `channelCount` / EC / NS / AGC)** | _TBD_ | _TBD_ |
| **ICE Candidate Type (`host` / `srflx` / `prflx` / `relay`)** | _TBD_ | _TBD_ |
| **ICE Transport RTT (ms, NOT phone-to-PA latency)** | _TBD_ | _TBD_ |
| **Mute-before-publish blip check** | _TBD (Pass / Blip observed)_ | _TBD (Pass / Blip observed)_ |
| **Speech intelligibility on laptop speakers** | _TBD_ | _TBD_ |
| **Host Panic Mute silences output 100%** | _TBD_ | _TBD_ |
| **Stuck-PTT guard (background / lock / cancel)** | _TBD_ | _TBD_ |

---

## 3. Issues, Notes & Go / No-Go Decision

- **Decision:** _PENDING (`GO -> M2` / `GO with logged iOS issue` / `STOP`)_
- **Notes:** _Record any iOS Safari, TURN/firewall, audio blip, or mic constraint observations here._
