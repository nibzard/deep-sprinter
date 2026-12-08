import { afterEach, expect, test } from 'bun:test';
import { createResearchClient } from './research-client';
import type { ResearchEvent, VerificationStatus } from './research-contract';
import type { ResearchState } from './research-state';
import { subscribeToResearchRun } from './research-stream';
import type { StreamConnection } from './research-stream';
import { artifact, card, eventOf, origin, runId, runPath, snapshot } from './research-test-fixtures';

const heartbeat = ': heartbeat\n\n';
const encoder = new TextEncoder();
const streamPath = `${runPath}/stream`;
const reportPath = `${runPath}/report`;
const firstEventPath = `${runPath}/events?after=0&limit=1`;
const logPath = `${runPath}/events?after=0&limit=100`;
const startedAt = '2026-11-29T09:00:01.000Z';
const endedAt = '2026-11-29T09:04:00.000Z';

function frames(...events: ResearchEvent[]): string {
  return events.map((event) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function stream(text: string | ReadableStream<Uint8Array>): Response {
  return new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
}

const start = (id: number, version = 1): ResearchEvent => eventOf(id, 'report.started', { version });
const delta = (id: number, version: number, offset: number, text: string): ResearchEvent => eventOf(id, 'report.delta', { version, offset, text });
const completed = (id: number, version = 1, revised = false, verificationStatus: VerificationStatus = 'verified'): ResearchEvent =>
  eventOf(id, 'report.completed', { artifactId: 'artifact_1', version, revised, verificationStatus });
const began = (id = 1): ResearchEvent => eventOf(id, 'run.started', { startedAt });
function ended(id: number, status: 'completed' | 'partial' | 'failed' | 'cancelled', reason?: string): ResearchEvent {
  return { ...eventOf(id, 'run.terminal', reason === undefined ? { status } : { status, reason }), createdAt: endedAt };
}
const cancel = (id: number): ResearchEvent => ended(id, 'cancelled');

/** A client whose `fetch` gives the given answers in order. A request after the last answer gets HTTP 400.
 * The delay is 1 ms and not 0. A script stops its subscription after 100 requests, so a client that retries without end
 * fails its test at once. Each test also stops the subscriptions of its scripts at its end. A step that is a function
 * gets the path of the request. */
function scriptWithDelay(reconnectDelayMs: number, ...steps: Step[]) {
  const controller = new AbortController();
  open.add(controller);
  const requests: { path: string; lastEventId: string | null }[] = [];
  const states: ResearchState[] = [];
  const connections: StreamConnection[] = [];
  const client = createResearchClient({
    baseUrl: origin,
    fetch: async (url, init) => {
      const { pathname, search } = new URL(url);
      requests.push({ path: pathname + search, lastEventId: new Headers(init.headers).get('Last-Event-ID') });
      if (requests.length > 100) controller.abort(new Error('The script of the test stopped a subscription after 100 requests'));
      const step = steps.shift();
      const path = pathname + search;
      return typeof step === 'function' ? step(path) : step ?? new Response(null, { status: 400 });
    },
  });
  return {
    requests,
    states,
    connections,
    subscribe: (signal?: AbortSignal) =>
      subscribeToResearchRun(client, {
        runId,
        onState: (state) => { states.push(state); },
        onConnection: (connection) => { connections.push(connection); },
        reconnectDelayMs,
        signal: signal ?? controller.signal,
      }),
  };
}

const open = new Set<AbortController>();
afterEach(() => {
  for (const controller of open) controller.abort();
  open.clear();
});

type Step = Response | ((path: string) => Response);
const script = (...steps: Step[]) => scriptWithDelay(1, ...steps);

test('loads the snapshot then applies heartbeat-prefixed replay from its watermark in ID order', async () => {
  const wire = encoder.encode([
    heartbeat,
    frames(start(5, 1), delta(6, 1, 0, 'A😀B')),
    heartbeat,
    frames(eventOf(7, 'run.phase', { phase: 'checking' }), cancel(8)),
  ].join('').replaceAll('\n', '\r\n'));
  let cancelled = false;
  const response = stream(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of wire) controller.enqueue(Uint8Array.of(byte));
    },
    cancel() { cancelled = true; },
  }));
  const s = script(
    Response.json(snapshot({ eventWatermark: 4, findings: [card(2)] })),
    Response.json({ data: [began(1)] }),
    response,
  );

  const state = await s.subscribe();
  // The snapshot and the stream are two requests. The stream starts at the watermark of the snapshot.
  expect(s.requests).toEqual([
    { path: runPath, lastEventId: null },
    { path: firstEventPath, lastEventId: null },
    { path: `${streamPath}?after=4`, lastEventId: null },
  ]);
  expect(s.states.map((item) => item.lastEventId)).toEqual([4, 5, 6, 7, 8]);
  expect(s.states[0]).toMatchObject({ phase: 'live', status: 'running', startedAt, endedAt: null, findings: [card(2)] });
  expect(s.states[3].runPhase).toBe('checking');
  expect(state).toMatchObject({ phase: 'cancelled', findings: [card(2)], draft: { text: 'A😀B' }, startedAt, endedAt });
  expect(cancelled).toBe(true);
});

