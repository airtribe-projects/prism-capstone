import { useMemo, useState } from 'react';
import { api, type EvalResult, type EvalSummary } from '../api';
import { pct } from '../format';
import { Chip, ErrorNote, useLoad } from '../ui';

const THRESHOLD = 2; // mirrors SMART_THRESHOLD in gateway/src/routing/auto/classifier.ts
const X_MIN = -6;
const X_MAX = 11;
const W = 760;
const PAD = 28;
const R = 6;
const MIN_BAND_H = 92;

const xOf = (score: number) => PAD + ((Math.max(X_MIN, Math.min(X_MAX, score)) - X_MIN) / (X_MAX - X_MIN)) * (W - PAD * 2);

/** greedy beeswarm: stack colliding dots above/below the band centre */
function layout(points: EvalResult[]) {
  const placed: { x: number; y: number }[] = [];
  return [...points]
    .sort((a, b) => a.score - b.score)
    .map((p) => {
      const x = xOf(p.score);
      for (let step = 0; step < 12; step++) {
        const y = step === 0 ? 0 : (step % 2 ? 1 : -1) * Math.ceil(step / 2) * (R * 2 + 1);
        if (placed.every((q) => Math.hypot(q.x - x, q.y - y) >= R * 2 + 0.5)) {
          placed.push({ x, y });
          return { p, x, y };
        }
      }
      placed.push({ x, y: 0 });
      return { p, x, y: 0 };
    });
}

function Strip({ title, summary, rows, onPick, picked }: { title: string; summary?: EvalSummary; rows: EvalResult[]; onPick: (r: EvalResult) => void; picked?: EvalResult }) {
  const dots = useMemo(() => layout(rows), [rows]);
  const reach = dots.reduce((m, d) => Math.max(m, Math.abs(d.y)), 0) + R + 2;
  const BAND_H = Math.max(MIN_BAND_H, Math.round(reach * 2 + 34)); // grow the band so tall stacks are never clipped
  const cy = BAND_H / 2 + 8;
  const ticks = [-4, -2, 0, 2, 4, 6, 8, 10];
  return (
    <section>
      <h2>
        {title}
        {summary && <> <Chip tone={summary.accuracy >= 0.8 ? 'ok' : 'bad'}>{summary.correct} of {summary.total} correct ({pct(summary.accuracy)})</Chip></>}
      </h2>
      <div className="panel strip">
        <svg viewBox={`0 0 ${W} ${BAND_H + 26}`} role="group" aria-label={`${title}: each dot is one prompt placed by difficulty score`}>
          <line className="axis" x1={PAD} x2={W - PAD} y1={BAND_H} y2={BAND_H} />
          {ticks.map((t) => (
            <g key={t}>
              <line className="axis" x1={xOf(t)} x2={xOf(t)} y1={BAND_H} y2={BAND_H + 4} />
              <text x={xOf(t)} y={BAND_H + 17} textAnchor="middle">{t}</text>
            </g>
          ))}
          <line x1={xOf(THRESHOLD)} x2={xOf(THRESHOLD)} y1={4} y2={BAND_H} stroke="var(--ink)" strokeDasharray="4 3" />
          <text x={xOf(THRESHOLD) - 6} y={14} textAnchor="end">cheaper tier</text>
          <text x={xOf(THRESHOLD) + 6} y={14}>stronger tier (score {THRESHOLD} or more)</text>
          {dots.map(({ p, x, y }) => {
            const color = p.expected === 'smart' ? 'var(--smart)' : 'var(--fast)';
            const isPicked = picked?.id === p.id;
            return (
              <circle
                key={`${p.set}-${p.id}`}
                className="pt"
                cx={x}
                cy={cy + y}
                r={isPicked ? R + 2 : R}
                fill={p.correct ? color : 'var(--panel)'}
                stroke={p.correct ? 'var(--panel)' : 'var(--bad)'}
                strokeWidth={p.correct ? 1.5 : 3}
                tabIndex={0}
                role="button"
                aria-label={`${p.id}: expected ${p.expected}, routed ${p.routed}, score ${p.score}${p.correct ? '' : ', misrouted'}`}
                onClick={() => onPick(p)}
                onFocus={() => onPick(p)}
              >
                <title>{`${p.id} score ${p.score}: ${p.prompt.slice(0, 90)}`}</title>
              </circle>
            );
          })}
        </svg>
      </div>
    </section>
  );
}

export function RoutingView({ onAuthError }: { onAuthError: () => void }) {
  const ev = useLoad<{ summaries: EvalSummary[]; results: EvalResult[] }>(() => api('/routing/eval'), [], { onAuthError });
  const [picked, setPicked] = useState<EvalResult>();
  const sets = useMemo(() => [...new Set(ev.data?.results.map((r) => r.set) ?? [])], [ev.data]);
  const misses = ev.data?.results.filter((r) => !r.correct) ?? [];

  return (
    <>
      <h1>Routing</h1>
      <p className="lede">
        The <code>auto</code> model scores how hard a prompt is from what it asks for, not how long it is, and sends it to the cheaper or the stronger tier.
        Each dot is a labelled prompt placed by its score. Teal prompts should stay cheap, violet ones need the stronger tier, and a red ring means the router got it wrong.
      </p>
      <ErrorNote error={ev.error} />
      {ev.loading && !ev.data && <div className="empty panel">Grading the router against the labelled prompts.</div>}
      {sets.map((s) => (
        <Strip key={s} title={s === 'dev' ? 'Pack dev set' : s === 'hold-out' ? 'Hold-out set' : s} summary={ev.data?.summaries.find((x) => x.set === s)} rows={ev.data!.results.filter((r) => r.set === s)} onPick={setPicked} picked={picked} />
      ))}
      <div className="legend">
        <span><i className="dot" style={{ background: 'var(--fast)' }} /> expected cheaper tier</span>
        <span><i className="dot" style={{ background: 'var(--smart)' }} /> expected stronger tier</span>
        <span><i className="dot" style={{ background: 'var(--panel)', border: '3px solid var(--bad)' }} /> misrouted</span>
      </div>
      {picked ? (
        <div className="panel picked" aria-live="polite">
          <div><Chip tone={picked.routed === 'smart' ? 'smart' : 'fast'}>routed to {picked.routed}</Chip> <Chip plain>expected {picked.expected}</Chip> <Chip plain>score {picked.score}</Chip></div>
          <div>{picked.prompt}</div>
          <div style={{ color: 'var(--ink-2)' }}>{picked.reason}{picked.note ? `. Label note: ${picked.note}` : ''}</div>
        </div>
      ) : (
        <p className="lede" style={{ marginTop: 12 }}>Select a dot to read the prompt and the reason for its score.</p>
      )}
      {ev.data && (
        <>
          <h2>Misrouted prompts</h2>
          {misses.length === 0 ? (
            <div className="panel empty">None. Every labelled prompt went to its expected tier. The hold-out set was written by the same author as the classifier, so treat this as an optimistic estimate.</div>
          ) : (
            <div className="panel table-wrap">
              <table>
                <thead><tr><th>Prompt</th><th>Expected</th><th>Routed</th><th>Why</th></tr></thead>
                <tbody>{misses.map((m) => (
                  <tr key={`${m.set}-${m.id}`}><td>{m.prompt.slice(0, 120)}</td><td>{m.expected}</td><td>{m.routed}</td><td>{m.reason}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}
