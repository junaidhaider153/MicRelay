/**
 * Host Web Audio Engine (ADR-010, configs/audio_dsp.yaml, TDD §2.4, Ticket T2.2).
 *
 * Audio graph topology:
 *   Remote MediaStreamTrack -> MediaStreamAudioSourceNode
 *     -> inputNode (unity GainNode — stable entry point so live DSP toggles never detach source)
 *     -> [optional 120 Hz High-Pass BiquadFilterNode]
 *     -> [optional experimental DynamicsCompressorNode — NOT a brick-wall hardware limiter]
 *     -> masterGainNode (0.0..1.5 + instant Panic Mute)
 *     -> analyserNode (RMS / peak metering via requestAnimationFrame)
 *     -> AudioContext.destination (optional AudioContext.setSinkId on Chromium)
 *
 * Calibrated 440 Hz (-18 dBFS, 800 ms) Test Tone routes directly to masterGainNode so mixer
 * calibration is never colored by experimental DSP stages.
 *
 * Chromium quirk: attaches a hidden MUTED <audio> element (muted=true BEFORE play())
 * so WebRTC remote tracks reliably pump audio into Web Audio without double-audio playback.
 */

export const MASTER_GAIN_MIN = 0.0;
export const MASTER_GAIN_MAX = 1.5;
export const MASTER_GAIN_DEFAULT = 1.0;

export const HPF_FREQ_MIN_HZ = 80;
export const HPF_FREQ_MAX_HZ = 150;
export const HPF_FREQ_DEFAULT_HZ = 120;
export const HPF_Q_DEFAULT = 0.707;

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

interface AudioContextWithSinkId extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

export interface HostAudioEngineDeps {
  createAudioContext?: () => AudioContext;
  createMediaStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  createAudioElement?: () => HTMLAudioElement;
  enumerateDevices?: () => Promise<MediaDeviceInfo[]>;
  supportsSetSinkId?: () => boolean;
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
}

