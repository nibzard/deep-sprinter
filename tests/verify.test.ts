import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { TaskContext } from 'absurd-sdk';
import pg from 'pg';
import openapiDocument from '../src/api/openapi.json';
import { createPrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { migrate, PostgresRunStore, PostgresStore } from '../src/persistence/index';
import type { ClaimEvidenceLink, DerivedCalculation, EvidencePassage, ResearchClaim, ResearchDossier, SourceSnapshot, StructuredTable } from '../src/research/evidence/index';
import { citationIndexFor, createEvidenceLedger, freezeDossier } from '../src/research/evidence/index';
import {
  HEDGE_CONTRADICTED,
  HEDGE_UNSUPPORTED,
  REPORT_HEADINGS,
  STATEMENTS_PER_REQUEST,
  afterEscalation,
  afterScreening,
  buildFallbackDraft,
  buildReportArtifact,
  extractStatements,
  frameFromDossier,
  patchClaims,
  passageOf,
  reassembleDraft,
  reportSections,
  sourcesFromDossier,
  verificationStatus,
  type ClaimPass,
  type ClaimVerdict,
  type DraftStatement,
  type LocatedStatement,
  type ReportArtifact,
  type ReportChunk,
  type ReportDraft,
  type UnsupportedClaim,
} from '../src/research/reports/index';
import { finalizationReserveOf, type ResearchRun } from '../src/research/runs/index';
import {
  ProviderError,
  createJevDecisionProvider,
  skippedCitation,
  writeReport,
  type CallContext,
  type CitationInput,
  type GenerationModel,
  type GenerationRequest,
  type ReportWriter,
  type ReportWriters,
  type WriterDraft,
} from '../src/providers/index';
import {
  InMemoryRunStore,
  ServiceError,
  createResearchService,
  type DeploymentConfiguration,
  type ResearchService,
  type RunEvent,
  type StoredTask,
  type TaskOutcome,
} from '../src/service/index';
import type { WorkerDecisions } from '../src/worker/decisions';
import { createJobHandler, createResearchLoop, jobTaskKey, type WorkerProviders } from '../src/worker/index';
import { TERMINAL_REASONS } from '../src/worker/research-loop';
import { checkClaims, MAX_ESCALATIONS } from '../src/worker/report-verification';
import { OPERATIONS_CONFIGURATION, WORKER_SETTINGS, type WorkerLog } from '../src/worker/settings';

// The pass of `research.verify` on the claims of a report (spec.md §5.3, §7.3, §13.5). No test reaches a provider: the
// screening comes from a decision of a fixture, and the research model and the writer are models of a fixture. The
// first blocks read the rules of the report domain. The later blocks run the job of the verification on the store of
// the memory.

const RUN = 'run_verify_test';
const OWNER = 'owner_alice';
const FROZEN = '2026-12-03T03:00:00.000Z';
const QUESTION = 'What does a two-axle vehicle pay to cross the Golden Gate Bridge?';
const DISTRICT_TEXT = 'The toll for a two-axle vehicle is $9.75.';
const NEWS_TEXT = 'A two-axle vehicle pays $9.75 to cross the bridge.';
const REVENUE_TEXT = 'Toll revenue reached $95 million in 2023 and $25 million in 2024.';
const BLOG_TEXT = 'A two-axle vehicle paid $7 to cross the bridge in 2019.';

const claimOf = (id: string, text: string, status: ResearchClaim['status'], requiredQuestionIds: readonly string[], patch: Partial<ResearchClaim> = {}): ResearchClaim => ({
  id, runId: RUN, version: 1, text, kind: 'fact', status, requiredQuestionIds: [...requiredQuestionIds], branchIds: [], evidenceIds: [], contradictionGroupIds: [], ...patch,
});
const evidencePassage = (id: string, sourceId: string, text: string): EvidencePassage => ({ id, sourceId, text });
const linkOf = (claimId: string, passageId: string, relation: ClaimEvidenceLink['relation'] = 'supports'): ClaimEvidenceLink => ({ claimId, passageId, relation });
const snapshotOf = (id: string, title: string, url: string): SourceSnapshot => ({
  id, runId: RUN, url, canonicalUrl: url, title, retrievedAt: FROZEN, provider: 'fixture', captureType: 'full_content', contentHash: `hash_${id}`, contentRef: `content/${RUN}/${id}`,
});

/** A table of the tolls and a calculation of the revenue, as the context of a writer states them. */
const TOLLS_TABLE: StructuredTable = {
  id: 'table_tolls',
  title: 'Tolls by vehicle',
  columns: ['Vehicle', 'Toll'],
  rows: [['Two axles', '$9.75'], ['Carpool', '$0']],
  cellProvenance: [[{ claimId: 'c_toll' }, { claimId: 'c_toll' }], [{ sourceIds: ['src_c'] }, { sourceIds: ['src_c'] }]],
};
const REVENUE_CALCULATION: DerivedCalculation = {
  id: 'calc_revenue',
  snippet: '95000000 + 25000000',
  inputRefs: ['c_revenue'],
  units: 'USD',
  runtimeVersion: '1',
  output: '120000000',
};

/**
 * The frozen dossier of the tests. S1 is the district, S2 is the newspaper, S3 is a page that no passage of a claim
 * cites, and S4 is a blog. The claim of the toll answers two questions, so the fallback report states it under each of
 * them and in its executive summary.
 */
function dossierOf(runId: string = RUN, patch: Partial<ResearchDossier> = {}): ResearchDossier {
  const sources = [
    snapshotOf('src_b', 'District toll page', 'https://goldengate.org/toll'),
    snapshotOf('src_a', 'Bay News: the toll in 2026', 'https://www.baynews.com/toll-2026'),
    snapshotOf('src_c', 'FasTrak carpool rules', 'https://www.bayareafastrak.org/en/carpool.dor'),
    snapshotOf('src_d', 'A blog on the toll in 2019', 'https://blog.example.org/toll-2019'),
  ];
  const own = <T extends { readonly runId: string }>(record: T): T => ({ ...record, runId });
  return {
    runId,
    version: 1,
    frozenAt: FROZEN,
    question: QUESTION,
    plan: {
      question: QUESTION,
      requiredQuestions: [
        { id: 'q_toll', text: 'What is the toll?', importance: 3 },
        { id: 'q_revenue', text: 'What was the revenue?', importance: 1 },
        { id: 'q_history', text: 'How did the toll change?', importance: 1 },
      ],
      branches: [],
    },
    claims: [
      claimOf('c_toll', 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.', 'supported', ['q_toll', 'q_history']),
      claimOf('c_revenue', 'Toll revenue reached $120 million in 2024.', 'supported', ['q_revenue'], { asOf: '2024' }),
      claimOf('c_history', 'The toll was $7 in 2019.', 'contested', ['q_history']),
      claimOf('c_open', 'The toll will rise in 2027.', 'open', ['q_history']),
      claimOf('c_carpool', 'Carpools cross for free.', 'supported', ['q_toll']),
    ].map(own),
    passages: [
      evidencePassage('p_district', 'src_b', DISTRICT_TEXT),
      evidencePassage('p_news', 'src_a', NEWS_TEXT),
      evidencePassage('p_revenue', 'src_b', REVENUE_TEXT),
      evidencePassage('p_blog', 'src_d', BLOG_TEXT),
    ],
    links: [
      linkOf('c_toll', 'p_district'),
      linkOf('c_toll', 'p_news'),
      linkOf('c_revenue', 'p_revenue'),
      linkOf('c_history', 'p_blog'),
      linkOf('c_history', 'p_district', 'contradicts'),
    ],
    sources: sources.map(own),
    structuredTables: [TOLLS_TABLE],
    derivedCalculations: [REVENUE_CALCULATION],
    contradictionGroups: [],
    unresolved: [{ description: 'The toll for carpools in 2026 is not public.', importance: 1 }],
    coverage: [
      { requiredQuestionId: 'q_toll', state: 'covered' },
      { requiredQuestionId: 'q_revenue', state: 'covered' },
      { requiredQuestionId: 'q_history', state: 'partial' },
    ],
    citations: citationIndexFor(sources),
    verdicts: [],
    stopReason: 'sufficient',
    ...patch,
  };
}

/** A draft of a writer with each kind of line: prose, bullets, a table, a calculation, a recommendation and a code block. */
const DRAFT = [
  '# The toll of the Golden Gate Bridge',
  '',
  '## Executive summary',
  '',
  'A two-axle vehicle pays $9.75 [S1]. Revenue reached $120 million [S1] [S2]. The evidence disagrees on 2019 [S4].',
  '',
  '## Direct answer',
  '',
  'Each statement below cites the sources that support it.',
  '',
  '### The toll',
  '',
  '- The toll is $9.75 for two axles [S1] [S2].',
  '- 120000000 USD: 95000000 + 25000000 [S1].',
  '- Carpools cross for free.',
  '',
  '### The revenue',
  '',
  '| Year | Revenue | Citations |',
  '| --- | --- | --- |',
  '| 2024 | $120 million | [S1] [S2] |',
  '| Two axles | $9.75 | [S1] |',
  '',
  'Revenue reached $120 million in 2024.',
  '',
  '## Analysis',
  '',
  'The toll was $7 in 2019 [S4]. Fees apply [S3]. The toll rose in 2019 and again in 2024 [S4] [S1], and the district expects more.',
  '',
  '```text',
  'A code block states $9.75 [S1].',
  '```',
  '',
  'Recommendation: Read the page of the district before the crossing [S1].',
  '',
  '## Caveats',
  '',
  'A caveat of the writer with a citation [S1].',
].join('\n');

const statementOf = (text: string, citations: readonly string[], flags: Partial<DraftStatement> = {}): DraftStatement => ({
  text,
  citations,
  kind: 'single',
  material: false,
  conclusion: false,
  ...flags,
});

const verdictsOf = (statements: readonly LocatedStatement[], verdictByStatement: Record<string, ClaimVerdict>): (key: string) => ClaimVerdict | undefined => {
  const verdicts = new Map(statements.map(({ key, statement }) => [key, verdictByStatement[statement.text]]));
  return (key) => verdicts.get(key);
};

const claimsOf = (unsupported: readonly UnsupportedClaim[]): unknown[] =>
  unsupported.map(({ text, relation, material, resolved, conclusion }) => ({ text, relation, material, resolved, ...(conclusion === undefined ? {} : { conclusion }) }));

describe('the statements of a draft: acceptance 1', () => {
  test('a statement is the text from the start of its sentence to its citations, with each citation that only whitespace separates', () => {
    const found = extractStatements(DRAFT, dossierOf());
    expect(found.map(({ statement }) => ({ text: statement.text, citations: statement.citations, kind: statement.kind, material: statement.material, conclusion: statement.conclusion }))).toEqual([
      statementOf('A two-axle vehicle pays $9.75', ['S1'], { kind: 'single', material: true, conclusion: true }),
      statementOf('Revenue reached $120 million', ['S1', 'S2'], { kind: 'synthesis', material: true, conclusion: true }),
      statementOf('The evidence disagrees on 2019', ['S4'], { kind: 'single', material: true, conclusion: true }),
      // A bullet that ends with its citations is one statement.
      statementOf('The toll is $9.75 for two axles', ['S1', 'S2'], { kind: 'synthesis', material: true }),
      statementOf('120000000 USD: 95000000 + 25000000', ['S1'], { kind: 'calculated', material: true }),
      statementOf('The toll was $7 in 2019', ['S4'], { kind: 'single' }),
      statementOf('Fees apply', ['S3'], { kind: 'single' }),
      statementOf('The toll rose in 2019 and again in 2024', ['S4', 'S1'], { kind: 'synthesis' }),
    ]);
  });

  test('the lines of a code block, a table, a heading, a recommendation and a section of caveats state no claim, and a citation in inline code is text', () => {
    const text = [
      '# Title',
      '',
      '## Executive summary',
      '',
      'The toll is $9.75 [S1].',
      '',
      'The code `npm run x [S1]` is no citation, and an escaped bracket \\[S2\\] is text [S2].',
      '',
      '## Direct answer',
      '',
      '| Vehicle | Toll |',
      '| --- | --- |',
      '| Two axles | $9.75 [S1] |',
      '',
      '```md',
      'A heading in code states $9.75 [S1].',
      '```',
      '',
      '### A sub-heading of the answer [S1]',
      '',
      'Recommendation: Read the page of the district [S1].',
      '',
      'A statement after the recommendation [S2].',
      '',
      '## Caveats',
      '',
      'A caveat of the writer [S1].',
      '',
      '## Coverage limitation',
      '',
      'A limitation of the writer [S1].',
      '',
      '## Sources',
      '',
      'A source that the writer lists [S1].',
      '',
      '## Background',
      '',
      'A statement of another section [S1].',
    ].join('\n');
    const found = extractStatements(text, dossierOf());
    expect(found.map(({ statement }) => [statement.text, statement.citations, statement.material, statement.conclusion])).toEqual([
      ['The toll is $9.75', ['S1'], true, true],
      // The inline code is a part of the sentence that states the claim.
      ['The code `npm run x [S1]` is no citation, and an escaped bracket \\[S2\\] is text', ['S2'], true, true],
      ['A statement after the recommendation', ['S2'], true, false],
      ['A statement of another section', ['S1'], false, false],
    ]);
  });

  test('a statement that follows another in the same sentence starts at its conjunction, and a long bullet is not a statement', () => {
    const text = [
      '## Executive summary',
      '',
      'Tolls rose 10% in 2024 [S1], while latency fell 5% [S2].',
      '',
      `1. Numbered list item one [S1]`,
      `> A blockquote states a toll of $9.75 [S1].`,
      `- ${'A long statement with no end. '.repeat(120)}[S1].`,
      '',
      '## Direct answer',
      '',
      'A: The answer is $9.75 [S1].',
    ].join('\n');
    const found = extractStatements(text, dossierOf());
    expect(found.map(({ statement }) => [statement.text, statement.citations])).toEqual([
      ['Tolls rose 10% in 2024', ['S1']],
      ['latency fell 5%', ['S2']],
      ['Numbered list item one', ['S1']],
      ['A blockquote states a toll of $9.75', ['S1']],
      // The first citations of a line that end the line state its whole content, with the label of the line.
      ['A: The answer is $9.75', ['S1']],
    ]);
  });

  test('the same statement with the same citations on several lines is one claim with one line for each: the claim of a fallback report that answers two questions', () => {
    const dossier = dossierOf();
    const built = buildFallbackDraft(dossier, 1);
    expect(built.success).toBe(true);
    if (!built.success) return;
    const text = built.value.text;
    // The summary states the claim once, and the direct answer states it under each question that it answers.
    const lines = text.split('\n').filter((line) => line.includes('The Golden Gate Bridge toll for a two-axle vehicle is $9.75.'));
    expect(lines).toHaveLength(3);
    const found = extractStatements(text, dossier);
    const toll = found.find(({ statement }) => statement.text.startsWith('The Golden Gate Bridge toll'));
    expect(toll?.lines).toHaveLength(3);
    expect(toll?.statement).toMatchObject({ material: true, conclusion: true, kind: 'synthesis', citations: ['S1', 'S2'] });
    // Each line of the claim is in the executive summary or in the direct answer.
    const sections = reportSections(text);
    for (const line of toll?.lines ?? []) {
      const heading = sections.filter((section) => text.indexOf(`## ${section.heading}`) <= line.lineStart).at(-1)?.heading;
      expect(['Executive summary', 'What is the toll?', 'How did the toll change?']).toContain(heading ?? '');
    }
  });
});

describe('the passage that a statement cites: acceptance 3', () => {
  test('a statement reads each passage of each source that it cites, and a statement of a calculation reads the lineage of the calculation', () => {
    const dossier = dossierOf();
    const statements = extractStatements(DRAFT, dossier).map(({ statement }) => statement);
    const single = statements[0];
    const synthesis = statements[1];
    const calculated = statements[4];
    if (single === undefined || synthesis === undefined || calculated === undefined) throw new Error('The draft has fewer statements than the fixture.');
    expect(passageOf(dossier, single)).toBe(`${DISTRICT_TEXT}\n${REVENUE_TEXT}`);
    // The passages stand in the order of the citations.
    expect(passageOf(dossier, synthesis)).toBe(`${DISTRICT_TEXT}\n${REVENUE_TEXT}\n${NEWS_TEXT}`);
    expect(passageOf(dossier, calculated)).toBe(
      [
        DISTRICT_TEXT,
        REVENUE_TEXT,
        'Calculation: 95000000 + 25000000 = 120000000 USD',
        'Input claim: Toll revenue reached $120 million in 2024.',
        `S1: ${REVENUE_TEXT}`,
      ].join('\n'),
    );
  });

  test('a statement reads each passage of its sources up to the limit of a passage of the decision provider, and the limit keeps a pair of a surrogate whole', () => {
    const long = `${'a'.repeat(49_999)}😀${'b'.repeat(10)}`;
    const dossier = dossierOf(RUN, { passages: [...dossierOf().passages.filter(({ sourceId }) => sourceId !== 'src_a'), evidencePassage('p_long', 'src_a', long)] });
    const [statement] = extractStatements('## Executive summary\n\nThe toll is $9.75 [S2].', dossier);
    if (statement === undefined) throw new Error('The draft states one statement.');
    // `S2` is the source `src_a`. The limit of a passage ends at the first unit of the pair, and the cut keeps the pair whole.
    const passage = passageOf(dossier, statement.statement);
    expect(passage).toHaveLength(49_999);
    expect(passage.endsWith('a')).toBe(true);
    expect([...passage].every((character) => character.codePointAt(0) !== 0xfffd)).toBe(true);
    // A passage under the limit comes whole, with the passage of the other source of the statement after it.
    expect(passageOf(dossierOf(), statementOf('A claim of two sources', ['S1', 'S2']))).toBe(`${DISTRICT_TEXT}\n${REVENUE_TEXT}\n${NEWS_TEXT}`);
  });

  test('a source without a passage gives the rows of the tables that cite it, and a statement that cites no passage and no table has no passage', () => {
    const dossier = dossierOf();
    const [fees] = extractStatements('## Direct answer\n\nFees apply [S3].\n\nNothing [S4].', dossier).map(({ statement }) => statement);
    expect(passageOf(dossier, fees)).toBe('Row: Carpool | $0');
    const bare = dossierOf(RUN, { structuredTables: [], derivedCalculations: [] });
    const [nothing] = extractStatements('## Direct answer\n\nNothing [S3].', bare).map(({ statement }) => statement);
    expect(passageOf(bare, nothing)).toBe('');
  });
});

describe('the verdict after the screening: acceptance 2 and 3', () => {
  const single = { text: 'A two-axle vehicle pays $9.75', citations: ['S1'], kind: 'single', material: true, conclusion: false } as const;
  const synthesis = { ...single, citations: ['S1', 'S2'], kind: 'synthesis' } as const;
  const calculated = { ...single, kind: 'calculated' } as const;
  const screening = (source: 'decision_provider' | 'deterministic_filter' | 'research_model' | 'skipped', label: 'entailed' | 'not_entailed' | 'skipped', certain: boolean) => ({ source, label, certain });

  test('a certain screening of the decision provider settles a single statement, and an uncertain one goes to the research model', () => {
    expect(afterScreening(single, screening('decision_provider', 'entailed', true))).toEqual({ verdict: 'supported', escalate: false });
    expect(afterScreening(single, screening('decision_provider', 'not_entailed', true))).toEqual({ verdict: 'unsupported', escalate: false });
    expect(afterScreening(single, screening('decision_provider', 'entailed', false))).toEqual({ verdict: 'unsettled', escalate: true });
    expect(afterScreening(single, screening('decision_provider', 'not_entailed', false))).toEqual({ verdict: 'unsettled', escalate: true });
  });

  test('a synthesis and a calculation that the screening does not entail with certainty go to the research model', () => {
    expect(afterScreening(synthesis, screening('decision_provider', 'entailed', true))).toEqual({ verdict: 'supported', escalate: false });
    expect(afterScreening(synthesis, screening('decision_provider', 'not_entailed', true))).toEqual({ verdict: 'unsupported', escalate: true });
    expect(afterScreening(calculated, screening('decision_provider', 'not_entailed', true))).toEqual({ verdict: 'unsettled', escalate: true });
    expect(afterScreening(calculated, screening('decision_provider', 'entailed', false))).toEqual({ verdict: 'unsettled', escalate: true });
  });

  test('a rule in code contradicts a statement only when it finds a contradiction, and a judgment of no one is unsettled', () => {
    expect(afterScreening(single, screening('deterministic_filter', 'not_entailed', true))).toEqual({ verdict: 'contradicted', escalate: false });
    expect(afterScreening(single, screening('deterministic_filter', 'entailed', true))).toEqual({ verdict: 'supported', escalate: false });
    expect(afterScreening(synthesis, screening('skipped', 'skipped', false))).toEqual({ verdict: 'unsettled', escalate: false });
  });

  test('the verdict of the research model is final, and a passage that a rule finds to contradict the statement makes it contradicted', () => {
    expect(afterEscalation(true, false)).toBe('supported');
    expect(afterEscalation(false, false)).toBe('unsupported');
    expect(afterEscalation(false, true)).toBe('contradicted');
  });
});

describe('the controlled patch of the statements: acceptance 4 and 6', () => {
  const patchOf = (text: string, verdicts: Record<string, ClaimVerdict>, patch: Partial<ResearchDossier> = {}) => {
    const dossier = dossierOf(RUN, patch);
    const statements = extractStatements(text, dossier);
    const patched = patchClaims(text, statements, verdictsOf(statements, verdicts), dossier);
    return { ...patched, statements };
  };

  test('a statement that the evidence does not support gets a hedge before it, on each of its lines', () => {
    const patched = patchOf(DRAFT, { 'A two-axle vehicle pays $9.75': 'unsupported', 'Fees apply': 'unsupported' });
    expect(patched.text).toContain(`${HEDGE_UNSUPPORTED}A two-axle vehicle pays $9.75 [S1].`);
    expect(patched.text).toContain(`${HEDGE_UNSUPPORTED}Fees apply [S3].`);
    expect(claimsOf(patched.unsupported)).toEqual([
      { text: 'A two-axle vehicle pays $9.75', relation: 'unsupported', material: true, resolved: true, conclusion: true },
      { text: 'Fees apply', relation: 'unsupported', material: false, resolved: true },
    ]);
  });

  test('a statement that the evidence contradicts leaves its text when its sentence can lose it, and gets a hedge otherwise', () => {
    const patched = patchOf(DRAFT, {
      'A two-axle vehicle pays $9.75': 'contradicted',
      'The evidence disagrees on 2019': 'contradicted',
      'The toll is $9.75 for two axles': 'contradicted',
      'The toll rose in 2019 and again in 2024': 'contradicted',
    });
    // The two statements leave their line, and the sentence that follows them keeps its start.
    expect(patched.text).toContain('## Executive summary\n\nRevenue reached $120 million [S1] [S2].');
    // A bullet that states only the statement leaves the text with its line.
    expect(patched.text).not.toContain('The toll is $9.75 for two axles');
    expect(patched.text).toContain('- 120000000 USD: 95000000 + 25000000 [S1].');
    // Text follows the citations before the end of the sentence: the statement stays with a hedge.
    expect(patched.text).toContain(`${HEDGE_CONTRADICTED}The toll rose in 2019 and again in 2024 [S4] [S1], and the district expects more.`);
  });

  test('a statement that follows a semicolon keeps its text with a hedge, because its removal would leave the semicolon', () => {
    const text = ['## Executive summary', '', 'Revenue rose in 2023 [S1]; the toll is $9.75 [S2].', '', '## Direct answer', '', 'Revenue rose in 2023 [S1]. The toll is $9.75 [S2].'].join('\n');
    const { text: patched, statements } = patchOf(text, { 'the toll is $9.75': 'contradicted', 'The toll is $9.75': 'contradicted' });
    // The statement of the semicolon is not a sentence of its own. The statement that follows a full stop is one, and its sentence leaves the line.
    expect(patched).toBe(
      ['## Executive summary', '', `Revenue rose in 2023 [S1]; ${HEDGE_CONTRADICTED}the toll is $9.75 [S2].`, '', '## Direct answer', '', 'Revenue rose in 2023 [S1].'].join('\n'),
    );
    // The two lines state two claims: the revenue, and the toll with its two forms of text.
    expect(statements.map(({ statement }) => [statement.text, statement.material])).toEqual([
      ['Revenue rose in 2023', true], ['the toll is $9.75', true], ['The toll is $9.75', true],
    ]);
  });

  test('a calculation gets a hedge only, and a statement that no one judged stays as it is and stays open', () => {
    const patched = patchOf(DRAFT, { '120000000 USD: 95000000 + 25000000': 'contradicted', 'Revenue reached $120 million': 'unsettled' });
    expect(patched.text).toContain(`- ${HEDGE_CONTRADICTED}120000000 USD: 95000000 + 25000000 [S1].`);
    expect(patched.text).toContain('Revenue reached $120 million [S1] [S2].');
    expect(claimsOf(patched.unsupported)).toEqual([
      { text: 'Revenue reached $120 million', relation: 'unsettled', material: true, resolved: false, conclusion: true },
      { text: '120000000 USD: 95000000 + 25000000', relation: 'contradicted', material: true, resolved: true },
    ]);
  });

  test('the executive summary and the tables agree with the patch: a sentence and a row that repeat the statement get it too, and a deterministic row stays', () => {
    const patched = patchOf(DRAFT, { 'Revenue reached $120 million': 'contradicted', 'The toll is $9.75 for two axles': 'unsupported' });
    const sections = reportSections(patched.text);
    // The summary lost the statement, and the direct answer lost the sentence that repeated its numbers without a citation.
    expect(sections.find((section) => section.heading === 'Executive summary')?.content).toBe('A two-axle vehicle pays $9.75 [S1]. The evidence disagrees on 2019 [S4].');
    expect(sections.find((section) => section.heading === 'The revenue')?.content).toBe(
      ['| Year | Revenue | Citations |', '| --- | --- | --- |', '| 2024 | $120 million | [S1] [S2] *(The cited evidence contradicts this row.)* |', '| Two axles | $9.75 | [S1] |'].join('\n'),
    );
    // The row of the table of the dossier is a copy of its context. It states the toll with its own citation, and no number of the revenue.
    expect(patched.text).toContain('| Two axles | $9.75 | [S1] |');
    expect(patched.text).not.toContain('Revenue reached $120 million');
  });

  test('a removal that would leave the executive summary without text gives a hedge instead', () => {
    const text = ['## Executive summary', '', '- The toll is $9.75 [S1].', '', '## Direct answer', '', 'The toll is $9.75 [S1].'].join('\n');
    const contradicted = patchOf(text, { 'The toll is $9.75': 'contradicted' });
    // The statement is one claim on two lines. The summary keeps its text with a hedge, and the answer agrees with it.
    expect(contradicted.text).toBe(
      ['## Executive summary', '', `- ${HEDGE_CONTRADICTED}The toll is $9.75 [S1].`, '', '## Direct answer', '', `${HEDGE_CONTRADICTED}The toll is $9.75 [S1].`].join('\n'),
    );
  });

  test('a hedge or a removal of a claim of a fallback report reaches each line of the claim, so the summary and the direct answer agree', () => {
    const dossier = dossierOf();
    const built = buildFallbackDraft(dossier, 1);
    if (!built.success) throw new Error(built.error.message);
    const statement = 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.';
    const hedged = patchOf(built.value.text, { [statement]: 'unsupported' });
    expect(hedged.text.split('\n').filter((line) => line.includes(statement))).toEqual(
      [`- ${HEDGE_UNSUPPORTED}${statement} [S1] [S2]`, `- ${HEDGE_UNSUPPORTED}${statement} [S1] [S2]`, `- ${HEDGE_UNSUPPORTED}${statement} [S1] [S2]`],
    );
    // The patch of the domain gives the same hedge to the same claim that the pass patches line by line.
    const removed = patchOf(built.value.text, { [statement]: 'contradicted' });
    expect(removed.text).not.toContain(statement);
    // The other claims stay: the claim of the revenue in the summary and under its question.
    const revenue = '- Toll revenue reached $120 million in 2024. (as of 2024) [S1]';
    expect(removed.text.split('\n').filter((line) => line.startsWith('- '))).toEqual([revenue, revenue]);
    expect(removed.unsupported).toEqual([{ text: expect.stringContaining('The Golden Gate Bridge toll'), relation: 'contradicted', material: true, resolved: true, conclusion: true }]);
  });

  test('a decimal number and an abbreviation of single letters do not end a sentence, and a number that is not a year identifies a statement', () => {
    const text = [
      '## Executive summary', '',
      'The U.S. toll is $9.75 [S1]. Drivers pay $9.75 at the gate.',
      'Toll revenue rose 9.5% in 2024 [S1]. The 9.5% rise surprised the district.',
      '', '## Direct answer', '', '- The toll is $9.75 [S1].',
    ].join('\n');
    const { text: patched, statements } = patchOf(text, { 'The U.S. toll is $9.75': 'unsupported', 'Toll revenue rose 9.5% in 2024': 'unsupported' });
    // Each statement is whole: the abbreviation and the decimal number do not cut it. Each sentence that repeats a statement by its number gets the same hedge.
    expect(statements.map(({ statement }) => [statement.text, statement.material])).toEqual([
      ['The U.S. toll is $9.75', true], ['Toll revenue rose 9.5% in 2024', true], ['The toll is $9.75', true],
    ]);
    expect(patched).toBe(
      [
        '## Executive summary', '',
        `${HEDGE_UNSUPPORTED}The U.S. toll is $9.75 [S1]. ${HEDGE_UNSUPPORTED}Drivers pay $9.75 at the gate.`,
        `${HEDGE_UNSUPPORTED}Toll revenue rose 9.5% in 2024 [S1]. ${HEDGE_UNSUPPORTED}The 9.5% rise surprised the district.`,
        '', '## Direct answer', '', '- The toll is $9.75 [S1].',
      ].join('\n'),
    );
  });

  test('a full stop that a lowercase word follows does not end a sentence: an abbreviation keeps the statement whole, and its patch starts at the statement', () => {
    const text = [
      '## Executive summary', '',
      'Carpools cross for free [S3]. The operator, Acme Inc. states a toll of $8.25 [S1] [S2].',
      'Fees, discounts and others, etc. apply [S3]; tolls apply.',
      '', '## Direct answer', '', '- The operator, Acme Inc. states a toll of $8.25 [S1] [S2], and more.',
    ].join('\n');
    const { text: patched, statements } = patchOf(text, { 'The operator, Acme Inc. states a toll of $8.25': 'contradicted' });
    // Each statement is whole. The full stops of `Inc.` and of `etc.` do not cut it.
    expect(statements.map(({ statement }) => statement.text)).toEqual(['Carpools cross for free', 'The operator, Acme Inc. states a toll of $8.25', 'Fees, discounts and others, etc. apply']);
    expect(patched).toBe(
      [
        '## Executive summary', '',
        // The statement follows a sentence on its line, so its sentence leaves the line. Text follows the citations on the bullet, so the bullet gets a hedge.
        'Carpools cross for free [S3].',
        'Fees, discounts and others, etc. apply [S3]; tolls apply.',
        '', '## Direct answer', '',
        `- ${HEDGE_CONTRADICTED}The operator, Acme Inc. states a toll of $8.25 [S1] [S2], and more.`,
      ].join('\n'),
    );
  });

  test('the sweep reads no list number as a sentence, so a hedge never comes before the number of an item', () => {
    const text = [
      '## Executive summary', '',
      '3. The toll rose in 3 districts [S1]; more came.',
      '3. Fees apply [S2].',
      '', '## Direct answer', '', '- Revenue rose [S1].',
    ].join('\n');
    const { text: patched } = patchOf(text, { 'The toll rose in 3 districts': 'contradicted' });
    // The number `3` identifies the statement. The sentence of the first item gets its hedge. The number of the second item is no sentence, and the item does not change.
    expect(patched).toBe(
      [
        '## Executive summary', '',
        `3. ${HEDGE_CONTRADICTED}The toll rose in 3 districts [S1]; more came.`,
        '3. Fees apply [S2].',
        '', '## Direct answer', '', '- Revenue rose [S1].',
      ].join('\n'),
    );
  });

  test('a full stop with no space after it does not end a sentence of the sweep: a sentence with a link or a version gets its hedge before the sentence', () => {
    const text = [
      '## Executive summary', '',
      'The toll is $9.75 [S1]. See [the district page](https://goldengate.org/toll) for the toll of $9.75.',
      '', '## Direct answer', '', 'Drivers pay $9.75 at v1.2 of the schedule.',
    ].join('\n');
    const { text: patched } = patchOf(text, { 'The toll is $9.75': 'contradicted' });
    // Each sentence that repeats the statement by its number gets its hedge. The full stops of `goldengate.org` and of `v1.2` do not cut the sentences.
    expect(patched).toBe(
      [
        '## Executive summary', '',
        `${HEDGE_CONTRADICTED}The toll is $9.75 [S1]. ${HEDGE_CONTRADICTED}See [the district page](https://goldengate.org/toll) for the toll of $9.75.`,
        '', '## Direct answer', '', `${HEDGE_CONTRADICTED}Drivers pay $9.75 at v1.2 of the schedule.`,
      ].join('\n'),
    );
  });

  test('a removal leaves no fragment of a line: a statement that follows a sentence with no citation, and a sentence that shares its line, keep their text', () => {
    const text = [
      '## Executive summary', '',
      'Acme Inc. raised the toll. The toll is $9.75 [S1]. And more came.',
      'Drivers paid $7 before. Now they pay $9.75 at the gate.',
      '', '## Direct answer', '', '- Revenue rose [S1].', '- The toll is $9.75 [S1].',
    ].join('\n');
    const { text: patched } = patchOf(text, { 'The toll is $9.75': 'contradicted' });
    // The bullet is a sentence of its own, and it leaves its line. The statement after a sentence with no citation, and the second sentence of the next line, get a hedge.
    expect(patched).toBe(
      [
        '## Executive summary', '',
        `Acme Inc. raised the toll. ${HEDGE_CONTRADICTED}The toll is $9.75 [S1]. And more came.`,
        `Drivers paid $7 before. ${HEDGE_CONTRADICTED}Now they pay $9.75 at the gate.`,
        '', '## Direct answer', '', '- Revenue rose [S1].',
      ].join('\n'),
    );
  });

  test('a line break that cuts the sentence of a statement does not cut the statement: it reads with the text of the line before, and it keeps its line', () => {
    const cut = ['## Executive summary', '', 'Keep [S1]. The district raised the toll', 'to $9.75 [S1].', '', '## Direct answer', '', 'Keep [S1].'].join('\n');
    const { text: patched, statements } = patchOf(cut, { 'The district raised the toll to $9.75': 'contradicted' });
    // The screening reads the whole statement. A removal would leave a fragment on the line before, so the statement gets a hedge on the line of its citations.
    expect(statements.find(({ statement }) => statement.text === 'The district raised the toll to $9.75')?.lines[0]?.removable).toBe(false);
    expect(patched).toBe(['## Executive summary', '', 'Keep [S1]. The district raised the toll', `${HEDGE_CONTRADICTED}to $9.75 [S1].`, '', '## Direct answer', '', 'Keep [S1].'].join('\n'));
    // The line before ends a sentence. The statement opens a sentence of its own, and it leaves its line.
    const whole = ['## Executive summary', '', 'Keep [S1]. Drivers pay at the gate.', 'The toll is $9.75 [S1].', '', '## Direct answer', '', 'Keep [S1].'].join('\n');
    expect(patchOf(whole, { 'The toll is $9.75': 'contradicted' }).text).toBe(['## Executive summary', '', 'Keep [S1]. Drivers pay at the gate.', '', '## Direct answer', '', 'Keep [S1].'].join('\n'));
  });

  test('two statements of one line that both leave it take the line with its line break, and a line that keeps one statement loses only the text of the other', () => {
    const both = ['## Executive summary', '', 'Intro stays.', 'Drop one [S1]. Drop two [S1].', 'Outro stays.', '', '## Direct answer', '', 'Keep [S1].'].join('\n');
    expect(patchOf(both, { 'Drop one': 'contradicted', 'Drop two': 'contradicted' }).text).toBe(['## Executive summary', '', 'Intro stays.', 'Outro stays.', '', '## Direct answer', '', 'Keep [S1].'].join('\n'));
    const mixed = ['## Executive summary', '', 'Drop one [S1]. Hedge me [S1].', '', '## Direct answer', '', 'Keep [S1].'].join('\n');
    expect(patchOf(mixed, { 'Drop one': 'contradicted', 'Hedge me': 'unsupported' }).text).toBe(['## Executive summary', '', `${HEDGE_UNSUPPORTED}Hedge me [S1].`, '', '## Direct answer', '', 'Keep [S1].'].join('\n'));
  });

  test('many random drafts keep the rules of the patch: a statement that no check found does not change, each statement that a check found gets its patch, and no line ends as a marker without text', () => {
    // A generator with a fixed seed, so that a failure repeats. A failure prints its draft.
    let seed = 42;
    const pick = <T>(items: readonly T[]): T => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return items[seed % items.length] as T;
    };
    const TOLL = 'The toll is $9.75';
    const bodies = [
      TOLL,
      'Revenue reached $120 million in 2024',
      'The U.S. district raised the toll to $9.50',
      'Toll revenue rose 9.5% in 2024',
      'The toll rose in 2019 and again in 2024',
      'Fees apply',
      'Carpools cross for free',
      'The operator, Acme Inc. states a toll of $8.25',
    ];
    const plain = ['Drivers pay at the gate.', 'Intro line without a stop', 'And more came.', 'The district states:', 'After stays.'];
    // Two ends of a line that have no citation. They state the number of the toll, so the sweep of the summary and of the
    // answer hedges them when the checks find the toll. Only a line with `Intro line without a stop` cuts the sentence of
    // the statement on the line after it.
    const tails = ['', ' Drivers pay $9.75 at the gate.', ' Drivers pay $9.75 today.'];
    const lineOf = (): string => {
      const parts: string[] = [];
      const count = 1 + (seed % 3);
      for (let index = 0; index < count; index++) {
        const statement = `${pick(bodies)} ${pick(['[S1]', '[S1] [S2]', '[S4]'])}`;
        // A line ends with a full stop, so that an end with no citation is a sentence of its own.
        const endings = index < count - 1 ? ['.', ', and the district expects more.', ';', ':'] : ['.', ', and the district expects more.'];
        parts.push(`${statement}${pick(endings)}`);
      }
      const content = `${parts.join(' ')}${pick(tails)}`;
      // A line that stands alone ends with a full stop: a line that ends with another mark is a defect of the patch.
      return pick([content, `- ${content}`, `1. ${content}`, `${pick(plain)} ${content}`, pick(plain.filter((line) => !line.endsWith(':')))]);
    };
    const count = (text: string, part: string): number => text.split(part).length - 1;
    const citationsOf = ({ citations }: DraftStatement): string => citations.map((citation) => `[${citation}]`).join(' ');
    let removed = 0;
    let hedged = 0;
    let swept = 0;
    for (let draft = 0; draft < 400; draft++) {
      const text = ['## Executive summary', '', 'Intro stays.', ...Array.from({ length: 3 + (draft % 4) }, lineOf), '', '## Direct answer', '', 'Intro stays.', ...Array.from({ length: 3 + (draft % 3) }, lineOf)].join('\n');
      const dossier = dossierOf();
      const statements = extractStatements(text, dossier);
      // One statement that the checks found is contradicted, and one is unsupported. Each line of a draft that states
      // one of them is a line of the same statement.
      const contradicted = pick(bodies);
      const unsupported = pick(bodies.filter((body) => body !== contradicted));
      const verdictOf = ({ statement }: LocatedStatement): ClaimVerdict | undefined => (statement.text.endsWith(contradicted) ? 'contradicted' : statement.text.endsWith(unsupported) ? 'unsupported' : undefined);
      const verdicts = new Map(statements.map((statement) => [statement.key, verdictOf(statement)]));
      const { text: patched } = patchClaims(text, statements, (key) => verdicts.get(key), dossier);
      const lines = patched.split('\n');
      // The two sections keep their text. A removal takes a line or a part of one, so no line comes. No line is a marker
      // without text, and no line opens with a mark or ends with a mark that waits for its statement.
      const shape = lines.length > text.split('\n').length || !patched.startsWith('## Executive summary\n\nIntro stays.') || !patched.includes('\n## Direct answer\n\nIntro stays.');
      if (shape || lines.some((line) => /^(?:[-*+]|\d{1,9}[.)])$|^[,;:]|[,;:]$/.test(line))) throw new Error(text);
      for (const body of bodies) {
        // A statement that no check found and a statement with a hedge stay. A contradicted statement leaves only its
        // lines that can lose their sentence.
        const leaving = statements.reduce((sum, { statement, lines: found }) => sum + (body === contradicted && statement.text.endsWith(body) ? found.filter((line) => line.removable).length : 0), 0);
        if (count(patched, body) !== count(text, body) - leaving) throw new Error(text);
        removed += leaving;
      }
      for (const located of statements) {
        const verdict = verdictOf(located);
        // A contradicted statement that leaves each of its lines gets no hedge.
        if (verdict === undefined || (verdict === 'contradicted' && located.lines.every((line) => line.removable))) continue;
        const hedge = verdict === 'contradicted' ? HEDGE_CONTRADICTED : HEDGE_UNSUPPORTED;
        // A line break can cut the sentence of a statement, and a sentence with no citation can come before it on its
        // line. Their text completes the statement, and the hedge stands on the line of the citations, before a suffix
        // of the text of the statement.
        const cited = ` ${citationsOf(located.statement)}`;
        const starts = [0, ...[...located.statement.text.matchAll(/ /g)].map(({ index }) => (index ?? 0) + 1)];
        if (!starts.some((start) => patched.includes(`${hedge}${located.statement.text.slice(start)}${cited}`))) throw new Error(text);
        hedged += 1;
      }
      for (const tail of tails.slice(1).map((tail) => tail.trim())) {
        const hedges = count(patched, `${HEDGE_UNSUPPORTED}${tail}`) + count(patched, `${HEDGE_CONTRADICTED}${tail}`);
        // The sweep hedges each end with no citation when the checks find the toll, and only then.
        const shares = (contradicted === TOLL || unsupported === TOLL) && statements.some(({ statement }) => statement.text.endsWith(TOLL));
        if (count(patched, tail) !== count(text, tail) || hedges > count(patched, tail) || (shares ? hedges !== count(patched, tail) : hedges !== 0)) throw new Error(text);
        swept += hedges;
      }
    }
    expect(removed).toBeGreaterThan(100);
    expect(hedged).toBeGreaterThan(100);
    expect(swept).toBeGreaterThan(0);
  });

  test('a draft with no statement to patch gives back its text as it came, with its line breaks of Windows', () => {
    const text = DRAFT.replace(/\n/g, '\r\n');
    const statements = extractStatements(text, dossierOf());
    expect(patchClaims(text, statements, () => 'supported', dossierOf())).toEqual({ text, unsupported: [] });
    expect(patchClaims(text, statements, () => undefined, dossierOf())).toEqual({ text, unsupported: [] });
  });
});

