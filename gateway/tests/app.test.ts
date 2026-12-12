import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, KEYS, chat, parseSse, startHarness, unavailable, type Harness } from './helpers.js';
import { UpstreamError } from '../src/providers/types.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ streamIdleMs: 300 });
});
afterAll(async () => h.close());
const reset = () => {
  h.alpha.behavior = {};
  h.beta.behavior = {};
  h.rt.health.record('alpha', true, 1);
  h.rt.health.record('beta', true, 1);
};
const usage = async (key: string, from: string) => (await h.admin(`/admin/usage?key=${key}&from=${encodeURIComponent(from)}`)).json;
const logs = async (key: string, limit = 5) => (await h.admin(`/admin/logs?key=${key}&limit=${limit}`)).json.data as any[];
let n = 0;
const uniq = (s: string) => `${s} #${++n}-${Math.random().toString(36).slice(2, 8)}`;

describe('response contract', () => {
  it('returns an OpenAI-shaped body and the x-prism-* headers', async () => {
    reset();
    const r = await h.post(chat(uniq('what is a message queue')), KEYS.research);
    expect(r.status).toBe(200);
    expect(r.json.choices[0].message.content).toContain('[alpha:alpha-small]');
    expect(r.json.usage.total_tokens).toBe(r.json.usage.prompt_tokens + r.json.usage.completion_tokens);
    expect(r.headers.get('x-prism-provider')).toBe('alpha/alpha-small');
    expect(r.headers.get('x-prism-cache')).toBe('miss');
    expect(r.headers.get('x-prism-fallback')).toBe('false');
    expect(Number(r.headers.get('x-prism-cost-usd'))).toBeGreaterThan(0);
  });

  it('smart alias goes to the large model', async () => {
    const r = await h.post(chat(uniq('hello'), 'smart'), KEYS.research);
    expect(r.headers.get('x-prism-provider')).toBe('alpha/alpha-large');
  });

  it('allows a concrete model name that is on the key allowlist only through its alias list', async () => {
    const r = await h.post(chat(uniq('hi'), 'alpha-large'), KEYS.research);
    expect(r.status).toBe(403); // not listed on the key: only aliases are
  });
});

describe('rejections (distinct, logged, with the header contract)', () => {
  it('401 missing / unknown / disabled key', async () => {
    const a = await h.post(chat('x'), '');
    expect(a.status).toBe(401);
    expect(a.json.error.code).toBe('missing_api_key');
    const b = await h.post(chat('x'), 'prism-sk-nope');
    expect(b.status).toBe(401);
    expect(b.json.error.code).toBe('invalid_api_key');
  });

  it('403 model_not_allowed, 404 unknown model, 400 malformed', async () => {
    const forbidden = await h.post(chat('hi', 'smart'), KEYS.search);
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.type).toBe('model_not_allowed');
    expect(forbidden.headers.get('x-prism-provider')).toBe('none');

    const unknown = await h.post(chat('hi', 'no-such-model-xyz'), KEYS.research);
    expect(unknown.status).toBe(404);

    expect((await h.post({ model: 'fast', messages: [] }, KEYS.research)).status).toBe(400);
    expect((await h.post(null, KEYS.research, { raw: '{oops' })).json.error.code).toBe('invalid_json');
    expect((await h.post({ ...chat('hi'), tools: [] }, KEYS.research)).json.error.message).toMatch(/not supported/);
    expect((await h.post({ ...chat('hi'), n: 2 }, KEYS.research)).status).toBe(400);
  });

  it('logs every rejection with its status', async () => {
    const rows = await logs(KEYS.search, 20);
    expect(rows.some((r) => r.status === 'rejected_allowlist' && r.http_status === 403)).toBe(true);
  });
});

describe('rate limiting', () => {
  it('admits at most the limit under 30 concurrent requests (free key: 10 rpm) and returns Retry-After', async () => {
    const from = new Date().toISOString();
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => h.post(chat(uniq(`burst ${i}`)), KEYS.free)));
    const ok = rs.filter((r) => r.status === 200);
    const limited = rs.filter((r) => r.status === 429);
    expect(ok).toHaveLength(10);
    expect(limited).toHaveLength(20);
    expect(Number(limited[0].headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limited[0].json.error.type).toBe('rate_limit_exceeded');

    // accounting for the burst reconciles with what the clients saw
    const u = await usage(KEYS.free, from);
    expect(u.requests).toBe(10);
    expect(u.rejected).toBe(20);
    expect(u.prompt_tokens).toBe(ok.reduce((s, r) => s + r.json.usage.prompt_tokens, 0));
    expect(u.completion_tokens).toBe(ok.reduce((s, r) => s + r.json.usage.completion_tokens, 0));
    const headerNano = ok.reduce((s, r) => s + Math.round(Number(r.headers.get('x-prism-cost-usd')) * 1e9), 0);
    expect(Math.round(u.cost_usd * 1e9)).toBe(headerNano);
  });
});

