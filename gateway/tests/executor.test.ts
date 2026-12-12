import { describe, expect, it } from 'vitest';
import { ExecutionFailure, Executor, type Target } from '../src/routing/executor.js';
import { HealthTracker } from '../src/providers/health.js';
import { UpstreamError, type ProviderAdapter } from '../src/providers/types.js';

type Script = (call: number) => 'ok' | UpstreamError;

function adapter(name: string, script: Script): ProviderAdapter & { calls: number } {
  const a: any = {
    name,
    calls: 0,
    async chat() {
      const r = script(++a.calls);
      if (r !== 'ok') throw r;
      return { choices: [{ message: { role: 'assistant', content: name } }] };
    },
    async openStream() {
      throw new Error('not used');
    },
  };
  return a;
}

function setup(alpha: Script, beta: Script, clock = { t: 0 }) {
  const a = adapter('alpha', alpha);
  const b = adapter('beta', beta);
  const sleeps: number[] = [];
  const health = new HealthTracker(
    { failureThreshold: 3, cooldownMs: 3000, windowSeconds: 60, errorRateThreshold: 0.5, p95LatencyMs: 5000 },
    () => clock.t,
  );
  const exec = new Executor({
    adapters: new Map([['alpha', a], ['beta', b]]),
    health,
    retry: { maxAttempts: 3, initialBackoffMs: 200, backoffMultiplier: 2 },
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    jitter: () => 1,
  });
  const chain: Target[] = [{ provider: 'alpha', model: 'alpha-small' }, { provider: 'beta', model: 'beta-small' }];
  return { a, b, exec, chain, sleeps, health, clock };
}
const run = (s: ReturnType<typeof setup>) => s.exec.run(s.chain, (ad, t) => ad.chat({ model: t.model, messages: [] }));

describe('Executor', () => {
  it('serves from the primary when healthy (no fallback, no retries)', async () => {
    const s = setup(() => 'ok', () => 'ok');
    const r = await run(s);
    expect(r.target.provider).toBe('alpha');
    expect(r.fallback).toBe(false);
    expect(r.retries).toBe(0);
  });

  it('retries transient 500s on the SAME provider with exponential backoff', async () => {
    const s = setup((n) => (n < 3 ? new UpstreamError('server_error', 'boom', 500) : 'ok'), () => 'ok');
    const r = await run(s);
    expect(r.target.provider).toBe('alpha');
    expect(r.fallback).toBe(false);
    expect(r.retries).toBe(2);
    expect(s.sleeps).toEqual([200, 400]);
    expect(s.b.calls).toBe(0);
  });

  it('fails over immediately (no retry) when the provider is down (503) or rate limiting (429)', async () => {
    for (const status of [503, 429]) {
      const s = setup(() => new UpstreamError('unavailable', 'down', status), () => 'ok');
      const r = await run(s);
      expect(r.target.provider).toBe('beta');
      expect(r.fallback).toBe(true);
      expect(s.a.calls).toBe(1);
      expect(s.sleeps).toEqual([]);
    }
  });

  it('fails over on timeout without retrying the slow provider', async () => {
    const s = setup(() => new UpstreamError('timeout', 'slow'), () => 'ok');
    const r = await run(s);
    expect(r.fallback).toBe(true);
    expect(s.a.calls).toBe(1);
  });

  it('falls over to the fallback after exhausting retries on persistent 500s', async () => {
    const s = setup(() => new UpstreamError('server_error', 'boom', 500), () => 'ok');
    const r = await run(s);
    expect(r.fallback).toBe(true);
    expect(s.a.calls).toBe(3);
    expect(r.retries).toBe(2);
  });

  it('never retries or fails over a client error (400): it is surfaced to the caller', async () => {
    const s = setup(() => new UpstreamError('client_error', 'bad params', 400), () => 'ok');
    await expect(run(s)).rejects.toMatchObject({ status: 400, code: 'upstream_rejected' });
    expect(s.a.calls).toBe(1);
    expect(s.b.calls).toBe(0);
  });

  it('throws ExecutionFailure (502) with the attempt trail when every provider fails', async () => {
    const s = setup(() => new UpstreamError('unavailable', 'a down', 503), () => new UpstreamError('unavailable', 'b down', 503));
    const err = await run(s).catch((e) => e);
    expect(err).toBeInstanceOf(ExecutionFailure);
    expect(err.status).toBe(502);
    expect(err.attempts.filter((a: any) => a.outcome === 'error')).toHaveLength(2);
  });

  it('opens the circuit after 3 consecutive failures, skips the primary, then half-open probes and recovers', async () => {
    let alphaUp = false;
    const s = setup(() => (alphaUp ? 'ok' : new UpstreamError('unavailable', 'down', 503)), () => 'ok');
    for (let i = 0; i < 3; i++) await run(s);
    expect(s.a.calls).toBe(3);
    await run(s); // breaker open: alpha is skipped entirely
    expect(s.a.calls).toBe(3);
    expect(s.health.snapshot(['alpha'])[0].state).toBe('open');

    alphaUp = true;
    s.clock.t += 3001; // cooldown elapsed -> half-open probe goes to alpha
    const r = await run(s);
    expect(r.target.provider).toBe('alpha');
    expect(r.fallback).toBe(false);
    expect(s.health.snapshot(['alpha'])[0].state).toBe('closed');
  });

  it('always tries the LAST provider even if its breaker is open (no self-inflicted total outage)', async () => {
    const s = setup(() => new UpstreamError('unavailable', 'x', 503), () => new UpstreamError('unavailable', 'x', 503));
    for (let i = 0; i < 4; i++) await run(s).catch(() => undefined);
    const before = s.b.calls;
    await run(s).catch(() => undefined);
    expect(s.b.calls).toBe(before + 1);
  });
});
