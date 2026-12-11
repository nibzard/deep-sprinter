import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { CancelledTask, FailedTask, type TaskContext } from 'absurd-sdk';
import {
  PASSAGE_TEXT_CHARS,
  coverageState,
  excerptOccurs,
  hasUnstorableText,
  searchTermsOf,
  selectPassages,
  storableText,
  unstorableTextPath,
  type AcceptedCounts,
  type CandidateClaimInput,
  type EvidenceLedger,
  type EvidenceRejection,
  type PassageInput,
  type SourceCapture,
  type SourceSnapshot,
} from '../research/evidence/index';
import { buildReportArtifact, frameFromDossier, type ReportArtifact, type ReportChunk } from '../research/reports/index';
import {
  cappedPlan,
  dispatchablePlan,
  finalizationDeadlineOf,
  intakeOf,
  isSearchableText,
  planDefect,
  researchTimeWindow,
  synthesisDeadlineOf,
  timeInResearchWindow,
  tuningOf,
  type CalibrationSettings,
  type QueryPurpose,
  type ResearchRun,
  type RunPolicy,
} from '../research/runs/index';
import {
  contradictsByRule,
  PROVIDER_LIMITS,
  createSourceSnapshot,
  dependenceByScreen,
  excerptSnapshotOf,
  isNamedPage,
  isStorableContent,
  normalizeQuery,
  ProviderError,
  selectReportWriter,
  startOf,
  writeReport,
  type CallContext,
  type DependenceJudgment,
  type ExtractionResult,
  type PlanOptions,
  type PageReader,
  type PlanResult,
  type ReportWriter,
  type ReportWriters,
  type ResearchModel,
  type RetrievalAttempt,
  type RetrievalOutcome,
  type RetrievalPolicy,
  type RetrievalPurpose,
  type RetrievedResult,
  type SourceJudgment,
  type WriterCallBudgets,
} from '../providers/index';
import {
  LATE_DELIVERY,
  ServiceError,
  SUPERSEDED_DRAFT,
  type ResearchOperations,
  type RunEventPayload,
  type StoredTask,
  type TaskOutcome,
  type TaskState,
} from '../service/index';
import type { GenerationModel } from '../providers/generation/index';
import type { JobTaskType } from './keys';
import { classifyIntake, rateGapBatch, type WorkerDecisions } from './decisions';
import { checkClaims, claimPassSummary, type CheckedDraft, type ClaimPassWork } from './report-verification';
import { isVerificationTask, verifyEvidence, type ReviewFlag } from './verification';
import { Lease } from './lease';
import type { TaskParameters } from './pools';
import { describeError, type WorkerLog, type WorkerSettings } from './settings';

/** The calibration that admission sealed into the configuration of a run. It selects the decision provider of the run. */
export type RunCalibration = Pick<ResearchRun['configuration'], 'calibration'>;

/** The decision provider of the process for the calibration that the configuration of a run seals (T109). */
export type DecisionsFor = (configuration: RunCalibration) => WorkerDecisions;

/**
 * The providers of a worker process: one retrieval policy, one research model, the decision provider and the report
 * writers.
 */
export interface WorkerProviders {
  readonly mode: 'fixture' | 'live';
  /** The label of the fixture mode. `null` in the live mode. */
  readonly label: string | null;
  /**
   * The retrieval policy (spec.md §4.4). It selects the search adapter of a query, bounds the new attempts after a
   * failure and gives the results of each answer without their repetitions. The provider of each result is in the
   * result.
   */
  readonly retrieval: RetrievalPolicy;
  /**
   * The reader of public pages (spec.md §4.4). A branch reads a page in full when a judgment of the decision provider
   * states that the page helps to answer the question. `undefined` when the process has no reader: each source then
   * gives its search excerpt only.
   */
  readonly pages?: PageReader;
  readonly research: ResearchModel;
  /**
   * The decisions of the process for a run of the calibration of its policy (`writerPolicy`): the fixture decision
   * provider in the fixture mode, and the decision provider Jev with its fallback in the live mode. The loop of the
   * coordinator reads it to know what the process can do. The job adapter gives a task of a run of another calibration
   * the provider of that calibration (`decisionsFor`). A process without a decision provider has none, and the rules
   * supply each value.
   */
  readonly decisions?: WorkerDecisions;
  /**
   * The decision provider for the calibration that the configuration of a run seals (T109). Admission seals the
   * calibration, and a run of another calibration than the policy of the process gets the provider of that
   * calibration. The adapter of the provider validates the calibration.
   */
  readonly decisionsFor?: DecisionsFor;
  /**
   * The research model as the second judge (spec.md §4.5): it checks a contradiction of a critical numerical claim,
   * and it makes the check that the screening of a pivotal claim escalates. It is the research model of the process
   * when that model answers constrained JSON.
   */
  readonly judge?: GenerationModel;
  /**
   * The report writers of the process (spec.md §5.3), or `null` when the process has no text model: the fixture mode
   * without `textModels`. The job then writes the fallback report of the report domain.
   */
  readonly writers: ReportWriters | null;
  /**
   * The policy of the deployment that made the writers. The service of the process makes the configuration of its runs
   * with it, so that the writer that a run selects is a writer of this process.
   */
  readonly writerPolicy: RunPolicy;
}

const ENDED: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];
/** The errors of the service for which a new attempt can succeed. */
const RETRYABLE_SERVICE_CODES: ReadonlySet<string> = new Set(['unavailable', 'conflict']);
/** The extraction of a branch that has no passage to read. */
const NO_CLAIMS: ExtractionResult = { claims: [] };
/** The analysis of a branch that asks for no follow-up. */
const NO_ANALYSIS = { followUpQueries: [], notes: '' };
/** The notes of a branch task that ended with the outcome `budget`. */
const BUDGET_NOTES = 'The budget of the run refused more research.';
const NO_COUNTS: AcceptedCounts = Object.freeze({ sources: 0, passages: 0, candidates: 0 });

/**
 * The search calls of one branch task that run at the same time (spec.md §4.3: "Prefer a bounded async pool within a
 * durable task for cheap calls"). The prompt of the plan asks for at most 4 queries in a branch, so the queries of a
 * branch start together. The pool of the process bounds the branch tasks that run at the same time.
 */
export const BRANCH_SEARCH_CONCURRENCY = 4;
/**
 * The pages that a branch reads in full: at the most `PAGE_READS_PER_QUERY` pages for one search, and at the most
 * `PAGE_READS_PER_BRANCH` pages for one branch. The rank of a branch puts a primary source first, and the primary
 * sources of many subjects are files that the reader does not read, or pages that refuse a client that is not a
 * browser. Thus a read that gives no page gives the place of its result to the next result of the search: a search
 * starts at the most `PAGE_STARTS_PER_QUERY` reads, and a branch at the most `PAGE_STARTS_PER_BRANCH` reads. Each read
 * is a request to a site that the research does not own. The decisions of Jev of 2026-12-10 found 40 % of the results
 * of a search relevant with certainty, thus a search rarely has more pages than its limit.
 */
export const PAGE_READS_PER_QUERY = 3;
export const PAGE_READS_PER_BRANCH = 8;
export const PAGE_STARTS_PER_QUERY = 6;
export const PAGE_STARTS_PER_BRANCH = 16;
/**
 * The longest time that a branch waits for the pages that its searches selected. The count starts when the last search
 * of the branch ends. Each read starts when the judgments of its search are in, thus most pages are in when the count
 * starts. A page that needs more time stays an excerpt.
 */
export const PAGE_WAIT_MS = 1_500;
/**
 * The time before the end of the research of the run in which a branch does not wait for its pages. The batch of the
 * task and its extraction need that time: an extraction took 0.9 to 1.6 seconds in the runs of 2026-12-10. A branch
 * of a Fast run that starts after the second plan of the run has about three seconds for its pages, its batch, its
 * extraction and its analysis.
 */
const PAGE_RESERVE_MS = 2_000;
/** The supported claims of the run that a branch compares with each of its passages to find a candidate contradiction. */
const COMPARED_CLAIMS = 200;
/** The time window of one batch of the events `report.delta` (spec.md §8.2: batches of 50 to 150 ms). */
const REPORT_DELTA_BATCH_MS = 100;
/** The largest number of code points of the text of one batch of `report.delta`. */
const REPORT_DELTA_BATCH_CHARS = 16_000;
/** The time that the run needs after a call of the writer for a repair, to check and to store the report before its wall clock ends. */
const REPAIR_MARGIN_MS = 2_000;

/** The identifier of the branch of the speculative search of a run (spec.md §4.2). */
export const SPECULATIVE_BRANCH_ID = 'speculative';
/** The adapter and the operation that state the capture of a page that a branch read in full. */
const PAGE_SITE = { provider: 'direct', operation: 'extract' } as const;

/** `true` when each text of a source snapshot can go to the store as it is. The ledger refuses the other snapshots. */
function storableSnapshot(snapshot: SourceSnapshot): boolean {
  return Object.values(snapshot).every((value) => !hasUnstorableText(value));
}

/**
 * The text of the passage of one source: the start of its captured content, with at most `PASSAGE_TEXT_CHARS` code
 * points. A search answer states the excerpts of a page as one text, and most of these texts are longer than the
 * ledger accepts for a passage. One source gives one passage, so a model reads the start of the page. The capture
 * keeps the complete text.
 */
function passageTextOf(content: string): string {
  return startOf(content, PASSAGE_TEXT_CHARS);
}

/**
 * `true` when a request of a model can read the capture, because the ledger and the store accept it: the ledger
 * accepts each text of its snapshot, and the store can keep its content. Such a capture gives the start of its
 * content to a hosted model as the passage of the source. The other captures give no passage.
 */
function readableCapture(capture: SourceCapture): boolean {
  return storableSnapshot(capture.snapshot) && !hasUnstorableText(capture.content) && isStorableContent(capture.content);
}

