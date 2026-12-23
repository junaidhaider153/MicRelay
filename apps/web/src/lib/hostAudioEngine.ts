/**
 * Host Audio Engine (ADR-010, configs/audio_dsp.yaml, TDD §2.4, Ticket T2.2).
 *
 * Dual-path output architecture for rock-solid Windows Chrome / WASAPI & mobile reliability:
 *
 * 1. Direct HTML `<audio>` Output (default DSP Bypass mode, OR automatic fallback whenever
 *    AudioContext fails / errors / is not running):
 *      LiveKit RemoteAudioTrack.attach(<audio>) -> OS media renderer (same path as YouTube)
 *      - Honours Panic Mute (`audioEl.muted`), Master Gain (`audioEl.volume` 0..1),
 *        Spacebar Cut (`detachRemoteTrack`), and Chromium `audioEl.setSinkId`.
 *      - `analyserNode` stays disconnected from `AudioContext.destination` (zero double-audio)
 *        while `sourceNode -> inputNode -> masterGainNode -> analyserNode` still drives live VU
 *        metering whenever AudioContext is available.
 *
 * 2. Experimental Web Audio DSP Output (only when host explicitly enables DSP AND
 *    AudioContext is healthy and running):
 *      Remote MediaStreamTrack -> MediaStreamAudioSourceNode
 *        -> inputNode (unity GainNode)
 *        -> [optional 120 Hz High-Pass BiquadFilterNode]
 *        -> [optional experimental DynamicsCompressorNode — NOT a brick-wall hardware limiter]
 *        -> masterGainNode (0.0..1.5 + instant Panic Mute)
 *        -> analyserNode
 *        -> AudioContext.destination
 *      - Hidden `<audio>` element is muted BEFORE `play()` to prevent double-audio while
 *        pumping WebRTC frames in Chromium. If AudioContext subsequently emits an error or
 *        stops running, output automatically fails over to the unmuted `<audio>` element.
 *
 * Calibrated 440 Hz (-18 dBFS, 800 ms) Test Tone plays via an in-memory PCM WAV Blob
 * (`<audio>`) in Bypass/fallback mode (immune to WebAudio renderer errors) and via
 * Web Audio OscillatorNode when DSP is active and healthy.
 */

export const MASTER_GAIN_MIN = 0.0;
export const MASTER_GAIN_MAX = 1.5;
export const MASTER_GAIN_DEFAULT = 1.0;

export const HPF_FREQ_MIN_HZ = 80;
export const HPF_FREQ_MAX_HZ = 150;
export const HPF_FREQ_DEFAULT_HZ = 120;
export const HPF_Q_DEFAULT = 0.707;

const TEST_TONE_FREQ_HZ = 440;
const TEST_TONE_DURATION_SEC = 0.8;
const TEST_TONE_AMPLITUDE = 0.1259; // -18 dBFS ~= 10^(-18 / 20)
const TEST_TONE_SAMPLE_RATE = 22_050;

export interface HostDspConfig {
  /** false = DSP Bypass ON (default per ADR-010 & configs/audio_dsp.yaml). */
  dspEnabled: boolean;
  /** High-pass filter enabled when dspEnabled is true (120 Hz default). */
  hpfEnabled: boolean;
  /** High-pass cutoff frequency in Hz (clamped 80..150 Hz). */
  hpfFrequencyHz: number;
  /** Experimental dynamics compressor enabled when dspEnabled is true (NOT a brick-wall limiter). */
  compressorEnabled: boolean;
}

export const HOST_DSP_DEFAULTS: Readonly<HostDspConfig> = {
  dspEnabled: false,
  hpfEnabled: true,
  hpfFrequencyHz: HPF_FREQ_DEFAULT_HZ,
  compressorEnabled: true,
};

export interface AudioMeterReading {
  rms: number; // 0..1 normalized
  peakDbfs: number; // -60..0 dBFS
}

export interface AudioOutputDevice {
  deviceId: string;
  label: string;
}

export type OutputDeviceErrorCode = "UNSUPPORTED" | "NOT_FOUND" | "NOT_ALLOWED" | "UNKNOWN";

export type OutputDeviceResult =
  | { ok: true; deviceId: string }
  | { ok: false; code: OutputDeviceErrorCode; message: string };

