import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectSpeakerPublisherOptions, SpeakerRoomConnection } from "../lib/livekitClient.js";
import { PocSpeaker } from "./PocSpeaker.js";

afterEach(() => {
  cleanup();
});

function createMockSpeakerConnection() {
  const setTransmitting = vi.fn<SpeakerRoomConnection["setTransmitting"]>().mockResolvedValue(undefined);
  const getTrackSettings = vi.fn<SpeakerRoomConnection["getTrackSettings"]>().mockReturnValue({
    sampleRate: 48000,
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  });
  const getIceDiagnostics = vi.fn<SpeakerRoomConnection["getIceDiagnostics"]>().mockResolvedValue({
    localCandidateType: "relay",
    remoteCandidateType: "srflx",
    protocol: "udp",
    currentRoundTripTimeMs: 72,
  });
  const disconnect = vi.fn<SpeakerRoomConnection["disconnect"]>().mockResolvedValue(undefined);

  const connection: SpeakerRoomConnection = {
    setTransmitting,
    getTrackSettings,
    getIceDiagnostics,
    disconnect,
  };

  return {
    connection,
    setTransmitting,
    getTrackSettings,
    getIceDiagnostics,
    disconnect,
  };
}

describe("PocSpeaker page", () => {
  it("stays idle with zero token fetch or media calls before user clicks Enable Mic", () => {
    const connectSpeaker = vi.fn();
    const fetchImpl = vi.fn();

    render(<PocSpeaker connectSpeaker={connectSpeaker} fetchImpl={fetchImpl} />);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(connectSpeaker).not.toHaveBeenCalled();
    expect(screen.getByTestId("speaker-phase").textContent).toBe("IDLE");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /HOLD TO TALK/i }).disabled).toBe(
      true
    );
  });

  it("arms muted track on Enable Mic, toggles transmit on hold/release, renders diagnostics, and cleans up on unmount", async () => {
    const mockConn = createMockSpeakerConnection();
    const connectSpeaker = vi.fn(async (options: ConnectSpeakerPublisherOptions) => {
      options.onConnectionStateChanged?.("connected");
      await Promise.resolve();
      return mockConn.connection;
    });

    const fetchImpl = vi.fn(async () => {
      await Promise.resolve();
      return new Response(
        JSON.stringify({
          livekitUrl: "wss://demo.livekit.cloud",
          token: "speaker-jwt-token",
          expiresAt: "2026-12-19T15:03:00.000Z",
          roomName: "micrelay-poc",
          identity: "phone-1.abcd1234",
          role: "speaker",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const wakeLockRelease = vi.fn().mockRejectedValue(new Error("already released"));
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: {
        request: vi.fn().mockResolvedValue({ release: wakeLockRelease }),
      },
    });

    const { unmount } = render(
      <PocSpeaker
        connectSpeaker={connectSpeaker}
        fetchImpl={fetchImpl}
        statsPollIntervalMs={60_000}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Enable Mic (Arm)" }));

    await waitFor(() => {
      expect(screen.getByTestId("speaker-phase").textContent).toBe("ARMED_MUTED");
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/v1/poc/token",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          role: "speaker",
          roomName: "micrelay-poc",
          identity: "phone-1",
        }),
      })
    );
    expect(screen.getByTestId("track-settings").textContent).toContain("sampleRate: 48000");

    await waitFor(() => {
      expect(screen.getByTestId("ice-diagnostics").textContent).toContain("localCandidate: relay");
      expect(screen.getByTestId("ice-diagnostics").textContent).toContain("72 ms");
    });

    const pttButton = screen.getByRole("button", { name: /HOLD TO TALK/i });
    fireEvent.pointerDown(pttButton, { pointerId: 1, pointerType: "touch", button: 0 });
    expect(mockConn.setTransmitting).toHaveBeenNthCalledWith(1, true);
    expect(screen.getByTestId("speaker-phase").textContent).toBe("TRANSMITTING");

    fireEvent.pointerUp(pttButton, { pointerId: 1, pointerType: "touch", button: 0 });
    expect(mockConn.setTransmitting).toHaveBeenNthCalledWith(2, false);
    expect(screen.getByTestId("speaker-phase").textContent).toBe("ARMED_MUTED");

    unmount();
    await waitFor(() => {
      expect(mockConn.disconnect).toHaveBeenCalledTimes(1);
      expect(wakeLockRelease).toHaveBeenCalledTimes(1);
    });
  });

  it("shows browser mic permission recovery instructions on NotAllowedError", async () => {
    const deniedError = new Error("Permission denied");
    deniedError.name = "NotAllowedError";

    const connectSpeaker = vi.fn().mockRejectedValue(deniedError);
    const fetchImpl = vi.fn(async () => {
      await Promise.resolve();
      return new Response(
        JSON.stringify({
          livekitUrl: "wss://demo.livekit.cloud",
          token: "speaker-jwt-token",
          expiresAt: "2026-12-19T15:03:00.000Z",
          roomName: "micrelay-poc",
          identity: "phone-1.abcd1234",
          role: "speaker",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    render(<PocSpeaker connectSpeaker={connectSpeaker} fetchImpl={fetchImpl} />);

    fireEvent.click(screen.getByRole("button", { name: "Enable Mic (Arm)" }));

    await waitFor(() => {
      expect(screen.getByTestId("speaker-phase").textContent).toBe("ERROR");
    });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Browser microphone permission was denied");
    expect(alert.textContent).toContain("Recovery:");
  });
});
