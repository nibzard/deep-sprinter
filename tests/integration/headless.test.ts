/**
 * The headless workflow (spec.md §8.3): the API and one worker start with the documented commands against a private
 * database, with the fixture providers and with no web client. A client sends the key of the deployment in its
 * header. It discovers the capabilities, creates a run with a key of idempotency, pages the events, follows the
 * stream, reads the report, finalizes a run and cancels a run. Each response and each event goes through the OpenAPI
 * document that the API publishes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { FIXTURE_MODE_LABEL } from '../../src/providers/index';
import { WORKER_TASK_TYPES } from '../../src/worker/keys';
import { Client, newIdempotencyKey, type Answer } from './support/client';
import { Contract, type OpenApiDocument } from './support/contract';
import {
  API_ENTRY,
  API_STARTUP_LINE,
  type Child,
  type Database,
  ended,
  exampleEnvironment,
  openDatabase,
  SETUP_MS,
  spawnEntry,
  started,
  START_MS,
  until,
  WORKER_ENTRY,
  workerStarted,
} from './support/processes';
import { RawStream } from './support/stream';

const SUFFIX = 'integration_headless';
const TOPIC = 'How do fast inference providers change the economics of deep research?';
const KEY = 'headless-test-key-0001';
const TERMINAL = ['completed', 'partial', 'failed', 'cancelled'];
const UNAUTHORIZED = 'https://durable-researcher.local/problems/unauthorized';
const CONFLICT = 'https://durable-researcher.local/problems/conflict';
const NOT_FOUND = 'https://durable-researcher.local/problems/not_found';
const HARNESS_UNAVAILABLE = 'https://durable-researcher.local/problems/harness_unavailable';
/** The time that a run of the fixture providers has to end. */
const RUN_MS = 180_000;

const requestOf = (depth: 'quick' | 'deep', reportWriterMode?: 'default' | 'sota') => ({
  topic: TOPIC,
  depth,
  harness: reportWriterMode === undefined ? { type: 'massively_parallel' } : { type: 'massively_parallel', reportWriterMode },
});
const runPath = (runId: string): string => `/v1/research-runs/${runId}`;
/** The cursor after a connection: the id of its last event, or the cursor of the client when the connection gave no event. */
const lastIdOf = (stream: RawStream, previous: number): number => stream.frames().at(-1)?.id ?? previous;
/** The last item of a list that the test knows to be not empty. */
function lastOf<T>(values: readonly T[]): T {
  const last = values.at(-1);
  if (last === undefined) throw new Error('The list is empty, and the test needs its last item.');
  return last;
}

let db: Database;
const children: Child[] = [];
const contracts: Contract[] = [];
const streams: RawStream[] = [];

interface Api {
  readonly child: Child;
  readonly origin: string;
  readonly contract: Contract;
}

/** Starts the documented entry of the API with the variables of a deployment. The system gives it a free port. */
async function startApi(name: string, variables: Record<string, string>): Promise<Api> {
  const child = spawnEntry(name, API_ENTRY, db.database.url, { ...variables, PORT: '0' });
  children.push(child);
  const origin = await started(child, (output) => API_STARTUP_LINE.exec(output)?.[1], `the start-up line of the API "${name}"`);
  const contract = Contract.of(await (await fetch(`${origin}/v1/openapi.json`)).json() as OpenApiDocument);
  contracts.push(contract);
  return { child, origin, contract };
}

/** Starts the documented entry of the worker with the variables of a deployment, and gives the mode of its start. */
async function startWorker(name: string, variables: Record<string, string>): Promise<'fixture' | 'live'> {
  const child = spawnEntry(name, WORKER_ENTRY, db.database.url, variables);
  children.push(child);
  return started(child, workerStarted, 'the start of the worker');
}

