import type { Db } from './db.js';

/**
 * Idempotent schema (CREATE ... IF NOT EXISTS). All money columns are integer nano-USD.
 *
 * - virtual_keys   tenants; only a SHA-256 hash of the key is stored
 * - request_log    one row per data-plane request, INCLUDING rejected ones
 * - usage_monthly  per key per month aggregates; updated in the same transaction as the log row,
 *                  so the increments are atomic and the budget survives restarts
 * - cache_entries  per-key semantic cache (embedding stored as JSON; searched in memory per key)
 */
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS virtual_keys (
     id SERIAL PRIMARY KEY,
     team TEXT NOT NULL,
     key_hash TEXT NOT NULL UNIQUE,
     key_hint TEXT NOT NULL,
     monthly_budget_nano BIGINT NOT NULL,
     requests_per_minute INTEGER NOT NULL,
     tokens_per_minute INTEGER,
     model_allowlist JSONB NOT NULL,
     cache_enabled BOOLEAN NOT NULL DEFAULT FALSE,
     cache_threshold DOUBLE PRECISION,
     status TEXT NOT NULL DEFAULT 'active',
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS request_log (
     id BIGSERIAL PRIMARY KEY,
     request_id TEXT NOT NULL,
     key_id INTEGER REFERENCES virtual_keys(id),
     team TEXT,
     requested_model TEXT,
     resolved_provider TEXT,
     resolved_model TEXT,
     status TEXT NOT NULL,
     http_status INTEGER NOT NULL,
     prompt_tokens INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     cost_nano BIGINT NOT NULL DEFAULT 0,
     saved_nano BIGINT NOT NULL DEFAULT 0,
     cache TEXT NOT NULL DEFAULT 'miss',
     cache_state TEXT,
     cache_similarity DOUBLE PRECISION,
     fallback BOOLEAN NOT NULL DEFAULT FALSE,
     route_reason TEXT,
     routed_tier TEXT,
     retries INTEGER NOT NULL DEFAULT 0,
     latency_ms INTEGER NOT NULL DEFAULT 0,
     upstream_ms INTEGER,
     stream BOOLEAN NOT NULL DEFAULT FALSE,
     error_code TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS request_log_key_time ON request_log (key_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS request_log_time ON request_log (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS usage_monthly (
     key_id INTEGER NOT NULL REFERENCES virtual_keys(id),
     month TEXT NOT NULL,
     requests BIGINT NOT NULL DEFAULT 0,
     prompt_tokens BIGINT NOT NULL DEFAULT 0,
     completion_tokens BIGINT NOT NULL DEFAULT 0,
     cost_nano BIGINT NOT NULL DEFAULT 0,
     cache_hits BIGINT NOT NULL DEFAULT 0,
     rejected BIGINT NOT NULL DEFAULT 0,
     errors BIGINT NOT NULL DEFAULT 0,
     PRIMARY KEY (key_id, month)
   )`,
  `CREATE TABLE IF NOT EXISTS cache_entries (
     id BIGSERIAL PRIMARY KEY,
     key_id INTEGER NOT NULL REFERENCES virtual_keys(id),
     scope_hash TEXT NOT NULL,
     alias TEXT NOT NULL,
     params_hash TEXT NOT NULL,
     prompt_hash TEXT NOT NULL,
     embedding JSONB NOT NULL,
     response JSONB NOT NULL,
     cost_nano BIGINT NOT NULL DEFAULT 0,
     hit_count INTEGER NOT NULL DEFAULT 0,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     expires_at TIMESTAMPTZ NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS cache_entries_key ON cache_entries (key_id)`,
];

export async function migrate(db: Db): Promise<void> {
  for (const statement of STATEMENTS) await db.query(statement);
}
