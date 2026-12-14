import type { JudgmentSource } from '../evidence/index';
import type { Id, ISODateTime, RunStopReason } from '../runs/index';

/** The verification status of a persisted report in the `/v1` contract (spec.md §8.2, §8.3). */
export type VerificationStatus = 'verified' | 'partial';

export interface ReportChunk {
  readonly version: number;
  /** The position of `text` in the draft, counted in Unicode code points from the start of the draft. */
  readonly offset: number;
  readonly text: string;
}

/** A persisted report: the final artifact of a run (spec.md §2.3). */
export interface ReportArtifact {
  readonly id: Id;
  readonly runId: Id;
  readonly version: number;
  readonly markdown: string;
  readonly verificationStatus: VerificationStatus;
  /** True when verification changed the text of the draft. */
  readonly revised: boolean;
  readonly createdAt: ISODateTime;
}

/**
 * The verification status of a report draft in the domain (spec.md §5.3, §7.3).
 * - `unverified`: no verification result applies to the text.
 * - `pending`: the verification pass runs.
 * - `verified`: the pass finished, no material unsupported claim stays open, each citation resolves, and the text is complete.
 * - `partial`: the pass found a limit, or the text is not complete.
 *
 * The contract publishes `verified` and `partial` only. An artifact of an `unverified` or `pending` draft is `partial`.
 */
export type ReportVerificationStatus = 'unverified' | 'pending' | 'verified' | 'partial';

/** The labels that a report carries in addition to its verification status (spec.md §7.3), in the order of the artifact. */
export const REPORT_LABELS = ['degraded', 'unverified'] as const;
export type ReportLabel = (typeof REPORT_LABELS)[number];

/** What produced the text of a report. `fallback`: the text was built from the evidence, because the selected writer produced no report. Such a report is degraded. */
export type ReportOrigin = 'writer' | 'fallback';

/** `complete`: the writer or the fallback ended the text. `interrupted`: synthesis stopped before the end of the text. */
export type DraftCompletion = 'complete' | 'interrupted';

export interface ReportDraft {
  readonly runId: Id;
  /** The number of the draft. A retry of the writer starts the next number. */
  readonly version: number;
  readonly origin: ReportOrigin;
  readonly completion: DraftCompletion;
  /**
   * The text that the writer streamed or that the fallback built. It does not change when verification patches the report:
   * the patched text is in `verification`.
   */
  readonly text: string;
  /** The result of the verification pass. Absent until the pass starts. */
  readonly verification?: VerificationResult;
}

/** A claim that the verification pass found unsupported, contradicted or unsettled. */
export interface UnsupportedClaim {
  /** The claim as the pass extracted it from the draft. */
  readonly text: string;
  /**
   * `unsupported`: the cited passages do not support the claim. `contradicted`: a cited passage contradicts the claim.
   * `unsettled`: no judgment settled the claim, because a limit or a failed provider stopped its check.
   */
  readonly relation: 'unsupported' | 'contradicted' | 'unsettled';
  /** A material claim changes an answer or a conclusion of the report. */
  readonly material: boolean;
  /** The pass hedged or removed the claim in the text that it checked. */
  readonly resolved: boolean;
  /**
   * `true` when the claim is a statement of the executive summary. A patch of the claim then changes a conclusion of
   * the report, and the report is `partial` (spec.md §7.3).
   */
  readonly conclusion?: boolean;
}

/** What a statement of a draft states. `single`: it cites one source and states no calculation. `synthesis`: it cites more than one source. `calculated`: it states the output of a calculation of the dossier. */
export type StatementKind = 'single' | 'synthesis' | 'calculated';

/** A statement of a draft with the citations that follow it. */
export interface DraftStatement {
  /** The statement without its citations and without the other text of its sentence. */
  readonly text: string;
  /** The citations of the statement, each once, in the order of their appearance. */
  readonly citations: readonly string[];
  readonly kind: StatementKind;
  /** `true` when a line of the statement is in the executive summary or in the direct answer. */
  readonly material: boolean;
  /** `true` when a line of the statement is in the executive summary. */
  readonly conclusion: boolean;
}

/** What the checks of the claims state about a statement of a draft. `unsettled`: no judgment settled it. */
export type ClaimVerdict = 'supported' | 'unsupported' | 'contradicted' | 'unsettled';

/** The judgment of one statement of a draft. */
export interface StatementJudgment extends DraftStatement {
  /** Where the judgment comes from: the decision provider, a rule in code, the research model, or no one. */
  readonly source: JudgmentSource;
  /** `entailed` or `not_entailed` by the judge that settled the statement. `skipped` when no one judged it. */
  readonly label: 'entailed' | 'not_entailed' | 'skipped';
  /** `false` when the judge states no calibrated strength for its label. */
  readonly certain: boolean;
  readonly verdict: ClaimVerdict;
}

/** The checks of the claims of a draft, after the pass ended. */
export interface ClaimPass {
  readonly status: 'finished';
  /** The judgment of each statement of the material claims, in the order of their first appearance in the draft. */
  readonly judgments: readonly StatementJudgment[];
  /**
   * The time of the checks of the claims, in milliseconds. It includes the repair of the writer, the screening and
   * the escalation to the research model.
   */
  readonly latencyMs: number;
}

export interface PendingVerification {
  readonly status: 'pending';
}

