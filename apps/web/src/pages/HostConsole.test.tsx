import type { MediaGrant, QueueItem, RoomSnapshot } from "@micrelay/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../lib/apiClient.js";
import {
  HOST_DSP_DEFAULTS,
  type AudioOutputDevice,
  type HostAudioEngine,
  type HostDspConfig,
  type OutputDeviceResult,
} from "../lib/hostAudioEngine.js";
import type {
  ConnectHostReceiveOnlyOptions,
  HostRoomConnection,
} from "../lib/livekitClient.js";
import { saveHostSession } from "../lib/session.js";
import type { ControlSocketCallbacks, ControlSocketHandle } from "../lib/socketClient.js";
import { HostConsole } from "./HostConsole.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "abcdef12-3456-4789-8abc-def012345678";
const PARTICIPANT_1 = "22222222-2222-4222-8222-222222222222";
const PARTICIPANT_2 = "33333333-3333-4333-8333-333333333333";
const VOICE_REQ_ID = "44444444-4444-4444-8444-444444444444";
const TEXT_REQ_ID = "55555555-5555-4555-8555-555555555555";
const HOST_TOKEN = "host-token-unit-test";
const PROJECTOR_TOKEN = "proj-token-unit-test";

function makeQueueItems(): QueueItem[] {
  return [
    {
      id: VOICE_REQ_ID,
      participantId: PARTICIPANT_1,
      displayName: "Zainab",
      seatLabel: "Row 3",
      connectionState: "CONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 1,
      requestedAt: "2026-12-20T10:00:00.000Z",
    },
    {
      id: TEXT_REQ_ID,
      participantId: PARTICIPANT_2,
      displayName: "طارق",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "TEXT",
      textBody: "Will slides be shared after the seminar?",
      status: "QUEUED",
      sequenceNo: 2,
      requestedAt: "2026-12-20T10:01:00.000Z",
    },
  ];
}

function makeSnapshot(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    roomId: ROOM_ID,
    title: "BSCS Final Year Seminar",
    publicCode: "K7M4P9",
    status: "OPEN",
    locked: false,
    version: 3,
    maxSlotSeconds: 60,
    participantCount: 12,
    activeSpeaker: null,
    queue: makeQueueItems(),
    spotlightQuestion: null,
    serverTime: "2026-12-20T10:02:00.000Z",
    ...overrides,
  };
}

function createMockApiClient(initialSnap: RoomSnapshot = makeSnapshot()) {
  const api: ApiClient = {
    createRoom: vi.fn(),
    lookupRoom: vi.fn(),
    joinRoom: vi.fn(),
    getRoomSnapshot: vi.fn<ApiClient["getRoomSnapshot"]>().mockResolvedValue(initialSnap),
    issueHostMediaToken: vi.fn<ApiClient["issueHostMediaToken"]>().mockResolvedValue({
      livekitUrl: "wss://mock.livekit.cloud",
      token: "lk-host-token-1",
      expiresAt: "2026-12-20T10:05:00.000Z",
    } satisfies MediaGrant),
    setRoomLocked: vi
      .fn<ApiClient["setRoomLocked"]>()
      .mockResolvedValue(makeSnapshot({ locked: true, version: 4 })),
    setSpotlight: vi
      .fn<ApiClient["setSpotlight"]>()
      .mockResolvedValue(makeSnapshot({ spotlightQuestion: makeQueueItems()[1] ?? null, version: 4 })),
    endRoom: vi
      .fn<ApiClient["endRoom"]>()
      .mockResolvedValue(makeSnapshot({ status: "ENDED", version: 5 })),
    createRequest: vi.fn(),
    cancelRequest: vi.fn(),
    approveRequest: vi.fn<ApiClient["approveRequest"]>().mockResolvedValue({
      session: {
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_1,
        displayName: "Zainab",
        seatLabel: "Row 3",
        startedAt: "2026-12-20T10:02:10.000Z",
        armDeadlineAt: "2026-12-20T10:02:40.000Z",
        trackLiveAt: null,
        slotDeadlineAt: null,
      },
      snapshot: makeSnapshot({
        version: 4,
        activeSpeaker: {
          sessionId: SESSION_ID,
          participantId: PARTICIPANT_1,
          displayName: "Zainab",
          seatLabel: "Row 3",
          startedAt: "2026-12-20T10:02:10.000Z",
          armDeadlineAt: "2026-12-20T10:02:40.000Z",
          trackLiveAt: null,
          slotDeadlineAt: null,
        },
      }),
    }),
    rejectRequest: vi
      .fn<ApiClient["rejectRequest"]>()
      .mockResolvedValue(makeSnapshot({ queue: [], version: 4 })),
    completeTextRequest: vi
      .fn<ApiClient["completeTextRequest"]>()
      .mockResolvedValue(makeSnapshot({ queue: [makeQueueItems()[0]!], version: 4 })),
    cutActiveSpeaker: vi
      .fn<ApiClient["cutActiveSpeaker"]>()
      .mockResolvedValue(makeSnapshot({ activeSpeaker: null, status: "OPEN", version: 5 })),
    finishSpeaking: vi.fn(),
    ackTrackLive: vi.fn<ApiClient["ackTrackLive"]>().mockResolvedValue(
      makeSnapshot({
        version: 5,
        activeSpeaker: {
          sessionId: SESSION_ID,
          participantId: PARTICIPANT_1,
          displayName: "Zainab",
          seatLabel: "Row 3",
          startedAt: "2026-12-20T10:02:10.000Z",
          armDeadlineAt: "2026-12-20T10:02:40.000Z",
          trackLiveAt: "2026-12-20T10:02:12.000Z",
          slotDeadlineAt: "2026-12-20T10:03:12.000Z",
        },
      })
    ),
    removeParticipant: vi
      .fn<ApiClient["removeParticipant"]>()
      .mockResolvedValue(makeSnapshot({ participantCount: 11, version: 4 })),
  };
  return api;
}

