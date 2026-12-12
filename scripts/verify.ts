/**
 * End-to-end verification: starts the pack mock providers and the real gateway process, runs the pack's
 * smoke and load tests, then drives the scenarios the evaluation guide asks for (failover, slow and
 * flaky providers, streaming, cache isolation, budget, routing accuracy, usage reconciliation) and
 * writes docs/VERIFICATION_REPORT.md from what was MEASURED in this run.
 *
 *   npm run verify
 *
 * Everything runs on localhost against the mock providers: no network, no provider spend.
 * Env: VERIFY_PORT (18080), EMBEDDER (default lexical), VERIFY_DATABASE_URL (default pglite://memory).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import { join } from 'node:path';
import { findPython, killTree, spawnPython, waitForHttp } from './lib.js';

const PORT = Number(process.env.VERIFY_PORT ?? 18080);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { Authorization: 'Bearer prism-admin-demo', 'content-type': 'application/json' };
const KEYS = { search: 'prism-sk-search-1a2b3c', research: 'prism-sk-research-4d5e6f', free: 'prism-sk-free-7g8h9i', budget: 'prism-sk-budget-demo-0j1k2l' };

interface Check {
  section: string;
  name: string;
  ok: boolean;
  detail: string;
  soft?: boolean;
}
const checks: Check[] = [];
const metrics: Record<string, string> = {};
let section = '';
const begin = (s: string) => {
  section = s;
  console.log(`\n== ${s}`);
};
function check(name: string, ok: boolean, detail = '', soft = false): boolean {
  checks.push({ section, name, ok, detail, soft });
  console.log(`  ${ok ? 'PASS' : soft ? 'WARN' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
}

/* ------------------------------ helpers ------------------------------ */

