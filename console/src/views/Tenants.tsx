import type { Overview } from '../api';
import { num, usd } from '../format';
import { Chip, Meter } from '../ui';

export function TenantsView({ overview }: { overview: Overview | undefined }) {
  return (
    <>
      <h1>Tenants and spend</h1>
      <p className="lede">Spend this month against each virtual key's budget. A key stops with a 402 once its budget is used up; usage resets on the first request of a new month.</p>
      <div className="panel table-wrap">
        {!overview ? (
          <div className="empty">Loading tenants.</div>
        ) : (
          <table className="nowrap">
            <thead>
              <tr>
                <th>Tenant</th><th>Key</th><th>Budget used</th><th className="n">Requests</th><th className="n">Tokens in/out</th>
                <th className="n">Cache hits</th><th className="n">Rejected</th><th className="n">Failed</th><th>Limit</th>
              </tr>
            </thead>
            <tbody>
              {overview.tenants.map((t) => (
                <tr key={t.id}>
                  <td><b>{t.team}</b> {t.status !== 'active' && <Chip tone="bad">{t.status}</Chip>}</td>
                  <td><code>{t.key_hint}</code></td>
                  <td>
                    <div className="cell-meter">
                      <Meter value={t.budget_used_pct ?? 0} hot={(t.budget_used_pct ?? 0) >= 90} />
                      <small>{usd(t.cost_usd)} of {usd(t.monthly_budget_usd)}{t.budget_used_pct != null ? ` (${t.budget_used_pct.toFixed(t.budget_used_pct < 1 ? 2 : 0)}%)` : ''}</small>
                    </div>
                  </td>
                  <td className="n">{num(t.requests)}</td>
                  <td className="n">{num(t.prompt_tokens)} / {num(t.completion_tokens)}</td>
                  <td className="n">{t.cache_enabled ? num(t.cache_hits) : <span style={{ color: 'var(--ink-2)' }}>cache off</span>}</td>
                  <td className="n">{num(t.rejected)}</td>
                  <td className="n">{num(t.errors)}</td>
                  <td>{t.requests_per_minute} req/min</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
