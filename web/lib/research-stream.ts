import { ResearchApiError, ResearchConnectionError } from './research-client';
import type { ResearchClient, StreamCursor } from './research-client';
import type { ResearchEvent, ResearchRun } from './research-contract';
import { applyReportArtifact, phaseOf, researchReducer, stateFromSnapshot } from './research-state';
import type { ResearchState } from './research-state';

/** What the client knows of its connection to the API. */
export interface StreamConnection {
  /** False after `UNAVAILABLE_AFTER` failed reads in a row. The client goes on and tries again. */
  available: boolean;
  /** The time of the first failed read of the row. The view has no news of the run since then. */
  failedAt: number | null;
}

export interface StreamSubscriptionOptions {
  runId: string;
  onState: (state: ResearchState) => void;
  onConnection?: (connection: StreamConnection) => void;
  signal?: AbortSignal;
  reconnectDelayMs?: number;
}

/** The client reports that the API is unavailable after this number of failed reads in a row. */
export const UNAVAILABLE_AFTER = 3;

/** The most events that one page of `GET /v1/research-runs/:id/events` has. */
const EVENT_PAGE = 100;

async function* streamEvents(response: Response, runId: string, signal?: AbortSignal): AsyncGenerator<ResearchEvent> {
  const body = response.body;
  if (body === null || response.headers.get('Content-Type')?.split(';')[0].trim() !== 'text/event-stream') {
    throw new Error('The research API did not return an event stream');
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let id = '';
  let data: string[] = [];
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });

  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read().catch((error: unknown) => {
        signal?.throwIfAborted();
        throw new ResearchConnectionError(error);
      });
      signal?.throwIfAborted();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop()!;
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        // A line that starts with a colon is a heartbeat. A frame ends at an empty line.
        if (line === '') {
          if (data.length > 0) {
            const event: ResearchEvent | null = JSON.parse(data.join('\n'));
            const seq = Number(id);
            if (!/^\d+$/.test(id) || !Number.isSafeInteger(seq) || seq < 1 || event?.id !== seq || event.runId !== runId) {
              throw new Error('The research stream returned an invalid event ID or run ID');
            }
            yield event;
          }
          id = '';
          data = [];
        } else if (line.startsWith('id:')) {
          id = line.slice(3).replace(/^ /, '');
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5));
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function retryable(error: unknown): boolean {
  return error instanceof ResearchConnectionError || (error instanceof ResearchApiError && error.status >= 500);
}

