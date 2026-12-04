import { dispatchableFollowUps, queryPurposeOf, type ResearchPlan } from '../research/runs/index';
import type { EvidenceLedger } from '../research/evidence/index';
import type { RoundContext, StoredTask } from '../service/index';
import { gapsOf, isRatingTask, rankGap, ratingsOf } from './followup';
import type { BranchInput } from './jobs';
import { EVENT_WAIT_MIN_MS } from './coordinator';
import { jobTaskKey } from './keys';
import { researchAdmission, taskOpen } from './research-admission';

/**
 * The time for which the coordinator collects the gaps of new evidence before it admits their rating (spec.md §4.6:
 * rate several gaps when a batch of evidence arrives, and not after each result). The window opens when the first
 * branch that states an unrated gap ends. Each branch that ends in the window adds its gaps to one request.
 */
const RATING_WINDOW_MS = 500;
/**
 * The time that a rating task has to end after its admission. The coordinator ends a rating that is open after that
 * time, and the rule of the ranking supplies each value. The measured latency of Jev is 250 ms at p95 (T004).
 */
const RATING_BUDGET_MS = 1_000;
/**
 * The time that the deadline of the wait of the coordinator adds to the budget of a rating at the least. The
 * coordinator waits for the event of a task that ends only while its deadline is at least `EVENT_WAIT_MIN_MS` away.
 * A nearer deadline uses a timer, so the end of the rating would not wake it. With the margin, the end of the rating
 * wakes the coordinator at once. A rating that is still open at the end of the wait is past its budget: the rule of
 * the ranking then supplies each value.
 */
const RATING_WAKE_MARGIN_MS = 250;

interface FollowUpWork {
  context: RoundContext;
  evidence: EvidenceLedger;
  planBranches: readonly ResearchPlan['branches'][number][];
  cutoff: number;
  scoreGaps: boolean;
  /** The admission of the research of the round. It estimates a follow-up, and it keeps what the round spent and requested. */
  admission: ReturnType<typeof researchAdmission>;
  maxAttempts: number;
  /** The branch tasks that the round admitted before this step. Their spend and their requests count for the follow-ups. */
  newBranches: BranchInput[];
  freeQueries(queries: string[]): string[];
  queryRoom(): number;
  hasSlot(): boolean;
  admit(branch: BranchInput): Promise<boolean>;
}

/**
 * The follow-up tasks of one round: one step of the research loop (spec.md §4.6).
 *
 * 1. Each branch of the plan whose last round ended states the queries that its analysis proposed. A candidate is the
 *    follow-up of one material gap that the branch serves, with these queries. A failed follow-up is a candidate for a
 *    new attempt.
 * 2. When the decisions of the process can rate a gap, one rating task rates the gaps that no rating states. The
 *    coordinator admits the task after a short window, so one request rates the gaps of one batch of evidence. A
 *    follow-up whose gap has its rating does not wait for the window or for the rating of another gap. A rating that
 *    fails or that ends late changes nothing: the rule of the ranking supplies each value.
 * 3. The rule of the ranking gives each candidate its priority, and the admission of the run estimates its latency, its
 *    cost and the time from which its searches can pass. A candidate that is worth less than the preference of the run
 *    needs, or that a task of the run already serves, gets no task. A candidate that a limit refuses ends the research
 *    with the reason `budget`, and one that cannot end before the cutoff with the reason `deadline`.
 * 4. The candidates of the highest priority get their tasks while the run has a free slot of concurrency. A branch has
 *    one follow-up at a time, and one open task serves a gap: the tasks of the run state no equivalent work twice.
 */
