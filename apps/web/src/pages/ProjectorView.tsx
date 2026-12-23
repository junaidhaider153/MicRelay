import type { RoomSnapshot } from "@micrelay/contracts";
import { QRCodeSVG } from "qrcode.react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { BrandBar } from "../components/BrandBar.js";
import { LoadingView } from "../components/LoadingView.js";
import { ApiClientError, defaultApiClient, type ApiClient } from "../lib/apiClient.js";
import { clearProjectorToken, resolveProjectorToken } from "../lib/session.js";
import {
  connectControlSocket,
  reconcileSnapshot,
  type ControlSocketCallbacks,
  type ControlSocketHandle,
  type SocketConnectionStatus,
} from "../lib/socketClient.js";

export interface ProjectorViewProps {
  apiClient?: ApiClient;
  connectSocket?: (
    roomId: string,
    token: string,
    callbacks: ControlSocketCallbacks,
    options?: { resyncOnVersionGap?: boolean }
  ) => ControlSocketHandle;
  levelDecayMs?: number;
}

const DEFAULT_LEVEL_DECAY_MS = 450;

/**
 * 16:9 Auditorium Projector Stage Display (`/projector/:roomId`, Ticket T2.3, UI_SPEC Screen 3).
 * SECURITY / ARCHITECTURE:
 * - Strictly control-plane-only & read-only (ADR-003): uses `projectorToken` from `#pt=` fragment
 *   moved into `sessionStorage`, never touches LiveKit or `getUserMedia()`, never receives `speaker:grant`.
 * - User-supplied strings render exclusively with `dir="auto"` (zero `dangerouslySetInnerHTML`).
 * - Honors `prefers-reduced-motion` (`motion-safe:animate-pulse`, static high-contrast border fallback).
 */