async function wait(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (ms === 0) return;
  await new Promise<void>((resolve, reject) => {
    function abort(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Counts the failed reads in a row. It reports when the API is unavailable and again when the API answers. */
function connectionReport(onConnection: StreamSubscriptionOptions['onConnection']) {
  let failures = 0;
  let failedAt = 0;
  let unavailable = false;
  return {
    answered(): void {
      // An answer ends the row: a later outage counts from its own first failure.
      failures = 0;
      if (!unavailable) return;
      unavailable = false;
      onConnection?.({ available: true, failedAt: null });
    },
    failed(): void {
      failures += 1;
      if (failures === 1) failedAt = Date.now();
      if (failures < UNAVAILABLE_AFTER || unavailable) return;
      unavailable = true;
      onConnection?.({ available: false, failedAt });
    },
  };
}

async function retryRead<T>(read: () => Promise<T>, ms: number, signal?: AbortSignal, report?: ReturnType<typeof connectionReport>): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    try {
      const value = await read();
      report?.answered();
      return value;
    } catch (error) {
      if (!retryable(error)) throw error;
      report?.failed();
      await wait(ms, signal);
    }
  }
}

async function applyEvent(client: ResearchClient, state: ResearchState, event: ResearchEvent, signal?: AbortSignal): Promise<ResearchState> {
  if (event.type === 'report.completed') {
    const artifact = await client.getReport(event.runId, signal);
    if (artifact.report === null) throw new Error('The research API has no persisted report for the completion event');
    return researchReducer(state, event, artifact);
  }
  const next = researchReducer(state, event);
  // A run can end with a report that no completion event announced to this view, for example after a gap in the log.
  if (event.type === 'run.terminal' && next.phase === 'report' && next.report === null) {
    return applyReportArtifact(next, await client.getReport(event.runId, signal));
  }
  return next;
}

/**
 * The state of a run from its snapshot and its event log, at the watermark of the snapshot.
 *
 * The snapshot has the cards, the counts and the status. Only the log has the time at which the run started and
 * ended, the reason of a failure, the draft and the version of the report. A run in research has no draft and its
 * first event is `run.started`, so its restore reads that event only. Each page of the log has cards too: a walk
 * past the first page costs one request for each 100 events of the run.
 */
async function restoreRun(client: ResearchClient, snapshot: ResearchRun, signal?: AbortSignal): Promise<ResearchState> {
  let state = stateFromSnapshot(snapshot);
  const watermark = snapshot.eventWatermark;
  if (watermark > 0) {
    if (state.phase === 'live' && snapshot.status !== 'finalizing') {
      const { data } = await client.listEvents(snapshot.id, { afterSeq: 0, limit: 1 }, signal);
      const first = data[0];
      if (first?.type === 'run.started') state = { ...state, startedAt: first.payload.startedAt };
    } else {
      state = { ...state, lastEventId: 0 };
      let afterSeq = 0;
      while (afterSeq < watermark) {
        const { data } = await client.listEvents(snapshot.id, { afterSeq, limit: EVENT_PAGE }, signal);
        for (const event of data) {
          // The events above the watermark belong to the stream, which starts there.
          if (event.id > watermark) break;
          // The status of the run comes from the snapshot. The event `run.started` gives the start time only.
          if (event.type === 'run.started') state = { ...state, startedAt: event.payload.startedAt };
          else state = await applyEvent(client, state, event, signal);
        }
        afterSeq = data[data.length - 1].id;
      }
      state = { ...state, lastEventId: watermark };
    }
  }
  // A run that ended with its report keeps the report on screen. The log can lack the completion, so the report comes
  // from the API when no completion gave it.
  if (phaseOf(snapshot.status) === 'report' && state.report === null) state = applyReportArtifact(state, await client.getReport(snapshot.id, signal));
  return state;
}

export async function subscribeToResearchRun(client: ResearchClient, options: StreamSubscriptionOptions): Promise<ResearchState> {
  const { runId, onState, onConnection, signal, reconnectDelayMs = 500 } = options;
  const report = connectionReport(onConnection);
  const readSnapshot = (): Promise<ResearchRun> => retryRead(() => client.getRun(runId, signal), reconnectDelayMs, signal, report);
  const restore = (snapshot: ResearchRun): Promise<ResearchState> =>
    retryRead(() => restoreRun(client, snapshot, signal), reconnectDelayMs, signal, report);

  let snapshot = await readSnapshot();
  let state = await restore(snapshot);
  signal?.throwIfAborted();
  onState(state);
  if (phaseOf(snapshot.status) !== 'live') return state;

  let cursor: StreamCursor = { afterSeq: state.lastEventId };
  for (;;) {
    signal?.throwIfAborted();
    let expired = false;
    let gap = false;
    try {
      const response = await client.openRunStream(runId, cursor, signal);
      report.answered();
      for await (const event of streamEvents(response, runId, signal)) {
        if (event.id <= state.lastEventId) continue;
        if (event.id !== state.lastEventId + 1) {
          // A live write keeps the last `run.stats` of its window, so the IDs of a write can jump. The log has each
          // event: the next stream replays them from the last ID that the view applied. A jump at the cursor of a
          // replay means that the log itself has no next event, so the view starts again from a new snapshot.
          gap = true;
          expired = cursor.lastEventId === state.lastEventId;
          break;
        }
        state = await applyEvent(client, state, event, signal);
        // Only the snapshot has the coverage and the stop reason of the run. A page that follows the run has the snapshot
        // of its start, so it reads the snapshot when a partial report ends the run. Its banner then states the same
        // causes as after a reload.
        if (event.type === 'run.terminal' && event.payload.status === 'partial') {
          const final = await readSnapshot();
          state = { ...state, coverage: final.coverage, stopReason: final.stopReason };
        }
        signal?.throwIfAborted();
        onState(state);
        if (event.type === 'run.terminal') return state;
      }
    } catch (error) {
      if (error instanceof ResearchApiError && error.status === 410) expired = true;
      else if (!retryable(error)) throw error;
      else report.failed();
    }

    // The API answered and the view has no reason to wait: the replay of a gap starts at once.
    if (expired || !gap) await wait(reconnectDelayMs, signal);
    snapshot = await readSnapshot();
    if (expired || phaseOf(snapshot.status) !== 'live') {
      // The log of a run that ended has each event that the view did not apply, so no new stream is needed.
      state = await restore(snapshot);
      signal?.throwIfAborted();
      onState(state);
      if (phaseOf(snapshot.status) !== 'live') return state;
      cursor = { afterSeq: state.lastEventId };
    } else {
      cursor = { lastEventId: state.lastEventId };
    }
  }
}
