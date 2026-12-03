import { GAP_IMPORTANCE_LEVELS, GAP_NOVELTY_LEVELS, RATING_LABEL, escalationOf, type DecisionType, type Escalation } from '../../src/providers/decisions/types';
import { skippedGap, type BinaryJudgment, type GapScore, type Rating } from '../../src/providers/index';
import { RATING_LEVELS } from '../../src/providers/jev/questions';
import { gapValue } from '../../src/worker/followup';
import type { AnswersFile, MeasuredGroup } from './answers';
import type { DecisionSet, GapRule, Label } from './set';

/**
 * The analysis of the answers of the set on the model Jev. The rule is `preregistration.md`: each function states a
 * part of it. A function changes no file and makes no call.
 */

/** The thresholds of the selection, from the smallest. */
export const GRID: readonly number[] = Object.freeze([0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]);
/** The least number of certain answers that a threshold needs on a pass. */
export const MIN_CERTAIN = 20;
/** The largest share of wrong answers among the certain answers, in percent. */
export const MAX_ERROR_PERCENT = 5;
/** The threshold of each type before the calibration (`UNCALIBRATED_JEV_THRESHOLDS`). */
export const BASELINE = 0.7;
export const FOLDS = 5;
/** A rating is wrong when its position is this number of levels or more from the label. */
export const RATING_ERROR_LEVELS = 1.5;
/** A gap rating is influential when the concentration times its distance from the rule is this number or more. */
export const INFLUENTIAL = 0.25;
export const MIN_INFLUENTIAL = 10;
/** The proposed weights of a gap rating in `normalized()` of `src/worker/followup.ts`. */
export const PROPOSED_WEIGHT: Readonly<Record<'certain' | 'uncertain', number>> = Object.freeze({ certain: 0.25, uncertain: 0.1 });

const RATINGS: ReadonlySet<DecisionType> = new Set<DecisionType>(['rating', 'gap_importance', 'expected_novelty']);
const GAP_TYPES: readonly ('gap_importance' | 'expected_novelty')[] = ['gap_importance', 'expected_novelty'];
const LEVELS: Readonly<Partial<Record<DecisionType, readonly string[]>>> = { rating: RATING_LEVELS, gap_importance: GAP_IMPORTANCE_LEVELS, expected_novelty: GAP_NOVELTY_LEVELS };
/** The label that a certain answer must not give to an item with another label: the claim without support that the code accepts. */
const POSITIVE: Readonly<Partial<Record<DecisionType, string>>> = { claim_relation: 'supports', citation_entailment: 'entailed', answer_correctness: 'yes' };

export interface Row {
  readonly id: string;
  readonly decisionType: DecisionType;
  readonly group: string;
  readonly slot: number;
  readonly purpose: 'calibration' | 'latency';
  readonly label: Label;
  /** The label that the provider chose. For a rating, the position on the levels. `null`: the provider stated no level. */
  readonly given: string | number | null;
  readonly strength: number | undefined;
  readonly concentration: number | undefined;
  /** The lexical screen of duplicates decided the answer (`exact_text` or `lexical`). The provider made no call, and no threshold applies. */
  readonly screened: boolean;
  /** The rule of the rank for a gap whose plan states an importance. */
  readonly rule: GapRule | undefined;
}

/** The labeled answers of a pass. An answer without a label and without an exclusion is a defect of the set. */
export function rowsOf(set: DecisionSet, file: AnswersFile): Row[] {
  const items = new Map(set.items.map((item) => [item.id, item] as const));
  const excluded = new Set(set.excluded.map(({ id }) => id));
  const groups = new Map(set.groups.map((group) => [group.id, group] as const));
  return file.groups.flatMap(({ answers }) =>
    answers.flatMap((answer) => {
      const item = items.get(answer.id);
      if (item === undefined) {
        if (excluded.has(answer.id)) return [];
        throw new Error(`Pass ${file.pass} of the form ${file.form} states the answer "${answer.id}", and the set has no label and no exclusion for it.`);
      }
      return [{
        id: answer.id,
        decisionType: item.decisionType,
        group: item.group,
        slot: answer.slot,
        purpose: groups.get(item.group)?.purpose ?? 'calibration',
        label: item.label,
        given: answer.label,
        strength: answer.strength,
        concentration: answer.concentration,
        screened: answer.screen === 'exact_text' || answer.screen === 'lexical',
        rule: item.rule,
      }];
    }));
}

/** A choice is wrong when its label differs from the label. A rating is wrong at `RATING_ERROR_LEVELS` levels from the label or more. */
export function isWrong(row: Row): boolean {
  if (RATINGS.has(row.decisionType)) return typeof row.given === 'number' && Math.abs(row.given - Number(row.label)) >= RATING_ERROR_LEVELS;
  return String(row.given) !== String(row.label);
}