export interface JobWork {
  readonly run: ResearchRun;
  readonly task: StoredTask;
  /** The operations of the service. The job adapter calls no other part of the application. */
  readonly operations: ResearchOperations;
  readonly providers: WorkerProviders;
  /** Gives the context of a provider call: the run, the task, a trace, a reservation and a deadline. */
  readonly call: () => CallContext;
  /** The clock of the process, in UTC milliseconds. */
  readonly now: () => number;
}

type Job = (work: JobWork) => Promise<Readonly<Record<string, unknown>>>;

/**
 * What a branch task investigates: the branch, its objective, its queries, the purpose of each query and the round
 * of the search. The speculative search of a run is a branch task with `speculative`. The coordinator of the run
 * states the input, and the key of the task is the digest of the input without the number of the attempt.
 */
export interface BranchInput {
  branchId: string;
  objective: string;
  queries: string[];
  /** `queryPurposes[i]` is the purpose of `queries[i]`. A task that states no purpose asks for `broad` queries. */
  queryPurposes?: readonly QueryPurpose[];
  /** The required questions that this branch can investigate. */
  requiredQuestionIds?: readonly string[];
  gap?: string;
  /** Fast retrieval for a focused gap check under a short deadline. */
  searchMode?: 'fast';
  /**
   * `true` when the branch covers a material part of the question: the retrieval policy then hedges a search that
   * stays without an answer (spec.md §4.4: "selectively hedge tail latency and critical gaps").
   */
  critical?: boolean;
  round: number;
  /** `true` for the speculative search of the run. It makes no analysis, so it states no follow-up query. */
  speculative?: boolean;
  /**
   * `true` for an independent investigation of a competing answer or of a high-impact claim (spec.md §4.3). Each
   * source of the branch goes to the verification.
   */
  adversarial?: boolean;
  /** The key of the investigation that the branch serves (`Investigation.key`). The run admits one branch for it. */
  investigation?: string;
}

interface PlannedQuery {
  readonly query: string;
  readonly purpose: RetrievalPurpose;
}

/** The evidence of one query of a branch: what the search found and what the ledger accepted. */
interface QueryEvidence {
  readonly index: number;
  readonly sources: SourceCapture[];
  readonly passages: PassageInput[];
  readonly recorded: { readonly accepted: AcceptedCounts; readonly rejected: readonly EvidenceRejection[] };
}

/** A query of the branch that gave no evidence, with the error of its search or of its record. */
interface FailedQuery {
  readonly query: string;
  readonly error: Readonly<Record<string, unknown>>;
}

function branchInputOf(task: StoredTask): BranchInput {
  const input = task.input;
  const branchId = input?.branchId;
  const objective = input?.objective;
  const queries = input?.queries;
  if (typeof branchId !== 'string' || typeof objective !== 'string' || !Array.isArray(queries) || queries.some((query) => typeof query !== 'string')) {
    throw new ServiceError('conflict', `The input of the branch task "${task.taskKey}" of run "${task.runId}" has no branch, no objective or no queries.`);
  }
  const purposes = input?.queryPurposes;
  const stated = Array.isArray(purposes) ? purposes : [];
  const questions = input?.requiredQuestionIds;
  return {
    branchId,
    objective,
    queries: queries as string[],
    // A purpose that is not one of the four purposes is no purpose: the query is `broad`.
    queryPurposes: (queries as string[]).map((_, index) => (isPurpose(stated[index]) ? stated[index] : 'broad')),
    ...(Array.isArray(questions) ? { requiredQuestionIds: questions.filter((id): id is string => typeof id === 'string') } : {}),
    ...(typeof input?.gap === 'string' && isSearchableText(input.gap) ? { gap: input.gap } : {}),
    ...(input?.searchMode === 'fast' ? { searchMode: 'fast' } : {}),
    ...(input?.critical === true ? { critical: true } : {}),
    round: typeof input?.round === 'number' ? input.round : 1,
    ...(input?.speculative === true ? { speculative: true } : {}),
    ...(input?.adversarial === true ? { adversarial: true } : {}),
    ...(typeof input?.investigation === 'string' && input.investigation !== '' ? { investigation: input.investigation } : {}),
  };
}

function isPurpose(value: unknown): value is QueryPurpose {
  return value === 'broad' || value === 'semantic' || value === 'niche' || value === 'independent';
}

/**
 * The queries of a branch task without their repetitions, each with its purpose. Two queries are the same when their
 * normalized form is the same (spec.md §4.4).
 */
function plannedQueries(input: BranchInput, purposes: readonly QueryPurpose[]): PlannedQuery[] {
  const seen = new Set<string>();
  const planned: PlannedQuery[] = [];
  input.queries.forEach((query, index) => {
    const normalized = normalizeQuery(query);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    planned.push({ query, purpose: purposes[index] ?? 'broad' });
  });
  return planned;
}

/** The captures with one capture for each identifier of a source. The first capture of a source stays. */
function uniqueSources(captures: readonly SourceCapture[]): SourceCapture[] {
  const seen = new Set<string>();
  return captures.filter(({ snapshot }) => {
    if (seen.has(snapshot.id)) return false;
    seen.add(snapshot.id);
    return true;
  });
}

function versionOf(task: StoredTask): number {
  const version = task.input?.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ServiceError('conflict', `The input of the task "${task.taskKey}" of run "${task.runId}" has no version of the report.`);
  }
  return version;
}

/** The results of the first search of a run that the task of the plan reads, and the most code points of a title and of a text of one result. */
const PLAN_RESULTS = 10;
const PLAN_RESULT_TITLE_CHARS = 200;
const PLAN_RESULT_TEXT_CHARS = 300;
/** The time between two reads of the ledger while the task of the plan waits for the results of the first search. */
const PLAN_EVIDENCE_POLL_MS = 100;

/**
 * The results of the first search of the run that the task of the plan reads (spec.md §4.2): the title, the link and
 * the start of the text of the first `PLAN_RESULTS` sources of the ledger, in the order in which the search found
 * them. A source with no title or with no passage stays out.
 */
function planResultsOf(ledger: EvidenceLedger | null): PlanResult[] {
  const results: PlanResult[] = [];
  for (const source of ledger?.sources ?? []) {
    const title = source.title.trim();
    const text = ledger?.passages.find((passage) => passage.sourceId === source.id)?.text.trim();
    if (title === '' || text === undefined || text === '') continue;
    results.push({
      title: [...title].slice(0, PLAN_RESULT_TITLE_CHARS).join(''),
      url: source.url,
      snippet: [...text].slice(0, PLAN_RESULT_TEXT_CHARS).join(''),
    });
    if (results.length === PLAN_RESULTS) break;
  }
  return results;
}

/** What the task of the plan has when its wait for the first search ends. `stopped` is `true` when the research of the run stopped during the wait. */
interface FirstSearch {
  readonly results: PlanResult[];
  readonly stopped: boolean;
}
const LATE_NONE: FirstSearch = { results: [], stopped: false };
/** The result of a task of the plan whose research stopped while the task waited for the results of the first search. */
const LATE_PLAN = Object.freeze({ outcome: 'late', branchIds: [], requiredQuestions: 0, assumptions: 0, changed: false });

/**
 * The results of the first search of the run for the task of the plan, after at most `waitMs`. The speculative search
 * of the run starts with the task of the plan, and it records its sources when its search ends, before its extraction.
 * The task reads the ledger until the sources are there. A wait of 0 reads the ledger once. The wait ends when the
 * research of the run stops, and the plan is then late (spec.md §4.6).
 */
async function firstSearchResultsOf(work: JobWork, waitMs: number): Promise<FirstSearch> {
  const startedAt = work.now();
  for (let polls = 0; ; polls += 1) {
    const { run, ledger } = await work.operations.loadRun(work.run.id);
    const results = planResultsOf(ledger);
    if (results.length > 0 || run.status !== 'researching') return { results, stopped: run.status !== 'researching' };
    const elapsed = work.now() - startedAt;
    // A clock that does not move, as the clock of a test, ends the wait after the polls that the interval allows.
    if (elapsed >= waitMs || polls * PLAN_EVIDENCE_POLL_MS >= waitMs) return LATE_NONE;
    await sleep(Math.min(PLAN_EVIDENCE_POLL_MS, waitMs - elapsed));
  }
}

/**
 * The plan of the run. The job states the plan in the form that the coordinator dispatches: each query fits a search
 * request and has its purpose. The result has the identifiers of the branches, so that a reader of the task sees what
 * it did.
 *
 * The plan reads the results of the first search of the run that the ledger holds when its wait ends (spec.md §4.2).
 * The plan can then use the usual spelling or the usual name of the subject of the question. A plan that read the
 * results is model output that retrieved text can change, so each of its queries passes the first rule of a follow-up
 * query.
 */
const planJob: Job = async (work) => {
  const { run, task, operations, providers, call } = work;
  if (isVerificationTask(task)) return verifyEvidence(work);
  if (Array.isArray(task.input?.gapBatch)) return rateGapBatch(work);
  // The task of the plan asks for at most the branches of the tuning values of the run. The coordinator keeps at least
  // the initial branches of the intake, because Deep opens one branch for each query of a branch of the plan.
  const { planMaxBranches, planEvidenceWaitMs } = tuningOf(run);
  // The classification of the question reads the question only, so it needs no result of the first search.
  const [first, classification] = await Promise.all([
    firstSearchResultsOf(work, planEvidenceWaitMs),
    classifyIntake(run.request.topic, providers.decisions, call()),
  ]);
  // The research stopped during the wait, for example because a client asked for the report. The plan makes no call.
  if (first.stopped) return LATE_PLAN;
  const results = first.results;
  const intake = run.configuration.intake ?? intakeOf(run, classification);
  const options: PlanOptions = { maxBranches: planMaxBranches, ...(results.length === 0 ? {} : { results }) };
  const stated = await providers.research.plan(run.request.topic, call(), run.createdAt, options);
  const plan = dispatchablePlan(cappedPlan(stated, Math.max(planMaxBranches, intake.initialBranches)), results.length > 0);
  // The research model bounds no count. A plan with no required question, no branch or a branch without a query
  // cannot guide the research, and a new attempt gives another plan only by chance: it stays out of the ledger, and
  // the coordinator makes the deterministic plan. The class of the question sets the number of branches that the plan
  // keeps: a question of a high complexity keeps more branches (spec.md §2.4, §4.2).
  const defect = planDefect(plan);
  if (defect !== null) throw new ServiceError('invalid_plan', `The plan cannot guide the research. The defect is at "${defect}".`, { path: defect });
  const { changed } = await operations.setPlan(run.id, { plan, classification });
  return {
    branchIds: plan.branches.map((branch) => branch.id),
    requiredQuestions: plan.requiredQuestions.length,
    assumptions: plan.assumptions?.length ?? 0,
    changed,
  };
};

