import { LIMITS } from "@micrelay/contracts";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { BrandBar } from "../components/BrandBar.js";
import { normalizeJoinCode } from "./LandingPage.js";

/**
 * Styled Neo-Brutalist 404 Not Found catch-all route (`*`) with Back to Home
 * and inline 6-char Join with Code recovery.
 */
export function NotFoundPage() {
  const navigate = useNavigate();
  const [joinCode, setJoinCode] = useState("");
  const normalizedCode = normalizeJoinCode(joinCode);
  const isJoinCodeValid = normalizedCode.length === LIMITS.publicCodeLength;

  const handleJoinCode = (e: React.FormEvent) => {
    e.preventDefault();
    if (isJoinCodeValid) {
      void navigate(`/join/${normalizedCode}`);
    }
  };

  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar>
        <Link to="/" className="mr-btn mr-btn-cream mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs no-underline">
          Back to Home
        </Link>
      </BrandBar>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 px-4 py-10 pb-[max(2.5rem,env(safe-area-inset-bottom))] sm:px-6">
        <section className="mr-card flex flex-col items-start gap-4 p-6 sm:p-8">
          <span className="mr-pill mr-pill-coral font-mono text-xs uppercase">Page Not Found</span>
          <div className="mr-queue-num !text-7xl sm:!text-8xl" aria-hidden="true">
            404
          </div>
          <h1 className="mr-display text-3xl text-ink sm:text-4xl">
            We Couldn’t Find That Page
          </h1>
          <p className="text-sm font-medium leading-relaxed text-ink/80">
            The link may have expired or the address might have a typo. Return to the home page to
            host a room, or enter a {LIMITS.publicCodeLength}-character room code below.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Link to="/" className="mr-btn mr-btn-electric min-h-11 px-5 py-2.5 text-sm no-underline">
              Back to Home
            </Link>
          </div>
        </section>

        <form onSubmit={handleJoinCode} className="mr-card-peach flex flex-col gap-4 p-6">
          <div>
            <h2 className="mr-display text-2xl text-ink">Join with Code</h2>
            <p className="mt-1 text-xs font-medium text-ink/80">
              Enter the {LIMITS.publicCodeLength}-character room code shown on the auditorium
              projector.
            </p>
          </div>
          <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
            <label htmlFor="notfound-join-code" className="sr-only">
              {LIMITS.publicCodeLength}-Char Room Code
            </label>
            <input
              id="notfound-join-code"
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
        </form>
      </main>
    </div>
  );
}