const certainAt = (row: Row, threshold: number): boolean => row.strength !== undefined && row.strength >= threshold;

export interface Share {
  readonly count: number;
  readonly of: number;
  readonly share: number | null;
}

export interface Interval {
  readonly low: number;
  readonly high: number;
}

export interface AtThreshold {
  /** `null`: the type has no threshold, so each answer is uncertain. */
  readonly threshold: number | null;
  /** The certain answers divided by the labeled answers. The escalation rate is `1 − coverage`. */
  readonly coverage: Share;
  readonly errorsAmongCertain: { readonly errors: number; readonly certain: number; readonly share: number | null; readonly interval: Interval | null };
  readonly errorsAmongAll: Share;
  /** By class of the label: the certain and right answers divided by the labeled answers of the class. */
  readonly recall: Readonly<Record<string, Share>>;
  readonly minRecall: number | null;
  /** The certain answers with the positive label on the items with another label. Absent when the type has no positive label. */
  readonly unsupportedAccepted: Share | null;
}

const round = (value: number): number => Math.round(value * 1e4) / 1e4;
const share = (count: number, of: number): Share => ({ count, of, share: of === 0 ? null : round(count / of) });

/** The numbers of Section 6 of the pre-registration for labeled answers at one threshold. */
export function measureAt(rows: readonly Row[], threshold: number | null): AtThreshold {
  const certain = threshold === null ? [] : rows.filter((row) => certainAt(row, threshold));
  const errors = certain.filter(isWrong).length;
  const right = certain.filter((row) => !isWrong(row));
  const ofClass = (name: string, picked: readonly Row[]): number => picked.filter(({ label }) => String(label) === name).length;
  const recall = Object.fromEntries([...new Set(rows.map(({ label }) => String(label)))].sort().map((name) => [name, share(ofClass(name, right), ofClass(name, rows))]));
  const recalls = Object.values(recall).flatMap(({ share: value }) => (value === null ? [] : [value]));
  const positive = rows[0] === undefined ? undefined : POSITIVE[rows[0].decisionType];
  const other = rows.filter(({ label }) => String(label) !== positive);
  return {
    threshold,
    coverage: share(certain.length, rows.length),
    errorsAmongCertain: {
      errors,
      certain: certain.length,
      share: certain.length === 0 ? null : round(errors / certain.length),
      interval: intervalOf(errors, certain.length) ?? null,
    },
    errorsAmongAll: share(rows.filter(isWrong).length, rows.length),
    recall,
    minRecall: recalls.length === 0 ? null : Math.min(...recalls),
    unsupportedAccepted: positive === undefined ? null : share(certain.filter((row) => other.includes(row) && String(row.given) === positive).length, other.length),
  };
}

export interface Point {
  readonly certain: number;
  readonly errors: number;
}

export function pointAt(rows: readonly Row[], threshold: number): Point {
  const certain = rows.filter((row) => certainAt(row, threshold));
  return { certain: certain.length, errors: certain.filter(isWrong).length };
}

export type Selection = { readonly status: 'selected'; readonly threshold: number; readonly certain: number; readonly errors: number } | { readonly status: 'not_calibrated' };

/** Section 3: the smallest threshold of the grid with `minCertain` certain answers or more, and with at most 5 percent of wrong answers among them. */
export function select(rows: readonly Row[], minCertain = MIN_CERTAIN): Selection {
  for (const threshold of GRID) {
    const point = pointAt(rows, threshold);
    if (point.certain >= minCertain && point.errors * (100 / MAX_ERROR_PERCENT) <= point.certain) return { status: 'selected', threshold, ...point };
  }
  return { status: 'not_calibrated' };
}

export type Confirmation =
  | { readonly status: 'confirmed' | 'not_confirmed'; readonly threshold: number; readonly certain: number; readonly errors: number }
  | { readonly status: 'not_tested' };

/** Section 4: pass 2 satisfies the two conditions of the selection at the threshold of pass 1, or the type has no threshold. */
export function confirm(rows: readonly Row[], selection: Selection, minCertain = MIN_CERTAIN): Confirmation {
  if (selection.status !== 'selected') return { status: 'not_tested' };
  const point = pointAt(rows, selection.threshold);
  const passed = point.certain >= minCertain && point.errors * (100 / MAX_ERROR_PERCENT) <= point.certain;
  return { status: passed ? 'confirmed' : 'not_confirmed', threshold: selection.threshold, ...point };
}

