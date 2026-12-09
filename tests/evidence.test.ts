import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RunEventPayload } from '../src/service/index';
import { safeParseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { IdSchema, ISODateTimeSchema, text } from '../src/service/validation/primitives';
import { CLAIM_STATUSES, FindingCardSchema, RunEventPayloadSchema, STOP_REASONS, SourceSnapshotSchema } from '../src/service/validation/schemas';
import {
  DEFAULT_CARD_RANKING,
  DEFAULT_SOURCE_TIER,
  DOSSIER_STOP_REASONS,
  MERGE_CANDIDATE_MIN_SIMILARITY,
  PASSAGE_TEXT_CHARS,
  QUERY_PURPOSES,
  RANKING_FACTORS,
  appendBatch,
  assessCoverage,
  bestSourceTier,
  cardIdForAssumption,
  cardIdForClaim,
  citationIndexFor,
  claimStatus,
  consolidate,
  createEvidenceLedger,
  diceCoefficient,
  evidentiarySupport,
  excerptOccurs,
  freezeDossier,
  hasUnstorableText,
  independenceKey,
  indexEvidence,
  independentCorroboration,
  lexicalSimilarity,
  meaningDifferences,
  normalizeClaimText,
  proposeMergeCandidates,
  resolveCardRanking,
  setPlan,
  supportingPassagesForClaims,
  truncateText,
  withinLimit,
  type AppendBatchResult,
  type CardEvent,
  type CardRankingOptions,
  type FreezeInput,
  type ClaimJudgment,
  type ClaimKind,
  type ClaimStatus,
  type ConsolidationResult,
  type CoverageState,
  type EvidenceBatch,
  type EvidenceError,
  type EvidenceLedger,
  type MeaningDifference,
  type NewEvidenceLedger,
  type PassageInput,
  type ResearchClaim,
  type ResearchDossier,
  type Relation,
  type RankingFactor,
  type SetPlanResult,
  type SourceCapture,
  type SourceSnapshot,
  type SourceTier,
  type SupportLevel,
} from '../src/research/evidence/index';
import { QUERY_PURPOSES as RUN_QUERY_PURPOSES } from '../src/research/runs/index';
import type { DossierStopReason, ResearchPlan, StopReason } from '../src/research/runs/index';

// `bun run typecheck` fails when a type of the evidence domain drifts apart from a type of this file.
type ExpectTrue<Check extends true> = Check;
type SameType<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;
type _ClaimStatusParity = ExpectTrue<SameType<ClaimStatus, (typeof CLAIM_STATUSES)[number]>>;
type _StopReasonParity = ExpectTrue<SameType<StopReason, (typeof STOP_REASONS)[number]>>;
type _CardEventIsRunEvent = ExpectTrue<CardEvent extends RunEventPayload ? true : false>;
type _DossierStopReason = ExpectTrue<SameType<ResearchDossier['stopReason'], DossierStopReason>>;
type _FreezeInputStopReason = ExpectTrue<SameType<FreezeInput['stopReason'], DossierStopReason>>;
// A dossier publishes each stop reason of a run except `low_expected_value` (spec.md §6).
type _DossierStopReasons = ExpectTrue<SameType<DossierStopReason, Exclude<StopReason, 'low_expected_value'>>>;
// The contradiction groups of a claim, and the groups and the citation index of a dossier are required (spec.md §6).
type IsRequired<Members> = {} extends Members ? false : true;
type _ClaimGroupsRequired = ExpectTrue<IsRequired<Pick<ResearchClaim, 'contradictionGroupIds'>>>;
type _DossierGroupsRequired = ExpectTrue<IsRequired<Pick<ResearchDossier, 'contradictionGroups'>>>;
type _DossierCitationsRequired = ExpectTrue<IsRequired<Pick<ResearchDossier, 'citations'>>>;

const RUN = 'run_bridge_toll';
const QUESTION = 'What does it cost to cross the Golden Gate Bridge?';
const AT = '2026-11-28T04:00:00.000Z';
const DISTRICT_URL = 'https://goldengate.org/toll';
const NEWS_URL = 'https://www.baynews.com/toll-2026';
const FORUM_URL = 'https://forum.bridgefans.org/t/975';

const DISTRICT_CONTENT =
  'The Golden Gate Bridge district reports that the toll for a two-axle vehicle is $9.75.\n' +
  'Toll revenue reached $120 million in 2024, up from $118 million.';
const NEWS_CONTENT =
  'Bay News confirmed on Tuesday that a two-axle vehicle pays $9.75 to cross the bridge.\nIt rose from $7 in 2019.';
const FORUM_CONTENT =
  'A member wrote that the toll for a two-axle vehicle is $9.75. The member adds that it is not $8. It rose from $7 in 2019. ' +
  'Another member disagrees.';

type SourceSpec = [url: string, content: string, snapshot?: Partial<SourceSnapshot>];
const DISTRICT: SourceSpec = [DISTRICT_URL, DISTRICT_CONTENT, { title: 'District toll page', publishedAt: '2026-11-01T08:00:00Z' }];
const NEWS: SourceSpec = [NEWS_URL, NEWS_CONTENT, { title: 'Bay News: the toll in 2026' }];
const FORUM: SourceSpec = [FORUM_URL, FORUM_CONTENT, { title: 'Bridge fans forum' }];

// 40 characters: the largest excerpt that belongs to the group of its host.
const DISTRICT_EXCERPT = 'the toll for a two-axle vehicle is $9.75';
const NEWS_EXCERPT = 'a two-axle vehicle pays $9.75 to cross the bridge';
const FORUM_EXCERPT = 'the toll for a two-axle vehicle is $9.75. The member adds that it is not $8.';
// The district page and the forum have this excerpt of 41 characters in common.
const COPIED_EXCERPT = 'the toll for a two-axle vehicle is $9.75.';
const REVENUE_EXCERPT = 'Toll revenue reached $120 million in 2024';
const TOLL_CLAIM = 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.';
const REVENUE_CLAIM = 'Toll revenue reached $120 million in 2024.';

interface ClaimSpec {
  text: string;
  kind?: ClaimKind;
  questions?: string[];
  qualifiers?: string[];
  asOf?: string;
  /** Each item: the source, the quoted excerpt, the relation (default `supports`) and the source tier. */
  quotes: [sourceId: string, excerpt: string, relation?: Relation, tier?: SourceTier][];
  judgment?: ClaimJudgment;
}

interface BatchSpec {
  id: string;
  branchId: string;
  sources?: Record<string, SourceSpec>;
  claims: ClaimSpec[];
}

function capture(id: string, [url, content, snapshot]: SourceSpec): SourceCapture {
  return {
    snapshot: {
      id,
      runId: RUN,
      url,
      canonicalUrl: url,
      title: `Title of ${id}`,
      retrievedAt: AT,
      provider: 'parallel',
      captureType: 'full_content',
      contentHash: `hash-${id}`,
      contentRef: `content/${RUN}/${id}`,
      ...snapshot,
    },
    content,
  };
}

function makeBatch(spec: BatchSpec): EvidenceBatch {
  const passages = new Map<string, PassageInput>();
  const candidates = spec.claims.map((claim, index) => {
    const evidence = claim.quotes.map(([sourceId, excerpt, relation = 'supports', tier], position) => {
      const key = `p${index}_${position}`;
      passages.set(key, { key, sourceId, text: excerpt });
      return {
        passageKey: key,
        relation,
        ...(tier !== undefined && { sourceTier: tier }),
        ...(claim.judgment !== undefined && { judgment: claim.judgment }),
      };
    });
    return {
      key: `c${index}`,
      text: claim.text,
      kind: claim.kind ?? 'fact',
      requiredQuestionIds: claim.questions ?? [],
      ...(claim.qualifiers !== undefined && { qualifiers: claim.qualifiers }),
      ...(claim.asOf !== undefined && { asOf: claim.asOf }),
      evidence,
    };
  });
  return {
    id: spec.id,
    runId: RUN,
    branchId: spec.branchId,
    sources: Object.entries(spec.sources ?? {}).map(([id, source]) => capture(id, source)),
    passages: [...passages.values()],
    candidates,
  };
}

const TOLL_CONTRIBUTION: BatchSpec = {
  id: 'batch_1',
  branchId: 'branch_a',
  sources: { src_district: DISTRICT },
  claims: [{ text: TOLL_CLAIM, questions: ['q_toll'], quotes: [['src_district', DISTRICT_EXCERPT]] }],
};

const NEWS_CONTRIBUTION: BatchSpec = {
  id: 'batch_2',
  branchId: 'branch_b',
  sources: { src_news: NEWS },
  claims: [{ text: TOLL_CLAIM, quotes: [['src_news', NEWS_EXCERPT]] }],
};

function newLedger(options: Partial<NewEvidenceLedger> = {}): EvidenceLedger {
  const result = createEvidenceLedger({ runId: RUN, question: QUESTION, referenceTime: AT, ...options });
  if (!result.success) throw new Error(result.error.message);
  return result.ledger;
}

function append(ledger: EvidenceLedger, spec: BatchSpec): AppendBatchResult {
  return appendBatch(ledger, makeBatch(spec));
}

function appendAll(ledger: EvidenceLedger, specs: BatchSpec[]): EvidenceLedger {
  let current = ledger;
  for (const spec of specs) {
    const result = append(current, spec);
    if (!result.success) throw new Error(result.error.message);
    current = result.ledger;
  }
  return current;
}

/** Appends the contributions and runs the consolidation step once. */
function commit(ledger: EvidenceLedger, ...specs: BatchSpec[]): ConsolidationResult {
  return consolidate(appendAll(ledger, specs));
}

/** Appends each contribution and runs the consolidation step after each one, as the coordinator does. */
function step(ledger: EvidenceLedger, ...specs: BatchSpec[]): ConsolidationResult {
  let result = consolidate(ledger);
  for (const spec of specs) result = commit(result.ledger, spec);
  return result;
}

function failures(result: { success: false; error: EvidenceError } | { success: true }): EvidenceError {
  if (result.success) throw new Error('The operation succeeded, but the test expected a failure.');
  return result.error;
}

/** The location and the code of each rejection of an appended batch, or of its error. */
function rejections(result: AppendBatchResult): string[][] {
  return result.success
    ? result.rejected.map((item) => [item.path, item.code])
    : [[result.error.path, result.error.code]];
}

function planOf(...questions: [id: string, text: string, importance: number][]): ResearchPlan {
  return {
    question: QUESTION,
    requiredQuestions: questions.map(([id, text, importance]) => ({ id, text, importance })),
    branches: [],
  };
}

const Q_TOLL: [string, string, number] = ['q_toll', 'What is the toll?', 3];
const Q_REVENUE: [string, string, number] = ['q_revenue', 'How much revenue does the toll collect?', 1];

// The characters that a store cannot keep. They come from code numbers, so that a reader of the source sees none of them.
const NUL = String.fromCharCode(0);
const LONE_HIGH_SURROGATE = String.fromCharCode(0xd800);
const LONE_LOW_SURROGATE = String.fromCharCode(0xdfff);
const UNSTORABLE: [label: string, character: string][] = [
  ['U+0000', NUL],
  ['a lone high surrogate', LONE_HIGH_SURROGATE],
  ['a lone low surrogate', LONE_LOW_SURROGATE],
];

/** Each text inside `value`, in the order of its members. */
function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(textsOf);
}

describe('module boundary', () => {
  test('the evidence domain imports no outer layer and no module of a runtime, and it reads no clock', () => {
    const dir = resolve(import.meta.dir, '../src/research/evidence');
    const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
    const sources = files.map((file) => [file, readFileSync(join(dir, file), 'utf8')] as const);
    const imports = sources.flatMap(([file, source]) =>
      [...source.matchAll(/import\s+(type\s+)?[\w{}\s,]*from\s+['"]([^'"]+)['"]/g)].map((match) => [file, match[1] !== undefined, match[2] as string] as const));
    expect(imports.length).toBeGreaterThan(20);
    for (const [file, typeOnly, specifier] of imports) {
      const local = /^\.\/[\w.]+$/.test(specifier);
      const limits = specifier === '../../service/validation/limits';
      const runTypes = specifier === '../runs/index' && typeOnly;
      expect(local || limits || runTypes, `${file} imports ${specifier}`).toBe(true);
    }
    for (const [file, source] of sources) {
      expect(/^\s*import\s+['"]/m.test(source), `${file} has an import for its side effect`).toBe(false);
      expect(source.includes('import('), `${file} has a dynamic import`).toBe(false);
      for (const forbidden of ['Date.now(', 'new Date(', 'fetch(', 'process.', 'Bun.', 'require(']) {
        expect(source.includes(forbidden), `${file} uses ${forbidden}`).toBe(false);
      }
    }
  });

  test('the ledger and the run domain state the same four purposes of a query', () => {
    // The domain imports the run domain for types only, so the ledger keeps its own list of the purposes.
    expect([...QUERY_PURPOSES].sort()).toEqual([...RUN_QUERY_PURPOSES].sort());
    expect(QUERY_PURPOSES.size).toBe(4);
  });
});

describe('excerpt check: acceptance 6', () => {
  const content = 'The district reports that the toll\nfor a two-axle vehicle\tis $9.75.  Toll revenue reached $120 million.';

  test('an excerpt that occurs in the content is accepted, also with another whitespace', () => {
    expect(excerptOccurs('the toll\nfor a two-axle vehicle\tis $9.75.', content)).toBe(true);
    expect(excerptOccurs('  Toll revenue reached $120 million. ', content)).toBe(true);
  });

  test.each([
    ['another case', 'The toll'],
    ['another punctuation', 'is $9,75'],
    ['other words', 'the toll for a truck is $9.75'],
    ['only whitespace', ' \n\t'],
  ])('an excerpt with %s is rejected', (_label, excerpt: string) => {
    expect(excerptOccurs(excerpt, content)).toBe(false);
  });

  test('only whitespace is normalized: an invisible character is content', () => {
    expect(excerptOccurs('vehicle is', 'veh​icle is')).toBe(false);
    expect(excerptOccurs('vehicle', 'veh­icle')).toBe(false);
    expect(excerptOccurs('toll', ' \n ')).toBe(false);
  });

  test('a passage that does not occur in its source is rejected, and it fails the claim that cites it', () => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: 'The toll for a two-axle vehicle is $6.', quotes: [['src_district', 'the toll for a two-axle vehicle is $6.']] },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['passages[1].text', 'excerpt_not_found'],
      ['candidates[1].evidence[0]', 'excerpt_not_found'],
      ['candidates[1]', 'evidence_required'],
    ]);
    expect(result.accepted).toEqual({ sources: 1, passages: 1, candidates: 1 });
    expect(result.ledger.passages.map((passage) => passage.id)).toEqual(['passage-1']);
    expect(result.ledger.candidates.map((candidate) => candidate.text)).toEqual([TOLL_CLAIM]);
    const claim = commit(result.ledger).ledger.claims;
    expect(claim).toHaveLength(1);
    expect(claim[0]?.evidenceIds).toEqual(['passage-1']);
  });

  test('a claim keeps its true passage when its other passage is invented', () => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT, src_news: NEWS },
      claims: [
        {
          text: TOLL_CLAIM,
          quotes: [
            ['src_district', DISTRICT_EXCERPT],
            ['src_news', 'The district said that nothing is known about the toll.'],
          ],
        },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['passages[1].text', 'excerpt_not_found'],
      ['candidates[0].evidence[1]', 'excerpt_not_found'],
    ]);
    expect(result.ledger.candidates[0]?.evidence.map((item) => item.passageId)).toEqual(['passage-1']);
  });

  test('the excerpt of one source does not prove a claim that cites another source', () => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_news: NEWS },
      claims: [{ text: TOLL_CLAIM, quotes: [['src_news', DISTRICT_EXCERPT]] }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['passages[0].text', 'excerpt_not_found'],
      ['candidates[0].evidence[0]', 'excerpt_not_found'],
      ['candidates[0]', 'evidence_required'],
    ]);
    expect(commit(result.ledger).ledger.claims).toEqual([]);
  });

  test('a passage with offsets is accepted when the content between the offsets is its text', () => {
    const start = DISTRICT_CONTENT.indexOf('the toll');
    const excerpt = 'the toll for a two-axle vehicle is $9.75.';
    const ledger = newLedger();
    const batch = makeBatch({ ...TOLL_CONTRIBUTION, claims: [{ text: TOLL_CLAIM, quotes: [['src_district', excerpt]] }] });
    batch.passages[0] = { ...batch.passages[0]!, startOffset: start, endOffset: start + excerpt.length } as PassageInput;
    const result = appendBatch(ledger, batch);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected).toEqual([]);
    expect(result.ledger.passages[0]).toMatchObject({ startOffset: start, endOffset: start + excerpt.length });
  });

  // The offsets count code points, the unit of each length in the contract. Each emoji before the excerpt has two code units.
  const EMOJI_CONTENT = '😀😀😀The bridge opened in 1937. It carries traffic.';
  const OPENING_EXCERPT = 'The bridge opened in 1937.';
  const OPENING_CONTRIBUTION: BatchSpec = {
    id: 'batch_1',
    branchId: 'branch_a',
    sources: { src_district: [DISTRICT_URL, EMOJI_CONTENT, { title: 'District page with emoji' }] },
    claims: [{ text: 'The bridge opened in 1937.', quotes: [['src_district', OPENING_EXCERPT]] }],
  };

  test('the offsets of a passage count code points, as the contract counts text lengths', () => {
    const start = 3;
    const ledger = newLedger();
    const batch = makeBatch(OPENING_CONTRIBUTION);
    batch.passages[0] = { ...batch.passages[0]!, startOffset: start, endOffset: start + OPENING_EXCERPT.length } as PassageInput;
    const result = appendBatch(ledger, batch);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected).toEqual([]);
    expect(result.ledger.passages[0]).toMatchObject({ startOffset: start, endOffset: start + OPENING_EXCERPT.length });
  });

  test.each([
    ['the offsets count code units', 6, 6 + OPENING_EXCERPT.length, '.startOffset', 'offset_mismatch'],
    ['the end offset is beyond the content in code points and not in code units', 3, EMOJI_CONTENT.length - 1, '.endOffset', 'invalid_value'],
  ] as const)('a passage with offsets in a content with emoji is rejected when %s', (_label, startOffset, endOffset, field, code) => {
    const ledger = newLedger();
    const batch = makeBatch(OPENING_CONTRIBUTION);
    batch.passages[0] = { ...batch.passages[0]!, startOffset, endOffset } as PassageInput;
    const result = appendBatch(ledger, batch);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      [`passages[0]${field}`, code],
      ['candidates[0].evidence[0]', code],
      ['candidates[0]', 'evidence_required'],
    ]);
    expect(commit(result.ledger).ledger.claims).toEqual([]);
  });

  // A bad offset is an invalid value at its field. Valid offsets that select another text are an offset mismatch.
  test.each([
    ['the text between the offsets is different', DISTRICT_CONTENT.indexOf('Toll revenue'), DISTRICT_CONTENT.indexOf('Toll revenue') + 20, '.startOffset', 'offset_mismatch'],
    ['the offsets are in the wrong order', 10, 10, '.startOffset', 'invalid_value'],
    ['the start is not a whole number', 1.5, 40, '.startOffset', 'invalid_value'],
    ['the end is not a whole number', 10, 40.5, '.endOffset', 'invalid_value'],
    ['the end is beyond the content', 10, DISTRICT_CONTENT.length + 1, '.endOffset', 'invalid_value'],
  ] as const)('a passage with offsets is rejected when %s', (_label, startOffset, endOffset, field, code) => {
    const ledger = newLedger();
    const batch = makeBatch(TOLL_CONTRIBUTION);
    batch.passages[0] = { ...batch.passages[0]!, startOffset, endOffset } as PassageInput;
    const result = appendBatch(ledger, batch);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      [`passages[0]${field}`, code],
      ['candidates[0].evidence[0]', code],
      ['candidates[0]', 'evidence_required'],
    ]);
    expect(commit(result.ledger).ledger.claims).toEqual([]);
  });

  test('a passage with one offset only is rejected at the offset that is absent', () => {
    const start = DISTRICT_CONTENT.indexOf('the toll');
    const ledger = newLedger();
    const batch = makeBatch(TOLL_CONTRIBUTION);
    batch.passages[0] = { ...batch.passages[0]!, startOffset: start } as PassageInput;
    const batch2 = makeBatch(TOLL_CONTRIBUTION);
    batch2.passages[0] = { ...batch2.passages[0]!, endOffset: start + DISTRICT_EXCERPT.length } as PassageInput;
    const first = appendBatch(ledger, batch);
    const second = appendBatch(ledger, { ...batch2, id: 'batch_2' });
    expect(first.success && second.success).toBe(true);
    if (!first.success || !second.success) return;
    expect(first.rejected[0]).toMatchObject({ path: 'passages[0].endOffset', code: 'invalid_value' });
    expect(second.rejected[0]).toMatchObject({ path: 'passages[0].startOffset', code: 'invalid_value' });
  });

  test('a passage with a text above the bound is rejected, and it fails the claim that cites it', () => {
    const long = 'x'.repeat(PASSAGE_TEXT_CHARS + 1);
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: REVENUE_CLAIM, quotes: [['src_district', long]] },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['passages[1].text', 'too_big'],
      ['candidates[1].evidence[0]', 'too_big'],
      ['candidates[1]', 'evidence_required'],
    ]);
  });

  test('a passage with a text of exactly the bound is accepted', () => {
    const bound = 'x'.repeat(PASSAGE_TEXT_CHARS);
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_long: [DISTRICT_URL, `${DISTRICT_CONTENT} ${bound}.`] },
      claims: [{ text: TOLL_CLAIM, quotes: [['src_long', bound]] }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected).toEqual([]);
    expect(result.ledger.passages[0]?.text).toHaveLength(PASSAGE_TEXT_CHARS);
  });

  test('a text counts its code points, as the contract does: a character that two code units encode counts once', () => {
    const bound = '😀'.repeat(PASSAGE_TEXT_CHARS);
    // The text has 1,000 code points in 2,000 code units.
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_wide: [DISTRICT_URL, `${DISTRICT_CONTENT} ${bound}.`] },
      claims: [{ text: bound, quotes: [['src_wide', bound]] }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected).toEqual([]);
    expect(result.ledger.passages[0]?.text).toBe(bound);
    expect(result.ledger.candidates[0]?.text).toBe(bound);

    // One code point more is above the bound of a passage, and the claim that cites the passage fails.
    const over = `${bound}x`;
    const rejected = append(newLedger(), {
      id: 'batch_2',
      branchId: 'branch_a',
      sources: { src_wide: [DISTRICT_URL, `${DISTRICT_CONTENT} ${over}.`] },
      claims: [{ text: 'The district published a wide table.', quotes: [['src_wide', over]] }],
    });
    expect(rejected.success).toBe(true);
    if (!rejected.success) return;
    expect(rejected.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['passages[0].text', 'too_big'],
      ['candidates[0].evidence[0]', 'too_big'],
      ['candidates[0]', 'evidence_required'],
    ]);
    // One code point more is also above the bound of the text of a claim.
    const longClaim = append(newLedger(), {
      id: 'batch_3',
      branchId: 'branch_a',
      sources: { src_wide: [DISTRICT_URL, DISTRICT_CONTENT] },
      claims: [{ text: over, quotes: [['src_wide', DISTRICT_EXCERPT]] }],
    });
    expect(longClaim.success && longClaim.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['candidates[0].text', 'too_big'],
    ]);
  });

  test('a text is within a limit when its number of code points is', () => {
    const pieces = ['a', 'é', '😀', '\ud83d', '\ude00', 'a😀b', '😀\ud83d'];
    const texts = new Set<string>(['']);
    for (const piece of pieces) {
      for (const count of [1, 2, 39, 40, 41, 99, 100, 101, 128, 129, 200, 201]) texts.add(piece.repeat(count));
    }
    for (const maxChars of [0, 1, 40, 100, 128, 200, 201]) {
      for (const value of texts) {
        expect(withinLimit(value, maxChars), `${maxChars}: ${value.length} code units`).toBe([...value].length <= maxChars);
      }
    }
    // The limit does not walk a text that is within the limit in code units.
    expect(withinLimit('a'.repeat(10_000), 10_000)).toBe(true);
  });

  test('a page number is a whole number of 0 or more, and the offsets can start at 0', () => {
    for (const pageNumber of [-1, 1.5, Number.NaN]) {
      const batch = makeBatch(TOLL_CONTRIBUTION);
      batch.passages[0] = { ...batch.passages[0]!, pageNumber };
      const result = appendBatch(newLedger(), batch);
      expect(result.success).toBe(true);
      if (!result.success) continue;
      expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
        ['passages[0].pageNumber', 'invalid_value'],
        ['candidates[0].evidence[0]', 'invalid_value'],
        ['candidates[0]', 'evidence_required'],
      ]);
    }
    const batch = makeBatch({ ...TOLL_CONTRIBUTION, sources: { src_district: [DISTRICT_URL, `${DISTRICT_EXCERPT}.`] } });
    batch.passages[0] = { ...batch.passages[0]!, pageNumber: 0, startOffset: 0, endOffset: DISTRICT_EXCERPT.length };
    const result = appendBatch(newLedger(), batch);
    expect(result).toMatchObject({ success: true, rejected: [] });
    if (!result.success) return;
    expect(result.ledger.passages[0]).toMatchObject({ pageNumber: 0, startOffset: 0, endOffset: DISTRICT_EXCERPT.length });
  });
});

