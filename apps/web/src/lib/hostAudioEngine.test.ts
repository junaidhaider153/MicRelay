import { describe, expect, it, vi } from "vitest";
import {
  HOST_DSP_DEFAULTS,
  HostAudioEngine,
  type AudioMeterReading,
} from "./hostAudioEngine.js";

function createFakeAudioContext(options: { withSetSinkId?: boolean } = {}) {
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
    resume: vi.fn(async () => {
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
    setSampleValue(v: number) {
      sampleValue = v;
    },
  };
}

function createFakeAudioElement() {
  let mutedWhenPlayCalled: boolean | null = null;
  const el = {
    muted: false,
    autoplay: false,
    style: { display: "" },
    srcObject: null as MediaStream | null,
    isConnected: false,
    play: vi.fn(() => {
      mutedWhenPlayCalled = el.muted;
      return Promise.resolve();
    }),
    pause: vi.fn(),
    remove: vi.fn(),
  };

  return {
    el: el as unknown as HTMLAudioElement,
    rawEl: el,
    getMutedWhenPlayCalled: () => mutedWhenPlayCalled,
  };
}

describe("HostAudioEngine", () => {
  it("resumes AudioContext on init in DSP Bypass mode, emits RMS readings, and never calls getUserMedia", async () => {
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

    // Default Bypass routes inputNode -> masterGainNode directly (no HPF or compressor in path).
    expect(inputNode?.connect).toHaveBeenLastCalledWith(masterGain);
    expect(fake.hpfNode.connect).not.toHaveBeenCalled();
    expect(fake.compressorNode.connect).not.toHaveBeenCalled();
    expect(masterGain?.connect).toHaveBeenCalledWith(fake.analyser);
    expect(fake.analyser.connect).toHaveBeenCalledWith(fake.rawCtx.destination);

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
    expect(fake.rawCtx.close).toHaveBeenCalledTimes(1);
  });

  it("sets audio.muted = true BEFORE play() and detaches previous track on handoff", async () => {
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

    const trackA = { id: "track-a" } as MediaStreamTrack;
    const trackB = { id: "track-b" } as MediaStreamTrack;

    engine.attachRemoteTrack(trackA);
    expect(audioEls).toHaveLength(1);
    expect(audioEls[0]?.rawEl.play).toHaveBeenCalledTimes(1);
    expect(audioEls[0]?.getMutedWhenPlayCalled()).toBe(true);
    expect(fake.sourceNodes).toHaveLength(1);

    // Rapid speaker handoff to trackB must detach trackA's source node & <audio> element first.
    engine.attachRemoteTrack(trackB);
    expect(fake.sourceNodes[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(audioEls[0]?.rawEl.pause).toHaveBeenCalledTimes(1);
    expect(audioEls[0]?.rawEl.srcObject).toBeNull();
    expect(audioEls[0]?.rawEl.remove).toHaveBeenCalledTimes(1);

    expect(audioEls).toHaveLength(2);
    expect(audioEls[1]?.getMutedWhenPlayCalled()).toBe(true);

    await engine.dispose();
    expect(fake.sourceNodes[1]?.disconnect).toHaveBeenCalledTimes(1);
    expect(audioEls[1]?.rawEl.remove).toHaveBeenCalledTimes(1);
  });

  it("enforces master gain clamping, instant panic mute, and 440 Hz test tone", async () => {
    const fake = createFakeAudioContext();
    const engine = new HostAudioEngine({
      createAudioContext: () => fake.ctx,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: vi.fn(),
    });

    await engine.init();
    // gainNodes[0] = inputNode (unity), gainNodes[1] = masterGainNode
    const masterGain = fake.gainNodes[1];
    expect(masterGain?.gain.value).toBe(1.0);

    engine.setMasterGain(2.5);
    expect(engine.currentGain).toBe(1.5);
    expect(masterGain?.gain.value).toBe(1.5);

    engine.setMuted(true);
    expect(engine.isMuted).toBe(true);
    expect(masterGain?.gain.value).toBe(0);

    engine.setMuted(false);
    expect(masterGain?.gain.value).toBe(1.5);

    engine.playTestTone();
    expect(fake.oscillators).toHaveLength(1);
    expect(fake.oscillators[0]?.frequency.value).toBe(440);
    expect(fake.oscillators[0]?.start).toHaveBeenCalledWith(10);
    expect(fake.oscillators[0]?.stop).toHaveBeenCalledWith(10.8);

    await engine.dispose();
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

    // CRITICAL: sourceNode and masterGain -> analyser were NEVER disconnected during live DSP toggles!
    expect(fake.sourceNodes[0]?.disconnect).not.toHaveBeenCalled();
    expect(masterGain.disconnect).not.toHaveBeenCalled();
    expect(fake.analyser.disconnect).not.toHaveBeenCalled();

    await engine.dispose();
  });

  it("feature-detects AudioContext.setSinkId, enumerates audiooutput devices, and recovers cleanly on NotFoundError / NotAllowedError (T2.2)", async () => {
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
    const engine = new HostAudioEngine({
      createAudioContext: () => supportedFake.ctx,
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

    // Pre-init selection is stored and applied when init() runs
    expect(await engine.setOutputDevice("usb-mixer")).toEqual({ ok: true, deviceId: "usb-mixer" });
    await engine.init();
    expect(supportedFake.setSinkId).toHaveBeenCalledWith("usb-mixer");
    expect(engine.currentOutputDeviceId).toBe("usb-mixer");

    // NotFoundError falls back cleanly to ""
    const notFound = new Error("Requested device not found");
    notFound.name = "NotFoundError";
    supportedFake.setSinkId!.mockRejectedValueOnce(notFound).mockResolvedValueOnce(undefined);
    const notFoundRes = await engine.setOutputDevice("missing-dev");
    expect(notFoundRes).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(engine.currentOutputDeviceId).toBe("");
    expect(supportedFake.setSinkId).toHaveBeenLastCalledWith("");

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
    expect(fake.analyser.disconnect).toHaveBeenCalled();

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

    // Disabling Talkback restores Web Audio destination routing & mutes <audio> sink (zero double audio)
    engine.setTalkbackActive(false);
    expect(audioEls[1]?.rawEl.muted).toBe(true);
    expect(fake.analyser.connect).toHaveBeenLastCalledWith(fake.rawCtx.destination);

    await engine.dispose();
  });
});
