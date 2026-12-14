import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg, { type Pool } from 'pg';
import {
  appendBatch,
  CLAIM_KINDS,
  consolidate,
  createEvidenceLedger,
  freezeDossier,
  normalizeClaimText,
  PASSAGE_TEXT_CHARS,
  recordVerdicts,
  setPlan,
  type ClaimJudgment,
  type ClaimKind,
  type ContradictionGroup,
  type EvidenceBatch,
  type EvidenceLedger,
  type FindingCard,
  type ResearchDossier,
  type RecordedCandidate,
  type Relation,
  type SourceCapture,
  type SourceTier,
  type VerdictInput,
} from '../src/research/evidence/index';
import { sameContent } from '../src/research/evidence/internal';
import {
  admitRun,
  cancelRun,
  requestFinalize,
  stopResearch,
  transition,
  type ResearchPlan,
  type ResearchRun,
  type RunIntake,
  type RunPolicy,
  type RunTransitionResult,
} from '../src/research/runs/index';
import type { ReportArtifact } from '../src/research/reports/index';
import {
  ServiceError,
  createResearchService,
  requestHashOf,
  type CreateRunInput,
  type RecordEvidenceInput,
  type RunEvent,
  type RunEventPayload,
  type RunIdentity,
  type RunScheduling,
  type RunStore,
  type RunView,
} from '../src/service/index';
import { ContractValidationError, parseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { FindingCardSchema, RunEventPayloadSchema } from '../src/service/validation/schemas';
import {
  InMemoryProviderAttemptLedger,
  usageSummaryOf,
  type AttemptOutcome,
  type AttemptStart,
  type ProviderAttempt,
  type ProviderAttemptLedger,
  type ProviderOperation,
} from '../src/providers/attempt-ledger';
import { createProviderCaller } from '../src/providers/call';
import { ProviderError } from '../src/providers/errors';
import type { CallContext } from '../src/providers/index';
import {
  candidateKeyOf,
  migrate,
  PersistenceError,
  PostgresRunStore,
  PostgresStore,
  readMigrations,
  SOURCE_CONTENT_MAX_BYTES,
  type Migration,
  type StoredRun,
  type StoredTask,
} from '../src/persistence/index';
import { insertForRun } from '../src/persistence/postgres/internal';
import { createPrivateDatabase, READY_MS, STALL_MS, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { interruptedScratch } from '../spikes/absurd-coordinator/testing/scratch-check';
import { createScratch, leftScratch, removeScratch } from '../spikes/absurd-coordinator/testing/scratch';
import { runEventFixtures } from './fixtures/contracts';

// Each test of this file runs on a private PostgreSQL database. The name of the database starts with the resource
// prefix of the operation, and the file drops the database at the end.

const ROOT = resolve(import.meta.dir, '..');
const MIGRATIONS = join(ROOT, 'src', 'persistence', 'migrations');
const ABSURD_SHA256 = '9119e6ae8cee54e3aca5d98bb3279bded79e44cc82d02fdff83bbc95d6c7d0dc';
const SYNTHESIZE_SHA256 = 'da091b5530a23863f39673dd63681abba9af12c5a0cd5451b7b97a06223cb7f9';
const SLOW = 60_000;
const SETUP = 180_000;

/**
 * The time limit of a test with `statements` statements which create or drop a database.
 *
 * A long duration of one of these tests comes from a stall of the disk of the worker machine, and not from a
 * defect of the store. Each `drop database` of a database that exists forces a checkpoint of PostgreSQL, and the
 * statement waits for the end of that checkpoint. On 2026-11-28 one checkpoint took 32.019 seconds. On
 * 2026-11-29, in an emulation with 60 seconds on each checkpoint, a test of this file timed out after 60000 ms,
 * its limit at that time. Each statement now has the time of `STALL_MS`, and the rest of the test has `SLOW`.
 * A comment above each limit counts the statements of that test or of the two hooks, also a statement that runs
 * only after an interrupted run. A test that calls `createPrivateDatabase` also adds `READY_MS`, the wait for the
 * first connection of the server.
 */
const limitFor = (statements: number): number => SLOW + statements * STALL_MS;
const OWNER = 'owner_alice';
/** A check of the scratch directories starts a second process of Bun and waits for its end. */
const SCRATCH_LIMIT = 60_000;
const INTRUDER = 'owner_mallory';
const AT = '2026-11-27T12:37:00.123Z';
const MAX = Number.MAX_SAFE_INTEGER;
const MIGRATION_IDS = [
  '0001_initial_schema',
  '0002_absurd_0.5.1',
  '0003_provider_attempts_synthesize',
  '0004_run_snapshot',
  '0005_evidence_verdicts',
  '0006_provider_responses',
  '0007_run_received_at',
  '0008_research_round_diagnostics',
];

const SPEC_TABLES = [
  'research_runs',
  'research_run_tasks',
  'source_snapshots',
  'evidence_passages',
  'research_claims',
  'claim_evidence_links',
  'research_run_events',
  'research_artifacts',
  'provider_attempts',
];
const CHILD_TABLES = [
  'candidate_evidence_links',
  'claim_evidence_links',
  'evidence_batches',
  'evidence_candidates',
  'evidence_ledgers',
  'evidence_passages',
  'finding_cards',
  'provider_attempts',
  'provider_responses',
  'research_artifacts',
  'research_claims',
  'research_round_diagnostics',
  'research_run_events',
  'research_run_tasks',
  'source_contents',
  'source_snapshots',
];
const COORDINATOR_COLUMNS = [
  'coordinator_cursor',
  'coordinator_wake_generation',
  'coordinator_epoch',
  'coordinator_status',
  'coordinator_deadline_at',
];
// The tables that one batch fills, then the tables of the consolidation.
const EVIDENCE_TABLES = [
  'evidence_batches',
  'source_snapshots',
  'evidence_passages',
  'evidence_candidates',
  'candidate_evidence_links',
  'research_claims',
  'claim_evidence_links',
  'finding_cards',
];
const JSON_COLUMNS = [
  'research_runs.requested_limits',
  'research_runs.configuration',
  'research_run_events.payload',
  'research_run_tasks.input',
  'research_run_tasks.result',
  'research_run_tasks.error',
  'research_artifacts.content',
  'evidence_ledgers.plan',
  'evidence_ledgers.coverage',
  'evidence_ledgers.verdicts',
  'candidate_evidence_links.judgment',
  'claim_evidence_links.judgment',
  'finding_cards.card',
  'provider_attempts.reservation',
  'provider_attempts.usage',
  'provider_attempts.charge',
  'provider_attempts.error',
];

// Each column here stores a public value. Its size in characters is at least the limit of the contract.
const PUBLIC_COLUMNS: readonly (readonly [table: string, column: string, limit: number])[] = [
  ['research_runs', 'id', CONTRACT_LIMITS.idChars],
  ['research_runs', 'owner_id', CONTRACT_LIMITS.idChars],
  ['research_runs', 'topic', CONTRACT_LIMITS.topicChars],
  ['research_runs', 'idempotency_key', CONTRACT_LIMITS.idempotencyKeyMaxChars],
  ['research_runs', 'retry_of_run_id', CONTRACT_LIMITS.idChars],
  ['evidence_ledgers', 'question', CONTRACT_LIMITS.topicChars],
  ['source_snapshots', 'id', CONTRACT_LIMITS.idChars],
  ['source_snapshots', 'url', CONTRACT_LIMITS.urlChars],
  ['source_snapshots', 'canonical_url', CONTRACT_LIMITS.urlChars],
  ['source_snapshots', 'title', CONTRACT_LIMITS.sourceTitleChars],
  ['source_snapshots', 'content_hash', CONTRACT_LIMITS.contentHashChars],
  ['source_snapshots', 'content_ref', CONTRACT_LIMITS.contentRefChars],
  ['source_snapshots', 'independence_group', CONTRACT_LIMITS.independenceGroupChars],
  ['evidence_passages', 'text', PASSAGE_TEXT_CHARS],
  ['evidence_candidates', 'text', CONTRACT_LIMITS.cardSummaryChars],
  ['evidence_candidates', 'as_of', CONTRACT_LIMITS.asOfChars],
  ['research_claims', 'text', CONTRACT_LIMITS.cardSummaryChars],
  ['research_claims', 'as_of', CONTRACT_LIMITS.asOfChars],
  ['research_artifacts', 'markdown', CONTRACT_LIMITS.reportChars],
];

const POLICY: RunPolicy = {
  writerModes: ['default', 'sota'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: { provider: 'fixture', model: 'frontier-1' },
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: { duplicate: 0.8 } },
};

const TOLL = 'The toll is $9.75.';
const REVENUE = 'Revenue rose in 2024.';
const TRAFFIC = 'Traffic fell by 8 percent.';
const CONTENT = `${TOLL} ${REVENUE} ${TRAFFIC}`;
const ONE: SourceSpec = { id: 's1', url: 'https://one.example.org/toll', content: CONTENT };

const START: AttemptStart = {
  runId: 'run',
  taskId: 'task_1',
  traceId: 'trace_1',
  reservationId: 'reservation_1',
  provider: 'fixture',
  model: 'model-1',
  operation: 'search',
  startedAtMs: 1_000,
  deadlineMs: 5_000,
  timeoutMs: 4_000,
  reservation: { costMicroUsd: 250, requests: 1, inputTokens: 10, outputTokens: 20 },
};
const DONE: AttemptOutcome = {
  status: 'succeeded',
  endedAtMs: 1_400,
  usage: { inputTokens: 12, outputTokens: 30, cacheReadTokens: 3 },
  charge: { kind: 'reported', costMicroUsd: 180 },
};
/** A success whose answer the ledger keeps for a repeated delivery of the task. */
const ANSWERED: AttemptOutcome = {
  ...DONE,
  response: { request: { query: 'settled' }, value: { answer: 1 } },
};
const LOST: AttemptOutcome = {
  status: 'failed',
  endedAtMs: 4_900,
  error: { code: 'timeout', message: 'The provider did not answer.', sent: true, retryable: true },
  charge: { kind: 'uncertain', costMicroUsd: 250 },
};

const SENTINEL_SECRET = `sk-ant-${'S3nT1n3l'.repeat(4)}`;
const SENTINEL_PROMPT = 'SENTINEL_PROMPT_TEXT_5c91';
const SENTINEL_SOURCE = 'SENTINEL_SOURCE_TEXT_7f4a';

let database: PrivateDatabase;
let pool: Pool;
let system: PostgresStore;
/** A store on other connections of the same database. It reads only committed data. */
let fresh: PostgresStore;
let appliedInSetup: readonly string[] = [];

// Each statement which creates or drops a database has the time of a stall of the disk in the limit of a hook.
// The base time of a hook is `SETUP`, and `limitFor` above has the cause of a long duration. That base time has
// the wait for the first connection of the server, which is `READY_MS`.
// Two statements: `create database`, and the `drop database` of a database that an interrupted run left.
beforeAll(async () => {
  database = await createPrivateDatabase({ suffix: 'persistence' });
  pool = new pg.Pool({ connectionString: database.url, max: 12 });
  system = PostgresStore.open(pool);
  fresh = PostgresStore.open(new pg.Pool({ connectionString: database.url, max: 4 }));
  appliedInSetup = (await migrate(pool)).applied.map((item) => item.id);
}, SETUP + 2 * STALL_MS);

// One statement: `drop database if exists` at `close`.
afterAll(async () => {
  await pool?.end();
  await fresh?.pool.end();
  await database?.close();
}, SETUP + STALL_MS);

function it(name: string, run: () => Promise<void> | void, timeout = SLOW): void {
  test(name, run, timeout);
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const range = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const points = (text: string): number => Array.from(text).length;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function failureOf(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('The call did not fail.');
}

async function refused(run: () => Promise<unknown>): Promise<PersistenceError> {
  const error = await failureOf(run);
  if (!(error instanceof PersistenceError)) {
    throw new Error(`The call failed with "${error.message}", not with a PersistenceError.`);
  }
  return error;
}

async function rejected(run: () => Promise<unknown>): Promise<ProviderError> {
  const error = await failureOf(run);
  if (!(error instanceof ProviderError)) throw new Error(`The call failed with "${error.message}", not with a ProviderError.`);
  return error;
}

async function rowCount(table: string, runId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(`select count(*)::int as count from ${table} where run_id = $1`, [runId]);
  return result.rows[0].count;
}

async function countsOf(runId: string): Promise<number[]> {
  return Promise.all(EVIDENCE_TABLES.map((table) => rowCount(table, runId)));
}

/**
 * Writes each row of a run again, in the descending order of `column`, with a statement per row. On a page with room,
 * PostgreSQL keeps a row that a statement wrote again on the same page, after the other rows. The rows of the table are
 * then in the reverse order of `column`. The result is `column` of each row in the position of the table (`ctid`), so
 * that a test can check that condition.
 */
async function rewriteRows(store: PostgresStore, table: string, runId: string, column: string, where = ''): Promise<string[]> {
  const read = async (order: string): Promise<string[]> => {
    const rows = await store.query<{ value: string }>(
      `select ${column}::text as value from ${table} where run_id = $2 and $1::text is null ${where} order by ${order}`,
      [null, runId],
    );
    return rows.rows.map((row) => row.value);
  };
  for (const value of await read(`${column} desc`)) {
    await store.query(
      `update ${table} set ${column} = ${column} where run_id = $2 and (${column})::text = $3 and $1::text is null`,
      [null, runId, value],
    );
  }
  return read('ctid');
}

const ROLLBACK = new Error('The probe rolls back.');

/**
 * Runs one statement in a transaction that rolls back. The result is the error of the store, or `null`.
 * As in each statement of the store, `$1` is the owner and `values` start at `$2`. PostgreSQL must be able to tell
 * the type of each parameter, so the statement reads `$1`.
 */
async function probe(sql: string, values: readonly unknown[]): Promise<PersistenceError | null> {
  try {
    await system.transaction(async (tx) => {
      await tx.query(sql, [null, ...values]);
      throw ROLLBACK;
    });
  } catch (error) {
    if (error === ROLLBACK) return null;
    if (error instanceof PersistenceError) return error;
    throw error;
  }
  return null;
}

/** Copies the first row of `table` that belongs to `runId`, with the members of `patch`, in a transaction that rolls back. */
async function copyRow(table: string, runId: string, patch: Record<string, unknown>): Promise<PersistenceError | null> {
  return probe(
    `insert into ${table}
     select (jsonb_populate_record(null::${table}, to_jsonb(source) || $3::jsonb)).*
     from ${table} as source
     where source.run_id = $2 and ($1::text is null or source.owner_id = $1::text)
     limit 1`,
    [runId, JSON.stringify(patch)],
  );
}

/** The tables of one run that have the text `needle` in a column. */
async function tablesWith(runId: string, needle: string): Promise<string[]> {
  const textOf: readonly (readonly [table: string, expression: string])[] = [
    ['research_runs', "topic || requested_limits::text || configuration::text || coalesce(stop_reason, '') || idempotency_key"],
    ['research_run_events', 'payload::text'],
    ['research_run_tasks', "coalesce(input::text, '') || coalesce(result::text, '') || coalesce(error::text, '')"],
    ['research_artifacts', "coalesce(markdown, '') || coalesce(content::text, '')"],
    [
      'evidence_ledgers',
      "question || ranking::text || coalesce(plan::text, '') || contradiction_groups::text || coverage::text || unresolved::text || rankings::text || verdicts::text",
    ],
    ['evidence_batches', 'id'],
    [
      'source_snapshots',
      "url || canonical_url || title || retrieved_at || coalesce(published_at, '') || content_hash || content_ref || coalesce(independence_group, '')",
    ],
    ['source_contents', 'content'],
    ['evidence_passages', 'text || normalized_text'],
    ['evidence_candidates', "text || required_question_ids::text || coalesce(qualifiers::text, '') || coalesce(as_of, '') || content_key"],
    ['candidate_evidence_links', "coalesce(source_tier, '') || coalesce(judgment::text, '')"],
    [
      'research_claims',
      "text || normalized_text || required_question_ids::text || branch_ids::text || evidence_ids::text || coalesce(qualifiers::text, '') || coalesce(as_of, '') || coalesce(contradiction_group_ids::text, '')",
    ],
    ['claim_evidence_links', "coalesce(source_tier, '') || coalesce(judgment::text, '') || coalesce(candidate_ids::text, '')"],
    ['finding_cards', 'card::text'],
    [
      'provider_attempts',
      "task_id || trace_id || reservation_id || provider || coalesce(model, '') || reservation::text || coalesce(usage::text, '') || coalesce(charge::text, '') || coalesce(error::text, '')",
    ],
  ];
  const found: string[] = [];
  for (const [table, expression] of textOf) {
    const key = table === 'research_runs' ? 'id' : 'run_id';
    const result = await pool.query<{ hits: number }>(
      `select count(*)::int as hits from ${table} where ${key} = $1 and position($2 in ${expression}) > 0`,
      [runId, needle],
    );
    if (result.rows[0].hits > 0) found.push(table);
  }
  return found;
}

let sequence = 0;
const nextId = (prefix: string): string => `${prefix}${String(++sequence).padStart(3, '0')}`;

function newRun(ownerId = OWNER, runId = nextId('run_'), options: { topic?: string; createdAt?: string } = {}): ResearchRun {
  const result = admitRun(
    ownerId,
    { topic: options.topic ?? 'What does a verified report cost?', depth: 'deep', harness: { type: 'massively_parallel' } },
    POLICY,
    { id: runId, createdAt: options.createdAt ?? AT },
  );
  if (!result.success) throw new Error(result.error.message);
  return result.run;
}

async function storeRun(
  store: PostgresStore,
  run: ResearchRun,
  options: { key?: string; requestHash?: string } = {},
): Promise<StoredRun> {
  const result = await store.runs.create({
    run,
    idempotencyKey: options.key ?? `key-${run.id}`,
    requestHash: options.requestHash ?? sha256(run.request.topic),
  });
  if (result.outcome === 'conflict') throw new Error(`The store refused the run "${run.id}".`);
  return result.stored;
}

function ledgerOf(run: ResearchRun, plan?: ResearchPlan): EvidenceLedger {
  const created = createEvidenceLedger({
    runId: run.id,
    question: run.request.topic,
    referenceTime: run.createdAt,
    ...(plan === undefined ? {} : { plan }),
  });
  if (!created.success) throw new Error(created.error.message);
  return created.ledger;
}

/** Appends one batch. Each item of the batch must be valid. */
function appended(ledger: EvidenceLedger, batch: EvidenceBatch): EvidenceLedger {
  const result = appendBatch(ledger, batch);
  if (!result.success) throw new Error(result.error.message);
  if (result.rejected.length > 0) throw new Error(`The ledger rejected an item: ${JSON.stringify(result.rejected)}`);
  return result.ledger;
}

async function loadedLedger(runId: string): Promise<EvidenceLedger> {
  const ledger = await fresh.evidence.loadLedger(runId);
  if (ledger === null) throw new Error(`The store has no ledger for the run "${runId}".`);
  return ledger;
}

function planOf(topic: string, questions: readonly (readonly [id: string, importance: number])[] = [['q1', 1]]): ResearchPlan {
  return {
    question: topic,
    requiredQuestions: questions.map(([id, importance]) => ({ id, text: `Question ${id}`, importance })),
    branches: [{ id: 'b1', objective: 'Find the cost.', requiredQuestionIds: questions.map(([id]) => id), queries: ['cost'] }],
  };
}

interface SourceSpec {
  id: string;
  url: string;
  canonicalUrl?: string;
  content: string;
  hash?: string;
  title?: string;
  group?: string;
  contentRef?: string;
}

interface PassageSpec {
  key: string;
  source: string;
  text: string;
  page?: number;
  /** `true` when the passage has the offsets of its text in the content. */
  offsets?: boolean;
}

interface EvidenceSpec {
  passageKey: string;
  relation: Relation;
  sourceTier?: SourceTier;
  judgment?: ClaimJudgment;
}

interface CandidateSpec {
  text: string;
  kind?: ClaimKind;
  questions?: readonly string[];
  qualifiers?: string[];
  asOf?: string;
  evidence: readonly EvidenceSpec[];
}

const on = (passageKey: string, relation: Relation, options: { sourceTier?: SourceTier; judgment?: ClaimJudgment } = {}): EvidenceSpec => ({
  passageKey,
  relation,
  ...options,
});

function batchOf(
  runId: string,
  id: string,
  branchId: string,
  sources: readonly SourceSpec[],
  passages: readonly PassageSpec[],
  candidates: readonly CandidateSpec[],
): EvidenceBatch {
  const contentOf = new Map(sources.map((source) => [source.id, source.content] as const));
  return {
    id,
    runId,
    branchId,
    sources: sources.map((source) => ({
      snapshot: {
        id: source.id,
        runId,
        url: source.url,
        canonicalUrl: source.canonicalUrl ?? source.url,
        title: source.title ?? `Title of ${source.id}`,
        retrievedAt: AT,
        provider: 'fixture',
        captureType: 'full_content',
        contentHash: source.hash ?? `hash-of-${source.canonicalUrl ?? source.url}`,
        contentRef: source.contentRef ?? `content/${runId}/${source.id}`,
        ...(source.group === undefined ? {} : { independenceGroup: source.group }),
      },
      content: source.content,
    })),
    passages: passages.map((passage) => {
      const content = contentOf.get(passage.source) ?? '';
      const start = points(content.slice(0, content.indexOf(passage.text)));
      return {
        key: passage.key,
        sourceId: passage.source,
        text: passage.text,
        ...(passage.page === undefined ? {} : { pageNumber: passage.page }),
        ...(passage.offsets ? { startOffset: start, endOffset: start + points(passage.text) } : {}),
      };
    }),
    candidates: candidates.map((candidate, index) => ({
      key: `c${index}`,
      text: candidate.text,
      kind: candidate.kind ?? 'fact',
      requiredQuestionIds: [...(candidate.questions ?? ['q1'])],
      ...(candidate.qualifiers === undefined ? {} : { qualifiers: [...candidate.qualifiers] }),
      ...(candidate.asOf === undefined ? {} : { asOf: candidate.asOf }),
      evidence: candidate.evidence.map((item) => ({ ...item })),
    })),
  };
}

/** Two passages and two candidate claims of one source. The consolidation makes the claims `claim-1` and `claim-2`. */
function sampleBatch(runId: string, batchId = 'batch-1', branchId = 'b1'): EvidenceBatch {
  return batchOf(
    runId,
    batchId,
    branchId,
    [ONE],
    [
      { key: 'p1', source: 's1', text: TOLL },
      { key: 'p2', source: 's1', text: REVENUE },
    ],
    [
      { text: TOLL, evidence: [on('p1', 'supports')] },
      { text: REVENUE, evidence: [on('p2', 'supports')] },
    ],
  );
}

function anotherBatch(runId: string, batchId: string): EvidenceBatch {
  const text = 'The board meets on Friday.';
  return batchOf(
    runId,
    batchId,
    'b2',
    [{ id: 's9', url: 'https://nine.example.org/board', content: text }],
    [{ key: 'q1', source: 's9', text }],
    [{ text, evidence: [on('q1', 'supports')] }],
  );
}

/** Writes the ledger and the card events of its last consolidation in one transaction. */
async function save(ledger: EvidenceLedger, events: readonly RunEventPayload[] = []): Promise<void> {
  await system.transaction(async (tx) => {
    await tx.evidence.saveLedger(ledger);
    await tx.events.append(ledger.runId, events);
  });
}

function deltas(count: number, prefix: string): RunEventPayload[] {
  return Array.from({ length: count }, (_, index) => ({ type: 'report.delta', version: 1, offset: index, text: `${prefix} ${index}` }));
}

const payloadOf = ({ runId: _runId, seq: _seq, createdAt: _createdAt, ...payload }: RunEvent): RunEventPayload => payload;

/** The text of an event. Only an event of a report delta has text. */
const textOf = (event: RunEvent | RunEventPayload): string => (event.type === 'report.delta' ? event.text : '');

const reportOf = (runId: string, version: number, markdown = '# Report'): ReportArtifact => ({
  id: `report-${version}`,
  runId,
  version,
  markdown,
  verificationStatus: 'verified',
  revised: false,
  createdAt: AT,
});

/** A link of exactly 2,048 code points, with a character of two bytes. */
function longUrl(label: string): string {
  const prefix = `https://${label}.example.org/`;
  return prefix + 'é'.repeat(CONTRACT_LIMITS.urlChars - prefix.length);
}

/** A card in which each text, each list and each table has the limit of the contract. */
function maximalCard(): FindingCard {
  const ID = 'c'.repeat(CONTRACT_LIMITS.idChars);
  const times = (character: string, count: number): string => character.repeat(count);
  const width = CONTRACT_LIMITS.tableColumnsMax;
  return {
    id: ID,
    version: MAX,
    rank: MAX,
    title: times('题', CONTRACT_LIMITS.cardTitleChars),
    summary: times('述', CONTRACT_LIMITS.cardSummaryChars),
    claimIds: Array.from({ length: CONTRACT_LIMITS.cardCitations }, () => ID),
    sourceIds: Array.from({ length: CONTRACT_LIMITS.cardCitations }, () => ID),
    sources: Array.from({ length: CONTRACT_LIMITS.cardSources }, (_, index) => ({
      id: ID,
      title: times('题', CONTRACT_LIMITS.sourceTitleChars),
      url: longUrl(`card-${index}`),
    })),
    status: 'contested',
    visual: {
      kind: 'table',
      columns: Array.from({ length: width }, () => times('列', CONTRACT_LIMITS.tableColumnLabelChars)),
      rows: Array.from({ length: CONTRACT_LIMITS.tableRowsMax }, () =>
        Array.from({ length: width }, () => times('格', CONTRACT_LIMITS.tableCellChars)),
      ),
      cellProvenance: Array.from({ length: CONTRACT_LIMITS.tableRowsMax }, () =>
        Array.from({ length: width }, () => ({
          claimId: ID,
          sourceIds: Array.from({ length: CONTRACT_LIMITS.cardCitations }, () => ID),
        })),
      ),
    },
  };
}

/** One event of each type. Each value has the limit of the contract. */
function maximalEvents(card: FindingCard): RunEventPayload[] {
  const ID = 'i'.repeat(CONTRACT_LIMITS.idChars);
  return [
    { type: 'run.started', startedAt: AT },
    { type: 'run.phase', phase: 'writing' },
    { type: 'run.stats', activeBranches: MAX, sourcesExamined: MAX, findings: MAX },
    { type: 'finding.upserted', finding: card },
    { type: 'finding.removed', findingId: ID, version: MAX },
    { type: 'report.started', version: MAX },
    { type: 'report.delta', version: MAX, offset: MAX, text: '文'.repeat(CONTRACT_LIMITS.reportChars) },
    { type: 'report.completed', artifactId: ID, version: MAX, revised: true, verificationStatus: 'partial' },
    { type: 'run.terminal', status: 'partial', reason: '因'.repeat(CONTRACT_LIMITS.terminalReasonChars) },
  ];
}

/** Stores a record of each kind for `run`. */
async function populate(run: ResearchRun): Promise<{ report: ReportArtifact; settled: ProviderAttempt; pending: ProviderAttempt }> {
  await storeRun(system, run);
  const id = run.id;
  const batch = sampleBatch(id);
  const result = consolidate(appended(ledgerOf(run), batch));
  await system.transaction(async (tx) => {
    await tx.evidence.saveLedger(result.ledger);
    await tx.evidence.saveCaptures(id, batch.sources);
    await tx.events.append(id, [{ type: 'run.started', startedAt: AT }, ...result.events]);
  });
  const report = await system.artifacts.saveReport(reportOf(id, 1));
  await system.artifacts.saveDraft({ runId: id, version: 1, origin: 'writer', completion: 'complete', text: 'Draft' });
  await system.tasks.admit({ runId: id, taskType: 'research.run', taskKey: 'task-a', input: { step: 1 } });
  await system.tasks.markDispatched(id, 'task-a', { queueName: 'deep', absurdTaskId: 'absurd-a' });
  await system.tasks.start(id, 'task-a');
  await system.tasks.complete(id, 'task-a', { ok: true });
  await system.tasks.admit({ runId: id, taskType: 'research.run', taskKey: 'task-b' });
  const settled = await system.providerAttempts.startAttempt({ ...START, runId: id, reservationId: 'reservation_settled' });
  await system.providerAttempts.finishAttempt(settled.id, ANSWERED);
  const pending = await system.providerAttempts.startAttempt({ ...START, runId: id, reservationId: 'reservation_pending' });
  return { report, settled, pending };
}

/** Each record of one run, as the store of its owner reads it. */
async function snapshotOf(store: PostgresStore, runId: string): Promise<unknown> {
  return {
    run: await store.runs.find(runId),
    events: await store.events.listAfter(runId),
    sources: await store.evidence.listSources(runId),
    content: await store.evidence.findContent(runId, 's1'),
    report: await store.artifacts.findLatestReport(runId),
    draft: await store.artifacts.findLatestDraft(runId),
    tasks: await store.tasks.list(runId),
    attempts: await store.providerAttempts.listAttempts(runId),
    summary: await store.providerAttempts.summarize(runId),
  };
}

const context = (runId: string): CallContext => ({
  runId,
  taskId: 'task_1',
  traceId: 'trace_1',
  deadlineMs: 1_060_000,
  reservationId: 'reservation_1',
  signal: new AbortController().signal,
});

interface Dice {
  next(): number;
  int(max: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
  shuffled<T>(items: readonly T[]): T[];
  subset<T>(items: readonly T[]): T[];
}

/** A generator of random numbers that a seed makes repeatable (mulberry32). */
function diceOf(seed: number): Dice {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number): number => Math.floor(next() * max);
  const shuffled = <T>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const other = int(index + 1);
      [copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
    }
    return copy;
  };
  return {
    next,
    int,
    pick: <T>(items: readonly T[]): T => items[int(items.length)] as T,
    chance: (probability: number): boolean => next() < probability,
    shuffled,
    subset: <T>(items: readonly T[]): T[] => shuffled(items).slice(0, int(items.length + 1)),
  };
}

const QUESTIONS = ['q1', 'q2', 'q3'];
const BRANCHES = ['b1', 'b2', 'b3'];
const SENTENCES = [
  'Toll revenue reached $120 million in 2024.',
  'The toll for a two-axle vehicle is $9.75.',
  'Traffic fell by 8 percent after the increase.',
  'The bridge district published the figures in March.',
  'A report costs 42 cents to verify.',
  'The board meets on the first Friday of each month.',
  'Revenue covers 91 percent of the operating budget.',
  'The discount for two-axle vehicles ends in 2027.',
];
const CORPUS = [...SENTENCES].reverse().join('  \n');
const SOURCE_IDS = ['s-alpha', 's-beta', 's-gamma', 's-delta', 's-epsilon', 's-zeta', 's-eta', 's-theta'];
const CANONICALS = [
  'https://a.example.org/toll',
  'https://b.example.org/toll',
  'https://c.example.org/toll',
  'https://a.example.org/revenue',
];
const HASHES = ['h1', 'h2', 'h3'];
// Most evidence supports a claim, so that a consolidation of the batches has cards.
const RELATIONS: readonly Relation[] = ['supports', 'supports', 'supports', 'contradicts', 'insufficient'];
const SOURCE_TIERS: readonly SourceTier[] = ['primary', 'secondary', 'blog', 'forum', 'unreliable'];

/** Another form of the same text: the case and the whitespace can differ. A statement of a claim can use it. */
function textForm(dice: Dice, sentence: string): string {
  const spaced = spacedForm(dice, sentence);
  return dice.chance(0.2) ? spaced.toUpperCase() : dice.chance(0.25) ? spaced.toLowerCase() : spaced;
}

/** The same text with other whitespace. A quoted excerpt can differ from the captured content in whitespace only. */
function spacedForm(dice: Dice, sentence: string): string {
  const spaced = dice.chance(0.3) ? sentence.replaceAll(' ', '  ') : sentence;
  return dice.chance(0.3) ? ` ${spaced}\n` : spaced;
}

function randomPlan(dice: Dice, topic: string): ResearchPlan {
  return {
    question: topic,
    requiredQuestions: dice.subset(QUESTIONS).map((id) => ({ id, text: `Question ${id}`, importance: Math.round(dice.next() * 100) / 10 })),
    branches: [{ id: 'b1', objective: 'Find the cost.', requiredQuestionIds: dice.subset(QUESTIONS), queries: ['cost'] }],
  };
}

/** A batch with sources, passages and candidate claims that share texts, or that another form of a text states again. */
function generatedBatch(dice: Dice, runId: string, index: number, batchIds: readonly string[]): EvidenceBatch {
  const id = batchIds.length > 0 && dice.chance(0.15) ? dice.pick(batchIds) : `batch-${index}`;
  const sources: SourceSpec[] = Array.from({ length: 1 + dice.int(4) }, (_, position) => {
    const canonical = dice.pick(CANONICALS);
    return {
      id: dice.pick(SOURCE_IDS),
      url: dice.chance(0.5) ? `${canonical}?utm=${dice.pick(['a', 'b'])}` : canonical,
      canonicalUrl: canonical,
      hash: dice.pick(HASHES),
      content: CORPUS,
      title: `Source ${position}`,
      contentRef: `content/${dice.int(3)}`,
      ...(dice.chance(0.3) ? { group: dice.pick(['a.example.org', 'b.example.org']) } : {}),
    };
  });
  const sourceIds = sources.map((source) => source.id);
  const passages: PassageSpec[] = Array.from({ length: dice.int(5) }, (_, position) => {
    const sentence = dice.pick(SENTENCES);
    const offsets = dice.chance(0.2);
    return {
      key: `p${position}`,
      // One passage of ten quotes a source that is not in the batch.
      source: dice.chance(0.1) ? 's-none' : dice.pick(sourceIds),
      text: offsets ? sentence : spacedForm(dice, sentence),
      ...(offsets ? { offsets: true } : {}),
      ...(dice.chance(0.5) ? { page: dice.pick([0, 1, 2, 12]) } : {}),
    };
  });
  const qualifiers = dice.pick([undefined, [], ['2024'], ['2024', '2025']]);
  const candidates: CandidateSpec[] = Array.from({ length: dice.int(4) }, () => ({
    text: textForm(dice, dice.pick(SENTENCES)),
    kind: dice.pick(CLAIM_KINDS),
    questions: dice.subset(QUESTIONS),
    qualifiers: dice.chance(0.5) ? qualifiers : dice.pick([undefined, ['2026'], ['2026', '2024']]),
    ...(dice.chance(0.3) ? { asOf: dice.pick(['2024', '2025-01', '2026-11-02']) } : {}),
    evidence: Array.from({ length: 1 + dice.int(3) }, () => ({
      passageKey: passages.length === 0 ? 'p-none' : `p${dice.int(passages.length)}`,
      relation: dice.pick(RELATIONS),
      ...(dice.chance(0.4) ? { sourceTier: dice.pick(SOURCE_TIERS) } : {}),
      ...(dice.chance(0.4) ? { judgment: { providerId: 'judge-1', score: Math.round(dice.next() * 1000) / 1000 } } : {}),
    })),
  }));
  return batchOf(runId, id, dice.pick(BRANCHES), sources, passages, candidates);
}

describe('the migration runner', () => {
  it('reads the migrations of the package in order, and the Absurd migration is the pinned file', () => {
    const migrations = readMigrations(MIGRATIONS);
    expect(migrations.map((migration) => migration.id)).toEqual(MIGRATION_IDS);
    expect(migrations[1].checksum).toBe(ABSURD_SHA256);
    // A database that applied the third migration refuses it with another content, so its checksum is pinned here.
    expect(migrations[2].checksum).toBe(SYNTHESIZE_SHA256);
    const pinned = readFileSync(join(ROOT, 'spikes', 'absurd-coordinator', 'schema', 'absurd-0.5.1.sql'), 'utf8');
    expect(migrations[1].sql).toBe(pinned);
  });

  it('the package has the command, and the README and the setup guide say to run it before the API and before each worker', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(manifest.scripts['db:migrate']).toBe('bun run src/persistence/migrate.ts');
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8').split('\n');
    const command = readme.findIndex((line) => line.includes('bun run db:migrate'));
    expect(command).toBeGreaterThan(0);
    expect(readme[command - 1]).toContain('# 5.');
    expect(readme[command - 1]).toContain('before you start the API or a worker');
    // Each command that starts the API or a worker comes after the migrations.
    const starts = readme.flatMap((line, index) => /\bbun run dev(:api|:worker|$)/.test(line) ? [index] : []);
    expect(starts.length).toBeGreaterThan(0);
    expect(Math.min(...starts)).toBeGreaterThan(command);
    expect(readme[Math.min(...starts) - 1]).toContain('# 6.');
    const setup = readFileSync(join(ROOT, 'docs', 'setup.md'), 'utf8');
    expect(setup).toContain('before you start the API and before each worker starts');
    expect(setup).toContain('safe to repeat');
  });

  it('applies each migration once from an empty database, and a second run applies nothing', async () => {
    expect(appliedInSetup).toEqual(MIGRATION_IDS);
    const again = await migrate(pool);
    expect(again).toEqual({ applied: [], skipped: MIGRATION_IDS });
    const migrations = readMigrations(MIGRATIONS);
    expect(migrations.map((migration) => migration.id)).toEqual(MIGRATION_IDS);
    const table = await pool.query<{ id: string; checksum: string; execution_ms: number }>(
      'select id, checksum, execution_ms from schema_migrations order by id',
    );
    expect(table.rows).toEqual(migrations.map(({ id, checksum }, index) => ({
      id, checksum: index === 1 ? ABSURD_SHA256 : index === 2 ? SYNTHESIZE_SHA256 : checksum, execution_ms: expect.any(Number),
    })));
  });

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  it('the package command applies the migrations and reports a database that is up to date', async () => {
    const cli = await createPrivateDatabase({ serverUrl: database.adminUrl, suffix: 'persistence_cli' });
    try {
      // A run without a URL must not reach a default server of the machine: the port 1 accepts no connection.
      const run = (env: Record<string, string>) =>
        spawnSync(process.execPath, ['run', 'db:migrate'], {
          cwd: ROOT,
          env: { ...process.env, PGHOST: '127.0.0.1', PGPORT: '1', ...env },
          encoding: 'utf8',
        });
      // Bun prints the command of `bun run` on stderr. The script itself writes nothing there when it succeeds.
      const errorsOf = (output: { stderr: string }): string =>
        output.stderr
          .split('\n')
          .filter((line) => line !== '' && !line.startsWith('$ bun run '))
          .join('\n');
      const first = run({ DATABASE_URL: cli.url });
      expect([first.status, first.error?.message, errorsOf(first)]).toEqual([0, undefined, '']);
      expect(first.stdout).toContain('applied 0001_initial_schema in');
      expect(first.stdout).toContain('applied 0002_absurd_0.5.1 in');
      expect(first.stdout).toContain('applied 0003_provider_attempts_synthesize in');
      expect(first.stdout).toContain('applied 0005_evidence_verdicts in');
      expect(first.stdout).toContain('applied 0006_provider_responses in');
      const second = run({ DATABASE_URL: cli.url });
      expect([second.status, second.error?.message, errorsOf(second)]).toEqual([0, undefined, '']);
      expect(second.stdout).not.toContain('applied ');
      expect(second.stdout).toContain(`The database schema is up to date: ${MIGRATION_IDS.length} migrations.`);
      const cliPool = new pg.Pool({ connectionString: cli.url });
      try {
        expect((await cliPool.query('select absurd.get_schema_version() as version')).rows[0].version).toBe('0.5.1');
        const applied = await cliPool.query<{ id: string }>('select id from schema_migrations order by id');
        expect(applied.rows.map((row) => row.id)).toEqual(MIGRATION_IDS);
        const tables = await cliPool.query<{ table_name: string }>(
          `select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
        );
        for (const name of SPEC_TABLES) expect(tables.rows.map((row) => row.table_name), name).toContain(name);
      } finally {
        await cliPool.end();
      }
      const missing = run({ DATABASE_URL: '' });
      expect([missing.status, missing.stderr]).toEqual([1, expect.stringContaining('DATABASE_URL is not set')]);
      const offline = run({ DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/postgres' });
      expect(offline.status).toBe(1);
      expect(offline.stderr).toContain('The migrations did not complete');
    } finally {
      await cli.close();
    }
  }, READY_MS + limitFor(3));

  it('the migration table prevents the second application of the Absurd schema', async () => {
    const sql = readFileSync(join(MIGRATIONS, '0002_absurd_0.5.1.sql'), 'utf8');
    const error = await failureOf(() => pool.query(sql));
    expect(error.message).toContain('function "current_time" already exists with same argument types');
    expect((await migrate(pool)).applied).toEqual([]);
    expect((await pool.query('select absurd.get_schema_version() as version')).rows[0].version).toBe('0.5.1');
  });

  it('the Absurd schema reports version 0.5.1 and has only the table queues', async () => {
    expect((await pool.query('select absurd.get_schema_version() as version')).rows[0].version).toBe('0.5.1');
    const tables = await pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = 'absurd' order by table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(['queues']);
  });

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  it('runners that start at the same time apply each migration once', async () => {
    const race = await createPrivateDatabase({ serverUrl: database.adminUrl, suffix: 'persistence_race' });
    const racePool = new pg.Pool({ connectionString: race.url, max: 8 });
    try {
      const reports = await Promise.all(Array.from({ length: 8 }, () => migrate(racePool)));
      expect(reports.flatMap((report) => report.applied.map((item) => item.id)).sort()).toEqual(MIGRATION_IDS);
      expect(reports.filter((report) => report.applied.length === MIGRATION_IDS.length)).toHaveLength(1);
      const applied = await racePool.query<{ id: string }>('select id from schema_migrations order by id');
      expect(applied.rows.map((row) => row.id)).toEqual(MIGRATION_IDS);
      expect((await racePool.query('select absurd.get_schema_version() as version')).rows[0].version).toBe('0.5.1');
    } finally {
      await racePool.end();
      await race.close();
    }
  }, READY_MS + limitFor(3));

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  it('a migration that fails leaves the database as it was, and the next run applies the migrations', async () => {
    const atomic = await createPrivateDatabase({ serverUrl: database.adminUrl, suffix: 'persistence_atomic' });
    const atomicPool = new pg.Pool({ connectionString: atomic.url, max: 2 });
    try {
      const [first, second, third] = readMigrations(MIGRATIONS);
      const broken: Migration = {
        id: '0004_probe',
        checksum: 'f'.repeat(64),
        sql: 'create table migration_probe (id integer);\nselect 1 / 0;',
      };
      const error = await failureOf(() => migrate(atomicPool, [first, second, third, broken]));
      expect(error.message).toContain('"0004_probe" failed');
      const schemas = await atomicPool.query<{ nspname: string }>(`select nspname from pg_namespace where nspname = 'absurd'`);
      expect(schemas.rows).toEqual([]);
      const tables = await atomicPool.query<{ table_name: string }>(
        `select table_name from information_schema.tables where table_schema = 'public'`,
      );
      expect(tables.rows).toEqual([]);
      expect((await migrate(atomicPool)).applied.map((item) => item.id)).toEqual(MIGRATION_IDS);
      expect((await atomicPool.query('select absurd.get_schema_version() as version')).rows[0].version).toBe('0.5.1');
    } finally {
      await atomicPool.end();
      await atomic.close();
    }
  }, READY_MS + limitFor(3));

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  it('a directory gives the migrations in the order of the names, and two files with one number are an error', async () => {
    const directory = await createScratch('migrations');
    const order = await createPrivateDatabase({ serverUrl: database.adminUrl, suffix: 'persistence_order' });
    const orderPool = new pg.Pool({ connectionString: order.url, max: 2 });
    try {
      // The files are written in another order than the order of their names. Each file makes one table.
      const names = ['0006_f', '0001_a', '0008_h', '0003_c', '0010_j', '0002_b', '0009_i', '0005_e', '0004_d', '0007_g'];
      for (const name of names) {
        await writeFile(join(directory, `${name}.sql`), `create table probe_${name.slice(5)} (id integer);\n`);
      }
      const migrations = readMigrations(directory);
      expect(migrations.map((migration) => migration.id)).toEqual([...names].sort());
      // A migration can use a table of the migration before it, so the runner keeps the order of the names.
      expect((await migrate(orderPool, migrations)).applied.map((item) => item.id)).toEqual(migrations.map((migration) => migration.id));
      const tables = await orderPool.query<{ table_name: string }>(
        `select table_name from information_schema.tables where table_schema = 'public' and table_name like 'probe_%'`,
      );
      expect(tables.rows).toHaveLength(names.length);
      // Two files with one number are an error before the runner connects to a database.
      await writeFile(join(directory, '0003_d.sql'), 'select 1;');
      expect(() => readMigrations(directory)).toThrow('Two migrations have the number 0003');
    } finally {
      await orderPool.end();
      await order.close();
      await removeScratch(directory);
    }
  }, READY_MS + limitFor(3));

  it('a file of SQL with a name that the runner does not read is an error that names the file', async () => {
    const directory = await createScratch('migrations');
    try {
      await writeFile(join(directory, '0001_a.sql'), 'select 1;');
      // A name with a capital letter does not match the pattern, and a reader that drops it in silence applies no migration.
      await writeFile(join(directory, '0007_AddTable.sql'), 'create table added (id integer);');
      expect(() => readMigrations(directory)).toThrow('The file "0007_AddTable.sql"');
      await unlink(join(directory, '0007_AddTable.sql'));
      // A file of another type is no migration, and it is no error.
      await writeFile(join(directory, 'README.md'), 'The order of the migrations is the order of the names.');
      expect(readMigrations(directory).map((migration) => migration.id)).toEqual(['0001_a']);
    } finally {
      await removeScratch(directory);
    }
  });

  it('a runner refuses an applied migration with another checksum, and a migration that has no file', async () => {
    const [first, second, third, ...rest] = readMigrations(MIGRATIONS);
    // The runner refuses a migration without a file before it compares a checksum, so the list names each migration.
    const changed = await failureOf(() => migrate(pool, [first, second, { ...third, checksum: '0'.repeat(64) }, ...rest]));
    expect(changed.message).toContain('changed after the database applied it');
    // The fault is in the files and not in the database: the runner gives a plain error, and no code of the store.
    expect(changed).not.toBeInstanceOf(PersistenceError);
    const missing = await failureOf(() => migrate(pool, [first]));
    expect(missing.message).toContain('the migrations have no file for it');
    expect(missing).not.toBeInstanceOf(PersistenceError);
    const count = await pool.query<{ count: number }>('select count(*)::int as count from schema_migrations');
    expect(count.rows[0].count).toBe(MIGRATION_IDS.length);
  });
});

describe('the tables and the keys', () => {
  it('each table of spec.md §8.1 exists, with the records of the tasks and the cursor of the coordinator', async () => {
    const tables = (
      await pool.query<{ table_name: string }>(`select table_name from information_schema.tables where table_schema = 'public'`)
    ).rows.map((row) => row.table_name);
    for (const name of SPEC_TABLES) expect(tables, name).toContain(name);

    const runColumns = (
      await pool.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'research_runs'`,
      )
    ).rows.map((row) => row.column_name);
    for (const column of COORDINATOR_COLUMNS) expect(runColumns, column).toContain(column);

    // Each child table names the owner of its run in its key to the run, and it ends with its run.
    const keys = await pool.query<{ child: string; columns: string[]; on_delete: string }>(
      `select distinct c.conrelid::regclass::text as child, c.confdeltype as on_delete,
         (select array_agg(a.attname order by array_position(c.conkey, a.attnum))::text[] from pg_attribute a
          where a.attrelid = c.conrelid and a.attnum = any (c.conkey)) as columns
       from pg_constraint c
       where c.contype = 'f' and c.confrelid = 'research_runs'::regclass and c.conrelid <> 'research_runs'::regclass`,
    );
    expect(keys.rows.map((row) => row.child).sort()).toEqual(CHILD_TABLES);
    for (const key of keys.rows) {
      expect(key.columns, key.child).toEqual(['run_id', 'owner_id']);
      expect(key.on_delete, key.child).toBe('c');
    }

    // The run is the first column of the key of each table that belongs to a run.
    const leading = await pool.query<{ child: string; first: string }>(
      `select c.conrelid::regclass::text as child, a.attname as first
       from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
       where c.contype = 'p' and c.conrelid = any ($1::regclass[])`,
      [CHILD_TABLES],
    );
    expect(
      leading.rows.map((row) => [row.child, row.first]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    ).toEqual(CHILD_TABLES.map((table) => [table, 'run_id']));

    const taskColumns = (
      await pool.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'research_run_tasks'`,
      )
    ).rows.map((row) => row.column_name);
    for (const column of ['task_key', 'state', 'input', 'result', 'result_seq']) expect(taskColumns, column).toContain(column);
  });

  it('indexes cover the run, the event sequence, the canonical URL, the content hash and the relations', async () => {
    const indexes = (
      await pool.query<{ tablename: string; indexdef: string }>(`select tablename, indexdef from pg_indexes where schemaname = 'public'`)
    ).rows;
    const covers = (table: string, ...columns: string[]): boolean =>
      indexes
        .filter((row) => row.tablename === table)
        .some((row) => columns.every((column) => new RegExp(`\\b${column}\\b`).test(row.indexdef)));
    expect(covers('research_run_events', 'run_id', 'seq')).toBe(true);
    expect(covers('source_snapshots', 'run_id', 'canonical_url_hash', 'content_hash')).toBe(true);
    expect(covers('source_snapshots', 'canonical_url_hash')).toBe(true);
    expect(covers('source_snapshots', 'content_hash')).toBe(true);
    expect(covers('claim_evidence_links', 'claim_id', 'passage_id')).toBe(true);
    // The index of a passage starts with the run and the passage: it answers which claims a passage has.
    expect(
      indexes.some((row) => row.tablename === 'claim_evidence_links' && /btree \(run_id, passage_id\)/.test(row.indexdef)),
    ).toBe(true);
    expect(covers('candidate_evidence_links', 'passage_id')).toBe(true);
    expect(covers('evidence_passages', 'source_id', 'text_hash')).toBe(true);
    expect(covers('evidence_candidates', 'branch_id', 'key_hash')).toBe(true);
    expect(covers('research_runs', 'owner_id', 'created_at')).toBe(true);
    expect(covers('research_run_tasks', 'state')).toBe(true);
    expect(covers('provider_attempts', 'run_id')).toBe(true);
  });

  it('a completion sequence belongs to one task of a run, and an identifier of an attempt belongs to one attempt', async () => {
    const first = (await storeRun(system, newRun())).run.id;
    const second = (await storeRun(system, newRun())).run.id;
    await system.tasks.admit({ runId: first, taskType: 'research.branch', taskKey: 'done' });
    await system.tasks.admit({ runId: first, taskType: 'research.branch', taskKey: 'waiting' });
    await system.tasks.start(first, 'done');
    await system.tasks.complete(first, 'done', {});
    const SAME_SEQUENCE = `update research_run_tasks set result_seq = 1 where run_id = $2 and task_key = 'waiting' and $1::text is null`;
    expect((await probe(SAME_SEQUENCE, [first]))?.code).toBe('conflict');
    const attempt = await system.providerAttempts.startAttempt({ ...START, runId: first });
    // The ledger reads an attempt by its identifier alone, so the identifier is unique over all runs.
    const SAME_ID = `insert into provider_attempts (run_id, owner_id, id, task_id, trace_id, reservation_id, provider, operation,
        status, started_at_ms, deadline_ms, timeout_ms, reservation)
      select r.id, r.owner_id, $2::varchar, 'task', 'trace', 'reservation', 'fixture', 'search', 'pending', 1, 2, 1, '{}'::jsonb
      from research_runs r where r.id = $3 and $1::text is null`;
    expect((await probe(SAME_ID, [attempt.id, second]))?.code).toBe('conflict');
  });

  it('a second insert of one batch adds no row', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const batch = sampleBatch(id);
    const pending = appended(ledgerOf(run), batch);
    await save(pending);
    const result = consolidate(pending);
    await save(result.ledger, result.events);
    expect(result.ledger.cards.map((card) => card.id)).toEqual(['finding-1', 'finding-2']);
    const counts = await countsOf(id);
    expect(counts).toEqual([1, 1, 2, 2, 2, 2, 2, 2]);

    // 1. The same batch, from a ledger that another connection read from the store.
    const copy = await loadedLedger(id);
    const replay = appendBatch(copy, batch);
    if (!replay.success) throw new Error(replay.error.message);
    expect(replay.outcome).toBe('duplicate');
    await save(replay.ledger);
    expect(await countsOf(id)).toEqual(counts);
    // 2. The ledger as it was before the consolidation.
    await save(pending);
    expect(await countsOf(id)).toEqual(counts);
    // 3. The same batch identifier with another content: the first delivery wins.
    await save(appended(copy, anotherBatch(id, batch.id)));
    expect(await countsOf(id)).toEqual(counts);
    // 4. The same consolidation another time.
    const again = consolidate(copy);
    await save(again.ledger, again.events);
    expect(again.events).toEqual([]);
    expect(await countsOf(id)).toEqual(counts);
    expect(await fresh.events.listAfter(id)).toHaveLength(2);
    expect(sameContent(await loadedLedger(id), again.ledger)).toBe(true);
  });

  it('the database refuses a second row with the key of the ledger', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    await save(consolidate(appended(ledgerOf(run), sampleBatch(id))).ledger);
    const otherId = { position: 900, id: 'probe-copy' };
    const cases: readonly (readonly [name: string, table: string, patch: Record<string, unknown>, code: string])[] = [
      ['a batch with the identifier of a stored batch', 'evidence_batches', { position: 900 }, 'conflict'],
      ['a source with the identifier of a stored source', 'source_snapshots', { position: 900 }, 'conflict'],
      ['a source with the canonical URL and the content hash of a stored source', 'source_snapshots', otherId, 'conflict'],
      [
        'a source with a hash that is not the hash of its canonical URL',
        'source_snapshots',
        { ...otherId, canonical_url: 'https://other.example.org/a' },
        'invalid',
      ],
      ['a passage with the source, the page and the text of a stored passage', 'evidence_passages', otherId, 'conflict'],
      [
        'a passage with a hash that is not the hash of its normalized text',
        'evidence_passages',
        { ...otherId, page_number: 900, normalized_text: 'Another text.' },
        'invalid',
      ],
      ['a raw candidate claim with the branch and the key of a stored candidate claim', 'evidence_candidates', otherId, 'conflict'],
      [
        'a raw candidate claim with a hash that is not the hash of its key',
        'evidence_candidates',
        { ...otherId, branch_id: 'branch-probe', content_key: '["Another text."]' },
        'invalid',
      ],
      ['a claim with the normalized text of a stored claim', 'research_claims', otherId, 'conflict'],
      [
        'a claim with a hash that is not the hash of its normalized text',
        'research_claims',
        { ...otherId, normalized_text: 'Another text.' },
        'invalid',
      ],
      ['a second link between a claim and a passage', 'claim_evidence_links', { position: 900 }, 'conflict'],
      ['a second link between a raw candidate claim and a passage', 'candidate_evidence_links', { position: 900 }, 'conflict'],
    ];
    for (const [name, table, patch, code] of cases) {
      expect([(await copyRow(table, id, patch))?.code, name]).toEqual([code, name]);
    }
    // A passage without a page and a passage of page 0 are two passages.
    expect(await copyRow('evidence_passages', id, { ...otherId, page_number: 0 })).toBeNull();
    expect(await countsOf(id)).toEqual([1, 1, 2, 2, 2, 2, 2, 2]);
  });

  it('a source is unique by its identifier, and by its canonical URL with its content hash', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const source = (name: string, url: string, hash = 'h1'): SourceSpec => ({ id: name, url, content: CONTENT, hash });
    let ledger = appended(
      ledgerOf(run),
      batchOf(
        id,
        'batch-1',
        'b1',
        [source('src-b', 'https://one.example.org/a'), source('src-a', 'https://one.example.org/b')],
        [],
        [],
      ),
    );
    // The order of acceptance, and the identifier of each input.
    expect(ledger.sources.map((item) => item.id)).toEqual(['src-b', 'src-a']);
    // The same content under another identifier, another link form and another title is the stored source.
    ledger = appended(
      ledger,
      batchOf(
        id,
        'batch-2',
        'b1',
        [
          {
            ...source('src-copy', 'https://one.example.org/a?utm_source=x'),
            canonicalUrl: 'https://one.example.org/a',
            title: 'Another title',
          },
        ],
        [],
        [],
      ),
    );
    expect(ledger.sources.map((item) => item.id)).toEqual(['src-b', 'src-a']);
    // Another canonical link, or another content hash, makes another source.
    ledger = appended(
      ledger,
      batchOf(
        id,
        'batch-3',
        'b1',
        [source('src-c', 'https://one.example.org/c'), source('src-d', 'https://one.example.org/a', 'h2')],
        [],
        [],
      ),
    );
    expect(ledger.sources.map((item) => item.id)).toEqual(['src-b', 'src-a', 'src-c', 'src-d']);
    // The same identifier with another canonical link is a rejection: a source does not change.
    const conflict = appendBatch(ledger, batchOf(id, 'batch-4', 'b1', [source('src-a', 'https://one.example.org/other')], [], []));
    if (!conflict.success) throw new Error(conflict.error.message);
    expect(conflict.rejected.map((item) => item.code)).toEqual(['id_conflict']);
    expect(conflict.ledger.sources).toBe(ledger.sources);
    await save(ledger);
    expect(await fresh.evidence.listSources(id)).toEqual([...ledger.sources]);
    expect(sameContent(await loadedLedger(id), ledger)).toBe(true);
    // The citation identifiers of a frozen dossier follow the pages of the sources in their stored order. The sources
    // `src-b` and `src-d` are two captures of one page, so they have one identifier.
    const frozen = freezeDossier(await loadedLedger(id), { frozenAt: AT, stopReason: 'sufficient' });
    if (!frozen.success) throw new Error(frozen.error.message);
    await save(frozen.ledger, frozen.events);
    const citations = [
      ['S1', 'src-b'],
      ['S2', 'src-a'],
      ['S3', 'src-c'],
      ['S1', 'src-d'],
    ];
    expect(frozen.dossier.citations?.map((item) => [item.citationId, item.sourceId])).toEqual(citations);
    expect((await loadedLedger(id)).dossier?.citations?.map((item) => [item.citationId, item.sourceId])).toEqual(citations);
  });

  it('a passage is unique by its source, its page and its normalized text', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const passage = (key: string, text: string, options: { page?: number; offsets?: boolean } = {}): PassageSpec => ({
      key,
      source: 's1',
      text,
      ...options,
    });
    let ledger = appended(
      ledgerOf(run),
      batchOf(
        id,
        'batch-1',
        'b1',
        [ONE],
        [
          passage('p1', TOLL),
          passage('p2', TOLL, { page: 0 }),
          passage('p3', TOLL, { page: 1 }),
          passage('p4', REVENUE),
          passage('p5', `  ${TOLL}  \n`),
          passage('p6', 'Revenue   rose in 2024.\n'),
          passage('p7', TOLL, { offsets: true }),
        ],
        [],
      ),
    );
    // p5 and p6 differ from p1 and p4 in whitespace only, and p7 has the key of p1. They are the stored passages.
    expect(ledger.passages.map((item) => [item.id, item.sourceId, item.pageNumber ?? null])).toEqual([
      ['passage-1', 's1', null],
      ['passage-2', 's1', 0],
      ['passage-3', 's1', 1],
      ['passage-4', 's1', null],
    ]);
    // The stored passage keeps its first form.
    expect(ledger.passages[0]).toEqual({ id: 'passage-1', sourceId: 's1', text: TOLL });
    // Another source makes another passage of the same text.
    const two: SourceSpec = { id: 's2', url: 'https://two.example.org/toll', content: CONTENT };
    ledger = appended(ledger, batchOf(id, 'batch-2', 'b1', [ONE, two], [{ key: 'q1', source: 's2', text: TOLL }], []));
    expect(ledger.passages.map((item) => [item.id, item.sourceId])).toEqual([
      ['passage-1', 's1'],
      ['passage-2', 's1'],
      ['passage-3', 's1'],
      ['passage-4', 's1'],
      ['passage-5', 's2'],
    ]);
    // Another page makes another passage. A passage with offsets is the stored passage when the key is the same.
    ledger = appended(
      ledger,
      batchOf(
        id,
        'batch-3',
        'b1',
        [ONE],
        [passage('p8', TOLL, { page: 2 }), passage('p9', REVENUE, { offsets: true }), passage('p10', TRAFFIC)],
        [],
      ),
    );
    const shape = [
      ['passage-1', null],
      ['passage-2', 0],
      ['passage-3', 1],
      ['passage-4', null],
      ['passage-5', null],
      ['passage-6', 2],
      ['passage-7', null],
    ];
    expect(ledger.passages.map((item) => [item.id, item.pageNumber ?? null])).toEqual(shape);
    await save(ledger);
    const loaded = await loadedLedger(id);
    expect(sameContent(loaded, ledger)).toBe(true);

    // The database refuses another row with the key of a stored passage, also when the text has another form.
    const PASSAGE_PROBE = `insert into evidence_passages (run_id, owner_id, position, id, source_id, text, normalized_text, text_hash, page_number)
      select run_id, owner_id, 900, 'probe', 's1', 'The TOLL is   $9.75.', $3::text,
        encode(sha256(convert_to($3::text, 'UTF8')), 'hex'), $4::bigint
      from evidence_passages where run_id = $2 and ($1::text is null or owner_id = $1::text) limit 1`;
    const TOLL_KEY = 'the toll is $9.75.';
    for (const page of [null, 0, 2]) {
      expect([(await probe(PASSAGE_PROBE, [id, TOLL_KEY, page]))?.code, String(page)]).toEqual(['conflict', String(page)]);
    }
    expect((await probe(PASSAGE_PROBE, [id, 'revenue rose in 2024.', null]))?.code).toBe('conflict');
    // A text that no passage of the source has is not a second row with a key.
    expect(await probe(PASSAGE_PROBE, [id, 'the board meets on friday.', null])).toBeNull();
  });

  it('a raw candidate claim is unique by its branch and by the key of its content', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const PASSAGES: readonly PassageSpec[] = [
      { key: 'p1', source: 's1', text: TOLL },
      { key: 'p2', source: 's1', text: REVENUE },
    ];
    const form: PassageSpec = { key: 'p9', source: 's1', text: `  ${TOLL}\n` };
    // The stored identifier of each passage key of the batches.
    const passageIds: Readonly<Record<string, string>> = { p1: 'passage-1', p2: 'passage-2', p9: 'passage-1' };
    const judged = on('p1', 'supports', { sourceTier: 'primary', judgment: { providerId: 'judge-1', score: 0.9 } });
    const BASE: CandidateSpec = {
      text: TOLL,
      kind: 'fact',
      questions: ['q1'],
      qualifiers: ['2026'],
      asOf: '2026-01',
      evidence: [on('p1', 'supports')],
    };
    // Each pair differs in one member. `same` tells whether the ledger stores one candidate claim or two.
    const CASES: readonly (readonly [name: string, first: CandidateSpec, second: CandidateSpec, same: boolean])[] = [
      ['another normalized text', BASE, { ...BASE, text: 'The toll is $8.' }, false],
      ['another kind', BASE, { ...BASE, kind: 'estimate' }, false],
      ['other required questions', BASE, { ...BASE, questions: ['q1', 'q2'] }, false],
      ['other qualifiers', BASE, { ...BASE, qualifiers: ['2025'] }, false],
      ['another asOf', BASE, { ...BASE, asOf: '2026-02' }, false],
      ['another evidence passage', BASE, { ...BASE, evidence: [on('p2', 'supports')] }, false],
      ['another relation', BASE, { ...BASE, evidence: [on('p1', 'contradicts')] }, false],
      ['another batch', BASE, BASE, true],
      ['another order of the required questions', { ...BASE, questions: ['q1', 'q2'] }, { ...BASE, questions: ['q2', 'q1'] }, true],
      ['another order of the qualifiers', { ...BASE, qualifiers: ['2026', '2025'] }, { ...BASE, qualifiers: ['2025', '2026'] }, true],
      [
        'another order of the evidence',
        { ...BASE, evidence: [on('p1', 'supports'), on('p2', 'contradicts')] },
        { ...BASE, evidence: [on('p2', 'contradicts'), on('p1', 'supports')] },
        true,
      ],
      ['another case and whitespace', BASE, { ...BASE, text: `  the TOLL   is $9.75.\n` }, true],
      ['a source tier and a judgment on the evidence', BASE, { ...BASE, evidence: [judged] }, true],
      ['another form of the evidence passage', BASE, { ...BASE, evidence: [on('p9', 'supports')] }, true],
    ];
    let ledger = ledgerOf(run);
    for (const [index, item] of CASES.entries()) {
      const branch = `branch-${index}`;
      const passages = item[2].evidence.some((evidence) => evidence.passageKey === 'p9') ? [...PASSAGES, form] : PASSAGES;
      ledger = appended(ledger, batchOf(id, `${branch}-1`, branch, [ONE], PASSAGES, [item[1]]));
      ledger = appended(ledger, batchOf(id, `${branch}-2`, branch, [ONE], passages, [item[2]]));
      expect(ledger.candidates.filter((candidate) => candidate.branchId === branch), item[0]).toHaveLength(item[3] ? 1 : 2);
    }
    await save(ledger);
    expect(await rowCount('evidence_candidates', id)).toBe(ledger.candidates.length);

    /** The record of one form as the ledger stores it. Its key is the key of its content. */
    const recordOf = (spec: CandidateSpec): Omit<RecordedCandidate, 'id' | 'batchId' | 'branchId'> => ({
      text: spec.text.trim(),
      kind: spec.kind ?? 'fact',
      requiredQuestionIds: [...(spec.questions ?? ['q1'])],
      ...(spec.qualifiers === undefined ? {} : { qualifiers: [...spec.qualifiers] }),
      ...(spec.asOf === undefined ? {} : { asOf: spec.asOf }),
      evidence: spec.evidence.map((item) => ({
        passageId: passageIds[item.passageKey] as string,
        relation: item.relation,
        ...(item.sourceTier === undefined ? {} : { sourceTier: item.sourceTier }),
        ...(item.judgment === undefined ? {} : { judgment: item.judgment }),
      })),
    });
    const keyOf = (spec: CandidateSpec): string => JSON.stringify(candidateKeyOf(recordOf(spec)));
    const CANDIDATE_PROBE = `insert into evidence_candidates (run_id, owner_id, position, id, batch_id, branch_id, text, kind,
        required_question_ids, qualifiers, as_of, content_key, key_hash)
      select run_id, owner_id, 900, 'probe', batch_id, $5::varchar, text, kind, required_question_ids, qualifiers, as_of, $3::text,
        encode(sha256(convert_to($3::text, 'UTF8')), 'hex')
      from evidence_candidates where run_id = $2 and branch_id = $4 and ($1::text is null or owner_id = $1::text) limit 1`;
    // The content keys that the store wrote, by branch and in the order of the position.
    const keysOfBranch = new Map<string, string[]>();
    const stored = await pool.query<{ branch_id: string; content_key: string }>(
      'select branch_id, content_key from evidence_candidates where run_id = $1 order by position',
      [id],
    );
    for (const row of stored.rows) {
      const keys = keysOfBranch.get(row.branch_id) ?? [];
      keys.push(row.content_key);
      keysOfBranch.set(row.branch_id, keys);
    }
    for (const [index, item] of CASES.entries()) {
      const branch = `branch-${index}`;
      const first = keyOf(item[1]);
      const second = keyOf(item[2]);
      // The two forms give one stored candidate claim, or two. The key of a stored claim is the key of its content.
      expect(keysOfBranch.get(branch), item[0]).toEqual(item[3] ? [first] : [first, second]);
      // The database refuses another row with the key of a stored candidate claim of that branch.
      expect((await probe(CANDIDATE_PROBE, [id, first, branch, branch]))?.code, `${item[0]}: the first key`).toBe('conflict');
      if (item[3]) {
        expect(second, item[0]).toBe(first);
      } else {
        expect(second, item[0]).not.toBe(first);
        expect((await probe(CANDIDATE_PROBE, [id, second, branch, branch]))?.code, `${item[0]}: the second key`).toBe('conflict');
      }
    }
    // Another branch can state the same content.
    expect(await probe(CANDIDATE_PROBE, [id, keyOf(BASE), 'branch-0', 'branch-other'])).toBeNull();
    // The hash of each stored row is the hash of the key of its row.
    const broken = await pool.query<{ count: number }>(
      `select count(*)::int as count from evidence_candidates
       where run_id = $1 and key_hash <> encode(sha256(convert_to(content_key, 'UTF8')), 'hex')`,
      [id],
    );
    expect(broken.rows[0].count).toBe(0);
    expect(await rowCount('evidence_candidates', id)).toBe([...keysOfBranch.values()].reduce((sum, keys) => sum + keys.length, 0));
    expect(sameContent(await loadedLedger(id), ledger)).toBe(true);
  });
});

describe('the ownership of each record', () => {
  it('each read of another owner sees no record', async () => {
    const run = newRun();
    const { pending } = await populate(run);
    const id = run.id;
    const intruder = system.forOwner(INTRUDER);
    const reads: readonly (readonly [name: string, read: () => Promise<unknown>])[] = [
      ['runs.find', () => intruder.runs.find(id)],
      ['runs.list', async () => (await intruder.runs.list({ limit: 500 })).runs.filter((item) => item.run.id === id)],
      ['events.listAfter', () => intruder.events.listAfter(id)],
      ['evidence.listSources', () => intruder.evidence.listSources(id)],
      ['evidence.findContent', () => intruder.evidence.findContent(id, 's1')],
      ['artifacts.findLatestReport', () => intruder.artifacts.findLatestReport(id)],
      ['artifacts.findLatestDraft', () => intruder.artifacts.findLatestDraft(id)],
      ['tasks.get', () => intruder.tasks.get(id, 'task-a')],
      ['tasks.list', () => intruder.tasks.list(id)],
      ['tasks.listSucceededAfter', () => intruder.tasks.listSucceededAfter(id, 0)],
      ['providerAttempts.getAttempt', () => intruder.providerAttempts.getAttempt(pending.id)],
      ['providerAttempts.listAttempts', () => intruder.providerAttempts.listAttempts(id)],
    ];
    for (const [name, read] of reads) {
      const value = await read();
      expect(value === null || (Array.isArray(value) && value.length === 0), name).toBe(true);
    }
    expect((await refused(() => intruder.evidence.loadLedger(id))).code).toBe('not_found');
    expect(await intruder.providerAttempts.summarize(id)).toEqual(usageSummaryOf([]));
    // The store of the owner reads each record.
    expect((await system.forOwner(OWNER).runs.find(id))?.run.id).toBe(id);
    expect(await system.forOwner(OWNER).events.listAfter(id)).toHaveLength(3);
  });

  it('each write of another owner fails and changes nothing', async () => {
    const run = newRun();
    const { report, pending } = await populate(run);
    const id = run.id;
    const alice = system.forOwner(OWNER);
    const intruder = system.forOwner(INTRUDER);
    const loaded = await alice.evidence.loadLedger(id);
    if (loaded === null) throw new Error('The store has no ledger for the run.');
    const capture = sampleBatch(id).sources[0];
    if (capture === undefined) throw new Error('The batch has no source.');
    const dispatch = { queueName: 'deep', absurdTaskId: 'absurd-b' };
    const writes: readonly (readonly [name: string, write: () => Promise<unknown>])[] = [
      ['runs.update', () => intruder.runs.update(id, (current) => ({ ...current, status: 'cancelled' }))],
      ['runs.delete', () => intruder.runs.delete(id)],
      ['runs.setCoordinator', () => intruder.runs.setCoordinator(id, { cursor: 99 })],
      ['runs.lock', () => intruder.transaction((tx) => tx.runs.lock(id))],
      ['events.append', () => intruder.events.append(id, [{ type: 'run.phase', phase: 'writing' }])],
      ['evidence.saveLedger', () => intruder.evidence.saveLedger({ ...loaded, question: 'Changed' })],
      ['evidence.saveCaptures', () => intruder.evidence.saveCaptures(id, [{ snapshot: capture.snapshot, content: 'Changed' }])],
      ['artifacts.saveReport', () => intruder.artifacts.saveReport(reportOf(id, 9, 'Changed'))],
      [
        'artifacts.saveDraft',
        () => intruder.artifacts.saveDraft({ runId: id, version: 9, origin: 'writer', completion: 'complete', text: 'Changed' }),
      ],
      ['tasks.admit', () => intruder.tasks.admit({ runId: id, taskType: 'research.run', taskKey: 'task-c' })],
      ['tasks.markDispatched', () => intruder.tasks.markDispatched(id, 'task-b', dispatch)],
      ['tasks.start', () => intruder.tasks.start(id, 'task-b')],
      ['tasks.complete', () => intruder.tasks.complete(id, 'task-b', { ok: true })],
      ['tasks.fail', () => intruder.tasks.fail(id, 'task-b', { code: 'timeout' })],
      ['tasks.cancel', () => intruder.tasks.cancel(id, 'task-b')],
      ['providerAttempts.startAttempt', () => intruder.providerAttempts.startAttempt({ ...START, runId: id })],
      ['providerAttempts.finishAttempt', () => intruder.providerAttempts.finishAttempt(pending.id, DONE)],
    ];
    const before = await snapshotOf(alice, id);
    for (const [name, write] of writes) {
      expect((await refused(write)).code, name).toBe('not_found');
    }
    expect(await snapshotOf(alice, id)).toEqual(before);
    expect((await alice.artifacts.findLatestReport(id))?.id).toBe(report.id);
    // No row of the run names the other owner.
    for (const table of CHILD_TABLES) {
      const other = await pool.query<{ count: number }>(
        `select count(*)::int as count from ${table} where run_id = $1 and owner_id <> $2`,
        [id, OWNER],
      );
      expect(other.rows[0].count, table).toBe(0);
    }
    // The store of the system reads and writes each run: a worker has no owner.
    expect((await system.runs.find(id))?.run.ownerId).toBe(OWNER);
    expect((await system.runs.update(id, (current) => ({ ...current, status: 'cancelled' }))).run.status).toBe('cancelled');
  });

  it('the database refuses a child row that names another owner than its run', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const statements: readonly (readonly [name: string, sql: string, values: readonly unknown[]])[] = [
      [
        'an event',
        `insert into research_run_events (run_id, owner_id, seq, payload, created_at) values ($1, $2, 1, '{}'::jsonb, $3)`,
        [id, INTRUDER, AT],
      ],
      [
        'a record of a task',
        `insert into research_run_tasks (run_id, owner_id, task_type, task_key) values ($1, $2, 'research.run', 'task')`,
        [id, INTRUDER],
      ],
      ['an attempt', `insert into provider_attempts (id, run_id, owner_id, task_id, trace_id, reservation_id, provider, operation, status, started_at_ms, deadline_ms, timeout_ms, reservation) values ($3, $1, $2, 't', 't', 'r', 'fixture', 'search', 'pending', 1, 2, 1, '{}')`, [id, INTRUDER, `att_${nextId('probe')}`]],
    ];
    for (const [name, sql, values] of statements) {
      expect((await refused(() => system.query(sql, [...values])))?.code, name).toBe('not_found');
    }
  });
});

describe('the events of a run', () => {
  it('stores each type of event with its sequence, and gives each event its time', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const payloads = Object.values(runEventFixtures).map(payloadOf);
    const stored = await system.events.append(id, payloads, { at: AT });
    expect(stored.map((event) => event.seq)).toEqual(range(1, payloads.length));
    expect(stored.map(payloadOf)).toEqual(payloads);
    expect(await fresh.events.listAfter(id)).toEqual(stored);
    const types = await pool.query<{ event_type: string }>(
      'select event_type from research_run_events where run_id = $1 order by seq',
      [id],
    );
    expect(types.rows.map((row) => row.event_type)).toEqual(payloads.map((payload) => payload.type));
    expect((await fresh.events.listAfter(id, 7)).map((event) => event.seq)).toEqual([8, 9]);
    expect(await fresh.events.listAfter(id, 9)).toEqual([]);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(9);
  });

  it('an append of more than 500 events keeps the order of the sequence', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const stored = await system.events.append(id, deltas(1_201, 'chunk'));
    expect(stored.map((event) => event.seq)).toEqual(range(1, 1_201));
    expect(stored.map(textOf)).toEqual(deltas(1_201, 'chunk').map(textOf));
    expect((await fresh.events.listAfter(id)).map((event) => event.seq)).toEqual(range(1, 1_000));
    expect((await fresh.events.listAfter(id, 1_000)).map((event) => event.seq)).toEqual(range(1_001, 1_201));
    expect((await fresh.events.listAfter(id, 1_200)).map((event) => event.seq)).toEqual([1_201]);
  });

  it('refuses an event that the public schema does not accept, and writes nothing', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const error = await failureOf(() =>
      system.events.append(id, [
        { type: 'report.delta', version: 1, offset: 0, text: 'Good' },
        { type: 'run.phase', phase: 'sleeping' } as unknown as RunEventPayload,
      ]),
    );
    expect(error).toBeInstanceOf(ContractValidationError);
    expect(await fresh.events.listAfter(id)).toEqual([]);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(0);
  });

  it('appends that start at the same time receive sequences without overlap, and a reader misses no event', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const writers = 8;
    const perWriter = 10;
    const seen: number[] = [];
    let cursor = 0;
    let polling = true;
    let problem = '';
    const polls = (async () => {
      while (polling) {
        const events = await fresh.events.listAfter(id, cursor);
        for (const event of events) seen.push(event.seq);
        if (events.length > 0) cursor = events[events.length - 1].seq;
        // No writer rolls back here, so the events up to the cursor are the sequence from 1.
        if (seen.length !== cursor) problem = `The reader saw ${seen.length} events, and the cursor is ${cursor}.`;
        await sleep(1);
      }
    })();
    const written = await Promise.all(
      Array.from({ length: writers }, (_, writer) => system.events.append(id, deltas(perWriter, `writer ${writer}`))),
    );
    polling = false;
    await polls;
    expect(problem).toBe('');
    expect(cursor).toBeGreaterThan(0);
    expect(seen).toEqual(range(1, cursor));
    // Each append received one range of sequences.
    for (const events of written) {
      expect(events.map((event) => event.seq)).toEqual(range(events[0].seq, events[events.length - 1].seq));
    }
    expect(written.flat().map((event) => event.seq).sort((left, right) => left - right)).toEqual(range(1, writers * perWriter));
    const rest = await fresh.events.listAfter(id, cursor);
    expect([...seen, ...rest.map((event) => event.seq)]).toEqual(range(1, writers * perWriter));
    for (let index = 1; index < rest.length; index += 1) {
      expect(Date.parse(rest[index].createdAt)).toBeGreaterThanOrEqual(Date.parse(rest[index - 1].createdAt));
    }
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(writers * perWriter);
  });

  it('an append waits for the open transaction of an earlier append, so it gets the later sequences', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const first = system.transaction(async (tx) => {
      const events = await tx.events.append(id, deltas(2, 'first'));
      await gate;
      return events;
    });
    await sleep(250);
    let secondDone = false;
    const second = system.events.append(id, deltas(2, 'second')).then((events) => {
      secondDone = true;
      return events;
    });
    const both = Promise.all([first, second]);
    try {
      await sleep(250);
      // The first transaction has the run row. The second append waits, and a reader sees no event.
      expect(secondDone).toBe(false);
      expect(await fresh.events.listAfter(id)).toEqual([]);
    } catch (error) {
      // A failed check must not leave the transaction open: a connection in use stops the pool from ending.
      release();
      await both.catch(() => undefined);
      throw error;
    }
    release();
    const [firstEvents, secondEvents] = await both;
    expect(firstEvents.map((event) => event.seq)).toEqual([1, 2]);
    expect(secondEvents.map((event) => event.seq)).toEqual([3, 4]);
    expect((await fresh.events.listAfter(id)).map((event) => [event.seq, textOf(event)])).toEqual([
      [1, 'first 0'],
      [2, 'first 1'],
      [3, 'second 0'],
      [4, 'second 1'],
    ]);
  });

  it('an append that rolls back leaves no event and no gap in the sequence', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    await expect(
      system.transaction(async (tx) => {
        await tx.events.append(id, deltas(2, 'rolled back'));
        throw new Error('The coordinator stopped.');
      }),
    ).rejects.toThrow('The coordinator stopped.');
    expect(await fresh.events.listAfter(id)).toEqual([]);
    const stored = await system.events.append(id, deltas(1, 'after'));
    expect(stored.map((event) => event.seq)).toEqual([1]);
    expect((await fresh.events.listAfter(id)).map((event) => [event.seq, textOf(event)])).toEqual([[1, 'after 0']]);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(1);
  });
});

describe('the evidence of a run and its public events', () => {
  it('a failure after the writes of a consolidation leaves the ledger and the events as they were', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    await save(appended(ledgerOf(run), sampleBatch(id)));
    const before = await countsOf(id);
    const error = await failureOf(() =>
      system.transaction(async (tx) => {
        const ledger = await tx.evidence.loadLedger(id);
        if (ledger === null) throw new Error('The store has no ledger for the run.');
        const result = consolidate(ledger);
        await tx.evidence.saveLedger(result.ledger);
        await tx.events.append(id, result.events);
        throw new Error('The coordinator stopped.');
      }),
    );
    expect(error.message).toBe('The coordinator stopped.');
    expect(await countsOf(id)).toEqual(before);
    expect(await fresh.events.listAfter(id)).toEqual([]);
    const after = await loadedLedger(id);
    expect(after.pending).toBe(true);
    expect(after.claims).toEqual([]);
    expect(after.cards).toEqual([]);
  });

  it('one transaction commits the claims, the links, the cards, the coverage and the card events together', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const planned = setPlan(appended(ledgerOf(run), sampleBatch(id)), planOf(run.request.topic));
    if (!planned.success) throw new Error(planned.error.message);
    await save(planned.ledger);
    const before = await loadedLedger(id);
    expect(before.pending).toBe(true);
    expect(before.coverage).toEqual([]);

    const committed = await system.transaction(async (tx) => {
      const ledger = await tx.evidence.loadLedger(id);
      if (ledger === null) throw new Error('The store has no ledger for the run.');
      const result = consolidate(ledger);
      await tx.evidence.saveLedger(result.ledger);
      const events = await tx.events.append(id, result.events);
      return { ledger: result.ledger, events };
    });
    expect(committed.events.map((event) => [event.type, event.type === 'finding.upserted' ? event.finding.id : null])).toEqual([
      ['finding.upserted', 'finding-1'],
      ['finding.upserted', 'finding-2'],
    ]);
    expect(committed.ledger.pending).toBe(false);
    expect(committed.ledger.coverage).toHaveLength(1);
    expect(committed.ledger.coverage[0]).toMatchObject({ requiredQuestionId: 'q1', state: 'covered' });
    // A reader on other connections sees each part of the consolidation, or none of it.
    expect(await countsOf(id)).toEqual([1, 1, 2, 2, 2, 2, 2, 2]);
    const state = await pool.query<{ pending: boolean; coverage: unknown }>(
      'select pending, coverage from evidence_ledgers where run_id = $1',
      [id],
    );
    expect(state.rows[0].pending).toBe(false);
    expect(state.rows[0].coverage).toEqual(committed.ledger.coverage);
    expect(await fresh.events.listAfter(id)).toEqual([...committed.events]);
    expect(sameContent(await loadedLedger(id), committed.ledger)).toBe(true);
  });

  it('two writers that read the same ledger: the store accepts one and refuses the other', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    await save(appended(ledgerOf(run), sampleBatch(id)));
    const copy = await loadedLedger(id);
    const left = appended(copy, anotherBatch(id, 'batch-left'));
    const right = appended(copy, anotherBatch(id, 'batch-right'));
    const results = await Promise.allSettled([save(left), save(right)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refusedWrite = results.find((result) => result.status === 'rejected');
    expect((refusedWrite as PromiseRejectedResult).reason.code).toBe('conflict');
    const stored = await loadedLedger(id);
    expect([left, right].filter((ledger) => sameContent(stored, ledger))).toHaveLength(1);
    expect(await rowCount('evidence_batches', id)).toBe(2);
    // The writer that failed reads the ledger again and writes after that.
    const retry = appended(stored, anotherBatch(id, 'batch-retry'));
    await save(retry);
    expect(sameContent(await loadedLedger(id), retry)).toBe(true);
  });

  it('a transaction in a transaction joins the outer transaction', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const inside = await system.transaction(async (tx) => {
      await tx.events.append(id, deltas(1, 'outer'));
      return tx.transaction(async (nested) => {
        await nested.events.append(id, deltas(1, 'inner'));
        return (await nested.runs.find(id))?.eventWatermark;
      });
    });
    expect(inside).toBe(2);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(2);
    await expect(
      system.transaction(async (tx) => {
        await tx.events.append(id, deltas(1, 'lost'));
        await tx.transaction((nested) => nested.events.append(id, deltas(1, 'lost too')));
        throw new Error('The coordinator stopped.');
      }),
    ).rejects.toThrow('The coordinator stopped.');
    expect((await fresh.events.listAfter(id)).map(textOf)).toEqual(['outer 0', 'inner 0']);
  });
});

describe('the size of the stored content and the secrets', () => {
  it('the captured content of a source has a limit in bytes, and a source keeps its first capture', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const source = (name: string, content: string): SourceSpec => ({ id: name, url: `https://bounds.example.org/${name}`, content });
    const exact = source('s-exact', 'x'.repeat(SOURCE_CONTENT_MAX_BYTES));
    // Three bytes for each character: 1,048,575 bytes, one byte below the limit.
    const euros = '€'.repeat(349_525);
    expect(Buffer.byteLength(euros, 'utf8')).toBe(SOURCE_CONTENT_MAX_BYTES - 1);
    const almost = source('s-euro', euros);
    const over = source('s-over', `${euros}€`);
    const first = batchOf(id, 'batch-1', 'b1', [exact, almost, over], [], []);
    await system.evidence.saveLedger(appended(ledgerOf(run), first));
    const captureOf = (index: number): SourceCapture => {
      const capture = first.sources[index];
      if (capture === undefined) throw new Error('The batch has no capture at this position.');
      return capture;
    };

    // The store refuses the group before it writes: the source that has a valid capture gets no content.
    const error = await refused(() =>
      system.evidence.saveCaptures(id, [
        { snapshot: captureOf(1).snapshot, content: euros },
        { snapshot: captureOf(2).snapshot, content: over.content },
      ]),
    );
    expect(error.code).toBe('too_large');
    expect(await system.evidence.findContent(id, 's-euro')).toBeNull();

    expect(await system.evidence.saveCaptures(id, [captureOf(0), captureOf(1)])).toBe(2);
    expect((await system.evidence.findContent(id, 's-exact'))?.length).toBe(SOURCE_CONTENT_MAX_BYTES);
    expect(await system.evidence.findContent(id, 's-euro')).toBe(euros);
    const sizes = await pool.query<{ source_id: string; bytes: number }>(
      'select source_id, octet_length(content)::int as bytes from source_contents where run_id = $1 order by source_id',
      [id],
    );
    expect(sizes.rows).toEqual([
      { source_id: 's-euro', bytes: SOURCE_CONTENT_MAX_BYTES - 1 },
      { source_id: 's-exact', bytes: SOURCE_CONTENT_MAX_BYTES },
    ]);
    // A second capture adds nothing, and the first content stays.
    expect(await system.evidence.saveCaptures(id, [{ snapshot: captureOf(0).snapshot, content: 'Changed' }])).toBe(0);
    expect((await system.evidence.findContent(id, 's-exact'))?.length).toBe(SOURCE_CONTENT_MAX_BYTES);
    // A capture for a source that the ledger does not have adds nothing.
    expect(await system.evidence.saveCaptures(id, [{ snapshot: { ...captureOf(0).snapshot, id: 's-missing' }, content: 'x' }])).toBe(0);
    expect(await system.evidence.findContent(id, 's-missing')).toBeNull();
    // A capture of another run is a refusal.
    const foreign = anotherBatch(nextId('run_other_'), 'batch-x').sources[0];
    expect((await refused(() => system.evidence.saveCaptures(id, [foreign as SourceCapture]))).code).toBe('invalid');

    // The database refuses a content above the limit also in a statement of its own.
    const INSERT = `insert into source_contents (run_id, owner_id, source_id, content)
      select run_id, owner_id, 's-over', $3::text from source_snapshots
      where run_id = $2 and ($1::text is null or owner_id = $1::text) limit 1`;
    expect(await probe(INSERT, [id, 'x'.repeat(SOURCE_CONTENT_MAX_BYTES)])).toBeNull();
    expect((await probe(INSERT, [id, 'x'.repeat(SOURCE_CONTENT_MAX_BYTES + 1)]))?.code).toBe('too_large');
    expect(await rowCount('source_contents', id)).toBe(2);
  });

  it('a secret, a prompt and the full text of a source stay out of the run rows and the events', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const body = `A fixture of a source page. ${SENTINEL_SOURCE} ${TOLL} ${REVENUE} ${TRAFFIC}`;
    const page: SourceSpec = { id: 's1', url: 'https://one.example.org/post', content: body };
    const batch = batchOf(
      id,
      'batch-1',
      'b1',
      [page],
      [{ key: 'p1', source: 's1', text: TOLL }],
      [{ text: TOLL, evidence: [on('p1', 'supports')] }],
    );
    const result = consolidate(appended(ledgerOf(run), batch));
    await system.transaction(async (tx) => {
      await tx.evidence.saveLedger(result.ledger);
      await tx.evidence.saveCaptures(id, batch.sources);
      await tx.events.append(id, [{ type: 'run.started', startedAt: AT }, ...result.events]);
    });
    await system.artifacts.saveReport(reportOf(id, 1, `# Report\n\n${TOLL}`));
    // The full text of the source is in the table of the captured content, and in no other table.
    expect(await tablesWith(id, SENTINEL_SOURCE)).toEqual(['source_contents']);
    const snapshotColumns = (
      await pool.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'source_snapshots'`,
      )
    ).rows.map((row) => row.column_name);
    expect(snapshotColumns).not.toContain('content');

    // The store refuses a secret or a prompt in the limits and the configuration of a run.
    const bad: readonly (readonly [name: string, change: Record<string, unknown>])[] = [
      ['a key of a provider', { configuration: { ...run.configuration, apiKey: SENTINEL_SECRET } }],
      ['a prompt', { configuration: { ...run.configuration, systemPrompt: SENTINEL_PROMPT } }],
      ['a credential with a neutral name', { configuration: { ...run.configuration, note: SENTINEL_SECRET } }],
      ['messages', { configuration: { ...run.configuration, messages: [SENTINEL_PROMPT] } }],
      [
        'a secret in a member below the top',
        { configuration: { ...run.configuration, harness: { authorization: `Bearer ${SENTINEL_SECRET}` } } },
      ],
      ['a limit that names a token', { request: { ...run.request, limits: { ...run.request.limits, token: 5 } } }],
      ['a token of access', { configuration: { ...run.configuration, access_tokens: SENTINEL_SECRET } }],
      ['tokens below another name', { configuration: { ...run.configuration, user_tokens: SENTINEL_SECRET } }],
    ];
    for (const [name, change] of bad) {
      const candidate = { ...run, ...change, id: nextId('run_') } as unknown as ResearchRun;
      const error = await refused(() => storeRun(system, candidate));
      expect([error.code, name]).toEqual(['invalid', name]);
      expect(await fresh.runs.find(candidate.id), name).toBeNull();
    }
    expect((await fresh.runs.find(id))?.run.id).toBe(id);

    // The counts of tokens that a model reports are no credential. The case and the separators of the name do not matter.
    const countedRun = {
      ...run,
      id: nextId('run_'),
      configuration: { ...run.configuration, maxTokens: 4_096, promptTokens: 512, cacheReadTokens: 3, max_tokens: 512 },
    } as unknown as ResearchRun;
    await storeRun(system, countedRun);
    expect((await fresh.runs.find(countedRun.id))?.run.configuration).toEqual(countedRun.configuration);

    // A change of the run writes no configuration.
    const poisoned = await system.runs.update(id, (current) => ({
      ...current,
      configuration: { ...current.configuration, apiKey: SENTINEL_SECRET },
    }));
    expect(poisoned.run.configuration).toEqual(run.configuration);
    expect((await fresh.runs.find(id))?.run.configuration).toEqual(run.configuration);

    // The store refuses a secret or a prompt in the input of a task.
    const inputs: readonly (readonly [name: string, input: Record<string, unknown>])[] = [
      ['a prompt', { prompt: SENTINEL_PROMPT }],
      ['a key of a provider', { apiKey: SENTINEL_SECRET }],
      ['a member below the top', { step: { password: 'hunter2' } }],
      ['a credential with a neutral name', { note: SENTINEL_SECRET }],
    ];
    for (const [name, input] of inputs) {
      const error = await refused(() => system.tasks.admit({ runId: id, taskType: 'research.branch', taskKey: 'bad', input }));
      expect([error.code, name]).toEqual(['invalid', name]);
    }
    expect(await system.tasks.list(id)).toEqual([]);
    await system.tasks.admit({ runId: id, taskType: 'research.branch', taskKey: 'task-clean', input: { query: TOLL, depth: 2 } });

    // The public schema of the events refuses an unknown member.
    const badEvents: readonly (readonly [name: string, event: unknown])[] = [
      ['a prompt in an event', { type: 'run.phase', phase: 'writing', prompt: SENTINEL_PROMPT }],
      ['a key of a provider in an event', { type: 'run.stats', activeBranches: 1, sourcesExamined: 1, findings: 1, apiKey: SENTINEL_SECRET }],
      [
        'the text of a source in an event',
        { type: 'report.delta', version: 1, offset: 0, text: TOLL, sourceText: SENTINEL_SOURCE },
      ],
    ];
    for (const [name, event] of badEvents) {
      const error = await failureOf(() => system.events.append(id, [event as RunEventPayload]));
      expect([error instanceof ContractValidationError, name]).toEqual([true, name]);
    }

    expect(await tablesWith(id, SENTINEL_SECRET)).toEqual([]);
    expect(await tablesWith(id, SENTINEL_PROMPT)).toEqual([]);
    expect(await tablesWith(id, 'hunter2')).toEqual([]);
    expect(await tablesWith(id, SENTINEL_SOURCE)).toEqual(['source_contents']);
    expect(await tablesWith(countedRun.id, SENTINEL_SECRET)).toEqual([]);
  });
});

describe('the limits of the columns', () => {
  it('each text column accepts a public value at the limit of the contract', async () => {
    const columns = (
      await pool.query<{ table_name: string; column_name: string; data_type: string; maximum: number | null }>(
        `select table_name, column_name, data_type, character_maximum_length as maximum
         from information_schema.columns where table_schema = 'public'`,
      )
    ).rows;
    const columnOf = (table: string, column: string): { data_type: string; maximum: number | null } => {
      const row = columns.find((item) => item.table_name === table && item.column_name === column);
      if (row === undefined) throw new Error(`The schema has no column ${table}.${column}.`);
      return { data_type: row.data_type, maximum: row.maximum };
    };
    for (const [table, column, limit] of PUBLIC_COLUMNS) {
      expect(columnOf(table, column).maximum, `${table}.${column}`).toBeGreaterThanOrEqual(limit);
    }
    // A column that stores JSON has no limit in characters.
    for (const name of JSON_COLUMNS) {
      const [table, column] = name.split('.') as [string, string];
      expect(columnOf(table, column), name).toEqual({ data_type: 'jsonb', maximum: null });
    }

    // A value at the limit of each column. The last character of each long text has four bytes in UTF-8.
    const TOPIC = `${'题'.repeat(CONTRACT_LIMITS.topicChars - 1)}𝕏`;
    const TEXT = `${'字'.repeat(PASSAGE_TEXT_CHARS - 1)}𝕏`;
    const previousId = 'p'.repeat(CONTRACT_LIMITS.idChars);
    const ownerId = 'o'.repeat(CONTRACT_LIMITS.idChars);
    await storeRun(system, newRun(ownerId, previousId, { topic: 'The previous run' }));
    const base = newRun(ownerId, 'r'.repeat(CONTRACT_LIMITS.idChars), { topic: TOPIC });
    const run: ResearchRun = { ...base, retryOfRunId: previousId };
    const stored = await storeRun(system, run, {
      key: 'k'.repeat(CONTRACT_LIMITS.idempotencyKeyMaxChars),
      requestHash: 'h'.repeat(CONTRACT_LIMITS.contentHashChars),
    });
    expect(stored.run).toEqual(run);
    expect(stored.idempotencyKey).toHaveLength(CONTRACT_LIMITS.idempotencyKeyMaxChars);
    expect(stored.requestHash).toHaveLength(128);

    const canonical = longUrl('canonical');
    const page: SourceSpec = {
      id: 's'.repeat(CONTRACT_LIMITS.idChars),
      url: longUrl('url'),
      canonicalUrl: canonical,
      content: TEXT,
      hash: 'h'.repeat(CONTRACT_LIMITS.contentHashChars),
      title: `${'题'.repeat(CONTRACT_LIMITS.sourceTitleChars - 1)}𝕏`,
      group: `${'g'.repeat(CONTRACT_LIMITS.independenceGroupChars - 1)}𝕏`,
      contentRef: `c${'c'.repeat(CONTRACT_LIMITS.contentRefChars - 1)}`,
    };
    const AS_OF = 'a'.repeat(CONTRACT_LIMITS.asOfChars);
    const batch = batchOf(
      run.id,
      'batch-1',
      'b1',
      [page],
      [{ key: 'p1', source: page.id, text: TEXT }],
      [{ text: TEXT, asOf: AS_OF, evidence: [on('p1', 'supports', { sourceTier: 'primary' })] }],
    );
    const result = consolidate(appended(ledgerOf(run), batch));
    await system.transaction(async (tx) => {
      await tx.evidence.saveLedger(result.ledger);
      await tx.events.append(run.id, result.events);
    });
    const loaded = await loadedLedger(run.id);
    expect(sameContent(loaded, result.ledger)).toBe(true);
    expect(loaded.question).toBe(TOPIC);
    expect(loaded.sources[0]).toMatchObject({
      id: page.id,
      url: page.url,
      canonicalUrl: page.canonicalUrl,
      title: page.title,
      contentHash: page.hash,
      contentRef: page.contentRef,
      independenceGroup: page.group,
    });
    expect(loaded.passages.map((item) => item.text)).toEqual([TEXT]);
    expect(loaded.candidates.map((item) => [item.text, item.asOf])).toEqual([[TEXT, AS_OF]]);
    expect(loaded.claims.map((item) => [item.text, item.asOf])).toEqual([[TEXT, AS_OF]]);

    // The database counts code points, not bytes.
    const lengths = await pool.query<{ column: string; chars: number; bytes: number }>(
      `select 'research_runs.topic' as column, char_length(r.topic)::int as chars, octet_length(r.topic)::int as bytes
         from research_runs r where r.id = $1
       union all
       select 'evidence_passages.text', char_length(p.text)::int, octet_length(p.text)::int
         from evidence_passages p where p.run_id = $1
       union all
       select 'source_snapshots.canonical_url', char_length(s.canonical_url)::int, octet_length(s.canonical_url)::int
         from source_snapshots s where s.run_id = $1`,
      [run.id],
    );
    expect(lengths.rows).toEqual([
      { column: 'research_runs.topic', chars: 4_000, bytes: 12_001 },
      { column: 'evidence_passages.text', chars: 1_000, bytes: 3_001 },
      { column: 'source_snapshots.canonical_url', chars: 2_048, bytes: Buffer.byteLength(canonical, 'utf8') },
    ]);
    expect(Buffer.byteLength(canonical, 'utf8')).toBeGreaterThan(2_048);

    // One code point more does not pass.
    const longer: readonly (readonly [name: string, sql: string])[] = [
      ['research_runs.topic', `update research_runs set topic = topic || 'x' where id = $2`],
      ['research_runs.idempotency_key', `update research_runs set idempotency_key = idempotency_key || 'x' where id = $2`],
      ['evidence_ledgers.question', `update evidence_ledgers set question = question || 'x' where run_id = $2`],
      ['source_snapshots.url', `update source_snapshots set url = url || 'x' where run_id = $2`],
      ['source_snapshots.canonical_url', `update source_snapshots set canonical_url = canonical_url || 'x' where run_id = $2`],
      ['source_snapshots.title', `update source_snapshots set title = title || 'x' where run_id = $2`],
      ['evidence_passages.text', `update evidence_passages set text = text || 'x' where run_id = $2`],
      ['evidence_candidates.text', `update evidence_candidates set text = text || 'x' where run_id = $2`],
      ['research_claims.text', `update research_claims set text = text || 'x' where run_id = $2`],
      ['research_claims.as_of', `update research_claims set as_of = as_of || 'x' where run_id = $2`],
    ];
    for (const [name, sql] of longer) {
      expect((await probe(`${sql} and ($1::text is null)`, [run.id]))?.code, name).toBe('too_large');
    }

    // The report and a draft have the limit of a report in code points.
    const markdown = '文'.repeat(CONTRACT_LIMITS.reportChars);
    expect(points(markdown)).toBe(CONTRACT_LIMITS.reportChars);
    const report = await system.artifacts.saveReport(reportOf(run.id, 1, markdown));
    expect(report.markdown).toBe(markdown);
    const draft = await system.artifacts.saveDraft({ runId: run.id, version: 1, origin: 'writer', completion: 'complete', text: markdown });
    expect(draft.text).toBe(markdown);
    expect((await refused(() => system.artifacts.saveReport(reportOf(run.id, 2, `${markdown}x`)))).code).toBe('too_large');
    expect((await fresh.artifacts.findLatestReport(run.id))?.version).toBe(1);
    expect(
      (await refused(() => system.artifacts.saveDraft({ runId: run.id, version: 2, origin: 'writer', completion: 'complete', text: `${markdown}x` }))).code,
    ).toBe('too_large');
    expect((await fresh.artifacts.findLatestDraft(run.id))?.version).toBe(1);

    // A card and an event in which each value has the limit of the contract.
    const card = maximalCard();
    parseContract(FindingCardSchema, card);
    await system.evidence.saveLedger({ ...result.ledger, pending: false, cards: [card] });
    const raw = await pool.query<{ card: string }>('select card::text as card from finding_cards where run_id = $1', [run.id]);
    expect(JSON.parse(raw.rows[0]?.card ?? 'null')).toEqual(card);
    expect((await loadedLedger(run.id)).cards).toEqual([card]);
    const events = maximalEvents(card);
    for (const event of events) parseContract(RunEventPayloadSchema, event);
    const appendedEvents = await system.events.append(run.id, events, { at: AT });
    expect(appendedEvents.map(payloadOf)).toEqual(events);
    expect(await fresh.events.listAfter(run.id, 1)).toEqual(appendedEvents);

    // The identifiers of a task and of an attempt.
    const TASK_KEY = 'k'.repeat(2_000);
    await system.tasks.admit({ runId: run.id, taskType: 't'.repeat(64), taskKey: TASK_KEY });
    const QUEUE = 'q'.repeat(57);
    const dispatched = await system.tasks.markDispatched(run.id, TASK_KEY, { queueName: QUEUE, absurdTaskId: 'a'.repeat(128) });
    expect([dispatched.taskType.length, dispatched.taskKey.length, dispatched.queueName]).toEqual([64, 2_000, QUEUE]);
    const IDS = 'i'.repeat(128);
    const attempt = await system.providerAttempts.startAttempt({ ...START, runId: run.id, taskId: IDS, traceId: IDS, reservationId: IDS });
    expect(await fresh.providerAttempts.getAttempt(attempt.id)).toEqual(attempt);
  });
});

describe('the ledger of the provider attempts', () => {
  const RESERVATION = { costMicroUsd: 250, requests: 1, inputTokens: 10, outputTokens: 20 };

  it('gives the same records and the same summary as the ledger of one process', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const memory = new InMemoryProviderAttemptLedger();
    const script = async (ledger: ProviderAttemptLedger): Promise<string[]> => {
      const first = await ledger.startAttempt({ ...START, runId: id, reservationId: 'reservation_1', reservation: RESERVATION });
      await ledger.finishAttempt(first.id, DONE);
      const second = await ledger.startAttempt({
        ...START,
        runId: id,
        provider: 'local_corpus',
        operation: 'extract',
        reservationId: 'reservation_2',
        reservation: { costMicroUsd: 300, requests: 2, inputTokens: 0, outputTokens: 0 },
      });
      await ledger.finishAttempt(second.id, LOST);
      const third = await ledger.startAttempt({ ...START, runId: id, operation: 'plan', reservationId: 'reservation_3' });
      await ledger.finishAttempt(third.id, {
        status: 'succeeded',
        endedAtMs: 1_100,
        usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 2 },
        charge: { kind: 'estimated', costMicroUsd: 400 },
      });
      const pending = await ledger.startAttempt({ ...START, runId: id, operation: 'judge', reservationId: 'reservation_4' });
      return [first.id, second.id, third.id, pending.id];
    };
    await script(memory);
    const ids = await script(system.providerAttempts);
    const withoutId = (attempts: readonly ProviderAttempt[]): unknown[] => attempts.map(({ id: _id, ...attempt }) => attempt);
    const expected = await memory.listAttempts(id);
    const stored = await system.providerAttempts.listAttempts(id);
    expect(stored.map((attempt) => attempt.id)).toEqual(ids);
    expect(withoutId(stored)).toEqual(withoutId(expected));
    for (const [index, attemptId] of ids.entries()) {
      expect(await system.providerAttempts.getAttempt(attemptId)).toEqual(stored[index]);
    }
    expect(await system.providerAttempts.getAttempt('att_0')).toBeNull();
    const summary = await system.providerAttempts.summarize(id);
    expect(summary).toEqual(await memory.summarize(id));
    expect(summary).toMatchObject({
      attempts: 4,
      pending: 1,
      succeeded: 2,
      failed: 1,
      inputTokens: 17,
      cacheReadTokens: 3,
      reservedMicroUsd: 1_050,
      pendingReservationMicroUsd: 250,
      reportedCostMicroUsd: 180,
      estimatedCostMicroUsd: 400,
      uncertainCostMicroUsd: 250,
      excessMicroUsd: 150,
    });
    expect(summary.byProvider.map((item) => [item.provider, item.model, item.attempts, item.pending])).toEqual([
      ['fixture', 'model-1', 3, 1],
      ['local_corpus', 'model-1', 1, 0],
    ]);
  });

  it('refuses the same calls as the ledger of one process, and changes nothing', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const memory = new InMemoryProviderAttemptLedger();
    const memorySettled = await memory.startAttempt({ ...START, runId: id, reservation: RESERVATION });
    await memory.finishAttempt(memorySettled.id, DONE);
    const memoryPending = await memory.startAttempt({ ...START, runId: id, reservation: RESERVATION });
    const started = await system.providerAttempts.startAttempt({ ...START, runId: id, reservation: RESERVATION });
    const settled = await system.providerAttempts.finishAttempt(started.id, DONE);
    const pending = await system.providerAttempts.startAttempt({ ...START, runId: id, reservation: RESERVATION });

    type Refusal = (ledger: ProviderAttemptLedger, settledId: string, pendingId: string) => Promise<unknown>;
    const cases: readonly (readonly [name: string, refuse: Refusal, typeError: boolean])[] = [
      ['an outcome for an attempt that does not exist', (ledger, _settled, _pending) => ledger.finishAttempt('att_0', DONE), false],
      ['a second outcome', (ledger, settledId, _pending) => ledger.finishAttempt(settledId, DONE), false],
      ['a negative reservation', (ledger, _settled, _pending) =>
        ledger.startAttempt({ ...START, runId: id, reservation: { ...RESERVATION, costMicroUsd: -1 } }), true],
      ['a reservation that is not a whole number', (ledger, _settled, _pending) =>
        ledger.startAttempt({ ...START, runId: id, reservation: { ...RESERVATION, requests: 1.5 } }), true],
      ['a reservation that has no object', (ledger, _settled, _pending) =>
        ledger.startAttempt({ ...START, runId: id, reservation: [] as unknown as AttemptStart['reservation'] }), true],
      ['a token count that is not a whole number', (ledger, _settled, pendingId) =>
        ledger.finishAttempt(pendingId, { status: 'succeeded', endedAtMs: 2_000, usage: { inputTokens: 1.5 }, charge: { kind: 'reported', costMicroUsd: 1 } }), true],
      ['a charge that is not a count', (ledger, _settled, pendingId) =>
        ledger.finishAttempt(pendingId, { status: 'succeeded', endedAtMs: 2_000, charge: { kind: 'reported', costMicroUsd: -5 } }), true],
    ];
    const normalized = (error: Error): string => error.message.replace(/att_\d+/g, 'att_N');
    for (const [name, refuse, typeError] of cases) {
      const expected = await failureOf(() => refuse(memory, memorySettled.id, memoryPending.id));
      const error = await failureOf(() => refuse(system.providerAttempts, settled.id, pending.id));
      expect([normalized(error), name]).toEqual([normalized(expected), name]);
      expect([error instanceof TypeError, name]).toEqual([typeError, name]);
    }
    // The durable ledger also gives a stable code for each refusal that comes from its records.
    expect((await refused(() => system.providerAttempts.finishAttempt('att_0', DONE))).code).toBe('not_found');
    expect((await refused(() => system.providerAttempts.finishAttempt(settled.id, DONE))).code).toBe('conflict');
    expect(await system.providerAttempts.listAttempts(id)).toEqual([settled, pending]);
    expect(await rowCount('provider_attempts', id)).toBe(2);
  });

  it('the attempt and its reservation are durable before the adapter sends, and the outcome comes after the call', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const caller = createProviderCaller({ ledger: system.providerAttempts, now: () => 1_000_000 });
    let sends = 0;
    const seen: ProviderAttempt[] = [];
    const value = await caller(
      context(id),
      { provider: 'fixture', model: 'research-1', operation: 'search', reservation: RESERVATION },
      async () => {
        sends += 1;
        seen.push(...(await fresh.providerAttempts.listAttempts(id)));
        return { value: 'found', usage: { inputTokens: 12, outputTokens: 6 }, reportedCostMicroUsd: 180 };
      },
    );
    expect([value, sends]).toEqual(['found', 1]);
    // Another connection reads the attempt and its reservation during the call. It has no outcome and no charge.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ status: 'pending', reservation: RESERVATION, startedAtMs: 1_000_000, timeoutMs: 60_000 });
    expect(seen[0]?.charge).toBeUndefined();
    expect(seen[0]?.endedAtMs).toBeUndefined();
    const [settled, extra] = await system.providerAttempts.listAttempts(id);
    expect(extra).toBeUndefined();
    expect(settled).toMatchObject({
      runId: id,
      taskId: 'task_1',
      traceId: 'trace_1',
      reservationId: 'reservation_1',
      provider: 'fixture',
      model: 'research-1',
      operation: 'search',
      status: 'succeeded',
      reservation: RESERVATION,
      usage: { inputTokens: 12, outputTokens: 6 },
      charge: { kind: 'reported', costMicroUsd: 180 },
      startedAtMs: 1_000_000,
      endedAtMs: 1_000_000,
      durationMs: 0,
    });
    // An attempt settles once. The second outcome changes nothing.
    expect((await refused(() => system.providerAttempts.finishAttempt(settled?.id ?? '', LOST))).code).toBe('conflict');
    expect(await system.providerAttempts.listAttempts(id)).toEqual([settled]);
    expect(await system.providerAttempts.summarize(id)).toMatchObject({
      attempts: 1,
      pending: 0,
      pendingReservationMicroUsd: 0,
      reportedCostMicroUsd: 180,
      reservedMicroUsd: 250,
    });
  });

  it('a call whose attempt the store does not record sends nothing', async () => {
    const missing = nextId('run_missing_');
    const caller = createProviderCaller({ ledger: system.providerAttempts, now: () => 1_000_000 });
    let sends = 0;
    const error = await rejected(() =>
      caller(
        context(missing),
        { provider: 'fixture', operation: 'search', reservation: RESERVATION },
        async () => {
          sends += 1;
          return { value: 'sent' };
        },
      ),
    );
    expect([error.code, error.sent, sends]).toEqual(['ledger_unavailable', false, 0]);
    expect(error.message).toContain('The attempt ledger did not record the call, so the adapter did not call the provider');
    expect(await fresh.providerAttempts.listAttempts(missing)).toEqual([]);
    // A store of one owner does not record a call of the run of another owner.
    let ownerSends = 0;
    const owned = createProviderCaller({ ledger: system.forOwner(INTRUDER).providerAttempts, now: () => 1_000_000 });
    const other = await rejected(() =>
      owned(
        context(missing),
        { provider: 'fixture', operation: 'search', reservation: RESERVATION },
        async () => {
          ownerSends += 1;
          return { value: 'sent' };
        },
      ),
    );
    expect([other.code, other.sent, ownerSends]).toEqual(['ledger_unavailable', false, 0]);
  });

  it('a pending attempt keeps its reservation in the budget after a restart of the process', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const before = new pg.Pool({ connectionString: database.url, max: 2 });
    const after = new pg.Pool({ connectionString: database.url, max: 2 });
    try {
      const old = PostgresStore.open(before).providerAttempts;
      const started = await old.startAttempt({ ...START, runId: id, reservationId: 'reservation_settled', reservation: RESERVATION });
      const settled = await old.finishAttempt(started.id, DONE);
      const pending = await old.startAttempt({
        ...START,
        runId: id,
        reservationId: 'reservation_pending',
        reservation: { costMicroUsd: 300, requests: 1, inputTokens: 0, outputTokens: 0 },
      });
      expect(await old.summarize(id)).toMatchObject({ attempts: 2, pending: 1, pendingReservationMicroUsd: 300 });

      // The process ends with the attempt pending: its connections end.
      await before.end();

      const restarted = PostgresStore.open(after).providerAttempts;
      expect(await restarted.getAttempt(pending.id)).toEqual(pending);
      expect(await restarted.listAttempts(id)).toEqual([settled, pending]);
      // The budget stays conservative: the reservation of the pending attempt is still in the budget, and it is no charge.
      expect(await restarted.summarize(id)).toEqual(usageSummaryOf([settled, pending]));
      expect(await restarted.summarize(id)).toMatchObject({
        attempts: 2,
        pending: 1,
        succeeded: 1,
        failed: 0,
        reservedMicroUsd: 550,
        pendingReservationMicroUsd: 300,
        reportedCostMicroUsd: 180,
        estimatedCostMicroUsd: 0,
        uncertainCostMicroUsd: 0,
      });
      // The attempt can still settle. Its charge is then uncertain, because the provider received the request.
      const late = await restarted.finishAttempt(pending.id, {
        status: 'failed',
        endedAtMs: 4_900,
        error: { code: 'timeout', message: 'The process ended during the call.', sent: true, retryable: false },
        charge: { kind: 'uncertain', costMicroUsd: 300 },
      });
      expect(late).toMatchObject({ id: pending.id, status: 'failed', charge: { kind: 'uncertain', costMicroUsd: 300 }, durationMs: 3_900 });
      expect(await restarted.summarize(id)).toMatchObject({
        pending: 0,
        failed: 1,
        pendingReservationMicroUsd: 0,
        uncertainCostMicroUsd: 300,
        reservedMicroUsd: 550,
      });
      expect((await refused(() => restarted.finishAttempt(pending.id, DONE))).code).toBe('conflict');
    } finally {
      await before.end().catch(() => undefined);
      await after.end();
    }
  });

  it('stores each operation of the contract and each provider of the fixtures', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    // `synthesize` is the operation of a call of a report writer. The migration `0003` adds it to the constraint of the column.
    const OPERATIONS: readonly ProviderOperation[] = ['search', 'extract', 'plan', 'extract_claims', 'analyze', 'classify', 'judge', 'score', 'synthesize'];
    const providerOf = (index: number): string => (index % 2 === 0 ? 'fixture' : 'local_corpus');
    const started: ProviderAttempt[] = [];
    for (const [index, operation] of OPERATIONS.entries()) {
      started.push(
        await system.providerAttempts.startAttempt({
          ...START,
          runId: id,
          operation,
          provider: providerOf(index),
          reservationId: `reservation_${index}`,
        }),
      );
    }
    expect((await fresh.providerAttempts.listAttempts(id)).map((attempt) => [attempt.provider, attempt.operation])).toEqual(
      OPERATIONS.map((operation, index) => [providerOf(index), operation]),
    );
    // An operation of another name is not a value of the column.
    const unknown = await refused(() =>
      system.providerAttempts.startAttempt({ ...START, runId: id, operation: 'embed' as ProviderOperation }),
    );
    expect(unknown.code).toBe('invalid');
    expect(await fresh.providerAttempts.listAttempts(id)).toHaveLength(OPERATIONS.length);
  });

  it('attempts that start at the same time receive different identifiers, and the list has the order of the start', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const started = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        system.providerAttempts.startAttempt({ ...START, runId: id, reservationId: `reservation_${index}` }),
      ),
    );
    const numbers = started.map((attempt) => Number(attempt.id.slice('att_'.length)));
    expect(new Set(numbers).size).toBe(6);
    const inOrder = [...started].sort((left, right) => Number(left.id.slice(4)) - Number(right.id.slice(4)));
    expect(await fresh.providerAttempts.listAttempts(id)).toEqual(inOrder);
  });

  it('the duration of an attempt is never below zero, as in the ledger of one process', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    for (const ledger of [new InMemoryProviderAttemptLedger(), system.providerAttempts]) {
      const started = await ledger.startAttempt({ ...START, runId: id, startedAtMs: 5_000, reservation: RESERVATION });
      // The end is 5 milliseconds before the start: the clocks of two machines can differ.
      const settled = await ledger.finishAttempt(started.id, {
        status: 'succeeded',
        endedAtMs: 4_995,
        charge: { kind: 'reported', costMicroUsd: 1 },
      });
      expect(settled).toMatchObject({ status: 'succeeded', endedAtMs: 4_995, durationMs: 0 });
    }
  });
});

describe('the identifiers of the evidence ledger', () => {
  /** Each contradiction group as its identifier and the sorted identifiers of its claims. */
  const shapeOf = (groups: readonly ContradictionGroup[]): string[][] =>
    groups.map((group) => [group.id, [...group.claimIds].sort().join(' ')]);

  it('the passages, the raw candidate claims, the claims and the cards follow the order of acceptance', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const first = consolidate(appended(ledgerOf(run), sampleBatch(id)));
    await save(first.ledger, first.events);
    expect(first.ledger.passages.map((item) => item.id)).toEqual(['passage-1', 'passage-2']);
    expect(first.ledger.candidates.map((item) => item.id)).toEqual(['candidate-1', 'candidate-2']);
    expect(first.ledger.claims.map((item) => item.id)).toEqual(['claim-1', 'claim-2']);
    expect(first.ledger.cards.map((item) => item.id)).toEqual(['finding-1', 'finding-2']);

    // The second batch quotes the first source again, in another form.
    const FORTY_TWO = 'A report costs 42 cents.';
    const JUDGMENT: ClaimJudgment = { providerId: 'judge-1', score: 0.9 };
    const secondBatch = batchOf(
      id,
      'batch-2',
      'b2',
      [{ ...ONE, content: `${TOLL} ${TRAFFIC} ${FORTY_TWO}` }],
      [
        { key: 'q1', source: 's1', text: `  ${TOLL}\n` },
        { key: 'q2', source: 's1', text: TRAFFIC },
        { key: 'q3', source: 's1', text: FORTY_TWO },
      ],
      [
        { text: TOLL, evidence: [on('q1', 'supports')] },
        { text: TRAFFIC, evidence: [on('q2', 'supports')] },
        { text: FORTY_TWO, evidence: [on('q1', 'contradicts', { sourceTier: 'primary', judgment: JUDGMENT }), on('q3', 'insufficient')] },
      ],
    );
    const second = consolidate(appended(await loadedLedger(id), secondBatch));
    await save(second.ledger, second.events);
    await system.evidence.saveCaptures(id, secondBatch.sources);
    const ledger = await loadedLedger(id);
    expect(sameContent(ledger, second.ledger)).toBe(true);
    expect(ledger.batchIds).toEqual(['batch-1', 'batch-2']);
    expect(ledger.sources.map((item) => item.id)).toEqual(['s1']);
    // A passage of another form is the stored passage. A new text is the next passage.
    expect(ledger.passages.map((item) => [item.id, item.sourceId, item.text])).toEqual([
      ['passage-1', 's1', TOLL],
      ['passage-2', 's1', REVENUE],
      ['passage-3', 's1', TRAFFIC],
      ['passage-4', 's1', FORTY_TWO],
    ]);
    expect(ledger.candidates.map((item) => [item.id, item.batchId, item.branchId])).toEqual([
      ['candidate-1', 'batch-1', 'b1'],
      ['candidate-2', 'batch-1', 'b1'],
      ['candidate-3', 'batch-2', 'b2'],
      ['candidate-4', 'batch-2', 'b2'],
      ['candidate-5', 'batch-2', 'b2'],
    ]);
    // The store keeps each raw candidate claim with its evidence.
    expect(ledger.candidates[4]).toEqual({
      id: 'candidate-5',
      batchId: 'batch-2',
      branchId: 'b2',
      text: FORTY_TWO,
      kind: 'fact',
      requiredQuestionIds: ['q1'],
      evidence: [
        { passageId: 'passage-1', relation: 'contradicts', sourceTier: 'primary', judgment: JUDGMENT },
        { passageId: 'passage-4', relation: 'insufficient' },
      ],
    });
    expect(ledger.claims.map((item) => [item.id, item.text, item.status])).toEqual([
      ['claim-1', TOLL, 'supported'],
      ['claim-2', REVENUE, 'supported'],
      ['claim-3', TRAFFIC, 'supported'],
      ['claim-4', FORTY_TWO, 'refuted'],
    ]);
    expect([...(ledger.claims[0]?.branchIds ?? [])].sort()).toEqual(['b1', 'b2']);
    expect(ledger.cards.flatMap((card) => card.claimIds).sort()).toEqual(['claim-1', 'claim-2', 'claim-3']);
    expect(ledger.cards.map((card) => card.id)).toEqual(['finding-1', 'finding-2', 'finding-3']);
    expect(shapeOf(ledger.contradictionGroups)).toEqual([['contradiction-1', 'claim-1 claim-4']]);
    expect(ledger.links.find((link) => link.claimId === 'claim-4' && link.passageId === 'passage-1')).toEqual({
      claimId: 'claim-4',
      passageId: 'passage-1',
      relation: 'contradicts',
      sourceTier: 'primary',
      judgment: JUDGMENT,
      candidateIds: ['candidate-5'],
    });

    // The store keeps the identifier with the record, and the position of each record.
    const positions = await pool.query<{ kind: string; position: number; id: string }>(
      `select 'batch' as kind, position, id from evidence_batches where run_id = $1
       union all select 'candidate', position, id from evidence_candidates where run_id = $1
       union all select 'card', position, id from finding_cards where run_id = $1
       union all select 'claim', position, id from research_claims where run_id = $1
       union all select 'passage', position, id from evidence_passages where run_id = $1
       union all select 'source', position, id from source_snapshots where run_id = $1
       order by 1, 2`,
      [id],
    );
    expect(positions.rows).toEqual([
      { kind: 'batch', position: 1, id: 'batch-1' },
      { kind: 'batch', position: 2, id: 'batch-2' },
      { kind: 'candidate', position: 1, id: 'candidate-1' },
      { kind: 'candidate', position: 2, id: 'candidate-2' },
      { kind: 'candidate', position: 3, id: 'candidate-3' },
      { kind: 'candidate', position: 4, id: 'candidate-4' },
      { kind: 'candidate', position: 5, id: 'candidate-5' },
      { kind: 'card', position: 1, id: 'finding-1' },
      { kind: 'card', position: 2, id: 'finding-2' },
      { kind: 'card', position: 3, id: 'finding-3' },
      { kind: 'claim', position: 1, id: 'claim-1' },
      { kind: 'claim', position: 2, id: 'claim-2' },
      { kind: 'claim', position: 3, id: 'claim-3' },
      { kind: 'claim', position: 4, id: 'claim-4' },
      { kind: 'passage', position: 1, id: 'passage-1' },
      { kind: 'passage', position: 2, id: 'passage-2' },
      { kind: 'passage', position: 3, id: 'passage-3' },
      { kind: 'passage', position: 4, id: 'passage-4' },
      { kind: 'source', position: 1, id: 's1' },
    ]);

    // A third batch continues each sequence.
    const third = consolidate(appended(ledger, anotherBatch(id, 'batch-3')));
    await save(third.ledger, third.events);
    const grown = await loadedLedger(id);
    expect(sameContent(grown, third.ledger)).toBe(true);
    expect(grown.passages.map((item) => [item.id, item.sourceId])).toEqual([
      ['passage-1', 's1'],
      ['passage-2', 's1'],
      ['passage-3', 's1'],
      ['passage-4', 's1'],
      ['passage-5', 's9'],
    ]);
    expect(grown.candidates.at(-1)).toMatchObject({ id: 'candidate-6', batchId: 'batch-3', branchId: 'b2' });
    expect(grown.claims.map((item) => item.id)).toEqual(['claim-1', 'claim-2', 'claim-3', 'claim-4', 'claim-5']);
    // The order of the sources gives the citation identifiers of the frozen dossier.
    const frozen = freezeDossier(grown, { frozenAt: AT, stopReason: 'sufficient' });
    if (!frozen.success) throw new Error(frozen.error.message);
    await save(frozen.ledger, frozen.events);
    const dossier = (await loadedLedger(id)).dossier;
    expect(dossier?.citations?.map((item) => [item.citationId, item.sourceId])).toEqual([
      ['S1', 's1'],
      ['S2', 's9'],
    ]);
    expect(await fresh.evidence.listSources(id)).toEqual([...grown.sources]);
  });

  it('a contradiction group has the number of the consolidation in which it started, and a merge keeps the highest', async () => {
    const A = TOLL;
    const B = REVENUE;
    const C = TRAFFIC;
    const D = 'The board meets on Friday.';
    const E = 'A report costs 42 cents.';
    const passage = (key: string, text: string, pageNumber?: number): PassageSpec => ({
      key,
      source: 's1',
      text,
      ...(pageNumber === undefined ? {} : { page: pageNumber }),
    });
    const statement = (text: string, passageKey: string, relation: Relation): CandidateSpec => ({ text, evidence: [on(passageKey, relation)] });
    const stage = (runId: string, batchId: string, passages: readonly PassageSpec[], candidates: readonly CandidateSpec[]): EvidenceBatch =>
      batchOf(runId, batchId, 'b1', [{ id: 's1', url: 'https://five.example.org/post', content: [A, B, C, D, E].join(' ') }], passages, candidates);
    const batchesOf = (runId: string): EvidenceBatch[] => [
      stage(runId, 'batch-1', [passage('x', A, 1)], [statement(A, 'x', 'supports'), statement(B, 'x', 'contradicts')]),
      stage(
        runId,
        'batch-2',
        [passage('y', C), passage('z', A, 2)],
        [statement(C, 'y', 'supports'), statement(D, 'y', 'contradicts'), statement(A, 'z', 'supports'), statement(E, 'z', 'contradicts')],
      ),
      stage(runId, 'batch-3', [passage('w', A, 3)], [statement(A, 'w', 'supports'), statement(D, 'w', 'contradicts')]),
    ];

    /** Consolidates after each group of batches. The result is the shape of the groups after each consolidation. */
    const play = async (run: ResearchRun, commits: readonly (readonly number[])[]): Promise<string[][][]> => {
      const batches = batchesOf(run.id);
      await storeRun(system, run);
      let ledger = ledgerOf(run);
      const shapes: string[][][] = [];
      for (const commit of commits) {
        for (const index of commit) ledger = appended(ledger, batches[index] as EvidenceBatch);
        const result = consolidate(ledger);
        await save(result.ledger, result.events);
        ledger = await loadedLedger(run.id);
        expect(sameContent(ledger, result.ledger)).toBe(true);
        // No identifier names two groups in a run.
        const ids = ledger.contradictionGroups.map((group) => group.id);
        expect(new Set(ids).size).toBe(ids.length);
        const state = await pool.query<{ contradiction_groups: ContradictionGroup[] }>(
          'select contradiction_groups from evidence_ledgers where run_id = $1',
          [run.id],
        );
        expect(shapeOf(state.rows[0]?.contradiction_groups ?? [])).toEqual(shapeOf(ledger.contradictionGroups));
        shapes.push(shapeOf(ledger.contradictionGroups));
      }
      expect(ledger.claims.map((claim) => claim.text)).toEqual([A, B, C, D, E]);
      return shapes;
    };

    // Three consolidations: {A, B} starts, then {C, D} starts and {A, B} grows with E, then one passage merges the two.
    const one = newRun();
    expect(await play(one, [[0], [1], [2]])).toEqual([
      [['contradiction-1', 'claim-1 claim-2']],
      [
        ['contradiction-1', 'claim-1 claim-2 claim-5'],
        ['contradiction-2', 'claim-3 claim-4'],
      ],
      [['contradiction-2', 'claim-1 claim-2 claim-3 claim-4 claim-5']],
    ]);
    // The same batches in two consolidations: the merge is in the second consolidation, so the group keeps number 1.
    const two = newRun();
    expect(await play(two, [[0], [1, 2]])).toEqual([
      [['contradiction-1', 'claim-1 claim-2']],
      [['contradiction-1', 'claim-1 claim-2 claim-3 claim-4 claim-5']],
    ]);
    // The store keeps the identifiers of each run. It does not build them again from the batches.
    const groupsOfClaim = async (runId: string): Promise<(string[] | null)[]> => {
      const rows = await pool.query<{ contradiction_group_ids: string[] | null }>(
        'select contradiction_group_ids from research_claims where run_id = $1 order by position',
        [runId],
      );
      return rows.rows.map((row) => row.contradiction_group_ids);
    };
    const FIVE = ['claim-1 claim-2 claim-3 claim-4 claim-5'];
    const all = (id: string): (string[] | null)[] => range(1, 5).map(() => [id]);
    expect(await groupsOfClaim(one.id)).toEqual(all('contradiction-2'));
    expect(await groupsOfClaim(two.id)).toEqual(all('contradiction-1'));
    expect(shapeOf((await loadedLedger(one.id)).contradictionGroups)).toEqual([['contradiction-2', FIVE[0]]]);
    expect(shapeOf((await loadedLedger(two.id)).contradictionGroups)).toEqual([['contradiction-1', FIVE[0]]]);
    expect(await rowCount('evidence_batches', one.id)).toBe(3);
    expect(await rowCount('evidence_batches', two.id)).toBe(3);
  });

  it('a claim row without its list of contradiction groups reads as a claim in no group', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const first = consolidate(appended(ledgerOf(run), sampleBatch(id)));
    await save(first.ledger, first.events);
    const storedLists = async (): Promise<(string[] | null)[]> => {
      const rows = await pool.query<{ contradiction_group_ids: string[] | null }>(
        'select contradiction_group_ids from research_claims where run_id = $1 order by position',
        [id],
      );
      return rows.rows.map((row) => row.contradiction_group_ids);
    };
    // The store writes an empty list for a claim in no group. The column also accepts null.
    expect(await storedLists()).toEqual([[], []]);
    await pool.query('update research_claims set contradiction_group_ids = null where run_id = $1', [id]);
    expect(await storedLists()).toEqual([null, null]);
    // The ledger reads as the ledger that the consolidation made.
    expect(sameContent(await loadedLedger(id), first.ledger)).toBe(true);
  });

  it('the store keeps the frozen dossier one time, and a batch after the freeze changes nothing', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    const first = consolidate(appended(ledgerOf(run), sampleBatch(id)));
    await save(first.ledger, first.events);
    const frozen = freezeDossier(await loadedLedger(id), { frozenAt: AT, stopReason: 'sufficient' });
    if (!frozen.success) throw new Error(frozen.error.message);
    await save(frozen.ledger, frozen.events);
    const rows = await pool.query<{ kind: string; version: number; id: string; markdown: string | null; content: ResearchDossier }>(
      'select kind, version, id, markdown, content from research_artifacts where run_id = $1',
      [id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ kind: 'dossier', version: 1, id: 'dossier-1', markdown: null });
    expect(rows.rows[0]?.content).toEqual(frozen.dossier);
    const loaded = await loadedLedger(id);
    expect(loaded.dossier).toEqual(frozen.dossier);
    expect(loaded.pending).toBe(false);
    // The dossier is internal: it is not a report.
    expect(await fresh.artifacts.findLatestReport(id)).toBeNull();

    // A second freeze, and a second write of the frozen ledger, add no row and no event.
    const again = freezeDossier(loaded, { frozenAt: '2026-11-27T13:00:00.000Z', stopReason: 'user_finalize' });
    if (!again.success) throw new Error(again.error.message);
    expect(again.frozen).toBe(false);
    await save(again.ledger, again.events);
    expect(await rowCount('research_artifacts', id)).toBe(1);
    expect(await fresh.events.listAfter(id)).toHaveLength(2);
    expect((await loadedLedger(id)).dossier).toEqual(frozen.dossier);

    // A ledger that still has a batch cannot replace the frozen dossier or its records.
    const stale = appended(first.ledger, anotherBatch(id, 'batch-stale'));
    expect((await refused(() => system.evidence.saveLedger(stale))).code).toBe('conflict');
    expect((await loadedLedger(id)).batchIds).toEqual(['batch-1']);
    // A ledger that has the frozen dossier and a batch more gives `conflict` too. The store writes no batch after the freeze.
    const longer: EvidenceLedger = { ...loaded, batchIds: [...loaded.batchIds, 'batch-more'] };
    expect((await refused(() => system.evidence.saveLedger(longer))).code).toBe('conflict');
    expect((await loadedLedger(id)).batchIds).toEqual(['batch-1']);
    // The ledger itself refuses a batch after the freeze.
    const late = appendBatch(await loadedLedger(id), anotherBatch(id, 'batch-late'));
    if (late.success) throw new Error('The ledger accepted a batch after the freeze.');
    expect(late.error.code).toBe('dossier_frozen');
    // A second row of a dossier does not pass, also when it has another version and another identifier.
    expect((await copyRow('research_artifacts', id, { version: 2, id: 'dossier-2' }))?.code).toBe('conflict');
    expect(await rowCount('research_artifacts', id)).toBe(1);
    expect(await countsOf(id)).toEqual([1, 1, 2, 2, 2, 2, 2, 2]);
  });

  it('a ledger that changes in many steps reads back the same after each write', async () => {
    for (const seed of [20261128, 7]) {
      const run = newRun();
      const id = (await storeRun(system, run)).run.id;
      const dice = diceOf(seed);
      let ledger = ledgerOf(run);
      const batchIds: string[] = [];
      const published: RunEventPayload[] = [];
      const tally = { batches: 0, replays: 0, refusedBatches: 0, itemsRejected: 0, plans: 0, consolidations: 0 };
      // Six batches, one plan and three consolidations in each group of ten steps.
      const kindOf = (step: number): 'batch' | 'plan' | 'consolidate' => (step % 10 === 6 ? 'plan' : step % 10 >= 7 ? 'consolidate' : 'batch');
      let written = false;
      /** Before the first write the store has no ledger. After a write the store has the ledger of this process. */
      const check = async (label: string): Promise<void> => {
        const stored = await fresh.evidence.loadLedger(id);
        if (!written) return expect(stored, label).toBeNull();
        if (stored === null) throw new Error(`The store has no ledger for the run "${id}".`);
        expect(sameContent(stored, ledger), label).toBe(true);
      };
      const write = async (events: readonly RunEventPayload[] = []): Promise<void> => {
        await save(ledger, events);
        written = true;
      };
      for (let step = 0; step < 60; step += 1) {
        const kind = kindOf(step);
        if (kind === 'batch') {
          const batch = generatedBatch(dice, id, step, batchIds);
          const result = appendBatch(ledger, batch);
          if (!result.success) {
            tally.refusedBatches += 1;
          } else if (result.outcome === 'duplicate') {
            tally.replays += 1;
          } else {
            tally.batches += 1;
            tally.itemsRejected += result.rejected.length;
            batchIds.push(batch.id);
            ledger = result.ledger;
            await system.transaction(async (tx) => {
              await tx.evidence.saveLedger(ledger);
              await tx.evidence.saveCaptures(id, batch.sources);
            });
            written = true;
          }
        } else if (kind === 'plan') {
          const result = setPlan(ledger, randomPlan(dice, run.request.topic));
          if (!result.success) throw new Error(result.error.message);
          ledger = result.ledger;
          tally.plans += 1;
          await write();
        } else {
          const result = consolidate(ledger);
          ledger = result.ledger;
          tally.consolidations += 1;
          published.push(...result.events);
          await write(result.events);
        }
        await check(`seed ${seed}, step ${step}`);
      }
      const frozen = freezeDossier(ledger, { frozenAt: AT, stopReason: 'sufficient' });
      if (!frozen.success) throw new Error(frozen.error.message);
      published.push(...frozen.events);
      await save(frozen.ledger, frozen.events);
      const loaded = await loadedLedger(id);
      expect(sameContent(loaded, frozen.ledger), `seed ${seed}, frozen`).toBe(true);
      // The events that the store has are the events that the consolidations published.
      expect((await fresh.events.listAfter(id, 0, 5_000)).map(payloadOf)).toEqual(published);
      expect((await fresh.runs.find(id))?.eventWatermark).toBe(published.length);
      const late = appendBatch(loaded, anotherBatch(id, 'batch-late'));
      if (late.success) throw new Error('The ledger accepted a batch after the freeze.');
      expect(late.error.code).toBe('dossier_frozen');

      // Each kind of step occurred: 36 batches, 6 plans and 18 consolidations. A batch can be a replay or a refusal.
      const counts = [tally.batches + tally.replays + tally.refusedBatches, tally.plans, tally.consolidations];
      expect(counts, JSON.stringify(tally)).toEqual([36, 6, 18]);
      expect(tally.replays, JSON.stringify(tally)).toBeGreaterThan(0);
      expect(tally.itemsRejected, JSON.stringify(tally)).toBeGreaterThan(0);
      const evidenceCounts = await countsOf(id);
      expect(
        EVIDENCE_TABLES.filter((_table, index) => evidenceCounts[index] === 0),
        `seed ${seed}: ${JSON.stringify(tally)}`,
      ).toEqual([]);
      expect(await rowCount('research_artifacts', id)).toBe(1);
    }
  });
});

describe('a write that needs more than one statement', () => {
  it('an append of exactly 500 events and of exactly 1,000 events writes each event', async () => {
    for (const count of [500, 1_000]) {
      const id = (await storeRun(system, newRun())).run.id;
      const events = deltas(count, 'edge');
      const stored = await system.events.append(id, events);
      expect(stored.map((event) => event.seq), `count ${count}`).toEqual(range(1, count));
      expect(stored.map(textOf), `count ${count}`).toEqual(events.map(textOf));
      expect((await fresh.events.listAfter(id, 0, 5_000)).map((event) => event.seq)).toEqual(range(1, count));
    }
  });

  it('a group of exactly 20 captures, and a group of 21, stores each capture', async () => {
    for (const count of [20, 21]) {
      const run = newRun();
      const id = (await storeRun(system, run)).run.id;
      const sources: SourceSpec[] = range(1, count).map((number) => ({ id: `s${number}`, url: `https://captures.example.org/${number}`, content: CONTENT }));
      const batch = batchOf(id, 'batch-1', 'b1', sources, [], []);
      await system.transaction(async (tx) => {
        await tx.evidence.saveLedger(appended(ledgerOf(run), batch));
        expect(await tx.evidence.saveCaptures(id, batch.sources), `count ${count}`).toBe(count);
      });
      expect(await rowCount('source_contents', id), `count ${count}`).toBe(count);
      expect(await system.evidence.findContent(id, `s${count}`)).toBe(CONTENT);
    }
  });

  it('a table with exactly one statement of rows, and one row more, stores each row in its position', async () => {
    // The store writes at most 2,000 parameters in one statement. A source has 13 columns, a passage 9, a raw candidate
    // claim 11 and a claim 15. So 153, 222, 181 and 133 rows fill one statement.
    const content = range(1, 300).map((number) => `Sentence ${number} of the source.`).join(' ');
    const sizes: readonly (readonly [sources: number, passages: number, candidates: number])[] = [
      [153, 222, 181],
      [154, 223, 182],
      [1, 1, 133],
      [1, 1, 134],
    ];
    for (const [sourceCount, passageCount, candidateCount] of sizes) {
      const label = `${sourceCount} sources, ${passageCount} passages and ${candidateCount} candidate claims`;
      const run = newRun();
      const id = (await storeRun(system, run)).run.id;
      const sources: SourceSpec[] = range(1, sourceCount).map((number) => ({ id: `s${number}`, url: `https://rows.example.org/${number}`, content }));
      const passages: PassageSpec[] = range(1, passageCount).map((number) => ({ key: `p${number}`, source: 's1', text: `Sentence ${number} of the source.` }));
      const candidates: CandidateSpec[] = range(1, candidateCount).map((number) => ({ text: `The toll is $${number}.`, evidence: [on('p1', 'supports')] }));
      const result = consolidate(appended(ledgerOf(run), batchOf(id, 'batch-1', 'b1', sources, passages, candidates)));
      expect(result.ledger.claims, label).toHaveLength(candidateCount);
      await save(result.ledger, result.events);
      const stored = await loadedLedger(id);
      expect(sameContent(stored, result.ledger), label).toBe(true);
      expect(
        [
          await rowCount('source_snapshots', id),
          await rowCount('evidence_passages', id),
          await rowCount('evidence_candidates', id),
          await rowCount('research_claims', id),
          await rowCount('claim_evidence_links', id),
        ],
        label,
      ).toEqual([sourceCount, passageCount, candidateCount, candidateCount, candidateCount]);
    }
  });
});

describe('the order of the rows that a reader gives', () => {
  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  it('a reader gives the order of the sequence or of the position, and not the order of the table', async () => {
    // A database with the rows of this test only. The rows of each table are on one page, and a statement that writes a
    // row again keeps that row on the page, after the other rows.
    const own = await createPrivateDatabase({ serverUrl: database.adminUrl, suffix: 'persistence_rows' });
    const writer = new pg.Pool({ connectionString: own.url, max: 4 });
    const reader = new pg.Pool({ connectionString: own.url, max: 2 });
    try {
      await migrate(writer);
      const store = PostgresStore.open(writer);
      const other = PostgresStore.open(reader);
      const run = newRun();
      const id = (await storeRun(store, run)).run.id;
      const values = async (table: string, column: string): Promise<string[]> =>
        (await store.query<{ value: string }>(`select ${column}::text as value from ${table} where run_id = $2 and $1::text is null`, [null, id]))
          .rows.map((row) => row.value);
      // The statistics of each table tell the planner that the table has few rows, so that a read goes through the
      // table and not through an index. An index gives its own order, which can hide a missing order of a statement.
      const analyze = async (): Promise<void> => {
        await writer.query('analyze');
      };

      // The events.
      await store.events.append(id, deltas(3, 'order'));
      await analyze();
      expect(await rewriteRows(store, 'research_run_events', id, 'seq')).toEqual(['3', '2', '1']);
      expect((await other.events.listAfter(id, 0, 1)).map((event) => event.seq)).toEqual([1]);
      expect((await other.events.listAfter(id, 0, 2)).map((event) => event.seq)).toEqual([1, 2]);
      expect((await other.events.listAfter(id)).map((event) => event.seq)).toEqual([1, 2, 3]);

      // The completions of the tasks.
      for (const key of range(1, 5)) {
        await store.tasks.admit({ runId: id, taskType: 'research.branch', taskKey: `task-${key}` });
        await store.tasks.start(id, `task-${key}`);
        await store.tasks.complete(id, `task-${key}`, { key });
      }
      await analyze();
      expect(await rewriteRows(store, 'research_run_tasks', id, 'result_seq', `and state = 'succeeded'`)).toEqual(['5', '4', '3', '2', '1']);
      expect((await other.tasks.listSucceededAfter(id, 0, 1)).map((task) => task.resultSeq)).toEqual([1]);
      expect((await other.tasks.listSucceededAfter(id, 0)).map((task) => task.resultSeq)).toEqual([1, 2, 3, 4, 5]);

      // The attempts. The identifiers go past ten, so the order of their text is not the order of the start.
      const started: ProviderAttempt[] = [];
      for (let index = 0; index < 11; index += 1) {
        started.push(await store.providerAttempts.startAttempt({ ...START, runId: id, reservationId: `reservation_${index}` }));
      }
      expect(started.map((attempt) => attempt.id)).toEqual(range(1, 11).map((number) => `att_${number}`));
      await analyze();
      expect(await rewriteRows(store, 'provider_attempts', id, 'start_seq')).toEqual(range(1, 11).reverse().map(String));
      expect(await other.providerAttempts.listAttempts(id)).toEqual(started);

      // The evidence. Two batches, so that each table has more than one row.
      const result = consolidate(appended(appended(ledgerOf(run), sampleBatch(id)), anotherBatch(id, 'batch-2')));
      await store.transaction((tx) => tx.evidence.saveLedger(result.ledger));
      await analyze();
      for (const table of EVIDENCE_TABLES) {
        const positions = await values(table, 'position');
        expect(positions.length, table).toBeGreaterThan(1);
        expect(await rewriteRows(store, table, id, 'position'), table).toEqual([...positions].reverse());
      }
      const loaded = await other.evidence.loadLedger(id);
      expect(loaded === null ? 'The store has no ledger.' : sameContent(loaded, result.ledger)).toBe(true);

      // A draft and a report of one version. The draft is the first row of the table.
      await store.artifacts.saveDraft({ runId: id, version: 2, origin: 'writer', completion: 'complete', text: 'Draft of version 2' });
      await analyze();
      expect(await store.artifacts.saveReport(reportOf(id, 2, '# Version 2'))).toEqual(reportOf(id, 2, '# Version 2'));
    } finally {
      await writer.end();
      await reader.end();
      await own.close();
    }
  }, READY_MS + limitFor(3));
});

describe('the runs', () => {
  const countRuns = async (runId: string): Promise<number> =>
    (await pool.query<{ count: number }>('select count(*)::int as count from research_runs where id = $1', [runId])).rows[0]?.count ?? 0;

  it('makes a run once for each idempotency key, and tells a different request with the same key', async () => {
    const run = newRun();
    const requestHash = sha256('request 1');
    const created = await system.runs.create({ run, idempotencyKey: 'key-1', requestHash });
    if (created.outcome !== 'created') throw new Error('The store did not make the run.');
    expect(created.stored.run).toEqual(run);
    expect(created.stored.idempotencyKey).toBe('key-1');
    expect(created.stored.requestHash).toBe(requestHash);
    expect(await fresh.runs.find(run.id)).toEqual(created.stored);
    // The same request gives the run of the first request.
    expect(await system.runs.create({ run, idempotencyKey: 'key-1', requestHash })).toEqual({ outcome: 'existing', stored: created.stored });
    // The same key with another request is a conflict. The store changed nothing.
    expect(await system.runs.create({ run, idempotencyKey: 'key-1', requestHash: sha256('request 2') })).toEqual({ outcome: 'conflict' });
    expect(await fresh.runs.find(run.id)).toEqual(created.stored);
    // A run does not exist for a store of another owner.
    expect(await system.forOwner('owner_bob').runs.find(run.id)).toBeNull();
  });

  it('requests that start at the same time make one run', async () => {
    const run = newRun();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => system.runs.create({ run, idempotencyKey: 'key-race', requestHash: sha256('race') })),
    );
    expect(results.filter((result) => result.outcome === 'created')).toHaveLength(1);
    expect(results.filter((result) => result.outcome === 'existing')).toHaveLength(7);
    expect(await countRuns(run.id)).toBe(1);
  });

  it('the store of one owner makes no run for another owner, and a retry needs a run of the same owner', async () => {
    const alice = system.forOwner(OWNER);
    expect((await refused(() => alice.runs.create({ run: newRun('owner_bob'), idempotencyKey: 'key-bob', requestHash: 'h' }))).code).toBe('invalid');
    const missing: ResearchRun = { ...newRun(), retryOfRunId: nextId('run_missing_') };
    expect((await refused(() => storeRun(alice, missing))).code).toBe('not_found');
    expect(await alice.runs.find(missing.id)).toBeNull();
    // The run of another owner is not a run to retry.
    const bobs = await storeRun(system, newRun('owner_bob', 'run_of_bob'));
    const foreign: ResearchRun = { ...newRun(OWNER, 'run_retry_of_bob'), retryOfRunId: bobs.run.id };
    expect((await refused(() => storeRun(alice, foreign))).code).toBe('not_found');
    expect(await alice.runs.find('run_retry_of_bob')).toBeNull();
    // The store of the system reads the run of the other owner. That run is not a run to retry.
    expect((await refused(() => storeRun(system, foreign))).code).toBe('not_found');
    expect(await system.runs.find('run_retry_of_bob')).toBeNull();
    // A retry of a run of the same owner keeps the reference to that run.
    const mine = await storeRun(alice, newRun(OWNER, 'run_first'));
    const retried: ResearchRun = { ...newRun(OWNER, 'run_retry'), retryOfRunId: mine.run.id };
    expect((await storeRun(alice, retried)).run.retryOfRunId).toBe('run_first');
    // The deletion of the first run keeps the retry and clears the reference.
    await alice.runs.delete('run_first');
    const after = await alice.runs.find('run_retry');
    expect(after?.run.retryOfRunId).toBeUndefined();
    expect(after?.run.id).toBe('run_retry');
  });

  it('the lifecycle changes only the status, the stop reason and the flag of a requested finalization', async () => {
    const run = newRun();
    const stored = await storeRun(system, run);
    const id = run.id;
    const apply = async (change: (current: ResearchRun) => ResearchRun): Promise<StoredRun> => {
      const current = (await fresh.runs.find(id))?.run;
      if (current === undefined) throw new Error('The store has no run.');
      return system.runs.update(id, () => change(current));
    };
    const step = (result: { success: boolean; run?: ResearchRun; error?: { message: string } }): ResearchRun => {
      if (!result.success || result.run === undefined) throw new Error(result.error?.message ?? 'The change failed.');
      return result.run;
    };
    expect((await apply((current) => step(transition(current, 'researching')))).run.status).toBe('researching');
    expect((await apply(requestFinalize)).run.finalizeRequested).toBe(true);
    const stopped = await apply((current) => step(stopResearch(current, 'deadline')));
    expect(stopped.run).toMatchObject({ status: 'synthesizing', stopReason: 'deadline', finalizeRequested: true });
    expect((await apply((current) => step(transition(current, 'verifying')))).run.status).toBe('verifying');
    const done = await apply((current) => step(transition(current, 'completed')));
    expect(done.run.status).toBe('completed');
    // The request, the configuration, the owner and the time of creation did not change.
    expect(done.run).toEqual({ ...run, status: 'completed', stopReason: 'deadline', finalizeRequested: true });
    expect([done.createdAt, done.idempotencyKey, done.requestHash]).toEqual([stored.createdAt, stored.idempotencyKey, stored.requestHash]);
    expect(done.updatedAt >= done.createdAt).toBe(true);
    // A terminal run does not change.
    expect(cancelRun(done.run)).toEqual(done.run);
    expect(transition(done.run, 'researching').success).toBe(false);
    expect(requestFinalize(done.run)).toEqual(done.run);
    const same = await system.runs.update(id, (current) => cancelRun(current));
    expect(same).toEqual(done);
    // The identifier, the owner and the time of creation do not change.
    expect((await refused(() => system.runs.update(id, (current) => ({ ...current, ownerId: INTRUDER })))).code).toBe('invalid');
    const untouched = await system.runs.update(id, (current) => ({
      ...current,
      request: { ...current.request, topic: 'Changed' },
      configuration: { ...current.configuration, apiKey: SENTINEL_SECRET },
    }));
    expect(untouched).toEqual(done);
  });

  it('the intake of a run is sealed once, and only while the run is in research', async () => {
    const intake: RunIntake = { source: 'deterministic_filter', intent: 'lookup', complexity: 'simple', route: 'search_fast', initialBranches: 4, followUpTasks: 1 };
    const other: RunIntake = { ...intake, complexity: 'complex', initialBranches: 24, followUpTasks: 24 };
    const change = (id: string, rule: (current: ResearchRun) => RunTransitionResult) =>
      system.runs.update(id, (current) => {
        const result = rule(current);
        if (!result.success) throw new Error(result.error.message);
        return result.run;
      });
    const { run: sealed } = await storeRun(system, newRun());
    const intakeOf = async (): Promise<RunIntake | undefined> => (await fresh.runs.find(sealed.id))?.run.configuration.intake;
    // A run that waits for its research does not get an intake.
    await system.runs.sealIntake(sealed.id, intake);
    expect(await intakeOf()).toBeUndefined();
    await change(sealed.id, (current) => transition(current, 'researching'));
    await system.runs.sealIntake(sealed.id, intake);
    expect(await intakeOf()).toEqual(intake);
    // The intake is sealed. A second call changes nothing, also while the run is still in research.
    await system.runs.sealIntake(sealed.id, other);
    expect(await intakeOf()).toEqual(intake);
    // A run that left its research does not get an intake, and a run without an intake does not get one after it.
    await change(sealed.id, (current) => stopResearch(current, 'deadline'));
    await system.runs.sealIntake(sealed.id, other);
    expect(await intakeOf()).toEqual(intake);
    const { run: late } = await storeRun(system, newRun());
    await change(late.id, (current) => transition(current, 'researching'));
    await change(late.id, (current) => stopResearch(current, 'user_finalize'));
    await system.runs.sealIntake(late.id, intake);
    expect(await fresh.runs.find(late.id)).toMatchObject({ run: { status: 'synthesizing' } });
    expect((await fresh.runs.find(late.id))?.run.configuration.intake).toBeUndefined();
    expect((await refused(() => system.runs.sealIntake(nextId('run_missing_'), intake))).code).toBe('not_found');
  });

  it('a run ends with each record that belongs to it', async () => {
    const run = newRun();
    const { pending } = await populate(run);
    const id = run.id;
    await system.events.append(id, deltas(3, 'extra'));
    await PostgresRunStore.open(pool).recordResearchRound(id, 1, Date.now(), [{ kind: 'stop', reason: 'sufficient' }]);
    for (const table of CHILD_TABLES) expect(await rowCount(table, id), table).toBeGreaterThan(0);
    await system.runs.delete(id);
    expect(await fresh.runs.find(id)).toBeNull();
    for (const table of CHILD_TABLES) expect(await rowCount(table, id), table).toBe(0);
    expect(await fresh.providerAttempts.getAttempt(pending.id)).toBeNull();
    expect((await refused(() => system.runs.delete(id))).code).toBe('not_found');
  });

  it('lists the runs of an owner, the newest first, one page after the other', async () => {
    const carol = system.forOwner('owner_carol');
    const days = ['2026-11-20T10:00:00.000Z', '2026-11-21T10:00:00.000Z', '2026-11-21T10:00:00.000Z', '2026-11-22T10:00:00.000Z'];
    for (const [index, createdAt] of days.entries()) {
      await storeRun(carol, newRun('owner_carol', `run_page_${index}`, { createdAt }));
    }
    await storeRun(system, newRun(OWNER, 'run_page_alice', { createdAt: days[3] ?? AT }));
    const page = await carol.runs.list({ limit: 3 });
    expect(page.runs.map((item) => item.run.id)).toEqual(['run_page_3', 'run_page_2', 'run_page_1']);
    expect(page.nextBefore).toEqual({ createdAt: days[1], id: 'run_page_1' });
    const rest = await carol.runs.list({ limit: 3, before: page.nextBefore ?? undefined });
    expect(rest.runs.map((item) => item.run.id)).toEqual(['run_page_0']);
    expect(rest.nextBefore).toBeNull();
    // A store of one owner lists only the runs of that owner. The store of the system lists each run.
    expect((await carol.runs.list({ limit: 500 })).runs.map((item) => item.run.id)).not.toContain('run_page_alice');
    expect((await system.runs.list({ limit: 500 })).runs.map((item) => item.run.id)).toContain('run_page_alice');
    expect(await system.forOwner('owner_nobody').runs.list()).toEqual({ runs: [], nextBefore: null });
  });

  it('lists the active runs that have no coordinator task that did not end: a task that is intended, queued or running counts', async () => {
    // An owner of this test: other tests of the file leave active runs without a coordinator task. The list is the oldest first: the two
    // runs have the same time of creation, so their identifiers give the order.
    const owner = system.forOwner('owner_without_coordinator');
    const busy = (await storeRun(owner, newRun('owner_without_coordinator', 'run_a_coordinator'))).run.id;
    const free = (await storeRun(owner, newRun('owner_without_coordinator', 'run_b_free'))).run.id;
    const listed = async (): Promise<string[]> => (await owner.runs.listWithoutCoordinator(50)).map((stored) => stored.run.id);
    const taskKey = 'coordinator:1';
    expect(await listed()).toEqual([busy, free]);
    // The process writes the intent of the coordinator task before a queue takes it. From then the run has a coordinator.
    await owner.tasks.admit({ runId: busy, taskType: 'research.run', taskKey, attempt: 1 });
    expect(await listed()).toEqual([free]);
    await owner.tasks.markDispatched(busy, taskKey, { queueName: 'research.run', absurdTaskId: 'absurd_coordinator_1' });
    expect(await listed()).toEqual([free]);
    // A coordinator that a worker started is a coordinator of the run. The list leaves it out until that task ends.
    await owner.tasks.start(busy, taskKey);
    expect(await listed()).toEqual([free]);
    await owner.tasks.fail(busy, taskKey, { code: 'claim_ended' });
    expect(await listed()).toEqual([busy, free]);
  });
});

describe('the cursor of the coordinator', () => {
  it('starts at zero, counts the completions of the run, and does not go back', async () => {
    const run = newRun();
    const id = (await storeRun(system, run)).run.id;
    expect((await fresh.runs.find(id))?.coordinator).toEqual({ cursor: 0, wakeGeneration: 0, epoch: 0, status: 'active', deadlineAt: null });
    const deadline = '2026-11-27T13:37:00.000Z';
    const next = await system.runs.setCoordinator(id, { cursor: 2, wakeGeneration: 2, epoch: 1, deadlineAt: deadline });
    expect(next).toEqual({ cursor: 2, wakeGeneration: 2, epoch: 1, status: 'active', deadlineAt: deadline });
    expect((await fresh.runs.find(id))?.coordinator).toEqual(next);
    // A smaller cursor, wake generation or epoch is a conflict and changes nothing.
    const backwards = [{ cursor: 1 }, { cursor: 0 }, { wakeGeneration: 1 }, { epoch: 0 }];
    for (const patch of backwards) {
      expect((await refused(() => system.runs.setCoordinator(id, patch))).code, JSON.stringify(patch)).toBe('conflict');
    }
    expect((await fresh.runs.find(id))?.coordinator).toEqual(next);
    // The same values are accepted. The status and the deadline can change.
    const ended = await system.runs.setCoordinator(id, { cursor: 2, wakeGeneration: 2, epoch: 1, status: 'completed', deadlineAt: null });
    expect(ended).toEqual({ cursor: 2, wakeGeneration: 2, epoch: 1, status: 'completed', deadlineAt: null });
    expect((await fresh.runs.find(id))?.coordinator).toEqual(ended);
    expect((await refused(() => system.runs.setCoordinator(nextId('run_missing_'), { cursor: 1 }))).code).toBe('not_found');
    // The change of the lifecycle leaves the cursor as it is.
    await system.runs.update(id, (current) => ({ ...current, status: 'cancelled' }));
    expect((await fresh.runs.find(id))?.coordinator).toEqual(ended);
  });

  it('the cursor moves over the completions of the run that are above it', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    for (const key of ['a', 'b', 'c']) {
      await system.tasks.admit({ runId: id, taskType: 'research.branch', taskKey: key });
      await system.tasks.start(id, key);
    }
    await system.tasks.complete(id, 'a', { key: 'a' });
    await system.tasks.complete(id, 'b', { key: 'b' });
    const unread = await fresh.tasks.listSucceededAfter(id, 0);
    expect(unread.map((task) => task.resultSeq)).toEqual([1, 2]);
    const moved = await system.transaction(async (tx) => {
      const last = unread.at(-1)?.resultSeq ?? 0;
      return tx.runs.setCoordinator(id, { cursor: last, wakeGeneration: 1 });
    });
    expect(moved.cursor).toBe(2);
    expect(await fresh.tasks.listSucceededAfter(id, moved.cursor)).toEqual([]);
    // A completion that arrives later is above the cursor.
    await system.tasks.complete(id, 'c', { key: 'c' });
    expect((await fresh.tasks.listSucceededAfter(id, moved.cursor)).map((task) => task.taskKey)).toEqual(['c']);
  });
});

