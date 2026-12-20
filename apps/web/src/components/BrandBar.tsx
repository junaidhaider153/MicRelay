import type { ReactNode } from "react";
import { Link } from "react-router";

export interface BrandBarProps {
  /** Optional subtitle or room status pills rendered on the right / middle of the sky-blue bar. */
  children?: ReactNode;
  /** Render MicRelay brand mark as a Home link (default: false to avoid accidental mid-event navigation). */
  linkHome?: boolean;
}

/**
 * Sky-blue neo-brutalist top bar with the spinning MicRelay ring logo (2.5px solid #161A2E).
 */
export function BrandBar({ children, linkHome = false }: BrandBarProps) {
  return (
    <header className="mr-bar">
      {linkHome ? (
        <Link to="/" className="mr-logo shrink-0">
          <i className="mr-logo-ring" aria-hidden="true" />
          <span>MicRelay</span>
        </Link>
      ) : (
        <div className="mr-logo shrink-0">
          <i className="mr-logo-ring" aria-hidden="true" />
          <span>MicRelay</span>
        </div>
      )}
      {children}
    </header>
  );
}
