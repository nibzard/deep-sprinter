import { skippedGap, type GapScore, type Rating } from '../providers/index';
import { coverageState, materialQuestions } from '../research/evidence/material';
import type { CoverageState, EvidenceLedger } from '../research/evidence/index';
import { RESEARCH_MODE_PRESETS, type ModeTuning, type OptimizeFor } from '../research/runs/index';
import type { StoredTask } from '../service/index';
import type { WorkEstimate } from './research-admission';

/**
 * The uncertainty of a required question by the state of its coverage (`assessCoverage`). The value comes from the
 * evidence, and not from a decision of the provider. A question with a conflict stays at 0.65, because its claims
 * disagree.
 */
const UNCERTAINTY = { covered: 0, partial: 0.65, missing: 1 } as const;
/** The expected novelty of the answer to a required question by the state of its coverage. This is the value of the rule. */
const NOVELTY = { covered: 0, partial: 0.55, missing: 0.85 } as const;
/** The two values of the tuning of a run (`ModeTuning`) that set the preference of the follow-ups of the run. */
export type FollowUpPreference = Pick<ModeTuning, 'followUpCostWeight' | 'followUpMinBenefitPercent'>;

/**
 * How `optimizeFor` of the request moves the choice between latency and coverage (spec.md §4.6, §8.3), inside the
 * limits of the run. The tuning values of the run are the preference of `balanced`. Each other preference multiplies
 * them: `costWeight` by a ratio of two integers, and `minBenefit` by a factor.
 * - `costWeight` is the number of milliseconds that one dollar of estimated cost adds to the denominator of the
 *   priority. A run that prefers latency lets a cost weigh 3.5 times more, and a run that prefers quality 80/35 as much.
 * - `minBenefit` is the least benefit `importance * uncertainty * novelty` that admits a follow-up. A run that prefers
 *   latency needs twice the benefit and skips a follow-up of a small gain. A run that prefers quality needs 60 percent.
 * The factors are proposed defaults. Tune them with measured workloads.
 */
const PREFERENCE_SCALE = {
  latency: { costWeight: [10, 35], minBenefit: 2 },
  balanced: { costWeight: [1, 1], minBenefit: 1 },
  quality: { costWeight: [80, 35], minBenefit: 0.6 },
} as const;
/** The denominator is never zero, so a task of no latency and no cost still has a finite priority. */
const EPSILON_MS = 1;
/**
 * The least product of importance and uncertainty that makes a gap critical. A missing question is critical from the
 * importance of a material question. A question with a conflict is not critical: its uncertainty is 0.65.
 */
const CRITICAL_IMPACT = 0.8;
/** The score of a gap that no provider rated: the rule of the ranking supplies each value. */
const RULE_SCORE = skippedGap();

/** A material question without adequate evidence: a gap that a follow-up can close. */
export interface Gap {
  id: string;
  text: string;
  /** The state of the gap and of its claims. A rating applies to one version. */
  version: string;
  importance: number;
  state: CoverageState;
}

function unit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * A value from 0 to 1 for the ranking (spec.md §4.6): the value of the rule, or the level of a rating of the decision
 * provider on that value. The rule is the default, because 67 of the 134 score answers of T004 are uncertain at the
 * threshold of 0.7, until the calibration of T035:
 * - A certain rating moves the value of the rule by a quarter of its level, times the confidence of the answer.
 * - An uncertain rating moves it by a tenth. Its level is a signal with less weight.
 * - A skipped rating has no level, and a rating with one level has no scale. Each leaves the value of the rule.
 */
function normalized(rating: Rating | undefined, defaultValue: number): number {
  if (rating?.level === undefined || !Number.isFinite(rating.level) || rating.levels.length < 2) return defaultValue;
  const weight = (rating.decision.uncertain === true ? 0.10 : 0.25) * unit(rating.confidence ?? 1);
  return defaultValue * (1 - weight) + weight * unit(rating.level / (rating.levels.length - 1));
}