describe('append: acceptance 1', () => {
  test('a branch appends immutable source snapshots, passages and raw candidate claims', () => {
    const batch = makeBatch(TOLL_CONTRIBUTION);
    const result = appendBatch(newLedger(), batch);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result).toMatchObject({ outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 }, rejected: [] });
    const { ledger } = result;
    expect(ledger.sources.map((source) => source.id)).toEqual(['src_district']);
    expect(ledger.passages).toHaveLength(1);
    expect(ledger.candidates).toHaveLength(1);
    expect(ledger.batchIds).toEqual(['batch_1']);
    expect(ledger.pending).toBe(true);
    for (const record of [ledger.sources[0], ledger.passages[0], ledger.candidates[0], ledger.candidates[0]?.evidence[0], ledger]) {
      expect(Object.isFrozen(record)).toBe(true);
    }
    expect(ledger.sources[0]).toMatchObject({ runId: RUN, title: 'District toll page', contentRef: `content/${RUN}/src_district` });
    expect(ledger.passages[0]).toMatchObject({ id: 'passage-1', sourceId: 'src_district', text: DISTRICT_EXCERPT });
    expect(ledger.candidates[0]).toMatchObject({
      id: 'candidate-1',
      batchId: 'batch_1',
      branchId: 'branch_a',
      text: TOLL_CLAIM,
      kind: 'fact',
      requiredQuestionIds: ['q_toll'],
      evidence: [{ passageId: 'passage-1', relation: 'supports' }],
    });
    // The input can change after the append. The ledger does not change.
    batch.sources[0]!.snapshot.title = 'Changed after the append';
    batch.candidates[0]!.text = 'Changed after the append';
    batch.passages[0]!.text = 'Changed after the append';
    expect(ledger.sources[0]?.title).toBe('District toll page');
    expect(ledger.candidates[0]?.text).toBe(TOLL_CLAIM);
    expect(ledger.passages[0]?.text).toBe(DISTRICT_EXCERPT);
  });

  test('the append does not change a canonical claim: only the consolidation step does', () => {
    const consolidated = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const appended = append(consolidated, NEWS_CONTRIBUTION);
    expect(appended.success).toBe(true);
    if (!appended.success) return;
    expect(appended.ledger.claims).toBe(consolidated.claims);
    expect(appended.ledger.links).toBe(consolidated.links);
    expect(appended.ledger.cards).toBe(consolidated.cards);
    expect(appended.ledger.pending).toBe(true);
  });

  test('a replayed batch changes nothing', () => {
    const pending = append(newLedger(), TOLL_CONTRIBUTION);
    expect(pending.success).toBe(true);
    if (!pending.success) return;
    const replayBeforeConsolidation = append(pending.ledger, TOLL_CONTRIBUTION);
    expect(replayBeforeConsolidation).toMatchObject({ success: true, outcome: 'duplicate', accepted: { sources: 0, passages: 0, candidates: 0 }, rejected: [] });
    if (!replayBeforeConsolidation.success) return;
    expect(replayBeforeConsolidation.ledger).toBe(pending.ledger);

    const first = consolidate(pending.ledger).ledger;
    const replay = append(first, TOLL_CONTRIBUTION);
    expect(replay).toMatchObject({ success: true, outcome: 'duplicate', rejected: [] });
    if (!replay.success) return;
    expect(replay.ledger).toBe(first);
    const after = consolidate(replay.ledger);
    expect(after.changed).toBe(false);
    expect(after.events).toEqual([]);
    expect(after.ledger).toBe(first);
    expect(after.ledger.claims).toHaveLength(1);
    expect(after.ledger.links).toHaveLength(1);
    expect(after.ledger.claims[0]?.version).toBe(1);
    expect(after.ledger.cards[0]?.version).toBe(1);
  });

  test('the same contribution with another batch identifier changes no canonical claim', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION, NEWS_CONTRIBUTION).ledger;
    const second = commit(
      first,
      { ...TOLL_CONTRIBUTION, id: 'batch_1_retry' },
      { ...NEWS_CONTRIBUTION, id: 'batch_2_retry' },
      TOLL_CONTRIBUTION,
    );
    expect(second.changed).toBe(false);
    expect(second.events).toEqual([]);
    const { ledger } = second;
    expect(ledger.batchIds).toEqual(['batch_1', 'batch_2', 'batch_1_retry', 'batch_2_retry']);
    expect(ledger.sources.map((source) => source.id)).toEqual(['src_district', 'src_news']);
    expect(ledger.passages).toHaveLength(2);
    expect(ledger.candidates).toHaveLength(2);
    expect(ledger.links).toHaveLength(2);
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.claims[0]?.version).toBe(1);
    expect(ledger.cards[0]?.version).toBe(1);
  });

  test('a capture that a branch delivered before is the stored source snapshot', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const again = commit(
      first,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: {
          src_district_copy: [DISTRICT_URL, DISTRICT_CONTENT, { contentHash: 'hash-src_district', title: 'A title that the ledger ignores' }],
        },
        claims: [{ text: REVENUE_CLAIM, quotes: [['src_district_copy', REVENUE_EXCERPT]] }],
      },
    ).ledger;
    expect(again.sources.map((source) => [source.id, source.title])).toEqual([['src_district', 'District toll page']]);
    expect(again.passages.map((passage) => passage.sourceId)).toEqual(['src_district', 'src_district']);
    expect(again.links.map((link) => link.passageId)).toEqual(['passage-1', 'passage-2']);
  });

  test('a passage of a capture with another identifier is the stored passage of the stored source', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const second = commit(first, {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_alias: [DISTRICT_URL, DISTRICT_CONTENT, { contentHash: 'hash-src_district' }] },
      claims: [
        { text: REVENUE_CLAIM, quotes: [['src_alias', DISTRICT_EXCERPT]] },
        { text: REVENUE_CLAIM, quotes: [['src_alias', REVENUE_EXCERPT]] },
      ],
    }).ledger;
    expect(second.sources.map((source) => source.id)).toEqual(['src_district']);
    expect(second.passages.map((passage) => [passage.id, passage.sourceId])).toEqual([
      ['passage-1', 'src_district'],
      ['passage-2', 'src_district'],
    ]);
    expect(second.links.map((link) => [link.claimId, link.passageId])).toEqual([
      ['claim-1', 'passage-1'],
      ['claim-2', 'passage-1'],
      ['claim-2', 'passage-2'],
    ]);
  });

  test('a new version of a document is another source snapshot', () => {
    const revised = `${DISTRICT_CONTENT} The board voted.`;
    const ledger = commit(
      newLedger(),
      TOLL_CONTRIBUTION,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: { src_district_v2: [DISTRICT_URL, revised, { contentHash: 'hash-src_district-v2' }] },
        claims: [{ text: TOLL_CLAIM, quotes: [['src_district_v2', DISTRICT_EXCERPT]] }],
      },
    ).ledger;
    expect(ledger.sources.map((source) => source.id)).toEqual(['src_district', 'src_district_v2']);
  });

  test('a source identifier that is in the ledger with another content is a conflict', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const result = append(first, {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_district: [DISTRICT_URL, `${DISTRICT_CONTENT} The board voted.`, { contentHash: 'hash-src_district-v2' }] },
      claims: [{ text: REVENUE_CLAIM, quotes: [['src_district', REVENUE_EXCERPT]] }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['sources[0].snapshot.id', 'id_conflict'],
      ['passages[0]', 'unknown_source'],
      ['candidates[0].evidence[0]', 'unknown_source'],
      ['candidates[0]', 'evidence_required'],
    ]);
    expect(result.ledger.sources).toBe(first.sources);
    expect(commit(result.ledger).changed).toBe(false);
  });

  test('a passage that a branch delivered before is the stored passage', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const second = commit(
      first,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: { src_district: DISTRICT },
        // Another whitespace in the quoted text makes no difference: this is the stored passage.
        claims: [{ text: REVENUE_CLAIM, quotes: [['src_district', `  ${REVENUE_EXCERPT}  `]] }],
      },
      {
        id: 'batch_3',
        branchId: 'branch_c',
        sources: { src_district: DISTRICT },
        claims: [{ text: 'The district published the revenue.', quotes: [['src_district', REVENUE_EXCERPT]] }],
      },
    ).ledger;
    expect(second.passages.map((passage) => passage.text)).toEqual([DISTRICT_EXCERPT, REVENUE_EXCERPT]);
    expect(second.links.filter((link) => link.passageId === 'passage-2')).toHaveLength(2);
  });

  test('a raw candidate claim that a branch stated before is stored once, and another branch states its own', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const sameBranch = commit(first, { ...TOLL_CONTRIBUTION, id: 'batch_1_again' }).ledger;
    expect(sameBranch.candidates).toBe(first.candidates);
    const otherBranch = commit(first, { ...TOLL_CONTRIBUTION, id: 'batch_1_b', branchId: 'branch_b' }).ledger;
    expect(otherBranch.candidates.map((candidate) => candidate.branchId)).toEqual(['branch_a', 'branch_b']);
    expect(otherBranch.links).toHaveLength(1);
    expect(otherBranch.links[0]?.candidateIds).toEqual(['candidate-1', 'candidate-2']);
    expect(first.claims[0]?.version).toBe(1);
    expect(otherBranch.claims[0]?.version).toBe(2);
    expect(otherBranch.claims[0]?.branchIds).toEqual(['branch_a', 'branch_b']);
    // The card shows no part of the claim that changed, so it stays the same and no event announces it.
    expect(otherBranch.cards[0]).toBe(first.cards[0]);
    expect(otherBranch.cards[0]?.version).toBe(1);
  });

  test('the same claim of one branch with another kind, other questions or other qualifiers is another candidate claim', () => {
    const base = TOLL_CONTRIBUTION.claims[0]!;
    const ledger = appendAll(newLedger(), [
      TOLL_CONTRIBUTION,
      { ...TOLL_CONTRIBUTION, id: 'batch_2', claims: [{ ...base, kind: 'estimate' }] },
      { ...TOLL_CONTRIBUTION, id: 'batch_3', claims: [{ ...base, questions: ['q_revenue'] }] },
      { ...TOLL_CONTRIBUTION, id: 'batch_4', claims: [{ ...base, qualifiers: ['two-axle'] }] },
    ]);
    expect(ledger.candidates.map((candidate) => [candidate.id, candidate.kind, candidate.requiredQuestionIds, candidate.qualifiers])).toEqual([
      ['candidate-1', 'fact', ['q_toll'], undefined],
      ['candidate-2', 'estimate', ['q_toll'], undefined],
      ['candidate-3', 'fact', ['q_revenue'], undefined],
      ['candidate-4', 'fact', ['q_toll'], ['two-axle']],
    ]);
    // The same evidence item two times in one candidate claim is one item.
    const twice = append(ledger, {
      ...TOLL_CONTRIBUTION,
      id: 'batch_5',
      claims: [{ ...base, kind: 'hypothesis', quotes: [['src_district', DISTRICT_EXCERPT], ['src_district', ` ${DISTRICT_EXCERPT} `]] }],
    });
    expect(twice.success).toBe(true);
    if (!twice.success) return;
    expect(twice.ledger.candidates.at(-1)).toMatchObject({ id: 'candidate-5', evidence: [{ passageId: 'passage-1', relation: 'supports' }] });
  });

  test('a value that the ledger already had counts as accepted', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    const again = append(first, { ...TOLL_CONTRIBUTION, id: 'batch_1_retry' });
    expect(again).toMatchObject({ success: true, outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 }, rejected: [] });
    if (!again.success) return;
    expect(again.ledger.batchIds).toEqual(['batch_1', 'batch_1_retry']);
    expect(again.ledger.sources).toBe(first.sources);
    expect(again.ledger.passages).toBe(first.passages);
    expect(again.ledger.candidates).toBe(first.candidates);
    expect(commit(again.ledger).changed).toBe(false);
  });

  test('the page number is part of the identity of a passage', () => {
    const batch = makeBatch({
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT },
      claims: [
        { text: REVENUE_CLAIM, quotes: [['src_district', REVENUE_EXCERPT]] },
        { text: 'The district published the revenue.', quotes: [['src_district', REVENUE_EXCERPT]] },
      ],
    });
    batch.passages[1] = { ...batch.passages[1]!, pageNumber: 4 };
    const result = appendBatch(newLedger(), batch);
    expect(result).toMatchObject({ success: true, accepted: { passages: 2 } });
    if (!result.success) return;
    expect(result.ledger.passages.map((passage) => [passage.id, passage.pageNumber])).toEqual([
      ['passage-1', undefined],
      ['passage-2', 4],
    ]);
  });

  test('a source snapshot that is not an object and captured content that is not text are rejected', () => {
    const snapshot = makeBatch(TOLL_CONTRIBUTION);
    snapshot.sources[0]!.snapshot = 'src_district' as unknown as SourceSnapshot;
    const first = appendBatch(newLedger(), snapshot);
    const content = makeBatch(TOLL_CONTRIBUTION);
    content.sources[0]!.content = 42 as unknown as string;
    const second = appendBatch(newLedger(), content);
    // The passage and the candidate claim that depend on the source are rejected with the cause of the source.
    const dependents = [
      ['passages[0]', 'unknown_source'],
      ['candidates[0].evidence[0]', 'unknown_source'],
      ['candidates[0]', 'evidence_required'],
    ];
    expect(rejections(first)).toEqual([['sources[0].snapshot', 'invalid_type'], ...dependents]);
    expect(rejections(second)).toEqual([['sources[0].content', 'invalid_type'], ...dependents]);
    for (const result of [first, second]) {
      expect(result).toMatchObject({ success: true, accepted: { sources: 0, passages: 0, candidates: 0 } });
      if (!result.success) return;
      expect(result.ledger.sources).toEqual([]);
    }
  });

  test.each([
    ['a blank batch identifier', { id: ' \t' }, 'id'],
    ['a blank branch identifier', { branchId: '' }, 'branchId'],
    ['a batch of another run', { runId: 'run_other' }, 'runId'],
    ['two sources with one identifier', { sources: [capture('src_a', NEWS), capture('src_a', DISTRICT)] }, 'sources[1].snapshot.id'],
    ['sources that are not an array', { sources: 'none' }, 'sources'],
    ['passages that are not an array', { passages: null }, 'passages'],
    ['candidate claims that are not an array', { candidates: {} }, 'candidates'],
  ])('the ledger refuses a batch with %s', (_label, patch, path) => {
    const result = appendBatch(newLedger(), { ...makeBatch({ ...TOLL_CONTRIBUTION, sources: {} }), ...patch } as EvidenceBatch);
    expect(failures(result)).toMatchObject({ code: 'invalid_batch', path });
  });

  test('the ledger refuses a batch with two passages or two claims that have one key', () => {
    const batch = makeBatch(TOLL_CONTRIBUTION);
    batch.passages.push({ key: 'p0_0', sourceId: 'src_district', text: REVENUE_EXCERPT });
    expect(failures(appendBatch(newLedger(), batch)).path).toBe('passages[1].key');
    const other = makeBatch(TOLL_CONTRIBUTION);
    other.candidates.push({ ...other.candidates[0]!, text: REVENUE_CLAIM, evidence: [{ passageKey: 'p0_0', relation: 'supports' }] });
    expect(failures(appendBatch(newLedger(), other)).path).toBe('candidates[1].key');
  });

  test('a source of another run is rejected', () => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: [DISTRICT_URL, DISTRICT_CONTENT, { runId: 'run_other' }] },
      claims: [{ text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected[0]).toMatchObject({ path: 'sources[0].snapshot.runId', code: 'run_mismatch' });
    expect(result.ledger.sources).toEqual([]);
  });

  test.each([
    ['a blank identifier', { id: '' }, 'id', 'blank_text'],
    ['a title without a visible character', { title: '​' }, 'title', 'blank_text'],
    ['a long title', { title: 't'.repeat(301) }, 'title', 'too_big'],
    ['a long title with characters that two code units encode', { title: '😀'.repeat(301) }, 'title', 'too_big'],
    ['a script URL', { url: 'javascript:alert(1)' }, 'url', 'unsafe_uri_scheme'],
    ['a URL with a space', { url: 'https://goldengate.org/toll page' }, 'url', 'invalid_url'],
    ['a relative URL', { canonicalUrl: '/toll' }, 'canonicalUrl', 'invalid_url'],
    ['a URL with a password', { url: 'https://user:pw@goldengate.org/toll' }, 'url', 'url_with_credentials'],
    ['a date that is not ISO 8601', { retrievedAt: 'yesterday' }, 'retrievedAt', 'invalid_format'],
    ['an unknown provider', { provider: 'bing' }, 'provider', 'invalid_value'],
    ['an unknown capture type', { captureType: 'summary' }, 'captureType', 'invalid_value'],
    ['a blank content hash', { contentHash: ' ' }, 'contentHash', 'blank_text'],
    ['a long content reference', { contentRef: 'r'.repeat(1025) }, 'contentRef', 'too_big'],
  ])('a source snapshot with %s is rejected with the reason of the contract', (_label, patch, field, code) => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: [DISTRICT_URL, DISTRICT_CONTENT, patch as Partial<SourceSnapshot>] },
      claims: [{ text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected[0]).toMatchObject({ path: `sources[0].snapshot.${field}`, code });
    expect(result.ledger.sources).toEqual([]);
  });

  test('a candidate claim with a bad value is rejected, and the other claims of the batch stay', () => {
    const batch = makeBatch({
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT },
      claims: [
        { text: ' \n ', quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, kind: 'opinion' as ClaimKind, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, quotes: [] },
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT, 'mentions' as Relation]] },
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT, 'supports', 'official' as SourceTier]] },
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, judgment: { providerId: 'decision', score: Number.NaN }, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, judgment: { providerId: 'decision', score: Number.POSITIVE_INFINITY }, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, judgment: { providerId: ' ' }, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: TOLL_CLAIM, judgment: { providerId: 'decision', score: 'high' as unknown as number }, quotes: [['src_district', DISTRICT_EXCERPT]] },
      ],
    });
    batch.candidates[5]!.evidence[0]!.passageKey = 'p_missing';
    const result = appendBatch(newLedger(), batch);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.rejected.map((rejection) => [rejection.path, rejection.code])).toEqual([
      ['candidates[0].text', 'blank_text'],
      ['candidates[1].kind', 'invalid_value'],
      ['candidates[2].evidence', 'evidence_required'],
      ['candidates[3].evidence[0].relation', 'invalid_value'],
      ['candidates[3]', 'evidence_required'],
      ['candidates[4].evidence[0].sourceTier', 'invalid_value'],
      ['candidates[4]', 'evidence_required'],
      ['candidates[5].evidence[0]', 'unknown_passage'],
      ['candidates[5]', 'evidence_required'],
      ['candidates[7].evidence[0].judgment.score', 'invalid_value'],
      ['candidates[7]', 'evidence_required'],
      ['candidates[8].evidence[0].judgment.score', 'invalid_value'],
      ['candidates[8]', 'evidence_required'],
      ['candidates[9].evidence[0].judgment.providerId', 'blank_text'],
      ['candidates[9]', 'evidence_required'],
      ['candidates[10].evidence[0].judgment.score', 'invalid_value'],
      ['candidates[10]', 'evidence_required'],
    ]);
    expect(result.accepted.candidates).toBe(1);
    expect(result.ledger.candidates).toHaveLength(1);
  });

  test('the source snapshot rule of the domain agrees with the contract schema', () => {
    const samples: Record<string, unknown>[] = [
      {},
      { id: '' },
      { id: 'i'.repeat(128) },
      { id: 'i'.repeat(129) },
      { title: '' },
      { title: ' ' },
      { title: 't'.repeat(300) },
      { title: 't'.repeat(301) },
      // The contract counts code points. A character that two code units encode counts once.
      { title: '😀'.repeat(300) },
      { title: '😀'.repeat(301) },
      // A character that one code unit encodes counts once in the same way, also next to the others. A lone surrogate
      // would be such a character, but the domain has a rule more than the contract for it: see the two tests at the end
      // of this group.
      { title: `${'😀'.repeat(150)}${'a'.repeat(150)}` },
      { title: `${'😀'.repeat(151)}${'a'.repeat(150)}` },
      { id: '😀'.repeat(128) },
      { id: '😀'.repeat(129) },
      { contentRef: '😀'.repeat(1024) },
      { contentRef: '😀'.repeat(1025) },
      { independenceGroup: '😀'.repeat(200) },
      { independenceGroup: '😀'.repeat(201) },
      { url: `https://example.org/${'😀'.repeat(2028)}` },
      { url: `https://example.org/${'😀'.repeat(2029)}` },
      { url: 'http://example.org' },
      { url: 'HTTPS://EXAMPLE.ORG/A' },
      { url: 'javascript:alert(1)' },
      { url: 'data:text/plain,hello' },
      { url: '//example.org/a' },
      { url: 'https://user:pw@example.org/' },
      { url: 'https://example.org/a b' },
      { url: 'https://example.org/a\tb' },
      { url: 'https://example.org/a​b' },
      { url: 'https://example.org/a­b' },
      { url: 'http:/example.org' },
      { url: 'https:example.org' },
      { url: 'https://user@example.org/' },
      { url: 'https://:pw@example.org/' },
      { url: 'https://user:@example.org/' },
      { url: `https://example.org/${'a'.repeat(2028)}` },
      { url: `https://example.org/${'a'.repeat(2029)}` },
      { canonicalUrl: 'ftp://example.org/a' },
      { canonicalUrl: 'https://example.org/路径' },
      { retrievedAt: '2026-11-28T03:00:00.000Z' },
      { retrievedAt: '2026-11-28T03:00:00+05:30' },
      { retrievedAt: '2026-11-28T03:00:00.5Z' },
      { retrievedAt: '2026-11-28T03:00Z' },
      { retrievedAt: '2026-11-28t03:00:00z' },
      { retrievedAt: '2026-11-28T03:00:00' },
      { retrievedAt: '2026-11-28 03:00:00Z' },
      { retrievedAt: '2026-02-29T03:00:00Z' },
      { retrievedAt: '2024-02-29T03:00:00Z' },
      { retrievedAt: '2000-02-29T03:00:00Z' },
      { retrievedAt: '1900-02-29T03:00:00Z' },
      { retrievedAt: '2026-11-28T24:00:00Z' },
      { publishedAt: 'yesterday' },
      { publishedAt: '2026-11-01T08:00:00Z' },
      { provider: 'google' },
      { provider: 'local_corpus' },
      { captureType: 'summary' },
      { contentHash: '' },
      { contentHash: 'h'.repeat(128) },
      { contentHash: 'h'.repeat(129) },
      { contentRef: 'r'.repeat(1024) },
      { contentRef: 'r'.repeat(1025) },
      { independenceGroup: 'g'.repeat(200) },
      { independenceGroup: 'g'.repeat(201) },
    ];
    for (const patch of samples) {
      const snapshot = { ...capture('src_district', DISTRICT).snapshot, ...patch };
      const result = append(newLedger(), {
        id: 'batch_1',
        branchId: 'branch_a',
        sources: { src_district: [DISTRICT_URL, DISTRICT_CONTENT, snapshot as Partial<SourceSnapshot>] },
        claims: [],
      });
      if (!result.success) throw new Error(result.error.message);
      expect(result.accepted.sources === 1, JSON.stringify(patch)).toBe(SourceSnapshotSchema.safeParse(snapshot).success);
    }
  });

  test('the date-time rule of the domain agrees with the contract schema for each calendar date', () => {
    for (const year of [1999, 2000, 2023, 2024, 2100]) {
      for (const month of [1, 2, 4, 12]) {
        for (const day of [28, 29, 30, 31]) {
          const value = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T03:00:00Z`;
          const accepted = createEvidenceLedger({ runId: RUN, question: QUESTION, referenceTime: value }).success;
          expect(accepted, value).toBe(ISODateTimeSchema.safeParse(value).success);
        }
      }
    }
  });
});

describe('the rule of the store for a text with U+0000 or a lone surrogate', () => {
  // The rule of the store comes in addition to the rule of the contract, which the test before this group states.
  test('the contract accepts a title and a link with a lone surrogate, and the rule of the store of the domain refuses them', () => {
    const snapshot = capture('src_news', NEWS).snapshot;
    // The contract counts a lone surrogate as one code point: it accepts 300 of them next to 150 characters that two
    // code units encode.
    const counted = `${'😀'.repeat(150)}${LONE_HIGH_SURROGATE.repeat(150)}`;
    expect([...counted]).toHaveLength(300);
    const tooLong = `${'😀'.repeat(151)}${LONE_HIGH_SURROGATE.repeat(150)}`;
    expect([SourceSnapshotSchema.safeParse({ ...snapshot, title: counted }).success, SourceSnapshotSchema.safeParse({ ...snapshot, title: tooLong }).success]).toEqual([true, false]);
    expect(rejections(append(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, { title: counted }] }, claims: [] }))).toEqual([
      ['sources[0].snapshot.title', 'invalid_value'],
    ]);
    // The limit of the contract comes before the rule of the store.
    expect(rejections(append(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, { title: tooLong }] }, claims: [] }))).toEqual([
      ['sources[0].snapshot.title', 'too_big'],
    ]);
    const link = `https://www.baynews.com/toll${LONE_LOW_SURROGATE}`;
    expect(SourceSnapshotSchema.safeParse({ ...snapshot, url: link, canonicalUrl: link }).success).toBe(true);
    expect(rejections(append(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, { url: link, canonicalUrl: link }] }, claims: [] }))).toEqual([
      ['sources[0].snapshot.url', 'invalid_value'],
    ]);
  });

  test('the contract accepts a title with U+0000, and the rule of the store of the domain refuses it', () => {
    const snapshot = capture('src_news', NEWS).snapshot;
    const title = `Bay News${NUL}`;
    expect(SourceSnapshotSchema.safeParse({ ...snapshot, title }).success).toBe(true);
    expect(rejections(append(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, { title }] }, claims: [] }))).toEqual([
      ['sources[0].snapshot.title', 'invalid_value'],
    ]);
    // The contract refuses U+0000 in a link before the rule of the store.
    const link = `https://www.baynews.com/toll${NUL}`;
    expect(SourceSnapshotSchema.safeParse({ ...snapshot, url: link, canonicalUrl: link }).success).toBe(false);
    expect(rejections(append(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, { url: link, canonicalUrl: link }] }, claims: [] }))).toEqual([
      ['sources[0].snapshot.url', 'invalid_url'],
    ]);
  });

  test('hasUnstorableText is true for U+0000 and for a lone surrogate, and for no other character', () => {
    for (const [label, character] of UNSTORABLE) {
      for (const text of [character, `a${character}`, `${character}b`, `a${character}b`]) {
        expect(hasUnstorableText(text), `${label} in a text of ${text.length} code units`).toBe(true);
      }
    }
    const pair = String.fromCodePoint(0x1f600);
    const storable = [
      '',
      'abc',
      'a b',
      'é',
      pair,
      `${pair}${pair}`,
      String.fromCharCode(1),
      String.fromCharCode(0x7f),
      String.fromCodePoint(0x200b),
      String.fromCodePoint(0xfffd),
      String.fromCodePoint(0x10ffff),
    ];
    for (const text of storable) {
      expect(hasUnstorableText(text), [...text].map((char) => char.codePointAt(0)?.toString(16)).join(' ')).toBe(false);
    }
  });

  test.each(UNSTORABLE)('the captured content of one source has %s: the batch applies without that source', (_label, character) => {
    const spec: BatchSpec = {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT, src_news: [NEWS_URL, `${NEWS_CONTENT}${character}`] },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: 'The toll rose from $7 in 2019.', quotes: [['src_news', `It rose from $7 in 2019.${character}`]] },
      ],
    };
    const result = append(newLedger(), spec);
    // 1. The batch applies. The other source, passage and candidate claim of the batch are in the ledger.
    expect(result).toMatchObject({ success: true, outcome: 'applied', accepted: { sources: 1, passages: 1, candidates: 1 } });
    if (!result.success) return;
    // 2. The refusal is one rejection with the path of the value and the code `invalid_value`. The passage that quotes
    //    the source has no source, also when its text has the character: the refusal of the source comes first.
    expect(rejections(result)).toEqual([
      ['sources[1].content', 'invalid_value'],
      ['passages[1]', 'unknown_source'],
      ['candidates[1].evidence[0]', 'unknown_source'],
      ['candidates[1]', 'evidence_required'],
    ]);
    for (const rejection of result.rejected) expect(rejection.message.length).toBeGreaterThan(0);
    expect([result.ledger.sources.map((source) => source.id), result.ledger.passages.map((passage) => passage.sourceId), result.ledger.candidates.map((candidate) => candidate.text)]).toEqual([
      ['src_district'],
      ['src_district'],
      [TOLL_CLAIM],
    ]);
    // No text of the ledger has such a character.
    const texts = textsOf(result.ledger);
    expect(texts.length).toBeGreaterThan(20);
    for (const text of texts) expect(hasUnstorableText(text)).toBe(false);
    // 3. A second delivery of the batch is a duplicate, and it changes nothing.
    expect(append(result.ledger, spec)).toEqual({
      success: true,
      ledger: result.ledger,
      outcome: 'duplicate',
      accepted: { sources: 0, passages: 0, candidates: 0 },
      rejected: [],
    });
  });

  test.each(UNSTORABLE)('the text of one passage has %s: the passage is one rejection, and the candidate claim that needs it has no evidence', (_label, character) => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT, src_news: NEWS },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: 'The toll rose from $7 in 2019.', quotes: [['src_news', `It rose from $7 in 2019.${character}`]] },
      ],
    });
    expect(result).toMatchObject({ success: true, outcome: 'applied', accepted: { sources: 2, passages: 1, candidates: 1 } });
    if (!result.success) return;
    expect(rejections(result)).toEqual([
      ['passages[1].text', 'invalid_value'],
      ['candidates[1].evidence[0]', 'invalid_value'],
      ['candidates[1]', 'evidence_required'],
    ]);
    // The two sources are in the ledger: their content has no such character.
    expect(result.ledger.sources.map((source) => source.id)).toEqual(['src_district', 'src_news']);
  });

  test.each(UNSTORABLE)('the text of one candidate claim has %s: the claim is one rejection, and its passage and the other claims stay', (_label, character) => {
    const result = append(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT, src_news: NEWS },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
        { text: `The toll rose from $7 in 2019.${character}`, quotes: [['src_news', 'It rose from $7 in 2019.']] },
      ],
    });
    expect(result).toMatchObject({ success: true, outcome: 'applied', accepted: { sources: 2, passages: 2, candidates: 1 } });
    if (!result.success) return;
    expect(rejections(result)).toEqual([['candidates[1].text', 'invalid_value']]);
    expect([result.ledger.passages.map((passage) => passage.sourceId), result.ledger.candidates.map((candidate) => candidate.text)]).toEqual([
      ['src_district', 'src_news'],
      [TOLL_CLAIM],
    ]);
  });

  test.each(UNSTORABLE)('each other text of a batch that has %s is a rejection with its path', (_label, character) => {
    // A source snapshot with the character in one of its texts.
    const snapshot: [name: string, patch: Partial<SourceSnapshot>, path: string, code: string][] = [
      ['the identifier', { id: `src${character}` }, 'sources[0].snapshot.id', 'invalid_value'],
      ['the title', { title: `Bay News${character}` }, 'sources[0].snapshot.title', 'invalid_value'],
      ['the link', { url: `https://www.baynews.com/toll${character}` }, 'sources[0].snapshot.url', character === NUL ? 'invalid_url' : 'invalid_value'],
      ['the canonical link', { canonicalUrl: `https://www.baynews.com/toll${character}` }, 'sources[0].snapshot.canonicalUrl', character === NUL ? 'invalid_url' : 'invalid_value'],
      ['the content hash', { contentHash: `hash${character}` }, 'sources[0].snapshot.contentHash', 'invalid_value'],
      ['the content reference', { contentRef: `content/${RUN}/news${character}` }, 'sources[0].snapshot.contentRef', 'invalid_value'],
      ['the independence group', { independenceGroup: `group${character}` }, 'sources[0].snapshot.independenceGroup', 'invalid_value'],
    ];
    for (const [name, patch, path, code] of snapshot) {
      const result = append(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, patch] }, claims: [] });
      expect(rejections(result), name).toEqual([[path, code]]);
      expect(result.success && result.ledger.sources, name).toEqual([]);
    }
    // A candidate claim with the character in one of its lists or in a judgment.
    const claim: [name: string, member: Partial<ClaimSpec>, rejections: string[][]][] = [
      ['a required question', { questions: [`q${character}`] }, [['candidates[0].requiredQuestionIds[0]', 'invalid_value']]],
      ['a qualifier', { qualifiers: [`per axle${character}`] }, [['candidates[0].qualifiers[0]', 'invalid_value']]],
      ['the date of the claim', { asOf: `2026${character}` }, [['candidates[0].asOf', 'invalid_value']]],
      [
        'the reason of a judgment',
        { judgment: { providerId: 'decision', modelId: 'judge', calibrationVersion: '1', reason: `The passage states it${character}` } },
        [
          ['candidates[0].evidence[0].judgment.reason', 'invalid_value'],
          ['candidates[0]', 'evidence_required'],
        ],
      ],
    ];
    for (const [name, member, expected] of claim) {
      const result = append(newLedger(), {
        id: 'batch_1',
        branchId: 'branch_a',
        sources: { src_district: DISTRICT },
        claims: [{ text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]], ...member }],
      });
      expect(rejections(result), name).toEqual(expected);
      // The source and the passage of the batch stay in the ledger.
      expect(result.success && [result.ledger.sources.length, result.ledger.passages.length, result.ledger.candidates.length], name).toEqual([1, 1, 0]);
    }
    // The identifier of the batch or of its branch refuses the batch as a whole.
    const batch: [name: string, spec: BatchSpec, path: string][] = [
      ['the identifier of the batch', { ...TOLL_CONTRIBUTION, id: `batch${character}` }, 'id'],
      ['the identifier of the branch', { ...TOLL_CONTRIBUTION, branchId: `branch${character}` }, 'branchId'],
    ];
    for (const [name, spec, path] of batch) expect(failures(append(newLedger(), spec)), name).toMatchObject({ code: 'invalid_batch', path });
  });

  test('the rule refuses no other character: a character that two code units encode, U+0001 and U+FFFD stay as they are', () => {
    const kept = [String.fromCodePoint(0x1f600), String.fromCharCode(1), String.fromCodePoint(0xfffd)];
    for (const character of kept) {
      const result = append(newLedger(), {
        id: 'batch_1',
        branchId: 'branch_a',
        sources: { src_district: DISTRICT, src_news: [NEWS_URL, `${NEWS_CONTENT}${character}`, { title: `Bay News${character}` }] },
        claims: [
          { text: TOLL_CLAIM, quotes: [['src_district', DISTRICT_EXCERPT]] },
          { text: `The toll rose from $7 in 2019.${character}`, quotes: [['src_news', `It rose from $7 in 2019.${character}`]] },
        ],
      });
      expect(rejections(result)).toEqual([]);
      if (!result.success) return;
      expect([result.ledger.sources[1]?.title, result.ledger.passages[1]?.text, result.ledger.candidates[1]?.text]).toEqual([
        `Bay News${character}`,
        `It rose from $7 in 2019.${character}`,
        `The toll rose from $7 in 2019.${character}`,
      ]);
    }
  });

  test.each(UNSTORABLE)('a text with %s above a limit of the contract is too_big, and a text with only that character is invalid_value', (_label, character) => {
    const sources = (patch: Partial<SourceSnapshot>): BatchSpec => ({ id: 'batch_1', branchId: 'branch_a', sources: { src_news: [NEWS_URL, NEWS_CONTENT, patch] }, claims: [] });
    expect(rejections(append(newLedger(), sources({ title: `${'t'.repeat(300)}${character}` })))).toEqual([['sources[0].snapshot.title', 'too_big']]);
    expect(rejections(append(newLedger(), sources({ title: character })))).toEqual([['sources[0].snapshot.title', 'invalid_value']]);
    expect(rejections(append(newLedger(), sources({ title: ` ${character} ` })))).toEqual([['sources[0].snapshot.title', 'invalid_value']]);
  });

  test.each(UNSTORABLE)('a plan with %s in one text is refused as a whole with the path of that text, and so is the question of a new ledger', (_label, character) => {
    const branch: ResearchPlan['branches'][number] = { id: 'branch_a', objective: 'Find the toll', requiredQuestionIds: ['q_toll'], queries: ['golden gate toll'] };
    const question: ResearchPlan['requiredQuestions'][number] = { id: 'q_toll', text: 'What is the toll?', importance: 3 };
    const texts: [name: string, plan: ResearchPlan, path: string][] = [
      ['the question', { question: `${QUESTION}${character}`, requiredQuestions: [question], branches: [branch] }, 'question'],
      ['the identifier of a required question', { question: QUESTION, requiredQuestions: [{ ...question, id: `q${character}` }], branches: [branch] }, 'requiredQuestions[0].id'],
      ['the text of a required question', { question: QUESTION, requiredQuestions: [{ ...question, text: `What is the toll?${character}` }], branches: [branch] }, 'requiredQuestions[0].text'],
      ['the identifier of a branch', { question: QUESTION, requiredQuestions: [question], branches: [{ ...branch, id: `branch${character}` }] }, 'branches[0].id'],
      ['the objective of a branch', { question: QUESTION, requiredQuestions: [question], branches: [{ ...branch, objective: `Find the toll${character}` }] }, 'branches[0].objective'],
      ['a required question of a branch', { question: QUESTION, requiredQuestions: [question], branches: [{ ...branch, requiredQuestionIds: [`q${character}`] }] }, 'branches[0].requiredQuestionIds[0]'],
      ['a query', { question: QUESTION, requiredQuestions: [question], branches: [{ ...branch, queries: [`golden gate toll${character}`] }] }, 'branches[0].queries[0]'],
      ['the hypothesis of a branch', { question: QUESTION, requiredQuestions: [question], branches: [{ ...branch, hypothesis: `The toll is $9${character}` }] }, 'branches[0].hypothesis'],
    ];
    const before = setPlan(newLedger(), planOf(Q_TOLL));
    if (!before.success) throw new Error(before.error.message);
    for (const [name, plan, path] of texts) {
      expect(failures(setPlan(before.ledger, plan)), name).toMatchObject({
        code: 'invalid_plan',
        path,
        message: 'The text has U+0000 or a lone surrogate. A store cannot keep it as it is.',
      });
    }
    expect(failures(createEvidenceLedger({ runId: RUN, question: `${QUESTION}${character}`, referenceTime: AT }))).toMatchObject({ code: 'invalid_ledger', path: 'question' });
  });
});

