import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { TaskContext } from 'absurd-sdk';
import {
  appendBatch,
  consolidate,
  createEvidenceLedger,
  independenceKey,
  normalizeClaimText,
  proposeMergeCandidates,
  recordVerdicts,
  statementRoots,
  type CandidateClaimInput,
  type ClaimEvidenceLink,
  type ClaimJudgment,
  type ContradictionGroup,
  type EvidenceBatch,
  type EvidenceLedger,
  type PassageInput,
  type Relation,
  type ResearchClaim,
  type SourceCapture,
  type SourceSnapshot,
  type SourceTier,
  type VerdictInput,
} from '../src/research/evidence/index';
import type { ResearchPlan, ResearchRun } from '../src/research/runs/index';
import {
  DEFAULT_DECISION_FALLBACK_LIMITS,
  InMemoryProviderAttemptLedger,
  PROVIDER_LIMITS,
  ProviderError,
  contentHashOf,
  contradictsByRule,
  createJevDecisionProvider,
  escalationOf,
  intentByFilter,
  skippedRelation,
  withDecisionFallback,
  type AnswerScreening,
  type BinaryJudgment,
  type CallContext,
  type ClaimRelation,
  type DecisionProvider,
  type DependenceBatchInput,
  type DependenceJudgment,
  type DuplicateJudgment,
  type FixtureSetInput,
  type GenerationModel,
  type GenerationRequest,
  type JudgmentInput,
  type ResearchDecisions,
  type RetrievedResult,
  type RetrievalOutcome,
  type RetrievalPolicy,
  type SourceJudgment,
} from '../src/providers/index';
import {
  InMemoryRunStore,
  createResearchService,
  identityOf,
  type DeploymentConfiguration,
  type RecordEvidenceInput,
  type ResearchOperations,
  type ResearchService,
  type RoundContext,
  type RoundDecision,
  type StoredTask,
  type TaskIntent,
  type TaskOutcome,
  type TaskState,
} from '../src/service/index';
import {
  OPERATIONS_CONFIGURATION,
  WORKER_SETTINGS,
  createJobHandler,
  jobTaskKey,
  makeProviders,
  type WorkerLog,
  type WorkerProviders,
  type WorkerTaskType,
} from '../src/worker/index';
import { EVENT_WAIT_MIN_MS } from '../src/worker/coordinator';
import { MAX_INVESTIGATIONS_PER_RUN, MAX_VERIFICATION_TASKS, stepAdversarial, type AdversarialStep } from '../src/worker/adversarial-work';
import { intakeLabels, type WorkerDecisions } from '../src/worker/decisions';
import type { BranchInput, JobHandlerDependencies } from '../src/worker/jobs';
import { createResearchLoop } from '../src/worker/research-loop';
import {
  VERIFICATION_BUDGET_MS,
  VERIFICATION_MIN_MS,
  VERIFICATION_WAKE_MARGIN_MS,
  VERIFICATION_WINDOW_MS,
  hasVerificationWork,
  isVerificationTask,
  verificationFingerprint,
  verificationObjectiveOf,
  verificationWorkOf,
  type Investigation,
  type ReviewFlag,
  type VerificationObjective,
} from '../src/worker/verification';
import type { TaskParameters } from '../src/worker/pools';

// T040: source independence and selective adversarial verification (spec.md §4.3, §4.5, §6).
//
// 1. A source that states an independence group belongs to that group on each host: a syndicated copy and a report
//    that derives from a source count once with it.
// 2. The verdicts come from the decision provider. A rule in code states a candidate and not a verdict.
// 3. The branch ranks a source that is a primary source above the other sources, and a repetition comes last.
// 4. The verification judges the doubtful pairs, gives a critical numerical contradiction a second check, and screens
//    the pivotal claims apart for relevance and correctness.
// 5. The loop admits one verification at a time and a small number of independent investigations.
// 6. A judgment of dependence of the decision provider states the independence group of the sources of one answer,
//    because the search adapters of the live mode state none (T143).

const AT = Date.UTC(2026, 11, 3, 9, 0, 0);
const ISO_AT = new Date(AT).toISOString();
const OWNER = 'owner_adversarial';
const QUESTION = 'What does it cost to cross the Golden Gate Bridge?';
const Q_TOLL: readonly [id: string, text: string, importance: number] = ['q_toll', 'What is the toll for a two-axle vehicle?', 1];

const DEPLOYMENT: DeploymentConfiguration = {
  writerModes: ['default'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: null,
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: {} },
};

const QUIET: WorkerLog = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const OPEN: readonly TaskState[] = ['intended', 'queued', 'running'];

const TOLL = 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.';
const LOWER_TOLL = 'The Golden Gate Bridge toll for a two-axle vehicle is $8.00.';
const THIRD_TOLL = 'The Golden Gate Bridge toll for a two-axle vehicle is $7.00.';
const TOLL_IN_OTHER_WORDS = 'A two-axle vehicle pays $9.75 to cross the Golden Gate Bridge.';
const TOLL_QUOTE = 'the toll for a two-axle vehicle is $9.75';

const DISTRICT = { url: 'https://goldengate.example/toll', title: 'District toll page' };
const FORUM = { url: 'https://forum.bridgefans.example/t/975', title: 'Bridge fans forum' };
const NEWS = { url: 'https://www.baynews.example/toll-2026', title: 'Bay News: the toll in 2026' };

const planOf = (...questions: readonly (readonly [id: string, text: string, importance: number])[]): ResearchPlan => ({
  question: QUESTION,
  requiredQuestions: questions.map(([id, text, importance]) => ({ id, text, importance })),
  branches: [],
});

type Quote = readonly [source: string, text: string, relation?: Relation, tier?: SourceTier];

interface BatchSpec {
  readonly id: string;
  readonly branchId: string;
  readonly sources: Readonly<Record<string, { readonly url: string; readonly title?: string; readonly group?: string }>>;
  readonly claims: readonly { readonly text: string; readonly questions?: readonly string[]; readonly quotes: readonly Quote[] }[];
  /** The passages that no claim quotes. */
  readonly passages?: readonly (readonly [source: string, text: string])[];
}

interface Built {
  readonly batch: EvidenceBatch;
  /** The identifier that the ledger gives to the passage of a source with a text. */
  passage(source: string, text: string): string;
}

/**
 * The identifiers of the passages of a ledger. The ledger keeps one passage for each source and normalized text, so
 * a quote that two claims share is one passage.
 */
class PassageIds {
  private count = 0;
  private readonly ids = new Map<string, string>();