describe('the records of the tasks', () => {
  const admit = (runId: string, taskKey: string): Promise<{ task: StoredTask; created: boolean }> =>
    system.tasks.admit({ runId, taskType: 'research.branch', taskKey });

  it('admits a task once for each key, and records each step of its life', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const intent = { runId: id, taskType: 'research.branch', taskKey: 'branch:b1', attempt: 1, input: { branchId: 'b1', query: 'cost' } };
    const first = await system.tasks.admit(intent);
    expect(first.created).toBe(true);
    expect(first.task).toEqual({
      id: expect.any(Number),
      runId: id,
      taskType: 'research.branch',
      taskKey: 'branch:b1',
      attempt: 1,
      state: 'intended',
      queueName: null,
      absurdTaskId: null,
      input: { branchId: 'b1', query: 'cost' },
      result: null,
      error: null,
      resultSeq: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      startedAt: null,
      completedAt: null,
    });
    // The second call with the same key returns the stored record and changes nothing.
    const second = await system.tasks.admit({ ...intent, attempt: 2, input: { branchId: 'changed' } });
    expect(second).toEqual({ task: first.task, created: false });
    expect(await fresh.tasks.get(id, 'branch:b1')).toEqual(first.task);
    expect(await fresh.tasks.get(id, 'branch:b2')).toBeNull();

    const QUEUE = 'q'.repeat(57);
    const dispatched = await system.tasks.markDispatched(id, 'branch:b1', { queueName: QUEUE, absurdTaskId: 'absurd-1' });
    expect(dispatched).toMatchObject({ state: 'queued', queueName: QUEUE, absurdTaskId: 'absurd-1', startedAt: null, input: first.task.input });
    const started = await system.tasks.start(id, 'branch:b1');
    expect(started).toMatchObject({ state: 'running', queueName: QUEUE });
    expect(started.startedAt).not.toBeNull();
    // A worker that starts the task again after a crash changes nothing.
    await sleep(5);
    const restarted = await system.tasks.start(id, 'branch:b1');
    expect(restarted.startedAt).toBe(started.startedAt);
    const completed = await system.tasks.complete(id, 'branch:b1', { batchId: 'batch-1' });
    expect(completed).toMatchObject({ state: 'succeeded', result: { batchId: 'batch-1' }, resultSeq: 1, error: null });
    expect(completed.completedAt).not.toBeNull();
    expect(await fresh.tasks.get(id, 'branch:b1')).toEqual(completed);
    expect(await fresh.tasks.listSucceededAfter(id, 0)).toEqual([completed]);
    // The second task gets the next record and the next completion sequence.
    await admit(id, 'branch:b2');
    expect((await fresh.tasks.get(id, 'branch:b2'))?.id).toBeGreaterThan(first.task.id);
    await system.tasks.markDispatched(id, 'branch:b2', { queueName: 'deep', absurdTaskId: 'absurd-2' });
    await system.tasks.start(id, 'branch:b2');
    await system.tasks.fail(id, 'branch:b2', { code: 'timeout', message: 'The worker did not answer.' });
    const failed = await fresh.tasks.get(id, 'branch:b2');
    expect(failed).toMatchObject({ state: 'failed', error: { code: 'timeout', message: 'The worker did not answer.' }, resultSeq: null, result: null });
    expect(await fresh.tasks.listSucceededAfter(id, 0)).toEqual([completed]);
    if (failed === null) throw new Error('The store has no record of the failed task.');
    expect(await fresh.tasks.list(id)).toEqual([completed, failed]);
  });

  it('a task that ended does not change, and a change that needs another state changes nothing', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    for (const key of ['done', 'failed', 'cancelled', 'queued', 'later', 'running']) await admit(id, key);
    await system.tasks.start(id, 'done');
    await system.tasks.complete(id, 'done', { ok: true });
    await system.tasks.start(id, 'failed');
    await system.tasks.fail(id, 'failed', { code: 'timeout' });
    await system.tasks.cancel(id, 'cancelled');
    await system.tasks.markDispatched(id, 'queued', { queueName: 'deep', absurdTaskId: 'absurd-queued' });
    await system.tasks.start(id, 'running');
    const before = await fresh.tasks.list(id);
    expect(before.map((task) => [task.taskKey, task.state, task.resultSeq])).toEqual([
      ['done', 'succeeded', 1],
      ['failed', 'failed', null],
      ['cancelled', 'cancelled', null],
      ['queued', 'queued', null],
      ['later', 'intended', null],
      ['running', 'running', null],
    ]);
    const changes: readonly (readonly [name: string, change: () => Promise<unknown>])[] = [
      ['complete a task that ended', () => system.tasks.complete(id, 'done', { ok: true })],
      ['complete a task that failed', () => system.tasks.complete(id, 'failed', { ok: true })],
      ['fail a task that ended', () => system.tasks.fail(id, 'cancelled', { code: 'late' })],
      ['start a task that a worker cancelled', () => system.tasks.start(id, 'cancelled')],
      ['start a task that succeeded', () => system.tasks.start(id, 'done')],
      ['dispatch a task that failed', () => system.tasks.markDispatched(id, 'failed', { queueName: 'deep', absurdTaskId: 'absurd-x' })],
      ['dispatch a task that a worker started', () => system.tasks.markDispatched(id, 'running', { queueName: 'deep', absurdTaskId: 'absurd-x' })],
      ['cancel a task that ended', () => system.tasks.cancel(id, 'done')],
      ['cancel a task that a worker started', () => system.tasks.cancel(id, 'running')],
      ['complete a task that no worker started', () => system.tasks.complete(id, 'later', { ok: true })],
      ['fail a task that no queue has', () => system.tasks.fail(id, 'later', { code: 'late' })],
    ];
    for (const [name, change] of changes) {
      const error = await change().then(
        () => 'The store made the change.',
        (reason: Error) => (reason instanceof PersistenceError ? reason.code : reason.message),
      );
      expect([error, name]).toEqual(['conflict', name]);
    }
    expect(await fresh.tasks.list(id)).toEqual(before);
    expect(await fresh.tasks.list(id, { state: 'intended' })).toEqual([before[4]]);
    expect(await fresh.tasks.list(id, { state: 'queued' })).toEqual([before[3]]);
    expect(await fresh.tasks.list(id, { limit: 2 })).toEqual(before.slice(0, 2));
    expect(await fresh.tasks.listSucceededAfter(id, 0)).toEqual([before[0]]);
    // A second dispatch of a task that a queue has records the new task of the queue: the first one can be lost.
    const again = await system.tasks.markDispatched(id, 'queued', { queueName: 'deep', absurdTaskId: 'absurd-y' });
    expect(again).toMatchObject({ state: 'queued', queueName: 'deep', absurdTaskId: 'absurd-y' });
    expect(await fresh.tasks.get(id, 'queued')).toEqual(again);
    // A dispatch that names the task of the queue again changes nothing: two dispatchers that spawn one task leave the
    // time of the first dispatch.
    await sleep(5);
    expect(await system.tasks.markDispatched(id, 'queued', { queueName: 'deep', absurdTaskId: 'absurd-y' })).toEqual(again);
  });

  it('gives each completion of a run its own sequence, and a reader misses no completion', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const keys = range(1, 5).map((number) => `task-${number}`);
    for (const key of keys) {
      await admit(id, key);
      await system.tasks.start(id, key);
    }
    const seen: number[] = [];
    let cursor = 0;
    let polling = true;
    const polls = (async () => {
      while (polling) {
        const tasks = await fresh.tasks.listSucceededAfter(id, cursor);
        for (const task of tasks) seen.push(task.resultSeq ?? 0);
        if (tasks.length > 0) cursor = tasks[tasks.length - 1]?.resultSeq ?? cursor;
        await sleep(1);
      }
    })();
    const done = await Promise.all(keys.map((key) => system.tasks.complete(id, key, { key })));
    polling = false;
    await polls;
    const sequences = done.map((task) => task.resultSeq).sort((left, right) => (left ?? 0) - (right ?? 0));
    expect(sequences).toEqual([1, 2, 3, 4, 5]);
    // The sequences that the reader saw are a sequence from 1 without a gap.
    expect(seen).toEqual(range(1, cursor));
    const succeeded = await fresh.tasks.listSucceededAfter(id, 0);
    expect(succeeded.map((task) => task.resultSeq)).toEqual([1, 2, 3, 4, 5]);
    const inOrder = [...done].sort((left, right) => (left.resultSeq ?? 0) - (right.resultSeq ?? 0));
    expect(succeeded.map((task) => task.result?.key)).toEqual(inOrder.map((task) => task.result?.key));
    expect(await fresh.tasks.list(id, { state: 'succeeded' })).toEqual([...succeeded].sort((left, right) => left.id - right.id));
    expect((await fresh.tasks.listSucceededAfter(id, 3)).map((task) => task.resultSeq)).toEqual([4, 5]);
    expect(await fresh.tasks.listSucceededAfter(id, 5)).toEqual([]);
    // The cursor of the coordinator does not move by itself.
    expect((await fresh.runs.find(id))?.coordinator.cursor).toBe(0);
  });

  it('refuses a task of a run that does not exist, and a second record with the same key', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    await admit(id, 'task-a');
    expect((await refused(() => system.tasks.admit({ runId: nextId('run_missing_'), taskType: 'research.branch', taskKey: 'task' }))).code).toBe('not_found');
    expect((await refused(() => system.tasks.start(nextId('run_missing_'), 'task'))).code).toBe('not_found');
    expect((await refused(() => system.tasks.complete(nextId('run_missing_'), 'task', {}))).code).toBe('not_found');
    expect((await refused(() => admit(id, 'task-b').then(() => system.tasks.start(id, 'task-c')))).code).toBe('not_found');
    // The database refuses a second record with the key of a stored task.
    const INSERT = `insert into research_run_tasks (run_id, owner_id, task_type, task_key)
      select run_id, owner_id, 'research.branch', 'task-a' from research_run_tasks
      where run_id = $2 and ($1::text is null or owner_id = $1::text) limit 1`;
    expect((await probe(INSERT, [id]))?.code).toBe('conflict');
    expect(await fresh.tasks.list(id)).toHaveLength(2);
  });
});

