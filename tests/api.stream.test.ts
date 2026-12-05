import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import net from 'node:net';
import type { Pool } from 'pg';
import { createApiHandler } from '../src/api/index';
import { ResearchEventSchema, RUNS_PATH, type ApiResearchEvent, type ApiResearchRun } from '../src/api/responses';
import { eventStream, STREAM_TIMING, type StreamSource, type StreamTiming } from '../src/api/stream';
import { migrate, PostgresRunStore } from '../src/persistence/index';
import { reassembleDraft, type ReportChunk } from '../src/research/reports/index';
import type { ResearchPlan } from '../src/research/runs/index';
import {
  InMemoryRunStore,
  ServiceError,
  createResearchService,
  type DeploymentConfiguration,
  type RecordEvidenceInput,
  type ResearchOperations,
  type ResearchService,
  type RunEvent,
  type RunEventPayload,
  type RunSnapshot,
  type RunStore,
} from '../src/service/index';
import { parseContract } from '../src/service/validation/errors';
import { createPrivateDatabase, STALL_MS, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { repairAfterALimit } from '../spikes/absurd-coordinator/testing/repair';
import { reportArtifactFixture } from './fixtures/contracts';

const ORIGIN = 'http://api.test';
/** The owner of each caller of the open API at this revision (spec.md §8.3). */
const CALLER = 'default';
const OTHER = 'owner_mallory';
const AT = '2026-11-29T09:00:00.000Z';
const TOPIC = 'What changed in inference pricing in 2026?';
const PLAN: ResearchPlan = {
  question: TOPIC,
  requiredQuestions: [{ id: 'q_toll', text: 'What is the toll?', importance: 3 }],
  branches: [],
};
const CONTENT = 'The Golden Gate Bridge district reports that the toll for a two-axle vehicle is $9.75.';
const SOURCE_LINK = 'https://goldengate.org/toll';
const PROBLEM_TYPE = 'https://durable-researcher.local/problems';
const PROBLEM_MEDIA_TYPE = 'application/problem+json';
const API_KEY = 'secret-key-1';
/** The comment that keeps a stream open when no event comes. It is the first write of each stream. */
const HEARTBEAT = ': heartbeat\n\n';
/** Short times of the stream, so that each test is quick. The times of a deployment are in `STREAM_TIMING`. */
const FAST: StreamTiming = { pollMs: 5, batchMs: 40, heartbeatMs: 150 };
/** The times `FAST` with a heartbeat that no test of this file waits for. A test that deletes a run then proves that no write came after the delete. */
const NO_HEARTBEAT: StreamTiming = { ...FAST, heartbeatMs: 60_000 };
/** `Bun.serve` ends a request after 10 seconds without output. Each read of a socket stays far below that time. */
const READ_LIMIT_MS = 3_000;
const CONFIGURATION: DeploymentConfiguration = {
  writerModes: ['default', 'sota'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: { provider: 'fixture', model: 'frontier-1' },
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: { duplicate: 0.8 } },
};

interface Rig {
  readonly store: RunStore;
  /** The service that the API calls. A test uses it as the worker. */
  readonly service: ResearchService & ResearchOperations;
  /** The name of each call of the service that the API made, in its order. */
  readonly calls: string[];
  /** The API with the research service and the times `FAST` of the stream, or the times that the rig got. */
  readonly api: (request: Request) => Promise<Response>;
  call(method: string, path: string, init?: RequestInit): Promise<Response>;
}

/** The counters of this file. Each key of idempotency and each id of a run is unique in the file, because the tests on PostgreSQL share one store. */
let keys = 0;
let runs = 0;

function rig(options: { apiKey?: string | null; store?: RunStore; stream?: StreamTiming } = {}): Rig {
  const store = options.store ?? InMemoryRunStore.open({ now: () => AT });
  const service = createResearchService({
    store,
    configuration: CONFIGURATION,
    identity: { newRunId: () => `run_${String(++runs).padStart(3, '0')}`, now: () => AT },
  });
  // The API calls the service through a report of each call. The service itself sees no change.
  const calls: string[] = [];
  const reported = new Proxy(service, {
    get: (target, name) => {
      const member = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        calls.push(String(name));
        return member.apply(target, args);
      };
    },
  }) as ResearchService & ResearchOperations;
  const api = createApiHandler({ apiKey: options.apiKey ?? null, environment: 'test', stream: options.stream ?? FAST, service: reported });
  return {
    store,
    service,
    calls,
    api,
    call: (method, path, init = {}) => api(new Request(`${ORIGIN}${path}`, { method, ...init })),
  };
}

/** The service with some methods replaced. The other methods are those of the service. */
function patched(service: ResearchService, replacements: Record<string, unknown>): ResearchService {
  return new Proxy(service, {
    get: (target, name) => {
      const replacement = replacements[String(name)];
      return replacement === undefined ? Reflect.get(target, name) : replacement;
    },
  });
}

const runPath = (runId: string): string => `${RUNS_PATH}/${runId}`;
const streamPath = (runId: string): string => `${runPath(runId)}/stream`;
const pageReads = (r: Rig): number => r.calls.filter((name) => name === 'listEvents').length;
const ids = (events: readonly { id: number }[]): number[] => events.map(({ id }) => id);

const stats = (activeBranches: number, sourcesExamined: number, findings: number): RunEventPayload => ({
  type: 'run.stats',
  activeBranches,
  sourcesExamined,
  findings,
});
const phase = (value: 'discovering' | 'investigating' | 'checking' | 'writing'): RunEventPayload => ({
  type: 'run.phase',
  phase: value,
});
const delta = (version: number, offset: number, text: string): RunEventPayload => ({ type: 'report.delta', version, offset, text });
const removed = (): RunEventPayload => ({ type: 'finding.removed', findingId: 'finding_old', version: 1 });
/** A log of `count` events. One event in ten is `run.stats`. */
const logOf = (count: number): RunEventPayload[] =>
  Array.from({ length: count }, (_, index): RunEventPayload => (index % 10 === 9 ? stats(index, index, index) : removed()));

/** A new run that waits in the queue, so it has no event. */
async function newRun(r: Rig, ownerId = CALLER): Promise<string> {
  const run = await r.service.createRun(ownerId, {
    topic: TOPIC,
    depth: 'quick',
    harness: { type: 'massively_parallel' },
    idempotencyKey: `idempotency-key-${String(++keys).padStart(4, '0')}`,
  });
  return run.id;
}

/** A new run in research. `run.started` is its event 1. */
async function started(r: Rig): Promise<string> {
  const runId = await newRun(r);
  await r.service.advanceRun(runId, { to: 'researching' });
  return runId;
}

/** Brings a run to its end with a verified report, as the worker does. A queued run starts its research first. */
async function completed(r: Rig, runId: string): Promise<void> {
  if ((await r.service.getRun(CALLER, runId)).status === 'queued') await r.service.advanceRun(runId, { to: 'researching' });
  await r.service.stopResearch(runId, { reason: 'sufficient' });
  await r.service.freezeDossier(runId, { stopReason: 'sufficient' });
  await r.service.advanceRun(runId, { to: 'verifying' });
  await r.store.reports.saveReport({ ...reportArtifactFixture, id: 'report_1', runId, version: 1, createdAt: AT });
  await r.service.advanceRun(runId, { to: 'completed' });
}