  of(sourceId: string, text: string): string {
    const key = `${sourceId}\u0000${normalizeClaimText(text)}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      this.count += 1;
      id = `passage-${this.count}`;
      this.ids.set(key, id);
    }
    return id;
  }
}

/** A batch of evidence: each quote of a claim is one passage, and the content of a source has the text of each passage that quotes it. */
function build(ids: PassageIds, runId: string, spec: BatchSpec): Built {
  const passages: PassageInput[] = [];
  const add = (sourceId: string, text: string): string => {
    ids.of(sourceId, text);
    const key = `p${passages.length}`;
    passages.push({ key, sourceId, text });
    return key;
  };
  const candidates: CandidateClaimInput[] = spec.claims.map((claim, index) => ({
    key: `c${index}`,
    text: claim.text,
    kind: 'fact',
    requiredQuestionIds: [...(claim.questions ?? [])],
    evidence: claim.quotes.map(([sourceId, text, relation = 'supports', tier]) => ({
      passageKey: add(sourceId, text),
      relation,
      ...(tier === undefined ? {} : { sourceTier: tier }),
    })),
  }));
  for (const [sourceId, text] of spec.passages ?? []) add(sourceId, text);
  const quoted = new Map<string, string[]>();
  for (const { sourceId, text } of passages) quoted.set(sourceId, [...(quoted.get(sourceId) ?? []), text]);
  const sources: SourceCapture[] = Object.entries(spec.sources).map(([id, source]) => {
    const texts = quoted.get(id) ?? [];
    const snapshot: SourceSnapshot = {
      id,
      runId,
      url: source.url,
      canonicalUrl: source.url,
      title: source.title ?? `Title of ${id}`,
      retrievedAt: ISO_AT,
      provider: 'parallel',
      captureType: 'full_content',
      contentHash: `hash-${id}`,
      contentRef: `content/${runId}/${id}`,
      ...(source.group === undefined ? {} : { independenceGroup: source.group }),
    };
    return { snapshot, content: texts.length === 0 ? `The page ${id} states the facts of the test.` : texts.join('\n') };
  });
  return {
    batch: { id: spec.id, runId, branchId: spec.branchId, sources, passages, candidates },
    passage: (source, text) => ids.of(source, text),
  };
}

/** An evidence ledger of the domain, with its batches, its verdicts and its consolidations, as a test adds them. */
class Ledger {
  readonly runId: string;
  ledger: EvidenceLedger;
  private readonly ids = new PassageIds();

  constructor(plan?: ResearchPlan, runId = 'run_domain') {
    this.runId = runId;
    const created = createEvidenceLedger({ runId, question: QUESTION, referenceTime: ISO_AT, ...(plan === undefined ? {} : { plan }) });
    if (!created.success) throw new Error(created.error.message);
    this.ledger = created.ledger;
  }

  /** Appends a batch and consolidates. */
  add(spec: BatchSpec): Built {
    const built = build(this.ids, this.runId, spec);
    const appended = appendBatch(this.ledger, built.batch);
    if (!appended.success) throw new Error(appended.error.message);
    this.ledger = appended.ledger;
    return this.settled(built);
  }

  /** Stores a batch of verdicts and consolidates. */
  judge(batchId: string, verdicts: readonly VerdictInput[]): this {
    const recorded = recordVerdicts(this.ledger, { id: batchId, runId: this.runId, verdicts: [...verdicts] });
    if (!recorded.success) throw new Error(recorded.error.message);
    this.ledger = recorded.ledger;
    return this.settled(this);
  }

  private settled<T>(value: T): T {
    this.ledger = consolidate(this.ledger).ledger;
    return value;
  }

  claim(text: string): ResearchClaim {
    const claim = this.ledger.claims.find((item) => item.text === text);
    if (claim === undefined) throw new Error(`The ledger has no claim "${text}".`);
    return claim;
  }
}

const statement = (text: string): string => normalizeClaimText(text);

/** The label of a stored verdict: the relation of a passage to a claim, or the comparison of two statements. */
const labelOf = (verdict: { readonly kind: string }): unknown =>
  verdict.kind === 'duplicate' ? (verdict as { label?: unknown }).label : (verdict as { relation?: unknown }).relation;

/** The verdict of a screening of a pivotal claim, as a task states it. `judge` names the model that made the check that the escalation asked for. */
const screening = (claim: string, questionId: string, relevance: BinaryJudgment, correctness: BinaryJudgment, judge: 'decision_provider' | 'research_model'): VerdictInput => ({
  kind: 'answer',
  claim: statement(claim),
  questionId,
  relevance: relevance.decision,
  correctness: correctness.decision,
  escalation: escalationOf(relevance, correctness, { pivotal: true, researchModelChecked: judge === 'research_model' }),
  judgment: judge === 'decision_provider'
    ? { providerId: 'fixture', modelId: 'judge-1', score: correctness.decision.score, source: judge }
    : { providerId: 'cerebras', modelId: 'qwen-test', score: correctness.decision.score, uncertain: true, source: judge },
});

/** The judgment of the decision provider on a relation: its label, its strength and its uncertainty. */
const judgmentOf = (label: Relation, score: number, uncertain = false, rest: Partial<ClaimJudgment> = {}): ClaimJudgment => ({
  providerId: 'fixture',
  modelId: 'judge-1',
  label,
  score,
  ...(uncertain ? { uncertain: true } : {}),
  source: 'decision_provider',
  ...rest,
});

const relation = (claim: string, passageId: string, label: Relation, score: number, uncertain = false): VerdictInput => ({
  kind: 'relation',
  claim: statement(claim),
  passageId,
  relation: label,
  judgment: judgmentOf(label, score, uncertain),
});

const duplicate = (first: string, second: string, label: 'duplicate' | 'distinct', uncertain = false): VerdictInput => ({
  kind: 'duplicate',
  claims: [statement(first), statement(second)],
  label,
  judgment: judgmentOf('supports', label === 'duplicate' ? 0.93 : 0.9, uncertain),
});

const binary = (label: 'yes' | 'no', score: number, uncertain = false): BinaryJudgment => ({
  decision: { label, score, ...(uncertain ? { uncertain: true } : {}) },
  probability: label === 'yes' ? score : 1 - score,
});

/** The distribution over the relations that a scripted judgment states with its label. It is a signal: no rule reads it. */
const PROBABILITIES: Readonly<Record<Relation, Readonly<Record<Relation, number>>>> = {
  supports: { supports: 0.97, contradicts: 0.01, insufficient: 0.02 },
  contradicts: { supports: 0.01, contradicts: 0.95, insufficient: 0.04 },
  insufficient: { supports: 0.05, contradicts: 0.05, insufficient: 0.9 },
};

const relationOf = (label: Relation, score: number, uncertain = false): ClaimRelation => ({
  source: 'decision_provider',
  model: 'judge-1',
  relation: {
    decision: { label, score, ...(uncertain ? { uncertain: true } : {}) },
    label,
    probabilities: PROBABILITIES[label],
    confidence: score,
  },
});

const sourceOf = (relevance: BinaryJudgment, primary: BinaryJudgment): SourceJudgment => ({ source: 'decision_provider', model: 'judge-1', relevance, primarySource: primary });

const contains = (text: string, part: string): boolean => normalizeClaimText(text).includes(normalizeClaimText(part));

/** The judgment of a pair that the rules of the providers make: the passage contains the claim, or the rule finds a contradiction. */
function rulePair({ claim, passage }: JudgmentInput): ClaimRelation {
  const label: Relation = contains(passage, claim) ? 'supports' : contradictsByRule(claim, passage) ? 'contradicts' : 'insufficient';
  return relationOf(label, label === 'supports' ? 0.97 : 0.9);
}

interface DecisionScript {
  readonly source?: (source: { title: string; snippet: string }) => SourceJudgment;
  readonly pair?: (pair: JudgmentInput) => ClaimRelation | Promise<ClaimRelation>;
  readonly duplicate?: (pair: { first: string; second: string }) => DuplicateJudgment;
  readonly dependence?: (input: DependenceBatchInput) => readonly DependenceJudgment[];
  readonly answer?: (input: { question: string; answer: string; evidence: string }) => { relevance: BinaryJudgment; correctness: BinaryJudgment };
}

interface Calls {
  /** The sizes of the requests of `judgeClaims`, in their order. */
  claims: number[];
  /** The sizes of the requests of `judgeSources`, in their order. */
  sources: number[];
  /** The pairs of statements that went to `judgeDuplicate`. */
  duplicates: { first: string; second: string }[];
  /** The number of the sources and of the pairs of each request of `judgeDependence`, in their order. */
  dependences: { sources: number; pairs: number }[];
  answers: { question: string; answer: string; evidence: string }[];
}

/** The decisions of a process that a test scripts, and the count of its calls. */
function decisions(script: DecisionScript): { decisions: WorkerDecisions; calls: Calls } {
  const calls: Calls = { claims: [], sources: [], duplicates: [], dependences: [], answers: [] };
  return {
    calls,
    decisions: {
      ...(script.source === undefined
        ? {}
        : {
            judgeSources: async (input) => {
              calls.sources.push(input.sources.length);
              return input.sources.map((source) => script.source!(source));
            },
          }),
      ...(script.pair === undefined
        ? {}
        : {
            judgeClaims: async (input) => {
              calls.claims.push(input.pairs.length);
              return Promise.all(input.pairs.map((pair) => script.pair!(pair)));
            },
          }),
      ...(script.duplicate === undefined
        ? {}
        : {
            judgeDuplicate: async (input) => {
              calls.duplicates.push({ first: input.first, second: input.second });
              return script.duplicate!({ first: input.first, second: input.second });
            },
          }),
      ...(script.dependence === undefined
        ? {}
        : {
            judgeDependence: async (input) => {
              calls.dependences.push({ sources: input.sources.length, pairs: input.pairs.length });
              return script.dependence!(input);
            },
          }),
      ...(script.answer === undefined
        ? {}
        : {
            screenAnswer: async (input) => {
              const { relevance, correctness } = script.answer!({ question: input.question, answer: input.answer, evidence: input.evidence });
              calls.answers.push({ question: input.question, answer: input.answer, evidence: input.evidence });
              return { source: 'decision_provider', model: 'judge-1', relevance, correctness, escalation: escalationOf(relevance, correctness, { pivotal: true, researchModelChecked: false }) } satisfies AnswerScreening;
            },
          }),
    },
  };
}

/** The answer that the research model gives, by the name of the schema of its request and by the number of its call. */
type JudgeScript = (request: { schemaName: string; call: number }) => Record<string, unknown>;

interface ResearchJudge extends GenerationModel {
  /** The identifier of the model, as an adapter of the live mode states it. */
  readonly model: string;
  /** The names of the schema of the requests, in their order. */
  readonly calls: string[];
  /** Each request with the name of its schema and the text of its messages. */
  readonly requests: readonly { readonly schemaName: string; readonly user: string }[];
}

/** The research model as the second judge of the worker. The test states each answer. An answer that its schema refuses makes the call fail.
 * With `time`, one answer takes `latencyMs` on the clock of the harness. An answer that ends at the deadline of its call fails, as the call of an adapter ends there. */
function judgeOf(answer: JudgeScript, time?: { readonly h: { now(): number; tick(ms: number): void }; readonly latencyMs: number }): ResearchJudge {
  const calls: string[] = [];
  const requests: { schemaName: string; user: string }[] = [];
  const judge: GenerationModel = {
    provider: 'cerebras',
    async complete<T>(request: GenerationRequest<T>, context: CallContext): Promise<T> {
      requests.push({ schemaName: request.schemaName, user: request.messages.map(({ content }) => content).join('\n') });
      const call = calls.push(request.schemaName);
      if (time !== undefined) {
        time.h.tick(time.latencyMs);
        if (time.h.now() >= context.deadlineMs) throw new Error('The call of the research model ended at its deadline.');
      }
      const accepted = request.accept(answer({ schemaName: request.schemaName, call }));
      if (!accepted.ok) throw new Error(accepted.defect.message);
      return accepted.value;
    },
  };
  return Object.assign(judge, { model: 'qwen-test', calls, requests });
}

interface Script {
  readonly decisions?: WorkerDecisions;
  readonly judge?: GenerationModel;
  readonly fixtures?: unknown;
}

interface Harness {
  readonly store: InMemoryRunStore;
  readonly service: ResearchService & ResearchOperations;
  readonly providers: WorkerProviders;
  now(): number;
  tick(ms: number): void;
  newRun(topic?: string): Promise<ResearchRun>;
  /** Records a batch and consolidates. */
  record(runId: string, spec: BatchSpec): Promise<Built>;
  plan(runId: string, plan: ResearchPlan): Promise<void>;
  /** The ledger of the run after a consolidation of what was pending, as a round of the loop reads it. */
  ledgerOf(runId: string): Promise<EvidenceLedger>;
  admit(run: ResearchRun, taskType: 'research.plan' | 'research.branch', taskKey: string, input: Record<string, unknown>): Promise<StoredTask>;
  /** Ends a record that no worker started, as a worker does, with the outcome that the test states. */
  end(run: ResearchRun, taskKey: string, outcome: TaskOutcome): Promise<void>;
  perform(run: ResearchRun, task: StoredTask, workers?: WorkerProviders, patch?: Partial<JobHandlerDependencies>): Promise<TaskOutcome>;
  /** One round of the research loop on the committed state of the run, as the kernel of the coordinator runs it. */
  round(loop: ReturnType<typeof createResearchLoop>, runId: string): Promise<RoundDecision>;
}

function harness(script: Script = {}): Harness {
  let at = AT;
  let keys = 0;
  const clock = (): number => at;
  const store = InMemoryRunStore.open({ now: () => new Date(at).toISOString() });
  const service = createResearchService({ store, configuration: DEPLOYMENT, identity: identityOf(clock) });
  const providers = makeProviders({
    mode: 'fixture',
    environment: 'test',
    ledger: new InMemoryProviderAttemptLedger(),
    now: () => at,
    ...(script.decisions === undefined ? {} : { decisions: script.decisions }),
    ...(script.judge === undefined ? {} : { judge: script.judge }),
    ...(script.fixtures === undefined ? {} : { fixtures: script.fixtures }),
  });
  const ids = new Map<string, PassageIds>();
  const passageIdsOf = (runId: string): PassageIds => {
    let idsOfRun = ids.get(runId);
    if (idsOfRun === undefined) ids.set(runId, (idsOfRun = new PassageIds()));
    return idsOfRun;
  };
  return {
    store,
    service,
    providers,
    now: () => at,
    tick: (ms) => {
      at += ms;
    },
    newRun: async (topic = QUESTION) => {
      const created = await service.createRun(OWNER, { topic, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: `adversarial-test-key-${++keys}` });
      return service.advanceRun(created.id, { to: 'researching' });
    },
    record: async (runId, spec) => {
      const built = build(passageIdsOf(runId), runId, spec);
      const { id, branchId, sources, passages, candidates } = built.batch;
      await service.recordEvidence(runId, { taskKey: id, branchId, sources, passages, candidates });
      await service.consolidateEvidence(runId);
      return built;
    },
    plan: async (runId, plan) => {
      await service.setPlan(runId, { plan, classification: intakeLabels(intentByFilter(QUESTION)) });
      await service.consolidateEvidence(runId);
    },
    ledgerOf: async (runId) => {
      await service.consolidateEvidence(runId);
      const ledger = (await service.loadRun(runId)).ledger;
      if (ledger === null) throw new Error('The run has no ledger.');
      return ledger;
    },
    admit: async (run, taskType, taskKey, input) => (await store.tasks.admit({ runId: run.id, taskType, taskKey, attempt: 1, input })).task,
    end: async (run, taskKey, outcome) => {
      await service.startTask(run.id, taskKey);
      await service.endTask(run.id, taskKey, outcome);
    },
    perform: (run, task, workers = providers, patch = {}) =>
      createJobHandler(task.taskType as Exclude<WorkerTaskType, 'research.run'>, { operations: service, providers: workers, settings: WORKER_SETTINGS, log: QUIET, now: () => at, ...patch })(
        { runId: run.id, taskKey: task.taskKey, attempt: task.attempt } as TaskParameters,
        fakeContext(),
      ),
    round: (loop, runId) =>
      store.transaction(async (tx) => {
        const run = (await tx.runs.lock(runId)).run as ResearchRun;
        return loop.round({
          run,
          coordinator: { cursor: 0, wakeGeneration: 0, deadlineAt: null },
          outcomes: [],
          tasks: await tx.tasks.list(runId, { limit: 1_000 }),
          operations: createResearchService({ store: tx, configuration: OPERATIONS_CONFIGURATION, identity: identityOf(clock) }),
          now: at,
          researchAttempts: async () => [],
          admit: async (intent: TaskIntent) => (await tx.tasks.admit(intent)).task,
          cancel: async (taskKey: string) => {
            try {
              await tx.tasks.cancel(runId, taskKey);
            } catch (error) {
              // A record that a worker started keeps its state. The kernel of the coordinator cancels its task in the queue.
              if ((error as { code?: unknown } | null)?.code !== 'conflict') throw error;
            }
          },
        });
      }),
  };
}

function fakeContext(): TaskContext {
  return {
    taskID: randomUUID(),
    heartbeat: async (): Promise<void> => undefined,
    awaitEvent: async () => undefined,
    sleepUntil: async () => undefined,
  } as unknown as TaskContext;
}

/** The operations of the service, with each call of `recordEvidence` noted before it runs. */
function recording(service: ResearchService & ResearchOperations, calls: RecordEvidenceInput[]): ResearchOperations {
  const target = service as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = new Set([...Object.getOwnPropertyNames(target), ...Object.getOwnPropertyNames(Object.getPrototypeOf(target))]);
  return Object.fromEntries(
    [...names].filter((name) => name !== 'constructor' && typeof target[name] === 'function').map((name) => [
      name,
      async (...args: unknown[]) => {
        if (name === 'recordEvidence') calls.push(args[1] as RecordEvidenceInput);
        return target[name](...args);
      },
    ]),
  ) as unknown as ResearchOperations;
}

function resultOf(url: string, title: string, snippet: string, repeated = false, group?: string): RetrievedResult {
  return {
    url,
    title,
    snippet,
    provider: 'fixture',
    retrievedAt: ISO_AT,
    rank: 0,
    canonicalUrl: url,
    contentHash: contentHashOf(snippet),
    captureType: 'search_excerpt',
    repeated,
    ...(group === undefined ? {} : { independenceGroup: group }),
  };
}

/** The providers of the fixture mode with a retrieval that a test scripts. The policy of the retrieval removed the repetitions of one answer and marked the rest. */
function scriptedRetrieval(base: WorkerProviders, results: readonly RetrievedResult[]): WorkerProviders {
  const retrieval: RetrievalPolicy = {
    default: base.retrieval.default,
    complementary: base.retrieval.complementary,
    refusedLinks: base.retrieval.refusedLinks,
    retrieve: async(): Promise<RetrievalOutcome> => ({ results: [...results], refused: 0, duplicates: 0, attempts: [], durationMs: 1 }),
  };
  return { ...base, retrieval };
}

function result(task: StoredTask, outcome: TaskOutcome): Readonly<Record<string, unknown>> {
  if (!outcome.ok) throw new Error(`The task "${task.taskKey}" failed: ${JSON.stringify(outcome.error)}`);
  return outcome.result;
}

const tasksOf = async (h: Harness, runId: string, test: (task: StoredTask) => boolean = () => true): Promise<StoredTask[]> =>
  (await h.store.tasks.list(runId, { limit: 1_000 })).filter(test);

/** Admits one branch task and performs it. */
async function branch(h: Harness, run: ResearchRun, workers: WorkerProviders, input: BranchInput, patch: Partial<JobHandlerDependencies> = {}): Promise<Readonly<Record<string, unknown>>> {
  const task = await h.admit(run, 'research.branch', jobTaskKey('research.branch', run.id, input, 1), { ...input });
  return result(task, await h.perform(run, task, workers, patch));
}

const verificationOf = (ledger: EvidenceLedger, review: readonly ReviewFlag[] = [], part = 1): VerificationObjective => ({ review, saw: verificationFingerprint(ledger), part });

async function admitVerification(h: Harness, run: ResearchRun, objective: VerificationObjective): Promise<StoredTask> {
  return h.admit(run, 'research.plan', jobTaskKey('research.plan', run.id, { verification: objective }, 1), { verification: objective, untilMs: h.now() + VERIFICATION_BUDGET_MS });
}

/** Runs one verification of the state of the ledger of the run. The result is the result of the task and the ledger after its consolidation. */
async function verify(h: Harness, run: ResearchRun, review: readonly ReviewFlag[] = []): Promise<{ result: Readonly<Record<string, unknown>>; ledger: EvidenceLedger }> {
  const task = await admitVerification(h, run, verificationOf(await h.ledgerOf(run.id), review));
  const outcome = await h.perform(run, task);
  return { result: result(task, outcome), ledger: await h.ledgerOf(run.id) };
}

/** One claim that the question of the toll answers, with the passage of a source that states it. */
const TOLL_CASE: BatchSpec = {
  id: 'batch_1',
  branchId: 'branch_a',
  sources: { 'src-district': DISTRICT },
  claims: [{ text: TOLL, questions: ['q_toll'], quotes: [['src-district', TOLL]] }],
};

/** Two claims that answer the same question with different values. Each passage states its claim, so the rule of a contradiction finds each passage against the other claim. */
const COMPETING: BatchSpec = {
  id: 'batch_1',
  branchId: 'branch_a',
  sources: { 'src-district': DISTRICT, 'src-forum': FORUM },
  claims: [
    { text: TOLL, questions: ['q_toll'], quotes: [['src-district', TOLL]] },
    { text: LOWER_TOLL, questions: ['q_toll'], quotes: [['src-forum', LOWER_TOLL]] },
  ],
};

describe('the independence group of a source (spec.md §4.5, §6)', () => {
  const REVENUE = 'Northwind reported revenue of $4.2 billion for 2024.';
  const QUOTE = 'Northwind reported revenue of $4.2 billion for 2024';
  const GROUP = 'northwind-2024-results';
  const RELEASE = 'https://ir.northwind.example/news/2024-results';
  const COPY = 'https://www.citydaily.example.net/business/northwind-2024';

  const MORNING = 'https://www.morningreport.example.org/markets/northwind-year';
  const ANALYST = 'https://www.independent-research.example.edu/notes/northwind-2024';
  const EVENING = 'https://www.eveningreport.example.org/markets/northwind-accounts';
  const TOPIC = 'What revenue did Northwind report for 2024?';
  const KEYWORDS = ['northwind', 'revenue', '2024'];
  const SNIPPET_COPY = 'Northwind reported revenue of $4.2 billion for 2024, up 9 percent from 2023.';
  const SNIPPET_DERIVED = 'In its 2024 accounts, Northwind reported revenue of $4.2 billion for 2024, a record for the company.';
  const SNIPPET_CHECK = 'Our check of the filing confirms the figure: Northwind reported revenue of $4.2 billion for 2024.';
  const DOCUMENTS = [
    ['northwind-release', RELEASE, 'Northwind announces its 2024 results', SNIPPET_COPY],
    ['city-daily', COPY, 'City Daily: Northwind results', SNIPPET_COPY],
    ['morning-report', 'https://www.morningreport.example.org/markets/northwind-year', 'Morning Report: the Northwind year', SNIPPET_DERIVED],
    ['analyst-note', 'https://www.independent-research.example.edu/notes/northwind-2024', 'Analyst note on the Northwind accounts', SNIPPET_CHECK],
  ] as const;

  /** Four documents of the question on four hosts. With `grouped`, the origin, its syndicated copy and the report that derives from it state their group. */
  const northwind = (grouped: boolean): FixtureSetInput => ({
    version: 1,
    name: grouped ? 'northwind-with-a-group' : 'northwind-without-a-group',
    documents: DOCUMENTS.map(([id, url, title, snippet], index) => ({ id, url, title, keywords: KEYWORDS, snippet, content: snippet, ...(grouped && index < 3 ? { independenceGroup: GROUP } : {}) })),
    cases: [
      {
        id: 'northwind-revenue',
        kind: 'answerable',
        question: TOPIC,
        plan: {
          question: TOPIC,
          requiredQuestions: [{ id: 'rq-revenue', text: TOPIC, importance: 1 }],
          branches: [{ id: 'b-revenue', objective: 'Find the revenue that Northwind reported for 2024.', requiredQuestionIds: ['rq-revenue'], queries: ['Northwind revenue 2024'] }],
        },
        analyses: [],
        claims: DOCUMENTS.map(([document]) => ({ text: REVENUE, quote: QUOTE, document })),
        classifications: [],
        judgments: [],
        scores: [],
      },
    ],
  });

  /** The titles of the release, of its syndicated copy and of the report that derives from it. */
  const DERIVES_FROM_RELEASE: readonly string[] = ['Northwind announces its 2024 results', 'City Daily: Northwind results', 'Morning Report: the Northwind year'];

  /** The fixture set with a fifth document: another report that derives from the release. */
  const northwindWithEveningReport = (): FixtureSetInput => {
    const base = northwind(false);
    return {
      ...base,
      name: 'northwind-with-an-evening-report',
      documents: [...base.documents, { id: 'evening-report', url: EVENING, title: 'Evening Report: the Northwind accounts', keywords: KEYWORDS, snippet: SNIPPET_DERIVED, content: SNIPPET_DERIVED }],
      cases: base.cases.map((item) => ({ ...item, claims: [...item.claims, { text: REVENUE, quote: QUOTE, document: 'evening-report' }] })),
    };
  };

  /** A decision provider that judges each source relevant and not a primary source. A pair of two sources that both derive from the release is dependent, and each other pair is independent. */
  const dependenceOn = (derived: readonly string[]) =>
    decisions({
      source: () => sourceOf(binary('yes', 0.97), binary('no', 0.9)),
      dependence: ({ sources, pairs }) =>
        pairs.map(({ first, second }) => {
          const dependent = [sources[first]!, sources[second]!].every((source) => derived.includes(source.title));
          return {
            source: 'decision_provider',
            model: 'judge-1',
            decision: dependent ? { label: 'dependent', score: 0.9 } : { label: 'independent', score: 0.9 },
            screen: 'decision_provider',
            probability: dependent ? 0.9 : 0.1,
          } satisfies DependenceJudgment;
        }),
    });

  /** The input of one branch task with the queries of a test. */
  const branchOf = (queries: readonly string[]): BranchInput => ({
    branchId: 'b-revenue',
    objective: 'Find the revenue that Northwind reported for 2024.',
    queries: [...queries],
    queryPurposes: queries.map(() => 'broad' as const),
    requiredQuestionIds: ['rq-revenue'],
    round: 1,
  });

  /** The name of the group of a set of sources: a digest of their canonical links. */
  const groupOf = (links: readonly string[]): string => `dep_${createHash('sha256').update([...links].sort().join('\n'), 'utf8').digest('hex').slice(0, 24)}`;

  /** The title and the group of each source of a batch, in the order of the titles. */
  const groupsOf = (batch: RecordEvidenceInput | undefined): readonly (readonly [string, string | null])[] =>
    (batch?.sources ?? []).map(({ snapshot }) => [snapshot.title, snapshot.independenceGroup ?? null] as const).sort(([left], [right]) => left.localeCompare(right));

  const snapshotOf = (runId: string, id: string, url: string, independenceGroup: string): SourceSnapshot => ({
    id,
    runId,
    url,
    canonicalUrl: url,
    title: `Source ${id}`,
    retrievedAt: ISO_AT,
    provider: 'parallel',
    captureType: 'full_content',
    contentHash: `hash-${id}`,
    contentRef: `content/${runId}/${id}`,
    independenceGroup,
  });

  test('a source that states an independence group belongs to that group on each host, and a source without a group belongs to its host', () => {
    expect([independenceKey({ canonicalUrl: RELEASE, independenceGroup: GROUP }, 'Revenue was $4.2 billion.'), independenceKey({ canonicalUrl: COPY, independenceGroup: GROUP }, 'A syndicated copy of the release.')]).toEqual([
      `group:${GROUP}`,
      `group:${GROUP}`,
    ]);
    expect(independenceKey({ canonicalUrl: COPY }, 'A syndicated copy of the release.')).toBe('host:citydaily.example.net');
  });

  test('the ledger refuses a blank group and a group above its limit at the location of the member, and it stores a valid group on the snapshot', () => {
    const ledger = new Ledger(planOf(['q_revenue', 'What revenue did Northwind report for 2024?', 1]));
    const batchOf = (id: string, independenceGroup: string): EvidenceBatch => ({
      id,
      runId: ledger.runId,
      branchId: 'branch_a',
      sources: [{ snapshot: snapshotOf(ledger.runId, 'src-release', RELEASE, independenceGroup), content: REVENUE }],
      passages: [{ key: 'p0', sourceId: 'src-release', text: REVENUE }],
      candidates: [{ key: 'c0', text: REVENUE, kind: 'fact', requiredQuestionIds: ['q_revenue'], evidence: [{ passageKey: 'p0', relation: 'supports' }] }],
    });
    /** The location and the code of the first rejection of a batch. */
    const firstRejection = (appended: ReturnType<typeof appendBatch>): unknown =>
      appended.success ? appended.rejected[0] && [appended.rejected[0].path, appended.rejected[0].code] : appended.error;
    const blank = appendBatch(ledger.ledger, batchOf('batch_blank', '   '));
    expect(blank.success).toBe(true);
    // The group is refused at the location of its member. Its source is then not in the ledger, so its passage and its claim are refused too.
    expect(firstRejection(blank)).toEqual(['sources[0].snapshot.independenceGroup', 'blank_text']);
    expect(blank.success && blank.accepted).toEqual({ sources: 0, passages: 0, candidates: 0 });
    const tooLong = appendBatch(ledger.ledger, batchOf('batch_long', 'g'.repeat(201)));
    expect(tooLong.success).toBe(true);
    expect(firstRejection(tooLong)).toEqual(['sources[0].snapshot.independenceGroup', 'too_big']);
    expect(tooLong.success && tooLong.accepted).toEqual({ sources: 0, passages: 0, candidates: 0 });

    const stored = ledger.add({
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { 'src-release': { url: RELEASE, group: GROUP }, 'src-copy': { url: COPY, group: GROUP }, 'src-analyst': { url: 'https://research.example/notes/2024' } },
      claims: [{ text: REVENUE, questions: ['q_revenue'], quotes: [['src-release', REVENUE], ['src-copy', REVENUE], ['src-analyst', REVENUE]] }],
    });
    void stored;
    expect(ledger.ledger.sources.map(({ canonicalUrl, independenceGroup }) => [canonicalUrl, independenceGroup ?? null])).toEqual([
      [RELEASE, GROUP],
      [COPY, GROUP],
      ['https://research.example/notes/2024', null],
    ]);
    // Three passages on three hosts support the claim. Two of them belong to one group, so two sources are independent.
    expect(ledger.claim(REVENUE).independentCorroboration).toBe(2);
  });

  test('through the fixture providers: a syndicated copy and a report that derives from a source count once with it, and an independent source counts once more', async () => {
    /** One branch search through the search adapter of the fixture set. */
    const search = async (grouped: boolean): Promise<{ ledger: EvidenceLedger; batch: RecordEvidenceInput | undefined }> => {
      const h = harness({ fixtures: northwind(grouped) });
      const run = await h.newRun(TOPIC);
      const calls: RecordEvidenceInput[] = [];
      await branch(
        h,
        run,
        h.providers,
        { branchId: 'b-revenue', objective: 'Find the revenue that Northwind reported for 2024.', queries: ['Northwind revenue 2024'], queryPurposes: ['broad'], requiredQuestionIds: ['rq-revenue'], round: 1 },
        { operations: recording(h.service, calls) },
      );
      return { ledger: await h.ledgerOf(run.id), batch: calls.at(-1) };
    };

    const grouped = await search(true);
    // The search adapter states the group of each document that has one, and the branch gives it to the ledger.
    expect(grouped.batch?.sources.map(({ snapshot: { title, independenceGroup } }) => [title, independenceGroup ?? null])).toEqual([
      ['Morning Report: the Northwind year', GROUP],
      ['Analyst note on the Northwind accounts', null],
      ['Northwind announces its 2024 results', GROUP],
      ['City Daily: Northwind results', GROUP],
    ]);
    expect(grouped.ledger.sources.map(({ independenceGroup }) => independenceGroup ?? null)).toEqual([GROUP, null, GROUP, GROUP]);
    // Four sources support the claim. Three of them belong to one group, so the claim has two independent sources.
    expect(grouped.ledger.claims.map(({ text, independentCorroboration, status }) => [text, independentCorroboration, status])).toEqual([[REVENUE, 2, 'supported']]);
    expect(grouped.ledger.links).toHaveLength(4);

    // Without the group, the same excerpt of more than 40 characters on two hosts counts once, and the report that rewrites it counts once more.
    const ungrouped = await search(false);
    expect(ungrouped.batch?.sources.every(({ snapshot }) => snapshot.independenceGroup === undefined)).toBe(true);
    expect(ungrouped.ledger.claims.map(({ independentCorroboration }) => independentCorroboration)).toEqual([3]);
  });

  test('through a judgment of dependence: the origin, its syndicated copy and the report that derives from it get one group, and they count once with it', async () => {
    const scripted = dependenceOn(DERIVES_FROM_RELEASE);
    // The search adapter states no group. The decision provider judges the dependence of the sources of the answer.
    const h = harness({ decisions: scripted.decisions, fixtures: northwind(false) });
    const run = await h.newRun(TOPIC);
    const calls: RecordEvidenceInput[] = [];
    const outcome = await branch(h, run, h.providers, branchOf(['Northwind revenue 2024']), { operations: recording(h.service, calls) });
    // Four sources give six pairs. No two sources have the same text, so the six pairs go to the decision provider in one request.
    expect(scripted.calls.dependences).toEqual([{ sources: 4, pairs: 6 }]);
    // The result of the task states how many sources got their group from the judgment.
    expect(outcome).toMatchObject({ outcome: 'applied', sources: 4, grouped: 3 });
    // The name of the group is a digest of the canonical links of the set, so that the same set has the same name in each answer.
    const group = groupOf([RELEASE, COPY, MORNING]);
    const grouped: readonly (readonly [string, string | null])[] = [
      ['Analyst note on the Northwind accounts', null],
      ['City Daily: Northwind results', group],
      ['Morning Report: the Northwind year', group],
      ['Northwind announces its 2024 results', group],
    ];
    // The batch of the query states the group before the ledger stores the sources. The batch of the claims states it again.
    expect([calls[0]?.part, groupsOf(calls[0])]).toEqual(['q0', grouped]);
    expect(groupsOf(calls.at(-1))).toEqual(grouped);
    const ledger = await h.ledgerOf(run.id);
    expect(ledger.sources.map(({ canonicalUrl, independenceGroup }) => [canonicalUrl, independenceGroup ?? null] as const).sort(([left], [right]) => left.localeCompare(right))).toEqual([
      [RELEASE, group],
      [COPY, group],
      [ANALYST, null],
      [MORNING, group],
    ]);
    // Four sources support the claim. Three of them belong to one group, so the claim has two independent sources.
    expect([ledger.claims.map(({ independentCorroboration, status }) => [independentCorroboration, status]), ledger.links.length]).toEqual([[[2, 'supported']], 4]);
  });

  test('a judgment of dependence that is uncertain, a call that fails, and a decision provider without the judgment state no group: the sources count as they did', async () => {
    const source = (): SourceJudgment => sourceOf(binary('yes', 0.97), binary('no', 0.9));
    const uncertain = decisions({
      source,
      dependence: ({ pairs }) => pairs.map(() => ({ source: 'decision_provider', model: 'judge-1', decision: { label: 'dependent', score: 0.6, uncertain: true }, screen: 'decision_provider', probability: 0.6 })),
    });
    const failing = decisions({
      source,
      dependence: () => {
        throw new ProviderError('provider_unavailable', { provider: 'jev', operation: 'judge_dependence', message: 'The provider answered 503.' });
      },
    });
    const statesNoGroup = async (name: string, script: Script): Promise<void> => {
      const h = harness({ fixtures: northwind(false), ...script });
      const run = await h.newRun(TOPIC);
      const outcome = await branch(h, run, h.providers, branchOf(['Northwind revenue 2024']));
      const ledger = await h.ledgerOf(run.id);
      // The task succeeds. No source has a group, and the claim has three groups: one for the copy, one for the report and one for the analysis.
      expect([name, outcome?.outcome, outcome?.sources, outcome?.grouped, outcome?.dependence, ledger.sources.length, ledger.sources.some(({ independenceGroup }) => independenceGroup !== undefined), ledger.claims.map(({ independentCorroboration }) => independentCorroboration)]).toEqual([
        name,
        'applied',
        4,
        0,
        // The result of the task says that the six pairs got a judgment, or that no one judged them because the call failed.
        DEPENDENCE_OF[name],
        4,
        false,
        [3],
      ]);
    };
    const DEPENDENCE_OF: Record<string, { pairs: number; unjudged: number }> = { 'a judgment that is uncertain': { pairs: 6, unjudged: 0 }, 'a call that fails': { pairs: 6, unjudged: 6 }, 'no judgment': { pairs: 0, unjudged: 0 } };
    await statesNoGroup('a judgment that is uncertain', { decisions: uncertain.decisions });
    await statesNoGroup('a call that fails', { decisions: failing.decisions });
    // The decision provider of the fixture mode makes no judgment of a dependence.
    await statesNoGroup('no judgment', {});
    expect([uncertain.calls.dependences, failing.calls.dependences]).toEqual([
      [{ sources: 4, pairs: 6 }],
      [{ sources: 4, pairs: 6 }],
    ]);
  });

  test('a copy needs no question to the decision provider: the comparison of the texts states its group', async () => {
    // This provider states that each pair is independent.
    const scripted = dependenceOn([]);
    const h = harness({ decisions: scripted.decisions, fixtures: northwind(false) });
    const run = await h.newRun(TOPIC);
    // The copy has the title and the snippet of the release at another link.
    const workers = scriptedRetrieval(h.providers, [resultOf(RELEASE, 'Northwind announces its 2024 results', SNIPPET_COPY), resultOf(COPY, 'Northwind announces its 2024 results', SNIPPET_COPY)]);
    const outcome = await branch(h, run, workers, branchOf(['Northwind revenue 2024']));
    // The decision provider got no question, and the two sources have one group. They count once.
    expect([scripted.calls.dependences, outcome?.grouped]).toEqual([[], 2]);
    const ledger = await h.ledgerOf(run.id);
    expect([ledger.sources.map(({ independenceGroup }) => independenceGroup), ledger.claims.map(({ independentCorroboration }) => independentCorroboration)]).toEqual([[groupOf([RELEASE, COPY]), groupOf([RELEASE, COPY])], [1]]);
  });

  test('a source that another answer of the branch finds again keeps its group, and a new source that depends on it joins the group', async () => {
    // The provider states that the new report of the second answer depends on the release too.
    const scripted = dependenceOn([...DERIVES_FROM_RELEASE, 'Evening Report: the Northwind accounts']);
    const h = harness({ decisions: scripted.decisions, fixtures: northwindWithEveningReport() });
    const run = await h.newRun(TOPIC);
    // Two queries. The answer of the second query waits until the ledger has the batch of the first, so the order of the two answers is fixed.
    let hasFirstBatch = (): void => undefined;
    const firstBatch = new Promise<void>((resolve) => {
      hasFirstBatch = resolve;
    });
    const answers: Readonly<Record<string, readonly RetrievedResult[]>> = {
      'Northwind revenue 2024': [resultOf(RELEASE, 'Northwind announces its 2024 results', SNIPPET_COPY), resultOf(COPY, 'City Daily: Northwind results', SNIPPET_COPY)],
      'Northwind 2024 accounts': [resultOf(RELEASE, 'Northwind announces its 2024 results', SNIPPET_COPY), resultOf(EVENING, 'Evening Report: the Northwind accounts', SNIPPET_DERIVED)],
    };
    const workers: WorkerProviders = {
      ...h.providers,
      retrieval: {
        default: h.providers.retrieval.default,
        complementary: h.providers.retrieval.complementary,
        refusedLinks: h.providers.retrieval.refusedLinks,
        retrieve: async (request) => {
          if (request.query.includes('accounts')) await firstBatch;
          return { results: [...(answers[request.query] ?? [])], refused: 0, duplicates: 0, attempts: [], durationMs: 1 };
        },
      },
    };
    const calls: RecordEvidenceInput[] = [];
    const operations = recording(h.service, calls);
    const record: ResearchOperations['recordEvidence'] = async (runId, input) => {
      const recorded = await operations.recordEvidence(runId, input);
      if (input.part === 'q0') hasFirstBatch();
      return recorded;
    };
    const outcome = await branch(h, run, workers, branchOf(['Northwind revenue 2024', 'Northwind 2024 accounts']), { operations: { ...operations, recordEvidence: record } });
    // The first answer sends the release and the copy to the decision provider. The release has its group when the second answer comes, so the second answer sends only the release and the new report.
    expect(scripted.calls.dependences).toEqual([
      { sources: 2, pairs: 1 },
      { sources: 2, pairs: 1 },
    ]);
    expect([outcome?.sources, outcome?.grouped]).toEqual([3, 3]);
    // The batch of the second answer states the group of the release again, and the new report states the same group.
    const first: readonly (readonly [string, string | null])[] = [
      ['City Daily: Northwind results', groupOf([RELEASE, COPY])],
      ['Northwind announces its 2024 results', groupOf([RELEASE, COPY])],
    ];
    const second: readonly (readonly [string, string | null])[] = [
      ['Evening Report: the Northwind accounts', groupOf([RELEASE, COPY])],
      ['Northwind announces its 2024 results', groupOf([RELEASE, COPY])],
    ];
    expect([calls[0]?.part, calls[1]?.part, groupsOf(calls[0]), groupsOf(calls[1])]).toEqual(['q0', 'q1', first, second]);
    const ledger = await h.ledgerOf(run.id);
    expect(ledger.sources.map(({ canonicalUrl, independenceGroup }) => [canonicalUrl, independenceGroup ?? null] as const).sort(([left], [right]) => left.localeCompare(right))).toEqual([
      [RELEASE, groupOf([RELEASE, COPY])],
      [COPY, groupOf([RELEASE, COPY])],
      [EVENING, groupOf([RELEASE, COPY])],
    ]);
    // Three sources support the claim in one group, so the claim has one independent source.
    expect([ledger.claims.map(({ independentCorroboration }) => independentCorroboration), ledger.links.length]).toEqual([[1], 3]);
  });

  test('through the adapter of Jev and its fallback: an answer of the provider gives the group, and a provider that fails states none and makes no call to the research model', async () => {
    let down = false;
    const requests: { sources: number; pairs: number }[] = [];
    // The adapter sends its requests to this client. It answers that a pair derives from one origin, but a pair with the analyst note.
    const fetch = async (_endpoint: string, init: RequestInit): Promise<Response> => {
      if (down) return new Response('The provider is not available.', { status: 503 });
      const body = JSON.parse(String(init.body)) as { state: { items?: { title: string }[] }; questions: Record<string, { type: string; instructions?: string }> };
      const dependence = Object.values(body.questions).some((question) => /derive from one origin/.test(question.instructions ?? ''));
      if (dependence) requests.push({ sources: body.state.items?.length ?? 0, pairs: Object.keys(body.questions).length });
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, question]) => {
          const named = [...(question.instructions ?? '').matchAll(/state\.items\[(\d+)\]/g)].map((match) => Number(match[1]));
          const analyst = named.some((at) => body.state.items?.[at]?.title.startsWith('Analyst note'));
          return [id, { type: 'noul', noul: /derive from one origin/.test(question.instructions ?? '') && analyst ? 0.1 : 0.88 }];
        }),
      );
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: 410, output_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const ledger = new InMemoryProviderAttemptLedger();
    const jev = createJevDecisionProvider({ apiKey: 'test-key-not-a-secret', ledger, now: () => AT, fetch });
    const model = judgeOf(() => ({ correct: true, confidence: 0.5 }));
    const fallback = withDecisionFallback({ primary: jev, research: { model, reserve: () => 'reservation_1' }, ledger, now: () => AT });
    const search = async (): Promise<{ run: ResearchRun; outcome: Readonly<Record<string, unknown>>; corroboration: (number | undefined)[]; attempts: string[] }> => {
      const h = harness({ decisions: fallback, fixtures: northwind(false) });
      const run = await h.newRun(TOPIC);
      const outcome = await branch(h, run, h.providers, branchOf(['Northwind revenue 2024']));
      const corroboration = (await h.ledgerOf(run.id)).claims.map(({ independentCorroboration }) => independentCorroboration);
      const attempts = (await ledger.listAttempts(run.id)).map((attempt) => `${attempt.provider}:${attempt.operation}:${attempt.status}`).sort();
      return { run, outcome, corroboration, attempts };
    };
    const answered = await search();
    // One request of six pairs went to the provider for the dependence. The three sources that derive from the release have one group.
    expect([requests, answered.outcome, answered.corroboration]).toMatchObject([[{ sources: 4, pairs: 6 }], { outcome: 'applied', sources: 4, grouped: 3, dependence: { pairs: 6, unjudged: 0 } }, [2]]);
    expect([answered.attempts, fallback.fallbacks(answered.run.id)]).toEqual([['jev:judge:succeeded', 'jev:judge:succeeded'], []]);

    // The provider is down. The task succeeds, no source has a group, and the sources count as they did without one.
    down = true;
    const failed = await search();
    // The result of the task says that no one judged the six pairs: the fallback gives a skipped judgment for each of them.
    expect([failed.outcome, failed.corroboration, requests]).toMatchObject([{ outcome: 'applied', sources: 4, grouped: 0, dependence: { pairs: 6, unjudged: 6 } }, [3], [{ sources: 4, pairs: 6 }]]);
    // The dependence of two sources is no essential judgment. The fallback made no call to the research model, and it recorded that no one judged the six pairs.
    expect([model.calls, fallback.fallbacks(failed.run.id).map(({ operation, coverage }) => ({ operation, coverage })).sort((left, right) => left.operation.localeCompare(right.operation))]).toEqual([
      [],
      [
        { operation: 'judgeDependence', coverage: { deterministic_filter: 0, research_model: 0, skipped: 6 } },
        { operation: 'judgeSources', coverage: { deterministic_filter: 8, research_model: 0, skipped: 0 } },
      ],
    ]);
  });
});

describe('the verdicts of the evidence ledger (spec.md §4.5)', () => {
  test('a contradiction that a rule finds is a candidate: the verdict comes from the judge, and the judge can deny it', () => {
    // Two passages state two values with the same words. The rule in code finds a contradiction in each direction.
    expect([contradictsByRule(TOLL, LOWER_TOLL), contradictsByRule(LOWER_TOLL, TOLL)]).toEqual([true, true]);
    const ledger = new Ledger(planOf(Q_TOLL));
    const built = ledger.add(COMPETING);
    const district = built.passage('src-district', TOLL);
    const forum = built.passage('src-forum', LOWER_TOLL);
    // No verdict: each claim has the one link that its extraction made. No rule of the ledger made a contradiction.
    expect(ledger.ledger.links.map(({ claimId, passageId, relation }) => [claimId, passageId, relation])).toEqual([
      ['claim-1', district, 'supports'],
      ['claim-2', forum, 'supports'],
    ]);
    expect(ledger.ledger.contradictionGroups).toEqual([]);

    // The judge denies the contradiction that the rule found: the forum passage is about the claim and proves nothing.
    ledger.judge('verdicts_1', [relation(TOLL, forum, 'insufficient', 0.97)]);
    expect(ledger.ledger.contradictionGroups).toEqual([]);
    expect(ledger.claim(TOLL)).toMatchObject({ status: 'supported', evidenceIds: [district, forum] });
    expect(ledger.ledger.unresolved).toEqual([]);

    // Another verdict confirms it. The claim has support and a contradiction, and the coverage of its question is partial.
    ledger.judge('verdicts_2', [relation(TOLL, forum, 'contradicts', 0.95)]);
    expect(ledger.claim(TOLL).status).toBe('contested');
    expect(ledger.ledger.contradictionGroups).toMatchObject([{ id: 'contradiction-1', claimIds: ['claim-1', 'claim-2'], passageIds: [forum] }]);
    expect(ledger.ledger.verdicts.map((verdict) => [verdict.id, verdict.batchId, labelOf(verdict)])).toEqual([
      ['verdict-1', 'verdicts_1', 'insufficient'],
      ['verdict-2', 'verdicts_2', 'contradicts'],
    ]);
    // The last verdict on a passage states the relation of its link.
    expect(ledger.ledger.links.find(({ claimId, passageId }) => claimId === 'claim-1' && passageId === forum)?.relation).toBe('contradicts');
    expect(ledger.ledger.coverage).toEqual([{ requiredQuestionId: 'q_toll', state: 'partial', claimIds: ['claim-1', 'claim-2'] }]);
  });

  test('a contradiction group keeps a stable id, its claims and its passages, and a justification that computes no average', () => {
    const ledger = new Ledger(planOf(Q_TOLL));
    // The first claim quotes the forum passage as a contradiction. The forum passage supports the second claim.
    const built = ledger.add({
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { 'src-district': DISTRICT, 'src-forum': FORUM },
      claims: [
        { text: TOLL, questions: ['q_toll'], quotes: [['src-district', TOLL], ['src-forum', LOWER_TOLL, 'contradicts']] },
        { text: LOWER_TOLL, questions: ['q_toll'], quotes: [['src-forum', LOWER_TOLL]] },
      ],
    });
    const forum = built.passage('src-forum', LOWER_TOLL);
    // A passage belongs to the group when it puts two different claims against each other.
    expect(ledger.ledger.contradictionGroups).toEqual([
      {
        id: 'contradiction-1',
        claimIds: ['claim-1', 'claim-2'],
        passageIds: [forum],
        members: [
          { claimId: 'claim-1', supportingPassageIds: [], contradictingPassageIds: [forum] },
          { claimId: 'claim-2', supportingPassageIds: [forum], contradictingPassageIds: [] },
        ],
        justification: `S2 supports "${LOWER_TOLL}" and contradicts "${TOLL}". No verdict states these relations. The claims stay apart: the ledger computes no average.`,
      },
    ]);
    // The claims stay apart, each with its own text and status.
    expect(ledger.ledger.claims.map(({ text, status }) => [text, status])).toEqual([
      [TOLL, 'contested'],
      [LOWER_TOLL, 'supported'],
    ]);
    expect(ledger.ledger.unresolved).toEqual([
      { questionId: 'q_toll', description: `A finding that answers this required question is contested or refuted, so its answer is not sure: "${Q_TOLL[1]}"`, importance: 1 },
      {
        claimIds: ['claim-1', 'claim-2'],
        description: `The evidence disagrees between 2 findings, and the research did not settle which is correct: "${TOLL}" and "${LOWER_TOLL}"`,
        importance: 1,
      },
    ]);

    // A verdict on the contradicting relation: the group keeps its identifier and states the count of its verdicts.
    ledger.judge('verdicts_1', [relation(TOLL, forum, 'contradicts', 0.95)]);
    expect(ledger.ledger.contradictionGroups[0]).toMatchObject({
      id: 'contradiction-1',
      justification: `S2 supports "${LOWER_TOLL}" and contradicts "${TOLL}". 1 of 2 relations has a verdict. The claims stay apart: the ledger computes no average.`,
    });

    // A verdict that is uncertain at the threshold goes to the list of the unresolved contradictions.
    ledger.judge('verdicts_2', [relation(TOLL, forum, 'contradicts', 0.55, true)]);
    expect(ledger.ledger.contradictionGroups[0]).toMatchObject({
      id: 'contradiction-1',
      justification: `S2 supports "${LOWER_TOLL}" and contradicts "${TOLL}". 1 of 2 relations has a verdict, and 1 of them is uncertain at the threshold. The claims stay apart: the ledger computes no average.`,
    });
    expect(ledger.ledger.unresolved.map(({ description }) => description)).toEqual([
      `A finding that answers this required question is contested or refuted, so its answer is not sure: "${Q_TOLL[1]}"`,
      `The evidence disagrees between 2 findings, and the research did not settle which is correct: "${TOLL}" and "${LOWER_TOLL}" The checks of the evidence were not sure in 1 case.`,
    ]);

    // The group grows: a third claim cites the same passage against itself. The identifier stays the same, and no claim changes its text.
    ledger.add({
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { 'src-forum': FORUM, 'src-news': NEWS },
      claims: [{ text: THIRD_TOLL, questions: ['q_toll'], quotes: [['src-forum', LOWER_TOLL, 'contradicts']] }],
    });
    expect(ledger.ledger.contradictionGroups[0]).toMatchObject({ id: 'contradiction-1', claimIds: ['claim-1', 'claim-2', 'claim-3'], passageIds: [forum] });
    expect(ledger.ledger.contradictionGroups[0]?.justification).toContain(`S2 supports "${LOWER_TOLL}" and contradicts "${TOLL}" and "${THIRD_TOLL}".`);
    expect(ledger.ledger.claims.map(({ text }) => text)).toEqual([TOLL, LOWER_TOLL, THIRD_TOLL]);
  });

  test('two claims with the same meaning in other words stay two claims until a certain verdict of duplicate confirms them: the merge keeps each link and each raw candidate', () => {
    const ledger = new Ledger(planOf(Q_TOLL));
    const built = ledger.add({
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { 'src-district': DISTRICT, 'src-news': NEWS },
      claims: [
        { text: TOLL, questions: ['q_toll'], quotes: [['src-district', TOLL]] },
        { text: TOLL_IN_OTHER_WORDS, questions: ['q_toll'], quotes: [['src-news', TOLL_IN_OTHER_WORDS]] },
      ],
    });
    const district = built.passage('src-district', TOLL);
    const news = built.passage('src-news', TOLL_IN_OTHER_WORDS);
    // The comparison proposes the pair with the differences of its meaning that it found. It merges nothing.
    expect(proposeMergeCandidates(ledger.ledger.claims)).toEqual([{ claimIds: ['claim-1', 'claim-2'], similarity: expect.any(Number), differences: [] }]);
    expect(ledger.ledger.claims.map(({ id, text }) => [id, text])).toEqual([
      ['claim-1', TOLL],
      ['claim-2', TOLL_IN_OTHER_WORDS],
    ]);

    // An uncertain judgment of duplicate confirms nothing.
    ledger.judge('verdicts_1', [duplicate(TOLL, TOLL_IN_OTHER_WORDS, 'duplicate', true)]);
    expect(ledger.ledger.claims.map(({ id }) => id)).toEqual(['claim-1', 'claim-2']);
    expect(statementRoots(ledger.ledger.verdicts)(statement(TOLL_IN_OTHER_WORDS))).toBe(statement(TOLL_IN_OTHER_WORDS));

    // A verdict of distinct confirms nothing either.
    ledger.judge('verdicts_2', [duplicate(TOLL, TOLL_IN_OTHER_WORDS, 'distinct')]);
    expect(ledger.ledger.claims).toHaveLength(2);

    // The certain verdict of duplicate: one claim that keeps the lower identifier and its text, each link and each raw candidate.
    ledger.judge('verdicts_3', [duplicate(TOLL, TOLL_IN_OTHER_WORDS, 'duplicate')]);
    expect(ledger.ledger.claims.map(({ id, text, version, evidenceIds }) => [id, text, version, evidenceIds])).toEqual([['claim-1', TOLL, 2, [district, news]]]);
    expect(ledger.ledger.links.map(({ claimId, passageId, relation, candidateIds }) => [claimId, passageId, relation, candidateIds])).toEqual([
      ['claim-1', district, 'supports', ['candidate-1']],
      ['claim-1', news, 'supports', ['candidate-2']],
    ]);
    expect(ledger.ledger.candidates.map(({ id, text }) => [id, text])).toEqual([
      ['candidate-1', TOLL],
      ['candidate-2', TOLL_IN_OTHER_WORDS],
    ]);
    // The card of the merged claim stays, and the card of the other claim left.
    expect(ledger.ledger.cards.map(({ id }) => id)).toEqual(['finding-1']);
    // The statements that the verdict joined have one root, and the ledger stores the verdict as the judge stated it.
    const rootOf = statementRoots(ledger.ledger.verdicts);
    expect(rootOf(statement(TOLL))).toBe(rootOf(statement(TOLL_IN_OTHER_WORDS)));
    const last = ledger.ledger.verdicts.at(-1);
    expect(last).toMatchObject({ kind: 'duplicate', label: 'duplicate', judgment: { score: 0.93, source: 'decision_provider' } });
    expect(last?.kind === 'duplicate' && last.judgment.uncertain).toBeUndefined();
  });

  test('the score and the probabilities of a judgment are signals that the ledger stores: no rule of the status, the support or the rank reads them', () => {
    const scored = (score: number, probabilities?: Readonly<Record<Relation, number>>): Ledger => {
      const ledger = new Ledger(planOf(Q_TOLL));
      const built = ledger.add({
        id: 'batch_1',
        branchId: 'branch_a',
        sources: { 'src-district': DISTRICT, 'src-forum': FORUM },
        claims: [
          { text: TOLL, questions: ['q_toll'], quotes: [['src-district', TOLL], ['src-forum', LOWER_TOLL, 'contradicts']] },
          { text: LOWER_TOLL, questions: ['q_toll'], quotes: [['src-forum', LOWER_TOLL]] },
        ],
      });
      ledger.judge('verdicts_1', [
        { kind: 'relation', claim: statement(TOLL), passageId: built.passage('src-district', TOLL), relation: 'supports', judgment: judgmentOf('supports', score, false, probabilities === undefined ? {} : { probabilities }) },
        { kind: 'relation', claim: statement(TOLL), passageId: built.passage('src-forum', LOWER_TOLL), relation: 'contradicts', judgment: judgmentOf('contradicts', score, false) },
      ]);
      return ledger;
    };
    const low = scored(0.71, { supports: 0.71, contradicts: 0.29, insufficient: 0 });
    const high = scored(0.99, { supports: 0.99, contradicts: 0.005, insufficient: 0.005 });
    // The ledger stores the strength and the distribution as the judge stated them.
    expect(low.ledger.verdicts.map(({ judgment }) => [judgment.score, judgment.probabilities])).toEqual([
      [0.71, { supports: 0.71, contradicts: 0.29, insufficient: 0 }],
      [0.71, undefined],
    ]);
    expect(high.ledger.verdicts.map(({ judgment }) => judgment.score)).toEqual([0.99, 0.99]);
    // The uncertainty at the threshold is what the rules read. Both judgments are certain, so the two ledgers agree on each rule.
    const read = (evidence: EvidenceLedger) => ({
      claims: evidence.claims.map(({ id, status, independentCorroboration, contradictionGroupIds }) => [id, status, independentCorroboration, contradictionGroupIds]),
      rankings: evidence.rankings.map(({ claimId, rank, score }) => [claimId, rank, score]),
      coverage: evidence.coverage,
      unresolved: evidence.unresolved,
      groups: evidence.contradictionGroups.map(({ id, claimIds, passageIds }: ContradictionGroup) => [id, claimIds, passageIds]),
    });
    expect(read(high.ledger)).toEqual(read(low.ledger));
    expect(read(low.ledger).claims.map(([id, status]) => [id, status])).toEqual([
      ['claim-1', 'contested'],
      ['claim-2', 'supported'],
    ]);
  });
});

describe('the operation recordVerdicts of the service (spec.md §4.5)', () => {
  test('stores a batch once, rejects a verdict that names no statement of the run, keeps the verdicts in the dossier and refuses a batch after the freeze', async () => {
    const h = harness();
    const run = await h.newRun();
    await h.plan(run.id, planOf(Q_TOLL));
    const built = await h.record(run.id, TOLL_CASE);
    const verdict = relation(TOLL, built.passage('src-district', TOLL), 'supports', 0.97);

    // The ledger stores the valid verdicts of a batch and rejects the others with their location.
    expect(await h.service.recordVerdicts(run.id, { taskKey: 'verify_1', verdicts: [verdict, relation('No source states this claim.', 'passage-1', 'supports', 0.9)] })).toEqual({
      outcome: 'applied',
      accepted: 1,
      rejected: [{ path: 'verdicts[1].claim', code: 'unknown_claim', message: expect.any(String) }],
    });
    // A verdict makes the ledger pending until the next consolidation.
    expect((await h.service.loadRun(run.id)).ledger?.pending).toBe(true);

    // A second delivery of the batch changes nothing, also with no verdict.
    await h.service.consolidateEvidence(run.id);
    expect(await h.service.recordVerdicts(run.id, { taskKey: 'verify_1', verdicts: [verdict] })).toEqual({ outcome: 'duplicate', accepted: 1, rejected: [] });
    expect(await h.service.recordVerdicts(run.id, { taskKey: 'verify_1', verdicts: [] })).toEqual({ outcome: 'duplicate', accepted: 1, rejected: [] });

    // A batch without an accepted verdict writes nothing.
    expect(await h.service.recordVerdicts(run.id, { taskKey: 'verify_2', verdicts: [relation('No source states this claim.', 'passage-1', 'supports', 0.9)] })).toMatchObject({ outcome: 'applied', accepted: 0 });
    const stored = (await h.service.loadRun(run.id)).ledger;
    expect(stored?.verdicts).toHaveLength(1);
    expect(stored?.pending).toBe(false);

    // The dossier keeps the verdicts, and the frozen ledger accepts no batch.
    await h.service.stopResearch(run.id, { reason: 'sufficient' });
    const frozen = await h.service.freezeDossier(run.id, { stopReason: 'sufficient' });
    expect(frozen.dossier.verdicts.map((verdict) => [verdict.id, verdict.batchId, labelOf(verdict)])).toEqual([['verdict-1', 'verify_1', 'supports']]);
    await expect(h.service.recordVerdicts(run.id, { taskKey: 'verify_3', verdicts: [verdict] })).rejects.toMatchObject({ code: 'dossier_frozen' });
  });

  test('the domain refuses a batch of verdicts with an invalid identity and stores nothing', () => {
    const ledger = new Ledger(planOf(Q_TOLL));
    const built = ledger.add(TOLL_CASE);
    const before = ledger.ledger;
    const verdict = relation(TOLL, built.passage('src-district', TOLL), 'supports', 0.97);
    const tooLong = recordVerdicts(before, { id: 'v'.repeat(200), runId: ledger.runId, verdicts: [verdict] });
    expect(tooLong).toEqual({ success: false, error: { code: 'invalid_batch', path: 'id', message: expect.any(String) } });
    const otherRun = recordVerdicts(before, { id: 'verdicts_1', runId: 'run_other', verdicts: [verdict] });
    expect(otherRun).toEqual({ success: false, error: { code: 'invalid_batch', path: 'runId', message: expect.any(String) } });
    // A verdict that names no stored passage is a rejection at the location of its passage.
    const unknown = recordVerdicts(before, { id: 'verdicts_2', runId: ledger.runId, verdicts: [relation(TOLL, 'passage-999', 'supports', 0.9)] });
    expect(unknown).toMatchObject({ success: true, outcome: 'applied', accepted: 0, rejected: [{ path: 'verdicts[0].passageId', code: 'unknown_passage' }] });
  });
});

const PRESS_SNIPPET = 'The Golden Gate Bridge District announced that the toll for a two-axle vehicle is $9.75.';
const BLOG_SNIPPET = 'A local blog repeats the news: the toll for a two-axle vehicle is $9.75.';

/** Four documents for the rank of a branch: a press release, a blog, and a repetition of each at another link. */
const RANK_DOCUMENTS: readonly (readonly [id: string, url: string, title: string, snippet: string])[] = [
  ['press-release', 'https://goldengate.example/press/toll-2026', 'Press release', PRESS_SNIPPET],
  ['blog', 'https://baybridgeblog.example/toll', 'Blog', BLOG_SNIPPET],
  ['press-release-copy', 'https://www.citydaily.example/business/toll-2026', 'Press release (copy)', PRESS_SNIPPET],
  ['blog-copy', 'https://blog-mirror.example.net/toll', 'Blog (copy)', BLOG_SNIPPET],
];

const rankFixtures = (): FixtureSetInput => ({
  version: 1,
  name: 'toll-rank',
  documents: RANK_DOCUMENTS.map(([id, url, title, snippet]) => ({ id, url, title, keywords: ['toll'], snippet, content: snippet })),
  cases: [
    {
      id: 'toll-rank',
      kind: 'answerable',
      question: QUESTION,
      plan: { ...planOf(Q_TOLL), branches: [{ id: 'b-toll', objective: 'Find the toll.', requiredQuestionIds: ['q_toll'], queries: ['Golden Gate Bridge toll'] }] },
      analyses: [],
      claims: RANK_DOCUMENTS.map(([document]) => ({ text: TOLL, quote: TOLL_QUOTE, document })),
      classifications: [],
      judgments: [],
      scores: [],
    },
  ],
});

const relevant = (): BinaryJudgment => binary('yes', 0.97);

describe('the branch job ranks the sources and sends the doubtful ones to the verification (spec.md §4.4, §4.5)', () => {
  test('four sources: the primary source, the source of another type, and a repetition of each', async () => {
    const scripted = decisions({ source: ({ title }) => sourceOf(relevant(), title.startsWith('Press release') ? binary('yes', 0.97) : binary('no', 0.9)) });
    const h = harness({ decisions: scripted.decisions, fixtures: rankFixtures() });
    const run = await h.newRun();
    const workers = scriptedRetrieval(h.providers, [
      resultOf(RANK_DOCUMENTS[1]![1], RANK_DOCUMENTS[1]![2], BLOG_SNIPPET),
      resultOf(RANK_DOCUMENTS[0]![1], RANK_DOCUMENTS[0]![2], PRESS_SNIPPET),
      resultOf(RANK_DOCUMENTS[2]![1], RANK_DOCUMENTS[2]![2], PRESS_SNIPPET, true),
      resultOf(RANK_DOCUMENTS[3]![1], RANK_DOCUMENTS[3]![2], BLOG_SNIPPET, true),
    ]);
    const calls: RecordEvidenceInput[] = [];
    const outcome = await branch(
      h,
      run,
      workers,
      { branchId: 'b-toll', objective: 'Find the toll.', queries: ['Golden Gate Bridge toll'], queryPurposes: ['broad'], requiredQuestionIds: ['q_toll'], round: 1 },
      { operations: recording(h.service, calls) },
    );
    // Each source is relevant and certain, no passage contradicts a claim, and the branch is no investigation: no source is doubtful.
    expect(outcome).toMatchObject({ outcome: 'applied', sources: 4, judged: 4, review: [] });
    // The branch sent one request with the four sources to the decision provider.
    expect(scripted.calls.sources).toEqual([4]);

    // The batch of the claims states the sources in the rank of the branch. The order of the provider was: blog, press release, copy of the press release, copy of the blog.
    const batch = calls.at(-1);
    expect(batch?.sources.map(({ snapshot: { title } }) => title)).toEqual(['Press release', 'Blog', 'Press release (copy)', 'Blog (copy)']);
    expect(batch?.passages.map(({ sourceId }) => sourceId)).toEqual(batch?.sources.map(({ snapshot: { id } }) => id));
    // The extraction reads the sources in that order. The fixture set states the claim for each of the four documents.
    expect(batch?.candidates.map(({ text, evidence }) => [text, evidence.map(({ passageKey }) => passageKey)])).toEqual([
      [TOLL, ['p0']],
      [TOLL, ['p1']],
      [TOLL, ['p2']],
      [TOLL, ['p3']],
    ]);
    // The link to a press release states the tier `primary`: the judgment is `yes` and it is certain. The judgment on the blog is certain and negative, so its link states no tier.
    expect(batch?.candidates.map(({ evidence }) => evidence.map(({ sourceTier }) => sourceTier ?? null))).toEqual([['primary'], [null], ['primary'], [null]]);
    // The batch of the query states the same order.
    expect(calls[0]?.part).toBe('q0');
    expect(calls[0]?.sources.map(({ snapshot: { title } }) => title)).toEqual(['Press release', 'Blog', 'Press release (copy)', 'Blog (copy)']);
    const ledger = await h.ledgerOf(run.id);
    expect(ledger.sources.map(({ title }) => title)).toEqual(['Press release', 'Blog', 'Press release (copy)', 'Blog (copy)']);
    expect(ledger.links.map(({ sourceTier }) => sourceTier ?? null)).toEqual(['primary', null, 'primary', null]);
  });

  test('a judgment of a primary source that is uncertain at the threshold sets no tier, and the source is not doubtful', async () => {
    const scripted = decisions({ source: () => sourceOf(relevant(), binary('yes', 0.55, true)) });
    const h = harness({ decisions: scripted.decisions, fixtures: rankFixtures() });
    const run = await h.newRun();
    const workers = scriptedRetrieval(h.providers, [resultOf(RANK_DOCUMENTS[0]![1], RANK_DOCUMENTS[0]![2], PRESS_SNIPPET)]);
    const calls: RecordEvidenceInput[] = [];
    const outcome = await branch(h, run, workers, { branchId: 'b-tier', objective: 'Find the toll.', queries: ['Golden Gate Bridge toll'], queryPurposes: ['broad'], round: 1 }, { operations: recording(h.service, calls) });
    expect(outcome).toMatchObject({ judged: 1, review: [] });
    expect(calls.at(-1)?.candidates[0]?.evidence[0]).toMatchObject({ relation: 'supports' });
    expect(calls.at(-1)?.candidates[0]?.evidence[0]?.sourceTier).toBeUndefined();
  });

  test('each source of an independent investigation goes to the verification with the required questions of its branch', async () => {
    const scripted = decisions({ source: () => sourceOf(relevant(), binary('no', 0.9)) });
    const h = harness({ decisions: scripted.decisions, fixtures: rankFixtures() });
    const run = await h.newRun();
    const workers = scriptedRetrieval(h.providers, [resultOf(RANK_DOCUMENTS[0]![1], RANK_DOCUMENTS[0]![2], PRESS_SNIPPET)]);
    const outcome = await branch(h, run, workers, {
      branchId: 'adversarial-1',
      objective: 'Find an independent source.',
      queries: [TOLL],
      queryPurposes: ['independent'],
      requiredQuestionIds: ['q_toll'],
      critical: true,
      adversarial: true,
      investigation: 'claim:c1',
      round: 1,
    });
    const source = (await h.ledgerOf(run.id)).sources[0];
    // The decision provider judged the source relevant with certainty, and the branch is an investigation: the source is doubtful.
    expect(outcome.review).toEqual([{ source: source?.id, questions: ['q_toll'] }]);
    expect(source?.id).toMatch(/^src_[0-9a-f]{24}$/);
  });

  test('a source whose relevance the decision provider refused or left uncertain, and a source with a passage that a rule finds to contradict a supported claim, go to the verification', async () => {
    const titles = ['the forum', 'the blog', 'the newsletter', 'the archive'] as const;
    const scripted = decisions({
      source: ({ title }) => {
        if (title === 'the forum') throw new ProviderError('provider_unavailable', { provider: 'jev', operation: 'judge_sources', message: 'The provider is down.' });
        return sourceOf(title === 'the blog' ? binary('yes', 0.5, true) : relevant(), binary('no', 0.9));
      },
    });
    const reviews: (readonly ReviewFlag[])[] = [];
    for (const title of titles) {
      const h = harness({ decisions: scripted.decisions });
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      await h.record(run.id, TOLL_CASE);
      // The newsletter repeats the words of the supported claim with another value.
      const snippet = title === 'the newsletter' ? LOWER_TOLL : 'The board will meet in March.';
      const workers = scriptedRetrieval(h.providers, [resultOf(`https://fixture.example.org/${title.replace(/ /g, '-')}`, title, snippet)]);
      const outcome = await branch(h, run, workers, { branchId: 'b-other', objective: 'Find other statements of the toll.', queries: ['toll statements'], requiredQuestionIds: ['q_toll'], round: 1 });
      reviews.push(outcome.review as readonly ReviewFlag[]);
    }
    // Each request had one source. The source without a judgment, the source with an uncertain relevance, and the contradicting source are doubtful.
    expect(scripted.calls.sources).toEqual([1, 1, 1, 1]);
    expect(reviews.map((review) => review.map(({ questions }) => questions))).toEqual([[['q_toll']], [['q_toll']], [['q_toll']], []]);
    expect(reviews.flat().map(({ source }) => source)).toEqual([expect.stringMatching(/^src_[0-9a-f]{24}$/), expect.stringMatching(/^src_[0-9a-f]{24}$/), expect.stringMatching(/^src_[0-9a-f]{24}$/)]);
  });
});

