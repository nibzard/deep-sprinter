import { createHash } from 'node:crypto';
import type { EvidenceLedger } from '../research/evidence/index';
import { fitQuery } from '../research/runs/index';
import type { RoundContext, StoredTask } from '../service/index';
import { EVENT_WAIT_MIN_MS } from './coordinator';
import type { BranchInput } from './jobs';
import { jobTaskKey } from './keys';
import { taskOpen } from './research-admission';
import {
  VERIFICATION_BUDGET_MS,
  VERIFICATION_MIN_MS,
  VERIFICATION_WAKE_MARGIN_MS,
  VERIFICATION_WINDOW_MS,
  hasVerificationWork,
  investigationsOf,
  isVerificationTask,
  verificationFingerprint,
  verificationObjectiveOf,
  type Investigation,
  type ReviewFlag,
  type VerificationObjective,
} from './verification';

/**
 * The most verification tasks of one run. Each verdict ends a part of the work, so a run needs a new task only when new
 * evidence, a new verdict or the end of the time of a task gives work. The bound stops a run whose decision provider
 * answers nothing that ends the work.
 */
export const MAX_VERIFICATION_TASKS = 24;
/**
 * The most independent investigations of one run (spec.md §4.3). They serve the competing answers of a contradiction
 * and a small number of claims of high impact, and never each finding.
 */
export const MAX_INVESTIGATIONS_PER_RUN = 2;
/** The queries that one investigation states at the most: one for each competing claim. */
const INVESTIGATION_QUERIES = 3;

export interface AdversarialWork {
  context: RoundContext;
  /** The ledger of the run after the consolidation of the round. */
  ledger: EvidenceLedger | null;
  /** The time at which the research of the run ends. A verification ends before it. */
  cutoff: number;
  /** `true` when the decisions of the process can judge a pair. Without it no verification runs. */
  verify: boolean;
  maxAttempts: number;
  /**
   * `true` when no research work can add evidence for the run: the coverage is adequate, or no branch task is open
   * and none can start. The step then waits for no window, and it verifies the state of the ledger one last time.
   */
  final: boolean;
  freeQueries(queries: string[]): string[];
  queryRoom(): number;
  hasSlot(): boolean;
  /** Admits the branch of an investigation. The result is `true` when a limit of the run admitted it. */
  investigate(input: BranchInput): Promise<boolean>;
}

export interface AdversarialStep {
  /** `true` when a verification task is open and it can still end in its budget. The research waits for it. */
  readonly open: boolean;
  /** The time at which the coordinator looks again at the verification, at the latest. */
  readonly wakeAt: number;
  /** The tasks that the step admitted: verifications and investigations. */
  readonly admitted: number;
}

/** The sources that a branch task sent to the verification, as its result states them. */
function flagsOf(task: StoredTask): ReviewFlag[] {
  const review: unknown = task.result?.review;
  if (task.taskType !== 'research.branch' || task.state !== 'succeeded' || !Array.isArray(review)) return [];
  return (review as unknown[]).flatMap((value: unknown) => {
    const flag = value as Partial<ReviewFlag> | null | undefined;
    if (typeof flag?.source !== 'string') return [];
    const questions = Array.isArray(flag.questions) ? flag.questions.filter((id): id is string => typeof id === 'string') : [];
    return [{ source: flag.source, questions }];
  });
}

const flagKey = ({ source, questions }: ReviewFlag): string => `${source}|${[...questions].sort().join(',')}`;

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * The branch of one investigation (spec.md §4.3): an independent search for each competing claim. The claims of the
 * investigation are the queries, so the search looks for a source that states a competing answer by itself. The branch
 * serves the question of the investigation, and each source that it finds goes to the verification.
 */
function investigationInput(investigation: Investigation, ledger: EvidenceLedger | null, work: AdversarialWork): BranchInput | null {
  const question = ledger?.plan?.requiredQuestions.find(({ id }) => id === investigation.questionId)?.text ?? investigation.questionId;
  // A claim makes a query of at most `SEARCH_QUERY_CHARS` code points, so three of them stay in the limit of an objective.
  const claims = investigation.claims.slice(0, INVESTIGATION_QUERIES).map((claim) => fitQuery(claim));
  const statements = investigation.kind === 'contradiction' ? claims : [...claims, question];
  const queries = work.freeQueries(statements.map((claim) => fitQuery(claim))).slice(0, Math.min(INVESTIGATION_QUERIES, work.queryRoom()));
  if (queries.length === 0) return null;
  const objective = investigation.kind === 'contradiction'
    ? `Find an independent source for each competing answer to the question "${question}": ${claims.map((claim) => `"${claim}"`).join(' and ')}.`
    : `Find an independent source that confirms or refutes the claim "${claims[0] ?? ''}" for the question "${question}".`;
  return {
    branchId: `adversarial-${createHash('sha256').update(investigation.key).digest('hex').slice(0, 12)}`,
    objective,
    queries,
    queryPurposes: queries.map(() => 'independent' as const),
    requiredQuestionIds: [investigation.questionId],
    critical: true,
    adversarial: true,
    investigation: investigation.key,
    round: 1,
  };
}