describe('consolidation: acceptance 2', () => {
  test('one serialized step merges the claims, links the contradictions, updates the coverage and projects the cards', () => {
    const planned = setPlan(newLedger(), planOf(Q_TOLL));
    expect(planned.success).toBe(true);
    if (!planned.success) return;
    const before = appendAll(planned.ledger, [
      TOLL_CONTRIBUTION,
      NEWS_CONTRIBUTION,
      {
        id: 'batch_3',
        branchId: 'branch_c',
        sources: { src_forum: FORUM },
        claims: [
          { text: TOLL_CLAIM, questions: ['q_toll'], quotes: [['src_forum', FORUM_EXCERPT]] },
          {
            text: 'The Golden Gate Bridge toll for a two-axle vehicle is $8.',
            questions: ['q_toll'],
            quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']],
          },
          { text: REVENUE_CLAIM, quotes: [['src_forum', 'Another member disagrees.', 'insufficient']] },
        ],
      },
    ]);
    // Nothing is merged before the step runs.
    expect(before.claims).toEqual([]);
    expect(before.coverage).toEqual([]);

    const result = consolidate(before);
    expect(result.changed).toBe(true);
    const { ledger } = result;
    // Merged: two statements of the toll are one claim with two passages.
    expect(ledger.claims.map((claim) => [claim.id, claim.text, claim.status, claim.evidenceIds.length])).toEqual([
      ['claim-1', TOLL_CLAIM, 'supported', 3],
      ['claim-2', 'The Golden Gate Bridge toll for a two-axle vehicle is $8.', 'refuted', 1],
      ['claim-3', REVENUE_CLAIM, 'open', 1],
    ]);
    expect(ledger.links).toHaveLength(5);
    // Linked: the forum passage supports the first claim and contradicts the second.
    expect(ledger.contradictionGroups.map((group) => [group.id, group.claimIds, group.passageIds])).toEqual([
      ['contradiction-1', ['claim-1', 'claim-2'], ['passage-3']],
    ]);
    // Coverage: the toll question has a supported claim and a refuted claim, so its coverage is partial.
    expect(ledger.coverage).toEqual([{ requiredQuestionId: 'q_toll', state: 'partial', claimIds: ['claim-1', 'claim-2'] }]);
    // Cards: each claim that is not refuted has one card with a server rank.
    expect(ledger.cards.map((card) => [card.id, card.rank, card.status, card.version])).toEqual([
      ['finding-1', 1, 'supported', 1],
      ['finding-3', 2, 'open', 1],
    ]);
    expect(result.events.map((event) => event.type)).toEqual(['finding.upserted', 'finding.upserted']);
    expect(ledger.pending).toBe(false);
  });

  test('a second consolidation without a new batch or plan changes nothing', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION, NEWS_CONTRIBUTION);
    const second = consolidate(first.ledger);
    expect(second).toEqual({ ledger: first.ledger, changed: false, events: [] });
    const third = consolidate(second.ledger);
    expect(third.ledger).toBe(second.ledger);
  });

  test('a batch that the ledger completely rejected changes no claim and publishes no card event', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION);
    const second = commit(first.ledger, {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_news: NEWS },
      claims: [{ text: 'The toll is $6.', quotes: [['src_news', 'the toll is $6.']] }],
    });
    expect(second.changed).toBe(false);
    expect(second.events).toEqual([]);
    expect(second.ledger.claims).toBe(first.ledger.claims);
  });

  test('a candidate claim of another kind changes the claim to the kind that states the least, and the card stays the same', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION);
    const estimate = { ...TOLL_CONTRIBUTION.claims[0]!, kind: 'estimate' as ClaimKind };
    const second = commit(first.ledger, { ...TOLL_CONTRIBUTION, id: 'batch_2', claims: [estimate] });
    expect(second.changed).toBe(true);
    expect(second.ledger.claims[0]).toMatchObject({ id: 'claim-1', kind: 'estimate', version: 2 });
    // The link names each candidate claim that stated it. The kind is not on the card, so the card does not change.
    expect(second.ledger.links[0]?.candidateIds).toEqual(['candidate-1', 'candidate-2']);
    expect(second.ledger.cards).toBe(first.ledger.cards);
    expect(second.events).toEqual([]);
    // The links change with the claims.
    expect(second.ledger.links).not.toBe(first.ledger.links);
    expect(second.ledger.claims).not.toBe(first.ledger.claims);
  });
});

