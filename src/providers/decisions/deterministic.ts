import { MERGE_CANDIDATE_MIN_SIMILARITY, contentWords, diceCoefficient, meaningDifferences, normalizeClaimText } from '../../research/evidence/index';
import type { JudgmentInput } from '../index';
import { containsText, termsOf, wordsOf } from '../text';
import { binaryByFilter, choiceByFilter, decisionOf, deepFreeze, skippedRating } from './results';
import {
  GAP_IMPORTANCE_LEVELS,
  GAP_NOVELTY_LEVELS,
  escalationOf,
  type AnswerScreenInput,
  type AnswerScreening,
  type BinaryJudgment,
  type CitationCheck,
  type CitationInput,
  type ClaimRelation,
  type Complexity,
  type DependenceJudgment,
  type DuplicateJudgment,
  type GapScore,
  type Intent,
  type IntentClassification,
  type Relation,
  type RetrievalRoute,
  type SourceInput,
  type SourceJudgment,
} from './types';

// The rules of this module make a judgment from the text of a request alone. They need no provider, so they work when
// the decision provider failed (spec.md §5.2). Each judgment of a rule is uncertain: no calibration states how much
// a rule is worth. The two screens of a duplicate pair are the exception: they compare two texts, and that is a fact.

// A word that marks a comparison of two or more things.
const COMPARISON_WORDS: ReadonlySet<string> = new Set([
  'compare', 'compared', 'comparison', 'versus', 'vs', 'differ', 'differs', 'difference', 'differences', 'different',
  'better', 'best', 'worse', 'worst', 'cheaper', 'faster', 'slower', 'pros', 'cons', 'advantages', 'disadvantages',
  'alternatives', 'than',
]);
// The start of a question that asks for a list, a table or a collection of data.
const EXTRACTION_STARTS = [
  'list ', 'list,', 'enumerate ', 'name all ', 'name every ', 'give me a list', 'give me a table', 'make a table',
  'build a table', 'compile ', 'tabulate ',
];
// The start of a question that asks how or why something works, or for an analysis.
const SYNTHESIS_STARTS = [
  'how do ', 'how does ', 'how did ', 'how to ', 'how can ', 'how could ', 'how should ', 'how will ', 'how would ',
  'how are ', 'how is ', 'why ', 'explain ', 'describe ', 'analyze ', 'evaluate ', 'discuss ',
];
// The start of a question that asks for one fact.
const FACT_STARTS = [
  'what ', 'which ', 'who ', 'whom ', 'whose ', 'when ', 'where ', 'how many ', 'how much ', 'how long ', 'how old ',
  'define ', 'is ', 'are ', 'was ', 'were ', 'did ', 'does ', 'do ', 'can ', 'has ', 'have ',
];
// A lookup of at most this number of words and of one clause is a simple question. A question of another kind is never simple: it needs more than one source.
const SIMPLE_QUESTION_WORDS = 12;
// A question with at least this number of words, or of clauses, is complex.
const LONG_QUESTION_WORDS = 20;
const MANY_CLAUSES = 3;
const CLAUSE_WORD: ReadonlySet<string> = new Set(['and', 'or', 'versus', 'vs']);

/** The classification of a question by the rules of `classifyQuestion`. */
export interface QuestionClassification {
  readonly intent: Intent;
  readonly complexity: Complexity;
  readonly route: RetrievalRoute;
}

/**
 * Classifies a research question by its words, with the labels of the decision of intent (spec.md §4.2). A question
 * with a word of comparison is a `comparison`. A question that starts with a request for a list is an `extraction`. A
 * question that asks how or why something works is a `synthesis`. A question that asks for one fact is a `lookup`.
 * A lookup with few words is `simple`. A question of another kind is `moderate` or `complex` by its length. The route
 * is `extract` for an extraction, and `search_fast` for each other kind (spec.md §4.4).
 */
export function classifyQuestion(question: string): QuestionClassification {
  const words = wordsOf(question);
  const flat = `${words.join(' ')} `;
  const ors = words.filter((word) => word === 'or').length;
  const starts = (starts: readonly string[]): boolean => starts.some((start) => flat.startsWith(start));
  const intent: Intent = words.some((word) => COMPARISON_WORDS.has(word)) || (ors === 1 && /^(which|what|who|whom|whose) /.test(flat))
    ? 'comparison'
    : starts(EXTRACTION_STARTS)
      ? 'extraction'
      : starts(SYNTHESIS_STARTS)
        ? 'synthesis'
        : starts(FACT_STARTS) || words.includes('definition') || words.includes('meaning')
          ? 'lookup'
          : 'synthesis';
  const clauses = 1 + (question.match(/[,;]/g) ?? []).length + words.filter((word) => CLAUSE_WORD.has(word)).length;
  const complexity: Complexity =
    intent === 'lookup'
      ? words.length <= SIMPLE_QUESTION_WORDS && clauses === 1 ? 'simple' : 'moderate'
      : words.length >= LONG_QUESTION_WORDS || clauses >= MANY_CLAUSES
        ? 'complex'
        : 'moderate';
  return Object.freeze({ intent, complexity, route: intent === 'extraction' ? 'extract' : 'search_fast' });
}

