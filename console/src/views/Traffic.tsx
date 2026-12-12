import { Fragment, useState } from 'react';
import { api, type LogRow, type Overview, type Provider } from '../api';
import { clock, num, STATUS_LABEL, usd } from '../format';
import { Chip, ErrorNote, useLoad } from '../ui';

const STATUSES = ['ok', 'cache_hit', 'rejected_rate_limit', 'rejected_budget', 'rejected_allowlist', 'rejected_auth', 'rejected_invalid', 'rejected_model', 'upstream_error', 'stream_aborted', 'client_aborted'];

function ProviderCards({ providers }: { providers: Provider[] }) {
  return (
    <div className="providers" aria-label="Provider health">
      {providers.map((p) => {
        const tone = p.state === 'open' ? 'bad' : p.state === 'half_open' || !p.healthy ? 'warn' : 'ok';
        const label = p.state === 'open' ? 'Circuit open' : p.state === 'half_open' ? 'Probing' : p.healthy ? 'Healthy' : 'Degraded';
        return (
          <div className="panel provider" key={p.provider}>
            <div className="name">
              {p.provider} <Chip tone={tone}>{label}</Chip>
            </div>
            <div className="meta">
              Error rate {(p.error_rate * 100).toFixed(0)}%, p95 {p.p95_latency_ms == null ? 'no data' : `${Math.round(p.p95_latency_ms)} ms`}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Detail({ r }: { r: LogRow }) {
  return (
    <dl className="kv">
      <dt>Request</dt><dd><code>{r.request_id}</code></dd>
      <dt>Route</dt><dd>{r.route_reason ?? 'Model was named directly, no routing decision.'}</dd>
      <dt>Cache</dt><dd>{r.cache_state ?? 'not evaluated'}{r.cache_similarity != null ? `, similarity ${r.cache_similarity.toFixed(3)}` : ''}{r.saved_usd > 0 ? `, saved ${usd(r.saved_usd)}` : ''}</dd>
      <dt>Providers</dt><dd>{r.resolved_provider ? `${r.resolved_provider}/${r.resolved_model}` : 'none'}{r.fallback ? ', failed over from the primary' : ''}{r.retries ? `, ${r.retries} retr${r.retries === 1 ? 'y' : 'ies'}` : ''}</dd>
      <dt>Timing</dt><dd>{r.latency_ms} ms total{r.upstream_ms != null ? `, ${r.upstream_ms} ms waiting on providers, ${r.added_latency_ms} ms added by the gateway` : ''}</dd>
      {r.error_code && (<><dt>Error</dt><dd>{r.error_code} (HTTP {r.http_status})</dd></>)}
    </dl>
  );
}

export function TrafficView({ overview, onAuthError }: { overview: Overview | undefined; onAuthError: () => void }) {
  const [team, setTeam] = useState('');
  const [status, setStatus] = useState('');
  const [live, setLive] = useState(true);
  const [open, setOpen] = useState<string | null>(null);
  const qs = new URLSearchParams({ limit: '100' });
  if (team) qs.set('key', team);
  if (status) qs.set('status', status);
  const logs = useLoad<{ data: LogRow[] }>(() => api(`/logs?${qs}`), [team, status], { pollMs: live ? 3000 : undefined, onAuthError });
  const rows = logs.data?.data ?? [];

  return (
    <>
      <h1>Traffic</h1>
      <p className="lede">Every request the gateway handled, newest first. Select a row to see why it was routed, cached or rejected.</p>
      {overview && <ProviderCards providers={overview.providers} />}
      <h2>Requests</h2>
      <div className="bar">
        <label className="field"><span>Tenant</span>
          <select value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">All tenants</option>
            {overview?.tenants.map((t) => <option key={t.id} value={t.team}>{t.team}</option>)}
          </select>
        </label>
        <label className="field"><span>Outcome</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All outcomes</option>
            {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]?.label ?? s}</option>)}
          </select>
        </label>
        <span className="grow" />
        <label className="toggle"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Refresh every 3 s</label>
        <button className="btn quiet" onClick={logs.reload}>Refresh now</button>
      </div>
      <ErrorNote error={logs.error} />
      <div className="panel table-wrap">
        {rows.length === 0 && !logs.loading ? (
          <div className="empty">No requests match. Send one to <code>POST /v1/chat/completions</code> and it will appear here.</div>
        ) : (
          <table className="nowrap">
            <thead>
              <tr>
                <th>Time</th><th>Tenant</th><th>Asked for</th><th>Served by</th><th>Tier</th><th>Outcome</th>
                <th className="n">Tokens in/out</th><th className="n">Cost</th><th className="n">Latency</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const s = STATUS_LABEL[r.status] ?? { label: r.status, tone: 'mute' as const };
                const served = r.cache === 'hit' ? 'cache' : r.resolved_provider ? `${r.resolved_provider}/${r.resolved_model}` : '-';
                const expanded = open === r.request_id;
                return (
                  <Fragment key={r.request_id}>
                    <tr className="click" tabIndex={0} aria-expanded={expanded} onClick={() => setOpen(expanded ? null : r.request_id)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(expanded ? null : r.request_id); } }}>
                      <td>{clock(r.created_at)}</td>
                      <td>{r.team ?? <span style={{ color: 'var(--ink-2)' }}>unknown key</span>}</td>
                      <td>{r.requested_model ?? '-'}{r.stream && <> <Chip plain>stream</Chip></>}</td>
                      <td>{served}{r.fallback && <> <Chip tone="warn">failover</Chip></>}</td>
                      <td>{r.routed_tier ? <Chip tone={r.routed_tier === 'smart' ? 'smart' : 'fast'}>{r.routed_tier}</Chip> : <span style={{ color: 'var(--ink-2)' }}>-</span>}</td>
                      <td><Chip tone={s.tone}>{s.label}</Chip></td>
                      <td className="n">{num(r.prompt_tokens)} / {num(r.completion_tokens)}</td>
                      <td className="n">{usd(r.cost_usd)}</td>
                      <td className="n">{r.latency_ms} ms</td>
                    </tr>
                    {expanded && <tr className="detail"><td colSpan={9}><Detail r={r} /></td></tr>}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
