import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from './api';

export const PrismMark = ({ size = 22 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <path d="M16 4 28 26H4z" fill="none" stroke="var(--smart)" strokeWidth="2.6" strokeLinejoin="round" />
    <path d="M2 17h10" stroke="var(--ink-2)" strokeWidth="2" strokeLinecap="round" />
    <path d="M20 14l9-4" stroke="var(--fast)" strokeWidth="2" strokeLinecap="round" />
    <path d="M21 18l8 1" stroke="var(--hit)" strokeWidth="2" strokeLinecap="round" />
    <path d="M20 22l8 6" stroke="var(--bad)" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

export function Chip({ tone, children, plain }: { tone?: string; children: ReactNode; plain?: boolean }) {
  return <span className={`chip ${tone ?? ''} ${plain ? 'plain' : ''}`}>{children}</span>;
}

export function Meter({ value, hot }: { value: number; hot?: boolean }) {
  const w = Math.max(0, Math.min(100, value));
  return (
    <div className={`meter ${hot ? 'hot' : ''}`} role="img" aria-label={`${w.toFixed(0)} percent`}>
      <i style={{ width: `${w}%` }} />
    </div>
  );
}

export interface Loaded<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/** Fetch on mount and whenever `deps` change; optionally poll. 401s bubble up through `onAuthError`. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[], opts: { pollMs?: number; onAuthError?: () => void } = {}): Loaded<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const authRef = useRef(opts.onAuthError);
  authRef.current = opts.onAuthError;

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const result = await fnRef.current();
        if (!cancelled) {
          setData(result);
          setError(null);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) authRef.current?.();
        else setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    run();
    const id = opts.pollMs ? setInterval(run, opts.pollMs) : undefined;
    return () => {
      cancelled = true;
      if (id) clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, opts.pollMs]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

export function ErrorNote({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="callout err" role="alert">
      <b>Could not load data</b>
      <span>{error}. Check that the gateway is running and try again.</span>
    </div>
  );
}