describe('the status of a report after the pass: acceptance 5 and 7', () => {
  const IDENTITY = Object.freeze({ id: 'report_1', createdAt: FROZEN });
  const draftOf = (unsupported: readonly UnsupportedClaim[], text = DRAFT): ReportDraft => ({
    runId: RUN, version: 1, origin: 'writer', completion: 'complete', text,
    verification: { status: 'finished', text, unsupported, unknownCitations: [] },
  });
  const artifactOf = (draft: ReportDraft) => {
    const built = buildReportArtifact(draft, frameFromDossier(dossierOf()), IDENTITY);
    if (!built.success) throw new Error(built.error.message);
    return built.value;
  };
  const PARTIAL_BANNER = '> **Partial report.** The claim and citation checks found material statements that the cited evidence does not support or contradicts. The section "Caveats" lists them.';
  const UNSETTLED_BANNER =
    '> **Partial report.** The claim and citation checks did not settle material statements of this report, because a limit or a failed provider stopped the checks. The section "Caveats" lists them.';
  const CHANGED_BANNER =
    '> **Partial report.** The claim and citation checks hedged or removed statements of the executive summary, so a conclusion of this report changed. The section "Caveats" lists them.';
  const caveatsOf = (artifact: { markdown: string }) => reportSections(artifact.markdown).find((section) => section.heading === REPORT_HEADINGS.caveats)?.content;

  /** The draft with the hedge of the domain before the first line of the summary that starts with `start`. */
  const hedgedDraft = (start: string): string => DRAFT.replace(new RegExp(`^(${start.replace(/[$.]/g, '\\$&')})`, 'm'), `${HEDGE_UNSUPPORTED}$1`);

  test('a hedge of a statement in another section does not block verification, and a hedge of a conclusion makes the report partial with a banner and a caveat', () => {
    const body = draftOf([{ text: 'Fees apply', relation: 'unsupported', material: false, resolved: true }], hedgedDraft('Fees apply'));
    expect(verificationStatus(body)).toBe('verified');
    const conclusion = draftOf([{ text: 'A two-axle vehicle pays $9.75', relation: 'unsupported', material: true, resolved: true, conclusion: true }], hedgedDraft('A two-axle vehicle pays'));
    expect(verificationStatus(conclusion)).toBe('partial');
    const artifact = artifactOf(conclusion);
    expect(artifact.verificationStatus).toBe('partial');
    expect(artifact.markdown).toContain(CHANGED_BANNER);
    expect(artifact.markdown).not.toContain(PARTIAL_BANNER);
    expect(artifact.markdown).not.toContain(UNSETTLED_BANNER);
    expect(caveatsOf(artifact)).toContain(
      '- The checks hedged or removed this statement of the executive summary, which the cited evidence does not support: "A two-axle vehicle pays $9.75".',
    );
    // The text of the draft does not change when the artifact is built: the hedge is in the summary, and the caveat states the statement.
    expect(artifact.markdown).toContain(`${HEDGE_UNSUPPORTED}A two-axle vehicle pays $9.75 [S1].`);
    // A claim that the result does not mark as a conclusion makes no banner and does not block verification.
    const unmarked = draftOf([{ text: 'A two-axle vehicle pays $9.75', relation: 'unsupported', material: true, resolved: true }], hedgedDraft('A two-axle vehicle pays'));
    expect(verificationStatus(unmarked)).toBe('verified');
    expect(artifactOf(unmarked).markdown).not.toContain('Partial report');
  });

  test('a material statement that no one judged keeps the report partial with an explicit caveat, and the run cannot publish it as verified', () => {
    const unsettled = draftOf([
      { text: 'A two-axle vehicle pays $9.75', relation: 'unsettled', material: true, resolved: false, conclusion: true },
      { text: 'Revenue reached $120 million', relation: 'unsupported', material: true, resolved: false, conclusion: true },
    ]);
    expect(verificationStatus(unsettled)).toBe('partial');
    const artifact = artifactOf(unsettled);
    expect(artifact.verificationStatus).toBe('partial');
    expect(artifact.markdown).toContain(UNSETTLED_BANNER);
    expect(artifact.markdown).toContain(PARTIAL_BANNER);
    expect(caveatsOf(artifact)).toContain('- No judgment settled this statement: "A two-axle vehicle pays $9.75".');
    expect(caveatsOf(artifact)).toContain('- The cited evidence does not support this statement: "Revenue reached $120 million".');
  });
});

