import {
  indexEvidence,
  type ClaimEvidenceLink,
  type CoverageState,
  type DerivedCalculation,
  type EvidencePassage,
  type ResearchClaim,
  type ResearchDossier,
  type StructuredTable,
  type UnresolvedItem,
  type ValueProvenance,
} from '../../research/evidence/index';
import type { Id, ResearchMode } from '../../research/runs/index';
import { PROVIDER_LIMITS } from '../requests';
import { claimLinksByClaim, sourcesFromDossier, type ClaimEvidence, type ClaimLinks, type ReportSource } from '../../research/reports/index';
import { selectByRank, type WriterRank } from './rank';

/**
 * The input tokens that the evidence of the context of the writer holds at most, by research mode (spec.md §5.3: a
 * context of 15 to 50K input tokens, by mode and by question). Fast gets the bottom of the range and Deep gets the top.
 * A dossier with less evidence gives a shorter context: the budget is a ceiling, and no mode has a size to reach.
 *
 * One budget for a mode holds the lines and the passages of the conflicts, the findings, the tables, the calculations
 * and the unresolved items:
 * - The budget keeps each conflict, because a report must state on what the evidence disagrees. Many conflicts can put
 *   the context above the budget.
 * - The tables, the calculations and the unresolved items take at most one half of the budget, so the findings get the
 *   other half at least.
 * - The findings follow the rank of their evidence (`selectByRank`), and a finding that does not fit stays out.
 *
 * The question, the plan and the citation index are not in the budget. So the request of the writer is above the
 * budget of its evidence by the tokens of these parts and of the instructions.
 *
 * Each block of the context states how many items the budget left out.
 */
export const WRITER_CONTEXT_TOKENS: Readonly<Record<ResearchMode, number>> = Object.freeze({ fast: 15_000, deep: 50_000 });

// The budget counts characters. It follows the estimate of the input tokens that the adapter of the provider makes
// (spec.md §7.2): one token for 3 characters of the ASCII range, and 2 tokens for each other character. So the budget
// of a mode in characters is its tokens times 3, and `charactersOf` counts a character of another script as 6.
const CHARACTERS_PER_TOKEN = 3;

/**
 * The largest budget of the context of a writer that one message of the port holds: half of `PROVIDER_LIMITS.textMessageChars`,
 * in tokens. The question, the plan and the citation index are outside the budget and in the same message, so the other
 * half is for them and for the instructions.
 */
export const MAX_WRITER_CONTEXT_TOKENS = Math.floor(PROVIDER_LIMITS.textMessageChars / (2 * CHARACTERS_PER_TOKEN));

/** The budget of the Deep mode in characters: about 50K tokens. `WRITER_CONTEXT_TOKENS` has the budget of each mode. */
export const WRITER_CONTEXT_CHARS = WRITER_CONTEXT_TOKENS.deep * CHARACTERS_PER_TOKEN;

/** The parts of the context that its budget can leave out. */
export const OMITTED_GROUPS = ['tables', 'calculations', 'unresolved', 'findings'] as const;
export type OmittedGroup = (typeof OMITTED_GROUPS)[number];

/** A passage of a captured source, with the identifier that a report cites for it. */
export interface WriterEvidence {
  /** `S1`, `S2`…: the identifier of the page of the passage in the citation index of the dossier. */
  readonly citation: string;
  readonly passage: EvidencePassage;
}

/** A claim with the passages that support it and the passages that contradict it, and the rank of its evidence. */
export interface WriterFinding {
  readonly claim: ResearchClaim;
  readonly support: readonly WriterEvidence[];
  readonly against: readonly WriterEvidence[];
  /** Why the finding has its position in the context. */
  readonly rank: WriterRank;
}

/** A required question of the plan of the research. */
export interface WriterQuestion {
  readonly id: Id;
  /** `Q1`, `Q2`…: the position of the question in the plan. */
  readonly number: number;
  readonly text: string;
  readonly importance: number;
  /** How the evidence answers the question: `covered`, `partial` or `missing`. */
  readonly state: CoverageState;
}

/** A deterministic table of the dossier, with the citations of each row. */
export interface WriterTable {
  readonly table: StructuredTable;
  /** `rowCitations[i]` has each citation of the cells of row `i` of the table, each once. */
  readonly rowCitations: readonly (readonly string[])[];
}

/** A calculation that the research made, with the citations of the claims that it uses. */
export interface WriterCalculation {
  readonly calculation: DerivedCalculation;
  readonly citations: readonly string[];
}

