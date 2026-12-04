import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { ResearchClient } from '../../lib/research-client';
import type { RunPhase } from '../../lib/research-contract';
import type { ResearchState } from '../../lib/research-state';
import { Findings } from './findings';
import { ReportPanel, reportCaveats } from './report-panel';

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

/** The elapsed time of the run. While the API is unavailable, it stops at `stoppedAt`, the time of the last news of the run. */
function Elapsed({ startedAt, endedAt, stoppedAt, running }: {
  startedAt: string | null;
  endedAt: string | null;
  stoppedAt: number | null;
  running: boolean;
}): ReactElement {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (startedAt === null || !running) return;
    const readClock = (): void => setNow(Date.now());
    readClock();
    const timer = window.setInterval(readClock, 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt, running]);

  const start = startedAt === null ? NaN : Date.parse(startedAt);
  // A run that the view stopped following keeps the time of its last tick.
  const end = endedAt === null ? (running ? now : stoppedAt ?? now) : Date.parse(endedAt);
  if (end === null || !Number.isFinite(start) || !Number.isFinite(end)) return <span aria-label="Elapsed time unavailable">—</span>;
  const seconds = Math.max(0, Math.floor((end - start) / 1_000));
  return <time dateTime={`PT${seconds}S`}>{elapsedLabel(seconds)}</time>;
}

function progressLabel(state: ResearchState, busy: boolean, unavailable: boolean): string {
  // The last phase is not the current phase when the view has no news of the run.
  if (unavailable || (state.phase === 'live' && !busy)) return 'Research updates unavailable';
  if (state.phase === 'report') {
    if (!state.report?.verificationStatus) return 'Waiting for the report';
    if (state.status === 'partial') return 'Research ended with partial results';
    if (state.report.verificationStatus === 'partial') return 'Report available with limitations';
    return state.status === 'completed' ? 'Research complete' : 'Report available';
  }
  switch (state.status) {
    case null: return 'Submitting your question';
    case 'queued': return 'Waiting to start';
    case 'failed': return 'Research failed.';
    case 'cancelled': return 'Research cancelled';
    default: return state.runPhase === null ? 'Waiting for a phase update' : PHASE_LABELS[state.runPhase];
  }
}

export function ResearchProgress({ state, busy, error, unavailableSince, cancelPending, onCancel, listSources }: {
  state: ResearchState;
  busy: boolean;
  error: string | null;
  /** The time at which the reads of the API began to fail, while the view tries again. */
  unavailableSince: number | null;
  cancelPending: boolean;
  onCancel: () => void;
  listSources: ResearchClient['listSources'];
}): ReactElement {
  const checked = state.report?.verificationStatus === 'verified' || state.report?.verificationStatus === 'partial';
  const report = state.phase === 'report' && checked ? state.report : null;
  const draft = state.phase === 'live' || state.phase === 'cancelled' ? state.draft : null;
  const hasSidebar = draft !== null && state.findings.length > 0;
  return (
    <section className="research-progress" aria-labelledby="progress-heading">
      <div className={`progress-header${report !== null ? ' progress-summary' : ''}`}>
        <h2 id="progress-heading">Research progress</h2>
        <p className="phase-line" role="status">{progressLabel(state, busy, unavailableSince !== null)}</p>
        {unavailableSince !== null && (
          <p className="progress-error" role="alert">
            Could not reach the research API. This page tries again. The elapsed time stopped at the last update.
          </p>
        )}
        {error !== null && <p className="progress-error" role="alert">{error}</p>}
        {state.phase === 'failed' && state.reason && <p className="progress-error">{state.reason}</p>}
        <dl className="progress-stats">
          <div>
            <dt>Elapsed time</dt>
            <dd>
              <Elapsed startedAt={state.startedAt} endedAt={state.endedAt} stoppedAt={unavailableSince}
                running={busy && state.phase === 'live' && unavailableSince === null} />
            </dd>
          </div>
          <div><dt>Active branches</dt><dd>{state.status === null ? '—' : state.stats.activeBranches}</dd></div>
          <div><dt>Distinct sources examined</dt><dd>{state.status === null ? '—' : state.stats.sourcesExamined}</dd></div>
        </dl>
        {state.phase === 'live' && state.runId !== null && (
          <button className="cancel-button" type="button" disabled={cancelPending} onClick={onCancel}>
            {cancelPending ? 'Cancelling…' : 'Cancel research'}
          </button>
        )}
      </div>
      <div className={`research-results${hasSidebar ? ' has-sidebar' : ''}`}>
        {(draft !== null || report !== null) && (
          <ReportPanel runId={state.runId} draft={draft} report={report} caveats={reportCaveats(state)} listSources={listSources} />
        )}
        {report === null && <Findings findings={state.findings} limit={draft !== null && state.phase === 'live' ? 3 : undefined} />}
      </div>
    </section>
  );
}
