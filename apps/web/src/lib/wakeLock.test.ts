import { describe, expect, it, vi } from "vitest";
import {
  createScreenWakeLockController,
  type WakeLockApiLike,
  type WakeLockSentinelLike,
  type WakeLockStatus,
} from "./wakeLock.js";

function createFakeSentinel() {
  const releaseListeners = new Set<() => void>();
  const release = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const sentinel: WakeLockSentinelLike = {
    released: false,
    release,
    addEventListener: (_type, listener) => {
      releaseListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      releaseListeners.delete(listener);
    },
  };

  return {
    sentinel,
    release,
    triggerOsRelease: () => {
      sentinel.released = true;
      for (const fn of [...releaseListeners]) {
        fn();
      }
    },
  };
}

describe("ScreenWakeLockController (T2.5)", () => {
  it("reports unsupported gracefully when navigator.wakeLock is unavailable", async () => {
    const statuses: WakeLockStatus[] = [];
    const controller = createScreenWakeLockController({
      wakeLockApi: null,
      onStatusChange: (s) => statuses.push(s),
    });

    expect(controller.getStatus()).toBe("unsupported");
    expect(await controller.acquire()).toBe("unsupported");
    await controller.dispose();
  });

  it("acquires wake lock, updates status when OS fires release, re-acquires on visibilitychange, and cleans up on dispose", async () => {
    const first = createFakeSentinel();
    const second = createFakeSentinel();
    const request = vi
      .fn<WakeLockApiLike["request"]>()
      .mockResolvedValueOnce(first.sentinel)
      .mockResolvedValueOnce(second.sentinel);

    const statuses: WakeLockStatus[] = [];
    const controller = createScreenWakeLockController({
      wakeLockApi: { request },
      onStatusChange: (s) => statuses.push(s),
    });

    expect(await controller.acquire()).toBe("active");
    expect(request).toHaveBeenCalledWith("screen");
    expect(controller.getStatus()).toBe("active");

    // OS drops the wake lock -> sentinel release event updates status accurately to inactive
    first.triggerOsRelease();
    expect(controller.getStatus()).toBe("inactive");

    // Tab becomes visible again -> controller automatically re-acquires
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => {
      expect(controller.getStatus()).toBe("active");
    });
    expect(request).toHaveBeenCalledTimes(2);

    // Dispose releases active sentinel cleanly
    await controller.dispose();
    expect(second.release).toHaveBeenCalledTimes(1);
    expect(statuses).toContain("active");
    expect(statuses).toContain("inactive");
  });

  it("immediately releases a resolved sentinel if dispose() was called while request() was in flight", async () => {
    const lateSentinel = createFakeSentinel();
    const deferred: { resolve: ((s: WakeLockSentinelLike) => void) | null } = { resolve: null };
    const request = vi.fn<WakeLockApiLike["request"]>(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const controller = createScreenWakeLockController({
      wakeLockApi: { request },
    });

    const acquirePromise = controller.acquire();
    // Dispose BEFORE request() resolves
    await controller.dispose();

    deferred.resolve?.(lateSentinel.sentinel);
    await acquirePromise;

    expect(lateSentinel.release).toHaveBeenCalledTimes(1);
    expect(controller.getStatus()).toBe("inactive");
  });

  it("recovers cleanly when navigator.wakeLock.request() rejects (e.g. low-power mode)", async () => {
    const request = vi.fn<WakeLockApiLike["request"]>().mockRejectedValue(new Error("Battery low"));
    const controller = createScreenWakeLockController({
      wakeLockApi: { request },
    });

    expect(await controller.acquire()).toBe("inactive");
    await controller.dispose();
  });
});
