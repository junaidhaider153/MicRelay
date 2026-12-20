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
 * - Suppresses mobile long-press context menu (`preventDefault` + `stopPropagation`)
 *   without interrupting an active hold.
 * - Attaches a non-passive `touchstart` listener calling `preventDefault()` when enabled
 *   so iOS Safari never hijacks a long hold for text selection, callout, or scroll.
 * - Forces mute on pointerup, pointercancel, lostpointercapture, touchcancel,
 *   window blur, document visibilitychange (hidden), disabled, and unmount.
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
  const isPressedRef = useRef(false);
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

  // If the parent externally cancels an active hold (e.g. Spacebar or Panic Mute),
  // clear pointer tracking so the next press is never ignored.
  useEffect(() => {
    if (!isTransmitting) {
      activePointerIdRef.current = null;
      isPressedRef.current = false;
    }
  }, [isTransmitting]);

  // Prevent iOS Safari / Mobile Chrome from hijacking a long press for selection/callout/scroll.
  useEffect(() => {
    const el = buttonRef.current;
    if (!el || disabled) return;

    const handleTouchStart = (e: TouchEvent) => {
      e.preventDefault();
    };

    el.addEventListener("touchstart", handleTouchStart, { passive: false });
    return () => {
      el.removeEventListener("touchstart", handleTouchStart);
    };
  }, [disabled]);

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
    // Ignore stray second-finger touches while a pointer already holds PTT.
    if (activePointerIdRef.current !== null) return;

    activePointerIdRef.current = e.pointerId;
    isPressedRef.current = true;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore environments/browsers that reject synthetic or unsupported pointer capture.
    }

    onTransmitChangeRef.current(true);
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
      onLostPointerCapture={(e) => stopTransmit(e.pointerId)}
      onTouchCancel={() => stopTransmit()}
      onContextMenu={handleContextMenu}
      style={{
        touchAction: "none",
        userSelect: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
      }}
      className={`flex ${compact ? "min-h-14 px-4 py-3" : "min-h-36 px-6 py-8"} w-full touch-none select-none flex-col items-center justify-center gap-1.5 rounded-2xl border-2 text-center font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        isTransmitting
          ? "border-emerald-300 bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/30"
          : "border-slate-600 bg-slate-800 text-white hover:border-slate-500"
      }`}
    >
      <span
        className={`pointer-events-none select-none ${compact ? "text-sm" : "text-xl"} tracking-wide`}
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