test('streams two draft versions and keeps only the three chunks of the newer draft', async () => {
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(
      start(1, 1), delta(2, 1, 0, 'Old '), delta(3, 1, 4, 'draft'),
      start(4, 2), delta(5, 1, 0, 'Stale'), delta(6, 3, 0, 'Future'),
      delta(7, 2, 0, 'New 😀'), start(8, 2), start(9, 1),
      delta(10, 2, 5, ' first and second'), delta(11, 2, 22, ' part'), cancel(12),
    )),
  );
  const state = await s.subscribe();
  expect(s.states[3].draft).toMatchObject({ version: 1, text: 'Old draft' });
  expect(s.states[4].draft).toMatchObject({ version: 2, text: '' });
  expect(s.states[5].draft).toBe(s.states[4].draft);
  expect(s.states[6].draft).toBe(s.states[4].draft);
  expect(s.states[10].draft).toMatchObject({ version: 2, text: 'New 😀 first and second' });
  expect(state.draft).toMatchObject({ version: 2, text: 'New 😀 first and second part', hasGap: false });
});

test.each(['EOF', 'read error', 'fetch error'])('refreshes after %s and resumes from the last applied ID', async (failure) => {
  const first = heartbeat + frames(start(3, 1), delta(4, 1, 0, 'A😀B'));
  let firstResponse: Response | (() => Response) = stream(first + 'id: 5\ndata: {');
  if (failure === 'read error') {
    firstResponse = stream(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(first)); },
      pull(controller) { controller.error(new TypeError('Network interrupted')); },
    }));
  }
  // The stream can end without `run.terminal`: here at the end of the body, in a read, or when the next
  // connection fails. The client reads the snapshot again and connects again from the last ID that it applied.
  const live = (): Response => Response.json(snapshot({ status: 'finalizing', phase: 'writing', eventWatermark: 6 }));
  const lostFetch = failure === 'fetch error' ? [() => { throw new TypeError('Network interrupted'); }, live] : [];
  const s = script(
    Response.json(snapshot({ eventWatermark: 2 })),
    Response.json({ data: [began(1)] }),
    firstResponse,
    live(),
    ...lostFetch,
    stream(heartbeat + frames(delta(4, 1, 0, 'A😀B'), delta(5, 1, 1, '😀B'), delta(6, 1, 2, 'BC'),
      eventOf(7, 'run.stats', { activeBranches: 0, findings: 0, sourcesExamined: 2 }), cancel(8))),
  );
  const state = await s.subscribe();
  const run = { path: runPath, lastEventId: null };
  const firstEvent = { path: firstEventPath, lastEventId: null };
  const opened = { path: `${streamPath}?after=2`, lastEventId: null };
  const resumed = { path: streamPath, lastEventId: '4' };
  expect(s.requests).toEqual(failure === 'fetch error' ? [run, firstEvent, opened, run, resumed, run, resumed] : [run, firstEvent, opened, run, resumed]);
  // A chunk that the draft has again after the reconnect changes nothing.
  expect(s.states[3].draft).toBe(s.states[2].draft);
  expect(s.states.map((item) => item.lastEventId)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  expect(state.draft?.text).toBe('A😀BC');
});

test('reads the report of a run that ended with its report when its log has no completion', async () => {
  const s = script(
    Response.json(snapshot({ status: 'completed', phase: null, eventWatermark: 2 })),
    Response.json({ data: [began(1), ended(2, 'completed')] }),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, logPath, reportPath]);
  expect(state).toMatchObject({ phase: 'report', lastEventId: 2, draft: null, report: { version: null, revised: false } });
});

