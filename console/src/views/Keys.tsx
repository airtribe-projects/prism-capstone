import { useState } from 'react';
import { api, type KeyInfo } from '../api';
import { usd } from '../format';
import { Chip, ErrorNote, useLoad } from '../ui';

export function KeysView({ onAuthError }: { onAuthError: () => void }) {
  const keys = useLoad<{ data: KeyInfo[] }>(() => api('/keys'), [], { onAuthError });
  const [fresh, setFresh] = useState<KeyInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ team: '', budget: '5', rpm: '60', allow: 'fast', cache: false, threshold: '0.9' });

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      keys.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.');
    }
  };

  const create = (e: React.FormEvent) => {
    e.preventDefault();
    return act(async () => {
      const created = await api<KeyInfo>('/keys', {
        method: 'POST',
        body: JSON.stringify({
          team: form.team.trim(),
          monthly_budget_usd: Number(form.budget),
          requests_per_minute: Number(form.rpm),
          model_allowlist: form.allow.split(',').map((s) => s.trim()).filter(Boolean),
          semantic_cache: form.cache ? { enabled: true, similarity_threshold: Number(form.threshold) } : { enabled: false },
        }),
      });
      setFresh(created);
      setForm({ ...form, team: '' });
    });
  };

  return (
    <>
      <h1>Keys</h1>
      <p className="lede">Virtual keys are what your teams send in the Authorization header. Secrets are shown once, when a key is created or rotated, and only a hash is stored.</p>
      <ErrorNote error={keys.error} />
      {error && <div className="callout err" role="alert">{error}</div>}
      {fresh?.key && (
        <div className="callout" role="status">
          <b>{fresh.team}: copy this key now, it will not be shown again</b>
          <code style={{ overflowWrap: 'anywhere' }}>{fresh.key}</code>
          <button className="link" onClick={() => setFresh(null)}>I have copied it</button>
        </div>
      )}
      <div className="panel table-wrap">
        {!keys.data ? (
          <div className="empty">Loading keys.</div>
        ) : (
          <table className="nowrap">
            <thead><tr><th>Tenant</th><th>Key</th><th>Models</th><th>Budget</th><th>Limit</th><th>Cache</th><th /></tr></thead>
            <tbody>
              {keys.data.data.map((k) => (
                <tr key={k.id}>
                  <td><b>{k.team}</b> {k.status !== 'active' && <Chip tone="bad">{k.status}</Chip>}</td>
                  <td><code>{k.key_hint}</code></td>
                  <td>{k.model_allowlist.join(', ')}</td>
                  <td>{usd(k.spent_usd)} of {usd(k.monthly_budget_usd)}</td>
                  <td>{k.requests_per_minute} req/min</td>
                  <td>{k.semantic_cache.enabled ? `on, similarity ${k.semantic_cache.similarity_threshold ?? 'default'}` : 'off'}</td>
                  <td className="n" style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn quiet" onClick={() => act(() => api(`/keys/${k.id}/${k.status === 'active' ? 'disable' : 'enable'}`, { method: 'POST' }))}>{k.status === 'active' ? 'Disable' : 'Enable'}</button>{' '}
                    <button className="btn quiet" onClick={() => { if (window.confirm(`Rotate the key for ${k.team}? The current secret stops working immediately.`)) act(async () => setFresh(await api<KeyInfo>(`/keys/${k.id}/rotate`, { method: 'POST' }))); }}>Rotate</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <h2>Create a key</h2>
      <form className="panel form-grid" onSubmit={create}>
        <label className="field"><span>Team name</span><input type="text" required value={form.team} onChange={(e) => setForm({ ...form, team: e.target.value })} /></label>
        <label className="field"><span>Monthly budget (USD)</span><input type="number" min="0" step="any" required value={form.budget} onChange={(e) => setForm({ ...form, budget: e.target.value })} /></label>
        <label className="field"><span>Requests per minute</span><input type="number" min="1" required value={form.rpm} onChange={(e) => setForm({ ...form, rpm: e.target.value })} /></label>
        <label className="field"><span>Allowed models (comma separated)</span><input type="text" required value={form.allow} onChange={(e) => setForm({ ...form, allow: e.target.value })} /></label>
        <label className="toggle"><input type="checkbox" checked={form.cache} onChange={(e) => setForm({ ...form, cache: e.target.checked })} /> Use the semantic cache</label>
        {form.cache && <label className="field"><span>Similarity threshold (0 to 1)</span><input type="number" min="0" max="1" step="0.01" value={form.threshold} onChange={(e) => setForm({ ...form, threshold: e.target.value })} /></label>}
        <button className="btn" type="submit" disabled={!form.team.trim()}>Create key</button>
      </form>
    </>
  );
}