/**
 * What a report writer gets of a frozen dossier (spec.md §5.3: the `WriterContext`). The dossier is the complete and
 * immutable record of the evidence (the `FrozenEvidenceSnapshot`). The context is a projection of the dossier: the
 * ranked part that the writer reads. The context holds no content of a page, and it changes nothing in the dossier.
 */
export interface WriterContext {
  readonly question: string;
  readonly plan: readonly WriterQuestion[];
  /** The claims that the evidence supports and that fit the budget of the context, from the best evidence to the least good. */
  readonly findings: readonly WriterFinding[];
  /** The claims on which the evidence disagrees: passages support them and passages contradict them. The budget keeps each one. */
  readonly conflicts: readonly WriterFinding[];
  /** The tables of the dossier that fit the budget of the context, in the order of the dossier. */
  readonly tables: readonly WriterTable[];
  /** The calculations of the dossier that fit the budget of the context. */
  readonly calculations: readonly WriterCalculation[];
  /** The unresolved items of the dossier that fit the budget of the context, from the most important. */
  readonly unresolved: readonly UnresolvedItem[];
  /** The number of items of each part that do not fit the budget of the context. */
  readonly omitted: Readonly<Record<OmittedGroup, number>>;
  /**
   * The citation index of the context: each page that the context cites, in the order of the index of the dossier.
   * The identifiers are those of `sourcesFromDossier(dossier)`. The index of the context can be a subset of that index,
   * and each identifier of the subset is the identifier of the index of the dossier.
   */
  readonly sources: readonly ReportSource[];
}

const once = (citations: readonly string[]): string[] => [...new Set(citations)];

/** The text on one line: a line break in a passage or in a cell is a space. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ');
}

/** The host of a link, or the link itself when it has no host that a reader can parse. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The citations in the form of a report, such as `[S1] [S3]`. */
const citationsText = (citations: readonly string[]): string => citations.map((citation) => `[${citation}]`).join(' ');

function findingLines(plan: readonly WriterQuestion[], finding: Pick<WriterFinding, 'claim' | 'support' | 'against'>): string[] {
  const { claim } = finding;
  const numbers = plan.filter((question) => claim.requiredQuestionIds.includes(question.id));
  const marks = [
    claim.kind,
    ...(claim.asOf === undefined ? [] : [`as of ${claim.asOf}`]),
    ...(claim.qualifiers ?? []),
    ...(numbers.length === 0 ? [] : [`answers ${numbers.map((question) => `Q${question.number}`).join(', ')}`]),
  ];
  const supports = citationsText(once(finding.support.map((item) => item.citation)));
  const contradicts = citationsText(once(finding.against.map((item) => item.citation)));
  return [
    `- ${oneLine(claim.text)} (${marks.join('; ')}) ${
      finding.against.length === 0 ? supports : `the evidence supports it ${supports} and contradicts it ${contradicts}`
    }`,
    ...finding.support.map((item) => `  ${item.citation}: "${oneLine(item.passage.text)}"`),
    ...finding.against.map((item) => `  ${item.citation} contradicts it: "${oneLine(item.passage.text)}"`),
  ];
}

const STATE_TEXT: Readonly<Record<CoverageState, string>> = { covered: 'covered', partial: 'partly covered', missing: 'no evidence' };

