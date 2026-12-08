import { z } from 'zod';
import { PASSAGE_TEXT_CHARS } from '../../research/evidence/index';
import { CONTRACT_LIMITS } from '../../service/validation/limits';
import { text } from '../../service/validation/primitives';

// A provider can add a member to an answer. So the schema of an answer drops a member that it does not name, and it
// refuses a known member of another form. It names only the members that the adapter reads.

/**
 * The most required questions that a plan can have. The number of a required question then has a small bound in the
 * schema of the answer, and not the largest safe integer.
 */
const MOST_REQUIRED_QUESTIONS = 64;

/**
 * The form of the answer of `plan`. The model states no identifier of a required question or of a branch: the adapter
 * gives each one its identifier, and the model names a required question by its number. An assumption is the one item
 * whose identifier the model states (spec.md §4.2). The bounds are those of a plan that the evidence ledger accepts.
 */
export const PlanAnswerSchema = z.object({
  /**
   * Each assumption that the plan makes about an ambiguous question. The member is optional: a question with one
   * meaning needs no assumption. The text has the bound of the hypothesis of a branch.
   */
  assumptions: z.array(z.object({ id: text(CONTRACT_LIMITS.idChars), text: text(CONTRACT_LIMITS.topicChars) })).optional(),
  requiredQuestions: z.array(
    z.object({ text: text(CONTRACT_LIMITS.topicChars), importance: z.number().min(0).max(1) }),
  ),
  branches: z.array(
    z.object({
      objective: text(CONTRACT_LIMITS.topicChars),
      hypothesis: text(CONTRACT_LIMITS.topicChars).optional(),
      /** The numbers of the required questions that the branch serves. The first required question has the number 0. */
      requiredQuestions: z.array(z.int().min(0).max(MOST_REQUIRED_QUESTIONS - 1)),
      /** The adapter checks that each query is a valid search request: that is the rule of the port, not a bound. */
      queries: z.array(z.string()),
    }),
  ),
});
export type PlanAnswer = z.output<typeof PlanAnswerSchema>;

/**
 * The form of the answer of `extract` for a call with `sources` sources. The bounds of a claim are the bounds of the
 * evidence ledger: it refuses a text or a quote above them. So the adapter leaves out a claim above a bound, and the
 * ledger does not reject the batch for it.
 */
export function extractionAnswerSchema(sources: number, questions = 0, timed = false) {
  return z.object({
    claims: z.array(
      z.object({
        /** The number of the source of the claim. The first source has the number 0. */
        source: z.int().min(0).max(sources - 1),
        quote: text(PASSAGE_TEXT_CHARS),
        text: text(CONTRACT_LIMITS.cardSummaryChars),
        ...(questions === 0 ? {} : { coveredQuestions: z.array(z.int().min(0).max(questions - 1)) }),
        ...(timed ? { eventTime: z.string().nullable() } : {}),
      }),
    ),
  });
}
export type ExtractionAnswer = z.output<ReturnType<typeof extractionAnswerSchema>>;
export type ExtractionClaim = ExtractionAnswer['claims'][number];

/** The form of one claim of an extraction answer without its bounds and without the number of its source. */
export const ClaimShapeSchema = z.object({
  source: z.int(),
  quote: z.string(),
  text: z.string(),
  coveredQuestions: z.array(z.int()).optional(),
  eventTime: z.string().nullable().optional(),
});
export const ExtractionAnswerShape = z.object({ claims: z.array(ClaimShapeSchema) });

/** The form of the answer of `analyze`. The notes are short: the adapter persists a brief justification (spec.md §5.1). */
export const AnalysisAnswerSchema = z.object({
  followUpQueries: z.array(z.string()),
  notes: text(CONTRACT_LIMITS.cardSummaryChars),
});
export type AnalysisAnswer = z.output<typeof AnalysisAnswerSchema>;

/**
 * The JSON Schema of a contract of an answer, for the `response_format` of a request. It states no dialect: a
 * provider accepts a part of JSON Schema and has its own rules for that part.
 */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema, ...json } = z.toJSONSchema(schema, { target: 'draft-7' });
  return json;
}
