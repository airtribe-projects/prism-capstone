import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { KeyRegistry, KeyRecord } from '../auth/keys.js';
import type { SemanticCache, CachePlan } from '../cache/semanticCache.js';
import { providerForModel, type GatewayConfig } from '../config.js';
import type { CacheState, LogEntry, RequestStatus, Store } from '../db/store.js';
import { BudgetLedger, type Reservation } from '../limits/budget.js';
import type { SlidingTokenLimiter, SlidingWindowLimiter } from '../limits/rateLimiter.js';
import { estimateTokens, formatUsd, type PriceTable } from '../metering/cost.js';
import type { UpstreamCompletion, UpstreamRequest, UpstreamStream, Usage } from '../providers/types.js';
import type { DifficultyRouter, RouteDecision } from '../routing/auto/types.js';
import { ExecutionFailure, type ExecResult, type Executor, type Target } from '../routing/executor.js';
import type { EventSink } from '../analytics/mongoSink.js';
import { Errors, GatewayError } from './errors.js';
import { estimatePromptTokens, headerSafe, pickParams } from './messages.js';
import { SSE_DONE, SseCollector, sseData } from './sse.js';

export interface ChatDeps {
  config: GatewayConfig;
  prices: PriceTable;
  keys: KeyRegistry;
  store: Store;
  limiter: SlidingWindowLimiter;
  tokenLimiter: SlidingTokenLimiter;
  budget: BudgetLedger;
  executor: Executor;
  router: DifficultyRouter;
  cache: SemanticCache | null;
  logRequests?: boolean;
  /** optional analytics mirror (fire-and-forget; never affects the request) */
  sink?: EventSink | null;
  now?: () => Date;
}

const messageSchema = z
  .object({
    role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
    content: z.union([z.string(), z.array(z.any()), z.null()]),
  })
  .passthrough();

const bodySchema = z
  .object({
    model: z.string({ required_error: "'model' is required" }).min(1, "'model' is required"),
    messages: z.array(messageSchema, { required_error: "'messages' is required" }).min(1, "'messages' must be a non-empty array"),
    stream: z.boolean().optional(),
    n: z.number().int().optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
  })
  .passthrough();

type Body = z.infer<typeof bodySchema>;

interface Trace {
  requestId: string;
  started: number;
  key: KeyRecord | null;
  requestedModel: string | null;
  stream: boolean;
  provider: string | null;
  model: string | null;
  status: RequestStatus;
  httpStatus: number;
  promptTokens: number;
  completionTokens: number;
  costNano: number;
  savedNano: number;
  cache: 'hit' | 'miss';
  cacheState: CacheState | null;
  cacheSimilarity: number | null;
  fallback: boolean;
  routeReason: string | null;
  routedTier: string | null;
  retries: number;
  upstreamMs: number | null;
  errorCode: string | null;
}

type Resolution = { kind: 'alias'; alias: string } | { kind: 'auto' } | { kind: 'model'; model: string };

