// ABOUTME: Tests of the adapter of the direct read (spec.md §4.4), of its conversion to Markdown and of the passages of a page.
// ABOUTME: No test reaches a network: each client, each resolver and each parser is a double of the test, and the pages are synthetic.
import { Worker } from 'node:worker_threads';
import { describe, expect, test } from 'bun:test';
import {
  InMemoryProviderAttemptLedger,
  PAGE_MAX_BYTES,
  PAGE_READ_MS,
  PDF_MAX_BYTES,
  ProviderError,
  canonicalizeUrl,
  contentHashOf,
  createDirectPageReader,
  createSourceSnapshot,
  isNamedPage,
  sourceIdOf,
  type CallContext,
  type PageRequest,
  type PageTransport,
  type ProviderError as ProviderErrorType,
} from '../src/providers/index';
import { PAGE_CONTENT_CHARS, markdownOf, readableMarkdown } from '../src/providers/direct/markdown';
import { pdfOf } from '../src/providers/direct/pdf';
import { ParsePool } from '../src/providers/direct/parse-pool';
import { NO_ACCESS, NO_RULES, pathOfLink, permits, robotsRulesOf } from '../src/providers/direct/robots';
import { PAGE_PASSAGES, searchTermsOf, selectPassages } from '../src/research/evidence/index';
import { PASSAGE_TEXT_CHARS } from '../src/research/evidence/ledger';
import { pdfDocument } from './support/pdf';

const RUN_ID = 'run_direct_test';
const PAGE_URL = 'https://news.example.org/stories/quarter';
const PDF_URL = 'https://news.example.org/files/requirements.pdf';
const ROBOTS_URL = 'https://news.example.org/robots.txt';
const PAGE_TITLE = 'Quarterly revenue rises 62% to $57 billion';
const PUBLIC_ADDRESS = '93.184.216.34';
// A paragraph that states enough for a page. Each paragraph has a different number, so that a passage quotes one.
const paragraphs = (count: number): string => Array.from({ length: count }, (_, index) => `<p>Paragraph ${index + 1} of the page. The revenue was $1${index} million in the quarter and the margin was 3${index}.5% of it.</p>`).join('');
const pageOf = (title: string, body: string = paragraphs(8), head: string = ''): string =>
  `<html lang="en"><head><title>${title}</title>${head}</head><body><nav><a href="/">Home</a><a href="/about">About</a></nav><article><h1>${title}</h1>${body}</article><footer>Copyright 2026</footer><script>window.tracking = 1;</script></body></html>`;
const HTML = pageOf(PAGE_TITLE, paragraphs(8), '<meta property="article:published_time" content="2026-11-19">');
const NOW_MS = Date.UTC(2026, 11, 10, 9, 0);
const NOW_TEXT = '2026-12-10T09:00:00.000Z';

function context(overrides: Partial<CallContext> = {}): CallContext {
  return { runId: RUN_ID, taskId: 'task_1', traceId: 'trace_1', deadlineMs: Date.now() + 60_000, reservationId: 'reservation_1', signal: new AbortController().signal, ...overrides };
}

/** A file of robots that permits each page. */
const RULES = (text: string = 'User-agent: *\nAllow: /'): Response => new Response(text, { headers: { 'content-type': 'text/plain' } });

/**
 * A client that answers the requests of a page with the function of the test. `index` is the number of the requests
 * of pages before this one. `seen` keeps each request and `pages` keeps the requests of the pages only. A request of a
 * file of robots gets the answer `robots`: by default, a file that permits each page.
 */
function clientOf(
  answer: (url: string, init: RequestInit, index: number) => Response | Promise<Response>,
  robots: (url: string) => Response | Promise<Response> = () => RULES(),
): { fetch: PageTransport; seen: { url: string; init: RequestInit }[]; pages: { url: string; init: RequestInit }[] } {
  const seen: { url: string; init: RequestInit }[] = [];
  const pages: { url: string; init: RequestInit }[] = [];
  const fetch: PageTransport = async (url, init) => {
    seen.push({ url, init });
    if (new URL(url).pathname === '/robots.txt') return robots(url);
    pages.push({ url, init });
    return answer(url, init, pages.length - 1);
  };
  return { fetch, seen, pages };
}

const html = (body = HTML, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const publicLookup = (): { lookup: (hostname: string) => Promise<readonly string[]>; hosts: string[] } => {
  const hosts: string[] = [];
  return { hosts, lookup: async (hostname) => { hosts.push(hostname); return [PUBLIC_ADDRESS]; } };
};
const parsed = (content: string, title: string = PAGE_TITLE) => ({ content, title });
/** The request of the read of a document of PDF: the title that the search gave, and no text of a research. */
const PDF_REQUEST: PageRequest = { title: 'The title that the search gave', texts: [] };
/** A line of a page of PDF that fills the measure of the page. */
const pdfLine = (name: string, index: number): string => `${name} line ${index + 1} states that the board of the company must have a majority of directors with no material relationship.`;
/** A paragraph of a page of PDF: `count` lines that fill the measure of the page, then a short last line. */
const pdfParagraph = (name: string, count: number): string[] => [...Array.from({ length: count }, (_, index) => pdfLine(name, index)), `${name} paragraph ends here.`];

async function errorOf(call: () => Promise<unknown>): Promise<ProviderErrorType> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof ProviderError)) throw new Error(`The adapter threw ${String(error)} and not a ProviderError.`, { cause: error });
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

