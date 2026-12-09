import type { DossierStopReason, Id, ISODateTime, ResearchPlan } from '../runs/index';

/**
 * The status of a claim (the rule `computeStatus` of the upstream ledger):
 * - `open`: no passage supports the claim and no passage contradicts it.
 * - `supported`: at least one passage supports the claim, and no passage contradicts it.
 * - `contested`: at least one passage supports the claim, and at least one passage contradicts it.
 * - `refuted`: no passage supports the claim, and at least one passage contradicts it.
 */
export type ClaimStatus = 'open' | 'supported' | 'contested' | 'refuted';

/** How a passage relates to a claim. `insufficient`: the passage is about the claim but proves nothing. */
export type Relation = 'supports' | 'contradicts' | 'insufficient';

/** What a claim states. A merged claim keeps the kind that states the least. */
export type ClaimKind = 'fact' | 'estimate' | 'inference' | 'hypothesis';

/** Provenance quality of a passage, from the most to the least authoritative (upstream `SourceTier`). */
export type SourceTier = 'primary' | 'secondary' | 'blog' | 'forum' | 'unreliable';

export interface SourceSnapshot {
  id: Id;
  runId: Id;
  url: string;
  canonicalUrl: string;
  title: string;
  retrievedAt: ISODateTime;
  publishedAt?: ISODateTime;
  provider: 'parallel' | 'exa' | 'steel' | 'direct' | 'fixture' | 'local_corpus';
  captureType: 'search_excerpt' | 'full_content';
  contentHash: string;
  contentRef: string;
  independenceGroup?: string;
}

export interface EvidencePassage {
  id: Id;
  sourceId: Id;
  text: string;
  pageNumber?: number;
  /** The position of `text` in the captured content, in Unicode code points. */
  startOffset?: number;
  endOffset?: number;
}

/**
 * Where a judgment comes from. `decision_provider`: the decision provider of the deployment made it.
 * `deterministic_filter`: a rule in code made it. `research_model`: the research model made it, after an escalation
 * or after the decision provider failed. `skipped`: no one made it, so its label is the safe label and the judgment
 * is uncertain.
 */
export type JudgmentSource = 'decision_provider' | 'deterministic_filter' | 'research_model' | 'skipped';

/**
 * The judgment of a judge about one link, when a judge made the link. The judge is the decision provider, a rule in
 * code or the research model.
 */
export interface ClaimJudgment {
  providerId: string;
  modelId?: string;
  calibrationVersion?: string;
  /** The strength that the judge stated for its label. A judgment signal: the status of a claim, its support and its rank read no score. */
  score?: number;
  reason?: string;
  /** The relation that the judge chose. Absent when the judgment is not a verdict on the relation of a passage to a claim. */
  label?: Relation;
  /** The probability of each relation as the judge stated it. A judgment signal, and not a probability of truth: no rule reads it. */
  probabilities?: Readonly<Record<Relation, number>>;
  /** `true` when the strength of the judgment is below the threshold of its type, or when no calibrated threshold exists. */
  uncertain?: boolean;
  source?: JudgmentSource;
}

/** A verdict of a judge on the relation of one passage to one claim. */
export interface RelationVerdict {
  readonly kind: 'relation';
  /** The claim in the form in which the ledger identifies it: its normalized text. */
  readonly claim: string;
  readonly passageId: Id;
  readonly relation: Relation;
  readonly judgment: ClaimJudgment;
}

/** A verdict of a judge on two statements that a cheap comparison found similar. */
export interface DuplicateVerdict {
  readonly kind: 'duplicate';
  /** The two statements in their normalized form. */
  readonly claims: readonly [string, string];
  /** `duplicate`: the judge confirmed that the two statements make the same claim. `distinct`: they stay two claims. */
  readonly label: 'duplicate' | 'distinct';
  readonly judgment: ClaimJudgment;
}

