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
export function citationVerification(draft: ReportDraft, sources: readonly ReportSource[]): VerificationResult {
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

/**
 * The verification status of a draft (spec.md §5.3, §7.3). The status is a function of the result and of the completion
 * of the text, so a draft is `verified` only when all these hold:
 * - the verification result is finished;
 * - no material unsupported claim stays open;
 * - each citation resolves;
 * - the text is complete.
 */
export function verificationStatus(draft: ReportDraft): ReportVerificationStatus {
  const result = draft.verification;
  // A value that is not a known result is not a verification.
  if (result?.status !== 'finished') return result?.status === 'pending' ? 'pending' : 'unverified';
  if (result.unknownCitations.length > 0 || unresolvedMaterialClaims(result).length > 0) return 'partial';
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