describe('the reports and the drafts', () => {
  it('a report of one version does not change, and the latest report has the highest version', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    expect(await fresh.artifacts.findLatestReport(id)).toBeNull();
    const one = await system.artifacts.saveReport(reportOf(id, 1, '# Version 1'));
    expect(one).toEqual(reportOf(id, 1, '# Version 1'));
    // The first report of a version stays.
    expect(await system.artifacts.saveReport(reportOf(id, 1, '# Changed'))).toEqual(one);
    expect((await fresh.artifacts.findLatestReport(id))?.markdown).toBe('# Version 1');
    // A draft and a report can have the same version. The store keeps the report of a version apart from its draft.
    await system.artifacts.saveDraft({ runId: id, version: 2, origin: 'writer', completion: 'complete', text: 'Draft of version 2' });
    const two = await system.artifacts.saveReport(reportOf(id, 2, '# Version 2'));
    expect(two).toEqual(reportOf(id, 2, '# Version 2'));
    expect(await fresh.artifacts.findLatestReport(id)).toEqual(two);
    expect(await fresh.artifacts.findLatestDraft(id)).toMatchObject({ version: 2, text: 'Draft of version 2' });
    expect(await rowCount('research_artifacts', id)).toBe(3);
    // A report is not visible from another run. A run that does not exist gives `not_found`.
    expect(await fresh.artifacts.findLatestReport(nextId('run_none_'))).toBeNull();
    expect((await refused(() => system.artifacts.saveReport(reportOf(nextId('run_missing_'), 1)))).code).toBe('not_found');
  });

  it('a draft of a version replaces the stored draft of that version, and keeps the result of the verification', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    expect(await fresh.artifacts.findLatestDraft(id)).toBeNull();
    const first = await system.artifacts.saveDraft({ runId: id, version: 1, origin: 'writer', completion: 'complete', text: 'Draft one' });
    expect(first).toEqual({ runId: id, version: 1, origin: 'writer', completion: 'complete', text: 'Draft one' });
    const verification = {
      status: 'finished',
      text: 'Draft two',
      unsupported: [{ text: REVENUE, relation: 'unsupported', material: true, resolved: true }],
      unknownCitations: ['S9'],
    } as const;
    const second = await system.artifacts.saveDraft({
      runId: id,
      version: 1,
      origin: 'fallback',
      completion: 'interrupted',
      text: 'Draft two',
      verification,
    });
    expect(second).toEqual({
      runId: id,
      version: 1,
      origin: 'fallback',
      completion: 'interrupted',
      text: 'Draft two',
      verification,
    });
    expect(await rowCount('research_artifacts', id)).toBe(1);
    const third = await system.artifacts.saveDraft({ runId: id, version: 2, origin: 'writer', completion: 'complete', text: 'Draft three' });
    expect(await fresh.artifacts.findLatestDraft(id)).toEqual(third);
    // A draft is not a report.
    expect(await fresh.artifacts.findLatestReport(id)).toBeNull();
    expect((await refused(() => system.artifacts.saveDraft({ runId: nextId('run_missing_'), version: 1, origin: 'writer', completion: 'complete', text: 'x' }))).code).toBe('not_found');
  });

  it('the database keeps the content of a draft, and the store refuses a draft whose content has no origin or no completion', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    await system.artifacts.saveDraft({ runId: id, version: 1, origin: 'writer', completion: 'complete', text: 'Draft one' });
    // A change of the row outside the store. The schema refuses a draft without content.
    const set = (content: string) =>
      system.query(`update research_artifacts set content = ${content} where run_id = $2 and kind = 'report_draft' and $1::text is null`, [
        null,
        id,
      ]);
    await expect(set('null')).rejects.toMatchObject({ code: 'invalid' });
    // The store gives a stable code for a content that it cannot read, and not an error of a member.
    for (const content of [
      `jsonb_build_object('origin', 5, 'completion', 'complete')`,
      `jsonb_build_object('origin', 'writer', 'completion', 7)`,
      `jsonb_build_object('origin', 'writer')`,
      `'{}'::jsonb`,
    ]) {
      await set(content);
      const error = await refused(() => fresh.artifacts.findLatestDraft(id));
      expect([error.code, content]).toEqual(['invalid', content]);
    }
  });
});

