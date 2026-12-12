/**
 * Gateway error taxonomy. Every rejection returns an OpenAI-style body and each case is
 * distinguishable by `error.type` / `error.code` (documented in docs/API.md).
 *
 *   401 authentication_error   missing_api_key | invalid_api_key | key_disabled
 *   400 invalid_request_error  invalid_json | invalid_request
 *   404 not_found_error        model_not_found
 *   403 model_not_allowed      model_not_allowed
 *   429 rate_limit_exceeded    rate_limit_exceeded      (+ Retry-After)
 *   402 budget_exceeded        budget_exceeded
 *   502 upstream_error         all_providers_failed | upstream_rejected
 *   504 upstream_error         upstream_timeout
 */
export class GatewayError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    message: string,
    public readonly code: string = type,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'GatewayError';
  }

  toBody() {
    return { error: { message: this.message, type: this.type, code: this.code } };
  }
}

export const Errors = {
  missingKey: () =>
    new GatewayError(401, 'authentication_error', 'Missing API key. Send "Authorization: Bearer <virtual-key>".', 'missing_api_key'),
  invalidKey: () => new GatewayError(401, 'authentication_error', 'Invalid API key.', 'invalid_api_key'),
  disabledKey: () => new GatewayError(401, 'authentication_error', 'This API key has been disabled.', 'key_disabled'),
  invalidJson: () => new GatewayError(400, 'invalid_request_error', 'Request body is not valid JSON.', 'invalid_json'),
  invalidRequest: (message: string) => new GatewayError(400, 'invalid_request_error', message, 'invalid_request'),
  modelNotFound: (model: string) =>
    new GatewayError(404, 'not_found_error', `The model or alias '${model}' does not exist.`, 'model_not_found'),
  modelNotAllowed: (model: string) =>
    new GatewayError(403, 'model_not_allowed', `The model or alias '${model}' is not on this key's allowlist.`),
  rateLimited: (limit: number, retryAfterMs: number) =>
    new GatewayError(
      429,
      'rate_limit_exceeded',
      `Rate limit of ${limit} requests per minute exceeded for this key. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`,
      'rate_limit_exceeded',
      { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
    ),
  tokenRateLimited: (limit: number, retryAfterMs: number) =>
    new GatewayError(
      429,
      'rate_limit_exceeded',
      `Token rate limit of ${limit} tokens per minute exceeded for this key. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`,
      'token_rate_limit_exceeded',
      { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
    ),
  budgetExceeded: (budgetUsd: string) =>
    new GatewayError(402, 'budget_exceeded', `Monthly budget of $${budgetUsd} exhausted for this key.`),
  allProvidersFailed: (detail: string) =>
    new GatewayError(502, 'upstream_error', `All providers failed: ${detail}`, 'all_providers_failed'),
  upstreamRejected: (status: number, detail: string) =>
    new GatewayError(400, 'invalid_request_error', `The upstream provider rejected the request (${status}): ${detail}`, 'upstream_rejected'),
};
