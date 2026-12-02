import { randomUUID } from 'node:crypto';
import { CancelledTask, FailedTask, type TaskContext } from 'absurd-sdk';
import {
  PASSAGE_TEXT_CHARS,
  excerptOccurs,
  hasUnstorableText,
  storableText,
  unstorableTextPath,
  withinLimit,
  type AcceptedCounts,
  type CandidateClaimInput,
  type EvidenceRejection,
  type PassageInput,
  type SourceCapture,
  type SourceSnapshot,
} from '../research/evidence/index';
import type { ReportChunk } from '../research/reports/index';
import {
  cappedPlan,
  dispatchablePlan,
  finalizationDeadlineOf,
  isSearchableText,
  planDefect,
  synthesisDeadlineOf,
  type QueryPurpose,
  type ResearchRun,
  type RunPolicy,
} from '../research/runs/index';
import {
  BLANK,
  excerptSnapshotOf,
  normalizeQuery,
  ProviderError,
  PROVIDER_LIMITS,
  selectReportWriter,
  writeReport,
  type CallContext,
  type ReportWriter,
  type ReportWriters,
  type ResearchModel,
  type RetrievalAttempt,
  type RetrievalOutcome,
  type RetrievalPolicy,
  type RetrievalPurpose,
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
import { STORE_LIMITS } from '../service/validation/limits';
import type { JobTaskType } from './keys';
import { Lease } from './lease';
import type { TaskParameters } from './pools';
import { describeError, type WorkerLog, type WorkerSettings } from './settings';

/** The providers of a worker process: one retrieval policy, one research model and the report writers. */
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
  readonly research: ResearchModel;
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
const BRANCH_SEARCH_CONCURRENCY = 4;
/** The most passages that one extraction reads (`PROVIDER_LIMITS.sourcesPerExtraction` of the port). */
const EXTRACTION_PASSAGES = PROVIDER_LIMITS.sourcesPerExtraction;
/** The time window of one batch of the events `report.delta` (spec.md §8.2: batches of 50 to 150 ms). */
const REPORT_DELTA_BATCH_MS = 100;
/** The largest number of code points of the text of one batch of `report.delta`. */
const REPORT_DELTA_BATCH_CHARS = 16_000;

/** The identifier of the branch of the speculative search of a run (spec.md §4.2). */
export const SPECULATIVE_BRANCH_ID = 'speculative';

/** `true` when each text of a source snapshot can go to the store as it is. The ledger refuses the other snapshots. */
function storableSnapshot(snapshot: SourceSnapshot): boolean {
  return Object.values(snapshot).every((value) => !hasUnstorableText(value));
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
  /** The required questions of the plan that the branch serves. Each candidate claim of the branch states them. */
  requiredQuestionIds?: readonly string[];
  /**
   * `true` when the branch covers a material part of the question: the retrieval policy then hedges a search that
   * stays without an answer (spec.md §4.4: "selectively hedge tail latency and critical gaps").
   */
  critical?: boolean;
  round: number;
  /** `true` for the speculative search of the run. It makes no analysis, so it states no follow-up query. */
  speculative?: boolean;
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
    ...(input?.critical === true ? { critical: true } : {}),
    round: typeof input?.round === 'number' ? input.round : 1,
    ...(input?.speculative === true ? { speculative: true } : {}),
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

/**
 * The plan of the run. The job states the plan in the form that the coordinator dispatches: each query fits a search
 * request and has its purpose. The result has the identifiers of the branches, so that a reader of the task sees what
 * it did.
 */
const planJob: Job = async ({ run, operations, providers, call }) => {
  const stated = await providers.research.plan(run.request.topic, call());
  // The research model bounds no count. The coordinator caps the plan at the counts that the prompt asks for, and it
  // states each query in the form of a search request. The limits of the run cut the plan at its dispatch.
  const plan = dispatchablePlan(cappedPlan(stated));
  // The research model bounds no count. A plan with no required question, no branch or a branch without a query
  // cannot guide the research, and a new attempt gives another plan only by chance: it stays out of the ledger, and
  // the coordinator makes the deterministic plan.
  const defect = planDefect(plan);
  if (defect !== null) throw new ServiceError('invalid_plan', `The plan cannot guide the research. The defect is at "${defect}".`, { path: defect });
  const { changed } = await operations.setPlan(run.id, { plan });
  return {
    branchIds: plan.branches.map((branch) => branch.id),
    requiredQuestions: plan.requiredQuestions.length,
    assumptions: plan.assumptions?.length ?? 0,
    changed,
  };
};

/**
 * The texts of the passages of the snippet of one search result. Each text is a part of the snippet with at most
 * `PASSAGE_TEXT_CHARS` code points, so the ledger keeps it as one passage. A short snippet is one passage. A longer
 * snippet gives a passage for each window of that count of code points: the window ends at the last sentence end that
 * whitespace follows, else before its last whitespace, else at its last code point.
 */
function* passageTexts(snippet: string): Iterable<string> {
  if (withinLimit(snippet, PASSAGE_TEXT_CHARS)) {
    yield snippet;
    return;
  }
  const text = snippet.trim() || snippet;
  const window = new RegExp(`.{1,${PASSAGE_TEXT_CHARS}}`, 'suy');
  const whitespace = /\s*/y;
  let match: RegExpExecArray | null;
  while ((match = window.exec(text)) !== null) {
    const head = match[0];
    const next = text[window.lastIndex];
    const lookahead = head + (next ?? '');
    const passage = next === undefined ? head : (
      /^.*\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*(?=\s)/su.exec(lookahead)?.[0]
      ?? /^.+(?=\s)/su.exec(lookahead)?.[0]
      ?? head
    );
    yield passage.trimEnd() || passage;
    whitespace.lastIndex = match.index + passage.length;
    whitespace.exec(text);
    window.lastIndex = whitespace.lastIndex;
  }
}

/** `true` when the store keeps a captured content: its size in UTF-8 is at most `STORE_LIMITS.sourceContentBytes`. */
const withinStoreLimit = (content: string): boolean => Buffer.byteLength(content, 'utf8') <= STORE_LIMITS.sourceContentBytes;

/**
 * The captures and the passages of the results of one search. The batch of a query has the capture and the passages
 * of each result that the search found. The keys of the passages count from the start of the batch: the batch is the
 * unit that a key names, and each query has its own batch. A capture above the limit of the store states one passage:
 * the service reports the capture as `too_big`, the ledger refuses that passage with it, and the batch stays small.
 */
function capturesOf(outcome: RetrievalOutcome, runId: string): { sources: SourceCapture[]; passages: PassageInput[] } {
  const sources: SourceCapture[] = [];
  const passages: PassageInput[] = [];
  const seen = new Set<string>();
  for (const result of outcome.results) {
    const snapshot = excerptSnapshotOf(
      result,
      { runId, retrievedAt: result.retrievedAt, provider: result.provider },
      { provider: result.provider, operation: 'search' },
    );
    // The evidence ledger keeps a source once for its identifier. The policy removed the repetitions of one answer,
    // and two results of one answer can name a source that is in the batch.
    if (seen.has(snapshot.id)) continue;
    seen.add(snapshot.id);
    sources.push({ snapshot, content: result.snippet });
    const oversized = !withinStoreLimit(result.snippet);
    for (const text of passageTexts(result.snippet)) {
      passages.push({ key: `p${passages.length}`, sourceId: snapshot.id, text });
      if (oversized) break;
    }
  }
  return { sources, passages };
}

/**
 * One branch: a search for each query, the claims of the sources, and the analysis of the branch (spec.md §4.3, §4.4).
 *
 * The searches of the branch run in a pool. The evidence of a query goes to the ledger when that query ends, before
 * the other queries end. An error or a timeout of one query does not discard the results of the other queries: the
 * result of the task names the queries that failed. When each query fails, the task fails with the first error.
 *
 * The job records the evidence in batches. A query records the batch `<task key>:q<number>` when that query ends.
 * After the extraction, the job records the batch with the key of the task: each source of the task with its passages,
 * and the candidate claims with the passages that they cite. That batch is the evidence of the task, and it is the
 * mark that the task recorded all its evidence. A second delivery of the task makes no call when the ledger has the
 * mark. The ledger keeps a value that another batch stated once more, so nothing is stored twice.
 *
 * A task that ends after the research of its run stopped (spec.md §4.6: "late results logged for diagnostics only")
 * succeeds with the outcome `late`. The task record keeps what the task did, and the dossier does not change.
 */
const branchJob: Job = async ({ run, task, operations, providers, call }) => {
  const input = branchInputOf(task);
  const queries = plannedQueries(input, input.queryPurposes ?? []);
  // A delivery that comes after a crash reads the mark of the first delivery before it makes a call.
  const { ledger } = await operations.loadRun(run.id);
  if (ledger?.dossier != null) return { round: input.round, sources: 0, outcome: 'late', accepted: NO_COUNTS, rejected: [], followUpQueries: [], notes: '', skipped: 0, duplicates: 0, refusedByBudget: 0, retrieval: [], failedQueries: [] };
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

  const search = async (planned: PlannedQuery, index: number): Promise<void> => {
    // The research of the run stopped. The queries that did not start make no call.
    if (frozen) return;
    let outcome: RetrievalOutcome;
    try {
      // The purpose of the query selects the search provider. A `broad` query goes to the default provider only. A
      // critical branch hedges a search that stays without an answer.
      outcome = await providers.retrieval.retrieve({ query: planned.query, purpose: planned.purpose, ...(input.critical === true ? { critical: true } : {}) }, call());
    } catch (error) {
      failures[index] = error;
      failedQueries.push({ query: planned.query, error: failureRecord(error) });
      return;
    }
    skipped += outcome.refused + (outcome.refusedBy === 'budget' ? 1 : 0);
    duplicates += outcome.duplicates;
    if (outcome.refusedBy === 'budget') refusedByBudget += 1;
    retrieval.push(...outcome.attempts);
    const { sources, passages } = capturesOf(outcome, run.id);
    // A search that found no source records nothing.
    if (sources.length === 0) return;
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

  // spec.md §4.4: normalized queries are deduplicated before dispatch, and the fast modes serve most calls. The task
  // input states no material gap, so each search is in the mode `fast`. The pool starts the next query when one ends.
  let next = 0;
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
  if (frozen) return late();
  if ((await operations.loadRun(run.id)).run.status !== 'researching') return late();

  const firstFailure = failures.findIndex((error) => error !== undefined);
  if (found.length === 0 && refusedByBudget > 0) return budget();
  if (found.length === 0 && firstFailure !== -1) {
    // Each query failed. The task fails with the error of the first one, and the coordinator decides on a new attempt.
    throw failures[firstFailure];
  }

  // The text of each passage goes with the sources. A source snapshot has no text, and a hosted model reads no store.
  // The model reads only a passage that the ledger accepted in the batch of its query: the ledger refuses a blank text
  // and a text with U+0000 or a lone surrogate, in the passage or in the snapshot of its source. The batch of the task
  // states each passage again with the claims, and its rejections state each value that the ledger refused.
  // A batch that the ledger applied before states no rejection, so the job adapter keeps its own check of each source.
  // The searches of two queries can find one source. The ledger keeps it once, by its canonical link and the hash of
  // its content.
  // The queries ended together, so the order of `found` is the order in which they ended. The batch of the claims
  // keeps the order of the queries, and it states the passages of the first query that found each source. The key of
  // a passage counts from the start of the batch.
  const ordered = found.slice().sort((first, second) => first.index - second.index);
  const sources: SourceCapture[] = [];
  const passages: PassageInput[] = [];
  const firstQuery = new Map<string, number>();
  const readable: PassageInput[] = [];
  for (const item of ordered) {
    const storable = new Set<string>();
    for (const capture of item.sources) {
      const { snapshot, content } = capture;
      if (firstQuery.has(snapshot.id)) continue;
      firstQuery.set(snapshot.id, item.index);
      sources.push(capture);
      if (storableSnapshot(snapshot) && !hasUnstorableText(content) && withinStoreLimit(content)) {
        storable.add(snapshot.id);
      }
    }
    const rejected = new Set(item.recorded.rejected.map(({ path }) => path));
    for (const [index, passage] of item.passages.entries()) {
      if (firstQuery.get(passage.sourceId) !== item.index) continue;
      const keyed = { ...passage, key: `p${passages.length}` };
      passages.push(keyed);
      const path = `passages[${index}]`;
      if (storable.has(passage.sourceId) && !rejected.has(path) && !rejected.has(`${path}.text`) && !BLANK.test(passage.text)) {
        readable.push(keyed);
      }
    }
  }
  // Each call of the extraction reads at most `EXTRACTION_PASSAGES` passages, and it gets only the sources of the
  // passages that it reads. A refusal of the budget in one call ends the task with the outcome `budget`. The claims of
  // the calls that ended before that call are not recorded.
  const candidates: CandidateClaimInput[] = [];
  for (let offset = 0; offset < readable.length; offset += EXTRACTION_PASSAGES) {
    const extractionPassages = readable.slice(offset, offset + EXTRACTION_PASSAGES);
    const extractionSources = new Set(extractionPassages.map((passage) => passage.sourceId));
    const extraction = await providers.research.extract({
      question: run.request.topic,
      objective: input.objective,
      sources: sources.filter(({ snapshot }) => extractionSources.has(snapshot.id)).map(({ snapshot }) => snapshot),
      passages: extractionPassages,
    }, call()).catch((error: unknown) => {
      if (isBudgetRefusal(error)) return null;
      throw error;
    });
    if (extraction === null) return budget();
    for (const claim of extraction.claims) {
      // The claim names the first passage of its source in the call that contains its quote.
      const support = extractionPassages.find((passage) => passage.sourceId === claim.sourceId && excerptOccurs(claim.quote, passage.text));
      candidates.push({
        key: `c${candidates.length}`,
        text: claim.text,
        kind: 'fact',
        // The claim answers each required question that its branch serves. The consolidator computes the coverage of the
        // plan from these links.
        requiredQuestionIds: [...(input.requiredQuestionIds ?? [])],
        evidence: [{ passageKey: support?.key ?? '', relation: 'supports' }],
      });
    }
  }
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
  if (recorded === null) return late();
  const analysis =
    input.speculative === true
      ? NO_ANALYSIS
      : await providers.research.analyze({ objective: input.objective, contextSummary: contextSummaryOf(sources.length, recorded) }, call()).catch((error: unknown) => {
        if (isBudgetRefusal(error)) return null;
        throw error;
      });
  const accepted = recorded.accepted;
  // The store cannot keep a text with U+0000 or a lone surrogate, and the result of the task goes to the store. Such a
  // follow-up query and such notes stay out of the result.
  return {
    round: input.round,
    sources: sources.length,
    outcome: analysis === null ? 'budget' : recorded.outcome,
    accepted,
    rejected: recorded.rejected.map(({ path, code }: EvidenceRejection) => ({ path, code })),
    followUpQueries: analysis?.followUpQueries.filter(isSearchableText) ?? [],
    notes: analysis === null ? BUDGET_NOTES : hasUnstorableText(analysis.notes) ? '' : analysis.notes,
    skipped,
    duplicates,
    refusedByBudget,
    retrieval,
    failedQueries,
  };
};

function contextSummaryOf(found: number, recorded: { accepted: { sources: number; passages: number; candidates: number }; rejected: readonly unknown[] }): string {
  const { sources, passages, candidates } = recorded.accepted;
  return [
    `The search found ${found} sources.`,
    `The evidence ledger accepted ${sources} sources, ${passages} passages and ${candidates} candidate claims.`,
    `It rejected ${recorded.rejected.length} values.`,
  ].join(' ');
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

/** `true` when the service refused the start of a draft because the delivery of the task comes late. */
const isLateDelivery = (error: unknown): boolean => error instanceof ServiceError && error.path === LATE_DELIVERY;

/**
 * `true` when the service refused a chunk or the report of a draft because a newer delivery of the task started the
 * next version.
 */
const isSuperseded = (error: unknown): boolean => error instanceof ServiceError && error.path === SUPERSEDED_DRAFT;

/**
 * One version of the report. In the fixture mode the job writes the fallback report: the service builds it from the
 * frozen dossier and stores it. In the live mode the job writes the report with the writer that the configuration of
 * the run selected (spec.md §5.3), and the service stores its draft and its artifact with `report.completed`.
 *
 * Two deliveries of one record can run at the same time, with no knowledge of each other. Each delivery names the
 * version of its draft before its first chunk. The delivery that a newer delivery superseded stores nothing, and the
 * service refuses its chunks that come after the start of the newer version (the job adapter ends the delivery as one
 * that lost its claim). The delivery that comes late starts no draft: it gives the result of the report that another
 * delivery stored.
 */
const synthesizeJob: Job = async ({ run, task, operations, providers, call, now }) => {
  const minimumVersion = versionOf(task);
  if (providers.writers === null) {
    const draft = await operations.writeFallbackReport(run.id, { version: minimumVersion });
    return { version: draft.version, origin: draft.origin, completion: draft.completion, chars: [...draft.text].length };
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
    draft: { mode: run.request.mode, version },
    identity: { id: `report_${randomUUID()}`, createdAt: new Date(now()).toISOString() },
    onChunk: deltas.push,
  });
  await deltas.close();
  if (!result.success) {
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

/** The verification: the service checks the citations of the latest draft and stores the report with its event. */
const verifyJob: Job = async ({ run, operations, call, now }) => {
  if (now() >= call().deadlineMs) throw new ServiceError('report_refused', 'The time limit for verification passed.');
  const report = await operations.verifyReport(run.id);
  return { artifactId: report.id, version: report.version, verificationStatus: report.verificationStatus, revised: report.revised };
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

function isBudgetRefusal(error: unknown): boolean {
  return error instanceof ProviderError && error.code === 'ledger_unavailable' &&
    error.cause instanceof ProviderError && error.cause.detail === 'run_budget';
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
      const until = stageEndOf(taskType, run, synthesisStartedAt);
      // The writer uses the time left before verification. Its adapter can set a shorter timeout.
      const budgetMs = taskType === 'research.synthesize' ? Number.POSITIVE_INFINITY : deps.settings.callBudgetMs;
      let outcome: TaskOutcome;
      try {
        outcome = {
          ok: true,
          result: await job({ run, task, operations: deps.operations, providers: deps.providers, call: callOf(task, deps, controller, until, budgetMs), now: deps.now }),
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