describe('the Markdown of a page', () => {
  test('the page gives the Markdown of its main content, with its title and its date of publication', async () => {
    const page = await markdownOf(HTML, PAGE_URL);
    expect(page?.title).toBe(PAGE_TITLE);
    expect(page?.publishedAt).toBe('2026-11-19T00:00:00.000Z');
    // The navigation, the footer and the script are out. The heading that states the title of the page is out too.
    expect(page?.content).toBe(
      Array.from({ length: 8 }, (_, index) => `Paragraph ${index + 1} of the page. The revenue was $1${index} million in the quarter and the margin was 3${index}.5% of it.`).join('\n\n'),
    );
    for (const out of ['Home', 'About', 'Copyright', 'window.tracking', 'Quarterly revenue rises']) expect(page?.content).not.toContain(out);
  });

  test('the conversion runs no script of the page: a script of the page, a function of an event and an image that fails make no change', async () => {
    // Each one sets a name of the process of the test when a parser runs it.
    const names = ['__pageScriptRan', '__pageHandlerRan', '__pageImageRan'];
    const page = pageOf(PAGE_TITLE, paragraphs(8), `<script>globalThis.${names[0]} = true;</script>`)
      .replace('<body>', `<body onload="globalThis.${names[1]} = true">`)
      .replace('</body>', `<img src="no-such-image:" onerror="globalThis.${names[2]} = true"></body>`);
    expect((await markdownOf(page, PAGE_URL))?.title).toBe(PAGE_TITLE);
    for (const name of names) expect((globalThis as Record<string, unknown>)[name]).toBeUndefined();
  });

  test('a page without a document, a page without its root and a page with too little content give no Markdown', async () => {
    expect(await markdownOf('', PAGE_URL)).toBeUndefined();
    expect(await markdownOf('Forbidden', PAGE_URL)).toBeUndefined();
    // A page without a root: a body of JSON that a server sent with the type of HTML.
    expect(await markdownOf('{"error": "no page"}', PAGE_URL)).toBeUndefined();
    // A shell that scripts fill, and a page after a payment, have less content than the least content of a page.
    const shell = await markdownOf(pageOf('A shell', '<p>Enable JavaScript to read this page.</p>'), PAGE_URL);
    expect(shell).toBeUndefined();
  });

  test('a page longer than its limit keeps its start, and a text that the store cannot keep becomes storable', async () => {
    const long = await markdownOf(pageOf('A long page', paragraphs(900)), PAGE_URL);
    expect(long).toBeDefined();
    expect(Array.from(long!.content)).toHaveLength(PAGE_CONTENT_CHARS);
    // A lone surrogate in the title and in the content becomes U+FFFD.
    const broken = await markdownOf(pageOf('A title with a lone surrogate \ud800', paragraphs(8).replace('Paragraph 8', 'Paragraph \udfff 8')), PAGE_URL);
    expect(broken?.content.isWellFormed()).toBe(true);
    expect(broken?.title.isWellFormed()).toBe(true);
    expect(broken?.content).toContain('� 8 of the page');
  });

  test('the Markdown for a model has the text of its links, the rows of its HTML tables and no formula', () => {
    const markdown = [
      'A [link to a page](https://example.org/a_(b) "with a title") and [a link [with a bracket]](https://example.org/c) and [a link in angles](<https://example.org/a b>).',
      '![an image](https://example.org/i.png) and [![in a link](https://example.org/t.jpg)](https://example.org/f.jpg)[^1].',
      'A version [\\[v1\\]](https://example.org/v1) and [a note \\[draft\\] of a version](https://example.org/draft) and CO<sub>2</sub> in 10 km<sup>2</sup>. A line<br>ends here.',
      '<table><tr><th>Year</th><th colspan="2">Revenue</th></tr><tr><td>2026</td><td>$1.2&nbsp;billion &amp; up 5%</td><td>—</td></tr></table>',
      'A formula: <math><mi>a</mi><mo>≠</mo><mn>0</mn></math> and a player: <video controls=""><source src="a.mp4"></video> and a code span `--output <file>`.',
      'A note[^2] and its definition.',
      '[^2]: The source of the note.',
      '[View original](https://example.org/card) and [\[see also\]](https://example.org/other).',
      'A character &#91;4&#93; and CO&#8322; and an escaped star data-\\* and a bracket \\[sic\\].',
      '[a link without a close](https://example.org',
    ].join('\n\n');
    expect(readableMarkdown(markdown)).toBe(
      [
        'A link to a page and a link [with a bracket] and a link in angles.',
        ' and .',
        'A version  and a note [draft] of a version and CO2 in 10 km2. A line\nends here.',
        'Year | Revenue\n2026 | $1.2 billion & up 5% | —',
        'A formula:  and a player:  and a code span `--output <file>`.',
        'A note and its definition.',
        'The source of the note.',
        ' and .',
        'A character [4] and CO₂ and an escaped star data-* and a bracket [sic].',
        '[a link without a close](https://example.org',
      ].join('\n\n'),
    );
  });

  test('the title of a page tells whether the read found the page that the search named', () => {
    expect(isNamedPage('Quarterly revenue rises 62% to $57 billion', 'Quarterly revenue rises 62% to $57 billion - Example News')).toBe(true);
    expect(isNamedPage('Acme earnings Q3 2026', 'ACME Announces Financial Results for Third Quarter Fiscal 2026')).toBe(true);
    expect(isNamedPage('2026', 'Fiscal 2026 results')).toBe(true);
    // A notice that refuses the client, a page of consent and the first page of a site are other pages.
    expect(isNamedPage('EDGAR Search Results', 'Your Request Originates from an Undeclared Automated Tool')).toBe(false);
    expect(isNamedPage('Acme shares fall on new export rules | Reuters', 'Reuters | Breaking News, Business, Financial and Economic News, World News and Video')).toBe(false);
    expect(isNamedPage('Quarterly revenue rises 62% to $57 billion', 'Just a moment...')).toBe(false);
    expect(isNamedPage('2026', 'Anything')).toBe(false);
    // A title without a word agrees with each title.
    expect(isNamedPage('', 'Anything')).toBe(true);
    expect(isNamedPage('Anything', '!')).toBe(true);
  });
});

