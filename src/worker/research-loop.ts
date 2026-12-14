import { distinctSourceCount, hasMeaningfulEvidence, isAssumptionCard, type EvidenceLedger } from '../research/evidence/index';
import { MATERIAL_IMPORTANCE, coverageState, materialQuestions } from '../research/evidence/material';
import { finalizationDeadlineOf, synthesisDeadlineOf } from '../research/runs/presets';
import {
  QUERY_PURPOSES,
  fallbackPlan,
  fitQuery,
  initialBranchesOf,
  queryPurposeOf,
  queryPurposesOf,
  researchTimeWindow,
  type DossierStopReason,
  type QueryPurpose,
  type ResearchPlan,
  type ResearchRun,
  type RunStopReason,
  type TerminalRunStatus,
} from '../research/runs/index';
import type { ReportArtifact, ReportDraft } from '../research/reports/index';
import { intentByFilter, normalizeQuery } from '../providers/index';
import type { RoundContext, RoundDecision, RunEventPayload, RunLoop, StoredTask, TaskIntent, TaskState } from '../service/index';
import { stepAdversarial, type AdversarialStep } from './adversarial-work';
import { SPECULATIVE_BRANCH_ID, type BranchInput } from './jobs';
import { jobTaskKey } from './keys';
import { intakeLabels } from './decisions';
import { isRatingTask } from './followup';
import { stepFollowUps } from './followup-work';
import { rateLimitWaitOf, researchAdmission, taskOpen, type SearchProviders } from './research-admission';
import { WORKER_SETTINGS } from './settings';
import { isVerificationTask } from './verification';

const DEFAULT_MAX_ATTEMPTS = 3;
type Phase = Extract<RunEventPayload, { type: 'run.phase' }>['phase'];
const TASK_ENDED: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];
/** The task types that plan, search and extract. The research of a run stops when each of their records ended. */
const RESEARCH_TYPES: readonly string[] = ['research.plan', 'research.branch'];
export { MATERIAL_IMPORTANCE };

/**
 * The reasons of the terminal events and statuses of a run that the loop decides. Each one is a text for a user: it
 * names no queue, no task key and no error code (spec.md §2.1, §7.3). The record of the task and the ledger of the
 * attempts keep that data.
 */
export const TERMINAL_REASONS = Object.freeze({
  noEvidence: 'The research found no meaningful evidence, so there is no report.',
  /** Each task of the research failed on a call that its provider did not complete. The evidence is not the cause. */
  researchProvider: 'A provider did not complete the calls of the research, so the research found no evidence, and there is no report.',
  /** A limit stopped the research before it found meaningful evidence. The snapshot of a run states the cause of its end in its stop reason alone. */
  researchDeadline: 'The time limit of the research ended before it found meaningful evidence, so there is no report.',
  researchBudget: 'The research reached a limit on work or on spend before it found meaningful evidence, so there is no report.',
  noReport: 'The report writer could not write the report.',
  /** The reason states the limit, because the stop reason of the run is its only other statement (spec.md §8.3). */
  writerBudget: 'The spend limit of the run refused the call of its report writer, so there is no report.',
  /** A limit stopped the checks of the claims of the report. The reason states the limit, as for the writer. */
  verifyBudget: 'The spend limit of the run stopped the checks of the report, so there is no verified report.',
  wallClock: 'The time limit of the run ended before its report was ready.',
  notVerified: 'The report of the run did not pass its verification.',
  /** The report exists and is partial, because its checks hedged or removed a statement of the executive summary, or because they left material statements that no judgment settled. */
  claimsUnverified: 'the checks of the claims in its verification changed a statement of the executive summary, or could not settle a material statement',
});

type JobType = 'research.plan' | 'research.branch' | 'research.synthesize' | 'research.verify';

/** The phase and the counts of a run that the loop publishes when they change. */
type Progress = {
  readonly phase: Phase;
  readonly activeBranches: number;
  readonly sourcesExamined: number;
  readonly findings: number;
};

/** How one unit of work stands after a round. */
type WorkStep =
  /**
   * A task of the work did not end, or the round admitted an attempt. `wakeAt` is the time at which a refusal of the
   * provider lets the next attempt start, when the round admitted none for that cause.
   */
  | { readonly state: 'open'; readonly admitted: boolean; readonly wakeAt?: number }
  /** The last attempt of the work succeeded. */
  | { readonly state: 'ended'; readonly task: StoredTask }
  /** The last attempt of the work failed or was cancelled, and the work has no attempt left. */
  | { readonly state: 'gave_up'; readonly task: StoredTask };

/** One unit of work: its records, and the intent of its attempt number `attempt`. */
interface Work {
  readonly taskType: JobType;
  /** The records of the work, in the order of admission. */
  readonly tasks: readonly StoredTask[];
  intentOf: (attempt: number) => TaskIntent;
}

/**
 * What the branch work of a run stated, for its limits (spec.md §4.6). A record that a coordinator cancelled before
 * its start states nothing. A record that started states its queries, also when a coordinator cancelled it later: its
 * searches left the process.
 */
interface SearchUse {
  /** The branches of the plan that have a task in the run. A follow-up round of a branch adds no branch. */
  readonly branches: Set<string>;
  /** The search requests that the records state. A new attempt states the queries of its work again. */
  requests: number;
  /** The normalized queries that the records state. A query of a run goes to one task. */
  readonly queries: Set<string>;
  /** The branch tasks that stated something. Each task makes at least one search request. */
  tasks: number;
}

