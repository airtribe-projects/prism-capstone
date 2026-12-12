import { createHash } from 'node:crypto';
import type { CacheRow, CacheState, Store } from '../db/store.js';
import { contentText, lastUserIndex } from '../http/messages.js';
import type { ChatMessage, UpstreamCompletion } from '../providers/types.js';
import { cosine, type Embedder } from './embedder.js';
import { isTimeSensitive, normalizePrompt } from './policy.js';

/**
 * Per-key semantic cache.
 *
 * An entry may answer a request only if ALL of these hold:
 *   1. same virtual key              — one tenant can never read another tenant's answers (isolation)
 *   2. same conversation scope       — system prompt + every earlier turn must match exactly; only the
 *                                       FINAL user message is compared semantically
 *   3. same alias/model name         — a `smart` answer is not served for a `fast` request
 *   4. same generation parameters    — temperature, max_tokens, stop, … (stream flag excluded)
 *   5. cosine(embedding) >= the key's similarity_threshold
 *
 * Lookup is an in-memory scan of ONE key's entries (bounded by maxEntriesPerKey), hydrated from the
 * database at startup; every write goes to the database first so the cache survives restarts.
 * Known limit: a brute-force scan per request is fine for hundreds of entries per key; beyond that a
 * vector index (pgvector / HNSW) would replace it (see docs/DESIGN_DECISIONS.md).
 */

export interface CachePlan {
  keyId: number;
  scopeHash: string;
  alias: string;
  paramsHash: string;
  promptHash: string;
  embedding: number[];
  threshold: number;
}

export interface CacheBypass {
  bypass: CacheState;
}

export interface CacheHit {
  entryId: number;
  response: UpstreamCompletion;
  similarity: number;
  /** what the original (miss) request cost: reported as "saved" for this hit */
  costNano: number;
}

export interface CacheOptions {
  maxEntriesPerKey: number;
  ttlHours: number;
  embedTimeoutMs?: number;
  now?: () => Date;
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const MAX_EMBED_CHARS = 2000;

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}

export class SemanticCache {
  private readonly byKey = new Map<number, CacheRow[]>();
  private readonly now: () => Date;