describe('the passages of a page', () => {
  // A part of the page that states no term of the research. It fills almost one window.
  const history = (index: number): string => `Section ${index}\n${'This part of the page describes the history of the company and its products. '.repeat(12)}`;
  const head = '# The Company\n\nThe Company makes chips for data centers. Its revenue was $57.0 billion in the quarter, up 62% from a year ago.';
  const valuation = '## Valuation\n\nThe shares sell at 40 times earnings. Analysts set a price target of $250 for the next quarter, up 30% from the price of today.';
  const outlook = '## Outlook\n\nThe company expects revenue of $65.0 billion in the next quarter, plus or minus 2%.';
  const content = [head, history(1), valuation, history(2), history(3), outlook, history(4)].join('\n\n');

  test('the terms of the research are the words of its texts without the words that state no subject', () => {
    const terms = searchTermsOf(['In what timeframe should a holder invest in a stock?', 'Assess the valuation of ACME', 'ACME P/E ratio estimates 2026']);
    const finds = (words: readonly string[]): string[] => words.filter((word) => terms.some((term) => term.test(word)));
    // A term finds its word and its plural. A word of two letters and a stop word give no term.
    expect(finds(['acme', 'stock', 'timeframe', 'timeframes', 'valuation', 'ratio', 'estimate', 'estimates', 'invest', 'should', 'what', '2026'])).toEqual([
      'acme', 'stock', 'timeframe', 'timeframes', 'valuation', 'ratio', 'estimate', 'estimates', 'invest',
    ]);
    // A term finds its word only: `ratio` is not in `irrational`, and `stock` is not in `stockholm`.
    expect(finds(['irrational', 'stockholm', 'upgrade', 'acmecorp'])).toEqual([]);
  });

  test('the passages are the start of the page and the parts that state the most terms, in their order in the page', () => {
    const passages = selectPassages(content, searchTermsOf(['ACME valuation price target', 'revenue of the next quarter']));
    expect(passages).toEqual([head, valuation, outlook]);
    // Each passage is a part of the content, with at most the limit of a passage.
    for (const passage of passages) {
      expect(content).toContain(passage);
      expect(Array.from(passage).length).toBeLessThanOrEqual(PASSAGE_TEXT_CHARS);
    }
    expect(passages).toHaveLength(PAGE_PASSAGES);
  });

  test('a page with fewer parts than the count gives each part, and a long table gives consecutive parts of its rows', () => {
    expect(selectPassages('One part.', [])).toEqual(['One part.']);
    // A heading stays with the text that it names: the parts that are one after the other make one window.
    expect(selectPassages('A.\n\nB.\n\nC.', [], 3)).toEqual(['A.\n\nB.\n\nC.']);
    expect(selectPassages('# Title\n\n## Part one\n\nText of part one.', [], 3)).toEqual(['# Title\n\n## Part one\n\nText of part one.']);
    // A heading that ends the page names no text. It is no passage.
    expect(selectPassages('Text.\n\n## Sources', [])).toEqual(['Text.']);
    const row = (index: number): string => `2026-${String(index + 1).padStart(2, '0')} | $1,000 | 51,000 | 73.4% | ${'x'.repeat(40)}`;
    const table = Array.from({ length: 60 }, (_, index) => row(index)).join('\n');
    const content = `## Results\n\n${table}`;
    const passages = selectPassages(content, [], 3);
    // The heading stays with the start of its table. Each part ends where a row ends, and no part is longer than the limit.
    expect(passages.map((passage) => passage.split('\n').length)).toEqual([14, 13, 13]);
    for (const passage of passages) {
      expect(Array.from(passage).length).toBeLessThanOrEqual(PASSAGE_TEXT_CHARS);
      expect(passage.endsWith('| ' + 'x'.repeat(40))).toBe(true);
      expect(content).toContain(passage);
    }
    // The 3 passages are a start of the table. The page has 5 parts, so 2 parts stay out.
    const kept = passages.join('\n');
    expect(content.startsWith(kept)).toBe(true);
    expect(content.slice(kept.length)).toBe(`\n${Array.from({ length: 22 }, (_, index) => row(38 + index)).join('\n')}`);
  });

  test('a part longer than the limit is cut where a word ends, and it never splits a character of two units', () => {
    const words = selectPassages('word '.repeat(240), []);
    expect(words).toHaveLength(2);
    expect(words[0]).toBe('word '.repeat(199) + 'word');
    expect(words[1]).toBe('word '.repeat(39) + 'word');
    expect(words.map((passage) => Array.from(passage).length)).toEqual([999, 199]);
    // The limit falls inside a run of characters of two units: the cut is after a full character.
    const rockets = selectPassages('a'.repeat(991) + '🚀'.repeat(50) + ' end', []);
    expect(rockets).toEqual(['a'.repeat(991) + '🚀'.repeat(9), '🚀'.repeat(41) + ' end']);
    for (const passage of [...words, ...rockets]) {
      expect(Array.from(passage).length).toBeLessThanOrEqual(PASSAGE_TEXT_CHARS);
      expect(passage.isWellFormed()).toBe(true);
    }
  });
});

