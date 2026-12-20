# Venue Pilot Acoustic Latency & Feedback-Margin Report — MicRelay (Ticket T3.3)

**Status:** Unpopulated template — populate **ONLY** with real measured observations from a physical PA / auditorium pilot (`AGENTS.md` §1.6, `docs/TESTING_STRATEGY.md` §4). Never pre-fill, estimate, or extrapolate unmeasured acoustic numbers.

> **Important Measurement Rule:** Do **NOT** infer end-to-end phone-to-PA latency from `RTCIceCandidatePairStats.currentRoundTripTime`. ICE RTT measures network transport round-trip only — it excludes microphone capture buffering, Opus encoding/decoding, WebRTC jitter buffering, OS audio output, USB audio interface conversion, and PA acoustics. Measure end-to-end latency **acoustically** with an independent recorder per Section 2 below.

---

## 1. Venue, Audio Chain & Device Metadata

| Field | Value |
| :--- | :--- |
| **Date (UTC)** | _TBD_ |
| **Commit / Tag** | _TBD_ |
| **Deployed App URL** | _TBD_ |
| **Venue Name & Room Type** | _TBD_ (e.g. lecture hall / seminar room, approximate capacity & acoustics) |
| **PA System & Speakers** | _TBD_ (model, main speaker placement relative to audience seating) |
| **Mixer & USB Audio Interface** | _TBD_ (mixer model, USB interface model, dedicated channel used) |
| **Host Laptop (OS / Browser / Network)** | _TBD_ (prefer wired Ethernet + AC power) |
| **LiveKit Region / Plan** | _TBD_ |
| **Test Smartphone (Model / OS / Browser)** | _TBD_ |
| **Attendee Network Path** | _TBD_ (e.g. 4G/5G Cellular or Campus Wi-Fi) |
| **Observed ICE Candidate Type & Transport RTT (reference only, NOT acoustic latency)** | _TBD_ (`host` / `srflx` / `relay`, protocol, ICE RTT ms) |
| **AV Technician / Tester** | _TBD_ |

---

## 2. 10-Impulse Acoustic Latency Measurement Protocol (`docs/TESTING_STRATEGY.md` §4)

### Setup Procedure
1. Route the host laptop through the USB audio interface into a dedicated PA mixer channel with a physical hardware mute switch within immediate reach.
2. Open the Host Console, click **Start Audio Engine**, verify **Play Test Tone (440 Hz)** through the PA at realistic speech level, and open the **Telemetry** drawer.
3. Place an **independent audio recorder** (e.g. handheld recorder or second phone recording local uncompressed WAV) equidistant between the approved attendee smartphone and the nearest venue PA loudspeaker so both the direct acoustic impulse and the PA-amplified impulse appear clearly on the same waveform.
4. On the approved attendee phone (joined with `?diag=1`), tap **ENABLE MIC**, then press and hold **HOLD TO TALK**.
5. Produce **10 repeatable sharp acoustic impulses** (sharp hand clap or crisp click-track pulse) ~3 inches from the phone microphone while PTT is held, spacing each impulse by ~2 seconds.
6. Measure the exact waveform time delta (`t_PA - t_direct`, in milliseconds) for all 10 impulses in an audio editor (e.g. Audacity).
7. Repeat across **Front**, **Middle**, and **Rear** seating positions for both **`DSP: Bypass` (default, ADR-010)** and **`DSP: HPF 120 Hz + Compressor`**.

### Raw 10-Impulse Deltas (ms)

| Position & DSP Preset | #1 | #2 | #3 | #4 | #5 | #6 | #7 | #8 | #9 | #10 |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| **Front — `DSP: Bypass` (default)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Front — `DSP: HPF 120 Hz + Compressor`** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Middle — `DSP: Bypass` (default)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Middle — `DSP: HPF 120 Hz + Compressor`** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Rear — `DSP: Bypass` (default)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Rear — `DSP: HPF 120 Hz + Compressor`** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |

### Acoustic Latency Summary vs. Provisional Targets (`configs/audio_dsp.yaml`)

> Provisional reference targets from `configs/audio_dsp.yaml`: typical `<= 300 ms`, p95 `<= 500 ms`, stretch p95 `<= 200 ms`.

| Position & DSP Preset | Median (ms) | p95 (ms) | Max (ms) | ICE Transport RTT (ms, ref only) | Verdict |
| :--- | :-: | :-: | :-: | :-: | :-: |
| **Front — `DSP: Bypass` (default)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Front — `DSP: HPF 120 Hz + Compressor`** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Middle — `DSP: Bypass` (default)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Middle — `DSP: HPF 120 Hz + Compressor`** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Rear — `DSP: Bypass` (default)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Rear — `DSP: HPF 120 Hz + Compressor`** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |

---

## 3. Feedback Margin & Gain-Before-Feedback Protocol

Verify feedback behavior at realistic audience speech SPL with close-miking (~3 inches from mouth), conservative mixer channel gain, and an independent AV technician on the physical mixer mute switch. Note: host Web Audio DSP (`HPF 120 Hz` + experimental `DynamicsCompressorNode`) is **never** a brick-wall limiter or feedback-immunity guarantee (ADR-010).

| Seating Position | DSP Preset | Speech Intelligibility | Close-Miking (~3 in) Followed? | Ringing / Feedback Onset & Frequency Notes | Hardware Mixer Mute Verified? | Margin Verdict |
| :--- | :--- | :-: | :-: | :--- | :-: | :-: |
| **Front (near PA)** | `Bypass` | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Front (near PA)** | `HPF 120 Hz + Comp` | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Middle** | `Bypass` | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Middle** | `HPF 120 Hz + Comp` | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Rear** | `Bypass` | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| **Rear** | `HPF 120 Hz + Comp` | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |

---

## 4. Emergency Controls & Operational Observations

| Check | Expected Behavior | Observed Result |
| :--- | :--- | :--- |
| **Host Spacebar Mute Mic under live PA** | Immediate PA silence; phone returns to Waiting Room cleanly | _TBD_ |
| **Host Panic Mute kill-switch** | Silences host output immediately without disconnecting SFU | _TBD_ |
| **Stuck-PTT guard (lock screen / switch tab while holding)** | Local track mutes immediately; zero hot-mic bleed into PA | _TBD_ |
| **Quick Re-Approve same phone within 60 s (ADR-023)** | Re-arms and transmits cleanly with fresh per-session identity | _TBD_ |
| **Projector QR readability from Rear seating** | Scannable from back row; `ON AIR` banner and level bar clearly visible | _TBD_ |
| **Physical mixer hardware mute override** | AV tech can silence channel instantaneously independent of software | _TBD_ |

---

## 5. Pilot Findings & Go / No-Go Sign-Off

- **Overall Pilot Decision:** _PENDING (`GO FOR LIVE EVENT` / `GO WITH OPERATIONAL CONSTRAINTS` / `NO-GO`)_
- **Recommended Default DSP Preset for This Venue:** _TBD_ (`Bypass` remains default unless measured improvement is recorded above)
- **Measured Summary Eligible for `README.md`:** _TBD (copy ONLY measured median/p95/max values from Sections 2–3 above)_
- **Action Items / Venue Notes:** _TBD_