/**
 * The verification of the evidence and the investigations that it asks for: one step of the research loop (spec.md
 * §4.3, §4.5). The step starts no provider call. It reads the records of the tasks of the run, and it admits at most
 * one verification task at a time.
 *
 * 1. A verification task that is open ends by the `untilMs` of its input. The step waits for it. A task that is open
 *    after that time ends by the coordinator, and its work stays open: the step sends it again at once, in a task with
 *    another key. The verdicts of the first task that arrive later stay in the ledger, and the new task judges only
 *    the pairs that have no verdict.
 * 2. A task that failed gets a new attempt with the same objective, while it has attempts and the error permits a
 *    retry. A task that failed for another cause settles its objective: the step sends its sources no more, and it
 *    admits no last verification after it, because a new task fails in the same way.
 * 3. The step admits a verification for the sources that the branches flagged and that no verification states. The
 *    step waits a short window first, so the branches that end together send their sources in one task. A branch of
 *    an investigation sends each of its sources. A task that states nothing leaves its sources open: one that ended
 *    by cancellation, one that a worker started after its time, and one that the time cut off while a worker ran it.
 * 4. The step admits a verification again when the last one recorded verdicts and the ledger changed since the
 *    coordinator made its objective: the consolidation then made new groups, and their pairs have no verdict. It also
 *    admits one when the last one recorded verdicts and its time ended before its work ended, or when it had no time
 *    to send one request.
 * 5. When no research work can add evidence, the step admits a verification for the work that needs no flagged source:
 *    the pairs of the groups and of the rule that no verdict states, the pivotal claims that no screening states, the
 *    check of the research model that an earlier screening asked for, and the similar pairs of claims that no verdict
 *    compares (`verificationWorkOf`). A run whose branches flag no source then still verifies its pivotal claims. The
 *    step admits it only for a state of the ledger that no verification stated, so a verification that makes no
 *    verdict does not start again.
 * 6. The investigations that the verifications stated get one branch each, while the run has fewer than
 *    `MAX_INVESTIGATIONS_PER_RUN` of them and a free slot of concurrency. A limit of the run can refuse a branch: the
 *    investigation is then an extra that the run goes without, and the refusal changes no stop reason.
 */