async function chat(key: string, body: unknown, timeoutMs = 20_000) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    /* SSE */
  }
  return { status: res.status, headers: res.headers, json, text, ms: performance.now() - t0 };
}
const user = (content: string, model = 'fast', extra: object = {}) => ({ model, messages: [{ role: 'user', content }], ...extra });
let salt = 0;
const uniq = (s: string) => `${s} [${Date.now().toString(36)}-${++salt}]`;
const admin = async (path: string, init: RequestInit = {}): Promise<{ status: number; json: any }> => {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...ADMIN, ...(init.headers ?? {}) } });
  return { status: res.status, json: await res.json().catch(() => undefined) };
};
const mock = (port: number, cfg: object) =>
  fetch(`http://127.0.0.1:${port}/admin/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cfg) });
const restoreMocks = async () => {
  await mock(19001, { mode: 'ok', fail_rate: 0, latency_ms: 0 });
  await mock(9002, { mode: 'ok', fail_rate: 0, latency_ms: 0 });
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nano = (usd: string | null) => Math.round(Number(usd ?? '0') * 1e9);
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)] : NaN);

async function pool<T>(n: number, concurrency: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(n);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, n) }, async () => {
      while (next < n) {
        const i = next++;
        out[i] = await fn(i);
      }
    }),
  );
  return out;
}

function runPy(script: string, args: string[]) {
  const py = findPython();
  const r = spawnSync(py.cmd, [...py.args, script, ...args], { encoding: 'utf8', timeout: 120_000 });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

/* ------------------------------- main -------------------------------- */

const children: ChildProcess[] = [];
const cleanup = () => children.forEach(killTree);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});

async function main() {
  const py = findPython();
  const pyVersion = spawnSync(py.cmd, [...py.args, '--version'], { encoding: 'utf8' });

  /* 1 ---- automated test suite ------------------------------------------------ */
  begin('Automated tests (vitest: unit + integration)');
  const outFile = join(mkdtempSync(join(tmpdir(), 'prism-vitest-')), 'result.json');
  const vitestBin = join(process.cwd(), 'node_modules', 'vitest', 'vitest.mjs');
  const vt = spawnSync(process.execPath, [vitestBin, 'run', '--reporter=json', `--outputFile=${outFile}`], { encoding: 'utf8', timeout: 240_000 });
  if (existsSync(outFile)) {
    const j = JSON.parse(readFileSync(outFile, 'utf8'));
    check('vitest suite passes', j.numFailedTests === 0 && j.numTotalTests > 0, `${j.numPassedTests}/${j.numTotalTests} tests, ${j.numTotalTestSuites} suites`);
    metrics.tests = `${j.numPassedTests}/${j.numTotalTests}`;
  } else {
    check('vitest suite passes', false, `no result file (exit ${vt.status}): ${(vt.stderr || vt.stdout).slice(0, 200)}`);
  }

  /* 2 ---- boot the stack -------------------------------------------------------- */
  begin('Boot: mock providers + gateway');
  children.push(spawnPython('scripts/mock_provider.py', ['--port', '19001', '--name', 'alpha'], { quiet: true }));
  children.push(spawnPython('scripts/mock_provider.py', ['--port', '9002', '--name', 'beta'], { quiet: true }));
  await Promise.all([waitForHttp('http://127.0.0.1:19001/health'), waitForHttp('http://127.0.0.1:9002/health')]);
  const databaseUrl = process.env.VERIFY_DATABASE_URL ?? 'pglite://memory';
  const gw = spawn(process.execPath, ['--import', 'tsx', 'gateway/src/server.ts'], {
    stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: databaseUrl, LOG_REQUESTS: 'false', EMBEDDER: process.env.EMBEDDER ?? 'lexical' },
  });
  children.push(gw);
  await waitForHttp(`${BASE}/health`, 60_000);
  check('gateway + both mock providers are up', true, `database=${databaseUrl.startsWith('pglite') ? 'PGlite (embedded Postgres)' : 'PostgreSQL'}`);
  const embedderName: string = (await admin('/admin/config')).json?.embedder ?? 'unknown';
  metrics.embedder = embedderName;

  /* 3 ---- pack smoke test ------------------------------------------------------- */
  begin('Pack smoke test (scripts/smoke_test.py)');
  const smoke = runPy('scripts/smoke_test.py', ['--url', BASE, '--key', KEYS.search, '--model', 'fast']);
  const sm = /(\d+) passed, (\d+) warnings?, (\d+) failed/.exec(smoke.out);
  check('smoke test: 0 failures', !!sm && sm[3] === '0' && smoke.code === 0, sm ? `${sm[1]} passed, ${sm[2]} warnings, ${sm[3]} failed` : smoke.out.slice(-200));
  const smokeWarn = smoke.out.split('\n').filter((l) => /WARN/.test(l)).map((l) => l.trim());
  metrics.smoke = sm ? `${sm[1]} passed / ${sm[2]} warnings / ${sm[3]} failed` : 'unparsed';
  for (const w of smokeWarn) check(`soft: ${w.replace(/^WARN\s+/, '')}`, false, 'expected with the offline lexical embedder; see report', true);

  /* 4 ---- pack load test + reconciliation ---------------------------------------- */
  begin('Rate limiting and accounting (pack load test, free key, 10 rpm)');
  const loadFrom = new Date().toISOString();
  const load = runPy('scripts/load_test.py', ['--url', BASE, '--key', KEYS.free, '--model', 'fast', '--requests', '30', '--concurrency', '10', '--rpm-limit', '10']);
  const accepted = Number(/accepted \(200\):\s+(\d+)/.exec(load.out)?.[1] ?? NaN);
  const limited = Number(/rate limited \(429\):\s+(\d+)/.exec(load.out)?.[1] ?? NaN);
  const clientPrompt = Number(/prompt tokens:\s+(\d+)/.exec(load.out)?.[1] ?? NaN);
  const clientCompletion = Number(/completion tokens:\s+(\d+)/.exec(load.out)?.[1] ?? NaN);
  const clientCost = Number(/sum of cost headers:\s+([\d.]+)/.exec(load.out)?.[1] ?? NaN);
  check('over-admission check passes (accepted <= 10)', load.code === 0 && /Over-admission check OK/.test(load.out), `accepted=${accepted}, rate limited=${limited}`);
  check('exactly 10 accepted and 20 rejected with 429', accepted === 10 && limited === 20, `${accepted}/${limited}`);
  const u1 = (await admin(`/admin/usage?key=${KEYS.free}&from=${encodeURIComponent(loadFrom)}`)).json;
  check('usage API requests/tokens equal the load test client totals', u1.requests === accepted && u1.prompt_tokens === clientPrompt && u1.completion_tokens === clientCompletion, `API ${u1.requests}/${u1.prompt_tokens}/${u1.completion_tokens} vs client ${accepted}/${clientPrompt}/${clientCompletion}`);
  check('usage API cost equals client cost-header sum (script prints 6 decimals)', Math.abs(u1.cost_usd - clientCost) < 5.1e-7, `API ${u1.cost_usd_exact} vs client ${clientCost}`);
  check('rejected requests are counted', u1.rejected === limited, `rejected=${u1.rejected}`);

  begin('Exact accounting reconciliation (own burst: 60 requests, mixed fast/smart, repeats, cache on)');
  const created = await admin('/admin/keys', {
    method: 'POST',
    body: JSON.stringify({ team: 'verify-recon', monthly_budget_usd: 5, requests_per_minute: 1000, model_allowlist: ['fast', 'smart'], semantic_cache: { enabled: true, similarity_threshold: 0.9 } }),
  });
  const reconKey: string = created.json.key;
  const reconFrom = new Date().toISOString();
  const repeated = uniq('How do I rotate an api key for the dashboard');
  const burst = await pool(60, 10, (i) =>
    chat(reconKey, user(i % 4 === 0 ? repeated : uniq(`reconcile question number ${i} about queues`), i % 3 === 0 ? 'smart' : 'fast')),
  );
  const ok200 = burst.filter((r) => r.status === 200);
  const sumNano = ok200.reduce((s, r) => s + nano(r.headers.get('x-prism-cost-usd')), 0);
  const sumPrompt = ok200.reduce((s, r) => s + r.json.usage.prompt_tokens, 0);
  const sumCompletion = ok200.reduce((s, r) => s + r.json.usage.completion_tokens, 0);
  const hitsClient = ok200.filter((r) => r.headers.get('x-prism-cache') === 'hit').length;
  const u2 = (await admin(`/admin/usage?key=${reconKey}&from=${encodeURIComponent(reconFrom)}`)).json;
  check('all 60 requests succeeded', ok200.length === 60, `${ok200.length}/60`);
  check('usage API cost == sum of x-prism-cost-usd headers (exact, nano-USD)', Math.round(u2.cost_usd * 1e9) === sumNano, `API ${u2.cost_usd_exact} USD vs headers ${sumNano / 1e9} USD`);
  check('usage API tokens == sum of response-body usage', u2.prompt_tokens === sumPrompt && u2.completion_tokens === sumCompletion, `${u2.prompt_tokens}/${u2.completion_tokens}`);
  check('usage API cache_hits == hits seen by clients', u2.cache_hits === hitsClient, `${u2.cache_hits}`);
  metrics.reconcile = `60 requests, cost ${u2.cost_usd_exact} USD identical to header sum, ${hitsClient} cache hits`;

  /* 5 ---- auth / allowlist / validation ------------------------------------------ */
  begin('Rejections');
  const noKey = await fetch(`${BASE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(user('hi')) });
  check('missing key -> 401', noKey.status === 401);
  const notAllowed = await chat(KEYS.search, user('Write a haiku about caching.', 'smart'));
  check('model not on allowlist -> 403 model_not_allowed', notAllowed.status === 403 && notAllowed.json?.error?.type === 'model_not_allowed');
  const unknown = await chat(KEYS.research, user('hello', 'no-such-model-xyz'));
  check('unknown model -> 404', unknown.status === 404);
  const empty = await chat(KEYS.research, { model: 'fast', messages: [] });
  check('empty messages -> 400', empty.status === 400);
  const b1 = await chat(KEYS.budget, user(`Summarize quickly please ${'now '.repeat(10)}`));
  const b2 = await chat(KEYS.budget, user('And one more please'));
  check('budget-demo: first request admitted, second -> 402 budget_exceeded', b1.status === 200 && b2.status === 402 && b2.json?.error?.type === 'budget_exceeded', `${b1.status} then ${b2.status}`);

  /* 6 ---- streaming ------------------------------------------------------------- */
  begin('Streaming');
  const sFrom = new Date().toISOString();
  const t0 = performance.now();
  const sres = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEYS.research}` },
    body: JSON.stringify(user(uniq('Explain how server-sent events work in detail please'), 'fast', { stream: true })),
  });
  const reader = sres.body!.getReader();
  const arrivals: number[] = [];
  let sbody = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    arrivals.push(performance.now() - t0);
    sbody += new TextDecoder().decode(value);
  }
  const total = performance.now() - t0;
  const events = sbody.split(/\n\n+/).filter((e) => e.startsWith('data:'));
  const finalUsage = events.map((e) => e.slice(5).trim()).filter((p) => p !== '[DONE]').map((p) => JSON.parse(p)).find((j) => j.usage)?.usage;
  check('SSE content-type, many chunks, ends with [DONE]', (sres.headers.get('content-type') ?? '').includes('text/event-stream') && events.length > 5 && events.at(-1)!.includes('[DONE]'), `${events.length} events`);
  check('x-prism-provider/cache/fallback present before the body', !!sres.headers.get('x-prism-provider') && !!sres.headers.get('x-prism-cache') && !!sres.headers.get('x-prism-fallback'), sres.headers.get('x-prism-provider') ?? '');
  check('chunks are forwarded as they arrive (first byte well before the last)', arrivals[0] < total * 0.5 && arrivals.length > 3, `first=${arrivals[0].toFixed(0)}ms last=${total.toFixed(0)}ms, ${arrivals.length} reads`);
  metrics.streaming = `first byte ${arrivals[0].toFixed(0)} ms, complete ${total.toFixed(0)} ms`;
  const sLog = (await admin(`/admin/logs?key=${KEYS.research}&limit=1`)).json.data[0];
  check('stream usage + cost recorded in log', sLog.stream === true && sLog.status === 'ok' && sLog.completion_tokens === finalUsage.completion_tokens && sLog.cost_usd > 0, `tokens=${sLog.prompt_tokens}/${sLog.completion_tokens}, cost=${sLog.cost_usd}`);
  const su = (await admin(`/admin/usage?key=${KEYS.research}&from=${encodeURIComponent(sFrom)}`)).json;
  check('usage API includes the streamed request', su.requests >= 1 && su.completion_tokens >= finalUsage.completion_tokens);

  /* 7 ---- auto routing end to end ----------------------------------------------- */
  begin("Auto router graded through the real endpoint (model: 'auto')");
  for (const [name, file] of [['dev (pack)', 'data/routing_eval.jsonl'], ['hold-out', 'data/routing_holdout.jsonl']] as const) {
    const cases = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const rs = await pool(cases.length, 5, (i) => chat(KEYS.research, user(cases[i].prompt, 'auto')));
    const correct = cases.filter((c, i) => rs[i].headers.get('x-prism-route-tier') === c.expected_tier).length;
    const acc = correct / cases.length;
    const wasted = cases.filter((c, i) => c.expected_tier === 'fast' && rs[i].headers.get('x-prism-route-tier') === 'smart').length;
    const risky = cases.filter((c, i) => c.expected_tier === 'smart' && rs[i].headers.get('x-prism-route-tier') === 'fast').length;
    check(`${name}: accuracy >= 80%`, acc >= 0.8, `${correct}/${cases.length} = ${(acc * 100).toFixed(0)}% (easy->strong: ${wasted}, hard->cheap: ${risky})`);
    metrics[`routing ${name}`] = `${correct}/${cases.length} (${(acc * 100).toFixed(0)}%)`;
    const servedBy = rs.map((r) => r.headers.get('x-prism-provider'));
    check(`${name}: routed requests were actually served by the chosen tier`, cases.every((c, i) => servedBy[i]?.endsWith(rs[i].headers.get('x-prism-route-tier') === 'smart' ? '-large' : '-small')));
  }
  const routeLog = (await admin(`/admin/logs?key=${KEYS.research}&limit=3`)).json.data;
  check('route decision + reason are in the request log', routeLog.every((r: any) => r.requested_model === 'auto' && /score/.test(r.route_reason ?? '')), routeLog[0]?.route_reason ?? '');

  /* 8 ---- cache behaviour ------------------------------------------------------- */
  begin('Semantic cache');
  const topic = Math.random().toString(36).slice(2, 7);
  const ca1 = await chat(KEYS.search, user(`How do I reset my password on the ${topic} dashboard?`));
  const ca2 = await chat(KEYS.search, user(`What are the steps to reset my ${topic} dashboard password?`));
  const ca3 = await chat(KEYS.search, user(`How do I reset my two-factor authentication on the ${topic} dashboard?`));
  check('pair A: paraphrase hits', ca1.headers.get('x-prism-cache') === 'miss' && ca2.headers.get('x-prism-cache') === 'hit', `${ca1.headers.get('x-prism-cache')} -> ${ca2.headers.get('x-prism-cache')}`);
  check('near-miss does NOT hit', ca3.headers.get('x-prism-cache') === 'miss');
  check('hit costs 0 and returns the cached text', ca2.headers.get('x-prism-cost-usd') === '0' && ca2.json.choices[0].message.content === ca1.json.choices[0].message.content);
  const iso = uniq('How do I configure the webhook endpoint');
  await chat(KEYS.search, user(iso));
  const isoSame = await chat(KEYS.search, user(iso));
  const isoOther = await chat(KEYS.free, user(iso));
  check('cache is per key: same prompt on another tenant misses', isoSame.headers.get('x-prism-cache') === 'hit' && isoOther.headers.get('x-prism-cache') === 'miss');
  const ts = 'What is the current status of the payments service?';
  await chat(KEYS.search, user(ts));
  const ts2 = await chat(KEYS.search, user(ts));
  check('time-sensitive prompt is never cached', ts2.headers.get('x-prism-cache') === 'miss');
  const nc = uniq('How do I rotate the research api key');
  await chat(KEYS.research, user(nc));
  check('cache-disabled key (research) never hits', (await chat(KEYS.research, user(nc))).headers.get('x-prism-cache') === 'miss');
  const stats = (await admin('/admin/cache/stats')).json;
  check('cache stats report hits, misses and hit rate', stats.overall.hits > 0 && stats.overall.misses > 0 && stats.overall.hit_rate > 0, `hits=${stats.overall.hits} misses=${stats.overall.misses} rate=${stats.overall.hit_rate}`);

  /* 9 ---- failover drills ------------------------------------------------------- */
  begin('Failover and resilience (live failure injection on alpha / beta)');
  const probe = async (label?: string) => chat(KEYS.research, user(uniq(label ?? 'failover probe')));
  await restoreMocks();
  await sleep(3200); // let any breaker from earlier traffic close

  await mock(19001, { mode: 'down' });
  const d1 = await probe();
  check('alpha down (503) -> served by beta, x-prism-fallback=true', d1.status === 200 && d1.headers.get('x-prism-provider')?.startsWith('beta/') === true && d1.headers.get('x-prism-fallback') === 'true', d1.headers.get('x-prism-provider') ?? '');
  await restoreMocks();
  await sleep(3200);

  await mock(19001, { mode: 'rate_limited' });
  const d2 = await probe();
  check('alpha rate-limiting (429) -> served by beta, fallback=true', d2.status === 200 && d2.headers.get('x-prism-fallback') === 'true');
  await restoreMocks();
  await sleep(3200);

  await mock(19001, { latency_ms: 6000 });
  const d3 = await probe();
  check('alpha slow (6 s) -> timeout then beta; client waits ~timeout, not 6 s', d3.status === 200 && d3.headers.get('x-prism-fallback') === 'true' && d3.ms < 3500, `${d3.ms.toFixed(0)} ms (provider timeout is 2000 ms)`);
  metrics['slow-primary latency'] = `${d3.ms.toFixed(0)} ms`;
  // each request to the slow primary pays one timeout until the breaker (3 consecutive failures) opens
  let paidTimeouts = d3.ms >= 1500 ? 1 : 0;
  let openMs = NaN;
  for (let i = 0; i < 5; i++) {
    const r = await probe();
    if (r.ms >= 1500) paidTimeouts++;
    else {
      openMs = r.ms;
      break;
    }
  }
  check('breaker opens after repeated timeouts: later requests skip the slow primary', Number.isFinite(openMs) && openMs < 500 && paidTimeouts <= 3, `${paidTimeouts} request(s) paid the 2 s timeout, then ${Number.isFinite(openMs) ? openMs.toFixed(0) : 'n/a'} ms`);
  metrics['slow primary, breaker open'] = `${Number.isFinite(openMs) ? openMs.toFixed(0) : 'n/a'} ms per request after ${paidTimeouts} timeout(s)`;
  await restoreMocks();
  await sleep(3200);

  await mock(19001, { fail_rate: 0.5 });
  const flaky = await pool(40, 5, () => probe('flaky probe'));
  const flakyOk = flaky.filter((r) => r.status === 200).length;
  check('alpha flaky (50% 500s): >= 95% of client requests still succeed', flakyOk / flaky.length >= 0.95, `${flakyOk}/${flaky.length} succeeded`);
  metrics.flaky = `${flakyOk}/${flaky.length} succeeded with 50% upstream failures`;
  const flakyLogs = (await admin(`/admin/logs?key=${KEYS.research}&limit=60`)).json.data as any[];
  check('retries are recorded in the request log', flakyLogs.some((l) => l.retries > 0), `max retries ${Math.max(...flakyLogs.map((l) => l.retries))}`);
  await restoreMocks();
  await sleep(3200);

  await mock(19001, { mode: 'down' });
  await mock(9002, { mode: 'down' });
  const d5 = await probe();
  check('all providers down -> 502 upstream_error / all_providers_failed', d5.status === 502 && d5.json?.error?.type === 'upstream_error', d5.json?.error?.code);
  await restoreMocks();
  let recovered = false;
  let tries = 0;
  for (; tries < 8 && !recovered; tries++) {
    await sleep(1000);
    recovered = (await probe()).headers.get('x-prism-provider')?.startsWith('alpha/') === true;
  }
  check('alpha restored -> traffic returns to the primary', recovered, `after ~${tries} s`);
  metrics.recovery = `primary served again ~${tries} s after restore (breaker cooldown 3 s)`;

  await mock(19001, { mode: 'down' });
  await sleep(3200);
  const sf = await chat(KEYS.research, user(uniq('stream failover'), 'fast', { stream: true }));
  check('streaming request fails over before the first byte', sf.status === 200 && sf.headers.get('x-prism-fallback') === 'true' && sf.text.includes('[DONE]'), sf.headers.get('x-prism-provider') ?? '');
  await restoreMocks();

  /* 10 ---- gateway overhead ------------------------------------------------------ */
  begin('Gateway overhead');
  await sleep(3200);
  const warm = await pool(40, 4, (i) => chat(KEYS.research, user(uniq(`overhead sample ${i}`))));
  const logs = ((await admin(`/admin/logs?key=${KEYS.research}&limit=40`)).json.data as any[]).filter((l) => l.status === 'ok' && !l.stream && l.added_latency_ms !== null);
  const added = logs.map((l) => l.added_latency_ms as number);
  check('added latency (gateway time excluding upstream) is small', added.length > 10 && pct(added, 0.95) < 100, `p50=${pct(added, 0.5)} ms, p95=${pct(added, 0.95)} ms over ${added.length} requests`);
  metrics.overhead = `p50 ${pct(added, 0.5)} ms / p95 ${pct(added, 0.95)} ms added latency (n=${added.length}, concurrency 4)`;
  void warm;

  /* 11 ---- console & admin ------------------------------------------------------- */
  begin('Admin API and console');
  check('admin API rejects a missing token', (await fetch(`${BASE}/admin/overview`)).status === 401);
  const ov = (await admin('/admin/overview')).json;
  check('overview lists the 4 seeded tenants', ['search', 'research', 'free-tier', 'budget-demo'].every((t) => ov.tenants.some((x: any) => x.team === t)));
  const health = (await admin('/admin/providers/health')).json.data;
  check('provider health endpoint reports alpha and beta', health.length === 2, health.map((h: any) => `${h.provider}:${h.state}`).join(' '));
  const consoleRes = await fetch(`${BASE}/console/`);
  check('ops console is served at /console/', consoleRes.ok && (await consoleRes.text()).includes('<div id="root">'), '', true);
  const secret = await (await fetch(`${BASE}/admin/logs?limit=500`, { headers: ADMIN })).text();
  check('no raw virtual keys appear in the logs API', !Object.values(KEYS).some((k) => secret.includes(k)));

  /* ---------------- report ---------------- */
  writeReport({ node: process.version, platform: `${os.type()} ${os.release()} (${os.arch()})`, python: `${pyVersion.stdout || pyVersion.stderr}`.trim(), database: databaseUrl.startsWith('pglite') ? 'PGlite (embedded PostgreSQL)' : 'PostgreSQL', embedder: embedderName });
}

function writeReport(env: Record<string, string>) {
  const hard = checks.filter((c) => !c.soft);
  const failed = hard.filter((c) => !c.ok);
  const warns = checks.filter((c) => c.soft && !c.ok);
  const sections = [...new Set(checks.map((c) => c.section))];
  const lines: string[] = [];
  lines.push('# Prism verification report', '');
  lines.push('> Generated by `npm run verify` — every number below was measured in that run, nothing is hand-written.', '');
  lines.push(`- **Run:** ${new Date().toISOString()}`);
  lines.push(`- **Result:** ${failed.length === 0 ? '✅ all hard checks passed' : `❌ ${failed.length} hard check(s) failed`} — ${hard.length - failed.length}/${hard.length} checks passed${warns.length ? `, ${warns.length} soft warning(s)` : ''}`);
  lines.push(`- **Environment:** Node ${env.node}, ${env.platform}, ${env.python}`);
  lines.push(`- **Database:** ${env.database}`);
  lines.push(`- **Embedder:** \`${env.embedder}\``);
  lines.push(`- **Providers:** the pack mock providers (alpha :19001, beta :9002) — no real provider traffic, no spend`, '');
  lines.push('## Headline numbers', '', '| Metric | Measured |', '|---|---|');
  for (const [k, v] of Object.entries(metrics)) lines.push(`| ${k} | ${v} |`);
  lines.push('');
  for (const s of sections) {
    lines.push(`## ${s}`, '', '| | Check | Detail |', '|---|---|---|');
    for (const c of checks.filter((x) => x.section === s)) {
      lines.push(`| ${c.ok ? '✅' : c.soft ? '⚠️' : '❌'} | ${c.name} | ${c.detail.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  lines.push('## What this run does NOT prove', '');
  lines.push('- **Embedding quality.** Unless `EMBEDDER` was changed, caching used the offline lexical embedder, which handles the pack paraphrase pair A but cannot generalise like a sentence-embedding model. Run `EMBEDDER=transformers npm run probe:embeddings` (or `openai`) and then `EMBEDDER=… npm run verify` to see real-model numbers; pair B is expected to need a real model.');
  lines.push('- **Real provider behaviour.** Everything ran against the mock providers. Real latency, token accounting and error shapes can differ; `docs/DESIGN_DECISIONS.md` lists what the adapter assumes.');
  lines.push('- **Multi-instance deployment.** Rate limiting, the budget ledger and the cache index are in-memory per gateway process (documented limitation); two gateway instances would each enforce limits independently.');
  lines.push('- **Long soak / large scale.** The cache scan is O(entries per key) and the request log is unpartitioned; neither was load-tested beyond the bursts above.');
  lines.push('- **Router accuracy on unseen real traffic.** The hold-out set was written by the same author as the classifier; treat its score as an optimistic bound.');
  lines.push('', '## Reproduce', '', '```bash', 'npm install', 'npm run verify', '```', '');
  writeFileSync('docs/VERIFICATION_REPORT.md', lines.join('\n'));
  console.log(`\n${failed.length === 0 ? 'ALL HARD CHECKS PASSED' : `${failed.length} HARD CHECK(S) FAILED`} (${hard.length - failed.length}/${hard.length}), ${warns.length} soft warning(s)`);
  console.log('report written to docs/VERIFICATION_REPORT.md');
  if (failed.length) {
    for (const f of failed) console.log(`  FAILED: [${f.section}] ${f.name} — ${f.detail}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (err) {
  console.error('\nverify aborted:', err);
  process.exitCode = 1;
} finally {
  cleanup();
  setTimeout(() => process.exit(process.exitCode ?? 0), 300);
}
