import { checkCitations } from './citations';
import type {
  FinishedVerification,
  ReportDraft,
  ReportLabel,
  ReportSource,
  ReportVerificationStatus,
  UnsupportedClaim,
  VerificationResult,
} from './types';

/** Attaches the result of the verification pass to a draft. The draft itself does not change. */
export function withVerification(draft: ReportDraft, result: VerificationResult): ReportDraft {
  return { ...draft, verification: result };
}

/**
 * The result of the citation checks of the text of a draft. The pass of `research.verify` starts from these checks and
 * adds the claims that it finds unsupported.
 */
export function citationVerification(draft: ReportDraft, sources: readonly ReportSource[]): FinishedVerification {
  return {
    status: 'finished',
    text: draft.text,
    unsupported: [],
    unknownCitations: checkCitations(draft.text, sources).unresolved,
  };
}

/** The material claims of a finished result that the pass did not hedge or remove. */
export function unresolvedMaterialClaims(result: FinishedVerification): readonly UnsupportedClaim[] {
  return result.unsupported.filter((claim) => claim.material && !claim.resolved);
}

/** The claims of the executive summary that the pass hedged or removed. A patch of one of them changes a conclusion of the report. */
export function changedConclusions(result: FinishedVerification): readonly UnsupportedClaim[] {
  return result.unsupported.filter((claim) => claim.conclusion === true && claim.resolved);
}

/**
 * The claims of a finished result that make its report `partial` (spec.md §7.3): a material claim that the pass did
 * not hedge or remove, and a conclusion of the executive summary that the pass changed.
 */
export function blockingClaims(result: FinishedVerification): readonly UnsupportedClaim[] {
  return result.unsupported.filter((claim) => (claim.material && !claim.resolved) || claim.conclusion === true);
}

/**
 * The verification status of a draft (spec.md §5.3, §7.3). The status is a function of the result and of the completion
 * of the text, so a draft is `verified` only when all these hold:
 * - the verification result is finished;
 * - no material claim that the pass did not hedge or remove stays open, and the pass changed no conclusion of the
 *   executive summary;
 * - each citation resolves;
 * - the text is complete.
 *
 * A claim that the pass hedged or removed in another section does not block verification: the text qualifies the
 * statement where it stands.
 *
 * The status reads the result and not the worker: a result with the citation checks alone is `verified` when nothing
 * blocks it. A worker that makes the pass of the claims stores no artifact of that result (spec.md §13.5). Only a
 * worker without that pass publishes it.
 */
export function verificationStatus(draft: ReportDraft): ReportVerificationStatus {
  const result = draft.verification;
  // A value that is not a known result is not a verification.
  if (result?.status !== 'finished') return result?.status === 'pending' ? 'pending' : 'unverified';
  if (result.unknownCitations.length > 0 || blockingClaims(result).length > 0) return 'partial';
  return draft.completion === 'complete' ? 'verified' : 'partial';
}

/**
 * The labels that a report carries (spec.md §7.3): `degraded` when a fallback built it from the evidence, and
 * `unverified` until a verification result applies to its text.
 */
export function reportLabels(draft: ReportDraft): ReportLabel[] {
  const labels: ReportLabel[] = [];
  if (draft.origin === 'fallback') labels.push('degraded');
  const status = verificationStatus(draft);
  if (status === 'unverified' || status === 'pending') labels.push('unverified');
  return labels;
}

/** The text of the report: the text that the verification pass checked when the pass finished, and the text of the draft before that. */
export function reportText(draft: ReportDraft): string {
  return draft.verification?.status === 'finished' ? draft.verification.text : draft.text;
}

/** True when verification changed the text of the draft. */
export function reportRevised(draft: ReportDraft): boolean {
  return draft.verification?.status === 'finished' && draft.verification.text !== draft.text;
}
