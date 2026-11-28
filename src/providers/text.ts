// Control, format and space characters separate words. They include line breaks and non-breaking spaces.
const SEPARATOR = /[\p{C}\p{Z}]+/gu;
// A word is a run of letters or a run of digits. A hyphen, a slash and an apostrophe separate two words.
const WORD = /\p{L}+|\p{N}+/gu;

// A query term that matches too many documents to rank a result. It is removed before a query is matched.
const STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'how',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'their',
  'them',
  'they',
  'this',
  'to',
  'was',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
]);

function collapseSeparators(text: string): string {
  return text.normalize('NFKC').replace(SEPARATOR, ' ').trim();
}

/**
 * The key under which an adapter finds a stored answer for a text. Two texts have the same key when they differ
 * only in case, in the width of a character or in whitespace.
 */
export function matchKey(text: string): string {
  return collapseSeparators(text).toLowerCase();
}

/** `true` when `needle` occurs in `haystack`. Only whitespace can differ: a run of whitespace is one space. */
export function containsText(haystack: string, needle: string): boolean {
  const wanted = collapseSeparators(needle);
  return wanted.length > 0 && collapseSeparators(haystack).includes(wanted);
}

/** The words of a text in their order, in lower case. A stop word stays in the list. */
export function wordsOf(text: string): string[] {
  return collapseSeparators(text).toLowerCase().match(WORD) ?? [];
}

/** The number of words in a text. */
export function countWords(text: string): number {
  return wordsOf(text).length;
}

/** The terms of a query: its words without stop words. Each term occurs once, in the order of its first use. */
export function termsOf(text: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const word of wordsOf(text)) {
    if (STOP_WORDS.has(word) || seen.has(word)) continue;
    seen.add(word);
    terms.push(word);
  }
  return terms;
}

// Returns `index` when a cut there keeps each surrogate pair of `text` together, and `index - 1` otherwise.
function pairSafeIndex(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

/**
 * A part of the content of a document that contains the first query term that occurs in it. The part has at most
 * `maxLength` characters. `…` marks a cut at the start or at the end.
 */
export function snippetOf(content: string, terms: readonly string[], maxLength: number): string {
  const flat = collapseSeparators(content);
  if (flat.length <= maxLength) return flat;
  const lower = flat.toLowerCase();
  let first = -1;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index >= 0 && (first < 0 || index < first)) first = index;
  }
  // Two characters stay free for the two marks. More text follows the term than precedes it.
  const room = Math.max(1, maxLength - 2);
  const start = pairSafeIndex(flat, Math.max(0, first - Math.floor(room / 3)));
  const end = pairSafeIndex(flat, Math.min(flat.length, start + room));
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}