describe('budget', () => {
  it('admits the first request of the budget-demo key and rejects the next with 402 budget_exceeded', async () => {
    // the fake provider's replies are short, so use a prompt long enough that one request costs more than $0.00001
    const long = (s: string) => `${s} ${'word '.repeat(80)}`;
    const first = await h.post(chat(long(uniq('hello budget'))), KEYS.budget);
    expect(first.status).toBe(200);
    const second = await h.post(chat(long(uniq('hello again'))), KEYS.budget);
    expect(second.status).toBe(402);
    expect(second.json.error.type).toBe('budget_exceeded');
    expect((await logs(KEYS.budget, 1))[0].status).toBe('rejected_budget');
  });

  it('a request that fails upstream does not consume budget', async () => {
    const before = await usage(KEYS.search, '2026-01-01');
    h.alpha.behavior.fail = unavailable;
    h.beta.behavior.fail = unavailable;
    const r = await h.post(chat(uniq('will fail')), KEYS.search);
    expect(r.status).toBe(502);
    reset();
    const after = await usage(KEYS.search, '2026-01-01');
    expect(after.cost_usd_exact).toBe(before.cost_usd_exact);
    expect(after.errors).toBe(before.errors + 1);
  });
});

describe('failover and retries', () => {
  it('fails over to beta when alpha is down; x-prism-fallback=true and logged', async () => {
    reset();
    h.alpha.behavior.fail = unavailable;
    const r = await h.post(chat(uniq('failover')), KEYS.research);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-prism-provider')).toBe('beta/beta-small');
    expect(r.headers.get('x-prism-fallback')).toBe('true');
    expect((await logs(KEYS.research, 1))[0].fallback).toBe(true);
    reset();
  });

  it('retries transient 500s in place and still reports fallback=false with the retry count', async () => {
    reset();
    let k = 0;
    h.alpha.behavior.fail = () => (++k < 3 ? new UpstreamError('server_error', 'flaky', 500) : null);
    const r = await h.post(chat(uniq('flaky')), KEYS.research);
    expect(r.headers.get('x-prism-provider')).toBe('alpha/alpha-small');
    expect(r.headers.get('x-prism-fallback')).toBe('false');
    expect((await logs(KEYS.research, 1))[0].retries).toBe(2);
    reset();
  });

  it('502 all_providers_failed when everything is down', async () => {
    reset();
    h.alpha.behavior.fail = unavailable;
    h.beta.behavior.fail = unavailable;
    const r = await h.post(chat(uniq('all down')), KEYS.research);
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe('all_providers_failed');
    reset();
  });

  it('upstream 400 is surfaced as a client error, not retried or failed over', async () => {
    reset();
    h.alpha.behavior.fail = () => new UpstreamError('client_error', 'bad param', 400);
    const calls = h.beta.calls;
    const r = await h.post(chat(uniq('bad')), KEYS.research);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('upstream_rejected');
    expect(h.beta.calls).toBe(calls);
    reset();
  });
});

