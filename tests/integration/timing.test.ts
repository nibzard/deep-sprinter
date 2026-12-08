/**
 * The queue of signals and the scheduling of the coordinator in the process of the API (spec.md §4.1). The API starts
 * with its documented entry. A client creates a run: the API puts the first task of the coordinator in the queue of the
 * coordinator, so the research starts with no pass of the reconciler of a worker. A request to finalize wakes the
 * coordinator of the run while a call of a provider is in flight.
 *
 * The worker is in the process of the test, because the documented entry takes no fixture plan that gives no answer.
 * The use cases of that worker read the ledger of the run.
 * Its reconciler and its idle wake have an interval of a minute: each round of a coordinator in this file comes from
 * a signal in the queue of the coordinator.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { DEFAULT_FIXTURE_SET, type FixtureSetInput } from '../../src/providers/index';
import { startWorker, type WorkerHandle } from '../../src/worker/index';
import { Client, newIdempotencyKey } from './support/client';
import { Contract, type OpenApiDocument } from './support/contract';
import { API_ENTRY, API_STARTUP_LINE, type Child, type Database, eventually, openDatabase, SETUP_MS, spawnEntry, started } from './support/processes';

const SUFFIX = 'integration_timing';
/** A question whose plan gives no answer until the time limit of its call ends. Its speculative search finds the evidence of the answerable question. */
const STALL_QUESTION = 'How do fast inference providers change the economics of deep research while a plan gives no answer?';
const KEY = 'timing-test-key-0001';
const TERMINAL = ['completed', 'partial', 'failed', 'cancelled'];
const REQUEST = { topic: STALL_QUESTION, depth: 'quick', harness: { type: 'massively_parallel' } } as const;
const SLOW = { reconcileIntervalMs: 60_000, idleWakeMs: 60_000, callBudgetMs: 8_000 };

function stalledFixtures(): FixtureSetInput {
  const answerable = DEFAULT_FIXTURE_SET.cases.find((item) => item.kind === 'answerable');
  if (answerable === undefined) throw new Error('The default fixture set has no case of the kind "answerable".');
  return {
    ...DEFAULT_FIXTURE_SET,
    name: 'integration-timing-with-a-stalled-plan',
    cases: [
      ...DEFAULT_FIXTURE_SET.cases,
      {
        id: 'stalled-plan',
        kind: 'answerable',
        question: STALL_QUESTION,
        stall: true,
        plan: {
          question: STALL_QUESTION,
          requiredQuestions: [{ id: 'rq-stall', text: STALL_QUESTION, importance: 1 }],
          branches: [{ id: 'b-stall', objective: 'Find how long a stalled plan waits.', requiredQuestionIds: ['rq-stall'], queries: ['stalled plan worker process'] }],
        },
        analyses: [],
        claims: answerable.claims,
        classifications: [],
        judgments: [],
        scores: [],
      },
    ],
  };
}

let db: Database;
let worker: WorkerHandle;
let client: Client;
let contract: Contract;
const children: Child[] = [];

