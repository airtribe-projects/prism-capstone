# Prism architecture

How a request moves through the gateway, what each module owns, and where state lives. Written so every part can be explained out loud.

## The one-paragraph version

Prism is an OpenAI-compatible HTTP gateway. A team authenticates with a **virtual key**; the gateway checks what that key may do (models, request rate, monthly budget), optionally **answers from a semantic cache**, otherwise picks a model tier (explicitly, or with the `auto` difficulty router), calls an upstream provider with **retries and failover**, streams or returns the answer, and writes one **request-log row** that the usage API, the budget and the console all read. PostgreSQL is the system of record; everything on the hot path that must be fast and race-free (rate limiter, budget ledger, cache index) lives in memory and is rebuilt from PostgreSQL at startup.

```
client ──► Express ──► ChatHandler ──────────────────────────────────────────► response
                          │
   1 auth ─ KeyRegistry (in-memory, hash lookup)
   2 validate ─ zod, whitelist of forwarded params
   3 resolve ─ alias (fast/smart) | auto | allowlisted concrete model
   4 allowlist ─ key.allowlist
   5 rate limit ─ SlidingWindowLimiter (+ SlidingTokenLimiter)         → 429 + Retry-After
   6 budget ─ BudgetLedger.admit (reserve input cost)                  → 402
   7 route ─ HeuristicRouter / JudgedRouter  (only for model=auto)
   8 cache ─ SemanticCache.prepare → lookup                           ── hit ─► replay, cost 0
   9 upstream ─ Executor.run(chain)                                    → 502 if all fail
        ├ retry same provider (500/502/504/network/malformed), backoff + jitter
        ├ fail over to next provider (503/429/timeout/401/403/404)
        └ circuit breaker per provider (HealthTracker)
  10 settle ─ price actual usage, BudgetLedger.settle, adjust TPM
  11 record ─ Store.recordRequest  (request_log row + usage_monthly upsert, one transaction)
  12 respond ─ JSON, or SSE already flowing; cache.put on a clean miss
```

## Module map

| Path | Responsibility |
|---|---|
| `gateway/src/server.ts` | Process entry: env, runtime, listen, graceful shutdown. |
| `gateway/src/runtime.ts` | Composition root. Builds every component once; tests build it with fake providers. |
| `gateway/src/app.ts` | Express app factory (routes, console static files, JSON 404 and error handler). |
| `gateway/src/http/chat.ts` | `ChatHandler`: the whole request pipeline above, streaming and non-streaming. |
| `gateway/src/http/admin.ts` | Admin API: overview, usage, logs, cache stats, key management, routing eval, analytics. |
| `gateway/src/http/errors.ts` | One typed `GatewayError` with an OpenAI-style body; every rejection goes through it. |
| `gateway/src/http/sse.ts` | `SseCollector`: observes an upstream SSE byte stream without altering it. |
| `gateway/src/auth/keys.ts` | Virtual keys: SHA-256 hashed at rest, `KeyRegistry` for lookup. |
| `gateway/src/limits/rateLimiter.ts` | Sliding-window request limiter and token limiter. |
| `gateway/src/limits/budget.ts` | `BudgetLedger`: monthly spend with in-flight reservations. |
| `gateway/src/metering/cost.ts` | Integer nano-USD pricing and the one `formatUsd` used for headers and APIs. |
| `gateway/src/providers/openaiCompat.ts` | Adapter for any OpenAI-compatible endpoint; maps HTTP/network failures to typed errors. |
| `gateway/src/providers/health.ts` | Per-provider circuit breaker, error rate and p95 latency window. |
| `gateway/src/routing/executor.ts` | Retry + failover over an ordered chain of providers. |
| `gateway/src/routing/auto/` | `classifier.ts` (heuristic scorer), `judge.ts` (optional LLM tiebreak), `types.ts`. |
| `gateway/src/routing/eval.ts` | Grades a router against labelled prompts without letting it see the labels. |
| `gateway/src/cache/` | `semanticCache.ts` (scoping, TTL, LRU), `embedder.ts` + `lexical.ts` / `transformers.ts` / `openaiEmbedder.ts`, `policy.ts`. |
| `gateway/src/db/` | `db.ts` (pg or PGlite), `schema.ts` (migrations), `store.ts` (all SQL). |
| `gateway/src/analytics/mongoSink.ts` | Optional MongoDB mirror of request events plus aggregation queries. |
| `console/` | React + Vite operations console, served by the gateway at `/console/`. |
| `scripts/` | `verify.ts`, `routing_eval.ts`, `embedding_probe.ts`, `run_mocks.ts`, plus the pack's Python mocks and tests. |