/** Two claims that make the same statement in other words, each with the passage of its source. */
const PARAPHRASE: BatchSpec = {
  id: 'batch_1',
  branchId: 'branch_a',
  sources: { 'src-district': DISTRICT, 'src-news': NEWS },
  claims: [
    { text: TOLL, questions: ['q_toll'], quotes: [['src-district', TOLL]] },
    { text: TOLL_IN_OTHER_WORDS, questions: ['q_toll'], quotes: [['src-news', TOLL_IN_OTHER_WORDS]] },
  ],
};

/** A passage that no rule of a judgment reads: it neither contains the claim nor contradicts it. */
const ASIDE = 'The bridge opened in 1937 and carries about 40 million vehicles a year.';

/** The counts of a verification that made no second check, no screening and no comparison. */
const UNTOUCHED = { checked: 0, unchecked: 0, screened: 0, unscreened: 0, escalated: 0, deferred: 0, duplicates: 0, compared: 0 } as const;

/** The judgment that a task makes from a relation of the decision provider: the calibration of the run, the strength and the distribution. */
const judged = (label: Relation, score: number): ClaimJudgment => ({
  providerId: 'fixture',
  calibrationVersion: '1',
  score,
  modelId: 'judge-1',
  source: 'decision_provider',
  label,
  probabilities: PROBABILITIES[label],
});