/** What one branch task sends: one source and one claim that quotes it. */
function batch(runId: string, branch: string, text: string): RecordEvidenceInput {
  const sourceId = `src_${branch}`;
  return {
    taskKey: `${branch}:1`,
    branchId: branch,
    sources: [
      {
        snapshot: {
          id: sourceId,
          runId,
          url: SOURCE_LINK,
          canonicalUrl: SOURCE_LINK,
          title: 'District toll page',
          retrievedAt: AT,
          publishedAt: '2026-11-01T08:00:00Z',
          provider: 'parallel',
          captureType: 'full_content',
          contentHash: createHash('sha256').update(CONTENT, 'utf8').digest('hex'),
          contentRef: `content/${runId}/${sourceId}`,
        },
        content: CONTENT,
      },
    ],
    passages: [{ key: 'p0', sourceId, text: 'the toll for a two-axle vehicle is $9.75' }],
    candidates: [{ key: 'c0', text, kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p0', relation: 'supports' }] }],
  };
}

/** An event of the service with its type for each kind of event, as `publicEvent` of the API takes it. */
type TypedRunEvent = {
  [K in RunEventPayload['type']]: Extract<RunEventPayload, { type: K }> & Pick<RunEvent, 'seq' | 'runId' | 'createdAt'>;
}[RunEventPayload['type']];

/**
 * The event as the document publishes it. This function and `publicEvent` of the API have the same rule, so a frame
 * of the stream that differs from the event of the store fails here.
 */
function publicForm(event: RunEvent): ApiResearchEvent {
  const { seq, runId, createdAt, type, ...members } = event as TypedRunEvent;
  return { id: seq, runId, createdAt, type, payload: members } as ApiResearchEvent;
}

/** Each event of the run with an `id` above `after`, read in pages of 100. */
async function stored(r: Rig, runId: string, after = 0): Promise<ApiResearchEvent[]> {
  const events: RunEvent[] = [];
  for (;;) {
    const page = await r.service.listEvents(CALLER, runId, { afterSeq: after + events.length, limit: 100 });
    events.push(...page);
    if (page.length < 100) return events.map(publicForm);
  }
}

interface Frame {
  id: number;
  event: ApiResearchEvent;
}

/**
 * The frames and the heartbeats of the text of a stream. Each frame must agree with `ResearchEvent` of the document,
 * and it has the line `id:` and the line `data:` only.
 */
function parse(text: string): { frames: Frame[]; heartbeats: number } {
  const frames: Frame[] = [];
  let heartbeats = 0;
  for (const part of text.split('\n\n').slice(0, -1)) {
    if (part === ': heartbeat') {
      heartbeats += 1;
      continue;
    }
    const [idLine, dataLine, ...more] = part.split('\n');
    const event = parseContract(ResearchEventSchema, JSON.parse(dataLine.slice('data: '.length)));
    expect([idLine, more], JSON.stringify(part)).toEqual([`id: ${event.id}`, []]);
    frames.push({ id: event.id, event });
  }
  return { frames, heartbeats };
}

const eventsOf = (events: readonly ApiResearchEvent[], type: string): ApiResearchEvent[] => events.filter((event) => event.type === type);
/** The events of type `report.delta`. */
const deltaEvents = (events: readonly ApiResearchEvent[]): Extract<ApiResearchEvent, { type: 'report.delta' }>[] =>
  events.flatMap((event) => (event.type === 'report.delta' ? [event] : []));
const deltasOf = (events: readonly ApiResearchEvent[]): unknown[] => deltaEvents(events).map((event) => event.payload);

/** The body of a stream that a test reads in process. In process, each `take` is one write of the stream. */
class StreamReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  /** The text of each write that the test took, in order. */
  readonly taken: string[] = [];

  constructor(response: Response) {
    expect(response.status).toBe(200);
    this.reader = response.body!.getReader();
  }

  /** The next write. The result is `null` when the stream ended. */
  async take(): Promise<string | null> {
    const { value, done } = await this.reader.read();
    if (done) return null;
    const text = this.decoder.decode(value, { stream: true });
    this.taken.push(text);
    return text;
  }

  /** The events of the next write that has a frame. Heartbeats can come first. */
  async events(): Promise<ApiResearchEvent[]> {
    for (;;) {
      const write = await this.take();
      if (write === null) throw new Error('The stream ended before an event came.');
      const { frames } = parse(write);
      if (frames.length > 0) return frames.map(({ event }) => event);
    }
  }

  /** Takes the writes until the stream ends, and gives all their text. */
  async end(): Promise<string> {
    while ((await this.take()) !== null) {
      // Each write stays in `taken`.
    }
    return this.taken.join('');
  }

  cancel(): Promise<void> {
    return this.reader.cancel('The test ends the stream');
  }
}

/** An API on a socket of the loopback address. Port 0 puts the socket on a free port. */
function serve(api: (request: Request) => Promise<Response>): { port: number; origin: string; stop(): void } {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: api });
  const { port } = server;
  if (port === undefined) throw new Error('The server has no port.');
  return { port, origin: `http://127.0.0.1:${port}`, stop: () => void server.stop(true) };
}

/** Reads the body to its end, and gives all the text. */
async function readToEnd(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text;
    text += decoder.decode(value, { stream: true });
  }
}

/** Reads the body until `enough` accepts its text, and gives the text of these reads. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, enough: (text: string) => boolean): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + READ_LIMIT_MS;
  while (!enough(text)) {
    if (Date.now() > deadline) throw new Error(`The stream gave no more text. It gave: ${JSON.stringify(text)}`);
    const { value, done } = await reader.read();
    if (done) throw new Error(`The stream ended. It gave: ${JSON.stringify(text)}`);
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

/** The levels of the console that a stream can write at its end. */
type Level = 'info' | 'warn' | 'error';

/**
 * The three levels of the console, silenced for one test. `lines` gives the calls of one level. `restore` gives the
 * console its methods again. A test that ended at its time limit left its spies on the console: Bun gives the same
 * spies again, so each one starts with no call.
 */
function captureLog(): { lines(level: Level): unknown[][]; restore(): void } {
  const spies = { info: spyOn(console, 'info'), warn: spyOn(console, 'warn'), error: spyOn(console, 'error') };
  for (const spy of Object.values(spies)) {
    spy.mockClear();
    spy.mockImplementation(() => undefined);
  }
  return {
    lines: (level) => spies[level].mock.calls,
    restore: () => {
      for (const spy of Object.values(spies)) spy.mockRestore();
    },
  };
}

/**
 * The calls of one level as lines of text. Each call has one argument, and the argument is one line: a call with an
 * error object fails here, and a call with a text of more than one line fails here too.
 */
function linesOf(calls: readonly (readonly unknown[])[]): string[] {
  return calls.map((call) => {
    expect(call).toHaveLength(1);
    expect(typeof call[0]).toBe('string');
    const line = call[0] as string;
    expect(line).not.toContain('\n');
    return line;
  });
}

/** The line at the level `info` for the end of a stream after a delete of the run `runId`. */
const deletedRunLine = (runId: string): string => `Event stream ended: the run "${runId}" does not exist.`;

