import { z } from 'zod';
import { safeParseContract, type ContractValidationError } from '../../service/validation/errors';
import { text } from '../../service/validation/primitives';
import type { DecisionType } from '../decisions/types';

/** A question of the type `choice`: a choice among named criteria. The provider reads a criterion without a description by its name alone. */
export interface ChoiceQuestion {
  readonly type: 'choice';
  readonly instructions?: string;
  readonly criteria: Readonly<Record<string, string | null>>;
}

/** A question of the type `noul`: the probability from 0 (no) to 1 (yes) that its statement is true. */
export interface NoulQuestion {
  readonly type: 'noul';
  readonly instructions?: string;
  readonly criteria?: Readonly<Record<'true' | 'false', string>>;
}

/** A question of the type `score`: a rating on ordered levels. The position of a level is its score, from 0. */
export interface ScoreQuestion {
  readonly type: 'score';
  readonly instructions?: string;
  readonly criteria: readonly string[];
}

export type JevQuestion = ChoiceQuestion | NoulQuestion | ScoreQuestion;

/**
 * One named question of a request. The provider answers by the name. `decisionType` selects the threshold of the
 * answer.
 */
export interface JevQuestionEntry {
  /** The name of the question in the request. It is for the code: the provider does not send it to the model. */
  readonly id: string;
  readonly decisionType: DecisionType;
  readonly question: JevQuestion;
}

/** The name of a question in a request: letters, digits, `_`, `-` and `.`, at most 64 characters. */
export const QUESTION_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const INSTRUCTIONS = text(2_000);
const DESCRIPTION = text(2_000);
/** The name of a criterion of a choice. The provider reads a criterion without a description by its name. */
const CRITERION_NAME = text(2_000);
// The limits of the documentation of the API: 1 to 255 criteria for a choice, and 1 to 10 levels for a score.
export const MOST_CHOICE_CRITERIA = 255;
export const MOST_SCORE_LEVELS = 10;
// A rating needs two levels to have a position between them.
const LEAST_SCORE_LEVELS = 2;

// Each schema refuses a member that the documentation of the API does not state, so the adapter states the defect
// before it sends the request. The provider answers 422 to such a request and it leaves an uncertain charge.
const ChoiceQuestionSchema = z.strictObject({
  type: z.literal('choice'),
  instructions: INSTRUCTIONS.optional(),
  criteria: z
    .record(CRITERION_NAME, z.union([DESCRIPTION, z.null()]))
    .refine((criteria) => Object.keys(criteria).length >= 1 && Object.keys(criteria).length <= MOST_CHOICE_CRITERIA, 'It must have 1 to 255 criteria.'),
});
const NoulQuestionSchema = z.strictObject({
  type: z.literal('noul'),
  instructions: INSTRUCTIONS.optional(),
  criteria: z.strictObject({ true: DESCRIPTION.optional(), false: DESCRIPTION.optional() }).optional(),
});
const ScoreQuestionSchema = z.strictObject({
  type: z.literal('score'),
  instructions: INSTRUCTIONS.optional(),
  criteria: z.array(DESCRIPTION).min(LEAST_SCORE_LEVELS).max(MOST_SCORE_LEVELS),
});

/** The first problem of a value that a schema refused, with the member that has it. */
function firstIssueOf(error: ContractValidationError, root: string): string {
  const first = error.issues[0];
  return `${first.path === '' ? root : first.path} ${first.message}`;
}

/**
 * The first problem of a question of a request, or `undefined` for a valid question. The adapter states a problem
 * before it sends the request: the provider answers 400 to such a question, and a call that it refused leaves an
 * uncertain charge in the ledger.
 */
export function questionProblemOf(question: JevQuestion): string | undefined {
  if (typeof question !== 'object' || question === null || Array.isArray(question)) return 'The question must be an object.';
  const kind = (question as { type?: unknown }).type;
  if (kind !== 'choice' && kind !== 'noul' && kind !== 'score') return `The type of the question is "${String(kind)}", and not "choice", "noul" or "score".`;
  const result =
    kind === 'choice'
      ? safeParseContract(ChoiceQuestionSchema, question)
      : kind === 'noul'
        ? safeParseContract(NoulQuestionSchema, question)
        : safeParseContract(ScoreQuestionSchema, question);
  return result.success ? undefined : firstIssueOf(result.error, 'question');
}

/** A number from 0 to 1. `NaN` and an infinity are not numbers of a probability. */
const UNIT = z.number().min(0).max(1);
const ProbabilitiesSchema = z.record(z.string(), UNIT);

