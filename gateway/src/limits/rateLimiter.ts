/**
 * Sliding-window-log rate limiter (requests per minute, per key).
 *
 * Race safety: `tryAcquire` is fully synchronous (no `await` between reading the window and appending
 * to it) and Node runs JavaScript on a single thread, so two concurrent requests can never both
 * observe the same "free slot". That is what makes it immune to the classic read-then-write
 * over-admission bug. A sliding log (rather than a clock-aligned fixed window) also guarantees that
 * at most `limit` requests are admitted in ANY 60 s span, so a burst that straddles a minute boundary
 * cannot admit twice the limit.
 *
 * Scope: in-memory, single gateway instance. A multi-instance deployment would move this to Redis
 * (documented as a known limitation / stretch goal).
 */

export type AcquireResult = { ok: true; remaining: number } | { ok: false; retryAfterMs: number };

export class SlidingWindowLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(private readonly windowMs = 60_000) {}

  tryAcquire(id: string, limit: number, now: number = Date.now()): AcquireResult {
    const cutoff = now - this.windowMs;
    let hits = this.windows.get(id);
    if (!hits) {
      hits = [];
      this.windows.set(id, hits);
    }
    // timestamps are appended in order, so expired entries are always at the front
    let drop = 0;
    while (drop < hits.length && hits[drop] <= cutoff) drop++;
    if (drop > 0) hits.splice(0, drop);

    if (hits.length >= limit) {
      return { ok: false, retryAfterMs: Math.max(1, hits[0] + this.windowMs - now) };
    }
    hits.push(now);
    return { ok: true, remaining: limit - hits.length };
  }

  /** Optional tokens-per-minute guard: weighted variant of the same sliding log. */
  reset(id?: string): void {
    if (id) this.windows.delete(id);
    else this.windows.clear();
  }
}

/**
 * Tokens-per-minute limiter (Good To Have). Same synchronous sliding log, but each entry carries a
 * token weight. Admission uses an estimate; `adjust` corrects the entry to the provider-reported total
 * once the request finishes.
 */
export class SlidingTokenLimiter {
  private readonly windows = new Map<string, { at: number; tokens: number }[]>();

  constructor(private readonly windowMs = 60_000) {}

  tryAcquire(id: string, limit: number, tokens: number, now: number = Date.now()): AcquireResult & { entry?: { at: number; tokens: number } } {
    const cutoff = now - this.windowMs;
    let entries = this.windows.get(id);
    if (!entries) {
      entries = [];
      this.windows.set(id, entries);
    }
    while (entries.length && entries[0].at <= cutoff) entries.shift();
    const used = entries.reduce((sum, e) => sum + e.tokens, 0);
    // a single request larger than the whole limit is admitted only on an empty window
    if (used > 0 && used + tokens > limit) {
      return { ok: false, retryAfterMs: Math.max(1, entries[0].at + this.windowMs - now) };
    }
    const entry = { at: now, tokens };
    entries.push(entry);
    return { ok: true, remaining: Math.max(0, limit - used - tokens), entry };
  }

  adjust(entry: { tokens: number }, actualTokens: number): void {
    entry.tokens = actualTokens;
  }
}
