# Prism: an LLM gateway with a semantic cache

Prism sits between your teams and your model providers. Teams send OpenAI-style requests with a **virtual key**; Prism enforces what that key may do, answers repeats from a **semantic cache**, routes each request to the cheapest model that can handle it, **fails over** when a provider misbehaves, and records every request so spend can be audited to the last digit.

Built for the Airtribe capstone (AI First Software Developer, Node.js track). The pack's original brief is in `PRISM_PROBLEM_STATEMENT.md` and its README is kept at `docs/PACK_README.md`.

## What it does

| Capability | How it behaves |
| --- | --- |
| **OpenAI-compatible endpoint** | `POST /v1/chat/completions`, streaming and non-streaming, with `x-prism-provider`, `x-prism-cache`, `x-prism-fallback` and `x-prism-cost-usd` on every response |
| **Virtual keys** | Per-key model allowlist, requests/min (sliding window), tokens/min, monthly USD budget; hashed at rest, shown once, rotatable |
| **Routing and failover** | `fast` / `smart` aliases with provider chains; transient errors retry in place with backoff, a down or slow provider is failed over, a per-provider circuit breaker skips known-bad providers |
| `auto` **model** | Scores how hard a prompt is (not how long) and picks the cheap or strong tier; every decision is logged with its reason |
| **Semantic cache** | Per-key, conversation-aware, TTL + size-bounded; hits cost $0 and record the money saved |
| **Metering** | Exact integer nano-USD accounting; the usage API equals the sum of the response headers |
| **Operations console** | Live traffic, provider health, spend vs budget, cache stats, router quality, key management |

## Quick start

