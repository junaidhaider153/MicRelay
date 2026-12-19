import { PocTokenResponseSchema } from "@micrelay/contracts";
import { useEffect, useRef, useState } from "react";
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

export function PocHost({
  createEngine = () => new HostAudioEngine(),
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
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-6 py-10">
      <header className="flex flex-col gap-2">
        <div className="inline-flex w-fit items-center gap-2 rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
          Phase 0 PoC — Receive-Only Host Audio Engine (Dev Only)
        </div>
        <h1 className="text-3xl font-bold tracking-tight text-white">MicRelay PoC Host</h1>
        <p className="text-sm text-slate-300">
          Click Start Audio Engine to unlock browser audio playback and subscribe to incoming
          speaker audio in receive-only mode. This page never accesses your microphone.
        </p>
      </header>

      <section className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="flex flex-col gap-2">
          <label htmlFor="poc-room-name" className="text-sm font-medium text-slate-200">
            PoC Room Name
          </label>
          <input
            id="poc-room-name"
            type="text"
            value={roomName}
            disabled={isActive || starting}
            onChange={(e) => setRoomName(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white disabled:opacity-60"
          />
        </div>

        <div className="flex flex-wrap gap-3">
          {!isActive ? (
            <button
              type="button"
              disabled={starting}
              onClick={() => void handleStart()}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
            >
              {starting ? "Starting…" : "Start Audio Engine"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStop()}
              className="rounded-lg bg-slate-700 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-600"
            >
              Stop Audio Engine
            </button>
          )}

          <button
            type="button"
            disabled={!isActive}
            onClick={handleToggleMute}
            className={`rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-40 ${
              muted
                ? "bg-red-600 text-white hover:bg-red-500"
                : "border border-red-500/50 bg-red-500/10 text-red-200 hover:bg-red-500/20"
            }`}
          >
            {muted ? "Unmute Host Output" : "Panic Mute"}
          </button>

          <button
            type="button"
            disabled={!isActive}
            onClick={handleTestTone}
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
          >
            Test Tone (440 Hz)
          </button>
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-xs text-slate-300">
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
            className="w-full accent-emerald-400"
          />
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/40 bg-red-950/60 px-3 py-2 text-sm text-red-200"
          >
            {errorMessage}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <div className="text-xs uppercase tracking-wider text-slate-400">Connection</div>
            <div className="font-mono font-semibold text-white" data-testid="connection-state">
              {connectionState}
            </div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wider text-slate-400">DSP Mode</div>
            <div className="font-medium text-slate-200">Bypass (default)</div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wider text-slate-400">Host Identity</div>
            <div className="truncate font-mono text-slate-200" dir="auto">
              {hostIdentity ?? "—"}
            </div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wider text-slate-400">Active Speaker</div>
            <div
              className="truncate font-mono font-semibold text-emerald-300"
              dir="auto"
              data-testid="active-speaker"
            >
              {activeSpeakerIdentity ?? "Waiting for speaker…"}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-xs text-slate-300">
            <span>Output RMS Level</span>
            <span className="font-mono">
              {rmsPercent}% ({meter.peakDbfs.toFixed(1)} dBFS)
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Output RMS Level"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={rmsPercent}
            className="h-3 w-full overflow-hidden rounded-full bg-slate-800"
          >
            <div
              className="h-full bg-emerald-400 transition-[width] duration-75"
              style={{ width: `${rmsPercent}%` }}
            />
          </div>
        </div>

        <p className="text-xs text-slate-400">
          Audio safety note: Web Audio controls are experimental and are not a brick-wall peak
          limiter or feedback-immunity guarantee. Keep a physical mixer mute fader ready.
        </p>
      </section>
    </main>
  );
}
