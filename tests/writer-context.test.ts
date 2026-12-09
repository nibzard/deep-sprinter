import { describe, expect, test } from 'bun:test';
import {
  appendBatch,
  citationIndexFor,
  consolidate,
  createEvidenceLedger,
  freezeDossier,
  setPlan,
  type ClaimEvidenceLink,
  type DerivedCalculation,
  type EvidenceBatch,
  type EvidenceLedger,
  type EvidencePassage,
  type PassageInput,
  type Relation,
  type ResearchClaim,
  type ResearchDossier,
  type SourceSnapshot,
  type SourceTier,
  type StructuredTable,
  type UnresolvedItem,
} from '../src/research/evidence/index';
import type { ResearchMode, ResearchPlan } from '../src/research/runs/index';
import { frameFromDossier, sourcesFromDossier, type ReportArtifact } from '../src/research/reports/index';
import {
  MAX_WRITER_CONTEXT_TOKENS,
  PROVIDER_LIMITS,
  WRITER_CONTEXT_CHARS,
  WRITER_CONTEXT_TOKENS,
  WRITER_RANK_FACTORS,
  WRITER_RANK_WEIGHTS,
  createModelReportWriter,
  writeReport,
  writerContextBlocks,
  writerContextOf,
  writerMessages,
  writerTask,
  type CallContext,
  type TextModel,
  type TextRequest,
  type WriterContext,
  type WriterRank,
  type WriteReportResult,
} from '../src/providers/index';
import { promptTokensOf } from '../src/providers/cerebras/contract';

// The split of the frozen evidence and the context of the writer (spec.md §5.3, §6), and the rank of the evidence.
// The `ResearchDossier` is the `FrozenEvidenceSnapshot`: the complete and immutable record that the freeze captures.
// The `WriterContext` is the projection of the dossier that the writer reads. The 25 tests of the group "the
// instructions and the context of the writer" in `tests/writers.test.ts` keep the contract of T024 on the blocks of
// the context. These tests prove the six acceptance items of T041, and the rules that T041 adds: the rank of the
// evidence, the budget by research mode and the order of the unresolved items. No test reaches a provider.

const RUN = 'run_writer_context_test';
const FROZEN = '2026-12-03T04:00:00.000Z';
const IDENTITY = Object.freeze({ id: 'report_t041_00000001', createdAt: '2026-12-03T04:05:00.000Z' });
const QUESTION = 'What does a two-axle vehicle pay to cross the Golden Gate Bridge?';
const FAST_CHARS = WRITER_CONTEXT_TOKENS.fast * 3;
const FINDINGS = 'supported findings';
const CONFLICTS = 'contested findings (the evidence disagrees; report each side)';
const TABLES = 'tables (deterministic; a report keeps them with the citations of their rows)';
const CALCULATIONS = 'calculations of the research';
const UNRESOLVED = 'unresolved items (the evidence does not settle them)';
const MODES: readonly ResearchMode[] = ['fast', 'deep'];

// The dossier made by hand. The order of the sources makes the citation index: S1 is the district, S2 the newspaper,
// S3 the agency, S4 a blog, S5 a forum, and S6 a page that no claim cites.

type Source = readonly [id: string, title: string, url: string];
const DISTRICT: Source = ['src_district', 'District toll page', 'https://goldengate.org/toll'];
const NEWS: Source = ['src_news', 'Bay News: the toll in 2026', 'https://www.baynews.com/toll-2026'];
const AGENCY: Source = ['src_agency', 'Transportation agency: the toll', 'https://www.dot.ca.gov/tolls'];
const BLOG: Source = ['src_blog', 'A blog on the toll in 2019', 'https://blog.example.org/toll-2019'];
const FORUM: Source = ['src_forum', 'Bridge fans forum', 'https://forum.bridgefans.org/t/975'];
const SOURCES: readonly Source[] = [
  DISTRICT,
  NEWS,
  AGENCY,
  BLOG,
  FORUM,
  ['src_fastrak', 'FasTrak account types', 'https://www.bayareafastrak.org/en/account/types.dor'],
];

const snapshotOf = ([id, title, url]: Source): SourceSnapshot => ({
  id,
  runId: RUN,
  url,
  canonicalUrl: url,
  title,
  retrievedAt: FROZEN,
  provider: 'fixture',
  captureType: 'full_content',
  contentHash: `hash_${id}`,
  contentRef: `content/${RUN}/${id}`,
});

/** A passage of a claim, with the tier of its source and the confidence that a worker stated for the link. */
interface Quote {
  readonly source: Source;
  readonly text: string;
  readonly tier?: SourceTier;
  readonly confidence?: number;
}

interface ClaimSpec {
  readonly id: string;
  readonly text: string;
  /** The required questions of the plan that the claim answers. */
  readonly questions?: readonly string[];
  /** The passages that support the claim. */
  readonly support?: readonly Quote[];
  /** The passages that contradict the claim. A claim with one is `contested`. */
  readonly against?: readonly Quote[];
}

const PLAN: ResearchPlan = {
  question: QUESTION,
  requiredQuestions: [
    { id: 'q_toll', text: 'What is the toll?', importance: 3 },
    { id: 'q_revenue', text: 'What was the revenue?', importance: 1 },
    { id: 'q_history', text: 'How did the toll change?', importance: 2 },
  ],
  branches: [],
};

const quote = (source: Source, text: string, options: { readonly tier?: SourceTier; readonly confidence?: number } = {}): Quote => ({
  source,
  text,
  ...options,
});

function dossierOf(claims: readonly ClaimSpec[], patch: Partial<ResearchDossier> = {}): ResearchDossier {
  const passages: EvidencePassage[] = [];
  const links: ClaimEvidenceLink[] = [];
  const researched: ResearchClaim[] = claims.map(({ id, text, questions = [], support = [], against = [] }) => {
    const linkOf = (passage: Quote, relation: 'supports' | 'contradicts', position: number): void => {
      const passageId = `p_${id}_${relation}_${position}`;
      passages.push({ id: passageId, sourceId: passage.source[0], text: passage.text });
      links.push({
        claimId: id,
        passageId,
        relation,
        ...(passage.tier === undefined ? {} : { sourceTier: passage.tier }),
        ...(passage.confidence === undefined ? {} : { judgment: { providerId: 'fixture', modelId: 'worker-1', score: passage.confidence } }),
      });
    };
    support.forEach((passage, position) => linkOf(passage, 'supports', position));
    against.forEach((passage, position) => linkOf(passage, 'contradicts', position));
    return {
      id,
      runId: RUN,
      version: 1,
      text,
      kind: 'fact',
      status: against.length > 0 ? 'contested' : support.length > 0 ? 'supported' : 'open',
      requiredQuestionIds: [...questions],
      branchIds: [],
      evidenceIds: [],
      contradictionGroupIds: [],
    };
  });
  const sources = SOURCES.map(snapshotOf);
  return {
    runId: RUN,
    version: 1,
    frozenAt: FROZEN,
    question: QUESTION,
    plan: PLAN,
    claims: researched,
    passages,
    links,
    sources,
    contradictionGroups: [],
    unresolved: [],
    coverage: [],
    verdicts: [],
    citations: citationIndexFor(sources),
    stopReason: 'sufficient',
    ...patch,
  };
}

/** Many findings of the same size, so that the budget of a mode cuts the list of the findings. */
function manyFindings(count: number, chars: number): ResearchDossier {
  return dossierOf(
    Array.from({ length: count }, (_, index) => ({
      id: `c_${index}`,
      text: `Claim ${index + 1}.`,
      questions: ['q_toll'],
      support: [quote(DISTRICT, 'x'.repeat(chars))],
    })),
  );
}

const idsOf = (context: WriterContext): string[] => context.findings.map(({ claim }) => claim.id);
const labelsOf = (context: WriterContext): string[] => writerContextBlocks(context).map(([label]) => label);
const blockOf = (context: WriterContext, label: string): string =>
  writerContextBlocks(context).find(([own]) => own === label)?.[1] ?? '';
const userMessageOf = (context: WriterContext, mode: ResearchMode): string => writerMessages(context, mode)[1]?.content ?? '';

/** The characters of the lines of the findings of a context: what the budget of the findings holds. */
function charactersOfFindings(context: WriterContext): number {
  const lines = blockOf(context, FINDINGS).split('\n');
  const cut = lines[0]?.startsWith('The budget of this context left out') ? 1 : 0;
  return lines.slice(cut).reduce((sum, line) => sum + line.length + 1, 0);
}

/** The factors of a rank in the order of the specification: relevance, independence, authority and coverage. */
type RankValues = readonly [relevance: number, independence: number, authority: number, coverage: number];

