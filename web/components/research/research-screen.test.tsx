import './test-dom';
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type {
  ApiDepth,
  CreateResearchRunRequest,
  ReportWriterMode,
  ResearchEvent,
  ResearchRunParams,
  RunCapabilities,
  RunCoverage,
  Source,
  StopReason,
  VerificationStatus,
} from '../../lib/research-contract';
import { artifact, at, card, eventOf, runId, runPath, runsPath, snapshot } from '../../lib/research-test-fixtures';
import { ResearchScreen } from './research-screen';

const capabilities: RunCapabilities = {
  defaultWriterLabel: 'Configured Qwen model',
  writerModes: ['default', 'sota'],
  sotaAvailable: true,
  limits: {
    fast: { maxCostUsd: 0.35, maxWallClockMs: 60_000, evidenceDeadlineMs: 15_000 },
    deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 20_000 },
  },
};

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  mock.restore();
});

function spyOnFetch() {
  return spyOn(globalThis as Pick<Window, 'fetch'>, 'fetch');
}

test('shows Fast, Deep, the configured writer and SOTA when available', async () => {
  const fetch = spyOnFetch().mockImplementation(async () => Response.json(capabilities));
  const view = render(<ResearchScreen />);
  expect(fetch.mock.calls[0][0]).toBe('/api/v1/capabilities');
  expect(view.getByRole('textbox', { name: 'Research question' })).toBeTruthy();
  const mode = within(view.getByRole('combobox', { name: 'Research mode' }));
  expect(mode.getByRole('option', { name: 'Fast', selected: true })).toBeTruthy();
  expect(mode.getByRole('option', { name: 'Deep' })).toBeTruthy();
  const writer = within(view.getByRole('combobox', { name: 'Report writer' }));
  await waitFor(() => expect(writer.getByRole('option', { name: 'Configured Qwen model', selected: true })).toBeTruthy());
  expect(writer.getByRole('option', { name: 'SOTA' })).toBeTruthy();
  expect(view.getByRole('button', { name: 'Start research' })).toBeTruthy();
});

test('hides SOTA when capabilities do not report it as available', async () => {
  spyOnFetch().mockImplementation(async () => Response.json({ ...capabilities, writerModes: ['default'], sotaAvailable: false }));
  const view = render(<ResearchScreen />);
  expect(view.queryAllByRole('option', { name: 'SOTA' })).toHaveLength(0);
  await waitFor(() => expect(view.getByRole('option', { name: 'Configured Qwen model' })).toBeTruthy());
  expect(view.queryAllByRole('option', { name: 'SOTA' })).toHaveLength(0);
});

test('keeps the question visible and opens progress before creation returns', async () => {
  const create = Promise.withResolvers<Response>();
  let submitted: CreateResearchRunRequest | undefined;
  let idempotencyKey: string | null = null;
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}` && init?.method === 'POST') {
      submitted = JSON.parse(String(init.body));
      idempotencyKey = new Headers(init.headers).get('Idempotency-Key');
      return create.promise;
    }
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'queued', phase: null }));
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  await waitFor(() => expect(view.getByRole('option', { name: 'SOTA' })).toBeTruthy());
  const question = view.getByRole('textbox', { name: 'Research question' }) as HTMLTextAreaElement;
  fireEvent.input(question, { target: { value: 'How much does the bridge toll cost?' } });
  fireEvent.change(view.getByRole('combobox', { name: 'Research mode' }), { target: { value: 'deep' } });
  fireEvent.change(view.getByRole('combobox', { name: 'Report writer' }), { target: { value: 'sota' } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));

  expect(view.getByRole('region', { name: 'Research progress' })).toBeTruthy();
  expect(view.getByText('Submitting your question')).toBeTruthy();
  expect(question.value).toBe('How much does the bridge toll cost?');
  expect(question.readOnly).toBe(true);
  expect(submitted).toEqual({
    topic: question.value, depth: 'deep', harness: { type: 'massively_parallel', reportWriterMode: 'sota' },
  });
  expect(idempotencyKey).toBeTruthy();

  create.resolve(Response.json(snapshot({ status: 'queued', phase: null }), { status: 202 }));
  await waitFor(() => expect(view.getByText('Waiting to start')).toBeTruthy());
});

test('renders event phases, counts and findings and ticks from the event start time', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; } });
  const queued = snapshot({ status: 'queued', phase: null });
  let submitted: CreateResearchRunRequest | undefined;
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}`) {
      submitted = JSON.parse(String(init?.body));
      return Response.json(queued, { status: 202 });
    }
    if (input === `/api${runPath}`) return Response.json(queued);
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const emit = (...events: ResearchEvent[]): void => {
    stream!.enqueue(new TextEncoder().encode(events.map((event) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`).join('')));
  };

  const view = render(<ResearchScreen />);
  await waitFor(() => expect(view.getByRole('option', { name: 'Configured Qwen model' })).toBeTruthy());
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: queued.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  await waitFor(() => expect(view.getByText('Waiting to start')).toBeTruthy());
  expect(submitted).toEqual({ topic: queued.topic, depth: 'quick', harness: { type: 'massively_parallel', reportWriterMode: 'default' } });
  expect(view.getByLabelText('Elapsed time unavailable')).toBeTruthy();

  emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'discovering' }),
    eventOf(3, 'run.stats', { activeBranches: 3, sourcesExamined: 17, findings: 1 }),
    eventOf(4, 'finding.upserted', { finding: card(1) }));
  await waitFor(() => expect(view.getByText('Discovering')).toBeTruthy());
  // The clock of the view is read in an effect, which runs after the commit that shows the phase.
  await waitFor(() => expect(view.getByText('0:12')).toBeTruthy());
  expect(view.getByText('Active branches').nextElementSibling?.textContent).toBe('3');
  expect(view.getByText('Distinct sources examined').nextElementSibling?.textContent).toBe('17');
  expect(view.getByRole('heading', { name: 'Bridge toll' })).toBeTruthy();
  expect(view.queryAllByRole('progressbar')).toHaveLength(0);

  emit(eventOf(5, 'run.phase', { phase: 'investigating' }));
  await waitFor(() => expect(view.getByText('Investigating')).toBeTruthy());
  emit(eventOf(6, 'run.phase', { phase: 'checking' }), eventOf(7, 'run.stats', { activeBranches: 1, sourcesExamined: 21, findings: 1 }));
  await waitFor(() => expect(view.getByText('Checking evidence')).toBeTruthy());
  expect(view.getByText('Active branches').nextElementSibling?.textContent).toBe('1');
  expect(view.getByText('Distinct sources examined').nextElementSibling?.textContent).toBe('21');
  emit(eventOf(8, 'run.phase', { phase: 'writing' }));
  await waitFor(() => expect(view.getByText('Writing the report')).toBeTruthy());
  clock.mockReturnValue(Date.parse(at) + 26_000);
  await waitFor(() => expect(view.getByText('0:26')).toBeTruthy(), { timeout: 2_000 });
  emit(eventOf(9, 'run.terminal', { status: 'cancelled' }));
  await waitFor(() => expect(view.getByText('Research cancelled')).toBeTruthy());
});

test('recovers the event start time when the snapshot cursor has passed it', async () => {
  spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 65_000);
  const running = snapshot({ eventWatermark: 2, phase: 'investigating' });
  const fetch = spyOnFetch().mockImplementation(async (input) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}` || input === `/api${runPath}`) return Response.json(running);
    if (input === `/api${runPath}/events?after=0&limit=1`) {
      return Response.json({ data: [eventOf(1, 'run.started', { startedAt: at })] });
    }
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });

  const view = render(<ResearchScreen />);
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: running.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  await waitFor(() => expect(view.getByText('1:05')).toBeTruthy());
  expect(view.getByText('Investigating')).toBeTruthy();
  // The first event gives the start time. The view reads no page of the log.
  expect(fetch.mock.calls.map(([input]) => input).filter((input) => String(input).includes('/events'))).toEqual([
    `/api${runPath}/events?after=0&limit=1`,
  ]);
});

test('submits when crypto.randomUUID is unavailable', async () => {
  const uuid = spyOn(crypto, 'randomUUID').mockImplementation(() => { throw new Error('Not a secure context'); });
  const queued = snapshot({ status: 'queued', phase: null });
  let idempotencyKey: string | null = null;
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}`) {
      idempotencyKey = new Headers(init?.headers).get('Idempotency-Key');
      return Response.json(queued, { status: 202 });
    }
    if (input === `/api${runPath}`) return Response.json(queued);
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: queued.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));

  expect(await view.findByText('Waiting to start')).toBeTruthy();
  expect(uuid).not.toHaveBeenCalled();
  expect(idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('reuses the idempotency key of a failed submission and changes it with the question', async () => {
  const queued = snapshot({ status: 'queued', phase: null });
  const keys: (string | null)[] = [];
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}`) {
      keys.push(new Headers(init?.headers).get('Idempotency-Key'));
      return keys.length < 3 ? new Response(null, { status: 503 }) : Response.json(queued, { status: 202 });
    }
    if (input === `/api${runPath}`) return Response.json(queued);
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  const question = view.getByRole('textbox', { name: 'Research question' }) as HTMLTextAreaElement;
  const start = (): HTMLElement => view.getByRole('button', { name: 'Start research' });
  const submit = async (value: string): Promise<void> => {
    fireEvent.input(question, { target: { value } });
    fireEvent.click(start());
    await waitFor(() => expect(start()).toHaveProperty('disabled', false), { timeout: 3_000 });
  };

  await submit('How much does the bridge toll cost?');
  expect(view.getByRole('alert').textContent).toBe('Could not start the research. Try again.');
  expect(question.value).toBe('How much does the bridge toll cost?');
  // A repeated click sends the same request with the same key, so the service makes one run and not two.
  await submit('How much does the bridge toll cost?');
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);

  // Another question is another submission, so it has another key.
  fireEvent.input(question, { target: { value: 'How much is the toll for a truck?' } });
  fireEvent.click(start());
  expect(await view.findByText('Waiting to start')).toBeTruthy();
  expect(keys).toHaveLength(3);
  expect(keys[2]).not.toBe(keys[0]);
});

