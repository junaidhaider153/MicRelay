import { LIMITS } from "@micrelay/contracts";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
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

const DEMO_STAGE_ORDER: readonly DemoStage[] = [
  "IDLE",
  "QUEUED",
  "APPROVED",
  "ARMED",
  "SPEAKING",
];

const MONITOR_BARS = Array.from({ length: 18 }, (_, i) => ({
  color: i % 3 === 0 ? "bg-coral" : i % 3 === 1 ? "bg-ink" : "bg-electricBlue",
  delay: `${(i * 0.11).toFixed(2)}s`,
  duration: `${(0.78 + (i % 4) * 0.16).toFixed(2)}s`,
}));

const MINI_HOST_BARS = Array.from({ length: 7 }, (_, i) => ({
  color: i % 2 === 0 ? "bg-ink" : "bg-electricBlue",
  delay: `${(i * 0.12).toFixed(2)}s`,
  duration: `${(0.8 + (i % 3) * 0.18).toFixed(2)}s`,
}));

const MINI_DEMO_BARS = Array.from({ length: 7 }, (_, i) => ({
  color: i % 2 === 0 ? "bg-ink" : "bg-coral",
  delay: `${(i * 0.13).toFixed(2)}s`,
  duration: `${(0.82 + (i % 3) * 0.16).toFixed(2)}s`,
}));

export function normalizeJoinCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

function getScrollBehavior(): ScrollBehavior {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return "auto";
  }
  return "smooth";
}

function scrollToSectionById(id: string): void {
  const el = document.getElementById(id);
  if (el && typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ behavior: getScrollBehavior(), block: "start" });
  }
}