// The job `research.verify` on the store of the memory: a run whose writer wrote a draft, a decision of a fixture,
// and the handlers of the worker. No test of this part calls a provider. The last test reads the ledger that enforces
// the budget, on a private database.

const START = Date.parse(FROZEN);
const API_KEY = 'test-key-not-a-secret';
const CONFIGURATION: DeploymentConfiguration = {
  writerModes: ['default'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: null,
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: { duplicate: 0.8 } },
};
const UNSETTLED_BANNER =
  '> **Partial report.** The claim and citation checks did not settle material statements of this report, because a limit or a failed provider stopped the checks. The section "Caveats" lists them.';
const CHANGED_BANNER =
  '> **Partial report.** The claim and citation checks hedged or removed statements of the executive summary, so a conclusion of this report changed. The section "Caveats" lists them.';

interface Rig {
  readonly store: InMemoryRunStore;
  readonly service: ReturnType<typeof createResearchService>;
  readonly now: () => number;
  /** Moves the clock of the service and of the store. The default is one second. */
  tick(ms?: number): void;
}

/** A store of the memory with its service, and a clock that moves only when a test ticks it. */
function rig(): Rig {
  let time = START;
  const now = (): number => time;
  const clock = (): string => new Date(time).toISOString();
  const store = InMemoryRunStore.open({ now: clock });
  let count = 0;
  const service = createResearchService({ store, configuration: CONFIGURATION, identity: { newRunId: () => `run_${++count}`, now: clock } });
  return { store, service, now, tick: (ms = 1_000) => { time += ms; } };
}

