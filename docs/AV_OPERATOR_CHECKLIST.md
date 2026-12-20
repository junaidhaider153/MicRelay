# AV Operator & Event Moderator Checklist — MicRelay

**Document Version:** 1.0 | **Ticket:** T3.4 | **Audience:** Venue AV Technician & Event Host  
Print or keep this one-page runbook beside the host laptop and audio mixer before every live event.

---

## 1. T-30 Minutes — Hardware, Network & Laptop Hygiene

- [ ] **Wake & verify backend health:** Open `https://<your-app-domain>/api/v1/health` and confirm HTTP `200` with live DB readiness (also wakes any sleeping cloud service).
- [ ] **Check LiveKit Cloud quota:** Confirm remaining participant-minutes and concurrent participant allowance in the LiveKit Cloud dashboard before large events (see `docs/DEPLOYMENT.md` §4).
- [ ] **Wired Ethernet for host laptop:** Connect the host laptop via Ethernet (avoid congested auditorium Wi-Fi for the audio receiver whenever possible).
- [ ] **AC power & sleep disabled:** Plug the host laptop into wall power and disable display sleep / system sleep in OS power settings for the duration of the event.
- [ ] **Dedicated browser window:** Run the Host Console (`/host/:roomId`) in its own foreground Chromium/Chrome/Edge window — do not bury it in a background tab.
- [ ] **Exclude from Browser Memory Saver / Tab Discarding:** Add your MicRelay domain to Chrome/Edge *Always keep these sites active* so the browser never suspends audio or WebSockets.
- [ ] **Verify Host Wake Lock:** Confirm the Host Console's **Keep-Awake Checklist** and Screen Wake Lock badge show active (or fall back to OS sleep lock if unsupported by browser).
- [ ] **Never deploy during an event:** Remind the engineering team not to restart or redeploy the server while a room is live (boot recovery terminates active speaking sessions with `SERVER_RECOVERY`).

---

## 2. T-20 Minutes — PA Audio Chain & Gain Staging

- [ ] **Dedicated mixer channel + hardware mute:** Connect the host laptop's USB audio interface (or line-out) to a dedicated mixer channel with a **physical hardware Mute switch** within immediate reach. *Software mute is never the sole safety barrier.*
- [ ] **Select audio output device:** In the Host Console **Audio & Experimental DSP** drawer, choose the USB interface via the Output Device Picker (available on Chromium in HTTPS contexts; on Safari/Firefox set the USB interface as the OS default output).
- [ ] **Start Audio Engine & Test Tone:** Click **Start Audio Engine** (explicit browser gesture), confirm the VU meter initializes, then click **Play Test Tone (440 Hz)** to verify clean signal arrival on the mixer channel.
- [ ] **Conservative gain staging:** Set the mixer channel gain conservatively for close-miked speech (~3 inches from the phone). Keep the laptop OS output and Host Console Master Gain at `100%` (`1.0`), adjusting final auditorium loudness on the mixer fader.
- [ ] **Keep `DSP: Bypass` ON by default (ADR-010):** Only enable the experimental **120 Hz High-Pass Filter** or **Dynamics Compressor** if validated during soundcheck in the room. Browser Web Audio DSP is **not** a brick-wall hardware limiter and does **not** guarantee feedback immunity.
- [ ] **Check Telemetry Drawer:** Open **Telemetry** and verify Host LiveKit status is `connected` (note: ICE RTT is network transport RTT only, not end-to-end phone-to-PA latency).

---

## 3. T-15 Minutes — Projector & Two-Phone Dry Run

- [ ] **Open Stage Projector View:** Click **Open Projector View** (opens `/projector/:roomId#pt=...` with the read-only token in the URL fragment) on the stage display and toggle **Fullscreen**.
- [ ] **Verify back-row QR scan:** Walk to the rear of the auditorium and confirm a phone camera scans the projector QR code cleanly and the 6-character join code is legible.
- [ ] **Dry-run with two physical phones (Android Chrome + iOS Safari):**
  1. Join the room (confirm zero mic prompt on join) and raise hand.
  2. Click **Approve** on Host Console; tap **ENABLE MIC** on phone (verify browser mic consent prompt).
  3. Hold **HOLD TO TALK** ~3 inches from mouth and speak into the live PA — verify intelligible audio, projector `ON AIR` banner, and acceptable feedback margin.
  4. Press **Spacebar** on the host laptop while the tester speaks — verify immediate silence and phone return to Waiting Room.
  5. Immediately raise hand again on the **same phone** and re-approve within 60 seconds — confirm clean reconnect (ADR-023).
- [ ] **Bookmark/copy host recovery link:** Keep the Host Console tab open; if refreshed accidentally, the host token persists in session storage for the room.

---

## 4. During Event — Live Moderation & Emergency Procedures

- **Approve next speaker:** Click **Approve** on a queued voice request (disabled automatically while another speaker is active or revoking). Remind attendees via the projector/MC to hold their phone ~3 inches from their mouth and keep away from PA speakers.
- **Emergency Mute (Primary):** Press **`Spacebar`** anywhere outside a text input (or click **MUTE MIC (SPACEBAR)**) to immediately revoke the active speaker's publish permission and clear the floor.
- **Audio Kill-Switch (Local):** Click **Panic Mute** to silence host output immediately without closing the room, OR hit the **physical mixer channel mute**.
- **If the room enters `REVOKING` (Fail-Closed Safety State):**
  1. **Immediately press the physical mixer channel mute** so no residual audio reaches the PA.
  2. Wait 2–3 seconds and click **RETRY MUTE MIC (SPACEBAR)** on the Host Console.
  3. Do not approve a new speaker — MicRelay intentionally blocks new approvals while `REVOKING` until SFU revocation is confirmed.
- **If host audio disconnects mid-event:** Click **Audio Disconnected — Reconnect** in the Audio Control Strip (fetches a fresh receive-only LiveKit token without refreshing the page or ending the room).
- **Queue control:** Use **Lock Room** to pause new joins without disconnecting existing attendees, and **Spotlight** to display an approved text question on the stage projector.

---

## 5. Post-Event Teardown

- [ ] **Mute mixer channel first:** Engage the physical hardware mute on the PA mixer channel before closing audio apps.
- [ ] **End the room cleanly:** Click **End Room** and confirm in the modal. This immediately revokes any active speaker, disconnects all attendee sockets and the projector, and prevents post-event reconnection.
- [ ] **Close tabs & restore laptop power settings:** Close the Host Console and Projector tabs, unplug the USB interface safely, and re-enable normal OS sleep settings on the laptop.
- [ ] **Log any field issues:** Record any device, Wi-Fi/firewall, or acoustic observations in `reports/network_matrix.md` or `reports/venue_pilot_report.md`.