export function LandingPage({ apiClient = defaultApiClient }: LandingPageProps) {
  const navigate = useNavigate();
  const location = useLocation();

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

  // Support direct hash URLs on initial load (e.g. /#host-room-card from Create New Room)
  // and immediately settle the address bar cleanly on `/` via replaceState.
  useEffect(() => {
    const rawHash = location.hash || (typeof window !== "undefined" ? window.location.hash : "");
    if (!rawHash) return;
    const targetId = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
    if (targetId) {
      scrollToSectionById(targetId);
    }
    if (typeof window !== "undefined" && window.location.hash) {
      try {
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}`
        );
      } catch {
        // Ignore history API restrictions in embedded environments.
      }
    }
  }, [location.hash]);

  const handleSectionAnchorClick = (id: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    scrollToSectionById(id);
  };

  const handleLogoClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (location.pathname === "/") {
      e.preventDefault();
      if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
        window.scrollTo({ top: 0, behavior: getScrollBehavior() });
      }
    }
  };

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

  const demoStageIndex = DEMO_STAGE_ORDER.indexOf(demoStage);

  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      {/* 1. Sticky Neo-Brutalist Navigation Bar */}
      <BrandBar onLogoClick={handleLogoClick}>
        <nav
          aria-label="Primary"
          className="hidden items-center gap-6 text-xs font-extrabold uppercase tracking-wider text-ink lg:flex"
        >
          <a
            href="#how-it-works"
            onClick={handleSectionAnchorClick("how-it-works")}
            className="decoration-2 underline-offset-4 hover:underline"
          >
            How It Works
          </a>
          <a
            href="#features"
            onClick={handleSectionAnchorClick("features")}
            className="decoration-2 underline-offset-4 hover:underline"
          >
            Capabilities
          </a>
          <a
            href="#live-demo"
            onClick={handleSectionAnchorClick("live-demo")}
            className="decoration-2 underline-offset-4 hover:underline"
          >
            Live Demo
          </a>
          <a
            href="#use-cases"
            onClick={handleSectionAnchorClick("use-cases")}
            className="decoration-2 underline-offset-4 hover:underline"
          >
            Use Cases
          </a>
        </nav>

        <div className="flex flex-wrap items-center gap-2.5">
          <a
            href="#host-room-card"
            onClick={handleSectionAnchorClick("host-room-card")}
            className="mr-btn mr-btn-electric mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs no-underline"
          >
            Host a Room
          </a>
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

      <main className="flex-1 w-full">
        {/* 2. Hero Section */}
        <section className="mx-auto w-full max-w-6xl px-4 pt-9 pb-11 sm:px-6 sm:pt-14 sm:pb-16">
          <div className="grid grid-cols-1 items-center gap-8 lg:grid-cols-12 lg:gap-10">
            {/* Left Copy & Primary Anchors */}
            <div className="mr-enter mr-enter-delay-1 lg:col-span-7">
              <div className="mb-4 flex flex-wrap items-center gap-3">
                <span className="mr-pill mr-pill-coral">
                  <span className="mr-dot" aria-hidden="true" />
                  Live Audience Mic
                </span>
                <span className="text-xs font-semibold text-ink/75 sm:text-sm">
                  Host-moderated · Push-to-Talk · No attendee login
                </span>
              </div>

              <h1 className="mr-display mb-5 flex flex-wrap items-center gap-x-2 text-6xl tracking-tight text-ink sm:text-7xl lg:text-[82px]">
                Mic
                <span className="inline-block -rotate-2 rounded-xl border-[2.5px] border-ink bg-coral px-3.5 py-0.5 text-ink shadow-[4px_4px_0_#1a1a1a]">
                  Relay
                </span>
              </h1>

              <p className="mb-7 max-w-xl text-sm font-medium leading-relaxed text-ink/85 sm:text-base">
                Zero-install browser audience microphone platform for lectures, seminars, and town
                halls. Room short codes are {LIMITS.publicCodeLength} characters and display names
                support up to {LIMITS.displayNameMax} characters. Audience microphones stay off
                until the host approves a turn and the attendee grants browser microphone
                permission.
              </p>

              <div className="flex flex-wrap items-center gap-3.5">
                <a
                  href="#host-room-card"
                  onClick={handleSectionAnchorClick("host-room-card")}
                  className="mr-btn mr-btn-electric min-h-12 px-6 py-3 text-sm no-underline sm:text-base"
                >
                  Create Room &amp; Open Host Console
                </a>
                <a
                  href="#join-code-card"
                  onClick={handleSectionAnchorClick("join-code-card")}
                  className="mr-btn mr-btn-peach min-h-12 px-6 py-3 text-sm no-underline sm:text-base"
                >
                  Join with Code
                </a>
              </div>
            </div>

            {/* Right Decorative Preview Widget: Live Signal & Queue Monitor */}
            <div className="mr-enter mr-enter-delay-2 lg:col-span-5">
              <div
                aria-label="Live Signal and Queue Preview"
                className="mr-card mr-card-interactive p-5 sm:p-6"
              >
                <div className="mb-4 flex items-center justify-between gap-2 border-b-2 border-ink/15 pb-3.5">
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="mr-dot h-2.5 w-2.5 border border-ink bg-coral"
                    />
                    <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                      Live Signal &amp; Queue Monitor
                    </span>
                  </div>
                  <span className="rounded-md border-2 border-ink bg-cream px-2 py-0.5 font-mono text-[11px] font-bold text-ink">
                    PREVIEW
                  </span>
                </div>

                {/* Audio Floor Waveform */}
                <div className="mb-4 rounded-xl border-2 border-ink bg-cream p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-mono text-[11px] font-bold uppercase text-ink/70">
                      Audio Floor Signal
                    </span>
                    <span className="font-mono text-[11px] font-bold text-ink">
                      Single-Speaker · PTT
                    </span>
                  </div>
                  <div
                    aria-hidden="true"
                    className="flex h-10 items-end justify-between gap-1"
                  >
                    {MONITOR_BARS.map((bar, idx) => (
                      <span
                        key={idx}
                        className={`mr-eq-bar h-full w-1.5 rounded-full ${bar.color}`}
                        style={{
                          animationDelay: bar.delay,
                          animationDuration: bar.duration,
                        }}
                      />
                    ))}
                  </div>
                </div>

                {/* Floor & Queue Preview Rows */}
                <div className="mb-4 space-y-2.5">
                  <div className="flex items-center justify-between rounded-xl border-2 border-ink bg-coral/40 px-3.5 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <span className="mr-dot" aria-hidden="true" />
                      <span className="font-mono text-xs font-bold text-ink">
                        FLOOR · HOST APPROVED
                      </span>
                    </div>
                    <span className="rounded border border-ink bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-ink">
                      ON AIR
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-xl border-2 border-ink bg-skyCard/50 px-3.5 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 rounded-full border border-ink bg-electricBlue"
                      />
                      <span className="font-mono text-xs font-bold text-ink">
                        NEXT IN QUEUE · MUTED
                      </span>
                    </div>
                    <span className="rounded border border-ink bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-ink">
                      WAITING
                    </span>
                  </div>
                </div>

                {/* Signal-Flow Pulse Track */}
                <div className="pt-1">
                  <div className="mb-1.5 flex items-center justify-between font-mono text-[10px] font-bold uppercase text-ink/70">
                    <span>Browser Mic</span>
                    <span>Host Floor</span>
                    <span>Room PA</span>
                  </div>
                  <div aria-hidden="true" className="relative h-3">
                    <div className="absolute inset-x-0 top-1/2 h-[2.5px] -translate-y-1/2 rounded-full bg-ink/20" />
                    <span className="mr-signal-pulse absolute top-1/2 h-3 w-3 -translate-y-1/2 rounded-full border-2 border-ink bg-coral" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 3. High-Contrast Marquee Ticker Strip */}
        <div
          aria-label="Platform highlights"
          className="w-full overflow-hidden border-y-[2.5px] border-ink bg-ink py-3 text-cream"
        >
          <div className="mr-marquee-track font-mono text-xs font-bold uppercase tracking-widest sm:text-sm">
            <span className="px-4">
              ZERO-INSTALL BROWSER MIC • HOST-MODERATED QUEUE • {LIMITS.publicCodeLength}-CHAR ROOM
              CODE • PUSH-TO-TALK • INSTANT SPACEBAR MUTE • NO ATTENDEE LOGIN •
            </span>
            <span aria-hidden="true" className="px-4">
              ZERO-INSTALL BROWSER MIC • HOST-MODERATED QUEUE • {LIMITS.publicCodeLength}-CHAR ROOM
              CODE • PUSH-TO-TALK • INSTANT SPACEBAR MUTE • NO ATTENDEE LOGIN •
            </span>
          </div>
        </div>

        {/* 4. Interactive Action Cards Section */}
        <section
          id="live-demo"
          className="mx-auto w-full max-w-5xl scroll-mt-24 px-4 py-10 sm:px-6 sm:py-14"
        >
          {error && !selfTestOpen && (
            <div
              role="alert"
              className="mr-card-coral mb-6 px-4 py-3 text-sm font-bold text-ink"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-12">
            {/* Left Column: Host a Room */}
            <form
              id="host-room-card"
              onSubmit={handleCreateRoom}
              className="mr-card flex scroll-mt-24 flex-col justify-between gap-5 p-6 sm:p-7 lg:col-span-6"
            >
              <div className="flex flex-col gap-4">
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-3">
                    <h2 className="mr-display text-3xl text-ink sm:text-4xl">Host a Room</h2>
                    <div
                      aria-hidden="true"
                      className="flex h-6 items-end gap-1 rounded-lg border-2 border-ink bg-cream px-2 py-1"
                    >
                      {MINI_HOST_BARS.map((bar, idx) => (
                        <span
                          key={idx}
                          className={`mr-eq-bar h-full w-1 rounded-full ${bar.color}`}
                          style={{ animationDelay: bar.delay, animationDuration: bar.duration }}
                        />
                      ))}
                    </div>
                  </div>
                  <p className="text-sm font-medium text-ink/75">
                    Opens the Host Moderation Console with QR code, Projector View, and instant
                    Spacebar mute.
                  </p>
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="room-title"
                    className="text-xs font-extrabold uppercase tracking-wider text-ink"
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
                    className="text-xs font-extrabold uppercase tracking-wider text-ink"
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
                    className="mr-input !w-32 font-mono text-sm font-bold"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={creating}
                className="mr-btn mr-btn-electric min-h-12 w-full px-6 py-3.5 text-sm sm:text-base"
              >
                {creating ? "Creating Room…" : "Create Room & Open Host Console"}
              </button>
            </form>

            {/* Right Column: Join with Code + Try Before Your Event */}
            <div className="flex flex-col gap-6 lg:col-span-6">
              <form
                id="join-code-card"
                onSubmit={handleJoinCode}
                className="mr-card-peach flex scroll-mt-24 flex-col gap-4 p-6 sm:p-7"
              >
                <div>
                  <h2 className="mr-display text-3xl text-ink sm:text-4xl">Join with Code</h2>
                  <p className="mt-1 text-sm font-medium text-ink/80">
                    Enter the {LIMITS.publicCodeLength}-character code shown on the auditorium
                    projector.
                  </p>
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="join-code"
                    className="text-xs font-extrabold uppercase tracking-wider text-ink"
                  >
                    {LIMITS.publicCodeLength}-Char Room Code
                  </label>
                  <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
                    <input
                      id="join-code"
                      type="text"
                      maxLength={LIMITS.publicCodeLength + 4}
                      placeholder="K7M4P9"
                      value={joinCode}
                      onChange={(e) => setJoinCode(e.target.value)}
                      className="mr-input flex-1 font-mono text-base font-bold uppercase tracking-widest"
                    />
                    <button
                      type="submit"
                      disabled={!isJoinCodeValid}
                      className={`mr-btn min-h-12 whitespace-nowrap px-6 py-3 text-sm ${
                        isJoinCodeValid ? "mr-btn-coral" : "mr-btn-ink"
                      }`}
                    >
                      Join Room
                    </button>
                  </div>
                </div>
              </form>

              <section className="mr-card-sky flex flex-1 flex-col justify-between gap-4 p-6 sm:p-7">
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-3">
                    <h2 className="mr-display text-3xl text-ink sm:text-4xl">
                      Try Before Your Event
                    </h2>
                    <div
                      aria-hidden="true"
                      className="flex h-6 items-end gap-1 rounded-lg border-2 border-ink bg-white px-2 py-1"
                    >
                      {MINI_DEMO_BARS.map((bar, idx) => (
                        <span
                          key={idx}
                          className={`mr-eq-bar h-full w-1 rounded-full ${bar.color}`}
                          style={{ animationDelay: bar.delay, animationDuration: bar.duration }}
                        />
                      ))}
                    </div>
                  </div>
                  <p className="text-sm font-medium leading-relaxed text-ink/85">
                    Walk through the moderated queue in a local{" "}
                    <strong className="mx-0.5 inline-block rounded border border-ink bg-coral px-1.5 py-0.5 align-middle font-mono text-[11px] font-bold text-ink">
                      DEMO
                    </strong>{" "}
                    sandbox or launch a real 15-second solo check with your own laptop and phone.
                  </p>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setSelfTestOpen(true);
                    }}
                    className="mr-btn mr-btn-cream mr-btn-sm min-h-11 w-full px-5 py-2.5 text-xs sm:w-fit sm:text-sm"
                  >
                    Open 15-Second Solo Self-Test
                  </button>
                </div>
              </section>
            </div>
          </div>
        </section>

        {/* 5. How MicRelay Works (Signal Flow) */}
        <section
          id="how-it-works"
          className="mx-auto w-full max-w-5xl scroll-mt-24 px-4 pb-12 sm:px-6 sm:pb-14"
        >
          <div className="mb-5">
            <span className="mr-pill mr-pill-coral font-mono text-[11px] uppercase tracking-widest">
              Signal Flow
            </span>
            <h2 className="mr-display mt-3 text-4xl text-ink sm:text-5xl">How MicRelay Works</h2>
          </div>

          <div className="mr-card p-6 sm:p-8">
            <div aria-hidden="true" className="relative mb-6 hidden h-3 md:block">
              <div className="absolute inset-x-0 top-1/2 h-[2.5px] -translate-y-1/2 rounded-full bg-ink/20" />
              <span className="absolute left-[16%] top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-ink bg-coral" />
              <span className="absolute left-[50%] top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-ink bg-electricBlue" />
              <span className="absolute left-[84%] top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-ink bg-skyCard" />
              <span className="mr-signal-pulse absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full bg-ink shadow-[0_0_0_3px_rgba(255,115,92,0.7)]" />
            </div>

            <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
              <div className="space-y-1.5">
                <h3 className="mr-display text-xl text-ink sm:text-2xl">1. Control Plane Join</h3>
                <p className="text-xs font-medium leading-relaxed text-ink/80 sm:text-sm">
                  Attendees join via QR/code with no mic access requested.
                </p>
              </div>
              <div className="space-y-1.5">
                <h3 className="mr-display text-xl text-ink sm:text-2xl">2. Single-Speaker Floor</h3>
                <p className="text-xs font-medium leading-relaxed text-ink/80 sm:text-sm">
                  Host approves one queued speaker at a time; Spacebar always mutes.
                </p>
              </div>
              <div className="space-y-1.5">
                <h3 className="mr-display text-xl text-ink sm:text-2xl">3. Arm-then-Talk PTT</h3>
                <p className="text-xs font-medium leading-relaxed text-ink/80 sm:text-sm">
                  Approved speaker taps Enable Mic, connects muted, and holds to talk.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 6. Capabilities Bento Grid */}
        <section
          id="features"
          className="mx-auto w-full max-w-5xl scroll-mt-24 px-4 pb-12 sm:px-6 sm:pb-14"
        >
          <div className="mb-5">
            <span className="mr-pill mr-pill-sky font-mono text-[11px] uppercase tracking-widest">
              Built for Live Rooms
            </span>
            <h2 className="mr-display mt-3 text-4xl text-ink sm:text-5xl">Capabilities</h2>
          </div>

          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
            <article className="mr-card mr-card-interactive p-6">
              <div className="mb-3 flex items-center justify-between">
                <span className="rounded-lg border-2 border-ink bg-coral px-2.5 py-1 font-mono text-xs font-bold text-ink">
                  ZERO-INSTALL
                </span>
                <span className="mr-dot" aria-hidden="true" />
              </div>
              <h3 className="mr-display mb-1.5 text-2xl text-ink">Zero-Install Browser Audio</h3>
              <p className="text-sm font-medium leading-relaxed text-ink/80">
                Works directly in mobile and desktop browsers. Attendees never download an app or
                create an account.
              </p>
            </article>

            <article className="mr-card-peach mr-card-interactive p-6">
              <div className="mb-3 flex items-center justify-between">
                <span className="rounded-lg border-2 border-ink bg-white px-2.5 py-1 font-mono text-xs font-bold text-ink">
                  SPACEBAR MUTE
                </span>
                <span className="mr-dot" aria-hidden="true" />
              </div>
              <h3 className="mr-display mb-1.5 text-2xl text-ink">Instant Spacebar Mute</h3>
              <p className="text-sm font-medium leading-relaxed text-ink/80">
                Hosts keep fail-closed control of the floor. Press Spacebar at any moment to revoke
                the active speaker mic.
              </p>
            </article>

            <article className="mr-card-sky mr-card-interactive p-6">
              <div className="mb-3 flex items-center justify-between">
                <span className="rounded-lg border-2 border-ink bg-white px-2.5 py-1 font-mono text-xs font-bold text-ink">
                  6-CHAR + QR
                </span>
                <span className="mr-dot" aria-hidden="true" />
              </div>
              <h3 className="mr-display mb-1.5 text-2xl text-ink">
                6-Char Room Codes &amp; QR Join
              </h3>
              <p className="text-sm font-medium leading-relaxed text-ink/85">
                Projector View displays a high-contrast QR code, 6-character short code, live ON AIR
                status, and spotlighted text questions.
              </p>
            </article>

            <article className="mr-card mr-card-interactive p-6">
              <div className="mb-3 flex items-center justify-between">
                <span className="rounded-lg border-2 border-ink bg-electricBlue px-2.5 py-1 font-mono text-xs font-bold text-ink">
                  15s CHECK
                </span>
                <span className="mr-dot" aria-hidden="true" />
              </div>
              <h3 className="mr-display mb-1.5 text-2xl text-ink">15-Second Solo Self-Test</h3>
              <p className="text-sm font-medium leading-relaxed text-ink/80">
                Verify your venue PA, laptop host console, and phone mic before doors open with a
                guided solo check.
              </p>
            </article>
          </div>
        </section>

        {/* 7. Use Cases */}
        <section
          id="use-cases"
          className="mx-auto w-full max-w-5xl scroll-mt-24 px-4 pb-12 sm:px-6 sm:pb-14"
        >
          <div className="mb-5">
            <span className="mr-pill mr-pill-peach font-mono text-[11px] uppercase tracking-widest">
              Where It Shines
            </span>
            <h2 className="mr-display mt-3 text-4xl text-ink sm:text-5xl">Use Cases</h2>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
            <article className="mr-card mr-card-interactive p-6">
              <span className="font-mono text-xs font-bold uppercase text-ink/65">
                01 / Academic
              </span>
              <h3 className="mr-display mt-1 mb-2 text-2xl text-ink">Lectures &amp; Seminars</h3>
              <p className="text-sm font-medium leading-relaxed text-ink/80">
                Replace handheld mic runners in large lecture halls with an orderly, host-approved
                student queue.
              </p>
            </article>

            <article className="mr-card mr-card-interactive p-6">
              <span className="font-mono text-xs font-bold uppercase text-ink/65">
                02 / Organization
              </span>
              <h3 className="mr-display mt-1 mb-2 text-2xl text-ink">Town Halls &amp; Q&amp;A</h3>
              <p className="text-sm font-medium leading-relaxed text-ink/80">
                Keep company and community town halls moving smoothly with timed speaker slots and
                instant mute.
              </p>
            </article>

            <article className="mr-card mr-card-interactive p-6">
              <span className="font-mono text-xs font-bold uppercase text-ink/65">
                03 / Events
              </span>
              <h3 className="mr-display mt-1 mb-2 text-2xl text-ink">
                Conferences &amp; Workshops
              </h3>
              <p className="text-sm font-medium leading-relaxed text-ink/80">
                Let attendees ask questions from their seats using their own phone—no extra hardware
                required.
              </p>
            </article>
          </div>
        </section>

        {/* 8. Final CTA Banner */}
        <section className="mx-auto w-full max-w-5xl px-4 pb-14 sm:px-6 sm:pb-16">
          <div className="mr-card-coral flex flex-col items-start justify-between gap-6 p-7 sm:p-10 md:flex-row md:items-center">
            <div>
              <h2 className="mr-display mb-2 text-4xl leading-none text-ink sm:text-5xl">
                Ready to Run Your Next Live Q&amp;A?
              </h2>
              <p className="text-sm font-semibold text-ink/90 sm:text-base">
                Spin up a moderated room in seconds—no attendee logins, no app downloads.
              </p>
            </div>
            <a
              href="#host-room-card"
              onClick={handleSectionAnchorClick("host-room-card")}
              className="mr-btn mr-btn-electric min-h-12 whitespace-nowrap px-7 py-3.5 text-sm no-underline sm:text-base"
            >
              Host a Room Now
            </a>
          </div>
        </section>
      </main>

      {/* Neo-Brutalist Footer */}
      <footer className="w-full border-t-[2.5px] border-ink bg-white px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-8">
        <div className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-3 sm:flex-row">
          <div className="flex items-center gap-2.5">
            <span className="mr-logo-badge !h-7 !w-7" aria-hidden="true">
              <svg
                className="h-3.5 w-3.5 text-ink"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" x2="12" y1="19" y2="22" />
              </svg>
            </span>
            <span className="mr-display text-xl text-ink">MicRelay</span>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-4 text-center sm:justify-end sm:text-right">
            <p className="font-mono text-xs font-medium text-ink/75">
              Host-moderated · Push-to-Talk · Zero-install browser audience microphone
            </p>
            <Link
              to="/privacy"
              className="font-mono text-xs font-extrabold uppercase tracking-wider text-ink underline decoration-2 underline-offset-4"
            >
              Privacy
            </Link>
          </div>
        </div>
      </footer>

      {/* 15-Second Solo Self-Test & Clearly Badged DEMO Walkthrough Modal */}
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/75 p-3 sm:p-4"
        >
          <div className="mr-card flex max-h-[90dvh] w-full max-w-2xl flex-col gap-4 overflow-y-auto !bg-cream p-5 sm:gap-5 sm:p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="mr-display text-3xl text-ink">15-Second Solo Self-Test</h2>
                <p className="mt-1 text-xs font-medium text-ink/75 sm:text-sm">
                  Verify your laptop speakers/mixer and your own phone end-to-end, or preview the
                  queue flow in the simulated DEMO sandbox.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Self-Test"
                onClick={() => setSelfTestOpen(false)}
                className="mr-btn mr-btn-cream mr-btn-sm min-h-9 shrink-0 px-3.5 py-1.5 text-xs"
              >
                Close
              </button>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl border-2 border-ink bg-coral px-4 py-2.5 text-xs font-bold text-ink"
              >
                {error}
              </div>
            )}

            {/* Part 1: Real Live Solo Checklist */}
            <section className="flex flex-col gap-3 rounded-2xl border-2 border-ink bg-white p-4 shadow-[3px_3px_0_#1a1a1a]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="mr-display text-xl text-ink">Live Laptop + Phone Checklist</h3>
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => void createAndOpenRoom("Solo Self-Test", 60)}
                  className="mr-btn mr-btn-electric mr-btn-sm min-h-9 px-4 py-1.5 text-xs"
                >
                  {creating ? "Launching…" : "Launch Live Self-Test Room"}
                </button>
              </div>

              <ol className="flex flex-col gap-2 text-xs font-semibold text-ink">
                {SOLO_CHECKLIST_STEPS.map((step, idx) => (
                  <li key={step}>
                    <label className="flex cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checkedSteps[idx] ?? false}
                        onChange={() => toggleChecklistStep(idx)}
                        className="mt-0.5 accent-ink"
                      />
                      <span className={checkedSteps[idx] ? "text-ink/50 line-through" : ""}>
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
              className="flex flex-col gap-3 rounded-2xl border-2 border-ink bg-peach p-4 shadow-[3px_3px_0_#1a1a1a]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mr-pill mr-pill-coral font-mono text-[11px]">DEMO</span>
                  <h3 className="mr-display text-xl text-ink">
                    Simulated Queue Walkthrough (No Real Audio)
                  </h3>
                </div>
                {demoStage !== "IDLE" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("IDLE")}
                    className="text-xs font-extrabold text-ink underline decoration-2 underline-offset-2"
                  >
                    Reset Demo
                  </button>
                )}
              </div>

              {/* Compact 5-step progress strip */}
              <div className="grid grid-cols-5 gap-1.5" aria-hidden="true">
                {DEMO_STAGE_ORDER.map((stage, idx) => (
                  <div
                    key={stage}
                    className={`h-2 rounded-full border border-ink ${
                      idx <= demoStageIndex
                        ? stage === "SPEAKING"
                          ? "bg-coral"
                          : "bg-electricBlue"
                        : "bg-cream"
                    }`}
                  />
                ))}
              </div>

              <p className="text-xs font-medium text-ink/80">
                Local preview only — demonstrates how host approval and browser mic consent stay
                separate before any audio transmits.
              </p>

              <div
                data-testid="demo-stage-status"
                className="rounded-xl border-2 border-ink bg-cream px-3.5 py-3 text-xs font-semibold text-ink"
              >
                {demoStage === "IDLE" && (
                  <span>
                    <strong className="font-mono">Step 1 (Attendee):</strong> Connected on control
                    plane only — mic is off.
                  </span>
                )}
                {demoStage === "QUEUED" && (
                  <span>
                    <strong className="font-mono">Step 2 (Queued #1):</strong> Hand raised in Host
                    Voice Queue. Still zero WebRTC connection.
                  </span>
                )}
                {demoStage === "APPROVED" && (
                  <span>
                    <strong className="font-mono">Step 3 (Host Approved):</strong> Short-TTL
                    publish token sent privately. Attendee must tap Enable Mic to grant browser mic
                    consent.
                  </span>
                )}
                {demoStage === "ARMED" && (
                  <span>
                    <strong className="font-mono">Step 4 (Mic Armed — Muted):</strong> Track
                    published muted. Hold to Talk unmutes instantly.
                  </span>
                )}
                {demoStage === "SPEAKING" && (
                  <span>
                    <strong className="font-mono">Step 5 (DEMO ON AIR):</strong> Transmitting
                    while button held. Host Spacebar mutes and revokes immediately.
                  </span>
                )}
              </div>

              <div className="flex flex-wrap gap-2">
                {demoStage === "IDLE" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("QUEUED")}
                    className="mr-btn mr-btn-coral mr-btn-sm min-h-9 px-4 py-1.5 text-xs"
                  >
                    Demo: Raise Hand
                  </button>
                )}
                {demoStage === "QUEUED" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("APPROVED")}
                    className="mr-btn mr-btn-ink mr-btn-sm min-h-9 px-4 py-1.5 text-xs"
                  >
                    Demo: Host Approve
                  </button>
                )}
                {demoStage === "APPROVED" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("ARMED")}
                    className="mr-btn mr-btn-electric mr-btn-sm min-h-9 px-4 py-1.5 text-xs"
                  >
                    Demo: Enable Mic
                  </button>
                )}
                {demoStage === "ARMED" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("SPEAKING")}
                    className="mr-btn mr-btn-coral mr-btn-sm min-h-9 px-4 py-1.5 text-xs"
                  >
                    Demo: Hold to Talk
                  </button>
                )}
                {demoStage === "SPEAKING" && (
                  <button
                    type="button"
                    onClick={() => setDemoStage("IDLE")}
                    className="mr-btn mr-btn-ink mr-btn-sm min-h-9 px-4 py-1.5 text-xs"
                  >
                    Demo: Mute Mic (Spacebar)
                  </button>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