export class ChatHandler {
  constructor(private readonly deps: ChatDeps) {}

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  async handle(req: Request, res: Response): Promise<void> {
    const { deps } = this;
    const trace: Trace = {
      requestId: `req_${randomBytes(8).toString('hex')}`,
      started: performance.now(),
      key: null, requestedModel: null, stream: false, provider: null, model: null,
      status: 'ok', httpStatus: 200, promptTokens: 0, completionTokens: 0, costNano: 0, savedNano: 0,
      cache: 'miss', cacheState: null, cacheSimilarity: null, fallback: false,
      routeReason: null, routedTier: null, retries: 0, upstreamMs: null, errorCode: null,
    };
    res.setHeader('x-prism-request-id', trace.requestId);

    let reservation: Reservation | null = null;
    let settled = false;
    const settle = (nano: number) => {
      if (reservation && !settled) {
        settled = true;
        deps.budget.settle(reservation, nano);
      }
    };

    try {
      /* 1. authenticate ------------------------------------------------ */
      const auth = deps.keys.authenticate(req.header('authorization'));
      if (!auth.ok) {
        throw auth.reason === 'missing' ? Errors.missingKey() : auth.reason === 'disabled' ? Errors.disabledKey() : Errors.invalidKey();
      }
      const key = auth.key;
      trace.key = key;

      /* 2. parse + validate -------------------------------------------- */
      const body = this.parseBody(req);
      trace.requestedModel = body.model;
      trace.stream = body.stream === true;

      /* 3. resolve model / alias --------------------------------------- */
      const resolution = this.resolve(body.model);

      /* 4. allowlist ---------------------------------------------------- */
      if (!key.allowlist.includes(body.model)) throw Errors.modelNotAllowed(body.model);

      /* 5. rate limits (race-safe, in-memory sliding window) ------------ */
      const promptEstimate = estimatePromptTokens(body.messages as any);
      const rl = deps.limiter.tryAcquire(String(key.id), key.requestsPerMinute, this.now().getTime());
      if (!rl.ok) throw Errors.rateLimited(key.requestsPerMinute, rl.retryAfterMs);
      let tpmEntry: { tokens: number } | undefined;
      if (key.tokensPerMinute) {
        const tpm = deps.tokenLimiter.tryAcquire(
          String(key.id), key.tokensPerMinute, promptEstimate + (body.max_tokens ?? body.max_completion_tokens ?? 0), this.now().getTime(),
        );
        if (!tpm.ok) throw Errors.tokenRateLimited(key.tokensPerMinute, tpm.retryAfterMs);
        tpmEntry = tpm.entry;
      }

      /* 6. budget admission (atomic check + input-cost reservation) ----- */
      const estimateModel = this.estimateModel(resolution);
      reservation = deps.budget.admit(
        key.id, key.monthlyBudgetNano, deps.prices.estimateInputCost(estimateModel, promptEstimate), this.now(),
      );
      if (!reservation) throw Errors.budgetExceeded(formatUsd(key.monthlyBudgetNano));

      /* 7. auto-routing: classify difficulty, pick a tier alias --------- */
      let decision: RouteDecision | undefined;
      let alias: string | null = null;
      if (resolution.kind === 'auto') {
        decision = await deps.router.classify(body.messages as any);
        const auto = deps.config.auto!;
        alias = decision.difficulty === 'complex' ? auto.complex : auto.simple;
        trace.routedTier = alias;
        trace.routeReason = `${alias}: ${decision.reason}`;
      } else if (resolution.kind === 'alias') {
        alias = resolution.alias;
      }
      const chain = this.chainFor(resolution, alias);
      const cacheScopeName = alias ?? (resolution as { model: string }).model;

      /* 8. semantic cache ------------------------------------------------ */
      let plan: CachePlan | null = null;
      if (!key.cacheEnabled || !deps.cache) {
        trace.cacheState = 'bypass_disabled';
      } else {
        const prepared = await deps.cache.prepare({
          keyId: key.id,
          threshold: key.cacheThreshold ?? 0.9,
          alias: cacheScopeName,
          messages: body.messages as any,
          params: pickParams(body),
        });
        if ('bypass' in prepared) {
          trace.cacheState = prepared.bypass;
        } else {
          plan = prepared;
          const hit = deps.cache.lookup(plan);
          if (hit) {
            settle(0);
            await this.serveCacheHit(res, trace, body, hit, decision, tpmEntry);
            return;
          }
          trace.cacheState = 'miss';
        }
      }

      /* 9. upstream with retries + failover ------------------------------ */
      const upstreamBase = this.upstreamBody(body);
      if (!trace.stream) {
        const result = await deps.executor.run(chain, (adapter, target) => adapter.chat({ ...upstreamBase, model: target.model }));
        this.applyExec(trace, result);
        const completion = result.value;
        const usage = this.usageOf(completion.usage, body, contentOf(completion));
        trace.promptTokens = usage.prompt_tokens;
        trace.completionTokens = usage.completion_tokens;
        trace.costNano = deps.prices.cost(result.target.model, usage.prompt_tokens, usage.completion_tokens);
        settle(trace.costNano);
        if (tpmEntry) deps.tokenLimiter.adjust(tpmEntry, usage.total_tokens);

        const payload: UpstreamCompletion = { ...completion, usage };
        this.setContractHeaders(res, trace, decision);
        res.setHeader('x-prism-cost-usd', formatUsd(trace.costNano));
        await this.record(trace);
        if (plan && deps.cache) await deps.cache.put(plan, payload, trace.costNano).catch((e) => console.error('[cache] store failed:', e.message));
        res.status(200).json(payload);
        return;
      }

      // streaming: upstream is opened (and failed over) BEFORE any byte reaches the client
      const result = await deps.executor.run(chain, (adapter, target) => adapter.openStream({ ...upstreamBase, model: target.model }));
      this.applyExec(trace, result);
      await this.pumpStream(res, req, trace, body, result, plan, decision, settle, tpmEntry);
    } catch (err) {
      settle(0);
      const ge = err instanceof GatewayError ? err : new GatewayError(500, 'server_error', 'Internal gateway error.', 'internal_error');
      if (!(err instanceof GatewayError)) console.error(`[${trace.requestId}] unexpected error:`, err);
      if (err instanceof ExecutionFailure) {
        trace.retries = err.retries;
        trace.upstreamMs = err.upstreamMs;
      }
      trace.status = statusForError(ge);
      trace.httpStatus = ge.status;
      trace.errorCode = ge.code;
      await this.record(trace);
      if (res.headersSent) {
        res.end();
        return;
      }
      this.sendError(res, ge);
    }
  }

