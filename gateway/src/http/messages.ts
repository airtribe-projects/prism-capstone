import { estimateTokens } from '../metering/cost.js';
import type { ChatMessage } from '../providers/types.js';

/** Plain text of a message; content may be a string or an array of OpenAI-style parts. */
export function contentText(message: ChatMessage): string {
  const c = message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((part) => (typeof part === 'string' ? part : typeof (part as any)?.text === 'string' ? (part as any).text : ''))
      .join(' ');
  }
  return '';
}

export function lastUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i;
  return -1;
}

export function lastUserText(messages: ChatMessage[]): string {
  const i = lastUserIndex(messages);
  return i === -1 ? '' : contentText(messages[i]);
}

/** Estimate used for admission control only; billing always uses provider-reported usage. */
export function estimatePromptTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(contentText(m)) + 4, 0);
}

/** Header values must be single-line printable ASCII. */
export function headerSafe(value: string, max = 200): string {
  return value.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Generation parameters forwarded upstream (and mixed into the cache key). Everything else is dropped. */
export const FORWARDED_PARAMS = [
  'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop',
  'presence_penalty', 'frequency_penalty', 'seed', 'response_format',
] as const;

export function pickParams(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of FORWARDED_PARAMS) if (field in body && body[field] !== undefined) out[field] = body[field];
  return out;
}
