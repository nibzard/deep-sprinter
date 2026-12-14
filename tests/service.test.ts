import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ApiStartError, deploymentConfiguration, MAX_WALL_CLOCK_MS, type DeploymentEnvironment } from '../src/api/configuration';
import openapiDocument from '../src/api/openapi.json';
import { InMemoryProviderAttemptLedger, type AttemptOutcome } from '../src/providers/attempt-ledger';
import { runUsageOf } from '../src/persistence/run-usage';
import type { CandidateClaimInput, CardEvent, EvidenceLedger, FindingCard, PassageInput, SourceCapture } from '../src/research/evidence/index';
import { DOSSIER_STOP_REASONS, appendBatch, consolidate, createEvidenceLedger, freezeDossier } from '../src/research/evidence/index';
import {
  RESEARCH_MODE_PRESETS,
  RUN_STOP_REASONS,
  admitRun,
  cancelRun,
  resolvePreset,
  type AdmissionErrorCode,
  type ResearchPlan,
  type ResearchRun,
  type ReportWriterMode,
  type RunIntake,
  type RunCapabilities,
  type RunConfiguration,
  type RunRequestInput,
  type RunRuleErrorCode,
} from '../src/research/runs/index';
import {
  ADMISSION_ERRORS,
  EVIDENCE_ERRORS,
  InMemoryRunStore,
  RUN_RULE_OUTCOMES,
  STORE_ERRORS,
  ServiceError,
  capabilitiesOf,
  createResearchService,
  requestHashOf,
  runPolicyOf,
  type CreateRunOutcome,
  type CreateRunInput,
  type DeploymentConfiguration,
  type RecordEvidenceInput,
  type ResearchOperations,
  type ResearchService,
  type RunCursor,
  type RunEventPayload,
  type RunParams,
  type RunScheduling,
  type RunSnapshot,
  type RunStore,
  type RunUsageReader,
  type RunView,
  type ServiceErrorCode,
  type StoreErrorCode,
  type StoredTask,
  type TaskState,
} from '../src/service/index';
import { parseContract, type ContractIssueReason } from '../src/service/validation/errors';
import { CONTRACT_LIMITS, STORE_LIMITS } from '../src/service/validation/limits';
import {
  CreateRunPayloadSchema,
  REPORT_WRITER_MODES,
  RunCapabilitiesSchema,
  RunEventSchema,
  RunSnapshotSchema,
  STOP_REASONS,
  SourceSnapshotSchema,
} from '../src/service/validation/schemas';
import { capabilitiesFixture, reportArtifactFixture } from './fixtures/contracts';

const OWNER = 'owner_alice';
const OTHER = 'owner_mallory';
const TOPIC = 'What changed in inference pricing in 2026?';
/** The start of the clock of each test. An operation runs at the time of the clock, and the clock moves only when a test ticks. */
const AT = '2026-11-29T09:00:00.000Z';
/** The time of the clock of a test, `seconds` after its start. */
const at = (seconds: number): string => new Date(Date.parse(AT) + seconds * 1_000).toISOString();
const KEY = '4f9d2c7a-9e1b-4c3a-9d6f-2b7e5a1c8d40';

const CONFIGURATION: DeploymentConfiguration = {
  writerModes: ['default', 'sota'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: { provider: 'fixture', model: 'frontier-1' },
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: { duplicate: 0.8 } },
};
/** A deployment that has no frontier model, so it has no writer of the state of the art (SOTA). */
const DEFAULT_ONLY: DeploymentConfiguration = { ...CONFIGURATION, writerModes: ['default'], frontier: null };

interface SourceSpec {
  id: string;
  url: string;
  title: string;
  content: string;
  publishedAt?: string;
}

interface ClaimSpec {
  text: string;
  questions?: string[];
  asOf?: string;
  /** Each item has a source of the batch and the excerpt of the content that the claim quotes. */
  quotes: [sourceId: string, excerpt: string][];
}

interface BatchSpec {
  taskKey: string;
  branchId: string;
  sources: SourceSpec[];
  claims: ClaimSpec[];
}

const DISTRICT_CONTENT =
  'The Golden Gate Bridge district reports that the toll for a two-axle vehicle is $9.75.\n' +
  'Toll revenue reached $120 million in 2024, up from $118 million.';
const NEWS_CONTENT = 'Bay News confirmed on Tuesday that a two-axle vehicle pays $9.75 to cross the bridge.\nIt rose from $7 in 2019.';
const DISTRICT_EXCERPT = 'the toll for a two-axle vehicle is $9.75';
const NEWS_EXCERPT = 'a two-axle vehicle pays $9.75 to cross the bridge';
const REVENUE_EXCERPT = 'Toll revenue reached $120 million in 2024';
const TOLL_CLAIM = 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.';
const REVENUE_CLAIM = 'Toll revenue reached $120 million in 2024.';

const DISTRICT: SourceSpec = {
  id: 'src_district',
  url: 'https://goldengate.org/toll',
  title: 'District toll page',
  content: DISTRICT_CONTENT,
  publishedAt: '2026-11-01T08:00:00Z',
};
const NEWS: SourceSpec = { id: 'src_news', url: 'https://www.baynews.com/toll-2026', title: 'Bay News: the toll in 2026', content: NEWS_CONTENT };
const TOLL: ClaimSpec = { text: TOLL_CLAIM, questions: ['q_toll'], quotes: [['src_district', DISTRICT_EXCERPT]] };
const NEWS_TOLL: ClaimSpec = { text: TOLL_CLAIM, quotes: [['src_news', NEWS_EXCERPT]] };
const REVENUE: ClaimSpec = { text: REVENUE_CLAIM, questions: ['q_revenue'], quotes: [['src_district', REVENUE_EXCERPT]] };
/** The evidence of one branch task: one source and one claim that quotes it. */
const TOLL_BATCH: BatchSpec = { taskKey: 'branch_a:1', branchId: 'branch_a', sources: [DISTRICT], claims: [TOLL] };
/**
 * A captured content with one byte more than the store keeps. It has fewer characters than the limit in bytes: the
 * store counts bytes (`€` has three and `é` has two).
 */
const OVERSIZED_CONTENT = `${'€'.repeat(349_525)}é`;
/** A captured content with exactly the number of bytes that the store keeps. */
const CONTENT_AT_LIMIT = `${'€'.repeat(349_525)}a`;

const planOf = (...questions: [id: string, text: string, importance: number][]): ResearchPlan => ({
  question: TOPIC,
  requiredQuestions: questions.map(([id, text, importance]) => ({ id, text, importance })),
  branches: [],
});
const TOLL_PLAN = planOf(['q_toll', 'What is the toll?', 3]);

function capture(runId: string, spec: SourceSpec): SourceCapture {
  return {
    snapshot: {
      id: spec.id,
      runId,
      url: spec.url,
      canonicalUrl: spec.url,
      title: spec.title,
      retrievedAt: '2026-11-28T04:00:00.000Z',
      provider: 'parallel',
      captureType: 'full_content',
      contentHash: createHash('sha256').update(spec.content, 'utf8').digest('hex'),
      contentRef: `content/${runId}/${spec.id}`,
      ...(spec.publishedAt === undefined ? {} : { publishedAt: spec.publishedAt }),
    },
    content: spec.content,
  };
}

/** What one branch task sends: the captures, the passages and the candidate claims. */
function batchOf(runId: string, spec: BatchSpec) {
  const passages: PassageInput[] = [];
  const candidates: CandidateClaimInput[] = spec.claims.map((claim, index) => {
    const evidence = claim.quotes.map(([sourceId, text], position) => {
      const key = `p${index}_${position}`;
      passages.push({ key, sourceId, text });
      return { passageKey: key, relation: 'supports' as const };
    });
    return {
      key: `c${index}`,
      text: claim.text,
      kind: 'fact' as const,
      requiredQuestionIds: claim.questions ?? [],
      ...(claim.asOf === undefined ? {} : { asOf: claim.asOf }),
      evidence,
    };
  });
  return {
    taskKey: spec.taskKey,
    branchId: spec.branchId,
    sources: spec.sources.map((source) => capture(runId, source)),
    passages,
    candidates,
  };
}

/**
 * A store that reports each call, and that can make one method fail or change its result. The service sees the port
 * `RunStore` as it does without it.
 */
function observed(base: RunStore) {
  const calls: string[] = [];
  const faults = new Map<string, { error?: Error; transform?: (result: never) => unknown }>();
  const wrap = (target: RunStore): RunStore => {
    const records = <Group extends 'runs' | 'events' | 'evidence' | 'reports' | 'tasks'>(group: Group): RunStore[Group] =>
      new Proxy(target[group], {
        get: (inner, method) => {
          if (typeof method !== 'string') return (inner as unknown as Record<PropertyKey, unknown>)[method];
          return async (...args: unknown[]) => {
            const name = `${group}.${method}`;
            calls.push(name);
            const fault = faults.get(name);
            if (fault?.error !== undefined) throw fault.error;
            const call = (inner as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>)[method];
            const result = await call(...args);
            return fault?.transform === undefined ? result : fault.transform(result as never);
          };
        },
      }) as unknown as RunStore[Group];
    return {
      runs: records('runs'),
      events: records('events'),
      evidence: records('evidence'),
      reports: records('reports'),
      tasks: records('tasks'),
      transaction: (work) => {
        calls.push('transaction.begin');
        return target
          .transaction((tx) => work(wrap(tx)))
          .finally(() => {
            calls.push('transaction.end');
          });
      },
      forOwner: (ownerId) => wrap(target.forOwner(ownerId)),
    };
  };
  return {
    store: wrap(base),
    calls,
    fail: (method: string, error: Error): void => void faults.set(method, { error }),
    corrupt: (method: string, transform: (result: never) => unknown): void => void faults.set(method, { transform }),
    heal: (method: string): void => void faults.delete(method),
  };
}

interface Rig {
  /** The store without the report of the calls. Its reads show what the service wrote. */
  readonly store: InMemoryRunStore;
  readonly service: ResearchService & ResearchOperations;
  /** The names of the calls of the store, in their order. */
  readonly calls: readonly string[];
  /** Moves the clock of the service and of the store. The default is one second. */
  tick(ms?: number): void;
  /** Makes each call of one method of the store fail with the error, until `heal`. */
  fail(method: string, error: Error): void;
  /** Makes each result of one method of the store pass through the function, until `heal`. */
  corrupt(method: string, transform: (result: never) => unknown): void;
  heal(method: string): void;
}

function rig(
  configuration: DeploymentConfiguration = CONFIGURATION,
  options: { cardLimit?: number; usage?: RunUsageReader; scheduling?: RunScheduling } = {},
): Rig {
  let now = Date.parse(AT);
  let count = 0;
  const clock = (): string => new Date(now).toISOString();
  const { usage, ...serviceOptions } = options;
  const base = InMemoryRunStore.open({ now: clock, ...(usage === undefined ? {} : { usage }) });
  const view = observed(base);
  const service = createResearchService({
    store: view.store,
    configuration,
    identity: { newRunId: () => `run_${String(++count).padStart(3, '0')}`, now: clock },
    ...serviceOptions,
  });
  return {
    store: base,
    service,
    calls: view.calls,
    tick: (ms = 1_000) => {
      now += ms;
    },
    fail: view.fail,
    corrupt: view.corrupt,
    heal: view.heal,
  };
}

let keys = 0;

/** A scheduling that states the first task of a coordinator, and the list of each task that it receives for dispatch. */
function recordingScheduling(): { scheduling: RunScheduling; dispatched: StoredTask[] } {
  const dispatched: StoredTask[] = [];
  const scheduling: RunScheduling = {
    firstTask: (run) => ({ runId: run.id, taskType: 'research.run', taskKey: `coordinator:${run.id}:1`, attempt: 1, input: { note: 'The first round.' } }),
    dispatch: async (task) => {
      dispatched.push(task);
    },
  };
  return { scheduling, dispatched };
}

/** Creates a run of `OWNER` with the defaults of the request and the values of `patch`. */
function create(r: Rig, patch: Record<string, unknown> = {}, ownerId: string = OWNER): Promise<RunSnapshot> {
  const input = { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: `idempotency-key-${++keys}`, ...patch };
  return r.service.createRun(ownerId, input as CreateRunInput);
}

/** The error that the work throws. The work must throw. `name` tells which case did not refuse. */
async function errorOf(work: () => Promise<unknown>, name = ''): Promise<Error & { code?: unknown }> {
  try {
    await work();
  } catch (error) {
    return error as Error & { code?: unknown };
  }
  throw new Error(name === '' ? 'The operation did not refuse.' : `The operation "${name}" did not refuse.`);
}

/** The use case must refuse with a typed error of the service. */
async function refusalOf(work: () => Promise<unknown>, name = ''): Promise<ServiceError> {
  const error = await errorOf(work, name);
  if (error instanceof ServiceError) return error;
  throw error;
}

const paramsOf = ({ topic, depth, optimizeFor, harness }: RunSnapshot): RunParams => ({ topic, depth, optimizeFor, harness });
const idsOf = (page: { readonly runs: readonly { readonly id: string }[] }): string[] => page.runs.map((run) => run.id);
/** The finding card of an event that upserts a card. */
function findingOf(event: CardEvent): FindingCard {
  if (event.type !== 'finding.upserted') throw new Error(`The event "${event.type}" has no finding card.`);
  return event.finding;
}

async function storedRun(r: Rig, runId: string): Promise<ResearchRun> {
  const view = await r.store.runs.find(runId);
  if (view === null) throw new Error(`The store has no run "${runId}".`);
  return view.run;
}

async function storedLedger(r: Rig, runId: string): Promise<EvidenceLedger> {
  const ledger = await r.store.evidence.loadLedger(runId);
  if (ledger === null) throw new Error(`The store has no ledger for the run "${runId}".`);
  return ledger;
}

/** The calls of the store between the start and the end of the last transaction. */
function insideLastTransaction(calls: readonly string[]): string[] {
  const end = calls.lastIndexOf('transaction.end');
  const start = calls.lastIndexOf('transaction.begin', end);
  if (start === -1 || end === -1) throw new Error('The report has no transaction.');
  return calls.slice(start + 1, end);
}

/** A run in research, with a plan, the evidence of one branch task and one consolidation. */
async function researched(r: Rig, patch: Record<string, unknown> = {}): Promise<RunSnapshot> {
  const run = await create(r, patch);
  await r.service.advanceRun(run.id, { to: 'researching' });
  await r.service.setPlan(run.id, { plan: TOLL_PLAN });
  await r.service.recordEvidence(run.id, batchOf(run.id, TOLL_BATCH));
  await r.service.consolidateEvidence(run.id);
  return r.service.getRun(OWNER, run.id);
}

/** A parameter of the published document. */
function publishedParameter(name: 'Limit' | 'After'): Record<string, unknown> {
  return openapiDocument.components.parameters[name] as unknown as Record<string, unknown>;
}

