import {
  AudioLevelPayloadSchema,
  ClientToServerEvents,
  ControlErrorPayloadSchema,
  ParticipantJoinedPayloadSchema,
  ParticipantLeftPayloadSchema,
  QueuePositionPayloadSchema,
  QueueUpdatedPayloadSchema,
  RoomEndedPayloadSchema,
  RoomLockedPayloadSchema,
  RoomSnapshotEventSchema,
  ServerToClientEvents,
  SpeakerApprovedPrivatePayloadSchema,
  SpeakerApprovedPublicPayloadSchema,
  SpeakerEndedPayloadSchema,
  SpeakerStartedPayloadSchema,
  SpotlightUpdatedPayloadSchema,
  type ClientToServerEventMap,
  type QueueItem,
  type RoomSnapshot,
  type ServerToClientEventMap,
  type SessionEndReason,
} from "@micrelay/contracts";
import { io, type Socket } from "socket.io-client";

export type SocketConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

/** Mirrors `configs/room_policy.yaml` `reconnect` settings. */
export const RECONNECT_POLICY = {
  initialBackoffMs: 500,
  maxBackoffMs: 15_000,
  jitterRatio: 0.35,
  fallbackSnapshotDelayMs: 1_500,
} as const;

export const TERMINAL_CONNECT_ERRORS = new Set([
  "ROOM_ENDED",
  "ROOM_NOT_FOUND",
  "PARTICIPANT_REMOVED",
  "UNAUTHORIZED",
  "FORBIDDEN",
]);

/**
 * Reconciles an authoritative `room:snapshot` with local state.
 * Authoritative snapshots always supersede local state if their version is `>=` the previous version
 * (or when room status transitions to `ENDED` / `REVOKING`), preventing stale UI state after reconnect.
 */
export function reconcileSnapshot(
  prev: RoomSnapshot | null,
  incoming: RoomSnapshot
): RoomSnapshot {
  if (!prev) return incoming;
  if (incoming.status === "ENDED") return incoming;
  if (incoming.version < prev.version) return prev;
  return incoming;
}

/**
 * Returns `true` when an authoritative `room:snapshot` proves an attendee's local `APPROVED`/`ARMED`
 * speaker session is stale and must be torn down immediately (never restoring stale `APPROVED`/`SPEAKING`).
 */
export function shouldClearSpeakerSessionOnSnapshot(
  snapshot: RoomSnapshot,
  myParticipantId: string,
  activeSessionId: string | null
): boolean {
  if (!activeSessionId) return false;
  if (snapshot.status === "ENDED") return true;
  if (!snapshot.activeSpeaker) return true;
  if (snapshot.activeSpeaker.participantId !== myParticipantId) return true;
  if (snapshot.activeSpeaker.sessionId !== activeSessionId) return true;
  return false;
}

function extractHandshakeErrorCode(err: Error & { data?: unknown }): string | null {
  if (typeof err.data === "object" && err.data !== null && "code" in err.data) {
    const rawCode = (err.data as { code?: unknown }).code;
    if (typeof rawCode === "string" && rawCode.trim().length > 0) {
      return rawCode.trim();
    }
  }
  const msg = err.message.trim();
  return msg.length > 0 ? msg : null;
}

export interface ControlSocketCallbacks {
  onStatusChange?: (status: SocketConnectionStatus) => void;
  onSnapshot?: (snapshot: RoomSnapshot) => void;
  onParticipantCountChange?: (participantCount: number, version: number) => void;
  onQueueUpdated?: (queue: QueueItem[], version: number) => void;
  onQueuePosition?: (payload: {
    voiceRank: number;
    totalVoiceQueued: number;
    myRequests: QueueItem[];
    roomStateVersion: number;
  }) => void;
  onSpeakerApprovedPublic?: (payload: {
    sessionId: string;
    participantId: string;
    displayName: string;
    seatLabel: string | null;
    maxSlotSeconds: number;
    armDeadlineAt: string;
    roomStateVersion: number;
    serverTimestamp: string;
  }) => void;
  onSpeakerGrantPrivate?: (payload: {
    sessionId: string;
    participantId: string;
    armDeadlineAt: string;
    maxSlotSeconds: number;
    livekitToken: string;
    livekitUrl: string;
    tokenExpiresAt: string;
    roomStateVersion: number;
  }) => void;
  onSpeakerStarted?: (payload: {
    sessionId: string;
    participantId: string;
    trackLiveAt: string;
    slotDeadlineAt: string;
    roomStateVersion: number;
  }) => void;
  onSpeakerEnded?: (payload: {
    sessionId: string;
    participantId: string;
    endReason: SessionEndReason;
    roomStateVersion: number;
  }) => void;
  onSpotlightUpdated?: (spotlightQuestion: QueueItem | null, version: number) => void;
  onAudioLevel?: (level: number) => void;
  onRoomLocked?: (locked: boolean, version: number) => void;
  onRoomEnded?: (version: number) => void;
  onTerminalDisconnect?: (code: string) => void;
  onControlError?: (payload: { code: string; message: string; idempotencyKey?: string }) => void;
}

