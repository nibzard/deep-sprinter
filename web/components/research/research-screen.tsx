'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactElement } from 'react';
import { createResearchClient, newIdempotencyKey, ResearchApiError } from '../../lib/research-client';
import type { ApiDepth, CreateResearchRunRequest, ReportWriterMode, RunCapabilities } from '../../lib/research-contract';
import { initialResearchState } from '../../lib/research-state';
import type { ResearchState } from '../../lib/research-state';
import { subscribeToResearchRun } from '../../lib/research-stream';
import { ResearchHistory } from './research-history';
import { ResearchProgress } from './research-progress';

const client = createResearchClient({ baseUrl: '/api' });
const CURRENT_RUN = 'deep-sprinter.current-run';
const PENDING_RUN = 'deep-sprinter.pending-run';

interface PendingRun {
  request: string;
  key: string;
}

function currentRun(): string | null {
  try {
    return window.sessionStorage.getItem(CURRENT_RUN);
  } catch {
    return null;
  }
}

function rememberRun(runId: string | null): void {
  try {
    if (runId === null) window.sessionStorage.removeItem(CURRENT_RUN);
    else window.sessionStorage.setItem(CURRENT_RUN, runId);
  } catch {
    // Storage can be disabled while the current page can still follow the run.
  }
}

function readPendingRun(): { pending: PendingRun; input: CreateResearchRunRequest } | null {
  try {
    const pending = JSON.parse(window.sessionStorage.getItem(PENDING_RUN) ?? 'null');
    if (typeof pending?.request !== 'string' || typeof pending.key !== 'string') return null;
    const input: CreateResearchRunRequest = JSON.parse(pending.request);
    if (typeof input?.topic !== 'string') return null;
    return { pending, input };
  } catch {
    return null;
  }
}

function rememberPendingRun(pending: PendingRun | null): void {
  try {
    if (pending === null) window.sessionStorage.removeItem(PENDING_RUN);
    else window.sessionStorage.setItem(PENDING_RUN, JSON.stringify(pending));
  } catch {}
}

interface Submission {
  /** Stops the follow of the run. */
  stream: AbortController;
  busy: boolean;
  cancelling: boolean;
}

