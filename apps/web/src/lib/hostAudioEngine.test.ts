import { describe, expect, it, vi } from "vitest";
import {
  HOST_DSP_DEFAULTS,
  HostAudioEngine,
  createTestToneWavBlob,
  type AudioMeterReading,
} from "./hostAudioEngine.js";

function createFakeAudioContext(options: { withSetSinkId?: boolean; resumeError?: Error } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const gainNodes: Array<{
    gain: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const sourceNodes: Array<{
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const oscillators: Array<{
    type: string;
    frequency: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];

  const hpfNode = {
    type: "lowpass" as BiquadFilterType,
    frequency: { value: 350 },
    Q: { value: 1 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };

  const compressorNode = {
    threshold: { value: -24 },
    knee: { value: 30 },
    ratio: { value: 12 },
    attack: { value: 0.003 },
    release: { value: 0.25 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };

  let sampleValue = 0.5;
  const analyser = {
    fftSize: 1024,
    smoothingTimeConstant: 0.6,
    connect: vi.fn(),
    disconnect: vi.fn(),
    getFloatTimeDomainData: vi.fn((arr: Float32Array) => {
      arr.fill(sampleValue);
    }),
  };

  const setSinkId = options.withSetSinkId
    ? vi.fn<(sinkId: string) => Promise<void>>().mockResolvedValue(undefined)
    : undefined;

  const ctx = {
    state: "suspended" as AudioContextState,
    currentTime: 10,
    destination: { kind: "destination" },
    ...(setSinkId ? { setSinkId } : {}),
    addEventListener: vi.fn((event: string, cb: () => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
    }),
    removeEventListener: vi.fn((event: string, cb: () => void) => {
      listeners.get(event)?.delete(cb);
    }),
    resume: vi.fn(async () => {
      if (options.resumeError) {
        throw options.resumeError;
      }
      ctx.state = "running";
      await Promise.resolve();
    }),
    close: vi.fn(async () => {
      ctx.state = "closed";
      await Promise.resolve();
    }),
    createGain: vi.fn(() => {
      const node = {
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      gainNodes.push(node);
      return node;
    }),
    createBiquadFilter: vi.fn(() => hpfNode),
    createDynamicsCompressor: vi.fn(() => compressorNode),
    createAnalyser: vi.fn(() => analyser),
    createMediaStreamSource: vi.fn(() => {
      const node = {
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      sourceNodes.push(node);
      return node;
    }),
    createOscillator: vi.fn(() => {
      const osc = {
        type: "sine",
        frequency: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
      oscillators.push(osc);
      return osc;
    }),
  };

  return {
    ctx: ctx as unknown as AudioContext,
    rawCtx: ctx,
    hpfNode,
    compressorNode,
    analyser,
    gainNodes,
    sourceNodes,
    oscillators,
    setSinkId,
    emit(event: string) {
      for (const cb of listeners.get(event) ?? []) {
        cb();
      }
    },
    setSampleValue(v: number) {
      sampleValue = v;
    },
  };
}

function createFakeAudioElement(options: { withSetSinkId?: boolean } = {}) {
  let mutedWhenPlayCalled: boolean | null = null;
  let volumeWhenPlayCalled: number | null = null;
  const eventListeners = new Map<string, Set<() => void>>();
  const setSinkId = options.withSetSinkId
    ? vi.fn<(sinkId: string) => Promise<void>>().mockResolvedValue(undefined)
    : undefined;

  const el = {
    muted: false,
    volume: 1,
    autoplay: false,
    paused: false,
    src: "",
    style: { position: "", width: "", height: "", opacity: "", pointerEvents: "" },
    srcObject: null as MediaStream | null,
    isConnected: false,
    ...(setSinkId ? { setSinkId } : {}),
    setAttribute: vi.fn(),
    addEventListener: vi.fn((event: string, cb: () => void) => {
      let set = eventListeners.get(event);
      if (!set) {
        set = new Set();
        eventListeners.set(event, set);
      }
      set.add(cb);
    }),
    play: vi.fn(() => {
      mutedWhenPlayCalled = el.muted;
      volumeWhenPlayCalled = el.volume;
      el.paused = false;
      return Promise.resolve();
    }),
    pause: vi.fn(() => {
      el.paused = true;
    }),
    remove: vi.fn(),
  };

  return {
    el: el as unknown as HTMLAudioElement,
    rawEl: el,
    setSinkId,
    emit(event: string) {
      for (const cb of eventListeners.get(event) ?? []) {
        cb();
      }
    },
    getMutedWhenPlayCalled: () => mutedWhenPlayCalled,
    getVolumeWhenPlayCalled: () => volumeWhenPlayCalled,
  };
}

describe("HostAudioEngine", () => {
  it("constructs default AudioContext with zero forced options (OS native rate/buffer)", async () => {
    const fake = createFakeAudioContext();
    const ctorArgs: unknown[][] = [];
    const OriginalAudioContext = globalThis.AudioContext;

    try {
      const SpyAudioContext = function (...args: unknown[]) {
        ctorArgs.push(args);
        return fake.ctx;
      } as unknown as typeof AudioContext;
      globalThis.AudioContext = SpyAudioContext;

      const engine = new HostAudioEngine({
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: vi.fn(),
      });
      await engine.init();

      expect(ctorArgs).toEqual([[]]);
      await engine.dispose();
    } finally {
      globalThis.AudioContext = OriginalAudioContext;
    }
  });

  it("uses direct unmuted <audio> in default DSP Bypass mode (zero double-audio), emits RMS readings, and never calls getUserMedia", async () => {
    const fake = createFakeAudioContext();
    const getUserMediaSpy = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    const readings: AudioMeterReading[] = [];
    let scheduledCb: FrameRequestCallback | null = null;
    const cancelRaf = vi.fn();
    const engine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      requestAnimationFrame: (cb) => {
        scheduledCb = cb;
        return 42;
      },
      cancelAnimationFrame: cancelRaf,
    });

    expect(engine.currentDspConfig).toEqual(HOST_DSP_DEFAULTS);
    expect(engine.currentDspConfig.dspEnabled).toBe(false);

    await engine.init((r) => readings.push(r));

    const inputNode = fake.gainNodes[0];
    const masterGain = fake.gainNodes[1];

    // Default Bypass keeps analyser disconnected from AudioContext.destination (direct <audio> handles output)
    // while keeping inputNode -> masterGain -> analyser wired for live VU metering.
    expect(inputNode?.connect).toHaveBeenLastCalledWith(masterGain);
    expect(fake.hpfNode.connect).not.toHaveBeenCalled();
    expect(fake.compressorNode.connect).not.toHaveBeenCalled();
    expect(masterGain?.connect).toHaveBeenCalledWith(fake.analyser);
    expect(fake.analyser.connect).not.toHaveBeenCalledWith(fake.rawCtx.destination);
    expect(engine.isDirectElementOutputActive).toBe(true);

    expect(fake.rawCtx.resume).toHaveBeenCalledTimes(1);
    expect(getUserMediaSpy).not.toHaveBeenCalled();
    expect(scheduledCb).not.toBeNull();
    (scheduledCb as FrameRequestCallback | null)?.(16);
    expect(readings.length).toBeGreaterThanOrEqual(1);
    expect(readings[0]?.rms).toBeCloseTo(0.5, 4);

    await engine.dispose();
    expect(cancelRaf).toHaveBeenCalledWith(42);
    expect(fake.hpfNode.disconnect).toHaveBeenCalled();
    expect(fake.compressorNode.disconnect).toHaveBeenCalled();
    expect(fake.rawCtx.removeEventListener).toHaveBeenCalledWith("error", expect.any(Function));
    expect(fake.rawCtx.removeEventListener).toHaveBeenCalledWith(
      "statechange",
      expect.any(Function)
    );
    expect(fake.rawCtx.close).toHaveBeenCalledTimes(1);
  });

  it("re-syncs muted/volume/autoplay/setSinkId AFTER LiveKit track.attach(), detaches cleanly on handoff, and keeps audio.muted=true in DSP mode", async () => {
    const fake = createFakeAudioContext({ withSetSinkId: true });
    const audioEls: ReturnType<typeof createFakeAudioElement>[] = [];
    const engine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      createMediaStream: (tracks) => ({ tracks }) as unknown as MediaStream,
      createAudioElement: () => {
        const created = createFakeAudioElement({ withSetSinkId: true });
        audioEls.push(created);
        return created.el;
      },
      supportsSetSinkId: () => true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    await engine.setOutputDevice("usb-mixer");
    engine.setMasterGain(0.75);
    await engine.init();

    // Bypass mode: simulate LiveKit track.attach(el) muting the element and resetting volume=0 ->
    // HostAudioEngine MUST re-sync muted=false, volume=0.75, autoplay=true, and setSinkId AFTER attach()!
    const attachA = vi.fn((el: HTMLAudioElement) => {
      el.muted = true;
      el.volume = 0;
      el.autoplay = false;
    });
    const detachA = vi.fn();

    engine.attachRemoteTrack({ id: "track-a" } as MediaStreamTrack, {
      attach: attachA,
      detach: detachA,
    });

    expect(attachA).toHaveBeenCalledWith(audioEls[0]?.el);
    expect(audioEls[0]?.rawEl.autoplay).toBe(true);
    expect(audioEls[0]?.getMutedWhenPlayCalled()).toBe(false);
    expect(audioEls[0]?.getVolumeWhenPlayCalled()).toBe(0.75);
    expect(audioEls[0]?.setSinkId).toHaveBeenCalledWith("usb-mixer");

    // Panic mute & unmute control <audio> directly in Bypass mode
    engine.setMuted(true);
    expect(audioEls[0]?.rawEl.muted).toBe(true);
    engine.setMuted(false);
    expect(audioEls[0]?.rawEl.muted).toBe(false);

    // Enable DSP -> routes through AudioContext.destination and mutes <audio> (zero double-audio)
    engine.setDspConfig({ dspEnabled: true });
    expect(fake.analyser.connect).toHaveBeenCalledWith(fake.rawCtx.destination);
    expect(audioEls[0]?.rawEl.muted).toBe(true);

    // Rapid speaker handoff to trackB in DSP mode -> detaches trackA first & sets trackB muted=true BEFORE play()
    const attachB = vi.fn();
    const detachB = vi.fn();
    engine.attachRemoteTrack({ id: "track-b" } as MediaStreamTrack, {
      attach: attachB,
      detach: detachB,
    });
    expect(detachA).toHaveBeenCalledWith(audioEls[0]?.el);
    expect(fake.sourceNodes[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(audioEls[0]?.rawEl.pause).toHaveBeenCalledTimes(1);
    expect(audioEls[0]?.rawEl.srcObject).toBeNull();
    expect(audioEls[0]?.rawEl.remove).toHaveBeenCalledTimes(1);

    expect(audioEls).toHaveLength(2);
    expect(audioEls[1]?.getMutedWhenPlayCalled()).toBe(true);

    await engine.dispose();
    expect(detachB).toHaveBeenCalledWith(audioEls[1]?.el);
    expect(fake.sourceNodes[1]?.disconnect).toHaveBeenCalledTimes(1);
    expect(audioEls[1]?.rawEl.remove).toHaveBeenCalledTimes(1);
  });

  it("plays calibrated 440 Hz WAV Blob test tone in Bypass mode and WebAudio oscillator when DSP is active & healthy", async () => {
    const fake = createFakeAudioContext({ withSetSinkId: true });
    const audioEls: ReturnType<typeof createFakeAudioElement>[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];

    const engine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      createAudioElement: () => {
        const created = createFakeAudioElement({ withSetSinkId: true });
        audioEls.push(created);
        return created.el;
      },
      createObjectURL: (blob) => {
        expect(blob.type).toBe("audio/wav");
        expect(blob.size).toBeGreaterThan(44);
        const url = `blob:test-tone-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectURL: (url) => {
        revokedUrls.push(url);
      },
      supportsSetSinkId: () => true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    await engine.setOutputDevice("pa-out");
    await engine.init();
    const masterGain = fake.gainNodes[1];
    expect(masterGain?.gain.value).toBe(1.0);

    // Master gain clamping & panic mute still work across both masterGainNode and <audio>
    engine.setMasterGain(2.5);
    expect(engine.currentGain).toBe(1.5);
    expect(masterGain?.gain.value).toBe(1.5);

    engine.setMuted(true);
    expect(engine.isMuted).toBe(true);
    expect(masterGain?.gain.value).toBe(0);
    engine.setMuted(false);

    // In default Bypass mode, playTestTone() uses the WAV Blob <audio> path (immune to WebAudio errors)
    engine.playTestTone();
    expect(fake.oscillators).toHaveLength(0);
    expect(audioEls).toHaveLength(1);
    expect(audioEls[0]?.rawEl.src).toBe("blob:test-tone-1");
    expect(audioEls[0]?.rawEl.muted).toBe(false);
    expect(audioEls[0]?.rawEl.volume).toBe(1);
    expect(audioEls[0]?.setSinkId).toHaveBeenCalledWith("pa-out");
    expect(audioEls[0]?.rawEl.play).toHaveBeenCalledTimes(1);

    // Ended event revokes the blob URL cleanly
    audioEls[0]?.emit("ended");
    expect(revokedUrls).toEqual(["blob:test-tone-1"]);

    // With DSP enabled & healthy AudioContext, playTestTone() uses WebAudio OscillatorNode
    engine.setDspConfig({ dspEnabled: true });
    engine.playTestTone();
    expect(fake.oscillators).toHaveLength(1);
    expect(fake.oscillators[0]?.frequency.value).toBe(440);
    expect(fake.oscillators[0]?.start).toHaveBeenCalledWith(10);
    expect(fake.oscillators[0]?.stop).toHaveBeenCalledWith(10.8);

    // Verify WAV helper generates valid RIFF/WAVE header
    const wavBlob = createTestToneWavBlob();
    expect(wavBlob.type).toBe("audio/wav");
    expect(wavBlob.size).toBeGreaterThan(30_000);

    await engine.dispose();
  });

  it("degrades gracefully when AudioContext throws on init() or emits a mid-session error event (Windows WASAPI fallback)", async () => {
    // 1. AudioContext throws synchronously on init() -> init() still succeeds in direct <audio> fallback mode
    const fallbackEls: ReturnType<typeof createFakeAudioElement>[] = [];
    const degradedEngine = new HostAudioEngine({
      createAudioContext: () => {
        throw new Error("The AudioContext encountered an error from the audio device");
      },
      createMediaStream: (tracks) => ({ tracks }) as unknown as MediaStream,
      createAudioElement: () => {
        const created = createFakeAudioElement();
        fallbackEls.push(created);
        return created.el;
      },
      createObjectURL: () => "blob:fallback-tone",
      revokeObjectURL: vi.fn(),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    await expect(degradedEngine.init()).resolves.toBeUndefined();
    expect(degradedEngine.isInitialized).toBe(true);
    expect(degradedEngine.isAudioContextHealthy).toBe(false);
    expect(degradedEngine.isDirectElementOutputActive).toBe(true);

    degradedEngine.attachRemoteTrack({ id: "speaker-1" } as MediaStreamTrack);
    expect(fallbackEls).toHaveLength(1);
    expect(fallbackEls[0]?.rawEl.muted).toBe(false);
    expect(fallbackEls[0]?.rawEl.play).toHaveBeenCalledTimes(1);

    // Panic mute & test tone still work without AudioContext
    degradedEngine.setMuted(true);
    expect(fallbackEls[0]?.rawEl.muted).toBe(true);
    degradedEngine.setMuted(false);
    degradedEngine.playTestTone();
    expect(fallbackEls).toHaveLength(2);
    expect(fallbackEls[1]?.rawEl.src).toBe("blob:fallback-tone");
    await degradedEngine.dispose();

    // 2. AudioContext starts healthy in DSP mode, then emits an 'error' event mid-session ->
    //    MUST automatically disconnect analyser from destination and unmute <audio> failover!
    const fake = createFakeAudioContext();
    const dspEls: ReturnType<typeof createFakeAudioElement>[] = [];
    const dspEngine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      createMediaStream: (tracks) => ({ tracks }) as unknown as MediaStream,
      createAudioElement: () => {
        const created = createFakeAudioElement();
        dspEls.push(created);
        return created.el;
      },
      createObjectURL: () => "blob:failover-tone",
      revokeObjectURL: vi.fn(),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    dspEngine.setDspConfig({ dspEnabled: true });
    await dspEngine.init();
    dspEngine.attachRemoteTrack({ id: "live-dsp" } as MediaStreamTrack);
    expect(dspEls[0]?.rawEl.muted).toBe(true);
    expect(fake.analyser.connect).toHaveBeenCalledWith(fake.rawCtx.destination);

    // Simulate Windows Chrome WASAPI device error event mid-speech
    fake.emit("error");
    expect(dspEngine.isAudioContextHealthy).toBe(false);
    expect(dspEngine.isDirectElementOutputActive).toBe(true);
    expect(fake.analyser.disconnect).toHaveBeenCalled();
    expect(dspEls[0]?.rawEl.muted).toBe(false);

    // Test tone also fails over to HTML <audio> WAV Blob instead of dead oscillator
    dspEngine.playTestTone();
    expect(fake.oscillators).toHaveLength(0);
    expect(dspEls).toHaveLength(2);
    expect(dspEls[1]?.rawEl.src).toBe("blob:failover-tone");

    await dspEngine.dispose();
  });

  it("supports pre-init setDspConfig and live DSP stage toggling without disconnecting sourceNode or masterGain->analyser (T2.2)", async () => {
    const fake = createFakeAudioContext();
    const engine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      createMediaStream: (tracks) => ({ tracks }) as unknown as MediaStream,
      createAudioElement: () => createFakeAudioElement().el,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    // Safe to configure BEFORE init(): stored and applied automatically during init().
    engine.setDspConfig({ dspEnabled: true, hpfFrequencyHz: 140 });
    await engine.init();

    const inputNode = fake.gainNodes[0]!;
    const masterGain = fake.gainNodes[1]!;

    expect(fake.hpfNode.type).toBe("highpass");
    expect(fake.hpfNode.frequency.value).toBe(140);
    expect(fake.hpfNode.Q.value).toBe(0.707);
    expect(fake.compressorNode.threshold.value).toBe(-18);
    expect(fake.compressorNode.knee.value).toBe(12);
    expect(fake.compressorNode.ratio.value).toBe(12);
    expect(fake.compressorNode.attack.value).toBe(0.003);
    expect(fake.compressorNode.release.value).toBe(0.15);

    expect(inputNode.connect).toHaveBeenLastCalledWith(fake.hpfNode);
    expect(fake.hpfNode.connect).toHaveBeenLastCalledWith(fake.compressorNode);
    expect(fake.compressorNode.connect).toHaveBeenLastCalledWith(masterGain);

    // Attach live track -> connects to inputNode
    engine.attachRemoteTrack({ id: "live-1" } as MediaStreamTrack);
    expect(fake.sourceNodes[0]?.connect).toHaveBeenCalledWith(inputNode);

    // Disable compressor only -> inputNode -> hpfNode -> masterGainNode
    engine.setDspConfig({ compressorEnabled: false });
    expect(inputNode.connect).toHaveBeenLastCalledWith(fake.hpfNode);
    expect(fake.hpfNode.connect).toHaveBeenLastCalledWith(masterGain);

    // Disable HPF, enable compressor -> inputNode -> compressorNode -> masterGainNode
    engine.setDspConfig({ hpfEnabled: false, compressorEnabled: true });
    expect(inputNode.connect).toHaveBeenLastCalledWith(fake.compressorNode);
    expect(fake.compressorNode.connect).toHaveBeenLastCalledWith(masterGain);

    // Return to Bypass -> inputNode -> masterGainNode
    engine.setDspConfig({ dspEnabled: false });
    expect(inputNode.connect).toHaveBeenLastCalledWith(masterGain);

    // CRITICAL: sourceNode and masterGain were NEVER disconnected during live DSP toggles!
    expect(fake.sourceNodes[0]?.disconnect).not.toHaveBeenCalled();
    expect(masterGain.disconnect).not.toHaveBeenCalled();

    await engine.dispose();
  });

  it("feature-detects setSinkId, updates both AudioContext and <audio> sink, and recovers cleanly on NotFoundError / NotAllowedError (T2.2)", async () => {
    const unsupportedFake = createFakeAudioContext({ withSetSinkId: false });
    const unsupportedEngine = new HostAudioEngine({
      createAudioContext: () => unsupportedFake.ctx,
      supportsSetSinkId: () => false,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });
    expect(unsupportedEngine.isOutputSelectionSupported()).toBe(false);
    expect(await unsupportedEngine.setOutputDevice("usb-mixer")).toMatchObject({
      ok: false,
      code: "UNSUPPORTED",
    });

    const supportedFake = createFakeAudioContext({ withSetSinkId: true });
    const audioEls: ReturnType<typeof createFakeAudioElement>[] = [];
    const engine = new HostAudioEngine({
      createAudioContext: () => supportedFake.ctx,
      createMediaStream: (tracks) => ({ tracks }) as unknown as MediaStream,
      createAudioElement: () => {
        const created = createFakeAudioElement({ withSetSinkId: true });
        audioEls.push(created);
        return created.el;
      },
      supportsSetSinkId: () => true,
      enumerateDevices: () =>
        Promise.resolve([
          { deviceId: "mic-1", kind: "audioinput", label: "Built-in Mic" } as MediaDeviceInfo,
          { deviceId: "default", kind: "audiooutput", label: "" } as MediaDeviceInfo,
          { deviceId: "usb-mixer", kind: "audiooutput", label: "Scarlett 2i2 USB" } as MediaDeviceInfo,
          { deviceId: "hdmi-2", kind: "audiooutput", label: "" } as MediaDeviceInfo,
        ]),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    expect(engine.isOutputSelectionSupported()).toBe(true);
    const devices = await engine.listAudioOutputDevices();
    expect(devices).toEqual([
      { deviceId: "", label: "Default System Output" },
      { deviceId: "usb-mixer", label: "Scarlett 2i2 USB" },
      { deviceId: "hdmi-2", label: "Output Device #1" },
    ]);

    // Pre-init selection is stored and applied when init() and attachRemoteTrack() run
    expect(await engine.setOutputDevice("usb-mixer")).toEqual({ ok: true, deviceId: "usb-mixer" });
    await engine.init();
    expect(supportedFake.setSinkId).toHaveBeenCalledWith("usb-mixer");
    expect(engine.currentOutputDeviceId).toBe("usb-mixer");

    engine.attachRemoteTrack({ id: "t-sink" } as MediaStreamTrack);
    expect(audioEls[0]?.setSinkId).toHaveBeenCalledWith("usb-mixer");

    // Live output switch updates BOTH ctx and <audio> element
    expect(await engine.setOutputDevice("hdmi-2")).toEqual({ ok: true, deviceId: "hdmi-2" });
    expect(supportedFake.setSinkId).toHaveBeenLastCalledWith("hdmi-2");
    expect(audioEls[0]?.setSinkId).toHaveBeenLastCalledWith("hdmi-2");

    // NotFoundError falls back cleanly to "" on both
    const notFound = new Error("Requested device not found");
    notFound.name = "NotFoundError";
    supportedFake.setSinkId!.mockRejectedValueOnce(notFound).mockResolvedValueOnce(undefined);
    const notFoundRes = await engine.setOutputDevice("missing-dev");
    expect(notFoundRes).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(engine.currentOutputDeviceId).toBe("");
    expect(supportedFake.setSinkId).toHaveBeenLastCalledWith("");
    expect(audioEls[0]?.setSinkId).toHaveBeenLastCalledWith("");

    // NotAllowedError falls back cleanly to ""
    const notAllowed = new Error("Not allowed");
    notAllowed.name = "NotAllowedError";
    supportedFake.setSinkId!.mockRejectedValueOnce(notAllowed).mockResolvedValueOnce(undefined);
    const notAllowedRes = await engine.setOutputDevice("blocked-dev");
    expect(notAllowedRes).toMatchObject({ ok: false, code: "NOT_ALLOWED" });
    expect(engine.currentOutputDeviceId).toBe("");

    await engine.dispose();
  });

  it("keeps attendee audio playing via direct <audio> while Talkback is enabled (idle), mutes only while PTT held, and plays cleanly across Turn #1 -> detach -> Turn #2", async () => {
    const fake = createFakeAudioContext();
    const audioEls: ReturnType<typeof createFakeAudioElement>[] = [];
    const engine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      createMediaStream: (tracks) => ({ tracks }) as unknown as MediaStream,
      createAudioElement: () => {
        const created = createFakeAudioElement();
        audioEls.push(created);
        return created.el;
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    await engine.init();

    // Turn #1 attaches while Talkback is enabled (idle, not holding PTT) -> direct <audio> output is UNMUTED!
    engine.setTalkbackActive(true);
    engine.attachRemoteTrack({ id: "turn-1-track" } as MediaStreamTrack);
    expect(audioEls).toHaveLength(1);
    expect(audioEls[0]?.rawEl.muted).toBe(false);

    // Holding Host Talkback PTT mutes output immediately; releasing restores unmuted playback
    engine.setMuted(true);
    expect(audioEls[0]?.rawEl.muted).toBe(true);
    engine.setMuted(false);
    expect(audioEls[0]?.rawEl.muted).toBe(false);

    // Host mutes Turn #1 -> detaches Turn #1 cleanly; OS suspends AudioContext before Turn #2
    engine.detachRemoteTrack();
    expect(audioEls[0]?.rawEl.pause).toHaveBeenCalledTimes(1);
    fake.rawCtx.state = "suspended";

    // Turn #2 attaches -> resumes suspended AudioContext, creates fresh <audio>, plays unmuted!
    engine.attachRemoteTrack({ id: "turn-2-track" } as MediaStreamTrack);
    expect(fake.rawCtx.resume).toHaveBeenCalledTimes(2);
    expect(audioEls).toHaveLength(2);
    expect(audioEls[1]?.rawEl.muted).toBe(false);
    expect(audioEls[1]?.rawEl.play).toHaveBeenCalledTimes(1);

    // Disabling Talkback while still in Bypass mode keeps unmuted direct <audio> playback active
    engine.setTalkbackActive(false);
    expect(audioEls[1]?.rawEl.muted).toBe(false);

    await engine.dispose();
  });
});
