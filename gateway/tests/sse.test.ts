import { describe, expect, it } from 'vitest';
import { SseCollector } from '../src/http/sse.js';

const enc = (s: string) => new TextEncoder().encode(s);
const chunk = (content: string, extra: object = {}) =>
  `data: ${JSON.stringify({ id: 'c1', model: 'alpha-small', choices: [{ index: 0, delta: { content }, finish_reason: null }], ...extra })}\n\n`;

describe('SseCollector', () => {
  it('assembles content, usage and clean termination', () => {
    const c = new SseCollector();
    c.feed(enc(chunk('Hello ') + chunk('world')));
    c.feed(enc(`data: ${JSON.stringify({ id: 'c1', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`));
    c.feed(enc('data: [DONE]\n\n'));
    c.end();
    expect(c.content).toBe('Hello world');
    expect(c.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    expect(c.finishReason).toBe('stop');
    expect(c.sawDone).toBe(true);
    expect(c.upstreamError).toBeUndefined();
  });

  it('handles events split across arbitrary byte boundaries (and multi-byte characters)', () => {
    const raw = enc(chunk('héllo ✓') + 'data: [DONE]\n\n');
    const c = new SseCollector();
    for (let i = 0; i < raw.length; i += 3) c.feed(raw.slice(i, i + 3));
    c.end();
    expect(c.content).toBe('héllo ✓');
    expect(c.sawDone).toBe(true);
  });

  it('detects a stream that ended without [DONE]', () => {
    const c = new SseCollector();
    c.feed(enc(chunk('partial')));
    c.end();
    expect(c.sawDone).toBe(false);
    expect(c.content).toBe('partial');
  });

  it('surfaces in-band error events and tolerates CRLF + comments', () => {
    const c = new SseCollector();
    c.feed(enc(': keep-alive\r\n\r\n'));
    c.feed(enc('data: {"error":{"message":"boom"}}\r\n\r\n'));
    c.end();
    expect(c.upstreamError).toEqual({ message: 'boom' });
  });
});