/** A client on a raw socket. It takes no data until `resume` reads the response to its end. */
function pausedClient(port: number, path: string): { resume(): Promise<string> } {
  const socket = net.connect({ host: '127.0.0.1', port });
  const chunks: string[] = [];
  let ended: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    ended = resolve;
  });
  socket.setEncoding('utf8');
  // The encoding is `utf8`, so each chunk is text.
  socket.on('data', (chunk: string) => {
    chunks.push(chunk);
  });
  socket.on('end', () => ended?.());
  socket.on('error', () => ended?.());
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  socket.pause();
  return {
    resume: async () => {
      socket.resume();
      await done;
      return chunks.join('');
    },
  };
}

/** The status, the headers and the body of a response of HTTP/1.1 with a body in chunks, as a raw socket gives them. */
function httpResponse(wire: string): { status: number; headers: Record<string, string>; body: string } {
  const split = wire.indexOf('\r\n\r\n');
  const lines = wire.slice(0, split).split('\r\n');
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  const chunks = wire.slice(split + 4);
  let body = '';
  let offset = 0;
  for (;;) {
    const lineEnd = chunks.indexOf('\r\n', offset);
    const size = Number.parseInt(chunks.slice(offset, lineEnd), 16);
    if (size === 0) break;
    body += chunks.slice(lineEnd + 2, lineEnd + 2 + size);
    offset = lineEnd + 2 + size + 2;
  }
  return { status: Number(lines[0].split(' ')[1]), headers, body };
}

interface State {
  stats: unknown;
  phase: unknown;
  /** `[id, version]` of each finding card, by `id`. */
  cards: [string, number][];
}

/** The state of a client that applies the events of a run in order. */
function stateAfter(events: readonly ApiResearchEvent[], from?: Partial<State>): State {
  const state: State = {
    stats: from?.stats ?? { activeBranches: 0, sourcesExamined: 0, findings: 0 },
    phase: from?.phase ?? null,
    cards: [...(from?.cards ?? [])],
  };
  for (const { type, payload } of events) {
    if (type === 'run.stats') state.stats = payload;
    else if (type === 'run.phase') state.phase = payload.phase;
    else if (type === 'finding.upserted') {
      const known = state.cards.find(([id]) => id === payload.finding.id);
      // A card of a version that is not newer changes nothing.
      if (known === undefined) state.cards.push([payload.finding.id, payload.finding.version]);
      else known[1] = Math.max(known[1], payload.finding.version);
    } else if (type === 'finding.removed') state.cards = state.cards.filter(([id]) => id !== payload.findingId);
  }
  state.cards.sort(([left], [right]) => left.localeCompare(right));
  return state;
}

/** The state that a snapshot of the run publishes. */
const stateOf = (run: ApiResearchRun): State => ({
  stats: run.stats,
  phase: run.phase,
  cards: run.findings.map(({ id, version }): [string, number] => [id, version]).sort(([left], [right]) => left.localeCompare(right)),
});

describe('the stream of a run', () => {
  test('answers 404 not_found at once for an unknown run and for the run of another owner, and it reads no event and logs no line', async () => {
    const r = rig();
    await started(r);
    const foreign = await newRun(r, OTHER);
    const log = captureLog();
    try {
      const answers: [string, Response][] = [];
      // A stream that waited for an event would give no answer in this time.
      for (const runId of ['run_unknown', foreign]) {
        const answer = await Promise.race([r.call('GET', streamPath(runId)), Bun.sleep(2_000)]);
        if (!(answer instanceof Response)) throw new Error(`The stream of ${runId} gave no answer in 2 seconds.`);
        answers.push([runId, answer]);
      }

      for (const [runId, response] of answers) {
        expect([runId, response.status, response.headers.get('Content-Type')]).toEqual([runId, 404, PROBLEM_MEDIA_TYPE]);
        expect([response.status, (await response.json()).type], runId).toEqual([404, `${PROBLEM_TYPE}/not_found`]);
      }
      // The API read each run before it opened a stream, and it read no event.
      expect(r.calls).toEqual(['getRun', 'getRun']);
      // No stream opened, so no stream ended: the log of the API has no line for the two answers.
      expect([log.lines('info'), log.lines('warn'), log.lines('error')]).toEqual([[], [], []]);
    } finally {
      log.restore();
    }
  });

  test('answers 200 with the media type of a stream, no cache and no proxy buffer, and a heartbeat is its first write', async () => {
    const r = rig();
    const runId = await newRun(r);
    const response = await r.call('GET', streamPath(runId));

    expect(Object.fromEntries(response.headers)).toEqual({
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    });
    const stream = new StreamReader(response);
    expect(await stream.take()).toBe(HEARTBEAT);
    await stream.cancel();
  });

  test('keeps a new event about 50 to 150 milliseconds with the times of a deployment, and sends the heartbeat two times in each idle timeout of the server', () => {
    expect(STREAM_TIMING.batchMs).toBeGreaterThanOrEqual(50);
    expect(STREAM_TIMING.pollMs + STREAM_TIMING.batchMs).toBeLessThanOrEqual(150);
    // `Bun.serve` ends a request after 10 seconds without output when the server sets no idle timeout.
    expect(STREAM_TIMING.heartbeatMs * 2).toBeLessThanOrEqual(10_000);
  });

  test('takes a time that the handler omits from STREAM_TIMING', async () => {
    const r = rig();
    const runId = await started(r);
    // `batchMs` is omitted.
    const api = createApiHandler({ apiKey: null, environment: 'test', service: r.service, stream: { pollMs: FAST.pollMs, heartbeatMs: FAST.heartbeatMs } });
    const stream = new StreamReader(await api(new Request(`${ORIGIN}${streamPath(runId)}`)));
    expect([await stream.take(), ids(await stream.events())]).toEqual([HEARTBEAT, [1]]);

    // So a batch waits for the window of a deployment, and no heartbeat comes in that window.
    const began = Date.now();
    await r.service.publishEvents(runId, [phase('writing')]);
    const batch = await stream.events();
    expect([ids(batch), Date.now() - began >= STREAM_TIMING.batchMs - 5]).toEqual([[2], true]);
    await stream.cancel();
  });
});

describe('the body of a stream', () => {
  /** The events of a run in the memory, with a count of the reads. */
  function counted(runId: string): { source: StreamSource; reads: () => number } {
    const log: RunEvent[] = [{ type: 'run.started', startedAt: AT, runId, seq: 1, createdAt: AT }];
    let reads = 0;
    return {
      source: {
        events: async (after, limit) => {
          reads += 1;
          return log.filter((event) => event.seq > after).slice(0, limit);
        },
      },
      reads: () => reads,
    };
  }

  test('stops its reads of the events when the client cancels the body, and when the signal of the request ends', async () => {
    const r = rig();
    const runId = await newRun(r);
    const opening: RunSnapshot = await r.service.getRun(CALLER, runId);
    const ends: [label: string, end: (reader: ReadableStreamDefaultReader<Uint8Array>, closed: AbortController) => Promise<void>][] = [
      ['the client cancels the body', async (reader) => void (await reader.cancel('The test ends the stream'))],
      ['the signal of the request ends', async (_reader, closed) => void closed.abort()],
    ];

    for (const [label, end] of ends) {
      const { source, reads } = counted(runId);
      const closed = new AbortController();
      const body = eventStream(source, opening, 0, FAST, closed.signal);
      const reader = body.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(HEARTBEAT);
      // The next write is pending, so the stream reads the source again and again while it waits for an event.
      void reader.read();
      await Bun.sleep(FAST.pollMs * 20);
      const before = reads();
      expect(before, label).toBeGreaterThan(5);

      await end(reader, closed);
      await Bun.sleep(FAST.pollMs * 20);
      // No read came after the end of the stream.
      expect([label, reads()], label).toEqual([label, before]);
    }
  });
});