function clampGain(value: number): number {
  if (!Number.isFinite(value)) return MASTER_GAIN_DEFAULT;
  return Math.min(MASTER_GAIN_MAX, Math.max(MASTER_GAIN_MIN, value));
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

export class HostAudioEngine {
  private readonly deps: HostAudioEngineDeps;
  private ctx: AudioContext | null = null;
  private inputNode: GainNode | null = null;
  private hpfNode: BiquadFilterNode | null = null;
  private compressorNode: DynamicsCompressorNode | null = null;
  private masterGainNode: GainNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private sinkAudioEl: HTMLAudioElement | null = null;
  private meterRafId: number | null = null;
  private meterBuffer: Float32Array<ArrayBuffer> | null = null;
  private onMeterCallback: ((reading: AudioMeterReading) => void) | null = null;

  private masterGain = MASTER_GAIN_DEFAULT;
  private muted = false;
  private talkbackActive = false;
  private directElementRoutingActive = false;
  private dspConfig: HostDspConfig = { ...HOST_DSP_DEFAULTS };
  private outputDeviceId = "";
  private activeTrackId: string | null = null;
  private activeTrack: MediaStreamTrack | null = null;

  constructor(deps: HostAudioEngineDeps = {}) {
    this.deps = deps;
  }

  get isInitialized(): boolean {
    return this.ctx !== null;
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
   * Feature-detects `AudioContext.setSinkId` safely both before and after `init()`.
   * Supported in Chromium desktop/Android in secure contexts; unsupported in Safari & Firefox.
   */
  isOutputSelectionSupported(): boolean {
    if (this.deps.supportsSetSinkId) {
      return this.deps.supportsSetSinkId();
    }
    if (typeof window !== "undefined" && window.isSecureContext === false) {
      return false;
    }
    if (this.ctx) {
      return typeof (this.ctx as AudioContextWithSinkId).setSinkId === "function";
    }
    if (typeof AudioContext !== "undefined") {
      const proto = AudioContext.prototype as unknown as { setSinkId?: unknown };
      return typeof proto.setSinkId === "function";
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
   * Routes AudioContext output to the requested `deviceId` (or `""` for OS default).
   * Safe to call before `init()` (stored and applied when `init()` initializes the AudioContext).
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

    if (!this.ctx) {
      this.outputDeviceId = normalizedId;
      return { ok: true, deviceId: normalizedId };
    }

    const ctxWithSink = this.ctx as AudioContextWithSinkId;
    if (typeof ctxWithSink.setSinkId !== "function") {
      return {
        ok: false,
        code: "UNSUPPORTED",
        message: "Output device switching is not supported in this browser.",
      };
    }

    try {
      await ctxWithSink.setSinkId(normalizedId);
      this.outputDeviceId = normalizedId;
      return { ok: true, deviceId: normalizedId };
    } catch (err) {
      const errName = err instanceof Error ? err.name : "";
      this.outputDeviceId = "";
      if (normalizedId !== "") {
        try {
          await ctxWithSink.setSinkId("");
        } catch {
          // Best-effort fallback to default system output.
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
   */
  async init(onMeter?: (reading: AudioMeterReading) => void): Promise<void> {
    if (onMeter) {
      this.onMeterCallback = onMeter;
    }

    if (!this.ctx) {
      const createCtx =
        this.deps.createAudioContext ??
        (() => new AudioContext({ latencyHint: "interactive" }));
      const ctx = createCtx();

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

      // Permanent post-DSP tail: never disconnected during live DSP toggles.
      gainNode.connect(analyser);
      analyser.connect(ctx.destination);

      this.ctx = ctx;
      this.inputNode = inputNode;
      this.hpfNode = hpfNode;
      this.compressorNode = compressorNode;
      this.masterGainNode = gainNode;
      this.analyserNode = analyser;
      this.meterBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));

      // Apply any DSP config stored before init() (defaults to bypass per ADR-010).
      this.rewireDspChain();

      // Apply any non-default output device selected before init() (best effort).
      if (this.outputDeviceId && this.isOutputSelectionSupported()) {
        await this.setOutputDevice(this.outputDeviceId);
      }
    }

    if (this.ctx.state !== "running") {
      await this.ctx.resume();
    }

    this.startMeterLoop();
  }

  private shouldUseDirectElementOutput(): boolean {
    // When Host Talkback holds getUserMedia() open while DSP is in Bypass (default),
    // route remote attendee playback through the DOM <audio> element so OS/Bluetooth/Safari
    // Voice Communication AEC sessions never silence Web Audio output.
    return this.talkbackActive && !this.dspConfig.dspEnabled;
  }

  private syncOutputRouting(): void {
    const useDirect = this.shouldUseDirectElementOutput();

    if (useDirect !== this.directElementRoutingActive) {
      this.directElementRoutingActive = useDirect;
      if (this.analyserNode && this.ctx) {
        safeDisconnect(this.analyserNode);
        if (!useDirect) {
          this.analyserNode.connect(this.ctx.destination);
        }
      }
    }

    if (this.sinkAudioEl) {
      if (useDirect) {
        this.sinkAudioEl.muted = this.muted;
        this.sinkAudioEl.volume = Math.min(1, Math.max(0, this.masterGain));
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
    if (this.sinkAudioEl) {
      if (this.shouldUseDirectElementOutput()) {
        this.sinkAudioEl.muted = this.muted;
        this.sinkAudioEl.volume = Math.min(1, Math.max(0, this.masterGain));
      } else {
        this.sinkAudioEl.muted = true;
      }
      if (this.sinkAudioEl.paused && this.activeTrack) {
        void Promise.resolve(this.sinkAudioEl.play()).catch(() => undefined);
      }
    }
  }

  /**
   * Resumes the Web Audio context if the OS/browser suspended it (e.g. after mobile
   * `getUserMedia()` during Host Talkback activation or backgrounding).
   */
  resumeIfSuspended(): void {
    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => undefined);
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
      this.syncOutputRouting();
    }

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
   * Attaches a remote audio MediaStreamTrack to the Web Audio graph.
   * Always detaches any previously attached track first so rapid speaker handoffs
   * never leak nodes or overlap playback.
   */
  attachRemoteTrack(track: MediaStreamTrack): void {
    if (!this.ctx || !this.inputNode) {
      throw new Error("HostAudioEngine must be initialized before attaching a remote track");
    }

    // Ensure AudioContext is running and gain matches current mute state (prevents Turn #2 silence).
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

    // Hidden <audio> element pumps WebRTC remote tracks in Chromium and provides direct
    // Voice-Communication output when Talkback holds the mic open in DSP Bypass mode.
    // Set muted BEFORE srcObject and play() to prevent any brief double-audio playback.
    const createEl = this.deps.createAudioElement ?? (() => document.createElement("audio"));
    const audioEl = createEl() as HTMLAudioElement & {
      playsInline?: boolean;
      setSinkId?: (sinkId: string) => Promise<void>;
    };
    audioEl.muted = useDirect ? this.muted : true;
    audioEl.volume = Math.min(1, Math.max(0, this.masterGain));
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
    audioEl.srcObject = stream;
    if (this.outputDeviceId && typeof audioEl.setSinkId === "function") {
      void audioEl.setSinkId(this.outputDeviceId).catch(() => undefined);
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
    void Promise.resolve(audioEl.play()).catch(() => undefined);

    const source = this.ctx.createMediaStreamSource(stream);
    source.connect(this.inputNode);

    this.sinkAudioEl = audioEl;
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
      try {
        this.sinkAudioEl.pause();
      } catch {
        // Ignore jsdom / media pause errors.
      }
      this.sinkAudioEl.srcObject = null;
      this.sinkAudioEl.remove();
      this.sinkAudioEl = null;
    }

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
  }

  setMasterGain(value: number): void {
    this.masterGain = clampGain(value);
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
    }
    if (this.sinkAudioEl) {
      this.sinkAudioEl.volume = Math.min(1, Math.max(0, this.masterGain));
    }
  }

  /**
   * Plays a 440 Hz, -18 dBFS, 800 ms test tone through the master gain & analyser path
   * (docs/TDD.md §2.4) so the host can verify laptop-to-PA routing before a speaker joins.
   */
  playTestTone(): void {
    if (!this.ctx || !this.masterGainNode) {
      throw new Error("HostAudioEngine must be initialized before playing a test tone");
    }

    const osc = this.ctx.createOscillator();
    const toneGain = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 440;
    // -18 dBFS ~= 10^(-18 / 20) ~= 0.1259
    toneGain.gain.value = 0.1259;

    osc.connect(toneGain);
    toneGain.connect(this.masterGainNode);

    const now = this.ctx.currentTime;
    osc.start(now);
    osc.stop(now + 0.8);
    osc.onended = () => {
      safeDisconnect(osc);
      safeDisconnect(toneGain);
    };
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

    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      await ctx.close().catch(() => undefined);
    }

    this.meterBuffer = null;
    this.onMeterCallback = null;
  }
}