const contextOf = (runId: string): CallContext => ({
  runId, taskId: randomUUID(), traceId: randomUUID(), reservationId: randomUUID(), deadlineMs: Date.now() + 60_000, signal: new AbortController().signal,
});

/** A writer of the fixture. Each call streams the next item of `steps` in two pieces, or throws it. It keeps the draft that each call names. */
function writerOf(...steps: readonly (string | Error)[]): { readonly writer: ReportWriter; readonly calls: WriterDraft[] } {
  const calls: WriterDraft[] = [];
  return {
    calls,
    writer: {
      stream: async function* (_dossier: ResearchDossier, _context: CallContext, draft: WriterDraft) {
        calls.push(draft);
        const step = steps[Math.min(calls.length - 1, steps.length - 1)] ?? '';
        if (step instanceof Error) throw step;
        const cut = step.indexOf('\n', 2);
        const first = step.slice(0, cut);
        yield { version: draft.version, offset: 0, text: first };
        yield { version: draft.version, offset: [...first].length, text: step.slice(cut) };
      },
    },
  };
}

type Screening = 'entailed' | 'not_entailed' | 'skipped';
interface DecisionScript {
  /** The screening of a statement. The default is a certain `entailed`. */
  readonly labelOf?: (statement: string) => Screening | { readonly label: Screening; readonly uncertain: boolean };
  /** The error of the provider in the place of an answer. */
  readonly failure?: () => Error;
}

/** A decision provider of the fixture for the screening of the citations. It keeps each request and each context of a call. */
function decisionProvider(script: DecisionScript = {}, onCall?: () => void) {
  const requests: { readonly citations: readonly CitationInput[] }[] = [];
  const contexts: CallContext[] = [];
  const decisions: WorkerDecisions = {
    checkCitations: async (input, context) => {
      requests.push(input);
      contexts.push(context);
      onCall?.();
      if (script.failure !== undefined) throw script.failure();
      return input.citations.map(({ statement }) => {
        const judged = script.labelOf?.(statement) ?? 'entailed';
        const { label, uncertain } = typeof judged === 'string' ? { label: judged, uncertain: false } : judged;
        return label === 'skipped' ? skippedCitation() : { source: 'decision_provider', decision: { label, score: uncertain ? 0.6 : 0.95, uncertain } };
      });
    },
  };
  return { decisions, requests, contexts };
}

/** The research model of a fixture. It keeps each request and each context of a call. */
function judgeOf(answer: (request: GenerationRequest<unknown>) => unknown) {
  const requests: GenerationRequest<unknown>[] = [];
  const contexts: CallContext[] = [];
  const judge: GenerationModel = {
    provider: 'fixture',
    complete: async <T>(request: GenerationRequest<T>, context: CallContext): Promise<T> => {
      requests.push(request);
      contexts.push(context);
      return answer(request) as T;
    },
  };
  return { judge, requests, contexts };
}

/** The refusal of the ledger that enforces the budget, as a call of a provider receives it. */
const BUDGET_REFUSED = (): ProviderError =>
  new ProviderError('ledger_unavailable', {
    provider: 'jev', operation: 'judge', sent: false, message: 'The attempt ledger did not record the call, so the adapter did not call the provider.',
    cause: new ProviderError('provider_rejected', { provider: 'jev', operation: 'judge', sent: false, detail: 'run_budget', message: 'The run budget refused this provider call.' }),
  });

const providersOf = (patch: Partial<WorkerProviders> = {}): WorkerProviders => ({
  mode: 'fixture', label: 'fixture', retrieval: null as never, research: null as never, writers: null, writerPolicy: CONFIGURATION, ...patch,
});
const writersOf = (writer: ReportWriter): ReportWriters => [{ selection: { mode: 'default', provider: 'fixture', model: 'research-1' }, writer }];
const SILENT: WorkerLog = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const fakeContext = (): TaskContext =>
  ({ taskID: randomUUID(), heartbeat: async () => undefined, awaitEvent: async () => undefined, sleepUntil: async () => undefined }) as unknown as TaskContext;

/** A run of the fixture that researches. Its ledger holds the dossier of the fixture, frozen. */
async function newRun(r: Rig): Promise<ResearchRun> {
  const created = await r.service.createRun(OWNER, { topic: QUESTION, depth: 'quick', idempotencyKey: randomUUID(), harness: { type: 'massively_parallel' } });
  await r.service.advanceRun(created.id, { to: 'researching' });
  const ledger = createEvidenceLedger({ runId: created.id, question: QUESTION, referenceTime: created.createdAt });
  if (!ledger.success) throw new Error(ledger.error.message);
  const frozen = freezeDossier(ledger.ledger, { frozenAt: FROZEN, stopReason: 'sufficient' });
  if (!frozen.success) throw new Error(frozen.error.message);
  // The dossier is the one of the fixture. The store of the memory keeps it as it is.
  await r.store.transaction((tx) => tx.evidence.saveLedger({ ...frozen.ledger, dossier: dossierOf(created.id) }));
  return (await r.service.loadRun(created.id)).run;
}

/**
 * A run in verification. Its writer streamed `text` in the draft of version 1. The store is the one of a worker that
 * screens the citations: the draft alone, and the pass of the claims stores its report. With `report`, the store is
 * the one of a worker without the screening: the draft with the report of its citation checks.
 * The clock moves by `writingMs` while the writer writes and by `afterMs` before the verification starts.
 */
