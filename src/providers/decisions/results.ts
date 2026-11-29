import type { Decision } from '../index';
import { RATING_LABEL, type BinaryJudgment, type ChoiceJudgment, type Rating } from './types';

/** Freezes `value` and each object below it. A result has only data, so no caller can change it after the adapter made it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** A decision. It states `uncertain` only when the judgment is uncertain, as the fixture adapter does. */
export function decisionOf(label: string, score: number | undefined, uncertain: boolean): Decision {
  return deepFreeze({ label, ...(score === undefined ? {} : { score }), ...(uncertain ? { uncertain: true } : {}) });
}

/**
 * The decision of a label with the strength that the decision provider stated for it. The decision is certain only
 * when a threshold exists for its type and for the model that answered, and the strength is at or above the threshold
 * (spec.md §5.2: a score of one adapter does not set the threshold for another). A decision without a strength or
 * without a threshold is uncertain, and it keeps its strength.
 */
export function decided(label: string, strength: number | undefined, threshold: number | undefined): Decision {
  const certain = strength !== undefined && threshold !== undefined && strength >= threshold;
  return decisionOf(label, strength, !certain);
}

/** A judgment of two outcomes from the probability of `yes` that the decision provider stated, from 0 to 1. */
export function binaryOf(probability: number, threshold: number | undefined): BinaryJudgment {
  const yes = probability >= 0.5;
  return deepFreeze({ decision: decided(yes ? 'yes' : 'no', yes ? probability : 1 - probability, threshold), probability });
}

/** A choice among labels from the distribution that the decision provider stated. The label is the one with the most probability. */
export function choiceOf<Label extends string>(
  label: Label,
  probabilities: Readonly<Record<string, number>> | undefined,
  confidence: number | undefined,
  threshold: number | undefined,
): ChoiceJudgment<Label> {
  return deepFreeze({
    decision: decided(label, probabilities?.[label], threshold),
    label,
    ...(probabilities === undefined ? {} : { probabilities: probabilities as Readonly<Record<Label, number>> }),
    ...(confidence === undefined ? {} : { confidence }),
  });
}

/**
 * A rating from the answer of the decision provider. `decision.score` is the position on the levels, from 0 for the
 * first level to 1 for the last. Its strength is the concentration that the provider stated, so a rating without a
 * concentration is uncertain. A rating without a score is a decision without a score.
 */
export function ratingOf(
  answer: { readonly score?: number; readonly probabilities?: Readonly<Record<string, number>>; readonly confidence?: number },
  levels: readonly string[],
  threshold: number | undefined,
): Rating {
  const span = levels.length - 1;
  const score = answer.score === undefined || span <= 0 ? undefined : answer.score / span;
  const certain = score !== undefined && answer.confidence !== undefined && threshold !== undefined && answer.confidence >= threshold;
  return deepFreeze({
    decision: decisionOf(RATING_LABEL, score, !certain),
    ...(score === undefined ? {} : { level: answer.score }),
    levels: [...levels],
    ...(answer.probabilities === undefined ? {} : { probabilities: answer.probabilities }),
    ...(answer.confidence === undefined ? {} : { confidence: answer.confidence }),
  });
}

/** A judgment of two outcomes from a rule in code. The rule states no probability, so the judgment is uncertain. */
export function binaryByFilter(yes: boolean): BinaryJudgment {
  return deepFreeze({ decision: decisionOf(yes ? 'yes' : 'no', undefined, true) });
}

/** A choice from a rule in code. The rule states no distribution, so the judgment is uncertain. */
export function choiceByFilter<Label extends string>(label: Label): ChoiceJudgment<Label> {
  return deepFreeze({ decision: decisionOf(label, undefined, true), label });
}

/** A rating that no one made: a decision without a score, on the levels of its decision. */
export function skippedRating(levels: readonly string[]): Rating {
  return deepFreeze({ decision: decisionOf(RATING_LABEL, undefined, true), levels: [...levels] });
}
