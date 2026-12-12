import type { Db } from './db.js';
import type { KeyRecord } from '../auth/keys.js';
import { hashKey, keyHint } from '../auth/keys.js';
import type { SeedTenant } from '../config.js';
import { usdToNano } from '../metering/cost.js';

export type RequestStatus =
  | 'ok'
  | 'cache_hit'
  | 'rejected_auth'
  | 'rejected_invalid'
  | 'rejected_model'
  | 'rejected_allowlist'
  | 'rejected_rate_limit'
  | 'rejected_budget'
  | 'upstream_error'
  | 'stream_aborted'
  | 'client_aborted';

export type CacheState = 'hit' | 'miss' | 'bypass_disabled' | 'bypass_uncacheable' | 'bypass_error';

export interface LogEntry {
  requestId: string;
  keyId: number | null;
  team: string | null;
  requestedModel: string | null;
  resolvedProvider: string | null;
  resolvedModel: string | null;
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
  latencyMs: number;
  upstreamMs: number | null;
  stream: boolean;
  errorCode: string | null;
  createdAt: Date;
}

export interface UsageSummary {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costNano: number;
  cacheHits: number;
  rejected: number;
  errors: number;
}

export interface CacheRow {
  id: number;
  keyId: number;
  scopeHash: string;
  alias: string;
  paramsHash: string;
  promptHash: string;
  embedding: number[];
  response: unknown;
  costNano: number;
  hitCount: number;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
}

const num = (v: unknown): number => Number(v ?? 0);
const SERVED = `status IN ('ok','cache_hit')`;

export class Store {
  constructor(readonly db: Db) {}

  /* ------------------------------ keys ------------------------------ */

  /** Upsert seed tenants by key hash. Never touches `status`, so a disabled seed key stays disabled. */
  async upsertSeedKeys(tenants: SeedTenant[]): Promise<void> {
    for (const t of tenants) {
      await this.db.query(
        `INSERT INTO virtual_keys (team, key_hash, key_hint, monthly_budget_nano, requests_per_minute, tokens_per_minute,
                                   model_allowlist, cache_enabled, cache_threshold)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)
         ON CONFLICT (key_hash) DO UPDATE SET
           team = EXCLUDED.team, monthly_budget_nano = EXCLUDED.monthly_budget_nano,
           requests_per_minute = EXCLUDED.requests_per_minute, tokens_per_minute = EXCLUDED.tokens_per_minute,
           model_allowlist = EXCLUDED.model_allowlist, cache_enabled = EXCLUDED.cache_enabled,
           cache_threshold = EXCLUDED.cache_threshold`,
        [
          t.team,
          hashKey(t.virtual_key),
          keyHint(t.virtual_key),
          usdToNano(t.monthly_budget_usd),
          t.rate_limit.requests_per_minute,
          t.rate_limit.tokens_per_minute ?? null,
          JSON.stringify(t.model_allowlist),
          t.semantic_cache.enabled,
          t.semantic_cache.enabled ? (t.semantic_cache.similarity_threshold ?? 0.9) : null,
        ],
      );
    }
  }

