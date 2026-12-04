import type { ClaimEvidenceLink, Evidence, ResearchClaim, SourceTier } from '../../research/evidence/index';
import { DEFAULT_SOURCE_TIER, bestSourceTier, independentCorroboration } from '../../research/evidence/index';
import type { Id } from '../../research/runs/index';

/** A factor of the rank of the evidence of the writer (spec.md §5.3). */
export type WriterRankFactor = 'relevance' | 'independence' | 'authority' | 'coverage';

/** The factors of the rank, in the order of the specification. */
export const WRITER_RANK_FACTORS: readonly WriterRankFactor[] = ['relevance', 'independence', 'authority', 'coverage'];

/**
 * The weight of each factor of the rank. The sum of the weights is 1.
 *
 * The confidence of a worker is not a factor. No rule reads `ClaimJudgment.score`, as in the evidence domain.
 */
export const WRITER_RANK_WEIGHTS: Readonly<Record<WriterRankFactor, number>> = Object.freeze({
  relevance: 0.35,
  independence: 0.25,
  authority: 0.15,
  coverage: 0.25,
});

// The score of a source tier in the authority factor, from the most authoritative tier to the least.
const TIER_SCORE: Readonly<Record<SourceTier, number>> = Object.freeze({
  primary: 1,
  secondary: 0.75,
  blog: 0.5,
  forum: 0.25,
  unreliable: 0,
});

// The score of relevance and of coverage of a claim that answers no required question of the plan.
const UNLINKED_SCORE = 0.5;

/** Why a finding has its position in the context: the score and the value, from 0 to 1, of each factor. */
export interface WriterRank {
  /** The weighted sum of the four factors, from 0 to 1. A higher score is a better position. */
  readonly score: number;
  /** The importance of the most important required question that the claim answers, divided by the highest importance in the plan. */
  readonly relevance: number;
  /** The independent sources that support the claim: `n / (n + 1)` for `n` independence groups. */
  readonly independence: number;
  /** The score of the tier of the best source that supports the claim. */
  readonly authority: number;
  /** `1 / (1 + n)`, where `n` is the smallest number of selected findings before it that answer a required question of the claim. */
  readonly coverage: number;
}

/** A claim that the rank compares, with the units of the budget that its lines take in the context. */
export interface RankCandidate {
  readonly claim: ResearchClaim;
  readonly size: number;
}

/** What the rank reads of a dossier. */
export interface RankInput {
  /** The required questions of the plan, with their importance. */
  readonly plan: readonly { readonly id: Id; readonly importance: number }[];
  /** The links that support each claim, in the order of the links of the dossier. */
  readonly supportOf: ReadonlyMap<Id, readonly ClaimEvidenceLink[]>;
  /** Each passage of a source of the dossier, with that source (`indexEvidence`). */
  readonly evidence: ReadonlyMap<Id, Evidence>;
}

export interface RankSelection<Candidate extends RankCandidate> {
  /** The candidates that fit, in the order of their rank. Each one has the rank of its selection. */
  readonly selected: readonly (Candidate & { readonly rank: WriterRank })[];
  /** The number of candidates that do not fit in `room`. */
  readonly omitted: number;
}

/**
 * Orders the candidates by the rank of their evidence and keeps those that fit in `room` units.
 *
 * The order comes from a greedy selection, as the rank of the finding cards does: each step takes the candidate with
 * the highest score. A candidate with the same score as a candidate before it keeps its position, so the order of the
 * dossier decides a tie. A candidate that does not fit stays out, and the selection goes on with the next one.
 *
 * The factors are:
 * - relevance: the importance of the most important required question that the claim answers, divided by the highest
 *   importance in the plan. A claim without a required question of the plan has 0.5.
 * - independence: the independence groups in the passages that support the claim (the rule `independentCorroboration`
 *   of the evidence domain). Two passages with the same long excerpt are one group, on each host.
 * - authority: the best `sourceTier` of the links that support the claim. A link without a tier counts `secondary`.
 * - coverage: `1 / (1 + n)`, where `n` is the smallest number of selected findings that answer a required question of
 *   the claim. A finding that brings a question without a finding before it has 1. A claim without a required question
 *   of the plan has 0.5.
 *
 * The cost grows with the number of candidates times the number of findings that fit in the room: each step reads each
 * candidate that remains. A step allocates nothing.
 */
