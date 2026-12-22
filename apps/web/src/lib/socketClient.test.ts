import {
  ClientToServerEvents,
  ServerToClientEvents,
  type RoomSnapshot,
} from "@micrelay/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECONNECT_POLICY,
  connectControlSocket,
  reconcileSnapshot,
  shouldClearSpeakerSessionOnSnapshot,
  type ControlSocketOptions,
} from "./socketClient.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const PARTICIPANT_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_1 = "abcdef12-3456-4789-8abc-def012345678";
const SESSION_2 = "99887766-1111-4222-8333-444444444444";

function makeSnapshot(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    roomId: ROOM_ID,
    title: "Seminar Q&A",
    publicCode: "K7M4P9",
    status: "OPEN",
    locked: false,
    version: 3,
    maxSlotSeconds: 60,
    participantCount: 5,
    activeSpeaker: null,
    queue: [],
    spotlightQuestion: null,
    serverTime: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

type Listener = (...args: unknown[]) => void;

function createFakeSocket() {
  const socketListeners = new Map<string, Set<Listener>>();
  const managerListeners = new Map<string, Set<Listener>>();

  const emitLocal = (map: Map<string, Set<Listener>>, event: string, ...args: unknown[]) => {
    const set = map.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(...args);
    }
  };

  const fakeSocket = {
    connected: false,
    io: {
      opts: { reconnection: true },
      on: vi.fn((event: string, fn: Listener) => {
        if (!managerListeners.has(event)) managerListeners.set(event, new Set());
        managerListeners.get(event)!.add(fn);
      }),
    },
    on: vi.fn((event: string, fn: Listener) => {
      if (!socketListeners.has(event)) socketListeners.set(event, new Set());
      socketListeners.get(event)!.add(fn);
    }),
    emit: vi.fn(),
    connect: vi.fn(() => {
      fakeSocket.connected = true;
      emitLocal(socketListeners, "connect");
    }),
    disconnect: vi.fn(() => {
      fakeSocket.connected = false;
    }),
    removeAllListeners: vi.fn(() => {
      socketListeners.clear();
      managerListeners.clear();
    }),
  };

  let capturedOpts: Record<string, unknown> | undefined;
  const ioFactory = vi.fn((opts?: Record<string, unknown>) => {
    capturedOpts = opts;
    return fakeSocket;
  }) as unknown as NonNullable<ControlSocketOptions["ioFactory"]>;

  return {
    fakeSocket,
    ioFactory,
    getCapturedOpts: () => capturedOpts,
    trigger: (event: string, ...args: unknown[]) => emitLocal(socketListeners, event, ...args),
    triggerManager: (event: string, ...args: unknown[]) =>
      emitLocal(managerListeners, event, ...args),
  };
}