describe('the replay of a stream', () => {
  test('replays the events after Last-Event-ID or after, without a gap and without a duplicate, and after wins when the request has both', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.publishEvents(runId, logOf(250));
    await r.service.cancelRun(CALLER, runId);
    const log = await stored(r, runId);
    expect(log.length).toBe(252);
    const cases: [label: string, query: string, headers: Record<string, string>, first: number][] = [
      ['Last-Event-ID', '', { 'Last-Event-ID': '100' }, 101],
      ['after', '?after=100', {}, 101],
      ['both cursors', '?after=100', { 'Last-Event-ID': '200' }, 101],
      ['an empty after with a header: the empty value means 0', '?after=', { 'Last-Event-ID': '200' }, 1],
      ['no cursor', '', {}, 1],
    ];

    for (const [label, query, headers, first] of cases) {
      const stream = new StreamReader(await r.call('GET', `${streamPath(runId)}${query}`, { headers }));
      const { frames, heartbeats } = parse(await stream.end());
      // Each event after the cursor, in the order of the store, and no other event.
      expect([label, ids(frames)]).toEqual([label, ids(log.slice(first - 1))]);
      expect(frames.map(({ event }) => event), label).toEqual(log.slice(first - 1));
      // One heartbeat opened the stream. The run ended, so no other write was due.
      expect([label, heartbeats]).toEqual([label, 1]);
    }
  });

  test('reads one page of the store for each write that the client takes, and it reads no more while the client takes none', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.publishEvents(runId, logOf(650));
    r.calls.length = 0;
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));

    // The API read the run before the stream opened. While the client takes no write, the stream reads no event.
    await Bun.sleep(FAST.pollMs * 10);
    expect(r.calls).toEqual(['getRun']);
    expect(await stream.take()).toBe(HEARTBEAT);
    // The client took the heartbeat. The stream read one page for its next write, and that page waits in the stream.
    await Bun.sleep(FAST.pollMs * 10);
    expect([pageReads(r), stream.taken.length]).toEqual([1, 1]);

    // Each write is one page of 100 events. After each write that the client takes, the stream reads one page more.
    for (let index = 0; index < 3; index += 1) {
      const { frames, heartbeats } = parse((await stream.take())!);
      expect([ids(frames), heartbeats]).toEqual([Array.from({ length: 100 }, (_, at) => index * 100 + at + 1), 0]);
      await Bun.sleep(FAST.pollMs * 10);
      expect([pageReads(r), stream.taken.length]).toEqual([index + 2, index + 2]);
    }
    await stream.cancel();
  });

  test('sets the time of the next heartbeat at the last write of a replay: a slow replay gives no heartbeat at once after it', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.publishEvents(runId, logOf(150));
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));
    expect(await stream.take()).toBe(HEARTBEAT);

    // The client takes the two pages of the replay slowly: the second page one time of a heartbeat after the first.
    const first = parse((await stream.take())!).frames;
    await Bun.sleep(FAST.heartbeatMs + FAST.pollMs * 4);
    const second = parse((await stream.take())!).frames;
    expect([ids(first).length, ids(first)[0], ids(second)[0], ids(second).at(-1)]).toEqual([100, 1, 101, 151]);

    // The heartbeat is due one time of a heartbeat after the last write of the replay, and not at once.
    const afterReplay = Date.now();
    expect(await stream.take()).toBe(HEARTBEAT);
    expect(Date.now() - afterReplay).toBeGreaterThanOrEqual(FAST.heartbeatMs - 10);
    await stream.cancel();
  });

  test('ends after the terminal event, also when the run ends after the stream opened and before the client reads the replay', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.publishEvents(runId, logOf(30));
    // The stream opens on a run in research, and it has the watermark 31. The client reads nothing for a moment.
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));

    // The run ends in that moment. The page of the replay then holds the events after the watermark, and the terminal one.
    await completed(r, runId);
    const log = await stored(r, runId);
    expect(log.at(-1)?.type).toBe('run.terminal');

    expect(await stream.take()).toBe(HEARTBEAT);
    // The replay is one write. The terminal event comes in the next write, and it ends the stream: the client does not
    // wait for a heartbeat.
    const { frames, heartbeats } = parse(await stream.end());
    expect([frames.map(({ event }) => event), heartbeats, stream.taken.length]).toEqual([log, 1, 3]);
  });

  test('ends the last page of the replay at the watermark of the opening snapshot: the events after it come as a live batch', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.publishEvents(runId, logOf(150));
    // The stream opens with the watermark 151. The client reads nothing for a moment.
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));

    // The run goes on in that moment: five events, and three of them are `run.stats`.
    await r.service.publishEvents(runId, [stats(1, 0, 0), phase('investigating'), stats(2, 1, 0), delta(1, 0, 'Draft'), stats(3, 2, 1)]);
    const log = await stored(r, runId);
    expect(log.length).toBe(156);

    expect(await stream.take()).toBe(HEARTBEAT);
    // The replay is the log up to the watermark: 100 events, then 51. The five new events are not in it.
    const first = parse((await stream.take())!).frames;
    const second = parse((await stream.take())!).frames;
    expect([first.map(({ event }) => event), second.map(({ event }) => event)]).toEqual([log.slice(0, 100), log.slice(100, 151)]);

    // The five events came before the client reached the head of the log. The stream sends them as a live batch: in
    // one write, each as it is, and with the last `run.stats` only: the stats 152 and 154 do not come.
    const live = parse((await stream.take())!).frames;
    expect(live.map(({ id, event }) => [id, event])).toEqual([
      [153, log[152]],
      [155, log[154]],
      [156, log[155]],
    ]);
    await stream.cancel();
  });

  test('sends the replay of one event as the store keeps it, and it reads one page for it', async () => {
    const r = rig();
    const runId = await started(r);
    r.calls.length = 0;
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));

    // The client takes the heartbeat. The stream read one page of one event for its next write, and that page waits.
    expect(await stream.take()).toBe(HEARTBEAT);
    await Bun.sleep(FAST.pollMs * 10);
    expect([pageReads(r), stream.taken.length]).toEqual([1, 1]);
    const { frames, heartbeats } = parse((await stream.take())!);
    expect([ids(frames), heartbeats]).toEqual([[1], 0]);
    await stream.cancel();
  });

  test('sends each event of a run that ended and then closes. A cursor at the last event gives the heartbeat only', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.publishEvents(runId, [phase('investigating'), stats(3, 2, 1), delta(1, 0, 'Draft')]);
    await completed(r, runId);
    const log = await stored(r, runId);

    const { frames, heartbeats } = parse(await (await r.call('GET', streamPath(runId))).text());
    expect([frames.map(({ event }) => event), heartbeats]).toEqual([log, 1]);
    expect(log.at(-1)?.type).toBe('run.terminal');

    const ended = await r.call('GET', `${streamPath(runId)}?after=${log.at(-1)!.id}`);
    expect(await ended.text()).toBe(HEARTBEAT);
  });

  test('ends when a client deletes the run before the client takes the replay: the client gets the heartbeat only, and the log has one line at the level info', async () => {
    const r = rig({ stream: NO_HEARTBEAT });
    const runId = await started(r);
    await r.service.publishEvents(runId, logOf(250));
    const log = captureLog();
    try {
      const stream = new StreamReader(await r.call('GET', streamPath(runId)));
      // The stream keeps its heartbeat for the client. The client takes no write, so the stream reads no page.
      await Bun.sleep(FAST.pollMs * 10);
      expect([pageReads(r), stream.taken.length]).toEqual([0, 0]);

      // The run is gone before the replay starts. The client takes the heartbeat, and then the stream ends.
      await r.service.deleteRun(CALLER, runId);
      expect(await stream.end()).toBe(HEARTBEAT);
      expect(linesOf(log.lines('info'))).toEqual([deletedRunLine(runId)]);
      expect([log.lines('warn'), log.lines('error')]).toEqual([[], []]);
    } finally {
      log.restore();
    }
  });
});