export interface ResearchLoopOptions {
  /** The number of attempts of one unit of work before the loop gives the work up. The default is 3. */
  maxAttempts?: number;
  /**
   * The branch tasks of the run that are open at the same time, and that the loop admits in one round. The default is
   * the size of the pool of the branch tasks of the worker.
   */
  branchConcurrency?: number;
  /** `true` when the decisions of the worker can rate a gap: a follow-up then waits for the ratings of its gaps. */
  scoreGaps?: boolean;
  /**
   * The search provider of each purpose of a query. An estimate then reads the measurements of that provider, and a
   * refusal of that provider holds its searches. The default names no provider: an estimate reads each measurement, and
   * a refusal of any provider holds the searches.
   */
  searchProviders?: SearchProviders;
  /**
   * `true` when the decisions of the worker can judge a claim and a passage. The loop then admits a verification of the
   * sources that the branches flag and of the pivotal claims, and one independent branch for each investigation that a
   * verification states (spec.md §4.3, §4.5).
   */
  verify?: boolean;
  /**
   * `true` when the decisions of the worker can screen the entailment of a citation. The job `research.verify` then
   * checks the claims of the draft, and the run ends only when that pass stored its result. Without it, the citation
   * checks of the report domain are the whole verification.
   */
  checkClaims?: boolean;
}

/**
 * The time at which the research of the run ends, in UTC milliseconds. The limits of a run are instants on the clock of
 * the process that made the run. The worker compares them with its own clock, so the hosts keep one time (spec.md §7.2).
 */
export const researchEndOf = (run: ResearchRun): number => Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs;

/** The time at which the wall clock of the run ends, in UTC milliseconds. */
export const wallClockEndOf = (run: ResearchRun): number => Date.parse(run.createdAt) + run.configuration.limits.maxWallClockMs;

/** The search of the speculative branch of a run: the question itself, as one `broad` query (spec.md §4.2). */
export function speculativeInput(run: ResearchRun): BranchInput {
  const topic = run.request.topic;
  const window = researchTimeWindow(topic, run.createdAt);
  const query = window === undefined ? topic : `${topic} Event dates: ${window.start.slice(0, 10)} through ${window.end.slice(0, 10)} UTC.`;
  return { branchId: SPECULATIVE_BRANCH_ID, objective: topic, queries: [fitQuery(query)], queryPurposes: ['broad'], round: 1, speculative: true };
}

/** The coverage of the plan is adequate when each required question has a claim with support (spec.md §4.6). */
export function coverageAdequate(ledger: EvidenceLedger): boolean {
  const questions = materialQuestions(ledger);
  return questions.length > 0 && questions.every(({ id }) => coverageState(ledger, id) === 'covered');
}

/** The cards of the claims of a run. The cards of the assumptions of the plan are not findings. */
function findingsOf(ledger: EvidenceLedger | null): number {
  return ledger?.cards.filter((card) => !isAssumptionCard(card)).length ?? 0;
}

/** The sources of a run that a client counts (spec.md §2.1: "distinct sources examined"): each page once. */
function sourcesExaminedOf(ledger: EvidenceLedger | null): number {
  return distinctSourceCount(ledger?.sources ?? []);
}

/** `true` when a required question of the plan that is material to the answer has no evidence or has a conflict. */
export function hasMaterialGap(ledger: EvidenceLedger): boolean {
  return materialQuestions(ledger).some(({ id }) => coverageState(ledger, id) !== 'covered');
}

/** A dossier has no stop reason `low_expected_value` (spec.md §6): its research stopped with what it found. */
function dossierReason(stopReason: RunStopReason | undefined): DossierStopReason {
  return stopReason !== undefined && stopReason !== 'low_expected_value' ? stopReason : 'sufficient';
}

const LIMIT_CAUSES: Readonly<Partial<Record<RunStopReason, string>>> = {
  deadline: 'its time limit',
  budget: 'its research budget',
  user_finalize: 'the request of a client',
};

/**
 * How a run ends, and the text of its terminal event. The status agrees with the report (spec.md §5.3, §7.3): a run
 * is `completed` only when a writer wrote the report, the pass of its verification ended, and its artifact is
 * `verified`. The report is `partial` when the checks of the claims found material statements that stayed unsupported
 * or unsettled, when the fallback built it, when its artifact is `partial`, or when a limit stopped the research with
 * a material gap.
 */
export function terminalOf(run: ResearchRun, draft: ReportDraft, report: ReportArtifact, ledger: EvidenceLedger): { status: TerminalRunStatus; reason?: string } {
  const cause = run.stopReason !== undefined && run.stopReason in LIMIT_CAUSES && hasMaterialGap(ledger) ? LIMIT_CAUSES[run.stopReason] : undefined;
  if (draft.origin === 'writer' && report.verificationStatus === 'verified' && cause === undefined) return { status: 'completed' };
  const checksFailed = draft.origin === 'writer' && draft.completion === 'complete' && report.verificationStatus === 'partial' &&
    draft.verification?.status === 'finished' && draft.verification.claims !== undefined;
  const why = cause !== undefined ? `the research stopped at ${cause} with a gap in the coverage`
    : checksFailed ? TERMINAL_REASONS.claimsUnverified
    : draft.origin === 'writer' ? 'the writer stopped before the end of the draft' : 'a report writer did not write it';
  return { status: 'partial', reason: `The report is partial, because ${why}.` };
}

/**
 * The reason of a run that fails because its dossier has no meaningful evidence (spec.md §7.3: "No meaningful
 * evidence"). A limit that stopped the research is the cause of the failure, so the reason states that limit. The
 * deadline of the research counts from the creation of the run, and it includes the time of the run in the queue.
 * A run that no limit stopped fails with the reason of the evidence alone, unless each task of its research failed
 * on a call that a provider did not complete (spec.md §7.3: "Research model unavailable"). The providers are then
 * the cause, and the reason states them. `tasks` holds the records of the tasks of the run.
 */