describe("socketClient reconnect & snapshot reconciliation (T2.1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("configures exponential backoff + jitter from policy and avoids burning queueBucket on normal connect/reconnect", () => {
    const fake = createFakeSocket();
    const statuses: string[] = [];
    const snapshots: RoomSnapshot[] = [];

    const handle = connectControlSocket(
      ROOM_ID,
      "jwt-token",
      {
        onStatusChange: (s) => statuses.push(s),
        onSnapshot: (snap) => snapshots.push(snap),
      },
      { ioFactory: fake.ioFactory, fallbackSnapshotDelayMs: 1_500 }
    );

    expect(fake.getCapturedOpts()).toMatchObject({
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: RECONNECT_POLICY.initialBackoffMs,
      reconnectionDelayMax: RECONNECT_POLICY.maxBackoffMs,
      randomizationFactor: RECONNECT_POLICY.jitterRatio,
      auth: { token: "jwt-token", roomId: ROOM_ID },
    });

    // Initial connect + automatic server snapshot -> zero client snapshot requests emitted
    fake.fakeSocket.connected = true;
    fake.trigger("connect");
    fake.trigger(ServerToClientEvents.ROOM_SNAPSHOT, {
      eventId: "11111111-1111-4111-8111-111111111112",
      roomId: ROOM_ID,
      roomStateVersion: 3,
      serverTimestamp: "2026-12-20T10:00:00.000Z",
      snapshot: makeSnapshot({ version: 3 }),
    });
    expect(fake.fakeSocket.emit).not.toHaveBeenCalled();

    // Simulate drop & reconnect where server pushes fresh snapshot within 500ms -> still zero redundant requests!
    fake.fakeSocket.connected = false;
    fake.trigger("disconnect");
    fake.triggerManager("reconnect_attempt");
    fake.fakeSocket.connected = true;
    fake.trigger("connect");

    vi.advanceTimersByTime(500);
    fake.trigger(ServerToClientEvents.ROOM_SNAPSHOT, {
      eventId: "11111111-1111-4111-8111-111111111113",
      roomId: ROOM_ID,
      roomStateVersion: 5,
      serverTimestamp: "2026-12-20T10:00:05.000Z",
      snapshot: makeSnapshot({ version: 5, locked: true }),
    });

    vi.advanceTimersByTime(2_000);
    expect(fake.fakeSocket.emit).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.version).toBe(5);
    expect(statuses).toContain("reconnecting");

    // Simulate second reconnect where NO server snapshot arrives -> fallback fires ONCE after 1500ms
    fake.fakeSocket.connected = false;
    fake.trigger("disconnect");
    fake.fakeSocket.connected = true;
    fake.trigger("connect");
    vi.advanceTimersByTime(1_500);
    expect(fake.fakeSocket.emit).toHaveBeenCalledTimes(1);
    expect(fake.fakeSocket.emit).toHaveBeenCalledWith(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, {
      roomId: ROOM_ID,
    });

    handle.disconnect();
  });

  it("requests snapshot once on roomStateVersion gap, drops stale lower-version frames, and handles browser online recovery", () => {
    const fake = createFakeSocket();
    const lockUpdates: boolean[] = [];

    const handle = connectControlSocket(
      ROOM_ID,
      "jwt-token",
      {
        onRoomLocked: (locked) => lockUpdates.push(locked),
      },
      { ioFactory: fake.ioFactory }
    );

    fake.fakeSocket.connected = true;
    fake.trigger("connect");
    fake.trigger(ServerToClientEvents.ROOM_SNAPSHOT, {
      eventId: "11111111-1111-4111-8111-111111111112",
      roomId: ROOM_ID,
      roomStateVersion: 4,
      serverTimestamp: "2026-12-20T10:00:00.000Z",
      snapshot: makeSnapshot({ version: 4 }),
    });

    // Stale lower-version frame (v2 < v4) is discarded
    fake.trigger(ServerToClientEvents.ROOM_LOCKED, {
      eventId: "11111111-1111-4111-8111-111111111113",
      roomId: ROOM_ID,
      roomStateVersion: 2,
      serverTimestamp: "2026-12-20T10:00:00.000Z",
      locked: true,
    });
    expect(lockUpdates).toEqual([]);

    // Version gap (v4 -> v7) triggers a SINGLE snapshot request even if v9 arrives right after
    fake.trigger(ServerToClientEvents.ROOM_LOCKED, {
      eventId: "11111111-1111-4111-8111-111111111114",
      roomId: ROOM_ID,
      roomStateVersion: 7,
      serverTimestamp: "2026-12-20T10:00:01.000Z",
      locked: true,
    });
    fake.trigger(ServerToClientEvents.ROOM_LOCKED, {
      eventId: "11111111-1111-4111-8111-111111111115",
      roomId: ROOM_ID,
      roomStateVersion: 9,
      serverTimestamp: "2026-12-20T10:00:02.000Z",
      locked: false,
    });
    expect(fake.fakeSocket.emit).toHaveBeenCalledTimes(1);
    expect(fake.fakeSocket.emit).toHaveBeenCalledWith(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, {
      roomId: ROOM_ID,
    });

    // Browser online event while connected triggers resync
    window.dispatchEvent(new Event("online"));
    expect(fake.fakeSocket.emit).toHaveBeenCalledTimes(2);

    handle.disconnect();

    // After disconnect, browser online event must NOT trigger reconnect or snapshot requests
    window.dispatchEvent(new Event("online"));
    expect(fake.fakeSocket.emit).toHaveBeenCalledTimes(2);
    expect(fake.fakeSocket.connect).not.toHaveBeenCalled();
  });

  it("inspects structured err.data.code on connect_error to permanently halt reconnection and fire onTerminalDisconnect", () => {
    const fake = createFakeSocket();
    const terminalCodes: string[] = [];

    const handle = connectControlSocket(
      ROOM_ID,
      "jwt-token",
      {
        onTerminalDisconnect: (code) => terminalCodes.push(code),
      },
      { ioFactory: fake.ioFactory }
    );

    // Non-terminal transport error keeps reconnection enabled
    fake.trigger("connect_error", new Error("xhr poll error"));
    expect(fake.fakeSocket.io.opts.reconnection).toBe(true);
    expect(terminalCodes).toEqual([]);

    // Structured terminal handshake error (even with arbitrary message text) stops reconnection
    const structuredErr = Object.assign(new Error("Handshake rejected"), {
      data: { code: "PARTICIPANT_REMOVED" },
    });
    fake.trigger("connect_error", structuredErr);

    expect(fake.fakeSocket.io.opts.reconnection).toBe(false);
    expect(fake.fakeSocket.disconnect).toHaveBeenCalled();
    expect(terminalCodes).toEqual(["PARTICIPANT_REMOVED"]);

    handle.disconnect();
  });

  it("reconcileSnapshot & shouldClearSpeakerSessionOnSnapshot never keep stale APPROVED/SPEAKING state", () => {
    const v5 = makeSnapshot({ version: 5 });
    const v3 = makeSnapshot({ version: 3 });
    const v6 = makeSnapshot({ version: 6, locked: true });
    const endedLowV = makeSnapshot({ version: 4, status: "ENDED" });

    expect(reconcileSnapshot(v5, v3)).toBe(v5);
    expect(reconcileSnapshot(v5, v6)).toBe(v6);
    expect(reconcileSnapshot(v5, endedLowV)).toBe(endedLowV);

    // Active speaker cleared on server -> must clear local speaker session
    expect(shouldClearSpeakerSessionOnSnapshot(v6, PARTICIPANT_ID, SESSION_1)).toBe(true);

    // Different sessionId for same participant -> must clear stale grant
    const otherSessionSnap = makeSnapshot({
      activeSpeaker: {
        sessionId: SESSION_2,
        participantId: PARTICIPANT_ID,
        displayName: "Zainab",
        seatLabel: null,
        startedAt: "2026-12-20T10:00:00.000Z",
        armDeadlineAt: "2026-12-20T10:00:30.000Z",
        trackLiveAt: null,
        slotDeadlineAt: null,
      },
    });
    expect(shouldClearSpeakerSessionOnSnapshot(otherSessionSnap, PARTICIPANT_ID, SESSION_1)).toBe(
      true
    );
    expect(shouldClearSpeakerSessionOnSnapshot(otherSessionSnap, PARTICIPANT_ID, SESSION_2)).toBe(
      false
    );
  });

  it("handles compact queue:position without triggering snapshot resync on coalesced version jumps (MR-08)", () => {
    const fake = createFakeSocket();
    const positions: Array<{ voiceRank: number; totalVoiceQueued: number; count: number }> = [];

    const handle = connectControlSocket(
      ROOM_ID,
      "jwt-token",
      {
        onQueuePosition: (pos) =>
          positions.push({
            voiceRank: pos.voiceRank,
            totalVoiceQueued: pos.totalVoiceQueued,
            count: pos.myRequests.length,
          }),
      },
      { ioFactory: fake.ioFactory, resyncOnVersionGap: false }
    );

    fake.fakeSocket.connected = true;
    fake.trigger("connect");
    fake.trigger(ServerToClientEvents.ROOM_SNAPSHOT, {
      eventId: "11111111-1111-4111-8111-111111111112",
      roomId: ROOM_ID,
      roomStateVersion: 4,
      serverTimestamp: "2026-12-20T10:00:00.000Z",
      snapshot: makeSnapshot({ version: 4 }),
    });

    // Version jumps from 4 -> 10 via coalesced compact queue:position -> MUST NOT request snapshot
    fake.trigger(ServerToClientEvents.QUEUE_POSITION, {
      eventId: "11111111-1111-4111-8111-111111111113",
      roomId: ROOM_ID,
      roomStateVersion: 10,
      serverTimestamp: "2026-12-20T10:00:01.000Z",
      voiceRank: 2,
      totalVoiceQueued: 12,
      myRequests: [],
    });

    // Stale lower-version queue:position (v8 < v10) is discarded
    fake.trigger(ServerToClientEvents.QUEUE_POSITION, {
      eventId: "11111111-1111-4111-8111-111111111114",
      roomId: ROOM_ID,
      roomStateVersion: 8,
      serverTimestamp: "2026-12-20T10:00:01.000Z",
      voiceRank: 5,
      totalVoiceQueued: 15,
      myRequests: [],
    });

    expect(positions).toEqual([{ voiceRank: 2, totalVoiceQueued: 12, count: 0 }]);
    expect(fake.fakeSocket.emit).not.toHaveBeenCalled();

    handle.disconnect();
  });
});
