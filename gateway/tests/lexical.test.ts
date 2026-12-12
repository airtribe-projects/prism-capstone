import { describe, expect, it } from 'vitest';
import { cosine } from '../src/cache/embedder.js';
import { LexicalEmbedder, lexicalTokens } from '../src/cache/lexical.js';
import { isTimeSensitive, normalizePrompt } from '../src/cache/policy.js';

const e = new LexicalEmbedder();
const sim = async (a: string, b: string) => cosine(await e.embed(a), await e.embed(b));

describe('lexical embedder (offline substitute for a real model)', () => {
  it('paraphrased how-to questions are near-identical', async () => {
    expect(await sim('How do I reset my password on the dashboard?', 'What are the steps to reset my dashboard password?')).toBeGreaterThan(0.95);
  });

  it('same words, different intent stays below every seeded threshold (0.85 / 0.92)', async () => {
    expect(await sim('How do I reset my password on the dashboard?', 'How do I reset my two-factor authentication on the dashboard?')).toBeLessThan(0.8);
  });

  it('unrelated prompts are far apart', async () => {
    expect(await sim('How do I reset my password on the dashboard?', 'Explain how server-sent events work.')).toBeLessThan(0.3);
  });

  it('is deterministic and L2-normalised', async () => {
    const v = await e.embed('What is the refund policy for annual plans?');
    expect(v).toEqual(await e.embed('What is the refund policy for annual plans?'));
    expect(Math.sqrt(v.reduce((s, x) => s + x * x, 0))).toBeCloseTo(1, 3);
  });

  it('normalises plurals, synonyms and phrases', () => {
    expect(lexicalTokens('Can I get my money back for plans?')).toContain('refund');
    expect(lexicalTokens('2FA')).toEqual(lexicalTokens('two-factor authentication'));
  });
});

describe('cache policy', () => {
  it('flags time-sensitive prompts as uncacheable', () => {
    expect(isTimeSensitive('What is the current status of the payments service?')).toBe(true);
    expect(isTimeSensitive("What's the weather in Mumbai?")).toBe(true);
    expect(isTimeSensitive('What are the steps to reset my dashboard password?')).toBe(false);
  });
  it('normalises prompts for exact matching', () => {
    expect(normalizePrompt('  What  is X?? ')).toBe('what is x');
  });
});
