import { CONTRACT_LIMITS } from '../../service/validation/limits';
import type { Id, PlanAssumption } from '../runs/index';
import type {
  CardRanking,
  CardRankingOptions,
  ClaimEvidenceLink,
  Evidence,
  FindingCard,
  RankClaimsInput,
  RankingFactor,
  Relation,
  ResearchClaim,
  SourceSnapshot,
  SupportLevel,
  Visual,
} from './types';
import { NOTHING, deepFreeze, frozenCopy } from './internal';
import { contentWords } from './similarity';
import { truncateText, withinLimit } from './text';

/** The four factors of the rank, in the order of the documentation (spec.md §2.2, §4.5). */
export const RANKING_FACTORS: readonly RankingFactor[] = ['novelty', 'materiality', 'diversity', 'support'];

/**
 * The rank options of a ledger that does not set other options. The factors are:
 * - novelty: fewer cards with the same required question came before the card.
 * - materiality: the claim answers a required question of high importance.
 * - diversity: the claim states other words than the cards before it.
 * - support: the evidence supports the claim.
 */
export const DEFAULT_CARD_RANKING: CardRankingOptions = Object.freeze({
  weights: Object.freeze({ novelty: 0.15, materiality: 0.3, diversity: 0.2, support: 0.35 }),
  cardLimit: CONTRACT_LIMITS.snapshotFindings,
});

// The score of the support factor for each support level.
const SUPPORT_SCORE: Readonly<Record<SupportLevel, number>> = { high: 1, medium: 0.6, low: 0.2 };

/** The score of novelty and of materiality for a claim that states no required question. */
const UNLINKED_SCORE = 0.5;
// The largest difference from 1 that a sum of weights may have and still counts as 1.
const WEIGHT_SUM_TOLERANCE = 1e-9;
const RELATION_ORDER: Readonly<Record<Relation, number>> = { supports: 0, contradicts: 1, insufficient: 2 };
// The end of a sentence: a point, a question mark or an exclamation mark, then closing quotes, then whitespace and a
// capital letter, or the end of the text.
const SENTENCE_END = /[.!?]['”"’)\]]*(?=\s+\p{Lu}|\s+['"“‘]\p{Lu}|$)/gu;
const WORDS = /\p{L}+/gu;
const MIN_HEADLINE_WORDS = 4;

/** The rank options of a new ledger, or `null` when an option is not valid. The weights become a sum of 1. */
export function resolveCardRanking(options?: Partial<CardRankingOptions>): CardRankingOptions | null {
  const given = { ...DEFAULT_CARD_RANKING.weights, ...options?.weights };
  const values = RANKING_FACTORS.map((factor) => given[factor]);
  if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) return null;
  const total = values.reduce((sum, value) => sum + (value as number), 0);
  if (total <= 0) return null;
  const cardLimit = options?.cardLimit ?? DEFAULT_CARD_RANKING.cardLimit;
  if (!Number.isInteger(cardLimit) || cardLimit < 1 || cardLimit > CONTRACT_LIMITS.snapshotFindings) return null;
  const weights: Record<RankingFactor, number> = { novelty: 0, materiality: 0, diversity: 0, support: 0 };
  // A division can change the last digit of a weight. Weights that sum to 1, with a tolerance for rounding, stay as they are.
  const roundsToOne = Math.abs(total - 1) <= WEIGHT_SUM_TOLERANCE;
  for (const [index, factor] of RANKING_FACTORS.entries()) {
    weights[factor] = roundsToOne ? (values[index] as number) : (values[index] as number) / total;
  }
  return Object.freeze({ weights: frozenCopy(weights), cardLimit });
}

/** The support score, from 0 to 1, of a support level. */
export function supportScore(level: SupportLevel): number {
  return SUPPORT_SCORE[level];
}

/** The identifier of the card of a claim. One claim has one card for the complete run. */
export function cardIdForClaim(claimId: Id): Id {
  return claimId.replace(/^claim-/, 'finding-');
}

// The identifier of the card of an assumption states the identifier of the assumption. One that makes the identifier
// of the card longer than the limit keeps its start and a digest of itself, so two assumptions give two cards.
const ASSUMPTION_PREFIX = 'assumption-';
const ASSUMPTION_ID_CHARS = CONTRACT_LIMITS.idChars - ASSUMPTION_PREFIX.length;
const DIGEST_CHARS = 16;
const LONG_ASSUMPTION_CHARS = ASSUMPTION_ID_CHARS - 1 - DIGEST_CHARS;

/**
 * A digest of 16 hexadecimal characters of `text`: FNV-1a of its code units in 64 bits. The domain loads no module of a
 * runtime (spec.md §3.2), so the digest is a function of this module.
 */