test('restores a run that ended while no stream was open, and opens no new stream', async () => {
  const s = script(
    Response.json(snapshot({ status: 'queued' })),
    stream(heartbeat + frames(began(1), start(2, 1), delta(3, 1, 0, 'Part'))),
    Response.json(snapshot({ status: 'completed', phase: null, eventWatermark: 6, stopReason: 'sufficient', findings: [card(1)] })),
    Response.json({ data: [began(1), start(2, 1), delta(3, 1, 0, 'Part'), delta(4, 1, 6, ' two'), completed(5), ended(6, 'completed')] }),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests).toEqual([
    { path: runPath, lastEventId: null }, { path: `${streamPath}?after=0`, lastEventId: null },
    { path: runPath, lastEventId: null }, { path: logPath, lastEventId: null }, { path: reportPath, lastEventId: null },
  ]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1, 2, 3, 6]);
  expect(state).toMatchObject({
    phase: 'report', status: 'completed', startedAt, endedAt, stopReason: 'sufficient', findings: [card(1)], draft: null,
    report: { version: 1, markdown: '# Persisted report', revised: false, verificationStatus: 'verified' },
  });
});

test('refreshes on a live ID gap and replays the skipped stats as absolute counts', async () => {
  const earlier = eventOf(11, 'run.stats', { activeBranches: 5, sourcesExamined: 70, findings: 9 });
  const latest = eventOf(13, 'run.stats', { activeBranches: 2, sourcesExamined: 80, findings: 9 });
  const finding = eventOf(12, 'finding.upserted', { finding: card(1) });
  const s = script(
    Response.json(snapshot({ eventWatermark: 10, stats: { activeBranches: 1, sourcesExamined: 3, findings: 1 } })),
    Response.json({ data: [began(1)] }),
    stream(heartbeat + frames(finding, latest)),
    Response.json(snapshot({ eventWatermark: 13, findings: [card(1)], stats: latest.payload })),
    stream(heartbeat + frames(earlier, finding, latest, cancel(14))),
  );

  const state = await s.subscribe();
  expect(s.requests).toEqual([
    { path: runPath, lastEventId: null },
    { path: firstEventPath, lastEventId: null },
    { path: `${streamPath}?after=10`, lastEventId: null },
    { path: runPath, lastEventId: null },
    { path: streamPath, lastEventId: '10' },
  ]);
  expect(s.states.map((item) => item.lastEventId)).toEqual([10, 11, 12, 13, 14]);
  expect(state.findings).toEqual([card(1)]);
  expect(state.stats).toEqual(latest.payload);
});

test.each(['HTTP 410', 'a gap during replay'])('replaces state at the fresh watermark after expiry signaled by %s', async (expiry) => {
  const retained = stream(heartbeat + frames(eventOf(9, 'run.phase', { phase: 'investigating' })));
  const fresh = snapshot({ eventWatermark: 9, findings: [card(2, 'retained')], stats: { activeBranches: 2, sourcesExamined: 21, findings: 1 } });
  const initial = Response.json(snapshot({ eventWatermark: 2, findings: [card(1, 'removed')] }));
  // A gap in a live write gets a replay from the last ID. A gap at the cursor of that replay says that the view
  // lost its window: the client starts again from the snapshot at the watermark that it has now.
  const expired = expiry === 'HTTP 410'
    ? [new Response(null, { status: 410 })]
    : [retained, Response.json(fresh), retained.clone()];
  const s = script(initial, Response.json({ data: [began(1)] }), ...expired, Response.json(fresh), Response.json({ data: [began(1)] }), stream(heartbeat + frames(cancel(10))));

  const state = await s.subscribe();
  expect(s.requests.at(-1)).toEqual({ path: `${streamPath}?after=9`, lastEventId: null });
  expect(s.states.map((item) => item.lastEventId)).toEqual([2, 9, 10]);
  expect(state.findings).toEqual(fresh.findings);
  expect(state.stats).toEqual(fresh.stats);
});

test.each(['snapshot', 'stream'])('stops after 404 not_found from the %s', async (operation) => {
  const notFound = Response.json({
    type: 'https://durable-researcher.local/problems/not_found',
    title: 'Not Found',
    status: 404,
    detail: 'Unknown run',
  }, { status: 404 });
  const s = operation === 'snapshot' ? script(notFound) : script(Response.json(snapshot()), notFound);
  const pending = s.subscribe();
  await expect(pending).rejects.toThrow('Unknown run');
  await expect(pending).rejects.toMatchObject({ status: 404, problem: { detail: 'Unknown run' } });
  expect(s.requests.map(({ path }) => path)).toEqual(operation === 'snapshot' ? [runPath] : [runPath, `${streamPath}?after=0`]);
});