/** Opens a stream with the key of the deployment in its header. The head of the response goes through the contract. */
async function openStream(api: Api, runId: string, headers: Record<string, string> = {}, query = ''): Promise<RawStream> {
  const path = `${runPath(runId)}/stream`;
  const stream = await RawStream.open(api.origin, `${path}${query}`, { Authorization: `Bearer ${KEY}`, ...headers });
  streams.push(stream);
  api.contract.streamHead(path, stream.head().status, stream.head().headers);
  expect(stream.head().status).toBe(200);
  return stream;
}

beforeAll(async () => {
  db = await openDatabase(SUFFIX);
}, SETUP_MS);

afterAll(async () => {
  for (const stream of streams.splice(0)) stream.close();
  // The workers end before the APIs, and each child ends before the database goes.
  for (const child of children.reverse()) await child.stop();
  await db?.close();
}, 180_000);

describe('the command of the quickstart for the worker', () => {
  test('does not start in the live mode without the three keys of the providers', async () => {
    // The quickstart copies `.env.example` to `.env`, and Bun gives that file to the entry.
    const example = exampleEnvironment();
    expect(example.PROVIDER_MODE).toBe('live');
    const refused = spawnEntry('worker-live', WORKER_ENTRY, db.database.url, example);
    children.push(refused);
    expect(await ended(refused, 60_000)).toBe(1);
    expect(refused.stdout()).toBe('');
    expect(refused.stderr()).toBe('The worker did not start. ProviderError: CEREBRAS_API_KEY is not set. The live mode of the worker needs the key of the cerebras provider.\n');

    // One key does not start the worker: the live mode also makes the adapter of Parallel. The error names no value of a key.
    const oneKey = spawnEntry('worker-one-key', WORKER_ENTRY, db.database.url, { ...example, CEREBRAS_API_KEY: 'a-test-key-that-no-output-must-name' });
    children.push(oneKey);
    expect(await ended(oneKey, 60_000)).toBe(1);
    expect(oneKey.stderr()).toBe('The worker did not start. ProviderError: PARALLEL_API_KEY is not set. The live mode of the worker needs the key of the parallel provider.\n');

    // Two keys do not start the worker: the live mode also makes the decision adapter of Jev (T109). The error names
    // the variable of the third key and no value of a key.
    const twoKeys = spawnEntry('worker-two-keys', WORKER_ENTRY, db.database.url, { ...example, CEREBRAS_API_KEY: 'a-test-key-that-no-output-must-name', PARALLEL_API_KEY: 'another-test-key-that-no-output-must-name' });
    children.push(twoKeys);
    expect(await ended(twoKeys, 60_000)).toBe(1);
    expect(twoKeys.stderr()).toBe('The worker did not start. ProviderError: TYPESAFE_API_KEY is not set. The live mode of the worker needs the key of the jev provider.\n');
  }, 150_000);

  test('starts in the fixture mode without a key, writes the label of that mode, and makes the five queues', async () => {
    const worker = await startWorker('worker-fixture', { PROVIDER_MODE: 'fixture' });
    expect(worker).toBe('fixture');
    const child = children.at(-1) as Child;
    const line = child.stdout().split('\n').find((text) => text.includes('"message":"The worker started in the fixture mode.'));
    expect(line).toBeDefined();
    // The start-up line names the mode, the label of that mode and the queues that the worker serves.
    expect(JSON.parse(line as string)).toMatchObject({ message: `The worker started in the fixture mode. ${FIXTURE_MODE_LABEL}`, mode: 'fixture', queues: [...WORKER_TASK_TYPES] });
    const queues = (await db.pool.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name);
    expect(queues.sort()).toEqual([...WORKER_TASK_TYPES].sort());
    expect(child.stderr()).toBe('');

    // A deployment stops a worker with SIGTERM. The worker ends with the status 0.
    await child.stop();
    expect(child.status()).toBe(0);
  }, 150_000);

  test('starts in the live mode with the three keys of the example, names the search adapter of Parallel, and shows no key', async () => {
    // The reader of the quickstart copies `.env.example` to `.env` and sets the three keys. The example has no key of
    // Exa, so Parallel is the only search adapter. The process has no run to serve, so it calls no provider.
    const cerebras = 'live-test-key-of-cerebras-0001';
    const parallel = 'live-test-key-of-parallel-0001';
    const typesafe = 'live-test-key-of-typesafe-0001';
    expect(await startWorker('worker-live-with-keys', { ...exampleEnvironment(), CEREBRAS_API_KEY: cerebras, PARALLEL_API_KEY: parallel, TYPESAFE_API_KEY: typesafe })).toBe('live');
    const child = children.at(-1) as Child;
    const line = child.stdout().split('\n').find((text) => text.includes('"message":"The worker started in the live mode.'));
    expect(JSON.parse(line as string)).toMatchObject({
      level: 'info',
      message: 'The worker started in the live mode. Search adapters: parallel.',
      mode: 'live',
      queues: [...WORKER_TASK_TYPES],
    });
    const output = child.stdout() + child.stderr();
    expect(output).not.toContain(cerebras);
    expect(output).not.toContain(parallel);
    expect(output).not.toContain(typesafe);
    expect(child.stderr()).toBe('');
    await child.stop();
    expect(child.status()).toBe(0);
  }, 150_000);
});