describe('the research service', () => {
  test('the service seals the first classification with its plan', async () => {
    const r = rig();
    const run = await create(r);
    await r.service.advanceRun(run.id, { to: 'researching' });
    const classification = { source: 'decision_provider', intent: 'lookup', complexity: 'simple', route: 'search_fast' } as const;
    await r.service.setPlan(run.id, { plan: TOLL_PLAN, classification });
    await r.service.setPlan(run.id, { plan: TOLL_PLAN, classification: { ...classification, intent: 'synthesis', complexity: 'complex' } });
    expect((await storedRun(r, run.id)).configuration.intake).toEqual({ ...classification, initialBranches: 4, followUpTasks: 1 });

    // A run that left its research seals no classification.
    const ended = await create(r);
    await r.service.advanceRun(ended.id, { to: 'researching' });
    await r.service.stopResearch(ended.id, { reason: 'user_finalize' });
    await r.service.setPlan(ended.id, { plan: TOLL_PLAN, classification });
    expect((await storedRun(r, ended.id)).configuration.intake).toBeUndefined();
  });

  test('the store of the memory seals an intake once, and only while the run is in research', async () => {
    const r = rig();
    const run = await create(r);
    const intake = { source: 'decision_provider', intent: 'lookup', complexity: 'simple', route: 'search_fast', initialBranches: 4, followUpTasks: 1 } as const;
    const other = { ...intake, initialBranches: 6 };
    const seal = (id: string, value: RunIntake) => r.store.transaction((tx) => tx.runs.sealIntake(id, value));
    const intakeOf = async (id: string) => (await storedRun(r, id)).configuration.intake;
    // A run that waits for its research does not get an intake.
    await seal(run.id, intake);
    expect(await intakeOf(run.id)).toBeUndefined();
    await r.service.advanceRun(run.id, { to: 'researching' });
    await seal(run.id, intake);
    expect(await intakeOf(run.id)).toEqual(intake);
    // The intake is sealed. A second call changes nothing, also while the run is still in research.
    await seal(run.id, other);
    expect(await intakeOf(run.id)).toEqual(intake);
    // A run that left its research does not get an intake, and a run without an intake does not get one after it.
    await r.service.stopResearch(run.id, { reason: 'user_finalize' });
    await seal(run.id, other);
    expect(await intakeOf(run.id)).toEqual(intake);
    const late = await create(r);
    await r.service.advanceRun(late.id, { to: 'researching' });
    await r.service.stopResearch(late.id, { reason: 'user_finalize' });
    await seal(late.id, intake);
    expect(await intakeOf(late.id)).toBeUndefined();
  });

  test('only a new claim batch schedules coverage reassessment and wakes the coordinator', async () => {
    const r = rig();
    const run = await create(r);
    await r.service.advanceRun(run.id, { to: 'researching' });
    await r.service.setPlan(run.id, { plan: TOLL_PLAN });
    const first = await r.service.consolidateEvidence(run.id);
    expect(first.ledger.coverage[0]?.state).toBe('missing');
    const batch = batchOf(run.id, TOLL_BATCH);
    await r.service.recordEvidence(run.id, { ...batch, part: 'sources', candidates: [] });
    expect((await storedLedger(r, run.id)).pending).toBe(false);
    // A batch with no new claim does not wake the coordinator of the run.
    expect(insideLastTransaction(r.calls)).not.toContain('tasks.wake');
    await r.service.recordEvidence(run.id, batch);
    expect((await storedLedger(r, run.id)).pending).toBe(true);
    // The batch of new claims wakes the coordinator in the same transaction. Its round reassesses the coverage.
    expect(insideLastTransaction(r.calls)).toContain('tasks.wake');
    expect((await r.service.consolidateEvidence(run.id)).ledger.coverage[0]?.state).toBe('covered');
    await r.service.recordEvidence(run.id, { ...batch, part: 'repeated' });
    expect((await storedLedger(r, run.id)).pending).toBe(false);
  });

  describe('the capabilities of the deployment', () => {
    test('come from the run policy: the research model writes the default report, and each limit is the limit of its preset', async () => {
      expect(await rig().service.getCapabilities()).toEqual({
        defaultWriterLabel: 'research-1',
        writerModes: ['default', 'sota'],
        sotaAvailable: true,
        limits: {
          fast: { maxCostUsd: 0.35, maxWallClockMs: 60_000, evidenceDeadlineMs: 15_000 },
          deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 20_000 },
        },
      });
      const fast = resolvePreset(runPolicyOf(CONFIGURATION), 'fast');
      expect([fast.maxCostUsd, fast.maxWallClockMs, fast.evidenceDeadlineMs]).toEqual([0.35, 60_000, 15_000]);
    });

    test('report the ceilings of the configuration in the place of the values of the specification', async () => {
      const r = rig({ ...CONFIGURATION, ceilings: { fast: { maxCostUsd: 0.2 }, deep: { evidenceDeadlineMs: 9_000 } } });
      const capabilities = await r.service.getCapabilities();
      expect(capabilities.limits).toEqual({
        fast: { maxCostUsd: 0.2, maxWallClockMs: 60_000, evidenceDeadlineMs: 15_000 },
        deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 9_000 },
      });
      // The ceilings also lower the limits of a run.
      expect((await create(r)).limits.maxCostUsd).toBe(0.2);
    });

    test('a deployment without a frontier model offers the default writer only', async () => {
      const capabilities = await rig(DEFAULT_ONLY).service.getCapabilities();
      expect(capabilities).toMatchObject({ defaultWriterLabel: 'research-1', writerModes: ['default'], sotaAvailable: false });
      expect(REPORT_WRITER_MODES.filter((mode) => !capabilities.writerModes.includes(mode))).toEqual(['sota']);
    });

    test('agree with the example of the published document, and pass its schema', async () => {
      const operation = openapiDocument.paths['/v1/capabilities'].get as unknown as {
        responses: Record<string, { content: Record<string, { example: unknown }> }>;
      };
      const published = operation.responses['200'].content['application/json'].example;
      // The example of the document is a deployment without a SOTA writer.
      expect(await rig(DEFAULT_ONLY).service.getCapabilities()).toEqual({ ...(published as RunCapabilities), defaultWriterLabel: 'research-1' });
      expect(await rig().service.getCapabilities()).toEqual({ ...capabilitiesFixture, defaultWriterLabel: 'research-1' });
      const capabilities = await rig().service.getCapabilities();
      expect(parseContract(RunCapabilitiesSchema, capabilities)).toEqual(capabilities);
    });

    test('a configuration value that the contract refuses gives internal_error', async () => {
      const r = rig({ ...CONFIGURATION, research: { provider: 'fixture', model: ' ' } });
      const refusal = await refusalOf(() => r.service.getCapabilities());
      expect(refusal.code).toBe('internal_error');
      expect(refusal.issues).toContainEqual(expect.objectContaining({ path: 'defaultWriterLabel', reason: 'blank_text' }));
    });

    test('the policy of the service is a sealed copy of the configuration', async () => {
      const research = { provider: 'fixture', model: 'research-1' };
      const thresholds = { duplicate: 0.8 };
      const writerModes: ReportWriterMode[] = ['default', 'sota'];
      const ceiling = { maxCostUsd: 0.3 };
      const tuning = { extractionPassages: 12 };
      const r = rig({
        writerModes,
        research,
        frontier: { provider: 'fixture', model: 'frontier-1' },
        calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds },
        ceilings: { fast: ceiling },
        tuning: { fast: tuning },
      });
      // A change of the configuration after the creation of the service does not change the service.
      research.model = 'research-2';
      thresholds.duplicate = 0.1;
      writerModes.splice(0, 1);
      ceiling.maxCostUsd = 0.1;
      tuning.extractionPassages = 20;
      expect(await r.service.getCapabilities()).toMatchObject({ defaultWriterLabel: 'research-1', writerModes: ['default', 'sota'] });
      const created = await create(r);
      expect(created.limits.maxCostUsd).toBe(0.3);
      expect((await storedRun(r, created.id)).configuration.tuning?.extractionPassages).toBe(12);
    });
  });

  describe('the creation of a run', () => {
    const fast = RESEARCH_MODE_PRESETS.fast;
    const deep = RESEARCH_MODE_PRESETS.deep;
    const limitsOfFast = {
      maxBranches: fast.maxBranches,
      maxSearchRequests: fast.maxSearchRequests,
      researchDeadlineMs: fast.evidenceDeadlineMs,
      maxCostUsd: fast.maxCostUsd,
      maxWallClockMs: fast.maxWallClockMs,
    };

    test('applies the defaults of the request and removes the whitespace of the topic', async () => {
      const created = await create(rig(), { topic: `  ${TOPIC}\n` });
      expect(created).toEqual({
        id: 'run_001',
        status: 'queued',
        stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
        timings: { queued: 0 },
        coverage: { requiredQuestions: 0, covered: 0, partial: 0, missing: 0 },
        usage: {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
          reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0, pendingReservationCostUsd: 0, sources: 0, models: {},
        },
        topic: TOPIC,
        depth: 'quick',
        optimizeFor: 'balanced',
        harness: { type: 'massively_parallel', reportWriterMode: 'default' },
        limits: limitsOfFast,
        deadlineAt: null,
        eventWatermark: 0,
        findings: [],
        createdAt: AT,
        updatedAt: AT,
      });
      // A run that did not stop has no `stopReason` member. The contract has the member as optional, and `toEqual`
      // does not see a member with the value `undefined`.
      expect(Object.keys(created)).toEqual([
        'id',
        'status',
        'stats',
        'timings',
        'coverage',
        'usage',
        'topic',
        'depth',
        'optimizeFor',
        'harness',
        'limits',
        'deadlineAt',
        'eventWatermark',
        'findings',
        'createdAt',
        'updatedAt',
      ]);
    });

    test('returns the values that the request sent, and the limits in force after the request lowered them', async () => {
      const snapshot = await create(rig(), {
        depth: 'deep',
        optimizeFor: 'quality',
        harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxBranches: 20, maxCostUsd: 0.4 },
      });
      expect(paramsOf(snapshot)).toEqual({
        topic: TOPIC,
        depth: 'deep',
        optimizeFor: 'quality',
        harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxBranches: 20, maxCostUsd: 0.4 },
      });
      expect(snapshot.limits).toEqual({
        maxBranches: 20,
        maxSearchRequests: deep.maxSearchRequests,
        researchDeadlineMs: deep.evidenceDeadlineMs,
        maxCostUsd: 0.4,
        maxWallClockMs: deep.maxWallClockMs,
      });
    });

    test('a limit of the request cannot raise the limit of the preset', async () => {
      const snapshot = await create(rig(), { harness: { type: 'massively_parallel', maxBranches: 500, maxCostUsd: 99 } });
      expect(snapshot.limits).toEqual(limitsOfFast);
    });

    test('getRun and listRuns return the same effective request and the same limits as createRun', async () => {
      const r = rig();
      const created = await create(r, {
        depth: 'deep',
        optimizeFor: 'latency',
        harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxWallClockMs: 90_000 },
      });
      const read = await r.service.getRun(OWNER, created.id);
      const [listed] = (await r.service.listRuns(OWNER)).runs;
      expect(paramsOf(read)).toEqual(paramsOf(created));
      expect(paramsOf(listed)).toEqual(paramsOf(created));
      expect([read.limits, listed.limits]).toEqual([created.limits, created.limits]);
      expect(created.limits.maxWallClockMs).toBe(90_000);
    });

    test('each snapshot passes the schema of the contract, and its params pass as a create request', async () => {
      const r = rig();
      const created = await create(r, {
        topic: ` ${TOPIC} `,
        depth: 'deep',
        harness: { type: 'massively_parallel', reportWriterMode: 'sota' },
      });
      for (const snapshot of [created, await r.service.getRun(OWNER, created.id), ...(await r.service.listRuns(OWNER)).runs]) {
        expect(parseContract(RunSnapshotSchema, snapshot)).toEqual(snapshot);
        const params = paramsOf(snapshot);
        expect(parseContract(CreateRunPayloadSchema, params)).toEqual(params);
      }
    });

    test('the run in the store is the run that the admission of the run domain makes', async () => {
      const r = rig();
      const input = {
        topic: TOPIC,
        depth: 'deep',
        harness: { type: 'massively_parallel', reportWriterMode: 'sota' },
        idempotencyKey: KEY,
      };
      const admitted = admitRun(OWNER, input, runPolicyOf(CONFIGURATION), { id: 'run_001', createdAt: AT });
      if (!admitted.success) throw new Error(admitted.error.message);
      const snapshot = await create(r, input);
      expect(await storedRun(r, snapshot.id)).toEqual(admitted.run);
    });

    test('a new run has the identifier and the creation time of the identity of the service', async () => {
      const r = rig();
      const first = await create(r);
      r.tick(5_000);
      const second = await create(r);
      expect([first.id, second.id]).toEqual(['run_001', 'run_002']);
      expect([first.createdAt, second.createdAt]).toEqual([AT, at(5)]);
    });

    test('a snapshot of the new run that its schema refuses makes no run: the snapshot passes its schema before the commit', async () => {
      // The cause is a ceiling of the deployment above the range of the integers of the contract. The admission of the
      // run domain accepts the limit, and the schema of the snapshot refuses it.
      const UNSAFE: DeploymentConfiguration = { ...CONFIGURATION, ceilings: { fast: { maxWallClockMs: 2 ** 53 } } };
      const { scheduling, dispatched } = recordingScheduling();
      const cases: [name: string, options: { scheduling?: RunScheduling }][] = [
        ['without scheduling', {}],
        ['with scheduling', { scheduling }],
      ];
      for (const [name, options] of cases) {
        const r = rig(UNSAFE, options);
        const refusal = await refusalOf(() => create(r, { idempotencyKey: KEY }), name);
        expect(refusal.code, name).toBe('internal_error');
        expect(refusal.issues, name).toContainEqual(expect.objectContaining({ path: 'limits.maxWallClockMs', reason: 'too_big' }));
        // The refusal leaves nothing in the store: no run, no first task of the coordinator, and no dispatch.
        expect([await r.store.runs.find('run_001'), await r.store.tasks.listOpen(), dispatched], name).toEqual([null, [], []]);
        // The key made no run. On a deployment with valid ceilings, the same request makes a new run on the same store.
        const healthy = createResearchService({
          store: r.store,
          configuration: CONFIGURATION,
          identity: { newRunId: () => 'run_healthy', now: () => AT },
        });
        const made = await healthy.createRun(OWNER, { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: KEY });
        expect([made.id, made.status, made.limits.maxWallClockMs], name).toEqual(['run_healthy', 'queued', RESEARCH_MODE_PRESETS.fast.maxWallClockMs]);
      }
    });
  });

  describe('the wall-clock limit of a run after the start of its research', () => {
    /** The latest date-time of the contract. The schema accepts a year of four digits at most. */
    const LATEST = '9999-12-31T23:59:59.999Z';
    const LARGEST = String(MAX_WALL_CLOCK_MS);
    const FIRST_REFUSED = String(MAX_WALL_CLOCK_MS + 1);
    const DEPTHS = ['quick', 'deep'] as const;

    /** The deployment that the entry makes when both variables of the wall-clock limit have `wallClock`. */
    const entryOf = (wallClock: string): DeploymentConfiguration =>
      deploymentConfiguration({ RESEARCH_FAST_WALL_CLOCK_MS: wallClock, RESEARCH_DEEP_WALL_CLOCK_MS: wallClock });

    /** A service on a store in memory. Its clock does not move, so each run that it makes has its creation at `createdAt`. */
    function serviceAt(createdAt: string, configuration: DeploymentConfiguration): ResearchService & ResearchOperations {
      const now = (): string => createdAt;
      let count = 0;
      return createResearchService({
        store: InMemoryRunStore.open({ now }),
        configuration,
        identity: { newRunId: () => `run_${String(++count).padStart(3, '0')}`, now },
      });
    }

    /**
     * Makes a run of `depth` at `createdAt` with the deployment, starts its research, and reads the run in each way
     * that its snapshot serves: a read of the run, a read of its report, the cancel action or the finalize action, and a
     * read and a list after the action. The service throws when a snapshot fails the schema of the contract. The result
     * is the snapshot after the start, or `null` when the limit of the mode admits no run.
     */
    async function readAfterTheStart(createdAt: string, configuration: DeploymentConfiguration, depth: 'quick' | 'deep'): Promise<RunSnapshot | null> {
      const service = serviceAt(createdAt, configuration);
      let made: RunSnapshot;
      try {
        made = await service.createRun(OWNER, { topic: TOPIC, depth, harness: { type: 'massively_parallel' }, idempotencyKey: KEY });
      } catch (error) {
        // A limit below the least wall clock of a run of the mode refuses each request of that mode with a typed error.
        expect((error as ServiceError).code).toBe('limits_below_minimum');
        return null;
      }
      // Before the start, the snapshot states no end of the wall clock.
      expect([made.status, made.deadlineAt]).toEqual(['queued', null]);
      await service.advanceRun(made.id, { to: 'researching' });
      const started = await service.getRun(OWNER, made.id);
      expect(parseContract(RunSnapshotSchema, started)).toEqual(started);
      expect(await service.getReport(OWNER, made.id)).toBeNull();
      const after = depth === 'quick' ? await service.cancelRun(OWNER, made.id) : await service.finalizeRun(OWNER, made.id);
      expect(after.status).toBe(depth === 'quick' ? 'cancelled' : 'synthesizing');
      expect(await service.getRun(OWNER, made.id)).toEqual(after);
      expect((await service.listRuns(OWNER)).runs).toEqual([after]);
      return started;
    }

    test('no wall-clock limit that the entry accepts makes a read of a run fail after the start of its research', async () => {
      // The first value that is refused. Each variable refuses it, and the message names the largest value that passes.
      for (const name of ['RESEARCH_FAST_WALL_CLOCK_MS', 'RESEARCH_DEEP_WALL_CLOCK_MS']) {
        const refusal = await errorOf(async () => deploymentConfiguration({ [name]: FIRST_REFUSED }));
        expect([refusal instanceof ApiStartError, refusal.message]).toEqual([true, `Invalid ${name}: "${FIRST_REFUSED}" is not an integer from 1 to ${LARGEST}.`]);
      }

      // The values that the test tries: a grid of the range of the entry, the value before its first value, its first
      // value, and the largest value that passes. The entry tells which of them it accepts.
      const tried = new Set<string>(['0', '1', FIRST_REFUSED, LARGEST]);
      for (let step = 0; step <= 400; step += 1) tried.add(String((BigInt(MAX_WALL_CLOCK_MS) * BigInt(step)) / 400n));
      const accepted: number[] = [];
      for (const value of tried) {
        try {
          entryOf(value);
          accepted.push(Number(value));
        } catch (error) {
          expect(error, value).toBeInstanceOf(ApiStartError);
        }
      }
      // The largest value that passes is the largest value that the entry accepted, and the first value that is refused
      // is the value above it.
      expect(Math.max(...accepted)).toBe(MAX_WALL_CLOCK_MS);
      expect(accepted).toContain(1);
      expect(accepted).not.toContain(MAX_WALL_CLOCK_MS + 1);

      /** Dates of creation without a pattern in the range of the clock of a process. */
      const dates = ['1970-01-01T00:00:00.001Z', '2000-02-29T12:00:00.000Z', AT, '2262-04-11T23:47:16.854Z', '5000-01-01T00:00:00.000Z'];
      // The latest creation at which the largest limit passes. A creation after it leaves no room for the end of the wall
      // clock of a run with the largest limit.
      const latest = new Date(Date.parse(LATEST) - MAX_WALL_CLOCK_MS).toISOString();
      expect(latest).toBe('9999-12-30T23:59:59.999Z');
      let read = 0;
      for (const value of accepted) {
        const configuration = entryOf(String(value));
        // The creation that puts the end of the wall clock of a run with this limit at the latest date-time of the contract.
        const worst = new Date(Date.parse(LATEST) - value).toISOString();
        for (const createdAt of [...dates, latest, worst]) {
          for (const depth of DEPTHS) {
            const started = await readAfterTheStart(createdAt, configuration, depth);
            if (started === null) continue;
            read += 1;
            // The ceiling of the deployment replaces the wall clock of the preset. The end of the wall clock is the
            // creation of the run plus that limit, and it is a date-time of the contract.
            const label = `${depth}, ${createdAt}, ${value}`;
            expect([started.limits.maxWallClockMs, started.deadlineAt], label).toEqual([value, new Date(Date.parse(createdAt) + value).toISOString()]);
          }
        }
      }
      expect(read).toBeGreaterThan(5_000);
    });

    test('the largest limit at the latest creation that passes puts the end of the wall clock at the latest date-time of the contract', async () => {
      for (const depth of DEPTHS) expect((await readAfterTheStart('9999-12-30T23:59:59.999Z', entryOf(LARGEST), depth))?.deadlineAt).toBe(LATEST);
    });

    test('a deadline of the evidence needs no rule of dates, because no date of the contract comes from it', async () => {
      // The entry accepts the last integer of the contract for the deadline of the evidence. The admission lowers the
      // research deadline of a run into the window of its wall clock, and a snapshot states that deadline as a duration.
      const last = String(Number.MAX_SAFE_INTEGER);
      const configuration = deploymentConfiguration({
        RESEARCH_FAST_WALL_CLOCK_MS: LARGEST,
        RESEARCH_DEEP_WALL_CLOCK_MS: LARGEST,
        RESEARCH_FAST_EVIDENCE_DEADLINE_MS: last,
        RESEARCH_DEEP_EVIDENCE_DEADLINE_MS: last,
      });
      expect(capabilitiesOf(configuration).limits).toEqual({
        fast: { maxCostUsd: 0.35, maxWallClockMs: MAX_WALL_CLOCK_MS, evidenceDeadlineMs: Number.MAX_SAFE_INTEGER },
        deep: { maxCostUsd: 1.5, maxWallClockMs: MAX_WALL_CLOCK_MS, evidenceDeadlineMs: Number.MAX_SAFE_INTEGER },
      });
      for (const depth of DEPTHS) {
        const preset = RESEARCH_MODE_PRESETS[depth === 'quick' ? 'fast' : 'deep'];
        const started = await readAfterTheStart(AT, configuration, depth);
        expect(started?.limits.researchDeadlineMs).toBe(MAX_WALL_CLOCK_MS - preset.tuning.synthesisVerificationMs);
      }
    });
  });

  describe('the tuning values of a deployment', () => {
    /** A run of `depth` that the deployment admits. The result is the configuration of the run that the store holds. */
    async function admittedConfiguration(environment: DeploymentEnvironment, depth: 'quick' | 'deep'): Promise<RunConfiguration> {
      const store = InMemoryRunStore.open({ now: () => AT });
      const service = createResearchService({
        store,
        configuration: deploymentConfiguration(environment),
        identity: { newRunId: () => 'run_tuning', now: () => AT },
      });
      const made = await service.createRun(OWNER, { topic: TOPIC, depth, harness: { type: 'massively_parallel' }, idempotencyKey: KEY });
      const stored = await store.runs.find(made.id);
      if (stored === null) throw new Error(`The store has no run "${made.id}".`);
      return stored.run.configuration;
    }

    test('a deployment that sets no variable leaves the tuning values of the preset of each mode', async () => {
      expect((await admittedConfiguration({}, 'quick')).tuning).toEqual(RESEARCH_MODE_PRESETS.fast.tuning);
      expect((await admittedConfiguration({}, 'deep')).tuning).toEqual(RESEARCH_MODE_PRESETS.deep.tuning);
    });

    test('a variable replaces one value of the preset of its mode, and no other value', async () => {
      const configuration = await admittedConfiguration(
        {
          RESEARCH_FAST_SYNTHESIS_VERIFICATION_MS: ' 21000 ',
          RESEARCH_FAST_EXTRACTION_PASSAGES: '20',
          RESEARCH_FAST_EXTRACTION_CLAIMS: '6',
          RESEARCH_FAST_WRITER_CONTEXT_TOKENS: '12000',
          RESEARCH_FAST_WRITER_MAX_COMPLETION_TOKENS: '16384',
          RESEARCH_FAST_PLAN_MAX_BRANCHES: '7',
          RESEARCH_FAST_PLAN_EVIDENCE_WAIT_MS: '2500',
          RESEARCH_FAST_FOLLOW_UP_COST_WEIGHT: '50000',
          RESEARCH_FAST_FOLLOW_UP_MIN_BENEFIT_PERCENT: '30',
          RESEARCH_DEEP_WRITER_CONTEXT_TOKENS: '40000',
          // An empty variable is the same as a variable that is not set.
          RESEARCH_DEEP_EXTRACTION_CLAIMS: '  ',
        },
        'quick',
      );
      expect(configuration.tuning).toEqual({
        synthesisVerificationMs: 21_000,
        extractionPassages: 20,
        extractionClaims: 6,
        writerContextBudget: 12_000,
        writerCompletionBudget: 16_384,
        planMaxBranches: 7,
        planEvidenceWaitMs: 2_500,
        followUpCostWeight: 50_000,
        followUpMinBenefitPercent: 30,
      });
      // A wait of 0 is a value: the plan reads the question only.
      expect((await admittedConfiguration({ RESEARCH_FAST_PLAN_EVIDENCE_WAIT_MS: '0' }, 'quick')).tuning).toEqual({ ...RESEARCH_MODE_PRESETS.fast.tuning, planEvidenceWaitMs: 0 });
      // The window of synthesis and verification is inside the wall clock, so a larger window shortens the research deadline.
      expect((await admittedConfiguration({ RESEARCH_FAST_SYNTHESIS_VERIFICATION_MS: '55000' }, 'quick')).limits.researchDeadlineMs).toBe(5_000);
      expect((await admittedConfiguration({ RESEARCH_DEEP_WRITER_CONTEXT_TOKENS: '40000' }, 'deep')).tuning).toEqual({
        ...RESEARCH_MODE_PRESETS.deep.tuning,
        writerContextBudget: 40_000,
      });
    });

    test('a value out of the range of its variable stops the start, and the message names the variable', async () => {
      const refused: readonly [name: string, value: string, range: string][] = [
        ['RESEARCH_FAST_SYNTHESIS_VERIFICATION_MS', '0', `an integer from 1 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_FAST_SYNTHESIS_VERIFICATION_MS', String(MAX_WALL_CLOCK_MS + 1), `an integer from 1 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_DEEP_SYNTHESIS_VERIFICATION_MS', '17000.5', `an integer from 1 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_FAST_EXTRACTION_PASSAGES', '0', 'an integer from 1 to 50'],
        ['RESEARCH_FAST_EXTRACTION_PASSAGES', '51', 'an integer from 1 to 50'],
        ['RESEARCH_DEEP_EXTRACTION_CLAIMS', '101', 'an integer from 1 to 100'],
        ['RESEARCH_DEEP_EXTRACTION_CLAIMS', 'ten', 'an integer from 1 to 100'],
        ['RESEARCH_FAST_WRITER_CONTEXT_TOKENS', '66667', 'an integer from 1 to 66666'],
        ['RESEARCH_FAST_WRITER_MAX_COMPLETION_TOKENS', '32769', 'an integer from 1 to 32768'],
        ['RESEARCH_FAST_WRITER_MAX_COMPLETION_TOKENS', '-1', 'an integer from 1 to 32768'],
        ['RESEARCH_FAST_PLAN_MAX_BRANCHES', '0', 'an integer from 1 to 24'],
        ['RESEARCH_DEEP_PLAN_MAX_BRANCHES', '25', 'an integer from 1 to 24'],
        ['RESEARCH_FAST_PLAN_EVIDENCE_WAIT_MS', '-1', `an integer from 0 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_DEEP_PLAN_EVIDENCE_WAIT_MS', String(MAX_WALL_CLOCK_MS + 1), `an integer from 0 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_FAST_PLAN_EVIDENCE_WAIT_MS', '1500.5', `an integer from 0 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_FAST_FOLLOW_UP_COST_WEIGHT', '-1', `an integer from 0 to ${MAX_WALL_CLOCK_MS}`],
        ['RESEARCH_FAST_FOLLOW_UP_MIN_BENEFIT_PERCENT', '101', 'an integer from 0 to 100'],
        ['RESEARCH_DEEP_FOLLOW_UP_MIN_BENEFIT_PERCENT', '0.2', 'an integer from 0 to 100'],
      ];
      for (const [name, value, range] of refused) {
        const error = await errorOf(async () => deploymentConfiguration({ [name]: value }), `${name}="${value}"`);
        expect([error instanceof ApiStartError, error.message], `${name}="${value}"`).toEqual([
          true,
          `Invalid ${name}: ${JSON.stringify(value)} is not ${range}.`,
        ]);
      }
    });
  });

  describe('the idempotency key', () => {
    /** Each change makes the effective request of the second request differ from the first request. */
    const DIFFERENT: [change: string, patch: Record<string, unknown>][] = [
      ['topic', { topic: 'What changed in inference pricing in 2025?' }],
      ['depth', { depth: 'deep' }],
      ['value of optimizeFor', { optimizeFor: 'quality' }],
      ['report writer mode', { harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }],
      ['cost limit', { harness: { type: 'massively_parallel', maxCostUsd: 0.3 } }],
      ['wall-clock limit', { harness: { type: 'massively_parallel', maxWallClockMs: 50_000 } }],
      ['research deadline', { harness: { type: 'massively_parallel', researchDeadlineMs: 7_000 } }],
      ['branch limit', { harness: { type: 'massively_parallel', maxBranches: 8 } }],
      ['search request limit', { harness: { type: 'massively_parallel', maxSearchRequests: 10 } }],
      ['limit that equals the limit of the preset', { harness: { type: 'massively_parallel', maxCostUsd: RESEARCH_MODE_PRESETS.fast.maxCostUsd } }],
    ];

    test('the same key with the same request returns the first run, and the store has one run', async () => {
      const r = rig();
      const first = await create(r, { idempotencyKey: KEY });
      r.tick();
      expect(await create(r, { idempotencyKey: KEY })).toEqual({ ...first, timings: { queued: 1_000 } });
      expect(idsOf(await r.service.listRuns(OWNER))).toEqual([first.id]);
    });

    test('with scheduling, a repeated request admits no task of the coordinator and dispatches nothing', async () => {
      const input: CreateRunInput = { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: KEY };
      const { scheduling, dispatched } = recordingScheduling();
      // The run of the first delivery has its task of the coordinator. The repeated request changes nothing.
      const r = rig(CONFIGURATION, { scheduling });
      const first = await r.service.createRun(OWNER, input);
      r.tick();
      expect(await r.service.createRun(OWNER, input)).toEqual({ ...first, timings: { queued: 1_000 } });
      expect(r.calls.filter((call) => call === 'tasks.admit')).toHaveLength(1);
      expect(dispatched.map((task) => task.runId)).toEqual([first.id]);
      // The run of the first delivery has no task: a service without scheduling made it. The repeated request makes
      // no task, and the reconciler of a worker gives the run its coordinator.
      const alone = rig();
      const withoutTask = await alone.service.createRun(OWNER, input);
      alone.tick();
      const later = createResearchService({ store: alone.store, configuration: CONFIGURATION, scheduling, identity: { newRunId: () => 'run_late', now: () => AT } });
      expect(await later.createRun(OWNER, input)).toEqual({ ...withoutTask, timings: { queued: 1_000 } });
      expect([await alone.store.tasks.listOpen(), dispatched.map((task) => task.runId)]).toEqual([[], [first.id]]);
    });

    test('a repeated request returns the run as it is now', async () => {
      const r = rig();
      const first = await create(r, { idempotencyKey: KEY });
      await r.service.advanceRun(first.id, { to: 'researching' });
      await r.service.setPlan(first.id, { plan: TOLL_PLAN });
      await r.service.recordEvidence(first.id, batchOf(first.id, TOLL_BATCH));
      await r.service.consolidateEvidence(first.id);
      r.tick();
      // The run changed after the first request. The repeated request returns the run as it is now, with its cards.
      const again = await create(r, { idempotencyKey: KEY });
      expect(again).toEqual(await r.service.getRun(OWNER, first.id));
      expect(again).toMatchObject({ id: first.id, status: 'researching', updatedAt: AT });
      expect(again.findings).toHaveLength(1);
      expect(first.status).toBe('queued');
    });

    for (const [change, patch] of DIFFERENT) {
      test(`the same key with another ${change} gives idempotency_conflict, and the store keeps the first run`, async () => {
        const r = rig();
        const first = await create(r, { idempotencyKey: KEY });
        const refusal = await refusalOf(() => create(r, { idempotencyKey: KEY, ...patch }));
        expect(refusal.code).toBe('idempotency_conflict');
        expect(refusal.message).toContain(KEY);
        expect(idsOf(await r.service.listRuns(OWNER))).toEqual([first.id]);
      });
    }

    test('the hash covers the four values of the effective request', () => {
      const params: RunParams = {
        topic: TOPIC,
        depth: 'quick',
        optimizeFor: 'balanced',
        harness: { type: 'massively_parallel', reportWriterMode: 'default', maxCostUsd: 0.3 },
      };
      const hash = requestHashOf(params);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      const others: RunParams[] = [
        { ...params, topic: `${TOPIC} ` },
        { ...params, depth: 'deep' },
        { ...params, optimizeFor: 'latency' },
        { ...params, harness: { ...params.harness, reportWriterMode: 'sota' } },
        { ...params, harness: { ...params.harness, maxCostUsd: 0.31 } },
        { ...params, harness: { type: 'massively_parallel', reportWriterMode: 'default' } },
      ];
      expect(new Set([hash, ...others.map(requestHashOf)]).size).toBe(others.length + 1);
      // The keys of the request are in the lexical order in the hash. Another order of the same values has the same hash.
      const otherOrder: RunParams = { ...params, harness: { maxCostUsd: 0.3, type: 'massively_parallel', reportWriterMode: 'default' } };
      expect(requestHashOf(otherOrder)).toBe(hash);
      // The form of the hash is stable, so that a repeated request finds its run after a new version of the service.
      const canonical = `{"depth":"quick","harness":{"maxCostUsd":0.3,"reportWriterMode":"default","type":"massively_parallel"},"optimizeFor":"balanced","topic":"${TOPIC}"}`;
      expect(hash).toBe(createHash('sha256').update(canonical, 'utf8').digest('hex'));
    });

    test('requests that differ only in the form give the same run', async () => {
      const r = rig();
      const first = await create(r, { idempotencyKey: KEY });
      const same: Record<string, unknown>[] = [
        { depth: 'quick', optimizeFor: 'balanced', harness: { type: 'massively_parallel', reportWriterMode: 'default' } },
        { topic: `  ${TOPIC}\t` },
      ];
      for (const patch of same) expect(await create(r, { idempotencyKey: KEY, ...patch })).toEqual(first);
      expect(idsOf(await r.service.listRuns(OWNER))).toEqual([first.id]);
    });

    test('the key is scoped to the owner', async () => {
      const r = rig();
      const first = await create(r, { idempotencyKey: KEY });
      const ofOther = await create(r, { idempotencyKey: KEY }, OTHER);
      expect(ofOther.id).not.toBe(first.id);
      expect(idsOf(await r.service.listRuns(OWNER))).toEqual([first.id]);
      expect(idsOf(await r.service.listRuns(OTHER))).toEqual([ofOther.id]);
    });

    test('a key that the contract does not accept is a bad request at idempotencyKey, and the store keeps no run', async () => {
      const r = rig();
      const cases: [key: unknown, reason: ContractIssueReason][] = [
        ['abc', 'too_small'],
        [' '.repeat(CONTRACT_LIMITS.idempotencyKeyMinChars), 'blank_text'],
        ['k'.repeat(CONTRACT_LIMITS.idempotencyKeyMaxChars + 1), 'too_big'],
        [42, 'invalid_type'],
        [undefined, 'invalid_type'],
      ];
      for (const [idempotencyKey, reason] of cases) {
        const refusal = await refusalOf(() => create(r, { idempotencyKey }));
        expect(refusal.code, String(idempotencyKey)).toBe('invalid_request');
        expect(refusal.path).toBe('idempotencyKey');
        expect(refusal.issues?.map((issue) => issue.reason)).toContain(reason);
      }
      expect(await r.service.listRuns(OWNER)).toEqual({ runs: [], nextCursor: null });
    });
  });

  describe('the admission of a request', () => {
    const CODES: readonly AdmissionErrorCode[] = [
      'invalid_request',
      'request_too_large',
      'unknown_mode',
      'writer_mode_unavailable',
      'limits_below_minimum',
      'run_not_terminal',
    ];
    /** Each case: the change of the request, the reason of the domain and the location of the value. */
    const REFUSED: [name: string, patch: Record<string, unknown>, code: AdmissionErrorCode, path: string][] = [
      ['a blank topic', { topic: ' \n ' }, 'invalid_request', 'topic'],
      ['a topic that is not text', { topic: 42 }, 'invalid_request', 'topic'],
      ['a topic over the limit of the contract', { topic: 'x'.repeat(CONTRACT_LIMITS.topicChars + 1) }, 'request_too_large', 'topic'],
      ['an unknown depth', { depth: 'standard' }, 'unknown_mode', 'depth'],
      ['a harness of another type', { harness: { type: 'single_agent' } }, 'unknown_mode', 'harness.type'],
      ['an unknown value of optimizeFor', { optimizeFor: 'cost' }, 'invalid_request', 'optimizeFor'],
      ['an unknown report writer mode', { harness: { type: 'massively_parallel', reportWriterMode: 'frontier' } }, 'invalid_request', 'harness.reportWriterMode'],
      ['a fractional branch limit', { harness: { type: 'massively_parallel', maxBranches: 2.5 } }, 'invalid_request', 'harness.maxBranches'],
      ['a search request limit given as text', { harness: { type: 'massively_parallel', maxSearchRequests: '10' } }, 'invalid_request', 'harness.maxSearchRequests'],
      ['a negative wall-clock limit', { harness: { type: 'massively_parallel', maxWallClockMs: -1 } }, 'invalid_request', 'harness.maxWallClockMs'],
      ['a zero cost limit', { harness: { type: 'massively_parallel', maxCostUsd: 0 } }, 'invalid_request', 'harness.maxCostUsd'],
      ['a cost limit below the minimum', { harness: { type: 'massively_parallel', maxCostUsd: 0.001 } }, 'limits_below_minimum', 'harness.maxCostUsd'],
      ['a wall-clock limit below the minimum', { harness: { type: 'massively_parallel', maxWallClockMs: 10_000 } }, 'limits_below_minimum', 'harness.maxWallClockMs'],
      ['a research deadline below the minimum work', { harness: { type: 'massively_parallel', researchDeadlineMs: 2_000 } }, 'limits_below_minimum', 'harness.researchDeadlineMs'],
    ];

    test('the table has one typed error of the service for each reason of the admission', () => {
      expect(Object.keys(ADMISSION_ERRORS).sort()).toEqual([...CODES].sort());
      expect(new Set(Object.values(ADMISSION_ERRORS)).size).toBe(CODES.length);
    });

    for (const [name, patch, code, path] of REFUSED) {
      test(`gives the typed error of the run domain for ${name}`, async () => {
        const r = rig();
        const input = { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: KEY, ...patch };
        const domain = admitRun(OWNER, input as RunRequestInput, runPolicyOf(CONFIGURATION), { id: 'run_001', createdAt: AT });
        if (domain.success) throw new Error('The admission of the run domain accepted the request.');
        const refusal = await refusalOf(() => r.service.createRun(OWNER, input as CreateRunInput));
        expect({ code: refusal.code, path: refusal.path, minimum: refusal.minimum, message: refusal.message }).toEqual({
          code: domain.error.code,
          path: domain.error.path,
          minimum: domain.error.minimum,
          message: domain.error.message,
        });
        expect([domain.error.code, domain.error.path]).toEqual([code, path]);
        expect(refusal.code).toBe(ADMISSION_ERRORS[code]);
        // The location and the least value stay on the error, for the problem response.
        expect(refusal.minimum).toBe(domain.error.minimum);
        expect(await r.service.listRuns(OWNER)).toEqual({ runs: [], nextCursor: null });
      });
    }

    test('gives the typed error of the run domain for a request that is not an object', async () => {
      const r = rig();
      const domain = admitRun(OWNER, null as never, runPolicyOf(CONFIGURATION), { id: 'run_001', createdAt: AT });
      if (domain.success) throw new Error('The admission of the run domain accepted the request.');
      const refusal = await refusalOf(() => r.service.createRun(OWNER, null as never));
      expect([refusal.code, refusal.path, refusal.message]).toEqual([domain.error.code, domain.error.path, domain.error.message]);
      expect([refusal.code, refusal.path]).toEqual(['invalid_request', '']);
      expect(await r.service.listRuns(OWNER)).toEqual({ runs: [], nextCursor: null });
    });

    test('an unavailable report writer mode is rejected with a clear error, and the store keeps no run', async () => {
      const r = rig(DEFAULT_ONLY);
      const refusal = await refusalOf(() => create(r, { harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }));
      expect(refusal.code).toBe('writer_mode_unavailable');
      expect(refusal.path).toBe('harness.reportWriterMode');
      // The error names the refused value, its location and the modes that the deployment offers.
      expect(refusal.message).toBe('reportWriterMode "sota" is not available in this deployment. Available modes: default.');
      expect(await r.service.listRuns(OWNER)).toEqual({ runs: [], nextCursor: null });
      // A deployment that offers the mode accepts the same request.
      const accepted = await create(rig(), { harness: { type: 'massively_parallel', reportWriterMode: 'sota' } });
      expect(accepted.harness.reportWriterMode).toBe('sota');
    });

    test('a topic that is only a credential is refused with a typed error before the store writes the run', async () => {
      // Each new round of the coordinator would meet the refusal of the store, so the service refuses the topic.
      for (const topic of ['sk-ant-0123456789abcdef0123456789abcdef0123456789', 'Bearer abcdefghijklmnopqrstuvwxyz0123456789', 'https://user:password@example.test/page']) {
        const r = rig();
        const refusal = await refusalOf(() => create(r, { topic }));
        expect([refusal.code, refusal.path]).toEqual(['invalid_request', 'topic']);
        // The message states no part of the credential.
        expect(refusal.message).not.toContain(topic);
        expect(await r.service.listRuns(OWNER)).toEqual({ runs: [], nextCursor: null });
      }
      // A research topic that starts with the word `Bearer` is a question.
      const topic = 'Bearer bonds vs registered bonds for a treasury hedge';
      expect((await create(rig(), { topic })).topic).toBe(topic);
    });

    test('run_not_terminal has its entry in the table, and no use case makes it at this revision', () => {
      expect(ADMISSION_ERRORS.run_not_terminal).toBe('run_not_terminal');
      // A retry starts a new run for a terminal run. The API of spec.md §8.3 has no retry endpoint, so the service has no retry use case.
      const useCases = Object.keys(rig().service as unknown as Record<string, unknown>);
      expect(useCases.filter((name) => /retry/i.test(name))).toEqual([]);
    });
  });

  describe('the ownership of a run', () => {
    /** Each use case of a client, with the owner and the run as its first two arguments. */
    const USES: [name: string, use: (r: Rig, ownerId: string, runId: string) => Promise<unknown>][] = [
      ['getRun', (r, ownerId, runId) => r.service.getRun(ownerId, runId)],
      ['listSources', (r, ownerId, runId) => r.service.listSources(ownerId, runId)],
      ['listEvents', (r, ownerId, runId) => r.service.listEvents(ownerId, runId)],
      ['getReport', (r, ownerId, runId) => r.service.getReport(ownerId, runId)],
      ['finalizeRun', (r, ownerId, runId) => r.service.finalizeRun(ownerId, runId)],
      ['cancelRun', (r, ownerId, runId) => r.service.cancelRun(ownerId, runId)],
      ['deleteRun', (r, ownerId, runId) => r.service.deleteRun(ownerId, runId)],
    ];

    test('each use case of a client refuses the run of another owner with not_found, and the run does not change', async () => {
      const r = rig();
      const run = await researched(r);
      const report = { ...reportArtifactFixture, id: 'report_1', runId: run.id, createdAt: AT };
      await r.store.reports.saveReport(report);
      const before = await r.service.getRun(OWNER, run.id);
      const eventsBefore = await r.service.listEvents(OWNER, run.id);
      const sourcesBefore = await r.service.listSources(OWNER, run.id);
      const { id } = run;

      for (const [name, use] of USES) expect((await refusalOf(() => use(r, OTHER, id))).code, name).toBe('not_found');
      // The list of another owner does not have the run, also when the list starts at the position of the run.
      expect(await r.service.listRuns(OTHER)).toEqual({ runs: [], nextCursor: null });
      expect(await r.service.listRuns(OTHER, { cursor: { createdAt: run.createdAt, id } })).toEqual({ runs: [], nextCursor: null });

      // The run, its events, its sources and its report are as they were.
      expect(await r.service.getRun(OWNER, id)).toEqual(before);
      expect(await r.service.listEvents(OWNER, id)).toEqual(eventsBefore);
      expect(await r.service.listSources(OWNER, id)).toEqual(sourcesBefore);
      expect(await r.service.getReport(OWNER, id)).toEqual(report);
      expect(await storedRun(r, id)).toMatchObject({ status: 'researching', finalizeRequested: false });
    });

    test('the refusal is the same for the run of another owner and for a run that does not exist', async () => {
      const r = rig();
      const { id } = await create(r);
      for (const [name, use] of USES) {
        const ofOther = await refusalOf(() => use(r, OTHER, id));
        const unknown = await refusalOf(() => use(r, OWNER, 'run_unknown'));
        expect([ofOther.code, ofOther.message.replace(id, '<id>')], name).toEqual([
          unknown.code,
          unknown.message.replace('run_unknown', '<id>'),
        ]);
      }
      expect((await storedRun(r, id)).status).toBe('queued');
    });

    test('the store of one owner sees no run of another owner, and each write of that store refuses', async () => {
      const r = rig();
      const run = await researched(r);
      const ledger = await storedLedger(r, run.id);
      const report = { ...reportArtifactFixture, id: 'report_1', runId: run.id, createdAt: AT };
      await r.store.reports.saveReport(report);
      const foreign = r.store.forOwner(OTHER);
      const event: RunEventPayload = { type: 'run.phase', phase: 'checking' };
      expect(await foreign.runs.find(run.id)).toBeNull();
      expect(await foreign.runs.list({ limit: 10 })).toEqual({ runs: [], nextBefore: null });
      expect(await foreign.events.listAfter(run.id, 0, 10)).toEqual([]);
      expect(await foreign.evidence.listSources(run.id)).toEqual([]);
      expect(await foreign.evidence.findContent(run.id, 'src_district')).toBeNull();
      expect(await foreign.reports.findLatestReport(run.id)).toBeNull();

      const writes: [name: string, write: () => Promise<unknown>][] = [
        ['lock', () => foreign.runs.lock(run.id)],
        ['update', () => foreign.runs.update(run.id, cancelRun)],
        ['delete', () => foreign.runs.delete(run.id)],
        ['append', () => foreign.events.append(run.id, [event], { at: AT })],
        ['saveLedger', () => foreign.evidence.saveLedger(ledger)],
        ['saveCaptures', () => foreign.evidence.saveCaptures(run.id, [])],
      ];
      for (const [name, write] of writes) {
        const error = await errorOf(write);
        expect(error, name).not.toBeInstanceOf(ServiceError);
        expect(error.code, name).toBe('not_found');
      }

      // The owner reads each record of the run.
      const own = r.store.forOwner(OWNER);
      expect((await own.runs.find(run.id))?.run.id).toBe(run.id);
      expect(await own.events.listAfter(run.id, 0, 10)).toHaveLength(2);
      expect(await own.evidence.listSources(run.id)).toHaveLength(1);
      expect(await own.evidence.findContent(run.id, 'src_district')).toBe(DISTRICT_CONTENT);
      expect(await own.reports.findLatestReport(run.id)).toEqual(report);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(2);
    });

    test('the identity and the run id are typed input', async () => {
      const r = rig();
      const run = await create(r);
      for (const ownerId of ['', '   ', 42, null]) {
        const refusal = await refusalOf(() => r.service.getRun(ownerId as string, run.id));
        expect(refusal.code).toBe('invalid_request');
        expect(refusal.path).toBe('ownerId');
      }
      for (const runId of ['', '  ', 42, null]) {
        const refusal = await refusalOf(() => r.service.getRun(OWNER, runId as string));
        expect(refusal.code).toBe('invalid_request');
        expect(refusal.path).toBe('runId');
      }
      expect((await r.service.getRun(OWNER, run.id)).id).toBe(run.id);
    });
  });

  describe('the list of the runs', () => {
    /** Makes `count` runs of the owner, one second apart. The first run is at `AT`. */
    async function runsOf(r: Rig, count: number): Promise<string[]> {
      const ids: string[] = [];
      for (let index = 0; index < count; index += 1) {
        ids.push((await create(r)).id);
        r.tick();
      }
      return ids;
    }
    const page = (r: Rig, limit: number, cursor?: RunCursor) =>
      r.service.listRuns(OWNER, cursor === undefined ? { limit } : { limit, cursor });

    test('returns the runs of the owner, the newest first, one page after the other', async () => {
      const r = rig();
      await runsOf(r, 5);
      await create(r, {}, OTHER);
      const first = await page(r, 2);
      expect(idsOf(first)).toEqual(['run_005', 'run_004']);
      const second = await page(r, 2, first.nextCursor ?? undefined);
      expect(idsOf(second)).toEqual(['run_003', 'run_002']);
      const third = await page(r, 2, second.nextCursor ?? undefined);
      expect(idsOf(third)).toEqual(['run_001']);
      expect(third.nextCursor).toBeNull();
      expect([first.nextCursor, second.nextCursor]).toEqual([
        { createdAt: at(3), id: 'run_004' },
        { createdAt: at(1), id: 'run_002' },
      ]);
    });

    test('a page that ends at the last run has no cursor, also when the page is full', async () => {
      const r = rig();
      await runsOf(r, 4);
      // `nextCursor` is `null` on the last page (`ResearchRunList` in the published document). A client then stops.
      expect([idsOf(await page(r, 4)), (await page(r, 4)).nextCursor]).toEqual([['run_004', 'run_003', 'run_002', 'run_001'], null]);
      expect((await page(r, 3)).nextCursor).toEqual({ createdAt: at(1), id: 'run_002' });
      const first = await page(r, 2);
      const second = await page(r, 2, first.nextCursor ?? undefined);
      expect([idsOf(second), second.nextCursor]).toEqual([['run_002', 'run_001'], null]);
      // The page of an owner without a run is empty and has no cursor.
      expect(await r.service.listRuns(OTHER)).toEqual({ runs: [], nextCursor: null });
    });

    test('a new run does not move a run of an earlier page', async () => {
      const r = rig();
      const ids = await runsOf(r, 4);
      const first = await page(r, 3);
      const created = await create(r);
      const rest = await page(r, 3, first.nextCursor ?? undefined);
      // The pages have the four runs of the start in the order of the list. The new run is before the first page.
      expect([...idsOf(first), ...idsOf(rest)]).toEqual([...ids].reverse());
      expect(idsOf(await page(r, 10))).toEqual([created.id, ...[...ids].reverse()]);
    });

    test('runs with the same creation time are in the order of their identifier, the newest first', async () => {
      const r = rig();
      await runsOf(r, 1);
      await create(r);
      await create(r);
      expect(idsOf(await page(r, 20))).toEqual(['run_003', 'run_002', 'run_001']);
    });

    test('a deleted run is not in the list', async () => {
      const r = rig();
      const [first, second] = await runsOf(r, 2);
      await r.service.deleteRun(OWNER, first);
      expect(idsOf(await page(r, 20))).toEqual([second]);
    });

    test('each run of a page is a snapshot with its effective request, its limits and its cards', async () => {
      const r = rig();
      await researched(r, { depth: 'deep' });
      const [snapshot] = (await page(r, 20)).runs;
      expect(snapshot).toEqual(await r.service.getRun(OWNER, snapshot.id));
      expect(snapshot.findings).toHaveLength(1);
      expect(snapshot.limits.maxCostUsd).toBe(RESEARCH_MODE_PRESETS.deep.maxCostUsd);
    });

    test('the default page has 20 runs and the largest page has 100, as the published document says', async () => {
      expect(publishedParameter('Limit')).toMatchObject({ schema: { default: 20, minimum: 1, maximum: 100 } });
      const r = rig();
      await runsOf(r, 25);
      const first = await r.service.listRuns(OWNER);
      expect(first.runs).toHaveLength(20);
      const rest = await r.service.listRuns(OWNER, { cursor: first.nextCursor ?? undefined });
      expect(rest.runs).toHaveLength(5);
      expect(rest.nextCursor).toBeNull();
      expect((await page(r, 100)).runs).toHaveLength(25);
    });

    test('the limit and the cursor of the page are typed input', async () => {
      const r = rig();
      await create(r);
      for (const limit of [0, 101, 2.5, '10', null]) {
        const refusal = await refusalOf(() => r.service.listRuns(OWNER, { limit } as never));
        expect(refusal.code).toBe('invalid_request');
        expect(refusal.path).toBe('limit');
      }
      const cursors: [cursor: unknown, path: string][] = [
        ['garbage', 'cursor'],
        [{ createdAt: AT, id: '' }, 'cursor.id'],
        [{ createdAt: '2026-11-29', id: 'run_001' }, 'cursor.createdAt'],
        [{ id: 'run_001' }, 'cursor.createdAt'],
        // The cursor has two members: an unknown member is a problem of the cursor.
        [{ createdAt: AT, id: 'run_001', extra: true }, 'cursor'],
      ];
      for (const [cursor, path] of cursors) {
        const refusal = await refusalOf(() => r.service.listRuns(OWNER, { cursor } as never));
        expect(refusal.code).toBe('invalid_request');
        expect(refusal.path).toBe(path);
      }
      // An unknown member of the page input is a problem of the whole input.
      for (const input of [null, 'later', 7, { limit: 1, extra: true }]) {
        expect((await refusalOf(() => r.service.listRuns(OWNER, input as never))).code).toBe('invalid_request');
      }
      expect((await refusalOf(() => r.service.listRuns(OWNER, { limit: 1, extra: true } as never))).path).toBe('');
      expect((await page(r, 1)).runs).toHaveLength(1);
    });
  });

  describe('the events and the report of a run', () => {
    test('snapshots keep progress at their watermark and report stage times, coverage and usage after completion', async () => {
      const attempts = new InMemoryProviderAttemptLedger();
      const r = rig(CONFIGURATION, { usage: { summarize: async (id) => runUsageOf(await attempts.summarize(id)) } });
      const { id } = await create(r);
      const initial = await r.service.getRun(OWNER, id);
      expect(initial).not.toHaveProperty('phase');
      expect(initial.stats).toEqual({ activeBranches: 0, sourcesExamined: 0, findings: 0 });
      expect(initial.deadlineAt).toBeNull();

      r.tick(250);
      await r.service.advanceRun(id, { to: 'researching' });
      // The deadline is the wall clock of the run from its creation. It stays after the run ends.
      const deadlineAt = new Date(Date.parse(initial.createdAt) + initial.limits.maxWallClockMs).toISOString();
      expect(deadlineAt).toBe(at(60));
      expect((await r.service.getRun(OWNER, id)).deadlineAt).toBe(deadlineAt);
      await r.service.setPlan(id, { plan: TOLL_PLAN });
      expect((await r.service.getRun(OWNER, id)).coverage).toEqual({ requiredQuestions: 1, missing: 1, covered: 0, partial: 0 });
      await r.service.recordEvidence(id, batchOf(id, TOLL_BATCH));
      await r.service.consolidateEvidence(id);
      await r.service.publishEvents(id, [
        { type: 'run.phase', phase: 'discovering' },
        { type: 'run.stats', activeBranches: 2, sourcesExamined: 1, findings: 0 },
      ]);
      const previous = await r.service.getRun(OWNER, id);
      const stats = { activeBranches: 0, sourcesExamined: 3, findings: 1 };
      await r.service.publishEvents(id, [{ type: 'run.phase', phase: 'checking' }, { type: 'run.stats', ...stats }]);
      expect(previous.phase).toBe('discovering');
      expect(previous.stats.activeBranches).toBe(2);
      expect((await r.service.getRun(OWNER, id)).eventWatermark).toBe(previous.eventWatermark + 2);

      const charge = async (provider: string, outcome?: AttemptOutcome) => {
        const attempt = await attempts.startAttempt({
          runId: id, taskId: 'task', traceId: 'trace', reservationId: provider, provider, model: 'model',
          operation: 'plan', startedAtMs: 1, deadlineMs: 100, timeoutMs: 99,
          reservation: { costMicroUsd: 500, requests: 1 },
        });
        if (outcome !== undefined) await attempts.finishAttempt(attempt.id, outcome);
      };
      await charge('first', { status: 'succeeded', endedAtMs: 2, charge: { kind: 'reported', costMicroUsd: 400 }, usage: { inputTokens: 7, outputTokens: 3 } });
      await charge('second', { status: 'succeeded', endedAtMs: 2, charge: { kind: 'estimated', costMicroUsd: 200 }, usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1 } });
      await charge('third');

      r.tick(500);
      await r.service.stopResearch(id, { reason: 'sufficient' });
      r.tick(750);
      await r.service.advanceRun(id, { to: 'verifying' });
      r.tick(1_000);
      await r.service.advanceRun(id, { to: 'completed' });
      const completed = await r.service.getRun(OWNER, id);
      expect(completed).toMatchObject({
        phase: 'checking', stats, stopReason: 'sufficient', deadlineAt,
        timings: { queued: 250, researching: 500, synthesizing: 750, verifying: 1_000 },
        coverage: { requiredQuestions: 1, missing: 0, covered: 1, partial: 0 },
        usage: {
          inputTokens: 11, outputTokens: 5, cacheReadTokens: 1,
          reportedCostUsd: 0.0004, estimatedCostUsd: 0.0006, pendingReservationCostUsd: 0.0005,
          sources: new Set(TOLL_BATCH.sources.map(({ url }) => url)).size,
          models: { model: { inputTokens: 11, outputTokens: 5, cacheReadTokens: 1 } },
        },
      });
      r.tick(5_000);
      expect(await r.service.getRun(OWNER, id)).toEqual(completed);
      const reads = r.calls.length;
      expect((await r.service.listRuns(OWNER)).runs).toEqual([completed]);
      expect(r.calls.slice(reads)).not.toContain('events.listAfter');
      expect(r.calls.slice(reads)).not.toContain('events.latest');
    });

    test('the store measures the time of a run on its own clock, and it writes that time on the clock of the service that made the run', async () => {
      // The store reads the clock of the test. Each service reads a clock one minute from it.
      const r = rig();
      const MINUTE = 60;
      const madeBy = async (offset: number) => {
        const service = createResearchService({ store: r.store, configuration: CONFIGURATION, identity: { newRunId: () => `run_${offset}`, now: () => at(offset) } });
        const input: CreateRunInput = { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: `key-clock-${offset}` };
        const { id } = await service.createRun(OWNER, input);
        const received = await r.service.getRun(OWNER, id);
        r.tick(2_000);
        await r.service.advanceRun(id, { to: 'researching' });
        return { received, started: await r.service.getRun(OWNER, id) };
      };
      const behind = await madeBy(-MINUTE);
      const ahead = await madeBy(MINUTE);
      // The creation and the receipt of a run are at the same time on the clock of the service that made the run.
      expect([behind.received.createdAt, behind.received.updatedAt, ahead.received.createdAt, ahead.received.updatedAt]).toEqual([at(-MINUTE), at(-MINUTE), at(MINUTE), at(MINUTE)]);
      expect([behind.received.timings, ahead.received.timings]).toEqual([{ queued: 0 }, { queued: 0 }]);
      // The store measured two seconds in the queue on its clock. Each time of the run is on the clock of its service.
      expect([behind.started.timings, ahead.started.timings]).toEqual([{ queued: 2_000, researching: 0 }, { queued: 2_000, researching: 0 }]);
      expect([behind.started.updatedAt, ahead.started.updatedAt]).toEqual([at(-MINUTE + 2), at(MINUTE + 2)]);
    });

    test('a run with an attempt that ended with an uncertain charge states that charge apart in its usage', async () => {
      const attempts = new InMemoryProviderAttemptLedger();
      const r = rig(CONFIGURATION, { usage: { summarize: async (id) => runUsageOf(await attempts.summarize(id)) } });
      const { id } = await create(r);
      const start = (reservationId: string) =>
        attempts.startAttempt({
          runId: id, taskId: 'task', traceId: 'trace', reservationId, provider: 'fixture', model: 'model',
          operation: 'plan', startedAtMs: 1, deadlineMs: 100, timeoutMs: 99,
          reservation: { costMicroUsd: 500, requests: 1 },
        });
      // This call ended before its request left the process. Its reservation is no charge.
      const unsent = await start('unsent');
      await attempts.finishAttempt(unsent.id, {
        status: 'failed', endedAtMs: 2, charge: { kind: 'none', costMicroUsd: 0 },
        error: { code: 'cancelled', message: 'The call was cancelled before its request.', sent: false, retryable: false },
      });
      // This call reached its provider, and the provider stated no charge. Its reservation is a charge that is not known.
      const timeout = await start('timeout');
      await attempts.finishAttempt(timeout.id, {
        status: 'failed', endedAtMs: 3, charge: { kind: 'uncertain', costMicroUsd: 500 },
        error: { code: 'timeout', message: 'The provider did not answer in time.', sent: true, retryable: true },
      });

      // The uncertain charge is in no other sum: the known charge and the pending reservations are zero.
      expect((await r.service.getRun(OWNER, id)).usage).toEqual({
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0.0005, pendingReservationCostUsd: 0,
        sources: 0, models: { model: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } },
        breakdown: [{
          provider: 'fixture', operation: 'plan', model: 'model',
          attempts: 2, succeeded: 0, failed: 2,
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
          reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0.0005, pendingReservationCostUsd: 0,
        }],
      });
      expect((await r.service.listRuns(OWNER)).runs[0]?.usage.uncertainCostUsd).toBe(0.0005);
    });

    test('a batch of events gives its last phase and its last stats to the snapshot, and two captures of one page count as one source', async () => {
      const r = rig();
      const { id } = await create(r);
      await r.service.advanceRun(id, { to: 'researching' });
      // The batch has two events of each type. The snapshot has the last one of each.
      await r.service.publishEvents(id, [
        { type: 'run.phase', phase: 'discovering' },
        { type: 'run.stats', activeBranches: 4, sourcesExamined: 9, findings: 7 },
        { type: 'run.stats', activeBranches: 1, sourcesExamined: 0, findings: 0 },
        { type: 'run.phase', phase: 'checking' },
      ]);
      expect(await r.service.getRun(OWNER, id)).toMatchObject({ phase: 'checking', stats: { activeBranches: 1, sourcesExamined: 0, findings: 0 } });
      expect(await r.store.runs.find(id)).toMatchObject({ phase: 'checking', stats: { activeBranches: 1, sourcesExamined: 0, findings: 0 } });

      // The second capture is at the same link as the first, with other content. It is a source of its own.
      const changed = 'The district changed the toll on Tuesday.';
      const again: SourceSpec = { ...DISTRICT, id: 'src_district_again', content: `${DISTRICT_CONTENT}\n${changed}` };
      await r.service.setPlan(id, { plan: TOLL_PLAN });
      const recorded = await r.service.recordEvidence(id, batchOf(id, {
        taskKey: 'branch_a:2', branchId: 'branch_a', sources: [DISTRICT, again],
        claims: [TOLL, { text: changed, quotes: [['src_district_again', changed]] }],
      }));
      expect(recorded).toMatchObject({ outcome: 'applied', accepted: { sources: 2 } });
      // The usage counts the distinct pages that the run examined.
      expect([(await r.service.getRun(OWNER, id)).usage.sources, (await r.service.listSources(OWNER, id)).length]).toEqual([1, 2]);
    });

    test('the head of a run states the time of the synthesis, and not the time of the verification: the loader of the worker gets that time', async () => {
      const r = rig();
      const { id } = await create(r);
      const researching = await r.service.advanceRun(id, { to: 'researching' });
      // A run that did not start its synthesis has no time of synthesis in its head.
      expect(await r.store.runs.head(id)).toEqual({ run: researching });
      // The clock of the rig starts at `AT`. The synthesis starts 2,000 ms after the creation of the run.
      r.tick(2_000);
      const synthesizing = await r.service.stopResearch(id, { reason: 'sufficient' });
      expect(synthesizing.status).toBe('synthesizing');
      const synthesisStartedAt = Date.parse(AT) + 2_000;
      expect(await r.store.runs.head(id)).toEqual({ run: synthesizing, synthesisStartedAt });
      r.tick(5_000);
      // The run is in `verifying`, 5,000 ms after the start of its synthesis. The head keeps the time of the synthesis.
      const verifying = await r.service.advanceRun(id, { to: 'verifying' });
      expect(await r.store.runs.head(id)).toEqual({ run: verifying, synthesisStartedAt });
      expect((await r.service.loadRun(id)).synthesisStartedAt).toBe(synthesisStartedAt);
    });

    test('come in the order of the sequence, and each passes the schema of the contract', async () => {
      const r = rig();
      const { id } = await create(r);
      r.tick();
      await r.service.advanceRun(id, { to: 'researching' });
      r.tick();
      await r.service.publishEvents(id, [
        { type: 'run.phase', phase: 'discovering' },
        { type: 'run.stats', activeBranches: 2, sourcesExamined: 0, findings: 0 },
      ]);
      r.tick();
      await r.service.setPlan(id, { plan: TOLL_PLAN });
      r.tick();
      await r.service.recordEvidence(id, batchOf(id, TOLL_BATCH));
      r.tick();
      await r.service.consolidateEvidence(id);
      r.tick();
      await r.service.stopResearch(id, { reason: 'sufficient' });
      r.tick();
      await r.service.advanceRun(id, { to: 'verifying' });
      r.tick();
      await r.service.advanceRun(id, { to: 'completed' });

      const events = await r.service.listEvents(OWNER, id);
      expect(events.map((event) => [event.seq, event.type])).toEqual([
        [1, 'run.started'],
        [2, 'run.phase'],
        [3, 'run.stats'],
        [4, 'finding.upserted'],
        [5, 'run.terminal'],
      ]);
      for (const event of events) expect(parseContract(RunEventSchema, event)).toEqual(event);
      expect(events[0]).toEqual({ type: 'run.started', startedAt: at(1), runId: id, seq: 1, createdAt: at(1) });
      expect(events.at(-1)).toEqual({ type: 'run.terminal', status: 'completed', runId: id, seq: 5, createdAt: at(8) });
      expect((await r.service.getRun(OWNER, id)).eventWatermark).toBe(5);
    });

    test('a page starts after the sequence that the client has, and has at most limit events', async () => {
      const r = rig();
      const run = await researched(r);
      const first = await r.service.listEvents(OWNER, run.id);
      expect(first).toHaveLength(2);
      expect(await r.service.listEvents(OWNER, run.id, { afterSeq: 1 })).toEqual(first.slice(1));
      expect(await r.service.listEvents(OWNER, run.id, { afterSeq: 2 })).toEqual([]);
      await r.service.publishEvents(run.id, [{ type: 'run.phase', phase: 'writing' }]);
      const all = await r.service.listEvents(OWNER, run.id);
      expect(all).toHaveLength(3);
      expect(await r.service.listEvents(OWNER, run.id, { limit: 2 })).toEqual(all.slice(0, 2));
      expect(await r.service.listEvents(OWNER, run.id, { limit: 2, afterSeq: 2 })).toEqual(all.slice(2));
    });

    test('the default page has 20 events and the largest page has 100, as the published document says', async () => {
      expect(publishedParameter('Limit')).toMatchObject({ schema: { default: 20, minimum: 1, maximum: 100 } });
      expect(publishedParameter('After')).toMatchObject({ schema: { minimum: 0 } });
      const r = rig();
      const run = await create(r);
      const payloads: RunEventPayload[] = Array.from({ length: 125 }, (_, index) => ({
        type: 'run.stats',
        activeBranches: index,
        sourcesExamined: index,
        findings: index,
      }));
      await r.service.publishEvents(run.id, payloads);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(20);
      expect((await r.service.listEvents(OWNER, run.id, { limit: 100 })).map((event) => event.seq)[0]).toBe(1);
      const rest = await r.service.listEvents(OWNER, run.id, { limit: 100, afterSeq: 100 });
      expect(rest.map((event) => event.seq)).toEqual(Array.from({ length: 25 }, (_, index) => 101 + index));
    });

    test('a run with no event has an empty list', async () => {
      const r = rig();
      const run = await create(r);
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([]);
    });

    test('the input of the page is typed', async () => {
      const r = rig();
      const run = await create(r);
      const cases: [input: unknown, path: string][] = [
        [{ afterSeq: -1 }, 'afterSeq'],
        [{ afterSeq: 1.5 }, 'afterSeq'],
        [{ afterSeq: '1' }, 'afterSeq'],
        [{ limit: 0 }, 'limit'],
        [{ limit: 101 }, 'limit'],
        // A key that the input does not have is a problem of the whole input.
        [{ after: 1 }, ''],
        [null, ''],
      ];
      for (const [input, path] of cases) {
        const refusal = await refusalOf(() => r.service.listEvents(OWNER, run.id, input as never));
        expect(refusal.code).toBe('invalid_request');
        expect(refusal.path).toBe(path);
      }
    });

    test('the report is null until the run has a report, and is then the report with the highest version', async () => {
      const r = rig();
      const run = await researched(r);
      expect(await r.service.getReport(OWNER, run.id)).toBeNull();
      const first = { ...reportArtifactFixture, id: 'report_1', runId: run.id, version: 1, createdAt: AT };
      const second = { ...first, id: 'report_2', version: 2 };
      await r.store.reports.saveReport(second);
      await r.store.reports.saveReport(first);
      expect(await r.service.getReport(OWNER, run.id)).toEqual(second);
      // A version of the report does not change.
      await r.store.reports.saveReport({ ...first, markdown: '# Another text' });
      expect((await r.service.getReport(OWNER, run.id))?.version).toBe(2);
    });

    test('the sources are the metadata of the sources of the run, and each passes the schema of the contract', async () => {
      const r = rig();
      const run = await create(r);
      expect(await r.service.listSources(OWNER, run.id)).toEqual([]);
      const batch = batchOf(run.id, { ...TOLL_BATCH, sources: [DISTRICT, NEWS], claims: [TOLL, NEWS_TOLL] });
      await r.service.recordEvidence(run.id, batch);
      const sources = await r.service.listSources(OWNER, run.id);
      expect(sources).toEqual(batch.sources.map(({ snapshot }) => snapshot));
      for (const source of sources) expect(parseContract(SourceSnapshotSchema, source)).toEqual(source);
    });
  });

  describe('the finalize action', () => {
    test('stops the research of a run in research and keeps the committed evidence', async () => {
      const r = rig();
      const run = await researched(r);
      const events = await r.service.listEvents(OWNER, run.id);
      const sources = await r.service.listSources(OWNER, run.id);
      r.tick();
      const finalized = await r.service.finalizeRun(OWNER, run.id);
      expect(finalized).toEqual({
        ...run, status: 'synthesizing', stopReason: 'user_finalize', updatedAt: at(1),
        timings: { queued: 0, researching: 1_000, synthesizing: 0 },
      });
      expect(await storedRun(r, run.id)).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize', finalizeRequested: true });
      // The committed evidence stays. The action publishes no event: the coordinator publishes the phases of the report.
      expect(finalized.findings).toEqual(run.findings);
      expect(await r.service.listEvents(OWNER, run.id)).toEqual(events);
      expect(await r.service.listSources(OWNER, run.id)).toEqual(sources);
      expect(await r.service.getReport(OWNER, run.id)).toBeNull();
      // The status, the stop reason and the request changed in one transaction. The same transaction wakes the
      // coordinator of the run, so it goes on with the synthesis at once.
      expect(insideLastTransaction(r.calls)).toEqual(['runs.update', 'tasks.wake']);
    });

    test('admits no new research work after the request: the run does not go back to research', async () => {
      const r = rig();
      const run = await researched(r);
      await r.service.finalizeRun(OWNER, run.id);
      const refusal = await refusalOf(() => r.service.advanceRun(run.id, { to: 'researching' }));
      expect(refusal.code).toBe('illegal_transition');
      // The run continues with its report.
      expect(await r.service.advanceRun(run.id, { to: 'verifying' })).toMatchObject({ status: 'verifying', stopReason: 'user_finalize' });
      expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'verifying', stopReason: 'user_finalize' });
    });

    test('proceeds with the committed evidence: the dossier freezes with the reason user_finalize', async () => {
      const r = rig();
      const run = await researched(r);
      await r.service.finalizeRun(OWNER, run.id);
      const frozen = await r.service.freezeDossier(run.id, { stopReason: 'user_finalize' });
      expect(frozen.frozen).toBe(true);
      expect(frozen.dossier).toMatchObject({ stopReason: 'user_finalize', claims: [{ text: TOLL_CLAIM }] });
    });

    test('a result of a task that was in flight joins the evidence until the freeze', async () => {
      const r = rig();
      const run = await researched(r);
      await r.service.finalizeRun(OWNER, run.id);
      const late = await r.service.recordEvidence(
        run.id,
        batchOf(run.id, { taskKey: 'branch_b:1', branchId: 'branch_b', sources: [NEWS], claims: [NEWS_TOLL] }),
      );
      expect(late.outcome).toBe('applied');
      const frozen = await r.service.freezeDossier(run.id, { stopReason: 'user_finalize' });
      expect(frozen.dossier.sources.map((source) => source.id)).toEqual(['src_district', 'src_news']);
    });

    test('keeps the request on a run that is still queued, and the run stays queued', async () => {
      const r = rig();
      const run = await create(r);
      r.tick();
      expect(await r.service.finalizeRun(OWNER, run.id)).toEqual({ ...run, updatedAt: at(1), timings: { queued: 1_000 } });
      const stored = await storedRun(r, run.id);
      expect(stored).toMatchObject({ status: 'queued', finalizeRequested: true });
      expect(stored.stopReason).toBeUndefined();
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([]);
    });

    test('a run that kept the request admits no research work: its research stops when it starts', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.finalizeRun(OWNER, run.id);
      r.tick();
      const started = await r.service.advanceRun(run.id, { to: 'researching' });
      expect(started).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize', finalizeRequested: true });
      // The research started and did not end. The status and the event changed in one transaction.
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([
        { type: 'run.started', startedAt: at(1), runId: run.id, seq: 1, createdAt: at(1) },
      ]);
      expect(insideLastTransaction(r.calls)).toEqual(['runs.update', 'events.append']);
      expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'synthesizing', stopReason: 'user_finalize', eventWatermark: 1 });
      // The run goes on with its report, as a run does whose research stopped in research.
      expect(await r.service.advanceRun(run.id, { to: 'verifying' })).toMatchObject({ status: 'verifying', stopReason: 'user_finalize' });
      // A request to go back to research is refused.
      expect((await refusalOf(() => r.service.advanceRun(run.id, { to: 'researching' }))).code).toBe('illegal_transition');
    });

    test('is idempotent: a repeated request changes nothing and publishes no event', async () => {
      const r = rig();
      const run = await researched(r);
      const first = await r.service.finalizeRun(OWNER, run.id);
      const mark = r.calls.length;
      r.tick(60_000);
      const later = { ...first, timings: { ...first.timings, synthesizing: 60_000 } };
      expect(await r.service.finalizeRun(OWNER, run.id)).toEqual(later);
      expect(await r.service.finalizeRun(OWNER, run.id)).toEqual(later);
      // Each repeated request read the run and wrote nothing.
      expect(r.calls.slice(mark)).toEqual([
        'transaction.begin',
        'runs.update',
        'transaction.end',
        'transaction.begin',
        'runs.update',
        'transaction.end',
      ]);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(2);
    });

    test('changes nothing on a run whose research stopped, and on a run that ended', async () => {
      const r = rig();
      const synthesizing = await researched(r);
      await r.service.stopResearch(synthesizing.id, { reason: 'deadline' });
      const verifying = await researched(r);
      await r.service.stopResearch(verifying.id, { reason: 'sufficient' });
      await r.service.advanceRun(verifying.id, { to: 'verifying' });
      const ended = await researched(r);
      await r.service.cancelRun(OWNER, ended.id);
      for (const { id } of [synthesizing, verifying, ended]) {
        const current = await r.service.getRun(OWNER, id);
        r.tick();
        const stage = current.status;
        const timings = stage === 'synthesizing' || stage === 'verifying'
          ? { ...current.timings, [stage]: current.timings[stage]! + 1_000 }
          : current.timings;
        expect(await r.service.finalizeRun(OWNER, id)).toEqual({ ...current, timings });
        expect((await storedRun(r, id)).finalizeRequested).toBe(false);
      }
    });

    test('a refusal after the store wrote the change leaves the run as it was', async () => {
      const r = rig();
      const run = await researched(r);
      // The store writes the change. Its result then has a value that the contract refuses.
      r.corrupt('runs.update', (pair: { after: RunView }) => ({ ...pair, after: { ...pair.after, eventWatermark: -1 } }));
      const refusal = await refusalOf(() => r.service.finalizeRun(OWNER, run.id));
      expect(refusal.code).toBe('internal_error');
      expect(await r.service.getRun(OWNER, run.id)).toEqual(run);
      expect(await storedRun(r, run.id)).toMatchObject({ status: 'researching', finalizeRequested: false });
    });
  });

  describe('the cancel action', () => {
    const startResearch = (r: Rig, run: RunSnapshot) => r.service.advanceRun(run.id, { to: 'researching' });
    const stop = (r: Rig, run: RunSnapshot) => r.service.stopResearch(run.id, { reason: 'sufficient' });
    /** Each active status of the run, the stop reason that the run has there, and the steps that reach it. */
    const FROM: [stage: string, stopReason: RunSnapshot['stopReason'], reach: (r: Rig, run: RunSnapshot) => Promise<unknown>][] = [
      ['the queue', undefined, async () => undefined],
      ['research', undefined, startResearch],
      ['synthesis', 'sufficient', async (r, run) => {
        await startResearch(r, run);
        await stop(r, run);
      }],
      ['verification', 'sufficient', async (r, run) => {
        await startResearch(r, run);
        await stop(r, run);
        await r.service.advanceRun(run.id, { to: 'verifying' });
      }],
    ];

    for (const [stage, stopReason, reach] of FROM) {
      test(`stops the whole run from ${stage}: the run is cancelled and run.terminal is the last lifecycle event`, async () => {
        const r = rig();
        const run = await create(r);
        await reach(r, run);
        const eventsBefore = await r.service.listEvents(OWNER, run.id);
        r.tick();
        const cancelled = await r.service.cancelRun(OWNER, run.id);
        expect(cancelled).toMatchObject({ id: run.id, status: 'cancelled', updatedAt: at(1) });
        // A run that stopped its research keeps the reason why it stopped.
        expect(cancelled.stopReason).toBe(stopReason);
        const events = await r.service.listEvents(OWNER, run.id);
        expect(events.slice(0, -1)).toEqual(eventsBefore);
        expect(events.at(-1)).toEqual({ type: 'run.terminal', status: 'cancelled', runId: run.id, seq: eventsBefore.length + 1, createdAt: at(1) });
        expect(cancelled.eventWatermark).toBe(events.length);
        // The status and the event changed in one transaction. The snapshot is read after the event.
        expect(insideLastTransaction(r.calls)).toEqual(['runs.update', 'events.append', 'runs.find']);
        expect((await storedRun(r, run.id)).status).toBe('cancelled');
      });
    }

    test('is idempotent: a repeated cancel returns the cancelled run and appends no second run.terminal', async () => {
      const r = rig();
      const run = await researched(r);
      const first = await r.service.cancelRun(OWNER, run.id);
      const mark = r.calls.length;
      r.tick(60_000);
      expect(await r.service.cancelRun(OWNER, run.id)).toEqual(first);
      expect(await r.service.cancelRun(OWNER, run.id)).toEqual(first);
      // Each repeated request read the run and wrote nothing.
      expect(r.calls.slice(mark)).toEqual([
        'transaction.begin',
        'runs.update',
        'runs.find',
        'transaction.end',
        'transaction.begin',
        'runs.update',
        'runs.find',
        'transaction.end',
      ]);
      expect((await r.service.listEvents(OWNER, run.id)).filter((event) => event.type === 'run.terminal')).toHaveLength(1);
    });

    test('a cancel on a run that ended in another way changes nothing', async () => {
      const r = rig();
      const run = await researched(r);
      await r.service.stopResearch(run.id, { reason: 'sufficient' });
      await r.service.advanceRun(run.id, { to: 'verifying' });
      await r.service.advanceRun(run.id, { to: 'completed' });
      const completed = await r.service.getRun(OWNER, run.id);
      r.tick();
      expect(await r.service.cancelRun(OWNER, run.id)).toEqual(completed);
      expect((await r.service.listEvents(OWNER, run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'completed' });
    });

    test('a late event cannot overwrite a terminal state', async () => {
      const r = rig();
      const run = await researched(r);
      // A second batch waits for its consolidation, and the dossier is not frozen.
      await r.service.recordEvidence(run.id, batchOf(run.id, { taskKey: 'branch_b:1', branchId: 'branch_b', sources: [NEWS], claims: [NEWS_TOLL] }));
      await r.service.finalizeRun(OWNER, run.id);
      const cancelled = await r.service.cancelRun(OWNER, run.id);
      const before = await r.service.getRun(OWNER, run.id);
      const events = await r.service.listEvents(OWNER, run.id);
      const ledger = await storedLedger(r, run.id);
      expect(ledger.pending).toBe(true);
      const { id } = run;
      const mark = r.calls.length;

      // The synthesis cannot continue: no step of the lifecycle changes the run, and no event follows run.terminal.
      const terminal = await storedRun(r, id);
      expect(terminal.status).toBe('cancelled');
      expect(await r.service.advanceRun(id, { to: 'verifying' })).toEqual(terminal);
      expect(await r.service.advanceRun(id, { to: 'completed' })).toEqual(terminal);
      expect(await r.service.advanceRun(id, { to: 'failed', reason: 'late' })).toEqual(terminal);
      expect(await r.service.stopResearch(id, { reason: 'deadline' })).toEqual(terminal);
      const reportEvent: RunEventPayload = { type: 'report.completed', artifactId: 'report_1', version: 1, revised: false, verificationStatus: 'verified' };
      expect((await refusalOf(() => r.service.publishEvents(id, [reportEvent]))).code).toBe('run_terminal');
      expect(await r.service.finalizeRun(OWNER, id)).toEqual(before);

      // The research cannot continue: each operation that would write refuses.
      const late: [name: string, operation: () => Promise<unknown>][] = [
        [
          'recordEvidence',
          // The batch has the key of a new task, so the domain would apply it.
          () => r.service.recordEvidence(id, batchOf(id, { taskKey: 'branch_c:1', branchId: 'branch_c', sources: [NEWS], claims: [NEWS_TOLL] })),
        ],
        ['setPlan', () => r.service.setPlan(id, { plan: planOf(['q_late', 'What changed after the stop?', 6]) })],
        ['consolidateEvidence', () => r.service.consolidateEvidence(id)],
        ['freezeDossier', () => r.service.freezeDossier(id, { stopReason: 'user_finalize' })],
      ];
      for (const [name, operation] of late) {
        const refusal = await refusalOf(operation);
        expect(refusal.code, name).toBe('run_terminal');
        expect(refusal.message, name).toContain('cancelled');
      }

      // The run, its events and its evidence are as they were.
      expect(await r.service.getRun(OWNER, id)).toEqual(cancelled);
      expect(await r.service.listEvents(OWNER, id)).toEqual(events);
      expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'cancelled' });
      expect(await storedLedger(r, id)).toEqual(ledger);
      expect(await r.service.getReport(OWNER, id)).toBeNull();
      expect(r.calls.slice(mark).filter((call) => call.startsWith('evidence.save') || call === 'events.append')).toEqual([]);
    });
  });

  describe('the delete of a run', () => {
    test('removes the owned run with its events, its sources, its captures, its dossier and its artifacts', async () => {
      const r = rig();
      const run = await researched(r);
      await r.service.freezeDossier(run.id, { stopReason: 'sufficient' });
      await r.store.reports.saveReport({ ...reportArtifactFixture, id: 'report_1', runId: run.id, createdAt: AT });
      const { id } = run;
      expect(await r.service.listEvents(OWNER, id)).toHaveLength(2);
      expect(await r.service.listSources(OWNER, id)).toHaveLength(1);
      expect(await r.store.evidence.findContent(id, 'src_district')).toBe(DISTRICT_CONTENT);
      expect((await storedLedger(r, id)).dossier).toBeDefined();

      await r.service.deleteRun(OWNER, id);

      // The store of the system has no record of the run.
      expect(await r.store.runs.find(id)).toBeNull();
      expect(await r.store.runs.list({ limit: 100 })).toEqual({ runs: [], nextBefore: null });
      expect(await r.store.events.listAfter(id, 0, 100)).toEqual([]);
      expect(await r.store.evidence.listSources(id)).toEqual([]);
      expect(await r.store.evidence.findContent(id, 'src_district')).toBeNull();
      expect((await errorOf(() => r.store.evidence.loadLedger(id))).code).toBe('not_found');
      expect(await r.store.reports.findLatestReport(id)).toBeNull();
      expect(await r.service.listRuns(OWNER)).toEqual({ runs: [], nextCursor: null });
    });

    test('a second delete gives not_found', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.deleteRun(OWNER, run.id);
      expect((await refusalOf(() => r.service.deleteRun(OWNER, run.id))).code).toBe('not_found');
    });

    test('keeps the other runs of the owner', async () => {
      const r = rig();
      const [first, second] = [await create(r), await create(r)];
      await r.service.deleteRun(OWNER, first.id);
      expect(await r.service.listRuns(OWNER)).toMatchObject({ runs: [{ id: second.id }] });
      expect((await storedRun(r, second.id)).status).toBe('queued');
    });

    test('the idempotency key of a deleted run is free for a new run', async () => {
      const r = rig();
      const first = await create(r, { idempotencyKey: KEY });
      await r.service.deleteRun(OWNER, first.id);
      const second = await create(r, { idempotencyKey: KEY });
      expect([second.id, first.id]).toEqual(['run_002', 'run_001']);
    });
  });

  describe('the rules of the lifecycle', () => {
    const CODES: readonly RunRuleErrorCode[] = ['illegal_transition', 'terminal_immutable', 'stop_reason_required', 'stop_reason_set', 'invalid_stop_reason'];

    test('the table has one entry for each rule, and each typed error keeps the name of the rule', () => {
      expect(Object.keys(RUN_RULE_OUTCOMES).sort()).toEqual([...CODES].sort());
      // A terminal run does not change, and the stop reason is written once. The two rules give an idempotent result.
      const entries = Object.entries(RUN_RULE_OUTCOMES);
      expect(
        entries
          .filter(([, outcome]) => outcome === 'idempotent')
          .map(([code]) => code)
          .sort(),
      ).toEqual(['stop_reason_set', 'terminal_immutable']);
      // Each other rule gives one typed error, and the error keeps the name of the rule.
      const errors = entries.filter(([, outcome]) => outcome !== 'idempotent');
      expect(
        errors
          .map(([code]) => code)
          .sort(),
      ).toEqual(['illegal_transition', 'invalid_stop_reason', 'stop_reason_required']);
      expect(errors.filter(([code, outcome]) => code !== outcome)).toEqual([]);
    });

    test('a run changes to researching with run.started, and the status and the event commit together', async () => {
      const r = rig();
      const run = await create(r);
      r.tick();
      expect((await r.service.advanceRun(run.id, { to: 'researching' })).status).toBe('researching');
      expect(insideLastTransaction(r.calls)).toEqual(['runs.update', 'events.append']);
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([
        { type: 'run.started', startedAt: at(1), runId: run.id, seq: 1, createdAt: at(1) },
      ]);
      expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'researching', eventWatermark: 1, updatedAt: at(1) });
    });

    test('a run ends with run.terminal, and the event carries the reason of a failure', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      r.tick();
      expect((await r.service.advanceRun(run.id, { to: 'failed', reason: 'No meaningful evidence.' })).status).toBe('failed');
      expect((await r.service.listEvents(OWNER, run.id)).at(-1)).toEqual({
        type: 'run.terminal',
        status: 'failed',
        reason: 'No meaningful evidence.',
        runId: run.id,
        seq: 2,
        createdAt: at(1),
      });
    });

    test('a limit that failed the report of a run becomes its stop reason, and run.terminal states the limit', async () => {
      for (const from of ['synthesizing', 'verifying'] as const) {
        for (const limit of ['budget', 'deadline'] as const) {
          const r = rig();
          const run = await create(r);
          await r.service.advanceRun(run.id, { to: 'researching' });
          await r.service.stopResearch(run.id, { reason: 'sufficient' });
          if (from === 'verifying') await r.service.advanceRun(run.id, { to: 'verifying' });
          const reason = `${limit} stopped the report writer of the run.`;
          r.tick();
          const failed = await r.service.advanceRun(run.id, { to: 'failed', reason, stopReason: limit });
          expect(failed, `${from} by ${limit}`).toMatchObject({ id: run.id, status: 'failed', stopReason: limit });
          // The stop reason of the research gives way to the limit. The read of a client shows the same run.
          expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ id: run.id, status: 'failed', stopReason: limit });
          expect(await r.service.listEvents(OWNER, run.id)).toEqual([
            { type: 'run.started', startedAt: at(0), runId: run.id, seq: 1, createdAt: at(0) },
            { type: 'run.terminal', status: 'failed', reason, runId: run.id, seq: 2, createdAt: at(1) },
          ]);
        }
      }
    });

    test('a limit goes only with a change to failed: each other status and each value that is not a limit is a typed error', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      await r.service.stopResearch(run.id, { reason: 'deadline' });
      // The rules of the domain refuse the status and the value. The two refusals are typed errors of the service.
      for (const to of ['researching', 'verifying', 'completed', 'partial', 'cancelled'] as const) {
        const refusal = await refusalOf(() => r.service.advanceRun(run.id, { to, stopReason: 'budget' }));
        expect([refusal.code, RUN_RULE_OUTCOMES.illegal_transition], to).toEqual(['illegal_transition', 'illegal_transition']);
        expect(refusal.message, to).toContain(to);
      }
      for (const stopReason of ['sufficient', 'low_expected_value', 'user_finalize', 'degraded', 'because'] as const) {
        const refusal = await refusalOf(() => r.service.advanceRun(run.id, { to: 'failed', stopReason } as never));
        expect([refusal.code, RUN_RULE_OUTCOMES.invalid_stop_reason], stopReason).toEqual(['invalid_stop_reason', 'invalid_stop_reason']);
        expect(refusal.message, stopReason).toContain(stopReason);
      }
      // A value of another type is a problem of the shape of the input.
      for (const stopReason of [7, null, ['budget']]) {
        const refusal = await refusalOf(() => r.service.advanceRun(run.id, { to: 'failed', stopReason } as never));
        expect([refusal.code, refusal.path], JSON.stringify(stopReason)).toEqual(['invalid_request', 'stopReason']);
      }
      expect((await storedRun(r, run.id))).toMatchObject({ status: 'synthesizing', stopReason: 'deadline' });
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(1);
      // Without the limit, a failure keeps the stop reason of the research.
      expect(await r.service.advanceRun(run.id, { to: 'failed', reason: 'The report writer could not write the report.' })).toMatchObject({ status: 'failed', stopReason: 'deadline' });
      expect((await r.service.listEvents(OWNER, run.id)).at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The report writer could not write the report.' });
      // A limit that arrives after the end of the run changes nothing: the rule is idempotent, as for each terminal run.
      const ended = await storedRun(r, run.id);
      expect(await r.service.advanceRun(run.id, { to: 'failed', reason: 'A late limit.', stopReason: 'budget' })).toEqual(ended);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(2);
    });

    test('a run changes to synthesizing only through stopResearch, and stopResearch writes the stop reason', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      // The input of `advanceRun` has no `synthesizing`.
      const refusal = await refusalOf(() => r.service.advanceRun(run.id, { to: 'synthesizing' } as never));
      expect(refusal.code).toBe('invalid_request');
      expect(refusal.path).toBe('to');
      expect((await storedRun(r, run.id)).status).toBe('researching');
      expect((await r.service.stopResearch(run.id, { reason: 'sufficient' })).status).toBe('synthesizing');
      expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
    });

    test('stopResearch accepts each stop reason of the run domain', async () => {
      expect(RUN_STOP_REASONS).toContain('low_expected_value');
      for (const reason of RUN_STOP_REASONS) {
        const r = rig();
        const run = await create(r);
        await r.service.advanceRun(run.id, { to: 'researching' });
        expect(await r.service.stopResearch(run.id, { reason })).toMatchObject({ status: 'synthesizing', stopReason: reason });
      }
    });

    test('each use case of a client returns a run that stopped for low expected value, and its stop reason', async () => {
      const r = rig();
      const input: CreateRunInput = { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: KEY };
      const run = await r.service.createRun(OWNER, input);
      await r.service.advanceRun(run.id, { to: 'researching' });
      await r.service.stopResearch(run.id, { reason: 'low_expected_value' });
      const stopped = { id: run.id, status: 'synthesizing', stopReason: 'low_expected_value' };
      expect(await r.service.getRun(OWNER, run.id)).toMatchObject(stopped);
      // A repeated create request returns the run as it is now.
      expect(await r.service.createRun(OWNER, input)).toMatchObject(stopped);
      expect((await r.service.listRuns(OWNER)).runs).toEqual([expect.objectContaining(stopped)]);
      expect(await r.service.finalizeRun(OWNER, run.id)).toMatchObject(stopped);
      // A cancel ends the run, and the run keeps the reason why its research stopped.
      expect(await r.service.cancelRun(OWNER, run.id)).toMatchObject({ id: run.id, status: 'cancelled', stopReason: 'low_expected_value' });
      expect([...STOP_REASONS]).toEqual([...RUN_STOP_REASONS]);
    });

    test('illegal_transition is a typed error of the service', async () => {
      const r = rig();
      const run = await create(r);
      const refusal = await refusalOf(() => r.service.advanceRun(run.id, { to: 'verifying' }));
      expect([refusal.code, RUN_RULE_OUTCOMES.illegal_transition]).toEqual(['illegal_transition', 'illegal_transition']);
      expect(refusal.message).toContain('queued');
      expect((await storedRun(r, run.id)).status).toBe('queued');
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([]);
    });

    test('terminal_immutable gives the run in its terminal state', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.cancelRun(OWNER, run.id);
      const cancelled = await storedRun(r, run.id);
      expect(RUN_RULE_OUTCOMES.terminal_immutable).toBe('idempotent');
      for (const to of ['researching', 'verifying', 'completed', 'partial', 'failed'] as const) {
        expect(await r.service.advanceRun(run.id, { to })).toEqual(cancelled);
      }
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(1);
    });

    test('stop_reason_set gives the run with the stop reason that it has', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      await r.service.stopResearch(run.id, { reason: 'deadline' });
      const synthesizing = await storedRun(r, run.id);
      expect(RUN_RULE_OUTCOMES.stop_reason_set).toBe('idempotent');
      r.tick();
      // The stop reason is written once. A signal that arrives again changes nothing.
      expect(await r.service.stopResearch(run.id, { reason: 'sufficient' })).toEqual(synthesizing);
      expect(await r.service.stopResearch(run.id, { reason: 'deadline' })).toEqual(synthesizing);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(1);
    });

    test('invalid_stop_reason is a typed error of the service', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      const refusal = await refusalOf(() => r.service.stopResearch(run.id, { reason: 'because' } as never));
      expect([refusal.code, RUN_RULE_OUTCOMES.invalid_stop_reason]).toEqual(['invalid_stop_reason', 'invalid_stop_reason']);
      expect(refusal.message).toContain('because');
      expect((await storedRun(r, run.id)).status).toBe('researching');
    });

    test('stop_reason_required has its entry in the table, and no use case makes it', async () => {
      expect(RUN_RULE_OUTCOMES.stop_reason_required).toBe('stop_reason_required');
      // `advanceRun` refuses `synthesizing` in its input, so a run cannot reach synthesis without a stop reason.
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      expect((await refusalOf(() => r.service.advanceRun(run.id, { to: 'synthesizing' } as never))).code).toBe('invalid_request');
      expect((await storedRun(r, run.id)).stopReason).toBeUndefined();
    });

    test('a step that a replay delivers again appends no event two times', async () => {
      const r = rig();
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      const mark = r.calls.length;
      r.tick();
      expect((await r.service.advanceRun(run.id, { to: 'researching' })).status).toBe('researching');
      // The replayed step read the run and wrote nothing.
      expect(r.calls.slice(mark)).toEqual(['transaction.begin', 'runs.update', 'transaction.end']);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(1);
    });

    test('a failure of the event append leaves the status as it was', async () => {
      const r = rig();
      const run = await create(r);
      r.fail('events.append', new Error('The event log is unavailable.'));
      await expect(r.service.advanceRun(run.id, { to: 'researching' })).rejects.toThrow('The event log is unavailable.');
      expect((await storedRun(r, run.id)).status).toBe('queued');
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([]);
      // The same step succeeds when the event log answers again.
      r.heal('events.append');
      expect((await r.service.advanceRun(run.id, { to: 'researching' })).status).toBe('researching');
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(1);
    });

    test('the input of the lifecycle operations is typed', async () => {
      const r = rig();
      const run = await create(r);
      const cases: [operation: () => Promise<unknown>, path: string][] = [
        [() => r.service.advanceRun(run.id, { to: 'paused' } as never), 'to'],
        [() => r.service.advanceRun(run.id, { to: 'failed', reason: ' ' }), 'reason'],
        [() => r.service.advanceRun(run.id, { to: 'failed', reason: 'x'.repeat(CONTRACT_LIMITS.terminalReasonChars + 1) }), 'reason'],
        // A key that the input does not have is a problem of the whole input.
        [() => r.service.advanceRun(run.id, { to: 'failed', extra: true } as never), ''],
        [() => r.service.advanceRun(run.id, null as never), ''],
        [() => r.service.stopResearch(run.id, null as never), ''],
        [() => r.service.stopResearch(run.id, { reason: 7 } as never), 'reason'],
      ];
      for (const [operation, path] of cases) {
        const refusal = await refusalOf(operation);
        expect(refusal.code).toBe('invalid_request');
        expect(refusal.path).toBe(path);
      }
      expect((await storedRun(r, run.id)).status).toBe('queued');
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([]);
    });

    test('the operations of the system refuse an unknown run with not_found', async () => {
      const r = rig();
      const unknown = 'run_unknown';
      const operations: [name: string, operation: () => Promise<unknown>][] = [
        ['advanceRun', () => r.service.advanceRun(unknown, { to: 'researching' })],
        ['stopResearch', () => r.service.stopResearch(unknown, { reason: 'sufficient' })],
        ['recordEvidence', () => r.service.recordEvidence(unknown, batchOf(unknown, TOLL_BATCH))],
        ['setPlan', () => r.service.setPlan(unknown, { plan: TOLL_PLAN })],
        ['consolidateEvidence', () => r.service.consolidateEvidence(unknown)],
        ['freezeDossier', () => r.service.freezeDossier(unknown, { stopReason: 'sufficient' })],
        ['publishEvents', () => r.service.publishEvents(unknown, [{ type: 'run.phase', phase: 'writing' }])],
      ];
      for (const [name, operation] of operations) expect((await refusalOf(operation)).code, name).toBe('not_found');
      expect(await r.store.runs.list({ limit: 10 })).toEqual({ runs: [], nextBefore: null });
    });
  });

  describe('the configuration snapshot of a run', () => {
    test('has the research model, the writer mode, the limits, the calibration settings and the tuning values of the deployment', async () => {
      const r = rig({ ...CONFIGURATION, ceilings: { deep: { maxWallClockMs: 100_000 } } });
      const created = await create(r, {
        depth: 'deep',
        harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxCostUsd: 0.9 },
      });
      const expected: RunConfiguration = {
        research: { provider: 'fixture', model: 'research-1' },
        writer: { mode: 'sota', provider: 'fixture', model: 'frontier-1' },
        limits: { ...created.limits, maxSearchRoundsPerBranch: RESEARCH_MODE_PRESETS.deep.maxSearchRoundsPerBranch },
        calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: { duplicate: 0.8 } },
        tuning: { ...RESEARCH_MODE_PRESETS.deep.tuning },
      };
      expect(expected.limits).toMatchObject({ maxCostUsd: 0.9, maxWallClockMs: 100_000 });
      const started = await r.service.advanceRun(created.id, { to: 'researching' });
      expect(started.configuration).toEqual(expected);
      expect(Object.isFrozen(started.configuration)).toBe(true);
      expect(Object.isFrozen(started.configuration.tuning)).toBe(true);
      // The configuration does not change with the status of the run.
      const stopped = await r.service.stopResearch(created.id, { reason: 'budget' });
      const ended = await r.service.advanceRun(created.id, { to: 'partial' });
      expect(stopped.configuration).toBe(started.configuration);
      expect(ended.configuration).toBe(started.configuration);
      expect(started.request).toEqual((await storedRun(r, created.id)).request);
    });

    test('the default report writer is the research model', async () => {
      const r = rig(DEFAULT_ONLY);
      const run = await create(r);
      const stored = await storedRun(r, run.id);
      expect(stored.configuration.writer).toEqual({ mode: 'default', provider: 'fixture', model: 'research-1' });
      expect(run.limits).toEqual({
        maxBranches: 16,
        maxSearchRequests: 24,
        researchDeadlineMs: 15_000,
        maxCostUsd: 0.35,
        maxWallClockMs: 60_000,
      });
    });
  });

  describe('the plan of a run', () => {
    test('is set once, and a plan that changes nothing writes nothing', async () => {
      const r = rig();
      const run = await create(r);
      expect(await r.service.setPlan(run.id, { plan: TOLL_PLAN })).toEqual({ changed: true });
      expect((await storedLedger(r, run.id)).plan).toEqual(TOLL_PLAN);
      const mark = r.calls.length;
      expect(await r.service.setPlan(run.id, { plan: TOLL_PLAN })).toEqual({ changed: false });
      expect(r.calls.slice(mark).filter((call) => call.startsWith('evidence.save') || call === 'events.append')).toEqual([]);
      // A plan makes the ledger wait for its consolidation.
      expect((await storedLedger(r, run.id)).pending).toBe(true);
    });

    test('the ledger takes the creation time of the run as its reference time, and the topic as its question', async () => {
      const r = rig();
      const run = await create(r, { topic: `  ${TOPIC} ` });
      r.tick(30_000);
      await r.service.setPlan(run.id, { plan: TOLL_PLAN });
      const ledger = await storedLedger(r, run.id);
      expect(ledger).toMatchObject({ runId: run.id, question: TOPIC, referenceTime: AT, pending: true });
      expect(ledger.referenceTime).not.toBe(new Date().toISOString());
    });

    test('a plan that the domain refuses gives invalid_plan with its path, and the store keeps no ledger', async () => {
      const r = rig();
      const run = await create(r);
      const refusal = await refusalOf(() => r.service.setPlan(run.id, { plan: { question: ' ', requiredQuestions: [], branches: [] } }));
      expect(refusal.code).toBe('invalid_plan');
      expect(refusal.path).toBe('question');
      expect(await r.store.evidence.loadLedger(run.id)).toBeNull();
    });

    test('the input is typed', async () => {
      const r = rig();
      const run = await create(r);
      for (const input of [null, {}, { plan: TOLL_PLAN, extra: true }]) {
        expect((await refusalOf(() => r.service.setPlan(run.id, input as never))).code).toBe('invalid_request');
      }
      expect((await refusalOf(() => r.service.setPlan(run.id, {} as never))).path).toBe('plan');
      // The service checks the shape of the input. The domain checks the plan.
      const refusal = await refusalOf(() => r.service.setPlan(run.id, { plan: 'a plan' } as never));
      expect([refusal.code, refusal.path]).toEqual(['invalid_plan', '']);
      expect(await r.store.evidence.loadLedger(run.id)).toBeNull();
    });
  });

  describe('the evidence of a branch task', () => {
    const record = (r: Rig, runId: string, spec: BatchSpec = TOLL_BATCH) => r.service.recordEvidence(runId, batchOf(runId, spec));

    test('records the sources, the passages and the candidate claims, and stores the captured content', async () => {
      const r = rig();
      const run = await create(r);
      expect(await record(r, run.id)).toEqual({ outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 }, rejected: [] });
      const ledger = await storedLedger(r, run.id);
      expect(ledger.sources.map((source) => [source.id, source.title])).toEqual([['src_district', 'District toll page']]);
      expect(ledger.passages.map((passage) => [passage.sourceId, passage.text])).toEqual([['src_district', DISTRICT_EXCERPT]]);
      expect(ledger.candidates.map((candidate) => [candidate.id, candidate.batchId, candidate.branchId, candidate.text])).toEqual([
        ['candidate-1', 'branch_a:1', 'branch_a', TOLL_CLAIM],
      ]);
      expect(await r.store.evidence.findContent(run.id, 'src_district')).toBe(DISTRICT_CONTENT);
      // A batch publishes no card and no event. The consolidation does.
      expect((await r.service.getRun(OWNER, run.id)).findings).toEqual([]);
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([]);
      expect(ledger.pending).toBe(true);
    });

    test('the identifier of a batch is the key of the branch task that made it', async () => {
      const r = rig();
      const run = await create(r);
      await record(r, run.id, { ...TOLL_BATCH, taskKey: 'branch_a:step:7' });
      const ledger = await storedLedger(r, run.id);
      expect(ledger.batchIds).toEqual(['branch_a:step:7']);
      expect(ledger.candidates.map((candidate) => candidate.batchId)).toEqual(['branch_a:step:7']);
    });

    test('a second delivery of one task gives duplicate, and the ledger and the captures do not change', async () => {
      const r = rig();
      const run = await create(r);
      await record(r, run.id);
      const before = await storedLedger(r, run.id);
      const content = await r.store.evidence.findContent(run.id, 'src_district');
      const mark = r.calls.length;
      r.tick();
      expect(await record(r, run.id)).toEqual({ outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
      expect(await storedLedger(r, run.id)).toEqual(before);
      expect(await r.store.evidence.findContent(run.id, 'src_district')).toBe(content);
      // The second delivery read the run and the ledger, and it wrote nothing.
      expect(insideLastTransaction(r.calls.slice(mark))).toEqual(['runs.lock', 'evidence.loadLedger']);
    });

    test('returns each rejection with its path and its code, and a rejection of one value does not reject the batch', async () => {
      const r = rig();
      const run = await create(r);
      const other = await create(r);
      const good = batchOf(run.id, TOLL_BATCH);
      const batch = {
        ...good,
        sources: [...good.sources, capture(other.id, { ...NEWS, id: 'src_foreign' })],
        passages: [...good.passages, { key: 'p9_0', sourceId: 'src_district', text: 'This sentence is not in the captured content.' }],
        candidates: [
          ...good.candidates,
          { key: 'c9', text: 'A claim with an unknown kind.', kind: 'rumour', requiredQuestionIds: [], evidence: [{ passageKey: 'p0_0', relation: 'supports' }] },
          { key: 'c8', text: 'A claim without evidence.', kind: 'fact', requiredQuestionIds: [], evidence: [] },
        ],
      };
      const recorded = await r.service.recordEvidence(run.id, batch as unknown as RecordEvidenceInput);
      expect(recorded.outcome).toBe('applied');
      expect(recorded.accepted).toEqual({ sources: 1, passages: 1, candidates: 1 });
      expect(recorded.rejected.map(({ path, code }) => [path, code])).toEqual([
        ['sources[1].snapshot.runId', 'run_mismatch'],
        ['passages[1].text', 'excerpt_not_found'],
        ['candidates[1].kind', 'invalid_value'],
        ['candidates[2].evidence', 'evidence_required'],
      ]);
      for (const rejection of recorded.rejected) expect(rejection.message.length).toBeGreaterThan(0);
      // The ledger has the values that it accepted. The capture of the other run is not stored.
      const ledger = await storedLedger(r, run.id);
      expect([ledger.sources.length, ledger.passages.length, ledger.candidates.length]).toEqual([1, 1, 1]);
      expect(await r.store.evidence.findContent(run.id, 'src_foreign')).toBeNull();
      expect(await r.service.listSources(OWNER, other.id)).toEqual([]);
    });

    test('a capture above the limit of the store is one rejection: the batch applies without that source, and a second delivery is a duplicate', async () => {
      const r = rig();
      const run = await create(r);
      // The captured content has one byte more than the store keeps, and fewer characters than that limit in bytes.
      expect(Buffer.byteLength(OVERSIZED_CONTENT, 'utf8')).toBe(STORE_LIMITS.sourceContentBytes + 1);
      expect([...OVERSIZED_CONTENT].length).toBeLessThan(STORE_LIMITS.sourceContentBytes);
      const big: SourceSpec = { id: 'src_big', url: 'https://www.baynews.com/toll-2019', title: 'Bay News: the page of 2019', content: OVERSIZED_CONTENT };
      const spec: BatchSpec = {
        taskKey: 'branch_a:1',
        branchId: 'branch_a',
        sources: [DISTRICT, big],
        claims: [TOLL, { text: 'The toll rose from $7 in 2019.', questions: ['q_toll'], quotes: [['src_big', '€€€€€']] }],
      };

      // 1. The batch does not fail. The other values of the batch are in the ledger.
      // 2. The refused capture is a rejection with the path of the content of the source and the code `too_big`. The
      //    passage that quotes it has no source, and the candidate that needs that passage has no evidence.
      expect(await record(r, run.id, spec)).toEqual({
        outcome: 'applied',
        accepted: { sources: 1, passages: 1, candidates: 1 },
        rejected: [
          { path: 'sources[1].content', code: 'too_big', message: expect.any(String) },
          { path: 'passages[1]', code: 'unknown_source', message: expect.any(String) },
          { path: 'candidates[1].evidence[0]', code: 'unknown_source', message: expect.any(String) },
          { path: 'candidates[1]', code: 'evidence_required', message: expect.any(String) },
        ],
      });
      const ledger = await storedLedger(r, run.id);
      expect([ledger.sources.map((source) => source.id), ledger.passages.map((passage) => passage.sourceId), ledger.candidates.map((candidate) => candidate.text)]).toEqual([
        ['src_district'],
        ['src_district'],
        [TOLL_CLAIM],
      ]);
      expect(await r.store.evidence.findContent(run.id, 'src_district')).toBe(DISTRICT_CONTENT);
      expect(await r.store.evidence.findContent(run.id, 'src_big')).toBeNull();

      // 3. A second delivery of the batch gives `duplicate`. The ledger and the captures do not change.
      const mark = r.calls.length;
      r.tick();
      expect(await record(r, run.id, spec)).toEqual({ outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
      expect(await storedLedger(r, run.id)).toEqual(ledger);
      expect(await r.store.evidence.findContent(run.id, 'src_big')).toBeNull();
      expect(insideLastTransaction(r.calls.slice(mark))).toEqual(['runs.lock', 'evidence.loadLedger']);

      // 4. The store of the memory gives the same result as the store on PostgreSQL. It keeps its own check: it
      //    refuses a capture above the limit before its first write, also next to a good capture.
      const refused = await errorOf(() => r.store.evidence.saveCaptures(run.id, [capture(run.id, DISTRICT), capture(run.id, big)]), 'The store did not refuse the capture above its limit.');
      expect(refused).toMatchObject({ code: 'too_large' });
      // A capture with exactly the number of bytes of the limit passes the check of the service and the check of the store.
      expect(Buffer.byteLength(CONTENT_AT_LIMIT, 'utf8')).toBe(STORE_LIMITS.sourceContentBytes);
      const atLimit: SourceSpec = { ...NEWS, content: CONTENT_AT_LIMIT };
      expect(await record(r, run.id, { taskKey: 'branch_a:2', branchId: 'branch_a', sources: [atLimit], claims: [{ text: 'The toll rose from $7 in 2019.', quotes: [[atLimit.id, '€€€€€']] }] })).toMatchObject({
        outcome: 'applied',
        rejected: [],
      });
      expect(await r.store.evidence.findContent(run.id, atLimit.id)).toBe(CONTENT_AT_LIMIT);
    });

    test('a rejection of the ledger names the location of its source in the batch that the caller delivered, also after a capture above the limit', async () => {
      const r = rig();
      const run = await create(r);
      const other = await create(r);
      // The service takes the capture above the limit out of the batch before the ledger sees the batch. The source of
      // the other run is the third source of the delivered batch, and the second of the batch of the ledger.
      const big: SourceSpec = { id: 'src_big', url: 'https://www.baynews.com/toll-2019', title: 'Bay News: the page of 2019', content: OVERSIZED_CONTENT };
      const spec: BatchSpec = {
        taskKey: 'branch_a:1',
        branchId: 'branch_a',
        sources: [DISTRICT, big, NEWS],
        claims: [TOLL, { text: 'The toll rose from $7 in 2019.', questions: ['q_toll'], quotes: [['src_news', NEWS_EXCERPT]] }],
      };
      const batch = batchOf(run.id, spec);
      // The third capture belongs to another run, so the ledger refuses it.
      (batch.sources[2] as SourceCapture).snapshot.runId = other.id;
      const recorded = await r.service.recordEvidence(run.id, batch);
      expect(recorded).toMatchObject({ outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 } });
      expect(recorded.rejected.map(({ path, code }) => [path, code])).toEqual([
        ['sources[1].content', 'too_big'],
        ['sources[2].snapshot.runId', 'run_mismatch'],
        ['passages[1]', 'unknown_source'],
        ['candidates[1].evidence[0]', 'unknown_source'],
        ['candidates[1]', 'evidence_required'],
      ]);
      // Each copy that names the delivered location is frozen, as the rejection of the ledger is.
      for (const rejection of recorded.rejected.slice(1)) expect(Object.isFrozen(rejection)).toBe(true);
      expect((await storedLedger(r, run.id)).sources.map((source) => source.id)).toEqual(['src_district']);
    });

    // The characters that a store cannot keep. They come from code numbers, so that a reader of the source sees none.
    const NUL = String.fromCharCode(0);
    const LONE_SURROGATE = String.fromCharCode(0xd800);
    const UNSTORABLE: [label: string, character: string][] = [
      ['U+0000', NUL],
      ['a lone surrogate', LONE_SURROGATE],
    ];
    const UNSTORABLE_MESSAGE = 'The text has U+0000 or a lone surrogate. A store cannot keep it as it is.';

    describe('a text with U+0000 or a lone surrogate', () => {
      /** One batch with the character in the content of one capture, in the text of one passage and in the text of one candidate claim. */
      const batchWith = (character: string): BatchSpec => {
        const poisoned: SourceSpec = {
          id: 'src_forum',
          url: 'https://forum.bridgefans.org/t/975',
          title: 'Bridge fans forum',
          content: `A member wrote that the toll is $9.75.${character}`,
        };
        const broken: SourceSpec = { ...NEWS, id: 'src_broken', url: 'https://www.baynews.com/toll-broken', title: 'Bay News: a broken page' };
        return {
          taskKey: 'branch_a:1',
          branchId: 'branch_a',
          sources: [DISTRICT, poisoned, NEWS, broken],
          claims: [
            TOLL,
            { text: 'A member wrote that the toll is $9.75.', quotes: [['src_forum', 'A member wrote that the toll is $9.75.']] },
            NEWS_TOLL,
            REVENUE,
            { text: `The toll rose from $7 in 2019.${character}`, quotes: [['src_news', 'It rose from $7 in 2019.']] },
            { text: 'The toll rose from $7 in 2019.', quotes: [['src_broken', `${NEWS_EXCERPT}${character}`]] },
          ],
        };
      };

      test.each(UNSTORABLE)('with %s in the content of one capture, in the text of one passage and in the text of one candidate claim: the batch applies, and a second delivery is a duplicate', async (_label, character) => {
        const r = rig();
        const run = await create(r);
        const spec = batchWith(character);

        // 1. The batch does not fail. The other sources, passages and candidate claims of the batch are in the ledger.
        // 2. Each text with the character is one rejection with the path of the value and the code `invalid_value`.
        expect(await record(r, run.id, spec)).toEqual({
          outcome: 'applied',
          accepted: { sources: 3, passages: 4, candidates: 3 },
          rejected: [
            { path: 'sources[1].content', code: 'invalid_value', message: UNSTORABLE_MESSAGE },
            { path: 'passages[1]', code: 'unknown_source', message: expect.any(String) },
            { path: 'passages[5].text', code: 'invalid_value', message: UNSTORABLE_MESSAGE },
            { path: 'candidates[1].evidence[0]', code: 'unknown_source', message: expect.any(String) },
            { path: 'candidates[1]', code: 'evidence_required', message: expect.any(String) },
            { path: 'candidates[4].text', code: 'invalid_value', message: UNSTORABLE_MESSAGE },
            { path: 'candidates[5].evidence[0]', code: 'invalid_value', message: expect.stringContaining(UNSTORABLE_MESSAGE) },
            { path: 'candidates[5]', code: 'evidence_required', message: expect.any(String) },
          ],
        });
        const ledger = await storedLedger(r, run.id);
        expect([ledger.sources.map((source) => source.id), ledger.passages.map((passage) => passage.sourceId), ledger.candidates.map((candidate) => candidate.text)]).toEqual([
          ['src_district', 'src_news', 'src_broken'],
          ['src_district', 'src_news', 'src_district', 'src_news'],
          [TOLL_CLAIM, TOLL_CLAIM, REVENUE_CLAIM],
        ]);
        for (const [sourceId, content] of [
          ['src_district', DISTRICT_CONTENT],
          ['src_news', NEWS_CONTENT],
          ['src_broken', NEWS_CONTENT],
        ] as const) {
          expect(await r.store.evidence.findContent(run.id, sourceId)).toBe(content);
        }
        expect(await r.store.evidence.findContent(run.id, 'src_forum')).toBeNull();

        // 3. A second delivery of the batch gives `duplicate`. The ledger and the captures do not change.
        const mark = r.calls.length;
        r.tick();
        expect(await record(r, run.id, spec)).toEqual({ outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
        expect(await storedLedger(r, run.id)).toEqual(ledger);
        expect(await r.store.evidence.findContent(run.id, 'src_forum')).toBeNull();
        expect(insideLastTransaction(r.calls.slice(mark))).toEqual(['runs.lock', 'evidence.loadLedger']);

        // 4. The store of the memory gives the same result as the store on PostgreSQL. It keeps its own check: it
        //    refuses a capture with such a content, also next to a good capture. The store on PostgreSQL would write
        //    U+FFFD in the place of the lone surrogate.
        const refused = await errorOf(
          () => r.store.evidence.saveCaptures(run.id, [capture(run.id, DISTRICT), capture(run.id, spec.sources[1] as SourceSpec)]),
          'The store did not refuse the capture with such a content.',
        );
        expect(refused).toMatchObject({ code: 'invalid' });
      });

      test('a character that the store keeps stays as it is: the batch is applied with no rejection', async () => {
        const kept = String.fromCodePoint(0x1f600);
        const r = rig();
        const run = await create(r);
        const spec: BatchSpec = {
          taskKey: 'branch_a:1',
          branchId: 'branch_a',
          sources: [DISTRICT, { ...NEWS, content: `${NEWS_CONTENT}${kept}` }],
          claims: [TOLL, NEWS_TOLL, { text: `The toll rose from $7 in 2019.${kept}`, quotes: [['src_news', `It rose from $7 in 2019.${kept}`]] }],
        };
        expect(await record(r, run.id, spec)).toEqual({ outcome: 'applied', accepted: { sources: 2, passages: 3, candidates: 3 }, rejected: [] });
        expect(await r.store.evidence.findContent(run.id, 'src_news')).toBe(`${NEWS_CONTENT}${kept}`);
      });

      test.each(UNSTORABLE)('a plan with %s in a query is refused as a whole with the path of the query, and the ledger does not change', async (_label, character) => {
        const r = rig();
        const run = await create(r);
        await r.service.setPlan(run.id, { plan: TOLL_PLAN });
        const before = await storedLedger(r, run.id);
        const plan: ResearchPlan = {
          question: TOPIC,
          requiredQuestions: TOLL_PLAN.requiredQuestions,
          branches: [{ id: 'branch_a', objective: 'Find the toll', requiredQuestionIds: ['q_toll'], queries: [`golden gate toll${character}`] }],
        };
        // The refusal has the type of the service. No store receives the plan.
        const refusal = await refusalOf(() => r.service.setPlan(run.id, { plan }));
        expect([refusal.code, refusal.path]).toEqual(['invalid_plan', 'branches[0].queries[0]']);
        expect(await storedLedger(r, run.id)).toEqual(before);
      });
    });

    test('a batch that is not valid gives invalid_batch with its path, and the store keeps no ledger', async () => {
      const r = rig();
      const run = await create(r);
      const cases: [patch: Record<string, unknown>, path: string][] = [
        [{ taskKey: ' ' }, 'id'],
        [{ branchId: '' }, 'branchId'],
      ];
      for (const [patch, path] of cases) {
        const refusal = await refusalOf(() => r.service.recordEvidence(run.id, { ...batchOf(run.id, TOLL_BATCH), ...patch }));
        expect(refusal.code).toBe('invalid_batch');
        expect(refusal.path).toBe(path);
      }
      expect(await r.store.evidence.loadLedger(run.id)).toBeNull();
    });

    test('the stored ledger is the ledger that the domain makes from the same ledger and the same batch', async () => {
      const r = rig();
      const run = await create(r);
      const batch = batchOf(run.id, TOLL_BATCH);
      await r.service.setPlan(run.id, { plan: TOLL_PLAN });
      const before = await storedLedger(r, run.id);
      const domain = appendBatch(before, {
        id: batch.taskKey,
        runId: run.id,
        branchId: batch.branchId,
        sources: batch.sources,
        passages: batch.passages,
        candidates: batch.candidates,
      });
      if (!domain.success) throw new Error(domain.error.message);
      expect(await r.service.recordEvidence(run.id, batch)).toEqual({
        outcome: domain.outcome,
        accepted: domain.accepted,
        rejected: domain.rejected,
      });
      expect(await storedLedger(r, run.id)).toEqual(domain.ledger);
    });

    test('a new ledger has the default card limit of the contract, and the service can set the limit in code', async () => {
      expect(CONTRACT_LIMITS.snapshotFindings).toBe(100);
      const r = rig();
      const run = await create(r);
      await record(r, run.id);
      expect((await storedLedger(r, run.id)).ranking.cardLimit).toBe(CONTRACT_LIMITS.snapshotFindings);
      // spec.md §2.2 asks for a visible limit of about 8 to 12 cards.
      for (const cardLimit of [8, 12]) {
        const limited = rig(CONFIGURATION, { cardLimit });
        const other = await create(limited);
        await limited.service.setPlan(other.id, { plan: TOLL_PLAN });
        expect((await storedLedger(limited, other.id)).ranking.cardLimit).toBe(cardLimit);
      }
    });

    test('a card limit that the domain does not accept gives invalid_ledger at ranking, and nothing is written', async () => {
      for (const cardLimit of [0, CONTRACT_LIMITS.snapshotFindings + 1, 2.5]) {
        const r = rig(CONFIGURATION, { cardLimit });
        const run = await create(r);
        const refusal = await refusalOf(() => r.service.setPlan(run.id, { plan: TOLL_PLAN }));
        expect(refusal.code).toBe('invalid_ledger');
        expect(refusal.path).toBe('ranking');
        expect(await r.store.evidence.loadLedger(run.id)).toBeNull();
      }
    });

    test('the input is typed', async () => {
      const r = rig();
      const run = await create(r);
      const good = batchOf(run.id, TOLL_BATCH);
      const inputs: unknown[] = [null, 'batch', { ...good, extra: true }, { ...good, sources: 'none' }];
      for (const input of inputs) {
        const refusal = await refusalOf(() => r.service.recordEvidence(run.id, input as never));
        expect(refusal.code).toBe('invalid_request');
      }
      expect((await refusalOf(() => r.service.recordEvidence(run.id, { ...good, sources: 'none' } as never))).path).toBe('sources');
      expect(await r.store.evidence.loadLedger(run.id)).toBeNull();
      // The service checks the shape of the batch. The domain checks each value: a candidate that is not an object is
      // one rejection at the first member that the domain reads, and the batch is applied.
      const recorded = await r.service.recordEvidence(run.id, { ...good, candidates: [null, ...good.candidates] } as never);
      expect(recorded.rejected.map(({ path, code }) => [path, code])).toEqual([['candidates[0].text', 'invalid_type']]);
      expect([recorded.outcome, recorded.accepted.candidates]).toEqual(['applied', 1]);
    });
  });

  describe('the consolidation of the ledger', () => {
    /** A run in research with a plan and the evidence of one branch task, before its consolidation. */
    async function pending(r: Rig): Promise<RunSnapshot> {
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      await r.service.setPlan(run.id, { plan: TOLL_PLAN });
      await r.service.recordEvidence(run.id, batchOf(run.id, TOLL_BATCH));
      return r.service.getRun(OWNER, run.id);
    }
    const writes = (calls: readonly string[]) => calls.filter((call) => call.startsWith('evidence.save') || call === 'events.append');

    test('writes the ledger and publishes the card events in one transaction', async () => {
      const r = rig();
      const run = await pending(r);
      const mark = r.calls.length;
      const result = await r.service.consolidateEvidence(run.id);
      expect(result.changed).toBe(true);
      expect(result.events.map((event) => event.type)).toEqual(['finding.upserted']);
      const calls = r.calls.slice(mark);
      expect(calls[0]).toBe('transaction.begin');
      expect(calls.at(-1)).toBe('transaction.end');
      expect(calls.filter((call) => call === 'transaction.begin')).toHaveLength(1);
      expect(calls.filter((call) => !call.startsWith('transaction.'))).toEqual([
        'runs.lock',
        'evidence.loadLedger',
        'evidence.saveLedger',
        'events.append',
      ]);
      // The snapshot and the events agree.
      const snapshot = await r.service.getRun(OWNER, run.id);
      expect(snapshot.findings).toEqual([findingOf(result.events[0])]);
      expect(snapshot.eventWatermark).toBe(2);
      expect((await r.service.listEvents(OWNER, run.id))[1]).toMatchObject({ type: 'finding.upserted', seq: 2 });
      expect((await storedLedger(r, run.id)).cards).toEqual(snapshot.findings);
      expect(result.ledger.pending).toBe(false);
    });

    test('a consolidation without a new batch or plan changes nothing, and it writes nothing', async () => {
      const r = rig();
      const run = await pending(r);
      await r.service.consolidateEvidence(run.id);
      const ledger = await storedLedger(r, run.id);
      const mark = r.calls.length;
      const again = await r.service.consolidateEvidence(run.id);
      expect(again.changed).toBe(false);
      expect(again.events).toEqual([]);
      expect(await storedLedger(r, run.id)).toEqual(ledger);
      expect(writes(r.calls.slice(mark))).toEqual([]);
      expect((await r.service.getRun(OWNER, run.id)).eventWatermark).toBe(2);
    });

    test('a failure of the event append leaves the ledger and the events as they were', async () => {
      const r = rig();
      const run = await pending(r);
      const before = await storedLedger(r, run.id);
      r.fail('events.append', new Error('The event log is unavailable.'));
      await expect(r.service.consolidateEvidence(run.id)).rejects.toThrow('The event log is unavailable.');
      expect(await storedLedger(r, run.id)).toEqual(before);
      expect(await r.service.listEvents(OWNER, run.id)).toHaveLength(1);
      expect((await r.service.getRun(OWNER, run.id)).findings).toEqual([]);
      // The same consolidation succeeds when the event log answers again.
      r.heal('events.append');
      expect((await r.service.consolidateEvidence(run.id)).events).toHaveLength(1);
      expect((await r.service.getRun(OWNER, run.id)).findings).toHaveLength(1);
    });

    test('a change of a link without a card event writes the ledger and appends no event', async () => {
      const r = rig();
      const run = await pending(r);
      const first = await r.service.consolidateEvidence(run.id);
      // The same branch states the claim again with another date.
      await r.service.recordEvidence(
        run.id,
        batchOf(run.id, { taskKey: 'branch_a:2', branchId: 'branch_a', sources: [DISTRICT], claims: [{ ...TOLL, asOf: '2025' }] }),
      );
      const before = await storedLedger(r, run.id);
      const mark = r.calls.length;
      const second = await r.service.consolidateEvidence(run.id);
      expect(second.changed).toBe(true);
      expect(second.events).toEqual([]);
      expect(writes(r.calls.slice(mark))).toEqual(['evidence.saveLedger']);
      // The ledger in the store has the change: the link names the two candidate claims. No card moved.
      const after = await storedLedger(r, run.id);
      expect(before.links[0].candidateIds).toEqual(['candidate-1']);
      expect(after.links[0].candidateIds).toEqual(['candidate-1', 'candidate-2']);
      expect(after.pending).toBe(false);
      expect(after.cards).toEqual(first.ledger.cards);
      expect((await r.service.getRun(OWNER, run.id)).eventWatermark).toBe(2);
    });

    test('a change of the values of a rank without a card event writes the ledger and appends no event', async () => {
      const r = rig();
      const run = await create(r);
      const { id } = run;
      const plan = planOf(['q_toll', 'What is the toll?', 3], ['q_revenue', 'What is the revenue?', 1]);
      await r.service.setPlan(id, { plan });
      await r.service.recordEvidence(id, batchOf(id, TOLL_BATCH));
      await r.service.recordEvidence(id, batchOf(id, { taskKey: 'branch_b:1', branchId: 'branch_b', sources: [DISTRICT], claims: [REVENUE] }));
      const first = await r.service.consolidateEvidence(id);
      expect(first.events).toHaveLength(2);
      const before = await storedLedger(r, id);
      // The plan gets a question of a higher importance. No claim and no card change.
      const grown = planOf(['q_toll', 'What is the toll?', 3], ['q_revenue', 'What is the revenue?', 1], ['q_budget', 'What budget does the toll fund?', 6]);
      await r.service.setPlan(id, { plan: grown });
      const mark = r.calls.length;
      const second = await r.service.consolidateEvidence(id);
      expect(second.changed).toBe(true);
      expect(second.events).toEqual([]);
      expect(writes(r.calls.slice(mark))).toEqual(['evidence.saveLedger']);
      const after = await storedLedger(r, id);
      expect(after.pending).toBe(false);
      expect(after.claims).toEqual(first.ledger.claims);
      expect(after.cards).toEqual(first.ledger.cards);
      // The materiality of a claim is the importance of its question, compared with the highest importance.
      expect(before.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
        ['claim-1', 1, 1],
        ['claim-2', 2, 1 / 3],
      ]);
      expect(after.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
        ['claim-1', 1, 0.5],
        ['claim-2', 2, 1 / 6],
      ]);
      expect((await r.service.getRun(OWNER, id)).eventWatermark).toBe(2);
    });

    test('the result is the result of the domain for the ledger in the store', async () => {
      const r = rig();
      const run = await pending(r);
      const domain = consolidate(await storedLedger(r, run.id));
      const result = await r.service.consolidateEvidence(run.id);
      expect(result).toEqual(domain);
      expect(await storedLedger(r, run.id)).toEqual(domain.ledger);
    });

    test('one consolidation publishes at most cardLimit cards', async () => {
      const r = rig(CONFIGURATION, { cardLimit: 12 });
      const run = await create(r);
      const content = Array.from({ length: 13 }, (_, index) => `Fact ${index + 1}: the toll is $${index + 1} in year ${2000 + index}.`).join('\n');
      const facts: SourceSpec = { id: 'src_facts', url: 'https://example.org/facts', title: 'Thirteen facts', content };
      const claims: ClaimSpec[] = Array.from({ length: 13 }, (_, index) => ({
        text: `The toll is $${index + 1} in year ${2000 + index}.`,
        quotes: [['src_facts', `the toll is $${index + 1} in year ${2000 + index}`]] as [string, string][],
      }));
      await r.service.recordEvidence(run.id, batchOf(run.id, { taskKey: 'branch_a:1', branchId: 'branch_a', sources: [facts], claims }));
      const result = await r.service.consolidateEvidence(run.id);
      expect(result.events).toHaveLength(12);
      expect((await r.service.getRun(OWNER, run.id)).findings.map((finding) => finding.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect((await r.service.consolidateEvidence(run.id)).changed).toBe(false);
    });
  });

  describe('the freeze of the dossier', () => {
    /** A run in research with evidence that is not consolidated. */
    async function unconsolidated(r: Rig): Promise<RunSnapshot> {
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      await r.service.setPlan(run.id, { plan: TOLL_PLAN });
      await r.service.recordEvidence(run.id, batchOf(run.id, TOLL_BATCH));
      return r.service.getRun(OWNER, run.id);
    }

    for (const stopReason of DOSSIER_STOP_REASONS) {
      test(`freezes the dossier with the stop reason ${stopReason}`, async () => {
        const r = rig();
        const run = await unconsolidated(r);
        r.tick(20_000);
        const frozen = await r.service.freezeDossier(run.id, { stopReason });
        expect(frozen.frozen).toBe(true);
        expect(frozen.dossier).toMatchObject({
          runId: run.id,
          version: 1,
          stopReason,
          frozenAt: at(20),
          question: TOPIC,
          claims: [{ text: TOLL_CLAIM }],
        });
        expect(frozen.dossier.citations).toEqual([
          { citationId: 'S1', sourceId: 'src_district', title: 'District toll page', url: DISTRICT.url, canonicalUrl: DISTRICT.url },
        ]);
        expect((await storedLedger(r, run.id)).dossier).toEqual(frozen.dossier);
        expect(frozen.ledger.pending).toBe(false);
      });
    }

    test('consolidates the pending batch first, and publishes its cards with the freeze in one transaction', async () => {
      const r = rig();
      const run = await unconsolidated(r);
      const mark = r.calls.length;
      const frozen = await r.service.freezeDossier(run.id, { stopReason: 'sufficient' });
      expect(frozen.events.map((event) => event.type)).toEqual(['finding.upserted']);
      expect(r.calls.slice(mark).filter((call) => !call.startsWith('transaction.'))).toEqual([
        'runs.lock',
        'evidence.loadLedger',
        'evidence.saveLedger',
        'events.append',
      ]);
      expect((await r.service.getRun(OWNER, run.id)).findings).toEqual([findingOf(frozen.events[0])]);
    });

    test('a second freeze changes nothing and gives the dossier of the first freeze', async () => {
      const r = rig();
      const run = await unconsolidated(r);
      const first = await r.service.freezeDossier(run.id, { stopReason: 'sufficient' });
      const mark = r.calls.length;
      r.tick(60_000);
      const again = await r.service.freezeDossier(run.id, { stopReason: 'deadline' });
      expect(again.frozen).toBe(false);
      expect(again.dossier).toEqual(first.dossier);
      expect(again.events).toEqual([]);
      expect(r.calls.slice(mark).filter((call) => call.startsWith('evidence.save') || call === 'events.append')).toEqual([]);
      expect((await storedLedger(r, run.id)).dossier).toEqual(first.dossier);
    });

    test('low_expected_value is a reason of a run, and is not valid for a dossier', async () => {
      const r = rig();
      const run = await unconsolidated(r);
      await r.service.stopResearch(run.id, { reason: 'low_expected_value' });
      expect((await storedRun(r, run.id)).stopReason).toBe('low_expected_value');
      const refusal = await refusalOf(() => r.service.freezeDossier(run.id, { stopReason: 'low_expected_value' as never }));
      expect([refusal.code, refusal.path]).toEqual(['invalid_freeze', 'stopReason']);
      expect((await storedLedger(r, run.id)).dossier).toBeUndefined();
      // The dossier has the five stop reasons of spec.md §6. The contract of a run has six, and each one of a dossier is in it.
      expect(DOSSIER_STOP_REASONS).not.toContain('low_expected_value');
      expect(DOSSIER_STOP_REASONS).toHaveLength(5);
      for (const reason of DOSSIER_STOP_REASONS) expect(STOP_REASONS).toContain(reason);
    });

    test('the service passes the time of the freeze, and the domain reads no clock', async () => {
      const r = rig();
      const run = await unconsolidated(r);
      r.tick(45_000);
      const frozen = await r.service.freezeDossier(run.id, { stopReason: 'budget' });
      expect(frozen.dossier.frozenAt).toBe(at(45));
      expect(frozen.dossier.frozenAt).not.toBe(new Date().toISOString());
      // The domain uses the time that it receives. The dossier of the first freeze does not change.
      const domain = freezeDossier(await storedLedger(r, run.id), { frozenAt: '2027-01-01T00:00:00.000Z', stopReason: 'sufficient' });
      expect(domain).toMatchObject({ success: true, frozen: false, dossier: { frozenAt: at(45), stopReason: 'budget' } });
    });

    test('after the freeze the ledger accepts no batch and no plan', async () => {
      const r = rig();
      const run = await unconsolidated(r);
      await r.service.freezeDossier(run.id, { stopReason: 'sufficient' });
      const before = await storedLedger(r, run.id);
      const lateBatch = batchOf(run.id, { taskKey: 'branch_b:1', branchId: 'branch_b', sources: [NEWS], claims: [NEWS_TOLL] });
      const latePlan = planOf(['q_budget', 'What budget does the toll fund?', 6]);
      const batch = await refusalOf(() => r.service.recordEvidence(run.id, lateBatch));
      const plan = await refusalOf(() => r.service.setPlan(run.id, { plan: latePlan }));
      expect([batch.code, plan.code]).toEqual(['dossier_frozen', 'dossier_frozen']);
      expect((await r.service.consolidateEvidence(run.id)).changed).toBe(false);
      expect(await storedLedger(r, run.id)).toEqual(before);
      expect(await r.service.listSources(OWNER, run.id)).toHaveLength(1);
    });

    test('the table has one typed error of the service for each reason of the evidence domain', () => {
      const codes = ['dossier_frozen', 'invalid_batch', 'invalid_freeze', 'invalid_ledger', 'invalid_plan'];
      expect(Object.keys(EVIDENCE_ERRORS).sort()).toEqual(codes);
      // Each typed error keeps the name of the reason of the domain.
      expect(Object.values(EVIDENCE_ERRORS).sort() as string[]).toEqual(codes);
    });

    test('a run that ended receives no freeze', async () => {
      const r = rig();
      const run = await unconsolidated(r);
      await r.service.cancelRun(OWNER, run.id);
      expect((await refusalOf(() => r.service.freezeDossier(run.id, { stopReason: 'degraded' }))).code).toBe('run_terminal');
      expect((await storedLedger(r, run.id)).dossier).toBeUndefined();
    });

    test('the input is typed', async () => {
      const r = rig();
      const run = await create(r);
      for (const input of [null, {}, { stopReason: 'sufficient', extra: true }, { stopReason: 7 }]) {
        const refusal = await refusalOf(() => r.service.freezeDossier(run.id, input as never));
        expect(refusal.code).toBe('invalid_request');
      }
      expect((await refusalOf(() => r.service.freezeDossier(run.id, { stopReason: 7 } as never))).path).toBe('stopReason');
      expect(await r.store.evidence.loadLedger(run.id)).toBeNull();
    });
  });

  describe('the tasks that a worker starts', () => {
    const DISPATCH = { queueName: 'research.branch', absurdTaskId: 'absurd_delivery' };

    /** A run in research with one record of a branch task for each key. No worker started a record. */
    async function withTasks(r: Rig, taskKeys: string[]): Promise<RunSnapshot> {
      const run = await create(r);
      await r.service.advanceRun(run.id, { to: 'researching' });
      for (const taskKey of taskKeys) await r.store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey, attempt: 1 });
      return run;
    }

    test('a worker that has a task proves that a queue sent it: a record that no spawn marked gets the queue and the task of the queue before it starts', async () => {
      const r = rig();
      const run = await withTasks(r, ['branch_b:1']);
      const started = await r.service.startTask(run.id, 'branch_b:1', DISPATCH);
      expect(started).toMatchObject({ state: 'running', queueName: 'research.branch', absurdTaskId: 'absurd_delivery', attempt: 1 });
      expect(await r.store.tasks.get(run.id, 'branch_b:1')).toEqual(started);
      // The mark and the start are in one transaction that holds the run row.
      expect(insideLastTransaction(r.calls)).toEqual(['tasks.get', 'runs.lock', 'tasks.markDispatched', 'tasks.start']);
    });

    test('a record that a spawn marked keeps its queue and its task of the queue, and a delivery that states no queue marks nothing', async () => {
      const r = rig();
      const run = await withTasks(r, ['branch_b:1', 'branch_b:2']);
      await r.store.tasks.markDispatched(run.id, 'branch_b:1', { queueName: 'research.branch', absurdTaskId: 'absurd_first' });
      await r.service.startTask(run.id, 'branch_b:1', DISPATCH);
      expect(await r.store.tasks.get(run.id, 'branch_b:1')).toMatchObject({ state: 'running', absurdTaskId: 'absurd_first' });
      expect(insideLastTransaction(r.calls)).toEqual(['tasks.get', 'runs.lock', 'tasks.start']);

      const bare = await r.service.startTask(run.id, 'branch_b:2');
      expect(bare).toMatchObject({ state: 'running', queueName: null, absurdTaskId: null });
      expect(insideLastTransaction(r.calls)).toEqual(['tasks.get', 'runs.lock', 'tasks.start']);
    });

    test('a second admission of a key gives the record that exists and makes no record, each record has its own number, the list of the tasks filters by state and the cursor reads the tasks that succeeded', async () => {
      const r = rig();
      const run = await withTasks(r, ['branch_b:1', 'branch_b:2']);
      await r.service.startTask(run.id, 'branch_b:1', DISPATCH);
      const started = (await r.store.tasks.get(run.id, 'branch_b:1')) as { id: number };
      const waiting = (await r.store.tasks.get(run.id, 'branch_b:2')) as { id: number };
      expect(waiting.id).toBe(started.id + 1);

      const again = await r.store.tasks.admit({ runId: run.id, taskType: 'research.branch', taskKey: 'branch_b:1', attempt: 2 });
      expect(again.created).toBe(false);
      expect(await r.store.tasks.get(run.id, 'branch_b:1')).toEqual(again.task);
      expect(await r.store.tasks.get(run.id, 'branch_missing')).toBeNull();

      const keysOf = async (options?: { state?: TaskState; limit?: number }): Promise<string[]> =>
        (await r.store.tasks.list(run.id, options)).map((task) => task.taskKey);
      expect(await keysOf()).toEqual(['branch_b:1', 'branch_b:2']);
      expect(await keysOf({ state: 'running' })).toEqual(['branch_b:1']);
      expect(await keysOf({ state: 'intended' })).toEqual(['branch_b:2']);
      expect(await keysOf({ state: 'succeeded' })).toEqual([]);
      expect(await keysOf({ limit: 1 })).toEqual(['branch_b:1']);
      expect(await r.store.tasks.list('run_unknown')).toEqual([]);

      // The tasks that did not end, in each run of the store.
      const openKeysOf = async (): Promise<string[]> => (await r.store.tasks.listOpen()).map((task) => task.taskKey);
      expect(await openKeysOf()).toEqual(['branch_b:1', 'branch_b:2']);
      await r.service.endTask(run.id, 'branch_b:1', { ok: true, result: { done: true } });
      expect(await openKeysOf()).toEqual(['branch_b:2']);
      expect(await r.store.tasks.listOpen({ limit: 1 })).toEqual([expect.objectContaining({ taskKey: 'branch_b:2' })]);

      // The cursor of the coordinator reads the tasks that succeeded after a sequence of results, in the order of that sequence.
      await r.service.startTask(run.id, 'branch_b:2', DISPATCH);
      await r.service.endTask(run.id, 'branch_b:2', { ok: true, result: { done: true } });
      const after = async (afterSeq: number): Promise<(string | number | null)[][]> =>
        (await r.store.tasks.listSucceededAfter(run.id, afterSeq)).map((task) => [task.taskKey, task.resultSeq]);
      expect(await after(0)).toEqual([['branch_b:1', 1], ['branch_b:2', 2]]);
      expect(await after(1)).toEqual([['branch_b:2', 2]]);
      expect(await after(2)).toEqual([]);
      expect(await r.store.tasks.listSucceededAfter('run_unknown', 0)).toEqual([]);
    });
  });

  describe('the drafts and the verification of a report', () => {
    /** A run with a frozen dossier and no draft of a report. */
    async function frozen(r: Rig): Promise<RunSnapshot> {
      const run = await researched(r);
      await r.service.finalizeRun(OWNER, run.id);
      await r.service.freezeDossier(run.id, { stopReason: 'user_finalize' });
      return run;
    }

    test('a run with a frozen dossier and no draft gives no report: the verification refuses with `conflict`', async () => {
      const r = rig();
      const run = await frozen(r);
      const refusal = await refusalOf(() => r.service.verifyReport(run.id), 'a run with no draft');
      expect(refusal.code).toBe('conflict');
      expect(await r.service.getReport(OWNER, run.id)).toBeNull();
    });

    test('the drafts of a run keep one text for each version, and the latest draft has the highest version', async () => {
      const r = rig();
      const run = await frozen(r);
      const first = await r.service.writeFallbackReport(run.id, { version: 1 });
      const second = await r.service.writeFallbackReport(run.id, { version: 2 });
      expect(await r.store.reports.findLatestDraft(run.id)).toEqual(second);
      // A new text of version 2 replaces its stored text. The draft of version 1 stays: a second new text of version 2
      // replaces that text again, and it does not replace the draft of version 1.
      const renewed = { ...second, text: `${second.text}\n\nA new text of the same version.` };
      await r.store.reports.saveReportDraft(renewed);
      await r.store.reports.saveReportDraft(first);
      expect(await r.store.reports.findLatestDraft(run.id)).toEqual(renewed);
      const again = { ...second, text: `${second.text}\n\nAnother text of the same version.` };
      await r.store.reports.saveReportDraft(again);
      expect(await r.store.reports.findLatestDraft(run.id)).toEqual(again);
      const third = await r.service.writeFallbackReport(run.id, { version: 3 });
      expect(await r.store.reports.findLatestDraft(run.id)).toEqual(third);
    });
  });

  describe('the published events', () => {
    test('are appended to the events of an active run', async () => {
      const r = rig();
      const run = await researched(r);
      r.tick();
      const payloads: RunEventPayload[] = [
        { type: 'run.phase', phase: 'writing' },
        { type: 'run.stats', activeBranches: 0, sourcesExamined: 1, findings: 1 },
        { type: 'report.started', version: 1 },
        { type: 'report.delta', version: 1, offset: 0, text: '# Report' },
        { type: 'finding.removed', findingId: 'finding_x', version: 2 },
      ];
      const published = await r.service.publishEvents(run.id, payloads);
      expect(published.map((event) => [event.seq, event.type, event.createdAt])).toEqual(
        payloads.map((payload, index) => [index + 3, payload.type, at(1)]),
      );
      expect((await r.service.getRun(OWNER, run.id)).eventWatermark).toBe(7);
      expect(await r.service.listEvents(OWNER, run.id)).toEqual([...(await r.service.listEvents(OWNER, run.id)).slice(0, 2), ...published]);
      expect(await r.service.publishEvents(run.id, [])).toEqual([]);
    });

    test('an event that the contract refuses is a bad request, and nothing is appended', async () => {
      const r = rig();
      const run = await researched(r);
      const before = await r.service.listEvents(OWNER, run.id);
      for (const payloads of [[{ type: 'run.phase', phase: 'dreaming' }], [{ type: 'run.started' }], 'run.phase', [null]]) {
        const refusal = await refusalOf(() => r.service.publishEvents(run.id, payloads as never));
        expect(refusal.code).toBe('invalid_request');
      }
      expect((await refusalOf(() => r.service.publishEvents(run.id, [{ type: 'run.phase', phase: 'dreaming' }] as never))).path).toBe('[0].phase');
      expect(await r.service.listEvents(OWNER, run.id)).toEqual(before);
    });
  });

  describe('the validation of the results and the errors of the store', () => {
    test('each use case that returns a value of the contract validates it before the service returns it', async () => {
      const report = (runId: string) => ({ ...reportArtifactFixture, id: 'report_1', runId, createdAt: AT });
      const off = (pair: { after: RunView }) => ({ ...pair, after: { ...pair.after, run: { ...pair.after.run, status: 'paused' as never } } });
      const cases: { name: string; method: string; path: string; transform: (result: never) => unknown; call: (r: Rig, runId: string) => Promise<unknown> }[] = [
        {
          name: 'createRun',
          method: 'runs.create',
          path: 'topic',
          transform: (result: CreateRunOutcome) =>
            result.outcome === 'conflict'
              ? result
              : {
                  ...result,
                  stored: { ...result.stored, run: { ...result.stored.run, request: { ...result.stored.run.request, topic: '' } } },
                },
          call: (r) => create(r),
        },
        {
          name: 'getRun',
          method: 'runs.find',
          path: 'eventWatermark',
          transform: (result: RunView | null) => (result === null ? null : { ...result, eventWatermark: -1 }),
          call: (r, runId) => r.service.getRun(OWNER, runId),
        },
        {
          name: 'listRuns',
          method: 'runs.list',
          path: '[0].optimizeFor',
          transform: (result: { runs: readonly RunView[]; nextBefore: unknown }) => ({
            ...result,
            runs: result.runs.map((view) => ({ ...view, run: { ...view.run, request: { ...view.run.request, optimizeFor: 'cost' } } })),
          }),
          call: (r) => r.service.listRuns(OWNER),
        },
        {
          name: 'listSources',
          method: 'evidence.listSources',
          path: '[0].url',
          transform: (result: { url: string }[]) => result.map((source) => ({ ...source, url: 'javascript:alert(1)' })),
          call: async (r, runId) => {
            await r.service.recordEvidence(runId, batchOf(runId, TOLL_BATCH));
            return r.service.listSources(OWNER, runId);
          },
        },
        {
          name: 'listEvents',
          method: 'events.listAfter',
          path: '[0].seq',
          transform: (result: { seq: number }[]) => result.map((event) => ({ ...event, seq: 0 })),
          call: async (r, runId) => {
            await r.service.advanceRun(runId, { to: 'researching' });
            return r.service.listEvents(OWNER, runId);
          },
        },
        {
          name: 'getReport',
          method: 'reports.findLatestReport',
          path: 'markdown',
          transform: (result: { markdown: string } | null) => (result === null ? null : { ...result, markdown: ' ' }),
          call: async (r, runId) => {
            await r.store.reports.saveReport(report(runId));
            return r.service.getReport(OWNER, runId);
          },
        },
        {
          name: 'publishEvents',
          method: 'events.append',
          path: '[0].seq',
          transform: (result: { seq: number }[]) => result.map((event) => ({ ...event, seq: 0 })),
          call: (r, runId) => r.service.publishEvents(runId, [{ type: 'run.phase', phase: 'checking' }]),
        },
        { name: 'finalizeRun', method: 'runs.update', path: 'status', transform: off, call: (r, runId) => r.service.finalizeRun(OWNER, runId) },
        // The cancel action builds its snapshot from the run that it reads after the event of the change.
        {
          name: 'cancelRun',
          method: 'runs.find',
          path: 'status',
          transform: (result: RunView | null) => (result === null ? null : { ...result, run: { ...result.run, status: 'paused' as never } }),
          call: (r, runId) => r.service.cancelRun(OWNER, runId),
        },
      ];
      for (const { name, method, path, transform, call } of cases) {
        // The control: the use case accepts the value of the store.
        const clean = rig();
        await call(clean, (await create(clean)).id);
        const tainted = rig();
        const run = await create(tainted);
        tainted.corrupt(method, transform);
        const refusal = await refusalOf(() => call(tainted, run.id), name);
        expect(refusal.code, name).toBe('internal_error');
        expect(refusal.issues, name).toContainEqual(expect.objectContaining({ path }));
      }
    });

    test('a refusal of the store keeps its code. Only invalid becomes internal_error', async () => {
      const cases: [StoreErrorCode, ServiceErrorCode][] = [
        ['not_found', 'not_found'],
        ['conflict', 'conflict'],
        ['too_large', 'too_large'],
        ['unavailable', 'unavailable'],
        ['invalid', 'internal_error'],
      ];
      expect(Object.keys(STORE_ERRORS).sort()).toEqual(cases.map(([code]) => code).sort());
      const r = rig();
      const run = await create(r);
      for (const [storeCode, serviceCode] of cases) {
        expect(STORE_ERRORS[storeCode]).toBe(serviceCode);
        const cause = Object.assign(new Error(`The store refused the statement (${storeCode}).`), { code: storeCode });
        r.fail('runs.find', cause);
        const refusal = await refusalOf(() => r.service.getRun(OWNER, run.id));
        expect(refusal.code, storeCode).toBe(serviceCode);
        expect(refusal.message).toBe(cause.message);
        expect(refusal.cause).toBe(cause);
        r.heal('runs.find');
      }
      expect(await r.service.getRun(OWNER, run.id)).toEqual(run);
    });

    test('an error of another kind returns as it is', async () => {
      const r = rig();
      const run = await create(r);
      const foreign = new TypeError('The connection ended.');
      r.fail('runs.find', foreign);
      await expect(r.service.getRun(OWNER, run.id)).rejects.toBe(foreign);
      r.heal('runs.find');
      r.fail('events.append', foreign);
      await expect(r.service.publishEvents(run.id, [{ type: 'run.phase', phase: 'writing' }])).rejects.toBe(foreign);
    });
  });

  describe('the store in the memory', () => {
    const EVENT: RunEventPayload = { type: 'run.phase', phase: 'checking' };
    /** A record for the store: the run that the admission makes, a key and the hash of its request. */
    const recordOf = (id: string, ownerId = OWNER) => {
      const admitted = admitRun(ownerId, { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' } }, runPolicyOf(CONFIGURATION), {
        id,
        createdAt: AT,
      });
      if (!admitted.success) throw new Error(admitted.error.message);
      return { run: admitted.run, idempotencyKey: KEY, requestHash: 'hash-a' };
    };

    test('makes a run once for each idempotency key of one owner, and tells a different request with the same key', async () => {
      const store = InMemoryRunStore.open();
      const first = recordOf('run_001');
      expect(await store.runs.create(first)).toMatchObject({ outcome: 'created', stored: { run: { id: 'run_001' } } });
      expect(await store.runs.create(first)).toMatchObject({ outcome: 'existing', stored: { run: { id: 'run_001' } } });
      expect(await store.runs.create({ ...first, requestHash: 'hash-b' })).toEqual({ outcome: 'conflict' });
      // A run with the identifier of another run is not made, also with another key.
      expect((await errorOf(() => store.runs.create({ ...first, requestHash: 'hash-b', idempotencyKey: 'key-b' }))).code).toBe('conflict');
      // The key of another owner does not collide.
      const ofOther = recordOf('run_002', OTHER);
      expect(await store.runs.create(ofOther)).toMatchObject({ outcome: 'created', stored: { run: { id: 'run_002', ownerId: OTHER } } });
      expect(await store.runs.create(ofOther)).toMatchObject({ outcome: 'existing', stored: { run: { id: 'run_002' } } });
      // The store of one owner makes no run for another owner.
      const error = await errorOf(() => store.forOwner(OWNER).runs.create(recordOf('run_003', OTHER)));
      expect(error.code).toBe('invalid');
      expect(await store.runs.find('run_003')).toBeNull();
      expect(await store.runs.list({ limit: 10 })).toMatchObject({ runs: [{ run: { id: 'run_002' } }, { run: { id: 'run_001' } }] });
    });

    test('the open records of all the runs come in the order of their time of creation, and a tie of two times ends with the number of the record', async () => {
      let time = Date.parse(AT);
      const store = InMemoryRunStore.open({ now: () => new Date(time).toISOString() });
      // The second run has another owner, so its key of idempotency does not collide with the key of the first run.
      await store.runs.create(recordOf('run_001'));
      await store.runs.create(recordOf('run_002', OTHER));
      const admitAt = async (runId: string, taskKey: string, at: number): Promise<void> => {
        time = at;
        await store.tasks.admit({ runId, taskType: 'research.branch', taskKey, attempt: 1 });
      };
      // The numbers of the records start again for each run. The time of the creation puts the records of the two runs in order.
      await admitAt('run_001', 'late', Date.parse(AT) + 30);
      await admitAt('run_002', 'first', Date.parse(AT) + 10);
      await admitAt('run_002', 'second', Date.parse(AT) + 20);
      expect((await store.tasks.listOpen()).map((task) => [task.runId, task.taskKey])).toEqual([
        ['run_002', 'first'],
        ['run_002', 'second'],
        ['run_001', 'late'],
      ]);
      // Two records with the same time and the same number keep the order of the runs, and a greater number comes after them.
      await admitAt('run_001', 'tie', Date.parse(AT) + 20);
      await admitAt('run_002', 'third', Date.parse(AT) + 20);
      expect((await store.tasks.listOpen()).map((task) => task.taskKey)).toEqual(['first', 'tie', 'second', 'third', 'late']);
    });

    test('a transaction that fails changes nothing', async () => {
      const store = InMemoryRunStore.open();
      const { run } = recordOf('run_001');
      await store.runs.create(recordOf('run_001'));
      await expect(
        store.transaction(async (tx) => {
          await tx.events.append(run.id, [EVENT], { at: AT });
          await tx.runs.update(run.id, cancelRun);
          throw new Error('The work failed.');
        }),
      ).rejects.toThrow('The work failed.');
      expect(await store.runs.find(run.id)).toMatchObject({ eventWatermark: 0, run: { status: 'queued' } });
      expect(await store.events.listAfter(run.id, 0, 10)).toEqual([]);
    });

    test('the work of a transaction sees its own writes, and a reader outside sees them after the commit', async () => {
      const store = InMemoryRunStore.open();
      const { run } = recordOf('run_001');
      await store.runs.create(recordOf('run_001'));
      let outside: number | undefined;
      const inside = await store.transaction(async (tx) => {
        await tx.events.append(run.id, [EVENT, EVENT], { at: AT });
        outside = (await store.runs.find(run.id))?.eventWatermark;
        return (await tx.runs.find(run.id))?.eventWatermark;
      });
      expect([inside, outside, (await store.runs.find(run.id))?.eventWatermark]).toEqual([2, 0, 2]);
    });

    test('a transaction in a transaction joins the outer transaction', async () => {
      const store = InMemoryRunStore.open();
      const { run } = recordOf('run_001');
      await store.runs.create(recordOf('run_001'));
      await expect(
        store.transaction(async (tx) => {
          await tx.events.append(run.id, [EVENT], { at: AT });
          await tx.transaction(async (inner) => {
            await inner.events.append(run.id, [EVENT], { at: AT });
            throw new Error('The inner work failed.');
          });
        }),
      ).rejects.toThrow('The inner work failed.');
      expect((await store.runs.find(run.id))?.eventWatermark).toBe(0);
    });

    test('two transactions that start at the same time run one at a time, in the order in which they start', async () => {
      const store = InMemoryRunStore.open();
      const { run } = recordOf('run_001');
      await store.runs.create(recordOf('run_001'));
      let release = (): void => {};
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      const order: string[] = [];
      const first = store.transaction(async (tx) => {
        order.push('first began');
        await tx.events.append(run.id, [EVENT, EVENT], { at: AT });
        await gate;
        order.push('first ended');
      });
      const second = store.transaction(async (tx) => {
        order.push('second began');
        return (await tx.runs.find(run.id))?.eventWatermark;
      });
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      expect(order).toEqual(['first began']);
      release();
      expect(await Promise.all([first, second])).toEqual([undefined, 2]);
      expect(order).toEqual(['first began', 'first ended', 'second began']);
    });

    test('keeps the first content of a source, and stores no capture of a source that the ledger does not have', async () => {
      const store = InMemoryRunStore.open();
      const { run } = recordOf('run_001');
      const created = createEvidenceLedger({ runId: run.id, question: TOPIC, referenceTime: AT });
      if (!created.success) throw new Error(created.error.message);
      const appended = appendBatch(created.ledger, {
        id: 'batch_1',
        runId: run.id,
        branchId: 'branch_a',
        sources: [capture(run.id, DISTRICT)],
        passages: [{ key: 'p0', sourceId: 'src_district', text: DISTRICT_EXCERPT }],
        candidates: [],
      });
      if (!appended.success) throw new Error(appended.error.message);
      await store.runs.create(recordOf('run_001'));
      await store.evidence.saveLedger(appended.ledger);
      const unknown = capture(run.id, { ...NEWS, id: 'src_news' });
      await store.evidence.saveCaptures(run.id, [capture(run.id, DISTRICT), unknown]);
      await store.evidence.saveCaptures(run.id, [{ snapshot: capture(run.id, DISTRICT).snapshot, content: 'A change of the content.' }]);
      expect(await store.evidence.findContent(run.id, 'src_district')).toBe(DISTRICT_CONTENT);
      expect(await store.evidence.findContent(run.id, 'src_news')).toBeNull();
      // The capture of another run is a defect of the caller.
      const foreign = capture(recordOf('run_002').run.id, DISTRICT);
      expect((await errorOf(() => store.evidence.saveCaptures(run.id, [foreign]))).code).toBe('invalid');
    });

    test('a version of the report does not change, and the latest report has the highest version', async () => {
      const store = InMemoryRunStore.open();
      await store.runs.create(recordOf('run_001'));
      const first = { ...reportArtifactFixture, id: 'report_1', runId: 'run_001', version: 1, createdAt: AT };
      // A second report of a version that the store has is not stored.
      const second = { ...reportArtifactFixture, id: 'report_2', runId: 'run_001', version: 1, markdown: '# Another text', createdAt: AT };
      expect(await store.reports.saveReport(first)).toEqual(first);
      expect(await store.reports.saveReport(second)).toEqual(first);
      expect(await store.reports.findLatestReport('run_001')).toEqual(first);
      const third = { ...reportArtifactFixture, id: 'report_3', runId: 'run_001', version: 2, createdAt: AT };
      expect(await store.reports.saveReport(third)).toEqual(third);
      expect(await store.reports.findLatestReport('run_001')).toEqual(third);
      // A run without a report, a run of another owner and an unknown run have no report.
      expect(await store.forOwner(OTHER).reports.findLatestReport('run_001')).toBeNull();
      expect(await store.reports.findLatestReport('run_unknown')).toBeNull();
    });

    test('an update writes the status, the stop reason and the flag of a requested finalization, each on its own', async () => {
      const store = InMemoryRunStore.open();
      const first = await store.runs.create(recordOf('run_001'));
      if (first.outcome === 'conflict') throw new Error('The store refused the run.');
      const before = first.stored;
      // Only the flag changes.
      const flag = await store.runs.update('run_001', (run) => ({ ...run, finalizeRequested: true }));
      expect([flag.before.run.finalizeRequested, flag.after.run]).toEqual([false, { ...before.run, finalizeRequested: true }]);
      // Only the stop reason changes.
      const reason = await store.runs.update('run_001', (run) => ({ ...run, stopReason: 'deadline' }));
      expect([reason.before.run.stopReason, reason.after.run.stopReason]).toEqual([undefined, 'deadline']);
      // Only the status changes.
      const status = await store.runs.update('run_001', (run) => ({ ...run, status: 'cancelled' }));
      expect([status.before.run.status, status.after.run.status]).toEqual(['queued', 'cancelled']);
      expect((await store.runs.find('run_001'))?.run).toEqual({ ...before.run, finalizeRequested: true, stopReason: 'deadline', status: 'cancelled' });
    });

    test('a run that the store cannot read refuses, as the store on PostgreSQL does', async () => {
      const store = InMemoryRunStore.open();
      await store.runs.create(recordOf('run_001'));
      expect(await store.evidence.loadLedger('run_001')).toBeNull();
      expect((await errorOf(() => store.evidence.loadLedger('run_unknown'))).code).toBe('not_found');
      expect((await errorOf(() => store.forOwner(OTHER).evidence.loadLedger('run_001'))).code).toBe('not_found');
      expect(await store.evidence.listSources('run_unknown')).toEqual([]);
      expect(await store.events.listAfter('run_unknown', 0, 10)).toEqual([]);
      expect(await store.reports.findLatestReport('run_unknown')).toBeNull();
      expect((await errorOf(() => store.runs.lock('run_unknown'))).code).toBe('not_found');
    });
  });

  describe('the service and the rules of the domains', () => {
    const directory = resolve(import.meta.dir, '../src/service');
    /** Each module of the service outside `validation`, with its code without comments. */
    const modules = readdirSync(directory)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => [name, readFileSync(join(directory, name), 'utf8')] as const)
      .map(([name, source]) => [name, source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')] as const);
    const useCases = modules.find(([name]) => name === 'research-service.ts')?.[1] ?? '';

    test('the use cases call the functions of the run domain and of the evidence domain', () => {
      const importedFrom = (path: string): string[] => {
        const match = useCases.match(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'${path.replaceAll('.', '\\.')}'`));
        return match === null ? [] : match[1].split(',').map((name) => name.trim().replace(/^type\s+/, '')).filter(Boolean);
      };
      expect(importedFrom('../research/runs/index')).toEqual(
        expect.arrayContaining(['admitRun', 'cancelRun', 'requestFinalize', 'stopResearch', 'transition']),
      );
      expect(importedFrom('../research/evidence/index')).toEqual(
        expect.arrayContaining(['appendBatch', 'consolidate', 'createEvidenceLedger', 'freezeDossier', 'setPlan']),
      );
      // The service imports the domains through their entry points only.
      for (const [name, code] of modules) expect(code, name).not.toMatch(/research\/(?:runs|evidence|reports)\/(?!index')/);
    });

    test('a module of the service loads no value from the barrel of the service', () => {
      // The barrel loads the modules that it exports. A value that one of them takes from the barrel makes a cycle of
      // two modules, and the order of their evaluation decides whether the value exists when the module reads it.
      for (const name of modules.map(([name]) => name)) {
        if (name === 'index.ts') continue;
        const loaded = new Bun.Transpiler({ loader: 'ts' }).scanImports(readFileSync(join(directory, name), 'utf8')).map((entry) => entry.path);
        expect(loaded, name).not.toContain('./index');
      }
    });

    test('the use cases have no copy of a rule of the lifecycle', () => {
      // The status `synthesizing` is not in the input of `advanceRun`. The research starts from `researching`, the
      // request `to: 'researching'` selects that start, and the finalize action finds the runs that are in research.
      // The event `run.started` needs the status that the run has before its research starts.
      // `recordEvidence`, `recordVerdicts` and `setPlan` wake the coordinator while the run is in research only.
      const statuses = [...useCases.matchAll(/'(queued|researching|synthesizing|verifying|completed|partial|failed|cancelled)'/g)].map((match) => match[1]);
      expect(statuses).toEqual([
        'synthesizing',
        'researching',
        'researching',
        'researching',
        'researching',
        'researching',
        'researching',
        'queued',
      ]);
      // No table of the transitions.
      expect(useCases).not.toMatch(/\bNEXT_STATUSES\b|\bcanTransition\b/);
    });

    test('the use cases have no value of a preset, no default of a request and no rule of the text', () => {
      const code = modules.map(([, source]) => source).join('\n');
      const numbers = (value: unknown): number[] =>
        typeof value === 'number' ? [value] : value !== null && typeof value === 'object' ? Object.values(value).flatMap(numbers) : [];
      const presetValues = [...new Set(numbers(RESEARCH_MODE_PRESETS))].filter((value) => !Number.isInteger(value) || value >= 1000);
      expect(presetValues.length).toBeGreaterThan(5);
      for (const value of presetValues) {
        // The literal with no separator, and the literal with a separator for each group of three digits.
        const forms = new Set([String(value), String(value).replace(/\B(?=(\d{3})+(?!\d))/g, '_')]);
        for (const form of forms) expect(code.includes(form), String(value)).toBe(false);
      }
      // The admission applies the defaults of `depth`, `optimizeFor` and the report writer mode, and it removes the whitespace.
      expect(code).not.toMatch(/'(balanced|quick|default)'/);
      expect(code).not.toContain('.trim(');
      expect(code).not.toContain('\\p{C}');
      // The finalize action is the one place that names the stop reason of a signal of the client.
      const stopReasons = [...code.matchAll(/'(sufficient|deadline|budget|user_finalize|degraded|low_expected_value)'/g)].map((match) => match[1]);
      expect(stopReasons).toEqual(['user_finalize']);
    });
  });
});
