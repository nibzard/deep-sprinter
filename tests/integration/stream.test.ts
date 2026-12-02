/**
 * The event stream through the entry of the API (`bun run dev:api`), on a socket and with no worker. The API process
 * reads the events of its store, and the test writes them as a worker does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deploymentConfiguration } from '../../src/api/configuration';
import { PostgresRunStore } from '../../src/persistence/index';
import { createResearchService, type ResearchOperations, type RunEventPayload } from '../../src/service/index';
import { Client, newIdempotencyKey } from './support/client';
import { Contract, problemsOf, withMember, type OpenApiDocument } from './support/contract';
import { API_ENTRY, API_STARTUP_LINE, type Child, type Database, openDatabase, SETUP_MS, spawnEntry, started } from './support/processes';
import { RawStream } from './support/stream';

const SUFFIX = 'integration_stream';
/** The time for which a stream with no event must stay open. The deployment sends a heartbeat each 5 seconds. */
const IDLE_MS = 25_000;
const TOPIC = 'How do fast inference providers change the economics of deep research?';
const KEY = 'stream-test-key-0001';

let db: Database;
let api: Child;
let client: Client;
let contract: Contract;
/** The operations that a worker calls. The test publishes the events of a run with them. */
let operations: ResearchOperations;
const streams: RawStream[] = [];

const phase = (value: 'discovering' | 'investigating' | 'checking' | 'writing'): RunEventPayload => ({ type: 'run.phase', phase: value });
const idsOf = (stream: RawStream): number[] => stream.frames().map((frame) => frame.id);

/** Opens a stream with the key of the deployment, and checks the head of its response against the contract. */
async function openStream(runId: string, headers: Record<string, string> = {}, query = ''): Promise<RawStream> {
  const path = `/v1/research-runs/${runId}/stream`;
  const stream = await RawStream.open(client.origin, `${path}${query}`, { Authorization: `Bearer ${KEY}`, ...headers });
  streams.push(stream);
  contract.streamHead(path, stream.head().status, stream.head().headers);
  expect(stream.head().status).toBe(200);
  return stream;
}

beforeAll(async () => {
  db = await openDatabase(SUFFIX);
  api = spawnEntry('api', API_ENTRY, db.database.url, { DEEP_SPRINTER_API_KEY: KEY, PORT: '0' });
  const origin = await started(api, (output) => API_STARTUP_LINE.exec(output)?.[1], 'the start-up line of the API');
  // The contract is the document that this API publishes.
  contract = Contract.of((await (await fetch(`${origin}/v1/openapi.json`)).json()) as OpenApiDocument);
  client = new Client(origin, contract, KEY);
  operations = createResearchService({ store: PostgresRunStore.open(db.pool), configuration: deploymentConfiguration({}) });
}, SETUP_MS + 60_000);

afterAll(async () => {
  for (const stream of streams.splice(0)) stream.close();
  await api?.stop();
  await db?.close();
}, 120_000);

describe('the validator of the published contract', () => {
  test('accepts an example of the document and refuses a change of it', () => {
    const shown = contract.document.components.examples.RunStartedPage as { value: Record<string, unknown> };
    const example = shown.value;
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, example)).toEqual([]);
    const page = example.data as Record<string, unknown>[];
    // Each change breaks one rule of `ResearchEvents` or of `ResearchEvent`.
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, withMember(example, ['data', '0', 'id'], 0))).not.toEqual([]);
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, withMember(example, ['data', '0', 'type'], 'run.started!'))).not.toEqual([]);
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, withMember(example, ['data', '0', 'createdAt'], '2026-11-27 18:42:11'))).not.toEqual([]);
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, withMember(example, ['data', '0', 'payload'], { phase: 'discovering' }))).not.toEqual([]);
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, withMember(example, ['data', '0', 'extra'], 1))).toEqual([]);
    delete (page[0] as Record<string, unknown>).runId;
    expect(problemsOf(contract.document, contract.document.components.schemas.ResearchEvents, example)).not.toEqual([]);
  });
});