/**
 * One result of a search that the branch keeps: the capture of the source and the passage of its snippet. `result`
 * makes a new statement of the capture with the independence group that a judgment of dependence states.
 */
interface Found {
  readonly capture: SourceCapture;
  readonly result: RetrievedResult;
  /** `true` when the snippet of the result is at another link too (spec.md §4.4). */
  readonly repeated: boolean;
  /** The capture of the full content of the page, when the branch read it. It takes the place of the excerpt. */
  full?: SourceCapture;
}

/**
 * The captures and the passages of the results of one search, in the order of the answer of the policy. The batch of a
 * query has the capture and one passage of each result that the search found. The keys of the passages count from the
 * start of the batch: the batch is the unit that a key names, and each query has its own batch.
 */
function foundOf(outcome: RetrievalOutcome, runId: string): Found[] {
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const result of outcome.results) {
    const snapshot = excerptSnapshotOf(
      result,
      { runId, retrievedAt: result.retrievedAt, provider: result.provider, ...(result.independenceGroup === undefined ? {} : { independenceGroup: result.independenceGroup }) },
      { provider: result.provider, operation: 'search' },
    );
    // The evidence ledger keeps a source once for its identifier. The policy removed the repetitions of one answer,
    // and two results of one answer can name a source that is in the batch.
    if (seen.has(snapshot.id)) continue;
    seen.add(snapshot.id);
    found.push({ capture: { snapshot, content: result.snippet }, result, repeated: result.repeated });
  }
  return found;
}

/**
 * The rank of a source of a branch (spec.md §4.4, §4.5). A repetition comes last. In each group, a source with the
 * judgment of a primary source comes before a source without that judgment. Two sources with the same judgment keep
 * the order of their provider.
 */
function rankOf(sourceId: string, repeated: ReadonlySet<string>, judged: ReadonlyMap<string, SourceJudgment>): number {
  return (repeated.has(sourceId) ? 2 : 0) + (judged.get(sourceId)?.primarySource.decision.label === 'yes' ? 0 : 1);
}

/**
 * One branch: a search for each query, the claims of the sources, and the analysis of the branch (spec.md §4.3, §4.4).
 *
 * The searches of the branch run in a pool. The evidence of a query goes to the ledger when that query ends, before
 * the other queries end. An error or a timeout of one query does not discard the results of the other queries: the
 * result of the task names the queries that failed. When each query fails, the task fails with the first error.
 *
 * The result of the task states what became of the evidence that its searches found (`reading`): the passages of the
 * task, the passages that no model can read, the passages that the extraction read, and the claims that the extraction
 * stated and kept. A task that ends before its extraction states no `reading`.
 *
 * The job records the evidence in batches. A query records the batch `<task key>:q<number>` when that query ends.
 * After the extraction, the job records the batch with the key of the task: each source of the task with one passage,
 * and the candidate claims with the passages that they cite. That batch is the evidence of the task, and it is the
 * mark that the task recorded all its evidence. A second delivery of the task makes no call when the ledger has the
 * mark. The ledger keeps a value that another batch stated once more, so nothing is stored twice.
 *
 * Before a query records its sources, a judgment of dependence states one independence group for the sources of its
 * answer that depend on each other, such as a syndicated copy or a derivative report (spec.md §4.5). The adapters of
 * the search providers state no group. A process without the judgment records the sources as the adapters state them.
 *
 * The decision provider judges the relevance of each result of a search. When the process has a reader of pages, a
 * branch reads in full the pages of the results that are relevant with certainty (spec.md §4.4). Each read starts when
 * the judgments of its search are in, and the branch waits for the pages before its extraction. A read that gives no
 * page gives the place of its result to the next result of its search. The batch of the task states each page in the
 * place of the excerpt of its result, with the passages that `selectPassages` chooses. The excerpts stay in the batches
 * of the queries. A result whose read gave no page in time keeps its excerpt.
 *
 * A task that ends after the research of its run stopped (spec.md §4.6: "late results logged for diagnostics only")
 * succeeds with the outcome `late`. The task record keeps what the task did, and the dossier does not change.
 */
