import { PocTokenResponseSchema } from "@micrelay/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { BrandBar } from "../components/BrandBar.js";
import { HoldToTalkButton } from "../components/HoldToTalkButton.js";
import type { IceDiagnostics, TrackSettingsDiagnostics } from "../lib/audioConstraints.js";
import {
  connectSpeakerPublisher,
  type ConnectSpeakerPublisherOptions,
  type HostConnectionState,
  type SpeakerRoomConnection,
} from "../lib/livekitClient.js";

export type SpeakerPocPhase =
  | "IDLE"
  | "REQUESTING_MIC"
  | "CONNECTING_MEDIA"
  | "ARMED_MUTED"
  | "TRANSMITTING"
  | "ERROR";

interface WakeLockSentinelLike {
  release(): Promise<void>;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
}

export interface PocSpeakerProps {
  connectSpeaker?: (options: ConnectSpeakerPublisherOptions) => Promise<SpeakerRoomConnection>;
  fetchImpl?: typeof fetch;
  statsPollIntervalMs?: number;
}

function classifyMicError(err: unknown): { isPermissionDenied: boolean; message: string } {
  if (err instanceof Error) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return {
        isPermissionDenied: true,
        message:
          "Browser microphone permission was denied. Allow microphone access in your browser site settings, then tap Enable Mic again.",
      };
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return {
        isPermissionDenied: false,
        message: "No microphone was detected on this device.",
      };
    }
    return { isPermissionDenied: false, message: err.message };
  }
  return { isPermissionDenied: false, message: "Failed to enable microphone" };
}

