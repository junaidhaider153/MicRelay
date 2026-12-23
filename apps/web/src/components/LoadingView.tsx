import { BrandBar } from "./BrandBar.js";

export interface LoadingViewProps {
  title?: string;
  detail?: string;
  fullWidthBar?: boolean;
}

/**
 * Reusable Neo-Brutalist loading view for initial room/route hydration.
 */
export function LoadingView({
  title = "Loading MicRelay…",
  detail = "Connecting to the room control plane.",
  fullWidthBar = false,
}: LoadingViewProps) {
  return (
    <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
      <BrandBar fullWidth={fullWidthBar} />
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-4 px-4 py-8 pb-[max(2rem,env(safe-area-inset-bottom))]">
        <section
          role="status"
          aria-live="polite"
          className="mr-card flex flex-col items-center gap-3 p-6 text-center sm:p-7"
        >
          <span className="mr-pill mr-pill-sky font-mono text-xs uppercase">
            <span className="mr-dot" aria-hidden="true" />
            Syncing
          </span>
          <h1 className="mr-display text-2xl text-ink sm:text-3xl">{title}</h1>
          <p className="font-mono text-xs font-semibold text-ink/75">{detail}</p>
        </section>
      </main>
    </div>
  );
}
