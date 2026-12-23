import { BrandBar } from "./BrandBar.js";

export interface LoadingViewProps {
  title?: string;
  detail?: string;
  fullWidthBar?: boolean;
}

/**
 * Reusable Neo-Brutalist loading view prominently showcasing `/logo.png` on cream
 * (`#fefae5`) with an animated signal bar and full `prefers-reduced-motion` support.
 */
export function LoadingView({
  title = "Loading MicRelay…",
  detail = "Connecting to the room control plane.",
  fullWidthBar = false,
}: LoadingViewProps) {
  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar fullWidth={fullWidthBar} />
      <main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-4 px-4 py-8 pb-[max(2rem,env(safe-area-inset-bottom))]">
        <section
          role="status"
          aria-live="polite"
          className="mr-card flex flex-col items-center gap-3.5 !bg-cream px-6 py-7 text-center shadow-[6px_6px_0_#1a1a1a]"
        >
          <img
            src="/logo.png"
            alt="MicRelay"
            width={320}
            height={180}
            className="block h-auto w-full max-w-[320px] rounded-xl"
          />

          <span className="mr-pill mr-pill-sky font-mono text-[11px] uppercase tracking-wider">
            <span className="mr-dot" aria-hidden="true" />
            Syncing
          </span>

          <h1 className="mr-display text-2xl text-ink sm:text-3xl">{title}</h1>
          <p className="font-mono text-xs font-semibold text-ink/75">{detail}</p>

          <div
            aria-hidden="true"
            className="relative mt-1 h-3.5 w-full overflow-hidden rounded-full border-2 border-ink bg-white"
          >
            <div className="mr-loading-bar" />
          </div>
        </section>
      </main>
    </div>
  );
}