/** The intent classification by `classifyQuestion`. Each judgment is uncertain. */
export function intentByFilter(question: string): IntentClassification {
  const classification = classifyQuestion(question);
  return deepFreeze({
    source: 'deterministic_filter',
    intent: choiceByFilter(classification.intent),
    complexity: choiceByFilter(classification.complexity),
    route: choiceByFilter(classification.route),
  });
}

// A source is relevant to a question when at least this share of the terms of the question occurs in its text.
const RELEVANT_SHARE_OF_TERMS = 0.2;

/** `true` when enough terms of `question` occur in `text`. A question without a term gives the rule nothing to compare, so the text stays for the review. */
export function relevantByTerms(question: string, text: string): boolean {
  const terms = new Set(termsOf(question));
  if (terms.size === 0) return true;
  const words = new Set(wordsOf(text));
  let shared = 0;
  for (const term of terms) if (words.has(term)) shared += 1;
  return shared / terms.size >= RELEVANT_SHARE_OF_TERMS;
}

// Words of a title or of an excerpt that mark a source as the origin of what it states (spec.md §4.4).
const PRIMARY_SOURCE_WORDS: readonly string[] = [
  'official', 'documentation', 'standard', 'specification', 'journal', 'press release', 'dataset', 'census',
  'proceedings', 'preprint', 'white paper', 'annual report', 'original', 'peer reviewed',
];

/** `true` when a word of a primary source occurs in `text`. */
export function primarySourceByWords(text: string): boolean {
  const flat = ` ${wordsOf(text).join(' ')} `;
  return PRIMARY_SOURCE_WORDS.some((word) => flat.includes(` ${word} `));
}

/** The judgment of a source by its words. Each judgment is uncertain. */
export function sourceByFilter(input: SourceInput): SourceJudgment {
  const text = `${input.title} ${input.snippet}`;
  return deepFreeze({
    source: 'deterministic_filter',
    relevance: binaryByFilter(relevantByTerms(input.question, text)),
    primarySource: binaryByFilter(primarySourceByWords(text)),
  });
}

// A number that starts a word: `64`, `3.5`, `1,000`, `42m` or `2023Q1`. The letters after it stay words of the subject.
// A number after a letter, a digit, a point or a hyphen is a part of a name, for example `GPT-4`, `Qwen3.5` or `B2B`, so
// the name stays a word of the subject, and its number is no value.
const VALUE = /(?<![\p{L}\p{N}.-])\p{N}+(?:[.,]\p{N}+)*/gu;
// A point or a comma between two digits is a part of a number, for example `3.5` or `1,000`.
const NUMBER_MARK = /\d[.,]\d/u;
// A number with a separator of thousands, for example `1,000`.
const GROUPED_NUMBER = /^\p{N}{1,3}(?:,\p{N}{3})+(?:\.\p{N}+)?$/u;
// A clause ends at a clause mark too: a statement that adds a clause after a comma still contradicts a claim about the same subject.
const CLAUSE_END = /[\n.!?;,]+/gu;
// A statement with fewer words gives the rule too little to compare.
const COMPARED_MIN_WORDS = 2;

/**
 * The clauses of a passage: the parts between line breaks, clause marks, points, question marks and exclamation marks.
 * A point or a comma between two digits is a part of a number, so it ends no clause.
 */
function clausesOf(text: string): readonly string[] {
  const clauses: string[] = [];
  let start = 0;
  for (const match of text.matchAll(CLAUSE_END)) {
    const mark = match[0];
    const at = match.index;
    // Three characters from the one before the mark. A mark of several characters has no digit after its first one.
    if (NUMBER_MARK.test(text.slice(Math.max(at - 1, 0), at + 2))) continue;
    const clause = text.slice(start, at).trim();
    if (clause !== '') clauses.push(clause);
    start = at + mark.length;
  }
  const last = text.slice(start).trim();
  if (last !== '') clauses.push(last);
  return clauses;
}

