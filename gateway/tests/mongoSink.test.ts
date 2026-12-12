import { describe, expect, it } from 'vitest';
import { MongoSink, toEvent, type MongoCollectionLike } from '../src/analytics/mongoSink.js';
import type { LogEntry } from '../src/db/store.js';
import { KEYS, chat, startHarness } from './helpers.js';

const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
  requestId: 'req_1', keyId: 1, team: 'search', requestedModel: 'fast', resolvedProvider: 'alpha', resolvedModel: 'alpha-small',
  status: 'ok', httpStatus: 200, promptTokens: 3, completionTokens: 9, costNano: 5_850, savedNano: 0, cache: 'miss', cacheState: 'miss',
  cacheSimilarity: null, fallback: false, routeReason: null, routedTier: null, retries: 0, latencyMs: 12, upstreamMs: 10, stream: false,
  errorCode: null, createdAt: new Date('2026-11-24T10:00:00Z'), ...over,
});

function fakeCollection(opts: { failInsert?: boolean } = {}) {
  const docs: Record<string, unknown>[] = [];
  const pipelines: Record<string, unknown>[][] = [];
  const c: MongoCollectionLike = {
    insertOne: async (d) => {
      if (opts.failInsert) throw new Error('mongo is down');
      docs.push(d);
    },
    aggregate: (p) => {
      pipelines.push(p);
      return { toArray: async () => [{ ok: true }] };
    },
    createIndex: async () => undefined,
  };
  return { c, docs, pipelines };
}

describe('MongoSink (optional analytics mirror)', () => {
  it('maps a request to one denormalised event document', () => {
    const e = toEvent(entry({ routedTier: 'smart', routeReason: 'smart: score 4', fallback: true, retries: 2 }));
    expect(e).toMatchObject({
      request_id: 'req_1',
      tenant: { team: 'search' },
      provider: { name: 'alpha', fallback: true, retries: 2 },
      route: { tier: 'smart' },
      cost_nano_usd: 5_850,
    });
    expect(toEvent(entry({ resolvedProvider: null, resolvedModel: null })).provider).toBeNull();
  });

  it('writes fire-and-forget and never throws when Mongo fails', async () => {
    const { c } = fakeCollection({ failInsert: true });
    const sink = new MongoSink(c);
    expect(() => sink.record(entry())).not.toThrow();
    expect(() => sink.record(entry())).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(sink.failedWrites).toBe(2);
  });

  it('builds aggregation pipelines scoped to a time window', async () => {
    const { c, pipelines } = fakeCollection();
    const sink = new MongoSink(c);
    await sink.timeline(24);
    await sink.providers(24);
    await sink.routing(24);
    expect(pipelines).toHaveLength(3);
    for (const p of pipelines) expect((p[0] as any).$match.created_at.$gte).toBeInstanceOf(Date);
  });

  it('the gateway mirrors requests to the sink and a dead sink never affects responses', async () => {
    const good = fakeCollection();
    const h1 = await startHarness({ overrides: { sink: new MongoSink(good.c) } });
    try {
      const r = await h1.post(chat('hello analytics'), KEYS.research);
      expect(r.status).toBe(200);
      await new Promise((res) => setTimeout(res, 20));
      expect(good.docs).toHaveLength(1);
      expect((good.docs[0] as any).tenant.team).toBe('research');
      const a = await h1.admin('/admin/analytics');
      expect(a.status).toBe(200);
      expect(a.json.source).toBe('mongodb');
    } finally {
      await h1.close();
    }
    const bad = fakeCollection({ failInsert: true });
    const h2 = await startHarness({ overrides: { sink: new MongoSink(bad.c) } });
    try {
      expect((await h2.post(chat('still works'), KEYS.research)).status).toBe(200);
    } finally {
      await h2.close();
    }
  });

  it('analytics endpoint explains how to enable it when Mongo is not configured', async () => {
    const h = await startHarness();
    try {
      const a = await h.admin('/admin/analytics');
      expect(a.status).toBe(501);
      expect(a.json.error.code).toBe('analytics_not_configured');
    } finally {
      await h.close();
    }
  });
});
