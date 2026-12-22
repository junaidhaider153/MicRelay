import type { QueueItem, RoomSnapshot } from "@micrelay/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../lib/apiClient.js";
import { projectorStorageKey } from "../lib/session.js";
import type { ControlSocketCallbacks, ControlSocketHandle } from "../lib/socketClient.js";
import { ProjectorView } from "./ProjectorView.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "abcdef12-3456-4789-8abc-def012345678";
const PARTICIPANT_ID = "22222222-2222-4222-8222-222222222222";
const TEXT_REQ_ID = "55555555-5555-4555-8555-555555555555";
const PROJECTOR_TOKEN = "proj-jwt-unit-test";

function makeSnapshot(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    roomId: ROOM_ID,
    title: "BSCS Auditorium Q&A",
    publicCode: "K7M4P9",
    status: "OPEN",
    locked: false,
    version: 2,
    maxSlotSeconds: 60,
    participantCount: 42,
    activeSpeaker: null,
    queue: [],
    spotlightQuestion: null,
    serverTime: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

function createMockApiClient(initialSnap: RoomSnapshot = makeSnapshot()): ApiClient {
  return {
    createRoom: vi.fn(),
    lookupRoom: vi.fn(),
    joinRoom: vi.fn(),
    getRoomSnapshot: vi.fn<ApiClient["getRoomSnapshot"]>().mockResolvedValue(initialSnap),
    issueHostMediaToken: vi.fn(),
    setRoomLocked: vi.fn(),
    setSpotlight: vi.fn(),
    endRoom: vi.fn(),
    createRequest: vi.fn(),
    cancelRequest: vi.fn(),
    approveRequest: vi.fn(),
    rejectRequest: vi.fn(),
    completeTextRequest: vi.fn(),
    cutActiveSpeaker: vi.fn(),
    finishSpeaking: vi.fn(),
    ackTrackLive: vi.fn(),
    removeParticipant: vi.fn(),
  };
}

describe("ProjectorView (T2.3)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.history.replaceState(null, "", `/projector/${ROOM_ID}#pt=${PROJECTOR_TOKEN}`);
  });

  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("moves #pt= token to sessionStorage, strips hash, renders Idle QR/code/3-step hint, and never touches getUserMedia", async () => {
    const getUserMediaSpy = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    const api = createMockApiClient();
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        cbs.onStatusChange?.("connected");
        return {
          requestSnapshot: vi.fn(),
          emitCut: vi.fn(),
          emitHostLevel: vi.fn(),
          disconnect: vi.fn(),
        };
      }
    );

    render(
      <MemoryRouter initialEntries={[`/projector/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/projector/:roomId"
            element={<ProjectorView apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    expect(window.location.hash).toBe("");
    expect(window.sessionStorage.getItem(projectorStorageKey(ROOM_ID))).toBe(PROJECTOR_TOKEN);

    await waitFor(() => {
      expect(screen.getByText("BSCS Auditorium Q&A")).toBeTruthy();
    });

    expect(screen.getByTestId("projector-short-code").textContent).toBe("K7M4P9");
    expect(screen.getByText(/42 joined/i)).toBeTruthy();
    expect(screen.getByText(/1\. Scan QR/i)).toBeTruthy();
    expect(screen.getByText(/2\. Raise Hand/i)).toBeTruthy();
    expect(screen.getByText(/3\. Hold to Speak/i)).toBeTruthy();
    expect(getUserMediaSpy).not.toHaveBeenCalled();
  });

  it("renders ON AIR banner with dir=auto, corner QR, numeric audio:level bar, and resets level immediately to 0 on speaker:ended & reconnect snapshot", async () => {
    const api = createMockApiClient();
    let capturedCbs: ControlSocketCallbacks | null = null;
    const socketDisconnect = vi.fn();
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedCbs = cbs;
        cbs.onStatusChange?.("connected");
        return {
          requestSnapshot: vi.fn(),
          emitCut: vi.fn(),
          emitHostLevel: vi.fn(),
          disconnect: socketDisconnect,
        };
      }
    );

    const { unmount } = render(
      <MemoryRouter initialEntries={[`/projector/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/projector/:roomId"
            element={
              <ProjectorView apiClient={api} connectSocket={connectSocket} levelDecayMs={10_000} />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Auditorium Q&A")).toBeTruthy();
      expect(capturedCbs).not.toBeNull();
    });

    // Speaker approved -> ON AIR card with Unicode dir=auto and compact corner QR
    act(() => {
      capturedCbs!.onSpeakerApprovedPublic?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        displayName: "طارق",
        seatLabel: "Row 5",
        maxSlotSeconds: 60,
        armDeadlineAt: "2026-12-20T10:01:00.000Z",
        roomStateVersion: 3,
        serverTimestamp: "2026-12-20T10:00:30.000Z",
      });
    });

    expect(screen.getByText("ON AIR")).toBeTruthy();
    expect(screen.getByText("طارق").getAttribute("dir")).toBe("auto");
    expect(screen.getByText("Row 5").getAttribute("dir")).toBe("auto");
    expect(screen.getByText(/Join Q&A/i)).toBeTruthy();

    // Numeric audio:level updates the meter bar
    act(() => {
      capturedCbs!.onAudioLevel?.(0.72);
    });
    expect(screen.getByRole("meter", { name: /Speaker audio level/i }).getAttribute("aria-valuenow")).toBe(
      "72"
    );

    // Speaker ends -> immediately resets audio level to 0 and returns to Idle
    act(() => {
      capturedCbs!.onSpeakerEnded?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        endReason: "HOST_CUT",
        roomStateVersion: 4,
      });
    });
    expect(screen.queryByText("ON AIR")).toBeNull();

    // Re-approve, raise level again, then reconnect snapshot with activeSpeaker=null -> immediately resets level to 0
    act(() => {
      capturedCbs!.onSpeakerApprovedPublic?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        displayName: "Zainab",
        seatLabel: null,
        maxSlotSeconds: 60,
        armDeadlineAt: "2026-12-20T10:02:00.000Z",
        roomStateVersion: 5,
        serverTimestamp: "2026-12-20T10:01:30.000Z",
      });
      capturedCbs!.onAudioLevel?.(0.65);
    });
    expect(screen.getByRole("meter", { name: /Speaker audio level/i }).getAttribute("aria-valuenow")).toBe(
      "65"
    );

    act(() => {
      capturedCbs!.onSnapshot?.(makeSnapshot({ version: 6, activeSpeaker: null }));
    });
    expect(screen.queryByText("ON AIR")).toBeNull();

    // Re-approve a third time -> meter MUST start cleanly at 0 (no stale 65% carried over)
    act(() => {
      capturedCbs!.onSpeakerApprovedPublic?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        displayName: "Zainab",
        seatLabel: null,
        maxSlotSeconds: 60,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        roomStateVersion: 7,
        serverTimestamp: "2026-12-20T10:02:30.000Z",
      });
    });
    expect(screen.getByRole("meter", { name: /Speaker audio level/i }).getAttribute("aria-valuenow")).toBe(
      "0"
    );

    // Unmount clears socket & any active decay timer cleanly
    act(() => {
      capturedCbs!.onAudioLevel?.(0.5);
    });
    unmount();
    expect(socketDisconnect).toHaveBeenCalledTimes(1);
  });

  it("displays and clears Text Spotlight overlay, handles best-effort Fullscreen toggle, and tears down cleanly on room:ended", async () => {
    const requestFullscreen = vi.fn().mockRejectedValue(new Error("Blocked by policy"));
    Object.defineProperty(document.documentElement, "requestFullscreen", {
      configurable: true,
      value: requestFullscreen,
    });

    const api = createMockApiClient();
    let capturedCbs: ControlSocketCallbacks | null = null;
    const socketDisconnect = vi.fn();
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedCbs = cbs;
        cbs.onStatusChange?.("connected");
        return {
          requestSnapshot: vi.fn(),
          emitCut: vi.fn(),
          emitHostLevel: vi.fn(),
          disconnect: socketDisconnect,
        };
      }
    );

    render(
      <MemoryRouter initialEntries={[`/projector/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/projector/:roomId"
            element={<ProjectorView apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Auditorium Q&A")).toBeTruthy();
      expect(capturedCbs).not.toBeNull();
    });

    // Best-effort fullscreen toggle should never crash if browser rejects
    fireEvent.click(screen.getByRole("button", { name: /Enter Fullscreen/i }));
    expect(requestFullscreen).toHaveBeenCalledTimes(1);

    // Spotlight text question
    const spotlightItem: QueueItem = {
      id: TEXT_REQ_ID,
      participantId: PARTICIPANT_ID,
      displayName: "Amina",
      seatLabel: "Row 1",
      connectionState: "CONNECTED",
      requestType: "TEXT",
      textBody: "How does WebRTC handle packet loss in auditoriums?",
      status: "QUEUED",
      sequenceNo: 1,
      requestedAt: "2026-12-20T10:00:10.000Z",
    };

    act(() => {
      capturedCbs!.onSpotlightUpdated?.(spotlightItem, 3);
    });

    const quote = screen.getByText(/How does WebRTC handle packet loss in auditoriums\?/i);
    expect(quote.getAttribute("dir")).toBe("auto");

    // Clear spotlight
    act(() => {
      capturedCbs!.onSpotlightUpdated?.(null, 4);
    });
    expect(screen.queryByText(/How does WebRTC handle packet loss in auditoriums\?/i)).toBeNull();

    // Room ended -> clears sessionStorage, disconnects socket, shows terminal screen
    act(() => {
      capturedCbs!.onRoomEnded?.(5);
    });

    await waitFor(() => {
      expect(screen.getByText("This room has ended")).toBeTruthy();
    });
    expect(window.sessionStorage.getItem(projectorStorageKey(ROOM_ID))).toBeNull();
    expect(socketDisconnect).toHaveBeenCalled();
  });

  it("updates waiting hands count from compact queue:position without receiving full queue:updated (MR-08)", async () => {
    const api = createMockApiClient(makeSnapshot({ version: 2, queue: [] }));
    let capturedCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedCbs = cbs;
        cbs.onStatusChange?.("connected");
        return {
          requestSnapshot: vi.fn(),
          emitCut: vi.fn(),
          emitHostLevel: vi.fn(),
          disconnect: vi.fn(),
        };
      }
    );

    render(
      <MemoryRouter initialEntries={[`/projector/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/projector/:roomId"
            element={<ProjectorView apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Auditorium Q&A")).toBeTruthy();
      expect(capturedCbs).not.toBeNull();
    });
    expect(screen.queryByText(/in queue/i)).toBeNull();

    act(() => {
      capturedCbs!.onQueuePosition?.({
        voiceRank: 0,
        totalVoiceQueued: 7,
        myRequests: [],
        roomStateVersion: 9,
      });
    });

    expect(screen.getByText(/7 in queue/i)).toBeTruthy();

    act(() => {
      capturedCbs!.onQueuePosition?.({
        voiceRank: 0,
        totalVoiceQueued: 0,
        myRequests: [],
        roomStateVersion: 10,
      });
    });

    expect(screen.queryByText(/in queue/i)).toBeNull();
  });
});
