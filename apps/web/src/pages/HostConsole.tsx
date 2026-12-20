import type { ActiveSpeaker, RoomSnapshot } from "@micrelay/contracts";
import { QRCodeSVG } from "qrcode.react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { AudioMeter } from "../components/AudioMeter.js";
import { HoldToTalkButton } from "../components/HoldToTalkButton.js";
import { defaultApiClient, type ApiClient } from "../lib/apiClient.js";
import { EMPTY_HOST_TELEMETRY, type HostAudioTelemetry } from "../lib/audioConstraints.js";
import {
  HOST_DSP_DEFAULTS,
  HPF_FREQ_MAX_HZ,
  HPF_FREQ_MIN_HZ,
  HostAudioEngine,
  MASTER_GAIN_DEFAULT,
  MASTER_GAIN_MAX,
  MASTER_GAIN_MIN,
  type AudioMeterReading,
  type AudioOutputDevice,
  type HostDspConfig,
} from "../lib/hostAudioEngine.js";
import {
  connectHostReceiveOnly,
  type ConnectHostReceiveOnlyOptions,
  type HostConnectionState,
  type HostRoomConnection,
} from "../lib/livekitClient.js";
import {
  buildHostRecoveryUrl,
  buildProjectorUrl,
  resolveHostSession,
  type StoredHostSession,
} from "../lib/session.js";
import {
  connectControlSocket,
  reconcileSnapshot,
  type ControlSocketCallbacks,
  type ControlSocketHandle,
  type SocketConnectionStatus,
} from "../lib/socketClient.js";
import {
  createScreenWakeLockController,
  type CreateWakeLockOptions,
  type ScreenWakeLockController,
  type WakeLockStatus,
} from "../lib/wakeLock.js";

const HOST_HYGIENE_ITEMS = [
  "Plug laptop into wired AC power (avoid battery-saver throttling).",
  "Disable OS sleep and screen saver for the duration of the event.",
  "Keep this Host Console in its own dedicated browser window (not a background tab).",
  "Exclude this site from Chrome Memory Saver / browser tab discard.",
  "Keep a physical PA mixer channel mute fader within arm's reach.",
] as const;

export interface HostConsoleProps {
  apiClient?: ApiClient;
  createEngine?: () => HostAudioEngine;
  connectHostAudio?: (options: ConnectHostReceiveOnlyOptions) => Promise<HostRoomConnection>;
  connectSocket?: (
    roomId: string,
    token: string,
    callbacks: ControlSocketCallbacks
  ) => ControlSocketHandle;
  createWakeLock?: (options: CreateWakeLockOptions) => ScreenWakeLockController;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-000000000000";
}

function matchesAdr023SessionIdentity(remoteIdentity: string, sessionId: string): boolean {
  const expectedPrefix = sessionId.replace(/-/g, "").slice(0, 8).toLowerCase();
  if (expectedPrefix.length < 8) return false;
  return remoteIdentity.toLowerCase().endsWith(`.${expectedPrefix}`);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true']"));
}

