import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { ResearchClient } from '../../lib/research-client';
import type { ResearchRun, RunPhase, RunUsage, RunUsageBreakdownItem } from '../../lib/research-contract';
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

/** The milliseconds between two reads of the cost of a run that the page follows. */
export const COST_REFRESH_MS = 2_000;

/** A charge in USD with four decimals. A run in Fast mode costs less than a tenth of a dollar. */
export function usdLabel(value: number): string {
  return `$${value.toFixed(4)}`;
}

function workLabelOf(item: RunUsageBreakdownItem): string {
  switch (item.operation) {
    case 'plan': return 'Research planning';
    case 'search': return 'Web search';
    case 'extract': return item.provider === 'direct' ? 'Page and PDF reading' : 'Document extraction';
    case 'extract_claims': return 'Claim extraction';
    case 'analyze': return 'Branch analysis';
    case 'classify': return 'Question classification';
    case 'judge': return 'Evidence and citation checks';
    case 'score': return 'Source scoring';
    case 'synthesize': return 'Report writing';
    default: return item.operation;
  }
}

function tokenLabel(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function durationLabel(ms: number): string {
  return `${(ms / 1_000).toFixed(1)}s`;
}

function CostValue({ usage }: { usage: RunUsage }): ReactElement {
  return (
    <>
      {usdLabel(usage.estimatedCostUsd)}
      {usage.uncertainCostUsd > 0 && (
        <span className="cost-uncertain" title="Calls that reached a provider and stated no charge. The run can cost this much more.">
          {' + up to '}{usdLabel(usage.uncertainCostUsd)}
        </span>
      )}
    </>
  );
}

/** The expandable budget and work breakdown shown when the user clicks Cost after a run finishes. */
function CostBreakdown({ run }: { run: ResearchRun }): ReactElement {
  const { usage, limits, timings } = run;
  const rows = usage.breakdown ?? [];
  const totalKnown = usage.estimatedCostUsd;
  const totalExposure = totalKnown + usage.uncertainCostUsd;
  const budgetPct = limits.maxCostUsd > 0 ? Math.min(100, Math.round((totalKnown / limits.maxCostUsd) * 100)) : 0;
  const stageParts: string[] = [];
  if (timings.researching !== undefined) stageParts.push(`Research ${durationLabel(timings.researching)}`);
  if (timings.synthesizing !== undefined) stageParts.push(`Write ${durationLabel(timings.synthesizing)}`);
  if (timings.verifying !== undefined) stageParts.push(`Verify ${durationLabel(timings.verifying)}`);
  const hasTokens = usage.inputTokens + usage.outputTokens > 0;

  return (
    <div id="cost-breakdown" className="cost-breakdown" role="region" aria-label="Run cost breakdown">
      <div className="cost-summary">
        <div>
          <span className="cost-summary-label">Budget</span>
          <span className="cost-summary-value">
            {usdLabel(totalKnown)} of {usdLabel(limits.maxCostUsd)} ({budgetPct}%)
          </span>
        </div>
        {hasTokens && (
          <div>
            <span className="cost-summary-label">Tokens</span>
            <span className="cost-summary-value">
              {tokenLabel(usage.inputTokens)} in · {tokenLabel(usage.outputTokens)} out
              {usage.cacheReadTokens > 0 ? ` · ${tokenLabel(usage.cacheReadTokens)} cached` : ''}
            </span>
          </div>
        )}
        {stageParts.length > 0 && (
          <div>
            <span className="cost-summary-label">Stages</span>
            <span className="cost-summary-value">{stageParts.join(' · ')}</span>
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="cost-empty">No per-stage provider breakdown was recorded for this run.</p>
      ) : (
        <div className="cost-table-wrap">
          <table className="cost-table">
            <thead>
              <tr>
                <th scope="col">Work</th>
                <th scope="col" className="num">Calls</th>
                <th scope="col" className="num">Tokens</th>
                <th scope="col" className="num">Budget</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const rowExposure = row.estimatedCostUsd + row.uncertainCostUsd;
                const share = totalKnown > 0 ? Math.round((row.estimatedCostUsd / totalKnown) * 100) : 0;
                const barWidth = totalExposure > 0 ? Math.min(100, Math.round((rowExposure / totalExposure) * 100)) : 0;
                const meta = row.model ? `${row.provider} · ${row.model}` : row.provider;
                return (
                  <tr key={`${row.provider}:${row.operation}:${row.model ?? ''}`}>
                    <td>
                      <span className="cost-work-name">{workLabelOf(row)}</span>
                      <span className="cost-work-meta">{meta}</span>
                    </td>
                    <td className="num">
                      <span>{row.attempts}</span>
                      {row.failed > 0 && (
                        <span className="cost-sub">{row.succeeded} ok, {row.failed} failed</span>
                      )}
                    </td>
                    <td className="num">
                      {row.inputTokens + row.outputTokens > 0
                        ? `${tokenLabel(row.inputTokens)} / ${tokenLabel(row.outputTokens)}`
                        : '—'}
                    </td>
                    <td className="num cost-budget-cell">
                      <div className="cost-budget-line">
                        <span>{usdLabel(row.estimatedCostUsd)}</span>
                        {totalKnown > 0 && <span className="cost-share">{share}%</span>}
                      </div>
                      {row.uncertainCostUsd > 0 && (
                        <span className="cost-sub">+ up to {usdLabel(row.uncertainCostUsd)}</span>
                      )}
                      {barWidth > 0 && (
                        <span className="cost-bar" aria-hidden="true">
                          <span style={{ width: `${barWidth}%` }} />
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {usage.uncertainCostUsd > 0 && (
        <p className="cost-footnote">
          Uncertain spend (+ up to {usdLabel(usage.uncertainCostUsd)}) reserves budget for timed-out or interrupted calls that stated no final charge.
        </p>
      )}
    </div>
  );
}

const PHASE_ORDER: readonly RunPhase[] = ['discovering', 'investigating', 'checking', 'writing'];

type Tone = 'live' | 'done' | 'stopped' | 'error';

function progressTone(state: ResearchState, busy: boolean, unavailable: boolean, error: string | null): Tone {
  if (state.phase === 'failed' || unavailable || (error !== null && !busy)) return 'error';
  if (state.phase === 'cancelled' || (state.phase === 'live' && !busy)) return 'stopped';
  if (state.phase === 'report' && state.report?.verificationStatus) return 'done';
  return 'live';
}

/** A decorative track of the four phases of a run. The status line gives the same news to assistive technology. */
function PhaseTrack({ state, tone }: { state: ResearchState; tone: Tone }): ReactElement {
  const current = state.phase === 'report' ? PHASE_ORDER.length : state.runPhase === null ? -1 : PHASE_ORDER.indexOf(state.runPhase);
  return (
    <ol className="phase-track" aria-hidden="true" data-tone={tone}>
      {PHASE_ORDER.map((phase, index) => (
        <li key={phase} data-label={PHASE_LABELS[phase]}
          data-step={index < current ? 'done' : index === current ? 'current' : 'next'} />
      ))}
    </ol>
  );
}

export function ResearchProgress({ state, busy, error, unavailableSince, cancelPending, onCancel, listSources, getRun }: {
  state: ResearchState;
  busy: boolean;
  error: string | null;
  /** The time at which the reads of the API began to fail, while the view tries again. */
  unavailableSince: number | null;
  cancelPending: boolean;
  onCancel: () => void;
  listSources: ResearchClient['listSources'];
  getRun: ResearchClient['getRun'];
}): ReactElement {
  const checked = state.report?.verificationStatus === 'verified' || state.report?.verificationStatus === 'partial';
  const report = state.phase === 'report' && checked ? state.report : null;
  const draft = state.phase === 'live' || state.phase === 'cancelled' ? state.draft : null;
  const hasSidebar = draft !== null && state.findings.length > 0;
  const tone = progressTone(state, busy, unavailableSince !== null, error);
  const followed = busy && state.phase === 'live';
  const [runDetail, setRunDetail] = useState<ResearchRun | null>(null);
  const [costOpen, setCostOpen] = useState(false);

  // Read the run snapshot for cost and breakdown while live, and once more when the run ends.
  useEffect(() => {
    setCostOpen(false);
    if (state.runId === null) {
      setRunDetail(null);
      return;
    }
    const runId = state.runId;
    const controller = new AbortController();
    let latest = true;
    const read = (): void => {
      void getRun(runId, controller.signal).then(
        (run) => { if (latest) setRunDetail(run); },
        () => undefined,
      );
    };
    read();
    if (!followed) return () => { latest = false; controller.abort(); };
    const timer = window.setInterval(read, COST_REFRESH_MS);
    return () => { latest = false; controller.abort(); window.clearInterval(timer); };
  }, [state.runId, followed, getRun]);

  const usage = state.runId !== null && runDetail?.id === state.runId ? runDetail.usage : null;
  const finished = !followed && (
    report !== null
    || state.status === 'completed'
    || state.status === 'partial'
    || state.status === 'failed'
    || state.status === 'cancelled'
  );
  const canExpandCost = finished && runDetail !== null && usage !== null;

  return (
    <section className="research-progress" aria-labelledby="progress-heading">
      <div className="progress-header" data-tone={tone}>
        <h2 id="progress-heading" className="sr-only">Research progress</h2>
        <div className="progress-top">
          <p className="phase-line" role="status">
            <span className="phase-dot" aria-hidden="true" />
            {progressLabel(state, busy, unavailableSince !== null)}
          </p>
          {state.phase === 'live' && state.runId !== null && (
            <button className="cancel-button" type="button" disabled={cancelPending} onClick={onCancel}>
              {cancelPending ? 'Cancelling…' : 'Cancel research'}
            </button>
          )}
        </div>
        <PhaseTrack state={state} tone={tone} />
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
          <div>
            <dt>Cost</dt>
            <dd>
              {usage === null ? '—' : canExpandCost ? (
                <button
                  type="button"
                  className="cost-toggle"
                  aria-expanded={costOpen}
                  aria-controls="cost-breakdown"
                  title={costOpen ? 'Hide cost breakdown' : 'Show cost breakdown by work stage'}
                  onClick={() => setCostOpen((open) => !open)}
                >
                  <CostValue usage={usage} />
                  <svg className="cost-chevron" aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
                    <path d="M4.5 6.5 8 10l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              ) : (
                <CostValue usage={usage} />
              )}
            </dd>
          </div>
        </dl>
        {canExpandCost && costOpen && <CostBreakdown run={runDetail} />}
        {unavailableSince !== null && (
          <p className="progress-error" role="alert">
            Could not reach the research API. This page tries again. The elapsed time stopped at the last update.
          </p>
        )}
        {error !== null && <p className="progress-error" role="alert">{error}</p>}
        {state.phase === 'failed' && state.reason && <p className="progress-error">{state.reason}</p>}
      </div>
      <div className={`research-results${hasSidebar ? ' has-sidebar' : ''}`}>
        {(draft !== null || report !== null) && (
          <ReportPanel runId={state.runId} draft={draft} report={report} caveats={reportCaveats(state)} listSources={listSources}
            streaming={draft !== null && state.phase === 'live' && busy} />
        )}
        {report === null && <Findings findings={state.findings} limit={draft !== null && state.phase === 'live' ? 3 : undefined} />}
      </div>
    </section>
  );
}