const contradictingLink = (ledger: EvidenceLedger): ClaimEvidenceLink | undefined => ledger.links.find(({ claimId, relation }) => claimId === 'claim-1' && relation === 'contradicts');

describe('the verification task (spec.md §4.5)', () => {
  test('the verdict on a contradiction that the rule found comes from the decision provider: it can deny it, or confirm it and make a group', async () => {
    const setup = async (pair: NonNullable<DecisionScript['pair']>) => {
      const scripted = decisions({ pair });
      const h = harness({ decisions: scripted.decisions });
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      const built = await h.record(run.id, COMPETING);
      return { h, run, scripted, district: built.passage('src-district', TOLL), forum: built.passage('src-forum', LOWER_TOLL), ...(await verify(h, run)) };
    };

    // The provider denies both pairs that the rule found: the forum passage proves nothing about the claim of the district.
    const denied = await setup(() => relationOf('insufficient', 0.9));
    expect(denied.scripted.calls.claims).toEqual([2]);
    expect(denied.result).toMatchObject({ pairs: 2, sent: 2, verdicts: 2, unjudged: 0, failed: 0, remaining: 0, ...UNTOUCHED, investigations: [], accepted: 2, rejected: 0 });
    expect(denied.ledger.verdicts.map((verdict) => (verdict.kind === 'relation' && [verdict.claim, verdict.passageId, labelOf(verdict), verdict.judgment]))).toEqual([
      [statement(TOLL), denied.forum, 'insufficient', judged('insufficient', 0.9)],
      [statement(LOWER_TOLL), denied.district, 'insufficient', judged('insufficient', 0.9)],
    ]);
    // No rule of the task made a contradiction: the ledger has no group, and each claim keeps its support.
    expect(denied.ledger.contradictionGroups).toEqual([]);
    expect(denied.ledger.links.map(({ claimId, passageId, relation }) => [claimId, passageId, relation])).toEqual([
      ['claim-1', denied.district, 'supports'],
      ['claim-1', denied.forum, 'insufficient'],
      ['claim-2', denied.forum, 'supports'],
      ['claim-2', denied.district, 'insufficient'],
    ]);
    expect(denied.ledger.unresolved).toEqual([]);

    // The provider confirms one pair: the passage of the district contradicts the claim of the forum. It supports the claim of the district,
    // so the two claims are incompatible. The passage of the forum supports one claim only: it is no passage of the group.
    const confirmed = await setup(({ claim, passage }) => (claim === statement(LOWER_TOLL) && passage === TOLL ? relationOf('contradicts', 0.91) : relationOf('insufficient', 0.9)));
    expect(confirmed.result).toMatchObject({ pairs: 2, verdicts: 2, ...UNTOUCHED, investigations: [], accepted: 2 });
    // The consolidation after the verdicts makes the group. The task read the ledger from before its verdicts, so it states no
    // investigation and makes no second check: the next verification does that.
    expect(confirmed.ledger.contradictionGroups).toEqual([
      {
        id: 'contradiction-1',
        claimIds: ['claim-1', 'claim-2'],
        passageIds: [confirmed.district],
        members: [
          { claimId: 'claim-1', supportingPassageIds: [confirmed.district], contradictingPassageIds: [] },
          { claimId: 'claim-2', supportingPassageIds: [], contradictingPassageIds: [confirmed.district] },
        ],
        justification: `S1 supports "${TOLL}" and contradicts "${LOWER_TOLL}". 1 of 2 relations has a verdict. The claims stay apart: the ledger computes no average.`,
      },
    ]);
    expect(confirmed.ledger.links.find(({ claimId, relation }) => claimId === 'claim-2' && relation === 'contradicts')?.judgment).toEqual(judged('contradicts', 0.91));
    // The work that is still open: the support that no verdict states.
    expect(hasVerificationWork(confirmed.ledger)).toBe(true);
    expect(verificationWorkOf(confirmed.ledger).pairs).toEqual([{ claim: statement(TOLL), passageId: confirmed.district }]);
  });

  test('a critical numerical claim with a contradiction gets a second check: the research model judges the contradicting pair again, and the verdict states whether the judges agree', async () => {
    /** A run with the competing claims, after the decision provider stated that the forum passage contradicts the claim of the district. */
    const opposed = async (answer?: JudgeScript) => {
      const scripted = decisions({
        pair: ({ claim, passage }) => (claim === statement(LOWER_TOLL) && passage === TOLL ? relationOf('insufficient', 0.9) : rulePair({ claim, passage })),
      });
      const judge = answer === undefined ? undefined : judgeOf(answer);
      const h = harness({ decisions: scripted.decisions, ...(judge === undefined ? {} : { judge }) });
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      const built = await h.record(run.id, COMPETING);
      const district = built.passage('src-district', TOLL);
      const forum = built.passage('src-forum', LOWER_TOLL);
      await h.service.recordVerdicts(run.id, { taskKey: 'judge_1', verdicts: [relation(TOLL, forum, 'contradicts', 0.9)] });
      return { h, run, scripted, judge, district, forum, ...(await verify(h, run)) };
    };
    const investigation: Investigation = { kind: 'contradiction', key: 'group:contradiction-1', questionId: 'q_toll', claims: [TOLL, LOWER_TOLL] };

    // The two judges agree.
    const agreed = await opposed(() => ({ relation: 'contradicts', confidence: 0.8 }));
    // The pairs that no verdict stated are the pairs of the group and the pairs of the rule.
    expect(agreed.scripted.calls.claims).toEqual([2]);
    expect(agreed.result).toMatchObject({ pairs: 2, sent: 2, verdicts: 2, checked: 1, unchecked: 0, screened: 0, escalated: 0, deferred: 0, duplicates: 0, investigations: [investigation], accepted: 3, rejected: 0 });
    // The research model got one request, with the statement that the verdict named and the passage.
    expect(agreed.judge?.requests).toHaveLength(1);
    expect(agreed.judge?.requests[0]?.schemaName).toBe('decision_claim_relation');
    expect(agreed.judge?.requests[0]?.user).toContain(statement(TOLL));
    expect(agreed.judge?.requests[0]?.user).toContain(LOWER_TOLL);
    // The verdict of the second check replaces the first. It names the research model as its judge, and it is certain.
    expect(contradictingLink(agreed.ledger)?.judgment).toEqual({
      providerId: 'cerebras',
      modelId: 'qwen-test',
      score: 0.8,
      label: 'contradicts',
      uncertain: false,
      source: 'research_model',
      reason: 'The decision provider states contradicts (strength 0.9) and the research model states contradicts (confidence 0.8). The judges agree.',
    });
    expect(agreed.ledger.verdicts.map((verdict) => [labelOf(verdict), verdict.judgment.source])).toEqual([
      ['contradicts', 'decision_provider'],
      ['supports', 'decision_provider'],
      ['insufficient', 'decision_provider'],
      ['contradicts', 'research_model'],
    ]);
    expect(agreed.ledger.contradictionGroups).toEqual([{
      id: 'contradiction-1',
      claimIds: ['claim-1', 'claim-2'],
      passageIds: [agreed.forum],
      members: [
        { claimId: 'claim-1', supportingPassageIds: [], contradictingPassageIds: [agreed.forum] },
        { claimId: 'claim-2', supportingPassageIds: [agreed.forum], contradictingPassageIds: [] },
      ],
      // The passage of the forum is the second source of the ledger.
      justification: `S2 supports "${LOWER_TOLL}" and contradicts "${TOLL}". 2 of 2 relations have a verdict. The claims stay apart: the ledger computes no average.`,
    }]);
    expect(agreed.ledger.claims.map(({ text, status }) => [text, status])).toEqual([
      [TOLL, 'contested'],
      [LOWER_TOLL, 'supported'],
    ]);
    expect(agreed.ledger.unresolved).toEqual([
      { questionId: 'q_toll', description: `A finding that answers this required question is contested or refuted, so its answer is not sure: "${Q_TOLL[1]}"`, importance: 1 },
      {
        claimIds: ['claim-1', 'claim-2'],
        description: `The evidence disagrees between 2 findings, and the research did not settle which is correct: "${TOLL}" and "${LOWER_TOLL}"`,
        importance: 1,
      },
    ]);

    // The two judges disagree: the verdict keeps the contradiction that the decision provider stated, and it is uncertain.
    const disagreed = await opposed(() => ({ relation: 'insufficient', confidence: 0.6 }));
    expect(disagreed.result).toMatchObject({ checked: 1, unchecked: 0, investigations: [investigation], accepted: 3 });
    expect(contradictingLink(disagreed.ledger)?.judgment).toEqual({
      providerId: 'cerebras',
      modelId: 'qwen-test',
      score: 0.6,
      label: 'contradicts',
      uncertain: true,
      source: 'research_model',
      reason: 'The decision provider states contradicts (strength 0.9) and the research model states insufficient (confidence 0.6). The judges disagree, so the verdict is uncertain.',
    });
    expect(disagreed.ledger.contradictionGroups[0]?.justification).toBe(
      `S2 supports "${LOWER_TOLL}" and contradicts "${TOLL}". 2 of 2 relations have a verdict, and 1 of them is uncertain at the threshold. The claims stay apart: the ledger computes no average.`,
    );
    expect(disagreed.ledger.unresolved.map(({ description }) => description)).toEqual([
      `A finding that answers this required question is contested or refuted, so its answer is not sure: "${Q_TOLL[1]}"`,
      `The evidence disagrees between 2 findings, and the research did not settle which is correct: "${TOLL}" and "${LOWER_TOLL}" The checks of the evidence were not sure in 1 case.`,
    ]);
    expect(disagreed.ledger.claims.map(({ status }) => status)).toEqual(['contested', 'supported']);

    // The research model gives no usable answer: the verdict of the decision provider stands.
    const failed = await opposed(() => ({ relation: 'perhaps', confidence: 0.5 }));
    expect(failed.result).toMatchObject({ checked: 0, unchecked: 1, investigations: [investigation], accepted: 2 });
    expect(contradictingLink(failed.ledger)?.judgment).toEqual({ providerId: 'fixture', modelId: 'judge-1', label: 'contradicts', score: 0.9, source: 'decision_provider' });

    // A process without a research model states the investigation and makes no second check.
    const alone = await opposed();
    expect(alone.result).toMatchObject({ checked: 0, unchecked: 0, investigations: [investigation], accepted: 2 });
    expect(contradictingLink(alone.ledger)?.judgment?.source).toBe('decision_provider');
  });

  test('the screening of a pivotal claim judges the grounding and the answer apart: an uncertain screening goes to the research model, and an answer that the evidence does not establish goes to more retrieval', async () => {
    /** One verification of the toll case. The decision provider judges the claim as `screening` states, and the research model answers `answer`. */
    const screened = async (screening: { relevance: BinaryJudgment; correctness: BinaryJudgment }, answer?: JudgeScript | 'fails') => {
      const scripted = decisions({ pair: rulePair, answer: () => screening });
      const judge = typeof answer === 'function' ? judgeOf(answer) : answer === 'fails' ? judgeOf(() => ({ correct: 'yes', confidence: 0.5 })) : undefined;
      const h = harness({ decisions: scripted.decisions, ...(judge === undefined ? {} : { judge }) });
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      await h.record(run.id, TOLL_CASE);
      return { h, run, scripted, judge, ...(await verify(h, run)) };
    };
    const investigation = (claims: readonly string[]): Investigation => ({ kind: 'correctness', key: `claim:${statement(TOLL)}`, questionId: 'q_toll', claims: [...claims] });
    const escalations = (ledger: EvidenceLedger) => ledger.verdicts.map((verdict) => (verdict.kind === 'answer' ? verdict.escalation : null));

    // The claim addresses the question, and the evidence does not establish it: more retrieval, and no call to the research model.
    const wrong = await screened({ relevance: binary('yes', 0.98), correctness: binary('no', 0.91) });
    expect(wrong.judge).toBeUndefined();
    expect(wrong.scripted.calls.claims).toEqual([]);
    // The screening reads the claim with the question and the passages that support it.
    expect(wrong.scripted.calls.answers).toEqual([{ question: Q_TOLL[1], answer: TOLL, evidence: TOLL }]);
    expect(wrong.result).toMatchObject({ pairs: 0, sent: 0, verdicts: 0, checked: 0, screened: 1, unscreened: 0, escalated: 0, deferred: 0, investigations: [investigation([TOLL])], accepted: 1, rejected: 0 });
    expect(wrong.ledger.verdicts).toEqual([
      {
        id: 'verdict-1',
        batchId: expect.any(String),
        kind: 'answer',
        claim: statement(TOLL),
        questionId: 'q_toll',
        relevance: { label: 'yes', score: 0.98 },
        correctness: { label: 'no', score: 0.91 },
        escalation: 'more_retrieval',
        judgment: {
          providerId: 'fixture',
          calibrationVersion: '1',
          score: 0.91,
          modelId: 'judge-1',
          source: 'decision_provider',
          uncertain: false,
          reason: 'The relevance is yes and the correctness is no.',
        },
      },
    ]);
    expect(wrong.ledger.unresolved).toEqual([{ claimIds: ['claim-1'], description: `The evidence does not prove a main finding: "${TOLL}"`, importance: 1 }]);
    // A screening is no verdict on the relation of a passage: the claim keeps its support.
    expect(wrong.ledger.claims.map(({ status }) => status)).toEqual(['supported']);
    // The screening states the claim. A next verification has no pivotal claim to screen again.
    expect(verificationWorkOf(wrong.ledger).pivotal).toEqual([]);

    // An uncertain screening goes to the research model. Its confidence is a signal and not a calibrated probability, so the claim stays uncertain.
    const uncertain = await screened({ relevance: binary('yes', 0.6, true), correctness: binary('yes', 0.95) }, () => ({ correct: true, confidence: 0.7 }));
    expect(uncertain.result).toMatchObject({ screened: 1, escalated: 1, deferred: 0, investigations: [], accepted: 2 });
    expect(uncertain.judge?.requests.map(({ schemaName }) => schemaName)).toEqual(['decision_answer_correctness']);
    expect(uncertain.judge?.requests[0]?.user).toContain(TOLL);
    expect(escalations(uncertain.ledger)).toEqual(['research_model', 'none']);
    expect(uncertain.ledger.verdicts.at(-1)).toMatchObject({
      relevance: { label: 'yes', score: 0.6, uncertain: true },
      correctness: { label: 'yes', score: 0.7, uncertain: true },
      escalation: 'none',
      judgment: {
        providerId: 'cerebras',
        modelId: 'qwen-test',
        score: 0.7,
        uncertain: true,
        source: 'research_model',
        reason: 'The screening escalated the claim. The research model states that the evidence establishes it.',
      },
    });
    expect(uncertain.ledger.unresolved).toEqual([{ claimIds: ['claim-1'], description: `The checks were not sure of a main finding: "${TOLL}"`, importance: 1 }]);

    // The screening asks for the research model and for more retrieval, and the research model gives no usable answer: the escalation stays open.
    const open = await screened({ relevance: binary('yes', 0.6, true), correctness: binary('no', 0.91) }, 'fails');
    expect(open.result).toMatchObject({ screened: 1, escalated: 1, deferred: 0, investigations: [investigation([TOLL])], accepted: 1 });
    expect(escalations(open.ledger)).toEqual(['both']);
    expect(open.ledger.unresolved.map(({ description }) => description)).toEqual([`The evidence does not prove a main finding: "${TOLL}"`]);

    // The research model states that the evidence does not establish the claim: the code asks for more retrieval.
    const refuted = await screened({ relevance: binary('yes', 0.6, true), correctness: binary('no', 0.91) }, () => ({ correct: false, confidence: 0.8 }));
    expect(refuted.ledger.verdicts.at(-1)).toMatchObject({
      correctness: { label: 'no', score: 0.8, uncertain: true },
      escalation: 'more_retrieval',
      judgment: { source: 'research_model', reason: 'The screening escalated the claim. The research model states that the evidence does not establish it.' },
    });
    expect(refuted.result.investigations).toEqual([investigation([TOLL])]);

    // The claim addresses another question: the code escalates nothing, and the unresolved list names the question and the finding.
    const aside = await screened({ relevance: binary('no', 0.93), correctness: binary('yes', 0.9) });
    expect(aside.result).toMatchObject({ screened: 1, escalated: 0, investigations: [], accepted: 1 });
    expect(escalations(aside.ledger)).toEqual(['none']);
    expect(aside.ledger.unresolved).toEqual([
      {
        questionId: 'q_toll',
        claimIds: ['claim-1'],
        description: `The main finding of this required question does not answer it: "${Q_TOLL[1]}". The finding is: "${TOLL}"`,
        importance: 1,
      },
    ]);
  });

  test('a task screens at most three pivotal claims, and the claims of the questions that are material to the answer come first', async () => {
    const [MINOR, ...MATERIAL] = [
      ['q_lanes', 'How many lanes does the bridge have?', 0.5, 'The bridge has six lanes.'],
      ['q_opening', 'When did the bridge open?', 1, 'The bridge opened in 1937.'],
      ['q_ferry', 'How long is the ferry ride?', 1, 'The ferry ride takes 25 minutes.'],
      ['q_park', 'How large is the park?', 1, 'The park covers 82,000 acres.'],
      ['q_museum', 'When does the museum open?', 1, 'The museum opens at 10 in the morning.'],
    ] as const;
    const scripted = decisions({ pair: rulePair, answer: () => ({ relevance: binary('yes', 0.98), correctness: binary('yes', 0.96) }) });
    const h = harness({ decisions: scripted.decisions });
    const run = await h.newRun();
    await h.plan(run.id, planOf(...[MINOR, ...MATERIAL].map(([id, text, importance]) => [id, text, importance] as const)));
    await h.record(run.id, {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: Object.fromEntries([MINOR, ...MATERIAL].map(([id], index) => [`src-${index}`, { url: `https://facts.example/${id}` }])),
      claims: [MINOR, ...MATERIAL].map(([id, , , text], index) => ({ text, questions: [id], quotes: [[`src-${index}`, text] as const] })),
    });
    // The first task screens three claims. The question of low importance comes last, and its claim gets no screening.
    const first = await verify(h, run);
    expect(first.result).toMatchObject({ screened: 3, unscreened: 0, investigations: [], accepted: 3 });
    expect(scripted.calls.answers.map(({ question }) => question)).toEqual(MATERIAL.slice(0, 3).map(([, text]) => text));
    expect(verificationWorkOf(first.ledger).pivotal.map(({ questionId }) => questionId)).toEqual(['q_museum']);
    // The next task screens the fourth claim of a material question.
    const second = await verify(h, run);
    expect(second.result).toMatchObject({ screened: 1, accepted: 1 });
    expect(scripted.calls.answers.map(({ question }) => question)).toEqual([...MATERIAL.slice(0, 3), MATERIAL[3]].map(([, text]) => text));
    expect(verificationWorkOf(second.ledger)).toEqual({ pairs: [], pivotal: [], duplicates: [], escalations: [] });
    expect(hasVerificationWork(second.ledger)).toBe(false);
    expect(second.ledger.verdicts.map((verdict) => (verdict.kind === 'answer' ? [verdict.questionId, verdict.escalation] : null))).toEqual([
      ['q_opening', 'none'],
      ['q_ferry', 'none'],
      ['q_park', 'none'],
      ['q_museum', 'none'],
    ]);
    expect(second.ledger.unresolved).toEqual([]);
  });

  test('two claims with the same meaning in other words go to the decision provider, and only its certain verdict of duplicate merges them', async () => {
    const setup = async (strength: number, uncertain: boolean) => {
      const scripted = decisions({
        pair: rulePair,
        duplicate: () => ({ source: 'decision_provider', model: 'judge-1', decision: { label: 'duplicate', score: strength, ...(uncertain ? { uncertain: true } : {}) }, screen: 'decision_provider', probability: strength }),
      });
      const h = harness({ decisions: scripted.decisions });
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      const built = await h.record(run.id, PARAPHRASE);
      return { h, run, scripted, district: built.passage('src-district', TOLL), news: built.passage('src-news', TOLL_IN_OTHER_WORDS), ...(await verify(h, run)) };
    };

    // The judgment of duplicate is uncertain at the threshold: the two claims stay apart.
    const doubtful = await setup(0.6, true);
    expect(doubtful.scripted.calls.duplicates).toEqual([{ first: statement(TOLL), second: statement(TOLL_IN_OTHER_WORDS) }]);
    expect(doubtful.result).toMatchObject({ pairs: 0, ...UNTOUCHED, duplicates: 1, compared: 1, investigations: [], accepted: 1, rejected: 0 });
    expect(doubtful.ledger.verdicts).toEqual([
      {
        id: 'verdict-1',
        batchId: expect.any(String),
        kind: 'duplicate',
        claims: [statement(TOLL), statement(TOLL_IN_OTHER_WORDS)],
        label: 'distinct',
        judgment: {
          providerId: 'fixture',
          calibrationVersion: '1',
          score: 0.6,
          modelId: 'judge-1',
          source: 'decision_provider',
          uncertain: true,
          reason: 'The decision provider states duplicate with the strength 0.6. The two claims stay apart.',
        },
      },
    ]);
    expect(doubtful.ledger.claims.map(({ id, text }) => [id, text])).toEqual([
      ['claim-1', TOLL],
      ['claim-2', TOLL_IN_OTHER_WORDS],
    ]);
    // The verdict states that the two statements stay apart, so no task asks the provider about them again.
    expect(verificationWorkOf(doubtful.ledger).duplicates).toEqual([]);

    // The judgment is certain: one claim keeps each link, and the comparison itself merged nothing.
    const same = await setup(0.93, false);
    expect(same.ledger.verdicts[0]).toMatchObject({ kind: 'duplicate', label: 'duplicate', judgment: { score: 0.93, source: 'decision_provider' } });
    expect(same.ledger.verdicts[0]?.judgment.uncertain).toBeUndefined();
    expect(same.ledger.claims.map(({ id, text, version, evidenceIds }) => [id, text, version, evidenceIds])).toEqual([['claim-1', TOLL, 2, [same.district, same.news]]]);
    expect(same.ledger.candidates.map(({ text }) => text)).toEqual([TOLL, TOLL_IN_OTHER_WORDS]);
  });

  test('the adapter of Jev judges 50 pairs in one request: a source with more passages needs several requests, and a request above the limit is refused before the adapter sends it', async () => {
    const sizes: number[] = [];
    const fetch = async (_endpoint: string, init: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init.body)) as { state: { items?: unknown[] }; questions: Record<string, unknown> };
      if (Array.isArray(body.state.items)) sizes.push(body.state.items.length);
      const answers = Object.fromEntries(
        Object.keys(body.questions).map((id) => [
          id,
          id.endsWith('_relation')
            ? { type: 'choice', choice: 'insufficient', confidence: 0.9, probabilities: { supports: 0.05, contradicts: 0.05, insufficient: 0.9 } }
            : { type: 'noul', noul: 0.9 },
        ]),
      );
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: 410, output_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const jev = createJevDecisionProvider({ apiKey: 'test-key-not-a-secret', ledger: new InMemoryProviderAttemptLedger(), now: () => AT, fetch });
    const h = harness({ decisions: jev });
    const run = await h.newRun();
    await h.plan(run.id, planOf(Q_TOLL));
    // A source of a hundred and twenty passages that no claim quotes. A branch sent it to the verification.
    await h.record(run.id, {
      ...TOLL_CASE,
      sources: { 'src-district': DISTRICT, 'src-forum': FORUM },
      passages: Array.from({ length: 120 }, (_, index): readonly [string, string] => ['src-forum', `Statement ${index + 1} of the forum thread states no number of the claims.`]),
    });
    const forum = (await h.ledgerOf(run.id)).sources[1];
    expect(forum?.independenceGroup).toBeUndefined();
    const { result, ledger } = await verify(h, run, [{ source: forum!.id, questions: ['q_toll'] }]);
    // The task judges each passage of the forum source against the claim of the question, in three requests.
    expect(sizes.slice(0, 3)).toEqual([50, 50, 20]);
    expect(result).toMatchObject({ pairs: 120, sent: 120, verdicts: 120, unjudged: 0, failed: 0, remaining: 0, checked: 0, screened: 1, unscreened: 0, investigations: [], accepted: 121, rejected: 0 });
    expect(ledger.verdicts.filter((verdict) => verdict.kind === 'relation')).toHaveLength(120);
    // Each relation verdict names the model that answered.
    expect(ledger.verdicts.every((verdict) => verdict.judgment.modelId === 'jev-1.14.0' && verdict.judgment.source === 'decision_provider')).toBe(true);
    expect(ledger.links.filter(({ relation }) => relation === 'insufficient')).toHaveLength(120);

    // The boundary of the input: a request of 51 pairs is `invalid_input` at the location of the pairs, and it sends nothing.
    const before = sizes.length;
    const refused = await jev.judgeClaims(
      { pairs: Array.from({ length: PROVIDER_LIMITS.pairsPerJudgment + 1 }, () => ({ claim: TOLL, passage: ASIDE })) },
      { runId: run.id, taskId: 'task_boundary', traceId: 'trace_1', deadlineMs: AT + 60_000, reservationId: 'reservation_1', signal: new AbortController().signal },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ProviderError);
    expect(refused as ProviderError).toMatchObject({ code: 'invalid_input', detail: 'input.pairs', sent: false });
    expect(sizes).toHaveLength(before);
  });

  test('without a decision provider that judges pairs the task skips the verification. A provider that answers nothing fails the task, and a judgment that no one made is no verdict', async () => {
    const prepare = async (h: Harness) => {
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      await h.record(run.id, COMPETING);
      return run;
    };
    // The fixture mode without a decision provider, and a process whose decisions only screen answers.
    for (const workers of [harness(), harness({ decisions: decisions({ answer: () => ({ relevance: binary('yes', 0.98), correctness: binary('yes', 0.96) }) }).decisions })]) {
      const run = await prepare(workers);
      expect((await verify(workers, run)).result).toEqual({ skipped: 'no_decision_provider', investigations: [] });
    }

    // A fallback that skipped each judgment gives no verdict: the links that the extraction made stay.
    const skipped = decisions({ pair: () => skippedRelation() });
    const skipping = harness({ decisions: skipped.decisions });
    const runOfSkipped = await prepare(skipping);
    const unjudged = await verify(skipping, runOfSkipped);
    expect(unjudged.result).toMatchObject({ pairs: 2, sent: 2, verdicts: 0, unjudged: 2, failed: 0, investigations: [], accepted: 0 });
    expect(unjudged.ledger.verdicts).toEqual([]);
    expect(unjudged.ledger.links.map(({ relation }) => relation)).toEqual(['supports', 'supports']);

    // The provider is down: the task fails with the error of the provider, and a new attempt can start.
    const down = decisions({
      pair: () => {
        throw new ProviderError('provider_unavailable', { provider: 'jev', operation: 'judge_claims', message: 'The provider answered 503.' });
      },
    });
    const failing = harness({ decisions: down.decisions });
    const run = await prepare(failing);
    const task = await admitVerification(failing, run, verificationOf(await failing.ledgerOf(run.id)));
    const outcome = await failing.perform(run, task);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'provider_unavailable', provider: 'jev', operation: 'judge_claims', retryable: true } });
    expect((await tasksOf(failing, run.id))[0]).toMatchObject({ state: 'failed', error: { code: 'provider_unavailable', retryable: true } });
    expect((await failing.ledgerOf(run.id)).verdicts).toEqual([]);
  });

  test('a verification that starts after its time ended states nothing, and one whose research stops while it judges gives its verdicts as late', async () => {
    let stop = async (): Promise<void> => undefined;
    const scripted = decisions({
      pair: async (pair) => {
        await stop();
        return rulePair(pair);
      },
    });
    const h = harness({ decisions: scripted.decisions });
    const run = await h.newRun();
    await h.plan(run.id, planOf(Q_TOLL));
    await h.record(run.id, COMPETING);
    const ledger = await h.ledgerOf(run.id);
    // The worker started the task after the time of its input. The task ends at once and calls no provider.
    const expired = await h.admit(run, 'research.plan', jobTaskKey('research.plan', run.id, { verification: verificationOf(ledger) }, 1), { verification: verificationOf(ledger), untilMs: h.now() });
    expect(await h.perform(run, expired)).toEqual({ ok: true, result: {} });
    expect(scripted.calls.claims).toEqual([]);

    // The research of the run stopped and the dossier froze while the provider judged the pairs. The verdicts came too late for the dossier.
    stop = async () => {
      await h.service.stopResearch(run.id, { reason: 'sufficient' });
      await h.service.freezeDossier(run.id, { stopReason: 'sufficient' });
    };
    const racing = await admitVerification(h, run, { ...verificationOf(ledger), part: 2 });
    expect(await h.perform(run, racing)).toEqual({ ok: true, result: { outcome: 'late', verdicts: 2, investigations: [] } });
    expect(scripted.calls.claims).toEqual([2]);
    const frozen = (await h.service.loadRun(run.id)).ledger;
    expect(frozen?.verdicts).toEqual([]);
    expect(frozen?.dossier).toBeDefined();
    // The frozen ledger accepts no batch.
    await expect(h.service.recordVerdicts(run.id, { taskKey: 'late_1', verdicts: [relation(TOLL, 'passage-1', 'supports', 0.9)] })).rejects.toMatchObject({ code: 'dossier_frozen' });
  });
});

