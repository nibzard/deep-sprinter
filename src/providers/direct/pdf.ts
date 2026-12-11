// ABOUTME: Turns a document of PDF into the text that the research reads: the start of the document and the pages that state the most terms of the research.
// ABOUTME: The functions are pure: they make no call, so a thread of the parse pool can run them.
import { extractText } from 'unpdf';
import { scoreOf, searchTermsOf } from '../../research/evidence/passages';
import { storableText } from '../../research/evidence/text';
import { startOf } from '../sources';
import { PAGE_CONTENT_CHARS, type PageMarkdown } from './markdown';

/**
 * What a read states about the page that the research asks for. A document of PDF uses it: an HTML page has its own
 * title and its main content fits in a capture.
 */
export interface PageRequest {
  /**
   * The title that the search gave to the page. The capture of a document of PDF keeps that title. The metadata of a
   * PDF states no title in half of the documents, and at other times it states the name of its file or of the program
   * that made it.
   */
  readonly title: string;
  /**
   * The texts of the research: its question, its objective and its queries. A document that is longer than the content
   * that a capture keeps keeps its start and the pages that state the most terms of these texts.
   */
  readonly texts: readonly string[];
}

/**
 * The least number of code points of text that makes a document a source of a full capture. A document with a shorter
 * text is a scan without a layer of text, or a cover that an image fills.
 */
const MIN_DOCUMENT_CHARS = 500;
/**
 * The least number of code points of text of a page that the content keeps. A page with a shorter text is a cover, an
 * image, or a page that sends the reader to other pages.
 */
const MIN_PAGE_CHARS = 200;
/**
 * The part of the median length of the lines of a page under which a line is short. A short line that ends a sentence
 * ends a part of the text: the last line of a paragraph is shorter than the lines before it. A short line that ends no
 * sentence is a heading, and it stays with the text that follows it.
 */
const SHORT_LINE = 0.75;
// The end of a sentence, with the marks that can close it.
const SENTENCE_END = /[.:;!?][)\]"'”’]*$/;
// The points that lead from a title to the number of its page in a table of contents.
const LEADERS = /(?:\. ?){5,}|(?:… ?){3,}/;
// The number of a page at the top or at the bottom of a page.
const PAGE_NUMBER = /^\d{1,3}$/;
const SPACES = /[ \t]+/g;

/** The lines of text of one page, without the lines of a table of contents and, in a document of many pages, without the number of the page. */
function linesOf(page: string, numbered: boolean): string[] {
  return page
    .split('\n')
    .map((line) => line.replace(SPACES, ' ').trim())
    .filter((line) => line !== '' && !LEADERS.test(line) && !(numbered && PAGE_NUMBER.test(line)));
}

/**
 * The text of the pages of a document, each as the parts of its text. A line that ends a page divides no part that
 * continues on the next page. The lines that occur on at least half of the pages, and on three pages at the least, stay
 * out: the header and the footer of a page state no fact of the document.
 */
function pagesOf(pages: readonly string[]): string[] {
  const numbered = pages.length > 1;
  const lines = pages.map((page) => linesOf(page, numbered));
  // The count of pages that state each line of two words or more. A digit is any digit: the number of a page changes on each page.
  const counts = new Map<string, number>();
  for (const page of lines) {
    for (const key of new Set(page.filter((line) => line.includes(' ')).map((line) => line.replace(/\d+/g, '#')))) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const repeated = Math.max(3, Math.ceil(pages.length / 2));
  return lines.map((page) => {
    const kept = page.filter((line) => !line.includes(' ') || (counts.get(line.replace(/\d+/g, '#')) ?? 0) < repeated);
    const lengths = kept.map((line) => line.length).sort((first, second) => first - second);
    const median = lengths[Math.floor(lengths.length / 2)] ?? 0;
    const parts: string[] = [];
    let part: string[] = [];
    const close = (): void => {
      if (part.length > 0) parts.push(part.join(' '));
      part = [];
    };
    for (const line of kept) {
      const last = part.at(-1);
      // A word that the end of a line divides with a hyphen stays one word.
      if (last?.endsWith('-')) part[part.length - 1] = last + line;
      else part.push(line);
      if (line.length < SHORT_LINE * median && SENTENCE_END.test(line)) close();
    }
    close();
    return parts.join('\n\n');
  });
}

/**
 * The pages that the content keeps, in the order of the document: the first page with text, then the pages that state
 * the most terms of the research, up to the limit of the content. A page with little text stays out.
 */
function keptPagesOf(pages: readonly string[], terms: readonly RegExp[]): number[] {
  const withText = pages
    .map((text, index) => ({ text, index }))
    .filter(({ text }) => Array.from(text).length >= MIN_PAGE_CHARS);
  const first = withText[0];
  if (first === undefined) return [];
  const cost = ({ text, index }: { text: string; index: number }): number => Array.from(text).length + (pages.length > 1 ? `## Page ${index + 1}`.length + 2 : 0) + 2;
  const kept = [first.index];
  let size = cost(first);
  const rest = withText
    .slice(1)
    .map((page) => ({ ...page, score: scoreOf(page.text, terms, false) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  for (const page of rest) {
    const room = cost(page);
    if (size + room <= PAGE_CONTENT_CHARS) {
      kept.push(page.index);
      size += room;
    }
  }
  return kept.sort((a, b) => a - b);
}

/**
 * The text of one document of PDF, in the form of the Markdown of a page. Each page that the content keeps starts with
 * a heading that states its number.
 *
 * The result is `undefined` when the document gives no text that a reader can use: the bytes are not a document of PDF
 * that a reader can open, the document needs a password, its text is shorter than `MIN_DOCUMENT_CHARS` (a scan), or its
 * pages have less text than `MIN_PAGE_CHARS` each. The function calls no third-party API.
 */
export async function pdfOf(bytes: Uint8Array, request: PageRequest): Promise<PageMarkdown | undefined> {
  let extracted: string[];
  try {
    // Pass a copy because PDF.js takes ownership of its input buffer, and let `extractText` destroy the document proxy.
    // Silence PDF.js warnings that report font or structure damage when the text still extracts.
    extracted = (await extractText({ data: bytes.slice(), verbosity: 0 }, { mergePages: false })).text;
  } catch {
    return undefined;
  }
  if (Array.from(extracted.join('')).length < MIN_DOCUMENT_CHARS) return undefined;
  const pages = pagesOf(extracted);
  const kept = keptPagesOf(pages, searchTermsOf(request.texts));
  if (kept.length === 0) return undefined;
  const content = storableText(
    startOf(
      kept.map((index) => (pages.length > 1 ? `## Page ${index + 1}\n\n` : '') + (pages[index] ?? '')).join('\n\n'),
      PAGE_CONTENT_CHARS,
    ),
  );
  if (Array.from(content).length < MIN_PAGE_CHARS) return undefined;
  return { title: storableText(request.title.trim()), content };
}