describe('the event stream through the entry of the API', () => {
  test('refuses a client that sends no key, and answers an unknown run at once', async () => {
    const path = '/v1/research-runs/run_missing/stream';
    const refused = await RawStream.open(client.origin, path);
    streams.push(refused);
    contract.response('GET', path, refused.head().status, refused.head().headers, refused.body());
    expect([refused.head().status, JSON.parse(refused.body()).type]).toEqual([401, 'https://durable-researcher.local/problems/unauthorized']);
    await refused.waitFor((stream) => stream.closed, 5_000, 'the end of the connection');

    const missing = await RawStream.open(client.origin, path, { Authorization: `Bearer ${KEY}` });
    streams.push(missing);
    contract.response('GET', path, missing.head().status, missing.head().headers, missing.body());
    expect([missing.head().status, JSON.parse(missing.body()).type]).toEqual([404, 'https://durable-researcher.local/problems/not_found']);
  }, 30_000);

  test('stays open with no event and a heartbeat in each interval, and sends a new event in under a second', async () => {
    const created = await client.create({ topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' } });
    expect(created.status).toBe(202);
    const runId: string = created.body.id;
    // No worker serves the queue of the coordinator. The run waits in the queue, and it has no event.
    expect((await client.events(runId)).events).toEqual([]);

    const stream = await openStream(runId);
    const opened = Date.now();
    await stream.read(IDLE_MS);
    // `Bun.serve` ends a connection after its idle timeout with no data. Its default is 10 seconds.
    expect(stream.closed).toBe(false);
    expect(Date.now() - opened).toBeGreaterThanOrEqual(IDLE_MS);
    expect(stream.heartbeats()).toBeGreaterThanOrEqual(4);
    expect(stream.frames()).toEqual([]);

    const published = Date.now();
    await operations.publishEvents(runId, [phase('discovering')]);
    await stream.waitFor((candidate) => candidate.frames().length === 1, 5_000, 'the frame of the new event');
    const [frame] = stream.frames();
    contract.event(frame.event);
    expect([frame.id, frame.event.type]).toEqual([1, 'run.phase']);
    expect(frame.at - published).toBeGreaterThanOrEqual(0);
    expect(frame.at - published).toBeLessThan(1_000);

    // The client goes away. It comes back with the id of the last event that it applied.
    stream.close();
    const resumed = await openStream(runId, { 'Last-Event-ID': String(frame.id) });
    await resumed.read(700);
    expect(resumed.frames()).toEqual([]);
    expect(resumed.heartbeats()).toBeGreaterThanOrEqual(1);

    await operations.publishEvents(runId, [phase('investigating'), { type: 'run.stats', activeBranches: 2, sourcesExamined: 3, findings: 1 }]);
    await resumed.waitFor((candidate) => candidate.frames().length === 2, 5_000, 'the two new events');
    expect(idsOf(resumed)).toEqual([2, 3]);
    for (const { event } of resumed.frames()) contract.event(event);

    // The client goes away again. It comes back with the cursor in the query string.
    resumed.close();
    const queried = await openStream(runId, {}, '?after=2');
    await queried.waitFor((candidate) => candidate.frames().length === 1, 5_000, 'the replay after the cursor');
    expect(idsOf(queried)).toEqual([3]);
    await operations.publishEvents(runId, [phase('checking')]);
    await queried.waitFor((candidate) => candidate.frames().length === 2, 5_000, 'the new event after the cursor');
    expect(idsOf(queried)).toEqual([3, 4]);
    for (const { event } of queried.frames()) contract.event(event);

    // Each connection gave each event after its cursor one time: the run has events 1 to 4, and the client read them all.
    const polled = await client.events(runId);
    expect(polled.events.map((event) => event.id)).toEqual([1, 2, 3, 4]);
    const byId = new Map(polled.events.map((event: Record<string, any>) => [event.id, event]));
    for (const { id, event } of [...stream.frames(), ...resumed.frames(), ...queried.frames()]) {
      expect(byId.get(id)).toEqual(event);
      contract.event(event);
    }
    for (const event of polled.events) contract.event(event);

    // The run ends: the last event is `run.terminal`, and then the stream closes.
    const cancelled = await client.call('POST', `/v1/research-runs/${runId}/actions/cancel`);
    expect([cancelled.status, cancelled.body.status]).toEqual([200, 'cancelled']);
    await queried.waitFor((candidate) => candidate.closed, 5_000, 'the end of the stream');
    expect(queried.frames().at(-1)?.event).toMatchObject({ id: 5, type: 'run.terminal', payload: { status: 'cancelled' } });
    contract.event(queried.frames().at(-1)?.event);
    expect(queried.body().endsWith('\n\n')).toBe(true);
    expect((await client.events(runId)).events.map((event) => event.id)).toEqual([1, 2, 3, 4, 5]);
  }, IDLE_MS + 60_000);

  test('closes after the last event of a run that ended before the client came', async () => {
    const created = await client.create({ topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' } }, { idempotencyKey: newIdempotencyKey() });
    const runId: string = created.body.id;
    const cancelled = await client.call('POST', `/v1/research-runs/${runId}/actions/cancel`);
    expect([cancelled.status, cancelled.body.status]).toEqual([200, 'cancelled']);

    const stream = await openStream(runId);
    await stream.waitFor((candidate) => candidate.closed, 5_000, 'the end of the stream');
    expect(stream.frames().map((frame) => [frame.id, frame.event.type])).toEqual([[1, 'run.terminal']]);
    expect(stream.frames()[0].event).toMatchObject({ type: 'run.terminal', payload: { status: 'cancelled' } });
    contract.event(stream.frames()[0].event);
  }, 30_000);

  test('each response and each event agreed with the contract that the API publishes', () => {
    expect(contract.counters.responses).toBeGreaterThan(10);
    expect(contract.counters.events).toBeGreaterThan(10);
    expect(contract.problems).toEqual([]);
  });
});
