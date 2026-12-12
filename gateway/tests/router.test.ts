import { describe, expect, it } from 'vitest';
import { HeuristicRouter, extractInstruction } from '../src/routing/auto/classifier.js';
import { loadEvalSet } from '../src/routing/eval.js';

const router = new HeuristicRouter();
const tier = async (prompt: string) => (await router.classify([{ role: 'user', content: prompt }])).difficulty;

async function accuracy(path: string) {
  const cases = loadEvalSet(path);
  let ok = 0;
  for (const c of cases) if ((await tier(c.prompt)) === (c.expected_tier === 'smart' ? 'complex' : 'simple')) ok++;
  return { ok, total: cases.length, acc: ok / cases.length };
}

describe('auto router', () => {
  it('scores >= 80% on the pack dev set', async () => {
    const r = await accuracy('data/routing_eval.jsonl');
    expect(r.total).toBe(20);
    expect(r.acc).toBeGreaterThanOrEqual(0.8);
  });

  it('holds up on a separate hold-out set (>= 80%)', async () => {
    const r = await accuracy('data/routing_holdout.jsonl');
    expect(r.total).toBe(40);
    expect(r.acc).toBeGreaterThanOrEqual(0.8);
  });

  it('is not fooled by length: long trivial input is simple, short proof is complex', async () => {
    const payload = Array.from({ length: 60 }, (_, i) => `Row ${i}: value ${i * 3}`).join('; ');
    expect(await tier(`Here is a table. ${payload}. What is the value in Row 7?`)).toBe('simple');
    expect(await tier('Prove that the square root of 2 is irrational.')).toBe('complex');
  });

  it('ignores hard-sounding words that only appear inside a quoted payload', async () => {
    expect(await tier(`Translate this to French: 'Please design a distributed consensus protocol and prove it is correct under partition.'`)).toBe('simple');
  });

  it('returns a human-readable reason', async () => {
    const d = await router.classify([{ role: 'user', content: 'Design a multi-tenant billing schema and explain the trade-offs.' }]);
    expect(d.difficulty).toBe('complex');
    expect(d.reason).toMatch(/score/);
  });

  it('extractInstruction keeps first + last sentences of long prompts', () => {
    const t = 'Summarize this. ' + 'Filler sentence. '.repeat(10) + 'Why is it slow? Fix it.';
    const out = extractInstruction(t);
    expect(out).toContain('Summarize this.');
    expect(out).toContain('Why is it slow?');
    expect(out).not.toContain('Filler sentence. Filler sentence. Filler');
  });
});
