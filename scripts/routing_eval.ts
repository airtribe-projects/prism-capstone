/**
 * Grades the `auto` router against the labelled sets.
 *
 *   npm run eval:routing              heuristic router (what the gateway uses without a judge)
 *   npm run eval:routing -- --verbose also list every prompt, not just the misses
 *
 * `data/routing_eval.jsonl` is the pack's dev set; `data/routing_holdout.jsonl` is a separate set of
 * 40 prompts written BEFORE the classifier was tuned and never used to pick weights. The router only
 * receives the prompt text; `expected_tier` is read afterwards for scoring (see gateway/src/routing/eval.ts).
 */
import { resolve } from 'node:path';
import { loadGatewayConfig, loadPrices } from '../gateway/src/config.js';
import { HeuristicRouter } from '../gateway/src/routing/auto/classifier.js';
import { loadEvalSet, runRoutingEval } from '../gateway/src/routing/eval.js';

const verbose = process.argv.includes('--verbose');
const root = process.cwd();
const prices = loadPrices(resolve(root, 'data/model_pricing.json'));
const config = loadGatewayConfig(resolve(root, 'config/gateway.config.json'), prices);
const sets = [
  { name: 'dev (pack)', path: resolve(root, 'data/routing_eval.jsonl') },
  { name: 'hold-out', path: resolve(root, 'data/routing_holdout.jsonl') },
];

const { summaries, results } = await runRoutingEval(new HeuristicRouter(), config, sets);

for (const s of summaries) {
  console.log(`\n${s.set}: ${s.correct}/${s.total} correct = ${(s.accuracy * 100).toFixed(0)}%`);
  console.log(`  wasted spend (easy -> strong tier): ${s.fastAsSmart}   quality risk (hard -> cheap tier): ${s.smartAsFast}`);
  const rows = results.filter((r) => r.set === s.set && (verbose || !r.correct));
  for (const r of rows) {
    console.log(`  ${r.correct ? 'ok  ' : 'MISS'} ${r.id} expected=${r.expected} routed=${r.routed}  [${r.reason}]`);
    if (!r.correct) console.log(`       ${r.prompt.slice(0, 110)}${r.prompt.length > 110 ? '…' : ''}`);
  }
}

// Reference point: how well would "long prompt = hard" do? (the pack says ~60%)
for (const s of sets) {
  const cases = loadEvalSet(s.path);
  const ok = cases.filter((c) => (c.prompt.split(/\s+/).length > 30 ? 'smart' : 'fast') === c.expected_tier).length;
  console.log(`\nlength-only baseline on ${s.name}: ${ok}/${cases.length} = ${((ok / cases.length) * 100).toFixed(0)}%`);
}