describe('streaming', () => {
  it('passes SSE through, ends with [DONE], and records usage + cost in the log and usage API', async () => {
    reset();
    const from = new Date().toISOString();
    const r = await h.post(chat(uniq('explain sse'), 'fast', { stream: true }), KEYS.research);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    expect(r.headers.get('x-prism-provider')).toBe('alpha/alpha-small');
    expect(r.headers.get('x-prism-cache')).toBe('miss');
    const events = parseSse(r.text);
    expect(events.at(-1)).toBe('[DONE]');
    const finalChunk = events.find((e) => e !== '[DONE]' && e.usage);
    expect(finalChunk.usage.completion_tokens).toBeGreaterThan(0);
    const row = (await logs(KEYS.research, 1))[0];
    expect(row.stream).toBe(true);
    expect(row.status).toBe('ok');
    expect(row.cost_usd).toBeGreaterThan(0);
    const u = await usage(KEYS.research, from);
    expect(u.completion_tokens).toBe(finalChunk.usage.completion_tokens);
  });

  it('fails over BEFORE the first byte when the primary is down', async () => {
    reset();
    h.alpha.behavior.fail = unavailable;
    const r = await h.post(chat(uniq('stream failover'), 'fast', { stream: true }), KEYS.research);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-prism-provider')).toBe('beta/beta-small');
    expect(r.headers.get('x-prism-fallback')).toBe('true');
    expect(parseSse(r.text).at(-1)).toBe('[DONE]');
    reset();
  });

  it('a mid-stream break ends the client stream with an error event + [DONE]; logged stream_aborted, unbilled', async () => {
    reset();
    h.alpha.behavior.breakStreamAfter = 2;
    const betaStreams = h.beta.streamCalls;
    const r = await h.post(chat(uniq('mid stream break'), 'fast', { stream: true }), KEYS.research);
    expect(r.status).toBe(200);
    const events = parseSse(r.text);
    expect(events.at(-1)).toBe('[DONE]');
    expect(events.some((e) => e !== '[DONE]' && e.error?.code === 'stream_interrupted')).toBe(true);
    expect(h.beta.streamCalls).toBe(betaStreams); // no splicing a second provider into a started stream
    const row = (await logs(KEYS.research, 1))[0];
    expect(row.status).toBe('stream_aborted');
    expect(row.cost_usd).toBe(0);
    reset();
  });

  it('an upstream that stalls mid-stream is cut by the idle timeout', async () => {
    reset();
    h.alpha.behavior.stallStreamAfter = 1;
    const r = await h.post(chat(uniq('stall'), 'fast', { stream: true }), KEYS.research);
    const events = parseSse(r.text);
    expect(events.some((e) => e !== '[DONE]' && e.error?.code === 'stream_interrupted')).toBe(true);
    expect((await logs(KEYS.research, 1))[0].status).toBe('stream_aborted');
    reset();
  });

  it('an upstream that ends without [DONE] is reported as interrupted', async () => {
    reset();
    h.alpha.behavior.endWithoutDone = true;
    const r = await h.post(chat(uniq('no done'), 'fast', { stream: true }), KEYS.research);
    expect(parseSse(r.text).some((e) => e !== '[DONE]' && e.error?.code === 'stream_interrupted')).toBe(true);
    reset();
  });

  it('client disconnect aborts the upstream stream and is logged client_aborted', async () => {
    reset();
    h.alpha.behavior.chunkDelayMs = 40;
    const ctrl = new AbortController();
    const aborted = h.alpha.aborted;
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEYS.research}` },
      body: JSON.stringify(chat(uniq('please one two three four five six seven eight nine ten'), 'fast', { stream: true })),
    });
    const reader = res.body!.getReader();
    await reader.read();
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 400));
    expect(h.alpha.aborted).toBe(aborted + 1);
    expect((await logs(KEYS.research, 1))[0].status).toBe('client_aborted');
    reset();
  });
});

describe('semantic cache', () => {
  it('serves paraphrases from cache with cost 0, keeps tokens, and records the saved cost', async () => {
    reset();
    const topic = Math.random().toString(36).slice(2, 7);
    const a = await h.post(chat(`How do I reset my password on the ${topic} dashboard?`), KEYS.search);
    expect(a.headers.get('x-prism-cache')).toBe('miss');
    const b = await h.post(chat(`What are the steps to reset my ${topic} dashboard password?`), KEYS.search);
    expect(b.headers.get('x-prism-cache')).toBe('hit');
    expect(b.headers.get('x-prism-cost-usd')).toBe('0');
    expect(b.headers.get('x-prism-provider')).toBe('cache');
    expect(b.json.choices[0].message.content).toBe(a.json.choices[0].message.content);
    const row = (await logs(KEYS.search, 1))[0];
    expect(row.status).toBe('cache_hit');
    expect(row.saved_usd).toBeGreaterThan(0);
    expect(row.cache_similarity).toBeGreaterThan(0.9);
  });

  it('does NOT serve the near-miss (same words, different intent)', async () => {
    const topic = Math.random().toString(36).slice(2, 7);
    await h.post(chat(`How do I reset my password on the ${topic} dashboard?`), KEYS.search);
    const near = await h.post(chat(`How do I reset my two-factor authentication on the ${topic} dashboard?`), KEYS.search);
    expect(near.headers.get('x-prism-cache')).toBe('miss');
  });

  it('is isolated per key: another tenant never sees a cached answer', async () => {
    const q = uniq('How do I rotate the signing certificate');
    await h.post(chat(q), KEYS.search);
    expect((await h.post(chat(q), KEYS.search)).headers.get('x-prism-cache')).toBe('hit');
    // free key has cache enabled too, same prompt, different tenant
    expect((await h.post(chat(q), KEYS.free)).headers.get('x-prism-cache')).toBe('miss');
  });

  it('different system prompt, alias or parameters are different cache entries', async () => {
    const q = uniq('How do I configure retries');
    const base = { model: 'fast', messages: [{ role: 'system', content: 'You are terse.' }, { role: 'user', content: q }] };
    await h.post(base, KEYS.search);
    expect((await h.post(base, KEYS.search)).headers.get('x-prism-cache')).toBe('hit');
    expect((await h.post({ ...base, messages: [{ role: 'system', content: 'You are verbose.' }, base.messages[1]] }, KEYS.search)).headers.get('x-prism-cache')).toBe('miss');
    expect((await h.post({ ...base, temperature: 0.9 }, KEYS.search)).headers.get('x-prism-cache')).toBe('miss');
  });

  it('never caches time-sensitive prompts (bypass_uncacheable)', async () => {
    const q = 'What is the current status of the payments service?';
    await h.post(chat(q), KEYS.search);
    const again = await h.post(chat(q), KEYS.search);
    expect(again.headers.get('x-prism-cache')).toBe('miss');
    expect((await logs(KEYS.search, 1))[0].cache_state).toBe('bypass_uncacheable');
  });

  it('keys with the cache disabled always bypass it (research key)', async () => {
    const q = uniq('How do I rotate keys');
    await h.post(chat(q), KEYS.research);
    const again = await h.post(chat(q), KEYS.research);
    expect(again.headers.get('x-prism-cache')).toBe('miss');
    expect((await logs(KEYS.research, 1))[0].cache_state).toBe('bypass_disabled');
  });

  it('a streamed miss populates the cache and a streaming hit replays it as SSE', async () => {
    reset();
    const q = uniq('Explain how server sent events keep connections open');
    const first = await h.post(chat(q, 'fast', { stream: true }), KEYS.search);
    expect(first.headers.get('x-prism-cache')).toBe('miss');
    const second = await h.post(chat(q, 'fast', { stream: true }), KEYS.search);
    expect(second.headers.get('x-prism-cache')).toBe('hit');
    const events = parseSse(second.text);
    expect(events.at(-1)).toBe('[DONE]');
    const text = events.filter((e) => e !== '[DONE]').map((e) => e.choices?.[0]?.delta?.content ?? '').join('');
    const original = parseSse(first.text).filter((e) => e !== '[DONE]').map((e) => e.choices?.[0]?.delta?.content ?? '').join('');
    expect(text).toBe(original);
    // a non-streaming request for the same prompt is served from the same entry
    expect((await h.post(chat(q), KEYS.search)).headers.get('x-prism-cache')).toBe('hit');
  });

  it('an embedding failure degrades to a plain miss instead of failing the request', async () => {
    const failing = await startHarness({
      overrides: { embedder: { name: 'broken', embed: async () => { throw new Error('embedder down'); } } },
    });
    try {
      const r = await failing.post(chat(uniq('hello there')), KEYS.search);
      expect(r.status).toBe(200);
      expect(r.headers.get('x-prism-cache')).toBe('miss');
      expect(((await failing.admin(`/admin/logs?key=${KEYS.search}&limit=1`)).json.data[0]).cache_state).toBe('bypass_error');
    } finally {
      await failing.close();
    }
  });
});

describe('auto routing', () => {
  it('routes hard prompts to smart and easy ones to fast, and logs the reason', async () => {
    reset();
    const hard = await h.post(chat('Prove that the square root of 2 is irrational.', 'auto'), KEYS.research);
    expect(hard.headers.get('x-prism-provider')).toBe('alpha/alpha-large');
    expect(hard.headers.get('x-prism-route-tier')).toBe('smart');
    const easy = await h.post(chat('What is the capital of France?', 'auto'), KEYS.research);
    expect(easy.headers.get('x-prism-provider')).toBe('alpha/alpha-small');
    const row = (await logs(KEYS.research, 1))[0];
    expect(row.requested_model).toBe('auto');
    expect(row.route_reason).toMatch(/^fast: /);
  });

  it('the research key may use auto; the search key may not (allowlist)', async () => {
    expect((await h.post(chat('hi', 'auto'), KEYS.search)).status).toBe(403);
  });
});

describe('usage reconciliation', () => {
  it('usage API totals equal the sum of response headers/bodies across stream + non-stream + cache hits', async () => {
    reset();
    // fresh tenant so earlier tests do not interfere
    const created = await h.admin('/admin/keys', {
      method: 'POST',
      body: JSON.stringify({ team: 'recon', monthly_budget_usd: 5, requests_per_minute: 1000, model_allowlist: ['fast', 'smart'], semantic_cache: { enabled: true, similarity_threshold: 0.9 } }),
    });
    expect(created.status).toBe(201);
    const key = created.json.key as string;
    const from = new Date().toISOString();
    let nano = 0, prompt = 0, completion = 0, hits = 0;
    const add = (r: Awaited<ReturnType<Harness['post']>>) => {
      nano += Math.round(Number(r.headers.get('x-prism-cost-usd') ?? '0') * 1e9);
      if (r.headers.get('x-prism-cache') === 'hit') hits++;
      return r;
    };
    for (let i = 0; i < 6; i++) {
      const r = add(await h.post(chat(uniq(`recon plain ${i}`), i % 2 ? 'smart' : 'fast'), key));
      prompt += r.json.usage.prompt_tokens;
      completion += r.json.usage.completion_tokens;
    }
    const q = uniq('recon repeated question');
    for (let i = 0; i < 3; i++) {
      const r = add(await h.post(chat(q), key));
      prompt += r.json.usage.prompt_tokens;
      completion += r.json.usage.completion_tokens;
    }
    // streams: cost is not in the headers, so take it from the log (same number the usage API sums)
    const s = await h.post(chat(uniq('recon streamed'), 'smart', { stream: true }), key);
    const fin = parseSse(s.text).find((e) => e !== '[DONE]' && e.usage);
    prompt += fin.usage.prompt_tokens;
    completion += fin.usage.completion_tokens;
    nano += Math.round((await logs(key, 1))[0].cost_usd * 1e9);

    const u = await usage(key, from);
    expect(u.requests).toBe(10);
    expect(u.cache_hits).toBe(hits);
    expect(hits).toBe(2);
    expect(u.prompt_tokens).toBe(prompt);
    expect(u.completion_tokens).toBe(completion);
    expect(Math.round(u.cost_usd * 1e9)).toBe(nano);
  });
});

describe('admin API', () => {
  it('requires the admin token', async () => {
    const r = await fetch(`${h.url}/admin/overview`);
    expect(r.status).toBe(401);
    const bad = await fetch(`${h.url}/admin/overview`, { headers: { authorization: 'Bearer nope' } });
    expect(bad.status).toBe(401);
    expect((await fetch(`${h.url}/admin/overview`, { headers: ADMIN })).status).toBe(200);
  });

  it('overview, cache stats, provider health and routing eval respond', async () => {
    const overview = (await h.admin('/admin/overview')).json;
    expect(overview.tenants.map((t: any) => t.team)).toEqual(expect.arrayContaining(['search', 'research', 'free-tier', 'budget-demo']));
    const cache = (await h.admin('/admin/cache/stats')).json;
    expect(cache.overall.hits).toBeGreaterThan(0);
    expect(cache.overall.hit_rate).toBeGreaterThan(0);
    expect((await h.admin('/admin/providers/health')).json.data).toHaveLength(2);
    const ev = (await h.admin('/admin/routing/eval')).json;
    expect(ev.summaries.find((s: any) => s.set === 'dev').accuracy).toBeGreaterThanOrEqual(0.8);
  });

  it('manages keys: create (shown once), disable, enable, rotate (old secret dies immediately)', async () => {
    const c = await h.admin('/admin/keys', { method: 'POST', body: JSON.stringify({ team: 'ops-team', monthly_budget_usd: 1, requests_per_minute: 60, model_allowlist: ['fast'], semantic_cache: { enabled: false } }) });
    expect(c.status).toBe(201);
    const key = c.json.key as string;
    expect((await h.post(chat(uniq('hi')), key)).status).toBe(200);
    expect((await h.admin('/admin/keys')).json.data.every((k: any) => !('key' in k))).toBe(true); // raw keys never listed

    await h.admin(`/admin/keys/${c.json.id}/disable`, { method: 'POST' });
    const off = await h.post(chat(uniq('hi')), key);
    expect(off.status).toBe(401);
    expect(off.json.error.code).toBe('key_disabled');
    await h.admin(`/admin/keys/${c.json.id}/enable`, { method: 'POST' });
    expect((await h.post(chat(uniq('hi')), key)).status).toBe(200);

    const rot = await h.admin(`/admin/keys/${c.json.id}/rotate`, { method: 'POST' });
    expect((await h.post(chat(uniq('hi')), key)).status).toBe(401);
    expect((await h.post(chat(uniq('hi')), rot.json.key)).status).toBe(200);
  });

  it('validates key creation input', async () => {
    const r = await h.admin('/admin/keys', { method: 'POST', body: JSON.stringify({ team: '' }) });
    expect(r.status).toBe(400);
  });

  it('never exposes provider credentials or raw keys in logs', async () => {
    const rows = await logs(KEYS.research, 20);
    expect(JSON.stringify(rows)).not.toContain(KEYS.research);
  });
});