describe('the transactions and the errors of the store', () => {
  it('a statement that fails in a transaction rolls back the statements before it', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const error = await failureOf(() =>
      system.transaction(async (tx) => {
        await tx.events.append(id, deltas(2, 'lost'));
        await tx.runs.update(id, (current) => ({ ...current, finalizeRequested: true }));
        await tx.query('select * from no_such_table_t013');
      }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(await fresh.events.listAfter(id)).toEqual([]);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(0);
    expect((await fresh.runs.find(id))?.run.finalizeRequested).toBe(false);
    // The pool gives a connection that works after the failure.
    expect((await system.events.append(id, deltas(1, 'after')))[0]?.seq).toBe(1);
  });

  it('gives a stable code to each error of the database', async () => {
    const run = newRun();
    const id = (await storeRun(system, run, { key: 'key-stable' })).run.id;
    const ROW = `insert into research_runs (id, owner_id, status, topic, mode, optimize_for, report_writer_mode, requested_limits,
      configuration, idempotency_key, request_hash, created_at, updated_at)
      select $2::varchar, $3::varchar, 'queued', 'A topic', 'deep', 'balanced', 'default', '{}'::jsonb, '{}'::jsonb,
        'key-stable', $4::varchar, now(), now()
      where $1::text is null`;
    // The same identifier as a stored run.
    const duplicate = await probe(ROW, [id, OWNER, 'h'.repeat(64)]);
    expect(duplicate?.code).toBe('conflict');
    // The message has the text of the database, so that a log names the constraint.
    expect(duplicate?.message).toBe('A record with the same key already exists. duplicate key value violates unique constraint "research_runs_pkey"');
    // The same idempotency key for one owner.
    expect((await probe(ROW, [nextId('run_probe_'), OWNER, 'h'.repeat(64)]))?.code).toBe('conflict');
    // The same idempotency key for another owner passes.
    expect(await probe(ROW, [nextId('run_probe_'), 'owner_bob', 'h'.repeat(64)])).toBeNull();
    // A value that breaks a rule of the database.
    expect((await probe(`update research_runs set status = $3::varchar where id = $2 and ($1::text is null)`, [id, 'sleeping']))?.code).toBe('invalid');
    expect((await probe(`update research_runs set coordinator_wake_generation = -1 where id = $2 and ($1::text is null)`, [id]))?.code).toBe('invalid');
    expect((await probe(`update research_runs set topic = topic || $3::varchar where id = $2 and ($1::text is null)`, [id, 'x'.repeat(4_000)]))?.code).toBe('too_large');
    // A record that the statement needs and that does not exist.
    const EVENT = `insert into research_run_events (run_id, owner_id, seq, payload, created_at)
      select $2, $3::varchar, 1, '{"type":"run.phase","phase":"writing"}'::jsonb, now() where $1::text is null`;
    expect((await probe(EVENT, [nextId('run_missing_'), OWNER]))?.code).toBe('not_found');
    expect(await fresh.runs.find(id)).toEqual(await system.runs.find(id));
    // Through the repository.
    expect((await refused(() => system.events.append(nextId('run_missing_'), deltas(1, 'x')))).code).toBe('not_found');
    expect(
      await system.runs.create({ run, idempotencyKey: 'key-stable', requestHash: sha256('another request') }),
    ).toEqual({ outcome: 'conflict' });
  });

  it('tells when the database is not available', async () => {
    const offline = new pg.Pool({ connectionString: 'postgresql://postgres@127.0.0.1:1/postgres', connectionTimeoutMillis: 3_000 });
    try {
      const store = PostgresStore.open(offline);
      const error = await refused(() => store.runs.list());
      expect(error.code).toBe('unavailable');
      expect((await refused(() => store.runs.find('run_x'))).code).toBe('unavailable');
      expect((await refused(() => store.transaction((tx) => tx.runs.lock('run_x')))).code).toBe('unavailable');
      expect((await refused(() => migrate(offline))).code).toBe('unavailable');
      // A database that does not answer is not a lock of another writer: `locked` and `take` give the error, and not `null`.
      const runStore = PostgresRunStore.open(offline);
      expect((await refused(() => runStore.locked('run_x', async () => 'The work ran.'))).code).toBe('unavailable');
      expect((await refused(() => runStore.coordinator.take('run_x'))).code).toBe('unavailable');
    } finally {
      await offline.end();
    }
  });

  it('the lock of a run stops a writer of another transaction until the lock releases', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reportLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      reportLock = resolve;
    });
    const holder = system.transaction(async (tx) => {
      await tx.runs.lock(id);
      reportLock();
      await gate;
    });
    // The other writer starts after the holder has the lock. Two requests of the lock that start together reach the
    // server in no fixed order, so the other writer can be the first. Then it writes before the holder has the lock.
    await Promise.race([locked, holder]);
    const waiting = fresh.events.append(id, deltas(1, 'after'));
    let written = false;
    void waiting
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        written = true;
      });
    try {
      await sleep(250);
      expect(written).toBe(false);
      expect(await fresh.events.listAfter(id)).toEqual([]);
    } finally {
      release();
    }
    await holder;
    expect((await waiting).map((event) => event.seq)).toEqual([1]);
  });

  it('a writer that holds the lock of a run for longer than the wait makes `locked` and `take` give `null`: the work does not run and the store changes nothing', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const store = PostgresRunStore.open(pool);
    const before = await fresh.runs.find(id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reportLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      reportLock = resolve;
    });
    const holder = system.transaction(async (tx) => {
      await tx.runs.lock(id);
      reportLock();
      await gate;
    });
    await Promise.race([locked, holder]);
    let worked = false;
    // Each call waits for the lock of the run row, and the holder has the lock.
    try {
      // The database ends the wait with 55P03. The store gives that error the code `unavailable`, and it keeps the cause.
      const timeout = await refused(() =>
        system.transaction(async (tx) => {
          await tx.query(`set local lock_timeout = '50ms'`);
          await tx.runs.lock(id);
        }),
      );
      expect([timeout.code, (timeout.cause as { code?: unknown } | undefined)?.code]).toEqual(['unavailable', '55P03']);
      // The two calls wait 250 ms each.
      expect(
        await store.locked(id, async () => {
          worked = true;
          return 'The work ran.';
        }),
      ).toBeNull();
      expect(await store.coordinator.take(id)).toBeNull();
    } finally {
      release();
      await holder;
    }
    expect(worked).toBe(false);
    expect(await fresh.runs.find(id)).toEqual(before);
    // The lock is gone. The work runs in its transaction, and the epoch of the coordinator increases by one.
    expect(await store.locked(id, async (tx) => (await tx.runs.find(id))?.run.status)).toBe(before?.run.status);
    const taken = await store.coordinator.take(id);
    expect(taken).toEqual({ ...(before as StoredRun).coordinator, epoch: 1 });
    expect(await store.coordinator.get(id)).toEqual(taken);
  });

  it('a change that lost a race of transactions, and a statement that the server stops, have a stable code', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const codeOfDatabase = (error: PersistenceError): unknown => (error.cause as { code?: unknown } | undefined)?.code;
    // The first transaction read the run. Another connection changed the run in the meantime. The change of the first
    // transaction is then a serialization failure (40001): the caller reads the data again.
    const serialized = await refused(() =>
      system.transaction(async (tx) => {
        await tx.query('set transaction isolation level repeatable read');
        await tx.query('select status from research_runs where id = $2 and $1::text is null', [null, id]);
        await pool.query('update research_runs set updated_at = clock_timestamp() where id = $1', [id]);
        await tx.query('update research_runs set updated_at = clock_timestamp() where id = $2 and $1::text is null', [null, id]);
      }),
    );
    expect([serialized.code, codeOfDatabase(serialized)]).toEqual(['conflict', '40001']);
    // The server stops a statement at the limit of time of the statement (57014).
    const stopped = await refused(() =>
      system.transaction(async (tx) => {
        await tx.query(`set local statement_timeout = '20ms'`);
        await tx.query('select pg_sleep(1)');
      }),
    );
    expect([stopped.code, codeOfDatabase(stopped)]).toEqual(['unavailable', '57014']);
    // The limit was local to that transaction. A statement that takes more time passes afterwards.
    const slow = await system.transaction((tx) => tx.query('select pg_sleep(0.05)'));
    expect(slow.rowCount).toBe(1);
  });

  it('the helper that writes the rows of a run writes no row for a run that the store cannot read', async () => {
    const id = (await storeRun(system, newRun())).run.id;
    const insert = { table: 'evidence_batches', columns: ['position::integer', 'id::varchar'], rows: [[1, 'batch-1']] };
    // Without a clause for a conflict, no inserted row means that the store cannot read the run.
    expect((await refused(() => insertForRun(system.forOwner(INTRUDER), id, insert))).code).toBe('not_found');
    expect((await refused(() => insertForRun(system, nextId('run_missing_'), insert))).code).toBe('not_found');
    // With a clause for a conflict, no inserted row comes from the clause. The caller then reads the records.
    expect((await insertForRun(system.forOwner(INTRUDER), id, { ...insert, conflict: 'on conflict do nothing' })).rowCount).toBe(0);
    expect(await rowCount('evidence_batches', id)).toBe(0);
    // The store of the system reads each run, so the helper writes the row.
    expect((await insertForRun(system, id, insert)).rowCount).toBe(1);
    expect(await rowCount('evidence_batches', id)).toBe(1);
    // No row to insert gives an empty result, also for a run that does not exist.
    expect((await insertForRun(system, nextId('run_missing_'), { ...insert, rows: [] })).rowCount).toBe(0);
  });

  it('a failure of a statement of the transaction itself has a stable code', async () => {
    // The statements `begin` and `commit` fail when the server ends the connection. Then no row and no constraint give
    // the cause. The client here answers without a database.
    const failing = (statements: readonly string[]): { client: unknown; released: boolean[] } => {
      const released: boolean[] = [];
      const client = {
        query: async (text: string) => {
          if (statements.includes(text)) {
            throw Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
          }
          return { rows: [], rowCount: 0, fields: [], command: 'SELECT', oid: 0 };
        },
        release: (destroy: boolean) => {
          released.push(destroy);
        },
      };
      return { client, released };
    };
    for (const statement of ['begin', 'commit']) {
      const { client } = failing([statement]);
      const store = PostgresStore.open({ connect: async () => client } as unknown as pg.Pool);
      expect((await refused(() => store.transaction(async () => 'done'))).code, statement).toBe('unavailable');
    }
    // A rollback that fails leaves a connection that the pool must destroy.
    const { client, released } = failing(['commit', 'rollback']);
    const store = PostgresStore.open({ connect: async () => client } as unknown as pg.Pool);
    expect((await refused(() => store.transaction(async () => 'done'))).code).toBe('unavailable');
    expect(released).toEqual([true]);
  });
});

