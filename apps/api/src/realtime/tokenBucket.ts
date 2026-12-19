export interface TokenBucketOptions {
  capacity: number;
  refillIntervalMs: number;
  nowMs?: () => number;
}

/**
 * Lightweight in-memory per-socket token bucket (docs/TRD.md §8 — zero external dependency).
 */
export class TokenBucket {
  private readonly capacity: number;
  private readonly refillRatePerMs: number;
  private readonly nowMs: () => number;
  private tokens: number;
  private lastRefillMs: number;

  constructor({ capacity, refillIntervalMs, nowMs }: TokenBucketOptions) {
    if (!Number.isFinite(capacity) || capacity <= 0) {
      throw new Error("TokenBucket capacity must be positive");
    }
    if (!Number.isFinite(refillIntervalMs) || refillIntervalMs <= 0) {
      throw new Error("TokenBucket refillIntervalMs must be positive");
    }

    this.capacity = capacity;
    this.refillRatePerMs = capacity / refillIntervalMs;
    this.nowMs = nowMs ?? (() => Date.now());
    this.tokens = capacity;
    this.lastRefillMs = this.nowMs();
  }

  tryConsume(cost = 1): boolean {
    const now = this.nowMs();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillRatePerMs);
      this.lastRefillMs = now;
    }

    if (this.tokens < cost) {
      return false;
    }

    this.tokens -= cost;
    return true;
  }
}