/**
 * The three factors of the gap in the ranking. `importance` and `novelty` start with the rule and take the ratings of
 * the decision provider. `uncertainty` is the state of the coverage. A gap is `critical` when its importance and its
 * uncertainty give 0.8 or more: the retrieval policy then hedges its search (spec.md §4.4).
 */
export function gapValue(gap: Gap, score: GapScore = RULE_SCORE) {
  const importance = normalized(score?.importance, unit(gap.importance));
  const uncertainty = UNCERTAINTY[gap.state];
  const novelty = normalized(score?.novelty, NOVELTY[gap.state]);
  return { importance, uncertainty, novelty, critical: importance * uncertainty >= CRITICAL_IMPACT };
}

/**
 * The rank of one follow-up task (spec.md §4.6):
 * `priority = importance * uncertainty * expected_novelty / (expected_latency + cost_weight * expected_cost + epsilon)`.
 * The estimate supplies the latency and the cost from the measurements of the providers. `worthwhile` is `false` when
 * the benefit is below the preference of the request: more evidence is then unlikely to change the answer.
 *
 * `tuning` holds the two preference values of the run. A call that states none uses the values of the presets.
 */
export function rankGap(gap: Gap, estimate: WorkEstimate, optimizeFor: OptimizeFor, score: GapScore = RULE_SCORE, tuning: FollowUpPreference = RESEARCH_MODE_PRESETS.fast.tuning) {
  const value = gapValue(gap, score);
  const scale = PREFERENCE_SCALE[optimizeFor];
  const costWeight = (tuning.followUpCostWeight * scale.costWeight[0]) / scale.costWeight[1];
  const minBenefit = (tuning.followUpMinBenefitPercent / 100) * scale.minBenefit;
  const benefit = value.importance * value.uncertainty * value.novelty;
  const priority = benefit / (estimate.latencyMs + costWeight * (estimate.costMicroUsd / 1_000_000) + EPSILON_MS);
  return { priority, critical: value.critical, worthwhile: benefit >= minBenefit };
}

/** The gaps of the plan: its material questions that have no supported claim, or whose claims conflict. */
export function gapsOf(ledger: EvidenceLedger): Gap[] {
  return materialQuestions(ledger).flatMap(({ id, text, importance }) => {
    const state = coverageState(ledger, id);
    if (state === 'covered') return [];
    const linked = ledger.claims.filter((claim) => claim.requiredQuestionIds.includes(id));
    const version = JSON.stringify([state, linked.map(({ id: claimId, version }) => [claimId, version])]);
    return [{ id, text, importance, state, version }];
  });
}

/** `true` for the record of a task that rates the gaps of its `gapBatch`. */
export function isRatingTask(task: StoredTask): boolean {
  return task.taskType === 'research.plan' && Array.isArray(task.input?.gapBatch);
}

/**
 * The ratings that the rating tasks of the run state for the gaps. A rating applies to the version of its gap that
 * the task rated: new evidence changes the gap, and the gap then needs a new rating. `unrequested` names each gap
 * that no rating task states, also when the rating of the task failed.
 */
export function ratingsOf(tasks: readonly StoredTask[], gaps: readonly Gap[]) {
  const current = new Map(gaps.map((gap) => [gap.id, gap.version]));
  const requested = new Set<string>();
  const scores = new Map<string, GapScore>();
  for (const task of tasks) {
    if (!isRatingTask(task)) continue;
    const batch = task.input?.gapBatch as Pick<Gap, 'id' | 'version'>[];
    const ratings = Array.isArray(task.result?.ratings) ? task.result.ratings as { id: string; score: GapScore }[] : [];
    for (const { id, version } of batch) {
      if (current.get(id) !== version) continue;
      requested.add(id);
      const rating = ratings.find((item) => item.id === id);
      if (rating !== undefined) scores.set(id, rating.score);
    }
  }
  return { scores, unrequested: gaps.filter(({ id }) => !requested.has(id)) };
}
