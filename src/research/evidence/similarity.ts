import type { MeaningDifference, MergeCandidate, ResearchClaim } from './types';
import { normalizeClaimText } from './text';

// One word with its apostrophes or one letter code with digits (`Q1`), one abbreviation with points such as `U.S.`,
// one number with its separators, or one other character that is not whitespace. Punctuation stays a token, so a
// phrase can end at a comma.
const TOKEN = /\p{L}(?:\.\p{L})+\.?|\p{L}+(?:['’]\p{L}+)*(?:\p{N}+\p{L}*)*|\p{N}+(?:[.,]\p{N}+)+|\p{N}+|[^\s\p{L}\p{N}]/gu;
const WORD = /\p{L}/u;
const CONTENT = /[\p{L}\p{N}]/u;
const NUMBER = /^\p{N}+(?:[.,]\p{N}+)*$/u;
const GROUPED_NUMBER = /^\p{N}{1,3}(?:,\p{N}{3})+(?:\.\p{N}+)?$/u;
const YEAR = /^\p{N}{4}$/u;
const UPPER_CASE = /[\p{Lu}\p{Lt}]/u;
const DIGIT = /\p{N}/u;
const DEMONYM = /(?:ian|ish|ese)$/;

/** Words that carry no subject: articles, prepositions, conjunctions, pronouns and auxiliary verbs. A negation is never in this set. */
const STOPWORDS: ReadonlySet<string> = new Set((
  'a an the and or but so yet is are was were be been being am has have had do does did will would shall should can could ' +
  'may might must of in on at to for from by with as into onto about over under between among during through across ' +
  'after before above below up down out off than then it its this that these those there their they he she his her him ' +
  'we our you your i my me them who whom whose which what when where why how if because while until since also both ' +
  'either each every all any some most many few more less very just only eg ie etc versus vs'
).split(' '));

const NEGATIONS: ReadonlySet<string> = new Set(
  ('not no never none neither nor nothing nobody cannot without lacks lacking absent ' +
    "can't won't don't doesn't didn't isn't aren't wasn't weren't hasn't haven't hadn't " +
    "couldn't shouldn't wouldn't")
    .split(' '),
);

const MONTHS: ReadonlySet<string> = new Set(
  ('jan january feb february mar march apr april jun june jul jul aug august sep sept september ' +
    'oct october nov november dec december')
    .split(' '),
);
const QUARTER = /^q[1-4]$/;

/** The words that can come before a year. A quarter is a date word too. */
const DATE_WORDS: ReadonlySet<string> = new Set([
  ...MONTHS,
  'in', 'on', 'since', 'until', 'till', 'by', 'from', 'after', 'before', 'between', 'during', 'of',
]);

// Currency words and symbols map to one form, so that `$4 billion` and `4 billion dollars` have the same unit.
const CURRENCY: Readonly<Record<string, string>> = {
  $: '$',
  usd: '$',
  dollar: '$',
  dollars: '$',
  '€': '€',
  eur: '€',
  euro: '€',
  euros: '€',
  '£': '£',
  gbp: '£',
  pound: '£',
  pounds: '£',
  '¥': '¥',
  jpy: '¥',
  yen: '¥',
  '₹': '₹',
  inr: '₹',
  rupee: '₹',
  rupees: '₹',
  '₩': '₩',
  krw: '₩',
};
const PERCENT: Readonly<Record<string, string>> = { '%': '%', percent: '%', percentage: '%', pct: '%' };

/** Words that name a place as an area and not as a proper name. A capitalized place name is an entity. */
const AREA_WORDS: ReadonlySet<string> = new Set(
  ('global worldwide international national nationwide federal statewide regional local domestic foreign overseas ' +
    'abroad rural urban suburban coastal inland northern southern eastern western central north south east west')
    .split(' '),
);

/** A word, a number or a symbol in the form in which it compares equal in each statement. */
function token(raw: string): string {
  const lower = raw.toLowerCase().replace(/’/g, "'");
  // The points of an abbreviation are not content: `U.S.` and `US` name the same entity.
  return WORD.test(lower) ? lower.replace(/\./g, '') : lower;
}

/** A number as one key: `1,000`, `1000` and `1000.0` have the same key. */
function numberKey(word: string): string {
  return String(Number(GROUPED_NUMBER.test(word) ? word.replace(/,/g, '') : word));
}

/**
 * `true` when a number states a year. A number of four digits states a year when a date word comes before it or a
 * quarter comes after it. Each other number is a quantity: `$1500` is a quantity, and so is the first number of a
 * statement (`2000 vehicles cross the bridge`). A number with a separator of thousands fails the test of four digits.
 */
function isYear(raw: string, before: string | undefined, beforeThat: string | undefined, next: string | undefined): boolean {
  if (!YEAR.test(raw) || Number(raw) < 1000 || Number(raw) > 2999) return false;
  if (before === undefined || CURRENCY[before] !== undefined) return false;
  return (
    QUARTER.test(next ?? '') ||
    QUARTER.test(before) ||
    DATE_WORDS.has(before) ||
    (before === 'and' && beforeThat !== undefined && NUMBER.test(beforeThat))
  );
}

/** The lower-case tokens of `text`: words, numbers, symbols and punctuation. */
function tokens(text: string): readonly string[] {
  return (text.match(TOKEN) ?? []).map(token);
}

/** The words and numbers that carry the subject of `text`: lower case, without stopwords, punctuation and symbols. */
export function contentWords(text: string): readonly string[] {
  return tokens(text).filter((word) => CONTENT.test(word) && !STOPWORDS.has(word));
}

function sharedCount(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let shared = 0;
  for (const item of left) if (right.has(item)) shared += 1;
  return shared;
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && sharedCount(left, right) === left.size;
}

/** The Dice coefficient of two sets: two times the number of shared items, divided by the total number of items. Two empty sets have 0: they share no item. */
export function diceCoefficient(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  const total = left.size + right.size;
  return total === 0 ? 0 : (2 * sharedCount(left, right)) / total;
}

/**
 * The Dice coefficient of the subject words of two statements: two times the number of shared words, divided by the
 * total number of words. The value is from 0 (no shared word) to 1 (the same words). The word order is not significant.
 */
export function lexicalSimilarity(left: string, right: string): number {
  const a = new Set(contentWords(left));
  const b = new Set(contentWords(right));
  // Two statements without a subject word are the same statement only when their normalized texts are the same.
  if (a.size === 0 && b.size === 0) return normalizeClaimText(left) === normalizeClaimText(right) ? 1 : 0;
  return diceCoefficient(a, b);
}

interface Meaning {
  values: Set<string>;
  units: Set<string>;
  denominators: Set<string>;
  dates: Set<string>;
  negations: Set<string>;
  entities: Set<string>;
  geography: Set<string>;
}

/** One capitalized token names an entity. One capitalized word at the start of a statement is not enough: it can be the first word of a sentence. */
function namesEntity(raw: string, next: string | undefined, first: boolean): boolean {
  if (!UPPER_CASE.test(raw)) return false;
  if (!first) return true;
  const innerCapital = UPPER_CASE.test(raw.slice(1)) || DIGIT.test(raw);
  const startsName = next !== undefined && UPPER_CASE.test(next);
  return innerCapital || startsName || /['’]s$/i.test(raw);
}

function readMeaning(text: string): Meaning {
  const raw = text.match(TOKEN) ?? [];
  const words = raw.map(token);
  // The first word of a statement starts with a capital letter in each case, so it does not count.
  const capitalized = raw.filter((part, index) => index > 0 && UPPER_CASE.test(part) && WORD.test(part)).length;
  const spelled = raw.filter((part) => WORD.test(part)).length;
  // A statement in capitals has no entity: almost each word starts with a capital letter.
  const entityFirst = capitalized * 2 <= spelled;
  const meaning: Meaning = {
    values: new Set(),
    units: new Set(),
    denominators: new Set(),
    dates: new Set(),
    negations: new Set(),
    entities: new Set(),
    geography: new Set(),
  };

  for (const [index, word] of words.entries()) {
    const before = words[index - 1];
    const next = words[index + 1];
    if (CURRENCY[word] !== undefined) meaning.units.add(CURRENCY[word]!);
    if (NEGATIONS.has(word)) meaning.negations.add(word);
    if (NUMBER.test(word)) {
      if (isYear(raw[index]!, before, words[index - 2], next)) meaning.dates.add(numberKey(word));
      else meaning.values.add(numberKey(word));
    } else if (MONTHS.has(word) || QUARTER.test(word)) meaning.dates.add(word);
    // A word that ends like a demonym (`Spanish`) is a place only when it starts with a capital letter: `publish` is no place.
    if (AREA_WORDS.has(word) || (UPPER_CASE.test(raw[index]!) && DEMONYM.test(word))) meaning.geography.add(word);
    const dateWord = MONTHS.has(word) || QUARTER.test(word);
    // A currency code such as `USD` is in capital letters, and it is no entity.
    const code = CURRENCY[word] !== undefined || PERCENT[word] !== undefined;
    if (entityFirst && !STOPWORDS.has(word) && !dateWord && !code && namesEntity(raw[index]!, raw[index + 1], index === 0)) {
      meaning.entities.add(word);
    }
    // The word after a number is its unit, for example `4 percent` or `8 crossings`. A word that names a date or a
    // place is not a unit.
    if (NUMBER.test(word) && next !== undefined) {
      if (CURRENCY[next] !== undefined) meaning.units.add(CURRENCY[next]!);
      else if (PERCENT[next] !== undefined) meaning.units.add('%');
      else if (WORD.test(next) && !STOPWORDS.has(next) && !NEGATIONS.has(next) && !MONTHS.has(next) && !QUARTER.test(next) && !AREA_WORDS.has(next)) {
        meaning.units.add(next);
      }
    }
    // The denominator is the part after `per`, or after `of` and `among` when a number comes before.
    const afterNumber = before !== undefined && (before === '%' || NUMBER.test(before));
    if (word === 'per' || ((word === 'of' || word === 'among') && afterNumber)) {
      const phrase: string[] = [];
      for (let cursor = index + 1; cursor < words.length && phrase.length < 3; cursor += 1) {
        const part = words[cursor]!;
        if (!WORD.test(part) && !NUMBER.test(part)) break;
        if (STOPWORDS.has(part)) {
          if (phrase.length > 0) break;
          continue;
        }
        phrase.push(NUMBER.test(part) ? numberKey(part) : part);
      }
      if (phrase.length > 0) meaning.denominators.add(phrase.join(' '));
    }
  }
  return meaning;
}

/**
 * The meaning differences between two statements that a deterministic comparison can find (spec.md §6):
 * `date` (a year after a date word, a month or a quarter), `value` (another number), `unit`, `denominator` (the part
 * after `per`, or after `of` and `among` when a number comes before), `negation`, `entity` (a capitalized name; a
 * currency code such as `USD` is no entity) and
 * `geography` (a word that names an area, or a demonym such as `Spanish`). A statement that differs in one of these from
 * another statement is not a duplicate of it.
 */
export function meaningDifferences(left: string, right: string): readonly MeaningDifference[] {
  const a = readMeaning(left);
  const b = readMeaning(right);
  const differences: MeaningDifference[] = [];
  const compare = (kind: MeaningDifference, x: Set<string>, y: Set<string>): void => {
    if (!sameSet(x, y)) differences.push(kind);
  };
  compare('date', a.dates, b.dates);
  compare('value', a.values, b.values);
  compare('unit', a.units, b.units);
  compare('denominator', a.denominators, b.denominators);
  compare('negation', a.negations, b.negations);
  compare('entity', a.entities, b.entities);
  compare('geography', a.geography, b.geography);
  return differences;
}

/** Two statements with a similarity below this value are not candidates. */
export const MERGE_CANDIDATE_MIN_SIMILARITY = 0.5;
// One shared word is a weak sign. A claim that states only one subject word is too short for a comparison.
const MERGE_CANDIDATE_MIN_SHARED_WORDS = 2;

/**
 * The pairs of claims that a cheap lexical comparison found similar (spec.md §6). The result is advice for the
 * decision provider: this function changes no claim. The pairs with the highest similarity come first.
 * A candidate with a meaning difference is not a duplicate. Only a semantic check can tell about the other candidates.
 * The cost grows with the square of the number of claims: pass the claims of one required question, or the new claims
 * of a batch with the claims near them.
 */
export function proposeMergeCandidates(claims: readonly Pick<ResearchClaim, 'id' | 'text'>[]): readonly MergeCandidate[] {
  const words = claims.map((claim) => new Set(contentWords(claim.text)));
  const candidates: MergeCandidate[] = [];
  for (const [left, a] of words.entries()) {
    for (let right = left + 1; right < words.length; right += 1) {
      const b = words[right]!;
      const shared = sharedCount(a, b);
      if (shared < MERGE_CANDIDATE_MIN_SHARED_WORDS) continue;
      const similarity = (2 * shared) / (a.size + b.size);
      if (similarity < MERGE_CANDIDATE_MIN_SIMILARITY) continue;
      const pair: readonly [string, string] = Object.freeze([claims[left]!.id, claims[right]!.id]);
      candidates.push(
        Object.freeze({
          claimIds: pair,
          similarity,
          differences: Object.freeze(meaningDifferences(claims[left]!.text, claims[right]!.text)),
        }) as MergeCandidate,
      );
    }
  }
  // The sort is stable: pairs with the same similarity stay in the order of their claims.
  return Object.freeze(candidates.sort((x, y) => y.similarity - x.similarity));
}