/** The text of a cell of a table in a Markdown table: a pipe is a part of the cell, and a line break is a space. */
function cellOf(text: string): string {
  return oneLine(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function tableLines({ table, rowCitations }: WriterTable): string {
  return (
    `### ${oneLine(table.title)}\n` +
    `| ${[...table.columns, 'Citations'].map(cellOf).join(' | ')} |\n` +
    `| ${table.columns.map(() => '---').join(' | ')} | --- |\n` +
    table.rows.map((row, index) => `| ${[...row, citationsText(rowCitations[index] ?? [])].map(cellOf).join(' | ')} |`).join('\n')
  );
}

function calculationLine({ calculation, citations }: WriterCalculation): string {
  return `- ${oneLine(calculation.output)}${calculation.units === undefined ? '' : ` ${oneLine(calculation.units)}`}: ${oneLine(calculation.snippet)} ${citationsText(citations)}`;
}

const unresolvedLine = (item: UnresolvedItem): string => `- ${oneLine(item.description)}`;

/**
 * The characters of a text for the budget. A character of the ASCII range counts one. Each other character counts 6,
 * because the estimate of the adapter of the provider counts 2 tokens for it and 3 characters make a token.
 */
function charactersOf(text: string): number {
  if (!/[^\x00-\x7f]/u.test(text)) return text.length;
  let characters = 0;
  for (const character of text) characters += character.charCodeAt(0) < 0x80 ? 1 : 6;
  return characters;
}

/** The size of the lines of an item in its block: the characters of each line and one character for the line break before it. */
const sizeOf = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + charactersOf(line) + 1, 0);

/** The citations that a provenance names: the sources of its `sourceIds`, and the sources of the passages of the claim of its `claimId`. */
function citationsOfProvenance(
  provenance: ValueProvenance,
  citationOfSource: ReadonlyMap<Id, string>,
  linksOf: ReadonlyMap<Id, ClaimLinks>,
): string[] {
  const links = provenance.claimId === undefined ? undefined : linksOf.get(provenance.claimId);
  return once([
    ...(provenance.sourceIds ?? []).map((sourceId) => citationOfSource.get(sourceId) ?? ''),
    ...(links?.supports ?? []).map((link) => link.citation),
  ].filter((citation) => citation !== ''));
}

/** A finding before its selection, with the characters that its lines take in the context. */
type Candidate = Omit<WriterFinding, 'rank'> & { readonly size: number };

/**
 * Makes the context of the writer of a frozen dossier: a projection that reads the dossier and changes nothing in it.
 * A call without a research mode gets the budget of Deep. `contextTokens` is the budget of the run in tokens; a call
 * without it gets the budget of the mode.
 */
export function writerContextOf(dossier: ResearchDossier, mode: ResearchMode = 'deep', contextTokens: number = WRITER_CONTEXT_TOKENS[mode]): WriterContext {
  const budget = contextTokens * CHARACTERS_PER_TOKEN;
  const index = sourcesFromDossier(dossier);
  // Each capture of a page gives the identifier of the page.
  const citationOfSource = new Map(dossier.citations.map((citation) => [citation.sourceId, citation.citationId]));
  const passageOf = new Map(dossier.passages.map((passage) => [passage.id, passage]));
  const linksOf = claimLinksByClaim(dossier);
  const withPassages = (links: readonly ClaimEvidence[]): WriterEvidence[] =>
    links.flatMap((link) => {
      const passage = passageOf.get(link.passageId);
      return passage === undefined ? [] : [{ citation: link.citation, passage }];
    });

  const stateOf = new Map(dossier.coverage.map((entry) => [entry.requiredQuestionId, entry.state]));
  const plan: WriterQuestion[] = dossier.plan.requiredQuestions.map((question, position) => ({
    id: question.id,
    number: position + 1,
    text: question.text,
    importance: question.importance,
    state: stateOf.get(question.id) ?? 'missing',
  }));
  const candidateOf = (claim: ResearchClaim): Candidate => {
    const links = linksOf.get(claim.id);
    const finding = { claim, support: withPassages(links?.supports ?? []), against: withPassages(links?.contradicts ?? []) };
    return { ...finding, size: sizeOf(findingLines(plan, finding)) };
  };
  // The rank reads the source tier and the independence of the links that support each claim, as the dossier stores them.
  const supportOf = new Map<Id, ClaimEvidenceLink[]>();
  for (const link of dossier.links) {
    if (link.relation !== 'supports') continue;
    const links = supportOf.get(link.claimId);
    if (links === undefined) supportOf.set(link.claimId, [link]);
    else links.push(link);
  }
  const rank = { plan, supportOf, evidence: indexEvidence(dossier.sources, dossier.passages) };

  let used = 0;
  /** Takes the budget for an item when it fits under `limit`. */
  const take = (size: number, limit: number): boolean => {
    if (used + size > limit) return false;
    used += size;
    return true;
  };

  // A conflict states what the evidence disagrees on, so the budget keeps each one, from the best evidence. A claim that
  // is open or refuted is no statement that the evidence supports or contests.
  const contested = dossier.claims
    .filter((claim) => claim.status === 'contested')
    .map(candidateOf)
    .filter((item) => item.support.length > 0 && item.against.length > 0);
  const conflicts = selectByRank(contested, rank, Number.POSITIVE_INFINITY).selected;
  for (const conflict of conflicts) used += conflict.size;
  const limitOfData = Math.max(used, Math.floor(budget / 2));

  const omitted: Record<OmittedGroup, number> = { tables: 0, calculations: 0, unresolved: 0, findings: 0 };
  const tables: WriterTable[] = [];
  for (const table of dossier.structuredTables ?? []) {
    const item: WriterTable = {
      table,
      rowCitations: (table.cellProvenance ?? []).map((row) =>
        once(row.flatMap((cell) => (cell === null ? [] : citationsOfProvenance(cell, citationOfSource, linksOf)))),
      ),
    };
    if (take(sizeOf([tableLines(item)]), limitOfData)) tables.push(item);
    else omitted.tables += 1;
  }
  const calculations: WriterCalculation[] = [];
  for (const calculation of dossier.derivedCalculations ?? []) {
    const item: WriterCalculation = {
      calculation,
      citations: once(calculation.inputRefs.flatMap((claimId) => citationsOfProvenance({ claimId }, citationOfSource, linksOf))),
    };
    if (take(sizeOf([calculationLine(item)]), limitOfData)) calculations.push(item);
    else omitted.calculations += 1;
  }
  // The unresolved items follow their importance, so the items that matter most get the budget first. Items with the
  // same importance keep the order of the dossier.
  const unresolved: UnresolvedItem[] = [];
  for (const item of [...dossier.unresolved].sort((left, right) => right.importance - left.importance)) {
    if (take(sizeOf([unresolvedLine(item)]), limitOfData)) unresolved.push(item);
    else omitted.unresolved += 1;
  }
  // The findings follow the rank of their evidence, and a finding that does not fit stays out. A claim that is open,
  // contested or refuted is no statement that the evidence supports.
  const supported = dossier.claims
    .filter((claim) => claim.status === 'supported')
    .map(candidateOf)
    .filter((item) => item.support.length > 0);
  const ranked = selectByRank(supported, rank, budget - used);
  const findings: readonly WriterFinding[] = ranked.selected;
  omitted.findings = ranked.omitted;

  // The index of the context has each source that the context cites: by a finding, a conflict, a table or a calculation.
  const citedIds = new Set<string>();
  const note = (citations: readonly string[]): void => {
    for (const citation of citations) citedIds.add(citation);
  };
  for (const finding of [...conflicts, ...findings]) {
    note(finding.support.map((item) => item.citation));
    note(finding.against.map((item) => item.citation));
  }
  for (const table of tables) for (const row of table.rowCitations) note(row);
  for (const calculation of calculations) note(calculation.citations);

  return {
    question: dossier.question,
    plan,
    findings,
    conflicts,
    tables,
    calculations,
    unresolved,
    omitted: Object.freeze({ ...omitted }),
    sources: index.filter((source) => citedIds.has(source.citationId)),
  };
}

/** The lines that state how many items the budget left out of a block. */
const leftOut = (count: number, noun: string): string[] =>
  count === 0 ? [] : [`The budget of this context left out ${count} more ${noun}${count === 1 ? '' : 's'}.`];

/**
 * The context of the writer as blocks of data: a label and a text for each part that has content. A part that the
 * budget cut starts with the count of its items that stayed out. The request of the writer puts each block between the
 * marks of `dataOf`.
 */
export function writerContextBlocks(context: WriterContext): readonly Readonly<[label: string, content: string]>[] {
  const { omitted } = context;
  const blocks: readonly Readonly<[string, string]>[] = [
    ['research question', context.question],
    [
      'research plan',
      context.plan
        .map((question) => `- Q${question.number} (importance ${question.importance}; ${STATE_TEXT[question.state]}): ${oneLine(question.text)}`)
        .join('\n'),
    ],
    [
      'citation index',
      context.sources.map((source) => `- ${source.citationId}: ${oneLine(source.title)} (${hostOf(source.url)})`).join('\n'),
    ],
    ...(context.findings.length + omitted.findings === 0
      ? []
      : ([
          [
            'supported findings',
            [...leftOut(omitted.findings, 'supported claim'), ...context.findings.flatMap((finding) => findingLines(context.plan, finding))].join(
              '\n',
            ),
          ],
        ] as const)),
    ...(context.conflicts.length === 0
      ? []
      : ([
          [
            'contested findings (the evidence disagrees; report each side)',
            context.conflicts.flatMap((conflict) => findingLines(context.plan, conflict)).join('\n'),
          ],
        ] as const)),
    ...(context.tables.length + omitted.tables === 0
      ? []
      : ([
          [
            'tables (deterministic; a report keeps them with the citations of their rows)',
            [...leftOut(omitted.tables, 'table'), ...context.tables.map(tableLines)].join('\n'),
          ],
        ] as const)),
    ...(context.calculations.length + omitted.calculations === 0
      ? []
      : ([['calculations of the research', [...leftOut(omitted.calculations, 'calculation'), ...context.calculations.map(calculationLine)].join('\n')]] as const)),
    ...(context.unresolved.length + omitted.unresolved === 0
      ? []
      : ([
          [
            'unresolved items (the evidence does not settle them)',
            [...leftOut(omitted.unresolved, 'unresolved item'), ...context.unresolved.map(unresolvedLine)].join('\n'),
          ],
        ] as const)),
  ];
  return blocks;
}
