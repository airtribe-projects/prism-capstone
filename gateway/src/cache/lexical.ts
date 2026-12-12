import { l2normalize, type Embedder } from './embedder.js';

/**
 * Offline "embedding": a hashed bag of normalised content words.
 *
 * It exists so the gateway, the test-suite and the verify script work with zero downloads and zero
 * cost. It is NOT a semantic model: it understands paraphrase only through the normalisations below
 * (stop-words, light stemming, a small synonym table, "how-to" question forms). It cannot know that
 * two unrelated wordings mean the same thing, and it ignores word order and negation. For the demo and
 * for real traffic use EMBEDDER=transformers (or openai); `npm run probe:embeddings` prints the
 * similarity of the pack's example pairs for whichever embedder is configured so thresholds can be
 * tuned from measurements instead of guessed.
 */

const DIM = 1024;

const STOP = new Set(
  ('a an the and or but if then else of to in on at by for with from into onto over under about as is are was were be been being am do does did ' +
    'doing done have has had having i me my mine we us our you your yours he she it its they them their this that these those there here ' +
    'can could should would will shall may might must what which who whom whose when where why how please pls just also very really so too ' +
    'not no yes get got gets any some there than up out off again further once more most other such only own same s t ok okay hi hello hey thanks thank')
    .split(/\s+/),
);

/** "how do I …", "what are the steps to …" and friends all express the same intent: a how-to question. */
const HOWTO =
  /\b(how (?:do|can|could|should|would|to|does one)(?: i| we| you| one)?|what(?:'s| is| are) the (?:steps?|way|ways|process|procedure|method)(?: to| for| of| i need to)?|steps? (?:to|for|on)|ways? to|instructions? (?:to|for|on)|guide (?:to|for|on)|how-to)\b/g;

/** multi-word expressions collapsed to one canonical token before tokenising */
const PHRASES: [RegExp, string][] = [
  [/\b(?:two|2|multi)[\s-]?factor(?: authentication| auth)?\b|\b2fa\b|\bmfa\b/g, 'twofactor'],
  [/\bmoney back\b|\bget (?:a |my )?refund\b|\breimburs\w*\b/g, 'refund'],
  [/\blog[\s-]?in\b|\bsign[\s-]?in\b/g, 'login'],
  [/\blog[\s-]?out\b|\bsign[\s-]?out\b/g, 'logout'],
  [/\bpass[\s-]?(?:word|phrase|code)s?\b/g, 'password'],
  [/\be[\s-]?mail\b/g, 'email'],
];

/** single-word canonical forms (applied after stemming-independent lowercasing) */
const SYNONYMS: Record<string, string> = {
  bought: 'buy', purchase: 'buy', purchased: 'buy', buying: 'buy', paid: 'pay', paying: 'pay',
  price: 'cost', pricing: 'cost', fee: 'cost', fees: 'cost', charge: 'cost', charges: 'cost',
  erase: 'delete', remove: 'delete', removing: 'delete',
  terminate: 'cancel', unsubscribe: 'cancel',
  modify: 'change', update: 'change', edit: 'change', alter: 'change',
  fix: 'resolve', troubleshoot: 'resolve', repair: 'resolve',
  restore: 'recover', recovery: 'recover',
  username: 'user', userid: 'user',
  steps: 'step',
};

function stem(w: string): string {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (/(?:ch|sh|x|z)es$/.test(w) && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) return w.slice(0, -1);
  return w;
}

export function lexicalTokens(text: string): string[] {
  let t = ` ${text.toLowerCase()} `;
  t = t.replace(HOWTO, ' intenthowto ');
  for (const [re, canon] of PHRASES) t = t.replace(re, ` ${canon} `);
  const out: string[] = [];
  for (const raw of t.split(/[^a-z0-9]+/)) {
    if (!raw) continue;
    if (STOP.has(raw)) continue;
    const canon = SYNONYMS[raw] ?? raw;
    const s = SYNONYMS[canon] ?? stem(canon);
    if (s.length > 0 && !STOP.has(s)) out.push(s);
  }
  return out;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export class LexicalEmbedder implements Embedder {
  readonly name = 'lexical-v1';

  async embed(text: string): Promise<number[]> {
    const v = new Array<number>(DIM).fill(0);
    for (const tok of lexicalTokens(text)) {
      const h = fnv1a(tok);
      // signed feature hashing: collisions cancel in expectation instead of inflating similarity
      v[h % DIM] += (h & 0x80000000) === 0 ? 1 : -1;
    }
    return l2normalize(v).map((x) => Math.round(x * 1e5) / 1e5);
  }
}