export function PocSpeaker({
  connectSpeaker = connectSpeakerPublisher,
  fetchImpl = fetch,
  statsPollIntervalMs = 2000,
}: PocSpeakerProps) {
  const [roomName, setRoomName] = useState("micrelay-poc");
  const [speakerLabel, setSpeakerLabel] = useState("phone-1");
  const [phase, setPhase] = useState<SpeakerPocPhase>("IDLE");
  const [connectionState, setConnectionState] = useState<HostConnectionState | "idle">("idle");
  const [sessionIdentity, setSessionIdentity] = useState<string | null>(null);
  const [trackSettings, setTrackSettings] = useState<TrackSettingsDiagnostics | null>(null);
  const [iceDiagnostics, setIceDiagnostics] = useState<IceDiagnostics | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);

  const connectionRef = useRef<SpeakerRoomConnection | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const mountedRef = useRef(true);

  const releaseWakeLock = useCallback(async () => {
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (!lock) return;
    try {
      await lock.release();
    } catch {
      // Best-effort only: never fail teardown on wakeLock release errors.
    }
  }, []);

  const acquireWakeLock = useCallback(async () => {
    try {
      const nav = navigator as unknown as NavigatorWithWakeLock;
      if (nav.wakeLock && typeof nav.wakeLock.request === "function") {
        wakeLockRef.current = await nav.wakeLock.request("screen");
      }
    } catch {
      // Best-effort UX aid only (TRD §4.1).
    }
  }, []);

  const cleanup = useCallback(async () => {
    const conn = connectionRef.current;
    connectionRef.current = null;
    if (conn) {
      await conn.disconnect().catch(() => undefined);
    }
    await releaseWakeLock();
  }, [releaseWakeLock]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void cleanup();
    };
  }, [cleanup]);

  // Poll non-PII ICE candidate pair diagnostics while armed/transmitting.
  useEffect(() => {
    if (phase !== "ARMED_MUTED" && phase !== "TRANSMITTING") {
      return;
    }

    let cancelled = false;
    const poll = async () => {
      const conn = connectionRef.current;
      if (!conn || cancelled) return;
      try {
        const stats = await conn.getIceDiagnostics();
        if (!cancelled && mountedRef.current) {
          setIceDiagnostics(stats);
        }
      } catch {
        // Ignore transient stats read failures.
      }
    };

    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, statsPollIntervalMs);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [phase, statsPollIntervalMs]);

  const handleArmMic = async () => {
    if (phase === "REQUESTING_MIC" || phase === "CONNECTING_MEDIA" || connectionRef.current) {
      return;
    }

    setErrorMessage(null);
    setPermissionDenied(false);
    setPhase("REQUESTING_MIC");

    try {
      const response = await fetchImpl("/api/v1/poc/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "speaker",
          roomName: roomName.trim(),
          identity: speakerLabel.trim() || undefined,
        }),
      });

      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const msg =
          typeof body === "object" &&
          body !== null &&
          "error" in body &&
          typeof (body as { error?: { message?: unknown } }).error?.message === "string"
            ? (body as { error: { message: string } }).error.message
            : `Token request failed (${response.status})`;
        throw new Error(msg);
      }

      const grant = PocTokenResponseSchema.parse(body);

      if (!mountedRef.current) return;
      setSessionIdentity(grant.identity);
      setPhase("CONNECTING_MEDIA");

      const connection = await connectSpeaker({
        livekitUrl: grant.livekitUrl,
        token: grant.token,
        onConnectionStateChanged: (nextState) => {
          if (mountedRef.current) {
            setConnectionState(nextState);
          }
        },
        onDisconnected: () => {
          void releaseWakeLock();
          if (mountedRef.current) {
            setPhase("IDLE");
            setConnectionState("disconnected");
          }
        },
      });

      if (!mountedRef.current) {
        await connection.disconnect();
        return;
      }

      connectionRef.current = connection;
      setTrackSettings(connection.getTrackSettings());
      setPhase("ARMED_MUTED");
      void acquireWakeLock();
    } catch (err) {
      await cleanup();
      if (mountedRef.current) {
        const classified = classifyMicError(err);
        setPermissionDenied(classified.isPermissionDenied);
        setErrorMessage(classified.message);
        setPhase("ERROR");
        setConnectionState("idle");
      }
    }
  };

  const handleTransmitChange = useCallback((active: boolean) => {
    const conn = connectionRef.current;
    if (!conn) return;
    setPhase(active ? "TRANSMITTING" : "ARMED_MUTED");
    void conn.setTransmitting(active).catch(() => {
      if (mountedRef.current) {
        setPhase("ARMED_MUTED");
      }
    });
  }, []);

  const handleFinish = async () => {
    await cleanup();
    if (mountedRef.current) {
      setPhase("IDLE");
      setConnectionState("idle");
      setSessionIdentity(null);
      setTrackSettings(null);
      setIceDiagnostics(null);
    }
  };

  const isArmed = phase === "ARMED_MUTED" || phase === "TRANSMITTING";
  const isBusy = phase === "REQUESTING_MIC" || phase === "CONNECTING_MEDIA";
  const isInsecureOrigin = typeof window !== "undefined" && window.isSecureContext === false;

  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar>
        <span className="mr-pill mr-pill-peach font-mono text-xs">PoC Speaker · Dev Only</span>
      </BrandBar>

      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-6 px-4 py-8 sm:px-5">
        <header className="flex flex-col gap-2">
          <div className="mr-pill mr-pill-peach w-fit font-mono text-xs">
            Phase 0 PoC — Speaker Arm-then-Talk Publisher (Dev Only)
          </div>
          <h1 className="mr-display text-4xl text-ink">MicRelay PoC Speaker</h1>
          <p className="text-sm font-medium text-ink/80">
            Step 1: Tap Enable Mic to grant browser microphone permission and publish a muted track.
            Step 2: Press and hold the Talk button to transmit. Browser mic permission is separate
            from host floor authorization.
          </p>
        </header>

        {isInsecureOrigin && (
          <div
            role="alert"
            className="mr-card-peach px-4 py-3 text-sm font-bold text-ink"
          >
            This page is not running over HTTPS. Mobile browsers block microphone access on plain
            HTTP URLs — open this page through your Cloudflare HTTPS tunnel.
          </div>
        )}

        <section className="mr-card flex flex-col gap-4 p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="speaker-room-name"
                className="text-xs font-extrabold uppercase tracking-wider text-ink"
              >
                PoC Room Name
              </label>
              <input
                id="speaker-room-name"
                type="text"
                value={roomName}
                disabled={isArmed || isBusy}
                onChange={(e) => setRoomName(e.target.value)}
                className="mr-input text-sm disabled:opacity-60"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="speaker-label"
                className="text-xs font-extrabold uppercase tracking-wider text-ink"
              >
                Device Label
              </label>
              <input
                id="speaker-label"
                type="text"
                value={speakerLabel}
                disabled={isArmed || isBusy}
                onChange={(e) => setSpeakerLabel(e.target.value)}
                className="mr-input text-sm disabled:opacity-60"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-3">
            {!isArmed ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleArmMic()}
                className="mr-btn mr-btn-electric px-4 py-2.5 text-sm"
              >
                {isBusy ? "Enabling Mic…" : "Enable Mic (Arm)"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleFinish()}
                className="mr-btn mr-btn-ink px-4 py-2.5 text-sm"
              >
                Finish / Release Mic
              </button>
            )}
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-xl border-2 border-ink bg-coral px-4 py-3 text-sm font-bold text-ink"
            >
              <p>{errorMessage}</p>
              {permissionDenied && (
                <p className="text-xs font-semibold text-ink/85">
                  Recovery: Tap the lock/settings icon in your browser address bar → set Microphone
                  to Allow → return here and tap Enable Mic (Arm).
                </p>
              )}
            </div>
          )}

          <div className="rounded-2xl border-2 border-ink bg-ink p-5">
            <HoldToTalkButton
              disabled={!isArmed}
              isTransmitting={phase === "TRANSMITTING"}
              onTransmitChange={handleTransmitChange}
            />
          </div>
        </section>

        <section className="mr-card flex flex-col gap-4 p-5 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                Speaker State
              </div>
              <div className="font-mono font-bold text-ink" data-testid="speaker-phase">
                {phase}
              </div>
            </div>
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                LiveKit Link
              </div>
              <div className="font-mono text-ink">{connectionState}</div>
            </div>
            <div className="col-span-2">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                Session Identity
              </div>
              <div className="truncate font-mono text-ink" dir="auto">
                {sessionIdentity ?? "—"}
              </div>
            </div>
          </div>

          <div className="border-t-2 border-dashed border-divider pt-3">
            <div className="mb-2 font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
              Track getSettings()
            </div>
            {trackSettings ? (
              <dl
                className="grid grid-cols-2 gap-2 font-mono text-xs text-ink"
                data-testid="track-settings"
              >
                <div>sampleRate: {trackSettings.sampleRate ?? "n/a"}</div>
                <div>channelCount: {trackSettings.channelCount ?? "n/a"}</div>
                <div>echoCancellation: {String(trackSettings.echoCancellation)}</div>
                <div>noiseSuppression: {String(trackSettings.noiseSuppression)}</div>
                <div>autoGainControl: {String(trackSettings.autoGainControl)}</div>
              </dl>
            ) : (
              <p className="text-xs font-medium text-ink/65">
                Enable mic to inspect browser audio settings.
              </p>
            )}
          </div>

          <div className="border-t-2 border-dashed border-divider pt-3">
            <div className="mb-2 font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
              ICE Transport Diagnostics
            </div>
            {iceDiagnostics ? (
              <dl
                className="grid grid-cols-2 gap-2 font-mono text-xs text-ink"
                data-testid="ice-diagnostics"
              >
                <div>localCandidate: {iceDiagnostics.localCandidateType}</div>
                <div>remoteCandidate: {iceDiagnostics.remoteCandidateType}</div>
                <div>protocol: {iceDiagnostics.protocol ?? "n/a"}</div>
                <div>
                  ICE RTT (not phone-to-PA):{" "}
                  {iceDiagnostics.currentRoundTripTimeMs !== null
                    ? `${iceDiagnostics.currentRoundTripTimeMs} ms`
                    : "n/a"}
                </div>
              </dl>
            ) : (
              <p className="text-xs font-medium text-ink/65">
                Waiting for active ICE candidate pair…
              </p>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
