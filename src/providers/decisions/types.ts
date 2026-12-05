import { z } from 'zod';
import type { JudgmentSource, Relation } from '../../research/evidence/index';
import { INTENTS, COMPLEXITIES, RETRIEVAL_ROUTES } from '../../research/runs/intake';
import { safeParseContract } from '../../service/validation/errors';
import { CONTRACT_LIMITS } from '../../service/validation/limits';
import { ruleIssue, text } from '../../service/validation/primitives';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { CallContext, Decision, JudgmentInput } from '../index';
import { PROVIDER_LIMITS } from '../requests';

/**
 * Each decision that the adapters of `src/providers/decisions` make (spec.md §5.2). A threshold belongs to one model
 * version and to one of these types. `judge` of `DecisionProvider` makes the decision of the relation of a passage to a
 * claim, as the fixture adapter returns the labels of that relation, so it has the type `claim_relation`.
 */
export const DECISION_TYPES = [
  // The requests `classify` and `score` of `DecisionProvider`.
  'classification',
  'rating',
  // Intent, complexity and retrieval route.
  'intent',
  'complexity',
  'retrieval_route',
  // Source relevance and primary-source likelihood.
  'source_relevance',
  'primary_source_likelihood',
  // Claim-to-passage relation.
  'claim_relation',
  // Duplicate or redundant finding.
  'duplicate_finding',
  // Dependence of two sources: a copy, a syndication or a report that derives from another source.
  'source_dependence',
  // Gap importance and expected novelty.
  'gap_importance',
  'expected_novelty',
  // Answer relevance and correctness screening.
  'answer_relevance',
  'answer_correctness',
  // Final citation entailment screening.
  'citation_entailment',
] as const;
export type DecisionType = (typeof DECISION_TYPES)[number];

/**
 * A threshold by decision type, as a number from 0 to 1. A judgment is uncertain when its strength is below the
 * threshold of its type. The strength is the probability of the label of a choice or of a binary judgment. For a
 * rating, it is the concentration of the distribution over the levels. A type without a threshold gives uncertain
 * judgments.
 */
export type DecisionThresholds = Readonly<Partial<Record<DecisionType, number>>>;

/** The kinds of research request (spec.md §4.2). */
export { INTENTS, COMPLEXITIES, RETRIEVAL_ROUTES } from '../../research/runs/intake';
export type Intent = (typeof INTENTS)[number];

/** How much work a question needs. */
export type Complexity = (typeof COMPLEXITIES)[number];

/**
 * How the retrieval of a question starts (spec.md §4.4). `search_deep` is for a question that is difficult or niche,
 * or that needs independent source discovery.
 */
export type RetrievalRoute = (typeof RETRIEVAL_ROUTES)[number];

/** The relation of a passage to a claim. `Relation` is the type of the evidence domain. */
export type { Relation } from '../../research/evidence/index';

export const RELATIONS = ['supports', 'contradicts', 'insufficient'] as const satisfies readonly Relation[];

/** The labels of a judgment of two outcomes. */
export const BINARY_LABELS = ['yes', 'no'] as const;

/** The labels of the duplicate judgment of two statements. */
export const DUPLICATE_LABELS = ['duplicate', 'distinct'] as const;
export type DuplicateLabel = (typeof DUPLICATE_LABELS)[number];

/** The labels of the judgment of the dependence of two sources. */
export const DEPENDENCE_LABELS = ['dependent', 'independent'] as const;
export type DependenceLabel = (typeof DEPENDENCE_LABELS)[number];

/** The labels of the citation entailment screening. */
export const ENTAILMENT_LABELS = ['entailed', 'not_entailed'] as const;
export type EntailmentLabel = (typeof ENTAILMENT_LABELS)[number];

/** The label of the `Decision` of a rating. */
export const RATING_LABEL = 'score';

/** The levels of the rating of the importance of a gap, from the lowest to the highest. T004 measured them on 2026-11-27. */
export const GAP_IMPORTANCE_LEVELS: readonly string[] = Object.freeze([
  'Not needed: the answer is complete without it',
  'Minor: a nice-to-have detail',
  'Useful: strengthens one section',
  'Important: a material part of the answer is weak without it',
  'Critical: the main conclusion cannot stand without it',
]);