  /* ------------------------------------------------------------------ */
  /* request parsing and resolution                                      */
  /* ------------------------------------------------------------------ */

  private parseBody(req: Request): Body {
    let raw: unknown;
    try {
      raw = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    } catch {
      throw Errors.invalidJson();
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw Errors.invalidRequest('Request body must be a JSON object.');
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw Errors.invalidRequest(issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message);
    }
    const body = parsed.data;
    if (body.n !== undefined && body.n !== 1) throw Errors.invalidRequest("'n' must be 1: multiple choices are not supported.");
    for (const unsupported of ['tools', 'tool_choice', 'functions', 'function_call']) {
      if (unsupported in body) throw Errors.invalidRequest(`'${unsupported}' is not supported by this gateway.`);
    }
    return body;
  }

  private resolve(model: string): Resolution {
    const { config, prices } = this.deps;
    if (config.aliases[model]) return { kind: 'alias', alias: model };
    if (config.auto && model === config.auto.name) return { kind: 'auto' };
    if (prices.has(model) && providerForModel(config, model)) return { kind: 'model', model };
    throw Errors.modelNotFound(model);
  }

  private estimateModel(resolution: Resolution): string {
    const { config } = this.deps;
    if (resolution.kind === 'alias') return config.aliases[resolution.alias].primary;
    if (resolution.kind === 'model') return resolution.model;
    return config.aliases[config.auto!.simple].primary;
  }

  private chainFor(resolution: Resolution, alias: string | null): Target[] {
    const { config } = this.deps;
    const models = resolution.kind === 'model' ? [resolution.model] : [config.aliases[alias!].primary, ...config.aliases[alias!].fallbacks];
    return models.map((model) => ({ provider: providerForModel(config, model)!.name, model }));
  }

  private upstreamBody(body: Body): UpstreamRequest {
    return { model: body.model, messages: body.messages as any, ...pickParams(body) };
  }

  private usageOf(reported: Usage | undefined, body: Body, text: string): Usage {
    if (reported && typeof reported.prompt_tokens === 'number' && typeof reported.completion_tokens === 'number') {
      return {
        prompt_tokens: reported.prompt_tokens,
        completion_tokens: reported.completion_tokens,
        total_tokens: reported.total_tokens ?? reported.prompt_tokens + reported.completion_tokens,
      };
    }
    // Provider did not report usage: fall back to an estimate (logged like any other usage).
    const prompt_tokens = estimatePromptTokens(body.messages as any);
    const completion_tokens = estimateTokens(text);
    return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
  }

  private applyExec(trace: Trace, result: ExecResult<unknown>): void {
    trace.provider = result.target.provider;
    trace.model = result.target.model;
    trace.fallback = result.fallback;
    trace.retries = result.retries;
    trace.upstreamMs = result.upstreamMs;
  }

  /* ------------------------------------------------------------------ */
  /* responses                                                           */
  /* ------------------------------------------------------------------ */

  private setContractHeaders(res: Response, trace: Trace, decision?: RouteDecision): void {
    res.setHeader('x-prism-provider', trace.cache === 'hit' ? 'cache' : `${trace.provider}/${trace.model}`);
    res.setHeader('x-prism-cache', trace.cache);
    res.setHeader('x-prism-fallback', String(trace.fallback));
    if (trace.cacheSimilarity !== null) res.setHeader('x-prism-cache-similarity', trace.cacheSimilarity.toFixed(4));
    if (decision) {
      res.setHeader('x-prism-route-tier', trace.routedTier ?? '');
      res.setHeader('x-prism-route-reason', headerSafe(decision.reason));
    }
  }