const currentRunKey = 'deep-sprinter.current-run';
const pendingRunKey = 'deep-sprinter.pending-run';
const queued = snapshot({ status: 'queued', phase: null });
const draft = '# Draft answer\n\nSome draft evidence [S1].';

function runStream() {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const stop = mock(() => {});
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; }, cancel: stop });
  return {
    stop,
    response: () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    end: () => stream.close(),
    fail: () => stream.error(new TypeError('Network interrupted')),
    emit: (...events: ResearchEvent[]): void => {
      stream.enqueue(new TextEncoder().encode(events.map((event) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`).join('')));
    },
  };
}

function mockRun(route: (input: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  return spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    const response = route(String(input), init);
    if (response !== undefined) return response;
    if (input === `/api${runsPath}` && init?.method === 'POST') return Response.json(queued, { status: 202 });
    if (input === `/api${runPath}`) return Response.json(queued);
    if (input === `/api${runPath}/events?after=0&limit=100`) return Response.json({ data: [] });
    if (input === `/api${runPath}/sources`) return Response.json({ data: [] });
    return Response.json({ detail: 'Unexpected test request' }, { status: 404 });
  });
}

function submitRun(view: ReturnType<typeof render>): void {
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: queued.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
}

test('returns to a blank start screen from a run with findings', async () => {
  const stream = runStream();
  const fetch = mockRun((url) => url === `/api${runPath}/stream?after=0` ? stream.response() : undefined);
  const view = render(<ResearchScreen />);
  await view.findByRole('option', { name: 'SOTA' });
  fireEvent.change(view.getByRole('combobox', { name: 'Research mode' }), { target: { value: 'deep' } });
  fireEvent.change(view.getByRole('combobox', { name: 'Report writer' }), { target: { value: 'sota' } });
  submitRun(view);
  stream.emit(...draftEvents());
  await view.findByRole('heading', { name: 'Bridge toll' });
  expect(window.sessionStorage.getItem(currentRunKey)).toBe(runId);

  fireEvent.click(view.getByRole('button', { name: 'Deep Sprinter' }));

  const question = view.getByRole('textbox', { name: 'Research question' });
  expect(question).toHaveProperty('value', '');
  expect(question).toHaveProperty('readOnly', false);
  expect(view.getByRole('option', { name: 'Fast', selected: true })).toBeTruthy();
  expect(view.getByRole('option', { name: 'Configured Qwen model', selected: true })).toBeTruthy();
  expect(view.queryByRole('region', { name: 'Research progress' })).toBeNull();
  expect(window.sessionStorage.getItem(currentRunKey)).toBeNull();
  await waitFor(() => expect(stream.stop).toHaveBeenCalled());

  view.unmount();
  fetch.mockClear();
  const fresh = render(<ResearchScreen />);
  await fresh.findByRole('option', { name: 'Configured Qwen model' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/capabilities']);
  expect(fresh.getByRole('textbox', { name: 'Research question' })).toHaveProperty('value', '');
});

test('clears a pending submission and ignores its late response', async () => {
  const create = Promise.withResolvers<Response>();
  const fetch = mockRun((url) => url === `/api${runsPath}` ? create.promise : undefined);
  const view = render(<ResearchScreen />);
  submitRun(view);
  expect(window.sessionStorage.getItem(pendingRunKey)).not.toBeNull();

  fireEvent.click(view.getByRole('button', { name: 'Deep Sprinter' }));
  await act(async () => { create.resolve(Response.json(queued, { status: 202 })); });

  expect(window.sessionStorage.getItem(pendingRunKey)).toBeNull();
  expect(window.sessionStorage.getItem(currentRunKey)).toBeNull();
  expect(view.queryByRole('region', { name: 'Research progress' })).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/capabilities', `/api${runsPath}`]);
});

test('stores the pending submission before a 202 and clears it afterward', async () => {
  const previousRun = 'run_previous';
  window.sessionStorage.setItem(currentRunKey, previousRun);
  const create = Promise.withResolvers<Response>();
  const stream = runStream();
  const fetch = mockRun((input) => {
    if (input === `/api${runsPath}/${previousRun}`) return Response.json(snapshot({ id: previousRun, status: 'failed', phase: null }));
    if (input === `/api${runsPath}/${previousRun}/events?after=0&limit=100`) return Response.json({ data: [] });
    if (input === `/api${runsPath}`) return create.promise;
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
  });
  const view = render(<ResearchScreen />);
  await view.findByText('Research failed.');
  submitRun(view);

  const post = fetch.mock.calls.find(([input]) => input === `/api${runsPath}`)?.[1];
  expect(post).toBeDefined();
  expect(JSON.parse(window.sessionStorage.getItem(pendingRunKey) ?? 'null')).toEqual({
    request: post?.body, key: new Headers(post?.headers).get('Idempotency-Key'),
  });
  expect(window.sessionStorage.getItem(currentRunKey)).toBeNull();

  create.resolve(Response.json(queued, { status: 202 }));
  await view.findByText('Waiting to start');
  expect(window.sessionStorage.getItem(pendingRunKey)).toBeNull();
  expect(window.sessionStorage.getItem(currentRunKey)).toBe(runId);
});

test('replays a pending submission with the same body and key and follows the run', async () => {
  const input: CreateResearchRunRequest = {
    topic: queued.topic, depth: 'deep', harness: { type: 'massively_parallel', reportWriterMode: 'sota' },
  };
  const request = JSON.stringify(input);
  const key = 'pending-key-01';
  window.sessionStorage.setItem(pendingRunKey, JSON.stringify({ request, key }));
  const create = Promise.withResolvers<Response>();
  const stream = runStream();
  const fetch = mockRun((url) => {
    if (url === `/api${runsPath}`) return create.promise;
    if (url === `/api${runPath}/stream?after=0`) return stream.response();
  });
  const view = render(<ResearchScreen />);
  expect(view.getByRole('textbox', { name: 'Research question' })).toHaveProperty('value', input.topic);
  const posts = fetch.mock.calls.filter(([url]) => url === `/api${runsPath}`);
  expect(posts).toHaveLength(1);
  expect(posts[0][1]?.method).toBe('POST');
  expect(posts[0][1]?.body).toBe(request);
  expect(new Headers(posts[0][1]?.headers).get('Idempotency-Key')).toBe(key);
  create.resolve(Response.json(queued, { status: 202 }));
  stream.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'investigating' }));

  expect(await view.findByText('Investigating')).toBeTruthy();
  expect(window.sessionStorage.getItem(pendingRunKey)).toBeNull();
  expect(window.sessionStorage.getItem(currentRunKey)).toBe(runId);
});

test.each(['{', JSON.stringify({ request: '{', key: 'pending-key-01' })])('ignores malformed pending submission JSON %s', async (entry) => {
  window.sessionStorage.setItem(pendingRunKey, entry);
  const fetch = mockRun(() => undefined);
  const view = render(<ResearchScreen />);

  await view.findByRole('option', { name: 'Configured Qwen model' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/capabilities']);
  expect(view.getByRole('textbox', { name: 'Research question' })).toHaveProperty('value', '');
});

test.each([400, 503, 'network'] as const)('sets pending storage after a %s submission failure', async (failure) => {
  let pendingAtPost: string | null = null;
  const fetch = mockRun((url) => {
    if (url !== `/api${runsPath}`) return;
    pendingAtPost = window.sessionStorage.getItem(pendingRunKey);
    if (failure === 'network') throw new TypeError('Network interrupted');
    return Response.json({ detail: 'Request refused' }, { status: failure });
  });
  const view = render(<ResearchScreen />);
  submitRun(view);

  const alert = await view.findByRole('alert');
  expect(alert.textContent).toBe(failure === 400 ? 'Request refused' : 'Could not start the research. Try again.');
  expect(pendingAtPost).not.toBeNull();
  const entry = window.sessionStorage.getItem(pendingRunKey);
  const post = fetch.mock.calls.find(([url]) => url === `/api${runsPath}`)?.[1];
  expect(JSON.parse(entry ?? 'null')).toEqual(failure === 400 ? null : {
    request: post?.body, key: new Headers(post?.headers).get('Idempotency-Key'),
  });
});

test('keeps terminal elapsed time at thirty seconds as the clock advances', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  const stream = runStream();
  mockRun((url) => url === `/api${runPath}/stream?after=0` ? stream.response() : undefined);
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }));
  await view.findByText('0:12');

  clock.mockReturnValue(Date.parse(at) + 75_000);
  stream.emit({ ...eventOf(2, 'run.terminal', { status: 'failed' }), createdAt: '2026-11-29T09:00:30.000Z' });
  await view.findByText('Research failed.');
  expect(view.getByText('0:30').getAttribute('datetime')).toBe('PT30S');

  clock.mockReturnValue(Date.parse(at) + 120_000);
  view.rerender(<ResearchScreen />);
  expect(view.getByText('0:30')).toBeTruthy();
});

test('shows the cost of the run from the snapshot, reads it again while the run goes on and once more when the run ends', async () => {
  const stream = runStream();
  // The API states the charge of a run in its snapshot only. The charge grows while the run goes on.
  let charge = { estimatedCostUsd: 0.042133, uncertainCostUsd: 0 };
  mockRun((url) => {
    if (url === `/api${runPath}/stream?after=0`) return stream.response();
    if (url === `/api${runPath}`) return Response.json(snapshot({ usage: { ...snapshot().usage, ...charge } }));
    return undefined;
  });
  const view = render(<ResearchScreen />);
  await view.findByRole('option', { name: 'SOTA' });
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }));
  const cost = (): string | undefined => view.getByText('Cost').nextElementSibling?.textContent ?? undefined;
  await waitFor(() => expect(cost()).toBe('$0.0421'));

  // A call of the run timed out. The API states the reservation of that call apart from the charge that it knows.
  charge = { estimatedCostUsd: 0.093122, uncertainCostUsd: 0.016906 };
  await waitFor(() => expect(cost()).toBe('$0.0931 + up to $0.0169'), { timeout: 4_000 });

  // The run ends. The part reads the snapshot once more for the charge at the end.
  charge = { estimatedCostUsd: 0.1214, uncertainCostUsd: 0.016906 };
  stream.emit(eventOf(2, 'run.terminal', { status: 'cancelled' }));
  await view.findByText('Research cancelled');
  await waitFor(() => expect(cost()).toBe('$0.1214 + up to $0.0169'));
}, 10_000);

test('expands and collapses the cost breakdown by work stage after a run finishes', async () => {
  const stream = runStream();
  const breakdown = [
    {
      provider: 'cerebras', operation: 'extract_claims', model: 'qwen-3.8-27b',
      attempts: 6, succeeded: 4, failed: 2,
      inputTokens: 48_898, outputTokens: 4_212, cacheReadTokens: 0,
      reportedCostUsd: 0, estimatedCostUsd: 0.05469, uncertainCostUsd: 0.03889, pendingReservationCostUsd: 0,
    },
    {
      provider: 'cerebras', operation: 'synthesize', model: 'qwen-3.8-27b',
      attempts: 2, succeeded: 2, failed: 0,
      inputTokens: 22_456, outputTokens: 7_056, cacheReadTokens: 10_240,
      reportedCostUsd: 0, estimatedCostUsd: 0.03275, uncertainCostUsd: 0, pendingReservationCostUsd: 0,
    },
    {
      provider: 'parallel', operation: 'search',
      attempts: 16, succeeded: 16, failed: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      reportedCostUsd: 0, estimatedCostUsd: 0.016, uncertainCostUsd: 0, pendingReservationCostUsd: 0,
    },
    {
      provider: 'direct', operation: 'extract',
      attempts: 31, succeeded: 15, failed: 16,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0, pendingReservationCostUsd: 0,
    },
  ];
  const finalSnapshot = snapshot({
    status: 'completed',
    timings: { queued: 112, researching: 7_967, synthesizing: 3_631, verifying: 5_114 },
    usage: {
      inputTokens: 71_354, outputTokens: 11_268, cacheReadTokens: 10_240,
      reportedCostUsd: 0, estimatedCostUsd: 0.10344, uncertainCostUsd: 0.03889, pendingReservationCostUsd: 0,
      sources: 157, models: {}, breakdown,
    },
  });
  let finished = false;
  mockRun((url) => {
    if (url === `/api${runPath}/stream?after=0`) return stream.response();
    if (url === `/api${runPath}`) return Response.json(finished ? finalSnapshot : { ...finalSnapshot, status: 'running' });
    if (url === `/api${runPath}/report`) {
      return Response.json({ runId: queued.id, artifactId: 'art_1', version: 1, verificationStatus: 'verified', report: '# Final answer\n\nAll checked.' });
    }
    return undefined;
  });
  const view = render(<ResearchScreen />);
  await view.findByRole('option', { name: 'SOTA' });
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }));

  // While the run is live, Cost is plain text and cannot expand yet.
  await waitFor(() => expect(view.getByText('Cost').nextElementSibling?.textContent).toBe('$0.1034 + up to $0.0389'));
  expect(view.queryByRole('button', { name: /\$0\.1034/ }) === null).toBe(true);
  expect(view.queryByRole('region', { name: 'Run cost breakdown' }) === null).toBe(true);

  // After the report and run complete, Cost becomes a button and the breakdown stays hidden by default.
  finished = true;
  stream.emit(
    eventOf(2, 'report.completed', { artifactId: 'art_1', version: 1, revised: false, verificationStatus: 'verified' }),
    eventOf(3, 'run.terminal', { status: 'completed' }),
  );
  await view.findByText('Research complete');
  const toggle = await view.findByRole('button', { name: /\$0\.1034/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(view.queryByRole('region', { name: 'Run cost breakdown' }) === null).toBe(true);

  // Clicking Cost expands the breakdown with budget share, tokens, timings, and work stages.
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  const panel = view.getByRole('region', { name: 'Run cost breakdown' });
  const text = panel.textContent ?? '';
  expect(text).toContain('$0.1034 of $0.3500 (30%)');
  expect(text).toContain('71.4k in · 11.3k out · 10.2k cached');
  expect(text).toContain('Research 8.0s · Write 3.6s · Verify 5.1s');
  expect(text).toContain('Claim extraction');
  expect(text).toContain('4 ok, 2 failed');
  expect(text).toContain('Report writing');
  expect(text).toContain('Web search');
  expect(text).toContain('Page and PDF reading');
  expect(text).toContain('Uncertain spend (+ up to $0.0389)');

  // Clicking Cost again collapses the breakdown.
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(view.queryByRole('region', { name: 'Run cost breakdown' }) === null).toBe(true);
}, 10_000);

function draftEvents(): ResearchEvent[] {
  return [
    eventOf(1, 'run.started', { startedAt: at }),
    eventOf(2, 'finding.upserted', { finding: card(1) }),
    eventOf(3, 'report.started', { version: 1 }),
    eventOf(4, 'report.delta', { version: 1, offset: 0, text: draft }),
  ];
}

test('shows three ranked findings beside the unverified draft during synthesis', async () => {
  const stream = runStream();
  mockRun((input) => input === `/api${runPath}/stream?after=0` ? stream.response() : undefined);
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'writing' }));
  const ranks = [4, 2, 1, 3];
  stream.emit(...ranks.map((rank, i) => eventOf(i + 3, 'finding.upserted', {
    finding: { ...card(1, `finding_${rank}`, rank), title: `Finding ${rank}` },
  })));
  // The page shows each finding before the report starts, so the count states no part.
  const before = await view.findByRole('region', { name: 'Findings' });
  await waitFor(() => expect(within(before).getAllByRole('article')).toHaveLength(4));
  expect(within(before).getByText('4')).toBeTruthy();
  stream.emit(eventOf(7, 'report.started', { version: 1 }), eventOf(8, 'report.delta', { version: 1, offset: 0, text: draft }));

  const panel = await view.findByRole('region', { name: 'Report draft' });
  const findings = view.getByRole('region', { name: 'Findings' });
  expect(panel.parentElement).toBe(findings.parentElement);
  expect(panel.parentElement?.classList.contains('has-sidebar')).toBe(true);
  expect(within(findings).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent))
    .toEqual(['Finding 1', 'Finding 2', 'Finding 3']);
  // The count of the section states that the page shows a part of the findings of the run.
  expect(within(findings).getByText('3 of 4')).toBeTruthy();
  expect(within(panel).getByText('Draft · Not verified')).toBeTruthy();
  expect(await within(panel).findByRole('heading', { name: 'Draft answer' })).toBeTruthy();
  expect(view.queryByText('Research complete')).toBeNull();
  expect(view.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();
});

test('replaces a revised draft in the same scroller and copies the persisted Markdown', async () => {
  const stream = runStream();
  const report = Promise.withResolvers<Response>();
  const markdown = '# Verified answer\n\nA corrected claim [S1].';
  const writeText = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const fetch = mockRun((input) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (input === `/api${runPath}/report`) return report.promise;
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(...draftEvents());
  const panel = await view.findByRole('region', { name: 'Report draft' });
  const scroller = within(panel).getByRole('region', { name: 'Report content' });
  scroller.scrollTop = 120;
  const position = scroller.scrollTop;
  expect(position).toBe(120);

  stream.emit(eventOf(5, 'report.completed', { artifactId: 'report_1', version: 1, revised: true, verificationStatus: 'verified' }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === `/api${runPath}/report`)).toBe(true));
  expect(view.getByText('Draft · Not verified')).toBeTruthy();
  expect(view.queryByText('Research complete')).toBeNull();
  expect(view.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();

  report.resolve(Response.json(artifact({ report: markdown })));
  const final = await view.findByRole('region', { name: 'Research report' });
  expect(final).toBe(panel);
  const finalScroller = within(final).getByRole('region', { name: 'Report content' });
  expect(finalScroller).toBe(scroller);
  expect(finalScroller.scrollTop).toBe(position);
  expect(within(final).getByText('Verified with revisions')).toBeTruthy();
  expect(within(final).getByRole('heading', { name: 'Verified answer' })).toBeTruthy();
  expect(view.queryByText('Some draft evidence [S1].')).toBeNull();
  expect(view.queryByRole('region', { name: 'Findings' })).toBeNull();

  fireEvent.click(within(final).getByRole('button', { name: 'Copy Markdown' }));
  await within(final).findByText('Report copied.');
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith(markdown);
  stream.emit(eventOf(6, 'run.terminal', { status: 'completed' }));
  expect(await view.findByText('Research complete')).toBeTruthy();
});

const coverageCaveat = 'Coverage is limited. This report covers only part of the research question.';
const verificationCaveat = 'Verification changed or flagged this report. The cited evidence does not confirm some claims, or the checks could not settle them. The section "Caveats" lists them.';
const deadlineCaveat = 'Coverage is limited. Research stopped at the time limit for evidence collection, so the evidence covers less than the question asks.';
const budgetCaveat = 'Coverage is limited. Research reached a limit on work or spend, so the evidence covers less than the question asks.';
const noCauseCaveat = 'This report is partial. The research service gave no cause.';
const completeCoverage = { requiredQuestions: 3, covered: 3, partial: 0, missing: 0 };
const gapCoverage = { requiredQuestions: 3, covered: 1, partial: 1, missing: 1 };
const gapReason = 'The report is partial, because the research stopped at its time limit with a gap in the coverage.';
const fallbackReason = 'The report is partial, because a report writer did not write it.';
const claimsReason = 'The report is partial, because the checks of the claims in its verification changed a statement of the executive summary, or could not settle a material statement.';

test('shows the limit that stopped the research of a partially covered run with a verified report', async () => {
  window.sessionStorage.setItem(currentRunKey, runId);
  mockRun((input) => {
    if (input === `/api${runPath}`) {
      return Response.json(snapshot({
        status: 'partial', stopReason: 'deadline', coverage: { requiredQuestions: 3, covered: 2, partial: 0, missing: 1 },
      }));
    }
    if (input === `/api${runPath}/report`) return Response.json(artifact({ status: 'partial' }));
  });
  const view = render(<ResearchScreen />);
  const panel = await view.findByRole('region', { name: 'Research report' });
  // A limit that stopped the research states the cause of the gap. The sentence of the gap alone says less.
  const status = within(panel).getByRole('status');
  const documentRegion = within(panel).getByRole('region', { name: 'Report content' });
  expect(status.textContent).toBe(deadlineCaveat);
  // The caveat notice renders at the bottom of the report panel, after the document body.
  expect(documentRegion.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(0);
  expect(within(panel).getByRole('heading', { name: 'Persisted report' })).toBeTruthy();
  expect(view.queryByText('Research complete')).toBeNull();
});

/**
 * A page that follows a run from its start to its end `partial`, and a page that loads the run after its end.
 * Each page reads the report of the run. The function gives the text of the banner of the report on each page.
 */
async function bannerOfEachPage(run: {
  coverage: RunCoverage;
  verificationStatus: VerificationStatus;
  reason?: string;
  stopReason?: StopReason;
}): Promise<[string, string]> {
  const terminal = eventOf(6, 'run.terminal', run.reason === undefined ? { status: 'partial' } : { status: 'partial', reason: run.reason });
  const events = [...draftEvents(), eventOf(5, 'report.completed', {
    artifactId: 'report_1', version: 1, revised: false, verificationStatus: run.verificationStatus,
  }), terminal];
  const ended = snapshot({
    status: 'partial', phase: null, stopReason: run.stopReason ?? 'sufficient', eventWatermark: 6, coverage: run.coverage, findings: [card(1)],
  });
  const stream = runStream();
  let afterEnd = false;
  const fetch = mockRun((input) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    // After the end of the run, the snapshot, the log and the report are the ones of the ended run.
    if (afterEnd && input === `/api${runPath}`) return Response.json(ended);
    if (afterEnd && input === `/api${runPath}/events?after=0&limit=100`) return Response.json({ data: events });
    if (input === `/api${runPath}/report`) return Response.json(artifact({ status: 'partial', verificationStatus: run.verificationStatus }));
  });
  const banner = (view: ReturnType<typeof render>): string =>
    within(view.getByRole('region', { name: 'Research report' })).getByRole('status').textContent ?? '';
  const snapshots = (): number => fetch.mock.calls.filter(([url]) => url === `/api${runPath}`).length;
  const page = render(<ResearchScreen />);
  submitRun(page);
  stream.emit(...draftEvents());
  await page.findByRole('heading', { name: 'Draft answer' });
  // The page has the snapshot of the start of the run, which has no coverage. It reads the snapshot again at the end.
  afterEnd = true;
  stream.emit(events[4], terminal);
  await page.findByText('Research ended with partial results');
  const followed = banner(page);
  // The part of the cost reads the snapshot when the progress comes to the page and once more when the follow ends.
  expect(snapshots()).toBe(4);
  page.unmount();

  const reloaded = render(<ResearchScreen />);
  await reloaded.findByText('Research ended with partial results');
  const restored = banner(reloaded);
  // The page that loads reads the snapshot one time for the log of the run and one time for the cost.
  expect(snapshots()).toBe(6);
  return [followed, restored];
}

test('states the limited coverage of a partial run with a gap in its coverage, before and after a reload', async () => {
  const [followed, restored] = await bannerOfEachPage({ coverage: gapCoverage, verificationStatus: 'verified', reason: gapReason });
  expect(followed).toBe(coverageCaveat);
  expect(restored).toBe(coverageCaveat);
});

test('states the cause of the service for a report that a fallback built, and not a limited coverage, before and after a reload', async () => {
  const [followed, restored] = await bannerOfEachPage({ coverage: completeCoverage, verificationStatus: 'verified', reason: fallbackReason });
  expect(followed).toBe(fallbackReason);
  expect(restored).toBe(fallbackReason);
});

test('states the limited verification of a partial report with a complete coverage, before and after a reload', async () => {
  const [followed, restored] = await bannerOfEachPage({
    coverage: completeCoverage, verificationStatus: 'partial', reason: 'The report is partial, because the writer stopped before the end of the draft.',
  });
  expect(followed).toBe(verificationCaveat);
  expect(restored).toBe(verificationCaveat);
});

test('states each cause of a partial report when its coverage and its verification are limited', async () => {
  const [followed, restored] = await bannerOfEachPage({ coverage: gapCoverage, verificationStatus: 'partial', reason: gapReason });
  expect(followed).toBe(`${coverageCaveat} ${verificationCaveat}`);
  expect(restored).toBe(`${coverageCaveat} ${verificationCaveat}`);
});

test('does not claim limited coverage when a time limit stopped the run after covering every required question', async () => {
  const [followed, restored] = await bannerOfEachPage({
    coverage: completeCoverage, verificationStatus: 'verified', stopReason: 'deadline', reason: fallbackReason,
  });
  expect(followed).toBe(fallbackReason);
  expect(restored).toBe(fallbackReason);
});

test('does not claim limited coverage when a spend limit stopped the run after covering every required question', async () => {
  const [followed, restored] = await bannerOfEachPage({
    coverage: completeCoverage, verificationStatus: 'verified', stopReason: 'budget', reason: fallbackReason,
  });
  expect(followed).toBe(fallbackReason);
  expect(restored).toBe(fallbackReason);
});

test('states only the verification caveat when a time limit stopped the run after covering every required question and checks changed the summary', async () => {
  const [followed, restored] = await bannerOfEachPage({
    coverage: completeCoverage, verificationStatus: 'partial', stopReason: 'deadline', reason: claimsReason,
  });
  expect(followed).toBe(verificationCaveat);
  expect(restored).toBe(verificationCaveat);
});

test('states the spend limit when a budget limit stopped the run with a gap in its coverage, before and after a reload', async () => {
  const [followed, restored] = await bannerOfEachPage({
    coverage: gapCoverage, verificationStatus: 'verified', stopReason: 'budget', reason: gapReason,
  });
  expect(followed).toBe(budgetCaveat);
  expect(restored).toBe(budgetCaveat);
});

test('says that the report is partial when the service gives no cause and the coverage is complete', async () => {
  const [followed, restored] = await bannerOfEachPage({ coverage: completeCoverage, verificationStatus: 'verified' });
  expect(followed).toBe(noCauseCaveat);
  expect(restored).toBe(noCauseCaveat);
});

test('shows a verification caveat as soon as a partially verified report arrives', async () => {
  const stream = runStream();
  mockRun((input) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (input === `/api${runPath}/report`) {
      return Response.json(artifact({ status: 'finalizing', verificationStatus: 'partial' }));
    }
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(...draftEvents());
  await view.findByRole('heading', { name: 'Draft answer' });

  stream.emit(eventOf(5, 'report.completed', { artifactId: 'report_1', version: 1, revised: true, verificationStatus: 'partial' }));
  const panel = await view.findByRole('region', { name: 'Research report' });
  expect(within(panel).getByRole('status').textContent).toBe(verificationCaveat);
  expect(within(panel).getByRole('heading', { name: 'Persisted report' })).toBeTruthy();
  expect(view.queryByText('Research complete')).toBeNull();
  expect(view.queryByText('Verified with revisions')).toBeNull();
  stream.emit(eventOf(6, 'run.terminal', { status: 'partial', reason: 'deadline' }));
  expect(await view.findByText('Research ended with partial results')).toBeTruthy();
});

test('shows a failure reason and removes the draft', async () => {
  const stream = runStream();
  mockRun((input) => input === `/api${runPath}/stream?after=0` ? stream.response() : undefined);
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(...draftEvents());
  await view.findByRole('heading', { name: 'Draft answer' });

  stream.emit(eventOf(5, 'run.terminal', { status: 'failed', reason: 'No meaningful evidence was found.' }));
  expect(await view.findByText('No meaningful evidence was found.')).toBeTruthy();
  expect(view.queryByRole('region', { name: 'Report content' })).toBeNull();
  expect(view.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();
});

test('names the failed status when the server gives no reason', async () => {
  window.sessionStorage.setItem(currentRunKey, runId);
  mockRun((input) => input === `/api${runPath}` ? Response.json(snapshot({ status: 'failed' })) : undefined);
  const view = render(<ResearchScreen />);
  expect(await view.findByText('Research failed.')).toBeTruthy();
  expect(view.queryByRole('region', { name: 'Report content' })).toBeNull();
});

test('cancels once, stops following and keeps findings and the unverified draft', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  const stream = runStream();
  const cancelUrl = `/api${runPath}/actions/cancel`;
  const cancel = Promise.withResolvers<Response>();
  // The service writes `run.terminal` when it cancels the run. The clock is at the twelfth second then.
  const terminal = { ...eventOf(5, 'run.terminal', { status: 'cancelled' }), createdAt: '2026-11-29T09:00:12.000Z' };
  const events = [...draftEvents(), terminal];
  const cancelled = snapshot({ status: 'cancelled', phase: null, eventWatermark: 5, findings: [card(1)] });
  const fetch = mockRun((input, init) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (input === cancelUrl && init?.method === 'POST') return cancel.promise;
    if (input === `/api${runPath}/events?after=0&limit=100`) return Response.json({ data: events });
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(...draftEvents());
  await view.findByRole('heading', { name: 'Draft answer' });
  // The clock of the view is read in an effect, which runs after the commit that shows the draft.
  await waitFor(() => expect(view.getAllByText('0:12')).toHaveLength(1));

  const button = view.getByRole('button', { name: 'Cancel research' }) as HTMLButtonElement;
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  clock.mockReturnValue(Date.parse(at) + 75_000);
  cancel.resolve(Response.json(cancelled));
  stream.emit(terminal);

  expect(await view.findByText('Research cancelled')).toBeTruthy();
  // The run ended at the twelfth second, so a later time of the clock does not change its elapsed time.
  await waitFor(() => expect(view.getAllByText('0:12')).toHaveLength(1));
  expect(view.getByText('0:12').getAttribute('datetime')).toBe('PT12S');
  expect(stream.stop).toHaveBeenCalledTimes(1);
  expect(view.getByRole('heading', { name: 'Bridge toll' })).toBeTruthy();
  expect(view.getByRole('heading', { name: 'Draft answer' })).toBeTruthy();
  expect(view.getByText('Draft · Not verified')).toBeTruthy();
  expect(view.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();
  expect(view.queryByRole('button', { name: 'Cancel research' })).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => url === cancelUrl)).toHaveLength(1);

  view.unmount();
  fetch.mockImplementation(async (input) => {
    if (input === `/api${runPath}`) return Response.json(cancelled);
    if (input === `/api${runPath}/events?after=0&limit=100`) return Response.json({ data: events });
    return Response.json(capabilities);
  });
  const restored = render(<ResearchScreen />);
  expect(await restored.findByRole('heading', { name: 'Draft answer' })).toBeTruthy();
  expect(restored.getByRole('heading', { name: 'Bridge toll' })).toBeTruthy();
  expect(restored.queryByRole('button', { name: 'Cancel research' })).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => url === cancelUrl)).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => String(url).includes('/stream'))).toHaveLength(1);
});

test('keeps following the run when the cancel fails, and accepts a second attempt', async () => {
  const stream = runStream();
  const cancelUrl = `/api${runPath}/actions/cancel`;
  const fetch = mockRun((input, init) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (input === cancelUrl && init?.method === 'POST') {
      return new Response(JSON.stringify({ title: 'Conflict', status: 409, detail: 'The run is not active.' }), {
        status: 409, headers: { 'Content-Type': 'application/problem+json' },
      });
    }
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'investigating' }));
  await view.findByText('Investigating');

  const cancelAgain = (): HTMLButtonElement => view.getByRole('button', { name: 'Cancel research' }) as HTMLButtonElement;
  fireEvent.click(cancelAgain());
  await waitFor(() => expect(view.getByRole('alert').textContent).toBe('Could not cancel the research. Try again.'));
  // The view still follows the run, so its phase stays on screen and the user can try again.
  expect(view.getByText('Investigating')).toBeTruthy();
  await waitFor(() => expect(cancelAgain().disabled).toBe(false));

  fireEvent.click(cancelAgain());
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === cancelUrl)).toHaveLength(2));
  stream.emit(eventOf(3, 'run.terminal', { status: 'cancelled' }));
  expect(await view.findByText('Research cancelled')).toBeTruthy();
});

test('shows no error of the cancel when the run ends before the answer of the cancel', async () => {
  const stream = runStream();
  const cancelUrl = `/api${runPath}/actions/cancel`;
  const cancel = Promise.withResolvers<Response>();
  mockRun((input, init) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (input === cancelUrl && init?.method === 'POST') return cancel.promise;
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'investigating' }));
  await view.findByText('Investigating');

  fireEvent.click(view.getByRole('button', { name: 'Cancel research' }));
  stream.emit(eventOf(3, 'run.terminal', { status: 'cancelled' }));
  expect(await view.findByText('Research cancelled')).toBeTruthy();
  const start = (): HTMLButtonElement => view.getByRole('button', { name: 'Start research' }) as HTMLButtonElement;
  await waitFor(() => expect(start().disabled).toBe(false));
  // The answer of the cancel can fail on its way back. The view has the final state of the run, so it shows no error.
  await act(async () => { cancel.reject(new TypeError('fetch failed')); });
  expect(view.queryAllByRole('alert')).toHaveLength(0);
  expect(start().disabled).toBe(false);
});

const unavailableNote = 'Could not reach the research API. This page tries again. The elapsed time stopped at the last update.';
const ferry = { ...card(1, 'finding_02', 2), title: 'Ferry fare' };

/** Asserts that the view says that the API is unavailable and that its clock stopped at the first failed read. */
async function expectUnavailable(view: ReturnType<typeof render>): Promise<void> {
  await waitFor(() => expect(view.getAllByRole('alert')).toHaveLength(1), { timeout: 3_000 });
  expect(view.getByRole('alert').textContent).toBe(unavailableNote);
  // The status line no longer names the last phase as the current phase.
  expect(view.getByText('Research updates unavailable').getAttribute('role')).toBe('status');
  expect(view.queryByText('Investigating')).toBeNull();
  // The clock of the view goes one second forward at most. A tick does not change the elapsed time.
  await Bun.sleep(1_100);
  expect(view.getAllByText('0:12')).toHaveLength(1);
  expect(view.getByRole('heading', { name: 'Bridge toll' })).toBeTruthy();
}

test('says that the API is unavailable and stops the clock while each read is refused, then continues from the last ID', async () => {
  spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  const first = runStream();
  const resumed = runStream();
  // While the API is down, each read fails. The snapshot after the outage has the state at the third event.
  const running = snapshot({ status: 'running', phase: 'investigating', eventWatermark: 3, findings: [card(1)] });
  let down = false;
  let back = false;
  const fetch = mockRun((input) => {
    if (down) throw new TypeError('fetch failed');
    if (input === `/api${runPath}/stream?after=0`) return first.response();
    if (back && input === `/api${runPath}`) return Response.json(running);
    if (back && input === `/api${runPath}/stream`) return resumed.response();
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  first.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'investigating' }),
    eventOf(3, 'finding.upserted', { finding: card(1) }));
  await view.findByText('Investigating');
  await waitFor(() => expect(view.getAllByText('0:12')).toHaveLength(1));

  // The stream ends. Each read after it fails.
  down = true;
  first.end();
  await expectUnavailable(view);

  // The API answers again. The view removes the message and connects again from the last ID that it applied.
  down = false;
  back = true;
  await waitFor(() => expect(view.queryAllByRole('alert')).toHaveLength(0), { timeout: 3_000 });
  expect(view.getByText('Investigating').tagName).toBe('P');
  const replay = fetch.mock.calls.find(([url]) => url === `/api${runPath}/stream`);
  expect(new Headers(replay?.[1]?.headers).get('Last-Event-ID')).toBe('3');
  // The API sends the last card again with the next one. The view shows one card for each finding.
  resumed.emit(eventOf(3, 'finding.upserted', { finding: card(1) }), eventOf(4, 'finding.upserted', { finding: ferry }));
  await view.findByRole('heading', { name: 'Ferry fare' });
  const findings = within(view.getByRole('region', { name: 'Findings' }));
  expect(findings.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Bridge toll', 'Ferry fare']);
}, 15_000);

test('says that the API is unavailable and stops the clock while the API answers 503, then continues from a new snapshot', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  const first = runStream();
  const resumed = runStream();
  const later = snapshot({ status: 'running', phase: 'checking', eventWatermark: 4, findings: [card(1), ferry] });
  let down = false;
  let back = false;
  const unavailable = (): Response => new Response(JSON.stringify({ title: 'Service unavailable', status: 503 }), { status: 503 });
  const gone = (): Response => new Response(JSON.stringify({ title: 'Gone', status: 410, detail: 'This cursor expired.' }), {
    status: 410, headers: { 'Content-Type': 'application/problem+json' },
  });
  const fetch = mockRun((input) => {
    if (down) return unavailable();
    if (input === `/api${runPath}/stream?after=0`) return first.response();
    if (!back) return;
    if (input === `/api${runPath}`) return Response.json(later);
    if (input === `/api${runPath}/stream`) return gone();
    if (input === `/api${runPath}/events?after=0&limit=1`) return Response.json({ data: [eventOf(1, 'run.started', { startedAt: at })] });
    if (input === `/api${runPath}/stream?after=4`) return resumed.response();
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  first.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'investigating' }),
    eventOf(3, 'finding.upserted', { finding: card(1) }));
  await view.findByText('Investigating');
  await waitFor(() => expect(view.getAllByText('0:12')).toHaveLength(1));

  // The stream breaks. The API answers 503 to each read after it.
  down = true;
  first.fail();
  await expectUnavailable(view);

  // The API answers again. The cursor of the view is old, so the API answers 410. The view starts from a new snapshot.
  // The snapshot and the log have the first card again. The view shows one card for each finding.
  down = false;
  back = true;
  await waitFor(() => expect(view.queryAllByRole('alert')).toHaveLength(0), { timeout: 3_000 });
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === `/api${runPath}/stream?after=4`)).toBe(true), { timeout: 3_000 });
  expect(view.getByText('Checking evidence').tagName).toBe('P');
  resumed.emit(eventOf(5, 'finding.upserted', { finding: { ...card(1, 'finding_03', 3), title: 'Tunnel fee' } }));
  await view.findByRole('heading', { name: 'Tunnel fee' });
  const findings = within(view.getByRole('region', { name: 'Findings' }));
  expect(findings.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent))
    .toEqual(['Bridge toll', 'Ferry fare', 'Tunnel fee']);
  // The clock of the run goes on when the view has news again.
  clock.mockReturnValue(Date.parse(at) + 75_000);
  await waitFor(() => expect(view.getAllByText('1:15')).toHaveLength(1), { timeout: 3_000 });
}, 15_000);

test('says that the updates are unavailable and stops the clock when the follow of a run ends with an error', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  const stream = runStream();
  let lost = false;
  mockRun((input) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (lost && input === `/api${runPath}`) {
      return new Response(JSON.stringify({ title: 'Not found', status: 404, detail: 'This run has no stream.' }), {
        status: 404, headers: { 'Content-Type': 'application/problem+json' },
      });
    }
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  stream.emit(eventOf(1, 'run.started', { startedAt: at }), eventOf(2, 'run.phase', { phase: 'investigating' }));
  await view.findByText('Investigating');
  await waitFor(() => expect(view.getAllByText('0:12')).toHaveLength(1));

  // A problem below 500 gives its detail. The view does not try again, so it says that the run has no current phase.
  lost = true;
  stream.end();
  expect((await view.findByText('Research updates unavailable')).getAttribute('role')).toBe('status');
  expect(view.getByRole('alert').textContent).toBe('This run has no stream.');
  expect(view.queryByText('Investigating')).toBeNull();
  expect(view.queryByText(unavailableNote)).toBeNull();
  const start = (): HTMLButtonElement => view.getByRole('button', { name: 'Start research' }) as HTMLButtonElement;
  await waitFor(() => expect(start().disabled).toBe(false));
  // The view has no news of the run, so the elapsed time stays at its last tick.
  clock.mockReturnValue(Date.parse(at) + 72_000);
  await Bun.sleep(1_100);
  expect(view.getAllByText('0:12')).toHaveLength(1);
}, 15_000);

test.each(['unavailable', 'refused'])('keeps the report selectable when clipboard access is %s', async (failure) => {
  window.sessionStorage.setItem(currentRunKey, runId);
  mockRun((input) => {
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'completed' }));
    if (input === `/api${runPath}/report`) return Response.json(artifact());
  });
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  if (failure === 'unavailable') Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  else spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Clipboard denied'));
  try {
    const view = render(<ResearchScreen />);
    fireEvent.click(await view.findByRole('button', { name: 'Copy Markdown' }));
    expect(await view.findByText('Could not copy the report. You can select its text to copy it.')).toBeTruthy();
    expect(view.getByRole('region', { name: 'Report content' }).textContent).toBe('Persisted report');
  } finally {
    if (failure === 'unavailable') {
      if (original === undefined) Reflect.deleteProperty(navigator, 'clipboard');
      else Object.defineProperty(navigator, 'clipboard', original);
    }
  }
});

test('allows only exact captured report links after sources load', async () => {
  window.sessionStorage.setItem(currentRunKey, runId);
  const sources = Promise.withResolvers<Response>();
  const source: Source = {
    id: 's1', runId, url: 'https://example.test/cost_(2026)', canonicalUrl: 'http://example.test/cost',
    title: 'Costs', retrievedAt: at, provider: 'fixture', captureType: 'full_content', contentHash: 'hash',
  };
  const markdown = [
    '# Report', ' ', 'Citations [S1], [S1, S2] and [S1-S3].',
    `- [Captured](${source.url})`,
    `- <${source.canonicalUrl}>`,
    '- [Wrong run](https://other.test/)',
    '- [Different spelling](https://EXAMPLE.test/cost_(2026))',
    '- [Script](javascript:alert(1))',
    '- [Data](data:text/html,script)',
    '- [Relative](//example.test/cost)',
    `- ![Pixel](${source.url})`,
    '- <img src="https://example.test/pixel" onerror="alert(1)">',
    '- <script>alert(2)</script>',
  ].join('\n');
  mockRun((input) => {
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'completed' }));
    if (input === `/api${runPath}/report`) return Response.json(artifact({ report: markdown }));
    if (input === `/api${runPath}/sources`) return sources.promise;
  });
  const view = render(<ResearchScreen />);
  const content = within(await view.findByRole('region', { name: 'Report content' }));
  expect(content.queryAllByRole('link')).toHaveLength(0);
  expect(content.getByText(`Captured (${source.url})`)).toBeTruthy();

  sources.resolve(Response.json({ data: [
    source, { ...source, id: 's2', url: 'javascript:alert(1)', canonicalUrl: 'data:text/html,script' },
    { ...source, id: 's3', runId: 'other_run', url: 'https://other.test/' },
  ] }));
  expect(await content.findByRole('link', { name: 'Captured' })).toBeTruthy();
  expect(content.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([source.url, source.canonicalUrl]);
  expect(content.getByText('Citations [S1], [S1, S2] and [S1-S3].')).toBeTruthy();
  expect(content.getByText(source.url)).toBeTruthy();
  expect(content.getByText('<img src="https://example.test/pixel" onerror="alert(1)">')).toBeTruthy();
  expect(content.getByText('<script>alert(2)</script>')).toBeTruthy();
  expect(view.container.querySelector('img, script')).toBeNull();
});

test('leaves report URLs as text when the source request fails', async () => {
  window.sessionStorage.setItem(currentRunKey, runId);
  const url = 'https://example.test/report';
  const fetch = mockRun((input) => {
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'completed' }));
    if (input === `/api${runPath}/report`) return Response.json(artifact({ report: `[Source](${url})` }));
    if (input === `/api${runPath}/sources`) return Response.json({ detail: 'Unavailable' }, { status: 502 });
  });
  const view = render(<ResearchScreen />);
  expect(await view.findByText(`Source (${url})`)).toBeTruthy();
  await waitFor(() => expect(fetch.mock.calls.some(([input]) => input === `/api${runPath}/sources`)).toBe(true));
  expect(view.queryByRole('link')).toBeNull();
});

test('keeps completion and copying hidden until a persisted report is available', async () => {
  window.sessionStorage.setItem(currentRunKey, runId);
  mockRun((input) => {
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'completed' }));
    if (input === `/api${runPath}/report`) return Response.json(artifact({ report: null, verificationStatus: null }));
  });
  const view = render(<ResearchScreen />);
  expect(await view.findByText('Waiting for the report')).toBeTruthy();
  expect(view.queryByText('Research complete')).toBeNull();
  expect(view.queryByRole('region', { name: 'Research report' })).toBeNull();
  expect(view.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();
});

test('reloads the run, replays the draft once and reads the persisted report even without revisions', async () => {
  const first = runStream();
  const resumed = runStream();
  const events = draftEvents();
  const persisted = Promise.withResolvers<Response>();
  const markdown = draft + ' More evidence.\n\n## Sources\n\n- S1: Bridge toll.\n';
  const writeText = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  let reloading = false;
  const fetch = mockRun((input) => {
    if (input === `/api${runPath}/stream?after=0`) return first.response();
    if (reloading && input === `/api${runPath}`) {
      return Response.json(snapshot({ status: 'finalizing', phase: 'writing', eventWatermark: 4, findings: [card(1)] }));
    }
    if (input === `/api${runPath}/events?after=0&limit=100`) return Response.json({ data: events });
    if (input === `/api${runPath}/stream?after=4`) return resumed.response();
    if (input === `/api${runPath}/report`) return persisted.promise;
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  first.emit(...events);
  await view.findByRole('heading', { name: 'Draft answer' });
  expect(window.sessionStorage.getItem(currentRunKey)).toBe(runId);
  view.unmount();

  reloading = true;
  const restored = render(<ResearchScreen />);
  expect(await restored.findByRole('heading', { name: 'Draft answer' })).toBeTruthy();
  expect(restored.getByRole('textbox', { name: 'Research question' })).toHaveProperty('value', queued.topic);
  expect(restored.getAllByRole('heading', { name: 'Bridge toll' })).toHaveLength(1);
  await waitFor(() => expect(fetch.mock.calls.some(([input]) => input === `/api${runPath}/stream?after=4`)).toBe(true));
  resumed.emit(events[3], eventOf(5, 'report.delta', { version: 1, offset: draft.length, text: ' More evidence.' }));
  expect(await restored.findByText('Some draft evidence [S1]. More evidence.')).toBeTruthy();
  resumed.emit(eventOf(6, 'report.completed', { artifactId: 'report_1', version: 1, revised: false, verificationStatus: 'verified' }),
    eventOf(7, 'run.terminal', { status: 'completed' }));
  await waitFor(() => expect(fetch.mock.calls.some(([input]) => input === `/api${runPath}/report`)).toBe(true));
  expect(restored.queryByRole('button', { name: 'Copy Markdown' })).toBeNull();
  persisted.resolve(Response.json(artifact({ report: markdown })));
  expect(await restored.findByRole('region', { name: 'Research report' })).toBeTruthy();
  expect(await restored.findByText('Research complete')).toBeTruthy();
  expect(restored.getByRole('heading', { name: 'Sources' })).toBeTruthy();
  expect(restored.queryByText('Verified with revisions')).toBeNull();
  fireEvent.click(restored.getByRole('button', { name: 'Copy Markdown' }));
  expect(await restored.findByText('Report copied.')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(markdown);
  expect(fetch.mock.calls.filter(([input]) => input === `/api${runPath}/report`)).toHaveLength(1);
  expect(fetch.mock.calls.filter(([input]) => input === `/api${runsPath}`)).toHaveLength(1);
});

const bridgeToll = 'How much does the bridge toll cost?';

/** The effective request of a run, as the service states it in the params of its snapshot. */
function runParams(depth: ApiDepth, reportWriterMode?: ReportWriterMode): ResearchRunParams {
  return { topic: bridgeToll, depth, optimizeFor: 'balanced', harness: { type: 'massively_parallel', reportWriterMode } };
}

/** The values of the two selectors of the form, and whether a user can change them: `[mode, writer, disabled]`. */
function formValues(view: ReturnType<typeof render>): [string, string, boolean] {
  const mode = view.getByRole('combobox', { name: 'Research mode' }) as HTMLSelectElement;
  const writer = view.getByRole('combobox', { name: 'Report writer' }) as HTMLSelectElement;
  return [mode.value, writer.value, mode.disabled && writer.disabled];
}

function writerOptions(view: ReturnType<typeof render>): (string | null)[] {
  return within(view.getByRole('combobox', { name: 'Report writer' })).getAllByRole('option').map((option) => option.textContent);
}

/** A page that loads a run in research. `posts` receives each request that creates a run, and the service then states its params. */
async function loadRun(params: ResearchRunParams, capabilitiesResponse: () => Response = () => Response.json(capabilities)) {
  window.sessionStorage.setItem(currentRunKey, runId);
  const first = runStream();
  const second = runStream();
  let current = snapshot({ status: 'running', phase: 'investigating', params });
  const posts: CreateResearchRunRequest[] = [];
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return capabilitiesResponse();
    if (input === `/api${runPath}/stream?after=0`) return (current.status === 'running' ? first : second).response();
    if (input === `/api${runPath}`) return Response.json(current);
    if (input === `/api${runPath}/report`) return Response.json(artifact());
    if (input === `/api${runsPath}` && init?.method === 'POST') {
      const request: CreateResearchRunRequest = JSON.parse(String(init.body));
      posts.push(request);
      current = snapshot({ status: 'queued', phase: null, params: runParams(request.depth ?? 'quick', request.harness?.reportWriterMode) });
      return Response.json(current, { status: 202 });
    }
    return Response.json({ detail: 'Unexpected test request' }, { status: 404 });
  });
  const view = render(<ResearchScreen />);
  await view.findByText('Investigating');
  return { view, first, posts };
}

test.each([
  ['deep', 'sota'],
  ['deep', 'default'],
  ['quick', 'sota'],
  ['quick', undefined],
] as const)('restores the depth %s and the writer %s of the run in the form of a page that loads', async (depth, reportWriterMode) => {
  const { view } = await loadRun(runParams(depth, reportWriterMode));
  // The form is read only and states the topic, the mode and the writer of the run.
  expect(formValues(view)).toEqual([depth, reportWriterMode ?? 'default', true]);
  expect(view.getByRole('textbox', { name: 'Research question' })).toHaveProperty('value', bridgeToll);
});

test('keeps the depth and the writer of the restored run in the form, and sends them with a new submission', async () => {
  const { view, first, posts } = await loadRun(runParams('deep', 'sota'));

  first.emit(eventOf(1, 'run.terminal', { status: 'completed' }));
  expect(await view.findByText('Research complete')).toBeTruthy();
  await waitFor(() => expect(formValues(view)).toEqual(['deep', 'sota', false]));

  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: 'How much is the toll for a truck?' } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  await view.findByText('Waiting to start');
  expect(posts).toEqual([{ topic: 'How much is the toll for a truck?', depth: 'deep', harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }]);
  expect(formValues(view)).toEqual(['deep', 'sota', true]);
});

test.each([
  ['do not offer SOTA', (): Response => Response.json({ ...capabilities, writerModes: ['default'], sotaAvailable: false })],
  ['fail to load', (): Response => { throw new TypeError('fetch failed'); }],
] as const)('states the SOTA writer of the restored run while the capabilities %s, then offers the default writer to a new run', async (_, capabilitiesResponse) => {
  const { view, first, posts } = await loadRun(runParams('deep', 'sota'), capabilitiesResponse);
  // The form is read only, so it states the writer of the run although the capabilities do not offer it.
  expect(formValues(view)).toEqual(['deep', 'sota', true]);
  expect(writerOptions(view)).toHaveLength(2);
  expect(writerOptions(view)[1]).toBe('SOTA');

  first.emit(eventOf(1, 'run.terminal', { status: 'cancelled' }));
  expect(await view.findByText('Research cancelled')).toBeTruthy();
  // The form is for a new run now. It offers the writers of the capabilities only.
  await waitFor(() => expect(formValues(view)).toEqual(['deep', 'default', false]));
  expect(writerOptions(view)).toHaveLength(1);

  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  await view.findByText('Waiting to start');
  expect(posts).toEqual([{ topic: bridgeToll, depth: 'deep', harness: { type: 'massively_parallel', reportWriterMode: 'default' } }]);
  expect(formValues(view)).toEqual(['deep', 'default', true]);
});

test.each([
  { sotaAvailable: true, writerModes: ['default'] },
  { sotaAvailable: false, writerModes: ['default', 'sota'] },
])('hides SOTA when the fields of the capabilities disagree: %j', async (fields) => {
  spyOnFetch().mockImplementation(async () => Response.json({ ...capabilities, ...fields }));
  const view = render(<ResearchScreen />);
  await view.findByRole('option', { name: 'Configured Qwen model' });
  expect(view.queryAllByRole('option', { name: 'SOTA' })).toHaveLength(0);
});

test('enables the submit action only when the question has text and no submission is in flight', async () => {
  const create = Promise.withResolvers<Response>();
  const fetch = spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}` && init?.method === 'POST') return create.promise;
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'queued', phase: null }));
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  const start = (): HTMLButtonElement => view.getByRole('button', { name: 'Start research' }) as HTMLButtonElement;
  const question = view.getByRole('textbox', { name: 'Research question' }) as HTMLTextAreaElement;
  await view.findByRole('option', { name: 'SOTA' });
  expect(view.queryAllByText('Could not load writer options.')).toHaveLength(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(start().disabled).toBe(true);

  fireEvent.input(question, { target: { value: '   ' } });
  expect(start().disabled).toBe(true);
  fireEvent.input(question, { target: { value: '  How much does the bridge toll cost?  ' } });
  expect(start().disabled).toBe(false);
  fireEvent.click(start());
  // The question on screen is the question that the service receives.
  expect(question.value).toBe('How much does the bridge toll cost?');
  expect(start().disabled).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);

  create.resolve(Response.json(snapshot({ status: 'queued', phase: null }), { status: 202 }));
  await view.findByText('Waiting to start');
  expect(start().disabled).toBe(true);
});

