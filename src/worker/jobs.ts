import { randomUUID } from 'node:crypto';
import { CancelledTask, FailedTask, type TaskContext } from 'absurd-sdk';
import {
  PASSAGE_TEXT_CHARS,
  hasUnstorableText,
  type CandidateClaimInput,
  type EvidenceRejection,
  type PassageInput,
  type SourceCapture,
  type SourceSnapshot,
} from '../research/evidence/index';
import type { ResearchRun } from '../research/runs/index';
import type { CallContext, ExtractionResult, ResearchModel, RetrievalAttempt, RetrievalPolicy } from '../providers/index';
import { excerptSnapshotOf, ProviderError, uniqueQueries } from '../providers/index';
import { ServiceError, type ResearchOperations, type StoredTask, type TaskOutcome, type TaskState } from '../service/index';
import type { JobTaskType } from './keys';
import { Lease } from './lease';
import type { TaskParameters } from './pools';
import { describeError, type WorkerLog, type WorkerSettings } from './settings';

/** The providers of a worker process: one retrieval policy and one research model. */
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
}

const ENDED: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];
/** The errors of the service for which a new attempt can succeed. */
const RETRYABLE_SERVICE_CODES: ReadonlySet<string> = new Set(['unavailable', 'conflict']);
/** The extraction of a branch that has no passage to read. */
const NO_CLAIMS: ExtractionResult = { claims: [] };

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
}

type Job = (work: JobWork) => Promise<Readonly<Record<string, unknown>>>;

/** What a branch task investigates: the branch, its objective, its queries and the round of the search (1 or 2). */
interface BranchInput {
  branchId: string;
  objective: string;
  queries: string[];
  round: number;
}

function branchInputOf(task: StoredTask): BranchInput {
  const input = task.input;
  const branchId = input?.branchId;
  const objective = input?.objective;
  const queries = input?.queries;
  if (typeof branchId !== 'string' || typeof objective !== 'string' || !Array.isArray(queries) || queries.some((query) => typeof query !== 'string')) {
    throw new ServiceError('conflict', `The input of the branch task "${task.taskKey}" of run "${task.runId}" has no branch, no objective or no queries.`);
  }
  return { branchId, objective, queries: queries as string[], round: typeof input?.round === 'number' ? input.round : 1 };
}

function versionOf(task: StoredTask): number {
  const version = task.input?.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ServiceError('conflict', `The input of the task "${task.taskKey}" of run "${task.runId}" has no version of the report.`);
  }
  return version;
}

/** The plan of the run. The result has the identifiers of the branches, so that a reader of the task sees what it did. */
const planJob: Job = async ({ run, operations, providers, call }) => {
  const plan = await providers.research.plan(run.request.topic, call());
  const { changed } = await operations.setPlan(run.id, { plan });
  return { branchIds: plan.branches.map((branch) => branch.id), requiredQuestions: plan.requiredQuestions.length, changed };
};

/**
 * One branch: a search for each query, the claims of the sources, the batch of evidence with the key of the task, and
 * the analysis of the branch (spec.md §4.3, §4.4). The batch has the capture and one passage of each search result.
 */
