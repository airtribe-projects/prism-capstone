import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { generateKey, type KeyRecord, type KeyRegistry } from '../auth/keys.js';
import type { MongoSink } from '../analytics/mongoSink.js';
import type { SemanticCache } from '../cache/semanticCache.js';
import type { GatewayConfig } from '../config.js';
import type { Store } from '../db/store.js';
import { BudgetLedger, monthOf } from '../limits/budget.js';
import { formatUsd, nanoToUsd } from '../metering/cost.js';
import type { HealthTracker } from '../providers/health.js';
import { runRoutingEval } from '../routing/eval.js';
import type { DifficultyRouter } from '../routing/auto/types.js';

export interface AdminDeps {
  adminToken: string;
  config: GatewayConfig;
  keys: KeyRegistry;
  store: Store;
  budget: BudgetLedger;
  health: HealthTracker;
  cache: SemanticCache | null;
  router: DifficultyRouter;
  routingEvalSets: { name: string; path: string }[];
  embedderName: string;
  analytics?: MongoSink | null;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

function adminError(res: Response, status: number, type: string, message: string, code = type): void {
  res.status(status).json({ error: { message, type, code } });
}

const keyBody = z.object({
  team: z.string().min(1).max(80),
  monthly_budget_usd: z.number().nonnegative(),
  requests_per_minute: z.number().int().positive(),
  tokens_per_minute: z.number().int().positive().nullish(),
  model_allowlist: z.array(z.string().min(1)).min(1),
  semantic_cache: z.object({ enabled: z.boolean(), similarity_threshold: z.number().min(0).max(1).optional() }).default({ enabled: false }),
});

/** `2026-07-01` -> start of that UTC day; a full ISO timestamp is used as given. */
function parseBoundary(value: unknown, fallback: Date, endOfDay = false): Date | 'invalid' {
  if (typeof value !== 'string' || !value) return fallback;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
  if (Number.isNaN(d.getTime())) return 'invalid';
  return dateOnly && endOfDay ? new Date(d.getTime() + 86_400_000) : d; // a date-only `to` is inclusive
}

export function adminRouter(deps: AdminDeps): Router {
  const r = Router();
  const { store, keys } = deps;

  /* ----------------------------- auth ----------------------------- */
  r.use((req: Request, res: Response, next: NextFunction) => {
    const header = req.header('authorization');
    const presented = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? req.header('x-admin-token') ?? '';
    // compare digests: constant time and no length leak
    if (!presented || !timingSafeEqual(digest(presented), digest(deps.adminToken))) {
      return adminError(res, 401, 'authentication_error', 'Missing or invalid admin token.', 'invalid_admin_token');
    }
    next();
  });
  r.use(json({ limit: '100kb' }));

  /** Accept a raw virtual key, a key hint, a numeric id or a team name. */
  const resolveKey = (ref: unknown): KeyRecord | undefined => {
    if (typeof ref !== 'string' || !ref) return undefined;
    return (
      keys.findByRawKey(ref) ??
      keys.all().find((k) => k.team === ref || k.keyHint === ref || String(k.id) === ref)
    );
  };

  const reloadKeys = async () => keys.load(await store.loadKeys());

  const publicKey = (k: KeyRecord) => ({
    id: k.id,
    team: k.team,
    key_hint: k.keyHint,
    status: k.status,
    monthly_budget_usd: nanoToUsd(k.monthlyBudgetNano),
    spent_usd: nanoToUsd(deps.budget.spentNano(k.id)),
    requests_per_minute: k.requestsPerMinute,
    tokens_per_minute: k.tokensPerMinute,
    model_allowlist: k.allowlist,
    semantic_cache: { enabled: k.cacheEnabled, similarity_threshold: k.cacheThreshold },
  });

  /* --------------------------- overview --------------------------- */
  r.get('/overview', async (_req, res) => {
    const month = monthOf();
    const rows = await store.overview(month);
    const entries = deps.cache?.entriesByKey() ?? new Map<number, number>();
    const tenants = rows.map((row) => {
      const budgetNano = Number(row.monthly_budget_nano);
      const spentNano = Math.max(Number(row.cost_nano), deps.budget.spentNano(Number(row.id), month));
      return {
        id: Number(row.id),
        team: row.team,
        key_hint: row.key_hint,
        status: row.status,
        requests: Number(row.requests),
        prompt_tokens: Number(row.prompt_tokens),
        completion_tokens: Number(row.completion_tokens),
        cost_usd: Number(formatUsd(spentNano)),
        monthly_budget_usd: nanoToUsd(budgetNano),
        budget_used_pct: budgetNano > 0 ? Number(((spentNano / budgetNano) * 100).toFixed(2)) : null,
        cache_hits: Number(row.cache_hits),
        rejected: Number(row.rejected),
        errors: Number(row.errors),
        cache_entries: entries.get(Number(row.id)) ?? 0,
        requests_per_minute: Number(row.requests_per_minute),
        cache_enabled: Boolean(row.cache_enabled),
      };
    });
    res.json({
      month,
      tenants,
      totals: {
        requests: tenants.reduce((s, t) => s + t.requests, 0),
        cost_usd: Number(formatUsd(tenants.reduce((s, t) => s + Math.round(t.cost_usd * 1e9), 0))),
        cache_hits: tenants.reduce((s, t) => s + t.cache_hits, 0),
        rejected: tenants.reduce((s, t) => s + t.rejected, 0),
        errors: tenants.reduce((s, t) => s + t.errors, 0),
      },
      providers: deps.health.snapshot(deps.config.providers.map((p) => p.name)),
      embedder: deps.embedderName,
    });
  });

  /* ----------------------------- usage ---------------------------- */
  // Totals come from the same request_log rows whose cost was returned in x-prism-cost-usd, so they
  // reconcile with the client-side sums exactly (integer nano-USD, no float accumulation).
  r.get('/usage', async (req, res) => {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const from = parseBoundary(req.query.from, monthStart);
    const to = parseBoundary(req.query.to, new Date(now.getTime() + 60_000), true);
    if (from === 'invalid' || to === 'invalid') {
      return adminError(res, 400, 'invalid_request_error', "'from' and 'to' must be ISO dates (2026-07-01) or timestamps.", 'invalid_request');
    }
    const ref = req.query.key ?? req.query.team;
    const shape = (k: KeyRecord | null, u?: { requests: number; promptTokens: number; completionTokens: number; costNano: number; cacheHits: number; rejected: number; errors: number }) => ({
      key: k ? (typeof ref === 'string' ? ref : k.keyHint) : null,
      team: k?.team ?? null,
      from: from.toISOString(),
      to: to.toISOString(),
      requests: u?.requests ?? 0,
      prompt_tokens: u?.promptTokens ?? 0,
      completion_tokens: u?.completionTokens ?? 0,
      cost_usd: Number(formatUsd(u?.costNano ?? 0)),
      cost_usd_exact: formatUsd(u?.costNano ?? 0),
      cache_hits: u?.cacheHits ?? 0,
      rejected: u?.rejected ?? 0,
      errors: u?.errors ?? 0,
    });
    if (ref !== undefined) {
      const k = resolveKey(ref);
      if (!k) return adminError(res, 404, 'not_found_error', 'No such key or team.', 'key_not_found');
      const summary = await store.usageSummary(k.id, from, to);
      return res.json(shape(k, summary.get(k.id)));
    }
    const all = await store.usageSummary(null, from, to);
    res.json({ from: from.toISOString(), to: to.toISOString(), keys: keys.all().map((k) => shape(k, all.get(k.id))) });
  });

  /* ------------------------------ logs ----------------------------- */
  r.get('/logs', async (req, res) => {
    let keyId: number | undefined;
    if (req.query.key !== undefined) {
      const k = resolveKey(req.query.key);
      if (!k) return adminError(res, 404, 'not_found_error', 'No such key or team.', 'key_not_found');
      keyId = k.id;
    }
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 500);
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const rows = await store.recentLogs({ keyId, limit, status });
    res.json({
      data: rows.map((l) => ({
        request_id: l.request_id,
        virtual_key: l.key_hint ?? null,
        team: l.team,
        requested_model: l.requested_model,
        resolved_provider: l.resolved_provider,
        resolved_model: l.resolved_model,
        status: l.status,
        http_status: Number(l.http_status),
        prompt_tokens: Number(l.prompt_tokens),
        completion_tokens: Number(l.completion_tokens),
        cost_usd: Number(formatUsd(Number(l.cost_nano))),
        saved_usd: Number(formatUsd(Number(l.saved_nano))),
        cache: l.cache,
        cache_state: l.cache_state,
        cache_similarity: l.cache_similarity == null ? null : Number(l.cache_similarity),
        fallback: Boolean(l.fallback),
        route_reason: l.route_reason,
        routed_tier: l.routed_tier,
        retries: Number(l.retries),
        latency_ms: Number(l.latency_ms),
        upstream_ms: l.upstream_ms == null ? null : Number(l.upstream_ms),
        added_latency_ms: l.upstream_ms == null ? null : Math.max(0, Number(l.latency_ms) - Number(l.upstream_ms)),
        stream: Boolean(l.stream),
        error_code: l.error_code,
        created_at: new Date(l.created_at).toISOString(),
      })),
    });
  });

