import { describe, expect, it, vi } from "vitest";
import { HostAudioEngine, type AudioMeterReading } from "./hostAudioEngine.js";

function createFakeAudioContext() {
  const gainNodes: Array<{ gain: { value: number }; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const sourceNodes: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const oscillators: Array<{
    type: string;
    frequency: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];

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

  const ctx = {
    state: "suspended" as AudioContextState,
    currentTime: 10,
    destination: { kind: "destination" },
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
    analyser,
    gainNodes,
    sourceNodes,
    oscillators,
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
  it("resumes AudioContext on init, emits RMS readings, and never calls getUserMedia", async () => {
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

    await engine.init((r) => readings.push(r));

    expect(fake.rawCtx.resume).toHaveBeenCalledTimes(1);
    expect(getUserMediaSpy).not.toHaveBeenCalled();
    expect(scheduledCb).not.toBeNull();
    (scheduledCb as FrameRequestCallback | null)?.(16);
    expect(readings.length).toBeGreaterThanOrEqual(1);
    expect(readings[0]?.rms).toBeCloseTo(0.5, 4);

    await engine.dispose();
    expect(cancelRaf).toHaveBeenCalledWith(42);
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
    const masterGain = fake.gainNodes[0];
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
});