/** The rank has the four values, and its score is their weighted sum. */
function expectRank(rank: WriterRank, [relevance, independence, authority, coverage]: RankValues): void {
  expect([rank.relevance, rank.independence, rank.authority, rank.coverage]).toEqual([relevance, independence, authority, coverage]);
  expect(rank.score).toBeCloseTo(
    WRITER_RANK_WEIGHTS.relevance * relevance +
      WRITER_RANK_WEIGHTS.independence * independence +
      WRITER_RANK_WEIGHTS.authority * authority +
      WRITER_RANK_WEIGHTS.coverage * coverage,
    12,
  );
}

/** The scores of the findings never grow from one finding to the next. */
function expectDescending(context: WriterContext): void {
  const scores = context.findings.map(({ rank }) => rank.score);
  for (const [index, score] of scores.entries()) {
    if (index > 0) expect(score).toBeLessThanOrEqual(scores[index - 1] as number);
  }
}

// The dossier that the evidence domain makes. Each batch quotes its pages: a passage is a verbatim excerpt of the
// content of a source. The lines that no passage quotes mark the raw content of a page.

const AT = '2026-11-28T04:00:00.000Z';
const FROZEN_AT = '2026-11-28T04:30:00.000Z';
const PAGE_MARKER = 'This line is the raw content of the page, and no passage quotes it (7f3a).';
const pageOf = (lines: readonly string[]): string =>
  `${lines.join('\n')}\n${Array.from({ length: 30 }, (_, index) => `Line ${index + 1} of the page. ${PAGE_MARKER}`).join('\n')}`;

type Page = readonly [url: string, title: string, content: string];
const DISTRICT_PAGE: Page = [
  'https://goldengate.org/toll',
  'District toll page',
  pageOf([
    'The Golden Gate Bridge district reports that the toll for a two-axle vehicle is $9.75.',
    'Toll revenue reached $120 million in 2024, up from $118 million.',
    'The board will meet in December 2026 to vote on the toll for 2027.',
  ]),
];
const NEWS_PAGE: Page = [
  'https://www.baynews.com/toll-2026',
  'Bay News: the toll in 2026',
  pageOf(['Bay News confirmed on Tuesday that a two-axle vehicle pays $9.75 to cross the bridge.', 'It rose from $7 in 2019.']),
];
const AGENCY_PAGE: Page = [
  'https://www.dot.ca.gov/tolls',
  'Transportation agency: the toll',
  pageOf(['A two-axle vehicle paid $6 to cross the bridge in 2019.']),
];
const FASTRAK_PAGE: Page = [
  'https://www.bayareafastrak.org/en/account/types.dor',
  'FasTrak account types',
  pageOf(['An open account needs no transponder.']),
];
const PAGES: readonly Page[] = [DISTRICT_PAGE, NEWS_PAGE, AGENCY_PAGE, FASTRAK_PAGE];

const TOLL_CLAIM = 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.';
const REVENUE_CLAIM = 'Toll revenue reached $120 million in 2024.';
const OPEN_CLAIM = 'The toll will rise in 2027.';
const RISE_CLAIM = 'The toll rose from $7 in 2019.';
const SIX_CLAIM = 'A two-axle vehicle paid $6 to cross the bridge in 2019.';

interface LedgerQuote {
  readonly source: string;
  readonly text: string;
  readonly relation?: Relation;
}
interface LedgerCandidate {
  readonly text: string;
  readonly questions?: readonly string[];
  readonly quotes: readonly LedgerQuote[];
}
/** A batch: its identifier, its branch, its pages by the identifier of the source, and the claims of the worker. */
type BatchSpec = readonly [id: string, branchId: string, sources: Readonly<Record<string, Page>>, candidates: readonly LedgerCandidate[]];

function batchOf([id, branchId, sources, candidates]: BatchSpec): EvidenceBatch {
  const passages: PassageInput[] = [];
  return {
    id,
    runId: RUN,
    branchId,
    sources: Object.entries(sources).map(([sourceId, [url, title, content]]) => ({
      snapshot: {
        id: sourceId,
        runId: RUN,
        url,
        canonicalUrl: url,
        title,
        retrievedAt: AT,
        provider: 'parallel',
        captureType: 'full_content',
        contentHash: `hash-${sourceId}`,
        contentRef: `content/${RUN}/${sourceId}`,
      },
      content,
    })),
    passages,
    candidates: candidates.map((candidate, index) => ({
      key: `c${index}`,
      text: candidate.text,
      kind: 'fact',
      requiredQuestionIds: [...(candidate.questions ?? [])],
      evidence: candidate.quotes.map((passage, position) => {
        const key = `p${index}_${position}`;
        passages.push({ key, sourceId: passage.source, text: passage.text });
        return { passageKey: key, relation: passage.relation ?? 'supports' };
      }),
    })),
  };
}

const BATCHES: readonly BatchSpec[] = [
  [
    'batch_1',
    'branch_a',
    { src_district: DISTRICT_PAGE },
    [
      { text: TOLL_CLAIM, questions: ['q_toll'], quotes: [{ source: 'src_district', text: 'the toll for a two-axle vehicle is $9.75' }] },
      { text: REVENUE_CLAIM, questions: ['q_revenue'], quotes: [{ source: 'src_district', text: 'Toll revenue reached $120 million in 2024' }] },
      {
        text: OPEN_CLAIM,
        questions: ['q_history'],
        quotes: [{ source: 'src_district', text: 'The board will meet in December 2026 to vote on the toll for 2027.', relation: 'insufficient' }],
      },
    ],
  ],
  [
    'batch_2',
    'branch_b',
    { src_news: NEWS_PAGE },
    [
      { text: TOLL_CLAIM, questions: ['q_toll'], quotes: [{ source: 'src_news', text: 'a two-axle vehicle pays $9.75 to cross the bridge' }] },
      { text: RISE_CLAIM, questions: ['q_history'], quotes: [{ source: 'src_news', text: 'It rose from $7 in 2019.' }] },
    ],
  ],
  [
    'batch_3',
    'branch_c',
    { src_agency: AGENCY_PAGE, src_news: NEWS_PAGE },
    [
      {
        text: SIX_CLAIM,
        questions: ['q_history'],
        quotes: [
          { source: 'src_agency', text: 'A two-axle vehicle paid $6 to cross the bridge in 2019.' },
          { source: 'src_news', text: 'It rose from $7 in 2019.', relation: 'contradicts' },
        ],
      },
    ],
  ],
  // A page that the research captured and that no claim quotes.
  ['batch_4', 'branch_d', { src_fastrak: FASTRAK_PAGE }, []],
];

/** Appends the batches as the coordinator does, with a consolidation after each one, and then freezes the dossier. */
function freezeOf(batches: readonly BatchSpec[]): { readonly ledger: EvidenceLedger; readonly dossier: ResearchDossier } {
  const created = createEvidenceLedger({ runId: RUN, question: QUESTION, referenceTime: AT });
  if (!created.success) throw new Error(created.error.message);
  const planned = setPlan(created.ledger, PLAN);
  if (!planned.success) throw new Error(planned.error.message);
  let ledger = planned.ledger;
  for (const batch of batches) {
    const appended = appendBatch(ledger, batchOf(batch));
    if (!appended.success) throw new Error(appended.error.message);
    if (appended.rejected.length > 0) {
      throw new Error(appended.rejected.map((item) => `${item.path}: ${item.code} ${item.message}`).join('; '));
    }
    ledger = consolidate(appended.ledger).ledger;
  }
  const frozen = freezeDossier(ledger, { frozenAt: FROZEN_AT, stopReason: 'sufficient' });
  if (!frozen.success) throw new Error(frozen.error.message);
  return { ledger: frozen.ledger, dossier: frozen.dossier };
}

/** `true` when a value and each value in it are frozen at runtime. */
function fullyFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(fullyFrozen);
}

function contextOf(): CallContext {
  return {
    runId: RUN,
    taskId: 'task_synthesis',
    traceId: 'trace_1',
    deadlineMs: Date.parse(FROZEN) + 60_000,
    reservationId: 'reservation_1',
    signal: new AbortController().signal,
  };
}

interface FakeTextModel extends TextModel {
  /** Each request of the writer, in their order. */
  readonly calls: readonly TextRequest[];
}

/** A model that writes one given text, and that records each request. */
function modelWriting(text: string): FakeTextModel {
  const calls: TextRequest[] = [];
  return {
    provider: 'fixture',
    model: 'writer-1',
    calls,
    async *streamText(request: TextRequest) {
      calls.push(request);
      yield text;
    },
  };
}

async function collect<Item>(source: AsyncIterable<Item>): Promise<Item[]> {
  const items: Item[] = [];
  for await (const item of source) items.push(item);
  return items;
}

