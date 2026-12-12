export const usd = (n: number): string => (n === 0 ? '$0' : `$${n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '')}`);
export const num = (n: number): string => n.toLocaleString('en-US');
export const pct = (n: number): string => `${(n * 100).toFixed(0)}%`;
export const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour12: false });

export const STATUS_LABEL: Record<string, { label: string; tone: 'ok' | 'hit' | 'warn' | 'bad' | 'mute' }> = {
  ok: { label: 'Served', tone: 'ok' },
  cache_hit: { label: 'Cache hit', tone: 'hit' },
  rejected_auth: { label: 'Rejected: key', tone: 'warn' },
  rejected_invalid: { label: 'Rejected: invalid', tone: 'warn' },
  rejected_model: { label: 'Rejected: model', tone: 'warn' },
  rejected_allowlist: { label: 'Rejected: allowlist', tone: 'warn' },
  rejected_rate_limit: { label: 'Rate limited', tone: 'warn' },
  rejected_budget: { label: 'Over budget', tone: 'warn' },
  upstream_error: { label: 'Provider failed', tone: 'bad' },
  stream_aborted: { label: 'Stream cut off', tone: 'bad' },
  client_aborted: { label: 'Client left', tone: 'mute' },
};