## State: what lives where

| State | Authoritative copy | Hot-path copy | Rebuilt at startup from |
|---|---|---|---|
| Virtual keys, status, limits, allowlist | `virtual_keys` | `KeyRegistry` | `virtual_keys` |
| Request log (billing source of truth) | `request_log` | none | n/a |
| Monthly spend per key | `usage_monthly` (same transaction as the log row) | `BudgetLedger` | `usage_monthly` |
| Request-rate windows | none (ephemeral by design) | `SlidingWindowLimiter` | starts empty |
| Cache entries | `cache_entries` (embedding + response as JSONB) | per-key arrays in `SemanticCache` | `cache_entries` |
| Provider health / breaker | none (ephemeral) | `HealthTracker` | starts closed |
| Analytics events (optional) | MongoDB `request_events` | none | n/a |

Rate-limit windows and breaker state are deliberately not persisted: a restart should not remember a provider as broken or a client as throttled. Persisting them would need a shared store (Redis) the moment more than one gateway process runs; that trade-off is discussed in `DESIGN_DECISIONS.md`.

## Money

All amounts are **integer nano-USD** (1 USD = 1,000,000,000). A price of `$X per 1M tokens` is exactly `X × 1000` nano-USD per token, so cost is `prompt × inputNano + completion × outputNano` with no floating-point arithmetic. The response header, the request log, the monthly spend and the usage API all use the same integer and the same `formatUsd` string conversion, which is why the usage API equals the sum of the client's `x-prism-cost-usd` headers exactly rather than "to within rounding".

## Streaming

1. The upstream stream is **opened** through the same retry/failover executor as a normal call, before any byte reaches the client, so a dead primary fails over transparently.
2. Only then are headers (`x-prism-*`, `text/event-stream`) sent, and raw upstream bytes are written to the client as they arrive, respecting back-pressure.
3. A copy of each chunk goes to `SseCollector`, which assembles the text and reads the provider's usage from the final chunk. Prism asks for it by injecting `stream_options.include_usage`; if a provider omits it, usage falls back to an estimate (≈ 4 characters per token) and is logged as such.
4. **Mid-stream failure** (connection reset, idle timeout, upstream ends without `[DONE]`): failover is impossible once bytes were sent, because splicing two providers' text would corrupt the answer. The client receives a well-formed error event and `[DONE]`, the log row is `stream_aborted`, and the request is **not billed** (the provider never confirmed usage).
5. **Client disconnect**: the upstream request is aborted immediately (no paying for tokens nobody reads) and the row is `client_aborted`.

## Semantic cache

An entry can answer a request only if the **key**, the **conversation scope** (system prompt and all earlier turns, exactly), the **alias**, the **generation parameters** and the **embedder** all match, and the cosine similarity of the final user message reaches that key's `similarity_threshold`. Hits cost `$0`, record the original cost as `saved`, and return the cached text with fresh ids. Time-sensitive prompts ("current", "today", "latest"…) are never read from or written to the cache. Only clean `stop` completions are stored. Embedding failures degrade to a normal miss. See `DESIGN_DECISIONS.md` for why similarity is scoped this narrowly.

## Auto router

`model: "auto"` classifies the prompt, maps `simple`/`complex` to the `fast`/`smart` aliases from the config, then continues down the normal pipeline (so failover, caching and budgets work identically). The decision and its reason are stored on the log row (`routed_tier`, `route_reason`) and returned as `x-prism-route-tier` / `x-prism-route-reason`. The classifier only ever receives messages; labelled sets are scored by `routing/eval.ts` after the fact.

## Failure behaviour at a glance

| Situation | What the client sees | What is logged |
|---|---|---|
| Transient provider error (500/502/504, reset, bad body) | Normal 200, slightly slower | `retries = n`, `fallback = false` |
| Provider down or throttling (503/429) | Normal 200 from the fallback, `x-prism-fallback: true` | `fallback = true` |
| Provider slow (timeout) | 200 from the fallback after ~timeout | `fallback = true` |
| Breaker open | Primary skipped without waiting | `fallback = true` |
| Every provider failed | `502 all_providers_failed` | `upstream_error`, cost 0, budget released |
| Provider rejects the request (400/422) | Same 400 passed through, no retry | `upstream_error` |
| Stream breaks mid-flight | Error event + `[DONE]` | `stream_aborted`, cost 0 |
| Embedder down | Normal 200 (cache bypassed) | `cache_state = bypass_error` |
| PostgreSQL log write fails | Request still succeeds | error on stderr (the request is not lost to the client) |
| MongoDB down | No effect | counted once on stderr |