function digestOf(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(DIGEST_CHARS, '0');
}

/** The identifier of the card of an assumption of the plan. It has at most `CONTRACT_LIMITS.idChars` code points. */
export function cardIdForAssumption(assumptionId: Id): Id {
  const points = [...assumptionId];
  if (points.length <= ASSUMPTION_ID_CHARS) return `${ASSUMPTION_PREFIX}${assumptionId}`;
  return `${ASSUMPTION_PREFIX}${points.slice(0, LONG_ASSUMPTION_CHARS).join('')}-${digestOf(assumptionId)}`;
}

/** `true` when the card states an assumption of the plan, and not a claim. */
export function isAssumptionCard(card: Pick<FindingCard, 'id'>): boolean {
  return card.id.startsWith(ASSUMPTION_PREFIX);
}

/**
 * The compact card of an assumption that the plan makes about an ambiguous question (spec.md §2.1, §4.2). It is a
 * status card and not a finding: it cites no claim and no source, and its status stays `open`. The consolidation
 * publishes it with the events of the run at the arrival of the plan, so the user can cancel and refine at once.
 */
export function cardForAssumption(assumption: PlanAssumption, rank: number, version: number): FindingCard {
  return deepFreeze({
    id: cardIdForAssumption(assumption.id),
    version,
    rank,
    title: 'Assumption of the plan',
    summary: truncateText(assumption.text, CONTRACT_LIMITS.cardSummaryChars),
    claimIds: [],
    sourceIds: [],
    sources: [],
    status: 'open',
    visual: { kind: 'uncertainty' } as Visual,
  });
}

function headline(text: string): string {
  for (const match of text.matchAll(SENTENCE_END)) {
    const sentence = text.slice(0, match.index + match[0].length);
    // A short part that ends with a point is an abbreviation, such as `Dr.`, and not the end of a sentence.
    const words = (sentence.match(WORDS) ?? []).length;
    if (words >= MIN_HEADLINE_WORDS || sentence === text) {
      return withinLimit(sentence, CONTRACT_LIMITS.cardTitleChars) ? sentence : truncateText(text, CONTRACT_LIMITS.cardTitleChars);
    }
  }
  return truncateText(text, CONTRACT_LIMITS.cardTitleChars);
}

/** The sources of the passages that a claim links, in this order: the sources that support the claim, the sources that contradict it, then the rest. */
export function cardSources(claimId: Id, links: readonly ClaimEvidenceLink[], evidence: ReadonlyMap<Id, Evidence>): readonly SourceSnapshot[] {
  const ordered = links
    .filter((link) => link.claimId === claimId)
    .sort((left, right) => RELATION_ORDER[left.relation] - RELATION_ORDER[right.relation]);
  const sources: SourceSnapshot[] = [];
  const seen = new Set<Id>();
  for (const link of ordered) {
    const item = evidence.get(link.passageId);
    if (!item || seen.has(item.source.id)) continue;
    seen.add(item.source.id);
    sources.push(item.source);
    if (sources.length === CONTRACT_LIMITS.cardSources) break;
  }
  return sources.length === 0 ? NOTHING : Object.freeze(sources);
}

/**
 * The card of one claim. The title is the first sentence of the claim, and the summary is the claim.
 * A contested claim is an uncertainty: the evidence agrees and disagrees at the same time.
 */
export function cardForClaim(claim: ResearchClaim, rank: number, version: number, sources: readonly SourceSnapshot[]): FindingCard {
  const isUncertainty = claim.status === 'contested';
  return deepFreeze({
    id: cardIdForClaim(claim.id),
    version,
    rank,
    title: headline(claim.text),
    summary: claim.text,
    claimIds: [claim.id],
    sourceIds: sources.map((source) => source.id),
    sources: sources.map((source) => ({ id: source.id, title: source.title, url: source.url })),
    status: claim.status,
    visual: (isUncertainty ? { kind: 'uncertainty' } : { kind: 'finding' }) as Visual,
  });
}

/**
 * The rank of each claim that the ledger did not refute (spec.md §2.2, §4.5). The rank is the server rank of the card.
 * The rank is the result of a greedy selection: each step selects the claim with the highest score, and that claim
 * gets the next rank. The score is the sum of the four weighted factors. A claim with the same score as a claim
 * before it keeps its position. The factors are:
 * - support: `support` of the claim.
 * - materiality: the importance of the most important required question that the claim answers, divided by the highest
 *   importance in the plan. A claim without a required question has 0.5.
 * - novelty: 1 / (1 + the number of selected claims that answer a required question of this claim).
 *   A claim without a required question has 0.5.
 * - diversity: 1 minus the highest word similarity between this claim and a selected claim. 1 when no claim is selected.
 *
 * Each result item has the value of its four factors.
 */