test.each([
  { revised: true, verificationStatus: 'verified', status: 'completed' },
  { revised: false, verificationStatus: 'partial', status: 'partial' },
  { revised: false, verificationStatus: 'verified', status: 'completed' },
] as const)('replaces draft Markdown with the persisted artifact when completion is %j', async ({ revised, verificationStatus, status }) => {
  const partial = status === 'partial';
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(start(1, 1), delta(2, 1, 0, '# Draft'),
      eventOf(3, 'report.completed', { artifactId: 'artifact_1', version: 1, revised, verificationStatus }),
      ended(4, status))),
    Response.json(artifact({ status, verificationStatus })),
    // A partial report ends the run with a new read of the snapshot, for the coverage of the run.
    ...(partial ? [Response.json(snapshot({ status, phase: null, eventWatermark: 4 }))] : []),
  );

  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual(partial ? [runPath, `${streamPath}?after=0`, reportPath, runPath] : [runPath, `${streamPath}?after=0`, reportPath]);
  expect(s.states[2].draft?.text).toBe('# Draft');
  // The report on screen is the artifact of `GET /v1/research-runs/:id/report` at each completion.
  expect(s.states[3]).toMatchObject({ phase: 'report', draft: null, report: { markdown: '# Persisted report', version: 1, revised, verificationStatus } });
  expect(state.report).toBe(s.states[3].report);
});

test('reads the snapshot when a partial report ends the run, so that the view has the coverage and the stop reason of the run', async () => {
  const reason = 'The report is partial, because a report writer did not write it.';
  const coverage = { requiredQuestions: 3, covered: 3, partial: 0, missing: 0 };
  const final = snapshot({ status: 'partial', phase: null, stopReason: 'deadline', eventWatermark: 4, coverage });
  // The read fails one time. The client tries again and publishes the end of the run one time, with the coverage.
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(start(1, 1), delta(2, 1, 0, '# Draft'), completed(3), ended(4, 'partial', reason))),
    Response.json(artifact({ status: 'partial' })),
    new Response(null, { status: 503 }),
    Response.json(final),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, `${streamPath}?after=0`, reportPath, runPath, runPath]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1, 2, 3, 4]);
  expect(s.states[3].coverage).toEqual({ requiredQuestions: 0, covered: 0, partial: 0, missing: 0 });
  expect(s.states[3].stopReason).toBeNull();
  expect(state).toMatchObject({ phase: 'report', status: 'partial', reason, coverage, stopReason: 'deadline' });
  // The snapshot of the end gives its coverage and its stop reason. The other members stay the ones of the events that
  // the view applied.
  expect(state.findings).toBe(s.states[3].findings);

  // Each other end of a run reads no snapshot. A completed run reads its report, because no completion announced it here.
  for (const [status, reason, paths] of [
    ['completed', undefined, [runPath, `${streamPath}?after=0`, reportPath]],
    ['failed', 'Writer timed out', [runPath, `${streamPath}?after=0`]],
    ['cancelled', undefined, [runPath, `${streamPath}?after=0`]],
  ] as const) {
    const other = script(Response.json(snapshot()), stream(heartbeat + frames(ended(1, status, reason))), Response.json(artifact()));
    expect((await other.subscribe()).status).toBe(status);
    expect(other.requests.map(({ path }) => path)).toEqual([...paths]);
  }
});

test('restores the live draft at the snapshot watermark and finishes an unrevised report', async () => {
  const s = script(
    Response.json(snapshot({ phase: 'writing', eventWatermark: 4, status: 'finalizing' })),
    Response.json({ data: [began(1), start(3, 1), delta(4, 1, 0, 'Part 😀'), delta(5, 1, 6, ' one')] }),
    stream(heartbeat + frames(delta(5, 1, 6, ' one'),
      completed(6), ended(7, 'completed'))),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, logPath, `${streamPath}?after=4`, reportPath]);
  expect(s.states[0]).toMatchObject({ phase: 'live', status: 'finalizing', startedAt, draft: { version: 1, text: 'Part 😀' } });
  expect(state).toMatchObject({
    phase: 'report', endedAt, report: { version: 1, markdown: '# Persisted report', revised: false, verificationStatus: 'verified' },
  });
});

test('replays completion when the artifact read fails before the event can be applied', async () => {
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(start(1, 1), delta(2, 1, 0, 'Part'), delta(3, 1, 4, 'end')) + heartbeat + frames(completed(4), ended(5, 'completed'))),
    new Response(null, { status: 500 }),
    Response.json(snapshot({ status: 'finalizing', eventWatermark: 5 })),
    stream(heartbeat + frames(completed(4), ended(5, 'completed'))),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.slice(2)).toEqual([
    { path: reportPath, lastEventId: null }, { path: runPath, lastEventId: null },
    { path: streamPath, lastEventId: '3' }, { path: reportPath, lastEventId: null },
  ]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(state.report?.markdown).toBe('# Persisted report');
});