describe('the fallback of the decision provider (spec.md §5.2): the three kinds of judgment share the bound of the calls to the research model', () => {
  const DOWN = Object.fromEntries(
    ['classify', 'judge', 'score', 'classifyIntent', 'judgeSource', 'judgeSources', 'judgeClaim', 'judgeClaims', 'judgeDuplicate', 'judgeDependence', 'scoreGap', 'screenAnswer', 'checkCitation', 'checkCitations'].map((operation) => [
      operation,
      async (): Promise<never> => {
        throw new ProviderError('provider_unavailable', { provider: 'jev', operation, message: 'The provider answered 503.' });
      },
    ]),
  ) as unknown as DecisionProvider & ResearchDecisions;
  const contextOf = (runId: string): CallContext => ({ runId, taskId: 'task_1', traceId: 'trace_1', deadlineMs: AT + 60_000, reservationId: 'reservation_1', signal: new AbortController().signal });
  /** A research model that answers each schema with the form that it asks for. */
  const modelOf = () =>
    judgeOf(({ schemaName }) =>
      schemaName === 'decision_claim_relation' ? { relation: 'insufficient', confidence: 0.5 } : schemaName === 'decision_citation_entailment' ? { entailed: false, confidence: 0.5 } : { correct: true, confidence: 0.5 },
    );
  const fallbackOf = (maxResearchCallsPerRun: number) => {
    const model = modelOf();
    const fallback = withDecisionFallback({ primary: DOWN, research: { model, reserve: () => 'reservation_1' }, ledger: new InMemoryProviderAttemptLedger(), limits: { maxResearchCallsPerRun }, now: () => AT });
    return { fallback, model };
  };
  const pairs = (passages: readonly string[]) => passages.map((passage) => ({ claim: TOLL, passage }));

  test('a rule makes the judgment that it can, each pair that no rule judged gets one call, and a later judgment of the run gets none', async () => {
    expect(DEFAULT_DECISION_FALLBACK_LIMITS.maxResearchCallsPerRun).toBe(8);
    const { fallback, model } = fallbackOf(3);
    const relations = await fallback.judgeClaims({ pairs: pairs([TOLL, ASIDE, ASIDE + ' It has six lanes.']) }, contextOf('run_a'));
    expect(relations.map(({ source }) => source)).toEqual(['deterministic_filter', 'research_model', 'research_model']);
    expect(relations[1]).toMatchObject({ source: 'research_model', model: 'qwen-test', relation: { decision: { label: 'insufficient', score: 0.5, uncertain: true } } });
    // The entailment of a citation that no rule judged is the third call of the run.
    expect((await fallback.checkCitation({ statement: TOLL, passage: ASIDE }, contextOf('run_a'))).source).toBe('research_model');
    // The correctness of a pivotal answer is the fourth judgment that needs the research model: the bound refuses the call.
    const screening = await fallback.screenAnswer({ question: Q_TOLL[1], answer: TOLL, evidence: TOLL, pivotal: true }, contextOf('run_a'));
    expect(screening).toMatchObject({ source: 'skipped', correctness: { decision: { label: 'no', uncertain: true } }, escalation: 'both' });
    expect(fallback.usageOf('run_a')).toMatchObject({
      fallbacks: 3,
      judgments: { deterministic_filter: 2, research_model: 3, skipped: 1 },
      researchCalls: 3,
      researchCallsAnswered: 3,
      researchCallsRefused: 1,
      researchCallsRefusedBy: { no_research_model: 0, limit: 1, budget: 0 },
    });
    expect(model.calls).toEqual(['decision_claim_relation', 'decision_claim_relation', 'decision_citation_entailment']);
    // Another run has its own count.
    expect((await fallback.judgeClaims({ pairs: pairs([ASIDE]) }, contextOf('run_b')))[0]?.source).toBe('research_model');
    expect(fallback.usageOf('run_b').researchCalls).toBe(1);
  });

  test('with the limit of the deployment, a run admits 8 calls to the research model: a request of 12 pairs gets one judgment of a rule, 8 of the research model and 3 that no one made', async () => {
    const { fallback, model } = fallbackOf(DEFAULT_DECISION_FALLBACK_LIMITS.maxResearchCallsPerRun);
    const relations = await fallback.judgeClaims({ pairs: pairs([TOLL, ...Array.from({ length: 11 }, (_, index) => `${ASIDE} Note ${index + 1}.`)]) }, contextOf('run_c'));
    expect(relations.map(({ source }) => String(source))).toEqual(['deterministic_filter', ...Array.from({ length: 8 }, () => 'research_model'), ...Array.from({ length: 3 }, () => 'skipped')]);
    // A judgment that no one made is the label of a judgment that no one made, and it is uncertain.
    expect(relations.at(-1)).toEqual({ source: 'skipped', relation: { decision: { label: 'insufficient', uncertain: true }, label: 'insufficient' } });
    expect(fallback.usageOf('run_c')).toMatchObject({ judgments: { deterministic_filter: 1, research_model: 8, skipped: 3 }, researchCalls: 8, researchCallsRefused: 3, researchCallsRefusedBy: { limit: 3 } });
    expect(model.calls).toHaveLength(8);
  });

  test('the dependence of two sources is no essential judgment: under a failure of the decision provider, a rule decides a copy, each other pair gets no judgment, and the research model gets no call', async () => {
    const { fallback, model } = fallbackOf(3);
    const sources = [
      { title: 'Northwind reports 2024 results', snippet: 'Northwind reported revenue of $4.2 billion for 2024.' },
      { title: 'Northwind REPORTS 2024 results', snippet: 'northwind reported revenue of $4.2 billion for 2024.' },
      { title: 'Northwind revenue for 2024', snippet: 'Northwind said that its revenue of 2024 was $4.2 billion.' },
    ];
    const judged = await fallback.judgeDependence({ sources, pairs: [{ first: 0, second: 1 }, { first: 0, second: 2 }] }, contextOf('run_dependence'));
    expect(judged).toEqual([
      { source: 'deterministic_filter', decision: { label: 'dependent' }, screen: 'exact_text' },
      { source: 'skipped', decision: { label: 'independent', uncertain: true }, screen: 'skipped' },
    ]);
    // No call went to the research model, so the bound of the run stayed at three calls.
    expect([model.calls, fallback.usageOf('run_dependence')]).toMatchObject([[], { fallbacks: 1, researchCalls: 0, judgments: { deterministic_filter: 1, research_model: 0, skipped: 1 } }]);
  });
});

