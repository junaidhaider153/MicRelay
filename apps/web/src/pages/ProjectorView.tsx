import type { RoomSnapshot } from "@micrelay/contracts";
import { QRCodeSVG } from "qrcode.react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router";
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
    callbacks: ControlSocketCallbacks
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
        setSnapshot((prev) => (prev ? { ...prev, queue, version } : prev));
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
    });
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
      <main className="flex h-dvh w-screen flex-col items-center justify-center gap-4 bg-slate-950 px-8 text-center text-white">
        <h1 className="text-4xl font-bold">Projector Session Required</h1>
        <p className="max-w-xl text-xl text-slate-300">
          {errorMessage ??
            "Open the Projector View from the Host Console using its shareable Projector Link (#pt=...)."}
        </p>
      </main>
    );
  }

  const isEnded = roomEnded || snapshot?.status === "ENDED";

  if (isEnded) {
    return (
      <main className="flex h-dvh w-screen flex-col items-center justify-center gap-6 bg-slate-950 px-10 text-center text-white">
        <span
          data-testid="projector-status"
          className="rounded-full bg-slate-800 px-5 py-2 text-lg font-bold uppercase tracking-widest text-slate-200"
        >
          Ended
        </span>
        <h1 className="text-5xl font-extrabold tracking-tight" dir="auto">
          {snapshot?.title ?? "MicRelay Session"}
        </h1>
        <p className="text-3xl font-semibold text-slate-300">This room has ended</p>
      </main>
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
  const waitingHandsCount = (snapshot?.queue ?? []).filter(
    (item) => item.requestType === "VOICE" && item.status === "QUEUED"
  ).length;
  const levelPercent = Math.round(audioLevel * 100);

  return (
    <main className="flex h-dvh w-screen flex-col justify-between overflow-hidden bg-slate-950 px-10 py-8 text-white">
      {/* Top Broadcast Header */}
      <header className="flex shrink-0 items-center justify-between gap-6">
        <div className="min-w-0 flex items-center gap-4">
          <span className="shrink-0 rounded-xl bg-emerald-500 px-3.5 py-1.5 text-lg font-extrabold tracking-wider text-slate-950">
            MicRelay
          </span>
          <h1 className="truncate text-3xl font-bold tracking-tight text-white xl:text-4xl" dir="auto">
            {snapshot?.title ?? "Loading room…"}
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-4">
          <span className="rounded-full border border-slate-700 bg-slate-900 px-4 py-1.5 text-lg font-semibold text-slate-200">
            {snapshot?.participantCount ?? 0} joined
          </span>
          {waitingHandsCount > 0 && (
            <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-4 py-1.5 text-lg font-semibold text-emerald-300">
              {waitingHandsCount} in queue
            </span>
          )}
          <span
            data-testid="projector-status"
            className={`rounded-full px-4 py-1.5 text-base font-bold ${
              socketStatus === "connected"
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-amber-500/20 text-amber-200"
            }`}
          >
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
            className="rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-1.5 text-sm font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            {isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
          </button>
        </div>
      </header>

      {/* Center Stage (16:9 non-scrolling) */}
      <section className="my-4 flex min-h-0 flex-1 flex-col justify-center gap-6">
        {activeSpeaker ? (
          /* ON AIR Active Speaker Stage + Compact Corner Join QR */
          <div className="grid min-h-0 flex-1 grid-cols-12 items-center gap-8">
            <div className="col-span-9 flex flex-col justify-center gap-6 rounded-3xl border-4 border-red-500 bg-red-950/35 p-10 shadow-2xl shadow-red-600/20">
              <div className="flex items-center gap-4">
                <span className="inline-flex items-center gap-3 rounded-full bg-red-600 px-6 py-2 text-2xl font-black uppercase tracking-widest text-white motion-safe:animate-pulse">
                  <span className="h-3.5 w-3.5 rounded-full bg-white" aria-hidden="true" />
                  ON AIR
                </span>
                <span className="text-xl font-semibold text-red-200">
                  {activeSpeaker.trackLiveAt ? "Live Audience Mic" : "Connecting Mic…"}
                </span>
              </div>

              <div className="min-w-0">
                <div
                  className="truncate text-6xl font-black tracking-tight text-white xl:text-7xl"
                  dir="auto"
                >
                  {activeSpeaker.displayName}
                </div>
                {activeSpeaker.seatLabel && (
                  <div className="mt-2 text-3xl font-semibold text-slate-200" dir="auto">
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
                  className="h-5 w-full overflow-hidden rounded-full bg-slate-900/90 p-1"
                >
                  <div
                    data-testid="projector-level-bar"
                    className="h-full rounded-full bg-gradient-to-r from-emerald-400 via-amber-400 to-red-500 motion-safe:transition-[width] motion-safe:duration-75"
                    style={{ width: `${levelPercent}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Compact Corner QR so attendees can still join while someone is speaking */}
            <aside className="col-span-3 flex flex-col items-center justify-center gap-4 rounded-3xl border border-slate-800 bg-slate-900/90 p-6 text-center">
              <div className="rounded-2xl bg-white p-3">
                <QRCodeSVG value={joinUrl} size={170} />
              </div>
              <div className="text-sm font-semibold uppercase tracking-widest text-slate-400">
                Join Q&amp;A
              </div>
              <div className="font-mono text-4xl font-black tracking-[0.2em] text-white">
                {publicCode}
              </div>
            </aside>
          </div>
        ) : (
          /* Idle / Waiting State: Giant QR + Short Code + 3-Step Visual Hint */
          <div className="grid min-h-0 flex-1 grid-cols-12 items-center gap-10">
            <div className="col-span-5 flex flex-col items-center justify-center">
              <div className="rounded-3xl bg-white p-6 shadow-2xl">
                <QRCodeSVG value={joinUrl} size={300} />
              </div>
            </div>

            <div className="col-span-7 flex flex-col justify-center gap-6">
              <div>
                <div className="text-2xl font-semibold uppercase tracking-widest text-emerald-400">
                  Join on Your Phone — No App Needed
                </div>
                <div
                  data-testid="projector-short-code"
                  className="mt-2 font-mono text-7xl font-black tracking-[0.22em] text-white xl:text-8xl"
                >
                  {publicCode}
                </div>
                <p className="mt-3 truncate font-mono text-2xl text-slate-300">{displayJoinHost}</p>
              </div>

              <ol className="grid grid-cols-3 gap-4 pt-2">
                <li className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5">
                  <div className="text-lg font-bold text-emerald-400">1. Scan QR</div>
                  <p className="mt-1 text-xl text-slate-200">Open in browser</p>
                </li>
                <li className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5">
                  <div className="text-lg font-bold text-emerald-400">2. Raise Hand</div>
                  <p className="mt-1 text-xl text-slate-200">Or send a text question</p>
                </li>
                <li className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5">
                  <div className="text-lg font-bold text-emerald-400">3. Hold to Speak</div>
                  <p className="mt-1 text-xl text-slate-200">When host approves</p>
                </li>
              </ol>
            </div>
          </div>
        )}

        {/* Text Question Spotlight Overlay Card */}
        {spotlight && spotlight.textBody && (
          <section
            aria-label="Spotlight Question"
            className="shrink-0 rounded-3xl border-2 border-amber-400/70 bg-amber-950/45 px-8 py-6"
          >
            <div className="flex items-center justify-between gap-4">
              <span className="rounded-full bg-amber-400 px-3.5 py-1 text-sm font-black uppercase tracking-wider text-slate-950">
                Audience Question
              </span>
              <span className="text-xl font-semibold text-amber-200" dir="auto">
                {spotlight.displayName}
                {spotlight.seatLabel ? ` • ${spotlight.seatLabel}` : ""}
              </span>
            </div>
            <blockquote
              className="mt-3 line-clamp-3 text-3xl font-bold leading-snug text-white xl:text-4xl"
              dir="auto"
            >
              “{spotlight.textBody}”
            </blockquote>
          </section>
        )}
      </section>

      {/* Subtle Footer */}
      <footer className="flex shrink-0 items-center justify-between text-base text-slate-400">
        <span>
          {snapshot?.locked
            ? "Room is currently locked for new joins"
            : "Microphone stays off until host approves your turn"}
        </span>
        <span className="font-mono text-slate-500">Code: {publicCode}</span>
      </footer>
    </main>
  );
}