/** A draft with a title and the two required sections. Each statement cites `citation`. */
const draftCiting = (citation: string): string =>
  [
    '# The toll of the Golden Gate Bridge for a two-axle vehicle',
    '',
    '## Executive summary',
    '',
    `A two-axle vehicle pays $9.75 to cross the bridge ${citation}.`,
    '',
    '## Direct answer',
    '',
    `The district states a toll of $9.75 ${citation}.`,
  ].join('\n');

const writeOf = (dossier: ResearchDossier, text: string): Promise<WriteReportResult> =>
  writeReport({
    writer: createModelReportWriter(modelWriting(text)),
    dossier,
    context: contextOf(),
    draft: { mode: 'fast', version: 1 },
    identity: IDENTITY,
  });

function artifactOf(result: WriteReportResult): ReportArtifact {
  if (!result.success) throw new Error(`The report was not built: ${JSON.stringify(result.error)}`);
  return result.value.artifact;
}

describe('the frozen dossier and the context of the writer: acceptance 1', () => {
  const { ledger, dossier } = freezeOf(BATCHES);

  test('the dossier of the freeze is the complete record of the evidence, and nothing changes it after the freeze', () => {
    // Each source, passage, link and claim of the four batches is in the dossier.
    expect([dossier.version, dossier.frozenAt, dossier.stopReason]).toEqual([1, FROZEN_AT, 'sufficient']);
    expect([dossier.question, dossier.plan]).toEqual([QUESTION, PLAN]);
    expect(dossier.sources.map((source) => [source.id, source.contentRef])).toEqual([
      ['src_district', `content/${RUN}/src_district`],
      ['src_news', `content/${RUN}/src_news`],
      ['src_agency', `content/${RUN}/src_agency`],
      ['src_fastrak', `content/${RUN}/src_fastrak`],
    ]);
    expect(dossier.passages.map((passage) => passage.text)).toEqual([
      'the toll for a two-axle vehicle is $9.75',
      'Toll revenue reached $120 million in 2024',
      'The board will meet in December 2026 to vote on the toll for 2027.',
      'a two-axle vehicle pays $9.75 to cross the bridge',
      'It rose from $7 in 2019.',
      'A two-axle vehicle paid $6 to cross the bridge in 2019.',
    ]);
    expect(dossier.claims.map((claim) => [claim.id, claim.text, claim.status])).toEqual([
      ['claim-1', TOLL_CLAIM, 'supported'],
      ['claim-2', REVENUE_CLAIM, 'supported'],
      ['claim-3', OPEN_CLAIM, 'open'],
      ['claim-4', RISE_CLAIM, 'supported'],
      ['claim-5', SIX_CLAIM, 'contested'],
    ]);
    // The links of one claim stay together, also when a second batch states the claim again.
    expect(dossier.links.map((link) => [link.claimId, link.relation])).toEqual([
      ['claim-1', 'supports'],
      ['claim-1', 'supports'],
      ['claim-2', 'supports'],
      ['claim-3', 'insufficient'],
      ['claim-4', 'supports'],
      ['claim-5', 'supports'],
      ['claim-5', 'contradicts'],
    ]);
    expect(dossier.contradictionGroups.map((group) => [group.id, group.claimIds])).toEqual([['contradiction-1', ['claim-4', 'claim-5']]]);
    expect(dossier.coverage).toEqual([
      { requiredQuestionId: 'q_toll', state: 'covered', claimIds: ['claim-1'] },
      { requiredQuestionId: 'q_revenue', state: 'covered', claimIds: ['claim-2'] },
      { requiredQuestionId: 'q_history', state: 'partial', claimIds: ['claim-3', 'claim-4', 'claim-5'] },
    ]);
    expect(dossier.unresolved).toEqual([
      {
        questionId: 'q_history',
        description: 'A finding that answers this required question is contested or refuted, so its answer is not sure: "How did the toll change?"',
        importance: 2,
      },
      {
        claimIds: ['claim-4', 'claim-5'],
        description: 'The evidence disagrees between 2 findings, and the research did not settle which is correct: "The toll rose from $7 in 2019." and "A two-axle vehicle paid $6 to cross the bridge in 2019."',
        importance: 2,
      },
    ]);

    // The record is immutable: each value in it is frozen at runtime, and a change throws.
    expect(fullyFrozen(dossier)).toBe(true);
    expect(() => {
      (dossier.claims as ResearchClaim[]).push(dossier.claims[0] as ResearchClaim);
    }).toThrow();

    // A batch that arrives after the freeze changes nothing, and a second freeze returns the same dossier.
    const before = JSON.stringify(dossier);
    const late = appendBatch(ledger, batchOf(['batch_5', 'branch_e', {}, []]));
    expect(late.success).toBe(false);
    if (!late.success) expect(late.error.code).toBe('dossier_frozen');
    expect(JSON.stringify(dossier)).toBe(before);
    expect(freezeOf(BATCHES).dossier).toEqual(dossier);
  });

  test('the context is a projection of the dossier: it reads the record and it changes nothing in it', () => {
    const before = JSON.stringify(dossier);
    const deep = writerContextOf(dossier, 'deep');
    const fast = writerContextOf(dossier, 'fast');
    expect(JSON.stringify(dossier)).toBe(before);

    // Each claim and each passage of the context is the claim or the passage of the dossier.
    for (const finding of [...deep.findings, ...deep.conflicts]) {
      expect(dossier.claims.includes(finding.claim)).toBe(true);
      for (const { passage } of [...finding.support, ...finding.against]) expect(dossier.passages.includes(passage)).toBe(true);
    }
    expect([deep.question, deep.plan.map(({ id }) => id)]).toEqual([QUESTION, ['q_toll', 'q_revenue', 'q_history']]);
    expect(deep.unresolved.every((item) => dossier.unresolved.includes(item))).toBe(true);

    // The dossier keeps more than the context gives: the open claim, the contradiction groups, each raw link, the
    // citation of each source and the page that no claim quotes.
    expect(idsOf(deep)).toEqual(['claim-1', 'claim-4', 'claim-2']);
    expect(deep.conflicts.map(({ claim }) => claim.id)).toEqual(['claim-5']);
    expect(deep.sources.map((source) => source.citationId)).toEqual(['S1', 'S2', 'S3']);
    expect(dossier.citations.map((citation) => citation.citationId)).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect(dossier.claims.length).toBe(deep.findings.length + deep.conflicts.length + 1);
    expect(dossier.links.length).toBeGreaterThan(
      [...deep.findings, ...deep.conflicts].reduce((sum, finding) => sum + finding.support.length + finding.against.length, 0),
    );
    expect('contradictionGroups' in deep).toBe(false);
    expect('citations' in deep).toBe(false);

    // The same dossier gives the same context on each call, and the context depends on the record only: a copy of the
    // dossier as JSON gives the same context.
    expect(writerContextOf(dossier)).toEqual(deep);
    expect(writerContextOf(JSON.parse(JSON.stringify(dossier)) as ResearchDossier)).toEqual(deep);
    // A small dossier fits in the budget of each mode, so both modes read the same evidence.
    expect(fast).toEqual(deep);
  });
});

