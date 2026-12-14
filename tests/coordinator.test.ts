import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FailedTask, type TaskContext } from 'absurd-sdk';
import pg from 'pg';
import { createApiHandler } from '../src/api/index';
import { publicRun } from '../src/api/responses';
import {
  hasMeaningfulEvidence,
  hasUnstorableText,
  isAssumptionCard,
  normalizeClaimText,
  storableText,
  unstorableTextPath,
  type EvidenceLedger,
  type FindingCard,
  type ResearchClaim,
  type ResearchDossier,
} from '../src/research/evidence/index';
import { reassembleDraft } from '../src/research/reports/index';
import { isTerminalStatus, RESEARCH_MODE_PRESETS, type DossierStopReason, type OptimizeFor, type ResearchPlan, type ResearchRun, type RunPolicy, type RunStopReason } from '../src/research/runs/index';
import { migrate, PostgresRunStore, PostgresStore, wakeEventName } from '../src/persistence/index';
import {
  DEFAULT_FIXTURE_SET,
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  MEASURED_CEREBRAS_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  ProviderError,
  createProviderCaller,
  createRetrievalPolicy,
  contentHashOf,
  choiceByFilter,
  GAP_IMPORTANCE_LEVELS,
  GAP_NOVELTY_LEVELS,
  ratingOf,
  normalizeQuery,
  reportWritersOf,
  writerContextOf,
  writerMessages,
  toProviderError,
  type CallContext,
  type Complexity,
  type Intent,
  type RetrievalRoute,
  type FixtureCaseInput,
  type FixtureCaseKind,
  type FixtureSetInput,
  type GapScore,
  type PolicyProvider,
  type ProviderAttemptLedger,
  type RetrievedResult,
  type RetrievalOutcome,
  type RetrievalPolicy,
  type RetrievalPurpose,
  type RetrievalRequest,
  type SearchProvider,
  type SearchRequest,
  type TextModel,
  type TextRequest,
} from '../src/providers/index';
import {
  ServiceError,
  createResearchService,
  identityOf,
  type ConsolidationResult,
  type CreateRunInput,
  type DeploymentConfiguration,
  type ResearchOperations,
  type RecordEvidenceInput,
  type ResearchService,
  type RoundDecision,
  type RunCursor,
  type RunEvent,
  type RunEventPayload,
  type RunLoop,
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
  createCoordinatorHandler,
  createJobHandler,
  jobTaskKey,
  makeProviders,
  startWorker,
  type CoordinatorDependencies,
  type WorkerHandle,
  type WorkerLog,
  type WorkerOptions,
  type WorkerProviders,
  type WorkerSettings,
  type WorkerTaskType,
} from '../src/worker/index';
import { TERMINAL_REASONS, createResearchLoop, hasMaterialGap, noEvidenceReasonOf, terminalOf, wallClockEndOf } from '../src/worker/research-loop';
import { EVENT_WAIT_MIN_MS } from '../src/worker/coordinator';
import { finalizationDeadlineOf, synthesisDeadlineOf } from '../src/research/runs/presets';
import { SPECULATIVE_BRANCH_ID, type BranchInput, type JobHandlerDependencies } from '../src/worker/jobs';
import type { TaskParameters } from '../src/worker/pools';
import { createPrivateDatabase, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { registerProcessCleanup, resourcePrefix } from '../spikes/absurd-coordinator/testing/resources';

// Each test of this file runs on a private PostgreSQL database. The name of the database starts with the resource
// prefix of the operation, and the file drops the database at the end.
//
// The tests of the rounds call the research loop in one transaction, as the kernel of the coordinator does. The tests
// of a job call the handler of the job without a queue. The tests of the entry start the worker in the process of the
// test, or the main entry in a process of its own.

const ROOT = resolve(import.meta.dir, '..');
const ENTRY = join(ROOT, 'src', 'worker', 'index.ts');
const SETUP = 180_000;
/** A test that waits for leases, polls and timers of Absurd. */
const SLOW = 90_000;
/** A test that reads and writes the database with no wait for a timer. */
const DATABASE = 30_000;
const OWNER = 'owner_coordinator';
/** The settings that a child of a test never gets from the environment of the test. */
const PRIVATE_VARIABLES = ['DATABASE_URL', 'TEST_DATABASE_URL', 'NODE_ENV', 'CEREBRAS_API_KEY', 'PARALLEL_API_KEY', 'EXA_API_KEY', 'PROVIDER_MODE', 'RESEARCH_MODEL', 'RESEARCH_PROVIDER', 'WORKER_QUEUES', 'WORKER_BRANCH_CONCURRENCY'];
const PREFIX = resourcePrefix();
/** A key of a test. It is not the key of a provider. */
const TEST_KEY = 'test-key-of-the-coordinator-test-0000';
/** The character that no store of JSON keeps. The tools of this file cannot hold it in a text. */
const NUL = String.fromCharCode(0);
/** The first of the two code units of a character outside the Basic Multilingual Plane, without the second one. */
const LONE_SURROGATE = String.fromCharCode(0xd83d);
/** The provider and the model that the configuration of the worker names (`OPERATIONS_CONFIGURATION`). */
const WRITER = Object.freeze({ provider: 'worker', model: 'operations' });
const WRITER_SITE = { provider: WRITER.provider, operation: 'synthesize' } as const;
/** The largest number of code points of a query that the coordinator dispatches. */
const QUERY_CHARS = 200;

const questionOf = (kind: FixtureCaseKind): string => {
  const found = DEFAULT_FIXTURE_SET.cases.find((item) => item.kind === kind);
  if (found === undefined) throw new Error(`The default fixture set has no case of the kind "${kind}".`);
  return found.question;
};

const TOPIC = questionOf('answerable');
const AMBIGUOUS_QUESTION = questionOf('ambiguous');
const INSUFFICIENT_QUESTION = questionOf('insufficient_evidence');
/** A question whose plan gives no answer until the time limit of the call ends. Its speculative search finds the documents of `TOPIC`. */
const STALL_QUESTION = 'How do fast inference providers change the economics of deep research while a plan gives no answer?';
/** A question with more code points than a search request admits. */
const LONG_QUESTION = Array.from({ length: 6 }, () => TOPIC).join(' ');
/** A query with more code points than a search request admits. */
const LONG_QUERY = `${'deep research cost model economics retrieval budget '.repeat(6)}end`;

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index);

const caseOf = (kind: FixtureCaseKind): FixtureCaseInput => {
  const found = DEFAULT_FIXTURE_SET.cases.find((item) => item.kind === kind);
  if (found === undefined) throw new Error(`The default fixture set has no case of the kind "${kind}".`);
  return found;
};

const EMPTY: Pick<FixtureCaseInput, 'classifications' | 'judgments' | 'scores'> = { classifications: [], judgments: [], scores: [] };

/** A plan that gives no answer until its signal fires. The claims are those of the answerable question, so the branches of the run find evidence. */
const STALLED_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-a-stalled-plan',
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
        branches: [{ id: 'b-stall', objective: 'Find how long a plan gives no answer.', requiredQuestionIds: ['rq-stall'], queries: ['stalled plan research loop'] }],
      },
      analyses: [],
      claims: caseOf('answerable').claims,
      ...EMPTY,
    },
  ],
};

/** A question whose first round of search leaves its required question without a claim, and whose analysis states a follow-up query that finds the evidence. */
const GAP_QUESTION = 'Where does the time of a report go?';
const GAP_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-a-gap-that-a-follow-up-closes',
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
      ...EMPTY,
    },
  ],
};

/**
 * A question whose speculative search finds no document. Its plan has two branches: the first finds the claims that
 * are cards before the freeze, and the second finds one document that no other query of the run finds.
 */
const LATE_QUESTION = 'How does a team close its iteration?';
const REVIEW_CLAIM = { text: 'The sprint review of a team takes 30 minutes.', quote: 'The sprint review of a team takes 30 minutes', document: 'sprint-review' };
const LATE_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-a-branch-that-ends-late',
  documents: [
    ...DEFAULT_FIXTURE_SET.documents,
    {
      id: 'sprint-review',
      url: 'https://fixture.example.org/sprint-review',
      title: 'The sprint review of a team',
      keywords: ['sprintreviewtoken', 'minutes'],
      snippet: 'The sprint review of a team takes 30 minutes.',
      content: 'The sprint review of a team takes 30 minutes. The team shows the result of its iteration and agrees on the next one.',
    },
  ],
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    {
      id: 'late-branch',
      kind: 'answerable',
      question: LATE_QUESTION,
      plan: {
        question: LATE_QUESTION,
        requiredQuestions: [
          { id: 'rq-cost', text: 'Which cost does research have?', importance: 1 },
          { id: 'rq-review', text: 'How long does the review of a team take?', importance: 1 },
        ],
        branches: [
          { id: 'b-early', objective: 'Find the cost of research.', requiredQuestionIds: ['rq-cost'], queries: ['deep research cost model'] },
          { id: 'b-late', objective: 'Find the time of the review of a team.', requiredQuestionIds: ['rq-review'], queries: ['sprintreviewtoken minutes'] },
        ],
      },
      analyses: [],
      // A branch records the excerpt of each result, so each quote occurs in an excerpt.
      claims: [caseOf('answerable').claims[3] as FixtureCaseInput['claims'][number], caseOf('answerable').claims[4] as FixtureCaseInput['claims'][number], REVIEW_CLAIM],
      ...EMPTY,
    },
  ],
};

/**
 * The set of the late branch with a document that the speculative search of the question finds. The claim of that
 * document is a card before the branches of the plan state their claims.
 */
const CLOSE_CLAIM = { text: 'A team closes its iteration with a review.', quote: 'A team closes its iteration with a review', document: 'iteration-close' };
const LATE_ENTRY_FIXTURES: FixtureSetInput = {
  ...LATE_FIXTURES,
  name: 'coordinator-test-with-a-late-branch-after-a-speculative-search',
  documents: [
    ...LATE_FIXTURES.documents,
    {
      id: 'iteration-close',
      url: 'https://fixture.example.org/iteration-close',
      title: 'How a team closes its iteration',
      keywords: ['team', 'close', 'iteration'],
      snippet: `${CLOSE_CLAIM.quote}.`,
      content: `${CLOSE_CLAIM.quote}. The review of the sprint comes first.`,
    },
  ],
  cases: LATE_FIXTURES.cases.map((item) => (item.id === 'late-branch' ? { ...item, claims: [...(item.claims ?? []), CLOSE_CLAIM] } : item)),
};

/** A plan with more questions, branches, queries and follow-up queries than the prompt of the plan asks for. No source states a claim: the extraction of each branch finds none. */
const WIDE_QUESTION = 'How many branches and queries can one plan of the research state?';
const WIDE_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-a-wide-plan',
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    {
      id: 'wide-plan',
      kind: 'answerable',
      question: WIDE_QUESTION,
      plan: {
        question: WIDE_QUESTION,
        requiredQuestions: range(1, 7).map((number) => ({ id: `rq-wide-${number}`, text: `Which share number ${number} does a deep research run have?`, importance: number <= 2 ? 1 : 0.5 })),
        branches: range(1, 6).map((number) => ({
          id: `b-wide-${number}`,
          objective: `Find share number ${number} of the cost of a deep research run.`,
          requiredQuestionIds: [`rq-wide-${number}`],
          queries: range(1, 6).map((other) => `deep research cost share ${number} query ${other}`),
        })),
      },
      analyses: range(1, 6).map((number) => ({ branchId: `b-wide-${number}`, followUpQueries: range(1, 8).map((other) => `follow up ${number} number ${other} research cost`), notes: 'The first round found no share.' })),
      claims: [],
      ...EMPTY,
    },
  ],
};

/** A plan whose queries have the four purposes. One branch states its purposes, and the other lets the rule set them. Two branches state one query twice. */
const PURPOSE_QUESTION = 'Which purposes can a query of a research plan have?';
const PURPOSE_PLAN = {
  question: PURPOSE_QUESTION,
  requiredQuestions: [{ id: 'rq-purpose', text: 'Which purposes can a query have?', importance: 1 }],
  branches: [
    {
      id: 'b-stated',
      objective: 'Find the cost of a research run with queries of four purposes.',
      requiredQuestionIds: ['rq-purpose'],
      queries: ['deep research cost model', 'how does a search request spend money', 'research cost model 2026', 'synthesis cost'],
      queryPurposes: ['broad', 'semantic', 'niche', 'independent'],
    },
    {
      id: 'b-rule',
      objective: 'Find the cost of a research run with queries whose purpose a rule sets.',
      requiredQuestionIds: ['rq-purpose'],
      // The first query is the first query of the other branch, with other spaces. The second states a year.
      queries: ['deep  research cost model', 'search pricing per request 2026'],
    },
  ],
};
const PURPOSE_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-queries-of-four-purposes',
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    { id: 'four-purposes', kind: 'answerable', question: PURPOSE_QUESTION, plan: PURPOSE_PLAN, analyses: [], claims: [], ...EMPTY },
  ],
};

/** A plan and an analysis with queries above the limit of a search request. */
const LONG_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-long-queries',
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    {
      id: 'long-queries',
      kind: 'answerable',
      question: LONG_QUESTION,
      plan: {
        question: LONG_QUESTION,
        requiredQuestions: [{ id: 'rq-long', text: 'Which cost does a deep research run have?', importance: 1 }],
        branches: [{ id: 'b-long', objective: 'Find the cost of a deep research run.', requiredQuestionIds: ['rq-long'], queries: [LONG_QUERY, 'search pricing per request'] }],
      },
      analyses: [{ branchId: 'b-long', followUpQueries: [`${LONG_QUERY} follow up`, 'latency targets fast deep research'], notes: 'The first round found no cost.' }],
      // No claim answers the question, so the branch gets a round of follow-up.
      claims: [],
      ...EMPTY,
    },
  ],
};

/**
 * A question whose words equal no keyword of a document: each search of the run finds no source. Its plan states more
 * searches than the least budget of a quick run pays, so the spend limit stops the research before it has evidence.
 */
const NOTHING_QUESTION = 'Which zephyr keeps the quorum of a fjord?';
const NOTHING_PLAN_BRANCHES = range(1, 5).map((number) => ({
  id: `b-zephyr-${number}`,
  objective: `Find the zephyr number ${number} that keeps a quorum.`,
  requiredQuestionIds: ['rq-zephyr'],
  queries: range(1, 4).map((other) => `zephyr quorum fjord ${number} ${other}`),
}));
const NOTHING_FIXTURES: FixtureSetInput = {
  ...DEFAULT_FIXTURE_SET,
  name: 'coordinator-test-with-a-question-that-finds-no-source',
  cases: [
    ...DEFAULT_FIXTURE_SET.cases,
    {
      id: 'finds-no-source',
      kind: 'insufficient_evidence',
      question: NOTHING_QUESTION,
      plan: { question: NOTHING_QUESTION, requiredQuestions: [{ id: 'rq-zephyr', text: 'Which zephyr keeps the quorum?', importance: 1 }], branches: NOTHING_PLAN_BRANCHES },
      analyses: [],
      claims: [],
      ...EMPTY,
    },
  ],
};

const DEPLOYMENT: DeploymentConfiguration = {
  writerModes: ['default'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: null,
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: {} },
};

let database: PrivateDatabase;
let admin: pg.Pool;
let store: PostgresRunStore;
/** The store with the signal of the coordinator. The tests of the rounds and the kernel run on it. */
let signalStore: PostgresRunStore;
/** The service without scheduling: its runs get their coordinator from the reconciler of a worker. */
let service: ResearchService & ResearchOperations;
const workers: WorkerHandle[] = [];
const children: Child[] = [];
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

beforeAll(async () => {
  registerProcessCleanup(PREFIX);
  database = await createPrivateDatabase({ suffix: 'coordinator' });
  admin = new pg.Pool({ connectionString: database.url, max: 12 });
  await migrate(admin);
  // The tests of the kernel call Absurd with no worker: the queue of the coordinator must exist.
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
  // A handler that runs ends before the pools of its process stop. A run that a test left active would get a
  // coordinator from the reconciler of the next worker, so each run that did not end is cancelled here.
  const stopped = await Promise.race([Promise.allSettled(workers.splice(0).map((worker) => worker.close())), sleep(20_000).then(() => 'timeout' as const)]);
  if (stopped === 'timeout') throw new Error('A worker process of the test did not stop in 20 seconds. A handler is still in flight.');
  let before: RunCursor | undefined;
  for (;;) {
    const page = await store.runs.list({ limit: 100, ...(before === undefined ? {} : { before }) });
    for (const { run } of page.runs) {
      if (!isTerminalStatus(run.status)) await service.cancelRun(OWNER, run.id).catch(() => undefined);
    }
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
}, SETUP);

afterAll(async () => {
  for (const child of children.splice(0)) if (child.proc.exitCode === null) child.proc.kill(9);
  await Promise.allSettled(workers.splice(0).map((worker) => worker.close()));
  // A connection that a failed test kept ends with its server: the next line stops the server.
  await Promise.race([admin?.end(), sleep(20_000)]);
  await database?.close();
}, SETUP);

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

/** Starts one worker process in the process of the test. It serves the fixture providers without a text model. */
async function startInProcess(options: Omit<WorkerOptions, 'databaseUrl'> & { applicationName?: string } = {}): Promise<WorkerHandle> {
  const captured = captureLog();
  const worker = await startWorker({
    mode: 'fixture',
    environment: 'test',
    settings: { reconcileIntervalMs: 250, poolSize: 10 },
    workerName: `test-${++count}`,
    ...options,
    // A name in the database tells the connections of this worker from those of the test.
    databaseUrl: options.applicationName === undefined ? database.url : `${database.url}${database.url.includes('?') ? '&' : '?'}application_name=${options.applicationName}`,
    log: options.log ?? captured.log,
  });
  workers.push(worker);
  logs.set(worker, captured);
  return worker;
}

const textOf = (worker: WorkerHandle): string => logs.get(worker)?.text() ?? '';

/**
 * The environment of a process of a test: the environment of the test without the settings of a deployment. Bun
 * loads the `.env` of the working directory by default, so each child process starts with `--no-env-file`.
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

/**
 * The value of the promise, or an error after `timeoutMs`. A wait of a test that has no end stops at the time limit
 * of the test, and Bun then ends the processes of the test, with the database of the file.
 */
function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms: ${label}`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The connections of a worker of the test that have a transaction open or that wait for a lock: what each does, and
 * the connections that stop it. A connection of a test can read this while a round of the coordinator is open.
 */
interface OpenWork {
  readonly pid: number;
  readonly state: string;
  /** `Lock` when the connection waits for a lock, or an empty text. */
  readonly waits: string;
  readonly blockedBy: readonly number[];
}

async function openWorkOf(applicationName: string): Promise<OpenWork[]> {
  const result = await admin.query<{ pid: number; state: string; waits: string; blocked_by: number[] }>(
    `select pid, state, case when wait_event_type = 'Lock' then 'Lock' else '' end as waits, pg_blocking_pids(pid) as blocked_by
       from pg_stat_activity
      where datname = current_database() and application_name = $1 and (state like 'idle in transaction%' or wait_event_type = 'Lock')
      order by pid`,
    [applicationName],
  );
  return result.rows.map((row) => ({ pid: row.pid, state: row.state, waits: row.waits, blockedBy: row.blocked_by }));
}

/** The round of the coordinator that a test holds open. It is the one connection of the worker that is idle in a transaction. */
async function heldRound(applicationName: string): Promise<{ pid: number; open: OpenWork[] }> {
  const open = await openWorkOf(applicationName);
  const idle = open.filter((row) => row.state === 'idle in transaction');
  if (idle.length !== 1) throw new Error(`The worker has ${idle.length} connections that are idle in a transaction, not one:\n${JSON.stringify(open, null, 2)}`);
  return { pid: idle[0]?.pid ?? 0, open };
}

/**
 * The connections of `open` that wait for a lock. Each waits for `round`: directly, or behind a connection that
 * waits for `round` (the database names only the connection that stops a connection at once).
 */
function waitingFor(open: readonly OpenWork[], round: number): OpenWork[] {
  const waiting = open.filter((row) => row.waits === 'Lock');
  return waiting.filter((row) => row.blockedBy.some((pid) => pid === round || waiting.some((other) => other.pid === pid)));
}

/** `true` when the connection `pid` waits for a lock, for example the connection of a gate of a test. */
async function waitsForLock(pid: number): Promise<boolean> {
  const result = await admin.query<{ waits: string }>(
    `select case when wait_event_type = 'Lock' then 'Lock' else '' end as waits from pg_stat_activity where pid = $1`,
    [pid],
  );
  return result.rows[0]?.waits === 'Lock';
}

/**
 * Asks for a lock of the table of the runs, in a transaction of the test. A statement that needs a lock of a row of a
 * run, or that writes a run, comes behind that request, also when the row is free: the database serves the requests
 * for a table in the order in which they came. The request waits for each transaction that holds a lock of the table
 * when it comes, so call it while the transactions that must go first hold theirs. `end` releases the lock.
 */
async function holdTableOfRuns(): Promise<{ pid: number; end: () => Promise<void> }> {
  const table = await admin.connect();
  const pid = (await table.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid ?? 0;
  // The lock comes after the `begin` of the connection. An error of the lock ends the transaction at `end`.
  const lock = table.query('begin').then(() => table.query('lock table research_runs in exclusive mode'));
  void lock.catch(() => undefined);
  return {
    pid,
    end: async () => {
      await lock.catch(() => undefined);
      await table.query('rollback').finally(() => table.release());
    },
  };
}

/** What the run and its tasks are when a test times out. A failed test shows it in its message. */
async function stateOf(runId: string): Promise<string> {
  const run = await runOf(runId);
  const tasks = await tasksOf(runId);
  return [`run ${run.status} ${run.stopReason ?? ''}`, ...tasks.map((task) => `  ${task.taskType} ${task.taskKey} ${task.state} ${JSON.stringify(task.error ?? task.result ?? '')}`)].join('\n');
}

/**
 * Waits until the run ended, no record of its coordinator is open, and Absurd ended each task of the run. The
 * coordinator ends the run in one round and writes the outcome of its record after that round, so a run can be
 * terminal while its coordinator record is open.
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

/** The request of a run of `OWNER`, with the values of `patch` in the place of the defaults. */
const requestOf = (patch: Record<string, unknown> = {}): CreateRunInput =>
  ({
    topic: TOPIC,
    depth: 'quick',
    harness: { type: 'massively_parallel', researchDeadlineMs: 30_000 },
    idempotencyKey: `coordinator-test-key-${++keys}`,
    ...patch,
  }) as CreateRunInput;

/** Makes a run with the service without scheduling, and gives it as the store has it. */
async function newRun(patch: Record<string, unknown> = {}): Promise<ResearchRun> {
  const snapshot = await service.createRun(OWNER, requestOf(patch));
  return runOf(snapshot.id);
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

/** The work of Absurd for the tasks of one run in one queue: the task, its state and the worker that has the claim of each run. */
async function queueWorkOf(runId: string, queue: string): Promise<{ key: string; state: string; claimed_by: string | null }[]> {
  const result = await admin.query<{ key: string; state: string; claimed_by: string | null }>(
    `select t.idempotency_key as key, t.state, r.claimed_by
       from absurd."t_${queue}" t left join absurd."r_${queue}" r on r.task_id = t.task_id
      where position($1 in t.idempotency_key) > 0
      order by t.idempotency_key, r.attempt`,
    [runId],
  );
  return result.rows;
}

/** The events that a completion or a request of a client emitted for one run, in the order of the wake generation. */
async function wakeEventsOf(runId: string): Promise<{ generation: number }[]> {
  const result = await admin.query<{ event_name: string }>(`select event_name from absurd."e_${COORDINATOR_QUEUE}" where event_name like $1`, [`wake:${runId}:%`]);
  return result.rows.map((row) => ({ generation: Number(row.event_name.slice(`wake:${runId}:`.length)) })).sort((first, second) => first.generation - second.generation);
}

/** The attempts of the providers of one run, in the order in which they started. */
async function attemptsOf(runId: string): Promise<{ provider: string; operation: string; status: string }[]> {
  const result = await admin.query<{ provider: string; operation: string; status: string }>('select provider, operation, status from provider_attempts where run_id = $1 order by start_seq', [runId]);
  return result.rows;
}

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
  return { runId, taskId: 'call-of-the-coordinator-test', traceId: randomUUID(), deadlineMs: now() + 5_000, reservationId: randomUUID(), signal: new AbortController().signal };
}

/** The ledger of attempts of the database, as one worker process gets it. */
const ledgerOf = (): ProviderAttemptLedger => PostgresStore.open(admin).providerAttempts;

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

/**
 * How a promise ended: its value, or its error. The call attaches its handlers at once, so a test can read two
 * handlers that run at the same time in the order that it wants, with no rejection that nobody handles.
 */
async function settled<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

/** The versions of the draft and of the report that a run stored, the report before the draft. */
async function storedVersionsOf(runId: string): Promise<{ kind: string; version: number }[]> {
  const result = await admin.query<{ kind: string; version: number }>(
    `select kind, version from research_artifacts where run_id = $1 and kind in ('report', 'report_draft') order by kind, version`,
    [runId],
  );
  return result.rows;
}

/**
 * A context of Absurd for a handler that a test calls without a queue. The test scripts the heartbeat, the wait for
 * an event and the timer.
 */
function fakeContext(script: { awaitEvent?: (name: string, options: { timeout: number }) => Promise<unknown>; sleepUntil?: (step: string, date: Date) => Promise<unknown> } = {}): TaskContext {
  return {
    taskID: randomUUID(),
    heartbeat: async (): Promise<void> => undefined,
    awaitEvent: async (name: string, options: { timeout: number }) => {
      await script.awaitEvent?.(name, options);
      return undefined;
    },
    sleepUntil: async (step: string, date: Date) => {
      await script.sleepUntil?.(step, date);
      return undefined;
    },
  } as unknown as TaskContext;
}

/** The fixture providers of a process: the default set, or `fixtures`. */
const providersOf = (fixtures?: unknown): WorkerProviders => makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, ...(fixtures === undefined ? {} : { fixtures }) });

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

type JobType = Exclude<WorkerTaskType, 'research.run'>;

/** The handler of one kind of job on the operations of the test. */
function jobHandler(taskType: JobType, providers: WorkerProviders, patch: Partial<JobHandlerDependencies> = {}): { handler: (params: TaskParameters, ctx: TaskContext) => Promise<TaskOutcome>; log: Log } {
  const log = captureLog();
  const handler = createJobHandler(taskType, { operations: service, providers, settings: WORKER_SETTINGS, log: log.log, now: Date.now, ...patch });
  return { handler, log };
}

/** Runs one admitted task through the handler of its job, as a worker does, and gives the outcome. */
function perform(run: ResearchRun, task: StoredTask, providers: WorkerProviders, patch: Partial<JobHandlerDependencies> = {}): Promise<TaskOutcome> {
  return jobHandler(task.taskType as JobType, providers, patch).handler({ runId: run.id, taskKey: task.taskKey, attempt: task.attempt }, fakeContext());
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

const jobs = (tasks: readonly StoredTask[], taskType: string): StoredTask[] => tasks.filter((task) => task.taskType === taskType);
const planBranches = (tasks: readonly StoredTask[]): StoredTask[] => tasks.filter((task) => task.taskType === 'research.branch' && task.input?.speculative !== true);
const cardsOf = (events: readonly RunEvent[]) => events.filter((event) => event.type === 'finding.upserted').map((event) => event.finding);
const claimCardsOf = (events: readonly RunEvent[]) => cardsOf(events).filter((card) => !isAssumptionCard(card));
const claimCardsIn = (ledger: EvidenceLedger) => ledger.cards.filter((card) => !isAssumptionCard(card));
const planKeyOf = (run: ResearchRun, attempt: number): string => jobTaskKey('research.plan', run.id, run.request.topic, attempt);
const codePoints = (text: string): number => [...text].length;

/** `true` when a query can go to a search request: it is not blank, it is well formed, and it has at most 200 code points. */
function isSearchRequest(query: unknown): boolean {
  return typeof query === 'string' && query.trim() !== '' && query.isWellFormed() && !query.includes(NUL) && codePoints(query) <= QUERY_CHARS;
}

/** The error of a call that ended at its deadline before the provider answered. A new attempt can succeed. */
const TIMED_OUT = (operation: string): TaskOutcome => ({ ok: false, error: { code: 'timeout', provider: 'fixture', operation, sent: true, retryable: true } });
/** The outcome of a task whose provider refused its call with `rate_limited`. A new attempt can succeed, after the delay that the provider stated. */
const RATE_LIMITED = (operation: string, retryAfterMs?: number): TaskOutcome => ({
  ok: false,
  error: { code: 'rate_limited', provider: 'fixture', operation, sent: true, retryable: true, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
});

/** The outcome of a task whose provider call the budget of the run refused. The job adapter asks for no new attempt. */
const REFUSED_BY_BUDGET: TaskOutcome = { ok: false, error: { code: 'budget', retryable: false } };
/** The outcome of a task whose provider failed for a cause other than the budget, with no new attempt. */
const UNRETRYABLE_FAILURE: TaskOutcome = { ok: false, error: { code: 'provider_unavailable', provider: 'fixture', operation: 'analyze', sent: true, retryable: false } };
/** The outcome of a task whose provider refused its call with a 4xx status, for example 402 for a lack of payment. No new attempt can succeed. */
const REJECTED: TaskOutcome = { ok: false, error: { code: 'provider_rejected', provider: 'fixture', operation: 'extract_claims', path: 'response.status', sent: true, retryable: false } };
/** The outcome of a task that failed in the service itself. Its call reached no provider. */
const SERVICE_FAILURE: TaskOutcome = { ok: false, error: { code: 'invalid_state', path: 'ledger', retryable: false } };
/** The outcome of a branch task that ended and that states no follow-up query. */
const APPLIED: TaskOutcome = { ok: true, result: { outcome: 'applied', followUpQueries: [], notes: '' } };

/** The operations of the service that write. A round that calls none of them writes nothing. */
const WRITERS = new Set(['publishEvents', 'consolidateEvidence', 'setPlan', 'stopResearch', 'advanceRun', 'freezeDossier', 'recordEvidence', 'startReportDraft', 'writeFallbackReport', 'storeWriterReport', 'verifyReport', 'endTask', 'startTask']);

interface RoundOptions {
  now?: number;
  loop?: RunLoop;
  /** The outcomes of tasks that succeeded above the cursor of the coordinator. */
  outcomes?: readonly StoredTask[];
}

/**
 * The operations of one round, with a hook on each method: it gets the name of the method and its arguments, before
 * the method runs.
 */
const operationNames = (): string[] => Object.getOwnPropertyNames(Object.getPrototypeOf(service) as object).filter((name) => name !== 'constructor');

function tracedOperations(operations: ResearchOperations, before: (name: string, args: readonly unknown[]) => Promise<void>): ResearchOperations {
  const target = operations as unknown as Record<string, (...args: unknown[]) => unknown>;
  return Object.fromEntries(
    operationNames()
      .map((name) => [
        name,
        async (...args: unknown[]) => {
          await before(name, args);
          return target[name](...args);
        },
      ]),
  ) as unknown as ResearchOperations;
}

/**
 * One round of a loop on the committed state of the run, in one transaction, as the kernel runs it. The round stores
 * what the kernel stores after the decision: the next wake generation, the deadline, and the failure of the run.
 * The result names each operation that writes, each admission and each cancellation of the round.
 */
async function roundOf(run: ResearchRun, options: RoundOptions = {}): Promise<{ decision: RoundDecision; run: ResearchRun; tasks: StoredTask[]; writes: string[]; cancelled: string[] }> {
  const writes: string[] = [];
  const cancelled: string[] = [];
  return signalStore.transaction(async (tx) => {
    const view = await tx.runs.lock(run.id);
    const position = await tx.coordinator.get(run.id);
    const now = options.now ?? Date.now();
    const operations = tracedOperations(createResearchService({ store: tx, configuration: OPERATIONS_CONFIGURATION, identity: identityOf(() => now) }), async (name) => {
      if (WRITERS.has(name)) writes.push(name);
    });
    const decision = await (options.loop ?? research).round({
      run: view.run,
      coordinator: { cursor: position?.cursor ?? 0, wakeGeneration: position?.wakeGeneration ?? 0, deadlineAt: position?.deadlineAt ?? null },
      outcomes: [...(options.outcomes ?? [])],
      tasks: await tx.tasks.list(run.id, { limit: 1_000 }),
      operations,
      now,
      researchAttempts: () => tx.listProviderAttempts(run.id),
      admit: async (intent: TaskIntent) => {
        writes.push(`admit:${intent.taskType}`);
        return (await tx.tasks.admit(intent)).task;
      },
      cancel: async (taskKey: string) => {
        writes.push(`cancel:${taskKey}`);
        try {
          await tx.tasks.cancel(run.id, taskKey);
        } catch (error) {
          // A worker started the task: the kernel cancels its task in the queue after the commit.
          if ((error as { code?: unknown } | null)?.code !== 'conflict') throw error;
          cancelled.push(taskKey);
        }
      },
    });
    if (decision.action === 'wait' || decision.action === 'again') {
      const deadlineAt = decision.action === 'wait' && decision.deadlineAt !== undefined ? decision.deadlineAt : position?.deadlineAt ?? null;
      await tx.coordinator.set(run.id, { wakeGeneration: (position?.wakeGeneration ?? 0) + 1, deadlineAt });
    } else {
      // The failure of the run goes as the kernel sends it: the limit that stopped the report is the stop reason of the run.
      if (decision.action === 'fail') await operations.advanceRun(run.id, { to: 'failed', reason: decision.reason, ...(decision.stopReason === undefined ? {} : { stopReason: decision.stopReason }) });
      await tx.coordinator.set(run.id, { status: 'completed' });
    }
    return { decision, run: (await tx.runs.find(run.id))?.run as ResearchRun, tasks: await tx.tasks.list(run.id, { limit: 1_000 }), writes, cancelled };
  });
}

/** What one consolidation of a round did. `status` is the status of the run in that round. */
interface ConsolidationNote {
  readonly status: ResearchRun['status'];
  /** `true` when evidence that no consolidation read was pending before the call. */
  readonly pending: boolean;
  /** The tasks of branches that ended before the call. */
  readonly branches: number;
  /** The sequence of the last card event before the consolidation. */
  readonly before: number;
  /** The sequence of the last card event after the consolidation. */
  readonly after: number;
  readonly changed: boolean;
  /** The number of cards that the consolidation published. */
  readonly cards: number;
  /** The claims of the ledger after the consolidation. */
  readonly claims: readonly ResearchClaim[];
  /** The count of the candidates of the ledger after the consolidation. The candidates after that count came later. */
  readonly candidates: number;
  /** The cards of the ledger after the consolidation: the cards as the clients had them then. */
  readonly cardsAfter: readonly FindingCard[];
}

/** A value as one text, with the keys of each object in one order: two values with the same content give the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([first], [second]) => (first < second ? -1 : 1));
    return `{${entries.map(([key, item]) => `${key}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** What the freeze changed after the last consolidation of `notes`. */
interface FreezeChanges {
  /** The claims that the last consolidation did not have. */
  readonly added: { readonly id: string; readonly text: string }[];
  /** The claims that the last consolidation had with another content. */
  readonly changed: string[];
  /** Each added or changed claim that no candidate after the last consolidation explains, or whose version grew by more than one. */
  readonly unexplainedClaims: string[];
  /** Each card that is new or that changed, and that names no added or changed claim. */
  readonly unexplainedCards: string[];
  /** Each card that the clients had, that the ledger no longer has, and that names no added or changed claim. */
  readonly unexplainedLosses: string[];
}

/**
 * What the freeze changed after the last consolidation of `notes`. The consolidation merges the candidates with the
 * same text into one claim, and the version of a claim grows when its content changes (spec.md §4.5).
 *
 * The freeze adds only the claims that arrived after the last consolidation: a claim is new, or its content changed,
 * only because a candidate with its text came in a batch after that consolidation. One consolidation ran after that
 * one, so the version of a changed claim grew by one. The cards of the run before the freeze and the cards of the
 * dossier agree, except for those claims: a card that is new or that changed names one of them, and a card that kept
 * its content keeps its version when its rank did not move.
 */
function freezeChanges(notes: readonly ConsolidationNote[], ledger: EvidenceLedger): FreezeChanges {
  const last = notes.at(-1);
  const had = new Map((last?.claims ?? []).map((claim) => [claim.id, claim] as const));
  const late = new Set(ledger.candidates.slice(last?.candidates ?? 0).map((candidate) => normalizeClaimText(candidate.text)));
  const changes: FreezeChanges = { added: [], changed: [], unexplainedClaims: [], unexplainedCards: [], unexplainedLosses: [] };
  for (const claim of ledger.claims) {
    const before = had.get(claim.id);
    if (before === undefined) changes.added.push({ id: claim.id, text: claim.text });
    else if (canonical(before) === canonical(claim)) continue;
    else {
      changes.changed.push(claim.id);
      if (claim.version !== before.version + 1) changes.unexplainedClaims.push(claim.id);
    }
    if (!late.has(normalizeClaimText(claim.text))) changes.unexplainedClaims.push(claim.id);
  }
  const touched = new Set([...changes.added.map((claim) => claim.id), ...changes.changed]);
  const cards = new Map((last?.cardsAfter ?? []).map((card) => [card.id, card] as const));
  const content = ({ rank: _rank, version: _version, ...rest }: FindingCard): unknown => rest;
  const kept = new Set<string>();
  for (const card of ledger.cards) {
    kept.add(card.id);
    const before = cards.get(card.id);
    // A card that the clients had and that kept its content changes its version only when its rank moved.
    if (before !== undefined && canonical(content(before)) === canonical(content(card))) {
      if (before.rank === card.rank && before.version !== card.version) changes.unexplainedCards.push(card.id);
    } else if (!card.claimIds.some((id) => touched.has(id))) changes.unexplainedCards.push(card.id);
  }
  for (const card of cards.values()) {
    if (!kept.has(card.id) && !card.claimIds.some((id) => touched.has(id))) changes.unexplainedLosses.push(card.id);
  }
  return changes;
}
/** A hold of a round of the loop: the round stays open with its transaction until the test opens `release`. */
interface LoopHold {
  readonly reached: Gate;
  readonly release: Gate;
}

/**
 * The research loop with a hook on `consolidateEvidence`. Each call of the round's operations goes through the hook
 * of `options.before`. `hold` stops the round after the first consolidation that published a card. `holdAfterStop`
 * stops a round in which the loop stopped the research, after its decision and before the kernel stores that decision.
 * A round that a hold stops stays open with its transaction until the test opens the gate of the hold.
 */
function observedLoop(options: { hold?: LoopHold; holdAfterStop?: LoopHold } = {}): { loop: RunLoop; notes: () => ConsolidationNote[]; mostTogether: () => number; rounds: () => number } {
  const inner = createResearchLoop();
  const notes: ConsolidationNote[] = [];
  let inFlight = 0;
  let mostTogether = 0;
  let held = false;
  let heldAfterStop = false;
  let rounds = 0;
  return {
    loop: {
      async round(context) {
        rounds += 1;
        const target = context.operations as unknown as Record<string, (...args: unknown[]) => unknown>;
        let stopped = false;
        const operations = Object.fromEntries(
          operationNames()
            .map((name) => [
              name,
              name !== 'consolidateEvidence'
                ? (...args: unknown[]) => {
                    if (name === 'stopResearch') stopped = true;
                    return target[name]?.(...args);
                  }
                : async (...args: unknown[]) => {
                    const runId = args[0] as string;
                    inFlight += 1;
                    mostTogether = Math.max(mostTogether, inFlight);
                    const lastSeq = async (): Promise<number> => (await context.operations.lastEvent(runId, ['finding.upserted']))?.seq ?? 0;
                    const before = await lastSeq();
                    const pending = (await context.operations.loadRun(runId)).ledger?.pending === true;
                    const result = (await target.consolidateEvidence?.(...args)) as ConsolidationResult;
                    const after = await lastSeq();
                    const ledger = (await context.operations.loadRun(runId)).ledger;
                    notes.push({
                      status: context.run.status,
                      pending,
                      branches: context.tasks.filter((task) => task.taskType === 'research.branch' && task.state === 'succeeded').length,
                      before,
                      after,
                      changed: result.changed,
                      cards: result.events.filter((event) => event.type === 'finding.upserted').length,
                      claims: ledger?.claims ?? [],
                      candidates: ledger?.candidates.length ?? 0,
                      cardsAfter: ledger?.cards ?? [],
                    });
                    inFlight -= 1;
                    if (options.hold !== undefined && !held && after > before) {
                      held = true;
                      options.hold.reached.open();
                      await options.hold.release.promise;
                    }
                    return result;
                  },
            ]),
        ) as unknown as ResearchOperations;
        const decision = await inner.round({ ...context, operations });
        if (options.holdAfterStop !== undefined && stopped && !heldAfterStop) {
          heldAfterStop = true;
          options.holdAfterStop.reached.open();
          await options.holdAfterStop.release.promise;
        }
        return decision;
      },
    },
    notes: () => [...notes],
    mostTogether: () => mostTogether,
    rounds: () => rounds,
  };
}

/** The research loop of the worker. */
const research = createResearchLoop();

/** A run whose plan and speculative search ended through their jobs, with the first round of each branch of the plan admitted. */
async function plannedThroughTheLoop(providers: WorkerProviders, patch: Record<string, unknown> = {}): Promise<{ run: ResearchRun; tasks: StoredTask[]; branches: StoredTask[] }> {
  const run = await newRun(patch);
  const first = await roundOf(run);
  for (const task of first.tasks) await perform(run, task, providers);
  const second = await roundOf(first.run);
  return { run, tasks: second.tasks, branches: planBranches(second.tasks) };
}

describe('the research loop of the coordinator: the first round and its state', () => {
  test('a queued run starts its research with one broad speculative search from the question and with the planning task in one transaction, and it sets the deadline of the research', async () => {
    const run = await newRun();
    const now = Date.now();
    const first = await roundOf(run, { now });

    expect(first.run.status).toBe('researching');
    expect(first.decision).toEqual({ action: 'wait', deadlineAt: new Date(Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs).toISOString() });
    expect(first.tasks).toHaveLength(2);
    const plan = jobs(first.tasks, 'research.plan')[0];
    expect(plan).toMatchObject({ attempt: 1, state: 'intended', input: { question: TOPIC } });
    expect(plan?.taskKey).toBe(planKeyOf(run, 1));
    const search = jobs(first.tasks, 'research.branch')[0];
    expect(search).toMatchObject({
      attempt: 1,
      state: 'intended',
      input: { branchId: 'speculative', objective: TOPIC, queries: [TOPIC], queryPurposes: ['broad'], round: 1, speculative: true },
    });
    // The two records exist together: they have the transaction of their creation in common.
    const rows = await admin.query<{ xmin: string }>('select xmin::text as xmin from research_run_tasks where run_id = $1', [run.id]);
    expect(rows.rows).toHaveLength(2);
    expect(new Set(rows.rows.map((row) => row.xmin)).size).toBe(1);
    // The clients read that the research is in its first phase, with one search in flight.
    const events = await eventsOf(run.id);
    expect(events.map((event) => event.type)).toEqual(['run.started', 'run.phase', 'run.stats']);
    expect(events.slice(1)).toMatchObject([{ type: 'run.phase', phase: 'discovering' }, { type: 'run.stats', activeBranches: 1, sourcesExamined: 0, findings: 0 }]);
  }, DATABASE);

  test('a round with no new evidence makes no consolidation and writes nothing', async () => {
    const run = await newRun();
    const first = await roundOf(run);
    const observed = observedLoop();
    const events = (await eventsOf(run.id)).length;

    const second = await roundOf(first.run, { now: Date.now() + 1_000, loop: observed.loop });

    expect(second.decision).toEqual(first.decision);
    expect(second.tasks).toHaveLength(2);
    expect(observed.notes()).toEqual([]);
    expect(second.writes).toEqual([]);
    expect(await eventsOf(run.id)).toHaveLength(events);
    expect((await service.loadRun(run.id)).ledger).toBeNull();
  }, DATABASE);

  test('the loop keeps no state between two rounds: a loop that starts again before each round makes the same decisions from the committed state', async () => {
    const providers = providersOf();
    const steady = await newRun();
    const restarted = await newRun();
    /** A deadline is relative to the stage start. A key omits the run identifier. */
    interface Shape {
      decision: RoundDecision | { action: 'wait'; offset: number };
      tasks: { key: string; type: string; attempt: number; state: string; input: unknown }[];
    }
    const shapes: Shape[][] = [[], []];
    const rounds = [0, 0];
    /** The record of the last attempt of the branch of a task. The records are in the order of their admission. */
    const lastAttempt = (tasks: readonly StoredTask[], task: StoredTask): StoredTask => {
      const found = tasks.findLast((item) => item.taskType === task.taskType && item.input?.branchId === task.input?.branchId);
      if (found === undefined) throw new Error(`The records have no task of the branch "${String(task.input?.branchId)}".`);
      return found;
    };

    for (const [index, run] of [steady, restarted].entries()) {
      // The second run gets a new loop before each round, as a coordinator does that starts again after a crash. Its
      // rounds also read outcomes of another run: a loop selects the outcomes by their type.
      const fresh = index === 1;
      let tasks: StoredTask[] = [];
      const round = async (): Promise<StoredTask[]> => {
        rounds[index]! += 1;
        const result = await roundOf(run, {
          now: Date.parse(run.createdAt) + 1_000 * rounds[index]!,
          ...(fresh ? { loop: createResearchLoop(), outcomes: (await tasksOf(steady.id)).filter((task) => task.state === 'succeeded') } : {}),
        });
        const createdAt = Date.parse(run.createdAt);
        const { synthesisStartedAt } = await service.loadRun(run.id);
        const stageStart = synthesisStartedAt === undefined
          ? createdAt
          : Math.min(synthesisStartedAt, createdAt + run.configuration.limits.researchDeadlineMs);
        shapes[index]?.push({
          decision:
            result.decision.action === 'wait' && typeof result.decision.deadlineAt === 'string'
              ? { action: 'wait', offset: Date.parse(result.decision.deadlineAt) - stageStart }
              : result.decision,
          tasks: result.tasks.map((task) => ({ key: task.taskKey.replace(run.id, ''), type: task.taskType, attempt: task.attempt, state: task.state, input: task.input })),
        });
        tasks = result.tasks;
        return result.tasks;
      };

      await round();
      // The plan and the speculative search end through their jobs.
      for (const task of jobs(tasks, 'research.plan').concat(jobs(tasks, 'research.branch'))) await perform(run, task, providers);
      await round();
      // The first branch of the plan ends through its job. The second fails for a reason that a new attempt can repair.
      const branches = planBranches(tasks);
      await perform(run, branches[0] as StoredTask, providers);
      await endAttempt(run, (branches[1] as StoredTask).taskKey, TIMED_OUT('search'));
      await round();
      // The new attempt fails in the same way. The third branch ends through its job.
      await endAttempt(run, lastAttempt(tasks, branches[1] as StoredTask).taskKey, TIMED_OUT('search'));
      await perform(run, branches[2] as StoredTask, providers);
      await round();
      // The third attempt fails. The branch has no attempt left, and each other branch ended: the research stops.
      await endAttempt(run, lastAttempt(tasks, branches[1] as StoredTask).taskKey, TIMED_OUT('search'));
      await round();
      await round();
      await round();
    }

    // Each round of the second run made the decision and the records of the round of the first run.
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[0]?.length).toBe(7);
    expect(shapes[0]?.map((shape) => shape.decision.action)).toEqual(['wait', 'wait', 'wait', 'wait', 'again', 'again', 'wait']);
    await service.cancelRun(OWNER, steady.id);
    await service.cancelRun(OWNER, restarted.id);
  }, DATABASE);

  test('a round calls no provider: the loop reads the store and writes through the operations of the round', () => {
    const source = readFileSync(join(ROOT, 'src', 'worker', 'research-loop.ts'), 'utf8');
    // The loop makes no call to a provider and no call to a queue.
    expect(source).not.toMatch(/fetch\(|\.search\(|\.plan\(|\.extract\(|\.analyze\(|streamText\(|new Absurd\(|spawnTask\(|cancelInQueue\(/);
    expect(source).not.toMatch(/from '(absurd-sdk|pg|\.\.\/persistence)/);
    // The module of the loop has no state of its own: it declares no binding that a round can change.
    expect(source).not.toMatch(/^(export )?let /m);
    expect(source).not.toMatch(/^(export )?const \w+ = (new (Map|Set|WeakMap)\(|\[\]|\{\})/m);
  });
});

/** The last event of a run is its end: `run.terminal`. A run that has another last event fails the test. */
function terminalEventOf(events: readonly RunEvent[]): Extract<RunEvent, { type: 'run.terminal' }> {
  const last = events.at(-1);
  if (last?.type !== 'run.terminal') throw new Error(`The last event of the run is "${String(last?.type)}" and not "run.terminal".`);
  return last;
}

/** A reason of the end of a run is a text for a user: it names no queue, no task key and no code. */
function expectUserReason(reason: string | undefined): void {
  expect(reason).toBeDefined();
  expect(reason).not.toMatch(/research\.[a-z]+|run_[a-z]+|synthesize|coord:|[0-9a-f]{16}|\b[a-z]+_[a-z_]+\b/);
}

/** The owner of each client of the API of a deployment that has no key. */
const CLIENT = 'default';

/** The API of a deployment that has no key. It serves the worker of the test. */
const apiOf = (worker: WorkerHandle): ((request: Request) => Promise<Response>) => createApiHandler({ apiKey: null, environment: 'test', service: worker.operations });

/**
 * What a client reads for a run: the snapshot of `GET /v1/research-runs/{id}`, and the last event of its log. The
 * client reads the events in pages of the largest size.
 */
async function clientReads(api: (request: Request) => Promise<Response>, runId: string): Promise<{ run: Record<string, unknown>; last: { type: string; payload: Record<string, unknown> } }> {
  const read = async (path: string): Promise<Record<string, unknown>> => {
    const response = await api(new Request(`http://localhost${path}`));
    expect(response.status, path).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  for (let after = 0; ; after += 100) {
    const page = (await read(`/v1/research-runs/${runId}/events?after=${after}&limit=100`)).data as { type: string; payload: Record<string, unknown> }[];
    events.push(...page.map(({ type, payload }) => ({ type, payload })));
    if (page.length < 100) break;
  }
  const last = events.at(-1);
  if (last === undefined) throw new Error(`The run "${runId}" has no event.`);
  // The published run has the members of its document: the client reads the cause of a failure in the stop reason only.
  return { run: await read(`/v1/research-runs/${runId}`), last };
}

type PlanBranch = ResearchPlan['branches'][number];

describe('the research loop of the coordinator: the plan and its limits', () => {
  test('each branch of the plan gets one task with its queries, their purposes and the questions that it serves, and each first round is admitted in one round', async () => {
    const providers = providersOf();
    const { run, tasks, branches } = await plannedThroughTheLoop(providers);
    const plan = (await service.loadRun(run.id)).ledger?.plan as ResearchPlan;
    expect(plan.branches).toHaveLength(3);
    expect(branches.map((task) => task.input?.branchId)).toEqual(plan.branches.map((branch) => branch.id));
    expect(branches.every((task) => task.state === 'intended' && task.attempt === 1)).toBe(true);
    const [shares, latency, counter] = plan.branches as [PlanBranch, PlanBranch, PlanBranch];
    // A branch that states a hypothesis asks for sources that do not depend on the others. Its search is hedged.
    expect(branches[0]?.input).toEqual({ branchId: 'b-cost-shares', objective: shares?.objective, queries: shares?.queries, queryPurposes: ['independent', 'independent', 'independent', 'independent'], requiredQuestionIds: ['rq-cost-shares'], critical: true, round: 1 });
    // A branch that serves a material question is critical, also without a hypothesis.
    expect(branches[1]?.input).toEqual({ branchId: 'b-latency', objective: latency?.objective, queries: latency?.queries, queryPurposes: ['broad', 'broad'], requiredQuestionIds: ['rq-latency'], critical: true, round: 1 });
    expect(branches[2]?.input).toEqual({ branchId: 'b-counter', objective: counter?.objective, queries: counter?.queries, queryPurposes: ['independent', 'independent'], requiredQuestionIds: ['rq-counter'], critical: true, round: 1 });
    // The records of the three branches have the transaction of the round in common: no branch waited for another.
    const rows = await admin.query<{ xmin: string }>('select xmin::text as xmin from research_run_tasks where run_id = $1 and task_key = any($2::text[])', [run.id, branches.map((task) => task.taskKey)]);
    expect(new Set(rows.rows.map((row) => row.xmin)).size).toBe(1);
    // The speculative search made no analysis and the plan states the purpose of each query.
    expect(jobs(tasks, 'research.branch').filter((task) => task.input?.speculative === true)).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a query that two branches of the plan state makes one search of the run, and each query has one of the four purposes before its dispatch', async () => {
    const providers = providersOf(PURPOSE_FIXTURES);
    const { run, branches } = await plannedThroughTheLoop(providers, { topic: PURPOSE_QUESTION });

    expect(branches.map((task) => task.input?.branchId)).toEqual(['b-stated', 'b-rule']);
    // A branch that states its purposes keeps them.
    expect(branches[0]?.input).toMatchObject({ queries: PURPOSE_PLAN.branches[0]?.queries, queryPurposes: ['broad', 'semantic', 'niche', 'independent'] });
    // The rule gave the second branch the purpose `niche` for its query with a year. Its first query is the first query
    // of the first branch with other spaces: it makes no second search.
    expect(branches[1]?.input).toMatchObject({ queries: ['search pricing per request 2026'], queryPurposes: ['niche'] });
    const stated = branches.flatMap((task) => (task.input?.queries as string[]).map(normalizeQuery));
    expect(new Set(stated).size).toBe(stated.length);
    for (const task of branches) {
      expect((task.input?.queryPurposes as unknown[]).length).toBe((task.input?.queries as unknown[]).length);
      for (const purpose of task.input?.queryPurposes as string[]) expect(['broad', 'semantic', 'niche', 'independent']).toContain(purpose);
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a plan with more branches and queries than the limits of the run admit gives tasks to the work inside the limits, and the research stops with the reason `budget`', async () => {
    const providers = providersOf(WIDE_FIXTURES);
    const limited = await newRun({ topic: WIDE_QUESTION, harness: { type: 'massively_parallel', maxBranches: 4, maxSearchRequests: 10, researchDeadlineMs: 30_000 } });
    expect(limited.configuration.limits).toMatchObject({ maxBranches: 4, maxSearchRequests: 10 });
    const first = await roundOf(limited);
    for (const task of first.tasks) await perform(limited, task, providers);
    // The plan that the job stored has the counts that the prompt of the plan asks for. The model stated 7 questions,
    // 6 branches and 6 queries in each branch.
    const plan = (await service.loadRun(limited.id)).ledger?.plan as ResearchPlan;
    expect(plan.requiredQuestions).toHaveLength(6);
    expect(plan.branches.map((branch) => branch.queries.length)).toEqual([4, 4, 4, 4, 4]);

    const second = await roundOf(limited);
    const branches = planBranches(second.tasks);
    // Both limits include the speculative search.
    expect(branches.map((task) => task.input?.branchId)).toEqual(['b-wide-1', 'b-wide-2', 'b-wide-3']);
    expect(branches.map((task) => (task.input?.queries as string[]).length)).toEqual([4, 4, 1]);
    const stated = second.tasks.filter((task) => task.taskType === 'research.branch').flatMap((task) => task.input?.queries as string[]);
    expect(stated).toHaveLength(10);
    for (const query of stated) expect(isSearchRequest(query)).toBe(true);

    // Each branch ends. The limit admits no follow-up search, although each analysis states seven queries.
    for (const task of second.tasks.filter((item) => item.taskType === 'research.branch')) expect((await perform(limited, task, providers)).ok).toBe(true);
    const stopped = await roundOf(limited);
    expect(stopped.tasks.filter((task) => task.input?.round === 2)).toEqual([]);
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'budget' });
    await service.cancelRun(OWNER, limited.id);

    // Another run has room for the follow-up searches. An analysis that states seven follow-up queries gives a task
    // with at most five, and each of them is a search request.
    const roomy = await newRun({ topic: WIDE_QUESTION, harness: { type: 'massively_parallel', maxBranches: 3, maxSearchRequests: 20, researchDeadlineMs: 30_000 } });
    const open = await roundOf(roomy);
    for (const task of open.tasks) await perform(roomy, task, providers);
    const admitted = await roundOf(roomy);
    expect(planBranches(admitted.tasks).map((task) => task.input?.branchId)).toEqual(['b-wide-1', 'b-wide-2']);
    for (const task of admitted.tasks.filter((item) => item.taskType === 'research.branch')) expect((await perform(roomy, task, providers)).ok).toBe(true);
    const followed = await roundOf(roomy);
    const followUps = followed.tasks.filter((task) => task.taskType === 'research.branch' && task.input?.round === 2);
    expect(followUps.map((task) => task.input?.branchId)).toEqual(['b-wide-1', 'b-wide-2']);
    for (const task of followUps) {
      const queries = task.input?.queries as string[];
      expect(queries).toHaveLength(5);
      expect(new Set(queries).size).toBe(5);
      for (const query of queries) expect(isSearchRequest(query)).toBe(true);
      expect(task).toMatchObject({ attempt: 1, state: 'intended', input: { branchId: task.input?.branchId, round: 2, requiredQuestionIds: [`rq-wide-${String(task.input?.branchId).slice(-1)}`] } });
    }
    await service.cancelRun(OWNER, roomy.id);
  }, DATABASE);

  test('the research stops with the reason `budget` when the budget ended a branch, and a failure of another cause gives no such reason', async () => {
    const noFollowUp = { followUpQueries: [] as string[] };
    const budgetNotes = 'The budget of the run refused more research.';
    const cases: readonly [string, TaskOutcome, RunStopReason][] = [
      ['a branch that failed because the budget refused its call', REFUSED_BY_BUDGET, 'budget'],
      ['a branch whose extraction or analysis the budget refused', { ok: true, result: { outcome: 'budget', ...noFollowUp, notes: budgetNotes } }, 'budget'],
      ['a branch whose search the budget refused', { ok: true, result: { outcome: 'applied', ...noFollowUp, notes: '', refusedByBudget: 1 } }, 'budget'],
      ['a branch that failed for another cause, so that no worker retries it', UNRETRYABLE_FAILURE, 'low_expected_value'],
      ['a branch that ended and that no limit refused', { ok: true, result: { outcome: 'applied', ...noFollowUp, notes: '', refusedByBudget: 0 } }, 'low_expected_value'],
    ];
    for (const [name, outcome, reason] of cases) {
      const providers = providersOf();
      const { run, branches } = await plannedThroughTheLoop(providers);
      for (const task of branches) await endAttempt(run, task.taskKey, outcome);
      // No task of the research is open. The run is in synthesis, and its reason states what ended the research.
      const round = await roundOf(run);
      expect([round.run.status, round.run.stopReason], name).toEqual(['synthesizing', reason]);
      await service.cancelRun(OWNER, run.id);
    }
  }, DATABASE);

  test('a planning task that the budget refused gives way to the deterministic plan, and the research then ends with the reason `budget`', async () => {
    const run = await newRun();
    const first = await roundOf(run);
    await endAttempt(run, planKeyOf(run, 1), REFUSED_BY_BUDGET);
    const search = jobs(first.tasks, 'research.branch')[0] as StoredTask;
    await endAttempt(run, search.taskKey, APPLIED);
    // The plan needs no model. The round admits the first round of each of its branches.
    const second = await roundOf(run);
    expect(second.decision.action).toBe('wait');
    const branches = planBranches(second.tasks);
    expect(branches.length).toBeGreaterThan(0);
    expect((await service.loadRun(run.id)).ledger?.plan?.branches.map((branch) => branch.id)).toEqual(branches.map((task) => String(task.input?.branchId)));
    for (const task of branches) await endAttempt(run, task.taskKey, APPLIED);
    // The plan failed with the code `budget`. The research of the run ends with that reason, also when each branch ended.
    const third = await roundOf(run);
    expect(third.run).toMatchObject({ status: 'synthesizing', stopReason: 'budget' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('an analysis that states no follow-up query is a success, and an extraction that states no claim is a success', async () => {
    // The wide plan has no claim: the extraction of each branch finds none.
    const wide = providersOf(WIDE_FIXTURES);
    const bare = await newRun({ topic: WIDE_QUESTION });
    const first = await roundOf(bare);
    for (const task of first.tasks) await perform(bare, task, wide);
    const second = await roundOf(bare);
    const outcome = await perform(bare, planBranches(second.tasks)[0] as StoredTask, wide);
    expect(outcome).toMatchObject({ ok: true, result: { outcome: 'applied', accepted: { candidates: 0 }, sources: expect.any(Number), failedQueries: [] } });
    expect((await store.tasks.get(bare.id, (planBranches(second.tasks)[0] as StoredTask).taskKey))?.state).toBe('succeeded');
    await service.cancelRun(OWNER, bare.id);

    // The analysis of the branch `b-latency` of the default plan states no follow-up query.
    const providers = providersOf();
    const { run, branches } = await plannedThroughTheLoop(providers);
    const latency = branches.find((task) => task.input?.branchId === 'b-latency') as StoredTask;
    expect((await perform(run, latency, providers)).ok).toBe(true);
    expect(await store.tasks.get(run.id, latency.taskKey)).toMatchObject({ state: 'succeeded', result: { followUpQueries: [], outcome: 'applied' } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a plan that failed gives way to the deterministic plan with one assumption and with the evidence of the speculative search, and the run goes on with no clarification round', async () => {
    const providers = providersOf();
    const run = await newRun();
    const first = await roundOf(run);
    // The speculative search ends and found its evidence.
    expect((await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, providers)).ok).toBe(true);
    const deadlineAt = first.decision.action === 'wait' ? first.decision.deadlineAt : null;
    // Two attempts of the plan ended at the deadline of their call. A new attempt can succeed: each round admits the next.
    for (const attempt of [1, 2]) {
      await endAttempt(run, planKeyOf(run, attempt), TIMED_OUT('plan'));
      const next = await roundOf(run);
      expect(next.decision).toEqual({ action: 'wait', deadlineAt });
      expect(jobs(next.tasks, 'research.plan').map((task) => `${task.attempt} ${task.state}`)).toEqual([...range(1, attempt).map((number) => `${number} failed`), `${attempt + 1} intended`]);
      expect(planBranches(next.tasks)).toEqual([]);
    }
    const planEvents = (await eventsOf(run.id)).filter((event) => event.type === 'finding.upserted').length;

    // The third attempt failed. The loop has no attempt left: the deterministic plan needs no model and no round of clarification.
    await endAttempt(run, planKeyOf(run, 3), TIMED_OUT('plan'));
    const fallback = await roundOf(run);
    expect(fallback.decision).toEqual({ action: 'wait', deadlineAt });
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(ledger.plan?.requiredQuestions).toEqual([{ id: 'rq-answer', text: TOPIC, importance: 1 }]);
    expect(ledger.plan?.assumptions).toEqual([{ id: 'asm-literal-reading', text: 'The research reads the question as it is written and takes its most common meaning.' }]);
    // The plan comes from the question and from the evidence that the speculative search retrieved: one branch for the
    // subject of the question, and one branch for each facet that the evidence added.
    expect(ledger.plan?.branches[0]?.id).toBe('b-question');
    expect(ledger.plan?.branches.length).toBeGreaterThan(1);
    for (const branch of ledger.plan?.branches.slice(1) ?? []) expect(branch.id).toMatch(/^b-facet-\d+$/);
    expect(ledger.sources.length).toBeGreaterThan(0);
    expect(fallback.run.status).toBe('researching');
    expect(fallback.tasks.map((task) => task.taskType).filter((type) => type !== 'research.plan' && type !== 'research.branch')).toEqual([]);
    expect(planBranches(fallback.tasks).map((task) => task.input?.branchId)).toEqual((ledger.plan?.branches ?? []).map((branch) => branch.id));
    // The clients get the assumption at once, as a card that cites no claim and no source.
    const cards = cardsOf(await eventsOf(run.id)).slice(planEvents);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ id: 'assumption-asm-literal-reading', version: 1, claimIds: [], sourceIds: [], sources: [], status: 'open', visual: { kind: 'uncertainty' } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a plan that no new attempt can repair ends the planning at once: a plan with a branch without a search request fails the task and is not retried', async () => {
    const providers = providersOf();
    const run = await newRun();
    const first = await roundOf(run);
    const broken: WorkerProviders['research'] = {
      ...providers.research,
      plan: async () => ({ question: TOPIC, requiredQuestions: [{ id: 'rq-1', text: 'Which cost does a run have?', importance: 1 }], branches: [{ id: 'b-broken', objective: 'Find the cost.', requiredQuestionIds: ['rq-1'], queries: [`a query with ${NUL} a character that no store keeps`] }] }),
    };
    const outcome = await perform(run, jobs(first.tasks, 'research.plan')[0] as StoredTask, { ...providers, research: broken });
    expect(outcome).toEqual({ ok: false, error: { code: 'invalid_plan', path: 'branches[0].queries', retryable: false } });
    // The record keeps no text of the model, and the loop gives the work up after that attempt.
    expect(JSON.stringify(await store.tasks.get(run.id, planKeyOf(run, 1)))).not.toContain(NUL);
    await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, providers);
    const next = await roundOf(run);
    expect(jobs(next.tasks, 'research.plan').map((task) => task.state)).toEqual(['failed']);
    expect((await service.loadRun(run.id)).ledger?.plan?.requiredQuestions[0]?.id).toBe('rq-answer');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the plan of an ambiguous question keeps its assumptions, and the clients get each assumption as a card before the first search of the branches', async () => {
    const providers = providersOf();
    const run = await newRun({ topic: AMBIGUOUS_QUESTION });
    const first = await roundOf(run);
    for (const task of first.tasks) await perform(run, task, providers);
    const second = await roundOf(run);
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(ledger.plan?.assumptions).toEqual([{ id: 'asm-language', text: 'The question is about the Python programming language, which is the most common reading.' }]);
    const events = await eventsOf(run.id);
    const assumption = events.findIndex((event) => event.type === 'finding.upserted' && event.finding.id === 'assumption-asm-language');
    expect(assumption).toBeGreaterThan(-1);
    expect(events[assumption]).toMatchObject({ type: 'finding.upserted', finding: { id: 'assumption-asm-language', claimIds: [], status: 'open', summary: 'The question is about the Python programming language, which is the most common reading.' } });
    // The assumption is the last card of the consolidation of the plan: the cards before it are those of the claims
    // that the speculative search found. The run asked for no clarification.
    expect(cardsOf(events.slice(assumption + 1))).toEqual([]);
    expect(events[assumption - 1]).toMatchObject({ type: 'finding.upserted' });
    expect(events.map((event) => event.type)).not.toContain('run.clarification');
    expect(second.run.status).toBe('researching');
    // The branches of the plan got their tasks in the round that published the assumption, and no branch started: the
    // clients have the assumption before the first search of the branches.
    expect(planBranches(second.tasks).map((task) => task.input?.branchId)).toEqual(['b-language', 'b-other-meanings']);
    for (const task of planBranches(second.tasks)) expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'intended' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the coordinator caps the assumptions of a plan at three, and each assumption takes the place of one card of the claims', async () => {
    const providers = providersOf();
    // The research model states seven assumptions. The second says nothing, and the sixth has a text that no store
    // keeps: they take no place in the count.
    const assumptions = [
      { id: 'asm-time', text: 'The question is about the year 2026.' },
      { id: 'asm-blank', text: ' \t' },
      { id: 'asm-place', text: 'The question is about the United States.' },
      { id: 'asm-unit', text: 'Each cost is in dollars of 2026.' },
      { id: 'asm-meaning', text: 'The word "run" means one research run.' },
      { id: 'asm-unstorable', text: `A text with ${NUL} that no store keeps.` },
      { id: 'asm-seventh', text: 'The seventh assumption.' },
    ];
    const stated: WorkerProviders['research'] = {
      ...providers.research,
      plan: async () => ({
        question: TOPIC,
        requiredQuestions: [{ id: 'rq-1', text: 'Which cost does a run have?', importance: 1 }],
        branches: [{ id: 'b-cost', objective: 'Find the cost.', requiredQuestionIds: ['rq-1'], queries: ['deep research cost per run'] }],
        assumptions,
      }),
    };
    // The limit of the cards of the run is five. The speculative search found two claims.
    const limited = createResearchService({ store, configuration: DEPLOYMENT, cardLimit: 5 });
    const { id } = await limited.createRun(OWNER, requestOf());
    const run = await runOf(id);
    const first = await roundOf(run);
    for (const task of first.tasks) await perform(run, task, { ...providers, research: stated }, { operations: limited });
    const second = await roundOf(run);

    // The plan keeps the first three assumptions that the store can keep, in the order of the model. The record of
    // the plan states the count.
    const ledger = (await service.loadRun(id)).ledger as EvidenceLedger;
    expect(ledger.ranking.cardLimit).toBe(5);
    expect(ledger.plan?.assumptions).toEqual([assumptions[0], assumptions[2], assumptions[3]]);
    expect(await store.tasks.get(id, planKeyOf(run, 1))).toMatchObject({ state: 'succeeded', result: { assumptions: 3 } });

    // The clients get one card for each assumption. The cards of the claims take the rest of the limit of the cards:
    // five assumptions can go to the store, and without the cap the claims would keep one card.
    const cards = cardsOf(await eventsOf(id));
    expect(cards.filter((card) => isAssumptionCard(card)).map((card) => card.id)).toEqual(['assumption-asm-time', 'assumption-asm-place', 'assumption-asm-unit']);
    expect(ledger.claims).toHaveLength(2);
    expect(ledger.cards).toHaveLength(5);
    expect(claimCardsIn(ledger)).toHaveLength(2);
    expect(second.run.status).toBe('researching');
    await service.cancelRun(OWNER, id);
  }, DATABASE);

  test('a query of more than 200 code points is cut before its dispatch: the speculative search, the queries of the plan and the follow-up queries', async () => {
    expect(codePoints(LONG_QUESTION)).toBeGreaterThan(QUERY_CHARS);
    expect(codePoints(LONG_QUERY)).toBeGreaterThan(QUERY_CHARS);
    const providers = providersOf(LONG_FIXTURES);
    const run = await newRun({ topic: LONG_QUESTION });
    const first = await roundOf(run);
    // The speculative search is the question itself, cut after a whole word.
    const speculative = (jobs(first.tasks, 'research.branch')[0]?.input?.queries as string[])[0];
    expect(codePoints(speculative as string)).toBeLessThanOrEqual(QUERY_CHARS);
    expect(speculative).toBe(LONG_QUESTION.slice(0, (speculative as string).length));
    expect(isSearchRequest(speculative)).toBe(true);
    for (const task of first.tasks) await perform(run, task, providers);
    const second = await roundOf(run);
    const stated = second.tasks.filter((task) => task.taskType === 'research.branch').flatMap((task) => task.input?.queries as string[]);
    expect(stated).toHaveLength(3);
    for (const query of stated) {
      expect(codePoints(query)).toBeLessThanOrEqual(QUERY_CHARS);
      expect(isSearchRequest(query)).toBe(true);
    }
    // The question finds no claim, so the analysis states two follow-up queries: one of them is above the limit.
    for (const task of second.tasks.filter((item) => item.taskType === 'research.branch')) await perform(run, task, providers);
    const third = await roundOf(run);
    const followUp = third.tasks.find((task) => task.input?.round === 2);
    expect(followUp).toBeDefined();
    const followUps = followUp?.input?.queries as string[];
    expect(followUps.length).toBeGreaterThanOrEqual(1);
    for (const query of followUps) {
      expect(codePoints(query)).toBeLessThanOrEqual(QUERY_CHARS);
      expect(isSearchRequest(query)).toBe(true);
    }
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

describe('the research loop of the coordinator: admission closes at the freeze', () => {
  test('a run that a client asked to finalize while it was queued goes to synthesis and admits no research work', async () => {
    const run = await newRun();
    await service.finalizeRun(OWNER, run.id);
    expect(await runOf(run.id)).toMatchObject({ status: 'queued', finalizeRequested: true });

    const first = await roundOf(run);
    expect(first.decision).toEqual({ action: 'again' });
    expect(first.run).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize' });
    expect(first.tasks).toEqual([]);
    expect(first.writes).toEqual(['advanceRun']);

    const frozen = await roundOf(first.run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ version: 1, stopReason: 'user_finalize' });
    expect(frozen.tasks).toEqual([]);
    // The clients read that the run left the queue, and no phase and no card of a research.
    expect((await eventsOf(run.id)).map((event) => event.type)).toEqual(['run.started', 'run.phase', 'run.stats']);
    const failed = await roundOf(frozen.run);
    expect(failed.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.noEvidence });
    expect(failed.run.status).toBe('failed');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the loop reads the status of the run before it admits a follow-up task: it admits the task only in research', async () => {
    const providers = providersOf(GAP_FIXTURES);
    // The run is in research: the round admits the follow-up search.
    const { run, branches } = await plannedThroughTheLoop(providers, { topic: GAP_QUESTION });
    expect(branches).toHaveLength(1);
    await perform(run, branches[0] as StoredTask, providers);
    const followed = await roundOf(run);
    expect(followed.run.status).toBe('researching');
    const followUp = followed.tasks.find((task) => task.taskType === 'research.branch' && task.input?.round === 2);
    expect(followUp).toMatchObject({ attempt: 1, state: 'intended', input: { branchId: 'b-time', objective: 'Find the time budget of fast research.', queries: ['latency targets fast deep research'], queryPurposes: ['broad'], requiredQuestionIds: ['rq-time'], round: 2 } });

    // Another run is the same, but a client asked to finalize it before the round.
    const other = await plannedThroughTheLoop(providers, { topic: GAP_QUESTION });
    await perform(other.run, other.branches[0] as StoredTask, providers);
    await service.finalizeRun(OWNER, other.run.id);
    expect(await runOf(other.run.id)).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize' });
    const frozen = await roundOf(other.run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect(frozen.writes.filter((write) => write.startsWith('admit:') || write.startsWith('cancel:'))).toEqual([]);
    expect(frozen.tasks.filter((task) => task.input?.round === 2)).toEqual([]);
    expect((await service.loadRun(other.run.id)).ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });
    await service.cancelRun(OWNER, run.id);
    await service.cancelRun(OWNER, other.run.id);
  }, DATABASE);

  test('the loop stops the admission and freezes the dossier when the run is in synthesizing, also when its own stop condition did not fire', async () => {
    const providers = providersOf();
    const { run, branches } = await plannedThroughTheLoop(providers);
    // A worker started the first branch. The second ends, and its analysis states a follow-up query.
    await dispatch(run, (branches[0] as StoredTask).taskKey, 'research.branch');
    await service.startTask(run.id, (branches[0] as StoredTask).taskKey);
    await perform(run, branches[1] as StoredTask, providers);
    // The research of the run stops for a reason that is not a decision of the loop.
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const frozen = await roundOf(run);
    expect(frozen.decision).toEqual({ action: 'again' });
    expect(frozen.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    expect(frozen.tasks.filter((task) => task.input?.round === 2)).toEqual([]);
    // The branch that no worker started is cancelled. The branch that a worker started keeps its record, and the kernel
    // cancels its task in the queue after the commit.
    expect((await store.tasks.get(run.id, (branches[2] as StoredTask).taskKey))?.state).toBe('cancelled');
    expect(frozen.cancelled).toEqual([(branches[0] as StoredTask).taskKey]);
    expect((await store.tasks.get(run.id, (branches[0] as StoredTask).taskKey))?.state).toBe('running');
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('at the deadline the research stops with its reason while the plan is open: the plan admits no new attempt, and no branch starts', async () => {
    const providers = providersOf();
    const run = await newRun();
    const first = await roundOf(run);
    const plan = jobs(first.tasks, 'research.plan')[0] as StoredTask;
    expect((await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, providers)).ok).toBe(true);
    const deadlineAt = Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs;
    // Before the deadline, the round waits for the plan.
    expect((await roundOf(run, { now: deadlineAt - 1 })).decision).toEqual({ action: 'wait', deadlineAt: new Date(deadlineAt).toISOString() });
    // At the deadline, the research stops. Its reason is the deadline, also when the plan gave no answer. The plan that
    // no worker started is cancelled in the same transaction: no job of the research starts after the deadline.
    const ended = await roundOf(run, { now: deadlineAt });
    expect(ended.decision).toEqual({ action: 'again' });
    expect(ended.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    expect(jobs(ended.tasks, 'research.plan')).toHaveLength(1);
    expect(ended.writes).toEqual(['stopResearch', `cancel:${plan.taskKey}`]);
    expect((await store.tasks.get(run.id, plan.taskKey))?.state).toBe('cancelled');
    // The next round freezes the dossier. The plan ended, so the round cancels nothing, and it admits no task: the
    // plan admits no new attempt, and no branch starts.
    const frozen = await roundOf(ended.run);
    expect(frozen.cancelled).toEqual([]);
    expect(frozen.writes.filter((write) => write.startsWith('admit:') || write.startsWith('cancel:'))).toEqual([]);
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({
      stopReason: 'deadline',
      unresolved: [{ questionId: 'rq-answer', importance: 1, description: expect.stringContaining(TOPIC) }],
    });
    // The evidence of the speculative search is meaningful, so the run goes on with its report.
    const next = await roundOf(frozen.run);
    const { synthesisStartedAt } = await service.loadRun(run.id);
    expect(next.decision).toEqual({ action: 'wait', deadlineAt: new Date(synthesisDeadlineOf(run, synthesisStartedAt)).toISOString() });
    expect(jobs(next.tasks, 'research.plan')).toHaveLength(1);
    expect(jobs(next.tasks, 'research.synthesize').map((task) => task.state)).toEqual(['intended']);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the kernel of the coordinator cancels the task in the queue after the commit of the round that froze the dossier', async () => {
    const providers = providersOf();
    const run = await newRun();
    const first = await roundOf(run);
    const plan = jobs(first.tasks, 'research.plan')[0] as StoredTask;
    // A worker started the plan, and its call is in flight. The speculative search is still in its queue.
    await dispatch(run, plan.taskKey, 'research.plan');
    await service.startTask(run.id, plan.taskKey);
    const search = jobs(first.tasks, 'research.branch')[0] as StoredTask;
    const inQueue: StoredTask[] = [];
    // For each cancellation in a queue: `true` when the dossier was frozen at its commit.
    const afterFreeze: boolean[] = [];
    const taskKey = coordinatorTaskKey(run.id, 1);
    await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey, attempt: 1 });
    // The clock of the kernel is at the deadline of the research: its first round stops the research.
    const { handler, dispatched } = kernel(research, {
      cancel: async (task) => {
        inQueue.push(task);
        afterFreeze.push((await service.loadRun(run.id)).ledger?.dossier != null);
      },
      now: () => Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs,
    });

    expect(await handler({ runId: run.id, taskKey, attempt: 1 }, fakeContext())).toEqual({ kind: 'finished' });

    expect(dispatched).toEqual([]);

    // The kernel cancels each research task that did not end, also the one that no worker started. The round that
    // stopped the research cancelled the search that no worker started, and the kernel cancels its task in the queue
    // after the commit of that round. The plan is in flight: the kernel cancels its task after the commit of the round
    // that froze the dossier.
    expect(inQueue.map((task) => task.taskKey)).toEqual([search.taskKey, plan.taskKey]);
    expect(afterFreeze).toEqual([false, true]);
    // The search that no worker started is cancelled in its record and in its queue.
    expect(await store.tasks.get(run.id, search.taskKey)).toMatchObject({ state: 'cancelled' });
    // The plan is in flight. Its record stays as it is: the reconciler closes it.
    expect(await store.tasks.get(run.id, plan.taskKey)).toMatchObject({ state: 'running' });
    expect(await runOf(run.id)).toMatchObject({ status: 'failed', stopReason: 'deadline' });
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ stopReason: 'deadline' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

describe('the research loop of the coordinator: the evidence and the dossier', () => {
  test('the evidence of a branch that ended goes to the clients while another branch is still open, and material coverage closes the admission', async () => {
    const providers = providersOf();
    const { run, branches } = await plannedThroughTheLoop(providers);
    const before = claimCardsOf(await eventsOf(run.id)).length;
    // Two branches end through their jobs. Each material question has its support. The third is still open.
    for (const task of branches.slice(0, 2)) expect((await perform(run, task, providers)).ok).toBe(true);
    expect((await service.loadRun(run.id)).ledger?.pending).toBe(true);
    // A rating of the gaps is open. It has no evidence to add. A worker started the third branch.
    const rating = await store.tasks.admit({
      runId: run.id, taskType: 'research.plan', taskKey: 'rating-of-the-gaps', attempt: 1,
      input: { gapBatch: [{ id: 'rq-latency', version: 'missing' }], untilMs: Date.now() + 500 },
    });
    await dispatch(run, (branches[2] as StoredTask).taskKey, 'research.branch');
    await service.startTask(run.id, (branches[2] as StoredTask).taskKey);

    const third = await roundOf(run);
    expect(third.decision.action).toBe('wait');
    const events = await eventsOf(run.id);
    const cards = claimCardsOf(events);
    expect(cards.length).toBeGreaterThan(before);
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(ledger.pending).toBe(false);
    // The clients have each card of a claim of the ledger in its last version. The ledger ranks its cards, and the
    // events keep the order of the consolidations.
    const published = new Map(cards.map((card) => [card.id, card.version]));
    expect([...published].sort()).toEqual(claimCardsIn(ledger).map((card) => [card.id, card.version] as [string, number]).sort());
    expect(ledger.coverage.find((entry) => entry.requiredQuestionId === 'rq-cost-shares')?.state).toBe('covered');
    // The admission is closed: the round admits nothing, and the rating ends. The third branch is in a worker: its
    // searches are in flight, so it stays open, and the research goes on until it ends.
    expect(third.writes.filter((write) => write.startsWith('admit:') || write.startsWith('cancel:'))).toEqual(['cancel:rating-of-the-gaps']);
    expect((await store.tasks.get(run.id, (branches[2] as StoredTask).taskKey))?.state).toBe('running');
    expect(third.run.status).toBe('researching');
    // The next round has no new evidence: it makes no consolidation and it writes nothing.
    const observed = observedLoop();
    const fourth = await roundOf(third.run, { loop: observed.loop });
    expect(observed.notes()).toEqual([]);
    expect(fourth.writes).toEqual([]);
    // The third branch ends. No research task is open, so the research stops and the next round freezes the dossier.
    expect((await perform(run, branches[2] as StoredTask, providers)).ok).toBe(true);
    const fifth = await roundOf(fourth.run);
    expect(fifth.decision.action).toBe('again');
    expect(fifth.run).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
    expect(fifth.writes.filter((write) => write.startsWith('admit:') || write.startsWith('cancel:'))).toEqual([]);
    const frozen = await roundOf(fifth.run);
    expect(frozen.decision.action).toBe('again');
    const stopped = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(stopped.dossier).toMatchObject({
      stopReason: 'sufficient',
      coverage: expect.arrayContaining([expect.objectContaining({ requiredQuestionId: 'rq-counter', state: 'covered' })]),
    });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch task that no worker started is cancelled when each material question has its evidence, and the research stops in that round', async () => {
    const providers = providersOf();
    const { run, branches } = await plannedThroughTheLoop(providers);
    // Two branches end through their jobs. Each material question has its support.
    for (const task of branches.slice(0, 2)) expect((await perform(run, task, providers)).ok).toBe(true);
    // The third branch is in its queue. A follow-up of the first branch waits for the reconciler.
    const queued = branches[2] as StoredTask;
    await dispatch(run, queued.taskKey, 'research.branch');
    const waiting = await store.tasks.admit({
      runId: run.id, taskType: 'research.branch', taskKey: 'follow-up-that-waits', attempt: 1,
      input: { branchId: 'b-latency', objective: 'Find the latency.', queries: ['latency targets fast deep research'], queryPurposes: ['broad'], requiredQuestionIds: ['rq-latency'], gap: 'Which latency does fast research have?', critical: true, round: 2 },
    });
    expect([(await store.tasks.get(run.id, queued.taskKey))?.state, waiting.task.state]).toEqual(['queued', 'intended']);

    // Their searches can no longer change the coverage (spec.md §4.6: "Skip redundant or queued work when it can no
    // longer contribute"). No research task stays open, so the research stops in the same round.
    const third = await roundOf(run);
    expect(third.writes.filter((write) => write.startsWith('admit:') || write.startsWith('cancel:')).sort()).toEqual([`cancel:${queued.taskKey}`, 'cancel:follow-up-that-waits']);
    expect(third.decision.action).toBe('again');
    expect(third.run).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
    for (const taskKey of [queued.taskKey, waiting.task.taskKey]) {
      expect(await store.tasks.get(run.id, taskKey)).toMatchObject({ state: 'cancelled', startedAt: null });
    }
    // The next round freezes the dossier.
    const frozen = await roundOf(third.run);
    expect(frozen.decision.action).toBe('again');
    expect((await service.loadRun(run.id)).ledger?.dossier).toMatchObject({ stopReason: 'sufficient' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch that failed gets a new attempt while the other branches go on, and a branch that has no attempt left ends with them', async () => {
    const providers = providersOf();
    const { run, branches } = await plannedThroughTheLoop(providers);
    // The first branch fails for a reason that a new attempt can repair. The other two end through their jobs.
    await endAttempt(run, (branches[0] as StoredTask).taskKey, TIMED_OUT('search'));
    for (const task of branches.slice(1)) expect((await perform(run, task, providers)).ok).toBe(true);

    const third = await roundOf(run);
    const retries = third.tasks.filter((task) => task.taskType === 'research.branch' && task.attempt === 2);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ taskKey: jobTaskKey('research.branch', run.id, branches[0]?.input, 2), state: 'intended', input: branches[0]?.input });
    expect(third.run.status).toBe('researching');
    expect(claimCardsOf(await eventsOf(run.id)).length).toBeGreaterThan(0);

    // The new attempt and the one after it fail too. The research stops when no research work is open.
    for (const attempt of [2, 3]) {
      const open = (await tasksOf(run.id)).find((task) => task.taskType === 'research.branch' && task.input?.branchId === 'b-cost-shares' && task.attempt === attempt);
      await endAttempt(run, (open as StoredTask).taskKey, TIMED_OUT('search'));
      await roundOf(run);
    }
    const stopped = await roundOf(run);
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'budget' });
    expect(stopped.tasks.filter((task) => task.taskType === 'research.branch' && task.input?.branchId === 'b-cost-shares').map((task) => task.state)).toEqual(['failed', 'failed', 'failed']);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the freeze adds only the claims that arrived after the last consolidation, and each card of the run before the freeze is a card of the dossier', async () => {
    const providers = providersOf(LATE_FIXTURES);
    const { run, branches } = await plannedThroughTheLoop(providers, { topic: LATE_QUESTION });
    expect(branches.map((task) => task.input?.branchId)).toEqual(['b-early', 'b-late']);
    // The speculative search found no document, so the first cards are those of the claims of the first branch.
    expect((await eventsOf(run.id)).filter((event) => event.type === 'finding.upserted')).toEqual([]);
    expect((await perform(run, branches[0] as StoredTask, providers)).ok).toBe(true);
    await roundOf(run);
    const eventsBefore = await eventsOf(run.id);
    const cardsBefore = cardsOf(eventsBefore);
    const ledgerBefore = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    const claimsBefore = new Set(ledgerBefore.claims.map((claim) => claim.id));
    expect(ledgerBefore.pending).toBe(false);
    expect(cardsBefore.length).toBeGreaterThan(0);
    for (const card of cardsBefore) expect(card.summary).not.toContain('sprint review');

    // The second branch ends after the last consolidation. No round runs before the research stops.
    expect((await perform(run, branches[1] as StoredTask, providers)).ok).toBe(true);
    const late = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    // The claims of the late branch are candidates until a consolidation runs: none came before the freeze.
    expect(late.pending).toBe(true);
    expect(late.candidates.length).toBeGreaterThan(ledgerBefore.candidates.length);
    expect(late.claims).toHaveLength(claimsBefore.size);
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const frozen = await roundOf(run);
    expect(frozen.decision).toEqual({ action: 'again' });

    const eventsAfter = await eventsOf(run.id);
    const published = cardsOf(eventsAfter.slice(eventsBefore.length));
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(ledger.pending).toBe(false);
    const added = [...ledger.claims.map((claim) => claim.id)].filter((id) => !claimsBefore.has(id));
    // The freeze published the cards of the claims of the late branch. Each other card that it published again is a
    // card that the clients had: the freeze adds no card of a claim that was in the ledger before.
    expect(added.length).toBeGreaterThan(0);
    expect(published.length).toBeGreaterThan(0);
    for (const card of published) {
      const known = cardsBefore.some((earlier) => earlier.id === card.id);
      expect(known || card.claimIds.some((id) => added.includes(id))).toBe(true);
    }
    expect(published.map((card) => card.summary)).toContain(REVIEW_CLAIM.text);
    // Each card of the run before the freeze is still a card. Each claim of each card is a claim of the dossier, and
    // the dossier has no claim that came after the freeze.
    for (const card of cardsBefore) {
      const kept = ledger.cards.find((item) => item.id === card.id);
      expect(kept).toBeDefined();
      expect(kept?.version).toBeGreaterThanOrEqual(card.version);
    }
    const dossier = ledger.dossier as NonNullable<EvidenceLedger['dossier']>;
    const inDossier = new Set(dossier.claims.map((claim) => claim.id));
    for (const card of ledger.cards) for (const id of card.claimIds) expect(inDossier.has(id)).toBe(true);
    expect([...inDossier].sort()).toEqual([...ledger.claims.map((claim) => claim.id)].sort());
    // The result of a task that ends after the freeze changes neither the dossier nor its cards.
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a run whose research found no meaningful evidence fails with a reason for a user, and it writes no report', async () => {
    const providers = providersOf();
    const run = await newRun({ topic: INSUFFICIENT_QUESTION });
    const first = await roundOf(run);
    for (const task of first.tasks) await perform(run, task, providers);
    const second = await roundOf(run);
    expect(planBranches(second.tasks)).toHaveLength(1);
    for (const task of second.tasks.filter((item) => item.taskType === 'research.branch')) await perform(run, task, providers);

    // No limit stopped the research and the evidence answers nothing: the stop reason is `low_expected_value`.
    const stopped = await roundOf(run);
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'low_expected_value' });
    const frozen = await roundOf(stopped.run);
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(hasMeaningfulEvidence(ledger)).toBe(false);
    expect(ledger.sources.length).toBeGreaterThan(0);
    expect(ledger.dossier?.stopReason).toBe('sufficient');
    // The loop fails the run before any task of a report. The reason is a text for a user.
    const failed = await roundOf(frozen.run);
    expect(failed.decision).toEqual({ action: 'fail', reason: 'The research found no meaningful evidence, so there is no report.' });
    expect(failed.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    expect(failed.run.status).toBe('failed');
    const events = await eventsOf(run.id);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.noEvidence });
    expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);
    expect((await service.loadRun(run.id))).toMatchObject({ draft: null, report: null });
    expectUserReason(terminalEventOf(events).reason);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a run whose dossier has no meaningful evidence fails with a reason that states the limit that stopped its research', async () => {
    // The deadline of the research ended before the first round of the run: the run waited in the queue for longer
    // than its deadline. The round admits no work of the research.
    const late = await newRun();
    const deadlineAt = Date.parse(late.createdAt) + late.configuration.limits.researchDeadlineMs;
    const started = await roundOf(late, { now: deadlineAt });
    expect(started.decision).toEqual({ action: 'again' });
    expect(started.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    expect(started.tasks.filter((task) => task.taskType !== COORDINATOR_QUEUE)).toEqual([]);
    expect(started.writes).toEqual(['advanceRun', 'stopResearch']);

    // The budget of the run refused the plan. The deterministic plan needs no model, and no branch recorded evidence.
    const refused = await newRun();
    const first = await roundOf(refused);
    await endAttempt(refused, planKeyOf(refused, 1), REFUSED_BY_BUDGET);
    await endAttempt(refused, (jobs(first.tasks, 'research.branch')[0] as StoredTask).taskKey, APPLIED);
    const second = await roundOf(refused);
    for (const task of planBranches(second.tasks)) await endAttempt(refused, task.taskKey, APPLIED);
    const third = await roundOf(refused);
    expect(third.run).toMatchObject({ status: 'synthesizing', stopReason: 'budget' });

    const cases: readonly [ResearchRun, DossierStopReason, string][] = [
      [started.run, 'deadline', TERMINAL_REASONS.researchDeadline],
      [third.run, 'budget', TERMINAL_REASONS.researchBudget],
    ];
    for (const [stopped, stopReason, reason] of cases) {
      const frozen = await roundOf(stopped);
      expect(frozen.decision).toEqual({ action: 'again' });
      const ledger = (await service.loadRun(stopped.id)).ledger as EvidenceLedger;
      expect(hasMeaningfulEvidence(ledger)).toBe(false);
      expect(ledger.dossier?.stopReason).toBe(stopReason);
      // The loop fails the run before any work of a report. The limit that stopped the research is the cause, so the
      // reason of the end states that limit.
      const failed = await roundOf(frozen.run);
      expect(failed.decision).toEqual({ action: 'fail', reason });
      expect(failed.writes.filter((write) => write.startsWith('admit:') || write.startsWith('cancel:'))).toEqual([]);
      // The limit stopped the research, and the run keeps that stop reason: the decision names no limit of a report.
      expect(failed.run).toMatchObject({ status: 'failed', stopReason });
      const events = await eventsOf(stopped.id);
      expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason });
      expectUserReason(terminalEventOf(events).reason);
      expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);
      expect(await service.loadRun(stopped.id)).toMatchObject({ draft: null, report: null });
    }
    // Each reason states its limit, and each differs from the reason of a run that no limit stopped.
    expect(TERMINAL_REASONS.researchDeadline).toMatch(/time limit of the research/);
    expect(TERMINAL_REASONS.researchBudget).toMatch(/limit on work or on spend/);
    for (const reason of [TERMINAL_REASONS.researchDeadline, TERMINAL_REASONS.researchBudget]) expect(reason).not.toBe(TERMINAL_REASONS.noEvidence);
    await service.cancelRun(OWNER, late.id);
    await service.cancelRun(OWNER, refused.id);
  }, DATABASE);

  test('a run whose research tasks each failed on a call that a provider did not complete fails with a reason that states the providers', async () => {
    // The provider of the research model refused the plan and the search of the question. The plan that failed gives
    // way to the deterministic plan.
    const rejected = await newRun();
    const first = await roundOf(rejected);
    await endAttempt(rejected, planKeyOf(rejected, 1), REJECTED);
    await endAttempt(rejected, (jobs(first.tasks, 'research.branch')[0] as StoredTask).taskKey, REJECTED);
    const second = await roundOf(rejected);
    const branches = planBranches(second.tasks);
    expect(branches.length).toBeGreaterThan(0);
    // The provider refuses the extraction of claims of each branch of the plan.
    for (const task of branches) await endAttempt(rejected, task.taskKey, REJECTED);
    // No limit stopped the research, so the stop reason says that more evidence has a low expected value.
    const stopped = await roundOf(rejected);
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'low_expected_value' });
    const frozen = await roundOf(stopped.run);
    const ledger = (await service.loadRun(rejected.id)).ledger as EvidenceLedger;
    expect(hasMeaningfulEvidence(ledger)).toBe(false);
    // No task of the research ended well. The providers are the cause, so the reason names them and not the evidence.
    const failed = await roundOf(frozen.run);
    expect(failed.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.researchProvider });
    expect(failed.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    expect(failed.run).toMatchObject({ status: 'failed', stopReason: 'low_expected_value' });
    const events = await eventsOf(rejected.id);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.researchProvider });
    expectUserReason(terminalEventOf(events).reason);
    expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);
    expect(await service.loadRun(rejected.id)).toMatchObject({ draft: null, report: null });
    await service.cancelRun(OWNER, rejected.id);
    // The reason states the providers, and it differs from the reason of a run whose evidence was not sufficient.
    expect(TERMINAL_REASONS.researchProvider).toMatch(/provider/);
    expect(TERMINAL_REASONS.researchProvider).not.toBe(TERMINAL_REASONS.noEvidence);
  }, DATABASE);

  test('a run that no limit stopped keeps the reason of the evidence when a task of its research ended well, or when the service itself failed', async () => {
    // One branch of the plan ends well, so its calls to the providers completed. The evidence is then the cause.
    const mixed = await newRun();
    const firstOfMixed = await roundOf(mixed);
    await endAttempt(mixed, planKeyOf(mixed, 1), REJECTED);
    await endAttempt(mixed, (jobs(firstOfMixed.tasks, 'research.branch')[0] as StoredTask).taskKey, REJECTED);
    const secondOfMixed = await roundOf(mixed);
    const someApplied = planBranches(secondOfMixed.tasks);
    for (const [index, task] of someApplied.entries()) await endAttempt(mixed, task.taskKey, index === 0 ? APPLIED : REJECTED);
    const stoppedMixed = await roundOf(mixed);
    expect(stoppedMixed.run).toMatchObject({ status: 'synthesizing', stopReason: 'low_expected_value' });
    expect((await roundOf((await roundOf(stoppedMixed.run)).run)).decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.noEvidence });
    await service.cancelRun(OWNER, mixed.id);

    // Each task of the research failed in the service itself. No provider is the cause, so the reason names no provider.
    const broken = await newRun();
    const firstOfBroken = await roundOf(broken);
    await endAttempt(broken, planKeyOf(broken, 1), SERVICE_FAILURE);
    await endAttempt(broken, (jobs(firstOfBroken.tasks, 'research.branch')[0] as StoredTask).taskKey, SERVICE_FAILURE);
    const secondOfBroken = await roundOf(broken);
    for (const task of planBranches(secondOfBroken.tasks)) await endAttempt(broken, task.taskKey, SERVICE_FAILURE);
    const stoppedBroken = await roundOf(broken);
    expect(stoppedBroken.run).toMatchObject({ status: 'synthesizing', stopReason: 'low_expected_value' });
    expect((await roundOf((await roundOf(stoppedBroken.run)).run)).decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.noEvidence });
    await service.cancelRun(OWNER, broken.id);
  }, DATABASE);

  test('a limit that stopped the research is the cause of the failure also when each task of the research failed on a call to a provider', async () => {
    // The provider refused the plan and the search of the question, and the deadline of the research then ended.
    const late = await newRun();
    const first = await roundOf(late);
    await endAttempt(late, planKeyOf(late, 1), REJECTED);
    await endAttempt(late, (jobs(first.tasks, 'research.branch')[0] as StoredTask).taskKey, REJECTED);
    const deadlineAt = Date.parse(late.createdAt) + late.configuration.limits.researchDeadlineMs;
    const stopped = await roundOf(late, { now: deadlineAt });
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    const frozen = await roundOf(stopped.run);
    expect((await roundOf(frozen.run)).decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.researchDeadline });
    await service.cancelRun(OWNER, late.id);
  }, DATABASE);

  test('the reason of a run without evidence states the providers for each code of a call that its provider did not complete, and the evidence for each other end', () => {
    const recordOf = (taskType: string, state: string, error: Record<string, unknown> | null = null, input: Record<string, unknown> = {}): StoredTask =>
      ({ taskType, state, error, input, attempt: 1 }) as unknown as StoredTask;
    for (const code of ['provider_rejected', 'authentication_failed', 'rate_limited', 'provider_unavailable', 'timeout', 'invalid_response']) {
      const refused = recordOf('research.branch', 'failed', { code, provider: 'fixture', operation: 'search', sent: true, retryable: false });
      expect(noEvidenceReasonOf('low_expected_value', [recordOf('research.plan', 'failed', { code, sent: true }), refused]), code).toBe(TERMINAL_REASONS.researchProvider);
      // A limit that stopped the research stays the cause, also when each call failed at its provider.
      expect(noEvidenceReasonOf('deadline', [refused]), code).toBe(TERMINAL_REASONS.researchDeadline);
      expect(noEvidenceReasonOf('budget', [refused]), code).toBe(TERMINAL_REASONS.researchBudget);
    }
    // A refusal of the budget and a failure in the service name no provider.
    for (const code of ['budget', 'internal_error', 'adapter_error', 'cancelled', 'ledger_unavailable', 'invalid_input', 'invalid_state']) {
      expect(noEvidenceReasonOf('low_expected_value', [recordOf('research.branch', 'failed', { code })]), code).toBe(TERMINAL_REASONS.noEvidence);
    }
    const refused = recordOf('research.branch', 'failed', { code: 'provider_rejected' });
    // No task, a task that no worker started, a task that ended well, or no task of the research: the evidence is the cause.
    for (const tasks of [
      [],
      [recordOf('research.plan', 'cancelled')],
      [refused, recordOf('research.branch', 'succeeded', null, { outcome: 'applied' })],
      [refused, recordOf('research.branch', 'cancelled')],
      [recordOf('research.plan', 'failed', { code: 'provider_rejected' }, { gapBatch: [] }), recordOf('research.plan', 'succeeded', null, { verification: {} })],
    ]) {
      expect(noEvidenceReasonOf('low_expected_value', tasks), JSON.stringify(tasks)).toBe(TERMINAL_REASONS.noEvidence);
    }
    // A record of a rating is not a task of the research, so its end changes nothing.
    expect(noEvidenceReasonOf('low_expected_value', [refused, recordOf('research.plan', 'succeeded', null, { gapBatch: [] })])).toBe(TERMINAL_REASONS.researchProvider);
  });
});

/** The payload of an event of a run, without the identifier of the run, the sequence and the time. */
function payloadOf(event: RunEvent): RunEventPayload {
  const copy = { ...event } as Partial<RunEvent> & RunEventPayload;
  delete copy.runId;
  delete copy.seq;
  delete copy.createdAt;
  return copy as RunEventPayload;
}

type FindingEvent = Extract<RunEvent, { type: 'finding.upserted' }>;

const findingEvents = (events: readonly RunEvent[]): FindingEvent[] => events.filter((event): event is FindingEvent => event.type === 'finding.upserted');

/** The phases that the events of a run state, in their order. The loop publishes a phase when it changes. */
const phasesOf = (events: readonly RunEvent[]): string[] => events.flatMap((event) => (event.type === 'run.phase' ? [event.phase] : []));

/** How many tasks of each type a run has. */
function taskCountsOf(tasks: readonly StoredTask[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const task of tasks) counts[task.taskType] = (counts[task.taskType] ?? 0) + 1;
  return counts;
}

/** `true` when a run has a dossier. */
const frozen = async (runId: string): Promise<boolean> => (await service.loadRun(runId)).ledger?.dossier != null;

interface SentCall {
  readonly request: TextRequest;
  readonly context: CallContext;
}

/** A text model of a test, in place of the adapter of a provider. It notes each call with its context. */
interface ScriptedModel extends TextModel {
  readonly calls: readonly SentCall[];
}

interface ModelScript {
  /** The pieces of one draft. The model streams one piece at a time. */
  readonly pieces?: readonly string[];
  /** The stream of one call, in place of `pieces`. */
  readonly stream?: (call: SentCall) => AsyncGenerator<string>;
}

/** A model on the provider and the model that the configuration of the worker names. It makes no call to a network. */
function scriptedModel(script: ModelScript, selection: { provider?: string; model?: string } = {}): ScriptedModel {
  const calls: SentCall[] = [];
  const model: ScriptedModel = {
    provider: selection.provider ?? WRITER.provider,
    model: selection.model ?? WRITER.model,
    calls,
    async *streamText(request: TextRequest, context: CallContext): AsyncGenerator<string, void, void> {
      const call = { request, context };
      calls.push(call);
      if (script.stream !== undefined) {
        yield* script.stream(call);
        return;
      }
      for (const piece of script.pieces ?? []) yield piece;
    },
  };
  return model;
}

/** A question with a plan of many branches. Each query names two keywords of the fixture documents, so each search finds a source. */
const CROWD_QUESTION = 'How do the shares of retrieval, decisions and synthesis in the cost of a research run change with the model and the providers?';
const CROWD_KEYWORDS = ['research', 'cost', 'economics', 'retrieval', 'search', 'extraction', 'budget', 'spend', 'model', 'tokens', 'deep', 'providers'];

/** The first `count` pairs of two different keywords. */
function keywordPairs(count: number): string[] {
  const pairs: string[] = [];
  for (let first = 0; first < CROWD_KEYWORDS.length && pairs.length < count; first += 1) {
    for (let second = first + 1; second < CROWD_KEYWORDS.length && pairs.length < count; second += 1) pairs.push(`${CROWD_KEYWORDS[first]} ${CROWD_KEYWORDS[second]}`);
  }
  return pairs;
}

/** A set of fixtures with a plan of `branchCount` branches of `perBranch` queries. The analysis of each branch states no follow-up query. */
function crowdFixtures(branchCount: number, perBranch: number): FixtureSetInput {
  const queries = keywordPairs(branchCount * perBranch);
  const indexes = range(0, branchCount - 1);
  return {
    ...DEFAULT_FIXTURE_SET,
    name: 'coordinator-test-with-a-crowd-of-writers',
    cases: [
      ...DEFAULT_FIXTURE_SET.cases,
      {
        id: 'crowded',
        kind: 'answerable',
        question: CROWD_QUESTION,
        plan: {
          question: CROWD_QUESTION,
          requiredQuestions: indexes.map((index) => ({ id: `rq-${index}`, text: `Question ${index} of the plan of the crowded run`, importance: 0.5 })),
          branches: indexes.map((index) => ({
            id: `b-${index}`,
            objective: `Find the facts of part ${index} of the cost of a research run.`,
            requiredQuestionIds: [`rq-${index}`],
            queries: queries.slice(index * perBranch, (index + 1) * perBranch),
          })),
        },
        analyses: indexes.map((index) => ({ branchId: `b-${index}`, followUpQueries: [], notes: 'No follow-up query is necessary.' })),
        claims: caseOf('answerable').claims,
        classifications: caseOf('answerable').classifications,
        judgments: caseOf('answerable').judgments,
        scores: caseOf('answerable').scores,
      },
    ],
  };
}

describe('the research loop of the coordinator: through the entry of the worker', () => {
  test('fixture research exhausts spend across branches and keeps the finalization reserve', async () => {
    const worker = await startInProcess({ providers: { fixtures: WIDE_FIXTURES } });
    const { id } = await worker.operations.createRun(OWNER, requestOf({
      topic: WIDE_QUESTION,
      harness: { type: 'massively_parallel', maxCostUsd: 0.066 },
    }));
    const ended = await waitTerminal(id);
    expect(ended.stopReason).toBe('budget');
    const snapshot = await worker.operations.getRun(OWNER, id);
    expect(snapshot.limits.maxCostUsd).toBe(0.066);
    expect(snapshot.usage.reportedCostUsd).toBeGreaterThan(0);
    expect(snapshot.usage.estimatedCostUsd).toBeLessThanOrEqual(0.01);
    const branches = jobs(await tasksOf(id), 'research.branch');
    expect(branches.some((task) => Number(task.result?.refusedByBudget) > 0)).toBe(true);
    for (const branch of branches) {
      if (Number(branch.result?.refusedByBudget) > 0) {
        expect(Number(branch.result?.skipped)).toBeGreaterThanOrEqual(Number(branch.result?.refusedByBudget));
      }
    }
  }, SLOW);

  test('a run of the fixture mode goes from its creation to its report through the loop of the worker', async () => {
    const worker = await startInProcess();
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);

    // No writer wrote the report: the fixture mode writes the fallback report. The status agrees with it.
    expect(ended.status).toBe('partial');
    const events = await eventsOf(created.id);
    const terminal = terminalEventOf(events);
    expect(payloadOf(terminal)).toEqual({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because a report writer did not write it.' });
    expectUserReason(terminal.reason);
    // `report.completed` comes before `run.terminal`, and no event follows the end of the run.
    const completed = events.filter((event) => event.type === 'report.completed')[0];
    expect(events.at(-2)).toBe(completed);
    expect(payloadOf(completed as RunEvent)).toEqual({ type: 'report.completed', artifactId: expect.any(String), version: 1, revised: false, verificationStatus: 'verified' });
    const { draft, report, ledger } = await service.loadRun(created.id);
    expect(ended.stopReason).toBe('sufficient');
    expect(Date.parse(ledger?.dossier?.frozenAt ?? '')).toBeLessThan(Date.parse(ended.createdAt) + ended.configuration.limits.researchDeadlineMs);
    expect(draft).toMatchObject({ origin: 'fallback', completion: 'complete', version: 1 });
    expect(report).toMatchObject({ id: (completed as Extract<RunEvent, { type: 'report.completed' }>).artifactId, version: 1, verificationStatus: 'verified' });
    // The run did the work of the loop: one plan, one speculative search, the branches of the plan, one draft and its verification.
    const tasks = await tasksOf(created.id);
    const others = tasks.filter((task) => task.taskType !== COORDINATOR_QUEUE);
    expect(taskCountsOf(others)).toEqual({ 'research.plan': 1, 'research.branch': 4, 'research.synthesize': 1, 'research.verify': 1 });
    expect(others.every((task) => task.state === 'succeeded')).toBe(true);
    expect(jobs(others, 'research.branch').filter((task) => task.input?.speculative === true)).toHaveLength(1);
    expect(jobs(tasks, COORDINATOR_QUEUE).at(-1)).toMatchObject({ state: 'succeeded', result: { kind: 'finished' } });
    // The clients read each change of the phase and each change of the counts.
    expect(phasesOf(events)).toEqual(['discovering', 'investigating', 'checking', 'writing']);
    const discovering = events.findIndex((event) => event.type === 'run.phase' && event.phase === 'discovering');
    expect(events[discovering + 1]).toMatchObject({ type: 'run.stats', activeBranches: 1, sourcesExamined: 0, findings: 0 });
    const checking = events.findIndex((event) => event.type === 'run.phase' && event.phase === 'checking');
    expect(events[checking + 1]).toMatchObject({ type: 'run.stats', activeBranches: 0, sourcesExamined: ledger?.sources.length, findings: claimCardsIn(ledger as EvidenceLedger).length });
    // Each attempt of the run succeeded, and none is the call of a writer: the fixture mode has no text model.
    const attempts = await attemptsOf(created.id);
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.every((attempt) => attempt.status === 'succeeded')).toBe(true);
    expect(attempts.some((attempt) => attempt.operation === 'synthesize')).toBe(false);
    for (const operation of ['plan', 'search', 'extract_claims', 'analyze']) expect(attempts.some((attempt) => attempt.operation === operation)).toBe(true);
    // The snapshot that the use case returns agrees with the event of the end.
    expect(await worker.operations.getRun(OWNER, created.id)).toMatchObject({ id: created.id, status: 'partial' });
    expect((await worker.operations.getReport(OWNER, created.id))?.id).toBe(report?.id);
  }, SLOW);

  test('the count of the sources that a run examined counts a page once when two captures of it have two excerpts', async () => {
    const worker = await startInProcess();
    const policy = worker.providers.retrieval;
    let again = true;
    (worker.providers as { retrieval: typeof policy }).retrieval = {
      ...policy,
      retrieve: async (request, context) => {
        const outcome = await policy.retrieve(request, context);
        // One answer of a search states the first page of its results a second time, with another excerpt.
        if (!again || outcome.results.length === 0) return outcome;
        again = false;
        const first = outcome.results[0] as RetrievedResult;
        const snippet = `${first.snippet}\n\nThe same page states more in a later excerpt of the search.`;
        return { ...outcome, results: [first, { ...first, snippet, contentHash: contentHashOf(snippet), rank: first.rank + 1 }] };
      },
    };
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    expect(ended.status).toBe('partial');

    // The ledger keeps the two captures of the page, because their content differs. The reader sees one source.
    const { ledger } = await service.loadRun(created.id);
    const pages = new Set((ledger?.sources ?? []).map((source) => source.canonicalUrl)).size;
    expect((ledger?.sources ?? []).length).toBe(pages + 1);
    const events = await eventsOf(created.id);
    const counts = events.filter((event) => event.type === 'run.stats').map((event) => event.sourcesExamined as number);
    // No count of the run states the two captures as two sources.
    expect(counts.every((count) => count <= pages)).toBe(true);
    // The research ended. The count that the phase `checking` publishes, and the last count of the run, state each page
    // of the ledger.
    const checking = events.findIndex((event) => event.type === 'run.phase' && event.phase === 'checking');
    expect(events[checking + 1]).toMatchObject({ type: 'run.stats', sourcesExamined: pages });
    expect(events.filter((event) => event.type === 'run.stats').at(-1)).toMatchObject({ sourcesExamined: pages });
    // The usage of the run counts the same pages.
    expect((await worker.operations.getRun(OWNER, created.id)).usage.sources).toBe(pages);
  }, SLOW);

  test('a run whose research finds no meaningful evidence fails: the stop reason is `low_expected_value`, and the reason is a text for a user', async () => {
    const worker = await startInProcess();
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: INSUFFICIENT_QUESTION }));
    const ended = await waitTerminal(created.id);

    expect(ended).toMatchObject({ status: 'failed', stopReason: 'low_expected_value' });
    expect(await worker.operations.getRun(OWNER, created.id)).toMatchObject({ id: created.id, status: 'failed', stopReason: 'low_expected_value' });
    const events = await eventsOf(created.id);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.noEvidence });
    expectUserReason(terminalEventOf(events).reason);
    // The loop fails the run before any work of a report: no draft, no report and no event of a report.
    expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);
    expect(await service.loadRun(created.id)).toMatchObject({ draft: null, report: null });
    expect(await worker.operations.getReport(OWNER, created.id)).toBeNull();
    const tasks = await tasksOf(created.id);
    expect(tasks.some((task) => task.taskType === 'research.synthesize' || task.taskType === 'research.verify')).toBe(false);
    expect(phasesOf(events)).toEqual(['discovering', 'investigating', 'checking']);
  }, SLOW);

  test('a run whose research model refuses each of its calls fails with a reason that states the providers, through the jobs of the worker', async () => {
    const worker = await startInProcess();
    // The provider of the research model refuses each call with a 4xx status, as an account without payment gets 402.
    const model = worker.providers.research;
    const refusal = (operation: string): ProviderError =>
      new ProviderError('provider_rejected', { provider: 'fixture', operation, sent: true, message: 'The provider answered 402 Payment Required.' });
    (worker.providers as { research: WorkerProviders['research'] }).research = {
      ...model,
      plan: async () => {
        throw refusal('plan');
      },
      extract: async () => {
        throw refusal('extract_claims');
      },
      analyze: async () => {
        throw refusal('analyze');
      },
    };
    const created = await worker.operations.createRun(CLIENT, requestOf());
    try {
      const ended = await waitTerminal(created.id);
      // No limit stopped the research: no work of the research stayed open. Each task of the plan and of the branches
      // ended at the refusal of the provider.
      expect(ended).toMatchObject({ status: 'failed', stopReason: 'low_expected_value' });
      const research = (await tasksOf(created.id)).filter((task) => task.taskType === 'research.plan' || task.taskType === 'research.branch');
      expect(research.length).toBeGreaterThan(1);
      for (const task of research) expect(task).toMatchObject({ state: 'failed', error: { code: 'provider_rejected', provider: 'fixture', sent: true, retryable: false } });
      // The reason of the end states the providers and not the evidence. The snapshot states the cause in its stop reason alone.
      const { run, last } = await clientReads(apiOf(worker), created.id);
      expect(run).toMatchObject({ id: created.id, status: 'failed', stopReason: 'low_expected_value' });
      expect(last).toEqual({ type: 'run.terminal', payload: { status: 'failed', reason: TERMINAL_REASONS.researchProvider } });
      expectUserReason(last.payload.reason as string);
      expect(await worker.operations.getReport(CLIENT, created.id)).toBeNull();
    } finally {
      if (!isTerminalStatus((await runOf(created.id)).status)) await worker.operations.cancelRun(CLIENT, created.id);
    }
  }, SLOW);

  test('a run that a worker starts after its research deadline fails with the stop reason `deadline`: the snapshot of the API and the event of the end state the time limit', async () => {
    // No worker runs. The service without scheduling makes the run, so the run waits in the queue. The deadline of the
    // research counts from the creation of the run: it ends before a worker gives the run its coordinator.
    const { id } = await service.createRun(CLIENT, requestOf({ harness: { type: 'massively_parallel', researchDeadlineMs: 3_000 } }));
    const created = await runOf(id);
    expect(created.status).toBe('queued');
    expect(await tasksOf(id)).toEqual([]);
    const deadlineAt = Date.parse(created.createdAt) + created.configuration.limits.researchDeadlineMs;
    await sleep(deadlineAt + 250 - Date.now());
    expect(Date.now()).toBeGreaterThan(deadlineAt);

    const worker = await startInProcess();
    try {
      const ended = await waitTerminal(id);
      // The first round of the run came after the deadline of its research. The research stopped at once: the run has
      // its record of the coordinator and nothing else, and no provider got a call. The dossier has no evidence.
      expect(ended).toMatchObject({ id, status: 'failed', stopReason: 'deadline' });
      expect((await tasksOf(id)).map((task) => task.taskType)).toEqual([COORDINATOR_QUEUE]);
      expect(await attemptsOf(id)).toEqual([]);
      const { ledger, draft, report } = await worker.operations.loadRun(id);
      expect(ledger?.sources).toEqual([]);
      expect(ledger?.claims).toEqual([]);
      expect(hasMeaningfulEvidence(ledger as EvidenceLedger)).toBe(false);
      expect(ledger?.dossier).toMatchObject({ stopReason: 'deadline' });
      expect([draft, report]).toEqual([null, null]);
      // The event of the end states the limit that stopped the research, and no event of a report comes.
      const events = await eventsOf(id);
      expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.researchDeadline });
      expectUserReason(terminalEventOf(events).reason);
      expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);

      // The client reads the snapshot of the run and the last event of its log. The snapshot states the cause in its
      // stop reason, and the event states the time limit of the research.
      const { run, last } = await clientReads(apiOf(worker), id);
      expect(run).toMatchObject({ id, status: 'failed', stopReason: 'deadline' });
      expect(Object.keys(run).filter((key) => /reason|error|cause/i.test(key))).toEqual(['stopReason']);
      expect(last).toEqual({ type: 'run.terminal', payload: { status: 'failed', reason: TERMINAL_REASONS.researchDeadline } });
      expectUserReason(last.payload.reason as string);
    } finally {
      if (!isTerminalStatus((await runOf(id)).status)) await worker.operations.cancelRun(CLIENT, id);
    }
  }, SLOW);

  test('a research that the spend limit stops before it has evidence fails the run with the stop reason `budget`: the snapshot of the API and the event of the end state the limit', async () => {
    // The limit of the spend is the least that a quick run accepts. No search of the run finds a source, and the plan
    // states more searches than the research of the run can pay: the ledger refuses a search that does not fit.
    const worker = await startInProcess({ providers: { fixtures: NOTHING_FIXTURES } });
    const { id } = await worker.operations.createRun(CLIENT, requestOf({
      topic: NOTHING_QUESTION,
      harness: { type: 'massively_parallel', maxCostUsd: 0.066 },
    }));
    try {
      const ended = await waitTerminal(id);
      expect(ended).toMatchObject({ id, status: 'failed', stopReason: 'budget' });
      const { ledger, draft, report } = await worker.operations.loadRun(id);
      // The limit stopped the research before it had evidence: the run has no source and no claim.
      expect(ledger?.sources).toEqual([]);
      expect(ledger?.claims).toEqual([]);
      expect(hasMeaningfulEvidence(ledger as EvidenceLedger)).toBe(false);
      expect(ledger?.dossier).toMatchObject({ stopReason: 'budget' });
      expect([draft, report]).toEqual([null, null]);
      // The research made work: branches of the plan got their task. The limit refused part of that work.
      const tasks = await tasksOf(id);
      const branches = jobs(tasks, 'research.branch');
      const opened = branches.filter((task) => task.input?.speculative !== true);
      expect(opened.length).toBeGreaterThan(0);
      expect(NOTHING_PLAN_BRANCHES.map((branch) => branch.id)).toEqual(expect.arrayContaining(opened.map((task) => String(task.input?.branchId))));
      expect(branches.some((task) => task.error?.code === 'budget' || task.result?.outcome === 'budget' || Number(task.result?.refusedByBudget) > 0)).toBe(true);
      expect(tasks.some((task) => task.taskType === 'research.synthesize' || task.taskType === 'research.verify')).toBe(false);
      // The event of the end states the limit that stopped the research, and no event of a report comes.
      const events = await eventsOf(id);
      expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.researchBudget });
      expectUserReason(terminalEventOf(events).reason);
      expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);

      // The client reads the snapshot of the run and the last event of its log. The snapshot states the cause in its
      // stop reason, and the event states a limit on work or on spend.
      const { run, last } = await clientReads(apiOf(worker), id);
      expect(run).toMatchObject({ id, status: 'failed', stopReason: 'budget' });
      expect(Object.keys(run).filter((key) => /reason|error|cause/i.test(key))).toEqual(['stopReason']);
      expect(last).toEqual({ type: 'run.terminal', payload: { status: 'failed', reason: TERMINAL_REASONS.researchBudget } });
      expectUserReason(last.payload.reason as string);
    } finally {
      if (!isTerminalStatus((await runOf(id)).status)) await worker.operations.cancelRun(CLIENT, id);
    }
  }, SLOW);

  test('a draft that gives no report ends the run failed with a reason for a user: the verification gives up, and no event of a report comes', async () => {
    const worker = await startInProcess();
    // The report domain builds no artifact for a draft in three cases: it cites no source, a citation resolves to no
    // captured source, or a section has no text. The service then refuses with `report_refused`, and a job does not
    // retry that code. The fixture dossier gives none of the three cases, so the operation stands in for them.
    let calls = 0;
    (worker.operations as { verifyReport: ResearchOperations['verifyReport'] }).verifyReport = async () => {
      calls += 1;
      throw new ServiceError('report_refused', 'The draft of the report cites no captured source.', { path: 'no_citations' });
    };
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);

    // The research ended well, and the draft is there. The report is not, so the run fails.
    expect(ended).toMatchObject({ status: 'failed' });
    expect(await service.loadRun(created.id)).toMatchObject({ draft: { origin: 'fallback', version: 1 }, report: null });
    // One attempt of the verification: its refusal is not an error that a job retries.
    expect(calls).toBe(1);
    const tasks = await tasksOf(created.id);
    expect(jobs(tasks, 'research.synthesize').map((task) => task.state)).toEqual(['succeeded']);
    expect(jobs(tasks, 'research.verify')).toMatchObject([{ state: 'failed', attempt: 1, error: { code: 'report_refused', path: 'no_citations', retryable: false } }]);
    expect(jobs(tasks, COORDINATOR_QUEUE).at(-1)).toMatchObject({ state: 'succeeded', result: { kind: 'finished' } });
    // No event of a report comes, and the reason of the end is a text for a user.
    const events = await eventsOf(created.id);
    expect(events.filter((event) => event.type.startsWith('report'))).toEqual([]);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.notVerified });
    expectUserReason(terminalEventOf(events).reason);
    expect(await worker.operations.getReport(OWNER, created.id)).toBeNull();
  }, SLOW);

  test('the assumptions of the plan of an ambiguous question go to the clients in a round of the research', async () => {
    const observed = observedLoop();
    const worker = await startInProcess({ loop: observed.loop });
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: AMBIGUOUS_QUESTION }));
    await waitTerminal(created.id);

    const events = await eventsOf(created.id);
    const at = events.findIndex((event) => event.type === 'finding.upserted' && event.finding.id === 'assumption-asm-language');
    expect(at).toBeGreaterThan(-1);
    const assumption = events[at];
    expect(assumption).toMatchObject({
      type: 'finding.upserted',
      finding: { id: 'assumption-asm-language', version: 1, claimIds: [], status: 'open', summary: 'The question is about the Python programming language, which is the most common reading.' },
    });
    // The consolidation that published the card ran while the status was `researching`.
    const note = observed.notes().find((item) => item.before < (assumption?.seq ?? 0) && (assumption?.seq ?? 0) <= item.after);
    expect(note).toMatchObject({ status: 'researching' });
    expect((await service.loadRun(created.id)).ledger?.plan?.assumptions).toEqual([{ id: 'asm-language', text: 'The question is about the Python programming language, which is the most common reading.' }]);
  }, SLOW);

  test('a plan that gives no answer gives way to the deterministic plan after its attempts, and the run goes on', async () => {
    const worker = await startInProcess({ providers: { fixtures: STALLED_FIXTURES }, settings: { callBudgetMs: 300 } });
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: STALL_QUESTION }));
    const ended = await waitTerminal(created.id);

    // The coordinator owns each new attempt: three attempts ended at the deadline of their call.
    const plans = jobs(await tasksOf(created.id), 'research.plan');
    expect(plans.map((plan) => plan.attempt)).toEqual([1, 2, 3]);
    for (const plan of plans) expect(plan).toMatchObject({ state: 'failed', error: { code: 'timeout', provider: 'fixture', operation: 'plan', sent: true, retryable: true } });
    const ledger = (await service.loadRun(created.id)).ledger as EvidenceLedger;
    expect(ledger.plan?.requiredQuestions).toEqual([{ id: 'rq-answer', text: STALL_QUESTION, importance: 1 }]);
    expect(ledger.plan?.assumptions).toEqual([{ id: 'asm-literal-reading', text: 'The research reads the question as it is written and takes its most common meaning.' }]);
    // The clients got the assumption, and the run needed no clarification.
    expect((await eventsOf(created.id)).some((event) => event.type === 'finding.upserted' && event.finding.id === 'assumption-asm-literal-reading')).toBe(true);
    expect(ended.status).toBe('partial');
  }, SLOW);

  test('the cards of a consolidation commit with the ledger of its round, and no two consolidations run at the same time', async () => {
    const reached = gate();
    const release = gate();
    const observed = observedLoop({ hold: { reached, release } });
    const name = 't023-open-round';
    const worker = await startInProcess({ loop: observed.loop, applicationName: name });
    // The plan of the run gives no answer until the test opens its gate. The research then stays open after the cards of
    // the speculative search, and no other evidence comes in the meantime.
    const answerPlan = gate();
    const model = worker.providers.research;
    (worker.providers as { research: WorkerProviders['research'] }).research = {
      ...model,
      plan: async (question, context) => {
        await answerPlan.promise;
        return model.plan(question, context);
      },
    };
    // The time at which the first batch of evidence reached the store.
    let evidenceAt: number | undefined;
    const record = worker.operations.recordEvidence.bind(worker.operations);
    (worker.operations as { recordEvidence: ResearchOperations['recordEvidence'] }).recordEvidence = async (...args) => {
      const recorded = await record(...args);
      evidenceAt ??= Date.now();
      return recorded;
    };
    const created = await worker.operations.createRun(OWNER, requestOf());
    // The first card event of the run, as a client reads it after the held round.
    let first: FindingEvent;
    let other: Promise<ConsolidationResult> | undefined;
    try {
      try {
        await within(reached.promise, 30_000, 'the round that holds its consolidation');
        // The round is open after its consolidation. No other connection sees a claim, a card or a card event of it:
        // the ledger, the cards and their events commit with the round.
        const stored = await admin.query<{ claims: number; cards: number }>(
          'select (select count(*)::int from research_claims where run_id = $1) as claims, (select count(*)::int from finding_cards where run_id = $1) as cards',
          [created.id],
        );
        expect(stored.rows[0]).toEqual({ claims: 0, cards: 0 });
        expect(findingEvents(await eventsOf(created.id))).toEqual([]);
        expect((await runOf(created.id)).status).toBe('researching');
        // The round holds the row of the run. The consolidation ran in the transaction of the round: a consolidation on a
        // second connection would wait there for the lock that the round keeps, and the round would not reach the hold.
        // The worker has one transaction open, the round. A job that starts now waits for that round.
        await expect(admin.query('select id from research_runs where id = $1 for update nowait', [created.id])).rejects.toMatchObject({ code: '55P03' });
        const { pid: round, open } = await heldRound(name);
        expect(waitingFor(open, round)).toHaveLength(open.filter((row) => row.waits === 'Lock').length);
        // A consolidation of another connection waits for the round.
        let settled = false;
        other = service.consolidateEvidence(created.id).then((result: ConsolidationResult) => {
          settled = true;
          return result;
        });
        const waiter = await until(async () => {
          const rows = (
            await admin.query<{ pid: number; blocked_by: number[] }>(
              `select pid, pg_blocking_pids(pid) as blocked_by from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock' and application_name <> $1`,
              [name],
            )
          ).rows;
          return rows.length > 0 ? rows : undefined;
        }, 10_000, 'the consolidation of the other connection at the lock of the run');
        // The lock that stops it is the lock of the round: directly, or behind a job of the worker that waits for that lock.
        // The database names only the connection that stops a connection at once.
        const queue: OpenWork[] = [...(await openWorkOf(name)), ...waiter.map((row) => ({ pid: row.pid, state: 'active', waits: 'Lock', blockedBy: row.blocked_by }))];
        expect(waitingFor(queue, round).map((row) => row.pid)).toContain(waiter[0]?.pid);
        expect(settled).toBe(false);
      } finally {
        release.open();
      }
      // The round committed with its cards. The plan is still in flight, so the research is open: a client reads the first
      // card while the status of the run is `researching`. The card came after the first batch of evidence.
      first = await until(async () => findingEvents(await eventsOf(created.id))[0], 10_000, 'the first card of the run in the store');
      expect((await runOf(created.id)).status).toBe('researching');
      expect(evidenceAt).toBeDefined();
      expect(Date.parse(first.createdAt)).toBeGreaterThanOrEqual(evidenceAt as number);
      // The consolidation of the other connection ran after the round. No evidence was pending then, so it changed nothing.
      expect(await within(other as Promise<ConsolidationResult>, 30_000, 'the consolidation of the other connection')).toMatchObject({ changed: false, events: [] });
    } finally {
      answerPlan.open();
    }
    const ended = await waitTerminal(created.id);
    expect(ended.status).toBe('partial');

    const notes = observed.notes();
    // The first cards came in a round of the research, on evidence that was pending. The round committed them with its ledger.
    const withCards = notes.filter((note) => note.cards > 0);
    expect(withCards[0]).toMatchObject({ status: 'researching', pending: true, changed: true });
    expect(first.seq).toBeLessThanOrEqual(withCards[0]?.after ?? 0);
    // Each consolidation ran in a round of the research, on a plan or on evidence that was pending. No two ran together,
    // and the clients got no card two times.
    expect(notes.length).toBeGreaterThan(1);
    for (const note of notes) expect(note).toMatchObject({ status: 'researching', pending: true });
    expect(observed.mostTogether()).toBe(1);
    const published = findingEvents(await eventsOf(created.id)).map((event) => `${event.finding.id}@${event.finding.version}`);
    expect(new Set(published).size).toBe(published.length);
    // Some rounds read no new plan and no new evidence: they made no consolidation.
    expect(observed.rounds()).toBeGreaterThan(notes.length);
    // The freeze adds only the claims that arrived after the last consolidation: those of a branch that ended after it.
    // A claim that the clients had changes only with a candidate of one of those batches. Each other card keeps its content.
    const { ledger } = await service.loadRun(created.id);
    const changes = freezeChanges(notes, ledger as EvidenceLedger);
    expect(changes.unexplainedClaims).toEqual([]);
    expect(changes.unexplainedCards).toEqual([]);
    expect(changes.unexplainedLosses).toEqual([]);
  }, SLOW);

  test('the freeze adds only the claims that arrived after the last consolidation: the other cards do not change', async () => {
    const stopped = gate();
    const releaseStop = gate();
    const releaseBatch = gate();
    const observed = observedLoop({ holdAfterStop: { reached: stopped, release: releaseStop } });
    const name = 't023-stopped-round';
    const worker = await startInProcess({ loop: observed.loop, applicationName: name, providers: { fixtures: LATE_ENTRY_FIXTURES } });
    // The batch with the claims of a branch of the plan goes to the store when the test opens its gate. The store
    // answers each of the two batches after its commit.
    let held = 0;
    let committed = 0;
    let bothCommitted: () => void = () => undefined;
    const commits = new Promise<void>((resolve) => {
      bothCommitted = resolve;
    });
    const record = worker.operations.recordEvidence.bind(worker.operations);
    (worker.operations as { recordEvidence: ResearchOperations['recordEvidence'] }).recordEvidence = async (...args) => {
      const input = args[1];
      if (input.part === undefined && input.branchId !== SPECULATIVE_BRANCH_ID) {
        held += 1;
        await releaseBatch.promise;
        const recorded = await record(...args);
        committed += 1;
        if (committed === 2) bothCommitted();
        return recorded;
      }
      return record(...args);
    };
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: LATE_QUESTION }));
    /** The lock of the table of the runs that keeps the next round of the coordinator behind the two batches. */
    let table: Awaited<ReturnType<typeof holdTableOfRuns>> | undefined;
    try {
      await within(stopped.promise, 40_000, 'the round that stops the research');
      // Each branch of the plan states its batch of candidates last, after the batches of its queries. The two branches
      // hold their batch at the gate, so the two statements that wait at the lock below are those two batches.
      await until(async () => (held === 2 ? held : undefined), 10_000, 'the batches of the two branches of the plan at the gate of the test');
      // The research ended at its deadline, and its round is open: no other connection sees the stop.
      expect((await runOf(created.id)).status).toBe('researching');
      const { pid: round, open } = await heldRound(name);
      expect(waitingFor(open, round)).toHaveLength(open.filter((row) => row.waits === 'Lock').length);
      // The batches of the branches go to the store now. Each waits for the lock that the round keeps.
      releaseBatch.open();
      const atLock = async (): Promise<OpenWork[]> => {
        const rows = await openWorkOf(name);
        const waiting = rows.filter((row) => row.waits === 'Lock');
        expect(waitingFor(rows, round)).toHaveLength(waiting.length);
        return waiting;
      };
      // Each branch of the plan states its batch before the round commits. The statements of the two batches wait there.
      const batches = await until(async () => {
        const rows = await atLock();
        return rows.length >= 2 ? rows : undefined;
      }, 10_000, 'the batches of the two branches at the lock of the round');
      expect(batches).toHaveLength(2);
      expect(new Set(batches.map((row) => row.pid)).size).toBe(2);
      // The kernel starts the next round when the round of the stop commits. The queue of PostgreSQL orders the
      // statements that wait for the lock of the run row, but a statement that comes after the commit of the holder
      // takes the lock before the first of them runs again. The freeze reads the evidence that committed (spec.md
      // §7.3: "Research deadline reached: freeze adequate committed evidence"), so the loop waits for no task. The test
      // orders the two events: the next round comes behind a lock of the table of the runs. The round and the two
      // batches hold a lock of that table, so the request of the test waits for them; the next round needs a lock of
      // that table, so it waits for the request of the test. The lock ends when the two batches committed.
      table = await holdTableOfRuns();
      await until(async () => ((await waitsForLock(table?.pid ?? 0)) ? true : undefined), 10_000, 'the lock of the table of the runs behind the round and the two batches');
      releaseStop.open();
      await within(commits, 20_000, 'the commit of the two batches');
    } finally {
      // The gates open here also when an assertion failed: the round and the batches then end, and the lock of the
      // table comes to the test, which releases it at once.
      releaseBatch.open();
      releaseStop.open();
      await table?.end().catch(() => undefined);
    }
    const ended = await waitTerminal(created.id);
    expect(ended).toMatchObject({ status: 'partial', stopReason: 'deadline' });

    const notes = observed.notes();
    const last = notes.at(-1) as ConsolidationNote;
    // The last consolidation of the research ran before the stop. It has the claims of the speculative search and no
    // claim of a branch of the plan.
    expect(last).toMatchObject({ status: 'researching', pending: true });
    expect(last.claims.length).toBeGreaterThan(0);
    const { ledger } = await service.loadRun(created.id);
    // The freeze added the claims that came after the last consolidation: the claim of the late branch is one of them.
    // Each claim that it touched is a new claim: it changed no claim that the clients had.
    const changes = freezeChanges(notes, ledger as EvidenceLedger);
    const added = changes.added;
    expect(added.map((claim) => claim.text)).toEqual(expect.arrayContaining([REVIEW_CLAIM.text]));
    expect(changes.changed).toEqual([]);
    const dossier = ledger?.dossier as NonNullable<EvidenceLedger['dossier']>;
    expect([...dossier.claims.map((claim) => claim.id)].sort()).toEqual([...(ledger?.claims ?? []).map((claim) => claim.id)].sort());
    expect(dossier).toMatchObject({ stopReason: 'deadline' });
    // Each card that the clients had is a card of the ledger after the freeze with the same content. The cards that
    // came with those claims can move the rank of a card.
    expect(changes.unexplainedClaims).toEqual([]);
    expect(changes.unexplainedCards).toEqual([]);
    expect(changes.unexplainedLosses).toEqual([]);
    // The freeze published the cards of those claims after the events of the last consolidation. A card that it
    // published again is a card of a claim that came late, or a card that the clients had and that moved in the rank.
    const addedIds = new Set(added.map((claim) => claim.id));
    const had = new Map(last.cardsAfter.map((card) => [card.id, card] as const));
    const late = findingEvents(await eventsOf(created.id)).filter((event) => event.seq > last.after);
    expect(late.some((event) => event.finding.claimIds.every((id) => addedIds.has(id)))).toBe(true);
    for (const { finding: card } of late) {
      const before = had.get(card.id);
      if (before === undefined) {
        expect(card.claimIds.some((id) => addedIds.has(id))).toBe(true);
        continue;
      }
      expect(card.version).toBe(before.version + 1);
      expect(canonical({ ...card, version: 0, rank: 0 })).toBe(canonical({ ...before, version: 0, rank: 0 }));
    }
    // The claims of the plan that the last consolidation did not have are in the ledger after the freeze.
    expect(added.length).toBeGreaterThan(0);
  }, SLOW);

  test('the research of a run starts in the transaction of its creation: the first round needs no pass of the reconciler', async () => {
    const worker = await startInProcess({ settings: { reconcileIntervalMs: 60_000 } });
    const answeredAt = Date.now();
    const created = await worker.operations.createRun(OWNER, requestOf());

    // The record of the first task of the coordinator exists when the creation answers.
    expect((await tasksOf(created.id)).map((task) => task.taskType)).toEqual([COORDINATOR_QUEUE]);
    const researching = await until(async () => ((await runOf(created.id)).status === 'researching' ? Date.now() : undefined), 10_000, 'the start of the research');
    expect(researching - answeredAt).toBeLessThan(1_000);
    // A pass of the reconciler finds no active run without its coordinator: the pass at the start of the worker came before the run.
    expect(await worker.reconcile()).toMatchObject({ coordinators: 0 });
    expect((await waitTerminal(created.id)).status).toBe('partial');
  }, SLOW);

  test('the run and the record of its first task of the coordinator exist together or not at all', async () => {
    const runs = async (): Promise<number> =>
      (await admin.query<{ count: number }>('select count(*)::int as count from research_runs where owner_id = $1', [OWNER])).rows[0]?.count ?? 0;
    const tasks = async (): Promise<number> => (await admin.query<{ count: number }>('select count(*)::int as count from research_run_tasks')).rows[0]?.count ?? 0;
    const [runsBefore, tasksBefore] = [await runs(), await tasks()];

    // The scheduler states no task: the creation refuses, and the run does not exist.
    const silent = createResearchService({
      store,
      configuration: DEPLOYMENT,
      scheduling: {
        firstTask: () => {
          throw new Error('The scheduler states no task.');
        },
        dispatch: async () => undefined,
      },
    });
    await errorOf(() => silent.createRun(OWNER, requestOf()));
    // The task states a text that the store cannot keep: the service refuses with its typed error and a location.
    const unstorable = createResearchService({
      store,
      configuration: DEPLOYMENT,
      scheduling: {
        firstTask: (run) => ({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey: coordinatorTaskKey(run.id, 1), attempt: 1, input: { note: `A text with ${NUL} that the store refuses.` } }),
        dispatch: async () => undefined,
      },
    });
    const error = await errorOf<ServiceError>(() => unstorable.createRun(OWNER, requestOf()));
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.code).toBe('invalid_request');
    expect(error.path).toBe('input.note');
    expect(error.message).not.toContain(NUL);
    expect([await runs(), await tasks()]).toEqual([runsBefore, tasksBefore]);
  }, DATABASE);

  test('the service keeps no dependency on a queue: the composition of the worker connects the scheduling to its queues', () => {
    const directory = join(ROOT, 'src', 'service');
    for (const name of readdirSync(directory)) {
      if (!name.endsWith('.ts')) continue;
      const source = readFileSync(join(directory, name), 'utf8');
      expect(source, name).not.toMatch(/from '(absurd-sdk|node:pg|pg|\.\.\/worker|\.\.\/persistence)/);
    }
    // The worker is the composition: it gives the scheduling to the service of its process.
    const entry = readFileSync(ENTRY, 'utf8');
    expect(entry).toMatch(/scheduling:\s*\{\s*firstTask:/);
    expect(entry).toMatch(/dispatch: \(task\) => dispatch\(task\)/);
  });

  test('the reconciler keeps its step for an active run without a coordinator task', async () => {
    const worker = await startInProcess({ settings: { reconcileIntervalMs: 60_000 } });
    // A run of the service without scheduling has no coordinator task.
    const created = await newRun();
    expect(await tasksOf(created.id)).toEqual([]);
    expect(await worker.reconcile()).toMatchObject({ coordinators: 1 });
    expect((await tasksOf(created.id)).map((task) => task.taskType)).toEqual([COORDINATOR_QUEUE]);
    expect((await waitTerminal(created.id)).status).toBe('partial');
  }, SLOW);

  test('a request to finalize or a cancel that arrives before the first round keeps its meaning', async () => {
    const worker = await startInProcess({ settings: { reconcileIntervalMs: 60_000 } });
    // The request comes while the run is queued and has no coordinator.
    const finalized = await newRun();
    await worker.operations.finalizeRun(OWNER, finalized.id);
    expect(await runOf(finalized.id)).toMatchObject({ status: 'queued', finalizeRequested: true });
    expect(await worker.reconcile()).toMatchObject({ coordinators: 1 });
    // The first round reads the request: the run goes to synthesis with no research, and it fails with no evidence.
    expect(await waitTerminal(finalized.id)).toMatchObject({ status: 'failed', stopReason: 'user_finalize' });
    // The coordinator admitted no research work: the run has its coordinator records and nothing else.
    expect((await tasksOf(finalized.id)).map((task) => task.taskType)).toEqual([COORDINATOR_QUEUE]);
    expect(payloadOf(terminalEventOf(await eventsOf(finalized.id)))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.noEvidence });

    // A cancel before the first round ends the run. The reconciler gives no coordinator to a run that ended.
    const cancelled = await newRun();
    await worker.operations.cancelRun(OWNER, cancelled.id);
    expect(await runOf(cancelled.id)).toMatchObject({ status: 'cancelled' });
    await worker.reconcile();
    expect(await tasksOf(cancelled.id)).toEqual([]);
    expect(payloadOf(terminalEventOf(await eventsOf(cancelled.id)))).toEqual({ type: 'run.terminal', status: 'cancelled' });
  }, SLOW);

  test('a request to finalize wakes the coordinator: the dossier freezes in less than a second while a call is in flight, and the obsolete task stops', async () => {
    // The search of the first branch of the plan gives no answer until the test opens the gate.
    const gateOfSearch = gate();
    const searchStarted = gate();
    const worker = await startInProcess({ settings: { idleWakeMs: 60_000, reconcileIntervalMs: 250 }, providers: { fixtures: LATE_ENTRY_FIXTURES } });
    const policy = worker.providers.retrieval;
    let heldKey: string | undefined;
    (worker.providers as { retrieval: typeof policy }).retrieval = {
      ...policy,
      retrieve: async (request, context) => {
        if (request.query !== LATE_QUESTION && heldKey === undefined) {
          heldKey = context.taskId;
          searchStarted.open();
          await gateOfSearch.promise;
        }
        return policy.retrieve(request, context);
      },
    };
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: LATE_QUESTION }));
    try {
      // The plan of the question is in the ledger. A branch of the plan is in its search, and its call is in flight.
      await within(searchStarted.promise, 20_000, 'the search of a branch of the plan that the test holds');
      await until(
        async () => {
          const ledger = (await service.loadRun(created.id)).ledger;
          return ledger?.plan?.requiredQuestions.length === 2 && claimCardsIn(ledger as EvidenceLedger).length > 0 ? true : undefined;
        },
        20_000,
        'the plan and the evidence of the speculative search in the ledger',
      );
      // The coordinator waits for an event: its idle time is 60 seconds, and the research ends in 8 seconds.
      await sleep(200);
      const inFlight = (await tasksOf(created.id)).find((task) => task.taskKey === heldKey);
      expect(inFlight).toMatchObject({ state: 'running', taskType: 'research.branch' });

      const answeredAt = Date.now();
      expect(await worker.operations.finalizeRun(OWNER, created.id)).toMatchObject({ status: 'synthesizing' });
      // No task ended: the branch is still in flight when the dossier freezes. The idle time of 60 seconds did not
      // end: the wake of the request started the round.
      let branchState = 'unknown';
      const frozenAt = await until(async () => {
        if (!(await frozen(created.id))) return undefined;
        branchState = (await store.tasks.get(created.id, heldKey as string))?.state ?? 'none';
        return Date.now();
      }, 10_000, 'the freeze of the dossier');
      expect(frozenAt - answeredAt).toBeLessThan(1_000);
      expect(branchState).toBe('running');
      expect((await service.loadRun(created.id)).ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });

      // The obsolete task stops at the freeze. Its queue task is cancelled, and its record closes with the reason.
      const inQueue = await until(async () => {
        const work = (await queueWorkOf(created.id, 'research.branch')).find((item) => item.key === heldKey);
        return work?.state === 'cancelled' ? work : undefined;
      }, 10_000, 'the cancellation of the branch in its queue');
      expect(inQueue.state).toBe('cancelled');
      await until(async () => ((await store.tasks.get(created.id, heldKey as string))?.state === 'failed' ? true : undefined), 10_000, 'the end of the record of the branch');
      // The handler of the branch sees the cancellation at its next heartbeat, or the reconciler reads the state of
      // the queue task: each closes the record with the reason `cancelled`.
      expect(await store.tasks.get(created.id, heldKey as string)).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });

      // The research stopped with a material gap: a question of the plan has no evidence. The report says why it is partial.
      const ended = await waitTerminal(created.id);
      expect(ended).toMatchObject({ status: 'partial', stopReason: 'user_finalize' });
      expect(payloadOf(terminalEventOf(await eventsOf(created.id)))).toEqual({
        type: 'run.terminal',
        status: 'partial',
        reason: 'The report is partial, because the research stopped at the request of a client with a gap in the coverage.',
      });
    } finally {
      gateOfSearch.open();
    }
  }, SLOW);

  test('a request to finalize emits the wake of the coordinator in the transaction of the status, and a stop that the system decides emits none', async () => {
    // A service on the store with the signal of the queues, and no coordinator: the events stay in the queue.
    const alone = createResearchService({ store: signalStore, configuration: DEPLOYMENT });
    const finalized = (await alone.createRun(OWNER, requestOf())).id;
    const stopped = (await alone.createRun(OWNER, requestOf())).id;
    await alone.advanceRun(finalized, { to: 'researching' });
    await alone.advanceRun(stopped, { to: 'researching' });
    expect(await wakeEventsOf(finalized)).toEqual([]);
    // The request changes the status, and it emits one event. Its name has the wake generation of the run.
    expect(await alone.finalizeRun(OWNER, finalized)).toMatchObject({ status: 'synthesizing' });
    const generation = async (runId: string): Promise<number> =>
      Number((await admin.query<{ generation: number }>('select coordinator_wake_generation as generation from research_runs where id = $1', [runId])).rows[0]?.generation);
    expect(await wakeEventsOf(finalized)).toEqual([{ generation: await generation(finalized) }]);
    // A second request changes nothing, and it emits nothing.
    await alone.finalizeRun(OWNER, finalized);
    expect(await wakeEventsOf(finalized)).toHaveLength(1);
    // A stop that the system decides changes the status and emits no event: the coordinator reads it at its next round.
    expect(await alone.stopResearch(stopped, { reason: 'user_finalize' })).toMatchObject({ status: 'synthesizing' });
    expect(await wakeEventsOf(stopped)).toEqual([]);
  }, DATABASE);

  test('a plan that gives no answer until its signal fires stops at the freeze of a request of a client: its task is cancelled and its call ends', async () => {
    // The case of the fixture set states `stall` for the plan of the question: the call gives no answer until its signal fires.
    const worker = await startInProcess({ settings: { idleWakeMs: 60_000, reconcileIntervalMs: 250 }, providers: { fixtures: STALLED_FIXTURES } });
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: STALL_QUESTION }));
    const planKey = await until(async () => jobs(await tasksOf(created.id), 'research.plan').find((task) => task.state === 'running')?.taskKey, 20_000, 'the plan in its call');
    // The speculative search ended. Its evidence is in the ledger before the request of the client. The plan read
    // that evidence, and its call is in flight.
    await until(
      async () => (jobs(await tasksOf(created.id), 'research.branch').some((task) => task.input?.speculative === true && task.state === 'succeeded') ? true : undefined),
      20_000,
      'the end of the speculative search',
    );
    await until(async () => ((await attemptsOf(created.id)).some((attempt) => attempt.operation === 'plan') ? true : undefined), 20_000, 'the call of the plan');

    const answeredAt = Date.now();
    expect(await worker.operations.finalizeRun(OWNER, created.id)).toMatchObject({ status: 'synthesizing' });
    // The dossier freezes while the call of the plan is in flight. The idle time of 60 seconds did not end.
    let planState = 'unknown';
    const frozenAt = await until(async () => {
      if (!(await frozen(created.id))) return undefined;
      planState = (await store.tasks.get(created.id, planKey))?.state ?? 'none';
      return Date.now();
    }, 10_000, 'the freeze of the dossier');
    expect(frozenAt - answeredAt).toBeLessThan(1_000);
    expect(planState).toBe('running');

    // The obsolete task stops. Its task in the queue is cancelled, and its record closes. The record has the reason of
    // the cancellation, or `run_terminal` when the reconciler closed the open records of the run after the run ended:
    // the fallback report needs less time than a heartbeat of the handler of the plan.
    const inQueue = await until(async () => {
      const work = (await queueWorkOf(created.id, 'research.plan')).find((item) => item.key === planKey);
      return work?.state === 'cancelled' ? work : undefined;
    }, 10_000, 'the cancellation of the plan in its queue');
    expect(inQueue.state).toBe('cancelled');
    await until(async () => ((await store.tasks.get(created.id, planKey))?.state === 'failed' ? true : undefined), 10_000, 'the end of the record of the plan');
    expect(await store.tasks.get(created.id, planKey)).toMatchObject({ state: 'failed' });
    expect(['cancelled', 'run_terminal']).toContain(String((await store.tasks.get(created.id, planKey))?.error?.code));

    // No branch of a plan started. The dossier has the evidence of the speculative search, so the fallback report is written.
    const ended = await waitTerminal(created.id);
    expect(ended).toMatchObject({ status: 'partial', stopReason: 'user_finalize' });
    const { ledger, draft, report } = await service.loadRun(created.id);
    expect(ledger?.plan).toBeUndefined();
    expect(ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });
    expect(hasMeaningfulEvidence(ledger as EvidenceLedger)).toBe(true);
    expect(jobs(await tasksOf(created.id), 'research.branch').filter((task) => task.input?.speculative !== true)).toEqual([]);
    expect(draft).toMatchObject({ origin: 'fallback', completion: 'complete' });
    expect(report).toMatchObject({ verificationStatus: 'verified' });
    const events = await eventsOf(created.id);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because a report writer did not write it.' });

    // The handler of the plan sees the cancellation at its next heartbeat. The signal of its call fires then, and the
    // attempt of the ledger ends. It is the only attempt of a plan of the run, and it failed.
    const planAttempts = await until(async () => {
      const found = (await attemptsOf(created.id)).filter((attempt) => attempt.operation === 'plan');
      return found.length > 0 && found.every((attempt) => attempt.status !== 'pending') ? found : undefined;
    }, 10_000, 'the end of the call of the plan');
    expect(planAttempts).toEqual([{ provider: 'fixture', operation: 'plan', status: 'failed' }]);
  }, SLOW);

  test('discovery counts published findings when a client cancels during a stalled plan', async () => {
    const worker = await startInProcess({ providers: { fixtures: STALLED_FIXTURES } });
    const { id } = await worker.operations.createRun(OWNER, requestOf({ topic: STALL_QUESTION }));
    await until(async () => {
      const events = await eventsOf(id);
      const firstFinding = events.findIndex((event) => event.type === 'finding.upserted');
      return firstFinding >= 0 && events.slice(firstFinding + 1).some((event) => event.type === 'run.stats');
    }, 20_000, 'the discovery stats after the first findings');
    expect(await runOf(id)).toMatchObject({ status: 'researching' });
    expect(jobs(await tasksOf(id), 'research.plan').map((task) => task.state)).toEqual(['running']);

    const cancelled = await worker.operations.cancelRun(OWNER, id);
    const snapshot = publicRun(cancelled);
    const cards = new Set<string>();
    for (const event of await eventsOf(id)) {
      if (event.type === 'finding.upserted') cards.add(event.finding.id);
      if (event.type === 'finding.removed') cards.delete(event.findingId);
      if (event.type === 'run.stats') expect(event.findings).toBe(cards.size);
    }
    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.findings.map((card) => card.id).sort()).toEqual([...cards].sort());
    expect(snapshot.findings.length).toBeGreaterThan(0);
    expect(snapshot.stats.findings).toBe(snapshot.findings.length);
  }, SLOW);

  test('the idle time stays the last bound: a change that emits no wake reaches the coordinator when the idle time ends', async () => {
    // The plan gives no answer until the freeze cancels it. So the speculative search is the only task that ends before
    // the stop, and no outcome of a task wakes the coordinator after the stop.
    const worker = await startInProcess({ settings: { idleWakeMs: 500, reconcileIntervalMs: 60_000 }, providers: { fixtures: STALLED_FIXTURES } });
    const created = await worker.operations.createRun(OWNER, requestOf({ topic: STALL_QUESTION }));
    // The coordinator admitted the plan and the speculative search, and it waits.
    await until(async () => (jobs(await tasksOf(created.id), 'research.plan').length === 1 && jobs(await tasksOf(created.id), 'research.branch').length === 1 ? true : undefined), 10_000, 'the first round of the coordinator');
    // The speculative search ended. Its evidence is in the ledger before the stop. Without it, the dossier has no
    // meaningful evidence at the freeze, and the run fails (spec.md §7.3).
    const search = await until(
      async () => jobs(await tasksOf(created.id), 'research.branch').find((task) => task.input?.speculative === true && task.state === 'succeeded'),
      20_000,
      'the end of the speculative search',
    );
    // The coordinator read the outcome of the speculative search, and it waits again. The outcome starts a round of the
    // coordinator: a stop that comes before that round makes the round read the new status, and the dossier freezes at once.
    await until(async () => {
      const cursor = (await store.coordinator.get(created.id))?.cursor ?? 0;
      return search.resultSeq !== null && cursor >= search.resultSeq ? true : undefined;
    }, 10_000, 'the round of the coordinator after the speculative search');

    // The stop of the research by the system writes no wake. The coordinator reads the status when its idle time ends.
    const stoppedAt = Date.now();
    await service.stopResearch(created.id, { reason: 'user_finalize' });
    const frozenAt = await until(async () => ((await frozen(created.id)) ? Date.now() : undefined), 10_000, 'the freeze after the idle time');
    expect(frozenAt - stoppedAt).toBeGreaterThanOrEqual(300);
    expect(frozenAt - stoppedAt).toBeLessThan(5_000);
    expect((await service.loadRun(created.id)).ledger?.dossier).toMatchObject({ stopReason: 'user_finalize' });
    expect((await waitTerminal(created.id)).status).toBe('partial');
  }, SLOW);

  test('the result of a task that ends after the freeze changes neither the dossier nor the report', async () => {
    // The search of the first branch of the plan gives no answer until the test opens the gate.
    const gateOfSearch = gate();
    const searchStarted = gate();
    // The writer writes the start of the draft and then waits, so that the run does not end before the branch ends.
    const writing = gate();
    const firstPiece = gate();
    const model = scriptedModel({
      stream: async function* (): AsyncGenerator<string> {
        yield '# The cost of deep research\n\n## Executive summary\n\n';
        firstPiece.open();
        await writing.promise;
        yield 'Retrieval is nearly half of the research cost [S1].\n\n## Direct answer\n\nA Deep run costs $0.422 [S1].\n';
      },
    });
    const worker = await startInProcess({ settings: { idleWakeMs: 60_000, reconcileIntervalMs: 60_000 }, providers: { textModels: { research: model } } });
    const policy = worker.providers.retrieval;
    let heldKey: string | undefined;
    (worker.providers as { retrieval: typeof policy }).retrieval = {
      ...policy,
      retrieve: async (request, context) => {
        if (request.query !== TOPIC && heldKey === undefined) {
          heldKey = context.taskId;
          searchStarted.open();
          await gateOfSearch.promise;
        }
        return policy.retrieve(request, context);
      },
    };
    const created = await worker.operations.createRun(OWNER, requestOf());
    try {
      await within(searchStarted.promise, 20_000, 'the search of the branch that the test holds');
      expect(heldKey).toBeDefined();
      // The other branches ended and their evidence is in the ledger.
      await until(async () => ((await service.loadRun(created.id)).ledger?.pending === false && claimCardsIn((await service.loadRun(created.id)).ledger as EvidenceLedger).length > 0 ? true : undefined), 20_000, 'the evidence of the other branches');

      await worker.operations.finalizeRun(OWNER, created.id);
      await until(async () => ((await frozen(created.id)) ? true : undefined), 10_000, 'the freeze of the dossier');
      await within(firstPiece.promise, 30_000, 'the first piece of the writer');
      const atFreeze = await service.loadRun(created.id);
      const eventsAtFreeze = await eventsOf(created.id);
      expect(atFreeze.ledger?.dossier?.stopReason).toBe('user_finalize');

      // The search of the obsolete branch ends now. The task records its result, and nothing of the run changes.
      gateOfSearch.open();
      const late = await until(async () => {
        const record = await store.tasks.get(created.id, heldKey as string);
        return record?.state === 'succeeded' || record?.state === 'failed' ? record : undefined;
      }, 20_000, 'the end of the obsolete branch');
      expect(late).toMatchObject({ state: 'succeeded', result: { outcome: 'late', notes: 'The research of the run stopped before the task ended.' } });
      const after = await service.loadRun(created.id);
      expect(after.ledger?.dossier).toEqual(atFreeze.ledger?.dossier);
      expect(after.ledger?.claims).toEqual(atFreeze.ledger?.claims);
      expect(after.ledger?.sources).toEqual(atFreeze.ledger?.sources);
      // No batch came after the freeze.
      expect(after.ledger?.batchIds).toEqual(atFreeze.ledger?.batchIds);
      expect(cardsOf((await eventsOf(created.id)).slice(eventsAtFreeze.length))).toEqual([]);

      // The report comes from the dossier: the obsolete task changed nothing of it.
      writing.open();
      const ended = await waitTerminal(created.id);
      const final = await service.loadRun(created.id);
      expect(final.ledger?.dossier).toEqual(atFreeze.ledger?.dossier);
      expect(final.report?.markdown).toContain('Retrieval is nearly half of the research cost');
      expect(ended.status).not.toBe('failed');
      // The obsolete task lost its task in the queue at the freeze.
      expect((await queueWorkOf(created.id, 'research.branch')).find((item) => item.key === heldKey)?.state).toBe('cancelled');
  } finally {
    // A gate that stays closed would stop the handler of the worker for the tests that follow.
    gateOfSearch.open();
    writing.open();
  }
  }, SLOW);

  test('the main entry of the worker in the fixture mode runs a run through the loop of the coordinator', async () => {
    const child = startEntry({ DATABASE_URL: database.url, PROVIDER_MODE: 'fixture', NODE_ENV: 'test' });
    await until(() => (child.output().includes('The worker started in the fixture mode.') ? true : undefined), 30_000, 'the start of the entry');

    // The run has no coordinator task: a pass of the reconciler of the entry gives it one.
    const created = await newRun();
    const ended = await waitTerminal(created.id, 90_000);
    expect(ended.status).toBe('partial');
    const events = await eventsOf(created.id);
    expect(phasesOf(events)).toEqual(['discovering', 'investigating', 'checking', 'writing']);
    const tasks = await tasksOf(created.id);
    expect(jobs(tasks, 'research.branch').filter((task) => task.input?.speculative === true)).toHaveLength(1);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because a report writer did not write it.' });
  }, 120_000);

  test('the coordinator and each adapter of a process read one clock: a worker with a clock of its own completes a run', async () => {
    // The clock of the worker is one day ahead of the clock of the system. A deadline that one part of the process
    // computes with another clock is a day away, or it is in the past: the calls then end at once with `timeout`.
    const ahead = (): number => Date.now() + 86_400_000;
    const worker = await startInProcess({ now: ahead });
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    expect(ended).toMatchObject({ status: 'partial' });
    expect(ended.stopReason).not.toBe('deadline');
    expect(Date.parse(ended.createdAt)).toBeGreaterThan(Date.now() + 86_400_000 - 60_000);
    const tasks = await tasksOf(created.id);
    expect(jobs(tasks, 'research.plan').map((plan) => plan.state)).toEqual(['succeeded']);
    expect((await attemptsOf(created.id)).every((attempt) => attempt.status === 'succeeded')).toBe(true);
  }, SLOW);

  // The size of the pool, the number of the searches that the test ends at the same time, and the writers that wait
  // for the row of the run. Each query writes its evidence in its own transaction. A task of a branch runs four
  // searches at one time, and a plan has five branches at the most, so one round of the plan gives 20 writers at the
  // most. The run is in the mode `deep`: its intake opens one branch task for each query of the plan (T039), so the
  // pool of the branch tasks and the loop of the run take one task for each search, and one for the speculative search.
  // The other writers ask for the row in connections of the pool of the worker, as the end of a task does. A connection
  // of the pool is the one of the round, so the writers are `poolSize - 1` at the most.
  for (const [poolSize, branches, searches, writers] of [
    [10, 3, 12, 9],
    [24, 5, 20, 23],
  ] as const) {
    test(`a round of the coordinator commits with no help while the writers of its run fill a pool of ${poolSize}: ${searches} searches of ${branches} branch tasks come back at the same time, and the run ends`, async () => {
      const real = createResearchLoop({ branchConcurrency: searches + 1 });
      const inRound = gate();
      const releaseRound = gate();
      let holdNext = false;
      // The loop of the test holds the next round after the kernel took the row of the run.
      const loop: RunLoop = {
        round: async (context) => {
          if (holdNext) {
            holdNext = false;
            inRound.open();
            await releaseRound.promise;
          }
          return real.round(context);
        },
      };
      const applicationName = `crowd-${poolSize}`;
      const worker = await startInProcess({
        applicationName, loop,
        settings: { poolSize, reconcileIntervalMs: 60_000, concurrency: { ...WORKER_SETTINGS.concurrency, 'research.branch': searches + 1 } },
        providers: { fixtures: crowdFixtures(branches, 4) },
      });
      const pool = worker.pools.pool;
      const releaseSearches = gate();
      let held = 0;
      const policy = worker.providers.retrieval;
      (worker.providers as { retrieval: typeof policy }).retrieval = {
        ...policy,
        // Each search of the branches gets its answer at once. The answer comes back when the test opens the gate.
        retrieve: async (request, context) => {
          const outcome = await policy.retrieve(request, context);
          const task = (await tasksOf(context.runId)).find((item) => item.taskKey === context.taskId);
          if (task?.input?.speculative !== true) {
            held += 1;
            await releaseSearches.promise;
          }
          return outcome;
        },
      };
      const created = await worker.operations.createRun(OWNER, requestOf({ topic: CROWD_QUESTION, depth: 'deep' }));
      const generation = async (): Promise<number> => (await store.coordinator.get(created.id))?.wakeGeneration ?? 0;
      try {
        // Each task of the plan runs, and each of its searches got its answer and waits in the gate of the test.
        try {
          await until(async () => {
            const tasks = await tasksOf(created.id);
            const ofPlan = planBranches(tasks);
            const stated = ofPlan.reduce((sum, task) => sum + (Array.isArray(task.input?.queries) ? task.input.queries.length : 0), 0);
            const othersEnded = tasks.filter((task) => task.taskType !== COORDINATOR_QUEUE).every((task) => task.taskType === 'research.branch' || !['intended', 'queued', 'running'].includes(task.state));
            return ofPlan.length === searches && stated === searches && ofPlan.every((task) => task.state === 'running') && held === searches && othersEnded ? true : undefined;
          }, 60_000, 'each search of the plan in the gate of the test');
        } catch (error) {
          throw new Error(`Searches that wait in the gate: ${held}.\n${await stateOf(created.id)}`, { cause: error });
        }
        // The next round of the coordinator takes the row of the run, and the test holds it there.
        holdNext = true;
        await within(inRound.promise, 30_000, 'the next round of the coordinator');
        const heldByTest = await heldRound(applicationName);
        const before = await generation();
        // The other writers ask for the row of the run in connections of the pool of the worker. Each ends its
        // transaction at once when it gets the row.
        const asking: Promise<void>[] = [];
        for (let index = 0; index < writers - Math.min(searches, poolSize - 1); index += 1) {
          asking.push(
            (async (): Promise<void> => {
              const client = await pool.connect();
              try {
                await client.query('begin');
                await client.query('select 1 from research_runs where id = $1 for no key update', [created.id]);
                await client.query('commit');
              } finally {
                client.release();
              }
            })(),
          );
        }
        // The searches come back. Each writes its evidence in a transaction that needs the row of the run: the writers
        // take each other connection of the pool, and they wait for the round.
        releaseSearches.open();
        await until(async () => (waitingFor(await openWorkOf(applicationName), heldByTest.pid).length >= writers ? true : undefined), 10_000, `${writers} writers that wait for the row of the run`);
        expect(waitingFor(await openWorkOf(applicationName), heldByTest.pid)).toHaveLength(writers);
        expect({ connections: pool.totalCount, idle: pool.idleCount }).toEqual({ connections: poolSize, idle: 0 });
        // The test helps the round in no way. It opens the gate of the round, and the round commits while the writers wait.
        releaseRound.open();
        await until(async () => ((await generation()) > before ? true : undefined), 15_000, 'the commit of the round');
        await Promise.all(asking);
        const ended = await waitTerminal(created.id, 120_000);
        expect(ended.status).toBe('partial');
        // Each search wrote its evidence, and each task of the plan ended.
        expect(planBranches(await tasksOf(created.id)).map((task) => task.state)).toEqual(range(1, searches).map(() => 'succeeded'));
      } finally {
        // A gate that stays closed would stop the handlers of the worker for the tests that follow.
        releaseSearches.open();
        releaseRound.open();
      }
    }, 180_000);
  }
});

describe('the clock of the worker: the coordinator, the adapters and the services of the worker read one clock', () => {
  const DAY_MS = 24 * 3_600 * 1_000;
  /** The clock of the worker of a test: the clock of the system and seven days. */
  const OFFSET = 7 * DAY_MS;
  const clock = (): number => Date.now() + OFFSET;

  /** A time in UTC is on the clock of the worker: it is between two reads of that clock, and not a week before. */
  function onWorkerClock(time: string | undefined, between: readonly [number, number], what: string): void {
    expect(time, `${what} is missing`).toBeTypeOf('string');
    const at = Date.parse(time ?? '');
    expect(Number.isNaN(at), `${what} is not a time: "${time}"`).toBe(false);
    expect(at, `${what} is not on the clock of the worker: ${time}`).toBeGreaterThanOrEqual(between[0]);
    expect(at, `${what} is not on the clock of the worker: ${time}`).toBeLessThanOrEqual(between[1]);
  }

  test('the freeze of the dossier and each event of a run have the time of the clock of the worker, and not the time of the system', async () => {
    const worker = await startInProcess({ now: clock });
    const before = clock();
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    const after = clock();
    // The worker has no text model, so the fallback report makes a partial run.
    expect(ended).toMatchObject({ status: 'partial', stopReason: 'sufficient' });
    const between: [number, number] = [before, after];
    // The clock of the worker is not the clock of the system. A time of the system is near a week before `before`.
    expect(Date.now()).toBeLessThan(before - 6 * DAY_MS);

    // The adapters make each call at the time of the clock of the worker.
    const attempts = await PostgresStore.open(admin).providerAttempts.listAttempts(created.id);
    expect(attempts.length).toBeGreaterThan(0);
    for (const attempt of attempts) {
      expect(attempt.startedAtMs, `the start of the call "${attempt.operation}"`).toBeGreaterThanOrEqual(before);
      expect(attempt.startedAtMs, `the start of the call "${attempt.operation}"`).toBeLessThanOrEqual(after);
    }
    // The service of a round of the coordinator freezes the dossier. Its time is the last line of the report.
    const { ledger, report } = await service.loadRun(created.id);
    onWorkerClock(ledger?.dossier?.frozenAt, between, 'the time of the freeze of the dossier');
    expect(report?.markdown.trimEnd().endsWith(`(UTC). The research ended at ${ledger?.dossier?.frozenAt}.`)).toBe(true);
    // The service of a round also writes the phase, the counts and the end of the run. Each event has that time.
    const events = await eventsOf(created.id);
    for (const type of ['run.started', 'run.phase', 'run.stats', 'run.terminal']) expect(events.some((event) => event.type === type), type).toBe(true);
    expect(events.at(-1)?.type).toBe('run.terminal');
    for (const event of events) onWorkerClock(event.createdAt, between, `the time of the event "${event.type}"`);
  }, SLOW);

  test('the service of the reconciler reads the clock of the worker: the events of the failure that it writes have the time of that clock', async () => {
    // The worker serves no queue. The test ends the tasks of the coordinator, and the reconciler fails the run.
    const worker = await startInProcess({ queues: [], settings: { reconcileIntervalMs: 3_600_000 }, now: clock });
    const run = await newRun();
    const limit = WORKER_SETTINGS.maxCoordinatorRestarts;
    for (let segment = 1; segment <= limit; segment += 1) {
      const taskKey = coordinatorTaskKey(run.id, segment);
      await store.tasks.admit({ runId: run.id, taskType: COORDINATOR_QUEUE, taskKey, attempt: segment });
      await service.startTask(run.id, taskKey, { queueName: COORDINATOR_QUEUE, absurdTaskId: randomUUID() });
      await service.endTask(run.id, taskKey, { ok: false, error: { code: 'claim_ended' } });
    }
    const before = clock();
    expect(await worker.reconcile()).toMatchObject({ coordinators: 0, failedRuns: 1 });
    const after = clock();
    expect((await runOf(run.id)).status).toBe('failed');
    // The run was in the queue, so its research started and ended in the pass. The two events have the time of the clock of the worker.
    const events = await eventsOf(run.id);
    expect(events.map((event) => event.type)).toEqual(['run.started', 'run.terminal']);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: `The coordinator of the run ended ${limit} times before the run ended.` });
    for (const event of events) onWorkerClock(event.createdAt, [before, after], `the time of the event "${event.type}"`);
  }, DATABASE);
});

/** The pieces of a draft that the report domain verifies. The sentences that state a share or a price cite the first source of the dossier. */
const DRAFT_TITLE = '# The cost of deep research\n\n';
const DRAFT_SUMMARY = '## Executive summary\n\nRetrieval is nearly half of the research cost [S1].\n\n';
const DRAFT_ANSWER_HEAD = '## Direct answer\n\n';
const DRAFT_ANSWER = 'A Deep run costs $0.422 [S1].\n';
const DRAFT_PIECES: readonly string[] = [DRAFT_TITLE, DRAFT_SUMMARY, DRAFT_ANSWER_HEAD, DRAFT_ANSWER];
const DRAFT_TEXT = DRAFT_PIECES.join('');

/**
 * A model that streams the draft in three groups. It pauses 250 milliseconds between two groups and no time inside a
 * group. A group is longer than the window of a batch of `report.delta`, so each group is one batch, and the group of
 * two pieces shows that one batch holds more than one chunk.
 */
function pacedModel(): ScriptedModel {
  const groups: readonly (readonly string[])[] = [[DRAFT_TITLE], [DRAFT_SUMMARY, DRAFT_ANSWER_HEAD], [DRAFT_ANSWER]];
  return scriptedModel({
    stream: async function* (): AsyncGenerator<string> {
      for (const [index, group] of groups.entries()) {
        if (index > 0) await sleep(250);
        for (const piece of group) yield piece;
      }
    },
  });
}

type DeltaEvent = Extract<RunEvent, { type: 'report.delta' }>;
type CompletedEvent = Extract<RunEvent, { type: 'report.completed' }>;

const deltasOf = (events: readonly RunEvent[]): DeltaEvent[] => events.filter((event): event is DeltaEvent => event.type === 'report.delta');
/** The numbers of the versions that the run started, in their order. */
const startedVersionsOf = (events: readonly RunEvent[]): number[] => events.flatMap((event) => (event.type === 'report.started' ? [event.version] : []));
const reportEventsOf = (events: readonly RunEvent[]): RunEvent[] => events.filter((event) => event.type.startsWith('report'));
const completedOf = (events: readonly RunEvent[]): CompletedEvent[] => events.filter((event): event is CompletedEvent => event.type === 'report.completed');

describe('the report writer of the coordinator: a fake text model through the entry of the worker', () => {
  test('a writer of the process writes the report, and the run ends `completed` when its artifact is verified', async () => {
    const model = pacedModel();
    const worker = await startInProcess({ providers: { textModels: { research: model } } });
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    const events = await eventsOf(created.id);
    const tasks = await tasksOf(created.id);

    // The status agrees with the report: a writer wrote the draft and its artifact is verified.
    expect(ended).toMatchObject({ status: 'completed' });
    expect(ended.configuration.writer).toEqual({ mode: 'default', ...WRITER });
    const writing = jobs(tasks, 'research.synthesize');
    expect(writing).toHaveLength(1);
    expect(writing[0]).toMatchObject({ state: 'succeeded', attempt: 1, input: { version: 1 } });
    expect(jobs(tasks, 'research.verify').map((task) => task.state)).toEqual(['succeeded']);

    // The model got one call. Its second argument is the context of the call of the task of the synthesis: its six
    // members, and the end of the wall clock of the run as its deadline.
    expect(model.calls).toHaveLength(1);
    const call = model.calls[0] as SentCall;
    // The request states the limit of the completion tokens of the tuning values of the run.
    expect(call.request).toMatchObject({ task: 'report', mode: ended.request.mode, maxCompletionTokens: 12_288 });
    expect(Object.keys(call.context).sort()).toEqual(['deadlineMs', 'reservationId', 'runId', 'signal', 'taskId', 'traceId']);
    const { synthesisStartedAt } = await service.loadRun(ended.id);
    expect(call.context).toMatchObject({ runId: created.id, taskId: writing[0]?.taskKey, deadlineMs: synthesisDeadlineOf(ended, synthesisStartedAt) });
    expect(call.context.signal).toBeInstanceOf(AbortSignal);
    expect(call.context.traceId).toEqual(expect.any(String));
    expect(call.context.reservationId).toEqual(expect.any(String));

    // The event of the start names the number of the first draft, and it comes before the first chunk. The chunks go
    // out in batches: each batch has the number of the draft and the offset of its first chunk in code points.
    const started = events.findIndex((event) => event.type === 'report.started');
    expect(events[started]).toMatchObject({ type: 'report.started', version: 1 });
    const deltas = deltasOf(events);
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas.length).toBeLessThanOrEqual(3);
    let offset = 0;
    let text = '';
    for (const delta of deltas) {
      expect(payloadOf(delta)).toEqual({ type: 'report.delta', version: 1, offset, text: expect.any(String) });
      text += delta.text;
      offset += codePoints(delta.text);
    }
    expect(text).toBe(DRAFT_TEXT);
    expect(events.indexOf(deltas[0] as RunEvent)).toBeGreaterThan(started);

    // `report.completed` comes before `run.terminal`, and the two agree: the artifact is the artifact of the event.
    const completed = completedOf(events);
    expect(completed).toHaveLength(1);
    expect(events.at(-2)).toEqual(completed[0]);
    expect(payloadOf(events.at(-1) as RunEvent)).toEqual({ type: 'run.terminal', status: 'completed' });
    expect(completed[0]).toMatchObject({ artifactId: expect.any(String), version: 1, revised: false, verificationStatus: 'verified' });
    const { draft, report, ledger } = await service.loadRun(created.id);
    expect(draft).toMatchObject({ origin: 'writer', completion: 'complete', version: 1, text: DRAFT_TEXT });
    expect(report).toMatchObject({ id: completed[0]?.artifactId, version: 1, verificationStatus: 'verified' });
    expect(await worker.operations.getReport(OWNER, created.id)).toMatchObject({ id: completed[0]?.artifactId, verificationStatus: 'verified' });

    // The clients read each change of the phase and each change of the counts. No event repeats the one before it.
    expect(phasesOf(events)).toEqual(['discovering', 'investigating', 'checking', 'writing']);
    const stats = events.flatMap((event) => (event.type === 'run.stats' ? [[event.activeBranches, event.sourcesExamined, event.findings] as const] : []));
    expect(stats.length).toBeGreaterThan(1);
    for (let index = 1; index < stats.length; index += 1) expect(stats[index]).not.toEqual(stats[index - 1]);
    expect(stats.at(-1)).toEqual([0, (ledger as EvidenceLedger).sources.length, claimCardsIn(ledger as EvidenceLedger).length]);
  }, SLOW);

  test('the writer gets the budgets of the tuning values of the run', async () => {
    const model = scriptedModel({ pieces: DRAFT_PIECES });
    const providers = makeProviders({
      mode: 'fixture',
      environment: 'test',
      ledger: ledgerOf(),
      now: Date.now,
      textModels: { research: model },
      // The policy names the model of the test as the research model, and it sets the budgets of the writer of Fast.
      writerPolicy: { ...DEPLOYMENT, research: { provider: model.provider, model: model.model }, tuning: { fast: { writerContextBudget: 9_000, writerCompletionBudget: 4_096 } } },
    });
    const { run, task } = await runAtWriting(providers.writerPolicy);
    expect(run.configuration.tuning).toEqual({ ...RESEARCH_MODE_PRESETS.fast.tuning, writerContextBudget: 9_000, writerCompletionBudget: 4_096 });
    expect(await jobHandler('research.synthesize', providers).handler({ runId: run.id, taskKey: task.taskKey, attempt: task.attempt }, fakeContext())).toMatchObject({ ok: true, result: { version: 1 } });
    expect(model.calls).toHaveLength(1);
    // The request of the writer states the limit of the completion tokens of the run. The evidence of its context is
    // the context of the budget of the run.
    const request = (model.calls[0] as SentCall).request;
    expect(request).toMatchObject({ task: 'report', mode: 'fast', maxCompletionTokens: 4_096 });
    const { ledger } = await service.loadRun(run.id);
    expect(request.messages).toEqual(writerMessages(writerContextOf((ledger as EvidenceLedger).dossier as ResearchDossier, 'fast', 9_000), 'fast'));
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('redelivery after a writer loses its claim streams a new draft version', async () => {
    const firstText = '# An interrupted draft\n\n';
    let loseClaim = false;
    const firstModel = scriptedModel({
      stream: async function* ({ context }) {
        yield firstText;
        await until(async () => deltasOf(await eventsOf(context.runId)).length > 0, 5_000, 'the first committed chunk');
        loseClaim = true;
        await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new ProviderError('cancelled', { ...WRITER_SITE, message: 'The writer lost its claim.' });
      },
    });
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: firstModel } });
    const admitted = createResearchService({ store, configuration: providers.writerPolicy });
    const { id } = await admitted.createRun(OWNER, requestOf());
    const run = await runOf(id);
    const firstRound = await roundOf(run);
    expect((await perform(run, jobs(firstRound.tasks, 'research.branch')[0] as StoredTask, providers)).ok).toBe(true);
    await service.stopResearch(id, { reason: 'sufficient' });
    const frozen = await roundOf(run);
    const writing = await roundOf(frozen.run);
    const task = jobs(writing.tasks, 'research.synthesize')[0] as StoredTask;
    expect(task).toMatchObject({ state: 'intended', input: { version: 1 } });

    const { handler } = jobHandler('research.synthesize', providers, { settings: { ...WORKER_SETTINGS, claimTimeoutSeconds: 1 } });
    const context = fakeContext();
    context.heartbeat = async () => {
      if (loseClaim) throw new FailedTask();
    };
    const params = { runId: id, taskKey: task.taskKey, attempt: task.attempt };
    await expect(handler(params, context)).rejects.toBeInstanceOf(FailedTask);
    const before = await eventsOf(id);
    expect(reportEventsOf(before).map(payloadOf)).toEqual([
      { type: 'report.started', version: 1 },
      { type: 'report.delta', version: 1, offset: 0, text: firstText },
    ]);
    expect(await store.tasks.get(id, task.taskKey)).toMatchObject({ state: 'running' });

    const secondModel = scriptedModel({ pieces: DRAFT_PIECES });
    const resumedProviders = { ...providers, writers: reportWritersOf(providers.writerPolicy, { research: secondModel }) };
    loseClaim = false;
    const result = await jobHandler('research.synthesize', resumedProviders).handler(params, context);
    expect(result).toMatchObject({ ok: true, result: { version: 2 } });
    const events = await eventsOf(id);
    const resumed = reportEventsOf(events.slice(before.length));
    const resumedDeltas = deltasOf(resumed);
    expect(resumed.map((event) => event.type)).toEqual(['report.started', ...resumedDeltas.map((event) => event.type), 'report.completed']);
    expect(resumed[0]).toMatchObject({ type: 'report.started', version: 2 });
    expect(resumedDeltas.every((delta) => delta.version === 2)).toBe(true);
    const [completed] = completedOf(resumed);
    expect(completed).toMatchObject({ version: 2, revised: false, verificationStatus: 'verified' });

    const chunks = deltasOf(events);
    expect(reassembleDraft(1, chunks.filter((delta) => delta.version === 1))).toEqual({ success: true, value: firstText });
    const displayed = reassembleDraft(completed.version, chunks.filter((delta) => delta.version === completed.version));
    expect(displayed).toEqual({ success: true, value: DRAFT_TEXT });
    const { draft, report } = await service.loadRun(id);
    expect(draft).toMatchObject({ version: 2, text: DRAFT_TEXT });
    expect(report).toMatchObject({ id: completed.artifactId, version: 2 });
    if (!displayed.success) throw new Error(displayed.error.message);
    expect(report?.markdown.startsWith(displayed.value.trimEnd())).toBe(true);
  }, DATABASE);

  /**
   * Two deliveries of one record of the synthesis run at the same time. The first streams its text to its end: it does
   * not know that its claim ended, as a process that comes back from a pause does not. `chunkBefore` states the order
   * of its one chunk and the start of the next version by the second delivery.
   */
  async function supersededDelivery(chunkBefore: boolean): Promise<void> {
    // A draft with the sections that the report domain asks for, and another text than the draft of the second delivery.
    const supersededText = [...DRAFT_PIECES.slice(0, 3), 'A Deep run costs $0.422 [S1]. The first delivery wrote this draft.\n'].join('');
    const startOfSecond = async (runId: string) => until(async () => startedVersionsOf(await eventsOf(runId)).includes(2), 5_000, 'the start of the second version');
    const superseded = scriptedModel({
      stream: async function* ({ context }) {
        if (!chunkBefore) await startOfSecond(context.runId);
        yield supersededText;
        if (chunkBefore) await startOfSecond(context.runId);
      },
    });
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: superseded } });
    const { run, task } = await runAtWriting(providers.writerPolicy);
    const params = { runId: run.id, taskKey: task.taskKey, attempt: task.attempt };
    // The second delivery starts its draft only after the first delivery named version 1, so it takes version 2. It
    // waits for the chunk of version 1 when that chunk goes out first.
    const later = tracedOperations(service, async (name) => {
      if (name !== 'startReportDraft') return;
      await until(async () => startedVersionsOf(await eventsOf(run.id)).includes(1), 5_000, 'the start of the first version');
      if (chunkBefore) await until(async () => deltasOf(await eventsOf(run.id)).some((delta) => delta.version === 1), 5_000, 'the chunk of the first version');
    });
    const redeliveredProviders = { ...providers, writers: reportWritersOf(providers.writerPolicy, { research: scriptedModel({ pieces: DRAFT_PIECES }) }) };
    const first = settled(jobHandler('research.synthesize', providers).handler(params, fakeContext()));
    // A redelivery comes after the first delivery started the record.
    await until(async () => (await store.tasks.get(run.id, params.taskKey))?.state === 'running', 5_000, 'the start of the record by the first delivery');
    const second = await settled(jobHandler('research.synthesize', redeliveredProviders, { operations: later }).handler(params, fakeContext()));

    // The first delivery ends as one that lost its claim. The second one stores version 2 and ends the record with it.
    const endedFirst = await first;
    if (endedFirst.ok) throw new Error(`The superseded delivery ended its handler without the error of Absurd: ${JSON.stringify(endedFirst.value)}`);
    expect(endedFirst.error).toBeInstanceOf(FailedTask);
    expect(second).toMatchObject({ ok: true, value: { ok: true, result: { version: 2 } } });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { version: 2 } });

    // After the start of version 2, the stream has the chunks of version 2 only, then its completion. The service
    // refuses a chunk of version 1 that comes after that start, so a client that starts a new draft at each start
    // of a report shows one text.
    const events = await eventsOf(run.id);
    expect(startedVersionsOf(events)).toEqual([1, 2]);
    const chunks = deltasOf(events);
    const [completed] = completedOf(events);
    expect(completed).toMatchObject({ version: 2, revised: false, verificationStatus: 'verified' });
    const secondStart = reportEventsOf(events).findIndex((event) => event.type === 'report.started' && event.version === 2);
    const laterEvents = reportEventsOf(events).slice(secondStart);
    expect(laterEvents.slice(1).filter((event) => event.type !== 'report.delta')).toEqual([completed]);
    expect(deltasOf(laterEvents).every((delta) => delta.version === 2)).toBe(true);

    // The stream got the whole text of version 1 before the start of version 2, or it got no chunk of it.
    const firstChunks = chunks.filter((delta) => delta.version === 1);
    if (chunkBefore) expect(reassembleDraft(1, firstChunks)).toEqual({ success: true, value: supersededText });
    else expect(firstChunks).toEqual([]);

    // Version 1 stored no draft and no report. A client that follows the rules of the stream shows the text of the artifact.
    expect(await storedVersionsOf(run.id)).toEqual([
      { kind: 'report', version: 2 },
      { kind: 'report_draft', version: 2 },
    ]);
    const displayed = reassembleDraft(completed.version, chunks.filter((delta) => delta.version === completed.version));
    expect(displayed).toEqual({ success: true, value: DRAFT_TEXT });
    const { draft, report: artifact } = await service.loadRun(run.id);
    expect(draft).toMatchObject({ version: 2, text: DRAFT_TEXT });
    expect(artifact).toMatchObject({ id: completed.artifactId, version: 2 });
    // The research stopped at the request of a client, so the artifact states a limitation of the coverage after the
    // title. The rest of the artifact is the text that the clients saw. It has no text of the superseded delivery.
    if (!displayed.success) throw new Error(displayed.error.message);
    expect(artifact?.markdown).toContain(displayed.value.slice(DRAFT_TITLE.length).trimEnd());
    expect(artifact?.markdown).not.toContain('The first delivery wrote this draft.');
  }

  test('a delivery that a redelivery superseded stores no report and ends no record: the run keeps the text of the later version', () => supersededDelivery(true), DATABASE);

  test('a delivery that a redelivery superseded publishes no chunk after the later version started', () => supersededDelivery(false), DATABASE);

  test('a redelivery that comes after another delivery stored its draft starts no new version: it gives the result of that report', async () => {
    // The second delivery passed the open record before the first delivery ended it. It asks for its version when the
    // record is still open, and when the record ended.
    for (const order of ['the record is open', 'the record ended'] as const) {
      const atStart = gate();
      const writer = scriptedModel({
        stream: async function* () {
          // The first delivery ends its text when the second one is about to ask for its version.
          yield* DRAFT_PIECES;
          await within(atStart.promise, 5_000, 'the request of a version by the late delivery');
        },
      });
      const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: writer } });
      const { run, task } = await runAtWriting(providers.writerPolicy);
      const params = { runId: run.id, taskKey: task.taskKey, attempt: task.attempt };
      const unused = scriptedModel({
        stream: async function* (): AsyncGenerator<string> {
          throw new Error('The late delivery called the report writer.');
        },
      });
      let late: Promise<TaskOutcome> | undefined;
      const firstOperations = tracedOperations(service, async (name) => {
        if (name === 'endTask' && order === 'the record is open') await settled(late as Promise<TaskOutcome>);
      });
      const lateOperations = tracedOperations(service, async (name) => {
        if (name !== 'startReportDraft') return;
        atStart.open();
        await until(
          async () =>
            order === 'the record is open'
              ? completedOf(await eventsOf(run.id)).length > 0
              : (await store.tasks.get(run.id, params.taskKey))?.state === 'succeeded',
          5_000,
          `${order}: the draft of the first delivery`,
        );
      });
      const redeliveredProviders = { ...providers, writers: reportWritersOf(providers.writerPolicy, { research: unused }) };
      const first = settled(jobHandler('research.synthesize', providers, { operations: firstOperations }).handler(params, fakeContext()));
      // A redelivery comes after the first delivery started the record.
      await until(async () => (await store.tasks.get(run.id, params.taskKey))?.state === 'running', 5_000, 'the start of the record by the first delivery');
      late = jobHandler('research.synthesize', redeliveredProviders, { operations: lateOperations }).handler(params, fakeContext());

      // The late delivery calls no writer. It gives the result of the stored report, and the two deliveries end with
      // that one result: the record keeps the version of the first draft.
      const endedLate = await settled(late);
      const endedFirst = await first;
      expect(unused.calls).toHaveLength(0);
      expect(endedFirst).toMatchObject({ ok: true, value: { ok: true, result: { version: 1 } } });
      expect(endedLate).toMatchObject({ ok: true, value: { ok: true, result: { version: 1 } } });
      if (endedFirst.ok && endedLate.ok) expect(endedLate.value).toEqual(endedFirst.value);
      expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'succeeded', result: { version: 1 } });

      const events = await eventsOf(run.id);
      expect(startedVersionsOf(events)).toEqual([1]);
      expect(completedOf(events)).toHaveLength(1);
      expect(completedOf(events)[0]).toMatchObject({ version: 1, verificationStatus: 'verified' });
      expect(await storedVersionsOf(run.id)).toEqual([
        { kind: 'report', version: 1 },
        { kind: 'report_draft', version: 1 },
      ]);
    }
  }, SLOW);

  test('a redelivery that comes after its record failed starts no draft', async () => {
    const atStart = gate();
    const failing = scriptedModel({
      stream: async function* () {
        // The first delivery fails before its first text when the second one is about to ask for its version.
        await within(atStart.promise, 5_000, 'the request of a version by the late delivery');
        throw new ProviderError('provider_unavailable', { ...WRITER_SITE, message: 'The provider gave no text.' });
      },
    });
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: failing } });
    const { run, task } = await runAtWriting(providers.writerPolicy);
    const params = { runId: run.id, taskKey: task.taskKey, attempt: task.attempt };
    const unused = scriptedModel({ pieces: DRAFT_PIECES });
    const lateOperations = tracedOperations(service, async (name) => {
      if (name !== 'startReportDraft') return;
      atStart.open();
      await until(async () => (await store.tasks.get(run.id, params.taskKey))?.state === 'failed', 5_000, 'the failure of the record');
    });
    const first = settled(jobHandler('research.synthesize', providers).handler(params, fakeContext()));
    // A redelivery comes after the first delivery started the record.
    await until(async () => (await store.tasks.get(run.id, params.taskKey))?.state === 'running', 5_000, 'the start of the record by the first delivery');
    const redeliveredProviders = { ...providers, writers: reportWritersOf(providers.writerPolicy, { research: unused }) };
    const endedLate = await settled(jobHandler('research.synthesize', redeliveredProviders, { operations: lateOperations }).handler(params, fakeContext()));
    expect((await first).ok).toBe(true);

    // The late delivery calls no writer. It gives its refusal, and it changes nothing of the record that failed.
    expect(unused.calls).toHaveLength(0);
    expect(endedLate).toEqual({ ok: true, value: { ok: false, error: { code: 'conflict', path: 'late_delivery', retryable: true } } });
    expect(await store.tasks.get(run.id, params.taskKey)).toMatchObject({ state: 'failed', error: { code: 'provider_unavailable', operation: 'synthesize' } });
    // The first delivery named version 1 before it failed. The late delivery adds no event.
    expect(reportEventsOf(await eventsOf(run.id)).map((event) => event.type)).toEqual(['report.started']);
    expect(await storedVersionsOf(run.id)).toEqual([]);
  }, DATABASE);

  test('a later record starts the next version after a stored draft; after its start the service refuses the chunks and the report of the version before', async () => {
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: scriptedModel({ pieces: DRAFT_PIECES }) } });
    const { run, task } = await runAtWriting(providers.writerPolicy);
    expect(await jobHandler('research.synthesize', providers).handler({ runId: run.id, taskKey: task.taskKey, attempt: task.attempt }, fakeContext())).toMatchObject({ ok: true, result: { version: 1 } });

    // The report of version 1 exists. A delivery of that version gives it, and it publishes no event again.
    const { draft, report } = await service.loadRun(run.id);
    if (draft === null || report === null) throw new Error('The first delivery stored no draft or no report.');
    const delivered = { draft, artifact: report };
    const before = await eventsOf(run.id);
    expect(await service.storeWriterReport(run.id, delivered)).toEqual(report);
    expect(await eventsOf(run.id)).toEqual(before);

    // A record that does not exist gets the refusal of the operations of a task.
    await expect(service.startReportDraft(run.id, { version: 3, taskKey: 'synthesize:no-such-record' })).rejects.toMatchObject({ name: 'ServiceError', code: 'not_found' });

    // The rule of the late delivery is for two deliveries of one record. A new record names a version above the stored
    // draft, and its delivery starts that version: two texts of one run never share a version.
    const objective = { version: 2 };
    const later = (await store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey: jobTaskKey('research.synthesize', run.id, objective, 2), attempt: 2, input: objective })).task;
    expect(await service.startReportDraft(run.id, { version: 2, taskKey: later.taskKey })).toBe(2);

    // After the start of version 2, the service refuses a chunk of version 1 (`conflict`, with the path
    // `draft_superseded`). It publishes a chunk of the new version. The report of version 1 exists, so a delivery of
    // that version gives it again.
    const chunk = (version: number) => ({ type: 'report.delta' as const, version, offset: 0, text: 'A chunk of the draft.' });
    await expect(service.publishEvents(run.id, [chunk(1)])).rejects.toMatchObject({ name: 'ServiceError', code: 'conflict', path: 'draft_superseded' });
    expect(await service.publishEvents(run.id, [chunk(2)])).toHaveLength(1);
    expect(await service.storeWriterReport(run.id, delivered)).toEqual(report);
    const events = await eventsOf(run.id);
    expect(startedVersionsOf(events)).toEqual([1, 2]);
    expect(completedOf(events)).toHaveLength(1);
    expect(deltasOf(events).at(-1)).toMatchObject({ version: 2, offset: 0, text: 'A chunk of the draft.' });

    // The store refuses the report of a version before the last start when the report of that version does not exist.
    const other = await runAtWriting(providers.writerPolicy);
    const third = (await store.tasks.admit({ runId: other.run.id, taskType: 'research.synthesize', taskKey: jobTaskKey('research.synthesize', other.run.id, objective, 2), attempt: 2, input: objective })).task;
    expect(await service.startReportDraft(other.run.id, { version: 2, taskKey: third.taskKey })).toBe(2);
    const unstored = { draft: { ...draft, runId: other.run.id }, artifact: { ...report, runId: other.run.id, id: 'report_not_stored' } };
    await expect(service.storeWriterReport(other.run.id, unstored)).rejects.toMatchObject({ name: 'ServiceError', code: 'conflict', path: 'draft_superseded' });
    expect(await storedVersionsOf(other.run.id)).toEqual([]);
  }, DATABASE);

  test('a delivery names the version of its record when the run committed no version above it', async () => {
    // A retry by the coordinator names its attempt as the minimum of its version. The records of the attempts before
    // ended before they named a version, so the minimum of this record decides.
    const writers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: scriptedModel({ pieces: DRAFT_PIECES }) } });
    const recordOf = async (run: { id: string }, version: number) =>
      (await store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey: jobTaskKey('research.synthesize', run.id, { version }, version), attempt: version, input: { version } })).task;
    const written = await runAtWriting(writers.writerPolicy);
    expect(await jobHandler('research.synthesize', writers).handler({ runId: written.run.id, taskKey: (await recordOf(written.run, 3)).taskKey, attempt: 3 }, fakeContext())).toMatchObject({ ok: true, result: { version: 3 } });

    // The fallback report names the version of its record in the same way.
    const fixture = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const built = await runAtWriting(fixture.writerPolicy);
    expect(await jobHandler('research.synthesize', fixture).handler({ runId: built.run.id, taskKey: (await recordOf(built.run, 2)).taskKey, attempt: 2 }, fakeContext())).toMatchObject({ ok: true, result: { version: 2 } });
  }, DATABASE);

  test('a redelivery gives its refusal when the stored draft has no report', async () => {
    // A delivery of the fallback report stopped after it stored its draft. The draft has no report, so the redelivery
    // has no result to give: it calls no writer and it adds no event.
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run, task } = await runAtWriting(providers.writerPolicy);
    await service.writeFallbackReport(run.id, { version: 1 });
    const unused = scriptedModel({ pieces: DRAFT_PIECES });
    const withWriter = { ...providers, writers: reportWritersOf(providers.writerPolicy, { research: unused }) };
    const ended = await jobHandler('research.synthesize', withWriter).handler({ runId: run.id, taskKey: task.taskKey, attempt: task.attempt }, fakeContext());
    expect(unused.calls).toHaveLength(0);
    expect(ended).toEqual({ ok: false, error: { code: 'conflict', path: 'late_delivery', retryable: true } });
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'failed', error: { code: 'conflict', path: 'late_delivery' } });
    expect(reportEventsOf(await eventsOf(run.id))).toEqual([]);
    expect(await storedVersionsOf(run.id)).toEqual([{ kind: 'report_draft', version: 1 }]);
  }, DATABASE);

  test('a second delivery of the fallback report stores the next version, also when it names the same minimum', async () => {
    // The fallback report names no version in the events. Two deliveries of one record have one minimum, and each
    // version of a draft has one text: the second delivery does not replace the draft of the first one. A minimum
    // above each version that the run committed is the version of the new draft.
    const providers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now });
    const { run } = await runAtWriting(providers.writerPolicy);
    const first = await service.writeFallbackReport(run.id, { version: 1 });
    const second = await service.writeFallbackReport(run.id, { version: 1 });
    const fifth = await service.writeFallbackReport(run.id, { version: 5 });
    expect([first.version, second.version, fifth.version]).toEqual([1, 2, 5]);
    expect(await storedVersionsOf(run.id)).toEqual([
      { kind: 'report_draft', version: 1 },
      { kind: 'report_draft', version: 2 },
      { kind: 'report_draft', version: 5 },
    ]);
  }, DATABASE);

  test('a writer that stops after its first text gives a partial report: the run ends `partial` with a reason for a user', async () => {
    const model = scriptedModel({
      stream: async function* (): AsyncGenerator<string> {
        yield DRAFT_TITLE;
        yield DRAFT_SUMMARY;
        throw new ProviderError('timeout', { ...WRITER_SITE, message: 'The provider did not answer before the deadline of the call.' });
      },
    });
    const worker = await startInProcess({ providers: { textModels: { research: model } } });
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    const events = await eventsOf(created.id);

    // A success with a stopped writer is a partial result. The writer got no new attempt: one task of the synthesis ended.
    expect(jobs(await tasksOf(created.id), 'research.synthesize').map((task) => [task.attempt, task.state])).toEqual([[1, 'succeeded']]);
    expect(model.calls).toHaveLength(1);
    const { draft, report } = await service.loadRun(created.id);
    expect(draft).toMatchObject({ origin: 'writer', completion: 'interrupted', version: 1 });
    expect(report).toMatchObject({ verificationStatus: 'partial' });
    expect(report?.markdown).toContain('Report writing was interrupted');

    // The status agrees with the artifact, and the reason names the cause and no queue, task or code.
    const completed = completedOf(events);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ artifactId: report?.id, version: 1, revised: false, verificationStatus: 'partial' });
    expect(events.at(-2)).toEqual(completed[0]);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because the writer stopped before the end of the draft.' });
    expect(ended).toMatchObject({ status: 'partial' });
    expect(await worker.operations.getReport(OWNER, created.id)).toMatchObject({ id: report?.id, verificationStatus: 'partial' });
    expectUserReason(terminalEventOf(events).reason);
  }, SLOW);

  /**
   * A writer that fails with `code` before the first text of each of its calls. One worker of the test serves the run.
   * The writer has no attempt left, so the fallback report is the report of the run.
   */
  async function assertWriterFailsBeforeText(code: 'provider_unavailable' | 'timeout'): Promise<void> {
    const model = scriptedModel({
      stream: async function* (): AsyncGenerator<string> {
        throw new ProviderError(code, { ...WRITER_SITE, message: 'The provider gave no text.' });
        yield '';
      },
    });
    const worker = await startInProcess({ providers: { textModels: { research: model } } });
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    const events = await eventsOf(created.id);

    // The first draft is number 1, and each new attempt writes the next number. Each attempt names the number of its
    // draft before it calls the writer, and a failure without text stores no draft. The fallback report comes with one
    // completion.
    expect(model.calls).toHaveLength(3);
    expect(reportEventsOf(events).map((event) => (event.type === 'report.started' ? [event.type, event.version] : event.type))).toEqual([
      ['report.started', 1],
      ['report.started', 2],
      ['report.started', 3],
      'report.completed',
    ]);
    const all = await tasksOf(created.id);
    const writing = jobs(all, 'research.synthesize');
    // The three attempts of the writer failed. A fourth task states `fallback`, and it made no call of the writer.
    expect(writing.map((task) => [task.attempt, task.state])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'failed'],
      [1, 'succeeded'],
    ]);
    for (const task of writing.slice(0, 3)) expect(task).toMatchObject({ error: { code, provider: WRITER.provider, operation: 'synthesize', sent: true, retryable: true } });
    expect(writing[3]).toMatchObject({ input: { version: 1, fallback: true, cause: code }, result: { version: 4, origin: 'fallback', writerFailure: code } });

    // The fallback report is the report of the run. Its citations pass their checks, and the run ends `partial` because
    // a report writer did not write it. The reason is a text for a user. The report is above each version that the
    // writer started.
    expect(ended).toMatchObject({ status: 'partial' });
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because a report writer did not write it.' });
    expectUserReason(terminalEventOf(events).reason);
    const { draft, report } = await service.loadRun(created.id);
    expect(draft).toMatchObject({ origin: 'fallback', version: 4 });
    expect(report).toMatchObject({ version: 4, verificationStatus: 'verified' });
    expect(await worker.operations.getReport(OWNER, created.id)).toMatchObject({ id: report?.id });
    expect(jobs(all, 'research.verify').map((task) => [task.attempt, task.state])).toEqual([[1, 'succeeded']]);
  }

  test('a writer whose provider does not answer before the first text gets two new attempts, then the fallback report is the report of a run that ends `partial`', async () => {
    await assertWriterFailsBeforeText('provider_unavailable');
  }, SLOW);

  test('a writer whose call ends at its deadline before the first text gets two new attempts, then the fallback report is the report of a run that ends `partial`', async () => {
    await assertWriterFailsBeforeText('timeout');
  }, SLOW);

  /** The reservation of the writer of the test for one call, in micro-USD. It is above the default limit of a quick run. */
  const RESERVATION_MICRO_USD = 400_000;

  /**
   * A writer that makes its call through the ledger of a run that applies its budget, as an adapter does. Its call
   * reserves `costMicroUsd`. Then it streams the draft of the fixture mode.
   */
  function reservingModel(costMicroUsd: number): ScriptedModel {
    const caller = createProviderCaller({ ledger: PostgresStore.open(admin).providerAttempts.budgeted(Date.now), now: Date.now });
    return scriptedModel({
      stream: (call) =>
        caller.stream(
          call.context,
          { ...WRITER_SITE, reservation: { costMicroUsd, requests: 1 } },
          async function* (): AsyncGenerator<string, void, void> {
            for (const piece of DRAFT_PIECES) yield piece;
          },
        ),
    });
  }

  /** A writer whose provider does not answer: its call sends nothing and waits. The caller ends the call at the deadline of the stage. */
  function stalledModel(): ScriptedModel {
    const caller = createProviderCaller({ ledger: ledgerOf(), now: Date.now });
    return scriptedModel({
      stream: (call) =>
        caller.stream(
          call.context,
          { ...WRITER_SITE, reservation: { costMicroUsd: 0, requests: 1 } },
          async function* (signal): AsyncGenerator<string, void, void> {
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener('abort', () => resolve(), { once: true });
            });
            throw new ProviderError('provider_unavailable', { ...WRITER_SITE, message: 'The provider of the report writer did not answer.', sent: true });
          },
        ),
    });
  }

  test('a writer whose reservation the budget of the run refuses fails the run: the stop reason of the snapshot and the reason of run.terminal state the spend limit', async () => {
    const worker = await startInProcess({ providers: { textModels: { research: reservingModel(RESERVATION_MICRO_USD) } } });
    const { id } = await worker.operations.createRun(CLIENT, requestOf());
    try {
      // The limit of the run is the default limit of a quick run. The writer reserves more than that limit, so the ledger
      // refuses its call before the writer sends anything. The research of the fixture set stays below the limit.
      const limitUsd = (await worker.operations.getRun(CLIENT, id)).limits.maxCostUsd;
      expect(limitUsd).toBeLessThan(RESERVATION_MICRO_USD / 1_000_000);
      const ended = await waitTerminal(id);
      // The research ended because its plan was covered: no limit stopped it. The limit that stopped the report takes the place of that reason.
      const { ledger, draft, report } = await worker.operations.loadRun(id);
      expect(ledger?.dossier).toMatchObject({ stopReason: 'sufficient' });
      expect(ended).toMatchObject({ status: 'failed', stopReason: 'budget' });
      expect(jobs(await tasksOf(id), 'research.synthesize')).toMatchObject([{ state: 'failed', attempt: 1, error: { code: 'budget', retryable: false } }]);
      expect([draft, report]).toEqual([null, null]);
      // The event of the start came before the call of the writer. No chunk and no completion followed it.
      expect(reportEventsOf(await eventsOf(id)).map(payloadOf)).toEqual([{ type: 'report.started', version: 1 }]);

      // The client reads the snapshot of the run and the last event of its log. The snapshot states the cause in its stop reason alone.
      const { run, last } = await clientReads(apiOf(worker), id);
      expect(run).toMatchObject({ id, status: 'failed', stopReason: 'budget' });
      expect(Object.keys(run).filter((key) => /reason|error|cause/i.test(key))).toEqual(['stopReason']);
      expect(last).toEqual({ type: 'run.terminal', payload: { status: 'failed', reason: TERMINAL_REASONS.writerBudget } });
      expectUserReason(last.payload.reason as string);
    } finally {
      if (!isTerminalStatus((await runOf(id)).status)) await worker.operations.cancelRun(CLIENT, id);
    }
  }, SLOW);

  test('a writer that does not answer before the end of the time of its report fails the run: the stop reason of the snapshot and the reason of run.terminal state the time limit', async () => {
    const worker = await startInProcess({ providers: { textModels: { research: stalledModel() } } });
    const { id } = await worker.operations.createRun(CLIENT, requestOf());
    try {
      const ended = await waitTerminal(id, 90_000);
      // The research ended because its plan was covered. The writer sent no text before the end of its time, and no new
      // attempt had time left. The limit that stopped the report takes the place of the reason of the research stop.
      const { ledger, draft, report, synthesisStartedAt } = await worker.operations.loadRun(id);
      expect(ledger?.dossier).toMatchObject({ stopReason: 'sufficient' });
      expect(ended).toMatchObject({ status: 'failed', stopReason: 'deadline' });
      expect(Date.now()).toBeGreaterThanOrEqual(synthesisDeadlineOf(ended, synthesisStartedAt));
      expect(jobs(await tasksOf(id), 'research.synthesize')).toMatchObject([{ state: 'failed', attempt: 1, error: { code: 'timeout', provider: WRITER.provider, operation: 'synthesize', sent: true } }]);
      expect([draft, report]).toEqual([null, null]);
      // The event of the start came before the call of the writer. No chunk and no completion followed it.
      expect(reportEventsOf(await eventsOf(id)).map(payloadOf)).toEqual([{ type: 'report.started', version: 1 }]);

      const { run, last } = await clientReads(apiOf(worker), id);
      expect(run).toMatchObject({ id, status: 'failed', stopReason: 'deadline' });
      expect(Object.keys(run).filter((key) => /reason|error|cause/i.test(key))).toEqual(['stopReason']);
      expect(last).toEqual({ type: 'run.terminal', payload: { status: 'failed', reason: TERMINAL_REASONS.wallClock } });
      expectUserReason(last.payload.reason as string);
    } finally {
      if (!isTerminalStatus((await runOf(id)).status)) await worker.operations.cancelRun(CLIENT, id);
    }
  }, SLOW);

  test('the wall clock of the run ends before a second attempt of the writer: the run fails and admits no new attempt', async () => {
    const providers = providersOf();
    const run = await newRun();
    const first = await roundOf(run);
    const search = jobs(first.tasks, 'research.branch')[0] as StoredTask;
    expect((await perform(run, search, providers)).ok).toBe(true);
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const frozen = await roundOf(run);
    const admitted = await roundOf(frozen.run);
    const task = jobs(admitted.tasks, 'research.synthesize')[0] as StoredTask;
    expect(task.state).toBe('intended');
    // A worker started the first draft, and its call did not end in its budget.
    await endAttempt(run, task.taskKey, TIMED_OUT('synthesize'));
    expect(jobs((await tasksOf(run.id)), 'research.synthesize').map((item) => item.state)).toEqual(['failed']);

    // The wall clock ended before the next round. The loop admits no second attempt, and it fails the run.
    // The time limit stopped the report: it is the stop reason of the run, in the place of the reason of the research stop.
    const late = await roundOf(run, { now: wallClockEndOf(run) + 1 });
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(late.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    expect(late.run).toMatchObject({ status: 'failed', stopReason: 'deadline' });
    expect(jobs(await tasksOf(run.id), 'research.synthesize')).toHaveLength(1);
    const events = await eventsOf(run.id);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.wallClock });
    expectUserReason(terminalEventOf(events).reason);
    expect(reportEventsOf(events)).toEqual([]);
  }, DATABASE);

  test('the verification window excludes new drafting before the run wall clock ends', async () => {
    const run = await newRun({ harness: { type: 'massively_parallel', maxWallClockMs: 20_000 } });
    const first = await roundOf(run);
    expect((await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, providersOf())).ok).toBe(true);
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const frozen = await roundOf(run);
    const { synthesisStartedAt } = await service.loadRun(run.id);
    expect(synthesisStartedAt).toBeNumber();
    const end = synthesisDeadlineOf(run, synthesisStartedAt);
    const final = finalizationDeadlineOf(run, synthesisStartedAt);
    expect(final - Math.min(synthesisStartedAt!, Date.parse(run.createdAt) + 3_000)).toBe(17_000);
    expect(final - end).toBe(3_400);
    expect(final).toBeLessThanOrEqual(wallClockEndOf(run));
    const late = await roundOf(frozen.run, { now: end });
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(jobs(late.tasks, 'research.synthesize')).toEqual([]);
  }, DATABASE);

  /**
   * A run whose research one branch served and that a user stopped. The dossier is frozen, and the loop admitted the
   * synthesis: its task is intended.
   */
  async function runAtSynthesis(): Promise<{ run: ResearchRun; providers: WorkerProviders; admitted: StoredTask[] }> {
    const providers = providersOf();
    const run = await newRun();
    const first = await roundOf(run);
    expect((await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, providers)).ok).toBe(true);
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    await roundOf(run);
    const admitted = await roundOf(run);
    return { run, providers, admitted: admitted.tasks };
  }

  /** Stores the draft of the fallback report as a worker of the fixture mode does, then gives the end of the finalization. */
  async function writeFallback(run: ResearchRun, providers: WorkerProviders, admitted: readonly StoredTask[]): Promise<number> {
    expect((await perform(run, jobs(admitted, 'research.synthesize')[0] as StoredTask, providers)).ok).toBe(true);
    const { synthesisStartedAt } = await service.loadRun(run.id);
    return finalizationDeadlineOf(run, synthesisStartedAt);
  }

  test('the verification has its window: the loop waits for the end of the finalization, the job refuses to start at that end, and the loop fails the run', async () => {
    const { run, providers, admitted } = await runAtSynthesis();
    // A worker of the fixture mode wrote the draft of the fallback report. The round that follows admits its
    // verification, and it waits for the end of the finalization.
    const end = await writeFallback(run, providers, admitted);
    const written = await roundOf(run);
    expect(written.decision).toEqual({ action: 'wait', deadlineAt: new Date(end).toISOString() });
    expect(written.run.status).toBe('verifying');
    const verifying = jobs(written.tasks, 'research.verify');
    expect(verifying.map((task) => task.state)).toEqual(['intended']);

    // The verification starts at the end of its window. It refuses before it reads the draft, and its refusal asks for no
    // new attempt. No event of a report comes.
    expect(await perform(run, verifying[0] as StoredTask, providers, { now: () => end })).toEqual({ ok: false, error: { code: 'report_refused', retryable: false } });
    expect(jobs(await tasksOf(run.id), 'research.verify')).toMatchObject([{ state: 'failed', attempt: 1, error: { code: 'report_refused', retryable: false } }]);
    expect(completedOf(await eventsOf(run.id))).toEqual([]);
    expect(await service.loadRun(run.id)).toMatchObject({ draft: { origin: 'fallback', version: 1 }, report: null });

    // The run is in verification, the end of the finalization passed, and the draft has no report. The loop fails the run.
    // The time limit stopped the report: it is the stop reason of the run, in the place of the reason of the research stop.
    const late = await roundOf(run, { now: end });
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(late.run).toMatchObject({ status: 'failed', stopReason: 'deadline' });
  }, DATABASE);

  test('a draft that has no report at the end of the finalization ends the run: the loop fails with the wall clock and admits no verification', async () => {
    const { run, providers, admitted } = await runAtSynthesis();
    // The draft came a moment before the end of the finalization. The next round of the loop comes at that end.
    const end = await writeFallback(run, providers, admitted);
    const late = await roundOf(run, { now: end });
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(late.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    expect(late.run).toMatchObject({ status: 'failed', stopReason: 'deadline' });
  }, DATABASE);

  test('a verification whose record still runs has the end of the finalization as its deadline: the loop waits until that end, then it fails the run', async () => {
    const { run, providers, admitted } = await runAtSynthesis();
    const end = await writeFallback(run, providers, admitted);
    const verifying = jobs((await roundOf(run)).tasks, 'research.verify')[0] as StoredTask;
    // A worker started the verification. Its record is still running: it did not end, and its lease did not end either.
    await dispatch(run, verifying.taskKey, verifying.taskType);
    await service.startTask(run.id, verifying.taskKey);
    // The loop waits for the end of the finalization, and no report is there at that end. The loop fails the run.
    expect((await roundOf(run)).decision).toEqual({ action: 'wait', deadlineAt: new Date(end).toISOString() });
    expect((await roundOf(run, { now: end })).decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
  }, DATABASE);

  test('a writer whose record still runs after the end of the drafting: the loop waits until the end of the finalization, then it fails the run', async () => {
    const { run, providers, admitted } = await runAtSynthesis();
    const task = jobs(admitted, 'research.synthesize')[0] as StoredTask;
    expect(task.state).toBe('intended');
    // A worker started the draft. Its record is still running: its call did not end, and its lease did not end either.
    await dispatch(run, task.taskKey, task.taskType);
    await service.startTask(run.id, task.taskKey);
    expect(jobs(await tasksOf(run.id), 'research.synthesize').map((item) => item.state)).toEqual(['running']);
    const { synthesisStartedAt } = await service.loadRun(run.id);
    const final = finalizationDeadlineOf(run, synthesisStartedAt);

    // Inside the finalization the loop waits for the writer that runs. The loop does not wait for a deadline that passed.
    const inside = await roundOf(run, { now: final - 1 });
    expect(inside.decision).toEqual({ action: 'wait', deadlineAt: new Date(final).toISOString() });
    const late = await roundOf(run, { now: final });
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(late.run).toMatchObject({ status: 'failed', stopReason: 'deadline' });
  }, DATABASE);

  test('a writer whose call the budget of the run refused fails the run with the stop reason budget, and the event states the limit', async () => {
    const { run, admitted } = await runAtSynthesis();
    const task = jobs(admitted, 'research.synthesize')[0] as StoredTask;
    // The record of the writer ended with the refusal of the budget of the run. The refusal asks for no new attempt.
    await endAttempt(run, task.taskKey, REFUSED_BY_BUDGET);
    expect(jobs(await tasksOf(run.id), 'research.synthesize')).toMatchObject([{ state: 'failed', attempt: 1, error: { code: 'budget', retryable: false } }]);
    const late = await roundOf(run);
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.writerBudget, stopReason: 'budget' });
    expect(late.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    // The research stopped because a user asked for it. The limit that stopped the report takes the place of that reason.
    expect(late.run).toMatchObject({ status: 'failed', stopReason: 'budget' });
    const events = await eventsOf(run.id);
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.writerBudget });
    expectUserReason(terminalEventOf(events).reason);
    // No second attempt and no verification started, and the store has neither a draft nor a report.
    expect(reportEventsOf(events)).toEqual([]);
    expect(jobs(await tasksOf(run.id), 'research.synthesize')).toHaveLength(1);
    expect(jobs(await tasksOf(run.id), 'research.verify')).toEqual([]);
    expect(await service.loadRun(run.id)).toMatchObject({ draft: null, report: null });
  }, DATABASE);

  test('a writer that failed for a cause that no new attempt repairs fails the run, which keeps the stop reason of its research, and the event states its cause', async () => {
    const { run, admitted } = await runAtSynthesis();
    const task = jobs(admitted, 'research.synthesize')[0] as StoredTask;
    await endAttempt(run, task.taskKey, { ok: false, error: { code: 'adapter_error', provider: WRITER.provider, operation: 'synthesize', sent: false, retryable: false } });
    const late = await roundOf(run);
    expect(late.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.noReport });
    // No limit stopped the report: the run keeps the reason why its research stopped.
    expect(late.run).toMatchObject({ status: 'failed', stopReason: 'user_finalize' });
    expect(payloadOf(terminalEventOf(await eventsOf(run.id)))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.noReport });
  }, DATABASE);

  test('a writer whose provider refused its call with a delay that the drafting cannot hold gets no new attempt: the fallback report is the report of a run that ends `partial`', async () => {
    const { run, providers, admitted } = await runAtSynthesis();
    const task = jobs(admitted, 'research.synthesize')[0] as StoredTask;
    // The provider stated a delay of one minute. The drafting of the report has seconds.
    await endAttempt(run, task.taskKey, RATE_LIMITED('synthesize', 60_000));
    const after = await roundOf(run);
    // The loop admits no new attempt of the writer. It admits the task of the fallback report, and the input of that
    // task states the cause.
    expect(after.decision.action).toBe('wait');
    expect(after.writes.filter((write) => write.startsWith('admit:'))).toEqual(['admit:research.synthesize']);
    const writing = jobs(after.tasks, 'research.synthesize');
    expect(writing.map((item) => [item.attempt, item.state, item.input])).toEqual([
      [1, 'failed', { version: 1 }],
      [1, 'intended', { version: 1, fallback: true, cause: 'rate_limited' }],
    ]);
    // A worker stores the fallback report. The run goes to its verification, and it ends `partial`, because a report
    // writer did not write its report.
    expect(await perform(run, writing[1] as StoredTask, providers)).toMatchObject({ ok: true, result: { version: 1, origin: 'fallback', writerFailure: 'rate_limited' } });
    const verifying = await roundOf(run);
    expect(verifying.run.status).toBe('verifying');
    const verification = jobs(verifying.tasks, 'research.verify');
    expect(verification.map((item) => item.state)).toEqual(['intended']);
    expect((await perform(run, verification[0] as StoredTask, providers)).ok).toBe(true);
    const ended = await roundOf(run);
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(ended.run).toMatchObject({ status: 'partial', stopReason: 'user_finalize' });
    expect(payloadOf(terminalEventOf(await eventsOf(run.id)))).toEqual({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because a report writer did not write it.' });
  }, DATABASE);

  test('a writer whose provider refused its call with a short delay gets its next attempt when the delay ended, and not before', async () => {
    const { run, admitted } = await runAtSynthesis();
    const task = jobs(admitted, 'research.synthesize')[0] as StoredTask;
    await endAttempt(run, task.taskKey, RATE_LIMITED('synthesize', 2_000));
    const refusedAt = Date.parse((await store.tasks.get(run.id, task.taskKey) as StoredTask).completedAt as string);
    // The round that follows the refusal admits nothing, and it wakes at the end of the delay.
    const held = await roundOf(run, { now: refusedAt + 500 });
    expect(held.decision).toEqual({ action: 'wait', deadlineAt: new Date(refusedAt + 2_000).toISOString() });
    expect(held.writes.filter((write) => write.startsWith('admit:'))).toEqual([]);
    expect(held.run.status).toBe('synthesizing');
    // At the end of the delay, the loop admits the second attempt of the writer and no fallback.
    const released = await roundOf(run, { now: refusedAt + 2_000 });
    expect(released.writes.filter((write) => write.startsWith('admit:'))).toEqual(['admit:research.synthesize']);
    expect(jobs(released.tasks, 'research.synthesize').map((item) => [item.attempt, item.state, item.input])).toEqual([
      [1, 'failed', { version: 1 }],
      [2, 'intended', { version: 2 }],
    ]);
  }, DATABASE);

  test('a refusal of the writer with `rate_limited` that states no delay holds the next attempt for one second', async () => {
    const { run, admitted } = await runAtSynthesis();
    const task = jobs(admitted, 'research.synthesize')[0] as StoredTask;
    await endAttempt(run, task.taskKey, RATE_LIMITED('synthesize'));
    const refusedAt = Date.parse((await store.tasks.get(run.id, task.taskKey) as StoredTask).completedAt as string);
    const held = await roundOf(run, { now: refusedAt + 999 });
    expect(held.decision).toEqual({ action: 'wait', deadlineAt: new Date(refusedAt + 1_000).toISOString() });
    expect((await roundOf(run, { now: refusedAt + 1_000 })).writes.filter((write) => write.startsWith('admit:'))).toEqual(['admit:research.synthesize']);
  }, DATABASE);

  test('the process refuses to start when its policy names a writer without its adapter, before it opens a queue', async () => {
    const frontier = { provider: 'frontier', model: 'frontier-1' } as const;
    const policy: RunPolicy = { ...OPERATIONS_CONFIGURATION, writerModes: ['default', 'sota'], frontier };
    // The policy offers the `sota` writer on the frontier model, and the process has no model for it.
    const before = workers.length;
    const refusal = await errorOf(() => startInProcess({ providers: { writerPolicy: policy, textModels: { research: scriptedModel({}) } } }));
    expect(refusal).toMatchObject({ name: 'ProviderError', code: 'adapter_error', provider: frontier.provider, operation: 'synthesize', detail: 'configuration.writer.sota', sent: false, retryable: false });
    expect(workers).toHaveLength(before);

    // With its two adapters, the process has one writer for each mode, and each is on the model that the policy names.
    const research = scriptedModel({});
    const sota = scriptedModel({ pieces: DRAFT_PIECES }, frontier);
    const worker = await startInProcess({ providers: { writerPolicy: policy, textModels: { research, frontier: sota } } });
    expect(worker.providers.writers?.map((writer) => writer.selection)).toEqual([
      { mode: 'default', provider: WRITER.provider, model: WRITER.model },
      { mode: 'sota', ...frontier },
    ]);
    // A run that asks for `sota` states that writer in its configuration, and only that model writes its report.
    const created = await worker.operations.createRun(
      OWNER,
      requestOf({ harness: { type: 'massively_parallel', reportWriterMode: 'sota', researchDeadlineMs: 30_000 } }),
    );
    const ended = await waitTerminal(created.id);
    expect(ended).toMatchObject({ status: 'completed', configuration: { writer: { mode: 'sota', ...frontier } } });
    expect(research.calls).toEqual([]);
    expect(sota.calls).toHaveLength(1);
    expect((await service.loadRun(created.id)).draft).toMatchObject({ origin: 'writer', completion: 'complete', text: DRAFT_TEXT });
  }, SLOW);

  test('a process without the writer that the configuration of a run names refuses the report: it writes with no other model', async () => {
    const model = pacedModel();
    const worker = await startInProcess({ providers: { textModels: { research: model } } });
    // Another service admitted the run: its configuration names the model of the fixture provider. The worker has one
    // writer, and it is on another model.
    const created = await newRun();
    expect(created.configuration.writer).toEqual({ mode: 'default', provider: 'fixture', model: 'research-1' });
    expect(await worker.reconcile()).toMatchObject({ coordinators: 1 });

    const ended = await waitTerminal(created.id);
    const events = await eventsOf(created.id);
    // The job refuses before the event of the start and before any call. The refusal names the member of the configuration.
    expect(model.calls).toEqual([]);
    expect(reportEventsOf(events)).toEqual([]);
    expect(jobs(await tasksOf(created.id), 'research.synthesize').map((task) => [task.attempt, task.state])).toEqual([[1, 'failed']]);
    expect(jobs(await tasksOf(created.id), 'research.synthesize')[0]).toMatchObject({
      error: { code: 'adapter_error', provider: 'fixture', operation: 'synthesize', path: 'configuration.writer', sent: false, retryable: false },
    });
    // The run fails with a text for a user, and no report is in the store.
    expect(ended).toMatchObject({ status: 'failed' });
    expect(payloadOf(terminalEventOf(events))).toEqual({ type: 'run.terminal', status: 'failed', reason: TERMINAL_REASONS.noReport });
    expectUserReason(terminalEventOf(events).reason);
    expect(await worker.operations.getReport(OWNER, created.id)).toBeNull();
  }, SLOW);

  test('a call of a writer through the ledger of PostgreSQL records one attempt with the operation `synthesize` and the status `succeeded`', async () => {
    // The adapters of the live mode with a client of the network of the test. The answer of the writer is a stream of
    // the chat protocol: the pieces of the draft, the end of the answer and the end of the stream.
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, unknown>): string =>
      `data: ${JSON.stringify({
        id: 'chatcmpl-scripted',
        object: 'chat.completion.chunk',
        model: MEASURED_CEREBRAS_CONFIGURATION.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage === undefined ? {} : { usage }),
      })}\n\n`;
    const sent: string[] = [];
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      sent.push(String(init?.body ?? ''));
      const body = [...DRAFT_PIECES.map((piece) => chunk({ content: piece })), chunk({}, 'stop', { prompt_tokens: 400, completion_tokens: 120 }), 'data: [DONE]\n\n'].join('');
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    }) as typeof globalThis.fetch;
    const live = makeProviders({ mode: 'live', environment: 'test', ledger: ledgerOf(), now: Date.now, researchApiKey: TEST_KEY, searchApiKey: TEST_KEY, decisionApiKey: TEST_KEY, fetch });
    // The run states the writer of the live process in its configuration.
    const admitted = createResearchService({ store, configuration: live.writerPolicy });
    const created = await admitted.createRun(OWNER, requestOf());
    const run = await runOf(created.id);
    expect(run).toMatchObject({ status: 'queued', configuration: { writer: { mode: 'default', provider: 'cerebras', model: MEASURED_CEREBRAS_CONFIGURATION.model } } });
    // The fixture providers do the research of the run. The research stops after its speculative search.
    const fixtures = providersOf();
    const first = await roundOf(run);
    expect((await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, fixtures)).ok).toBe(true);
    await service.stopResearch(run.id, { reason: 'user_finalize' });
    const frozen = await roundOf(run);
    expect(frozen.decision).toEqual({ action: 'again' });
    const writing = await roundOf(frozen.run);
    const task = jobs(writing.tasks, 'research.synthesize')[0] as StoredTask;
    expect(task.state).toBe('intended');

    await dispatch(run, task.taskKey, task.taskType);
    expect(await perform(run, task, live)).toMatchObject({ ok: true, result: { version: 1, origin: 'writer', completion: 'complete' } });
    // One call of the writer went through the ledger: it is the only attempt of the operation `synthesize`, and it ended.
    expect(sent).toHaveLength(1);
    expect((await attemptsOf(run.id)).filter((attempt) => attempt.operation === 'synthesize')).toEqual([{ provider: 'cerebras', operation: 'synthesize', status: 'succeeded' }]);
    expect((await service.loadRun(run.id)).draft).toMatchObject({ origin: 'writer', text: DRAFT_TEXT });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

/** A call of the retrieval policy that a test scripted: its request and its context. */
interface ScriptedRetrieval {
  readonly request: RetrievalRequest;
  readonly context: CallContext;
}

/** The outcome of a search of a test: one source with one passage of visible text. */
function outcomeOf(name: string): RetrievalOutcome {
  const snippet = `The source ${name} states the cost of a research run.`;
  const url = `https://fixture.example.org/pool/${name}`;
  const result: RetrievedResult = {
    url,
    title: `The source ${name}`,
    snippet,
    provider: 'fixture',
    retrievedAt: new Date().toISOString(),
    rank: 0,
    canonicalUrl: url,
    contentHash: contentHashOf(snippet),
    captureType: 'search_excerpt',
    repeated: false,
  };
  return { results: [result], refused: 0, duplicates: 0, attempts: [], durationMs: 1 };
}

/**
 * The providers of the fixture mode with a retrieval that a test scripts. Each call goes to `answer` with its index
 * in the order of the calls. `calls` notes each call.
 */
function scriptedRetrieval(
  base: WorkerProviders,
  answer: (call: ScriptedRetrieval & { readonly index: number }) => Promise<RetrievalOutcome>,
): { providers: WorkerProviders; calls: ScriptedRetrieval[] } {
  const calls: ScriptedRetrieval[] = [];
  const policy = base.retrieval;
  const retrieval: RetrievalPolicy = {
    default: policy.default,
    complementary: policy.complementary,
    refusedLinks: policy.refusedLinks,
    retrieve: async (request, context) => {
      const index = calls.length;
      calls.push({ request, context });
      return answer({ request, context, index });
    },
  };
  return { providers: { ...base, retrieval }, calls };
}

/** Admits the task of a branch with `queries` for a run in its research, as the coordinator admits it. No plan guides it. */
async function branchTask(run: ResearchRun, queries: readonly string[]): Promise<StoredTask> {
  const input: BranchInput = { branchId: 'b-pool', objective: 'Find the cost of a research run.', queries: [...queries], round: 1 };
  await service.advanceRun(run.id, { to: 'researching' });
  return (await store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey: jobTaskKey('research.branch', run.id, input, 1), attempt: 1, input: { ...input } })).task;
}

describe('the searches of one branch of the plan: a bounded pool and the evidence of each query', () => {
  test('the searches of a branch start together within the limit of the pool, and the next query starts when one ends', async () => {
    const run = await newRun();
    // A branch with six queries. Each search ends when the test opens its gate.
    const queries = range(1, 6).map((number) => `pool query ${number}`);
    const task = await branchTask(run, queries);
    const started = queries.map(() => gate());
    const ends = queries.map(() => gate());
    const scripted = scriptedRetrieval(providersOf(), async ({ index }) => {
      started[index]?.open();
      await ends[index]?.promise;
      return outcomeOf(`q${index}`);
    });
    const done = perform(run, task, scripted.providers);
    try {
      // Four searches are in flight together. The other two wait for a place in the pool, and the ledger has no evidence.
      for (const start of started.slice(0, 4)) await within(start.promise, 10_000, 'the start of a search of the pool');
      await sleep(100);
      expect(scripted.calls.map((call) => call.request.query)).toEqual(queries.slice(0, 4));
      expect((await service.loadRun(run.id)).ledger).toBeNull();

      // The first search ends. Its evidence goes to the ledger at once, and the fifth query starts.
      ends[0]?.open();
      await within(started[4]?.promise as Promise<void>, 10_000, 'the start of the fifth search');
      expect(scripted.calls.map((call) => call.request.query)).toEqual(queries.slice(0, 5));
      const early = await until(async () => {
        const ledger = (await service.loadRun(run.id)).ledger;
        return ledger?.batchIds.includes(`${task.taskKey}:q0`) ? ledger : undefined;
      }, 10_000, 'the evidence of the first query in the ledger');
      expect(early.sources.map((source) => source.url)).toEqual(['https://fixture.example.org/pool/q0']);
      // The task did not end: its other searches are in flight.
      expect(early.batchIds).toEqual([`${task.taskKey}:q0`]);
    } finally {
      for (const end of ends) end.open();
    }

    // Each query ends. The task records the evidence of each one and then the evidence of the branch.
    const outcome = await within(done, 20_000, 'the end of the branch');
    expect(outcome).toMatchObject({ ok: true, result: { sources: 6, failedQueries: [] } });
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    // The queries that ended together can record their batches in any order. The batch of the branch is the last.
    expect([...ledger.batchIds].sort()).toEqual([...queries.map((_, index) => `${task.taskKey}:q${index}`), task.taskKey].sort());
    expect(ledger.batchIds.at(-1)).toBe(task.taskKey);
    expect(ledger.sources).toHaveLength(6);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the evidence of a fast search is in the ledger before a slow search of the same branch ends', async () => {
    // Two documents of the fixture set: one for each query of the branch. The search of the first query gives no answer
    // until the test opens its gate.
    const fixtures: FixtureSetInput = {
      ...DEFAULT_FIXTURE_SET,
      name: 'coordinator-test-with-a-slow-search-and-a-fast-search',
      documents: [
        ...DEFAULT_FIXTURE_SET.documents,
        {
          id: 'pool-slow',
          url: 'https://fixture.example.org/pool-slow',
          title: 'The slow source of a cost',
          keywords: ['poolslowtoken'],
          snippet: 'The slow source states a cost of 3 cents.',
          content: 'The slow source states a cost of 3 cents. It answers after a delay.',
        },
        {
          id: 'pool-fast',
          url: 'https://fixture.example.org/pool-fast',
          title: 'The fast source of a cost',
          keywords: ['poolfasttoken'],
          snippet: 'The fast source states a cost of 5 cents.',
          content: 'The fast source states a cost of 5 cents. It answers at once.',
        },
      ],
      cases: DEFAULT_FIXTURE_SET.cases,
    };
    const base = providersOf(fixtures);
    const slowStarted = gate();
    const releaseSlow = gate();
    const policy = base.retrieval;
    const retrieval: RetrievalPolicy = {
      ...policy,
      retrieve: async (request, context) => {
        if (request.query === 'poolslowtoken') {
          slowStarted.open();
          await releaseSlow.promise;
        }
        return policy.retrieve(request, context);
      },
    };
    const run = await newRun();
    const task = await branchTask(run, ['poolslowtoken', 'poolfasttoken']);
    const done = perform(run, task, { ...base, retrieval });
    try {
      await within(slowStarted.promise, 10_000, 'the start of the slow search');
      // The fast search ended. Its source and its passage are in the ledger, and the slow search is still in flight.
      const early = await until(async () => {
        const ledger = (await service.loadRun(run.id)).ledger;
        return ledger?.batchIds.includes(`${task.taskKey}:q1`) ? ledger : undefined;
      }, 10_000, 'the evidence of the fast search in the ledger');
      expect(early.sources.map((source) => source.url)).toEqual(['https://fixture.example.org/pool-fast']);
      expect(early.batchIds).toEqual([`${task.taskKey}:q1`]);
    } finally {
      releaseSlow.open();
    }
    const outcome = await within(done, 20_000, 'the end of the branch');
    expect(outcome).toMatchObject({ ok: true, result: { sources: 2, failedQueries: [] } });
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect(ledger.batchIds).toEqual([`${task.taskKey}:q1`, `${task.taskKey}:q0`, task.taskKey]);
    expect([...ledger.sources.map((source) => source.url)].sort()).toEqual(['https://fixture.example.org/pool-fast', 'https://fixture.example.org/pool-slow']);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a timeout of one query does not discard the results of the other queries, and a branch whose each query fails ends with the first error', async () => {
    const run = await newRun();
    const queries = ['pool query one', 'pool query two', 'pool query three'];
    const task = await branchTask(run, queries);
    const scripted = scriptedRetrieval(providersOf(), async ({ index }) => {
      if (index === 0) throw new ProviderError('timeout', { provider: 'fixture', operation: 'search', message: 'The provider did not answer before the deadline of the call.' });
      return outcomeOf(`q${index}`);
    });

    // The task succeeds with the evidence of the two other queries. Its result names the query that failed.
    const outcome = await perform(run, task, scripted.providers);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        sources: 2,
        failedQueries: [{ query: queries[0], error: { code: 'timeout', provider: 'fixture', operation: 'search', sent: true, retryable: true } }],
      },
    });
    const ledger = (await service.loadRun(run.id)).ledger as EvidenceLedger;
    expect([...ledger.batchIds].sort()).toEqual([`${task.taskKey}:q1`, `${task.taskKey}:q2`, task.taskKey].sort());
    expect(ledger.batchIds.at(-1)).toBe(task.taskKey);
    expect([...ledger.sources.map((source) => source.url)].sort()).toEqual(['https://fixture.example.org/pool/q1', 'https://fixture.example.org/pool/q2']);
    await service.cancelRun(OWNER, run.id);

    // Each query of another branch fails. The task fails with the error of its first query, so the coordinator decides on a new attempt.
    const other = await newRun();
    const failing = await branchTask(other, queries);
    const allFail = scriptedRetrieval(providersOf(), async ({ index }) => {
      throw new ProviderError(index === 0 ? 'provider_unavailable' : 'timeout', { provider: 'fixture', operation: 'search', message: 'The provider did not answer.' });
    });
    expect(await perform(other, failing, allFail.providers)).toMatchObject({
      ok: false,
      error: { code: 'provider_unavailable', provider: 'fixture', operation: 'search', sent: true, retryable: true },
    });
    expect((await service.loadRun(other.id)).ledger).toBeNull();
    await service.cancelRun(OWNER, other.id);
  }, DATABASE);
});

interface SentSearch {
  readonly request: SearchRequest;
  readonly context: CallContext;
  /** The time of the call at the clock of the system. */
  readonly at: number;
}

/** A search adapter of a test, in the form that the retrieval policy takes. It notes each call and it answers one result. */
function scriptedSearch(name: 'parallel' | 'exa'): PolicyProvider & { readonly calls: SentSearch[] } {
  const calls: SentSearch[] = [];
  const search: SearchProvider = {
    async search(request, context) {
      calls.push({ request, context, at: Date.now() });
      return [{ url: `https://search.example.org/${name}/${encodeURIComponent(request.query)}`, title: `A result of ${name}`, snippet: `A page that ${name} found for the query "${request.query}".` }];
    },
  };
  return { name, search, calls };
}

describe('the purpose of each query before its dispatch: a policy with two adapters that a script controls', () => {
  test('each query has one of the four purposes, the purpose selects the provider, and a query that two branches state makes one search', async () => {
    // The documented configuration: the default adapter serves `broad`, and the complementary adapter serves the other three purposes.
    const first = scriptedSearch('parallel');
    const second = scriptedSearch('exa');
    const policy = createRetrievalPolicy({ default: first, complementary: second, configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION, reserve: (): string => randomUUID(), now: Date.now });
    const sent: { query: string; purpose: RetrievalPurpose }[] = [];
    const retrieve = policy.retrieve.bind(policy);
    const base = providersOf(PURPOSE_FIXTURES);
    const model = base.research;
    const analyzed: string[] = [];
    const providers: WorkerProviders = {
      ...base,
      retrieval: {
        ...policy,
        retrieve: (request, context) => {
          sent.push({ query: request.query, purpose: request.purpose ?? 'broad' });
          return retrieve(request, context);
        },
      },
      research: {
        plan: model.plan,
        extract: model.extract,
        analyze: (input, context) => {
          analyzed.push(input.objective);
          return model.analyze(input, context);
        },
      },
    };
    const run = await newRun({ topic: PURPOSE_QUESTION });

    // The speculative search goes through the retrieval with the purpose `broad`, and it makes no analysis.
    const opening = await roundOf(run);
    for (const task of opening.tasks) await perform(run, task, providers);
    expect(sent).toEqual([{ query: PURPOSE_QUESTION, purpose: 'broad' }]);
    expect(analyzed).toEqual([]);

    // The branches of the plan. One branch states the purposes of its four queries. The other states none, so a rule
    // sets them. Its first query is the first query of the other branch with other spaces.
    const planned = await roundOf(opening.run);
    const branches = planBranches(planned.tasks);
    expect(branches.map((task) => [task.input?.queries, task.input?.queryPurposes, task.input?.critical])).toEqual([
      [['deep research cost model', 'how does a search request spend money', 'research cost model 2026', 'synthesis cost'], ['broad', 'semantic', 'niche', 'independent'], true],
      [['search pricing per request 2026'], ['niche'], true],
    ]);
    for (const task of branches) expect((await perform(run, task, providers)).ok).toBe(true);

    // Each call states one of the four purposes, and the run uses the four.
    expect(sent.slice(1).map((call) => call.purpose)).toEqual(['broad', 'semantic', 'niche', 'independent', 'niche']);
    // A query that two branches state makes one search: the run made one call for each of its five queries.
    expect(sent.slice(1).map((call) => call.query)).toEqual(['deep research cost model', 'how does a search request spend money', 'research cost model 2026', 'synthesis cost', 'search pricing per request 2026']);
    expect(new Set(sent.map((call) => call.query)).size).toBe(sent.length);
    // The purpose selects the provider, and the query goes to that provider only: one call of an adapter for each call of the policy.
    const calls = [...first.calls.map((call) => ({ role: 'default' as const, call })), ...second.calls.map((call) => ({ role: 'complementary' as const, call }))];
    expect(calls).toHaveLength(sent.length);
    for (const [index, call] of sent.entries()) {
      const role = DOCUMENTED_RETRIEVAL_CONFIGURATION.purposes[call.purpose];
      const made = calls.filter((item) => item.call.request.query === call.query);
      expect(made.map((item) => item.role)).toEqual([role]);
      expect(calls[index]?.call.request).toEqual({ query: call.query, mode: 'fast' });
    }
    expect(first.calls.map((call) => call.request.query)).toEqual([PURPOSE_QUESTION, 'deep research cost model']);
    expect(second.calls.map((call) => call.request.query)).toEqual(['how does a search request spend money', 'research cost model 2026', 'synthesis cost', 'search pricing per request 2026']);

    // The second argument of each call of an adapter is the context of the call of the task. Its deadline is the end of
    // the budget of the call or the end of the stage of the research, whichever comes first.
    const stageEnd = Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs;
    for (const { call } of calls) {
      expect(Object.keys(call.context).sort()).toEqual(['deadlineMs', 'reservationId', 'runId', 'signal', 'taskId', 'traceId']);
      expect(call.context).toMatchObject({ runId: run.id, taskId: expect.any(String) });
      expect(call.context.signal).toBeInstanceOf(AbortSignal);
      expect(call.context.deadlineMs).toBeGreaterThan(call.at);
      expect(call.context.deadlineMs).toBeLessThanOrEqual(call.at + WORKER_SETTINGS.callBudgetMs);
      expect(call.context.deadlineMs).toBeLessThanOrEqual(stageEnd);
    }
    // The analysis ran for each branch of the plan and for no other search.
    expect(analyzed).toEqual(['Find the cost of a research run with queries of four purposes.', 'Find the cost of a research run with queries whose purpose a rule sets.']);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('two clocks in one process end the calls at once: an adapter that reads another clock than the handler answers `timeout`', async () => {
    const run = await newRun();
    const first = await roundOf(run);
    const search = jobs(first.tasks, 'research.branch')[0] as StoredTask;
    // The adapters read a clock that is one day ahead of the clock of the handler. The deadline of the call is then in the past.
    const ahead = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: (): number => Date.now() + 86_400_000 });
    expect(await perform(run, search, ahead)).toMatchObject({ ok: false, error: { code: 'timeout', provider: 'fixture', operation: 'search' } });
    expect((await service.loadRun(run.id)).ledger).toBeNull();
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);
});

/** U+FFFD: the character that a store keeps in the place of a character that it cannot keep. */
const REPLACEMENT = String.fromCharCode(0xfffd);

/** A run whose dossier froze after its speculative search, with the first attempt of its synthesis admitted and not started. */
async function runAtWriting(configuration: DeploymentConfiguration = DEPLOYMENT): Promise<{ run: ResearchRun; task: StoredTask }> {
  const run = await runOf((await createResearchService({ store, configuration }).createRun(OWNER, requestOf())).id);
  const first = await roundOf(run);
  expect((await perform(run, jobs(first.tasks, 'research.branch')[0] as StoredTask, providersOf())).ok).toBe(true);
  await service.stopResearch(run.id, { reason: 'user_finalize' });
  const frozen = await roundOf(run);
  expect(frozen.decision).toEqual({ action: 'again' });
  const writing = await roundOf(frozen.run);
  const task = jobs(writing.tasks, 'research.synthesize')[0] as StoredTask;
  expect(task.state).toBe('intended');
  return { run, task };
}

describe('the rule of the store: the record of a task, the error of an attempt and the payload of an event', () => {
  test('the input, the result and the error of a task record pass the rule of the store before the record changes', async () => {
    const run = await newRun();
    await service.advanceRun(run.id, { to: 'researching' });
    const base = { runId: run.id, taskType: 'research.branch', attempt: 1 } as const;
    // The input of a task. The coordinator admits a task through the store, in the transaction of its round.
    for (const [name, character] of [
      ['nul', NUL],
      ['lone', LONE_SURROGATE],
    ] as const) {
      const input = { branchId: `b-${name}`, objective: `Find the cost of a run ${character} today.`, queries: ['deep research cost model'], round: 1 };
      // The class of the error lets the coordinator tell a refusal of the store from a failure of the database.
      await expect(store.tasks.admit({ ...base, taskKey: `rule-input-${name}`, input })).rejects.toMatchObject({ name: 'GuardedValueError', code: 'invalid' });
      await expect(store.tasks.admit({ ...base, taskKey: `rule-input-deep-${name}`, input: { branchId: 'b', objective: 'Find the cost.', queries: ['a query'], extra: { nested: [character] } } })).rejects.toMatchObject({
        name: 'GuardedValueError',
        code: 'invalid',
      });
    }
    const records = await admin.query<{ task_key: string }>('select task_key from research_run_tasks where run_id = $1', [run.id]);
    expect(records.rows.some((row) => row.task_key.startsWith('rule-input'))).toBe(false);

    // A task that a worker started. Each outcome with a text that the store refuses leaves the record as it is.
    const input = { branchId: 'b-rule', objective: 'Find the cost of a research run.', queries: ['deep research cost model'], round: 1 };
    const task = (await store.tasks.admit({ ...base, taskKey: jobTaskKey('research.branch', run.id, input, 1), input })).task;
    await dispatch(run, task.taskKey, task.taskType);
    await service.startTask(run.id, task.taskKey);
    const unstorable: readonly [string, TaskOutcome][] = [
      ['result', { ok: true, result: { notes: `A note ${NUL} in its middle.` } }],
      ['result', { ok: true, result: { nested: ['a text', { deep: LONE_SURROGATE }] } }],
      ['error', { ok: false, error: { code: 'timeout', message: `No answer ${NUL}.` } }],
      ['error', { ok: false, error: { code: 'timeout', detail: `at ${LONE_SURROGATE}` } }],
    ];
    for (const [member, outcome] of unstorable) {
      await expect(service.endTask(run.id, task.taskKey, outcome)).rejects.toMatchObject({ name: 'ServiceError', code: 'invalid_request', path: expect.stringMatching(new RegExp(`^${member}(\\[|\\.|$)`)) });
      // The service refuses the value before the store. The store refuses it too, on its own.
      const value = outcome.ok ? outcome.result : outcome.error;
      await expect(outcome.ok ? store.tasks.complete(run.id, task.taskKey, value) : store.tasks.fail(run.id, task.taskKey, value)).rejects.toMatchObject({ name: 'GuardedValueError', code: 'invalid' });
      const record = await store.tasks.get(run.id, task.taskKey);
      expect(record).toMatchObject({ state: 'running' });
      expect([record?.result ?? null, record?.error ?? null]).toEqual([null, null]);
    }
    // An outcome with U+FFFD in the place of each refused character goes to the store.
    expect(await service.endTask(run.id, task.taskKey, { ok: true, result: { notes: `A note ${REPLACEMENT} in its middle.` } })).toMatchObject({ state: 'succeeded' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch states no text that the store refuses in its result: a follow-up query and notes with such a text stay out', async () => {
    const run = await newRun();
    const task = await branchTask(run, ['pool query one']);
    const base = providersOf();
    const model = base.research;
    const providers: WorkerProviders = {
      ...base,
      research: {
        ...model,
        analyze: async () => ({ followUpQueries: [`a query ${NUL} with a NUL`, 'a query that is a search request', `a query ${LONE_SURROGATE} alone`], notes: `Notes of the analysis ${NUL}.` }),
      },
    };
    // The handler writes the outcome of the task. The result keeps the query that is a search request and no note.
    const outcome = await perform(run, task, providers);
    expect(outcome).toMatchObject({ ok: true, result: { followUpQueries: ['a query that is a search request'], notes: '' } });
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'succeeded', result: { followUpQueries: ['a query that is a search request'], notes: '' } });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the error of a provider attempt keeps the rule of the store: the ledger has the codes, and its message has U+FFFD in the place of each refused character', async () => {
    const run = await newRun();
    const caller = createProviderCaller({ ledger: ledgerOf(), now: Date.now });
    const site = { provider: 'fixture', operation: 'search' } as const;
    const spec = { ...site, reservation: { costMicroUsd: 1_000, requests: 1 } };
    const quoted = `Unrecognized token "${NUL}" in JSON at position 4${LONE_SURROGATE}`;
    // An error that the adapter did not classify quotes the text of an answer.
    const failure = await errorOf<ProviderError>(() =>
      caller(callContext(run.id), spec, async () => {
        throw new Error(quoted);
      }),
    );
    expect(failure).toMatchObject({ name: 'ProviderError', code: 'adapter_error', ...site, sent: true, retryable: false });
    expect(failure.message).toContain(storableText(quoted));
    expect(hasUnstorableText(failure.message)).toBe(false);
    const attempts = async (): Promise<{ status: string; error: { code: string; message: string; sent: boolean; retryable: boolean } }[]> =>
      (await admin.query<{ status: string; error: { code: string; message: string; sent: boolean; retryable: boolean } }>('select status, error from provider_attempts where run_id = $1 order by start_seq', [run.id])).rows;
    expect(await attempts()).toEqual([{ status: 'failed', error: { code: 'adapter_error', message: failure.message, sent: true, retryable: false } }]);
    expect(hasUnstorableText((await attempts())[0]?.error.message ?? NUL)).toBe(false);
    // The module of the errors loads no other module, so it has its own copy of the rule of the store. Each text gives
    // the message that `storableText` of the evidence domain states: U+0000 and each lone surrogate become U+FFFD, and
    // a pair of surrogates stays.
    const low = String.fromCharCode(0xdfff);
    const withNul = `Start ${NUL}`;
    const texts = ['', 'A message without a refused character.', withNul, `${LONE_SURROGATE} at the start`, `At the end ${low}`, `Both ${NUL} and ${LONE_SURROGATE}${low}`, `${NUL.repeat(3)}${LONE_SURROGATE}`, `Two pairs ${LONE_SURROGATE}${low}${LONE_SURROGATE}${low} stay`];
    for (const text of texts) {
      const error = toProviderError(new Error(text), site);
      expect(error.message, text).toBe(`The adapter raised an error that it did not classify: ${storableText(text)}`);
      expect(hasUnstorableText(error.message), text).toBe(false);
    }
    expect(toProviderError(new Error(withNul), site).message).toBe(`The adapter raised an error that it did not classify: Start ${REPLACEMENT}`);
    expect(toProviderError(new Error(texts[7] as string), site).message).toBe(`The adapter raised an error that it did not classify: Two pairs ${LONE_SURROGATE}${low}${LONE_SURROGATE}${low} stay`);

    // An adapter that classifies its error states its message. The ledger keeps that message with the rule of the store.
    const classified = await errorOf<ProviderError>(() =>
      caller(callContext(run.id), spec, async () => {
        throw new ProviderError('invalid_response', { ...site, message: `The answer states ${NUL} at its start and ${LONE_SURROGATE} at its end.` });
      }),
    );
    expect(classified.message).toBe('The answer states \u0000 at its start and \ud83d at its end.');
    expect(await attempts()).toEqual([
      { status: 'failed', error: { code: 'adapter_error', message: failure.message, sent: true, retryable: false } },
      { status: 'failed', error: { code: 'invalid_response', message: `The answer states ${REPLACEMENT} at its start and ${REPLACEMENT} at its end.`, sent: true, retryable: false } },
    ]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('the payload of an event: the store refuses a value with a text that it cannot keep, and the run keeps its events', async () => {
    const run = await newRun();
    const before = await eventsOf(run.id);
    // The database refuses a value of JSON with U+0000 (22P05) and with a lone surrogate (22P02). The store gives each one
    // the error of its class `invalid`, and the service gives it in its typed form `internal_error`. The service has no
    // refusal of its own for an event: a job passes the rule of the store before its call. The next test proves it for
    // the job of the writer.
    const chunk = (character: string): { type: 'report.delta'; version: 1; offset: 0; text: string } => ({ type: 'report.delta', version: 1, offset: 0, text: `A chunk ${character} of a draft.` });
    for (const [character, state] of [
      [NUL, '22P05'],
      [LONE_SURROGATE, '22P02'],
    ] as const) {
      await expect(store.events.append(run.id, [chunk(character)], { at: new Date().toISOString() })).rejects.toMatchObject({
        name: 'PersistenceError',
        code: 'invalid',
        cause: { code: state },
      });
      await expect(service.publishEvents(run.id, [chunk(character)])).rejects.toMatchObject({
        name: 'ServiceError',
        code: 'internal_error',
        cause: { name: 'PersistenceError', code: 'invalid' },
      });
      expect(await eventsOf(run.id)).toEqual(before);
    }
    // A payload with U+FFFD in the place of each refused character goes to the store.
    expect(await service.publishEvents(run.id, [{ type: 'report.delta', version: 1, offset: 0, text: `A chunk ${REPLACEMENT} of a draft.` }])).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a writer that streams U+0000 or a lone surrogate gives a report that the store keeps: each one becomes U+FFFD in the events, in the draft and in the artifact', async () => {
    const model = scriptedModel({
      stream: async function* (): AsyncGenerator<string> {
        // The refused characters are inside the sentences of the draft.
        yield DRAFT_TITLE;
        yield `## Executive summary\n\nRetrieval is nearly half${NUL} of the research cost [S1].\n\n`;
        yield `## Direct answer\n\nA Deep run costs $0.422 ${LONE_SURROGATE}[S1].\n`;
      },
    });
    const worker = await startInProcess({ providers: { textModels: { research: model } } });
    // Each payload that the job publishes, at the call that publishes it.
    const published: RunEventPayload[] = [];
    const publish = worker.operations.publishEvents.bind(worker.operations);
    (worker.operations as { publishEvents: ResearchOperations['publishEvents'] }).publishEvents = async (...args) => {
      published.push(...args[1]);
      return publish(...args);
    };
    const created = await worker.operations.createRun(OWNER, requestOf());
    const ended = await waitTerminal(created.id);
    const expected = `${DRAFT_TITLE}## Executive summary\n\nRetrieval is nearly half${REPLACEMENT} of the research cost [S1].\n\n## Direct answer\n\nA Deep run costs $0.422 ${REPLACEMENT}[S1].\n`;
    // The job passes the rule of the store before each call: no payload holds a character that the store refuses.
    expect(published.map(({ type }) => type)).toContain('report.delta');
    expect(unstorableTextPath(published, 'payloads')).toBeNull();
    // The draft passed the rule of the store, so the run goes on to its report.
    expect(ended).toMatchObject({ status: 'completed' });
    const { draft, report } = await service.loadRun(created.id);
    expect(draft).toMatchObject({ origin: 'writer', completion: 'complete', text: expected });
    // The artifact has the same text, with the two citations and the sections of the report.
    expect(report?.markdown).toContain(`A Deep run costs $0.422 ${REPLACEMENT}[S1].`);
    expect(report).toMatchObject({ verificationStatus: 'verified' });
    expect(hasUnstorableText(report?.markdown ?? NUL)).toBe(false);
    // The events of the chunks state the same text as the draft, with the offset of each batch.
    const deltas = deltasOf(await eventsOf(created.id));
    expect(deltas.map((delta) => delta.text).join('')).toBe(expected);
    let offset = 0;
    for (const delta of deltas) {
      expect(delta.offset).toBe(offset);
      offset += codePoints(delta.text);
    }
    expect(jobs(await tasksOf(created.id), 'research.synthesize')[0]).toMatchObject({ state: 'succeeded' });
  }, SLOW);
});

describe('the end of a run: an event and a result that come after `run.terminal`', () => {
  test('no event follows `run.terminal`: the service refuses a late event, and a job that a queue delivers late ends with `run_terminal` and makes no call', async () => {
    const run = await newRun();
    const first = await roundOf(run);
    const plan = jobs(first.tasks, 'research.plan')[0] as StoredTask;
    // A queue has the task of the plan when a client cancels the run.
    await dispatch(run, plan.taskKey, plan.taskType);
    expect(await service.cancelRun(OWNER, run.id)).toMatchObject({ status: 'cancelled' });
    const events = await eventsOf(run.id);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'cancelled' });

    await expect(service.publishEvents(run.id, [{ type: 'report.delta', version: 1, offset: 0, text: 'A chunk that comes late.' }])).rejects.toMatchObject({ name: 'ServiceError', code: 'run_terminal' });
    // A worker receives the task after the end of the run. The handler closes the record with the reason, and it calls no provider.
    expect(await perform(run, plan, providersOf())).toEqual({ ok: false, error: { code: 'run_terminal' } });
    expect(await store.tasks.get(run.id, plan.taskKey)).toMatchObject({ state: 'failed', error: { code: 'run_terminal' } });
    // No report starts after the end of the run. The record of the task ended too: the end of the run is the reason.
    await expect(service.startReportDraft(run.id, { version: 1, taskKey: plan.taskKey })).rejects.toMatchObject({ name: 'ServiceError', code: 'run_terminal' });
    expect((await attemptsOf(run.id)).filter((attempt) => attempt.operation === 'plan')).toEqual([]);
    expect(await eventsOf(run.id)).toEqual(events);
  }, DATABASE);

  test('a task that was in flight at the end of the run records its result for the diagnostics only: the ledger and the events do not change', async () => {
    const run = await newRun();
    const first = await roundOf(run);
    const search = jobs(first.tasks, 'research.branch')[0] as StoredTask;
    // The call of the speculative search gives no answer until the test opens its gate.
    const started = gate();
    const release = gate();
    const scripted = scriptedRetrieval(providersOf(), async () => {
      started.open();
      await release.promise;
      return outcomeOf('late');
    });
    const done = perform(run, search, scripted.providers);
    try {
      await within(started.promise, 10_000, 'the start of the search that the test holds');
      // A client cancels the run while the search is in flight.
      expect(await service.cancelRun(OWNER, run.id)).toMatchObject({ status: 'cancelled' });
    } finally {
      release.open();
    }
    // The search ends. The task records what it did, and its outcome states that the run stopped before it ended.
    expect(await within(done, 10_000, 'the end of the search')).toMatchObject({ ok: true, result: { outcome: 'late', sources: 1, notes: 'The research of the run stopped before the task ended.' } });
    expect(await store.tasks.get(run.id, search.taskKey)).toMatchObject({ state: 'succeeded', result: { outcome: 'late' } });
    expect((await service.loadRun(run.id)).ledger).toBeNull();
    expect((await runOf(run.id)).status).toBe('cancelled');
    const events = await eventsOf(run.id);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'cancelled' });
    expect(events.filter((event) => event.type === 'finding.upserted')).toEqual([]);
  }, DATABASE);

  test('a report writer whose chunk comes after the end of the run fails with `run_terminal`: the draft is not stored and the record keeps the reason', async () => {
    // The writer streams the title and then gives no text until the test opens its gate.
    const firstPiece = gate();
    const release = gate();
    const model = scriptedModel({
      stream: async function* (): AsyncGenerator<string> {
        yield DRAFT_TITLE;
        firstPiece.open();
        await release.promise;
        yield `${DRAFT_SUMMARY}${DRAFT_ANSWER_HEAD}${DRAFT_ANSWER}`;
      },
    });
    // The run states the writer of these providers in its configuration.
    const writers = makeProviders({ mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: Date.now, textModels: { research: model } });
    const { run, task } = await runAtWriting(writers.writerPolicy);
    const done = perform(run, task, writers);
    try {
      await within(firstPiece.promise, 10_000, 'the first piece of the writer');
      // The first batch of the draft is in the store while the writer gives no text.
      await until(async () => (deltasOf(await eventsOf(run.id)).length === 1 ? true : undefined), 10_000, 'the first batch of the draft');
      // A client cancels the run while the writer writes.
      expect(await service.cancelRun(OWNER, run.id)).toMatchObject({ status: 'cancelled' });
    } finally {
      release.open();
    }
    // The chunks after the end have no event. The job ends with the refusal, and the record of the task keeps its code.
    expect(await within(done, 10_000, 'the end of the writer')).toMatchObject({ ok: false, error: { code: 'run_terminal' } });
    expect(await store.tasks.get(run.id, task.taskKey)).toMatchObject({ state: 'failed', error: { code: 'run_terminal' } });
    const events = await eventsOf(run.id);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'cancelled' });
    expect(deltasOf(events).map((delta) => delta.text)).toEqual([DRAFT_TITLE]);
    expect(events.filter((event) => event.type === 'report.completed')).toEqual([]);
    expect((await service.loadRun(run.id))).toMatchObject({ draft: null, report: null });
  }, DATABASE);
});

describe('adaptive admission', () => {
  const startedAt = Date.UTC(2024, 0, 1, 10);
  const controlled = () => createResearchService({ store: signalStore, configuration: DEPLOYMENT, identity: identityOf(() => startedAt) });
  const fixtures = (decisions: WorkerProviders['decisions'], set = WIDE_FIXTURES) => makeProviders({
    mode: 'fixture', environment: 'test', ledger: ledgerOf(), now: () => startedAt, fixtures: set, ...(decisions === undefined ? {} : { decisions }),
  });
  async function planned(providers: WorkerProviders, topic = WIDE_QUESTION, depth: 'quick' | 'deep' = 'quick') {
    const run = await runOf((await controlled().createRun(OWNER, requestOf({ topic, depth }))).id);
    const opening = await roundOf(run, { now: startedAt });
    for (const task of opening.tasks) expect((await perform(run, task, providers, { now: () => startedAt })).ok).toBe(true);
    const loop = depth === 'deep' ? createResearchLoop({ branchConcurrency: 32 }) : research;
    return roundOf(run, { loop, now: startedAt + 100 });
  }

  test('sealed intent changes dispatched branches and follow-up limits', async () => {
    const provider = (intent: Intent, complexity: Complexity) => fixtures({
      classifyIntent: async () => ({
        source: 'decision_provider',
        intent: choiceByFilter<Intent>(intent),
        complexity: choiceByFilter<Complexity>(complexity),
        route: choiceByFilter<RetrievalRoute>('search_fast'),
      }),
    });
    // A simple lookup gets the fewest branches and follow-ups. A comparison needs more, and a complex synthesis the most.
    const simple = await planned(provider('lookup', 'simple'));
    const compared = await planned(provider('comparison', 'moderate'));
    const complex = await planned(provider('synthesis', 'complex'));
    expect(planBranches(simple.tasks)).toHaveLength(4);
    expect(planBranches(compared.tasks)).toHaveLength(6);
    expect(planBranches(complex.tasks)).toHaveLength(6);
    expect(simple.run.configuration.intake).toMatchObject({ intent: 'lookup', complexity: 'simple', initialBranches: 4, followUpTasks: 1 });
    expect(compared.run.configuration.intake).toMatchObject({ intent: 'comparison', complexity: 'moderate', initialBranches: 6, followUpTasks: 4 });
    expect(complex.run.configuration.intake).toMatchObject({ intent: 'synthesis', complexity: 'complex', initialBranches: 8, followUpTasks: 8 });
    // A deep run splits the queries of the six branches of the plan to reach the target of the classification.
    expect(planBranches((await planned(provider('lookup', 'simple'), WIDE_QUESTION, 'deep')).tasks)).toHaveLength(12);
    const comparedDeep = await planned(provider('comparison', 'moderate'), WIDE_QUESTION, 'deep');
    expect(comparedDeep.run.configuration.intake).toMatchObject({ initialBranches: 19, followUpTasks: 13 });
    expect(planBranches(comparedDeep.tasks)).toHaveLength(19);
    expect(planBranches((await planned(provider('synthesis', 'complex'), WIDE_QUESTION, 'deep')).tasks)).toHaveLength(24);

    const deterministic = await planned(fixtures(undefined, GAP_FIXTURES), GAP_QUESTION);
    const sameLabels = await planned(fixtures({
      classifyIntent: async () => ({ source: 'decision_provider', intent: choiceByFilter<Intent>('lookup'), complexity: choiceByFilter<Complexity>('simple'), route: choiceByFilter<RetrievalRoute>('search_fast') }),
    }, GAP_FIXTURES), GAP_QUESTION);
    expect(deterministic.run.configuration.intake).toMatchObject({ intent: 'lookup', complexity: 'simple', initialBranches: 4, followUpTasks: 1 });
    expect(planBranches(deterministic.tasks)).toHaveLength(planBranches(sameLabels.tasks).length);
  }, DATABASE);

  test('a search that its provider refused holds the next dispatch to that provider until the delay that the provider stated ends', async () => {
    const REFUSED = 'search pricing per request';
    /** The providers of the fixture mode. `provider` refuses the search of `query` with `rate_limited`, or each search when `query` is `null`. */
    const refusedBy = (provider: string, set: FixtureSetInput = GAP_FIXTURES, query: string | null = REFUSED): WorkerProviders => {
      const base = fixtures(undefined, set);
      const policy = base.retrieval;
      const refusal = new ProviderError('rate_limited', { provider, operation: 'search', sent: true, retryAfterMs: 600, message: 'The provider refused the search.' });
      return { ...base, retrieval: { ...policy, retrieve: (request, context) => query === null || request.query === query ? Promise.reject(refusal) : policy.retrieve(request, context) } };
    };
    // The records of the tasks state the clock of the system. The rounds of this test read that clock too.
    const clock = (): number => Date.now();
    const live = (): ResearchService => createResearchService({ store: signalStore, configuration: DEPLOYMENT, identity: identityOf(clock) });
    /** A run of the gap fixtures after the first round of its plan, as `planned` gives it, on the clock of the system. */
    const plannedLive = async (providers: WorkerProviders): Promise<{ run: ResearchRun; tasks: StoredTask[] }> => {
      const run = await runOf((await live().createRun(OWNER, requestOf({ topic: GAP_QUESTION }))).id);
      const opening = await roundOf(run, { now: clock() });
      for (const task of opening.tasks) expect((await perform(run, task, providers)).ok).toBe(true);
      return roundOf(run, { now: clock() });
    };
    const completedAt = async (run: ResearchRun, taskKey: string): Promise<number> => Date.parse((await store.tasks.get(run.id, taskKey))?.completedAt ?? '');
    const researchEnd = (run: ResearchRun): number => Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs;
    const followUpsOf = async (run: ResearchRun): Promise<StoredTask[]> => (await tasksOf(run.id)).filter((task) => task.input?.round === 2);
    const attemptsOf = async (run: ResearchRun): Promise<StoredTask[]> => (await tasksOf(run.id)).filter((task) => task.taskType === 'research.branch' && task.attempt === 2);
    const searched = createResearchLoop({ searchProviders: { broad: 'fixture', semantic: 'fixture', niche: 'fixture', independent: 'fixture' } });
    const refused = { code: 'rate_limited', provider: 'fixture', operation: 'search', sent: true, retryable: true, retryAfterMs: 600 };
    const waitsUntil = (at: number) => ({ action: 'wait', deadlineAt: new Date(at).toISOString() });

    // 1. The job of a branch states the query that the provider refused. The other queries of the branch found their sources.
    const refusedProviders = refusedBy('fixture', DEFAULT_FIXTURE_SET);
    const mixed = await planned(refusedProviders, TOPIC);
    const found = planBranches(mixed.tasks).find((task) => task.input?.branchId === 'b-cost-shares')!;
    expect(await perform(mixed.run, found, refusedProviders)).toMatchObject({
      ok: true, result: { failedQueries: [{ query: REFUSED, error: refused }], followUpQueries: expect.any(Array) },
    });
    await service.cancelRun(OWNER, mixed.run.id);

    // 2. A follow-up that closes the material gap searches the same provider. It gets its task when the delay ends.
    const started = await plannedLive(fixtures(undefined, GAP_FIXTURES));
    const first = planBranches(started.tasks)[0]!;
    await endAttempt(started.run, first.taskKey, {
      ok: true, result: { round: 1, sources: 0, followUpQueries: ['latency targets fast deep research'], failedQueries: [{ query: REFUSED, error: refused }] },
    });
    const readyAt = await completedAt(started.run, first.taskKey) + 600;
    expect(await roundOf(started.run, { loop: searched, now: readyAt - 500 })).toMatchObject({ decision: waitsUntil(readyAt) });
    expect(await followUpsOf(started.run)).toEqual([]);
    const resumed = await roundOf(started.run, { loop: searched, now: readyAt });
    expect(resumed.decision.action).toBe('wait');
    expect((await followUpsOf(started.run)).map((task) => task.input)).toMatchObject([{ branchId: 'b-time', gap: 'Which time budget does fast research have?', critical: true }]);
    // A follow-up that waits in its queue and can no longer end before the cutoff gets no worker (spec.md §4.6).
    const skipped = await roundOf(started.run, { loop: searched, now: researchEnd(started.run) - 1 });
    expect(skipped.run.stopReason).toBe('deadline');
    expect((await followUpsOf(started.run)).map((task) => task.state)).toEqual(['cancelled']);
    await service.cancelRun(OWNER, started.run.id);

    // 3. A refusal of another provider holds no search of the provider of the follow-up.
    const other = await plannedLive(fixtures(undefined, GAP_FIXTURES));
    const otherFirst = planBranches(other.tasks)[0]!;
    await endAttempt(other.run, otherFirst.taskKey, {
      ok: true, result: { round: 1, followUpQueries: ['latency targets fast deep research'], failedQueries: [{ query: REFUSED, error: { ...refused, provider: 'another-provider' } }] },
    });
    const atOnce = await roundOf(other.run, { loop: searched, now: await completedAt(other.run, otherFirst.taskKey) + 100 });
    expect(atOnce.decision.action).toBe('wait');
    expect(await followUpsOf(other.run)).toHaveLength(1);
    await service.cancelRun(OWNER, other.run.id);

    // 4. Each query of a branch fails with the refusal. The job fails the task. Its new attempt waits for the same delay.
    const failedProviders = refusedBy('fixture');
    const failed = await plannedLive(failedProviders);
    const branch = planBranches(failed.tasks)[0]!;
    expect(await perform(failed.run, branch, failedProviders)).toEqual({ ok: false, error: refused });
    const retryAt = await completedAt(failed.run, branch.taskKey) + 600;
    expect(await roundOf(failed.run, { now: retryAt - 500 })).toMatchObject({ decision: waitsUntil(retryAt) });
    expect(await attemptsOf(failed.run)).toEqual([]);
    const again = await roundOf(failed.run, { now: retryAt });
    expect(again.decision.action).toBe('wait');
    expect(await attemptsOf(failed.run)).toMatchObject([{ state: 'intended', input: branch.input }]);
    await service.cancelRun(OWNER, failed.run.id);

    // 5. An attempt whose delay ends after the cutoff gets no task: it cannot close the gap before the research ends.
    const late = await plannedLive(fixtures(undefined, GAP_FIXTURES));
    const lateBranch = planBranches(late.tasks)[0]!;
    await endAttempt(late.run, lateBranch.taskKey, { ok: false, error: { ...refused, retryAfterMs: 60_000 } });
    const tooLate = await roundOf(late.run, { now: researchEnd(late.run) - 1 });
    expect(tooLate.decision.action).toBe('again');
    expect(tooLate.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    expect(await attemptsOf(late.run)).toEqual([]);
    await service.cancelRun(OWNER, late.run.id);

    // 6. The refusal holds the first round of the branch of the plan too: it searches the same provider. The speculative
    //    search failed with the refusal, so its new attempt and the branch wait for the delay.
    const held = await runOf((await live().createRun(OWNER, requestOf({ topic: GAP_QUESTION }))).id);
    const opening = await roundOf(held, { loop: searched, now: clock() });
    // The plan needs no search. The speculative search fails with the refusal.
    const refusing = refusedBy('fixture', GAP_FIXTURES, null);
    for (const task of opening.tasks) expect((await perform(held, task, refusing)).ok).toBe(task.taskType === 'research.plan');
    const speculative = opening.tasks.find((task) => task.taskType === 'research.branch')!;
    const opensAt = await completedAt(held, speculative.taskKey) + 600;
    const waiting = await roundOf(held, { loop: searched, now: opensAt - 500 });
    expect(waiting.decision).toMatchObject(waitsUntil(opensAt));
    expect(planBranches(waiting.tasks)).toEqual([]);
    expect(await attemptsOf(held)).toEqual([]);
    const open = await roundOf(held, { loop: searched, now: opensAt });
    expect(open.decision.action).toBe('wait');
    expect(planBranches(open.tasks).map((task) => task.state)).toEqual(['intended']);
    expect((await attemptsOf(held)).map((task) => task.state)).toEqual(['intended']);
    await service.cancelRun(OWNER, held.id);
  }, DATABASE);

  /** A plan with two branches for one question. The first branch finds the evidence of that question, and the third branch serves a question without evidence. */
  const SHARED_QUESTION = 'Where does the time of a plan with a shared question go?';
  const SHARED_FIXTURES: FixtureSetInput = {
    ...DEFAULT_FIXTURE_SET,
    name: 'coordinator-test-with-two-branches-for-one-question',
    cases: [
      ...DEFAULT_FIXTURE_SET.cases,
      {
        id: 'shared-question',
        kind: 'answerable',
        question: SHARED_QUESTION,
        plan: {
          question: SHARED_QUESTION,
          requiredQuestions: [
            { id: 'rq-shared', text: 'Which time budget does fast research have?', importance: 1 },
            { id: 'rq-open', text: 'Which share of the time does the analysis have?', importance: 1 },
          ],
          branches: [
            { id: 'b-first', objective: 'Find the time budget of fast research.', requiredQuestionIds: ['rq-shared'], queries: ['latency targets fast deep research'] },
            { id: 'b-second', objective: 'Find the time budget of fast research from another angle.', requiredQuestionIds: ['rq-shared'], queries: ['search pricing per request'] },
            { id: 'b-open', objective: 'Find the share of the time of the analysis.', requiredQuestionIds: ['rq-open'], queries: ['research cost model'] },
          ],
        },
        analyses: [],
        claims: [{ text: 'Fast research has an evidence-collection budget of 8 seconds.', quote: 'Fast research has an evidence-collection budget of 8 seconds', document: 'latency-targets' }],
        ...EMPTY,
      },
    ],
  };

  test('a branch of the plan whose questions each have support gets no task: its work can no longer change the coverage', async () => {
    const providers = fixtures(undefined, SHARED_FIXTURES);
    // One branch task runs at a time, so the first round of the other two branches waits for a free slot.
    const loop = createResearchLoop({ branchConcurrency: 1 });
    const run = await runOf((await controlled().createRun(OWNER, requestOf({ topic: SHARED_QUESTION }))).id);
    const opening = await roundOf(run, { now: startedAt });
    for (const task of opening.tasks) expect((await perform(run, task, providers, { now: () => startedAt })).ok).toBe(true);
    const first = await roundOf(run, { loop, now: startedAt + 100 });
    const branchesOf = (round: typeof first) => planBranches(round.tasks).map((task) => task.input?.branchId);
    expect(branchesOf(first)).toEqual(['b-first']);
    expect((await perform(first.run, planBranches(first.tasks)[0]!, providers, { now: () => startedAt + 150 })).ok).toBe(true);
    // The first branch gave the shared question its evidence. The second branch serves that question only: it gets no
    // task. The third branch serves the question that has no evidence: it gets its task.
    const second = await roundOf(first.run, { loop, now: startedAt + 200 });
    expect((await controlled().loadRun(run.id)).ledger?.coverage).toMatchObject([{ requiredQuestionId: 'rq-shared', state: 'covered' }, { requiredQuestionId: 'rq-open', state: 'missing' }]);
    expect(branchesOf(second)).toEqual(['b-first', 'b-open']);
    expect(second.run.status).toBe('researching');
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a branch of the plan that cannot end before the cutoff gets no task, and the research ends with the reason of the deadline', async () => {
    const providers = fixtures(undefined, GAP_FIXTURES);
    const run = await runOf((await controlled().createRun(OWNER, requestOf({ topic: GAP_QUESTION }))).id);
    const opening = await roundOf(run, { now: startedAt });
    for (const task of opening.tasks) expect((await perform(run, task, providers, { now: () => startedAt })).ok).toBe(true);
    // The plan of the run is there one millisecond before the cutoff of the research. A branch needs more time than that.
    const cutoff = startedAt + run.configuration.limits.researchDeadlineMs;
    const late = await roundOf(run, { now: cutoff - 1 });
    expect(planBranches(late.tasks)).toEqual([]);
    expect(late.writes).toContain('stopResearch');
    expect(late.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  // The gap fixtures with a required question of the importance 0.8. The question is material, and its answer adds
  // less to the report than the answer of a question of the importance 1.
  const SMALL_GAP_QUESTION = 'Where does the time of a small report go?';
  const SMALL_GAP_FIXTURES: FixtureSetInput = {
    ...GAP_FIXTURES,
    name: 'coordinator-test-with-a-smaller-gap',
    cases: GAP_FIXTURES.cases.map((item) => item.id !== 'gap-then-close' ? item : {
      ...item,
      id: 'small-gap',
      question: SMALL_GAP_QUESTION,
      plan: {
        question: SMALL_GAP_QUESTION,
        requiredQuestions: [{ id: 'rq-time', text: 'Which time budget does fast research have?', importance: 0.8 }],
        branches: item.plan!.branches,
      },
    }),
  };

  test('the preference of the request shifts the latency against the coverage within the limits of the run', async () => {
    // A certain rating on the lowest level moves the importance of the gap from 0.8 to 0.6, and its novelty from 0.85
    // to 0.6375. The gain of its follow-up is then 0.3825. The rule alone gives 0.68.
    const low: GapScore = {
      source: 'decision_provider',
      importance: ratingOf({ score: 0, confidence: 1 }, GAP_IMPORTANCE_LEVELS, 0.7),
      novelty: ratingOf({ score: 0, confidence: 1 }, GAP_NOVELTY_LEVELS, 0.7),
    };
    const rule = fixtures(undefined, SMALL_GAP_FIXTURES);
    const rated = fixtures({ scoreGaps: async () => [low] }, SMALL_GAP_FIXTURES);
    /**
     * A run of the gap fixtures after the round that admits or skips its follow-up. The rating task of the run, when
     * it has one, ends before that round.
     */
    const researched = async (providers: WorkerProviders, optimizeFor: OptimizeFor, score: unknown = low) => {
      const loop = createResearchLoop({ scoreGaps: providers.decisions?.scoreGaps !== undefined });
      const run = await runOf((await controlled().createRun(OWNER, requestOf({ topic: SMALL_GAP_QUESTION, optimizeFor }))).id);
      const opening = await roundOf(run, { loop, now: startedAt });
      for (const task of opening.tasks) expect((await perform(run, task, providers, { now: () => startedAt })).ok).toBe(true);
      const planned = await roundOf(run, { loop, now: startedAt + 100 });
      for (const task of planBranches(planned.tasks)) await perform(run, task, providers, { now: () => startedAt + 150 });
      const pending = await roundOf(run, { loop, now: startedAt + 200 });
      const rating = pending.tasks.find((task) => Array.isArray(task.input?.gapBatch));
      if (rating !== undefined) {
        expect(await perform(pending.run, rating, providers, { now: () => startedAt + 201 })).toMatchObject({ ok: true, result: { ratings: [{ id: 'rq-time', score }] } });
      }
      return roundOf(run, { loop, now: startedAt + 250 });
    };
    const followUpsOf = (round: Awaited<ReturnType<typeof researched>>) => round.tasks.filter((task) => task.input?.round === 2).map((task) => task.input);

    // 1. A preference for latency skips the follow-up of a gap of that size: the research ends, and the question has no evidence.
    const quick = await researched(rated, 'latency');
    expect(followUpsOf(quick)).toEqual([]);
    expect(quick.run).toMatchObject({ status: 'synthesizing', stopReason: 'low_expected_value' });
    expect((await controlled().loadRun(quick.run.id)).ledger?.coverage).toMatchObject([{ requiredQuestionId: 'rq-time', state: 'missing' }]);
    await service.cancelRun(OWNER, quick.run.id);

    // 2. The rule alone rates the gap higher, so the same preference pursues it. The question has no evidence, so the follow-up is critical.
    const ruled = await researched(rule, 'latency');
    expect(ruled.run.status).toBe('researching');
    expect(followUpsOf(ruled)).toMatchObject([{
      branchId: 'b-time', gap: 'Which time budget does fast research have?', requiredQuestionIds: ['rq-time'], queries: ['latency targets fast deep research'], critical: true,
    }]);
    expect(ruled.tasks.filter((task) => Array.isArray(task.input?.gapBatch))).toEqual([]);
    await service.cancelRun(OWNER, ruled.run.id);

    // 3. A rating batch that fails leaves the rule in place: its rating is skipped, and the follow-up is the follow-up of the rule.
    const failed = fixtures({ scoreGaps: async () => { throw new Error('The decision provider stopped.'); } }, SMALL_GAP_FIXTURES);
    const unrated = await researched(failed, 'latency', { source: 'skipped' });
    expect(unrated.run.status).toBe('researching');
    expect(followUpsOf(unrated)).toMatchObject([{
      branchId: 'b-time', gap: 'Which time budget does fast research have?', requiredQuestionIds: ['rq-time'], queries: ['latency targets fast deep research'], critical: true,
    }]);
    await service.cancelRun(OWNER, unrated.run.id);

    // 4. The other preferences pursue the gap with the same rating. The follow-up finds the evidence, so the question is covered.
    for (const optimizeFor of ['balanced', 'quality'] as const) {
      const thorough = await researched(rated, optimizeFor);
      expect(thorough.run.status).toBe('researching');
      expect(followUpsOf(thorough)).toMatchObject([{
        branchId: 'b-time', round: 2, gap: 'Which time budget does fast research have?', requiredQuestionIds: ['rq-time'], queries: ['latency targets fast deep research'],
      }]);
      // The rating puts the importance of the gap below the level of a critical follow-up.
      expect(followUpsOf(thorough)[0]).not.toHaveProperty('critical');
      expect((await perform(thorough.run, thorough.tasks.find((task) => task.input?.round === 2)!, rated, { now: () => startedAt + 300 })).ok).toBe(true);
      const closed = await roundOf(thorough.run, { loop: createResearchLoop({ scoreGaps: true }), now: startedAt + 400 });
      expect(closed.run).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
      expect((await controlled().loadRun(thorough.run.id)).ledger?.coverage).toMatchObject([{ requiredQuestionId: 'rq-time', state: 'covered' }]);
      await service.cancelRun(OWNER, thorough.run.id);
    }
  }, DATABASE);

  /** The wide fixtures with one query in each branch, so that a branch ends its first round after one search. */
  const NARROW_FIXTURES: FixtureSetInput = {
    ...WIDE_FIXTURES,
    name: 'coordinator-test-with-a-wide-plan-of-one-query-per-branch',
    cases: WIDE_FIXTURES.cases.map((entry) => entry.question !== WIDE_QUESTION ? entry : {
      ...entry,
      plan: { ...entry.plan!, branches: entry.plan!.branches.map((branch) => ({ ...branch, queries: branch.queries.slice(0, 1) })) },
    }),
  };
  const classified = (intent: Intent, complexity: Complexity) => fixtures({
    classifyIntent: async () => ({
      source: 'decision_provider',
      intent: choiceByFilter<Intent>(intent),
      complexity: choiceByFilter<Complexity>(complexity),
      route: choiceByFilter<RetrievalRoute>('search_fast'),
    }),
  }, NARROW_FIXTURES);

  test('the classification of the question bounds the follow-up tasks of the run', async () => {
    /** A run of the narrow wide plan after its first round of follow-ups, and after each follow-up ended with no new query. */
    const followed = async (intent: Intent, complexity: Complexity) => {
      const providers = classified(intent, complexity);
      const { run, tasks } = await planned(providers);
      for (const task of planBranches(tasks)) await perform(run, task, providers, { now: () => startedAt + 150 });
      const first = await roundOf(run, { now: startedAt + 200 });
      const followUps = first.tasks.filter((task) => task.input?.round === 2);
      for (const task of followUps) await endAttempt(first.run, task.taskKey, { ok: true, result: { followUpQueries: [] } });
      return { followUps, last: await roundOf(first.run, { now: startedAt + 300 }) };
    };
    const branchesOf = (tasks: StoredTask[]) => tasks.map((task) => task.input?.branchId);

    // A simple lookup has one follow-up in its budget. The second material gap gets none, and the limit stops the research.
    const simple = await followed('lookup', 'simple');
    expect(simple.followUps).toHaveLength(1);
    expect(branchesOf(simple.followUps)).toEqual(['b-wide-1']);
    expect(simple.last.tasks.filter((task) => task.input?.round === 2)).toHaveLength(1);
    expect(simple.last.run).toMatchObject({ status: 'synthesizing', stopReason: 'budget' });
    // A complex synthesis has a budget of eight follow-ups. Both material gaps get theirs, and no limit stops the research.
    const complex = await followed('synthesis', 'complex');
    expect(branchesOf(complex.followUps).sort()).toEqual(['b-wide-1', 'b-wide-2']);
    expect(complex.last.run).toMatchObject({ status: 'synthesizing', stopReason: 'low_expected_value' });
  }, DATABASE);

  test('a follow-up that does not fit the spend that the research has left gets no task, and the dossier keeps the gap', async () => {
    const providers = fixtures(undefined, GAP_FIXTURES);
    // The limit of the run is 0.08 USD. The reserve of the report leaves 0.024 USD for the research.
    const harness = { type: 'massively_parallel', researchDeadlineMs: 30_000, maxCostUsd: 0.08 };
    const run = await runOf((await controlled().createRun(OWNER, requestOf({ topic: GAP_QUESTION, harness }))).id);
    const opening = await roundOf(run, { now: startedAt });
    for (const task of opening.tasks) expect((await perform(run, task, providers, { now: () => startedAt })).ok).toBe(true);
    const planned = await roundOf(run, { now: startedAt + 100 });
    const branch = planBranches(planned.tasks)[0]!;
    await endAttempt(run, branch.taskKey, { ok: true, result: { round: 1, followUpQueries: ['latency targets fast deep research'] } });
    // A search of the run cost more than the research has left.
    const spent = await ledgerOf().startAttempt({
      runId: run.id, taskId: branch.taskKey, traceId: randomUUID(), reservationId: randomUUID(), provider: 'fixture', operation: 'search',
      startedAtMs: startedAt, deadlineMs: startedAt + 5_000, timeoutMs: 5_000, reservation: { requests: 1, costMicroUsd: 30_000 },
    });
    await ledgerOf().finishAttempt(spent.id, { status: 'succeeded', endedAtMs: startedAt, charge: { kind: 'estimated', costMicroUsd: 30_000 } });

    // The follow-up closes the material gap, but its search cannot fit the spend: it gets no task.
    const stopped = await roundOf(run, { now: startedAt + 200 });
    expect(planBranches(stopped.tasks)).toHaveLength(1);
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'budget' });
    await roundOf(stopped.run, { now: startedAt + 300 });
    expect((await controlled().loadRun(run.id)).ledger?.dossier).toMatchObject({
      stopReason: 'budget', unresolved: expect.arrayContaining([expect.objectContaining({ questionId: 'rq-time', importance: 1 })]),
    });
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a follow-up that cannot end before the cutoff gets no task, and the research ends with the reason of the deadline', async () => {
    const providers = fixtures(undefined, GAP_FIXTURES);
    const started = await planned(providers, GAP_QUESTION);
    expect((await perform(started.run, planBranches(started.tasks)[0]!, providers, { now: () => startedAt + 150 })).ok).toBe(true);
    // The analysis of the branch stated the query that closes the gap. One millisecond before the cutoff, the follow-up
    // cannot end in time.
    const cutoff = startedAt + started.run.configuration.limits.researchDeadlineMs;
    const late = await roundOf(started.run, { now: cutoff - 1 });
    expect(planBranches(late.tasks)).toHaveLength(1);
    expect(late.tasks.filter((task) => task.input?.round === 2)).toEqual([]);
    expect(late.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
    await service.cancelRun(OWNER, late.run.id);
  }, DATABASE);

  test('a time-window question can get a focused fast check when deep retrieval no longer fits', async () => {
    const topic = `${GAP_QUESTION} Look for evidence published in the last 48 hours.`;
    const providers = fixtures(undefined, {
      ...GAP_FIXTURES,
      cases: GAP_FIXTURES.cases.map((entry) => entry.question !== GAP_QUESTION || entry.plan === undefined ? entry : {
        ...entry,
        question: topic,
        plan: { ...entry.plan, question: topic },
      }),
    });
    const started = await planned(providers, topic);
    await endAttempt(started.run, planBranches(started.tasks)[0]!.taskKey, {
      ok: true, result: { round: 1, followUpQueries: ['latency targets fast deep research'] },
    });
    const cutoff = startedAt + started.run.configuration.limits.researchDeadlineMs;
    const loop = createResearchLoop({ searchProviders: { broad: 'parallel', semantic: 'parallel', niche: 'parallel', independent: 'parallel' } });
    // The estimate of the follow-up is 950 ms as a fast check and 1,850 ms as a deep search, plus the real time that a
    // task of this test waited before its start. 1,800 ms gives that wait 850 ms, and the deep search cannot end in time.
    const followed = await roundOf(started.run, { loop, now: cutoff - 1_800 });
    expect(followed.tasks.find((task) => task.input?.round === 2)?.input).toMatchObject({
      requiredQuestionIds: ['rq-time'], searchMode: 'fast',
    });
    await service.cancelRun(OWNER, started.run.id);
  }, DATABASE);

  /** A plan with a branch that serves two material questions. No source states a claim before the follow-up of that branch. */
  const TWO_GAPS_QUESTION = 'Where do the time budget and the share of the analysis of fast research come from?';
  const TWO_GAPS_FIXTURES: FixtureSetInput = {
    ...DEFAULT_FIXTURE_SET,
    name: 'coordinator-test-with-a-branch-that-serves-two-questions',
    cases: [
      ...DEFAULT_FIXTURE_SET.cases,
      {
        id: 'two-gaps',
        kind: 'answerable',
        question: TWO_GAPS_QUESTION,
        plan: {
          question: TWO_GAPS_QUESTION,
          requiredQuestions: [
            { id: 'rq-time', text: 'Which time budget does fast research have?', importance: 1 },
            { id: 'rq-share', text: 'Which share of the time does the analysis have?', importance: 1 },
          ],
          branches: [
            { id: 'b-both', objective: 'Find the time budget and the share of the analysis.', requiredQuestionIds: ['rq-time', 'rq-share'], queries: ['search pricing per request'] },
            { id: 'b-time', objective: 'Find the time budget of fast research.', requiredQuestionIds: ['rq-time'], queries: ['research cost model'] },
          ],
        },
        analyses: [
          { branchId: 'b-both', followUpQueries: ['latency targets fast deep research'], notes: 'The first search found no time budget.' },
          { branchId: 'b-time', followUpQueries: ['evidence-collection budget seconds'], notes: 'The first search found no time budget.' },
        ],
        claims: [{ text: 'Fast research has an evidence-collection budget of 8 seconds.', quote: 'Fast research has an evidence-collection budget of 8 seconds', document: 'latency-targets' }],
        ...EMPTY,
      },
    ],
  };

  test('a follow-up occupies only its own gap and can leave the other question open', async () => {
    const base = fixtures(undefined, TWO_GAPS_FIXTURES);
    const providers = {
      ...base,
      research: {
        ...base.research,
        extract: async (...args: Parameters<typeof base.research.extract>) => {
          const result = await base.research.extract(...args);
          return { claims: result.claims.map((claim) => ({ ...claim, requiredQuestionIds: ['rq-time'] })) };
        },
      },
    };
    const { run, tasks } = await planned(providers, TWO_GAPS_QUESTION);
    for (const task of planBranches(tasks)) await perform(run, task, providers, { now: () => startedAt + 150 });
    const followed = await roundOf(run, { now: startedAt + 200 });
    const followUpsOf = (round: typeof followed) => round.tasks.filter((task) => task.input?.round === 2);
    // Both branches can run because they address distinct missing questions.
    const followUps = followUpsOf(followed);
    expect(followUps).toHaveLength(2);
    const combined = followUps.find((task) => task.input?.branchId === 'b-both')!;
    expect(combined.input).toMatchObject({
      gap: 'Which share of the time does the analysis have?', critical: true, requiredQuestionIds: ['rq-share'], queries: ['latency targets fast deep research'], round: 2,
    });
    expect(followUps.find((task) => task.input?.branchId === 'b-time')?.input).toMatchObject({ requiredQuestionIds: ['rq-time'] });
    expect(followUpsOf(await roundOf(followed.run, { now: startedAt + 250 }))).toHaveLength(2);
    expect((await perform(run, combined, providers, { now: () => startedAt + 300 })).ok).toBe(true);
    await roundOf(run, { now: startedAt + 400 });
    expect((await controlled().loadRun(run.id)).ledger?.coverage).toMatchObject([
      { requiredQuestionId: 'rq-time', state: 'missing' },
      { requiredQuestionId: 'rq-share', state: 'missing' },
    ]);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  test('a rating batch ranks both gaps and a failed rating leaves the rule in place', async () => {
    const called: string[] = [];
    const providers = fixtures({
      scoreGap: async ({ gap }) => {
        called.push(gap);
        if (gap.includes('1')) throw new Error('The decision provider stopped.');
        return {
          source: 'decision_provider',
          importance: ratingOf({ score: 4, confidence: 1 }, GAP_IMPORTANCE_LEVELS, 0.7),
          novelty: ratingOf({ score: 4, confidence: 1 }, GAP_NOVELTY_LEVELS, 0.7),
        };
      },
    }, NARROW_FIXTURES);
    const plannedRun = await planned(providers);
    for (const task of planBranches(plannedRun.tasks)) await perform(plannedRun.run, task, providers, { now: () => startedAt + 150 });
    const loop = createResearchLoop({ scoreGaps: true, branchConcurrency: 1 });
    const pending = await roundOf(plannedRun.run, { loop, now: startedAt + 200 });
    const rating = pending.tasks.find((task) => Array.isArray(task.input?.gapBatch))!;
    expect(rating.input?.gapBatch).toHaveLength(2);
    expect(called).toEqual([]);
    const rated = await perform(pending.run, rating, providers, { now: () => startedAt + 201 });
    expect(rated).toMatchObject({ ok: true, result: { ratings: [{ id: 'rq-wide-1', score: { source: 'skipped' } }, { id: 'rq-wide-2', score: { source: 'decision_provider' } }] } });
    expect(called).toHaveLength(2);
    const first = await roundOf(pending.run, { loop, now: startedAt + 250 });
    const firstFollowUp = first.tasks.filter((task) => task.input?.round === 2);
    expect(firstFollowUp).toHaveLength(1);
    expect(firstFollowUp[0]?.input).toMatchObject({ branchId: 'b-wide-2', gap: called[1], critical: true });
    await endAttempt(first.run, firstFollowUp[0]!.taskKey, { ok: true, result: { followUpQueries: ['third search for the second share'] } });
    const second = await roundOf(first.run, { loop, now: startedAt + 300 });
    expect(second.tasks.filter((task) => task.input?.round === 2).map((task) => task.input?.branchId)).toEqual(['b-wide-2', 'b-wide-1']);
    expect(second.tasks.filter((task) => Array.isArray(task.input?.gapBatch))).toHaveLength(1);
    expect(second.tasks.filter((task) => task.input?.round === 3)).toEqual([]);
    const remaining = second.tasks.find((task) => task.input?.round === 2 && task.input.branchId === 'b-wide-1')!;
    await endAttempt(second.run, remaining.taskKey, { ok: true, result: { followUpQueries: ['third search for the first share'] } });
    const stopped = await roundOf(second.run, { loop, now: startedAt + 350 });
    expect(stopped.run.stopReason).toBe('budget');
    expect(stopped.tasks.filter((task) => task.input?.round === 3)).toEqual([]);
  }, DATABASE);

  const STAGGERED_QUESTION = 'Where do the time budget and the share of the analysis of a research run come from?';
  const STAGGERED_TIME = { id: 'rq-time', text: 'Which time budget does fast research have?', importance: 1 };
  const STAGGERED_SHARE = { id: 'rq-share', text: 'Which share of the time does the analysis have?', importance: 1 };
  const STAGGERED_SOURCES = { id: 'rq-sources', text: 'Which sources does the analysis of a research run read?', importance: 1 };

  /**
   * A plan with one branch for each of two material questions. No source states a claim before the follow-ups. With
   * `third`, a third branch serves a third question.
   */
  const staggeredCase = (id: string, third: boolean): FixtureCaseInput => ({
    id,
    kind: 'answerable',
    question: STAGGERED_QUESTION,
    plan: {
      question: STAGGERED_QUESTION,
      requiredQuestions: [STAGGERED_TIME, STAGGERED_SHARE, ...(third ? [STAGGERED_SOURCES] : [])],
      branches: [
        { id: 'b-time', objective: 'Find the time budget of fast research.', requiredQuestionIds: ['rq-time'], queries: ['search pricing per request'] },
        { id: 'b-share', objective: 'Find the share of the analysis.', requiredQuestionIds: ['rq-share'], queries: ['research cost model'] },
        ...(third ? [{ id: 'b-sources', objective: 'Find the sources of the analysis.', requiredQuestionIds: ['rq-sources'], queries: ['analysis sources research run'] }] : []),
      ],
    },
    analyses: [],
    claims: [{ text: 'Fast research has an evidence-collection budget of 8 seconds.', quote: 'Fast research has an evidence-collection budget of 8 seconds', document: 'latency-targets' }],
    ...EMPTY,
  });
  const staggeredFixtures = (name: string, third: boolean): FixtureSetInput => ({
    ...DEFAULT_FIXTURE_SET,
    name,
    cases: [...DEFAULT_FIXTURE_SET.cases, staggeredCase(third ? 'three-gaps-staggered' : 'two-gaps-staggered', third)],
  });
  const STAGGERED_FIXTURES = staggeredFixtures('coordinator-test-with-two-gaps-that-two-branches-state', false);
  const THREE_BRANCHES_FIXTURES = staggeredFixtures('coordinator-test-with-three-gaps-that-three-branches-state', true);

  test('one rating request rates the gaps of the evidence of a short window, and not each result of a branch', async () => {
    // The records of the tasks state the clock of the system, and the window of a rating reads the end of a task. The
    // rounds of this test read that clock too.
    const clock = (): number => Date.now();
    const live = (): ResearchService => createResearchService({ store: signalStore, configuration: DEPLOYMENT, identity: identityOf(clock) });
    const high: GapScore = {
      source: 'decision_provider',
      importance: ratingOf({ score: 4, confidence: 1 }, GAP_IMPORTANCE_LEVELS, 0.7),
      novelty: ratingOf({ score: 4, confidence: 1 }, GAP_NOVELTY_LEVELS, 0.7),
    };
    /** The gaps of each request that the decision provider got. */
    const requests: string[][] = [];
    // A complex synthesis has a budget of eight follow-ups, so a limit refuses neither follow-up.
    const providers = fixtures({
      classifyIntent: async () => ({
        source: 'decision_provider', intent: choiceByFilter<Intent>('synthesis'), complexity: choiceByFilter<Complexity>('complex'), route: choiceByFilter<RetrievalRoute>('search_fast'),
      }),
      scoreGaps: async (inputs) => { requests.push(inputs.map(({ gap }) => gap)); return inputs.map(() => high); },
    }, STAGGERED_FIXTURES);
    const loop = createResearchLoop({ scoreGaps: true, branchConcurrency: 2 });
    const run = await runOf((await live().createRun(OWNER, requestOf({ topic: STAGGERED_QUESTION }))).id);
    const opening = await roundOf(run, { loop, now: clock() });
    for (const task of opening.tasks) expect((await perform(run, task, providers)).ok).toBe(true);
    const planned = await roundOf(run, { loop, now: clock() });
    const [time, share] = planBranches(planned.tasks) as [StoredTask, StoredTask];
    const ratingsOfRound = (round: Awaited<ReturnType<typeof roundOf>>) => round.tasks.filter((task) => Array.isArray(task.input?.gapBatch));
    const windowOf = async (): Promise<number> => Date.parse((await store.tasks.get(run.id, time.taskKey))?.completedAt ?? '') + 500;

    // The first branch ends and states a gap. No rating starts in the window that follows: the coordinator waits for
    // the evidence of the other branches.
    await endAttempt(run, time.taskKey, { ok: true, result: { round: 1, followUpQueries: ['latency targets fast deep research'] } });
    const windowEnd = await windowOf();
    const opened = await roundOf(run, { loop, now: clock() });
    expect(ratingsOfRound(opened)).toEqual([]);
    expect(opened.decision).toMatchObject({ action: 'wait', deadlineAt: new Date(windowEnd).toISOString() });
    expect(opened.tasks.filter((task) => task.input?.round === 2)).toEqual([]);
    expect(requests).toEqual([]);

    // The second branch ends in the window. One task rates both gaps, so the provider gets one request for two gaps.
    await endAttempt(run, share.taskKey, { ok: true, result: { round: 1, followUpQueries: ['evidence-collection budget seconds'] } });
    await sleep(Math.max(0, windowEnd - clock() + 20));
    const collecting = clock();
    const collected = await roundOf(run, { loop, now: clock() });
    const rating = ratingsOfRound(collected)[0]!;
    expect(rating.input?.gapBatch).toHaveLength(2);
    // The coordinator waits for the end of the rating. Its deadline leaves at least the time of an event wait, so the
    // end of the task wakes it.
    expect(Date.parse((collected.decision as { deadlineAt: string }).deadlineAt) - collecting).toBeGreaterThanOrEqual(EVENT_WAIT_MIN_MS);
    expect(await perform(run, rating, providers)).toMatchObject({
      ok: true, result: { ratings: [{ id: 'rq-time', score: high }, { id: 'rq-share', score: high }] },
    });
    expect(requests).toEqual([['Which time budget does fast research have?', 'Which share of the time does the analysis have?']]);

    // Both follow-ups have their rating. Their ratings and their estimates are equal, so the gap with the first
    // identifier gets its task first. Each follow-up closes its gap in the mode `deep`.
    const followed = await roundOf(run, { loop, now: clock() });
    expect(followed.tasks.filter((task) => task.input?.round === 2).map((task) => [task.input?.branchId, task.input?.gap, task.input?.critical, task.input?.round])).toEqual([
      ['b-share', 'Which share of the time does the analysis have?', true, 2],
      ['b-time', 'Which time budget does fast research have?', true, 2],
    ]);
    expect(ratingsOfRound(followed)).toHaveLength(1);
    await service.cancelRun(OWNER, run.id);
  }, DATABASE);

  for (const failed of [false, true]) {
    // With `failed`, the rating task fails before its call. No rating states the gaps of its batch then, and no rating
    // will come for their version: the rule of the ranking supplies each value.
    test(`a follow-up whose gap ${failed ? 'has a rating that failed' : 'has its rating'} does not wait for the window of the rating of another gap`, async () => {
      // The records of the tasks state the clock of the system, and the window of a rating reads the end of a task. The
      // rounds of this test read that clock too.
      const clock = (): number => Date.now();
      const live = (): ResearchService => createResearchService({ store: signalStore, configuration: DEPLOYMENT, identity: identityOf(clock) });
      const high: GapScore = {
        source: 'decision_provider',
        importance: ratingOf({ score: 4, confidence: 1 }, GAP_IMPORTANCE_LEVELS, 0.7),
        novelty: ratingOf({ score: 4, confidence: 1 }, GAP_NOVELTY_LEVELS, 0.7),
      };
      /** The gaps of each request that the decision provider got. */
      const requests: string[][] = [];
      const providers = fixtures({
        classifyIntent: async () => ({
          source: 'decision_provider', intent: choiceByFilter<Intent>('synthesis'), complexity: choiceByFilter<Complexity>('complex'), route: choiceByFilter<RetrievalRoute>('search_fast'),
        }),
        scoreGaps: async (inputs) => { requests.push(inputs.map(({ gap }) => gap)); return inputs.map(() => high); },
      }, THREE_BRANCHES_FIXTURES);
      // Deep research gives a branch three rounds.
      const loop = createResearchLoop({ scoreGaps: true, branchConcurrency: 3 });
      const run = await runOf((await live().createRun(OWNER, requestOf({ topic: STAGGERED_QUESTION, depth: 'deep' }))).id);
      const opening = await roundOf(run, { loop, now: clock() });
      for (const task of opening.tasks) expect((await perform(run, task, providers)).ok).toBe(true);
      expect(planBranches((await roundOf(run, { loop, now: clock() })).tasks).map((task) => task.input?.branchId)).toEqual(['b-time', 'b-share', 'b-sources']);
      const ratingsOfRound = (round: Awaited<ReturnType<typeof roundOf>>) =>
        round.tasks.filter((task) => Array.isArray(task.input?.gapBatch) && ['intended', 'queued', 'running'].includes(task.state));
      const roundsOf = (round: Awaited<ReturnType<typeof roundOf>>, roundNumber: number) =>
        round.tasks.filter((task) => task.input?.round === roundNumber).map((task) => task.input?.branchId).sort();
      /** The task of the branch that is open. */
      const openTaskOf = async (branchId: string): Promise<StoredTask> => {
        const open = (await tasksOf(run.id)).filter((task) => task.taskType === 'research.branch' && task.input?.branchId === branchId && ['intended', 'queued', 'running'].includes(task.state));
        expect(open).toHaveLength(1);
        return open[0]!;
      };
      const endWith = async (branchId: string, query: string): Promise<void> => {
        const task = await openTaskOf(branchId);
        await endAttempt(run, task.taskKey, { ok: true, result: { round: task.input?.round, followUpQueries: [query] } });
      };

      // 1. Two branches end in one window. One rating task rates each gap of the run, also the gap of the third branch.
      await endWith('b-time', 'latency targets fast deep research');
      await endWith('b-share', 'evidence-collection budget seconds');
      await sleep(520);
      const first = ratingsOfRound(await roundOf(run, { loop, now: clock() }))[0]!;
      expect((first.input?.gapBatch as { id: string }[]).map(({ id }) => id)).toEqual(['rq-time', 'rq-share', 'rq-sources']);
      if (failed) {
        await endAttempt(run, first.taskKey, { ok: false, error: { code: 'provider_unavailable', provider: 'jev', operation: 'score', sent: true, retryable: false } });
      } else expect((await perform(run, first, providers)).ok).toBe(true);
      expect(requests).toEqual(failed ? [] : [['Which time budget does fast research have?', 'Which share of the time does the analysis have?', STAGGERED_SOURCES.text]]);

      // 2. Both follow-ups get their tasks, and each ends with a new query. Their gaps get no other rating.
      expect(roundsOf(await roundOf(run, { loop, now: clock() }), 2)).toEqual(['b-share', 'b-time']);
      await endWith('b-time', 'second search for the time budget');
      await endWith('b-share', 'second search for the share of the analysis');

      // 3. The third branch finds a passage that gives a claim no support. The question stays open, but its gap has
      //    another version, so no rating states it. The evidence opens a window.
      const third = await openTaskOf('b-sources');
      const content = 'The analysis of a research run reads the sources that its searches found, and the passages that quote them.';
      const excerpt = 'reads the sources that its searches found';
      const batch: RecordEvidenceInput = {
        taskKey: third.taskKey,
        branchId: 'b-sources',
        sources: [{
          snapshot: {
            id: 'src_analysis', runId: run.id, url: 'https://example.test/analysis', canonicalUrl: 'https://example.test/analysis', title: 'The analysis of a research run',
            retrievedAt: new Date(clock()).toISOString(), provider: 'parallel', captureType: 'full_content', contentHash: contentHashOf(content), contentRef: `content/${run.id}/src_analysis`,
          },
          content,
        }],
        passages: [{ key: 'p0', sourceId: 'src_analysis', text: excerpt }],
        candidates: [{ key: 'c0', text: 'The analysis of a research run reads the sources that its searches found.', kind: 'fact', requiredQuestionIds: ['rq-sources'], evidence: [{ passageKey: 'p0', relation: 'insufficient' }] }],
      };
      expect(await service.recordEvidence(run.id, batch)).toMatchObject({ outcome: 'applied', rejected: [] });
      await endWith('b-sources', 'third search for the sources of the analysis');
      const windowEnd = Date.parse((await store.tasks.get(run.id, third.taskKey))?.completedAt ?? '') + 500;
      const opened = await roundOf(run, { loop, now: clock() });
      // The follow-ups of the two gaps that await no rating get their tasks in the round. The follow-up of the third
      // branch waits.
      expect(roundsOf(opened, 3)).toEqual(['b-share', 'b-time']);
      expect(roundsOf(opened, 2)).toEqual(['b-share', 'b-time']);
      expect(ratingsOfRound(opened)).toEqual([]);
      expect(opened.decision).toMatchObject({ action: 'wait', deadlineAt: new Date(windowEnd).toISOString() });
      expect(requests).toHaveLength(failed ? 0 : 1);

      // 4. After the window, one request rates the new version of the gap. Its follow-up then gets its task.
      await sleep(Math.max(0, windowEnd - clock() + 20));
      const second = ratingsOfRound(await roundOf(run, { loop, now: clock() }))[0]!;
      expect((second.input?.gapBatch as { id: string }[]).map(({ id }) => id)).toEqual(['rq-sources']);
      expect((await perform(run, second, providers)).ok).toBe(true);
      expect(requests).toEqual(failed ? [[STAGGERED_SOURCES.text]] : [['Which time budget does fast research have?', 'Which share of the time does the analysis have?', STAGGERED_SOURCES.text], [STAGGERED_SOURCES.text]]);
      const followed = await roundOf(run, { loop, now: clock() });
      expect(followed.tasks.filter((task) => task.input?.branchId === 'b-sources' && task.input?.round === 2)).toMatchObject([
        { input: { gap: STAGGERED_SOURCES.text, critical: true } },
      ]);
      await service.cancelRun(OWNER, run.id);
    }, DATABASE);
  }

  test('the time cutoff yields a partial report with the material gap', async () => {
    const providers = fixtures(undefined, DEFAULT_FIXTURE_SET);
    const started = await planned(providers, TOPIC);
    const completed = planBranches(started.tasks).find((task) => task.input?.branchId === 'b-cost-shares')!;
    await perform(started.run, completed, providers, { now: () => startedAt + 200 });
    const cutoff = startedAt + started.run.configuration.limits.researchDeadlineMs;
    const stop = await roundOf(started.run, { now: cutoff });
    expect(stop.run.stopReason).toBe('deadline');
    // Postgres stamps `synthesisStartedAt` from its own clock, so synthesis and verification run on that clock.
    const synthAt = (await controlled().loadRun(stop.run.id)).synthesisStartedAt ?? startedAt;
    const frozen = await roundOf(stop.run, { now: synthAt });
    const writing = await roundOf(frozen.run, { now: synthAt });
    const draft = jobs(writing.tasks, 'research.synthesize')[0]!;
    await perform(writing.run, draft, providers, { now: () => synthAt + 1 });
    const checking = await roundOf(writing.run, { now: synthAt + 2 });
    const verify = jobs(checking.tasks, 'research.verify')[0]!;
    await perform(checking.run, verify, providers, { now: () => synthAt + 3 });
    const done = await roundOf(checking.run, { now: synthAt + 4 });
    expect(done.run.status).toBe('partial');
    const { ledger, report } = await controlled().loadRun(done.run.id);
    expect(ledger?.dossier?.unresolved).toContainEqual(expect.objectContaining({ questionId: 'rq-latency', importance: 0.8 }));
    expect(report?.markdown).toContain('How does inference speed change the time budget of a run?');
  }, DATABASE);

  test('through the entry of the worker, one rating follows the window of the first branch that ends, and each follow-up searches in the mode deep with its gap', async () => {
    const high: GapScore = {
      source: 'decision_provider',
      importance: ratingOf({ score: 4, confidence: 1 }, GAP_IMPORTANCE_LEVELS, 0.7),
      novelty: ratingOf({ score: 4, confidence: 1 }, GAP_NOVELTY_LEVELS, 0.7),
    };
    /** The gaps of each request that the decision provider got. */
    const requests: string[][] = [];
    /** Each request that the jobs of the branches sent to the retrieval policy. */
    const searched: RetrievalRequest[] = [];
    // The jobs of the worker run the first round of each branch. The words of its query occur in no document, so it
    // finds no source, and its analysis states the query of the follow-up. So no claim exists before the follow-ups,
    // and each gap keeps its version.
    const base = staggeredCase('two-gaps-through-the-entry', false);
    const followUpQueryOf: Record<string, string> = { 'b-time': 'latency targets fast deep research', 'b-share': 'evidence-collection budget seconds' };
    const entryFixtures: FixtureSetInput = {
      ...DEFAULT_FIXTURE_SET,
      name: 'coordinator-test-through-the-entry-with-two-gaps',
      cases: [
        ...DEFAULT_FIXTURE_SET.cases,
        {
          ...base,
          plan: { ...base.plan!, branches: base.plan!.branches.map((branch, index) => ({ ...branch, queries: [`qzxwvj tkhpgr ${index === 0 ? 'qzxwvj' : 'vvkwr'}`] })) },
          analyses: base.plan!.branches.map((branch) => ({ branchId: branch.id, followUpQueries: [followUpQueryOf[branch.id]!], notes: 'The first round found no evidence.' })),
        },
      ],
    };
    const worker = await startInProcess({
      providers: {
        fixtures: entryFixtures,
        decisions: {
          classifyIntent: async () => ({
            source: 'decision_provider', intent: choiceByFilter<Intent>('synthesis'), complexity: choiceByFilter<Complexity>('complex'), route: choiceByFilter<RetrievalRoute>('search_fast'),
          }),
          scoreGaps: async (inputs) => { requests.push(inputs.map(({ gap }) => gap)); return inputs.map(() => high); },
        },
      },
    });
    // The jobs read the policy of the providers of the process at each call. The wrapper keeps each request.
    const policy = worker.providers.retrieval;
    Object.assign(worker.providers, {
      retrieval: {
        ...policy,
        retrieve: (request: RetrievalRequest, context: CallContext) => {
          searched.push(request);
          return policy.retrieve(request, context);
        },
      },
    });

    const { id } = await worker.operations.createRun(OWNER, requestOf({ topic: STAGGERED_QUESTION }));
    await waitTerminal(id);
    const tasks = await tasksOf(id);
    const branches = planBranches(tasks);
    const firstRound = branches.filter((task) => task.input?.round === 1);
    const followUps = branches.filter((task) => task.input?.round === 2);
    const ratings = tasks.filter((task) => Array.isArray(task.input?.gapBatch));

    // One task rates both gaps. The worker admits it after the window of 500 ms that follows the end of the first
    // branch, so the decision provider gets one request for two gaps.
    expect(firstRound.map((task) => [task.input?.branchId, task.state])).toEqual([['b-time', 'succeeded'], ['b-share', 'succeeded']]);
    expect(ratings).toHaveLength(1);
    expect(ratings[0]).toMatchObject({ state: 'succeeded', input: { gapBatch: [{ id: 'rq-time' }, { id: 'rq-share' }] } });
    const firstEnd = Math.min(...firstRound.map((task) => Date.parse(task.completedAt!)));
    expect(Date.parse(ratings[0]!.createdAt) - firstEnd).toBeGreaterThanOrEqual(500);
    expect(requests).toEqual([[STAGGERED_TIME.text, STAGGERED_SHARE.text]]);

    // Each follow-up carries its gap and is critical. Its search goes to the adapter in the mode `deep` with the gap.
    // The searches of the first round stay in the mode `fast`, with no gap.
    expect(followUps.map((task) => [task.input?.branchId, task.input?.gap, task.input?.critical, task.input?.queries]).sort()).toEqual([
      ['b-share', STAGGERED_SHARE.text, true, ['evidence-collection budget seconds']],
      ['b-time', STAGGERED_TIME.text, true, ['latency targets fast deep research']],
    ]);
    expect(searched.filter((request) => request.mode === 'deep').map((request) => [request.query, request.gap, request.critical]).sort()).toEqual([
      ['evidence-collection budget seconds', STAGGERED_SHARE.text, true],
      ['latency targets fast deep research', STAGGERED_TIME.text, true],
    ]);
    const firstSearches = searched.filter((request) => request.mode === undefined);
    expect(firstSearches).toHaveLength(firstRound.length + 1);
    expect(firstSearches.every((request) => request.gap === undefined)).toBe(true);

    // The end of the rating wakes the coordinator: the follow-ups follow the rating at once. They do not wait for the
    // end of the budget of the rating.
    const ratedAt = Date.parse(ratings[0]!.completedAt!);
    for (const task of followUps) expect(Date.parse(task.createdAt) - ratedAt).toBeLessThan(600);
    expect(requests).toHaveLength(1);
  }, SLOW);
});
