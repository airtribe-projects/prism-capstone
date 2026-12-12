# Design decisions

Each entry: what was decided, why, what else was considered, and what it costs. The limitations are stated, not hidden.

## 1. Stack: TypeScript + Express, PostgreSQL as the system of record

TypeScript with strict mode and zod validation at the edge, Express 5 for HTTP (async errors reach the error handler without wrappers), `pg` for PostgreSQL. A gateway is mostly I/O and protocol handling, which Node does well, and one language across gateway, console and tests keeps the project explainable.

**PGlite fallback.** `DATABASE_URL=pglite://…` runs an embedded PostgreSQL (WASM) so the project, the tests and `npm run verify` work with no installation. It is the same SQL dialect; the whole integration suite also passes against a real PostgreSQL 16 (`TEST_DATABASE_URL`).

**MongoDB is optional and secondary.** Keys, the request log, spend and cache entries need transactions and exact sums, so they are in PostgreSQL. A denormalised copy of each request goes to MongoDB (`MONGO_URL`) because event-shaped analytics suit documents and aggregation pipelines, and the shape can evolve without migrations. Writes are fire-and-forget and nothing on the request path reads Mongo. *Limit:* the Mongo mirror is verified with a fake collection only; it has not been run against a live server in this environment.

## 2. Money is an integer (nano-USD)

Floating-point sums drift; "the usage API matches the load test to six decimals" is a weaker claim than "matches exactly". Prices ($ per 1M tokens) convert to an integer of nano-USD per token, so every cost is an integer, the header string is derived by one function, and a 60-request burst reconciles to the last digit. *Cost:* prices are rounded to 0.001 $/1M, which the pack's price table never needs to exceed.

## 3. Rate limiting: a synchronous sliding-window log in memory

