import { describe, expect, it } from "vitest";
import { TokenBucket } from "./tokenBucket.js";

describe("TokenBucket", () => {
  it("allows bursts up to capacity, rejects excess, and refills smoothly over time", () => {
    let now = 1_000;
    const bucket = new TokenBucket({
      capacity: 3,
      refillIntervalMs: 3_000, // 1 token per 1000ms
      nowMs: () => now,
    });

    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);

    // Advance 999ms -> still < 1 token
    now += 999;
    expect(bucket.tryConsume()).toBe(false);

    // Advance 1ms (total 1000ms) -> 1 token refilled
    now += 1;
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);

    // Advance 60 seconds -> capped at capacity (3)
    now += 60_000;
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);
  });
});
