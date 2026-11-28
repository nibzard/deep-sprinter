import { z } from 'zod';
import { CONTRACT_LIMITS } from '../../service/validation/limits';
import { IdSchema, ISODateTimeSchema, SourceUrlSchema, text } from '../../service/validation/primitives';
import { PROVIDER_LIMITS } from '../requests';

/**
 * The shape of a fixture set. A fixture set is data: the default set is in `data.ts`, and a test can pass its own
 * set to `createFixtureProviders`. Each unknown member is an error, so that a typing error in a set is found when
 * the set loads.
 */

/** The name of a document or of a case in a fixture set: lower-case words that a hyphen joins. */
export const FixtureNameSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Expected lower-case words that a hyphen joins');

/** What a question of the fixture set shows. spec.md §13.4 asks for the last two kinds. */
export const FIXTURE_CASE_KINDS = ['answerable', 'ambiguous', 'insufficient_evidence'] as const;
export type FixtureCaseKind = (typeof FIXTURE_CASE_KINDS)[number];

const RELATIONS = ['supports', 'contradicts', 'insufficient'] as const;

const ScoreSchema = z.number().min(0).max(1);

/** A stored decision. `score` is the confidence in the label, from 0 to 1. */
export const StoredDecisionSchema = z.strictObject({
  label: text(CONTRACT_LIMITS.labelChars),
  score: ScoreSchema.optional(),
  uncertain: z.boolean().optional(),
});
export type StoredDecision = z.output<typeof StoredDecisionSchema>;

export const FixtureDocumentSchema = z.strictObject({
  id: FixtureNameSchema,
  /** An absolute http or https link without credentials, as for each source of the contract. */
  url: SourceUrlSchema,
  title: text(CONTRACT_LIMITS.sourceTitleChars),
  publishedAt: ISODateTimeSchema.optional(),
  /** Documents with the same group depend on one origin. They are not independent corroboration. */
  independenceGroup: text(CONTRACT_LIMITS.independenceGroupChars).optional(),
  /** The words for which a search returns the document. A query term that equals a keyword scores one point. */
  keywords: z.array(text(100)).min(1),
  /** The text that a search returns: a `search_excerpt` capture. */
  snippet: text(1_000),
  /** The text that extraction returns: a `full_content` capture. Each claim quote occurs in it. */
  content: text(PROVIDER_LIMITS.documentChars),
});
export type FixtureDocument = z.output<typeof FixtureDocumentSchema>;

const RequiredQuestionSchema = z.strictObject({
  id: IdSchema,
  text: text(500),
  importance: z.number().nonnegative(),
});

const PlanBranchSchema = z.looseObject({
  id: IdSchema,
  objective: text(PROVIDER_LIMITS.objectiveChars),
  requiredQuestionIds: z.array(IdSchema).min(1),
  queries: z.array(text(PROVIDER_LIMITS.queryChars)).min(1),
  hypothesis: text(1_000).optional(),
});

/**
 * A stored research plan. This object is loose: a member that `ResearchPlan` does not define, such as an assumption
 * about an ambiguous question, passes to the caller of `plan`.
 */
export const FixturePlanSchema = z.looseObject({
  question: text(CONTRACT_LIMITS.topicChars),
  requiredQuestions: z.array(RequiredQuestionSchema).min(1),
  branches: z.array(PlanBranchSchema).min(1),
});

const AnalysisSchema = z.strictObject({
  branchId: IdSchema,
  followUpQueries: z.array(text(PROVIDER_LIMITS.queryChars)),
  notes: text(2_000),
});

const ClaimSchema = z.strictObject({
  text: text(1_000),
  /** The exact passage of the content of the document that supports the claim. */
  quote: text(2_000),
  document: FixtureNameSchema,
});

const ClassificationSchema = z.strictObject({
  text: text(PROVIDER_LIMITS.classificationTextChars),
  labels: z.array(text(CONTRACT_LIMITS.labelChars)).min(1),
  decision: StoredDecisionSchema,
});

const JudgmentSchema = z.strictObject({
  claim: text(PROVIDER_LIMITS.claimChars),
  passage: text(PROVIDER_LIMITS.passageChars),
  decision: StoredDecisionSchema.extend({ label: z.enum(RELATIONS) }),
});

const ScoreEntrySchema = z.strictObject({
  prompt: text(CONTRACT_LIMITS.topicChars),
  candidate: text(PROVIDER_LIMITS.passageChars),
  decision: StoredDecisionSchema,
});

export const FixtureCaseSchema = z.strictObject({
  id: FixtureNameSchema,
  kind: z.enum(FIXTURE_CASE_KINDS),
  question: text(CONTRACT_LIMITS.topicChars),
  /** The `plan` call for this question gives no answer until the signal of the call fires. A test uses it for a time limit. */
  stall: z.boolean().optional(),
  plan: FixturePlanSchema,
  /** The stored answer of `analyze` for each branch of the plan. */
  analyses: z.array(AnalysisSchema),
  /** The stored claims that `extract` returns for this question. */
  claims: z.array(ClaimSchema),
  classifications: z.array(ClassificationSchema),
  judgments: z.array(JudgmentSchema),
  scores: z.array(ScoreEntrySchema),
});

export const FixtureSetSchema = z.strictObject({
  version: z.literal(1),
  name: text(100),
  documents: z.array(FixtureDocumentSchema),
  cases: z.array(FixtureCaseSchema),
});
export type FixtureSetInput = z.input<typeof FixtureSetSchema>;
export type FixtureCaseInput = z.input<typeof FixtureCaseSchema>;
export type FixtureSetData = z.output<typeof FixtureSetSchema>;