describe('the plan of a run', () => {
  const BRANCH = { id: 'branch_a', objective: 'Find the toll', requiredQuestionIds: ['q_toll'], queries: ['golden gate toll'] };

  test('a required question keeps its first text and importance, and a question with a new identifier comes last', () => {
    const first = setPlan(newLedger(), planOf(Q_TOLL));
    if (!first.success) throw new Error(first.error.message);
    const second = setPlan(first.ledger, planOf(['q_toll', 'Another text of the toll question', 5], ['q_history', 'How did the toll change?', 2]));
    expect(second).toMatchObject({ success: true, changed: true });
    if (!second.success) return;
    expect(second.ledger.plan?.requiredQuestions).toEqual([
      { id: 'q_toll', text: 'What is the toll?', importance: 3 },
      { id: 'q_history', text: 'How did the toll change?', importance: 2 },
    ]);
  });

  test('the same plan changes nothing: the order of the keys and an absent member do not count, and a batch stays pending', () => {
    const first = setPlan(newLedger(), { ...planOf(Q_TOLL), branches: [BRANCH] });
    if (!first.success) throw new Error(first.error.message);
    const pending = append(first.ledger, TOLL_CONTRIBUTION);
    if (!pending.success) throw new Error(pending.error.message);
    const same = {
      question: QUESTION,
      requiredQuestions: [{ importance: 3, text: 'What is the toll?', id: 'q_toll' }],
      branches: [{ queries: ['golden gate toll'], requiredQuestionIds: ['q_toll'], objective: 'Find the toll', id: 'branch_a', hypothesis: undefined }],
    };
    expect(setPlan(pending.ledger, same)).toEqual({ success: true, changed: false, ledger: pending.ledger });
    // The batch is still pending, and the consolidation applies it.
    const done = consolidate(pending.ledger);
    expect(done.changed).toBe(true);
    expect(done.ledger.claims).toHaveLength(1);
  });

  test('a plan that changes the research question or the branches changes the ledger, and it needs a consolidation', () => {
    const first = setPlan(newLedger(), planOf(Q_TOLL));
    if (!first.success) throw new Error(first.error.message);
    const second = setPlan(first.ledger, { ...planOf(Q_TOLL), question: 'What does a crossing of the bridge cost?' });
    expect(second).toMatchObject({ success: true, changed: true });
    if (!second.success) return;
    expect(second.ledger.pending).toBe(true);
    const withBranches = { ...planOf(Q_TOLL), branches: [BRANCH] };
    const third = setPlan(second.ledger, withBranches);
    expect(third).toMatchObject({ success: true, changed: true });
    if (!third.success) return;
    expect(third.ledger.plan?.branches).toEqual([BRANCH]);
    expect(setPlan(third.ledger, withBranches)).toEqual({ success: true, changed: false, ledger: third.ledger });
  });

  test.each([
    ['two required questions with one identifier', planOf(Q_TOLL, ['q_toll', 'Another text', 1]), 'requiredQuestions[1].id'],
    ['a negative importance', planOf(['q_toll', 'What is the toll?', -1]), 'requiredQuestions[0].importance'],
    [
      'an importance that is not a number',
      { question: QUESTION, requiredQuestions: [{ id: 'q_toll', text: 'What is the toll?', importance: '3' }], branches: [] },
      'requiredQuestions[0].importance',
    ],
    ['a required question without text', { question: QUESTION, requiredQuestions: [{ id: 'q_toll', text: ' ', importance: 1 }], branches: [] }, 'requiredQuestions[0].text'],
    ['required questions that are not an array', { question: QUESTION, requiredQuestions: 'none', branches: [] }, 'requiredQuestions'],
    ['branches that are not an array', { ...planOf(Q_TOLL), branches: 'none' }, 'branches'],
    [
      'two branches with one identifier',
      { ...planOf(Q_TOLL), branches: [BRANCH, { ...BRANCH, objective: 'Count the traffic' }] },
      'branches[1].id',
    ],
    ['a branch without an objective', { ...planOf(Q_TOLL), branches: [{ ...BRANCH, objective: '' }] }, 'branches[0].objective'],
  ] as const)('the ledger refuses a plan with %s', (_label, plan, path) => {
    const ledger = newLedger();
    expect(failures(setPlan(ledger, plan as unknown as ResearchPlan))).toMatchObject({ code: 'invalid_plan', path });
  });
});

describe('upstream merge cases', () => {
  test('case 1: no contribution gives an empty ledger', () => {
    const result = consolidate(commit(newLedger()).ledger);
    expect(result.ledger.claims).toEqual([]);
    expect(result.ledger.links).toEqual([]);
    expect(result.ledger.cards).toEqual([]);
    expect(result.ledger.coverage).toEqual([]);
    expect(result.ledger.contradictionGroups).toEqual([]);
    expect(result.changed).toBe(false);
  });

  test('case 2: one contribution is a faithful copy', () => {
    const ledger = commit(newLedger(), TOLL_CONTRIBUTION).ledger;
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.claims[0]).toMatchObject({ id: 'claim-1', text: TOLL_CLAIM, status: 'supported', evidenceIds: ['passage-1'], version: 1 });
    expect(ledger.links).toHaveLength(1);
    expect(ledger.links[0]).toMatchObject({ claimId: 'claim-1', passageId: 'passage-1', relation: 'supports' });
  });

  test('case 3: the same claim from two workers merges, and the corroboration accumulates', () => {
    const ledger = commit(newLedger(), TOLL_CONTRIBUTION, NEWS_CONTRIBUTION).ledger;
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.claims[0]?.independentCorroboration).toBe(2);
    expect(ledger.links).toHaveLength(2);
    const sourceUrls = ledger.links.flatMap((link) => ledger.passages.filter((p) => p.id === link.passageId)).map((passage) => passage.sourceId);
    expect(ledger.sources.filter((source) => sourceUrls.includes(source.id)).map((source) => source.url).sort()).toEqual([NEWS_URL, DISTRICT_URL].sort());
  });

  test('case 4: distinct claims from two workers stay separate', () => {
    const ledger = commit(
      newLedger(),
      TOLL_CONTRIBUTION,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: { src_news: NEWS },
        claims: [{ text: 'The toll rose from $7 in 2019.', quotes: [['src_news', 'It rose from $7 in 2019.']] }],
      },
    ).ledger;
    expect(ledger.claims.map((claim) => claim.text).sort()).toEqual(['The toll rose from $7 in 2019.', TOLL_CLAIM].sort());
  });

  test('case 5: the required questions union by identifier, and each claim links to its questions', () => {
    const first = setPlan(newLedger(), planOf(Q_TOLL));
    expect(first.success).toBe(true);
    if (!first.success) return;
    const withToll = commit(first.ledger, TOLL_CONTRIBUTION).ledger;
    const venue: [string, string, number] = ['q_history', 'How did the toll change?', 2];
    const second = setPlan(withToll, planOf(venue));
    expect(second).toMatchObject({ success: true, changed: true });
    if (!second.success) return;
    expect(second.ledger.plan?.requiredQuestions.map((question) => question.id)).toEqual(['q_toll', 'q_history']);
    const withHistory = commit(
      second.ledger,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: { src_news: NEWS },
        claims: [{ text: 'The toll rose from $7 in 2019.', questions: ['q_history'], quotes: [['src_news', 'It rose from $7 in 2019.']] }],
      },
    ).ledger;
    expect(withHistory.coverage.map((entry) => entry.requiredQuestionId).sort()).toEqual(['q_history', 'q_toll']);
    const toll = withHistory.coverage.find((entry) => entry.requiredQuestionId === 'q_toll');
    expect(toll?.state).toBe('covered');
    expect(toll?.claimIds).toHaveLength(1);
  });
});

const WIKI_URL = 'https://en.tollwiki.org/Golden_Gate_Bridge';
const WIKI_CONTENT =
  'The toll for a two-axle vehicle is $8, not $6, according to the editorial team of the wiki. The wiki lists several toll figures.';
const WIKI: SourceSpec = [WIKI_URL, WIKI_CONTENT, { title: 'Toll wiki', provider: 'exa', captureType: 'search_excerpt' }];
const GATE_CONTENT = 'The toll for a two-axle vehicle is $9.75, the newspaper wrote. It rose from $7 in 2019, not from $6, the gate reported.';
const GATE: SourceSpec = ['https://www.sfgate.com/toll/2026', GATE_CONTENT, { title: 'SF Gate' }];
const GATE_TOLL = 'The toll for a two-axle vehicle is $9.75';
const GATE_HISTORY = 'It rose from $7 in 2019, not from $6, the gate reported.';
const WIKI_EIGHT = 'The toll for a two-axle vehicle is $8';
const WIKI_EIGHT_NOT_SIX = 'The toll for a two-axle vehicle is $8, not $6';
const WIKI_NOTES = 'The wiki lists several toll figures.';
const SHORT_EXCERPT = 'It rose from $7 in 2019.';
const LOW_TOLL_CLAIM = 'The Golden Gate Bridge toll for a two-axle vehicle is $8.';
const HISTORY_CLAIM = 'The toll rose from $7 in 2019.';
const OTHER_HISTORY_CLAIM = 'The toll rose from $6 in 2019.';

/** One claim that one passage supports. */
function contribution(
  id: string,
  branchId: string,
  source: [id: string, spec: SourceSpec],
  text: string,
  excerpt: string,
  more: Partial<ClaimSpec> = {},
): BatchSpec {
  return {
    id,
    branchId,
    sources: { [source[0]]: source[1] },
    claims: [{ text, quotes: [[source[0], excerpt, 'supports']], ...more }],
  };
}

/** One passage supports one claim and contradicts one other claim. */
const CONFLICT: BatchSpec = {
  id: 'batch_1',
  branchId: 'branch_a',
  sources: { src_forum: FORUM },
  claims: [
    { text: TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT]] },
    { text: LOW_TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']] },
  ],
};

const OTHER_CONFLICT: BatchSpec = {
  id: 'batch_2',
  branchId: 'branch_b',
  sources: { src_news: NEWS },
  claims: [
    { text: HISTORY_CLAIM, quotes: [['src_news', SHORT_EXCERPT]] },
    { text: OTHER_HISTORY_CLAIM, quotes: [['src_news', SHORT_EXCERPT, 'contradicts']] },
  ],
};

