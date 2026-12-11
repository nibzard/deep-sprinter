// ABOUTME: Chooses the passages of a source that holds the full content of a page: its start and the parts that state the most terms of the research.
// ABOUTME: A passage has at most the number of code points that the ledger accepts for a passage, and it is a part of the captured content.
import { PASSAGE_TEXT_CHARS } from './ledger';

/** The passages that one page gives to a model. */
export const PAGE_PASSAGES = 3;

// A word of three or more letters and digits that has a letter, or an acronym in capital letters.
const WORD = /[\p{L}\p{N}]*\p{L}[\p{L}\p{N}]{2,}|[A-Z]{2,}/gu;
// A heading of Markdown, alone on its line.
const HEADING = /^#{1,6}\s/;
// A figure: an amount of money, a percentage, a multiple, a count in a large unit, or a number with groups of three
// digits, as the cell of a financial table states it.
const FIGURE = /\$\s?\d|\d+(?:[.,]\d+)*\s?(?:%|bps|billion|million|trillion|[x×](?![\w×]))|\d{1,3}(?:,\d{3})+(?!\d)/gi;
// The words that state no subject. They are in most parts of each page.
const STOP_WORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'has', 'have', 'had', 'will', 'would', 'should', 'could',
  'what', 'which', 'when', 'where', 'who', 'whom', 'why', 'how', 'its', 'their', 'they', 'them', 'than', 'then', 'into', 'not', 'but',
  'can', 'may', 'might', 'also', 'about', 'over', 'under', 'between', 'within', 'while', 'our', 'your', 'his', 'her', 'per', 'via',
  'any', 'all', 'some', 'more', 'most', 'other', 'such', 'only', 'just', 'been', 'being', 'does', 'did', 'there', 'here', 'you',
  'she', 'him', 'out', 'off', 'new', 'latest', 'current', 'recent', 'best', 'key', 'many', 'much', 'very', 'each', 'both', 'during',
  'before', 'after', 'above', 'below', 'again', 'further', 'once', 'itself', 'these', 'those', 'against', 'because', 'until', 'shall',
]);
// The weight of one figure in the score of a part, and the most figures that count.
const FIGURE_WEIGHT = 0.2;
const FIGURE_CAP = 10;
// The advantage of the start of a page: its first lines state the subject of the page.
const HEAD_BONUS = 1;
const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/** The terms of the research in the texts of its question, of its branch and of its query. Each term finds its word, also in the plural. */
export function searchTermsOf(texts: readonly string[]): RegExp[] {
  const terms = new Set<string>();
  for (const text of texts) {
    for (const word of text.match(WORD) ?? []) {
      const term = word.toLowerCase();
      if (!STOP_WORDS.has(term)) terms.add(term);
    }
  }
  // A term that ends in `s` finds its form without that `s` too, as `earnings` finds `earning`.
  return [...terms].map((term) => {
    const stem = (term.endsWith('s') ? term.slice(0, -1) : term).replace(SPECIAL, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}])${stem}s?(?![\\p{L}\\p{N}])`, 'u');
  });
}

/** `true` when each line of a block of Markdown is a heading: the block states no fact without the part that follows it. */
function isHeadings(block: string): boolean {
  return block.split('\n').every((line) => line === '' || HEADING.test(line));
}

/**
 * The pieces of one block of Markdown. A piece has at most `limit` code points. It ends where a line of the block
 * ends, or where a word ends when a line is longer than the room of its piece. The first line of a long block can be
 * a heading: the piece that holds it keeps the heading, and the text after it is cut to the room of that piece.
 */
function piecesOf(block: string, limit: number): string[] {
  const pieces: string[] = [];
  let piece: string[] = [];
  let size = 0;
  // The number of code points that one more line can have in the piece of the block.
  const roomOf = (): number => limit - size - (piece.length > 0 ? 1 : 0);
  const close = (): void => {
    const text = piece.join('\n').trim();
    if (text !== '') pieces.push(text);
    piece = [];
    size = 0;
  };
  for (let line of block.split('\n')) {
    let points = Array.from(line);
    // A long line does not fit in the little room that is left at the end of a piece. It starts the next piece.
    if (points.length > roomOf() && roomOf() < limit / 2) close();
    // A long line fills its piece up to the point where a word ends. Then it fills pieces of the full limit.
    while (points.length > roomOf()) {
      const room = roomOf();
      let end = room;
      for (let at = room - 1; at >= room / 2; at -= 1) {
        if (points[at] === ' ') {
          end = at;
          break;
        }
      }
      piece.push(points.slice(0, end).join(''));
      close();
      points = points.slice(end);
    }
    if (piece.length > 0) size += 1;
    piece.push(points.join(''));
    size += points.length;
  }
  close();
  return pieces;
}

/**
 * The content of a page in consecutive windows of at most `limit` code points. A window ends where a block of the
 * Markdown ends. A heading stays with the part that follows it. Each window is a part of the content.
 */
function windowsOf(content: string, limit: number): string[] {
  const blocks: string[] = [];
  for (const block of content.split(/\n{2,}/)) {
    const text = block.trim();
    if (text === '') continue;
    const previous = blocks[blocks.length - 1];
    // The blank line of the page stays between a heading and the part that it names.
    if (previous !== undefined && isHeadings(previous)) blocks[blocks.length - 1] = `${previous}\n\n${text}`;
    else blocks.push(text);
  }
  // A heading at the end of the page has no part that it names. It is no passage.
  if (blocks.length > 0 && isHeadings(blocks[blocks.length - 1]!)) blocks.pop();
  const windows: string[] = [];
  let group: string[] = [];
  let size = 0;
  const close = (): void => {
    if (group.length > 0) windows.push(group.join('\n\n'));
    group = [];
    size = 0;
  };
  for (const block of blocks) {
    for (const piece of piecesOf(block, limit)) {
      const pieceSize = Array.from(piece).length;
      if (size + (group.length > 0 ? 2 : 0) + pieceSize > limit) close();
      size += pieceSize + (group.length > 0 ? 2 : 0);
      group.push(piece);
    }
  }
  close();
  return windows;
}

/** How much a part of a page states the research: its terms, its figures and its place at the start of the page. */
export function scoreOf(text: string, terms: readonly RegExp[], first: boolean): number {
  const lower = text.toLowerCase();
  let score = terms.reduce((sum, term) => sum + (term.test(lower) ? 1 : 0), 0);
  score += FIGURE_WEIGHT * Math.min(lower.match(FIGURE)?.length ?? 0, FIGURE_CAP);
  return score + (first ? HEAD_BONUS : 0);
}

/**
 * The `count` passages of a page that a model reads. Each passage has at most `chars` code points and is a part of
 * `content`. The passages are the windows of the page with the best score (`scoreOf`), in their order in the page.
 * A page with fewer windows than `count` gives all its windows.
 */
export function selectPassages(content: string, terms: readonly RegExp[], count: number = PAGE_PASSAGES, chars: number = PASSAGE_TEXT_CHARS): string[] {
  const windows = windowsOf(content, chars).map((text, index) => ({ text, index, score: scoreOf(text, terms, index === 0) }));
  if (windows.length <= count) return windows.map((window) => window.text);
  return windows
    .slice()
    .sort((first, second) => second.score - first.score || first.index - second.index)
    .slice(0, count)
    .sort((first, second) => first.index - second.index)
    .map((window) => window.text);
}
