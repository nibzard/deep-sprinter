'use client';

import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { createResearchClient, newIdempotencyKey, ResearchApiError } from '../../lib/research-client';
import type { ApiDepth, CreateResearchRunRequest, ReportWriterMode, RunCapabilities } from '../../lib/research-contract';
import { initialResearchState } from '../../lib/research-state';
import type { ResearchState } from '../../lib/research-state';
import { subscribeToResearchRun } from '../../lib/research-stream';
import { ResearchProgress } from './research-progress';

const client = createResearchClient({ baseUrl: '/api' });

interface Submission {
  controller: AbortController;
  busy: boolean;
}

export function ResearchScreen(): ReactElement {
  const [question, setQuestion] = useState('');
  const [depth, setDepth] = useState<ApiDepth>('quick');
  const [writer, setWriter] = useState<ReportWriterMode>('default');
  const [capabilities, setCapabilities] = useState<RunCapabilities | null>(null);
  const [capabilitiesFailed, setCapabilitiesFailed] = useState(false);
  const [state, setState] = useState<ResearchState>(initialResearchState);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<Submission | null>(null);
  const retry = useRef<{ request: string; key: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void client.getCapabilities(controller.signal).then((result) => {
      if (!controller.signal.aborted) setCapabilities(result);
    }).catch(() => {
      if (!controller.signal.aborted) setCapabilitiesFailed(true);
    });
    return () => {
      controller.abort();
      active.current?.controller.abort();
    };
  }, []);

  const sotaAvailable = capabilities?.sotaAvailable === true && capabilities.writerModes.includes('sota');
  const writerLabel = capabilities?.defaultWriterLabel ??
    (capabilitiesFailed ? 'Configured research model' : 'Loading research model…');

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const topic = question.trim();
    if (!topic || active.current?.busy) return;
    active.current?.controller.abort();
    const submission: Submission = { controller: new AbortController(), busy: true };
    active.current = submission;
    const { signal } = submission.controller;

    const input: CreateResearchRunRequest = {
      topic,
      depth,
      harness: { type: 'massively_parallel', reportWriterMode: sotaAvailable ? writer : 'default' },
    };
    setQuestion(topic);
    setState({ ...initialResearchState, phase: 'live', topic });
    setError(null);
    setBusy(true);

    let created = false;
    try {
      const request = JSON.stringify(input);
      const key = retry.current?.request === request ? retry.current.key : newIdempotencyKey();
      retry.current = { request, key };
      const run = await client.createRun(input, key, signal);
      if (signal.aborted) return;
      retry.current = null;
      created = true;

      await subscribeToResearchRun(client, {
        runId: run.id,
        signal,
        onState: (next) => {
          if (signal.aborted) return;
          setState(next);
        },
      });
    } catch (failure) {
      if (signal.aborted) return;
      const detail = failure instanceof ResearchApiError && failure.status < 500 ? failure.message : null;
      setError(detail ?? (created ? 'Could not follow this run.' : 'Could not start the research. Try again.'));
    } finally {
      submission.busy = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  const showProgress = state.phase !== 'idle';
  return (
    <main className={`research-screen${showProgress ? ' has-progress' : ''}`}>
      <header className="research-intro"><h1>What would you like to research?</h1></header>
      <form className="research-form" onSubmit={submit}>
        <label htmlFor="research-question">Research question</label>
        <textarea id="research-question" value={question} rows={3} required readOnly={busy}
          placeholder="Enter your question" onInput={(event) => setQuestion(event.currentTarget.value)} />
        <div className="research-controls">
          <label>
            Research mode
            <select value={depth} disabled={busy} onChange={(event) => setDepth(event.target.value === 'deep' ? 'deep' : 'quick')}>
              <option value="quick">Fast</option>
              <option value="deep">Deep</option>
            </select>
          </label>
          <label>
            Report writer
            <select value={writer} disabled={busy} onChange={(event) => setWriter(event.target.value === 'sota' ? 'sota' : 'default')}>
              <option value="default">{writerLabel}</option>
              {sotaAvailable && <option value="sota">SOTA</option>}
            </select>
          </label>
          <button type="submit" disabled={busy || question.trim() === ''}>Start research <span aria-hidden="true">→</span></button>
        </div>
        {capabilitiesFailed && <p className="form-note" role="status">Could not load writer options.</p>}
      </form>
      {showProgress && <ResearchProgress state={state} busy={busy} error={error} />}
    </main>
  );
}