async function writtenRun(r: Rig, writer: ReportWriter, text: string, options: { writingMs?: number; afterMs?: number; report?: boolean } = {}): Promise<ResearchRun> {
  const run = await newRun(r);
  await r.service.stopResearch(run.id, { reason: 'sufficient' });
  const dossier = (await r.service.loadRun(run.id)).ledger?.dossier;
  if (dossier === undefined) throw new Error('The run has no dossier.');
  const taskKey = jobTaskKey('research.synthesize', run.id, { version: 1 }, 1);
  await r.store.tasks.admit({ runId: run.id, taskType: 'research.synthesize', taskKey, attempt: 1, input: { version: 1 } });
  const version = await r.service.startReportDraft(run.id, { version: 1, taskKey });
  r.tick(options.writingMs ?? 0);
  const result = await writeReport({
    writer,
    dossier,
    context: contextOf(run.id),
    draft: { mode: run.request.mode, version },
    identity: { id: `report_${randomUUID()}`, createdAt: new Date(r.now()).toISOString() },
    onChunk: async (chunk) => {
      await r.service.publishEvents(run.id, [{ type: 'report.delta', version: chunk.version, offset: chunk.offset, text: chunk.text }]);
    },
  });
  if (!result.success) throw result.error;
  const { draft, artifact } = result.value;
  await r.service.storeWriterReport(run.id, options.report === true ? { draft, artifact } : { draft });
  // The record of the task of the writer ended, as a worker ends it.
  await r.store.tasks.markDispatched(run.id, taskKey, { queueName: 'research.synthesize', absurdTaskId: randomUUID() });
  await r.service.startTask(run.id, taskKey);
  await r.service.endTask(run.id, taskKey, { ok: true, result: { version: 1, origin: 'writer' } });
  await r.service.advanceRun(run.id, { to: 'verifying' });
  r.tick(options.afterMs ?? 1_000);
  return (await r.service.loadRun(run.id)).run;
}

/** A run in verification whose report is the fallback of version 1. No artifact is in the store. */
async function fallbackRun(r: Rig, stop: 'sufficient' | 'deadline' = 'sufficient'): Promise<ResearchRun> {
  const run = await newRun(r);
  await r.service.stopResearch(run.id, { reason: stop });
  await r.service.writeFallbackReport(run.id, { version: 1 });
  await r.service.advanceRun(run.id, { to: 'verifying' });
  return (await r.service.loadRun(run.id)).run;
}

interface Verified {
  readonly outcome: TaskOutcome;
  readonly taskKey: string;
  readonly events: readonly RunEvent[];
  readonly run: ResearchRun;
  readonly draft: ReportDraft | null;
  readonly report: ReportArtifact | null;
}

/** Runs the job of the verification on the run once, as a worker does, and reads the store after it. */
async function verify(r: Rig, runId: string, providers: WorkerProviders, attempt = 1): Promise<Verified> {
  const taskKey = jobTaskKey('research.verify', runId, { version: 1 }, attempt);
  const { task } = await r.store.tasks.admit({ runId, taskType: 'research.verify', taskKey, attempt, input: { version: 1 } });
  const handler = createJobHandler('research.verify', { operations: r.service, providers, settings: WORKER_SETTINGS, log: SILENT, now: r.now });
  const outcome = await handler({ runId, taskKey: task.taskKey, attempt: 1 }, fakeContext());
  const loaded = await r.service.loadRun(runId);
  return { outcome, taskKey: task.taskKey, events: await r.service.listEvents(OWNER, runId), run: loaded.run, draft: loaded.draft, report: loaded.report };
}

/** One round of the loop on the committed state of the run. A decision to fail ends the run as the kernel ends it. */
async function round(r: Rig, run: ResearchRun, options: { checkClaims?: boolean; now?: number } = {}) {
  const decision = await createResearchLoop({ checkClaims: options.checkClaims }).round({
    run,
    coordinator: { cursor: 0, wakeGeneration: 0, deadlineAt: null },
    outcomes: [],
    tasks: await r.store.tasks.list(run.id, { limit: 1_000 }),
    operations: r.service,
    now: options.now ?? r.now(),
    admit: async (intent) => (await r.store.tasks.admit(intent)).task,
    cancel: async (taskKey) => {
      await r.store.tasks.cancel(run.id, taskKey);
    },
  });
  if (decision.action === 'fail') {
    await r.service.advanceRun(run.id, { to: 'failed', reason: decision.reason, ...(decision.stopReason === undefined ? {} : { stopReason: decision.stopReason }) });
  }
  const current = await r.service.loadRun(run.id);
  return { decision, run: current.run, events: await r.service.listEvents(OWNER, run.id) };
}

/** The events of the report of a run, with the fields that the tests read. */
function reportEventsOf(events: readonly RunEvent[]): unknown[] {
  return events.flatMap((event): unknown[] => {
    if (event.type === 'report.delta') return [{ type: event.type, version: event.version, offset: event.offset, text: event.text }];
    if (event.type === 'report.started') return [{ type: event.type, version: event.version }];
    if (event.type === 'report.completed') return [{ type: event.type, version: event.version, artifactId: event.artifactId, revised: event.revised, verificationStatus: event.verificationStatus }];
    return [];
  });
}

/** The judgments of the statements of the latest draft of a run, as the pass stored them. */
function judgmentsOf(draft: ReportDraft | null): ClaimPass['judgments'] {
  const result = draft?.verification;
  if (result?.status !== 'finished' || result.claims === undefined) throw new Error('The draft has no result of the pass of the claims.');
  return result.claims.judgments;
}

/** The chunks of one version of the draft, as the events of the run state them. */
function chunksOf(events: readonly RunEvent[], version: number): ReportChunk[] {
  return events.flatMap((event) => (event.type === 'report.delta' && event.version === version ? [{ version, offset: event.offset, text: event.text }] : []));
}

type Completion = Pick<Extract<RunEvent, { type: 'report.completed' }>, 'type' | 'version' | 'revised' | 'verificationStatus'>;

/** Each event `report.completed` of a run. A completion announces a report with its status. */
function completionsOf(events: readonly RunEvent[]): Completion[] {
  return events.flatMap((event): Completion[] => (event.type === 'report.completed' ? [{ type: event.type, version: event.version, revised: event.revised, verificationStatus: event.verificationStatus }] : []));
}

/** Runs the job of the synthesis on a run that stopped its research and has no draft, as a worker does. */
async function synthesize(r: Rig, runId: string, providers: WorkerProviders): Promise<TaskOutcome> {
  const taskKey = jobTaskKey('research.synthesize', runId, { version: 1 }, 1);
  const { task } = await r.store.tasks.admit({ runId, taskType: 'research.synthesize', taskKey, attempt: 1, input: { version: 1 } });
  const handler = createJobHandler('research.synthesize', { operations: r.service, providers, settings: WORKER_SETTINGS, log: SILENT, now: r.now });
  return handler({ runId, taskKey: task.taskKey, attempt: 1 }, fakeContext());
}

