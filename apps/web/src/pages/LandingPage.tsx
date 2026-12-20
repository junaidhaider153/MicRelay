import { LIMITS } from "@micrelay/contracts";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { BrandBar } from "../components/BrandBar.js";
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
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-[#FFF8F0] text-[#161A2E]">
      <BrandBar>
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-pill mr-pill-cream hidden sm:inline-flex">
            <span className="mr-dot" aria-hidden="true" />
            Host-moderated · Push-to-Talk
          </span>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setSelfTestOpen(true);
            }}
            className="mr-btn mr-btn-cream mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
          >
            15-Second Solo Self-Test
          </button>
        </div>
      </BrandBar>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center gap-6 px-4 py-6 pb-[max(2.5rem,env(safe-area-inset-bottom))] sm:gap-8 sm:px-6 sm:py-10">
        {/* Studio Hero Header */}
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="mr-pill mr-pill-coral">
              <span className="mr-dot" aria-hidden="true" />
              Live Audience Mic
            </span>
            <span className="text-xs font-semibold text-[#4A5070]">
              Host-moderated · Push-to-Talk · No attendee login
            </span>
          </div>

          <h1 className="mr-display text-5xl text-[#161A2E] sm:text-7xl">
            Mic<span className="inline-block -rotate-2 rounded-lg bg-[#FF8066] px-2">Relay</span>
          </h1>
          <p className="max-w-2xl text-sm font-semibold leading-relaxed text-[#4A5070] sm:text-base">
            Zero-install browser audience microphone platform for lectures, seminars, and town
            halls. Room short codes are {LIMITS.publicCodeLength} characters and display names
            support up to {LIMITS.displayNameMax} characters. Audience microphones stay off until
            the host approves a turn and the attendee grants browser microphone permission.
          </p>
        </section>

        {error && !selfTestOpen && (
          <div
            role="alert"
            className="mr-card-coral px-4 py-3 text-sm font-bold text-[#161A2E]"
          >
            {error}
          </div>
        )}

        {/* Primary CTAs Grid */}
        <section className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {/* CTA 1: Host a Room */}
          <form
            onSubmit={handleCreateRoom}
            className="mr-card flex flex-col justify-between gap-5 p-5 sm:p-6"
          >
            <div className="flex flex-col gap-4">
              <div>
                <h2 className="mr-display text-3xl text-[#161A2E]">Host a Room</h2>
                <p className="mt-1 text-xs font-semibold text-[#4A5070]">
                  Opens the Host Moderation Console with QR code, Projector View, and instant
                  Spacebar mute.
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="room-title"
                  className="text-xs font-extrabold uppercase tracking-wider text-[#4A5070]"
                >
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
                  className="mr-input text-sm"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="max-slot-seconds"
                  className="text-xs font-extrabold uppercase tracking-wider text-[#4A5070]"
                >
                  Max Speaker Slot (seconds)
                </label>
                <input
                  id="max-slot-seconds"
                  type="number"
                  min={LIMITS.maxSlotSecondsMin}
                  max={LIMITS.maxSlotSecondsMax}
                  value={maxSlotSeconds}
                  onChange={(e) => setMaxSlotSeconds(Number(e.target.value))}
                  className="mr-input !w-36 text-sm"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={creating}
              className="mr-btn min-h-12 w-full px-5 py-3 text-sm sm:text-base"
            >
              {creating ? "Creating Room…" : "Create Room & Open Host Console"}
            </button>
          </form>

          {/* CTA 2: Join with Code + CTA 3 Card */}
          <div className="flex flex-col gap-6">
            <form onSubmit={handleJoinCode} className="mr-card-peach flex flex-col gap-4 p-5 sm:p-6">
              <div>
                <h2 className="mr-display text-3xl text-[#161A2E]">Join with Code</h2>
                <p className="mt-1 text-xs font-semibold text-[#4A5070]">
                  Enter the {LIMITS.publicCodeLength}-character code shown on the auditorium
                  projector.
                </p>
              </div>

              <div className="flex flex-wrap items-end gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <label
                    htmlFor="join-code"
                    className="text-xs font-extrabold uppercase tracking-wider text-[#4A5070]"
                  >
                    {LIMITS.publicCodeLength}-Char Room Code
                  </label>
                  <input
                    id="join-code"
                    type="text"
                    maxLength={LIMITS.publicCodeLength + 4}
                    placeholder="K7M4P9"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value)}
                    className="mr-input font-mono text-base uppercase tracking-widest"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!isJoinCodeValid}
                  className="mr-btn mr-btn-navy min-h-12 w-full px-5 py-2.5 text-sm sm:w-auto"
                >
                  Join Room
                </button>
              </div>
            </form>

            <section className="mr-card-blue flex flex-1 flex-col justify-between gap-4 p-5 sm:p-6">
              <div>
                <h2 className="mr-display text-2xl text-[#161A2E]">Try Before Your Event</h2>
                <p className="mt-1 text-xs font-semibold leading-relaxed text-[#161A2E]/85">
                  Walk through the moderated queue in a local{" "}
                  <strong className="rounded bg-[#FF8066] px-1.5 py-0.5 text-[#161A2E]">DEMO</strong>{" "}
                  sandbox or launch a real 15-second solo check with your own laptop and phone.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setSelfTestOpen(true);
                }}
                className="mr-btn mr-btn-cream mr-btn-sm min-h-11 w-full px-4 py-2 text-xs sm:w-fit"
              >
                Open 15-Second Solo Self-Test
              </button>
            </section>
          </div>
        </section>

        {/* Honest 3-step Architecture Summary */}
        <footer className="mr-card grid grid-cols-1 gap-4 p-5 text-xs text-[#4A5070] sm:grid-cols-3">
          <div>
            <strong className="mr-display block text-lg text-[#161A2E]">1. Control Plane Join</strong>
            <p className="mt-1 font-semibold">
              Attendees join via QR/code with no mic access requested.
            </p>
          </div>
          <div>
            <strong className="mr-display block text-lg text-[#161A2E]">
              2. Single-Speaker Floor
            </strong>
            <p className="mt-1 font-semibold">
              Host approves one queued speaker at a time; Spacebar always mutes.
            </p>
          </div>
          <div>
            <strong className="mr-display block text-lg text-[#161A2E]">3. Arm-then-Talk PTT</strong>
            <p className="mt-1 font-semibold">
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
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#161A2E]/75 p-3 sm:p-4"
          >
            <div className="mr-card flex max-h-[90dvh] w-full max-w-2xl flex-col gap-4 overflow-y-auto bg-[#FFF8F0] p-4 sm:gap-5 sm:p-6">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="mr-display text-3xl text-[#161A2E]">15-Second Solo Self-Test</h2>
                  <p className="mt-1 text-xs font-semibold text-[#4A5070]">
                    Verify your laptop speakers/mixer and your own phone end-to-end, or preview the
                    queue flow in the simulated DEMO sandbox.
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close Self-Test"
                  onClick={() => setSelfTestOpen(false)}
                  className="mr-btn mr-btn-cream mr-btn-sm min-h-9 px-3 py-1 text-xs"
                >
                  Close
                </button>
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-2xl border-2 border-[#161A2E] bg-[#FF8066] px-4 py-2.5 text-xs font-bold text-[#161A2E]"
                >
                  {error}
                </div>
              )}

              {/* Part 1: Real Live Solo Checklist */}
              <section className="flex flex-col gap-3 rounded-2xl border-2 border-[#161A2E] bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="mr-display text-xl text-[#161A2E]">
                    Live Laptop + Phone Checklist
                  </h3>
                  <button
                    type="button"
                    disabled={creating}
                    onClick={() => void createAndOpenRoom("Solo Self-Test", 60)}
                    className="mr-btn mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
                  >
                    {creating ? "Launching…" : "Launch Live Self-Test Room"}
                  </button>
                </div>

                <ol className="flex flex-col gap-2 text-xs font-semibold text-[#161A2E]">
                  {SOLO_CHECKLIST_STEPS.map((step, idx) => (
                    <li key={step}>
                      <label className="flex cursor-pointer items-start gap-2.5">
                        <input
                          type="checkbox"
                          checked={checkedSteps[idx] ?? false}
                          onChange={() => toggleChecklistStep(idx)}
                          className="mt-0.5 accent-[#1E2A5E]"
                        />
                        <span className={checkedSteps[idx] ? "text-[#4A5070] line-through" : ""}>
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
                className="flex flex-col gap-3 rounded-2xl border-2 border-[#161A2E] bg-[#FBE4D2] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="mr-pill mr-pill-coral">DEMO</span>
                    <h3 className="mr-display text-xl text-[#161A2E]">
                      Simulated Queue Walkthrough (No Real Audio)
                    </h3>
                  </div>
                  {demoStage !== "IDLE" && (
                    <button
                      type="button"
                      onClick={() => setDemoStage("IDLE")}
                      className="text-xs font-extrabold text-[#1E2A5E] underline"
                    >
                      Reset Demo
                    </button>
                  )}
                </div>

                <p className="text-xs font-semibold text-[#4A5070]">
                  Local preview only — demonstrates how host approval and browser mic consent stay
                  separate before any audio transmits.
                </p>

                <div
                  data-testid="demo-stage-status"
                  className="rounded-xl border-2 border-[#161A2E] bg-[#FFF8F0] px-3.5 py-3 text-xs font-semibold text-[#161A2E]"
                >
                  {demoStage === "IDLE" && (
                    <span>
                      <strong>Step 1 (Attendee):</strong> Connected on control plane only — mic is
                      off.
                    </span>
                  )}
                  {demoStage === "QUEUED" && (
                    <span>
                      <strong className="text-[#1E2A5E]">Step 2 (Queued #1):</strong> Hand raised in
                      Host Voice Queue. Still zero WebRTC connection.
                    </span>
                  )}
                  {demoStage === "APPROVED" && (
                    <span>
                      <strong className="text-[#1E2A5E]">Step 3 (Host Approved):</strong> Short-TTL
                      publish token sent privately. Attendee must tap Enable Mic to grant browser
                      mic consent.
                    </span>
                  )}
                  {demoStage === "ARMED" && (
                    <span>
                      <strong className="text-[#1E2A5E]">Step 4 (Mic Armed — Muted):</strong> Track
                      published muted. Hold to Talk unmutes instantly.
                    </span>
                  )}
                  {demoStage === "SPEAKING" && (
                    <span>
                      <strong className="text-[#1E2A5E]">Step 5 (DEMO ON AIR):</strong> Transmitting
                      while button held. Host Spacebar mutes and revokes immediately.
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap gap-2">
                  {demoStage === "IDLE" && (
                    <button
                      type="button"
                      onClick={() => setDemoStage("QUEUED")}
                      className="mr-btn mr-btn-coral mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
                    >
                      Demo: Raise Hand
                    </button>
                  )}
                  {demoStage === "QUEUED" && (
                    <button
                      type="button"
                      onClick={() => setDemoStage("APPROVED")}
                      className="mr-btn mr-btn-navy mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
                    >
                      Demo: Host Approve
                    </button>
                  )}
                  {demoStage === "APPROVED" && (
                    <button
                      type="button"
                      onClick={() => setDemoStage("ARMED")}
                      className="mr-btn mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
                    >
                      Demo: Enable Mic
                    </button>
                  )}
                  {demoStage === "ARMED" && (
                    <button
                      type="button"
                      onClick={() => setDemoStage("SPEAKING")}
                      className="mr-btn mr-btn-coral mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
                    >
                      Demo: Hold to Talk
                    </button>
                  )}
                  {demoStage === "SPEAKING" && (
                    <button
                      type="button"
                      onClick={() => setDemoStage("IDLE")}
                      className="mr-btn mr-btn-navy mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs"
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
    </div>
  );
}