describe('the budget of the context by research mode: acceptance 2', () => {
  test('the context of Fast holds at most 15K input tokens, and the context of Deep at most 50K', () => {
    expect(WRITER_CONTEXT_TOKENS).toEqual({ fast: 15_000, deep: 50_000 });
    expect([WRITER_CONTEXT_CHARS, FAST_CHARS]).toEqual([150_000, 45_000]);
    const dossier = manyFindings(400, 900);

    const deep = writerContextOf(dossier, 'deep');
    const fast = writerContextOf(dossier, 'fast');
    // The findings use the budget of each mode almost to its end, and they stay under it.
    expect(charactersOfFindings(deep)).toBeLessThanOrEqual(WRITER_CONTEXT_CHARS);
    expect(charactersOfFindings(deep)).toBeGreaterThan(WRITER_CONTEXT_CHARS - 1_000);
    expect(charactersOfFindings(fast)).toBeLessThanOrEqual(FAST_CHARS);
    expect(charactersOfFindings(fast)).toBeGreaterThan(FAST_CHARS - 1_000);
    expect([deep.omitted.findings, fast.omitted.findings]).toEqual([400 - deep.findings.length, 400 - fast.findings.length]);
    expect(blockOf(fast, FINDINGS).split('\n')[0]).toBe(`The budget of this context left out ${fast.omitted.findings} more supported claims.`);

    // The estimate of the adapter for the complete request is a little above the budget. The instructions, the marks of
    // the blocks and the task make about 1,000 tokens. The plan and the citation index (1 source here) are not in the
    // budget.
    const estimateOf = (context: WriterContext, mode: ResearchMode): number => promptTokensOf(writerMessages(context, mode), {});
    expect(estimateOf(fast, 'fast')).toBeGreaterThan(WRITER_CONTEXT_TOKENS.fast);
    expect(estimateOf(fast, 'fast')).toBeLessThanOrEqual(WRITER_CONTEXT_TOKENS.fast + 1_200);
    expect(estimateOf(deep, 'deep')).toBeGreaterThan(WRITER_CONTEXT_TOKENS.deep);
    expect(estimateOf(deep, 'deep')).toBeLessThanOrEqual(WRITER_CONTEXT_TOKENS.deep + 1_200);

    // Fast reads the start of the list of Deep: the findings with the best evidence.
    expect(fast.findings.length).toBeLessThan(deep.findings.length);
    expect(idsOf(fast)).toEqual(idsOf(deep).slice(0, fast.findings.length));
    // A call without a mode gets the budget of Deep.
    expect(writerContextOf(dossier)).toEqual(deep);
    expectDescending(deep);
  });

  test('a budget that the caller states takes the place of the budget of the mode', () => {
    const dossier = manyFindings(400, 900);
    const deep = writerContextOf(dossier, 'deep');
    const fast = writerContextOf(dossier, 'fast');
    // The budget of Fast with the mode Deep gives the evidence of Fast, and the budget of Deep with the mode Fast gives
    // the evidence of Deep. The mode sets the length that the instructions ask for, and nothing else in the context.
    expect(writerContextOf(dossier, 'deep', WRITER_CONTEXT_TOKENS.fast)).toEqual(fast);
    expect(writerContextOf(dossier, 'fast', WRITER_CONTEXT_TOKENS.deep)).toEqual(deep);
    // A budget between the two keeps the findings with the best evidence: the start of the list of Deep.
    const middle = writerContextOf(dossier, 'fast', 30_000);
    expect(middle.findings.length).toBeGreaterThan(fast.findings.length);
    expect(middle.findings.length).toBeLessThan(deep.findings.length);
    expect(idsOf(middle)).toEqual(idsOf(deep).slice(0, middle.findings.length));
    expect(charactersOfFindings(middle)).toBeLessThanOrEqual(30_000 * 3);
    expect(middle.omitted.findings).toBe(400 - middle.findings.length);
  });

  test('the largest budget that a deployment sets leaves half of a message of the port for the rest of the request', () => {
    // One token is 3 characters, and a message of the port holds at most `PROVIDER_LIMITS.textMessageChars`.
    expect(MAX_WRITER_CONTEXT_TOKENS * 3 * 2).toBeLessThanOrEqual(PROVIDER_LIMITS.textMessageChars);
    expect((MAX_WRITER_CONTEXT_TOKENS + 1) * 3 * 2).toBeGreaterThan(PROVIDER_LIMITS.textMessageChars);
    // The budget of each preset is under that largest budget.
    for (const mode of ['fast', 'deep'] as const) expect(WRITER_CONTEXT_TOKENS[mode]).toBeLessThan(MAX_WRITER_CONTEXT_TOKENS);
  });

  test('a small dossier gives a short context: the budget is a ceiling and not a size to reach', () => {
    const { dossier } = freezeOf(BATCHES);
    const fast = writerContextOf(dossier, 'fast');
    const deep = writerContextOf(dossier, 'deep');
    // The context has the evidence of the dossier, and nothing added to reach the budget.
    expect(fast.omitted).toEqual({ tables: 0, calculations: 0, unresolved: 0, findings: 0 });
    expect(charactersOfFindings(fast)).toBeLessThan(2_000);
    expect(promptTokensOf(writerMessages(fast, 'fast'), {})).toBeLessThan(3_000);
    // The two modes read the same evidence. The requests differ in the length that the instructions ask for only.
    expect(fast).toEqual(deep);
    expect(userMessageOf(fast, 'fast')).toBe(userMessageOf(deep, 'deep').replace(writerTask('deep'), writerTask('fast')));
  });

  test('a character of another script counts as 2 tokens, so the context stays within its budget in tokens', () => {
    // The adapter estimates 2 tokens for each character that is not ASCII. A passage of 4,000 characters of another
    // script is about 8,000 tokens, and 8,000 characters are far below the budget in characters.
    const CHINESE = '金门大桥的两轴车辆通行费为九点七五美元，由大桥行政区收取并用于桥体的日常维护和保养。';
    const text = CHINESE.repeat(Math.ceil(4_000 / CHINESE.length));
    const dossier = dossierOf(
      Array.from({ length: 8 }, (_, index) => ({
        id: `c_${index + 1}`,
        text: `通行费 ${index + 1}。`,
        questions: ['q_toll'],
        support: [quote(DISTRICT, text)],
      })),
    );
    const fast = writerContextOf(dossier, 'fast');
    const deep = writerContextOf(dossier, 'deep');
    // Six findings of about 8,000 tokens fill the budget of Deep. One fills a little more than half of Fast.
    expect([idsOf(deep), deep.omitted.findings]).toEqual([['c_1', 'c_2', 'c_3', 'c_4', 'c_5', 'c_6'], 2]);
    expect([idsOf(fast), fast.omitted.findings]).toEqual([['c_1'], 7]);
    expect(promptTokensOf(writerMessages(fast, 'fast'), {})).toBeLessThanOrEqual(WRITER_CONTEXT_TOKENS.fast + 1_200);
    expect(promptTokensOf(writerMessages(deep, 'deep'), {})).toBeLessThanOrEqual(WRITER_CONTEXT_TOKENS.deep + 1_200);
    // In characters, the eight findings are far below the budget of Deep. In tokens, the seventh is above it.
    expect(dossier.passages.reduce((sum, passage) => sum + passage.text.length, 0)).toBeLessThan(WRITER_CONTEXT_CHARS / 4);
  });

  test('a character outside the Basic Multilingual Plane is one character, and it counts as 6', () => {
    // U+1F600 has two code units and one code point. 7,500 of them are 15,000 tokens by the estimate of the adapter,
    // and 15,000 code units only. With the line of its claim, the finding is above the budget of Fast.
    const emoji = String.fromCodePoint(0x1f600);
    const finding = (count: number): ResearchDossier =>
      dossierOf([{ id: 'c_1', text: 'A finding.', questions: ['q_toll'], support: [quote(DISTRICT, emoji.repeat(count))] }]);
    const over = writerContextOf(finding(7_500), 'fast');
    expect([idsOf(over), over.omitted.findings]).toEqual([[], 1]);
    expect(userMessageOf(over, 'fast')).not.toContain(emoji);
    // 7,400 of them are 14,800 tokens. The finding fits with the line of its claim.
    const within = writerContextOf(finding(7_400), 'fast');
    expect([idsOf(within), within.omitted.findings]).toEqual([['c_1'], 0]);
  });

  test('the context holds the question, the plan with its coverage, the findings, the conflicts, the tables, the calculations and the unresolved items', () => {
    const { dossier } = freezeOf(BATCHES);
    const toll = dossier.claims.find((claim) => claim.text === TOLL_CLAIM) as ResearchClaim;
    const table: StructuredTable = {
      id: 'table_1',
      title: 'Toll by vehicle',
      columns: ['Vehicle', 'Toll'],
      rows: [
        ['Two axles', '$9.75'],
        ['Carpool', 'Free'],
      ],
      cellProvenance: [
        [{ sourceIds: ['src_district'] }, { claimId: toll.id }],
        [null, null],
      ],
    };
    const calculation: DerivedCalculation = {
      id: 'calc_1',
      snippet: '120 - 118',
      inputRefs: [toll.id],
      units: 'million USD',
      runtimeVersion: 'bun-1.4.4',
      output: '2',
    };
    const context = writerContextOf({ ...dossier, structuredTables: [table], derivedCalculations: [calculation] });

    expect(labelsOf(context)).toEqual([
      'research question',
      'research plan',
      'citation index',
      FINDINGS,
      CONFLICTS,
      TABLES,
      CALCULATIONS,
      UNRESOLVED,
    ]);
    expect(context.question).toBe(QUESTION);
    // The plan states the coverage of each required question.
    expect(blockOf(context, 'research plan')).toBe(
      [
        '- Q1 (importance 3; covered): What is the toll?',
        '- Q2 (importance 1; covered): What was the revenue?',
        '- Q3 (importance 2; partly covered): How did the toll change?',
      ].join('\n'),
    );
    // The quantitative data keeps its citations: a table cites a source of each row, and a calculation cites the claims
    // that it uses.
    expect(context.tables.map(({ table: { id }, rowCitations }) => [id, rowCitations])).toEqual([['table_1', [['S1', 'S2'], []]]]);
    expect(context.calculations).toEqual([{ calculation, citations: ['S1', 'S2'] }]);
    expect(blockOf(context, TABLES)).toBe(
      ['### Toll by vehicle', '| Vehicle | Toll | Citations |', '| --- | --- | --- |', '| Two axles | $9.75 | [S1] [S2] |', '| Carpool | Free |  |'].join(
        '\n',
      ),
    );
    expect(blockOf(context, CALCULATIONS)).toBe('- 2 million USD: 120 - 118 [S1] [S2]');
    // The findings follow the rank of their evidence, and each one states why it has its position.
    expect(idsOf(context)).toEqual(['claim-1', 'claim-4', 'claim-2']);
    expectRank(context.findings[0]?.rank as WriterRank, [1, 2 / 3, 0.75, 1]);
    expectRank(context.findings[1]?.rank as WriterRank, [2 / 3, 1 / 2, 0.75, 1]);
    expectRank(context.findings[2]?.rank as WriterRank, [1 / 3, 1 / 2, 0.75, 1]);
    expectDescending(context);
  });
});

