const TOKEN_KEY = 'prism-admin-token';

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}
export function setToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable: the token lives for this tab only */
  }
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/admin${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${getToken()}`, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => undefined);
  if (!res.ok) throw new ApiError(res.status, body?.error?.message ?? `Request failed (${res.status})`);
  return body as T;
}

/* ---- response shapes (mirror gateway/src/http/admin.ts) ---- */
export interface Provider {
  provider: string;
  state: 'closed' | 'open' | 'half_open';
  healthy: boolean;
  error_rate: number;
  p95_latency_ms: number | null;
  requests?: number;
}
export interface Tenant {
  id: number;
  team: string;
  key_hint: string;
  status: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
  monthly_budget_usd: number;
  budget_used_pct: number | null;
  cache_hits: number;
  rejected: number;
  errors: number;
  cache_entries: number;
  requests_per_minute: number;
  cache_enabled: boolean;
}
export interface Overview {
  month: string;
  tenants: Tenant[];
  totals: { requests: number; cost_usd: number; cache_hits: number; rejected: number; errors: number };
  providers: Provider[];
  embedder: string;
}
export interface LogRow {
  request_id: string;
  virtual_key: string | null;
  team: string | null;
  requested_model: string | null;
  resolved_provider: string | null;
  resolved_model: string | null;
  status: string;
  http_status: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
  saved_usd: number;
  cache: string;
  cache_state: string | null;
  cache_similarity: number | null;
  fallback: boolean;
  route_reason: string | null;
  routed_tier: string | null;
  retries: number;
  latency_ms: number;
  upstream_ms: number | null;
  added_latency_ms: number | null;
  stream: boolean;
  error_code: string | null;
  created_at: string;
}
export interface CacheRowStats {
  key: string | null;
  team: string | null;
  hits: number;
  misses: number;
  hit_rate: number;
  saved_usd: number;
  entries: number;
}
export interface CacheStats {
  embedder: string;
  overall: CacheRowStats;
  keys: CacheRowStats[];
}
export interface EvalResult {
  id: string;
  set: string;
  expected: string;
  routed: string;
  correct: boolean;
  score: number;
  reason: string;
  note?: string;
  prompt: string;
}
export interface EvalSummary {
  set: string;
  total: number;
  correct: number;
  accuracy: number;
  fastAsSmart: number;
  smartAsFast: number;
}
export interface KeyInfo {
  id: number;
  team: string;
  key_hint: string;
  status: string;
  monthly_budget_usd: number;
  spent_usd: number;
  requests_per_minute: number;
  tokens_per_minute: number | null;
  model_allowlist: string[];
  semantic_cache: { enabled: boolean; similarity_threshold: number | null };
  key?: string;
}
