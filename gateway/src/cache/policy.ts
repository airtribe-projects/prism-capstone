/**
 * What may and may not be cached.
 *
 * A cached answer is only correct if the question has a stable answer. "What is the current status of
 * the payments service?" is true now and false in five minutes, so serving yesterday's answer would be
 * a wrong answer delivered fast. Time-sensitive prompts are therefore never read from or written to
 * the cache (the log shows `bypass_uncacheable`). The check is deliberately conservative: a false
 * positive only costs a cache miss, a false negative serves stale data.
 */
const TIME_SENSITIVE = new RegExp(
  '\\b(' +
    [
      'current(?:ly)?', 'right now', 'now', 'today', 'tonight', 'tomorrow', 'yesterday', 'latest', 'live', 'real[- ]?time',
      'as of', 'breaking', 'this (?:morning|afternoon|evening|week|month|year)', 'up[- ]to[- ]date', 'recent(?:ly)?',
      'just now', 'at the moment', 'at present', 'ongoing', 'weather', 'stock price', 'exchange rate', 'score of', 'outage',
    ].join('|') +
    ')\\b',
  'i',
);

export function isTimeSensitive(text: string): boolean {
  return TIME_SENSITIVE.test(text);
}

/** canonical form used for the exact-match fast path and for the conversation scope hash */
export function normalizePrompt(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[\s?!.]+$/g, '').trim();
}