describe('claim identity and merge candidates: acceptance 3', () => {
  test('the identity of a claim is its normalized text: case and whitespace do not matter, each other character does', () => {
    expect(normalizeClaimText('  The Golden Gate Bridge\ttoll\nfor a two-axle vehicle is $9.75. ')).toBe(normalizeClaimText(TOLL_CLAIM));
    expect(normalizeClaimText('It costs $8')).not.toBe(normalizeClaimText('It costs $8.'));
    expect(normalizeClaimText('The toll is $9.75.')).not.toBe(normalizeClaimText('The toll is $9,75.'));
  });

  test('exact duplicates merge into one claim that keeps the first text', () => {
    const ledger = step(
      newLedger(),
      TOLL_CONTRIBUTION,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: { src_news: NEWS },
        claims: [{ text: `  the golden gate bridge   toll for a two-axle vehicle\nis $9.75. `, quotes: [['src_news', NEWS_EXCERPT]] }],
      },
    ).ledger;
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.claims[0]).toMatchObject({ id: 'claim-1', text: TOLL_CLAIM, evidenceIds: ['passage-1', 'passage-2'], version: 2 });
    expect(ledger.cards).toHaveLength(1);
  });

  const MEANING_PAIRS: [string, string, string, MeaningDifference][] = [
    ['the date', 'The toll rose from $7 in 2019.', 'The toll rose from $7 in 2020.', 'date'],
    ['the geography', 'The toll is $9.75 nationwide.', 'The toll is $9.75 statewide.', 'geography'],
    ['the nationality', 'Spanish trucks pay $9.75.', 'Chinese trucks pay $9.75.', 'geography'],
    ['the entity', 'The toll on the Golden Gate Bridge is $9.75.', 'The toll on the Bay Bridge is $9.75.', 'entity'],
    ['the entity at the start', "Acme's toll is $9.75.", "Beta's toll is $9.75.", 'entity'],
    ['the denominator', 'About 40% of adults cross monthly.', 'About 40% of households cross monthly.', 'denominator'],
    ['the unit', 'Toll revenue rose 4 percent.', 'Toll revenue rose 4 points.', 'unit'],
    ['the currency', 'It costs $4.2B a year.', 'It costs €4.2B a year.', 'unit'],
    ['the negation', 'The toll is $8.', 'The toll is not $8.', 'negation'],
    ['the value', 'Revenue rose 4%.', 'Revenue rose 5%.', 'value'],
    ['a year that comes before a quarter', 'Toll revenue 2025 Q1 rose 4%.', 'Toll revenue 2026 Q1 rose 4%.', 'date'],
    ['a number with a separator of thousands', 'In 1,500 districts the toll is $9.75.', 'In 1,600 districts the toll is $9.75.', 'value'],
    ['a denominator after a number and of', 'Roughly 40 of adults cross monthly.', 'Roughly 40 of households cross monthly.', 'denominator'],
    ['a denominator of three words', 'The toll is $9.75 per two axle vehicle.', 'The toll is $9.75 per two axle truck.', 'denominator'],
  ];

  test.each(MEANING_PAIRS)('statements that differ in %s stay separate', (_label, left, right, difference) => {
    // The words are almost the same, so the lexical comparison proposes the pair.
    expect(lexicalSimilarity(left, right)).toBeGreaterThanOrEqual(MERGE_CANDIDATE_MIN_SIMILARITY);
    expect(meaningDifferences(left, right)).toEqual([difference]);
    expect(meaningDifferences(right, left)).toEqual([difference]);

    const ledger = commit(
      newLedger(),
      contribution('batch_1', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${left}`]], left, left),
      contribution('batch_2', 'branch_b', ['src_news', [NEWS_URL, `${NEWS_CONTENT} ${right}`]], right, right),
    ).ledger;
    expect(ledger.claims.map((claim) => claim.text)).toEqual([left, right]);
    expect(ledger.cards).toHaveLength(2);
    const candidate = proposeMergeCandidates(ledger.claims)[0];
    expect(candidate).toMatchObject({ claimIds: ['claim-1', 'claim-2'], differences: [difference] });
  });

  test('a date is a year after a date word, a month or a quarter; each other number is a value', () => {
    const dates: [string, string][] = [
      ['Traffic fell 30% in Q1 2025.', 'Traffic fell 30% in Q2 2025.'],
      ['The toll rose between 2018 and 2020.', 'The toll rose between 2018 and 2021.'],
      ['The fee is $1500 in 2019.', 'The fee is $1500 in 2020.'],
      ['In January, Acme raised the toll.', 'In March, Acme raised the toll.'],
      ['Toll revenue reached $120 million in 2024.', 'Toll revenue reached $120 million in 2025.'],
    ];
    for (const [left, right] of dates) expect(meaningDifferences(left, right), left).toEqual(['date']);
    // A number with a separator of thousands is a quantity.
    expect(meaningDifferences('The bridge carried 2000 vehicles a day.', 'The bridge carried 2500 vehicles a day.')).toEqual(['value']);
  });

  test('statements with the same meaning in another form have no difference', () => {
    expect(meaningDifferences('The bridge carried 2,000 vehicles.', 'The bridge carried 2000 vehicles.')).toEqual([]);
    expect(meaningDifferences('The bridge carried 2,000 vehicles.', 'The bridge carried 2,500 vehicles.')).toEqual(['value']);
    expect(meaningDifferences('The U.S. government spent $4 billion.', 'The US government spent $4 billion dollars.')).toEqual([]);
    // A currency word or a currency code after a number is the unit of the number, and the code is no entity.
    expect(meaningDifferences('The toll is $4.', 'The toll is 4 dollars.')).toEqual([]);
    expect(meaningDifferences('The toll is 4 dollars.', 'The toll is 4 USD.')).toEqual([]);
    expect(meaningDifferences('The toll is 4 dollars.', 'The toll is 4 euros.')).toEqual(['unit']);
    expect(meaningDifferences('The toll is 4 dollars.', 'The toll is 5 dollars.')).toEqual(['value']);
    expect(meaningDifferences('It costs 8 per crossing.', 'It costs 8 per vehicle.')).toEqual(['denominator']);
    expect(meaningDifferences('Revenue rose 4% in 2024.', 'Revenue rose 4% in 2024 Q1.')).toEqual(['date']);
    expect(meaningDifferences('Revenue rose 4%.', 'Revenue rose 4 percent.')).toEqual([]);
    expect(meaningDifferences('Revenue rose 4 in 2024.', 'Revenue rose 4 during 2024.')).toEqual([]);
    // A statement in capitals has no entity: almost each word starts with a capital letter.
    expect(meaningDifferences('THE GOLDEN GATE DISTRICT SET THE TOLL.', 'THE BAY AREA AUTHORITY SET THE TOLL.')).toEqual([]);
    expect(meaningDifferences('The Golden Gate District set the toll.', 'The Bay Area Authority set the toll.')).toEqual(['entity']);
  });

  test('a word that ends like a nationality is no place when it starts with a small letter', () => {
    expect(meaningDifferences('The district will publish the toll.', 'The district will post the toll.')).toEqual([]);
    expect(meaningDifferences('Spanish trucks pay $9.75.', 'Chinese trucks pay $9.75.')).toEqual(['geography']);
  });

  test('the lexical similarity is the Dice coefficient of the subject words and numbers', () => {
    expect(lexicalSimilarity('Revenue rose 4% in 2024.', 'Revenue rose 4% in 2024.')).toBe(1);
    expect(lexicalSimilarity('The toll is $9.75.', 'toll $9.75')).toBe(1);
    expect(lexicalSimilarity('Revenue rose 4% in 2024.', 'Revenue grew 4% in 2024.')).toBe(0.75);
    expect(lexicalSimilarity('Revenue rose 4% in 2024.', 'Revenue grew 5% in 2024.')).toBe(0.5);
    expect(lexicalSimilarity('The bridge is long.', 'Potatoes contain potassium.')).toBe(0);
    // Two statements without a subject word: the same text is 1 (case and whitespace do not count), and two other texts are 0.
    expect(lexicalSimilarity('It is.', 'it  is.')).toBe(1);
    expect(lexicalSimilarity('It is.', 'It was.')).toBe(0);
    expect(lexicalSimilarity('It is.', 'They are.')).toBe(0);
  });

  test('the lexical similarity proposes candidates for a semantic check and merges nothing', () => {
    const claims: Pick<ResearchClaim, 'id' | 'text'>[] = [
      { id: 'claim-1', text: 'Revenue rose 4% in 2024.' },
      { id: 'claim-2', text: 'Revenue grew 4% in 2024.' },
      { id: 'claim-3', text: 'Revenue rose 5% in 2024.' },
      { id: 'claim-4', text: 'Potatoes contain potassium.' },
    ];
    // The pair with no meaning difference is plausible as a duplicate. Only a semantic check can settle it.
    expect(proposeMergeCandidates(claims)).toEqual([
      { claimIds: ['claim-1', 'claim-2'], similarity: 0.75, differences: [] },
      { claimIds: ['claim-1', 'claim-3'], similarity: 0.75, differences: ['value'] },
      { claimIds: ['claim-2', 'claim-3'], similarity: 0.5, differences: ['value'] },
    ]);
    expect(claims.map((claim) => claim.text)).toEqual([
      'Revenue rose 4% in 2024.',
      'Revenue grew 4% in 2024.',
      'Revenue rose 5% in 2024.',
      'Potatoes contain potassium.',
    ]);
    // The pair with the highest similarity comes first, whatever the order of the claims.
    const later: Pick<ResearchClaim, 'id' | 'text'>[] = [
      { id: 'claim-1', text: 'Revenue rose 4% in 2024.' },
      { id: 'claim-2', text: 'Revenue grew 4% in 2023.' },
      { id: 'claim-3', text: 'Toll revenue reached $120 million.' },
      { id: 'claim-4', text: 'Toll revenue reached $118 million.' },
    ];
    expect(proposeMergeCandidates(later).map((item) => [item.claimIds, item.similarity])).toEqual([
      [['claim-3', 'claim-4'], 0.8],
      [['claim-1', 'claim-2'], 0.5],
    ]);
  });

  test('a plausible duplicate that is not an exact duplicate stays a separate claim', () => {
    const ledger = commit(
      newLedger(),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], 'Revenue rose 4%.', DISTRICT_EXCERPT),
      contribution('batch_2', 'branch_b', ['src_news', NEWS], 'Revenue grew 4%.', NEWS_EXCERPT),
    ).ledger;
    expect(proposeMergeCandidates(ledger.claims)).toMatchObject([{ claimIds: ['claim-1', 'claim-2'], differences: [] }]);
    expect(ledger.claims).toHaveLength(2);
    expect(ledger.links.map((link) => link.claimId)).toEqual(['claim-1', 'claim-2']);
  });

  test('a pair with little similarity is no candidate', () => {
    // Two shared words are less than half of nine words, and one shared word is a weak sign.
    const weak: Pick<ResearchClaim, 'id' | 'text'>[] = [
      { id: 'claim-1', text: 'Toll bridge gate district.' },
      { id: 'claim-2', text: 'Toll bridge revenue forum member.' },
      { id: 'claim-3', text: 'The toll is high.' },
      { id: 'claim-4', text: 'A toll exists.' },
      { id: 'claim-5', text: 'Potatoes contain potassium.' },
    ];
    expect(proposeMergeCandidates(weak)).toEqual([]);
    expect(proposeMergeCandidates([])).toEqual([]);
  });
});

describe('status, independence and support: the rules of the upstream ledger', () => {
  test.each([
    ['open', 0, 0],
    ['supported', 1, 0],
    ['contested', 2, 1],
    ['refuted', 0, 2],
  ] as const)('%s is the status of a claim with %i supporting and %i contradicting passages', (status, support, contradictions) => {
    expect(claimStatus(support, contradictions)).toBe(status);
  });

  test('the four statuses are the values of the contract', () => {
    expect([...CLAIM_STATUSES].sort()).toEqual(['contested', 'open', 'refuted', 'supported']);
    expect(new Set(CLAIM_STATUSES).size).toBe(4);
  });

  test('a claim with only insufficient evidence is open, and it has a preliminary card', () => {
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_wiki: WIKI },
      claims: [{ text: LOW_TOLL_CLAIM, quotes: [['src_wiki', WIKI_NOTES, 'insufficient']] }],
    }).ledger;
    expect(ledger.claims[0]).toMatchObject({ status: 'open', independentCorroboration: 0, evidenceIds: ['passage-1'] });
    expect(ledger.cards[0]).toMatchObject({ status: 'open', visual: { kind: 'finding' } });
  });

  function corroboration(sources: Record<string, SourceSpec>, quotes: [sourceId: string, excerpt: string][]): number {
    const batch = makeBatch({
      id: 'batch_1',
      branchId: 'branch_a',
      sources,
      claims: [{ text: TOLL_CLAIM, quotes: quotes.map(([sourceId, excerpt]) => [sourceId, excerpt, 'supports' as const]) }],
    });
    const appended = appendBatch(newLedger(), batch);
    if (!appended.success) throw new Error(appended.error.message);
    return consolidate(appended.ledger).ledger.claims[0]?.independentCorroboration ?? -1;
  }

  test('the same excerpt of more than 40 characters counts once on all hosts', () => {
    expect(COPIED_EXCERPT.length).toBeGreaterThan(40);
    expect(corroboration({ src_district: DISTRICT, src_forum: FORUM }, [['src_district', COPIED_EXCERPT], ['src_forum', `  ${COPIED_EXCERPT} `]])).toBe(1);
  });

  test('the same excerpt of at most 40 characters counts once for each host', () => {
    expect(DISTRICT_EXCERPT).toHaveLength(40);
    expect(corroboration({ src_district: DISTRICT, src_forum: FORUM }, [['src_district', DISTRICT_EXCERPT], ['src_forum', DISTRICT_EXCERPT]])).toBe(2);
    expect(corroboration({ src_news: NEWS, src_forum: FORUM }, [['src_news', SHORT_EXCERPT], ['src_forum', SHORT_EXCERPT]])).toBe(2);
    // Two short excerpts of one host are one source.
    expect(corroboration({ src_forum: FORUM }, [['src_forum', SHORT_EXCERPT], ['src_forum', 'Another member disagrees.']])).toBe(1);
  });

  test('two different excerpts count once each', () => {
    expect(corroboration({ src_district: DISTRICT, src_news: NEWS }, [['src_district', DISTRICT_EXCERPT], ['src_news', NEWS_EXCERPT]])).toBe(2);
    expect(corroboration({ src_forum: FORUM }, [['src_forum', COPIED_EXCERPT], ['src_forum', FORUM_EXCERPT]])).toBe(2);
    expect(corroboration({ src_forum: FORUM }, [['src_forum', FORUM_EXCERPT], ['src_forum', SHORT_EXCERPT]])).toBe(2);
  });

  test('the independence key of a passage changes at 40 characters, and it ignores case, whitespace and `www.`', () => {
    const forty = 'a'.repeat(40);
    const fortyOne = 'a'.repeat(41);
    expect(independenceKey({ canonicalUrl: 'https://www.example.org/a?x=1' }, forty)).toBe('host:example.org');
    expect(independenceKey({ canonicalUrl: 'https://www.example.org/a?x=1' }, fortyOne)).toBe(`excerpt:${fortyOne}`);
    expect(independenceKey({ canonicalUrl: 'https://www.EXAMPLE.org:443/a' }, `  ${forty}  `)).toBe('host:example.org');
    const copied = 'The toll for a two-axle vehicle is $9.75.';
    expect(independenceKey({ canonicalUrl: 'https://a.org/1' }, ` ${copied}`)).toBe(
      independenceKey({ canonicalUrl: 'https://b.org/2' }, copied.toLowerCase()),
    );
    // A source that states an independence group belongs to that group on each host.
    expect(independenceKey({ canonicalUrl: 'https://a.org/1', independenceGroup: 'district' }, forty)).toBe('group:district');
    expect(independenceKey({ canonicalUrl: 'https://b.org/2', independenceGroup: 'district' }, fortyOne)).toBe('group:district');
    expect(independentCorroboration([], new Map())).toBe(0);
  });

  function level(tiers: readonly (SourceTier | undefined)[], contradictions = 0, publishedAt?: string): SupportLevel {
    const sources = tiers.map((_, index) => ({
      ...capture(`src_${index}`, DISTRICT).snapshot,
      canonicalUrl: `https://host${index}.org/a`,
      publishedAt,
    }));
    const passages = tiers.map((_, index) => ({
      id: `passage-${index + 1}`,
      sourceId: `src_${index}`,
      text: `The excerpt number ${index} of the supporting evidence of the claim.`,
    }));
    const evidence = indexEvidence(sources, passages);
    const supportLinks = tiers.map((tier, index) => ({ passageId: `passage-${index + 1}`, sourceTier: tier }));
    const contradictionLinks = Array.from({ length: contradictions }, (_, index) => ({
      passageId: `passage-${index + 1}`,
      sourceTier: 'secondary' as const,
    }));
    return evidentiarySupport(supportLinks, contradictionLinks, evidence, AT);
  }

  test.each([
    ['no support', [], 0, undefined, 'low'],
    ['a contradiction', ['secondary'], 1, undefined, 'low'],
    ['one source', ['secondary'], 0, undefined, 'medium'],
    ['one source without a tier', [undefined], 0, undefined, 'medium'],
    ['two independent sources', ['secondary', 'secondary'], 0, undefined, 'high'],
    ['two independent sources of different tiers', ['primary', 'secondary'], 0, undefined, 'high'],
    ['two independent sources, one of low tier', ['unreliable', 'primary'], 0, undefined, 'high'],
    ['two forum sources', ['forum', 'forum'], 0, undefined, 'low'],
    ['two blog sources', ['blog', 'blog'], 0, undefined, 'medium'],
    ['one source that is 5 years old', ['secondary'], 0, '2021-11-28T04:00:00.000Z', 'medium'],
    // 5 years of 365.25 days before the reference time is 2021-11-27T22:00:00Z. More than 5 years is stale.
    ['one source that is exactly 5 years old', ['secondary'], 0, '2021-11-27T22:00:00.000Z', 'medium'],
    ['one source that is 5 years and one second old', ['secondary'], 0, '2021-11-27T21:59:59.000Z', 'low'],
    ['one source that is 5 years and 6 months old', ['secondary'], 0, '2021-05-28T04:00:00.000Z', 'low'],
    ['two sources that are 5 years and 6 months old', ['secondary', 'secondary'], 0, '2021-05-28T04:00:00.000Z', 'medium'],
    ['one source that is more than 5 years old', ['secondary'], 0, '2019-11-28T04:00:00.000Z', 'low'],
    ['two sources, the newest 5 years old', ['secondary', 'secondary'], 0, '2021-11-28T04:00:00.000Z', 'high'],
    ['two sources, the newest more than 5 years old', ['secondary', 'secondary'], 0, '2020-01-01T00:00:00.000Z', 'medium'],
    ['two blog sources that are more than 5 years old', ['blog', 'blog'], 0, '2019-11-28T04:00:00.000Z', 'low'],
    ['one source with a date that is not valid', ['secondary'], 0, 'yesterday', 'medium'],
  ] as const)('%s gives %s', (_label, tiers, contradictions, publishedAt, expected) => {
    expect(level(tiers, contradictions, publishedAt)).toBe(expected);
  });

  test('the best source tier is the most authoritative tier', () => {
    expect(bestSourceTier(['forum', 'primary', 'blog'])).toBe('primary');
    expect(bestSourceTier(['unreliable', 'forum'])).toBe('forum');
    expect(DEFAULT_SOURCE_TIER).toBe('secondary');
  });
});

/** The justification of a group of which no relation has a verdict. `parts` states each passage of the group. */
function noVerdict(parts: readonly string[]): string {
  return `${parts.join(' ')} No verdict states these relations. The claims stay apart: the ledger computes no average.`;
}

