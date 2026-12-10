import type { DerivedCalculation, JudgmentSource, ResearchDossier } from '../evidence/index';
import { REPORT_HEADINGS, isNoticeSection, sectionIndex } from './artifact';
import { claimLinksByClaim } from './fallback';
import { codeBlockLines, inlineCodeSpans, outline, type Heading } from './markdown';
import type { ClaimVerdict, DraftStatement, StatementKind, UnsupportedClaim } from './types';

/**
 * The statements of a draft that cite their evidence, the passage that a statement cites, and the controlled patch of
 * the statements that the checks found unsupported or contradicted (spec.md §5.3, §7.3). The pass of `research.verify`
 * makes the judgments. This module reads the text and changes it.
 */

// The report domain reads no module of the providers. It states the limits of the input of the decision provider
// (`PROVIDER_LIMITS` of the port) that its own input needs.
/** The largest number of UTF-16 units of a statement. A longer span of the draft is not a statement. */
const STATEMENT_UNITS = 2_000;
/** The largest number of statements of one request of the screening. */
export const STATEMENTS_PER_REQUEST = 50;
/**
 * The most tokens of the statements and the passages that one request of the screening holds, in the estimate of the
 * decision adapters (`estimatedTokensOf` of `src/providers`). The adapters admit 32,000 tokens for the state of a
 * question, and they refuse a larger request. The estimate gives one token to three ASCII characters, and two tokens
 * for a digit or for a character of another script, so a count of characters is not a limit. The room that is left is
 * for the form of the request and for its questions.
 */
export const SCREENING_REQUEST_TOKENS = 24_000;
/**
 * The largest number of UTF-16 units of the passage of one statement. It is the limit of a passage in the request of
 * the decision provider. A statement reads each passage of its sources until that limit.
 */
const STATEMENT_PASSAGE_CHARS = 50_000;

/** The hedge before a statement that the cited evidence does not support. The statement and its citations stay. */
export const HEDGE_UNSUPPORTED = '*Not confirmed by the cited evidence:* ';
/** The hedge before a statement that a cited passage contradicts and that cannot leave its sentence. */
export const HEDGE_CONTRADICTED = '*The cited evidence contradicts this statement:* ';
const ROW_NOTE_UNSUPPORTED = '*(Not confirmed by the cited evidence.)*';
const ROW_NOTE_CONTRADICTED = '*(The cited evidence contradicts this row.)*';

