import { useState } from 'react';
import { api, type CacheRowStats, type CacheStats } from '../api';
import { num, pct, usd } from '../format';
import { ErrorNote, Meter, useLoad } from '../ui';

export function CacheView({ onAuthError }: { onAuthError: () => void }) {
  const stats = useLoad<CacheStats>(() => api('/cache/stats'), [], { pollMs: 5000, onAuthError });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const clear = async (row: CacheRowStats) => {
    if (!row.team || !window.confirm(`Clear every cached answer for ${row.team}? Their next requests will go to the providers.`)) return;
    setBusy(row.team);
    try {
      const r = await api<{ cleared: number }>(`/cache/clear?key=${encodeURIComponent(row.team)}`, { method: 'POST' });
      setNote(`Cleared ${r.cleared} cached answer${r.cleared === 1 ? '' : 's'} for ${row.team}.`);
      stats.reload();
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Could not clear the cache.');
    } finally {
      setBusy(null);
    }
  };

  const o = stats.data?.overall;
  return (
    <>
      <h1>Cache</h1>
      <p className="lede">
        Answers are cached per key. A new prompt reuses a stored answer only when its meaning is close enough to a previous prompt from the same key, with the same conversation, model and settings.
        {stats.data && <> Similarity is measured by <code>{stats.data.embedder}</code>.</>}
      </p>
      <ErrorNote error={stats.error} />
      {note && <div className="callout" role="status">{note}</div>}
      {o && (
        <p className="summary">
          <b>{pct(o.hit_rate)}</b> hit rate across <b>{num(o.hits + o.misses)}</b> cacheable requests, <b>{usd(o.saved_usd)}</b> saved, <b>{num(o.entries)}</b> answers stored.
        </p>
      )}
      <div className="panel table-wrap">
        {!stats.data || stats.data.keys.length === 0 ? (
          <div className="empty">{stats.loading ? 'Loading cache statistics.' : 'No cached traffic yet. Send the same question twice from a key with the cache enabled.'}</div>
        ) : (
          <table className="nowrap">
            <thead>
              <tr><th>Tenant</th><th>Hit rate</th><th className="n">Hits</th><th className="n">Misses</th><th className="n">Saved</th><th className="n">Stored answers</th><th /></tr>
            </thead>
            <tbody>
              {stats.data.keys.map((k) => (
                <tr key={k.team ?? k.key}>
                  <td><b>{k.team}</b></td>
                  <td><div className="cell-meter"><Meter value={k.hit_rate * 100} /><small>{pct(k.hit_rate)}</small></div></td>
                  <td className="n">{num(k.hits)}</td>
                  <td className="n">{num(k.misses)}</td>
                  <td className="n">{usd(k.saved_usd)}</td>
                  <td className="n">{num(k.entries)}</td>
                  <td className="n"><button className="btn quiet" disabled={busy === k.team || k.entries === 0} onClick={() => clear(k)}>Clear cache</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
