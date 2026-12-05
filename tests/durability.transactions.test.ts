import { Absurd, type TaskContext } from 'absurd-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import pg from 'pg';
import { appendBatch, isAssumptionCard, normalizeClaimText, type EvidenceBatch, type EvidenceLedger, type FindingCard } from '../src/research/evidence/index';
import { buildReportArtifact, frameFromDossier, type ReportArtifact, type ReportDraft } from '../src/research/reports/index';
import { isTerminalStatus, type ResearchPlan, type ResearchRun } from '../src/research/runs/index';
import { migrate, PostgresRunStore, PostgresStore } from '../src/persistence/index';
import {
  InMemoryProviderAttemptLedger,
  ProviderError,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  createProviderCaller,
  createRetrievalPolicy,
  createSourceSnapshot,
  reportWritersOf,
  type CallContext,
  type ExtractionResult,
  type FixtureSetInput,
  type ProviderAnswer,
  type ProviderAttemptLedger,
  type ProviderCallSpec,
  type ProviderSend,
  type ProviderStated,
  type ResearchModel,
  type ReservationAmounts,
  type RetrievalPolicy,
  type SearchProvider,
  type SearchResult,
  type TextModel,
  type TextRequest,
} from '../src/providers/index';
import {
  SUPERSEDED_DRAFT,
  createResearchService,
  identityOf,
  type DeploymentConfiguration,
  type DossierFreeze,
  type RecordedEvidence,
  type RecordEvidenceInput,
  type ResearchOperations,
  type ResearchService,
  type RoundDecision,
  type RunCursor,
  type RunEvent,
  type RunEventPayload,
  type StoredTask,
  type TaskIntent,
  type TaskOutcome,
} from '../src/service/index';
import {
  COORDINATOR_QUEUE,
  OPERATIONS_CONFIGURATION,
  WORKER_SETTINGS,
  WORKER_TASK_TYPES,
  coordinatorTaskKey,
  createJobHandler,
  createResearchLoop,
  firstCoordinatorTaskOf,
  jobTaskKey,
  makeProviders,
  startWorker,
  type WorkerHandle,
  type WorkerLog,
  type WorkerProviders,
  type WorkerSettings,
  type WorkerTaskType,
} from '../src/worker/index';
import { spawnTask } from '../src/worker/reconcile';
import { searchBudgetOf } from '../src/worker/search-budget';
import type { JobHandlerDependencies } from '../src/worker/jobs';
import type { TaskParameters } from '../src/worker/pools';
import { createPrivateDatabase, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { registerProcessCleanup, resourcePrefix } from '../spikes/absurd-coordinator/testing/resources';

// The durability rules of spec.md §7.1, §7.3 and §8.2, on a private PostgreSQL database. Each group proves one
// acceptance item of T048:
// A 1  an enqueue that cannot share a transaction with its write goes through a task-intent record and the reconciler
// B 2  application writes are idempotent under a duplicate delivery; attempts, stored responses, idempotency keys
// C 3  concurrent claim upserts give one claim and no lost link
// D 4  a late completion after the freeze changes neither the dossier nor the report
// E 5  one artifact is selected when two completions race
// F 6  no database lock is held across a provider call
// G 7  the public event projection commits with the consolidated evidence
// H 8  no process-local semaphore or promise is needed for correctness across replicas

const ROOT = resolve(import.meta.dir, '..');
const SRC = join(ROOT, 'src');
const SETUP = 180_000;
/** A test that waits for leases and timers of Absurd. */
const SLOW = 90_000;
/** A test that reads and writes the database with no wait for a timer. */
const DATABASE = 30_000;
const OWNER = 'owner_durability';
const PREFIX = resourcePrefix();
const QUESTION = 'How does a durable system write each entry once?';
const LEDGER_CLAIM = 'A durable ledger writes each entry once.';
const OUTBOX_CLAIM = 'An outbox delivers each message once.';
const BRANCH_ID = 'b-durability';
const FIRST_QUERY = 'durabilityledger entry';
/** The key of the advisory lock that a statement trigger of a test takes. The test holds the lock of the session. */
const GATE_LOCK = 2_048_001;

/** Only the two documents and the one case that this file needs. One branch of the plan has two queries. */
const DURABILITY_FIXTURES: FixtureSetInput = {
  version: 1,
  name: 'durability-transactions',
  documents: [
    {
      id: 'durability-ledger',
      url: 'https://fixture.example.org/durability/ledger',
      title: 'A durable ledger',
      keywords: ['durabilityledger', 'entry', 'once'],
      snippet: LEDGER_CLAIM,
      content: `${LEDGER_CLAIM} The ledger and its index change in one transaction.`,
    },
    {
      id: 'durability-outbox',
      url: 'https://fixture.example.org/durability/outbox',
      title: 'An outbox',
      keywords: ['durabilityoutbox', 'message', 'once'],
      snippet: OUTBOX_CLAIM,
      content: `${OUTBOX_CLAIM} A relay sends each message of the outbox.`,
    },
  ],
  cases: [
    {
      id: 'durability-branch',
      kind: 'answerable',
      question: QUESTION,
      plan: {
        question: QUESTION,
        requiredQuestions: [{ id: 'rq-durability', text: QUESTION, importance: 1 }],
        branches: [
          {
            id: BRANCH_ID,
            objective: 'Find how a durable system writes each entry once.',
            requiredQuestionIds: ['rq-durability'],
            queries: [FIRST_QUERY, 'durabilityoutbox message'],
          },
        ],
      },
      analyses: [{ branchId: BRANCH_ID, followUpQueries: [], notes: 'No follow-up query is necessary.' }],
      claims: [
        { text: LEDGER_CLAIM, quote: LEDGER_CLAIM, document: 'durability-ledger' },
        { text: OUTBOX_CLAIM, quote: OUTBOX_CLAIM, document: 'durability-outbox' },
      ],
      classifications: [],
      judgments: [],
      scores: [],
    },
  ],
};

const PLAN = DURABILITY_FIXTURES.cases[0]?.plan as ResearchPlan;

const DEPLOYMENT: DeploymentConfiguration = {
  writerModes: ['default'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: null,
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: {} },
};

/** The reservations of the fixture adapters, as `src/providers/fixture/adapters.ts` states them. */
const RESERVATIONS = {
  search: { costMicroUsd: 1_000, requests: 1 },
  plan: { costMicroUsd: 3_048, requests: 1, inputTokens: 2_000, outputTokens: 2_048 },
  extract_claims: { costMicroUsd: 7_536, requests: 1, inputTokens: 12_000, outputTokens: 1_536 },
} as const;

/** A draft that the report domain accepts. Its sentences that state a claim cite the first source of the dossier. */
const DRAFT_PIECES: readonly string[] = [
  '# How a durable system writes each entry once\n\n',
  '## Executive summary\n\nA durable ledger writes each entry once [S1].\n\n',
  '## Direct answer\n\n',
  'The ledger and its index change in one transaction [S1].\n',
];

const EVIDENCE_TABLES = [
  'evidence_batches',
  'source_snapshots',
  'source_contents',
  'evidence_passages',
  'evidence_candidates',
  'candidate_evidence_links',
  'research_claims',
  'claim_evidence_links',
  'finding_cards',
  'provider_attempts',
  'provider_responses',
  'research_run_events',
] as const;

let database: PrivateDatabase;
let admin: pg.Pool;
let store: PostgresRunStore;
/** The store with the signal of the coordinator: the end of a task commits with its wake event. */
let signalStore: PostgresRunStore;
/** The service without scheduling: a run of this service gets its coordinator from the reconciler of a worker. */
let service: ResearchService & ResearchOperations;
const workers: WorkerHandle[] = [];
let count = 0;
let keys = 0;

interface Log {
  readonly lines: string[];
  readonly log: WorkerLog;
}

beforeAll(async () => {
  registerProcessCleanup(PREFIX);
  database = await createPrivateDatabase({ suffix: 'durability' });
  admin = new pg.Pool({ connectionString: urlOf('durability-test'), max: 12 });
  // A connection that the drop of the database ends gives an error that nobody reads.
  admin.on('error', () => undefined);
  await migrate(admin);
  // The handlers that a test calls without a queue emit the wake event, and a test reads the tables of the queues.
  for (const queue of WORKER_TASK_TYPES) await admin.query('select absurd.create_queue($1::text)', [queue]);
  await admin.query(`create or replace function durability_wait_at_gate() returns trigger language plpgsql as 'begin perform pg_advisory_xact_lock(${GATE_LOCK}); return null; end'`);
  // A trigger of a test refuses an event of a finding card, as a projection that is not available does.
  await admin.query(`create or replace function durability_refuse_card() returns trigger language plpgsql as 'begin raise exception ''durability: the event projection is not available'' using errcode = ''P0001''; end'`);
  store = PostgresRunStore.open(admin);
  signalStore = PostgresRunStore.open(admin, { signalQueue: COORDINATOR_QUEUE });
  service = createResearchService({ store, configuration: DEPLOYMENT });
}, SETUP);

afterEach(async () => {
  // A handler that runs ends before the pools of its process stop.
  const stopped = await Promise.race([Promise.allSettled(workers.splice(0).map((worker) => worker.close())), sleep(20_000).then(() => 'timeout' as const)]);
  if (stopped === 'timeout') throw new Error('A worker of a test did not stop in 20 seconds. A handler is still in flight.');
  // A run that a test left active would get a coordinator from the reconciler of a later test.
  const open: string[] = [];
  let before: RunCursor | undefined;
  for (;;) {
    const page = await store.runs.list({ limit: 100, ...(before === undefined ? {} : { before }) });
    for (const { run } of page.runs) {
      if (!isTerminalStatus(run.status)) {
        await service.cancelRun(OWNER, run.id).catch(() => undefined);
        open.push(run.id);
      }
    }
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  for (const runId of open) await cancelQueued(runId);
  for (const trigger of [
    'drop trigger if exists durability_refuse_card on research_run_events',
    'drop trigger if exists durability_gate_evidence_batches on evidence_batches',
    'drop trigger if exists durability_gate_evidence_ledgers on evidence_ledgers',
    'drop trigger if exists durability_gate_research_runs on research_runs',
    'drop trigger if exists durability_gate_provider_responses on provider_responses',
  ]) {
    await admin.query(trigger);
  }
}, SETUP);

afterAll(async () => {
  await Promise.allSettled(workers.splice(0).map((worker) => worker.close()));
  await Promise.race([admin?.end(), sleep(20_000)]);
  await database?.close();
}, SETUP);

/** A log that keeps each line, so that nothing of a worker goes to the output of the test. */
function captureLog(): Log {
  const lines: string[] = [];
  const write = (level: string) => (message: string, fields?: Readonly<Record<string, unknown>>): void => {
    lines.push(JSON.stringify({ level, message, ...fields }));
  };
  return { lines, log: { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') } };
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The address of the private database, with a name that tells the connections of `name` from the others. */
function urlOf(name: string): string {
  return `${database.url}${database.url.includes('?') ? '&' : '?'}application_name=${name}`;
}

/** Polls until `read` returns a value. */
async function until<T>(read: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${label}`);
    await Bun.sleep(15);
  }
}

/** The value of the promise, or an error after `timeoutMs`. */
function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms: ${label}`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** How a promise ended. The call attaches its handlers at once, so two calls that run at the same time cause no rejection that nobody handles. */
async function settled<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

function valueOf<T>(result: Settled<T>, what: string): T {
  if (result.ok) return result.value;
  throw new Error(`${what} failed: ${textOfError(result.error)}`, { cause: result.error });
}

const textOfError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const pathOf = (error: unknown): unknown => (error as { path?: unknown } | null)?.path;

/** The error that `work` throws, or rejects with. A call that does not fail fails the test. */
async function errorOf(work: () => Promise<unknown> | unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('The call did not fail.');
}

function need<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`The test found no ${what}.`);
  return value;
}

/** A promise that the test opens when it is ready. */
interface Gate {
  readonly promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A provider call that a test holds: `entered` opens when the request is in flight, and `release` ends the call. */
interface Hold {
  readonly entered: Gate;
  readonly release: Gate;
}

const hold = (): Hold => ({ entered: gate(), release: gate() });

const runOf = async (runId: string): Promise<ResearchRun> => need((await store.runs.head(runId))?.run, `run "${runId}"`);

const tasksOf = (runId: string): Promise<StoredTask[]> => store.tasks.list(runId, { limit: 1_000 });

const eventsOf = async (runId: string): Promise<RunEvent[]> => [...(await store.events.listAfter(runId, 0, 1_000))];

/** True when the database has the dossier of the run. The read takes no lock, so a test can call it while a transaction holds the run. */
const frozen = async (runId: string): Promise<boolean> =>
  need((await admin.query<{ stored: boolean }>(`select exists(select 1 from research_artifacts where run_id = $1 and kind = 'dossier') as stored`, [runId])).rows[0], 'read of the dossier').stored;

const ledgerOf = async (runId: string): Promise<EvidenceLedger> => need((await service.loadRun(runId)).ledger, `ledger of run "${runId}"`);

const claimCardsOf = (ledger: EvidenceLedger): EvidenceLedger['cards'] => ledger.cards.filter((card) => !isAssumptionCard(card));

/** The request of a run of `OWNER`, with the values of `patch` in the place of the defaults. */
const requestOf = (patch: Record<string, unknown> = {}) =>
  ({
    topic: QUESTION,
    depth: 'quick',
    harness: { type: 'massively_parallel', researchDeadlineMs: 30_000 },
    idempotencyKey: `durability-test-key-${++keys}`,
    ...patch,
  }) as Parameters<ResearchService['createRun']>[1];

/** Makes a run with a service that has no scheduling, and gives it as the store has it. */
async function newRun(patch: Record<string, unknown> = {}, configuration: DeploymentConfiguration = DEPLOYMENT): Promise<ResearchRun> {
  const created = await createResearchService({ store, configuration }).createRun(OWNER, requestOf(patch));
  return runOf(created.id);
}

/** A service whose dispatch of a task fails, as when no queue is reachable. Its runs keep the intent of their first task. */
function serviceWithoutQueue(): ResearchService & ResearchOperations {
  return createResearchService({
    store,
    configuration: DEPLOYMENT,
    scheduling: {
      firstTask: firstCoordinatorTaskOf,
      dispatch: async () => {
        throw new Error('The queue of the coordinator is not reachable.');
      },
    },
  });
}

/** A context of a provider call that a test makes without a handler. */
function callContext(runId: string, taskId: string): CallContext {
  return { runId, taskId, traceId: randomUUID(), deadlineMs: Date.now() + 60_000, reservationId: randomUUID(), signal: new AbortController().signal };
}

/** The ledger of attempts with the budget of the run, as one worker process gets it. */
const budgeted = () => PostgresStore.open(admin).providerAttempts.budgeted(Date.now);

/** The fixture providers of a process on the ledger with the budget: the default fixtures of this file, or `options`. */
function providersOf(options: { ledger?: ProviderAttemptLedger; textModels?: { research?: TextModel } } = {}): WorkerProviders {
  return makeProviders({
    mode: 'fixture',
    environment: 'test',
    ledger: options.ledger ?? budgeted(),
    now: Date.now,
    fixtures: DURABILITY_FIXTURES,
    ...(options.textModels === undefined ? {} : { textModels: options.textModels }),
  });
}

/** The reservation that the text model of a test states for one call of the writer. */
const WRITER_RESERVATION: Readonly<ReservationAmounts> = { costMicroUsd: 1_000, requests: 1, inputTokens: 16_000, outputTokens: 4_000 };

/**
 * A text model in place of the adapter of a provider. Each call goes through the caller of the providers, as an adapter
 * does: the ledger records its attempt, and the attempt stays pending while a consumer reads the stream. The model makes
 * no call to a network.
 */
function scriptedModel(script: { readonly pieces?: readonly string[]; readonly stream?: () => AsyncGenerator<string, void, void> }): TextModel & { readonly calls: number } {
  const model = {
    provider: 'worker',
    model: 'operations',
    calls: 0,
    streamText: (request: TextRequest, context: CallContext): AsyncGenerator<string, void, void> =>
      createProviderCaller({ ledger: budgeted(), now: Date.now }).stream(
        context,
        { provider: 'worker', operation: 'synthesize', request, reservation: WRITER_RESERVATION },
        async function* (): AsyncGenerator<string, ProviderStated | void, void> {
          model.calls += 1;
          if (script.stream !== undefined) {
            yield* script.stream();
            return;
          }
          for (const piece of script.pieces ?? []) yield piece;
        },
      ),
  };
  return model;
}

/** The retrieval policy of the fixture mode, with `search` in the place of its search adapter. The policy calls that adapter. */
function retrievalWith(search: SearchProvider): RetrievalPolicy {
  const ledger = budgeted();
  return createRetrievalPolicy({
    default: { name: 'fixture', search },
    configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
    ...searchBudgetOf(ledger, { mode: 'fixture', environment: 'test', ledger, now: Date.now }),
    now: Date.now,
  });
}

/** A context of Absurd for a handler that a test calls without a queue. */
function fakeContext(): TaskContext {
  return { taskID: randomUUID(), heartbeat: async (): Promise<void> => undefined } as unknown as TaskContext;
}

const operationNames = (): string[] => Object.getOwnPropertyNames(Object.getPrototypeOf(service) as object).filter((name) => name !== 'constructor');

/** The operations of the service, with a hook that runs before each method. */
function tracedOperations(operations: ResearchOperations, before: (name: string, args: readonly unknown[]) => Promise<void>): ResearchOperations {
  const target = operations as unknown as Record<string, (...args: unknown[]) => unknown>;
  return Object.fromEntries(
    operationNames().map((name) => [
      name,
      async (...args: unknown[]) => {
        await before(name, args);
        return target[name](...args);
      },
    ]),
  ) as unknown as ResearchOperations;
}

type JobType = Exclude<WorkerTaskType, 'research.run'>;

/** Runs one admitted task through the handler of its job, as a worker does, and gives the outcome. */
function perform(run: ResearchRun, task: StoredTask, providers: WorkerProviders, patch: Partial<JobHandlerDependencies> = {}): Promise<TaskOutcome> {
  const handler = createJobHandler(task.taskType as JobType, { operations: service, providers, settings: WORKER_SETTINGS, log: captureLog().log, now: Date.now, ...patch });
  return handler({ runId: run.id, taskKey: task.taskKey, attempt: task.attempt }, fakeContext());
}

const research = createResearchLoop();

/**
 * One round of the loop on the committed state of the run, in one transaction, as the kernel of the coordinator runs
 * it. The round stores what the kernel stores after the decision.
 */
async function roundOf(run: ResearchRun): Promise<{ decision: RoundDecision; run: ResearchRun; tasks: StoredTask[] }> {
  return signalStore.transaction(async (tx) => {
    const view = await tx.runs.lock(run.id);
    const position = await tx.coordinator.get(run.id);
    const operations = createResearchService({ store: tx, configuration: OPERATIONS_CONFIGURATION, identity: identityOf(Date.now) });
    const decision = await research.round({
      run: view.run,
      coordinator: { cursor: position?.cursor ?? 0, wakeGeneration: position?.wakeGeneration ?? 0, deadlineAt: position?.deadlineAt ?? null },
      outcomes: [],
      tasks: await tx.tasks.list(run.id, { limit: 1_000 }),
      operations,
      now: Date.now(),
      researchAttempts: () => tx.listProviderAttempts(run.id),
      admit: async (intent: TaskIntent) => (await tx.tasks.admit(intent)).task,
      cancel: async (taskKey: string) => {
        try {
          await tx.tasks.cancel(run.id, taskKey);
        } catch (error) {
          // A worker started the task: the kernel cancels its task in the queue after the commit.
          if (codeOf(error) !== 'conflict') throw error;
        }
      },
    });
    if (decision.action === 'wait' || decision.action === 'again') {
      const deadlineAt = decision.action === 'wait' && decision.deadlineAt !== undefined ? decision.deadlineAt : position?.deadlineAt ?? null;
      await tx.coordinator.set(run.id, { wakeGeneration: (position?.wakeGeneration ?? 0) + 1, deadlineAt });
    } else {
      if (decision.action === 'fail') {
        await operations.advanceRun(run.id, { to: 'failed', reason: decision.reason, ...(decision.stopReason === undefined ? {} : { stopReason: decision.stopReason }) });
      }
      await tx.coordinator.set(run.id, { status: 'completed' });
    }
    return { decision, run: need((await tx.runs.find(run.id))?.run, `run "${run.id}"`) as ResearchRun, tasks: await tx.tasks.list(run.id, { limit: 1_000 }) };
  });
}

/**
 * Runs the rounds of the loop and the handlers of the jobs that the rounds admit, without a queue. The rounds stop
 * when `stop` returns `true`, or when the run ended.
 */
async function drive(runId: string, providers: WorkerProviders, stop: () => Promise<boolean> = async () => false): Promise<ResearchRun> {
  let run = await runOf(runId);
  for (let round = 0; round < 12 && !isTerminalStatus(run.status) && !(await stop()); round += 1) {
    const state = await roundOf(run);
    expect(state.decision.action).not.toBe('fail');
    run = state.run;
    for (const task of state.tasks) {
      if (task.state !== 'intended' && task.state !== 'queued') continue;
      const outcome = await perform(run, task, providers);
      if (!outcome.ok) throw new Error(`The task "${task.taskKey}" of run "${runId}" ended with ${JSON.stringify(outcome.error)}.`);
    }
    run = await runOf(runId);
  }
  return run;
}

/** A run whose research went through the rounds of the loop up to its frozen dossier. */
async function researchToFreeze(providers: WorkerProviders, patch: Record<string, unknown> = {}, configuration: DeploymentConfiguration = DEPLOYMENT): Promise<ResearchRun> {
  const run = await newRun(patch, configuration);
  await drive(run.id, providers, () => frozen(run.id));
  if (!(await frozen(run.id))) throw new Error(`The dossier of run "${run.id}" did not freeze.`);
  return runOf(run.id);
}

/** The run whose plan task and speculative search ended, with the branch task of its plan admitted and not started. */
async function runWithPlanBranch(providers: WorkerProviders, patch: Record<string, unknown> = {}): Promise<{ run: ResearchRun; task: StoredTask }> {
  const first = await roundOf(await newRun(patch));
  for (const task of first.tasks) {
    if (task.taskType === 'research.plan' || task.input?.speculative === true) {
      const outcome = await perform(first.run, task, providers);
      if (!outcome.ok) throw new Error(`The task "${task.taskKey}" ended with ${JSON.stringify(outcome.error)}.`);
    }
  }
  const second = await roundOf(first.run);
  const task = need(
    second.tasks.find((item) => item.taskType === 'research.branch' && item.input?.branchId === BRANCH_ID && item.state === 'intended'),
    `branch task of the plan in run "${first.run.id}"`,
  );
  return { run: second.run, task };
}

/** A worker in the process of the test. It serves no queue, so a test calls its reconciler and its pools when it wants. */
async function startManualWorker(settings: Partial<WorkerSettings> = {}): Promise<WorkerHandle> {
  const name = `durability-manual-${++count}`;
  const worker = await startWorker({
    mode: 'fixture',
    environment: 'test',
    settings: { reconcileIntervalMs: 3_600_000, poolSize: 8, ...settings },
    queues: [],
    workerName: name,
    databaseUrl: urlOf(name),
    log: captureLog().log,
    providers: { fixtures: DURABILITY_FIXTURES },
  });
  workers.push(worker);
  return worker;
}

interface QueueTask {
  readonly task_id: string;
  readonly idempotency_key: string;
  readonly state: string;
  readonly params: unknown;
}

/** The tasks of Absurd for one run in one queue, by the identifier of the run in their key. */
async function queueTasks(queue: string, runId: string): Promise<QueueTask[]> {
  const result = await admin.query<QueueTask>(`select task_id, idempotency_key, state, params from absurd."t_${queue}" where position($1 in idempotency_key) > 0 order by idempotency_key`, [runId]);
  return result.rows;
}

/** Cancels each task of Absurd of the run that did not end, in the five queues. A later test that serves the queues then gets no task of an earlier test. */
async function cancelQueued(runId: string): Promise<void> {
  for (const queue of WORKER_TASK_TYPES) {
    const open = (await queueTasks(queue, runId)).filter((task) => !['completed', 'failed', 'cancelled'].includes(task.state));
    if (open.length === 0) continue;
    const client = new Absurd({ db: admin, queueName: queue });
    try {
      for (const task of open) await client.cancelTask(task.task_id, queue);
    } finally {
      await client.close();
    }
  }
}

/** The tasks of the run that Absurd did not end, in the five queues. */
async function openInAbsurd(runId: string): Promise<number> {
  let open = 0;
  for (const queue of WORKER_TASK_TYPES) open += (await queueTasks(queue, runId)).filter((task) => !['completed', 'failed', 'cancelled'].includes(task.state)).length;
  return open;
}

/** The wake events of the runs, by generation, in their order. */
async function wakeEventsOf(runId: string): Promise<number[]> {
  const result = await admin.query<{ event_name: string }>(`select event_name from absurd."e_${COORDINATOR_QUEUE}" where event_name like $1`, [`wake:${runId}:%`]);
  return result.rows.map((row) => Number(row.event_name.slice(`wake:${runId}:`.length))).sort((first, second) => first - second);
}

/** The attempts of the providers of one run, in the order in which they started. */
async function attemptsOf(runId: string): Promise<{ provider: string; operation: string; status: string }[]> {
  const result = await admin.query<{ provider: string; operation: string; status: string }>('select provider, operation, status from provider_attempts where run_id = $1 order by start_seq', [runId]);
  return result.rows;
}

/** The rows of each table that belongs to the evidence of the run. */
async function countsOf(runId: string): Promise<Record<string, number>> {
  const result = await admin.query<Record<string, string>>(`select ${EVIDENCE_TABLES.map((table) => `(select count(*) from ${table} t where t.run_id = $1)::int as ${table}`).join(', ')}`, [runId]);
  return Object.fromEntries(Object.entries(result.rows[0] ?? {}).map(([table, rows]) => [table, Number(rows)]));
}

/** What a late write could change: the dossier, the artifacts of the report, the rows of the evidence and the events. */
async function durableStateOf(runId: string): Promise<unknown> {
  const dossier = await admin.query(`select content, xmin::text as xmin from research_artifacts where run_id = $1 and kind = 'dossier'`, [runId]);
  const reports = await admin.query(`select kind, version, id, xmin::text as xmin from research_artifacts where run_id = $1 and kind <> 'dossier' order by kind, version`, [runId]);
  const events = (await eventsOf(runId)).map((event) => [event.seq, event.type] as const);
  return { dossier: dossier.rows, reports: reports.rows, counts: await countsOf(runId), events };
}

/** The versions of the draft and of the report that a run stored. */
async function storedVersionsOf(runId: string): Promise<{ kind: string; version: number }[]> {
  const result = await admin.query<{ kind: string; version: number }>(`select kind, version from research_artifacts where run_id = $1 and kind in ('report', 'report_draft') order by kind, version`, [runId]);
  return result.rows;
}

/** The content of the capture of a source of a test, and the claim that a candidate takes from it. */
const CONTENT = `${LEDGER_CLAIM} The ledger and its index change in one transaction.`;

/** The input of one batch of evidence: one source, one passage of its content, and one candidate claim that the passage supports. */
function batchInput(runId: string, taskKey: string, branchId: string, url: string, passage: string, claim: string = passage): RecordEvidenceInput {
  const site = { provider: 'fixture', operation: 'search' } as const;
  const snapshot = createSourceSnapshot({ runId, url, title: `Source of ${url}`, retrievedAt: '2026-12-04T12:00:00.000Z', provider: 'fixture', captureType: 'search_excerpt', content: passage }, site);
  return {
    taskKey,
    branchId,
    sources: [{ snapshot, content: passage }],
    passages: [{ key: 'p0', sourceId: snapshot.id, text: passage }],
    candidates: [{ key: 'c0', text: claim, kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p0', relation: 'supports' }] }],
  };
}

/** The same batch in the form that a function of the evidence domain takes. */
function batchOf(runId: string, id: string, branchId: string, url: string, passage: string): EvidenceBatch {
  const { taskKey: _taskKey, ...batch } = batchInput(runId, id, branchId, url, passage);
  return { id, runId, ...batch };
}

/** The artifact of a draft of the writer, as `writeReport` builds it from the dossier. */
function artifactOf(draft: ReportDraft, dossier: NonNullable<EvidenceLedger['dossier']>): ReportArtifact {
  const built = buildReportArtifact(draft, frameFromDossier(dossier), { id: `report_${randomUUID()}`, createdAt: new Date().toISOString() });
  if (!built.success) throw new Error(built.error.message);
  return built.value;
}

const draftOf = (runId: string, version: number, text: string): ReportDraft => ({ runId, version, origin: 'writer', completion: 'complete', text });

/**
 * A statement trigger that stops the transaction of a statement at a gate: the statement waits for the advisory lock
 * that the test holds, and its transaction stays open with its locks. `reached` gives the backend that waits.
 */
async function holdStatementsAt(table: 'evidence_batches' | 'evidence_ledgers' | 'research_runs' | 'provider_responses'): Promise<{ reached(): Promise<number>; release(): Promise<void>; end(): Promise<void> }> {
  await admin.query(`create trigger durability_gate_${table} before insert on ${table} for each statement execute function durability_wait_at_gate()`);
  const holder = await admin.connect();
  await holder.query('select pg_advisory_lock($1::bigint)', [GATE_LOCK]);
  return {
    reached: () =>
      until(
        async () => (await admin.query<{ pid: number }>(`select pid from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`)).rows[0]?.pid,
        10_000,
        `the statement that waits at the gate of ${table}`,
      ),
    release: async () => {
      await holder.query('select pg_advisory_unlock($1::bigint)', [GATE_LOCK]);
    },
    end: async () => {
      await holder.query('select pg_advisory_unlock($1::bigint)').catch(() => undefined);
      holder.release();
      await admin.query(`drop trigger if exists durability_gate_${table} on ${table}`);
    },
  };
}

/** The backend that waits for a lock that the backend `pid` holds, directly or behind another backend that waits. */
async function waiterBlockedBy(pid: number): Promise<number> {
  return until(
    async () => (await admin.query<{ pid: number }>(`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and $1::int = any(pg_blocking_pids(pid))`, [pid])).rows[0]?.pid,
    10_000,
    `the transaction that waits for the backend ${pid}`,
  );
}

/**
 * What the database states while a provider call is in flight, read on a connection of its own: each other connection
 * that is not idle, the locks that other connections hold, and whether the row of the run and the lock of its budget
 * are free.
 */
async function probeWhile(runId: string): Promise<{ busy: { pid: number; state: string }[]; locks: number; budget: boolean; row: string }> {
  const probe = await admin.connect();
  try {
    const busy = await probe.query<{ pid: number; state: string }>(
      `select pid, state from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid() and state <> 'idle' order by pid`,
    );
    const locks = await probe.query<{ count: number }>(
      `select count(*)::int as count from pg_locks where database = (select oid from pg_database where datname = current_database()) and pid <> pg_backend_pid()`,
    );
    const budget = await probe.query<{ taken: boolean }>(`select pg_try_advisory_xact_lock(hashtextextended('run-budget:' || $1::text, 0)) as taken`, [runId]);
    const row = await probe.query(`select id from research_runs where id = $1 for no key update nowait`, [runId]).then(
      () => 'free',
      (error: unknown) => String(codeOf(error) ?? error),
    );
    return { busy: busy.rows, locks: need(locks.rows[0], 'count of the locks').count, budget: need(budget.rows[0], 'result of the lock of the budget').taken, row };
  } finally {
    // The statement with `nowait` can end the transaction with an error.
    await probe.query('rollback').catch(() => undefined);
    probe.release();
  }
}

/** The attempts of the run that have no outcome: the calls that are in flight. */
async function pendingAttempts(runId: string): Promise<number> {
  const result = await admin.query<{ count: number }>(`select count(*)::int as count from provider_attempts where run_id = $1 and status = 'pending'`, [runId]);
  return need(result.rows[0], 'count of the pending attempts').count;
}

/** A call of a provider that a test holds in flight. */
interface Flight {
  readonly entered: Promise<void>;
  release(): void;
  readonly done: Promise<TaskOutcome>;
}

/** A call through the caller of the providers: the ledger records the attempt, and the request waits at `held`. */
function heldCall<T>(context: CallContext, spec: ProviderCallSpec, held: Hold, answer: () => ProviderAnswer<T>): Promise<T> {
  const send: ProviderSend<T> = async () => {
    held.entered.open();
    await held.release.promise;
    return answer();
  };
  return createProviderCaller({ ledger: budgeted(), now: Date.now })(context, spec, send);
}

/** The documents whose keyword occurs in the query. A held search adapter of a test answers with them. */
function resultsFor(query: string): SearchResult[] {
  const text = query.toLowerCase();
  return DURABILITY_FIXTURES.documents
    .map((document, index) => ({ document, index, score: document.keywords.filter((keyword) => text.includes(keyword)).length }))
    .filter((entry) => entry.score > 0)
    .sort((first, second) => second.score - first.score || first.index - second.index)
    .map(({ document }) => ({ url: document.url, title: document.title, snippet: document.snippet }));
}

const sourceFilesOf = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sourceFilesOf(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []));

const sourceOf = (file: string): string => readFileSync(file, 'utf8');

describe('the boundary of the transactional enqueue: acceptance item 1', () => {
  test('an Absurd spawn in the transaction of a connection commits or rolls back with the application write, and a repeated key gives the first task', async () => {
    const queue = `${PREFIX}_txspawn`;
    await admin.query('select absurd.create_queue($1::text)', [queue]);
    const seeder = new Absurd({ db: admin });
    const client = await admin.connect();
    const run = await newRun();
    const key = `durability:tx-spawn:${randomUUID()}`;
    const params = { runId: 'run_tx-spawn', attempt: 1 };
    const insertApplicationRow = (): Promise<unknown> =>
      client.query(`insert into research_run_tasks (run_id, owner_id, task_type, task_key, attempt, state) values ($1, $2, 'research.branch', $3, 1, 'intended')`, [run.id, OWNER, key]);
    const inQueue = () => admin.query<{ params: unknown; xmin: string }>(`select params, xmin::text as xmin from absurd."t_${queue}" where idempotency_key = $1`, [key]);
    const inApplication = () => admin.query<{ xmin: string }>(`select xmin::text as xmin from research_run_tasks where run_id = $1 and task_key = $2`, [run.id, key]);
    try {
      const bound = seeder.bindToConnection(client);
      await client.query('begin');
      await bound.spawn('research.branch', params, { queue, idempotencyKey: key });
      await insertApplicationRow();
      await client.query('rollback');
      expect((await inQueue()).rowCount).toBe(0);
      expect((await inApplication()).rowCount).toBe(0);

      await client.query('begin');
      const first = await bound.spawn('research.branch', params, { queue, idempotencyKey: key });
      // A second spawn with the same key ignores its parameters and gives the first task.
      const again = await bound.spawn('research.branch', { runId: 'another-run', attempt: 9 }, { queue, idempotencyKey: key });
      await insertApplicationRow();
      await client.query('commit');
      expect(first.created).toBe(true);
      expect(again).toMatchObject({ created: false, taskID: first.taskID });
      const task = need((await inQueue()).rows[0], 'task in the queue of Absurd');
      expect(task.params).toEqual(params);
      // The two rows come from one transaction of the database.
      expect(task.xmin).toBe(need((await inApplication()).rows[0], 'row of the application').xmin);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
      await seeder.dropQueue(queue);
      await seeder.close();
      await service.deleteRun(OWNER, run.id);
    }
  }, DATABASE);

  test('an enqueue outside the transaction of its write leaves an intent when the dispatch fails, and the reconciler sends it once', async () => {
    // A worker reconciles once when it starts. The worker starts here, so that the pass of the test is the first pass that sees the intent.
    const worker = await startManualWorker();
    const withoutQueue = serviceWithoutQueue();
    const request = requestOf();
    const { id } = await withoutQueue.createRun(OWNER, request);
    const key = coordinatorTaskKey(id, 1);
    // The run and the intent of its first task exist. No queue has the task, because the dispatch failed after the commit.
    expect(await store.tasks.get(id, key)).toMatchObject({ state: 'intended', absurdTaskId: null });
    expect(await queueTasks(COORDINATOR_QUEUE, id)).toEqual([]);
    // A repeated request gives the run of the first request and admits no second record.
    expect((await withoutQueue.createRun(OWNER, request)).id).toBe(id);
    expect((await tasksOf(id)).map((task) => task.taskKey)).toEqual([key]);

    expect(await worker.reconcile()).toMatchObject({ dispatched: 1, coordinators: 0 });
    const record = need(await store.tasks.get(id, key), 'record of the coordinator');
    const [task] = await queueTasks(COORDINATOR_QUEUE, id);
    expect(record).toMatchObject({ state: 'queued', queueName: COORDINATOR_QUEUE, absurdTaskId: need(task, 'task in the queue').task_id });
    // A second pass changes nothing: the Absurd task gets the key of the record, so a repeated spawn gives the first task.
    expect(await worker.reconcile()).toMatchObject({ dispatched: 0, coordinators: 0 });
    expect((await store.tasks.get(id, key))?.updatedAt).toBe(record.updatedAt);
    expect(await queueTasks(COORDINATOR_QUEUE, id)).toHaveLength(1);
  }, SLOW);

  test('two processes that reconcile at the same time give each run one Absurd coordinator task', async () => {
    // The two workers start before the runs exist: their pass at the start sees no intent.
    const [first, second] = await Promise.all([startManualWorker(), startManualWorker()]);
    const withoutQueue = serviceWithoutQueue();
    const runs = await Promise.all(Array.from({ length: 12 }, async () => runOf((await withoutQueue.createRun(OWNER, requestOf())).id)));
    const passes = await Promise.all([first.reconcile(), second.reconcile()]);
    expect(passes.reduce((sum, pass) => sum + pass.dispatched, 0)).toBe(runs.length);
    expect(passes.reduce((sum, pass) => sum + pass.coordinators, 0)).toBe(0);
    for (const run of runs) {
      const records = await tasksOf(run.id);
      const tasks = await queueTasks(COORDINATOR_QUEUE, run.id);
      expect(records).toHaveLength(1);
      expect(tasks).toHaveLength(1);
      expect(records[0]).toMatchObject({ state: 'queued', absurdTaskId: tasks[0]?.task_id });
    }
  }, SLOW);

  test('a crash between the spawn and the record of the dispatch leaves an intent, and the next pass gives the first Absurd task', async () => {
    const worker = await startManualWorker();
    const run = await newRun();
    const { task } = await store.tasks.admit(firstCoordinatorTaskOf(run));
    const spawned = await spawnTask({ pools: worker.pools, settings: WORKER_SETTINGS }, task);
    // The queue has the task. The process ended before it recorded the dispatch.
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'intended', absurdTaskId: null });
    expect((await queueTasks(COORDINATOR_QUEUE, run.id)).map((item) => item.task_id)).toEqual([spawned.absurdTaskId]);
    expect(await worker.reconcile()).toMatchObject({ dispatched: 1, coordinators: 0 });
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'queued', absurdTaskId: spawned.absurdTaskId });
    expect((await queueTasks(COORDINATOR_QUEUE, run.id)).map((item) => item.task_id)).toEqual([spawned.absurdTaskId]);
  }, SLOW);

  test('records that are queued or running do not hide an intent: the reconciler reads the intents in a page of their own', async () => {
    const worker = await startManualWorker();
    const filler = await newRun();
    const { id } = await serviceWithoutQueue().createRun(OWNER, requestOf());
    const key = coordinatorTaskKey(id, 1);
    try {
      await admin.query(
        `insert into research_run_tasks (run_id, owner_id, task_type, task_key, attempt, state, created_at, updated_at)
         select $1, $2, 'research.branch', 'filler:' || n, 1, 'queued', clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 hour'
         from generate_series(1, 500) as n`,
        [filler.id, OWNER],
      );
      // Control: the page of the open records is full of records that wait for no queue, and the new intent is not in it.
      const open = await store.tasks.listOpen({ limit: 500 });
      expect(open).toHaveLength(500);
      expect(open.every((task) => task.runId === filler.id)).toBe(true);
      expect((await store.tasks.listIntended({ limit: 500 })).some((task) => task.runId === id && task.taskKey === key)).toBe(true);

      // The pass also gives the filler run its coordinator: that run is active and has no coordinator task.
      expect(await worker.reconcile()).toMatchObject({ dispatched: 1, coordinators: 1 });
      expect(await store.tasks.get(id, key)).toMatchObject({ state: 'queued', absurdTaskId: expect.any(String) });
      expect(await queueTasks(COORDINATOR_QUEUE, id)).toHaveLength(1);
    } finally {
      await cancelQueued(filler.id);
      await service.deleteRun(OWNER, filler.id);
    }
  }, SLOW);

  test('the product writes no application state outside PostgreSQL, and an enqueue path of the product uses no connection of a transaction', () => {
    const source = sourceFilesOf(SRC);
    expect(source.length).toBeGreaterThan(50);
    // No module of the product writes a file: a file would be application state that no transaction of the database covers.
    const writes = source.filter((file) => /\b(writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|createWriteStream|writeFile\(|appendFile\()/.test(sourceOf(file)));
    expect(writes).toEqual([]);
    // Only the reader of the migrations reads the file system.
    const reads = source.filter((file) => /from ['"]node:fs['"]/.test(sourceOf(file)));
    expect(reads.map((file) => relative(SRC, file))).toEqual(['persistence/runner.ts']);
    // The service and the research domain know neither the driver of the database nor the client of the queue.
    for (const dir of ['service', 'research']) {
      expect(sourceFilesOf(join(SRC, dir)).filter((file) => /from ['"](pg|absurd-sdk)['"]/.test(sourceOf(file)))).toEqual([]);
    }
    // The port of the store gives a use case no connection: its transaction hands out a store, and nothing else.
    const ports = sourceOf(join(SRC, 'service', 'ports.ts'));
    expect(/PoolClient|Queryable|\.query\(|bindToConnection|connection:/.test(ports)).toBe(false);
    // A worker puts a task in a queue outside the transaction that wrote its intent, through the reconciler.
    expect(sourceFilesOf(join(SRC, 'worker')).filter((file) => sourceOf(file).includes('bindToConnection'))).toEqual([]);
    expect(sourceOf(join(SRC, 'worker', 'reconcile.ts'))).toContain('async function spawnTask');
  });
});

describe('idempotent writes under a duplicate delivery: acceptance item 2', () => {
  test('a second delivery of an ended task gives the stored outcome and calls no provider', async () => {
    const providers = providersOf();
    const first = await roundOf(await newRun());
    const plan = need(first.tasks.find((task) => task.taskType === 'research.plan'), 'plan task');
    const outcome = await perform(first.run, plan, providers);
    const record = need(await store.tasks.get(first.run.id, plan.taskKey), 'record of the plan task');
    const before = { attempts: await attemptsOf(first.run.id), counts: await countsOf(first.run.id), events: await eventsOf(first.run.id) };
    expect(record).toMatchObject({ state: 'succeeded', resultSeq: expect.any(Number) });

    // The second delivery has providers that fail when a job calls them.
    const unused = {
      ...providers,
      research: { plan: () => Promise.reject(new Error('called')), extract: () => Promise.reject(new Error('called')), analyze: () => Promise.reject(new Error('called')) },
    } as unknown as WorkerProviders;
    expect(await perform(first.run, plan, unused)).toEqual(outcome);
    expect(await store.tasks.get(first.run.id, plan.taskKey)).toEqual(record);
    expect({ attempts: await attemptsOf(first.run.id), counts: await countsOf(first.run.id), events: await eventsOf(first.run.id) }).toEqual(before);
    // The service gives the ended record to a delivery that starts the task again, and it emits no wake event again.
    expect(await service.startTask(first.run.id, plan.taskKey)).toEqual(record);
    await drive(first.run.id, providers);
  }, DATABASE);

  /** The batches that the task recorded: its mark, and one batch for each of its queries. */
  const batchIdsOf = (ledger: EvidenceLedger, taskKey: string): string[] => ledger.batchIds.filter((id) => id === taskKey || id.startsWith(`${taskKey}:`));

  /** A delivery of the branch task of the plan that ends before the worker records its outcome. `end` states where it ends. */
  async function branchDeliveryThatEndsEarly(run: ResearchRun, task: StoredTask, end: 'the extraction failed' | 'before the claims were recorded'): Promise<{ firstCalls: string[] }> {
    const providers = providersOf();
    const ended = new Error('The worker ended before it recorded the outcome of the task.');
    const operations = tracedOperations(service, async (name, args) => {
      if (end === 'before the claims were recorded' && name === 'recordEvidence' && (args[1] as { part?: string }).part === undefined) throw ended;
      if (name === 'endTask') throw ended;
    });
    let interrupted = providers;
    if (end === 'the extraction failed') {
      // The provider of the extraction fails after it received the request. The attempt is in the ledger.
      const extraction: ResearchModel = {
        ...providers.research,
        extract: (input, context) =>
          createProviderCaller({ ledger: budgeted(), now: Date.now })(context, { provider: 'fixture', operation: 'extract_claims', request: input, reservation: RESERVATIONS.extract_claims }, async () => {
            throw new ProviderError('provider_unavailable', { provider: 'fixture', operation: 'extract_claims', sent: true, message: 'The provider of the extraction is not available.' });
          }) as Promise<ExtractionResult>,
      };
      interrupted = { ...providers, research: extraction };
    }
    const attemptsBefore = (await attemptsOf(run.id)).length;
    expect(await settled(perform(run, task, interrupted, { operations }))).toMatchObject({ ok: false, error: { message: ended.message } });
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'running', completedAt: null });
    const ledger = await ledgerOf(run.id);
    // The two searches of the delivery ended before the task ended. The batches of the speculative search belong to another task.
    expect(batchIdsOf(ledger, task.taskKey).sort()).toEqual([`${task.taskKey}:q0`, `${task.taskKey}:q1`].sort());
    // The delivery made its two searches and the call of the extraction. It made no call of the analysis.
    const firstCalls = (await attemptsOf(run.id)).slice(attemptsBefore).map((attempt) => attempt.operation);
    expect(firstCalls).toEqual(['search', 'search', 'extract_claims']);
    return { firstCalls };
  }

  for (const [end, newCalls] of [
    ['the extraction failed', ['extract_claims', 'analyze']],
    ['before the claims were recorded', ['analyze']],
  ] as const) {
    test(`a delivery that ends when ${end}: the next delivery makes no search again, and the budget refuses a new search but not a stored one`, async () => {
      // The speculative search and the two queries of the branch use the three search requests of the run.
      const { run, task } = await runWithPlanBranch(providersOf(), { harness: { type: 'massively_parallel', researchDeadlineMs: 30_000, maxSearchRequests: 3 } });
      const { firstCalls } = await branchDeliveryThatEndsEarly(run, task, end);
      const providers = providersOf();

      // The budget admits no fourth search. The ledger answers the search that the first delivery made with its stored response.
      const refused = await providers.retrieval.retrieve({ query: 'durabilityledger once' }, callContext(run.id, 'budget:new-query'));
      expect(refused).toMatchObject({ results: [], refusedBy: 'budget' });
      // The times at which the searches of the first delivery ended. A source keeps the time of its first capture in the
      // run, and the speculative search can have captured the same address before the task.
      const firstEnds = (
        await admin.query<{ ended: string }>(
          `select ended_at_ms::text as ended from provider_attempts where run_id = $1 and task_id = $2 and operation = 'search' and status = 'succeeded'`,
          [run.id, task.taskKey],
        )
      ).rows.map((row) => new Date(Number(row.ended)).toISOString());
      expect(firstEnds).toHaveLength(2);
      // The ledger of the attempts after the first delivery. No call that follows adds an attempt before the next delivery.
      const before = await attemptsOf(run.id);
      expect(before.slice(-firstCalls.length).map((attempt) => attempt.operation)).toEqual(firstCalls);
      const sourcesBefore = (await countsOf(run.id)).source_snapshots;
      await sleep(20);
      const replayedAt = Date.now();
      const replay = await providers.retrieval.retrieve({ query: FIRST_QUERY }, callContext(run.id, task.taskKey));
      expect(replay.results.length).toBeGreaterThan(0);
      // The replayed answer states the time at which the attempt of its first delivery ended, and not the time of the replay.
      for (const result of replay.results) {
        expect(firstEnds).toContain(result.retrievedAt);
        expect(Date.parse(result.retrievedAt)).toBeLessThan(replayedAt);
      }
      expect(replay).toMatchObject({ refused: 0, duplicates: 0, attempts: [{ kind: 'first', outcome: 'succeeded', results: 1 }] });
      expect(await attemptsOf(run.id)).toEqual(before);

      // The next delivery makes no search again: its two queries get the stored answers of the first delivery. It makes
      // the calls that did not succeed or did not come.
      const redelivered = await perform(run, task, providers);
      expect(redelivered).toMatchObject({ ok: true, result: { outcome: 'applied', refusedByBudget: 0, accepted: { candidates: 2 } } });
      expect((await attemptsOf(run.id)).slice(before.length).map((attempt) => attempt.operation)).toEqual([...newCalls]);
      const after = await attemptsOf(run.id);
      const ledger = await ledgerOf(run.id);
      expect(batchIdsOf(ledger, task.taskKey).sort()).toEqual([task.taskKey, `${task.taskKey}:q0`, `${task.taskKey}:q1`].sort());
      // The mark of the task states two candidates. The speculative search stated two candidates before it, and the two
      // deliveries of the task added no candidate twice.
      expect(ledger.candidates.filter((candidate) => candidate.batchId === task.taskKey)).toHaveLength(2);
      expect(ledger.candidates).toHaveLength(4);
      // The sources of the run are those of the first delivery: the replayed searches added none.
      expect((await countsOf(run.id)).source_snapshots).toBe(sourcesBefore);

      // The record ended. A third delivery gives the stored outcome and makes no call.
      const ended = need(await store.tasks.get(run.id, task.taskKey), 'record of the branch task');
      expect(await perform(run, task, providers)).toEqual(redelivered);
      expect(await attemptsOf(run.id)).toEqual(after);
      expect(await store.tasks.get(run.id, task.taskKey)).toEqual(ended);
      await drive(run.id, providers);
    }, SLOW);
  }

  test('the ledger of PostgreSQL keeps the first answer of a request of a task, and it keeps no answer of a failed call', async () => {
    const run = await newRun();
    const ledger = PostgresStore.open(admin).providerAttempts;
    const caller = createProviderCaller({ ledger, now: Date.now });
    const spec: ProviderCallSpec = { provider: 'fixture', operation: 'extract_claims', request: { question: 'q', objective: 'o' }, reservation: RESERVATIONS.extract_claims };
    let sent = 0;
    const send: ProviderSend<{ claims: string[] }> = async () => {
      sent += 1;
      return { value: { claims: [`claim of call ${sent}`] }, usage: { inputTokens: 10, outputTokens: 2 }, estimatedCostMicroUsd: 7 };
    };
    const first = await caller(callContext(run.id, 'task-a'), spec, send);
    // The same request in the same task, with another trace, another reservation and another order of the members of the request.
    expect(await caller(callContext(run.id, 'task-a'), { ...spec, request: { objective: 'o', question: 'q' } }, send)).toEqual(first);
    expect(sent).toBe(1);
    // Another task has its own call.
    expect(await caller(callContext(run.id, 'task-b'), spec, send)).toEqual({ claims: ['claim of call 2'] });
    expect(sent).toBe(2);

    // A failed call stores nothing that a repeated delivery can use.
    const failing: ProviderCallSpec = { provider: 'fixture', operation: 'plan', request: 'a request that fails', reservation: RESERVATIONS.plan };
    const fail = async (): Promise<ProviderAnswer<never>> => {
      throw new ProviderError('provider_unavailable', { provider: 'fixture', operation: 'plan', sent: true, message: 'The provider of the plan is not available.' });
    };
    expect(codeOf(await errorOf(() => caller(callContext(run.id, 'task-a'), failing, fail)))).toBe('provider_unavailable');
    expect(codeOf(await errorOf(() => caller(callContext(run.id, 'task-a'), failing, fail)))).toBe('provider_unavailable');
    expect(await ledger.findResponse({ runId: run.id, taskId: 'task-a', ...failing })).toBeNull();

    // An answer that is not a value of JSON settles its attempt, and the ledger keeps no copy of it.
    const dated: ProviderCallSpec = { provider: 'fixture', operation: 'analyze', request: 'a dated answer', reservation: RESERVATIONS.plan };
    await caller(callContext(run.id, 'task-a'), dated, async () => ({ value: { at: new Date(0) } }));
    expect(await ledger.findResponse({ runId: run.id, taskId: 'task-a', ...dated })).toBeNull();

    // The stored answer names the attempt that made it and the time at which that attempt ended.
    const attempts = await ledger.listAttempts(run.id);
    const made = need(attempts.find((attempt) => attempt.taskId === 'task-a' && attempt.operation === 'extract_claims'), 'attempt of the first call');
    const stored = need(await ledger.findResponse<{ claims: string[] }>({ runId: run.id, taskId: 'task-a', ...spec }), 'stored answer');
    expect(stored).toEqual({ attemptId: made.id, answeredAtMs: need(made.endedAtMs, 'end of the first call'), value: first });
    expect(attempts.map((attempt) => attempt.status)).toEqual(['succeeded', 'succeeded', 'failed', 'failed', 'succeeded']);

    // The answers end with the run.
    expect((await admin.query('select count(*)::int as count from provider_responses where run_id = $1', [run.id])).rows[0]).toEqual({ count: 2 });
    await service.deleteRun(OWNER, run.id);
    expect((await admin.query('select count(*)::int as count from provider_responses where run_id = $1', [run.id])).rows[0]).toEqual({ count: 0 });
  }, DATABASE);

  test('without a ledger that keeps answers, a repeated delivery sends the same idempotency key to the provider', async () => {
    const run = await newRun();
    // A ledger of an older store: it has no `findResponse`.
    const memory = new InMemoryProviderAttemptLedger();
    const ledger: ProviderAttemptLedger = Object.assign(Object.create(memory), { findResponse: undefined });
    const caller = createProviderCaller({ ledger, now: Date.now });
    const executed: string[] = [];
    const seen: string[] = [];
    // The provider executes a request once for each idempotency key, as a provider that documents the key does.
    const send: ProviderSend<string> = async (_signal, identity) => {
      const key = identity?.idempotencyKey ?? 'no key';
      seen.push(key);
      if (!executed.includes(key)) executed.push(key);
      return { value: key };
    };
    const spec: ProviderCallSpec = { provider: 'fixture', operation: 'plan', request: { question: 'q' }, reservation: RESERVATIONS.plan };
    const first = await caller(callContext(run.id, 'task'), spec, send);
    const second = await caller(callContext(run.id, 'task'), spec, send);
    expect(second).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toEqual([first, first]);
    // The ledger records the two attempts, and the provider executed the request once.
    expect(await ledger.listAttempts(run.id)).toHaveLength(2);
    expect(executed).toEqual([first]);
    // Another request is another logical call, and a call that states no request has no key.
    const other = await caller(callContext(run.id, 'task'), { ...spec, request: { question: 'another question' } }, send);
    expect(other).toMatch(/^[0-9a-f]{64}$/);
    expect(other).not.toBe(first);
    expect(await caller(callContext(run.id, 'task'), { provider: 'fixture', operation: 'plan', reservation: RESERVATIONS.plan }, send)).toBe('no key');
    expect(executed).toEqual([first, other, 'no key']);
  }, DATABASE);
});

/** A date and time of ISO 8601, as one value that a comparison of two reports can ignore. */
const withoutTimes = (text: string): string => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/g, '<time>');

/** An input of a branch task that a test admits by hand. */
const branchInputOf = (objective: string, queries: readonly string[]): Record<string, unknown> => ({
  branchId: 'b-late',
  objective,
  queries: [...queries],
  round: 1,
  requiredQuestionIds: ['rq-durability'],
});

/**
 * Holds the row of the run and starts each call of `starts`. The calls wait for the row at the same time, and each one
 * reads the state that the call before it committed. The result states how each call ended.
 */
async function raceOnRow<T>(runId: string, starts: readonly (() => Promise<T>)[]): Promise<Settled<T>[]> {
  const holder = await admin.connect();
  try {
    const pid = need((await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0], 'backend of the test').pid;
    await holder.query('begin');
    await holder.query('select id from research_runs where id = $1 for update', [runId]);
    const calls = starts.map((start) => settled(start()));
    await until(
      async () => {
        const waiting = await admin.query<{ count: number }>(`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> $1`, [pid]);
        return need(waiting.rows[0], 'count of the calls that wait').count === starts.length ? true : undefined;
      },
      10_000,
      `the ${starts.length} calls that wait for the row of the run`,
    );
    await holder.query('rollback');
    return await Promise.all(calls);
  } finally {
    await holder.query('rollback').catch(() => undefined);
    holder.release();
  }
}

/** Waits until the run ended, no record of its tasks is open, and Absurd ended each task of the run. */
async function waitTerminal(runId: string): Promise<ResearchRun> {
  return until(async () => {
    const run = await runOf(runId);
    if (!isTerminalStatus(run.status)) return undefined;
    const open = (await tasksOf(runId)).some((task) => ['intended', 'queued', 'running'].includes(task.state));
    return open || (await openInAbsurd(runId)) > 0 ? undefined : run;
  }, 90_000, `the end of run ${runId}`);
}

describe('concurrent claims: acceptance item 3', () => {
  test('six branches that state one claim and write at the same time give one claim that keeps each link to its evidence', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await service.setPlan(run.id, { plan: PLAN });
    // The case and the spaces of the six texts differ, and each branch cites a source of its own.
    const variants = [
      'A durable ledger writes each entry once.',
      'a durable ledger writes each entry once.',
      'A durable ledger writes each  entry once.',
      'A DURABLE LEDGER WRITES EACH ENTRY ONCE.',
      'A durable Ledger writes each entry Once.',
      'a Durable ledger  writes each entry once.',
    ];
    const batches = await raceOnRow(
      run.id,
      variants.map((text, index) => () => service.recordEvidence(run.id, batchInput(run.id, `concurrent:${index}:1`, `b-${index}`, `https://fixture.example.org/durability/source-${index}`, CONTENT, text))),
    );
    for (const batch of batches) expect(valueOf(batch, 'recordEvidence')).toMatchObject({ outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 } });
    expect([...(await ledgerOf(run.id)).batchIds].sort()).toEqual(variants.map((_, index) => `concurrent:${index}:1`).sort());

    // Six consolidations start at the same time. The row of the run runs them one at a time: the first writes the claim,
    // and each other one reads the ledger that is no longer pending and changes nothing.
    const consolidations = await raceOnRow(run.id, variants.map(() => () => service.consolidateEvidence(run.id)));
    const changed = consolidations.filter((result) => result.ok && result.value.changed);
    expect(changed).toHaveLength(1);
    for (const result of consolidations) {
      if (result !== changed[0]) expect(valueOf(result, 'consolidateEvidence')).toMatchObject({ changed: false, events: [] });
    }
    const ledger = await ledgerOf(run.id);
    // One canonical claim. It names each branch, and a passage of each of the six sources supports it.
    expect(ledger.claims).toHaveLength(1);
    const claim = need(ledger.claims[0], 'claim of the ledger');
    expect(claim.version).toBe(1);
    expect(normalizeClaimText(claim.text)).toBe(normalizeClaimText(LEDGER_CLAIM));
    expect([...claim.branchIds].sort()).toEqual(variants.map((_, index) => `b-${index}`).sort());
    expect(claim.status).toBe('supported');
    const links = ledger.links.filter((link) => link.claimId === claim.id && link.relation === 'supports');
    const passages = new Set(links.map((link) => link.passageId));
    expect(links).toHaveLength(variants.length);
    expect(passages.size).toBe(variants.length);
    const sources = new Set([...passages].map((id) => need(ledger.passages.find((passage) => passage.id === id), 'passage of a link').sourceId));
    expect(sources.size).toBe(variants.length);
    expect([...sources].every((id) => ledger.sources.some((source) => source.id === id))).toBe(true);
    expect(ledger.candidates).toHaveLength(variants.length);
    expect(claimCardsOf(ledger)).toHaveLength(1);
    expect((await eventsOf(run.id)).filter((event) => event.type === 'finding.upserted')).toHaveLength(1);
    expect(await countsOf(run.id)).toMatchObject({
      research_claims: 1,
      claim_evidence_links: 6,
      evidence_candidates: 6,
      evidence_passages: 6,
      source_snapshots: 6,
      source_contents: 6,
      finding_cards: 1,
    });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('control: a copy of the ledger that a later batch did not reach cannot replace the stored records', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await service.recordEvidence(run.id, batchInput(run.id, 'stale:1', 'b-first', 'https://fixture.example.org/durability/stale-1', CONTENT));
    // The copy is read before the second batch commits.
    const copy = await ledgerOf(run.id);
    await service.recordEvidence(run.id, batchInput(run.id, 'stale:2', 'b-second', 'https://fixture.example.org/durability/stale-2', OUTBOX_CLAIM));
    const stored = await ledgerOf(run.id);
    expect(stored.batchIds).toEqual(['stale:1', 'stale:2']);
    // A writer that works on the copy loses the second batch. The store refuses to write that result.
    const extended = appendBatch(copy, batchOf(run.id, 'stale:3', 'b-third', 'https://fixture.example.org/durability/stale-3', OUTBOX_CLAIM));
    if (!extended.success) throw new Error(extended.error.message);
    expect(extended.ledger.batchIds).toEqual(['stale:1', 'stale:3']);
    expect(codeOf(await errorOf(() => store.evidence.saveLedger(extended.ledger)))).toBe('conflict');
    expect(await ledgerOf(run.id)).toEqual(stored);

    // A batch that stores no source, no passage and no candidate adds its identifier only. A copy that lost that batch
    // passes the checks of the sources, of the passages and of the candidate claims. The check of the batches refuses it.
    const empty = appendBatch(stored, { id: 'stale:empty', runId: run.id, branchId: 'b-empty', sources: [], passages: [], candidates: [] });
    if (!empty.success) throw new Error(empty.error.message);
    await store.evidence.saveLedger(empty.ledger);
    const withEmpty = await ledgerOf(run.id);
    expect(withEmpty.batchIds).toEqual(['stale:1', 'stale:2', 'stale:empty']);
    expect(withEmpty.sources).toEqual(stored.sources);
    expect(withEmpty.passages).toEqual(stored.passages);
    expect(withEmpty.candidates).toEqual(stored.candidates);
    const lostEmpty = { ...withEmpty, batchIds: withEmpty.batchIds.slice(0, 2) };
    expect(codeOf(await errorOf(() => store.evidence.saveLedger(lostEmpty)))).toBe('conflict');
    expect(await ledgerOf(run.id)).toEqual(withEmpty);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

describe('the freeze of the dossier: acceptance item 4', () => {
  test('after the freeze, a batch, a verdict, a plan, a consolidation, a changed ledger and a second freeze change nothing', async () => {
    const run = await researchToFreeze(providersOf());
    expect(run.status).toBe('synthesizing');
    const before = await durableStateOf(run.id);
    expect(codeOf(await errorOf(() => service.recordEvidence(run.id, batchInput(run.id, 'late:1', 'b-late', 'https://fixture.example.org/durability/late-1', OUTBOX_CLAIM))))).toBe('dossier_frozen');
    expect(codeOf(await errorOf(() => service.recordVerdicts(run.id, { taskKey: 'late:verdicts', verdicts: [] })))).toBe('dossier_frozen');
    expect(codeOf(await errorOf(() => service.setPlan(run.id, { plan: { ...PLAN, assumptions: [{ id: 'as-late', text: 'A late assumption that no source states.' }] } })))).toBe('dossier_frozen');
    expect(await service.consolidateEvidence(run.id)).toMatchObject({ changed: false, events: [] });
    const frozenLedger = await ledgerOf(run.id);
    const dossier = need(frozenLedger.dossier, 'dossier');
    // A copy with another dossier cannot replace the dossier of the first freeze.
    expect(codeOf(await errorOf(() => store.evidence.saveLedger({ ...frozenLedger, dossier: { ...dossier, claims: [] } })))).toBe('conflict');
    // A copy that changed another part names the same dossier and the same batches. The store writes nothing.
    await store.evidence.saveLedger({ ...frozenLedger, claims: [] });
    expect(await service.freezeDossier(run.id, { stopReason: 'user_finalize' })).toMatchObject({ frozen: false });
    expect(await durableStateOf(run.id)).toEqual(before);
    await drive(run.id, providersOf());
  }, SLOW);

  test('a batch that has the row of the run makes the freeze wait, and the dossier has the evidence of that batch', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await service.setPlan(run.id, { plan: PLAN });
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const gate = await holdStatementsAt('evidence_batches');
    let batch: Promise<Settled<RecordedEvidence>> | undefined;
    let freezing: Promise<Settled<DossierFreeze>> | undefined;
    try {
      batch = settled(service.recordEvidence(run.id, batchInput(run.id, 'held:1', 'b-held', 'https://fixture.example.org/durability/held-1', CONTENT)));
      const pid = await gate.reached();
      freezing = settled(service.freezeDossier(run.id, { stopReason: 'user_finalize' }));
      // The database names the connection of the batch as the one that stops the freeze.
      expect(await waiterBlockedBy(pid)).not.toBe(pid);
      expect(await frozen(run.id)).toBe(false);
      gate.release();
    } finally {
      await gate.end();
    }
    expect(valueOf(await need(batch, 'result of the batch'), 'recordEvidence')).toMatchObject({ outcome: 'applied' });
    expect(valueOf(await need(freezing, 'result of the freeze'), 'freezeDossier')).toMatchObject({ frozen: true });
    const ledger = await ledgerOf(run.id);
    expect(ledger.batchIds).toEqual(['held:1']);
    expect(need(ledger.dossier, 'dossier').claims.map((claim) => normalizeClaimText(claim.text))).toEqual([normalizeClaimText(CONTENT)]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a freeze that has the row of the run makes a late batch wait, and the database refuses the batch after the commit', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await service.setPlan(run.id, { plan: PLAN });
    await service.recordEvidence(run.id, batchInput(run.id, 'first:1', 'b-first', 'https://fixture.example.org/durability/first-1', CONTENT));
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const gate = await holdStatementsAt('evidence_ledgers');
    let late: Promise<Settled<RecordedEvidence>> | undefined;
    let freezing: Promise<Settled<DossierFreeze>> | undefined;
    try {
      freezing = settled(service.freezeDossier(run.id, { stopReason: 'user_finalize' }));
      const pid = await gate.reached();
      late = settled(service.recordEvidence(run.id, batchInput(run.id, 'late:1', 'b-late', 'https://fixture.example.org/durability/late-1', OUTBOX_CLAIM)));
      // The freeze did not commit. The batch waits for it, and it reads the frozen ledger only after that commit.
      expect(await waiterBlockedBy(pid)).not.toBe(pid);
      gate.release();
    } finally {
      await gate.end();
    }
    expect(valueOf(await need(freezing, 'result of the freeze'), 'freezeDossier')).toMatchObject({ frozen: true });
    const refused = await need(late, 'result of the late batch');
    if (refused.ok) throw new Error('The ledger applied the late batch after the freeze.');
    expect(codeOf(refused.error)).toBe('dossier_frozen');
    const ledger = await ledgerOf(run.id);
    expect(ledger.batchIds).toEqual(['first:1']);
    expect(need(ledger.dossier, 'dossier').claims).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch task that a worker delivers after the freeze ends with the outcome `late` and changes nothing', async () => {
    const providers = providersOf();
    const run = await researchToFreeze(providers);
    const before = await durableStateOf(run.id);
    const attempts = (await attemptsOf(run.id)).length;
    const { task } = await store.tasks.admit({
      runId: run.id,
      taskType: 'research.branch',
      taskKey: jobTaskKey('research.branch', run.id, 'a branch that comes after the freeze', 1),
      attempt: 1,
      input: branchInputOf('Find the evidence that comes after the freeze.', [FIRST_QUERY]),
    });
    expect(await perform(run, task, providers)).toMatchObject({ ok: true, result: { outcome: 'late', sources: 0 } });
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'succeeded', result: { outcome: 'late' } });
    // The delivery made no provider call and wrote no evidence and no event.
    expect((await attemptsOf(run.id)).length).toBe(attempts);
    expect(await durableStateOf(run.id)).toEqual(before);
    await drive(run.id, providers);
  }, SLOW);

  test('a branch whose search is in flight when the dossier freezes records nothing after the freeze', async () => {
    const providers = providersOf();
    const { run, task } = await runWithPlanBranch(providers);
    const answered = gate();
    const resume = gate();
    const policy = providers.retrieval;
    // The search of the first query answers, and the job of the branch gets the answer when the test opens the gate.
    const holding: WorkerProviders = {
      ...providers,
      retrieval: {
        ...policy,
        retrieve: async (request, context) => {
          const outcome = await policy.retrieve(request, context);
          if (request.query === FIRST_QUERY) {
            answered.open();
            await resume.promise;
          }
          return outcome;
        },
      },
    };
    const delivery = settled(perform(run, task, holding));
    let atFreeze: unknown;
    try {
      await within(answered.promise, 10_000, 'the answer of the first query');
      // The second query ended while the run was in research, and its batch is in the ledger.
      await until(async () => ((await ledgerOf(run.id)).batchIds.includes(`${task.taskKey}:q1`) ? true : undefined), 10_000, 'the batch of the second query');
      await service.stopResearch(run.id, { reason: 'user_finalize' });
      expect(await service.freezeDossier(run.id, { stopReason: 'user_finalize' })).toMatchObject({ frozen: true });
      atFreeze = await durableStateOf(run.id);
    } finally {
      // A gate that stays closed would stop the handler for the tests that follow.
      resume.open();
    }
    expect(valueOf(await delivery, 'the delivery of the branch')).toMatchObject({ ok: true, result: { outcome: 'late', notes: 'The research of the run stopped before the task ended.' } });
    const ledger = await ledgerOf(run.id);
    expect(ledger.batchIds).not.toContain(`${task.taskKey}:q0`);
    expect(ledger.batchIds).not.toContain(task.taskKey);
    expect(await durableStateOf(run.id)).toEqual(atFreeze);
    await service.cancelRun(OWNER, run.id);
  }, SLOW);

  test('a report task that a worker delivers after the client cancelled the run ends with `run_terminal` and stores no report', async () => {
    const providers = providersOf();
    const run = await researchToFreeze(providers);
    const taskKey = jobTaskKey('research.synthesize', run.id, { version: 1 }, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey, attempt: 1, input: { version: 1 } });
    // A queue had the task before the client cancelled the run.
    const task = await store.tasks.markDispatched(run.id, taskKey, { queueName: 'research.synthesize', absurdTaskId: 'task_that_comes_late' });
    await service.cancelRun(OWNER, run.id);
    const before = await durableStateOf(run.id);
    expect(await perform(run, task, providers)).toEqual({ ok: false, error: { code: 'run_terminal' } });
    expect(await store.tasks.get(run.id, taskKey)).toMatchObject({ state: 'failed', error: { code: 'run_terminal' } });
    expect(await storedVersionsOf(run.id)).toEqual([]);
    expect(await durableStateOf(run.id)).toEqual(before);
  }, SLOW);

  test('two runs with the same evidence get the same report, also when a branch task of one of them ends after its freeze', async () => {
    const providers = providersOf();
    const clean = await researchToFreeze(providers);
    const late = await researchToFreeze(providers);
    const { task } = await store.tasks.admit({
      runId: late.id,
      taskType: 'research.branch',
      taskKey: jobTaskKey('research.branch', late.id, 'a branch that comes after the freeze', 1),
      attempt: 1,
      input: branchInputOf('Find the evidence that comes after the freeze.', [FIRST_QUERY, 'durabilityoutbox message']),
    });
    expect(await perform(late, task, providers)).toMatchObject({ ok: true, result: { outcome: 'late' } });
    const [first, second] = await Promise.all([drive(clean.id, providers), drive(late.id, providers)]);
    expect(isTerminalStatus(first.status) && isTerminalStatus(second.status)).toBe(true);
    expect(second.status).not.toBe('failed');
    expect(second.status).toBe(first.status);
    const [cleanRun, lateRun] = [await service.loadRun(clean.id), await service.loadRun(late.id)];
    // The dossier of a run names the run and the times of its captures. Without them, the two dossiers are the same: the
    // late branch task of the second run changed none of its claims, its passages or its cards.
    const dossierOf = (loaded: Awaited<ReturnType<ResearchOperations['loadRun']>>, runId: string): string =>
      withoutTimes(JSON.stringify(need(loaded.ledger?.dossier, 'dossier'))).replaceAll(runId, '<run>');
    expect(dossierOf(lateRun, late.id)).toBe(dossierOf(cleanRun, clean.id));
    expect(withoutTimes(need(lateRun.report, 'report of the run with late work').markdown)).toBe(withoutTimes(need(cleanRun.report, 'report of the clean run').markdown));
  }, SLOW);
});

describe('the selection of the report: acceptance item 5', () => {
  // The race of two handlers of the synthesis that a redelivery starts is in `tests/coordinator.test.ts`. These tests
  // race the writes of the service that the handlers make.
  test('two completions of one task record that end at the same time give one sequence number and one wake event', async () => {
    const signaling = createResearchService({ store: signalStore, configuration: DEPLOYMENT });
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const taskKey = jobTaskKey('research.branch', run.id, 'the race of two completions', 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1, input: branchInputOf('Find which completion the record keeps.', [FIRST_QUERY]) });
    await signaling.startTask(run.id, taskKey);
    const first: TaskOutcome = { ok: true, result: { completion: 'first' } };
    const second: TaskOutcome = { ok: true, result: { completion: 'second' } };
    const ended = await raceOnRow(run.id, [() => signaling.endTask(run.id, taskKey, first), () => signaling.endTask(run.id, taskKey, second)]);
    expect(ended.filter((item) => item.ok)).toHaveLength(1);
    expect(codeOf(need(ended.find((item) => !item.ok), 'the refused completion').error)).toBe('conflict');
    // The record keeps the result of the completion that the database served first.
    const record = need(await store.tasks.get(run.id, taskKey), 'record of the task');
    const winner = need(ended.find((item) => item.ok), 'the accepted completion');
    expect(record).toMatchObject({ state: 'succeeded', resultSeq: 1, result: ended[0] === winner ? first.result : second.result });
    expect((await admin.query<{ result_seq: string }>('select result_seq::text as result_seq from research_runs where id = $1', [run.id])).rows[0]).toEqual({ result_seq: '1' });
    // One completion wakes the coordinator once.
    expect(await wakeEventsOf(run.id)).toEqual([0]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('two reports of one version that store at the same time give one artifact and one completion event', async () => {
    const signaling = createResearchService({ store: signalStore, configuration: DEPLOYMENT });
    const run = await researchToFreeze(providersOf());
    const dossier = need((await ledgerOf(run.id)).dossier, 'dossier');
    const taskKey = jobTaskKey('research.synthesize', run.id, 'two reports of one version', 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey, attempt: 1, input: { version: 1 } });
    expect(await signaling.startReportDraft(run.id, { version: 1, taskKey })).toBe(1);
    const drafts = [DRAFT_PIECES.join(''), `${DRAFT_PIECES.join('')}The second delivery wrote this sentence [S1].\n`].map((text) => draftOf(run.id, 1, text));
    const stored = await Promise.all(drafts.map((draft) => settled(signaling.storeWriterReport(run.id, { draft, artifact: artifactOf(draft, dossier) }))));
    const [first, second] = stored.map((item) => valueOf(item, 'storeWriterReport'));
    // A version of the report does not change: the second delivery gives the report that the first one stored.
    expect(second).toEqual(first);
    expect(await storedVersionsOf(run.id)).toEqual([{ kind: 'report', version: 1 }, { kind: 'report_draft', version: 1 }]);
    expect((await eventsOf(run.id)).filter((event) => event.type === 'report.completed')).toMatchObject([{ version: 1, artifactId: first.id }]);
    expect(need((await service.loadRun(run.id)).report, 'report of the run').id).toBe(first.id);
    await service.cancelRun(OWNER, run.id);
  }, SLOW);

  for (const [name, order] of [
    ['the later version stores its report first', [2, 1]],
    ['the earlier version stores its report first', [1, 2]],
  ] as const) {
    test(`two deliveries of the synthesis store different versions and ${name}: the run selects version 2`, async () => {
      const signaling = createResearchService({ store: signalStore, configuration: DEPLOYMENT });
      const run = await researchToFreeze(providersOf());
      const dossier = need((await ledgerOf(run.id)).dossier, 'dossier');
      const taskKey = jobTaskKey('research.synthesize', run.id, 'two versions of the report', 1);
      await store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey, attempt: 1, input: { version: 1 } });
      // Each delivery names its version before its first chunk, under the lock of the run row. The delivery of version 2
      // names its version before it stores its report: after the report of version 1 in one order, and before it in the other.
      expect(await signaling.startReportDraft(run.id, { version: 1, taskKey })).toBe(1);
      const drafts = { 1: draftOf(run.id, 1, DRAFT_PIECES.join('')), 2: draftOf(run.id, 2, DRAFT_PIECES.join('').replace('Direct answer', 'Direct answer of the second delivery')) };
      const artifacts = { 1: artifactOf(drafts[1], dossier), 2: artifactOf(drafts[2], dossier) };
      const results = new Map<number, Settled<ReportArtifact>>();
      for (const version of order) {
        if (version === 2) expect(await signaling.startReportDraft(run.id, { version: 2, taskKey })).toBe(2);
        results.set(version, await settled(signaling.storeWriterReport(run.id, { draft: drafts[version], artifact: artifacts[version] })));
      }
      expect(valueOf(need(results.get(2), 'result of version 2'), 'storeWriterReport of version 2')).toEqual(artifacts[2]);
      const earlier = need(results.get(1), 'result of version 1');
      if (order[0] === 2) {
        // The delivery of version 1 comes after the start of version 2. It stores nothing, and its refusal makes the
        // handler end as one that lost its claim.
        if (earlier.ok) throw new Error('The delivery of version 1 stored its report after the start of version 2.');
        expect(codeOf(earlier.error)).toBe('conflict');
        expect(pathOf(earlier.error)).toBe(SUPERSEDED_DRAFT);
      } else {
        expect(valueOf(earlier, 'storeWriterReport of version 1')).toEqual(artifacts[1]);
      }
      // The report of the run is the artifact with the highest version, in each order.
      expect(need((await service.loadRun(run.id)).report, 'report of the run')).toMatchObject({ id: artifacts[2].id, version: 2 });
      expect((await storedVersionsOf(run.id)).map(({ kind, version }) => `${kind}:${version}`)).toEqual(
        order[0] === 2 ? ['report:2', 'report_draft:2'] : ['report:1', 'report:2', 'report_draft:1', 'report_draft:2'],
      );
      expect((await eventsOf(run.id)).flatMap((event) => (event.type === 'report.completed' ? [event.version] : []))).toEqual(order[0] === 2 ? [2] : [1, 2]);
      await service.cancelRun(OWNER, run.id);
    }, SLOW);
  }

  test('two verifications of one draft that run at the same time store one report and publish one completion event', async () => {
    const signaling = createResearchService({ store: signalStore, configuration: DEPLOYMENT });
    const run = await researchToFreeze(providersOf());
    expect(await signaling.writeFallbackReport(run.id, { version: 1 })).toMatchObject({ version: 1, origin: 'fallback' });
    const verified = await Promise.all([settled(signaling.verifyReport(run.id)), settled(signaling.verifyReport(run.id))]);
    const [first, second] = verified.map((item) => valueOf(item, 'verifyReport'));
    expect(second).toEqual(first);
    expect(await storedVersionsOf(run.id)).toEqual([{ kind: 'report', version: 1 }, { kind: 'report_draft', version: 1 }]);
    expect((await eventsOf(run.id)).filter((event) => event.type === 'report.completed')).toMatchObject([{ version: 1, artifactId: first.id }]);
    expect(need((await service.loadRun(run.id)).report, 'report of the run').id).toBe(first.id);
    await service.cancelRun(OWNER, run.id);
  }, SLOW);
});

describe('locks and provider calls: acceptance item 6', () => {
  const FREE: { busy: { pid: number; state: string }[]; locks: number; budget: boolean; row: string } = { busy: [], locks: 0, budget: true, row: 'free' };

  test('the service and the research domain import no provider: a use case and a round of the coordinator start no call in their transaction', () => {
    // A declaration `import type` is no dependency that runs.
    const importers = (dir: string): string[] =>
      sourceFilesOf(join(SRC, dir))
        .filter((file) => /from ['"][^'"]*providers(\/[^'"]*)?['"]/.test(sourceOf(file).replace(/import type [\s\S]*? from ['"][^'"]+['"];/g, '')))
        .map((file) => relative(SRC, file));
    expect(importers('service')).toEqual([]);
    expect(importers('research')).toEqual([]);
  });

  test('control: the probe of this group detects a transaction that holds the row of the run', async () => {
    const run = await newRun();
    const holder = await admin.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from research_runs where id = $1 for update', [run.id]);
      const probe = await probeWhile(run.id);
      expect(probe.busy).toHaveLength(1);
      expect(probe.busy[0]?.state).toBe('idle in transaction');
      expect(probe.locks).toBeGreaterThan(0);
      expect(probe.row).toBe('55P03');
      await holder.query('rollback');
      expect(await probeWhile(run.id)).toEqual(FREE);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release();
    }
  }, DATABASE);

  test('control: the probe sees the pending attempt of a provider call, and the database is free while the call waits', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const held = hold();
    const pending = settled(heldCall(callContext(run.id, 'probe-control'), { provider: 'fixture', operation: 'plan', request: { question: 'q' }, reservation: RESERVATIONS.plan }, held, () => ({ value: PLAN })));
    try {
      await held.entered.promise;
      expect(await pendingAttempts(run.id)).toBe(1);
      expect(await probeWhile(run.id)).toEqual(FREE);
    } finally {
      held.release.open();
    }
    expect(valueOf(await pending, 'the held call')).toEqual(PLAN);
    expect(await pendingAttempts(run.id)).toBe(0);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the call of the plan model holds no lock of the database while the provider answers', async () => {
    const run = await newRun();
    const state = await roundOf(run);
    const task = need(state.tasks.find((item) => item.taskType === 'research.plan'), 'plan task');
    const held = hold();
    // The process has no decision provider: the plan call is the only provider call of the task.
    const model: ResearchModel = {
      plan: (question, context) => heldCall(context, { provider: 'fixture', operation: 'plan', request: question, reservation: RESERVATIONS.plan }, held, () => ({ value: PLAN })),
      extract: () => Promise.reject(new Error('The plan job made a call of the extraction.')),
      analyze: () => Promise.reject(new Error('The plan job made a call of the analysis.')),
    };
    const flight: Flight = { entered: held.entered.promise, release: held.release.open, done: perform(state.run, task, { ...providersOf(), research: model, decisions: {} }) };
    try {
      await within(flight.entered, 10_000, 'the call of the plan model in flight');
      expect(await pendingAttempts(run.id)).toBe(1);
      expect(await probeWhile(run.id)).toEqual(FREE);
    } finally {
      flight.release();
    }
    expect(await within(flight.done, 20_000, 'the end of the plan task')).toMatchObject({ ok: true });
    await drive(run.id, providersOf());
  }, SLOW);

  test('a search holds no lock of the database while the provider answers', async () => {
    const providers = providersOf();
    const state = await roundOf(await newRun());
    const task = need(state.tasks.find((item) => item.taskType === 'research.branch'), 'speculative branch task');
    const held = hold();
    const search: SearchProvider = {
      search: (request, context) => heldCall(context, { provider: 'fixture', operation: 'search', request, reservation: RESERVATIONS.search }, held, () => ({ value: resultsFor(request.query), reportedCostMicroUsd: RESERVATIONS.search.costMicroUsd })),
    };
    // The policy of the retrieval calls the adapter that the test holds.
    const flight: Flight = { entered: held.entered.promise, release: held.release.open, done: perform(state.run, task, { ...providers, retrieval: retrievalWith(search) }) };
    try {
      await within(flight.entered, 10_000, 'the search in flight');
      expect(await pendingAttempts(state.run.id)).toBe(1);
      expect(await probeWhile(state.run.id)).toEqual(FREE);
    } finally {
      flight.release();
    }
    expect(await within(flight.done, 20_000, 'the end of the branch task')).toMatchObject({ ok: true });
    await drive(state.run.id, providers);
  }, SLOW);

  test('the call of the extraction holds no lock of the database while the provider answers', async () => {
    const providers = providersOf();
    const { run, task } = await runWithPlanBranch(providers);
    const held = hold();
    const model: ResearchModel = {
      ...providers.research,
      extract: (input, context): Promise<ExtractionResult> => heldCall(context, { provider: 'fixture', operation: 'extract_claims', request: input, reservation: RESERVATIONS.extract_claims }, held, (): ProviderAnswer<ExtractionResult> => ({ value: { claims: [] } })),
    };
    const flight: Flight = { entered: held.entered.promise, release: held.release.open, done: perform(run, task, { ...providers, research: model }) };
    try {
      await within(flight.entered, 10_000, 'the call of the extraction in flight');
      // The searches of the branch ended, and their batches committed before the call started.
      expect((await ledgerOf(run.id)).batchIds).toContain(`${task.taskKey}:q1`);
      expect(await pendingAttempts(run.id)).toBe(1);
      expect(await probeWhile(run.id)).toEqual(FREE);
    } finally {
      flight.release();
    }
    expect(await within(flight.done, 20_000, 'the end of the branch task')).toMatchObject({ ok: true });
    await drive(run.id, providers);
  }, SLOW);

  test('the stream of the report writer holds no lock of the database between its chunks', async () => {
    const held = hold();
    const model = scriptedModel({
      stream: async function* (): AsyncGenerator<string, void, void> {
        yield need(DRAFT_PIECES[0], 'first piece of the draft');
        held.entered.open();
        await held.release.promise;
        yield* DRAFT_PIECES.slice(1);
      },
    });
    const providers = providersOf({ textModels: { research: model } });
    const run = await researchToFreeze(providers, {}, providers.writerPolicy);
    // The round after the freeze admits the first attempt of the synthesis.
    const state = await roundOf(run);
    const task = need(state.tasks.find((item) => item.taskType === 'research.synthesize'), 'task of the synthesis');
    const flight: Flight = { entered: held.entered.promise, release: held.release.open, done: perform(state.run, task, providers) };
    try {
      await within(flight.entered, 20_000, 'the first piece of the draft');
      // The first chunk of the draft is in the events of the run: its transaction committed, and the next chunk waits.
      await until(async () => ((await eventsOf(run.id)).some((event) => event.type === 'report.delta') ? true : undefined), 5_000, 'the first chunk of the draft');
      expect(await pendingAttempts(run.id)).toBe(1);
      expect(await probeWhile(run.id)).toEqual(FREE);
    } finally {
      flight.release();
    }
    expect(await within(flight.done, 20_000, 'the end of the task of the synthesis')).toMatchObject({ ok: true, result: { version: 1 } });
    expect(model.calls).toBe(1);
    await drive(run.id, providers);
  }, SLOW);

  test('the end of a call of a provider and a deletion of its run take the lock of the run row first, so the two do not deadlock', async () => {
    const run = await newRun();
    const ledger = PostgresStore.open(admin).providerAttempts;
    const startedAtMs = Date.now();
    const started = await ledger.startAttempt({
      runId: run.id,
      taskId: 'task_deletion',
      traceId: 'trace_deletion',
      reservationId: 'reservation_deletion',
      provider: 'fixture',
      model: 'model-1',
      operation: 'extract_claims',
      startedAtMs,
      deadlineMs: startedAtMs + 30_000,
      timeoutMs: 30_000,
      reservation: RESERVATIONS.extract_claims,
    });
    // The transaction holds the attempt when it waits at the gate, and it needs the lock of the run row after the gate.
    const gate = await holdStatementsAt('provider_responses');
    try {
      const ended = ledger.finishAttempt(started.id, {
        status: 'succeeded',
        endedAtMs: startedAtMs + 1,
        usage: { inputTokens: 1, outputTokens: 1 },
        charge: { kind: 'reported', costMicroUsd: 1 },
        response: { request: { question: 'deletion' }, value: { claims: [] } },
      });
      const atGate = await gate.reached();
      // The deletion waits for the transaction of the attempt, which holds the lock of the run row.
      const deletion = store.runs.delete(run.id);
      expect(await waiterBlockedBy(atGate)).toBeGreaterThan(0);
      await gate.release();
      expect(await ended).toMatchObject({ id: started.id, status: 'succeeded' });
      await deletion;
      expect(await store.runs.head(run.id)).toBeNull();
      expect(await ledger.getAttempt(started.id)).toBeNull();
    } finally {
      await gate.end();
    }
  }, DATABASE);
});

describe('the event projection: acceptance item 7', () => {
  test('a consolidation whose card event the database refuses stores no evidence, and a consolidation stores its cards and its events in one transaction', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await service.setPlan(run.id, { plan: PLAN });
    await service.recordEvidence(run.id, batchInput(run.id, 'cards:1', 'b-first', 'https://fixture.example.org/durability/cards-1', CONTENT));
    await service.recordEvidence(run.id, batchInput(run.id, 'cards:2', 'b-second', 'https://fixture.example.org/durability/cards-2', OUTBOX_CLAIM));
    const before = await countsOf(run.id);
    await admin.query(`create trigger durability_refuse_card before insert on research_run_events for each row when (new.payload->>'type' = 'finding.upserted') execute function durability_refuse_card()`);
    expect(codeOf(await errorOf(() => service.consolidateEvidence(run.id)))).toBe('P0001');
    // The transaction of the consolidation rolled back as a whole: the claims, the links, the cards and the pending flag.
    const rolledBack = await ledgerOf(run.id);
    expect(rolledBack.pending).toBe(true);
    expect(rolledBack.claims).toEqual([]);
    expect(rolledBack.cards).toEqual([]);
    expect(await countsOf(run.id)).toEqual(before);
    await admin.query('drop trigger durability_refuse_card on research_run_events');

    expect(await service.consolidateEvidence(run.id)).toMatchObject({ changed: true });
    // The cards, the row of the ledger and the card events come from one transaction of the database.
    const xmins = await admin.query(
      `select distinct xmin::text as xmin from (
         select xmin, run_id from finding_cards union all select xmin, run_id from evidence_ledgers
         union all select xmin, run_id from research_run_events where payload->>'type' = 'finding.upserted'
       ) rows where run_id = $1`,
      [run.id],
    );
    expect(xmins.rows).toHaveLength(1);
    const cards = (await admin.query<{ card: FindingCard }>('select card from finding_cards where run_id = $1 order by position', [run.id])).rows.map((row) => row.card);
    const events = (await eventsOf(run.id)).filter((event) => event.type === 'finding.upserted');
    expect(cards.length).toBeGreaterThan(0);
    expect(events).toHaveLength(cards.length);
    for (const event of events) expect(cards).toContainEqual(event.finding);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

/** What the modules of a directory keep in the memory of their process: a module-level variable that a module can assign, a module-level set or map that a module can change, and a field of a class that a method can assign. */
function processStateOf(dirs: readonly string[]): string[] {
  const findings: string[] = [];
  for (const dir of dirs) {
    for (const file of sourceFilesOf(dir)) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node, owner: string | undefined): void => {
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) owner = node.name?.text ?? '<anonymous>';
        const modifiers = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
        const readonly = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword);
        const statik = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
        // A property with an arrow function is a method of its object, and not a value that changes.
        const method = ts.isPropertyDeclaration(node) && node.initializer !== undefined && ts.isArrowFunction(node.initializer);
        if ((ts.isPropertyDeclaration(node) || ts.isParameterPropertyDeclaration(node, node.parent)) && owner !== undefined && !readonly && !statik && !method) {
          findings.push(`${owner}.${node.name.getText(source)}`);
        }
        if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) {
          const flags = node.declarationList.flags;
          // A declaration list with `const` is no state. Each other list states `let` or `var`.
          const kind = (flags & ts.NodeFlags.Const) !== 0 ? null : (flags & ts.NodeFlags.Let) !== 0 ? 'let' : 'var';
          for (const declaration of node.declarationList.declarations) {
            if (kind !== null) findings.push(`${kind} ${declaration.name.getText(source)} in ${relative(SRC, file)}`);
            const created = declaration.initializer !== undefined && ts.isNewExpression(declaration.initializer) ? declaration.initializer.expression.getText(source) : null;
            if ((created === 'Set' || created === 'Map') && !/^Readonly(Set|Map)/.test(declaration.type?.getText(source) ?? '')) {
              findings.push(`${created} ${declaration.name.getText(source)} in ${relative(SRC, file)}`);
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, owner));
      };
      visit(source, undefined);
    }
  }
  return findings.sort();
}

/** A worker in the process of the test that serves each queue, as one process of a deployment. */
async function startServingWorker(): Promise<WorkerHandle> {
  const name = `durability-serving-${++count}`;
  const worker = await startWorker({
    mode: 'fixture',
    environment: 'test',
    settings: { reconcileIntervalMs: 250, poolSize: 10 },
    workerName: name,
    databaseUrl: urlOf(name),
    log: captureLog().log,
    providers: { fixtures: DURABILITY_FIXTURES },
  });
  workers.push(worker);
  return worker;
}

describe('the state of the process: acceptance item 8', () => {
  test('no module of the service, the store, the worker or the research domain keeps state of its process that a rule of correctness needs', () => {
    const dirs = ['service', 'persistence', 'worker', 'research'].map((dir) => join(SRC, dir));
    const files = dirs.flatMap(sourceFilesOf);
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) expect(sourceOf(file)).not.toMatch(/\b(Semaphore|Mutex|semaphore|mutex)\b/);
    // Each field that a method can assign belongs to an object that one delivery of one task makes and that ends with
    // it: the lease of one handler, and the buffer of the chunks of one draft.
    expect(processStateOf(dirs)).toEqual([
      'Lease.beating',
      'Lease.lost',
      'Lease.stopped',
      'Lease.timer',
      'ReportDeltas.buffered',
      'ReportDeltas.publishing',
      'ReportDeltas.size',
      'ReportDeltas.timer',
    ]);
  });

  test('two workers that serve each queue on one database give each run one coordinator task, one terminal event and one report', async () => {
    const withoutQueue = serviceWithoutQueue();
    // No run has a task in a queue: only the reconciler of a worker gives each run its coordinator.
    const runs = await Promise.all(Array.from({ length: 4 }, async () => runOf((await withoutQueue.createRun(OWNER, requestOf())).id)));
    const workers = await Promise.all([startServingWorker(), startServingWorker()]);
    for (const worker of workers) expect([...worker.queues].sort()).toEqual([...WORKER_TASK_TYPES].sort());
    const ended = await Promise.all(runs.map((run) => waitTerminal(run.id)));
    for (const run of ended) {
      expect(run.status).not.toBe('failed');
      const events = await eventsOf(run.id);
      expect(events.filter((event) => event.type === 'run.terminal')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'report.completed')).toHaveLength(1);
      expect((await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE)).toMatchObject([{ attempt: 1, state: 'succeeded' }]);
      expect(await queueTasks(COORDINATOR_QUEUE, run.id)).toMatchObject([{ state: 'completed' }]);
    }
  }, SLOW * 2);

  test('two requests of one owner that make a run at the same time cannot both pass the limit of the active runs of the owner', async () => {
    const limited = createResearchService({ store, configuration: DEPLOYMENT, maxActiveRunsPerOwner: 1 });
    // An owner of this test alone: the count of its runs is exact.
    const sole = 'owner_active_limit';
    // No request makes its run before the gate opens, so each request counts the active runs first.
    const gate = await holdStatementsAt('research_runs');
    try {
      const settled = Promise.allSettled([limited.createRun(sole, requestOf()), limited.createRun(sole, requestOf())]);
      // Each request of the two waits for a lock of the database: one at the gate, and one for the lock of the owner.
      await until(
        async () => (await admin.query<{ count: number }>(`select count(*)::int as count from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'`)).rows[0]?.count === 2,
        10_000,
        'the two requests that wait for a lock',
      );
      await gate.release();
      // The request that made its run counted no active run. The other request counted that run after the commit of the first.
      const results = await settled;
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'too_many_requests', message: expect.stringContaining('already has 1 active research runs (limit 1)') } });
      expect((await limited.listRuns(sole)).runs).toHaveLength(1);
    } finally {
      await gate.end();
    }
  }, DATABASE);
});
