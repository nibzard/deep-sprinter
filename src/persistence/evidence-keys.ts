import { normalizeClaimText } from '../research/evidence/text';
import type { RecordedCandidate } from '../research/evidence/types';

/**
 * The key of a raw candidate claim in the ledger of the evidence domain. The ledger compares a candidate claim only
 * with the candidate claims of its branch, and a candidate claim with the same key in the same branch is not stored
 * again. The batch and the identifier of the candidate claim are not parts of the key.
 *
 * The domain keeps its function private. This function is its copy for the store: `content_key` of
 * `evidence_candidates` is its value as JSON. `tests/persistence.test.ts` proves that the two agree.
 */
export function candidateKeyOf(candidate: Omit<RecordedCandidate, 'id' | 'batchId' | 'branchId'>): unknown[] {
  return [
    normalizeClaimText(candidate.text),
    candidate.kind,
    [...candidate.requiredQuestionIds].sort(),
    [...(candidate.qualifiers ?? [])].sort(),
    candidate.asOf ?? null,
    candidate.evidence.map((item) => [item.passageId, item.relation]).sort(),
  ];
}