// Each schema names only the members that the adapter reads, because the API can add a member to an answer. The
// documentation makes `type`, `confidence` and `probabilities` necessary members of an answer. `type` must be the
// type of the question when it is present. The adapter needs no distribution and no concentration to read a label, so
// they are optional here: without them, it returns an uncertain result.
const ChoiceAnswerSchema = z.object({
  type: z.literal('choice').optional(),
  choice: z.string().min(1),
  confidence: UNIT.optional(),
  probabilities: ProbabilitiesSchema.optional(),
});
const NoulAnswerSchema = z.object({ type: z.literal('noul').optional(), noul: UNIT });
const ScoreAnswerSchema = z.object({
  type: z.literal('score').optional(),
  score: z.number().optional(),
  confidence: UNIT.optional(),
  probabilities: ProbabilitiesSchema.optional(),
});

/** The answer of the provider to one question, after its check. */
export type JevAnswer =
  | {
      readonly type: 'choice';
      /** The criterion with the most probability. It is a criterion of the question. */
      readonly choice: string;
      /** Absent when the provider stated no distribution. */
      readonly probabilities?: Readonly<Record<string, number>>;
      /** Absent when the provider stated no concentration. */
      readonly confidence?: number;
    }
  | { readonly type: 'noul'; readonly noul: number }
  | {
      readonly type: 'score';
      /** The position between the levels. Absent when the provider stated no usable score. */
      readonly score?: number;
      /** Absent when the provider stated no distribution. */
      readonly probabilities?: Readonly<Record<string, number>>;
      /** Absent when the provider stated no concentration. */
      readonly confidence?: number;
    };

export type AnswerCheck =
  | { readonly ok: true; readonly answer: JevAnswer }
  | { readonly ok: false; readonly problem: string };

/**
 * Checks the answer of one question at the boundary of the adapter. The adapter refuses an answer of another type
 * than its question, an answer without its label or its probability, a label that is not a criterion of its question,
 * and a probability or a score outside its range. An answer that states no distribution, no concentration or no score
 * is valid: the adapter returns an uncertain result for it.
 */
export function checkAnswer(question: JevQuestion, raw: unknown): AnswerCheck {
  const refused = (problem: string): AnswerCheck => ({ ok: false, problem });
  const isObject = typeof raw === 'object' && raw !== null && !Array.isArray(raw);
  const malformed = (error: ContractValidationError): AnswerCheck =>
    refused(isObject ? `The answer does not have the form that the API documents: ${firstIssueOf(error, 'answer')}.` : 'The provider stated no answer object for the question.');
  if (question.type === 'choice') {
    const result = safeParseContract(ChoiceAnswerSchema, raw);
    if (!result.success) return malformed(result.error);
    const { choice, confidence, probabilities } = result.data;
    // `hasOwn` and not `in`: a name that the prototype of the object has, as `constructor`, is no criterion.
    if (!Object.hasOwn(question.criteria, choice)) return refused(`The choice "${choice}" is not a criterion of its question.`);
    // A member that the provider did not state is absent, and it is not a member with the value `undefined`.
    return {
      ok: true,
      answer: Object.freeze({ type: 'choice', choice, ...(confidence === undefined ? {} : { confidence }), ...(probabilities === undefined ? {} : { probabilities }) }),
    };
  }
  if (question.type === 'noul') {
    const result = safeParseContract(NoulAnswerSchema, raw);
    if (!result.success) return malformed(result.error);
    return { ok: true, answer: Object.freeze({ type: 'noul', noul: result.data.noul }) };
  }
  const result = safeParseContract(ScoreAnswerSchema, raw);
  if (!result.success) return malformed(result.error);
  const { score, confidence, probabilities } = result.data;
  // The score is a position between the levels, so it is from 0 to the position of the last level.
  const last = question.criteria.length - 1;
  if (score !== undefined && (score < 0 || score > last)) return refused(`The score ${score} is outside the levels, from 0 to ${last}.`);
  return {
    ok: true,
    answer: Object.freeze({
      type: 'score',
      ...(score === undefined ? {} : { score }),
      ...(confidence === undefined ? {} : { confidence }),
      ...(probabilities === undefined ? {} : { probabilities }),
    }),
  };
}

/** The probabilities that the provider stated for `labels`, by label. The provider states a level of a score by its number. */
export function distributionOf(
  probabilities: Readonly<Record<string, number>> | undefined,
  labels: readonly string[],
): Readonly<Record<string, number>> {
  const distribution: Record<string, number> = {};
  for (const label of labels) {
    const probability = probabilities?.[label];
    if (probability !== undefined) distribution[label] = probability;
  }
  return Object.freeze(distribution);
}