describe('contradictions: acceptance 4', () => {
  test('incompatible claims get one contradiction group, and the ledger does not average them', () => {
    const ledger = commit(newLedger(), CONFLICT).ledger;
    expect(ledger.claims.map((claim) => [claim.text, claim.status])).toEqual([
      [TOLL_CLAIM, 'supported'],
      [LOW_TOLL_CLAIM, 'refuted'],
    ]);
    expect(ledger.contradictionGroups).toEqual([
      {
        id: 'contradiction-1',
        claimIds: ['claim-1', 'claim-2'],
        passageIds: ['passage-1'],
        members: [
          { claimId: 'claim-1', supportingPassageIds: ['passage-1'], contradictingPassageIds: [] },
          { claimId: 'claim-2', supportingPassageIds: [], contradictingPassageIds: ['passage-1'] },
        ],
        justification: noVerdict([`S1 supports "${TOLL_CLAIM}" and contradicts "${LOW_TOLL_CLAIM}".`]),
      },
    ]);
    expect(ledger.claims.map((claim) => claim.contradictionGroupIds)).toEqual([['contradiction-1'], ['contradiction-1']]);
    // Each claim keeps its text: no claim states a compromise. The refuted claim has no card.
    expect(ledger.cards.map((card) => card.claimIds)).toEqual([['claim-1']]);
  });

  test('a claim with support and contradiction is contested, and its card is an uncertainty', () => {
    const ledger = step(newLedger(), CONFLICT, contribution('batch_2', 'branch_b', ['src_wiki', WIKI], LOW_TOLL_CLAIM, WIKI_EIGHT)).ledger;
    expect(ledger.claims[1]).toMatchObject({ status: 'contested', evidenceIds: ['passage-1', 'passage-2'], version: 2 });
    // The wiki passage supports one claim only. It is evidence for one side, and it makes no claims incompatible.
    expect(ledger.contradictionGroups).toEqual([
      {
        id: 'contradiction-1',
        claimIds: ['claim-1', 'claim-2'],
        passageIds: ['passage-1'],
        members: [
          { claimId: 'claim-1', supportingPassageIds: ['passage-1'], contradictingPassageIds: [] },
          { claimId: 'claim-2', supportingPassageIds: [], contradictingPassageIds: ['passage-1'] },
        ],
        justification: noVerdict([`S1 supports "${TOLL_CLAIM}" and contradicts "${LOW_TOLL_CLAIM}".`]),
      },
    ]);
    expect(ledger.cards.find((card) => card.id === 'finding-2')).toMatchObject({ status: 'contested', visual: { kind: 'uncertainty' }, version: 1 });
  });

  test('two conflicts that share a claim form one group', () => {
    const ledger = commit(
      newLedger(),
      CONFLICT,
      {
        id: 'batch_2',
        branchId: 'branch_b',
        sources: { src_wiki: WIKI },
        claims: [
          { text: LOW_TOLL_CLAIM, quotes: [['src_wiki', WIKI_EIGHT_NOT_SIX]] },
          { text: 'The Golden Gate Bridge toll for a two-axle vehicle is $6.', quotes: [['src_wiki', WIKI_EIGHT_NOT_SIX, 'contradicts']] },
        ],
      },
    ).ledger;
    expect(ledger.contradictionGroups).toEqual([
      {
        id: 'contradiction-1',
        claimIds: ['claim-1', 'claim-2', 'claim-3'],
        passageIds: ['passage-1', 'passage-2'],
        members: [
          { claimId: 'claim-1', supportingPassageIds: ['passage-1'], contradictingPassageIds: [] },
          { claimId: 'claim-2', supportingPassageIds: ['passage-2'], contradictingPassageIds: ['passage-1'] },
          { claimId: 'claim-3', supportingPassageIds: [], contradictingPassageIds: ['passage-2'] },
        ],
        justification: noVerdict([
          `S1 supports "${TOLL_CLAIM}" and contradicts "${LOW_TOLL_CLAIM}".`,
          `S2 supports "${LOW_TOLL_CLAIM}" and contradicts "The Golden Gate Bridge toll for a two-axle vehicle is $6.".`,
        ]),
      },
    ]);
  });

  test('two conflicts that share no claim are two groups in the order of their claims', () => {
    const ledger = commit(newLedger(), CONFLICT, OTHER_CONFLICT).ledger;
    expect(ledger.contradictionGroups.map((group) => [group.id, group.claimIds, group.passageIds])).toEqual([
      ['contradiction-1', ['claim-1', 'claim-2'], ['passage-1']],
      ['contradiction-2', ['claim-3', 'claim-4'], ['passage-2']],
    ]);
    expect(ledger.claims.map((claim) => claim.contradictionGroupIds)).toEqual([
      ['contradiction-1'],
      ['contradiction-1'],
      ['contradiction-2'],
      ['contradiction-2'],
    ]);
  });

  test('a group does not change while no batch adds to it, and one new passage can join two groups', () => {
    const first = commit(newLedger(), CONFLICT, OTHER_CONFLICT);
    const quiet = commit(first.ledger, { id: 'batch_3', branchId: 'branch_c', sources: { src_gate: GATE }, claims: [] });
    expect(quiet.changed).toBe(false);
    expect(quiet.ledger.contradictionGroups).toBe(first.ledger.contradictionGroups);

    // The gate passage supports the first claim and contradicts the fourth claim.
    const joined = commit(
      quiet.ledger,
      {
        id: 'batch_4',
        branchId: 'branch_d',
        sources: { src_gate: GATE },
        claims: [
          { text: TOLL_CLAIM, quotes: [['src_gate', GATE_HISTORY]] },
          { text: OTHER_HISTORY_CLAIM, quotes: [['src_gate', GATE_HISTORY, 'contradicts']] },
        ],
      },
    );
    expect(joined.changed).toBe(true);
    // The group that joins two groups keeps the higher identifier. The identifier of the other group names no group again.
    expect(joined.ledger.contradictionGroups.map((group) => [group.id, group.claimIds, group.passageIds])).toEqual([
      ['contradiction-2', ['claim-1', 'claim-2', 'claim-3', 'claim-4'], ['passage-1', 'passage-2', 'passage-3']],
    ]);
    expect(joined.ledger.claims.map((claim) => claim.contradictionGroupIds)).toEqual([
      ['contradiction-2'],
      ['contradiction-2'],
      ['contradiction-2'],
      ['contradiction-2'],
    ]);

    // A new conflict gets the next number above each number that a group had. It gets neither 1 nor 2.
    const later = commit(
      joined.ledger,
      {
        id: 'batch_5',
        branchId: 'branch_e',
        sources: { src_gate: GATE },
        claims: [
          { text: 'A newspaper wrote about the toll.', quotes: [['src_gate', 'the newspaper wrote']] },
          { text: 'No newspaper wrote about the toll.', quotes: [['src_gate', 'the newspaper wrote', 'contradicts']] },
        ],
      },
    );
    expect(later.ledger.contradictionGroups.map((group) => [group.id, group.claimIds])).toEqual([
      ['contradiction-2', ['claim-1', 'claim-2', 'claim-3', 'claim-4']],
      ['contradiction-3', ['claim-5', 'claim-6']],
    ]);
    expect(later.ledger.contradictionGroups[0]).toEqual(joined.ledger.contradictionGroups[0]);
  });

  test('a group keeps its identifier when a later conflict has lower claim numbers, and its claims keep their version', () => {
    const notes = 'Note one gives 1. Note two gives 2. Note three gives 3, not 4. Note four gives 4. Note five gives 5. Note six gives 6, not 7.';
    const NOTES: SourceSpec = ['https://example.org/notes', notes, { title: 'Notes of a reader' }];
    const COPY: SourceSpec = ['https://example.com/notes', notes, { title: 'The same notes on another host' }];
    // The first batch makes two conflicts: {claim-1, claim-2} and {claim-5, claim-6}.
    const first = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_notes: NOTES },
      claims: [
        { text: 'Figure one is 1.', quotes: [['src_notes', 'Note one gives 1.']] },
        { text: 'Figure one is 9.', quotes: [['src_notes', 'Note one gives 1.', 'contradicts']] },
        { text: 'Figure three is 3.', quotes: [['src_notes', 'Note three gives 3, not 4.']] },
        { text: 'Figure four is 4.', quotes: [['src_notes', 'Note four gives 4.']] },
        { text: 'Figure five is 5.', quotes: [['src_notes', 'Note five gives 5.']] },
        { text: 'Figure five is 9.', quotes: [['src_notes', 'Note five gives 5.', 'contradicts']] },
      ],
    });
    expect(first.ledger.contradictionGroups.map((group) => [group.id, group.claimIds])).toEqual([
      ['contradiction-1', ['claim-1', 'claim-2']],
      ['contradiction-2', ['claim-5', 'claim-6']],
    ]);

    // The second batch makes a conflict between claim-3 and claim-4. Their numbers are between the numbers of the two groups.
    const second = commit(first.ledger, {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_copy: COPY },
      claims: [
        { text: 'Figure three is 3.', quotes: [['src_copy', 'Note three gives 3, not 4.']] },
        { text: 'Figure four is 4.', quotes: [['src_copy', 'Note three gives 3, not 4.', 'contradicts']] },
      ],
    });
    expect(second.changed).toBe(true);
    expect(second.ledger.contradictionGroups.map((group) => [group.id, group.claimIds, group.passageIds])).toEqual([
      ['contradiction-1', ['claim-1', 'claim-2'], ['passage-1']],
      ['contradiction-2', ['claim-5', 'claim-6'], ['passage-4']],
      ['contradiction-3', ['claim-3', 'claim-4'], ['passage-5']],
    ]);
    expect(second.ledger.claims.map((claim) => claim.contradictionGroupIds)).toEqual([
      ['contradiction-1'],
      ['contradiction-1'],
      ['contradiction-3'],
      ['contradiction-3'],
      ['contradiction-2'],
      ['contradiction-2'],
    ]);
    // The two groups that did not grow have the content that they had: the identifier of each names the same claims.
    const [keptOne, keptTwo] = second.ledger.contradictionGroups;
    expect([keptOne, keptTwo]).toEqual([...first.ledger.contradictionGroups]);
    // Only claim-3 and claim-4 get a new version. The other four claims are the same objects.
    expect(second.ledger.claims.map((claim) => claim.version)).toEqual([1, 1, 2, 2, 1, 1]);
    expect([0, 1, 4, 5].map((index) => second.ledger.claims[index] === first.ledger.claims[index])).toEqual([true, true, true, true]);
  });

  test('a passage that supports and contradicts the same claim makes the claim contested and no group', () => {
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_forum: FORUM },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT]] },
        { text: TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']] },
      ],
    }).ledger;
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.claims[0]).toMatchObject({ status: 'contested', contradictionGroupIds: [] });
    expect(ledger.contradictionGroups).toEqual([]);
  });

  test('insufficient evidence makes no contradiction, also on a passage that supports another claim', () => {
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_forum: FORUM, src_wiki: WIKI },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT]] },
        { text: LOW_TOLL_CLAIM, quotes: [['src_wiki', WIKI_NOTES, 'insufficient'], ['src_forum', FORUM_EXCERPT, 'insufficient']] },
      ],
    }).ledger;
    expect(ledger.claims.map((claim) => claim.status)).toEqual(['supported', 'open']);
    expect(ledger.contradictionGroups).toEqual([]);
    expect(ledger.claims.map((claim) => claim.contradictionGroupIds)).toEqual([[], []]);
  });

  test('the claims and the passages of a group are in the order of their numbers, also above nine', () => {
    const notes = Array.from({ length: 12 }, (_, index) => `Note ${index + 1} gives the figure ${index + 1}.`);
    const quotes = (relation: Relation): ClaimSpec['quotes'] => notes.map((note) => ['src_forum', note, relation]);
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_forum: [FORUM_URL, notes.join(' ')] },
      claims: Array.from({ length: 11 }, (_, index) => ({ text: `Figure ${index + 1} is the toll.`, quotes: quotes(index === 10 ? 'contradicts' : 'supports') })),
    }).ledger;
    expect(ledger.passages).toHaveLength(12);
    expect(ledger.contradictionGroups).toHaveLength(1);
    const group = ledger.contradictionGroups[0]!;
    expect(group.claimIds).toEqual(Array.from({ length: 11 }, (_, index) => `claim-${index + 1}`));
    expect(group.passageIds).toEqual(Array.from({ length: 12 }, (_, index) => `passage-${index + 1}`));
    expect(group.members.map((member) => member.claimId)).toEqual(group.claimIds);
  });

  test('the order of the passages in a batch does not change the order of the groups or of their passages', () => {
    const batch = makeBatch({
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_forum: FORUM },
      claims: [
        { text: TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT]] },
        { text: LOW_TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']] },
        { text: HISTORY_CLAIM, quotes: [['src_forum', SHORT_EXCERPT]] },
        { text: OTHER_HISTORY_CLAIM, quotes: [['src_forum', SHORT_EXCERPT, 'contradicts']] },
      ],
    });
    // The passage of the second conflict is the first passage of the batch.
    batch.passages = [batch.passages[2]!, batch.passages[0]!, batch.passages[1]!, batch.passages[3]!];
    const appended = appendBatch(newLedger(), batch);
    if (!appended.success) throw new Error(appended.error.message);
    const ledger = consolidate(appended.ledger).ledger;
    expect(ledger.passages.map((passage) => [passage.id, passage.text])).toEqual([
      ['passage-1', SHORT_EXCERPT],
      ['passage-2', FORUM_EXCERPT],
    ]);
    expect(ledger.contradictionGroups.map((group) => [group.id, group.claimIds, group.passageIds])).toEqual([
      ['contradiction-1', ['claim-1', 'claim-2'], ['passage-2']],
      ['contradiction-2', ['claim-3', 'claim-4'], ['passage-1']],
    ]);
  });

  test('the unresolved list names the conflict, and the coverage of its question is partial', () => {
    const planned = setPlan(newLedger(), planOf(Q_TOLL));
    expect(planned.success).toBe(true);
    if (!planned.success) return;
    const conflict: BatchSpec = { ...CONFLICT, claims: CONFLICT.claims.map((claim) => ({ ...claim, questions: ['q_toll'] })) };
    const ledger = commit(planned.ledger, conflict).ledger;
    expect(ledger.coverage).toEqual([{ requiredQuestionId: 'q_toll', state: 'partial', claimIds: ['claim-1', 'claim-2'] }]);
    expect(ledger.unresolved).toEqual([
      {
        questionId: 'q_toll',
        description: 'A finding that answers this required question is contested or refuted, so its answer is not sure: "What is the toll?"',
        importance: 3,
      },
      {
        claimIds: ['claim-1', 'claim-2'],
        description: `The evidence disagrees between 2 findings, and the research did not settle which is correct: "${TOLL_CLAIM}" and "${LOW_TOLL_CLAIM}"`,
        importance: 3,
      },
    ]);
  });

  test('the state of a required question follows the rule of the upstream ledger: contradicted, then answered, then open', () => {
    const bare = (id: string, status: ClaimStatus, requiredQuestionIds: string[]): ResearchClaim => ({
      id,
      runId: RUN,
      version: 1,
      text: `Text of ${id}`,
      kind: 'fact',
      status,
      requiredQuestionIds,
      branchIds: [],
      evidenceIds: [],
      independentCorroboration: 0,
      contradictionGroupIds: [],
    });
    const cases: [string, ClaimStatus[], CoverageState][] = [
      ['no claim', [], 'missing'],
      ['an open claim', ['open'], 'missing'],
      ['a supported claim', ['supported'], 'covered'],
      ['a supported claim and an open claim', ['supported', 'open'], 'covered'],
      ['a contested claim', ['contested'], 'partial'],
      ['a refuted claim', ['refuted'], 'partial'],
      ['a supported claim and a refuted claim', ['supported', 'refuted'], 'partial'],
    ];
    for (const [label, statuses, state] of cases) {
      const claims = statuses.map((status, index) => bare(`claim-${index + 1}`, status, ['q_toll']));
      expect(assessCoverage(claims, planOf(Q_TOLL)), label).toEqual([{ requiredQuestionId: 'q_toll', state, claimIds: claims.map((claim) => claim.id) }]);
    }
    // A claim that answers another question does not count. A ledger without a plan has no coverage.
    expect(assessCoverage([bare('claim-1', 'supported', ['q_other'])], planOf(Q_TOLL))).toEqual([{ requiredQuestionId: 'q_toll', state: 'missing', claimIds: [] }]);
    expect(assessCoverage([], undefined)).toEqual([]);
  });

  test('the unresolved list names each question without coverage, in the order of the plan', () => {
    const planned = setPlan(newLedger(), planOf(Q_TOLL, Q_REVENUE, ['q_history', 'How did the toll change?', 2]));
    expect(planned.success).toBe(true);
    if (!planned.success) return;
    const ledger = commit(planned.ledger, TOLL_CONTRIBUTION).ledger;
    expect(ledger.coverage.map((entry) => [entry.requiredQuestionId, entry.state])).toEqual([
      ['q_toll', 'covered'],
      ['q_revenue', 'missing'],
      ['q_history', 'missing'],
    ]);
    expect(ledger.unresolved).toEqual([
      { questionId: 'q_revenue', description: 'No supported finding answers this required question: "How much revenue does the toll collect?"', importance: 1 },
      { questionId: 'q_history', description: 'No supported finding answers this required question: "How did the toll change?"', importance: 2 },
    ]);
  });
});

describe('provenance: acceptance 5', () => {
  const JUDGMENT: ClaimJudgment = { providerId: 'decision', modelId: 'jev-1', score: 0.93, reason: 'The passage states the toll.' };

  const MERGED = step(
    newLedger(),
    {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT },
      claims: [
        {
          text: TOLL_CLAIM,
          kind: 'fact',
          questions: ['q_toll'],
          qualifiers: ['two-axle'],
          asOf: '2026',
          quotes: [['src_district', DISTRICT_EXCERPT, 'supports', 'primary']],
          judgment: JUDGMENT,
        },
      ],
    },
    {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_news: NEWS },
      claims: [{ text: TOLL_CLAIM, kind: 'estimate', questions: ['q_history'], qualifiers: ['two-axle', '2026'], quotes: [['src_news', NEWS_EXCERPT, 'contradicts']] }],
    },
    {
      id: 'batch_3',
      branchId: 'branch_c',
      sources: { src_forum: FORUM },
      claims: [{ text: TOLL_CLAIM, kind: 'hypothesis', quotes: [['src_forum', FORUM_EXCERPT]] }],
    },
  );

  test('a merged claim keeps each evidence link with its relation, its tier, its judgment and the claims that stated it', () => {
    expect(MERGED.ledger.claims).toHaveLength(1);
    expect(MERGED.ledger.claims[0]).toMatchObject({
      id: 'claim-1',
      version: 3,
      kind: 'hypothesis',
      status: 'contested',
      requiredQuestionIds: ['q_toll', 'q_history'],
      branchIds: ['branch_a', 'branch_b', 'branch_c'],
      qualifiers: ['two-axle', '2026'],
      asOf: '2026',
      evidenceIds: ['passage-1', 'passage-2', 'passage-3'],
      independentCorroboration: 2,
    });
    expect(MERGED.ledger.links).toEqual([
      { claimId: 'claim-1', passageId: 'passage-1', relation: 'supports', sourceTier: 'primary', judgment: JUDGMENT, candidateIds: ['candidate-1'] },
      { claimId: 'claim-1', passageId: 'passage-2', relation: 'contradicts', candidateIds: ['candidate-2'] },
      { claimId: 'claim-1', passageId: 'passage-3', relation: 'supports', candidateIds: ['candidate-3'] },
    ]);
  });

  test('a link names each candidate claim that stated it, also when the new candidate changes no claim', () => {
    const stated = (id: string, asOf: string): BatchSpec => ({
      id,
      branchId: 'branch_a',
      sources: { src_district: DISTRICT },
      claims: [{ text: TOLL_CLAIM, asOf, quotes: [['src_district', DISTRICT_EXCERPT]] }],
    });
    const first = commit(newLedger(), stated('batch_1', '2024'));
    // The same branch states the claim again with another date. The claim keeps its first date, so the claim does not change.
    const second = commit(first.ledger, stated('batch_2', '2025'));
    expect(second.changed).toBe(true);
    expect(second.events).toEqual([]);
    expect(second.ledger.claims).toBe(first.ledger.claims);
    expect(second.ledger.claims[0]).toMatchObject({ version: 1, asOf: '2024' });
    expect(second.ledger.candidates.map((candidate) => [candidate.id, candidate.asOf])).toEqual([
      ['candidate-1', '2024'],
      ['candidate-2', '2025'],
    ]);
    // The link changes alone: it names the two candidate claims, and no card event comes with it.
    expect(second.ledger.links).toEqual([
      { claimId: 'claim-1', passageId: 'passage-1', relation: 'supports', candidateIds: ['candidate-1', 'candidate-2'] },
    ]);
    expect(second.ledger.links).not.toBe(first.ledger.links);
    expect(second.ledger.cards).toBe(first.ledger.cards);
  });

  test('each link resolves to a captured passage, to the source that captured it and to the raw candidate claims', () => {
    const { ledger } = MERGED;
    const contents: Record<string, string> = { src_district: DISTRICT_CONTENT, src_news: NEWS_CONTENT, src_forum: FORUM_CONTENT };
    expect(ledger.links).toHaveLength(3);
    for (const link of ledger.links) {
      const passage = ledger.passages.find((item) => item.id === link.passageId);
      const source = ledger.sources.find((item) => item.id === passage?.sourceId);
      expect(source, link.passageId).toBeDefined();
      expect(excerptOccurs(passage?.text ?? '', contents[source?.id ?? ''] ?? ''), link.passageId).toBe(true);
      // A link of the ledger names the candidate claims that stated it.
      const statedBy = link.candidateIds ?? [];
      expect(statedBy.length).toBeGreaterThan(0);
      for (const candidateId of statedBy) {
        const candidate = ledger.candidates.find((item) => item.id === candidateId);
        expect(candidate, candidateId).toBeDefined();
        expect(candidate?.evidence.some((item) => item.passageId === link.passageId && item.relation === link.relation)).toBe(true);
      }
    }
  });

  test('the frozen dossier keeps each link and each part of the provenance of the merged claim', () => {
    const frozen = freezeDossier(MERGED.ledger, { frozenAt: '2026-11-28T04:10:00.000Z', stopReason: 'sufficient' });
    expect(frozen.success).toBe(true);
    if (!frozen.success) return;
    expect(frozen.dossier.claims).toEqual(MERGED.ledger.claims);
    expect(frozen.dossier.links).toEqual(MERGED.ledger.links);
    expect(frozen.dossier.passages).toEqual(MERGED.ledger.passages);
    expect(frozen.dossier.sources).toEqual(MERGED.ledger.sources);
    expect(frozen.dossier.links.flatMap((link) => link.candidateIds)).toEqual(['candidate-1', 'candidate-2', 'candidate-3']);
  });

  test('the supporting passages of a claim are each once in the order of the passages, with their source', () => {
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_district: DISTRICT, src_gate: GATE, src_forum: FORUM, src_news: NEWS },
      claims: [
        {
          text: TOLL_CLAIM,
          quotes: [
            ['src_district', DISTRICT_EXCERPT],
            ['src_gate', GATE_TOLL],
            ['src_forum', FORUM_EXCERPT, 'contradicts'],
            ['src_news', NEWS_EXCERPT],
          ],
        },
      ],
    }).ledger;
    expect(ledger.passages.map((passage) => passage.id)).toEqual(['passage-1', 'passage-2', 'passage-3', 'passage-4']);
    const supporting = supportingPassagesForClaims(['claim-1'], ledger.links, ledger.passages, ledger.sources);
    // The second passage has the same text as the first after trim and lower case: it is the same excerpt.
    expect(supporting.map((item) => [item.passage.id, item.source.id])).toEqual([
      ['passage-1', 'src_district'],
      ['passage-4', 'src_news'],
    ]);
    expect(supportingPassagesForClaims(['claim-2'], ledger.links, ledger.passages, ledger.sources)).toEqual([]);
  });
});

const FROZEN_AT = '2026-11-28T04:10:00.000Z';
const Q_HISTORY: [string, string, number] = ['q_history', 'How did the toll change?', 2];
const UNLINKED_CLAIM = 'The district published the revenue.';

/** Weights for the four factors: novelty, materiality, diversity and support. */
function weights(novelty: number, materiality: number, diversity: number, support: number): Readonly<Record<RankingFactor, number>> {
  return { novelty, materiality, diversity, support };
}

/** Rank options that rank by one factor only. */
function only(factor: RankingFactor): Partial<CardRankingOptions> {
  return { weights: { ...weights(0, 0, 0, 0), [factor]: 1 }, cardLimit: 10 };
}

function ranks(ledger: EvidenceLedger): string[] {
  return ledger.rankings.map((item) => item.claimId);
}

function fullyFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(fullyFrozen);
}

