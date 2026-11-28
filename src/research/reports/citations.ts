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