const branchJob: Job = async ({ run, task, operations, providers, call, now }) => {
  const input = branchInputOf(task);
  const timeWindow = providers.mode === 'live' ? researchTimeWindow(run.request.topic, run.createdAt) : undefined;
  const queries = plannedQueries(input, input.queryPurposes ?? []);
  // The texts of the research of the branch. They give the terms that choose the passages of a page, and each read states
  // them for a document that is longer than the content that a capture keeps.
  const texts = [run.request.topic, input.objective, ...(input.gap === undefined ? [] : [input.gap]), ...input.queries];
  // A delivery that comes after a crash reads the mark of the first delivery before it makes a call.
  const { ledger } = await operations.loadRun(run.id);
  if (run.status !== 'researching' || ledger?.dossier != null) return { round: input.round, sources: 0, outcome: 'late', accepted: NO_COUNTS, rejected: [], followUpQueries: [], notes: '', skipped: 0, duplicates: 0, refusedByBudget: 0, retrieval: [], failedQueries: [] };
  if (ledger?.batchIds.includes(task.taskKey)) {
    return {
      round: input.round,
      sources: 0,
      outcome: 'duplicate',
      accepted: NO_COUNTS,
      rejected: [],
      followUpQueries: [],
      notes: '',
      skipped: 0,
      duplicates: 0,
      refusedByBudget: 0,
      retrieval: [],
      failedQueries: [],
    };
  }
  const found: QueryEvidence[] = [];
  /** The sources that the searches found, also when the ledger refused to record them. */
  const foundSources: SourceCapture[] = [];
  const failedQueries: FailedQuery[] = [];
  /** The error of each query that failed, at the index of the query. */
  const failures: (unknown | undefined)[] = [];
  let skipped = 0;
  let duplicates = 0;
  let refusedByBudget = 0;
  const retrieval: RetrievalAttempt[] = [];
  /** `true` when the ledger refused a batch because the dossier of the run is frozen. */
  let frozen = false;
  /** Each result of the searches of the branch. A result whose page the branch read in full holds the capture of that page. */
  const hits: Found[] = [];
  /** The reads of the pages of the branch that continue. */
  const pageReads: Promise<void>[] = [];
  /** The canonical links of the pages that the searches of the branch selected for a read. A branch reads a page one time. */
  const selectedPages = new Set<string>();
  /** The identifiers of the pages in full that the branch keeps. Two results can lead to one page, and the first result that gives it keeps it. */
  const keptPages = new Set<string>();
  /** The pages in full that the branch has, the reads that it started, and the reads that continue. */
  let branchPages = 0;
  let branchStarts = 0;
  let branchRunning = 0;
  /** Its abort ends the reads that continue: when the batch of the task takes no page after its wait, and when the task ends. */
  const pageStop = new AbortController();
  /** The identifier of the excerpt of each page that the branch read in full, by the identifier of its capture. */
  const excerptOf = new Map<string, string>();
  /**
   * The identifier that names a source in the judgments and in the flags of the branch. A page that the branch read in
   * full has the judgments of its excerpt, because the decision provider judged the excerpt.
   */
  const sourceKey = (sourceId: string): string => excerptOf.get(sourceId) ?? sourceId;
  /** Ends the reads of the pages that continue, so that the task ends with no call in flight. */
  const endPageReads = async (): Promise<void> => {
    pageStop.abort();
    await Promise.all(pageReads);
  };

  /** The result of a task that ended after the research of its run stopped. It states what the task did until then. */
  const unfinished = (outcome: 'late' | 'budget', notes: string): Readonly<Record<string, unknown>> => ({
    round: input.round,
    sources: uniqueSources(foundSources).length,
    outcome,
    accepted: found.reduce((counts, item) => ({ sources: counts.sources + item.recorded.accepted.sources, passages: counts.passages + item.recorded.accepted.passages, candidates: 0 }), { ...NO_COUNTS }),
    rejected: found.flatMap((item) => item.recorded.rejected.map(({ path, code }: EvidenceRejection) => ({ path: `q${item.index}.${path}`, code }))),
    followUpQueries: [],
    notes,
    skipped,
    duplicates,
    refusedByBudget,
    retrieval,
    failedQueries,
  });
  const late = () => unfinished('late', 'The research of the run stopped before the task ended.');
  const budget = () => unfinished('budget', BUDGET_NOTES);

  /** The sources whose snippet is at another link too. They come last in the batch of the claims. */
  const repeated = new Set<string>();
  /** The judgment of the decision provider on each source of the branch, by the identifier of its snapshot. */
  const judged = new Map<string, SourceJudgment>();
  /** The sources that no request can read: the decision provider has no judgment on them, and that is no doubt. */
  const unreadable = new Set<string>();
  /** `true` when a request to the decision provider failed. A source of that request without a judgment is doubtful. */
  let judgeFailed = false;

  /**
   * Asks the decision provider for the relevance and the type of each readable source (spec.md §4.5), in batches that
   * one request admits. The job keeps each source. A call that fails gives no judgment, and a source without a
   * judgment keeps the order of its provider and goes to the verification.
   */
  const judgeSources = async (found: readonly Found[]): Promise<void> => {
    const judge = providers.decisions?.judgeSources?.bind(providers.decisions);
    if (judge === undefined) return;
    const pending = found.filter(({ capture }) => !judged.has(capture.snapshot.id) && !unreadable.has(capture.snapshot.id));
    for (const { capture } of pending) {
      if (!readableCapture(capture)) unreadable.add(capture.snapshot.id);
    }
    const readable = pending.filter(({ capture }) => !unreadable.has(capture.snapshot.id));
    for (let at = 0; at < readable.length; at += PROVIDER_LIMITS.sourcesPerJudgment) {
      const batch = readable.slice(at, at + PROVIDER_LIMITS.sourcesPerJudgment);
      const results = await judge(
        { question: run.request.topic, sources: batch.map(({ capture }) => ({ title: capture.snapshot.title, snippet: passageTextOf(capture.content) })) },
        call(),
      ).catch(() => undefined);
      if (results === undefined) {
        judgeFailed = true;
        continue;
      }
      batch.forEach((item, position) => {
        const result = results[position];
        if (result !== undefined) judged.set(item.capture.snapshot.id, result);
        else judgeFailed = true;
      });
    }
  };

  /** The sources in the rank of the branch. The sort is stable, so sources of the same rank keep their order. */
  const orderSources = (items: readonly SourceCapture[]): SourceCapture[] =>
    items.slice().sort((left, right) => rankOf(sourceKey(left.snapshot.id), repeated, judged) - rankOf(sourceKey(right.snapshot.id), repeated, judged));

  /**
   * The independence groups that a judgment of dependence stated for the sources of the branch, by the identifier of
   * the source. A source that another answer of the branch finds again keeps its group.
   */
  const groups = new Map<string, string>();
  /** The sources that got their group from a judgment of dependence. */
  const grouped = new Set<string>();
  /** The pairs of sources that went to the judgment of dependence, and the pairs that no one judged because a call failed or gave no result. */
  const dependence = { pairs: 0, unjudged: 0 };

  /**
   * States one independence group for the sources of one answer that depend on each other (spec.md §4.5: "syndicated
   * copies and derivative reporting are not independent corroboration"). The decision provider judges each pair of the
   * answer, but a copy, which the comparison of the texts decides (spec.md §5.2). A judgment of dependence that is
   * certain joins the pair, and each set of joined sources gets one group. A new source joins the group of a source
   * that has one.
   *
   * The ledger keeps the first statement of a source, so the group must be in the batch of the query that found the
   * source. A pair of two answers gets no judgment: a source that an earlier answer found without a group gets none
   * later. A call that fails states no group, and the sources count as they did without one. The result of the task
   * counts the pairs that no one judged, so that cause is not read as a set of independent sources.
   */
  const groupSources = async (items: readonly Found[]): Promise<void> => {
    const judge = providers.decisions?.judgeDependence?.bind(providers.decisions);
    if (judge === undefined) return;
    /** The title and the excerpt of a source, as the judgment of dependence reads them. */
    const textOf = (item: Found): { title: string; snippet: string } => ({ title: item.capture.snapshot.title, snippet: passageTextOf(item.capture.content) });
    /** The group that a source has before this answer: the group of its adapter, or the group of an earlier answer. */
    const knownOf = (item: Found): string | undefined => item.capture.snapshot.independenceGroup ?? groups.get(item.capture.snapshot.id);
    const parentOf = new Map<string, string>();
    const joined = new Set<string>();
    const rootOf = (id: string): string => {
      let root = id;
      while (parentOf.has(root)) root = parentOf.get(root)!;
      return root;
    };
    const join = (first: Found, second: Found): void => {
      const left = rootOf(first.capture.snapshot.id);
      const right = rootOf(second.capture.snapshot.id);
      if (left !== right) parentOf.set(right, left);
      joined.add(left).add(right);
    };
    const readable = items.filter((item) => readableCapture(item.capture));
    // The comparisons grow with the square of the number of sources, so an answer with many sources is judged in
    // blocks. A pair of two blocks gets no judgment.
    for (let at = 0; at < readable.length; at += PROVIDER_LIMITS.sourcesPerJudgment) {
      const block = readable.slice(at, at + PROVIDER_LIMITS.sourcesPerJudgment);
      const asked: { readonly first: number; readonly second: number }[] = [];
      for (let first = 0; first < block.length; first += 1) {
        for (let second = first + 1; second < block.length; second += 1) {
          const left = block[first]!;
          const right = block[second]!;
          // Two sources that each have a group keep their group.
          if (knownOf(left) !== undefined && knownOf(right) !== undefined) continue;
          // A copy needs no model: the comparison of the texts states that they are the same.
          if (dependenceByScreen(textOf(left), textOf(right)) === undefined) asked.push({ first, second });
          else join(left, right);
        }
      }
      const chunks: { readonly first: number; readonly second: number }[][] = [];
      for (let from = 0; from < asked.length; from += PROVIDER_LIMITS.pairsPerJudgment) {
        chunks.push(asked.slice(from, from + PROVIDER_LIMITS.pairsPerJudgment));
      }
      dependence.pairs += asked.length;
      // The requests of one answer start together, so an answer with many sources adds one round trip and not one a request.
      const answers = await Promise.all(chunks.map((pairs) => judge({ sources: block.map(textOf), pairs }, call()).then((results) => ({ pairs, results }), () => ({ pairs, results: [] }))));
      for (const answered of answers) {
        // A judgment joins a pair only when its label is `dependent` and it is certain at the threshold. A judgment
        // that no one made is uncertain, so it joins nothing.
        answered.pairs.forEach(({ first, second }, position) => {
          const judgment: DependenceJudgment | undefined = answered.results[position];
          // A call that fails gives no result, and the fallback of a failed call gives a judgment that no one made.
          if (judgment === undefined || judgment.screen === 'skipped') {
            dependence.unjudged += 1;
            return;
          }
          if (judgment.decision.label === 'dependent' && judgment.decision.uncertain !== true) join(block[first]!, block[second]!);
        });
      }
    }
    // Each set of joined sources gets one group: the group of the first of its sources that has one, so that a new
    // source joins the group of its source. A set without a group gets a name from the canonical links of its sources,
    // so that the same set has the same name in each answer.
    const sets = new Map<string, Found[]>();
    for (const item of readable) {
      if (!joined.has(item.capture.snapshot.id)) continue;
      const root = rootOf(item.capture.snapshot.id);
      sets.set(root, [...(sets.get(root) ?? []), item]);
    }
    for (const members of sets.values()) {
      const known = members.map(knownOf).find((group) => group !== undefined);
      const links = members.map(({ capture }) => capture.snapshot.canonicalUrl).sort().join('\n');
      const name = known ?? `dep_${createHash('sha256').update(links, 'utf8').digest('hex').slice(0, 24)}`;
      // A source keeps the group of its adapter and the group that an earlier answer of the branch stated.
      for (const { capture } of members) {
        if (capture.snapshot.independenceGroup !== undefined || groups.has(capture.snapshot.id)) continue;
        groups.set(capture.snapshot.id, name);
        grouped.add(capture.snapshot.id);
      }
    }
  };

  /**
   * The capture of a result with the independence group of its source: the group of its adapter, or the group that a
   * judgment of dependence stated. The group changes no identifier of a source. A page that the branch read in full
   * gives its capture in the place of the excerpt of the result.
   */
  const captureOf = (item: Found): SourceCapture => {
    const { capture, result } = item;
    const group = groups.get(capture.snapshot.id);
    const page = item.full;
    if (page === undefined) {
      return group === undefined
        ? capture
        : {
            snapshot: excerptSnapshotOf(
              result,
              { runId: run.id, retrievedAt: result.retrievedAt, provider: result.provider, independenceGroup: group },
              { provider: result.provider, operation: 'search' },
            ),
            content: result.snippet,
          };
    }
    if (group === undefined) return page;
    const { snapshot } = page;
    return {
      snapshot: createSourceSnapshot(
        {
          runId: run.id,
          url: snapshot.url,
          title: snapshot.title,
          retrievedAt: snapshot.retrievedAt,
          ...(snapshot.publishedAt === undefined ? {} : { publishedAt: snapshot.publishedAt }),
          provider: snapshot.provider,
          captureType: snapshot.captureType,
          content: page.content,
          independenceGroup: group,
        },
        PAGE_SITE,
      ),
      content: page.content,
    };
  };

  /** `true` when the decision provider judged the source relevant with certainty. */
  const relevant = (item: Found): boolean => {
    const decision = judged.get(item.capture.snapshot.id)?.relevance.decision;
    return decision?.label === 'yes' && decision.uncertain !== true;
  };

  /**
   * Starts the read in full of the pages that the judgments of one answer selected (spec.md §4.4). A repetition of
   * another answer stays an excerpt. The results are in the rank of the branch. A read that gives no page gives the
   * place of its result to the next result of the answer: a read that fails, a read that the reader cannot make, a
   * read that finds a page with another title than the page that the search named, and a read that finds a page that
   * the branch has. The excerpt stays in each case.
   */
  const readPages = (items: readonly Found[]): void => {
    const reader = providers.pages;
    if (reader === undefined) return;
    const rank = (first: Found, second: Found): number =>
      rankOf(first.capture.snapshot.id, repeated, judged) - rankOf(second.capture.snapshot.id, repeated, judged);
    const selected = items.filter((item) => !item.repeated && relevant(item)).sort(rank);
    let next = 0;
    let searchStarts = 0;
    let searchRunning = 0;
    let searchPages = 0;
    /** `true` while the search and the branch have a read to spare, and each has a place for a page. */
    const hasRoom = (): boolean =>
      searchStarts < PAGE_STARTS_PER_QUERY && searchPages + searchRunning < PAGE_READS_PER_QUERY &&
      branchPages + branchRunning < PAGE_READS_PER_BRANCH && branchStarts < PAGE_STARTS_PER_BRANCH;
    const start = (): void => {
      while (next < selected.length && hasRoom()) {
        const item = selected[next];
        const excerpt = item.capture.snapshot;
        next += 1;
        if (selectedPages.has(excerpt.canonicalUrl)) continue;
        selectedPages.add(excerpt.canonicalUrl);
        searchStarts += 1;
        searchRunning += 1;
        branchStarts += 1;
        branchRunning += 1;
        const context = call();
        const signal = AbortSignal.any([context.signal, pageStop.signal]);
        /** Counts the end of a read, keeps its page, and starts the reads that its end makes room for. */
        const settled = (page: SourceCapture | undefined): void => {
          searchRunning -= 1;
          branchRunning -= 1;
          // The batch of the task takes no page after its wait, so a read that ends then gives no page and starts no read.
          if (signal.aborted) return;
          if (page !== undefined) {
            searchPages += 1;
            branchPages += 1;
            keptPages.add(page.snapshot.id);
            item.full = page;
            excerptOf.set(page.snapshot.id, excerpt.id);
          }
          start();
        };
        // The read states the title that the search gave and the texts of the research. A document of PDF reads them.
        const read = reader.read(excerpt.url, { ...context, signal }, { title: excerpt.title, texts }).then(
          (page) => {
            const kept = page !== undefined && !keptPages.has(page.snapshot.id) && isNamedPage(excerpt.title, page.snapshot.title) && readableCapture(page) ? page : undefined;
            settled(kept);
          },
          () => {
            settled(undefined);
          },
        );
        pageReads.push(read);
      }
    };
    start();
  };

  const search = async (planned: PlannedQuery, index: number): Promise<void> => {
    // The research of the run stopped. The queries that did not start make no call.
    if (frozen) return;
    let outcome: RetrievalOutcome;
    try {
      // The purpose of the query selects the search provider. A `broad` query goes to the default provider only. A task
      // that states the gap of a material question searches in the mode `deep` with that gap (spec.md §4.4); a task
      // without a gap searches in the mode `fast`. A critical branch hedges a search that stays without an answer.
      outcome = await providers.retrieval.retrieve({
        query: planned.query, purpose: planned.purpose,
        ...(input.gap === undefined ? {} : { mode: input.searchMode ?? 'deep', gap: input.gap }),
        ...(input.critical === true ? { critical: true } : {}),
      }, call());
    } catch (error) {
      failures[index] = error;
      failedQueries.push({ query: planned.query, error: failureRecord(error) });
      return;
    }
    skipped += outcome.refused + (outcome.refusedBy === 'budget' ? 1 : 0);
    duplicates += outcome.duplicates;
    if (outcome.refusedBy === 'budget') refusedByBudget += 1;
    retrieval.push(...outcome.attempts);
    const items = foundOf(outcome, run.id);
    // A search that found no source records nothing.
    if (items.length === 0) return;
    // The relevance of the sources and the groups of their dependence are two calls that start together.
    await Promise.all([judgeSources(items), groupSources(items)]);
    // The batch of the query states its sources in the rank of the branch. A repetition of another answer is a
    // repetition here too.
    for (const item of items) if (item.repeated) repeated.add(item.capture.snapshot.id);
    hits.push(...items);
    // The pages that the judgments selected are read while the other queries search.
    readPages(items);
    const sources = orderSources(items.map(captureOf));
    const passages = sources.map(({ snapshot, content }, index) => ({ key: `p${index}`, sourceId: snapshot.id, text: passageTextOf(content) }));
    foundSources.push(...sources);
    try {
      const recorded = await operations.recordEvidence(run.id, {
        taskKey: task.taskKey,
        part: `q${index}`,
        branchId: input.branchId,
        sources,
        passages,
        candidates: [],
      });
      found.push({ index, sources, passages, recorded });
    } catch (error) {
      if (isFrozen(error)) {
        frozen = true;
        return;
      }
      failures[index] = error;
      failedQueries.push({ query: planned.query, error: failureRecord(error) });
    }
  };

  let next = 0;
  // Up to four queries of a branch start together. A worker of the task starts the next query when one ends.
  const worker = async (): Promise<void> => {
    while (next < queries.length) {
      const index = next;
      next += 1;
      await search(queries[index], index);
    }
  };
  await Promise.all(queries.slice(0, BRANCH_SEARCH_CONCURRENCY).map(worker));

  // The research of the run stopped while the task searched. The extraction and the analysis would make calls for a
  // dossier that is frozen, so the task ends here with what it found.
  if (frozen || (await operations.loadRun(run.id)).run.status !== 'researching') {
    await endPageReads();
    return late();
  }

  const firstFailure = failures.findIndex((error) => error !== undefined);
  if (found.length === 0 && refusedByBudget > 0) {
    await endPageReads();
    return budget();
  }
  if (found.length === 0 && firstFailure !== -1) {
    // Each query failed. The task fails with the error of the first one, and the coordinator decides on a new attempt.
    await endPageReads();
    throw failures[firstFailure];
  }

  // The reads of the pages started when the judgments of their searches were in. The branch waits for the pages for at
  // the most `PAGE_WAIT_MS`, and not in the last `PAGE_RESERVE_MS` of the research of the run. The batch of the task
  // takes no page after that, so the reads that continue end here. A page that is not in then stays an excerpt.
  const waitFor = Math.max(0, Math.min(PAGE_WAIT_MS, call().deadlineMs - PAGE_RESERVE_MS - now()));
  let wait: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(pageReads), new Promise<void>((resolve) => { wait = setTimeout(resolve, waitFor); })]);
  clearTimeout(wait);
  pageStop.abort();

  // The text of each passage goes with the sources. A source snapshot has no text, and a hosted model reads no store.
  // The model reads only a passage of a source whose capture the ledger and the store accept (`readableCapture`).
  // Each passage is within the limit of the ledger, and a hosted model has a higher limit for the text of a passage.
  // The result of the task names each value that the ledger did not accept.
  // The searches of two queries can find one source. The ledger keeps it once, by its canonical link and the hash of
  // its content.
  // The queries ended together, so the order of `found` is the order in which they ended. The batch of the claims
  // keeps the order of the queries. The search of another query, or another result, can name a source again. The key
  // of a passage counts from the start of the batch.
  const ordered = found.slice().sort((first, second) => first.index - second.index);
  // The batch of the claims states each source in the rank of the branch: a source of a primary source comes first,
  // and a repetition comes last. The first passage that a query found stays the passage of its source. A page that
  // the branch read in full takes the place of its excerpt: it gives the passages that `selectPassages` chooses, and
  // each other source gives the start of its captured content.
  const read = new Set(hits.filter((item) => item.full !== undefined).map((item) => item.capture.snapshot.canonicalUrl));
  const sources = orderSources([
    ...uniqueSources(ordered.flatMap((item) => item.sources)).filter((source) => !read.has(source.snapshot.canonicalUrl)),
    ...hits.filter((item) => item.full !== undefined).map(captureOf),
  ]);
  const terms = searchTermsOf(texts);
  const passages: PassageInput[] = [];
  for (const { snapshot, content } of sources) {
    const texts = snapshot.captureType === 'full_content' ? selectPassages(content, terms) : [passageTextOf(content)];
    for (const text of texts) passages.push({ key: `p${passages.length}`, sourceId: snapshot.id, text });
  }
  const readableIds = new Set(sources.filter(readableCapture).map(({ snapshot }) => snapshot.id));
  const readable = passages.filter((passage) => readableIds.has(passage.sourceId));
  // The extraction reads at most `extractionPassages` passages of the tuning values of the run, and it gets only the
  // sources of the passages that it reads. It states at most `extractionClaims` claims.
  const sourceById = new Map(sources.map(({ snapshot }) => [snapshot.id, snapshot]));
  const dateRank = (sourceId: string): number => {
    const published = sourceById.get(sourceId)?.publishedAt;
    if (timeWindow === undefined || published === undefined) return 1;
    const day = published.slice(0, 10);
    return day >= timeWindow.start.slice(0, 10) && day <= timeWindow.end.slice(0, 10) ? 0 : 2;
  };
  const { extractionPassages: passageCap, extractionClaims } = tuningOf(run);
  const extractionPassages = readable.sort((first, second) => dateRank(first.sourceId) - dateRank(second.sourceId)).slice(0, passageCap);
  const extractionSources = new Set(extractionPassages.map((passage) => passage.sourceId));
  const requiredIds = new Set(input.requiredQuestionIds);
  const requiredQuestions = (ledger?.plan?.requiredQuestions ?? []).filter(({ id }) => requiredIds.has(id));
  const extraction =
    extractionPassages.length === 0
      ? NO_CLAIMS
      : await providers.research.extract(
          {
            question: run.request.topic,
            objective: input.gap ?? input.objective,
            requiredQuestions,
            ...(timeWindow === undefined ? {} : { timeWindow }),
            // A page gives more than one passage, and the extraction gets its source one time.
            sources: [...extractionSources].map((sourceId) => sourceById.get(sourceId)!),
            passages: extractionPassages,
            maxClaims: extractionClaims,
          },
          call(),
        ).catch((error: unknown) => {
          if (isBudgetRefusal(error)) return null;
          throw error;
        });
  if (extraction === null) {
    await endPageReads();
    return budget();
  }
  // The decision provider judged the cited source as the origin of what it states, and its judgment is certain at the
  // threshold. The link then states the tier `primary`.
  const primary = new Set(sources.map(({ snapshot }) => snapshot.id).filter((id) => {
    const judgment = judged.get(sourceKey(id))?.primarySource.decision;
    return judgment?.label === 'yes' && judgment.uncertain !== true;
  }));
  /** The passages of each source that the extraction read. */
  const readPassages = new Map<string, PassageInput[]>();
  for (const passage of extractionPassages) readPassages.set(passage.sourceId, [...(readPassages.get(passage.sourceId) ?? []), passage]);
  /** The first passage that the extraction read and that holds the quote of the claim. */
  const cited = (claim: ExtractionResult['claims'][number]): PassageInput | undefined =>
    readPassages.get(claim.sourceId)?.find(({ text }) => excerptOccurs(claim.quote, text));
  const checked = extraction.claims.filter(
    (claim) =>
      (cited(claim) !== undefined || !readPassages.has(claim.sourceId)) &&
      (timeWindow === undefined || claim.eventTime !== undefined && timeInResearchWindow(claim.eventTime, timeWindow)),
  );
  const candidates: CandidateClaimInput[] = checked.map((claim, index) => ({
    key: `c${index}`,
    text: claim.text,
    kind: 'fact',
    requiredQuestionIds: (claim.requiredQuestionIds ?? (providers.mode === 'fixture' ? [...requiredIds] : []))
      .filter((id) => requiredIds.has(id)),
    ...(claim.eventTime === undefined ? {} : { asOf: claim.eventTime }),
    evidence: [{ passageKey: extractionSources.has(claim.sourceId) ? cited(claim)?.key ?? '' : '', relation: 'supports', ...(primary.has(claim.sourceId) ? { sourceTier: 'primary' as const } : {}) }],
  }));
  // A candidate claim names a passage of its own batch. The batch of the task states each passage again: the ledger
  // knows that passage, and it links the claim to it. The counts and the rejections of this batch are those of the
  // evidence of the task: a batch of a query counts a source again when another query found it.
  const recorded = await operations
    .recordEvidence(run.id, {
      taskKey: task.taskKey,
      branchId: input.branchId,
      sources,
      passages,
      candidates,
    })
    .catch((error: unknown) => {
      if (isFrozen(error)) return null;
      throw error;
    });
  if (recorded === null) {
    await endPageReads();
    return late();
  }
  let analysisError: Readonly<Record<string, unknown>> | undefined;
  const analysis =
    input.speculative === true
      ? NO_ANALYSIS
      : await providers.research.analyze({
          objective: input.objective,
          contextSummary: contextSummaryOf({
            topic: run.request.topic,
            referenceTime: run.createdAt,
            queries: input.queries,
            openQuestions: requiredQuestions.filter(({ id }) => ledger !== null && coverageState(ledger, id) !== 'covered').map(({ text }) => text),
            facts: checked.filter((_, index) => !recorded.rejected.some(({ path }) => path === `candidates[${index}]` || path.startsWith(`candidates[${index}].`))),
          }),
        }, call()).catch((error: unknown) => {
        if (isBudgetRefusal(error)) return null;
        if (error instanceof ProviderError && (error.retryable || error.code === 'invalid_response')) {
          analysisError = failureRecord(error);
          return NO_ANALYSIS;
        }
        throw error;
      });
  const accepted = recorded.accepted;
  // The sources that go to the verification (spec.md §4.5): a source whose relevance the decision provider could not
  // judge, refused or left uncertain, a source with a passage that a rule finds to contradict a supported claim of the
  // run, and each source of an adversarial investigation. A rule states a candidate and not a verdict: the
  // verification judges it. The flag names the required questions of the branch, so that the verification compares the
  // passages of the source with the claims of high impact that answer these questions.
  const supported = (ledger?.claims ?? []).filter((claim) => claim.status === 'supported').slice(0, COMPARED_CLAIMS);
  const review: ReviewFlag[] = sources
    .filter(({ snapshot, content }) => {
      const id = sourceKey(snapshot.id);
      const relevance = judged.get(id)?.relevance.decision;
      const unjudged = relevance === undefined && judgeFailed && !unreadable.has(id);
      const ambiguous = unjudged || relevance?.label === 'no' || relevance?.uncertain === true;
      const contradiction = !hasUnstorableText(content) && passages.some(({ sourceId, text }) => sourceId === snapshot.id && supported.some((claim) => contradictsByRule(claim.text, text)));
      return ambiguous || contradiction || input.adversarial === true;
    })
    .map(({ snapshot }) => ({ source: snapshot.id, questions: [...(input.requiredQuestionIds ?? [])] }));
  // The store cannot keep a text with U+0000 or a lone surrogate, and the result of the task goes to the store. Such a
  // follow-up query and such notes stay out of the result.
  const result: Readonly<Record<string, unknown>> = {
    round: input.round,
    sources: new Set(sources.map(({ snapshot }) => snapshot.id)).size,
    outcome: analysis === null ? 'budget' : recorded.outcome,
    accepted,
    review,
    judged: judged.size,
    // The sources whose independence group comes from a judgment of dependence, and the pairs that no one judged.
    grouped: grouped.size,
    dependence: { ...dependence },
    // The location of a rejection is in the batch of the task, which states each source and its passage.
    rejected: recorded.rejected.map(({ path, code }: EvidenceRejection) => ({ path, code })),
    // What became of the evidence that the searches found. A reader of the task sees where the task lost some: a
    // passage that no model can read, a passage above the limit of one extraction, and a claim that the task dropped.
    // `pages` counts the pages that the branch read in full.
    reading: {
      passages: passages.length,
      pages: read.size,
      unreadable: passages.length - readable.length,
      read: extractionPassages.length,
      stated: extraction.claims.length,
      kept: checked.length,
    },
    followUpQueries: analysis?.followUpQueries.filter(isSearchableText) ?? [],
    notes: analysis === null ? BUDGET_NOTES : hasUnstorableText(analysis.notes) ? '' : analysis.notes,
    ...(analysisError === undefined ? {} : { analysisError }),
    skipped,
    duplicates,
    refusedByBudget,
    retrieval,
    failedQueries,
  };
  await endPageReads();
  return result;
};

