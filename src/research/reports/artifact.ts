import { CONTRACT_LIMITS } from '../../service/validation/limits';
import type { RunStopReason } from '../runs/index';
import { checkCitations, checkUrls, citationNumber } from './citations';
import { escapeInline, outline, type Heading } from './markdown';
import type {
  CoverageLimitation,
  DraftCompletion,
  NewArtifactIdentity,
  ReportArtifact,
  ReportDraft,
  ReportError,
  ReportFrame,
  ReportResult,
  ReportSectionName,
  ReportSource,
  UnsupportedClaim,
} from './types';
import { changedConclusions, reportLabels, reportRevised, reportText, unresolvedMaterialClaims, verificationStatus } from './verification';

/** The headings of the sections that the report domain checks, completes or writes. */
export const REPORT_HEADINGS = {
  executiveSummary: 'Executive summary',
  directAnswer: 'Direct answer',
  caveats: 'Caveats',
  coverageLimitation: 'Coverage limitation',
  sources: 'Sources',
  researchDate: 'Research date',
} as const;

const REQUIRED_SECTIONS: readonly (readonly [ReportSectionName, string])[] = [
  ['executiveSummary', REPORT_HEADINGS.executiveSummary],
  ['directAnswer', REPORT_HEADINGS.directAnswer],
];
// The sections that take their content from the frozen evidence. The report domain writes them, so it removes the
// sections of the writer. A list of the writer can name sources that were not captured.
const REPLACED_SECTIONS = ['Sources', 'Source list', 'References', 'Bibliography', 'Research date'];
/** The sections that state no claim of the draft: the report domain writes them, or they state caveats. */
const NOTICE_SECTIONS = [REPORT_HEADINGS.caveats, REPORT_HEADINGS.coverageLimitation, ...REPLACED_SECTIONS];

const NOTICE_TITLES = {
  degraded: 'Degraded report',
  unverified: 'Unverified draft',
  partial: 'Partial report',
  limited: 'Limited coverage',
} as const;
const DEGRADED_NOTICE =
  'The selected writer did not write this report. A fallback built it from the evidence that the research captured, and it has no synthesis.';
const UNCHECKED_NOTICE =
  'The claim and citation checks have not finished for this text. Read it as a draft, not as a verified report.';
const UNCHECKED_CAVEAT =
  'The claim and citation checks have not finished for this text, so no statement in this report is checked.';
const UNSUPPORTED_NOTICE =
  'The claim and citation checks found material statements that the cited evidence does not support or contradicts. The section "Caveats" lists them.';
const UNSETTLED_NOTICE =
  'The claim and citation checks did not settle material statements of this report, because a limit or a failed provider stopped the checks. The section "Caveats" lists them.';
const CHANGED_NOTICE =
  'The claim and citation checks hedged or removed statements of the executive summary, so a conclusion of this report changed. The section "Caveats" lists them.';
const NO_CAVEAT = 'The evidence record and the checks list no caveat for this report.';
const NOT_WRITTEN = '_Not written. Report writing stopped before this part of the report._';
const INTERRUPTED_MARK = '*[Report writing was interrupted here. The text above is not complete.]*';

/** Why a report covers less than the question asks (spec.md §2.3), with the sentence of the report. */
const LIMITATION_SENTENCES: Readonly<Record<CoverageLimitation, string>> = {
  interrupted: 'Report writing was interrupted, so the text of the report is not complete.',
  budget: 'Research reached a limit on work or spend, so the evidence covers less than the question asks.',
  deadline: 'Research stopped at the time limit for evidence collection, so the evidence covers less than the question asks.',
  user_finalize: 'A client ended the research before it was complete, so the evidence covers less than the question asks.',
  degraded: 'A fallback produced a part of the research result, so the evidence can cover less than the question asks.',
};

// The stop reasons that end the research before the coverage is adequate.
const LIMITING_STOP_REASONS: Readonly<Partial<Record<RunStopReason, CoverageLimitation>>> = {
  deadline: 'deadline',
  budget: 'budget',
  user_finalize: 'user_finalize',
  degraded: 'degraded',
};

