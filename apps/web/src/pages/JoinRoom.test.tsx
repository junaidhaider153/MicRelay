import type { QueueItem, RoomLookupResponse, RoomSnapshot } from "@micrelay/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, type ApiClient } from "../lib/apiClient.js";
import type {
  AttendeeListenerConnection,
  ConnectAttendeeListenerOptions,
  ConnectSpeakerPublisherOptions,
  SpeakerRoomConnection,
} from "../lib/livekitClient.js";
import { loadParticipantSession, saveParticipantSession } from "../lib/session.js";
import type { ControlSocketCallbacks, ControlSocketHandle } from "../lib/socketClient.js";
import { JoinRoom } from "./JoinRoom.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const PARTICIPANT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PARTICIPANT_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_VOICE_REQ_ID = "44444444-4444-4444-8444-444444444444";
const MY_VOICE_REQ_ID = "55555555-5555-4555-8555-555555555555";
const MY_TEXT_REQ_ID = "66666666-6666-4666-8666-666666666666";
const SESSION_ID = "abcdef12-3456-4789-8abc-def012345678";
const PARTICIPANT_TOKEN = "participant-jwt-unit-test";

function makeLookup(overrides: Partial<RoomLookupResponse> = {}): RoomLookupResponse {
  return {
    roomId: ROOM_ID,
    title: "BSCS Final Year Seminar",
    publicCode: "K7M4P9",
    status: "OPEN",
    locked: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    roomId: ROOM_ID,
    title: "BSCS Final Year Seminar",
    publicCode: "K7M4P9",
    status: "OPEN",
    locked: false,
    version: 2,
    maxSlotSeconds: 60,
    participantCount: 8,
    activeSpeaker: null,
    queue: [],
    spotlightQuestion: null,
    serverTime: "2026-12-20T10:02:00.000Z",
    ...overrides,
  };
}

function createMockApiClient(
  lookup: RoomLookupResponse = makeLookup(),
  initialSnap: RoomSnapshot = makeSnapshot()
): ApiClient {
  return {
    createRoom: vi.fn(),
    lookupRoom: vi.fn<ApiClient["lookupRoom"]>().mockResolvedValue(lookup),
    joinRoom: vi.fn<ApiClient["joinRoom"]>().mockResolvedValue({
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      snapshot: initialSnap,
    }),
    getRoomSnapshot: vi.fn<ApiClient["getRoomSnapshot"]>().mockResolvedValue(initialSnap),
    issueHostMediaToken: vi.fn(),
    setRoomLocked: vi.fn(),
    setSpotlight: vi.fn(),
    endRoom: vi.fn(),
    createRequest: vi.fn<ApiClient["createRequest"]>(),
    cancelRequest: vi.fn<ApiClient["cancelRequest"]>().mockResolvedValue(initialSnap),
    approveRequest: vi.fn(),
    rejectRequest: vi.fn(),
    completeTextRequest: vi.fn(),
    cutActiveSpeaker: vi.fn(),
    finishSpeaking: vi
      .fn<ApiClient["finishSpeaking"]>()
      .mockResolvedValue(makeSnapshot({ activeSpeaker: null, version: 6 })),
    ackTrackLive: vi.fn(),
    removeParticipant: vi.fn(),
  };
}