test('loads the persisted report from a terminal snapshot without opening a stream', async () => {
  const s = script(
    Response.json(snapshot({ status: 'partial', phase: null, eventWatermark: 10 })),
    Response.json({ data: [began(1), start(2, 1), delta(3, 1, 0, 'Draft'), completed(4, 1, true, 'partial'), ended(10, 'partial')] }),
    Response.json(artifact({ status: 'partial', verificationStatus: 'partial' })),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, logPath, reportPath]);
  expect(state).toMatchObject({
    phase: 'report', status: 'partial', lastEventId: 10, startedAt, endedAt, draft: null,
    report: { version: 1, markdown: '# Persisted report', revised: true, verificationStatus: 'partial' },
  });
});

test.each([
  {
    name: 'failed',
    status: 'failed',
    reason: 'Writer timed out',
    log: (): ResearchEvent[] => [began(1), start(2, 1), delta(3, 1, 0, 'Draft'), ended(9, 'failed', 'Writer timed out')],
    draft: null,
  },
  {
    name: 'cancelled while it wrote its report',
    status: 'cancelled',
    reason: null,
    log: (): ResearchEvent[] => [began(1), start(2, 1), delta(3, 1, 0, 'Draft'), ended(9, 'cancelled')],
    draft: { version: 1, text: 'Draft' },
  },
  {
    name: 'cancelled in its research',
    status: 'cancelled',
    reason: null,
    log: (): ResearchEvent[] => [began(1), eventOf(2, 'run.stats', { activeBranches: 2, sourcesExamined: 4, findings: 0 }), ended(9, 'cancelled')],
    draft: null,
  },
] as const)('restores a run that $name from its snapshot and its log', async ({ status, reason, log, draft }) => {
  const s = script(
    Response.json(snapshot({ status, phase: null, eventWatermark: 9 })),
    Response.json({ data: log() }),
  );
  const state = await s.subscribe();
  expect(s.requests).toEqual([{ path: runPath, lastEventId: null }, { path: logPath, lastEventId: null }]);
  expect(s.states).toHaveLength(1);
  expect(state).toMatchObject({ phase: status, status, reason, startedAt, endedAt, report: null, draft, lastEventId: 9, runPhase: null });
});

test('keeps the report of the last completion when the log has two', async () => {
  // A repair of the verification starts a second draft. Each completion reads the artifact, which is the latest.
  const s = script(
    Response.json(snapshot({ status: 'completed', phase: null, eventWatermark: 12 })),
    Response.json({ data: [began(1), start(2, 1), delta(3, 1, 0, 'Draft'), completed(4), start(5, 2), delta(6, 2, 0, 'New'), completed(7, 2, true), ended(12, 'completed')] }),
    Response.json(artifact()),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, logPath, reportPath, reportPath]);
  expect(s.states).toHaveLength(1);
  expect(state).toMatchObject({ phase: 'report', lastEventId: 12, draft: null, report: { version: 2, markdown: '# Persisted report', revised: true } });
});

test('reads the log in pages of 100 and stops at the watermark of the snapshot', async () => {
  const log: ResearchEvent[] = [began(1)];
  for (let id = 2; id <= 199; id += 1) log.push(eventOf(id, 'run.stats', { activeBranches: 1, sourcesExamined: id, findings: 0 }));
  log.push(start(200));
  const letter = (n: number): string => String.fromCharCode(97 + (n % 26));
  for (let id = 201; id <= 250; id += 1) log.push(delta(id, 1, id - 201, letter(id - 201)));
  // The page of the tail holds an event above the watermark. The stream delivers that event.
  const late = delta(251, 1, 50, '!');
  const text = Array.from({ length: 50 }, (_, n) => letter(n)).join('');
  const s = script(
    Response.json(snapshot({ status: 'finalizing', phase: 'writing', eventWatermark: 250 })),
    Response.json({ data: log.slice(0, 100) }),
    Response.json({ data: log.slice(100, 200) }),
    Response.json({ data: [...log.slice(200), late] }),
    stream(heartbeat + frames(late, cancel(252))),
  );

  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([
    runPath, logPath, `${runPath}/events?after=100&limit=100`, `${runPath}/events?after=200&limit=100`, `${streamPath}?after=250`,
  ]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([250, 251, 252]);
  expect(s.states[0].draft).toMatchObject({ version: 1, text, hasGap: false });
  expect(state.draft).toMatchObject({ text: `${text}!`, hasGap: false });
});

test('leaves the start time empty when the first event of a run is not run.started', async () => {
  const s = script(
    Response.json(snapshot({ eventWatermark: 5 })),
    Response.json({ data: [eventOf(1, 'run.stats', { activeBranches: 1, sourcesExamined: 0, findings: 0 })] }),
    stream(heartbeat + frames(cancel(6))),
  );
  const state = await s.subscribe();
  expect(state).toMatchObject({ phase: 'cancelled', startedAt: null, endedAt });
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, firstEventPath, `${streamPath}?after=5`]);
});