/** A decision of a judge about one question: its label, its strength and whether it is uncertain. */
export interface JudgmentDecision {
  readonly label: string;
  readonly score?: number;
  readonly uncertain?: boolean;
}

/** What the code decides after the screening of a pivotal answer (spec.md §4.5). */
export type AnswerEscalation = 'none' | 'research_model' | 'more_retrieval' | 'both';

/** The screening of a pivotal claim: the relevance and the correctness are judged apart. */
export interface AnswerVerdict {
  readonly kind: 'answer';
  /** The claim in its normalized form. */
  readonly claim: string;
  readonly questionId: Id;
  /** `yes`: the claim addresses the required question. */
  readonly relevance: JudgmentDecision;
  /** `yes`: the evidence establishes that the claim is correct. */
  readonly correctness: JudgmentDecision;
  /** What the code decided after the screening, after the check by the research model when that check ran. */
  readonly escalation: AnswerEscalation;
  readonly judgment: ClaimJudgment;
}

/** A verdict as the judge states it, before the ledger accepts it. */
export type VerdictInput = RelationVerdict | DuplicateVerdict | AnswerVerdict;

/** A verdict that the ledger accepted. The ledger never changes it. */
export type Verdict = VerdictInput & { readonly id: Id; readonly batchId: Id };

/** What one verification task states in one step. */
export interface VerdictBatch {
  /** A batch that the ledger already applied changes nothing. */
  id: Id;
  runId: Id;
  verdicts: VerdictInput[];
}

export interface ClaimEvidenceLink {
  claimId: Id;
  passageId: Id;
  relation: Relation;
  judgment?: ClaimJudgment;
  /** Provenance quality of the passage. Absent when the branch did not set it; the support rule then counts `secondary`. */
  sourceTier?: SourceTier;
  /** The raw candidate claims that stated this link. The consolidation sets it on each link that it makes. */
  candidateIds?: Id[];
}

export interface ResearchClaim {
  id: Id;
  runId: Id;
  /** Starts at 1. Each change of another member increases the version. */
  version: number;
  text: string;
  kind: ClaimKind;
  status: ClaimStatus;
  requiredQuestionIds: Id[];
  branchIds: Id[];
  /** The passages that support, contradict or fail the claim. */
  evidenceIds: Id[];
  qualifiers?: string[];
  asOf?: string;
  /** The number of independent sources that support the claim (upstream `independentCorroboration`). The consolidation sets it on each claim that it makes. */
  independentCorroboration?: number;
  /** The contradiction groups that have this claim. The consolidation sets it on each claim that it makes. */
  contradictionGroupIds: Id[];
}

/** A passage with the source snapshot that captured it. */
export interface Evidence {
  passage: EvidencePassage;
  source: SourceSnapshot;
}

export interface DerivedCalculation {
  id: Id;
  snippet: string;
  inputRefs: Id[];
  units?: string;
  runtimeVersion: string;
  output: string;
}

export interface ValueProvenance {
  claimId?: Id;
  sourceIds?: Id[];
}

export interface StructuredTable {
  id: Id;
  title: string;
  columns: string[];
  rows: string[][];
  cellProvenance?: (ValueProvenance | null)[][];
}

/**
 * The state of a required question, from the claims that answer it (the rule `updateCoverage` of the upstream ledger):
 * - `covered`: a claim is supported, and no claim is contested or refuted (upstream `answered`).
 * - `partial`: a claim answers the question, but no claim is supported, or a claim is contested or refuted (upstream `contradicted`).
 * - `missing`: no claim answers the question, or each claim that does is `open` (upstream `open`).
 */
export type CoverageState = 'covered' | 'partial' | 'missing';

export interface CoverageEntry {
  requiredQuestionId: Id;
  state: CoverageState;
  /** The claims that state that they answer the question. The consolidation sets it on each entry that it makes. */
  claimIds?: Id[];
}