  /* ------------------------------ cache ---------------------------- */
  r.get('/cache/stats', async (req, res) => {
    let keyId: number | null = null;
    if (req.query.key !== undefined) {
      const k = resolveKey(req.query.key);
      if (!k) return adminError(res, 404, 'not_found_error', 'No such key or team.', 'key_not_found');
      keyId = k.id;
    }
    const counters = await store.cacheCounters(keyId);
    const entries = deps.cache?.entriesByKey() ?? new Map<number, number>();
    const row = (id: number | null, c: { hits: number; misses: number; savedNano: number }) => ({
      key: id == null ? null : (keys.getById(id)?.keyHint ?? String(id)),
      team: id == null ? null : (keys.getById(id)?.team ?? null),
      hits: c.hits,
      misses: c.misses,
      hit_rate: c.hits + c.misses > 0 ? Number((c.hits / (c.hits + c.misses)).toFixed(4)) : 0,
      saved_usd: Number(formatUsd(c.savedNano)),
      entries: id == null ? 0 : (entries.get(id) ?? 0),
    });
    const perKey = [...counters].filter(([id]) => id != null).map(([id, c]) => row(id, c));
    const total = [...counters.values()].reduce(
      (a, c) => ({ hits: a.hits + c.hits, misses: a.misses + c.misses, savedNano: a.savedNano + c.savedNano }),
      { hits: 0, misses: 0, savedNano: 0 },
    );
    const overall = { ...row(null, total), entries: deps.cache?.count() ?? 0 };
    res.json({ embedder: deps.embedderName, overall, keys: perKey });
  });

