import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_HOST_TELEMETRY,
  buildSafeAudioConstraints,
  createTransmitController,
  extractTrackSettings,
  parseHostAudioTelemetry,
  parseIceDiagnostics,
} from "./audioConstraints.js";

describe("buildSafeAudioConstraints", () => {
  it("requests mono speech constraints when supported", () => {
    const constraints = buildSafeAudioConstraints({
      channelCount: true,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });

    expect(constraints).toEqual({
      channelCount: { ideal: 1 },
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
  });

  it("omits unsupported constraint keys to prevent OverconstrainedError", () => {
    const constraints = buildSafeAudioConstraints({
      channelCount: true,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    });

    expect(constraints).toEqual({
      channelCount: { ideal: 1 },
      autoGainControl: true,
    });
    expect("echoCancellation" in constraints).toBe(false);
    expect("noiseSuppression" in constraints).toBe(false);
  });
});

describe("extractTrackSettings & parseIceDiagnostics", () => {
  it("extracts non-PII track settings and omits deviceId", () => {
    const settings = extractTrackSettings({
      getSettings: () => ({
        deviceId: "sensitive-device-id",
        sampleRate: 48000,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }),
    });

    expect(settings).toEqual({
      sampleRate: 48000,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
    expect(JSON.stringify(settings)).not.toContain("sensitive-device-id");
  });

  it("parses selected candidate-pair relay/srflx types and ICE RTT from RTCStatsReport", () => {
    const entries: Array<[string, unknown]> = [
      ["T0", { id: "T0", type: "transport", selectedCandidatePairId: "CP2" }],
      ["LC1", { id: "LC1", type: "local-candidate", candidateType: "relay", protocol: "udp" }],
      ["RC1", { id: "RC1", type: "remote-candidate", candidateType: "srflx", protocol: "udp" }],
      [
        "CP1",
        {
          id: "CP1",
          type: "candidate-pair",
          state: "failed",
          localCandidateId: "LC1",
          remoteCandidateId: "RC1",
        },
      ],
      [
        "CP2",
        {
          id: "CP2",
          type: "candidate-pair",
          state: "succeeded",
          nominated: true,
          localCandidateId: "LC1",
          remoteCandidateId: "RC1",
          currentRoundTripTime: 0.084,
        },
      ],
    ];

    const diagnostics = parseIceDiagnostics(entries);
    expect(diagnostics).toEqual({
      localCandidateType: "relay",
      remoteCandidateType: "srflx",
      protocol: "udp",
      currentRoundTripTimeMs: 84,
    });
  });
});

describe("createTransmitController (single-flight PTT serialization)", () => {
  it("reconciles a rapid press-and-release while unmute() is still resolving so mic ends muted", async () => {
    let resolveUnmute: (() => void) | null = null;
    const order: string[] = [];

    const track = {
      unmute: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            order.push("unmute:start");
            resolveUnmute = () => {
              order.push("unmute:done");
              resolve();
            };
          })
      ),
      mute: vi.fn(async () => {
        order.push("mute");
        await Promise.resolve();
      }),
    };

    const controller = createTransmitController(track);

    // User presses PTT (starts async unmute), then immediately releases before unmute finishes.
    const pressPromise = controller.setTransmitting(true);
    const releasePromise = controller.setTransmitting(false);

    expect(controller.getDesiredState()).toBe(false);
    expect(track.unmute).toHaveBeenCalledTimes(1);
    expect(track.mute).not.toHaveBeenCalled();

    // Now unmute() finishes — controller MUST immediately follow with mute().
    (resolveUnmute as (() => void) | null)?.();
    await Promise.all([pressPromise, releasePromise]);

    expect(order).toEqual(["unmute:start", "unmute:done", "mute"]);
    expect(track.mute).toHaveBeenCalledTimes(1);
    expect(controller.getDesiredState()).toBe(false);
  });
});

describe("parseHostAudioTelemetry (T2.5)", () => {
  it("extracts ICE candidate type, ICE RTT, inbound audio jitter, and packet loss percentage", () => {
    const fakeReport: Array<[string, unknown]> = [
      ["t1", { id: "t1", type: "transport", selectedCandidatePairId: "pair-1" }],
      ["lc1", { id: "lc1", type: "local-candidate", candidateType: "relay", protocol: "udp" }],
      ["rc1", { id: "rc1", type: "remote-candidate", candidateType: "host", protocol: "udp" }],
      [
        "pair-1",
        {
          id: "pair-1",
          type: "candidate-pair",
          state: "succeeded",
          nominated: true,
          localCandidateId: "lc1",
          remoteCandidateId: "rc1",
          currentRoundTripTime: 0.062,
        },
      ],
      [
        "in-audio-1",
        {
          id: "in-audio-1",
          type: "inbound-rtp",
          kind: "audio",
          jitter: 0.0143,
          packetsLost: 3,
          packetsReceived: 197,
        },
      ],
    ];

    expect(parseHostAudioTelemetry(fakeReport)).toEqual({
      localCandidateType: "relay",
      remoteCandidateType: "host",
      protocol: "udp",
      iceRttMs: 62,
      jitterMs: 14.3,
      packetsLost: 3,
      packetsReceived: 197,
      packetLossPct: 1.5,
    });
  });

  it("returns EMPTY_HOST_TELEMETRY cleanly on missing reports and clamps negative packet loss", () => {
    expect(parseHostAudioTelemetry(undefined)).toEqual(EMPTY_HOST_TELEMETRY);
    expect(
      parseHostAudioTelemetry([
        [
          "in-audio-1",
          {
            type: "inbound-rtp",
            kind: "audio",
            jitter: 0.005,
            packetsLost: -2,
            packetsReceived: 100,
          },
        ],
      ])
    ).toMatchObject({
      jitterMs: 5,
      packetsLost: 0,
      packetsReceived: 100,
      packetLossPct: 0,
    });
  });
});