/**
 * Claims that the same passages make incompatible (spec.md §6).
 * A passage that supports one claim and contradicts another puts both claims in one group.
 * The claims of a group stay apart: the ledger does not average them.
 */
export interface ContradictionGroup {
  /**
   * `contradiction-<n>`. The number follows the commit order of the consolidations: each new group of a consolidation
   * gets the next number above each number in use. A group keeps its identifier while it grows, and a group that
   * merges two or more groups keeps the highest identifier of those groups. An identifier names one group in a run.
   */
  id: Id;
  claimIds: Id[];
  /** The passages that make the claims incompatible. */
  passageIds: Id[];
  members: {
    claimId: Id;
    /** Passages of the group that support this claim. */
    supportingPassageIds: Id[];
    /** Passages of the group that contradict this claim. */
    contradictingPassageIds: Id[];
  }[];
  /**
   * Why the claims are a group: which passage supports and contradicts which claim, and how many of these relations
   * have a verdict. The consolidation composes it from the links. The ledger keeps the claims apart and computes no
   * average of them.
   */
  justification: string;
}

/** A part of the research question that the evidence does not settle at freeze. */
export interface UnresolvedItem {
  /** Absent for a contradiction group and for a screening. */
  questionId?: Id;
  /** The claims of a contradiction, or the finding of a screening. Absent for a required question without a full answer. */
  claimIds?: readonly Id[];
  description: string;
  importance: number;
}

/** One source of the citation index of a frozen dossier: the identifier that a report cites, and the source that it resolves to (spec.md §6). */
export interface Citation {
  /** `S` and a number without a leading zero, such as `S1`. Each capture of one page has the identifier of the page. */
  citationId: string;
  sourceId: Id;
  title: string;
  /** The link that the provider captured. */
  url: string;
  /** The link that identifies the page of the source. Each capture of one page has the same. A dossier that an older build froze has no such member. */
  canonicalUrl?: string;
}

/** The `FrozenEvidenceSnapshot` of a run: the complete immutable record that freeze captures (spec.md §6). */
export interface ResearchDossier {
  runId: Id;
  /** A frozen dossier is always version 1: no contribution changes it. */
  version: number;
  frozenAt: ISODateTime;
  question: string;
  plan: ResearchPlan;
  claims: readonly ResearchClaim[];
  passages: readonly EvidencePassage[];
  links: readonly ClaimEvidenceLink[];
  sources: readonly SourceSnapshot[];
  structuredTables?: readonly StructuredTable[];
  derivedCalculations?: readonly DerivedCalculation[];
  /** The groups at the freeze. The freeze sets it on each dossier that it makes. */
  contradictionGroups: readonly ContradictionGroup[];
  unresolved: readonly UnresolvedItem[];
  coverage: readonly CoverageEntry[];
  /** The verdicts at the freeze. The freeze sets it on each dossier that it makes. */
  verdicts: readonly Verdict[];
  /**
   * The citation index: `citations[i]` names `sources[i]`. A source is one capture of a page, and each capture of one
   * page has the identifier of the page: `S` and the position of the first capture of that page in `sources`, plus one.
   * The freeze sets it on each dossier that it makes. A dossier that an older build froze keeps the index that it has,
   * because a report of that time cites that index.
   */
  citations: readonly Citation[];
  stopReason: DossierStopReason;
}

export type Visual =
  | { kind: 'finding' }
  | { kind: 'metric'; value: number; unit: string; label: string; asOf?: string }
  | { kind: 'comparison'; entries: { label: string; value: string; claimId?: Id; sourceIds?: Id[] }[] }
  | {
      kind: 'chart';
      chart: 'bar' | 'line';
      unit: string;
      points: ({ label: string; value: number } & ValueProvenance)[];
    }
  | {
      kind: 'table';
      columns: string[];
      rows: string[][];
      cellProvenance?: (ValueProvenance | null)[][];
    }
  | { kind: 'uncertainty' };

