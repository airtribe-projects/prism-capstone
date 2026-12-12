import { contentText, lastUserIndex } from '../../http/messages.js';
import type { ChatMessage } from '../../providers/types.js';
import type { DifficultyRouter, RouteDecision } from './types.js';

/**
 * Heuristic difficulty scorer for the `auto` model.
 *
 * Why not "long prompt = hard"? Length alone scores ~60% on the pack's eval set because of the traps:
 * a long log file with a trivial question is easy, and "Prove that sqrt(2) is irrational." is short
 * but hard. Difficulty lives in WHAT IS BEING ASKED, not in how much text comes with it, so the scorer:
 *
 *   1. strips long quoted spans (pasted emails, reviews, logs in quotes) so payload words do not count,
 *   2. looks only at the instruction sentences (first + last two sentences of what remains),
 *   3. adds points for task verbs that need reasoning (prove, design, compare, estimate, migrate…),
 *      reasoning cues ("show your reasoning", "give three", "most likely causes"), and expert vocabulary,
 *   4. subtracts points for mechanical tasks (convert, translate, extract, fix a typo, simple look-ups),
 *   5. routes to the strong tier when score >= SMART_THRESHOLD.
 *
 * It never sees labels: the eval harness passes only the messages. Weights are hand-set (documented in
 * docs/DESIGN_DECISIONS.md) and the accuracy is measured on a dev set AND a separate hold-out set.
 */

export const SMART_THRESHOLD = 2;

interface Rule {
  name: string;
  re: RegExp;
  weight: number;
}

const HARD_VERBS: Rule[] = [
  { name: 'proof', re: /\b(prove|disprove|show that|demonstrate that)\b/, weight: 2 },
  { name: 'derive', re: /\bderive\b/, weight: 2 },
  { name: 'estimate', re: /\bestimate\b/, weight: 2 },
  { name: 'design', re: /\b(design|architect)\b/, weight: 2 },
  { name: 'compare', re: /\b(compare|contrast|versus|\bvs\.?)\b/, weight: 2 },
  { name: 'evaluate', re: /\b(evaluate|assess|critique|critically)\b/, weight: 2 },
  { name: 'recommend', re: /\b(recommend|justify|justification)\b/, weight: 2 },
  { name: 'trade-offs', re: /\btrade-?offs?\b/, weight: 1.5 },
  { name: 'migration', re: /\b(migrat(e|ion|ing)|cutover)\b/, weight: 2 },
  { name: 'rollback', re: /\b(roll ?back|roll back)\b/, weight: 2 },
  { name: 'plan', re: /\b(draft|create|write|make|plan)\b.{0,40}\b(plan|roadmap|strategy|rollout)\b|\bplan (a|the|for)\b/, weight: 2 },
  { name: 'diagnose', re: /\b(diagnos(e|is)|root[- ]cause|debug)\b/, weight: 2 },
  { name: 'optimize', re: /\b(optimi[sz]e|refactor)\b/, weight: 1.5 },
  { name: 'analyze', re: /\banaly[sz]e\b/, weight: 1.5 },
  { name: 'write-code', re: /\b(write|implement|code|build|create)\b.{0,40}\b(function|program|script|algorithm|class|query|api|service)\b/, weight: 2 },
  { name: 'how-would-you', re: /\bhow (would|should|could) (you|we)\b/, weight: 1 },
];

const REASONING_CUES: Rule[] = [
  { name: 'show-reasoning', re: /\b(show|explain|walk through|outline) (your|the|its|their) (reasoning|assumptions|thinking|logic|steps)\b|\bstep[- ]by[- ]step\b/, weight: 1.5 },
  { name: 'explain-why-how', re: /\bexplain (why|how|what)\b|\bwhy (can|does|do|would|might|should|is|are)\b|\bwhat (breaks|happens (if|when)|could explain|would happen)\b/, weight: 1.5 },
  { name: 'enumerate-mechanisms', re: /\b(give|list|name|provide) (me )?(two|three|four|five|several|a few|some)\b.{0,30}\b(reason|cause|mechanism|example|way|option|approach|failure)/, weight: 1.5 },
  { name: 'ranked-causes', re: /\b(most )?likely causes\b|\bin order of (likelihood|probability|importance)\b|\branked by\b/, weight: 1.5 },
  { name: 'concrete-example', re: /\bconcrete (example|anomaly|scenario|case)\b|\bcounter-?example\b/, weight: 1.5 },
  { name: 'discuss', re: /\b(discuss|consider|weigh|pros and cons|failure modes?)\b/, weight: 1 },
  { name: 'describe-when', re: /\bwhen (would|should) you (avoid|use|prefer)\b|\bwhat would you change\b/, weight: 1 },
];

/** generic engineering/maths vocabulary: each distinct hit +1, capped */
const EXPERTISE = new RegExp(
  '\\b(' +
    [
      'distributed', 'consistency', 'consensus', 'quorum', 'partition(?:s|ing)?', 'replica(?:s|tion|ted|ting)?', 'shard(?:s|ing|ed)?',
      'p(?:50|90|95|99)', 'latency', 'throughput', 'schema', 'multi-?tenant', 'ledger', 'event[- ]sourcing', 'crdt', 'saga',
      'idempoten\\w+', 'exactly-once', 'at-least-once', 'fsync', 'write-ahead', 'wal', 'kubernetes', 'concurren\\w+', 'deadlock',
      'o\\(', 'complexity', 'algorithm', 'heap', 'graph', 'zero-downtime', 'monolith', 'microservices?', 'transaction(?:s|al)?',
      'isolation level', 'raft', 'paxos', 'invariant', 'amortized', 'asymptotic', 'eigen\\w*', 'theorem', 'lemma', 'bayes\\w*',
      'oom\\w*', 'backpressure', 'tail latency', 'cache invalidation', 'linearizab\\w+', 'serializab\\w+',
    ].join('|') +
    ')',
  'g',
);