function createMockSpeakerRoom() {
  const setTransmitting = vi.fn<(active: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const disconnect = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const room: SpeakerRoomConnection = {
    setTransmitting,
    getTrackSettings: () => ({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
    }),
    getIceDiagnostics: () =>
      Promise.resolve({
        localCandidateType: "srflx",
        remoteCandidateType: "host",
        protocol: "udp",
        currentRoundTripTimeMs: 42,
      }),
    disconnect,
  };
  return { room, setTransmitting, disconnect };
}

describe("JoinRoom mobile attendee view (T1.9)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("extracts and strips #t= invite token, joins with Unicode dir=auto, persists session, and never touches LiveKit on join", async () => {
    window.history.replaceState(null, "", "/join/k7m4p9#t=secret-invite-tok");

    const api = createMockApiClient();
    const connectSpeakerAudio = vi.fn<
      (options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>
    >();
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
      <MemoryRouter initialEntries={["/join/k7m4p9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    // Fragment must be stripped immediately on mount
    expect(window.location.hash).toBe("");

    await waitFor(() => {
      expect(screen.getByText("BSCS Final Year Seminar")).toBeTruthy();
    });
    expect(api.lookupRoom).toHaveBeenCalledWith("K7M4P9");

    const nameInput = screen.getByLabelText<HTMLInputElement>(/Display Name/i);
    const seatInput = screen.getByLabelText<HTMLInputElement>(/Seat \/ Row/i);
    expect(nameInput.getAttribute("dir")).toBe("auto");

    fireEvent.change(nameInput, { target: { value: "طارق" } });
    fireEvent.change(seatInput, { target: { value: "Row 4" } });
    fireEvent.click(screen.getByRole("button", { name: /Join Room/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
    });

    expect(api.joinRoom).toHaveBeenCalledWith(ROOM_ID, {
      inviteToken: "secret-invite-tok",
      publicCode: "K7M4P9",
      displayName: "طارق",
      seatLabel: "Row 4",
    });
    expect(loadParticipantSession(ROOM_ID)).toEqual({
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "طارق",
    });
    // Control-plane-only invariant: zero LiveKit connection on join
    expect(connectSpeakerAudio).not.toHaveBeenCalled();
  });

  it("restores returning attendee session directly, and clears stale 401 session back to Join Card", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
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

    const { unmount } = render(
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={<JoinRoom apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    // Skips Step 1 Join Card directly into Waiting Room
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Join Room/i })).toBeNull();
    unmount();

    // Now simulate stale 401 token -> clears localStorage and renders Step 1 Join Card
    const expiredApi = createMockApiClient();
    vi.mocked(expiredApi.getRoomSnapshot).mockRejectedValueOnce(
      new ApiClientError(401, "UNAUTHORIZED", "Expired token")
    );

    render(
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={<JoinRoom apiClient={expiredApi} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Join Room/i })).toBeTruthy();
    });
    expect(loadParticipantSession(ROOM_ID)).toBeNull();
  });

  it("shows stranded-turn recovery notice with Finish button if returning attendee reloads while activeSpeaker", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const activeSnap = makeSnapshot({
      activeSpeaker: {
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        displayName: "Zainab",
        seatLabel: null,
        startedAt: "2026-12-20T10:02:00.000Z",
        armDeadlineAt: "2026-12-20T10:02:30.000Z",
        trackLiveAt: "2026-12-20T10:02:05.000Z",
        slotDeadlineAt: "2026-12-20T10:03:05.000Z",
      },
    });
    const api = createMockApiClient(makeLookup(), activeSnap);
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={<JoinRoom apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/Page Reloaded Mid-Turn/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Finish Turn/i }));
    await waitFor(() => {
      expect(api.finishSpeaking).toHaveBeenCalledWith(ROOM_ID, PARTICIPANT_TOKEN, expect.any(String));
    });
  });

  it("computes live Voice queue rank (#2), supports Cancel Request, and submits Text Question with UUID idempotencyKey", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const otherVoice: QueueItem = {
      id: OTHER_VOICE_REQ_ID,
      participantId: OTHER_PARTICIPANT_ID,
      displayName: "Bilal",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 1,
      requestedAt: "2026-12-20T10:00:00.000Z",
    };
    const myVoice: QueueItem = {
      id: MY_VOICE_REQ_ID,
      participantId: PARTICIPANT_ID,
      displayName: "Zainab",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 2,
      requestedAt: "2026-12-20T10:01:00.000Z",
    };
    const myText: QueueItem = {
      id: MY_TEXT_REQ_ID,
      participantId: PARTICIPANT_ID,
      displayName: "Zainab",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "TEXT",
      textBody: "Are slides posted online?",
      status: "QUEUED",
      sequenceNo: 3,
      requestedAt: "2026-12-20T10:01:30.000Z",
    };

    const api = createMockApiClient(makeLookup(), makeSnapshot({ queue: [otherVoice] }));
    vi.mocked(api.createRequest)
      .mockResolvedValueOnce({
        request: myVoice,
        snapshot: makeSnapshot({ queue: [otherVoice, myVoice], version: 3 }),
      })
      .mockResolvedValueOnce({
        request: myText,
        snapshot: makeSnapshot({ queue: [otherVoice, myVoice, myText], version: 4 }),
      });
    vi.mocked(api.cancelRequest).mockResolvedValueOnce(
      makeSnapshot({ queue: [otherVoice, myText], version: 5 })
    );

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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={<JoinRoom apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
    });

    // Raise Hand -> Position #2 behind Bilal
    fireEvent.click(screen.getByRole("button", { name: /Raise Hand to Speak/i }));
    await waitFor(() => {
      expect(screen.getByTestId("queue-rank").textContent).toBe("In Queue — Position #2");
    });

    // Ask Text Question
    fireEvent.change(screen.getByLabelText(/Ask a Text Question/i), {
      target: { value: "Are slides posted online?" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send Question/i }));

    await waitFor(() => {
      expect(screen.getByText("Are slides posted online?")).toBeTruthy();
    });
    const textCall = vi.mocked(api.createRequest).mock.calls.at(-1);
    expect(textCall?.[0]).toBe(ROOM_ID);
    expect(textCall?.[1]).toBe(PARTICIPANT_TOKEN);
    expect(textCall?.[2].requestType).toBe("TEXT");
    expect(textCall?.[2].textBody).toBe("Are slides posted online?");
    expect(typeof textCall?.[2].idempotencyKey).toBe("string");
    expect(textCall?.[2].idempotencyKey.length).toBeGreaterThan(0);

    // Cancel Voice Request
    fireEvent.click(screen.getByRole("button", { name: /Cancel Request/i }));
    await waitFor(() => {
      expect(api.cancelRequest).toHaveBeenCalledWith(ROOM_ID, PARTICIPANT_TOKEN, MY_VOICE_REQ_ID);
    });
  });

  it("arms on ENABLE MIC (even if Wake Lock rejects), transmits while holding PTT, and disconnects cleanly on Finish", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    // Simulate Wake Lock rejection — must NEVER block ENABLE MIC
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(new Error("Low power mode")) },
    });

    const api = createMockApiClient();
    const mockSpeaker = createMockSpeakerRoom();
    const connectSpeakerAudio = vi
      .fn<(options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>>()
      .mockResolvedValue(mockSpeaker.room);

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    // Receive private speaker:grant -> shows ENABLE MIC without connecting to LiveKit yet
    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });

    expect(screen.getByText(/Host approved your turn/i)).toBeTruthy();
    expect(screen.getByText(/Allow browser microphone access/i)).toBeTruthy();
    expect(connectSpeakerAudio).not.toHaveBeenCalled();

    // Tap ENABLE MIC -> arms muted via connectSpeakerPublisher
    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));

    const pttBtn = await screen.findByRole("button", { name: /HOLD TO TALK/i });
    expect(connectSpeakerAudio).toHaveBeenCalledWith(
      expect.objectContaining({
        livekitUrl: "wss://mock.livekit.cloud",
        token: "lk-speaker-jwt",
      })
    );

    // Hold to Talk -> unmutes; Release -> mutes
    fireEvent.pointerDown(pttBtn, { pointerId: 1, pointerType: "touch" });
    expect(mockSpeaker.setTransmitting).toHaveBeenCalledWith(true);

    fireEvent.pointerUp(pttBtn, { pointerId: 1, pointerType: "touch" });
    expect(mockSpeaker.setTransmitting).toHaveBeenLastCalledWith(false);

    // Finish -> disconnects LiveKit immediately and calls POST /speaker/finish
    fireEvent.click(screen.getByRole("button", { name: /^Finish$/i }));
    await waitFor(() => {
      expect(mockSpeaker.disconnect).toHaveBeenCalledTimes(1);
      expect(api.finishSpeaking).toHaveBeenCalledWith(ROOM_ID, PARTICIPANT_TOKEN, expect.any(String));
    });
  });

  it("discards and disconnects a mid-flight connectSpeakerPublisher() if speaker:ended arrives before it resolves", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const api = createMockApiClient();
    const mockSpeaker = createMockSpeakerRoom();

    let resolveConnect: ((conn: SpeakerRoomConnection) => void) | null = null;
    const connectSpeakerAudio = vi.fn(
      () =>
        new Promise<SpeakerRoomConnection>((resolve) => {
          resolveConnect = resolve;
        })
    );

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));
    expect(screen.getByRole("button", { name: /CONNECTING MIC/i })).toBeTruthy();

    // Host cuts speaker BEFORE connectSpeakerPublisher resolves!
    act(() => {
      capturedSocketCbs!.onSpeakerEnded?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        endReason: "HOST_CUT",
        roomStateVersion: 5,
      });
    });

    // Now the stale connectSpeakerPublisher resolves -> must immediately disconnect & never enter ARMED
    await act(async () => {
      resolveConnect?.(mockSpeaker.room);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mockSpeaker.disconnect).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("button", { name: /HOLD TO TALK/i })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("host muted your mic");
  });

  it("clears participant session, disconnects media & socket, and shows terminal ended screen on room:ended", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const api = createMockApiClient();
    const mockSpeaker = createMockSpeakerRoom();
    const connectSpeakerAudio = vi
      .fn<(options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>>()
      .mockResolvedValue(mockSpeaker.room);

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const socketDisconnect = vi.fn();
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    // Arm speaker first
    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });
    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));
    await screen.findByRole("button", { name: /HOLD TO TALK/i });

    // Host ends room -> must clear storage, disconnect LiveKit & socket, and render terminal ended UI
    act(() => {
      capturedSocketCbs!.onRoomEnded?.(5);
    });

    await waitFor(() => {
      expect(screen.getByText(/This room has ended/i)).toBeTruthy();
    });
    expect(loadParticipantSession(ROOM_ID)).toBeNull();
    expect(mockSpeaker.disconnect).toHaveBeenCalledTimes(1);
    expect(socketDisconnect).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Join Room/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Raise Hand/i })).toBeNull();
  });

  it("displays Chrome/Safari mic-permission recovery modal on NotAllowedError and supports retry", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const api = createMockApiClient();
    const mockSpeaker = createMockSpeakerRoom();
    const deniedErr = new Error("Permission denied");
    deniedErr.name = "NotAllowedError";

    const connectSpeakerAudio = vi
      .fn<(options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>>()
      .mockRejectedValueOnce(deniedErr)
      .mockResolvedValueOnce(mockSpeaker.room);

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Microphone Permission Needed/i })).toBeTruthy();
    });
    expect(screen.getByText(/iPhone \(Safari\)/i)).toBeTruthy();
    expect(screen.getByText(/Android \(Chrome\)/i)).toBeTruthy();

    // Retry from modal succeeds and arms HoldToTalkButton
    fireEvent.click(screen.getByRole("button", { name: /Try Enable Mic Again/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /HOLD TO TALK/i })).toBeTruthy();
    });
  });

  it("tears down armed media and never restores stale APPROVED/SPEAKING when a reconnect snapshot shows activeSpeaker=null", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const api = createMockApiClient();
    const mockSpeaker = createMockSpeakerRoom();
    const connectSpeakerAudio = vi
      .fn<(options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>>()
      .mockResolvedValue(mockSpeaker.room);

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });
    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));
    await screen.findByRole("button", { name: /HOLD TO TALK/i });

    // Reconnect snapshot shows activeSpeaker=null -> must tear down armed media immediately
    act(() => {
      capturedSocketCbs!.onSnapshot?.(
        makeSnapshot({
          version: 7,
          activeSpeaker: null,
          queue: [],
        })
      );
    });

    await waitFor(() => {
      expect(mockSpeaker.disconnect).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: /HOLD TO TALK/i })).toBeNull();
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
    });
  });

  it("supports ?forceRelay=1&diag=1 without breaking #t= hash stripping, passes forceRelay to LiveKit, and clears ICE polling on mute/end (T3.2)", async () => {
    window.history.replaceState(
      null,
      "",
      "/join/K7M4P9?forceRelay=1&diag=1#t=relay-invite-tok"
    );

    const api = createMockApiClient();
    const mockSpeaker = createMockSpeakerRoom();
    const getIceDiagnostics = vi.fn().mockResolvedValue({
      localCandidateType: "relay" as const,
      remoteCandidateType: "host" as const,
      protocol: "tcp",
      currentRoundTripTimeMs: 95,
    });
    mockSpeaker.room.getIceDiagnostics = getIceDiagnostics;

    const connectSpeakerAudio = vi
      .fn<(options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>>()
      .mockResolvedValue(mockSpeaker.room);

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9?forceRelay=1&diag=1"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    // #t= stripped cleanly while ?forceRelay=1&diag=1 preserved
    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe("?forceRelay=1&diag=1");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Join Room/i })).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText(/Display Name/i), { target: { value: "Zainab" } });
    fireEvent.click(screen.getByRole("button", { name: /Join Room/i }));

    await waitFor(() => {
      expect(api.joinRoom).toHaveBeenCalledWith(ROOM_ID, {
        inviteToken: "relay-invite-tok",
        publicCode: "K7M4P9",
        displayName: "Zainab",
      });
      expect(capturedSocketCbs).not.toBeNull();
    });

    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));

    await waitFor(() => {
      expect(connectSpeakerAudio).toHaveBeenCalledWith(
        expect.objectContaining({ forceRelay: true })
      );
      const pill = screen.getByTestId("attendee-ice-pill");
      expect(pill.textContent).toContain("ICE: relay (TCP)");
      expect(pill.textContent).toContain("TURN/TLS Relay Only");
    });

    // Host mutes speaker -> diagnostic pill clears immediately
    act(() => {
      capturedSocketCbs!.onSpeakerEnded?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        endReason: "HOST_CUT",
        roomStateVersion: 5,
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("attendee-ice-pill")).toBeNull();
    });
  });

  it("supports opt-in Remote Host Audio with Host-is-speaking indicator, 1-tap autoplay unlock, zero-double-play speaker handoff, and clean teardown", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const events: string[] = [];
    const api = createMockApiClient();
    api.issueListenerMediaToken = vi.fn().mockResolvedValue({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-listener-jwt",
      expiresAt: "2026-12-20T10:15:00.000Z",
    });

    let listenerOpts: ConnectAttendeeListenerOptions | null = null;
    const unlockListenerAudio = vi.fn().mockResolvedValue(undefined);
    const disconnectListener = vi.fn().mockImplementation(async () => {
      events.push("listener:disconnect:start");
      await Promise.resolve();
      events.push("listener:disconnect:done");
    });
    const connectListenerAudio = vi.fn(
      (opts: ConnectAttendeeListenerOptions): Promise<AttendeeListenerConnection> => {
        listenerOpts = opts;
        events.push("listener:connect");
        return Promise.resolve({
          unlockHostAudio: unlockListenerAudio,
          disconnect: disconnectListener,
        });
      }
    );

    const mockSpeaker = createMockSpeakerRoom();
    let speakerOpts: ConnectSpeakerPublisherOptions | null = null;
    const connectSpeakerAudio = vi.fn(
      (opts: ConnectSpeakerPublisherOptions): Promise<SpeakerRoomConnection> => {
        speakerOpts = opts;
        events.push("speaker:connect");
        return Promise.resolve(mockSpeaker.room);
      }
    );

    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={
              <JoinRoom
                apiClient={api}
                connectSpeakerAudio={connectSpeakerAudio}
                connectListenerAudio={connectListenerAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId("toggle-remote-listen")).toBeTruthy();
    });

    // Remote listen is OFF by default (zero LiveKit connections on join/waiting)
    expect(connectListenerAudio).not.toHaveBeenCalled();

    // Opt into Remote Host Audio
    fireEvent.click(screen.getByTestId("toggle-remote-listen"));
    await waitFor(() => {
      expect(api.issueListenerMediaToken).toHaveBeenCalledWith(ROOM_ID, PARTICIPANT_TOKEN);
      expect(connectListenerAudio).toHaveBeenCalledTimes(1);
    });

    // Simulate Host Talkback speaking + browser autoplay block
    act(() => {
      listenerOpts?.onHostSpeakingChange?.(true);
      listenerOpts?.onAudioPlaybackBlocked?.(true);
    });
    expect(screen.getByTestId("host-speaking-indicator").textContent).toContain("Host is speaking");
    fireEvent.click(screen.getByTestId("unlock-host-audio"));
    expect(unlockListenerAudio).toHaveBeenCalledTimes(1);

    // Attendee gets approved and clicks ENABLE MIC -> MUST await listener.disconnect() BEFORE connectSpeakerAudio!
    act(() => {
      capturedSocketCbs!.onSpeakerGrantPrivate?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        maxSlotSeconds: 60,
        livekitToken: "lk-speaker-jwt",
        livekitUrl: "wss://mock.livekit.cloud",
        tokenExpiresAt: "2026-12-20T10:05:00.000Z",
        roomStateVersion: 4,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /^ENABLE MIC$/i }));
    await waitFor(() => {
      expect(connectSpeakerAudio).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: /HOLD TO TALK/i })).toBeTruthy();
    });

    expect(events).toEqual([
      "listener:connect",
      "listener:disconnect:start",
      "listener:disconnect:done",
      "speaker:connect",
    ]);

    // Mobile touchscreen hold on HOLD TO TALK transmits immediately after Remote Listener -> Speaker handoff
    const pttBtn = screen.getByRole("button", { name: /HOLD TO TALK/i });
    fireEvent.pointerDown(pttBtn, { pointerId: 9, pointerType: "touch", button: 0 });
    expect(mockSpeaker.setTransmitting).toHaveBeenLastCalledWith(true);
    fireEvent.pointerUp(pttBtn, { pointerId: 9, pointerType: "touch" });
    expect(mockSpeaker.setTransmitting).toHaveBeenLastCalledWith(false);

    // Host speaks while attendee is armed -> indicator displays; speaker:ended tears everything down cleanly
    act(() => {
      speakerOpts?.onHostSpeakingChange?.(true);
    });
    expect(screen.getByTestId("host-speaking-indicator").textContent).toContain("Host is speaking");

    act(() => {
      capturedSocketCbs!.onSpeakerEnded?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_ID,
        endReason: "HOST_CUT",
        roomStateVersion: 5,
      });
    });

    await waitFor(() => {
      expect(mockSpeaker.disconnect).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("host-speaking-indicator")).toBeNull();
      // Opt-in remote listener resumes automatically after speaker turn ends so attendee hears host's reply!
      expect(connectListenerAudio).toHaveBeenCalledTimes(2);
    });

    // Room ended -> permanently tears down listener too without reconnecting
    act(() => {
      capturedSocketCbs!.onRoomEnded?.(6);
    });
    await waitFor(() => {
      expect(disconnectListener).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/This room has ended/i)).toBeTruthy();
    });
  });

  it("updates attendee queue position and own requests from compact queue:position events without full queue:updated (MR-08)", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const myVoice: QueueItem = {
      id: MY_VOICE_REQ_ID,
      participantId: PARTICIPANT_ID,
      displayName: "Zainab",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 2,
      requestedAt: "2026-12-20T10:00:10.000Z",
    };

    const api = createMockApiClient(makeLookup(), makeSnapshot({ version: 2, queue: [] }));
    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={<JoinRoom apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    // Server sends compact queue:position placing Zainab at #2
    act(() => {
      capturedSocketCbs!.onQueuePosition?.({
        voiceRank: 2,
        totalVoiceQueued: 5,
        myRequests: [myVoice],
        roomStateVersion: 5,
      });
    });
    expect(screen.getByTestId("queue-rank").textContent).toBe("In Queue — Position #2");

    // Person ahead is approved -> server sends compact queue:position advancing Zainab to #1
    act(() => {
      capturedSocketCbs!.onQueuePosition?.({
        voiceRank: 1,
        totalVoiceQueued: 4,
        myRequests: [myVoice],
        roomStateVersion: 6,
      });
    });
    expect(screen.getByTestId("queue-rank").textContent).toBe("In Queue — Position #1");

    // Request rejected/cancelled -> server sends voiceRank=0, myRequests=[]
    act(() => {
      capturedSocketCbs!.onQueuePosition?.({
        voiceRank: 0,
        totalVoiceQueued: 3,
        myRequests: [],
        roomStateVersion: 7,
      });
    });
    expect(screen.queryByTestId("queue-rank")).toBeNull();
    expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
  });

  it("keeps the queue position after an unrelated room event (MS-02)", async () => {
    saveParticipantSession(ROOM_ID, {
      participantId: PARTICIPANT_ID,
      participantToken: PARTICIPANT_TOKEN,
      displayName: "Zainab",
    });

    const myVoice: QueueItem = {
      id: MY_VOICE_REQ_ID,
      participantId: PARTICIPANT_ID,
      displayName: "Zainab",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 2,
      requestedAt: "2026-12-20T10:00:10.000Z",
    };

    const api = createMockApiClient(makeLookup(), makeSnapshot({ version: 2, queue: [] }));
    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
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
      <MemoryRouter initialEntries={["/join/K7M4P9"]}>
        <Routes>
          <Route
            path="/join/:code"
            element={<JoinRoom apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Raise Hand to Speak/i })).toBeTruthy();
      expect(capturedSocketCbs).not.toBeNull();
    });

    // Server sends compact queue:position placing Zainab at #2
    act(() => {
      capturedSocketCbs!.onQueuePosition?.({
        voiceRank: 2,
        totalVoiceQueued: 5,
        myRequests: [myVoice],
        roomStateVersion: 5,
      });
    });
    expect(screen.getByTestId("queue-rank").textContent).toBe("In Queue — Position #2");

    // Unrelated room events bump snapshot.version -> must NOT drop compact queue position
    act(() => {
      capturedSocketCbs!.onRoomLocked?.(true, 6);
    });
    expect(screen.queryByTestId("queue-rank")?.textContent ?? "(hand lowered)").toBe(
      "In Queue — Position #2"
    );

    act(() => {
      capturedSocketCbs!.onSpotlightUpdated?.(null, 7);
    });
    expect(screen.queryByTestId("queue-rank")?.textContent ?? "(hand lowered)").toBe(
      "In Queue — Position #2"
    );

    act(() => {
      capturedSocketCbs!.onSpeakerApprovedPublic?.({
        sessionId: SESSION_ID,
        participantId: "33333333-3333-4333-8333-333333333333",
        displayName: "Bilal",
        seatLabel: null,
        maxSlotSeconds: 60,
        armDeadlineAt: "2026-12-20T10:03:00.000Z",
        roomStateVersion: 8,
        serverTimestamp: "2026-12-20T10:02:00.000Z",
      });
    });
    expect(screen.queryByTestId("queue-rank")?.textContent ?? "(hand lowered)").toBe(
      "In Queue — Position #2"
    );
  });
});