// A citation of the report domain: `S` and a number without a leading zero, in brackets. An escaped bracket is text.
const CITATION = /(?<!\\)\[(S[1-9]\d*)\]/g;
const HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const TABLE_ROW = /^[ \t]*\|/;
// A row that separates the head of a table from its body: pipes, hyphens, colons and spaces only.
const TABLE_RULE = /^[ \t|:\- ]+$/;
// The markers before the text of a line: blockquotes, then a bullet or the number of a list.
const CONTENT_PREFIX = /^(?:[ \t]*>[ \t]?)*(?:[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+)?/;
const RECOMMENDATION = /^[*_]*Recommendation[*_]*\s*:/i;
const HTML_COMMENT = /^[ \t>*-]*<!--/;
const CITATIONS_ONLY = /^(?:\[S[1-9]\d*\]|[ \t])+$/;
// A full stop stands in an abbreviation of single letters, as `U.S.` or `e.g.`. Then it does not end a sentence.
const ABBREVIATION = String.raw`\b(?:\p{L}\.)+\p{L}`;
/**
 * The end of a sentence: a full stop, an exclamation or a question mark, an optional closing quote or bracket, and a
 * space or the end of the line. A lowercase letter that comes after the space does not open a sentence: the full stop
 * stands in an abbreviation, as in `Acme Inc. states` or `etc. apply`.
 */
const STOP = String.raw`(?<!${ABBREVIATION})[.!?](?!\d)["')\]]?(?=\s+(?!\p{Ll})|$)`;
// The end of a clause: a semicolon or a colon, an optional closing quote or bracket, and a space or the end of the line.
const CLAUSE = String.raw`(?<!${ABBREVIATION})[;:](?!\d)["')\]]?(?=\s|$)`;
const SENTENCE_END = new RegExp(String.raw`${STOP}|${CLAUSE}`, 'gu');
// The end that a full stop, an exclamation or a question mark makes. A statement that follows it can lose its
// sentence. One that follows a semicolon or a colon keeps its text, because its removal leaves the mark.
const FULL_SENTENCE_END = new RegExp(String.raw`(?<!${ABBREVIATION})[.!?]["')\]]?$`, 'u');
const TERMINATOR = /^[.!?]["')\]]?/;
// A character inside a sentence: each one but a full stop, an exclamation and a question mark. A full stop is inside a
// sentence when no space comes after it, as in `example.org` or `$9.75`, when a lowercase word follows it, and when
// an abbreviation of single letters ends with it.
const INSIDE = String.raw`(?:[^.!?]|\.(?=\S)|\.(?=\s+\p{Ll})|${ABBREVIATION}\.)`;
// A sentence of a line. It ends at a full stop, an exclamation or a question mark that a space or the end of the line
// follows and that no lowercase letter follows. A text with no such end at the end of a line is a sentence also.
const SENTENCE = new RegExp(String.raw`${INSIDE}*(?<!${ABBREVIATION})[.!?]["')\]]?(?=\s+(?!\p{Ll})|$)|${INSIDE}+$`, 'gu');
const LEADING_JUNK = /^[\s,;:–—-]+/;
// `as` is a conjunction only when no preposition follows it: `as of 2026` and `as in 2019` are parts of a statement.
const CONNECTIVE =
  /^(?:and|or|but|while|whereas|which|so|yet|though|although|because|since|as(?![ \t]+(?:of|in|at|from|to|per|with|for|against|between|among|if|regards?|compared|opposed)\b))[ \t]+/i;
const HAS_CONTENT = /[\p{L}\p{N}]/u;
const LIST_ITEM = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/;
// A line in emphasis, as `**Key finding:**`, opens no sentence.
const LABEL = /^(\*\*|\*|__|_)[^\n]+?\1[:.!?]?$/;
// A clause separator in a text.
const SEPARATOR = /[,;:]/;
// Text that goes on after a space: the next character is no clause separator and no terminator.
const GOES_ON = /^[ \t]*(?![,;:.!?])/;
// A terminator or a clause separator at the end of a text, with its closing quote or bracket.
const SENTENCE_MARK = /[.!?;:]["')\]]?$/;
const REPORTED = String.raw`reported|stated|noted|shown|described|documented|suggested|found|mentioned|indicated|observed|measured|estimated|confirmed|published`;
/** A phrase that names the source of a statement and states nothing, as `According to the district` or `As the district reports`. */
const LEAD_IN = new RegExp(
  String.raw`^(?:according to|as (?:(?:${REPORTED})\b|[\p{L}.'-]+(?: [\p{L}.'-]+){0,4} (?:reports?|states?|notes?|writes|explains?|finds|shows|suggests|confirms|documents|mentions|indicates|observes)\b)|based on|citing|cited in|per)\b`,
  'iu',
);
// A number with its currency and its scale, as `$9.75`, `20%`, `$120 million` or `2019`.
const NUMBER = /[\p{Sc}]?\d[\d,]*(?:\.\d+)?(?:[ \t]?(?:%|percent|million|billion|trillion|thousand))?/giu;
const YEAR = /^(?:1[5-9]|20)\d{2}$/;

const normalize = (text: string): string => text.toLowerCase().replace(/[*_`\\]/g, '').replace(/\s+/g, ' ').trim();
const spacesBefore = (text: string): number => text.length - text.trimStart().length;
const spacesAfter = (text: string): number => text.length - text.trimEnd().length;

/** The numbers of a text, in their normalized form. */
function numbersOf(text: string): Set<string> {
  return new Set(normalize(text).match(NUMBER) ?? []);
}

/** `true` when a statement states the output of a calculation. The output stands alone: no digit or letter touches it. */
function statesOutput(statement: string, calculation: DerivedCalculation): boolean {
  const output = normalize(calculation.output);
  if (output === '' || !HAS_CONTENT.test(output)) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}.])${output.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}%])`, 'iu').test(normalize(statement));
}

/** The first `limit` UTF-16 units of a text. The last unit is not the first of a pair of a surrogate. */
function cut(text: string, limit: number): string {
  const head = text.slice(0, limit);
  const last = head.charCodeAt(head.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

/** The start of the text of a line, after its markers. */
function contentStart(line: string): number {
  return Math.max(CONTENT_PREFIX.exec(line)?.[0].length ?? 0, line.search(/\S/));
}

/** The end of a section: before the next heading of the same level or of a higher level. */
function sectionEnd(headings: readonly Heading[], index: number, length: number): number {
  for (let next = index + 1; next < headings.length; next++) {
    if (headings[next].level <= headings[index].level) return headings[next].start;
  }
  return length;
}

type Span = readonly [start: number, end: number];

/** The sections of a text that decide what a line states: the two required sections, and the sections with no claim. */
function sectionSpans(text: string): { summary: Span | undefined; answer: Span | undefined; notices: readonly Span[] } {
  const { headings } = outline(text);
  let summary: Span | undefined;
  let answer: Span | undefined;
  const notices: Span[] = [];
  // The title of the draft can start with the name of a section. A later heading with that name is the section.
  const summaryAt = sectionIndex(headings, REPORT_HEADINGS.executiveSummary, true);
  const answerAt = sectionIndex(headings, REPORT_HEADINGS.directAnswer, true);
  headings.forEach((heading, index) => {
    const span: Span = [heading.lineEnd, sectionEnd(headings, index, text.length)];
    if (index === summaryAt) summary = span;
    else if (index === answerAt) answer = span;
    else if (isNoticeSection(heading.text)) notices.push(span);
  });
  return { summary, answer, notices };
}

const within = (span: Span | undefined, position: number): boolean => span !== undefined && position >= span[0] && position < span[1];

/**
 * One line on which a statement stands. The positions count from the start of the draft with line feeds only, not from
 * the start of the line.
 */
export interface StatementLine {
  readonly lineStart: number;
  /** The position after the last character of the line. The line break is not included. */
  readonly lineEnd: number;
  /** The statement, as `[start, end)`. A removal takes this span. */
  readonly start: number;
  /** The first character of the text of the statement. A hedge goes here. */
  readonly textStart: number;
  /** The position after the last citation of the statement, and after the text of the statement that follows them. */
  readonly end: number;
  /** `true` when the statement is a sentence of its own: it starts a sentence, and a terminator follows its text. */
  readonly removable: boolean;
}

export interface LocatedStatement {
  /** The text of the statement and its citations. Lines with the same key state the same claim. */
  readonly key: string;
  readonly statement: DraftStatement;
  /** Each line of the draft that states the claim, in the order of the text. */
  readonly lines: readonly StatementLine[];
}

interface Group {
  readonly start: number;
  readonly end: number;
  readonly citations: readonly string[];
}

/** The groups of citations of a line. Citations that only whitespace separates state one statement. */
function citationGroups(line: string): Group[] {
  const code = inlineCodeSpans(line);
  const groups: Group[] = [];
  for (const found of line.matchAll(CITATION)) {
    if (code.some(([start, end]) => found.index >= start && found.index < end)) continue;
    const last = groups[groups.length - 1];
    if (last !== undefined && line.slice(last.end, found.index).trim() === '') {
      groups[groups.length - 1] = { start: last.start, end: found.index + found[0].length, citations: [...last.citations, found[1]] };
    } else {
      groups.push({ start: found.index, end: found.index + found[0].length, citations: [found[1]] });
    }
  }
  return groups;
}

/** `true` when a line of the draft states no claim. */
function statesNoClaim(line: string): boolean {
  return line.trim() === '' || HEADING_LINE.test(line) || TABLE_ROW.test(line) || HTML_COMMENT.test(line) || RECOMMENDATION.test(line.slice(contentStart(line)));
}

/** The text after the citations of a statement, to the end of its sentence or to `limit`, where the next citations of the line start. */
function sentenceAfter(text: string, limit: number): string {
  const part = text.slice(0, limit);
  for (const match of part.matchAll(SENTENCE_END)) {
    if (HAS_CONTENT.test(part.slice((match.index ?? 0) + match[0].length))) return part.slice(0, (match.index ?? 0) + match[0].length);
  }
  return part;
}

/** The text that follows citations, without the marks at its two ends, and `at`, its position in `tail`. */
function statementAfter(tail: string): { readonly text: string; readonly at: number } {
  const text = tail.slice(spacesBefore(tail)).replace(LEADING_JUNK, '').trimEnd().replace(SENTENCE_MARK, '');
  return { text, at: tail.indexOf(text) };
}

/**
 * The text of the line before a statement that starts a line, when that line cuts the sentence of the statement. The
 * statement then reads with it. `undefined` when no text comes before, when that line ends a sentence, is a label or is another item of a list.
 */
function openingOf(lines: readonly string[], inCode: readonly boolean[], index: number): string | undefined {
  const previous = lines[index - 1];
  const current = lines[index] ?? '';
  if (previous === undefined || inCode[index - 1] || statesNoClaim(previous)) return undefined;
  // Two items of a list are two statements, also when the first does not end its sentence.
  if (LIST_ITEM.test(previous) && LIST_ITEM.test(current)) return undefined;
  // A label opens no sentence.
  if (LABEL.test(previous.slice(contentStart(previous)).trim())) return undefined;
  const groups = citationGroups(previous);
  const last = groups[groups.length - 1];
  // The line ends with citations and a terminator. The statement of the next line opens a sentence of its own.
  if (last !== undefined && previous.slice(last.end).replace(TERMINATOR, '').trim() === '') return undefined;
  const content = previous.slice(contentStart(previous));
  let start = Math.max(0, (last?.end ?? 0) - contentStart(previous));
  for (const match of content.matchAll(SENTENCE_END)) {
    if (HAS_CONTENT.test(content.slice((match.index ?? 0) + match[0].length))) start = (match.index ?? 0) + match[0].length;
  }
  // A conjunction, as "and", joins the text to the sentence before it on the line. It is no part of the statement.
  const opening = content.slice(start).trim().replace(CONNECTIVE, '').trim();
  // The text ends a sentence. The statement of the next line opens a sentence of its own.
  return HAS_CONTENT.test(opening) && !FULL_SENTENCE_END.test(opening) ? opening : undefined;
}

/**
 * Finds the statements of a draft that cite their evidence. A statement is the text from the start of its sentence to
 * its citations, or the text after them when the citations start the sentence or follow a phrase that names the source.
 * A bullet that ends with its citations is one statement with all its sentences. The lines of a code block, a table, a
 * heading, a recommendation and a section of caveats state no claim.
 *
 * The same statement with the same citations on several lines is one claim with one line for each. A claim of the
 * fallback report stands under each question that it answers and in the executive summary, so one judgment covers
 * each of its lines.
 *
 * A statement is material when one of its lines stands in the executive summary or in the direct answer. It is a
 * conclusion when one of its lines stands in the executive summary.
 */
export function extractStatements(text: string, dossier: ResearchDossier): LocatedStatement[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const inCode = codeBlockLines(normalized);
  const { summary, answer, notices } = sectionSpans(normalized);
  const calculations = dossier.derivedCalculations ?? [];
  const located = new Map<string, { statement: DraftStatement; lines: StatementLine[] }>();
  let lineStart = 0;
  lines.forEach((line, index) => {
    const lineEnd = lineStart + line.length;
    const at = lineStart;
    lineStart = lineEnd + 1;
    if (inCode[index] || notices.some((span) => within(span, at)) || statesNoClaim(line)) return;
    const groups = citationGroups(line);
    // `true` when the citations of a lead-in joined the citations of the group that the loop reads next.
    let carried = false;
    groups.forEach((group, position) => {
      const after = line.slice(group.end);
      // `true` when a sentence terminator and spaces are all that follow the citations.
      const closes = after.replace(TERMINATOR, '').trim() === '';
      // The first citations of a line that end the line state its whole content.
      const whole = position === 0 && closes;
      const floor = position === 0 ? contentStart(line) : (groups[position - 1] as Group).end;
      const before = line.slice(floor, group.start);
      // The text after the citations ends where its sentence ends, or where the citations of the next statement start.
      const limit = position === groups.length - 1 ? after.length : (groups[position + 1] as Group).start - group.end;
      const tail = closes ? '' : sentenceAfter(after, limit);
      const following = statementAfter(tail);
      const continues = HAS_CONTENT.test(following.text);
      let boundary = 0;
      if (!whole) {
        for (const match of before.matchAll(SENTENCE_END)) {
          const end = (match.index ?? 0) + match[0].length;
          // A sentence ends where a terminator or a clause separator stands and text comes after it.
          if (HAS_CONTENT.test(before.slice(end)) || (continues && before.slice(end).trim() === '')) boundary = end;
        }
      }
      const rest = before.slice(boundary);
      const trimmed = rest.trimStart();
      const plain = trimmed.replace(LEADING_JUNK, '');
      // The statement opens a sentence, and its sentence can leave the line: it starts the content of the line, or it
      // follows the citations of the statement before it and the end of that sentence. After a sentence with no
      // citation, a removal can leave the start of a line, as a name that ends in `Inc.`. There the statement stays.
      const opens = position === 0 ? boundary === 0 : FULL_SENTENCE_END.test(before.slice(0, boundary).trimEnd());
      // A statement that follows another in the same sentence starts with its conjunction, as ", while revenue fell".
      // A statement that opens its sentence keeps its first word: "As of late 2026, ..." states its time in it.
      const stripped = opens ? plain : plain.replace(CONNECTIVE, '');
      const body = stripped.trim();
      // A line break cuts the sentence of the statement: the text of the line before completes it. The hedge and the
      // removal stay on the line of the citations.
      const opening = position === 0 && boundary === 0 && HAS_CONTENT.test(body) ? openingOf(lines, inCode, index) : undefined;
      // The text of the statement before the citations, with the text of the line before when it completes the sentence.
      const phrase = opening === undefined ? plain : `${opening} ${plain}`;
      // After a phrase that names the source, or at the start of the sentence, the statement is the text after the citations.
      const leadIn = !closes && continues && (carried || body === '' || (!SEPARATOR.test(phrase) && LEAD_IN.test(phrase)));
      const next = groups[position + 1];
      carried = false;
      // A conjunction continues a lead-in, as `According to the district [S1] and the state [S2],`: the two groups state one statement.
      if (leadIn && next !== undefined && tail.length === limit && CONNECTIVE.test(following.text)) {
        groups[position + 1] = { ...next, citations: [...group.citations, ...next.citations] };
        carried = true;
        return;
      }
      // The citations stand inside the statement. The statement goes on after them, to the end of its sentence.
      const inside = !leadIn && !closes && continues && position === groups.length - 1 && GOES_ON.test(tail);
      const head = opening === undefined ? body : `${opening} ${body}`;
      const text = leadIn ? following.text : inside ? `${head} ${following.text}` : head;
      if (!HAS_CONTENT.test(text) || text.length > STATEMENT_UNITS) return;
      const citations = [...new Set(group.citations)];
      const kind: StatementKind = calculations.some((calculation) => statesOutput(text, calculation))
        ? 'calculated'
        : citations.length > 1 ? 'synthesis' : 'single';
      const key = `${text}\u0000${citations.join(' ')}`;
      const start = at + floor + boundary + spacesBefore(rest);
      const textStart = leadIn ? at + group.end + following.at : start + (trimmed.length - stripped.length);
      const end = leadIn || inside ? at + group.end + following.at + following.text.length : at + group.end;
      // The statement is a sentence of its own: it opens a sentence, and a terminator follows its text. Its removal must leave no lead-in.
      const own = leadIn ? body === '' : opens && opening === undefined;
      const previous = located.get(key);
      located.set(key, {
        statement: previous?.statement ?? { text, citations, kind, material: false, conclusion: false },
        lines: [
          ...(previous?.lines ?? []),
          {
            lineStart: at,
            lineEnd,
            // A statement that can leave its line starts where its removal starts, after the citations when they come first.
            start: leadIn && body !== '' ? textStart : start,
            textStart,
            end,
            removable: own && (closes || TERMINATOR.test(line.slice(end - at))),
          },
        ],
      });
    });
  });
  // The flags of a claim read each of its lines.
  return [...located].map(([key, { statement, lines: found }]) => {
    const conclusion = found.some((line) => within(summary, line.lineStart));
    return { key, statement: { ...statement, material: conclusion || found.some((line) => within(answer, line.lineStart)), conclusion }, lines: found };
  });
}

/** The lineage of each calculation that a statement states: its snippet, its output, and the claims and the passages that it uses. */
function lineageOf(dossier: ResearchDossier, statement: DraftStatement): string[] {
  const links = claimLinksByClaim(dossier);
  const passageOf = new Map(dossier.passages.map((passage) => [passage.id, passage.text]));
  const claimOf = new Map(dossier.claims.map((claim) => [claim.id, claim]));
  const parts: string[] = [];
  for (const calculation of dossier.derivedCalculations ?? []) {
    if (!statesOutput(statement.text, calculation)) continue;
    parts.push(`Calculation: ${calculation.snippet} = ${calculation.output}${calculation.units === undefined ? '' : ` ${calculation.units}`}`);
    for (const id of calculation.inputRefs) {
      const claim = claimOf.get(id);
      if (claim === undefined) continue;
      parts.push(`Input claim: ${claim.text}`);
      for (const link of links.get(id)?.supports ?? []) {
        const passage = passageOf.get(link.passageId);
        if (passage !== undefined) parts.push(`${link.citation}: ${passage}`);
      }
    }
  }
  return parts;
}

/** The rows of the structured tables of the dossier with the citations of the sources that their cells name. */
function citedRows(dossier: ResearchDossier): { readonly cells: readonly string[]; readonly citations: readonly string[] }[] {
  const citationOf = new Map(dossier.citations.map((citation) => [citation.sourceId, citation.citationId]));
  return (dossier.structuredTables ?? []).flatMap((table) =>
    table.rows.map((cells, index) => ({
      cells,
      citations: [...new Set((table.cellProvenance?.[index] ?? []).flatMap((cell) => (cell?.sourceIds ?? []).map((id) => citationOf.get(id) ?? '')))].filter((citation) => citation !== ''),
    })),
  );
}

/**
 * The passage that a statement cites: each passage of each capture of each page that it cites, up to the limit of a
 * passage of the decision provider. A page without a passage gives the rows of the tables of the dossier that cite it.
 * A statement of a calculation also reads the lineage of the calculation. The pass gives this passage to the screening
 * with the statement.
 */
export function passageOf(dossier: ResearchDossier, statement: DraftStatement): string {
  const sourcesOf = new Map<string, string[]>();
  for (const { citationId, sourceId } of dossier.citations) {
    sourcesOf.set(citationId, [...(sourcesOf.get(citationId) ?? []), sourceId]);
  }
  // The passages stand in the order of the citations of the statement.
  const parts = statement.citations.flatMap((citation) => {
    const sources = new Set(sourcesOf.get(citation));
    return dossier.passages.filter((passage) => sources.has(passage.sourceId)).map((passage) => passage.text);
  });
  if (parts.length === 0) {
    parts.push(...citedRows(dossier).filter((row) => row.citations.some((citation) => statement.citations.includes(citation))).map((row) => `Row: ${row.cells.join(' | ')}`));
  }
  if (statement.kind === 'calculated') parts.push(...lineageOf(dossier, statement));
  return cut(parts.join('\n'), STATEMENT_PASSAGE_CHARS);
}

/** The screening of one statement, as the port of the decisions states it. */
export interface Screening {
  readonly source: JudgmentSource;
  readonly label: 'entailed' | 'not_entailed' | 'skipped';
  readonly certain: boolean;
}

/**
 * What the screening settles, and whether the statement goes to the research model (spec.md §5.3). A single statement
 * with a certain label is settled. A synthesis or a calculation goes to the research model when the screening does not
 * entail it with certainty: a small model is weak on a passage that joins several sources, and on a lineage.
 * `verdict` is the verdict of the statement when no model reads it.
 */
export function afterScreening(statement: DraftStatement, screening: Screening): { readonly verdict: ClaimVerdict; readonly escalate: boolean } {
  if (screening.source === 'skipped' || screening.label === 'skipped') return { verdict: 'unsettled', escalate: false };
  if (screening.certain && screening.label === 'entailed') return { verdict: 'supported', escalate: false };
  if (screening.certain && screening.label === 'not_entailed' && statement.kind === 'single') {
    // A rule in code gives `not_entailed` only when it finds a contradiction.
    return { verdict: screening.source === 'deterministic_filter' ? 'contradicted' : 'unsupported', escalate: false };
  }
  return { verdict: screening.certain && statement.kind === 'synthesis' ? 'unsupported' : 'unsettled', escalate: true };
}

/**
 * The verdict of a statement after the research model read it. `contradicts` is `true` when a rule in code finds that
 * the cited passage contradicts the statement.
 */
export function afterEscalation(entailed: boolean, contradicts: boolean): ClaimVerdict {
  return entailed ? 'supported' : contradicts ? 'contradicted' : 'unsupported';
}

/** The cells of a row of a Markdown table, without the pipes at its two ends. */
function rowCells(line: string): string[] {
  const trimmed = line.trim();
  return (trimmed.endsWith('|') ? trimmed.slice(0, -1) : trimmed).replace(/^\|/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** `true` when the line is a row that the writer copied from a table of its context. A patch keeps such a row as it is. */
function isDeterministicRow(line: string, rows: ReadonlySet<string>): boolean {
  const cells = rowCells(line);
  const last = cells[cells.length - 1];
  return cells.length > 1 && last !== undefined && CITATIONS_ONLY.test(last) && rows.has(cells.slice(0, -1).map(normalize).join('\u0000'));
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/** Applies edits to a text. Two removals that share a space stay separate. */
function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = '';
  let position = 0;
  for (const edit of [...edits].sort((left, right) => left.start - right.start)) {
    result += `${text.slice(position, Math.max(position, edit.start))}${edit.replacement}`;
    position = Math.max(position, edit.end);
  }
  return result + text.slice(position);
}

/**
 * Removes the span `[start, end)` of one line of a text. The spaces next to the span go with it. When only the markers
 * of the line stay, the whole line goes with its line break.
 */
function removalOnLine(text: string, lineStart: number, lineEnd: number, start: number, end: number): Edit {
  const line = text.slice(lineStart, lineEnd);
  const before = line.slice(0, start - lineStart);
  const after = line.slice(end - lineStart);
  // The text of the line before the span, without the markers of the line.
  const lead = before.slice(contentStart(line));
  let from = start;
  let to = end;
  let rest = after;
  if (lead.trim() === '') {
    const spaces = spacesBefore(after);
    to += spaces;
    rest = after.slice(spaces);
  } else from -= spacesAfter(lead);
  if (lead.trim() !== '' || rest.trim() !== '') return { start: from, end: to, replacement: '' };
  // Two empty lines stay apart from each other when the line between them goes: one goes with it.
  const previousStart = text.lastIndexOf('\n', lineStart - 2) + 1;
  const previousBlank = lineStart > 0 && text.slice(previousStart, lineStart - 1).trim() === '';
  const nextBlank = text[lineEnd] === '\n' && text[lineEnd + 1] === '\n';
  // The last line of a text has no line break after it. Its line break before goes with it.
  const last = lineStart > 0 && lineEnd >= text.length;
  return { start: previousBlank && nextBlank ? previousStart : last ? lineStart - 1 : lineStart, end: Math.min(text.length, lineEnd + 1), replacement: '' };
}

type Action = 'hedge' | 'remove';

/** A statement that the checks found, with the patch that it gets. */
interface Target {
  readonly statement: DraftStatement;
  /** Each line of the draft that states the claim. */
  readonly lines: readonly StatementLine[];
  readonly verdict: 'unsupported' | 'contradicted';
  readonly action: Action;
  /** The numbers that identify the statement, in their normalized form. The list is empty when no number identifies it. */
  readonly identifiers: readonly string[];
}

/**
 * The numbers that identify a statement: those that are not years, as `$9.75` in `the toll is $9.75 in 2024`. A
 * statement with years only has its numbers as identifiers when it has two or more. One year identifies no statement.
 */
function identifiersOf(numbers: readonly string[]): readonly string[] {
  const plain = numbers.filter((number) => !YEAR.test(number));
  return plain.length > 0 ? plain : numbers.length >= 2 ? numbers : [];
}

/** `true` when a sentence or a row repeats a patched statement: it states the statement, or each number that identifies it. */
function repeats(text: string, target: Target): boolean {
  // A sentence that repeats the statement by its text ends with its terminator.
  if (normalize(text).replace(SENTENCE_MARK, '') === normalize(target.statement.text).replace(SENTENCE_MARK, '')) return true;
  if (target.identifiers.length === 0) return false;
  const numbers = numbersOf(text);
  return target.identifiers.every((number) => numbers.has(number));
}

/** The note of a row of a table that repeats a patched statement. `undefined` when the row needs no note. */
function rowNoteOf(line: string, targets: readonly Target[], rows: ReadonlySet<string>): string | undefined {
  if (TABLE_RULE.test(line) || isDeterministicRow(line, rows)) return undefined;
  const found = targets.filter((target) => repeats(line, target));
  if (found.length === 0) return undefined;
  return found.some((target) => target.verdict === 'contradicted') ? ROW_NOTE_CONTRADICTED : ROW_NOTE_UNSUPPORTED;
}

/** The rows of the deterministic tables of the dossier, as the cells of a row in their normalized form. */
function deterministicRows(dossier: ResearchDossier): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const table of dossier.structuredTables ?? []) for (const row of table.rows) keys.add(row.map(normalize).join('\u0000'));
  return keys;
}

/** The sections that a complete report needs with their own text. */
const REQUIRED_SECTIONS = [REPORT_HEADINGS.executiveSummary, REPORT_HEADINGS.directAnswer] as const;

/** `true` when the executive summary or the direct answer has a heading and no text of its own, as the artifact reads a section. */
function requiredSectionBlank(text: string): boolean {
  const { headings } = outline(text);
  return REQUIRED_SECTIONS.some((name) => {
    const index = sectionIndex(headings, name, true);
    return index >= 0 && text.slice(headings[index].lineEnd, headings[index + 1]?.start ?? text.length).trim() === '';
  });
}

/**
 * The controlled patch of the statements of a draft (spec.md §5.3, §7.3).
 *
 * - A statement with the verdict `unsupported` gets a hedge before it. Its text and its citations stay.
 * - A statement with the verdict `contradicted` leaves its text on each line that can lose its sentence. It gets a
 *   hedge on each of its other lines.
 * - A calculation gets a hedge only: a deterministic value stays in the report.
 * - A statement on several lines gets its patch on each line, so the executive summary and the direct answer agree.
 * - A sentence of the executive summary or of the direct answer that repeats a patched statement, by its text or by each
 *   number that identifies it, gets the same patch. It leaves its line only when it is the whole content of the line.
 *   A row of a table that repeats a statement keeps its cells and gets a note. The rows of the deterministic tables
 *   change in no case.
 * - A removal leaves no fragment of a line. A statement that a line break cuts, that follows a semicolon or a colon,
 *   or that follows a sentence without a citation, keeps its text. When each statement of a line leaves it, the line
 *   goes with its line break.
 * - A removal never leaves the executive summary or the direct answer without text of its own: a hedge replaces it.
 *
 * `verdictOf` gives the verdict of each statement that the pass judged, and `undefined` for a statement that it did not
 * judge. The statements come from `extractStatements` on the same `text`. The result has the patched text (the text
 * that came in when the patch changes nothing) and the claims for the verification result, in the order of the draft.
 */
export function patchClaims(
  text: string,
  statements: readonly LocatedStatement[],
  verdictOf: (key: string) => ClaimVerdict | undefined,
  dossier: ResearchDossier,
): { readonly text: string; readonly unsupported: readonly UnsupportedClaim[] } {
  const unsupported: UnsupportedClaim[] = [];
  const targets: Target[] = [];
  for (const { key, statement, lines } of statements) {
    const verdict = verdictOf(key);
    if (verdict === undefined || verdict === 'supported') continue;
    unsupported.push({
      text: statement.text,
      relation: verdict,
      material: statement.material,
      resolved: verdict !== 'unsettled',
      ...(statement.conclusion ? { conclusion: true } : {}),
    });
    if (verdict === 'unsettled') continue;
    targets.push({
      statement,
      lines,
      verdict,
      action: verdict === 'contradicted' && statement.kind !== 'calculated' ? 'remove' : 'hedge',
      identifiers: identifiersOf([...numbersOf(statement.text)]),
    });
  }
  if (targets.length === 0) return { text, unsupported };

  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const inCode = codeBlockLines(normalized);
  const rows = deterministicRows(dossier);
  const { summary, answer } = sectionSpans(normalized);
  const removal = (line: StatementLine): Edit => {
    const after = normalized.slice(line.end, line.lineEnd);
    return removalOnLine(normalized, line.lineStart, line.lineEnd, line.start, line.end + (TERMINATOR.exec(after)?.[0].length ?? 0));
  };
  const plan = (hedgeOnly: boolean): Edit[] => {
    const edits: Edit[] = [];
    /** The removals of the statements of one line, by the start of the line. */
    const leaving = new Map<number, { readonly lineEnd: number; readonly found: Edit[] }>();
    for (const target of targets) {
      for (const line of target.lines) {
        const hedge: Edit = { start: line.textStart, end: line.textStart, replacement: target.verdict === 'contradicted' ? HEDGE_CONTRADICTED : HEDGE_UNSUPPORTED };
        // A statement leaves its text only when each of its lines can lose its sentence.
        if (target.action !== 'remove' || hedgeOnly || !line.removable) edits.push(hedge);
        else leaving.set(line.lineStart, { lineEnd: line.lineEnd, found: [...(leaving.get(line.lineStart)?.found ?? []), removal(line)] });
      }
    }
    for (const [at, { lineEnd, found }] of leaving) {
      // The text of the line that no removal takes: before the first one, between two of them, and after the last one.
      const ordered = [...found].sort((left, right) => left.start - right.start);
      const first = ordered[0] as Edit;
      const last = ordered[ordered.length - 1] as Edit;
      let rest = normalized.slice(at, first.start);
      for (const [index, edit] of ordered.entries()) if (index > 0) rest += normalized.slice((ordered[index - 1] as Edit).end, edit.start);
      rest += normalized.slice(last.end, lineEnd);
      const line = normalized.slice(at, lineEnd);
      // Nothing of the line stays. Then the line goes with its line break, and no empty line stays.
      edits.push(...(found.length > 1 && rest.trim() === '' ? [removalOnLine(normalized, at, lineEnd, at + contentStart(line), lineEnd)] : found));
    }
    // The executive summary, the direct answer and the tables agree with the patch.
    let lineStart = 0;
    lines.forEach((line, index) => {
      const at = lineStart;
      const lineEnd = at + line.length;
      lineStart = lineEnd + 1;
      if (inCode[index] || line.trim() === '' || HTML_COMMENT.test(line) || RECOMMENDATION.test(line.slice(contentStart(line)))) return;
      if (TABLE_ROW.test(line)) {
        const note = rowNoteOf(line, targets, rows);
        if (note === undefined) return;
        // The note goes at the end of the last cell: before the last pipe, or at the end of the line.
        const trimmed = line.trimEnd();
        const cell = at + trimmed.length - (trimmed.endsWith('|') ? 1 : 0);
        edits.push({ start: at + line.slice(0, cell - at).trimEnd().length, end: cell, replacement: trimmed.endsWith('|') ? ` ${note} ` : ` ${note}` });
        return;
      }
      // A sentence of the executive summary or of the direct answer that no citation marks repeats a statement by its text or by its numbers.
      // The sentences start after the markers of the line: the number of a list item is no sentence, and a hedge before
      // it ends the item.
      if (HEADING_LINE.test(line) || (!within(summary, at) && !within(answer, at))) return;
      const start = at + contentStart(line);
      for (const match of line.slice(contentStart(line)).matchAll(SENTENCE)) {
        const from = start + (match.index ?? 0);
        const to = from + match[0].length;
        // A sentence that contains a statement of the draft got its own judgment.
        if (statements.some(({ lines: found }) => found.some((other) => other.lineStart === at && other.start < to && from < other.end))) continue;
        const found = targets.filter((target) => repeats(match[0], target));
        if (found.length === 0) continue;
        // A sentence leaves its line only when it is the whole content of the line. A line with more sentences keeps it.
        if (!hedgeOnly && found.every((target) => target.action === 'remove') && from === at + contentStart(line) && to === lineEnd) edits.push(removalOnLine(normalized, at, lineEnd, from, to));
        else edits.push({ start: from + spacesBefore(match[0]), end: from + spacesBefore(match[0]), replacement: found.some((target) => target.verdict === 'contradicted') ? HEDGE_CONTRADICTED : HEDGE_UNSUPPORTED });
      }
    });
    return edits;
  };
  let edits = plan(false);
  if (edits.some((edit) => edit.end > edit.start) && requiredSectionBlank(applyEdits(normalized, edits))) edits = plan(true);
  return { text: applyEdits(normalized, edits), unsupported };
}
