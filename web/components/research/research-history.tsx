// ABOUTME: Shows the list of the research runs of the user, from the newest to the oldest, one page at a time.
// ABOUTME: The user selects a run in the list to open its report again.
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { ResearchClient } from '../../lib/research-client';
import type { ResearchRun, RunStatus } from '../../lib/research-contract';

/** The count of runs in each page of the history. */
export const HISTORY_PAGE_SIZE = 20;

const STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Waiting to start',
  running: 'In progress',
  finalizing: 'Writing report',
  completed: 'Report ready',
  partial: 'Partial report',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function dateLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

interface ResearchHistoryProps {
  listRuns: ResearchClient['listRuns'];
  onOpen: (runId: string) => void;
}

export function ResearchHistory({ listRuns, onOpen }: ResearchHistoryProps): ReactElement {
  const [runs, setRuns] = useState<ResearchRun[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);

  const load = useCallback(async (cursor?: string): Promise<void> => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const page = await listRuns({ limit: HISTORY_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }, controller.signal);
      if (controller.signal.aborted) return;
      setRuns((known) => cursor === undefined ? page.data : [...known, ...page.data]);
      setNextCursor(page.nextCursor);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [listRuns]);

  useEffect(() => {
    void load();
    return () => pending.current?.abort();
  }, [load]);

  return (
    <section className="research-history" aria-labelledby="research-history-title">
      <h1 id="research-history-title">History</h1>
      {runs.length > 0 && (
        <ul className="history-list">
          {runs.map((run) => (
            <li key={run.id}>
              <button type="button" className="history-item" onClick={() => onOpen(run.id)}>
                <span className="history-topic">{run.topic}</span>
                <span className="history-meta">
                  <time dateTime={run.createdAt}>{dateLabel(run.createdAt)}</time>
                  <span>{run.params.depth === 'deep' ? 'Deep' : 'Fast'}</span>
                  <span className={`history-status status-${run.status}`}>{STATUS_LABELS[run.status]}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!loading && !failed && runs.length === 0 && <p className="history-note">You have no research yet.</p>}
      {failed && (
        <p className="history-note" role="alert">
          Could not load your research history.{' '}
          <button type="button" className="history-more" onClick={() => void load(runs.length === 0 ? undefined : nextCursor ?? undefined)}>Try again</button>
        </p>
      )}
      {loading && <p className="history-note" role="status">Loading research history…</p>}
      {!loading && !failed && nextCursor !== null && (
        <button type="button" className="history-more" onClick={() => void load(nextCursor)}>Show more</button>
      )}
    </section>
  );
}