const LANCZOS: readonly number[] = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const shifted = x - 1;
  let sum = LANCZOS[0]!;
  for (const [index, coefficient] of LANCZOS.entries()) if (index > 0) sum += coefficient / (shifted + index);
  const t = shifted + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** The continued fraction of the incomplete beta function, by the modified method of Lentz. */
function betaFraction(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  const epsilon = 3e-14;
  const minimum = tiny / epsilon;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < minimum) d = minimum;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < minimum) d = minimum;
    c = 1 + aa / c;
    if (Math.abs(c) < minimum) c = minimum;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < minimum) d = minimum;
    c = 1 + aa / c;
    if (Math.abs(c) < minimum) c = minimum;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < epsilon) break;
  }
  return h;
}

/** The regularized incomplete beta function `I_x(a, b)`: the probability that a variable of Beta(a, b) is at most `x`. */
function incompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  // The fraction converges fast below the mode of the distribution. Above it, the symmetric form converges fast.
  return x < (a + 1) / (a + b + 2) ? (front * betaFraction(a, b, x)) / a : 1 - (front * betaFraction(b, a, 1 - x)) / b;
}

function betaQuantile(probability: number, a: number, b: number): number {
  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const middle = (low + high) / 2;
    if (incompleteBeta(a, b, middle) < probability) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/** The interval of Clopper–Pearson at 95 percent for the share of `errors` among `certain` answers. */
export function intervalOf(errors: number, certain: number): Interval | undefined {
  if (certain <= 0) return undefined;
  const low = errors === 0 ? 0 : betaQuantile(0.025, errors, certain - errors + 1);
  const high = errors === certain ? 1 : betaQuantile(0.975, errors + 1, certain - errors);
  return { low: round(low), high: round(high) };
}

export interface CrossValidation {
  /** The threshold that each fold selected on the other folds. `null`: the fold selected none. */
  readonly thresholds: readonly (number | null)[];
  readonly certain: number;
  readonly errors: number;
}

const byId = (left: { readonly id: string }, right: { readonly id: string }): number => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

/** Section 7.1: five folds by the order of the identifiers. A fold selects a threshold on the other folds, and the held-out fold gives the counts at that threshold. */
export function crossValidate(rows: readonly Row[], minCertain = MIN_CERTAIN): CrossValidation {
  const ordered = [...rows].sort(byId);
  const thresholds: (number | null)[] = [];
  let certain = 0;
  let errors = 0;
  for (let fold = 0; fold < FOLDS; fold += 1) {
    const held = ordered.filter((_, index) => index % FOLDS === fold);
    const training = ordered.filter((_, index) => index % FOLDS !== fold);
    const selection = select(training, Math.ceil((minCertain * training.length) / rows.length));
    thresholds.push(selection.status === 'selected' ? selection.threshold : null);
    if (selection.status === 'selected') {
      const point = pointAt(held, selection.threshold);
      certain += point.certain;
      errors += point.errors;
    }
  }
  return { thresholds, certain, errors };
}

export interface Latency {
  readonly calls: number;
  readonly items: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly chargeMicroUsd: number | null;
}

const quantile = (values: readonly number[], q: number): number | null => (values.length === 0 ? null : [...values].sort((left, right) => left - right)[Math.max(0, Math.ceil(q * values.length) - 1)]!);
const total = (values: readonly (number | undefined)[]): number | null => (values.some((value) => value !== undefined) ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null);

/** Section 7.2: the time of a call, the tokens and the charge of groups that made a call. */
export function latencyOf(groups: readonly MeasuredGroup[]): Latency {
  const called = groups.filter(({ attempts }) => attempts > 0);
  const times = called.flatMap(({ latencyMs }) => (latencyMs === undefined ? [] : [latencyMs]));
  return {
    calls: called.reduce((sum, { attempts }) => sum + attempts, 0),
    items: called.reduce((sum, { items }) => sum + items, 0),
    p50Ms: quantile(times, 0.5),
    p95Ms: quantile(times, 0.95),
    maxMs: quantile(times, 1),
    inputTokens: total(called.map(({ inputTokens }) => inputTokens)),
    outputTokens: total(called.map(({ outputTokens }) => outputTokens)),
    chargeMicroUsd: total(called.map(({ chargeMicroUsd }) => chargeMicroUsd)),
  };
}

/** Two answers have the same label when a rating is less than 0.5 levels from the other, and when any other label is equal. */
export const sameLabel = (left: { readonly label: string | number | null }, right: { readonly label: string | number | null }): boolean =>
  typeof left.label === 'number' && typeof right.label === 'number' ? Math.abs(left.label - right.label) < 0.5 : left.label === right.label;

export interface Agreement {
  readonly pairs: number;
  readonly sameLabel: Share;
  readonly meanStrengthDifference: number | null;
}

/** Section 7.3: each answer of a call of one item against the answer at the same place in the call of its batch. */
export function agreementOf(groups: readonly MeasuredGroup[]): Agreement {
  const measured = new Map(groups.map((group) => [group.id, group] as const));
  let same = 0;
  let difference = 0;
  let strengths = 0;
  let pairs = 0;
  for (const single of groups) {
    if (single.batch === undefined) continue;
    const batch = measured.get(single.batch);
    if (batch === undefined) throw new Error(`The group "${single.id}" names the batch "${single.batch}", and the pass does not measure that batch.`);
    for (const answer of single.answers) {
      const twin = batch.answers.find(({ decisionType, slot }) => decisionType === answer.decisionType && slot === answer.slot);
      if (twin === undefined) throw new Error(`The batch "${batch.id}" has no answer at the place of "${answer.id}".`);
      pairs += 1;
      if (sameLabel(answer, twin)) same += 1;
      if (answer.strength !== undefined && twin.strength !== undefined) {
        difference += Math.abs(answer.strength - twin.strength);
        strengths += 1;
      }
    }
  }
  return { pairs, sameLabel: share(same, pairs), meanStrengthDifference: strengths === 0 ? null : round(difference / strengths) };
}

/** Section 6.6: the escalation of a pivotal answer that the research model did not check, for each screening that has its two labels. */
export function escalationOfAnswers(rows: readonly Row[], relevance: number | null, correctness: number | null): Readonly<Record<Escalation, number>> {
  const counts: Record<Escalation, number> = { none: 0, research_model: 0, more_retrieval: 0, both: 0 };
  const judgment = (row: Row, threshold: number | null): BinaryJudgment => ({ decision: { label: String(row.given), uncertain: threshold === null || !certainAt(row, threshold) } });
  for (const group of new Set(rows.map(({ group }) => group))) {
    const ofType = (decisionType: DecisionType): Row | undefined => rows.find((row) => row.group === group && row.decisionType === decisionType);
    const relevanceRow = ofType('answer_relevance');
    const correctnessRow = ofType('answer_correctness');
    if (relevanceRow === undefined || correctnessRow === undefined) continue;
    counts[escalationOf(judgment(relevanceRow, relevance), judgment(correctnessRow, correctness), { pivotal: true, researchModelChecked: false })] += 1;
  }
  return counts;
}

export interface DistanceRule {
  readonly minDistance: number;
  readonly at: AtThreshold;
}

export interface DistanceReport {
  /** The wrong answers among the certain answers at less than 1 level from the middle. */
  readonly near: Share;
  /** The wrong answers among the certain answers at 1 level from the middle or more. */
  readonly far: Share;
  readonly rules: readonly DistanceRule[];
}

/** Section 7.6: a rating by its distance from the middle of the levels. A rule keeps only the answers at `minDistance` from the middle or more. */
export function distanceOf(rows: readonly Row[], threshold: number | null): DistanceReport {
  const middle = (LEVELS[rows[0]?.decisionType ?? 'rating']!.length - 1) / 2;
  const distance = (row: Row): number => (typeof row.given === 'number' ? Math.abs(row.given - middle) : Number.POSITIVE_INFINITY);
  const certain = threshold === null ? [] : rows.filter((row) => certainAt(row, threshold));
  const wrong = (picked: readonly Row[]): number => picked.filter(isWrong).length;
  return {
    near: share(wrong(certain.filter((row) => distance(row) < 1)), certain.filter((row) => distance(row) < 1).length),
    far: share(wrong(certain.filter((row) => distance(row) >= 1)), certain.filter((row) => distance(row) >= 1).length),
    rules: [1, RATING_ERROR_LEVELS].map((minDistance) => ({
      minDistance,
      at: measureAt(rows.map((row) => (distance(row) < minDistance ? { ...row, strength: undefined } : row)), threshold),
    })),
  };
}

interface Tuple {
  readonly id: string;
  /** The value of the rule, from `gapValue` without a rating. */
  readonly ruleValue: number;
  /** `m × (l̂ − d)`: the move of the value at a weight of 1. */
  readonly offset: number;
  /** The label of the item minus the value of the rule. */
  readonly target: number;
}

const fittedWeight = (tuples: readonly Tuple[]): number => {
  const denominator = tuples.reduce((sum, { offset }) => sum + offset * offset, 0);
  // Without a move, each weight gives the value of the rule.
  return denominator === 0 ? 0 : Math.max(0, Math.min(1, tuples.reduce((sum, { offset, target }) => sum + offset * target, 0) / denominator));
};

function crossValidatedErrors(tuples: readonly Tuple[], proposed: number): { readonly proposed: number | null; readonly fitted: number | null } {
  if (tuples.length === 0) return { proposed: null, fitted: null };
  const ordered = [...tuples].sort(byId);
  let proposedError = 0;
  let fittedError = 0;
  for (let fold = 0; fold < FOLDS; fold += 1) {
    const held = ordered.filter((_, index) => index % FOLDS === fold);
    const fitted = fittedWeight(ordered.filter((_, index) => index % FOLDS !== fold));
    for (const { offset, target } of held) {
      proposedError += (proposed * offset - target) ** 2;
      fittedError += (fitted * offset - target) ** 2;
    }
  }
  const precision = 1e6;
  return { proposed: Math.round((proposedError / tuples.length) * precision) / precision, fitted: Math.round((fittedError / tuples.length) * precision) / precision };
}

export interface WeightClass {
  readonly tuples: number;
  readonly influential: number;
  readonly proposed: number;
  readonly fitted: number | null;
  /** The mean squared error on the held-out folds, by the proposed weight and by the fitted weight. */
  readonly mseProposed: number | null;
  readonly mseFitted: number | null;
  readonly replace: boolean;
}

export interface GapWeight {
  readonly tuples: number;
  readonly certain: WeightClass;
  readonly uncertain: WeightClass;
  readonly decision: 'keep' | 'replace';
}

const ratingOf = (row: Row, uncertain: boolean): Rating => ({
  decision: { label: RATING_LABEL, ...(row.concentration === undefined || typeof row.given !== 'number' ? {} : { score: row.given / (LEVELS[row.decisionType]!.length - 1) }), uncertain },
  ...(typeof row.given === 'number' ? { level: row.given } : {}),
  levels: LEVELS[row.decisionType]!,
  ...(row.concentration === undefined ? {} : { confidence: row.concentration }),
});

/**
 * Section 8. The tuples come from the labeled ratings of a gap that state a rule. The value of the proposed weight is
 * the output of `gapValue` for the rating, so the report compares the fitted weight with the code of the ranking.
 */
export function gapWeightOf(rows: readonly Row[], thresholds: { readonly importance: number; readonly novelty: number }): GapWeight {
  const tuplesOf = (uncertain: boolean): Tuple[] =>
    rows.flatMap((row) => {
      if (row.rule === undefined || (GAP_TYPES as readonly string[]).includes(row.decisionType) === false || typeof row.label !== 'number') return [];
      const member = row.decisionType === 'gap_importance' ? 'importance' : 'novelty';
      const threshold = member === 'importance' ? thresholds.importance : thresholds.novelty;
      if (certainAt(row, threshold) === uncertain) return [];
      const rating = ratingOf(row, uncertain);
      // Each member of the score changes its own value alone, so the other member is a rating without a level.
      const score: GapScore = { source: 'decision_provider', importance: member === 'importance' ? rating : skippedGap().importance, novelty: member === 'novelty' ? rating : skippedGap().novelty };
      const gap = { id: row.id, text: '', version: '', importance: row.rule.planImportance, state: row.rule.state };
      const ruleValue = gapValue(gap)[member];
      const value = gapValue(gap, score)[member];
      return [{ id: row.id, ruleValue, offset: (value - ruleValue) / PROPOSED_WEIGHT[uncertain ? 'uncertain' : 'certain'], target: row.label / (LEVELS[row.decisionType]!.length - 1) - ruleValue }];
    });
  const classOf = (uncertain: boolean): WeightClass => {
    const tuples = tuplesOf(uncertain);
    const proposed = PROPOSED_WEIGHT[uncertain ? 'uncertain' : 'certain'];
    const errors = crossValidatedErrors(tuples, proposed);
    const influential = tuples.filter(({ offset }) => Math.abs(offset) >= INFLUENTIAL).length;
    const replace = tuples.length > 0 && influential >= MIN_INFLUENTIAL && errors.fitted !== null && errors.proposed !== null && errors.fitted < errors.proposed;
    return { tuples: tuples.length, influential, proposed, fitted: tuples.length === 0 ? null : round(fittedWeight(tuples)), mseProposed: errors.proposed, mseFitted: errors.fitted, replace };
  };
  const certain = classOf(false);
  const uncertain = classOf(true);
  return { tuples: certain.tuples + uncertain.tuples, certain, uncertain, decision: certain.replace || uncertain.replace ? 'replace' : 'keep' };
}