const LANES = 'The bridge has six lanes.';

describe('the work of a verification that needs no flagged source', () => {
  test('states the pairs of the groups and of the rule that no verdict made, the claims of the material questions that no screening states, and the similar pairs that only the decision provider can judge', () => {
    const ledger = new Ledger(
      planOf(['q_lanes', 'How many lanes does the bridge have?', 0.5], ['q_width', 'How wide is the bridge?', 0.5], Q_TOLL),
    );
    // A claim of a question of low importance comes last: it is not pivotal.
    ledger.add({ id: 'batch_0', branchId: 'branch_0', sources: { 'src-facts': { url: 'https://facts.example/lanes' } }, claims: [{ text: LANES, questions: ['q_lanes'], quotes: [['src-facts', LANES]] }] });
    // The same statement in other words answers another question. The comparison takes the claims of one question,
    // because its cost grows with the square of their number. So it gives no pair for the two.
    ledger.add({
      id: 'batch_width',
      branchId: 'branch_width',
      sources: { 'src-width': { url: 'https://facts.example/width' } },
      claims: [{ text: 'Six lanes are on the bridge.', questions: ['q_width'], quotes: [['src-width', 'Six lanes are on the bridge.']] }],
    });
    const competing = ledger.add(COMPETING);
    const district = competing.passage('src-district', TOLL);
    const forum = competing.passage('src-forum', LOWER_TOLL);
    const first = verificationWorkOf(ledger.ledger);
    // The rule found two candidates. The supported claim of the question that is material is pivotal.
    expect(first.pairs).toEqual([
      { claim: statement(TOLL), passageId: forum },
      { claim: statement(LOWER_TOLL), passageId: district },
    ]);
    expect(first.pivotal.map(({ claim, questionId }) => [claim.text, questionId])).toEqual([[TOLL, 'q_toll']]);
    expect(first.duplicates).toEqual([]);

    // A verdict ends each pair that it states. The claims are then a contradiction group, so neither is pivotal. The
    // support of the claim of the district is a pair of a member of the group, and no verdict states it.
    ledger.judge('verdicts_1', [relation(TOLL, forum, 'insufficient', 0.9), relation(LOWER_TOLL, district, 'contradicts', 0.91)]);
    expect(ledger.ledger.contradictionGroups).toHaveLength(1);
    expect(verificationWorkOf(ledger.ledger)).toEqual({ pairs: [{ claim: statement(TOLL), passageId: district }], pivotal: [], duplicates: [], escalations: [] });
    ledger.judge('verdicts_2', [relation(TOLL, district, 'supports', 0.95)]);
    expect(verificationWorkOf(ledger.ledger)).toEqual({ pairs: [], pivotal: [], duplicates: [], escalations: [] });
    expect(hasVerificationWork(ledger.ledger)).toBe(false);

    // A claim in other words of a supported claim of the question: a pair that only the decision provider can judge.
    ledger.add({
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { 'src-news': NEWS },
      claims: [{ text: TOLL_IN_OTHER_WORDS, questions: ['q_toll'], quotes: [['src-news', TOLL_IN_OTHER_WORDS]] }],
    });
    expect(verificationWorkOf(ledger.ledger).duplicates).toEqual([[statement(TOLL), statement(TOLL_IN_OTHER_WORDS)]]);
    expect(hasVerificationWork(ledger.ledger)).toBe(true);
    // The verdict that compares the pair ends it, also when the two claims stay apart. The claim in other words is then a
    // supported claim of the question that is in no group, so it is pivotal.
    ledger.judge('verdicts_3', [duplicate(TOLL, TOLL_IN_OTHER_WORDS, 'distinct')]);
    const other = ledger.claim(TOLL_IN_OTHER_WORDS);
    expect(verificationWorkOf(ledger.ledger)).toEqual({ pairs: [], pivotal: [{ claim: other, questionId: 'q_toll' }], duplicates: [], escalations: [] });
    ledger.judge('verdicts_4', [screening(TOLL_IN_OTHER_WORDS, 'q_toll', binary('yes', 0.98), binary('yes', 0.96), 'decision_provider')]);
    expect(verificationWorkOf(ledger.ledger)).toEqual({ pairs: [], pivotal: [], duplicates: [], escalations: [] });
    expect(hasVerificationWork(ledger.ledger)).toBe(false);

    // A screening that the code escalated to the research model is work until the research model makes its check.
    ledger.judge('verdicts_5', [screening(TOLL, 'q_toll', binary('yes', 0.6, true), binary('yes', 0.95), 'decision_provider')]);
    expect(verificationWorkOf(ledger.ledger).escalations.map(({ claim, questionId, verdict }) => [claim.text, questionId, verdict.escalation])).toEqual([[TOLL, 'q_toll', 'research_model']]);
    expect(hasVerificationWork(ledger.ledger)).toBe(true);
    ledger.judge('verdicts_6', [screening(TOLL, 'q_toll', binary('yes', 0.6, true), binary('yes', 0.7), 'research_model')]);
    expect(verificationWorkOf(ledger.ledger)).toEqual({ pairs: [], pivotal: [], duplicates: [], escalations: [] });
    expect(hasVerificationWork(ledger.ledger)).toBe(false);
  });
});

