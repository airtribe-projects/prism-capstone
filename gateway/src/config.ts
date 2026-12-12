import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { PriceTable } from './metering/cost.js';

/* ------------------------------------------------------------------ */
/* Environment                                                         */
/* ------------------------------------------------------------------ */

export interface Env {
  port: number;
  /** postgres://… for PostgreSQL, or pglite://memory / pglite://./.data/prism for the embedded fallback */
  databaseUrl: string;
  adminToken: string;
  configPath: string;
  pricingPath: string;
  seedPath: string;
  routingEvalPaths: string[];
  consoleDir: string;
  embedder: 'lexical' | 'transformers' | 'openai';
  embeddingsBaseUrl?: string;
  embeddingsApiKey?: string;
  embeddingsModel: string;
  transformersModel: string;
  cacheMaxEntriesPerKey: number;
  cacheTtlHours: number;
  judge?: { baseUrl: string; apiKey: string; model: string; timeoutMs: number; band: [number, number] };
  logRequests: boolean;
  mongoUrl?: string;
  mongoDb: string;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const root = process.cwd();
  const judgeBase = source.ROUTER_JUDGE_BASE_URL;
  return {
    port: Number(source.PORT ?? 8080),
    databaseUrl: source.DATABASE_URL ?? 'pglite://./.data/prism',
    adminToken: source.ADMIN_TOKEN ?? 'prism-admin-demo',
    configPath: resolve(root, source.CONFIG_PATH ?? 'config/gateway.config.json'),
    pricingPath: resolve(root, source.PRICING_PATH ?? 'data/model_pricing.json'),
    seedPath: resolve(root, source.SEED_PATH ?? 'data/seed_keys.json'),
    routingEvalPaths: [
      resolve(root, 'data/routing_eval.jsonl'),
      resolve(root, 'data/routing_holdout.jsonl'),
    ],
    consoleDir: resolve(root, source.CONSOLE_DIR ?? 'console/dist'),
    embedder: (source.EMBEDDER as Env['embedder']) ?? 'lexical',
    embeddingsBaseUrl: source.EMBEDDINGS_BASE_URL,
    embeddingsApiKey: source.EMBEDDINGS_API_KEY,
    embeddingsModel: source.EMBEDDINGS_MODEL ?? 'text-embedding-3-small',
    transformersModel: source.TRANSFORMERS_MODEL ?? 'Xenova/all-MiniLM-L6-v2',
    cacheMaxEntriesPerKey: Number(source.CACHE_MAX_ENTRIES_PER_KEY ?? 500),
    cacheTtlHours: Number(source.CACHE_TTL_HOURS ?? 168),
    judge: judgeBase
      ? {
          baseUrl: judgeBase,
          apiKey: source.ROUTER_JUDGE_API_KEY ?? '',
          model: source.ROUTER_JUDGE_MODEL ?? 'gpt-4o-mini',
          timeoutMs: Number(source.ROUTER_JUDGE_TIMEOUT_MS ?? 4000),
          band: [Number(source.ROUTER_JUDGE_BAND_LOW ?? 1), Number(source.ROUTER_JUDGE_BAND_HIGH ?? 3)],
        }
      : undefined,
    logRequests: (source.LOG_REQUESTS ?? 'true') !== 'false',
    mongoUrl: source.MONGO_URL || undefined,
    mongoDb: source.MONGO_DB ?? 'prism',
  };
}

/* ------------------------------------------------------------------ */
/* Gateway config (providers, aliases, retry policy)                   */
/* ------------------------------------------------------------------ */

const providerSchema = z.object({
  name: z.string().min(1),
  base_url: z.string().url(),
  api_key: z.string().optional(),
  /** read the secret from this environment variable instead of the file */
  api_key_env: z.string().optional(),
  /** explicit model list; falls back to the "<provider>-<size>" naming convention */
  models: z.array(z.string()).optional(),
  timeout_ms: z.number().int().positive().optional(),
  stream_idle_timeout_ms: z.number().int().positive().optional(),
});

const tierAliasSchema = z.object({ primary: z.string(), fallbacks: z.array(z.string()).default([]) });
const autoAliasSchema = z.object({
  route_by_difficulty: z.object({ simple: z.string(), complex: z.string() }),
});

const configSchema = z.object({
  providers: z.array(providerSchema).min(1),
  model_aliases: z.record(z.string(), z.union([autoAliasSchema, tierAliasSchema])),
  retry: z
    .object({
      max_attempts: z.number().int().min(1).default(3),
      initial_backoff_ms: z.number().int().min(0).default(200),
      backoff_multiplier: z.number().min(1).default(2),
    })
    .default({}),
  breaker: z
    .object({
      failure_threshold: z.number().int().min(1).default(3),
      cooldown_ms: z.number().int().min(0).default(3000),
    })
    .default({}),
  degradation: z
    .object({
      error_rate_threshold: z.number().default(0.5),
      window_seconds: z.number().default(60),
      p95_latency_ms: z.number().default(5000),
    })
    .default({}),
});

