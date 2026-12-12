/**
 * Provider health: a rolling window of outcomes per provider (error rate, p95 latency) plus a small
 * circuit breaker.
 *
 *   closed     normal traffic
 *   open       `failureThreshold` consecutive failures: skip this provider (go straight to the next one
 *              in the chain) for `cooldownMs`, so a slow/dead primary does not tax every request
 *   half-open  cooldown elapsed: the next request is let through as a probe. Success closes the breaker
 *              immediately (traffic returns to the primary as soon as it is healthy again); failure
 *              re-opens it.
 */

export interface HealthConfig {
  failureThreshold: number;
  cooldownMs: number;
  windowSeconds: number;
  errorRateThreshold: number;
  p95LatencyMs: number;
}

interface Sample {
  at: number;
  ok: boolean;
  ms: number;
}

interface Breaker {
  consecutiveFailures: number;
  openedAt: number | null;
  lastError?: string;
  lastSuccessAt?: number;
}

export interface ProviderHealthSnapshot {
  provider: string;
  state: 'closed' | 'open' | 'half_open';
  healthy: boolean;
  requests_in_window: number;
  error_rate: number;
  p95_latency_ms: number | null;
  consecutive_failures: number;
  last_error: string | null;
  last_success_at: string | null;
}

export class HealthTracker {
  private readonly samples = new Map<string, Sample[]>();
  private readonly breakers = new Map<string, Breaker>();

  constructor(
    private readonly cfg: HealthConfig,
    private readonly now: () => number = Date.now,
  ) {}

  private breaker(provider: string): Breaker {
    let b = this.breakers.get(provider);
    if (!b) {
      b = { consecutiveFailures: 0, openedAt: null };
      this.breakers.set(provider, b);
    }
    return b;
  }

  record(provider: string, ok: boolean, ms: number, error?: string): void {
    const at = this.now();
    const list = this.samples.get(provider) ?? [];
    list.push({ at, ok, ms });
    this.samples.set(provider, list);
    this.prune(list, at);

    const b = this.breaker(provider);
    if (ok) {
      b.consecutiveFailures = 0;
      b.openedAt = null;
      b.lastSuccessAt = at;
    } else {
      b.consecutiveFailures++;
      b.lastError = error;
      if (b.consecutiveFailures >= this.cfg.failureThreshold) b.openedAt = at; // (re)open
    }
  }

  /** true while the breaker is open and still cooling down */
  isOpen(provider: string): boolean {
    const b = this.breaker(provider);
    return b.openedAt !== null && this.now() - b.openedAt < this.cfg.cooldownMs;
  }

  private prune(list: Sample[], at: number): void {
    const cutoff = at - this.cfg.windowSeconds * 1000;
    let drop = 0;
    while (drop < list.length && list[drop].at < cutoff) drop++;
    if (drop) list.splice(0, drop);
  }

  snapshot(providers: string[]): ProviderHealthSnapshot[] {
    const at = this.now();
    return providers.map((provider) => {
      const list = this.samples.get(provider) ?? [];
      this.prune(list, at);
      const b = this.breaker(provider);
      const failures = list.filter((s) => !s.ok).length;
      const errorRate = list.length ? failures / list.length : 0;
      const latencies = list.filter((s) => s.ok).map((s) => s.ms).sort((a, c) => a - c);
      const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)] : null;
      const open = b.openedAt !== null;
      const state: ProviderHealthSnapshot['state'] = !open ? 'closed' : this.isOpen(provider) ? 'open' : 'half_open';
      const degraded =
        (list.length >= 5 && errorRate > this.cfg.errorRateThreshold) || (p95 !== null && p95 > this.cfg.p95LatencyMs);
      return {
        provider,
        state,
        healthy: state === 'closed' && !degraded,
        requests_in_window: list.length,
        error_rate: Number(errorRate.toFixed(3)),
        p95_latency_ms: p95,
        consecutive_failures: b.consecutiveFailures,
        last_error: b.lastError ?? null,
        last_success_at: b.lastSuccessAt ? new Date(b.lastSuccessAt).toISOString() : null,
      };
    });
  }
}