describe('the job of the verification with a writer and a decision of a fixture', () => {
  test('the pass screens each statement of the material claims with the passage that it cites, and a draft whose statements are supported gets its report verified one time', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions, requests, contexts } = decisionProvider({}, () => r.tick(300));
    const before = reportEventsOf(await r.service.listEvents(OWNER, run.id));
    // The job of the synthesis stored the draft after its citation checks alone. No report and no completion exist
    // while the pass of the claims is pending (spec.md §13.5).
    expect(completionsOf(await r.service.listEvents(OWNER, run.id))).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
    const { outcome, taskKey, events, draft, report } = await verify(r, run.id, providersOf({ decisions }));

    // The statements of the executive summary and of the direct answer went to the screening in one request. Each one came with the passage of its citations.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.citations.map(({ statement }) => statement)).toEqual([
      'A two-axle vehicle pays $9.75',
      'Revenue reached $120 million',
      'The evidence disagrees on 2019',
      'The toll is $9.75 for two axles',
      '120000000 USD: 95000000 + 25000000',
    ]);
    expect(requests[0]?.citations[1]?.passage).toBe(`${DISTRICT_TEXT}\n${REVENUE_TEXT}\n${NEWS_TEXT}`);
    expect(contexts[0]).toMatchObject({ runId: run.id, taskId: taskKey });
    // The result of the task states the checks and their latency.
    expect(outcome).toEqual({
      ok: true,
      result: {
        artifactId: expect.any(String),
        version: 1,
        verificationStatus: 'verified',
        revised: false,
        claims: {
          statements: 8, checked: 5, verdicts: { supported: 5 }, sources: { decision_provider: 5 }, patched: 0, unsettled: 0, conclusionsChanged: 0, repaired: false,
          latencyMs: 300, verificationLatencyMs: 300, screeningMs: 300, escalationMs: 0,
        },
      },
    });
    // The draft keeps the result with the judgment of each statement and the source of each judgment.
    expect(draft?.verification).toMatchObject({ status: 'finished', claims: { status: 'finished', latencyMs: 300 } });
    expect(judgmentsOf(draft)).toEqual([
      expect.objectContaining({ text: 'A two-axle vehicle pays $9.75', source: 'decision_provider', label: 'entailed', certain: true, verdict: 'supported', conclusion: true }),
      expect.objectContaining({ text: 'Revenue reached $120 million', kind: 'synthesis', source: 'decision_provider', verdict: 'supported' }),
      expect.objectContaining({ text: 'The evidence disagrees on 2019', verdict: 'supported' }),
      expect.objectContaining({ text: 'The toll is $9.75 for two axles', verdict: 'supported', material: true, conclusion: false }),
      expect.objectContaining({ text: '120000000 USD: 95000000 + 25000000', kind: 'calculated', verdict: 'supported' }),
    ]);
    // The pass changes no statement. The report of the draft is `verified`, and its completion went out one time,
    // after the pass. The chunks of the draft did not change.
    expect(report?.id ?? null).toBe(outcome.ok ? String(outcome.result.artifactId) : null);
    expect(report).toMatchObject({ version: 1, revised: false, verificationStatus: 'verified' });
    expect(completionsOf(events)).toEqual([{ type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' }]);
    expect(reportEventsOf(events).slice(0, before.length)).toEqual(before);
    expect(await r.service.getReport(OWNER, run.id)).toEqual(report);
    expect(await r.store.tasks.get(run.id, taskKey)).toMatchObject({ state: 'succeeded', result: outcome.ok ? outcome.result : {} });
  });

  test('one request of the screening holds 50 statements, and a draft with more statements needs more requests', async () => {
    expect(STATEMENTS_PER_REQUEST).toBe(50);
    const r = rig();
    const bullets = Array.from({ length: 60 }, (_, index) => `- Statement ${index + 1} of the fixture states a fact of the district [S1].`);
    const text = ['# The toll', '', '## Executive summary', '', 'The toll for a two-axle vehicle is $9.75 [S1].', '', '## Direct answer', '', ...bullets].join('\n');
    const run = await writtenRun(r, writerOf(text).writer, text);
    const { decisions, requests } = decisionProvider();
    const { outcome } = await verify(r, run.id, providersOf({ decisions }));
    // The 61 statements went in two requests, and no statement went twice.
    expect(requests.map((request) => request.citations.length)).toEqual([50, 11]);
    expect(new Set(requests.flatMap((request) => request.citations.map(({ statement }) => statement))).size).toBe(61);
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified', claims: { statements: 61, checked: 61 } } });
  });

  test('a statement that the evidence does not support gets a hedge in the report of the draft, and its completion states that the report is revised', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement === 'The toll is $9.75 for two axles' ? 'not_entailed' : 'entailed') });
    const before = reportEventsOf(await r.service.listEvents(OWNER, run.id));
    expect(before).toEqual([
      { type: 'report.started', version: 1 },
      { type: 'report.delta', version: 1, offset: 0, text: expect.any(String) },
      { type: 'report.delta', version: 1, offset: expect.any(Number), text: expect.any(String) },
    ]);
    const { outcome, events, draft, report } = await verify(r, run.id, providersOf({ decisions }));

    const hedged = DRAFT.replace('- The toll is $9.75 for two axles [S1] [S2].', `- ${HEDGE_UNSUPPORTED}The toll is $9.75 for two axles [S1] [S2].`);
    // The report has one version, the version of its draft. The pass changed the text, so the completion states that the report is revised.
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified', revised: true, claims: { patched: 1, unsettled: 0, conclusionsChanged: 0, repaired: false } } });
    expect(reportEventsOf(events)).toEqual([
      ...before,
      { type: 'report.completed', version: 1, artifactId: outcome.ok ? outcome.result.artifactId : null, revised: true, verificationStatus: 'verified' },
    ]);
    // The chunks of the version are the text that the writer streamed, and they assemble again. The draft keeps that
    // text. The text with the hedge is in the result of the pass, and it is the text of the report.
    expect(reassembleDraft(1, chunksOf(events, 1))).toEqual({ success: true, value: DRAFT });
    expect(draft).toMatchObject({ version: 1, text: DRAFT, verification: { text: hedged } });
    expect(await r.service.getReport(OWNER, run.id)).toMatchObject({ version: 1, revised: true, verificationStatus: 'verified', markdown: expect.stringContaining(`${HEDGE_UNSUPPORTED}The toll is $9.75 for two axles [S1] [S2].`) });
  });

  test('when a worker without the screening stored the report of the draft, a hedge makes a new version of the report, and the events keep one text for each version', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT, { report: true });
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement === 'The toll is $9.75 for two axles' ? 'not_entailed' : 'entailed') });
    const before = reportEventsOf(await r.service.listEvents(OWNER, run.id));
    expect(before).toEqual([
      { type: 'report.started', version: 1 },
      { type: 'report.delta', version: 1, offset: 0, text: expect.any(String) },
      { type: 'report.delta', version: 1, offset: expect.any(Number), text: expect.any(String) },
      { type: 'report.completed', version: 1, artifactId: expect.any(String), revised: false, verificationStatus: 'verified' },
    ]);
    const { outcome, events, draft } = await verify(r, run.id, providersOf({ decisions }));

    const hedged = DRAFT.replace('- The toll is $9.75 for two axles [S1] [S2].', `- ${HEDGE_UNSUPPORTED}The toll is $9.75 for two axles [S1] [S2].`);
    // A version does not change. The revision starts before its first chunk, and the clients get its completion with the new version.
    expect(outcome).toMatchObject({ ok: true, result: { version: 2, verificationStatus: 'verified', revised: true, claims: { patched: 1, unsettled: 0, conclusionsChanged: 0, repaired: false } } });
    expect(reportEventsOf(events).slice(0, before.length)).toEqual(before);
    expect(reportEventsOf(events).slice(before.length)).toEqual([
      { type: 'report.started', version: 2 },
      { type: 'report.delta', version: 2, offset: 0, text: expect.any(String) },
      { type: 'report.completed', version: 2, artifactId: outcome.ok ? outcome.result.artifactId : null, revised: true, verificationStatus: 'verified' },
    ]);
    // Each version has one text in the events, and each one assembles again.
    for (const [version, text] of [[1, DRAFT], [2, hedged]] as const) {
      const assembled = reassembleDraft(version, chunksOf(events, version));
      expect(assembled).toEqual({ success: true, value: text });
    }
    // The draft of the new version keeps the text that the writer streamed. The text with the hedge is in the result of the pass.
    expect(draft).toMatchObject({ version: 2, text: DRAFT, verification: { text: hedged } });
    expect(await r.service.getReport(OWNER, run.id)).toMatchObject({ version: 2, revised: true, verificationStatus: 'verified', markdown: expect.stringContaining(`${HEDGE_UNSUPPORTED}The toll is $9.75 for two axles [S1] [S2].`) });
  });

  test('a hedge of a statement of the executive summary changes a conclusion: the report is partial with a banner and a caveat, and the run ends as partial', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement === 'A two-axle vehicle pays $9.75' ? 'not_entailed' : 'entailed') });
    const { outcome, events } = await verify(r, run.id, providersOf({ decisions }));
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'partial', revised: true, claims: { patched: 1, unsettled: 0, conclusionsChanged: 1 } } });
    const artifact = await r.service.getReport(OWNER, run.id);
    expect(artifact?.markdown).toContain(CHANGED_BANNER);
    expect(artifact?.markdown).toContain(
      'The checks hedged or removed this statement of the executive summary, which the cited evidence does not support: "A two-axle vehicle pays $9.75".',
    );
    // The report went out one time, with the status partial. No completion announced it as verified.
    expect(completionsOf(events)).toEqual([{ type: 'report.completed', version: 1, revised: true, verificationStatus: 'partial' }]);
    // The run ends as partial. It is never completed with a report that changed a conclusion.
    const ended = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(ended.run.status).toBe('partial');
    expect(ended.events.at(-1)).toEqual({ type: 'run.terminal', status: 'partial', reason: `The report is partial, because ${TERMINAL_REASONS.claimsUnverified}.`, runId: run.id, seq: expect.any(Number), createdAt: expect.any(String) });
  });

  test('when the decision provider fails, a rule in code judges the statements: a passage that contains a statement supports it, and a candidate of contradiction goes to the research model', async () => {
    const r = rig();
    const text = ['## Executive summary', '', 'The toll for a two-axle vehicle is $9.75 [S1].', '', '## Direct answer', '', '- The toll for a two-axle vehicle is $7 [S1].', '- The toll for a two-axle vehicle is $9.75 [S1].'].join('\n');
    const run = await writtenRun(r, writerOf(text).writer, text);
    const unavailable = decisionProvider({ failure: () => new ProviderError('provider_unavailable', { provider: 'jev', operation: 'judge', sent: true, message: 'The decision provider did not answer.' }) });
    const { judge, requests } = judgeOf(() => ({ entailed: false, confidence: 0.9 }));
    const { outcome, report, draft } = await verify(r, run.id, providersOf({ decisions: unavailable.decisions, judge }));
    // The rule found the passage to contain one statement. It found the other to state another number than the passage, and the model read that one.
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]?.messages)).toContain('The toll for a two-axle vehicle is $7');
    expect(outcome).toMatchObject({
      ok: true,
      result: { version: 1, revised: true, verificationStatus: 'verified', claims: { verdicts: { supported: 1, contradicted: 1 }, sources: { deterministic_filter: 1, research_model: 1 }, patched: 1, conclusionsChanged: 0 } },
    });
    // The report loses the statement that the evidence contradicts, with its line. The statement that the passage contains stays.
    expect(draft?.verification).toMatchObject({ unsupported: [{ text: 'The toll for a two-axle vehicle is $7', relation: 'contradicted', material: true, resolved: true }] });
    expect(report?.markdown).not.toContain('is $7 [S1]');
    expect(report?.markdown).toContain('The toll for a two-axle vehicle is $9.75 [S1].');
  });

  test('when the decision provider fails and no research model reads a candidate of contradiction, the statement stays unsettled and the report is partial', async () => {
    const r = rig();
    const text = ['## Executive summary', '', 'The toll for a two-axle vehicle is $9.75 [S1].', '', '## Direct answer', '', '- The toll for a two-axle vehicle is $7 [S1].'].join('\n');
    const run = await writtenRun(r, writerOf(text).writer, text);
    const { decisions } = decisionProvider({ failure: () => new ProviderError('provider_unavailable', { provider: 'jev', operation: 'judge', sent: true, message: 'The decision provider did not answer.' }) });
    const { outcome, report, draft } = await verify(r, run.id, providersOf({ decisions }));
    // The judgment of the rule stays with the statement: its source and its uncertain label, and no settled verdict.
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'partial', claims: { verdicts: { supported: 1, unsettled: 1 }, sources: { deterministic_filter: 2 }, unsettled: 1 } } });
    expect(judgmentsOf(draft).find(({ text }) => text === 'The toll for a two-axle vehicle is $7')).toMatchObject({ source: 'deterministic_filter', label: 'not_entailed', certain: false, verdict: 'unsettled' });
    expect(report?.markdown).toContain('No judgment settled this statement: "The toll for a two-axle vehicle is $7".');
    expect(report?.markdown).toContain('- The toll for a two-axle vehicle is $7 [S1].');
  });

  test('a material statement that no judgment settles stays in the report, and the report is partial with its caveat', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement === 'Revenue reached $120 million' ? 'skipped' : 'entailed') });
    const { outcome, events, report } = await verify(r, run.id, providersOf({ decisions }));
    // The text of the draft does not change. The report of the draft is partial, and it went out with that status one time.
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'partial', revised: false, claims: { verdicts: { supported: 4, unsettled: 1 }, sources: { decision_provider: 4, skipped: 1 }, patched: 0, unsettled: 1 } } });
    expect(completionsOf(events)).toEqual([{ type: 'report.completed', version: 1, revised: false, verificationStatus: 'partial' }]);
    expect(report?.markdown).toContain(UNSETTLED_BANNER);
    expect(report?.markdown).toContain('No judgment settled this statement: "Revenue reached $120 million".');
    expect(report?.markdown).toContain('Revenue reached $120 million [S1] [S2].');
  });

  test('a statement with an uncertain screening goes to the research model with its passage, and the source of its judgment states it', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement === 'Revenue reached $120 million' ? { label: 'not_entailed', uncertain: true } : 'entailed') });
    const { judge, requests, contexts } = judgeOf(() => ({ entailed: false, confidence: 0.9 }));
    const { outcome, draft, report } = await verify(r, run.id, providersOf({ decisions, judge }));
    // One statement went to the model: the statement and the passage of its two sources are in the request.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.role).toBe('contradiction_resolution');
    expect(JSON.stringify(requests[0]?.messages)).toContain('Revenue reached $120 million');
    expect(JSON.stringify(requests[0]?.messages)).toContain(REVENUE_TEXT);
    expect(contexts[0]?.runId).toBe(run.id);
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'partial', claims: { sources: { decision_provider: 4, research_model: 1 }, patched: 1, conclusionsChanged: 1 } } });
    expect(judgmentsOf(draft).find(({ text }) => text === 'Revenue reached $120 million')).toMatchObject({
      source: 'research_model', label: 'not_entailed', certain: true, verdict: 'unsupported',
    });
    expect(report?.markdown).toContain(`${HEDGE_UNSUPPORTED}Revenue reached $120 million [S1] [S2].`);
  });

  test('the research model reads at most eight statements in one pass, and the statements that it did not read stay unsettled', async () => {
    expect(MAX_ESCALATIONS).toBe(8);
    const r = rig();
    const bullets = Array.from({ length: 12 }, (_, index) => `- Statement ${index + 1} of the fixture states a fact of the district [S1].`);
    const text = ['# The toll', '', '## Executive summary', '', 'The toll for a two-axle vehicle is $9.75 [S1].', '', '## Direct answer', '', ...bullets].join('\n');
    const run = await writtenRun(r, writerOf(text).writer, text);
    const { decisions } = decisionProvider({ labelOf: () => ({ label: 'entailed', uncertain: true }) });
    const { judge, requests } = judgeOf(() => ({ entailed: true, confidence: 0.9 }));
    const { outcome } = await verify(r, run.id, providersOf({ decisions, judge }));
    expect(requests).toHaveLength(8);
    // The statement of the executive summary is one of the thirteen. The model read it first, because a conclusion goes first.
    expect(JSON.stringify(requests[0]?.messages)).toContain('The toll for a two-axle vehicle is $9.75');
    // The five that the model did not read keep the uncertain screening of the decision provider, and no verdict.
    expect(outcome).toMatchObject({ ok: true, result: { verificationStatus: 'partial', claims: { checked: 13, verdicts: { supported: 8, unsettled: 5 }, sources: { research_model: 8, decision_provider: 5 }, unsettled: 5 } } });
  });

  test('a refusal of the budget ends the pass, and the record of the task states the limit', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions, requests } = decisionProvider({ failure: BUDGET_REFUSED });
    const { outcome, draft, report, events, taskKey } = await verify(r, run.id, providersOf({ decisions }));
    expect(requests).toHaveLength(1);
    expect(outcome).toEqual({ ok: false, error: { code: 'budget', retryable: false } });
    // The pass stored nothing: the draft has the citation checks alone, and a new attempt can run the pass. The run
    // has no report and no completion, so no report is `verified` after the limit stopped the pass.
    expect(await r.store.tasks.get(run.id, taskKey)).toMatchObject({ state: 'failed', error: { code: 'budget', retryable: false } });
    expect(draft).toMatchObject({ version: 1, verification: { unsupported: [] } });
    expect((draft?.verification as { claims?: unknown }).claims).toBeUndefined();
    expect(report).toBeNull();
    expect(completionsOf(events)).toEqual([]);
    // A failure of the provider that is no limit is no failure of the task: the pass ends, and a rule in code judges what it can.
    const other = rig();
    const second = await writtenRun(other, writerOf(DRAFT).writer, DRAFT);
    const failed = decisionProvider({ failure: () => new ProviderError('provider_unavailable', { provider: 'jev', operation: 'judge', sent: true, message: 'The decision provider did not answer.' }) });
    const retry = await verify(other, second.id, providersOf({ decisions: failed.decisions }));
    expect(retry.outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'partial', claims: { sources: { skipped: 5 }, verdicts: { unsettled: 5 } } } });
  });

  test('a draft of the fallback gets the report of its version from the pass, and a claim that answers two questions gets its hedge on each of its lines', async () => {
    const r = rig();
    const run = await fallbackRun(r);
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement.startsWith('The Golden Gate Bridge toll') ? 'not_entailed' : 'entailed') });
    const { outcome, events, report } = await verify(r, run.id, providersOf({ decisions }));
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'partial', revised: true, claims: { patched: 1, conclusionsChanged: 1 } } });
    expect(events.at(-1)).toMatchObject({ type: 'report.completed', version: 1, revised: true, verificationStatus: 'partial' });
    // The executive summary and each question that the claim answers state the same hedge.
    expect(report?.markdown.split('\n').filter((line) => line.includes('The Golden Gate Bridge toll') && line.includes('[S1] [S2]'))).toEqual(
      Array.from({ length: 3 }, () => `- ${HEDGE_UNSUPPORTED}The Golden Gate Bridge toll for a two-axle vehicle is $9.75. [S1] [S2]`),
    );
    // The run is partial because a fallback wrote the report, and it keeps the stop reason of its research.
    const ended = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'partial', stopReason: 'sufficient' });
  });

  test('a draft with an unknown citation or with an address of no captured source is an error before the pass: no provider reads it', async () => {
    const answer = '## Direct answer\n\n- The toll for a two-axle vehicle is $9.75 [S1].';
    const cases = [
      { text: `## Executive summary\n\nA statement cites a source that the research did not capture [S9].\n\n${answer}`, path: 'unknown_citation' },
      { text: `## Executive summary\n\nThe toll for a two-axle vehicle is $9.75 [S1] ([the district](https://invented.example/toll)).\n\n${answer}`, path: 'unknown_url' },
    ] as const;
    for (const { text, path } of cases) {
      const r = rig();
      const run = await newRun(r);
      await r.service.stopResearch(run.id, { reason: 'sufficient' });
      // A delivery of an earlier version left this draft in the store, and no artifact exists for it.
      await r.store.reports.saveReportDraft({ runId: run.id, version: 1, origin: 'fallback', completion: 'complete', text });
      await r.service.advanceRun(run.id, { to: 'verifying' });
      const { decisions, requests } = decisionProvider();
      const { writer, calls } = writerOf(DRAFT);
      const { outcome, draft, report } = await verify(r, run.id, providersOf({ decisions, writers: writersOf(writer) }));
      expect(outcome).toEqual({ ok: false, error: { code: 'report_refused', path, retryable: false } });
      expect(requests).toHaveLength(0);
      expect(calls).toHaveLength(0);
      // The pass stored nothing: the draft has no result of the checks, and the run has no report.
      expect(draft).toMatchObject({ version: 1, text });
      expect(draft?.verification).toBeUndefined();
      expect(report).toBeNull();
    }
  });

  test('a worker without the screening makes the citation checks of the report domain only, and the report goes out one time', async () => {
    // The draft is alone in the store, as the fallback report of the fixture mode is, or it has its report, as the
    // synthesis of a worker without the screening and with a writer stores it.
    for (const stored of [false, true]) {
      const r = rig();
      const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT, { report: stored });
      const before = completionsOf(await r.service.listEvents(OWNER, run.id));
      const { outcome, draft, events } = await verify(r, run.id, providersOf());
      // The result names the report of the citation checks alone. No pass of the claims comes.
      expect(outcome).toEqual({ ok: true, result: { artifactId: expect.any(String), version: 1, verificationStatus: 'verified', revised: false } });
      expect((draft?.verification as { claims?: unknown }).claims).toBeUndefined();
      const completion: Completion = { type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' };
      // On that worker, `verified` means that the citation checks passed. The report went out one time: with the
      // draft, or when its verification made it.
      expect(completionsOf(events)).toEqual([completion]);
      expect(before).toEqual(stored ? [completion] : []);
    }
    // The contract states the two behaviors (spec.md §5.3, §13.5): no report is `verified` while the pass of the claims is pending, and on a worker without that pass `verified` means the citation checks alone.
    const { description } = openapiDocument.components.schemas.VerificationStatus;
    expect(description).toMatch(/A worker that checks the claims stores no report before that pass ends, so no report is `verified` while the pass is pending\./);
    expect(description).toMatch(/On a worker that does not check the claims, for example a deployment in the fixture mode, `verified` means that the citation checks alone passed\./);
    expect(openapiDocument.paths['/v1/research-runs/{id}/report'].get.description).toMatch(/A run that fails when a limit stops the checks of the claims has no report, so `report` stays `null`\./);
  });

  test('a second record of the verification after the pass gives the report that the pass stored, and it calls no provider', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions, requests } = decisionProvider({ labelOf: (statement) => (statement === 'The toll is $9.75 for two axles' ? 'not_entailed' : 'entailed') });
    const first = await verify(r, run.id, providersOf({ decisions }));
    // A new record of the same work, as the queue makes it for a new attempt.
    const second = await verify(r, run.id, providersOf({ decisions }), 2);
    // The provider answered one request in all: the second record made no call.
    expect(requests).toHaveLength(1);
    expect(second.outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified', revised: true, claims: { stored: true } } });
    expect(second.report?.id).toBe(first.report?.id);
    expect(reportEventsOf(second.events)).toEqual(reportEventsOf(first.events));
  });

  test('a chunk of the version before a revision that comes after the revision is not published', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT, { report: true });
    const { decisions } = decisionProvider({ labelOf: (statement) => (statement === 'The toll is $9.75 for two axles' ? 'not_entailed' : 'entailed') });
    const revised = await verify(r, run.id, providersOf({ decisions }));
    expect(revised.outcome).toMatchObject({ ok: true, result: { version: 2, revised: true } });
    // Version 2 started. A chunk of version 1 that comes now is refused: one text stays for each version.
    await expect(r.service.publishEvents(run.id, [{ type: 'report.delta', version: 1, offset: 0, text: 'A late chunk.' }])).rejects.toMatchObject({ code: 'conflict', path: 'draft_superseded' });
    expect(reportEventsOf(await r.service.listEvents(OWNER, run.id))).toEqual(reportEventsOf(revised.events));
    expect(reassembleDraft(1, chunksOf(revised.events, 1))).toEqual({ success: true, value: DRAFT });
    // The chunk of version 2 that came before the start of the revision is not refused by its version: the revision published each chunk under its version.
    expect(reassembleDraft(2, chunksOf(revised.events, 2))).toMatchObject({ success: true });
  });

  test('the draft or the report of a version that a later version superseded stores nothing when no report of it exists', async () => {
    const r = rig();
    const run = await fallbackRun(r);
    const dossier = (await r.service.loadRun(run.id)).ledger?.dossier;
    if (dossier === undefined) throw new Error('The run has no dossier.');
    // A writer of version 1 wrote a draft and an artifact, and a later version started before it stored them.
    const written = await writeReport({ writer: writerOf(DRAFT).writer, dossier, context: contextOf(run.id), draft: { mode: run.request.mode, version: 1 }, identity: { id: 'report_late', createdAt: new Date(r.now()).toISOString() } });
    if (!written.success) throw written.error;
    const taskKey = jobTaskKey('research.verify', run.id, { version: 1 }, 1);
    await r.store.tasks.admit({ runId: run.id, taskType: 'research.verify', taskKey, attempt: 1, input: { version: 1 } });
    await r.service.startReportDraft(run.id, { version: 2, taskKey });
    await expect(r.service.storeWriterReport(run.id, { draft: written.value.draft, artifact: written.value.artifact })).rejects.toMatchObject({ code: 'conflict', path: 'draft_superseded' });
    // The draft alone of the superseded version stores nothing either.
    await expect(r.service.storeWriterReport(run.id, { draft: written.value.draft })).rejects.toMatchObject({ code: 'conflict', path: 'draft_superseded' });
    // The store keeps the fallback of version 1 and no report. The revision is version 2.
    expect(await r.service.loadRun(run.id)).toMatchObject({ draft: { version: 1, origin: 'fallback' }, report: null });
    expect(reportEventsOf(await r.service.listEvents(OWNER, run.id)).at(-1)).toEqual({ type: 'report.started', version: 2 });
  });
});

