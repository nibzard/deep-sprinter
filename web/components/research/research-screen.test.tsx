import './test-dom';
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { CreateResearchRunRequest, ResearchEvent, RunCapabilities } from '../../lib/research-contract';
import { at, card, eventOf, runPath, runsPath, snapshot } from '../../lib/research-test-fixtures';
import { ResearchScreen } from './research-screen';

const capabilities: RunCapabilities = {
  defaultWriterLabel: 'Configured Qwen model',
  writerModes: ['default', 'sota'],
  sotaAvailable: true,
  limits: {
    fast: { maxCostUsd: 0.35, maxWallClockMs: 60_000, evidenceDeadlineMs: 8_000 },
    deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 20_000 },
  },
};

afterEach(() => {
  cleanup();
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

test('says that the updates are unavailable when the stream of a created run fails', async () => {
  const queued = snapshot({ status: 'queued', phase: null });
  spyOnFetch().mockImplementation(async (input) => {
    if (input === '/api/v1/capabilities') return Response.json(capabilities);
    if (input === `/api${runsPath}`) return Response.json(queued, { status: 202 });
    if (input === `/api${runPath}`) return Response.json(queued);
    return new Response(JSON.stringify({ title: 'Not found', status: 404, detail: 'This run has no stream.' }), {
      status: 404, headers: { 'Content-Type': 'application/problem+json' },
    });
  });
  const view = render(<ResearchScreen />);
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: queued.topic } });
  fireEvent.click(view.getByRole('button', { name: 'Start research' }));

  // A problem below 500 gives its detail. The phase line says that the view no longer follows the run.
  expect((await view.findByText('Research updates unavailable')).getAttribute('role')).toBe('status');
  expect(view.getByRole('alert').textContent).toBe('This run has no stream.');
  expect(view.getByRole('region', { name: 'Research progress' })).toBeTruthy();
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

test('stops the clock and shows the reason when the run fails', async () => {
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
  const emit = (...events: ResearchEvent[]): void => {
    stream!.enqueue(new TextEncoder().encode(events.map((event) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`).join('')));
  };
  const view = render(<ResearchScreen />);
  const start = (): HTMLButtonElement => view.getByRole('button', { name: 'Start research' }) as HTMLButtonElement;
  fireEvent.input(view.getByRole('textbox', { name: 'Research question' }), { target: { value: running.topic } });
  fireEvent.click(start());
  emit(eventOf(1, 'run.started', { startedAt: at }));
  await view.findByText('0:12');

  emit(eventOf(2, 'run.terminal', { status: 'failed', reason: 'The budget of the run is used.' }));
  await view.findByText('The budget of the run is used.');
  expect(view.getByText('Research failed')).toBeTruthy();
  await waitFor(() => expect(start().disabled).toBe(false));
  // The run has ended, so a later time of the clock does not change its elapsed time.
  clock.mockReturnValue(Date.parse(at) + 72_000);
  await Bun.sleep(1_300);
  expect(view.getAllByText('0:12')).toHaveLength(1);
});
