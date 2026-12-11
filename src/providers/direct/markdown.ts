// ABOUTME: Turns the HTML of one page into the Markdown of its main content with Defuddle, in a form that a passage can quote.
// ABOUTME: The functions are pure: they make no call, so a thread of the parse pool can run them.
import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import { storableText } from '../../research/evidence/text';
import { startOf } from '../sources';

/** The largest number of code points of the Markdown of a page that a capture keeps. A longer page keeps its start. */
export const PAGE_CONTENT_CHARS = 40_000;
/**
 * The least number of code points of the main content that makes a page a source of a full capture. A page with a
 * shorter content is a shell that its scripts fill, or a page that shows its text after a payment.
 */
const MIN_PAGE_CHARS = 500;

/** The content of one document as a page gives it to a capture: the main content of an HTML page as Markdown, or the text of a document of PDF. */
export interface PageMarkdown {
  readonly title: string;
  readonly content: string;
  /** The date of publication that the page states, as an ISO 8601 date-time. Absent when the page states none that is a date. */
  readonly publishedAt?: string;
}

// A table that the conversion to Markdown keeps as HTML, because it has cells that span columns or rows.
const HTML_TABLE = /<table\b[^>]*>[\s\S]*?<\/table>/gi;
// An element that states no text for a reader: a formula, a drawing, a player and the parts of a page that no reader shows.
const EMBED = /<(math|svg|script|style|noscript|iframe|object|embed|canvas|video|audio|picture)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// A tag of HTML that stays around a text: the elements that the conversion keeps, and the elements in them. A line
// break is a line end; the other tags go.
const MARKUP =
  /<br\s*\/?>|<\/?(?:sup|sub|span|a|b|i|em|strong|small|u|font|div|p|section|article|figure|figcaption|details|summary|source|track|img|input|time|mark|cite|q|kbd|samp|var|code|label)\b[^>]*>/gi;
// The address of a link or of an image: it can hold one pair of parentheses, as a link of Wikipedia does, or it can
// be between angle brackets when it holds a space.
const DESTINATION = String.raw`\((?:(?:[^()\s<>]|\([^()]*\))*|<[^<>]*>)(?:\s+"[^"]*")?\)`;
// An image with its text.
const IMAGE = new RegExp(String.raw`!\[[^\]]*\]${DESTINATION}`, 'g');
// A link: its text stays and its address goes. The text can hold an escaped character, or one pair of brackets.
const LINK = new RegExp(String.raw`\[((?:\\.|[^\]\\[]|\[(?:\\.|[^\]\\])*\])*)\]${DESTINATION}`, 'g');
// The text of a link that states no content: the number of a note, or the label that the conversion adds below a link
// that holds a heading.
const LABEL_TEXT = /^(?:\[[^[\]]*\]|View original)$/i;
// The definition of a note at the end of a page: its label goes and its text stays.
const NOTE_DEFINITION = /^\[\^[^\]]*\]:[ \t]*/gm;
// The mark of a note in the text.
const NOTE = /\[\^[^\]]*\]/g;
// A reference to a character by its number. The conversion writes it for a character that can start Markdown.
const CHARACTER_REFERENCE = /&#(?:(\d+)|x([\da-f]+));/gi;
// A character that a backslash protects in Markdown.
const ESCAPE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const BLANK_RUNS = /\n{3,}/g;
const TABLE_CELL = /\s+/g;
// Defuddle gives this text when its conversion to Markdown fails. The page follows as HTML in a block of code.
const FAILED_CONVERSION = 'Partial conversion completed with errors.';

/** The rows of one HTML table: the text of each cell, in the order of the table, with ` | ` between the cells. */
function tableRowsOf(table: string): string {
  try {
    const { document } = parseHTML(table);
    const rows = Array.from(document.querySelectorAll('tr')).map((row) =>
      Array.from(row.querySelectorAll('th, td'))
        .map((cell) => (cell.textContent ?? '').replace(TABLE_CELL, ' ').trim())
        .filter((text) => text !== '')
        .join(' | '),
    );
    return rows.filter((row) => row !== '').join('\n');
  } catch {
    return table;
  }
}

/** A text for a reader: each reference to a character is that character, and a backslash protects no character. */
function plainText(text: string): string {
  return text
    .replace(CHARACTER_REFERENCE, (reference: string, decimal: string | undefined, hexadecimal: string | undefined): string => {
      const point = Number.parseInt(decimal ?? hexadecimal!, decimal === undefined ? 16 : 10);
      return point <= 0x10ffff ? String.fromCodePoint(point) : reference;
    })
    .replace(ESCAPE, '$1');
}

/**
 * The Markdown of the main content of a page, without the addresses of its links and with each HTML table as its rows.
 * A model reads the text of the page. The addresses and the markup of a table add no statement to that text.
 */
export function readableMarkdown(markdown: string): string {
  return plainText(
    markdown
      .replace(HTML_TABLE, tableRowsOf)
      .replace(EMBED, '')
      .replace(MARKUP, (tag) => (/^<br/i.test(tag) ? '\n' : ''))
      .replace(IMAGE, '')
      .replace(LINK, (_link, text: string) => {
        const plain = plainText(text.trim());
        return LABEL_TEXT.test(plain) ? '' : plain;
      })
      .replace(NOTE_DEFINITION, '')
      .replace(NOTE, ''),
  )
    .replace(BLANK_RUNS, '\n\n')
    .trim();
}

/** The date of publication of a page as an ISO 8601 date-time, or `undefined` when the page states none that is a date. */
function publicationDateOf(published: string): string | undefined {
  const text = published.trim();
  if (text === '') return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * The Markdown of the main content of one HTML page.
 *
 * Defuddle finds the main content and removes the navigation, the advertisements and the other parts of the page.
 * The parse stays on the page: it calls no third-party API (spec.md §4.4: the adapter of a direct read makes one
 * request). The result is `undefined` when the page gives no document or less than `MIN_PAGE_CHARS` code points of
 * main content: that page gives its search excerpt to the research, as a page that no one could read does.
 */
export async function markdownOf(html: string, url: string): Promise<PageMarkdown | undefined> {
  // A page that is empty or that is not HTML gives a document without a root.
  const { document } = parseHTML(html);
  if (document.documentElement === null) return undefined;
  const parsed = await Defuddle(document as unknown as Document, url, { markdown: true, useAsync: false, removeImages: true, includeReplies: false });
  // The HTML of a page that failed its conversion is no text for a model.
  if (parsed.content.startsWith(FAILED_CONVERSION)) return undefined;
  const content = storableText(startOf(readableMarkdown(parsed.content), PAGE_CONTENT_CHARS));
  if (Array.from(content).length < MIN_PAGE_CHARS) return undefined;
  const publishedAt = publicationDateOf(parsed.published);
  return {
    title: storableText(parsed.title.trim()),
    content,
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
}