test('sends one request for a second submission while the first is in flight', async () => {
  const create = Promise.withResolvers<Response>();
  let creations = 0;
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}` && init?.method === 'POST') {
      creations += 1;
      return create.promise;
    }
    if (input === `/api${runPath}`) return Response.json(snapshot({ status: 'queued', phase: null }));
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  await view.findByRole('option', { name: 'SOTA' });
  const form = view.getByRole('textbox', { name: 'Research question' }).closest('form')!;
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: 'How much does the bridge toll cost?' } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(creations).toBe(1);
  expect(view.getAllByRole('region', { name: 'Research progress' })).toHaveLength(1);

  create.resolve(Response.json(snapshot({ status: 'queued', phase: null }), { status: 202 }));
  await view.findByText('Waiting to start');
  expect(creations).toBe(1);
});

test('submits with the default writer and shows a note when the capabilities fail to load', async () => {
  const queued = snapshot({ status: 'queued', phase: null });
  let submitted: CreateResearchRunRequest | undefined;
  spyOnFetch().mockImplementation(async (input, init) => {
    if (input === '/api/v1/capabilities') throw new TypeError('fetch failed');
    if (input === `/api${runsPath}`) {
      submitted = JSON.parse(String(init?.body));
      return Response.json(queued, { status: 202 });
    }
    if (input === `/api${runPath}`) return Response.json(queued);
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  expect((await view.findByText('Could not load writer options.')).getAttribute('role')).toBe('status');
  expect(view.queryAllByRole('option', { name: 'SOTA' })).toHaveLength(0);

  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: queued.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  await view.findByText('Waiting to start');
  expect(submitted).toEqual({
    topic: queued.topic, depth: 'quick', harness: { type: 'massively_parallel', reportWriterMode: 'default' },
  });
  expect(view.queryAllByRole('option', { name: 'Configured research model' })).toHaveLength(1);
});

test.each([
  [400, 'The question is too long.'],
  [500, 'The database is not available.'],
] as const)('shows the detail of the problem only for a status below 500: %s', async (status, detail) => {
  spyOnFetch().mockImplementation(async (input) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}`) {
      return new Response(JSON.stringify({ type: 'about:blank', title: detail, status, detail }), {
        status, headers: { 'Content-Type': 'application/problem+json' },
      });
    }
    throw new Error(`No request is expected for ${String(input)}`);
  });
  const view = render(<ResearchScreen />);
  await view.findByRole('option', { name: 'SOTA' });
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: 'How much does the bridge toll cost?' } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  expect((await view.findByRole('alert')).textContent).toBe(status < 500 ? detail : 'Could not start the research. Try again.');
});