export function ProjectorView({
  apiClient = defaultApiClient,
  connectSocket = connectControlSocket,
  levelDecayMs = DEFAULT_LEVEL_DECAY_MS,
}: ProjectorViewProps) {
  const { roomId = "" } = useParams<{ roomId: string }>();

  const [projectorToken, setProjectorToken] = useState<string | null>(() =>
    roomId ? resolveProjectorToken(roomId) : null
  );
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [voiceQueueCountOverride, setVoiceQueueCountOverride] = useState<number | null>(null);
  const [socketStatus, setSocketStatus] = useState<SocketConnectionStatus>("connecting");
  const [roomEnded, setRoomEnded] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const socketRef = useRef<ControlSocketHandle | null>(null);
  const activeSpeakerRef = useRef<RoomSnapshot["activeSpeaker"]>(null);
  const levelDecayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeSpeakerRef.current = snapshot?.activeSpeaker ?? null;

  const resetAudioLevel = useCallback(() => {
    if (levelDecayTimerRef.current !== null) {
      clearTimeout(levelDecayTimerRef.current);
      levelDecayTimerRef.current = null;
    }
    if (mountedRef.current) {
      setAudioLevel(0);
    }
  }, []);

  const handleTerminalEnd = useCallback(
    (targetRoomId: string) => {
      clearProjectorToken(targetRoomId);
      resetAudioLevel();
      const sock = socketRef.current;
      socketRef.current = null;
      if (sock) {
        sock.disconnect();
      }
      if (mountedRef.current) {
        setRoomEnded(true);
        setSocketStatus("disconnected");
        setSnapshot((prev) =>
          prev
            ? { ...prev, status: "ENDED", activeSpeaker: null, spotlightQuestion: null }
            : prev
        );
      }
    },
    [resetAudioLevel]
  );

  // Sync fullscreen indicator with browser fullscreenchange event.
  useEffect(() => {
    const onFullscreenChange = () => {
      if (mountedRef.current) {
        setIsFullscreen(Boolean(document.fullscreenElement));
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, []);

  // Load initial snapshot and connect read-only projector Socket.IO channel.
  useEffect(() => {
    mountedRef.current = true;
    if (!roomId || !projectorToken) {
      return () => {
        mountedRef.current = false;
        if (levelDecayTimerRef.current !== null) {
          clearTimeout(levelDecayTimerRef.current);
          levelDecayTimerRef.current = null;
        }
      };
    }

    let cancelled = false;

    void apiClient
      .getRoomSnapshot(roomId, projectorToken)
      .then((initialSnap) => {
        if (cancelled || !mountedRef.current) return;
        setSnapshot(initialSnap);
        if (initialSnap.status === "ENDED") {
          handleTerminalEnd(roomId);
        }
      })
      .catch((err: unknown) => {
        if (cancelled || !mountedRef.current) return;
        if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) {
          clearProjectorToken(roomId);
          setProjectorToken(null);
          setErrorMessage("Projector link expired or invalid.");
          return;
        }
        setErrorMessage(err instanceof Error ? err.message : "Failed to load projector view");
      });

    const socket = connectSocket(roomId, projectorToken, {
      onStatusChange: (status) => {
        if (mountedRef.current) setSocketStatus(status);
      },
      onSnapshot: (snap) => {
        if (!mountedRef.current) return;
        setVoiceQueueCountOverride(null);
        activeSpeakerRef.current = snap.status === "ENDED" ? null : snap.activeSpeaker;
        setSnapshot((prev) => reconcileSnapshot(prev, snap));
        if (snap.status === "ENDED") {
          handleTerminalEnd(roomId);
        } else if (!snap.activeSpeaker) {
          resetAudioLevel();
        }
      },
      onParticipantCountChange: (participantCount, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, participantCount, version } : prev));
      },
      onQueueUpdated: (queue, version) => {
        if (!mountedRef.current) return;
        setVoiceQueueCountOverride(null);
        setSnapshot((prev) => (prev ? { ...prev, queue, version } : prev));
      },
      onQueuePosition: ({ totalVoiceQueued, roomStateVersion }) => {
        if (!mountedRef.current) return;
        setVoiceQueueCountOverride(totalVoiceQueued);
        setSnapshot((prev) => (prev ? { ...prev, version: roomStateVersion } : prev));
      },
      onSpeakerApprovedPublic: (ev) => {
        if (!mountedRef.current) return;
        resetAudioLevel();
        const nextSpeaker = {
          sessionId: ev.sessionId,
          participantId: ev.participantId,
          displayName: ev.displayName,
          seatLabel: ev.seatLabel,
          startedAt: ev.serverTimestamp,
          armDeadlineAt: ev.armDeadlineAt,
          trackLiveAt: null,
          slotDeadlineAt: null,
        };
        activeSpeakerRef.current = nextSpeaker;
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                version: ev.roomStateVersion,
                activeSpeaker: nextSpeaker,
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
        activeSpeakerRef.current = null;
        resetAudioLevel();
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
        if (ev.endReason === "ROOM_ENDED") {
          handleTerminalEnd(roomId);
        }
      },
      onSpotlightUpdated: (spotlightQuestion, version) => {
        if (!mountedRef.current) return;
        setSnapshot((prev) => (prev ? { ...prev, spotlightQuestion, version } : prev));
      },
      onAudioLevel: (level) => {
        if (!mountedRef.current || !activeSpeakerRef.current) return;
        const clamped = Math.min(1, Math.max(0, level));
        setAudioLevel(clamped);

        if (levelDecayTimerRef.current !== null) {
          clearTimeout(levelDecayTimerRef.current);
          levelDecayTimerRef.current = null;
        }
        if (clamped > 0) {
          levelDecayTimerRef.current = setTimeout(() => {
            levelDecayTimerRef.current = null;
            if (mountedRef.current) {
              setAudioLevel(0);
            }
          }, levelDecayMs);
        }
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
        handleTerminalEnd(roomId);
      },
      onTerminalDisconnect: (code) => {
        if (!mountedRef.current) return;
        if (code === "ROOM_ENDED") {
          handleTerminalEnd(roomId);
          return;
        }
        if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "ROOM_NOT_FOUND") {
          clearProjectorToken(roomId);
          setProjectorToken(null);
          setErrorMessage("Projector session is no longer valid.");
        }
      },
    },
    { resyncOnVersionGap: false });
    socketRef.current = socket;

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (levelDecayTimerRef.current !== null) {
        clearTimeout(levelDecayTimerRef.current);
        levelDecayTimerRef.current = null;
      }
      socket.disconnect();
      socketRef.current = null;
    };
  }, [apiClient, connectSocket, handleTerminalEnd, levelDecayMs, projectorToken, resetAudioLevel, roomId]);

  const handleToggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        if (typeof document.exitFullscreen === "function") {
          await document.exitFullscreen();
        }
      } else if (typeof document.documentElement.requestFullscreen === "function") {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Best-effort fullscreen toggle (some embedded/kiosk browsers block Fullscreen API).
    }
  };

  if (!projectorToken && !roomEnded) {
    return (
      <div className="flex h-dvh w-screen flex-col bg-cream text-ink">
        <BrandBar fullWidth />
        <main className="flex flex-1 flex-col items-center justify-center gap-4 px-8 text-center">
          <div className="mr-card flex max-w-2xl flex-col items-center gap-4 p-8">
            <h1 className="mr-display text-4xl text-ink">Projector Session Required</h1>
            <p className="text-lg font-medium text-ink/80">
              {errorMessage ??
                "Open the Projector View from the Host Console using its shareable Projector Link (#pt=...)."}
            </p>
            <Link to="/" className="mr-btn mr-btn-electric px-5 py-2.5 text-sm no-underline">
              Back to Home
            </Link>
          </div>
        </main>
      </div>
    );
  }

  const isEnded = roomEnded || snapshot?.status === "ENDED";

  if (isEnded) {
    return (
      <div className="flex h-dvh w-screen flex-col bg-cream text-ink">
        <BrandBar fullWidth>
          <span data-testid="projector-status" className="mr-pill mr-pill-ink !text-sm">
            Ended
          </span>
        </BrandBar>
        <main className="flex flex-1 flex-col items-center justify-center gap-6 px-10 text-center">
          <div className="mr-card-ink flex max-w-3xl flex-col items-center gap-4 px-12 py-10">
            <h1 className="mr-display text-5xl text-cream" dir="auto">
              {snapshot?.title ?? "MicRelay Session"}
            </h1>
            <p className="text-3xl font-bold text-skyCard">This room has ended</p>
            <Link to="/" className="mr-btn mr-btn-cream mt-2 px-5 py-2.5 text-sm no-underline">
              Back to Home
            </Link>
          </div>
        </main>
      </div>
    );
  }

  if (!snapshot && !errorMessage) {
    return (
      <LoadingView
        fullWidthBar
        title="Loading Projector View…"
        detail="Connecting to the auditorium display."
      />
    );
  }

  const publicCode = snapshot?.publicCode ?? "------";
  const joinUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/join/${publicCode}`
      : `/join/${publicCode}`;
  const displayJoinHost =
    typeof window !== "undefined"
      ? `${window.location.host}/join/${publicCode}`
      : `/join/${publicCode}`;

  const activeSpeaker = snapshot?.activeSpeaker ?? null;
  const spotlight = snapshot?.spotlightQuestion ?? null;
  const waitingHandsCount =
    voiceQueueCountOverride ??
    (snapshot?.queue ?? []).filter(
      (item) => item.requestType === "VOICE" && item.status === "QUEUED"
    ).length;
  const levelPercent = Math.round(audioLevel * 100);

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-cream text-ink">
      {/* Top Broadcast Header */}
      <BrandBar fullWidth>
        <h1
          className="mr-display min-w-0 flex-1 truncate text-2xl text-ink xl:text-4xl"
          dir="auto"
        >
          {snapshot?.title ?? "Loading room…"}
        </h1>

        <div className="flex shrink-0 items-center gap-3">
          <span className="mr-pill mr-pill-cream !px-4 !py-1.5 font-mono !text-sm">
            {snapshot?.participantCount ?? 0} joined
          </span>
          {waitingHandsCount > 0 && (
            <span className="mr-pill mr-pill-coral !px-4 !py-1.5 font-mono !text-sm">
              {waitingHandsCount} in queue
            </span>
          )}
          <span
            data-testid="projector-status"
            className={`mr-pill !px-4 !py-1.5 !text-sm ${
              socketStatus === "connected" ? "mr-pill-white" : "mr-pill-coral"
            }`}
          >
            {socketStatus === "connected" && <span className="mr-dot" aria-hidden="true" />}
            {socketStatus === "connected"
              ? "Connected"
              : socketStatus === "reconnecting"
                ? "Reconnecting"
                : socketStatus === "disconnected"
                  ? "Disconnected"
                  : "Connecting"}
          </span>
          <button
            type="button"
            onClick={() => void handleToggleFullscreen()}
            aria-label={isFullscreen ? "Exit Fullscreen" : "Enter Fullscreen"}
            className="mr-btn mr-btn-cream mr-btn-sm min-h-9 px-3.5 py-1.5 text-sm"
          >
            {isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
          </button>
        </div>
      </BrandBar>

      {/* Center Stage (16:9 non-scrolling) */}
      <main className="flex min-h-0 flex-1 flex-col justify-between px-8 py-6 xl:px-10">
        <section className="my-2 flex min-h-0 flex-1 flex-col justify-center gap-6">
          {activeSpeaker ? (
            /* ON AIR Active Speaker Stage + Compact Corner Join QR with pure-white quiet zone */
            <div className="grid min-h-0 flex-1 grid-cols-12 items-center gap-8">
              <div className="mr-card-coral col-span-9 flex flex-col justify-center gap-6 p-10">
                <div className="flex items-center gap-4">
                  <span className="mr-pill mr-pill-ink !px-6 !py-2 font-mono !text-xl">
                    <span className="mr-dot !h-3 !w-3 !bg-coral" aria-hidden="true" />
                    ON AIR
                  </span>
                  <span className="font-mono text-xl font-extrabold uppercase tracking-wider text-ink">
                    {activeSpeaker.trackLiveAt ? "Live Audience Mic" : "Connecting Mic…"}
                  </span>
                </div>

                <div className="min-w-0">
                  <div
                    className="mr-display truncate text-6xl text-ink xl:text-7xl"
                    dir="auto"
                  >
                    {activeSpeaker.displayName}
                  </div>
                  {activeSpeaker.seatLabel && (
                    <div className="mt-2 text-3xl font-extrabold text-ink/85" dir="auto">
                      {activeSpeaker.seatLabel}
                    </div>
                  )}
                </div>

                {/* Numeric Audio Level Bar (0..1 relayed from Host Console; decays to 0 when idle) */}
                <div className="flex flex-col gap-2">
                  <div
                    role="meter"
                    aria-label="Speaker audio level"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={levelPercent}
                    className="mr-lvl !h-6 w-full"
                  >
                    <div
                      data-testid="projector-level-bar"
                      className="h-full bg-ink motion-safe:transition-[width] motion-safe:duration-75"
                      style={{ width: `${levelPercent}%` }}
                    />
                  </div>
                </div>
              </div>

              {/* Compact Corner QR with clean pure-white quiet zone */}
              <aside className="mr-card col-span-3 flex flex-col items-center justify-center gap-4 p-6 text-center">
                <div className="rounded-2xl border-2 border-ink bg-white p-4">
                  <QRCodeSVG value={joinUrl} size={172} bgColor="#FFFFFF" fgColor="#1a1a1a" />
                </div>
                <div className="font-mono text-sm font-extrabold uppercase tracking-widest text-ink/70">
                  Join Q&amp;A
                </div>
                <div className="mr-display text-4xl tracking-[0.12em] text-ink">{publicCode}</div>
              </aside>
            </div>
          ) : (
            /* Idle / Waiting State: Giant QR with Pure-White Quiet Zone + Huge Short Code + 3-Step Visual Hint */
            <div className="grid min-h-0 flex-1 grid-cols-12 items-center gap-10">
              <div className="col-span-5 flex flex-col items-center justify-center">
                <div className="mr-card !bg-white p-7">
                  <QRCodeSVG
                    value={joinUrl}
                    size={300}
                    bgColor="#FFFFFF"
                    fgColor="#1a1a1a"
                    includeMargin
                  />
                </div>
              </div>

              <div className="col-span-7 flex flex-col justify-center gap-6">
                <div>
                  <span className="mr-pill mr-pill-coral !px-4 !py-1.5 font-mono !text-sm">
                    Join on Your Phone — No App Needed
                  </span>
                  <div
                    data-testid="projector-short-code"
                    className="mr-queue-num mt-3 !text-7xl tracking-[0.14em] xl:!text-8xl"
                  >
                    {publicCode}
                  </div>
                  <p className="mt-3 truncate font-mono text-2xl font-bold text-ink">
                    {displayJoinHost}
                  </p>
                </div>

                <ol className="grid grid-cols-3 gap-4 pt-2">
                  <li className="mr-card-peach p-5">
                    <div className="mr-display text-2xl text-ink">1. Scan QR</div>
                    <p className="mt-1 text-lg font-semibold text-ink/80">Open in browser</p>
                  </li>
                  <li className="mr-card-sky p-5">
                    <div className="mr-display text-2xl text-ink">2. Raise Hand</div>
                    <p className="mt-1 text-lg font-semibold text-ink/85">
                      Or send a text question
                    </p>
                  </li>
                  <li className="mr-card !bg-electricBlue p-5">
                    <div className="mr-display text-2xl text-ink">3. Hold to Speak</div>
                    <p className="mt-1 text-lg font-semibold text-ink/90">When host approves</p>
                  </li>
                </ol>
              </div>
            </div>
          )}

          {/* Text Question Spotlight Overlay Card */}
          {spotlight && spotlight.textBody && (
            <section aria-label="Spotlight Question" className="mr-card-ink shrink-0 px-8 py-6">
              <div className="flex items-center justify-between gap-4">
                <span className="mr-pill mr-pill-coral !px-4 !py-1 font-mono !text-sm">
                  Audience Question
                </span>
                <span className="text-xl font-bold text-skyCard" dir="auto">
                  {spotlight.displayName}
                  {spotlight.seatLabel ? ` • ${spotlight.seatLabel}` : ""}
                </span>
              </div>
              <blockquote
                className="mt-3 line-clamp-3 text-3xl font-bold leading-snug text-cream xl:text-4xl"
                dir="auto"
              >
                “{spotlight.textBody}”
              </blockquote>
            </section>
          )}
        </section>

        {/* Subtle Footer */}
        <footer className="flex shrink-0 items-center justify-between pt-2 text-base font-bold text-ink/75">
          <span>
            {snapshot?.locked
              ? "Room is currently locked for new joins"
              : "Microphone stays off until host approves your turn"}
          </span>
          <span className="font-mono text-ink">Code: {publicCode}</span>
        </footer>
      </main>
    </div>
  );
}
