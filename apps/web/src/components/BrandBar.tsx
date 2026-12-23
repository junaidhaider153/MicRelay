import type { MouseEvent, ReactNode } from "react";
import { Link, useInRouterContext } from "react-router";

export interface BrandBarProps {
  /** Optional navigation links, room title, or status pills rendered alongside the brand mark. */
  children?: ReactNode;
  /** Render MicRelay brand mark as a Home link (default: true). */
  linkHome?: boolean;
  /** Optional click interceptor on the Home logo link (e.g. active Host Console leave guard). */
  onLogoClick?: (e: MouseEvent<HTMLAnchorElement>) => void;
  /** Use full-width inner container (e.g. 16:9 ProjectorView) instead of max-w-6xl. */
  fullWidth?: boolean;
}

function MicEmblem() {
  return (
    <span className="mr-logo-badge" aria-hidden="true">
      <svg
        className="h-4 w-4 text-ink"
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
  );
}

/**
 * Sticky Neo-Brutalist top header bar (#9CBDF5 headerBlue, 2.5px #1a1a1a bottom border)
 * with coral circular mic emblem and Anton display wordmark.
 */
export function BrandBar({
  children,
  linkHome = true,
  onLogoClick,
  fullWidth = false,
}: BrandBarProps) {
  const inRouter = useInRouterContext();

  return (
    <header className="mr-bar">
      <div className={fullWidth ? "mr-bar-inner !max-w-none" : "mr-bar-inner"}>
        {linkHome ? (
          inRouter ? (
            <Link to="/" onClick={onLogoClick} className="mr-logo shrink-0">
              <MicEmblem />
              <span>MicRelay</span>
            </Link>
          ) : (
            <a href="/" onClick={onLogoClick} className="mr-logo shrink-0">
              <MicEmblem />
              <span>MicRelay</span>
            </a>
          )
        ) : (
          <div className="mr-logo shrink-0">
            <MicEmblem />
            <span>MicRelay</span>
          </div>
        )}
        {children}
      </div>
    </header>
  );
}