/** The words of a text that carry its subject, without the numbers that it states. */
function wordsWithoutNumbers(text: string): ReadonlySet<string> {
  return new Set(contentWords(text.replace(VALUE, ' ')));
}

/** The numbers that a text states, each as one key as the evidence domain compares them: `1,000`, `1000` and `1000.0` are one number. */
function numbersOf(text: string): ReadonlySet<string> {
  return new Set((text.match(VALUE) ?? []).map((number) => String(Number(GROUPED_NUMBER.test(number) ? number.replaceAll(',', '') : number))));
}

/** `true` when each of two statements states a number that the other lacks, so a number of one takes the place of a number of the other. */
function replacesNumbers(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  const lacks = (one: ReadonlySet<string>, other: ReadonlySet<string>): boolean => [...one].some((number) => !other.has(number));
  return lacks(left, right) && lacks(right, left);
}

/** The words of the subject that `left` has and `right` lacks, and those that `right` has and `left` lacks. */
function differingWords(left: ReadonlySet<string>, right: ReadonlySet<string>): { ofClaim: ReadonlySet<string>; ofSentence: ReadonlySet<string> } {
  const ofClaim = new Set<string>();
  const ofSentence = new Set<string>();
  for (const word of left) if (!right.has(word)) ofClaim.add(word);
  for (const word of right) if (!left.has(word)) ofSentence.add(word);
  return { ofClaim, ofSentence };
}

/**
 * `true` when `word` negates a statement, as the evidence domain reads it. The domain is the only rule of what a
 * negation is, so this module keeps no list of its own.
 */
function isNegation(word: string): boolean {
  return meaningDifferences(`it is ${word} here`, 'it is here').includes('negation');
}

/**
 * `true` when a clause of `passage` contradicts `claim`. The words of the subject must be the same, apart from a
 * negation. The rule finds two forms of a contradiction:
 * 1. A clause that denies the claim: it has the words of the claim with negations added or removed, and the negation
 *    is the only difference in meaning. Two negations of different words, for example `not` and `cannot`, deny nothing.
 * 2. A clause with the words of the claim where each statement states a number that the other lacks. A negated claim
 *    states no number to differ from, because `not 300` and `not 400` can both be true. A clause that only adds a
 *    number contradicts nothing, and a range of numbers contradicts none of its numbers.
 * The rule finds nothing when another word differs, for example a unit in words (`per second` and `per minute`), and
 * for a difference only in a currency or in a denominator. So the result of the rule is a candidate, and a model must judge it.
 */
export function contradictsByRule(claim: string, passage: string): boolean {
  const words = wordsWithoutNumbers(claim);
  if (words.size < COMPARED_MIN_WORDS) return false;
  const negated = [...words].some(isNegation);
  const numbers = numbersOf(claim);
  for (const clause of clausesOf(passage)) {
    const { ofClaim, ofSentence } = differingWords(words, wordsWithoutNumbers(clause));
    const differing = [...ofClaim, ...ofSentence];
    const differences = meaningDifferences(claim, clause);
    const denies = (ofClaim.size === 0 || ofSentence.size === 0) && differing.every(isNegation) && differences.length === 1 && differences[0] === 'negation';
    if (denies || (differing.length === 0 && !negated && replacesNumbers(numbers, numbersOf(clause)))) return true;
  }
  return false;
}

/** The relation of a passage to a claim by rules on their texts. `supports` when the passage contains the claim with whitespace as its only difference. `contradicts` when `contradictsByRule` finds a contradiction. `undefined` when the rules find neither, so the judgment needs a model. */
export function claimRelationByRule(input: JudgmentInput): ClaimRelation | undefined {
  const relation: Relation | undefined = containsText(input.passage, input.claim)
    ? 'supports'
    : contradictsByRule(input.claim, input.passage)
      ? 'contradicts'
      : undefined;
  if (relation === undefined) return undefined;
  return deepFreeze({ source: 'deterministic_filter', relation: choiceByFilter<Relation>(relation) });
}

/** The citation entailment screening by the same rules. `entailed` when the passage contains the statement. */
export function citationByRule(input: CitationInput): CitationCheck | undefined {
  const label = containsText(input.passage, input.statement)
    ? 'entailed'
    : contradictsByRule(input.statement, input.passage)
      ? 'not_entailed'
      : undefined;
  if (label === undefined) return undefined;
  return deepFreeze({ source: 'deterministic_filter', decision: decisionOf(label, undefined, true) });
}