/** The levels of the rating of the expected novelty of closing a gap, from the lowest to the highest. */
export const GAP_NOVELTY_LEVELS: readonly string[] = Object.freeze([
  'Nothing new: the evidence that the run has already states it',
  'Little: a detail of what the evidence already states',
  'Some: one aspect that the evidence lacks',
  'Much: evidence that the run does not have',
  'A new line: evidence that changes what the answer can state',
]);

/**
 * A judgment of two outcomes. The label of `decision` is `yes` or `no`, and its score is the probability of that label.
 */
export interface BinaryJudgment {
  readonly decision: Decision;
  /** The probability of `yes`. Absent when the decision provider stated none, or when no model made the judgment. */
  readonly probability?: number;
}

/** A choice among labels: the label with the most probability, the distribution, and the decision. */
export interface ChoiceJudgment<Label extends string> {
  /** Its `label` is `Label`, and its score is the probability of that label. */
  readonly decision: Decision;
  readonly label: Label;
  /** The probability of each label. Absent when the decision provider stated none, or when no model made the judgment. */
  readonly probabilities?: Readonly<Record<Label, number>>;
  /** How concentrated the distribution is, from 0 to 1, as the decision provider stated it. */
  readonly confidence?: number;
}

/** A rating on ordered levels, from the lowest to the highest. */
export interface Rating {
  /** Its `label` is `score`, and its score is the position on the levels, from 0 to 1. */
  readonly decision: Decision;
  /** The position on the levels: 0 for the first level, and `levels.length - 1` for the last. Absent when no usable score exists. */
  readonly level?: number;
  readonly levels: readonly string[];
  /** The probability of each level, by the number of the level. */
  readonly probabilities?: Readonly<Record<string, number>>;
  /** How concentrated the distribution is, from 0 to 1, as the decision provider stated it. */
  readonly confidence?: number;
}

/** What the code decides after the screening of an answer (spec.md §4.5, §5.2). */
export type Escalation = 'none' | 'research_model' | 'more_retrieval' | 'both';

const QUESTION = text(CONTRACT_LIMITS.topicChars);
const TITLE = text(CONTRACT_LIMITS.sourceTitleChars);
const CLAIM = text(PROVIDER_LIMITS.claimChars);
const PASSAGE = text(PROVIDER_LIMITS.passageChars);

/** Request of the intent classification: the research question. */
export const IntentInputSchema = z.object({ question: QUESTION });
export type IntentInput = z.output<typeof IntentInputSchema>;

/** Request of the relevance judgment of one source. `snippet` is the search excerpt or a passage of the source. */
export const SourceInputSchema = z.object({ question: QUESTION, title: TITLE, snippet: PASSAGE });
export type SourceInput = z.output<typeof SourceInputSchema>;

/** Request of the relevance judgment of several sources in one call. */
export const SourceBatchInputSchema = z.object({
  question: QUESTION,
  sources: z.array(z.object({ title: TITLE, snippet: PASSAGE })).min(1).max(PROVIDER_LIMITS.sourcesPerJudgment),
});
/** `sources` is `readonly`, so a caller can pass a list that is frozen. */
export type SourceBatchInput = Readonly<{ question: string; sources: readonly Pick<SourceInput, 'title' | 'snippet'>[] }>;

/** Request of the relation judgment of several claim-passage pairs in one call. */
export const ClaimBatchInputSchema = z.object({
  pairs: z.array(z.object({ claim: CLAIM, passage: PASSAGE })).min(1).max(PROVIDER_LIMITS.pairsPerJudgment),
});
/** `pairs` is `readonly`, so a caller can pass a list that is frozen. */
export type ClaimBatchInput = Readonly<{ pairs: readonly JudgmentInput[] }>;

/** Request of the duplicate judgment of two statements. */
export const DuplicateInputSchema = z.object({ first: CLAIM, second: CLAIM });
export type DuplicateInput = z.output<typeof DuplicateInputSchema>;

/**
 * Request of the judgment of the dependence of several pairs of sources in one call. A pair names two different items
 * of `sources`, by their number from 0, the lower number first.
 */
export const DependenceBatchInputSchema = z
  .object({
    sources: z.array(z.object({ title: TITLE, snippet: PASSAGE })).min(2).max(PROVIDER_LIMITS.sourcesPerJudgment),
    pairs: z.array(z.object({ first: z.int().min(0), second: z.int().min(0) })).min(1).max(PROVIDER_LIMITS.pairsPerJudgment),
  })
  .check(({ value, issues }) => {
    for (const [index, pair] of value.pairs.entries()) {
      if (pair.first >= pair.second || pair.second >= value.sources.length) {
        issues.push(ruleIssue(pair, ['pairs', index], 'inconsistent_fields', 'A pair must name two different items of `sources`, by their number from 0, the lower number first.'));
      }
    }
  });