  constructor(
    private readonly store: Store,
    readonly embedder: Embedder,
    private readonly opts: CacheOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  async init(): Promise<void> {
    await this.store.deleteExpiredCacheEntries();
    for (const row of await this.store.loadCacheEntries()) this.bucket(row.keyId).push(row);
  }

  private bucket(keyId: number): CacheRow[] {
    let b = this.byKey.get(keyId);
    if (!b) {
      b = [];
      this.byKey.set(keyId, b);
    }
    return b;
  }

  /** Decide whether this request is cacheable and compute everything lookup/store need (incl. the embedding). */
  async prepare(input: {
    keyId: number;
    threshold: number;
    alias: string;
    messages: ChatMessage[];
    params: Record<string, unknown>;
  }): Promise<CachePlan | CacheBypass> {
    const { messages } = input;
    const lastIdx = lastUserIndex(messages);
    if (lastIdx === -1) return { bypass: 'bypass_uncacheable' };
    const prompt = contentText(messages[lastIdx]);
    if (!prompt.trim()) return { bypass: 'bypass_uncacheable' };
    if (messages.some((m) => isTimeSensitive(contentText(m)) && m.role === 'user')) return { bypass: 'bypass_uncacheable' };

    let embedding: number[];
    try {
      embedding = await this.embedWithTimeout(prompt.slice(0, MAX_EMBED_CHARS));
    } catch (err) {
      console.error('[cache] embedding failed, bypassing cache:', (err as Error).message);
      return { bypass: 'bypass_error' };
    }

    const context = messages
      .filter((_, i) => i !== lastIdx)
      .map((m) => `${m.role}:${normalizePrompt(contentText(m))}`)
      .join('\n');
    return {
      keyId: input.keyId,
      // the embedder name is part of the scope: vectors from different embedders are never compared
      scopeHash: sha(`${this.embedder.name}\n${context}`),
      alias: input.alias,
      paramsHash: sha(stableStringify(input.params)),
      promptHash: sha(normalizePrompt(prompt)),
      embedding,
      threshold: input.threshold,
    };
  }

  private async embedWithTimeout(text: string): Promise<number[]> {
    const timeoutMs = this.opts.embedTimeoutMs ?? 8000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`embedding timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      return await Promise.race([this.embedder.embed(text), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  lookup(plan: CachePlan): CacheHit | null {
    const now = this.now();
    const entries = this.byKey.get(plan.keyId);
    if (!entries || entries.length === 0) return null;

    let best: CacheRow | null = null;
    let bestSim = -1;
    for (const e of entries) {
      if (e.expiresAt <= now) continue;
      if (e.scopeHash !== plan.scopeHash || e.alias !== plan.alias || e.paramsHash !== plan.paramsHash) continue;
      const sim = e.promptHash === plan.promptHash ? 1 : cosine(e.embedding, plan.embedding);
      if (sim > bestSim) {
        bestSim = sim;
        best = e;
      }
    }
    if (!best || bestSim < plan.threshold) return null;

    best.hitCount += 1;
    best.lastUsedAt = now;
    this.store.touchCacheEntry(best.id).catch(() => undefined);
    return { entryId: best.id, response: best.response as UpstreamCompletion, similarity: Math.min(1, bestSim), costNano: best.costNano };
  }

  /** Store a successful completion. Only clean `stop` completions with text are cached. */
  async put(plan: CachePlan, completion: UpstreamCompletion, costNano: number): Promise<void> {
    const choice = completion.choices?.[0];
    const content = choice?.message?.content;
    if (!content || (choice.finish_reason ?? 'stop') !== 'stop') return;

    const now = this.now();
    const normalized: UpstreamCompletion = {
      id: completion.id,
      object: 'chat.completion',
      created: completion.created,
      model: completion.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: completion.usage,
    };
    const row: Omit<CacheRow, 'id' | 'hitCount'> = {
      keyId: plan.keyId,
      scopeHash: plan.scopeHash,
      alias: plan.alias,
      paramsHash: plan.paramsHash,
      promptHash: plan.promptHash,
      embedding: plan.embedding,
      response: normalized,
      costNano,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: new Date(now.getTime() + this.opts.ttlHours * 3_600_000),
    };
    const id = await this.store.insertCacheEntry(row);

    const bucket = this.bucket(plan.keyId);
    // same signature => replace (mirrors the database upsert), never pile up duplicates
    const dup = bucket.findIndex(
      (e) => e.scopeHash === row.scopeHash && e.alias === row.alias && e.paramsHash === row.paramsHash && e.promptHash === row.promptHash,
    );
    if (dup !== -1) bucket.splice(dup, 1);
    bucket.push({ ...row, id, hitCount: 0 });

    // bounded size: evict the least recently used entries beyond the per-key cap
    if (bucket.length > this.opts.maxEntriesPerKey) {
      bucket.sort((a, b) => a.lastUsedAt.getTime() - b.lastUsedAt.getTime());
      const evicted = bucket.splice(0, bucket.length - this.opts.maxEntriesPerKey);
      await this.store.deleteCacheEntries(evicted.map((e) => e.id)).catch(() => undefined);
    }
  }

  count(keyId?: number): number {
    if (keyId !== undefined) return this.byKey.get(keyId)?.length ?? 0;
    let n = 0;
    for (const b of this.byKey.values()) n += b.length;
    return n;
  }

  entriesByKey(): Map<number, number> {
    return new Map([...this.byKey].map(([k, v]) => [k, v.length]));
  }

  async clear(keyId?: number): Promise<number> {
    const ids: number[] = [];
    for (const [k, rows] of this.byKey) {
      if (keyId !== undefined && k !== keyId) continue;
      ids.push(...rows.map((r) => r.id));
      this.byKey.set(k, []);
    }
    await this.store.deleteCacheEntries(ids);
    return ids.length;
  }
}
