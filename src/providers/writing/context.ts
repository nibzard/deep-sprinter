import type {
  CoverageState,
  DerivedCalculation,
  EvidencePassage,
  ResearchClaim,
  ResearchDossier,
  StructuredTable,
  UnresolvedItem,
  ValueProvenance,
} from '../../research/evidence/index';
import type { Id } from '../../research/runs/index';
import { claimLinksByClaim, sourcesFromDossier, type ClaimEvidence, type ClaimLinks, type ReportSource } from '../../research/reports/index';

/**
 * The characters of the evidence that the context of the writer holds at most: about 50K tokens at 3 characters for a
 * token, which is the top of the range of spec.md §5.3. One budget holds the lines and the passages of the conflicts, the
 * findings, the tables, the calculations and the unresolved items:
 * - The budget keeps each conflict, because a report must state on what the evidence disagrees. Many conflicts can put
 *   the context above the budget.
 * - The tables, the calculations and the unresolved items take at most one half of the budget, so the findings get the
 *   other half at least.
 * - The findings follow in the order of the dossier, and a finding that does not fit stays out.
 * Each block of the context states how many items the budget left out. spec.md §5.3 asks for an order by a rank; T041
 * replaces the order of the dossier with that rank.
 */
export const WRITER_CONTEXT_CHARS = 150_000;

/** The parts of the context that its budget can leave out. */
export const OMITTED_GROUPS = ['tables', 'calculations', 'unresolved', 'findings'] as const;
export type OmittedGroup = (typeof OMITTED_GROUPS)[number];

/** A passage of a captured source, with the identifier that a report cites for it. */
export interface WriterEvidence {
  /** `S1`, `S2`…: the identifier of the source of the passage in the citation index of the dossier. */
  readonly citation: string;
  readonly passage: EvidencePassage;
}

/** A claim with the passages that support it and the passages that contradict it. */
export interface WriterFinding {
  readonly claim: ResearchClaim;
  readonly support: readonly WriterEvidence[];
  readonly against: readonly WriterEvidence[];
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
 * What a report writer gets of a frozen dossier (spec.md §5.3: the `WriterContext`). The dossier stays the complete
 * record; the context is the part that the writer reads.
 */
export interface WriterContext {
  readonly question: string;
  readonly plan: readonly WriterQuestion[];
  /** The claims that the evidence supports and that fit the budget of the context, in the order of the dossier. */
  readonly findings: readonly WriterFinding[];
  /** The claims on which the evidence disagrees: passages support them and passages contradict them. */
  readonly conflicts: readonly WriterFinding[];
  /** The tables of the dossier that fit the budget of the context, in the order of the dossier. */
  readonly tables: readonly WriterTable[];
  /** The calculations of the dossier that fit the budget of the context. */
  readonly calculations: readonly WriterCalculation[];
  /** The unresolved items of the dossier that fit the budget of the context. */
  readonly unresolved: readonly UnresolvedItem[];
  /** The number of items of each part that do not fit the budget of the context. */
  readonly omitted: Readonly<Record<OmittedGroup, number>>;
  /**
   * The citation index of the context: each source that the context cites, in the order of the index of the dossier.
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

function findingLines(plan: readonly WriterQuestion[], finding: WriterFinding): string[] {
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

/** The size of the lines of an item in its block: one character for each line break before a line. */
const sizeOf = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + line.length + 1, 0);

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

/** Makes the context of the writer of a frozen dossier. */
export function writerContextOf(dossier: ResearchDossier): WriterContext {
  const index = sourcesFromDossier(dossier);
  const citationOfSource = new Map(index.map((source) => [source.sourceId, source.citationId]));
  const passageOf = new Map(dossier.passages.map((passage) => [passage.id, passage]));
  const linksOf = claimLinksByClaim(dossier);
  const withPassages = (links: readonly ClaimEvidence[]): WriterEvidence[] =>
    links.flatMap((link) => {
      const passage = passageOf.get(link.passageId);
      return passage === undefined ? [] : [{ citation: link.citation, passage }];
    });

  const findingOf = (claim: ResearchClaim): WriterFinding => {
    const links = linksOf.get(claim.id);
    return { claim, support: withPassages(links?.supports ?? []), against: withPassages(links?.contradicts ?? []) };
  };
  const stateOf = new Map(dossier.coverage.map((entry) => [entry.requiredQuestionId, entry.state]));
  const plan: WriterQuestion[] = dossier.plan.requiredQuestions.map((question, position) => ({
    id: question.id,
    number: position + 1,
    text: question.text,
    importance: question.importance,
    state: stateOf.get(question.id) ?? 'missing',
  }));
  const findingSize = (finding: WriterFinding): number => sizeOf(findingLines(plan, finding));
  let used = 0;
  /** Takes the budget for an item when it fits under `limit`. */
  const take = (size: number, limit: number): boolean => {
    if (used + size > limit) return false;
    used += size;
    return true;
  };

  // A conflict states what the evidence disagrees on, so the budget keeps each one. A claim that is open or refuted is
  // no statement that the evidence supports or contests.
  const conflicts = dossier.claims
    .filter((claim) => claim.status === 'contested')
    .map(findingOf)
    .filter((finding) => finding.support.length > 0 && finding.against.length > 0);
  for (const conflict of conflicts) used += findingSize(conflict);
  const limitOfData = Math.max(used, Math.floor(WRITER_CONTEXT_CHARS / 2));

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
  const unresolved: UnresolvedItem[] = [];
  for (const item of dossier.unresolved) {
    if (take(sizeOf([unresolvedLine(item)]), limitOfData)) unresolved.push(item);
    else omitted.unresolved += 1;
  }
  // The findings follow in the order of the dossier, and a finding that does not fit stays out.
  const findings: WriterFinding[] = [];
  for (const claim of dossier.claims) {
    // A claim that is open or refuted is no statement that the evidence supports.
    if (claim.status !== 'supported') continue;
    const finding = findingOf(claim);
    if (finding.support.length === 0) continue;
    if (take(findingSize(finding), WRITER_CONTEXT_CHARS)) findings.push(finding);
    else omitted.findings += 1;
  }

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