test('ignores an event of a type that the client does not know and goes on', async () => {
  const unknown = { ...eventOf(1, 'run.phase', { phase: 'writing' }), type: 'run.future' } as unknown as ResearchEvent;
  const s = script(Response.json(snapshot()), stream(heartbeat + frames(unknown, began(2), cancel(3))));
  const state = await s.subscribe();
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1, 2, 3]);
  expect(s.states[1]).toEqual({ ...s.states[0], lastEventId: 1 });
  expect(state).toMatchObject({ phase: 'cancelled', startedAt, endedAt, runPhase: null });
});

test('loads the persisted report when a run ends with a report that no completion announced', async () => {
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(start(1, 1), delta(2, 1, 0, 'Draft'), ended(3, 'completed'))),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, `${streamPath}?after=0`, reportPath]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1, 2, 3]);
  expect(state).toMatchObject({
    phase: 'report', draft: null, report: { version: null, markdown: '# Persisted report', revised: false, verificationStatus: 'verified' },
  });
});

test('shows the persisted report of a completion that no draft announced', async () => {
  // The provider of fixtures writes a report without chunks of a draft.
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(completed(1, 1, true), ended(2, 'completed'))),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, `${streamPath}?after=0`, reportPath]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1, 2]);
  expect(s.states[1]).toMatchObject({ phase: 'report', draft: null, report: { version: 1, revised: true } });
  expect(state.report).toBe(s.states[1].report);
});

const invalid = eventOf(1, 'run.phase', { phase: 'checking' });
test.each([
  ['no ID line', `data: ${JSON.stringify(invalid)}\n\n`],
  ['the ID zero', `id: 0\ndata: ${JSON.stringify({ ...invalid, id: 0 })}\n\n`],
  ['an ID that is not a decimal integer', `id: 1.0\ndata: ${JSON.stringify(invalid)}\n\n`],
  ['an ID above the range of safe integers', `id: 9007199254740993\ndata: ${JSON.stringify({ ...invalid, id: 9007199254740992 })}\n\n`],
  ['an ID that is not the ID of the event', `id: 5\ndata: ${JSON.stringify(invalid)}\n\n`],
  ['the ID of another run', `id: 1\ndata: ${JSON.stringify({ ...invalid, runId: 'run_other' })}\n\n`],
])('stops when a frame of the stream has %s', async (name, frame) => {
  const s = script(Response.json(snapshot()), stream(heartbeat + frames(began(1)) + frame + frames(cancel(2))));
  await expect(s.subscribe()).rejects.toThrow('The research stream returned an invalid event ID or run ID');
  // The frame before the invalid frame was applied. The stream after it was not read.
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([0, 1]);
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, `${streamPath}?after=0`]);
});

test('stops when the API answers the request for the stream with another type of body', async () => {
  const s = script(Response.json(snapshot()), Response.json({ data: [] }));
  await expect(s.subscribe()).rejects.toThrow('The research API did not return an event stream');
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, `${streamPath}?after=0`]);
});

test('stops when the API has no persisted report at a completion', async () => {
  const s = script(
    Response.json(snapshot()),
    stream(heartbeat + frames(completed(1), ended(2, 'completed'))),
    Response.json(artifact({ report: null, verificationStatus: null })),
  );
  await expect(s.subscribe()).rejects.toThrow('The research API has no persisted report for the completion event');
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, `${streamPath}?after=0`, reportPath]);
});