function contextSummaryOf(input: {
  topic: string;
  referenceTime: string;
  queries: readonly string[];
  openQuestions: readonly string[];
  facts: readonly ExtractionResult['claims'][number][];
}): string {
  const clip = (value: string, limit: number) => storableText(value.slice(0, limit));
  return [
    `Research question: ${clip(input.topic, 1_000)}`,
    `Reference time (UTC): ${input.referenceTime}`,
    'Searches already run:',
    ...input.queries.slice(0, 4).map((query) => `- ${clip(query, 200)}`),
    'Open questions before this branch:',
    ...input.openQuestions.slice(0, 6).map((question) => `- ${clip(question, 260)}`),
    'Candidate claims and supporting excerpts from this branch:',
    ...(input.facts.length === 0 ? ['No grounded claim was accepted.'] : input.facts.slice(0, 8).map(
      ({ text, quote, eventTime }) => `- ${clip(text, 300)}${eventTime ? ` (${eventTime})` : ''}\n  Excerpt: ${clip(quote, 260)}`,
    )),
  ].join('\n');
}

/**
 * Collects the chunks of one draft and publishes them as `report.delta` in batches (spec.md §8.2). A batch is one
 * event: `offset` is the offset of its first chunk, and `text` is the text of its chunks in their order. The batches
 * go out when the window of a batch ends or when the buffer is full. They publish in the order of their offsets.
 */