export function rankClaims(input: RankClaimsInput): readonly CardRanking[] {
  const { claims, support, importance, options } = input;
  const { weights } = options;
  const eligible = claims.filter((claim) => claim.status !== 'refuted');
  const highest = Math.max(0, ...importance.values());
  const materialityOf = (claim: ResearchClaim): number => {
    const known = claim.requiredQuestionIds.filter((id) => importance.has(id));
    if (known.length === 0) return UNLINKED_SCORE;
    return highest > 0 ? Math.max(...known.map((id) => importance.get(id) as number)) / highest : 0;
  };
  const fixed = eligible.map((claim) => weights.support * (support.get(claim.id) ?? 0) + weights.materiality * materialityOf(claim));
  // The selection adds one claim at each step. After a selection, `questionMarked` and `wordMarked` hold the mark of
  // the step on each question and each word of the selected claim. A claim repeats a question when one of its questions
  // has the mark, and a word is a shared word when it has the mark.
  const questionNumbers = new Map<Id, number>();
  const wordNumbers = new Map<string, number>();
  const questions = eligible.map((claim) => numbered(new Set(claim.requiredQuestionIds), questionNumbers));
  const words = eligible.map((claim) => numbered(new Set(contentWords(claim.text)), wordNumbers));
  const questionMarked = new Int32Array(questionNumbers.size);
  const wordMarked = new Int32Array(wordNumbers.size);
  let mark = 0;
  const repeats = eligible.map(() => 0);
  const diversity = eligible.map(() => 1);
  const remaining = eligible.map((_, index) => index);
  const ranking: CardRanking[] = [];
  while (remaining.length > 0 && ranking.length < options.cardLimit) {
    let bestPosition = 0;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestNovelty = 0;
    let bestDiversity = 1;
    for (const [position, index] of remaining.entries()) {
      const novelty = questions[index]!.length === 0 ? UNLINKED_SCORE : 1 / (1 + repeats[index]!);
      const value = diversity[index] as number;
      const score = (fixed[index] as number) + weights.novelty * novelty + weights.diversity * value;
      // A claim with the same score as an earlier claim does not replace it.
      if (score > bestScore) {
        bestPosition = position;
        bestScore = score;
        bestNovelty = novelty;
        bestDiversity = value;
      }
    }
    const [selected] = remaining.splice(bestPosition, 1) as [number];
    const claim = eligible[selected] as ResearchClaim;
    ranking.push(
      Object.freeze({
        cardId: cardIdForClaim(claim.id),
        claimId: claim.id,
        rank: ranking.length + 1,
        score: bestScore,
        novelty: bestNovelty,
        materiality: materialityOf(claim),
        diversity: bestDiversity,
        support: support.get(claim.id) ?? 0,
      }),
    );
    mark += 1;
    const selectedQuestions = questions[selected] as Int32Array;
    const selectedWords = words[selected] as Int32Array;
    for (let position = 0; position < selectedQuestions.length; position += 1) questionMarked[selectedQuestions[position] as number] = mark;
    for (let position = 0; position < selectedWords.length; position += 1) wordMarked[selectedWords[position] as number] = mark;
    for (const index of remaining) {
      // Novelty: the claim repeats a question when it answers a question of the selection. The selection counts once.
      const ownQuestions = questions[index] as Int32Array;
      for (let position = 0; position < ownQuestions.length; position += 1) {
        if (questionMarked[ownQuestions[position] as number] === mark) {
          repeats[index] = (repeats[index] as number) + 1;
          break;
        }
      }
      // Diversity: 1 minus the Dice coefficient of the words of the selection and the words of the claim.
      const ownWords = words[index] as Int32Array;
      let shared = 0;
      for (let position = 0; position < ownWords.length; position += 1) if (wordMarked[ownWords[position] as number] === mark) shared += 1;
      const total = selectedWords.length + ownWords.length;
      diversity[index] = Math.min(diversity[index] as number, 1 - (total === 0 ? 0 : (2 * shared) / total));
    }
  }
  return ranking.length === 0 ? NOTHING : Object.freeze(ranking);
}

/** The number of each item. Items that occur in more lists get the same number. */
function numbered(items: Iterable<string>, numbers: Map<string, number>): Int32Array {
  const result: number[] = [];
  for (const item of items) {
    let number = numbers.get(item);
    if (number === undefined) {
      number = numbers.size;
      numbers.set(item, number);
    }
    result.push(number);
  }
  return Int32Array.from(result);
}