export interface ResolvedProvider {
  name: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  streamIdleTimeoutMs: number;
  models?: string[];
}

export interface TierAlias {
  primary: string;
  fallbacks: string[];
}

export interface GatewayConfig {
  providers: ResolvedProvider[];
  /** tier aliases such as fast/smart: primary model + ordered fallbacks */
  aliases: Record<string, TierAlias>;
  /** the "auto" alias: which tier alias to use for simple/complex prompts */
  auto?: { name: string; simple: string; complex: string };
  retry: { maxAttempts: number; initialBackoffMs: number; backoffMultiplier: number };
  breaker: { failureThreshold: number; cooldownMs: number };
  degradation: { errorRateThreshold: number; windowSeconds: number; p95LatencyMs: number };
}

export function providerForModel(cfg: GatewayConfig, model: string): ResolvedProvider | undefined {
  const explicit = cfg.providers.find((p) => p.models?.includes(model));
  if (explicit) return explicit;
  const prefix = model.includes('-') ? model.slice(0, model.lastIndexOf('-')) : model;
  return cfg.providers.find((p) => p.name === prefix);
}

export function parseGatewayConfig(raw: unknown, prices: PriceTable, env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = configSchema.parse(raw);

  const providers: ResolvedProvider[] = parsed.providers.map((p) => {
    const apiKey = (p.api_key_env ? env[p.api_key_env] : undefined) ?? p.api_key ?? '';
    return {
      name: p.name,
      baseUrl: p.base_url.replace(/\/+$/, ''),
      apiKey,
      timeoutMs: p.timeout_ms ?? 10_000,
      streamIdleTimeoutMs: p.stream_idle_timeout_ms ?? 10_000,
      models: p.models,
    };
  });

  const names = new Set<string>();
  for (const p of providers) {
    if (names.has(p.name)) throw new Error(`Duplicate provider name: ${p.name}`);
    names.add(p.name);
  }

  const aliases: Record<string, TierAlias> = {};
  let auto: GatewayConfig['auto'];
  for (const [name, def] of Object.entries(parsed.model_aliases)) {
    if ('route_by_difficulty' in def) {
      auto = { name, simple: def.route_by_difficulty.simple, complex: def.route_by_difficulty.complex };
    } else {
      aliases[name] = { primary: def.primary, fallbacks: def.fallbacks };
    }
  }

  const cfg: GatewayConfig = {
    providers,
    aliases,
    auto,
    retry: {
      maxAttempts: parsed.retry.max_attempts,
      initialBackoffMs: parsed.retry.initial_backoff_ms,
      backoffMultiplier: parsed.retry.backoff_multiplier,
    },
    breaker: { failureThreshold: parsed.breaker.failure_threshold, cooldownMs: parsed.breaker.cooldown_ms },
    degradation: {
      errorRateThreshold: parsed.degradation.error_rate_threshold,
      windowSeconds: parsed.degradation.window_seconds,
      p95LatencyMs: parsed.degradation.p95_latency_ms,
    },
  };

  // Cross-validation: every model in every chain must be priced and served by a registered provider.
  for (const [alias, def] of Object.entries(aliases)) {
    for (const model of [def.primary, ...def.fallbacks]) {
      if (!prices.has(model)) throw new Error(`Alias '${alias}' references unpriced model '${model}'`);
      if (!providerForModel(cfg, model)) throw new Error(`Alias '${alias}' model '${model}' has no registered provider`);
    }
  }
  if (auto) {
    for (const tier of [auto.simple, auto.complex]) {
      if (!aliases[tier]) throw new Error(`Auto alias routes to unknown tier alias '${tier}'`);
    }
  }
  return cfg;
}

export function loadGatewayConfig(path: string, prices: PriceTable): GatewayConfig {
  return parseGatewayConfig(JSON.parse(readFileSync(path, 'utf8')), prices);
}

export function loadPrices(path: string): PriceTable {
  return PriceTable.fromJson(JSON.parse(readFileSync(path, 'utf8')));
}

/* ------------------------------------------------------------------ */
/* Seed tenants                                                        */
/* ------------------------------------------------------------------ */

const seedSchema = z.object({
  tenants: z.array(
    z.object({
      team: z.string(),
      virtual_key: z.string(),
      monthly_budget_usd: z.number().nonnegative(),
      rate_limit: z.object({
        requests_per_minute: z.number().int().positive(),
        tokens_per_minute: z.number().int().positive().optional(),
      }),
      model_allowlist: z.array(z.string()),
      semantic_cache: z.object({
        enabled: z.boolean(),
        similarity_threshold: z.number().gt(0).lte(1).optional(),
      }),
    }),
  ),
});

export type SeedTenant = z.infer<typeof seedSchema>['tenants'][number];

export function loadSeed(path: string): SeedTenant[] {
  return seedSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).tenants;
}