describe('finding cards: acceptance 7', () => {
  test('materiality ranks the claim that answers the most important required question first', () => {
    const ledger = commit(
      newLedger({ plan: planOf(Q_TOLL, Q_HISTORY, Q_REVENUE), ranking: only('materiality') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT, { questions: ['q_toll'] }),
      contribution('batch_2', 'branch_b', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT, { questions: ['q_history'] }),
      contribution('batch_3', 'branch_c', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT, { questions: ['q_revenue'] }),
      contribution('batch_4', 'branch_d', ['src_district', DISTRICT], UNLINKED_CLAIM, REVENUE_EXCERPT),
      contribution('batch_5', 'branch_e', ['src_news', NEWS], 'The district published both reports.', SHORT_EXCERPT, {
        questions: ['q_revenue', 'q_toll'],
      }),
    ).ledger;
    // The importance is 3 for the toll, 2 for the history and 1 for the revenue. A claim without a question has 0.5.
    // A claim with two questions has the importance of its most important question.
    expect(ledger.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
      ['claim-1', 1, 1],
      ['claim-5', 2, 1],
      ['claim-2', 3, 2 / 3],
      ['claim-4', 4, 0.5],
      ['claim-3', 5, 1 / 3],
    ]);
    expect(ledger.cards.map((card) => [card.id, card.rank])).toEqual([
      ['finding-1', 1],
      ['finding-5', 2],
      ['finding-2', 3],
      ['finding-4', 4],
      ['finding-3', 5],
    ]);
  });

  test('support ranks the claim with the strongest evidence first, and a refuted claim has no card', () => {
    const ledger = commit(
      newLedger({ ranking: only('support') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT),
      contribution('batch_2', 'branch_b', ['src_news', NEWS], TOLL_CLAIM, NEWS_EXCERPT),
      contribution('batch_3', 'branch_c', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT),
      {
        id: 'batch_4',
        branchId: 'branch_d',
        sources: { src_wiki: WIKI, src_forum: FORUM, src_news: NEWS },
        claims: [
          { text: LOW_TOLL_CLAIM, quotes: [['src_wiki', WIKI_EIGHT], ['src_forum', FORUM_EXCERPT, 'contradicts']] },
          { text: 'The toll applies at all times.', quotes: [['src_wiki', WIKI_NOTES, 'insufficient']] },
          { text: OTHER_HISTORY_CLAIM, quotes: [['src_news', SHORT_EXCERPT, 'contradicts']] },
        ],
      },
    ).ledger;
    // Two independent sources give high support, one source gives medium support, and a conflict or no evidence gives low support.
    expect(ledger.rankings.map((item) => [item.claimId, item.rank, item.support])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 2, 0.6],
      ['claim-3', 3, 0.2],
      ['claim-4', 4, 0.2],
    ]);
    expect(ledger.claims.map((claim) => claim.status)).toEqual(['supported', 'supported', 'contested', 'open', 'refuted']);
    expect(ledger.cards.map((card) => card.status)).toEqual(['supported', 'supported', 'contested', 'open']);
  });

  test('novelty ranks a claim that repeats a question of a ranked claim after a claim with a new question', () => {
    const ledger = commit(
      newLedger({ plan: planOf(Q_TOLL, Q_REVENUE), ranking: only('novelty') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT, { questions: ['q_toll'] }),
      contribution('batch_2', 'branch_b', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT, { questions: ['q_revenue'] }),
      contribution('batch_3', 'branch_c', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT, { questions: ['q_toll'] }),
      contribution('batch_4', 'branch_d', ['src_district', DISTRICT], UNLINKED_CLAIM, REVENUE_EXCERPT),
    ).ledger;
    expect(ledger.rankings.map((item) => [item.claimId, item.rank, item.novelty])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 2, 1],
      ['claim-3', 3, 0.5],
      ['claim-4', 4, 0.5],
    ]);
  });

  test('novelty counts each ranked claim once, also when a claim shares two questions with it', () => {
    const ledger = commit(
      newLedger({ plan: planOf(Q_TOLL, Q_REVENUE), ranking: only('novelty') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT, { questions: ['q_toll', 'q_revenue'] }),
      contribution('batch_2', 'branch_b', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT, { questions: ['q_toll', 'q_revenue'] }),
      contribution('batch_3', 'branch_c', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT, { questions: ['q_revenue'] }),
    ).ledger;
    // The revenue claim shares two questions with the toll claim, and that counts as one repeated question.
    // The history claim repeats one question with each claim before it.
    expect(ledger.rankings.map((item) => [item.claimId, item.novelty])).toEqual([
      ['claim-1', 1],
      ['claim-2', 0.5],
      ['claim-3', 1 / 3],
    ]);
  });

  test('diversity is 1 for a claim without subject words, and two such claims share no word', () => {
    const ledger = commit(
      newLedger({ ranking: only('diversity') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], 'It is.', REVENUE_EXCERPT),
      contribution('batch_2', 'branch_b', ['src_news', NEWS], 'They are.', SHORT_EXCERPT),
    ).ledger;
    expect(ledger.claims).toHaveLength(2);
    expect(ledger.rankings.map((item) => [item.claimId, item.diversity, item.score])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 1, 1],
    ]);
    expect(diceCoefficient(new Set(), new Set())).toBe(0);
  });

  test('diversity ranks a claim that repeats the words of a ranked claim after a claim with other words', () => {
    const repeated = 'toll $9.75';
    const ledger = commit(
      newLedger({ ranking: only('diversity') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], 'The toll is $9.75.', DISTRICT_EXCERPT),
      contribution('batch_2', 'branch_b', ['src_wiki', WIKI], 'Potatoes contain potassium.', WIKI_NOTES),
      // The words are the same as those of the first claim, but the text is different: the two claims do not merge.
      contribution('batch_3', 'branch_c', ['src_forum', FORUM], repeated, DISTRICT_EXCERPT),
    ).ledger;
    expect(ledger.claims).toHaveLength(3);
    expect(ledger.rankings.map((item) => [item.claimId, item.rank, item.diversity])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 2, 1],
      ['claim-3', 3, 0],
    ]);
  });

  test('diversity compares the words of each claim with the words of each ranked claim', () => {
    const ledger = commit(
      newLedger({ ranking: only('diversity') }),
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT),
      contribution('batch_2', 'branch_b', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT),
      contribution('batch_3', 'branch_c', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT),
    ).ledger;
    expect(ranks(ledger)).toEqual(['claim-1', 'claim-3', 'claim-2']);
    // The toll claim has 8 subject words, the history claim has 4 and the revenue claim has 6. The word `toll` is shared.
    expect(ledger.rankings.map((item) => item.diversity)).toEqual([1, 1 - 2 / 14, 1 - 2 / 10]);
  });

  test('the default rank uses the four factors, and a claim with strong evidence for an important question ranks first', () => {
    expect(Object.keys(DEFAULT_CARD_RANKING.weights).sort()).toEqual([...RANKING_FACTORS].sort());
    for (const weight of Object.values(DEFAULT_CARD_RANKING.weights)) expect(weight).toBeGreaterThan(0);
    expect(Object.values(DEFAULT_CARD_RANKING.weights).reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);

    const ledger = commit(
      newLedger({ plan: planOf(Q_TOLL, Q_REVENUE) }),
      contribution('batch_1', 'branch_a', ['src_wiki', WIKI], UNLINKED_CLAIM, WIKI_NOTES, {
        quotes: [['src_wiki', WIKI_NOTES, 'insufficient']],
      }),
      contribution('batch_2', 'branch_b', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT, { questions: ['q_revenue'] }),
      contribution('batch_3', 'branch_c', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT, { questions: ['q_toll'] }),
      contribution('batch_4', 'branch_d', ['src_news', NEWS], TOLL_CLAIM, NEWS_EXCERPT, { questions: ['q_toll'] }),
    ).ledger;
    expect(ranks(ledger)).toEqual(['claim-3', 'claim-2', 'claim-1']);
    expect(ledger.rankings[0]!.score).toBeGreaterThan(ledger.rankings[1]!.score);
    expect(ledger.rankings[1]!.score).toBeGreaterThan(ledger.rankings[2]!.score);
  });

  test('the rank is the same for the same evidence, and the ranks are the numbers from 1', () => {
    const build = (): EvidenceLedger =>
      commit(
        newLedger(),
        TOLL_CONTRIBUTION,
        NEWS_CONTRIBUTION,
        contribution('batch_3', 'branch_c', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT),
      ).ledger;
    const first = build();
    const second = build();
    expect(second.rankings).toEqual(first.rankings);
    expect(second.cards).toEqual(first.cards);
    expect(first.rankings.map((item) => item.rank)).toEqual([1, 2]);
    expect(first.cards.map((card) => card.rank)).toEqual([1, 2]);
    expect(first.cards.map((card) => card.id)).toEqual(first.rankings.map((item) => item.cardId));

    // A batch that the ledger already applied changes no rank.
    const replay = commit(first, TOLL_CONTRIBUTION, { ...NEWS_CONTRIBUTION, id: 'batch_2_retry' });
    expect(replay.changed).toBe(false);
    expect(replay.ledger.rankings).toBe(first.rankings);
  });

  test('the rank options become weights that sum to 1, and a bad option fails the creation of the ledger', () => {
    expect(resolveCardRanking()).toEqual(DEFAULT_CARD_RANKING);
    expect(resolveCardRanking({ weights: { novelty: 2, materiality: 2, diversity: 0, support: 0 }, cardLimit: 5 })).toEqual({
      weights: { novelty: 0.5, materiality: 0.5, diversity: 0, support: 0 },
      cardLimit: 5,
    });
    // Weights with another sum become weights that sum to 1.
    expect(resolveCardRanking({ weights: weights(3, 3, 2, 5), cardLimit: 12 })).toEqual({
      weights: { novelty: 3 / 13, materiality: 3 / 13, diversity: 2 / 13, support: 5 / 13 },
      cardLimit: 12,
    });
    // A sum with a difference above the rounding tolerance becomes a sum of 1.
    const almost = resolveCardRanking({ weights: weights(0.6, 0.4005, 0, 0) });
    expect(almost?.weights.novelty).toBeCloseTo(0.6 / 1.0005, 12);
    expect(almost?.weights.materiality).toBeCloseTo(0.4005 / 1.0005, 12);
    // A new ledger has the default rank options.
    expect(newLedger().ranking).toEqual(DEFAULT_CARD_RANKING);

    const bad: Partial<CardRankingOptions>[] = [
      { weights: weights(-0.1, 0.3, 0.2, 0.35) },
      { weights: weights(Number.NaN, 0.3, 0.2, 0.35) },
      { weights: weights(Number.POSITIVE_INFINITY, 0.3, 0.2, 0.35) },
      { weights: weights(0, 0, 0, 0) },
      { weights: { novelty: 'x', materiality: 0.3, diversity: 0.2, support: 0.35 } } as unknown as Partial<CardRankingOptions>,
      { cardLimit: 0 },
      { cardLimit: 1.5 },
      { cardLimit: CONTRACT_LIMITS.snapshotFindings + 1 },
      { cardLimit: '8' } as unknown as Partial<CardRankingOptions>,
    ];
    for (const options of bad) {
      expect(resolveCardRanking(options), JSON.stringify(options)).toBeNull();
      expect(failures(createEvidenceLedger({ runId: RUN, question: QUESTION, referenceTime: AT, ranking: options }))).toMatchObject({
        code: 'invalid_ledger',
        path: 'ranking',
      });
    }
  });

  test('a changed claim updates its card in place: the same identifier and the next version', () => {
    const first = commit(newLedger(), TOLL_CONTRIBUTION);
    const second = commit(first.ledger, NEWS_CONTRIBUTION);
    expect(first.ledger.cards[0]).toMatchObject({ id: 'finding-1', version: 1, rank: 1, sourceIds: ['src_district'] });
    expect(second.ledger.claims[0]?.version).toBe(2);
    expect(second.ledger.cards).toHaveLength(1);
    expect(second.ledger.cards[0]).toMatchObject({
      id: cardIdForClaim('claim-1'),
      version: 2,
      rank: 1,
      claimIds: ['claim-1'],
      sourceIds: ['src_district', 'src_news'],
      status: 'supported',
    });
    expect(second.ledger.cards[0]?.sources).toEqual([
      { id: 'src_district', title: 'District toll page', url: DISTRICT_URL },
      { id: 'src_news', title: 'Bay News: the toll in 2026', url: NEWS_URL },
    ]);
    expect(second.events).toEqual([{ type: 'finding.upserted', finding: second.ledger.cards[0] }]);
    expect(second.ledger.cardVersions).toEqual({ 'finding-1': 2 });
    // The card of the first consolidation does not change.
    expect(first.ledger.cards[0]?.version).toBe(1);
    expect(cardIdForClaim('claim-12')).toBe('finding-12');
  });

  test('the card of an assumption has an identifier of at most 128 code points, and two long identifiers with one start give two cards', () => {
    const limit = CONTRACT_LIMITS.idChars;
    const emoji = String.fromCodePoint(0x1f600);
    const points = (value: string): number => [...value].length;
    const valid = (value: string): boolean => safeParseContract(IdSchema, value).success;
    // The prefix of the card takes 11 code points. An identifier that fits after it is the identifier of the card as it is.
    expect(cardIdForAssumption('asm-language')).toBe('assumption-asm-language');
    const fitting = `${'a'.repeat(116)}${emoji}`;
    expect(cardIdForAssumption(fitting)).toBe(`assumption-${fitting}`);
    expect(points(cardIdForAssumption(fitting))).toBe(limit);
    // A longer identifier keeps its first 100 code points and a digest of 16 hexadecimal characters. The digest is the
    // FNV-1a of its code units in 64 bits. `b27d05aedf293e3b` and `e4452f6b80026a53` are the values of the reference.
    const long = 'a'.repeat(118);
    expect(cardIdForAssumption(long)).toBe(`assumption-${'a'.repeat(100)}-b27d05aedf293e3b`);
    const astral = `${'a'.repeat(127)}${emoji}`;
    expect(cardIdForAssumption(astral)).toBe(`assumption-${'a'.repeat(100)}-e4452f6b80026a53`);
    // Two identifiers with one start and another end give two cards, and one identifier gives one card.
    const start = 'a'.repeat(117);
    const first = cardIdForAssumption(`${start}y`);
    const second = cardIdForAssumption(`${start}z`);
    expect(first).not.toBe(second);
    expect(cardIdForAssumption(`${start}y`)).toBe(first);
    for (const id of [cardIdForAssumption(long), cardIdForAssumption(astral), first, second]) {
      expect(points(id), id).toBe(limit);
      expect(id.startsWith(`assumption-${'a'.repeat(100)}-`), id).toBe(true);
      expect(valid(id), id).toBe(true);
    }
  });

  test('a rank change updates the cards of both claims', () => {
    const first = commit(
      newLedger({ ranking: only('support') }),
      TOLL_CONTRIBUTION,
      contribution('batch_2', 'branch_b', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT),
    );
    // Both claims have one source: the first claim keeps the first rank.
    expect(first.ledger.cards.map((card) => [card.id, card.rank, card.version])).toEqual([
      ['finding-1', 1, 1],
      ['finding-2', 2, 1],
    ]);
    // A second independent source for the second claim gives it the first rank.
    const second = commit(first.ledger, contribution('batch_3', 'branch_c', ['src_forum', FORUM], HISTORY_CLAIM, SHORT_EXCERPT));
    expect(second.ledger.cards.map((card) => [card.id, card.rank, card.version])).toEqual([
      ['finding-2', 1, 2],
      ['finding-1', 2, 2],
    ]);
    expect(second.events).toEqual([
      { type: 'finding.upserted', finding: second.ledger.cards[0] },
      { type: 'finding.upserted', finding: second.ledger.cards[1] },
    ]);
  });

  test('a change of a factor value that moves no card changes the rank of the ledger, and no card changes', () => {
    const RISE_CLAIM = 'The toll rose from $7 in 2019 to $9.75.';
    const planned = setPlan(newLedger({ ranking: only('materiality') }), planOf(Q_TOLL, ['q_change', 'How did the toll change?', 1]));
    if (!planned.success) throw new Error(planned.error.message);
    const first = commit(
      planned.ledger,
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT, { questions: ['q_toll'] }),
      contribution('batch_2', 'branch_b', ['src_news', NEWS], RISE_CLAIM, SHORT_EXCERPT, { questions: ['q_change'] }),
    );
    expect(first.ledger.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 2, 1 / 3],
    ]);
    // The third branch states the second claim again and adds a required question to it. The factor value of the claim
    // changes. The claim does not move: a claim with the same score as a claim before it keeps its position.
    const second = commit(
      first.ledger,
      contribution('batch_3', 'branch_c', ['src_news', NEWS], RISE_CLAIM, SHORT_EXCERPT, { questions: ['q_change', 'q_toll'] }),
    );
    expect(second.changed).toBe(true);
    expect(second.ledger.claims[1]).toMatchObject({ version: 2, requiredQuestionIds: ['q_change', 'q_toll'] });
    // No card moves and no card changes its content: each card is the same object, and no event comes.
    expect(second.ledger.cards).toBe(first.ledger.cards);
    expect(second.events).toEqual([]);
    // The rank of the ledger has the new value of the factor.
    expect(second.ledger.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 2, 1],
    ]);
  });

  test('a new required question with a higher importance changes the factor values of the rank, and no card changes', () => {
    const planned = setPlan(newLedger({ ranking: only('materiality') }), planOf(Q_TOLL, Q_REVENUE));
    if (!planned.success) throw new Error(planned.error.message);
    const first = commit(
      planned.ledger,
      contribution('batch_1', 'branch_a', ['src_district', DISTRICT], TOLL_CLAIM, DISTRICT_EXCERPT, { questions: ['q_toll'] }),
      contribution('batch_2', 'branch_b', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT, { questions: ['q_revenue'] }),
    );
    expect(first.ledger.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
      ['claim-1', 1, 1],
      ['claim-2', 2, 1 / 3],
    ]);
    // The plan gets a question of importance 6. The materiality of a claim divides by the highest importance.
    const replanned = setPlan(first.ledger, planOf(Q_TOLL, Q_REVENUE, ['q_budget', 'What budget does the toll fund?', 6]));
    expect(replanned).toMatchObject({ success: true, changed: true });
    if (!replanned.success) return;
    const second = consolidate(replanned.ledger);
    expect(second.changed).toBe(true);
    expect(second.events).toEqual([]);
    // No claim and no card changes. The rank of the ledger has the new values of the factor.
    expect(second.ledger.claims).toBe(first.ledger.claims);
    expect(second.ledger.cards).toBe(first.ledger.cards);
    expect(second.ledger.rankings.map((item) => [item.claimId, item.rank, item.materiality])).toEqual([
      ['claim-1', 1, 0.5],
      ['claim-2', 2, 1 / 6],
    ]);
  });

  test('an open preliminary card is removed when a refutation arrives, and it returns when support arrives', () => {
    const first = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_wiki: WIKI },
      claims: [{ text: LOW_TOLL_CLAIM, quotes: [['src_wiki', WIKI_NOTES, 'insufficient']] }],
    });
    expect(first.events.map((event) => event.type)).toEqual(['finding.upserted']);
    expect(first.ledger.cards[0]).toMatchObject({ id: 'finding-1', version: 1, status: 'open', sourceIds: ['src_wiki'] });

    const refuted = commit(first.ledger, {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_forum: FORUM },
      claims: [{ text: LOW_TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']] }],
    });
    expect(refuted.events).toEqual([{ type: 'finding.removed', findingId: 'finding-1', version: 2 }]);
    expect(refuted.ledger.cards).toEqual([]);
    expect(refuted.ledger.rankings).toEqual([]);
    expect(refuted.ledger.claims[0]).toMatchObject({ status: 'refuted', version: 2 });

    const contested = commit(refuted.ledger, contribution('batch_3', 'branch_c', ['src_wiki', WIKI], LOW_TOLL_CLAIM, WIKI_EIGHT));
    expect(contested.events).toEqual([{ type: 'finding.upserted', finding: contested.ledger.cards[0] }]);
    // The sources that support the claim come first.
    expect(contested.ledger.cards[0]).toMatchObject({
      id: 'finding-1',
      version: 3,
      rank: 1,
      status: 'contested',
      visual: { kind: 'uncertainty' },
      sourceIds: ['src_wiki', 'src_forum'],
    });
    expect(contested.ledger.cardVersions).toEqual({ 'finding-1': 3 });
  });

  test('the card limit caps the cards, and the claims without a card stay in the ledger', () => {
    const contributions: BatchSpec[] = [
      TOLL_CONTRIBUTION,
      contribution('batch_2', 'branch_b', ['src_news', NEWS], HISTORY_CLAIM, SHORT_EXCERPT),
      contribution('batch_3', 'branch_c', ['src_district', DISTRICT], REVENUE_CLAIM, REVENUE_EXCERPT),
    ];
    // One source supports each claim: the claims keep the order of their first statement.
    const limited = commit(newLedger({ ranking: { ...only('support'), cardLimit: 2 } }), ...contributions);
    const complete = commit(newLedger({ ranking: { ...only('support'), cardLimit: 3 } }), ...contributions);
    expect(limited.ledger.claims).toHaveLength(3);
    expect(limited.ledger.rankings.map((item) => item.rank)).toEqual([1, 2]);
    expect(limited.ledger.cards.map((card) => [card.id, card.rank])).toEqual([
      ['finding-1', 1],
      ['finding-2', 2],
    ]);
    // The limit removes the cards at the end of the rank. It changes no rank.
    expect(complete.ledger.cards.slice(0, 2)).toEqual([...limited.ledger.cards]);
    expect(complete.ledger.cards.map((card) => [card.id, card.rank])).toEqual([
      ['finding-1', 1],
      ['finding-2', 2],
      ['finding-3', 3],
]);
  });

  test('each card and each card event agrees with the contract', () => {
    const first = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_wiki: WIKI, src_news: NEWS },
      claims: [
        { text: LOW_TOLL_CLAIM, quotes: [['src_wiki', WIKI_NOTES, 'insufficient']] },
        { text: HISTORY_CLAIM, quotes: [['src_news', SHORT_EXCERPT]] },
      ],
    });
    const second = commit(first.ledger, {
      id: 'batch_2',
      branchId: 'branch_b',
      sources: { src_forum: FORUM },
      claims: [{ text: LOW_TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']] }],
    });
    expect(first.events.map((event) => event.type)).toEqual(['finding.upserted', 'finding.upserted']);
    expect(second.events.map((event) => event.type)).toEqual(['finding.removed']);
    for (const result of [first, second]) {
      for (const card of result.ledger.cards) {
        const parsed = safeParseContract(FindingCardSchema, card);
        expect(parsed.success, JSON.stringify(parsed)).toBe(true);
        expect(JSON.parse(JSON.stringify(card))).toEqual(card);
      }
      for (const event of result.events) {
        expect(safeParseContract(RunEventPayloadSchema, event).success, JSON.stringify(event)).toBe(true);
      }
    }
  });

  test('the title of a card is the first sentence of the claim, and the summary is the claim', () => {
    const text = 'The Golden Gate Bridge charges $9.75. The district raised the toll in 2026.';
    const ledger = commit(
      newLedger(),
      contribution('batch_1', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${text}`]], text, 'The Golden Gate Bridge charges $9.75.'),
    ).ledger;
    expect(ledger.cards[0]).toMatchObject({ title: 'The Golden Gate Bridge charges $9.75.', summary: text });
    // A point that ends an abbreviation does not end the title.
    const abbreviation = 'The U.S. government spent $4 billion on the bridge.';
    const other = commit(newLedger(), contribution('batch_2', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${abbreviation}`]], abbreviation, abbreviation)).ledger;
    expect(other.cards[0]).toMatchObject({ title: abbreviation, summary: abbreviation });
    // A short part that ends with a point before a capital letter is not the first sentence.
    const doctor = 'Dr. Lopez said that the toll is $9.75 for a two-axle vehicle.';
    const titled = commit(newLedger(), contribution('batch_3', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${doctor}`]], doctor, doctor)).ledger;
    expect(titled.cards[0]?.title).toBe(doctor);
    // A first sentence of four words ends the title.
    const four = 'The bridge toll rose 4%. Revenue rose 5% in 2024.';
    const short = commit(newLedger(), contribution('batch_4', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${four}`]], four, four)).ledger;
    expect(short.cards[0]).toMatchObject({ title: 'The bridge toll rose 4%.', summary: four });
  });

  test('a text up to the bound stays as it is, and the cut of a longer text ends after a whole word', () => {
    expect(truncateText('one two three', 13)).toBe('one two three');
    // No whole word ends in the second half of the cut, so the cut keeps the part of the word.
    expect(truncateText('one two three', 7)).toBe('one tw…');
    expect(truncateText('one two three', 6)).toBe('one…');
    expect(truncateText('one-two-three', 7)).toBe('one-tw…');
    // A character that two code units encode counts once: the text has three code points.
    expect(truncateText('😀😀😀', 3)).toBe('😀😀😀');
    expect(truncateText('😀😀😀', 2)).toBe('😀…');
    // The cut ends after a whole character.
    expect(truncateText('ab😀cd😀 efgh', 5)).toBe('ab😀c…');
    expect(truncateText('abc', 0)).toBe('…');
    for (const maxChars of [1, 2, 3, 6, 7, 8, 12, 13, 14]) {
      const cut = truncateText('one two three', maxChars);
      expect(cut.length, String(maxChars)).toBeLessThanOrEqual(maxChars);
      expect('one two three'.startsWith(cut.slice(0, -1)), String(maxChars)).toBe(true);
    }
    for (const source of ['😀😀😀😀😀', 'ab😀cd😀 efgh', 'one 😀 two 😀 three', '\ud83d😀a']) {
      for (let maxChars = 1; maxChars <= 16; maxChars += 1) {
        const cut = truncateText(source, maxChars);
        expect([...cut].length, `${source.length} / ${maxChars}`).toBeLessThanOrEqual(maxChars);
        expect(source.startsWith(cut.slice(0, -1)), `${source.length} / ${maxChars}`).toBe(true);
        expect(cut.endsWith('…'), `${source.length} / ${maxChars}`).toBe([...source].length > maxChars);
        // The contract accepts each cut as a text of at most `maxChars` code points.
        expect(safeParseContract(text(maxChars), cut).success, `${source.length} / ${maxChars}`).toBe(true);
      }
    }
  });

  test('a title of exactly the bound stays as it is, and a longer title ends after a whole word', () => {
    const limit = CONTRACT_LIMITS.cardTitleChars;
    const exact = `${'word '.repeat(60).slice(0, limit - 1)}.`;
    expect(exact).toHaveLength(limit);
    const even = commit(newLedger(), contribution('batch_1', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${exact}`]], exact, exact)).ledger;
    expect(even.cards[0]?.title).toBe(exact);

    const long = `${'word '.repeat(60).trim()}.`;
    const cut = commit(newLedger(), contribution('batch_2', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${long}`]], long, long)).ledger;
    // The 40th word does not fit complete. The title ends after the 39th word.
    expect(cut.cards[0]?.title).toBe(`${'word '.repeat(38)}word…`);
    expect(safeParseContract(FindingCardSchema, cut.cards[0]).success).toBe(true);
  });

  test('a title counts code points: a sentence at the bound stays as it is, and a longer title ends after a whole character', () => {
    const limit = CONTRACT_LIMITS.cardTitleChars;
    const exact = `${'😀'.repeat(limit - 1)}.`;
    const kept = commit(
      newLedger(),
      contribution('batch_1', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${exact}`]], exact, exact),
    ).ledger;
    // The first sentence has `limit` code points in almost `2 * limit` code units. It stays as it is.
    expect(kept.cards[0]?.title).toBe(exact);
    expect(safeParseContract(FindingCardSchema, kept.cards[0]).success).toBe(true);

    const long = `${'😀'.repeat(limit)}.`;
    const cut = commit(
      newLedger(),
      contribution('batch_2', 'branch_a', ['src_district', [DISTRICT_URL, `${DISTRICT_CONTENT} ${long}`]], long, long),
    ).ledger;
    const { title } = cut.cards[0]!;
    expect([...title]).toHaveLength(limit);
    expect(title.endsWith('…')).toBe(true);
    expect([...title].every((character) => character === '😀' || character === '…')).toBe(true);
    expect(cut.cards[0]?.summary).toBe(long);
    expect(safeParseContract(FindingCardSchema, cut.cards[0]).success).toBe(true);
  });

  test('the sources of a card stop at the bound of the contract, and the claim keeps each passage', () => {
    const sources: Record<string, SourceSpec> = {};
    const quotes: ClaimSpec['quotes'] = [];
    for (let index = 0; index < CONTRACT_LIMITS.cardSources + 2; index += 1) {
      sources[`src_${index}`] = [`https://host${index}.org/toll`, DISTRICT_CONTENT, { title: `Source ${index}` }];
      quotes.push([`src_${index}`, DISTRICT_EXCERPT]);
    }
    const ledger = commit(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources, claims: [{ text: TOLL_CLAIM, quotes }] }).ledger;
    expect(ledger.claims[0]?.evidenceIds).toHaveLength(CONTRACT_LIMITS.cardSources + 2);
    expect(ledger.cards[0]?.sourceIds).toHaveLength(CONTRACT_LIMITS.cardSources);
    expect(ledger.cards[0]?.sources.map((source) => source.title)).toEqual(
      Array.from({ length: CONTRACT_LIMITS.cardSources }, (_, index) => `Source ${index}`),
    );
    expect(safeParseContract(FindingCardSchema, ledger.cards[0]).success).toBe(true);
  });

  test('the sources of a card are in this order: the sources that support the claim, the sources that contradict it, then the rest', () => {
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: { src_wiki: WIKI, src_forum: FORUM, src_news: NEWS },
      claims: [
        {
          text: LOW_TOLL_CLAIM,
          quotes: [
            ['src_wiki', WIKI_NOTES, 'insufficient'],
            ['src_forum', FORUM_EXCERPT, 'contradicts'],
            ['src_news', SHORT_EXCERPT, 'supports'],
          ],
        },
      ],
    }).ledger;
    expect(ledger.claims[0]?.status).toBe('contested');
    // The claim keeps its passages in the order of its evidence.
    expect(ledger.claims[0]?.evidenceIds).toEqual(['passage-1', 'passage-2', 'passage-3']);
    expect(ledger.cards[0]?.sourceIds).toEqual(['src_news', 'src_forum', 'src_wiki']);
  });
});

