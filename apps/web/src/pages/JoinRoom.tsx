import {
  LIMITS,
  type QueueItem,
  type RoomLookupResponse,
  type RoomSnapshot,
  type SessionEndReason,
} from "@micrelay/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { BrandBar } from "../components/BrandBar.js";
import { HoldToTalkButton } from "../components/HoldToTalkButton.js";
import { LoadingView } from "../components/LoadingView.js";
import { ApiClientError, defaultApiClient, type ApiClient } from "../lib/apiClient.js";
import type { IceDiagnostics } from "../lib/audioConstraints.js";
import {
  connectAttendeeListener,
  connectSpeakerPublisher,
  primeAudioPlaybackForGesture,
  type AttendeeListenerConnection,
  type ConnectAttendeeListenerOptions,
  type ConnectSpeakerPublisherOptions,
  type SpeakerRoomConnection,
} from "../lib/livekitClient.js";
import {
  clearInviteToken,
  clearParticipantSession,
  consumeInviteTokenFromHash,
  loadParticipantSession,
  saveParticipantSession,
  type StoredParticipantSession,
} from "../lib/session.js";
import {
  connectControlSocket,
  reconcileSnapshot,
  shouldClearSpeakerSessionOnSnapshot,
  type ControlSocketCallbacks,
  type ControlSocketHandle,
  type SocketConnectionStatus,
} from "../lib/socketClient.js";