// An autolink in pointy brackets: an absolute http or https URL without whitespace, control characters or brackets.
const AUTOLINK_URL = /^https?:\/\/[^\s<>\p{C}\\]+$/iu;
// What can follow the name of a section that the report domain replaces or completes: a separator such as ` (`.
const SEPARATOR = /^\s?[:(\[–—-]/u;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface EditedBody {
  readonly text: string;
  /** The headings of the required sections that an interrupted draft does not have. The artifact adds a notice for each. */
  readonly missing: readonly string[];
}

const failure = (error: ReportError): ReportResult<never> => ({ success: false, error });

/** A count with its noun in the singular or in the plural, such as `1 claim` or `3 claims`. */
export function countText(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The number of code points of a text. An index of a string in JavaScript counts the two halves of a character outside the Basic Multilingual Plane. */
function codePointLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    // The second half of such a character is in the range from U+DC00 to U+DFFF.
    const unit = text.charCodeAt(index);
    if (unit < 0xdc00 || unit > 0xdfff) count++;
  }
  return count;
}

/** The name of a heading without markup, in lowercase and with single spaces. */
function headingName(heading: string): string {
  return heading.replace(/[*_`]/g, '').replace(/\s+/g, ' ').toLowerCase();
}

/** The name in the singular and in the plural: `Sources` gives `sources` and `source`, and `Executive summary` gives `summary` and `summaries`. */
function nameForms(name: string): readonly string[] {
  const base = headingName(name);
  const lastWord = base.slice(base.lastIndexOf(' ') + 1);
  const other = base.endsWith('s') ? base.slice(0, -1) : /[^aeiou]y$/.test(lastWord) ? `${base.slice(0, -1)}ies` : `${base}s`;
  return other === base ? [base] : [base, other];
}

/**
 * `true` when a heading names a section. The name can be in the singular or in the plural. Text can follow the name
 * after a separator, as in `Sources (2026)`. When `textCanFollow` is true, any text can follow the name, as in
 * `Executive summary for the CFO`.
 */
export function isSection(heading: string, name: string, textCanFollow = false): boolean {
  const normalized = headingName(heading);
  const matching = nameForms(name).filter((form) => normalized.startsWith(form));
  if (matching.length === 0) return false;
  const rest = normalized.slice(Math.max(...matching.map((form) => form.length)));
  return rest === '' || (textCanFollow ? !/^[\p{L}\p{N}]/u.test(rest) : SEPARATOR.test(rest));
}

/** `true` when a heading opens a section that states no claim of the draft. */
export function isNoticeSection(heading: string): boolean {
  return NOTICE_SECTIONS.some((name) => isSection(heading, name));
}

/** The position of the heading of the section `name` in `headings`, or `-1`. The first heading is that section only when no later heading names it. */
export function sectionIndex(headings: readonly Heading[], name: string, textCanFollow = false): number {
  const matching = headings.filter((heading) => isSection(heading.text, name, textCanFollow));
  const section = matching.length > 1 ? matching[1] : matching[0];
  return section === undefined ? -1 : headings.indexOf(section);
}

/** The position where the section of a heading ends: before the next heading of the same level or of a higher level. */
function sectionEnd(headings: readonly Heading[], index: number, length: number): number {
  for (let next = index + 1; next < headings.length; next++) {
    if (headings[next].level <= headings[index].level) return headings[next].start;
  }
  return length;
}

/** A caveat on a claim that the checks found and that stays in the text. */
function claimCaveat(claim: UnsupportedClaim): string {
  const statement = `"${escapeInline(claim.text)}"`;
  // No one read a claim that no judgment settled: the evidence does not refuse it.
  if (claim.relation === 'unsettled') return `No judgment settled this statement: ${statement}.`;
  return `The cited evidence ${claim.relation === 'contradicted' ? 'contradicts' : 'does not support'} this statement: ${statement}.`;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = '';
  let position = 0;
  for (const edit of [...edits].sort((left, right) => left.start - right.start)) {
    result += text.slice(position, edit.start) + edit.replacement;
    position = edit.end;
  }
  return result + text.slice(position);
}

/** Adds a block at the end of a text, after one empty line. */
function appendBlock(text: string, block: string): string {
  return `${text.trimEnd()}\n\n${block}\n`;
}

/**
 * Adds bullets to the section `name` of a report. The section of the writer receives them after its own text and before
 * its first subsection, so that they stay under the heading of the section. When the writer has no such section, the
 * report gets a new section at the end.
 */
function appendBullets(text: string, name: string, bullets: readonly string[]): string {
  const { headings } = outline(text);
  const index = headings.findIndex((heading) => heading.level === 2 && isSection(heading.text, name));
  if (index < 0) return appendBlock(text, `## ${name}\n\n${bullets.join('\n')}`);
  const start = headings[index].lineEnd;
  const next = headings[index + 1];
  const own = next !== undefined && next.level > headings[index].level ? next.start : sectionEnd(headings, index, text.length);
  const content = text.slice(start, own).trimEnd();
  // The block that follows the bullets starts after an empty line.
  const tail = text.slice(start + content.length).replace(/^(?=\n[^\n])/, '\n');
  return `${text.slice(0, start)}${content}\n\n${bullets.join('\n')}${tail}`;
}

/** Removes the sections of the writer that the report domain writes. A complete draft must have each required section with text. */
function editBody(rest: string, completion: DraftCompletion): ReportResult<EditedBody> {
  const { headings } = outline(rest);
  const edits: Edit[] = [];
  const missing: string[] = [];
  for (const [section, name] of REQUIRED_SECTIONS) {
    const index = sectionIndex(headings, name, true);
    const heading = headings[index];
    // The content of a section ends before the next heading of any level.
    const blank = heading === undefined || rest.slice(heading.lineEnd, headings[index + 1]?.start ?? rest.length).trim() === '';
    if (!blank) continue;
    if (completion === 'complete') {
      return failure({ code: 'missing_section', section, message: `The complete draft has no section "${name}" with text.` });
    }
    if (heading === undefined) missing.push(name);
    else edits.push({ start: heading.lineEnd, end: heading.lineEnd, replacement: `\n\n${NOT_WRITTEN}` });
  }
  for (const [index, heading] of headings.entries()) {
    if (heading.level <= 2 && REPLACED_SECTIONS.some((name) => isSection(heading.text, name))) {
      edits.push({ start: heading.start, end: sectionEnd(headings, index, rest.length), replacement: '' });
    }
  }
  return { success: true, value: { text: applyEdits(rest, edits), missing } };
}

// The mark of a primary source in the source list of a report, and the sentence that states what the mark means.
const PRIMARY_SOURCE_MARK = '(primary source)';
const PRIMARY_SOURCE_LEGEND = 'A source with the mark (primary source) is the origin of what it states, as the research judged it.';

/**
 * The line of a source in the source list: the citation identifier, the title, the link of its page as a link and the
 * mark of a primary source. The link of a page is its canonical link, which has no parameter that tracks a reader; a
 * source that states none has its captured URL as its link. A URL that is not a safe link stays out of the report, and
 * a source without a title shows its link or its identifier.
 */
function sourceLine(source: ReportSource): string {
  const url = source.canonicalUrl ?? source.url;
  const linkable = AUTOLINK_URL.test(url);
  const parts = [
    escapeInline(source.title) || (linkable ? '' : `Source ${source.citationId}`),
    linkable ? `<${url}>` : '',
    ...(source.primary === true ? [PRIMARY_SOURCE_MARK] : []),
  ];
  return `- ${source.citationId}: ${parts.filter((part) => part !== '').join(' ')}`;
}

/**
 * Why a report covers less than the question asks: the writing of the report was interrupted, or the research stopped
 * before the coverage was adequate (spec.md §2.3). `sufficient` and `low_expected_value` end the research because more
 * evidence was not needed, so they limit nothing.
 */
export function coverageLimitationsFor(stopReason: RunStopReason | undefined, completion: DraftCompletion): CoverageLimitation[] {
  const limitations: CoverageLimitation[] = [];
  if (completion === 'interrupted') limitations.push('interrupted');
  const fromStopReason = stopReason === undefined ? undefined : LIMITING_STOP_REASONS[stopReason];
  if (fromStopReason !== undefined) limitations.push(fromStopReason);
  return limitations;
}

/**
 * Builds the final artifact of a run from a draft (spec.md §2.3, §7.3): the text of the draft, the notices, the caveats,
 * the source list, the coverage limitation and the research date.
 *
 * The text that the writer wrote does not change, with these exceptions: the artifact takes the question as the title
 * when the draft has none, it removes the sections that the report domain writes, and it marks the parts that an
 * interrupted draft did not reach.
 *
 * The artifact is `verified` only when the domain status of the draft is `verified`. An `unverified` or `pending` draft
 * gives an artifact that is `partial` and that has the label `unverified`.
 */
export function buildReportArtifact(
  draft: ReportDraft,
  frame: ReportFrame,
  identity: NewArtifactIdentity,
): ReportResult<ReportArtifact> {
  const status = verificationStatus(draft);
  const labels = reportLabels(draft);
  const result = draft.verification?.status === 'finished' ? draft.verification : undefined;
  const unresolved = result === undefined ? [] : unresolvedMaterialClaims(result);
  const unsettled = unresolved.filter((claim) => claim.relation === 'unsettled');
  // A claim that a judgment found and that the pass did not hedge or remove.
  const found = unresolved.filter((claim) => claim.relation !== 'unsettled');
  const changed = result === undefined ? [] : changedConclusions(result);
  const limitations = coverageLimitationsFor(frame.stopReason, draft.completion);
  const limitationSentences = limitations.map((limitation) => LIMITATION_SENTENCES[limitation]);

  // The title is the first heading of the draft when it has level 1 and it is not a required section. The artifact
  // uses one line feed for each line break, also when the draft has other line breaks.
  const text = reportText(draft).replace(/\r\n?/g, '\n');
  const headings = outline(text).headings;
  const first = headings[0];
  // The title is the first heading of level 1 when it is not a required section (`sectionIndex`).
  const isSectionHeading = first !== undefined && REQUIRED_SECTIONS.some(([, name]) => sectionIndex(headings, name, true) === 0);
  const title = first !== undefined && first.level === 1 && first.text.trim() !== '' && !isSectionHeading ? first : undefined;
  if (title === undefined && frame.question.trim() === '') {
    return failure({
      code: 'missing_section',
      section: 'title',
      message: 'The draft has no title and the research question is blank, so the report has no title.',
    });
  }
  const rest = title === undefined ? text.replace(/^(?:[ \t]*\n)+/, '') : text.slice(title.lineEnd);
  const edited = editBody(rest, draft.completion);
  if (!edited.success) return edited;

  const banners: string[] = [];
  if (labels.includes('degraded')) banners.push(`**${NOTICE_TITLES.degraded}.** ${DEGRADED_NOTICE}`);
  if (labels.includes('unverified')) banners.push(`**${NOTICE_TITLES.unverified}.** ${UNCHECKED_NOTICE}`);
  if (found.length > 0) banners.push(`**${NOTICE_TITLES.partial}.** ${UNSUPPORTED_NOTICE}`);
  if (unsettled.length > 0) banners.push(`**${NOTICE_TITLES.partial}.** ${UNSETTLED_NOTICE}`);
  if (changed.length > 0) banners.push(`**${NOTICE_TITLES.partial}.** ${CHANGED_NOTICE}`);
  if (limitationSentences.length > 0) banners.push(`**${NOTICE_TITLES.limited}.** ${limitationSentences.join(' ')}`);

  const preamble = title === undefined ? '' : text.slice(0, title.start).trim();
  const titleLine = title === undefined ? `# ${escapeInline(frame.question)}` : text.slice(title.start, title.lineEnd);
  const titleBlock = `${titleLine}${banners.map((banner) => `\n\n> ${banner}`).join('')}`;
  let markdown = `${preamble === '' ? '' : `${preamble}\n\n`}${titleBlock}${title === undefined ? '\n\n' : ''}${edited.value.text}`;

  // A citation resolves against the citation index, or the artifact is not built (spec.md §6). The report domain writes
  // each other line of the artifact, so this check runs before they are added.
  const check = checkCitations(markdown, frame.sources);
  const unknown = [...new Set([...check.unresolved, ...(result?.unknownCitations ?? [])])];
  if (unknown.length > 0) {
    return failure({
      code: 'unknown_citation',
      citations: unknown,
      message: `The draft has ${countText(unknown.length, 'citation')} without a captured source: ${unknown.join(' ')}.`,
    });
  }
  // A URL that the writer wrote resolves against the captured sources, or the artifact is not built (spec.md §6).
  const urls = checkUrls(markdown, frame.sources);
  if (urls.unknown.length > 0) {
    return failure({
      code: 'unknown_url',
      urls: urls.unknown,
      message: `The draft has ${countText(urls.unknown.length, 'URL')} that ${urls.unknown.length === 1 ? 'is' : 'are'} not the URL of a captured source: ${urls.unknown.join(' ')}.`,
    });
  }
  if (check.cited.length === 0) {
    return failure({ code: 'no_citations', message: 'The draft cites no source, so the report would be unsourced.' });
  }

  // A code block that is open at the end of an interrupted draft must close, or it hides the rest of the report.
  const { openFence } = outline(markdown);
  if (openFence !== undefined) markdown = appendBlock(markdown, openFence);
  if (draft.completion === 'interrupted') markdown = appendBlock(markdown, INTERRUPTED_MARK);
  for (const name of edited.value.missing) {
    markdown = appendBlock(markdown, `## ${name}\n\n${NOT_WRITTEN}`);
  }

  const caveats: string[] = [];
  if (labels.includes('degraded')) caveats.push(DEGRADED_NOTICE);
  if (labels.includes('unverified')) caveats.push(UNCHECKED_CAVEAT);
  for (const claim of unresolved) caveats.push(claimCaveat(claim));
  for (const claim of changed) {
    // A hedge or a removal leaves the statement out of the summary, so the caveat is the place that states it.
    caveats.push(`The checks hedged or removed this statement of the executive summary, which the cited evidence ${claim.relation === 'contradicted' ? 'contradicts' : 'does not support'}: "${escapeInline(claim.text)}".`);
  }
  const hedged = result === undefined ? 0 : result.unsupported.filter((claim) => claim.resolved).length;
  if (hedged > 0) {
    caveats.push(`The checks hedged or removed ${countText(hedged, 'statement')} that the cited evidence did not support.`);
  }
  const researched = frame.caveats.filter((caveat) => caveat.trim() !== '').map(escapeInline);
  const caveatBullets = (caveats.length === 0 && researched.length === 0 ? [NO_CAVEAT] : [...caveats, ...researched]);
  markdown = appendBullets(markdown, REPORT_HEADINGS.caveats, caveatBullets.map((caveat) => `- ${caveat}`));
  if (limitationSentences.length > 0) {
    markdown = appendBullets(markdown, REPORT_HEADINGS.coverageLimitation, limitationSentences.map((sentence) => `- ${sentence}`));
  }

  // Each cited source is in the list once, in the order of its number. A source without a citation stays out.
  const cited = new Set(check.cited);
  const listed = new Map<string, ReportSource>();
  for (const source of frame.sources) {
    if (cited.has(source.citationId) && !listed.has(source.citationId)) listed.set(source.citationId, source);
  }
  const sourceLines = [...listed.values()]
    .sort((left, right) => citationNumber(left.citationId) - citationNumber(right.citationId))
    .map(sourceLine);
  // The legend of the mark of a primary source follows the list when the list has the mark.
  const legend = [...listed.values()].some((source) => source.primary === true) ? `\n\n${PRIMARY_SOURCE_LEGEND}` : '';
  markdown = appendBlock(markdown, `## ${REPORT_HEADINGS.sources}\n\n${sourceLines.join('\n')}${legend}`);

  const researchDate = new Date(frame.frozenAt).toISOString().slice(0, 10);
  markdown = appendBlock(
    markdown,
    `## ${REPORT_HEADINGS.researchDate}\n\n${researchDate} (UTC). The research ended at ${frame.frozenAt}.`,
  );

  const length = codePointLength(markdown);
  if (length > CONTRACT_LIMITS.reportChars) {
    return failure({
      code: 'too_long',
      length,
      limit: CONTRACT_LIMITS.reportChars,
      message: `The report has ${countText(length, 'character')}, and the contract accepts at most ${CONTRACT_LIMITS.reportChars}.`,
    });
  }
  return {
    success: true,
    value: {
      id: identity.id,
      runId: draft.runId,
      version: draft.version,
      markdown,
      verificationStatus: status === 'verified' ? 'verified' : 'partial',
      revised: reportRevised(draft),
      createdAt: identity.createdAt,
    },
  };
}