describe('the repair of the writer', () => {
  const REPAIRED = DRAFT.replace('- The toll is $9.75 for two axles [S1] [S2].\n', '');
  const unsupported = { labelOf: (statement: string) => (statement === 'The toll is $9.75 for two axles' ? 'not_entailed' : 'entailed') } as const;

  test('when the time allows, the writer writes the report again with the statements that the checks found, and the pass reads the new draft', async () => {
    const r = rig();
    const fixture = writerOf(DRAFT, REPAIRED);
    // The writer wrote for three seconds, and the verification starts one second after its report.
    const run = await writtenRun(r, fixture.writer, DRAFT, { writingMs: 3_000, afterMs: 1_000 });
    const { decisions } = decisionProvider(unsupported);
    const { outcome, events, draft, report } = await verify(r, run.id, providersOf({ decisions, writers: writersOf(fixture.writer) }));
    // The second call of the writer is a new draft: the next version, with the statement that the checks found.
    expect(fixture.calls).toHaveLength(2);
    expect(fixture.calls[1]).toMatchObject({ version: 2, repair: ['The toll is $9.75 for two axles'] });
    expect(fixture.calls[0]?.repair).toBeUndefined();
    expect(outcome).toMatchObject({ ok: true, result: { version: 2, verificationStatus: 'verified', revised: false, claims: { patched: 0, repaired: true, verdicts: { supported: 4 } } } });
    // The new draft streamed under its version, and the pass read it: its report is the report of the writer, with the result of the pass.
    const started = reportEventsOf(events).findIndex((event) => (event as { type: string; version?: number }).type === 'report.started' && (event as { version: number }).version === 2);
    const revision = reportEventsOf(events).slice(started);
    expect(revision[0]).toEqual({ type: 'report.started', version: 2 });
    expect(revision.at(-1)).toEqual({ type: 'report.completed', version: 2, artifactId: expect.any(String), revised: false, verificationStatus: 'verified' });
    // Version 1 has no report and no completion: a report is stored only after the pass reads its draft. The report
    // of version 2 is the only completion, and the pass read that version.
    expect(completionsOf(events)).toEqual([{ type: 'report.completed', version: 2, revised: false, verificationStatus: 'verified' }]);
    expect(revision.slice(1, -1).length).toBeGreaterThan(0);
    expect(revision.slice(1, -1).every((event) => (event as { type: string; version: number }).type === 'report.delta' && (event as { version: number }).version === 2)).toBe(true);
    expect(reassembleDraft(2, chunksOf(events, 2))).toEqual({ success: true, value: REPAIRED });
    expect(reassembleDraft(1, chunksOf(events, 1))).toEqual({ success: true, value: DRAFT });
    expect(draft).toMatchObject({ version: 2, origin: 'writer', text: REPAIRED });
    expect(judgmentsOf(draft)).toHaveLength(4);
    expect(report?.markdown).not.toContain('The toll is $9.75 for two axles');
    // The run ends as completed: a writer wrote the report and the pass supports each statement.
    const ended = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(ended.run.status).toBe('completed');
  });

  test('a repair that fails changes nothing: the pass ends with the patch of the first draft', async () => {
    const r = rig();
    const failure = new ProviderError('provider_unavailable', { provider: 'fixture', operation: 'synthesize', sent: true, message: 'The writer of the fixture did not answer.' });
    const fixture = writerOf(DRAFT, failure);
    const run = await writtenRun(r, fixture.writer, DRAFT, { writingMs: 3_000 });
    const { decisions } = decisionProvider(unsupported);
    const { outcome, events, report } = await verify(r, run.id, providersOf({ decisions, writers: writersOf(fixture.writer) }));
    expect(fixture.calls).toHaveLength(2);
    expect(outcome).toMatchObject({ ok: true, result: { version: 3, verificationStatus: 'verified', revised: true, claims: { patched: 1, repaired: false } } });
    // Version 2 started for the repair and wrote nothing. The patch is version 3, and its chunks and its completion name it.
    expect(reportEventsOf(events).slice(-3)).toEqual([
      { type: 'report.started', version: 3 },
      { type: 'report.delta', version: 3, offset: 0, text: expect.any(String) },
      { type: 'report.completed', version: 3, artifactId: expect.any(String), revised: true, verificationStatus: 'verified' },
    ]);
    // It is the only completion: no report went out for the first draft before the pass.
    expect(completionsOf(events)).toHaveLength(1);
    expect(report?.markdown).toContain(`${HEDGE_UNSUPPORTED}The toll is $9.75 for two axles [S1] [S2].`);
  });

  test('when the time of the run admits no new call of the writer, the pass patches the draft and makes no repair', async () => {
    const r = rig();
    const fixture = writerOf(DRAFT, REPAIRED);
    // The writer wrote for three seconds. The verification starts thirteen seconds after the synthesis, and the run keeps seventeen.
    const run = await writtenRun(r, fixture.writer, DRAFT, { writingMs: 3_000, afterMs: 13_000 });
    const { decisions } = decisionProvider(unsupported);
    const { outcome, report } = await verify(r, run.id, providersOf({ decisions, writers: writersOf(fixture.writer) }));
    expect(fixture.calls).toHaveLength(1);
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified', revised: true, claims: { patched: 1, repaired: false } } });
    expect(report?.markdown).toContain(`${HEDGE_UNSUPPORTED}The toll is $9.75 for two axles [S1] [S2].`);
  });
});

