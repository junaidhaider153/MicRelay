import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioMeterReading, HostAudioEngine } from "../lib/hostAudioEngine.js";
import type { ConnectHostReceiveOnlyOptions } from "../lib/livekitClient.js";
import { PocHost } from "./PocHost.js";

afterEach(() => {
  cleanup();
});

function createMockEngine() {
  let meterCb: ((r: AudioMeterReading) => void) | null = null;
  const init = vi.fn(async (cb?: (r: AudioMeterReading) => void) => {
    meterCb = cb ?? null;
    await Promise.resolve();
  });
  const attachRemoteTrack = vi.fn();
  const detachRemoteTrack = vi.fn();
  const setMuted = vi.fn();
  const setMasterGain = vi.fn();
  const playTestTone = vi.fn();
  const dispose = vi.fn(async () => {
    await Promise.resolve();
  });

  const engine = {
    init,
    attachRemoteTrack,
    detachRemoteTrack,
    setMuted,
    setMasterGain,
    playTestTone,
    dispose,
  } as unknown as HostAudioEngine;

  return {
    engine,
    init,
    attachRemoteTrack,
    detachRemoteTrack,
    setMuted,
    setMasterGain,
    playTestTone,
    dispose,
    emitMeter(reading: AudioMeterReading) {
      meterCb?.(reading);
    },
  };
}

describe("PocHost page", () => {
  it("does not request audio, fetch tokens, or call getUserMedia before user gesture", () => {
    const mockEngine = createMockEngine();
    const connectHost = vi.fn();
    const fetchImpl = vi.fn();
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    render(
      <PocHost
        createEngine={() => mockEngine.engine}
        connectHost={connectHost}
        fetchImpl={fetchImpl}
      />
    );

    expect(mockEngine.init).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(connectHost).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(screen.getByTestId("connection-state").textContent).toBe("idle");
  });

  it("starts audio engine on click, subscribes to remote audio, toggles panic mute, and cleans up on unmount", async () => {
    const mockEngine = createMockEngine();
    const disconnect = vi.fn(async () => {
      await Promise.resolve();
    });
    let capturedOptions: ConnectHostReceiveOnlyOptions | null = null;
    const connectHost = vi.fn(async (options: ConnectHostReceiveOnlyOptions) => {
      capturedOptions = options;
      options.onConnectionStateChanged?.("connected");
      await Promise.resolve();
      return { disconnect };
    });

    const fetchImpl = vi.fn(async () => {
      await Promise.resolve();
      return new Response(
        JSON.stringify({
          livekitUrl: "wss://demo.livekit.cloud",
          token: "host-jwt-token",
          expiresAt: "2026-12-19T15:30:00.000Z",
          roomName: "micrelay-poc",
          identity: "poc-host-abc123",
          role: "host",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const { unmount } = render(
      <PocHost
        createEngine={() => mockEngine.engine}
        connectHost={connectHost}
        fetchImpl={fetchImpl}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Start Audio Engine" }));

    await waitFor(() => {
      expect(screen.getByTestId("connection-state").textContent).toBe("connected");
    });

    expect(mockEngine.init).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/v1/poc/token",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ role: "host", roomName: "micrelay-poc" }),
      })
    );
    expect(connectHost).toHaveBeenCalledTimes(1);

    // Simulate incoming remote speaker audio track + meter reading
    const fakeTrack = { id: "remote-audio-1" } as MediaStreamTrack;
    act(() => {
      capturedOptions?.onAudioTrackSubscribed({
        mediaStreamTrack: fakeTrack,
        participantIdentity: "phone-1.abcd1234",
        trackSid: "TR_123",
      });
      mockEngine.emitMeter({ rms: 0.42, peakDbfs: -7.5 });
    });

    expect(mockEngine.attachRemoteTrack).toHaveBeenCalledWith(fakeTrack);
    expect(screen.getByTestId("active-speaker").textContent).toBe("phone-1.abcd1234");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");

    // Panic Mute toggle
    fireEvent.click(screen.getByRole("button", { name: "Panic Mute" }));
    expect(mockEngine.setMuted).toHaveBeenLastCalledWith(true);

    // Unmount must disconnect LiveKit room and dispose HostAudioEngine
    unmount();
    await waitFor(() => {
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(mockEngine.dispose).toHaveBeenCalledTimes(1);
    });
  });
});