export interface FindingCard {
  id: Id;
  version: number;
  rank: number;
  title: string;
  summary: string;
  claimIds: Id[];
  sourceIds: Id[];
  sources: { id: Id; title: string; url: string }[];
  status: ClaimStatus;
  visual: Visual;
}

/** A captured source with the content that the provider returned. */
export interface SourceCapture {
  snapshot: SourceSnapshot;
  content: string;
}

/** A quoted passage of a source. The key identifies the passage in its batch. */
export interface PassageInput {
  key: string;
  sourceId: Id;
  /** A verbatim excerpt of the captured content. */
  text: string;
  pageNumber?: number;
  /**
   * The position of `text` in the captured content, in Unicode code points: the unit of each length in the contract,
   * so a client in any language computes the same positions. Set both or neither.
   */
  startOffset?: number;
  endOffset?: number;
}

export interface CandidateEvidenceInput {
  /** The key of a passage of the same batch. */
  passageKey: string;
  relation: Relation;
  sourceTier?: SourceTier;
  judgment?: ClaimJudgment;
}

/** A claim as a branch worker stated it, before the consolidator merges it with other statements. */
export interface CandidateClaimInput {
  /** The key identifies the candidate in its batch. */
  key: string;
  text: string;
  kind: ClaimKind;
  requiredQuestionIds: Id[];
  qualifiers?: string[];
  asOf?: string;
  evidence: CandidateEvidenceInput[];
}

/** What one branch worker appends in one step. A batch contains the captures that its passages quote. */
export interface EvidenceBatch {
  /** A batch that the ledger already applied changes nothing. */
  id: Id;
  runId: Id;
  branchId: Id;
  sources: SourceCapture[];
  passages: PassageInput[];
  candidates: CandidateClaimInput[];
}

/** A raw candidate claim that the ledger accepted. The ledger never changes it. */
export interface RecordedCandidate {
  id: Id;
  batchId: Id;
  branchId: Id;
  text: string;
  kind: ClaimKind;
  requiredQuestionIds: Id[];
  qualifiers?: string[];
  asOf?: string;
  evidence: {
    passageId: Id;
    relation: Relation;
    sourceTier?: SourceTier;
    judgment?: ClaimJudgment;
  }[];
}

export type EvidenceErrorCode =
  | 'invalid_ledger'
  | 'invalid_plan'
  | 'invalid_batch'
  | 'dossier_frozen'
  | 'invalid_freeze';

export interface EvidenceError {
  /** Stable code. `dossier_frozen`: the ledger does not accept the operation because the dossier is frozen. */
  code: EvidenceErrorCode;
  /** Location of the problem, for example `runId`. Empty for the whole input. */
  path: string;
  message: string;
}

export type EvidenceRejectionCode =
  // The same reasons as the contract rules.
  | 'invalid_type'
  | 'invalid_value'
  | 'invalid_format'
  | 'blank_text'
  | 'too_big'
  | 'invalid_url'
  | 'unsafe_uri_scheme'
  | 'url_with_credentials'
  // The rules of the evidence domain.
  /** The source belongs to another run. */
  | 'run_mismatch'
  /** A source has the same identifier as a stored source, but another canonical URL or content hash. */
  | 'id_conflict'
  /** The passage quotes a source that is not in its batch or that the ledger rejected. */
  | 'unknown_source'
  /** The evidence quotes no accepted passage of the batch, or a verdict names no stored passage. */
  | 'unknown_passage'
  /** A verdict names no statement of the ledger, or states it in a form that is not its normalized text. */
  | 'unknown_claim'
  /** A verdict has a kind, a label, an escalation or a decision that no rule admits. */
  | 'invalid_verdict'
  /** The quoted text does not occur in the captured content (spec.md §4.3). */
  | 'excerpt_not_found'
  /** The text between the offsets of a passage is not the text of the passage. */
  | 'offset_mismatch'
  /** The candidate claim has no accepted evidence passage. */
  | 'evidence_required';

