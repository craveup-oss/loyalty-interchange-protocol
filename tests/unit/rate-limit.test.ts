import { describe, expect, it } from "vitest";
import { createRateLimiter } from "../../packages/server/src/rate-limit.js";

describe("the request limit per address", () => {
  const clock = (start = 1_000_000) => {
    let now = start;
    return { now: () => now, pass: (ms: number) => { now += ms; } };
  };

  it("allows the budget in each window and starts again when the window ends", () => {
    const time = clock();
    const limit = createRateLimiter({ maxRequests: 2, windowMs: 1000 }, time.now);

    expect([limit("a").allowed, limit("a").allowed, limit("a").allowed]).toEqual([true, true, false]);
    expect(limit("b")).toMatchObject({ allowed: true, limit: 2, remaining: 1 });
    time.pass(1000);
    expect(limit("a")).toMatchObject({ allowed: true, remaining: 1, resetsAt: time.now() + 1000 });
  });

  it("forgets addresses whose window has ended, however many there were", () => {
    const time = clock();
    const limit = createRateLimiter({ maxRequests: 2, windowMs: 1000 }, time.now);
    for (let address = 0; address < 5000; address += 1) limit(`address-${address}`);
    expect(limit.size()).toBe(5000);

    time.pass(1000);
    limit("someone-new");

    expect(limit.size()).toBe(1);
  });

  it("never gives an address a fresh budget inside its own window", () => {
    const time = clock();
    const limit = createRateLimiter({ maxRequests: 2, windowMs: 1000 }, time.now);
    limit("early");
    time.pass(600);
    limit("busy");
    limit("busy");
    time.pass(400);

    limit("early");

    expect(limit("busy").allowed).toBe(false);
    expect(limit.size()).toBe(2);
    time.pass(600);
    expect(limit("busy").allowed).toBe(true);
  });

  it("refuses limits that make no sense", () => {
    expect(() => createRateLimiter({ maxRequests: 0, windowMs: 1000 })).toThrowError("rateLimit.maxRequests must be a positive integer");
    expect(() => createRateLimiter({ maxRequests: 1, windowMs: 999 })).toThrowError("rateLimit.windowMs must be an integer of at least 1000");
    expect(createRateLimiter(undefined)("a")).toMatchObject({ limit: 120, remaining: 119 });
  });
});
