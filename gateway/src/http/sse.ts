import type { Usage } from '../providers/types.js';

export const SSE_DONE = 'data: [DONE]\n\n';
export const sseData = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;

/**
 * Observes an upstream SSE byte stream WITHOUT altering or delaying it: the handler forwards every
 * raw chunk to the client immediately and feeds a copy here to learn the assembled text, the
 * provider-reported usage (final chunk) and whether the stream terminated cleanly with [DONE].
 */
export class SseCollector {
  private buffer = '';
  private readonly decoder = new TextDecoder();
  content = '';
  usage?: Usage;
  model?: string;
  id?: string;
  finishReason?: string | null;
  sawDone = false;
  upstreamError?: unknown;
  dataEvents = 0;

  feed(bytes: Uint8Array): void {
    this.buffer += this.decoder.decode(bytes, { stream: true });
    let idx: number;
    while ((idx = this.buffer.search(/\r?\n/)) !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(this.buffer[idx] === '\r' ? idx + 2 : idx + 1);
      this.handleLine(line);
    }
  }

  /** flush a trailing line that had no newline */
  end(): void {
    this.buffer += this.decoder.decode();
    if (this.buffer.trim()) this.handleLine(this.buffer);
    this.buffer = '';
  }

  private handleLine(line: string): void {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      this.sawDone = true;
      return;
    }
    let obj: any;
    try {
      obj = JSON.parse(payload);
    } catch {
      return; // ignore keep-alives / partial garbage; clean termination is judged by [DONE]
    }
    this.dataEvents++;
    if (obj?.error) this.upstreamError = obj.error;
    if (typeof obj?.id === 'string') this.id = obj.id;
    if (typeof obj?.model === 'string') this.model = obj.model;
    const choice = obj?.choices?.[0];
    if (typeof choice?.delta?.content === 'string') this.content += choice.delta.content;
    if (choice?.finish_reason) this.finishReason = choice.finish_reason;
    if (obj?.usage && typeof obj.usage.prompt_tokens === 'number') {
      this.usage = {
        prompt_tokens: obj.usage.prompt_tokens,
        completion_tokens: obj.usage.completion_tokens ?? 0,
        total_tokens: obj.usage.total_tokens ?? obj.usage.prompt_tokens + (obj.usage.completion_tokens ?? 0),
      };
    }
  }
}