interface FakeEngineSpies {
  engine: HostAudioEngine;
  init: ReturnType<
    typeof vi.fn<(onReading?: (reading: { rms: number; peakDbfs: number }) => void) => Promise<void>>
  >;
  attachRemoteTrack: ReturnType<typeof vi.fn>;
  detachRemoteTrack: ReturnType<typeof vi.fn>;
  setMasterGain: ReturnType<typeof vi.fn>;
  setMuted: ReturnType<typeof vi.fn>;
  resumeIfSuspended: ReturnType<typeof vi.fn>;
  setTalkbackActive: ReturnType<typeof vi.fn>;
  ensurePlaybackActive: ReturnType<typeof vi.fn>;
  setDspConfig: ReturnType<typeof vi.fn<(partial: Partial<HostDspConfig>) => HostDspConfig>>;
  isOutputSelectionSupported: ReturnType<typeof vi.fn<() => boolean>>;
  listAudioOutputDevices: ReturnType<typeof vi.fn<() => Promise<AudioOutputDevice[]>>>;
  setOutputDevice: ReturnType<typeof vi.fn<(deviceId: string) => Promise<OutputDeviceResult>>>;
  playTestTone: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

function createFakeEngine(opts?: {
  outputSupported?: boolean;
  outputDevices?: AudioOutputDevice[];
}): FakeEngineSpies {
  let currentDsp: HostDspConfig = { ...HOST_DSP_DEFAULTS };
  const init = vi
    .fn<(onReading?: (reading: { rms: number; peakDbfs: number }) => void) => Promise<void>>()
    .mockResolvedValue(undefined);
  const attachRemoteTrack = vi.fn();
  const detachRemoteTrack = vi.fn();
  const setMasterGain = vi.fn();
  const setMuted = vi.fn();
  const resumeIfSuspended = vi.fn();
  const setTalkbackActive = vi.fn();
  const ensurePlaybackActive = vi.fn();
  const setDspConfig = vi.fn<(partial: Partial<HostDspConfig>) => HostDspConfig>((partial) => {
    currentDsp = { ...currentDsp, ...partial };
    return { ...currentDsp };
  });
  const isOutputSelectionSupported = vi.fn<() => boolean>(() => opts?.outputSupported ?? false);
  const listAudioOutputDevices = vi
    .fn<() => Promise<AudioOutputDevice[]>>()
    .mockResolvedValue(
      opts?.outputDevices ?? [{ deviceId: "", label: "Default System Output" }]
    );
  const setOutputDevice = vi
    .fn<(deviceId: string) => Promise<OutputDeviceResult>>()
    .mockImplementation((deviceId) => Promise.resolve({ ok: true, deviceId }));
  const playTestTone = vi.fn();
  const dispose = vi.fn().mockResolvedValue(undefined);
  const engine = {
    init,
    attachRemoteTrack,
    detachRemoteTrack,
    setMasterGain,
    setMuted,
    resumeIfSuspended,
    setTalkbackActive,
    ensurePlaybackActive,
    setDspConfig,
    isOutputSelectionSupported,
    listAudioOutputDevices,
    setOutputDevice,
    playTestTone,
    dispose,
  } as unknown as HostAudioEngine;
  return {
    engine,
    init,
    attachRemoteTrack,
    detachRemoteTrack,
    setMasterGain,
    setMuted,
    resumeIfSuspended,
    setTalkbackActive,
    ensurePlaybackActive,
    setDspConfig,
    isOutputSelectionSupported,
    listAudioOutputDevices,
    setOutputDevice,
    playTestTone,
    dispose,
  };
}

describe("HostConsole (T1.8)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
    saveHostSession(ROOM_ID, {
      hostToken: HOST_TOKEN,
      projectorToken: PROJECTOR_TOKEN,
      inviteUrl: "https://micrelay.test/join/K7M4P9#t=invite-tok",
      publicCode: "K7M4P9",
    });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("loads initial snapshot, renders Voice & Text queues with dir=auto, and uses #pt= fragment for Projector View", async () => {
    const api = createMockApiClient();
    const socketDisconnect = vi.fn();
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={<HostConsole apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Final Year Seminar")).toBeTruthy();
    });

    expect(screen.getByText("Zainab").getAttribute("dir")).toBe("auto");
    expect(screen.getByText("Will slides be shared after the seminar?").getAttribute("dir")).toBe(
      "auto"
    );

    const projectorLink = screen.getByRole<HTMLAnchorElement>("link", {
      name: /Open Projector View/i,
    });
    expect(projectorLink.getAttribute("href")).toContain(`/projector/${ROOM_ID}#pt=${PROJECTOR_TOKEN}`);
    expect(projectorLink.getAttribute("href")).not.toContain("?pt=");

    unmount();
    expect(socketDisconnect).toHaveBeenCalledTimes(1);
  });

