/**
 * Measures how the configured embedder scores the pack's cache example pairs, so the similarity
 * thresholds in data/seed_keys.json can be chosen from evidence.
 *
 *   npm run probe:embeddings                              lexical (offline default)
 *   EMBEDDER=transformers npm run probe:embeddings        local MiniLM (needs: npm i @huggingface/transformers)
 *   EMBEDDER=openai EMBEDDINGS_BASE_URL=https://api.openai.com/v1 EMBEDDINGS_API_KEY=sk-... npm run probe:embeddings
 *
 * Reading the output: pairs that SHOULD hit need a similarity above the threshold; the near-miss and the
 * unrelated prompt need to stay below it. The tool prints the gap and a suggested threshold (midpoint).
 */
import { loadEnv } from '../gateway/src/config.js';
import { cosine, createEmbedder } from '../gateway/src/cache/embedder.js';

try {
  process.loadEnvFile('.env');
} catch {
  /* optional */
}

const env = loadEnv();
const embedder = createEmbedder(env);
const P = {
  a1: 'How do I reset my password on the dashboard?',
  a2: 'What are the steps to reset my dashboard password?',
  a3: 'How do I reset my two-factor authentication on the dashboard?',
  b1: 'What is the refund policy for annual plans?',
  b2: 'If I bought an annual plan, can I get my money back?',
  unrelated: 'Explain how server-sent events work.',
};

console.log(`embedder: ${embedder.name}`);
if (embedder.warmup) {
  console.log('loading model (first run downloads it, this can take a minute)…');
  await embedder.warmup();
}
const v: Record<string, number[]> = {};
for (const [k, text] of Object.entries(P)) v[k] = await embedder.embed(text);
const sim = (x: string, y: string) => cosine(v[x], v[y]);

const rows: [string, string, string, number][] = [
  ['pair A (paraphrase)', 'a1', 'a2', sim('a1', 'a2')],
  ['pair B (paraphrase)', 'b1', 'b2', sim('b1', 'b2')],
  ['near-miss (A1 vs A3)', 'a1', 'a3', sim('a1', 'a3')],
  ['near-miss (A2 vs A3)', 'a2', 'a3', sim('a2', 'a3')],
  ['unrelated (A1 vs SSE)', 'a1', 'unrelated', sim('a1', 'unrelated')],
  ['unrelated (B1 vs A1)', 'b1', 'a1', sim('b1', 'a1')],
];
console.log('\n  pair                      similarity  expected');
for (const [label, , , s] of rows) {
  const expected = label.startsWith('pair') ? 'HIT ' : 'MISS';
  console.log(`  ${label.padEnd(24)}  ${s.toFixed(4)}      ${expected}`);
}

const hits = [sim('a1', 'a2'), sim('b1', 'b2')];
const misses = [sim('a1', 'a3'), sim('a2', 'a3'), sim('a1', 'unrelated'), sim('b1', 'a1')];
const worstMiss = Math.max(...misses);
const weakestHitA = hits[0];
console.log(`\n  highest similarity that must MISS : ${worstMiss.toFixed(4)}`);
console.log(`  pair A (must hit)                 : ${weakestHitA.toFixed(4)}`);
if (weakestHitA > worstMiss) {
  const mid = (worstMiss + weakestHitA) / 2;
  console.log(`  gap = ${(weakestHitA - worstMiss).toFixed(4)}  ->  a threshold around ${mid.toFixed(2)} separates them`);
  console.log(`  suggestion: strict key ≈ ${(worstMiss + (weakestHitA - worstMiss) * 0.75).toFixed(2)}, looser key ≈ ${(worstMiss + (weakestHitA - worstMiss) * 0.4).toFixed(2)} (always keep thresholds above the worst must-miss similarity)`);
  console.log('  Edit similarity_threshold in data/seed_keys.json (seed upserts update existing keys on restart).');
} else {
  console.log('  WARNING: pair A does not separate from the misses with this embedder; no threshold works. Try a better model.');
}
if (hits[1] < worstMiss) console.log('  note: pair B scores below a must-miss pair; that pair is expected to be soft (see the pack FAQ).');