export interface ControlSocketOptions {
  ioFactory?: typeof io;
  fallbackSnapshotDelayMs?: number;
  /**
   * When `false`, skips automatic `room:snapshot:request` on non-contiguous `roomStateVersion`
   * jumps (used by attendee/projector sockets whose streams intentionally omit irrelevant queue
   * mutations under MR-08; full snapshots still reconcile on connect/reconnect/online).
   */
  resyncOnVersionGap?: boolean;
}

export interface ControlSocketHandle {
  requestSnapshot: () => void;
  emitCut: (idempotencyKey: string) => void;
  emitHostLevel: (level: number) => void;
  disconnect: () => void;
}

export function connectControlSocket(
  roomId: string,
  token: string,
  callbacks: ControlSocketCallbacks,
  options: ControlSocketOptions = {}
): ControlSocketHandle {
  const createSocket = options.ioFactory ?? io;
  const fallbackDelayMs =
    options.fallbackSnapshotDelayMs ?? RECONNECT_POLICY.fallbackSnapshotDelayMs;
  const resyncOnVersionGap = options.resyncOnVersionGap ?? true;

  let lastVersion = 0;
  let hasConnectedOnce = false;
  let terminallyClosed = false;
  let snapshotRequestPending = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const socket: Socket<ServerToClientEventMap, ClientToServerEventMap> = createSocket({
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: RECONNECT_POLICY.initialBackoffMs,
    reconnectionDelayMax: RECONNECT_POLICY.maxBackoffMs,
    randomizationFactor: RECONNECT_POLICY.jitterRatio,
    auth: { token, roomId },
  });

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const requestSnapshotOnce = () => {
    if (terminallyClosed || snapshotRequestPending || !socket.connected) return;
    snapshotRequestPending = true;
    socket.emit(ClientToServerEvents.ROOM_SNAPSHOT_REQUEST, { roomId });
  };

  const stopPermanently = () => {
    terminallyClosed = true;
    clearFallbackTimer();
    socket.io.opts.reconnection = false;
  };

  const checkVersion = (
    incomingVersion: number,
    opts?: { allowCoalescedJump?: boolean }
  ): boolean => {
    if (incomingVersion < lastVersion) {
      return false; // Discard stale out-of-order frame
    }
    if (
      resyncOnVersionGap &&
      !opts?.allowCoalescedJump &&
      lastVersion > 0 &&
      incomingVersion > lastVersion + 1
    ) {
      // Version gap detected: request authoritative snapshot resync without burning bucket repeatedly
      requestSnapshotOnce();
    }
    lastVersion = incomingVersion;
    return true;
  };

  callbacks.onStatusChange?.("connecting");

  socket.on("connect", () => {
    if (terminallyClosed) {
      socket.disconnect();
      return;
    }
    callbacks.onStatusChange?.("connected");

    // Server automatically pushes `room:snapshot` on every connect.
    // To avoid burning the 5/10s queueBucket, only emit a fallback `room:snapshot:request`
    // on reconnect if no server-pushed snapshot arrives within `fallbackDelayMs`.
    clearFallbackTimer();
    if (hasConnectedOnce && fallbackDelayMs > 0) {
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        requestSnapshotOnce();
      }, fallbackDelayMs);
    }
    hasConnectedOnce = true;
  });

  socket.io.on("reconnect_attempt", () => {
    if (!terminallyClosed) {
      callbacks.onStatusChange?.("reconnecting");
    }
  });

  socket.on("disconnect", () => {
    clearFallbackTimer();
    snapshotRequestPending = false;
    callbacks.onStatusChange?.(terminallyClosed ? "disconnected" : "reconnecting");
  });

  socket.on("connect_error", (err: Error & { data?: unknown }) => {
    const code = extractHandshakeErrorCode(err);
    if (code && TERMINAL_CONNECT_ERRORS.has(code)) {
      stopPermanently();
      socket.disconnect();
      callbacks.onStatusChange?.("disconnected");
      callbacks.onTerminalDisconnect?.(code);
      return;
    }
    if (!terminallyClosed) {
      callbacks.onStatusChange?.("reconnecting");
    }
  });

  socket.on(ServerToClientEvents.ROOM_SNAPSHOT, (raw) => {
    const parsed = RoomSnapshotEventSchema.safeParse(raw);
    if (!parsed.success) return;
    clearFallbackTimer();
    snapshotRequestPending = false;
    // Authoritative server snapshot always resets our version watermark cleanly.
    lastVersion = parsed.data.snapshot.version;
    callbacks.onSnapshot?.(parsed.data.snapshot);
    if (parsed.data.snapshot.status === "ENDED") {
      stopPermanently();
      socket.disconnect();
    }
  });

  socket.on(ServerToClientEvents.PARTICIPANT_JOINED, (raw) => {
    const parsed = ParticipantJoinedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onParticipantCountChange?.(parsed.data.participantCount, parsed.data.roomStateVersion);
  });

  socket.on(ServerToClientEvents.PARTICIPANT_LEFT, (raw) => {
    const parsed = ParticipantLeftPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onParticipantCountChange?.(parsed.data.participantCount, parsed.data.roomStateVersion);
  });

  socket.on(ServerToClientEvents.QUEUE_UPDATED, (raw) => {
    const parsed = QueueUpdatedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion, { allowCoalescedJump: true })) return;
    callbacks.onQueueUpdated?.(parsed.data.queue, parsed.data.roomStateVersion);
  });

  socket.on(ServerToClientEvents.QUEUE_POSITION, (raw) => {
    const parsed = QueuePositionPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion, { allowCoalescedJump: true })) return;
    callbacks.onQueuePosition?.({
      voiceRank: parsed.data.voiceRank,
      totalVoiceQueued: parsed.data.totalVoiceQueued,
      myRequests: parsed.data.myRequests,
      roomStateVersion: parsed.data.roomStateVersion,
    });
  });

  socket.on(ServerToClientEvents.SPEAKER_APPROVED, (raw) => {
    const parsed = SpeakerApprovedPublicPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onSpeakerApprovedPublic?.({
      sessionId: parsed.data.sessionId,
      participantId: parsed.data.participantId,
      displayName: parsed.data.displayName,
      seatLabel: parsed.data.seatLabel,
      maxSlotSeconds: parsed.data.maxSlotSeconds,
      armDeadlineAt: parsed.data.armDeadlineAt,
      roomStateVersion: parsed.data.roomStateVersion,
      serverTimestamp: parsed.data.serverTimestamp,
    });
  });

  socket.on(ServerToClientEvents.SPEAKER_GRANT, (raw) => {
    const parsed = SpeakerApprovedPrivatePayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    callbacks.onSpeakerGrantPrivate?.({
      sessionId: parsed.data.sessionId,
      participantId: parsed.data.participantId,
      armDeadlineAt: parsed.data.armDeadlineAt,
      maxSlotSeconds: parsed.data.maxSlotSeconds,
      livekitToken: parsed.data.livekitToken,
      livekitUrl: parsed.data.livekitUrl,
      tokenExpiresAt: parsed.data.tokenExpiresAt,
      roomStateVersion: parsed.data.roomStateVersion,
    });
  });

  socket.on(ServerToClientEvents.SPEAKER_STARTED, (raw) => {
    const parsed = SpeakerStartedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onSpeakerStarted?.({
      sessionId: parsed.data.sessionId,
      participantId: parsed.data.participantId,
      trackLiveAt: parsed.data.trackLiveAt,
      slotDeadlineAt: parsed.data.slotDeadlineAt,
      roomStateVersion: parsed.data.roomStateVersion,
    });
  });

  socket.on(ServerToClientEvents.SPEAKER_ENDED, (raw) => {
    const parsed = SpeakerEndedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onSpeakerEnded?.({
      sessionId: parsed.data.sessionId,
      participantId: parsed.data.participantId,
      endReason: parsed.data.endReason,
      roomStateVersion: parsed.data.roomStateVersion,
    });
  });

  socket.on(ServerToClientEvents.SPOTLIGHT_UPDATED, (raw) => {
    const parsed = SpotlightUpdatedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onSpotlightUpdated?.(parsed.data.spotlightQuestion, parsed.data.roomStateVersion);
  });

  socket.on(ServerToClientEvents.AUDIO_LEVEL, (raw) => {
    const parsed = AudioLevelPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    callbacks.onAudioLevel?.(parsed.data.level);
  });

  socket.on(ServerToClientEvents.ROOM_LOCKED, (raw) => {
    const parsed = RoomLockedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    if (!checkVersion(parsed.data.roomStateVersion)) return;
    callbacks.onRoomLocked?.(parsed.data.locked, parsed.data.roomStateVersion);
  });

  socket.on(ServerToClientEvents.ROOM_ENDED, (raw) => {
    const parsed = RoomEndedPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    lastVersion = Math.max(lastVersion, parsed.data.roomStateVersion);
    stopPermanently();
    callbacks.onRoomEnded?.(parsed.data.roomStateVersion);
    socket.disconnect();
  });

  socket.on(ServerToClientEvents.ERROR, (raw) => {
    const parsed = ControlErrorPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    callbacks.onControlError?.(parsed.data);
  });

  const handleBrowserOnline = () => {
    if (terminallyClosed) return;
    if (socket.connected) {
      snapshotRequestPending = false;
      requestSnapshotOnce();
    } else {
      callbacks.onStatusChange?.("reconnecting");
      socket.connect();
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleBrowserOnline);
  }

  return {
    requestSnapshot: () => {
      if (terminallyClosed) return;
      snapshotRequestPending = false;
      requestSnapshotOnce();
    },
    emitCut: (idempotencyKey: string) => {
      if (terminallyClosed) return;
      socket.emit(ClientToServerEvents.MODERATION_CUT, { idempotencyKey });
    },
    emitHostLevel: (level: number) => {
      if (terminallyClosed) return;
      socket.emit(ClientToServerEvents.HOST_LEVEL, { level: Math.min(1, Math.max(0, level)) });
    },
    disconnect: () => {
      stopPermanently();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleBrowserOnline);
      }
      socket.removeAllListeners();
      socket.disconnect();
    },
  };
}