// The rule of `proposeMergeCandidates` of the evidence domain: one shared word is a weak sign, and a similarity below 0.5 makes no candidate.
const PLAUSIBLE_MIN_SHARED_WORDS = 2;

/**
 * The duplicate judgment of two statements by a comparison of their texts. The two statements are duplicates when
 * their normalized texts are the same. They are distinct when the comparison finds them too different to be
 * candidates, or when they differ in a meaning that a statement cannot share with its duplicate. `undefined` when the
 * pair is plausible: then only the decision provider can tell (spec.md §6).
 */
export function duplicateByScreen(first: string, second: string): DuplicateJudgment | undefined {
  const decidedBy = (label: 'duplicate' | 'distinct', screen: 'exact_text' | 'lexical'): DuplicateJudgment =>
    deepFreeze({ source: 'deterministic_filter', decision: decisionOf(label, undefined, false), screen });
  if (normalizeClaimText(first) === normalizeClaimText(second)) return decidedBy('duplicate', 'exact_text');
  const left = new Set(contentWords(first));
  const right = new Set(contentWords(second));
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  const plausible =
    shared >= PLAUSIBLE_MIN_SHARED_WORDS &&
    diceCoefficient(left, right) >= MERGE_CANDIDATE_MIN_SIMILARITY &&
    meaningDifferences(first, second).length === 0;
  return plausible ? undefined : decidedBy('distinct', 'lexical');
}

/**
 * The judgment of the dependence of two sources by a comparison of their texts (spec.md §4.5). The sources are
 * dependent when their normalized texts are the same: a copy. Each other pair stays for the decision provider, and
 * only that provider can tell. No comparison of words can: the results of one query share a subject, so a derivative
 * report and an unrelated page differ as little in their words as two unrelated pages. In the 16 answers of Parallel
 * that tests/fixtures/parallel holds (865 pairs of results), 97 percent of the pairs share a subject word, and no
 * two results have the same text.
 */
export function dependenceByScreen(first: Pick<SourceInput, 'title' | 'snippet'>, second: Pick<SourceInput, 'title' | 'snippet'>): DependenceJudgment | undefined {
  if (normalizeClaimText(`${first.title} ${first.snippet}`) !== normalizeClaimText(`${second.title} ${second.snippet}`)) return undefined;
  return deepFreeze({ source: 'deterministic_filter', decision: decisionOf('dependent', undefined, false), screen: 'exact_text' });
}

/**
 * The screening of an answer: a rule makes the judgment of relevance, and `correctness` is the judgment that the
 * caller supplies. `source` is `research_model` when the research model made that judgment. `researchModelChecked`
 * is `true` then, so the escalation does not send the answer to the research model again.
 */
export function answerByFilter(
  input: AnswerScreenInput,
  correctness: BinaryJudgment,
  source: 'deterministic_filter' | 'research_model' | 'skipped',
): AnswerScreening {
  // An answer with fewer than two words gives the rule too little to compare, so it stays for the review.
  const relevant = contentWords(input.answer).length < COMPARED_MIN_WORDS || relevantByTerms(input.question, input.answer);
  const relevance = binaryByFilter(relevant);
  return deepFreeze({
    source,
    relevance,
    correctness,
    escalation: escalationOf(relevance, correctness, { pivotal: input.pivotal, researchModelChecked: source === 'research_model' }),
  });
}

/** The relation of a claim that no one judged: `insufficient`. The claim gets no support from it. */
export function skippedRelation(): ClaimRelation {
  return deepFreeze({ source: 'skipped', relation: choiceByFilter<Relation>('insufficient') });
}

/** The citation check that no one made: `not_entailed`. The statement is not published as verified. */
export function skippedCitation(): CitationCheck {
  return deepFreeze({ source: 'skipped', decision: decisionOf('not_entailed', undefined, true) });
}

/** The duplicate judgment that no one made: `distinct`. The two statements stay apart. */
export function skippedDuplicate(): DuplicateJudgment {
  return deepFreeze({ source: 'skipped', decision: decisionOf('distinct', undefined, true), screen: 'skipped' });
}

/** The judgment of dependence that no one made: `independent`. The two sources get no group, and they count as they did without one. */
export function skippedDependence(): DependenceJudgment {
  return deepFreeze({ source: 'skipped', decision: decisionOf('independent', undefined, true), screen: 'skipped' });
}

/** The rating of a gap that no one made: two decisions without a score. */
export function skippedGap(): GapScore {
  return deepFreeze({
    source: 'skipped',
    importance: skippedRating(GAP_IMPORTANCE_LEVELS),
    novelty: skippedRating(GAP_NOVELTY_LEVELS),
  });
}