  /** Rejections carry the full header contract too (neutral values) so clients can parse every response alike. */
  private sendError(res: Response, err: GatewayError): void {
    res.setHeader('x-prism-provider', 'none');
    res.setHeader('x-prism-cache', 'miss');
    res.setHeader('x-prism-fallback', 'false');
    res.setHeader('x-prism-cost-usd', '0');
    for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
    res.status(err.status).json(err.toBody());
  }

  private async serveCacheHit(
    res: Response,
    trace: Trace,
    body: Body,
    hit: NonNullable<ReturnType<SemanticCache['lookup']>>,
    decision: RouteDecision | undefined,
    tpmEntry: { tokens: number } | undefined,
  ): Promise<void> {
    trace.cache = 'hit';
    trace.cacheState = 'hit';
    trace.cacheSimilarity = hit.similarity;
    trace.status = 'cache_hit';
    trace.savedNano = hit.costNano;
    trace.costNano = 0;
    const cached = hit.response;
    // Tokens are recorded as served (what the body reports); cost is 0. This keeps the usage API
    // reconcilable with the client-side sums of response-body usage and cost headers.
    const usage = this.usageOf(cached.usage, body, contentOf(cached));
    trace.promptTokens = usage.prompt_tokens;
    trace.completionTokens = usage.completion_tokens;
    if (tpmEntry) this.deps.tokenLimiter.adjust(tpmEntry, usage.total_tokens);

    this.setContractHeaders(res, trace, decision);
    res.setHeader('x-prism-cost-usd', '0');
    const created = Math.floor(this.now().getTime() / 1000);
    const id = `chatcmpl-cache-${randomBytes(8).toString('hex')}`;
    if (!trace.stream) {
      // log first, respond second: once the client has the answer the usage API must already include it
      await this.record(trace);
      res.status(200).json({ ...cached, id, created, usage });
      return;
    }
    // Streaming request served from cache: replay as a compact SSE stream (one content chunk).
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const base = { id, object: 'chat.completion.chunk', created, model: cached.model };
    res.write(sseData({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }));
    res.write(sseData({ ...base, choices: [{ index: 0, delta: { content: contentOf(cached) }, finish_reason: null }] }));
    res.write(sseData({ ...base, choices: [{ index: 0, delta: {}, finish_reason: cached.choices[0]?.finish_reason ?? 'stop' }], usage }));
    res.write(SSE_DONE);
    await this.record(trace);
    res.end();
  }