test('restores a run that ended and opens no stream after its cursor expired', async () => {
  const s = script(
    Response.json(snapshot({ eventWatermark: 2 })),
    Response.json({ data: [began(1)] }),
    new Response(null, { status: 410 }),
    Response.json(snapshot({ status: 'cancelled', phase: null, eventWatermark: 5 })),
    Response.json({ data: [began(1), start(3, 1), delta(4, 1, 0, 'Draft'), ended(5, 'cancelled')] }),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, firstEventPath, `${streamPath}?after=2`, runPath, logPath]);
  expect(s.states.map(({ lastEventId }) => lastEventId)).toEqual([2, 5]);
  expect(state).toMatchObject({ phase: 'cancelled', draft: { version: 1, text: 'Draft' } });
});

test('reads the log again after a failure of the API during a restore', async () => {
  const s = script(
    Response.json(snapshot({ status: 'completed', phase: null, eventWatermark: 4 })),
    new Response(null, { status: 503 }),
    Response.json({ data: [began(1), start(2, 1), completed(3), ended(4, 'completed')] }),
    Response.json(artifact()),
  );
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, logPath, logPath, reportPath]);
  expect(s.states).toHaveLength(1);
  expect(state).toMatchObject({ phase: 'report', lastEventId: 4, report: { version: 1 } });
});

test('waits before it reads again after a failure of the API', async () => {
  const firstRead = { path: firstEventPath, lastEventId: null };
  const s = scriptWithDelay(40,
    Response.json(snapshot({ eventWatermark: 1 })),
    new Response(null, { status: 503 }),
    Response.json({ data: [began(1)] }),
    new Response(null, { status: 500 }),
    Response.json(snapshot({ eventWatermark: 1 })),
    stream(heartbeat + frames(cancel(2))),
  );
  const beganAt = Date.now();
  const state = await s.subscribe();
  // The read of the first event and the connection to the stream each waited once. A new snapshot for a run that
  // goes on needs no new read of the log: the view connects again from the ID that it applied.
  expect(s.requests).toEqual([
    { path: runPath, lastEventId: null }, firstRead, firstRead, { path: `${streamPath}?after=1`, lastEventId: null },
    { path: runPath, lastEventId: null }, { path: streamPath, lastEventId: '1' },
  ]);
  expect(state.phase).toBe('cancelled');
  expect(Date.now() - beganAt).toBeGreaterThanOrEqual(70);
});

test('reports the API as unavailable after three failed reads in a row and as available at its next answer', async () => {
  const refused = (): Response => { throw new TypeError('fetch failed'); };
  const s = scriptWithDelay(1,
    new Response(null, { status: 503 }), refused, new Response(null, { status: 502 }),
    Response.json(snapshot({ eventWatermark: 2 })),
    refused, refused, refused,
    Response.json({ data: [began(1)] }),
    stream(heartbeat + frames(cancel(3))),
  );
  const before = Date.now();
  const state = await s.subscribe();
  // The first row fails in the snapshot. The next row fails in the restore. Each row ends at the next answer.
  expect(s.connections.map(({ available }) => available)).toEqual([false, true, false, true]);
  expect(s.connections[0].failedAt).toBeGreaterThanOrEqual(before);
  expect(s.connections[0].failedAt).toBeLessThanOrEqual(Date.now());
  expect(s.connections[1].failedAt).toBeNull();
  expect(s.requests.map(({ path }) => path)).toEqual([
    runPath, runPath, runPath, runPath, firstEventPath, firstEventPath, firstEventPath, firstEventPath, `${streamPath}?after=2`,
  ]);
  expect(state.phase).toBe('cancelled');
});

test('does not report the API as unavailable when a read answers between two failures', async () => {
  const refused = (): Response => { throw new TypeError('fetch failed'); };
  const s = script(refused, Response.json(snapshot({ eventWatermark: 2 })), refused, Response.json({ data: [began(1)] }), stream(heartbeat + frames(cancel(3))));
  const state = await s.subscribe();
  expect(s.connections).toEqual([]);
  expect(state.phase).toBe('cancelled');
});

