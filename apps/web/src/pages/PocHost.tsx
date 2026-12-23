import { PocTokenResponseSchema } from "@micrelay/contracts";
import { useEffect, useRef, useState } from "react";
import { BrandBar } from "../components/BrandBar.js";
import {
  HostAudioEngine,
  MASTER_GAIN_DEFAULT,
  MASTER_GAIN_MAX,
  MASTER_GAIN_MIN,
  type AudioMeterReading,
} from "../lib/hostAudioEngine.js";
import {
  connectHostReceiveOnly,
  type ConnectHostReceiveOnlyOptions,
  type HostConnectionState,
  type HostRoomConnection,
} from "../lib/livekitClient.js";

export interface PocHostProps {
  createEngine?: () => HostAudioEngine;
  connectHost?: (options: ConnectHostReceiveOnlyOptions) => Promise<HostRoomConnection>;
  fetchImpl?: typeof fetch;
}

function defaultCreateEngine(): HostAudioEngine {
  return new HostAudioEngine();
}

export function PocHost({
  createEngine = defaultCreateEngine,
  connectHost = connectHostReceiveOnly,
  fetchImpl = fetch,
}: PocHostProps) {
  const [roomName, setRoomName] = useState("micrelay-poc");
  const [connectionState, setConnectionState] = useState<HostConnectionState | "idle">("idle");
  const [hostIdentity, setHostIdentity] = useState<string | null>(null);
  const [activeSpeakerIdentity, setActiveSpeakerIdentity] = useState<string | null>(null);
  const [meter, setMeter] = useState<AudioMeterReading>({ rms: 0, peakDbfs: -60 });
  const [muted, setMuted] = useState(false);
  const [masterGain, setMasterGain] = useState(MASTER_GAIN_DEFAULT);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const engineRef = useRef<HostAudioEngine | null>(null);
  const roomRef = useRef<HostRoomConnection | null>(null);
  const mountedRef = useRef(true);

  const cleanup = async () => {
    const room = roomRef.current;
    roomRef.current = null;
    if (room) {
      await room.disconnect().catch(() => undefined);
    }

    const engine = engineRef.current;
    engineRef.current = null;
    if (engine) {
      await engine.dispose().catch(() => undefined);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void cleanup();
    };
  }, []);

  const handleStart = async () => {
    if (starting || roomRef.current) return;

    setStarting(true);
    setErrorMessage(null);

    const engine = createEngine();
    engineRef.current = engine;

    try {
      // Must execute inside the click gesture for iOS Safari / Chromium autoplay unlock.
      await engine.init((reading) => {
        if (mountedRef.current) {
          setMeter(reading);
        }
      });
      engine.setMasterGain(masterGain);
      engine.setMuted(muted);

      const response = await fetchImpl("/api/v1/poc/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "host", roomName: roomName.trim() }),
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

      if (!mountedRef.current) {
        await engine.dispose();
        return;
      }

      setHostIdentity(grant.identity);

      const connection = await connectHost({
        livekitUrl: grant.livekitUrl,
        token: grant.token,
        onConnectionStateChanged: (nextState) => {
          if (mountedRef.current) {
            setConnectionState(nextState);
          }
        },
        onAudioTrackSubscribed: ({ mediaStreamTrack, participantIdentity }) => {
          engine.attachRemoteTrack(mediaStreamTrack);
          if (mountedRef.current) {
            setActiveSpeakerIdentity(participantIdentity);
          }
        },
        onAudioTrackUnsubscribed: () => {
          engine.detachRemoteTrack();
          if (mountedRef.current) {
            setActiveSpeakerIdentity(null);
          }
        },
        onDisconnected: () => {
          engine.detachRemoteTrack();
          if (mountedRef.current) {
            setActiveSpeakerIdentity(null);
          }
        },
      });

      if (!mountedRef.current) {
        await connection.disconnect();
        await engine.dispose();
        return;
      }

      roomRef.current = connection;
    } catch (err) {
      await cleanup();
      if (mountedRef.current) {
        setConnectionState("idle");
        setActiveSpeakerIdentity(null);
        setErrorMessage(err instanceof Error ? err.message : "Failed to start host audio engine");
      }
    } finally {
      if (mountedRef.current) {
        setStarting(false);
      }
    }
  };

  const handleStop = async () => {
    await cleanup();
    if (mountedRef.current) {
      setConnectionState("idle");
      setActiveSpeakerIdentity(null);
      setHostIdentity(null);
      setMeter({ rms: 0, peakDbfs: -60 });
    }
  };

  const handleToggleMute = () => {
    const nextMuted = !muted;
    setMuted(nextMuted);
    engineRef.current?.setMuted(nextMuted);
  };

  const handleGainChange = (nextValue: number) => {
    setMasterGain(nextValue);
    engineRef.current?.setMasterGain(nextValue);
  };

  const handleTestTone = () => {
    try {
      engineRef.current?.playTestTone();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to play test tone");
    }
  };

  const isActive = connectionState !== "idle";
  const rmsPercent = Math.min(100, Math.round(meter.rms * 100));

  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar>
        <span className="mr-pill mr-pill-peach font-mono text-xs">PoC Host · Dev Only</span>
      </BrandBar>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6">
        <header className="flex flex-col gap-2">
          <div className="mr-pill mr-pill-peach w-fit font-mono text-xs">
            Phase 0 PoC — Receive-Only Host Audio Engine (Dev Only)
          </div>
          <h1 className="mr-display text-4xl text-ink">MicRelay PoC Host</h1>
          <p className="text-sm font-medium text-ink/80">
            Click Start Audio Engine to unlock browser audio playback and subscribe to incoming
            speaker audio in receive-only mode. This page never accesses your microphone.
          </p>
        </header>

        <section className="mr-card flex flex-col gap-4 p-5">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="poc-room-name"
              className="text-xs font-extrabold uppercase tracking-wider text-ink"
            >
              PoC Room Name
            </label>
            <input
              id="poc-room-name"
              type="text"
              value={roomName}
              disabled={isActive || starting}
              onChange={(e) => setRoomName(e.target.value)}
              className="mr-input text-sm disabled:opacity-60"
            />
          </div>

          <div className="flex flex-wrap gap-3">
            {!isActive ? (
              <button
                type="button"
                disabled={starting}
                onClick={() => void handleStart()}
                className="mr-btn mr-btn-electric px-4 py-2 text-sm"
              >
                {starting ? "Starting…" : "Start Audio Engine"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleStop()}
                className="mr-btn mr-btn-ink px-4 py-2 text-sm"
              >
                Stop Audio Engine
              </button>
            )}

            <button
              type="button"
              disabled={!isActive}
              onClick={handleToggleMute}
              className={`mr-btn mr-btn-sm px-4 py-2 text-sm ${
                muted ? "mr-btn-ink" : "mr-btn-coral"
              }`}
            >
              {muted ? "Unmute Host Output" : "Panic Mute"}
            </button>

            <button
              type="button"
              disabled={!isActive}
              onClick={handleTestTone}
              className="mr-btn mr-btn-cream mr-btn-sm px-4 py-2 text-sm"
            >
              Test Tone (440 Hz)
            </button>
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between font-mono text-xs font-bold text-ink">
              <label htmlFor="host-master-gain">Master Gain</label>
              <span>{Math.round(masterGain * 100)}%</span>
            </div>
            <input
              id="host-master-gain"
              type="range"
              min={MASTER_GAIN_MIN}
              max={MASTER_GAIN_MAX}
              step={0.05}
              value={masterGain}
              onChange={(e) => handleGainChange(Number(e.target.value))}
              className="w-full accent-ink"
            />
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border-2 border-ink bg-coral px-3.5 py-2.5 text-sm font-bold text-ink"
            >
              {errorMessage}
            </div>
          )}
        </section>

        <section className="mr-card flex flex-col gap-4 p-5">
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                Connection
              </div>
              <div className="font-mono font-bold text-ink" data-testid="connection-state">
                {connectionState}
              </div>
            </div>
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                DSP Mode
              </div>
              <div className="font-semibold text-ink">Bypass (default)</div>
            </div>
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                Host Identity
              </div>
              <div className="truncate font-mono text-ink" dir="auto">
                {hostIdentity ?? "—"}
              </div>
            </div>
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink/65">
                Active Speaker
              </div>
              <div
                className="truncate font-mono font-bold text-ink"
                dir="auto"
                data-testid="active-speaker"
              >
                {activeSpeakerIdentity ?? "Waiting for speaker…"}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between font-mono text-xs font-bold text-ink">
              <span>Output RMS Level</span>
              <span>
                {rmsPercent}% ({meter.peakDbfs.toFixed(1)} dBFS)
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="Output RMS Level"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={rmsPercent}
              className="mr-lvl w-full"
            >
              <div
                className="h-full bg-electricBlue motion-safe:transition-[width] motion-safe:duration-75"
                style={{ width: `${rmsPercent}%` }}
              />
            </div>
          </div>

          <p className="text-xs font-medium text-ink/75">
            Audio safety note: Web Audio controls are experimental and are not a brick-wall peak
            limiter or feedback-immunity guarantee. Keep a physical mixer mute fader ready.
          </p>
        </section>
      </main>
    </div>
  );
}