export interface JoinRoomProps {
  apiClient?: ApiClient;
  connectSpeakerAudio?: (options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>;
  connectListenerAudio?: (
    options: ConnectAttendeeListenerOptions
  ) => Promise<AttendeeListenerConnection>;
  connectSocket?: (
    roomId: string,
    token: string,
    callbacks: ControlSocketCallbacks,
    options?: { resyncOnVersionGap?: boolean }
  ) => ControlSocketHandle;
}

interface ActiveSpeakerGrant {
  sessionId: string;
  participantId: string;
  armDeadlineAt: string;
  maxSlotSeconds: number;
  livekitToken: string;
  livekitUrl: string;
  tokenExpiresAt: string;
}

type TurnPhase = "IDLE" | "APPROVED_READY" | "ARMING" | "ARMED";

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

interface WakeLockNavigator {
  wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-000000000000";
}

function formatCountdown(targetIso: string | null, nowMs: number): string {
  if (!targetIso) return "00:00";
  const remainingSec = Math.max(0, Math.ceil((Date.parse(targetIso) - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function isPermissionDeniedError(err: unknown): boolean {
  if (err instanceof Error) {
    return (
      err.name === "NotAllowedError" ||
      err.name === "PermissionDeniedError" ||
      err.name === "SecurityError"
    );
  }
  return false;
}

function describeEndReason(reason: SessionEndReason): string {
  switch (reason) {
    case "HOST_CUT":
      return "Your turn ended — the host muted your mic.";
    case "PARTICIPANT_FINISHED":
      return "You finished speaking. Thanks for your question!";
    case "TIMEOUT":
      return "Your speaking time limit ended.";
    case "GRACE_EXPIRED":
      return "Mic arming timed out. Raise your hand again if you still want to speak.";
    case "DISCONNECT":
      return "Your turn ended after a connection drop.";
    case "PARTICIPANT_REMOVED":
      return "You were removed from the room by the host.";
    case "ROOM_ENDED":
      return "This room has ended.";
    case "SERVER_RECOVERY":
    case "MEDIA_GRANT_FAILED":
    default:
      return "Your speaking turn ended.";
  }
}

export function JoinRoom({
  apiClient = defaultApiClient,
  connectSpeakerAudio = connectSpeakerPublisher,
  connectListenerAudio = connectAttendeeListener,
  connectSocket = connectControlSocket,
}: JoinRoomProps) {
  const { code = "" } = useParams<{ code: string }>();
  const [searchParams] = useSearchParams();
  const normalizedCode = code.trim().toUpperCase();
  const forceRelay = searchParams.get("forceRelay") === "1";
  const diagEnabled = forceRelay || searchParams.get("diag") === "1";

  // Consume `#t=<inviteToken>` once on mount, persist to sessionStorage (keyed by room code)
  // so refreshing before clicking Join retains it, and strip the fragment from the URL immediately.
  const [initialInviteToken] = useState<string | null>(() =>
    consumeInviteTokenFromHash(normalizedCode)
  );
  const inviteTokenRef = useRef<string | null>(initialInviteToken);

  const [roomInfo, setRoomInfo] = useState<RoomLookupResponse | null>(null);
  const [roomEnded, setRoomEnded] = useState(false);
  const [loadingRoom, setLoadingRoom] = useState(true);
  const [participant, setParticipant] = useState<StoredParticipantSession | null>(null);
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [queuePositionOverride, setQueuePositionOverride] = useState<{
    voiceRank: number;
    myRequests: QueueItem[];
    version: number;
  } | null>(null);
  const [socketStatus, setSocketStatus] = useState<SocketConnectionStatus>("disconnected");

  // Step 1 form fields
  const [displayName, setDisplayName] = useState("");
  const [seatLabel, setSeatLabel] = useState("");
  const [joining, setJoining] = useState(false);

  // Step 2 queue & text question state
  const [textQuestion, setTextQuestion] = useState("");
  const [submittingVoice, setSubmittingVoice] = useState(false);
  const [submittingText, setSubmittingText] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  // Step 3 arm-then-talk state
  const [turnPhase, setTurnPhase] = useState<TurnPhase>("IDLE");
  const [activeGrant, setActiveGrant] = useState<ActiveSpeakerGrant | null>(null);
  const [isTransmitting, setIsTransmitting] = useState(false);
  const [micDeniedOpen, setMicDeniedOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [iceDiag, setIceDiag] = useState<IceDiagnostics | null>(null);

  // Opt-in remote host-audio playback state (OFF by default in auditoriums)
  const [remoteListenEnabled, setRemoteListenEnabled] = useState(false);
  const [remoteListenConnecting, setRemoteListenConnecting] = useState(false);
  const [hostSpeaking, setHostSpeaking] = useState(false);
  const [audioPlaybackBlocked, setAudioPlaybackBlocked] = useState(false);

  // Notices & clock
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const socketRef = useRef<ControlSocketHandle | null>(null);
  const speakerRoomRef = useRef<SpeakerRoomConnection | null>(null);
  const listenerRoomRef = useRef<AttendeeListenerConnection | null>(null);
  const listenerGenerationRef = useRef(0);
  const remoteListenConnectingRef = useRef(false);
  const wantsRemoteListenRef = useRef(false);
  const roomIdRef = useRef<string | null>(null);
  const roomEndedRef = useRef(false);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const activeGrantRef = useRef<ActiveSpeakerGrant | null>(null);
  const grantGenerationRef = useRef(0);
  const participantRef = useRef<StoredParticipantSession | null>(null);

  activeGrantRef.current = activeGrant;
  participantRef.current = participant;
  roomIdRef.current = roomInfo?.roomId ?? null;
  roomEndedRef.current = roomEnded;

  const releaseWakeLock = useCallback(async () => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (!sentinel) return;
    try {
      await sentinel.release();
    } catch {
      // Best-effort wake lock release.
    }
  }, []);

  const acquireWakeLock = useCallback(
    async (expectedGeneration: number) => {
      try {
        const nav = navigator as unknown as WakeLockNavigator;
        if (!nav.wakeLock || typeof nav.wakeLock.request !== "function") {
          return;
        }
        const sentinel = await nav.wakeLock.request("screen");
        if (!mountedRef.current || grantGenerationRef.current !== expectedGeneration) {
          try {
            await sentinel.release();
          } catch {
            // Ignore release error.
          }
          return;
        }
        const prev = wakeLockRef.current;
        wakeLockRef.current = sentinel;
        if (prev && prev !== sentinel) {
          try {
            await prev.release();
          } catch {
            // Ignore.
          }
        }
      } catch {
        // Best-effort: unsupported browser, low-power mode, or background tab never blocks arming.
      }
    },
    []
  );

  /**
   * Immediately tears down any opt-in receive-only host audio listener session.
   * Awaited before arming as active speaker so host audio never double-plays.
   * Pass `{ keepPreference: true }` during speaker handoff so remote listening
   * resumes automatically after the attendee finishes speaking.
   */
  const teardownListenerMedia = useCallback(async (opts?: { keepPreference?: boolean }) => {
    listenerGenerationRef.current += 1;
    remoteListenConnectingRef.current = false;
    if (!opts?.keepPreference) {
      wantsRemoteListenRef.current = false;
    }

    if (mountedRef.current) {
      setRemoteListenEnabled(false);
      setRemoteListenConnecting(false);
      if (speakerRoomRef.current === null) {
        setHostSpeaking(false);
        setAudioPlaybackBlocked(false);
      }
    }

    const listener = listenerRoomRef.current;
    listenerRoomRef.current = null;
    if (listener) {
      await listener.disconnect().catch(() => undefined);
    }
  }, []);

  /**
   * Connects the opt-in receive-only remote listener (used both on user tap and when
   * resuming after a speaking turn finishes so the attendee hears the host's reply).
   */
  const connectRemoteListener = useCallback(async () => {
    const currentRoomId = roomIdRef.current;
    const currentParticipant = participantRef.current;
    if (!currentRoomId || !currentParticipant || roomEndedRef.current) return;
    if (!apiClient.issueListenerMediaToken) {
      if (mountedRef.current) {
        setErrorMessage("Remote host audio is unavailable.");
      }
      return;
    }
    if (listenerRoomRef.current !== null || speakerRoomRef.current !== null) return;

    const myGen = listenerGenerationRef.current + 1;
    listenerGenerationRef.current = myGen;
    remoteListenConnectingRef.current = true;
    if (mountedRef.current) {
      setRemoteListenConnecting(true);
      setErrorMessage(null);
    }

    try {
      const grant = await apiClient.issueListenerMediaToken(
        currentRoomId,
        currentParticipant.participantToken
      );
      if (
        !mountedRef.current ||
        listenerGenerationRef.current !== myGen ||
        roomEndedRef.current ||
        speakerRoomRef.current !== null
      ) {
        return;
      }

      const conn = await connectListenerAudio({
        livekitUrl: grant.livekitUrl,
        token: grant.token,
        ...(forceRelay ? { forceRelay: true } : {}),
        onHostSpeakingChange: (speaking) => {
          if (mountedRef.current && listenerGenerationRef.current === myGen) {
            setHostSpeaking(speaking);
          }
        },
        onAudioPlaybackBlocked: (blocked) => {
          if (mountedRef.current && listenerGenerationRef.current === myGen) {
            setAudioPlaybackBlocked(blocked);
          }
        },
        onDisconnected: () => {
          if (listenerGenerationRef.current !== myGen) return;
          listenerRoomRef.current = null;
          if (mountedRef.current) {
            setRemoteListenEnabled(false);
            setHostSpeaking(false);
            setAudioPlaybackBlocked(false);
          }
        },
      });

      if (
        !mountedRef.current ||
        listenerGenerationRef.current !== myGen ||
        roomEndedRef.current ||
        speakerRoomRef.current !== null
      ) {
        await conn.disconnect().catch(() => undefined);
        return;
      }

      listenerRoomRef.current = conn;
      setRemoteListenEnabled(true);
    } catch (err) {
      if (!mountedRef.current || listenerGenerationRef.current !== myGen) {
        return;
      }
      if (err instanceof ApiClientError && err.code === "PARTICIPANT_REMOVED") {
        wantsRemoteListenRef.current = false;
        void teardownListenerMedia();
        clearParticipantSession(currentRoomId);
        setParticipant(null);
        setSnapshot(null);
        setNoticeMessage("You were removed from the room by the host.");
        return;
      }
      setErrorMessage(
        err instanceof Error ? err.message : "Unable to connect remote host audio."
      );
    } finally {
      if (listenerGenerationRef.current === myGen) {
        remoteListenConnectingRef.current = false;
        if (mountedRef.current) {
          setRemoteListenConnecting(false);
        }
      }
    }
  }, [apiClient, connectListenerAudio, forceRelay, teardownListenerMedia]);

  /**
   * Immediately invalidates any in-flight or active speaker media session,
   * disconnects LiveKit, releases Wake Lock, and clears in-memory speaker tokens.
   */
  const teardownSpeakerMedia = useCallback(async () => {
    grantGenerationRef.current += 1;
    activeGrantRef.current = null;

    if (mountedRef.current) {
      setActiveGrant(null);
      setTurnPhase("IDLE");
      setIsTransmitting(false);
      setMicDeniedOpen(false);
      setIceDiag(null);
      if (listenerRoomRef.current === null) {
        setHostSpeaking(false);
        setAudioPlaybackBlocked(false);
      }
    }

    const room = speakerRoomRef.current;
    speakerRoomRef.current = null;
    if (room) {
      await room.disconnect().catch(() => undefined);
    }

    await releaseWakeLock();
  }, [releaseWakeLock]);

  const handleTerminalRoomEnd = useCallback(
    (targetRoomId: string) => {
      clearParticipantSession(targetRoomId);
      if (normalizedCode) {
        clearInviteToken(normalizedCode);
      }
      void teardownListenerMedia();
      void teardownSpeakerMedia();
      const sock = socketRef.current;
      socketRef.current = null;
      if (sock) {
        sock.disconnect();
      }
      if (mountedRef.current) {
        setRoomEnded(true);
        setSocketStatus("disconnected");
        setHostSpeaking(false);
        setAudioPlaybackBlocked(false);
        setRoomInfo((prev) => (prev ? { ...prev, status: "ENDED" } : prev));
        setSnapshot((prev) =>
          prev
            ? { ...prev, status: "ENDED", activeSpeaker: null, spotlightQuestion: null }
            : prev
        );
      }
    },
    [normalizedCode, teardownListenerMedia, teardownSpeakerMedia]
  );

  // Countdown tick whenever this participant is approved or armed.
  const isMyActiveTurn =
    Boolean(participant) &&
    (turnPhase !== "IDLE" || snapshot?.activeSpeaker?.participantId === participant?.participantId);

  useEffect(() => {
    if (!isMyActiveTurn) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [isMyActiveTurn]);

  // Optional diagnostic ICE candidate polling when `?diag=1` or `?forceRelay=1` is active (T3.2).
  // Strictly guarded with a cancellation flag and cleared immediately on mute/cut, disconnect, or unmount.
  useEffect(() => {
    if (!diagEnabled || turnPhase !== "ARMED") {
      setIceDiag(null);
      return;
    }

    let cancelled = false;
    const poll = async () => {
      const room = speakerRoomRef.current;
      if (!room) return;
      try {
        const reading = await room.getIceDiagnostics();
        if (!cancelled && mountedRef.current) {
          setIceDiag(reading);
        }
      } catch {
        // Ignore transient stats errors.
      }
    };

    void poll();
    const intervalId = window.setInterval(() => {
      void poll();
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [diagEnabled, turnPhase]);

  // Step 0: Lookup room by publicCode & attempt stored participant session restore.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    async function bootstrapRoom() {
      if (!normalizedCode) {
        setLoadingRoom(false);
        setErrorMessage("Missing room code.");
        return;
      }

      setLoadingRoom(true);
      setErrorMessage(null);

      try {
        const lookup = await apiClient.lookupRoom(normalizedCode);
        if (cancelled || !mountedRef.current) return;
        setRoomInfo(lookup);

        if (lookup.status === "ENDED") {
          clearParticipantSession(lookup.roomId);
          setRoomEnded(true);
          return;
        }

        // Attempt returning-attendee session restore from localStorage.
        const saved = loadParticipantSession(lookup.roomId);
        if (saved) {
          try {
            const snap = await apiClient.getRoomSnapshot(lookup.roomId, saved.participantToken);
            if (cancelled || !mountedRef.current) return;
            if (snap.status === "ENDED") {
              clearParticipantSession(lookup.roomId);
              setRoomEnded(true);
              setSnapshot(snap);
              return;
            }
            setParticipant(saved);
            setSnapshot(snap);
          } catch (err) {
            if (cancelled || !mountedRef.current) return;
            if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) {
              clearParticipantSession(lookup.roomId);
              if (err.code === "PARTICIPANT_REMOVED") {
                setNoticeMessage("Your previous session was removed by the host.");
              }
            } else {
              // Network hiccup: keep stored token and let user retry or reconnect.
              setErrorMessage(
                err instanceof Error ? err.message : "Unable to restore room session"
              );
            }
          }
        }
      } catch (err) {
        if (cancelled || !mountedRef.current) return;
        setErrorMessage(err instanceof Error ? err.message : "Room not found");
      } finally {
        if (!cancelled && mountedRef.current) {
          setLoadingRoom(false);
        }
      }
    }

    void bootstrapRoom();

    return () => {
      cancelled = true;
      mountedRef.current = false;
      void teardownListenerMedia();
      void teardownSpeakerMedia();
    };
  }, [apiClient, normalizedCode, teardownListenerMedia, teardownSpeakerMedia]);

  // Authenticated Control-Plane Socket.IO (only after participant joins/restores and room is not ended).
  useEffect(() => {
    const roomId = roomInfo?.roomId;
    const token = participant?.participantToken;
    const myParticipantId = participant?.participantId;
    if (!roomId || !token || !myParticipantId || roomEnded) {
      return;
    }

    const socket = connectSocket(roomId, token, {
      onStatusChange: (status) => {
        if (mountedRef.current) setSocketStatus(status);
      },
      onSnapshot: (snap) => {
        if (!mountedRef.current) return;
        setQueuePositionOverride(null);
        setSnapshot((prev) => reconcileSnapshot(prev, snap));
        if (snap.status === "ENDED") {
          handleTerminalRoomEnd(roomId);
        } else if (
          shouldClearSpeakerSessionOnSnapshot(
            snap,
            myParticipantId,
            activeGrantRef.current?.sessionId ?? null
          )
        ) {
          // Server snapshot confirms we are no longer active speaker (or session changed while offline):
          // immediately tear down local media and never restore stale APPROVED/SPEAKING state.
          void teardownSpeakerMedia();
          setNoticeMessage("Your speaking turn ended while reconnecting.");
        }
      },
      onParticipantCountChange: (participantCount, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, participantCount, version } : prev));
      },
      onQueueUpdated: (queue, version) => {
        if (!mountedRef.current) return;
        setQueuePositionOverride(null);
        setSnapshot((prev) => (prev ? { ...prev, queue, version } : prev));
      },
      onQueuePosition: ({ voiceRank, myRequests, roomStateVersion }) => {
        if (!mountedRef.current) return;
        setQueuePositionOverride({ voiceRank, myRequests, version: roomStateVersion });
        setSnapshot((prev) => (prev ? { ...prev, version: roomStateVersion } : prev));
      },
      onSpeakerApprovedPublic: (ev) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                version: ev.roomStateVersion,
                activeSpeaker: {
                  sessionId: ev.sessionId,
                  participantId: ev.participantId,
                  displayName: ev.displayName,
                  seatLabel: ev.seatLabel,
                  startedAt: ev.serverTimestamp,
                  armDeadlineAt: ev.armDeadlineAt,
                  trackLiveAt: null,
                  slotDeadlineAt: null,
                },
              }
            : prev
        );
      },
      onSpeakerGrantPrivate: (grant) => {
        if (!mountedRef.current) return;
        if (grant.participantId !== myParticipantId) return;

        // Tear down any leftover LiveKit connection before arming the new grant.
        const prevRoom = speakerRoomRef.current;
        speakerRoomRef.current = null;
        if (prevRoom) {
          void prevRoom.disconnect().catch(() => undefined);
        }

        grantGenerationRef.current += 1;
        const nextGrant: ActiveSpeakerGrant = {
          sessionId: grant.sessionId,
          participantId: grant.participantId,
          armDeadlineAt: grant.armDeadlineAt,
          maxSlotSeconds: grant.maxSlotSeconds,
          livekitToken: grant.livekitToken,
          livekitUrl: grant.livekitUrl,
          tokenExpiresAt: grant.tokenExpiresAt,
        };
        activeGrantRef.current = nextGrant;
        setActiveGrant(nextGrant);
        setTurnPhase("APPROVED_READY");
        setIsTransmitting(false);
        setMicDeniedOpen(false);
        setNoticeMessage(null);
        setErrorMessage(null);

        try {
          if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
            navigator.vibrate(120);
          }
        } catch {
          // Best-effort vibration cue.
        }
      },
      onSpeakerStarted: (ev) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) =>
          prev && prev.activeSpeaker?.sessionId === ev.sessionId
            ? {
                ...prev,
                version: ev.roomStateVersion,
                activeSpeaker: {
                  ...prev.activeSpeaker,
                  trackLiveAt: ev.trackLiveAt,
                  slotDeadlineAt: ev.slotDeadlineAt,
                },
              }
            : prev
        );
      },
      onSpeakerEnded: (ev) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                status: ev.endReason === "ROOM_ENDED" ? "ENDED" : "OPEN",
                version: ev.roomStateVersion,
                activeSpeaker: null,
              }
            : prev
        );

        if (ev.participantId === myParticipantId) {
          setNoticeMessage(describeEndReason(ev.endReason));
          const shouldResumeListener =
            wantsRemoteListenRef.current &&
            ev.endReason !== "ROOM_ENDED" &&
            ev.endReason !== "PARTICIPANT_REMOVED";
          void teardownSpeakerMedia().then(() => {
            if (shouldResumeListener && mountedRef.current && !roomEndedRef.current) {
              void connectRemoteListener();
            }
          });
        }
      },
      onSpotlightUpdated: (spotlightQuestion, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, spotlightQuestion, version } : prev));
      },
      onRoomLocked: (locked, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, locked, version } : prev));
      },
      onRoomEnded: (version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) =>
          prev
            ? { ...prev, status: "ENDED", activeSpeaker: null, spotlightQuestion: null, version }
            : prev
        );
        handleTerminalRoomEnd(roomId);
      },
      onTerminalDisconnect: (code) => {
        if (!mountedRef.current) return;
        if (code === "ROOM_ENDED") {
          handleTerminalRoomEnd(roomId);
          return;
        }
        if (code === "PARTICIPANT_REMOVED" || code === "UNAUTHORIZED") {
          void teardownListenerMedia();
          void teardownSpeakerMedia();
          clearParticipantSession(roomId);
          setParticipant(null);
          setSnapshot(null);
          setNoticeMessage(
            code === "PARTICIPANT_REMOVED"
              ? "You were removed from the room by the host."
              : "Your session expired. Please rejoin."
          );
        }
      },
      onControlError: (err) => {
        if (!mountedRef.current) return;
        if (err.code === "PARTICIPANT_REMOVED" || err.code === "UNAUTHORIZED") {
          void teardownListenerMedia();
          void teardownSpeakerMedia();
          clearParticipantSession(roomId);
          setParticipant(null);
          setSnapshot(null);
          setNoticeMessage(
            err.code === "PARTICIPANT_REMOVED"
              ? "You were removed from the room by the host."
              : "Your session expired. Please rejoin."
          );
          return;
        }
        setErrorMessage(err.message);
      },
    },
    { resyncOnVersionGap: false });
    socketRef.current = socket;

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [connectRemoteListener, connectSocket, handleTerminalRoomEnd, participant, roomEnded, roomInfo?.roomId, teardownListenerMedia, teardownSpeakerMedia]);

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomInfo || joining) return;
    const trimmedName = displayName.trim();
    if (trimmedName.length < 1) {
      setErrorMessage("Please enter your display name.");
      return;
    }

    setJoining(true);
    setErrorMessage(null);
    setNoticeMessage(null);

    try {
      const joined = await apiClient.joinRoom(roomInfo.roomId, {
        ...(inviteTokenRef.current ? { inviteToken: inviteTokenRef.current } : {}),
        publicCode: roomInfo.publicCode,
        displayName: trimmedName,
        ...(seatLabel.trim().length > 0 ? { seatLabel: seatLabel.trim() } : {}),
      });

      if (!mountedRef.current) return;

      const stored: StoredParticipantSession = {
        participantId: joined.participantId,
        participantToken: joined.participantToken,
        displayName: trimmedName,
      };
      saveParticipantSession(roomInfo.roomId, stored);
      clearInviteToken(roomInfo.publicCode);
      setParticipant(stored);
      setSnapshot(joined.snapshot);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : "Failed to join room");
    } finally {
      if (mountedRef.current) setJoining(false);
    }
  };

  const handleRaiseHand = async () => {
    if (!roomInfo || !participant || submittingVoice) return;
    setSubmittingVoice(true);
    setErrorMessage(null);
    setNoticeMessage(null);

    try {
      const { snapshot: nextSnap } = await apiClient.createRequest(
        roomInfo.roomId,
        participant.participantToken,
        {
          idempotencyKey: generateIdempotencyKey(),
          requestType: "VOICE",
        }
      );
      if (mountedRef.current) {
        setQueuePositionOverride(null);
        setSnapshot(nextSnap);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiClientError && err.code === "PARTICIPANT_REMOVED") {
        void teardownSpeakerMedia();
        clearParticipantSession(roomInfo.roomId);
        setParticipant(null);
        setSnapshot(null);
        setNoticeMessage("You were removed from the room by the host.");
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : "Unable to raise hand");
    } finally {
      if (mountedRef.current) setSubmittingVoice(false);
    }
  };

  const handleSubmitText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomInfo || !participant || submittingText) return;
    const trimmed = textQuestion.trim();
    if (trimmed.length === 0) {
      setErrorMessage("Please type a question before sending.");
      return;
    }

    setSubmittingText(true);
    setErrorMessage(null);

    try {
      const { snapshot: nextSnap } = await apiClient.createRequest(
        roomInfo.roomId,
        participant.participantToken,
        {
          idempotencyKey: generateIdempotencyKey(),
          requestType: "TEXT",
          textBody: trimmed,
        }
      );
      if (mountedRef.current) {
        setQueuePositionOverride(null);
        setSnapshot(nextSnap);
        setTextQuestion("");
        setNoticeMessage("Question sent to the host.");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : "Unable to send text question");
    } finally {
      if (mountedRef.current) setSubmittingText(false);
    }
  };

  const handleCancelRequest = async (requestId: string) => {
    if (!roomInfo || !participant || cancellingId) return;
    setCancellingId(requestId);
    setErrorMessage(null);

    try {
      const nextSnap = await apiClient.cancelRequest(
        roomInfo.roomId,
        participant.participantToken,
        requestId
      );
      if (mountedRef.current) {
        setQueuePositionOverride(null);
        setSnapshot(nextSnap);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : "Unable to cancel request");
    } finally {
      if (mountedRef.current) setCancellingId(null);
    }
  };

  const handleToggleRemoteListen = async () => {
    if (remoteListenEnabled || remoteListenConnecting) {
      await teardownListenerMedia();
      return;
    }

    if (!roomInfo || !participant || roomEnded || turnPhase !== "IDLE") return;
    primeAudioPlaybackForGesture();
    wantsRemoteListenRef.current = true;
    await connectRemoteListener();
  };

  const handleUnlockHostAudio = async () => {
    primeAudioPlaybackForGesture();
    const speaker = speakerRoomRef.current;
    if (speaker?.unlockHostAudio) {
      await speaker.unlockHostAudio().catch(() => undefined);
      return;
    }
    const listener = listenerRoomRef.current;
    if (listener) {
      await listener.unlockHostAudio().catch(() => undefined);
    }
  };

  const handleEnableMic = async () => {
    const grant = activeGrantRef.current;
    if (!grant || turnPhase === "ARMING" || turnPhase === "ARMED") return;

    const myGeneration = grantGenerationRef.current;
    const mySessionId = grant.sessionId;

    setTurnPhase("ARMING");
    setErrorMessage(null);
    setMicDeniedOpen(false);

    // Safeguard: cleanly await opt-in remote listener teardown BEFORE connecting speaker session
    // so host audio never double-plays across two simultaneous LiveKit rooms.
    // Preserves `wantsRemoteListenRef` so remote listening resumes after the turn ends.
    // Skip awaiting when no listener is active/connecting to preserve iOS Safari's synchronous
    // user-gesture stack for getUserMedia().
    if (listenerRoomRef.current !== null || remoteListenConnectingRef.current) {
      await teardownListenerMedia({ keepPreference: true });
      if (
        !mountedRef.current ||
        grantGenerationRef.current !== myGeneration ||
        activeGrantRef.current?.sessionId !== mySessionId
      ) {
        return;
      }
    }

    // Best-effort screen Wake Lock while speaker is armed.
    void acquireWakeLock(myGeneration);

    try {
      const connection = await connectSpeakerAudio({
        livekitUrl: grant.livekitUrl,
        token: grant.livekitToken,
        ...(forceRelay ? { forceRelay: true } : {}),
        onHostSpeakingChange: (speaking) => {
          if (mountedRef.current && grantGenerationRef.current === myGeneration) {
            setHostSpeaking(speaking);
          }
        },
        onAudioPlaybackBlocked: (blocked) => {
          if (mountedRef.current && grantGenerationRef.current === myGeneration) {
            setAudioPlaybackBlocked(blocked);
          }
        },
        onDisconnected: () => {
          if (grantGenerationRef.current !== myGeneration) {
            return;
          }
          speakerRoomRef.current = null;
          void releaseWakeLock();
          if (mountedRef.current) {
            setIsTransmitting(false);
            setIceDiag(null);
            setHostSpeaking(false);
            setAudioPlaybackBlocked(false);
            // If we still hold a grant (e.g., temporary drop before server cut), drop back to APPROVED_READY.
            if (activeGrantRef.current?.sessionId === mySessionId) {
              setTurnPhase("APPROVED_READY");
              setErrorMessage("Audio connection dropped. Tap Enable Mic to reconnect or Finish.");
            } else {
              setTurnPhase("IDLE");
            }
          }
        },
      });

      // Mid-flight cancellation guard: if speaker:ended, room:ended, removal, or unmount
      // occurred while connectSpeakerPublisher() was resolving, immediately tear down.
      if (
        !mountedRef.current ||
        grantGenerationRef.current !== myGeneration ||
        activeGrantRef.current?.sessionId !== mySessionId
      ) {
        await connection.disconnect().catch(() => undefined);
        await releaseWakeLock();
        return;
      }

      speakerRoomRef.current = connection;
      setTurnPhase("ARMED");
      setIsTransmitting(false);
    } catch (err) {
      await releaseWakeLock();

      if (
        !mountedRef.current ||
        grantGenerationRef.current !== myGeneration ||
        activeGrantRef.current?.sessionId !== mySessionId
      ) {
        return;
      }

      setTurnPhase("APPROVED_READY");
      if (isPermissionDeniedError(err)) {
        setMicDeniedOpen(true);
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : "Unable to access microphone or connect audio."
        );
      }
    }
  };

  const handleTransmitChange = useCallback((transmitting: boolean) => {
    setIsTransmitting(transmitting);
    const room = speakerRoomRef.current;
    if (!room) return;
    void room.setTransmitting(transmitting).catch((err: unknown) => {
      if (mountedRef.current) {
        setIsTransmitting(false);
        setErrorMessage(err instanceof Error ? err.message : "Unable to toggle microphone");
      }
    });
  }, []);

  const handleFinishSpeaking = async () => {
    if (!roomInfo || !participant || finishing) return;
    setFinishing(true);
    setErrorMessage(null);

    // Immediately silence & disconnect local media first, then confirm with the server.
    await teardownSpeakerMedia();

    try {
      const nextSnap = await apiClient.finishSpeaking(
        roomInfo.roomId,
        participant.participantToken,
        generateIdempotencyKey()
      );
      if (mountedRef.current) {
        setQueuePositionOverride(null);
        setSnapshot(nextSnap);
        setNoticeMessage("You finished speaking. Thanks for your question!");
        if (wantsRemoteListenRef.current && nextSnap.status !== "ENDED") {
          void connectRemoteListener();
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : "Failed to finish speaking turn");
    } finally {
      if (mountedRef.current) setFinishing(false);
    }
  };

  // Compute queue rank & active state (prefers compact `queue:position`, MR-08 / MS-02).
  // Cleared by every full snapshot / queue update; unrelated events (lock, spotlight, speaker) must not discard it.
  const myParticipantId = participant?.participantId ?? null;
  const useCompactQueue = queuePositionOverride !== null;
  const queuedVoice = (snapshot?.queue ?? []).filter(
    (item) => item.requestType === "VOICE" && item.status === "QUEUED"
  );
  const myVoiceRequest = myParticipantId
    ? (useCompactQueue ? queuePositionOverride.myRequests : (snapshot?.queue ?? [])).find(
        (item) =>
          item.participantId === myParticipantId &&
          item.requestType === "VOICE" &&
          (item.status === "QUEUED" || item.status === "APPROVED" || item.status === "SPEAKING")
      ) ?? null
    : null;
  const myVoiceRank = useCompactQueue
    ? queuePositionOverride.voiceRank
    : myVoiceRequest && myVoiceRequest.status === "QUEUED"
      ? queuedVoice.findIndex((item) => item.id === myVoiceRequest.id) + 1
      : 0;
  const myTextRequests = myParticipantId
    ? (useCompactQueue ? queuePositionOverride.myRequests : (snapshot?.queue ?? [])).filter(
        (item) =>
          item.participantId === myParticipantId &&
          item.requestType === "TEXT" &&
          item.status === "QUEUED"
      )
    : [];

  const isEnded = roomEnded || snapshot?.status === "ENDED" || roomInfo?.status === "ENDED";
  const isReloadedActiveSpeaker =
    !isEnded &&
    Boolean(myParticipantId) &&
    snapshot?.activeSpeaker?.participantId === myParticipantId &&
    activeGrant === null &&
    turnPhase === "IDLE";

  // Global UX Rule #1: single explicit connection state pill
  const statePill = (() => {
    if (isEnded) return "Ended";
    if (!participant) return "Connecting";
    if (isTransmitting) return "Speaking";
    if (turnPhase === "ARMED" || turnPhase === "APPROVED_READY" || turnPhase === "ARMING") {
      return "Approved";
    }
    if (isReloadedActiveSpeaker) return "Approved";
    if (socketStatus === "reconnecting") return "Reconnecting";
    if (socketStatus === "disconnected") return "Disconnected";
    if (socketStatus === "connecting") return "Connecting";
    if (myVoiceRequest) return "Waiting";
    return "Connected";
  })();

  if (loadingRoom) {
    return (
      <LoadingView
        title="Loading Room…"
        detail={`Loading room ${normalizedCode}…`}
      />
    );
  }

  if (!roomInfo) {
    return (
      <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
        <BrandBar linkHome />
        <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-4 px-4 py-6 pb-[max(2rem,env(safe-area-inset-bottom))]">
          <section className="mr-card-peach flex flex-col gap-3 p-6">
            <h1 className="mr-display text-3xl text-ink">Room Not Found</h1>
            <p className="text-sm font-medium text-ink/80">
              {errorMessage ?? `Could not find room code ${normalizedCode}.`}
            </p>
            <div className="pt-1">
              <Link to="/" className="mr-btn mr-btn-electric mr-btn-sm px-4 py-2 text-xs no-underline">
                Back to Home
              </Link>
            </div>
          </section>
        </main>
      </div>
    );
  }

  // Terminal Room Ended screen (no rejoin, no reconnect)
  if (isEnded) {
    return (
      <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
        <BrandBar>
          <span data-testid="connection-pill" className="mr-pill mr-pill-ink">
            Ended
          </span>
        </BrandBar>
        <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-4 px-4 py-6 pb-[max(2rem,env(safe-area-inset-bottom))] text-center">
          <h1 className="mr-display text-3xl text-ink" dir="auto">
            {snapshot?.title ?? roomInfo.title}
          </h1>
          <section className="mr-card-peach flex flex-col items-center gap-3 p-6">
            <h2 className="mr-display text-2xl text-ink">This room has ended</h2>
            <p className="text-sm font-medium text-ink/80">
              The host has closed this session. All microphone and room connections have been shut
              down.
            </p>
            <Link to="/" className="mr-btn mr-btn-cream mr-btn-sm mt-1 px-4 py-2 text-xs no-underline">
              Back to Home
            </Link>
          </section>
        </main>
      </div>
    );
  }

  // Step 1 — Join Card (no participant token yet)
  if (!participant) {
    return (
      <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
        <BrandBar>
          <span className="mr-pill mr-pill-white font-mono">Room {roomInfo.publicCode}</span>
        </BrandBar>
        <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-4 px-4 py-6 pb-[max(2rem,env(safe-area-inset-bottom))] sm:gap-5 sm:px-5 sm:py-8">
          <header className="flex flex-col gap-1.5">
            <h1 className="mr-display text-3xl text-ink sm:text-4xl" dir="auto">
              {roomInfo.title}
            </h1>
            <p className="text-xs font-medium text-ink/75 sm:text-sm">
              No account needed. Your microphone stays off until the host approves your turn and you
              allow browser microphone access.
            </p>
          </header>

          {noticeMessage && (
            <div
              role="status"
              className="rounded-2xl border-2 border-ink bg-peach px-4 py-3 text-sm font-bold text-ink shadow-[3px_3px_0_#1a1a1a]"
            >
              {noticeMessage}
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-2xl border-2 border-ink bg-coral px-4 py-3 text-sm font-bold text-ink shadow-[3px_3px_0_#1a1a1a]"
            >
              {errorMessage}
            </div>
          )}

          {roomInfo.status === "ENDED" ? (
            <div className="mr-card-peach p-5 text-sm font-bold text-ink">
              This room has ended.
            </div>
          ) : (
            <form onSubmit={(e) => void handleJoinSubmit(e)} className="mr-card flex flex-col gap-4 p-5 sm:p-6">
              {roomInfo.locked && (
                <div className="rounded-xl border-2 border-ink bg-peach px-3.5 py-2 text-xs font-bold text-ink">
                  This room is currently locked by the host.
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="attendee-name"
                  className="text-xs font-extrabold uppercase tracking-wider text-ink"
                >
                  Display Name
                </label>
                <input
                  id="attendee-name"
                  type="text"
                  required
                  dir="auto"
                  minLength={1}
                  maxLength={LIMITS.displayNameMax}
                  placeholder="e.g. Ayesha / طارق"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="mr-input min-h-12 text-base"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="attendee-seat"
                  className="text-xs font-extrabold uppercase tracking-wider text-ink"
                >
                  Seat / Row (optional)
                </label>
                <input
                  id="attendee-seat"
                  type="text"
                  dir="auto"
                  maxLength={LIMITS.seatLabelMax}
                  placeholder="e.g. Row 4"
                  value={seatLabel}
                  onChange={(e) => setSeatLabel(e.target.value)}
                  className="mr-input min-h-12 text-base"
                />
              </div>

              <button
                type="submit"
                disabled={joining || roomInfo.locked || displayName.trim().length === 0}
                className="mr-btn mr-btn-electric min-h-14 w-full px-5 py-3 text-base"
              >
                {joining ? "Joining Room…" : "Join Room"}
              </button>
            </form>
          )}
        </main>
      </div>
    );
  }

  // Authenticated Attendee View (Step 2 Waiting Room / Step 3a Enable Mic / Step 3b Hold-to-Talk)
  const otherActiveSpeaker =
    snapshot?.activeSpeaker && snapshot.activeSpeaker.participantId !== participant.participantId
      ? snapshot.activeSpeaker
      : null;

  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar>
        <span
          data-testid="connection-pill"
          className={`mr-pill shrink-0 ${
            statePill === "Speaking"
              ? "mr-pill-coral"
              : statePill === "Approved"
                ? "mr-pill-ink"
                : statePill === "Connected" || statePill === "Waiting"
                  ? "mr-pill-white"
                  : "mr-pill-sky"
          }`}
        >
          {(statePill === "Connected" || statePill === "Speaking") && (
            <i className="mr-dot" aria-hidden="true" />
          )}
          {statePill}
        </span>
      </BrandBar>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col gap-3.5 px-3.5 py-4 pb-[max(2rem,env(safe-area-inset-bottom))] sm:gap-4 sm:px-4 sm:py-5">
        {/* Room & Identity Card */}
        <header className="flex items-center justify-between gap-3 rounded-[20px] border-[2.5px] border-ink bg-white px-4 py-2.5 shadow-[4px_4px_0_#1a1a1a]">
          <div className="min-w-0">
            <h1 className="mr-display truncate text-xl text-ink" dir="auto">
              {snapshot?.title ?? roomInfo.title}
            </h1>
            <p className="truncate text-xs font-medium text-ink/75" dir="auto">
              Joined as <strong className="font-bold text-ink">{participant.displayName}</strong>
            </p>
          </div>
          <span className="mr-pill mr-pill-cream shrink-0 font-mono text-[11px]">
            {roomInfo.publicCode}
          </span>
        </header>

        {noticeMessage && (
          <div
            role="status"
            className="rounded-2xl border-2 border-ink bg-skyCard px-4 py-3 text-sm font-bold text-ink shadow-[3px_3px_0_#1a1a1a]"
          >
            {noticeMessage}
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="rounded-2xl border-2 border-ink bg-coral px-4 py-3 text-sm font-bold text-ink shadow-[3px_3px_0_#1a1a1a]"
          >
            {errorMessage}
          </div>
        )}

        {/* Subtle Host Talkback Indicator & 1-Tap Autoplay Unlock Fallback */}
        {!isEnded && hostSpeaking && (
          <div
            data-testid="host-speaking-indicator"
            role="status"
            className="flex items-center justify-between gap-2 rounded-2xl border-2 border-ink bg-electricBlue px-4 py-2.5 text-sm font-extrabold text-ink shadow-[3px_3px_0_#1a1a1a]"
          >
            <span className="inline-flex items-center gap-2">
              <i className="mr-dot" aria-hidden="true" />
              Host is speaking
            </span>
          </div>
        )}

        {!isEnded && audioPlaybackBlocked && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border-2 border-ink bg-peach px-3.5 py-2.5 text-xs font-bold text-ink shadow-[3px_3px_0_#1a1a1a]">
            <span>Browser blocked audio autoplay for host reply.</span>
            <button
              type="button"
              data-testid="unlock-host-audio"
              onClick={() => void handleUnlockHostAudio()}
              className="mr-btn mr-btn-coral mr-btn-sm w-full shrink-0 px-3.5 py-2 text-xs sm:w-auto sm:py-1.5"
            >
              Tap to Hear Host
            </button>
          </div>
        )}

        {/* Room Ended State */}
        {isEnded ? (
          <section className="mr-card-peach p-6 text-center">
            <h2 className="mr-display text-2xl text-ink">Room Ended</h2>
            <p className="mt-1 text-sm font-medium text-ink/80">
              This session has ended. Thank you for participating.
            </p>
          </section>
        ) : isReloadedActiveSpeaker ? (
          /* Stranded-Turn Recovery Card after page reload while activeSpeaker */
          <section className="mr-card-peach flex flex-col gap-4 p-5">
            <div>
              <span className="mr-pill mr-pill-coral font-mono text-[11px] uppercase">
                Page Reloaded Mid-Turn
              </span>
              <h2 className="mr-display mt-2 text-2xl text-ink">
                Your microphone connection was cleared on reload
              </h2>
              <p className="mt-1 text-sm font-medium text-ink/85">
                For security, browser microphone tokens are not saved across refreshes. Tap{" "}
                <strong>Finish</strong> to release the floor cleanly, or ask the host to re-approve
                your turn.
              </p>
            </div>
            <button
              type="button"
              disabled={finishing}
              onClick={() => void handleFinishSpeaking()}
              className="mr-btn mr-btn-ink min-h-14 w-full px-5 py-3 text-base"
            >
              {finishing ? "Finishing Turn…" : "Finish Turn"}
            </button>
          </section>
        ) : turnPhase === "APPROVED_READY" || turnPhase === "ARMING" ? (
          /* Step 3a — Approved: Enable Mic Gesture */
          <section className="mr-card-peach flex flex-col gap-3.5 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="mr-pill mr-pill-ink font-mono text-xs uppercase">
                Host approved your turn
              </span>
              <span className="mr-pill mr-pill-white font-mono text-xs">
                {formatCountdown(activeGrant?.armDeadlineAt ?? null, nowMs)}
              </span>
            </div>

            <div>
              <h2 className="mr-display text-2xl text-ink sm:text-3xl">
                Allow browser microphone access
              </h2>
              <p className="mt-1.5 text-xs font-medium text-ink/80 sm:text-sm">
                Tap <strong>ENABLE MIC</strong> below to connect muted. You will only transmit audio
                while holding the talk button.
              </p>
            </div>

            <button
              type="button"
              disabled={turnPhase === "ARMING"}
              onClick={() => void handleEnableMic()}
              className="mr-btn mr-btn-ink min-h-14 w-full px-5 py-3.5 text-base tracking-wide sm:min-h-16 sm:px-6 sm:py-4 sm:text-lg"
            >
              {turnPhase === "ARMING" ? "CONNECTING MIC…" : "ENABLE MIC"}
            </button>

            <button
              type="button"
              disabled={finishing}
              onClick={() => void handleFinishSpeaking()}
              className="mr-btn mr-btn-cream min-h-12 w-full px-4 py-2.5 text-sm"
            >
              Cancel Turn
            </button>
          </section>
        ) : turnPhase === "ARMED" ? (
          /* Step 3b — Armed: Hold-to-Talk (PTT) */
          <section
            className={`${isTransmitting ? "mr-card-coral" : "mr-card-ink"} flex flex-col gap-4 p-5`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                className={`mr-pill font-mono text-xs uppercase ${
                  isTransmitting ? "mr-pill-ink" : "mr-pill-cream"
                }`}
              >
                {isTransmitting && <i className="mr-dot !bg-coral" aria-hidden="true" />}
                {isTransmitting ? "ON AIR — SPEAKING" : "You Have the Mic!"}
              </span>
              <span
                className="mr-pill mr-pill-white font-mono text-xs"
                data-testid="turn-countdown"
              >
                {snapshot?.activeSpeaker?.slotDeadlineAt
                  ? formatCountdown(snapshot.activeSpeaker.slotDeadlineAt, nowMs)
                  : activeGrant
                    ? `${activeGrant.maxSlotSeconds}s max`
                    : ""}
              </span>
            </div>

            <div className="text-center">
              <p
                className={`text-sm font-extrabold ${
                  isTransmitting ? "text-ink" : "text-cream"
                }`}
              >
                {isTransmitting ? "Live — speak clearly now" : "Mic ready — hold to talk"}
              </p>
              <p
                className={`mt-0.5 text-xs font-medium ${
                  isTransmitting ? "text-ink/80" : "text-skyCard"
                }`}
              >
                Hold phone ~3 inches from your mouth. Keep away from speakers.
              </p>
            </div>

            <HoldToTalkButton
              disabled={finishing}
              isTransmitting={isTransmitting}
              onTransmitChange={handleTransmitChange}
            />

            {diagEnabled && (
              <div
                data-testid="attendee-ice-pill"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-ink bg-cream px-3 py-2 font-mono text-[11px] font-bold text-ink"
              >
                <span>
                  ICE: {iceDiag ? iceDiag.localCandidateType : "probing…"}
                  {iceDiag?.protocol ? ` (${iceDiag.protocol.toUpperCase()})` : ""}
                  {iceDiag?.currentRoundTripTimeMs !== null &&
                  iceDiag?.currentRoundTripTimeMs !== undefined
                    ? ` · RTT ${iceDiag.currentRoundTripTimeMs}ms`
                    : ""}
                </span>
                {forceRelay && (
                  <span className="mr-pill mr-pill-sky !px-2 !py-0 !text-[10px] uppercase">
                    TURN/TLS Relay Only
                  </span>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={finishing}
              onClick={() => void handleFinishSpeaking()}
              className="mr-btn mr-btn-cream min-h-12 w-full px-5 py-2.5 text-base sm:min-h-14 sm:py-3"
            >
              {finishing ? "Finishing…" : "Finish"}
            </button>
          </section>
        ) : (
          /* Step 2 — Waiting Room (Control Plane Only) */
          <>
            {otherActiveSpeaker && (
              <section className="flex items-center justify-between gap-3 rounded-2xl border-2 border-ink bg-coral px-4 py-2.5 text-sm text-ink shadow-[3px_3px_0_#1a1a1a]">
                <span className="mr-pill mr-pill-ink font-mono text-[11px] uppercase">
                  <i className="mr-dot !bg-coral" aria-hidden="true" />
                  ON AIR
                </span>
                <span className="min-w-0 flex-1 truncate font-extrabold" dir="auto">
                  {otherActiveSpeaker.displayName}
                  {otherActiveSpeaker.seatLabel ? ` • ${otherActiveSpeaker.seatLabel}` : ""}
                </span>
              </section>
            )}

            {/* Primary Voice Queue Action */}
            {myVoiceRequest ? (
              <section className="mr-card-sky flex flex-col items-center gap-3 p-6 text-center">
                <span className="mr-pill mr-pill-white font-mono text-xs uppercase">
                  Hand Raised
                </span>
                <div className="mr-queue-num" aria-hidden="true">
                  #{myVoiceRank > 0 ? myVoiceRank : "…"}
                </div>
                <div className="text-lg font-extrabold text-ink" data-testid="queue-rank">
                  {myVoiceRank > 0 ? `In Queue — Position #${myVoiceRank}` : "In Queue"}
                </div>
                <p className="text-xs font-medium text-ink/80">
                  Keep this tab open while waiting in the queue.
                </p>
                <button
                  type="button"
                  disabled={cancellingId === myVoiceRequest.id}
                  onClick={() => void handleCancelRequest(myVoiceRequest.id)}
                  className="mr-btn mr-btn-cream min-h-12 w-full px-4 py-2.5 text-sm"
                >
                  {cancellingId === myVoiceRequest.id ? "Cancelling…" : "Cancel Request"}
                </button>
              </section>
            ) : (
              <section className="mr-card-peach flex flex-col items-center gap-4 p-6 text-center">
                <button
                  type="button"
                  disabled={submittingVoice || Boolean(snapshot?.locked)}
                  onClick={() => void handleRaiseHand()}
                  className="mr-big-circle flex flex-col items-center justify-center gap-1.5 px-4 text-center"
                >
                  <span
                    className="mr-bob-icon pointer-events-none text-3xl leading-none"
                    aria-hidden="true"
                  >
                    ✋
                  </span>
                  <span className="text-xl leading-tight tracking-wide">
                    {submittingVoice ? "Raising Hand…" : "Raise Hand to Speak"}
                  </span>
                </button>
                <p className="text-xs font-semibold text-ink/75">
                  {snapshot?.locked
                    ? "Room is currently locked by the host."
                    : "Keep this tab open while waiting in the queue."}
                </p>
              </section>
            )}

            {/* Opt-In Remote Host Audio (Hybrid / Remote Mode — OFF by default in auditoriums) */}
            <section className="mr-card flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-extrabold text-ink">Remote Host Audio (Hybrid)</div>
                <p className="text-[11px] font-medium text-ink/75">
                  {remoteListenEnabled
                    ? "Connected — you will hear the host when they reply."
                    : "Off by default for in-person PA rooms."}
                </p>
              </div>
              <button
                type="button"
                data-testid="toggle-remote-listen"
                disabled={remoteListenConnecting}
                onClick={() => void handleToggleRemoteListen()}
                className={`mr-btn mr-btn-sm min-h-11 w-full shrink-0 px-3.5 py-2 text-xs sm:w-auto ${
                  remoteListenEnabled ? "mr-btn-electric" : "mr-btn-cream"
                }`}
              >
                {remoteListenConnecting
                  ? "Connecting…"
                  : remoteListenEnabled
                    ? "Stop Listening"
                    : "Listen to Host (Remote)"}
              </button>
            </section>

            {/* Secondary Panel — Ask a Text Question */}
            <section className="mr-card flex flex-col gap-3 p-5">
              <h2 className="mr-display text-2xl text-ink">Ask a Text Question</h2>
              <form onSubmit={(e) => void handleSubmitText(e)} className="flex flex-col gap-3">
                <textarea
                  aria-label="Ask a Text Question"
                  dir="auto"
                  rows={3}
                  maxLength={LIMITS.textQuestionMax}
                  placeholder="Type your question for the speaker…"
                  value={textQuestion}
                  onChange={(e) => setTextQuestion(e.target.value)}
                  className="mr-input text-sm"
                />
                <div className="flex items-center justify-between gap-3">
                  <span className="font-mono text-xs font-bold text-ink/65">
                    {textQuestion.length}/{LIMITS.textQuestionMax}
                  </span>
                  <button
                    type="submit"
                    disabled={
                      submittingText ||
                      textQuestion.trim().length === 0 ||
                      Boolean(snapshot?.locked)
                    }
                    className="mr-btn mr-btn-ink min-h-12 px-5 py-2.5 text-sm"
                  >
                    {submittingText ? "Sending…" : "Send Question"}
                  </button>
                </div>
              </form>

              {myTextRequests.length > 0 && (
                <ul className="mt-1 flex flex-col border-t-2 border-dashed border-divider pt-2">
                  {myTextRequests.map((q) => (
                    <li
                      key={q.id}
                      className="mr-queue-row flex items-start justify-between gap-2 py-2.5 text-xs"
                    >
                      <p className="whitespace-pre-wrap font-semibold text-ink" dir="auto">
                        {q.textBody}
                      </p>
                      <button
                        type="button"
                        disabled={cancellingId === q.id}
                        onClick={() => void handleCancelRequest(q.id)}
                        className="mr-btn mr-btn-cream mr-btn-sm shrink-0 px-2.5 py-1 text-[11px]"
                      >
                        Withdraw
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        {/* Mic-Denied Recovery Modal (NotAllowedError) */}
        {micDeniedOpen && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Microphone Permission Needed"
            className="fixed inset-0 z-50 flex items-center justify-center bg-ink/75 p-5"
          >
            <div className="mr-card-peach flex w-full max-w-sm flex-col gap-4 p-5">
              <h2 className="mr-display text-2xl text-ink">Microphone Access Blocked</h2>
              <p className="text-sm font-medium text-ink/85">
                Your browser blocked microphone permission. The host approved your turn, but your
                browser also needs permission to use your mic:
              </p>
              <ul className="list-disc space-y-1.5 pl-5 text-xs font-semibold text-ink/85">
                <li>
                  <strong>iPhone (Safari):</strong> Tap the <strong>AA</strong> or lock icon in the
                  address bar → <strong>Website Settings</strong> → <strong>Microphone</strong> →{" "}
                  <strong>Allow</strong>.
                </li>
                <li>
                  <strong>Android (Chrome):</strong> Tap the lock / tune icon beside the URL →{" "}
                  <strong>Permissions</strong> → enable <strong>Microphone</strong>.
                </li>
              </ul>
              <div className="flex flex-col gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleEnableMic()}
                  className="mr-btn mr-btn-ink min-h-12 w-full px-4 py-2.5 text-sm"
                >
                  Try Enable Mic Again
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMicDeniedOpen(false);
                    void handleFinishSpeaking();
                  }}
                  className="mr-btn mr-btn-cream min-h-12 w-full px-4 py-2.5 text-sm"
                >
                  Cancel Turn
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