  r.post('/cache/clear', async (req, res) => {
    let keyId: number | undefined;
    if (req.query.key !== undefined) {
      const k = resolveKey(req.query.key);
      if (!k) return adminError(res, 404, 'not_found_error', 'No such key or team.', 'key_not_found');
      keyId = k.id;
    }
    res.json({ cleared: (await deps.cache?.clear(keyId)) ?? 0 });
  });

  /* ------------------------ providers / routing -------------------- */
  r.get('/providers/health', (_req, res) => {
    res.json({ data: deps.health.snapshot(deps.config.providers.map((p) => p.name)) });
  });

  r.get('/routing/eval', async (_req, res) => {
    const { summaries, results } = await runRoutingEval(deps.router, deps.config, deps.routingEvalSets);
    res.json({ summaries, results });
  });

  /* ----------------- analytics (optional MongoDB mirror) ----------------- */
  r.get('/analytics', async (req, res) => {
    if (!deps.analytics) {
      return adminError(res, 501, 'not_configured', 'Analytics needs the optional MongoDB mirror. Set MONGO_URL (and run: npm i mongodb), then restart the gateway.', 'analytics_not_configured');
    }
    const hours = Math.min(Math.max(Number(req.query.hours ?? 24) || 24, 1), 24 * 30);
    try {
      const [timeline, providers, routing] = await Promise.all([deps.analytics.timeline(hours), deps.analytics.providers(hours), deps.analytics.routing(hours)]);
      res.json({ source: 'mongodb', hours, timeline, providers, routing });
    } catch (err) {
      adminError(res, 502, 'analytics_unavailable', `MongoDB query failed: ${(err as Error).message}`, 'analytics_unavailable');
    }
  });

  r.get('/config', (_req, res) => {
    const { config } = deps;
    res.json({
      providers: config.providers.map((p) => ({ name: p.name, base_url: p.baseUrl, timeout_ms: p.timeoutMs, stream_idle_timeout_ms: p.streamIdleTimeoutMs })),
      aliases: config.aliases,
      auto: config.auto,
      retry: config.retry,
      breaker: config.breaker,
      embedder: deps.embedderName,
    });
  });

  /* ------------------------- key management ------------------------ */
  r.get('/keys', (_req, res) => {
    res.json({ data: keys.all().map(publicKey) });
  });

  r.post('/keys', async (req, res) => {
    const parsed = keyBody.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return adminError(res, 400, 'invalid_request_error', `${issue.path.join('.') || 'body'}: ${issue.message}`, 'invalid_request');
    }
    const b = parsed.data;
    const rawKey = generateKey(b.team);
    await store.insertKey({
      team: b.team,
      rawKey,
      monthlyBudgetUsd: b.monthly_budget_usd,
      requestsPerMinute: b.requests_per_minute,
      tokensPerMinute: b.tokens_per_minute ?? null,
      allowlist: b.model_allowlist,
      cacheEnabled: b.semantic_cache.enabled,
      cacheThreshold: b.semantic_cache.similarity_threshold,
    });
    await reloadKeys();
    // the raw key is shown exactly once; only its hash is stored
    res.status(201).json({ ...publicKey(keys.findByRawKey(rawKey)!), key: rawKey });
  });

  const setStatus = (status: 'active' | 'disabled') => async (req: Request, res: Response) => {
    const k = resolveKey(req.params.id);
    if (!k) return adminError(res, 404, 'not_found_error', 'No such key.', 'key_not_found');
    await store.setKeyStatus(k.id, status);
    await reloadKeys();
    res.json(publicKey(keys.getById(k.id)!));
  };
  r.post('/keys/:id/disable', setStatus('disabled'));
  r.post('/keys/:id/enable', setStatus('active'));

  r.post('/keys/:id/rotate', async (req, res) => {
    const k = resolveKey(req.params.id);
    if (!k) return adminError(res, 404, 'not_found_error', 'No such key.', 'key_not_found');
    const rawKey = generateKey(k.team);
    await store.rotateKey(k.id, rawKey);
    await reloadKeys();
    res.json({ ...publicKey(keys.getById(k.id)!), key: rawKey });
  });

  r.use((_req, res) => adminError(res, 404, 'not_found_error', 'Unknown admin route.', 'route_not_found'));
  return r;
}
