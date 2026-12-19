# UI & UX Specification — MicRelay

**Document Version:** 1.3 | **Date:** 2026-12-18  
**Design Philosophy:** Calm, high-contrast studio broadcast aesthetics (dark obsidian surface, crisp emerald `READY`, vivid coral/red `ON AIR` & `CUT`, zero clutter). Readable on a dim auditorium projector and effortless with one thumb on a budget Android phone.

---

## Global UX Rules (Every Screen)
1. **Explicit Connection State Pill:** Always display one clear state: `Connecting`, `Connected`, `Waiting`, `Approved`, `Speaking`, `Reconnecting`, `Disconnected`.
2. **Honest Permission Copy:** Clearly distinguish `"Host approved your turn"` from `"Allow browser microphone access"`.
3. **Zero Attendee Login Wall:** Joining requires ONLY Display Name + optional Row/Seat label.
4. **No Fake Marketing Badges:** Never show unverified latency or capacity promises in the UI.
5. **Unicode & Direction:** Names and questions may be Urdu/Arabic/CJK — render user text with `dir="auto"`, never as HTML.
6. **Reduced Motion & Contrast:** honor `prefers-reduced-motion` (pulse → static colored border); WCAG AA contrast; no information by color alone (`ON AIR` always has text).
7. **Session Recovery:** every screen restores itself after refresh from persisted tokens + `room:snapshot` (`docs/TDD.md` §2.7).

---

## Screen 1: Landing & Solo Self-Test (`/`)
* **Primary CTAs:**
  1. **Host a Room** (enter Room Title -> creates room & routes to `/host/:roomId`).
  2. **Join with Code** (6-character uppercase input -> routes to `/join/:code`).
  3. **15-Second Solo Self-Test** (opens a guided split checklist: open Host on laptop -> scan QR with your own phone -> approve yourself -> hold to talk -> hear your voice live).

---

## Screen 2: Host Moderation Console (`/host/:roomId`)
* **Top Bar:** Room title, 6-char short code + copy link, live attendee count, `Open Projector View` button, `Lock Room`, `End Room`.
* **Audio Control Strip (Always Visible):**
  * Prominent **"Start Audio Engine"** button (turns green `Audio Ready` once `AudioContext` is resumed).
  * **"Play Test Tone"** button (800 ms `-18 dBFS` chime for mixer setup).
  * Live horizontal **RMS / Peak VU Meter** with clipping indicator (`> -1 dBFS`).
  * Master Gain slider (`0%–150%`), **Host Panic Mute**, and collapsible **Experimental DSP Drawer** (Bypass toggle ON by default, HPF 120 Hz, Compressor, explicit note: *not a brick-wall hardware limiter*).
  * Collapsible **WebRTC Telemetry Pill** (ICE candidate type `host/srflx/relay`, jitter, packet loss).
* **Active Speaker Stage Card:**
  * When idle: `"Floor Open — Select a queued attendee to grant the mic"`.
  * When active: Red **`ON AIR`** pulse, speaker name + seat label, countdown timer (`00:42 / 01:00`), slot countdown driven by server `slotDeadlineAt`, and massive red **`CUT MIC (SPACEBAR)`** button. Sub-states: `Waiting for mic…` (approved, before armed, with grace countdown) → `Mic ready` → `ON AIR`.
  * When `REVOKING`: Amber banner `"Revoking mic permission..."` (Approve buttons disabled server-side & UI-side until reconciled).
* **Spacebar Cut (safety-critical):** one global capture-phase `keydown` handler: `e.code === 'Space'`, ignore `e.repeat`, ignore when focus is in `input`/`textarea`/`select`/`[contenteditable]`, call `preventDefault()` + `stopPropagation()` so a focused Approve button is never activated, then emit `moderation:cut` with a fresh `idempotencyKey` (cut is idempotent). Show a transient `Cut sent` toast; cut is also always available as the big button.
* **Host recovery & hygiene:** `Copy host recovery link`; checklist card: wired power, disable sleep, own window, disable tab discard. Offline attendees in the queue are greyed (`Offline`) and cannot be approved.
* **Unified Moderation Queue (Two Tabs or Split Columns):**
  * **Voice Queue (`VOICE`):** Ordered by server `sequence_no` (`#1`, `#2`, ...) with `Approve`, `Reject`, and `Kick` actions.
  * **Text Questions (`TEXT`):** Ordered list with `Spotlight on Projector`, `Mark Answered` (`complete`), and `Dismiss` (`reject`).

---

## Screen 3: Projector Stage Display (`/projector/:roomId`)
* Designed for 16:9 auditorium projectors viewed from 15–30 meters away (minimum 28px–72px typography).
* **Access:** opened from the host console as `/projector/:roomId#pt=<projectorToken>` (fragment, never query); "Copy projector link" for a second display.
* **Idle / Waiting State:** Large high-contrast white-padded **QR Code**, giant 6-character **Short Code** (`K7M4P9`), short URL, attendee count, and 3-step visual hint: `1. Scan QR -> 2. Raise Hand -> 3. Hold to Speak`.
* **Active Speaker State:** Full-width glowing **`ON AIR`** banner showing `[Display Name] • [Seat/Row]` + pulsing indicator (optional P1: level meter relayed from the host console as numbers only), while keeping a compact QR code in the corner so others can still join.
* **Text Spotlight Overlay:** Optional large-font quote card when the host spotlights a typed question.

---

## Screen 4: Mobile Attendee View (`/join/:code`)
* Mobile-first single-column layout (`100dvh`, safe-area padding, large thumb targets `>= 56px`).
* **Returning attendee:** if a valid stored token exists for this room, skip Step 1 and show the current state.
* **Step 1 — Join Card:** Room title, Display Name input (`1–40` chars), optional Seat/Row input (`Row 4`), primary **Join Room** button.
* **Step 2 — Waiting Room:**
  * Primary button: **Raise Hand to Speak** (switches to `"In Queue — Position #N"` + `Cancel Request`).
  * Secondary panel: **Ask a Text Question** (500-char textarea + Send).
  * Subtle reminder: `"Keep this tab open while waiting in the queue."`
* **Step 3a — Approved: Enable Mic (arm):** banner **"Host approved your turn"** + one large **`ENABLE MIC`** button and `30 s` countdown. Tap = gesture → browser mic prompt → connect → publish a *muted* track. Show the mic-denied recovery modal on `NotAllowedError`.
* **Step 3b — Armed: Hold-to-Talk (PTT):**
  * High-contrast emerald/amber transition (+ subtle vibration if `navigator.vibrate` supported): **"You Have the Mic!"**
  * Visual coaching cue: *"Hold phone ~3 inches from your mouth. Keep away from speakers."*
  * Centerpiece circular **`HOLD TO SPEAK`** button (`160x160px`, `touch-action: none`, `user-select: none`) turning bright red **`ON AIR — SPEAKING`** with live ring meter while pressed, plus remaining slot countdown, and a secondary **`Finish`** button (calls `/speaker/finish`). The OS mic indicator stays on while armed; copy says *"Mic ready — hold to talk"*.
  * Clear mic-permission error modal with Chrome/Safari step-by-step recovery if `NotAllowedError` occurs.