export async function stepAdversarial(work: AdversarialWork): Promise<AdversarialStep> {
  const { context, ledger, cutoff, maxAttempts, verify } = work;
  const { run, tasks, now } = context;
  const step: { open: boolean; wakeAt: number; admitted: number } = { open: false, wakeAt: cutoff, admitted: 0 };
  if (!verify || ledger === null) return step;

  /** The time at which the coordinator looks again at a verification that it waits for. */
  const wakeOf = (untilMs: number): number => Math.max(untilMs, now + EVENT_WAIT_MIN_MS + VERIFICATION_WAKE_MARGIN_MS);
  const admitVerification = async (objective: VerificationObjective, attempt: number): Promise<boolean> => {
    const untilMs = Math.min(now + VERIFICATION_BUDGET_MS, cutoff);
    if (untilMs - now < VERIFICATION_MIN_MS) return false;
    await context.admit({
      runId: run.id,
      taskType: 'research.plan',
      taskKey: jobTaskKey('research.plan', run.id, { verification: objective }, attempt),
      attempt,
      input: { verification: objective, untilMs },
    });
    step.open = true;
    step.admitted += 1;
    step.wakeAt = Math.min(step.wakeAt, wakeOf(untilMs));
    return true;
  };

  // 6. The investigations. Each key gets one branch in the run.
  const branches = tasks.filter((task) => task.taskType === 'research.branch');
  const investigated = new Set(branches.flatMap((task) => (typeof task.input?.investigation === 'string' ? [task.input.investigation] : [])));
  for (const investigation of investigationsOf(tasks)) {
    if (investigated.size >= MAX_INVESTIGATIONS_PER_RUN) break;
    if (investigated.has(investigation.key) || !work.hasSlot()) continue;
    const input = investigationInput(investigation, ledger, work);
    if (input !== null && (await work.investigate(input))) {
      investigated.add(investigation.key);
      step.admitted += 1;
    }
  }

  // 1. The verification that is open.
  const verifications = tasks.filter(isVerificationTask);
  let waiting: number | undefined;
  for (const task of verifications) {
    if (!taskOpen(task)) continue;
    const untilMs = typeof task.input?.untilMs === 'number' ? task.input.untilMs : now;
    if (untilMs > now) waiting = Math.min(waiting ?? Number.POSITIVE_INFINITY, wakeOf(untilMs));
    else await context.cancel(task.taskKey);
  }
  if (waiting !== undefined) {
    step.open = true;
    step.wakeAt = Math.min(step.wakeAt, waiting);
    return step;
  }
  const last = verifications.at(-1);
  const number = verifications.length + 1;
  if (number > MAX_VERIFICATION_TASKS) return step;

  // 2. A new attempt of a verification that failed.
  if (last !== undefined && last.state === 'failed' && last.attempt < maxAttempts && last.error?.retryable !== false) {
    await admitVerification(verificationObjectiveOf(last) ?? { review: [], saw: verificationFingerprint(ledger), part: number }, last.attempt + 1);
    return step;
  }

  // 3. The sources that no verification settles. A verification states what it did when its result counts its verdicts.
  // One that no worker ended in its time states nothing: the coordinator cancels one that is open after its time, and
  // the reconciler closes the record of one that a worker ran as `failed` with the error `cancelled`. A worker that
  // starts a task after its time answers with an empty result. Their sources need a new verification.
  /** `true` when the time of the task ended and no worker ended the task in that time. */
  const expired = (task: StoredTask): boolean =>
    (taskOpen(task) && (typeof task.input?.untilMs === 'number' ? task.input.untilMs : now) <= now) ||
    (task.state === 'failed' && task.error?.code === 'cancelled');
  const stated = (task: StoredTask): boolean => task.state !== 'cancelled' && typeof task.result?.accepted === 'number';
  // A task that failed for another cause settles its objective: rule 2 gives it its new attempts.
  const settled = (task: StoredTask): boolean => stated(task) || (task.state === 'failed' && !expired(task));
  const covered = new Set(verifications.filter(settled).flatMap((task) => verificationObjectiveOf(task)?.review.map(flagKey) ?? []));
  const seen = new Set<string>();
  const fresh = tasks.filter((task) => task.taskType === 'research.branch' && task.state === 'succeeded').flatMap((task) =>
    flagsOf(task).flatMap((flag) => {
      const key = flagKey(flag);
      if (covered.has(key) || seen.has(key)) return [];
      seen.add(key);
      const endedAt = Date.parse(task.completedAt ?? '');
      return [{ flag, at: Number.isFinite(endedAt) ? endedAt : now }];
    }));
  // 4. The work that the last verification left, and the change of the ledger since its objective.
  const result: Readonly<Record<string, unknown>> | undefined = last?.state === 'succeeded' ? last.result ?? undefined : undefined;
  const unfinished = result !== undefined && (countOf(result.remaining) > 0 || countOf(result.deferred) > 0);
  const recorded = result !== undefined && countOf(result.accepted) > 0;
  // The task had no time to send one request, for example when a worker started it late.
  const noTime = result !== undefined && countOf(result.pairs) > 0 && countOf(result.sent) === 0 && countOf(result.failed) === 0;
  const saw = last === undefined ? undefined : verificationObjectiveOf(last)?.saw;
  const fingerprint = verificationFingerprint(ledger);
  const changed = recorded && saw !== undefined && fingerprint !== saw;
  // 5. The last verification of the run. A task that states no verdict leaves its work open. A task that ended states
  // the ledger that it saw, and a ledger that no task stated has work that no task judged. The last task writes no
  // more verdicts: it ended, or its time ended, so the step cancelled it above.
  const ended = last === undefined || last.state === 'succeeded' || last.state === 'cancelled' || expired(last);
  const unseen = last === undefined || !stated(last) || saw !== fingerprint;
  const lastWork = work.final && ended && unseen && hasVerificationWork(ledger);
  if (fresh.length === 0 && !(unfinished && (recorded || noTime)) && !changed && !lastWork) return step;
  if (!work.final && fresh.length > 0) {
    // The window collects the sources that the branches of one batch flag. A record of a task can have the time of
    // another clock than the round. The round then waits for no window.
    const firstAt = Math.min(...fresh.map(({ at }) => at));
    const windowEnd = firstAt > now ? now : firstAt + VERIFICATION_WINDOW_MS;
    if (windowEnd > now && now + VERIFICATION_MIN_MS + VERIFICATION_WINDOW_MS < cutoff) {
      step.wakeAt = windowEnd;
      return step;
    }
  }
  await admitVerification({ review: fresh.map(({ flag }) => flag), saw: verificationFingerprint(ledger), part: number }, 1);
  return step;
}