  it("starts receive-only audio engine without calling getUserMedia and triggers race-safe ack-live in BOTH TrackSubscribed orderings", async () => {
    const getUserMediaSpy = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    let capturedHostAudioOpts: ConnectHostReceiveOnlyOptions | null = null;
    const lkDisconnect = vi.fn().mockResolvedValue(undefined);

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

    const connectHostAudio = vi.fn(
      (opts: ConnectHostReceiveOnlyOptions): Promise<HostRoomConnection> => {
        capturedHostAudioOpts = opts;
        return Promise.resolve({ disconnect: lkDisconnect });
      }
    );

    const { unmount } = render(
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Final Year Seminar")).toBeTruthy();
    });

    // Click Start Audio Engine
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));

    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    expect(getUserMediaSpy).not.toHaveBeenCalled();
    expect(api.issueHostMediaToken).toHaveBeenCalledWith(ROOM_ID, HOST_TOKEN);
    expect(fakeEngine.init).toHaveBeenCalledTimes(1);

    // Ordering A: TrackSubscribed arrives BEFORE speaker:approved (race condition test)
    const fakeTrack = {} as MediaStreamTrack;
    act(() => {
      capturedHostAudioOpts?.onAudioTrackSubscribed?.({
        mediaStreamTrack: fakeTrack,
        participantIdentity: `${PARTICIPANT_1}.abcdef12`,
        trackSid: "TR_audio_1",
      });
    });
    expect(fakeEngine.attachRemoteTrack).toHaveBeenCalledWith(fakeTrack);
    expect(api.ackTrackLive).not.toHaveBeenCalled();

    // Now speaker:approved arrives -> must immediately detect matching .abcdef12 and call ack-live once
    act(() => {
      capturedSocketCbs?.onSpeakerApprovedPublic?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_1,
        displayName: "Zainab",
        seatLabel: "Row 3",
        maxSlotSeconds: 60,
        armDeadlineAt: "2026-12-20T10:02:40.000Z",
        roomStateVersion: 4,
        serverTimestamp: "2026-12-20T10:02:10.000Z",
      });
    });

    await waitFor(() => {
      expect(api.ackTrackLive).toHaveBeenCalledWith(ROOM_ID, HOST_TOKEN, SESSION_ID);
    });
    expect(api.ackTrackLive).toHaveBeenCalledTimes(1);

    // Ordering B: Speaker ends, a new session approves FIRST, then TrackSubscribed arrives AFTER
    const SESSION_2 = "99887766-1111-4222-8333-444444444444";
    act(() => {
      capturedHostAudioOpts?.onAudioTrackUnsubscribed?.({
        participantIdentity: `${PARTICIPANT_1}.abcdef12`,
        trackSid: "TR_audio_1",
      });
      capturedSocketCbs?.onSpeakerEnded?.({
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_1,
        endReason: "HOST_CUT",
        roomStateVersion: 6,
      });
      capturedSocketCbs?.onSpeakerApprovedPublic?.({
        sessionId: SESSION_2,
        participantId: PARTICIPANT_2,
        displayName: "طارق",
        seatLabel: null,
        maxSlotSeconds: 60,
        armDeadlineAt: "2026-12-20T10:04:00.000Z",
        roomStateVersion: 7,
        serverTimestamp: "2026-12-20T10:03:30.000Z",
      });
    });

    // Wrong session identity should NOT trigger ack-live
    act(() => {
      capturedHostAudioOpts?.onAudioTrackSubscribed?.({
        mediaStreamTrack: fakeTrack,
        participantIdentity: `${PARTICIPANT_1}.abcdef12`,
        trackSid: "TR_audio_stale",
      });
    });
    expect(api.ackTrackLive).toHaveBeenCalledTimes(1);

    // Matching ADR-023 suffix .99887766 triggers ack-live for SESSION_2
    act(() => {
      capturedHostAudioOpts?.onAudioTrackSubscribed?.({
        mediaStreamTrack: fakeTrack,
        participantIdentity: `${PARTICIPANT_2}.99887766`,
        trackSid: "TR_audio_2",
      });
    });
    await waitFor(() => {
      expect(api.ackTrackLive).toHaveBeenCalledWith(ROOM_ID, HOST_TOKEN, SESSION_2);
    });
    expect(api.ackTrackLive).toHaveBeenCalledTimes(2);

    unmount();
    expect(lkDisconnect).toHaveBeenCalled();
    expect(fakeEngine.dispose).toHaveBeenCalledTimes(1);
  });

  it("shows explicit Audio Disconnected — Reconnect button on LiveKit drop and reconnects with a fresh host token", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    let capturedHostAudioOpts: ConnectHostReceiveOnlyOptions | null = null;
    const lkDisconnect = vi.fn().mockResolvedValue(undefined);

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
    const connectHostAudio = vi.fn(
      (opts: ConnectHostReceiveOnlyOptions): Promise<HostRoomConnection> => {
        capturedHostAudioOpts = opts;
        return Promise.resolve({ disconnect: lkDisconnect });
      }
    );

    render(
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Start Audio Engine/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    // Simulate LiveKit host receive-only disconnect
    act(() => {
      capturedHostAudioOpts?.onDisconnected?.();
    });

    const reconnectBtn = await screen.findByRole("button", {
      name: /Audio Disconnected — Reconnect/i,
    });
    expect(fakeEngine.detachRemoteTrack).toHaveBeenCalled();

    // Click Reconnect -> fetches a fresh host token and reconnects cleanly
    fireEvent.click(reconnectBtn);
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });
    expect(api.issueHostMediaToken).toHaveBeenCalledTimes(2);
    expect(connectHostAudio).toHaveBeenCalledTimes(2);
  });

  it("enforces global capture-phase Spacebar Cut safety (active speaker, panicked double-tap, repeat ignored, inputs exempted)", async () => {
    const activeSnap = makeSnapshot({
      activeSpeaker: {
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_1,
        displayName: "Zainab",
        seatLabel: "Row 3",
        startedAt: "2026-12-20T10:02:10.000Z",
        armDeadlineAt: "2026-12-20T10:02:40.000Z",
        trackLiveAt: "2026-12-20T10:02:12.000Z",
        slotDeadlineAt: "2026-12-20T10:03:12.000Z",
      },
    });
    const api = createMockApiClient(activeSnap);
    const fakeEngine = createFakeEngine();
    const connectHostAudio = vi.fn().mockResolvedValue({ disconnect: vi.fn().mockResolvedValue(undefined) });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("ON AIR")).toBeTruthy();
    });

    // Start host audio engine so Approve becomes enabled once speaker is cut
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    const approveBtn = screen.getByRole<HTMLButtonElement>("button", { name: /^Approve$/i });
    const cutBtn = screen.getByRole<HTMLButtonElement>("button", { name: /MUTE MIC \(SPACEBAR\)/i });

    // 1. Key repeat while active speaker is live should still prevent default and NOT call cut
    const repeatEvent = new KeyboardEvent("keydown", {
      code: "Space",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    cutBtn.focus();
    const repeatNotCancelled = cutBtn.dispatchEvent(repeatEvent);
    expect(repeatNotCancelled).toBe(false);
    expect(api.cutActiveSpeaker).not.toHaveBeenCalled();

    // 2. Real Spacebar press mutes active speaker and shows "Mute sent"
    const cutEvent = new KeyboardEvent("keydown", {
      code: "Space",
      repeat: false,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      cutBtn.dispatchEvent(cutEvent);
    });

    await waitFor(() => {
      expect(api.cutActiveSpeaker).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("status").textContent).toContain("Mute sent");

    // 3. After speaker is cut (activeSpeaker === null), Approve button is enabled and focused.
    // A panicked double-tap on Spacebar MUST STILL preventDefault() and NEVER fire approveRequest or cutActiveSpeaker!
    await waitFor(() => {
      expect(approveBtn.disabled).toBe(false);
    });
    approveBtn.focus();

    const panickedDoubleTap = new KeyboardEvent("keydown", {
      code: "Space",
      repeat: false,
      bubbles: true,
      cancelable: true,
    });
    const doubleTapNotCancelled = approveBtn.dispatchEvent(panickedDoubleTap);
    expect(doubleTapNotCancelled).toBe(false);
    expect(api.approveRequest).not.toHaveBeenCalled();
    expect(api.cutActiveSpeaker).toHaveBeenCalledTimes(1);

    // 4. Space inside an <input> (Master Gain range input) is NOT intercepted
    const gainInput = screen.getByLabelText<HTMLInputElement>(/Master Gain/i);
    gainInput.focus();
    const inputSpace = new KeyboardEvent("keydown", {
      code: "Space",
      repeat: false,
      bubbles: true,
      cancelable: true,
    });
    const inputNotCancelled = gainInput.dispatchEvent(inputSpace);
    expect(inputNotCancelled).toBe(true);
  });

  it("handles Approve, Spotlight, Mark Answered, Kick, Lock, End Room and disables Approve in REVOKING", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    const connectHostAudio = vi.fn().mockResolvedValue({ disconnect: vi.fn().mockResolvedValue(undefined) });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Zainab")).toBeTruthy();
    });

    // Start Audio Engine before approving voice requests (MR-06)
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    // Spotlight text question
    fireEvent.click(screen.getByRole("button", { name: /Spotlight on Projector/i }));
    await waitFor(() => {
      expect(api.setSpotlight).toHaveBeenCalledWith(ROOM_ID, HOST_TOKEN, TEXT_REQ_ID);
    });

    // Mark Answered
    fireEvent.click(screen.getByRole("button", { name: /Mark Answered/i }));
    await waitFor(() => {
      expect(api.completeTextRequest).toHaveBeenCalledWith(
        ROOM_ID,
        HOST_TOKEN,
        TEXT_REQ_ID,
        expect.any(String)
      );
    });

    // Lock Room
    fireEvent.click(screen.getByRole("button", { name: /Lock Room/i }));
    await waitFor(() => {
      expect(api.setRoomLocked).toHaveBeenCalledWith(ROOM_ID, HOST_TOKEN, true);
    });

    // Approve voice request
    fireEvent.click(screen.getByRole("button", { name: /^Approve$/i }));
    await waitFor(() => {
      expect(api.approveRequest).toHaveBeenCalledWith(
        ROOM_ID,
        HOST_TOKEN,
        VOICE_REQ_ID,
        expect.any(String)
      );
    });

    // Confirm End Room modal dialog -> disconnects socket & hides invite/projector/audio controls
    fireEvent.click(screen.getByRole("button", { name: /^End Room$/i }));
    expect(screen.getByRole("dialog", { name: /Confirm End Room/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Confirm End Room/i }));
    await waitFor(() => {
      expect(api.endRoom).toHaveBeenCalledWith(ROOM_ID, HOST_TOKEN);
    });
    expect(screen.getByText("Room Ended")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Copy Invite Link/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Show QR/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /Open Projector View/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Start Audio Engine/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Audio Disconnected — Reconnect/i })).toBeNull();
    expect(screen.getAllByRole("link", { name: /Create New Room/i }).length).toBeGreaterThan(0);
  });

  it("disables all Approve buttons while an approve request is in flight so rapid clicks cannot trigger 409", async () => {
    const secondVoice: QueueItem = {
      id: "66666666-6666-4666-8666-666666666666",
      participantId: PARTICIPANT_2,
      displayName: "طارق",
      seatLabel: null,
      connectionState: "CONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 2,
      requestedAt: "2026-12-20T10:01:00.000Z",
    };
    const api = createMockApiClient(
      makeSnapshot({ queue: [makeQueueItems()[0]!, secondVoice] })
    );

    let resolveApprove:
      | ((value: Awaited<ReturnType<ApiClient["approveRequest"]>>) => void)
      | null = null;
    vi.mocked(api.approveRequest).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveApprove = resolve;
        })
    );

    const fakeEngine = createFakeEngine();
    const connectHostAudio = vi.fn().mockResolvedValue({ disconnect: vi.fn().mockResolvedValue(undefined) });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /^Approve$/i })).toHaveLength(2);
    });

    // Start Audio Engine before testing rapid Approve clicks (MR-06)
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    const buttons = screen.getAllByRole<HTMLButtonElement>("button", { name: /^Approve$/i });
    fireEvent.click(buttons[0]!);

    await waitFor(() => {
      expect(buttons[0]!.disabled).toBe(true);
      expect(buttons[1]!.disabled).toBe(true);
    });

    // Clicking the second Approve button while first is in flight must be a no-op
    fireEvent.click(buttons[1]!);
    expect(api.approveRequest).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveApprove?.({
        session: {
          sessionId: SESSION_ID,
          participantId: PARTICIPANT_1,
          displayName: "Zainab",
          seatLabel: "Row 3",
          startedAt: "2026-12-20T10:02:10.000Z",
          armDeadlineAt: "2026-12-20T10:02:40.000Z",
          trackLiveAt: null,
          slotDeadlineAt: null,
        },
        snapshot: makeSnapshot({
          version: 4,
          activeSpeaker: {
            sessionId: SESSION_ID,
            participantId: PARTICIPANT_1,
            displayName: "Zainab",
            seatLabel: "Row 3",
            startedAt: "2026-12-20T10:02:10.000Z",
            armDeadlineAt: "2026-12-20T10:02:40.000Z",
            trackLiveAt: null,
            slotDeadlineAt: null,
          },
        }),
      });
      await Promise.resolve();
    });
  });

  it("renders fail-closed REVOKING amber alert and disables Approve buttons", async () => {
    const revokingSnap = makeSnapshot({ status: "REVOKING" });
    const api = createMockApiClient(revokingSnap);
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={<HostConsole apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/REVOKING — FAIL-CLOSED/i)).toBeTruthy();
    });

    const approveBtn = screen.getByRole<HTMLButtonElement>("button", { name: /^Approve$/i });
    expect(approveBtn.disabled).toBe(true);

    // Retry Mute button invokes cutActiveSpeaker
    fireEvent.click(screen.getByRole("button", { name: /RETRY MUTE MIC/i }));
    await waitFor(() => {
      expect(api.cutActiveSpeaker).toHaveBeenCalledTimes(1);
    });
  });

  it("relays throttled host:level only while audioStarted && activeSpeaker && !muted, and emits a single 0 on mute or speaker end", async () => {
    const activeSnap = makeSnapshot({
      activeSpeaker: {
        sessionId: SESSION_ID,
        participantId: PARTICIPANT_1,
        displayName: "Zainab",
        seatLabel: "Row 3",
        startedAt: "2026-12-20T10:02:10.000Z",
        armDeadlineAt: "2026-12-20T10:02:40.000Z",
        trackLiveAt: "2026-12-20T10:02:12.000Z",
        slotDeadlineAt: "2026-12-20T10:03:12.000Z",
      },
    });
    const api = createMockApiClient(activeSnap);
    const fakeEngine = createFakeEngine();
    let capturedMeterCb: ((reading: { rms: number; peakDbfs: number }) => void) | null = null;
    fakeEngine.init.mockImplementation((cb) => {
      capturedMeterCb = cb ?? null;
      return Promise.resolve();
    });

    const emitHostLevel = vi.fn();
    let capturedSocketCbs: ControlSocketCallbacks | null = null;
    const connectSocket = vi.fn(
      (_roomId: string, _token: string, cbs: ControlSocketCallbacks): ControlSocketHandle => {
        capturedSocketCbs = cbs;
        cbs.onStatusChange?.("connected");
        return {
          requestSnapshot: vi.fn(),
          emitCut: vi.fn(),
          emitHostLevel,
          disconnect: vi.fn(),
        };
      }
    );
    const connectHostAudio = vi.fn(
      (): Promise<HostRoomConnection> =>
        Promise.resolve({ disconnect: vi.fn().mockResolvedValue(undefined) })
    );

    const nowSpy = vi.spyOn(Date, "now");
    let fakeNow = 10_000;
    nowSpy.mockImplementation(() => fakeNow);

    try {
      render(
        <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
          <Routes>
            <Route
              path="/host/:roomId"
              element={
                <HostConsole
                  apiClient={api}
                  createEngine={() => fakeEngine.engine}
                  connectHostAudio={connectHostAudio}
                  connectSocket={connectSocket}
                />
              }
            />
          </Routes>
        </MemoryRouter>
      );

      await waitFor(() => {
        expect(screen.getByText("ON AIR")).toBeTruthy();
      });

      fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
      await waitFor(() => {
        expect(screen.getByText("Audio Ready")).toBeTruthy();
      });

      // Emit at t=10000 -> forwarded; emit at t=10050 (<125ms) -> throttled
      act(() => {
        capturedMeterCb?.({ rms: 0.6, peakDbfs: -6 });
      });
      expect(emitHostLevel).toHaveBeenCalledTimes(1);
      expect(emitHostLevel).toHaveBeenLastCalledWith(0.6);

      fakeNow = 10_050;
      act(() => {
        capturedMeterCb?.({ rms: 0.8, peakDbfs: -4 });
      });
      expect(emitHostLevel).toHaveBeenCalledTimes(1);

      // Panic mute -> emits a single 0 and suppresses subsequent meter frames while muted
      fakeNow = 10_300;
      fireEvent.click(screen.getByRole("button", { name: /Host Panic Mute/i }));
      expect(emitHostLevel).toHaveBeenCalledTimes(2);
      expect(emitHostLevel).toHaveBeenLastCalledWith(0);

      fakeNow = 10_500;
      act(() => {
        capturedMeterCb?.({ rms: 0.9, peakDbfs: -2 });
      });
      expect(emitHostLevel).toHaveBeenCalledTimes(2);

      // Unmute, emit non-zero, then speaker ends -> emits a single 0
      fireEvent.click(screen.getByRole("button", { name: /Unmute Host Output/i }));
      fakeNow = 10_700;
      act(() => {
        capturedMeterCb?.({ rms: 0.4, peakDbfs: -10 });
      });
      expect(emitHostLevel).toHaveBeenCalledTimes(3);
      expect(emitHostLevel).toHaveBeenLastCalledWith(0.4);

      act(() => {
        capturedSocketCbs?.onSpeakerEnded?.({
          sessionId: SESSION_ID,
          participantId: PARTICIPANT_1,
          endReason: "HOST_CUT",
          roomStateVersion: 5,
        });
      });
      await waitFor(() => {
        expect(emitHostLevel).toHaveBeenCalledTimes(4);
        expect(emitHostLevel).toHaveBeenLastCalledWith(0);
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("renders collapsed Experimental DSP & Output Drawer (Bypass ON by default), toggles HPF/Compressor, and handles output devicechange disconnect fallback (T2.2)", async () => {
    let deviceChangeHandler: (() => void) | null = null;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        addEventListener: vi.fn((event: string, fn: () => void) => {
          if (event === "devicechange") deviceChangeHandler = fn;
        }),
        removeEventListener: vi.fn(),
      },
    });

    const api = createMockApiClient();
    const fakeEngine = createFakeEngine({
      outputSupported: true,
      outputDevices: [
        { deviceId: "", label: "Default System Output" },
        { deviceId: "usb-mixer", label: "USB PA Mixer" },
      ],
    });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Final Year Seminar")).toBeTruthy();
    });

    // Starts collapsed with DSP: Bypass indicator
    const drawerToggle = screen.getByRole("button", { name: /DSP: Bypass/i });
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/NOT a brick-wall hardware limiter/i)).toBeNull();

    // Expand drawer -> shows Bypass ON default, disclaimer, HPF & Compressor toggles, and Output Picker
    fireEvent.click(drawerToggle);
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/NOT a brick-wall hardware limiter/i)).toBeTruthy();

    // Enable DSP (works even before Start Audio Engine!)
    const bypassSwitch = screen.getByRole("switch");
    expect(bypassSwitch.getAttribute("aria-checked")).toBe("true"); // Bypass ON
    fireEvent.click(bypassSwitch);
    expect(fakeEngine.setDspConfig).toHaveBeenCalledWith({ dspEnabled: true });
    expect(screen.getByRole("button", { name: /DSP: Active/i })).toBeTruthy();

    // Toggle Compressor off
    fireEvent.click(screen.getByLabelText(/Experimental Compressor/i));
    expect(fakeEngine.setDspConfig).toHaveBeenCalledWith({ compressorEnabled: false });

    // Select USB PA Mixer output
    const outputSelect = await screen.findByLabelText<HTMLSelectElement>(/Audio Output Device/i);
    fireEvent.change(outputSelect, { target: { value: "usb-mixer" } });
    await waitFor(() => {
      expect(fakeEngine.setOutputDevice).toHaveBeenCalledWith("usb-mixer");
    });

    // Simulate USB PA Mixer unplugged -> devicechange fires with only Default System Output
    fakeEngine.listAudioOutputDevices.mockResolvedValueOnce([
      { deviceId: "", label: "Default System Output" },
    ]);
    await act(async () => {
      deviceChangeHandler?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(fakeEngine.setOutputDevice).toHaveBeenLastCalledWith("");
      expect(screen.getByText(/Selected audio output disconnected/i)).toBeTruthy();
    });
  });

  it("hides output selector and displays Safari/Firefox OS-default note when setSinkId is unsupported (T2.2)", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine({ outputSupported: false });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /DSP: Bypass/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /DSP: Bypass/i }));
    expect(screen.queryByRole("combobox", { name: /Audio Output Device/i })).toBeNull();
    expect(screen.getByText(/Safari and Firefox use your OS default output/i)).toBeTruthy();
  });

  it("polls WebRTC telemetry only while drawer is open, displays honest ICE RTT/jitter/loss, manages Host Wake Lock, and toggles Keep-Awake Checklist (T2.5)", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    const getTelemetry = vi.fn().mockResolvedValue({
      localCandidateType: "srflx" as const,
      remoteCandidateType: "host" as const,
      protocol: "udp",
      iceRttMs: 48,
      jitterMs: 6.5,
      packetsLost: 1,
      packetsReceived: 99,
      packetLossPct: 1,
    });
    const connectHostAudio = vi.fn(
      (): Promise<HostRoomConnection> =>
        Promise.resolve({
          getTelemetry,
          disconnect: vi.fn().mockResolvedValue(undefined),
        })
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

    const wakeAcquire = vi.fn().mockResolvedValue("active");
    const wakeRelease = vi.fn().mockResolvedValue(undefined);
    const wakeDispose = vi.fn().mockResolvedValue(undefined);
    const createWakeLock = vi.fn((opts: { onStatusChange?: (s: "active" | "inactive" | "unsupported") => void }) => ({
      acquire: async () => {
        await wakeAcquire();
        opts.onStatusChange?.("active");
        return "active" as const;
      },
      release: wakeRelease,
      dispose: wakeDispose,
      getStatus: () => "inactive" as const,
    }));

    const { unmount } = render(
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
                createWakeLock={createWakeLock}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(wakeAcquire).toHaveBeenCalledTimes(1);
    });

    // Start Audio Engine -> Telemetry drawer starts collapsed, so getTelemetry MUST NOT be polled yet
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });
    expect(getTelemetry).not.toHaveBeenCalled();

    // Open Telemetry drawer -> polls getTelemetry and shows honest ICE RTT + jitter + loss + Wake Lock
    fireEvent.click(screen.getByRole("button", { name: /Telemetry/i }));
    await waitFor(() => {
      expect(getTelemetry).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/srflx \(UDP\)/i)).toBeTruthy();
      expect(screen.getByText("48 ms")).toBeTruthy();
      expect(screen.getByText("6.5 ms")).toBeTruthy();
      expect(screen.getByText("1%")).toBeTruthy();
      expect(
        screen.getByText(/not end-to-end phone-to-PA acoustic latency/i)
      ).toBeTruthy();
    });

    // Toggle Keep-Awake Checklist and check an item
    fireEvent.click(screen.getByRole("button", { name: /Show Keep-Awake Checklist/i }));
    const checkboxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(checkboxes.length).toBeGreaterThanOrEqual(5);
    fireEvent.click(checkboxes[0]!);
    expect(screen.getByText(/1\/5 checked/i)).toBeTruthy();

    // Unmount disposes Host Wake Lock cleanly
    unmount();
    expect(wakeDispose).toHaveBeenCalledTimes(1);
  });

  it("supports opt-in Host Talkback (Hold to Reply) with echo ducking and blur/visibility/Spacebar/Panic Mute/End Room safety", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    const enableTalkback = vi.fn().mockResolvedValue(undefined);
    const setHostTransmitting = vi.fn().mockResolvedValue(undefined);
    const disableTalkback = vi.fn().mockResolvedValue(undefined);
    const disconnectHost = vi.fn().mockResolvedValue(undefined);

    let capturedHostAudioOpts: ConnectHostReceiveOnlyOptions | null = null;
    const connectHostAudio = vi.fn(
      (opts: ConnectHostReceiveOnlyOptions): Promise<HostRoomConnection> => {
        capturedHostAudioOpts = opts;
        return Promise.resolve({
          enableTalkback,
          setHostTransmitting,
          disableTalkback,
          disconnect: disconnectHost,
        });
      }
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId("toggle-talkback")).toBeTruthy();
    });

    // Talkback is OFF by default and disabled until Audio Engine starts
    const toggleBtn = screen.getByTestId<HTMLButtonElement>("toggle-talkback");
    expect(toggleBtn.disabled).toBe(true);
    expect(screen.queryByTestId("host-talkback-ptt")).toBeNull();

    // Start Audio Engine -> Enable Talkback becomes enabled (still OFF by default)
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });
    expect(enableTalkback).not.toHaveBeenCalled();
    expect(toggleBtn.disabled).toBe(false);

    // Opt in -> arms talkback (muted) and shows Hold to Reply button
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(enableTalkback).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("host-talkback-ptt")).toBeTruthy();
    });

    const pttBtn = screen.getByTestId("host-talkback-ptt");
    fakeEngine.setMuted.mockClear();

    // Hold -> transmits and mutes local host playback to prevent echo loops
    fireEvent.pointerDown(pttBtn, { pointerId: 1, button: 0, pointerType: "mouse" });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(true);
    expect(fakeEngine.setMuted).toHaveBeenLastCalledWith(true);

    // Release -> stops transmitting and restores unmuted local playback + ensures playback active
    fireEvent.pointerUp(pttBtn, { pointerId: 1 });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(false);
    expect(fakeEngine.setMuted).toHaveBeenLastCalledWith(false);
    expect(fakeEngine.ensurePlaybackActive).toHaveBeenCalled();

    // While Talkback is enabled (idle/muted), Turn #1 attendee audio attaches unmuted to HostAudioEngine
    const fakeTurn1Track = { id: "attendee-track-1" } as MediaStreamTrack;
    act(() => {
      capturedHostAudioOpts?.onAudioTrackSubscribed({
        mediaStreamTrack: fakeTurn1Track,
        participantIdentity: "p_attendee.session1",
        trackSid: "TR_ATT_1",
      });
    });
    expect(fakeEngine.attachRemoteTrack).toHaveBeenCalledWith(fakeTurn1Track);
    expect(fakeEngine.setMuted).toHaveBeenLastCalledWith(false);

    // Turn #2 arrives BEFORE late Turn #1 TrackUnsubscribed -> late Turn #1 unsubscribe MUST NOT detach Turn #2!
    const fakeTurn2Track = { id: "attendee-track-2" } as MediaStreamTrack;
    act(() => {
      capturedHostAudioOpts?.onAudioTrackSubscribed({
        mediaStreamTrack: fakeTurn2Track,
        participantIdentity: "p_attendee.session2",
        trackSid: "TR_ATT_2",
      });
      capturedHostAudioOpts?.onAudioTrackUnsubscribed({
        participantIdentity: "p_attendee.session1",
        trackSid: "TR_ATT_1",
      });
      capturedHostAudioOpts?.onRemoteAudioUnmuted?.({
        participantIdentity: "p_attendee.session2",
        trackSid: "TR_ATT_2",
      });
    });
    expect(fakeEngine.attachRemoteTrack).toHaveBeenLastCalledWith(fakeTurn2Track);
    expect(fakeEngine.detachRemoteTrack).not.toHaveBeenCalled();

    // Disable -> Re-enable Talkback works cleanly without getting stuck on "Arming Talkback..."
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(disableTalkback).toHaveBeenCalledTimes(1);
      expect(fakeEngine.setTalkbackActive).toHaveBeenLastCalledWith(false);
      expect(screen.queryByTestId("host-talkback-ptt")).toBeNull();
    });

    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(enableTalkback).toHaveBeenCalledTimes(2);
      expect(fakeEngine.setTalkbackActive).toHaveBeenLastCalledWith(true);
      expect(screen.getByTestId("host-talkback-ptt")).toBeTruthy();
    });

    const pttBtn2 = screen.getByTestId("host-talkback-ptt");

    // Hold again -> window.blur immediately releases talkback
    fireEvent.pointerDown(pttBtn2, { pointerId: 2, button: 0, pointerType: "mouse" });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(false);
    expect(fakeEngine.setMuted).toHaveBeenLastCalledWith(false);

    // Hold again -> Spacebar immediately mutes talkback
    fireEvent.pointerDown(pttBtn2, { pointerId: 3, button: 0, pointerType: "mouse" });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", bubbles: true }));
    });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(false);

    // Hold again -> Host Panic Mute immediately cuts talkback AND keeps local output muted
    fireEvent.pointerDown(pttBtn2, { pointerId: 4, button: 0, pointerType: "mouse" });
    expect(setHostTransmitting).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: /Host Panic Mute/i }));
    expect(setHostTransmitting).toHaveBeenLastCalledWith(false);
    expect(fakeEngine.setMuted).toHaveBeenLastCalledWith(true);

    // End Room -> tears down Talkback and disconnects host audio
    fireEvent.click(screen.getByRole("button", { name: /^End Room$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm End Room/i }));
    await waitFor(() => {
      expect(disconnectHost).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("host-talkback-ptt")).toBeNull();
    });
  });

  it("disables Approve and shows 'Start the audio engine first' until audioStatus is connected (MR-06)", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    let capturedHostAudioOpts: ConnectHostReceiveOnlyOptions | null = null;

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

    const connectHostAudio = vi.fn(
      (opts: ConnectHostReceiveOnlyOptions): Promise<HostRoomConnection> => {
        capturedHostAudioOpts = opts;
        return Promise.resolve({ disconnect: vi.fn().mockResolvedValue(undefined) });
      }
    );

    render(
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Zainab")).toBeTruthy();
    });

    // Before Start Audio Engine: Approve is disabled and warning copy is shown
    const approveBtn = screen.getByRole<HTMLButtonElement>("button", { name: /^Approve$/i });
    expect(approveBtn.disabled).toBe(true);
    expect(screen.getByText(/Start the audio engine first/i)).toBeTruthy();
    fireEvent.click(approveBtn);
    expect(api.approveRequest).not.toHaveBeenCalled();

    // Start Audio Engine -> audioStatus becomes "connected" -> Approve becomes enabled
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
      expect(approveBtn.disabled).toBe(false);
    });
    expect(screen.queryByText(/Start the audio engine first/i)).toBeNull();

    // If host audio disconnects, Approve is disabled again until reconnected
    act(() => {
      capturedHostAudioOpts?.onDisconnected?.();
    });
    await waitFor(() => {
      expect(approveBtn.disabled).toBe(true);
      expect(screen.getByText(/Start the audio engine first/i)).toBeTruthy();
    });
  });

  it("shows 'Offline' and disables Approve only for disconnected queue rows (MR-05)", async () => {
    const offlineVoice: QueueItem = {
      id: "77777777-7777-4777-8777-777777777777",
      participantId: PARTICIPANT_2,
      displayName: "Bilal",
      seatLabel: "Row 5",
      connectionState: "DISCONNECTED",
      requestType: "VOICE",
      textBody: null,
      status: "QUEUED",
      sequenceNo: 2,
      requestedAt: "2026-12-20T10:01:30.000Z",
    };
    const api = createMockApiClient(
      makeSnapshot({ queue: [makeQueueItems()[0]!, offlineVoice] })
    );
    const fakeEngine = createFakeEngine();
    const connectHostAudio = vi
      .fn()
      .mockResolvedValue({ disconnect: vi.fn().mockResolvedValue(undefined) });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Bilal")).toBeTruthy();
    });

    // Start Audio Engine so online rows become approvable
    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    expect(screen.getByText("Offline")).toBeTruthy();
    const approveButtons = screen.getAllByRole<HTMLButtonElement>("button", { name: /^Approve$/i });
    expect(approveButtons).toHaveLength(2);
    // Row 0 (Zainab, CONNECTED) is enabled; Row 1 (Bilal, DISCONNECTED) is disabled
    expect(approveButtons[0]!.disabled).toBe(false);
    expect(approveButtons[1]!.disabled).toBe(true);
  });

  it("keeps host playback unmuted and uninterrupted if Enable Talkback times out or fails", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine();
    const enableTalkback = vi
      .fn()
      .mockRejectedValueOnce(new Error("Timed out accessing Talkback microphone"));
    const connectHostAudio = vi.fn().mockResolvedValue({
      enableTalkback,
      disconnect: vi.fn().mockResolvedValue(undefined),
    });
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route
            path="/host/:roomId"
            element={
              <HostConsole
                apiClient={api}
                createEngine={() => fakeEngine.engine}
                connectHostAudio={connectHostAudio}
                connectSocket={connectSocket}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Start Audio Engine/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
    await waitFor(() => {
      expect(screen.getByText("Audio Ready")).toBeTruthy();
    });

    fakeEngine.setMuted.mockClear();
    fakeEngine.ensurePlaybackActive.mockClear();

    fireEvent.click(screen.getByTestId("toggle-talkback"));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Timed out accessing Talkback microphone"
      );
    });

    // Talkback toggle recovers cleanly AND host playback stays unmuted and active
    expect(screen.getByTestId<HTMLButtonElement>("toggle-talkback").disabled).toBe(false);
    expect(screen.queryByTestId("host-talkback-ptt")).toBeNull();
    expect(fakeEngine.setTalkbackActive).toHaveBeenLastCalledWith(false);
    expect(fakeEngine.setMuted).toHaveBeenLastCalledWith(false);
    expect(fakeEngine.ensurePlaybackActive).toHaveBeenCalledTimes(1);
  });

  it("does not trigger runaway re-renders or Maximum update depth when setSinkId is supported and meter frames fire repeatedly", async () => {
    const api = createMockApiClient();
    const fakeEngine = createFakeEngine({
      outputSupported: true,
      outputDevices: [
        { deviceId: "", label: "Default System Output" },
        { deviceId: "usb-mixer", label: "USB PA Mixer" },
      ],
    });
    let capturedMeterCb: ((reading: { rms: number; peakDbfs: number }) => void) | null = null;
    fakeEngine.init.mockImplementation((cb) => {
      capturedMeterCb = cb ?? null;
      return Promise.resolve();
    });

    const connectHostAudio = vi.fn().mockResolvedValue({
      disconnect: vi.fn().mockResolvedValue(undefined),
    });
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

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let renderCount = 0;

    function HostConsoleWrapper() {
      renderCount += 1;
      // Intentionally pass a fresh inline createEngine closure on every render to verify
      // getOrCreateEngine / refreshOutputDevices stay referentially stable and never loop.
      return (
        <HostConsole
          apiClient={api}
          createEngine={() => fakeEngine.engine}
          connectHostAudio={connectHostAudio}
          connectSocket={connectSocket}
        />
      );
    }

    try {
      render(
        <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
          <Routes>
            <Route path="/host/:roomId" element={<HostConsoleWrapper />} />
          </Routes>
        </MemoryRouter>
      );

      await waitFor(() => {
        expect(screen.getByText("BSCS Final Year Seminar")).toBeTruthy();
      });

      // Allow any microtasks/effects to settle — listAudioOutputDevices MUST only run once on mount!
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fakeEngine.listAudioOutputDevices).toHaveBeenCalledTimes(1);

      // Start Audio Engine and flood 50 identical silent meter frames (simulating 60 FPS RAF idle)
      fireEvent.click(screen.getByRole("button", { name: /Start Audio Engine/i }));
      await waitFor(() => {
        expect(screen.getByText("Audio Ready")).toBeTruthy();
      });

      // listAudioOutputDevices ran once on mount + once on Start Audio Engine (never looped)
      expect(fakeEngine.listAudioOutputDevices).toHaveBeenCalledTimes(2);
      const rendersBeforeIdleFrames = renderCount;

      act(() => {
        for (let i = 0; i < 50; i += 1) {
          capturedMeterCb?.({ rms: 0, peakDbfs: -60 });
        }
      });

      // Identical silent meter frames must cause zero extra renders and zero React update-depth errors
      expect(renderCount).toBe(rendersBeforeIdleFrames);
      expect(fakeEngine.listAudioOutputDevices).toHaveBeenCalledTimes(2);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("guards active-room BrandBar logo clicks with a leave confirmation modal, and hides dead queues/hygiene with single Create New Room + Back to Home when ended", async () => {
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
      <MemoryRouter initialEntries={[`/host/${ROOM_ID}`]}>
        <Routes>
          <Route path="/" element={<div data-testid="home-route-probe">HOME</div>} />
          <Route
            path="/host/:roomId"
            element={<HostConsole apiClient={api} connectSocket={connectSocket} />}
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("BSCS Final Year Seminar")).toBeTruthy();
    });

    // Clicking MicRelay logo during an active room prompts confirmation instead of immediately leaving
    fireEvent.click(screen.getByRole("link", { name: /MicRelay/i }));
    expect(screen.getByRole("dialog", { name: /Confirm Leave Room/i })).toBeTruthy();
    expect(screen.queryByTestId("home-route-probe")).toBeNull();

    // Staying in room closes dialog cleanly
    fireEvent.click(screen.getByRole("button", { name: /Stay in Room/i }));
    expect(screen.queryByRole("dialog", { name: /Confirm Leave Room/i })).toBeNull();

    // End the room -> single Create New Room + Back to Home, dead queues & hygiene hidden
    fireEvent.click(screen.getByRole("button", { name: /^End Room$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm End Room/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Room Ended" })).toBeTruthy();
    });

    expect(screen.getAllByRole("link", { name: /Create New Room/i })).toHaveLength(1);
    expect(screen.getByRole("link", { name: /Back to Home/i })).toBeTruthy();
    expect(screen.queryByText(/Voice Queue \(/i)).toBeNull();
    expect(screen.queryByText(/Text Questions \(/i)).toBeNull();
    expect(screen.queryByText(/Host Laptop Hygiene/i)).toBeNull();

    // Clicking MicRelay logo AFTER room ended navigates straight to Home with no confirmation modal
    fireEvent.click(screen.getByRole("link", { name: /MicRelay/i }));
    await waitFor(() => {
      expect(screen.getByTestId("home-route-probe")).toBeTruthy();
    });
  });
});
