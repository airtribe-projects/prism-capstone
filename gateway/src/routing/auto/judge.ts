import { contentText, lastUserIndex } from '../../http/messages.js';
import type { ChatMessage } from '../../providers/types.js';
import { HeuristicRouter } from './classifier.js';
import type { DifficultyRouter, RouteDecision } from './types.js';

export interface JudgeConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** only scores in [low, high) are "uncertain" and worth a judge call */
  band: [number, number];
}

const SYSTEM =
  'You classify how difficult a user request is for an AI assistant. Answer with exactly one word: ' +
  '"simple" (look-up, conversion, extraction, rewrite, short factual answer) or ' +
  '"complex" (multi-step reasoning, proofs, design, trade-off analysis, planning, non-trivial code or debugging). ' +
  'Judge the TASK, not the length of any pasted text.';

/**
 * Optional second opinion for borderline prompts. The heuristic decides alone when it is confident;
 * only scores inside the uncertain band are sent to a small model (a cost the operator opts into with
 * ROUTER_JUDGE_BASE_URL). Any judge failure (timeout, HTTP error, unparsable answer) silently falls
 * back to the heuristic, so routing never becomes a new point of failure.
 */
export class JudgedRouter implements DifficultyRouter {
  constructor(
    private readonly heuristic: HeuristicRouter,
    private readonly cfg: JudgeConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async classify(messages: ChatMessage[]): Promise<RouteDecision> {
    const base = this.heuristic.classifySync(messages);
    if (base.score < this.cfg.band[0] || base.score >= this.cfg.band[1]) return base;
    const idx = lastUserIndex(messages);
    const prompt = idx === -1 ? '' : contentText(messages[idx]).slice(0, 4000);
    try {
      const res = await this.fetchImpl(`${this.cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}) },
        body: JSON.stringify({
          model: this.cfg.model,
          temperature: 0,
          max_tokens: 3,
          messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
      if (!res.ok) throw new Error(`judge HTTP ${res.status}`);
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const answer = json.choices?.[0]?.message?.content?.toLowerCase() ?? '';
      const difficulty = answer.includes('complex') ? 'complex' : answer.includes('simple') ? 'simple' : null;
      if (!difficulty) throw new Error('unparsable judge answer');
      return { difficulty, score: base.score, method: 'judge', reason: `judge says ${difficulty} (heuristic score ${base.score} was uncertain)` };
    } catch (err) {
      return { ...base, reason: `${base.reason}; judge unavailable (${(err as Error).message})` };
    }
  }
}