export async function stepFollowUps(work: FollowUpWork) {
  const { context, evidence, planBranches, cutoff, maxAttempts } = work;
  const { run, tasks, now } = context;
  const limits = run.configuration.limits;
  const gaps = gapsOf(evidence);
  const ratings = ratingsOf(tasks, gaps);
  const branchTasks = tasks.filter((task) => task.taskType === 'research.branch' && task.input?.speculative !== true);
  // The follow-up budget of the run comes from its intake. A run without an intake gets the room that the limits leave.
  const maxFollowUps = run.configuration.intake?.followUpTasks ?? Math.min(limits.maxSearchRequests, limits.maxBranches * (limits.maxSearchRoundsPerBranch - 1));
  let followUps = branchTasks.filter((task) => Number(task.input?.round) > 1 && task.attempt === 1).length;
  let budgetStopped = false;
  let timeStopped = false;
  let cancelled = 0;
  let wakeAt = cutoff;
  const candidates = planBranches.flatMap((branch) => {
    const { id: branchId, objective } = branch;
    const history = branchTasks.filter((task) => task.input?.branchId === branchId);
    const last = history.reduce<StoredTask | undefined>((latest, task) => {
      if (task.state !== 'succeeded' || latest !== undefined && Number(latest.input?.round) >= Number(task.input?.round)) return latest;
      return task;
    }, undefined);
    if (last === undefined) return [];
    const round = Number(last.input?.round) + 1;
    // The time at which the batch of evidence of the branch ended. It opens the window of the rating.
    const endedAt = Date.parse(last.completedAt ?? '');
    const batchAt = Number.isFinite(endedAt) ? endedAt : now;
    const next = history.filter((task) => Number(task.input?.round) === round).at(-1);
    // A follow-up of this round exists and did not fail: it is open, or it ended.
    if (next !== undefined && next.state !== 'failed') return [];
    const retry = next?.input;
    const guardContext = {
      topic: run.request.topic,
      objective,
      requiredQuestions: gaps.filter((gap) => branch.requiredQuestionIds.includes(gap.id)).map((gap) => gap.text),
    };
    const stated = retry === null || retry === undefined
      ? work.freeQueries(dispatchableFollowUps(last.result?.followUpQueries, guardContext))
      : Array.isArray(retry.queries) ? retry.queries as string[] : [];
    if (stated.length === 0) return [];
    return gaps.flatMap((gap) => {
      if (!branch.requiredQuestionIds.includes(gap.id) || retry && (!Array.isArray(retry.requiredQuestionIds) || !retry.requiredQuestionIds.includes(gap.id))) return [];
      return [{ branch, branchId, objective, gap, round, next, stated, batchAt }];
    });
  });
  const queuedGaps = new Set(branchTasks.filter((task) => taskOpen(task) && typeof task.input?.gap === 'string')
    .flatMap((task) => Array.isArray(task.input?.requiredQuestionIds) ? task.input.requiredQuestionIds as string[] : []));
  const ratingTasks = tasks.filter(isRatingTask);
  const rating = ratingTasks.find(taskOpen);
  const waiting = branchTasks.filter((task) => (task.state === 'intended' || task.state === 'queued') && task.input?.gap !== undefined &&
    Array.isArray(task.input.requiredQuestionIds) && gaps.some((gap) => (task.input!.requiredQuestionIds as string[]).includes(gap.id)));
  if (candidates.length === 0 && waiting.length === 0) {
    // No follow-up needs a rating. A rating task that is open makes a call that nothing reads.
    if (rating !== undefined) await context.cancel(rating.taskKey);
    return { budgetStopped, timeStopped, wakeAt, cancelled };
  }
  const { admission } = work;
  for (const task of waiting) {
    // A follow-up that waits in the queue can no longer end before the cutoff (spec.md §4.6: "Skip redundant or queued
    // work when it can no longer contribute").
    const purposes = task.input?.queryPurposes;
    if (!Array.isArray(purposes) || now + admission.estimate(purposes, 'deep').latencyMs < cutoff) continue;
    await context.cancel(task.taskKey);
    cancelled += 1;
    timeStopped = true;
  }
  for (const branch of work.newBranches) {
    const purposes = branch.queryPurposes ?? [];
    admission.add(admission.estimate(purposes, branch.gap === undefined ? 'fast' : 'deep'), branch.queries.length);
  }
  const prepare = (candidate: typeof candidates[number]) => {
    const { branch, gap, stated, round, next } = candidate;
    const purposes = stated.map((query) => queryPurposeOf(query, branch));
    const score = ratings.scores.get(gap.id);
    if (!rankGap(gap, admission.estimate(purposes, 'deep'), run.request.optimizeFor, score).worthwhile || queuedGaps.has(gap.id)) return [];
    if (round > limits.maxSearchRoundsPerBranch ||
        next === undefined && followUps >= maxFollowUps ||
        next !== undefined && next.attempt >= maxAttempts && next.error?.retryable !== false) {
      budgetStopped = true;
      return [];
    }
    if (next?.error?.retryable === false) return [];

    const free = next === undefined ? work.freeQueries(stated) : stated;
    // A retry makes the requests of the attempt that failed, so it takes their room in its place.
    const again = next === undefined ? 0 : stated.length;
    const room = Math.min(work.queryRoom() + again, admission.requestRoom() + again);
    const minimum = next === undefined ? 1 : stated.length;
    const deferred = [];
    for (let count = Math.min(room, free.length); count >= minimum; count -= 1) {
      const queries = free.slice(0, count);
      const queryPurposes = queries.map((query) => queryPurposeOf(query, branch));
      const estimate = admission.estimate(queryPurposes, 'deep');
      if (!admission.fits(estimate)) {
        if (count === minimum) budgetStopped = true;
        continue;
      }
      if (Math.max(estimate.readyAt, now) + estimate.latencyMs >= cutoff) {
        if (count === minimum) timeStopped = true;
        continue;
      }
      const rank = rankGap(gap, estimate, run.request.optimizeFor, score);
      const prepared = { ...candidate, queries, queryPurposes, estimate, ...rank };
      if (estimate.readyAt <= now) return [prepared];
      if (deferred.length === 0) deferred.push(prepared);
    }
    if (free.length > 0 && room < minimum) budgetStopped = true;
    return deferred;
  };

  let ranked = candidates.flatMap(prepare).sort((left, right) =>
    right.priority - left.priority || (left.gap.id < right.gap.id ? -1 : Number(left.gap.id > right.gap.id)));
  const ready = ranked.filter(({ estimate }) => estimate.readyAt <= now);
  const ratingUntil = typeof rating?.input?.untilMs === 'number' ? rating.input.untilMs : now;
  const canWaitForRank = ready.some(({ estimate }) => now + estimate.latencyMs < cutoff);
  /** Keeps the follow-ups whose gap has its rating. The other follow-ups wait for a rating, or the rule supplies their values. */
  /**
   * `true` when a rating that can come states the gap of a follow-up: no rating task states that version of the gap,
   * or the rating task that is open has it. A gap whose rating failed gets no rating, so its follow-up goes on with
   * the values of the rule.
   */
  const openBatch = new Set(rating === undefined ? [] : ((rating.input?.gapBatch ?? []) as { id: string }[]).map(({ id }) => id));
  const awaitsRating = ({ gap }: typeof candidates[number]) => ratings.unrequested.some((item) => item.id === gap.id) || openBatch.has(gap.id);
  /** Keeps the follow-ups that wait for no rating. The other follow-ups get their task after their rating, or after the rule supplies their values. */
  const withoutUnrated = () => {
    ranked = ranked.filter((candidate) => !awaitsRating(candidate));
  };
  if (rating !== undefined) {
    // The rating task ends by its `untilMs`, or the coordinator ends it. The rule of the ranking then supplies each value.
    // A follow-up whose gap has its rating does not wait for the rating of another gap.
    if (canWaitForRank && now < ratingUntil && ranked.some(awaitsRating)) {
      withoutUnrated();
      wakeAt = Math.min(wakeAt, Math.max(ratingUntil, now + EVENT_WAIT_MIN_MS + RATING_WAKE_MARGIN_MS));
    } else await context.cancel(rating.taskKey);
  } else if (work.scoreGaps && ready.length > 0 && work.hasSlot() && ratings.unrequested.length > 0 && ratingTasks.length < maxFollowUps) {
    // One request rates the gaps of one batch of evidence. The window opens when the first batch that states an unrated
    // gap ends, and each batch that ends in the window adds its gaps to the request. A follow-up waits for the window
    // and for the rating only while it can still end before the cutoff. A follow-up whose gap has its rating goes on.
    const unrated = ready.filter(awaitsRating);
    const firstBatchAt = unrated.length === 0 ? Number.NEGATIVE_INFINITY : Math.min(...unrated.map(({ batchAt }) => batchAt));
    // A record of a task can have the time of another clock than the round. The round then waits for no window.
    const windowEnd = firstBatchAt > now ? now : firstBatchAt + RATING_WINDOW_MS;
    const latestRatingEnd = cutoff - RATING_BUDGET_MS - Math.min(...ready.map(({ estimate }) => estimate.latencyMs));
    if (windowEnd > now && windowEnd < latestRatingEnd) {
      withoutUnrated();
      wakeAt = Math.min(wakeAt, windowEnd);
    } else {
      // The ratings of the gaps that no rating states go in one task. It ends by `untilMs`, in time for the follow-up
      // that needs its ratings.
      const untilMs = Math.min(now + RATING_BUDGET_MS, cutoff - Math.max(...ready.map(({ estimate }) => estimate.latencyMs)));
      if (untilMs > now) {
        const gapBatch = ratings.unrequested.map(({ id, version }) => ({ id, version }));
        await context.admit({
          runId: run.id, taskType: 'research.plan', taskKey: jobTaskKey('research.plan', run.id, gapBatch, 1),
          input: { gapBatch, untilMs },
        });
        withoutUnrated();
        wakeAt = Math.min(wakeAt, Math.max(untilMs, now + EVENT_WAIT_MIN_MS + RATING_WAKE_MARGIN_MS));
      }
    }
  }

  const admitted = new Set<string>();
  for (const candidate of ranked) {
    if (!work.hasSlot()) break;
    // A branch has one follow-up at a time, and one open task serves a gap: the tasks of the run state no equivalent work twice.
    if (admitted.has(candidate.branchId) || queuedGaps.has(candidate.gap.id)) continue;
    const [current] = prepare(candidate);
    if (current === undefined) continue;
    if (current.estimate.readyAt > now) {
      wakeAt = Math.min(wakeAt, current.estimate.readyAt);
      continue;
    }
    const { branch, branchId, objective, gap, queries, queryPurposes, critical, round, next, estimate } = current;
    // The task states each question of its branch, as the task of the first round does: a claim that the task finds
    // answers each question that its branch serves. So one task serves each gap of its branch.
    const requiredQuestionIds = [...branch.requiredQuestionIds];
    if (!await work.admit({ branchId, objective, queries, queryPurposes, gap: gap.text, requiredQuestionIds, ...(critical ? { critical: true } : {}), round })) continue;
    admission.add(estimate, next === undefined ? queries.length : 0);
    admitted.add(branchId);
    for (const { id } of gaps) if (requiredQuestionIds.includes(id)) queuedGaps.add(id);
    if (next === undefined) followUps += 1;
  }
  return { budgetStopped, timeStopped, wakeAt, cancelled };
}