/** `sources` and `pairs` are `readonly`, so a caller can pass lists that are frozen. */
export type DependenceBatchInput = Readonly<{
  sources: readonly Pick<SourceInput, 'title' | 'snippet'>[];
  pairs: readonly { readonly first: number; readonly second: number }[];
}>;

/** Request of the rating of a gap. `covered` states what the evidence already establishes. */
export const GapInputSchema = z.object({ question: QUESTION, covered: PASSAGE, gap: QUESTION });
export type GapInput = z.output<typeof GapInputSchema>;

/** Request of the screening of an answer. `pivotal` is `true` when a main conclusion of the report depends on the answer. */
export const AnswerScreenInputSchema = z.object({ question: QUESTION, answer: CLAIM, evidence: PASSAGE, pivotal: z.boolean() });
export type AnswerScreenInput = z.output<typeof AnswerScreenInputSchema>;

/** Request of the citation entailment screening of one statement against the passage that its citation names. */
export const CitationInputSchema = z.object({ statement: CLAIM, passage: PASSAGE });
export type CitationInput = z.output<typeof CitationInputSchema>;

/** Request of the citation entailment screening of several statements in one call. */
export const CitationBatchInputSchema = z.object({
  citations: z.array(z.object({ statement: CLAIM, passage: PASSAGE })).min(1).max(PROVIDER_LIMITS.pairsPerJudgment),
});
/** `citations` is `readonly`, so a caller can pass a list that is frozen. */
export type CitationBatchInput = Readonly<{ citations: readonly CitationInput[] }>;

/** The model that answered, as its response states it. It is absent when no model made the judgment. */
export interface JudgedByModel {
  readonly model?: string;
}

/** Response of the intent classification. */
export interface IntentClassification extends JudgedByModel {
  readonly source: JudgmentSource;
  readonly intent: ChoiceJudgment<Intent>;
  readonly complexity: ChoiceJudgment<Complexity>;
  readonly route: ChoiceJudgment<RetrievalRoute>;
}

/** Response of the relevance judgment of a source. */
export interface SourceJudgment extends JudgedByModel {
  readonly source: JudgmentSource;
  /** `yes`: the source helps to answer the question. */
  readonly relevance: BinaryJudgment;
  /** `yes`: the source is the origin of what it states, for example an official document or original research. */
  readonly primarySource: BinaryJudgment;
}

/** Response of the claim-to-passage judgment: how a passage relates to a claim. */
export interface ClaimRelation extends JudgedByModel {
  readonly source: JudgmentSource;
  readonly relation: ChoiceJudgment<Relation>;
}

/**
 * How the duplicate judgment of two statements was made. `exact_text`: the two statements have the same normalized
 * text. `lexical`: a comparison of their words found that they cannot be duplicates. `decision_provider`: the decision
 * provider judged a pair that the comparison found plausible. `skipped`: the decision provider failed on such a pair.
 */
export type DuplicateScreen = 'exact_text' | 'lexical' | 'decision_provider' | 'skipped';

/** Response of the duplicate judgment of two statements. The label of `decision` is `duplicate` or `distinct`. */
export interface DuplicateJudgment extends JudgedByModel {
  readonly source: JudgmentSource;
  readonly decision: Decision;
  readonly screen: DuplicateScreen;
  /** The probability that the two statements are duplicates. */
  readonly probability?: number;
}

/**
 * How the judgment of the dependence of two sources was made. `exact_text`: the two sources have the same normalized
 * text. `decision_provider`: the decision provider judged the pair. `skipped`: the decision provider failed on that
 * pair.
 */
export type DependenceScreen = 'exact_text' | 'decision_provider' | 'skipped';

/**
 * Response of the judgment of the dependence of two sources (spec.md §4.5: "syndicated copies and derivative
 * reporting are not independent corroboration"). The judgment reads the title and the excerpt of each source. The
 * label of `decision` is `dependent` when the two sources derive from one origin.
 */
export interface DependenceJudgment extends JudgedByModel {
  readonly source: JudgmentSource;
  readonly decision: Decision;
  readonly screen: DependenceScreen;
  /** The probability that the two sources are dependent. */
  readonly probability?: number;
}