describe('the citation index of the context: acceptance 3', () => {
  const { dossier } = freezeOf(BATCHES);

  test('the citation index of the context is a part of the index of the frozen dossier, and each identifier resolves to one source', () => {
    const index = sourcesFromDossier(dossier);
    // The frozen dossier has the index, and the frame of a report reads the same index.
    expect(dossier.citations).toEqual(index);
    expect(frameFromDossier(dossier).sources).toEqual(index);
    const context = writerContextOf(dossier);
    expect(context.sources).toEqual([index[0], index[1], index[2]]);
    // Each source of the index of the context has the identifier, the title and the address of the frozen record.
    expect(context.sources).toEqual(
      context.sources.map(({ sourceId }) => {
        const source = dossier.sources.find((item) => item.id === sourceId) as SourceSnapshot;
        const citation = dossier.citations.find((item) => item.sourceId === sourceId) as { citationId: string };
        return { citationId: citation.citationId, sourceId, title: source.title, url: source.url, canonicalUrl: source.canonicalUrl };
      }),
    );
  });

  test('the order in which the research captured the sources decides the identifiers, in the dossier and in the context alike', () => {
    const [first, second, third, fourth] = BATCHES as readonly [BatchSpec, BatchSpec, BatchSpec, BatchSpec];
    // The same batches in another order: the agency comes first, then the newspaper and the district. The page that no
    // claim quotes stays last.
    const other = freezeOf([third, second, first, fourth]).dossier;
    expect(other.sources.map((source) => source.id)).toEqual(['src_agency', 'src_news', 'src_district', 'src_fastrak']);
    const identifiers = sourcesFromDossier(other).map((source) => [source.citationId, source.sourceId]);
    expect(identifiers).toEqual([
      ['S1', 'src_agency'],
      ['S2', 'src_news'],
      ['S3', 'src_district'],
      ['S4', 'src_fastrak'],
    ]);
    expect(other.citations.map((citation) => [citation.citationId, citation.sourceId])).toEqual(identifiers);
    expect(frameFromDossier(other).sources).toEqual(sourcesFromDossier(other));
    // The index of the context is a part of that index, with the identifiers of the frozen record.
    expect(writerContextOf(other).sources.map((source) => [source.citationId, source.sourceId])).toEqual(identifiers.slice(0, 3));
    // The first dossier makes other identifiers for the same sources.
    expect(sourcesFromDossier(dossier).map((source) => [source.citationId, source.sourceId])).toEqual([
      ['S1', 'src_district'],
      ['S2', 'src_news'],
      ['S3', 'src_agency'],
      ['S4', 'src_fastrak'],
    ]);
  });

  test('the same frozen dossier gives the same request on each call, and it cites the identifiers of its index only', () => {
    const context = writerContextOf(dossier);
    for (const mode of MODES) {
      const first = writerMessages(context, mode);
      expect(writerMessages(writerContextOf(dossier), mode)).toEqual(first);
      const user = first[1]?.content ?? '';
      const cited = [...new Set([...user.matchAll(/\[(S\d+)\]/g)].map((match) => match[1]))].sort();
      expect(cited).toEqual(context.sources.map((source) => source.citationId));
    }
    expect(blockOf(context, 'citation index')).toBe(
      [
        '- S1: District toll page (goldengate.org)',
        '- S2: Bay News: the toll in 2026 (www.baynews.com)',
        '- S3: Transportation agency: the toll (www.dot.ca.gov)',
      ].join('\n'),
    );
  });

  test('two captures of one page are one source of the index of the context, and each passage of the page cites its identifier', () => {
    // A search answer states the district page again with another excerpt: the ledger keeps a second capture of it.
    const LATER: Source = ['src_district_later', 'District toll page: a later excerpt', 'https://goldengate.org/toll'];
    const sources = [...SOURCES, LATER].map(snapshotOf);
    const table: StructuredTable = {
      id: 'table_1',
      title: 'Toll by vehicle',
      columns: ['Vehicle', 'Toll'],
      rows: [['Two axles', '$9.75']],
      // A cell of the row names the later capture of the page.
      cellProvenance: [[{ sourceIds: ['src_district_later'] }, null]],
    };
    const dossier = dossierOf(
      [
        { id: 'c_toll', text: TOLL_CLAIM, questions: ['q_toll'], support: [quote(DISTRICT, 'the toll for a two-axle vehicle is $9.75')] },
        { id: 'c_later', text: 'The district states the toll of each vehicle.', questions: ['q_toll'], support: [quote(LATER, 'A two-axle vehicle pays $9.75')] },
      ],
      { sources, citations: citationIndexFor(sources), structuredTables: [table] },
    );
    // The citation index has one entry for each capture, and the later capture has the identifier of the page.
    expect(dossier.citations.map(({ citationId, sourceId }) => [citationId, sourceId])).toEqual([
      ['S1', 'src_district'],
      ['S2', 'src_news'],
      ['S3', 'src_agency'],
      ['S4', 'src_blog'],
      ['S5', 'src_forum'],
      ['S6', 'src_fastrak'],
      ['S1', 'src_district_later'],
    ]);
    // The report has one source for the page, and the index of the context states the page once.
    expect(sourcesFromDossier(dossier).map(({ citationId, sourceId }) => [citationId, sourceId])).toEqual([
      ['S1', 'src_district'],
      ['S2', 'src_news'],
      ['S3', 'src_agency'],
      ['S4', 'src_blog'],
      ['S5', 'src_forum'],
      ['S6', 'src_fastrak'],
    ]);
    const context = writerContextOf(dossier);
    expect(context.sources.map(({ citationId, sourceId }) => [citationId, sourceId])).toEqual([['S1', 'src_district']]);
    expect(blockOf(context, 'citation index')).toBe('- S1: District toll page (goldengate.org)');
    expect(blockOf(context, FINDINGS)).toBe(
      [
        `- ${TOLL_CLAIM} (fact; answers Q1) [S1]`,
        '  S1: "the toll for a two-axle vehicle is $9.75"',
        '- The district states the toll of each vehicle. (fact; answers Q1) [S1]',
        '  S1: "A two-axle vehicle pays $9.75"',
      ].join('\n'),
    );
    expect(context.tables.map(({ rowCitations }) => rowCitations)).toEqual([[['S1']]]);
  });
});

