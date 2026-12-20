import { LIMITS } from "@micrelay/contracts";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { defaultApiClient, type ApiClient } from "../lib/apiClient.js";
import { saveHostSession } from "../lib/session.js";

export interface LandingPageProps {
  apiClient?: ApiClient;
}

type DemoStage = "IDLE" | "QUEUED" | "APPROVED" | "ARMED" | "SPEAKING";

const SOLO_CHECKLIST_STEPS = [
  "Create a live room on this laptop (Host Console).",
  "Click Start Audio Engine and Play Test Tone to verify speaker output.",
  "Click Show QR and scan it on your own phone over Wi-Fi or cellular.",
  "Raise your hand on the phone, click Approve on laptop, then tap Enable Mic on phone.",
  "Press & hold Hold to Talk on phone, then press Spacebar on laptop to Mute Mic.",
] as const;

export function normalizeJoinCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

export function LandingPage({ apiClient = defaultApiClient }: LandingPageProps) {
  const navigate = useNavigate();

  const [title, setTitle] = useState("");
  const [maxSlotSeconds, setMaxSlotSeconds] = useState(60);
  const [joinCode, setJoinCode] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 15-Second Solo Self-Test modal state
  const [selfTestOpen, setSelfTestOpen] = useState(false);
  const [checkedSteps, setCheckedSteps] = useState<boolean[]>(() =>
    SOLO_CHECKLIST_STEPS.map(() => false)
  );
  const [demoStage, setDemoStage] = useState<DemoStage>("IDLE");

  const creatingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Close Self-Test modal cleanly on Escape; strictly clean up listener on close or unmount.
  useEffect(() => {
    if (!selfTestOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelfTestOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selfTestOpen]);

  const createAndOpenRoom = async (roomTitle: string, slotSeconds: number) => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);

    try {
      const created = await apiClient.createRoom({
        title: roomTitle.trim() || "Live Q&A Session",
        maxSlotSeconds: slotSeconds,
      });
      if (!mountedRef.current) return;
      saveHostSession(created.roomId, {
        hostToken: created.hostToken,
        projectorToken: created.projectorToken,
        inviteUrl: created.inviteUrl,
        publicCode: created.publicCode,
      });
      setSelfTestOpen(false);
      void navigate(`/host/${created.roomId}`);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : "Failed to create room");
      }
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) {
        setCreating(false);
      }
    }
  };

  const handleCreateRoom = (e: React.FormEvent) => {
    e.preventDefault();
    void createAndOpenRoom(title, maxSlotSeconds);
  };

  const normalizedCode = normalizeJoinCode(joinCode);
  const isJoinCodeValid = normalizedCode.length === LIMITS.publicCodeLength;

  const handleJoinCode = (e: React.FormEvent) => {
    e.preventDefault();
    if (isJoinCodeValid) {
      void navigate(`/join/${normalizedCode}`);
    }
  };

  const toggleChecklistStep = (index: number) => {
    setCheckedSteps((prev) => prev.map((val, i) => (i === index ? !val : val)));
  };

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-4xl flex-col justify-center gap-6 overflow-x-clip px-4 py-6 pb-[max(2rem,env(safe-area-inset-bottom))] sm:gap-8 sm:px-6 sm:py-12">
      {/* Studio Header */}
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="rounded-xl bg-emerald-500 px-3 py-1 text-xs font-extrabold uppercase tracking-widest text-slate-950">
              Live Audience Mic
            </span>
            <span className="text-xs text-slate-400">
              Host-moderated · Push-to-Talk · No attendee login
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setSelfTestOpen(true);
            }}
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20"
          >
            15-Second Solo Self-Test
          </button>
        </div>

        <h1 className="text-4xl font-extrabold tracking-tight text-white">MicRelay</h1>
        <p className="max-w-2xl text-sm leading-relaxed text-slate-300">
          Zero-install browser audience microphone platform for lectures, seminars, and town halls.
          Room short codes are {LIMITS.publicCodeLength} characters and display names support up to{" "}
          {LIMITS.displayNameMax} characters. Audience microphones stay off until the host approves
          a turn and the attendee grants browser microphone permission.
        </p>
      </header>

      {error && !selfTestOpen && (
        <div
          role="alert"
          className="rounded-xl border border-red-500/40 bg-red-950/70 px-4 py-3 text-sm text-red-200"
        >
          {error}
        </div>
      )}

      {/* Primary CTAs Grid */}
      <section className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* CTA 1: Host a Room */}
        <form
          onSubmit={handleCreateRoom}
          className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/85 p-6"
        >
          <div className="flex flex-col gap-4">
            <div>
              <h2 className="text-lg font-bold text-white">Host a Room</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Opens the Host Moderation Console with QR code, Projector View, and instant Spacebar
                mute.
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="room-title" className="text-xs font-medium text-slate-300">
                Room Title
              </label>
              <input
                id="room-title"
                type="text"
                required
                dir="auto"
                minLength={LIMITS.titleMin}
                maxLength={LIMITS.titleMax}
                placeholder="e.g. BSCS Final Year Seminar Q&A"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="max-slot-seconds" className="text-xs font-medium text-slate-300">
                Max Speaker Slot (seconds)
              </label>
              <input
                id="max-slot-seconds"
                type="number"
                min={LIMITS.maxSlotSecondsMin}
                max={LIMITS.maxSlotSecondsMax}
                value={maxSlotSeconds}
                onChange={(e) => setMaxSlotSeconds(Number(e.target.value))}
                className="w-32 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={creating}
            className="w-full rounded-xl bg-emerald-500 px-5 py-3 text-sm font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {creating ? "Creating Room…" : "Create Room & Open Host Console"}
          </button>
        </form>

        {/* CTA 2: Join with Code + CTA 3 Card */}
        <div className="flex flex-col gap-6">
          <form
            onSubmit={handleJoinCode}
            className="flex flex-col gap-4 rounded-2xl border border-slate-800 bg-slate-900/85 p-6"
          >
            <div>
              <h2 className="text-lg font-bold text-white">Join with Code</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Enter the {LIMITS.publicCodeLength}-character code shown on the auditorium
                projector.
              </p>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <label htmlFor="join-code" className="text-xs font-medium text-slate-300">
                  {LIMITS.publicCodeLength}-Char Room Code
                </label>
                <input
                  id="join-code"
                  type="text"
                  maxLength={LIMITS.publicCodeLength + 4}
                  placeholder="K7M4P9"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 font-mono text-base uppercase tracking-widest text-white"
                />
              </div>
              <button
                type="submit"
                disabled={!isJoinCodeValid}
                className="min-h-11 w-full rounded-xl border border-slate-700 bg-slate-800 px-5 py-2.5 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-40 sm:w-auto"
              >
                Join Room
              </button>
            </div>
          </form>

          <section className="flex flex-1 flex-col justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
            <div>
              <h2 className="text-base font-bold text-white">Try Before Your Event</h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-400">
                Walk through the moderated queue in a local <strong className="text-amber-200">DEMO</strong>{" "}
                sandbox or launch a real 15-second solo check with your own laptop and phone.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setSelfTestOpen(true);
              }}
              className="w-fit rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-emerald-300 hover:bg-slate-700"
            >
              Open 15-Second Solo Self-Test
            </button>
          </section>
        </div>
      </section>

      {/* Honest 3-step Architecture Summary */}
      <footer className="grid grid-cols-1 gap-3 rounded-2xl border border-slate-800/80 bg-slate-900/40 p-4 text-xs text-slate-400 sm:grid-cols-3">
        <div>
          <strong className="text-slate-200">1. Control Plane Join</strong>
          <p className="mt-0.5">Attendees join via QR/code with no mic access requested.</p>
        </div>
        <div>
          <strong className="text-slate-200">2. Single-Speaker Floor</strong>
          <p className="mt-0.5">Host approves one queued speaker at a time; Spacebar always mutes.</p>
        </div>
        <div>
          <strong className="text-slate-200">3. Arm-then-Talk PTT</strong>
          <p className="mt-0.5">
            Approved speaker taps Enable Mic, connects muted, and holds to talk.
          </p>
        </div>
      </footer>

      {/* 15-Second Solo Self-Test & Badged DEMO Walkthrough Modal */}
      {selfTestOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="15-Second Solo Self-Test"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setSelfTestOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-3 sm:p-4"
        >
          <div className="flex max-h-[90dvh] w-full max-w-2xl flex-col gap-4 overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900 p-4 shadow-2xl sm:gap-5 sm:p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-bold text-white">15-Second Solo Self-Test</h2>
                <p className="mt-0.5 text-xs text-slate-300">
                  Verify your laptop speakers/mixer and your own phone end-to-end, or preview the
                  queue flow in the simulated DEMO sandbox.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Self-Test"
                onClick={() => setSelfTestOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:bg-slate-700"
              >
                Close
              </button>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl border border-red-500/40 bg-red-950/70 px-4 py-2.5 text-xs text-red-200"
              >
                {error}
              </div>
            )}

            {/* Part 1: Real Live Solo Checklist */}
            <section className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-white">Live Laptop + Phone Checklist</h3>
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => void createAndOpenRoom("Solo Self-Test", 60)}
                  className="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                >
                  {creating ? "Launching…" : "Launch Live Self-Test Room"}
                </button>
              </div>

              <ol className="flex flex-col gap-2 text-xs text-slate-200">
                {SOLO_CHECKLIST_STEPS.map((step, idx) => (
                  <li key={step}>
                    <label className="flex cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checkedSteps[idx] ?? false}
                        onChange={() => toggleChecklistStep(idx)}
                        className="mt-0.5 accent-emerald-400"
                      />
                      <span className={checkedSteps[idx] ? "text-slate-500 line-through" : ""}>
                        {idx + 1}. {step}
                      </span>
                    </label>
                  </li>
                ))}
              </ol>
            </section>

            {/* Part 2: Clearly Badged DEMO Simulated Queue Walkthrough */}
            <section
              aria-label="DEMO Queue Walkthrough"
              className="flex flex-col gap-3 rounded-xl border border-amber-500/50 bg-amber-950/25 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-amber-400 px-2.5 py-0.5 text-[11px] font-black uppercase tracking-wider text-slate-950">
                    DEMO
                  </span>
                  <h3 className="text-sm font-bold text-amber-100">
                    Simulated Queue Walkthrough (No Real Audio)
                  </h3>
                </div>
                {demoStage !== "IDLE" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("IDLE")}
                    className="text-[11px] font-medium text-amber-200 hover:underline"
                  >
                    Reset Demo
                  </button>
                )}
              </div>

              <p className="text-xs text-amber-100/80">
                Local preview only — demonstrates how host approval and browser mic consent stay
                separate before any audio transmits.
              </p>

              <div
                data-testid="demo-stage-status"
                className="rounded-lg border border-slate-800 bg-slate-950/90 px-3.5 py-3 text-xs text-slate-200"
              >
                {demoStage === "IDLE" && (
                  <span>
                    <strong className="text-white">Step 1 (Attendee):</strong> Connected on control
                    plane only — mic is off.
                  </span>
                )}
                {demoStage === "QUEUED" && (
                  <span>
                    <strong className="text-emerald-300">Step 2 (Queued #1):</strong> Hand raised in
                    Host Voice Queue. Still zero WebRTC connection.
                  </span>
                )}
                {demoStage === "APPROVED" && (
                  <span>
                    <strong className="text-emerald-300">Step 3 (Host Approved):</strong> Short-TTL
                    publish token sent privately. Attendee must tap Enable Mic to grant browser mic
                    consent.
                  </span>
                )}
                {demoStage === "ARMED" && (
                  <span>
                    <strong className="text-emerald-300">Step 4 (Mic Armed — Muted):</strong> Track
                    published muted. Hold to Talk unmutes instantly.
                  </span>
                )}
                {demoStage === "SPEAKING" && (
                  <span>
                    <strong className="text-red-400">Step 5 (DEMO ON AIR):</strong> Transmitting
                    while button held. Host Spacebar mutes and revokes immediately.
                  </span>
                )}
              </div>

              <div className="flex flex-wrap gap-2">
                {demoStage === "IDLE" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("QUEUED")}
                    className="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
                  >
                    Demo: Raise Hand
                  </button>
                )}
                {demoStage === "QUEUED" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("APPROVED")}
                    className="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
                  >
                    Demo: Host Approve
                  </button>
                )}
                {demoStage === "APPROVED" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("ARMED")}
                    className="rounded-lg bg-emerald-400 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-300"
                  >
                    Demo: Enable Mic
                  </button>
                )}
                {demoStage === "ARMED" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("SPEAKING")}
                    className="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
                  >
                    Demo: Hold to Talk
                  </button>
                )}
                {demoStage === "SPEAKING" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("IDLE")}
                    className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-red-500"
                  >
                    Demo: Mute Mic (Spacebar)
                  </button>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </main>
  );
}
