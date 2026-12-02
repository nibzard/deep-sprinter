import type { EvidenceLedger } from './types';

/**
 * A required question is material when its importance is at least this value (spec.md §4.6: "material questions",
 * "a material gap"). The specification sets no number. The plan states the importance of a question from 0 to 1.
 */
export const MATERIAL_IMPORTANCE = 0.8;

/** The required questions that are material to the answer. A plan with no material question keeps each of its questions. */
export function materialQuestions(ledger: EvidenceLedger) {
  const questions = ledger.plan?.requiredQuestions ?? [];
  const material = questions.filter(({ importance }) => importance >= MATERIAL_IMPORTANCE);
  return material.length > 0 ? material : questions;
}

/** The state of the coverage of a required question: `covered`, `partial` or `missing` (spec.md §4.6). A question without an assessment is `missing`. */
export function coverageState(ledger: EvidenceLedger, id: string) {
  return ledger.coverage.find(({ requiredQuestionId }) => requiredQuestionId === id)?.state ?? 'missing';
}