/** One source, passage, evidence item or candidate claim that the ledger did not accept. The other items of the batch are not affected. */
export interface EvidenceRejection {
  /** Location of the rejected value in the batch, for example `passages[2].text`. */
  path: string;
  code: EvidenceRejectionCode;
  message: string;
}

/** A factor of the rank of a finding card (spec.md §2.2, §4.5). */
export type RankingFactor = 'novelty' | 'materiality' | 'diversity' | 'support';

/** How the consolidator ranks the finding cards. The ledger fixes the options at its creation. */
export interface CardRankingOptions {
  /** The weight of each factor. The sum of the weights is 1. */
  readonly weights: Readonly<Record<RankingFactor, number>>;
  /** The largest number of cards that one consolidation publishes. */
  readonly cardLimit: number;
}

/** Why a claim has its rank: the score and the value, from 0 to 1, of each factor. */
export interface CardRanking {
  readonly cardId: Id;
  readonly claimId: Id;
  /** The position of the claim, from 1. A refuted claim has no rank. */
  readonly rank: number;
  readonly score: number;
  readonly novelty: number;
  readonly materiality: number;
  readonly diversity: number;
  readonly support: number;
}

/** The values from which the consolidator ranks the claims. */
export interface RankClaimsInput {
  readonly claims: readonly ResearchClaim[];
  /** The support score of each claim, from 0 to 1. */
  readonly support: ReadonlyMap<Id, number>;
  /** The importance of each required question of the plan. */
  readonly importance: ReadonlyMap<Id, number>;
  readonly options: CardRankingOptions;
}

/** A change of the finding cards that a consolidation publishes as run events (spec.md §8.2). */
export type CardEvent =
  | { readonly type: 'finding.upserted'; readonly finding: FindingCard }
  | { readonly type: 'finding.removed'; readonly findingId: Id; readonly version: number };

/** How well the evidence supports a claim (the rule `computeConfidence` of the upstream ledger). */
export type SupportLevel = 'high' | 'medium' | 'low';

/**
 * The evidence of one run as plain data. Each operation returns a new ledger and does not change its input.
 * The coordinator serializes the operations on the ledger of a run: only one operation runs at a time.
 *
 * Each record is frozen at runtime. The arrays `batchIds`, `sources`, `passages`, `candidates`, `verdicts`, `links`,
 * `claims`, `contradictionGroups` and `cards` grow with the run and are read-only by their type only. The frozen
 * dossier freezes each array.
 */
export interface EvidenceLedger {
  readonly runId: Id;
  readonly question: string;
  /** The time from which the ledger measures the age of the evidence: the creation time of the run. The ledger reads no clock. */
  readonly referenceTime: ISODateTime;
  readonly ranking: CardRankingOptions;
  /** Absent until the plan of the run arrives. */
  readonly plan?: ResearchPlan;
  /** The identifiers of the batches that the ledger applied, in order. */
  readonly batchIds: readonly Id[];
  /** `true` when a batch, a plan or a verdict arrived after the last consolidation. */
  readonly pending: boolean;
  // The four arrays below are append-only (spec.md §4.3).
  readonly sources: readonly SourceSnapshot[];
  readonly passages: readonly EvidencePassage[];
  readonly candidates: readonly RecordedCandidate[];
  /** The verdicts that the judges made, in the order in which the ledger accepted them. */
  readonly verdicts: readonly Verdict[];
  // The values below are the result of the last consolidation.
  readonly claims: readonly ResearchClaim[];
  readonly links: readonly ClaimEvidenceLink[];
  readonly contradictionGroups: readonly ContradictionGroup[];
  readonly coverage: readonly CoverageEntry[];
  readonly unresolved: readonly UnresolvedItem[];
  readonly cards: readonly FindingCard[];
  readonly rankings: readonly CardRanking[];
  /** The last version that the ledger published for each card. The ledger keeps the entry after a removal. */
  readonly cardVersions: Readonly<Record<string, number>>;
  /** Present after the freeze. A frozen ledger accepts no batch and no plan. */
  readonly dossier?: ResearchDossier;
}