/**
 * Optional LiveKit track attachment adapter so `HostAudioEngine` can bind via
 * `track.attach(audioEl)` / `track.detach(audioEl)` while keeping `livekit-client`
 * imports strictly isolated inside `livekitClient.ts`.
 */
export interface RemoteTrackAttachment {
  attach: (el: HTMLAudioElement) => void;
  detach: (el: HTMLAudioElement) => void;
}

interface AudioContextWithSinkId extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

type HTMLAudioElementWithSinkId = HTMLAudioElement & {
  playsInline?: boolean;
};

interface ActiveTestToneEntry {
  el: HTMLAudioElementWithSinkId;
  url: string | null;
  cleanup: () => void;
}

export interface HostAudioEngineDeps {
  createAudioContext?: () => AudioContext;
  createMediaStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  createAudioElement?: () => HTMLAudioElement;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  enumerateDevices?: () => Promise<MediaDeviceInfo[]>;
  supportsSetSinkId?: () => boolean;
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
}

function clampGain(value: number): number {
  if (!Number.isFinite(value)) return MASTER_GAIN_DEFAULT;
  return Math.min(MASTER_GAIN_MAX, Math.max(MASTER_GAIN_MIN, value));
}

function clampElementVolume(value: number): number {
  if (!Number.isFinite(value)) return 1.0;
  return Math.min(1.0, Math.max(0.0, value));
}

function clampHpfFrequency(value: number): number {
  if (!Number.isFinite(value)) return HPF_FREQ_DEFAULT_HZ;
  return Math.min(HPF_FREQ_MAX_HZ, Math.max(HPF_FREQ_MIN_HZ, value));
}

function safeDisconnect(node: AudioNode | null): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Ignore already-disconnected node errors.
  }
}

/**
 * Generates an in-memory 440 Hz, -18 dBFS, 800 ms mono 16-bit PCM WAV Blob with
 * short 10 ms fade-in/fade-out ramps so HTML `<audio>` test tones never click and
 * play reliably through the OS media renderer even if AudioContext fails.
 */
