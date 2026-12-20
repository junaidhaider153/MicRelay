/**
 * Best-effort Screen Wake Lock controller (Ticket T2.5, TDD §2.4).
 * - Handles unsupported browsers / low-power mode rejections without throwing.
 * - Listens to the sentinel's `release` event so status updates accurately when the OS drops the lock.
 * - Automatically re-acquires on `document.visibilitychange` (`visible`) while active.
 * - Guards against `dispose()`/`release()` occurring while `navigator.wakeLock.request()` is in flight
 *   by immediately releasing the resolved sentinel.
 */

export type WakeLockStatus = "active" | "inactive" | "unsupported";

export interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
  removeEventListener?: (type: "release", listener: () => void) => void;
}

export interface WakeLockApiLike {
  request: (type: "screen") => Promise<WakeLockSentinelLike>;
}

export interface ScreenWakeLockController {
  acquire: () => Promise<WakeLockStatus>;
  release: () => Promise<void>;
  dispose: () => Promise<void>;
  getStatus: () => WakeLockStatus;
}

export interface CreateWakeLockOptions {
  onStatusChange?: (status: WakeLockStatus) => void;
  wakeLockApi?: WakeLockApiLike | null;
}

function resolveDefaultWakeLockApi(): WakeLockApiLike | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as unknown as { wakeLock?: WakeLockApiLike };
  if (!nav.wakeLock || typeof nav.wakeLock.request !== "function") {
    return null;
  }
  return nav.wakeLock;
}

export function createScreenWakeLockController(
  options: CreateWakeLockOptions = {}
): ScreenWakeLockController {
  const api = options.wakeLockApi !== undefined ? options.wakeLockApi : resolveDefaultWakeLockApi();
  let status: WakeLockStatus = api ? "inactive" : "unsupported";
  let sentinel: WakeLockSentinelLike | null = null;
  let desiredActive = false;
  let disposed = false;
  let generation = 0;

  const setStatus = (next: WakeLockStatus) => {
    if (status === next) return;
    status = next;
    options.onStatusChange?.(next);
  };

  const handleSentinelReleased = () => {
    sentinel = null;
    if (!disposed) {
      setStatus(api ? "inactive" : "unsupported");
    }
  };

  const detachAndReleaseSentinel = async (target: WakeLockSentinelLike | null) => {
    if (!target) return;
    try {
      target.removeEventListener?.("release", handleSentinelReleased);
    } catch {
      // Ignore listener removal errors.
    }
    try {
      await target.release();
    } catch {
      // Best-effort release.
    }
  };

  const acquire = async (): Promise<WakeLockStatus> => {
    if (disposed) return status;
    if (!api) {
      setStatus("unsupported");
      return "unsupported";
    }

    desiredActive = true;
    if (sentinel && !sentinel.released) {
      setStatus("active");
      return "active";
    }

    const myGen = ++generation;
    try {
      const nextSentinel = await api.request("screen");

      // Race guard: if dispose() or release() ran while request() was in flight, release immediately!
      if (disposed || !desiredActive || myGen !== generation) {
        await detachAndReleaseSentinel(nextSentinel);
        return status;
      }

      const prev = sentinel;
      sentinel = nextSentinel;
      try {
        nextSentinel.addEventListener?.("release", handleSentinelReleased);
      } catch {
        // Ignore if mock/browser lacks EventTarget support on sentinel.
      }
      if (prev && prev !== nextSentinel) {
        await detachAndReleaseSentinel(prev);
      }
      setStatus("active");
      return "active";
    } catch {
      if (!disposed && myGen === generation) {
        setStatus("inactive");
      }
      return status;
    }
  };

  const release = async (): Promise<void> => {
    desiredActive = false;
    generation += 1;
    const current = sentinel;
    sentinel = null;
    await detachAndReleaseSentinel(current);
    if (!disposed) {
      setStatus(api ? "inactive" : "unsupported");
    }
  };

  const onVisibilityChange = () => {
    if (disposed || !desiredActive) return;
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      void acquire();
    }
  };

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const dispose = async (): Promise<void> => {
    disposed = true;
    desiredActive = false;
    generation += 1;
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    const current = sentinel;
    sentinel = null;
    await detachAndReleaseSentinel(current);
  };

  return {
    acquire,
    release,
    dispose,
    getStatus: () => status,
  };
}