describe('the rank of the evidence: acceptance 4', () => {
  test('the four factors have a weight, and the sum of the weights is 1', () => {
    expect(WRITER_RANK_FACTORS).toEqual(['relevance', 'independence', 'authority', 'coverage']);
    expect(Object.keys(WRITER_RANK_WEIGHTS)).toEqual([...WRITER_RANK_FACTORS]);
    expect(Object.values(WRITER_RANK_WEIGHTS).reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1, 12);
    for (const weight of Object.values(WRITER_RANK_WEIGHTS)) expect(weight).toBeGreaterThan(0);
  });

  test('the findings follow the rank of their evidence, and not the order of the dossier', () => {
    // The dossier states the claim of the side first and the toll last. The toll answers the question of the high
    // importance, so it comes first. A claim that answers no required question of the plan comes last.
    const context = writerContextOf(
      dossierOf([
        {
          id: 'c_side',
          text: 'The district has a board.',
          support: [quote(DISTRICT, 'The district has a board of directors that meets each month of the year.')],
        },
        {
          id: 'c_revenue',
          text: 'The district collected $120 million in 2024.',
          questions: ['q_revenue'],
          support: [quote(NEWS, 'Toll revenue reached $120 million in 2024, up from $118 million.')],
        },
        {
          id: 'c_toll',
          text: 'The toll for a two-axle vehicle is $9.75.',
          questions: ['q_toll'],
          support: [quote(DISTRICT, 'The toll for a two-axle vehicle is $9.75.')],
        },
      ]),
    );
    expect(idsOf(context)).toEqual(['c_toll', 'c_revenue', 'c_side']);
    expectRank(context.findings[0]?.rank as WriterRank, [1, 1 / 2, 0.75, 1]);
    expectRank(context.findings[1]?.rank as WriterRank, [1 / 3, 1 / 2, 0.75, 1]);
    expectRank(context.findings[2]?.rank as WriterRank, [0.5, 1 / 2, 0.75, 0.5]);
    expectDescending(context);
    // A plan without required questions gives each finding the relevance and the coverage of a claim without a
    // question, so the order of the dossier stays.
    const withoutQuestions: ResearchPlan = { ...PLAN, requiredQuestions: [] };
    const flat = writerContextOf(
      dossierOf(
        [
          { id: 'c_1', text: 'First.', questions: ['q_toll'], support: [quote(NEWS, 'A first passage with enough characters to be its own independence group.')] },
          { id: 'c_2', text: 'Second.', questions: ['q_revenue'], support: [quote(DISTRICT, 'A second passage with enough characters to be its own group.')] },
        ],
        { plan: withoutQuestions },
      ),
    );
    expect(idsOf(flat)).toEqual(['c_1', 'c_2']);
    expectRank(flat.findings[0]?.rank as WriterRank, [0.5, 0.5, 0.75, 0.5]);
    expectRank(flat.findings[1]?.rank as WriterRank, [0.5, 0.5, 0.75, 0.5]);
    // The lines of the findings keep the form of T024, and they follow the rank.
    expect(blockOf(context, FINDINGS)).toBe(
      [
        '- The toll for a two-axle vehicle is $9.75. (fact; answers Q1) [S1]',
        '  S1: "The toll for a two-axle vehicle is $9.75."',
        '- The district collected $120 million in 2024. (fact; answers Q2) [S2]',
        '  S2: "Toll revenue reached $120 million in 2024, up from $118 million."',
        '- The district has a board. (fact) [S1]',
        '  S1: "The district has a board of directors that meets each month of the year."',
      ].join('\n'),
    );
    // A claim that names a question that the plan does not have ranks as a claim without a question.
    const strange = writerContextOf(
      dossierOf([
        {
          id: 'c_strange',
          text: 'A claim of a question that the plan does not have.',
          questions: ['q_gone'],
          support: [quote(AGENCY, 'A passage with enough characters to be its own independence group for the strange claim.')],
        },
      ]),
    );
    expectRank(strange.findings[0]?.rank as WriterRank, [0.5, 0.5, 0.75, 0.5]);
    expect(blockOf(strange, FINDINGS)).toBe(
      '- A claim of a question that the plan does not have. (fact) [S3]\n  S3: "A passage with enough characters to be its own independence group for the strange claim."',
    );
  });

  test('relevance: a finding for the question of high importance comes before a finding of equal evidence for a question of low importance', () => {
    const finding = (id: string, question: string, source: Source): ClaimSpec => ({
      id,
      text: `Statement ${id}.`,
      questions: [question],
      support: [quote(source, `Passage of ${id} states one fact with enough characters to be its own independence group.`)],
    });
    const claims: readonly ClaimSpec[] = [finding('c_low', 'q_revenue', NEWS), finding('c_middle', 'q_history', AGENCY), finding('c_high', 'q_toll', DISTRICT)];
    const context = writerContextOf(dossierOf(claims));
    expect(idsOf(context)).toEqual(['c_high', 'c_middle', 'c_low']);
    expect(context.findings.map(({ rank }) => rank.relevance)).toEqual([1, 2 / 3, 1 / 3]);
    // The importance of the questions is the cause: with the importance of two questions exchanged, their findings
    // exchange their positions.
    const plan: ResearchPlan = {
      ...PLAN,
      requiredQuestions: PLAN.requiredQuestions.map((question) => (question.id === 'q_history' ? { ...question, importance: 1 } : question)),
    };
    const exchanged = writerContextOf(dossierOf(claims, { plan }));
    expect(idsOf(exchanged)).toEqual(['c_high', 'c_low', 'c_middle']);
    expect(exchanged.findings.map(({ rank }) => rank.relevance)).toEqual([1, 1 / 3, 1 / 3]);
  });

  test('independence: a finding with more independent sources comes first, and copies of one passage are one source', () => {
    const copied = 'A two-axle vehicle pays $9.75 to cross the bridge, with or without a transponder on the vehicle.';
    const context = writerContextOf(
      dossierOf([
        // The same long passage on two hosts is one copied passage: one group.
        { id: 'c_copies', text: 'The toll is $9.75.', questions: ['q_toll'], support: [quote(DISTRICT, copied), quote(NEWS, copied)] },
        // Two short passages of one host are one group.
        {
          id: 'c_one_host',
          text: 'The toll is $9.75 for two axles.',
          questions: ['q_toll'],
          support: [quote(DISTRICT, 'The toll is $9.75.'), quote(DISTRICT, 'Two axles pay $9.75.')],
        },
        {
          id: 'c_two',
          text: 'A two-axle vehicle pays $9.75.',
          questions: ['q_toll'],
          support: [quote(DISTRICT, 'The toll for a two-axle vehicle is $9.75.'), quote(NEWS, 'Bay News confirmed that a two-axle vehicle pays $9.75.')],
        },
        {
          id: 'c_three',
          text: 'Crossing costs $9.75 with two axles.',
          questions: ['q_toll'],
          support: [
            quote(DISTRICT, 'The district states a toll of $9.75 for each vehicle that has two axles.'),
            quote(AGENCY, 'The price of the crossing is $9.75 for a vehicle of two axles.'),
            quote(BLOG, 'We paid $9.75 with two axles in the spring of this year.'),
          ],
        },
      ]),
    );
    expect(idsOf(context)).toEqual(['c_three', 'c_two', 'c_copies', 'c_one_host']);
    expect(context.findings.map(({ rank }) => rank.independence)).toEqual([3 / 4, 2 / 3, 1 / 2, 1 / 2]);
    // The two findings with one source have the same relevance, independence and authority, so the order of the dossier
    // decides between them. The coverage of each one falls with the findings of its question before it.
    expectRank(context.findings[2]?.rank as WriterRank, [1, 1 / 2, 0.75, 1 / 3]);
    expectRank(context.findings[3]?.rank as WriterRank, [1, 1 / 2, 0.75, 1 / 4]);
    expectDescending(context);
  });

  test('authority: a finding with a source of a better tier comes first, and a link without a tier counts as secondary', () => {
    const finding = (id: string, support: readonly Quote[]): ClaimSpec => ({
      id,
      text: `The toll was another amount in 2019 (${id}).`,
      questions: ['q_history'],
      support,
    });
    const context = writerContextOf(
      dossierOf([
        finding('c_blog', [quote(BLOG, 'We paid $7 to cross the bridge in 2019, and we kept the receipt of the crossing.', { tier: 'blog' })]),
        finding('c_forum', [quote(FORUM, 'I remember $8 in 2019, more or less exactly that amount for two axles.', { tier: 'forum' })]),
        finding('c_untiered', [quote(NEWS, 'The toll of 2019 was $8 for a vehicle with two axles, the newspaper wrote.')]),
        // The best tier of the links of a claim counts. The two passages are short and of one host, so they are one group.
        finding('c_best_of_two', [
          quote(AGENCY, 'The toll of 2019 was $6 for two axles.', { tier: 'blog' }),
          quote(AGENCY, 'The agency states $6 for two axles.', { tier: 'primary' }),
        ]),
        finding('c_primary', [quote(AGENCY, 'A two-axle vehicle paid $6 to cross the bridge in 2019, the agency states.', { tier: 'primary' })]),
      ]),
    );
    expect(idsOf(context)).toEqual(['c_best_of_two', 'c_primary', 'c_untiered', 'c_blog', 'c_forum']);
    expect(context.findings.map(({ rank }) => rank.authority)).toEqual([1, 1, 0.75, 0.5, 0.25]);
    expect(context.findings.map(({ rank }) => rank.independence)).toEqual([1 / 2, 1 / 2, 1 / 2, 1 / 2, 1 / 2]);
  });

  test('coverage: the findings answer the questions of the plan before they repeat a question', () => {
    const plan: ResearchPlan = {
      ...PLAN,
      requiredQuestions: PLAN.requiredQuestions.map((question) => ({ ...question, importance: 3 })),
    };
    const finding = (id: string, question: string, source: Source, chars = 60): ClaimSpec => ({
      id,
      text: `Statement ${id}.`,
      questions: [question],
      support: [quote(source, `Passage of ${id}: ${'x'.repeat(chars)}`)],
    });
    const claims: readonly ClaimSpec[] = [
      finding('a1', 'q_toll', DISTRICT),
      finding('a2', 'q_toll', NEWS),
      finding('a3', 'q_toll', AGENCY),
      finding('b1', 'q_revenue', BLOG),
      finding('b2', 'q_revenue', FORUM),
    ];
    // Q1 has three findings and Q2 has two, with the findings of Q1 first in the dossier. The third finding of Q1 comes
    // after the first two findings of each question.
    const context = writerContextOf(dossierOf(claims, { plan }));
    expect(idsOf(context)).toEqual(['a1', 'b1', 'a2', 'b2', 'a3']);
    expect(context.findings.map(({ rank }) => rank.coverage)).toEqual([1, 1, 1 / 2, 1 / 2, 1 / 3]);
    // Under the budget of Fast, each question keeps findings before one question gets a third. The order of the dossier
    // would give Q1 three findings and Q2 one.
    const widened = (claim: ClaimSpec): ClaimSpec => ({
      ...claim,
      support: claim.support?.map((passage) => ({ ...passage, text: passage.text.padEnd(10_000, 'x') })),
    });
    const large = writerContextOf(dossierOf(claims.map(widened), { plan }), 'fast');
    expect([idsOf(large), large.omitted.findings]).toEqual([['a1', 'b1', 'a2', 'b2'], 1]);

    // A finding that answers two questions has the coverage of the question with the fewest findings before it. It
    // brings the question without a finding, so it comes before the second finding of the other question.
    const both = writerContextOf(
      dossierOf(
        [
          finding('a1', 'q_toll', DISTRICT),
          finding('a2', 'q_toll', NEWS),
          { ...finding('ab', 'q_toll', AGENCY), questions: ['q_toll', 'q_revenue'] },
          finding('b1', 'q_revenue', BLOG),
        ],
        { plan },
      ),
    );
    expect(idsOf(both)).toEqual(['a1', 'ab', 'b1', 'a2']);
    expect(both.findings.map(({ rank }) => rank.coverage)).toEqual([1, 1, 1 / 2, 1 / 3]);

    // A claim that names its question two times counts it one time: the finding after it has the coverage of the second
    // finding of the question.
    const twice = writerContextOf(
      dossierOf([{ ...finding('a1', 'q_toll', DISTRICT), questions: ['q_toll', 'q_toll'] }, finding('a2', 'q_toll', NEWS)], { plan }),
    );
    expect(idsOf(twice)).toEqual(['a1', 'a2']);
    expect(twice.findings.map(({ rank }) => rank.coverage)).toEqual([1, 1 / 2]);
    expectRank(twice.findings[0]?.rank as WriterRank, [1, 1 / 2, 0.75, 1]);
  });

  test('the confidence of a worker changes no rank: a finding with better evidence and a lower confidence comes first', () => {
    const support = [
      quote(DISTRICT, 'We paid $9.75 to cross the bridge, and we kept the receipt of the crossing.', { confidence: 0.99 }),
      quote(NEWS, 'Bay News confirmed that a two-axle vehicle pays $9.75 to cross the bridge.', { confidence: 0.01 }),
    ];
    // Two findings with the same evidence differ in the confidence of the worker only. They keep the order of the
    // dossier, and the confidence changes no value of the rank.
    const ofConfidence = (first: number, second: number): WriterContext =>
      writerContextOf(
        dossierOf([
          { id: 'c_first', text: 'The toll is $9.75.', questions: ['q_toll'], support: [{ ...support[0]!, confidence: first }] },
          { id: 'c_second', text: 'A two-axle vehicle pays $9.75.', questions: ['q_toll'], support: [{ ...support[1]!, confidence: second }] },
        ]),
      );
    const sure = ofConfidence(0.99, 0.01);
    expect(idsOf(sure)).toEqual(['c_first', 'c_second']);
    expect(ofConfidence(0.01, 0.99).findings.map(({ rank }) => rank)).toEqual(sure.findings.map(({ rank }) => rank));
    expect(sure.findings.map(({ claim }) => claim.status)).toEqual(['supported', 'supported']);
    // A finding with two independent sources of the best tier comes before a finding with one source of a lower tier,
    // although the worker stated a high confidence for the second one only.
    const better = writerContextOf(
      dossierOf([
        {
          id: 'c_confident',
          text: 'The toll is $9.75.',
          questions: ['q_toll'],
          support: [quote(BLOG, 'We paid $9.75 to cross the bridge, and we kept the receipt of the crossing.', { tier: 'blog', confidence: 0.99 })],
        },
        {
          id: 'c_humble',
          text: 'A two-axle vehicle pays $9.75.',
          questions: ['q_toll'],
          support: [
            quote(DISTRICT, 'The toll for a two-axle vehicle is $9.75.', { tier: 'primary', confidence: 0.01 }),
            quote(NEWS, 'Bay News confirmed that a two-axle vehicle pays $9.75.', { tier: 'primary', confidence: 0.01 }),
          ],
        },
      ]),
    );
    expect(idsOf(better)).toEqual(['c_humble', 'c_confident']);
    expectRank(better.findings[0]?.rank as WriterRank, [1, 2 / 3, 1, 1]);
    expectRank(better.findings[1]?.rank as WriterRank, [1, 1 / 2, 0.5, 1 / 2]);
  });

  test('under the budget of a mode, the findings with the best evidence stay and the others stay out', () => {
    const big = (source: Source, chars: number): Quote => quote(source, 'x'.repeat(chars));
    const text = 'A two-axle vehicle pays $9.75 to cross the bridge.';
    // The dossier states two findings of the question of low importance, then two findings of the question of high
    // importance. Each passage of 20,000 characters lets two findings into the budget of Fast.
    const dossier = dossierOf([
      { id: 'c_weak_1', text: 'The district collected $120 million.', questions: ['q_revenue'], support: [big(NEWS, 20_000)] },
      { id: 'c_weak_2', text: 'The district collected $118 million in 2023.', questions: ['q_revenue'], support: [big(NEWS, 20_000)] },
      { id: 'c_strong', text: 'The toll for a two-axle vehicle is $9.75.', questions: ['q_toll'], support: [big(DISTRICT, 20_000), quote(NEWS, text)] },
      { id: 'c_second', text: 'Two axles pay $9.75 at the plaza.', questions: ['q_toll'], support: [big(DISTRICT, 20_000)] },
    ]);
    const fast = writerContextOf(dossier, 'fast');
    expect([idsOf(fast), fast.omitted.findings]).toEqual([['c_strong', 'c_second'], 2]);
    expect(blockOf(fast, FINDINGS).startsWith('The budget of this context left out 2 more supported claims.\n- The toll for a two-axle vehicle is $9.75.')).toBe(true);
    expect(blockOf(fast, FINDINGS)).not.toContain('The district collected');
    expect(idsOf(writerContextOf(dossier, 'deep'))).toEqual(['c_strong', 'c_second', 'c_weak_1', 'c_weak_2']);

    // The finding with the best evidence is above the budget of Fast. It stays out, and the selection goes on.
    const huge = dossierOf([
      { id: 'c_huge', text: 'The toll for a two-axle vehicle is $9.75.', questions: ['q_toll'], support: [big(DISTRICT, 50_000), quote(NEWS, text)] },
      { id: 'c_second', text: 'Two axles pay $9.75 at the plaza.', questions: ['q_toll'], support: [big(DISTRICT, 20_000)] },
      { id: 'c_minor', text: 'The district collected $120 million.', questions: ['q_revenue'], support: [big(NEWS, 10_000)] },
    ]);
    expect([idsOf(writerContextOf(huge, 'fast')), writerContextOf(huge, 'fast').omitted.findings]).toEqual([['c_second', 'c_minor'], 1]);
    expect([idsOf(writerContextOf(huge, 'deep')), writerContextOf(huge, 'deep').omitted.findings]).toEqual([['c_huge', 'c_second', 'c_minor'], 0]);
  });

  test('each contested claim stays in the context, from the best evidence, and the rank of a conflict states its factors', () => {
    const against = quote(BLOG, 'A two-axle vehicle paid $7 to cross the bridge, and the blog kept the receipt.');
    const dossier = dossierOf([
      {
        id: 'k_low',
        text: 'The district collected $120 million.',
        questions: ['q_revenue'],
        support: [quote(NEWS, 'Toll revenue reached $120 million in 2024, up from $118 million.')],
        against: [quote(BLOG, 'Toll revenue stayed at $118 million in 2024, the blog states.')],
      },
      {
        id: 'k_high',
        text: 'The toll for a two-axle vehicle is $9.75.',
        questions: ['q_toll'],
        support: [quote(DISTRICT, 'The toll for a two-axle vehicle is $9.75.'), quote(NEWS, 'Bay News confirmed that a two-axle vehicle pays $9.75.')],
        against: [against],
      },
    ]);
    const context = writerContextOf(dossier);
    expect(context.conflicts.map(({ claim }) => claim.id)).toEqual(['k_high', 'k_low']);
    expectRank(context.conflicts[0]?.rank as WriterRank, [1, 2 / 3, 0.75, 1]);
    expectRank(context.conflicts[1]?.rank as WriterRank, [1 / 3, 1 / 2, 0.75, 1]);
    // The conflicts are no findings, and the budget of Fast keeps the two of them in the same order.
    expect(context.findings).toEqual([]);
    const fast = writerContextOf(dossier, 'fast');
    expect(fast.conflicts.map(({ claim }) => claim.id)).toEqual(['k_high', 'k_low']);
    expect(blockOf(fast, CONFLICTS)).toContain('  S4 contradicts it: "A two-axle vehicle paid $7 to cross the bridge, and the blog kept the receipt."');
  });

  test('the unresolved items follow their importance, so the items that matter most get the budget first', () => {
    const item = (index: number, importance: number, chars = 20): UnresolvedItem => ({
      description: `Item ${index}: ${'x'.repeat(chars)}`,
      importance,
    });
    const names = (context: WriterContext): string[] => context.unresolved.map(({ description }) => description.split(':')[0] as string);
    // Items with another importance follow it. Items with the same importance keep the order of the dossier.
    const ordered = writerContextOf(dossierOf([], { unresolved: [item(1, 1), item(2, 3), item(3, 2), item(4, 3), item(5, 3)] }));
    expect(names(ordered)).toEqual(['Item 2', 'Item 4', 'Item 5', 'Item 3', 'Item 1']);
    expect(blockOf(ordered, UNRESOLVED).split('\n').map((line) => line.slice(2, 8))).toEqual(['Item 2', 'Item 4', 'Item 5', 'Item 3', 'Item 1']);
    expect(ordered.unresolved.every((entry) => ordered.unresolved.includes(entry))).toBe(true);
    // Three items of 10,000 characters do not fit in the half of the budget of Fast. The item of low importance stays
    // out. The order of the dossier would keep the item of low importance and leave out the item of high importance.
    const tight = writerContextOf(dossierOf([], { unresolved: [item(1, 1, 10_000), item(2, 3, 10_000), item(3, 2, 10_000)] }), 'fast');
    expect([names(tight), tight.omitted.unresolved]).toEqual([['Item 2', 'Item 3'], 1]);
    expect(blockOf(tight, UNRESOLVED).startsWith('The budget of this context left out 1 more unresolved item.\n- Item 2:')).toBe(true);
    // In the Deep mode, the three items fit.
    const deep = writerContextOf(dossierOf([], { unresolved: [item(1, 1, 10_000), item(2, 3, 10_000), item(3, 2, 10_000)] }), 'deep');
    expect([names(deep), deep.omitted.unresolved]).toEqual([['Item 2', 'Item 3', 'Item 1'], 0]);
  });
});