test('ends a row of failed reads at an answer, so a later outage counts from its own first failure', async () => {
  const refused = (): Response => { throw new TypeError('fetch failed'); };
  const s = scriptWithDelay(40,
    refused,
    Response.json(snapshot({ eventWatermark: 2 })),
    refused, refused, Response.json({ data: [began(1)] }),
    refused, refused, refused,
    Response.json(snapshot({ eventWatermark: 2 })),
    stream(heartbeat + frames(cancel(3))),
  );
  const beganAt = Date.now();
  const state = await s.subscribe();
  // The first two rows end at an answer before the third failure. The third row begins at the stream and goes on
  // in the snapshot. Three waits come before it, so its time is after the three waits and not the time of the first
  // failure of the first row.
  expect(s.connections.map(({ available }) => available)).toEqual([false, true]);
  expect(s.connections[0].failedAt!).toBeGreaterThanOrEqual(beganAt + 119);
  expect(s.requests).toEqual([
    { path: runPath, lastEventId: null }, { path: runPath, lastEventId: null },
    { path: firstEventPath, lastEventId: null }, { path: firstEventPath, lastEventId: null }, { path: firstEventPath, lastEventId: null },
    { path: `${streamPath}?after=2`, lastEventId: null },
    { path: runPath, lastEventId: null }, { path: runPath, lastEventId: null }, { path: runPath, lastEventId: null },
    { path: streamPath, lastEventId: '2' },
  ]);
  expect(state.phase).toBe('cancelled');
});

test.each([
  ['EOF', [], '3'],
  ['fetch error', [false, true], '2'],
  ['read error', [false, true], '3'],
] as const)('starts a row of failed reads at the %s of a stream only when a read fails', async (failure, available, lastEventId) => {
  const first = heartbeat + frames(start(3, 1));
  const refused = (): Response => { throw new TypeError('fetch failed'); };
  const steps: Step[] = [Response.json(snapshot({ eventWatermark: 2 })), Response.json({ data: [began(1)] })];
  if (failure === 'fetch error') steps.push(refused);
  else if (failure === 'read error') {
    steps.push(stream(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(first)); },
      pull(controller) { controller.error(new TypeError('Network interrupted')); },
    })));
  } else steps.push(stream(first));
  // Two failed reads in a row follow. They make the API unavailable only when the stream began the row.
  steps.push(refused, refused, Response.json(snapshot({ eventWatermark: 2 })), stream(heartbeat + frames(start(3, 1), cancel(4))));
  const s = scriptWithDelay(1, ...steps);
  const state = await s.subscribe();
  expect(s.connections.map((connection) => connection.available)).toEqual([...available]);
  // The view connects again from the last ID that it applied.
  expect(s.requests.at(-1)).toEqual({ path: streamPath, lastEventId });
  expect(state).toMatchObject({ phase: 'cancelled', draft: { text: '' } });
});

test('does not wait before it replays a gap in a live write', async () => {
  const earlier = eventOf(11, 'run.stats', { activeBranches: 5, sourcesExamined: 70, findings: 9 });
  const latest = eventOf(12, 'run.stats', { activeBranches: 2, sourcesExamined: 80, findings: 9 });
  const s = scriptWithDelay(4000,
    Response.json(snapshot({ eventWatermark: 10 })),
    Response.json({ data: [began(1)] }),
    stream(heartbeat + frames(latest)),
    Response.json(snapshot({ eventWatermark: 12, stats: latest.payload })),
    stream(heartbeat + frames(earlier, latest, cancel(13))),
  );
  const beganAt = Date.now();
  const state = await s.subscribe();
  expect(state.phase).toBe('cancelled');
  // One wait of the delay is longer than the limit of the test. The replay does not wait.
  expect(Date.now() - beganAt).toBeLessThan(3000);
});

test('reads a frame that has no space after the colon of its lines', async () => {
  const frame = `id:1\ndata:${JSON.stringify(cancel(1))}\n\n`;
  const s = script(Response.json(snapshot()), stream(heartbeat + frame));
  const state = await s.subscribe();
  expect(state).toMatchObject({ phase: 'cancelled', lastEventId: 1, endedAt });
});

test('reads the snapshot again after a failure of the API', async () => {
  const s = script(new Response(null, { status: 503 }), Response.json(snapshot()), stream(heartbeat + frames(cancel(1))));
  const state = await s.subscribe();
  expect(s.requests.map(({ path }) => path)).toEqual([runPath, runPath, `${streamPath}?after=0`]);
  expect(state.phase).toBe('cancelled');
});

test('stops at once when the caller aborts, and closes the stream', async () => {
  let cancelled = false;
  let opened: () => void = () => undefined;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  const open = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(heartbeat)); },
    cancel() { cancelled = true; },
  });
  const controller = new AbortController();
  // A request other than the stream gets the answer of a script at its end, so an unexpected read ends the test.
  const s = script(Response.json(snapshot()), (path) => {
    if (!path.startsWith(streamPath)) return new Response(null, { status: 400 });
    opened();
    return stream(open);
  });
  const pending = s.subscribe(controller.signal);
  await opening;
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  const reason = new DOMException('The view closed', 'AbortError');
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(cancelled).toBe(true);
  expect(s.requests).toHaveLength(2);
});
