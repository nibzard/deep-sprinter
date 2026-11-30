const WHITESPACE_RUN = /\s+/g;

/**
 * The identity of a claim, from the rule `normalizeText` of the upstream ledger: the text without the whitespace at
 * both ends, with each whitespace run changed to one space, in lower case.
 * Two statements are the same claim only when this value is the same.
 */
export function normalizeClaimText(text: string): string {
  return text.trim().replace(WHITESPACE_RUN, ' ').toLowerCase();
}

/** The text without the whitespace at both ends, with each whitespace run changed to one space. */
export function collapseWhitespace(text: string): string {
  return text.trim().replace(WHITESPACE_RUN, ' ');
}

/**
 * `true` when a quoted excerpt occurs in the captured content (spec.md §4.3).
 * The comparison ignores the whitespace at both ends of the excerpt. Each whitespace run in the excerpt is equal to
 * each whitespace run in the content. `\s` is the set: spaces, tabs, line breaks, no-break spaces and the other
 * Unicode whitespace. Case, punctuation and all other characters must be the same.
 */
export function excerptOccurs(excerpt: string, content: string): boolean {
  return excerptOccursIn(excerpt, collapseWhitespace(content));
}

/** The rule of `excerptOccurs` for a captured content that `collapseWhitespace` already returned. */
export function excerptOccursIn(excerpt: string, flatContent: string): boolean {
  const needle = collapseWhitespace(excerpt);
  return needle !== '' && flatContent.includes(needle);
}

// A character that two UTF-16 code units encode: a high surrogate and the low surrogate that follows it.
const TWO_UNIT_CHARACTER = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

/**
 * `true` when `text` has at most `maxChars` Unicode code points. Each limit of the contract (`CONTRACT_LIMITS`) counts
 * code points, so a character that two code units encode counts once. The number of code units is an upper bound of
 * the number of code points: when it is within the limit, the text needs no walk.
 */
export function withinLimit(text: string, maxChars: number): boolean {
  if (text.length <= maxChars) return true;
  return text.length - (text.match(TWO_UNIT_CHARACTER) ?? []).length <= maxChars;
}

/**
 * `true` when a store cannot keep `text` as it is (spec.md §8.1). PostgreSQL refuses U+0000 in a text, and it refuses
 * U+0000 and a lone surrogate in JSON. In a text, it writes U+FFFD in the place of a lone surrogate, because UTF-8 has
 * no bytes for it. The contract accepts both, so a text of a provider can have them.
 */
export function hasUnstorableText(text: string): boolean {
  return text.includes('\u0000') || !text.isWellFormed();
}

/** The start of `text` that has at most `maxChars` code points. A longer text ends after a whole word and a whole character, with `…`. */
export function truncateText(text: string, maxChars: number): string {
  if (withinLimit(text, maxChars)) return text;
  // The head has `maxChars - 1` code points and ends after a whole character.
  const head = [...text].slice(0, Math.max(maxChars - 1, 0)).join('');
  const wordEnd = head.search(/\s\S*$/);
  return `${wordEnd > head.length / 2 ? head.slice(0, wordEnd) : head.trimEnd()}…`;
}
