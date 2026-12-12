import { useState } from 'react';
import { api, getToken, setToken, type Overview } from './api';
import { Chip, ErrorNote, PrismMark, useLoad } from './ui';
import { CacheView } from './views/Cache';
import { KeysView } from './views/Keys';
import { RoutingView } from './views/Routing';
import { TenantsView } from './views/Tenants';
import { TrafficView } from './views/Traffic';
import { usd } from './format';

const VIEWS = [
  { id: 'traffic', label: 'Traffic' },
  { id: 'tenants', label: 'Tenants and spend' },
  { id: 'cache', label: 'Cache' },
  { id: 'routing', label: 'Routing' },
  { id: 'keys', label: 'Keys' },
] as const;
type ViewId = (typeof VIEWS)[number]['id'];

function Login({ onDone }: { onDone: () => void }) {
  const [token, setLocal] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setToken(token.trim());
    try {
      await api('/overview');
      onDone();
    } catch (err) {
      setToken('');
      setError(err instanceof Error ? err.message : 'Sign-in failed');
    }
  };
  return (
    <div className="login">
      <form className="panel" onSubmit={submit}>
        <h1>
          <PrismMark size={28} /> Prism console
        </h1>
        <p className="lede" style={{ margin: 0 }}>
          Enter the admin token to see traffic, spend and routing. The demo default is <code>prism-admin-demo</code>; set <code>ADMIN_TOKEN</code> on the gateway to change it.
        </p>
        <label className="field">
          <span>Admin token</span>
          <input type="password" value={token} onChange={(e) => setLocal(e.target.value)} autoFocus autoComplete="off" />
        </label>
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn" type="submit" disabled={!token.trim()}>Open console</button>
      </form>
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState(() => getToken() !== '');
  const signOut = () => {
    setToken('');
    setAuthed(false);
  };
  return authed ? <Shell signOut={signOut} /> : <Login onDone={() => setAuthed(true)} />;
}

function Shell({ signOut }: { signOut: () => void }) {
  const [view, setView] = useState<ViewId>('traffic');
  const summary = useLoad<Overview>(() => api('/overview'), [], { pollMs: 5000, onAuthError: signOut });

  const t = summary.data?.totals;
  return (
    <div className="app">
      <aside className="rail">
        <div className="brand">
          <PrismMark /> Prism
        </div>
        <nav aria-label="Console sections">
          {VIEWS.map((v) => (
            <button key={v.id} className="nav" aria-current={view === v.id ? 'page' : undefined} onClick={() => setView(v.id)}>
              {v.label}
            </button>
          ))}
        </nav>
        <div className="foot">
          {summary.data && <span>Embedder: <code>{summary.data.embedder}</code></span>}
          <button className="link" onClick={signOut}>Sign out</button>
        </div>
      </aside>
      <main>
        <ErrorNote error={summary.error} />
        {t && (
          <p className="summary">
            <b>{t.requests.toLocaleString()}</b> requests in {summary.data!.month}, <b>{usd(t.cost_usd)}</b> spent,{' '}
            <b>{t.cache_hits.toLocaleString()}</b> answered from cache, <b>{t.rejected.toLocaleString()}</b> rejected,{' '}
            <b>{t.errors.toLocaleString()}</b> failed upstream.
          </p>
        )}
        {view === 'traffic' && <TrafficView overview={summary.data} onAuthError={signOut} />}
        {view === 'tenants' && <TenantsView overview={summary.data} />}
        {view === 'cache' && <CacheView onAuthError={signOut} />}
        {view === 'routing' && <RoutingView onAuthError={signOut} />}
        {view === 'keys' && <KeysView onAuthError={signOut} />}
      </main>
    </div>
  );
}

export { Chip };