/** Response of the rating of a gap. */
export interface GapScore extends JudgedByModel {
  readonly source: JudgmentSource;
  /** How important it is to close the gap for a complete answer. */
  readonly importance: Rating;
  /** How much new information closing the gap adds to the evidence that the run already has. */
  readonly novelty: Rating;
}

/** Response of the screening of an answer. */
export interface AnswerScreening extends JudgedByModel {
  readonly source: JudgmentSource;
  /** `yes`: the answer addresses the question. */
  readonly relevance: BinaryJudgment;
  /** `yes`: the evidence establishes that the answer is correct. */
  readonly correctness: BinaryJudgment;
  readonly escalation: Escalation;
}

/** Response of the citation entailment screening. The label of `decision` is `entailed` or `not_entailed`. */
export interface CitationCheck extends JudgedByModel {
  readonly source: JudgmentSource;
  readonly decision: Decision;
  /** The probability that the passage entails the statement. */
  readonly probability?: number;
}

/**
 * The escalation that the code decides after the screening of an answer. Only a pivotal answer gets an escalation
 * (spec.md §4.5). An answer that addresses another question needs none. An uncertain judgment goes to the research
 * model. An answer that the evidence does not establish goes to more retrieval, because an independent search can
 * find the competing answer. `researchModelChecked` is `true` when the research model already made a judgment of this
 * screening, so the code does not send the answer to it again.
 */
export function escalationOf(
  relevance: BinaryJudgment,
  correctness: BinaryJudgment,
  options: { readonly pivotal: boolean; readonly researchModelChecked: boolean },
): Escalation {
  if (!options.pivotal || relevance.decision.label === 'no') return 'none';
  const check = !options.researchModelChecked && (relevance.decision.uncertain === true || correctness.decision.uncertain === true);
  const investigate = correctness.decision.label === 'no';
  if (check && investigate) return 'both';
  if (check) return 'research_model';
  if (investigate) return 'more_retrieval';
  return 'none';
}

/**
 * Checks a request of a decision. `name` is the decision, for example `judgeSource`. Each problem is an
 * `invalid_input` error whose message names the member.
 */
export function parseDecisionInput<T>(schema: z.ZodType<T>, value: unknown, site: ProviderCallSite, name: string): T {
  const result = safeParseContract(schema, value);
  if (result.success) return result.data;
  const first = result.error.issues[0];
  const member = first.path === '' ? 'input' : `input.${first.path}`;
  throw new ProviderError('invalid_input', {
    ...site,
    detail: member,
    message: `${name} needs a valid request: ${member} ${first.message}`,
  });
}

/**
 * The decisions of spec.md §5.2. An adapter of a decision provider makes them with its serving protocol, and it
 * validates each answer at its boundary. A call throws a `ProviderError` when the adapter has no usable answer.
 */
export interface ResearchDecisions {
  classifyIntent(input: IntentInput, context: CallContext): Promise<IntentClassification>;
  judgeSource(input: SourceInput, context: CallContext): Promise<SourceJudgment>;
  /** Judges several sources in one call. The results are in the order of `sources`. */
  judgeSources(input: SourceBatchInput, context: CallContext): Promise<readonly SourceJudgment[]>;
  judgeClaim(input: JudgmentInput, context: CallContext): Promise<ClaimRelation>;
  /** Judges several claim-passage pairs in one call. The results are in the order of `pairs`. */
  judgeClaims(input: ClaimBatchInput, context: CallContext): Promise<readonly ClaimRelation[]>;
  judgeDuplicate(input: DuplicateInput, context: CallContext): Promise<DuplicateJudgment>;
  /** Judges several pairs of sources in one call. The results are in the order of `pairs`. */
  judgeDependence(input: DependenceBatchInput, context: CallContext): Promise<readonly DependenceJudgment[]>;
  scoreGap(input: GapInput, context: CallContext): Promise<GapScore>;
  scoreGaps?(inputs: readonly GapInput[], context: CallContext): Promise<readonly GapScore[]>;
  screenAnswer(input: AnswerScreenInput, context: CallContext): Promise<AnswerScreening>;
  checkCitation(input: CitationInput, context: CallContext): Promise<CitationCheck>;
  /** Screens several statements in one call. The results are in the order of `citations`. */
  checkCitations(input: CitationBatchInput, context: CallContext): Promise<readonly CitationCheck[]>;
}