describe('the step of the loop for the verification and the investigations (spec.md §4.3)', () => {
  const CUTOFF = AT + 60_000;
  /** The time at which the coordinator looks again at a verification that it admitted at `now`. */
  const wakeOf = (now: number): number => Math.max(now + VERIFICATION_BUDGET_MS, now + EVENT_WAIT_MIN_MS + VERIFICATION_WAKE_MARGIN_MS);
  const digestOf = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 12);
  const TOLL_KEY = `claim:${statement(TOLL)}`;
  const FLAG: ReviewFlag = { source: 'src_a', questions: ['q_toll'] };

  interface Stage {
    /** The records of the tasks of the run, as the round reads them. */
    readonly tasks: StoredTask[];
    /** The intents that the rounds admitted. */
    readonly intents: TaskIntent[];
    /** The tasks that the rounds cancelled. */
    readonly cancelled: string[];
    now: number;
    ledger: EvidenceLedger | null;
    /** One round on the state of the stage. `slot` is a free slot of concurrency, and `admitted` is a limit of the run that admits a branch. */
    round(options?: { final?: boolean; verify?: boolean; maxAttempts?: number; slot?: boolean; admitted?: boolean }): Promise<AdversarialStep>;
  }

  /** The state of a run that the step reads: its ledger, the records of its tasks, and what the step admits. `cutoff` is the end of the research. */
  function stage(run: ResearchRun, ledger: EvidenceLedger | null, cutoff = CUTOFF): Stage {
    const tasks: StoredTask[] = [];
    const intents: TaskIntent[] = [];
    const cancelled: string[] = [];
    const state = { now: AT, ledger };
    let ids = 0;
    /** The store of the round: it keeps each intent that the step admits. */
    const admit = async (intent: TaskIntent): Promise<StoredTask> => {
      intents.push(intent);
      return {
        id: ++ids,
        runId: intent.runId,
        taskType: intent.taskType,
        taskKey: intent.taskKey,
        attempt: intent.attempt ?? 1,
        state: 'intended',
        queueName: null,
        absurdTaskId: null,
        input: intent.input ?? null,
        result: null,
        error: null,
        resultSeq: null,
        createdAt: ISO_AT,
        updatedAt: ISO_AT,
        startedAt: null,
        completedAt: null,
      };
    };
    return {
      tasks,
      intents,
      cancelled,
      get now() {
        return state.now;
      },
      set now(value: number) {
        state.now = value;
      },
      get ledger() {
        return state.ledger;
      },
      set ledger(value: EvidenceLedger | null) {
        state.ledger = value;
      },
      round:
        ({ final = true, verify = true, maxAttempts = 2, slot = true, admitted = true } = {}) =>
          stepAdversarial({
            context: {
              run,
              coordinator: { cursor: 0, wakeGeneration: 0, deadlineAt: null },
              outcomes: [],
              tasks,
              operations: {} as ResearchOperations,
              now: state.now,
              admit,
              cancel: async (taskKey) => {
                cancelled.push(taskKey);
              },
            },
            ledger: state.ledger,
            cutoff,
            verify,
            maxAttempts,
            final,
            freeQueries: (queries) => [...new Set(queries)],
            queryRoom: () => 3,
            hasSlot: () => slot,
            investigate: async (input) => {
              if (!admitted) return false;
              await admit({ runId: run.id, taskType: 'research.branch', taskKey: jobTaskKey('research.branch', run.id, input, 1), attempt: 1, input: { ...input } });
              return true;
            },
          }),
    };
  }

  /** A record of a task of the run, as the store keeps it. */
  const record = (run: ResearchRun, task: Pick<StoredTask, 'taskType' | 'taskKey' | 'state'> & Partial<StoredTask>): StoredTask => ({
    id: 0,
    runId: run.id,
    attempt: 1,
    queueName: null,
    absurdTaskId: null,
    input: null,
    result: null,
    error: null,
    resultSeq: null,
    createdAt: ISO_AT,
    updatedAt: ISO_AT,
    startedAt: null,
    completedAt: null,
    ...task,
  });
  /** A branch task that ended and sent its source to the verification. */
  const flagged = (run: ResearchRun, source: string): StoredTask =>
    record(run, { taskType: 'research.branch', taskKey: `branch:${source}`, state: 'succeeded', input: { branchId: `b-${source}`, round: 1 }, result: { review: [{ source, questions: ['q_toll'] }] }, completedAt: ISO_AT });
  /** A record of a verification task, with the key that the run gives to its objective and its attempt. */
  const verification = (run: ResearchRun, objective: VerificationObjective, state: TaskState, rest: Partial<StoredTask> = {}): StoredTask => {
    const attempt = rest.attempt ?? 1;
    return record(run, {
      taskType: 'research.plan',
      taskKey: jobTaskKey('research.plan', run.id, { verification: objective }, attempt),
      attempt,
      state,
      input: { verification: objective, untilMs: AT + VERIFICATION_BUDGET_MS },
      ...rest,
    });
  };
  const intentOf = (run: ResearchRun, objective: VerificationObjective, attempt = 1): TaskIntent => ({
    runId: run.id,
    taskType: 'research.plan',
    taskKey: jobTaskKey('research.plan', run.id, { verification: objective }, attempt),
    attempt,
    input: { verification: objective, untilMs: AT + VERIFICATION_BUDGET_MS },
  });
  /** The input of a branch task, as the store keeps it: a value of JSON. */
  const storedInput = (input: BranchInput): Record<string, unknown> => JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  /** The independent branch of an investigation, as the step states it. */
  const investigationBranch = (kind: Investigation['kind'], key: string, claims: readonly string[]): BranchInput =>
    kind === 'contradiction'
      ? {
          branchId: `adversarial-${digestOf(key)}`,
          objective: `Find an independent source for each competing answer to the question "${Q_TOLL[1]}": ${claims.map((claim) => `"${claim}"`).join(' and ')}.`,
          queries: [...claims],
          queryPurposes: claims.map(() => 'independent'),
          requiredQuestionIds: ['q_toll'],
          critical: true,
          adversarial: true,
          investigation: key,
          round: 1,
        }
      : {
          branchId: `adversarial-${digestOf(key)}`,
          objective: `Find an independent source that confirms or refutes the claim "${claims[0]}" for the question "${Q_TOLL[1]}".`,
          queries: [claims[0] ?? '', Q_TOLL[1]],
          queryPurposes: ['independent', 'independent'],
          requiredQuestionIds: ['q_toll'],
          critical: true,
          adversarial: true,
          investigation: key,
          round: 1,
        };

  test('without the judgment of pairs, without a ledger, or without work, the step admits nothing', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(TOLL_CASE);
    expect(await stage(run, evidence.ledger).round({ verify: false })).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    const missing = stage(run, evidence.ledger);
    missing.ledger = null;
    expect(await missing.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    const empty = new Ledger(planOf(Q_TOLL), run.id).ledger;
    expect(await stage(run, empty).round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
  });

  test('a round of research waits half a second for the sources that the branches flag, and the branches then send their sources in one verification', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    const ledger = evidence.ledger;
    const s = stage(run, ledger);
    s.tasks.push(flagged(run, 'src_a'), flagged(run, 'src_b'));
    const objective: VerificationObjective = { review: [FLAG, { source: 'src_b', questions: ['q_toll'] }], saw: verificationFingerprint(ledger), part: 1 };
    // A round of research: no verification before the window ends.
    expect(await s.round({ final: false })).toEqual({ open: false, wakeAt: AT + VERIFICATION_WINDOW_MS, admitted: 0 });
    expect(s.intents).toEqual([]);
    s.now = AT + VERIFICATION_WINDOW_MS;
    expect(await s.round({ final: false })).toEqual({ open: true, wakeAt: wakeOf(s.now), admitted: 1 });
    expect(s.intents).toEqual([{ ...intentOf(run, objective), input: { verification: objective, untilMs: s.now + VERIFICATION_BUDGET_MS } }]);
    // The last step of a round waits for no window.
    const last = stage(run, ledger);
    last.tasks.push(flagged(run, 'src_a'));
    expect(await last.round({ final: true })).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(last.intents).toEqual([intentOf(run, { review: [FLAG], saw: verificationFingerprint(ledger), part: 1 })]);
  });

  test('one verification at a time: an open verification makes the step wait. One whose time ended is cancelled, and the step sends its sources again at once, in a task with another key', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(TOLL_CASE);
    const ledger = evidence.ledger;
    const first: VerificationObjective = { review: [FLAG], saw: verificationFingerprint(ledger), part: 1 };
    const running = verification(run, first, 'running', { input: { verification: first, untilMs: AT + 1_000 } });
    const s = stage(run, ledger);
    s.tasks.push(flagged(run, 'src_a'), running);
    // The verification is open and its time did not end.
    expect(await s.round()).toEqual({ open: true, wakeAt: AT + EVENT_WAIT_MIN_MS + VERIFICATION_WAKE_MARGIN_MS, admitted: 0 });
    expect([s.intents, s.cancelled]).toEqual([[], []]);
    // Its time ended. The coordinator cancels it. The task states no verdict, so its source is open work: the step sends it again in the same round.
    s.now = AT + 1_000;
    const again: VerificationObjective = { review: [FLAG], saw: verificationFingerprint(ledger), part: 2 };
    expect(await s.round()).toEqual({ open: true, wakeAt: wakeOf(s.now), admitted: 1 });
    expect(s.cancelled).toEqual([running.taskKey]);
    expect(s.intents).toEqual([{ ...intentOf(run, again), input: { verification: again, untilMs: s.now + VERIFICATION_BUDGET_MS } }]);
    // The key of the new verification differs from the key of the cancelled one, so the store admits a new record.
    expect(s.intents[0]?.taskKey).not.toBe(running.taskKey);
    // The record of the cancelled task stays open until its worker ends: the coordinator cancels its task in the queue, and the reconciler closes the record.
    // Each round cancels it again, and the step waits for the new verification.
    const next = s.intents[0]!;
    s.tasks.push(record(run, { taskType: 'research.plan', taskKey: next.taskKey, state: 'running', input: { verification: again, untilMs: s.now + VERIFICATION_BUDGET_MS }, startedAt: ISO_AT }));
    s.now += 500;
    expect(await s.round()).toEqual({ open: true, wakeAt: AT + 1_000 + VERIFICATION_BUDGET_MS, admitted: 0 });
    expect(s.cancelled).toEqual([running.taskKey, running.taskKey]);
    expect(s.intents).toHaveLength(1);
  });

  test('a verification that ended with an empty result states no judgment: its sources and the work that it saw need a new verification', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(TOLL_CASE);
    const ledger = evidence.ledger;
    const saw = verificationFingerprint(ledger);
    // A worker that started the task after the time of its input ended answers with an empty result.
    const empty = verification(run, { review: [FLAG], saw, part: 1 }, 'succeeded', { result: {} });
    const source = stage(run, ledger);
    source.tasks.push(flagged(run, 'src_a'), empty);
    expect(await source.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(source.intents).toEqual([intentOf(run, { review: [FLAG], saw, part: 2 })]);
    const work = stage(run, ledger);
    work.tasks.push(verification(run, { review: [], saw, part: 1 }, 'succeeded', { result: {} }));
    expect(await work.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(work.intents).toEqual([intentOf(run, { review: [], saw, part: 2 })]);
    // A result that counts its verdicts states a judgment, also when no judgment was made: its source needs no new verification.
    const counted = stage(run, ledger);
    counted.tasks.push(flagged(run, 'src_a'), verification(run, { review: [FLAG], saw, part: 1 }, 'succeeded', { result: { accepted: 0, unjudged: 2 } }));
    expect(await counted.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
  });

  test('a verification that failed gets a new attempt while it has attempts and the error permits a retry. After that, the run goes without its work', async () => {
    const run = await harness().newRun();
    const ledger = new Ledger(planOf(Q_TOLL), run.id).ledger;
    const objective: VerificationObjective = { review: [FLAG], saw: 'the state that the failed task saw', part: 1 };
    const failed = verification(run, objective, 'failed', { error: { code: 'provider_unavailable', retryable: true } });
    const retry = stage(run, ledger);
    retry.tasks.push(flagged(run, 'src_a'), failed);
    expect(await retry.round({ maxAttempts: 2 })).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(retry.intents).toEqual([intentOf(run, objective, 2)]);
    // The attempts of the work are used. The branch still states the source, but a new task would fail in the same way.
    const exhausted = stage(run, ledger);
    exhausted.tasks.push(flagged(run, 'src_a'), failed);
    expect(await exhausted.round({ maxAttempts: 1 })).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    // The error is one that no retry can fix.
    const final = stage(run, ledger);
    final.tasks.push(flagged(run, 'src_a'), { ...failed, error: { code: 'invalid_input', retryable: false } });
    expect(await final.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    expect([exhausted.intents, final.intents]).toEqual([[], []]);
    // The last verification of a run is no exception: a run whose decision provider answers nothing goes without its screening.
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(TOLL_CASE);
    const alone = stage(run, evidence.ledger);
    alone.tasks.push(verification(run, { review: [], saw: verificationFingerprint(evidence.ledger), part: 1 }, 'failed', { error: { code: 'invalid_input', retryable: false } }));
    expect(await alone.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    expect(alone.intents).toEqual([]);
  });

  test('a verification that a worker lost when its time ended leaves its work open', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(TOLL_CASE);
    const ledger = evidence.ledger;
    const saw = verificationFingerprint(ledger);
    // The coordinator cancels a task that runs after its time. The reconciler closes its record with the error `cancelled`.
    const lost = verification(run, { review: [FLAG], saw, part: 1 }, 'failed', { error: { code: 'cancelled', retryable: false }, startedAt: ISO_AT });
    const s = stage(run, ledger);
    s.tasks.push(flagged(run, 'src_a'), lost);
    expect(await s.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(s.intents).toEqual([intentOf(run, { review: [FLAG], saw, part: 2 })]);
    // The same record without the branch: the ledger has work that no task stated, so the last step verifies it.
    const work = stage(run, ledger);
    work.tasks.push(verification(run, { review: [], saw, part: 1 }, 'failed', { error: { code: 'cancelled', retryable: false }, startedAt: ISO_AT }));
    expect(await work.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(work.intents).toEqual([intentOf(run, { review: [], saw, part: 2 })]);
  });

  test('the step admits no verification that has less time than it needs before the end of the research, and a round of research collects the sources in a window only while that time stays', async () => {
    const run = await harness().newRun();
    const ledger = new Ledger(planOf(Q_TOLL), run.id).ledger;
    /** A stage whose research ends at `cutoff`, with a branch that states a source. */
    const until = (cutoff: number): Stage => {
      const s = stage(run, ledger, cutoff);
      s.tasks.push(flagged(run, 'src_a'));
      return s;
    };
    expect(await until(AT + VERIFICATION_MIN_MS - 1).round()).toEqual({ open: false, wakeAt: AT + VERIFICATION_MIN_MS - 1, admitted: 0 });
    const last = until(AT + VERIFICATION_MIN_MS);
    expect(await last.round()).toEqual({ open: true, wakeAt: AT + VERIFICATION_MIN_MS, admitted: 1 });
    expect(last.intents[0]?.input).toMatchObject({ untilMs: AT + VERIFICATION_MIN_MS });
    // The last step waits for no window.
    const tight = until(AT + VERIFICATION_MIN_MS + VERIFICATION_WINDOW_MS);
    expect(await tight.round()).toEqual({ open: true, wakeAt: AT + VERIFICATION_MIN_MS + VERIFICATION_WINDOW_MS, admitted: 1 });
    // A round of research waits for the window of half a second only while the verification keeps its least time after it.
    expect(await until(AT + VERIFICATION_MIN_MS + VERIFICATION_WINDOW_MS).round({ final: false })).toEqual({ open: true, wakeAt: AT + VERIFICATION_MIN_MS + VERIFICATION_WINDOW_MS, admitted: 1 });
    const room = until(AT + VERIFICATION_MIN_MS + VERIFICATION_WINDOW_MS + 1);
    expect(await room.round({ final: false })).toEqual({ open: false, wakeAt: AT + VERIFICATION_WINDOW_MS, admitted: 0 });
  });

  /** Performs the verification that an intent of the step states, with the research model of the process replaced by `judge`. */
  const performIntent = async (h: Harness, run: ResearchRun, intent: TaskIntent, judge?: ResearchJudge): Promise<StoredTask> => {
    const objective = (intent.input as { verification: VerificationObjective }).verification;
    const task = await admitVerification(h, run, objective);
    const outcome = await h.perform(run, task, judge === undefined ? h.providers : { ...h.providers, judge });
    if (!outcome.ok) throw new Error(`The task "${task.taskKey}" failed: ${JSON.stringify(outcome.error)}`);
    return (await h.store.tasks.list(run.id, { limit: 1_000 })).find((record) => record.taskKey === task.taskKey)!;
  };
  /** The intent of the verification among the intents of a round. The other intents are branches of investigations. */
  const verificationIntent = (intents: readonly TaskIntent[]): TaskIntent => {
    const intent = intents.find((candidate) => 'verification' in (candidate.input ?? {}));
    if (intent === undefined) throw new Error('The round admitted no verification.');
    return intent;
  };

  test('a second check that the time of a task cut off is work that the next verification takes', async () => {
    // The forum passage contradicts the claim of the district, as an earlier verdict states. A contradiction of a critical numerical claim gets a second check.
    const scripted = decisions({
      pair: ({ claim, passage }) => (claim === statement(LOWER_TOLL) && passage === TOLL ? relationOf('insufficient', 0.9) : rulePair({ claim, passage })),
    });
    const h = harness({ decisions: scripted.decisions });
    const run = await h.newRun();
    await h.plan(run.id, planOf(Q_TOLL));
    const built = await h.record(run.id, COMPETING);
    const forum = built.passage('src-forum', LOWER_TOLL);
    await h.service.recordVerdicts(run.id, { taskKey: 'judge_1', verdicts: [relation(TOLL, forum, 'contradicts', 0.9)] });
    const stored = async (taskKey: string): Promise<StoredTask> => (await h.store.tasks.list(run.id, { limit: 1_000 })).find((task) => task.taskKey === taskKey)!;
    const contradicting = async (): Promise<ClaimJudgment | undefined> =>
      (await h.ledgerOf(run.id)).links.find(({ claimId, passageId, relation }) => claimId === 'claim-1' && passageId === forum && relation === 'contradicts')?.judgment;

    // One answer of the research model takes longer than the whole time of the task. The call ends at its deadline, and the verdict of the decision provider stands.
    const slow = judgeOf(() => ({ relation: 'contradicts', confidence: 0.8 }), { h, latencyMs: VERIFICATION_BUDGET_MS + 1_000 });
    const task = await admitVerification(h, run, verificationOf(await h.ledgerOf(run.id)));
    const first = result(task, await h.perform(run, task, { ...h.providers, judge: slow }));
    expect(first).toMatchObject({ pairs: 2, verdicts: 2, checked: 0, unchecked: 1, deferred: 1, accepted: 2 });
    expect(slow.calls).toEqual(['decision_claim_relation']);
    expect((await contradicting())?.source).toBe('decision_provider');

    // The task states the check that it did not end, so the last step admits a new verification. It also states an investigation
    // of the contradiction, so the step admits a branch for it. The clock of the step is the clock after the first task.
    const records = [await stored(task.taskKey)];
    const s = stage(run, await h.ledgerOf(run.id));
    s.now = h.now();
    s.tasks.push(...records);
    expect(await s.round()).toEqual({ open: true, wakeAt: wakeOf(s.now), admitted: 2 });
    const next = verificationIntent(s.intents);
    expect(next.input).toMatchObject({ verification: { review: [], part: 2 }, untilMs: s.now + VERIFICATION_BUDGET_MS });
    // The judges disagree: the verdict keeps the contradiction, and it is uncertain.
    const quick = judgeOf(() => ({ relation: 'insufficient', confidence: 0.6 }));
    expect((await performIntent(h, run, next, quick)).result).toMatchObject({ pairs: 0, checked: 1, unchecked: 0, deferred: 0, accepted: 1 });
    expect(quick.calls).toEqual(['decision_claim_relation']);
    expect(await contradicting()).toMatchObject({ source: 'research_model', uncertain: true, score: 0.6 });
    // The verdict of the check changed the ledger, so the step admits one more verification. The investigation has its branch.
    const investigation = s.intents[0]!;
    expect(investigation.taskType).toBe('research.branch');
    const branch = record(run, { taskType: 'research.branch', taskKey: investigation.taskKey, state: 'running', input: investigation.input ?? null, startedAt: ISO_AT });
    const done = stage(run, await h.ledgerOf(run.id));
    done.now = h.now();
    records.push(await stored(next.taskKey));
    done.tasks.push(...records, branch);
    expect(await done.round()).toEqual({ open: true, wakeAt: wakeOf(done.now), admitted: 1 });
    const last = verificationIntent(done.intents);
    expect(last.input).toMatchObject({ verification: { review: [], part: 3 } });
    // That verification finds no work, and the step admits nothing after it.
    const empty = await performIntent(h, run, last);
    expect(empty.result).toMatchObject({ pairs: 0, checked: 0, screened: 0, accepted: 0 });
    const end = stage(run, await h.ledgerOf(run.id));
    end.now = h.now();
    end.tasks.push(...records, empty, branch);
    expect(await end.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
  });

  test('the check of the research model that a screening asks for is work until a verification makes it: the task whose time ends before the check states it, and the next one makes it', async () => {
    /** A run with the toll case, whose decision provider screens with an uncertain relevance, so the code escalates to the research model. */
    const setup = async () => {
      const scripted = decisions({ pair: rulePair, answer: () => ({ relevance: binary('yes', 0.6, true), correctness: binary('yes', 0.95) }) });
      const h = harness({ decisions: scripted.decisions });
      const run = await h.newRun();
      await h.plan(run.id, planOf(Q_TOLL));
      await h.record(run.id, TOLL_CASE);
      const task = await admitVerification(h, run, verificationOf(await h.ledgerOf(run.id)));
      const slow = judgeOf(() => ({ correct: true, confidence: 0.7 }), { h, latencyMs: VERIFICATION_BUDGET_MS + 1_000 });
      const first = result(task, await h.perform(run, task, { ...h.providers, judge: slow }));
      const stored = (await h.store.tasks.list(run.id, { limit: 1_000 })).find((record) => record.taskKey === task.taskKey)!;
      /** The step on the state of the run after the first task. It admits a new verification for the check. */
      const resume = async (): Promise<{ intents: TaskIntent[]; intent: TaskIntent }> => {
        const s = stage(run, await h.ledgerOf(run.id));
        s.now = h.now();
        s.tasks.push(stored);
        const step = await s.round();
        if (step.admitted < 1) throw new Error('The step admitted no verification.');
        return { intents: s.intents, intent: verificationIntent(s.intents) };
      };
      return { h, run, slow, first, stored, resume };
    };
    const open = `The checks of a main finding did not end: "${TOLL}"`;

    // The call ends at its deadline. The screening states its escalation, and the task states that it did not end the check.
    const cut = await setup();
    expect(cut.first).toMatchObject({ pairs: 0, screened: 1, escalated: 1, deferred: 1, investigations: [], accepted: 1 });
    const afterCut = await cut.h.ledgerOf(cut.run.id);
    expect(afterCut.unresolved).toEqual([{ claimIds: ['claim-1'], description: open, importance: 1 }]);
    expect(verificationWorkOf(afterCut).escalations.map(({ claim, questionId, verdict }) => [claim.text, questionId, verdict.escalation])).toEqual([[TOLL, 'q_toll', 'research_model']]);
    const { intents, intent } = await cut.resume();
    expect(intents).toHaveLength(1);
    expect(intent.input).toMatchObject({ verification: { review: [], part: 2 } });
    // The next verification screens nothing again. It makes the check, and its verdict ends the escalation.
    const quick = judgeOf(() => ({ correct: true, confidence: 0.7 }));
    const second = await performIntent(cut.h, cut.run, intent, quick);
    expect(second.result).toMatchObject({ screened: 0, escalated: 1, deferred: 0, investigations: [], accepted: 1 });
    expect(quick.requests.map(({ schemaName }) => schemaName)).toEqual(['decision_answer_correctness']);
    const settled = await cut.h.ledgerOf(cut.run.id);
    expect(settled.verdicts.filter((verdict) => verdict.kind === 'answer').map((verdict) => verdict.kind === 'answer' && [verdict.escalation, verdict.judgment.source])).toEqual([['research_model', 'decision_provider'], ['none', 'research_model']]);
    expect(settled.unresolved).toEqual([{ claimIds: ['claim-1'], description: `The checks were not sure of a main finding: "${TOLL}"`, importance: 1 }]);
    expect(hasVerificationWork(settled)).toBe(false);

    // The check states that the evidence does not establish the claim: the code asks for more retrieval in that verification.
    const refuted = await setup();
    expect((await performIntent(refuted.h, refuted.run, (await refuted.resume()).intent, judgeOf(() => ({ correct: false, confidence: 0.8 })))).result).toMatchObject({
      escalated: 1,
      investigations: [{ kind: 'correctness', key: `claim:${statement(TOLL)}`, questionId: 'q_toll', claims: [TOLL] }],
      accepted: 1,
    });

    // A process without a research model makes no check. The escalation stays open, and the step admits nothing more.
    const bare = await setup();
    const unchecked = await performIntent(bare.h, bare.run, (await bare.resume()).intent);
    expect(unchecked.result).toMatchObject({ screened: 0, escalated: 0, deferred: 0, accepted: 0 });
    const after = stage(bare.run, await bare.h.ledgerOf(bare.run.id));
    after.tasks.push(unchecked);
    expect(await after.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
  });

  test('a run admits at most the bound of verification tasks', async () => {
    const run = await harness().newRun();
    const ledger = new Ledger(planOf(Q_TOLL), run.id).ledger;
    const ended = (part: number): StoredTask => verification(run, { review: [], saw: `state ${part}`, part }, 'succeeded', { result: { accepted: 0 } });
    const full = stage(run, ledger);
    full.tasks.push(...Array.from({ length: MAX_VERIFICATION_TASKS }, (_, index) => ended(index + 1)), flagged(run, 'src_a'));
    expect(await full.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    expect(full.intents).toEqual([]);
    // A failed verification above the bound gets no new attempt.
    const bounded = stage(run, ledger);
    bounded.tasks.push(...Array.from({ length: MAX_VERIFICATION_TASKS }, (_, index) => ended(index + 1)), { ...ended(MAX_VERIFICATION_TASKS + 1), state: 'failed', error: { code: 'provider_unavailable', retryable: true } });
    expect(await bounded.round({ maxAttempts: 3 })).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    // The last task that the bound admits.
    const room = stage(run, ledger);
    room.tasks.push(...Array.from({ length: MAX_VERIFICATION_TASKS - 1 }, (_, index) => ended(index + 1)), flagged(run, 'src_a'));
    expect(await room.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(room.intents[0]?.input).toMatchObject({ verification: { review: [FLAG], part: MAX_VERIFICATION_TASKS } });
  });

  test('a verification that recorded verdicts gets a new one when the ledger changed since its objective', async () => {
    const run = await harness().newRun();
    const ledger = new Ledger(planOf(Q_TOLL), run.id).ledger;
    const recorded = verification(run, { review: [], saw: 'the state before the verdicts', part: 1 }, 'succeeded', { result: { accepted: 2, investigations: [] } });
    const changed = stage(run, ledger);
    changed.tasks.push(recorded);
    expect(await changed.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(changed.intents).toEqual([intentOf(run, { review: [], saw: verificationFingerprint(ledger), part: 2 })]);
  });

  test('the last step of a run verifies the work that needs no flagged source, and only for a state of the ledger that no verification saw', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(TOLL_CASE);
    const ledger = evidence.ledger;
    const saw = verificationFingerprint(ledger);
    // The claim of the toll is pivotal and no screening states it.
    const final = stage(run, ledger);
    expect(await final.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(final.intents).toEqual([intentOf(run, { review: [], saw, part: 1 })]);
    // A round of research starts no verification for it: the research goes on, and a flagged source comes with its branch.
    expect(await stage(run, ledger).round({ final: false })).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    // A verification states the ledger that it saw. One that recorded nothing on that state does not start again.
    const seen = stage(run, ledger);
    seen.tasks.push(verification(run, { review: [], saw, part: 1 }, 'succeeded', { result: { accepted: 0 } }));
    expect(await seen.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    // A verification that ended by cancellation states no verdict. Its work is open.
    const cancelled = stage(run, ledger);
    cancelled.tasks.push(verification(run, { review: [], saw, part: 1 }, 'cancelled'));
    expect(await cancelled.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 1 });
    expect(cancelled.intents).toEqual([intentOf(run, { review: [], saw, part: 2 })]);
    // A verification that is still open makes the step wait, whatever work the ledger has.
    const open = stage(run, ledger);
    open.tasks.push(verification(run, { review: [], saw, part: 1 }, 'queued'));
    expect(await open.round()).toEqual({ open: true, wakeAt: wakeOf(AT), admitted: 0 });
  });

  test('each investigation gets one independent branch, at most two in a run, and only when a slot and the limits of the run admit it', async () => {
    const run = await harness().newRun();
    const evidence = new Ledger(planOf(Q_TOLL), run.id);
    evidence.add(COMPETING);
    const ledger = evidence.ledger;
    const GROUP = 'group:contradiction-1';
    const THIRD = `claim:${statement(THIRD_TOLL)}`;
    const investigations: Investigation[] = [
      { kind: 'contradiction', key: GROUP, questionId: 'q_toll', claims: [TOLL, LOWER_TOLL] },
      { kind: 'correctness', key: TOLL_KEY, questionId: 'q_toll', claims: [TOLL] },
      { kind: 'correctness', key: THIRD, questionId: 'q_toll', claims: [THIRD_TOLL] },
    ];
    const stated = verification(run, { review: [], saw: verificationFingerprint(ledger), part: 1 }, 'succeeded', { result: { accepted: 3, investigations } });
    const branchIntent = (input: BranchInput): TaskIntent => ({ runId: run.id, taskType: 'research.branch', taskKey: jobTaskKey('research.branch', run.id, input, 1), attempt: 1, input: { ...input } });

    const both = stage(run, ledger);
    both.tasks.push(stated);
    // The contradiction gets a search for each competing answer. The claim gets a search for itself and for its question.
    expect(await both.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 2 });
    expect(both.intents).toEqual([branchIntent(investigationBranch('contradiction', GROUP, [TOLL, LOWER_TOLL])), branchIntent(investigationBranch('correctness', TOLL_KEY, [TOLL]))]);

    // No free slot of concurrency: the investigations wait.
    const busy = stage(run, ledger);
    busy.tasks.push(stated);
    expect(await busy.round({ slot: false })).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    // A limit of the run refuses the branches: the run goes without them, and the refusal changes no stop reason.
    const refused = stage(run, ledger);
    refused.tasks.push(stated);
    expect(await refused.round({ admitted: false })).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    expect([busy.intents, refused.intents]).toEqual([[], []]);

    // A key gets one branch in the run.
    const known = stage(run, ledger);
    known.tasks.push(stated, record(run, { taskType: 'research.branch', taskKey: 'branch:known', state: 'succeeded', input: storedInput(investigationBranch('contradiction', GROUP, [TOLL, LOWER_TOLL])), result: {} }));
    expect(await known.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 1 });
    expect(known.intents).toEqual([branchIntent(investigationBranch('correctness', TOLL_KEY, [TOLL]))]);
    const limit = stage(run, ledger);
    limit.tasks.push(
      stated,
      record(run, { taskType: 'research.branch', taskKey: 'branch:first', state: 'running', input: storedInput(investigationBranch('contradiction', GROUP, [TOLL, LOWER_TOLL])) }),
      record(run, { taskType: 'research.branch', taskKey: 'branch:second', state: 'cancelled', input: storedInput(investigationBranch('correctness', TOLL_KEY, [TOLL])), startedAt: ISO_AT }),
    );
    expect(await limit.round()).toEqual({ open: false, wakeAt: CUTOFF, admitted: 0 });
    expect(MAX_INVESTIGATIONS_PER_RUN).toBe(2);
  });
});

describe('the research loop with the verification (spec.md §4.3, §4.5)', () => {
  const digestOf = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 12);

  test('a run screens its pivotal claim, acts on a screening that asks for more retrieval with one independent investigation, verifies the source of that investigation, and then stops', async () => {
    const NOTE_URL = 'https://www.independent-research.example.edu/notes/toll-2026';
    const NOTE_TITLE = 'Analyst note on the toll';
    const NOTE_SNIPPET = `An independent check of the district page confirms the figure: ${TOLL_QUOTE}.`;
    const fixtures: FixtureSetInput = {
      version: 1,
      name: 'toll-flow',
      documents: [{ id: 'analyst-note', url: NOTE_URL, title: NOTE_TITLE, keywords: ['golden', 'gate', 'bridge', 'toll'], snippet: NOTE_SNIPPET, content: NOTE_SNIPPET }],
      cases: [
        {
          id: 'toll-flow',
          kind: 'answerable',
          question: QUESTION,
          plan: { ...planOf(Q_TOLL), branches: [{ id: 'b-toll', objective: 'Find the toll.', requiredQuestionIds: ['q_toll'], queries: ['Golden Gate Bridge toll'] }] },
          analyses: [],
          claims: [{ text: TOLL, quote: TOLL_QUOTE, document: 'analyst-note' }],
          classifications: [],
          judgments: [],
          scores: [],
        },
      ],
    };
    // The passage of the note states the figure in other words, so no rule in code relates it to the claim. The decision provider judges it.
    const scripted = decisions({
      source: () => sourceOf(relevant(), binary('no', 0.9)),
      pair: ({ claim, passage }) => (passage.includes(TOLL_QUOTE) && !contains(passage, claim) ? relationOf('supports', 0.9) : rulePair({ claim, passage })),
      answer: () => ({ relevance: binary('yes', 0.98), correctness: binary('no', 0.91) }),
    });
    const h = harness({ decisions: scripted.decisions, fixtures });
    const run = await h.newRun();
    await h.plan(run.id, planOf(Q_TOLL));
    await h.record(run.id, TOLL_CASE);
    const loop = createResearchLoop({ verify: true, maxAttempts: 2 });
    const workers = scriptedRetrieval(h.providers, [resultOf(NOTE_URL, NOTE_TITLE, NOTE_SNIPPET)]);
    const tasks = async (): Promise<StoredTask[]> => h.store.tasks.list(run.id, { limit: 1_000 });
    const byKey = async (taskKey: string): Promise<StoredTask | undefined> => (await tasks()).find((task) => task.taskKey === taskKey);
    /** Performs the open tasks that `which` selects, in the order of their admission. */
    const perform = async (which: (task: StoredTask) => boolean): Promise<StoredTask[]> => {
      const open = await tasksOf(h, run.id, (task) => OPEN.includes(task.state) && which(task));
      for (const task of open) {
        const outcome = await h.perform(run, task, workers);
        if (!outcome.ok) throw new Error(`The task "${task.taskKey}" failed: ${JSON.stringify(outcome.error)}`);
      }
      return open;
    };
    const end = Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs;
    // A quick run researches for 15 seconds. A verification ends at its budget or at the end of the research, whichever comes first.
    const budget = Math.min(VERIFICATION_BUDGET_MS, end - AT);
    expect(budget).toBe(VERIFICATION_BUDGET_MS);
    const wait = (ms: number): RoundDecision => ({ action: 'wait', deadlineAt: new Date(AT + ms).toISOString() });
    const key = `claim:${statement(TOLL)}`;

    // 1. The claim of the toll is pivotal, and no screening states it. The last step admits one verification for it.
    expect(await h.round(loop, run.id)).toEqual(wait(budget));
    const [screening] = await perform(isVerificationTask);
    expect(await byKey(screening!.taskKey)).toMatchObject({
      state: 'succeeded',
      input: { verification: { review: [], part: 1 }, untilMs: AT + budget },
      result: { screened: 1, escalated: 0, investigations: [{ kind: 'correctness', key, questionId: 'q_toll', claims: [TOLL] }], accepted: 1 },
    });

    // 2. The screening asks for more retrieval: the step admits one independent investigation of the claim. The ledger changed, so it admits a verification too.
    expect(await h.round(loop, run.id)).toEqual(wait(budget));
    const admitted = await tasksOf(h, run.id, (task) => OPEN.includes(task.state));
    expect(admitted.map(({ taskType, input }) => [taskType, 'verification' in (input ?? {})])).toEqual([
      ['research.branch', false],
      ['research.plan', true],
    ]);
    expect(admitted[0]?.input).toEqual({
      branchId: `adversarial-${digestOf(key)}`,
      objective: `Find an independent source that confirms or refutes the claim "${TOLL}" for the question "${Q_TOLL[1]}".`,
      queries: [TOLL, Q_TOLL[1]],
      queryPurposes: ['independent', 'independent'],
      requiredQuestionIds: ['q_toll'],
      critical: true,
      adversarial: true,
      investigation: key,
      round: 1,
    });

    // 3. The second verification finds no work that is still open. The investigation is open, so the research waits for it.
    const [second] = await perform(isVerificationTask);
    expect(await byKey(second!.taskKey)).toMatchObject({ state: 'succeeded', result: { pairs: 0, screened: 0, investigations: [], accepted: 0 } });
    expect(await h.round(loop, run.id)).toEqual(wait(end - AT));

    // 4. The investigation finds an independent source. A branch of an investigation sends each of its sources to the verification.
    const [investigation] = await perform((task) => task.taskType === 'research.branch');
    const searched = await byKey(investigation!.taskKey);
    const flaggedSource = (searched?.result?.review as ReviewFlag[] | undefined)?.[0]?.source;
    expect(searched).toMatchObject({ state: 'succeeded', result: { review: [{ questions: ['q_toll'] }] } });
    expect(flaggedSource).toMatch(/^src_[0-9a-f]{24}$/);

    // 5. The step admits a verification for that source. It judges the passage of the new source against the claim, and the provider supports it.
    expect(await h.round(loop, run.id)).toEqual(wait(budget));
    const [third] = await perform(isVerificationTask);
    expect(await byKey(third!.taskKey)).toMatchObject({
      state: 'succeeded',
      input: { verification: { review: [{ source: flaggedSource, questions: ['q_toll'] }], part: 3 } },
      result: { pairs: 1, sent: 1, verdicts: 1, screened: 0, investigations: [], accepted: 1 },
    });

    // 6. The ledger changed: one more verification. It finds nothing, so no work is open and the research stops.
    expect(await h.round(loop, run.id)).toEqual(wait(budget));
    const [fourth] = await perform(isVerificationTask);
    expect(await byKey(fourth!.taskKey)).toMatchObject({ state: 'succeeded', result: { pairs: 0, screened: 0, accepted: 0 } });
    expect(await h.round(loop, run.id)).toEqual({ action: 'again' });
    expect((await h.service.loadRun(run.id)).run).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
    expect(await tasksOf(h, run.id, (task) => OPEN.includes(task.state))).toEqual([]);

    // 7. The next round freezes the dossier.
    expect(await h.round(loop, run.id)).toEqual({ action: 'again' });
    const ledger = (await h.service.loadRun(run.id)).ledger;
    expect(ledger?.dossier?.verdicts.map((verdict) => verdict.kind)).toEqual(['answer', 'relation']);
    // The run made four verification tasks and one investigation.
    const all = await tasks();
    const verifications = all.filter(isVerificationTask);
    expect([verifications.length, verifications.map(({ state }) => state), all.filter((task) => task.taskType === 'research.branch').map(({ input }) => input?.investigation)]).toEqual([
      4,
      ['succeeded', 'succeeded', 'succeeded', 'succeeded'],
      [key],
    ]);
    // The investigation found a second independent source for the claim. Its passage supports the claim, so the claim has two independent sources.
    expect(ledger?.claims.map(({ text, status, evidenceIds, independentCorroboration }) => [text, status, evidenceIds.length, independentCorroboration])).toEqual([[TOLL, 'supported', 2, 2]]);
    // No new screening states the claim, so the unresolved list keeps the verdict of the screening.
    expect(ledger?.unresolved.map(({ description }) => description)).toEqual([`The evidence does not prove a main finding: "${TOLL}"`]);
    expect(scripted.calls.claims).toEqual([1]);
    expect(scripted.calls.answers).toEqual([{ question: Q_TOLL[1], answer: TOLL, evidence: TOLL }]);
    expect(scripted.calls.sources.length).toBeGreaterThan(0);
  });
});
