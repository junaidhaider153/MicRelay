import { Component, type ErrorInfo, type ReactNode } from "react";
import { BrandBar } from "./BrandBar.js";

export interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * Top-level Neo-Brutalist Error Boundary with Reload and Back to Home recovery actions.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep UI fail-safe without leaking tokens or internal stack traces into the DOM.
  }

  private readonly handleReload = () => {
    window.location.reload();
  };

  override render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-dvh w-full flex-col overflow-x-clip bg-cream text-ink">
          <BrandBar />
          <main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-4 px-4 py-10 pb-[max(2rem,env(safe-area-inset-bottom))]">
            <section
              role="alert"
              className="mr-card-peach flex flex-col gap-4 p-6 sm:p-8"
            >
              <span className="mr-pill mr-pill-coral w-fit font-mono text-xs uppercase">
                Unexpected Error
              </span>
              <h1 className="mr-display text-3xl text-ink sm:text-4xl">
                Something Went Wrong
              </h1>
              <p className="text-sm font-medium leading-relaxed text-ink/85">
                The page hit an unexpected display error. Reload to reconnect to your session, or
                return to the MicRelay home page.
              </p>
              <div className="flex flex-wrap gap-3 pt-1">
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="mr-btn mr-btn-electric min-h-11 px-5 py-2.5 text-sm"
                >
                  Reload
                </button>
                <a
                  href="/"
                  className="mr-btn mr-btn-cream min-h-11 px-5 py-2.5 text-sm no-underline"
                >
                  Back to Home
                </a>
              </div>
            </section>
          </main>
        </div>
      );
    }

    return this.props.children;
  }
}
