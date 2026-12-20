import { useCallback, useEffect, useRef } from "react";

export interface HoldToTalkButtonProps {
  disabled?: boolean;
  isTransmitting: boolean;
  onTransmitChange: (transmitting: boolean) => void;
  idleLabel?: string;
  transmittingLabel?: string;
  idleHint?: string;
  transmittingHint?: string;
  compact?: boolean;
  testId?: string;
}

/**
 * Arm-then-talk Push-to-Talk button (ADR-020, TDD §2.5, audio-dsp-and-ux.md #2).
 * - Tracks `activePointerId` so stray second-finger touches are ignored.
 * - Uses non-touch pointer capture only (Android/iOS touch browsers can fire premature
 *   `lostpointercapture` mid-hold); touch holds release cleanly via `pointerup`,
 *   `pointercancel`, `touchend`, `touchcancel`, `window.blur`, `visibilitychange`,
 *   `disabled`, and unmount.
 * - Suppresses mobile long-press context menu (`preventDefault` + `stopPropagation`)
 *   without interrupting an active hold.
 * - Attaches a non-passive `touchstart` listener calling `preventDefault()` when enabled
 *   so iOS Safari / Mobile Chrome never hijack a long hold for selection, callout, or scroll.
 */
export function HoldToTalkButton({
  disabled = false,
  isTransmitting,
  onTransmitChange,
  idleLabel = "HOLD TO TALK",
  transmittingLabel = "TRANSMITTING — RELEASE TO MUTE",
  idleHint = "Mic ready (muted) — press and hold while speaking",
  transmittingHint = "Live mic open — speak clearly ~3 inches from phone",
  compact = false,
  testId,
}: HoldToTalkButtonProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const activeTouchIdRef = useRef<number | null>(null);
  const isPressedRef = useRef(false);
  const prevTransmittingRef = useRef(isTransmitting);
  const onTransmitChangeRef = useRef(onTransmitChange);
  onTransmitChangeRef.current = onTransmitChange;

  const stopTransmit = useCallback((pointerId?: number) => {
    if (
      pointerId !== undefined &&
      activePointerIdRef.current !== null &&
      activePointerIdRef.current !== pointerId
    ) {
      return;
    }

    activePointerIdRef.current = null;
    activeTouchIdRef.current = null;
    if (isPressedRef.current) {
      isPressedRef.current = false;
      onTransmitChangeRef.current(false);
    }
  }, []);

  useEffect(() => {
    if (disabled) {
      stopTransmit();
    }
  }, [disabled, stopTransmit]);

  // Only reset pointer tracking when the parent EXTERNALLY cancels an active hold
  // (true -> false, e.g. Spacebar or Panic Mute), so normal touch starts are never cleared.
  useEffect(() => {
    if (prevTransmittingRef.current && !isTransmitting) {
      activePointerIdRef.current = null;
      activeTouchIdRef.current = null;
      isPressedRef.current = false;
    }
    prevTransmittingRef.current = isTransmitting;
  }, [isTransmitting]);

  // Non-passive touchstart listener prevents iOS Safari / Mobile Chrome from hijacking a
  // long hold for text selection, callout, or scroll, AND acts as a touch fallback if a
  // mobile WebView suppresses pointerdown after touchstart.preventDefault().
  useEffect(() => {
    const el = buttonRef.current;
    if (!el || disabled) return;

    const handleTouchStart = (e: TouchEvent) => {
      e.preventDefault();
      if (isPressedRef.current) return;
      const firstTouch =
        e.changedTouches && typeof e.changedTouches.item === "function"
          ? e.changedTouches.item(0)
          : e.changedTouches?.[0] ?? null;
      activeTouchIdRef.current = firstTouch ? firstTouch.identifier : null;
      isPressedRef.current = true;
      onTransmitChangeRef.current(true);
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (activeTouchIdRef.current !== null && e.changedTouches) {
        const matched = Array.from(e.changedTouches).some(
          (t) => t.identifier === activeTouchIdRef.current
        );
        if (!matched) return;
      }
      stopTransmit();
    };

    el.addEventListener("touchstart", handleTouchStart, { passive: false });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("touchcancel", handleTouchEnd);
    };
  }, [disabled, stopTransmit]);

  useEffect(() => {
    const handleBlur = () => stopTransmit();
    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopTransmit();
      }
    };

    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      stopTransmit();
    };
  }, [stopTransmit]);

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Ignore stray second-finger touches while a pointer or touch already holds PTT.
    if (activePointerIdRef.current !== null) return;
    if (isPressedRef.current) {
      // Touchstart fallback already started transmitting; bind pointerId for pointerup release.
      activePointerIdRef.current = e.pointerId;
      return;
    }

    activePointerIdRef.current = e.pointerId;
    isPressedRef.current = true;

    // Capture mouse/pen pointers so dragging outside the button still receives pointerup.
    // Avoid setPointerCapture for touch: mobile browsers can emit premature lostpointercapture.
    if (e.pointerType !== "touch") {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore environments/browsers that reject synthetic or unsupported pointer capture.
      }
    }

    onTransmitChangeRef.current(true);
  };

  const handleLostPointerCapture = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "touch") return;
    stopTransmit(e.pointerId);
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    // Mobile browsers fire contextmenu during a normal long press: suppress the menu
    // without cutting an active hold.
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={testId}
      disabled={disabled}
      aria-pressed={isTransmitting}
      onPointerDown={handlePointerDown}
      onPointerUp={(e) => stopTransmit(e.pointerId)}
      onPointerCancel={(e) => stopTransmit(e.pointerId)}
      onLostPointerCapture={handleLostPointerCapture}
      onTouchCancel={() => stopTransmit()}
      onContextMenu={handleContextMenu}
      style={{
        touchAction: "none",
        userSelect: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
      }}
      className={`flex ${compact ? "min-h-14 px-4 py-3" : "min-h-28 px-5 py-5 sm:min-h-36 sm:px-6 sm:py-8"} w-full touch-none select-none flex-col items-center justify-center gap-1.5 rounded-2xl border-2 text-center font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        isTransmitting
          ? "border-emerald-300 bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/30"
          : "border-slate-600 bg-slate-800 text-white hover:border-slate-500"
      }`}
    >
      <span
        className={`pointer-events-none select-none ${compact ? "text-sm" : "text-lg sm:text-xl"} tracking-wide`}
      >
        {isTransmitting ? transmittingLabel : idleLabel}
      </span>
      <span
        className={`pointer-events-none select-none text-xs ${
          isTransmitting ? "text-slate-900" : "text-slate-300"
        }`}
      >
        {isTransmitting ? transmittingHint : idleHint}
      </span>
    </button>
  );
}