describe('the headless workflow: the API, one worker and no web client', () => {
  let api: Api;
  let client: Client;
  /** The run that the client follows from its creation to its report. */
  let followed: string;

  beforeAll(async () => {
    api = await startApi('api', { DEEP_SPRINTER_API_KEY: KEY });
    client = new Client(api.origin, api.contract, KEY);
    expect(await startWorker('worker', { PROVIDER_MODE: 'fixture' })).toBe('fixture');
  }, 180_000);

  afterAll(async () => {
    // The worker ends before the API.
    for (const child of children.splice(0).reverse()) await child.stop();
  }, 180_000);

  test('answers a client that sends no key on the two addresses that need no key', async () => {
    const health = await client.call('GET', '/healthz', { auth: 'none' });
    expect([health.status, health.body]).toEqual([200, { ok: true, service: 'deep-sprinter' }]);
    const document = await client.call('GET', '/v1/openapi.json', { auth: 'none' });
    expect([document.status, document.body.openapi, Object.keys(document.body.paths)]).toEqual([
      200,
      '3.1.0',
      ['/healthz', '/v1/openapi.json', '/v1/capabilities', '/v1/research-runs', '/v1/research-runs/{id}', '/v1/research-runs/{id}/sources', '/v1/research-runs/{id}/events', '/v1/research-runs/{id}/stream', '/v1/research-runs/{id}/report', '/v1/research-runs/{id}/actions/finalize', '/v1/research-runs/{id}/actions/cancel'],
    ]);
  }, 30_000);

  test('refuses a client that sends no key, a wrong key, or the key in the query string', async () => {
    const refused: Answer[] = [
      await client.call('GET', '/v1/capabilities', { auth: 'none' }),
      await client.call('GET', '/v1/capabilities', { key: 'wrong-key-0001' }),
      await client.call('GET', '/v1/capabilities', { auth: 'query string' }),
    ];
    for (const answer of refused) {
      expect([answer.status, answer.headers.get('WWW-Authenticate'), answer.body.type]).toEqual([401, 'Bearer', UNAUTHORIZED]);
      // The problem names no key, and the key of the deployment stays out of each answer.
      expect(answer.text).not.toContain(KEY);
    }
  }, 30_000);

  test('publishes the capabilities of the deployment, and seals them into each new run', async () => {
    const capabilities = await client.call('GET', '/v1/capabilities');
    expect(capabilities.status).toBe(200);
    expect([capabilities.body.writerModes, capabilities.body.sotaAvailable]).toEqual([['default'], false]);
    expect(capabilities.body.defaultWriterLabel.length).toBeGreaterThan(0);
    expect(capabilities.body.limits).toEqual({
      fast: { maxCostUsd: 0.35, maxWallClockMs: 60_000, evidenceDeadlineMs: 8_000 },
      deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 20_000 },
    });

    // The API seals the limits of the deployment into each new run (spec.md §8.3). A deep run gets the limits of the
    // deep preset, and the evidence deadline becomes the research deadline of the run.
    const created = await client.create(requestOf('deep'), { idempotencyKey: newIdempotencyKey() });
    expect(created.status).toBe(202);
    expect(created.body.limits).toMatchObject({ maxCostUsd: 1.5, maxWallClockMs: 120_000, researchDeadlineMs: 20_000 });
    // The document states `deadlineAt` as `null` before the run starts. The run starts after the answer of its
    // creation, and the end of its time limit is then its date of creation plus the wall clock of the preset.
    expect([created.body.status, created.body.deadlineAt]).toEqual(['queued', null]);
    const finished = await client.awaitStatus(created.body.id, TERMINAL, RUN_MS);
    expect(finished.deadlineAt).toBe(new Date(Date.parse(finished.createdAt) + 120_000).toISOString());
  }, 60_000);

  test('creates a run with a key of idempotency: once for each key, and not without the key', async () => {
    const key = newIdempotencyKey();
    const body = requestOf('quick');
    const first = await client.create(body, { idempotencyKey: key });
    expect([first.status, first.headers.get('Location'), first.headers.get('Retry-After')]).toEqual([202, runPath(first.body.id), '5']);
    expect([first.body.kind, first.body.topic, first.body.params]).toEqual(['massively_parallel', TOPIC, { topic: TOPIC, depth: 'quick', optimizeFor: 'balanced', harness: { type: 'massively_parallel', reportWriterMode: 'default' } }]);

    // The same key with the same body gives the first run, with its date of creation.
    const replay = await client.create(body, { idempotencyKey: key });
    expect([replay.status, replay.body.id, replay.body.createdAt]).toEqual([202, first.body.id, first.body.createdAt]);
    const runs = await client.call('GET', '/v1/research-runs', {}, { limit: 100 });
    expect(runs.body.data.filter((run: { id: string }) => run.id === first.body.id)).toHaveLength(1);

    // The same key with another body gives 409, and the run keeps its first topic.
    const conflict = await client.create({ ...body, topic: `${TOPIC} In Europe?` }, { idempotencyKey: key });
    expect([conflict.status, conflict.body.type, conflict.body.title]).toEqual([409, CONFLICT, 'Conflict']);
    expect((await client.call('GET', runPath(first.body.id))).body.topic).toBe(TOPIC);

    // A request without the key of idempotency gives 400, and the run count does not change.
    const missing = await client.call('POST', '/v1/research-runs', { body, headers: { 'Idempotency-Key': '' } });
    expect([missing.status, missing.body.type]).toEqual([400, 'https://durable-researcher.local/problems/bad_request']);
    const after = await client.call('GET', '/v1/research-runs', {}, { limit: 100 });
    expect(after.body.data).toHaveLength(runs.body.data.length);
  }, 60_000);

  test('follows a run in its stream: a client that goes away and comes back gets each event one time and loses none', async () => {
    const created = await client.create(requestOf('deep'), { idempotencyKey: newIdempotencyKey() });
    followed = created.body.id;
    const createdAt = Date.now();
    // The pages of the events join on the cursor `after`. Each page has at most three events, and each event of a
    // page has an id above the cursor of its page.
    const early = await client.events(followed, 3);
    expect(early.pages.length).toBeGreaterThanOrEqual(1);
    for (const [index, page] of early.pages.entries()) {
      expect(page.status).toBe(200);
      expect(page.body.data.length).toBeLessThanOrEqual(3);
      const after = index === 0 ? 0 : (early.pages[index - 1] as Answer).body.data.at(-1).id;
      expect(page.body.data.every((event: Record<string, any>) => event.id > after)).toBe(true);
    }

    // The client connects at the start of the run. It goes away after some events, and comes back with the id of the
    // last event that it applied. A connection that gave no event moves the cursor to no place.
    let cursor = 0;
    const cursors: number[] = [];
    const endedWhenTheClientLeft: boolean[] = [];
    const first = await openStream(api, followed);
    await first.waitFor((stream) => stream.frames().length >= 2 || stream.closed, 30_000, 'the first events of the run');
    endedWhenTheClientLeft.push(first.closed);
    cursors.push(cursor);
    first.close();
    cursor = lastIdOf(first, cursor);
    // The client goes away again. It comes back with the cursor in the query string, and reads to the end of the run.
    const second = await openStream(api, followed, { 'Last-Event-ID': String(cursor) });
    await second.waitFor((stream) => stream.frames().length >= 1 || stream.closed, 30_000, 'an event after the cursor');
    endedWhenTheClientLeft.push(second.closed);
    cursors.push(cursor);
    second.close();
    cursor = lastIdOf(second, cursor);
    const third = await openStream(api, followed, {}, `?after=${cursor}`);
    cursors.push(cursor);
    await third.waitFor((stream) => stream.closed, RUN_MS, 'the end of the stream');
    const endedIn = Date.now() - createdAt;

    // At least one connection ended by the client while the run was active: that connection resumed a live run.
    expect(endedWhenTheClientLeft.some((ended) => !ended)).toBe(true);
    // Each connection sends the events after its cursor, in their order and each one time.
    const connections = [first, second, third].map((stream) => stream.frames());
    connections.forEach((frames, index) => {
      const ids = frames.map((frame) => frame.id);
      expect(ids).toEqual([...new Set(ids)]);
      expect(ids).toEqual([...ids].sort((left, right) => left - right));
      const cursor = cursors[index] ?? 0;
      expect(ids.every((id) => id > cursor)).toBe(true);
      for (const { event } of frames) api.contract.event(event);
    });
    // No event comes on two connections.
    const seen = new Map<number, Record<string, unknown>>();
    for (const frames of connections) {
      for (const { id, event } of frames) {
        expect(seen.has(id)).toBe(false);
        seen.set(id, event);
      }
    }
    // The pages of the events have each event of the run. Each event that is not `run.stats` is in the stream one
    // time, with the content of its page: none is missing and none is invented. The live stream sends only the last
    // `run.stats` of a batch of 100 milliseconds. The replay after a cursor sends each event.
    const polled = (await client.events(followed, 3)).events;
    for (const event of polled) api.contract.event(event);
    const byId = new Map(polled.map((event: Record<string, any>) => [event.id, event]));
    const isStats = (id: number): boolean => byId.get(id)?.type === 'run.stats';
    const seenIds = [...seen.keys()].sort((left, right) => left - right);
    console.log(`headless: the run ended ${endedIn} ms after the answer of its creation. Its pages have ${polled.length} events, and the three connections gave ${seen.size}.`);
    expect(polled.map((event: Record<string, any>) => event.id).filter((id: number) => !isStats(id)).length).toBeGreaterThan(5);
    expect(seenIds.filter((id) => !isStats(id))).toEqual(polled.map((event: Record<string, any>) => event.id).filter((id: number) => !isStats(id)));
    for (const [id, event] of seen) expect(byId.get(id)).toEqual(event);
    // The last event of the stream is the end of the run.
    expect(lastOf([...seen.values()])).toMatchObject({ type: 'run.terminal', payload: { status: expect.any(String) } });
    expect(lastOf(seenIds)).toBe(lastOf(polled).id);
  }, RUN_MS + 60_000);

  test('returns the persisted report with its verification status', async () => {
    const report = await client.call('GET', `${runPath(followed)}/report`);
    expect(report.status).toBe(200);
    expect(['completed', 'partial']).toContain(report.body.status);
    expect(report.body.id).toBe(followed);
    expect(typeof report.body.report).toBe('string');
    expect(report.body.report.length).toBeGreaterThan(200);
    expect(['verified', 'partial']).toContain(report.body.verificationStatus);
    expect(report.body.links.report).toBe(`${runPath(followed)}/report`);

    const run = await client.call('GET', runPath(followed));
    expect(run.body.status).toBe(report.body.status);
    const polled = (await client.events(followed, 20)).events;
    expect(run.body.eventWatermark).toBe(lastOf(polled).id);
    expect(polled.filter((event) => event.type === 'report.completed')).toHaveLength(1);

    const sources = await client.call('GET', `${runPath(followed)}/sources`);
    expect(sources.status).toBe(200);
    expect(Array.isArray(sources.body.data)).toBe(true);
    expect(sources.body.data.length).toBeGreaterThan(0);
  }, 30_000);

  test('finalizes another run while it researches: the research stops by the request, and a second request changes nothing', async () => {
    // A run of the fixture providers can stop its research by itself in 400 milliseconds. The test starts runs until
    // a request reaches a run that still researches.
    let finalized: { runId: string; answer: Answer } | undefined;
    for (let attempt = 1; finalized === undefined; attempt += 1) {
      expect(attempt).toBeLessThan(7);
      const runId: string = (await client.create(requestOf('deep'), { idempotencyKey: newIdempotencyKey() })).body.id;
      await client.awaitStatus(runId, ['running', ...TERMINAL], RUN_MS);
      const answer = await client.call('POST', `${runPath(runId)}/actions/finalize`);
      expect([answer.status, answer.body.id]).toEqual([200, runId]);
      if (answer.body.status === 'finalizing' && (await client.call('GET', runPath(runId))).body.stopReason === 'user_finalize') finalized = { runId, answer };
      else await client.awaitStatus(runId, TERMINAL, RUN_MS);
    }
    const { runId, answer } = finalized;
    expect(answer.body).toMatchObject({ status: 'finalizing', report: null, verificationStatus: null });

    // The research stopped, and no task of the research delayed the end of the run.
    const ended = await client.awaitStatus(runId, TERMINAL, RUN_MS);
    expect(ended.stopReason).toBe('user_finalize');
    const { events } = await client.events(runId, 20);
    expect(events.filter((event) => event.type === 'run.terminal')).toEqual([lastOf(events)]);
    expect(lastOf(events).payload.status).toBe(ended.status);
    // A report needs meaningful evidence (spec.md §6). The request came before the first card of a finding, or
    // after it: the run has no report, or it has its report.
    const report = await client.call('GET', `${runPath(runId)}/report`);
    if (ended.status === 'failed') {
      expect(lastOf(events).payload.reason).toBe('The research found no meaningful evidence, so there is no report.');
      expect(report.body).toMatchObject({ status: 'failed', report: null, verificationStatus: null });
    } else {
      expect(['completed', 'partial']).toContain(ended.status);
      expect(events.some((event) => event.type === 'report.completed')).toBe(true);
      expect(typeof report.body.report).toBe('string');
      expect(['verified', 'partial']).toContain(report.body.verificationStatus);
    }
    // The action is idempotent: a second request gives the state of the run and changes nothing.
    const again = await client.call('POST', `${runPath(runId)}/actions/finalize`);
    expect(again.body).toEqual(report.body);
    expect((await client.events(runId, 20)).events).toEqual(events);
  }, RUN_MS * 6);

  test('cancels another run: the action is idempotent, and a cancelled run can be deleted', async () => {
    const runId: string = (await client.create(requestOf('quick'), { idempotencyKey: newIdempotencyKey() })).body.id;
    const cancelled = await client.call('POST', `${runPath(runId)}/actions/cancel`);
    expect([cancelled.status, cancelled.body.id, cancelled.body.status]).toEqual([200, runId, 'cancelled']);
    const again = await client.call('POST', `${runPath(runId)}/actions/cancel`);
    expect([again.status, again.body.status, again.body.updatedAt]).toEqual([200, 'cancelled', cancelled.body.updatedAt]);
    const { events } = await client.events(runId, 20);
    expect(lastOf(events)).toMatchObject({ type: 'run.terminal', payload: { status: 'cancelled' } });

    // The caller lists its runs, newest first, in pages that the cursor joins.
    const page = await client.call('GET', '/v1/research-runs', {}, { limit: 2 });
    expect([page.status, page.body.data.length, typeof page.body.nextCursor]).toEqual([200, 2, 'string']);
    const rest = await client.call('GET', '/v1/research-runs', {}, { limit: 2, cursor: page.body.nextCursor });
    expect([rest.status, rest.body.data.length]).toEqual([200, 2]);
    const idsOfPage = (answer: Answer): string[] => answer.body.data.map((run: Record<string, any>) => run.id);
    expect(idsOfPage(page).filter((id) => idsOfPage(rest).includes(id))).toEqual([]);

    // A deleted run is gone: the second request for it gives 404.
    const deleted = await client.call('DELETE', runPath(runId));
    expect([deleted.status, deleted.text]).toEqual([204, '']);
    const gone = await client.call('GET', runPath(runId));
    expect([gone.status, gone.body.type]).toEqual([404, NOT_FOUND]);
  }, 60_000);
});

