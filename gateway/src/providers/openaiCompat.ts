import type { ResolvedProvider } from '../config.js';
import {
  UpstreamError,
  type ProviderAdapter,
  type UpstreamCompletion,
  type UpstreamRequest,
  type UpstreamStream,
} from './types.js';

type FetchFn = typeof fetch;

/**
 * Adapter for any OpenAI-compatible HTTP API (the bundled mock providers, OpenAI, Groq, Gemini's
 * OpenAI endpoint, Ollama, ...). Provider credentials live only here: they are never logged, never
 * returned to callers, and never included in error messages.
 *
 * Timeouts: non-streaming calls have ONE deadline covering connect + full body. Streaming calls
 * have a time-to-first-byte deadline here; the idle-gap deadline between chunks is enforced by the
 * stream pump in the chat handler.
 */
export class OpenAICompatAdapter implements ProviderAdapter {
  readonly name: string;

  constructor(
    private readonly cfg: ResolvedProvider,
    private readonly fetchImpl: FetchFn = fetch,
  ) {
    this.name = cfg.name;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) h.Authorization = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  async chat(req: UpstreamRequest): Promise<UpstreamCompletion> {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, this.cfg.timeoutMs);
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ ...req, stream: false }),
          signal: ctrl.signal,
        });
      } catch (err) {
        throw this.mapFetchError(err, timedOut);
      }
      if (!res.ok) throw await this.httpError(res);

      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        throw this.mapFetchError(err, timedOut);
      }
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        throw new UpstreamError('malformed', `${this.name} returned a non-JSON response body`, res.status);
      }
      if (!json || !Array.isArray(json.choices) || json.choices.length === 0 || !json.choices[0]?.message) {
        throw new UpstreamError('malformed', `${this.name} returned a response without choices`, res.status);
      }
      return json as UpstreamCompletion;
    } finally {
      clearTimeout(timer);
    }
  }

  async openStream(req: UpstreamRequest): Promise<UpstreamStream> {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, this.cfg.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        // include_usage makes real OpenAI-compatible providers report token usage in the final chunk
        body: JSON.stringify({ ...req, stream: true, stream_options: { include_usage: true } }),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw this.mapFetchError(err, timedOut);
    }
    clearTimeout(timer); // headers received: the TTFB deadline is met
    if (!res.ok) throw await this.httpError(res);
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.body || !contentType.includes('text/event-stream')) {
      ctrl.abort();
      throw new UpstreamError('malformed', `${this.name} did not return an event stream`, res.status);
    }
    return { body: res.body, abort: () => ctrl.abort() };
  }

  private mapFetchError(err: unknown, timedOut: boolean): UpstreamError {
    if (timedOut) return new UpstreamError('timeout', `${this.name} did not respond within ${this.cfg.timeoutMs}ms`);
    const cause = (err as any)?.cause?.code ?? (err as any)?.code;
    return new UpstreamError('network', `${this.name} connection failed${cause ? ` (${cause})` : ''}`);
  }

  private async httpError(res: Response): Promise<UpstreamError> {
    let detail = '';
    try {
      const text = (await res.text()).slice(0, 400);
      try {
        detail = JSON.parse(text)?.error?.message ?? text;
      } catch {
        detail = text;
      }
    } catch {
      /* body unreadable: status alone is enough */
    }
    const status = res.status;
    const message = `${this.name} responded ${status}${detail ? `: ${detail}` : ''}`;
    const retryAfter = Number(res.headers.get('retry-after'));
    const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined;
    if (status === 400 || status === 422) return new UpstreamError('client_error', message, status);
    if (status === 429 || status === 503) return new UpstreamError('unavailable', message, status, retryAfterMs);
    if (status === 401 || status === 403 || status === 404) return new UpstreamError('misconfigured', message, status);
    if (status >= 500) return new UpstreamError('server_error', message, status);
    return new UpstreamError('misconfigured', message, status);
  }
}