describe('the text of a document of PDF', () => {
  const request = (texts: readonly string[] = []): PageRequest => ({ ...PDF_REQUEST, texts });
  /** The numbers of the pages that the content of a document keeps. */
  const pagesOf = (content: string): number[] => [...content.matchAll(/^## Page (\d+)$/gm)].map((match) => Number(match[1]));

  test('a document gives the text of its pages, and the lines of a paragraph make one part', async () => {
    const bytes = pdfDocument({
      title: 'The title in the metadata of the document',
      pages: [['Requirements for Public Company Boards', ...pdfParagraph('First', 5)], [...pdfParagraph('Second', 4)]],
    });
    const size = bytes.byteLength;

    const page = await pdfOf(bytes, request(['requirements of the board']));

    // The reader keeps the caller buffer intact, keeps the title that the search gave, and puts a heading on each page.
    expect(bytes.byteLength).toBe(size);
    expect(page?.title).toBe(PDF_REQUEST.title);
    expect(page?.content).toBe(
      ['## Page 1', `Requirements for Public Company Boards ${pdfParagraph('First', 5).join(' ')}`, '## Page 2', pdfParagraph('Second', 4).join(' ')].join('\n\n'),
    );
    // Each page gives one window of the text, so the passages are the two pages with their headings.
    const passages = selectPassages(page?.content ?? '', searchTermsOf(['requirements of the board']));
    expect(passages).toHaveLength(2);
    expect(passages[0]?.startsWith('## Page 1\n\n')).toBe(true);
    expect(passages[1]?.startsWith('## Page 2\n\n')).toBe(true);
    for (const passage of passages) expect(page?.content).toContain(passage);
  });

  test('a document of one page has no heading of a page, and a word that the end of a line divides stays one word', async () => {
    const divided = Array.from({ length: 4 }, (_, index) => pdfLine('tion between the parts of a company', index));
    const page = await pdfOf(pdfDocument({ pages: [['The competi-', ...divided, 'A short end.']] }), request());
    expect(page?.content).toBe(`The competi-${divided.join(' ')} A short end.`);
    expect(page?.content).not.toContain('## Page');
  });

  test('the header and the footer that occur on each page of a long document stay out, and a table of contents stays out', async () => {
    const names = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
    const pages = names.map((name, index) => [
      'Board requirements',
      ...pdfParagraph(name, 3),
      `Page ${index + 1} of 6`,
      String(index + 1),
    ]);
    pages[1] = ['Table of Contents', 'INTRODUCTION ....................................................... 1', 'THE ROLE OF DIRECTORS ................................................ 2', 'THE AUDIT COMMITTEE ……………………………………… 7'];

    const page = await pdfOf(pdfDocument({ pages }), request());

    // The five pages with text give their paragraph, with no header, no footer and no number of page. The page of the
    // table of contents has no text that a reader can use, so the content does not keep it.
    expect(pagesOf(page?.content ?? '')).toEqual([1, 3, 4, 5, 6]);
    expect(page?.content).toContain(`## Page 3\n\n${pdfParagraph('Gamma', 3).join(' ')}`);
    expect(page?.content).not.toMatch(/Board requirements|of 6|INTRODUCTION|\.{5,}|…{3,}|Table of Contents/);
    // A number of four digits is no number of page: it stays.
    expect(await pdfOf(pdfDocument({ pages: [['2026', ...pdfParagraph('Year', 3)], pdfParagraph('Next', 3)] }), request())).toMatchObject({
      content: `## Page 1\n\n2026 ${pdfParagraph('Year', 3).join(' ')}\n\n## Page 2\n\n${pdfParagraph('Next', 3).join(' ')}`,
    });
  });

  test('a long document keeps its start and the pages that state the most terms of the research, in the order of the document and within the limit of the content', async () => {
    // Sixty pages of 1,500 code points each: more text than a capture keeps. Each page has a distinct letter tag so no
    // body line repeats across pages, and each page states `company`. Two pages state `margin` and `dividend` also.
    const pages = Array.from({ length: 60 }, (_, index) => {
      const name = `${String.fromCharCode(65 + Math.floor(index / 26))}${String.fromCharCode(65 + (index % 26))}`;
      return index === 29 || index === 44 ? [pdfLine(`${name} margin dividend`, 0), pdfLine(`${name} margin dividend`, 1), ...pdfParagraph(name, 10)] : pdfParagraph(name, 12);
    });

    const page = await pdfOf(pdfDocument({ pages }), request(['the margin and the dividend of the company']));

    const kept = pagesOf(page?.content ?? '');
    // The start and the two pages with the most terms are in the content. The pages with one term fill the rest of the
    // room in the order of the document, so the last pages stay out.
    expect(kept).toEqual(expect.arrayContaining([1, 30, 45]));
    expect(kept.length).toBeLessThan(60);
    expect(kept.length).toBeGreaterThan(20);
    expect(kept).toEqual(kept.slice().sort((first, second) => first - second));
    expect(Array.from(page?.content ?? '').length).toBeLessThanOrEqual(PAGE_CONTENT_CHARS);
  });

  test('a document with no text that a reader can use gives no text', async () => {
    // A page that an image fills, a file that is not a document of PDF, and a text that is shorter than a page.
    expect(await pdfOf(pdfDocument({ pages: [[]] }), request())).toBeUndefined();
    expect(await pdfOf(new TextEncoder().encode('<html><body>A page of HTML.</body></html>'), request())).toBeUndefined();
    expect(await pdfOf(pdfDocument({ pages: [['Only a few words.']] }), request())).toBeUndefined();
    // A cover with no text before the pages with text stays out of the content.
    const cover = await pdfOf(pdfDocument({ pages: [[], pdfParagraph('Start', 3), pdfParagraph('Next', 3)] }), request());
    expect(pagesOf(cover?.content ?? '')).toEqual([2, 3]);
  });
});

describe('the rules of robots of a host', () => {
  // The example of RFC 9309, §5.1. The line ends are CRLF, as a host states them, and the last group is empty.
  const FILE = [
    'User-Agent: *',
    'Disallow: *.gif$',
    'Disallow: /example/',
    'Allow: /publications/',
    '',
    'User-Agent: foobot',
    'Disallow:/',
    'Allow:/example/page.html',
    'Allow:/example/allowed.gif',
    '',
    'User-Agent: barbot',
    'User-Agent: bazbot',
    'Disallow: /example/page.html',
    '',
    'User-Agent: quxbot',
  ].join('\r\n');
  /** For each path of a page of `example.org`, whether the rules of `text` permit its read to `token`. */
  const permitsAll = (text: string, token: string, paths: readonly string[]): boolean[] => {
    const rules = robotsRulesOf(text, token);
    return paths.map((path) => permits(rules, pathOfLink(new URL(path, 'https://example.org'))));
  };

  test('the rules that apply are those of the groups that name the client, or else those of the groups of `*`', () => {
    // foobot reads two pages only. The name of a group is a part of the name of the client, in capital or small letters.
    expect(permitsAll(FILE, 'foobot', ['/', '/example/page.html', '/example/allowed.gif', '/example/page/other.html'])).toEqual([false, true, true, false]);
    expect(permitsAll(FILE, 'FOOBOT-DEV', ['/example/page.html', '/example/page/other.html'])).toEqual([true, false]);
    // barbot and bazbot share one group. They do not read one page.
    expect(permitsAll(FILE, 'barbot', ['/example/page.html', '/example/page/other.html', '/publications/x'])).toEqual([false, true, true]);
    expect(permitsAll(FILE, 'bazbot', ['/example/page.html', '/example/page/other.html'])).toEqual([false, true]);
    // quxbot has a group without rules: it reads each page.
    expect(robotsRulesOf(FILE, 'quxbot')).toEqual({ access: [], delayMs: 0 });
    // A client without a group follows `*`: it reads no page of an image of GIF and no page below /example/.
    expect(permitsAll(FILE, 'ExampleBot', ['/publications/x', '/example/page.html', '/docs/a.gif', '/docs/agif', '/other'])).toEqual([true, false, false, true, true]);
  });

  test('the groups that name one client make one group', () => {
    const split = ['User-agent: foobot', 'Disallow: /foo', 'User-agent: foobot', 'Disallow: /bar', '', 'User-agent: foobot', 'Disallow: /baz'].join('\n');
    expect(permitsAll(split, 'foobot', ['/foo/a', '/bar/a', '/baz/a', '/qux'])).toEqual([false, false, false, true]);
  });

  test('a comment, a rule before the first group and a line that is no rule change no rule', () => {
    const text = [
      'Disallow: /before',
      '# A comment on a line of its own.',
      'User-agent: *   # The group of a client without a group.',
      '',
      'Sitemap: https://example.org/sitemap.xml',
      'DISALLOW: /private # A comment after a rule.',
      'Disallow:',
      'this line is no rule',
      'Allow: /private/open',
    ].join('\n');
    // A rule before the first group applies to no client, and a rule without a pattern states no rule.
    expect(permitsAll(text, 'ExampleBot', ['/before', '/private/a', '/private/open/a', '/other'])).toEqual([true, false, true, true]);
    // A file that states no rule, and a client that no group names, permit each page.
    expect(permitsAll('', 'ExampleBot', ['/a'])).toEqual([true]);
    expect(permitsAll('User-agent: other\nDisallow: /', 'ExampleBot', ['/a'])).toEqual([true]);
  });

  test('the rule with the longest pattern decides, and a rule of the same length that permits the page decides', () => {
    // The example of RFC 9309, §5.2.
    const longest = ['User-agent: foobot', 'Allow: /example/page/', 'Disallow: /example/page/disallowed.gif'].join('\n');
    expect(permitsAll(longest, 'foobot', ['/example/page/disallowed.gif', '/example/page/allowed.gif'])).toEqual([false, true]);
    const sameLength = ['User-agent: *', 'Disallow: /same', 'Allow: /same'].join('\n');
    expect(permitsAll(sameLength, 'foobot', ['/same/page'])).toEqual([true]);
  });

  test('a pattern finds `*` and `$`, and it makes a difference between capital and small letters', () => {
    const text = ['User-agent: *', 'Disallow: /*.gif$', 'Disallow: /Search', 'Disallow: /private/*/hidden', 'Disallow: /a*c'].join('\n');
    expect(
      permitsAll(text, 'bot', ['/docs/a.gif', '/docs/a.gif?download=1', '/docs/agif', '/search/x', '/Search/x', '/private/a/b/hidden/x', '/private/hidden/x', '/abc', '/ac', '/a/c', '/ab', '/b/ac']),
    ).toEqual([false, true, true, true, false, false, true, false, false, false, true, true]);
    // The part of a link that the rules match is its path and its query. The fragment goes to no host.
    expect(pathOfLink(new URL('https://example.org/docs/a.gif?download=1#top'))).toBe('/docs/a.gif?download=1');
  });

  test('a pattern and a path compare in one form: a character outside ASCII and a percent-encoded byte', () => {
    const text = ['User-agent: *', 'Disallow: /privé/', 'Disallow: /a%2fb/', 'Disallow: /docs/'].join('\n');
    expect(permitsAll(text, 'bot', ['/priv%C3%A9/a', '/privé/a', '/a%2Fb/a', '/d%6fcs/a%20b', '/private/a', '/other'])).toEqual([false, false, false, false, true, true]);
  });

  test('the time between two requests is the longest time that the applicable groups state', () => {
    const text = ['User-agent: *', 'Crawl-delay: 15', 'User-agent: sprinter', 'Crawl-delay: 2', 'User-agent: other', 'Crawl-delay: 90', 'User-agent: *', 'Crawl-delay: none'].join('\n');
    // The groups of `*` do not apply to a client that has a group of its own.
    expect(robotsRulesOf(text, 'deep-sprinter').delayMs).toBe(2_000);
    expect(robotsRulesOf(text, 'ExampleBot').delayMs).toBe(15_000);
    expect(robotsRulesOf('User-agent: *\nDisallow: /\nCrawl-delay: -3', 'bot').delayMs).toBe(0);
  });

  test('a host that states no rule permits each page, and a host whose file the adapter cannot read permits none', () => {
    expect(permits(NO_RULES, '/any/page')).toBe(true);
    expect(permits(NO_ACCESS, '/')).toBe(false);
    expect(permits(NO_ACCESS, '/robots.txt')).toBe(false);
  });
});

describe('the pool of parse threads', () => {
  const stories = (count: number): string[] => Array.from({ length: count }, (_, index) => pageOf(`Story ${index + 1}`, paragraphs(5 + index)));
  /** The next `count` answers of a thread, or an error after 20 seconds. */
  const answersOf = (worker: Worker, count: number): Promise<{ id: number; page?: unknown; error?: string }[]> =>
    new Promise((resolve, reject) => {
      const answers: { id: number; page?: unknown; error?: string }[] = [];
      const timer = setTimeout(() => reject(new Error('The thread gave no answer in 20 seconds.')), 20_000);
      worker.on('message', (message: { id: number; page?: unknown; error?: string }) => {
        answers.push(message);
        if (answers.length === count) {
          clearTimeout(timer);
          resolve(answers);
        }
      });
    });

  test('the pool parses pages in its threads and gives the Markdown of the page', async () => {
    const pool = new ParsePool(2);
    const pages = stories(6);
    const parsedPages = await Promise.all(pages.map((page) => pool.parse(page, PAGE_URL)));
    const local = await Promise.all(pages.map((page) => markdownOf(page, PAGE_URL)));
    expect(parsedPages).toEqual(local);
    expect(parsedPages.map((page) => page?.title)).toEqual(['Story 1', 'Story 2', 'Story 3', 'Story 4', 'Story 5', 'Story 6']);
    // A page without content gives `undefined`.
    expect(await pool.parse('', PAGE_URL)).toBeUndefined();
    await pool.close();
    // A closed pool parses no page.
    await expect(pool.parse(HTML, PAGE_URL)).rejects.toThrow('closed');
  }, 30_000);

  test('the pool reads documents of PDF in its threads, and a document without text gives `undefined`', async () => {
    const pool = new ParsePool(2);
    const documents = [
      pdfDocument({ title: 'The title in the metadata of the document', pages: [pdfParagraph('First', 3), pdfParagraph('Second', 3)] }),
      pdfDocument({ pages: [pdfParagraph('Third', 5)] }),
    ];
    const read = await Promise.all(documents.map((bytes) => pool.pdf(bytes, PDF_REQUEST)));
    expect(read).toEqual(await Promise.all(documents.map((bytes) => pdfOf(bytes, PDF_REQUEST))));
    expect(read.map((page) => page?.title)).toEqual([PDF_REQUEST.title, PDF_REQUEST.title]);
    expect(read[0]?.content).toContain('## Page 2');
    // A document without text gives `undefined`.
    expect(await pool.pdf(pdfDocument({ pages: [[]] }), PDF_REQUEST)).toBeUndefined();
    await pool.close();
    // A closed pool reads no document.
    await expect(pool.pdf(documents[0]!, PDF_REQUEST)).rejects.toThrow('closed');
  }, 30_000);

  test('a thread answers a page that it cannot parse with the message of the error, and the thread stays', async () => {
    const worker = new Worker(new URL('../src/providers/direct/parse-worker.ts', import.meta.url));
    // A page that is not a string makes the parse fail. The next message is a page.
    worker.postMessage({ id: 7, html: { not: 'a page' }, url: PAGE_URL });
    worker.postMessage({ id: 8, html: HTML, url: PAGE_URL });
    const answers = await answersOf(worker, 2);
    expect(answers[0]).toMatchObject({ id: 7, error: expect.stringContaining('is not a function') });
    expect(answers[1]).toMatchObject({ id: 8, page: { title: PAGE_TITLE } });
    await worker.terminate();
  }, 30_000);

  test('the signal of a parse that waits ends that parse, and the parse that runs ends well', async () => {
    const pool = new ParsePool(1);
    const first = pool.parse(pageOf('Story 1', paragraphs(400)), PAGE_URL);
    const stop = new AbortController();
    const waiting = pool.parse(pageOf('Story 2', paragraphs(400)), PAGE_URL, stop.signal);
    stop.abort(new Error('The read ended at its limit.'));
    await expect(waiting).rejects.toThrow('The read ended at its limit.');
    expect((await first)?.title).toBe('Story 1');
    expect((await pool.parse(HTML, PAGE_URL))?.title).toBe(PAGE_TITLE);
    await pool.close();
  }, 30_000);

  test('the signal of a parse that holds a thread ends that thread, and a thread takes its place', async () => {
    const pool = new ParsePool(1);
    const stop = new AbortController();
    // A page with a deep nesting: its parse holds its thread for minutes.
    const stuck = pool.parse(`<html><body>${'<div>'.repeat(20_000)}<p>Text</p>${'</div>'.repeat(20_000)}</body></html>`, PAGE_URL, stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    stop.abort(new Error('The read ended at its limit.'));
    await expect(stuck).rejects.toThrow('The read ended at its limit.');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await pool.parse(HTML, PAGE_URL))?.title).toBe(PAGE_TITLE);
    await pool.close();
  }, 30_000);
});

describe('the adapter of the direct read', () => {
  test('the adapter reads a public page of HTML, and the ledger records one attempt with no charge', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const network = clientOf(() => html());
    const resolver = publicLookup();
    const parser = { calls: [] as { html: string; url: string }[] };
    const reader = createDirectPageReader({
      ledger,
      now: () => NOW_MS,
      fetch: network.fetch,
      lookup: resolver.lookup,
      parse: async (html, url) => { parser.calls.push({ html, url }); return parsed(`${html.length} code units of Markdown`); },
    });

    const capture = await reader.read(PAGE_URL, context());

    expect(capture?.content).toBe(`${HTML.length} code units of Markdown`);
    expect(capture?.snapshot).toEqual({
      id: sourceIdOf(canonicalizeUrl(PAGE_URL), 'full_content', contentHashOf(capture!.content)),
      runId: RUN_ID,
      url: PAGE_URL,
      canonicalUrl: canonicalizeUrl(PAGE_URL),
      title: PAGE_TITLE,
      retrievedAt: NOW_TEXT,
      provider: 'direct',
      captureType: 'full_content',
      contentHash: contentHashOf(capture!.content),
      contentRef: `direct/${capture?.snapshot.id}`,
    });
    expect(capture?.snapshot.publishedAt).toBeUndefined();
    expect(parser.calls).toEqual([{ html: HTML, url: PAGE_URL }]);
    expect(resolver.hosts).toEqual(['news.example.org', 'news.example.org']);
    // The adapter reads the rules of robots of the host before the page. Then it makes one request to the page, and
    // it follows the redirects that it checks.
    expect(network.seen.map((request) => request.url)).toEqual(['https://news.example.org/robots.txt', PAGE_URL]);
    expect(network.pages).toHaveLength(1);
    expect(network.pages[0]?.init.redirect).toBe('manual');
    expect(network.pages[0]?.init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(network.pages[0]?.init.headers);
    expect(headers.get('user-agent')).toBe('Mozilla/5.0 (compatible; deep-sprinter/0.1)');
    expect(headers.get('authorization')).toBeNull();
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([
      { provider: 'direct', operation: 'extract', status: 'succeeded', reservation: { costMicroUsd: 0, requests: 1 }, charge: { kind: 'estimated', costMicroUsd: 0 }, timeoutMs: PAGE_READ_MS },
    ]);
  });

  test('the adapter follows a redirect to another public page, and the capture names the page at the end', async () => {
    const network = clientOf((_url, _init, index) => (index === 0 ? new Response('moved', { status: 302, headers: { location: 'https://www.example.org/stories/quarter-2026' } }) : html()));
    const reader = createDirectPageReader({ fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async (_html, url) => parsed('The page.', new URL(url).host) });
    const capture = await reader.read(PAGE_URL, context());
    expect(capture?.snapshot.url).toBe('https://www.example.org/stories/quarter-2026');
    expect(capture?.snapshot.title).toBe('www.example.org');
    // The adapter reads the rules of robots of each host of the way of the page.
    expect(network.seen.map((request) => request.url)).toEqual([
      'https://news.example.org/robots.txt',
      PAGE_URL,
      'https://www.example.org/robots.txt',
      'https://www.example.org/stories/quarter-2026',
    ]);
    // A redirect that leads to too many pages ends the read.
    const loop = clientOf(() => new Response('moved', { status: 301, headers: { location: PAGE_URL } }));
    expect(await createDirectPageReader({ fetch: loop.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('x') }).read(PAGE_URL, context())).toBeUndefined();
    expect(loop.pages).toHaveLength(4);
  });

  test('the adapter reads a page that is not in UTF-8 in the character set of its answer', async () => {
    const latin = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
    const network = clientOf(() => new Response(latin, { headers: { 'content-type': 'text/html; charset=iso-8859-1' } }));
    const seen: string[] = [];
    const reader = createDirectPageReader({ fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async (html) => { seen.push(html); return parsed('The page.'); } });
    expect(await reader.read(PAGE_URL, context())).toBeDefined();
    // A character set that the runtime does not know reads as UTF-8: a byte that is not UTF-8 becomes U+FFFD.
    const odd = clientOf(() => new Response(latin, { headers: { 'content-type': 'text/html; charset=no-such-charset' } }));
    await createDirectPageReader({ fetch: odd.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async (html) => { seen.push(html); return parsed('The page.'); } }).read(PAGE_URL, context());
    expect(seen).toEqual(['café', 'caf�']);
  });

  test('a link that is not a public page makes no attempt and no request', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const network = clientOf(() => html());
    const resolver = publicLookup();
    const reader = createDirectPageReader({ ledger, fetch: network.fetch, lookup: resolver.lookup, parse: async () => parsed('The page.') });
    const refused = ['http://127.0.0.1/admin', 'http://10.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://intranet/', 'http://printer.local/', 'ftp://example.org/file', 'https://user:password@example.org/', 'not a link'];
    for (const link of refused) expect(await reader.read(link, context())).toBeUndefined();
    expect(network.seen).toEqual([]);
    expect(resolver.hosts).toEqual([]);
    expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
  });

  test('a host of a public name that resolves to a private address makes no request, at each redirect', async () => {
    const network = clientOf(() => html());
    const reader = createDirectPageReader({ fetch: network.fetch, lookup: async (hostname) => (hostname === 'public.example.org' ? ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'] : ['10.0.0.5', PUBLIC_ADDRESS]), parse: async () => parsed('The page.') });
    expect(await reader.read('https://rebind.example.org/', context())).toBeUndefined();
    expect(await reader.read('https://public.example.org/', context())).toBeDefined();
    // A name that resolves to no address makes no request.
    expect(await createDirectPageReader({ fetch: network.fetch, lookup: async () => [], parse: async () => parsed('The page.') }).read('https://nowhere.example.org/', context())).toBeUndefined();
    // A public page that leads to a host of a private network ends the read before the request to that host.
    const redirect = clientOf(() => new Response('moved', { status: 302, headers: { location: 'http://internal.example.org/secret' } }));
    const resolver: string[] = [];
    const redirecting = createDirectPageReader({
      fetch: redirect.fetch,
      lookup: async (hostname) => {
        resolver.push(hostname);
        return hostname === 'public.example.org' ? [PUBLIC_ADDRESS] : ['192.168.1.1'];
      },
      parse: async () => parsed('The page.'),
    });
    expect(await redirecting.read('https://public.example.org/', context())).toBeUndefined();
    expect(redirect.seen.map((request) => request.url)).toEqual(['https://public.example.org/robots.txt', 'https://public.example.org/']);
    expect(resolver).toEqual(['public.example.org', 'public.example.org', 'internal.example.org']);
    // An address that is a literal needs no resolution.
    expect(network.pages.map((request) => request.url)).toEqual(['https://public.example.org/']);
  });

  test('the adapter keeps the rules of robots of a host for an hour, and reads of its pages that start together read them one time', async () => {
    let clock = NOW_MS;
    const network = clientOf(() => html());
    const reader = createDirectPageReader({ now: () => clock, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });
    const stories = ['one', 'two', 'three'].map((story) => `https://news.example.org/stories/${story}`);

    expect((await Promise.all(stories.map((story) => reader.read(story, context())))).every((capture) => capture !== undefined)).toBe(true);

    expect(network.seen.map((request) => request.url)).toEqual([ROBOTS_URL, ...stories]);
    // The request of the file of robots gives the name of the client, and the adapter follows the redirects that it checks.
    expect(new Headers(network.seen[0]?.init.headers).get('user-agent')).toBe('Mozilla/5.0 (compatible; deep-sprinter/0.1)');
    expect(network.seen[0]?.init.redirect).toBe('manual');
    // Before an hour ends, the adapter keeps the rules: the next read makes no request of the file. Then it reads the file again.
    clock += 3_600_000 - 1;
    await reader.read(stories[0]!, context());
    expect(network.seen).toHaveLength(5);
    clock += 1;
    await reader.read(stories[0]!, context());
    expect(network.seen.map((request) => request.url)).toEqual([ROBOTS_URL, ...stories, stories[0], ROBOTS_URL, stories[0]]);
  });

  test('a host without a file of robots permits each page. A host whose file the adapter cannot read permits none, and the adapter reads the file again after a minute', async () => {
    let clock = NOW_MS;
    /** One read of the page of the test by an adapter that got `robots` as the file of rules of the host. */
    const readWith = async (robots: () => Response | Promise<Response>): Promise<{ page: string | undefined; requests: string[]; attempts: string[] }> => {
      const ledger = new InMemoryProviderAttemptLedger();
      const network = clientOf(() => html(), robots);
      const reader = createDirectPageReader({ ledger, now: () => clock, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });
      return {
        page: (await reader.read(PAGE_URL, context()))?.content,
        requests: network.seen.map((request) => request.url),
        attempts: (await ledger.listAttempts(RUN_ID)).map((attempt) => `${attempt.status}:${attempt.error?.code ?? '-'}`),
      };
    };
    // A host that answers that it has no file of robots, or that the client cannot read that file, permits each page.
    expect(await readWith(() => new Response('none', { status: 404 }))).toEqual({ page: 'The page.', requests: [ROBOTS_URL, PAGE_URL], attempts: ['succeeded:-'] });
    expect((await readWith(() => new Response('forbidden', { status: 403 }))).page).toBe('The page.');
    // A host that fails, that limits its rate, that the adapter cannot reach or whose file is above 500 KiB permits no
    // page. The adapter makes no request of the page, and the read is an attempt that succeeded.
    const unread = [
      () => new Response('down', { status: 503 }),
      () => new Response('later', { status: 429 }),
      () => { throw new TypeError('connection refused'); },
      () => new Response('x'.repeat(600_000)),
    ];
    for (const robots of unread) expect(await readWith(robots)).toEqual({ page: undefined, requests: [ROBOTS_URL], attempts: ['succeeded:-'] });

    // After a minute, the adapter reads the file of a host that failed again.
    let down = true;
    const network = clientOf(() => html(), () => (down ? new Response('down', { status: 503 }) : RULES()));
    const reader = createDirectPageReader({ now: () => clock, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    clock += 60_000 - 1;
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    down = false;
    clock += 1;
    expect(await reader.read(PAGE_URL, context())).toBeDefined();
    expect(network.seen.map((request) => request.url)).toEqual([ROBOTS_URL, ROBOTS_URL, PAGE_URL]);
  });

  test('the rules of a host end the read of a page that they do not permit, before the request of the page', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const network = clientOf(() => html(), () => RULES('User-agent: *\nDisallow: /stories/'));
    const reader = createDirectPageReader({ ledger, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });

    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    expect(network.seen.map((request) => request.url)).toEqual([ROBOTS_URL]);
    // A page that its host does not permit is no failure of a provider: the read is an attempt that succeeded.
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ provider: 'direct', status: 'succeeded' }]);
    expect(await reader.read('https://news.example.org/other', context())).toBeDefined();
    expect(network.pages.map((request) => request.url)).toEqual(['https://news.example.org/other']);
  });

  test('the adapter follows the redirects of the file of robots, and the rules apply to the host of the page', async () => {
    const network = clientOf(() => html(), (url) =>
      url === ROBOTS_URL ? new Response('moved', { status: 301, headers: { location: 'https://www.example.org/robots.txt' } }) : RULES('User-agent: *\nDisallow: /stories/'),
    );
    const reader = createDirectPageReader({ fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    expect(await reader.read('https://news.example.org/other', context())).toBeDefined();
    expect(network.seen.map((request) => request.url)).toEqual([ROBOTS_URL, 'https://www.example.org/robots.txt', 'https://news.example.org/other']);
    // A redirect of the file that leads to a host of a private network ends the read of the rules. No page is permitted.
    const inner = clientOf(() => html(), () => new Response('moved', { status: 302, headers: { location: 'http://internal.example.org/robots.txt' } }));
    const redirecting = createDirectPageReader({ fetch: inner.fetch, lookup: async (hostname) => (hostname === 'news.example.org' ? [PUBLIC_ADDRESS] : ['192.168.1.1']), parse: async () => parsed('The page.') });
    expect(await redirecting.read(PAGE_URL, context())).toBeUndefined();
    expect(inner.seen.map((request) => request.url)).toEqual([ROBOTS_URL]);
  });

  test('a host that states the least time between two requests gets no second request before that time', async () => {
    let clock = NOW_MS;
    const network = clientOf(() => html(), () => RULES('User-agent: *\nAllow: /\nCrawl-delay: 10'));
    const reader = createDirectPageReader({ now: () => clock, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });
    const story = (name: string): string => `https://news.example.org/stories/${name}`;

    expect(await reader.read(story('one'), context())).toBeDefined();
    expect(await reader.read(story('two'), context())).toBeUndefined();
    clock += 9_999;
    expect(await reader.read(story('three'), context())).toBeUndefined();
    clock += 1;
    expect(await reader.read(story('four'), context())).toBeDefined();
    expect(network.pages.map((request) => request.url)).toEqual([story('one'), story('four')]);
  });

  test('a page that refuses the client, a page that is not HTML, a page above its limit and a page without content stay unread', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    let answer: () => Response = () => html();
    const network = clientOf(() => answer());
    const parser: { page: ReturnType<typeof parsed> | undefined } = { page: parsed('The page.') };
    const reader = createDirectPageReader({ ledger, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parser.page });

    // A status that refuses: the attempt fails with the code of the status.
    answer = () => html('Forbidden', 403);
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    answer = () => new Response('later', { status: 429 });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    answer = () => new Response('down', { status: 503 });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    // A page that is not HTML.
    answer = () => new Response('%PDF-1.7', { headers: { 'content-type': 'application/pdf' } });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    answer = () => new Response('{"data": 1}', { headers: { 'content-type': 'application/json' } });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    // A page above its limit. The read of the body stops at the limit.
    let cancelled = false;
    const big = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(PAGE_MAX_BYTES)); controller.enqueue(new Uint8Array(1)); },
      cancel() { cancelled = true; },
    });
    answer = () => new Response(big, { headers: { 'content-type': 'text/html' } });
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();
    expect(cancelled).toBe(true);
    // A page that the parser cannot turn into content.
    answer = () => html();
    parser.page = undefined;
    expect(await reader.read(PAGE_URL, context())).toBeUndefined();

    expect((await ledger.listAttempts(RUN_ID)).map((attempt) => `${attempt.status}:${attempt.error?.code ?? '-'}`)).toEqual([
      'failed:authentication_failed', 'failed:rate_limited', 'failed:provider_unavailable', 'succeeded:-', 'succeeded:-', 'succeeded:-', 'succeeded:-',
    ]);
  });

  test('a client that cannot reach the page gives an attempt that failed, and the read gives no capture', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const network = clientOf(() => { throw new TypeError('connection refused'); });
    expect(await createDirectPageReader({ ledger, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') }).read(PAGE_URL, context())).toBeUndefined();
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ provider: 'direct', status: 'failed', error: { code: 'provider_unavailable' } }]);
  });

  test('a read that needs more time than the deadline of its stage ends at that deadline', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    // A body that ends only when the signal of the call fires, as the body of a client of the runtime does.
    const network = clientOf((_url, init) => new Response(new ReadableStream<Uint8Array>({ start(controller) { init.signal?.addEventListener('abort', () => controller.error(new DOMException('The call ended.', 'AbortError')), { once: true }); } }), { headers: { 'content-type': 'text/html' } }), () => RULES());
    const started = Date.now();
    const capture = await createDirectPageReader({ ledger, fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') }).read(PAGE_URL, context({ deadlineMs: started + 60 }));
    expect(capture).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ status: 'failed', error: { code: 'timeout' } }]);
  });

  test('a read of a task that ends gives no capture, and a ledger that cannot record the read is an error', async () => {
    const stop = new AbortController();
    const controller = new AbortController();
    // The signal of the task fires after the answer of the rules of the host: the adapter makes no request of the page.
    const duringRules = clientOf(() => html(), async () => { stop.abort(); return RULES(); });
    const ended = { ...context({ signal: stop.signal }), deadlineMs: Date.now() + PAGE_READ_MS + 200 };
    expect(await createDirectPageReader({ fetch: duringRules.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') }).read(PAGE_URL, ended)).toBeUndefined();
    expect(duringRules.pages).toEqual([]);
    // The signal of the task fires after the answer of the page and before the deadline of the call.
    const network = clientOf(async () => { stop.abort(); return html(); });
    const reader = createDirectPageReader({ fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') });
    // The signal of the task fires after the answer of the page and before the deadline of the call.
    expect(await reader.read(PAGE_URL, { ...context({ signal: AbortSignal.any([controller.signal, stop.signal]) }), deadlineMs: Date.now() + PAGE_READ_MS + 200 })).toBeUndefined();

    const broken = new InMemoryProviderAttemptLedger();
    broken.startAttempt = async () => { throw new Error('The ledger is down.'); };
    const error = await errorOf(() => createDirectPageReader({ ledger: broken, fetch: clientOf(() => html()).fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('The page.') }).read(PAGE_URL, context()));
    expect(error.code).toBe('ledger_unavailable');
  });

  test('the adapter without a parser uses the pool of threads, and the attempt has the charge of a free read', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const reader = createDirectPageReader({ ledger, now: () => NOW_MS, fetch: clientOf(() => html()).fetch, lookup: async () => [PUBLIC_ADDRESS] });
    const capture = await reader.read(PAGE_URL, context());
    const local = await markdownOf(HTML, PAGE_URL);
    expect(capture?.content).toBe(local?.content);
    expect(capture?.snapshot.publishedAt).toBe('2026-11-19T00:00:00.000Z');
    const [attempt] = await ledger.listAttempts(RUN_ID);
    expect(attempt).toMatchObject({ provider: 'direct', operation: 'extract', status: 'succeeded', charge: { kind: 'estimated', costMicroUsd: 0 } });
    // The ledger keeps no answer of the read: a page can change, and a second read makes a second attempt.
    await reader.read(PAGE_URL, context());
    expect(await ledger.listAttempts(RUN_ID)).toHaveLength(2);
  }, 30_000);

  test('the adapter reads a document of PDF, and the capture keeps the title that the search gave', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    const bytes = pdfDocument({ title: 'The title in the metadata of the document', pages: [pdfParagraph('First', 3), pdfParagraph('Second', 3)] });
    const network = clientOf(() => new Response(bytes, { headers: { 'content-type': 'application/pdf' } }));
    const reads: { size: number; request: PageRequest }[] = [];
    const reader = createDirectPageReader({
      ledger,
      now: () => NOW_MS,
      fetch: network.fetch,
      lookup: async () => [PUBLIC_ADDRESS],
      readPdf: async (pdf, request) => {
        reads.push({ size: pdf.byteLength, request });
        return parsed(`${pdf.byteLength} bytes of PDF`, request.title);
      },
    });

    const capture = await reader.read(PDF_URL, context(), { title: 'The title that the search gave', texts: ['requirements of the board'] });

    expect(capture?.snapshot).toMatchObject({ url: PDF_URL, title: 'The title that the search gave', provider: 'direct', captureType: 'full_content' });
    expect(capture?.snapshot.publishedAt).toBeUndefined();
    expect(capture?.content).toBe(`${bytes.byteLength} bytes of PDF`);
    expect(reads).toEqual([{ size: bytes.byteLength, request: { title: 'The title that the search gave', texts: ['requirements of the board'] } }]);
    // The request of a page asks for a document of PDF as it asks for HTML.
    expect(new Headers(network.pages[0]?.init.headers).get('accept')).toContain('application/pdf');
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ provider: 'direct', operation: 'extract', status: 'succeeded', charge: { kind: 'estimated', costMicroUsd: 0 } }]);
  });

  test('a document of PDF can be larger than a page of HTML, and each stays unread above its limit', async () => {
    const read = async (type: string, size: number): Promise<string | undefined> => {
      const network = clientOf(() => new Response(new Uint8Array(size), { headers: { 'content-type': type } }));
      const capture = await createDirectPageReader({
        fetch: network.fetch,
        lookup: async () => [PUBLIC_ADDRESS],
        parse: async () => parsed('x', 'a page of HTML'),
        readPdf: async (bytes) => parsed('x', `a document of ${bytes.byteLength} bytes`),
      }).read(PDF_URL, context());
      return capture?.snapshot.title;
    };
    expect(await read('application/pdf', PAGE_MAX_BYTES + 1)).toBe(`a document of ${PAGE_MAX_BYTES + 1} bytes`);
    expect(await read('application/pdf', PDF_MAX_BYTES)).toBe(`a document of ${PDF_MAX_BYTES} bytes`);
    expect(await read('application/pdf', PDF_MAX_BYTES + 1)).toBeUndefined();
    expect(await read('text/html', PAGE_MAX_BYTES + 1)).toBeUndefined();
    // A content that is neither HTML nor PDF stays unread.
    expect(await read('application/zip', 1_000)).toBeUndefined();
  });

  test('the adapter without a reader of PDF uses the pool of threads', async () => {
    const bytes = pdfDocument({ pages: [pdfParagraph('First', 3), pdfParagraph('Second', 3)] });
    const pdf = (): Response => new Response(bytes, { headers: { 'content-type': 'application/pdf' } });
    const network = clientOf((_url, _init, index) => (index === 2 ? new Response('not a document of PDF', { headers: { 'content-type': 'application/pdf' } }) : pdf()));
    const reader = createDirectPageReader({ fetch: network.fetch, lookup: async () => [PUBLIC_ADDRESS], parse: async () => parsed('x') });

    const capture = await reader.read(PDF_URL, context(), PDF_REQUEST);

    expect(capture?.snapshot.title).toBe(PDF_REQUEST.title);
    expect(capture?.content).toBe((await pdfOf(bytes, PDF_REQUEST))?.content);
    // A read that states no title gives the capture the host of its link.
    expect((await reader.read(PDF_URL, context()))?.snapshot.title).toBe('news.example.org');
    // A file that states the type of a PDF and is not a document gives no page.
    expect(await reader.read(PDF_URL, context(), PDF_REQUEST)).toBeUndefined();
  }, 30_000);
});