describe('the offer of the writer mode sota', () => {
  const writerRequest = requestOf('quick', 'sota');
  const REFUSED_DETAIL = 'reportWriterMode "sota" is not available in this deployment. Available modes: default.';
  /** A key of a frontier provider of the test. No output of a process may name it. */
  const FRONTIER_KEY = 'frontier-test-key-that-no-output-must-name';
  /** The end of the line that the API writes when the deployment names a frontier writer that no worker of this build can make. */
  const UNSERVED = 'and this build has no adapter for it. No worker can write with it, so the API offers the default writer only.';

  test('a deployment that copied .env.example to .env offers the default writer only, and refuses the sota mode with the modes that it has', async () => {
    // The environment has no key of the deployment: the API is open. The line of the frontier writer has its placeholder,
    // and the line of the key of its provider is a comment. No worker of this build can write with the mode `sota`.
    const example = exampleEnvironment();
    expect(example).toMatchObject({ FRONTIER_PROVIDER: 'anthropic', FRONTIER_MODEL: '<deployment-selected-model-id>' });
    expect(example.ANTHROPIC_API_KEY).toBeUndefined();
    expect(example.DEEP_SPRINTER_API_KEY).toBeUndefined();
    const plain = await startApi('api-of-the-example', example);
    const anonymous = new Client(plain.origin, plain.contract, '');

    const capabilities = await anonymous.call('GET', '/v1/capabilities', { auth: 'none' });
    expect([capabilities.status, capabilities.body.sotaAvailable, capabilities.body.writerModes]).toEqual([200, false, ['default']]);

    const refused = await anonymous.create(writerRequest, { auth: 'none' });
    expect([refused.status, refused.body.type, refused.body.detail]).toEqual([400, HARNESS_UNAVAILABLE, REFUSED_DETAIL]);
    // The refused request made no run.
    const runs = await anonymous.call('GET', '/v1/research-runs', { auth: 'none' }, { limit: 100 });
    expect(runs.body.data.filter((run: Record<string, any>) => run.params.harness.reportWriterMode === 'sota')).toEqual([]);
    // The placeholder names no model, so the start of the API names no frontier writer.
    await Bun.sleep(200);
    expect(plain.child.stderr()).not.toContain('FRONTIER_MODEL');
    await plain.child.stop();
  }, 180_000);

  /** A deployment that names a frontier writer. No worker of this build has the adapter of its provider: T061 (round m4) adds it. */
  const NAMED: { name: string; variables: Record<string, string>; model: string; provider: string }[] = [
    { name: 'a frontier model and no key for its provider', variables: { FRONTIER_MODEL: 'claude-test-writer' }, model: 'claude-test-writer', provider: 'anthropic' },
    { name: 'a frontier model with the key of its provider', variables: { FRONTIER_MODEL: 'claude-test-writer', ANTHROPIC_API_KEY: FRONTIER_KEY }, model: 'claude-test-writer', provider: 'anthropic' },
    {
      name: 'a frontier model of another provider with its key',
      variables: { FRONTIER_MODEL: 'gpt-test-writer', FRONTIER_PROVIDER: 'openai', OPENAI_API_KEY: FRONTIER_KEY },
      model: 'gpt-test-writer',
      provider: 'openai',
    },
  ];

  for (const [index, { name, variables, model, provider }] of NAMED.entries()) {
    test(`offers the default writer only, and refuses the sota mode, when the deployment has ${name}`, async () => {
      // The API starts without an error. Its start writes one line on its standard error: the line names the writer and
      // its provider, and it names no key. The API offers no writer that a worker of this build cannot make.
      const api = await startApi(`api-with-a-frontier-writer-${index}`, variables);
      const anonymous = new Client(api.origin, api.contract, '');
      const capabilities = await anonymous.call('GET', '/v1/capabilities', { auth: 'none' });
      expect([capabilities.status, capabilities.body.sotaAvailable, capabilities.body.writerModes]).toEqual([200, false, ['default']]);

      const refused = await anonymous.create(writerRequest, { auth: 'none' });
      expect([refused.status, refused.body.type, refused.body.detail]).toEqual([400, HARNESS_UNAVAILABLE, REFUSED_DETAIL]);

      await until(() => (api.child.stderr().includes(UNSERVED) ? true : undefined), START_MS, `the line of the frontier writer on the standard error of the API "${api.child.name}"`);
      const lines = api.child.stderr().split('\n').filter((line) => line.includes(UNSERVED));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toEqual({
        level: 'warn',
        at: expect.any(String),
        message: `FRONTIER_MODEL names the frontier writer "${model}" of the provider "${provider}", ${UNSERVED}`,
        provider,
        model,
      });
      expect(api.child.stdout() + api.child.stderr()).not.toContain(FRONTIER_KEY);

      // The deployment still writes with the default writer: a request for it makes a run. No run has the mode `sota`.
      const created = await anonymous.create(requestOf('quick'), { auth: 'none' });
      expect([created.status, created.body.params.harness.reportWriterMode]).toEqual([202, 'default']);
      expect((await anonymous.call('POST', `${runPath(created.body.id)}/actions/cancel`, { auth: 'none' })).status).toBe(200);
      const runs = await anonymous.call('GET', '/v1/research-runs', { auth: 'none' }, { limit: 100 });
      expect(runs.body.data.filter((run: Record<string, any>) => run.params.harness.reportWriterMode === 'sota')).toEqual([]);
      await api.child.stop();
    }, 180_000);
  }
});