class ReportDeltas {
  private buffered: ReportChunk[] = [];
  private size = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private publishing: Promise<void> = Promise.resolve();

  constructor(
    private readonly publish: (events: readonly RunEventPayload[]) => Promise<unknown>,
    private readonly batchMs: number,
    private readonly batchChars: number,
  ) {}

  /** Receives one chunk. It waits only when the buffer is full. */
  push = (chunk: ReportChunk): Promise<void> => {
    this.buffered.push(chunk);
    this.size += chunk.text.length;
    if (this.buffered.length === 1) {
      this.timer = setTimeout(() => {
        // An error of a publish comes out at the end of the stream, from `close`.
        this.flush().catch(() => undefined);
      }, this.batchMs);
    }
    return this.size >= this.batchChars ? this.flush() : Promise.resolve();
  };

  /** Publishes the chunks that remain. An error of a publish comes out here. */
  close = async (): Promise<void> => {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
    await this.publishing;
  };

  private flush(): Promise<void> {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const chunks = this.buffered.splice(0);
    this.size = 0;
    if (chunks.length > 0) {
      const [first] = chunks;
      const event: RunEventPayload = { type: 'report.delta', version: first.version, offset: first.offset, text: chunks.map((chunk) => chunk.text).join('') };
      this.publishing = this.publishing.then(() => this.publish([event]).then(() => undefined));
    }
    return this.publishing;
  }
}

/**
 * The writer with the rule of the store on each chunk (spec.md §8.1). A model can write U+0000 or a lone surrogate, and
 * no store keeps them. Each one becomes U+FFFD, in the draft and in the events of the chunks. The count of the code
 * points of the chunk stays, so the offsets of the chunks after it stay right.
 */
function storableWriter(writer: ReportWriter): ReportWriter {
  return {
    async *stream(dossier, context, draft) {
      for await (const chunk of writer.stream(dossier, context, draft)) yield { ...chunk, text: storableText(chunk.text) };
    },
  };
}

/** The budgets of one call of the report writer, from the tuning values that admission sealed into the run. */
function writerBudgets(run: ResearchRun): WriterCallBudgets {
  const { writerContextBudget, writerCompletionBudget } = tuningOf(run);
  return { contextTokens: writerContextBudget, maxCompletionTokens: writerCompletionBudget };
}

/** `true` when the service refused the start of a draft because the delivery of the task comes late. */
const isLateDelivery = (error: unknown): boolean => error instanceof ServiceError && error.path === LATE_DELIVERY;

/**
 * `true` when the service refused a chunk or the report of a draft because a newer delivery of the task started the
 * next version.
 */
const isSuperseded = (error: unknown): boolean => error instanceof ServiceError && error.path === SUPERSEDED_DRAFT;

/**
 * One version of the report. The job writes the fallback report in the fixture mode and when the input of the task
 * states `fallback`: the service builds it from the frozen dossier and stores it. The loop admits such a task when the
 * report writer failed for a cause that a new attempt could repair (spec.md §7.3). In the other cases of the live mode
 * the job writes the report with the writer that the configuration of the run selected (spec.md §5.3), and the service
 * stores its draft and its artifact with `report.completed`.
 *
 * Two deliveries of one record can run at the same time, with no knowledge of each other. Each delivery names the
 * version of its draft before its first chunk. The delivery that a newer delivery superseded stores nothing, and the
 * service refuses its chunks that come after the start of the newer version (the job adapter ends the delivery as one
 * that lost its claim). The delivery that comes late starts no draft: it gives the result of the report that another
 * delivery stored.
 */