function formatCountdown(targetIso: string | null, nowMs: number): string {
  if (!targetIso) return "00:00";
  const remainingSec = Math.max(0, Math.ceil((Date.parse(targetIso) - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function HostConsole({
  apiClient = defaultApiClient,
  createEngine = () => new HostAudioEngine(),
  connectHostAudio = connectHostReceiveOnly,
  connectSocket = connectControlSocket,
  createWakeLock = createScreenWakeLockController,
}: HostConsoleProps) {
  const { roomId = "" } = useParams<{ roomId: string }>();
  const [searchParams] = useSearchParams();
  const forceRelay = searchParams.get("forceRelay") === "1";

  const [session] = useState<StoredHostSession | null>(() =>
    roomId ? resolveHostSession(roomId) : null
  );
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [socketStatus, setSocketStatus] = useState<SocketConnectionStatus>("connecting");
  const [audioStarted, setAudioStarted] = useState(false);
  const [audioStatus, setAudioStatus] = useState<HostConnectionState | "idle">("idle");
  const [audioConnecting, setAudioConnecting] = useState(false);
  const [meter, setMeter] = useState<AudioMeterReading>({ rms: 0, peakDbfs: -60 });
  const [muted, setMuted] = useState(false);
  const [talkbackEnabled, setTalkbackEnabled] = useState(false);
  const [talkbackEnabling, setTalkbackEnabling] = useState(false);
  const [talkbackTransmitting, setTalkbackTransmitting] = useState(false);
  const [masterGain, setMasterGain] = useState(MASTER_GAIN_DEFAULT);
  const [dspDrawerOpen, setDspDrawerOpen] = useState(false);
  const [dspConfig, setDspConfig] = useState<HostDspConfig>(() => ({ ...HOST_DSP_DEFAULTS }));
  const [outputSelectionSupported, setOutputSelectionSupported] = useState(false);
  const [outputDevices, setOutputDevices] = useState<AudioOutputDevice[]>([]);
  const [selectedOutputId, setSelectedOutputId] = useState("");
  const [outputNotice, setOutputNotice] = useState<string | null>(null);
  const [telemetryOpen, setTelemetryOpen] = useState(false);
  const [telemetry, setTelemetry] = useState<HostAudioTelemetry>(() => ({
    ...EMPTY_HOST_TELEMETRY,
  }));
  const [wakeLockStatus, setWakeLockStatus] = useState<WakeLockStatus>("inactive");
  const [hygieneOpen, setHygieneOpen] = useState(false);
  const [hygieneChecked, setHygieneChecked] = useState<boolean[]>(() =>
    HOST_HYGIENE_ITEMS.map(() => false)
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [approvingRequestId, setApprovingRequestId] = useState<string | null>(null);
  const [endingRoom, setEndingRoom] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const socketRef = useRef<ControlSocketHandle | null>(null);
  const engineRef = useRef<HostAudioEngine | null>(null);
  const audioRoomRef = useRef<HostRoomConnection | null>(null);
  const wakeLockRef = useRef<ScreenWakeLockController | null>(null);
  const snapshotRef = useRef<RoomSnapshot | null>(null);
  const activeSpeakerRef = useRef<ActiveSpeaker | null>(null);
  const subscribedIdentityRef = useRef<string | null>(null);
  const ackedSessionIdRef = useRef<string | null>(null);
  const cutInFlightRef = useRef(false);
  const approvingInFlightRef = useRef(false);
  const audioStartedRef = useRef(false);
  const mutedRef = useRef(false);
  const talkbackEnabledRef = useRef(false);
  const talkbackTransmittingRef = useRef(false);
  const dspConfigRef = useRef<HostDspConfig>(dspConfig);
  const selectedOutputIdRef = useRef(selectedOutputId);
  const lastLevelEmitMsRef = useRef(0);
  const relayedNonZeroLevelRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  snapshotRef.current = snapshot;
  activeSpeakerRef.current = snapshot?.activeSpeaker ?? null;
  audioStartedRef.current = audioStarted;
  mutedRef.current = muted;
  talkbackEnabledRef.current = talkbackEnabled;
  talkbackTransmittingRef.current = talkbackTransmitting;
  dspConfigRef.current = dspConfig;
  selectedOutputIdRef.current = selectedOutputId;

  const getOrCreateEngine = useCallback((): HostAudioEngine => {
    if (!engineRef.current) {
      engineRef.current = createEngine();
    }
    return engineRef.current;
  }, [createEngine]);

  const refreshOutputDevices = useCallback(async () => {
    const engine = getOrCreateEngine();
    const supported = engine.isOutputSelectionSupported();
    if (mountedRef.current) {
      setOutputSelectionSupported(supported);
    }
    if (!supported) {
      return;
    }

    const devices = await engine.listAudioOutputDevices();
    if (!mountedRef.current) return;
    setOutputDevices(devices);

    // Safeguard: if a previously selected non-default USB/external output disappeared
    // (e.g., unplugged), fall back automatically to Default System Output ("") with a notice.
    const currentId = selectedOutputIdRef.current;
    if (currentId !== "" && !devices.some((d) => d.deviceId === currentId)) {
      selectedOutputIdRef.current = "";
      setSelectedOutputId("");
      setOutputNotice(
        "Selected audio output disconnected — reverted to Default System Output."
      );
      await engine.setOutputDevice("");
    }
  }, [getOrCreateEngine]);

  const emitZeroHostLevelIfNeeded = useCallback(() => {
    if (relayedNonZeroLevelRef.current) {
      relayedNonZeroLevelRef.current = false;
      lastLevelEmitMsRef.current = Date.now();
      socketRef.current?.emitHostLevel(0);
    }
  }, []);

  const stopHostTalkbackTransmit = useCallback(() => {
    const wasTransmitting = talkbackTransmittingRef.current;
    talkbackTransmittingRef.current = false;
    if (mountedRef.current) {
      setTalkbackTransmitting(false);
    }
    if (wasTransmitting) {
      void audioRoomRef.current?.setHostTransmitting?.(false).catch(() => undefined);
    }
    // Always restore local host playback mute state & resume AudioContext if suspended.
    engineRef.current?.setMuted(mutedRef.current);
    engineRef.current?.ensurePlaybackActive?.();
  }, []);

  const cleanupForEndedRoom = useCallback(() => {
    talkbackTransmittingRef.current = false;
    talkbackEnabledRef.current = false;

    const sock = socketRef.current;
    socketRef.current = null;
    if (sock) {
      sock.disconnect();
    }

    const audioRoom = audioRoomRef.current;
    audioRoomRef.current = null;
    if (audioRoom) {
      void audioRoom.disconnect().catch(() => undefined);
    }

    engineRef.current?.setTalkbackActive?.(false);
    engineRef.current?.detachRemoteTrack();
    subscribedIdentityRef.current = null;
    ackedSessionIdRef.current = null;
    void wakeLockRef.current?.release();

    if (mountedRef.current) {
      setSocketStatus("disconnected");
      setAudioStarted(false);
      setAudioStatus("idle");
      setTalkbackEnabled(false);
      setTalkbackEnabling(false);
      setTalkbackTransmitting(false);
      setTelemetryOpen(false);
      setTelemetry({ ...EMPTY_HOST_TELEMETRY });
      setShowQrModal(false);
      setConfirmEndOpen(false);
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    if (!mountedRef.current) return;
    setToastMessage(msg);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      if (mountedRef.current) {
        setToastMessage(null);
      }
    }, 2500);
  }, []);

  /**
   * Race-safe ADR-024 `ack-live` confirmation:
   * Matches the subscribed LiveKit participant identity against `activeSpeaker.sessionId`
   * regardless of whether `TrackSubscribed` arrived before or after `speaker:approved`.
   */
  const tryAckActiveSession = useCallback(() => {
    const hostToken = session?.hostToken;
    const active = activeSpeakerRef.current;
    const subscribedId = subscribedIdentityRef.current;
    if (!hostToken || !roomId || !active || !subscribedId) return;
    if (active.trackLiveAt !== null) return;
    if (ackedSessionIdRef.current === active.sessionId) return;
    if (!matchesAdr023SessionIdentity(subscribedId, active.sessionId)) return;

    const targetSessionId = active.sessionId;
    ackedSessionIdRef.current = targetSessionId;

    void apiClient
      .ackTrackLive(roomId, hostToken, targetSessionId)
      .then((nextSnap) => {
        if (mountedRef.current) {
          setSnapshot(nextSnap);
        }
      })
      .catch(() => {
        // Clear guard on transient failure so a subsequent update/reconnect can retry.
        if (ackedSessionIdRef.current === targetSessionId) {
          ackedSessionIdRef.current = null;
        }
      });
  }, [apiClient, roomId, session?.hostToken]);

  // Reset projector audio level to 0 whenever activeSpeaker transitions to null.
  useEffect(() => {
    if (!snapshot?.activeSpeaker) {
      emitZeroHostLevelIfNeeded();
    }
  }, [emitZeroHostLevelIfNeeded, snapshot?.activeSpeaker]);

  // Re-evaluate ack-live whenever activeSpeaker changes (covers TrackSubscribed arriving first).
  useEffect(() => {
    tryAckActiveSession();
  }, [snapshot?.activeSpeaker?.sessionId, snapshot?.activeSpeaker?.trackLiveAt, tryAckActiveSession]);

  // Feature-detect output device switching safely before Start Audio Engine and track devicechange.
  useEffect(() => {
    if (!session?.hostToken || !roomId) return;
    void refreshOutputDevices();

    const mediaDevices =
      typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.addEventListener !== "function") {
      return;
    }

    const onDeviceChange = () => {
      void refreshOutputDevices();
    };
    mediaDevices.addEventListener("devicechange", onDeviceChange);
    return () => {
      mediaDevices.removeEventListener("devicechange", onDeviceChange);
    };
  }, [refreshOutputDevices, roomId, session?.hostToken]);

  // Best-effort Host Screen Wake Lock while console is open on an active room (T2.5).
  useEffect(() => {
    if (!session?.hostToken || !roomId) return;
    const controller = createWakeLock({
      onStatusChange: (status) => {
        if (mountedRef.current) {
          setWakeLockStatus(status);
        }
      },
    });
    wakeLockRef.current = controller;
    setWakeLockStatus(controller.getStatus());

    if (snapshotRef.current?.status !== "ENDED") {
      void controller.acquire();
    }

    return () => {
      wakeLockRef.current = null;
      void controller.dispose();
    };
  }, [createWakeLock, roomId, session?.hostToken]);

  // Poll WebRTC getStats() ONLY while the Telemetry drawer is open and host audio is connected (T2.5).
  // Strictly guarded by `cancelled` so an in-flight promise never updates state after close/unmount.
  useEffect(() => {
    if (!telemetryOpen || audioStatus !== "connected" || snapshot?.status === "ENDED") {
      return;
    }

    let cancelled = false;
    const poll = async () => {
      const conn = audioRoomRef.current;
      if (!conn?.getTelemetry) {
        if (!cancelled && mountedRef.current) {
          setTelemetry({ ...EMPTY_HOST_TELEMETRY });
        }
        return;
      }
      try {
        const reading = await conn.getTelemetry();
        if (!cancelled && mountedRef.current) {
          setTelemetry(reading);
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
  }, [audioStatus, snapshot?.status, telemetryOpen]);

  // 1-second clock for live grace / slot countdowns while a speaker is active.
  useEffect(() => {
    if (!snapshot?.activeSpeaker) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [snapshot?.activeSpeaker]);

  // Load initial snapshot and connect authenticated control-plane Socket.IO.
  useEffect(() => {
    mountedRef.current = true;
    const hostToken = session?.hostToken;
    if (!roomId || !hostToken) {
      return () => {
        mountedRef.current = false;
      };
    }

    let cancelled = false;

    void apiClient
      .getRoomSnapshot(roomId, hostToken)
      .then((initialSnap) => {
        if (!cancelled && mountedRef.current) {
          setSnapshot(initialSnap);
          if (initialSnap.status === "ENDED") {
            cleanupForEndedRoom();
          }
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && mountedRef.current) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load room");
        }
      });

    const socket = connectSocket(roomId, hostToken, {
      onStatusChange: (status) => {
        if (mountedRef.current) setSocketStatus(status);
      },
      onSnapshot: (snap) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => reconcileSnapshot(prev, snap));
        if (
          ackedSessionIdRef.current !== null &&
          snap.activeSpeaker?.sessionId !== ackedSessionIdRef.current
        ) {
          ackedSessionIdRef.current = null;
        }
        if (snap.status === "ENDED") {
          cleanupForEndedRoom();
        }
      },
      onParticipantCountChange: (participantCount, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, participantCount, version } : prev));
      },
      onQueueUpdated: (queue, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, queue, version } : prev));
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
        ackedSessionIdRef.current = null;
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
        cleanupForEndedRoom();
      },
      onTerminalDisconnect: (code) => {
        if (!mountedRef.current) return;
        if (code === "ROOM_ENDED") {
          setSnapshot((prev) =>
            prev ? { ...prev, status: "ENDED", activeSpeaker: null, spotlightQuestion: null } : prev
          );
          cleanupForEndedRoom();
        }
      },
      onControlError: (err) => {
        if (!mountedRef.current) return;
        setErrorMessage(`${err.code}: ${err.message}`);
      },
    });
    socketRef.current = socket;

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      socket.disconnect();
      socketRef.current = null;

      const audioRoom = audioRoomRef.current;
      audioRoomRef.current = null;
      if (audioRoom) {
        void audioRoom.disconnect().catch(() => undefined);
      }

      const engine = engineRef.current;
      engineRef.current = null;
      if (engine) {
        void engine.dispose().catch(() => undefined);
      }
    };
  }, [apiClient, cleanupForEndedRoom, connectSocket, roomId, session?.hostToken]);

  const handleCut = useCallback(async () => {
    const hostToken = session?.hostToken;
    const snap = snapshotRef.current;
    if (!hostToken || !roomId) return;
    if (!snap || (snap.activeSpeaker === null && snap.status !== "REVOKING")) return;
    if (cutInFlightRef.current) return;

    cutInFlightRef.current = true;
    setErrorMessage(null);
    showToast("Mute sent");

    try {
      const nextSnap = await apiClient.cutActiveSpeaker(roomId, hostToken, generateIdempotencyKey());
      if (mountedRef.current) {
        setSnapshot(nextSnap);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to mute speaker");
      }
    } finally {
      cutInFlightRef.current = false;
    }
  }, [apiClient, roomId, session?.hostToken, showToast]);

  /**
   * Safety-critical global capture-phase Spacebar Cut (docs/UI_SPEC.md, audio-dsp-and-ux.md #6):
   * Always prevents default + stops propagation for Space outside form fields so a panicked
   * double-tap right after cutting can NEVER accidentally trigger a focused Approve button.
   */
  useEffect(() => {
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      if (e.repeat) return;

      // Always immediately mute active Host Talkback on Spacebar emergency press.
      if (talkbackTransmittingRef.current) {
        stopHostTalkbackTransmit();
      }

      const snap = snapshotRef.current;
      if (snap && (snap.activeSpeaker !== null || snap.status === "REVOKING")) {
        void handleCut();
      }
    };

    window.addEventListener("keydown", onKeyDownCapture, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, { capture: true });
    };
  }, [handleCut, stopHostTalkbackTransmit]);

  const handleStartOrReconnectAudio = async () => {
    const hostToken = session?.hostToken;
    if (!hostToken || !roomId || audioConnecting || snapshotRef.current?.status === "ENDED") return;

    setAudioConnecting(true);
    setErrorMessage(null);

    // Tear down any previous LiveKit host room before reconnecting with a fresh token.
    stopHostTalkbackTransmit();
    talkbackEnabledRef.current = false;
    setTalkbackEnabled(false);
    engineRef.current?.setTalkbackActive?.(false);

    const prevRoom = audioRoomRef.current;
    audioRoomRef.current = null;
    if (prevRoom) {
      await prevRoom.disconnect().catch(() => undefined);
    }

    const activeEngine = getOrCreateEngine();
    activeEngine.setDspConfig(dspConfigRef.current);

    try {
      await activeEngine.init((reading) => {
        if (!mountedRef.current) return;
        setMeter(reading);
        if (audioStartedRef.current && activeSpeakerRef.current !== null && !mutedRef.current) {
          const now = Date.now();
          if (now - lastLevelEmitMsRef.current >= 125) {
            lastLevelEmitMsRef.current = now;
            const normalizedLevel = Math.min(1, Math.max(0, reading.rms));
            if (normalizedLevel > 0) {
              relayedNonZeroLevelRef.current = true;
            }
            socketRef.current?.emitHostLevel(normalizedLevel);
          }
        }
      });
      activeEngine.setMasterGain(masterGain);
      activeEngine.setMuted(muted);
      void refreshOutputDevices();

      const grant = await apiClient.issueHostMediaToken(roomId, hostToken);
      if (!mountedRef.current) return;

      const connection = await connectHostAudio({
        livekitUrl: grant.livekitUrl,
        token: grant.token,
        ...(forceRelay ? { forceRelay: true } : {}),
        onConnectionStateChanged: (nextState) => {
          if (mountedRef.current) {
            setAudioStatus(nextState);
          }
        },
        onAudioTrackSubscribed: ({ mediaStreamTrack, participantIdentity }) => {
          activeEngine.attachRemoteTrack(mediaStreamTrack);
          activeEngine.setMuted(mutedRef.current || talkbackTransmittingRef.current);
          activeEngine.ensurePlaybackActive?.();
          subscribedIdentityRef.current = participantIdentity;
          tryAckActiveSession();
        },
        onAudioTrackUnsubscribed: ({ participantIdentity }) => {
          // Guard against a late Turn #1 TrackUnsubscribed detaching Turn #2's active track.
          if (subscribedIdentityRef.current === participantIdentity) {
            activeEngine.detachRemoteTrack();
            subscribedIdentityRef.current = null;
          }
        },
        onRemoteAudioUnmuted: () => {
          activeEngine.setMuted(mutedRef.current || talkbackTransmittingRef.current);
          activeEngine.ensurePlaybackActive?.();
        },
        onDisconnected: () => {
          activeEngine.setTalkbackActive?.(false);
          activeEngine.detachRemoteTrack();
          subscribedIdentityRef.current = null;
          talkbackTransmittingRef.current = false;
          talkbackEnabledRef.current = false;
          engineRef.current?.setMuted(mutedRef.current);
          if (mountedRef.current) {
            setTalkbackTransmitting(false);
            setTalkbackEnabled(false);
            setAudioStatus(snapshotRef.current?.status === "ENDED" ? "idle" : "disconnected");
          }
        },
      });

      if (!mountedRef.current) {
        await connection.disconnect();
        return;
      }

      audioRoomRef.current = connection;
      setAudioStarted(true);
      setAudioStatus("connected");
    } catch (err) {
      if (mountedRef.current) {
        setAudioStatus(audioStarted ? "disconnected" : "idle");
        setErrorMessage(err instanceof Error ? err.message : "Failed to start host audio engine");
      }
    } finally {
      if (mountedRef.current) {
        setAudioConnecting(false);
      }
    }
  };

  const handleToggleMute = () => {
    const nextMuted = !muted;
    setMuted(nextMuted);
    mutedRef.current = nextMuted;
    if (nextMuted && talkbackTransmittingRef.current) {
      // Panic Mute immediately cuts active Host Talkback as well as speaker output.
      talkbackTransmittingRef.current = false;
      setTalkbackTransmitting(false);
      void audioRoomRef.current?.setHostTransmitting?.(false).catch(() => undefined);
    }
    engineRef.current?.setMuted(nextMuted || talkbackTransmittingRef.current);
    if (nextMuted) {
      emitZeroHostLevelIfNeeded();
    }
  };

  const handleToggleTalkback = async () => {
    const room = audioRoomRef.current;
    if (!room || !audioStarted || audioStatus !== "connected" || snapshotRef.current?.status === "ENDED") {
      return;
    }
    if (talkbackEnabling) return;

    if (talkbackEnabledRef.current) {
      setTalkbackEnabling(true);
      setErrorMessage(null);
      try {
        stopHostTalkbackTransmit();
        await room.disableTalkback?.();
        engineRef.current?.setTalkbackActive?.(false);
        engineRef.current?.setMuted(mutedRef.current);
        engineRef.current?.ensurePlaybackActive?.();
        talkbackEnabledRef.current = false;
        if (mountedRef.current) {
          setTalkbackEnabled(false);
          showToast("Host Talkback disabled");
        }
      } catch (err) {
        engineRef.current?.setTalkbackActive?.(false);
        talkbackEnabledRef.current = false;
        if (mountedRef.current) {
          setTalkbackEnabled(false);
          setErrorMessage(
            err instanceof Error ? err.message : "Failed to disable Talkback cleanly"
          );
        }
      } finally {
        if (mountedRef.current) {
          setTalkbackEnabling(false);
        }
      }
      return;
    }

    if (!room.enableTalkback) {
      setErrorMessage("Host Talkback is not supported by this audio connection.");
      return;
    }

    setTalkbackEnabling(true);
    setErrorMessage(null);
    try {
      await room.enableTalkback();
      if (!mountedRef.current || audioRoomRef.current !== room) {
        await room.disableTalkback?.().catch(() => undefined);
        return;
      }
      talkbackEnabledRef.current = true;
      setTalkbackEnabled(true);
      // Keep incoming attendee audio live while Talkback is armed (idle); only mute while holding PTT.
      engineRef.current?.setTalkbackActive?.(true);
      engineRef.current?.setMuted(mutedRef.current || talkbackTransmittingRef.current);
      engineRef.current?.ensurePlaybackActive?.();
      showToast("Talkback armed (muted) — hold to reply");
    } catch (err) {
      talkbackEnabledRef.current = false;
      engineRef.current?.setTalkbackActive?.(false);
      if (mountedRef.current) {
        setTalkbackEnabled(false);
        setErrorMessage(
          err instanceof Error
            ? `Unable to enable Talkback microphone: ${err.message}`
            : "Unable to enable Talkback microphone"
        );
      }
    } finally {
      if (mountedRef.current) {
        setTalkbackEnabling(false);
      }
    }
  };

  const handleTalkbackTransmitChange = useCallback(
    (active: boolean) => {
      if (!active) {
        stopHostTalkbackTransmit();
        return;
      }

      const room = audioRoomRef.current;
      if (
        !room ||
        !talkbackEnabledRef.current ||
        !audioStartedRef.current ||
        snapshotRef.current?.status === "ENDED"
      ) {
        return;
      }

      talkbackTransmittingRef.current = true;
      setTalkbackTransmitting(true);
      // Duck/mute local host speaker playback while holding Talkback to prevent acoustic echo loops.
      engineRef.current?.setMuted(true);
      emitZeroHostLevelIfNeeded();
      void room.setHostTransmitting?.(true).catch((err: unknown) => {
        stopHostTalkbackTransmit();
        if (mountedRef.current) {
          setErrorMessage(err instanceof Error ? err.message : "Unable to transmit talkback audio");
        }
      });
    },
    [emitZeroHostLevelIfNeeded, stopHostTalkbackTransmit]
  );

  const handleGainChange = (nextGain: number) => {
    setMasterGain(nextGain);
    engineRef.current?.setMasterGain(nextGain);
  };

  const handleUpdateDsp = (partial: Partial<HostDspConfig>) => {
    const engine = getOrCreateEngine();
    const updated = engine.setDspConfig(partial);
    dspConfigRef.current = updated;
    setDspConfig(updated);
  };

  const handleSelectOutputDevice = async (deviceId: string) => {
    setOutputNotice(null);
    const engine = getOrCreateEngine();
    const result = await engine.setOutputDevice(deviceId);
    if (!mountedRef.current) return;

    if (result.ok) {
      selectedOutputIdRef.current = result.deviceId;
      setSelectedOutputId(result.deviceId);
    } else {
      selectedOutputIdRef.current = "";
      setSelectedOutputId("");
      setOutputNotice(result.message);
    }
  };

  const handleTestTone = () => {
    try {
      engineRef.current?.playTestTone();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Start Audio Engine first");
    }
  };

  const handleApprove = async (requestId: string) => {
    const snap = snapshotRef.current;
    if (!session?.hostToken || !roomId) return;
    if (
      approvingInFlightRef.current ||
      !snap ||
      snap.activeSpeaker !== null ||
      snap.status === "REVOKING" ||
      snap.status === "ENDED"
    ) {
      return;
    }

    approvingInFlightRef.current = true;
    setApprovingRequestId(requestId);
    setErrorMessage(null);
    try {
      const { snapshot: nextSnap } = await apiClient.approveRequest(
        roomId,
        session.hostToken,
        requestId,
        generateIdempotencyKey()
      );
      if (mountedRef.current) setSnapshot(nextSnap);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to approve speaker");
      }
    } finally {
      approvingInFlightRef.current = false;
      if (mountedRef.current) {
        setApprovingRequestId(null);
      }
    }
  };

  const handleReject = async (requestId: string) => {
    if (!session?.hostToken || !roomId) return;
    setErrorMessage(null);
    try {
      const nextSnap = await apiClient.rejectRequest(
        roomId,
        session.hostToken,
        requestId,
        generateIdempotencyKey()
      );
      if (mountedRef.current) setSnapshot(nextSnap);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to reject request");
      }
    }
  };

  const handleCompleteText = async (requestId: string) => {
    if (!session?.hostToken || !roomId) return;
    setErrorMessage(null);
    try {
      const nextSnap = await apiClient.completeTextRequest(
        roomId,
        session.hostToken,
        requestId,
        generateIdempotencyKey()
      );
      if (mountedRef.current) setSnapshot(nextSnap);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to complete question");
      }
    }
  };

  const handleSpotlight = async (requestId: string | null) => {
    if (!session?.hostToken || !roomId) return;
    setErrorMessage(null);
    try {
      const nextSnap = await apiClient.setSpotlight(roomId, session.hostToken, requestId);
      if (mountedRef.current) setSnapshot(nextSnap);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to update spotlight");
      }
    }
  };

  const handleKick = async (participantId: string) => {
    if (!session?.hostToken || !roomId) return;
    setErrorMessage(null);
    try {
      const nextSnap = await apiClient.removeParticipant(
        roomId,
        session.hostToken,
        participantId,
        generateIdempotencyKey(),
        false
      );
      if (mountedRef.current) setSnapshot(nextSnap);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to kick participant");
      }
    }
  };

  const handleToggleLock = async () => {
    if (!session?.hostToken || !roomId || !snapshot) return;
    setErrorMessage(null);
    try {
      const nextSnap = await apiClient.setRoomLocked(roomId, session.hostToken, !snapshot.locked);
      if (mountedRef.current) setSnapshot(nextSnap);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to toggle room lock");
      }
    }
  };

  const handleEndRoom = async () => {
    if (!session?.hostToken || !roomId || endingRoom) return;
    setEndingRoom(true);
    setErrorMessage(null);
    try {
      const nextSnap = await apiClient.endRoom(roomId, session.hostToken);
      if (mountedRef.current) {
        setSnapshot(nextSnap);
        cleanupForEndedRoom();
      }
    } catch (err) {
      if (mountedRef.current) {
        setConfirmEndOpen(false);
        setErrorMessage(err instanceof Error ? err.message : "Failed to end room");
      }
    } finally {
      if (mountedRef.current) {
        setEndingRoom(false);
      }
    }
  };

  const copyToClipboard = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${label} copied`);
    } catch {
      showToast(`Unable to copy ${label}`);
    }
  };

  if (!session?.hostToken) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col justify-center gap-4 overflow-x-clip px-4 py-8 pb-[max(2rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-12">
        <h1 className="text-2xl font-bold text-white">Host Session Required</h1>
        <p className="text-sm text-slate-300">
          No host credentials were found in this browser for room{" "}
          <span className="font-mono">{roomId}</span>. Open your saved Host Recovery Link
          (<code className="text-emerald-300">/host/{roomId}#ht=...</code>) or create a new room.
        </p>
      </main>
    );
  }

  const projectorUrl = session.projectorToken
    ? buildProjectorUrl(roomId, session.projectorToken)
    : null;
  const recoveryUrl = buildHostRecoveryUrl(roomId, session.hostToken);
  const inviteUrl =
    session.inviteUrl ??
    (snapshot ? `${window.location.origin}/join/${snapshot.publicCode}` : null);

  const voiceQueue = (snapshot?.queue ?? []).filter((item) => item.requestType === "VOICE");
  const textQueue = (snapshot?.queue ?? []).filter((item) => item.requestType === "TEXT");
  const isRevoking = snapshot?.status === "REVOKING";
  const isEnded = snapshot?.status === "ENDED";
  const activeSpeaker = snapshot?.activeSpeaker ?? null;
  const approveDisabled =
    Boolean(activeSpeaker) || isRevoking || isEnded || approvingRequestId !== null;

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col gap-4 overflow-x-clip px-3 py-4 pb-[max(2rem,env(safe-area-inset-bottom))] sm:gap-5 sm:px-5 sm:py-6">
      {/* Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-white" dir="auto">
              {snapshot?.title ?? "Loading room…"}
            </h1>
            <span
              data-testid="socket-status"
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                isEnded
                  ? "bg-slate-700 text-slate-200"
                  : socketStatus === "connected"
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "bg-amber-500/20 text-amber-200"
              }`}
            >
              {isEnded
                ? "Ended"
                : socketStatus === "connected"
                  ? "Connected"
                  : socketStatus === "reconnecting"
                    ? "Reconnecting"
                    : socketStatus === "disconnected"
                      ? "Disconnected"
                      : "Connecting"}
            </span>
            {snapshot?.locked && !isEnded && (
              <span className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-xs font-semibold text-amber-200">
                Locked
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-300">
            <span>
              Code:{" "}
              <strong className="font-mono text-sm tracking-widest text-white">
                {snapshot?.publicCode ?? "------"}
              </strong>
            </span>
            <span>•</span>
            <span data-testid="attendee-count">
              {snapshot?.participantCount ?? 0} attendees online
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isEnded && inviteUrl && (
            <>
              <button
                type="button"
                onClick={() => void copyToClipboard(inviteUrl, "Invite link")}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Copy Invite Link
              </button>
              <button
                type="button"
                onClick={() => setShowQrModal((v) => !v)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                {showQrModal ? "Hide QR" : "Show QR"}
              </button>
            </>
          )}

          {!isEnded && projectorUrl && (
            <>
              <a
                href={projectorUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-lg border border-indigo-500/40 bg-indigo-500/15 px-3 py-1.5 text-xs font-semibold text-indigo-200 hover:bg-indigo-500/25"
              >
                Open Projector View
              </a>
              <button
                type="button"
                onClick={() => void copyToClipboard(projectorUrl, "Projector link")}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Copy Projector Link
              </button>
            </>
          )}

          {!isEnded && (
            <>
              <button
                type="button"
                onClick={() => void copyToClipboard(recoveryUrl, "Host recovery link")}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Copy Host Recovery Link
              </button>

              <button
                type="button"
                disabled={!snapshot}
                onClick={() => void handleToggleLock()}
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/20 disabled:opacity-40"
              >
                {snapshot?.locked ? "Unlock Room" : "Lock Room"}
              </button>

              <button
                type="button"
                disabled={!snapshot}
                onClick={() => setConfirmEndOpen(true)}
                className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-500/20 disabled:opacity-40"
              >
                End Room
              </button>
            </>
          )}

          {isEnded && (
            <Link
              to="/"
              className="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              Create New Room
            </Link>
          )}
        </div>
      </header>

      {isEnded && (
        <section
          role="status"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-700 bg-slate-900 p-5"
        >
          <div>
            <h2 className="text-lg font-bold text-white">Room Ended</h2>
            <p className="text-sm text-slate-300">
              All attendees have been disconnected and audio connections are closed. This room
              cannot be reopened.
            </p>
          </div>
          <Link
            to="/"
            className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Create New Room
          </Link>
        </section>
      )}

      {!isEnded && showQrModal && inviteUrl && (
        <section className="flex flex-wrap items-center gap-6 rounded-xl border border-slate-800 bg-slate-900/90 p-5">
          <div className="rounded-xl bg-white p-3">
            <QRCodeSVG value={inviteUrl} size={160} />
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <div className="text-xs uppercase tracking-wider text-slate-400">Attendee Join QR</div>
            <div className="font-mono text-2xl font-bold tracking-widest text-white">
              {snapshot?.publicCode}
            </div>
            <p className="max-w-md break-all font-mono text-xs text-slate-400">{inviteUrl}</p>
          </div>
        </section>
      )}

      {confirmEndOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm End Room"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
        >
          <div className="flex w-full max-w-md flex-col gap-4 rounded-2xl border border-red-500/50 bg-slate-900 p-6 shadow-2xl">
            <h2 className="text-lg font-bold text-white">End Room Permanently?</h2>
            <p className="text-sm text-slate-200">
              All attendees will be immediately disconnected, any active speaker will be muted, and
              this room cannot be reopened.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={endingRoom}
                onClick={() => setConfirmEndOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={endingRoom}
                onClick={() => void handleEndRoom()}
                className="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
              >
                {endingRoom ? "Ending Room…" : "Confirm End Room"}
              </button>
            </div>
          </div>
        </div>
      )}

      {toastMessage && (
        <div
          role="status"
          className="rounded-lg border border-emerald-500/40 bg-emerald-950/70 px-4 py-2 text-xs font-medium text-emerald-200"
        >
          {toastMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-950/70 px-4 py-2.5 text-sm text-red-200"
        >
          {errorMessage}
        </div>
      )}

      {/* Always-Visible Audio Control Strip (hidden once room has permanently ended) */}
      {!isEnded && (
        <section className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              {audioStarted && audioStatus === "disconnected" ? (
                <button
                  type="button"
                  disabled={audioConnecting}
                  onClick={() => void handleStartOrReconnectAudio()}
                  className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                >
                  {audioConnecting ? "Reconnecting Audio…" : "Audio Disconnected — Reconnect"}
                </button>
              ) : audioStatus === "connected" ? (
                <span className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-sm font-semibold text-emerald-300">
                  Audio Ready
                </span>
              ) : (
                <button
                  type="button"
                  disabled={audioConnecting}
                  onClick={() => void handleStartOrReconnectAudio()}
                  className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                >
                  {audioConnecting ? "Starting Audio…" : "Start Audio Engine"}
                </button>
              )}

              <button
                type="button"
                disabled={!audioStarted}
                onClick={handleTestTone}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Play Test Tone
              </button>

              <button
                type="button"
                disabled={!audioStarted}
                onClick={handleToggleMute}
                className={`rounded-lg px-3.5 py-2 text-xs font-semibold disabled:opacity-40 ${
                  muted
                    ? "bg-red-600 text-white hover:bg-red-500"
                    : "border border-red-500/50 bg-red-500/10 text-red-200 hover:bg-red-500/20"
                }`}
              >
                {muted ? "Unmute Host Output" : "Host Panic Mute"}
              </button>

              <button
                type="button"
                data-testid="toggle-talkback"
                disabled={!audioStarted || audioStatus !== "connected" || talkbackEnabling}
                onClick={() => void handleToggleTalkback()}
                className={`rounded-lg border px-3.5 py-2 text-xs font-semibold transition-colors disabled:opacity-40 ${
                  talkbackEnabled
                    ? "border-sky-400/60 bg-sky-500/20 text-sky-100 hover:bg-sky-500/30"
                    : "border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                }`}
              >
                {talkbackEnabling
                  ? talkbackEnabled
                    ? "Disabling Talkback…"
                    : "Arming Talkback…"
                  : talkbackEnabled
                    ? "Talkback: ON (Disable)"
                    : "Enable Talkback"}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-300 sm:gap-3">
              <label htmlFor="console-master-gain">
                Master Gain ({Math.round(masterGain * 100)}%)
              </label>
              <input
                id="console-master-gain"
                type="range"
                min={MASTER_GAIN_MIN}
                max={MASTER_GAIN_MAX}
                step={0.05}
                value={masterGain}
                onChange={(e) => handleGainChange(Number(e.target.value))}
                className="w-28 accent-emerald-400 sm:w-32"
              />
              <button
                type="button"
                aria-expanded={dspDrawerOpen}
                aria-controls="host-dsp-drawer"
                onClick={() => setDspDrawerOpen((open) => !open)}
                className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                  dspConfig.dspEnabled
                    ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                    : "border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700"
                }`}
              >
                {dspConfig.dspEnabled ? "DSP: Active" : "DSP: Bypass"} {dspDrawerOpen ? "▴" : "▾"}
              </button>

              <button
                type="button"
                aria-expanded={telemetryOpen}
                aria-controls="host-telemetry-drawer"
                onClick={() => setTelemetryOpen((open) => !open)}
                className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                  telemetryOpen
                    ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25"
                    : "border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700"
                }`}
              >
                Telemetry {telemetryOpen ? "▴" : "▾"}
              </button>
            </div>
          </div>

          <AudioMeter reading={meter} muted={muted || talkbackTransmitting} />

          {/* Opt-In Host Talkback (Hold to Reply) — OFF by default for auditorium PA feedback safety */}
          {talkbackEnabled && (
            <div
              data-testid="host-talkback-panel"
              className="flex flex-col gap-2 rounded-xl border border-sky-500/40 bg-sky-950/30 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-sky-100">
                  Host Talkback (Hybrid / Remote Reply)
                </span>
                <span className="text-[11px] text-sky-200/80">
                  {talkbackTransmitting
                    ? "Local playback muted while replying to prevent echo"
                    : "Mic armed & muted — hold button to reply"}
                </span>
              </div>
              <HoldToTalkButton
                compact
                testId="host-talkback-ptt"
                disabled={!audioStarted || audioStatus !== "connected" || isEnded}
                isTransmitting={talkbackTransmitting}
                onTransmitChange={handleTalkbackTransmitChange}
                idleLabel="HOLD TO REPLY (TALKBACK)"
                transmittingLabel="REPLYING LIVE — RELEASE TO MUTE"
                idleHint="Local playback auto-mutes while held to prevent echo loops"
                transmittingHint="Speaking to remote attendees — release or press Spacebar to mute"
              />
            </div>
          )}

          {/* Collapsible WebRTC Diagnostics Drawer (T2.5) */}
          {telemetryOpen && (
            <div
              id="host-telemetry-drawer"
              aria-label="WebRTC Diagnostics"
              className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-950/80 p-4 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-white">WebRTC Audio Diagnostics</span>
                <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                  Wake Lock:{" "}
                  <strong
                    className={
                      wakeLockStatus === "active"
                        ? "text-emerald-300"
                        : wakeLockStatus === "unsupported"
                          ? "text-slate-400"
                          : "text-amber-300"
                    }
                  >
                    {wakeLockStatus === "active"
                      ? "Active"
                      : wakeLockStatus === "unsupported"
                        ? "Unsupported"
                        : "Inactive"}
                  </strong>
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">
                    ICE Candidate
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold text-white">
                    {telemetry.localCandidateType}
                    {telemetry.protocol ? ` (${telemetry.protocol.toUpperCase()})` : ""}
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">
                    ICE RTT (Transport)
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold text-white">
                    {telemetry.iceRttMs !== null ? `${telemetry.iceRttMs} ms` : "—"}
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">Jitter</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-white">
                    {telemetry.jitterMs !== null ? `${telemetry.jitterMs} ms` : "—"}
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">
                    Packet Loss
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold text-white">
                    {telemetry.packetLossPct !== null ? `${telemetry.packetLossPct}%` : "—"}
                  </div>
                </div>
              </div>

              <p className="text-[11px] text-slate-400">
                ICE RTT measures WebRTC transport round-trip only — it is not end-to-end phone-to-PA
                acoustic latency. Stats populate when a remote speaker track is live.
              </p>
            </div>
          )}

          {/* Collapsible Experimental DSP & Output Device Drawer (T2.2) */}
          {dspDrawerOpen && (
            <div
              id="host-dsp-drawer"
              className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-950/80 p-4 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <span className="font-semibold text-white">
                    Experimental Web Audio DSP &amp; Output Routing
                  </span>
                  <span className="text-[11px] text-amber-200/90">
                    Experimental smoothing only — NOT a brick-wall hardware limiter and does not
                    guarantee feedback immunity. Keep a physical mixer mute reachable.
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!dspConfig.dspEnabled}
                  onClick={() => handleUpdateDsp({ dspEnabled: !dspConfig.dspEnabled })}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                    !dspConfig.dspEnabled
                      ? "border border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700"
                      : "bg-emerald-500 text-slate-950 hover:bg-emerald-400"
                  }`}
                >
                  {dspConfig.dspEnabled ? "Bypass DSP (Turn Off)" : "Bypass ON — Enable DSP"}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 border-t border-slate-800/80 pt-3 md:grid-cols-3">
                {/* 120 Hz High-Pass Filter */}
                <div className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                  <label className="flex items-center gap-2 font-medium text-slate-200">
                    <input
                      type="checkbox"
                      checked={dspConfig.hpfEnabled}
                      disabled={!dspConfig.dspEnabled}
                      onChange={(e) => handleUpdateDsp({ hpfEnabled: e.target.checked })}
                      className="accent-emerald-400"
                    />
                    <span>High-Pass Filter ({dspConfig.hpfFrequencyHz} Hz)</span>
                  </label>
                  <input
                    aria-label="High-Pass Filter Frequency"
                    type="range"
                    min={HPF_FREQ_MIN_HZ}
                    max={HPF_FREQ_MAX_HZ}
                    step={5}
                    disabled={!dspConfig.dspEnabled || !dspConfig.hpfEnabled}
                    value={dspConfig.hpfFrequencyHz}
                    onChange={(e) => handleUpdateDsp({ hpfFrequencyHz: Number(e.target.value) })}
                    className="w-full accent-emerald-400 disabled:opacity-40"
                  />
                  <span className="text-[11px] text-slate-400">
                    Reduces handling rumble (80–150 Hz, Q = 0.707).
                  </span>
                </div>

                {/* Experimental Dynamics Compressor */}
                <div className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                  <label className="flex items-center gap-2 font-medium text-slate-200">
                    <input
                      type="checkbox"
                      checked={dspConfig.compressorEnabled}
                      disabled={!dspConfig.dspEnabled}
                      onChange={(e) => handleUpdateDsp({ compressorEnabled: e.target.checked })}
                      className="accent-emerald-400"
                    />
                    <span>Experimental Compressor</span>
                  </label>
                  <span className="text-[11px] text-slate-400">
                    Threshold -18 dB · Knee 12 dB · Ratio 12:1 · 3 ms attack. Not a brick-wall
                    limiter.
                  </span>
                </div>

                {/* Audio Output Device Picker (Chromium setSinkId) */}
                <div className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="host-output-device" className="font-medium text-slate-200">
                      Audio Output Device
                    </label>
                    {outputSelectionSupported && (
                      <button
                        type="button"
                        onClick={() => void refreshOutputDevices()}
                        className="text-[11px] text-emerald-300 hover:underline"
                      >
                        Refresh
                      </button>
                    )}
                  </div>
                  {outputSelectionSupported ? (
                    <select
                      id="host-output-device"
                      value={selectedOutputId}
                      onChange={(e) => void handleSelectOutputDevice(e.target.value)}
                      className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                    >
                      {outputDevices.length === 0 ? (
                        <option value="">Default System Output</option>
                      ) : (
                        outputDevices.map((device) => (
                          <option key={device.deviceId || "default"} value={device.deviceId}>
                            {device.label}
                          </option>
                        ))
                      )}
                    </select>
                  ) : (
                    <p className="text-[11px] text-slate-400">
                      Output device switching is supported on Chromium browsers in HTTPS; Safari and
                      Firefox use your OS default output.
                    </p>
                  )}
                  {outputNotice && (
                    <p role="status" className="text-[11px] text-amber-300">
                      {outputNotice}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Active Speaker Stage Card */}
      {!isEnded && (
        <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
          {isRevoking ? (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-amber-500/50 bg-amber-950/50 p-4">
              <div>
                <div className="text-xs font-bold uppercase tracking-wider text-amber-300">
                  REVOKING — FAIL-CLOSED
                </div>
                <p className="text-sm text-amber-100">
                  Revoking mic permission… Mute physical mixer channel if needed, then retry Mute.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCut()}
                className="w-full rounded-xl bg-red-600 px-5 py-3 text-sm font-bold text-white hover:bg-red-500 sm:w-auto"
              >
                RETRY MUTE MIC (SPACEBAR)
              </button>
            </div>
          ) : activeSpeaker ? (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-red-500/50 bg-red-950/30 p-4">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-red-600 px-2.5 py-0.5 text-xs font-bold uppercase text-white motion-safe:animate-pulse">
                    {activeSpeaker.trackLiveAt ? "ON AIR" : "WAITING FOR MIC"}
                  </span>
                  <span className="font-mono text-sm text-slate-200" data-testid="speaker-countdown">
                    {activeSpeaker.trackLiveAt
                      ? `Slot remaining: ${formatCountdown(activeSpeaker.slotDeadlineAt, nowMs)}`
                      : `Arm grace: ${formatCountdown(activeSpeaker.armDeadlineAt, nowMs)}`}
                  </span>
                </div>
                <div className="break-words text-xl font-bold text-white sm:text-2xl" dir="auto">
                  {activeSpeaker.displayName}
                  {activeSpeaker.seatLabel ? (
                    <span className="ml-2 text-base font-normal text-slate-300">
                      • {activeSpeaker.seatLabel}
                    </span>
                  ) : null}
                </div>
              </div>

              <button
                type="button"
                onClick={() => void handleCut()}
                className="w-full rounded-xl bg-red-600 px-6 py-4 text-base font-bold tracking-wide text-white shadow-lg shadow-red-600/30 hover:bg-red-500 sm:w-auto"
              >
                MUTE MIC (SPACEBAR)
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-400">
              <span>Floor Open — Select a queued attendee to grant the mic</span>
              <span className="text-xs text-slate-500">Spacebar always mutes the active mic</span>
            </div>
          )}
        </section>
      )}

      {/* Unified Moderation Queue (Split Voice & Text Columns) */}
      <section className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Voice Queue */}
        <div className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-white">Voice Queue ({voiceQueue.length})</h2>
            <span className="text-xs text-slate-400">Ordered by server sequence</span>
          </div>

          {voiceQueue.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">No raised hands yet.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {voiceQueue.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-slate-400">#{item.sequenceNo}</span>
                      <span className="truncate font-semibold text-white" dir="auto">
                        {item.displayName}
                      </span>
                      {item.seatLabel && (
                        <span className="text-xs text-slate-400" dir="auto">
                          ({item.seatLabel})
                        </span>
                      )}
                      {item.status !== "QUEUED" && (
                        <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                          {item.status}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={approveDisabled || item.status !== "QUEUED"}
                      onClick={() => void handleApprove(item.id)}
                      className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                    >
                      {approvingRequestId === item.id ? "Approving…" : "Approve"}
                    </button>
                    <button
                      type="button"
                      disabled={isEnded || item.status !== "QUEUED"}
                      onClick={() => void handleReject(item.id)}
                      className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      disabled={isEnded}
                      onClick={() => void handleKick(item.participantId)}
                      className="rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200 hover:bg-red-500/20 disabled:opacity-40"
                    >
                      Kick
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Text Questions Queue */}
        <div className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-white">
              Text Questions ({textQueue.length})
            </h2>
            {snapshot?.spotlightQuestion && (
              <button
                type="button"
                onClick={() => void handleSpotlight(null)}
                className="text-xs font-medium text-amber-300 hover:underline"
              >
                Clear Spotlight
              </button>
            )}
          </div>

          {textQueue.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">No text questions yet.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {textQueue.map((item) => {
                const isSpotlighted = snapshot?.spotlightQuestion?.id === item.id;
                return (
                  <li
                    key={item.id}
                    className={`flex flex-col gap-2 rounded-lg border p-3 ${
                      isSpotlighted
                        ? "border-amber-400/60 bg-amber-950/30"
                        : "border-slate-800 bg-slate-950/70"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                      <span dir="auto">
                        #{item.sequenceNo} •{" "}
                        <strong className="text-slate-200">{item.displayName}</strong>
                        {item.seatLabel ? ` (${item.seatLabel})` : ""}
                      </span>
                      {isSpotlighted && (
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                          SPOTLIGHT
                        </span>
                      )}
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-slate-100" dir="auto">
                      {item.textBody}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={isEnded}
                        onClick={() => void handleSpotlight(isSpotlighted ? null : item.id)}
                        className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-40"
                      >
                        {isSpotlighted ? "Unspotlight" : "Spotlight on Projector"}
                      </button>
                      <button
                        type="button"
                        disabled={isEnded}
                        onClick={() => void handleCompleteText(item.id)}
                        className="rounded-lg bg-emerald-500/20 px-2.5 py-1 text-xs font-medium text-emerald-200 hover:bg-emerald-500/30 disabled:opacity-40"
                      >
                        Mark Answered
                      </button>
                      <button
                        type="button"
                        disabled={isEnded}
                        onClick={() => void handleReject(item.id)}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-40"
                      >
                        Dismiss
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* Interactive Host Keep-Awake & Tab-Discard Checklist (T2.5, docs/UI_SPEC.md & TDD §2.4) */}
      <footer className="rounded-xl border border-slate-800/80 bg-slate-900/50 px-4 py-3 text-xs text-slate-300">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <span className="font-semibold text-slate-200">Host Laptop Hygiene</span>
            <span className="text-[11px] text-slate-400">
              {hygieneChecked.filter(Boolean).length}/{HOST_HYGIENE_ITEMS.length} checked · Wake
              Lock: {wakeLockStatus}
            </span>
          </div>
          <button
            type="button"
            aria-expanded={hygieneOpen}
            aria-controls="host-hygiene-checklist"
            onClick={() => setHygieneOpen((open) => !open)}
            className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          >
            {hygieneOpen ? "Hide Keep-Awake Checklist ▴" : "Show Keep-Awake Checklist ▾"}
          </button>
        </div>

        {hygieneOpen && (
          <ul id="host-hygiene-checklist" className="mt-3 flex flex-col gap-2 border-t border-slate-800 pt-3">
            {HOST_HYGIENE_ITEMS.map((item, idx) => (
              <li key={item}>
                <label className="flex cursor-pointer items-start gap-2.5 text-slate-300">
                  <input
                    type="checkbox"
                    checked={hygieneChecked[idx] ?? false}
                    onChange={() =>
                      setHygieneChecked((prev) => prev.map((v, i) => (i === idx ? !v : v)))
                    }
                    className="mt-0.5 accent-emerald-400"
                  />
                  <span className={hygieneChecked[idx] ? "text-slate-500 line-through" : ""}>
                    {item}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </footer>
    </main>
  );
}