describe('the adapter of the service port', () => {
  const CLIENT = 'owner_service';
  /** A request of the client. Each test gives its own idempotency key. */
  const REQUEST: Omit<CreateRunInput, 'idempotencyKey'> = { topic: 'What does a verified report cost?', depth: 'deep', harness: { type: 'massively_parallel' } };
  const PHASE: RunEventPayload = { type: 'run.phase', phase: 'writing' };

  /** A service on an adapter, with identifiers and a clock that the test controls. */
  function serviceOn(store: RunStore, identity: Partial<RunIdentity> = {}) {
    return createResearchService({
      store,
      configuration: POLICY,
      identity: { newRunId: () => nextId('run_service_'), now: () => AT, ...identity },
    });
  }

  /** The input of `recordEvidence` for a batch. The identifier of the batch is the key of its task. */
  const recordOf = ({ id: taskKey, branchId, sources, passages, candidates }: EvidenceBatch): RecordEvidenceInput => ({
    taskKey,
    branchId,
    sources: [...sources],
    passages: [...passages],
    candidates: [...candidates],
  });

  /** A store in which one statement fails with `error`, in each transaction. The other statements work. */
  function failing(store: RunStore, statement: 'events.append' | 'evidence.saveCaptures', error: Error): RunStore {
    const fail = async (): Promise<never> => {
      throw error;
    };
    const groups = statement === 'events.append' ? { events: { ...store.events, append: fail } } : { evidence: { ...store.evidence, saveCaptures: fail } };
    return {
      ...store,
      ...groups,
      transaction: (work) => store.transaction((tx) => work(failing(tx, statement, error))),
      forOwner: (ownerId) => failing(store.forOwner(ownerId), statement, error),
    };
  }

  /** The typed error with which a use case refuses. */
  async function refusal(run: () => Promise<unknown>): Promise<ServiceError> {
    const error = await failureOf(run);
    if (!(error instanceof ServiceError)) throw new Error(`The use case failed with "${error.message}", not with a ServiceError.`);
    return error;
  }

  /** The run after a rule of the lifecycle. The rule must succeed. */
  function applied(result: RunTransitionResult): ResearchRun {
    if (!result.success) throw new Error(result.error.message);
    return result.run;
  }

  it('makes a run once for each idempotency key of one owner, and the snapshot has the effective request', async () => {
    const service = serviceOn(PostgresRunStore.open(pool));
    const input: CreateRunInput = { topic: '  What changed in inference pricing?  ', depth: 'deep', harness: { type: 'massively_parallel', maxCostUsd: 0.5 }, idempotencyKey: 'key-service-create' };
    const created = await service.createRun(CLIENT, input);
    // The admission removed the whitespace of the topic and applied each default.
    expect(created).toMatchObject({
      status: 'queued',
      topic: 'What changed in inference pricing?',
      depth: 'deep',
      optimizeFor: 'balanced',
      harness: { type: 'massively_parallel', reportWriterMode: 'default', maxCostUsd: 0.5 },
      limits: { maxBranches: 64, maxSearchRequests: 100, maxCostUsd: 0.5 },
      createdAt: AT,
      updatedAt: AT,
      eventWatermark: 0,
      findings: [],
    });
    const stored = await fresh.runs.find(created.id);
    expect(stored?.idempotencyKey).toBe('key-service-create');
    // The hash covers the effective request.
    expect(stored?.requestHash).toBe(requestHashOf({ topic: created.topic, depth: created.depth, optimizeFor: created.optimizeFor, harness: created.harness }));
    // The same request with another identifier gives the run of the first request.
    expect(await service.createRun(CLIENT, input)).toEqual({ ...created, timings: { queued: expect.any(Number) } });
    expect((await refusal(() => service.createRun(CLIENT, { ...input, topic: 'Another question.' }))).code).toBe('idempotency_conflict');
    expect(await fresh.runs.find(created.id)).toEqual(stored);
    // Requests with the same key that start at the same time make one run.
    const key = 'key-service-race';
    const concurrent = await Promise.all(Array.from({ length: 6 }, () => service.createRun(CLIENT, { ...REQUEST, idempotencyKey: key })));
    expect(new Set(concurrent.map((run) => run.id)).size).toBe(1);
    const rows = await pool.query<{ count: number }>('select count(*)::int as count from research_runs where owner_id = $1 and idempotency_key = $2', [CLIENT, key]);
    expect(rows.rows[0]?.count).toBe(1);
    // The same key is free for another owner.
    const other = await service.createRun('owner_bob', input);
    expect([other.id === created.id, other.topic]).toEqual([false, created.topic]);
  });

  it('a new run whose snapshot its schema refuses leaves no row of the run, of its key or of its first task', async () => {
    // The cause is a ceiling of the deployment above the range of the integers of the contract: the admission accepts
    // the limit, and the schema of the snapshot refuses it. The service validates the snapshot before the commit.
    const UNSAFE: RunPolicy = { ...POLICY, ceilings: { fast: { maxWallClockMs: 2 ** 53 } } };
    const dispatched: StoredTask[] = [];
    const scheduling: RunScheduling = {
      firstTask: (run) => ({ runId: run.id, taskType: 'research.run', taskKey: `coord:${run.id}:1`, attempt: 1, input: { note: 'The first round.' } }),
      dispatch: async (task) => {
        dispatched.push(task);
      },
    };
    const cases: [name: string, suffix: string, options: { scheduling?: RunScheduling }][] = [
      ['without scheduling', 'alone', {}],
      ['with scheduling', 'task', { scheduling }],
    ];
    for (const [name, suffix, options] of cases) {
      let refusedId = '';
      const store = PostgresRunStore.open(pool);
      const service = createResearchService({
        store,
        configuration: UNSAFE,
        identity: {
          newRunId: () => (refusedId = nextId('run_service_')),
          now: () => AT,
        },
        ...options,
      });
      const input: CreateRunInput = { ...REQUEST, depth: 'quick', idempotencyKey: `key-service-refused-${suffix}` };
      const error = await refusal(() => service.createRun(CLIENT, input));
      expect([error.code, error.issues], name).toEqual(['internal_error', [expect.objectContaining({ path: 'limits.maxWallClockMs', reason: 'too_big' })]]);
      // A connection outside the transaction of the service sees no run, no row for the key and no task.
      expect(refusedId, name).toMatch(/^run_service_\d+$/);
      const runs = await fresh.query('select id from research_runs where idempotency_key = $1', [input.idempotencyKey]);
      expect([runs.rows.length, await rowCount('research_run_tasks', refusedId), dispatched.length], name).toEqual([0, 0, 0]);
      // The key made no run. A deployment with valid ceilings makes a new run with that key on the same store.
      const madeId = `run_service_made_${suffix}`;
      const made = await serviceOn(store, { newRunId: () => madeId }).createRun(CLIENT, input);
      expect([made.id, made.status], name).toEqual([madeId, 'queued']);
    }
  });

  it('the store of one owner refuses each read and each write of a run of another owner', async () => {
    const port = PostgresRunStore.open(pool);
    const service = serviceOn(port);
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-owned' });
    await service.advanceRun(id, { to: 'researching' });
    await service.setPlan(id, { plan: planOf(REQUEST.topic) });
    const batch = sampleBatch(id, 'b1:1', 'b1');
    await service.recordEvidence(id, recordOf(batch));
    // Each use case of a client.
    const uses: [name: string, work: () => Promise<unknown>][] = [
      ['getRun', () => service.getRun(INTRUDER, id)],
      ['listSources', () => service.listSources(INTRUDER, id)],
      ['listEvents', () => service.listEvents(INTRUDER, id)],
      ['getReport', () => service.getReport(INTRUDER, id)],
      ['finalizeRun', () => service.finalizeRun(INTRUDER, id)],
      ['cancelRun', () => service.cancelRun(INTRUDER, id)],
      ['deleteRun', () => service.deleteRun(INTRUDER, id)],
    ];
    for (const [name, work] of uses) expect((await refusal(work)).code, name).toBe('not_found');
    expect(await service.listRuns(INTRUDER)).toEqual({ runs: [], nextCursor: null });
    // Each statement of the port.
    const intruder = port.forOwner(INTRUDER);
    const ledger = await loadedLedger(id);
    const statements: [name: string, work: () => Promise<unknown>][] = [
      ['lock', () => intruder.runs.lock(id)],
      ['sealIntake', () => intruder.runs.sealIntake(id, { source: 'deterministic_filter', intent: 'lookup', complexity: 'simple', route: 'search_fast', initialBranches: 4, followUpTasks: 1 })],
      ['update', () => intruder.runs.update(id, cancelRun)],
      ['delete', () => intruder.runs.delete(id)],
      ['append', () => intruder.events.append(id, [PHASE], { at: AT })],
      ['loadLedger', () => intruder.evidence.loadLedger(id)],
      ['saveLedger', () => intruder.evidence.saveLedger(ledger)],
      ['saveCaptures', () => intruder.evidence.saveCaptures(id, batch.sources)],
      ['saveReport', () => intruder.reports.saveReport(reportOf(id, 1))],
    ];
    for (const [name, work] of statements) expect((await refused(work)).code, name).toBe('not_found');
    // The reads of another owner see no record. The run is as its owner left it.
    expect([
      await intruder.runs.find(id),
      await intruder.runs.list({ limit: 10 }),
      await intruder.events.listAfter(id, 0, 10),
      await intruder.evidence.listSources(id),
      await intruder.evidence.findContent(id, 's1'),
      await intruder.reports.findLatestReport(id),
    ]).toEqual([null, { runs: [], nextBefore: null }, [], [], null, null]);
    expect((await fresh.runs.find(id))?.run.status).toBe('researching');
    expect(await fresh.evidence.loadLedger(id)).toEqual(ledger);
    expect(await fresh.events.listAfter(id, 0, 10)).toHaveLength(1);
    expect(await rowCount('source_contents', id)).toBe(1);
    expect(await service.listSources(CLIENT, id)).toMatchObject([{ id: 's1', url: ONE.url }]);
  });

  it('a page of the list has the cards and the watermark of each run, and it agrees with getRun', async () => {
    // An owner of its own: the list has the runs of the earlier tests of one owner also.
    const PAGE_OWNER = 'owner_page';
    let clock = AT;
    const service = serviceOn(PostgresRunStore.open(pool), { now: () => clock });
    const first = await service.createRun(PAGE_OWNER, { ...REQUEST, idempotencyKey: 'key-service-page-1' });
    clock = '2026-11-27T12:38:00.000Z';
    const second = await service.createRun(PAGE_OWNER, { ...REQUEST, idempotencyKey: 'key-service-page-2' });
    await service.createRun('owner_bob', { ...REQUEST, idempotencyKey: 'key-service-page-3' });
    await service.advanceRun(first.id, { to: 'researching' });
    await service.setPlan(first.id, { plan: planOf(REQUEST.topic) });
    await service.recordEvidence(first.id, recordOf(sampleBatch(first.id, 'b1:1', 'b1')));
    const result = await service.consolidateEvidence(first.id);
    expect(result.events.length).toBeGreaterThan(0);
    const page = await service.listRuns(PAGE_OWNER);
    expect(page.runs.map((run) => run.id)).toEqual([second.id, first.id]);
    expect(page.nextCursor).toBeNull();
    // The page has the runs of the owner only. `run.started` and then one event for each card.
    expect(page.runs[0]?.findings).toEqual([]);
    expect(page.runs[1]?.findings).toEqual([...result.ledger.cards]);
    expect(page.runs.map((run) => run.eventWatermark)).toEqual([0, 1 + result.events.length]);
    for (const run of page.runs) expect(await service.getRun(PAGE_OWNER, run.id)).toEqual({ ...run, timings: expect.any(Object) });
    // A repeated request returns the run as it is now, with its cards.
    expect(await service.createRun(PAGE_OWNER, { ...REQUEST, idempotencyKey: 'key-service-page-1' })).toEqual({
      ...page.runs[1]!, timings: expect.any(Object),
    });
    // A page ends where the next page starts.
    const head = await service.listRuns(PAGE_OWNER, { limit: 1 });
    expect([head.runs.map((run) => run.id), head.nextCursor]).toEqual([[second.id], { createdAt: '2026-11-27T12:38:00.000Z', id: second.id }]);
    const tail = await service.listRuns(PAGE_OWNER, { limit: 1, cursor: head.nextCursor ?? undefined });
    expect([tail.runs.map((run) => run.id), tail.nextCursor]).toEqual([[first.id], null]);
  });

  it('snapshots read progress at the watermark and keep coverage, usage and timings after completion', async () => {
    const owner = 'owner_snapshot_details';
    const service = serviceOn(PostgresRunStore.open(pool), { now: () => new Date().toISOString() });
    const { id } = await service.createRun(owner, { ...REQUEST, idempotencyKey: 'snapshot-details' });
    const empty = await service.createRun(owner, { ...REQUEST, idempotencyKey: 'snapshot-empty' });
    expect(empty).not.toHaveProperty('phase');
    expect(empty.stats).toEqual({ activeBranches: 0, sourcesExamined: 0, findings: 0 });
    // A run that did not start has no deadline.
    expect(empty.deadlineAt).toBeNull();
    await service.advanceRun(id, { to: 'researching' });
    await service.setPlan(id, { plan: planOf(REQUEST.topic, [['q1', 1], ['q2', 1], ['q3', 1]]) });
    expect((await service.getRun(owner, id)).coverage).toEqual({ requiredQuestions: 3, covered: 0, partial: 0, missing: 3 });
    const batch = sampleBatch(id, 'snapshot-batch', 'b1');
    await service.recordEvidence(id, recordOf(batch));
    const { ledger } = await service.consolidateEvidence(id);
    await system.evidence.saveLedger({
      ...ledger,
      coverage: ledger.coverage.map((entry) => entry.requiredQuestionId === 'q2' ? { ...entry, state: 'partial' } : entry),
    });
    const stats = { activeBranches: 1, sourcesExamined: 3, findings: 2 };
    await service.publishEvents(id, [
      { type: 'run.phase', phase: 'discovering' },
      { type: 'run.stats', activeBranches: 2, sourcesExamined: 1, findings: 0 },
      { type: 'run.phase', phase: 'investigating' },
      { type: 'run.stats', ...stats },
      { type: 'finding.removed', findingId: 'other', version: 1 },
    ]);
    const settled = await system.providerAttempts.startAttempt({ ...START, runId: id });
    await system.providerAttempts.finishAttempt(settled.id, DONE);
    await system.providerAttempts.startAttempt({ ...START, runId: id, reservationId: 'pending-snapshot' });
    await service.stopResearch(id, { reason: 'sufficient' });
    await service.advanceRun(id, { to: 'verifying' });
    await service.advanceRun(id, { to: 'completed' });
    const stored = (await system.runs.find(id))!;
    const { researching, synthesizing, verifying } = stored.stageStarts;
    const snapshot = await service.getRun(owner, id);
    expect(snapshot).toMatchObject({
      phase: 'investigating', stats, stopReason: 'sufficient',
      timings: {
        queued: researching! - Date.parse(stored.createdAt),
        researching: synthesizing! - researching!,
        synthesizing: verifying! - synthesizing!,
        verifying: Date.parse(stored.updatedAt) - verifying!,
      },
      coverage: {
        requiredQuestions: 3, covered: 1, partial: 1, missing: 1,
      },
      usage: {
        inputTokens: 12, outputTokens: 30, cacheReadTokens: 3,
        reportedCostUsd: 0.00018, estimatedCostUsd: 0.00018, pendingReservationCostUsd: 0.00025,
        sources: new Set(ledger.sources.map(({ canonicalUrl }) => canonicalUrl)).size,
        models: { 'model-1': { inputTokens: 12, outputTokens: 30, cacheReadTokens: 3 } },
      },
    });
    // The deadline is the wall clock of the run from its creation. It stays after a terminal status.
    const deadlineAt = new Date(Date.parse(snapshot.createdAt) + snapshot.limits.maxWallClockMs).toISOString();
    expect([snapshot.deadlineAt, snapshot.limits.maxWallClockMs]).toEqual([deadlineAt, 120_000]);
    for (const [index, event] of [PHASE, { type: 'run.stats', activeBranches: 9, sourcesExamined: 9, findings: 9 }].entries()) {
      await pool.query('insert into research_run_events (run_id, owner_id, seq, payload, created_at) values ($1, $2, $3, $4, now())',
        [id, owner, snapshot.eventWatermark + index + 1, JSON.stringify(event)]);
    }
    expect(await service.getRun(owner, id)).toEqual(snapshot);
    const page = await service.listRuns(owner);
    expect(page.runs.find((run) => run.id === id)).toEqual(snapshot);
    expect(page.runs.find((run) => run.id === empty.id)?.phase).toBeUndefined();
  });

  /** A pool that keeps the text of each statement that runs on its connections. */
  function countingPool(url: string): { pool: Pool; texts: string[] } {
    const texts: string[] = [];
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    // The pool tells its listeners of each connection one time. A statement of the pool and a statement of a
    // transaction both run on a connection.
    pool.on('connect', (client: InstanceType<typeof pg.Client>) => {
      const query = client.query.bind(client);
      Object.assign(client, {
        query: (...args: unknown[]) => {
          const [first] = args;
          texts.push(typeof first === 'string' ? first : String((first as { text?: string } | undefined)?.text));
          return (query as (...queryArgs: unknown[]) => unknown)(...args);
        },
      });
    });
    return { pool, texts };
  }

  it('a page reads the progress, the coverage, the usage and the cards of each of its runs in one statement', async () => {
    const owner = 'owner_view_statements';
    const counted = countingPool(database.url);
    try {
      const service = serviceOn(PostgresRunStore.open(counted.pool));
      const ids: string[] = [];
      for (const key of ['plain', 'cards', 'events']) {
        const { id } = await service.createRun(owner, { ...REQUEST, idempotencyKey: `key-view-statements-${key}` });
        ids.push(id);
        await service.advanceRun(id, { to: 'researching' });
      }
      await service.setPlan(ids[1]!, { plan: planOf(REQUEST.topic, [['q1', 1], ['q2', 1], ['q3', 1]]) });
      await service.recordEvidence(ids[1]!, recordOf(sampleBatch(ids[1]!)));
      // A second capture of the first page, at another address and with other content. It is a source of its own, and
      // the usage of the run counts the page one time.
      const changed = 'The board changed the toll on Tuesday.';
      await service.recordEvidence(ids[1]!, recordOf(batchOf(
        ids[1]!, 'snapshot-again', 'b1',
        [{ id: 's1-again', url: 'https://one.example.org/toll?utm_medium=mail', canonicalUrl: ONE.url, content: `${CONTENT} ${changed}`, hash: 'hash-of-the-other-capture' }],
        [{ key: 'p9', source: 's1-again', text: changed }],
        [{ text: changed, evidence: [on('p9', 'supports')] }],
      )));
      await service.consolidateEvidence(ids[1]!);
      await service.publishEvents(ids[2]!, [PHASE, { type: 'run.stats', activeBranches: 2, sourcesExamined: 1, findings: 4 }]);
      const settled = await system.providerAttempts.startAttempt({ ...START, runId: ids[2]! });
      await system.providerAttempts.finishAttempt(settled.id, DONE);

      const statementsOf = async (read: () => Promise<unknown>): Promise<string[]> => {
        counted.texts.length = 0;
        await read();
        return [...counted.texts];
      };
      // One statement reads the rows of the page and the details of its three runs. The read of one run is one statement
      // of the same form. Each statement reads the row of the run with the details of its view, so it needs no
      // transaction and no statement for each run.
      const page = await statementsOf(() => service.listRuns(owner, { limit: 3 }));
      const one = await statementsOf(() => service.getRun(owner, ids[2]!));
      expect([page.length, one.length]).toEqual([1, 1]);
      for (const text of [page[0]!, one[0]!]) {
        expect(text).toMatch(/^select r\.id, r\.owner_id, r\.status, r\.topic, r\.mode/);
        // The last phase and the last stats are at or below the watermark of the row that the statement reads.
        expect(text.match(/seq <= r\.event_seq/g)).toHaveLength(2);
        for (const table of ['research_run_events', 'evidence_ledgers', 'source_snapshots', 'provider_attempts', 'finding_cards']) {
          expect(text).toContain(table);
        }
      }
      expect(page[0]).toContain('order by r.created_at desc, r.id desc');
      // The statement reads one run more than the page.
      expect(page[0]).toContain('limit $4');
      // The page has the details of each run, also those of the read of one run.
      const runs = await service.listRuns(owner, { limit: 3 });
      expect(runs.runs.map((run) => run.id)).toEqual([ids[2], ids[1], ids[0]]);
      for (const run of runs.runs) expect(await service.getRun(owner, run.id)).toEqual({ ...run, timings: expect.any(Object) });
      expect(runs.runs.map((run) => [run.phase, run.stats.findings, run.coverage.covered, run.usage.inputTokens, run.usage.sources, run.findings.length])).toEqual([
        ['writing', 4, 0, 12, 0, 0],
        [undefined, 0, 1, 0, 1, 3],
        [undefined, 0, 0, 0, 0, 0],
      ]);
    } finally {
      await counted.pool.end();
    }
  });

  it('the run alone reads one statement; the run under the lock of its row takes the lock, then reads its view', async () => {
    const owner = 'owner_head_statements';
    const counted = countingPool(database.url);
    try {
      const store = PostgresRunStore.open(counted.pool);
      const service = serviceOn(store);
      const { id } = await service.createRun(owner, { ...REQUEST, idempotencyKey: 'key-head-statements' });
      await service.advanceRun(id, { to: 'researching' });
      await service.publishEvents(id, [PHASE, { type: 'run.stats', activeBranches: 1, sourcesExamined: 1, findings: 1 }]);
      const statementsOf = async (read: () => Promise<unknown>): Promise<string[]> => {
        counted.texts.length = 0;
        await read();
        return [...counted.texts];
      };
      // The run alone is one statement on the row of the run. It reads no table of the details of a view.
      const head = await statementsOf(() => store.runs.head(id));
      expect(head).toHaveLength(1);
      expect(head[0]).toContain('from research_runs r where r.id = $2 and');
      for (const table of ['research_run_events', 'evidence_ledgers', 'source_snapshots', 'provider_attempts', 'finding_cards']) {
        expect(head[0]).not.toContain(table);
      }
      // The run under the lock of its row takes the lock in one statement and reads the details of its view in the next
      // one, in the transaction of the caller. The read starts after the lock is held, so it has the changes that the
      // holder before it committed.
      const locked = await statementsOf(() => store.transaction((tx) => tx.runs.lock(id)));
      expect([locked.length, locked[0], locked[3]]).toEqual([4, 'begin', 'commit']);
      expect(locked[1]).toContain(' for no key update');
      for (const table of ['research_run_events', 'evidence_ledgers', 'finding_cards']) expect(locked[2]).toContain(table);

      // The run alone has the run of the view and the start of its synthesis, also after the run left the stage. The view
      // has no start of the synthesis: a reader that needs it reads the head.
      const view = (await store.runs.find(id))!;
      expect(await store.runs.head(id)).toEqual({ run: view.run });
      expect(Object.keys(view)).not.toContain('synthesisStartedAt');
      await service.stopResearch(id, { reason: 'sufficient' });
      const synthesizing = (await store.runs.find(id))!;
      expect(synthesizing.run.status).toBe('synthesizing');
      expect(await store.runs.head(id)).toEqual({ run: synthesizing.run, synthesisStartedAt: Date.parse(synthesizing.updatedAt) });
      expect(Object.keys(synthesizing)).not.toContain('synthesisStartedAt');
      expect(await store.runs.head('run_nobody_made')).toBeNull();
      expect(await store.forOwner('owner_someone_else').runs.head(id)).toBeNull();
    } finally {
      await counted.pool.end();
    }
  });

  it('the view of the lock of a run has the details that the holder of the lock committed', async () => {
    const owner = 'owner_lock_after_wait';
    const store = PostgresRunStore.open(pool);
    const service = serviceOn(store);
    const { id } = await service.createRun(owner, { ...REQUEST, idempotencyKey: 'key-lock-after-wait' });
    await service.publishEvents(id, [PHASE]);
    // A transaction holds the lock of the row of the run. It changes the phase, and it ends when the other read waits.
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let took = (): void => undefined;
    const locked = new Promise<void>((resolve) => {
      took = resolve;
    });
    const holding = store.transaction(async (tx) => {
      await tx.runs.lock(id);
      await tx.events.append(id, [{ type: 'run.phase', phase: 'checking' }], { at: AT });
      took();
      await gate;
    });
    let waiting: Promise<RunView> | undefined;
    try {
      // The read starts after the holder has its lock and its event. Two requests of the lock that start together reach
      // the server in no fixed order, so the read can be the first: then nothing waits.
      await Promise.race([locked, holding]);
      waiting = store.transaction((tx) => tx.runs.lock(id));
      // The read waits for the transaction of the holder: it has a lock of a transaction that it does not hold.
      const limit = Date.now() + 10_000;
      for (;;) {
        const { rows: [{ waiting: count }] } = await pool.query<{ waiting: number }>(
          "select count(*)::int as waiting from pg_locks where locktype = 'transactionid' and not granted");
        if (count >= 1) break;
        if (Date.now() > limit) throw new Error('The read did not wait for the lock of the row.');
        await Bun.sleep(20);
      }
      open();
      await holding;
      const view = await waiting;
      // The read has the phase that the holder published before it released the lock.
      expect(view.phase).toBe('checking');
      expect(view.eventWatermark).toBe(2);
    } finally {
      open();
      await holding.catch(() => undefined);
      await waiting?.catch(() => undefined);
    }
  });

  it('a run in a stage without a stored start time starts that stage at its last change', async () => {
    // The store keeps the start of each stage since the migration `0004`. A run in a stage from before has no start.
    const service = serviceOn(PostgresRunStore.open(pool));
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-legacy-stages' });
    await service.advanceRun(id, { to: 'researching' });
    await pool.query("update research_runs set stage_starts = '{}' where id = $1", [id]);
    const stored = (await fresh.runs.find(id))!;
    expect(stored.stageStarts).toEqual({});
    const researching = await service.getRun(CLIENT, id);
    // The stage in course starts at the last change of the run, and it follows the clock of the run.
    expect(researching.timings.queued).toBe(Date.parse(stored.updatedAt) - Date.parse(stored.createdAt));
    await Bun.sleep(25);
    const later = await service.getRun(CLIENT, id);
    expect(later.timings.researching! - researching.timings.researching!).toBeGreaterThanOrEqual(20);
    // A run in `synthesizing` without a stored start starts its synthesis at its last change. The head states that time.
    await service.stopResearch(id, { reason: 'sufficient' });
    await pool.query("update research_runs set stage_starts = '{}' where id = $1", [id]);
    const synthesizing = await service.getRun(CLIENT, id);
    expect(synthesizing.status).toBe('synthesizing');
    expect(synthesizing.timings.synthesizing).toBeGreaterThanOrEqual(0);
    const after = (await fresh.runs.find(id))!;
    expect(await PostgresRunStore.open(pool).runs.head(id)).toEqual({ run: after.run, synthesisStartedAt: Date.parse(after.updatedAt) });
    // After a terminal status, no stage is in course. The view gives the time of the stages that the store knows: a
    // change to a terminal status keeps no start.
    const cancelled = await service.cancelRun(CLIENT, id);
    expect(cancelled.timings).toEqual({ queued: Date.parse(cancelled.updatedAt) - Date.parse(stored.createdAt) });
    expect((await fresh.runs.find(id))?.stageStarts).toEqual({});
  });

  it('the head of a run in `verifying` states the time of the synthesis, and not the time of the verification', async () => {
    const store = PostgresRunStore.open(pool);
    const service = serviceOn(store);
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-head-verifying' });
    await service.advanceRun(id, { to: 'researching' });
    const synthesizing = await service.stopResearch(id, { reason: 'sufficient' });
    expect(synthesizing.status).toBe('synthesizing');
    const started = (await fresh.runs.find(id))!.stageStarts.synthesizing as number;
    expect(await store.runs.head(id)).toEqual({ run: (await fresh.runs.find(id))!.run, synthesisStartedAt: started });
    const verifying = await service.advanceRun(id, { to: 'verifying' });
    expect(verifying.status).toBe('verifying');
    // The store states a start of the verification that differs from the start of the synthesis: the read then does not
    // depend on the clock.
    await pool.query("update research_runs set stage_starts = stage_starts || jsonb_build_object('verifying', $2::bigint) where id = $1", [id, started + 7_000]);
    const stored = (await fresh.runs.find(id))!;
    expect([stored.stageStarts.synthesizing, stored.stageStarts.verifying]).toEqual([started, started + 7_000]);
    // The head keeps the time of the synthesis. The worker reads it for the deadline of the verification.
    expect(await store.runs.head(id)).toEqual({ run: stored.run, synthesisStartedAt: started });
    expect((await service.loadRun(id)).synthesisStartedAt).toBe(started);
  });

  it('the stage in course follows the clock, and it ends at the last change of the run', async () => {
    const service = serviceOn(PostgresRunStore.open(pool), { now: () => new Date().toISOString() });
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-stage-clock' });
    await service.advanceRun(id, { to: 'researching' });
    const first = await service.getRun(CLIENT, id);
    await Bun.sleep(25);
    const second = await service.getRun(CLIENT, id);
    // No change was made to the run. The stage in course grows with the clock that the read of the view states.
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(second.timings.queued).toBe(first.timings.queued);
    expect(second.timings.researching! - first.timings.researching!).toBeGreaterThanOrEqual(20);
    // After a terminal status, the stage ends at the last change of the run. Two reads give the same time.
    const cancelled = await service.cancelRun(CLIENT, id);
    await Bun.sleep(25);
    expect(await service.getRun(CLIENT, id)).toEqual(cancelled);
    expect(cancelled.timings).toEqual({
      queued: first.timings.queued,
      researching: Date.parse(cancelled.updatedAt) - Date.parse(first.createdAt) - first.timings.queued!,
    });
  });

  it('the store measures the time of a run on its own clock, and it writes that time on the clock of the service that made the run', async () => {
    // The service and the database can read different clocks. One service is 60 seconds behind the database, and one is 60 seconds ahead.
    const MINUTE = 60_000;
    const serviceAt = (offset: number) => serviceOn(PostgresRunStore.open(pool), { now: () => new Date(Date.now() + offset).toISOString() });
    for (const [name, service] of [['behind', serviceAt(-MINUTE)], ['ahead', serviceAt(MINUTE)]] as const) {
      const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: `key-service-clock-${name}` });
      await Bun.sleep(100);
      // A run in the queue shows the time of the store. The minute between the two clocks is not in it.
      const { timings } = await service.getRun(CLIENT, id);
      expect(timings.queued, `${name}, in the queue`).toBeGreaterThanOrEqual(50);
      expect(timings.queued!, `${name}, in the queue`).toBeLessThan(MINUTE);
      // The store writes the start of the research on the clock of the service, 100 milliseconds at the least after the creation.
      await service.advanceRun(id, { to: 'researching' });
      const stored = (await fresh.runs.find(id))!;
      const waited = stored.stageStarts.researching! - Date.parse(stored.createdAt);
      expect(waited, `${name}, after the start`).toBeGreaterThanOrEqual(50);
      expect(waited, `${name}, after the start`).toBeLessThan(MINUTE);
      expect(Date.parse(stored.updatedAt) - Date.parse(stored.createdAt), `${name}, after the start`).toBe(waited);
      // The store keeps the time of the receipt of the run on its own clock. That time is one minute from the time of the service.
      const skew = Math.abs(Date.parse(stored.createdAt) - Date.parse(stored.receivedAt));
      expect(Math.abs(skew - MINUTE), name).toBeLessThan(5_000);
    }
  });

  it('the time of a run does not depend on the zone of the session', async () => {
    // A session has the zone of the server. The zone `Europe/Zagreb` changes its hour in March and in October, so it
    // changed it one time in the last 120 days. An interval and a timestamp give a time one hour away then.
    const zoned = new pg.Pool({ connectionString: database.url });
    zoned.on('connect', (client) => void client.query("set timezone = 'Europe/Zagreb'"));
    try {
      const service = serviceOn(PostgresRunStore.open(zoned), { now: () => new Date().toISOString() });
      const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-zone' });
      // The store received the run 120 days ago. The epochs set that instant, because the days of an interval follow the calendar of the zone.
      const DAYS = 120 * 86_400_000;
      await zoned.query('update research_runs set received_at = to_timestamp(extract(epoch from received_at) - 120 * 86400) where id = $1', [id]);
      const inQueue = (await service.getRun(CLIENT, id)).timings;
      await service.advanceRun(id, { to: 'researching' });
      const started = (await service.getRun(CLIENT, id)).timings;
      // The hour that the zone lost or won is in neither time: in the queue and after the start of the research.
      for (const queued of [inQueue.queued, started.queued]) {
        expect(queued).toBeGreaterThanOrEqual(DAYS);
        expect(queued!).toBeLessThan(DAYS + 60_000);
      }
    } finally {
      await zoned.end();
    }
  });

  it('the status of a run and the event of the change commit in one transaction', async () => {
    const port = PostgresRunStore.open(pool);
    const service = serviceOn(port);
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-lifecycle' });
    expect((await service.advanceRun(id, { to: 'researching' })).status).toBe('researching');
    expect(await service.getRun(CLIENT, id)).toMatchObject({ status: 'researching', eventWatermark: 1 });
    expect(await service.listEvents(CLIENT, id)).toEqual([{ type: 'run.started', runId: id, seq: 1, createdAt: AT, startedAt: AT }]);
    // The append of the event fails after the store wrote the status. The transaction changes nothing.
    const broken = new Error('The statement of the event failed.');
    expect(await failureOf(() => serviceOn(failing(port, 'events.append', broken)).cancelRun(CLIENT, id))).toBe(broken);
    expect((await fresh.runs.find(id))?.run.status).toBe('researching');
    expect(await fresh.events.listAfter(id, 0, 10)).toHaveLength(1);
    // The cancel writes the status and its event. A repeated cancel changes nothing.
    const cancelled = await service.cancelRun(CLIENT, id);
    expect(cancelled).toMatchObject({ status: 'cancelled', eventWatermark: 2 });
    expect(await service.listEvents(CLIENT, id, { afterSeq: 1 })).toMatchObject([{ type: 'run.terminal', status: 'cancelled', seq: 2 }]);
    expect(await service.cancelRun(CLIENT, id)).toEqual(cancelled);
    // No event follows `run.terminal`, and a late batch writes nothing.
    const late: [name: string, work: () => Promise<unknown>][] = [
      ['recordEvidence', () => service.recordEvidence(id, recordOf(sampleBatch(id, 'b1:1', 'b1')))],
      ['publishEvents', () => service.publishEvents(id, [PHASE])],
    ];
    for (const [name, work] of late) expect((await refusal(work)).code, name).toBe('run_terminal');
    expect(await fresh.events.listAfter(id, 0, 10)).toHaveLength(2);
    expect(await fresh.evidence.loadLedger(id)).toBeNull();
  });

  it('the finalize action stops the research of a run in research, and the dossier then freezes with that reason', async () => {
    const service = serviceOn(PostgresRunStore.open(pool));
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-finalize' });
    await service.advanceRun(id, { to: 'researching' });
    await service.setPlan(id, { plan: planOf(REQUEST.topic) });
    await service.recordEvidence(id, recordOf(sampleBatch(id, 'b1:1', 'b1')));
    const committed = await service.consolidateEvidence(id);
    const finalized = await service.finalizeRun(CLIENT, id);
    // The committed evidence stays, and the action publishes no event.
    expect(finalized).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize', eventWatermark: 1 + committed.events.length, findings: [...committed.ledger.cards] });
    expect((await fresh.runs.find(id))?.run.finalizeRequested).toBe(true);
    expect(await service.finalizeRun(CLIENT, id)).toEqual({
      ...finalized, timings: { ...finalized.timings, synthesizing: expect.any(Number) },
    });
    const frozen = await service.freezeDossier(id, { stopReason: 'user_finalize' });
    expect(frozen.dossier).toMatchObject({ stopReason: 'user_finalize', claims: [{ text: TOLL }, { text: REVENUE }] });
    expect((await loadedLedger(id)).dossier).toEqual(frozen.dossier);
  });

  it('the ledger, the captures and the card events commit in one transaction', async () => {
    const port = PostgresRunStore.open(pool);
    const service = serviceOn(port);
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-evidence' });
    await service.advanceRun(id, { to: 'researching' });
    await service.setPlan(id, { plan: planOf(REQUEST.topic) });
    const batch = sampleBatch(id, 'b1:1', 'b1');
    // The plan is in the ledger. The capture of the content fails after the store wrote the batch: the ledger of the
    // plan stays, and the batch is not recorded.
    const planned = await loadedLedger(id);
    expect([planned.plan?.question, planned.sources.length]).toEqual([REQUEST.topic, 0]);
    const broken = new Error('The statement of the captures failed.');
    expect(await failureOf(() => serviceOn(failing(port, 'evidence.saveCaptures', broken)).recordEvidence(id, recordOf(batch)))).toBe(broken);
    expect(await fresh.evidence.loadLedger(id)).toEqual(planned);
    expect(await rowCount('evidence_batches', id)).toBe(0);
    expect(await port.evidence.findContent(id, 's1')).toBeNull();
    // The batch is recorded with the captured content.
    expect(await service.recordEvidence(id, recordOf(batch))).toEqual({ outcome: 'applied', accepted: { sources: 1, passages: 2, candidates: 2 }, rejected: [] });
    expect([await rowCount('evidence_batches', id), await rowCount('source_snapshots', id), await rowCount('source_contents', id)]).toEqual([1, 1, 1]);
    expect(await port.evidence.findContent(id, 's1')).toBe(CONTENT);
    // A second delivery of the task changes nothing.
    expect((await service.recordEvidence(id, recordOf(batch))).outcome).toBe('duplicate');
    expect(await rowCount('evidence_batches', id)).toBe(1);
    // The card events fail after the store wrote the consolidated ledger. The ledger stays pending.
    const lost = new Error('The statement of the card events failed.');
    expect(await failureOf(() => serviceOn(failing(port, 'events.append', lost)).consolidateEvidence(id))).toBe(lost);
    const pending = await loadedLedger(id);
    expect([pending.pending, pending.claims.length, pending.cards.length]).toEqual([true, 0, 0]);
    expect(await fresh.events.listAfter(id, 0, 100)).toHaveLength(1);
    // The consolidation writes the ledger and its card events.
    const result = await service.consolidateEvidence(id);
    expect([result.changed, result.events.length > 0]).toEqual([true, true]);
    const stored = await loadedLedger(id);
    expect([stored.pending, stored.claims.map((claim) => claim.id)]).toEqual([false, ['claim-1', 'claim-2']]);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(1 + result.events.length);
    expect((await service.getRun(CLIENT, id)).findings).toEqual([...stored.cards]);
    // A second consolidation changes nothing.
    expect((await service.consolidateEvidence(id)).changed).toBe(false);
    expect((await fresh.runs.find(id))?.eventWatermark).toBe(1 + result.events.length);
  });

  it('the delete of the run removes each record that belongs to it, and another owner cannot delete it', async () => {
    const port = PostgresRunStore.open(pool);
    const service = serviceOn(port);
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-delete' });
    await service.advanceRun(id, { to: 'researching' });
    await service.setPlan(id, { plan: planOf(REQUEST.topic) });
    await service.recordEvidence(id, recordOf(sampleBatch(id, 'b1:1', 'b1')));
    await service.recordEvidence(id, recordOf(anotherBatch(id, 'b2:1')));
    await service.consolidateEvidence(id);
    await service.freezeDossier(id, { stopReason: 'sufficient' });
    await service.publishEvents(id, [{ type: 'report.started', version: 1 }]);
    await port.reports.saveReport(reportOf(id, 1));
    await system.tasks.admit({ runId: id, taskType: 'research.run', taskKey: 'task-a', input: { step: 1 } });
    const answered = await system.providerAttempts.startAttempt({ ...START, runId: id, reservationId: 'reservation_service' });
    await system.providerAttempts.finishAttempt(answered.id, ANSWERED);
    await port.recordResearchRound(id, 1, Date.now(), [{ kind: 'stop', reason: 'sufficient' }]);
    for (const table of CHILD_TABLES) expect(await rowCount(table, id), table).toBeGreaterThan(0);
    expect(await service.getReport(CLIENT, id)).toMatchObject({ runId: id, version: 1 });
    // Another owner cannot delete the run.
    expect((await refusal(() => service.deleteRun(INTRUDER, id))).code).toBe('not_found');
    expect((await service.listEvents(CLIENT, id)).length).toBeGreaterThan(2);
    await service.deleteRun(CLIENT, id);
    expect(await fresh.runs.find(id)).toBeNull();
    for (const table of CHILD_TABLES) expect(await rowCount(table, id), table).toBe(0);
    expect((await refusal(() => service.getRun(CLIENT, id))).code).toBe('not_found');
    expect((await refusal(() => service.deleteRun(CLIENT, id))).code).toBe('not_found');
    expect((await refusal(() => service.recordEvidence(id, recordOf(sampleBatch(id, 'b1:1', 'b1'))))).code).toBe('not_found');
  });

  it('revise gives the run before and after the change, and it writes nothing when the rule changes nothing', async () => {
    const run = newRun();
    const stored = await storeRun(system, run);
    const id = run.id;
    const started = await system.runs.revise(id, (current) => applied(transition(current, 'researching')));
    expect([started.before.run.status, started.after.run.status, started.after.eventWatermark]).toEqual(['queued', 'researching', 0]);
    expect(started.before.updatedAt).toBe(stored.updatedAt);
    // The change can occur within the same millisecond as creation on the database clock.
    expect(started.after.updatedAt >= started.after.createdAt).toBe(true);
    // The rule reads the run as the store has it under the lock.
    const stopped = await system.runs.revise(id, (current) => applied(stopResearch(current, 'deadline')));
    expect([stopped.before.run.status, stopped.after.run]).toEqual(['researching', { ...run, status: 'synthesizing', stopReason: 'deadline' }]);
    // A rule that changes nothing writes nothing: the time of the last change stays.
    const same = await system.runs.revise(id, (current) => current);
    expect(same).toEqual({ before: stopped.after, after: stopped.after });
    expect(await fresh.runs.find(id)).toEqual(stopped.after);
    // The identity of the run does not change.
    expect((await refused(() => system.runs.revise(id, (current) => ({ ...current, id: nextId('run_other_') })))).code).toBe('invalid');
    expect((await fresh.runs.find(id))?.run.id).toBe(id);
    // A run that the store cannot read or write.
    expect((await refused(() => system.forOwner(INTRUDER).runs.revise(id, cancelRun))).code).toBe('not_found');
    expect((await refused(() => system.runs.revise(nextId('run_missing_'), cancelRun))).code).toBe('not_found');
  });

  it('cardsOf reads the cards of a list of runs in groups of 500', async () => {
    // 501 runs in one statement. Each has its own idempotency key.
    await system.query(
      `insert into research_runs (id, owner_id, status, topic, mode, optimize_for, report_writer_mode, requested_limits,
         configuration, idempotency_key, request_hash, created_at, updated_at)
       select 'run_cards_' || series, $2::varchar, 'queued', $3::varchar, 'deep', 'balanced', 'default', '{}'::jsonb, '{}'::jsonb,
         'key-cards-' || series, 'h', now(), now()
       from generate_series(1, 501) as series
       where $1::text is null`,
      [null, OWNER, 'What does a verified report cost?'],
    );
    try {
      const ids = range(1, 501).map((series) => `run_cards_${series}`);
      // The first run of the second group has the cards.
      const last = 'run_cards_501';
      const result = consolidate(appended(ledgerOf(newRun(OWNER, last)), sampleBatch(last)));
      await save(result.ledger, result.events);
      const cards = await fresh.evidence.cardsOf(ids);
      expect([...cards.keys()]).toEqual([last]);
      expect(cards.get(last)).toEqual([...result.ledger.cards]);
      expect(await fresh.evidence.cardsOf([])).toEqual(new Map());
    } finally {
      await pool.query("delete from research_runs where id like 'run_cards_%'");
    }
  });

  it('the lock of the port stops the writers of one run until the transaction releases it', async () => {
    const holder = PostgresRunStore.open(pool);
    const other = PostgresRunStore.open(pool);
    const { id } = await serviceOn(holder).createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-lock' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reportLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      reportLock = resolve;
    });
    const holding = holder.transaction(async (tx) => {
      // The operations of the evidence take the lock before their first read of the run.
      await tx.runs.lock(id);
      reportLock();
      await gate;
    });
    // The other writer starts after the holder has the lock. Two requests of the lock that start together reach the
    // server in no fixed order, so the other writer can be the first. Then it writes before the holder has the lock.
    // `holding` ends first only when the lock of the holder fails.
    await Promise.race([locked, holding]);
    const waiting = other.runs.update(id, cancelRun);
    let written: 'no' | 'ended' | 'failed' = 'no';
    let failure: unknown;
    void waiting.then(
      () => {
        written = 'ended';
      },
      (error: unknown) => {
        written = 'failed';
        failure = error;
      },
    );
    // TypeScript narrows `written` to its first value in this function, because only the callbacks change it.
    const stateOf = (): typeof written => written;
    try {
      await sleep(250);
      const state = stateOf();
      const how = state === 'failed' ? `It failed with "${String(failure)}".` : 'It ended.';
      expect(state, `The other writer did not wait for the lock of the holder. ${how}`).toBe('no');
      expect((await fresh.runs.find(id))?.run.status).toBe('queued');
    } catch (error) {
      // A failed check must not leave the transaction open: a connection in use stops the pool from ending.
      release();
      await Promise.all([holding, waiting]).catch(() => undefined);
      throw error;
    }
    release();
    await holding;
    expect((await waiting).after.run.status).toBe('cancelled');
    // The lock of another owner refuses.
    expect((await refused(() => holder.forOwner(INTRUDER).transaction((tx) => tx.runs.lock(id)))).code).toBe('not_found');
  });

  it('cardsOf gives the cards of a run in the order of their rank, whatever the order of the rows and the plan', async () => {
    // The helper needs a page with room for the rows that it writes again. With the cards of the other tests, PostgreSQL
    // can put a new version on another page, and the rows then keep the order of the position. An empty table has a page
    // with room. The transaction rolls back at the end, so the cards of the other tests stay.
    try {
      await system.transaction(async (tx) => {
        await tx.query('truncate finding_cards');
        const run = newRun();
        const id = (await storeRun(tx, run)).run.id;
        const result = consolidate(appended(ledgerOf(run), sampleBatch(id)));
        await tx.evidence.saveLedger(result.ledger);
        expect(result.ledger.cards.map((card) => card.rank)).toEqual([1, 2]);
        // The rows of the table are now in the reverse order of the position.
        expect(await rewriteRows(tx, 'finding_cards', id, 'position')).toEqual(['2', '1']);
        expect((await tx.evidence.cardsOf([id, id])).get(id)).toEqual([...result.ledger.cards]);
        // That plan reads the rows through the index on the position. The clause on the position is the rule in a plan
        // that reads the table, where the rows of one run come in the order of the table.
        await tx.query('set local enable_indexscan = off');
        await tx.query('set local enable_bitmapscan = off');
        const plan = await tx.query<{ 'QUERY PLAN': string }>(
          `explain select position from finding_cards where run_id = $1 order by run_id, position`,
          [id],
        );
        expect(plan.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain('Seq Scan on finding_cards');
        expect((await tx.evidence.cardsOf([id])).get(id)).toEqual([...result.ledger.cards]);
        // A store of another owner reads no card of the run.
        expect(await tx.forOwner(INTRUDER).evidence.cardsOf([id])).toEqual(new Map());
        throw ROLLBACK;
      });
    } catch (error) {
      if (error !== ROLLBACK) throw error;
    }
  });

  it('the operation recordVerdicts stores a verdict of each kind with the ledger, a second delivery changes nothing, and the dossier keeps them', async () => {
    const service = serviceOn(PostgresRunStore.open(pool));
    const { id } = await service.createRun(CLIENT, { ...REQUEST, idempotencyKey: 'key-service-verdicts' });
    await service.advanceRun(id, { to: 'researching' });
    await service.setPlan(id, { plan: planOf(REQUEST.topic) });
    await service.recordEvidence(id, recordOf(sampleBatch(id)));
    // The consolidation makes `claim-1` of the toll and `claim-2` of the revenue, with `passage-1` and `passage-2`.
    let expected = (await service.consolidateEvidence(id)).ledger;
    const judgment = (label: Relation | undefined, score: number, rest: Record<string, unknown> = {}): ClaimJudgment => ({
      providerId: 'fixture',
      modelId: 'judge-1',
      calibrationVersion: '1',
      score,
      ...(label === undefined ? {} : { label }),
      source: 'decision_provider',
      ...rest,
    });
    const probabilities = { supports: 0.05, contradicts: 0.05, insufficient: 0.9 };
    const verdicts: VerdictInput[] = [
      // The relation of a passage to a claim, with the distribution that the judge stated.
      { kind: 'relation', claim: normalizeClaimText(REVENUE), passageId: 'passage-2', relation: 'insufficient', judgment: judgment('insufficient', 0.9, { probabilities }) },
      // The comparison of two statements: the two claims stay apart.
      { kind: 'duplicate', claims: [normalizeClaimText(TOLL), normalizeClaimText(REVENUE)], label: 'distinct', judgment: judgment(undefined, 0.9) },
      // The screening of a pivotal claim: the relevance and the correctness apart, and the escalation.
      {
        kind: 'answer',
        claim: normalizeClaimText(TOLL),
        questionId: 'q1',
        relevance: { label: 'yes', score: 0.98 },
        correctness: { label: 'no', score: 0.91 },
        escalation: 'more_retrieval',
        judgment: judgment(undefined, 0.91, { uncertain: false }),
      },
    ];
    const input = {
      taskKey: 'verification:1',
      verdicts: [...verdicts, { kind: 'relation', claim: normalizeClaimText(TOLL), passageId: 'passage-9', relation: 'supports', judgment: judgment('supports', 0.9) }] satisfies VerdictInput[],
    };
    // The ledger refuses a verdict that names no stored passage. It stores the other verdicts.
    const applied = await service.recordVerdicts(id, input);
    expect([applied.outcome, applied.accepted]).toEqual(['applied', 3]);
    expect(applied.rejected).toMatchObject([{ path: 'verdicts[3].passageId', code: 'unknown_passage' }]);
    const recorded = recordVerdicts(expected, { id: input.taskKey, runId: id, verdicts: input.verdicts });
    if (!recorded.success) throw new Error(recorded.error.message);
    expected = recorded.ledger;
    const stored = await loadedLedger(id);
    expect(sameContent(stored, expected)).toBe(true);
    expect(stored.verdicts.map(({ id: verdictId, batchId }) => [verdictId, batchId])).toEqual([
      ['verdict-1', 'verification:1'],
      ['verdict-2', 'verification:1'],
      ['verdict-3', 'verification:1'],
    ]);
    // A second delivery of the task changes nothing.
    expect(await service.recordVerdicts(id, input)).toEqual({ outcome: 'duplicate', accepted: 3, rejected: [] });

    // The consolidation reads the verdicts: the claim of the revenue lost its support, and the unresolved list keeps the screening.
    await service.consolidateEvidence(id);
    expected = consolidate(expected).ledger;
    const consolidated = await loadedLedger(id);
    expect(sameContent(consolidated, expected)).toBe(true);
    expect(consolidated.claims.find((claim) => claim.id === 'claim-2')?.status).not.toBe('supported');
    expect(consolidated.unresolved.map(({ description }) => description)).toEqual([`The evidence does not prove a main finding: "${TOLL}"`]);

    // The frozen dossier keeps the verdicts, and the store refuses a batch after the freeze.
    await service.stopResearch(id, { reason: 'sufficient' });
    await service.freezeDossier(id, { stopReason: 'sufficient' });
    const frozen = freezeDossier(expected, { frozenAt: AT, stopReason: 'sufficient' });
    if (!frozen.success) throw new Error(frozen.error.message);
    const dossier = (await loadedLedger(id)).dossier;
    expect(sameContent(dossier?.verdicts, frozen.ledger.dossier?.verdicts)).toBe(true);
    expect(dossier?.verdicts[0]?.judgment.probabilities).toEqual(probabilities);
    expect((await refusal(() => service.recordVerdicts(id, { taskKey: 'verification:2', verdicts }))).code).toBe('dossier_frozen');
  });
});

describe('the scratch directories of this file', () => {
  test('the file makes each scratch directory with createScratch', () => {
    // The pattern has no full name of a function, so the source of this test does not match it.
    expect(readFileSync(import.meta.path, 'utf8')).not.toMatch(/mk(d)?temp/i);
  });

  test('a test that ends at its limit leaves no scratch directory of the file', async () => {
    // The block finally of the test removes the directory. Bun exits at the limit of a test, before that block runs.
    const run = await interruptedScratch({ shape: 'body', ends: 'limit', labels: ['migrations'] });
    expect(run.output).toContain('this test timed out after');
    expect(run.made).toHaveLength(1);
    expect(run.unregistered).toEqual([]);
    expect(run.left).toEqual([]);
    expect(run.processes).toEqual([]);
  }, SCRATCH_LIMIT);
});

// Each test of this file removes its scratch directory before it ends.
afterAll(() => {
  expect(leftScratch(), 'A scratch directory of a test of this file is still there.').toEqual([]);
});