export function noEvidenceReasonOf(stopReason: RunStopReason | undefined, tasks: readonly StoredTask[]): string {
  if (stopReason === 'deadline') return TERMINAL_REASONS.researchDeadline;
  if (stopReason === 'budget') return TERMINAL_REASONS.researchBudget;
  return researchFailedAtProviders(tasks) ? TERMINAL_REASONS.researchProvider : TERMINAL_REASONS.noEvidence;
}

/**
 * `true` when at least one task of the research ended, and each one that ended failed with an error of a call that
 * its provider did not complete. Such a call gave no usable result, so the providers kept the research from its
 * evidence. A record of a rating or of a verification is not a task of the research: it needs evidence that a run
 * without evidence has.
 */
function researchFailedAtProviders(tasks: readonly StoredTask[]): boolean {
  const ended = tasks.filter((task) => RESEARCH_TYPES.includes(task.taskType) && !isRatingTask(task) && !isVerificationTask(task) && TASK_ENDED.includes(task.state));
  return ended.length > 0 && ended.every((task) => task.state === 'failed' && PROVIDER_FAILURES.has(String(task.error?.code)));
}

/** The codes of an error of a call that reached its provider and that gave no usable result. */
const PROVIDER_FAILURES: ReadonlySet<string> = new Set(['provider_rejected', 'authentication_failed', 'rate_limited', 'provider_unavailable', 'timeout', 'invalid_response']);