describe('the decisive evidence and the uncertainty: acceptance 5', () => {
  const { dossier } = freezeOf(BATCHES);

  test('the context keeps each conflict with each side, the unresolved items and the coverage of each question, in each mode', () => {
    for (const mode of MODES) {
      const context = writerContextOf(dossier, mode);
      expect(blockOf(context, CONFLICTS)).toBe(
        [
          '- A two-axle vehicle paid $6 to cross the bridge in 2019. (fact; answers Q3) the evidence supports it [S3] and contradicts it [S2]',
          '  S3: "A two-axle vehicle paid $6 to cross the bridge in 2019."',
          '  S2 contradicts it: "It rose from $7 in 2019."',
        ].join('\n'),
      );
      expect(blockOf(context, UNRESOLVED)).toBe(
        [
          '- A finding that answers this required question is contested or refuted, so its answer is not sure: "How did the toll change?"',
          '- The evidence disagrees between 2 findings, and the research did not settle which is correct: "The toll rose from $7 in 2019." and "A two-axle vehicle paid $6 to cross the bridge in 2019."',
        ].join('\n'),
      );
      expect(blockOf(context, 'research plan')).toContain('- Q3 (importance 2; partly covered): How did the toll change?');
      expect(context.omitted).toEqual({ tables: 0, calculations: 0, unresolved: 0, findings: 0 });
    }
    // The finding with two independent sources keeps the two passages: they are the decisive evidence of the toll.
    const context = writerContextOf(dossier);
    expect(blockOf(context, FINDINGS)).toBe(
      [
        '- The Golden Gate Bridge toll for a two-axle vehicle is $9.75. (fact; answers Q1) [S1] [S2]',
        '  S1: "the toll for a two-axle vehicle is $9.75"',
        '  S2: "a two-axle vehicle pays $9.75 to cross the bridge"',
        '- The toll rose from $7 in 2019. (fact; answers Q3) [S2]',
        '  S2: "It rose from $7 in 2019."',
        '- Toll revenue reached $120 million in 2024. (fact; answers Q2) [S1]',
        '  S1: "Toll revenue reached $120 million in 2024"',
      ].join('\n'),
    );
  });

  test('the request holds the passages of the findings and of the conflicts only, and no raw page', () => {
    const context = writerContextOf(dossier, 'deep');
    const user = userMessageOf(context, 'deep');
    // No raw page: the lines that no passage quotes, and the reference to the content of a source, stay out.
    expect(user).not.toContain(PAGE_MARKER);
    expect(user).not.toContain(`content/${RUN}`);
    expect(user).not.toContain('https://');
    const pageCharacters = PAGES.reduce((sum, [, , content]) => sum + content.length, 0);
    expect(pageCharacters).toBeGreaterThan(10_000);
    expect(user.length).toBeLessThan(pageCharacters / 4);
    // No passage of a claim that is no finding and no conflict: the open claim, and the page that no claim quotes.
    for (const absent of ['The board will meet in December 2026', 'The toll will rise in 2027', 'An open account needs no transponder', 'FasTrak']) {
      expect(user).not.toContain(absent);
    }
    // Each passage that the request quotes is a passage of a finding or of a conflict, and each of them is there.
    const quoted = [...user.matchAll(/^  S\d+(?: contradicts it)?: "(.*)"$/gm)].map((match) => match[1]);
    const evidence = [...context.findings, ...context.conflicts].flatMap((finding) => [...finding.support, ...finding.against]);
    expect(quoted).toEqual(evidence.map(({ passage }) => passage.text));
    expect(quoted).toHaveLength(6);
  });
});

