import type { EvidenceLedger } from './types';

/**
 * `true` when the ledger holds evidence that can support a statement of a report (spec.md §7.3: "No meaningful
 * evidence"): at least one supported claim has a supporting passage of a source of the ledger. The fallback report and
 * the context of the writer read the same rule, so a run that fails here writes no unsourced report.
 *
 * Read the ledger after a consolidation or after the freeze: a candidate claim that the consolidator did not read yet
 * supports nothing.
 */
export function hasMeaningfulEvidence(ledger: EvidenceLedger): boolean {
  const passages = new Set(ledger.passages.map((passage) => passage.id));
  const supported = new Set(ledger.claims.filter((claim) => claim.status === 'supported').map((claim) => claim.id));
  return ledger.links.some((link) => link.relation === 'supports' && supported.has(link.claimId) && passages.has(link.passageId));
}