export interface NewEvidenceLedger {
  runId: Id;
  question: string;
  /** The creation time of the run. */
  referenceTime: ISODateTime;
  plan?: ResearchPlan;
  /** A member that is absent has the value of `DEFAULT_CARD_RANKING`. */
  ranking?: Partial<CardRankingOptions>;
}

export type LedgerResult =
  | { readonly success: true; readonly ledger: EvidenceLedger }
  | { readonly success: false; readonly error: EvidenceError };

export type SetPlanResult =
  | { readonly success: true; readonly ledger: EvidenceLedger; readonly changed: boolean }
  | { readonly success: false; readonly error: EvidenceError };

/** The number of sources, passages and candidate claims of a batch that the ledger accepted. A value that the ledger already had counts as accepted. */
export interface AcceptedCounts {
  readonly sources: number;
  readonly passages: number;
  readonly candidates: number;
}

export type AppendBatchResult =
  | {
      readonly success: true;
      readonly ledger: EvidenceLedger;
      /** `duplicate`: the ledger already applied a batch with this identifier. The ledger does not change. */
      readonly outcome: 'applied' | 'duplicate';
      readonly accepted: AcceptedCounts;
      readonly rejected: readonly EvidenceRejection[];
    }
  | { readonly success: false; readonly error: EvidenceError };

/** The result of a batch of verdicts. A value that the ledger already had counts as accepted. */
export type RecordVerdictsResult =
  | {
      readonly success: true;
      readonly ledger: EvidenceLedger;
      /** `duplicate`: the ledger already applied a batch with this identifier. The ledger does not change. */
      readonly outcome: 'applied' | 'duplicate';
      /** The number of verdicts that the ledger accepted. */
      readonly accepted: number;
      readonly rejected: readonly EvidenceRejection[];
    }
  | { readonly success: false; readonly error: EvidenceError };

export interface ConsolidationResult {
  readonly ledger: EvidenceLedger;
  /**
   * `true` when this consolidation changed a claim, a link, a group, the coverage, the unresolved list, a card or the
   * factor values of a rank. The ledger compares each value. A change without an event is possible: a link can get
   * one more candidate claim, and the factor values of a rank can change when no card moves.
   */
  readonly changed: boolean;
  /** The card events to publish with this consolidation, in order. */
  readonly events: readonly CardEvent[];
}

export interface FreezeInput {
  frozenAt: ISODateTime;
  stopReason: DossierStopReason;
}

export type FreezeResult =
  | {
      readonly success: true;
      readonly ledger: EvidenceLedger;
      readonly dossier: ResearchDossier;
      /** `false` when the ledger was already frozen. The dossier is then the dossier of the first freeze. */
      readonly frozen: boolean;
      /** The card events of the consolidation that the freeze did. The list is empty when the ledger was consolidated. */
      readonly events: readonly CardEvent[];
    }
  | { readonly success: false; readonly error: EvidenceError };

/** A difference that changes the meaning of two statements that use almost the same words (spec.md §6). */
export type MeaningDifference = 'date' | 'value' | 'unit' | 'denominator' | 'negation' | 'entity' | 'geography';

/** A pair of claims that a cheap comparison found similar. The ledger does not merge them: only the decision provider can tell whether they are duplicates. */
export interface MergeCandidate {
  claimIds: readonly [Id, Id];
  /** Dice coefficient of the words of the two claims, from 0 to 1. */
  similarity: number;
  /** The meaning differences that the comparison found. A candidate with no difference is plausible as a duplicate. */
  differences: readonly MeaningDifference[];
}