describe('a source of the dossier without a citation in the context: acceptance 6', () => {
  const { dossier } = freezeOf(BATCHES);

  test('a source sits in the dossier, and the index of the context names no source that the context does not cite', () => {
    const index = sourcesFromDossier(dossier);
    expect(index.map((source) => source.citationId)).toEqual(['S1', 'S2', 'S3', 'S4']);
    const context = writerContextOf(dossier);
    expect(context.sources).toEqual([index[0], index[1], index[2]]);
    expect(context.sources.map((source) => source.sourceId)).not.toContain('src_fastrak');
    const user = userMessageOf(context, 'fast');
    expect(user).not.toContain('S4');
    expect(user).not.toContain('FasTrak');
    // The dossier is the complete record: its index has the four sources.
    expect(dossier.citations).toHaveLength(4);
  });

  test('a draft that cites a source of the dossier which the context does not cite gives a report that lists the source', async () => {
    const artifact = artifactOf(await writeOf(dossier, draftCiting('[S4]')));
    expect(artifact.markdown).toContain('- S4: FasTrak account types <https://www.bayareafastrak.org/en/account/types.dor>');
    expect(artifact.markdown).not.toContain('- S1:');
    const cited = artifactOf(await writeOf(dossier, draftCiting('[S1] [S4]')));
    expect(cited.markdown).toContain('- S1: District toll page <https://goldengate.org/toll>');
    expect(cited.markdown).toContain('- S4: FasTrak account types <https://www.bayareafastrak.org/en/account/types.dor>');
  });

  test('a draft that cites an identifier outside the index of the dossier gives `unknown_citation` and no report', async () => {
    const result = await writeOf(dossier, draftCiting('[S9]'));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toMatchObject({ code: 'unknown_citation', citations: ['[S9]'] });
    expect(result.draft?.text).toContain('[S9]');
    // An identifier above the index of the dossier is unknown, and the last identifier of the dossier is known.
    const last = await writeOf(dossier, draftCiting('[S5]'));
    expect(last.success).toBe(false);
    if (!last.success) expect(last.error).toMatchObject({ code: 'unknown_citation', citations: ['[S5]'] });
  });
});

describe('the writer and the context', () => {
  test('the writer builds the context with the research mode of the draft', async () => {
    const dossier = manyFindings(400, 900);
    for (const mode of MODES) {
      const model = modelWriting(draftCiting('[S1]'));
      await collect(createModelReportWriter(model).stream(dossier, contextOf(), { mode, version: 1 }));
      const request = model.calls[0];
      expect(request?.mode).toBe(mode);
      expect(request?.messages).toEqual(writerMessages(writerContextOf(dossier, mode), mode));
      const other: ResearchMode = mode === 'fast' ? 'deep' : 'fast';
      expect(request?.messages).not.toEqual(writerMessages(writerContextOf(dossier, other), mode));
    }
  });
});