export function ResearchScreen(): ReactElement {
  const [question, setQuestion] = useState('');
  const [depth, setDepth] = useState<ApiDepth>('quick');
  const [writer, setWriter] = useState<ReportWriterMode>('default');
  const [capabilities, setCapabilities] = useState<RunCapabilities | null>(null);
  const [capabilitiesFailed, setCapabilitiesFailed] = useState(false);
  const [state, setState] = useState<ResearchState>(initialResearchState);
  const [busy, setBusy] = useState(false);
  const [cancelPending, setCancelPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The time at which the reads of the API began to fail. The view has no news of the run since then.
  const [unavailableSince, setUnavailableSince] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const active = useRef<Submission | null>(null);
  const retry = useRef<PendingRun | null>(null);
  const live = useRef(false);

  const follow = useCallback(async (runId: string, submission: Submission, restoreForm = false): Promise<void> => {
    const { signal } = submission.stream;
    function publish(next: ResearchState): void {
      if (signal.aborted) return;
      live.current = next.phase === 'live';
      // A page that loads fills the form with the topic, the mode and the writer of its run.
      if (restoreForm) {
        setQuestion(next.topic);
        if (next.depth !== null) setDepth(next.depth);
        if (next.writer !== null) setWriter(next.writer);
        restoreForm = false;
      }
      setState(next);
    }

    try {
      await subscribeToResearchRun(client, {
        runId,
        signal,
        onState: publish,
        onConnection: ({ available, failedAt }) => {
          if (!signal.aborted) setUnavailableSince(available ? null : failedAt);
        },
      });
    } catch (failure) {
      if (signal.aborted) return;
      // The view tries again only while it follows the run.
      setUnavailableSince(null);
      const detail = failure instanceof ResearchApiError && failure.status < 500 ? failure.message : null;
      setError(detail ?? 'Could not follow this run.');
    } finally {
      submission.busy = false;
      if (!signal.aborted) setBusy(false);
    }
  }, []);

  const start = useCallback(async (input: CreateResearchRunRequest, pending: PendingRun): Promise<void> => {
    active.current?.stream.abort();
    const submission: Submission = { stream: new AbortController(), busy: true, cancelling: false };
    active.current = submission;
    const { signal } = submission.stream;
    const { topic } = input;
    live.current = true;

    setQuestion(topic);
    setState({ ...initialResearchState, phase: 'live', topic });
    setError(null);
    setUnavailableSince(null);
    setCancelPending(false);
    setBusy(true);

    try {
      retry.current = pending;
      rememberPendingRun(pending);
      rememberRun(null);
      const run = await client.createRun(input, pending.key, signal);
      if (signal.aborted) return;
      retry.current = null;
      rememberPendingRun(null);
      rememberRun(run.id);
      await follow(run.id, submission);
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof ResearchApiError && failure.status < 500) {
        retry.current = null;
        rememberPendingRun(null);
        setError(failure.message);
      } else {
        setError('Could not start the research. Try again.');
      }
      submission.busy = false;
      setBusy(false);
    }
  }, [follow]);

  useEffect(() => {
    const controller = new AbortController();
    void client.getCapabilities(controller.signal).then((result) => {
      if (!controller.signal.aborted) setCapabilities(result);
    }).catch(() => {
      if (!controller.signal.aborted) setCapabilitiesFailed(true);
    });
    const runId = currentRun();
    if (runId) {
      const submission: Submission = { stream: new AbortController(), busy: true, cancelling: false };
      active.current = submission;
      setBusy(true);
      void follow(runId, submission, true);
    } else {
      const restored = readPendingRun();
      if (restored !== null) {
        const { input, pending } = restored;
        setDepth(input.depth === 'deep' ? 'deep' : 'quick');
        setWriter(input.harness?.reportWriterMode === 'sota' ? 'sota' : 'default');
        void start(input, pending);
      }
    }
    return () => {
      controller.abort();
      active.current?.stream.abort();
    };
  }, [follow, start]);

  function reset(): void {
    active.current?.stream.abort();
    active.current = null;
    retry.current = null;
    live.current = false;
    rememberRun(null);
    rememberPendingRun(null);
    setQuestion('');
    setDepth('quick');
    setWriter('default');
    setState(initialResearchState);
    setBusy(false);
    setCancelPending(false);
    setError(null);
    setUnavailableSince(null);
    setShowHistory(false);
    window.scrollTo(0, 0);
  }

  // A run from the history opens as a run that the page loads: the view and the form come from the snapshot of the run.
  function openRun(runId: string): void {
    active.current?.stream.abort();
    const submission: Submission = { stream: new AbortController(), busy: true, cancelling: false };
    active.current = submission;
    retry.current = null;
    live.current = false;
    rememberPendingRun(null);
    rememberRun(runId);
    setQuestion('');
    setState(initialResearchState);
    setBusy(true);
    setCancelPending(false);
    setError(null);
    setUnavailableSince(null);
    setShowHistory(false);
    window.scrollTo(0, 0);
    void follow(runId, submission, true);
  }

  const sotaAvailable = capabilities?.sotaAvailable === true && capabilities.writerModes.includes('sota');
  // While the form follows a run, it states the writer of that run, also when the capabilities no longer offer it.
  const chosenWriter = sotaAvailable ? writer : 'default';
  const shownWriter = busy && state.writer !== null ? state.writer : chosenWriter;
  const writerLabel = capabilities?.defaultWriterLabel ??
    (capabilitiesFailed ? 'Configured research model' : 'Loading research model…');

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const topic = question.trim();
    if (!topic || active.current?.busy) return;
    const input: CreateResearchRunRequest = {
      topic,
      depth,
      harness: { type: 'massively_parallel', reportWriterMode: chosenWriter },
    };
    const request = JSON.stringify(input);
    const key = retry.current?.request === request ? retry.current.key : newIdempotencyKey();
    void start(input, { request, key });
  }

  // The follow of the run ends at the event `run.terminal`, which gives the cancelled state and keeps the draft.
  async function cancel(): Promise<void> {
    const submission = active.current;
    if (submission === null || submission.stream.signal.aborted || submission.cancelling ||
      state.runId === null || state.phase !== 'live') return;
    submission.cancelling = true;
    setCancelPending(true);
    setError(null);
    try {
      await client.cancelRun(state.runId);
    } catch {
      // The event `run.terminal` can end the follow before the answer of the cancel arrives.
      if (active.current === submission && live.current) setError('Could not cancel the research. Try again.');
    } finally {
      submission.cancelling = false;
      if (active.current === submission) setCancelPending(false);
    }
  }

  // Command+Enter or Control+Enter starts the research from the question field.
  function submitOnShortcut(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  const showProgress = state.phase !== 'idle' || error !== null;
  return (
    <>
      <header className="site-header">
        <div className="site-header-inner">
          <button type="button" className="site-brand" onClick={reset}>
            <span aria-hidden="true" />Deep Sprinter
          </button>
          <button type="button" className="site-nav" aria-pressed={showHistory} onClick={() => setShowHistory((shown) => !shown)}>
            History
          </button>
        </div>
      </header>
      {showHistory ? (
        <main className="research-screen has-history">
          <ResearchHistory listRuns={client.listRuns} onOpen={openRun} />
        </main>
      ) : (
        <main className={`research-screen${showProgress ? ' has-progress' : ''}`}>
          <header className="research-intro">
            <h1>What would you like to research?</h1>
            {!showProgress && <p>Ask a question. Deep Sprinter searches many sources at once and writes a report you can check.</p>}
          </header>
          <form className="research-form" onSubmit={submit}>
            <label className="sr-only" htmlFor="research-question">Research question</label>
            <textarea id="research-question" value={question} rows={3} required readOnly={busy}
              placeholder="For example: how have heat pump sales in Europe changed since 2020?"
              onInput={(event) => setQuestion(event.currentTarget.value)} onKeyDown={submitOnShortcut} />
            <div className="research-controls">
              <label className="select-chip">
                <span>Research mode</span>
                <select value={depth} disabled={busy} onChange={(event) => setDepth(event.target.value === 'deep' ? 'deep' : 'quick')}>
                  <option value="quick">Fast</option>
                  <option value="deep">Deep</option>
                </select>
              </label>
              <label className="select-chip">
                <span>Report writer</span>
                <select value={shownWriter} disabled={busy} onChange={(event) => setWriter(event.target.value === 'sota' ? 'sota' : 'default')}>
                  <option value="default">{writerLabel}</option>
                  {(sotaAvailable || shownWriter === 'sota') && <option value="sota">SOTA</option>}
                </select>
              </label>
              <span className="shortcut-hint" aria-hidden="true"><kbd>⌘</kbd><kbd>↵</kbd></span>
              <button type="submit" disabled={busy || question.trim() === ''}>
                Start research
                <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16"><path d="M3 8h10M9 4l4 4-4 4" /></svg>
              </button>
            </div>
            {capabilitiesFailed && <p className="form-note" role="status">Could not load writer options.</p>}
          </form>
          {showProgress && (
            <ResearchProgress state={state} busy={busy} error={error} unavailableSince={unavailableSince}
              cancelPending={cancelPending} onCancel={cancel} listSources={client.listSources} getRun={client.getRun} />
          )}
        </main>
      )}
    </>
  );
}
