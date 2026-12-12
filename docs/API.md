# Prism API

The data-plane contract is the pack's `docs/API_CONTRACT.md`. This page lists what Prism adds or fixes in detail.

## Data plane

`POST /v1/chat/completions` — OpenAI-compatible. `Authorization: Bearer <virtual key>`.

Accepted body: `model`, `messages` (required), `stream`, and the generation parameters `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, `response_format`. Other fields are dropped; `tools`, `tool_choice`, `functions`, `function_call` and `n != 1` are rejected with `400`.

`model` is an alias (`fast`, `smart`), `auto`, or a concrete model name that appears on the key's allowlist. It must be on the key's allowlist either way.

`GET /v1/models` — the models the calling key may use.

### Response headers (every response, including rejections)

| Header | Value |
|---|---|
| `x-prism-provider` | `alpha/alpha-small` style (`provider/model`); `cache` for a cache hit; `none` for a rejection |
| `x-prism-cache` | `hit` or `miss` |
| `x-prism-fallback` | `true` only when a provider other than the chain's primary served the request |
| `x-prism-cost-usd` | Cost of this request in USD (`0` for hits and rejections). **Not sent on streams** (cost is only known at the end; it is in the log and usage API) |
| `x-prism-request-id` | Correlates with `/admin/logs` |
| `x-prism-route-tier`, `x-prism-route-reason` | Only for `model: auto` |
| `x-prism-cache-similarity` | Only on a cache hit |
| `retry-after` | Seconds, on `429` |

### Errors

OpenAI-shaped: `{"error": {"message", "type", "code"}}`.

| Status | `type` | `code` | Meaning |
|---|---|---|---|
| 400 | `invalid_request_error` | `invalid_json`, `invalid_request` | Malformed body, unsupported parameter |
| 400 | `invalid_request_error` | `upstream_rejected` | The provider itself rejected the request (never retried) |
| 401 | `authentication_error` | `missing_api_key`, `invalid_api_key`, `key_disabled` | Auth failure |
| 402 | `budget_exceeded` | | Monthly budget spent |
| 403 | `model_not_allowed` | | Model not on the key's allowlist |
| 404 | `not_found_error` | `model_not_found` | Unknown model |
| 413 | `invalid_request_error` | `request_too_large` | Body over 1 MB |
| 429 | `rate_limit_exceeded` | | Requests per minute (or tokens per minute) exceeded; see `Retry-After` |
| 502 | `upstream_error` | `all_providers_failed` | Every provider in the chain failed |

## Admin API

All `/admin/*` routes need `Authorization: Bearer <ADMIN_TOKEN>` (default `prism-admin-demo`).

| Route | Purpose |
|---|---|
| `GET /admin/overview` | Per-tenant spend, budget used, counts, provider health, embedder |
| `GET /admin/usage?key=&from=&to=` | Totals for a key (raw key, hint, id or team). `from`/`to` accept `2026-07-01` or a full timestamp; a date-only `to` is inclusive. Without `key`, returns every key. Fields: `requests`, `prompt_tokens`, `completion_tokens`, `cost_usd`, `cost_usd_exact` (string), `cache_hits`, `rejected`, `errors` |
| `GET /admin/logs?key=&status=&limit=` | Request log, newest first (max 500) |
| `GET /admin/cache/stats?key=` | Hits, misses, hit rate, saved USD, stored answers |
| `POST /admin/cache/clear?key=` | Drop cached answers (all, or one key) |
| `GET /admin/providers/health` | Breaker state, error rate and p95 latency per provider |
| `GET /admin/routing/eval` | Runs the router over the dev and hold-out sets |
| `GET /admin/config` | Providers (no credentials), aliases, retry and breaker settings |
| `GET /admin/keys` | Keys (never the secret) |
| `POST /admin/keys` | Create a key. The secret is returned once |
| `POST /admin/keys/:id/disable` · `/enable` · `/rotate` | Key lifecycle; rotate returns the new secret once and kills the old one immediately |
| `GET /admin/analytics?hours=` | Timeline, per-provider and per-tier aggregates from the optional MongoDB mirror (`501` when not configured) |

`GET /health` is unauthenticated and returns `{"status":"ok"}`.
