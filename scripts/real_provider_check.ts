/**
 * One-minute check that the gateway's provider adapter works against a REAL OpenAI-compatible API.
 * It sends two tiny requests (one normal, one streamed, max 8 output tokens each): well under $0.001.
 *
 *   OPENAI_API_KEY=sk-... npm run check:provider
 *   PROVIDER_BASE_URL=https://api.openai.com/v1 PROVIDER_API_KEY=sk-... PROVIDER_MODEL=gpt-4o-mini npm run check:provider
 *
 * It does not need the gateway or the mocks running; it exercises the same adapter class the gateway uses.
 */
import { OpenAICompatAdapter } from '../gateway/src/providers/openaiCompat.js';
import { SseCollector } from '../gateway/src/http/sse.js';

try {
  process.loadEnvFile('.env');
} catch {
  /* optional */
}

const baseUrl = process.env.PROVIDER_BASE_URL ?? 'https://api.openai.com/v1';
const apiKey = process.env.PROVIDER_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
const model = process.env.PROVIDER_MODEL ?? 'gpt-4o-mini';
if (!apiKey) {
  console.error('Set OPENAI_API_KEY (or PROVIDER_API_KEY) first.');
  process.exit(2);
}

const adapter = new OpenAICompatAdapter({
  name: 'real',
  baseUrl,
  apiKey,
  timeoutMs: 20_000,
  streamIdleTimeoutMs: 20_000,
  models: [model],
} as any);
const req = { model, messages: [{ role: 'user' as const, content: 'Reply with the single word: pong' }], max_tokens: 8, temperature: 0 };

console.log(`provider ${baseUrl}, model ${model}\n`);
let failed = false;

try {
  const t0 = performance.now();
  const r = await adapter.chat(req);
  console.log(`non-streaming  OK  ${(performance.now() - t0).toFixed(0)} ms`);
  console.log(`  text:   ${JSON.stringify(r.choices[0]?.message?.content)}`);
  console.log(`  usage:  ${JSON.stringify(r.usage)}`);
  console.log(`  finish: ${r.choices[0]?.finish_reason}`);
  if (!r.usage) {
    failed = true;
    console.log('  PROBLEM: no usage in the response, so cost accounting would fall back to estimates');
  }
} catch (err) {
  failed = true;
  console.log(`non-streaming  FAILED: ${(err as Error).message}`);
}

try {
  const t0 = performance.now();
  const s = await adapter.openStream({ ...req, stream_options: { include_usage: true }, stream: true });
  const collector = new SseCollector();
  let first = NaN;
  const reader = s.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (Number.isNaN(first)) first = performance.now() - t0;
    collector.feed(value);
  }
  collector.end();
  console.log(`\nstreaming      OK  first byte ${first.toFixed(0)} ms, total ${(performance.now() - t0).toFixed(0)} ms`);
  console.log(`  text:   ${JSON.stringify(collector.content)}`);
  console.log(`  usage:  ${JSON.stringify(collector.usage)}  (needs stream_options.include_usage)`);
  console.log(`  [DONE]: ${collector.sawDone}`);
  if (!collector.usage || !collector.sawDone) {
    failed = true;
    console.log('  PROBLEM: usage or [DONE] missing from the stream');
  }
} catch (err) {
  failed = true;
  console.log(`\nstreaming      FAILED: ${(err as Error).message}`);
}

console.log(failed ? '\nSome checks failed: fix the provider config before pointing traffic at it.' : '\nThe adapter works against this provider: add it to config/gateway.config.json (README: Adding a real provider).');
process.exit(failed ? 1 : 0);
