import { withoutCode } from './markdown';
import type { ReportSource } from './types';

// A citation identifier is `S` and a number without a leading zero, such as `S1` (spec.md §6).
const CITATION_ID = /^S[1-9]\d*$/;
// A bracket token on one line. An escaped bracket, for example `\[S1\]`, is text and not a token.
const BRACKET_TOKEN = /(?<!\\)\[([^\]\n]{1,60})\]/g;
// A token that has only the characters of a citation group, for example `[s1]`, `[S01]`, `[S1, S2]` or `[S1-S3]`.
const CITATION_GROUP = /^[sS][sS\d\s,;\-–—]*$/;
const HAS_DIGIT = /\d/;

export interface CitationCheck {
  /** The citations that the text cites and the index resolves, each once, in order of the first appearance. */
  readonly cited: readonly string[];
  /** The brackets that look like a citation and that the index does not resolve, each once, in order of the first appearance: an identifier that is not in the index, such as `[S99]`, or a citation group that is not one identifier, such as `[S1, S2]`. */
  readonly unresolved: readonly string[];
}

/** The number of a citation identifier, so that `S2` comes before `S10`. */
export function citationNumber(citationId: string): number {
  return Number(citationId.slice(1));
}

/**
 * Finds the inline citations of a Markdown text and resolves them against the citation index (spec.md §6).
 * A bracket token in code is text and not a citation: a code block or inline code.
 */
export function checkCitations(text: string, sources: readonly ReportSource[]): CitationCheck {
  const known = new Set(sources.map((source) => source.citationId));
  const cited = new Set<string>();
  const unresolved = new Set<string>();
  for (const match of withoutCode(text).matchAll(BRACKET_TOKEN)) {
    const token = match[1];
    if (CITATION_ID.test(token)) {
      if (known.has(token)) cited.add(token);
      else unresolved.add(match[0]);
    } else if (CITATION_GROUP.test(token) && HAS_DIGIT.test(token)) {
      unresolved.add(match[0]);
    }
  }
  return { cited: [...cited], unresolved: [...unresolved] };
}

// A URL in the text of a report: `http` or `https`, a colon, two slashes, and a run of characters without whitespace, angle brackets, a backslash or a control character.
const URL_IN_TEXT = /https?:\/\/[^\s<>\p{C}\\]+/giu;
// The punctuation that can end a URL in a sentence, as in "See https://example.org/a.".
const TRAILING_PUNCTUATION: ReadonlySet<string> = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '*', '_', '~', ')', ']', '}']);
const OPENING_BRACKET: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

function occurrences(text: string, character: string): number {
  return text.split(character).length - 1;
}

/** The URL without the punctuation at its end. A closing bracket stays when the URL has its opening bracket, as in `https://example.org/a_(b)`. */
export function withoutTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(url[end - 1] as string)) {
    const last = url[end - 1] as string;
    const opening = OPENING_BRACKET[last];
    // The part before the last character has as many opening brackets, so the last one closes one of them.
    if (opening !== undefined && occurrences(url.slice(0, end), opening) >= occurrences(url.slice(0, end), last)) break;
    end -= 1;
  }
  return url.slice(0, end);
}

export interface UrlCheck {
  /** Each URL of the text outside code, each once, in the order of its first appearance. */
  readonly urls: readonly string[];
  /** The URLs that are not the URL of a source of the citation index, each once, in the order of their first appearance. */
  readonly unknown: readonly string[];
}

/**
 * Finds each URL of a Markdown text and resolves it against the citation index (spec.md §6: a report trusts no URL
 * that a model wrote). A URL is a link, an autolink or a bare address with `http` or `https`. The punctuation at the
 * end of a URL is not a part of it. A URL in code is text: a code block or inline code.
 */
export function checkUrls(text: string, sources: readonly ReportSource[]): UrlCheck {
  const known = new Set(sources.map((source) => source.url));
  const urls = new Set<string>();
  const unknown = new Set<string>();
  for (const match of withoutCode(text).matchAll(URL_IN_TEXT)) {
    const url = withoutTrailingPunctuation(match[0]);
    urls.add(url);
    if (!known.has(url)) unknown.add(url);
  }
  return { urls: [...urls], unknown: [...unknown] };
}
