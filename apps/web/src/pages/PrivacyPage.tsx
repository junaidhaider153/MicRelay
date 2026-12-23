import { Link } from "react-router";
import { BrandBar } from "../components/BrandBar.js";

/**
 * Concise Neo-Brutalist Privacy & Audio Safety page (`/privacy`) reflecting
 * MicRelay's verified architectural contracts (ADR-003, ADR-008, ADR-019, MR-09).
 */
export function PrivacyPage() {
  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar>
        <Link to="/" className="mr-btn mr-btn-cream mr-btn-sm min-h-9 px-3.5 py-1.5 text-xs no-underline">
          Back to Home
        </Link>
      </BrandBar>

      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 py-10 pb-[max(2.5rem,env(safe-area-inset-bottom))] sm:px-6">
        <header className="flex flex-col gap-3">
          <span className="mr-pill mr-pill-sky w-fit font-mono text-xs uppercase">
            Privacy &amp; Audio Safety
          </span>
          <h1 className="mr-display text-4xl text-ink sm:text-5xl">
            How MicRelay Protects Your Room
          </h1>
          <p className="text-sm font-medium leading-relaxed text-ink/80 sm:text-base">
            MicRelay is built for live lectures, seminars, and town halls with minimal data
            collection and explicit microphone boundaries.
          </p>
        </header>

        <section className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <article className="mr-card p-6">
            <span className="mr-pill mr-pill-coral mb-3 font-mono text-[11px]">TWO PERMISSIONS</span>
            <h2 className="mr-display mb-1.5 text-2xl text-ink">Mics Off Until Approved</h2>
            <p className="text-sm font-medium leading-relaxed text-ink/80">
              Joining a room connects on the signaling control plane only and never requests
              microphone access. An attendee can only transmit after the host approves their turn,
              the attendee explicitly grants browser microphone permission, and they hold
              Push-to-Talk.
            </p>
          </article>

          <article className="mr-card-peach p-6">
            <span className="mr-pill mr-pill-white mb-3 font-mono text-[11px]">NO RECORDING</span>
            <h2 className="mr-display mb-1.5 text-2xl text-ink">Zero Audio Storage</h2>
            <p className="text-sm font-medium leading-relaxed text-ink/80">
              MicRelay relays live WebRTC audio through the media SFU (encrypted in transit with
              DTLS-SRTP) and does not record, store, or forward raw microphone audio to third-party
              AI or transcription services. Opted-in remote listeners can also receive live host
              audio when remote listening is enabled for the room.
            </p>
          </article>

          <article className="mr-card-sky p-6">
            <span className="mr-pill mr-pill-white mb-3 font-mono text-[11px]">NO ACCOUNTS</span>
            <h2 className="mr-display mb-1.5 text-2xl text-ink">No Attendee Logins</h2>
            <p className="text-sm font-medium leading-relaxed text-ink/85">
              Attendees join with a temporary display name and optional seat/row label—no email
              addresses, passwords, or app downloads. Short-lived speaker media tokens are scoped
              to a single approved turn and revoked fail-closed when the turn ends.
            </p>
          </article>

          <article className="mr-card p-6">
            <span className="mr-pill mr-pill-electric mb-3 font-mono text-[11px]">AUTO-PURGE</span>
            <h2 className="mr-display mb-1.5 text-2xl text-ink">Automatic Room Data Purge</h2>
            <p className="text-sm font-medium leading-relaxed text-ink/80">
              Room metadata, attendee display names, text questions, and moderation audit records
              are automatically purged from the database at server boot and hourly once a room is
              idle for 120 minutes with no connected participants or reaches its 12-hour maximum
              lifetime.
            </p>
          </article>
        </section>

        <div className="pt-2">
          <Link to="/" className="mr-btn mr-btn-electric min-h-11 px-5 py-2.5 text-sm no-underline">
            Back to Home
          </Link>
        </div>
      </main>
    </div>
  );
}