test('each response and each event agreed with the contract that the API publishes', () => {
  const count = (name: 'responses' | 'events'): number => contracts.reduce((sum, contract) => sum + contract.counters[name], 0);
  // The API of the workflow, the API of the example, and the three APIs of the deployments that name a frontier writer.
  expect(contracts).toHaveLength(5);
  expect(count('responses')).toBeGreaterThan(40);
  expect(count('events')).toBeGreaterThan(20);
  // Each operation of the document answered with each status that this workflow uses, and the document describes
  // each of them: 200, the 202 of a creation, the 204 of a deletion, and the four refusals.
  const checked = contracts.flatMap((contract) => contract.checked);
  const RUN = '/v1/research-runs/{id}';
  for (const used of [
    'GET /healthz 200',
    'GET /v1/openapi.json 200',
    'GET /v1/capabilities 200',
    'GET /v1/capabilities 401',
    'GET /v1/research-runs 200',
    'POST /v1/research-runs 202',
    'POST /v1/research-runs 400',
    'POST /v1/research-runs 409',
    `GET ${RUN} 200`,
    `GET ${RUN} 404`,
    `DELETE ${RUN} 204`,
    `GET ${RUN}/sources 200`,
    `GET ${RUN}/events 200`,
    `GET ${RUN}/stream 200`,
    `GET ${RUN}/report 200`,
    `POST ${RUN}/actions/finalize 200`,
    `POST ${RUN}/actions/cancel 200`,
  ]) {
    expect(checked.includes(used)).toBe(true);
  }
  expect(contracts.flatMap((contract) => contract.problems)).toEqual([]);
});