Each key keeps the timestamps of its last-minute requests; admit if fewer than `limit`. Because Node runs the check-and-record in a single synchronous step there is no race, and the guarantee is "at most `limit` in **any** 60 s window", which a fixed-window counter cannot give (it admits 2× at a boundary; a test covers that case). 500 concurrent requests against a limit of 37 admit exactly 37.
*Considered:* a Postgres counter (adds a round-trip to every request and needs row locking to be race-free) and a token bucket (allows bursts above the per-minute figure, which the pack's over-admission check forbids).
*Limit:* state is per process. Two gateway instances would each admit `limit`; horizontal scale needs a shared store (Redis with a Lua script) behind the same `tryAcquire` interface.

## 4. Budgets: reserve, then settle

`spent + reserved < budget` is checked and the request's **input** cost is reserved in one synchronous step; the reservation is replaced by the actual cost when the provider reports usage, or released if the request fails. Reserving the *input* cost only is deliberate: reserving a worst-case output would reject the pack's `budget-demo` key's first request (its budget is smaller than one request) and would starve legitimate concurrent traffic.
**Documented overshoot:** output cost is unknown until the end, so the last admitted request can push spend over the budget; the next one is rejected (`402`). The overshoot is bounded by one request's output per in-flight request.
Spend is persisted in `usage_monthly` in the **same transaction** as the log row, so a crash cannot make the budget and the log disagree, and the ledger is rebuilt from it at startup. The month key is UTC `YYYY-MM`; usage resets on the first request of a new month.

## 5. Failover: separate "retry" from "fail over"

| Failure | Action | Reason |
|---|---|---|
| 500, 502, 504, connection reset, malformed body | Retry the **same** provider (≤3 attempts, exponential backoff with jitter) | Usually transient; failing over immediately would shift load for a blip |
| 503, 429, timeout, 401/403/404 | Fail over **immediately** | The provider is telling us it is down, throttling, slow or misconfigured; retrying makes it worse or wastes the client's time |
| 400, 422 | Return the provider's rejection, no retry | The request is wrong; every provider would reject it |

A **circuit breaker** per provider (3 consecutive failures → open for 3 s → one half-open probe) lets a dead or slow primary be skipped entirely instead of costing every request a timeout. The **last** provider in a chain is always tried even when its breaker is open, so the breaker can never convert a degraded system into a total outage. `x-prism-fallback` means "a provider other than the primary served this", not "a retry happened" (retries are logged separately).
*Limit:* until the breaker opens, each request to a slow primary pays one timeout before failing over (up to 3 requests with the default threshold of 3). `npm run verify` measures this: the requests that pay the 2 s timeout are counted, and once the breaker is open later requests complete in a few milliseconds.

## 6. Streaming: forward raw bytes, observe a copy

Parsing and re-serialising every SSE event would add latency and risk subtly changing the protocol. The gateway forwards bytes as they arrive and gives a copy to a collector that learns the text and the final usage. The upstream is opened **before** headers are sent so failover is still possible; after the first byte it is not (see ARCHITECTURE → Streaming). Mid-stream failures end the client's stream with a well-formed error and are **not billed**, because billing for output the provider never confirmed would be guessing; the alternative (billing the estimate) is a one-line change but would break exact reconciliation.
Found by tests: after a client disconnect, `res.write` returns `false` and the `close` event has already fired, so waiting for `drain` would hang the pump and leak the upstream connection. `writeChunk` checks `res.destroyed` first, and a regression test covers it.

## 7. Auto router: score the task, not the length

The pack warns that length alone scores about 60%; on this project's sets it scores 35% (dev) and 50% (hold-out). Difficulty is in *what is asked*, so the classifier:
1. strips long quoted spans (pasted emails, reviews) so payload words do not count,
2. reads only the instruction sentences (first + last two),
3. adds weighted points for reasoning verbs (prove, design, compare, estimate, migrate…), reasoning cues ("show your reasoning", "give three", "most likely causes") and engineering vocabulary (quorum, p99, schema…),
4. subtracts points for mechanical tasks (convert, translate, extract, typo fix, simple look-ups),
5. routes to the strong tier at score ≥ 2.

Weights are hand-set and every decision stores its reason (`score 4 >= 2 (proof +2, …)`), so a wrong route can be debugged by reading one log line. An optional LLM judge (`ROUTER_JUDGE_*`) is consulted **only** for scores in the uncertain band [1, 3) and silently falls back to the heuristic if it fails.
**Measurement honesty.** The pack's 20-prompt set was used while building. A separate 40-prompt hold-out set was written **before** tuning and not used to choose weights. First run: dev 20/20, hold-out 39/40; the single miss was a typo in one of my own vocabulary regexes (`replica`), fixed, giving 40/40. Both sets were written by the same author as the classifier, so these numbers are an optimistic bound; the console's Routing page lists any misroutes and `docs/VERIFICATION_REPORT.md` repeats this caveat. Write ten of your own prompts and add them to `data/routing_holdout.jsonl` for an independent check.
*Limit:* hard-coded English vocabulary; it will not generalise to other languages or domains without new rules or the judge.

## 8. Semantic cache: narrow on purpose

A cache that answers the wrong question is worse than no cache, so a hit needs *all* of: same key, same conversation scope (system prompt and earlier turns, exactly), same alias, same generation parameters, same embedder, and similarity ≥ the key's threshold on the final user message. This is why `search` (0.92) and `free-tier` (0.85) can have different strictness, and why one tenant can never see another's answers (tested). Time-sensitive prompts are never cached; only clean `stop` completions are stored; entries expire (168 h) and each key is capped (500, least-recently-used out). The lookup is a brute-force scan over **one key's** entries, which is fine for hundreds of entries; beyond that, replace it with pgvector/HNSW behind the same `lookup` method.

**Embedders.** The interface is `embed(text) → vector`. Three implementations: `lexical` (default, offline, deterministic: hashed bag of normalised words with stop-words, stemming, a small synonym table and how-to question normalisation), `transformers` (local MiniLM) and `openai` (any `/v1/embeddings`). **The lexical embedder is a stand-in, not a semantic model.** It reproduces the pack's pair A paraphrase (similarity 1.0) and rejects the near-miss (0.75) and unrelated prompts (0), but pair B scores 0.75 and misses, which the smoke test reports as an expected soft warning. With a real model, run `npm run probe:embeddings` and set each key's threshold from the measured gap between pairs that must hit and prompts that must miss, rather than guessing.

## 9. Observability: one row per request, everything derivable from it

`request_log` records the key, requested and resolved model/provider, status, tokens, cost and saved cost, cache state and similarity, routing decision and reason, fallback, retries, total latency, upstream latency and stream/error flags. The usage API, the console and the budget all read it (or its transactional twin `usage_monthly`), so they cannot disagree. Added latency is `latency − upstream wait`; in the verify run it is ≈0–1 ms. Logs never contain raw keys (only a hint such as `prism-sk…2b3c`) or provider credentials. For non-streaming requests the log row is written **before** the response is sent, so a client that immediately queries the usage API always sees its own request (an integration test against real PostgreSQL caught the opposite ordering). For streams, totals are visible once the stream's connection closes.

## 10. Security choices

Virtual keys are SHA-256 hashed at rest and shown once on creation/rotation; rotation kills the old secret immediately. Admin comparisons use constant-time digest comparison. Provider credentials come from the environment (`api_key_env`) and are never logged or echoed (`/admin/config` omits them). Requests are limited to 1 MB; unsupported parameters are rejected rather than forwarded blindly (the forward list is a whitelist).
*Not built:* TLS termination (put a reverse proxy in front), per-IP limits, key scopes beyond model allowlists, audit log of admin actions.

## 11. Things deliberately not built

| Not built | Why |
|---|---|
| Tool/function calling pass-through | Out of the pack's scope; rejected with a clear 400 rather than half-supported |
| Quality-based escalation (retry on a refusal with a stronger model) | The mock's `[refuse]` trigger exists for it; skipped to keep the verified surface small. Natural next step: detect refusal text in the executor result and re-run on the `smart` chain |
| Multi-instance coordination | Needs a shared store for limits, budget and cache (see 3, 4, 8) |
| Request-body logging | Privacy; the log stores metadata only |
| Authentication for the console beyond the admin token | Single operator model |

## 12. What I would do next

1. Shared state in Redis (limiter, ledger) to run several gateway instances.
2. pgvector for the cache index and a real-model similarity calibration report in CI.
3. A real provider adapter test suite recorded against OpenAI/Anthropic-compatible endpoints.
4. Escalation on refusal, and a learned router trained from logged outcomes.