const synthesizeJob: Job = async ({ run, task, operations, providers, call, now }) => {
  const minimumVersion = versionOf(task);
  if (providers.writers === null || task.input?.fallback === true) {
    const draft = await operations.writeFallbackReport(run.id, { version: minimumVersion });
    const cause = task.input?.cause;
    return { version: draft.version, origin: draft.origin, completion: draft.completion, chars: [...draft.text].length, ...(typeof cause === 'string' ? { writerFailure: cause } : {}) };
  }
  // The selection names the mode, the provider, the model and the version. After a restart, the process reads the
  // same selection, and it writes with no other model: a process without that writer refuses here.
  const writer = selectReportWriter(providers.writers, run.configuration.writer);
  const { ledger } = await operations.loadRun(run.id);
  const dossier = ledger?.dossier;
  if (dossier === undefined) {
    throw new ServiceError('conflict', `Run "${run.id}" has no frozen dossier. The report writer needs the dossier of a stopped research.`);
  }
  const context = call();
  let version: number;
  try {
    version = await operations.startReportDraft(run.id, { version: minimumVersion, taskKey: task.taskKey });
  } catch (error) {
    if (!isLateDelivery(error)) throw error;
    const { draft: stored, report } = await operations.loadRun(run.id);
    // The record ended with no report, for example when its delivery failed. The refusal is then the outcome.
    if (stored === null || report === null) throw error;
    return { version: report.version, origin: stored.origin, completion: stored.completion, verificationStatus: report.verificationStatus, chars: [...stored.text].length };
  }
  const deltas = new ReportDeltas((events) => operations.publishEvents(run.id, events), REPORT_DELTA_BATCH_MS, REPORT_DELTA_BATCH_CHARS);
  const result = await writeReport({
    writer: storableWriter(writer),
    dossier,
    context,
    draft: { mode: run.request.mode, version, budgets: writerBudgets(run) },
    identity: { id: `report_${randomUUID()}`, createdAt: new Date(now()).toISOString() },
    pendingClaimCheck: providers.decisions?.checkCitations !== undefined || providers.decisions?.checkCitation !== undefined,
    onChunk: deltas.push,
  });
  await deltas.close();
  if (!result.success) {
    if (['missing_section', 'no_citations', 'unknown_citation', 'unknown_url', 'too_long', 'invalid_response'].includes(result.error.code)) {
      try {
        const draft = await operations.writeFallbackReport(run.id, { version: version + 1, writerVersion: version });
        return { version: draft.version, origin: draft.origin, completion: draft.completion, chars: [...draft.text].length, writerFailure: result.error.code };
      } catch (error) {
        // A dossier without citable evidence cannot rescue a rejected writer draft.
        if (!(error instanceof ServiceError && error.code === 'report_refused')) throw error;
      }
    }
    if (result.error instanceof ProviderError) throw result.error;
    throw new ServiceError('report_refused', result.error.message, { path: result.error.code });
  }
  const stored = await operations.storeWriterReport(run.id, { draft: result.value.draft, artifact: result.value.artifact });
  return {
    version: stored.version,
    origin: result.value.draft.origin,
    completion: result.value.draft.completion,
    verificationStatus: stored.verificationStatus,
    chars: [...result.value.draft.text].length,
  };
};

/**
 * The verification of the report (spec.md §5.3, §7.3): the checks of the claims of the latest draft, with one repair
 * of the writer or with a controlled patch.
 *
 * - The pass of the claims (`checkClaims`) starts from the draft and from the result of its citation checks. It
 *   screens the statements of the material claims, sends the ones that the screening did not settle to the research
 *   model, and patches the text.
 * - A process without an entailment screening of a citation makes the citation checks of the report domain only.
 * - A statement that the checks found gets one repair when the time allows and the draft came from a writer: a new
 *   call of the writer with the statements that the checks found. The writer streams the next version of the draft,
 *   and the pass reads that version. A repair that fails changes nothing: the pass ends with the patch of the first
 *   draft.
 * - The service stores the result. The report gets a new version when the pass changed its text or its status.
 *
 * A refusal of the budget of the run is the outcome of the task, and the coordinator fails the run with the stop
 * reason of that limit.
 */
const verifyJob: Job = async ({ run, task, operations, providers, call, now }) => {
  if (now() >= call().deadlineMs) throw new ServiceError('report_refused', 'The time limit for verification passed.');
  const { decisions, judge, writers } = providers;
  if (decisions?.checkCitations === undefined && decisions?.checkCitation === undefined) {
    const report = await operations.verifyReport(run.id);
    return { artifactId: report.id, version: report.version, verificationStatus: report.verificationStatus, revised: report.revised };
  }
  const { ledger, draft, report, synthesisStartedAt } = await operations.loadRun(run.id);
  const dossier = ledger?.dossier;
  if (draft === null || dossier === undefined) {
    throw new ServiceError('conflict', `Run "${run.id}" has no draft of the report, so there is nothing to verify.`);
  }
  const outcomeOf = (stored: ReportArtifact, claims: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({
    artifactId: stored.id,
    version: stored.version,
    verificationStatus: stored.verificationStatus,
    revised: stored.revised,
    claims,
  });
  // A delivery that comes after another delivery of the record ended gives the report that it stored.
  if (draft.verification?.status === 'finished' && draft.verification.claims !== undefined && report !== null) return outcomeOf(report, { stored: true });

  // The report domain gives no artifact for a draft with an unknown citation or with an address of no captured source.
  // That is an error before the pass: no provider reads that draft.
  const before = buildReportArtifact(draft, frameFromDossier(dossier), { id: `report_${randomUUID()}`, createdAt: new Date(now()).toISOString() });
  if (!before.success) throw new ServiceError('report_refused', before.error.message, { path: before.error.code });

  const verificationStartedAt = now();
  const passWork: ClaimPassWork = { dossier, decisions, judge, call, now };
  const checked = await checkClaims(passWork, draft);
  const summaryOf = (result: CheckedDraft, repaired: boolean): Readonly<Record<string, unknown>> =>
    claimPassSummary(result, { repaired, verificationLatencyMs: now() - verificationStartedAt });

  /** `true` when the wall clock of the run admits one more call of the writer and the checks of the draft that it writes. */
  const timeForRepair = async (): Promise<boolean> => {
    // The time of the call that wrote the draft runs from the start of its version to its last chunk.
    const started = await operations.lastEvent(run.id, ['report.started']);
    const last = await operations.lastEvent(run.id, ['report.delta']);
    if (started?.type !== 'report.started' || last?.type !== 'report.delta' || started.version !== draft.version || last.version !== draft.version) return false;
    const writingMs = Date.parse(last.createdAt) - Date.parse(started.createdAt);
    return writingMs > 0 && now() + writingMs + checked.pass.latencyMs + REPAIR_MARGIN_MS <= finalizationDeadlineOf(run, synthesisStartedAt);
  };

  /** One repair: the writer streams the next version of the draft, the pass reads it, and the service stores its report. */
  const repair = async (reportWriters: ReportWriters): Promise<{ readonly checked: CheckedDraft; readonly stored: ReportArtifact }> => {
    const writer = selectReportWriter(reportWriters, run.configuration.writer);
    const version = await operations.startReportDraft(run.id, { version: draft.version + 1, taskKey: task.taskKey });
    const deltas = new ReportDeltas((events) => operations.publishEvents(run.id, events), REPORT_DELTA_BATCH_MS, REPORT_DELTA_BATCH_CHARS);
    const written = await writeReport({
      writer: storableWriter(writer),
      dossier,
      // A new context of a call. Its deadline is the wall clock that remains for the run.
      context: call(),
      draft: { mode: run.request.mode, version, repair: checked.found.map(({ text }) => text), budgets: writerBudgets(run) },
      identity: { id: `report_${randomUUID()}`, createdAt: new Date(now()).toISOString() },
      onChunk: deltas.push,
    });
    await deltas.close();
    if (!written.success) {
      throw written.error instanceof ProviderError ? written.error : new ServiceError('report_refused', written.error.message, { path: written.error.code });
    }
    if (written.value.draft.completion !== 'complete') {
      throw new ServiceError('report_refused', 'The repair of the report writer stopped before the end of its text.');
    }
    const repaired = await checkClaims(passWork, written.value.draft);
    const artifact = buildReportArtifact(repaired.draft, frameFromDossier(dossier), { id: `report_${randomUUID()}`, createdAt: new Date(now()).toISOString() });
    if (!artifact.success) throw new ServiceError('report_refused', artifact.error.message, { path: artifact.error.code });
    return { checked: repaired, stored: await operations.storeWriterReport(run.id, { draft: repaired.draft, artifact: artifact.value }) };
  };

  if (writers !== null && draft.origin === 'writer' && checked.found.length > 0 && (await timeForRepair())) {
    try {
      const repaired = await repair(writers);
      return outcomeOf(repaired.stored, summaryOf(repaired.checked, true));
    } catch (error) {
      // The repair is one attempt (spec.md §7.3): a writer that failed leaves the first draft to the patch. A newer
      // delivery of the record that superseded this one, a cancelled run, or an error with no type of the application
      // ends the job.
      if (isSuperseded(error) || (error instanceof ProviderError && error.code === 'cancelled')) throw error;
      if (!(error instanceof ProviderError || error instanceof ServiceError)) throw error;
    }
  }
  const stored = await operations.verifyReport(run.id, {
    version: draft.version,
    text: checked.result.text,
    unsupported: checked.result.unsupported,
    claims: checked.pass,
    taskKey: task.taskKey,
  });
  return outcomeOf(stored, summaryOf(checked, false));
};

const JOBS: Readonly<Record<JobTaskType, Job>> = {
  'research.plan': planJob,
  'research.branch': branchJob,
  'research.synthesize': synthesizeJob,
  'research.verify': verifyJob,
};

export interface JobHandlerDependencies {
  /** The operations of the service, on the store of the system. */
  readonly operations: ResearchOperations;
  readonly providers: WorkerProviders;
  readonly settings: WorkerSettings;
  readonly log: WorkerLog;
  readonly now: () => number;
}

/** The outcome of a record that ended: a second delivery gives it and does no work. */
function outcomeOf(task: StoredTask): TaskOutcome {
  if (task.state === 'succeeded') return { ok: true, result: task.result ?? {} };
  return { ok: false, error: task.error ?? { code: task.state } };
}

const isBudgetRefusal = (error: unknown): boolean => error instanceof ProviderError && error.budgetRefused;

/**
 * The providers of the process for one run. The live mode makes its decision provider for the calibration that admission
 * sealed into the run (T109). The provider of the policy of the process serves each run of that policy, so the call is
 * one comparison. A run of another calibration gets the provider of that calibration, and the adapter refuses a
 * calibration that is not valid with an error that names its member.
 */
function providersOfRun(providers: WorkerProviders, calibration: CalibrationSettings): WorkerProviders {
  if (providers.decisionsFor === undefined) return providers;
  const decisions = providers.decisionsFor({ calibration });
  return decisions === providers.decisions ? providers : { ...providers, decisions };
}

/**
 * The outcome of a failure. The record keeps codes and locations. It keeps no text of an answer of a provider.
 * `internal` tells that the error has no type of the application, so that the handler writes it to its log.
 */
function failureOf(error: unknown): { outcome: TaskOutcome; internal: boolean } {
  if (error instanceof ProviderError) {
    if (isBudgetRefusal(error)) {
      return { outcome: { ok: false, error: { code: 'budget', retryable: false } }, internal: false };
    }
    return {
      outcome: {
        ok: false,
        error: {
          code: error.code,
          provider: error.provider,
          operation: error.operation,
          ...(error.detail === undefined ? {} : { path: error.detail }),
          sent: error.sent,
          retryable: error.retryable,
          ...(error.attemptId === undefined ? {} : { attemptId: error.attemptId }),
          ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
          ...(error.estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd: error.estimatedCostMicroUsd }),
        },
      },
      internal: false,
    };
  }
  if (error instanceof ServiceError) {
    return {
      outcome: { ok: false, error: { code: error.code, ...(error.path === '' ? {} : { path: error.path }), retryable: RETRYABLE_SERVICE_CODES.has(error.code) } },
      internal: false,
    };
  }
  return { outcome: { ok: false, error: { code: 'internal_error', retryable: true } }, internal: true };
}

