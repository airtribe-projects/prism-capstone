import { readFileSync, existsSync } from 'node:fs';
import type { GatewayConfig } from '../config.js';
import type { DifficultyRouter } from './auto/types.js';

export interface EvalCase {
  id: string;
  expected_tier: string;
  note?: string;
  prompt: string;
}

export interface EvalResult {
  id: string;
  set: string;
  expected: string;
  routed: string;
  correct: boolean;
  score: number;
  reason: string;
  note?: string;
  prompt: string;
}

export interface EvalSummary {
  set: string;
  total: number;
  correct: number;
  accuracy: number;
  fastAsSmart: number; // wasted spend (easy prompt sent to the strong tier)
  smartAsFast: number; // quality risk (hard prompt sent to the cheap tier)
}

export function loadEvalSet(path: string): EvalCase[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as EvalCase);
}

/**
 * Runs the router over a labelled set. The router receives ONLY the prompt as a single user message:
 * `expected_tier` / `note` are used afterwards to score the decision and are never passed in.
 */
export async function runRoutingEval(
  router: DifficultyRouter,
  config: GatewayConfig,
  sets: { name: string; path: string }[],
): Promise<{ summaries: EvalSummary[]; results: EvalResult[] }> {
  const auto = config.auto;
  if (!auto) throw new Error('config has no auto-routing block');
  const results: EvalResult[] = [];
  const summaries: EvalSummary[] = [];
  for (const set of sets) {
    const cases = loadEvalSet(set.path);
    if (cases.length === 0) continue;
    const rows: EvalResult[] = [];
    for (const c of cases) {
      const decision = await router.classify([{ role: 'user', content: c.prompt }]);
      const routed = decision.difficulty === 'complex' ? auto.complex : auto.simple;
      rows.push({
        id: c.id, set: set.name, expected: c.expected_tier, routed, correct: routed === c.expected_tier,
        score: decision.score, reason: decision.reason, note: c.note, prompt: c.prompt,
      });
    }
    results.push(...rows);
    const correct = rows.filter((r) => r.correct).length;
    summaries.push({
      set: set.name,
      total: rows.length,
      correct,
      accuracy: correct / rows.length,
      fastAsSmart: rows.filter((r) => r.expected === auto.simple && r.routed === auto.complex).length,
      smartAsFast: rows.filter((r) => r.expected === auto.complex && r.routed === auto.simple).length,
    });
  }
  return { summaries, results };
}
