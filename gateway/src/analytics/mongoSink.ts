import type { LogEntry } from '../db/store.js';

/**
 * Optional analytics mirror (MongoDB).
 *
 * PostgreSQL stays the system of record: keys, the request log that billing and the usage API read,
 * monthly spend and cache entries all need transactions and exact sums. MongoDB gets a denormalised COPY
 * of each request as one self-contained event document, which suits exploratory analytics: the shape
 * can grow (new routing signals, new cache states) without a migration, and aggregation pipelines answer
 * "how is traffic behaving" questions without touching the transactional tables.
 *
 * Guarantees: writes are fire-and-forget (a slow or dead Mongo can never slow down or fail a request),
 * failures are counted and logged once, and nothing in the request path reads from Mongo.
 */
export interface MongoCollectionLike {
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  aggregate(pipeline: Record<string, unknown>[]): { toArray(): Promise<Record<string, unknown>[]> };
  createIndex(spec: Record<string, number>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface EventSink {
  readonly name: string;
  record(entry: LogEntry): void;
  close(): Promise<void>;
}

export function toEvent(e: LogEntry): Record<string, unknown> {
  return {
    request_id: e.requestId,
    created_at: e.createdAt,
    tenant: { key_id: e.keyId, team: e.team },
    request: { model: e.requestedModel, stream: e.stream },
    outcome: { status: e.status, http_status: e.httpStatus, error_code: e.errorCode },
    provider: e.resolvedProvider ? { name: e.resolvedProvider, model: e.resolvedModel, fallback: e.fallback, retries: e.retries } : null,
    route: e.routedTier ? { tier: e.routedTier, reason: e.routeReason } : null,
    cache: { state: e.cacheState, hit: e.cache === 'hit', similarity: e.cacheSimilarity },
    usage: { prompt_tokens: e.promptTokens, completion_tokens: e.completionTokens },
    cost_nano_usd: e.costNano,
    saved_nano_usd: e.savedNano,
    latency_ms: e.latencyMs,
    upstream_ms: e.upstreamMs,
  };
}

export class MongoSink implements EventSink {
  readonly name = 'mongodb';
  private failures = 0;

  constructor(
    private readonly events: MongoCollectionLike,
    private readonly closeFn: () => Promise<void> = async () => undefined,
  ) {}

  /** Connect with the official driver (optional dependency: `npm i mongodb`). */
  static async connect(url: string, dbName: string, ttlDays = 90): Promise<MongoSink> {
    const moduleName = 'mongodb'; // variable: tsc does not need the package unless it is used
    let lib: any;
    try {
      lib = await import(moduleName);
    } catch {
      throw new Error('MONGO_URL is set but the optional package is missing: npm i mongodb');
    }
    const client = new lib.MongoClient(url, { serverSelectionTimeoutMS: 3000 });
    await client.connect();
    const events = client.db(dbName).collection('request_events');
    await events.createIndex({ created_at: -1 });
    await events.createIndex({ 'tenant.team': 1, created_at: -1 });
    await events.createIndex({ created_at: 1 }, { expireAfterSeconds: ttlDays * 86_400 }); // old events age out
    return new MongoSink(events, () => client.close());
  }

  record(entry: LogEntry): void {
    let pending: Promise<unknown>;
    try {
      pending = this.events.insertOne(toEvent(entry));
    } catch (err) {
      this.fail(err);
      return;
    }
    pending.catch((err) => this.fail(err));
  }

  private fail(err: unknown): void {
    if (this.failures++ === 0) console.error(`[analytics] MongoDB write failed (further failures are counted, not logged): ${(err as Error)?.message}`);
  }

  get failedWrites(): number {
    return this.failures;
  }

  async close(): Promise<void> {
    await this.closeFn();
  }

  /** Hour-by-hour traffic, spend and cache behaviour for the last `hours` hours. */
  timeline(hours: number): Promise<Record<string, unknown>[]> {
    const since = new Date(Date.now() - hours * 3_600_000);
    return this.events
      .aggregate([
        { $match: { created_at: { $gte: since } } },
        {
          $group: {
            _id: { $dateTrunc: { date: '$created_at', unit: 'hour' } },
            requests: { $sum: 1 },
            cost_nano_usd: { $sum: '$cost_nano_usd' },
            saved_nano_usd: { $sum: '$saved_nano_usd' },
            cache_hits: { $sum: { $cond: ['$cache.hit', 1, 0] } },
            failures: { $sum: { $cond: [{ $in: ['$outcome.status', ['upstream_error', 'stream_aborted']] }, 1, 0] } },
          },
        },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, hour: '$_id', requests: 1, cost_nano_usd: 1, saved_nano_usd: 1, cache_hits: 1, failures: 1 } },
      ])
      .toArray();
  }

  /** Per provider/model: volume, failovers, retries and latency, for requests a provider actually served. */
  providers(hours: number): Promise<Record<string, unknown>[]> {
    const since = new Date(Date.now() - hours * 3_600_000);
    return this.events
      .aggregate([
        { $match: { created_at: { $gte: since }, provider: { $ne: null } } },
        {
          $group: {
            _id: { provider: '$provider.name', model: '$provider.model' },
            requests: { $sum: 1 },
            served_as_fallback: { $sum: { $cond: ['$provider.fallback', 1, 0] } },
            retries: { $sum: '$provider.retries' },
            avg_latency_ms: { $avg: '$latency_ms' },
            max_latency_ms: { $max: '$latency_ms' },
            cost_nano_usd: { $sum: '$cost_nano_usd' },
          },
        },
        { $sort: { requests: -1 } },
        { $project: { _id: 0, provider: '$_id.provider', model: '$_id.model', requests: 1, served_as_fallback: 1, retries: 1, avg_latency_ms: { $round: ['$avg_latency_ms', 1] }, max_latency_ms: 1, cost_nano_usd: 1 } },
      ])
      .toArray();
  }

  /** Which routing signals send traffic to which tier (the reason string starts with the tier). */
  routing(hours: number): Promise<Record<string, unknown>[]> {
    const since = new Date(Date.now() - hours * 3_600_000);
    return this.events
      .aggregate([
        { $match: { created_at: { $gte: since }, route: { $ne: null } } },
        { $group: { _id: '$route.tier', requests: { $sum: 1 }, cost_nano_usd: { $sum: '$cost_nano_usd' } } },
        { $project: { _id: 0, tier: '$_id', requests: 1, cost_nano_usd: 1 } },
        { $sort: { requests: -1 } },
      ])
      .toArray();
  }
}