function latestOf(tasks: readonly StoredTask[]): StoredTask | undefined {
  return tasks.reduce<StoredTask | undefined>((last, task) => (last === undefined || task.attempt > last.attempt ? task : last), undefined);
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function purposesOf(value: unknown): QueryPurpose[] {
  return stringsOf(value).filter((purpose): purpose is QueryPurpose => (QUERY_PURPOSES as readonly string[]).includes(purpose));
}

/** The input of a record of a branch task, as the job adapter reads it. */
function branchInputOf(task: StoredTask): BranchInput {
  const input = task.input ?? {};
  return {
    branchId: String(input.branchId),
    objective: String(input.objective),
    queries: stringsOf(input.queries),
    ...(Array.isArray(input.queryPurposes) ? { queryPurposes: purposesOf(input.queryPurposes) } : {}),
    ...(Array.isArray(input.requiredQuestionIds) ? { requiredQuestionIds: stringsOf(input.requiredQuestionIds) } : {}),
    ...(typeof input.gap === 'string' ? { gap: input.gap } : {}),
    ...(input.searchMode === 'fast' ? { searchMode: 'fast' } : {}),
    ...(input.critical === true ? { critical: true } : {}),
    round: typeof input.round === 'number' ? input.round : 1,
    ...(input.speculative === true ? { speculative: true } : {}),
    ...(input.adversarial === true ? { adversarial: true } : {}),
    ...(typeof input.investigation === 'string' ? { investigation: input.investigation } : {}),
  };
}

/** The clock of a round, and the time by which an attempt of a unit of work must start. */
interface RetryWindow {
  readonly now: number;
  readonly deadline: number;
}

/**
 * The next step of one unit of work. The round admits the first attempt when no record of the work exists, and the next
 * attempt when the last one failed, can succeed again and has attempts left. A record that did not end keeps the work
 * open. One task of a unit runs at a time.
 *
 * With `window`, a refusal of the provider with `rate_limited` holds the next attempt until the delay that the provider
 * stated ends (spec.md §7.2). The round admits nothing and states the time of the wake. The work gives up when the
 * delay ends at or after the deadline of the window, because no attempt can start in time.
 */
async function stepWork(context: RoundContext, work: Work, maxAttempts: number, window?: RetryWindow): Promise<WorkStep> {
  const latest = latestOf(work.tasks);
  if (latest === undefined) {
    await context.admit(work.intentOf(1));
    return { state: 'open', admitted: true };
  }
  if (!TASK_ENDED.includes(latest.state)) return { state: 'open', admitted: false };
  if (latest.state === 'failed' && latest.attempt < maxAttempts && latest.error?.retryable !== false) {
    if (window !== undefined) {
      const wait = rateLimitWaitOf(latest.error ?? undefined);
      const readyAt = wait === undefined ? 0 : Date.parse(latest.completedAt ?? '') + wait;
      if (readyAt > window.now) {
        if (readyAt >= window.deadline) return { state: 'gave_up', task: latest };
        return { state: 'open', admitted: false, wakeAt: readyAt };
      }
    }
    await context.admit(work.intentOf(latest.attempt + 1));
    return { state: 'open', admitted: true };
  }
  return latest.state === 'succeeded' ? { state: 'ended', task: latest } : { state: 'gave_up', task: latest };
}

function tasksOfType(context: RoundContext, taskType: JobType, belongs: (task: StoredTask) => boolean = () => true): StoredTask[] {
  return context.tasks.filter((task) => task.taskType === taskType && belongs(task));
}

/** The rounds of one branch of a run: its identifier and its number in the branch. */
const inBranch = (branchId: string, round: number) => (task: StoredTask): boolean => task.input?.branchId === branchId && task.input?.round === round;

function branchWork(run: ResearchRun, context: RoundContext, input: BranchInput, branchId: string, round: number): Work {
  return {
    taskType: 'research.branch',
    tasks: tasksOfType(context, 'research.branch', inBranch(branchId, round)),
    intentOf: (attempt) => ({ runId: run.id, taskType: 'research.branch', taskKey: jobTaskKey('research.branch', run.id, input, attempt), attempt, input: { ...input } }),
  };
}

/** What the branch work of a run stated, in the order of admission. */
function searchUseOf(context: RoundContext): SearchUse {
  const use: SearchUse = { branches: new Set(), requests: 0, queries: new Set(), tasks: 0 };
  for (const task of context.tasks) {
    if (task.taskType !== 'research.branch' || (task.state === 'cancelled' && task.startedAt === null)) continue;
    use.tasks += 1;
    use.branches.add(String(task.input?.branchId));
    const queries = stringsOf(task.input?.queries);
    use.requests += queries.length;
    for (const query of queries) use.queries.add(normalizeQuery(query));
  }
  return use;
}

/** The room that the limit of search requests of the run leaves. */
const requestRoom = (use: SearchUse, limit: number): number => Math.max(0, limit - use.requests);

/** The queries that no unit of the run states. */
function freeQueries(queries: readonly string[], use: SearchUse): string[] {
  const seen = new Set<string>();
  return queries.filter((query) => {
    const key = normalizeQuery(query);
    if (use.queries.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The evidence that the research retrieved before the plan, for the deterministic plan: one item for each source. */
function evidenceOf(ledger: EvidenceLedger | null): { title: string; text: string }[] {
  if (ledger === null) return [];
  const passages = new Map<string, string[]>();
  for (const passage of ledger.passages) passages.set(passage.sourceId, [...(passages.get(passage.sourceId) ?? []), passage.text]);
  return ledger.sources.map((source) => ({ title: source.title, text: (passages.get(source.id) ?? []).join(' ') }));
}

/**
 * The research loop of the coordinator (spec.md §4.1 to §4.6, §9). The worker process runs it by default.
 *
 * The loop keeps no state of its own. Each round reads the run, the ledger of its evidence and the records of its
 * tasks, so a coordinator that starts again after a crash goes on where the committed state stands. A round runs in
 * one transaction: it calls no provider and it waits for nothing. The jobs of the workers call the providers.
 *
 * 1. The research starts with one broad speculative search from the question and with the planning task at the same
 *    time. A plan that failed gives way to the deterministic plan, which needs no model and no clarification.
 * 2. While the run is in research, the loop admits the first round of each branch of the plan, and then a follow-up
 *    task for a material gap in the coverage, in the order of the priority of the gap (spec.md §4.6). A query of the
 *    run goes to one task. The limits of the run bound the branches, the tasks, the search requests and the rounds of
 *    a branch, and the loop admits no more branch tasks at one time than the pool of the worker runs.
 * 3. The research stops when each material question has adequate evidence, at its deadline, or when no useful work
 *    fits the limits. The admission closes at the stop. A branch task that no worker started is cancelled, because its
 *    searches can no longer change the coverage. A branch task that a worker started ends, and then the dossier
 *    freezes.
 * 4. A dossier without meaningful evidence fails the run. Its reason states the limit that stopped the research, when
 *    a limit stopped it, and the providers, when each task of the research failed on a call to a provider. Each other
 *    run gets a draft and its verification, and the terminal status agrees with the report.
 */
export function createResearchLoop(options: ResearchLoopOptions = {}): RunLoop {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const concurrency = Math.max(1, options.branchConcurrency ?? WORKER_SETTINGS.concurrency['research.branch']);

  /**
   * Stops the research tasks that did not end (spec.md §4.6: "admission closes at freeze ... obsolete tasks cancelled
   * where possible"). A task that no worker started is cancelled. With `inFlight`, a task that a worker started loses
   * its task in the queue too: its handler ends at its next heartbeat and writes no outcome. The record of that task
   * stays `running` until then, so the round that stops the research at its deadline leaves it to the round that
   * freezes the dossier. Evidence that a task recorded stays for the diagnostics.
   */
  const cancelResearch = async (context: RoundContext, inFlight: boolean): Promise<void> => {
    for (const task of context.tasks) {
      if (RESEARCH_TYPES.includes(task.taskType) && !TASK_ENDED.includes(task.state) && (inFlight || task.state !== 'running')) await context.cancel(task.taskKey);
    }
  };

  /** Publishes the phase and the counts of the run when they changed (spec.md §8.2). The clients read both from the events. */
  const progress = async (context: RoundContext, state: Progress): Promise<void> => {
    const { run, operations } = context;
    const [lastPhase, lastStats] = await Promise.all([operations.lastEvent(run.id, ['run.phase']), operations.lastEvent(run.id, ['run.stats'])]);
    const events: RunEventPayload[] = [];
    if (lastPhase?.type !== 'run.phase' || lastPhase.phase !== state.phase) events.push({ type: 'run.phase', phase: state.phase });
    if (
      lastStats?.type !== 'run.stats' ||
      lastStats.activeBranches !== state.activeBranches ||
      lastStats.sourcesExamined !== state.sourcesExamined ||
      lastStats.findings !== state.findings
    ) {
      events.push({ type: 'run.stats', activeBranches: state.activeBranches, sourcesExamined: state.sourcesExamined, findings: state.findings });
    }
    if (events.length > 0) await operations.publishEvents(run.id, events);
  };

  /** The verification of one version of the draft. A second delivery of the same attempt number changes nothing. */
  const verificationWork = (run: ResearchRun, context: RoundContext, version: number): Work => ({
    taskType: 'research.verify',
    tasks: tasksOfType(context, 'research.verify', (task) => task.input?.version === version),
    intentOf: (attempt) => {
      const objective = { version };
      return { runId: run.id, taskType: 'research.verify', taskKey: jobTaskKey('research.verify', run.id, objective, attempt), attempt, input: objective };
    },
  });

  /** The attempts of the report writer of a run. An attempt states the number of the draft that it starts (spec.md §5.3). */
  const writerWork = (run: ResearchRun, context: RoundContext): Work => ({
    taskType: 'research.synthesize',
    tasks: tasksOfType(context, 'research.synthesize', (task) => task.input?.fallback !== true),
    intentOf: (attempt) => {
      const objective = { version: attempt };
      return { runId: run.id, taskType: 'research.synthesize', taskKey: jobTaskKey('research.synthesize', run.id, objective, attempt), attempt, input: objective };
    },
  });

  /**
   * The fallback report of a run whose report writer could not write the report (spec.md §7.3). The report domain builds
   * it from the frozen dossier, with no model. The input states `cause`: the code of the error of the last attempt of
   * the writer.
   */
  const fallbackWork = (run: ResearchRun, context: RoundContext, cause: string | undefined): Work => {
    const objective = { version: 1, fallback: true, ...(cause === undefined ? {} : { cause }) };
    return {
      taskType: 'research.synthesize',
      tasks: tasksOfType(context, 'research.synthesize', (task) => task.input?.fallback === true),
      intentOf: (attempt) => ({ runId: run.id, taskType: 'research.synthesize', taskKey: jobTaskKey('research.synthesize', run.id, objective, attempt), attempt, input: objective }),
    };
  };

  const research = async (context: RoundContext): Promise<RoundDecision> => {
    const { run, operations, now } = context;
    const { limits } = run.configuration;
    const end = researchEndOf(run);
    const stop = async (reason: RunStopReason): Promise<void> => {
      context.traceResearch?.({ kind: 'stop', reason, remainingMs: Math.max(0, end - now) });
      await operations.stopResearch(run.id, { reason });
    };
    // The deadline ends the research in each state of the plan. The stop keeps its reason `deadline`. The round cancels
    // the research tasks that no worker started in the same transaction as the stop, so no job of the research starts
    // after the deadline. The next round is in synthesis: it cancels the tasks in flight and freezes the dossier.
    if (now >= end) {
      await stop('deadline');
      await cancelResearch(context, false);
      return { action: 'again' };
    }
    // The consolidator of the run (spec.md §4.3). A batch or a plan that arrived after the last consolidation is
    // pending: the round consolidates here, in its own transaction, and the cards of the new evidence go out with it.
    // A round with no new evidence makes no consolidation.
    let ledger = (await operations.loadRun(run.id)).ledger;
    if (ledger?.pending) {
      await operations.consolidateEvidence(run.id);
      ledger = (await operations.loadRun(run.id)).ledger ?? null;
    }
    const use = searchUseOf(context);
    // What the research spent and stated, and what a new task needs (spec.md §4.6). The round reads the attempts of the
    // providers of the run once.
    const admission = researchAdmission(context, (await context.researchAttempts?.()) ?? [], options.searchProviders);
    let budgetStopped = false;
    let timeStopped = false;
    let retryAt = end;
    const newBranches: BranchInput[] = [];
    // A branch serves a question that has no support, or it is the work of the plan that states no question. The tasks
    // of the branches whose questions each have support get no new admission: their work can no longer change the coverage.
    const needed = (ids: readonly string[]) => ids.length === 0 || ledger === null || ids.some((id) => coverageState(ledger!, id) !== 'covered');
    const material = new Set(ledger === null ? [] : materialQuestions(ledger).map(({ id }) => id));
    // The branch tasks that are open: queued, or in a worker. The loop cancels none of them here. Only the round that
    // finds the coverage adequate cancels the tasks that no worker started.
    let active = context.tasks.filter((task) => task.taskType === 'research.branch' && taskOpen(task)).length;

    /**
     * Steps one round of one branch. A round that has no record takes its input from `makeInput`: `null` means that
     * the round needs no task. The limits of the run admit the work: a task needs a free slot of concurrency, a new
     * branch needs room in the limit of branches and in the limit of tasks, and its queries get at most the room that
     * the limit of search requests leaves. Work that a limit refused gets no task, and the run stops with the reason
     * `budget`.
     *
     * With `optional`, the branch is an investigation of the verification (spec.md §4.3). Its question needs no gap,
     * and a limit that refuses the branch changes no stop reason: the investigation is work that the run goes without.
     * The result is `true` when the round admitted a task.
     */
    const stepBranch = async (branchId: string, round: number, makeInput: () => BranchInput | null, optional = false): Promise<boolean> => {
      const tasks = tasksOfType(context, 'research.branch', inBranch(branchId, round));
      const latest = latestOf(tasks);
      const input = latest === undefined ? makeInput() : branchInputOf(latest);
      const trace = (reason: string, estimatedMs?: number): void => context.traceResearch?.({
        kind: optional ? 'investigation' : round > 1 ? 'follow_up' : 'initial',
        reason, branchId, round, remainingMs: end - now,
        ...(estimatedMs === undefined ? {} : { estimatedMs }),
      });
      if (input === null || (!optional && !needed(input.requiredQuestionIds ?? []))) {
        if (latest === undefined) trace(input === null ? 'no_new_queries' : 'covered');
        return false;
      }
      const retry = latest !== undefined && latest.state === 'failed' && latest.attempt < maxAttempts && latest.error?.retryable !== false;
      if (!optional && latest?.state === 'failed' && latest.attempt >= maxAttempts && latest.error?.retryable !== false &&
          input.requiredQuestionIds?.some((id) => material.has(id))) budgetStopped = true;
      if (latest === undefined || retry) {
        // A new task fits the time of its provider and the time of the research (spec.md §4.6). Its searches wait for
        // the delay that a refusal of the provider stated. A task that cannot end before the cutoff gets no worker:
        // its work can no longer contribute to the dossier.
        const estimate = admission.estimate(input.queryPurposes ?? [], input.searchMode ?? (input.gap === undefined ? 'fast' : 'deep'));
        if (estimate.readyAt >= end || Math.max(estimate.readyAt, now) + estimate.latencyMs >= end) {
          trace('cannot_finish_before_cutoff', estimate.latencyMs);
          if (!optional) timeStopped = true;
          return false;
        }
        if (estimate.readyAt > now) {
          trace('provider_backoff', estimate.latencyMs);
          retryAt = Math.min(retryAt, estimate.readyAt);
          return false;
        }
      }
      if ((latest === undefined || retry) && active >= concurrency) {
        trace('concurrency_limit');
        return false;
      }
      // The limits refuse an optional branch without a stop reason.
      const refuse = (reason: string): false => {
        trace(reason);
        if (!optional) budgetStopped = true;
        return false;
      };
      if ((latest === undefined || retry) && use.tasks >= limits.maxSearchRequests) return refuse('task_limit');
      // The limit of branches admits the branches of the plan. A follow-up round of a branch that is in the run is no
      // new branch: the limit of the rounds of a branch bounds it.
      if (latest === undefined && !use.branches.has(branchId) && use.branches.size >= limits.maxBranches) return refuse('branch_limit');
      // A retry makes the requests of the attempt that failed, so it takes their room in its place.
      if (retry && input.queries.length > requestRoom(use, limits.maxSearchRequests) + stringsOf(latest?.input?.queries).length) return refuse('query_limit');
      const step = await stepWork(context, branchWork(run, context, input, branchId, round), maxAttempts);
      if (step.state !== 'open' || !step.admitted) return false;
      if (round === 1 || optional) trace('admitted');
      active += 1;
      use.tasks += 1;
      use.requests += input.queries.length;
      newBranches.push(input);
      if (latest === undefined) {
        // The queries of the new task are in the run. A later task of this round states none of them.
        use.branches.add(branchId);
        for (const query of input.queries) use.queries.add(normalizeQuery(query));
      }
      return true;
    };

    // The verification of the evidence and the investigations that it asks for (spec.md §4.3, §4.5). A round calls the
    // step once here. A round after which no branch work is open calls it again with `final`.
    const adversarial = async (final: boolean): Promise<AdversarialStep> =>
      stepAdversarial({
        context,
        ledger,
        cutoff: end,
        verify: options.verify === true,
        maxAttempts,
        final,
        freeQueries: (queries) => freeQueries(queries, use),
        queryRoom: () => requestRoom(use, limits.maxSearchRequests),
        hasSlot: () => active < concurrency,
        investigate: (input) => stepBranch(input.branchId, input.round, () => input, true),
      });

    if (ledger !== null && coverageAdequate(ledger)) {
      // Each material question has adequate evidence, so the admission is closed and the dossier freezes as soon as
      // the tasks in flight end (spec.md §4.6). A rating has no evidence to add. A branch task that no worker started
      // makes searches that can no longer change the coverage: the round cancels it (spec.md §4.6: "Skip redundant or
      // queued work when it can no longer contribute"). A task that a worker started ends: its searches are in flight,
      // the run pays for them, and their evidence is corroboration. Only those tasks stay open, with the branches of
      // the investigations: a verdict of the verification can state that a claim of high impact is wrong or that it
      // conflicts with a source, and an independent search then changes what the report can state.
      for (const task of context.tasks) {
        if (isRatingTask(task) && !TASK_ENDED.includes(task.state)) await context.cancel(task.taskKey);
      }
      const open = context.tasks.filter((task) => task.taskType === 'research.branch' && !TASK_ENDED.includes(task.state));
      for (const task of open) {
        if (task.state !== 'running' && task.input?.adversarial !== true) await context.cancel(task.taskKey);
      }
      const inFlight = open.filter((task) => task.state === 'running' || task.input?.adversarial === true).length;
      // The verification ends its work on the state of the ledger before the dossier freezes.
      const verification = await adversarial(true);
      if (inFlight > 0 || verification.open || verification.admitted > 0) {
        await progress(context, { phase: 'investigating', activeBranches: inFlight, sourcesExamined: sourcesExaminedOf(ledger), findings: findingsOf(ledger) });
        return { action: 'wait', deadlineAt: new Date(Math.min(end, verification.wakeAt)).toISOString() };
      }
      await stop('sufficient');
      return { action: 'again' };
    }

    // The speculative search starts with the planning task, and each one ends without the other (spec.md §4.2).
    await stepBranch(SPECULATIVE_BRANCH_ID, 1, () => speculativeInput(run));

    let plan = ledger?.plan;
    let plannedRun = run;
    if (plan === undefined) {
      // The objective of the plan is the question of the run.
      const objective = run.request.topic;
      const planning = await stepWork(
        context,
        {
          taskType: 'research.plan',
          tasks: tasksOfType(context, 'research.plan', (task) => !isRatingTask(task) && !isVerificationTask(task)),
          intentOf: (attempt) => ({ runId: run.id, taskType: 'research.plan', taskKey: jobTaskKey('research.plan', run.id, objective, attempt), attempt, input: { question: objective } }),
        },
        maxAttempts,
      );
      if (planning.state === 'gave_up') {
        // The plan failed or it took too long. The deterministic plan needs no model, and the run keeps its assumption.
        plan = fallbackPlan({ question: run.request.topic, evidence: evidenceOf(ledger) });
        await operations.setPlan(run.id, { plan, classification: intakeLabels(intentByFilter(run.request.topic)) });
        await operations.consolidateEvidence(run.id);
        const loaded = await operations.loadRun(run.id);
        ledger = loaded.ledger;
        if (ledger !== null) for (const { id } of materialQuestions(ledger)) material.add(id);
        plannedRun = loaded.run;
      } else {
        await progress(context, { phase: 'discovering', activeBranches: active, sourcesExamined: sourcesExaminedOf(ledger), findings: findingsOf(ledger) });
        return { action: 'wait', deadlineAt: new Date(end).toISOString() };
      }
    }
    if (ledger === null) return { action: 'again' };
    const evidence = ledger;

    // The run is in research here: its status is `researching`, and no request to finalize waits. A finalize or a
    // cancel takes the lock of the run row, so it waits for this round. The next round then reads the new status and
    // admits nothing (spec.md §4.6: "admission closes at freeze").
    const planBranches = initialBranchesOf(plannedRun, plan);
    if (planBranches.length < plan.branches.length &&
        (planBranches.length === limits.maxBranches - 1 || planBranches.length === limits.maxSearchRequests - 1)) budgetStopped = true;
    for (const branch of planBranches) {
      const purposes = queryPurposesOf(branch);
      await stepBranch(branch.id, 1, () => {
        // The limit of search requests can cut the queries of a branch, or refuse the branch.
        const free = freeQueries(branch.queries, use);
        const queries = free.slice(0, requestRoom(use, limits.maxSearchRequests));
        if (queries.length < free.length) budgetStopped = true;
        if (queries.length === 0) return null;
        return {
          branchId: branch.id,
          objective: branch.objective,
          queries,
          queryPurposes: queries.map((query) => purposes[branch.queries.indexOf(query)] ?? queryPurposeOf(query, branch)),
          requiredQuestionIds: [...branch.requiredQuestionIds],
          // A branch that tests a hypothesis, or that serves a material question, is critical: its search is hedged.
          ...(branch.hypothesis !== undefined || branch.requiredQuestionIds.some((id) => material.has(id)) ? { critical: true } : {}),
          round: 1,
        };
      });
    }

    const followUps = await stepFollowUps({
      context: plannedRun === run ? context : { ...context, run: plannedRun },
      evidence,
      planBranches,
      cutoff: end,
      scoreGaps: options.scoreGaps === true,
      admission,
      maxAttempts,
      newBranches,
      freeQueries: (queries) => freeQueries(queries, use),
      queryRoom: () => requestRoom(use, limits.maxSearchRequests),
      hasSlot: () => active < concurrency,
      admit: async (input) => {
        const before = active;
        await stepBranch(input.branchId, input.round, () => input);
        return active > before;
      },
    });

    active -= followUps.cancelled;
    // A verification that is open is research work: its verdicts change the groups and the unresolved claims.
    const verification = await adversarial(false);
    const until = Math.min(followUps.wakeAt, retryAt, verification.wakeAt);
    if (active > 0 || verification.open || until < end) {
      await progress(context, { phase: 'investigating', activeBranches: active, sourcesExamined: sourcesExaminedOf(evidence), findings: findingsOf(evidence) });
      return { action: 'wait', deadlineAt: new Date(until).toISOString() };
    }
    // No branch work is open, and none can start. The last verification reads the state of the ledger after the last
    // evidence: it waits for no window. An investigation that it asks for is a branch task, so the research goes on.
    const last = await adversarial(true);
    if (last.open || last.admitted > 0) {
      await progress(context, { phase: 'investigating', activeBranches: active, sourcesExamined: sourcesExaminedOf(evidence), findings: findingsOf(evidence) });
      return { action: 'wait', deadlineAt: new Date(Math.min(end, last.wakeAt)).toISOString() };
    }
    // No research work is open, and none can start. A limit that stopped the research keeps its reason: a limit of work
    // or of spend gives `budget`, and work that cannot end before the cutoff gives `deadline`. The other runs stop
    // because more evidence has a low expected value. The dossier is not adequate here: the round above stops a run
    // with adequate coverage.
    const byBudget = budgetStopped || followUps.budgetStopped || context.tasks.some((task) =>
      task.error?.code === 'budget' || (task.taskType === 'research.branch' &&
        (task.result?.outcome === 'budget' || Number(task.result?.refusedByBudget) > 0)));
    const reason: RunStopReason = byBudget ? 'budget' : followUps.timeStopped || timeStopped ? 'deadline' : 'low_expected_value';
    await stop(reason);
    return { action: 'again' };
  };

  const synthesize = async (context: RoundContext): Promise<RoundDecision> => {
    const { run, operations, now } = context;
    const { ledger, draft, synthesisStartedAt } = await operations.loadRun(run.id);
    if (ledger?.dossier == null) {
      // The research ended. No task starts after the freeze, and the dossier is the stable snapshot for the report.
      await cancelResearch(context, true);
      if (ledger?.plan === undefined && (run.stopReason === 'deadline' || run.stopReason === 'budget')) {
        await operations.setPlan(run.id, { plan: fallbackPlan({ question: run.request.topic, evidence: evidenceOf(ledger) }) });
      }
      await operations.freezeDossier(run.id, { stopReason: dossierReason(run.stopReason) });
      await progress(context, { phase: 'checking', activeBranches: 0, sourcesExamined: sourcesExaminedOf(ledger), findings: findingsOf(ledger ?? null) });
      return { action: 'again' };
    }
    // A run with no meaningful evidence fails. It writes no report from nothing (spec.md §6). The run keeps the stop
    // reason of its research, so a limit that stopped the research stays the cause that the snapshot states.
    if (!hasMeaningfulEvidence(ledger)) return { action: 'fail', reason: noEvidenceReasonOf(run.stopReason, context.tasks) };
    if (draft === null) {
      const deadline = synthesisDeadlineOf(run, synthesisStartedAt);
      if (now >= deadline) {
        const finalDeadline = finalizationDeadlineOf(run, synthesisStartedAt);
        // A task of the synthesis that a worker started can still store a draft.
        if (context.tasks.some((task) => task.taskType === 'research.synthesize' && task.state === 'running') && now < finalDeadline) {
          return { action: 'wait', deadlineAt: new Date(finalDeadline).toISOString() };
        }
        return { action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' };
      }
      const writing = await stepWork(context, writerWork(run, context), maxAttempts, { now, deadline });
      if (writing.state === 'gave_up') {
        const { code, retryable } = writing.task.error ?? {};
        // The record of the writer states the refusal of the budget: its error is not one that a new attempt repairs.
        // A limit stopped the report, so the run fails with the stop reason of that limit.
        if (code === 'budget') return { action: 'fail', reason: TERMINAL_REASONS.writerBudget, stopReason: 'budget' };
        // A cause that no new attempt repairs is a defect of the process. The run fails, so that each run shows it.
        if (retryable === false) return { action: 'fail', reason: TERMINAL_REASONS.noReport };
        // The writer failed for a cause that a new attempt can repair, and no attempt is left or none can start before
        // the deadline: its provider refused the call or did not answer (spec.md §7.3). The fallback report of the report
        // domain is the report of the run, and the run ends `partial`.
        const fallback = await stepWork(context, fallbackWork(run, context, typeof code === 'string' ? code : undefined), maxAttempts);
        if (fallback.state === 'gave_up') return { action: 'fail', reason: TERMINAL_REASONS.noReport };
      } else if (writing.state === 'open' && writing.wakeAt !== undefined) {
        return { action: 'wait', deadlineAt: new Date(writing.wakeAt).toISOString() };
      }
      await progress(context, { phase: 'writing', activeBranches: 0, sourcesExamined: sourcesExaminedOf(ledger), findings: findingsOf(ledger) });
      return { action: 'wait', deadlineAt: new Date(deadline).toISOString() };
    }
    // A draft exists, also when the writer stopped before its end: the verification makes the report of the draft.
    const deadline = finalizationDeadlineOf(run, synthesisStartedAt);
    if (now >= deadline) return { action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' };
    await stepWork(context, verificationWork(run, context, draft.version), maxAttempts);
    await operations.advanceRun(run.id, { to: 'verifying' });
    return { action: 'wait', deadlineAt: new Date(deadline).toISOString() };
  };

  const verify = async (context: RoundContext): Promise<RoundDecision> => {
    const { run, operations } = context;
    const { ledger, draft, report, synthesisStartedAt } = await operations.loadRun(run.id);
    if (draft === null || ledger === null) return { action: 'fail', reason: 'The run is in verification and has no draft of the report.' };
    const stored = report !== null && report.version >= draft.version ? report : null;
    /** Ends the run with the report of its draft. `report.completed` went out when the report was stored, and the terminal event agrees with it. */
    const finish = async (final: ReportArtifact): Promise<RoundDecision> => {
      const terminal = terminalOf(run, draft, final, ledger);
      await operations.advanceRun(run.id, terminal.reason === undefined ? { to: terminal.status } : { to: terminal.status, reason: terminal.reason });
      return { action: 'finish' };
    };
    // A writer stores the report of its draft with the draft. When the worker checks the claims, the run waits for that
    // pass: the report of a complete draft is `verified` after the citation checks alone.
    const checked = draft.verification?.status === 'finished' && draft.verification.claims !== undefined;
    if (stored !== null && (checked || options.checkClaims !== true)) return finish(stored);
    const deadline = finalizationDeadlineOf(run, synthesisStartedAt);
    if (context.now >= deadline) return { action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' };
    const checking = await stepWork(context, verificationWork(run, context, draft.version), maxAttempts);
    // The record of the verification ended with no result of the pass of the claims, and the report of the draft exists.
    // A process without the screening made the citation checks of the report domain only. That report is final, and
    // the run does not wait for a pass that cannot come.
    if (checking.state === 'ended' && stored !== null) return finish(stored);
    if (checking.state !== 'gave_up') return { action: 'wait', deadlineAt: new Date(deadline).toISOString() };
    // The record of the task states the refusal of the budget: its error is not one that a new attempt repairs. A
    // limit stopped the checks, so the run fails with the stop reason of that limit. Each other cause is no limit.
    return checking.task.error?.code === 'budget'
      ? { action: 'fail', reason: TERMINAL_REASONS.verifyBudget, stopReason: 'budget' }
      : { action: 'fail', reason: TERMINAL_REASONS.notVerified };
  };

  return {
    async round(context) {
      switch (context.run.status) {
        case 'queued': {
          // The run domain decides the status. A run that kept a request to finalize comes back in synthesis, and it
          // admits no research work.
          const started = await context.operations.advanceRun(context.run.id, { to: 'researching' });
          return started.status === 'researching' ? research(context) : { action: 'again' };
        }
        case 'researching':
          return research(context);
        case 'synthesizing':
          return synthesize(context);
        case 'verifying':
          return verify(context);
        default:
          return { action: 'finish' };
      }
    },
  };
}