export function createTestToneWavBlob(): Blob {
  const sampleCount = Math.floor(TEST_TONE_SAMPLE_RATE * TEST_TONE_DURATION_SEC);
  const fadeSamples = Math.min(Math.floor(TEST_TONE_SAMPLE_RATE * 0.01), Math.floor(sampleCount / 4));
  const dataBytes = sampleCount * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TEST_TONE_SAMPLE_RATE, true);
  view.setUint32(28, TEST_TONE_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < sampleCount; i += 1) {
    let envelope = 1.0;
    if (i < fadeSamples) {
      envelope = i / fadeSamples;
    } else if (i >= sampleCount - fadeSamples) {
      envelope = (sampleCount - 1 - i) / fadeSamples;
    }
    const sample =
      Math.sin((2 * Math.PI * TEST_TONE_FREQ_HZ * i) / TEST_TONE_SAMPLE_RATE) *
      TEST_TONE_AMPLITUDE *
      envelope;
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    view.setInt16(44 + i * 2, pcm, true);
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export class HostAudioEngine {
  private readonly deps: HostAudioEngineDeps;
  private initialized = false;
  private ctx: AudioContext | null = null;
  private audioContextErrored = false;
  private analyserConnectedToDestination = false;
  private inputNode: GainNode | null = null;
  private hpfNode: BiquadFilterNode | null = null;
  private compressorNode: DynamicsCompressorNode | null = null;
  private masterGainNode: GainNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private sinkAudioEl: HTMLAudioElementWithSinkId | null = null;
  private activeAttachment: RemoteTrackAttachment | null = null;
  private activeTestTones = new Set<ActiveTestToneEntry>();
  private meterRafId: number | null = null;
  private meterBuffer: Float32Array<ArrayBuffer> | null = null;
  private onMeterCallback: ((reading: AudioMeterReading) => void) | null = null;

  private masterGain = MASTER_GAIN_DEFAULT;
  private muted = false;
  private talkbackActive = false;
  private dspConfig: HostDspConfig = { ...HOST_DSP_DEFAULTS };
  private outputDeviceId = "";
  private activeTrackId: string | null = null;
  private activeTrack: MediaStreamTrack | null = null;

  private readonly handleCtxError = () => {
    this.audioContextErrored = true;
    this.syncOutputRouting();
  };

  private readonly handleCtxStateChange = () => {
    this.syncOutputRouting();
  };

  constructor(deps: HostAudioEngineDeps = {}) {
    this.deps = deps;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get isAudioContextHealthy(): boolean {
    return this.ctx !== null && !this.audioContextErrored && this.ctx.state === "running";
  }

  get isDirectElementOutputActive(): boolean {
    return this.shouldUseDirectElementOutput();
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get currentGain(): number {
    return this.masterGain;
  }

  get currentDspConfig(): HostDspConfig {
    return { ...this.dspConfig };
  }

  get currentOutputDeviceId(): string {
    return this.outputDeviceId;
  }

  /**
   * Feature-detects output device selection (`AudioContext.setSinkId` or
   * `HTMLAudioElement.setSinkId`) safely both before and after `init()`.
   * Supported in Chromium desktop/Android in secure contexts; unsupported in Safari & Firefox.
   */
  isOutputSelectionSupported(): boolean {
    if (this.deps.supportsSetSinkId) {
      return this.deps.supportsSetSinkId();
    }
    if (typeof window !== "undefined" && window.isSecureContext === false) {
      return false;
    }
    if (this.ctx && typeof (this.ctx as AudioContextWithSinkId).setSinkId === "function") {
      return true;
    }
    if (this.sinkAudioEl && typeof this.sinkAudioEl.setSinkId === "function") {
      return true;
    }
    if (typeof AudioContext !== "undefined") {
      const proto = AudioContext.prototype as unknown as { setSinkId?: unknown };
      if (typeof proto.setSinkId === "function") {
        return true;
      }
    }
    if (typeof HTMLMediaElement !== "undefined") {
      const mediaProto = HTMLMediaElement.prototype as unknown as { setSinkId?: unknown };
      if (typeof mediaProto.setSinkId === "function") {
        return true;
      }
    }
    return false;
  }

  /**
   * Enumerates available `audiooutput` devices without ever calling `getUserMedia()`.
   */
  async listAudioOutputDevices(): Promise<AudioOutputDevice[]> {
    const enumerate =
      this.deps.enumerateDevices ??
      (typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
        ? () => navigator.mediaDevices.enumerateDevices()
        : null);

    if (!enumerate) {
      return [];
    }

    try {
      const devices = await enumerate();
      const outputs: AudioOutputDevice[] = [];
      const seen = new Set<string>();
      let unnamedIndex = 1;

      for (const device of devices) {
        if (device.kind !== "audiooutput") continue;
        const id = device.deviceId === "default" ? "" : device.deviceId;
        if (seen.has(id)) continue;
        seen.add(id);

        let label = device.label.trim();
        if (!label) {
          label = id === "" ? "Default System Output" : `Output Device #${unnamedIndex++}`;
        }
        outputs.push({ deviceId: id, label });
      }

      if (!seen.has("")) {
        outputs.unshift({ deviceId: "", label: "Default System Output" });
      }

      return outputs;
    } catch {
      return [];
    }
  }

  /**
   * Routes output to the requested `deviceId` (or `""` for OS default) across both
   * `AudioContext.setSinkId` and the active `<audio>` sink element.
   * Safe to call before `init()` (stored and applied when `init()` or `attachRemoteTrack()` runs).
   * On `NotFoundError` / `NotAllowedError`, automatically falls back to `""` without breaking playback.
   */
  async setOutputDevice(deviceId: string): Promise<OutputDeviceResult> {
    const normalizedId = deviceId === "default" ? "" : deviceId;

    if (!this.isOutputSelectionSupported()) {
      return {
        ok: false,
        code: "UNSUPPORTED",
        message: "Output device switching is not supported in this browser.",
      };
    }

    if (!this.initialized && !this.ctx && !this.sinkAudioEl) {
      this.outputDeviceId = normalizedId;
      return { ok: true, deviceId: normalizedId };
    }

    const ctxWithSink =
      this.ctx && !this.audioContextErrored
        ? (this.ctx as AudioContextWithSinkId)
        : null;
    const elWithSink = this.sinkAudioEl;

    const canSetCtx = Boolean(ctxWithSink && typeof ctxWithSink.setSinkId === "function");
    const canSetEl = Boolean(elWithSink && typeof elWithSink.setSinkId === "function");

    if (!canSetCtx && !canSetEl) {
      this.outputDeviceId = normalizedId;
      return { ok: true, deviceId: normalizedId };
    }

    try {
      if (canSetCtx && ctxWithSink?.setSinkId) {
        await ctxWithSink.setSinkId(normalizedId);
      }
      if (canSetEl && elWithSink?.setSinkId) {
        await elWithSink.setSinkId(normalizedId);
      }
      this.outputDeviceId = normalizedId;
      return { ok: true, deviceId: normalizedId };
    } catch (err) {
      const errName = err instanceof Error ? err.name : "";
      this.outputDeviceId = "";
      if (normalizedId !== "") {
        if (canSetCtx && ctxWithSink?.setSinkId) {
          try {
            await ctxWithSink.setSinkId("");
          } catch {
            // Best-effort fallback to default system output.
          }
        }
        if (canSetEl && elWithSink?.setSinkId) {
          try {
            await elWithSink.setSinkId("");
          } catch {
            // Best-effort fallback to default system output.
          }
        }
      }

      if (errName === "NotFoundError") {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Selected audio output device was not found — reverted to Default System Output.",
        };
      }
      if (errName === "NotAllowedError" || errName === "SecurityError") {
        return {
          ok: false,
          code: "NOT_ALLOWED",
          message: "Browser blocked switching audio output — using Default System Output.",
        };
      }
      return {
        ok: false,
        code: "UNKNOWN",
        message: "Unable to switch audio output — reverted to Default System Output.",
      };
    }
  }

  /**
   * Must be called inside an explicit user gesture (e.g., "Start Audio Engine" click)
   * to satisfy iOS Safari / Chromium autoplay policies.
   *
   * Uses OS-native `new AudioContext()` (no forced `sampleRate` or `latencyHint`) so
   * Windows Chrome WASAPI drivers do not fail with device/renderer errors. If AudioContext
   * still fails to initialize or resume, degrades cleanly to direct HTML `<audio>` playback
   * rather than blocking host startup.
   */
  async init(onMeter?: (reading: AudioMeterReading) => void): Promise<void> {
    if (onMeter) {
      this.onMeterCallback = onMeter;
    }

    this.initialized = true;

    if (!this.ctx && !this.audioContextErrored) {
      try {
        const createCtx = this.deps.createAudioContext ?? (() => new AudioContext());
        const ctx = createCtx();

        if (typeof ctx.addEventListener === "function") {
          ctx.addEventListener("error", this.handleCtxError);
          ctx.addEventListener("statechange", this.handleCtxStateChange);
        }

        const inputNode = ctx.createGain();
        inputNode.gain.value = 1.0;

        const hpfNode = ctx.createBiquadFilter();
        hpfNode.type = "highpass";
        hpfNode.frequency.value = this.dspConfig.hpfFrequencyHz;
        hpfNode.Q.value = HPF_Q_DEFAULT;

        // Experimental dynamics smoothing (configs/audio_dsp.yaml — NOT a brick-wall limiter).
        const compressorNode = ctx.createDynamicsCompressor();
        compressorNode.threshold.value = -18;
        compressorNode.knee.value = 12;
        compressorNode.ratio.value = 12;
        compressorNode.attack.value = 0.003;
        compressorNode.release.value = 0.15;

        const gainNode = ctx.createGain();
        gainNode.gain.value = this.muted ? 0 : this.masterGain;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.6;

        // Permanent post-DSP meter tap; destination connection is managed by syncOutputRouting()
        // so Bypass/fallback mode uses unmuted `<audio>` with zero double-audio.
        gainNode.connect(analyser);

        this.ctx = ctx;
        this.inputNode = inputNode;
        this.hpfNode = hpfNode;
        this.compressorNode = compressorNode;
        this.masterGainNode = gainNode;
        this.analyserNode = analyser;
        this.analyserConnectedToDestination = false;
        this.meterBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));

        // Apply any DSP config stored before init() (defaults to bypass per ADR-010).
        this.rewireDspChain();

        // Apply any non-default output device selected before init() (best effort).
        if (this.outputDeviceId && this.isOutputSelectionSupported()) {
          await this.setOutputDevice(this.outputDeviceId);
        }
      } catch {
        // Degrade gracefully to direct HTML `<audio>` playback if WebAudio fails to open.
        this.audioContextErrored = true;
      }
    }

    if (this.ctx && !this.audioContextErrored && this.ctx.state !== "running") {
      try {
        await this.ctx.resume();
      } catch {
        this.audioContextErrored = true;
      }
    }

    this.syncOutputRouting();

    if (this.ctx && !this.audioContextErrored) {
      this.startMeterLoop();
    }
  }

  private shouldUseDirectElementOutput(): boolean {
    // Use unmuted HTML `<audio>` (same renderer as YouTube) whenever DSP is in Bypass
    // (default per ADR-010) OR whenever AudioContext errored / is not running.
    // Only route speaker output through AudioContext.destination when DSP is explicitly
    // enabled AND AudioContext is healthy and running.
    return (
      !this.dspConfig.dspEnabled ||
      this.audioContextErrored ||
      !this.ctx ||
      this.ctx.state !== "running"
    );
  }

  private syncOutputRouting(): void {
    const useDirect = this.shouldUseDirectElementOutput();

    if (this.analyserNode && this.ctx) {
      if (useDirect) {
        if (this.analyserConnectedToDestination) {
          safeDisconnect(this.analyserNode);
          this.analyserConnectedToDestination = false;
        }
      } else if (!this.analyserConnectedToDestination) {
        try {
          this.analyserNode.connect(this.ctx.destination);
          this.analyserConnectedToDestination = true;
        } catch {
          this.audioContextErrored = true;
          this.analyserConnectedToDestination = false;
        }
      }
    }

    const effectiveUseDirect = this.shouldUseDirectElementOutput();
    if (this.sinkAudioEl) {
      if (effectiveUseDirect) {
        this.sinkAudioEl.muted = this.muted;
        this.sinkAudioEl.volume = clampElementVolume(this.masterGain);
        if (this.sinkAudioEl.paused && this.activeTrack) {
          void Promise.resolve(this.sinkAudioEl.play()).catch(() => undefined);
        }
      } else {
        this.sinkAudioEl.muted = true;
      }
    }
  }

  /**
   * Notifies the engine whether Host Talkback has an active local microphone capture.
   * Ensures attendee audio continues playing cleanly while Talkback is armed (idle),
   * and only mutes when `setMuted(true)` is explicitly called (Panic Mute or PTT hold).
   */
  setTalkbackActive(active: boolean): void {
    if (this.talkbackActive === active) {
      this.ensurePlaybackActive();
      return;
    }
    this.talkbackActive = active;
    this.syncOutputRouting();
    this.ensurePlaybackActive();
  }

  /**
   * Resumes the Web Audio context if suspended, ensures the remote `<audio>` sink is playing,
   * and re-syncs gain/mute state (e.g. after mobile/Safari getUserMedia or Turn #2 unmute).
   */
  ensurePlaybackActive(): void {
    this.resumeIfSuspended();
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
    }
    this.syncOutputRouting();
    if (this.sinkAudioEl && this.sinkAudioEl.paused && this.activeTrack) {
      void Promise.resolve(this.sinkAudioEl.play()).catch(() => undefined);
    }
  }

  /**
   * Resumes the Web Audio context if the OS/browser suspended it (e.g. after mobile
   * `getUserMedia()` during Host Talkback activation or backgrounding).
   */
  resumeIfSuspended(): void {
    if (this.ctx && !this.audioContextErrored && this.ctx.state === "suspended") {
      void this.ctx
        .resume()
        .then(() => {
          this.syncOutputRouting();
        })
        .catch(() => {
          this.audioContextErrored = true;
          this.syncOutputRouting();
        });
    }
  }

  /**
   * Updates experimental DSP configuration safely before OR after `init()`.
   * Live toggles only re-wire `inputNode -> [active stages] -> masterGainNode`,
   * keeping `sourceNode`, Panic Mute, Master Gain, and AnalyserNode uninterrupted.
   */
  setDspConfig(partial: Partial<HostDspConfig>): HostDspConfig {
    this.dspConfig = {
      dspEnabled: partial.dspEnabled ?? this.dspConfig.dspEnabled,
      hpfEnabled: partial.hpfEnabled ?? this.dspConfig.hpfEnabled,
      hpfFrequencyHz:
        partial.hpfFrequencyHz !== undefined
          ? clampHpfFrequency(partial.hpfFrequencyHz)
          : this.dspConfig.hpfFrequencyHz,
      compressorEnabled: partial.compressorEnabled ?? this.dspConfig.compressorEnabled,
    };

    if (this.hpfNode) {
      this.hpfNode.frequency.value = this.dspConfig.hpfFrequencyHz;
    }

    if (this.ctx && this.inputNode && this.masterGainNode) {
      this.rewireDspChain();
    }
    this.syncOutputRouting();

    return this.currentDspConfig;
  }

  private rewireDspChain(): void {
    if (!this.inputNode || !this.masterGainNode) return;

    // Disconnect only the mutable DSP middle segment; never touch sourceNode or masterGain -> analyser.
    safeDisconnect(this.inputNode);
    safeDisconnect(this.hpfNode);
    safeDisconnect(this.compressorNode);

    let cursor: AudioNode = this.inputNode;

    if (this.dspConfig.dspEnabled) {
      if (this.dspConfig.hpfEnabled && this.hpfNode) {
        cursor.connect(this.hpfNode);
        cursor = this.hpfNode;
      }
      if (this.dspConfig.compressorEnabled && this.compressorNode) {
        cursor.connect(this.compressorNode);
        cursor = this.compressorNode;
      }
    }

    cursor.connect(this.masterGainNode);
  }

  /**
   * Attaches a remote audio track to the host playback engine.
   * Always detaches any previously attached track first so rapid speaker handoffs
   * never leak nodes or overlap playback.
   *
   * Uses LiveKit's `attachment.attach(audioEl)` when provided (falling back to
   * `audioEl.srcObject = new MediaStream([track])`), and explicitly re-syncs
   * `autoplay`, `muted`, `volume`, and `setSinkId` AFTER `attach()` so LiveKit's
   * attach helper can never leave the element muted or reset volume.
   */
  attachRemoteTrack(track: MediaStreamTrack, attachment?: RemoteTrackAttachment): void {
    if (!this.initialized) {
      throw new Error("HostAudioEngine must be initialized before attaching a remote track");
    }

    // Resume AudioContext if suspended (for live VU metering / DSP) and sync gain.
    this.resumeIfSuspended();
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
    }

    // Always clean up any previous track/element before attaching the new one.
    this.detachRemoteTrack();

    const createStream =
      this.deps.createMediaStream ?? ((tracks: MediaStreamTrack[]) => new MediaStream(tracks));
    const stream = createStream([track]);

    const useDirect = this.shouldUseDirectElementOutput();

    // Pre-configure muted/volume BEFORE attach/play to prevent any brief double-audio
    // when DSP mode routes output through AudioContext.destination.
    const createEl = this.deps.createAudioElement ?? (() => document.createElement("audio"));
    const audioEl = createEl() as HTMLAudioElementWithSinkId;
    audioEl.muted = useDirect ? this.muted : true;
    audioEl.volume = clampElementVolume(this.masterGain);
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    if (typeof audioEl.setAttribute === "function") {
      audioEl.setAttribute("playsinline", "true");
    }
    if (audioEl.style) {
      audioEl.style.position = "fixed";
      audioEl.style.width = "1px";
      audioEl.style.height = "1px";
      audioEl.style.opacity = "0";
      audioEl.style.pointerEvents = "none";
    }

    if (
      typeof document !== "undefined" &&
      typeof Node !== "undefined" &&
      audioEl instanceof Node &&
      document.body &&
      !audioEl.isConnected
    ) {
      document.body.appendChild(audioEl);
    }

    if (attachment) {
      attachment.attach(audioEl);
    } else {
      audioEl.srcObject = stream;
    }

    // Explicitly re-sync playback properties AFTER `track.attach(audioEl)` so LiveKit's
    // attach call can never leave the element muted or reset volume / sinkId.
    audioEl.autoplay = true;
    audioEl.muted = useDirect ? this.muted : true;
    audioEl.volume = clampElementVolume(this.masterGain);
    if (this.outputDeviceId && typeof audioEl.setSinkId === "function") {
      void audioEl.setSinkId(this.outputDeviceId).catch(() => undefined);
    }

    void Promise.resolve(audioEl.play()).catch(() => undefined);

    // Wire Web Audio source for live VU metering (and DSP when enabled) when AudioContext is alive.
    let source: MediaStreamAudioSourceNode | null = null;
    if (this.ctx && this.inputNode && !this.audioContextErrored) {
      try {
        source = this.ctx.createMediaStreamSource(stream);
        source.connect(this.inputNode);
      } catch {
        this.audioContextErrored = true;
      }
    }

    this.sinkAudioEl = audioEl;
    this.activeAttachment = attachment ?? null;
    this.sourceNode = source;
    this.activeTrackId = track.id;
    this.activeTrack = track;
    this.syncOutputRouting();
  }

  detachRemoteTrack(trackId?: string): void {
    if (trackId && this.activeTrackId && this.activeTrackId !== trackId) {
      return;
    }

    safeDisconnect(this.sourceNode);
    this.sourceNode = null;

    if (this.sinkAudioEl) {
      if (this.activeAttachment) {
        try {
          this.activeAttachment.detach(this.sinkAudioEl);
        } catch {
          // Ignore detach errors during teardown.
        }
      }
      try {
        this.sinkAudioEl.pause();
      } catch {
        // Ignore jsdom / media pause errors.
      }
      this.sinkAudioEl.srcObject = null;
      this.sinkAudioEl.remove();
      this.sinkAudioEl = null;
    }

    this.activeAttachment = null;
    this.activeTrackId = null;
    this.activeTrack = null;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
    }
    if (this.sinkAudioEl) {
      this.sinkAudioEl.muted = this.shouldUseDirectElementOutput() ? this.muted : true;
    }
    for (const tone of this.activeTestTones) {
      tone.el.muted = this.muted;
    }
  }

  setMasterGain(value: number): void {
    this.masterGain = clampGain(value);
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
    }
    const elVolume = clampElementVolume(this.masterGain);
    if (this.sinkAudioEl) {
      this.sinkAudioEl.volume = elVolume;
    }
    for (const tone of this.activeTestTones) {
      tone.el.volume = elVolume;
    }
  }

  private playHtmlElementTestTone(): void {
    const createEl = this.deps.createAudioElement ?? (() => document.createElement("audio"));
    const createUrl =
      this.deps.createObjectURL ??
      (typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? (blob: Blob) => URL.createObjectURL(blob)
        : null);
    const revokeUrl =
      this.deps.revokeObjectURL ??
      (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function"
        ? (url: string) => URL.revokeObjectURL(url)
        : null);

    if (!createUrl) {
      return;
    }

    const blob = createTestToneWavBlob();
    const url = createUrl(blob);
    const audioEl = createEl() as HTMLAudioElementWithSinkId;

    const entry: ActiveTestToneEntry = {
      el: audioEl,
      url,
      cleanup: () => {
        if (!this.activeTestTones.has(entry)) return;
        this.activeTestTones.delete(entry);
        try {
          audioEl.pause();
        } catch {
          // Ignore pause errors.
        }
        try {
          audioEl.src = "";
        } catch {
          // Ignore src reset errors.
        }
        if (typeof audioEl.remove === "function") {
          audioEl.remove();
        }
        if (entry.url && revokeUrl) {
          try {
            revokeUrl(entry.url);
          } catch {
            // Ignore revoke errors.
          }
          entry.url = null;
        }
      },
    };

    audioEl.autoplay = true;
    audioEl.muted = this.muted;
    audioEl.volume = clampElementVolume(this.masterGain);
    audioEl.playsInline = true;
    if (typeof audioEl.setAttribute === "function") {
      audioEl.setAttribute("playsinline", "true");
    }
    audioEl.src = url;
    if (this.outputDeviceId && typeof audioEl.setSinkId === "function") {
      void audioEl.setSinkId(this.outputDeviceId).catch(() => undefined);
    }

    if (typeof audioEl.addEventListener === "function") {
      audioEl.addEventListener("ended", entry.cleanup, { once: true });
      audioEl.addEventListener("error", entry.cleanup, { once: true });
    }

    this.activeTestTones.add(entry);
    void Promise.resolve(audioEl.play()).catch(() => {
      entry.cleanup();
    });
  }

  /**
   * Plays a 440 Hz, -18 dBFS, 800 ms test tone (docs/TDD.md §2.4) so the host can verify
   * laptop-to-PA routing before a speaker joins.
   *
   * Uses an HTML `<audio>` PCM WAV Blob in Bypass / AudioContext-fallback mode so Windows
   * Chrome WASAPI AudioContext errors never silence the test tone, and uses the Web Audio
   * OscillatorNode when DSP is active & AudioContext is healthy (falling back automatically
   * to `<audio>` if the oscillator fails).
   */
  playTestTone(): void {
    if (!this.initialized) {
      throw new Error("HostAudioEngine must be initialized before playing a test tone");
    }

    if (this.shouldUseDirectElementOutput() || !this.ctx || !this.masterGainNode) {
      this.playHtmlElementTestTone();
      return;
    }

    try {
      const osc = this.ctx.createOscillator();
      const toneGain = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = TEST_TONE_FREQ_HZ;
      toneGain.gain.value = TEST_TONE_AMPLITUDE;

      osc.connect(toneGain);
      toneGain.connect(this.masterGainNode);

      const now = this.ctx.currentTime;
      osc.start(now);
      osc.stop(now + TEST_TONE_DURATION_SEC);
      osc.onended = () => {
        safeDisconnect(osc);
        safeDisconnect(toneGain);
      };
    } catch {
      this.audioContextErrored = true;
      this.syncOutputRouting();
      this.playHtmlElementTestTone();
    }
  }

  private startMeterLoop(): void {
    if (this.meterRafId !== null) {
      return;
    }
    const raf =
      this.deps.requestAnimationFrame ??
      ((cb: FrameRequestCallback) => window.requestAnimationFrame(cb));

    const tick = () => {
      if (!this.analyserNode || !this.meterBuffer) {
        this.meterRafId = null;
        return;
      }

      this.analyserNode.getFloatTimeDomainData(this.meterBuffer);
      let sumSquares = 0;
      let peak = 0;
      for (let i = 0; i < this.meterBuffer.length; i += 1) {
        const sample = this.meterBuffer[i] ?? 0;
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
        sumSquares += sample * sample;
      }
      const rms = Math.sqrt(sumSquares / this.meterBuffer.length);
      const peakDbfs = peak > 0 ? Math.max(-60, 20 * Math.log10(peak)) : -60;

      this.onMeterCallback?.({
        rms: Math.min(1, rms),
        peakDbfs,
      });

      this.meterRafId = raf(tick);
    };

    this.meterRafId = raf(tick);
  }

  private stopMeterLoop(): void {
    if (this.meterRafId !== null) {
      const cancelRaf =
        this.deps.cancelAnimationFrame ?? ((id: number) => window.cancelAnimationFrame(id));
      cancelRaf(this.meterRafId);
      this.meterRafId = null;
    }
  }

  async dispose(): Promise<void> {
    this.stopMeterLoop();
    this.detachRemoteTrack();

    for (const tone of Array.from(this.activeTestTones)) {
      tone.cleanup();
    }

    safeDisconnect(this.inputNode);
    safeDisconnect(this.hpfNode);
    safeDisconnect(this.compressorNode);
    safeDisconnect(this.masterGainNode);
    safeDisconnect(this.analyserNode);

    this.inputNode = null;
    this.hpfNode = null;
    this.compressorNode = null;
    this.masterGainNode = null;
    this.analyserNode = null;
    this.analyserConnectedToDestination = false;

    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      if (typeof ctx.removeEventListener === "function") {
        ctx.removeEventListener("error", this.handleCtxError);
        ctx.removeEventListener("statechange", this.handleCtxStateChange);
      }
      await ctx.close().catch(() => undefined);
    }

    this.initialized = false;
    this.audioContextErrored = false;
    this.meterBuffer = null;
    this.onMeterCallback = null;
  }
}
