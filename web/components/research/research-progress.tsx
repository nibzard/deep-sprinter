import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { RunPhase } from '../../lib/research-contract';
import type { ResearchState } from '../../lib/research-state';
import { Findings } from './findings';

const PHASE_LABELS: Record<RunPhase, string> = {
  discovering: 'Discovering',
  investigating: 'Investigating',
  checking: 'Checking evidence',
  writing: 'Writing the report',
};

function elapsedLabel(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, '0');
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${remainder}`;
}

function Elapsed({ startedAt, running }: { startedAt: string | null; running: boolean }): ReactElement {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (startedAt === null) return;
    const readClock = (): void => setNow(Date.now());
    readClock();
    if (!running) return;
    const timer = window.setInterval(readClock, 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt, running]);

  const start = startedAt === null ? NaN : Date.parse(startedAt);
  if (now === null || !Number.isFinite(start)) return <span aria-label="Elapsed time unavailable">—</span>;
  const seconds = Math.max(0, Math.floor((now - start) / 1_000));
  return <time dateTime={`PT${seconds}S`}>{elapsedLabel(seconds)}</time>;
}

function progressLabel(state: ResearchState, error: string | null): string {
  if (error !== null) return 'Research updates unavailable';
  switch (state.status) {
    case null: return 'Submitting your question';
    case 'queued': return 'Waiting to start';
    case 'completed': return 'Research complete';
    case 'partial': return 'Research ended with partial results';
    case 'failed': return 'Research failed';
    case 'cancelled': return 'Research cancelled';
    default: return state.runPhase === null ? 'Waiting for a phase update' : PHASE_LABELS[state.runPhase];
  }
}

export function ResearchProgress({ state, busy, error }: {
  state: ResearchState;
  busy: boolean;
  error: string | null;
}): ReactElement {
  return (
    <section className="research-progress" aria-labelledby="progress-heading">
      <div className="progress-header">
        <h2 id="progress-heading">Research progress</h2>
        <p className="phase-line" role="status">{progressLabel(state, error)}</p>
        {error !== null && <p className="progress-error" role="alert">{error}</p>}
        {state.phase === 'failed' && state.reason && <p className="progress-error">{state.reason}</p>}
        <dl className="progress-stats">
          <div><dt>Elapsed time</dt><dd><Elapsed startedAt={state.startedAt} running={busy} /></dd></div>
          <div><dt>Active branches</dt><dd>{state.status === null ? '—' : state.stats.activeBranches}</dd></div>
          <div><dt>Distinct sources examined</dt><dd>{state.status === null ? '—' : state.stats.sourcesExamined}</dd></div>
        </dl>
      </div>
      <Findings findings={state.findings} />
    </section>
  );
}