beforeAll(async () => {
  db = await openDatabase(SUFFIX);
  const child = spawnEntry('api', API_ENTRY, db.database.url, { DEEP_SPRINTER_API_KEY: KEY, PORT: '0' });
  children.push(child);
  const origin = await started(child, (output) => API_STARTUP_LINE.exec(output)?.[1], 'the start-up line of the API');
  contract = Contract.of(await (await fetch(`${origin}/v1/openapi.json`)).json() as OpenApiDocument);
  client = new Client(origin, contract, KEY);
  worker = await startWorker({
    mode: 'fixture',
    environment: 'test',
    databaseUrl: db.database.url,
    workerName: 'integration-timing',
    settings: SLOW,
    providers: { fixtures: stalledFixtures() },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
}, SETUP_MS + 120_000);

afterAll(async () => {
  await worker?.close();
  for (const child of children.reverse()) await child.stop();
  await db?.close();
}, 120_000);

describe('the scheduling of the coordinator in the process of the API', () => {
  test('a run that a client creates starts its research in under a second, with no pass of the reconciler', async () => {
    const created = await client.create(REQUEST);
    expect(created.status).toBe(202);
    const answeredAt = Date.now();
    const run = await client.awaitStatus(created.body.id, ['running', ...TERMINAL], 30_000);
    const startedIn = Date.now() - answeredAt;
    console.log(`timing: from the answer of the creation to the status running: ${startedIn} ms`);
    expect(run.status).toBe('running');
    expect(startedIn).toBeLessThan(1_000);
    // The API put the first task of the coordinator in the queue of the coordinator when it made the run.
    const tasks = await worker.store.tasks.list(created.body.id, { limit: 20 });
    expect(tasks.filter((task) => task.taskType === 'research.run')).toHaveLength(1);
    expect(tasks.filter((task) => task.taskType === 'research.plan')[0]).toMatchObject({ attempt: 1 });

    // The run ends here, so that its plan stops.
    const cancelled = await client.call('POST', `/v1/research-runs/${created.body.id}/actions/cancel`);
    expect(cancelled.body.status).toBe('cancelled');
  }, 90_000);

  test('a request to finalize freezes the dossier in under a second while a call of a provider is in flight', async () => {
    const runId: string = (await client.create(REQUEST, { idempotencyKey: newIdempotencyKey() })).body.id;
    const tasks = () => worker.store.tasks.list(runId, { limit: 100 });
    // The plan of the question is in its call, and the call gives no answer.
    const planKey = await eventually(async () => (await tasks()).find((task) => task.taskType === 'research.plan' && task.state === 'running')?.taskKey, 30_000, 'the plan in its call');
    // The speculative search ended. Its evidence went to the ledger before the request of the client.
    await eventually(
      async () => ((await tasks()).some((task) => task.taskType === 'research.branch' && task.input?.speculative === true && task.state === 'succeeded') ? true : undefined),
      30_000,
      'the end of the speculative search',
    );

    // The plan read the evidence of that search. Its call is in flight.
    await eventually(
      async () => ((await worker.store.listProviderAttempts(runId)).some((attempt) => attempt.operation === 'plan') ? true : undefined),
      30_000,
      'the call of the plan',
    );

    const answeredAt = Date.now();
    const answer = await client.call('POST', `/v1/research-runs/${runId}/actions/finalize`);
    expect([answer.status, answer.body.status, answer.body.report]).toEqual([200, 'finalizing', null]);
    let planState = 'none';
    const frozenAt = await eventually(async () => {
      const ledger = (await worker.operations.loadRun(runId)).ledger;
      if (ledger?.dossier == null) return undefined;
      planState = (await worker.store.tasks.get(runId, planKey))?.state ?? 'none';
      return Date.now();
    }, 10_000, 'the freeze of the dossier');
    const frozenIn = frozenAt - answeredAt;
    console.log(`timing: from the answer of the request to finalize to the freeze of the dossier: ${frozenIn} ms`);
    expect(frozenIn).toBeLessThan(1_000);
    // No task ended when the dossier froze: the plan was in its call. The signal of the request started the round,
    // because the idle wake and the reconciler of the worker did not run in that time.
    expect(planState).toBe('running');
    expect((await worker.operations.loadRun(runId)).ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });

    // The run ends with its report from the evidence of the speculative search.
    const ended = await client.awaitStatus(runId, TERMINAL, 180_000);
    expect(ended).toMatchObject({ status: 'partial', stopReason: 'user_finalize' });
    // The client reads the report that the run wrote from the evidence that it had.
    const report = await client.call('GET', `/v1/research-runs/${runId}/report`);
    expect([report.status, report.body.status, typeof report.body.report]).toEqual([200, 'partial', 'string']);
    expect(['verified', 'partial']).toContain(report.body.verificationStatus);
    expect(contract.problems).toEqual([]);
  }, 300_000);
});