export interface FinishedVerification {
  readonly status: 'finished';
  /** The text that the pass checked, with the controlled patches of the pass. */
  readonly text: string;
  /** The claims that the pass found unsupported or contradicted. */
  readonly unsupported: readonly UnsupportedClaim[];
  /** The citations in `text` that resolve to no captured source, such as `[S99]`. The report shows each one as it is here. */
  readonly unknownCitations: readonly string[];
  /**
   * The checks of the claims of the material statements. Absent until the pass of `research.verify` ends: the result
   * then states the citation checks alone.
   */
  readonly claims?: ClaimPass;
}

/** The result of the verification pass of a report (spec.md §5.3). The pass supplies it, and the report domain applies its rules to it. */
export type VerificationResult = PendingVerification | FinishedVerification;

/** One source of the citation index of a frozen dossier: the identifier that a report cites, and the captured source that it resolves to (spec.md §6). */
export interface ReportSource {
  /** The identifier of the source in the report, such as `S1`. */
  readonly citationId: string;
  readonly sourceId: Id;
  readonly title: string;
  /** The link that the provider captured. */
  readonly url: string;
  /** The link that identifies the page of the source. A source of a dossier that an older build froze has no such member. */
  readonly canonicalUrl?: string;
  /**
   * `true` when a link of the dossier states that a passage of a capture of the page comes from a primary source. The
   * source list of a report marks such a source.
   */
  readonly primary?: true;
}

/**
 * Why a report covers less than the question asks (spec.md §2.3). `interrupted` is not a stop reason of a run: it says
 * that the writing of the report stopped. Each other value is the stop reason of the research with the same name.
 */
export const COVERAGE_LIMITATIONS = ['interrupted', 'budget', 'deadline', 'user_finalize', 'degraded'] as const;
export type CoverageLimitation = (typeof COVERAGE_LIMITATIONS)[number];

/** What a research run supplies about its research, for the parts of the artifact that the report domain writes. */
export interface ReportFrame {
  /** The research question. The artifact uses it as the title when the draft has none. */
  readonly question: string;
  /** When the research stopped and the dossier froze. The artifact states its date as the research date. */
  readonly frozenAt: ISODateTime;
  /** The citation index of the frozen dossier. A source in it can stay uncited in the report. */
  readonly sources: readonly ReportSource[];
  /** Caveats of the research as plain text, for example the unresolved questions of the dossier. */
  readonly caveats: readonly string[];
  /** Why the research stopped. A run that failed or that was cancelled before research stopped has no stop reason. */
  readonly stopReason?: RunStopReason;
  /** True when the dossier covers every required question. A stop at a time or budget limit then leaves no coverage gap. */
  readonly coverageComplete?: boolean;
}

/** The parts of a report that the writer writes (spec.md §2.3). A complete draft has the executive summary and the direct answer. The title is in the draft, or the artifact takes it from the question. */
export const REPORT_REQUIRED_SECTIONS = ['title', 'executiveSummary', 'directAnswer'] as const;
export type ReportSectionName = (typeof REPORT_REQUIRED_SECTIONS)[number];

/** The identifier and the creation time of a new artifact. The caller supplies them, so that the report domain stays pure. */
export interface NewArtifactIdentity {
  readonly id: Id;
  readonly createdAt: ISODateTime;
}

export type ReportErrorCode =
  // A chunk has no text, or its offset is not a non-negative integer.
  | 'invalid_chunk'
  // A chunk has another version than the draft.
  | 'version_mismatch'
  // Text is missing between two chunks of the draft.
  | 'gap'
  // A chunk puts other text in a place where the draft has text.
  | 'overlap'
  // A complete draft has no executive summary or no direct answer with text, or the report has no title.
  | 'missing_section'
  // The text cites no source, so the report would be unsourced.
  | 'no_citations'
  // The text cites a source that the citation index does not resolve.
  | 'unknown_citation'
  // The text has a URL that is not the URL of a captured source.
  | 'unknown_url'
  // The artifact has more code points than the contract accepts.
  | 'too_long'
  // The evidence has no supported claim with a citation, so a fallback report would be unsourced.
  | 'no_evidence';

export interface ReportError {
  /** Stable reason code. */
  readonly code: ReportErrorCode;
  readonly message: string;
  /** The part of the report that is missing. Only `missing_section` has it. */
  readonly section?: ReportSectionName;
  /** The position of the first missing code point. Only `gap` has it. */
  readonly offset?: number;
  /** The number of missing code points. Only `gap` has it. */
  readonly missing?: number;
  /** The citations that resolve to no source. Only `unknown_citation` has them. */
  readonly citations?: readonly string[];
  /** The URLs that are not the URL of a captured source, without the punctuation at their end. Only `unknown_url` has them. */
  readonly urls?: readonly string[];
  /** The length of the artifact and the limit of the contract. Only `too_long` has them. */
  readonly length?: number;
  readonly limit?: number;
}

export type ReportResult<Value> =
  | { readonly success: true; readonly value: Value }
  | { readonly success: false; readonly error: ReportError };

/** The chunks of one draft of the selected writer. */
export interface DraftInput {
  readonly runId: Id;
  readonly version: number;
  readonly origin: ReportOrigin;
  readonly completion: DraftCompletion;
  readonly chunks: readonly ReportChunk[];
}
