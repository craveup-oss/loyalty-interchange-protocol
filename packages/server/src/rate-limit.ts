export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetsAt: number;
}

export interface RateLimiter {
  (key: string): RateLimitResult;
  /** How many addresses are remembered right now. */
  size(): number;
}

/**
 * A fixed window per address. Ended windows are swept at most once per window
 * length, so the memory held follows the addresses seen lately, not every
 * address ever seen. A window still running is never removed, so nobody gets a
 * fresh budget early.
 */
export function createRateLimiter(
  options: { maxRequests?: number; windowMs?: number } | undefined,
  clock: () => number = Date.now
): RateLimiter {
  const maxRequests = options?.maxRequests ?? 120;
  const windowMs = options?.windowMs ?? 60_000;
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    throw new RangeError("rateLimit.maxRequests must be a positive integer");
  }
  if (!Number.isInteger(windowMs) || windowMs < 1000) {
    throw new RangeError("rateLimit.windowMs must be an integer of at least 1000");
  }
  const windows = new Map<string, { count: number; resetsAt: number }>();
  let sweepAt = clock() + windowMs;

  const limit = (key: string): RateLimitResult => {
    const now = clock();
    if (now >= sweepAt) {
      for (const [seen, { resetsAt }] of windows) if (resetsAt <= now) windows.delete(seen);
      sweepAt = now + windowMs;
    }
    let window = windows.get(key);
    if (!window || window.resetsAt <= now) {
      window = { count: 0, resetsAt: now + windowMs };
      windows.set(key, window);
    }
    window.count += 1;
    return {
      allowed: window.count <= maxRequests,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - window.count),
      resetsAt: window.resetsAt
    };
  };
  return Object.assign(limit, { size: () => windows.size });
}
