/** Provider integration contract. Everything upstream sits behind `ProviderAdapter` so tests (and the
 *  mock providers) can be swapped in without touching routing, metering or caching code. */

export interface ChatMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

export interface UpstreamRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  [key: string]: unknown;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface UpstreamCompletion {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: { index?: number; message: { role: string; content: string | null }; finish_reason?: string | null }[];
  usage?: Usage;
  [key: string]: unknown;
}

export interface UpstreamStream {
  body: ReadableStream<Uint8Array>;
  /** cancel the upstream connection (client went away / idle timeout) */
  abort(): void;
}

export interface ProviderAdapter {
  readonly name: string;
  chat(req: UpstreamRequest): Promise<UpstreamCompletion>;
  /** Resolves as soon as the upstream has accepted the request and started responding (HTTP 200). */
  openStream(req: UpstreamRequest): Promise<UpstreamStream>;
}

export type UpstreamFailureKind =
  | 'timeout' // no/slow response: fail over right away, do not retry on the same provider
  | 'network' // connection refused/reset: transient, retry with backoff
  | 'server_error' // 500/502/504: transient, retry with backoff
  | 'unavailable' // 503 / 429: provider down or rate-limiting us: fail over right away
  | 'misconfigured' // 401/403/404 from the provider: skip this provider
  | 'malformed' // 2xx but unusable body: transient, retry
  | 'client_error'; // 400/422: the request itself is bad; never retried or failed over

export class UpstreamError extends Error {
  constructor(
    public readonly kind: UpstreamFailureKind,
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }

  /** worth another attempt against the SAME provider (after backoff) */
  get retryable(): boolean {
    return this.kind === 'network' || this.kind === 'server_error' || this.kind === 'malformed';
  }

  /** counts toward provider health / circuit breaker (a bad request is not the provider's fault) */
  get countsAgainstHealth(): boolean {
    return this.kind !== 'client_error';
  }
}