describe('the loop and the pass of the claims', () => {
  test('the loop waits for the pass of the claims before it ends the run, and a worker without the screening ends the run as before', async () => {
    // A worker that screens the citations: the synthesis stored the draft alone, so no `report.completed` went out after the citation checks and the run has no report. The run waits for the pass of the claims.
    const checking = rig();
    const first = await writtenRun(checking, writerOf(DRAFT).writer, DRAFT);
    const waiting = await round(checking, first, { checkClaims: true });
    expect(waiting.decision).toEqual({ action: 'wait', deadlineAt: expect.any(String) });
    expect(waiting.run.status).toBe('verifying');
    expect((await checking.store.tasks.list(first.id)).map(({ taskType, state }) => [taskType, state])).toEqual([['research.synthesize', 'succeeded'], ['research.verify', 'intended']]);
    // The pass of the claims is pending: no completion went out, and the report operation gives no report.
    expect(completionsOf(waiting.events)).toEqual([]);
    expect(await checking.service.getReport(OWNER, first.id)).toBeNull();
    // The pass ends the wait: a supported report of a writer gives a completed run.
    const { decisions } = decisionProvider();
    const { outcome } = await verify(checking, first.id, providersOf({ decisions }));
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified' } });
    const ended = await round(checking, (await checking.service.loadRun(first.id)).run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(ended.run.status).toBe('completed');
    // The pass published the report of the draft one time. The completion comes before `run.terminal`, and the three agree: one version, `verified`.
    expect(completionsOf(ended.events)).toEqual([{ type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' }]);
    expect(ended.events.at(-2)).toMatchObject({ type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' });
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'completed' });
    expect(await checking.service.getReport(OWNER, first.id)).toMatchObject({ version: 1, verificationStatus: 'verified' });
    // A worker without the screening makes the citation checks of the report domain only, and the run ends at once with the report that the synthesis stored.
    const plain = rig();
    const second = await writtenRun(plain, writerOf(DRAFT).writer, DRAFT, { report: true });
    const direct = await round(plain, second, { checkClaims: false });
    expect(direct.decision).toEqual({ action: 'finish' });
    expect(direct.run.status).toBe('completed');
  });

  test('a run whose record of the verification ended without the pass ends with its report, also in a process that checks the claims', async () => {
    // A process without the screening stored the report of the draft after the citation checks of the report domain, and its record of the verification succeeded.
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT, { report: true });
    const { outcome } = await verify(r, run.id, providersOf());
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified' } });
    // A process with the screening reads the run. No pass can come, so the run ends with the report that exists.
    const ended = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'completed' });
  });

  test('when the spend limit stops the checks and the run fails, the stop reason of the run is `budget` and the terminal event names the limit', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { decisions } = decisionProvider({ failure: BUDGET_REFUSED });
    const { outcome, report } = await verify(r, run.id, providersOf({ decisions }));
    expect(outcome).toEqual({ ok: false, error: { code: 'budget', retryable: false } });
    // The limit stopped the pass, and the pass stored no report (spec.md §5.3, §13.5): the run has no report and no completion.
    expect(report).toBeNull();
    // The record of the task keeps the outcome. The next round fails the run, and the stop reason of the run names the limit.
    const ended = await round(r, run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.verifyBudget, stopReason: 'budget' });
    expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'failed', stopReason: 'budget' });
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The spend limit of the run stopped the checks of the report, so there is no verified report.' });
    // The terminal event, the completions and the report operation agree: the run is `failed`, no `report.completed` exists, and the report is `null`.
    expect(completionsOf(ended.events)).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
  });

  test('when the time limit stops the verification and the run fails, the stop reason of the run is `deadline`', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    // A Fast run keeps its reserve of time for the synthesis and the verification. The round runs at the end of that time.
    const { synthesisStartedAt } = await r.service.loadRun(run.id);
    if (synthesisStartedAt === undefined) throw new Error('The run did not start its synthesis.');
    const deadline = synthesisStartedAt + finalizationReserveOf(run).totalMs;
    const ended = await round(r, run, { checkClaims: true, now: deadline });
    expect(ended.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'failed', stopReason: 'deadline' });
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The time limit of the run ended before its report was ready.' });
    // The terminal event, the completions and the report operation agree: no report is `verified`, because none exists.
    expect(completionsOf(ended.events)).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
  });

  test('when the time limit ends while the pass runs, the run fails, and the result of that pass stores no report', async () => {
    const r = rig();
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT);
    const { synthesisStartedAt } = await r.service.loadRun(run.id);
    if (synthesisStartedAt === undefined) throw new Error('The run did not start its synthesis.');
    const deadline = synthesisStartedAt + finalizationReserveOf(run).totalMs;
    // The pass starts and waits: the provider of the screening answers when the test opens the gate.
    let enter: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const { decisions: answers } = decisionProvider();
    const decisions: WorkerDecisions = {
      checkCitations: async (input, context) => {
        enter();
        await gate;
        return answers.checkCitations!(input, context);
      },
    };
    const passing = verify(r, run.id, providersOf({ decisions }));
    await entered;
    // The round of the loop runs at the end of the reserve of time. The pass did not end, so the run fails.
    const ended = await round(r, run, { checkClaims: true, now: deadline });
    expect(ended.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'failed', stopReason: 'deadline' });
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
    // The pass ends after the run. The service refuses its result: the run keeps no report and no completion.
    open();
    const { outcome } = await passing;
    expect(outcome).toEqual({ ok: false, error: { code: 'run_terminal', retryable: false } });
    const events = await r.service.listEvents(OWNER, run.id);
    expect(completionsOf(events)).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The time limit of the run ended before its report was ready.' });
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
  });

  test('when the pass refuses because the time of the verification passed, the run fails and has no report', async () => {
    const r = rig();
    // The writer wrote for thirty seconds. The verification starts one second later, after the reserve of a Fast run ended.
    const run = await writtenRun(r, writerOf(DRAFT).writer, DRAFT, { writingMs: 30_000 });
    const { decisions } = decisionProvider();
    const { outcome, report, events } = await verify(r, run.id, providersOf({ decisions }));
    expect(outcome).toEqual({ ok: false, error: { code: 'report_refused', retryable: false } });
    expect(report).toBeNull();
    expect(completionsOf(events)).toEqual([]);
    // The next round runs after the end of the reserve of time. The time limit stopped the verification, so the run fails with `deadline`.
    const ended = await round(r, run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'fail', reason: TERMINAL_REASONS.wallClock, stopReason: 'deadline' });
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The time limit of the run ended before its report was ready.' });
    expect(completionsOf(ended.events)).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
  });

  test('the job of the synthesis stores the draft alone in a worker that screens the citations, and the job of the verification stores the report one time', async () => {
    const r = rig();
    const run = await newRun(r);
    await r.service.stopResearch(run.id, { reason: 'sufficient' });
    const fixture = writerOf(DRAFT);
    const { decisions, requests } = decisionProvider();
    const providers = providersOf({ writers: writersOf(fixture.writer), decisions });
    const written = await synthesize(r, run.id, providers);
    // The draft is in the store with its citation checks. No report and no completion exist: the pass of the claims did not start.
    expect(written).toMatchObject({ ok: true, result: { version: 1, origin: 'writer', completion: 'complete' } });
    expect(written.ok && 'verificationStatus' in written.result).toBe(false);
    const after = await r.service.loadRun(run.id);
    expect(after.draft).toMatchObject({ version: 1, origin: 'writer', completion: 'complete', text: DRAFT, verification: { status: 'finished', unsupported: [] } });
    expect(after.report).toBeNull();
    expect(completionsOf(await r.service.listEvents(OWNER, run.id))).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
    expect(requests).toHaveLength(0);
    // The loop in the state of the synthesis moves the run to verification when a draft exists. The ledger of this fixture has no claim that the loop reads, so the test moves the run as that loop does.
    await r.service.advanceRun(run.id, { to: 'verifying' });
    const verifying = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(verifying.decision).toEqual({ action: 'wait', deadlineAt: expect.any(String) });
    expect(verifying.run.status).toBe('verifying');
    expect(completionsOf(verifying.events)).toEqual([]);
    // The pass reads the draft of version 1 and ends. It stores the report of that version with one completion.
    const passed = await verify(r, run.id, providers);
    expect(requests).toHaveLength(1);
    expect(passed.outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified', revised: false } });
    expect(completionsOf(passed.events)).toEqual([{ type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' }]);
    expect(await r.service.getReport(OWNER, run.id)).toMatchObject({ version: 1, verificationStatus: 'verified', revised: false });
    // The loop ends the run after that completion.
    const ended = await round(r, passed.run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(ended.run.status).toBe('completed');
    expect(completionsOf(ended.events)).toEqual([{ type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' }]);
    expect(ended.events.at(-2)).toMatchObject({ type: 'report.completed' });
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'completed' });
    expect(await r.service.getReport(OWNER, run.id)).toMatchObject({ version: 1, verificationStatus: 'verified' });
  });

  test('in a worker that screens the citations, the end of a run by the spend limit leaves the draft alone: the report is not published', async () => {
    const r = rig();
    const run = await newRun(r);
    await r.service.stopResearch(run.id, { reason: 'sufficient' });
    const fixture = writerOf(DRAFT);
    const { decisions } = decisionProvider({ failure: BUDGET_REFUSED });
    const providers = providersOf({ writers: writersOf(fixture.writer), decisions });
    const written = await synthesize(r, run.id, providers);
    expect(written).toMatchObject({ ok: true, result: { version: 1 } });
    expect(completionsOf(await r.service.listEvents(OWNER, run.id))).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
    await r.service.advanceRun(run.id, { to: 'verifying' });
    const verifying = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(verifying.run.status).toBe('verifying');
    const passed = await verify(r, run.id, providers);
    expect(passed.outcome).toEqual({ ok: false, error: { code: 'budget', retryable: false } });
    const ended = await round(r, verifying.run, { checkClaims: true });
    expect(ended.run.status).toBe('failed');
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'failed', reason: 'The spend limit of the run stopped the checks of the report, so there is no verified report.' });
    expect(completionsOf(ended.events)).toEqual([]);
    expect(await r.service.getReport(OWNER, run.id)).toBeNull();
  });

  test('in a worker without the screening, the job of the synthesis stores the report after the citation checks, and the pass publishes no completion again', async () => {
    const r = rig();
    const run = await newRun(r);
    await r.service.stopResearch(run.id, { reason: 'sufficient' });
    const fixture = writerOf(DRAFT);
    const providers = providersOf({ writers: writersOf(fixture.writer) });
    const written = await synthesize(r, run.id, providers);
    // On that worker the citation checks are the whole verification. The report is `verified` after them, with one completion.
    const completion: Completion = { type: 'report.completed', version: 1, revised: false, verificationStatus: 'verified' };
    expect(written).toMatchObject({ ok: true, result: { version: 1, origin: 'writer', completion: 'complete', verificationStatus: 'verified' } });
    expect(completionsOf(await r.service.listEvents(OWNER, run.id))).toEqual([completion]);
    expect(await r.service.getReport(OWNER, run.id)).toMatchObject({ version: 1, verificationStatus: 'verified' });
    await r.service.advanceRun(run.id, { to: 'verifying' });
    // The record of the verification reads the report that exists, and it adds no completion.
    const checked = await verify(r, run.id, providers);
    expect(checked.outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified' } });
    expect(completionsOf(checked.events)).toEqual([completion]);
    const ended = await round(r, checked.run, { checkClaims: false });
    expect(ended.decision).toEqual({ action: 'finish' });
    expect(ended.run.status).toBe('completed');
    expect(completionsOf(ended.events)).toEqual([completion]);
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'completed' });
  });

  test('a run that ends partial keeps the stop reason of its research', async () => {
    const r = rig();
    const run = await fallbackRun(r, 'deadline');
    const { decisions } = decisionProvider();
    const { outcome } = await verify(r, run.id, providersOf({ decisions }));
    expect(outcome).toMatchObject({ ok: true, result: { version: 1, verificationStatus: 'verified' } });
    const ended = await round(r, (await r.service.loadRun(run.id)).run, { checkClaims: true });
    expect(ended.decision).toEqual({ action: 'finish' });
    // The report is partial because a fallback wrote it. The stop reason stays the one of the research, and no limit of the verification changed it.
    expect(await r.service.getRun(OWNER, run.id)).toMatchObject({ status: 'partial', stopReason: 'deadline' });
    expect(ended.events.at(-1)).toMatchObject({ type: 'run.terminal', status: 'partial', reason: 'The report is partial, because a report writer did not write it.' });
  });
});

describe('the ledger that enforces the budget', () => {
  test('the decision provider receives the call of the pass while the run is in verification, and the ledger records the attempt', async () => {
    const database = await createPrivateDatabase({ suffix: 'verify_claims' });
    const pool = new pg.Pool({ connectionString: database.url });
    try {
      await migrate(pool);
      const postgres = PostgresStore.open(pool);
      const service = createResearchService({ store: PostgresRunStore.open(pool), configuration: OPERATIONS_CONFIGURATION });
      const { id } = await service.createRun('verify-owner', { topic: QUESTION, depth: 'quick', idempotencyKey: randomUUID(), harness: { type: 'massively_parallel' } });
      await service.advanceRun(id, { to: 'researching' });
      await service.stopResearch(id, { reason: 'sufficient' });
      await service.advanceRun(id, { to: 'verifying' });
      const sent: string[][] = [];
      // A transport that answers each question as the recorded answer of the citation screening of Jev does.
      const fetch = async (_endpoint: string, init: RequestInit): Promise<Response> => {
        const body = JSON.parse(String(init.body)) as { questions: Record<string, unknown> };
        sent.push(Object.keys(body.questions));
        return new Response(JSON.stringify({ model: 'jev-1.14.0', answers: Object.fromEntries(Object.keys(body.questions).map((key) => [key, { type: 'noul', noul: 0.97 }])), usage: { input_tokens: 410, output_tokens: 40 } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      };
      const ledger = postgres.providerAttempts.budgeted(Date.now);
      const decisions = createJevDecisionProvider({ apiKey: API_KEY, ledger, fetch });
      const draft: ReportDraft = { runId: id, version: 1, origin: 'writer', completion: 'complete', text: DRAFT, verification: { status: 'finished', text: DRAFT, unsupported: [], unknownCitations: [] } };
      const context: CallContext = { runId: id, taskId: randomUUID(), traceId: randomUUID(), reservationId: randomUUID(), deadlineMs: Date.now() + 10_000, signal: new AbortController().signal };
      const checked = await checkClaims({ dossier: dossierOf(id), decisions, judge: undefined, call: () => context, now: Date.now }, draft);
      // The provider received one request with the five statements, and the ledger admitted it and recorded its outcome.
      expect(sent).toEqual([['item_0_entailed', 'item_1_entailed', 'item_2_entailed', 'item_3_entailed', 'item_4_entailed']]);
      expect(checked.pass.judgments.map(({ source, verdict }) => [source, verdict])).toEqual(Array.from({ length: 5 }, () => ['decision_provider', 'supported']));
      expect(await ledger.listAttempts(id)).toMatchObject([{ provider: 'jev', operation: 'judge', status: 'succeeded' }]);
      // The run ended. The ledger refuses the same call, and the provider receives nothing.
      await service.cancelRun('verify-owner', id);
      const input = { citations: [{ statement: 'The toll for a two-axle vehicle is $9.75', passage: DISTRICT_TEXT }] };
      const refused = await decisions.checkCitations(input, context).then(() => undefined, (error: unknown) => error as ProviderError);
      expect(refused).toMatchObject({ code: 'ledger_unavailable', sent: false });
      expect(refused?.budgetRefused).toBe(true);
      expect(sent).toHaveLength(1);
      expect(await ledger.listAttempts(id)).toHaveLength(1);
    } finally {
      await pool.end();
      await database.close();
    }
  }, 240_000);
});
