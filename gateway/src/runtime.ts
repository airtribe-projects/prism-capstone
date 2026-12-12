import type { Server } from 'node:http';
import { createApp } from './app.js';
import { MongoSink } from './analytics/mongoSink.js';
import { KeyRegistry } from './auth/keys.js';
import { createEmbedder, type Embedder } from './cache/embedder.js';
import { SemanticCache } from './cache/semanticCache.js';
import { loadGatewayConfig, loadPrices, loadSeed, type Env, type GatewayConfig } from './config.js';
import { createDb, type Db } from './db/db.js';
import { migrate } from './db/schema.js';
import { Store } from './db/store.js';
import { BudgetLedger, monthOf } from './limits/budget.js';
import { SlidingTokenLimiter, SlidingWindowLimiter } from './limits/rateLimiter.js';
import type { PriceTable } from './metering/cost.js';
import { OpenAICompatAdapter } from './providers/openaiCompat.js';
import { HealthTracker } from './providers/health.js';
import type { ProviderAdapter } from './providers/types.js';
import { HeuristicRouter } from './routing/auto/classifier.js';
import { JudgedRouter } from './routing/auto/judge.js';
import type { DifficultyRouter } from './routing/auto/types.js';
import { Executor } from './routing/executor.js';

export interface RuntimeOverrides {
  /** replace provider adapters (tests use in-process fakes) */
  adapters?: Map<string, ProviderAdapter>;
  embedder?: Embedder;
  router?: DifficultyRouter;
  config?: GatewayConfig;
  now?: () => Date;
  executor?: { sleep?: (ms: number) => Promise<void>; jitter?: () => number };
  /** replace the analytics sink (tests) */
  sink?: MongoSink | null;
}

export interface Runtime {
  app: ReturnType<typeof createApp>;
  db: Db;
  store: Store;
  keys: KeyRegistry;
  budget: BudgetLedger;
  health: HealthTracker;
  cache: SemanticCache;
  config: GatewayConfig;
  prices: PriceTable;
  router: DifficultyRouter;
  listen(port?: number): Promise<Server>;
  close(): Promise<void>;
}

/** Composition root: builds every component once and wires them together. */
export async function createRuntime(env: Env, overrides: RuntimeOverrides = {}): Promise<Runtime> {
  const prices = loadPrices(env.pricingPath);
  const config = overrides.config ?? loadGatewayConfig(env.configPath, prices);

  const db = await createDb(env.databaseUrl);
  await migrate(db);
  const store = new Store(db);

  await store.upsertSeedKeys(loadSeed(env.seedPath));
  const keys = new KeyRegistry();
  keys.load(await store.loadKeys());

  const budget = new BudgetLedger();
  budget.hydrate(await store.loadMonthSpend(monthOf(overrides.now?.() ?? new Date())));

  const health = new HealthTracker({
    failureThreshold: config.breaker.failureThreshold,
    cooldownMs: config.breaker.cooldownMs,
    windowSeconds: config.degradation.windowSeconds,
    errorRateThreshold: config.degradation.errorRateThreshold,
    p95LatencyMs: config.degradation.p95LatencyMs,
  });

  const adapters = overrides.adapters ?? new Map<string, ProviderAdapter>(config.providers.map((p) => [p.name, new OpenAICompatAdapter(p)]));
  const executor = new Executor({ adapters, health, retry: config.retry, ...overrides.executor });

  const heuristic = new HeuristicRouter();
  const router = overrides.router ?? (env.judge ? new JudgedRouter(heuristic, env.judge) : heuristic);

  const embedder = overrides.embedder ?? createEmbedder(env);
  const cache = new SemanticCache(store, embedder, {
    maxEntriesPerKey: env.cacheMaxEntriesPerKey,
    ttlHours: env.cacheTtlHours,
    now: overrides.now,
  });
  await cache.init();
  embedder.warmup?.().catch((err) => console.error(`[cache] embedder warm-up failed (cache will bypass until it recovers): ${(err as Error).message}`));

  // Optional MongoDB analytics mirror. A failure to connect must not stop the gateway from serving.
  let sink: MongoSink | null = overrides.sink ?? null;
  if (!sink && env.mongoUrl) {
    try {
      sink = await MongoSink.connect(env.mongoUrl, env.mongoDb);
      console.log(`[analytics] mirroring request events to MongoDB database '${env.mongoDb}'`);
    } catch (err) {
      console.error(`[analytics] MongoDB mirror disabled: ${(err as Error).message}`);
    }
  }

  const limiter = new SlidingWindowLimiter();
  const tokenLimiter = new SlidingTokenLimiter();

  const app = createApp({
    chat: { config, prices, keys, store, limiter, tokenLimiter, budget, executor, router, cache, logRequests: env.logRequests, sink, now: overrides.now },
    admin: {
      adminToken: env.adminToken,
      config,
      keys,
      store,
      budget,
      health,
      cache,
      router,
      routingEvalSets: [
        { name: 'dev', path: env.routingEvalPaths[0] },
        { name: 'hold-out', path: env.routingEvalPaths[1] },
      ],
      embedderName: embedder.name,
      analytics: sink,
    },
    consoleDir: env.consoleDir,
  });

  let server: Server | undefined;
  return {
    app, db, store, keys, budget, health, cache, config, prices, router,
    listen: (port = env.port) =>
      new Promise((resolve, reject) => {
        server = app.listen(port, () => resolve(server!));
        server.on('error', reject);
      }),
    close: async () => {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      await sink?.close().catch(() => undefined);
      await db.close();
    },
  };
}
