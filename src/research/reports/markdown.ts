// A fence opens or closes a code block: three or more backticks or tildes after at most three spaces.
const FENCE = /^ {0,3}(`{3,}|~{3,})([^\n]*)/;
// An ATX heading: one to six hashes, a space or a tab, and the text (CommonMark).
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t\r]*$/;
// Inline markup and raw HTML start with one of these characters.
const INLINE_SPECIAL = /[\\`*_\[\]<>~]/g;

/** A heading of a Markdown text. A heading in a code block is text, so the outline does not list it. */
export interface Heading {
  /** The number of hashes, from 1 to 6. */
  readonly level: number;
  /** The text of the heading without the hashes. */
  readonly text: string;
  /** The position of the first hash, as an index in the text. */
  readonly start: number;
  /** The position after the last character of the line of the heading. The line break is not included. */
  readonly lineEnd: number;
}

export interface Outline {
  readonly headings: readonly Heading[];
  /** The fence that opens the code block that is open at the end of the text. It is undefined when each code block is closed. */
  readonly openFence: string | undefined;
}

interface Line {
  readonly text: string;
  readonly start: number;
  /** The position after the last character of the line. The line break is not included. */
  readonly end: number;
  /** True for a line of a code block. The two fences are parts of the code block. */
  readonly inCode: boolean;
}

function scanLines(text: string): { readonly lines: readonly Line[]; readonly openFence: string | undefined } {
  const lines: Line[] = [];
  let open: string | undefined;
  let start = 0;
  for (const lineText of text.split('\n')) {
    const end = start + lineText.length;
    lines.push({ text: lineText, start, end, inCode: open !== undefined });
    const fence = FENCE.exec(lineText);
    const marker = fence?.[1];
    const rest = fence?.[2] ?? '';
    if (open === undefined) {
      // The text after a fence of backticks names the language, so it can have no backtick.
      if (marker !== undefined && !(marker.startsWith('`') && rest.includes('`'))) open = marker;
    } else if (marker !== undefined && marker[0] === open[0] && marker.length >= open.length && rest.trim() === '') {
      // A fence closes a code block when it uses the same character, is not shorter and is alone on its line.
      open = undefined;
    }
    start = end + 1;
  }
  return { lines, openFence: open };
}

/** For each line of a Markdown text: `true` when the line is a part of a code block. The two fences are parts of the code block. */
export function codeBlockLines(text: string): boolean[] {
  return scanLines(text).lines.map((line) => line.inCode);
}

/** The positions of the inline code of one line, as `[start, end)` in the line. */
export function inlineCodeSpans(line: string): [number, number][] {
  return [...line.matchAll(INLINE_CODE)].map((match) => [match.index, match.index + match[0].length]);
}

/** Finds the ATX headings of a Markdown text and says whether a code block stays open at its end. */
export function outline(text: string): Outline {
  const { lines, openFence } = scanLines(text);
  const headings: Heading[] = [];
  for (const line of lines) {
    if (line.inCode) continue;
    const heading = ATX_HEADING.exec(line.text);
    if (heading === null) continue;
    // A sequence of hashes at the end closes the heading and is not a part of its text.
    const content = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '');
    headings.push({ level: heading[1].length, text: content, start: line.start, lineEnd: line.end });
  }
  return { headings, openFence };
}

export interface ReportSection {
  /** The number of hashes of the heading of the section. */
  readonly level: number;
  /** The text of the heading without the hashes. */
  readonly heading: string;
  /** The text between the heading and the next heading of any level, without leading and trailing whitespace. */
  readonly content: string;
}

/** Splits a Markdown text into its sections. A section ends before the next heading of any level. */
export function reportSections(markdown: string): ReportSection[] {
  const { headings } = outline(markdown);
  return headings.map((heading, index) => ({
    level: heading.level,
    heading: heading.text,
    content: markdown.slice(heading.lineEnd, headings[index + 1]?.start ?? markdown.length).trim(),
  }));
}

// Inline code: a run of backticks, text without a line break, and a run of the same length (CommonMark).
const INLINE_CODE = /(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;

/** The text without its code: each line of a code block becomes an empty line, and inline code disappears. The lines keep their positions. */
export function withoutCode(text: string): string {
  return scanLines(text)
    .lines.map((line) => (line.inCode ? '' : line.text.replace(INLINE_CODE, '')))
    .join('\n');
}

/**
 * Makes plain text one line of Markdown that shows each character as it is. Inline markup and raw HTML in the text
 * stay text, so a title, a claim or a caveat of a source cannot add structure to a report. A URL stays text also:
 * the colon of its scheme is escaped, so no renderer makes a link of a URL that a model wrote (spec.md §6).
 */
export function escapeInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(INLINE_SPECIAL, '\\$&').replace(/\bhttps?(?=:)/gi, '$&\\');
}