  /**
   * Streaming pass-through. Each upstream chunk is written to the client the moment it arrives; a copy
   * is fed to the collector (never awaited before forwarding) to learn usage and detect clean
   * termination.
   *
   * Mid-stream failure policy: once bytes have been sent we cannot fail over (that would splice two
   * providers' outputs). The client stream is terminated with an explicit error event followed by
   * [DONE]; the request is logged `stream_aborted` and, because the provider never reported usage, it
   * is not billed.
   */
  private async pumpStream(
    res: Response,
    req: Request,
    trace: Trace,
    body: Body,
    result: ExecResult<UpstreamStream>,
    plan: CachePlan | null,
    decision: RouteDecision | undefined,
    settle: (nano: number) => void,
    tpmEntry: { tokens: number } | undefined,
  ): Promise<void> {
    const { deps } = this;
    const stream = result.value;
    const provider = deps.config.providers.find((p) => p.name === result.target.provider);
    const idleMs = provider?.streamIdleTimeoutMs ?? 10_000;

    this.setContractHeaders(res, trace, decision);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        stream.abort();
      }
    });

    const collector = new SseCollector();
    const reader = stream.body.getReader();
    let failure: string | null = null;
    try {
      while (!clientGone) {
        const chunk = await readWithIdleTimeout(reader, idleMs);
        if (chunk.done || clientGone) break;
        if (!chunk.value) continue;
        collector.feed(chunk.value);
        await writeChunk(res, chunk.value);
      }
      collector.end();
    } catch (err) {
      failure = err instanceof StreamIdleError ? `no data from upstream for ${idleMs}ms` : ((err as Error)?.message ?? 'upstream stream error');
      stream.abort();
      reader.cancel().catch(() => undefined);
    }

    if (clientGone) {
      trace.status = 'client_aborted';
      trace.errorCode = 'client_disconnected';
      settle(0);
      await this.record(trace);
      return;
    }

    if (!failure && (!collector.sawDone || collector.upstreamError)) {
      failure = collector.upstreamError ? 'upstream reported an error mid-stream' : 'upstream stream ended before [DONE]';
    }

    if (failure) {
      trace.status = 'stream_aborted';
      trace.errorCode = 'stream_interrupted';
      settle(0);
      await this.record(trace);
      // blank line first: terminates any partially written event so our error frame is well-formed
      res.write('\n');
      res.write(sseData({ error: { message: `Upstream stream failed before completion (${failure}).`, type: 'upstream_error', code: 'stream_interrupted' } }));
      res.write(SSE_DONE);
      res.end();
      return;
    }

    const usage = this.usageOf(collector.usage, body, collector.content);
    trace.promptTokens = usage.prompt_tokens;
    trace.completionTokens = usage.completion_tokens;
    trace.costNano = deps.prices.cost(result.target.model, usage.prompt_tokens, usage.completion_tokens);
    settle(trace.costNano);
    if (tpmEntry) deps.tokenLimiter.adjust(tpmEntry, usage.total_tokens);
    await this.record(trace);

    if (plan && deps.cache && collector.content && (collector.finishReason ?? 'stop') === 'stop') {
      const completion: UpstreamCompletion = {
        id: collector.id ?? trace.requestId,
        object: 'chat.completion',
        created: Math.floor(this.now().getTime() / 1000),
        model: collector.model ?? result.target.model,
        choices: [{ index: 0, message: { role: 'assistant', content: collector.content }, finish_reason: 'stop' }],
        usage,
      };
      await deps.cache.put(plan, completion, trace.costNano).catch((e) => console.error('[cache] store failed:', e.message));
    }
    res.end();
  }

  /* ------------------------------------------------------------------ */
  /* request log                                                         */
  /* ------------------------------------------------------------------ */

  private async record(trace: Trace): Promise<void> {
    const entry: LogEntry = {
      requestId: trace.requestId,
      keyId: trace.key?.id ?? null,
      team: trace.key?.team ?? null,
      requestedModel: trace.requestedModel,
      resolvedProvider: trace.cache === 'hit' ? null : trace.provider,
      resolvedModel: trace.cache === 'hit' ? null : trace.model,
      status: trace.status,
      httpStatus: trace.httpStatus,
      promptTokens: trace.promptTokens,
      completionTokens: trace.completionTokens,
      costNano: trace.costNano,
      savedNano: trace.savedNano,
      cache: trace.cache,
      cacheState: trace.cacheState,
      cacheSimilarity: trace.cacheSimilarity,
      fallback: trace.fallback,
      routeReason: trace.routeReason,
      routedTier: trace.routedTier,
      retries: trace.retries,
      latencyMs: Math.round(performance.now() - trace.started),
      upstreamMs: trace.upstreamMs,
      stream: trace.stream,
      errorCode: trace.errorCode,
      createdAt: this.now(),
    };
    try {
      await this.deps.store.recordRequest(entry);
    } catch (err) {
      console.error(`[${trace.requestId}] failed to persist request log:`, (err as Error).message);
    }
    this.deps.sink?.record(entry);
    if (this.deps.logRequests) {
      console.log(
        JSON.stringify({
          t: entry.createdAt.toISOString(), id: entry.requestId, team: entry.team, model: entry.requestedModel,
          status: entry.status, http: entry.httpStatus, provider: entry.resolvedProvider ? `${entry.resolvedProvider}/${entry.resolvedModel}` : null,
          cache: entry.cacheState, fallback: entry.fallback, retries: entry.retries, ms: entry.latencyMs, cost_nano: entry.costNano,
        }),
      );
    }
  }
}

/* -------------------------------------------------------------------- */
/* helpers                                                               */
/* -------------------------------------------------------------------- */

const contentOf = (c: UpstreamCompletion): string => c.choices?.[0]?.message?.content ?? '';

export function statusForError(err: GatewayError): RequestStatus {
  switch (err.status) {
    case 401: return 'rejected_auth';
    case 400: return err.code === 'upstream_rejected' ? 'upstream_error' : 'rejected_invalid';
    case 404: return 'rejected_model';
    case 403: return 'rejected_allowlist';
    case 429: return 'rejected_rate_limit';
    case 402: return 'rejected_budget';
    default: return 'upstream_error';
  }
}

class StreamIdleError extends Error {}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StreamIdleError()), idleMs);
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** write with backpressure; resolves early if the client disconnects */
function writeChunk(res: Response, chunk: Uint8Array | string): Promise<void> {
  // After a disconnect 'close' has already fired and will never fire again: waiting for it would hang
  // the pump (and leak the upstream connection) forever.
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  if (res.write(chunk)) return Promise.resolve();
  if (res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}
