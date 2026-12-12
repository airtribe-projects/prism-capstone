import { GatewayError, Errors } from '../http/errors.js';
import type { HealthTracker } from '../providers/health.js';
import { UpstreamError, type ProviderAdapter } from '../providers/types.js';

export interface Target {
  provider: string;
  model: string;
}

export interface Attempt {
  provider: string;
  model: string;
  outcome: 'ok' | 'error' | 'skipped_open';
  error?: string;
  ms: number;
}

export interface ExecResult<T> {
  value: T;
  /** the provider/model that actually served the request */
  target: Target;
  /** true only when a provider other than the chain's primary served it */
  fallback: boolean;
  /** number of in-place retries (same provider) that were needed */
  retries: number;
  attempts: Attempt[];
  /** wall-clock time spent waiting on upstreams (attempts + backoff) before the success */
  upstreamMs: number;
}

/** Thrown when every provider in the chain failed. Carries the attempt trail for the request log. */
export class ExecutionFailure extends GatewayError {
  constructor(
    detail: string,
    public readonly attempts: Attempt[],
    public readonly retries: number,
    public readonly upstreamMs: number,
  ) {
    super(502, 'upstream_error', `All providers failed: ${detail}`, 'all_providers_failed');
  }
}

export interface RetryPolicy {
  maxAttempts: number;
  initialBackoffMs: number;
  backoffMultiplier: number;
}

export interface ExecutorDeps {
  adapters: Map<string, ProviderAdapter>;
  health: HealthTracker;
  retry: RetryPolicy;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** jitter in [0.8, 1.2) by default; tests pass () => 1 for deterministic delays */
  jitter?: () => number;
}

/**
 * Runs one upstream call against an ordered chain of providers (primary first, then fallbacks).
 *
 *   transient error (network, 500/502/504, malformed body)  -> retry the SAME provider with
 *                                                              exponential backoff + jitter
 *   provider down/limiting (503/429), timeout, 401/403/404   -> fail over to the next provider now
 *   400/422 (bad request)                                    -> surface to the caller, never retried
 *
 * The same routine serves non-streaming calls and "open the stream" calls; once a stream has started
 * flowing there is no failover (see docs/DESIGN_DECISIONS.md, mid-stream failures).
 */
export class Executor {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly jitter: () => number;

  constructor(private readonly deps: ExecutorDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.jitter = deps.jitter ?? (() => 0.8 + Math.random() * 0.4);
  }

  async run<T>(chain: Target[], call: (adapter: ProviderAdapter, target: Target) => Promise<T>): Promise<ExecResult<T>> {
    const { adapters, health, retry } = this.deps;
    const started = this.now();
    const attempts: Attempt[] = [];
    let retries = 0;

    for (let i = 0; i < chain.length; i++) {
      const target = chain[i];
      const adapter = adapters.get(target.provider);
      if (!adapter) {
        attempts.push({ ...target, outcome: 'error', error: 'provider not registered', ms: 0 });
        continue;
      }
      const isLast = i === chain.length - 1;
      if (!isLast && health.isOpen(target.provider)) {
        attempts.push({ ...target, outcome: 'skipped_open', ms: 0 });
        continue;
      }

      for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
        const t0 = this.now();
        try {
          const value = await call(adapter, target);
          const ms = this.now() - t0;
          health.record(target.provider, true, ms);
          attempts.push({ ...target, outcome: 'ok', ms });
          return { value, target, fallback: i > 0, retries, attempts, upstreamMs: this.now() - started };
        } catch (err) {
          const ms = this.now() - t0;
          const e = err instanceof UpstreamError ? err : new UpstreamError('network', (err as Error)?.message ?? 'unknown error');
          if (e.countsAgainstHealth) health.record(target.provider, false, ms, e.message);
          attempts.push({ ...target, outcome: 'error', error: e.message, ms });

          if (e.kind === 'client_error') throw Errors.upstreamRejected(e.status ?? 400, e.message);
          if (e.retryable && attempt < retry.maxAttempts) {
            retries++;
            const delay = retry.initialBackoffMs * retry.backoffMultiplier ** (attempt - 1) * this.jitter();
            await this.sleep(delay);
            continue;
          }
          break; // fail over to the next provider in the chain
        }
      }
    }

    const detail = attempts
      .filter((a) => a.outcome !== 'ok')
      .map((a) => `${a.provider}/${a.model}: ${a.outcome === 'skipped_open' ? 'circuit open' : a.error}`)
      .join('; ');
    throw new ExecutionFailure(detail || 'no providers available', attempts, retries, this.now() - started);
  }
}