test('formats the elapsed time in minutes and in hours from the start time of the run', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(at) + 12_000);
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; } });
  const running = snapshot({ status: 'running', phase: 'investigating' });
  spyOnFetch().mockImplementation(async (input) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}`) return Response.json(running, { status: 202 });
    if (input === `/api${runPath}`) return Response.json(running);
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const view = render(<ResearchScreen />);
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: running.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));
  stream!.enqueue(new TextEncoder().encode(`id: 1\ndata: ${JSON.stringify(eventOf(1, 'run.started', { startedAt: at }))}\n\n`));
  await view.findByText('0:12');

  // The view reads the clock again each second.
  for (const [offset, label] of [[3_599_000, '59:59'], [3_600_000, '1:00:00']] as const) {
    clock.mockReturnValue(Date.parse(at) + offset);
    await waitFor(() => expect(view.getAllByText(label)).toHaveLength(1), { timeout: 2_500 });
  }
});

const historyPath = `/api${runsPath}?limit=20`;

test('lists previous runs in the history with their mode and status, one page at a time', async () => {
  const older = snapshot({ id: 'run_older', topic: 'Which heat pumps sell best?', status: 'failed', phase: null, params: { ...queued.params, depth: 'deep' } });
  mockRun((input) => {
    if (input === historyPath) return Response.json({ data: [snapshot({ status: 'completed', phase: null })], nextCursor: 'page_2' });
    if (input === `/api${runsPath}?cursor=page_2&limit=20`) return Response.json({ data: [older], nextCursor: null });
  });
  const view = render(<ResearchScreen />);
  fireEvent.click(view.getByRole('button', { name: 'History' }));

  const history = await view.findByRole('region', { name: 'History' });
  const first = await within(history).findByRole('button', { name: /How much does the bridge toll cost\?/ });
  expect(first.textContent).toContain('Fast');
  expect(first.textContent).toContain('Report ready');
  expect(view.queryByRole('textbox', { name: 'Research question' })).toBeNull();

  fireEvent.click(within(history).getByRole('button', { name: 'Show more' }));
  const second = await within(history).findByRole('button', { name: /Which heat pumps sell best\?/ });
  expect(second.textContent).toContain('Deep');
  expect(second.textContent).toContain('Failed');
  expect(within(history).getAllByRole('listitem')).toHaveLength(2);
  expect(within(history).queryByRole('button', { name: 'Show more' })).toBeNull();
});

test('opens the report of a run from the history', async () => {
  const done = snapshot({ status: 'completed', phase: null, params: { ...queued.params, depth: 'deep' } });
  mockRun((input) => {
    if (input === historyPath) return Response.json({ data: [done], nextCursor: null });
    if (input === `/api${runPath}`) return Response.json(done);
    if (input === `/api${runPath}/report`) return Response.json(artifact());
  });
  const view = render(<ResearchScreen />);
  fireEvent.click(view.getByRole('button', { name: 'History' }));
  fireEvent.click(await view.findByRole('button', { name: /How much does the bridge toll cost\?/ }));

  const panel = await view.findByRole('region', { name: 'Research report' });
  expect(within(panel).getByRole('heading', { name: 'Persisted report' })).toBeTruthy();
  expect(view.queryByRole('region', { name: 'History' })).toBeNull();
  expect(view.getByRole('textbox', { name: 'Research question' })).toHaveProperty('value', done.topic);
  expect(view.getByRole('option', { name: 'Deep', selected: true })).toBeTruthy();
  expect(window.sessionStorage.getItem(currentRunKey)).toBe(runId);
});

test('stops following the current run when a run opens from the history', async () => {
  const stream = runStream();
  const other = snapshot({ id: 'run_other', topic: 'Which heat pumps sell best?', status: 'completed', phase: null });
  mockRun((input) => {
    if (input === `/api${runPath}/stream?after=0`) return stream.response();
    if (input === historyPath) return Response.json({ data: [other], nextCursor: null });
    if (input === `/api${runsPath}/run_other`) return Response.json(other);
    if (input === `/api${runsPath}/run_other/report`) return Response.json(artifact({ id: 'run_other', report: '# Other report' }));
  });
  const view = render(<ResearchScreen />);
  submitRun(view);
  await waitFor(() => expect(window.sessionStorage.getItem(currentRunKey)).toBe(runId));

  fireEvent.click(view.getByRole('button', { name: 'History' }));
  fireEvent.click(await view.findByRole('button', { name: /Which heat pumps sell best\?/ }));

  const panel = await view.findByRole('region', { name: 'Research report' });
  expect(within(panel).getByRole('heading', { name: 'Other report' })).toBeTruthy();
  expect(window.sessionStorage.getItem(currentRunKey)).toBe('run_other');
  await waitFor(() => expect(stream.stop).toHaveBeenCalled());
});

test('states an empty history', async () => {
  mockRun((input) => input === historyPath ? Response.json({ data: [], nextCursor: null }) : undefined);
  const view = render(<ResearchScreen />);
  fireEvent.click(view.getByRole('button', { name: 'History' }));
  expect(await view.findByText('You have no research yet.')).toBeTruthy();
});

test('tries the history again after a failed load', async () => {
  let calls = 0;
  mockRun((input) => {
    if (input !== historyPath) return undefined;
    calls += 1;
    return calls === 1 ? Response.json({ detail: 'Unavailable' }, { status: 503 }) : Response.json({ data: [queued], nextCursor: null });
  });
  const view = render(<ResearchScreen />);
  fireEvent.click(view.getByRole('button', { name: 'History' }));
  const alert = await view.findByRole('alert');
  expect(alert.textContent).toContain('Could not load your research history.');

  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
  const item = await view.findByRole('button', { name: /How much does the bridge toll cost\?/ });
  expect(item.textContent).toContain('Waiting to start');
  expect(view.queryByRole('alert')).toBeNull();
});

test('returns from the history to the start screen with the brand button', async () => {
  mockRun((input) => input === historyPath ? Response.json({ data: [], nextCursor: null }) : undefined);
  const view = render(<ResearchScreen />);
  fireEvent.click(view.getByRole('button', { name: 'History' }));
  await view.findByText('You have no research yet.');
  fireEvent.click(view.getByRole('button', { name: 'Deep Sprinter' }));
  expect(view.queryByRole('region', { name: 'History' })).toBeNull();
  expect(view.getByRole('textbox', { name: 'Research question' })).toBeTruthy();
});