const branchJob: Job = async ({ run, task, operations, providers, call }) => {
  const input = branchInputOf(task);
  const sources: SourceCapture[] = [];
  const passages: PassageInput[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let duplicates = 0;
  let refusedByBudget = 0;
  const retrieval: RetrievalAttempt[] = [];
  // spec.md §4.4: normalized queries are deduplicated before dispatch, and the fast modes serve most calls. The task
  // input states no material gap, so each search is in the mode `fast`.
  for (const query of uniqueQueries(input.queries)) {
    const outcome = await providers.retrieval.retrieve({ query }, call());
    skipped += outcome.refused;
    duplicates += outcome.duplicates;
    if (outcome.refusedBy === 'budget') refusedByBudget += 1;
    retrieval.push(...outcome.attempts);
    for (const result of outcome.results) {
      const snapshot = excerptSnapshotOf(
        result,
        { runId: run.id, retrievedAt: result.retrievedAt, provider: result.provider },
        { provider: result.provider, operation: 'search' },
      );
      // The evidence ledger keeps a source once for its identifier. The policy removed the repetitions of one answer.
      // A result of another query, or another capture of a link, can name a source that is in the batch.
      if (seen.has(snapshot.id)) continue;
      seen.add(snapshot.id);
      sources.push({ snapshot, content: result.snippet });
      passages.push({ key: `p${passages.length}`, sourceId: snapshot.id, text: result.snippet });
    }
  }
  // The text of each passage goes with the sources. A source snapshot has no text, and a hosted model reads no store.
  // The model reads only a passage that the ledger accepts: the ledger refuses a longer text and a text with U+0000 or
  // a lone surrogate, in the passage or in the snapshot of its source, and a hosted model has its own limit for the
  // text of a passage. One long search result must not fail the call. The batch keeps every search result, so the
  // result of the task names each value that the service refuses.
  const storable = new Set(sources.filter(({ snapshot }) => storableSnapshot(snapshot)).map(({ snapshot }) => snapshot.id));
  const readable = passages.filter(
    (passage) => storable.has(passage.sourceId) && [...passage.text].length <= PASSAGE_TEXT_CHARS && !hasUnstorableText(passage.text),
  );
  const readableSources = new Set(readable.map((passage) => passage.sourceId));
  const extraction =
    readable.length === 0
      ? NO_CLAIMS
      : await providers.research.extract(
          { question: run.request.topic, objective: input.objective, sources: sources.filter(({ snapshot }) => readableSources.has(snapshot.id)).map(({ snapshot }) => snapshot), passages: readable },
          call(),
        );
  const passageOf = new Map(passages.map((passage) => [passage.sourceId, passage.key]));
  const candidates: CandidateClaimInput[] = extraction.claims.map((claim, index) => ({
    key: `c${index}`,
    text: claim.text,
    kind: 'fact',
    requiredQuestionIds: [],
    evidence: [{ passageKey: passageOf.get(claim.sourceId) ?? '', relation: 'supports' }],
  }));
  // The batch has the key of the task. A second delivery of the task gives `duplicate` and changes nothing.
  const recorded = await operations.recordEvidence(run.id, {
    taskKey: task.taskKey,
    branchId: input.branchId,
    sources,
    passages,
    candidates,
  });
  const analysis = await providers.research.analyze(
    { objective: input.objective, contextSummary: contextSummaryOf(sources.length, recorded) },
    call(),
  );
  // The store cannot keep a text with U+0000 or a lone surrogate, and the result of the task goes to the store. Such a
  // follow-up query and such notes stay out of the result.
  return {
    round: input.round,
    sources: sources.length,
    outcome: recorded.outcome,
    accepted: recorded.accepted,
    rejected: recorded.rejected.map(({ path, code }: EvidenceRejection) => ({ path, code })),
    followUpQueries: analysis.followUpQueries.filter((query) => !hasUnstorableText(query)),
    notes: hasUnstorableText(analysis.notes) ? '' : analysis.notes,
    skipped,
    duplicates,
    refusedByBudget,
    retrieval,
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

/** One version of the draft without a report writer: the service builds it from the frozen dossier and stores it. */
const synthesizeJob: Job = async ({ run, task, operations }) => {
  const draft = await operations.writeFallbackReport(run.id, { version: versionOf(task) });
  return { version: draft.version, origin: draft.origin, completion: draft.completion, chars: [...draft.text].length };
};

/** The verification: the service checks the citations of the latest draft and stores the report with its event. */
const verifyJob: Job = async ({ run, operations }) => {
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

/** The outcome of a failure. The record keeps codes and locations. It keeps no text of an answer of a provider. */
function failureOf(error: unknown, log: WorkerLog): TaskOutcome {
  if (error instanceof ProviderError) {
    return {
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
    };
  }
  if (error instanceof ServiceError) {
    return { ok: false, error: { code: error.code, ...(error.path === '' ? {} : { path: error.path }), retryable: RETRYABLE_SERVICE_CODES.has(error.code) } };
  }
  log.error('A job ended with an error that has no type of the application.', { error: describeError(error) });
  return { ok: false, error: { code: 'internal_error', retryable: true } };
}

function isConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'conflict';
}

/**
 * Makes the handler of one kind of job. The handler is the job adapter (spec.md §9): it reads the record of the task,
 * calls the providers, and writes each result through the operations of the service.
 *
 * - A task that ended gives its stored outcome, and the handler does no work.
 * - The run ended: the handler closes the task with `run_terminal`. It does no work, and nothing is retried.
 * - The handler lost its claim during its work: it gives the error of Absurd to Absurd and writes no outcome. The
 *   attempt that has the claim now, or the reconciler, ends the record.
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
      // the next ones keep it while the handler waits for a lock of the database or does its work.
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
      const { run } = await deps.operations.loadRun(runId);
      const controller = new AbortController();
      lease.onCancel(() => controller.abort());
      let outcome: TaskOutcome;
      try {
        outcome = { ok: true, result: await job({ run, task, operations: deps.operations, providers: deps.providers, call: callOf(task, deps, controller) }) };
      } catch (error) {
        // A lost claim is not a failure of the task. The error of Absurd ends the handler, and nothing is written:
        // the attempt that has the claim now does the work.
        lease.assertAlive();
        outcome = failureOf(error, deps.log);
      }
      // The work ended. The outcome is written also when the claim ended during the work: an attempt that comes
      // later then sees the outcome and does no work again.
      try {
        await deps.operations.endTask(runId, taskKey, outcome);
      } catch (error) {
        // The record ended before this handler, for example when the reconciler closed it. The outcome is in the log.
        if (!isConflict(error)) throw error;
        deps.log.warn('The record of a task ended before its handler wrote the outcome.', { runId, taskKey });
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

function callOf(task: StoredTask, deps: JobHandlerDependencies, controller: AbortController): () => CallContext {
  // The identifiers have at most 128 characters. A task key that is longer gives the number of its record.
  const taskId = task.taskKey.length <= 128 ? task.taskKey : `${task.taskType}:${task.id}`;
  return (): CallContext => ({
    runId: task.runId,
    taskId,
    traceId: randomUUID(),
    deadlineMs: deps.now() + deps.settings.callBudgetMs,
    reservationId: randomUUID(),
    signal: controller.signal,
  });
}
