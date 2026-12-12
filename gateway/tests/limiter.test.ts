import { describe, expect, it } from 'vitest';
import { SlidingTokenLimiter, SlidingWindowLimiter } from '../src/limits/rateLimiter.js';

describe('SlidingWindowLimiter', () => {
  it('admits exactly `limit` requests in a window and reports Retry-After', () => {
    const l = new SlidingWindowLimiter();
    const t = 1_000_000;
    const results = Array.from({ length: 15 }, (_, i) => l.tryAcquire('k', 10, t + i));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    const denied = results.find((r) => !r.ok)!;
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.retryAfterMs).toBeGreaterThan(59_000);
  });

  it('never admits more than `limit` in ANY 60s span (no fixed-window boundary burst)', () => {
    const l = new SlidingWindowLimiter();
    const limit = 10;
    // fill the window just before a "minute boundary", then try again just after it
    for (let i = 0; i < limit; i++) expect(l.tryAcquire('k', limit, 59_000 + i).ok).toBe(true);
    for (let i = 0; i < limit; i++) expect(l.tryAcquire('k', limit, 61_000 + i).ok).toBe(false);
    expect(l.tryAcquire('k', limit, 59_000 + 60_001).ok).toBe(true); // first entry has now expired
  });

  it('is race-free under heavy async concurrency', async () => {
    const l = new SlidingWindowLimiter();
    const results = await Promise.all(
      Array.from({ length: 500 }, async () => {
        await new Promise((r) => setImmediate(r));
        return l.tryAcquire('k', 37, Date.now());
      }),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(37);
  });

  it('keeps keys independent', () => {
    const l = new SlidingWindowLimiter();
    expect(l.tryAcquire('a', 1, 0).ok).toBe(true);
    expect(l.tryAcquire('a', 1, 1).ok).toBe(false);
    expect(l.tryAcquire('b', 1, 1).ok).toBe(true);
  });
});

describe('SlidingTokenLimiter', () => {
  it('limits by tokens and allows adjusting to the real usage', () => {
    const l = new SlidingTokenLimiter();
    const a = l.tryAcquire('k', 100, 60, 0);
    expect(a.ok).toBe(true);
    expect(l.tryAcquire('k', 100, 60, 1).ok).toBe(false);
    l.adjust(a.entry!, 10); // the real request only used 10 tokens
    expect(l.tryAcquire('k', 100, 60, 2).ok).toBe(true);
  });

  it('expires entries after the window', () => {
    const l = new SlidingTokenLimiter();
    l.tryAcquire('k', 100, 100, 0);
    expect(l.tryAcquire('k', 100, 50, 30_000).ok).toBe(false);
    expect(l.tryAcquire('k', 100, 50, 60_001).ok).toBe(true);
  });
});