const EASY: Rule[] = [
  { name: 'convert', re: /\b(convert|translate|transliterate|capitali[sz]e|alphabeti[sz]e)\b/, weight: -2 },
  { name: 'extract', re: /\b(extract|pull out|find the)\b/, weight: -2 },
  { name: 'rewrite', re: /\b(rewrite|rephrase|paraphrase|proofread|fix the (grammar|spelling|typo))\b|\btypo\b/, weight: -2 },
  { name: 'one-liner', re: /\b(one-line|one line|single sentence|two-sentence|one sentence)\b/, weight: -2 },
  { name: 'lookup', re: /\b(capital of|who wrote|who invented|what year|stand for|plural of|synonym for|antonym of|how many days)\b|\bwhat does .{1,40} mean\b|\bdefinition of\b/, weight: -2 },
  { name: 'tiny-arith', re: /\bis \d+ (a |an )?(divisible|prime|even|odd|multiple)\b|\bwhat is \d+\s*[-+*/x]\s*\d+/, weight: -2 },
  { name: 'listing', re: /\b(list|name) (the )?(days|months|weekdays|colou?rs|planets|countries|capitals|primary)\b|\bname (three|two|some)\b|\bbullet list\b|\bturn this into\b/, weight: -2 },
  { name: 'sentiment', re: /\b(sentiment|positive or negative|true or false|yes or no)\b/, weight: -1.5 },
];

const WH_SHORT = /^(what|who|when|where|which|how many|how much|is|are|does|do|did|can)\b/;

export interface ScoreResult {
  score: number;
  signals: string[];
  focus: string;
}

/** drop long quoted payloads, then keep the instruction: first sentence + last two sentences */
export function extractInstruction(text: string): string {
  let t = text.replace(/```[\s\S]*?```/g, ' <code> ');
  t = t.replace(/(["'“‘])([^"'“”‘’]{25,})(["'”’])/g, ' <quoted> ');
  const sentences = t.split(/(?<=[.?!])\s+(?=[A-Z0-9'"“<])/).map((s) => s.trim()).filter(Boolean);
  if (sentences.length <= 3) return sentences.join(' ');
  return [sentences[0], ...sentences.slice(-2)].join(' ');
}

export function scorePrompt(text: string, userTurns = 1): ScoreResult {
  const focus = extractInstruction(text);
  const lower = focus.toLowerCase();
  const signals: string[] = [];
  let score = 0;

  let hard = 0;
  for (const r of HARD_VERBS) {
    if (r.re.test(lower)) {
      hard += r.weight;
      signals.push(`${r.name} +${r.weight}`);
    }
  }
  score += Math.min(hard, 5);

  let reasoning = 0;
  for (const r of REASONING_CUES) {
    if (r.re.test(lower)) {
      reasoning += r.weight;
      signals.push(`${r.name} +${r.weight}`);
    }
  }
  score += Math.min(reasoning, 3);

  const terms = new Set(lower.match(EXPERTISE) ?? []);
  if (terms.size > 0) {
    const pts = Math.min(terms.size, 3);
    score += pts;
    signals.push(`expert-terms(${[...terms].slice(0, 3).join(',')}) +${pts}`);
  }

  let easy = 0;
  for (const r of EASY) {
    if (r.re.test(lower)) {
      easy += r.weight;
      signals.push(`${r.name} ${r.weight}`);
    }
  }
  score += Math.max(easy, -4);

  // short plain question with nothing hard in it
  const words = lower.split(/\s+/).filter(Boolean);
  const lastSentence = (focus.split(/(?<=[.?!])\s+/).pop() ?? focus).toLowerCase().trim();
  const lastWords = lastSentence.split(/\s+/).length;
  if (score <= 1 && WH_SHORT.test(lastSentence) && lastWords <= 14) {
    score -= 1.5;
    signals.push('short-question -1.5');
  }

  // mild length prior: more instruction text usually means a more involved task (deliberately weak)
  if (words.length > 40) {
    score += 0.5;
    signals.push('long-instruction +0.5');
  }
  if (userTurns > 1) {
    score += 0.5;
    signals.push('multi-turn +0.5');
  }
  return { score: Math.round(score * 10) / 10, signals, focus };
}

export class HeuristicRouter implements DifficultyRouter {
  async classify(messages: ChatMessage[]): Promise<RouteDecision> {
    return this.classifySync(messages);
  }

  classifySync(messages: ChatMessage[]): RouteDecision {
    const idx = lastUserIndex(messages);
    const text = idx === -1 ? '' : contentText(messages[idx]);
    const userTurns = messages.filter((m) => m.role === 'user').length;
    const { score, signals } = scorePrompt(text, userTurns);
    const difficulty = score >= SMART_THRESHOLD ? 'complex' : 'simple';
    const why = signals.length ? signals.slice(0, 4).join(', ') : 'no difficulty signals';
    return {
      difficulty,
      score,
      method: 'heuristic',
      reason: `score ${score} ${difficulty === 'complex' ? '>=' : '<'} ${SMART_THRESHOLD} (${why})`,
    };
  }
}