describe('freeze: acceptance 8', () => {
  const FREEZE: FreezeInput = { frozenAt: FROZEN_AT, stopReason: 'sufficient' };

  function researched(): { planned: Extract<SetPlanResult, { success: true }>; ledger: EvidenceLedger } {
    const planned = setPlan(newLedger(), planOf(Q_TOLL));
    if (!planned.success) throw new Error(planned.error.message);
    return { planned, ledger: commit(planned.ledger, TOLL_CONTRIBUTION, NEWS_CONTRIBUTION).ledger };
  }

  test('the freeze captures the complete evidence of the run in a dossier of version 1', () => {
    const { planned, ledger } = researched();
    const result = freezeDossier(ledger, FREEZE);
    expect(result).toMatchObject({ success: true, frozen: true, events: [] });
    if (!result.success) return;
    expect(result.dossier).toEqual({
      runId: RUN,
      version: 1,
      frozenAt: FROZEN_AT,
      question: QUESTION,
      plan: planned.ledger.plan as ResearchPlan,
      claims: ledger.claims,
      passages: ledger.passages,
      links: ledger.links,
      sources: ledger.sources,
      contradictionGroups: [],
      unresolved: [],
      coverage: [{ requiredQuestionId: 'q_toll', state: 'covered', claimIds: ['claim-1'] }],
      verdicts: [],
      citations: [
        { citationId: 'S1', sourceId: 'src_district', title: 'District toll page', url: DISTRICT_URL, canonicalUrl: DISTRICT_URL },
        { citationId: 'S2', sourceId: 'src_news', title: 'Bay News: the toll in 2026', url: NEWS_URL, canonicalUrl: NEWS_URL },
      ],
      stopReason: 'sufficient',
    });
    expect(fullyFrozen(result.dossier)).toBe(true);
    expect(result.ledger.dossier).toBe(result.dossier);
    expect(result.ledger.pending).toBe(false);
  });

  test('after the freeze no contribution changes the frozen dossier', () => {
    const result = freezeDossier(researched().ledger, FREEZE);
    if (!result.success) throw new Error(result.error.message);
    const { ledger: frozenLedger, dossier } = result;
    const before = JSON.stringify(dossier);

    const late = append(frozenLedger, {
      id: 'batch_late',
      branchId: 'branch_late',
      sources: { src_forum: FORUM },
      claims: [{ text: LOW_TOLL_CLAIM, quotes: [['src_forum', FORUM_EXCERPT, 'contradicts']] }],
    });
    expect(failures(late)).toMatchObject({ code: 'dossier_frozen' });
    expect(failures(setPlan(frozenLedger, planOf(Q_TOLL, Q_REVENUE)))).toMatchObject({ code: 'dossier_frozen' });
    expect(consolidate(frozenLedger)).toEqual({ ledger: frozenLedger, changed: false, events: [] });

    const second = freezeDossier(frozenLedger, { frozenAt: '2026-11-28T05:00:00.000Z', stopReason: 'deadline' });
    expect(second).toMatchObject({ success: true, frozen: false, events: [] });
    if (second.success) expect(second.dossier).toBe(dossier);
    expect(JSON.stringify(dossier)).toBe(before);
    expect(dossier.version).toBe(1);
    expect(dossier.frozenAt).toBe(FROZEN_AT);
    expect(dossier.stopReason).toBe('sufficient');
    expect(dossier.claims).toHaveLength(1);
  });

  test('the freeze consolidates a batch that did not run yet and returns the events of that consolidation', () => {
    const pending = append(commit(newLedger(), TOLL_CONTRIBUTION).ledger, NEWS_CONTRIBUTION);
    if (!pending.success) throw new Error(pending.error.message);
    expect(pending.ledger.pending).toBe(true);
    const result = freezeDossier(pending.ledger, FREEZE);
    expect(result).toMatchObject({ success: true, frozen: true });
    if (!result.success) return;
    expect(result.events.map((event) => event.type)).toEqual(['finding.upserted']);
    expect(result.dossier.links).toHaveLength(2);
    expect(result.dossier.claims[0]?.evidenceIds).toEqual(['passage-1', 'passage-2']);
  });

  test.each([
    ['a freeze time that is not ISO 8601', { frozenAt: 'yesterday', stopReason: 'sufficient' }, 'frozenAt'],
    ['a freeze time without a time zone', { frozenAt: '2026-11-28T04:10:00', stopReason: 'sufficient' }, 'frozenAt'],
    ['a stop reason that the run domain only uses', { frozenAt: FROZEN_AT, stopReason: 'low_expected_value' }, 'stopReason'],
    ['no stop reason', { frozenAt: FROZEN_AT, stopReason: undefined }, 'stopReason'],
  ] as const)('the freeze fails with %s', (_label, input, path) => {
    const { ledger } = researched();
    expect(failures(freezeDossier(ledger, input as FreezeInput))).toMatchObject({ code: 'invalid_freeze', path });
    expect(failures(freezeDossier(ledger, undefined as unknown as FreezeInput))).toMatchObject({ code: 'invalid_freeze', path: 'frozenAt' });
    expect(ledger.dossier).toBeUndefined();
    // The ledger still accepts a valid freeze.
    expect(freezeDossier(ledger, FREEZE).success).toBe(true);
  });

  test('each stop reason of a dossier is valid, and a ledger without a plan freezes with an empty plan', () => {
    // The dossier publishes each stop reason of the contract except the one that stops a run for its low value (spec.md §6).
    expect([...DOSSIER_STOP_REASONS]).toEqual([...STOP_REASONS].filter((reason) => reason !== 'low_expected_value'));
    expect(DOSSIER_STOP_REASONS).not.toContain('low_expected_value');
    for (const stopReason of DOSSIER_STOP_REASONS) {
      const result = freezeDossier(commit(newLedger(), TOLL_CONTRIBUTION).ledger, { frozenAt: FROZEN_AT, stopReason });
      expect(result, stopReason).toMatchObject({ success: true, frozen: true, dossier: { stopReason } });
    }
    const result = freezeDossier(commit(newLedger(), TOLL_CONTRIBUTION).ledger, FREEZE);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.dossier.plan).toEqual({ question: QUESTION, requiredQuestions: [], branches: [] });
    expect(result.dossier.coverage).toEqual([]);
    expect(result.dossier.unresolved).toEqual([]);
  });

  test('the dossier keeps the contradiction groups, the unresolved list and the coverage of a run with a conflict', () => {
    const planned = setPlan(newLedger(), planOf(Q_TOLL));
    if (!planned.success) throw new Error(planned.error.message);
    const conflict: BatchSpec = { ...CONFLICT, claims: CONFLICT.claims.map((claim) => ({ ...claim, questions: ['q_toll'] })) };
    const ledger = commit(planned.ledger, conflict).ledger;
    expect(ledger.contradictionGroups).toHaveLength(1);
    expect(ledger.unresolved).toHaveLength(2);
    const result = freezeDossier(ledger, { frozenAt: FROZEN_AT, stopReason: 'deadline' });
    if (!result.success) throw new Error(result.error.message);
    expect(result.dossier).toMatchObject({
      stopReason: 'deadline',
      contradictionGroups: ledger.contradictionGroups,
      unresolved: ledger.unresolved,
      coverage: ledger.coverage,
      plan: planned.ledger.plan,
    });
  });

  test('each record that the consolidation and the freeze make has each member of its provenance, also when a list is empty', () => {
    const planned = setPlan(newLedger(), planOf(Q_TOLL));
    if (!planned.success) throw new Error(planned.error.message);
    const ledger = commit(planned.ledger, TOLL_CONTRIBUTION).ledger;
    expect(ledger.claims[0]).toMatchObject({ independentCorroboration: 1, contradictionGroupIds: [] });
    expect(ledger.coverage[0]).toMatchObject({ requiredQuestionId: 'q_toll', claimIds: ['claim-1'] });
    expect(ledger.links[0]).toMatchObject({ candidateIds: ['candidate-1'] });
    const result = freezeDossier(ledger, FREEZE);
    if (!result.success) throw new Error(result.error.message);
    expect(result.dossier.claims[0]).toMatchObject({ contradictionGroupIds: [] });
    expect(result.dossier.contradictionGroups).toEqual([]);
    expect(result.dossier.citations).toEqual([
      { citationId: 'S1', sourceId: 'src_district', title: 'District toll page', url: DISTRICT_URL, canonicalUrl: DISTRICT_URL },
    ]);
  });
});

describe('citations: acceptance 9', () => {
  const snapshots = [capture('src_district', DISTRICT).snapshot, capture('src_news', NEWS).snapshot, capture('src_forum', FORUM).snapshot];
  const pairs = (citations: readonly { citationId: string; sourceId: string }[]): string[][] => citations.map((item) => [item.citationId, item.sourceId]);
  const citationsOf = (ledger: EvidenceLedger) => {
    const result = freezeDossier(ledger, { frozenAt: FROZEN_AT, stopReason: 'sufficient' });
    if (!result.success) throw new Error(result.error.message);
    return result.dossier.citations;
  };

  test('the citation index numbers the sources from 1 in their order, and no code can change the result', () => {
    const index = citationIndexFor(snapshots);
    expect(index).toEqual([
      { citationId: 'S1', sourceId: 'src_district', title: 'District toll page', url: DISTRICT_URL, canonicalUrl: DISTRICT_URL },
      { citationId: 'S2', sourceId: 'src_news', title: 'Bay News: the toll in 2026', url: NEWS_URL, canonicalUrl: NEWS_URL },
      { citationId: 'S3', sourceId: 'src_forum', title: 'Bridge fans forum', url: FORUM_URL, canonicalUrl: FORUM_URL },
    ]);
    expect(citationIndexFor([])).toEqual([]);
    expect(Object.isFrozen(index)).toBe(true);
    for (const citation of index) expect(Object.isFrozen(citation)).toBe(true);
    // The function changes no source and no order of the input.
    expect(snapshots.map((source) => source.id)).toEqual(['src_district', 'src_news', 'src_forum']);
  });

  test('the identifiers follow the order of the given sources, and a citation has the captured link and the title of its source', () => {
    expect(pairs(citationIndexFor([snapshots[2]!, snapshots[0]!, snapshots[1]!]))).toEqual([
      ['S1', 'src_forum'],
      ['S2', 'src_district'],
      ['S3', 'src_news'],
    ]);
    // The link of a citation is the captured link, and not the canonical link. The citation states both.
    const tracked = { ...snapshots[0]!, url: `${DISTRICT_URL}?utm_source=search`, canonicalUrl: DISTRICT_URL };
    expect(citationIndexFor([tracked])).toEqual([
      { citationId: 'S1', sourceId: 'src_district', title: 'District toll page', url: `${DISTRICT_URL}?utm_source=search`, canonicalUrl: DISTRICT_URL },
    ]);
  });

  test('two sources with one canonical URL and another content hash are two sources with one identifier: the number of their page', () => {
    const again = { ...snapshots[0]!, id: 'src_district_again', contentHash: 'hash-changed', title: 'A later capture' };
    expect(pairs(citationIndexFor([again, snapshots[0]!]))).toEqual([
      ['S1', 'src_district_again'],
      ['S1', 'src_district'],
    ]);
    const ledger = commit(newLedger(), {
      id: 'batch_1',
      branchId: 'branch_a',
      sources: {
        src_district_again: [DISTRICT_URL, DISTRICT_CONTENT, { contentHash: 'hash-changed', title: 'A later capture' }],
        src_district: DISTRICT,
      },
      claims: [{ text: TOLL_CLAIM, quotes: [['src_district_again', DISTRICT_EXCERPT]] }],
    }).ledger;
    expect(ledger.sources.map((source) => source.id)).toEqual(['src_district_again', 'src_district']);
    expect(pairs(citationsOf(ledger))).toEqual([
      ['S1', 'src_district_again'],
      ['S1', 'src_district'],
    ]);
  });

  test('a page has the number of its first capture, and the pages after it take the next numbers', () => {
    const again = { ...snapshots[0]!, id: 'src_district_again', contentHash: 'hash-changed', title: 'A later capture' };
    // The district page comes back after the newspaper, so it keeps its number and the forum page takes the next one.
    expect(pairs(citationIndexFor([snapshots[0]!, snapshots[1]!, again, snapshots[2]!]))).toEqual([
      ['S1', 'src_district'],
      ['S2', 'src_news'],
      ['S1', 'src_district_again'],
      ['S3', 'src_forum'],
    ]);
  });

  test('the frozen dossier gives each source one identifier in the order of its sources, and each identifier resolves to its source', () => {
    const sources: Record<string, SourceSpec> = {};
    for (let index = 0; index < 11; index += 1) {
      sources[`src_${index}`] = [`https://host${String(index).padStart(2, '0')}.org/toll`, DISTRICT_CONTENT, { title: `Source ${index}` }];
    }
    // The captured link of this source differs from its canonical link.
    sources.src_3 = ['https://host03.org/toll?ref=search', DISTRICT_CONTENT, { title: 'Source 3', canonicalUrl: 'https://host03.org/toll' }];
    const deliver = (order: Record<string, SourceSpec>): EvidenceLedger =>
      commit(newLedger(), { id: 'batch_1', branchId: 'branch_a', sources: order, claims: [{ text: TOLL_CLAIM, quotes: [['src_0', DISTRICT_EXCERPT]] }] }).ledger;
    const reversed = Object.fromEntries(Object.entries(sources).reverse());
    const ledgers = [deliver(sources), deliver(reversed)];
    expect(ledgers[0]?.sources.map((source) => source.id)).not.toEqual(ledgers[1]?.sources.map((source) => source.id));
    const expected = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11'];
    const identifiers = ['S4', 'S8'];
    for (const [position, ledger] of ledgers.entries()) {
      const citations = citationsOf(ledger);
      expect(citations.map((citation) => citation.citationId)).toEqual(expected);
      for (const citation of citations) expect(citation.citationId).toMatch(/^S[1-9]\d*$/);
      // The n-th citation has the identifier of the n-th source, and the title, the captured link and the canonical link
      // of that source.
      expect(citations).toEqual(
        ledger.sources.map((source, index) => ({ citationId: `S${index + 1}`, sourceId: source.id, title: source.title, url: source.url, canonicalUrl: source.canonicalUrl })),
      );
      // The source with the tracked link is the fourth source of the first ledger and the eighth of the second.
      expect(citations.find((citation) => citation.sourceId === 'src_3')).toEqual({
        citationId: identifiers[position],
        sourceId: 'src_3',
        title: 'Source 3',
        url: 'https://host03.org/toll?ref=search',
        canonicalUrl: 'https://host03.org/toll',
      });
    }
    // The order of the batches decides the identifiers: the first ledger has `src_0` as `S1`, the second has `src_10`.
    const inOrder = Array.from({ length: 11 }, (_, index) => `src_${index}`);
    expect(pairs(citationsOf(ledgers[0] as EvidenceLedger)).map(([, sourceId]) => sourceId)).toEqual(inOrder);
    expect(pairs(citationsOf(ledgers[1] as EvidenceLedger)).map(([, sourceId]) => sourceId)).toEqual([...inOrder].reverse());
  });

  test('a replayed batch changes no identifier, and the order of the batches decides the identifiers', () => {
    const first = append(newLedger(), TOLL_CONTRIBUTION);
    if (!first.success) throw new Error('The first batch was not appended.');
    const second = append(first.ledger, NEWS_CONTRIBUTION);
    if (!second.success) throw new Error('The second batch was not appended.');
    // The coordinator delivers the first batch again after a restart.
    const replayed = append(second.ledger, TOLL_CONTRIBUTION);
    expect(replayed).toMatchObject({ success: true, outcome: 'duplicate' });
    if (!replayed.success) return;
    const identifiers = pairs(citationsOf(commit(newLedger(), TOLL_CONTRIBUTION, NEWS_CONTRIBUTION).ledger));
    expect(identifiers).toEqual([
      ['S1', 'src_district'],
      ['S2', 'src_news'],
    ]);
    expect(pairs(citationsOf(consolidate(replayed.ledger).ledger))).toEqual(identifiers);
    // The other order of the same two batches gives the other identifiers.
    expect(pairs(citationsOf(commit(newLedger(), NEWS_CONTRIBUTION, TOLL_CONTRIBUTION).ledger))).toEqual([
      ['S1', 'src_news'],
      ['S2', 'src_district'],
    ]);
  });

  test('a frozen dossier without a source has no citation', () => {
    const result = freezeDossier(commit(newLedger()).ledger, { frozenAt: FROZEN_AT, stopReason: 'user_finalize' });
    expect(result).toMatchObject({ success: true, frozen: true, dossier: { citations: [], sources: [], claims: [] } });
  });
});