/** The error of a failed query of a branch, as the result of the task states it. */
function failureRecord(error: unknown): Readonly<Record<string, unknown>> {
  const { outcome } = failureOf(error);
  return outcome.ok ? {} : outcome.error;
}

function isConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'conflict';
}

/** `true` when the research of the run stopped and the ledger froze its dossier. Evidence that comes now is too late for the dossier. */
function isFrozen(error: unknown): boolean {
  return error instanceof ServiceError && error.code === 'dossier_frozen';
}

/**
 * The rule of the store for the record of a task (spec.md §8.1): the result and the error are values of JSON, and a
 * text with U+0000 or a lone surrogate cannot go to the store. The jobs state no such text, and a job that states one
 * ends its task with a failure that names the location of the text and keeps none of it.
 */
function storableOutcome(outcome: TaskOutcome): TaskOutcome {
  const location = unstorableTextPath(outcome.ok ? outcome.result : outcome.error, outcome.ok ? 'result' : 'error');
  if (location === null) return outcome;
  return { ok: false, error: { code: 'unstorable_result', path: location, retryable: false } };
}

/**
 * Makes the handler of one kind of job. The handler is the job adapter (spec.md §9): it reads the record of the task,
 * calls the providers, and writes each result through the operations of the service.
 *
 * - A task that ended gives its stored outcome, and the handler does no work.
 * - The run ended: the handler closes the task with `run_terminal`. It does no work, and nothing is retried.
 * - The handler lost its claim during its work: it gives the error of Absurd to Absurd and writes no outcome. The
 *   attempt that has the claim now, or the reconciler, ends the record.
 * - A delivery of the synthesis that a newer delivery superseded ends the same way: it publishes no chunk after the
 *   start of the newer version, it stores no report, and it writes no outcome.
 * - Every other failure is the outcome of the task. Absurd completes the task with it.
 */
export function createJobHandler(taskType: JobTaskType, deps: JobHandlerDependencies) {
  const job = JOBS[taskType];
  const heartbeatMs = Math.max(250, (deps.settings.claimTimeoutSeconds * 1_000) / 2);
  return async (params: TaskParameters, ctx: TaskContext): Promise<TaskOutcome> => {
    const { runId, taskKey } = params;
    const lease = new Lease(ctx, heartbeatMs, (message) => deps.log.warn(message, { runId, taskKey }));
    try {
      // Absurd gave the claim to this handler. The first heartbeat proves that the handler still has its claim, and
      // the next ones keep it while it waits for a lock of the database or does its work.
      await lease.start();
      let task: StoredTask;
      try {
        task = await deps.operations.startTask(runId, taskKey, { queueName: taskType, absurdTaskId: ctx.taskID });
      } catch (error) {
        if (error instanceof ServiceError && error.code === 'run_terminal') {
          // The run ended. The task ends here.
          try {
            await deps.operations.endTask(runId, taskKey, { ok: false, error: { code: 'run_terminal' } });
          } catch (refusal) {
            if (!isConflict(refusal)) throw refusal;
          }
          return { ok: false, error: { code: 'run_terminal' } };
        }
        // The run or the task does not exist: there is no record to write.
        if (error instanceof ServiceError && error.code === 'not_found') return { ok: false, error: { code: 'not_found' } };
        throw error;
      }
      // The record was written after a wait for the lock of the run row. The claim can have ended during that wait:
      // the handler then makes no call and writes no outcome.
      lease.assertAlive();
      if (ENDED.includes(task.state)) return outcomeOf(task);
      if (task.taskType !== taskType) {
        const outcome: TaskOutcome = { ok: false, error: { code: 'wrong_queue', taskType: task.taskType } };
        await deps.operations.endTask(runId, taskKey, outcome);
        return outcome;
      }
      const { run, synthesisStartedAt } = await deps.operations.loadRun(runId);
      const controller = new AbortController();
      lease.onCancel(() => controller.abort());
      const stageEnd = stageEndOf(taskType, run, synthesisStartedAt);
      // A rating task or a verification task ends by the time that its input states: its calls get that deadline, so
      // the coordinator gets the ratings in time for the follow-up, or it ranks the gaps with the rule.
      const input = task.input;
      const untilMs = input?.untilMs;
      const bounded = taskType === 'research.plan' && typeof untilMs === 'number' && (Array.isArray(input?.gapBatch) || isVerificationTask(task));
      const until = bounded ? Math.min(stageEnd, untilMs) : stageEnd;
      // The writer uses the time left before verification. Its adapter can set a shorter timeout.
      const budgetMs = taskType === 'research.synthesize' ? Number.POSITIVE_INFINITY : deps.settings.callBudgetMs;
      let outcome: TaskOutcome;
      try {
        outcome = {
          ok: true,
          result: await job({ run, task, operations: deps.operations, providers: providersOfRun(deps.providers, run.configuration.calibration), call: callOf(task, deps, controller, until, budgetMs), now: deps.now }),
        };
      } catch (error) {
        // A lost claim is not a failure of the task. The error of Absurd ends the handler, and nothing is written:
        // the attempt that has the claim now does the work.
        lease.assertAlive();
        // A newer delivery of the record started the next draft. The claim of this delivery ended, also when its
        // lease does not know it yet: the error of Absurd ends the handler, and the newer delivery ends the record.
        if (isSuperseded(error)) throw new FailedTask();
        const failure = failureOf(error);
        if (failure.internal) deps.log.error('A job ended with an error that has no type of the application.', { runId, taskKey, error: describeError(error) });
        outcome = failure.outcome;
      }
      // The work ended. The outcome is written also when the claim ended during the work: an attempt that comes
      // later then sees the outcome and does no work again.
      outcome = storableOutcome(outcome);
      try {
        await deps.operations.endTask(runId, taskKey, outcome);
      } catch (error) {
        // The record ended before this handler, for example when the reconciler closed it. The outcome is in the log.
        if (isConflict(error)) deps.log.warn('The record of a task ended before its handler wrote the outcome.', { runId, taskKey });
        else throw error;
      }
      return outcome;
    } catch (error) {
      // Absurd cancelled the task, or the claim ended and the task has another worker. The error goes back to Absurd.
      if (error instanceof CancelledTask || error instanceof FailedTask) {
        deps.log.warn('The handler of the job lost its claim, or Absurd cancelled the task.', { runId, taskKey, cause: error instanceof CancelledTask ? 'cancelled' : 'claim_ended' });
      }
      throw error;
    } finally {
      await lease.stop();
    }
  };
}

function stageEndOf(taskType: JobTaskType, run: ResearchRun, synthesisStartedAt?: number): number {
  const created = Date.parse(run.createdAt);
  if (taskType === 'research.synthesize') return synthesisDeadlineOf(run, synthesisStartedAt);
  if (taskType === 'research.verify') return finalizationDeadlineOf(run, synthesisStartedAt);
  return created + run.configuration.limits.researchDeadlineMs;
}

function callOf(task: StoredTask, deps: JobHandlerDependencies, controller: AbortController, until: number, budgetMs: number): () => CallContext {
  // The identifiers have at most 128 characters. A task key that is longer gives the number of its record.
  const taskId = task.taskKey.length <= 128 ? task.taskKey : `${task.taskType}:${task.id}`;
  return (): CallContext => ({
    runId: task.runId,
    taskId,
    traceId: randomUUID(),
    // The deadline of the call is the end of its budget or the end of the stage of the run, whichever comes first.
    // The stage can have ended: the deadline is then in the past, and the adapter ends the call at once.
    deadlineMs: Math.max(1, Math.floor(Math.min(deps.now() + budgetMs, until))),
    reservationId: randomUUID(),
    signal: controller.signal,
  });
}
