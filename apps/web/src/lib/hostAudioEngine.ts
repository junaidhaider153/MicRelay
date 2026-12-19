/**
 * Host Web Audio Engine (Phase 0 T0.3 — bypass-by-default per ADR-010 & configs/audio_dsp.yaml).
 * Full experimental HPF / compressor chain is scheduled for T2.2.
 *
 * Audio path:
 *   Remote MediaStreamTrack -> MediaStreamAudioSourceNode
 *     -> GainNode (master gain 0.0..1.5 + instant Panic Mute)
 *     -> AnalyserNode (RMS / peak metering via requestAnimationFrame)
 *     -> AudioContext.destination
 *
 * Chromium quirk: attaches a hidden MUTED <audio> element (muted=true BEFORE play())
 * so WebRTC remote tracks reliably pump audio into Web Audio without double-audio playback.
 */

export const MASTER_GAIN_MIN = 0.0;
export const MASTER_GAIN_MAX = 1.5;
export const MASTER_GAIN_DEFAULT = 1.0;

export interface AudioMeterReading {
  rms: number; // 0..1 normalized
  peakDbfs: number; // -60..0 dBFS
}

export interface HostAudioEngineDeps {
  createAudioContext?: () => AudioContext;
  createMediaStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  createAudioElement?: () => HTMLAudioElement;
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
}

function clampGain(value: number): number {
  if (!Number.isFinite(value)) return MASTER_GAIN_DEFAULT;
  return Math.min(MASTER_GAIN_MAX, Math.max(MASTER_GAIN_MIN, value));
}

export class HostAudioEngine {
  private readonly deps: HostAudioEngineDeps;
  private ctx: AudioContext | null = null;
  private masterGainNode: GainNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private sinkAudioEl: HTMLAudioElement | null = null;
  private meterRafId: number | null = null;
  private meterBuffer: Float32Array<ArrayBuffer> | null = null;
  private onMeterCallback: ((reading: AudioMeterReading) => void) | null = null;

  private masterGain = MASTER_GAIN_DEFAULT;
  private muted = false;
  private activeTrackId: string | null = null;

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

      const gainNode = ctx.createGain();
      gainNode.gain.value = this.muted ? 0 : this.masterGain;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.6;

      gainNode.connect(analyser);
      analyser.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGainNode = gainNode;
      this.analyserNode = analyser;
      this.meterBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
    }

    if (this.ctx.state !== "running") {
      await this.ctx.resume();
    }

    this.startMeterLoop();
  }

  /**
   * Attaches a remote audio MediaStreamTrack to the Web Audio graph.
   * Always detaches any previously attached track first so rapid speaker handoffs
   * never leak nodes or overlap playback.
   */
  attachRemoteTrack(track: MediaStreamTrack): void {
    if (!this.ctx || !this.masterGainNode) {
      throw new Error("HostAudioEngine must be initialized before attaching a remote track");
    }

    // Always clean up any previous track/element before attaching the new one.
    this.detachRemoteTrack();

    const createStream =
      this.deps.createMediaStream ?? ((tracks: MediaStreamTrack[]) => new MediaStream(tracks));
    const stream = createStream([track]);

    // Hidden muted <audio> element pumps WebRTC remote tracks in Chromium.
    // Set muted=true BEFORE srcObject and play() to prevent any brief double-audio playback.
    const createEl = this.deps.createAudioElement ?? (() => document.createElement("audio"));
    const audioEl = createEl();
    audioEl.muted = true;
    audioEl.autoplay = true;
    audioEl.style.display = "none";
    audioEl.srcObject = stream;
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
    source.connect(this.masterGainNode);

    this.sinkAudioEl = audioEl;
    this.sourceNode = source;
    this.activeTrackId = track.id;
  }

  detachRemoteTrack(trackId?: string): void {
    if (trackId && this.activeTrackId && this.activeTrackId !== trackId) {
      return;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore already-disconnected node errors during teardown.
      }
      this.sourceNode = null;
    }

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
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
    }
  }

  setMasterGain(value: number): void {
    this.masterGain = clampGain(value);
    if (this.masterGainNode) {
      this.masterGainNode.gain.value = this.muted ? 0 : this.masterGain;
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
      try {
        osc.disconnect();
        toneGain.disconnect();
      } catch {
        // Ignore cleanup errors.
      }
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

    if (this.masterGainNode) {
      try {
        this.masterGainNode.disconnect();
      } catch {
        // Ignore.
      }
      this.masterGainNode = null;
    }

    if (this.analyserNode) {
      try {
        this.analyserNode.disconnect();
      } catch {
        // Ignore.
      }
      this.analyserNode = null;
    }

    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      await ctx.close().catch(() => undefined);
    }

    this.meterBuffer = null;
    this.onMeterCallback = null;
  }
}