Requirements: Node 20.12+ (22 recommended) and Python 3 (only for the pack's mock providers and test scripts). Works in Git Bash on Windows.

```bash
npm run setup          # installs dependencies and builds the console (once)

# terminal 1: the two mock providers (alpha :19001, beta :9002)
npm run mocks

# terminal 2: the gateway on http://localhost:8080
npm start
```

The alpha mock uses port `19001` because Windows may reserve port `9001`.

No database to install: it uses embedded PostgreSQL (PGlite) under `.data/`. Open **http://localhost:8080/console/** (admin token `prism-admin-demo`) and try a request:

```bash
curl -i http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer prism-sk-research-4d5e6f" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Prove that the square root of 2 is irrational."}]}'
```

The `x-prism-route-tier: smart` header and the request in the console's Traffic page show why it went where it did. Seeded keys (from `data/seed_keys.json`): `search`, `research`, `free-tier`, `budget-demo`.

### Verify everything with one command

```bash
npm run verify         # starts mocks + gateway itself; ~1 minute; writes docs/VERIFICATION_REPORT.md
```

It runs the 82 automated tests, the pack's `smoke_test.py` and `load_test.py`, and live drills (provider down, rate-limited, slow, flaky, all down, recovery, stream failover), then writes a report where every number was measured in that run. Run the pieces separately with `npm test`, `npm run eval:routing`, and the pack's scripts:

```bash
python scripts/smoke_test.py --url http://localhost:8080 --key prism-sk-search-1a2b3c --model fast
python scripts/load_test.py  --url http://localhost:8080 --key prism-sk-free-7g8h9i --model fast --requests 30 --concurrency 10 --rpm-limit 10
```

## Measured results

From the last `npm run verify` (full detail in `docs/VERIFICATION_REPORT.md`):

|  | Result |
| --- | --- |
| Automated tests | 82 / 82 (unit + integration; the integration suite also passes against real PostgreSQL 16) |
| Pack smoke test | 17 passed, 0 failed, 1 expected warning (cache pair B, see below) |
| Pack load test (free key, 10 rpm, 30 requests, concurrency 10) | exactly 10 admitted, 20 rejected with 429 |
| Accounting | usage API cost, tokens and cache hits equal the client-side sums exactly (60-request mixed burst) |
| Auto router | 20/20 on the pack set, 40/40 on a separate hold-out set (a "long prompt = hard" rule scores 35% / 50%); see the honesty note in `docs/DESIGN_DECISIONS.md` |
| Failover | primary down / rate-limited / slow: served by the fallback, `x-prism-fallback: true`; 50% flaky primary: 40/40 client requests succeed |
| Gateway overhead | p50 0 ms, p95 1 ms added latency over the mock providers |

### Known limitations (stated plainly)

- **Cache pair B.** The default embedder is an offline lexical stand-in, not a language model. It handles pair A, rejects the near-miss and unrelated prompts, but cannot match the pack's pair B paraphrase. Use a real embedder for the demo (below); the smoke test reports pair B as a soft warning.
- **Single process.** Rate limits, the budget ledger and the cache index are in memory per gateway instance (rebuilt from PostgreSQL where it matters). Running several instances needs a shared store; see design decision 3.
- **Mongo mirror and Docker compose are untested in the build environment** (no Mongo server or Docker daemon was available there); the Mongo code is covered with a fake collection only.
- **Everything was verified against the mock providers.** Use `npm run check:provider` to confirm the adapter against a real API.

## Using a real embedding model (recommended for the demo)

```bash
npm i @huggingface/transformers          # optional dependency, ~25 MB model downloaded on first start
EMBEDDER=transformers npm run probe:embeddings   # prints the similarity of the pack's example pairs
```

The probe shows the gap between pairs that must hit and prompts that must miss, so each key's `similarity_threshold` in `data/seed_keys.json` can be set from measurements. Then `EMBEDDER=transformers npm start` (and `EMBEDDER=transformers npm run verify` for a real-model report). `EMBEDDER=openai` with `EMBEDDINGS_BASE_URL` / `EMBEDDINGS_API_KEY` uses any OpenAI-compatible embeddings endpoint instead.

## Adding a real provider

1. Check it works, spending well under a cent:

   ```bash
   OPENAI_API_KEY=sk-... npm run check:provider        # or PROVIDER_BASE_URL / PROVIDER_API_KEY / PROVIDER_MODEL
   ```
2. Add its models and current prices to `data/model_pricing.json`:

   ```json
   "gpt-4o-mini": { "input_per_1m": 0.15, "output_per_1m": 0.60 }
   ```
3. Register it in `config/gateway.config.json` (the secret stays in the environment):

   ```json
   { "name": "openai", "base_url": "https://api.openai.com/v1", "api_key_env": "OPENAI_API_KEY",
     "models": ["gpt-4o-mini"], "timeout_ms": 20000, "stream_idle_timeout_ms": 20000 }
   ```
4. Put it in an alias chain, for example a new `real` alias (`"real": { "primary": "gpt-4o-mini", "fallbacks": ["alpha-small"] }`) or as a fallback behind an existing alias, then create a key that allows it (console → Keys). Keep traffic tiny: use `max_tokens: 20` while testing.

## Optional: MongoDB analytics mirror

PostgreSQL is the system of record. If you set `MONGO_URL` (and `npm i mongodb`), each request is also copied, fire-and-forget, as one event document into MongoDB, and `GET /admin/analytics` serves aggregation-pipeline summaries (hourly traffic and spend, per-provider latency and failovers, requests per tier). A dead Mongo never affects a request. `docker compose up -d postgres mongo` starts both databases; use `DATABASE_URL=postgresql://prism:prism@localhost:5432/prism` to run on real PostgreSQL.

## Configuration

Everything has a default; see `.env.example` for the full list.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `ADMIN_TOKEN` | `prism-admin-demo` | Token for `/admin/*` and the console |
| `DATABASE_URL` | `pglite://./.data/prism` | `postgresql://…` for real PostgreSQL, `pglite://memory` for a throwaway DB |
| `EMBEDDER` | `lexical` | `lexical`, `transformers` or `openai` |
| `CACHE_TTL_HOURS` / `CACHE_MAX_ENTRIES_PER_KEY` | `168` / `500` | Cache expiry and per-key bound |
| `ROUTER_JUDGE_BASE_URL` (+ `_API_KEY`, `_MODEL`) | unset | Optional LLM tiebreak for borderline `auto` prompts only |
| `MONGO_URL`, `MONGO_DB` | unset, `prism` | Optional analytics mirror |
| `LOG_REQUESTS` | `true` | One JSON line per request on stdout |

Providers, aliases, retry and breaker settings live in `config/gateway.config.json`; tenants in `data/seed_keys.json` (re-applied at every start without touching a key's enabled/disabled state or spend).

## Repository map

| Path | What is there |
| --- | --- |
| `gateway/src/` | The gateway: `http/` (chat pipeline, admin API, SSE), `routing/` (executor, auto router), `cache/`, `limits/`, `providers/`, `db/`, `analytics/` |
| `gateway/tests/` | 82 unit and integration tests (in-process fake providers, real Express app, real database) |
| `console/` | React + Vite operations console |
| `scripts/` | `verify.ts`, `routing_eval.ts`, `embedding_probe.ts`, `real_provider_check.ts`, `run_mocks.ts` and the pack's Python mocks/tests |
| `data/` | Pack data plus `routing_holdout.jsonl` (40 extra labelled prompts) |
| `docs/` | ARCHITECTURE, DESIGN_DECISIONS, API, VERIFICATION_REPORT, and the pack's contract/data-model/evaluation docs |

## Scripts

| Command | Does |
| --- | --- |
| `npm start` / `npm run dev` | Run the gateway / run with file watching |
| `npm run mocks` | Start both mock providers |
| `npm test` | Unit + integration tests (`TEST_DATABASE_URL=postgresql://…` runs them on real PostgreSQL) |
| `npm run verify` | End-to-end verification and report |
| `npm run eval:routing` | Grade the `auto` router on both labelled sets |
| `npm run probe:embeddings` | Show cache similarity for the pack's example pairs with the configured embedder |
| `npm run check:provider` | Try the adapter against a real provider with two tiny requests |
| `npm run typecheck` / `npm run build` | Type-check / compile to `dist/` (`npm run start:prod`) |
| `npm run console:dev` | Console with hot reload on :5173 (proxies the admin API to :8080) |

## Verification Tests 
https://drive.google.com/drive/folders/11zApMdC9EpxVMNaegCst-e2xMWZfnCbc?usp=sharing