import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '../src/config.js';
import { createDb } from '../src/db/db.js';
import { createRuntime, type Runtime, type RuntimeOverrides } from '../src/runtime.js';
import { UpstreamError, type ProviderAdapter, type UpstreamCompletion, type UpstreamRequest, type UpstreamStream } from '../src/providers/types.js';

export const KEYS = {
  search: 'prism-sk-search-1a2b3c',
  research: 'prism-sk-research-4d5e6f',
  free: 'prism-sk-free-7g8h9i',
  budget: 'prism-sk-budget-demo-0j1k2l',
} as const;
export const ADMIN = { Authorization: 'Bearer prism-admin-demo' };

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const lastUser = (r: UpstreamRequest) => String([...r.messages].reverse().find((m) => m.role === 'user')?.content ?? '');
const enc = new TextEncoder();

export interface FakeBehavior {
  /** throw this on every call (chat and openStream) */
  fail?: () => UpstreamError | null;
  /** for streams: emit this many content chunks, then fail the stream mid-flight */
  breakStreamAfter?: number;
  /** for streams: emit this many content chunks then stall forever (idle timeout) */
  stallStreamAfter?: number;
  /** stream with no [DONE] and no error: connection just ends */
  endWithoutDone?: boolean;
  /** artificial delay (ms) before every chunk, to give a client time to disconnect */
  chunkDelayMs?: number;
}

/** In-process stand-in for an OpenAI-compatible provider: deterministic, scriptable, counts calls. */
export class FakeProvider implements ProviderAdapter {
  calls = 0;
  streamCalls = 0;
  aborted = 0;
  behavior: FakeBehavior = {};
  constructor(readonly name: string) {}

  private reply(req: UpstreamRequest): string {
    return `[${this.name}:${req.model}] answer to: ${lastUser(req)}`;
  }

  private usage(req: UpstreamRequest, text: string) {
    const prompt = req.messages.reduce((s, m) => s + words(String(m.content ?? '')), 0);
    const completion = words(text);
    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  }

  async chat(req: UpstreamRequest): Promise<UpstreamCompletion> {
    this.calls++;
    const f = this.behavior.fail?.();
    if (f) throw f;
    const text = this.reply(req);
    return {
      id: `chatcmpl-${this.name}-${this.calls}`,
      object: 'chat.completion',
      created: 1,
      model: req.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: this.usage(req, text),
    };
  }

  async openStream(req: UpstreamRequest): Promise<UpstreamStream> {
    this.streamCalls++;
    const f = this.behavior.fail?.();
    if (f) throw f;
    const text = this.reply(req);
    const parts = text.split(/(?<= )/);
    const usage = this.usage(req, text);
    const b = this.behavior;
    let i = 0;
    let stopped = false;
    const chunk = (delta: object, finish: string | null = null, extra: object = {}) =>
      enc.encode(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: req.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (stopped) return;
        if (b.chunkDelayMs) await new Promise((r) => setTimeout(r, b.chunkDelayMs));
        if (b.stallStreamAfter !== undefined && i >= b.stallStreamAfter) return new Promise<void>(() => undefined);
        if (b.breakStreamAfter !== undefined && i >= b.breakStreamAfter) {
          controller.error(new Error('connection reset by peer'));
          return;
        }
        if (i < parts.length) {
          controller.enqueue(chunk({ content: parts[i++] }));
          return;
        }
        if (i === parts.length) {
          i++;
          controller.enqueue(chunk({}, 'stop', { usage }));
          return;
        }
        if (!b.endWithoutDone) controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
      cancel: () => {
        stopped = true;
      },
    });
    return {
      body,
      abort: () => {
        this.aborted++;
        stopped = true;
      },
    };
  }
}

export interface Harness {
  rt: Runtime;
  url: string;
  alpha: FakeProvider;
  beta: FakeProvider;
  server: Server;
  post(body: unknown, key?: string, init?: { raw?: string; headers?: Record<string, string> }): Promise<{ status: number; headers: Headers; json: any; text: string }>;
  admin(path: string, init?: RequestInit): Promise<{ status: number; json: any }>;
  close(): Promise<void>;
}

/** Full gateway on an ephemeral port: real Express app, real database (PGlite in memory), fake providers. */
export async function startHarness(opts: { overrides?: RuntimeOverrides; env?: Record<string, string>; streamIdleMs?: number } = {}): Promise<Harness> {
  const alpha = new FakeProvider('alpha');
  const beta = new FakeProvider('beta');
  // TEST_DATABASE_URL=postgresql://… runs the whole suite against a real PostgreSQL (tables are dropped first)
  const databaseUrl = opts.env?.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? 'pglite://memory';
  if (!databaseUrl.startsWith('pglite')) {
    const db = await createDb(databaseUrl);
    await db.query('DROP TABLE IF EXISTS cache_entries, usage_monthly, request_log, virtual_keys CASCADE');
    await db.close();
  }
  const env = loadEnv({ DATABASE_URL: databaseUrl, LOG_REQUESTS: 'false', EMBEDDER: 'lexical', ...opts.env } as NodeJS.ProcessEnv);
  const rt = await createRuntime(env, {
    adapters: new Map<string, ProviderAdapter>([['alpha', alpha], ['beta', beta]]),
    executor: { sleep: async () => undefined, jitter: () => 1 }, // instant backoff in tests
    ...opts.overrides,
  });
  if (opts.streamIdleMs) for (const p of rt.config.providers) p.streamIdleTimeoutMs = opts.streamIdleMs;
  const server = await rt.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    rt, url, alpha, beta, server,
    async post(body, key = KEYS.research, init = {}) {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...init.headers },
        body: init.raw ?? JSON.stringify(body),
      });
      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch { json = undefined; }
      return { status: res.status, headers: res.headers, json, text };
    },
    async admin(path, init = {}) {
      const res = await fetch(`${url}${path}`, { ...init, headers: { ...ADMIN, 'content-type': 'application/json', ...(init.headers ?? {}) } });
      return { status: res.status, json: await res.json().catch(() => undefined) };
    },
    close: () => rt.close(),
  };
}

export const chat = (content: string, model = 'fast', extra: object = {}) => ({ model, messages: [{ role: 'user', content }], ...extra });

/** parse an SSE body into data payloads (objects, or the literal string [DONE]) */
export function parseSse(text: string): (any | '[DONE]')[] {
  return text
    .split(/\n\n+/)
    .map((e) => e.trim())
    .filter((e) => e.startsWith('data:'))
    .map((e) => {
      const p = e.slice(5).trim();
      return p === '[DONE]' ? '[DONE]' : JSON.parse(p);
    });
}

export const unavailable = () => new UpstreamError('unavailable', 'down', 503);