  async insertKey(input: {
    team: string;
    rawKey: string;
    monthlyBudgetUsd: number;
    requestsPerMinute: number;
    tokensPerMinute?: number | null;
    allowlist: string[];
    cacheEnabled: boolean;
    cacheThreshold?: number | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO virtual_keys (team, key_hash, key_hint, monthly_budget_nano, requests_per_minute, tokens_per_minute,
                                 model_allowlist, cache_enabled, cache_threshold)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`,
      [
        input.team,
        hashKey(input.rawKey),
        keyHint(input.rawKey),
        usdToNano(input.monthlyBudgetUsd),
        input.requestsPerMinute,
        input.tokensPerMinute ?? null,
        JSON.stringify(input.allowlist),
        input.cacheEnabled,
        input.cacheEnabled ? (input.cacheThreshold ?? 0.9) : null,
      ],
    );
  }

  async setKeyStatus(id: number, status: 'active' | 'disabled'): Promise<void> {
    await this.db.query(`UPDATE virtual_keys SET status = $2 WHERE id = $1`, [id, status]);
  }

  /** Replace a key's secret (old one stops working immediately); everything else about the tenant is kept. */
  async rotateKey(id: number, rawKey: string): Promise<void> {
    await this.db.query(`UPDATE virtual_keys SET key_hash = $2, key_hint = $3 WHERE id = $1`, [id, hashKey(rawKey), keyHint(rawKey)]);
  }

  async loadKeys(): Promise<KeyRecord[]> {
    const rows = await this.db.query(`SELECT * FROM virtual_keys ORDER BY id`);
    return rows.map((r: any) => ({
      id: num(r.id),
      team: r.team,
      keyHash: r.key_hash,
      keyHint: r.key_hint,
      monthlyBudgetNano: num(r.monthly_budget_nano),
      requestsPerMinute: num(r.requests_per_minute),
      tokensPerMinute: r.tokens_per_minute == null ? null : num(r.tokens_per_minute),
      allowlist: Array.isArray(r.model_allowlist) ? r.model_allowlist : JSON.parse(r.model_allowlist),
      cacheEnabled: Boolean(r.cache_enabled),
      cacheThreshold: r.cache_threshold == null ? null : Number(r.cache_threshold),
      status: r.status,
    }));
  }

  /* --------------------------- request log --------------------------- */

  /**
   * Insert the log row and bump the monthly aggregate in ONE transaction. The aggregate update is an
   * atomic `col = col + delta` upsert, so concurrent requests can never lose an update.
   */
  async recordRequest(e: LogEntry): Promise<void> {
    const served = e.status === 'ok' || e.status === 'cache_hit';
    await this.db.tx(async (q) => {
      await q.query(
        `INSERT INTO request_log (request_id, key_id, team, requested_model, resolved_provider, resolved_model, status,
           http_status, prompt_tokens, completion_tokens, cost_nano, saved_nano, cache, cache_state, cache_similarity,
           fallback, route_reason, routed_tier, retries, latency_ms, upstream_ms, stream, error_code, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::timestamptz)`,
        [
          e.requestId, e.keyId, e.team, e.requestedModel, e.resolvedProvider, e.resolvedModel, e.status, e.httpStatus,
          e.promptTokens, e.completionTokens, e.costNano, e.savedNano, e.cache, e.cacheState, e.cacheSimilarity,
          e.fallback, e.routeReason, e.routedTier, e.retries, e.latencyMs, e.upstreamMs, e.stream, e.errorCode,
          e.createdAt.toISOString(),
        ],
      );
      if (e.keyId != null) {
        await q.query(
          `INSERT INTO usage_monthly (key_id, month, requests, prompt_tokens, completion_tokens, cost_nano, cache_hits, rejected, errors)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (key_id, month) DO UPDATE SET
             requests = usage_monthly.requests + EXCLUDED.requests,
             prompt_tokens = usage_monthly.prompt_tokens + EXCLUDED.prompt_tokens,
             completion_tokens = usage_monthly.completion_tokens + EXCLUDED.completion_tokens,
             cost_nano = usage_monthly.cost_nano + EXCLUDED.cost_nano,
             cache_hits = usage_monthly.cache_hits + EXCLUDED.cache_hits,
             rejected = usage_monthly.rejected + EXCLUDED.rejected,
             errors = usage_monthly.errors + EXCLUDED.errors`,
          [
            e.keyId,
            e.createdAt.toISOString().slice(0, 7),
            served ? 1 : 0,
            served ? e.promptTokens : 0,
            served ? e.completionTokens : 0,
            e.costNano,
            e.status === 'cache_hit' ? 1 : 0,
            e.status.startsWith('rejected') ? 1 : 0,
            ['upstream_error', 'stream_aborted', 'client_aborted'].includes(e.status) ? 1 : 0,
          ],
        );
      }
    });
  }

  async loadMonthSpend(month: string): Promise<{ keyId: number; month: string; costNano: number }[]> {
    const rows = await this.db.query(`SELECT key_id, month, cost_nano FROM usage_monthly WHERE month = $1`, [month]);
    return rows.map((r: any) => ({ keyId: num(r.key_id), month: r.month, costNano: num(r.cost_nano) }));
  }

  async usageSummary(keyId: number | null, from: Date, to: Date): Promise<Map<number | null, UsageSummary>> {
    const params: unknown[] = [from.toISOString(), to.toISOString()];
    let where = `created_at >= $1::timestamptz AND created_at < $2::timestamptz`;
    if (keyId != null) {
      params.push(keyId);
      where += ` AND key_id = $3`;
    }
    const rows = await this.db.query(
      `SELECT key_id,
              count(*) FILTER (WHERE ${SERVED}) AS requests,
              COALESCE(sum(prompt_tokens) FILTER (WHERE ${SERVED}), 0) AS prompt_tokens,
              COALESCE(sum(completion_tokens) FILTER (WHERE ${SERVED}), 0) AS completion_tokens,
              COALESCE(sum(cost_nano), 0) AS cost_nano,
              count(*) FILTER (WHERE status = 'cache_hit') AS cache_hits,
              count(*) FILTER (WHERE status LIKE 'rejected%') AS rejected,
              count(*) FILTER (WHERE status IN ('upstream_error','stream_aborted','client_aborted')) AS errors
         FROM request_log WHERE ${where} GROUP BY key_id`,
      params,
    );
    const out = new Map<number | null, UsageSummary>();
    for (const r of rows as any[]) {
      out.set(r.key_id == null ? null : num(r.key_id), {
        requests: num(r.requests),
        promptTokens: num(r.prompt_tokens),
        completionTokens: num(r.completion_tokens),
        costNano: num(r.cost_nano),
        cacheHits: num(r.cache_hits),
        rejected: num(r.rejected),
        errors: num(r.errors),
      });
    }
    return out;
  }

  async recentLogs(opts: { keyId?: number | null; limit: number; status?: string }): Promise<any[]> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (opts.keyId != null) {
      params.push(opts.keyId);
      where.push(`l.key_id = $${params.length}`);
    }
    if (opts.status) {
      params.push(opts.status);
      where.push(`l.status = $${params.length}`);
    }
    params.push(opts.limit);
    const rows = await this.db.query(
      `SELECT l.*, k.key_hint FROM request_log l LEFT JOIN virtual_keys k ON k.id = l.key_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY l.created_at DESC, l.id DESC LIMIT $${params.length}`,
      params,
    );
    return rows as any[];
  }

  async cacheCounters(keyId: number | null): Promise<Map<number | null, { hits: number; misses: number; savedNano: number }>> {
    const rows = await this.db.query(
      `SELECT key_id,
              count(*) FILTER (WHERE cache_state = 'hit') AS hits,
              count(*) FILTER (WHERE cache_state = 'miss') AS misses,
              COALESCE(sum(saved_nano), 0) AS saved_nano
         FROM request_log ${keyId != null ? 'WHERE key_id = $1' : ''} GROUP BY key_id`,
      keyId != null ? [keyId] : [],
    );
    const out = new Map<number | null, { hits: number; misses: number; savedNano: number }>();
    for (const r of rows as any[]) {
      out.set(r.key_id == null ? null : num(r.key_id), { hits: num(r.hits), misses: num(r.misses), savedNano: num(r.saved_nano) });
    }
    return out;
  }

  async overview(month: string): Promise<any[]> {
    return (await this.db.query(
      `SELECT k.id, k.team, k.key_hint, k.status, k.monthly_budget_nano, k.requests_per_minute, k.cache_enabled, k.cache_threshold,
              COALESCE(u.requests,0) AS requests, COALESCE(u.prompt_tokens,0) AS prompt_tokens,
              COALESCE(u.completion_tokens,0) AS completion_tokens, COALESCE(u.cost_nano,0) AS cost_nano,
              COALESCE(u.cache_hits,0) AS cache_hits, COALESCE(u.rejected,0) AS rejected, COALESCE(u.errors,0) AS errors
         FROM virtual_keys k LEFT JOIN usage_monthly u ON u.key_id = k.id AND u.month = $1
        ORDER BY k.id`,
      [month],
    )) as any[];
  }

  /* ------------------------------ cache ------------------------------ */

  async loadCacheEntries(): Promise<CacheRow[]> {
    const rows = await this.db.query(`SELECT * FROM cache_entries WHERE expires_at > now() ORDER BY id`);
    return (rows as any[]).map(toCacheRow);
  }

  async insertCacheEntry(row: Omit<CacheRow, 'id' | 'hitCount'>): Promise<number> {
    const rows = await this.db.tx(async (q) => {
      // one entry per (key, scope, alias, params, prompt): replace instead of piling up duplicates
      await q.query(
        `DELETE FROM cache_entries WHERE key_id=$1 AND scope_hash=$2 AND alias=$3 AND params_hash=$4 AND prompt_hash=$5`,
        [row.keyId, row.scopeHash, row.alias, row.paramsHash, row.promptHash],
      );
      return q.query(
        `INSERT INTO cache_entries (key_id, scope_hash, alias, params_hash, prompt_hash, embedding, response, cost_nano,
                                    created_at, last_used_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9::timestamptz,$10::timestamptz,$11::timestamptz) RETURNING id`,
        [
          row.keyId, row.scopeHash, row.alias, row.paramsHash, row.promptHash,
          JSON.stringify(row.embedding), JSON.stringify(row.response), row.costNano,
          row.createdAt.toISOString(), row.lastUsedAt.toISOString(), row.expiresAt.toISOString(),
        ],
      );
    });
    return num((rows as any[])[0].id);
  }

  async touchCacheEntry(id: number): Promise<void> {
    await this.db.query(`UPDATE cache_entries SET hit_count = hit_count + 1, last_used_at = now() WHERE id = $1`, [id]);
  }

  async deleteCacheEntries(ids: number[]): Promise<void> {
    if (ids.length) await this.db.query(`DELETE FROM cache_entries WHERE id = ANY($1::bigint[])`, [ids]);
  }

  async deleteExpiredCacheEntries(): Promise<void> {
    await this.db.query(`DELETE FROM cache_entries WHERE expires_at <= now()`);
  }
}

function toCacheRow(r: any): CacheRow {
  return {
    id: num(r.id),
    keyId: num(r.key_id),
    scopeHash: r.scope_hash,
    alias: r.alias,
    paramsHash: r.params_hash,
    promptHash: r.prompt_hash,
    embedding: Array.isArray(r.embedding) ? r.embedding : JSON.parse(r.embedding),
    response: typeof r.response === 'string' ? JSON.parse(r.response) : r.response,
    costNano: num(r.cost_nano),
    hitCount: num(r.hit_count),
    createdAt: new Date(r.created_at),
    lastUsedAt: new Date(r.last_used_at),
    expiresAt: new Date(r.expires_at),
  };
}
