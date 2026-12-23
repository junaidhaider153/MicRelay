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
    <span
      className="mr-logo-badge !h-[34px] !w-[34px] !rounded-[10px] !bg-cream overflow-hidden"
      aria-hidden="true"
    >
      <img
        src="/icon.png"
        alt=""
        width={34}
        height={34}
        className="block h-full w-full object-cover"
      />
    </span>
  );
}

/**
 * Sticky Neo-Brutalist top header bar (#9CBDF5 headerBlue, 2.5px #1a1a1a bottom border)
 * featuring the original MicRelay app icon inside a crisp bordered frame + Anton wordmark.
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
