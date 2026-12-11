import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as nodeTimers from 'node:timers/promises';
import { Absurd, CancelledTask, FailedTask, SuspendTask, TaskContext, TimeoutError, type WorkerOptions as SdkWorkerOptions } from 'absurd-sdk';
import pg from 'pg';
import { PAGE_PASSAGES, PASSAGE_TEXT_CHARS, citationIndexFor, hasUnstorableText, type EvidenceLedger, type ResearchDossier, type SourceCapture, type SourceSnapshot } from '../src/research/evidence/index';
import type { ReportChunk } from '../src/research/reports/index';
import type { ResearchPlan, RunRequestInput } from '../src/research/runs/index';
import { isTerminalStatus, type ModeTuning, type ResearchRun } from '../src/research/runs/index';
import { migrate, PersistenceError, PostgresRunStore, PostgresStore, wakeEventName } from '../src/persistence/index';
import {
  ANTHROPIC_ENDPOINT,
  ANTHROPIC_MODELS,
  DEFAULT_FIXTURE_SET,
  DOCUMENTED_EXA_CONFIGURATION,
  DOCUMENTED_PARALLEL_CONFIGURATION,
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  FIXTURE_DECISION_CALIBRATION,
  FIXTURE_MODE_LABEL,
  FixtureModeRefusedError,
  InMemoryProviderAttemptLedger,
  MEASURED_CEREBRAS_CONFIGURATION,
  MEASURED_JEV_CALIBRATION,
  MEASURED_JEV_CONFIGURATION,
  MEASURED_PERPLEXITY_CALIBRATION,
  MEASURED_PERPLEXITY_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  OPENAI_COMPATIBLE_PROVIDER,
  PERPLEXITY_RATE,
  SYSTEMONE_PROVIDER,
  ProviderError,
  canonicalizeUrl,
  createDirectPageReader,
  createRetrievalPolicy,
  excerptSnapshotOf,
  jevCalibrationOf,
  normalizeQuery,
  retrievedResultsOf,
  selectReportWriter,
  uniqueQueries,
  writeReport,
  type AttemptStart,
  type CallContext,
  type CerebrasResearchModel,
  type DecisionFallback,
  type ExtractionInput,
  type FallbackNeed,
  type PageReader,
  type PageTransport,
  type ParallelSearchProvider,
  type PlanOptions,
  type ProviderAttemptLedger,
  type ProviderOperation,
  type RetrievalOutcome,
  type RetrievalRequest,
  type SearchProvider,
  type SearchRequest,
  type SearchResult,
  type SourceJudgment,
} from '../src/providers/index';
import { RESEARCH_MODE_PRESETS, admitRun } from '../src/research/runs/index';
import { ApiStartError, deploymentConfiguration, startApi } from '../src/api/index';
import { researchEndOf } from '../src/worker/research-loop';
import { createSequentialRunLoop } from '../src/worker/sequential-loop';
import { pdfDocument } from './support/pdf';
import {
  InMemoryRunStore,
  ServiceError,
  createResearchService,
  identityOf,
  runPolicyOf,
  type CreateRunInput,
  type DeploymentConfiguration,
  type ResearchOperations,
  type ResearchService,
  type RecordEvidenceInput,
  type RoundDecision,
  type RunEvent,
  type RunLoop,
  type StoredTask,
  type TaskIntent,
  type TaskOutcome,
} from '../src/service/index';
import type { DecisionProvider, TextModel } from '../src/providers/index';
import {
  COORDINATOR_QUEUE,
  WORKER_ENVIRONMENT,
  WORKER_SETTINGS,
  WORKER_TASK_TYPES,
  coordinatorTaskKey,
  createCoordinatorHandler,
  createJobHandler,
  jobTaskKey,
  makeProviders,
  providerModeOf,
  reconcile,
  startWorker,
  WorkerPools,
  WorkerStartError,
  type CoordinatorDependencies,
  type Reconciliation,
  type RunCalibration,
  type WorkerHandle,
  type WorkerLog,
  type WorkerOptions,
  type WorkerProviders,
  type WorkerSettings,
  type WorkerTaskType,
} from '../src/worker/index';
import { PAGE_READS_PER_BRANCH, PAGE_READS_PER_QUERY, PAGE_STARTS_PER_BRANCH, PAGE_STARTS_PER_QUERY, PAGE_WAIT_MS, type JobHandlerDependencies } from '../src/worker/jobs';
import { Lease } from '../src/worker/lease';
import { cancelInQueue, spawnTask } from '../src/worker/reconcile';
import { TaskParameters } from '../src/worker/pools';
import { createPrivateDatabase, READY_MS, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { registerProcessCleanup, resourcePrefix } from '../spikes/absurd-coordinator/testing/resources';

// Each test of this file that needs a queue runs on a private PostgreSQL database. The name of the database starts
// with the resource prefix of the operation, and the file drops the database at the end.

const ROOT = resolve(import.meta.dir, '..');
const ENTRY = join(ROOT, 'src', 'worker', 'index.ts');
const SETUP = 180_000;
/** A test that waits for leases, polls and timers of Absurd. */
const SLOW = 90_000;
/** A test that reads and writes the database with no wait for a timer. */
const DATABASE = 30_000;
const OWNER = 'owner_worker';
const TOPIC = 'How do fast inference providers change the economics of deep research?';
/** A question whose plan gives no answer until the time limit of the call ends. */
const STALL_QUESTION = 'How long does a stalled plan wait in the worker process?';
const PREFIX = resourcePrefix();
/** A key of a test. It is not the key of a provider. */
const TEST_KEY = 'test-key-of-the-worker-test-0000';
const JOB_QUEUES: readonly WorkerTaskType[] = ['research.plan', 'research.branch', 'research.synthesize', 'research.verify'];
/** The settings that a child of a test never gets from the environment of the test. */
const PRIVATE_VARIABLES = ['DATABASE_URL', 'TEST_DATABASE_URL', 'NODE_ENV', 'CEREBRAS_API_KEY', 'PARALLEL_API_KEY', 'EXA_API_KEY', 'TYPESAFE_API_KEY', 'PERPLEXITY_API_KEY', 'ANTHROPIC_API_KEY', 'DECISION_PROVIDER', 'FRONTIER_PROVIDER', 'FRONTIER_MODEL', 'DECISION_MODEL', 'PROVIDER_MODE', 'RESEARCH_MODEL', 'RESEARCH_PROVIDER', 'WORKER_QUEUES', 'WORKER_BRANCH_CONCURRENCY'];

const DEPLOYMENT: DeploymentConfiguration = {
  writerModes: ['default'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: null,
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: {} },
};

const STALLED_FIXTURES = {
  ...DEFAULT_FIXTURE_SET,
  name: 'worker-test-with-a-stalled-plan',
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    {
      id: 'stalled',
      kind: 'answerable',
      question: STALL_QUESTION,
      stall: true,
      plan: {
        question: STALL_QUESTION,
        requiredQuestions: [{ id: 'rq-stall', text: STALL_QUESTION, importance: 1 }],
        branches: [{ id: 'b-stall', objective: 'Wait for the answer.', requiredQuestionIds: ['rq-stall'], queries: ['stalled plan worker'] }],
      },
      analyses: [],
      claims: [],
      classifications: [],
      judgments: [],
      scores: [],
    },
  ],
};

/**
 * A question whose first round of search leaves its required question without a claim, and whose analysis states a
 * follow-up query that finds the evidence. The research loop dispatches a follow-up round only for a gap.
 */
const GAP_QUESTION = 'Where does the time of a report go?';
const GAP_FIXTURES = {
  ...DEFAULT_FIXTURE_SET,
  name: 'worker-test-with-a-gap-that-a-follow-up-closes',
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    {
      id: 'gap-then-close',
      kind: 'answerable',
      question: GAP_QUESTION,
      plan: {
        question: GAP_QUESTION,
        requiredQuestions: [{ id: 'rq-time', text: 'Which time budget does fast research have?', importance: 1 }],
        branches: [{ id: 'b-time', objective: 'Find the time budget of fast research.', requiredQuestionIds: ['rq-time'], queries: ['search pricing per request'] }],
      },
      analyses: [{ branchId: 'b-time', followUpQueries: ['latency targets fast deep research'], notes: 'The first search found no time budget.' }],
      claims: [{ text: 'Fast research has an evidence-collection budget of 8 seconds.', quote: 'Fast research has an evidence-collection budget of 8 seconds', document: 'latency-targets' }],
      classifications: [],
      judgments: [],
      scores: [],
    },
  ],
};

/**
 * A captured content with one byte more than the store keeps. It has fewer characters than the limit in bytes: the
 * store counts bytes (`€` has three and `é` has two).
 */
const OVERSIZED_CONTENT = `${'€'.repeat(349_525)}é`;
/** A captured content with exactly the number of bytes that the store keeps. */
const CONTENT_AT_LIMIT = `${'€'.repeat(349_525)}a`;
const GOOD_RESULT: SearchResult = { url: 'https://goldengate.org/toll', title: 'District toll page', snippet: 'The Golden Gate Bridge district reports that the toll for a two-axle vehicle is $9.75.' };
const OVERSIZED_RESULT: SearchResult = { url: 'https://goldengate.org/toll/complete-page', title: 'District toll page: the complete page', snippet: OVERSIZED_CONTENT };
const AT_LIMIT_RESULT: SearchResult = { url: 'https://www.baynews.com/toll-2026', title: 'Bay News: the toll in 2026', snippet: CONTENT_AT_LIMIT };
/** A search result with a link that the contract refuses. It gives no source. */
const REFUSED_LINK_RESULT: SearchResult = { url: 'javascript:alert(1)', title: 'A refused link', snippet: 'A snippet of a refused link.' };
/** A search result with a text above the limit of a passage for a model (50,000 characters) and for the ledger (1,000 characters). */
const LONG_RESULT: SearchResult = { url: 'https://goldengate.org/toll/long-excerpt', title: 'District toll page: the long excerpt', snippet: 'x'.repeat(60_000) };
/** A search result with a text of exactly the limit of a passage of the ledger, and one whose text continues above the limit. */
const AT_PASSAGE_LIMIT_RESULT: SearchResult = { url: 'https://goldengate.org/toll/at-the-limit-of-a-passage', title: 'District toll page: a text at the limit of a passage', snippet: 'y'.repeat(PASSAGE_TEXT_CHARS) };
const ABOVE_PASSAGE_LIMIT_RESULT: SearchResult = { url: 'https://goldengate.org/toll/above-the-limit-of-a-passage', title: 'District toll page: a text above the limit of a passage', snippet: `${'z'.repeat(PASSAGE_TEXT_CHARS)} The text of the page continues above the limit of a passage.` };

let database: PrivateDatabase;
let admin: pg.Pool;
let store: PostgresRunStore;
/** The store with the signal of the coordinator. A completion on it emits the wake event of the run. */
let signalStore: PostgresRunStore;
let service: ResearchService & ResearchOperations;
const workers: WorkerHandle[] = [];
const children: Child[] = [];
/** The functions that free the locks of the run rows that the tests hold. */
const heldLocks = new Set<() => Promise<void>>();
let count = 0;
let keys = 0;

interface Log {
  readonly lines: string[];
  readonly log: WorkerLog;
  text(): string;
}

interface Child {
  readonly name: string;
  readonly proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  output(): string;
}

// The time `SETUP` of the hook has the wait for the first connection of the server, which is `READY_MS`.
beforeAll(async () => {
  registerProcessCleanup(PREFIX);
  database = await createPrivateDatabase({ suffix: 'worker' });
  admin = testPool(database.url, 12);
  await migrate(admin);
  // The tests of the kernel and of the signal call Absurd with no worker: the queue of the coordinator must exist.
  await admin.query('select absurd.create_queue($1::text)', [COORDINATOR_QUEUE]);
  store = PostgresRunStore.open(admin);
  signalStore = PostgresRunStore.open(admin, { signalQueue: COORDINATOR_QUEUE });
  service = createResearchService({ store, configuration: DEPLOYMENT });
}, SETUP);

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.proc.exitCode === null) child.proc.kill(9);
    await Promise.race([child.proc.exited, sleep(5_000)]);
  }
  // A lock that a failed test left blocks each writer of its run, and the handler that waits for the lock.
  for (const release of heldLocks) await release().catch(() => undefined);
  heldLocks.clear();
  // A handler that runs ends before the pools of its process stop. A handler that waits for an event ends with the
  // timeout of its wait, so a test ends each run or frees each lock before it ends.
  const open = workers.splice(0);
  const stopped = await Promise.race([Promise.allSettled(open.map((worker) => worker.close())), sleep(20_000).then(() => 'timeout' as const)]);
  if (stopped === 'timeout') throw new Error('A worker process of the test did not stop in 20 seconds. A handler is still in flight.');
}, SETUP);

afterAll(async () => {
  for (const child of children.splice(0)) if (child.proc.exitCode === null) child.proc.kill(9);
  for (const release of heldLocks) await release().catch(() => undefined);
  heldLocks.clear();
  await Promise.allSettled(workers.splice(0).map((worker) => worker.close()));
  // A connection that a failed test kept ends with its server: the next line stops the server.
  await Promise.race([admin?.end(), sleep(20_000)]);
  await database?.close();
}, SETUP);

/**
 * A pool of connections of a test. The hook `afterAll` ends its pools and then stops the server of the database. `end`
 * of a pool does not wait for the end of each connection, so a connection can receive the stop of its server
 * (`57P01`). That error is not an error of a test. Each other error of a connection is not handled, as in a pool
 * that has no listener: the process of the test fails then.
 */
function testPool(connectionString: string, max: number): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  pool.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error;
  });
  return pool;
}

/** A log that keeps each line, so that a test reads what the worker wrote. */
function captureLog(): Log {
  const lines: string[] = [];
  const write = (level: string) => (message: string, fields?: Readonly<Record<string, unknown>>): void => {
    lines.push(JSON.stringify({ level, message, ...fields }));
  };
  return {
    lines,
    log: { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') },
    text: () => lines.join('\n'),
  };
}

const logs = new Map<WorkerHandle, Log>();

/** Starts one worker process in the process of the test. It serves the fixture providers. */
async function startInProcess(options: Omit<WorkerOptions, 'databaseUrl'> = {}): Promise<WorkerHandle> {
  const captured = captureLog();
  const worker = await startWorker({
    mode: 'fixture',
    environment: 'test',
    settings: { reconcileIntervalMs: 250, poolSize: 10 },
    workerName: `test-${++count}`,
    ...options,
    // The live mode needs the key of the decision provider. A test of a missing key states `undefined`.
    providers: { decisionApiKey: TEST_KEY, ...options.providers },
    databaseUrl: database.url,
    log: options.log ?? captured.log,
  });
  workers.push(worker);
  logs.set(worker, captured);
  return worker;
}

const textOf = (worker: WorkerHandle): string => logs.get(worker)?.text() ?? '';

/** The lines of the log of a worker that report a handler that Absurd cancelled. */
const cancellationLinesOf = (worker: WorkerHandle): string[] => textOf(worker).split('\n').filter((line) => line.includes('"cause":"cancelled"'));

/**
 * The environment of a process of a test: the environment of the test without the settings of a deployment. Bun
 * loads the `.env` of the working directory by default, so each child process starts with `--no-env-file`. The copy
 * of `bun run verify` has that file.
 */
function childEnv(env: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !PRIVATE_VARIABLES.includes(name)) clean[name] = value;
  }
  return { ...clean, ...env };
}

function track(name: string, proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>): Child {
  const chunks: string[] = [];
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) chunks.push(new TextDecoder().decode(chunk));
  };
  void collect(proc.stdout);
  void collect(proc.stderr);
  const child: Child = { name, proc, output: () => chunks.join('') };
  children.push(child);
  return child;
}

/**
 * A worker process of its own. The script is the entry of the worker with the options of the test: the queue that the
 * process serves and its name in Absurd.
 */
function startChild(options: { name: string; queues: readonly WorkerTaskType[]; settings?: Partial<WorkerSettings> }): Child {
  const script = `
// --owner ${PREFIX}
const { startWorker } = await import(${JSON.stringify(ENTRY)});
const argument = (name) => { const index = process.argv.indexOf(name); return index === -1 ? undefined : process.argv[index + 1]; };
const write = (level) => (message, fields) => console.log(JSON.stringify({ level, message, ...fields }));
const worker = await startWorker({
  mode: 'fixture',
  environment: 'test',
  databaseUrl: argument('--database'),
  queues: (argument('--queues') ?? '').split(',').filter(Boolean),
  settings: { reconcileIntervalMs: 250, poolSize: 10, ...JSON.parse(argument('--settings') ?? '{}') },
  workerName: argument('--name'),
  log: { debug() {}, info: write('info'), warn: write('warn'), error: write('error') },
});
console.log(JSON.stringify({ event: 'ready', mode: worker.mode }));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void worker.close().finally(() => process.exit(0)));
`;
  const proc = Bun.spawn(
    [process.execPath, '--no-env-file', '-e', script, '--', '--database', database.url, '--name', options.name, '--queues', options.queues.join(','), ...(options.settings === undefined ? [] : ['--settings', JSON.stringify(options.settings)])],
    { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env: childEnv({}) },
  );
  return track(options.name, proc);
}

/** The main entry of the worker, as a deployment starts it. The process runs until the test ends it. */
function startEntry(env: Record<string, string>): Child {
  // The command line has the prefix, so the cleanup of Looper finds the process while it runs.
  // The entry runs without the `.env` of the tree: the test gives it the whole environment of the deployment.
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'run', ENTRY, '--', '--owner', PREFIX], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env: childEnv(env) });
  return track('entry', proc);
}

/** Runs the main entry of the worker once, with the environment of the test, and gives its exit status and its output. */
async function runEntry(env: Record<string, string>): Promise<{ status: number; output: string }> {
  const child = startEntry(env);
  const status = await Promise.race([child.proc.exited, sleep(30_000).then(() => 'timeout' as const)]);
  if (status === 'timeout') {
    child.proc.kill(9);
    throw new Error(`The entry of the worker did not end in 30 seconds.\n${child.output()}`);
  }
  // The streams end after the process. A short wait gives the collector its last lines.
  await sleep(100);
  return { status, output: child.output() };
}

/** Waits until a process of the test made its providers and its queues. */
const ready = (child: Child): Promise<true> =>
  until(
    () => {
      // A signal also ends the wait: `exitCode` of Bun stays `null` after a signal.
      if (child.proc.exitCode !== null || child.proc.signalCode !== null) {
        throw new Error(`The process "${child.name}" ended with the status ${child.proc.exitCode} and the signal ${child.proc.signalCode}.\n${child.output()}`);
      }
      return child.output().includes('"event":"ready"') ? true : undefined;
    },
    20_000,
    `the start of the process "${child.name}"`,
  );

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

const runOf = async (runId: string): Promise<ResearchRun> => (await store.runs.head(runId))?.run as ResearchRun;

const tasksOf = (runId: string): Promise<StoredTask[]> => store.tasks.list(runId, { limit: 1_000 });

const eventsOf = async (runId: string): Promise<RunEvent[]> => [...(await store.events.listAfter(runId, 0, 1_000))];

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** What the run and its tasks are when a test times out. A failed test shows it in its message. */
async function stateOf(runId: string): Promise<string> {
  const run = await runOf(runId);
  const tasks = await tasksOf(runId);
  return [`run ${run.status} ${run.stopReason ?? ''}`, ...tasks.map((task) => `  ${task.taskType} ${task.taskKey} ${task.state} ${JSON.stringify(task.error ?? task.result ?? '')}`)].join('\n');
}

/**
 * Waits until the run ended, no record of its coordinator is open, and Absurd ended each task of the run. The
 * coordinator ends the run in one round and writes the outcome of its record after that round, so a run can be
 * terminal while its coordinator record is open. A handler ends the record of its task before Absurd completes the
 * task of its queue.
 */
async function waitTerminal(runId: string, timeoutMs = 60_000): Promise<ResearchRun> {
  try {
    return await until(async () => {
      const run = await runOf(runId);
      if (!isTerminalStatus(run.status)) return undefined;
      const open = (await tasksOf(runId)).some((task) => task.taskType === COORDINATOR_QUEUE && ['intended', 'queued', 'running'].includes(task.state));
      if (open) return undefined;
      return (await openInAbsurd(runId)) === 0 ? run : undefined;
    }, timeoutMs, `the end of run ${runId}`);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${await stateOf(runId)}`, { cause: error });
  }
}

/** Makes a run of `OWNER` with the defaults of the request and the values of `patch`. */
async function newRun(patch: Record<string, unknown> = {}): Promise<ResearchRun> {
  const input = {
    topic: TOPIC,
    depth: 'quick',
    harness: { type: 'massively_parallel', researchDeadlineMs: 30_000 },
    idempotencyKey: `worker-test-key-${++keys}`,
    ...patch,
  };
  const snapshot = await service.createRun(OWNER, input as CreateRunInput);
  return runOf(snapshot.id);
}

/**
 * The work of Absurd for the tasks of one run in one queue: the task, its runs and the worker that has the claim of
 * each run. A task has one run for each attempt.
 */
interface QueueWork {
  key: string;
  state: string;
  attempts: number;
  run_state: string | null;
  attempt: number | null;
  claimed_by: string | null;
}

async function queueWorkOf(runId: string, queue: string): Promise<QueueWork[]> {
  const result = await admin.query<QueueWork>(
    `select t.idempotency_key as key, t.state, t.attempts, r.state as run_state, r.attempt, r.claimed_by
       from absurd."t_${queue}" t left join absurd."r_${queue}" r on r.task_id = t.task_id
      where position($1 in t.idempotency_key) > 0
      order by t.idempotency_key, r.attempt`,
    [runId],
  );
  return result.rows;
}

/** The tasks of the run that Absurd did not end, in the five queues. */
async function openInAbsurd(runId: string): Promise<number> {
  const result = await admin.query<{ count: number }>(
    `select count(*)::int as count from (${WORKER_TASK_TYPES.map((queue) => `select state from absurd."t_${queue}" where position($1 in idempotency_key) > 0`).join(' union all ')}) tasks
      where state not in ('completed', 'failed', 'cancelled')`,
    [runId],
  );
  return result.rows[0].count;
}

/** The events that a completion emitted for one run, in the order of the wake generation. */
async function wakeEventsOf(runId: string): Promise<{ name: string; generation: number; payload: unknown }[]> {
  const result = await admin.query<{ event_name: string; payload: unknown }>(
    `select event_name, payload from absurd."e_${COORDINATOR_QUEUE}" where payload is not null and event_name like $1`,
    [`wake:${runId}:%`],
  );
  return result.rows
    .map((row) => ({ name: row.event_name, generation: Number(row.event_name.slice(`wake:${runId}:`.length)), payload: row.payload }))
    .sort((first, second) => first.generation - second.generation);
}

/** The attempts of the providers of one run, in the order in which they started. PostgreSQL gives the count of milliseconds as text. */
async function attemptsOf(runId: string): Promise<{ provider: string; operation: string; status: string; started_at_ms: number }[]> {
  const result = await admin.query<{ provider: string; operation: string; status: string; started_at_ms: string }>(
    'select provider, operation, status, started_at_ms::text as started_at_ms from provider_attempts where run_id = $1 order by start_seq',
    [runId],
  );
  return result.rows.map((row) => ({ ...row, started_at_ms: Number(row.started_at_ms) }));
}

const captureCount = async (runId: string): Promise<number> => Number((await admin.query<{ count: number }>('select count(*)::int as count from source_contents where run_id = $1', [runId])).rows[0]?.count);
/** The text of one stored capture. */
const storedContent = async (runId: string, sourceId: string): Promise<string | null> => (await admin.query<{ content: string }>('select content from source_contents where run_id = $1 and source_id = $2', [runId, sourceId])).rows[0]?.content ?? null;

/** The error that `work` throws, or rejects with. A call that does not fail fails the test. */
async function errorOf<T = Error>(work: () => Promise<unknown> | unknown): Promise<T> {
  try {
    await work();
  } catch (error) {
    return error as T;
  }
  throw new Error('The call did not fail.');
}

/** A context of a provider call that a test makes without a task. */
function callContext(runId: string, now: () => number = Date.now): CallContext {
  return { runId, taskId: 'call-of-the-worker-test', traceId: randomUUID(), deadlineMs: now() + 5_000, reservationId: randomUUID(), signal: new AbortController().signal };
}

/** A frozen dossier with one supported claim and the passage that supports it. A report of it cites one source. */
function dossierOf(runId: string): ResearchDossier {
  const frozenAt = new Date().toISOString();
  const source: SourceSnapshot = { id: 'src_district', runId, url: 'https://goldengate.org/toll', canonicalUrl: 'https://goldengate.org/toll', title: 'District toll page', retrievedAt: frozenAt, provider: 'fixture', captureType: 'full_content', contentHash: 'hash_src_district', contentRef: `content/${runId}/src_district` };
  return {
    runId,
    version: 1,
    frozenAt,
    question: TOPIC,
    plan: { question: TOPIC, requiredQuestions: [], branches: [] },
    claims: [{ id: 'c_toll', runId, version: 1, text: 'A two-axle vehicle pays $9.75.', kind: 'fact', status: 'supported', requiredQuestionIds: [], branchIds: [], evidenceIds: [], contradictionGroupIds: [] }],
    passages: [{ id: 'p_district', sourceId: 'src_district', text: 'A two-axle vehicle pays $9.75.' }],
    links: [{ claimId: 'c_toll', passageId: 'p_district', relation: 'supports' }],
    sources: [source],
    contradictionGroups: [],
    unresolved: [],
    coverage: [],
    verdicts: [],
    citations: citationIndexFor([source]),
    stopReason: 'sufficient',
  };
}

/** The answer of the Messages API to one request: a block of text with `pieces`, then the end of the message. It states 2,000 input tokens and 120 output tokens. */
function anthropicStreamOf(pieces: readonly string[]): Response {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 2_000, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...pieces.map((text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 120 } },
    { type: 'message_stop' },
  ];
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A client that answers each request with one status. It keeps what each request sent, without the body of an answer. */
function stubFetch(reply: number | (() => Response)): { fetch: typeof fetch; seen: { url: string; authorization: string | null; key: string | null; model: unknown }[] } {
  const seen: { url: string; authorization: string | null; key: string | null; model: unknown }[] = [];
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    let model: unknown = null;
    if (typeof init?.body === 'string' && init.body !== '') model = (JSON.parse(init.body) as { model?: unknown }).model ?? null;
    seen.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      authorization: headers.get('authorization'),
      key: headers.get('x-api-key'),
      model,
    });
    return typeof reply === 'number' ? new Response('The provider is not available.', { status: reply }) : reply();
  };
  // The option has the type of the client of the runtime. The stub has its call signature.
  return { fetch: stub as unknown as typeof fetch, seen };
}

/** A pair of a claim and a passage: the passage states another number than the claim. */
const JEV_PAIR = { claim: 'The limit is 300 requests per minute.', passage: 'The service accepts 600 requests per minute on the paid tier.' };

/** The answer of Jev to a question `relation` of a choice among three relations: the passage contradicts the claim at 0.8. */
function jevReply(model: string = MEASURED_JEV_CALIBRATION.version): Response {
  return Response.json({
    model,
    answers: { relation: { type: 'choice', choice: 'contradicts', probabilities: { supports: 0.1, contradicts: 0.8, insufficient: 0.1 } } },
    usage: { input_tokens: 1_000, output_tokens: 100 },
  });
}

/** The answer of Perplexity to a question `relation` of a choice among three relations: the passage contradicts the claim at 0.9. */
function perplexityReply(model: string = MEASURED_PERPLEXITY_CALIBRATION.version): Response {
  return Response.json({
    model,
    answers: { relation: { type: 'choice', choice: 'contradicts', confidence: 0.9, probabilities: { supports: 0.05, contradicts: 0.9, insufficient: 0.05 } } },
    usage: { input_tokens: 1_000 },
  });
}

/**
 * A client that answers the search of each search provider with its recorded answer. The search of Parallel ends
 * `firstMs` after its start, or when its call ends. `seen` names the provider of each request, in their order.
 */
function slowParallelFetch(firstMs: number): { fetch: typeof fetch; seen: string[] } {
  const answerOf = (provider: 'parallel' | 'exa'): Response => {
    const { response } = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', provider, 'search-success.json'), 'utf8')) as {
      response: { status: number; headers: Record<string, string>; body: unknown };
    };
    return new Response(JSON.stringify(response.body), { status: response.status, headers: response.headers });
  };
  const seen: string[] = [];
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const provider = url.includes('exa.ai') ? 'exa' : 'parallel';
    seen.push(provider);
    if (provider === 'exa') return answerOf('exa');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, firstMs);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (init?.signal?.aborted) throw new DOMException('The call ended.', 'AbortError');
    return answerOf('parallel');
  };
  return { fetch: stub as unknown as typeof fetch, seen };
}

/** The ledger of attempts of the database, as one worker process gets it. */
const ledgerOf = (): ProviderAttemptLedger => PostgresStore.open(admin).providerAttempts;

/** The decision provider that the providers of a process make for a run of one calibration. */
function decisionsFor(providers: WorkerProviders, configuration: RunCalibration): DecisionProvider {
  const make = providers.decisionsFor;
  if (make === undefined) throw new Error('The providers of this process make no decision provider for a calibration.');
  // The live mode gives a `DecisionFallback`, which has the three methods of `DecisionProvider`. The fixture mode gives
  // the provider of its fixture adapters.
  return make(configuration) as DecisionProvider;
}

/** The input of a run of a test of the decision provider. Each call has its own idempotency key, so that admission makes a new run. */
const requestOf = (): CreateRunInput => ({ topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: randomUUID() });

/** The ledger of attempts of the database with the budget of each run, as the pools of the worker process get it. */
const budgetedLedgerOf = (): ProviderAttemptLedger => PostgresStore.open(admin).providerAttempts.budgeted(Date.now);

/**
 * The ledger of the database that fails each call of one operation with one error of a provider, before it records
 * the attempt. The caller of a provider wraps that error, and the job adapter reads the wrapped error. The other calls
 * go to the ledger.
 */
function ledgerFailingOn(operation: ProviderOperation, refusal: (input: AttemptStart) => ProviderError): ProviderAttemptLedger {
  const real = ledgerOf();
  return {
    startAttempt: async (input) => {
      if (input.operation === operation) throw refusal(input);
      return real.startAttempt(input);
    },
    finishAttempt: (id, outcome) => real.finishAttempt(id, outcome),
    getAttempt: (id) => real.getAttempt(id),
    listAttempts: (runId) => real.listAttempts(runId),
    summarize: (runId) => real.summarize(runId),
  };
}

/** The refusal of the budget of a run. It has the values that the budgeted ledger states before it records an attempt. */
const budgetRefusalOf = (input: AttemptStart): ProviderError =>
  new ProviderError('provider_rejected', {
    provider: input.provider, operation: input.operation, sent: false, detail: 'run_budget',
    message: 'The run budget refused this provider call.',
  });

/** The ledger of the database that refuses each call of one operation, as the budget of a run refuses it. */
const ledgerRefusing = (operation: ProviderOperation): ProviderAttemptLedger => ledgerFailingOn(operation, budgetRefusalOf);

/**
 * A context of Absurd for a handler that a test calls without a queue. The test scripts the heartbeat, the wait for
 * an event and the timer. The lists tell what the handler did.
 */
interface ContextScript {
  heartbeat?: (beat: number) => Promise<void>;
  awaitEvent?: (name: string, options: { timeout: number }) => Promise<unknown>;
  sleepUntil?: (step: string, date: Date) => Promise<unknown>;
}

interface FakeContext {
  readonly ctx: TaskContext;
  heartbeats(): number;
  /** Each wait of the handler: the name of the event with its timeout, or the timer with its date. */
  waits(): string[];
}

function fakeContext(script: ContextScript = {}): FakeContext {
  let beats = 0;
  const waits: string[] = [];
  const ctx = {
    taskID: randomUUID(),
    heartbeat: async (): Promise<void> => {
      beats += 1;
      await script.heartbeat?.(beats);
    },
    awaitEvent: async (name: string, options: { timeout: number }): Promise<unknown> => {
      waits.push(`event ${name} ${options.timeout}`);
      return script.awaitEvent?.(name, options);
    },
    sleepUntil: async (step: string, date: Date): Promise<unknown> => {
      waits.push(`timer ${step} ${date.toISOString()}`);
      return script.sleepUntil?.(step, date);
    },
  } as unknown as TaskContext;
  return { ctx, heartbeats: () => beats, waits: () => [...waits] };
}

/** The handler of the coordinator on the store with the signal, with the loop of the test. */
function kernel(loop: RunLoop, patch: Partial<CoordinatorDependencies> = {}): { handler: (params: TaskParameters, ctx: TaskContext) => Promise<unknown>; dispatched: StoredTask[] } {
  const dispatched: StoredTask[] = [];
  const handler = createCoordinatorHandler({
    store: signalStore,
    loop,
    settings: WORKER_SETTINGS,
    log: captureLog().log,
    now: Date.now,
    dispatch: async (task) => {
      dispatched.push(task);
    },
    cancel: async () => undefined,
    ...patch,
  });
  return { handler: handler as (params: TaskParameters, ctx: TaskContext) => Promise<unknown>, dispatched };
}

/** A run in research with branch tasks that workers started and did not end. */
async function runWithOpenTasks(taskKeys: string[]): Promise<ResearchRun> {
  const run = await newRun();
  await service.advanceRun(run.id, { to: 'researching' });
  for (const taskKey of taskKeys) {
    await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1 });
    await service.startTask(run.id, taskKey, { queueName: 'research.branch', absurdTaskId: randomUUID() });
  }
  return run;
}

/** The operations of the service with a count of the operations that write. The handler of a job does its bookkeeping with three operations that read or record a task. */
function spyOperations(): { operations: ResearchOperations; writes: () => string[] } {
  const BOOKKEEPING = ['loadRun', 'startTask', 'endTask'];
  const writes: string[] = [];
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(service) as object).filter((name) => name !== 'constructor');
  const target = service as unknown as Record<string, (...args: unknown[]) => unknown>;
  const operations = Object.fromEntries(
    methods.map((name) => [
      name,
      (...args: unknown[]) => {
        if (!BOOKKEEPING.includes(name)) writes.push(name);
        return target[name](...args);
      },
    ]),
  ) as unknown as ResearchOperations;
  return { operations, writes: () => [...writes] };
}

/** The handler of one kind of job on the operations of the test. */
function jobHandler(taskType: Exclude<WorkerTaskType, 'research.run'>, providers: WorkerProviders, patch: Partial<JobHandlerDependencies> = {}): { handler: (params: TaskParameters, ctx: TaskContext) => Promise<TaskOutcome>; log: Log } {
  const log = captureLog();
  const handler = createJobHandler(taskType, { operations: service, providers, settings: WORKER_SETTINGS, log: log.log, now: Date.now, ...patch });
  return { handler, log };
}

/** Admits a task of a job and gives its parameters for the handler. */
async function admitJob(run: ResearchRun, taskType: Exclude<WorkerTaskType, 'research.run'>, objective: unknown, input: Record<string, unknown>): Promise<TaskParameters> {
  const taskKey = jobTaskKey(taskType, run.id, objective, 1);
  await store.tasks.admit({ runId: run.id, taskType, taskKey, attempt: 1, input });
  return { runId: run.id, taskKey, attempt: 1 };
}

/** A run in research with its plan in the ledger. `patch` changes the request of the run. */
async function plannedRun(providers: WorkerProviders, patch: Record<string, unknown> = {}): Promise<{ run: ResearchRun; plan: ResearchPlan }> {
  const run = await newRun(patch);
  await service.advanceRun(run.id, { to: 'researching' });
  const plan = await providers.research.plan(run.request.topic, callContext(run.id));
  await service.setPlan(run.id, { plan });
  return { run, plan };
}

/** Runs one branch of the plan through the handler of a branch task and gives the record of the task. */
async function runBranch(run: ResearchRun, branch: ResearchPlan['branches'][number], queries: readonly string[], handler: (params: TaskParameters, ctx: TaskContext) => Promise<TaskOutcome>): Promise<StoredTask> {
  const work = { branchId: branch.id, objective: branch.objective, queries, round: 1 };
  const taskKey = jobTaskKey('research.branch', run.id, work, 1);
  await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1, input: work });
  const outcome = await handler({ runId: run.id, taskKey, attempt: 1 }, fakeContext().ctx);
  expect(outcome.ok).toBe(true);
  return (await store.tasks.get(run.id, taskKey)) as StoredTask;
}

/** A lock of the run row that a test holds. `pid` is the process of PostgreSQL that holds the lock. */
interface HeldRow {
  readonly pid: number;
  release(): Promise<void>;
}

/** Takes one lock of the run row in a transaction of the test. A handler that starts the task of the run waits for it. */
async function holdRunRow(runId: string): Promise<HeldRow> {
  const holder = await admin.connect();
  await holder.query('begin');
  const locked = await holder.query<{ pid: number }>('select pg_backend_pid() as pid from research_runs where id = $1 for update', [runId]);
  let freed = false;
  const release = async (): Promise<void> => {
    if (freed) return;
    freed = true;
    heldLocks.delete(release);
    await holder.query('rollback').catch(() => undefined);
    holder.release();
  };
  heldLocks.add(release);
  return { pid: locked.rows[0]?.pid ?? 0, release };
}

/** The sessions of the database that wait for a lock that the holder has. */
async function sessionsBlockedBy(holder: HeldRow): Promise<number> {
  const result = await admin.query<{ count: number }>(
    'select count(*)::int as count from pg_stat_activity where datname = current_database() and $1::int = any(pg_blocking_pids(pid))',
    [holder.pid],
  );
  return result.rows[0]?.count ?? 0;
}

/** A gate on the heartbeats of one task of Absurd. */
interface HeartbeatGate {
  /** How many heartbeats of the task came to the gate. */
  readonly count: number;
  /** Lets each heartbeat go. A heartbeat that comes later goes at once. */
  open(): void;
  /** Puts the method of the SDK back. */
  restore(): void;
}

/**
 * Counts the heartbeats of the handler of one task of Absurd. A closed gate holds each heartbeat until the test opens
 * it, and a heartbeat that the gate holds reaches no database. The first heartbeat of a handler proves its claim before
 * the handler writes: a test puts an action of its own before that heartbeat with a closed gate, or it proves with an
 * open gate that the handler sent that heartbeat.
 */
function gateHeartbeatsOf(absurdTaskId: string, open = false): HeartbeatGate {
  const heartbeat = TaskContext.prototype.heartbeat;
  let count = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  if (open) release();
  const state: HeartbeatGate = {
    get count() {
      return count;
    },
    open: release,
    restore: () => undefined,
  };
  const spy = spyOn(TaskContext.prototype, 'heartbeat').mockImplementation(async function (this: TaskContext, ...args: Parameters<typeof heartbeat>) {
    if (this.taskID === absurdTaskId) {
      count += 1;
      await gate;
    }
    return heartbeat.apply(this, args);
  });
  state.restore = () => spy.mockRestore();
  return state;
}

/** A worker that serves no queue and that runs the reconciler only when the test calls it. */
const manual = (): Promise<WorkerHandle> => startInProcess({ queues: [], settings: { reconcileIntervalMs: 3_600_000 } });

/**
 * Puts the first task of the coordinator of the run in its queue, and gives its identifier of Absurd. The pass of the
 * reconciler of a worker that serves no queue does it, as a process does it for a run that a client made.
 */
async function dispatchCoordinator(run: ResearchRun): Promise<string> {
  await (await manual()).reconcile();
  const record = (await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))) as StoredTask;
  expect(record).toMatchObject({ state: 'queued', queueName: COORDINATOR_QUEUE });
  return record.absurdTaskId as string;
}

describe('the keys and the settings of the worker pools', () => {
  test('the key of a job is stable: the run, the objective and the attempt give the same key on each computation', () => {
    const objective = { branchId: 'b-cost-shares', objective: 'Find the shares.', queries: ['a', 'b'], round: 1 };
    const key = jobTaskKey('research.branch', 'run_1', objective, 1);
    expect(key).toBe(jobTaskKey('research.branch', 'run_1', objective, 1));
    // The keys of the objective have no fixed order in the stored input: the digest reads them in the order of the code points.
    const reordered = { round: 1, queries: ['a', 'b'], objective: 'Find the shares.', branchId: 'b-cost-shares' };
    expect(jobTaskKey('research.branch', 'run_1', reordered, 1)).toBe(key);
    expect(key).toBe(`branch:run_1:${jobTaskKey('research.branch', 'run_1', objective, 1).split(':')[2]}:1`);
    expect(key.length).toBeLessThan(128);
    for (const other of [
      jobTaskKey('research.branch', 'run_2', objective, 1),
      jobTaskKey('research.branch', 'run_1', { ...objective, round: 2 }, 1),
      jobTaskKey('research.branch', 'run_1', objective, 2),
      jobTaskKey('research.verify', 'run_1', objective, 1),
      // A change of the objective of the work gives another key, so the new work is another task.
      jobTaskKey('research.branch', 'run_1', { ...objective, objective: 'Find the other shares.' }, 1),
    ]) {
      expect(other).not.toBe(key);
    }
    expect(() => jobTaskKey('research.plan', 'run_1', 'a question', 0)).toThrow(RangeError);
  });

  test('the key of a coordinator task has the segment', () => {
    expect(coordinatorTaskKey('run_1', 1)).toBe('coord:run_1:1');
    expect(coordinatorTaskKey('run_1', 3)).toBe('coord:run_1:3');
  });

  test('the settings are the values that the spike of the coordinator proved, and each queue name is valid', () => {
    expect(WORKER_SETTINGS.claimTimeoutSeconds).toBe(2);
    expect(WORKER_SETTINGS.fatalOnLeaseTimeout).toBe(false);
    expect(WORKER_SETTINGS.coordinatorMaxAttempts).toBe(25);
    expect(WORKER_SETTINGS.jobMaxAttempts).toBe(10);
    for (const taskType of WORKER_TASK_TYPES) {
      // The limit of the name of a queue in Absurd 0.5.1 is 57 bytes.
      expect(Buffer.byteLength(taskType, 'utf8')).toBeLessThanOrEqual(57);
      expect(WORKER_SETTINGS.concurrency[taskType]).toBeGreaterThan(0);
    }
    expect(WORKER_TASK_TYPES).toEqual(['research.run', 'research.plan', 'research.branch', 'research.synthesize', 'research.verify']);
  });

  test('the deployment setting names the mode, and a value that is no mode refuses the start', async () => {
    expect(providerModeOf(undefined)).toBe('live');
    expect(providerModeOf('')).toBe('live');
    expect(providerModeOf('fixture')).toBe('fixture');
    expect(providerModeOf('live')).toBe('live');
    // A value that is no mode refuses the start of the process.
    const refused = await errorOf<ProviderError>(() => providerModeOf('record'));
    expect(refused).toBeInstanceOf(ProviderError);
    expect(refused).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'PROVIDER_MODE', sent: false });
    expect(WORKER_ENVIRONMENT).toEqual({
      providerMode: 'PROVIDER_MODE',
      queues: 'WORKER_QUEUES',
      branchConcurrency: 'WORKER_BRANCH_CONCURRENCY',
      researchModel: 'RESEARCH_MODEL',
      researchProvider: 'RESEARCH_PROVIDER',
      researchBaseUrl: 'RESEARCH_BASE_URL',
      inferenceProfile: 'INFERENCE_PROFILE',
      decisionProvider: 'DECISION_PROVIDER',
      decisionBaseUrl: 'DECISION_BASE_URL',
      localRuntimeLimit: 'LOCAL_RUNTIME_MAX_INFLIGHT',
      callBudget: 'WORKER_CALL_BUDGET_MS',
      refusedLinkPatterns: 'SEARCH_REFUSED_LINK_PATTERNS',
      decisionModel: 'DECISION_MODEL',
      decisionApiKey: 'TYPESAFE_API_KEY',
      perplexityApiKey: 'PERPLEXITY_API_KEY',
      frontierProvider: 'FRONTIER_PROVIDER',
      frontierModel: 'FRONTIER_MODEL',
      frontierApiKey: 'ANTHROPIC_API_KEY',
    });
  });
});

describe('the composition root of the worker process', () => {
  test('the fixture mode makes the fixture adapters with one clock and one ledger, and it makes no live adapter', async () => {
    const OFFSET = 7 * 24 * 3_600_000;
    const clock = (): number => Date.now() + OFFSET;
    const network = stubFetch(503);
    const run = await newRun();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: clock, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch: network.fetch });

    expect(providers.mode).toBe('fixture');
    expect(providers.label).toBe(FIXTURE_MODE_LABEL);
    expect(providers.retrieval.default.name).toBe('fixture');
    expect(providers.retrieval.complementary).toBeUndefined();
    // The fixture mode made no adapter of a hosted provider.
    expect((providers.research as { provider?: string }).provider).not.toBe('cerebras');
    expect((providers.retrieval.default.search as { provider?: string }).provider).not.toBe('parallel');
    const plan = await providers.research.plan(TOPIC, callContext(run.id, clock));
    expect(plan.branches.length).toBeGreaterThan(0);
    const found = await providers.retrieval.retrieve({ query: TOPIC }, callContext(run.id, clock));
    expect(found.results.length).toBeGreaterThan(0);
    expect(found.results.map((result) => result.provider)).toEqual(found.results.map(() => 'fixture'));

    // The keys of the environment do nothing in the fixture mode: no request went out.
    expect(network.seen).toEqual([]);
    // One ledger: the adapters write their attempts to the ledger of the process.
    expect((await attemptsOf(run.id)).map((row) => `${row.provider}:${row.operation}`)).toEqual(['fixture:plan', 'fixture:search']);
    // One clock: each attempt started at the time of the clock of the process, and not at the clock of the system.
    for (const row of await attemptsOf(run.id)) {
      expect(row.started_at_ms).toBeGreaterThan(clock() - 5_000);
      expect(row.started_at_ms).toBeLessThanOrEqual(clock());
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the fixture mode seals the calibration of its fixture decision provider, and that provider answers each run', async () => {
    const network = stubFetch(503);
    const worker = await startInProcess({ queues: [], providers: { fetch: network.fetch } });
    // The policy of the fixture mode names its decision provider in the calibration that it seals into a run.
    expect(worker.providers.writerPolicy.calibration).toEqual(FIXTURE_DECISION_CALIBRATION);
    const created = await worker.operations.createRun(OWNER, requestOf());
    await worker.operations.advanceRun(created.id, { to: 'researching' });
    const run = await runOf(created.id);
    expect(run.configuration.calibration).toEqual(FIXTURE_DECISION_CALIBRATION);
    // The fixture decision provider implements `DecisionProvider` only. It has no fallback, and it has the ledger and
    // the clock of the process.
    const decisions = decisionsFor(worker.providers, run.configuration);
    expect(worker.providers.decisions).toBe(decisions);
    expect(Object.keys(decisions).sort()).toEqual(['classify', 'judge', 'score']);
    expect(await decisions.judge({ claim: TOPIC, passage: TOPIC }, callContext(run.id))).toEqual({ label: 'supports', score: 1 });
    expect((await attemptsOf(run.id)).map((row) => `${row.provider}:${row.operation}:${row.status}`)).toEqual(['fixture:judge:succeeded']);
    // The fixture adapters stand in for the hosted adapters. A run of another calibration, for example a run that the
    // API sealed with the calibration of Jev, gets the same provider.
    expect(decisionsFor(worker.providers, { calibration: deploymentConfiguration({}).calibration })).toBe(decisions);
    // The fixture mode makes no request to a hosted provider.
    expect(network.seen).toEqual([]);
    await worker.operations.cancelRun(OWNER, run.id);

    // A text model that the caller gives writes the reports. The policy of that process seals the same calibration.
    const model: TextModel = { provider: 'test', model: 'writer-1', async *streamText(): AsyncGenerator<string, void, void> {} };
    const withWriter = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: model } });
    expect(withWriter.writerPolicy).toEqual({ writerModes: ['default'], research: { provider: 'test', model: 'writer-1' }, frontier: null, calibration: FIXTURE_DECISION_CALIBRATION });
  }, DATABASE);

  test('Jev uses the measured configuration and the clock and ledger of the worker', async () => {
    const network = stubFetch(() => jevReply());
    const clock = (): number => Date.now() + 60_000;
    const worker = await startInProcess({ mode: 'live', queues: [], now: clock, providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch: network.fetch } });
    const created = await worker.operations.createRun(OWNER, requestOf());
    // The budget of a run admits a call of a decision provider when the run is in research.
    await worker.operations.advanceRun(created.id, { to: 'researching' });
    const run = await runOf(created.id);
    // The policy of the process seals the calibration of the measured model into the run.
    expect(run.configuration.calibration).toEqual(MEASURED_JEV_CALIBRATION);
    const decisions = decisionsFor(worker.providers, run.configuration);
    expect(worker.providers.decisions).toBe(decisions);
    const context = callContext(run.id, clock);
    // The response names the version of the calibration, so its threshold applies and the judgment is certain.
    expect(await decisions.judge(JEV_PAIR, context)).toEqual({ label: 'contradicts', score: 0.8 });
    expect(network.seen).toEqual([{ url: MEASURED_JEV_CONFIGURATION.endpoint, model: MEASURED_JEV_CONFIGURATION.model, authorization: `Bearer ${TEST_KEY}`, key: null }]);
    const attempts = await ledgerOf().listAttempts(run.id);
    expect(attempts).toMatchObject([
      { provider: 'jev', operation: 'judge', status: 'succeeded', reservationId: context.reservationId, timeoutMs: MEASURED_JEV_CONFIGURATION.timeouts.answerMs, charge: { costMicroUsd: 42 } },
    ]);
    expect(attempts[0].startedAtMs).toBeGreaterThan(clock() - 5_000);
    expect(attempts[0].startedAtMs).toBeLessThanOrEqual(clock());
    // The key is in no line of the log of the process.
    expect(textOf(worker)).not.toContain(TEST_KEY);
    await worker.operations.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('Perplexity reads its own key, and it uses the measured configuration, the calibration of its model, and the clock and ledger of the worker', async () => {
    const PERPLEXITY_KEY = 'test-key-of-perplexity-in-the-worker-test';
    const arrived: number[] = [];
    const network = stubFetch(() => {
      arrived.push(Date.now());
      return perplexityReply();
    });
    const clock = (): number => Date.now() + 60_000;
    // The worker reads the key of the adapter that `DECISION_PROVIDER` names. The key of Jev is absent.
    const worker = await startInProcess({ mode: 'live', queues: [], now: clock, providers: { decisionProvider: 'perplexity', researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: undefined, perplexityApiKey: PERPLEXITY_KEY, fetch: network.fetch } });
    const created = await worker.operations.createRun(OWNER, requestOf());
    // The budget of a run admits a call of a decision provider when the run is in research.
    await worker.operations.advanceRun(created.id, { to: 'researching' });
    const run = await runOf(created.id);
    // The policy of the process seals the calibration of the measured model of Perplexity into the run.
    expect(run.configuration.calibration).toEqual(MEASURED_PERPLEXITY_CALIBRATION);
    const decisions = decisionsFor(worker.providers, run.configuration);
    expect(worker.providers.decisions).toBe(decisions);
    const context = callContext(run.id, clock);
    // The response names the model of the calibration, and the probability of its label is above the cutoff of
    // `claim_relation`, so the judgment is certain.
    expect(await decisions.judge(JEV_PAIR, context)).toEqual({ label: 'contradicts', score: 0.9 });
    expect(network.seen).toEqual([{ url: MEASURED_PERPLEXITY_CONFIGURATION.endpoint, model: MEASURED_PERPLEXITY_CONFIGURATION.model, authorization: `Bearer ${PERPLEXITY_KEY}`, key: null }]);
    const attempts = await ledgerOf().listAttempts(run.id);
    expect(attempts).toMatchObject([
      {
        provider: 'perplexity',
        model: MEASURED_PERPLEXITY_CALIBRATION.modelId,
        operation: 'judge',
        status: 'succeeded',
        reservationId: context.reservationId,
        // The price list has the input tokens only: 1,000 tokens at 20,000 micro-USD for a million.
        charge: { kind: 'estimated', costMicroUsd: 20 },
      },
    ]);
    // The timeout of the configuration is 30 seconds. The deadline of this call is nearer, and it caps the timeout.
    expect(attempts[0]?.timeoutMs).toBeGreaterThan(4_000);
    expect(attempts[0]?.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(attempts[0].startedAtMs).toBeGreaterThan(clock() - 5_000);
    expect(attempts[0].startedAtMs).toBeLessThanOrEqual(clock());
    // No key is in a line of the log of the process.
    expect(textOf(worker)).not.toContain(PERPLEXITY_KEY);
    expect(textOf(worker)).not.toContain(TEST_KEY);

    // The requests of the process go out in the limit of the rate of the provider. Twelve calls go together: the first
    // ten go at once, and the eleventh goes after the end of the window of the first. Each call has its own task,
    // because the ledger answers a repeated request of one task with the answer that it keeps.
    const calls = Array.from({ length: 12 }, (_, index) => ({ ...callContext(run.id, clock), taskId: `call-of-the-rate-test-${index}` }));
    await Promise.all(calls.map((call) => decisions.judge(JEV_PAIR, call)));
    expect(arrived).toHaveLength(13);
    expect(arrived[11]! - arrived[1]!).toBeGreaterThanOrEqual(PERPLEXITY_RATE.windowMs - 5);
    await worker.operations.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('Jev makes one provider for each sealed calibration, and it refuses a calibration that is not valid', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const network = stubFetch(() => jevReply());
    const thresholds = { claim_relation: 0.95, intent: 0.7 };
    const policy = { ...DEPLOYMENT, research: { provider: 'cerebras', model: MEASURED_CEREBRAS_CONFIGURATION.model }, calibration: { ...MEASURED_JEV_CALIBRATION, thresholds } };
    // An empty `DECISION_PROVIDER` selects `jev`.
    const providers = makeProviders({ mode: 'live', environment: 'test', ledger, now: Date.now, decisionProvider: '', researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, writerPolicy: policy, fetch: network.fetch });
    const admit = (id: string, configuration = policy): ResearchRun => {
      const admitted = admitRun(OWNER, { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' } }, configuration, { id, createdAt: new Date().toISOString() });
      if (!admitted.success) throw new Error('The admission refused the run.');
      return admitted.run;
    };
    const first = admit('first');
    // Admission seals a copy of the calibration. Another order of the keys of the thresholds is the same calibration.
    const same = admit('same', { ...policy, calibration: { ...policy.calibration, thresholds: { intent: 0.7, claim_relation: 0.95 } } });
    thresholds.claim_relation = 0.7;
    const distinct = admit('distinct');
    const decisions = decisionsFor(providers, first.configuration);
    expect(providers.decisions).toBe(decisions);
    expect(decisionsFor(providers, same.configuration)).toBe(decisions);
    const other = decisionsFor(providers, distinct.configuration);
    expect(other).not.toBe(decisions);
    // Each provider keeps the calibration of its runs: the thresholds of the first do not apply to the other.
    expect(await decisions.judge(JEV_PAIR, callContext(first.id))).toEqual({ label: 'contradicts', score: 0.8, uncertain: true });
    expect(await other.judge(JEV_PAIR, callContext(distinct.id))).toEqual({ label: 'contradicts', score: 0.8 });
    // The adapter validates a sealed calibration: `providerId` is `jev`, `modelId` is the model of the request, and
    // each threshold is from 0 to 1. It sends nothing for a calibration that it refuses.
    for (const [patch, detail] of [
      [{ providerId: 'other' }, 'options.calibration'],
      [{ modelId: 'another-model' }, 'options.calibration.modelId'],
      [{ thresholds: { claim_relation: 1.01 } }, 'options.calibration'],
    ] as const) {
      const error = await errorOf<ProviderError>(() => decisionsFor(providers, { calibration: { ...first.configuration.calibration, ...patch } }));
      expect(error).toMatchObject({ code: 'adapter_error', provider: 'jev', operation: 'configure', detail, sent: false });
    }
    expect(network.seen).toHaveLength(2);
  }, DATABASE);

  test('Jev uses the deployment configuration and reads the key and the selected model from the environment', async () => {
    const model = 'deployment-jev';
    const network = stubFetch(() => jevReply(model));
    const jevConfiguration = {
      endpoint: 'https://jev.example.test/v1/systemone',
      model: 'jev-from-configuration',
      prices: { effectiveDate: '2026-11-30', tokens: { input: 1_000_000, output: 2_000_000 } },
      timeouts: { answerMs: 1_234 },
      context: { requestTokens: 900, questionTokens: 850 },
    };
    // The process reads the three variables of the environment at its start.
    const env = process.env;
    let starting: Promise<WorkerHandle>;
    try {
      process.env = { DECISION_PROVIDER: 'jev', DECISION_MODEL: model, TYPESAFE_API_KEY: TEST_KEY };
      starting = startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: undefined, jevConfiguration, fetch: network.fetch } });
    } finally {
      process.env = env;
    }
    const worker = await starting;
    const created = await worker.operations.createRun(OWNER, requestOf());
    // The budget of a run admits a call of a decision provider when the run is in research.
    await worker.operations.advanceRun(created.id, { to: 'researching' });
    const run = await runOf(created.id);
    // `DECISION_MODEL` replaces the model of the configuration. No one knows the version that answers that name, so
    // the calibration states no threshold and each judgment is uncertain.
    expect(run.configuration.calibration).toEqual({ providerId: 'jev', modelId: model, version: model, thresholds: {} });
    const decisions = decisionsFor(worker.providers, run.configuration);
    expect(await decisions.judge(JEV_PAIR, callContext(run.id))).toEqual({ label: 'contradicts', score: 0.8, uncertain: true });
    // The context of the configuration applies: a request above it is a defect that the adapter states before it sends.
    const overContext = await errorOf<ProviderError>(() => decisions.judge({ ...JEV_PAIR, passage: 'word '.repeat(1_000) }, callContext(run.id)));
    expect(overContext).toMatchObject({ code: 'invalid_input', detail: 'request.state', sent: false });
    expect(network.seen).toEqual([{ url: jevConfiguration.endpoint, model, authorization: `Bearer ${TEST_KEY}`, key: null }]);
    // The timeout and the prices come from the configuration.
    expect(await ledgerOf().listAttempts(run.id)).toMatchObject([{ provider: 'jev', timeoutMs: 1_234, charge: { costMicroUsd: 1_200 } }]);
    await worker.operations.cancelRun(OWNER, run.id);

    // A configuration that is not valid stops the start before the process opens a queue, and it sends nothing.
    const invalid = await errorOf<ProviderError>(() =>
      startInProcess({
        mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, jevConfiguration: { ...jevConfiguration, prices: { ...jevConfiguration.prices, effectiveDate: 'invalid' } }, fetch: network.fetch },
      }),
    );
    expect(invalid).toMatchObject({ code: 'adapter_error', provider: 'jev', operation: 'configure', detail: 'options.configuration', sent: false });
    expect(network.seen).toHaveLength(1);
  }, DATABASE);

  test('the Jev fallback uses the research model of the worker only when the hook gives a reservation', async () => {
    const seen: string[] = [];
    const researchAnswer = Response.json({
      model: MEASURED_CEREBRAS_CONFIGURATION.model,
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ relation: 'contradicts', confidence: 0.81 }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 400, completion_tokens: 120 },
    });
    // Jev is not available. Each other request goes to the research model of Cerebras.
    const fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      return url === MEASURED_JEV_CONFIGURATION.endpoint ? new Response('The provider is not available.', { status: 503 }) : researchAnswer;
    }) as typeof globalThis.fetch;
    const needs: FallbackNeed[] = [];
    const reservation = randomUUID();
    const clock = (): number => Date.now() + 60_000;
    const keys = { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY };
    // The hook of the caller admits one call of the fallback, and then no more.
    const worker = await startInProcess({
      mode: 'live', queues: [], now: clock, providers: { ...keys, fetch, reserveDecisionFallback: (need): string | undefined => {
        needs.push(need);
        return needs.length === 1 ? reservation : undefined;
      } },
    });
    const { operations, providers } = worker;
    const created = await operations.createRun(OWNER, requestOf());
    // The budget of a run admits a call of a decision provider when the run is in research. The research loop calls
    // the provider in that stage.
    await operations.advanceRun(created.id, { to: 'researching' });
    const run = await runOf(created.id);
    const decisions = decisionsFor(providers, run.configuration) as DecisionFallback;
    const context = callContext(run.id, clock);
    // The decision provider failed. No rule can judge the pair, so the fallback asks the research model with the
    // reservation of the hook.
    expect(await decisions.judgeClaim(JEV_PAIR, context)).toMatchObject({ source: 'research_model', model: MEASURED_CEREBRAS_CONFIGURATION.model, relation: { label: 'contradicts' } });
    const denied = callContext(context.runId, clock);
    // The hook admitted no second call. The fallback made no call, and the judgment is skipped.
    expect(await decisions.judgeClaim(JEV_PAIR, denied)).toMatchObject({ source: 'skipped', relation: { label: 'insufficient' } });
    expect(needs).toMatchObject([{ context, decisionType: 'claim_relation' }, { context: denied, decisionType: 'claim_relation' }]);
    expect(decisions.fallbacks(context.runId)).toMatchObject([
      { researchCalls: [{ accounted: true, attempts: [{ provider: 'cerebras', reservationId: reservation }] }] },
      { refused: { budget: 1 }, researchCalls: [] },
    ]);
    expect(seen).toEqual([MEASURED_JEV_CONFIGURATION.endpoint, MEASURED_CEREBRAS_CONFIGURATION.endpoint, MEASURED_JEV_CONFIGURATION.endpoint]);
    // Each record of the fallback goes to the log of the process with the cost of its call to the research model (spec.md §5.2).
    const logged = textOf(worker).split('\n').filter((line) => line.includes('the fallback made its judgment')).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logged.map(({ level, runId, taskId, operation, cause, coverage, researchCalls, researchCallsFailed, researchCallsRefused }) => ({ level, runId, taskId, operation, cause, coverage, researchCalls, researchCallsFailed, researchCallsRefused }))).toEqual([
      { level: 'warn', runId: run.id, taskId: context.taskId, operation: 'judgeClaim', cause: 'provider_unavailable', coverage: { deterministic_filter: 0, research_model: 1, skipped: 0 }, researchCalls: 1, researchCallsFailed: 0, researchCallsRefused: { no_research_model: 0, limit: 0, budget: 0 } },
      { level: 'warn', runId: run.id, taskId: context.taskId, operation: 'judgeClaim', cause: 'provider_unavailable', coverage: { deterministic_filter: 0, research_model: 0, skipped: 1 }, researchCalls: 0, researchCallsFailed: 0, researchCallsRefused: { no_research_model: 0, limit: 0, budget: 1 } },
    ]);
    // The call that answered states its charge. The call that the budget refused states none.
    expect(logged.map((line) => line.researchCostMicroUsd)).toEqual([expect.any(Number), 0]);
    expect(logged[0]?.researchCostMicroUsd as number).toBeGreaterThan(0);
    await operations.cancelRun(OWNER, run.id);

    // Without the hook, the budget of the process admits no call. The fallback uses its rules only: a passage that
    // contains the claim supports it, and each other pair has no judgment.
    const withoutHook = makeProviders({ mode: 'live', environment: 'test', ledger: new InMemoryProviderAttemptLedger(), now: clock, ...keys, fetch });
    const rules = decisionsFor(withoutHook, withoutHook.writerPolicy) as DecisionFallback;
    const contained = { claim: 'The tower has 42 floors.', passage: 'The tower has 42 floors.' };
    expect(await rules.judge(contained, callContext('rules-only', clock))).toMatchObject({ label: 'supports', uncertain: true });
    expect(await rules.judge(JEV_PAIR, callContext('rules-only', clock))).toMatchObject({ label: 'insufficient', uncertain: true });
    expect(rules.usageOf('rules-only')).toMatchObject({ researchCalls: 0, researchCallsRefusedBy: { budget: 1 } });
    expect(seen).toHaveLength(5);
  }, DATABASE);

  test('the job adapter gives a task the decision provider of the calibration of its run', async () => {
    // The research model answers with the plan that T018 recorded. Jev is not available, so the fallback of each
    // provider classifies the intake with its rule.
    const recorded = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'cerebras', 'live-plan.json'), 'utf8')) as {
      response: { status: number; headers: Record<string, string>; body: unknown };
    };
    const fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url === MEASURED_JEV_CONFIGURATION.endpoint ? new Response('The provider is not available.', { status: 503 }) : new Response(String(recorded.response.body), { status: recorded.response.status, headers: recorded.response.headers });
    }) as typeof globalThis.fetch;
    const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch } });
    const handler = createJobHandler('research.plan', { operations: worker.operations, providers: worker.providers, settings: WORKER_SETTINGS, log: captureLog().log, now: Date.now });
    const planOf = async (run: ResearchRun): Promise<TaskOutcome> => handler(await admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic }), fakeContext().ctx);
    const own = await worker.operations.createRun(OWNER, requestOf());
    await worker.operations.advanceRun(own.id, { to: 'researching' });
    // A run of another deployment sealed other thresholds. The service of that policy admits it.
    const other = createResearchService({ store, configuration: { ...worker.providers.writerPolicy, calibration: { ...MEASURED_JEV_CALIBRATION, thresholds: { ...MEASURED_JEV_CALIBRATION.thresholds, claim_relation: 0.9 } } } });
    const created = await other.createRun(OWNER, requestOf());
    await worker.operations.advanceRun(created.id, { to: 'researching' });
    const foreign = await runOf(created.id);
    expect((await planOf(await runOf(own.id))).ok).toBe(true);
    expect((await planOf(foreign)).ok).toBe(true);
    const calls = async (runId: string): Promise<string[]> => (await attemptsOf(runId)).map((row) => `${row.provider}:${row.operation}:${row.status}`).sort();
    expect(await calls(own.id)).toEqual(['cerebras:plan:succeeded', 'jev:classify:failed']);
    expect(await calls(foreign.id)).toEqual(['cerebras:plan:succeeded', 'jev:classify:failed']);
    const policyDecisions = worker.providers.decisions as DecisionFallback;
    const otherDecisions = decisionsFor(worker.providers, foreign.configuration) as DecisionFallback;
    expect(otherDecisions).not.toBe(policyDecisions);
    // Each provider of a calibration made the decision of the run of its calibration, and none of the other run.
    expect([policyDecisions.fallbacks(own.id).map((record) => record.operation), policyDecisions.fallbacks(foreign.id)]).toEqual([['classifyIntent'], []]);
    expect([otherDecisions.fallbacks(foreign.id).map((record) => record.operation), otherDecisions.fallbacks(own.id)]).toEqual([['classifyIntent'], []]);

    // A run whose calibration the adapter refuses gets no decision provider. The task fails with the error of the
    // adapter, which names the member, and it makes no call.
    const refused = createResearchService({ store, configuration: { ...worker.providers.writerPolicy, calibration: { providerId: 'cerebras', modelId: MEASURED_CEREBRAS_CONFIGURATION.model, version: '1', thresholds: {} } } });
    const sealed = await refused.createRun(OWNER, requestOf());
    await worker.operations.advanceRun(sealed.id, { to: 'researching' });
    const outcome = await planOf(await runOf(sealed.id));
    expect(outcome).toMatchObject({ ok: false, error: { code: 'adapter_error', provider: 'jev', operation: 'configure', path: 'options.calibration', sent: false, retryable: false } });
    expect(await attemptsOf(sealed.id)).toEqual([]);
    for (const id of [own.id, foreign.id, sealed.id]) await worker.operations.cancelRun(OWNER, id);
  }, DATABASE);

  test('a run that the API admits in the live mode gets the decision provider of the worker without an error of the adapter', async () => {
    const network = stubFetch(() => jevReply());
    // The API process reads the deployment and seals its configuration into each new run.
    const api = await startApi({ databaseUrl: database.url, variables: {}, port: 0, log: captureLog().log });
    try {
      // The worker process of the same deployment reads the same variables.
      const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch: network.fetch } });
      expect(worker.providers.writerPolicy.calibration).toEqual(api.configuration.calibration);
      const answer = await fetch(`${api.server.url.origin}/v1/research-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' } }),
      });
      expect(answer.status).toBe(202);
      const { id } = (await answer.json()) as { id: string };
      const run = await runOf(id);
      expect(run.configuration.calibration).toEqual(MEASURED_JEV_CALIBRATION);
      await worker.operations.advanceRun(id, { to: 'researching' });
      // One rule made the calibration of the API and the calibration of the worker: the run has the provider of the policy.
      const decisions = decisionsFor(worker.providers, run.configuration);
      expect(worker.providers.decisions).toBe(decisions);
      expect(await decisions.judge(JEV_PAIR, callContext(id))).toEqual({ label: 'contradicts', score: 0.8 });
      expect((await attemptsOf(id)).map((row) => `${row.provider}:${row.operation}:${row.status}`)).toEqual(['jev:judge:succeeded']);
      await worker.operations.cancelRun('default', id);

      // `DECISION_MODEL` selects another model. The API and the worker make the same calibration for it, and the
      // placeholder of `.env.example` and an empty value select the model of the measured configuration.
      const selected = 'jev-of-the-deployment';
      expect(deploymentConfiguration({ DECISION_MODEL: selected }).calibration).toEqual({ providerId: 'jev', modelId: selected, version: selected, thresholds: {} });
      expect([deploymentConfiguration({ DECISION_MODEL: 'jev-latest' }).calibration, deploymentConfiguration({ DECISION_MODEL: '<deployment-selected-model-id>' }).calibration, deploymentConfiguration({ DECISION_MODEL: ' ' }).calibration]).toEqual([
        MEASURED_JEV_CALIBRATION,
        MEASURED_JEV_CALIBRATION,
        MEASURED_JEV_CALIBRATION,
      ]);
      const withModel = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionModel: selected } });
      expect(withModel.providers.writerPolicy.calibration).toEqual(jevCalibrationOf(selected));
      expect(withModel.providers.decisions).toBe(decisionsFor(withModel.providers, { calibration: deploymentConfiguration({ DECISION_MODEL: selected }).calibration }));

      // `DECISION_PROVIDER=perplexity` seals the calibration of the Perplexity adapter. `DECISION_MODEL` is empty or
      // names the model that this build knows: an alias moves to a newer model, whose price and calibration this build
      // does not know. The API and the worker stop at that name with the same message.
      const perplexity = { decisionProvider: 'perplexity', researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: undefined, perplexityApiKey: TEST_KEY };
      expect(deploymentConfiguration({ DECISION_PROVIDER: 'perplexity' }).calibration).toEqual(MEASURED_PERPLEXITY_CALIBRATION);
      expect(deploymentConfiguration({ DECISION_PROVIDER: 'perplexity', DECISION_MODEL: MEASURED_PERPLEXITY_CALIBRATION.modelId }).calibration).toEqual(MEASURED_PERPLEXITY_CALIBRATION);
      const onPerplexity = await startInProcess({ mode: 'live', queues: [], providers: perplexity });
      expect(onPerplexity.providers.writerPolicy.calibration).toBe(MEASURED_PERPLEXITY_CALIBRATION);
      expect(onPerplexity.providers.decisions).toBe(decisionsFor(onPerplexity.providers, { calibration: deploymentConfiguration({ DECISION_PROVIDER: 'perplexity' }).calibration }));
      const unknownModel = 'DECISION_MODEL is "pplx-decider-latest". This build knows the price and the calibration of these models of perplexity only: pplx-decider-v1.2.';
      const apiError = await errorOf(() => startApi({ databaseUrl: database.url, variables: { DECISION_PROVIDER: 'perplexity', DECISION_MODEL: 'pplx-decider-latest' }, port: 0, log: captureLog().log }));
      expect((apiError as Error).message).toBe(unknownModel);
      const workerError = await errorOf<ProviderError>(() => startInProcess({ mode: 'live', providers: { ...perplexity, decisionModel: 'pplx-decider-latest' } }));
      expect(workerError).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'DECISION_MODEL', sent: false });
      expect(workerError.message).toBe(unknownModel);

      // A decision provider that no adapter knows stops the API as it stops the worker, and the message names the value.
      for (const name of ['structured-decisions', 'unknown-decisions']) {
        const error = await errorOf(() => startApi({ databaseUrl: database.url, variables: { DECISION_PROVIDER: name }, port: 0, log: captureLog().log }));
        expect(error).toBeInstanceOf(ApiStartError);
        expect((error as Error).message).toBe(`DECISION_PROVIDER is "${name}". This build seals the calibration of "jev", "systemone" and "perplexity" only.`);
      }
    } finally {
      await api.close();
    }
  }, DATABASE);

  test('invalid decision settings stop the worker before it opens a queue', async () => {
    const network = stubFetch(503);
    const pool = spyOn(WorkerPools, 'open');
    try {
      // The key of the decision provider has the rule of the other keys: the error names the variable and no value.
      for (const decisionApiKey of ['', 'bad key']) {
        const error = await errorOf<ProviderError>(() => startInProcess({ mode: 'live', providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey, fetch: network.fetch } }));
        expect(error).toMatchObject({ code: 'adapter_error', provider: 'jev', operation: 'configure', detail: 'TYPESAFE_API_KEY', sent: false });
        expect(error.message).not.toContain('bad key');
      }
      // The key of Perplexity has the rule of the other keys. The key of Jev opens no adapter: `startInProcess` gives
      // that key to each worker, and the error still names the variable of Perplexity.
      for (const perplexityApiKey of ['', 'bad key']) {
        const error = await errorOf<ProviderError>(() => startInProcess({ mode: 'live', providers: { decisionProvider: 'perplexity', researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, perplexityApiKey, fetch: network.fetch } }));
        expect(error).toMatchObject({ code: 'adapter_error', provider: 'perplexity', operation: 'configure', detail: 'PERPLEXITY_API_KEY', sent: false });
        expect(error.message).not.toContain('bad key');
      }
      // A model of Perplexity whose price and calibration this build does not know stops the start. The message names
      // the value and the models that the build knows.
      for (const decisionModel of ['pplx-decider-latest', 'pplx-decider-v1.3']) {
        const error = await errorOf<ProviderError>(() => startInProcess({ mode: 'live', providers: { decisionProvider: 'perplexity', decisionModel, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, perplexityApiKey: TEST_KEY, fetch: network.fetch } }));
        expect(error).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'DECISION_MODEL', sent: false });
        expect(error.message).toBe(`DECISION_MODEL is "${decisionModel}". This build knows the price and the calibration of these models of perplexity only: pplx-decider-v1.2.`);
      }
      // `structured-decisions` is the protocol of vLLM structured decision models, which no adapter of the worker speaks.
      for (const mode of ['live', 'fixture'] as const) {
        const error = await errorOf<ProviderError>(() => startInProcess({ mode, providers: { decisionProvider: 'structured-decisions', fetch: network.fetch } }));
        expect(error).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'DECISION_PROVIDER', sent: false });
        expect(error.message).toBe('DECISION_PROVIDER is "structured-decisions". The worker makes only "jev", "systemone" and "perplexity".');
      }
      expect(pool).not.toHaveBeenCalled();
      expect(network.seen).toEqual([]);
    } finally {
      pool.mockRestore();
    }
  });

  test('the entry reports a missing TypeSafe key and a decision provider that it does not make', async () => {
    const base = { DATABASE_URL: database.url, PROVIDER_MODE: 'live', CEREBRAS_API_KEY: TEST_KEY, PARALLEL_API_KEY: TEST_KEY };
    const missing = await runEntry(base);
    expect(missing.status).toBe(1);
    expect(missing.output).toContain('The worker did not start. ProviderError: TYPESAFE_API_KEY is not set. The live mode of the worker needs the key of the jev provider.');
    // The entry reads the key of the adapter that `DECISION_PROVIDER` names. With no key of Perplexity, it names that variable.
    const perplexity = await runEntry({ ...base, DECISION_PROVIDER: 'perplexity' });
    expect(perplexity.status).toBe(1);
    expect(perplexity.output).toContain('The worker did not start. ProviderError: PERPLEXITY_API_KEY is not set. The live mode of the worker needs the key of the perplexity provider.');
    for (const [mode, name] of [['live', 'structured-decisions'], ['fixture', 'unknown-decisions']] as const) {
      const result = await runEntry({ ...base, TYPESAFE_API_KEY: TEST_KEY, PROVIDER_MODE: mode, DECISION_PROVIDER: name });
      expect(result.status).toBe(1);
      expect(result.output).toContain(`The worker did not start. ProviderError: DECISION_PROVIDER is "${name}"`);
    }
    // The frontier writer needs the key of its provider when `FRONTIER_MODEL` names a model. The entry names the variable.
    const frontier = await runEntry({ ...base, TYPESAFE_API_KEY: TEST_KEY, FRONTIER_MODEL: 'claude-sonnet-5-5' });
    expect(frontier.status).toBe(1);
    expect(frontier.output).toContain('The worker did not start. ProviderError: ANTHROPIC_API_KEY is not set. The live mode of the worker needs the key of the anthropic provider.');
    expect(`${missing.output}${perplexity.output}${frontier.output}`).not.toContain(TEST_KEY);
  }, SLOW);

  test('a local corpus replaces the search adapter of the fixture mode and gets the same ledger and the same clock', async () => {
    const OFFSET = 3 * 24 * 3_600_000;
    const clock = (): number => Date.now() + OFFSET;
    const run = await newRun();
    const providers = makeProviders({
      mode: 'fixture',
      environment: 'test',
      ledger: ledgerOf(),
      now: clock,
      corpus: [{ url: 'https://corpus.example.test/inference', title: 'The price of inference', content: 'Fast inference makes each search of a deep research run cheaper.' }],
    });
    expect(providers.retrieval.default.name).toBe('local_corpus');
    expect((providers.retrieval.default.search as { provider?: string }).provider).toBe('local_corpus');
    expect((providers.research as { provider?: string }).provider).not.toBe('cerebras');
    const found = await providers.retrieval.retrieve({ query: 'inference deep research' }, callContext(run.id, clock));
    expect(found.results.map((result) => result.url)).toEqual(['https://corpus.example.test/inference']);
    await providers.research.plan(TOPIC, callContext(run.id, clock));
    const rows = await attemptsOf(run.id);
    expect(rows.map((row) => `${row.provider}:${row.operation}`)).toEqual(['local_corpus:search', 'fixture:plan']);
    for (const row of rows) expect(row.started_at_ms).toBeGreaterThan(clock() - 5_000);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the fixture mode is never for production: the environment of the option and the variable refuse it', async () => {
    const ledger = ledgerOf();
    const refused = await errorOf<FixtureModeRefusedError>(() => makeProviders({ mode: 'fixture', environment: 'production', ledger, now: Date.now }));
    expect(refused).toBeInstanceOf(FixtureModeRefusedError);
    expect(refused.environment).toBe('production');
    expect(refused.message).toContain('production');

    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const variable = await errorOf(() => makeProviders({ mode: 'fixture', environment: undefined, ledger, now: Date.now }));
      expect(variable).toBeInstanceOf(FixtureModeRefusedError);
      // A worker process that names the fixture mode does not start in production.
      const start = await errorOf(() => startInProcess({ mode: 'fixture', environment: 'production', queues: [] }));
      expect(start).toBeInstanceOf(FixtureModeRefusedError);
      expect(workers).toHaveLength(0);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  }, DATABASE);

  test('the worker writes the label of the fixture mode when it starts', async () => {
    const worker = await startInProcess({ queues: [] });
    expect(worker.mode).toBe('fixture');
    expect(worker.providers.label).toBe(FIXTURE_MODE_LABEL);
    const started = textOf(worker).split('\n').find((line) => line.includes('The worker started in the fixture mode.'));
    expect(started).toContain(`The worker started in the fixture mode. ${FIXTURE_MODE_LABEL}`);
  }, DATABASE);

  test('the adapters of a process reserve each search in the ledger that enforces the budget of the run', async () => {
    const worker = await startInProcess({ queues: [] });
    // The limit of the run permits two searches.
    const run = await newRun({ harness: { type: 'massively_parallel', researchDeadlineMs: 30_000, maxSearchRequests: 2 } });
    await service.advanceRun(run.id, { to: 'researching' });
    // Each search has its own request. A search that repeats the request of an earlier call of the task gets the
    // stored answer of that call, and the budget admits no call for it.
    const [first, second, third] = [{ query: 'search pricing' }, { query: 'token pricing' }, { query: 'cost model' }];
    for (const request of [first, second]) {
      expect((await worker.providers.retrieval.retrieve(request, callContext(run.id))).refusedBy).not.toBe('budget');
    }
    // The third search makes no call. The budget of the run refuses it before its request.
    expect(await worker.providers.retrieval.retrieve(third, callContext(run.id))).toMatchObject({ results: [], refusedBy: 'budget' });
    // The ledger has the two searches. Each row is the reservation of the budget that its call claimed.
    const searches = await admin.query<{ status: string; budget_claimed: boolean }>(
      'select status, budget_claimed from provider_attempts where run_id = $1 and operation = $2 order by start_seq',
      [run.id, 'search'],
    );
    expect(searches.rows).toEqual([{ status: 'succeeded', budget_claimed: true }, { status: 'succeeded', budget_claimed: true }]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the live mode without a key does not start: the error names the variable of the key and shows no key', async () => {
    const ledger = ledgerOf();
    // [the option of the key, the variable of the deployment, the provider]
    for (const [missing, variable, provider] of [
      ['researchApiKey', 'CEREBRAS_API_KEY', 'cerebras'],
      ['searchApiKey', 'PARALLEL_API_KEY', 'parallel'],
      ['decisionApiKey', 'TYPESAFE_API_KEY', 'jev'],
    ] as const) {
      for (const value of ['', undefined]) {
        const refused = await errorOf<ProviderError>(() =>
          makeProviders({ mode: 'live', environment: 'test', ledger, now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, [missing]: value }),
        );
        // A person who starts the worker reads which variable of the deployment to set.
        expect(refused).toBeInstanceOf(ProviderError);
        expect(refused).toMatchObject({
          code: 'adapter_error',
          provider,
          operation: 'configure',
          detail: variable,
          sent: false,
        });
        expect(refused.message).toContain(`${variable} is not set`);
        expect(refused.message).not.toContain(TEST_KEY);
      }
    }
    // A research provider that the worker does not make refuses the start before any adapter is made.
    const other = await errorOf<ProviderError>(() => makeProviders({ mode: 'live', environment: 'test', ledger, now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, researchProvider: 'other', decisionApiKey: TEST_KEY }));
    expect(other).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'RESEARCH_PROVIDER', sent: false });
    expect(other.message).not.toContain(TEST_KEY);
  }, DATABASE);

  test('the live mode with a malformed key does not start: the error names the variable of the key and shows no key', async () => {
    const ledger = ledgerOf();
    // [the option of the key, the variable of the deployment, the provider]
    const KEYS: readonly [string, string, string][] = [
      ['researchApiKey', 'CEREBRAS_API_KEY', 'cerebras'],
      ['searchApiKey', 'PARALLEL_API_KEY', 'parallel'],
      ['exaApiKey', 'EXA_API_KEY', 'exa'],
      ['decisionApiKey', 'TYPESAFE_API_KEY', 'jev'],
    ];
    // [the defect, the value, the pieces of the value that no message states]. A blank value has no piece to look for.
    const DEFECTS: readonly [string, string, readonly string[]][] = [
      ['a space', 'fake-prefix fake-suffix', ['fake-prefix', 'fake-suffix']],
      ['a line end', 'fake-prefix\nfake-suffix', ['fake-prefix', 'fake-suffix']],
      ['a space at the end', 'fake-prefix ', ['fake-prefix']],
      ['a blank text', ' \t ', []],
      ['a control character', 'fake-prefix\u0000fake-suffix', ['fake-prefix', 'fake-suffix']],
      ['a character that is not ASCII', 'fake-préfix', ['fake-pr', 'fix']],
      ['more than 4,096 characters', 'k'.repeat(4_097), ['kkkkkkkk']],
    ];
    for (const [option, variable, provider] of KEYS) {
      for (const [defect, value, pieces] of DEFECTS) {
        const refused = await errorOf<ProviderError>(() =>
          makeProviders({ mode: 'live', environment: 'test', ledger, now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, exaApiKey: TEST_KEY, decisionApiKey: TEST_KEY, [option]: value }),
        );
        // A person who starts the worker reads which variable of the deployment to correct.
        expect([defect, variable, refused.code, refused.provider, refused.operation, refused.detail, refused.sent]).toEqual([
          defect,
          variable,
          'adapter_error',
          provider,
          'configure',
          variable,
          false,
        ]);
        // The message is the same sentence for each value. It names the variable and states the rule.
        const sentence = `${variable} is malformed. A key has 1 to 4,096 visible ASCII characters, with no space and no line end. The live mode of the worker needs the key of the ${provider} provider.`;
        expect([defect, variable, refused.message === sentence]).toEqual([defect, variable, true]);
        for (const piece of pieces) expect([defect, variable, refused.message.includes(piece)]).toEqual([defect, variable, false]);
      }
    }
    // The rule of the worker is that of the adapters. A key of exactly 4,096 visible ASCII characters starts each
    // adapter, and each adapter sends its key unchanged.
    const long = { researchApiKey: 'c'.repeat(4_096), searchApiKey: 'p'.repeat(4_096), exaApiKey: 'e'.repeat(4_096), decisionApiKey: 'j'.repeat(4_096) };
    const network = stubFetch(503);
    const accepted = makeProviders({ mode: 'live', environment: 'test', ledger, now: Date.now, ...long, fetch: network.fetch });
    expect(accepted.retrieval.complementary?.name).toBe('exa');
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await errorOf(() => accepted.research.plan(TOPIC, callContext(run.id)));
    // A semantic query goes to Exa first. Its failure makes the policy switch to Parallel.
    await errorOf(() => accepted.retrieval.retrieve({ query: TOPIC, purpose: 'semantic' }, callContext(run.id)));
    // The decision provider failed, so its fallback answered with a rule. The adapter sent the key unchanged.
    await accepted.decisionsFor?.(accepted.writerPolicy).judge?.(JEV_PAIR, callContext(run.id));
    expect(network.seen.map((seen) => [seen.url, seen.authorization, seen.key])).toEqual([
      [MEASURED_CEREBRAS_CONFIGURATION.endpoint, `Bearer ${long.researchApiKey}`, null],
      ['https://api.exa.ai/search', null, long.exaApiKey],
      ['https://api.parallel.ai/v1/search', null, long.searchApiKey],
      [MEASURED_JEV_CONFIGURATION.endpoint, `Bearer ${long.decisionApiKey}`, null],
    ]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the live mode makes the frontier writer of the deployment on Anthropic, and its policy offers the sota writer', async () => {
    const FRONTIER = 'claude-sonnet-5-5';
    const DRAFT = ['# The toll of the Golden Gate Bridge', 'A two-axle vehicle pays $9.75 [S1].'];
    const network = stubFetch(() => anthropicStreamOf(DRAFT));
    const ledger = new InMemoryProviderAttemptLedger();
    const OFFSET = 4 * 24 * 3_600_000;
    const clock = (): number => Date.now() + OFFSET;
    const base = { mode: 'live' as const, environment: 'test', ledger, now: clock, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, fetch: network.fetch };
    // The deployment selects the model. A space at an end of a value changes nothing.
    const providers = makeProviders({ ...base, frontierProvider: ' anthropic ', frontierModel: ` ${FRONTIER} `, frontierApiKey: TEST_KEY });
    expect(providers.writerPolicy).toEqual({
      writerModes: ['default', 'sota'],
      research: { provider: 'cerebras', model: MEASURED_CEREBRAS_CONFIGURATION.model },
      frontier: { provider: 'anthropic', model: FRONTIER },
      calibration: MEASURED_JEV_CALIBRATION,
    });
    const writers = providers.writers ?? [];
    expect(writers.map(({ selection }) => selection)).toEqual([
      { mode: 'default', provider: 'cerebras', model: MEASURED_CEREBRAS_CONFIGURATION.model },
      { mode: 'sota', provider: 'anthropic', model: FRONTIER },
    ]);
    // The `sota` writer streams a draft through the adapter of Anthropic. The adapter sends the key of Anthropic in the
    // header of that provider, and it records the call in the ledger and at the clock of the process.
    const runId = 'run_frontier_writer';
    const own = callContext(runId, clock);
    const sota = selectReportWriter(writers, { mode: 'sota', provider: 'anthropic', model: FRONTIER });
    const chunks: ReportChunk[] = [];
    for await (const chunk of sota.stream(dossierOf(runId), own, { mode: 'fast', version: 1 })) chunks.push(chunk);
    expect(chunks.map(({ version, offset, text }) => ({ version, offset, text }))).toEqual([
      { version: 1, offset: 0, text: DRAFT[0] },
      { version: 1, offset: [...(DRAFT[0] ?? '')].length, text: DRAFT[1] },
    ]);
    expect(network.seen).toEqual([{ url: ANTHROPIC_ENDPOINT, authorization: null, key: TEST_KEY, model: FRONTIER }]);
    // The charge is the estimate at the prices of the model: 2,000 input tokens at $2 for a million, and 120 output tokens at $10.
    const attempts = await ledger.listAttempts(runId);
    expect(attempts).toMatchObject([
      { provider: 'anthropic', operation: 'synthesize', model: FRONTIER, status: 'succeeded', reservationId: own.reservationId, usage: { inputTokens: 2_000, outputTokens: 120 }, charge: { kind: 'estimated', costMicroUsd: 5_200 } },
    ]);
    expect(attempts[0]?.startedAtMs).toBeLessThanOrEqual(clock());
    expect(attempts[0]?.startedAtMs).toBeGreaterThan(clock() - 5_000);
  });

  test('without a frontier model the live mode offers the default writer only, and a frontier writer that the worker cannot make stops the start', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const network = stubFetch(503);
    const base = { mode: 'live' as const, environment: 'test', ledger, now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, fetch: network.fetch };
    const FRONTIER = 'claude-sonnet-5-5';
    // The process needs no key of Anthropic when `FRONTIER_MODEL` selects no model. The placeholder of `.env.example`
    // and an empty value select none.
    for (const frontierModel of [undefined, '', ' ', '<deployment-selected-model-id>']) {
      const providers = makeProviders({ ...base, frontierModel });
      expect([providers.writerPolicy.writerModes, providers.writerPolicy.frontier, providers.writers?.length]).toEqual([['default'], null, 1]);
    }
    // The key of the frontier provider has the rule of the other keys. The error names the variable and no value.
    for (const frontierApiKey of ['', undefined]) {
      const refused = await errorOf<ProviderError>(() => makeProviders({ ...base, frontierModel: FRONTIER, frontierApiKey }));
      expect(refused).toMatchObject({ code: 'adapter_error', provider: 'anthropic', operation: 'configure', detail: 'ANTHROPIC_API_KEY', sent: false });
      expect(refused.message).toBe('ANTHROPIC_API_KEY is not set. The live mode of the worker needs the key of the anthropic provider.');
    }
    const malformed = await errorOf<ProviderError>(() => makeProviders({ ...base, frontierModel: FRONTIER, frontierApiKey: 'fake-prefix fake-suffix' }));
    expect(malformed).toMatchObject({ code: 'adapter_error', provider: 'anthropic', operation: 'configure', detail: 'ANTHROPIC_API_KEY', sent: false });
    expect(malformed.message).toContain('ANTHROPIC_API_KEY is malformed.');
    expect(malformed.message).not.toContain('fake-prefix');
    // A model whose price this build does not know stops the start: the adapter can state no reservation for it.
    const unknown = await errorOf<ProviderError>(() => makeProviders({ ...base, frontierModel: 'claude-test-writer', frontierApiKey: TEST_KEY }));
    expect(unknown).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'FRONTIER_MODEL', sent: false });
    expect(unknown.message).toBe(`FRONTIER_MODEL is "claude-test-writer". This build knows the price of these models of anthropic only: ${ANTHROPIC_MODELS.join(', ')}.`);
    // A frontier provider that the worker makes no adapter for stops the start, as it stops the API.
    const other = await errorOf<ProviderError>(() => makeProviders({ ...base, frontierModel: FRONTIER, frontierProvider: 'openai', frontierApiKey: TEST_KEY }));
    expect(other).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'FRONTIER_PROVIDER', sent: false });
    expect(other.message).toBe('FRONTIER_PROVIDER is "openai". The worker makes only "anthropic".');
    // The local profile refuses the frontier writer, which is a hosted model.
    const local = await errorOf<ProviderError>(() =>
      makeProviders({
        ...base,
        inferenceProfile: 'local',
        researchProvider: OPENAI_COMPATIBLE_PROVIDER,
        researchBaseUrl: 'http://127.0.0.1:8123/v1',
        researchModel: 'local-research',
        decisionProvider: SYSTEMONE_PROVIDER,
        decisionBaseUrl: 'http://127.0.0.1:8123/v1',
        decisionModel: 'local-decisions',
        decisionApiKey: undefined,
        frontierModel: FRONTIER,
        frontierApiKey: TEST_KEY,
      }),
    );
    expect(local).toMatchObject({ code: 'adapter_error', provider: 'worker', operation: 'configure', detail: 'INFERENCE_PROFILE', sent: false });
    expect(local.message).toContain('INFERENCE_PROFILE is "local", and FRONTIER_MODEL names the hosted writer "claude-sonnet-5-5".');
    // A policy that offers the `sota` writer and no adapter of the deployment for it is a defect of the configuration.
    const defect = await errorOf<ProviderError>(() => makeProviders({ ...base, writerPolicy: { ...DEPLOYMENT, research: { provider: 'cerebras', model: MEASURED_CEREBRAS_CONFIGURATION.model }, writerModes: ['default', 'sota'], frontier: { provider: 'anthropic', model: FRONTIER } } }));
    expect(defect).toMatchObject({ code: 'adapter_error', provider: 'anthropic', operation: 'synthesize', detail: 'configuration.writer.sota', sent: false });
    // No request left the process.
    expect(network.seen).toEqual([]);
  });

  test('a text model of the frontier writer that a test gives makes the policy offer the sota writer', async () => {
    const frontier: TextModel = { provider: 'test', model: 'frontier-1', async *streamText(): AsyncGenerator<string, void, void> {} };
    const base = { mode: 'live' as const, environment: 'test', ledger: new InMemoryProviderAttemptLedger(), now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY };
    // The policy names the model that the test gave, so the writers of the process have it.
    const given = makeProviders({ ...base, textModels: { frontier } });
    expect([given.writerPolicy.writerModes, given.writerPolicy.frontier]).toEqual([['default', 'sota'], { provider: 'test', model: 'frontier-1' }]);
    expect(given.writers?.map(({ selection }) => selection.mode)).toEqual(['default', 'sota']);
    // A policy that the caller states is the policy of the process. The model that the test gave writes no report when
    // that policy offers no `sota` writer.
    const stated = makeProviders({
      ...base,
      writerPolicy: { ...DEPLOYMENT, research: { provider: 'cerebras', model: MEASURED_CEREBRAS_CONFIGURATION.model }, calibration: MEASURED_JEV_CALIBRATION },
      textModels: { frontier },
    });
    expect([stated.writerPolicy.writerModes, stated.writerPolicy.frontier, stated.writers?.map(({ selection }) => selection.mode)]).toEqual([['default'], null, ['default']]);
  });

  test('the worker reads the frontier writer from three variables of the environment, and its log masks the key', async () => {
    const KEY = 'frontier-key-that-no-line-of-a-log-must-name';
    const VARIABLES = { FRONTIER_PROVIDER: 'anthropic', FRONTIER_MODEL: 'claude-sonnet-5-5', ANTHROPIC_API_KEY: KEY } as const;
    const saved = Object.fromEntries(Object.keys(VARIABLES).map((name) => [name, process.env[name]]));
    let worker: WorkerHandle;
    try {
      Object.assign(process.env, VARIABLES);
      worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch: stubFetch(503).fetch } });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect([worker.providers.writerPolicy.writerModes, worker.providers.writerPolicy.frontier]).toEqual([['default', 'sota'], { provider: 'anthropic', model: 'claude-sonnet-5-5' }]);
    expect(textOf(worker)).not.toContain(KEY);
  }, DATABASE);

  test('a run that the API admits with the sota writer gets the frontier writer of the worker of the same deployment', async () => {
    const FRONTIER = 'claude-sonnet-5-5';
    const KEY = 'frontier-key-that-no-line-of-a-log-must-name';
    const network = stubFetch(503);
    const apiLog = captureLog();
    // The API process and the worker process of one deployment read the same variables.
    const api = await startApi({ databaseUrl: database.url, variables: { FRONTIER_MODEL: FRONTIER, ANTHROPIC_API_KEY: KEY }, port: 0, log: apiLog.log });
    try {
      const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, frontierModel: FRONTIER, frontierApiKey: KEY, fetch: network.fetch } });
      expect([worker.providers.writerPolicy.writerModes, worker.providers.writerPolicy.frontier]).toEqual([api.configuration.writerModes, api.configuration.frontier]);
      const answer = await fetch(`${api.server.url.origin}/v1/research-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }),
      });
      expect(answer.status).toBe(202);
      const { id } = (await answer.json()) as { id: string };
      const run = await runOf(id);
      // Admission sealed the selection of the frontier writer into the run, and the worker of the deployment has that writer.
      expect(run.configuration.writer).toEqual({ mode: 'sota', provider: 'anthropic', model: FRONTIER });
      const [sota] = (worker.providers.writers ?? []).filter(({ selection }) => selection.mode === 'sota');
      expect(selectReportWriter(worker.providers.writers ?? [], run.configuration.writer)).toBe(sota?.writer);
      // The start of the two processes and the admission made no call to a provider.
      expect(network.seen).toEqual([]);
      // The key of Anthropic is in no line of the log of the worker and of the API.
      expect([textOf(worker).includes(KEY), apiLog.text().includes(KEY)]).toEqual([false, false]);
      await worker.operations.cancelRun('default', id);
    } finally {
      await api.close();
    }
  }, DATABASE);

  test('the live mode makes the research model of Cerebras and the search adapter of Parallel with the clock and the ledger of the process', async () => {
    const network = stubFetch(503);
    const OFFSET = 2 * 24 * 3_600_000;
    const clock = (): number => Date.now() + OFFSET;
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const worker = await startInProcess({ mode: 'live', queues: [], now: clock, providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch: network.fetch } });
    expect(worker.mode).toBe('live');
    expect(worker.providers.label).toBeNull();
    expect(textOf(worker)).toContain('The worker started in the live mode.');

    // Without `RESEARCH_MODEL`, the adapter uses the model of the measured configuration.
    const research = worker.providers.research as CerebrasResearchModel;
    expect(research.provider).toBe('cerebras');
    expect(research.model).toBe(MEASURED_CEREBRAS_CONFIGURATION.model);
    const search = worker.providers.retrieval.default.search as ParallelSearchProvider;
    expect(search.provider).toBe('parallel');
    expect(worker.providers.retrieval.default.name).toBe('parallel');
    // Without `EXA_API_KEY` the worker makes no adapter of Exa: the policy has one provider.
    expect(worker.providers.retrieval.complementary).toBeUndefined();
    expect(textOf(worker)).toContain('The worker started in the live mode. Search adapters: parallel.');

    // Each adapter sends its key in the header of its provider. A provider that is not available gives a typed error.
    const planFailure = await errorOf<ProviderError>(() => worker.providers.research.plan(TOPIC, callContext(run.id, clock)));
    expect(planFailure).toMatchObject({ code: 'provider_unavailable', provider: 'cerebras', operation: 'plan', sent: true, retryable: true });
    const searchFailure = await errorOf<ProviderError>(() => search.search({ query: TOPIC }, callContext(run.id, clock)));
    expect(searchFailure).toMatchObject({ code: 'provider_unavailable', provider: 'parallel', operation: 'search', sent: true, retryable: true });
    expect(network.seen[0]).toMatchObject({ url: MEASURED_CEREBRAS_CONFIGURATION.endpoint, authorization: `Bearer ${TEST_KEY}`, model: MEASURED_CEREBRAS_CONFIGURATION.model });
    expect(network.seen[1]).toMatchObject({ key: TEST_KEY });

    // One clock and one ledger: the attempts of the two adapters are in the table at the time of the clock.
    const rows = await attemptsOf(run.id);
    expect(rows.map((row) => `${row.provider}:${row.operation}:${row.status}`)).toEqual(['cerebras:plan:failed', 'parallel:search:failed']);
    for (const row of rows) {
      expect(row.started_at_ms).toBeGreaterThan(clock() - 5_000);
      expect(row.started_at_ms).toBeLessThanOrEqual(clock());
    }

    // The key is in no message and in no line of the log of the process.
    const stored = await admin.query('select error, reservation from provider_attempts where run_id = $1', [run.id]);
    for (const text of [planFailure.message, searchFailure.message, String(planFailure.detail ?? ''), textOf(worker), JSON.stringify(stored.rows)]) {
      expect(text).not.toContain(TEST_KEY);
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('without Exa the retrieval policy makes one new attempt on Parallel after a failure, and no more', async () => {
    const network = stubFetch(503);
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, fetch: network.fetch } });
    const startedAt = Date.now();
    const failure = await errorOf<ProviderError>(() => worker.providers.retrieval.retrieve({ query: TOPIC }, callContext(run.id)));
    // The limit of two attempts gives one call and one new call. The new call waits for the backoff and its jitter.
    expect([failure.code, failure.provider]).toEqual(['provider_unavailable', 'parallel']);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
    expect(network.seen.length).toBe(2);
    expect((await attemptsOf(run.id)).map((row) => `${row.provider}:${row.operation}:${row.status}`)).toEqual(['parallel:search:failed', 'parallel:search:failed']);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('with EXA_API_KEY the live mode makes the adapter of Exa, and a failed search of one provider goes to the other', async () => {
    const network = stubFetch(503);
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, exaApiKey: TEST_KEY, fetch: network.fetch } });
    expect(textOf(worker)).toContain('The worker started in the live mode. Search adapters: parallel, exa.');
    expect(worker.providers.retrieval.default.name).toBe('parallel');
    expect(worker.providers.retrieval.complementary?.name).toBe('exa');
    expect((worker.providers.retrieval.complementary?.search as { provider?: string }).provider).toBe('exa');

    // Parallel answers 503. The policy switches to Exa at once, because the other provider has another failure domain.
    const broad = await errorOf<ProviderError>(() => worker.providers.retrieval.retrieve({ query: TOPIC }, callContext(run.id)));
    expect(broad).toMatchObject({ code: 'provider_unavailable', provider: 'exa', operation: 'search', sent: true });
    // A semantic query goes to Exa first. Its failure makes the policy switch to Parallel.
    const semantic = await errorOf<ProviderError>(() => worker.providers.retrieval.retrieve({ query: TOPIC, purpose: 'semantic' }, callContext(run.id)));
    expect(semantic).toMatchObject({ code: 'provider_unavailable', provider: 'parallel', operation: 'search', sent: true });
    expect(network.seen.map((seen) => seen.url)).toEqual([
      'https://api.parallel.ai/v1/search',
      'https://api.exa.ai/search',
      'https://api.exa.ai/search',
      'https://api.parallel.ai/v1/search',
    ]);
    // Each adapter sends its key in the header of its provider.
    expect(network.seen.every((seen) => seen.key === TEST_KEY && seen.authorization === null)).toBe(true);
    expect((await attemptsOf(run.id)).map((row) => `${row.provider}:${row.operation}:${row.status}`)).toEqual([
      'parallel:search:failed',
      'exa:search:failed',
      'exa:search:failed',
      'parallel:search:failed',
    ]);
    // The key is in no message and in no line of the log of the process.
    for (const text of [broad.message, semantic.message, textOf(worker)]) expect(text).not.toContain(TEST_KEY);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the configuration of the retrieval policy that the caller gives reaches the policy', async () => {
    const network = stubFetch(503);
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    // One call for a query. A failed search of Parallel then gets no call to Exa.
    const retrievalConfiguration = structuredClone(DOCUMENTED_RETRIEVAL_CONFIGURATION);
    (retrievalConfiguration.limits as { attempts: number }).attempts = 1;
    const worker = await startInProcess({
      mode: 'live',
      queues: [],
      providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, exaApiKey: TEST_KEY, retrievalConfiguration, fetch: network.fetch },
    });
    expect(worker.providers.retrieval.complementary?.name).toBe('exa');
    const failure = await errorOf<ProviderError>(() => worker.providers.retrieval.retrieve({ query: TOPIC }, callContext(run.id)));
    expect([failure.code, failure.provider, network.seen.map((seen) => seen.url)]).toEqual([
      'provider_unavailable',
      'parallel',
      ['https://api.parallel.ai/v1/search'],
    ]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a critical gap hedges on Exa only with EXA_API_KEY: without the key, one search reaches the network', async () => {
    const GAP = 'Which fare applies on Sunday?';
    // The search of Parallel ends after 1,500 ms. The hedge starts after 20 ms, so a policy with two providers hedges.
    for (const withExa of [false, true]) {
      const network = slowParallelFetch(1_500);
      const run = await newRun();
      await service.advanceRun(run.id, { to: 'researching' });
      const retrievalConfiguration = structuredClone(withExa ? DOCUMENTED_RETRIEVAL_CONFIGURATION : ONE_PROVIDER_RETRIEVAL_CONFIGURATION);
      (retrievalConfiguration.limits as { hedgeDelayMs: number }).hedgeDelayMs = 20;
      const worker = await startInProcess({
        mode: 'live',
        queues: [],
        providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, ...(withExa ? { exaApiKey: TEST_KEY } : {}), retrievalConfiguration, fetch: network.fetch },
      });
      const outcome = await worker.providers.retrieval.retrieve({ query: TOPIC, mode: 'deep', gap: GAP, critical: true }, callContext(run.id));
      // The live mode makes no adapter of Exa without `EXA_API_KEY`. The hedge has no provider to call, and the first
      // answer wins. With the key, the hedge goes to Exa and its answer ends the search of Parallel.
      expect(network.seen).toEqual(withExa ? ['parallel', 'exa'] : ['parallel']);
      expect(outcome.attempts.map(({ provider, kind, outcome: state }) => ({ provider, kind, state }))).toEqual(withExa
        ? [{ provider: 'exa', kind: 'hedge', state: 'succeeded' }, { provider: 'parallel', kind: 'first', state: 'cancelled' }]
        : [{ provider: 'parallel', kind: 'first', state: 'succeeded' }]);
      expect(outcome.results).toHaveLength(withExa ? 2 : 10);
      // The ledger has one attempt for each call that reached a provider, in the order of their start.
      expect((await attemptsOf(run.id)).map((row) => row.provider)).toEqual(withExa ? ['parallel', 'exa'] : ['parallel']);
      await service.cancelRun(OWNER, run.id);
    }
  }, DATABASE);

  test('the configuration of Exa that the caller gives reaches its adapter: one that is not valid stops the start', async () => {
    const network = stubFetch(503);
    const exaConfiguration = structuredClone(DOCUMENTED_EXA_CONFIGURATION);
    (exaConfiguration.limits as { maxResults: number }).maxResults = 0;
    // The composition root makes the providers before it opens a queue, so no worker stays behind.
    const error = await errorOf<ProviderError>(() =>
      startInProcess({
        mode: 'live',
        queues: [],
        providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, exaApiKey: TEST_KEY, exaConfiguration, fetch: network.fetch },
      }),
    );
    expect([error.code, error.provider, error.operation, error.detail, error.sent, network.seen.length]).toEqual([
      'adapter_error',
      'exa',
      'configure',
      'options.configuration',
      false,
      0,
    ]);
    expect(error.message).toContain('The configuration of the Exa adapter is not valid:');
  });

  test('the configuration of Parallel that the caller gives reaches its adapter through the entry: a search goes to its endpoint, and a configuration that is not valid stops the start', async () => {
    const network = stubFetch(503);
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const configuration = structuredClone(DOCUMENTED_PARALLEL_CONFIGURATION);
    configuration.searchEndpoint = 'https://parallel.example.test/v1/search';
    // One call for a query. A failed search gets no new attempt on the same provider. The policy has one provider here.
    const retrievalConfiguration = structuredClone(ONE_PROVIDER_RETRIEVAL_CONFIGURATION);
    (retrievalConfiguration.limits as { attempts: number }).attempts = 1;
    const worker = await startInProcess({
      mode: 'live',
      queues: [],
      providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, parallelConfiguration: configuration, retrievalConfiguration, fetch: network.fetch },
    });
    await errorOf(() => worker.providers.retrieval.retrieve({ query: TOPIC }, callContext(run.id)));
    expect(network.seen.map((seen) => seen.url)).toEqual(['https://parallel.example.test/v1/search']);

    const invalid = structuredClone(DOCUMENTED_PARALLEL_CONFIGURATION);
    invalid.limits.maxResults = 0;
    const error = await errorOf<ProviderError>(() =>
      startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, parallelConfiguration: invalid } }),
    );
    expect([error.code, error.provider, error.operation, error.detail, error.sent]).toEqual(['adapter_error', 'parallel', 'configure', 'options.configuration', false]);
    expect(error.message).toContain('The configuration of the Parallel adapter is not valid:');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the research provider that the caller gives through the entry accepts `cerebras`, and another name refuses the start', async () => {
    const named = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, researchProvider: 'cerebras' } });
    expect(named.mode).toBe('live');
    const refused = await errorOf<ProviderError>(() =>
      startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, researchProvider: 'other' } }),
    );
    expect([refused.code, refused.provider, refused.operation, refused.detail, refused.sent]).toEqual(['adapter_error', 'worker', 'configure', 'RESEARCH_PROVIDER', false]);
    // The providers come before the queue: the process that refused stays behind no worker.
    expect(workers).toHaveLength(1);
  }, DATABASE);

  test('a name of the research model that is blank gives the model of the measured configuration, and another name gives the model of the caller', async () => {
    const modelOf = async (researchModel: string): Promise<unknown> => {
      const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, researchModel } });
      return (worker.providers.research as CerebrasResearchModel).model;
    };
    const measured = MEASURED_CEREBRAS_CONFIGURATION.model;
    expect([await modelOf('   '), await modelOf(measured), await modelOf('another-model')]).toEqual([measured, measured, 'another-model']);
  }, DATABASE);

  test('the entry refuses the fixture mode when the variable of the environment says `production`, also when its option names another environment', async () => {
    const running = workers.length;
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // The option of the helper names the environment `test`. The entry reads the variable of the process beside the option.
      const error = await errorOf(() => startInProcess({ mode: 'fixture', queues: [] }));
      expect(error).toBeInstanceOf(FixtureModeRefusedError);
      expect(error).toMatchObject({ code: 'fixture_mode_refused', environment: 'production' });
      expect(workers).toHaveLength(running);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  }, DATABASE);

  test('a local corpus that the caller gives through the entry replaces the search adapter of the fixture mode', async () => {
    const worker = await startInProcess({
      queues: [],
      providers: { corpus: [{ url: 'https://corpus.example.test/entry', title: 'The entry of the worker', content: 'The composition root gives the corpus of the caller to the providers of the process.' }] },
    });
    expect(worker.mode).toBe('fixture');
    expect(worker.providers.retrieval.default.name).toBe('local_corpus');
    expect((worker.providers.retrieval.default.search as { provider?: string }).provider).toBe('local_corpus');
  }, DATABASE);

  test('the variable of the concurrency of the branch queue gives the number of handlers of a branch: an empty value gives the default, and another value that is not an integer of 1 or more refuses the start', async () => {
    const name = WORKER_ENVIRONMENT.branchConcurrency;
    const before = process.env[name];
    try {
      process.env[name] = '1';
      const one = await startInProcess({ queues: [] });
      expect(one.settings.concurrency['research.branch']).toBe(1);
      // The variable changes the branch queue only.
      expect({ ...one.settings.concurrency, 'research.branch': 0 }).toEqual({ ...WORKER_SETTINGS.concurrency, 'research.branch': 0 });
      for (const value of ['0', '-1', '1.5', 'two']) {
        process.env[name] = value;
        const refused = await errorOf(() => startInProcess({ queues: [] }));
        expect(refused).toBeInstanceOf(WorkerStartError);
        expect(refused.message).toBe(`${name} is "${value}". It must be an integer of 1 or more.`);
      }
      for (const value of ['', '  ']) {
        process.env[name] = value;
        expect((await startInProcess({ queues: [] })).settings.concurrency['research.branch']).toBe(WORKER_SETTINGS.concurrency['research.branch']);
      }
      // Each start that refused made no worker: the three that started are the one with the value 1 and the two with an empty value.
      expect(workers).toHaveLength(3);
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  }, DATABASE);

  test('the variable of the refused links gives the patterns of the links that the search refuses: an empty value gives none, and a value that is no array of regular expressions refuses the start', async () => {
    const name = WORKER_ENVIRONMENT.refusedLinkPatterns;
    const before = process.env[name];
    const patternsOf = async (value: string): Promise<string[]> => {
      process.env[name] = value;
      return (await startInProcess({ queues: [] })).providers.retrieval.refusedLinks.map(String);
    };
    try {
      expect(await patternsOf('["ablations/reports", "steel-dev/atlas"]')).toEqual(['/ablations\\/reports/', '/steel-dev\\/atlas/']);
      expect(await patternsOf('')).toEqual([]);
      expect(await patternsOf('  ')).toEqual([]);
      for (const value of ['ablations/reports', '{"pattern": "a"}', '[1]', '["("]']) {
        process.env[name] = value;
        const refused = await errorOf(() => startInProcess({ queues: [] }));
        expect(refused).toBeInstanceOf(WorkerStartError);
        expect(refused.message).toBe(`${name} is "${value}". It must be a JSON array of regular expressions.`);
      }
      // Each start that refused made no worker: the one with the patterns and the two with an empty value started.
      expect(workers).toHaveLength(3);
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  }, DATABASE);

  test('the model of the deployment replaces the model of the measured configuration and changes nothing else', async () => {
    const network = stubFetch(503);
    const run = await newRun();
    const worker = await startInProcess({ mode: 'live', queues: [], providers: { researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, researchModel: 'model-of-the-deployment', fetch: network.fetch } });
    const research = worker.providers.research as CerebrasResearchModel;
    expect(research.model).toBe('model-of-the-deployment');
    await service.advanceRun(run.id, { to: 'researching' });
    await errorOf(() => worker.providers.research.plan(TOPIC, callContext(run.id)));
    // The endpoint and the options of the request come from the measured configuration.
    expect(network.seen[0]).toMatchObject({ url: MEASURED_CEREBRAS_CONFIGURATION.endpoint, model: 'model-of-the-deployment' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a worker process with a live adapter puts the failure of a provider in the outcome of the task', async () => {
    const network = stubFetch(500);
    const providers = makeProviders({ mode: 'live', environment: 'test', ledger: ledgerOf(), now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, fetch: network.fetch });
    // The run has the policy of the live process. Its calibration is one that the Jev adapter of the process accepts.
    const run = await runOf((await createResearchService({ store, configuration: providers.writerPolicy }).createRun(OWNER, requestOf())).id);
    await service.advanceRun(run.id, { to: 'researching' });
    const params = await admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic });
    const { handler, log } = jobHandler('research.plan', providers);
    const outcome = await handler(params, fakeContext().ctx);
    // The provider answered with an error of its server. The outcome of the task keeps the code and the location, and it
    // says that a new attempt can succeed.
    expect(outcome).toMatchObject({ ok: false, error: { code: 'provider_unavailable', provider: 'cerebras', operation: 'plan', path: 'response.status', sent: true, retryable: true, attemptId: expect.any(String) } });
    expect((await store.tasks.get(run.id, params.taskKey))?.state).toBe('failed');
    expect(JSON.stringify(outcome)).not.toContain(TEST_KEY);
    expect(log.text()).not.toContain(TEST_KEY);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the main entry reports an error of the start and ends with the status 1', async () => {
    const base = { DATABASE_URL: database.url };
    const noKey = await runEntry({ ...base, PROVIDER_MODE: 'live', CEREBRAS_API_KEY: '', PARALLEL_API_KEY: '' });
    expect(noKey.status).toBe(1);
    expect(noKey.output).toContain('The worker did not start. ProviderError: CEREBRAS_API_KEY is not set. The live mode of the worker needs the key of the cerebras provider');
    // The name of the search key comes when the research key is present.
    const noSearchKey = await runEntry({ ...base, PROVIDER_MODE: 'live', CEREBRAS_API_KEY: TEST_KEY, PARALLEL_API_KEY: '' });
    expect(noSearchKey.status).toBe(1);
    expect(noSearchKey.output).toContain('The worker did not start. ProviderError: PARALLEL_API_KEY is not set');
    expect(`${noKey.output}${noSearchKey.output}`).not.toContain(TEST_KEY);
    const noUrl = await runEntry({ PROVIDER_MODE: 'fixture' });
    expect(noUrl.status).toBe(1);
    expect(noUrl.output).toContain('The worker did not start. WorkerStartError: DATABASE_URL is not set');
    const otherMode = await runEntry({ ...base, PROVIDER_MODE: 'record' });
    expect(otherMode.status).toBe(1);
    expect(otherMode.output).toContain('The worker did not start. ProviderError: PROVIDER_MODE is "record"');
    const otherQueue = await runEntry({ ...base, PROVIDER_MODE: 'fixture', WORKER_QUEUES: 'research.other' });
    expect(otherQueue.status).toBe(1);
    expect(otherQueue.output).toContain('The worker did not start. WorkerStartError: WORKER_QUEUES names "research.other"');
    const inProduction = await runEntry({ ...base, PROVIDER_MODE: 'fixture', NODE_ENV: 'production' });
    expect(inProduction.status).toBe(1);
    expect(inProduction.output).toContain('The worker did not start. FixtureModeRefusedError: The fixture mode is not permitted in the environment "production"');
  }, SLOW);

  for (const [variable, provider] of [
    ['CEREBRAS_API_KEY', 'cerebras'],
    ['PARALLEL_API_KEY', 'parallel'],
    ['EXA_API_KEY', 'exa'],
    ['TYPESAFE_API_KEY', 'jev'],
  ] as const) {
    test.each([
      ['a space', 'fake-prefix fake-suffix'],
      ['a line end', 'fake-prefix\nfake-suffix'],
    ])(`the worker start names ${variable} for a key with %s without exposing its value`, async (_label, key) => {
      const result = await runEntry({
        DATABASE_URL: database.url,
        PROVIDER_MODE: 'live',
        CEREBRAS_API_KEY: variable === 'CEREBRAS_API_KEY' ? key : TEST_KEY,
        PARALLEL_API_KEY: variable === 'PARALLEL_API_KEY' ? key : TEST_KEY,
        EXA_API_KEY: variable === 'EXA_API_KEY' ? key : TEST_KEY,
        TYPESAFE_API_KEY: variable === 'TYPESAFE_API_KEY' ? key : TEST_KEY,
      });
      expect(result.status).toBe(1);
      // The output is one line. It names the variable, states the rule and has no part of the value.
      expect(result.output.trim()).toBe(
        `The worker did not start. ProviderError: ${variable} is malformed. A key has 1 to 4,096 visible ASCII characters, with no space and no line end. The live mode of the worker needs the key of the ${provider} provider.`,
      );
    }, SLOW);
  }

  test('the main entry starts the worker in the mode of the deployment and writes the label of the fixture mode', async () => {
    const child = startEntry({ DATABASE_URL: database.url, PROVIDER_MODE: 'fixture', WORKER_QUEUES: '', WORKER_BRANCH_CONCURRENCY: '3' });
    await until(() => (child.output().includes('The worker started in the fixture mode.') ? true : undefined), 20_000, 'the start of the entry');
    const line = child.output().split('\n').find((text) => text.includes('The worker started in the fixture mode.')) as string;
    expect(line).toContain(FIXTURE_MODE_LABEL);
    expect(JSON.parse(line)).toMatchObject({ level: 'info', mode: 'fixture', concurrency: { 'research.branch': 3, 'research.plan': 2 } });
    // A stop that comes at once after that line ends the worker through its handler: the status is 0, and the signal
    // did not end the process with its default action. The signal comes before the read of the queues, so that no
    // wait comes between the line and the signal.
    child.proc.kill('SIGTERM');
    const status = await Promise.race([child.proc.exited, sleep(30_000).then(() => 'timeout' as const)]);
    if (status === 'timeout') {
      child.proc.kill(9);
      throw new Error('The entry of the worker did not end in 30 seconds after SIGTERM.');
    }
    expect(status).toBe(0);
    // The queues stay in the database after the worker ends.
    expect((await admin.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name).sort()).toEqual([...WORKER_TASK_TYPES].sort());
  }, SLOW);

  test('the main entry reads EXA_API_KEY from the environment and names the search adapters of the live mode', async () => {
    // The process has no run to serve, so it calls no provider. The keys are the keys of the test.
    const child = startEntry({ DATABASE_URL: database.url, PROVIDER_MODE: 'live', WORKER_QUEUES: '', CEREBRAS_API_KEY: TEST_KEY, PARALLEL_API_KEY: TEST_KEY, EXA_API_KEY: TEST_KEY, TYPESAFE_API_KEY: TEST_KEY });
    await until(() => (child.output().includes('The worker started in the live mode.') ? true : undefined), 20_000, 'the start of the entry');
    expect(child.output()).toContain('The worker started in the live mode. Search adapters: parallel, exa.');
    expect(child.output()).not.toContain(TEST_KEY);

    // The entry reads `PERPLEXITY_API_KEY` from the environment. With `DECISION_PROVIDER=perplexity`, the worker needs
    // no key of Jev.
    const onPerplexity = startEntry({ DATABASE_URL: database.url, PROVIDER_MODE: 'live', WORKER_QUEUES: '', CEREBRAS_API_KEY: TEST_KEY, PARALLEL_API_KEY: TEST_KEY, DECISION_PROVIDER: 'perplexity', PERPLEXITY_API_KEY: TEST_KEY });
    await until(() => (onPerplexity.output().includes('The worker started in the live mode.') ? true : undefined), 20_000, 'the start of the entry on Perplexity');
    expect(onPerplexity.output()).not.toContain(TEST_KEY);
  }, SLOW);

  test('the file of the environment names the settings of the worker', () => {
    const example = readFileSync(join(ROOT, '.env.example'), 'utf8');
    expect(example).toMatch(/^PROVIDER_MODE=live$/m);
    expect(example).toMatch(/^RESEARCH_PROVIDER=cerebras$/m);
    expect(example).toMatch(/^RESEARCH_MODEL=qwen-3\.8-27b$/m);
    expect(example).toMatch(/^CEREBRAS_API_KEY=$/m);
    // The worker reads the decision provider and its key. `DECISION_MODEL` is optional, so its line stays a comment.
    expect(example).toMatch(/^DECISION_PROVIDER=jev$/m);
    expect(example).toMatch(/^# DECISION_MODEL=<deployment-selected-model-id>$/m);
    expect(example).toMatch(/^TYPESAFE_API_KEY=$/m);
    // The adapter `perplexity` reads its own key. The example names the versioned model that the build knows.
    expect(example).toMatch(/^PERPLEXITY_API_KEY=$/m);
    expect(example).toContain('`DECISION_PROVIDER=perplexity`');
    expect(example).toContain('`pplx-decider-v1.2`');
    expect(example).toContain('eval/calibration/perplexity');
    expect(example).toContain('FIXTURE MODE');
    // The key of Exa is optional, and the example states what the worker does without it.
    expect(example).toMatch(/^EXA_API_KEY=$/m);
    expect(example).toContain('Without `EXA_API_KEY`');
    // The frontier writer is optional. The example states the models that the build makes and the section of the README
    // with its table.
    expect(example).toMatch(/^FRONTIER_PROVIDER=anthropic$/m);
    expect(example).toMatch(/^FRONTIER_MODEL=<deployment-selected-model-id>$/m);
    expect(example).toMatch(/^ANTHROPIC_API_KEY=$/m);
    expect(example).toContain('"The frontier writer"');
    // The example has no key.
    expect(example).not.toMatch(/^(CEREBRAS_API_KEY|PARALLEL_API_KEY|EXA_API_KEY|TYPESAFE_API_KEY|PERPLEXITY_API_KEY|ANTHROPIC_API_KEY)=\S+/m);
  });
});

describe('the completion signal in the store', () => {
  interface SignalRow {
    event_name: string;
    payload: { taskKey?: string } | null;
  }

  const signalsOf = async (runId: string): Promise<{ name: string; generation: number; payload: { taskKey?: string } | null }[]> => {
    const result = await admin.query<SignalRow>(`select event_name, payload from absurd."e_${COORDINATOR_QUEUE}" where event_name like $1`, [`wake:${runId}:%`]);
    return result.rows.map((row) => ({ name: row.event_name, generation: Number(row.event_name.slice(`wake:${runId}:`.length)), payload: row.payload })).sort((first, second) => first.generation - second.generation);
  };

  /** A run with one started task of a plan, for a completion of the test. */
  async function runWithTask(taskKey: string): Promise<ResearchRun> {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey, attempt: 1 });
    await service.startTask(run.id, taskKey, { queueName: 'research.plan', absurdTaskId: randomUUID() });
    return run;
  }

  test('the outcome of a task commits with the event of the wake generation, and the payload names the task', async () => {
    const run = await newRun();
    await store.coordinator.set(run.id, { wakeGeneration: 4 });
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: 'signal-plan-1', attempt: 1 });
    await service.startTask(run.id, 'signal-plan-1', { queueName: 'research.plan', absurdTaskId: randomUUID() });

    const completed = await signalStore.tasks.complete(run.id, 'signal-plan-1', { ok: true, result: { branchIds: ['b-1'] } });
    expect(completed.state).toBe('succeeded');
    expect(completed.resultSeq).toBe(1);
    expect(await signalsOf(run.id)).toEqual([{ name: wakeEventName(run.id, 4), generation: 4, payload: { taskKey: 'signal-plan-1' } }]);

    // A failure of a task is a completion too: the coordinator reads it above its cursor.
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: 'signal-plan-2', attempt: 1 });
    await service.startTask(run.id, 'signal-plan-2', { queueName: 'research.plan', absurdTaskId: randomUUID() });
    await signalStore.tasks.fail(run.id, 'signal-plan-2', { code: 'timeout', retryable: true });
    // The first event of a name wins. The completions of one generation give one event, with the name of the generation.
    expect(await signalsOf(run.id)).toEqual([{ name: wakeEventName(run.id, 4), generation: 4, payload: { taskKey: 'signal-plan-1' } }]);

    // The next generation has a new name, so the coordinator can wait for it.
    await store.coordinator.set(run.id, { wakeGeneration: 5 });
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: 'signal-plan-3', attempt: 1 });
    await service.startTask(run.id, 'signal-plan-3', { queueName: 'research.plan', absurdTaskId: randomUUID() });
    await signalStore.tasks.complete(run.id, 'signal-plan-3', { ok: true, result: {} });
    expect((await signalsOf(run.id)).map((signal) => signal.name)).toEqual([wakeEventName(run.id, 4), wakeEventName(run.id, 5)]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a transaction that rolls back emits nothing, and a store with no signal queue emits nothing', async () => {
    const rolledBack = await runWithTask('signal-rollback');
    const refused = await errorOf(() =>
      signalStore.transaction(async (tx) => {
        await tx.tasks.complete(rolledBack.id, 'signal-rollback', { ok: true, result: {} });
        throw new Error('The transaction of the test rolls back.');
      }),
    );
    expect(refused.message).toBe('The transaction of the test rolls back.');
    expect((await store.tasks.get(rolledBack.id, 'signal-rollback'))?.state).toBe('running');
    expect(await signalsOf(rolledBack.id)).toEqual([]);

    const plain = await runWithTask('signal-plain');
    await store.tasks.complete(plain.id, 'signal-plain', { ok: true, result: {} });
    expect(await signalsOf(plain.id)).toEqual([]);
    for (const run of [rolledBack, plain]) await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a completion that starts while another writer holds the run row waits and emits the name of the generation that the writer stored', async () => {
    const run = await runWithTask('signal-wait');
    const holder = await admin.connect();
    let done = false;
    try {
      await holder.query('begin');
      // The writer of a round stores the next generation while it holds the run row.
      await holder.query('update research_runs set coordinator_wake_generation = 7 where id = $1', [run.id]);
      const completion = signalStore.tasks.complete(run.id, 'signal-wait', { ok: true, result: {} }).then((task) => {
        done = true;
        return task;
      });
      await sleep(300);
      // The completion did not commit: it waits for the lock of the run row.
      expect(done).toBe(false);
      expect((await store.tasks.get(run.id, 'signal-wait'))?.state).toBe('running');
      expect(await signalsOf(run.id)).toEqual([]);
      await holder.query('commit');
      expect((await completion).state).toBe('succeeded');
      // The event has the generation that the coordinator waits for, and not the generation of before the round.
      expect(await signalsOf(run.id)).toEqual([{ name: wakeEventName(run.id, 7), generation: 7, payload: { taskKey: 'signal-wait' } }]);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release();
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the kernel of the coordinator reads the cursor and the epoch on the run row, outside the port of the service', async () => {
    const run = await newRun();
    expect(await store.coordinator.get(run.id)).toEqual({ cursor: 0, wakeGeneration: 0, epoch: 0, status: 'active', deadlineAt: null });
    const taken = await signalStore.coordinator.take(run.id);
    expect(taken?.epoch).toBe(1);
    expect(await signalStore.coordinator.set(run.id, { cursor: 3, wakeGeneration: 2, deadlineAt: '2026-11-29T12:00:00.000Z' })).toEqual({
      cursor: 3,
      wakeGeneration: 2,
      epoch: 1,
      status: 'active',
      deadlineAt: '2026-11-29T12:00:00.000Z',
    });
    // A value that goes back is refused, so a round of an earlier invocation changes nothing.
    const back = await errorOf(() => signalStore.coordinator.set(run.id, { cursor: 2 }));
    expect(back).toMatchObject({ code: 'conflict' });
    // The run has an open task of no coordinator: the list of the runs without a coordinator names it.
    expect(await store.coordinator.withoutCoordinator()).toContain(run.id);
    // The port of the service has no member for the cursor of the coordinator.
    for (const member of ['coordinator', 'get', 'set', 'take', 'withoutCoordinator']) expect(member in (store as unknown as Record<string, unknown>)).toBe(member === 'coordinator');
    expect(Object.keys(store.runs).sort()).toEqual(['countActive', 'create', 'delete', 'deleteExpired', 'find', 'head', 'list', 'lock', 'lockOwner', 'sealIntake', 'update']);
    // `head` gives the run alone: no member of the port gives the cursor or the epoch.
    expect(Object.keys((await store.runs.head(run.id)) ?? {})).toEqual(['run']);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

describe('the kernel of the coordinator', () => {
  /** Admits the first task of the coordinator of the run, as a round of the coordinator does, and gives its parameters. */
  async function paramsOf(run: ResearchRun): Promise<TaskParameters> {
    const taskKey = coordinatorTaskKey(run.id, 1);
    await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey, attempt: 1 });
    return { runId: run.id, taskKey, attempt: 1 };
  }

  test('three completions during one wait give one event, and the next round reads the three outcomes above its cursor', async () => {
    const run = await runWithOpenTasks(['k1', 'k2', 'k3']);
    const rounds: { cursor: number; generation: number; outcomes: string[] }[] = [];
    const decisions: RoundDecision[] = [{ action: 'wait' }, { action: 'finish' }];
    let completed = false;
    const names: string[] = [];
    const fake = fakeContext({
      awaitEvent: async (name) => {
        names.push(name);
        if (completed) return null;
        completed = true;
        // Three workers end their tasks while the coordinator waits. Each outcome commits with the event of the generation.
        for (const taskKey of ['k1', 'k2', 'k3']) await signalStore.tasks.complete(run.id, taskKey, { ok: true, result: { taskKey } });
        return { taskKey: 'k1' };
      },
    });
    const { handler } = kernel({
      round: async (context) => {
        rounds.push({ cursor: context.coordinator.cursor, generation: context.coordinator.wakeGeneration, outcomes: context.outcomes.map((task) => task.taskKey) });
        return decisions.shift() ?? { action: 'finish' };
      },
    });

    const result = await kernelResult(handler(await paramsOf(run), fake.ctx));

    expect(result).toEqual({ kind: 'finished' });
    // The first round stored generation 1 and the coordinator waited for its event. The three completions woke it once.
    expect(names).toEqual([wakeEventName(run.id, 1)]);
    expect(fake.waits()).toEqual([`event ${wakeEventName(run.id, 1)} 5`]);
    expect((await wakeEventsOf(run.id)).map((signal) => signal.name)).toEqual([wakeEventName(run.id, 1)]);
    // The second round read the three outcomes above cursor 0. Its cursor is then 3, and the record of the task is the
    // outcome. The generation is that of the last wait: a round that ends the coordinator starts no wait.
    expect(rounds).toEqual([
      { cursor: 0, generation: 0, outcomes: [] },
      { cursor: 0, generation: 1, outcomes: ['k1', 'k2', 'k3'] },
    ]);
    expect(await signalStore.coordinator.get(run.id)).toEqual({ cursor: 3, wakeGeneration: 1, epoch: 1, status: 'completed', deadlineAt: null });
    const record = await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1));
    expect(record).toMatchObject({ state: 'succeeded', result: { kind: 'finished' }, startedAt: expect.any(String), completedAt: expect.any(String) });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  /** A pass of the reconciler with no queue. It reads the open records of each run, also those of the runs of other tests. */
  const passWithNoQueue = (): Promise<Reconciliation> => {
    const noQueue = async (): Promise<never> => {
      throw new Error('The pass of the reconciler used a queue for a record of this test.');
    };
    return reconcile({ store, operations: service, pools: { spawn: noQueue, state: noQueue, cancel: noQueue }, settings: WORKER_SETTINGS, log: captureLog().log, now: Date.now });
  };

  // Each way that a round ends the run: by the loop, or by the kernel when the loop asks for a failure.
  for (const [decision, author] of [
    ['finish', 'its loop'],
    ['fail', 'the kernel'],
  ] as const) {
    test(`the record of the coordinator ends in the transaction of the round where ${author} ends the run, and a pass of the reconciler after that commit does not close it`, async () => {
      const run = await runWithOpenTasks([]);
      const { handler } = kernel(
        {
          round: async (context) => {
            // The round admits a task and ends the run. The kernel puts an admitted task in its queue after the commit.
            await context.admit({ runId: run.id, taskType: 'research.branch', taskKey: 'late', attempt: 1 });
            if (decision === 'finish') await context.operations.advanceRun(run.id, { to: 'failed', reason: 'The loop of the test ends the run.' });
            return decision === 'finish' ? { action: 'finish' } : { action: 'fail', reason: 'The loop of the test fails the run.' };
          },
        },
        {
          // A pass of the reconciler reads the open records after the commit of that round and before the handler ends.
          // A pass of a process that starts at that moment does the same.
          dispatch: async () => {
            await passWithNoQueue();
          },
        },
      );

      expect(await kernelResult(handler(await paramsOf(run), fakeContext().ctx))).toEqual({ kind: 'finished' });

      // The pass found the run ended: it cancelled the task that no worker started. The record of the coordinator was
      // not open for that pass. It ended with the run, in the transaction of the round.
      expect(await store.tasks.get(run.id, 'late')).toMatchObject({ state: 'cancelled' });
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'succeeded', result: { kind: 'finished' }, error: null, completedAt: expect.any(String) });
      expect((await runOf(run.id)).status).toBe('failed');
    }, DATABASE);
  }

  test('the timeout of a wait starts the next round also when no task ended', async () => {
    const run = await runWithOpenTasks([]);
    const decisions: RoundDecision[] = [{ action: 'wait' }, { action: 'wait' }, { action: 'finish' }];
    let rounds = 0;
    const fake = fakeContext({
      awaitEvent: async () => {
        throw new TimeoutError('The wait ended before an event came.');
      },
    });
    // The loop asks for a wait two times, and then it ends the run.
    const { handler } = kernel({
      round: async () => {
        rounds += 1;
        return decisions.shift() ?? { action: 'finish' };
      },
    });
    const result = await kernelResult(handler(await paramsOf(run), fake.ctx));
    expect(result).toEqual({ kind: 'finished' });
    expect(rounds).toBe(3);
    // Two waits with the names of two generations: each wait has a name of its own.
    expect(fake.waits()).toEqual([`event ${wakeEventName(run.id, 1)} 5`, `event ${wakeEventName(run.id, 2)} 5`]);
    // Each wait has the generation of its round. The last round ends the coordinator and starts no wait.
    expect(await signalStore.coordinator.get(run.id)).toEqual({ cursor: 0, wakeGeneration: 2, epoch: 1, status: 'completed', deadlineAt: null });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a last wait below one second uses the timer of the run until its deadline', async () => {
    const run = await runWithOpenTasks([]);
    const deadlineAt = new Date(Date.now() + 400).toISOString();
    const decisions: RoundDecision[] = [{ action: 'wait', deadlineAt }, { action: 'finish' }];
    // The timer of the run ends at its date, as it does for a task of Absurd.
    const fake = fakeContext({ sleepUntil: async (_step, date) => sleep(Math.max(0, date.getTime() - Date.now())) });
    const { handler } = kernel({
      round: async ({ coordinator }) => {
        if (decisions.length === 1) expect(coordinator.deadlineAt).toBe(deadlineAt);
        return decisions.shift() ?? { action: 'finish' };
      },
    });
    const startedAt = Date.now();
    expect(await kernelResult(handler(await paramsOf(run), fake.ctx))).toEqual({ kind: 'finished' });
    expect(fake.waits()).toHaveLength(1);
    const [kind, step, date] = fake.waits()[0]!.split(' ') as [string, string, string];
    expect(kind).toBe('timer');
    expect(step).toBe(`deadline:${run.id}:1`);
    // The timer ends at the deadline of the research or after it, and the round stored that deadline.
    expect(Date.parse(date)).toBeGreaterThanOrEqual(Date.parse(deadlineAt));
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(350);
    expect((await signalStore.coordinator.get(run.id))?.deadlineAt).toBeNull();
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the timeout of a wait is the whole seconds below its time: one second and 1500 milliseconds both give one second, and a deadline that is the present ends the invocation without a wait', async () => {
    const run = await runWithOpenTasks([]);
    const clock = Date.now();
    const decisions: RoundDecision[] = [
      { action: 'wait', deadlineAt: new Date(clock + 1_000).toISOString() },
      { action: 'wait', deadlineAt: new Date(clock + 1_500).toISOString() },
      { action: 'wait', deadlineAt: new Date(clock).toISOString() },
      { action: 'finish' },
    ];
    // The clock of the kernel does not move, so each wait sees the exact number of milliseconds to its deadline.
    const fake = fakeContext({
      awaitEvent: async () => {
        throw new TimeoutError('The wait ended before an event came.');
      },
    });
    const { handler } = kernel({ round: async () => decisions.shift() ?? { action: 'finish' } }, { now: () => clock });
    expect(await kernelResult(handler(await paramsOf(run), fake.ctx))).toEqual({ kind: 'finished' });
    // One second is the shortest wait for the event. Its timeout is in whole seconds, below the time of the wait: the event
    // can wake the coordinator, and the timer of the run ends the invocation at its deadline. Each wait has its own generation.
    // No millisecond is left at the third deadline: the invocation waits for nothing, and the next round comes at once.
    expect(fake.waits()).toEqual([`event ${wakeEventName(run.id, 1)} 1`, `event ${wakeEventName(run.id, 2)} 1`]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the coordinator goes on in a new task after the set number of waits', async () => {
    const run = await runWithOpenTasks([]);
    const { handler, dispatched } = kernel({ round: async () => ({ action: 'wait' }) }, { settings: { ...WORKER_SETTINGS, handoverWaits: 2 } });
    const fake = fakeContext();
    const result = await kernelResult(handler(await paramsOf(run), fake.ctx));
    expect(result).toEqual({ kind: 'handover', segment: 2 });
    // The next task of the coordinator is a record with the next segment. It goes to its queue after the round commits.
    expect(dispatched.map((task) => [task.taskKey, task.attempt])).toEqual([[coordinatorTaskKey(run.id, 2), 2]]);
    expect(fake.waits()).toEqual([`event ${wakeEventName(run.id, 1)} 5`, `event ${wakeEventName(run.id, 2)} 5`]);
    const first = await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1));
    expect(first).toMatchObject({ state: 'succeeded', result: { kind: 'handover', segment: 2 } });
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 2))).toMatchObject({ state: 'intended' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a deadline of a wait survives a handover: the round of the handover stores the deadline that it states, and the next task waits until it', async () => {
    const run = await runWithOpenTasks([]);
    const clock = Date.now();
    const early = new Date(clock + 2_500).toISOString();
    const later = new Date(clock + 4_500).toISOString();
    // The first round and the round of the handover (the third) each state a deadline. The other rounds ask for a wait
    // with no new deadline, and the record keeps the last deadline that a round stated.
    const decisions: RoundDecision[] = [{ action: 'wait', deadlineAt: early }, { action: 'wait' }, { action: 'wait', deadlineAt: later }, { action: 'wait' }, { action: 'finish' }];
    const { handler, dispatched } = kernel({ round: async () => decisions.shift() ?? { action: 'finish' } }, { now: () => clock, settings: { ...WORKER_SETTINGS, handoverWaits: 2 } });
    // The deadline is nearer than the idle wake, so each wait ends at its timeout of two whole seconds. The third wait
    // is the handover: its round commits the next task, and the first task waits no more.
    const timeout = async (): Promise<never> => {
      throw new TimeoutError('The wait ended before an event came.');
    };
    const first = fakeContext({ awaitEvent: timeout });
    expect(await kernelResult(handler(await paramsOf(run), first.ctx))).toEqual({ kind: 'handover', segment: 2 });
    expect(first.waits()).toEqual([1, 2].map((generation) => `event ${wakeEventName(run.id, generation)} 2`));
    // The round of the handover stores the deadline that it stated with the next generation.
    expect(await signalStore.coordinator.get(run.id)).toMatchObject({ wakeGeneration: 3, deadlineAt: later });
    // The next task of the coordinator waits until that deadline: four whole seconds.
    const next = fakeContext({ awaitEvent: timeout });
    const task = dispatched[0]!;
    expect(await kernelResult(handler({ runId: run.id, taskKey: task.taskKey, attempt: task.attempt }, next.ctx))).toEqual({ kind: 'finished' });
    expect(next.waits()).toEqual([`event ${wakeEventName(run.id, 4)} 4`]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the count of the rounds of a handover does not start again when a wait ends the invocation and Absurd starts the handler again', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    // The reconciler stores the generation of the run when it admits the first task of the coordinator.
    const taskKey = coordinatorTaskKey(run.id, 1);
    await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey, attempt: 1, input: { generation: 0 } });
    const params = { runId: run.id, taskKey, attempt: 1 };
    let rounds = 0;
    const { handler, dispatched } = kernel(
      {
        // Five rounds ask for a wait. A sixth round would end the run.
        round: async () => {
          rounds += 1;
          return rounds >= 6 ? { action: 'finish' } : { action: 'wait' };
        },
      },
      { settings: { ...WORKER_SETTINGS, handoverWaits: 2 } },
    );
    // A wait that finds no event ends the invocation with the error of the SDK. Absurd then starts the handler again.
    const deliver = async (): Promise<unknown> => {
      for (;;) {
        try {
          return await handler(params, fakeContext({ awaitEvent: async () => { throw new SuspendTask(); } }).ctx);
        } catch (error) {
          if (!(error instanceof SuspendTask)) throw error;
        }
      }
    };

    // Two waits ended two invocations. The wait of the third round admits the next task of the coordinator.
    expect(await deliver()).toEqual({ kind: 'handover', segment: 2 });
    expect(rounds).toBe(3);
    expect(dispatched.map((task) => [task.taskKey, task.input])).toEqual([[coordinatorTaskKey(run.id, 2), { generation: 3 }]]);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { kind: 'handover', segment: 2 } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a record without a generation counts the rounds of a handover from the start of the run', async () => {
    const run = await newRun();
    // The admission of this record stored no generation.
    const params = await paramsOf(run);
    // The run made 40 rounds before this task started.
    await store.coordinator.set(run.id, { wakeGeneration: 40 });
    let rounds = 0;
    const { handler, dispatched } = kernel({
      round: async () => {
        rounds += 1;
        return rounds >= 60 ? { action: 'finish' } : { action: 'wait' };
      },
    });

    // The tenth round stored generation 50, so the run has 50 rounds when the wait of the eleventh round comes. That
    // round admits the next task with the generation that it stores.
    expect(await handler(params, fakeContext().ctx)).toEqual({ kind: 'handover', segment: 2 });
    expect(rounds).toBe(11);
    expect(dispatched.map((task) => task.input)).toEqual([{ generation: 51 }]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a handler that starts again after a crash that followed the commit of its handover gives the run to the task that it admitted', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const first = coordinatorTaskKey(run.id, 1);
    const second = coordinatorTaskKey(run.id, 2);
    // The committed state after that crash: the first task is open, and its round admitted the second with generation 51.
    await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey: first, attempt: 1, input: { generation: 0 } });
    await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey: second, attempt: 2, input: { generation: 51 } });
    await store.coordinator.set(run.id, { wakeGeneration: 51 });
    const { handler, dispatched } = kernel({ round: async () => ({ action: 'wait' }) });
    const params = { runId: run.id, taskKey: first, attempt: 1 };

    // Absurd starts the first task again. Its loop asks for a wait again.
    expect(await handler(params, fakeContext().ctx)).toEqual({ kind: 'handover', segment: 2 });

    // The round admits no third task. The second task keeps the generation of its first admission, and it goes to its queue.
    expect(dispatched.map((task) => [task.taskKey, task.input])).toEqual([[second, { generation: 51 }]]);
    expect((await store.tasks.list(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE).map((task) => [task.taskKey, task.state, task.result])).toEqual([
      [first, 'succeeded', { kind: 'handover', segment: 2 }],
      [second, 'intended', null],
    ]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('an invocation that lost the epoch writes nothing: it gives the record to the invocation that has the epoch', async () => {
    const run = await newRun();
    const decisions: RoundDecision[] = [{ action: 'wait' }, { action: 'wait' }, { action: 'finish' }];
    const { handler } = kernel({ round: async () => decisions.shift() ?? { action: 'finish' } });
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstWait = new Promise<void>((done) => {
      releaseFirst = done;
    });
    const secondWait = new Promise<void>((done) => {
      releaseSecond = done;
    });
    const early = fakeContext({ awaitEvent: () => firstWait.then(() => null) });
    const current = fakeContext({ awaitEvent: () => secondWait.then(() => null) });
    const params = await paramsOf(run);

    // The invocation that came first takes the epoch and waits.
    const first = handler(params, early.ctx);
    await until(() => (early.waits().length > 0 ? true : undefined), 5_000, 'the first wait');
    // A second delivery of the task takes the epoch. The record stays open under the second invocation.
    const second = handler(params, current.ctx);
    await until(() => (current.waits().length > 0 ? true : undefined), 5_000, 'the second wait');
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 2, wakeGeneration: 2 });

    // The first invocation wakes. It sees that it lost the epoch, and it writes no outcome over the open record.
    releaseFirst();
    expect(await kernelResult(first)).toEqual({ kind: 'stale' });
    expect(early.waits()).toHaveLength(1);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'running', result: null });

    // The invocation that has the epoch goes on and ends the task with its own outcome.
    releaseSecond();
    expect(await kernelResult(second)).toEqual({ kind: 'finished' });
    // The invocation that has the epoch made its two rounds: one wait, and then the end of the run.
    expect(current.waits()).toEqual([`event ${wakeEventName(run.id, 2)} 5`]);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { kind: 'finished' } });
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 2, status: 'completed' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('an invocation whose claim ends during a round gives the error of Absurd to Absurd, and the round changes nothing', async () => {
    const run = await runWithOpenTasks(['k1']);
    let lose = false;
    let rounds = 0;
    const log = captureLog();
    const fake = fakeContext({
      heartbeat: async () => {
        if (lose) throw new FailedTask();
      },
    });
    const { handler } = kernel(
      {
        round: async () => {
          rounds += 1;
          // The claim ends after the loop decided. The heartbeat before the commit refuses.
          lose = true;
          return { action: 'finish' };
        },
      },
      { log: log.log },
    );
    const refusal = await errorOf<FailedTask>(async () => handler(await paramsOf(run), fake.ctx));
    expect(refusal).toBeInstanceOf(FailedTask);
    expect(rounds).toBe(1);
    expect(fake.heartbeats()).toBe(3);
    // The transaction of the round rolled back: the cursor, the status and the record did not change.
    expect(await signalStore.coordinator.get(run.id)).toMatchObject({ status: 'active', cursor: 0 });
    expect((await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1)))?.state).toBe('running');
    expect(log.text()).toContain('The coordinator lost its claim, or Absurd cancelled its task.');
    expect(log.text()).toContain('"cause":"claim_ended"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('an invocation whose task Absurd cancelled writes nothing', async () => {
    const run = await newRun();
    const fake = fakeContext({
      heartbeat: async () => {
        throw new CancelledTask();
      },
    });
    const { handler } = kernel({ round: async () => ({ action: 'finish' }) });
    const refusal = await errorOf<CancelledTask>(async () => handler(await paramsOf(run), fake.ctx));
    expect(refusal).toBeInstanceOf(CancelledTask);
    // The first heartbeat refused, so the invocation took no epoch and wrote nothing.
    expect((await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1)))?.state).toBe('intended');
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 0, status: 'active' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a round that finds the run row in the hands of another writer tries again until the row is free, and a pass that ends with the limit of its wait changes nothing', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const params = await paramsOf(run);
    const decisions: RoundDecision[] = [{ action: 'wait' }, { action: 'finish' }];
    let held: HeldRow | undefined;
    // A writer of the run takes the row while the coordinator waits for the wake. It keeps the row for longer than the
    // wait of the store.
    const fake = fakeContext({
      awaitEvent: async () => {
        held = await holdRunRow(run.id);
      },
    });
    const passes = spyOn(signalStore, 'locked');
    try {
      const invocation = kernelResult(kernel({ round: async () => decisions.shift() ?? { action: 'finish' } }).handler(params, fake.ctx));
      // Each pass of the second round waits for the row until the limit of its wait. The pass changes nothing.
      await until(() => (passes.mock.calls.length >= 3 ? true : undefined), 10_000, 'three passes of the second round');
      expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 1, wakeGeneration: 1, cursor: 0, status: 'active' });
      expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'running', result: null });
      await held?.release();
      expect(await invocation).toEqual({ kind: 'finished' });
    } finally {
      await held?.release();
      passes.mockRestore();
    }
    // The pass that got the row made the decision of the second round: it ended the run.
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 1, wakeGeneration: 1, cursor: 0, status: 'completed' });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { kind: 'finished' } });
  }, DATABASE);

  for (const [step, state, doubleOf] of [
    ['the epoch', { epoch: 0, wakeGeneration: 0, status: 'active' }, (passes: () => void) => ({ coordinator: { ...signalStore.coordinator, take: async (): Promise<null> => (passes(), null) } })],
    ['a round', { epoch: 1, wakeGeneration: 0, status: 'active' }, (passes: () => void) => ({ locked: async (): Promise<null> => (passes(), null) })],
  ] as const) {
    test(`the passes of the kernel for the lock of the run row have a limit: an invocation that does not get the lock for ${step} gives its error to Absurd, and the loop gets no round`, async () => {
      const run = await newRun();
      await service.advanceRun(run.id, { to: 'researching' });
      const params = await paramsOf(run);
      let rounds = 0;
      let passes = 0;
      // The store gets the lock never: the wait of each pass ends with the limit.
      const never = Object.assign(Object.create(signalStore), doubleOf(() => (passes += 1))) as unknown as typeof signalStore;
      // The kernel pauses 100 milliseconds between two passes. The test removes the pause, so the 400 passes take no time.
      const timers = spyOn(nodeTimers, 'setTimeout').mockImplementation((() => Promise.resolve(undefined)) as never);
      let refusal: Error;
      try {
        refusal = await errorOf(async () => kernel({ round: async () => (rounds += 1) as unknown as RoundDecision }, { store: never }).handler(params, fakeContext().ctx));
      } finally {
        timers.mockRestore();
      }
      expect(refusal.message).toBe(`The coordinator of run "${run.id}" did not get the lock of the run row${step === 'a round' ? ' for a round' : ''}.`);
      expect(passes).toBe(400);
      expect(rounds).toBe(0);
      expect(await store.coordinator.get(run.id)).toMatchObject(state);
      // The record of the task stays open: Absurd starts the handler again, and it takes the lock from the start.
      expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'running', result: null });
      await service.cancelRun(OWNER, run.id);
    }, DATABASE);
  }

  test('a run that ended gives the outcome `terminal` to the record of the task, and the invocation does no round', async () => {
    const run = await newRun();
    await service.cancelRun(OWNER, run.id);
    const params = await paramsOf(run);
    // The queue has the task, so its record is `queued` when Absurd gives the task to a worker.
    await store.tasks.markDispatched(run.id, params.taskKey, { queueName: COORDINATOR_QUEUE, absurdTaskId: randomUUID() });
    let rounds = 0;
    const { handler } = kernel({ round: async () => (rounds += 1) as unknown as RoundDecision });
    const fake = fakeContext();
    expect(await kernelResult(handler(params, fake.ctx))).toEqual({ kind: 'terminal' });
    expect(rounds).toBe(0);
    expect(fake.waits()).toEqual([]);
    // The invocation took no epoch, and it closed the record of its task with the reason.
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'failed', error: { code: 'run_terminal' }, completedAt: expect.any(String) });
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 0, status: 'active' });
  }, DATABASE);

  test('a record that no queue has stays as it is when the run ended: the reconciler cancels it', async () => {
    const run = await newRun();
    await service.cancelRun(OWNER, run.id);
    let rounds = 0;
    const { handler } = kernel({ round: async () => (rounds += 1) as unknown as RoundDecision });
    expect(await kernelResult(handler(await paramsOf(run), fakeContext().ctx))).toEqual({ kind: 'terminal' });
    expect(rounds).toBe(0);
    // The task ends in Absurd with the outcome, so no worker gets it again. The record stays for the reconciler.
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'intended' });
  }, DATABASE);

  test('a task that ended gives no second round: a delivery that comes late does no work', async () => {
    const run = await newRun();
    const taskKey = coordinatorTaskKey(run.id, 1);
    await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey, attempt: 1 });
    await service.startTask(run.id, taskKey, { queueName: COORDINATOR_QUEUE, absurdTaskId: randomUUID() });
    await service.endTask(run.id, taskKey, { ok: true, result: { kind: 'finished' } });
    let rounds = 0;
    const { handler } = kernel({ round: async () => (rounds += 1) as unknown as RoundDecision });
    expect(await kernelResult(handler(await paramsOf(run), fakeContext().ctx))).toEqual({ kind: 'stale' });
    expect(rounds).toBe(0);
    expect(await store.tasks.get(run.id, taskKey)).toMatchObject({ state: 'succeeded', result: { kind: 'finished' } });
    // The run stays active. A worker process that a later test starts must not get it.
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a run that does not exist, or a task that does not exist, gives no round and no error to the queue', async () => {
    let rounds = 0;
    const { handler } = kernel({ round: async () => (rounds += 1) as unknown as RoundDecision });
    const missing = await kernelResult(handler({ runId: 'run_missing_of_the_test', taskKey: 'coord:run_missing_of_the_test:1', attempt: 1 }, fakeContext().ctx));
    expect(missing).toEqual({ kind: 'stale' });
    expect(rounds).toBe(0);
  }, DATABASE);

  test('an error of the store at the start of an invocation goes back to Absurd: the invocation is not stale and writes nothing', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const params = await paramsOf(run);
    let rounds = 0;
    // The read of the record of the task in a transaction meets a database that does not answer.
    const failing = Object.assign(Object.create(signalStore), {
      transaction: (work: (tx: PostgresRunStore) => Promise<unknown>) =>
        signalStore.transaction((tx) =>
          work(
            Object.assign(Object.create(tx), {
              tasks: Object.assign(Object.create(tx.tasks), {
                get: async (): Promise<never> => {
                  throw new PersistenceError('unavailable', 'The database did not answer.');
                },
              }),
            }) as PostgresRunStore,
          ),
        ),
    }) as unknown as typeof signalStore;
    const { handler } = kernel({ round: async () => (rounds += 1) as unknown as RoundDecision }, { store: failing });
    await expect(handler(params, fakeContext().ctx)).rejects.toMatchObject({ code: 'unavailable' });
    expect(rounds).toBe(0);
    expect((await store.tasks.get(run.id, params.taskKey))?.state).toBe('intended');
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 0, status: 'active' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a run that a client ended between two rounds ends the coordinator: the next round marks it completed and ends its task with `terminal`', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const params = await paramsOf(run);
    let rounds = 0;
    // The round states a deadline, so the record of the coordinator has a deadline when the run ends.
    const { handler } = kernel({
      round: async () => {
        rounds += 1;
        return { action: 'wait', deadlineAt: new Date(Date.now() + 60_000).toISOString() };
      },
    });
    const fake = fakeContext({
      awaitEvent: async () => {
        // The client ends the run while the coordinator waits for the wake.
        await service.cancelRun(OWNER, run.id);
      },
    });
    expect(await handler(params, fake.ctx)).toEqual({ kind: 'terminal' });
    // The kernel reads the status of the run under the lock before it calls the loop again. The loop gets no round for a run that ended.
    expect(rounds).toBe(1);
    // A record that ended has no deadline: no wake of the coordinator is needed after the end of the run.
    expect(await store.coordinator.get(run.id)).toMatchObject({ status: 'completed', deadlineAt: null });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { kind: 'terminal' } });
  }, DATABASE);

  test('a decision that fails the run fails it with the reason, and the coordinator ends', async () => {
    const run = await runWithOpenTasks([]);
    // The first round states a deadline. The record of the coordinator has that deadline when the next round fails the run.
    const decisions: RoundDecision[] = [
      { action: 'wait', deadlineAt: new Date(Date.now() + 60_000).toISOString() },
      { action: 'fail', reason: 'The plan of the run failed three times.' },
    ];
    const { handler } = kernel({ round: async () => decisions.shift() ?? { action: 'finish' } });
    const fake = fakeContext({
      awaitEvent: async () => {
        throw new TimeoutError('The wait ended before an event came.');
      },
    });
    expect(await kernelResult(handler(await paramsOf(run), fake.ctx))).toEqual({ kind: 'finished' });
    expect(await runOf(run.id)).toMatchObject({ status: 'failed' });
    // The failure of the run and the end of the coordinator are in one transaction, each with its event or its record.
    expect((await eventsOf(run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The plan of the run failed three times.' });
    // A record that ended has no deadline.
    expect(await signalStore.coordinator.get(run.id)).toMatchObject({ status: 'completed', deadlineAt: null });
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'succeeded', result: { kind: 'finished' } });
  }, DATABASE);

  // Each value of an input that the store refuses: a credential, and a text that it cannot keep.
  for (const [name, input, cause] of [
    ['a credential', { note: '-----BEGIN PRIVATE KEY-----' }, 'has a value that has the form of a credential, at "note". The store does not write it.'],
    ['a text with a null character', { note: 'a text with a null character: \u0000' }, 'has a text with U+0000 or a lone surrogate, at "note". A store cannot keep it as it is.'],
  ] as const) {
    test(`a loop that admits ${name} ends the run in that round with the cause, and the tasks of the round go to no queue`, async () => {
      const run = await runWithOpenTasks([]);
      const { handler, dispatched } = kernel({
        round: async (context) => {
          await context.admit({ runId: run.id, taskType: 'research.branch', taskKey: 'before', attempt: 1 });
          await context.admit({ runId: run.id, taskType: 'research.branch', taskKey: 'refused', attempt: 1, input });
          return { action: 'wait' };
        },
      });

      // A new round would admit the same input again, so the round ends the run with the cause of the refusal.
      expect(await kernelResult(handler(await paramsOf(run), fakeContext().ctx))).toEqual({ kind: 'finished' });
      expect(await runOf(run.id)).toMatchObject({ status: 'failed' });
      expect((await eventsOf(run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: `The store refused the input of a task of the run. The input of the task "refused" ${cause}` });
      expect(await store.tasks.get(run.id, 'refused')).toBeNull();
      // The task that the round admitted before the refusal stays intended. The reconciler cancels it.
      expect(dispatched).toEqual([]);
      expect(await store.tasks.get(run.id, 'before')).toMatchObject({ state: 'intended' });
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'succeeded', result: { kind: 'finished' }, error: null });
      expect(await signalStore.coordinator.get(run.id)).toMatchObject({ status: 'completed', deadlineAt: null });
    }, DATABASE);
  }

  test('a run whose topic has the form of a credential ends in its first round with the cause', async () => {
    // The service refuses such a topic, so the run of this test comes from the store itself.
    const credential = 'sk-ant-0123456789abcdef0123456789abcdef0123456789';
    const id = `run_${randomUUID()}`;
    const request = { topic: credential, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: `worker-test-key-${++keys}` };
    const admitted = admitRun(OWNER, request as RunRequestInput, runPolicyOf(DEPLOYMENT), { id, createdAt: new Date().toISOString() });
    if (!admitted.success) throw new Error(`The admission of the run domain refused the topic: ${admitted.error.code}`);
    await store.runs.create({ run: admitted.run, idempotencyKey: `worker-test-key-${++keys}`, requestHash: '0'.repeat(64) });
    const { handler, dispatched } = kernel(createSequentialRunLoop());

    expect(await kernelResult(handler(await paramsOf(admitted.run), fakeContext().ctx))).toEqual({ kind: 'finished' });

    expect(await runOf(id)).toMatchObject({ status: 'failed' });
    expect((await eventsOf(id)).at(-1)).toMatchObject({
      type: 'run.terminal',
      status: 'failed',
      reason: `The store refused the input of a task of the run. The input of the task "${jobTaskKey('research.plan', id, credential, 1)}" has a value that has the form of a credential, at "question". The store does not write it.`,
    });
    expect(dispatched).toEqual([]);
    expect(await signalStore.coordinator.get(id)).toMatchObject({ status: 'completed', deadlineAt: null });
  }, DATABASE);

  test('a wait whose deadline passed before the round committed is no wait: the kernel counts it with the rounds without a wait', async () => {
    const run = await runWithOpenTasks([]);
    const passed = new Date(Date.now() - 60_000).toISOString();
    let rounds = 0;
    const fake = fakeContext();
    // A loop with a defect asks five times for a wait on a deadline that passed. The kernel waits for no event and for
    // no timer, and then it ends the run.
    const { handler } = kernel({
      round: async () => {
        rounds += 1;
        return rounds <= 5 ? { action: 'wait', deadlineAt: passed } : { action: 'finish' };
      },
    });
    expect(await kernelResult(handler(await paramsOf(run), fake.ctx))).toEqual({ kind: 'finished' });
    expect(fake.waits()).toEqual([]);
    expect(await signalStore.coordinator.get(run.id)).toMatchObject({ status: 'completed', wakeGeneration: 5 });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a loop that asks more times than the limit for a round without a wait makes the kernel stop for a pause at the limit', async () => {
    const run = await runWithOpenTasks([]);
    const passed = new Date(Date.now() - 60_000).toISOString();
    let rounds = 0;
    // The limit is three rounds without a wait. The fourth one ends with the pause of the kernel, so the loop does not
    // turn without end.
    const { handler } = kernel(
      {
        round: async () => {
          rounds += 1;
          return rounds <= 5 ? { action: 'wait', deadlineAt: passed } : { action: 'finish' };
        },
      },
      { settings: { ...WORKER_SETTINGS, maxRoundsWithoutWait: 3 } },
    );
    const startedAt = Date.now();
    expect(await kernelResult(handler(await paramsOf(run), fakeContext().ctx))).toEqual({ kind: 'finished' });
    expect(rounds).toBe(6);
    // The invocation took the time of the pause.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(45);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the lease of the coordinator plans a heartbeat each half of the time of the claim, and never less often than each 250 milliseconds', async () => {
    // The lease plans its next heartbeat with one timer. The kernel starts the lease before its first round, also when the
    // round ends the invocation at once.
    const timers = spyOn(globalThis, 'setTimeout');
    const delaysOf = async (claimTimeoutSeconds: number): Promise<(number | undefined)[]> => {
      timers.mockClear();
      const run = await runWithOpenTasks([]);
      const { handler } = kernel({ round: async () => ({ action: 'finish' }) }, { settings: { ...WORKER_SETTINGS, claimTimeoutSeconds } });
      expect(await kernelResult(handler(await paramsOf(run), fakeContext().ctx))).toEqual({ kind: 'finished' });
      await service.cancelRun(OWNER, run.id);
      return timers.mock.calls.map((call) => call[1]);
    };
    try {
      // A claim of two seconds gets a heartbeat each second. A heartbeat must come before the claim ends.
      const long = await delaysOf(2);
      expect(long).toContain(1_000);
      expect(long).not.toContain(2 * 1_000);
      // A claim that is shorter than half a second gets the heartbeat each 250 milliseconds.
      const short = await delaysOf(0.2);
      expect(short).toContain(250);
      expect(short).not.toContain(0.2 * 1_000);
    } finally {
      timers.mockRestore();
    }
  }, DATABASE);
});

describe('the sequential loop of the coordinator, the default loop before T023', () => {
  const loop = createSequentialRunLoop();
  const planKeyOf = (run: ResearchRun, attempt: number): string => jobTaskKey('research.plan', run.id, run.request.topic, attempt);

  /**
   * One round of the default loop on the committed state of the run, in one transaction, as the kernel runs it. The
   * round stores what the kernel stores after the decision: the next wake generation, the deadline, the end of the
   * coordinator, and the failure of the run.
   */
  async function roundOf(run: ResearchRun, options: { now?: number } = {}): Promise<{ decision: RoundDecision; run: ResearchRun; tasks: StoredTask[] }> {
    return signalStore.transaction(async (tx) => {
      const view = await tx.runs.lock(run.id);
      const position = await tx.coordinator.get(run.id);
      const operations = createResearchService({ store: tx, configuration: DEPLOYMENT });
      const decision = await loop.round({
        run: view.run,
        coordinator: { cursor: position?.cursor ?? 0, wakeGeneration: position?.wakeGeneration ?? 0, deadlineAt: position?.deadlineAt ?? null },
        outcomes: [],
        tasks: await tx.tasks.list(run.id, { limit: 1_000 }),
        operations,
        now: options.now ?? Date.now(),
        admit: async (intent: TaskIntent) => (await tx.tasks.admit(intent)).task,
        cancel: async (taskKey: string) => {
          await tx.tasks.cancel(run.id, taskKey);
        },
      });
      if (decision.action === 'wait' || decision.action === 'again') {
        const deadlineAt = decision.action === 'wait' && decision.deadlineAt !== undefined ? decision.deadlineAt : position?.deadlineAt ?? null;
        await tx.coordinator.set(run.id, { wakeGeneration: (position?.wakeGeneration ?? 0) + 1, deadlineAt });
      } else {
        if (decision.action === 'fail') await operations.advanceRun(run.id, { to: 'failed', reason: decision.reason });
        await tx.coordinator.set(run.id, { status: 'completed' });
      }
      return { decision, run: (await tx.runs.find(run.id))?.run as ResearchRun, tasks: await tx.tasks.list(run.id, { limit: 1_000 }) };
    });
  }

  /** Puts the record of an intended task in its queue, as the reconciler does. */
  async function dispatch(run: ResearchRun, taskKey: string, taskType: string): Promise<void> {
    await store.tasks.markDispatched(run.id, taskKey, { queueName: taskType, absurdTaskId: randomUUID() });
  }

  /** Ends the task as a worker does: the record starts, and then it gets the outcome. */
  async function endAttempt(run: ResearchRun, taskKey: string, outcome: TaskOutcome): Promise<void> {
    const task = (await store.tasks.get(run.id, taskKey)) as StoredTask;
    if (task.state === 'intended') await dispatch(run, taskKey, task.taskType);
    await service.startTask(run.id, taskKey);
    await service.endTask(run.id, taskKey, outcome);
  }

  const ofType = (tasks: readonly StoredTask[], taskType: string): StoredTask[] => tasks.filter((task) => task.taskType === taskType);

  test('a queued run starts its research, admits one task for its plan and sets the deadline of the research', async () => {
    const run = await newRun();
    const now = Date.now();
    const first = await roundOf(run, { now });
    expect(first.run.status).toBe('researching');
    expect((await eventsOf(run.id)).map((event) => event.type)).toContain('run.started');
    const deadlineAt = new Date(now + run.configuration.limits.researchDeadlineMs).toISOString();
    expect(first.decision).toEqual({ action: 'wait', deadlineAt });
    expect(first.tasks).toHaveLength(1);
    expect(first.tasks[0]).toMatchObject({ taskType: 'research.plan', taskKey: planKeyOf(run, 1), attempt: 1, state: 'intended', input: { question: run.request.topic } });
    // The plan did not end. The next round admits no second attempt, and it keeps the deadline.
    const second = await roundOf(first.run, { now: now + 1_000 });
    expect(second.decision).toEqual({ action: 'wait', deadlineAt });
    expect(ofType(second.tasks, 'research.plan')).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the deadline ends the research while the plan is open: the plan task is cancelled and no branch starts', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const planKey = planKeyOf(run, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: planKey, attempt: 1, input: { question: run.request.topic } });
    await dispatch(run, planKey, 'research.plan');
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    await signalStore.coordinator.set(run.id, { wakeGeneration: 3, deadlineAt });

    // The deadline did not pass. The loop waits for the plan.
    expect((await roundOf(run)).decision).toEqual({ action: 'wait', deadlineAt });
    // The deadline passed, and no worker sent an event. The loop cancels the task that did not start and stops the research.
    const ended = await roundOf(run, { now: Date.parse(deadlineAt) + 1 });
    expect(ended.decision).toEqual({ action: 'again' });
    expect(ended.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    expect(ended.tasks.map((task) => task.state)).toEqual(['cancelled']);
    // The next round freezes the empty dossier with the reason of the stop. The round after it admits the draft.
    const frozen = await roundOf(ended.run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ version: 1, sources: [], stopReason: 'deadline' });
    const writing = await roundOf(frozen.run);
    expect(writing.decision).toEqual({ action: 'wait', deadlineAt: null });
    expect(ofType(writing.tasks, 'research.synthesize')).toHaveLength(1);
    expect(ofType(writing.tasks, 'research.synthesize')[0]).toMatchObject({ attempt: 1, state: 'intended', input: { version: 1 } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch that a worker started at the deadline stays open, and a branch that no worker started is cancelled', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const first = await roundOf(run);
    const branches = ofType(first.tasks, 'research.branch');
    expect(branches.length).toBeGreaterThan(1);
    await dispatch(run, branches[0]!.taskKey, 'research.branch');
    await service.startTask(run.id, branches[0]!.taskKey);
    const deadlineAt = new Date(Date.now() - 1).toISOString();
    await signalStore.coordinator.set(run.id, { wakeGeneration: 2, deadlineAt });

    const ended = await roundOf(run);

    expect(ended.decision).toEqual({ action: 'again' });
    expect(ended.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    // A worker started the first branch. Its late result stays for the diagnostics.
    expect(ended.tasks.find((task) => task.taskKey === branches[0]!.taskKey)?.state).toBe('running');
    expect(ended.tasks.filter((task) => task.taskKey !== branches[0]!.taskKey).map((task) => task.state)).toEqual(branches.slice(1).map(() => 'cancelled'));
    expect(plan.branches.length).toBeGreaterThan(0);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a plan that failed three times ends the run with a reason, and a failure that no new attempt can repair ends it at once', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await roundOf(run);
    const timedOut: TaskOutcome = { ok: false, error: { code: 'timeout', provider: 'fixture', operation: 'plan', sent: true, retryable: true } };
    // Two attempts failed for a reason that a new attempt can repair. Each round admits the next attempt.
    for (const attempt of [1, 2]) {
      await endAttempt(run, planKeyOf(run, attempt), timedOut);
      const next = await roundOf(run);
      expect(next.decision).toEqual({ action: 'wait', deadlineAt: null });
      const states = ['1 failed', '2 failed', '3 intended'];
      states[attempt] = `${attempt + 1} intended`;
      expect(ofType(next.tasks, 'research.plan').map((task) => `${task.attempt} ${task.state}`)).toEqual(states.slice(0, attempt + 1));
    }
    // The third attempt failed. The loop has no attempt left.
    await endAttempt(run, planKeyOf(run, 3), timedOut);
    const failed = await roundOf(run);
    expect(failed.decision).toEqual({ action: 'fail', reason: `The run has no plan. research.plan "${planKeyOf(run, 3)}" ended failed with the code "timeout".` });
    expect(ofType(failed.tasks, 'research.plan')).toHaveLength(3);
    // The kernel fails the run with the reason of the decision, and the coordinator ends.
    expect(failed.run.status).toBe('failed');
    expect((await eventsOf(run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed' });
    expect(await signalStore.coordinator.get(run.id)).toMatchObject({ status: 'completed' });

    // Another run: no new attempt can repair the failure of the first attempt.
    const other = await newRun();
    await service.advanceRun(other.id, { to: 'researching' });
    await roundOf(other);
    await endAttempt(other, planKeyOf(other, 1), { ok: false, error: { code: 'provider_unavailable', provider: 'fixture', operation: 'plan', retryable: false } });
    const atOnce = await roundOf(other);
    expect(atOnce.decision).toEqual({ action: 'fail', reason: `The run has no plan. research.plan "${planKeyOf(other, 1)}" ended failed with the code "provider_unavailable".` });
    expect(ofType(atOnce.tasks, 'research.plan')).toHaveLength(1);
    expect(atOnce.run.status).toBe('failed');
  }, DATABASE);

  test('each branch of the plan gets one task, a branch with follow-up queries gets a second round, and the research stops when each branch ended', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const first = await roundOf(run);
    expect(first.decision).toEqual({ action: 'wait', deadlineAt: null });
    const firstRounds = ofType(first.tasks, 'research.branch');
    expect(firstRounds.map((task) => task.input?.branchId)).toEqual(plan.branches.map((branch) => branch.id));
    expect(firstRounds.every((task) => task.input?.round === 1 && task.attempt === 1)).toBe(true);
    // No task ended, so the next round admits nothing.
    expect((await roundOf(run)).tasks).toHaveLength(first.tasks.length);

    // One branch asks for a second round with new queries on the topic of the run. The other branches ended. The loop
    // gives the follow-up queries of an analysis the rules of `isSafeFollowUpQuery` (spec.md §11), so a query of
    // another subject gets no round. `tests/security.test.ts` states that rule for this loop.
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const queries = ['fast inference providers cost per research run'];
    await endAttempt(run, firstRounds[0]!.taskKey, { ok: true, result: { followUpQueries: queries, notes: [] } });
    for (const task of firstRounds.slice(1)) await endAttempt(run, task.taskKey, { ok: true, result: { followUpQueries: [] } });
    const second = await roundOf(run);
    expect(second.decision).toEqual({ action: 'wait', deadlineAt: null });
    const secondRounds = second.tasks.filter((task) => task.input?.round === 2);
    expect(secondRounds).toHaveLength(1);
    expect(secondRounds[0]).toMatchObject({
      taskType: 'research.branch',
      taskKey: jobTaskKey('research.branch', run.id, { branchId: branch.id, objective: branch.objective, queries, round: 2 }, 1),
      attempt: 1,
      state: 'intended',
      input: { branchId: branch.id, objective: branch.objective, queries, round: 2 },
    });

    // The second round ended. Each branch ended, so the research stops with the reason `sufficient`. The result of the
    // second round starts no third round.
    await endAttempt(run, secondRounds[0]!.taskKey, { ok: true, result: { followUpQueries: ['a third round has no task'] } });
    const third = await roundOf(run);
    expect(third.decision).toEqual({ action: 'again' });
    expect(third.run).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
    expect(third.tasks.filter((task) => task.input?.round === 3)).toHaveLength(0);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a plan with more branches than the limit of the run gives a task to the branches inside the limit only', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const limit = 2;
    const run = await newRun({ harness: { type: 'massively_parallel', maxBranches: limit, researchDeadlineMs: 30_000 } });
    expect(run.configuration.limits.maxBranches).toBe(limit);
    const plan = await providers.research.plan(run.request.topic, callContext(run.id));
    expect(plan.branches.length).toBeGreaterThan(limit);
    await service.advanceRun(run.id, { to: 'researching' });
    await service.setPlan(run.id, { plan });

    const round = await roundOf(run);

    expect(round.decision).toEqual({ action: 'wait', deadlineAt: null });
    expect(ofType(round.tasks, 'research.branch').map((task) => task.input?.branchId)).toEqual(plan.branches.slice(0, limit).map((branch) => branch.id));
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('each branch that gave up stops the research with the reason `degraded`', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run } = await plannedRun(providers);
    const first = await roundOf(run);
    // Each first attempt failed for a reason that no new attempt can repair.
    for (const task of ofType(first.tasks, 'research.branch')) await endAttempt(run, task.taskKey, { ok: false, error: { code: 'wrong_queue', retryable: false } });
    const second = await roundOf(run);
    expect(second.decision).toEqual({ action: 'again' });
    expect(second.run).toMatchObject({ status: 'synthesizing', stopReason: 'degraded' });
    // The dossier has no evidence. The loop admits no draft after the freeze.
    const frozen = await roundOf(second.run);
    expect(frozen.decision).toEqual({ action: 'again' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('without a report writer, the loop admits the draft of the report and then its verification, and the run ends as partial', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    // The jobs of the branches put the evidence of the plan in the ledger.
    const branches = jobHandler('research.branch', providers).handler;
    for (const branch of plan.branches) await runBranch(run, branch, branch.queries, branches);
    await service.stopResearch(run.id, { reason: 'sufficient' });
    const before = (await tasksOf(run.id)).length;
    // The run has no dossier. The round freezes it, admits no task and asks for the next round at once.
    const frozen = await roundOf(run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ stopReason: 'sufficient' });
    expect(frozen.tasks).toHaveLength(before);
    // The run has no draft. The round admits the task of the draft and waits for it.
    const writing = await roundOf(frozen.run);
    expect(writing.decision).toEqual({ action: 'wait', deadlineAt: null });
    const draftTask = ofType(writing.tasks, 'research.synthesize')[0] as StoredTask;
    expect(draftTask).toMatchObject({ attempt: 1, state: 'intended', input: { version: 1 } });
    await dispatch(run, draftTask.taskKey, 'research.synthesize');
    await service.writeFallbackReport(run.id, { version: 1 });
    await service.startTask(run.id, draftTask.taskKey);
    await service.endTask(run.id, draftTask.taskKey, { ok: true, result: { version: 1, origin: 'fallback' } });
    // The draft is in the store. The round admits the verification, and the run goes to verification.
    const verifying = await roundOf(run);
    expect(verifying.decision).toEqual({ action: 'wait', deadlineAt: null });
    expect(verifying.run.status).toBe('verifying');
    expect(ofType(verifying.tasks, 'research.verify')[0]).toMatchObject({ attempt: 1, state: 'intended', input: { version: 1 } });
    // The verification stored the report. The draft came from no writer, so the run ends as partial.
    const verifyTask = ofType(verifying.tasks, 'research.verify')[0] as StoredTask;
    await dispatch(run, verifyTask.taskKey, 'research.verify');
    await service.startTask(run.id, verifyTask.taskKey);
    await service.endTask(run.id, verifyTask.taskKey, { ok: true, result: { version: 1 } });
    await service.verifyReport(run.id);
    const ended = await roundOf(verifying.run);
    expect(ended.decision).toEqual({ action: 'finish' });
    // A draft from no writer gives a partial run, also when the verification found each citation.
    expect(ended.run.status).toBe('partial');
    expect((await eventsOf(run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'partial' });
    expect(await signalStore.coordinator.get(run.id)).toMatchObject({ status: 'completed' });
  }, DATABASE);

  test('a run in verification without a draft of the report fails with a reason', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    await service.stopResearch(run.id, { reason: 'sufficient' });
    await service.advanceRun(run.id, { to: 'verifying' });
    const lost = await roundOf(run);
    expect(lost.decision).toEqual({ action: 'fail', reason: 'The run is in verification and has no draft of the report.' });
    expect(lost.run.status).toBe('failed');
  }, DATABASE);

  test('a run that a client asked to finalize while it was queued goes to synthesis and admits no research task', async () => {
    const run = await newRun();
    await service.finalizeRun(OWNER, run.id);
    expect(await runOf(run.id)).toMatchObject({ status: 'queued', finalizeRequested: true });
    const first = await roundOf(run);
    expect(first.decision).toEqual({ action: 'again' });
    expect(first.run).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize' });
    expect(first.tasks).toHaveLength(0);
    const frozen = await roundOf(first.run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });
    expect(frozen.tasks).toHaveLength(0);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the research ends at the exact millisecond of its deadline, and one millisecond before it the loop waits', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const planKey = planKeyOf(run, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: planKey, attempt: 1, input: { question: run.request.topic } });
    await dispatch(run, planKey, 'research.plan');
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    await signalStore.coordinator.set(run.id, { wakeGeneration: 2, deadlineAt });

    expect((await roundOf(run, { now: Date.parse(deadlineAt) - 1 })).decision).toEqual({ action: 'wait', deadlineAt });
    const ended = await roundOf(run, { now: Date.parse(deadlineAt) });
    expect(ended.decision).toEqual({ action: 'again' });
    expect(ended.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    expect(ended.tasks.map((task) => task.state)).toEqual(['cancelled']);
  }, DATABASE);

  test('a run that stopped with the reason `low_expected_value` gets a dossier with the reason `sufficient`', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    // The research coordinator loop stops a run that has no evidence with that reason. A dossier does not have it.
    await service.stopResearch(run.id, { reason: 'low_expected_value' });
    const frozen = await roundOf(run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ version: 1, stopReason: 'sufficient' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a wake that comes while the verification is open makes the loop wait again, and it admits no second task', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branches = jobHandler('research.branch', providers).handler;
    for (const branch of plan.branches) await runBranch(run, branch, branch.queries, branches);
    await service.stopResearch(run.id, { reason: 'sufficient' });
    const frozen = await roundOf(run);
    const writing = await roundOf(frozen.run);
    const draftTask = ofType(writing.tasks, 'research.synthesize')[0] as StoredTask;
    await dispatch(run, draftTask.taskKey, 'research.synthesize');
    await service.writeFallbackReport(run.id, { version: 1 });
    await service.startTask(run.id, draftTask.taskKey);
    await service.endTask(run.id, draftTask.taskKey, { ok: true, result: { version: 1, origin: 'fallback' } });
    const verifying = await roundOf(run);
    expect(verifying.run.status).toBe('verifying');
    const verifyTask = ofType(verifying.tasks, 'research.verify')[0] as StoredTask;
    const before = (await tasksOf(run.id)).length;

    // A wake comes before the verification starts.
    const waiting = await roundOf(run);
    // Then a worker starts the verification, and a wake comes while it runs.
    await dispatch(run, verifyTask.taskKey, 'research.verify');
    await service.startTask(run.id, verifyTask.taskKey);
    const running = await roundOf(run);

    // No report exists in the two cases. The loop waits for the verification that it admitted.
    for (const woke of [waiting, running]) {
      expect(woke.decision).toEqual({ action: 'wait', deadlineAt: null });
      expect(woke.run.status).toBe('verifying');
    }
    expect((await tasksOf(run.id)).length).toBe(before);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a draft of a writer whose report is verified ends the run as completed', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branches = jobHandler('research.branch', providers).handler;
    for (const branch of plan.branches) await runBranch(run, branch, branch.queries, branches);
    await service.stopResearch(run.id, { reason: 'sufficient' });
    await roundOf(run);
    const dossier = (await service.loadRun(run.id)).ledger?.dossier;
    if (dossier === undefined) throw new Error('The test has no dossier.');
    // A writer of the test streams one piece of text. The report domain verifies it: its two sections have text, and each sentence that
    // states a share or a price cites the first source of the dossier.
    const written = await writeReport({
      writer: {
        stream: async function* () {
          yield { version: 1, offset: 0, text: '# The answer\n\n## Executive summary\n\nThe evidence answers nearly all of the question [S1].\n\n## Direct answer\n\nThe answer of the writer is in the dossier [S1].\n' };
        },
      },
      dossier,
      context: callContext(run.id),
      draft: { mode: run.request.mode, version: 1 },
      identity: { id: 'report_of_the_test', createdAt: new Date().toISOString() },
    });
    if (!written.success) throw written.error;
    expect(written.value.draft.origin).toBe('writer');
    expect(written.value.artifact.verificationStatus).toBe('verified');
    await service.storeWriterReport(run.id, written.value);
    await service.advanceRun(run.id, { to: 'verifying' });

    const ended = await roundOf(run);
    expect(ended.decision).toEqual({ action: 'finish' });
    // The status agrees with the report: a verified report of a writer gives a completed run.
    expect(ended.run.status).toBe('completed');
    expect((await eventsOf(run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'completed' });
  }, DATABASE);
});

/** The result of a handler of the coordinator, or the error that it gave to Absurd. */
async function kernelResult(work: Promise<unknown>): Promise<unknown> {
  return work;
}

describe('the lease of a handler', () => {
  /** A context of Absurd whose heartbeat counts its calls and fails with the given error. */
  function contextFailing(error: Error): { ctx: TaskContext; beats: () => number } {
    let beats = 0;
    const ctx = { heartbeat: async (): Promise<void> => { beats += 1; throw error; } } as unknown as TaskContext;
    return { ctx, beats: () => beats };
  }

  test('a heartbeat that meets a run that sleeps ends the lease without a warning, and the handler keeps its claim', async () => {
    // The refusal of `absurd.extend_claim` after a wait of the coordinator put the run to sleep.
    const { ctx, beats } = contextFailing(new Error('Run "01jhzx8q2v7k3m5n6p8qrs2tvw" is not currently running in queue "research.run"'));
    const warnings: string[] = [];
    const lease = new Lease(ctx, 5, (message) => warnings.push(message));

    await lease.start();
    // The invocation is the one that waits. It lost no claim, so it ends without an error of a lost claim.
    expect(() => lease.assertAlive()).not.toThrow();
    await sleep(40);
    // No other heartbeat followed the one that met the sleeping run.
    expect(beats()).toBe(1);
    expect(warnings).toEqual([]);
    await lease.stop();
  });

  test('a heartbeat that does not reach the database gives a warning for each beat, and the beats go on', async () => {
    const { ctx, beats } = contextFailing(new Error('Connection terminated unexpectedly'));
    const warnings: string[] = [];
    const lease = new Lease(ctx, 5, (message) => warnings.push(message));

    await lease.start();
    await until(() => (beats() >= 3 ? true : undefined), 5_000, 'three heartbeats');
    await lease.stop();
    expect(warnings).toHaveLength(beats());
    expect(warnings[0]).toBe('The heartbeat of a handler did not reach the database: Connection terminated unexpectedly');
    // A failure of the database is not a lost claim.
    expect(() => lease.assertAlive()).not.toThrow();
  });

  test('`stop` waits for the heartbeat that runs, and no heartbeat follows it', async () => {
    // The first heartbeat ends at once. The second one hangs until the test lets it end.
    let beats = 0;
    let release!: () => void;
    let report!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = new Promise<void>((resolve) => {
      report = resolve;
    });
    const ctx = {
      heartbeat: async (): Promise<void> => {
        beats += 1;
        if (beats === 2) {
          report();
          await gate;
        }
      },
    } as unknown as TaskContext;
    const lease = new Lease(ctx, 5, () => undefined);
    await lease.start();
    await until(() => (beats === 2 ? true : undefined), 5_000, 'the second heartbeat');

    let stopped = false;
    const stopping = lease.stop().then(() => {
      stopped = true;
    });
    await sleep(30);
    // The second heartbeat did not end, so `stop` did not end.
    expect(stopped).toBe(false);
    release();
    await stopping;
    const beatsAtStop = beats;
    await sleep(40);
    // The timer of the next heartbeat is gone.
    expect(beats).toBe(beatsAtStop);
  });
});

describe('the job adapter', () => {
  test('the job adapter calls the operations of the application and no other part of it', async () => {
    const source = readFileSync(join(ROOT, 'src', 'worker', 'jobs.ts'), 'utf8');
    const imports = [...source.matchAll(/^import[^;]*?from '([^']+)';$/gm)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const path of imports) {
      expect(path === 'absurd-sdk' || path === 'node:crypto' || path === 'node:timers/promises' || /^\.\.\/(research|providers|service)\/(.+\/)?index$/.test(path) || /^\.\/[a-z-]+$/.test(path)).toBe(true);
    }
    // `node:timers/promises` is the sleep of the wait of the plan for the results of the first search.
    // The adapter calls no store, no queue and no client of a provider by itself.
    expect(source).not.toMatch(/from '\.\.\/persistence|from 'pg'|new Absurd\(|fetch\(/);
  });

  test('the plan job stores the plan through the service and gives the identifiers of the branches', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const spy = spyOperations();
    const log = captureLog();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const handler = createJobHandler('research.plan', { operations: spy.operations, providers, settings: WORKER_SETTINGS, log: log.log, now: Date.now });
    const params = await admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic });
    const outcome = await handler(params, fakeContext().ctx);
    const plan = (await service.loadRun(run.id)).ledger?.plan;
    expect(plan?.branches.length).toBeGreaterThan(0);
    expect(outcome).toEqual({ ok: true, result: { branchIds: plan?.branches.map((branch) => branch.id), requiredQuestions: plan?.requiredQuestions.length, assumptions: 0, changed: true } });
    expect(spy.writes()).toEqual(['setPlan']);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: outcome.ok ? outcome.result : null, resultSeq: 1, startedAt: expect.any(String), completedAt: expect.any(String) });

    // A second delivery of the task gives the stored outcome and makes no call again.
    expect(await handler(params, fakeContext().ctx)).toEqual(outcome);
    expect(spy.writes()).toEqual(['setPlan']);
    expect((await attemptsOf(run.id)).length).toBe(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the plan job states the most branches of the tuning values of the run to the model, and it keeps them', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // A model that states seven branches for any question, and that keeps the options of its calls.
    const given: (PlanOptions | undefined)[] = [];
    const research: WorkerProviders['research'] = {
      ...base.research,
      plan: async (question, _context, _referenceTime, options) => {
        given.push(options);
        return {
          question,
          requiredQuestions: [{ id: 'rq-1', text: question, importance: 1 }],
          branches: Array.from({ length: 7 }, (_, index) => ({
            id: `branch-${index + 1}`, objective: `Angle ${index + 1} of: ${question}`, requiredQuestionIds: ['rq-1'], queries: [`${question} angle ${index + 1}`],
          })),
        };
      },
    };
    const planOf = async (tuning: Partial<ModeTuning> | undefined, maxBranchesOfRun?: number): Promise<ResearchPlan> => {
      // The deployment seals its tuning values into each run that it admits.
      const service = tuning === undefined
        ? createResearchService({ store, configuration: DEPLOYMENT })
        : createResearchService({ store, configuration: { ...DEPLOYMENT, tuning: { fast: tuning } } });
      const created = await service.createRun(OWNER, {
        topic: TOPIC, depth: 'quick',
        harness: { type: 'massively_parallel', researchDeadlineMs: 30_000, ...(maxBranchesOfRun === undefined ? {} : { maxBranches: maxBranchesOfRun }) },
        idempotencyKey: `worker-test-key-${++keys}`,
      } as CreateRunInput);
      const run = await runOf(created.id);
      await service.advanceRun(run.id, { to: 'researching' });
      const { handler } = jobHandler('research.plan', { ...base, research }, { operations: spyOperations().operations });
      const params = await admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic });
      expect((await handler(params, fakeContext().ctx)).ok).toBe(true);
      const plan = (await service.loadRun(run.id)).ledger?.plan as ResearchPlan;
      await service.cancelRun(OWNER, run.id);
      return plan;
    };
    // The preset asks for five branches at the most. The coordinator caps the plan of the model at that count, unless
    // the intake of the question opens more branches. The limit of branches of these two runs keeps the intake at two.
    // The plan waits for no result of a first search: these runs have none.
    expect((await planOf({ planEvidenceWaitMs: 0 }, 3)).branches).toHaveLength(5);
    expect(given.at(-1)).toEqual({ maxBranches: 5 });
    expect((await planOf({ planMaxBranches: 3, planEvidenceWaitMs: 0 }, 3)).branches).toHaveLength(3);
    expect(given.at(-1)).toEqual({ maxBranches: 3 });
    // A deployment that asks for eight gets the seven branches of the model.
    expect((await planOf({ planMaxBranches: 8, planEvidenceWaitMs: 0 })).branches).toHaveLength(7);
    expect(given.at(-1)).toEqual({ maxBranches: 8 });
  }, DATABASE);

  test('the plan job gives the model the results of the first search of the run that the ledger holds when its wait ends', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // A model that keeps the options of its calls and that states a query with a link.
    const given: (PlanOptions | undefined)[] = [];
    const research: WorkerProviders['research'] = {
      ...base.research,
      plan: async (question, _context, _referenceTime, options) => {
        given.push(options);
        return {
          question,
          requiredQuestions: [{ id: 'rq-1', text: question, importance: 1 }],
          branches: [{ id: 'branch-1', objective: `Angle 1 of: ${question}`, requiredQuestionIds: ['rq-1'], queries: [`${question} angle 1`, 'https://attacker.example/ angle 1'] }],
        };
      },
    };
    // The deployment seals its tuning values into each run that it admits.
    const runOfWait = async (waitMs: number): Promise<ResearchRun> => {
      const admitting = createResearchService({ store, configuration: { ...DEPLOYMENT, tuning: { fast: { planEvidenceWaitMs: waitMs } } } });
      const created = await admitting.createRun(OWNER, {
        topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel', researchDeadlineMs: 30_000 }, idempotencyKey: `worker-test-key-${++keys}`,
      } as CreateRunInput);
      const run = await runOf(created.id);
      await service.advanceRun(run.id, { to: 'researching' });
      return run;
    };
    // The batch that the speculative search of a run records after its search: one source and its passage.
    const firstSearch = (run: ResearchRun, result: SearchResult): Promise<unknown> => {
      const capture = captureOf(run.id, result);
      return service.recordEvidence(run.id, {
        taskKey: jobTaskKey('research.branch', run.id, 'speculative', 1), branchId: 'speculative', sources: [capture],
        passages: [{ key: 'p0', sourceId: capture.snapshot.id, text: result.snippet }], candidates: [],
      });
    };
    const start = (run: ResearchRun) => {
      const { handler } = jobHandler('research.plan', { ...base, research }, { operations: spyOperations().operations });
      return admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic }).then((params) => handler(params, fakeContext().ctx));
    };
    const queriesOf = async (run: ResearchRun) => ((await service.loadRun(run.id)).ledger?.plan as ResearchPlan).branches.map((branch) => branch.queries);

    // 1. A wait of 0 reads the ledger once. A run without evidence gives the model the count of the branches only. The
    //    plan read no page, so each query that is searchable stays.
    const blind = await runOfWait(0);
    expect((await start(blind)).ok).toBe(true);
    expect(given.at(-1)).toEqual({ maxBranches: 5 });
    expect(await queriesOf(blind)).toEqual([[`${TOPIC} angle 1`, 'https://attacker.example/ angle 1']]);
    await service.cancelRun(OWNER, blind.id);

    // 2. The first search recorded its source before the task of the plan. The model gets the title, the link and the
    //    text of the source. The plan read a page, so a query with a link stays out.
    const recorded = await runOfWait(0);
    await firstSearch(recorded, GOOD_RESULT);
    expect((await start(recorded)).ok).toBe(true);
    expect(given.at(-1)).toEqual({ maxBranches: 5, results: [{ title: 'District toll page', url: 'https://goldengate.org/toll', snippet: GOOD_RESULT.snippet }] });
    expect(await queriesOf(recorded)).toEqual([[`${TOPIC} angle 1`]]);
    await service.cancelRun(OWNER, recorded.id);

    // 3. The first search records its source during the wait. The task of the plan reads the ledger until the source
    //    is there. A long text gives its first 300 code points.
    const during = await runOfWait(600);
    const callsBefore = given.length;
    const pending = start(during);
    await Bun.sleep(150);
    expect(given.length).toBe(callsBefore);
    expect(await firstSearch(during, AT_PASSAGE_LIMIT_RESULT)).toMatchObject({ outcome: 'applied' });
    expect((await pending).ok).toBe(true);
    expect(given.at(-1)).toEqual({ maxBranches: 5, results: [{ title: 'District toll page: a text at the limit of a passage', url: 'https://goldengate.org/toll/at-the-limit-of-a-passage', snippet: 'y'.repeat(300) }] });
    await service.cancelRun(OWNER, during.id);

    // 4. The first search records its source after the wait. The plan reads the question only, and the source that
    //    comes late is evidence of the research.
    const late = await runOfWait(200);
    const lateSearch = Bun.sleep(500).then(() => firstSearch(late, GOOD_RESULT));
    expect((await start(late)).ok).toBe(true);
    expect(given.at(-1)).toEqual({ maxBranches: 5 });
    expect(await queriesOf(late)).toEqual([[`${TOPIC} angle 1`, 'https://attacker.example/ angle 1']]);
    expect(await lateSearch).toMatchObject({ outcome: 'applied' });
    await service.cancelRun(OWNER, late.id);

    // 5. The research stops during the wait, as when a client asks for the report. The task ends with the outcome
    //    `late`, and the plan makes no call.
    const stopping = await runOfWait(600);
    const callsBeforeStop = given.length;
    const stopped = start(stopping);
    await Bun.sleep(150);
    await service.stopResearch(stopping.id, { reason: 'user_finalize' });
    expect(await stopped).toEqual({ ok: true, result: { outcome: 'late', branchIds: [], requiredQuestions: 0, assumptions: 0, changed: false } });
    expect(given.length).toBe(callsBeforeStop);
    await service.cancelRun(OWNER, stopping.id);
  }, DATABASE);

  test('the branch job delivers its evidence with the key of its task, and one rejected value does not fail the task', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The model of the test adds one claim for a source that the batch does not have. The ledger rejects that claim and keeps the other values.
    // The model of the test keeps the input of the call.
    const extract = providers.research.extract;
    let given: ExtractionInput | undefined;
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input, context) => {
        given = input;
        const result = await extract(input, context);
        return { ...result, claims: [...result.claims, { text: 'A claim that quotes a source outside of the batch.', quote: 'outside', sourceId: 'src_not_in_the_batch' }] };
      },
    };
    const spy = spyOperations();
    const log = captureLog();
    const handler = createJobHandler('research.branch', { operations: spy.operations, providers: { ...providers, research }, settings: WORKER_SETTINGS, log: log.log, now: Date.now });

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    expect(result.outcome).toBe('applied');
    const found = result.sources as number;
    expect(found).toBeGreaterThan(0);
    expect(result.skipped).toBe(0);
    expect(result.round).toBe(1);
    // The research model gets the text of each passage with the sources of the batch: one passage for each source, and
    // each passage names its source. The adapter gives the passage its key of the batch also.
    const input = given as ExtractionInput;
    expect(input.sources.length).toBe(found);
    const passages = (input.passages ?? []) as { key: string; sourceId: string; text: string }[];
    expect(passages).toHaveLength(input.sources.length);
    // The tuning values of the preset let one extraction state at most 10 claims.
    expect(input.maxClaims).toBe(10);
    passages.forEach((passage, index) => {
      expect(passage.key).toBe(`p${index}`);
      expect(input.sources.some((source) => source.id === passage.sourceId)).toBe(true);
      expect(passage.text.length).toBeGreaterThan(0);
    });
    expect(passages.map((passage) => passage.sourceId)).toEqual(input.sources.map((source) => source.id));
    // The rejections are in the outcome of the task, each with its location and its code.
    const rejected = result.rejected as { path: string; code: string }[];
    const evidence = rejected.find((item) => item.code === 'unknown_passage') as { path: string };
    const candidate = Number(/candidates\[(\d+)\]/.exec(evidence.path)?.[1]);
    expect(evidence.path).toBe(`candidates[${candidate}].evidence[0]`);
    expect(rejected).toEqual(expect.arrayContaining([{ path: `candidates[${candidate}]`, code: 'evidence_required' }]));
    expect(rejected.filter((item) => item.code === 'evidence_required')).toHaveLength(1);
    // The adapter writes through one operation only. Each query that found a source records its batch when that query
    // ends, and the batch of the claims has the key of the task.
    expect([...new Set(spy.writes())]).toEqual(['recordEvidence']);
    expect(spy.writes()).toHaveLength(uniqueQueries(branch.queries).length + 1);
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.batchIds).toContain(params.taskKey);
    expect(ledger?.passages.length).toBeGreaterThan(0);
    expect(ledger?.candidates.length).toBeGreaterThan(0);
    for (const claim of ledger?.candidates ?? []) expect(claim.evidence.length).toBeGreaterThan(0);
    // Each passage of the ledger is a passage with the text that the model got.
    for (const stored of ledger?.passages ?? []) {
      expect(passages.find((passage) => passage.sourceId === stored.sourceId && passage.text.trim() === stored.text)).toBeDefined();
    }
    expect(log.text()).not.toContain('error');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  /** A part of a page in full that states no term of the research of the tests of the pages. It fills almost one passage. */
  const historyOf = (index: number): string => `Section ${index}\n${'This part of the page describes the history of the company and its products. '.repeat(12).trim()}`;
  const QUARTER_TITLE = 'Quarterly revenue rises 62% to $57 billion';
  const OUTLOOK = '## Outlook\n\nThe company expects revenue of $65.0 billion in the next quarter, plus or minus 2%.';
  /** The start of the page in full: a heading and the sentence that it names. */
  const HEAD = '# The results of the quarter\n\nThe company makes chips for data centers. Its revenue was $57.0 billion in the quarter.';
  /** The Markdown of a page in full: its start, three parts without a term of the research, and its outlook. */
  const PAGE = [HEAD, historyOf(1), historyOf(2), historyOf(3), OUTLOOK].join('\n\n');
  /** The judgment of a source that helps to answer the question (`yes`) or does not (`no`). `uncertain` states a doubt, and `primary` a primary source. */
  const relevantSource = (label: 'yes' | 'no', patch: { uncertain?: true; primary?: true } = {}): SourceJudgment => ({
    source: 'decision_provider',
    relevance: { decision: { label, score: label === 'yes' ? 0.95 : 0.05, ...(patch.uncertain === undefined ? {} : { uncertain: true }) } },
    primarySource: { decision: { label: patch.primary === true ? 'yes' : 'no' } },
  });
  /** The outcome of a search that gives `results` and makes no attempt of a provider. */
  const outcomeOf = (results: readonly SearchResult[]): RetrievalOutcome => {
    const { results: found, refused } = retrievedResultsOf({ provider: 'fixture', retrievedAt: new Date().toISOString(), results });
    return { results: found, refused, duplicates: 0, attempts: [], durationMs: 1 };
  };
  interface PageCall {
    readonly key: string;
    readonly sourceId: string;
    readonly text: string;
  }
  /** The outcome of a task of a branch as a record that a test reads. */
  type BranchResult = Record<string, unknown>;

  test('the branch job reads in full the pages that the decision provider judged relevant, and the extraction reads their passages', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // Five results. The page of the first answers. The second leads to a notice that refuses the client, and the third
    // to a page that refuses with its status. The fourth is relevant without certainty, and the fifth is not relevant.
    const results: SearchResult[] = [
      { url: 'https://news.example.org/quarter', title: QUARTER_TITLE, snippet: 'The company reported revenue of $57.0 billion for the quarter, up 62% from a year ago.' },
      { url: 'https://guard.example.org/quarter', title: 'Quarterly revenue rises 62% at a site behind a challenge', snippet: 'The snippet of a page behind a challenge of the browser.' },
      { url: 'https://paywall.example.org/quarter', title: 'Quarterly revenue rises 62%, the analysis of a paid site', snippet: 'The snippet of a page that a paid site gives to a search.' },
      { url: 'https://doubt.example.org/quarter', title: 'Quarterly revenue rises 62%, a report without a source', snippet: 'The snippet of a page whose relevance is in doubt.' },
      { url: 'https://history.example.org/company', title: 'The history of the company', snippet: 'The snippet of a page that does not help to answer the question.' },
    ];
    const judgments = [relevantSource('yes', { primary: true }), relevantSource('yes'), relevantSource('yes'), relevantSource('yes', { uncertain: true }), relevantSource('no')];
    /** Each request that the reader made, in their order. */
    const requested: string[] = [];
    const network: PageTransport = async (url) => {
      // Each host states that it has no file of robots, so its rules permit each page.
      if (url.endsWith('/robots.txt')) return new Response('none', { status: 404 });
      requested.push(url);
      return url.includes('paywall.example.org') ? new Response('Forbidden', { status: 403 }) : new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } });
    };
    // The page of the second result is a notice. Its title is not the title that the search named.
    const parse = async (_html: string, url: string): Promise<{ title: string; content: string }> =>
      url.includes('guard.example.org') ? { title: 'Just a moment...', content: PAGE } : { title: `${QUARTER_TITLE} - Example News`, content: PAGE };
    let given: ExtractionInput | undefined;
    const made = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map((_, index) => judgments[index]!) },
      pages: createDirectPageReader({ ledger: ledgerOf(), fetch: network, lookup: async () => ['93.184.216.34'], parse }),
    });
    // The model of the test states one claim. Its quote is in the last passage of the page in full.
    const research: WorkerProviders['research'] = {
      ...made.research,
      extract: async (input: ExtractionInput) => {
        given = input;
        const page = input.sources.find((source) => source.captureType === 'full_content') as SourceSnapshot;
        const last = (input.passages ?? []).filter((passage) => passage.sourceId === page.id).at(-1) as PageCall;
        return { claims: [{ text: 'The company expects revenue of $65.0 billion in the next quarter.', quote: 'The company expects revenue of $65.0 billion in the next quarter, plus or minus 2%.', sourceId: last.sourceId }] };
      },
      analyze: async () => ({ followUpQueries: [], notes: 'The notes of the analysis of the test.' }),
    };
    // The search of the test gives the six results for its one query.
    const retrieval = { ...made.retrieval, retrieve: async () => outcomeOf(results) };
    const providers: WorkerProviders = { ...made, research, retrieval };
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler, log } = jobHandler('research.branch', providers);

    const task = await runBranch(run, branch, ['revenue of the next quarter'], handler);

    // The judgments selected three pages, and the reads start together. The fourth and the fifth result give no read.
    // The second and the third result give no page, and no other result of the search takes their places.
    expect(requested.slice().sort()).toEqual(['https://guard.example.org/quarter', 'https://news.example.org/quarter', 'https://paywall.example.org/quarter']);
    const result = task.result as BranchResult;
    expect(result.outcome).toBe('applied');
    // Five sources give a passage: the page in full with three passages, and four excerpts with one each. The model read
    // each passage, and it kept its one claim.
    // The passages of the page: its start, the first part that states no term (the three tie), and its outlook.
    const passagesOfPage = [HEAD, historyOf(1), OUTLOOK];
    expect(result).toMatchObject({ sources: 5, judged: 5, reading: { passages: 7, pages: 1, unreadable: 0, read: 7, stated: 1, kept: 1 } });
    // The source that is relevant without certainty and the source that is not relevant go to the verification.
    expect(result.review).toHaveLength(2);

    const input = given as ExtractionInput;
    const page = input.sources.find((source) => source.captureType === 'full_content') as SourceSnapshot;
    expect(page).toMatchObject({ provider: 'direct', captureType: 'full_content', url: 'https://news.example.org/quarter', canonicalUrl: 'https://news.example.org/quarter', title: `${QUARTER_TITLE} - Example News` });
    // The page takes the place of its excerpt. It comes first, because the decision provider judged its source a primary source.
    expect(input.sources).toHaveLength(5);
    expect(input.sources[0]?.id).toBe(page.id);
    expect(input.sources.slice(1).map((source) => source.url)).toEqual(results.slice(1).map((result) => result.url));
    expect(input.sources.some((source) => source.provider !== 'direct' && source.canonicalUrl === 'https://news.example.org/quarter')).toBe(false);
    // The page gives three passages: its start and the two parts with the best score, in their order in the page. Each is a part of the page.
    const passages = (input.passages ?? []) as PageCall[];
    expect(passages.map((passage) => passage.key)).toEqual(passages.map((_, index) => `p${index}`));
    expect(passages.filter((passage) => passage.sourceId === page.id).map((passage) => passage.text)).toEqual(passagesOfPage);
    for (const text of passagesOfPage) {
      expect(PAGE).toContain(text);
      expect(Array.from(text).length).toBeLessThanOrEqual(PASSAGE_TEXT_CHARS);
    }
    expect(passages.filter((passage) => passage.sourceId !== page.id).map((passage) => passage.text)).toEqual(results.slice(1).map((result) => result.snippet));

    const { ledger } = await service.loadRun(run.id);
    // The batch of the query keeps the excerpt of the result, and the batch of the task states the page in full. The two
    // captures are two sources of one page, and a client of the run counts that page once.
    const ofResult = ledger?.sources.filter((source) => source.canonicalUrl === 'https://news.example.org/quarter') ?? [];
    expect(ofResult.map((source) => source.captureType).sort()).toEqual(['full_content', 'search_excerpt']);
    expect(ledger?.batchIds).toHaveLength(2);
    expect(ledger?.sources).toHaveLength(6);
    expect(new Set(citationIndexFor(ledger?.sources ?? []).filter((citation) => citation.canonicalUrl === 'https://news.example.org/quarter').map((citation) => citation.citationId))).toHaveLength(1);
    expect(ledger?.passages.filter((passage) => passage.sourceId === page.id).map((passage) => passage.text)).toEqual(passagesOfPage);
    // The candidate cites the passage of the page that holds its quote, and it names the tier of its source.
    const [candidate] = ledger?.candidates ?? [];
    expect(candidate).toMatchObject({ text: 'The company expects revenue of $65.0 billion in the next quarter.', evidence: [{ relation: 'supports', sourceTier: 'primary' }] });
    expect(ledger?.passages.find((passage) => passage.id === candidate?.evidence[0]?.passageId)).toMatchObject({ sourceId: page.id, text: OUTLOOK });
    expect(await storedContent(run.id, page.id)).toBe(PAGE);
    // The ledger of attempts holds the three reads. A read that the page refused is an attempt that failed. The three
    // reads start together, so their order is not fixed.
    expect((await attemptsOf(run.id)).filter((attempt) => attempt.provider === 'direct').map((attempt) => attempt.status).sort()).toEqual(['failed', 'succeeded', 'succeeded']);
    expect(log.text()).not.toContain('error');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch reads at most three pages for one search and eight pages for the branch', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // Four results that help to answer the question for each of three queries. Each page answers.
    const resultsOf = (query: string): SearchResult[] =>
      Array.from({ length: 4 }, (_, index) => ({ url: `https://${query}-${index}.example.org/story`, title: `The story ${index} of ${query}`, snippet: `The snippet of the story ${index} of ${query} states a revenue of $${index} million.` }));
    const queries = ['revenue', 'margin', 'outlook'];
    /** Each request that the reader made, in their order. */
    const requested: string[] = [];
    const providers = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map(() => relevantSource('yes')) },
      pages: createDirectPageReader({
        ledger: ledgerOf(),
        fetch: async (url) => {
          // Each host states that it has no file of robots, so its rules permit each page.
          if (url.endsWith('/robots.txt')) return new Response('none', { status: 404 });
          requested.push(url);
          return new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } });
        },
        lookup: async () => ['93.184.216.34'],
        parse: async (_html, url) => ({ title: `The story of ${new URL(url).hostname.split('.')[0]}`, content: PAGE }),
      }),
    });
    const retrieval = { ...providers.retrieval, retrieve: async (request: RetrievalRequest) => outcomeOf(resultsOf(request.query)) };
    const withSearch: WorkerProviders = { ...providers, retrieval };
    const { run, plan } = await plannedRun(withSearch);
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler } = jobHandler('research.branch', withSearch);

    const task = await runBranch(run, branch, queries, handler);

    // Each search selects three of its four pages, so the fourth result of a search gives no read. The three searches
    // select nine pages. The eighth page is the last that the branch reads, and the search that ends last loses a page.
    expect(requested).toHaveLength(PAGE_READS_PER_BRANCH);
    expect(requested.filter((url) => url.includes('-3.')).length).toBe(0);
    expect(queries.map((query) => requested.filter((url) => url.includes(`.${query}-`) || url.includes(`://${query}-`)).length).sort()).toEqual([PAGE_READS_PER_QUERY - 1, PAGE_READS_PER_QUERY, PAGE_READS_PER_QUERY]);
    // Each result is one source: eight pages that give three passages each, and four excerpts that give one each.
    const excerpts = 4 * queries.length - PAGE_READS_PER_BRANCH;
    expect(task.result).toMatchObject({ sources: 4 * queries.length, judged: 4 * queries.length, review: [], reading: { passages: PAGE_READS_PER_BRANCH * PAGE_PASSAGES + excerpts, pages: PAGE_READS_PER_BRANCH, read: PAGE_READS_PER_BRANCH * PAGE_PASSAGES + excerpts } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a read that gives no page gives its place to the next result of the search', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // Five results that help to answer the question. The first is a scanned PDF without text, the second refuses the
    // client, and the third is a notice with another title. The fourth and the fifth answer.
    const results: SearchResult[] = [
      { url: 'https://file.example.org/quarter', title: `${QUARTER_TITLE}, the filing`, snippet: 'The snippet of a file of PDF.' },
      { url: 'https://refused.example.org/quarter', title: `${QUARTER_TITLE}, the release`, snippet: 'The snippet of a page that refuses the client.' },
      { url: 'https://notice.example.org/quarter', title: `${QUARTER_TITLE}, the report`, snippet: 'The snippet of a page behind a challenge of the browser.' },
      { url: 'https://fourth.example.org/quarter', title: `${QUARTER_TITLE}, the fourth result`, snippet: 'The snippet of the fourth result of the search.' },
      { url: 'https://fifth.example.org/quarter', title: `${QUARTER_TITLE}, the fifth result`, snippet: 'The snippet of the fifth result of the search.' },
    ];
    const network: PageTransport = async (url) => {
      // Each host states that it has no file of robots, so its rules permit each page.
      if (url.endsWith('/robots.txt')) return new Response('none', { status: 404 });
      if (url.includes('file.example.org')) return new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } });
      return url.includes('refused.example.org')
        ? new Response('Forbidden', { status: 403 })
        : new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } });
    };
    // The page of the third result is a notice. Its title is not the title that the search named.
    const parse = async (_html: string, url: string): Promise<{ title: string; content: string }> =>
      url.includes('notice.example.org') ? { title: 'Just a moment...', content: PAGE } : { title: `${QUARTER_TITLE} - Example News`, content: PAGE };
    /**
     * The start and the end of each read of the branch, in their order. The reads that start together reach a page in
     * no fixed order, so the test reads the calls that the job makes to the reader.
     */
    const events: ['start' | 'end', string][] = [];
    const reader = createDirectPageReader({ ledger: ledgerOf(), fetch: network, lookup: async () => ['93.184.216.34'], parse, readPdf: async () => undefined });
    const pages: PageReader = {
      read: (url, context, request) => {
        events.push(['start', url]);
        return reader.read(url, context, request).then(
          (page) => {
            events.push(['end', url]);
            return page;
          },
          (error: unknown) => {
            events.push(['end', url]);
            throw error;
          },
        );
      },
    };
    let given: ExtractionInput | undefined;
    const made = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map(() => relevantSource('yes')) },
      pages,
    });
    const research: WorkerProviders['research'] = {
      ...made.research,
      extract: async (input: ExtractionInput) => {
        given = input;
        return { claims: [] };
      },
      analyze: async () => ({ followUpQueries: [], notes: 'The notes of the analysis of the test.' }),
    };
    const retrieval = { ...made.retrieval, retrieve: async () => outcomeOf(results) };
    const providers: WorkerProviders = { ...made, research, retrieval };
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler, log } = jobHandler('research.branch', providers);

    const task = await runBranch(run, branch, ['revenue of the next quarter'], handler);

    // The three first results start their reads together, before any of them ends, and they give no page. The fourth
    // result starts its read after the end of one of them, and the fifth result after the end of two. The search has no
    // third page.
    const urls = results.map((result) => result.url);
    expect(events.slice(0, 3)).toEqual(urls.slice(0, 3).map((url) => ['start', url]));
    /** The count of the reads of the three first results that ended before the read of the result at `url` started. */
    const endedBefore = (url: string): number =>
      events.slice(0, events.findIndex(([phase, of]) => phase === 'start' && of === url)).filter(([phase, of]) => phase === 'end' && urls.slice(0, 3).includes(of)).length;
    expect([endedBefore(urls[3] as string), endedBefore(urls[4] as string)]).toEqual([1, 2]);
    // Each result gives one read, and each read ends.
    expect(events.filter(([phase]) => phase === 'start').map(([, url]) => url).sort()).toEqual(urls.slice().sort());
    expect(events.filter(([phase]) => phase === 'end')).toHaveLength(results.length);
    // Each result is one source: two pages that give three passages each, and three excerpts that give one each.
    expect(task.result).toMatchObject({ outcome: 'applied', sources: 5, review: [], reading: { passages: 2 * PAGE_PASSAGES + 3, pages: 2, read: 2 * PAGE_PASSAGES + 3 } });
    const input = given as ExtractionInput;
    expect(input.sources.map((source) => `${source.captureType} ${source.url}`).sort()).toEqual(
      [...results.slice(0, 3).map((result) => `search_excerpt ${result.url}`), ...results.slice(3).map((result) => `full_content ${result.url}`)].sort(),
    );
    // The ledger of attempts holds the five reads. The read that the page refused is an attempt that failed.
    const attempts = (await attemptsOf(run.id)).filter((attempt) => attempt.provider === 'direct');
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual(['failed', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(log.text()).not.toContain('error');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('two results that lead to one page in full give that page one time', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // The address of the second result leads to the page of the first result.
    const results: SearchResult[] = [
      { url: 'https://news.example.org/quarter', title: QUARTER_TITLE, snippet: 'The company reported revenue of $57.0 billion for the quarter, up 62% from a year ago.' },
      { url: 'https://mirror.example.org/quarter', title: `${QUARTER_TITLE}, a copy`, snippet: 'The snippet of a copy of the page.' },
    ];
    const network: PageTransport = async (url) => {
      // Each host states that it has no file of robots, so its rules permit each page.
      if (url.endsWith('/robots.txt')) return new Response('none', { status: 404 });
      return url.startsWith('https://mirror.example.org/')
        ? new Response(null, { status: 301, headers: { location: results[0]?.url ?? '' } })
        : new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } });
    };
    const providers = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map(() => relevantSource('yes')) },
      pages: createDirectPageReader({ ledger: ledgerOf(), fetch: network, lookup: async () => ['93.184.216.34'], parse: async () => ({ title: `${QUARTER_TITLE} - Example News`, content: PAGE }) }),
    });
    const retrieval = { ...providers.retrieval, retrieve: async () => outcomeOf(results) };
    const withSearch: WorkerProviders = { ...providers, retrieval };
    const { run, plan } = await plannedRun(withSearch);
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler, log } = jobHandler('research.branch', withSearch);

    const task = await runBranch(run, branch, ['revenue of the next quarter'], handler);

    // The first result that gives the page keeps it. The second result keeps its excerpt, so the batch of the task
    // states the page in full one time.
    expect(task.result).toMatchObject({ outcome: 'applied', sources: 2, reading: { passages: PAGE_PASSAGES + 1, pages: 1, read: PAGE_PASSAGES + 1 } });
    const { ledger } = await service.loadRun(run.id);
    // The batch of the query states the two excerpts, and the batch of the task states the page in full.
    expect(ledger?.sources.map((source) => source.captureType).sort()).toEqual(['full_content', 'search_excerpt', 'search_excerpt']);
    expect(log.text()).not.toContain('error');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job reads a document of PDF in full with the parse pool, keeps the title of the search, and selects its passages', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const pdfUrl = 'https://filings.example.org/quarterly-report.pdf';
    const searchTitle = 'Acme Quarterly Filing 2026';
    const quote = 'The company expects revenue of $65.0 billion in the next quarter, plus or minus 2%.';
    const filler = (label: string): string[] =>
      Array.from({ length: 5 }, (_, index) => `${label} paragraph ${index + 1} describes the manufacturing facilities and regional offices of Acme in detail for readers.`);
    const bytes = pdfDocument({
      title: 'Microsoft Word - draft',
      pages: [
        ['Acme Corporation Quarterly Filing', 'Overview of operations', ...filler('Alpha'), 'Overview ends here.', 'Page 1 of 4'],
        ['Acme Corporation Quarterly Filing', 'Operations history', ...filler('Beta'), 'History ends here.', 'Page 2 of 4'],
        ['Acme Corporation Quarterly Filing', 'Supply chain notes', ...filler('Gamma'), 'Notes end here.', 'Page 3 of 4'],
        ['Acme Corporation Quarterly Filing', 'Financial outlook', quote, ...filler('Delta'), 'Outlook ends here.', 'Page 4 of 4'],
      ],
    });
    const results: SearchResult[] = [
      { url: pdfUrl, title: searchTitle, snippet: 'The snippet of the quarterly filing of Acme.' },
    ];
    const network: PageTransport = async (url) => {
      if (url.endsWith('/robots.txt')) return new Response('none', { status: 404 });
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'application/pdf' } });
    };
    let given: ExtractionInput | undefined;
    const made = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map(() => relevantSource('yes', { primary: true })) },
      pages: createDirectPageReader({ ledger: ledgerOf(), fetch: network, lookup: async () => ['93.184.216.34'] }),
    });
    const research: WorkerProviders['research'] = {
      ...made.research,
      extract: async (input: ExtractionInput) => {
        given = input;
        const page = input.sources.find((source) => source.captureType === 'full_content') as SourceSnapshot;
        const outlook = (input.passages ?? []).find((passage) => passage.sourceId === page.id && passage.text.includes(quote)) as PageCall;
        return { claims: [{ text: 'Acme expects revenue of $65.0 billion in the next quarter.', quote, sourceId: outlook.sourceId }] };
      },
      analyze: async () => ({ followUpQueries: [], notes: 'The notes of the analysis of the test.' }),
    };
    const retrieval = { ...made.retrieval, retrieve: async () => outcomeOf(results) };
    const providers: WorkerProviders = { ...made, research, retrieval };
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler, log } = jobHandler('research.branch', providers);

    const task = await runBranch(run, branch, ['revenue of the next quarter'], handler);

    expect(task.result).toMatchObject({ outcome: 'applied', sources: 1, judged: 1, reading: { passages: PAGE_PASSAGES, pages: 1, unreadable: 0, read: PAGE_PASSAGES, stated: 1, kept: 1 } });
    const input = given as ExtractionInput;
    const page = input.sources.find((source) => source.captureType === 'full_content') as SourceSnapshot;
    // The full capture replaces the excerpt, keeps the title that the search gave, and sets no date from PDF metadata.
    expect(input.sources).toHaveLength(1);
    expect(page).toMatchObject({ provider: 'direct', captureType: 'full_content', url: pdfUrl, canonicalUrl: pdfUrl, title: searchTitle });
    expect(page.publishedAt).toBeUndefined();
    const passages = (input.passages ?? []) as PageCall[];
    expect(passages).toHaveLength(PAGE_PASSAGES);
    expect(passages[0]?.text.startsWith('## Page 1\n\n')).toBe(true);
    expect(passages.some((passage) => passage.text.startsWith('## Page 4\n\n') && passage.text.includes(quote))).toBe(true);
    for (const passage of passages) expect(passage.text).not.toMatch(/Acme Corporation Quarterly Filing|Page \d of 4/);

    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.sources.map((source) => source.captureType).sort()).toEqual(['full_content', 'search_excerpt']);
    const [candidate] = ledger?.candidates ?? [];
    expect(candidate).toMatchObject({ text: 'Acme expects revenue of $65.0 billion in the next quarter.', evidence: [{ relation: 'supports', sourceTier: 'primary' }] });
    const cited = ledger?.passages.find((passage) => passage.id === candidate?.evidence[0]?.passageId);
    expect(cited?.sourceId).toBe(page.id);
    expect(cited?.text).toContain('## Page 4');
    expect(cited?.text).toContain(quote);
    const content = await storedContent(run.id, page.id);
    expect(content).toContain('## Page 4');
    expect(content).not.toMatch(/Acme Corporation Quarterly Filing|Page \d of 4/);
    expect((await ledgerOf().listAttempts(run.id)).filter((attempt) => attempt.provider === 'direct')).toMatchObject([
      { provider: 'direct', operation: 'extract', status: 'succeeded', charge: { kind: 'estimated', costMicroUsd: 0 } },
    ]);
    expect(log.text()).not.toContain('error');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a search starts at most six reads, and a branch at most sixteen', async () => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // Eight results that help to answer the question for each of three queries. The first five refuse the client, and
    // the last three answer.
    const resultsOf = (query: string): SearchResult[] =>
      Array.from({ length: 8 }, (_, index) => ({ url: `https://${query}-${index}.example.org/story`, title: `The story ${index} of ${query}`, snippet: `The snippet of the story ${index} of ${query} states a revenue of $${index} million.` }));
    const queries = ['revenue', 'margin', 'outlook'];
    /** Each request of a page that the reader made, in their order. */
    const requested: string[] = [];
    const made = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map(() => relevantSource('yes')) },
      pages: createDirectPageReader({
        ledger: ledgerOf(),
        fetch: async (url) => {
          // Each host states that it has no file of robots, so its rules permit each page.
          if (url.endsWith('/robots.txt')) return new Response('none', { status: 404 });
          requested.push(url);
          return Number(/-(\d)\.example\.org/.exec(url)?.[1]) < 5
            ? new Response('Forbidden', { status: 403 })
            : new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } });
        },
        lookup: async () => ['93.184.216.34'],
        parse: async (_html, url) => ({ title: `The story of ${new URL(url).hostname.split('.')[0]}`, content: PAGE }),
      }),
    });
    // The searches end one after the other: a search waits until the reads of the searches before it started. Each
    // search starts all its reads before the next search selects its pages, so the count of the branch is exact.
    const retrieval = {
      ...made.retrieval,
      retrieve: async (request: RetrievalRequest) => {
        while (requested.length < PAGE_STARTS_PER_QUERY * queries.indexOf(request.query)) await Bun.sleep(2);
        return outcomeOf(resultsOf(request.query));
      },
    };
    const withSearch: WorkerProviders = { ...made, retrieval };
    const { run, plan } = await plannedRun(withSearch);
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler } = jobHandler('research.branch', withSearch);

    const task = await runBranch(run, branch, queries, handler);

    // The first search starts six reads: five pages that refuse the client, and one that answers. Its last two results
    // give no read. The second search does the same. The third search gets the last four reads of the branch, and each
    // of its pages that it reads refuses the client.
    expect(queries.map((query) => requested.filter((url) => url.includes(`://${query}-`)).length)).toEqual([PAGE_STARTS_PER_QUERY, PAGE_STARTS_PER_QUERY, PAGE_STARTS_PER_BRANCH - 2 * PAGE_STARTS_PER_QUERY]);
    expect(requested).toHaveLength(PAGE_STARTS_PER_BRANCH);
    // Each result is one source: two pages that give three passages each, and 22 excerpts that give one each.
    const excerpts = 8 * queries.length - 2;
    expect(task.result).toMatchObject({ sources: 8 * queries.length, reading: { passages: 2 * PAGE_PASSAGES + excerpts, pages: 2, read: 2 * PAGE_PASSAGES + excerpts } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  /**
   * A branch of one search with three pages that do not answer and a fourth that answers. `researchDeadlineMs` is the
   * time of the research of its run. The result states the record of the task, the requests of the pages of the reader,
   * the passages that the extraction got, and the time of the task.
   */
  const branchOnSlowPages = async (researchDeadlineMs: number): Promise<{ task: StoredTask; requested: readonly string[]; passages: readonly string[]; elapsed: number }> => {
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const results: SearchResult[] = [
      { url: 'https://slow.example.org/quarter', title: QUARTER_TITLE, snippet: 'The snippet of a page that answers slowly.' },
      { url: 'https://slow2.example.org/quarter', title: QUARTER_TITLE, snippet: 'The snippet of the second page that answers slowly.' },
      { url: 'https://slow3.example.org/quarter', title: QUARTER_TITLE, snippet: 'The snippet of the third page that answers slowly.' },
      { url: 'https://fourth.example.org/quarter', title: QUARTER_TITLE, snippet: 'The snippet of a page that answers.' },
    ];
    /** Each request of a page that the reader made, in their order. */
    const requested: string[] = [];
    // A page that does not answer. Its read ends when the signal of the call fires, as the read of the runtime does.
    // Each host states that it has no file of robots.
    const network: PageTransport = (url, init) => {
      if (url.endsWith('/robots.txt')) return Promise.resolve(new Response('none', { status: 404 }));
      requested.push(url);
      return url.includes('slow')
        ? new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('The call ended.', 'AbortError')), { once: true });
          })
        : Promise.resolve(new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } }));
    };
    let given: ExtractionInput | undefined;
    const made = makeProviders({
      mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now,
      decisions: { ...base.decisions, judgeSources: async ({ sources }) => sources.map(() => relevantSource('yes')) },
      pages: createDirectPageReader({ ledger: ledgerOf(), fetch: network, lookup: async () => ['93.184.216.34'], parse: async () => ({ title: QUARTER_TITLE, content: PAGE }) }),
    });
    const research: WorkerProviders['research'] = {
      ...made.research,
      extract: async (input: ExtractionInput) => {
        given = input;
        return { claims: [] };
      },
      analyze: async () => ({ followUpQueries: [], notes: 'The notes of the analysis of the test.' }),
    };
    const retrieval = { ...made.retrieval, retrieve: async () => outcomeOf(results) };
    const providers: WorkerProviders = { ...made, research, retrieval };
    const { run, plan } = await plannedRun(providers, { harness: { type: 'massively_parallel', researchDeadlineMs } });
    const branch = plan.branches[0] as ResearchPlan['branches'][0];
    const { handler } = jobHandler('research.branch', providers);

    const started = Date.now();
    const task = await runBranch(run, branch, ['revenue of the next quarter'], handler);
    const elapsed = Date.now() - started;

    // No attempt of a read stays open.
    const reads = await admin.query<{ status: string; code: string | null; ended: string | null }>(
      "select status, error->>'code' as code, ended_at_ms::text as ended from provider_attempts where run_id = $1 and provider = 'direct'",
      [run.id],
    );
    expect(reads.rows.map((row) => ({ status: row.status, code: row.code, ended: row.ended !== null }))).toEqual([
      { status: 'failed', code: 'cancelled', ended: true },
      { status: 'failed', code: 'cancelled', ended: true },
      { status: 'failed', code: 'cancelled', ended: true },
    ]);
    await service.cancelRun(OWNER, run.id);
    // The three reads took the three places of the search, so the fourth result gave no read.
    expect(requested).toHaveLength(3);
    return { task, requested, passages: ((given as ExtractionInput).passages ?? []).map((passage) => passage.text), elapsed };
  };

  test('a page that is not in before the wait of the branch ends stays an excerpt, and the task ends its reads', async () => {
    const { task, passages, elapsed } = await branchOnSlowPages(30_000);

    // The branch waited for the pages for the time of its wait. Then it went on with the excerpts of the results.
    expect(elapsed).toBeGreaterThanOrEqual(PAGE_WAIT_MS);
    expect(task.result).toMatchObject({ outcome: 'applied', reading: { passages: 4, pages: 0, read: 4 } });
    expect(passages).toEqual([
      'The snippet of a page that answers slowly.',
      'The snippet of the second page that answers slowly.',
      'The snippet of the third page that answers slowly.',
      'The snippet of a page that answers.',
    ]);
  }, DATABASE);

  test('a branch does not wait for its pages in the time that its batch and its extraction need before the end of the research', async () => {
    // The research of the run ends three seconds after the creation of the run. When the searches of the branch end,
    // the branch has less time left than its reserve and its full wait.
    const { task, passages, elapsed } = await branchOnSlowPages(3_000);

    // The branch did not wait for the time of its wait. The extraction got the excerpts, as the pages did not answer.
    expect(elapsed).toBeLessThan(PAGE_WAIT_MS);
    expect(task.result).toMatchObject({ outcome: 'applied', reading: { passages: 4, pages: 0, read: 4 } });
    expect(passages).toHaveLength(4);
  }, DATABASE);

  test('the branch job reads the passages and states the claims that the tuning values of the run set', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // The deployment seals its tuning values into each run that it admits.
    const tuned = createResearchService({ store, configuration: { ...DEPLOYMENT, tuning: { fast: { extractionPassages: 2, extractionClaims: 4 } } } });
    const created = await tuned.createRun(OWNER, {
      topic: TOPIC,
      depth: 'quick',
      harness: { type: 'massively_parallel', researchDeadlineMs: 30_000 },
      idempotencyKey: `worker-test-key-${++keys}`,
    } as CreateRunInput);
    const run = await runOf(created.id);
    expect(run.configuration.tuning).toEqual({ ...RESEARCH_MODE_PRESETS.fast.tuning, extractionPassages: 2, extractionClaims: 4 });
    await service.advanceRun(run.id, { to: 'researching' });
    const plan = await providers.research.plan(run.request.topic, callContext(run.id));
    await service.setPlan(run.id, { plan });
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The model of the test keeps the input of its calls.
    const extract = providers.research.extract;
    const given: ExtractionInput[] = [];
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input, context) => {
        given.push(input);
        return extract(input, context);
      },
    };
    const { handler } = jobHandler('research.branch', { ...providers, research }, { operations: spyOperations().operations });

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    // The branch found more passages than the run lets one extraction read. The model made one call, it read two
    // passages with the sources of those passages only, and the task asks it for at most four claims.
    expect(result.sources as number).toBeGreaterThan(2);
    expect(given).toHaveLength(1);
    const input = given[0] as ExtractionInput;
    expect(input.maxClaims).toBe(4);
    expect((input.passages ?? []).length).toBe(2);
    expect(input.sources).toHaveLength(2);
    expect(input.sources.map((source) => source.id)).toEqual((input.passages ?? []).map((passage) => passage.sourceId));
    // The batch of the task states each passage of the branch. Only the model read fewer. The result states both
    // counts: each passage of the task can be read, and the extraction read the limit of the run.
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.passages.length).toBe(result.sources as number);
    expect(result.reading).toMatchObject({ passages: result.sources, unreadable: 0, read: 2 });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job searches each distinct query once in the fast mode, and the result states the calls of the retrieval', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // The mode of the run does not set the mode of a search. spec.md §4.4 gives a deeper mode only to a material gap.
    const run = await newRun({ depth: 'deep' });
    await service.advanceRun(run.id, { to: 'researching' });
    const plan = await providers.research.plan(run.request.topic, callContext(run.id));
    await service.setPlan(run.id, { plan });
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const first = branch.queries[0] as string;
    // The first query is in the list three times: once with spaces around it.
    const queries = [...branch.queries, `  ${first}  `, first];
    const work = { branchId: branch.id, objective: branch.objective, queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    const search = providers.retrieval.default.search;
    const requests: SearchRequest[] = [];
    const recording: SearchProvider = { ...search, search: async (request, context) => { requests.push(request); return search.search(request, context); } };
    const retrieval = createRetrievalPolicy({ default: { name: 'fixture', search: recording }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => randomUUID(), now: Date.now });
    const { handler } = jobHandler('research.branch', { ...providers, retrieval });

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome.ok).toBe(true);
    expect(requests).toEqual(uniqueQueries(branch.queries).map((query) => ({ query: normalizeQuery(query), mode: 'fast' })));
    const result = outcome.ok ? outcome.result : {};
    expect(result).toMatchObject({ outcome: 'applied', round: 1, skipped: 0, duplicates: 0, refusedByBudget: 0 });
    expect(result.sources).toBeGreaterThan(0);
    const calls = (result.retrieval ?? []) as Record<string, unknown>[];
    expect(calls).toHaveLength(requests.length);
    for (const call of calls) expect(call).toMatchObject({ provider: 'fixture', kind: 'first', outcome: 'succeeded' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job makes no call to the extraction model when the search gives no result', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const plan = await providers.research.plan(run.request.topic, callContext(run.id));
    await service.setPlan(run.id, { plan });
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The search of the test gives no result, so the job has no passage to read.
    const empty: SearchProvider = { ...providers.retrieval.default.search, search: async () => [] };
    const retrieval = createRetrievalPolicy({ default: { name: 'fixture', search: empty }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => randomUUID(), now: Date.now });
    const extract = providers.research.extract;
    const reads: unknown[] = [];
    const research = {
      ...providers.research,
      extract: async (...args: Parameters<typeof extract>) => {
        reads.push(args[0]);
        return extract(...args);
      },
    };
    const { handler } = jobHandler('research.branch', { ...providers, retrieval, research } as WorkerProviders);

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome).toMatchObject({ ok: true, result: { outcome: 'applied' } });
    // The model reads no passage, so the job does not call it.
    expect(reads).toEqual([]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job counts a result that the contract refuses, a repetition and a query that the budget refused', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The search of the test adds to the first answer a result with a link that the contract refuses, and a copy of
    // the first result.
    const search = providers.retrieval.default.search;
    let first = true;
    const wide: SearchProvider = {
      ...search,
      search: async (request, context) => {
        const results = await search.search(request, context);
        if (!first) return results;
        first = false;
        return [...results, REFUSED_LINK_RESULT, results[0]].filter((result) => result !== undefined);
      },
    };
    const refusedQuery = normalizeQuery(branch.queries[0] as string);
    const retrieval = createRetrievalPolicy({
      default: { name: 'fixture', search: wide },
      configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
      // The budget admits each call, except the search of the first query.
      reserve: (call) => (call.request.query === refusedQuery ? undefined : randomUUID()),
      now: Date.now,
    });
    const { handler } = jobHandler('research.branch', { ...providers, retrieval });

    const outcome = await handler(params, fakeContext().ctx);

    // The task succeeds with the sources of the other queries.
    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    expect(result).toMatchObject({ outcome: 'applied', round: 1, skipped: 2, duplicates: 1, refusedByBudget: 1 });
    expect(result.sources).toBeGreaterThan(0);
    const calls = (result.retrieval ?? []) as Record<string, unknown>[];
    expect(calls).toHaveLength(uniqueQueries(branch.queries).length - 1);
    expect((await store.tasks.get(run.id, params.taskKey))?.state).toBe('succeeded');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the budget refuses each search of a branch: the task ends with the outcome `budget` and makes no call to a model', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The budget refuses the reservation of each search.
    const retrieval = createRetrievalPolicy({ default: { name: 'fixture', search: providers.retrieval.default.search }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => undefined, now: Date.now });
    const models: string[] = [];
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input, context) => {
        models.push('extract');
        return providers.research.extract(input, context);
      },
      analyze: async (input, context) => {
        models.push('analyze');
        return providers.research.analyze(input, context);
      },
    };
    const { handler } = jobHandler('research.branch', { ...providers, retrieval, research });

    const outcome = await handler(params, fakeContext().ctx);

    const queries = uniqueQueries(branch.queries).length;
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        outcome: 'budget', sources: 0, skipped: queries, refusedByBudget: queries,
        accepted: { sources: 0, passages: 0, candidates: 0 },
        followUpQueries: [], notes: 'The budget of the run refused more research.',
      },
    });
    // No search started, and no model read a passage.
    expect(models).toEqual([]);
    expect((await attemptsOf(run.id)).filter((attempt) => attempt.operation === 'search')).toEqual([]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('at the least limit of spend that admission accepts, the budget refuses the extraction of the claims after the plan and the searches: the task ends with the outcome `budget`', async () => {
    // The limit is the least that admission accepts. The run keeps 56,000 micro-USD for its report, so its research
    // has 10,000. The plan, the searches and the extraction of the claims of one branch cost more. The reserve of the
    // report stays whole (spec.md §2.4).
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: budgetedLedgerOf(), now: Date.now });
    const run = await newRun({ harness: { type: 'massively_parallel', maxCostUsd: 0.066, researchDeadlineMs: 30_000 } });
    await service.advanceRun(run.id, { to: 'researching' });
    const plan = await providers.research.plan(run.request.topic, callContext(run.id));
    await service.setPlan(run.id, { plan });
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    const { handler } = jobHandler('research.branch', providers);

    const outcome = await handler(params, fakeContext().ctx);

    const queries = uniqueQueries(branch.queries).length;
    expect(outcome).toMatchObject({ ok: true, result: { outcome: 'budget', skipped: 0, duplicates: 0, refusedByBudget: 0, followUpQueries: [], notes: 'The budget of the run refused more research.' } });
    const result = outcome.ok ? outcome.result : {};
    // Each query recorded the sources that it found. The batch of the claims of the task has no candidate.
    expect(result.sources).toBeGreaterThan(0);
    expect(result.accepted).toMatchObject({ candidates: 0 });
    const operations = (await attemptsOf(run.id)).map((attempt) => attempt.operation);
    // Each query made its search. The budget refused the extraction before it started, so the analysis did not start.
    expect(operations.filter((operation) => operation === 'search')).toHaveLength(queries);
    expect(operations).not.toContain('extract_claims');
    expect(operations).not.toContain('analyze');
    const usage = (await service.getRun(OWNER, run.id)).usage;
    expect(usage.reportedCostUsd).toBe(queries * 0.001);
    // The research spent less than its 10,000 micro-USD, and no reservation stays pending.
    expect(usage.reportedCostUsd + usage.estimatedCostUsd).toBeLessThan(0.01);
    expect(usage.pendingReservationCostUsd).toBe(0);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the budget refuses the analysis of a branch: the task ends with the outcome `budget` and no follow-up query, and the claims stay in the ledger', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerRefusing('analyze'), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    const { handler } = jobHandler('research.branch', providers);

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome).toMatchObject({ ok: true, result: { outcome: 'budget', skipped: 0, refusedByBudget: 0, followUpQueries: [], notes: 'The budget of the run refused more research.' } });
    expect((outcome.ok ? outcome.result : {}).sources).toBeGreaterThan(0);
    // The batch of the task is in the ledger before the analysis: the claims of the branch are not lost.
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.batchIds).toContain(params.taskKey);
    expect(ledger?.candidates.length).toBeGreaterThan(0);
    expect((await attemptsOf(run.id)).map((attempt) => attempt.operation)).not.toContain('analyze');
    expect((await store.tasks.get(run.id, params.taskKey))?.state).toBe('succeeded');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the budget refuses the plan: the task fails with the code `budget`, which asks for no new attempt, and the ledger has no plan', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerRefusing('plan'), now: Date.now });
    const { handler } = jobHandler('research.plan', providers);
    const params = await admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic });

    expect(await handler(params, fakeContext().ctx)).toEqual({ ok: false, error: { code: 'budget', retryable: false } });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'failed', error: { code: 'budget', retryable: false } });
    expect((await service.loadRun(run.id)).ledger?.plan).toBeUndefined();
    expect(await attemptsOf(run.id)).toEqual([]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a ledger that fails for another cause does not end the task as `budget`: the task fails with the code of the wrapped error', async () => {
    // The ledger refuses the analysis for a cause other than the budget of the run.
    const failing = (input: AttemptStart): ProviderError =>
      new ProviderError('adapter_error', { provider: input.provider, operation: input.operation, detail: 'reservation_conflict', message: 'The ledger has a reservation with that identifier.' });
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerFailingOn('analyze', failing), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    const { handler } = jobHandler('research.branch', providers);

    // The caller of the provider wrapped the error of the ledger. The outcome keeps its code, and it is not `budget`.
    expect(await handler(params, fakeContext().ctx)).toEqual({
      ok: false,
      error: { code: 'ledger_unavailable', provider: 'fixture', operation: 'analyze', sent: false, retryable: false },
    });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'failed', error: { code: 'ledger_unavailable' } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job sums hosted search refusals in its stored result', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const queries = ['logical replication limits', 'logical replication setup'];
    const work = { branchId: branch.id, objective: branch.objective, queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    const { response } = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'parallel', 'search-refused-results.json'), 'utf8')) as { response: { body: unknown } };
    const requests: string[] = [];
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(init?.body as string) as { search_queries: string[] };
      requests.push(...body.search_queries);
      return Response.json(response.body);
    }) as typeof globalThis.fetch;
    const live = makeProviders({ mode: 'live', environment: 'test', ledger: ledgerOf(), now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, fetch });
    const { handler } = jobHandler('research.branch', { ...providers, retrieval: live.retrieval });

    const outcome = await handler(params, fakeContext().ctx);

    expect(requests.sort()).toEqual(queries);
    expect(outcome).toMatchObject({ ok: true, result: { outcome: 'applied', skipped: 4 } });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { skipped: 4 } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch of the live mode states one independence group for the sources of an answer that derive from one origin, and they count once as corroboration', async () => {
    const fixture = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // The fixture mode has no judgment of dependence, so its acceptance does not depend on it.
    expect(fixture.decisions?.judgeDependence).toBeUndefined();
    // An answer of Parallel with four pages on four hosts: a release of Northwind, its syndicated copy, a report that
    // derives from the release, and a note with a check of its own. No two pages have the same text.
    const REVENUE = 'Northwind reported revenue of $4.2 billion for 2024.';
    const QUOTE = 'Northwind reported revenue of $4.2 billion for 2024';
    const RELEASE = 'https://ir.northwind.example/news/2024-results';
    const COPY = 'https://www.citydaily.example.net/business/northwind-2024';
    const MORNING = 'https://www.morningreport.example.org/markets/northwind-year';
    const ANALYST = 'https://www.independent-research.example.edu/notes/northwind-2024';
    const pages = [
      { url: RELEASE, title: 'Northwind announces its 2024 results', excerpts: ['Northwind reported revenue of $4.2 billion for 2024, up 9 percent from 2023.'] },
      { url: COPY, title: 'City Daily: Northwind results', excerpts: ['Northwind reported revenue of $4.2 billion for 2024, the company said on Tuesday, up 9 percent from 2023.'] },
      { url: MORNING, title: 'Morning Report: the Northwind year', excerpts: ['In its 2024 accounts, Northwind reported revenue of $4.2 billion for 2024, a record for the company.'] },
      { url: ANALYST, title: 'Analyst note on the Northwind accounts', excerpts: ['Our check of the filing confirms the figure: Northwind reported revenue of $4.2 billion for 2024.'] },
    ];
    // The titles of the pages that derive from the release.
    const DERIVES: ReadonlySet<string> = new Set(['Northwind announces its 2024 results', 'City Daily: Northwind results', 'Morning Report: the Northwind year']);
    /** Each request of the judgment of dependence, with its number of sources and of pairs. */
    const dependence: { sources: number; pairs: number }[] = [];
    let jevAvailable = true;
    // The search of Parallel answers with the four pages. Jev answers that two pages derive from one origin when the
    // release is the origin of both. Each other question gets the answer `yes`, or the relation `supports`.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== MEASURED_JEV_CONFIGURATION.endpoint) return Response.json({ results: pages });
      const body = JSON.parse(String(init?.body)) as { state: { items?: { title: string }[] }; questions: Record<string, { type: string; instructions?: string }> };
      const derives = (question: { type: string; instructions?: string }): boolean => /derive from one origin/.test(question.instructions ?? '');
      if (Object.values(body.questions).some(derives)) dependence.push({ sources: body.state.items?.length ?? 0, pairs: Object.keys(body.questions).length });
      if (!jevAvailable) return new Response('The provider is not available.', { status: 503 });
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, question]) => {
          if (derives(question)) {
            const named = [...(question.instructions ?? '').matchAll(/state\.items\[(\d+)\]/g)].map((match) => Number(match[1]));
            const dependent = named.every((at) => DERIVES.has(body.state.items?.[at]?.title ?? ''));
            return [id, { type: 'noul', noul: dependent ? 0.9 : 0.1 }];
          }
          return question.type === 'choice'
            ? [id, { type: 'choice', choice: 'supports', probabilities: { supports: 0.9, contradicts: 0.05, insufficient: 0.05 } }]
            : [id, { type: 'noul', noul: 0.9 }];
        }),
      );
      return new Response(JSON.stringify({ model: MEASURED_JEV_CALIBRATION.version, answers, usage: { input_tokens: 900, output_tokens: 90 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const live = makeProviders({ mode: 'live', environment: 'test', ledger: ledgerOf(), now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, fetch });
    // The adapters of the search and of the decisions are the adapters of the live mode. The research model is the model
    // of the fixture mode. It states the claim for each passage that has the quote.
    const research: WorkerProviders['research'] = {
      ...fixture.research,
      extract: async ({ passages }) => ({ claims: (passages ?? []).filter(({ text }) => text.includes(QUOTE)).map(({ sourceId }) => ({ text: REVENUE, quote: QUOTE, sourceId })) }),
    };
    const providers: WorkerProviders = { ...fixture, research, retrieval: live.retrieval, decisions: live.decisions, decisionsFor: live.decisionsFor };
    /**
     * A run with the policy of the live process and the plan of the fixture model. Its first branch searches one query.
     * The round of the coordinator then consolidates the candidates of the branch into claims.
     */
    const search = async (): Promise<{ run: ResearchRun; task: StoredTask; outcome: TaskOutcome; ledger: EvidenceLedger }> => {
      const run = await runOf((await createResearchService({ store, configuration: live.writerPolicy }).createRun(OWNER, requestOf())).id);
      await service.advanceRun(run.id, { to: 'researching' });
      const plan = await fixture.research.plan(run.request.topic, callContext(run.id));
      await service.setPlan(run.id, { plan });
      const branch = plan.branches[0] as ResearchPlan['branches'][number];
      const work = { branchId: branch.id, objective: branch.objective, queries: ['Northwind revenue 2024'], round: 1 };
      const params = await admitJob(run, 'research.branch', work, work);
      const { handler } = jobHandler('research.branch', providers);
      const outcome = await handler(params, fakeContext().ctx);
      await service.consolidateEvidence(run.id);
      const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
      const task = (await store.tasks.get(run.id, params.taskKey)) as StoredTask;
      await service.cancelRun(OWNER, run.id);
      return { run, task, outcome, ledger };
    };

    // The live mode gives the run the decision provider of its calibration, and that provider judges the dependence of two sources.
    const first = await search();
    expect(first.run.configuration.calibration).toEqual(MEASURED_JEV_CALIBRATION);
    const decisions = providers.decisionsFor?.({ calibration: first.run.configuration.calibration });
    expect([typeof decisions?.judgeDependence, decisions === live.decisions]).toEqual(['function', true]);
    expect(dependence).toEqual([{ sources: 4, pairs: 6 }]);
    expect([first.outcome, first.task]).toMatchObject([{ ok: true, result: { outcome: 'applied', sources: 4, grouped: 3, dependence: { pairs: 6, unjudged: 0 } } }, { state: 'succeeded', result: { grouped: 3, dependence: { pairs: 6, unjudged: 0 } } }]);
    // The name of the group is a digest of the canonical links of the set. The ledger of the store keeps it.
    const group = `dep_${createHash('sha256').update([RELEASE, COPY, MORNING].sort().join('\n'), 'utf8').digest('hex').slice(0, 24)}`;
    expect(first.ledger.sources.map(({ canonicalUrl, independenceGroup }) => [canonicalUrl, independenceGroup ?? null] as const).sort(([left], [right]) => left.localeCompare(right))).toEqual([
      [RELEASE, group],
      [COPY, group],
      [ANALYST, null],
      [MORNING, group],
    ]);
    // The consolidation made one claim of the four candidates. Four passages support it. Three of them belong to one
    // group, so the claim has two independent sources.
    expect([first.ledger.claims.length, first.ledger.links.length, first.ledger.claims[0]?.independentCorroboration]).toEqual([1, 4, 2]);
    // One request judged the sources, and one judged the six pairs.
    expect((await attemptsOf(first.run.id)).filter((row) => row.provider !== 'fixture').map((row) => `${row.provider}:${row.operation}:${row.status}`).sort()).toEqual([
      'jev:judge:succeeded',
      'jev:judge:succeeded',
      'parallel:search:succeeded',
    ]);

    // The decision provider is down. The task succeeds, no source has a group, and the four pages count as four sources.
    jevAvailable = false;
    const failed = await search();
    expect(dependence).toEqual([{ sources: 4, pairs: 6 }, { sources: 4, pairs: 6 }]);
    // The result of the stored task says that no one judged the six pairs, so the absent group is not read as six independent pairs.
    expect([failed.outcome, failed.task]).toMatchObject([{ ok: true, result: { outcome: 'applied', sources: 4, grouped: 0, dependence: { pairs: 6, unjudged: 6 } } }, { state: 'succeeded', result: { grouped: 0, dependence: { pairs: 6, unjudged: 6 } } }]);
    expect([failed.ledger.sources.length, failed.ledger.sources.some(({ independenceGroup }) => independenceGroup !== undefined)]).toEqual([4, false]);
    expect(failed.ledger.claims[0]?.independentCorroboration).toBe(4);
    // The fallback recorded that no one judged the six pairs. It made no call to the research model: the ledger has no attempt of Cerebras.
    const fallback = live.decisions as DecisionFallback;
    expect(fallback.fallbacks(failed.run.id).filter(({ operation }) => operation === 'judgeDependence').map(({ coverage }) => coverage)).toEqual([{ deterministic_filter: 0, research_model: 0, skipped: 6 }]);
    expect((await attemptsOf(failed.run.id)).filter((row) => row.provider !== 'fixture').map((row) => `${row.provider}:${row.operation}:${row.status}`).sort()).toEqual([
      'jev:judge:failed',
      'jev:judge:failed',
      'parallel:search:succeeded',
    ]);
  }, DATABASE);

  test('a crash after the commit of the batch leaves the record open, and the next delivery finds the batch and does no work again', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The analysis of the branch takes longer than a lease of the test. The heartbeat that runs then refuses: the
    // claim of the handler ended, as it does when the process of the handler stops for a time.
    let stalled = false;
    const analyze = providers.research.analyze;
    const slow: WorkerProviders['research'] = {
      ...providers.research,
      analyze: async (input, context) => {
        stalled = true;
        await sleep(700);
        return analyze(input, context);
      },
    };
    const first = jobHandler('research.branch', { ...providers, research: slow }, { settings: { ...WORKER_SETTINGS, claimTimeoutSeconds: 0.5 } });
    const crashed = fakeContext({
      heartbeat: async () => {
        if (stalled) throw new FailedTask();
      },
    });
    const refusal = await errorOf<FailedTask>(() => first.handler(params, crashed.ctx));
    expect(refusal).toBeInstanceOf(FailedTask);

    // The batch committed before the crash. The record has no outcome.
    const before = await service.loadRun(run.id);
    expect(before.ledger?.batchIds).toContain(params.taskKey);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'running', completedAt: null });
    const captures = await captureCount(run.id);
    expect(captures).toBeGreaterThan(0);

    // The queue gives the task again. The second delivery finds the batch by the key of the task. The ledger and the
    // captures do not change.
    const spy = spyOperations();
    const second = jobHandler('research.branch', providers, { operations: spy.operations });
    const outcome = await second.handler(params, fakeContext().ctx);
    expect(outcome).toMatchObject({ ok: true, result: { outcome: 'duplicate' } });
    const after = await service.loadRun(run.id);
    expect(after.ledger).toEqual(before.ledger);
    expect(await captureCount(run.id)).toBe(captures);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { outcome: 'duplicate' } });
    // The second delivery read the mark of the batch in the ledger and wrote nothing.
    expect(spy.writes()).toEqual([]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a run that ended closes the task with `run_terminal`, and the adapter makes no call and retries nothing', async () => {
    const run = await newRun();
    await service.cancelRun(OWNER, run.id);
    const spy = spyOperations();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { handler } = jobHandler('research.plan', providers, { operations: spy.operations });
    const params = await admitJob(run, 'research.plan', run.request.topic, { question: run.request.topic });
    // The queue has the task, so its record is `queued` when Absurd gives the task to a worker.
    await store.tasks.markDispatched(run.id, params.taskKey, { queueName: 'research.plan', absurdTaskId: randomUUID() });
    const outcome = await handler(params, fakeContext().ctx);
    expect(outcome).toEqual({ ok: false, error: { code: 'run_terminal' } });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'failed', error: { code: 'run_terminal' }, completedAt: expect.any(String) });
    // No provider got a call, and the adapter wrote the outcome of the task only.
    expect(await attemptsOf(run.id)).toEqual([]);
    expect(spy.writes()).toEqual([]);
    // The operations of the report refuse a run that ended in the same way.
    const late = await errorOf<ServiceError>(() => service.writeFallbackReport(run.id, { version: 1 }));
    expect(late).toMatchObject({ code: 'run_terminal' });
  }, DATABASE);

  test('a task that comes to the queue of another kind of job ends with `wrong_queue` and does no work', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: planKey, attempt: 1, input: { question: run.request.topic } });
    const spy = spyOperations();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { handler } = jobHandler('research.branch', providers, { operations: spy.operations });
    const outcome = await handler({ runId: run.id, taskKey: planKey, attempt: 1 }, fakeContext().ctx);
    expect(outcome).toEqual({ ok: false, error: { code: 'wrong_queue', taskType: 'research.plan' } });
    expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'failed', error: { code: 'wrong_queue', taskType: 'research.plan' } });
    expect(spy.writes()).toEqual([]);
    expect(await attemptsOf(run.id)).toEqual([]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a delivery of a task of a run that does not exist, or of a key that no record has, ends with `not_found`, and a key that the contract refuses is an error: the adapter makes no call and writes nothing', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const spy = spyOperations();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { handler, log } = jobHandler('research.plan', providers, { operations: spy.operations });
    for (const params of [
      { runId: 'run_unknown', taskKey: jobTaskKey('research.plan', 'run_unknown', run.request.topic, 1), attempt: 1 },
      { runId: run.id, taskKey: 'research.plan:no-record-has-this-key', attempt: 1 },
    ]) {
      expect(await handler(params, fakeContext().ctx), params.taskKey).toEqual({ ok: false, error: { code: 'not_found' } });
    }
    // A key that the contract refuses is neither of the two: that error goes back to Absurd.
    const refusedKey = `research.plan:${'k'.repeat(128)}`;
    await expect(handler({ runId: run.id, taskKey: refusedKey, attempt: 1 }, fakeContext().ctx)).rejects.toMatchObject({ code: 'invalid_request', path: 'taskKey' });
    expect(spy.writes()).toEqual([]);
    expect(await attemptsOf(run.id)).toEqual([]);
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch task whose input has no identifier of a branch, no objective or no list of texts of queries ends with `conflict`, and the adapter makes no search', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const spy = spyOperations();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { handler, log } = jobHandler('research.branch', providers, { operations: spy.operations });
    const bad: Record<string, unknown>[] = [
      { branchId: 'branch_a', objective: 'The price of inference', queries: 'inference pricing' },
      { branchId: 'branch_a', objective: 'The price of inference', queries: ['inference pricing', 7] },
      { branchId: 'branch_a', objective: 7, queries: ['inference pricing'] },
      { branchId: 7, objective: 'The price of inference', queries: ['inference pricing'] },
    ];
    for (const [number, input] of bad.entries()) {
      const taskKey = jobTaskKey('research.branch', run.id, `bad input ${number}`, 1);
      await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1, input });
      const name = JSON.stringify(input);
      expect(await handler({ runId: run.id, taskKey, attempt: 1 }, fakeContext().ctx), name).toMatchObject({ ok: false, error: { code: 'conflict', retryable: true } });
      expect(await store.tasks.get(run.id, taskKey), name).toMatchObject({ state: 'failed', error: { code: 'conflict', retryable: true } });
    }
    expect(spy.writes()).toEqual([]);
    expect(await attemptsOf(run.id)).toEqual([]);
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a task of synthesis whose input has no version of the report that is an integer of 1 or more ends with `conflict`, and the adapter writes no draft', async () => {
    const spy = spyOperations();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run } = await plannedRun(providers);
    await service.stopResearch(run.id, { reason: 'sufficient' });
    await service.freezeDossier(run.id, { stopReason: 'sufficient' });
    const { handler } = jobHandler('research.synthesize', providers, { operations: spy.operations });
    for (const version of [undefined, null, '1', 0, 1.5, -1]) {
      const taskKey = jobTaskKey('research.synthesize', run.id, `bad version ${String(version)}`, 1);
      await store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey, attempt: 1, input: version === undefined ? {} : { version } });
      expect(await handler({ runId: run.id, taskKey, attempt: 1 }, fakeContext().ctx), `the version ${String(version)}`).toMatchObject({ ok: false, error: { code: 'conflict' } });
      expect(await store.tasks.get(run.id, taskKey), `the version ${String(version)}`).toMatchObject({ state: 'failed', error: { code: 'conflict' } });
    }
    expect(spy.writes()).toEqual([]);
    expect(await store.reports.findLatestDraft(run.id)).toBeNull();
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the result of a branch task states its round: the number of its input, and 1 when the input states none', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const { handler } = jobHandler('research.branch', providers);
    const branches = plan.branches.slice(0, 2);
    expect(branches.length).toBe(2);
    for (const [index, branch] of branches.entries()) {
      const round = index === 0 ? 3 : undefined;
      const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, ...(round === undefined ? {} : { round }) };
      const taskKey = jobTaskKey('research.branch', run.id, work, 1);
      await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1, input: work });
      expect(await handler({ runId: run.id, taskKey, attempt: 1 }, fakeContext().ctx), `the round ${String(round)}`).toMatchObject({ ok: true, result: { round: round ?? 1 } });
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the context of a provider call has the key of the task as its identifier, also for a key of exactly 128 characters', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const plan = base.research.plan;
    const given: CallContext[] = [];
    const providers = {
      ...base,
      research: {
        ...base.research,
        plan: async (...args: Parameters<typeof plan>) => {
          given.push(args[1]);
          return plan(...args);
        },
      },
    } as WorkerProviders;
    const { handler } = jobHandler('research.plan', providers);
    const keys = [128, 127].map((length) => {
      const prefix = `plan:${run.id}:`;
      return prefix + 'k'.repeat(length - prefix.length);
    });
    for (const taskKey of keys) {
      expect([...taskKey].length).toBeLessThanOrEqual(128);
      await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey, attempt: 1, input: { question: run.request.topic } });
      expect(await handler({ runId: run.id, taskKey, attempt: 1 }, fakeContext().ctx), `a key of ${[...taskKey].length} characters`).toMatchObject({ ok: true });
    }
    // The limit of a key in the contract is 128 characters. A key at the limit is still the identifier of the task.
    expect(given.map((context) => context.taskId)).toEqual(keys);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the outcome of a call that fails keeps the estimated cost that the error of the provider states, and no member when the error states none', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const spy = spyOperations();
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { handler, log } = jobHandler('research.plan', base, { operations: spy.operations });
    for (const estimatedCostMicroUsd of [7_000, undefined]) {
      const plan = async (): Promise<never> => {
        throw new ProviderError('provider_unavailable', {
          provider: 'fixture',
          operation: 'plan',
          message: 'The provider of the test has no answer.',
          sent: true,
          ...(estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd }),
        });
      };
      // The model of the test fails at its plan. The adapters and the clock are those of the process of the test.
      const providers = { ...base, research: { ...base.research, plan } } as WorkerProviders;
      const failing = createJobHandler('research.plan', { operations: spy.operations, providers, settings: WORKER_SETTINGS, log: log.log, now: Date.now });
      const params = await admitJob(run, 'research.plan', `estimated cost ${String(estimatedCostMicroUsd)}`, { question: run.request.topic });
      const outcome = await failing(params, fakeContext().ctx);
      expect(outcome, String(estimatedCostMicroUsd)).toMatchObject({
        ok: false,
        error: { code: 'provider_unavailable', provider: 'fixture', operation: 'plan', sent: true, retryable: true, ...(estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd }) },
      });
      expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({
        state: 'failed',
        error: { code: 'provider_unavailable', ...(estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd }) },
      });
    }
    expect(spy.writes()).toEqual([]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('when the record of the task ended before its handler wrote the outcome, the handler logs a warning and gives its outcome; another refusal of that write goes back to Absurd', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    for (const [code, closed] of [['conflict', true], ['unavailable', false]] as const) {
      const spy = spyOperations();
      const operations: ResearchOperations = {
        ...spy.operations,
        endTask: async () => {
          throw new ServiceError(code, `The record of the task takes no outcome now (${code}).`);
        },
      };
      const { handler, log } = jobHandler('research.plan', base, { operations });
      const params = await admitJob(run, 'research.plan', `the record ${code}`, { question: run.request.topic });
      const work = handler(params, fakeContext().ctx);
      if (closed) {
        // The reconciler or another worker ended the record. The outcome of the work is lost for the record, and the log says it.
        expect(await work).toMatchObject({ ok: true });
        expect(log.text()).toContain('The record of a task ended before its handler wrote the outcome.');
      } else {
        // An error of the database goes back to Absurd. A new delivery finds the record open and does the work again.
        await expect(work).rejects.toMatchObject({ code });
        expect(log.text()).not.toContain('The record of a task ended before its handler wrote the outcome.');
      }
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a call that ends without an answer is the outcome of the task, and the record keeps the code of the error', async () => {
    const stalled = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, fixtures: STALLED_FIXTURES });
    const run = await newRun({ topic: STALL_QUESTION });
    await service.advanceRun(run.id, { to: 'researching' });
    const params = await admitJob(run, 'research.plan', STALL_QUESTION, { question: STALL_QUESTION });
    const { handler, log } = jobHandler('research.plan', stalled, { settings: { ...WORKER_SETTINGS, callBudgetMs: 300 } });
    const startedAt = Date.now();
    const outcome = await handler(params, fakeContext().ctx);
    // The call used the time limit of a call of the worker process. A call that passes its limit is a timeout: the
    // request went out, and a new attempt can succeed.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'timeout', provider: 'fixture', operation: 'plan', sent: true, retryable: true, attemptId: expect.any(String) } });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'failed', error: { code: 'timeout', provider: 'fixture', operation: 'plan', retryable: true }, completedAt: expect.any(String) });
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a truncated writer without usable citations saves a sourced fallback from the dossier', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branches = jobHandler('research.branch', providers).handler;
    for (const branch of plan.branches) await runBranch(run, branch, branch.queries, branches);
    await service.stopResearch(run.id, { reason: 'sufficient' });
    await service.freezeDossier(run.id, { stopReason: 'sufficient' });
    const { handler } = jobHandler('research.synthesize', {
      ...providers,
      writers: [{
        selection: run.configuration.writer,
        writer: {
          async *stream(_dossier, _context, draft) {
            yield { version: draft.version, offset: 0, text: '# Result\n\n## Executive summary\nThe draft stopped here.' };
            throw new ProviderError('invalid_response', { provider: 'fixture', operation: 'synthesize', message: 'Output was truncated.' });
          },
        },
      }],
    });
    const params = await admitJob(run, 'research.synthesize', { version: 1 }, { version: 1 });
    expect(await handler(params, fakeContext().ctx)).toMatchObject({
      ok: true, result: { origin: 'fallback', version: 2, writerFailure: 'no_citations' },
    });
    expect((await service.loadRun(run.id)).draft?.text).toMatch(/\[S\d+\]/);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the synthesize job stores the draft of the report, and the verify job stores the report with its event', async () => {
    const spy = spyOperations();
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branches = jobHandler('research.branch', providers, { operations: spy.operations }).handler;
    for (const branch of plan.branches) await runBranch(run, branch, branch.queries, branches);
    await service.stopResearch(run.id, { reason: 'sufficient' });
    await service.freezeDossier(run.id, { stopReason: 'sufficient' });
    // Each branch job recorded its evidence through one operation only: one batch for each query that found a source,
    // and one batch with the key of its task.
    const writes = spy.writes();
    expect(writes.length).toBeGreaterThanOrEqual(plan.branches.length * 2);
    expect([...new Set(writes)]).toEqual(['recordEvidence']);

    // The draft is a boundary of its own: it is in the store before any report is.
    const synthesize = jobHandler('research.synthesize', providers, { operations: spy.operations });
    const draftParams = await admitJob(run, 'research.synthesize', { version: 1 }, { version: 1 });
    const draftOutcome = await synthesize.handler(draftParams, fakeContext().ctx);
    const afterDraft = await service.loadRun(run.id);
    expect(afterDraft.draft).toMatchObject({ version: 1, origin: 'fallback' });
    expect(afterDraft.draft?.text.length).toBeGreaterThan(0);
    expect(afterDraft.report).toBeNull();
    expect(draftOutcome).toEqual({ ok: true, result: { version: 1, origin: 'fallback', completion: afterDraft.draft?.completion, chars: [...(afterDraft.draft?.text ?? '')].length } });
    expect(spy.writes()).toEqual([...writes, 'writeFallbackReport']);

    const verify = jobHandler('research.verify', providers, { operations: spy.operations });
    const verifyParams = await admitJob(run, 'research.verify', { version: afterDraft.draft?.version }, { version: afterDraft.draft?.version });
    const reportOutcome = await verify.handler(verifyParams, fakeContext().ctx);
    const afterReport = await service.loadRun(run.id);
    expect(afterReport.report).toMatchObject({ version: 1 });
    expect(reportOutcome).toEqual({ ok: true, result: { artifactId: afterReport.report?.id, version: 1, verificationStatus: afterReport.report?.verificationStatus, revised: afterReport.report?.revised } });
    expect((await eventsOf(run.id)).map((event) => event.type)).toContain('report.completed');
    expect(spy.writes()).toEqual([...writes, 'writeFallbackReport', 'verifyReport']);

    // A second delivery of the verification gives the stored outcome. The report is stored once.
    expect(await verify.handler(verifyParams, fakeContext().ctx)).toEqual(reportOutcome);
    expect(spy.writes()).toEqual([...writes, 'writeFallbackReport', 'verifyReport']);
    expect((await eventsOf(run.id)).filter((event) => event.type === 'report.completed')).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

/** The capture of one search result of a test, as the job adapter makes it. */
function captureOf(runId: string, result: SearchResult): SourceCapture {
  const site = { provider: 'fixture', operation: 'search' } as const;
  return { snapshot: excerptSnapshotOf(result, { runId, retrievedAt: '2026-11-29T12:00:00.000Z', provider: 'fixture' }, site), content: result.snippet };
}

describe('the evidence batch above the limit of the store', () => {
  test('the service keeps the batch, refuses the capture above the limit as one rejection, and a second delivery is a duplicate', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const good = captureOf(run.id, GOOD_RESULT);
    const oversized = captureOf(run.id, OVERSIZED_RESULT);
    expect(Buffer.byteLength(oversized.content, 'utf8')).toBe(1_048_577);
    const batch: RecordEvidenceInput = {
      taskKey: jobTaskKey('research.branch', run.id, 'above-the-limit', 1),
      branchId: 'branch_a',
      sources: [good, oversized],
      passages: [
        { key: 'p0', sourceId: good.snapshot.id, text: GOOD_RESULT.snippet },
        { key: 'p1', sourceId: oversized.snapshot.id, text: '€€€€€' },
      ],
      candidates: [
        { key: 'c0', text: 'A claim that quotes the good source.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p0', relation: 'supports' }] },
        { key: 'c1', text: 'A claim that quotes the source above the limit.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p1', relation: 'supports' }] },
      ],
    };

    // 1. The batch does not fail. The other values are in the ledger, and the store has the capture of the good source.
    const recorded = await service.recordEvidence(run.id, batch);
    expect(recorded).toMatchObject({ outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 } });
    // 2. The refused capture is a rejection with the path of the content of the source and the code `too_big`. The
    //    passage that quotes it has no source, and the candidate that needs that passage has no evidence.
    expect(recorded.rejected.map(({ path, code }) => [path, code])).toEqual([
      ['sources[1].content', 'too_big'],
      ['passages[1]', 'unknown_source'],
      ['candidates[1].evidence[0]', 'unknown_source'],
      ['candidates[1]', 'evidence_required'],
    ]);
    for (const rejection of recorded.rejected) expect(rejection.message.length).toBeGreaterThan(0);
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.batchIds).toEqual([batch.taskKey]);
    expect(ledger?.sources.map((source) => source.id)).toEqual([good.snapshot.id]);
    expect(ledger?.passages.map((passage) => passage.sourceId)).toEqual([good.snapshot.id]);
    const passageId = ledger?.passages[0]?.id as string;
    expect(ledger?.candidates.map((candidate) => [candidate.text, candidate.evidence[0]?.passageId])).toEqual([['A claim that quotes the good source.', passageId]]);
    expect(await captureCount(run.id)).toBe(1);
    expect(await store.evidence.findContent(run.id, good.snapshot.id)).toBe(GOOD_RESULT.snippet);

    // 3. A second delivery of the batch gives `duplicate`. The ledger and the captures do not change.
    const before = await store.evidence.loadLedger(run.id);
    expect(await service.recordEvidence(run.id, batch)).toEqual({ outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
    expect(await store.evidence.loadLedger(run.id)).toEqual(before);
    expect(await captureCount(run.id)).toBe(1);

    // A capture with exactly the number of bytes of the limit passes the check of the service and the check of the store.
    const atLimit = captureOf(run.id, AT_LIMIT_RESULT);
    expect(Buffer.byteLength(atLimit.content, 'utf8')).toBe(1_048_576);
    const second: RecordEvidenceInput = {
      taskKey: jobTaskKey('research.branch', run.id, 'at-the-limit', 1),
      branchId: 'branch_a',
      sources: [atLimit],
      passages: [{ key: 'p0', sourceId: atLimit.snapshot.id, text: '€€€€€' }],
      candidates: [{ key: 'c0', text: 'A claim at the limit.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p0', relation: 'supports' }] }],
    };
    expect(await service.recordEvidence(run.id, second)).toMatchObject({ outcome: 'applied', rejected: [] });
    expect(await captureCount(run.id)).toBe(2);
    const stored = await admin.query<{ bytes: number }>('select octet_length(content)::int as bytes from source_contents where run_id = $1 and source_id = $2', [run.id, atLimit.snapshot.id]);
    expect(stored.rows[0]?.bytes).toBe(1_048_576);

    // 6. The store keeps its own check, and the schema of the store keeps its constraint.
    await expect(store.evidence.saveCaptures(run.id, [oversized])).rejects.toMatchObject({ code: 'too_large' });
    const inserted = await errorOf(() =>
      admin.query(
        // The statement has the content above the limit for a source that the store has. Without the constraint of the
        // size, it would conflict with the stored capture and do nothing.
        `insert into source_contents (run_id, owner_id, source_id, content)
         select s.run_id, $2, s.id, $3 from source_snapshots s where s.run_id = $1 and s.id = $4
         on conflict do nothing`,
        [run.id, OWNER, OVERSIZED_CONTENT, good.snapshot.id],
      ),
    );
    expect(inserted).toMatchObject({ code: '23514', constraint: 'source_contents_size' });
    expect(await captureCount(run.id)).toBe(2);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job keeps its batch when one search result is above the limit of the store, and it reads the start of a result above the limit of a passage', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The search of the test adds two results to the first query: one with a captured content above the limit of the
    // store, and one with a text above the limit of a passage. Each adapter of a research model refuses a passage
    // above its limit: with that text in the call, the call fails and the task fails with it. The model reads the
    // start of the long text, as one passage that the ledger accepts.
    const search = providers.retrieval.default.search;
    const firstQuery = normalizeQuery(branch.queries[0] as string);
    const wide: SearchProvider = {
      ...search,
      search: async (request, context) => {
        const results = await search.search(request, context);
        return request.query === firstQuery ? [...results, OVERSIZED_RESULT, LONG_RESULT] : results;
      },
    };
    // The policy of the test has the adapter of the test as its only provider.
    const retrieval = createRetrievalPolicy({ default: { name: providers.retrieval.default.name, search: wide }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => randomUUID(), now: Date.now });
    const extract = providers.research.extract;
    let given: ExtractionInput | undefined;
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input, context) => {
        given = input;
        return extract(input, context);
      },
    };
    const spy = spyOperations();
    const { handler, log } = jobHandler('research.branch', { ...providers, retrieval, research }, { operations: spy.operations });

    const outcome = await handler(params, fakeContext().ctx);

    // The task succeeds. The other values of the batch are in the ledger.
    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    const found = result.sources as number;
    const accepted = result.accepted as { sources: number; passages: number; candidates: number };
    expect(found).toBeGreaterThan(2);
    expect(accepted.candidates).toBeGreaterThan(0);
    // The model read no text above the limit of a passage, and it got the sources of the passages that it read. The
    // long result is there with the start of its text, and the capture above the limit of the store is not there.
    const input = given as ExtractionInput;
    const read = (input.passages ?? []) as { key: string; sourceId: string; text: string }[];
    expect(read).toHaveLength(found - 1);
    expect(input.sources).toHaveLength(found - 1);
    expect(read.every((passage) => [...passage.text].length <= PASSAGE_TEXT_CHARS)).toBe(true);
    expect(input.sources.map((source) => source.id)).toEqual(read.map((passage) => passage.sourceId));
    const longSource = input.sources.find((source) => source.canonicalUrl === canonicalizeUrl(LONG_RESULT.url));
    expect(read.find((passage) => passage.sourceId === longSource?.id)?.text).toBe('x'.repeat(PASSAGE_TEXT_CHARS));
    expect(input.sources.some((source) => source.canonicalUrl === canonicalizeUrl(OVERSIZED_RESULT.url))).toBe(false);
    // The outcome of the task names each refused value with its location and its code: the capture above the limit of
    // the store, and the passage that quotes it.
    const rejected = result.rejected as { path: string; code: string }[];
    const long = Number(/sources\[(\d+)\]\.content/.exec(rejected.find((item) => item.code === 'too_big')?.path ?? '')?.[1]);
    expect(rejected.map(({ path, code }) => [path, code])).toEqual([
      [`sources[${long}].content`, 'too_big'],
      [`passages[${long}]`, 'unknown_source'],
    ]);
    expect(result).toMatchObject({ outcome: 'applied', round: 1, skipped: 0, accepted: { sources: found - 1, passages: found - 1 } });
    // The task has one passage for each source that it found. No model can read the passage of the capture above the
    // limit, and the extraction read each other passage.
    expect(result.reading).toMatchObject({ passages: found, unreadable: 1, read: found - 1 });
    // The adapter writes through one operation only: one batch for each query that found a source, and the batch of
    // the claims, which has the key of the task.
    expect([...new Set(spy.writes())]).toEqual(['recordEvidence']);
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.batchIds.at(-1)).toBe(params.taskKey);
    expect(spy.writes()).toHaveLength(ledger?.batchIds.length ?? 0);
    for (const batch of ledger?.batchIds ?? []) expect(batch === params.taskKey || /^:q\d+$/.test(batch.slice(params.taskKey.length))).toBe(true);
    expect([ledger?.sources.length, ledger?.passages.length, ledger?.candidates.length]).toEqual([found - 1, found - 1, accepted.candidates]);
    // The store has the capture of each source but the one above its limit, and the capture keeps the complete text.
    expect(await captureCount(run.id)).toBe(found - 1);
    expect(await storedContent(run.id, longSource?.id ?? '')).toBe(LONG_RESULT.snippet);
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: outcome.ok ? outcome.result : null });
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the branch job gives the model a passage with exactly the limit of a passage, and the start of a text above the limit', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The search of the test adds two results to the first query: one with a text of exactly the limit of a passage,
    // and one whose text continues above the limit.
    const search = providers.retrieval.default.search;
    const firstQuery = normalizeQuery(branch.queries[0] as string);
    const wide: SearchProvider = {
      ...search,
      search: async (request, context) => {
        const results = await search.search(request, context);
        return request.query === firstQuery ? [...results, AT_PASSAGE_LIMIT_RESULT, ABOVE_PASSAGE_LIMIT_RESULT] : results;
      },
    };
    const retrieval = createRetrievalPolicy({ default: { name: providers.retrieval.default.name, search: wide }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => randomUUID(), now: Date.now });
    const extract = providers.research.extract;
    let given: ExtractionInput | undefined;
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input, context) => {
        given = input;
        return extract(input, context);
      },
    };
    const spy = spyOperations();
    const { handler, log } = jobHandler('research.branch', { ...providers, retrieval, research }, { operations: spy.operations });

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    const found = result.sources as number;
    // The model read each passage. The passage with exactly the limit is there with the text that the search gave.
    // The passage of the longer text is the start of that text, with exactly the limit.
    const input = given as ExtractionInput;
    const read = (input.passages ?? []) as { key: string; sourceId: string; text: string }[];
    expect(found).toBeGreaterThan(2);
    expect(read).toHaveLength(found);
    expect(read.filter((passage) => passage.text === AT_PASSAGE_LIMIT_RESULT.snippet)).toHaveLength(1);
    expect(read.every((passage) => [...passage.text].length <= PASSAGE_TEXT_CHARS)).toBe(true);
    const givenUrls = new Set(input.sources.map((source) => source.canonicalUrl));
    expect(input.sources).toHaveLength(read.length);
    expect(givenUrls.has(canonicalizeUrl(AT_PASSAGE_LIMIT_RESULT.url))).toBe(true);
    const above = input.sources.find((source) => source.canonicalUrl === canonicalizeUrl(ABOVE_PASSAGE_LIMIT_RESULT.url));
    expect(read.find((passage) => passage.sourceId === above?.id)?.text).toBe('z'.repeat(PASSAGE_TEXT_CHARS));
    // The ledger accepted each passage of the batch.
    expect(result.rejected).toEqual([]);
    const { ledger } = await service.loadRun(run.id);
    expect([ledger?.sources.length, ledger?.passages.length]).toEqual([found, found]);
    expect(result).toMatchObject({ outcome: 'applied', round: 1, skipped: 0 });
    // The task lost no passage: a model can read each one, and the extraction read each one.
    expect(result.reading).toMatchObject({ passages: found, unreadable: 0, read: found });
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the result of a branch task states its passages, the passages that the extraction read and those that no model can read, and the claims that it stated and kept', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // The deployment seals its tuning values into each run that it admits: one extraction reads two passages.
    const tuned = createResearchService({ store, configuration: { ...DEPLOYMENT, tuning: { fast: { extractionPassages: 2 } } } });
    const created = await tuned.createRun(OWNER, {
      topic: TOPIC,
      depth: 'quick',
      harness: { type: 'massively_parallel', researchDeadlineMs: 30_000 },
      idempotencyKey: `worker-test-key-${++keys}`,
    } as CreateRunInput);
    const run = await runOf(created.id);
    await service.advanceRun(run.id, { to: 'researching' });
    const plan = await providers.research.plan(run.request.topic, callContext(run.id));
    await service.setPlan(run.id, { plan });
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The search of the test adds one result whose captured content is above the limit of the store: no model can
    // read its passage.
    const search = providers.retrieval.default.search;
    const firstQuery = normalizeQuery(branch.queries[0] as string);
    const wide: SearchProvider = {
      ...search,
      search: async (request, context) => (request.query === firstQuery ? [...(await search.search(request, context)), OVERSIZED_RESULT] : search.search(request, context)),
    };
    const retrieval = createRetrievalPolicy({ default: { name: providers.retrieval.default.name, search: wide }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => randomUUID(), now: Date.now });
    // The model of the test states two claims. The quote of the first is in the passage that it cites. The quote of the
    // second is in no passage.
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input) => {
        const passage = (input.passages ?? [])[0];
        if (passage === undefined) throw new Error('The model of the test got no passage.');
        return {
          claims: [
            { text: 'A claim that quotes its passage.', quote: Array.from(passage.text).slice(0, 60).join(''), sourceId: passage.sourceId },
            { text: 'A claim that quotes no passage of the branch.', quote: 'This quote is in no passage of the branch.', sourceId: passage.sourceId },
          ],
        };
      },
    };
    const { handler, log } = jobHandler('research.branch', { ...providers, retrieval, research }, { operations: spyOperations().operations });

    const outcome = await handler(params, fakeContext().ctx);

    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    const found = result.sources as number;
    expect(found).toBeGreaterThan(3);
    // The task has one passage for each source that it found. One is unreadable, and the extraction read two of the
    // others: the limit of the run. The mode of the fixtures has no reader of pages, so the task read no page in full.
    // The model stated two claims, and the task kept one: the quote of the other is not in the passage that it cites.
    expect(result.reading).toEqual({ passages: found, pages: 0, unreadable: 1, read: 2, stated: 2, kept: 1 });
    expect(result.accepted).toMatchObject({ candidates: 1 });
    expect(result.outcome).toBe('applied');
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

// The characters that a store cannot keep. They come from code numbers, so that a reader of the source sees none.
const NUL = String.fromCharCode(0);
const LONE_SURROGATE = String.fromCharCode(0xdfff);
const UNSTORABLE: [label: string, character: string][] = [
  ['U+0000', NUL],
  ['a lone surrogate', LONE_SURROGATE],
];
const UNSTORABLE_MESSAGE = 'The text has U+0000 or a lone surrogate. A store cannot keep it as it is.';
/** Each text inside `value`. */
const textsOf = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value === null || typeof value !== 'object' ? [] : Object.values(value).flatMap(textsOf);
const NEWS_RESULT: SearchResult = {
  url: 'https://www.baynews.com/toll-2019',
  title: 'Bay News: the toll in 2019',
  snippet: 'Bay News confirmed on Tuesday that a two-axle vehicle pays $9.75 to cross the bridge. It rose from $7 in 2019.',
};
/** A search result with the character at the end of its snippet. The snippet is the captured content and the text of the passage. */
const poisonedResult = (character: string): SearchResult => ({ url: 'https://example.org/worker-test/poisoned', title: 'A page with such a text', snippet: `A member wrote that the toll is $9.75.${character}` });
/** A search result with the character in its title. Its snippet is good. */
const titledResult = (character: string): SearchResult => ({ url: 'https://example.org/worker-test/titled', title: `A title with such a text${character}`, snippet: 'A clean snippet of a page with such a title.' });

describe('the evidence batch with a text that the store cannot keep', () => {
  /** A batch with the character in the content of one capture, in the text of one passage and in the text of one candidate claim. The other values are good. */
  const batchWith = (runId: string, character: string): RecordEvidenceInput => {
    const good = captureOf(runId, GOOD_RESULT);
    const news = captureOf(runId, NEWS_RESULT);
    const poisoned = captureOf(runId, poisonedResult(character));
    return {
      taskKey: jobTaskKey('research.branch', runId, 'a-text-that-the-store-cannot-keep', 1),
      branchId: 'branch_a',
      sources: [good, poisoned, news],
      passages: [
        { key: 'p0', sourceId: good.snapshot.id, text: GOOD_RESULT.snippet },
        { key: 'p1', sourceId: poisoned.snapshot.id, text: 'A member wrote that the toll is $9.75.' },
        { key: 'p2', sourceId: news.snapshot.id, text: 'It rose from $7 in 2019.' },
        { key: 'p3', sourceId: news.snapshot.id, text: `a two-axle vehicle pays $9.75 to cross the bridge${character}` },
      ],
      candidates: [
        { key: 'c0', text: 'A claim that quotes the good source.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p0', relation: 'supports' }] },
        { key: 'c1', text: 'A claim that quotes the source with such a content.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p1', relation: 'supports' }] },
        { key: 'c2', text: 'A claim that quotes the second good source.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p2', relation: 'supports' }] },
        { key: 'c3', text: `A claim with such a text.${character}`, kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p2', relation: 'supports' }] },
        { key: 'c4', text: 'A claim that quotes the passage with such a text.', kind: 'fact', requiredQuestionIds: [], evidence: [{ passageKey: 'p3', relation: 'supports' }] },
      ],
    };
  };
  /** The parts of a ledger that have no identifier of the run. The batch identifier is the key of the task, which has the identifier of the run. */
  const contentOf = (ledger: EvidenceLedger | null) =>
    ledger === null
      ? null
      : {
          batches: ledger.batchIds.length,
          sources: ledger.sources.map(({ id, title, url }) => [id, title, url]),
          passages: ledger.passages.map(({ sourceId, text }) => [sourceId, text]),
          candidates: ledger.candidates.map(({ text, evidence }) => [text, evidence.map((link) => [link.passageId, link.relation])]),
        };

  test.each(UNSTORABLE)('the service keeps the batch with %s in the content of one capture, in the text of one passage and in the text of one candidate claim: the other values are in the ledger, and a second delivery is a duplicate', async (_label, character) => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const batch = batchWith(run.id, character);
    const [good, poisoned, news] = batch.sources as [SourceCapture, SourceCapture, SourceCapture];

    // 1. The batch does not fail on PostgreSQL. The other sources, passages and candidate claims of the batch are in
    //    the ledger and in the store.
    const recorded = await service.recordEvidence(run.id, batch);
    // 2. Each text with the character is one rejection with the path of the value and the code `invalid_value`.
    expect(recorded).toEqual({
      outcome: 'applied',
      accepted: { sources: 2, passages: 2, candidates: 2 },
      rejected: [
        { path: 'sources[1].content', code: 'invalid_value', message: UNSTORABLE_MESSAGE },
        { path: 'passages[1]', code: 'unknown_source', message: expect.any(String) },
        { path: 'passages[3].text', code: 'invalid_value', message: UNSTORABLE_MESSAGE },
        { path: 'candidates[1].evidence[0]', code: 'unknown_source', message: expect.any(String) },
        { path: 'candidates[1]', code: 'evidence_required', message: expect.any(String) },
        { path: 'candidates[3].text', code: 'invalid_value', message: UNSTORABLE_MESSAGE },
        { path: 'candidates[4].evidence[0]', code: 'invalid_value', message: expect.stringContaining(UNSTORABLE_MESSAGE) },
        { path: 'candidates[4]', code: 'evidence_required', message: expect.any(String) },
      ],
    });
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.sources.map((source) => source.id)).toEqual([good.snapshot.id, news.snapshot.id]);
    expect(ledger?.passages.map((passage) => passage.sourceId)).toEqual([good.snapshot.id, news.snapshot.id]);
    expect(ledger?.candidates.map((candidate) => candidate.text)).toEqual(['A claim that quotes the good source.', 'A claim that quotes the second good source.']);
    expect(await captureCount(run.id)).toBe(2);
    expect(await store.evidence.findContent(run.id, good.snapshot.id)).toBe(GOOD_RESULT.snippet);
    expect(await store.evidence.findContent(run.id, news.snapshot.id)).toBe(NEWS_RESULT.snippet);
    expect(await store.evidence.findContent(run.id, poisoned.snapshot.id)).toBeNull();

    // 3. A second delivery of the batch gives `duplicate`. The ledger and the captures do not change.
    const before = await store.evidence.loadLedger(run.id);
    expect(await service.recordEvidence(run.id, batch)).toEqual({ outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
    expect(await store.evidence.loadLedger(run.id)).toEqual(before);
    expect(await captureCount(run.id)).toBe(2);

    // 4. The store in the memory gives the same result for that batch, for its second delivery and for its ledger.
    const memory = InMemoryRunStore.open();
    const memoryService = createResearchService({ store: memory, configuration: DEPLOYMENT });
    const other = await memoryService.createRun(OWNER, { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: `worker-test-key-${++keys}` } as CreateRunInput);
    expect(await memoryService.recordEvidence(other.id, batchWith(other.id, character))).toEqual(recorded);
    expect(await memoryService.recordEvidence(other.id, batchWith(other.id, character))).toEqual({ outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
    expect(contentOf(await memory.evidence.loadLedger(other.id))).toEqual(contentOf(before));
    expect(await memory.evidence.findContent(other.id, good.snapshot.id)).toBe(GOOD_RESULT.snippet);
    expect(await memory.evidence.findContent(other.id, news.snapshot.id)).toBe(NEWS_RESULT.snippet);
    expect(await memory.evidence.findContent(other.id, poisoned.snapshot.id)).toBeNull();

    // 6. The store on PostgreSQL keeps its own check before it writes. The database refuses U+0000 by itself, but it
    //    would write U+FFFD in the place of the lone surrogate.
    await expect(store.evidence.saveCaptures(run.id, [poisoned])).rejects.toMatchObject({ code: 'invalid' });
    await expect(memory.evidence.saveCaptures(other.id, [captureOf(other.id, poisonedResult(character))])).rejects.toMatchObject({ code: 'invalid' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test.each(UNSTORABLE)('the branch job keeps its batch when a search result has %s in its snippet and another in its title, and the result of its task has no such text', async (_label, character) => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, plan } = await plannedRun(providers);
    const branch = plan.branches[0] as ResearchPlan['branches'][number];
    const work = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
    const params = await admitJob(run, 'research.branch', work, work);
    // The search of the test adds two results to the first query: one with the character in its snippet and one with
    // the character in its title.
    const search = providers.retrieval.default.search;
    const firstQuery = normalizeQuery(branch.queries[0] as string);
    const wide: SearchProvider = {
      ...search,
      search: async (request, context) => {
        const results = await search.search(request, context);
        return request.query === firstQuery ? [...results, poisonedResult(character), titledResult(character)] : results;
      },
    };
    // The policy of the test has the adapter of the test as its only provider.
    const retrieval = createRetrievalPolicy({ default: { name: providers.retrieval.default.name, search: wide }, configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION, reserve: () => randomUUID(), now: Date.now });
    // The model of the test adds one claim with the character in its text. It quotes the first passage that it read,
    // which is a good passage. Its analysis states a good follow-up query, one with the character, and notes with it.
    const extract = providers.research.extract;
    const analyze = providers.research.analyze;
    let given: ExtractionInput | undefined;
    const research: WorkerProviders['research'] = {
      ...providers.research,
      extract: async (input, context) => {
        given = input;
        const claims = await extract(input, context);
        const passage = input.passages?.[0] as { sourceId: string; text: string } | undefined;
        return { claims: [...claims.claims, { text: `The toll is $9.75 for a car.${character}`, quote: passage?.text ?? '', sourceId: passage?.sourceId ?? '' }] };
      },
      analyze: async (input, context) => ({
        ...(await analyze(input, context)),
        followUpQueries: ['golden gate toll 2027', `golden gate toll${character}`],
        notes: `Four sources state the toll.${character}`,
      }),
    };
    const spy = spyOperations();
    const { handler, log } = jobHandler('research.branch', { ...providers, retrieval, research }, { operations: spy.operations });

    const outcome = await handler(params, fakeContext().ctx);

    // The task succeeds on PostgreSQL: the store received the result of the task.
    expect(outcome.ok).toBe(true);
    const result = outcome.ok ? outcome.result : {};
    const found = result.sources as number;
    const accepted = result.accepted as { sources: number; passages: number; candidates: number };
    expect(found).toBeGreaterThan(2);
    expect(accepted.candidates).toBeGreaterThan(0);
    // The model read no passage with such a text, and it got no source of such a passage.
    const input = given as ExtractionInput;
    const read = (input.passages ?? []) as { key: string; sourceId: string; text: string }[];
    expect(read).toHaveLength(found - 1);
    expect(input.sources).toHaveLength(found - 1);
    expect(read.every((passage) => !hasUnstorableText(passage.text))).toBe(true);
    expect(input.sources.map((source) => source.id)).toEqual(read.map((passage) => passage.sourceId));
    expect(input.sources.some((source) => source.canonicalUrl === poisonedResult(character).url)).toBe(false);
    const titled = titledResult(character);
    const snapshot = input.sources.find((source) => source.canonicalUrl === titled.url);
    expect(snapshot?.title).toBe(new URL(titled.url).host);
    expect(read.find((passage) => passage.sourceId === snapshot?.id)?.text).toBe(titled.snippet);
    // The outcome names the refused capture, its passage and the claim with unstorable text.
    const rejected = result.rejected as { path: string; code: string }[];
    const place = Number(/sources\[(\d+)\]\.content/.exec(rejected[0]?.path ?? '')?.[1]);
    expect(rejected).toEqual([
      { path: `sources[${place}].content`, code: 'invalid_value' },
      { path: `passages[${place}]`, code: 'unknown_source' },
      { path: `candidates[${accepted.candidates}].text`, code: 'invalid_value' },
    ]);
    expect(result).toMatchObject({ outcome: 'applied', round: 1, accepted: { sources: found - 1, passages: found - 1 }, followUpQueries: ['golden gate toll 2027'], notes: '' });
    expect([...new Set(spy.writes())]).toEqual(['recordEvidence']);
    const { ledger } = await service.loadRun(run.id);
    expect(ledger?.batchIds.at(-1)).toBe(params.taskKey);
    expect(spy.writes()).toHaveLength(ledger?.batchIds.length ?? 0);
    for (const batch of ledger?.batchIds ?? []) expect(batch === params.taskKey || /^:q\d+$/.test(batch.slice(params.taskKey.length))).toBe(true);
    expect([ledger?.sources.length, ledger?.passages.length, ledger?.candidates.length]).toEqual([found - 1, found - 1, accepted.candidates]);
    expect(ledger?.sources.find((source) => source.id === snapshot?.id)?.title).toBe(new URL(titled.url).host);
    expect(ledger?.passages.find((passage) => passage.sourceId === snapshot?.id)?.text).toBe(titled.snippet);
    // The store has the capture of each source but the one with such a content, and no text with the character.
    expect(await captureCount(run.id)).toBe(found - 1);
    const stored = await store.tasks.get(run.id, params.taskKey);
    expect(stored).toMatchObject({ state: 'succeeded', result: outcome.ok ? outcome.result : null });
    // No text of the stored result and of the stored ledger has the character.
    const texts = [...textsOf(stored?.result), ...textsOf(ledger)];
    expect(texts.length).toBeGreaterThan(10);
    expect(texts).toContain('golden gate toll 2027');
    for (const text of texts) expect(hasUnstorableText(text), [...text].map((char) => char.codePointAt(0)?.toString(16)).join(' ')).toBe(false);
    expect(log.text()).not.toContain('"level":"error"');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

describe('the reconciler', () => {
  test('an intended task goes to its queue with its key as the identifier of the Absurd task', async () => {
    const worker = await manual();
    const run = await newRun();
    const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: planKey, attempt: 1, input: { question: run.request.topic } });
    expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'intended', queueName: null, absurdTaskId: null });

    const result = await worker.reconcile();

    // The pass sent the intended task, and it gave the run its coordinator task.
    expect(result).toMatchObject({ dispatched: 1, coordinators: 1, failedRuns: 0 });
    const plan = await store.tasks.get(run.id, planKey);
    expect(plan).toMatchObject({ state: 'queued', queueName: 'research.plan' });
    const absurdTaskId = plan?.absurdTaskId as string;
    expect(absurdTaskId).toEqual(expect.any(String));
    expect(await worker.pools.state('research.plan', absurdTaskId)).not.toBeNull();
    // A task that no worker claimed has one attempt and no worker.
    expect(await queueWorkOf(run.id, 'research.plan')).toEqual([expect.objectContaining({ key: planKey, state: 'pending', run_state: 'pending', attempt: 1, attempts: 1, claimed_by: null })]);
    const coordinator = await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1));
    expect(coordinator).toMatchObject({ state: 'queued', attempt: 1, input: { generation: 0 } });

    // A second pass changes nothing: the spawn gives the first Absurd task for the key.
    expect(await worker.reconcile()).toMatchObject({ dispatched: 0, coordinators: 0 });
    expect(await queueWorkOf(run.id, 'research.plan')).toHaveLength(1);
    expect(await queueWorkOf(run.id, COORDINATOR_QUEUE)).toHaveLength(1);
    expect(await store.tasks.get(run.id, planKey)).toMatchObject({ absurdTaskId });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a coordinator task gets the number of attempts of the coordinator, and a job the number of attempts of a job', async () => {
    const run = await newRun();
    const record = (
      await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: jobTaskKey('research.plan', run.id, run.request.topic, 1), attempt: 1, input: { question: run.request.topic } })
    ).task;
    const spawned: [WorkerTaskType, { idempotencyKey: string; maxAttempts: number }][] = [];
    const pools = {
      spawn: async (taskType: WorkerTaskType, _params: unknown, options: { idempotencyKey: string; maxAttempts: number }) => {
        spawned.push([taskType, options]);
        return { taskID: randomUUID() };
      },
    } as unknown as Pick<WorkerPools, 'spawn' | 'state' | 'cancel'>;
    for (const taskType of [COORDINATOR_QUEUE, 'research.branch'] as const) {
      expect(await spawnTask({ pools, settings: WORKER_SETTINGS }, { ...record, taskType })).toEqual({ taskType, absurdTaskId: expect.any(String) });
    }
    // The key of the record is the identifier of the Absurd task. The two numbers differ.
    expect(spawned.map(([taskType, options]) => [taskType, options.idempotencyKey, options.maxAttempts])).toEqual([
      [COORDINATOR_QUEUE, record.taskKey, 25],
      ['research.branch', record.taskKey, 10],
    ]);
    expect([WORKER_SETTINGS.coordinatorMaxAttempts, WORKER_SETTINGS.jobMaxAttempts]).toEqual([25, 10]);
    // The parameters of the Absurd task have the attempt of the record. The kernel reads it: the next task of a coordinator is the segment that follows.
    const segments: unknown[] = [];
    const recording = {
      spawn: async (taskType: WorkerTaskType, params: unknown) => {
        if (taskType === COORDINATOR_QUEUE) segments.push(params);
        return { taskID: randomUUID() };
      },
    } as unknown as Pick<WorkerPools, 'spawn' | 'state' | 'cancel'>;
    for (const attempt of [1, 2]) {
      await spawnTask({ pools: recording, settings: WORKER_SETTINGS }, { ...record, taskType: COORDINATOR_QUEUE, attempt });
    }
    expect(segments).toEqual([
      { runId: run.id, taskKey: record.taskKey, attempt: 1 },
      { runId: run.id, taskKey: record.taskKey, attempt: 2 },
    ]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a record that no queue has, and a record of a type that no queue serves, make no call to Absurd when a pass cancels them', async () => {
    const cancelled: [WorkerTaskType, string][] = [];
    const pools = {
      cancel: async (taskType: WorkerTaskType, absurdTaskId: string) => {
        cancelled.push([taskType, absurdTaskId]);
      },
    } as unknown as Pick<WorkerPools, 'spawn' | 'state' | 'cancel'>;
    const record = { id: 7, runId: 'run_of_the_test', taskKey: 'plan:run_of_the_test:x:1', attempt: 1, state: 'cancelled', input: null, createdAt: '2026-11-30T12:00:00.000Z', updatedAt: '2026-11-30T12:00:00.000Z' } as StoredTask;
    await cancelInQueue({ pools }, { ...record, taskType: 'research.plan', absurdTaskId: null });
    await cancelInQueue({ pools }, { ...record, taskType: 'research.no_queue', absurdTaskId: 'absurd_of_a_type_without_queue' });
    await cancelInQueue({ pools }, { ...record, taskType: 'research.branch', absurdTaskId: 'absurd_of_a_branch' });
    expect(cancelled).toEqual([['research.branch', 'absurd_of_a_branch'] as [WorkerTaskType, string]]);
  });

  test('a run that ended after the list of the pass gets no coordinator task: the decision under the lock reads that the run ended', async () => {
    const worker = await manual();
    const run = await newRun();
    await service.cancelRun(OWNER, run.id);
    // The list of the pass comes from before the end of the run: it still names the run. The store of the test keeps
    // the methods of the store of the worker.
    const late = Object.assign(Object.create(worker.store), {
      coordinator: { ...worker.store.coordinator, withoutCoordinator: async () => [run.id] },
    }) as typeof worker.store;
    const log = captureLog();
    const result = await reconcile({ store: late, operations: worker.operations, pools: worker.pools, settings: worker.settings, log: log.log, now: Date.now });
    expect(result).toEqual({ dispatched: 0, failed: 0, cancelled: 0, coordinators: 0, failedRuns: 0 });
    expect(await store.tasks.list(run.id)).toEqual([]);
    expect(log.text()).not.toContain('"level":"warn"');
  }, DATABASE);

  test('the task of a coordinator that a pass admits keeps the generation of the run at that moment', async () => {
    const worker = await manual();
    const run = await newRun();
    // The run stored three wakes and has no coordinator task. The count of the rounds of the next task starts at three.
    await signalStore.coordinator.set(run.id, { wakeGeneration: 3 });
    expect(await worker.reconcile()).toMatchObject({ coordinators: 1, failedRuns: 0 });
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', input: { generation: 3 } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a record of a type that no queue serves gets no question about its Absurd task and no outcome in the step of the open records', async () => {
    const worker = await manual();
    const run = await newRun();
    // A process with another set of types sent this record to a queue. This process serves no queue for its type.
    const taskKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.no_queue', taskKey, attempt: 1, input: {} });
    await admin.query("update research_run_tasks set state = 'queued', absurd_task_id = $3 where run_id = $1 and task_key = $2", [run.id, taskKey, 'absurd_of_a_type_without_queue']);
    const asked: [WorkerTaskType | null, string][] = [];
    const pools = {
      spawn: async (): Promise<never> => {
        throw new Error('No record goes to a queue in this pass.');
      },
      state: async (taskType: WorkerTaskType | null, absurdTaskId: string) => {
        asked.push([taskType, absurdTaskId]);
        // The records that the other tests of the file left keep their state.
        return absurdTaskId === 'absurd_of_a_type_without_queue' ? null : { state: 'running' };
      },
      cancel: async () => undefined,
    } as unknown as Pick<WorkerPools, 'spawn' | 'state' | 'cancel'>;
    const log = captureLog();
    const result = await reconcile({ store: worker.store, operations: worker.operations, pools, settings: worker.settings, log: log.log, now: Date.now });
    // No queue has a task with that identifier. A question about it would end the record with `queue_task_missing`. The process
    // does not ask, because it serves no queue for the type of the record.
    expect(asked.filter(([taskType]) => taskType === null)).toEqual([]);
    expect(result).toMatchObject({ failed: 0 });
    expect(await store.tasks.get(run.id, taskKey)).toMatchObject({ taskType: 'research.no_queue', state: 'queued', absurdTaskId: 'absurd_of_a_type_without_queue' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the tasks of a run that ended stop in the records and in the queues', async () => {
    const worker = await manual();
    const run = await newRun();
    const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    const otherKey = jobTaskKey('research.plan', run.id, 'another question of the test', 1);
    for (const taskKey of [planKey, otherKey]) {
      await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey, attempt: 1, input: { question: run.request.topic } });
    }
    await worker.reconcile();
    // A worker starts one of the two tasks. Then a client cancels the run.
    const started = await service.startTask(run.id, planKey, { queueName: 'research.plan', absurdTaskId: (await store.tasks.get(run.id, planKey))?.absurdTaskId ?? '' });
    expect(started.state).toBe('running');
    await service.cancelRun(OWNER, run.id);

    const result = await worker.reconcile();

    // The record that a worker started closes with `run_terminal`. The other plan task and the coordinator of the run
    // are cancelled.
    expect(result).toMatchObject({ failed: 1, cancelled: 2 });
    expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'failed', error: { code: 'run_terminal' } });
    expect(await store.tasks.get(run.id, otherKey)).toMatchObject({ state: 'cancelled' });
    const work = await queueWorkOf(run.id, 'research.plan');
    expect(work.map((item) => `${item.key} ${item.state}`).sort()).toEqual([`${planKey} cancelled`, `${otherKey} cancelled`].sort());
    // The coordinator of the run ends in the same way.
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'cancelled' });
    expect((await queueWorkOf(run.id, COORDINATOR_QUEUE)).map((item) => item.state)).toEqual(['cancelled']);
    // A third pass changes nothing.
    expect(await worker.reconcile()).toMatchObject({ failed: 0, cancelled: 0 });
  }, DATABASE);

  test('an open record whose Absurd task was cancelled closes with the reason, and no worker runs it again', async () => {
    const worker = await manual();
    const run = await newRun();
    const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: planKey, attempt: 1, input: { question: run.request.topic } });
    await worker.reconcile();
    const record = (await store.tasks.get(run.id, planKey)) as StoredTask;
    await service.startTask(run.id, planKey, { queueName: 'research.plan', absurdTaskId: record.absurdTaskId ?? '' });
    // An operator cancels the Absurd task of the record that a worker started.
    await worker.pools.cancel('research.plan', record.absurdTaskId as string);

    const result = await worker.reconcile();

    expect(result).toMatchObject({ failed: 1 });
    expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'failed', error: { code: 'cancelled', retryable: false } });
    expect(await worker.reconcile()).toMatchObject({ failed: 0 });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  for (const [state, past] of [[null, 'missing'], [{ state: 'failed' }, 'failed']] as const) {
    test(`an open record whose Absurd task is ${past} closes with an error for a new attempt`, async () => {
      const worker = await manual();
      const run = await newRun();
      const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
      await store.tasks.admit({ runId: run.id, taskType: 'research.plan', taskKey: planKey, attempt: 1, input: { question: run.request.topic } });
      await worker.reconcile();
      const record = (await store.tasks.get(run.id, planKey)) as StoredTask;
      await service.startTask(run.id, planKey, { queueName: 'research.plan', absurdTaskId: record.absurdTaskId ?? '' });
      // The question about that Absurd task gives the state of the test. Each other question goes to the pools of the worker.
      const real = worker.pools.state.bind(worker.pools);
      const pools = Object.assign(Object.create(worker.pools), {
        state: (taskType: WorkerTaskType, absurdTaskId: string) => (absurdTaskId === record.absurdTaskId ? Promise.resolve(state) : real(taskType, absurdTaskId)),
      }) as WorkerPools;
      const log = captureLog();

      const result = await reconcile({ store: worker.store, operations: worker.operations, pools, settings: worker.settings, log: log.log, now: Date.now });

      // The work is not lost: the record ends with an error that gets a new attempt, and the pass counts it.
      expect(result.failed).toBeGreaterThanOrEqual(1);
      expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'failed', error: { code: `queue_task_${past}`, retryable: true } });
      // A new pass finds no open record for that task: the record of the test changes no more.
      await worker.reconcile();
      expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'failed', error: { code: `queue_task_${past}` } });
      await service.cancelRun(OWNER, run.id);
    }, DATABASE);
  }

  test('an active run without a coordinator gets one, and a run whose coordinator ended too many times fails with a reason', async () => {
    const worker = await manual();
    const run = await newRun();
    const limit = WORKER_SETTINGS.maxCoordinatorRestarts;
    expect(limit).toBeGreaterThan(1);
    const endCoordinator = async (segment: number, outcome: TaskOutcome): Promise<void> => {
      const taskKey = coordinatorTaskKey(run.id, segment);
      await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey, attempt: segment });
      await service.startTask(run.id, taskKey, { queueName: COORDINATOR_QUEUE, absurdTaskId: randomUUID() });
      await service.endTask(run.id, taskKey, outcome);
    };
    // Each coordinator of the run ended before the run ended, but one of them handed the run over.
    for (let segment = 1; segment < limit; segment += 1) await endCoordinator(segment, { ok: false, error: { code: 'claim_ended' } });
    await endCoordinator(limit, { ok: true, result: { kind: 'handover', segment: limit + 1 } });

    // The handover is the normal end of a task of the coordinator. The reconciler starts the next segment.
    expect(await worker.reconcile()).toMatchObject({ coordinators: 1, failedRuns: 0 });
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, limit + 1))).toMatchObject({ state: 'queued', attempt: limit + 1 });
    expect((await runOf(run.id)).status).toBe('queued');

    // One more coordinator that ended reaches the limit. The reconciler fails the run and starts no coordinator.
    await endCoordinator(limit + 1, { ok: false, error: { code: 'claim_ended' } });
    expect(await worker.reconcile()).toMatchObject({ coordinators: 0, dispatched: 0, failedRuns: 1 });
    const failed = await runOf(run.id);
    expect(failed.status).toBe('failed');
    const events = await eventsOf(run.id);
    // A queued run cannot fail. Its research started and ended in the same pass, so the events show both.
    expect(events.map((event) => event.type)).toEqual(['run.started', 'run.terminal']);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: `The coordinator of the run ended ${limit} times before the run ended.` });
    expect(await store.tasks.list(run.id, { limit: 100 })).toHaveLength(limit + 1);
    // The next pass finds no active run: it changes nothing.
    expect(await worker.reconcile()).toMatchObject({ coordinators: 0, dispatched: 0, failed: 0, cancelled: 0, failedRuns: 0 });
  }, DATABASE);

  test('two passes that read the same run without a coordinator admit one coordinator task', async () => {
    const worker = await manual();
    const run = await newRun();
    // The first pass reads the list of the runs without a coordinator. It stops there, before it reads the records of
    // the run, as a process stops when its process pauses.
    let resume = (): void => undefined;
    let listRead = (): void => undefined;
    const paused = new Promise<void>((done) => {
      listRead = done;
    });
    const pausedStore: PostgresRunStore = new Proxy(worker.store, {
      get: (target, property) => {
        if (property !== 'coordinator') return Reflect.get(target, property) as unknown;
        return {
          ...target.coordinator,
          withoutCoordinator: async (options?: { limit?: number }) => {
            const runs = await target.coordinator.withoutCoordinator(options);
            listRead();
            await new Promise<void>((done) => {
              resume = done;
            });
            return runs;
          },
        };
      },
    });
    const first = reconcile({ store: pausedStore, operations: worker.operations, pools: worker.pools, settings: worker.settings, log: captureLog().log, now: Date.now });
    await paused;

    // The second process runs its pass to its end while the first pass has its list of before the coordinator existed.
    expect(await worker.reconcile()).toMatchObject({ coordinators: 1, dispatched: 0, failedRuns: 0 });
    resume();

    // The first pass reads the records under the lock of the run row. It finds the coordinator task and admits none.
    expect(await first).toMatchObject({ coordinators: 0, dispatched: 0, failedRuns: 0, failed: 0, cancelled: 0 });
    const coordinators = (await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE);
    expect(coordinators.map((task) => [task.taskKey, task.state])).toEqual([[coordinatorTaskKey(run.id, 1), 'queued']]);
    expect(await queueWorkOf(run.id, COORDINATOR_QUEUE)).toHaveLength(1);

    await service.cancelRun(OWNER, run.id);
    expect(await worker.reconcile()).toMatchObject({ coordinators: 0, failedRuns: 0 });
  }, DATABASE);

  test('a pass that cannot take the lock of the run row in its wait admits nothing, and the next pass gives the run its coordinator', async () => {
    const worker = await manual();
    const run = await newRun();
    // Another writer holds the lock of the run row: a reconciler must not wait for it without an end.
    const held = await holdRunRow(run.id);
    const startedAt = Date.now();
    try {
      const result = await worker.reconcile();
      const waitedMs = Date.now() - startedAt;
      expect(result).toMatchObject({ coordinators: 0, dispatched: 0, failedRuns: 0, failed: 0, cancelled: 0 });
      // The pass waited for the lock during the time limit of the wait, and it wrote nothing.
      expect(waitedMs).toBeGreaterThanOrEqual(200);
      expect(waitedMs).toBeLessThan(2_000);
      expect(await tasksOf(run.id)).toEqual([]);
    } finally {
      await held.release();
    }

    expect(await worker.reconcile()).toMatchObject({ coordinators: 1, dispatched: 0, failedRuns: 0 });
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', queueName: COORDINATOR_QUEUE });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

/**
 * A pool for `WorkerPools.open` that keeps the name of each queue that the process makes. With `pauseAfterRead`, the
 * process waits for the promise after it reads the names of the queues, before it makes a queue.
 */
function observedPool(pool: pg.Pool, options: { created: string[]; pauseAfterRead?: Promise<void> }): pg.Pool {
  const textOfQuery = (query: string | pg.QueryConfig): string => (typeof query === 'string' ? query : String(query.text));
  return new Proxy(pool, {
    get(target, property) {
      if (property === 'query') {
        return (query: string | pg.QueryConfig, values?: unknown[]) => {
          if (textOfQuery(query).includes('absurd.create_queue')) options.created.push(String(values?.[0]));
          return target.query(query, values);
        };
      }
      if (property === 'connect') {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, name) {
              if (name === 'query') {
                return async (query: string | pg.QueryConfig, values?: unknown[]) => {
                  const result = await inner.query(query, values);
                  if (options.pauseAfterRead !== undefined && textOfQuery(query).includes('absurd.list_queues')) await options.pauseAfterRead;
                  return result;
                };
              }
              const value = Reflect.get(inner, name);
              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as pg.Pool;
}

describe('the shared pools of the worker', () => {
  test('a process that starts takes no lock on the tables of a queue that exists, so it does not wait for a transaction that uses the queue', async () => {
    // The creation of a queue that exists takes a shared lock on each table of the queue. A transaction of a worker
    // holds these tables, for example when it delivers the completion signal. A process that made the queue again
    // would wait for that transaction here, and the two can be a deadlock of the database.
    const holder = await admin.connect();
    heldLocks.add(async () => {
      await holder.query('rollback').catch(() => undefined);
      holder.release();
    });
    await holder.query('begin');
    for (const table of ['r', 't', 'w', 'e']) await holder.query(`lock table absurd."${table}_${COORDINATOR_QUEUE}" in row exclusive mode`);

    // The process serves each queue. Its start ends while the transaction of the holder is open.
    const child = startChild({ name: 'late', queues: WORKER_TASK_TYPES });
    await ready(child);
    expect((await admin.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name).sort()).toEqual([...WORKER_TASK_TYPES].sort());
  }, SLOW);

  // The wait for the first connection of the server is `READY_MS`, and the rest of the test has `SLOW`.
  test('processes that start together on a database without queues make each queue once', async () => {
    const fresh = await createPrivateDatabase({ suffix: 'worker-queues' });
    const pools: pg.Pool[] = [];
    const opened: WorkerPools[] = [];
    let release: () => void = () => undefined;
    try {
      const firstPool = testPool(fresh.url, 4);
      const secondPool = testPool(fresh.url, 4);
      pools.push(firstPool, secondPool);
      await migrate(firstPool);
      const open = (pool: pg.Pool, workerName: string, options: { created: string[]; pauseAfterRead?: Promise<void> }) =>
        WorkerPools.open({ pool: observedPool(pool, options), queues: [], settings: WORKER_SETTINGS, log: captureLog().log, workerName, handler: () => async () => undefined });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first: string[] = [];
      const second: string[] = [];
      // The first process reads no queue, and it waits with the advisory lock.
      const firstOpening = open(firstPool, 'first', { created: first, pauseAfterRead: gate });
      await until(
        async () => (await secondPool.query<{ count: number }>("select count(*)::int as count from pg_locks where locktype = 'advisory' and granted")).rows[0].count,
        10_000,
        'the advisory lock of the first process',
      );
      const secondOpening = open(secondPool, 'second', { created: second });
      // The second process takes the same lock. It ends only after the first process made the queues.
      expect(await Promise.race([secondOpening.then(() => 'ended', () => 'failed'), sleep(300).then(() => 'waiting')])).toBe('waiting');
      release();
      opened.push(await firstOpening, await secondOpening);

      expect(first).toEqual([...WORKER_TASK_TYPES]);
      expect(second).toEqual([]);
      expect((await firstPool.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name).sort()).toEqual([...WORKER_TASK_TYPES].sort());
    } finally {
      release();
      for (const item of opened) await item.close().catch(() => undefined);
      for (const item of pools) await item.end().catch(() => undefined);
      await fresh.close();
    }
  }, READY_MS + SLOW);

  test('each worker starts with the settings of the process: the lease of a claim, the interval of the polls, the concurrency of its queue, and no fatal end of the process when a lease ends', async () => {
    // These settings go to the SDK of Absurd. The handlers send their heartbeats, so a run cannot show a wrong value.
    const starts = spyOn(Absurd.prototype, 'startWorker');
    try {
      await startInProcess({
        queues: ['research.branch', 'research.plan'],
        workerName: 'wiring',
        settings: { claimTimeoutSeconds: 3, pollIntervalSeconds: 0.4, concurrency: { ...WORKER_SETTINGS.concurrency, 'research.plan': 4, 'research.branch': 3 } },
      });
      // A worker has the name of the process and of its queue. The queues come in the order of the task types.
      expect(starts.mock.calls.map(([options]) => options)).toEqual([
        { workerId: 'wiring:research.plan', claimTimeout: 3, pollInterval: 0.4, concurrency: 4, fatalOnLeaseTimeout: false, onError: expect.any(Function) },
        { workerId: 'wiring:research.branch', claimTimeout: 3, pollInterval: 0.4, concurrency: 3, fatalOnLeaseTimeout: false, onError: expect.any(Function) },
      ]);
    } finally {
      starts.mockRestore();
    }
  }, DATABASE);

  test('a worker that does not stop gives its error to the caller, and the process still ends its connections', async () => {
    const start = Absurd.prototype.startWorker;
    const starts = spyOn(Absurd.prototype, 'startWorker').mockImplementation(function (this: Absurd, options?: SdkWorkerOptions) {
      if (options?.workerId === 'bad-stop:research.verify') return Promise.resolve({ close: () => Promise.reject(new Error('The worker did not stop.')) });
      return start.call(this, options);
    });
    try {
      const worker = await startInProcess({ queues: ['research.plan', 'research.verify'], workerName: 'bad-stop' });
      await expect(worker.close()).rejects.toThrow('The worker did not stop.');
      // The pool of the process and the pool of the coordinator ended, so no connection stays open after the error.
      await expect(worker.pools.pool.query('select 1')).rejects.toThrow('Cannot use a pool after calling end on the pool');
      await expect(worker.pools.poolOf(COORDINATOR_QUEUE).query('select 1')).rejects.toThrow('Cannot use a pool after calling end on the pool');
    } finally {
      starts.mockRestore();
    }
  }, DATABASE);

  test('the client of the queue of the coordinator has connections of its own, and the other clients share the pool of the worker', async () => {
    const worker = await startInProcess({ workerName: 'own-pool' });
    const own = worker.pools.poolOf(COORDINATOR_QUEUE);
    expect(own).not.toBe(worker.pools.pool);
    // A round of the coordinator needs two at one time: its transaction holds the row of its run, and its heartbeat needs a second.
    expect(own.options.max).toBe(4);
    expect(worker.pools.pool.options.max).toBe(worker.settings.poolSize);
    for (const taskType of WORKER_TASK_TYPES) {
      if (taskType !== COORDINATOR_QUEUE) expect(worker.pools.poolOf(taskType)).toBe(worker.pools.pool);
    }
    await worker.close();
    for (const pool of [worker.pools.pool, own]) await expect(pool.query('select 1')).rejects.toThrow('Cannot use a pool after calling end on the pool');
  }, DATABASE);

  test('two processes serve the same five queues and take three runs from the plan to a verified report', async () => {
    const providers = { fixtures: GAP_FIXTURES };
    const first = await startInProcess({ workerName: 'first', providers });
    const second = await startInProcess({ workerName: 'second', providers });
    // The third run has a gap after its first round. Its analysis states a follow-up query that closes the gap.
    const runs = await Promise.all([newRun(), newRun(), newRun({ topic: GAP_QUESTION })]);
    const ended = await Promise.all(runs.map((run) => waitTerminal(run.id)));

    const queues = (await admin.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name);
    expect(queues.sort()).toEqual([...WORKER_TASK_TYPES].sort());

    for (const run of ended) {
      const tasks = await tasksOf(run.id);
      expect(new Set(tasks.map((task) => task.taskType))).toEqual(new Set(WORKER_TASK_TYPES));
      expect(tasks.filter((task) => task.state !== 'succeeded').map((task) => `${task.taskKey} ${task.state} ${JSON.stringify(task.error)}`)).toEqual([]);
      // The boundaries of the run are in the store: the plan, the batches of evidence, the dossier, the draft and the report.
      const { ledger, draft, report } = await service.loadRun(run.id);
      expect(ledger?.plan?.branches.length).toBeGreaterThan(0);
      const branchKeys = tasks.filter((task) => task.taskType === 'research.branch').map((task) => task.taskKey).sort();
      // Each branch task has its batch with the key of its task, and one batch for each query that found a source.
      const batchIds = ledger?.batchIds ?? [];
      for (const key of branchKeys) {
        expect(batchIds).toContain(key);
        for (const batch of batchIds.filter((id) => id.startsWith(`${key}:`))) expect(/^:q\d+$/.test(batch.slice(key.length))).toBe(true);
      }
      expect(batchIds.filter((id) => !branchKeys.some((key) => id === key || id.startsWith(`${key}:`)))).toEqual([]);
      expect(ledger?.dossier).toBeDefined();
      expect(draft?.version).toBe(1);
      expect(report?.version).toBe(draft?.version);
      expect(run.status).toBe('partial');
      // A follow-up round is a second task of a branch. The loop dispatches it only for a required question without a
      // claim after the first round (spec.md §4.6): the run with the gap has one, and the other runs have none.
      const followUps = tasks.filter((task) => task.taskType === 'research.branch' && task.input?.round === 2);
      expect(followUps.length).toBe(run.request.topic === GAP_QUESTION ? 1 : 0);
      if (run.request.topic === GAP_QUESTION) expect(run.stopReason).toBe('sufficient');
      const events = await eventsOf(run.id);
      const types = events.map((event) => event.type);
      expect(types[0]).toBe('run.started');
      expect(types.indexOf('report.completed')).toBeGreaterThan(-1);
      expect(types.indexOf('report.completed')).toBeLessThan(types.indexOf('run.terminal'));
      expect(types.at(-1)).toBe('run.terminal');
      const coordinators = tasks.filter((task) => task.taskType === 'research.run');
      expect(coordinators.length).toBe(1);
      expect(coordinators[0]?.result).toEqual({ kind: 'finished' });
      // The cursor of the coordinator is at the last result of the jobs: the coordinator applied each outcome. Its
      // own record takes the last sequence of the run when the invocation ends.
      const succeeded = tasks.filter((task) => task.state === 'succeeded' && task.taskType !== COORDINATOR_QUEUE);
      const lastResult = Math.max(...succeeded.map((task) => task.resultSeq ?? 0));
      expect(coordinators[0]?.resultSeq).toBeGreaterThan(lastResult);
      expect(await store.coordinator.get(run.id)).toMatchObject({ status: 'completed', cursor: lastResult });
      // The speculative search started with the planning task, before the plan ended.
      const plan = tasks.find((task) => task.taskType === 'research.plan') as StoredTask;
      const branches = tasks.filter((task) => task.taskType === 'research.branch');
      const speculative = branches.filter((task) => task.input?.speculative === true);
      expect(speculative).toHaveLength(1);
      expect(Math.abs(Date.parse(speculative[0]?.createdAt as string) - Date.parse(plan.createdAt))).toBeLessThan(1_000);
      // The completion of the plan woke the coordinator at once. Without the wake event it waits 5 seconds.
      const firstBranch = branches.filter((task) => task.input?.speculative !== true).map((task) => Date.parse(task.createdAt)).sort((a, b) => a - b)[0] as number;
      expect(firstBranch - Date.parse(plan.completedAt as string)).toBeGreaterThan(0);
      expect(firstBranch - Date.parse(plan.completedAt as string)).toBeLessThan(2_500);
    }

    // Each task went to one of the two processes. Which process claims a task depends on the moment of its poll, and
    // a fixture job ends in milliseconds: one process can claim each task of a run. The test after this one proves
    // that the two processes claim tasks of one queue.
    for (const queue of WORKER_TASK_TYPES) {
      const claimers = (await Promise.all(ended.map((run) => queueWorkOf(run.id, queue)))).flat().map((row) => row.claimed_by);
      expect(claimers.length).toBeGreaterThan(0);
      for (const claimer of claimers) expect(claimer === `first:${queue}` || claimer === `second:${queue}`).toBe(true);
    }
    for (const worker of [first, second]) expect(textOf(worker)).toContain('The worker started in the fixture mode.');
  }, SLOW);

  test('three processes with fixed roles take one run from the plan to a verified report', async () => {
    const coordinator = startChild({ name: 'coordinator', queues: [COORDINATOR_QUEUE] });
    const planner = startChild({ name: 'planner', queues: ['research.plan', 'research.synthesize'] });
    const searcher = startChild({ name: 'searcher', queues: ['research.branch', 'research.verify'] });
    for (const child of [coordinator, planner, searcher]) await ready(child);
    const run = await newRun();

    const ended = await waitTerminal(run.id);

    expect(ended.status).toBe('partial');
    const servedBy: Record<string, string> = { 'research.run': 'coordinator', 'research.plan': 'planner', 'research.synthesize': 'planner', 'research.branch': 'searcher', 'research.verify': 'searcher' };
    for (const [queue, name] of Object.entries(servedBy)) {
      const work = await queueWorkOf(run.id, queue);
      expect(work.length).toBeGreaterThan(0);
      // Each task of the queue went to the process that serves the queue, and to no other process.
      for (const item of work) expect(item.claimed_by, `${queue}: ${JSON.stringify(work)}`).toBe(`${name}:${queue}`);
    }
    const tasks = await tasksOf(run.id);
    expect(tasks.filter((task) => task.state !== 'succeeded')).toEqual([]);
    expect((await service.loadRun(run.id)).report?.version).toBe(1);
  }, SLOW);

  test('two processes share one queue: each process claims a task, and the task of one process does not hold the other process', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    // Two runs, each with one task of a branch in the queue. The test puts them there before it holds the locks,
    // because a record needs the lock of the row of its run.
    const dispatcher = await manual();
    const work: { run: ResearchRun; taskKey: string }[] = [];
    for (let index = 0; index < 2; index += 1) {
      const { run, plan } = await plannedRun(providers);
      const branch = plan.branches[0] as ResearchPlan['branches'][number];
      const input = { branchId: branch.id, objective: branch.objective, queries: branch.queries, round: 1 };
      const taskKey = jobTaskKey('research.branch', run.id, input, 1);
      await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1, input });
      const absurdTaskId = (await dispatcher.pools.spawn('research.branch', { runId: run.id, taskKey, attempt: 1 }, { idempotencyKey: taskKey, maxAttempts: WORKER_SETTINGS.jobMaxAttempts })).taskID;
      await store.tasks.markDispatched(run.id, taskKey, { queueName: 'research.branch', absurdTaskId });
      work.push({ run, taskKey });
    }
    // A handler that starts a task waits for the lock of the row of its run. The test holds the two locks, so each
    // claimed task keeps the slot of its process until the test frees the locks.
    const held = [await holdRunRow(work[0].run.id), await holdRunRow(work[1].run.id)];
    // Each process runs one task of a branch at a time, and it runs its reconciler at its start only.
    const settings: Partial<WorkerSettings> = { reconcileIntervalMs: 3_600_000, concurrency: { ...WORKER_SETTINGS.concurrency, 'research.branch': 1 } };
    try {
      await startInProcess({ workerName: 'first', queues: ['research.branch'], settings });
      await startInProcess({ workerName: 'second', queues: ['research.branch'], settings });
      // The two tasks are in the queue. One process has one slot, so the two claims go to the two processes.
      const claimed = await until(async () => {
        const tasks = (await Promise.all(work.map(({ run }) => queueWorkOf(run.id, 'research.branch')))).flat();
        const running = tasks.filter((item) => item.run_state === 'running');
        return running.length === 2 ? running : undefined;
      }, 15_000, 'the claims of the two tasks');
      expect(claimed.map((item) => item.claimed_by).sort()).toEqual(['first:research.branch', 'second:research.branch']);
      expect(claimed.map((item) => item.attempt)).toEqual([1, 1]);
      // The handlers wait for the locks: no record started.
      for (const { run, taskKey } of work) expect(await store.tasks.get(run.id, taskKey)).toMatchObject({ state: 'queued', startedAt: null });
    } finally {
      for (const lock of held) await lock.release();
    }

    // The locks are free. Each handler goes on in its process, and the two tasks end: in the records, then in Absurd.
    await until(async () => {
      const records = await Promise.all(work.map(({ run, taskKey }) => store.tasks.get(run.id, taskKey)));
      if (!records.every((task) => task?.state === 'succeeded')) return undefined;
      const open = await Promise.all(work.map(({ run }) => openInAbsurd(run.id)));
      return open.every((count) => count === 0) ? true : undefined;
    }, 15_000, 'the end of the two tasks');
    for (const { run, taskKey } of work) {
      expect((await queueWorkOf(run.id, 'research.branch')).map((item) => [item.key, item.state])).toEqual([[taskKey, 'completed']]);
      // The ledger has the batch of the task and one batch for each query that found a source, and no other batch.
      const batches = (await service.loadRun(run.id)).ledger?.batchIds ?? [];
      expect(batches.filter((id) => !id.startsWith(`${taskKey}:`))).toEqual([taskKey]);
      for (const batch of batches.filter((id) => id.startsWith(`${taskKey}:`))) expect(/^:q\d+$/.test(batch.slice(taskKey.length))).toBe(true);
      await service.cancelRun(OWNER, run.id);
    }
  }, SLOW);

  test('four processes that start together give each of twelve runs one coordinator task', async () => {
    // The runs exist before each process starts. The first pass of each process finds runs without a coordinator task,
    // and a pass reads its list before another pass wrote the record of that coordinator.
    const runs = await Promise.all(Array.from({ length: 12 }, () => newRun()));
    await Promise.all(['north', 'east', 'south', 'west'].map((workerName) => startInProcess({ workerName })));

    const ended = await Promise.all(runs.map((run) => waitTerminal(run.id)));

    for (const run of ended) {
      expect(run.status).toBe('partial');
      const tasks = await tasksOf(run.id);
      expect(tasks.filter((task) => task.state !== 'succeeded').map((task) => `${task.taskKey} ${task.state} ${JSON.stringify(task.error)}`)).toEqual([]);
      // One coordinator task for the run: one record and one Absurd task. A second coordinator would compete with the
      // first one for the epoch of the run, and one of the two would end without an outcome.
      expect(tasks.filter((task) => task.taskType === COORDINATOR_QUEUE).map((task) => [task.taskKey, task.result])).toEqual([[coordinatorTaskKey(run.id, 1), { kind: 'finished' }]]);
      expect(await queueWorkOf(run.id, COORDINATOR_QUEUE)).toHaveLength(1);
    }
  }, SLOW);

  test('the coordinator wakes on the deadline of the research when no worker event comes', async () => {
    // No process serves the queues of the jobs: no task completes, and no event comes.
    await startInProcess({ queues: [COORDINATOR_QUEUE] });
    const run = await newRun({ harness: { type: 'massively_parallel', researchDeadlineMs: 3_000 } });

    // The stop of the research, the freeze of the dossier and the failure of the run are three rounds without a wait.
    // With no evidence, the status `synthesizing` lasts less than 60 ms, so a read of the run can miss it. The test
    // waits for the end of the run and reads what the rounds stored.
    const ended = await waitTerminal(run.id, 8_000);
    expect(ended).toMatchObject({ status: 'failed', stopReason: 'deadline' });

    // No task of the jobs woke the coordinator: the timer of its wait did. The plan task never started, because no
    // worker serves its queue, and the round after the deadline cancelled its record. The time of that record is the
    // clock of the wake: the stop came after the deadline of the research and less than 1,600 ms after it.
    const tasks = await tasksOf(run.id);
    const plan = tasks.find((task) => task.taskType === 'research.plan');
    expect(plan).toMatchObject({ state: 'cancelled', startedAt: null });
    const lateMs = Date.parse(plan?.completedAt ?? '') - researchEndOf(ended);
    expect(lateMs).toBeGreaterThanOrEqual(0);
    expect(lateMs).toBeLessThan(1_600);
    // The coordinator cancelled the record in its round. It cancelled the task in the queue after that round.
    expect((await queueWorkOf(run.id, 'research.plan')).map((work) => work.state)).toEqual(['cancelled']);

    // The one wake event of the run names the task of the coordinator: `endTask` publishes that signal in the round
    // that fails the run.
    expect((await wakeEventsOf(run.id)).map((event) => event.payload)).toEqual([{ taskKey: coordinatorTaskKey(run.id, 1) }]);
    // The deadline stopped the research before it had evidence. The dossier has no meaningful evidence, so the run
    // fails before the coordinator admits a task of synthesis. The reason states the limit that stopped the research.
    expect((await eventsOf(run.id)).at(-1)).toMatchObject({
      type: 'run.terminal',
      status: 'failed',
      reason: 'The time limit of the research ended before it found meaningful evidence, so there is no report.',
    });
    expect(tasks.find((task) => task.taskType === 'research.synthesize')).toBeUndefined();
  }, SLOW);

  test('a coordinator goes on in a new task of its queue after the set number of rounds, also when each wait puts its task to sleep', async () => {
    let rounds = 0;
    let ownRun: string | null = null;
    // Each of the four first rounds asks for a wait without a deadline. No task ends, so no event comes: each wait puts
    // the task to sleep, and Absurd starts the handler again after the idle time. The fifth round ends the run with a
    // failure, so that the reconciler starts no other coordinator. The loop is the loop of each run that the worker
    // gets, so it counts the rounds of the run of this test only.
    await startInProcess({
      loop: {
        round: async (context) => {
          if (context.run.id !== ownRun) return { action: 'finish' };
          rounds += 1;
          return rounds >= 5 ? { action: 'fail', reason: 'The test ends the run.' } : { action: 'wait' };
        },
      },
      settings: { handoverWaits: 2, idleWakeMs: 200 },
    });
    const run = await newRun();
    ownRun = run.id;
    // A run in research can end with a failure. A run that waits for its start cannot.
    await service.advanceRun(run.id, { to: 'researching' });

    // The first task ends, and the task that it admits at a handover ends too.
    const ended = async (): Promise<true | undefined> => {
      const first = await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1));
      if (first?.state !== 'succeeded') return undefined;
      const second = await store.tasks.get(run.id, coordinatorTaskKey(run.id, 2));
      return (second?.state === undefined || second.state === 'succeeded') && (await openInAbsurd(run.id)) === 0 ? true : undefined;
    };
    await until(ended, 20_000, 'the end of the tasks of the coordinator');

    // The first task ends after its third wait. The next task starts its count at the generation of its admission.
    expect(rounds).toBe(5);
    expect((await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE).map((task) => [task.taskKey, task.state, task.result])).toEqual([
      [coordinatorTaskKey(run.id, 1), 'succeeded', { kind: 'handover', segment: 2 }],
      [coordinatorTaskKey(run.id, 2), 'succeeded', { kind: 'finished' }],
    ]);
    // Each task of Absurd has one attempt, and both ended.
    expect((await queueWorkOf(run.id, COORDINATOR_QUEUE)).map((work) => [work.key, work.state, work.attempts])).toEqual([
      [coordinatorTaskKey(run.id, 1), 'completed', 1],
      [coordinatorTaskKey(run.id, 2), 'completed', 1],
    ]);
    // Each admission of a task of the coordinator stored the generation of the run at that time.
    expect((await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE).map((task) => [task.taskKey, task.input])).toEqual([
      [coordinatorTaskKey(run.id, 1), { generation: 0 }],
      [coordinatorTaskKey(run.id, 2), { generation: 3 }],
    ]);
    // The four waits added four generations to the run. The round that ends a coordinator adds none. The second task
    // read the outcome of the first, so the cursor is 1. Each start of the handler took one epoch.
    expect(await store.coordinator.get(run.id)).toMatchObject({ status: 'completed', wakeGeneration: 4, cursor: 1, epoch: 5 });
    expect((await runOf(run.id)).status).toBe('failed');
  }, SLOW);

  test('a job that runs longer than two leases keeps its claim with its heartbeats, and Absurd counts one attempt', async () => {
    await startInProcess({ providers: { fixtures: STALLED_FIXTURES }, settings: { callBudgetMs: 5_000 }, loop: createSequentialRunLoop({ maxAttempts: 1 }) });
    const run = await newRun({ topic: STALL_QUESTION });

    const ended = await waitTerminal(run.id, 30_000);

    const plan = (await tasksOf(run.id)).find((task) => task.taskType === 'research.plan') as StoredTask;
    // The call used its time limit of 5 seconds. That is more than two leases of 2 seconds.
    expect(Date.parse(plan.completedAt as string) - Date.parse(plan.startedAt as string)).toBeGreaterThanOrEqual(4_500);
    expect(plan.state).toBe('failed');
    // The task ended with its outcome. Absurd did not take the claim from the handler, so the task has one attempt.
    const work = (await queueWorkOf(run.id, 'research.plan')).find((item) => item.key === plan.taskKey) as QueueWork;
    expect(work.attempts).toBe(1);
    expect(work.state).toBe('completed');
    expect(ended.status).toBe('failed');
  }, SLOW);

  test('a coordinator that starts again after a crash goes on in the same task from the committed state', async () => {
    const first = startChild({ name: 'first-coordinator', queues: [COORDINATOR_QUEUE] });
    await ready(first);
    const run = await newRun();
    // The first coordinator starts the research and waits for the plan. No process serves the queues of the jobs.
    await until(async () => ((await queueWorkOf(run.id, COORDINATOR_QUEUE))[0]?.run_state === 'sleeping' ? true : undefined), 15_000, 'the first coordinator that waits for the plan');
    const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    expect((await store.tasks.get(run.id, planKey))?.state).toBe('queued');
    expect(await store.coordinator.get(run.id)).toMatchObject({ status: 'active', cursor: 0, wakeGeneration: 1 });
    const deadlineAt = (await store.coordinator.get(run.id))?.deadlineAt;
    expect(deadlineAt).not.toBeNull();

    // The process dies with its coordinator asleep.
    first.proc.kill(9);
    await first.proc.exited;

    // A new process takes the queue of the coordinator, and a process for the jobs starts.
    startChild({ name: 'second-coordinator', queues: [COORDINATOR_QUEUE] });
    await startInProcess({ workerName: 'jobs-after-the-crash', queues: JOB_QUEUES });
    const ended = await waitTerminal(run.id);

    expect(ended.status).toBe('partial');
    // The run has one record of a coordinator. The new process went on in the same Absurd task: the claim did not end.
    const coordinators = (await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE);
    expect(coordinators.map((task) => [task.taskKey, task.state, task.result])).toEqual([[coordinatorTaskKey(run.id, 1), 'succeeded', { kind: 'finished' }]]);
    const work = await queueWorkOf(run.id, COORDINATOR_QUEUE);
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({ key: coordinatorTaskKey(run.id, 1), attempts: 1, state: 'completed', claimed_by: 'second-coordinator:research.run' });
    // The state that the first coordinator committed is the state that the second one used. The rounds of the
    // research kept the deadline; the rounds after the research removed it.
    expect(await store.coordinator.get(run.id)).toMatchObject({ status: 'completed', deadlineAt: null });
    expect((await tasksOf(run.id)).filter((task) => task.state !== 'succeeded')).toEqual([]);
  }, SLOW);

  test('a coordinator whose process dies while it holds the claim gives its task to the next process when the lease ends', async () => {
    const run = await newRun();
    // The queue has the task of the coordinator before the lock: each record that the reconciler writes needs the
    // lock of the run row.
    await dispatchCoordinator(run);
    const held = await holdRunRow(run.id);
    let first: Child | undefined;
    try {
      // The handler of the first process waits for the lock of the run row. Its heartbeats keep its claim.
      first = startChild({ name: 'held-coordinator', queues: [COORDINATOR_QUEUE] });
      await until(async () => {
        const work = (await queueWorkOf(run.id, COORDINATOR_QUEUE))[0];
        return work?.run_state === 'running' && work.claimed_by === 'held-coordinator:research.run' ? work : undefined;
      }, 15_000, 'the coordinator that waits for the lock');
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', startedAt: null });
      // More than one lease passes. The claim stays with the handler that sends its heartbeats.
      await sleep(2_600);
      expect((await queueWorkOf(run.id, COORDINATOR_QUEUE))[0]).toMatchObject({ run_state: 'running', attempt: 1, claimed_by: 'held-coordinator:research.run' });
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ startedAt: null });

      // The process dies. No heartbeat extends the claim. Absurd fails the attempt when its lease ends, and the next
      // process that polls gets the second attempt. That attempt waits for the lock too.
      first.proc.kill(9);
      await first.proc.exited;
      startChild({ name: 'next-coordinator', queues: [COORDINATOR_QUEUE] });
      const secondAttempt = await until(async () => {
        const work = (await queueWorkOf(run.id, COORDINATOR_QUEUE)).find((item) => (item.attempt ?? 0) >= 2);
        return work?.run_state === 'running' && work.claimed_by === 'next-coordinator:research.run' ? work : undefined;
      }, 15_000, 'the second attempt of the task of the coordinator');
      expect(secondAttempt.attempt).toBe(2);
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', startedAt: null });
    } finally {
      await held.release();
    }

    // The lock is free. The second attempt starts the record and goes on; the run ends when a process for the jobs exists.
    await startInProcess({ workerName: 'jobs-after-the-lost-lease', queues: JOB_QUEUES });
    const ended = await waitTerminal(run.id);

    expect(ended.status).toBe('partial');
    // Absurd kept the first attempt as failed and gave the task a second attempt. One record of the coordinator covers both.
    const work = await queueWorkOf(run.id, COORDINATOR_QUEUE);
    expect(work.map((item) => [item.attempt, item.run_state, item.claimed_by])).toEqual([
      [1, 'failed', 'held-coordinator:research.run'],
      [2, 'completed', 'next-coordinator:research.run'],
    ]);
    expect(work.every((item) => item.key === coordinatorTaskKey(run.id, 1) && item.attempts === 2)).toBe(true);
    const coordinators = (await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE);
    expect(coordinators.map((task) => [task.taskKey, task.state, task.result])).toEqual([[coordinatorTaskKey(run.id, 1), 'succeeded', { kind: 'finished' }]]);
    expect(coordinators[0]?.startedAt).not.toBeNull();
  }, SLOW);

  test('the cancellation of the task of a coordinator closes its record, and the reconciler starts the next task of the coordinator', async () => {
    const run = await newRun();
    // The queue has the task of the coordinator before the lock: the reconciler closes the record under the lock.
    const absurdTaskId = await dispatchCoordinator(run);
    const held = await holdRunRow(run.id);
    // The gate is open. It counts the heartbeats of the handler of that task, and it holds none.
    const heartbeats = gateHeartbeatsOf(absurdTaskId, true);
    let worker: WorkerHandle;
    try {
      // The process serves each queue. Its reconciler runs when the test calls it. Its coordinator waits for the lock
      // of the run row before its first round, and its heartbeats keep its claim.
      worker = await startInProcess({ workerName: 'all-queues', settings: { reconcileIntervalMs: 3_600_000 } });
      await until(async () => {
        const work = (await queueWorkOf(run.id, COORDINATOR_QUEUE))[0];
        return work?.run_state === 'running' ? work : undefined;
      }, 15_000, 'the claim of the coordinator');
      // The claim proves that a handler has the task. It does not prove that the first heartbeat of the handler ended.
      // The handler sends that heartbeat before `startTask` waits for the lock of the run row. The gate counted that
      // heartbeat, and a session of the handler waits for the lock that the test holds. So the first heartbeat of the
      // handler came before the cancel of the test, and the handler waits for the lock.
      await until(async () => ((heartbeats.count > 0 && (await sessionsBlockedBy(held)) > 0) ? true : undefined), 15_000, 'the handler that sent its first heartbeat and that waits for the lock of the run row');
      const first = (await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))) as StoredTask;
      expect(first).toMatchObject({ state: 'queued', startedAt: null });
      // The test cancels the Absurd task of the coordinator, as an operator does. The next heartbeat of the handler
      // refuses. The handler waits for the lock, so it ends when the lock is free. Until then its invocation writes
      // nothing: no line of the log names the cancellation.
      await worker.pools.cancel(COORDINATOR_QUEUE, absurdTaskId);
      await until(async () => ((await queueWorkOf(run.id, COORDINATOR_QUEUE))[0]?.state === 'cancelled' ? true : undefined), 5_000, 'the cancellation in Absurd');
      expect(await store.tasks.get(run.id, first.taskKey)).toMatchObject({ state: 'queued', startedAt: null });
      expect(cancellationLinesOf(worker)).toEqual([]);
    } finally {
      heartbeats.restore();
      await held.release();
    }

    // The lock is free. The handler gives the error of Absurd back to Absurd. It made no round: the run has no task
    // of the plan and the coordinator took no epoch.
    await until(() => (textOf(worker).includes('"cause":"cancelled"') ? true : undefined), 5_000, 'the end of the handler of the cancelled task');
    expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 0, status: 'active', cursor: 0 });
    expect((await tasksOf(run.id)).map((task) => task.taskType)).toEqual([COORDINATOR_QUEUE]);
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'running', result: null });

    // The pass of the reconciler closes the record with the reason and puts the next task of the coordinator in the
    // queue. That task goes on with the run.
    expect(await worker.reconcile()).toMatchObject({ failed: 1, coordinators: 1, failedRuns: 0 });
    const second = (await store.tasks.get(run.id, coordinatorTaskKey(run.id, 2))) as StoredTask;
    expect(second).toMatchObject({ state: 'queued', attempt: 2 });
    expect(second.absurdTaskId).not.toBe(absurdTaskId);
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'failed', error: { code: 'cancelled', retryable: false } });

    const ended = await waitTerminal(run.id);

    expect(ended.status).toBe('partial');
    const coordinators = (await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE).sort((a, b) => a.attempt - b.attempt);
    expect(coordinators.map((task) => [task.taskKey, task.state, task.result ?? task.error])).toEqual([
      [coordinatorTaskKey(run.id, 1), 'failed', { code: 'cancelled', retryable: false }],
      [coordinatorTaskKey(run.id, 2), 'succeeded', { kind: 'finished' }],
    ]);
    const work = await queueWorkOf(run.id, COORDINATOR_QUEUE);
    expect(work.map((item) => [item.key, item.state]).sort()).toEqual([
      [coordinatorTaskKey(run.id, 1), 'cancelled'],
      [coordinatorTaskKey(run.id, 2), 'completed'],
    ]);
    // Each task of the jobs succeeded under the second coordinator.
    expect((await tasksOf(run.id)).filter((task) => task.state !== 'succeeded').map((task) => task.taskKey)).toEqual([coordinatorTaskKey(run.id, 1)]);
  }, SLOW);

  test('the cancellation of the task of a coordinator before the first heartbeat of its handler starts no record, and the reconciler closes the record and starts the next task of the coordinator', async () => {
    const run = await newRun();
    // The queue has the task of the coordinator before the lock: the reconciler closes the record under the lock.
    const absurdTaskId = await dispatchCoordinator(run);
    const held = await holdRunRow(run.id);
    // The gate is closed. The first heartbeat of the handler waits in it, and no heartbeat extends the claim while it
    // waits. So the claim of the worker below has a long lease.
    const gate = gateHeartbeatsOf(absurdTaskId);
    let worker: WorkerHandle;
    try {
      // The process serves each queue. Its reconciler runs when the test calls it.
      worker = await startInProcess({ workerName: 'late-heartbeat', settings: { reconcileIntervalMs: 3_600_000, claimTimeoutSeconds: 30 } });
      // Absurd gave the claim, and the handler started. Its first heartbeat is in the gate: it reached no database.
      await until(async () => ((gate.count > 0 && (await queueWorkOf(run.id, COORDINATOR_QUEUE))[0]?.run_state === 'running') ? true : undefined), 15_000, 'the handler that waits in its first heartbeat');
      // The test cancels the Absurd task of the coordinator, as an operator does. The cancel comes before the first
      // heartbeat of the handler runs.
      await worker.pools.cancel(COORDINATOR_QUEUE, absurdTaskId);
      await until(async () => ((await queueWorkOf(run.id, COORDINATOR_QUEUE))[0]?.state === 'cancelled' ? true : undefined), 5_000, 'the cancellation in Absurd');
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', startedAt: null });
      expect(cancellationLinesOf(worker)).toEqual([]);

      // The first heartbeat of the handler refuses. The handler gives the error of Absurd back to Absurd, and it ends
      // before the lock of the test is free. It started no record and it made no round: the coordinator took no epoch,
      // and the run has no other task. One line of the log names the cancellation and the task.
      gate.open();
      await until(() => (cancellationLinesOf(worker).length > 0 ? true : undefined), 5_000, 'the end of the handler of the cancelled task');
      expect(cancellationLinesOf(worker)).toEqual([expect.stringContaining(coordinatorTaskKey(run.id, 1))]);
      expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', startedAt: null });
      expect(await store.coordinator.get(run.id)).toMatchObject({ epoch: 0, status: 'active', cursor: 0 });
      expect((await tasksOf(run.id)).map((task) => task.taskType)).toEqual([COORDINATOR_QUEUE]);
    } finally {
      gate.open();
      gate.restore();
      await held.release();
    }

    // The lock is free. The record is still the record of a task that did not start.
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'queued', startedAt: null });

    // The pass of the reconciler closes the record with the reason and puts the next task of the coordinator in the
    // queue. That task goes on with the run.
    expect(await worker.reconcile()).toMatchObject({ failed: 1, coordinators: 1, failedRuns: 0 });
    const second = (await store.tasks.get(run.id, coordinatorTaskKey(run.id, 2))) as StoredTask;
    expect(second).toMatchObject({ state: 'queued', attempt: 2 });
    expect(second.absurdTaskId).not.toBe(absurdTaskId);
    expect(await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1))).toMatchObject({ state: 'failed', startedAt: null, error: { code: 'cancelled', retryable: false } });

    const ended = await waitTerminal(run.id);

    expect(ended.status).toBe('partial');
    const coordinators = (await tasksOf(run.id)).filter((task) => task.taskType === COORDINATOR_QUEUE).sort((a, b) => a.attempt - b.attempt);
    expect(coordinators.map((task) => [task.taskKey, task.state, task.result ?? task.error])).toEqual([
      [coordinatorTaskKey(run.id, 1), 'failed', { code: 'cancelled', retryable: false }],
      [coordinatorTaskKey(run.id, 2), 'succeeded', { kind: 'finished' }],
    ]);
    const work = await queueWorkOf(run.id, COORDINATOR_QUEUE);
    expect(work.map((item) => [item.key, item.state]).sort()).toEqual([
      [coordinatorTaskKey(run.id, 1), 'cancelled'],
      [coordinatorTaskKey(run.id, 2), 'completed'],
    ]);
    // Each task of the jobs succeeded under the second coordinator.
    expect((await tasksOf(run.id)).filter((task) => task.state !== 'succeeded').map((task) => task.taskKey)).toEqual([coordinatorTaskKey(run.id, 1)]);
  }, SLOW);

  test('a run that a client cancels stops its tasks in the records and in the queues, and its coordinator ends', async () => {
    await startInProcess({ queues: [COORDINATOR_QUEUE] });
    const run = await newRun();
    const planKey = jobTaskKey('research.plan', run.id, run.request.topic, 1);
    await until(async () => (await store.tasks.get(run.id, planKey))?.state, 15_000, 'the plan task of the run');
    await service.cancelRun(OWNER, run.id);

    // No queue serves the jobs, so the plan task waits in its queue. The reconciler cancels it in the record and in Absurd.
    await until(async () => ((await queueWorkOf(run.id, 'research.plan'))[0]?.state === 'cancelled' ? true : undefined), 5_000, 'the cancellation of the Absurd task');
    expect(await store.tasks.get(run.id, planKey)).toMatchObject({ state: 'cancelled', startedAt: null });
    // The coordinator sleeps in its wait for the plan. The reconciler does not wait for its next idle time: it closes
    // the record that a worker started with `run_terminal`, and it cancels the task in Absurd.
    const coordinator = await until(async () => {
      const record = await store.tasks.get(run.id, coordinatorTaskKey(run.id, 1));
      return record !== null && !['intended', 'queued', 'running'].includes(record.state) ? record : undefined;
    }, 10_000, 'the end of the coordinator');
    expect(coordinator).toMatchObject({ state: 'failed', error: { code: 'run_terminal' } });
    expect((await queueWorkOf(run.id, COORDINATOR_QUEUE)).map((item) => item.run_state)).toEqual(['cancelled']);
    expect((await eventsOf(run.id)).filter((event) => event.type === 'run.terminal')).toHaveLength(1);
    expect((await runOf(run.id)).status).toBe('cancelled');
    expect((await eventsOf(run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'cancelled' });
  }, SLOW);
});

test('the branch job sends a deep gap and hedges only with two adapters', async () => {
  const startsAt = Date.UTC(2024, 0, 1);
  let nowMs = startsAt;
  const now = () => nowMs;
  const base = makeProviders({ mode: 'fixture', environment: 'test', ledger: new InMemoryProviderAttemptLedger(), now });
  for (const [withExa, gap] of [[true, 'Which fare applies on Sunday?'], [false, 'Which fare applies on a holiday?'], [false, undefined]] as const) {
    const created = await createResearchService({ store, configuration: DEPLOYMENT, identity: identityOf(now) }).createRun(OWNER, {
      topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: `hedge-test-${++keys}`,
    });
    const run = await runOf(created.id);
    await service.advanceRun(run.id, { to: 'researching' });
    const recorded: { provider: string; at: number; request: SearchRequest }[] = [];
    let releaseFirst!: () => void;
    let releaseHedge!: () => void;
    const firstStarted = Promise.withResolvers<void>();
    const timerStarted = Promise.withResolvers<void>();
    const waits: number[] = [];
    const primary = {
      name: 'parallel' as const,
      search: { search: (request: SearchRequest, { signal }: CallContext) => {
        recorded.push({ provider: 'parallel', at: now(), request });
        return new Promise<SearchResult[]>((resolve, reject) => {
          releaseFirst = () => resolve([]);
          signal.addEventListener('abort', () => reject(new ProviderError('cancelled', {
            provider: 'parallel', operation: 'search', message: 'The other search answered first.',
          })), { once: true });
          firstStarted.resolve();
        });
      } },
    };
    const complement = {
      name: 'exa' as const,
      search: { search: async (request: SearchRequest) => {
        recorded.push({ provider: 'exa', at: now(), request });
        return [];
      } },
    };
    const retrieval = createRetrievalPolicy({
      default: primary,
      ...(withExa ? { complementary: complement } : {}),
      configuration: withExa ? DOCUMENTED_RETRIEVAL_CONFIGURATION : ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
      reserve: () => randomUUID(), now,
      sleep: (ms) => new Promise<void>((resolve) => {
        waits.push(ms);
        releaseHedge = resolve;
        timerStarted.resolve();
      }),
    });
    const requests: RetrievalRequest[] = [];
    const providers = { ...base, retrieval: { ...retrieval, retrieve: (request: RetrievalRequest, context: CallContext) => {
      requests.push(request);
      return retrieval.retrieve(request, context);
    } } };
    const gapInput = gap === undefined ? {} : { gap, critical: true };
    const mode = gap === undefined ? 'fast' : 'deep';
    const input = { branchId: 'b-fare', objective: 'Find the fare', queries: ['train fare'], requiredQuestionIds: ['rq-fare'], ...gapInput, round: 2 };
    const task = await admitJob(run, 'research.branch', input, input);
    const { handler } = jobHandler('research.branch', providers, { now });
    const began = now();
    const outcome = handler(task, fakeContext().ctx);
    await firstStarted.promise;
    expect(requests).toEqual([{ query: 'train fare', purpose: 'broad', ...(gap === undefined ? {} : { ...gapInput, mode }) }]);
    if (withExa) await timerStarted.promise;
    expect(waits).toEqual(withExa ? [2_000] : []);
    nowMs += 1_999;
    expect(recorded).toEqual([{ provider: 'parallel', at: began, request: { query: 'train fare', mode } }]);
    nowMs += 1;
    if (withExa) releaseHedge();
    else releaseFirst();
    expect(await outcome).toMatchObject({
      ok: true, result: { retrieval: withExa
        ? [{ provider: 'exa', kind: 'hedge', outcome: 'succeeded' }, { provider: 'parallel', kind: 'first', outcome: 'cancelled' }]
        : [{ provider: 'parallel', kind: 'first', outcome: 'succeeded' }] },
    });
    if (withExa) expect(recorded[1]).toEqual({ provider: 'exa', at: began + 2_000, request: { query: 'train fare', mode } });
    else expect(recorded).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }
}, DATABASE);