export function selectByRank<Candidate extends RankCandidate>(
  candidates: readonly Candidate[],
  input: RankInput,
  room: number,
): RankSelection<Candidate> {
  // Each required question of the plan has its number, which is its position in the plan.
  const plan = new Map(input.plan.map((question, number) => [question.id, { number, importance: question.importance }] as const));
  const highest = Math.max(0, ...input.plan.map((question) => question.importance));
  const { relevance: weightOfRelevance, independence: weightOfIndependence, authority: weightOfAuthority, coverage: weightOfCoverage } =
    WRITER_RANK_WEIGHTS;

  const count = candidates.length;
  // The values of the scan are in arrays, so that the scan of a step allocates nothing.
  const fixed = new Float64Array(count);
  const sizes = new Float64Array(count);
  // 1 when the claim answers a required question of the plan. The coverage of the other claims does not change.
  const linked = new Uint8Array(count);
  // The numbers of the required questions of each candidate make one list after the other: from `questionStart[i]` to
  // `questionStart[i + 1]`.
  const questionStart = new Int32Array(count + 1);
  const numbers: number[] = [];
  const values: (Omit<WriterRank, 'score' | 'coverage'>)[] = [];
  for (const [index, { claim, size }] of candidates.entries()) {
    const links = input.supportOf.get(claim.id) ?? [];
    // A claim that names a question more than one time counts it one time, as the rank of the finding cards does.
    const questions = [...new Set(claim.requiredQuestionIds.filter((id) => plan.has(id)))];
    const relevance =
      questions.length === 0
        ? UNLINKED_SCORE
        : highest > 0
          ? Math.max(...questions.map((id) => (plan.get(id) as { importance: number }).importance)) / highest
          : 0;
    const groups = independentCorroboration(links, input.evidence);
    const independence = groups / (groups + 1);
    const tiers = links.map((link) => link.sourceTier ?? DEFAULT_SOURCE_TIER);
    const authority = tiers.length === 0 ? 0 : TIER_SCORE[bestSourceTier(tiers)];
    for (const id of questions) numbers.push((plan.get(id) as { number: number }).number);
    questionStart[index + 1] = numbers.length;
    fixed[index] = weightOfRelevance * relevance + weightOfIndependence * independence + weightOfAuthority * authority;
    sizes[index] = size;
    linked[index] = questions.length === 0 ? 0 : 1;
    values.push({ relevance, independence, authority });
  }
  const questionNumbers = Int32Array.from(numbers);

  // The candidates that remain make a list in the order of the dossier. Each step takes one candidate out in constant
  // time. The node `count` starts and ends the list.
  const head = count;
  const next = new Int32Array(count + 1);
  for (let index = 0; index <= count; index++) next[index] = index + 1;
  next[head] = count === 0 ? head : 0;

  // `selected` counts, for each required question of the plan, the findings before the next candidate that answer it.
  const selected = new Int32Array(input.plan.length);
  const kept: (Candidate & { readonly rank: WriterRank })[] = [];
  let used = 0;
  let omitted = 0;
  let remaining = count;
  while (remaining > 0) {
    let best = -1;
    let beforeBest = head;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestCoverage = 0;
    let smallest = Number.POSITIVE_INFINITY;
    let previous = head;
    for (let node = next[head]; node !== head; node = next[node]) {
      if (sizes[node] < smallest) smallest = sizes[node];
      let coverage = UNLINKED_SCORE;
      // A claim with a required question of the plan has the coverage of the question with the fewest findings before it.
      if (linked[node] !== 0) {
        let fewest = Number.POSITIVE_INFINITY;
        for (let position = questionStart[node], end = questionStart[node + 1]; position < end; position++) {
          const findings = selected[questionNumbers[position]];
          if (findings < fewest) fewest = findings;
        }
        coverage = 1 / (1 + fewest);
      }
      const score = fixed[node] + weightOfCoverage * coverage;
      // A candidate with the same score as a candidate before it does not replace it.
      if (score > bestScore) {
        best = node;
        beforeBest = previous;
        bestScore = score;
        bestCoverage = coverage;
      }
      previous = node;
    }
    // The smallest candidate that remains does not fit, so no candidate that remains fits.
    if (used + smallest > room) {
      omitted += remaining;
      break;
    }
    next[beforeBest] = next[best];
    remaining -= 1;
    if (used + sizes[best] > room) {
      omitted += 1;
      continue;
    }
    used += sizes[best];
    kept.push({
      ...candidates[best],
      rank: Object.freeze({ score: bestScore, ...values[best], coverage: bestCoverage }),
    });
    for (let position = questionStart[best], end = questionStart[best + 1]; position < end; position++) {
      selected[questionNumbers[position]] += 1;
    }
  }
  return { selected: kept, omitted };
}