describe('the snapshot of a run and its stream', () => {
  test('agree: the stream sends each event after the watermark of the snapshot, and a client that applies both has the next snapshot', async () => {
    const r = rig();
    const runId = await started(r);
    await r.service.setPlan(runId, { plan: PLAN });
    await r.service.recordEvidence(runId, batch(runId, 'branch_a', 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.'));
    await r.service.consolidateEvidence(runId);
    await r.service.publishEvents(runId, [phase('discovering'), stats(1, 2, 3)]);
    const read = async (): Promise<ApiResearchRun> => (await r.call('GET', runPath(runId))).json();

    // The client reads the snapshot of a run in research: one card, and the watermark 4.
    const snapshot = await read();
    expect([snapshot.eventWatermark, snapshot.findings.length, snapshot.stats, snapshot.phase]).toEqual([
      4,
      1,
      { activeBranches: 1, sourcesExamined: 2, findings: 3 },
      'discovering',
    ]);

    // The worker goes on after the client read the snapshot: a new card from the evidence of another branch, a new
    // phase and new stats. The next snapshot has the watermark 7.
    await r.service.recordEvidence(runId, batch(runId, 'branch_b', 'A two-axle vehicle pays $9.75 at the Golden Gate Bridge.'));
    await r.service.consolidateEvidence(runId);
    await r.service.publishEvents(runId, [phase('investigating'), stats(4, 5, 6)]);
    const later = await read();
    expect([later.eventWatermark, later.findings.length]).toEqual([7, 2]);

    // The client subscribes from the watermark of its snapshot.
    const response = await r.call('GET', `${streamPath(runId)}?after=${snapshot.eventWatermark}`);
    await completed(r, runId);
    const { frames } = parse(await response.text());
    const applied = frames.filter(({ id }) => id <= later.eventWatermark).map(({ event }) => event);

    // The stream began at the event after the watermark, and no event is missing: the ids follow one another.
    expect(frames.slice(0, applied.length + 1).map(({ id }) => id)).toEqual([5, 6, 7, 8]);
    expect(applied.map(({ type }) => type)).toEqual(['finding.upserted', 'run.phase', 'run.stats']);
    // The snapshot with the events after its watermark is the next snapshot.
    expect(stateAfter(applied, stateOf(snapshot))).toEqual(stateOf(later));
  });
});

describe('the live stream', () => {
  test('sends the events of one batch window in one write, each as it is, and run.stats by its last event only', async () => {
    const r = rig();
    const runId = await started(r);
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));
    expect([await stream.take(), ids(await stream.events())]).toEqual([HEARTBEAT, [1]]);

    const pieces = [stats(1, 0, 0), delta(1, 0, '# Title\n\n'), stats(2, 1, 0), stats(3, 2, 1), phase('writing'), delta(1, 9, 'Body')];
    const began = Date.now();
    await r.service.publishEvents(runId, pieces);
    const batch = await stream.events();
    const elapsed = Date.now() - began;

    // The write waits for the window of the batch, and it comes when the window closes.
    expect(elapsed).toBeGreaterThanOrEqual(FAST.batchMs - 5);
    expect(elapsed).toBeLessThan(1_000);
    // The six events have the ids 2 to 7. The last `run.stats` event is 5, and the event 2 does not come.
    expect(batch.map(({ id }) => id)).toEqual([3, 5, 6, 7]);
    const log = await stored(r, runId);
    expect(batch).toEqual([log[2], log[4], log[5], log[6]]);
    // Each `report.delta` chunk is the chunk that the writer made: `version`, `offset` and `text`.
    expect(deltasOf(batch)).toEqual([
      { version: 1, offset: 0, text: '# Title\n\n' },
      { version: 1, offset: 9, text: 'Body' },
    ]);
    await stream.cancel();
  });

  test('sends a heartbeat after the time without a write, and the next heartbeat one time of a heartbeat after a write', async () => {
    const r = rig();
    const runId = await started(r);
    const stream = new StreamReader(await r.call('GET', streamPath(runId)));
    expect([await stream.take(), ids(await stream.events())]).toEqual([HEARTBEAT, [1]]);

    // The time of the heartbeat starts at the last write.
    const began = Date.now();
    expect(await stream.take()).toBe(HEARTBEAT);
    const waited = Date.now() - began;
    expect(waited).toBeGreaterThanOrEqual(FAST.heartbeatMs - 10);
    expect(waited).toBeLessThan(1_000);

    // A heartbeat is a write: the stream sends no second heartbeat before one time of a heartbeat after it.
    const afterHeartbeat = Date.now();
    expect(await stream.take()).toBe(HEARTBEAT);
    expect(Date.now() - afterHeartbeat).toBeGreaterThanOrEqual(FAST.heartbeatMs - 10);

    // A heartbeat does not delay an event: the next write after a heartbeat is the event.
    await r.service.publishEvents(runId, [phase('checking')]);
    const next = parse((await stream.take())!).frames;
    expect(next.map(({ id, event: { type } }) => [id, type])).toEqual([[2, 'run.phase']]);

    // A write of events is a write too: the next heartbeat is due one time of a heartbeat after it.
    const afterEvent = Date.now();
    expect(await stream.take()).toBe(HEARTBEAT);
    expect(Date.now() - afterEvent).toBeGreaterThanOrEqual(FAST.heartbeatMs - 10);
    await stream.cancel();
  });

  test('collects in one write each event that comes in the window of a batch, also an event after the first read of the window', async () => {
    // A window that is long, so that the second event of the test comes surely before the window closes.
    const window: StreamTiming = { pollMs: 5, batchMs: 400, heartbeatMs: 1_000 };
    const r = rig({ stream: window });
    const runId = await started(r);
    // The size of each page that the stream read.
    const pages: number[] = [];
    const api = createApiHandler({
      apiKey: null,
      environment: 'test',
      stream: window,
      service: patched(r.service, {
        listEvents: async (...args: Parameters<ResearchService['listEvents']>) => {
          const page = await r.service.listEvents(...args);
          pages.push(page.length);
          return page;
        },
      }),
    });
    const stream = new StreamReader(await api(new Request(`${ORIGIN}${streamPath(runId)}`)));
    expect(ids(await stream.events())).toEqual([1]);

    // The poll of the stream reads the first event some milliseconds after its publish.
    const began = Date.now();
    const readsBefore = pages.length;
    await r.service.publishEvents(runId, [delta(1, 0, 'One')]);
    // The first read of the window has the first event alone. (The replay of `run.started` was a page of one event too.)
    while (!pages.slice(readsBefore).includes(1)) await Bun.sleep(1);
    // The stream has the first event, and its window is open. The other events come in that window.
    await r.service.publishEvents(runId, [stats(1, 1, 0), delta(1, 3, 'Two')]);

    // One write has the three events. It waits for the end of the window.
    const batch = await stream.events();
    expect(batch.map(({ id }) => id)).toEqual([2, 3, 4]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(window.batchMs - 5);
    // After the write, the stream reads after the last event of the write: no event comes a second time.
    await r.service.publishEvents(runId, [phase('writing')]);
    expect(ids(await stream.events())).toEqual([5]);
    await stream.cancel();
  });

  test('sends each report.delta chunk as the writer made it, also in a draft with an emoji, and a replay gives the same draft', async () => {
    const r = rig();
    const runId = await started(r);
    // The draft has a character outside the Basic Multilingual Plane. The emoji is 1 code point and 2 UTF-16 units.
    const text = 'Alpha 😀 beta';
    const drafts: [version: number, chunks: ReportChunk[]][] = [
      [1, [{ version: 1, offset: 0, text: 'Alpha ' }, { version: 1, offset: 6, text: '😀' }, { version: 1, offset: 7, text: ' beta' }]],
      // The second draft has two chunks. The second chunk starts at the code point 7, between the two halves of the emoji.
      [2, [{ version: 2, offset: 0, text: text.slice(0, 7) }, { version: 2, offset: 7, text: text.slice(7) }]],
    ];
    /** The draft of one version from the chunks of the events. The result is the text, or the error. */
    const draftOf = (events: readonly ApiResearchEvent[], version: number): unknown =>
      reassembleDraft(version, deltaEvents(events).flatMap((event) => (event.payload.version === version ? [event.payload] : [])));

    const stream = new StreamReader(await r.call('GET', streamPath(runId)));
    expect(await stream.take()).toBe(HEARTBEAT);
    const live: ApiResearchEvent[] = [...(await stream.events())];
    for (const [version, chunks] of drafts) {
      await r.service.publishEvents(runId, [{ type: 'report.started', version }, ...chunks.map((chunk) => ({ type: 'report.delta' as const, ...chunk }))]);
      live.push(...(await stream.events()));
    }
    await completed(r, runId);
    await stream.end();

    // The batch of each window sends each chunk as it is, and each draft is the exact text.
    expect(deltasOf(live)).toEqual(drafts.flatMap(([, chunks]) => chunks));
    expect(drafts.map(([version]) => draftOf(live, version))).toEqual([{ success: true, value: text }, { success: true, value: text }]);

    // The replay after a new connection sends the same chunks, so it gives the same drafts.
    const { frames } = parse(await (await r.call('GET', `${streamPath(runId)}?after=0`)).text());
    const replay = frames.map(({ event }) => event);
    expect(deltasOf(replay)).toEqual(deltasOf(live));
    expect(drafts.map(([version]) => draftOf(replay, version))).toEqual([{ success: true, value: text }, { success: true, value: text }]);

    // A client that lost its connection after the first draft reconnects with the `id` of its last event.
    const last = frames.findLast(({ event }) => event.type === 'report.delta' && event.payload.version === 1)!.id;
    const reconnected = parse(await (await r.call('GET', streamPath(runId), { headers: { 'Last-Event-ID': String(last) } })).text());
    expect(draftOf(reconnected.frames.map(({ event }) => event), 2)).toEqual({ success: true, value: text });
  });

  test('ends with no error on the wire when the store fails after the first write, writes one error log and no line at info, and a new connection replays', async () => {
    const r = rig();
    const runId = await started(r);
    const holder: { listEvents?: ResearchService['listEvents'] } = {};
    const api = createApiHandler({
      apiKey: null,
      environment: 'test',
      stream: FAST,
      service: patched(r.service, {
        listEvents: (...args: Parameters<ResearchService['listEvents']>) => (holder.listEvents ?? r.service.listEvents.bind(r.service))(...args),
      }),
    });
    const log = captureLog();
    try {
      const stream = new StreamReader(await api(new Request(`${ORIGIN}${streamPath(runId)}`)));
      expect([await stream.take(), ids(await stream.events())]).toEqual([HEARTBEAT, [1]]);
      holder.listEvents = async () => {
        throw new ServiceError('unavailable', 'The event log is unavailable.');
      };
      // The next read of the store fails. The stream ends, and the client sees no error frame.
      expect(await stream.take()).toBeNull();
      // The error is no result of a delete. It keeps the level `error`, and the log gets the error itself.
      expect(log.lines('error')).toEqual([['Event stream ended by an error', expect.any(ServiceError)]]);
      expect([linesOf(log.lines('info')), log.lines('warn')]).toEqual([[], []]);

      // The store answers again. The client connects again, and it receives the event of the time without a stream.
      holder.listEvents = undefined;
      await r.service.publishEvents(runId, [phase('writing')]);
      const again = new StreamReader(await api(new Request(`${ORIGIN}${streamPath(runId)}`)));
      expect([await again.take(), ids(await again.events())]).toEqual([HEARTBEAT, [1, 2]]);
      await again.cancel();
    } finally {
      log.restore();
    }
  });

  test('keeps the level error for each other error of a read: the log gets the error itself, and it has no line at info', async () => {
    const r = rig();
    const runId = await started(r);
    const failures: [label: string, error: Error][] = [
      ['a refusal of the service with another code', new ServiceError('unavailable', 'The event log is unavailable.')],
      ['an error that has no type of the service', new TypeError('Cannot read properties of undefined (reading "payload")')],
    ];
    for (const [label, failure] of failures) {
      let failing = false;
      const api = createApiHandler({
        apiKey: null,
        environment: 'test',
        stream: FAST,
        service: patched(r.service, {
          listEvents: async (...args: Parameters<ResearchService['listEvents']>) => {
            if (failing) throw failure;
            return r.service.listEvents(...args);
          },
        }),
      });
      const log = captureLog();
      try {
        const stream = new StreamReader(await api(new Request(`${ORIGIN}${streamPath(runId)}`)));
        expect([await stream.take(), ids(await stream.events())]).toEqual([HEARTBEAT, [1]]);
        failing = true;

        // The stream ends with no error frame, and the one line of the log is at the level `error` with the error.
        expect(await stream.take(), label).toBeNull();
        expect(log.lines('error'), label).toHaveLength(1);
        const [message, logged] = log.lines('error')[0]!;
        expect([message, logged === failure], label).toEqual(['Event stream ended by an error', true]);
        expect([linesOf(log.lines('info')), log.lines('warn')], label).toEqual([[], []]);
      } finally {
        log.restore();
      }
    }
  });

  test('ends when a client deletes the run while three clients read its stream: each stream gives no byte after the delete, and each one writes one line at the level info', async () => {
    const r = rig({ stream: NO_HEARTBEAT });
    const runId = await started(r);
    const log = captureLog();
    try {
      const streams = await Promise.all(Array.from({ length: 3 }, async () => new StreamReader(await r.call('GET', streamPath(runId)))));
      for (const stream of streams) expect(ids(await stream.events())).toEqual([1]);
      const read = streams.map((stream) => stream.taken.join(''));

      await r.service.deleteRun(CALLER, runId);
      // Each stream ends with no error frame and with no write after the delete: that end is the result of the delete.
      for (const [index, stream] of streams.entries()) {
        expect(await stream.take()).toBeNull();
        expect(stream.taken.join('')).toBe(read[index]);
      }

      // One line for each stream at the level `info`. Each call has one argument of one line, so the log has no
      // error object and no stack trace. The line names the run and the reason.
      expect(linesOf(log.lines('info'))).toEqual([deletedRunLine(runId), deletedRunLine(runId), deletedRunLine(runId)]);
      expect([log.lines('warn'), log.lines('error')]).toEqual([[], []]);

      // The streams ended, so no read and no second line for a stream follow.
      await Bun.sleep(FAST.pollMs * 20);
      expect(linesOf(log.lines('info'))).toHaveLength(3);
      expect([log.lines('warn'), log.lines('error')]).toEqual([[], []]);
    } finally {
      log.restore();
    }
  });
});

describe('the stream over a socket', () => {
  test('carries the headers of the stream with the first heartbeat at once, and each event when its batch is due', async () => {
    const r = rig();
    const runId = await newRun(r);
    // The times of a deployment.
    const server = serve(createApiHandler({ apiKey: null, environment: 'test', service: r.service }));
    try {
      const began = Date.now();
      const response = await fetch(`${server.origin}${streamPath(runId)}`);
      const reader = response.body!.getReader();
      const first = await readUntil(reader, (text) => text.length >= HEARTBEAT.length);
      // The run has no event. The headers and the first heartbeat do not wait for one.
      expect([
        response.status,
        response.headers.get('content-type'),
        response.headers.get('cache-control'),
        response.headers.get('x-accel-buffering'),
        first,
        Date.now() - began < 1_000,
      ]).toEqual([200, 'text/event-stream', 'no-cache', 'no', HEARTBEAT, true]);

      await r.service.advanceRun(runId, { to: 'researching' });
      const second = await readUntil(reader, (text) => parse(text).frames.length >= 1);
      expect(ids(parse(second).frames)).toEqual([1]);

      const due = Date.now();
      await r.service.publishEvents(runId, [delta(1, 0, 'Live')]);
      const third = await readUntil(reader, (text) => parse(text).frames.length >= 1);
      const waited = Date.now() - due;
      expect(deltasOf(parse(third).frames.map(({ event }) => event))).toEqual([{ version: 1, offset: 0, text: 'Live' }]);
      // The batch of a deployment waits for its window of 100 milliseconds. Its poll takes at most 50 milliseconds.
      expect(waited).toBeGreaterThanOrEqual(STREAM_TIMING.batchMs - 5);
      expect(waited).toBeLessThan(1_000);

      await completed(r, runId);
      // Each read ended at the end of a write, so the texts join with no frame cut.
      const { frames } = parse(second + third + (await readToEnd(reader)));
      const live = frames.map(({ event }) => event);
      // The event of the test is there, and the stream closes after the last event of the run.
      expect([deltasOf(live), live.at(-1)?.type]).toEqual([[{ version: 1, offset: 0, text: 'Live' }], 'run.terminal']);
    } finally {
      server.stop();
    }
  });

  test('reads the store no more after the client goes away, and the run goes on to its end', async () => {
    const r = rig();
    const runId = await started(r);
    const server = serve(r.api);
    try {
      const abort = new AbortController();
      const response = await fetch(`${server.origin}${streamPath(runId)}`, { signal: abort.signal });
      await readUntil(response.body!.getReader(), (text) => parse(text).frames.length >= 1);
      // While the client is there, the stream follows the run: one read for each poll of `FAST.pollMs` milliseconds.
      await Bun.sleep(100);
      const connected = pageReads(r);
      expect(connected).toBeGreaterThan(3);
      expect(connected).toBeLessThan(500);

      abort.abort();
      await Bun.sleep(100);
      const after = pageReads(r);
      await r.service.publishEvents(runId, [stats(1, 1, 1), phase('writing')]);
      await Bun.sleep(200);
      expect(pageReads(r)).toBe(after);

      // The run needs no client. It goes on to its end.
      await completed(r, runId);
      expect((await r.service.getRun(CALLER, runId)).status).toBe('completed');

      // A new client receives each event, also the events of the time without a client.
      const { frames } = parse(await (await fetch(`${server.origin}${streamPath(runId)}`)).text());
      const log = await stored(r, runId);
      expect([ids(frames), ids(log)]).toEqual([ids(log), ids(log)]);
      expect(frames.at(-1)?.event).toEqual(log.at(-1));
      expect(log.at(-1)?.type).toBe('run.terminal');
    } finally {
      server.stop();
    }
  });

  test('loses no event for a client that takes no data for a time: the client receives each event after that, in order and one time each', async () => {
    const r = rig();
    const runId = await started(r);
    const server = serve(r.api);
    try {
      const client = pausedClient(server.port, streamPath(runId));
      await Bun.sleep(100);
      await r.service.publishEvents(runId, logOf(350));
      await Bun.sleep(100);
      await r.service.cancelRun(CALLER, runId);

      const wire = httpResponse(await client.resume());
      // The headers on the wire are those of a stream that no proxy must cache or buffer.
      expect([wire.status, wire.headers['content-type'], wire.headers['cache-control'], wire.headers['x-accel-buffering']]).toEqual([
        200,
        'text/event-stream',
        'no-cache',
        'no',
      ]);
      const { frames, heartbeats } = parse(wire.body);
      const log = await stored(r, runId);
      expect(log.length).toBe(352);

      // The frames are in the order of the log, and no frame comes two times.
      const received = ids(frames);
      expect(received).toEqual([...new Set(received)].sort((left, right) => left - right));
      // Each frame is the event of the store with that id.
      expect(frames.map(({ event }) => event)).toEqual(received.map((id) => log[id - 1]));
      // Each event that is not `run.stats` is there.
      const notStats = (events: readonly ApiResearchEvent[]): ApiResearchEvent[] => events.filter(({ type }) => type !== 'run.stats');
      expect(notStats(frames.map(({ event }) => event))).toEqual(notStats(log));
      // The stream keeps the last `run.stats` event of a batch, so the last counts of the run are there.
      expect([log.at(-2)?.type, frames.at(-2)?.event, frames.at(-1)?.event.type]).toEqual([
        'run.stats',
        log.at(-2),
        'run.terminal',
      ]);
      // A full page of 100 events goes out as it is. So each `run.stats` event of the first three pages is there.
      expect(eventsOf(frames.map(({ event }) => event), 'run.stats').map(({ id }) => id).slice(0, 30)).toEqual(
        Array.from({ length: 30 }, (_, at) => at * 10 + 11),
      );
      expect(heartbeats).toBeGreaterThanOrEqual(1);
    } finally {
      server.stop();
    }
  });

  test('ends the response when the store fails after a write: the client sees the end of the stream, and the server writes one error log', async () => {
    const r = rig();
    const runId = await started(r);
    const holder: { listEvents?: ResearchService['listEvents'] } = {};
    const server = serve(
      createApiHandler({
        apiKey: null,
        environment: 'test',
        stream: FAST,
        service: patched(r.service, {
          listEvents: (...args: Parameters<ResearchService['listEvents']>) => (holder.listEvents ?? r.service.listEvents.bind(r.service))(...args),
        }),
      }),
    );
    const log = captureLog();
    try {
      const reader = (await fetch(`${server.origin}${streamPath(runId)}`)).body!.getReader();
      const head = await readUntil(reader, (text) => parse(text).frames.length >= 1);
      holder.listEvents = async () => {
        throw new ServiceError('unavailable', 'The event log is unavailable.');
      };
      // The store fails at its next read. The response ends after the writes that left: no error frame is on the wire.
      const { frames, heartbeats } = parse(head + (await readToEnd(reader)));
      expect([ids(frames), heartbeats]).toEqual([[1], 1]);
      // The error is no result of a delete: the one line is at the level `error`, with the error.
      expect(log.lines('error')).toEqual([['Event stream ended by an error', expect.any(ServiceError)]]);
      expect([linesOf(log.lines('info')), log.lines('warn')]).toEqual([[], []]);
    } finally {
      log.restore();
      server.stop();
    }
  });

  test('ends the response when a client deletes the run: the client sees the end of the stream with no error frame, and the server writes one line at info and no error', async () => {
    const r = rig();
    const runId = await started(r);
    const server = serve(createApiHandler({ apiKey: null, environment: 'test', service: r.service, stream: NO_HEARTBEAT }));
    const log = captureLog();
    try {
      const reader = (await fetch(`${server.origin}${streamPath(runId)}`)).body!.getReader();
      const head = await readUntil(reader, (text) => parse(text).frames.length >= 1);
      await r.service.deleteRun(CALLER, runId);
      // The response ends after the writes that left: no error frame and no other write is on the wire.
      const { frames, heartbeats } = parse(head + (await readToEnd(reader)));
      expect([ids(frames), heartbeats]).toEqual([[1], 1]);
      // The end is the result of the delete: one line at the level `info`, and no line at `warn` or at `error`.
      expect(linesOf(log.lines('info'))).toEqual([deletedRunLine(runId)]);
      expect([log.lines('warn'), log.lines('error')]).toEqual([[], []]);
    } finally {
      log.restore();
      server.stop();
    }
  });
});

describe('the key of a client of the stream', () => {
  test('comes from the Authorization header only: the key in the query string or in a cookie gives 401, and the service sees no call', async () => {
    const r = rig({ apiKey: API_KEY });
    const runId = await newRun(r);
    r.calls.length = 0;
    const attempts: [label: string, promise: Promise<Response>][] = [
      ...['?api_key=', '?key=', '?access_token=', '?after=0&api_key='].map(
        (query): [string, Promise<Response>] => [query, r.call('GET', `${streamPath(runId)}${query}${API_KEY}`)],
      ),
      ['a cookie', r.call('GET', streamPath(runId), { headers: { Cookie: `session=${API_KEY}` } })],
      [
        'a wrong key in the header with the key in the query string',
        r.call('GET', `${streamPath(runId)}?api_key=${API_KEY}`, { headers: { Authorization: 'Bearer wrong-key-1' } }),
      ],
    ];

    for (const [attempt, answer] of attempts) {
      const response = await answer;
      expect([response.status, (await response.json()).type], attempt).toEqual([401, `${PROBLEM_TYPE}/unauthorized`]);
    }
    expect(r.calls).toEqual([]);

    // A fetch-based client sends the key in the header.
    const stream = new StreamReader(await r.call('GET', streamPath(runId), { headers: { Authorization: `Bearer ${API_KEY}` } }));
    expect(await stream.take()).toBe(HEARTBEAT);
    await stream.cancel();
  });
});

/**
 * The store of PostgreSQL keeps the events of a deployment. The in-memory store above keeps each event in the process.
 */
describe('the stream on PostgreSQL', () => {
  const SLOW = 60_000;
  const SETUP = 180_000;
  /** The time limit of a test or of a hook with `statements` statements which create or drop a database. `tests/persistence.test.ts` has the cause. */
  const limitFor = (statements: number): number => SLOW + statements * STALL_MS;
  let database: PrivateDatabase;
  let pool: Pool;

  /** Builds again the pool from `next`. A hook of the repair calls it with a database on a new cluster. */
  async function open(next: PrivateDatabase): Promise<void> {
    // The cluster of the database before stopped, so nobody waits for the end of its pool.
    void pool?.end().catch(() => undefined);
    database = next;
    pool = repair.pool({ connectionString: database.url, max: 4 });
    await migrate(pool);
  }

  const repair = repairAfterALimit({ current: () => database, rebuild: open, rebuildMs: SETUP });

  // Two statements: `create database`, and the `drop database` of a database that an interrupted run left.
  beforeAll(async () => {
    await open(await createPrivateDatabase({ suffix: 'api_stream' }));
  }, SETUP + 2 * STALL_MS);

  // One statement: `drop database if exists` at `close`.
  afterAll(async () => {
    await pool?.end();
    await database?.close();
  }, SETUP + STALL_MS);

  test('replays the events that the store kept after a new connection, and the replay gives the same draft as the first connection', async () => {
    const r = rig({ store: PostgresRunStore.open(pool) });
    const runId = await started(r);
    // The draft has an emoji, and one chunk ends between the two halves of the emoji.
    const text = 'Alpha 😀 beta';
    const chunks: ReportChunk[] = [{ version: 1, offset: 0, text: 'Alpha ' }, { version: 1, offset: 6, text: '😀' }, { version: 1, offset: 7, text: ' beta' }];
    await r.service.publishEvents(runId, [
      { type: 'report.started', version: 1 },
      ...logOf(120),
      ...chunks.map((chunk) => ({ type: 'report.delta' as const, ...chunk })),
    ]);

    const first = new StreamReader(await r.call('GET', streamPath(runId)));
    const beforeCancel = (): ApiResearchEvent[] => parse(first.taken.join('')).frames.map(({ event }) => event);
    while (deltasOf(beforeCancel()).length < chunks.length) await first.take();
    await r.service.cancelRun(CALLER, runId);
    const ended = parse(await first.end()).frames.map(({ event }) => event);
    // The first connection sent each chunk one time, and its last event is the end of the run.
    expect([deltasOf(ended), ended.at(-1)?.type]).toEqual([chunks, 'run.terminal']);

    // The client connects again with the `id` of the event before the chunks.
    const before = ended.findIndex(({ type }) => type === 'report.delta') - 1;
    expect(before).toBeGreaterThan(100);
    const reconnected = parse(
      await (await r.call('GET', streamPath(runId), { headers: { 'Last-Event-ID': String(ended[before].id) } })).text(),
    );
    const again = reconnected.frames.map(({ event }) => event);
    expect(ids(again)).toEqual(ids(ended.slice(before + 1)));
    expect(reassembleDraft(1, deltasOf(again) as ReportChunk[])).toEqual({ success: true, value: text });
  }, limitFor(0));

  test('ends when a client deletes the run while the stream is open: the log has one line at the level info and no error', async () => {
    const r = rig({ store: PostgresRunStore.open(pool), stream: NO_HEARTBEAT });
    const runId = await started(r);
    const log = captureLog();
    try {
      const stream = new StreamReader(await r.call('GET', streamPath(runId)));
      expect(ids(await stream.events())).toEqual([1]);
      await r.service.deleteRun(CALLER, runId);

      // The stream ends with no write after the delete. The store of a deployment refuses the next read with
      // `not_found`, as the store in the memory does. So the log has one line at the level `info`.
      expect(await stream.take()).toBeNull();
      expect(linesOf(log.lines('info'))).toEqual([deletedRunLine(runId)]);
      expect([log.lines('warn'), log.lines('error')]).toEqual([[], []]);
      await expect(r.service.getRun(CALLER, runId)).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      log.restore();
    }
  }, limitFor(0));
});
