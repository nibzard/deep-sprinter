import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { citationIndexFor, type ResearchDossier, type SourceSnapshot } from '../src/research/evidence/index';
import { RUN_STOP_REASONS } from '../src/research/runs/index';
import {
  COVERAGE_LIMITATIONS,
  REPORT_HEADINGS,
  REPORT_LABELS,
  REPORT_REQUIRED_SECTIONS,
  buildFallbackDraft,
  buildFallbackReport,
  buildReportArtifact,
  caveatsFromDossier,
  checkCitations,
  claimLinksByClaim,
  checkUrls,
  coverageLimitationsFor,
  draftFromChunks,
  frameFromDossier,
  reassembleDraft,
  reportLabels,
  reportRevised,
  reportSections,
  reportText,
  sourcesFromDossier,
  verificationStatus,
  withVerification,
  withoutTrailingPunctuation,
  citationVerification,
  unresolvedMaterialClaims,
  type CoverageLimitation,
  type DraftCompletion,
  type FinishedVerification,
  type ReportArtifact,
  type ReportChunk,
  type ReportDraft,
  type ReportErrorCode,
  type ReportError,
  type ReportFrame,
  type ReportLabel,
  type ReportOrigin,
  type ReportResult,
  type ReportSource,
  type ReportVerificationStatus,
  type UnsupportedClaim,
  type VerificationResult,
} from '../src/research/reports/index';
import type { RunEventPayload } from '../src/service/index';
import { safeParseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { ReportArtifactSchema, RunEventPayloadSchema } from '../src/service/validation/schemas';

// `bun run typecheck` fails when a type of the report domain drifts apart from a type of this file.
type ExpectTrue<Check extends true> = Check;
type CompletedEvent = Extract<RunEventPayload, { type: 'report.completed' }>;
type DeltaEvent = Extract<RunEventPayload, { type: 'report.delta' }>;
// The `report.completed` event of the `/v1` contract publishes exactly the verification status of an artifact of the
// report domain, so the event has no value for a pending or an unverified report.
type EventPublishesTheStatusOfAnArtifact = ExpectTrue<CompletedEvent['verificationStatus'] extends ReportArtifact['verificationStatus'] ? true : false>;
type ArtifactStatusReachesTheEvent = ExpectTrue<ReportArtifact['verificationStatus'] extends CompletedEvent['verificationStatus'] ? true : false>;
// The chunks of the writer stream as the `report.delta` events of the contract.
type ChunkHasTheFieldsOfTheEvent = ExpectTrue<keyof ReportChunk extends keyof DeltaEvent ? true : false>;

const STATUSES: ReportVerificationStatus[] = ['unverified', 'pending', 'verified', 'partial'];
type EveryStatusIsListed = ExpectTrue<ReportVerificationStatus extends (typeof STATUSES)[number] ? true : false>;
type EveryLabelIsListed = ExpectTrue<ReportLabel extends (typeof REPORT_LABELS)[number] ? true : false>;
type EveryLimitationIsListed = ExpectTrue<CoverageLimitation extends (typeof COVERAGE_LIMITATIONS)[number] ? true : false>;
type EverySectionIsListed = ExpectTrue<(typeof REPORT_REQUIRED_SECTIONS)[number] extends 'title' | 'executiveSummary' | 'directAnswer' ? true : false>;

const RUN = 'run_4f6c2a10';
const NOW = '2026-11-28T03:05:00.000Z';
const IDENTITY = Object.freeze({ id: 'report_0b7f3c2a', createdAt: NOW });
const QUESTION = 'How do fast inference providers change the economics of deep research?';
// The question and the claims of the fixture have markup. The fallback report shows each character as it is.
const FALLBACK_QUESTION = 'Which inference provider is the cheapest for _batch_ workloads?';
const FALLBACK_TITLE = FALLBACK_QUESTION.replace('_batch_', '\\_batch\\_');
const FROZEN = '2026-11-28T03:00:00.000Z';
// U+20000 is outside the Basic Multilingual Plane, so it has two UTF-16 code units and one code point.
const ASTRAL = String.fromCodePoint(0x20000);
const ORIGINS: readonly ReportOrigin[] = ['writer', 'fallback'];
const COMPLETIONS: readonly DraftCompletion[] = ['complete', 'interrupted'];

const SOURCES: readonly ReportSource[] = [
  { citationId: 'S1', sourceId: 'src_pricing', title: 'Inference provider pricing index', url: 'https://pricing.example.com/index' },
  { citationId: 'S2', sourceId: 'src_latency', title: 'Latency report 2026', url: 'https://reports.example.com/latency' },
  { citationId: 'S3', sourceId: 'src_uncited', title: 'Never cited', url: 'https://example.com/uncited' },
  { citationId: 'S10', sourceId: 'src_cache', title: 'Cache pricing', url: 'https://pricing.example.com/cache' },
];
const SOURCE_LINES = [
  '- S1: Inference provider pricing index <https://pricing.example.com/index>',
  '- S2: Latency report 2026 <https://reports.example.com/latency>',
  '- S10: Cache pricing <https://pricing.example.com/cache>',
].join('\n');
const PRIMARY_SOURCE_LEGEND = 'A source with the mark (primary source) is the origin of what it states, as the research judged it.';
const CAVEATS = ['Only two providers publish prices.', 'The latency sample covers one region.'];

const TITLE = '# Fast inference and the cost of deep research';
const SUMMARY_SENTENCE = 'Prices fell by a factor of ten in two years [S10]. Latency dropped in the same period [S2].';
const ANSWER_SENTENCE = 'Fast providers make each research run cheaper in three ways [S1].';
const ANALYSIS_SENTENCE = 'Caching changes the cost per query [S10] [S1].';
const COMPLETE_TEXT = [
  TITLE,
  '',
  '## Executive summary',
  '',
  SUMMARY_SENTENCE,
  '',
  '## Direct answer',
  '',
  ANSWER_SENTENCE,
  '',
  '## Analysis',
  '',
  ANALYSIS_SENTENCE,
].join('\n');
const INTERRUPTED_TEXT = [
  TITLE,
  '',
  '## Executive summary',
  '',
  'Prices fell by a factor of ten in two years [S10].',
  '',
  '## Direct answer',
  '',
  'Fast providers make each research run cheaper in three ways [S1] [S2], because caching cuts the',
].join('\n');

const UNCHECKED_CAVEAT = '- The claim and citation checks have not finished for this text, so no statement in this report is checked.';
const DEGRADED_CAVEAT =
  '- The selected writer did not write this report. A fallback built it from the evidence that the research captured, and it has no synthesis.';
const NOT_WRITTEN = '_Not written. Report writing stopped before this part of the report._';
const CUT = '*[Report writing was interrupted here. The text above is not complete.]*';
const INTERRUPTED_LIMITATION = 'Report writing was interrupted, so the text of the report is not complete.';
const BUDGET_LIMITATION = 'Research reached a limit on work or spend, so the evidence covers less than the question asks.';
const DEADLINE_LIMITATION = 'Research stopped at the time limit for evidence collection, so the evidence covers less than the question asks.';
const RESEARCH_DATE = ['## Research date', '', '2026-11-28 (UTC). The research ended at 2026-11-28T03:00:00.000Z.'].join('\n');
const LIMITATIONS: Record<CoverageLimitation, string> = {
  interrupted: INTERRUPTED_LIMITATION,
  budget: BUDGET_LIMITATION,
  deadline: DEADLINE_LIMITATION,
  user_finalize: 'A client ended the research before it was complete, so the evidence covers less than the question asks.',
  degraded: 'A fallback produced a part of the research result, so the evidence can cover less than the question asks.',
};

const chunk = (offset: number, text: string, version = 1): ReportChunk => ({ version, offset, text });
const draft = (patch: Partial<ReportDraft> = {}): ReportDraft => ({
  runId: RUN,
  version: 1,
  origin: 'writer',
  completion: 'complete',
  text: COMPLETE_TEXT,
  ...patch,
});
const frame = (patch: Partial<ReportFrame> = {}): ReportFrame => ({
  question: QUESTION,
  frozenAt: FROZEN,
  sources: SOURCES,
  caveats: CAVEATS,
  stopReason: 'sufficient',
  ...patch,
});
const claim = (
  text: string,
  relation: 'unsupported' | 'contradicted' = 'unsupported',
  flags: Partial<UnsupportedClaim> = {},
): UnsupportedClaim => ({ text, relation, material: true, resolved: false, ...flags });
const finished = (
  text: string,
  unsupported: readonly UnsupportedClaim[] = [],
  unknownCitations: readonly string[] = [],
): FinishedVerification => ({ status: 'finished', text, unsupported, unknownCitations });
const checked = (value: ReportDraft, sources: readonly ReportSource[] = SOURCES): ReportDraft =>
  withVerification(value, citationVerification(value, sources));

function build(value: ReportDraft, context: ReportFrame = frame()): ReportResult<ReportArtifact> {
  return buildReportArtifact(value, context, IDENTITY);
}

function artifactOf(value: ReportDraft, context: ReportFrame = frame()): ReportArtifact {
  const result = build(value, context);
  if (!result.success) throw new Error(`The artifact was not built: ${result.error.code} ${result.error.message}`);
  return result.value;
}

function failureOf(value: ReportDraft, context: ReportFrame = frame()): ReportError {
  const result = build(value, context);
  if (result.success) throw new Error('The artifact was built, and the test expected an error');
  return result.error;
}

/** The sections of a Markdown text by heading. When a heading is repeated, the first section wins. */
function sectionsOf(markdown: string, level = 2): Record<string, string> {
  const sections: Record<string, string> = {};
  for (const section of reportSections(markdown)) {
    if (section.level === level && !(section.heading in sections)) sections[section.heading] = section.content;
  }
  return sections;
}

/** The artifact as the payload of the `report.completed` event. */
function completedEvent(artifact: ReportArtifact): Record<string, unknown> {
  return {
    type: 'report.completed',
    artifactId: artifact.id,
    version: artifact.version,
    revised: artifact.revised,
    verificationStatus: artifact.verificationStatus,
  };
}

/** A generator of numbers from 0 to 1 that gives the same series for the same seed (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<Item>(items: Item[], random: () => number): Item[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

/** Freezes an object with each nested object. A function that changes a frozen object throws in strict mode. */
function deepFreeze<Value>(value: Value): Value {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

describe('drafts: acceptance 1', () => {
  test('chunks in offset order reassemble into the exact text', () => {
    const text = `# Price\n\nA model costs $0.10 per 1M tokens ${ASTRAL} 😀 [S1].`;
    // One chunk for each code point. A character outside the Basic Multilingual Plane is one chunk.
    const chunks = Array.from(text).map((piece, index) => chunk(index, piece));
    expect(reassembleDraft(1, chunks)).toEqual({ success: true, value: text });
  });

  test('chunks that arrive in another order reassemble into the same text', () => {
    const points = Array.from(COMPLETE_TEXT);
    const ordered = [chunk(0, points.slice(0, 7).join('')), chunk(7, points.slice(7, 23).join('')), chunk(23, points.slice(23).join(''))];
    expect(reassembleDraft(1, ordered)).toEqual({ success: true, value: COMPLETE_TEXT });
    expect(reassembleDraft(1, [...ordered].reverse())).toEqual({ success: true, value: COMPLETE_TEXT });
    expect(reassembleDraft(1, [ordered[2], ordered[0], ordered[1]])).toEqual({ success: true, value: COMPLETE_TEXT });
  });

  test('the offset counts code points, and each chunk counts its own code points', () => {
    const text = `ab${ASTRAL}cd${ASTRAL}${ASTRAL}e`;
    const points = Array.from(text);
    // The text has 8 code points and 11 UTF-16 code units.
    expect(text.length).toBe(11);
    const chunks = [chunk(0, points.slice(0, 2).join('')), chunk(2, points[2]), chunk(3, points.slice(3, 6).join('')), chunk(6, points.slice(6).join(''))];
    expect(reassembleDraft(1, chunks)).toEqual({ success: true, value: text });
    // An offset that counts UTF-16 code units does not give the exact text.
    expect(reassembleDraft(1, [chunk(0, 'ab'), chunk(4, `${ASTRAL}cd${ASTRAL}${ASTRAL}e`)])).toMatchObject({ success: false });
    // A chunk can end between the two halves of a character outside the Basic Multilingual Plane. The next chunk
    // starts at the sum of the code points of the chunks before it.
    const rocket = String.fromCodePoint(0x1f680);
    const halves: readonly ReportChunk[] = [chunk(0, `ab${rocket.slice(0, 1)}`), chunk(3, `${rocket.slice(1)}cd`)];
    expect(reassembleDraft(1, halves)).toEqual({ success: true, value: `ab${rocket}cd` });
  });

  test('a gap is detected with its position and its size', () => {
    expect(reassembleDraft(1, [chunk(0, 'ab'), chunk(5, 'ef')])).toEqual({
      success: false,
      error: { code: 'gap', message: 'Draft 1 is missing 3 characters at position 2.', offset: 2, missing: 3 },
    });
    // A draft that does not start at position 0 has a gap at its start.
    expect(reassembleDraft(1, [chunk(4, 'cd')])).toMatchObject({ success: false, error: { code: 'gap', offset: 0, missing: 4 } });
    // The position and the size count code points.
    expect(reassembleDraft(1, [chunk(0, `a${ASTRAL}`), chunk(4, 'c')])).toMatchObject({ success: false, error: { code: 'gap', offset: 2, missing: 2 } });
    // A chunk that arrives late closes the gap.
    expect(reassembleDraft(1, [chunk(0, 'ab'), chunk(4, 'ef'), chunk(2, 'cd')])).toEqual({ success: true, value: 'abcdef' });
    expect(reassembleDraft(1, [chunk(0, 'abc'), chunk(4, 'ef')])).toEqual({
      success: false,
      error: { code: 'gap', message: 'Draft 1 is missing 1 character at position 3.', offset: 3, missing: 1 },
    });
  });

  test('a chunk that puts other text where the draft has text is an overlap', () => {
    expect(reassembleDraft(1, [chunk(0, 'abcdef'), chunk(2, 'xy')])).toEqual({
      success: false,
      error: { code: 'overlap', message: 'A chunk of draft 1 starts at position 2, where the draft has other text.' },
    });
    expect(reassembleDraft(1, [chunk(0, 'ab'), chunk(1, 'bc')])).toEqual({ success: true, value: 'abc' });
    expect(reassembleDraft(1, [chunk(0, 'ab'), chunk(1, 'BX')])).toMatchObject({ success: false, error: { code: 'overlap' } });
  });

  test('a chunk that the draft already has changes nothing, so a replay gives the same text', () => {
    const chunks: readonly ReportChunk[] = [chunk(0, 'abc'), chunk(3, 'def')];
    expect(reassembleDraft(1, [...chunks, ...chunks])).toEqual({ success: true, value: 'abcdef' });
    // A chunk inside another chunk, and a chunk that starts where another chunk starts.
    expect(reassembleDraft(1, [chunk(0, 'abcdef'), chunk(1, 'bcde'), chunk(4, 'ef')])).toEqual({ success: true, value: 'abcdef' });
    expect(reassembleDraft(1, [chunk(0, 'abc'), chunk(0, 'abcdef')])).toEqual({ success: true, value: 'abcdef' });
    // A chunk without text has no position in the draft.
    expect(reassembleDraft(1, [chunk(0, ''), chunk(0, 'abc'), chunk(9, '')])).toEqual({ success: true, value: 'abc' });
    expect(reassembleDraft(1, [])).toEqual({ success: true, value: '' });
  });

  test('a chunk of another version is rejected, and the error names the two versions', () => {
    expect(reassembleDraft(2, [chunk(0, 'ab'), chunk(2, 'cd', 1)])).toEqual({
      success: false,
      error: { code: 'version_mismatch', message: 'A chunk has version 1 in draft 2.' },
    });
  });

  test('a chunk without text or without a valid offset is rejected', () => {
    const bad: unknown[] = [
      { version: 1, offset: 0 },
      { version: 1, offset: 0, text: undefined },
      { version: 1, offset: 0, text: 7 },
      { version: 1, offset: -1, text: 'a' },
      { version: 1, offset: 1.5, text: 'a' },
      { version: 1, offset: Number.NaN, text: 'a' },
      { version: 1, offset: Number.MAX_SAFE_INTEGER + 1, text: 'a' },
      { version: 1, offset: '0', text: 'a' },
    ];
    for (const value of bad) {
      expect(reassembleDraft(1, [value as ReportChunk]), JSON.stringify(value)).toMatchObject({ success: false, error: { code: 'invalid_chunk' } });
    }
    expect(reassembleDraft(1, [bad[0] as ReportChunk])).toEqual({
      success: false,
      error: { code: 'invalid_chunk', message: 'A chunk of draft 1 needs text and an offset that is an integer of 0 or more.' },
    });
  });

  test('each split of a text into chunks, in each order and with copies, gives the exact text again', () => {
    const text = `# 标题 😀 ${ASTRAL}\n\nPrices fell [S10] by 10 € [S2].\n| a | b |\n|---|---|\n| 1 [S1] | 2 |\n👩‍💻 [S1] ${ASTRAL}`;
    const random = seeded(20261128);
    const points = Array.from(text);
    for (let trial = 0; trial < 400; trial++) {
      const chunks: ReportChunk[] = [];
      let offset = 0;
      while (offset < points.length) {
        const end = Math.min(points.length, offset + 1 + Math.floor(random() * 6));
        const piece = points.slice(offset, end).join('');
        chunks.push(chunk(offset, piece));
        if (random() < 0.2) chunks.push(chunk(offset, ''));
        if (random() < 0.2) chunks.push(chunk(offset, piece));
        offset = end;
      }
      expect(reassembleDraft(1, shuffled(chunks, random)), `trial ${trial}`).toEqual({ success: true, value: text });
    }
  });

  test('a long draft reassembles in many chunks and in one chunk', () => {
    const text = ASTRAL.repeat(100_000) + 'x'.repeat(100_000);
    const points = Array.from(text);
    expect(points).toHaveLength(200_000);
    const many = Array.from({ length: 20_000 }, (_, index) => chunk(index * 10, points.slice(index * 10, index * 10 + 10).join('')));
    expect(reassembleDraft(1, many)).toEqual({ success: true, value: text });
    expect(reassembleDraft(1, [chunk(0, text)])).toEqual({ success: true, value: text });
  });

  test('draftFromChunks makes a draft that is not verified, and it passes an error of the chunks through', () => {
    const input = { runId: RUN, version: 4, origin: 'writer' as const, completion: 'complete' as const, chunks: [chunk(0, 'ab', 4), chunk(2, 'cd', 4)] };
    const result = draftFromChunks(input);
    expect(result).toEqual({ success: true, value: { runId: RUN, version: 4, origin: 'writer', completion: 'complete', text: 'abcd' } });
    if (!result.success) return;
    expect(verificationStatus(result.value)).toBe('unverified');
    expect(reportLabels(result.value)).toEqual(['unverified']);
    expect(draftFromChunks({ ...input, chunks: [chunk(0, 'ab', 3)] })).toMatchObject({ success: false, error: { code: 'version_mismatch' } });
    expect(draftFromChunks({ ...input, completion: 'interrupted' })).toMatchObject({ success: true, value: { completion: 'interrupted' } });
  });
});

describe('verification status: acceptance 2', () => {
  const HEDGED_SENTENCE = 'Prices may have fallen in two years [S10]. Latency dropped in the same period [S2].';
  const HEDGED_TEXT = COMPLETE_TEXT.replace(SUMMARY_SENTENCE, HEDGED_SENTENCE);
  interface Case {
    readonly result: VerificationResult | undefined;
    readonly complete: ReportVerificationStatus;
    readonly interrupted: ReportVerificationStatus;
    readonly rejected?: ReportErrorCode;
  }
  const CASES: Record<string, Case> = {
    none: { result: undefined, complete: 'unverified', interrupted: 'unverified' },
    pending: { result: { status: 'pending' }, complete: 'pending', interrupted: 'pending' },
    clean: { result: finished(COMPLETE_TEXT), complete: 'verified', interrupted: 'partial' },
    hedged: { result: finished(HEDGED_TEXT, [claim(SUMMARY_SENTENCE, 'unsupported', { resolved: true })]), complete: 'verified', interrupted: 'partial' },
    minor: { result: finished(COMPLETE_TEXT, [claim(ANALYSIS_SENTENCE, 'unsupported', { material: false })]), complete: 'verified', interrupted: 'partial' },
    material: { result: finished(COMPLETE_TEXT, [claim(SUMMARY_SENTENCE)]), complete: 'partial', interrupted: 'partial' },
    contradicted: { result: finished(COMPLETE_TEXT, [claim(SUMMARY_SENTENCE, 'contradicted')]), complete: 'partial', interrupted: 'partial' },
    unknownCitation: {
      result: finished(COMPLETE_TEXT.replace('[S10]', '[S99]'), [], ['[S99]']),
      complete: 'partial',
      interrupted: 'partial',
      rejected: 'unknown_citation',
    },
  };
  const draftsOf = (): [string, string, ReportDraft, ReportVerificationStatus][] =>
    Object.entries(CASES).flatMap(([name, example]) =>
      ORIGINS.flatMap((origin) =>
        COMPLETIONS.map((completion): [string, string, ReportDraft, ReportVerificationStatus] => {
          const value = draft({ origin, completion, ...(example.result === undefined ? {} : { verification: example.result }) });
          return [name, `${origin} ${completion}`, value, completion === 'complete' ? example.complete : example.interrupted];
        }),
      ),
    );

  test('the status of a draft follows its result and its completion, for each origin', () => {
    for (const [name, shape, value, expected] of draftsOf()) {
      expect(verificationStatus(value), `${name}: ${shape}`).toBe(expected);
    }
  });

  test('the report is verified only when the result is finished, no material unsupported claim is open and the text is complete', () => {
    for (const [name, shape, value, expected] of draftsOf()) {
      const label = `${name}: ${shape}`;
      const result = build(value);
      if (CASES[name].rejected !== undefined) {
        expect(result, label).toMatchObject({ success: false, error: { code: CASES[name].rejected } });
        continue;
      }
      expect(result.success, `${label}: ${JSON.stringify(result)}`).toBe(true);
      if (!result.success) continue;
      // This is the gate of spec.md §13.5: a pending verification or an unresolved material unsupported claim
      // never gives a report that is verified.
      expect(result.value.verificationStatus === 'verified', label).toBe(expected === 'verified');
      const event = safeParseContract(RunEventPayloadSchema, completedEvent(result.value));
      expect(event.success, label).toBe(true);
      if (event.success) expect(event.data, label).toMatchObject({ type: 'report.completed', verificationStatus: result.value.verificationStatus });
    }
  });

  test('a draft with a pending result is not verified: the report is partial and it has the label unverified', () => {
    const pending = draft({ verification: { status: 'pending' } });
    expect(reportLabels(pending)).toEqual(['unverified']);
    const artifact = artifactOf(pending);
    expect(artifact.verificationStatus).toBe('partial');
    expect(artifact.revised).toBe(false);
    expect(artifact.markdown).toContain(UNCHECKED_CAVEAT);
    expect(artifact.markdown).toContain(`${TITLE}\n\n## Executive summary`);
    // A fallback with a pending result has the two labels, and the degraded caveat comes first in Caveats.
    expect(reportLabels({ ...pending, origin: 'fallback' })).toEqual(['degraded', 'unverified']);
    expect(sectionsOf(artifactOf({ ...pending, origin: 'fallback' }).markdown)[REPORT_HEADINGS.caveats]).toContain(`${DEGRADED_CAVEAT}\n${UNCHECKED_CAVEAT}`);
    expect(artifactOf({ ...pending, origin: 'fallback' }).markdown).toContain(`${TITLE}\n\n## Executive summary`);
  });

  test('a result that arrives later replaces the result before it', () => {
    const clean = checked(draft());
    expect(verificationStatus(clean)).toBe('verified');
    // A pass that starts again puts the text back into the state pending.
    const again = withVerification(clean, { status: 'pending' });
    expect(verificationStatus(again)).toBe('pending');
    expect(reportLabels(again)).toEqual(['unverified']);
    expect(artifactOf(again).verificationStatus).toBe('partial');
    // A result of an unknown shape is not a verification.
    const broken = withVerification(clean, { status: 'failed' } as unknown as VerificationResult);
    expect(verificationStatus(broken)).toBe('unverified');
  });

  test('an unresolved material unsupported claim makes the report partial, with a caveat for each claim', () => {
    const unsupported = draft({ verification: finished(COMPLETE_TEXT, [claim(SUMMARY_SENTENCE), claim(ANSWER_SENTENCE)]) });
    expect(verificationStatus(unsupported)).toBe('partial');
    expect(reportLabels(unsupported)).toEqual([]);
    const artifact = artifactOf(unsupported);
    expect(artifact.verificationStatus).toBe('partial');
    expect(artifact.markdown).toContain(`${TITLE}\n\n## Executive summary`);
    expect(artifact.markdown).not.toContain(UNCHECKED_CAVEAT);
    const caveats = sectionsOf(artifact.markdown)[REPORT_HEADINGS.caveats];
    expect(caveats).toBe(
      [
        '- The cited evidence does not support this statement: "Prices fell by a factor of ten in two years \\[S10\\]. Latency dropped in the same period \\[S2\\].".',
        '- The cited evidence does not support this statement: "Fast providers make each research run cheaper in three ways \\[S1\\].".',
        ...CAVEATS.map((caveat) => `- ${caveat}`),
      ].join('\n'),
    );
    // The text of the draft still has the claims. The pass did not patch them.
    expect(artifact.markdown).toContain(SUMMARY_SENTENCE);
    // A claim that the evidence contradicts has its own sentence.
    const contradicted = artifactOf(draft({ verification: finished(COMPLETE_TEXT, [claim(ANSWER_SENTENCE, 'contradicted')]) }));
    expect(sectionsOf(contradicted.markdown)[REPORT_HEADINGS.caveats]).toContain(
      '- The cited evidence contradicts this statement: "Fast providers make each research run cheaper in three ways \\[S1\\].".',
    );
    expect(contradicted.verificationStatus).toBe('partial');
    // A minor claim that stays open does not make the report partial.
    const minor = artifactOf(draft({ verification: finished(COMPLETE_TEXT, [claim(ANALYSIS_SENTENCE, 'unsupported', { material: false })]) }));
    expect(minor.verificationStatus).toBe('verified');
  });

  test('a claim that the pass hedged or removed does not block verification, and the report counts the claims', () => {
    const one = checked(draft()).verification;
    const hedged = draft({ verification: finished(HEDGED_TEXT, [claim(SUMMARY_SENTENCE, 'unsupported', { resolved: true })]) });
    expect(verificationStatus(hedged)).toBe('verified');
    expect(reportRevised(hedged)).toBe(true);
    const artifact = artifactOf(hedged);
    expect(artifact).toEqual({ id: IDENTITY.id, runId: RUN, version: 1, markdown: artifact.markdown, verificationStatus: 'verified', revised: true, createdAt: NOW });
    expect(artifact.markdown).toContain(HEDGED_SENTENCE);
    expect(artifact.markdown).not.toContain(SUMMARY_SENTENCE);
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.caveats]).toBe(
      ['- The checks hedged or removed 1 statement that the cited evidence did not support.', ...CAVEATS.map((caveat) => `- ${caveat}`)].join('\n'),
    );
    const two = draft({
      verification: finished(HEDGED_TEXT, [claim(SUMMARY_SENTENCE, 'unsupported', { resolved: true }), claim(ANALYSIS_SENTENCE, 'contradicted', { resolved: true })]),
    });
    expect(sectionsOf(artifactOf(two).markdown)[REPORT_HEADINGS.caveats]).toContain('- The checks hedged or removed 2 statements that the cited evidence did not support.');
    expect(one).toEqual(finished(COMPLETE_TEXT));
  });

  test('reportText and reportRevised follow the result of the verification', () => {
    const unchecked = draft();
    expect(reportText(unchecked)).toBe(COMPLETE_TEXT);
    expect(reportRevised(unchecked)).toBe(false);
    const same = checked(unchecked);
    expect(reportText(same)).toBe(COMPLETE_TEXT);
    expect(reportRevised(same)).toBe(false);
    const changed = draft({ verification: finished(HEDGED_TEXT) });
    expect(reportText(changed)).toBe(HEDGED_TEXT);
    expect(reportRevised(changed)).toBe(true);
    // The text of the draft does not change when a result is attached.
    expect(changed.text).toBe(COMPLETE_TEXT);
    expect(unchecked.verification).toBeUndefined();
  });

  test('citationVerification runs the citation checks of the report domain and finds nothing unsupported', () => {
    const value = draft({ text: COMPLETE_TEXT.replace('[S10]', '[S99]') });
    expect(citationVerification(value, SOURCES)).toEqual(finished(value.text, [], ['[S99]']));
    expect(verificationStatus(withVerification(value, citationVerification(value, SOURCES)))).toBe('partial');
    expect(verificationStatus(withVerification(draft(), citationVerification(draft(), SOURCES)))).toBe('verified');
  });

  test('unresolvedMaterialClaims returns the material claims that the pass did not resolve', () => {
    const result = finished(COMPLETE_TEXT, [
      claim('a', 'unsupported', { material: true, resolved: false }),
      claim('b', 'unsupported', { material: true, resolved: true }),
      claim('c', 'contradicted', { material: false, resolved: false }),
      claim('d', 'contradicted', { material: true, resolved: false }),
    ]);
    expect(unresolvedMaterialClaims(result).map((entry) => entry.text)).toEqual(['a', 'd']);
    expect(unresolvedMaterialClaims(finished('text'))).toEqual([]);
  });
});

describe('interrupted drafts: acceptance 3', () => {
  const interrupted = (patch: Partial<ReportDraft> = {}): ReportDraft => draft({ completion: 'interrupted', text: INTERRUPTED_TEXT, ...patch });
  const interruptedFrame = (): ReportFrame => frame({ stopReason: 'deadline' });

  test('an interrupted draft is unverified until a result checks it', () => {
    const value = interrupted();
    expect(verificationStatus(value)).toBe('unverified');
    expect(reportLabels(value)).toEqual(['unverified']);
    // A fallback is not interrupted, but the completion decides in each case.
    expect(reportLabels({ ...value, origin: 'fallback' })).toEqual(['degraded', 'unverified']);
  });

  test('the artifact of an interrupted draft is partial, lists the caveats at the end and marks the cut', () => {
    const artifact = artifactOf(interrupted(), interruptedFrame());
    expect(artifact.verificationStatus).toBe('partial');
    expect(artifact.revised).toBe(false);
    expect(artifact.markdown).toBe(
      [
        TITLE,
        '',
        '## Executive summary',
        '',
        'Prices fell by a factor of ten in two years [S10].',
        '',
        '## Direct answer',
        '',
        'Fast providers make each research run cheaper in three ways [S1] [S2], because caching cuts the',
        '',
        CUT,
        '',
        '## Caveats',
        '',
        UNCHECKED_CAVEAT,
        ...CAVEATS.map((caveat) => `- ${caveat}`),
        '',
        '## Coverage limitation',
        '',
        `- ${INTERRUPTED_LIMITATION}`,
        `- ${DEADLINE_LIMITATION}`,
        '',
        '## Sources',
        '',
        SOURCE_LINES,
        '',
        RESEARCH_DATE,
        '',
      ].join('\n'),
    );
    // The event never says that an unchecked draft is verified.
    expect(safeParseContract(RunEventPayloadSchema, completedEvent(artifact))).toMatchObject({
      success: true,
      data: { type: 'report.completed', verificationStatus: 'partial', revised: false },
    });
  });

  test('an interrupted draft is not verified after the citation checks pass, and it loses the label unverified', () => {
    const value = checked(interrupted());
    expect(verificationStatus(value)).toBe('partial');
    expect(reportLabels(value)).toEqual([]);
    const artifact = artifactOf(value, frame());
    expect(artifact.verificationStatus).toBe('partial');
    expect(artifact.markdown).not.toContain(UNCHECKED_CAVEAT);
    // The report states in its limitation section and cut mark that it is not complete.
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.coverageLimitation]).toBe(`- ${INTERRUPTED_LIMITATION}`);
    expect(artifact.markdown).toContain(CUT);
  });

  test('a blank required section of an interrupted draft gets a notice under its heading', () => {
    const text = [TITLE, '', '## Executive summary', '', 'Prices fell [S10].', '', '## Direct answer', '', '## Analysis', '', 'More [S1].'].join('\n');
    const artifact = artifactOf(interrupted({ text }));
    expect(artifact.markdown).toContain(['## Direct answer', '', NOT_WRITTEN, '', '## Analysis'].join('\n'));
    expect(artifact.markdown).toContain('## Executive summary\n\nPrices fell [S10].');
    expect(artifact.markdown.split(NOT_WRITTEN)).toHaveLength(2);
    // A blank section that has an empty line before the next heading gets the notice also.
    const spaced = artifactOf(interrupted({ text: text.replace('## Direct answer\n\n## Analysis', '## Direct answer\n\n\n## Analysis') }));
    expect(spaced.markdown).toContain(['## Direct answer', '', NOT_WRITTEN, '', '', '## Analysis'].join('\n'));
  });

  test('a required section that an interrupted draft does not have gets a notice section at the end', () => {
    const text = [TITLE, '', '## Executive summary', '', 'Prices fell [S10].', '', '## Analysis', '', ''].join('\n');
    const artifact = artifactOf(interrupted({ text }), frame());
    const sections = sectionsOf(artifact.markdown);
    expect(sections[REPORT_HEADINGS.directAnswer]).toBe(NOT_WRITTEN);
    expect(artifact.markdown).toContain([CUT, '', '## Direct answer', '', NOT_WRITTEN, '', '## Caveats'].join('\n'));
    // The order of the sections: the cut, the notices, the caveats, the limitation, the sources, the research date.
    const order = reportSections(artifact.markdown)
      .filter((section) => section.level === 2)
      .map((section) => section.heading);
    expect(order.slice(order.indexOf('Analysis'))).toEqual(['Analysis', 'Direct answer', 'Caveats', 'Coverage limitation', 'Sources', 'Research date']);
    expect(order.slice(0, order.indexOf('Analysis'))).toEqual(['Executive summary']);
  });

  test('the edits of the report domain apply in the order of their positions', () => {
    // A section that the report domain removes comes before a blank required section.
    const text = [TITLE, '', '## Research date', '', '2024-01-01', '', '## Executive summary', '', 'Prices fell [S10].', '', '## Direct answer', '', '## After', '', 'Text [S2].'].join('\n');
    const artifact = artifactOf(interrupted({ text }), frame());
    expect(artifact.markdown).not.toContain('2024-01-01');
    expect(artifact.markdown).toContain('## Direct answer\n\n' + NOT_WRITTEN + '\n\n## After\n\nText [S2].');
    expect(artifact.markdown).toContain(`${TITLE}\n\n## Executive summary\n\nPrices fell [S10].`);
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.coverageLimitation]).toBe(`- ${INTERRUPTED_LIMITATION}`);
  });

  test('an interrupted draft without a title gets the question as its title', () => {
    const text = INTERRUPTED_TEXT.replace(`${TITLE}\n\n`, '');
    const artifact = artifactOf(interrupted({ text }), frame({ question: 'Why is inference so *cheap* `now`? [S99]' }));
    expect(artifact.markdown.split('\n').slice(0, 3)).toEqual(['# Why is inference so \\*cheap\\* \\`now\\`? \\[S99\\]', '', '## Executive summary']);
    expect(sectionsOf(artifact.markdown, 1)).toEqual({
      'Why is inference so \\*cheap\\* \\`now\\`? \\[S99\\]': '',
    });
  });

  test('an interrupted draft that ends in an open code block gets the closing fence, and the code block hides no report', () => {
    const text = [TITLE, '', '## Executive summary', '', 'Prices fell [S10].', '', '## Direct answer', '', 'A query:', '', '```sql', 'SELECT [S99] FROM prices WHERE id = [S1]'].join('\n');
    const artifact = artifactOf(interrupted({ text }), frame());
    expect(artifact.markdown).toContain(['```sql', 'SELECT [S99] FROM prices WHERE id = [S1]', '', '```', '', CUT].join('\n'));
    // The brackets in the code block are not citations.
    expect(checkCitations(artifact.markdown, SOURCES)).toEqual({ cited: ['S10'], unresolved: [] });
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.sources]).toBe('- S10: Cache pricing <https://pricing.example.com/cache>');
    // A fence of tildes closes with tildes, and a longer fence closes with its own length.
    const tilde = artifactOf(interrupted({ text: text.replace('```sql', '~~~~') }));
    expect(tilde.markdown).toContain(['id = [S1]', '', '~~~~', '', CUT].join('\n'));
    expect(artifactOf(interrupted({ text: text.replace('```sql', '````') })).markdown).toContain(['id = [S1]', '', '````', '', CUT].join('\n'));
  });
});

describe('fallback reports: acceptance 4', () => {
  const snapshot = (id: string, title: string, url: string): SourceSnapshot => ({
    id,
    runId: RUN,
    url,
    canonicalUrl: url,
    title,
    retrievedAt: FROZEN,
    provider: 'fixture',
    captureType: 'search_excerpt',
    contentHash: `hash_${id}`,
    contentRef: `content/${RUN}/${id}`,
  });
  const researchClaim = (
    id: string,
    text: string,
    status: ResearchDossier['claims'][number]['status'],
    requiredQuestionIds: readonly string[],
    patch: Partial<ResearchDossier['claims'][number]> = {},
  ): ResearchDossier['claims'][number] => ({
    id,
    runId: RUN,
    version: 1,
    text,
    kind: 'fact',
    status,
    requiredQuestionIds: [...requiredQuestionIds],
    branchIds: [],
    evidenceIds: [],
    contradictionGroupIds: [],
    ...patch,
  });
  const PRICE = 'What is the price per *token*?';
  const PRICE_HEADING = '### What is the price per \\*token\\*?';
  const LIMITS = 'What are the rate limits?';
  const REGION = 'Which region is cheapest?';
  const A_LINE = '- Provider A costs $0.10 per 1M tokens. (\\*batch\\* mode; as of 2026-11) [S2]';
  const B_LINE = '- Provider B costs $0.08 per 1M tokens. [S1] [S2]';
  const FOUNDED_LINE = '- Provider A was \\*founded\\* in 2019. [S1]';
  const sources = [
    snapshot('src_b', 'Provider B pricing', 'https://b.example.com/pricing'),
    snapshot('src_a', 'Provider A _pricing_ [2026]', 'https://a.example.com/pricing'),
  ];
  const dossier = (patch: Partial<ResearchDossier> = {}): ResearchDossier => ({
    runId: RUN,
    version: 1,
    frozenAt: FROZEN,
    question: FALLBACK_QUESTION,
    plan: {
      question: FALLBACK_QUESTION,
      requiredQuestions: [
        { id: 'q_price', text: PRICE, importance: 2 },
        { id: 'q_limits', text: LIMITS, importance: 1 },
        { id: 'q_region', text: REGION, importance: 1 },
      ],
      branches: [],
    },
    claims: [
      researchClaim('c_a', 'Provider A costs $0.10 per 1M tokens.', 'supported', ['q_price'], { qualifiers: ['*batch* mode'], asOf: '2026-11' }),
      researchClaim('c_b', 'Provider B costs $0.08 per 1M tokens.', 'supported', ['q_price', 'q_limits']),
      researchClaim('c_open', 'Provider C will cut prices.', 'open', ['q_limits']),
      researchClaim('c_contested', 'Provider B changed its price twice.', 'contested', ['q_limits']),
      researchClaim('c_refuted', 'Provider A is free.', 'refuted', ['q_price']),
      // The passage of this claim is from a source that the dossier does not have.
      researchClaim('c_dangling', 'Provider D costs $0.20 per 1M tokens.', 'supported', ['q_region']),
      // A supported claim with no link to a passage.
      researchClaim('c_unlinked', 'Provider E answers in 2 s.', 'supported', ['q_region']),
      researchClaim('c_founded', 'Provider A was *founded* in 2019.', 'supported', []),
    ],
    passages: [
      { id: 'p_a', sourceId: 'src_a', text: 'A costs $0.10 per 1M tokens.' },
      { id: 'p_b', sourceId: 'src_b', text: 'B costs $0.08 per 1M tokens.' },
      { id: 'p_lost', sourceId: 'src_gone', text: 'D costs $0.20 per 1M tokens.' },
    ],
    links: [
      { claimId: 'c_a', passageId: 'p_a', relation: 'supports' },
      // A second link to the same passage gives no second citation.
      { claimId: 'c_a', passageId: 'p_a', relation: 'supports' },
      // A passage that contradicts a claim does not give a citation.
      { claimId: 'c_a', passageId: 'p_b', relation: 'contradicts' },
      // The links of the claim name S2 before S1. The citations are in the order of their number.
      { claimId: 'c_b', passageId: 'p_a', relation: 'supports' },
      { claimId: 'c_b', passageId: 'p_b', relation: 'supports' },
      { claimId: 'c_b', passageId: 'p_b', relation: 'insufficient' },
      { claimId: 'c_contested', passageId: 'p_a', relation: 'supports' },
      { claimId: 'c_dangling', passageId: 'p_lost', relation: 'supports' },
      // A claim that answers no required question.
      { claimId: 'c_founded', passageId: 'p_b', relation: 'supports' },
    ],
    sources,
    contradictionGroups: [],
    unresolved: [{ description: 'The 2027 price list is not public.', importance: 1 }],
    coverage: [
      { requiredQuestionId: 'q_price', state: 'covered' },
      { requiredQuestionId: 'q_limits', state: 'partial' },
      { requiredQuestionId: 'q_region', state: 'missing' },
    ],
    citations: citationIndexFor(sources),
    verdicts: [],
    stopReason: 'budget',
    ...patch,
  });

  test('the citation index of a fallback report is deterministic: S1, S2 and so on in the order of the dossier', () => {
    expect(sourcesFromDossier(dossier())).toEqual([
      { citationId: 'S1', sourceId: 'src_b', title: 'Provider B pricing', url: 'https://b.example.com/pricing', canonicalUrl: 'https://b.example.com/pricing' },
      { citationId: 'S2', sourceId: 'src_a', title: 'Provider A _pricing_ [2026]', url: 'https://a.example.com/pricing', canonicalUrl: 'https://a.example.com/pricing' },
    ]);
    expect(sourcesFromDossier(dossier())).toEqual(sourcesFromDossier(dossier()));
  });

  test('two captures of one page are one source of a report, and a passage of each capture cites it', () => {
    // A search answer states the page of provider A again, with another excerpt and a tracked link.
    const later = { ...snapshot('src_a_later', 'Provider A pricing, a later excerpt', 'https://a.example.com/pricing?ref=search'), canonicalUrl: 'https://a.example.com/pricing' };
    const captured = [...sources, later];
    const base = dossier();
    const twice = dossier({
      sources: captured,
      citations: citationIndexFor(captured),
      claims: [...base.claims, researchClaim('c_again', 'Provider A published its price again.', 'supported', [])],
      passages: [...base.passages, { id: 'p_a_later', sourceId: 'src_a_later', text: 'A published its price again.' }],
      links: [...base.links, { claimId: 'c_again', passageId: 'p_a_later', relation: 'supports' }],
    });
    // The source of the report is the first capture of the page: its identifier, its title and its captured link.
    expect(sourcesFromDossier(twice)).toEqual(sourcesFromDossier(base));
    // A passage of the second capture cites the page with the identifier of the first.
    expect(claimLinksByClaim(twice).get('c_again')).toEqual({ supports: [{ passageId: 'p_a_later', citation: 'S2' }], contradicts: [] });
    // The fallback report cites the claim with that identifier, its summary counts the page once, and its source list
    // states the page once.
    const report = buildFallbackReport(twice, 1, IDENTITY);
    expect(report.success, report.success ? '' : report.error.message).toBe(true);
    if (!report.success) return;
    expect(report.value.markdown).toContain('- Provider A published its price again. [S2]');
    expect(report.value.markdown).toContain('from 2 sources.');
    expect(report.value.markdown).toContain(
      ['## Sources', '', '- S1: Provider B pricing <https://b.example.com/pricing>', '- S2: Provider A \\_pricing\\_ \\[2026\\] <https://a.example.com/pricing>'].join('\n'),
    );
  });

  test('a dossier that an older build froze keeps its identifiers, because a draft of that time cites them', () => {
    // An older build gave each capture its own identifier, and a citation had no canonical link.
    const later = snapshot('src_a_later', 'Provider A pricing, a later excerpt', 'https://a.example.com/pricing');
    const captured = [...sources, later];
    const older = dossier({
      sources: captured,
      citations: captured.map((source, index) => ({ citationId: `S${index + 1}`, sourceId: source.id, title: source.title, url: source.url })),
    });
    expect(sourcesFromDossier(older)).toEqual([
      { citationId: 'S1', sourceId: 'src_b', title: 'Provider B pricing', url: 'https://b.example.com/pricing' },
      { citationId: 'S2', sourceId: 'src_a', title: 'Provider A _pricing_ [2026]', url: 'https://a.example.com/pricing' },
      { citationId: 'S3', sourceId: 'src_a_later', title: 'Provider A pricing, a later excerpt', url: 'https://a.example.com/pricing' },
    ]);
  });

  test('a fallback draft is built from the supported claims that a captured source supports, and it is degraded', () => {
    const result = buildFallbackDraft(dossier(), 2);
    expect(result).toEqual({
      success: true,
      value: {
        runId: RUN,
        version: 2,
        origin: 'fallback',
        completion: 'complete',
        text: [
          `# ${FALLBACK_TITLE}`,
          '',
          '## Executive summary',
          '',
          'The captured evidence supports 3 claims from 2 sources. It has evidence for 2 of 3 required questions. A fallback built this report from the claims one by one. It does not synthesize them.',
          '',
          A_LINE,
          B_LINE,
          FOUNDED_LINE,
          '',
          '## Direct answer',
          '',
          'Each statement below cites the sources that support it.',
          '',
          PRICE_HEADING,
          '',
          A_LINE,
          B_LINE,
          '',
          `### ${LIMITS}`,
          '',
          B_LINE,
          '',
          '### Other supported claims',
          '',
          FOUNDED_LINE,
          '',
        ].join('\n'),
      },
    });
    if (!result.success) return;
    expect(verificationStatus(result.value)).toBe('unverified');
    expect(reportLabels(result.value)).toEqual(['degraded', 'unverified']);
    // Claims that are open, contested or refuted, and claims without a passage from a captured source, are not in the
    // report.
    expect(result.value.text).not.toContain('Provider C');
    expect(result.value.text).not.toContain('Provider D');
    expect(result.value.text).not.toContain('Provider E');
    expect(result.value.text).not.toContain('twice');
    expect(result.value.text).not.toContain('is free');
    expect(result.value.text).not.toContain('### Which region is cheapest?');
  });

  test('a shared first claim appears once in the fallback summary and under both questions', () => {
    const base = dossier();
    const claims = base.claims.map((claim) =>
      claim.id === 'c_a' ? { ...claim, requiredQuestionIds: ['q_price', 'q_limits'] } : claim,
    );
    const built = buildFallbackReport({
      ...base,
      plan: { ...base.plan, requiredQuestions: base.plan.requiredQuestions.slice(0, 2) },
      claims,
      coverage: base.coverage.slice(0, 2),
    }, 1, IDENTITY);
    if (!built.success) throw new Error(built.error.message);

    const summary = sectionsOf(built.value.markdown)[REPORT_HEADINGS.executiveSummary];
    expect(summary).toBe([
      'The captured evidence supports 3 claims from 2 sources. It has evidence for 2 of 2 required questions. A fallback built this report from the claims one by one. It does not synthesize them.',
      '',
      A_LINE,
      FOUNDED_LINE,
    ].join('\n'));
    const answers = sectionsOf(built.value.markdown, 3);
    expect(answers[PRICE_HEADING.slice(4)]).toBe(`${A_LINE}\n${B_LINE}`);
    expect(answers[LIMITS]).toBe(`${A_LINE}\n${B_LINE}`);
  });

  test('the line of a claim that two questions share stays at the first question, also when a question comes between', () => {
    const base = dossier();
    const claims = base.claims.map((claim) =>
      claim.id === 'c_a' ? { ...claim, requiredQuestionIds: ['q_price', 'q_region'] } : claim,
    );
    const built = buildFallbackReport({
      ...base,
      claims,
      coverage: [base.coverage[0], base.coverage[1], { requiredQuestionId: 'q_region', state: 'covered' }],
    }, 1, IDENTITY);
    if (!built.success) throw new Error(built.error.message);

    // The questions on price and on region have the same first claim. The question on rate limits comes between them.
    const summary = sectionsOf(built.value.markdown)[REPORT_HEADINGS.executiveSummary];
    expect(summary).toBe([
      'The captured evidence supports 3 claims from 2 sources. It has evidence for 3 of 3 required questions. A fallback built this report from the claims one by one. It does not synthesize them.',
      '',
      A_LINE,
      B_LINE,
      FOUNDED_LINE,
    ].join('\n'));
    // The direct answer keeps the claim under each question that it answers.
    const answers = sectionsOf(built.value.markdown, 3);
    expect(answers[PRICE_HEADING.slice(4)]).toBe(`${A_LINE}\n${B_LINE}`);
    expect(answers[LIMITS]).toBe(B_LINE);
    expect(answers[REGION]).toBe(A_LINE);
  });

  // A summary with one line keeps its citation in the two shapes that give one line. The first shape is that of the
  // record of the ninth review: one claim answers two questions.
  for (const [shape, questionIds, coverage] of [
    ['two questions', ['q_price', 'q_limits'], 'It has evidence for 2 of 2 required questions.'],
    ['one question', ['q_price'], 'It has evidence for 1 of 1 required question.'],
  ] as const) {
    test(`a report with one claim that answers ${shape} has one line in its summary, and the line under each question`, () => {
      const base = dossier();
      const line = '- Provider A costs $0.10 per 1M tokens. [S2]';
      const built = buildFallbackReport(
        dossier({
          plan: { question: FALLBACK_QUESTION, requiredQuestions: base.plan.requiredQuestions.slice(0, questionIds.length), branches: [] },
          claims: [researchClaim('c_only', 'Provider A costs $0.10 per 1M tokens.', 'supported', questionIds)],
          links: [{ claimId: 'c_only', passageId: 'p_a', relation: 'supports' }],
          coverage: questionIds.map((requiredQuestionId) => ({ requiredQuestionId, state: 'covered' as const })),
        }),
        1,
        IDENTITY,
      );
      if (!built.success) throw new Error(built.error.message);

      const sections = sectionsOf(built.value.markdown);
      expect(sections[REPORT_HEADINGS.executiveSummary]).toBe(
        [`The captured evidence supports 1 claim from 1 source. ${coverage} A fallback built this report from the claims one by one. It does not synthesize them.`, '', line].join('\n'),
      );
      // The direct answer has the claim under each question that it answers.
      const answers = sectionsOf(built.value.markdown, 3);
      expect(answers[PRICE_HEADING.slice(4)]).toBe(line);
      if (questionIds.length === 2) expect(answers[LIMITS]).toBe(line);
      else expect(Object.keys(answers)).toEqual([PRICE_HEADING.slice(4)]);
      expect(built.value.verificationStatus).toBe('verified');
    });
  }

  test('a fallback draft that has no supported claim with a captured source is an error, not an unsourced report', () => {
    expect(buildFallbackDraft(dossier({ claims: [] }), 1)).toEqual({
      success: false,
      error: { code: 'no_evidence', message: 'The dossier has no supported claim with a captured source, so a fallback report would be unsourced.' },
    });
    expect(buildFallbackDraft(dossier({ claims: [researchClaim('c_open', 'x', 'open', []), researchClaim('c_contested', 'y', 'contested', ['q_price'])] }), 1)).toMatchObject({
      success: false,
      error: { code: 'no_evidence' },
    });
    // Each supported claim points to a source that the dossier does not have, or to no passage.
    expect(buildFallbackDraft(dossier({ claims: [researchClaim('c_dangling', 'd', 'supported', []), researchClaim('c_unlinked', 'e', 'supported', [])] }), 1)).toMatchObject({
      success: false,
      error: { code: 'no_evidence' },
    });
    expect(buildFallbackDraft(dossier({ links: [] }), 1)).toMatchObject({ success: false, error: { code: 'no_evidence' } });
    expect(buildFallbackReport(dossier({ claims: [] }), 1, IDENTITY)).toMatchObject({ success: false, error: { code: 'no_evidence' } });
  });

  test('a fallback report is verified only after the same citation checks pass', () => {
    const unchecked = buildFallbackDraft(dossier(), 1);
    if (!unchecked.success) throw new Error(unchecked.error.message);
    // Before the checks, the report is unverified, so its artifact is partial.
    const before = artifactOf(unchecked.value);
    expect(before.verificationStatus).toBe('partial');
    expect(sectionsOf(before.markdown)[REPORT_HEADINGS.caveats]).toContain(DEGRADED_CAVEAT);
    expect(sectionsOf(before.markdown)[REPORT_HEADINGS.caveats]).toContain(UNCHECKED_CAVEAT);
    // An index that does not resolve each citation of the report fails the citation checks.
    const incomplete = [sourcesFromDossier(dossier())[0]];
    const failing = withVerification(unchecked.value, citationVerification(unchecked.value, incomplete));
    expect(verificationStatus(failing)).toBe('partial');
    expect(reportLabels(failing)).toEqual(['degraded']);
    expect(failureOf(failing, frame({ sources: incomplete }))).toMatchObject({ code: 'unknown_citation', citations: ['[S2]'] });
    // The same checks as for a report of a writer pass, and the report is verified.
    const passing = withVerification(unchecked.value, citationVerification(unchecked.value, SOURCES.concat(sourcesFromDossier(dossier()))));
    expect(verificationStatus(passing)).toBe('verified');
    expect(verificationStatus(checked(unchecked.value, SOURCES.concat(sourcesFromDossier(dossier()))))).toBe('verified');
    // The artifact of the fallback report.
    const built = buildFallbackReport(dossier(), 1, IDENTITY);
    expect(built.success, JSON.stringify(built)).toBe(true);
    if (!built.success) return;
    expect(built.value).toEqual({ id: IDENTITY.id, runId: RUN, version: 1, markdown: built.value.markdown, verificationStatus: 'verified', revised: false, createdAt: NOW });
    expect(built.value.markdown).toBe(
      [
        `# ${FALLBACK_TITLE}`,
        '',
        '## Executive summary',
        '',
        'The captured evidence supports 3 claims from 2 sources. It has evidence for 2 of 3 required questions. A fallback built this report from the claims one by one. It does not synthesize them.',
        '',
        A_LINE,
        B_LINE,
        FOUNDED_LINE,
        '',
        '## Direct answer',
        '',
        'Each statement below cites the sources that support it.',
        '',
        PRICE_HEADING,
        '',
        A_LINE,
        B_LINE,
        '',
        `### ${LIMITS}`,
        '',
        B_LINE,
        '',
        '### Other supported claims',
        '',
        FOUNDED_LINE,
        '',
        '## Caveats',
        '',
        DEGRADED_CAVEAT,
        `- The evidence partly answers the required question "${LIMITS}".`,
        `- No captured evidence answers the required question "${REGION}".`,
        '- The 2027 price list is not public.',
        '- The evidence disagrees on this claim: "Provider B changed its price twice.".',
        '',
        '## Coverage limitation',
        '',
        `- ${BUDGET_LIMITATION}`,
        '',
        '## Sources',
        '',
        '- S1: Provider B pricing <https://b.example.com/pricing>',
        '- S2: Provider A \\_pricing\\_ \\[2026\\] <https://a.example.com/pricing>',
        '',
        RESEARCH_DATE,
        '',
      ].join('\n'),
    );
    expect(built.value.markdown).not.toContain(UNCHECKED_CAVEAT);
  });

  test('a fallback report without required questions is one list, and its summary names the first three claims', () => {
    const flat = dossier({
      plan: { question: FALLBACK_QUESTION, requiredQuestions: [], branches: [] },
      claims: [
        researchClaim('c_1', 'First claim.', 'supported', []),
        researchClaim('c_2', 'Second claim.', 'supported', []),
        researchClaim('c_3', 'Third claim.', 'supported', []),
        researchClaim('c_4', 'Fourth claim.', 'supported', []),
      ],
      passages: [{ id: 'p_1', sourceId: 'src_b', text: 'passage' }],
      links: ['c_1', 'c_2', 'c_3', 'c_4'].map((claimId) => ({ claimId, passageId: 'p_1', relation: 'supports' as const })),
      coverage: [],
      stopReason: 'sufficient',
    });
    const built = buildFallbackReport(flat, 1, IDENTITY);
    expect(built.success, JSON.stringify(built)).toBe(true);
    if (!built.success) return;
    const sections = sectionsOf(built.value.markdown);
    expect(sections[REPORT_HEADINGS.executiveSummary]).toBe(
      ['The captured evidence supports 4 claims from 1 source. A fallback built this report from the claims one by one. It does not synthesize them.', '', '- First claim. [S1]', '- Second claim. [S1]', '- Third claim. [S1]'].join('\n'),
    );
    expect(sections[REPORT_HEADINGS.directAnswer]).toBe(
      ['Each statement below cites the sources that support it.', '', '- First claim. [S1]', '- Second claim. [S1]', '- Third claim. [S1]', '- Fourth claim. [S1]'].join('\n'),
    );
    expect(built.value.markdown).not.toContain('### Other supported claims');
    expect(built.value.verificationStatus).toBe('verified');
    // The research covered the question, so the report states no limitation.
    expect(REPORT_HEADINGS.coverageLimitation in sections).toBe(false);
    expect(built.value.markdown).not.toContain('Limited coverage');
  });

  test('the caveats of a dossier state each open part of the research once, in the words of the item', () => {
    expect(caveatsFromDossier(dossier())).toEqual([
      `The evidence partly answers the required question "${LIMITS}".`,
      `No captured evidence answers the required question "${REGION}".`,
      'The 2027 price list is not public.',
      'The evidence disagrees on this claim: "Provider B changed its price twice.".',
    ]);
    // A coverage item of a question that the plan does not list.
    expect(caveatsFromDossier(dossier({ coverage: [{ requiredQuestionId: 'q_unknown', state: 'missing' }] }))).toEqual([
      'No captured evidence answers a required question.',
      'The 2027 price list is not public.',
      'The evidence disagrees on this claim: "Provider B changed its price twice.".',
    ]);
    expect(frameFromDossier(dossier())).toEqual({
      question: FALLBACK_QUESTION,
      frozenAt: FROZEN,
      sources: sourcesFromDossier(dossier()),
      caveats: caveatsFromDossier(dossier()),
      stopReason: 'budget',
      coverageComplete: false,
    });
    const coveredDossier = dossier({
      coverage: [
        { requiredQuestionId: 'q_price', state: 'covered' },
        { requiredQuestionId: 'q_limits', state: 'covered' },
        { requiredQuestionId: 'q_region', state: 'covered' },
      ],
    });
    expect(frameFromDossier(coveredDossier).coverageComplete).toBe(true);
    expect(frameFromDossier(dossier({ coverage: [] })).coverageComplete).toBe(false);
  });

  test('the caveats leave out an unresolved item that states a fact that the line of the coverage or of a contested claim states', () => {
    const agreement = 'The evidence disagrees between 2 findings, and the research did not settle which is correct: "Provider B changed its price twice." and "Provider B costs $0.08 per 1M tokens."';
    const offQuestion = `The main finding of this required question does not answer it: "${REGION}". The finding is: "Provider D costs $0.20 per 1M tokens."`;
    expect(
      caveatsFromDossier(
        dossier({
          unresolved: [
            // The question has no full answer, so the line of the coverage states the item.
            { questionId: 'q_limits', description: `A finding that answers this required question is contested or refuted, so its answer is not sure: "${LIMITS}".`, importance: 1 },
            // The only claim of the item is contested, so the line of that claim states the item.
            { claimIds: ['c_contested'], description: 'The checks were not sure of a main finding: "Provider B changed its price twice."', importance: 1 },
            // A question without a full answer keeps the item that names its finding.
            { questionId: 'q_region', claimIds: ['c_dangling'], description: offQuestion, importance: 1 },
            // A claim of the item is not contested, so the item states more than the line of the contested claim.
            { claimIds: ['c_contested', 'c_b'], description: agreement, importance: 1 },
            // An item of a dossier that an older build froze names no claim. Its line stays.
            { description: 'The 2027 price list is not public.', importance: 1 },
          ],
        }),
      ),
    ).toEqual([
      `The evidence partly answers the required question "${LIMITS}".`,
      `No captured evidence answers the required question "${REGION}".`,
      offQuestion,
      agreement,
      'The 2027 price list is not public.',
      'The evidence disagrees on this claim: "Provider B changed its price twice.".',
    ]);
  });

  test('a page is a primary source of a report when a link that supports a claim states that its passage comes from a primary source', () => {
    const primary = dossier({
      links: [
        // A passage of provider A supports a claim, and its link states the tier `primary`.
        { claimId: 'c_a', passageId: 'p_a', relation: 'supports', sourceTier: 'primary' },
        // The tier of a link that contradicts a claim gives no mark. A link that states a link with no tier gives no mark.
        { claimId: 'c_b', passageId: 'p_b', relation: 'contradicts', sourceTier: 'primary' },
        { claimId: 'c_b', passageId: 'p_b', relation: 'supports', sourceTier: 'secondary' },
      ],
    });
    expect(frameFromDossier(primary).sources.map(({ citationId, primary: mark }) => [citationId, mark])).toEqual([
      ['S1', undefined],
      ['S2', true],
    ]);
    // A dossier with no such link gives no mark.
    expect(frameFromDossier(dossier()).sources.some((source) => source.primary === true)).toBe(false);
    // A link that names a passage of a later capture of a page marks the page.
    const later = snapshot('src_a_later', 'Provider A pricing, a later excerpt', 'https://a.example.com/pricing');
    const captured = [...sources, later];
    const twice = dossier({
      sources: captured,
      citations: citationIndexFor(captured),
      passages: [...dossier().passages, { id: 'p_a_later', sourceId: 'src_a_later', text: 'A published its price again.' }],
      links: [{ claimId: 'c_founded', passageId: 'p_a_later', relation: 'supports', sourceTier: 'primary' }],
    });
    expect(frameFromDossier(twice).sources.map(({ citationId, primary: mark }) => [citationId, mark])).toEqual([
      ['S1', undefined],
      ['S2', true],
    ]);
  });
});

describe('final artifact: acceptance 5', () => {
  const checkedDraft = (): ReportDraft => checked(draft());

  test('the artifact has a title, an executive summary, a direct answer, inline citations, a source list, caveats and the research date', () => {
    const artifact = artifactOf(checkedDraft());
    expect(artifact).toEqual({
      id: IDENTITY.id,
      runId: RUN,
      version: 1,
      markdown: [
        TITLE,
        '',
        '## Executive summary',
        '',
        SUMMARY_SENTENCE,
        '',
        '## Direct answer',
        '',
        ANSWER_SENTENCE,
        '',
        '## Analysis',
        '',
        ANALYSIS_SENTENCE,
        '',
        '## Caveats',
        '',
        ...CAVEATS.map((caveat) => `- ${caveat}`),
        '',
        '## Sources',
        '',
        SOURCE_LINES,
        '',
        RESEARCH_DATE,
        '',
      ].join('\n'),
      verificationStatus: 'verified',
      revised: false,
      createdAt: NOW,
    });
    // The artifact keeps the number of its draft.
    expect(artifactOf(checked(draft({ version: 3 }))).version).toBe(3);
    const sections = sectionsOf(artifact.markdown);
    expect(sectionsOf(artifact.markdown, 1)).toEqual({ [TITLE.slice(2)]: '' });
    expect(sections[REPORT_HEADINGS.executiveSummary]).toBe(SUMMARY_SENTENCE);
    expect(sections[REPORT_HEADINGS.directAnswer]).toBe(ANSWER_SENTENCE);
    expect(sections[REPORT_HEADINGS.caveats]).toBe(CAVEATS.map((caveat) => `- ${caveat}`).join('\n'));
    expect(sections[REPORT_HEADINGS.sources]).toBe(SOURCE_LINES);
    expect(sections[REPORT_HEADINGS.researchDate]).toBe('2026-11-28 (UTC). The research ended at 2026-11-28T03:00:00.000Z.');
    expect(checkCitations(artifact.markdown, SOURCES)).toEqual({ cited: ['S10', 'S2', 'S1'], unresolved: [] });
    // The artifact ends with one line feed and has no coverage limitation, because the research covered the question.
    expect(artifact.markdown.endsWith('\n')).toBe(true);
    expect(artifact.markdown.endsWith('\n\n')).toBe(false);
    expect(REPORT_HEADINGS.coverageLimitation in sections).toBe(false);
  });

  test('the source list has each cited source once, in the order of its number, and no source without a citation', () => {
    const text = COMPLETE_TEXT.replace('[S1]', '[S3] [S1] [S3]').replace('[S10]', '[S10] [S10]');
    const artifact = artifactOf(draft({ text }));
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.sources]).toBe(
      [
        '- S1: Inference provider pricing index <https://pricing.example.com/index>',
        '- S2: Latency report 2026 <https://reports.example.com/latency>',
        '- S3: Never cited <https://example.com/uncited>',
        '- S10: Cache pricing <https://pricing.example.com/cache>',
      ].join('\n'),
    );
    // A citation in a code block does not put a source in the list.
    const code = COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, ['```', 'x [S3]', '```'].join('\n'));
    expect(artifactOf(draft({ text: code })).markdown).not.toContain('- S3: Never cited');
    // The order of the index does not change the order of the list.
    const unordered = frame({ sources: [SOURCES[3], SOURCES[1], SOURCES[0]] });
    expect(artifactOf(draft(), unordered).markdown).toBe(artifactOf(draft()).markdown);
  });

  test('an index that names a citation twice lists the first entry only', () => {
    const sources = [SOURCES[0], { ...SOURCES[1], title: 'A second entry for S1', citationId: 'S1' }, SOURCES[1]];
    const artifact = artifactOf(draft({ text: `# T\n\n## Executive summary\n\nSummary [S1] [S2].\n\n## Direct answer\n\nAnswer [S2].` }), frame({ sources }));
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.sources]).toBe(
      ['- S1: Inference provider pricing index <https://pricing.example.com/index>', '- S2: Latency report 2026 <https://reports.example.com/latency>'].join('\n'),
    );
  });

  test('the title and the URL of a source are safe in the source list', () => {
    const sources: ReportSource[] = [
      { citationId: 'S1', sourceId: 'a', title: 'A_title *with* [markup] <b>`code`</b>', url: 'https://example.com/a?x=1&y=(2)#frag' },
      { citationId: 'S2', sourceId: 'b', title: 'Unsafe scheme', url: 'javascript:alert(1)' },
      { citationId: 'S3', sourceId: 'c', title: 'Other scheme', url: 'ftp://example.com/file' },
      { citationId: 'S4', sourceId: 'd', title: 'Line break in the URL', url: 'https://example.com/\n> **Injected.** text' },
      { citationId: 'S5', sourceId: 'e', title: '', url: 'https://example.com/only-url' },
      { citationId: 'S6', sourceId: 'f', title: '   ', url: 'data:text/html,hi' },
      { citationId: 'S7', sourceId: 'g', title: 'Hidden character', url: 'https://example.com/a\u00a0b' },
      { citationId: 'S8', sourceId: 'h', title: 'Uppercase scheme', url: 'HTTPS://EXAMPLE.com/Up' },
      { citationId: 'S9', sourceId: 'i', title: 'Control character', url: 'https://example.com/a\u0001b' },
      { citationId: 'S10', sourceId: 'j', title: 'Backslash', url: 'https://example.com/a\\b' },
      { citationId: 'S11', sourceId: 'k', title: 'No scheme', url: 'xhttps://example.com/a' },
      { citationId: 'S12', sourceId: 'l', title: 'Space in the URL', url: 'https://example.com/a b' },
      { citationId: 'S13', sourceId: 'm', title: 'Brackets in the URL', url: 'https://example.com/<x>' },
      { citationId: 'S14', sourceId: 'n', title: 'Plain http', url: 'http://example.com/plain' },
    ];
    const text = `# T\n\n## Executive summary\n\nSummary ${sources.map((source) => `[${source.citationId}]`).join(' ')}.\n\n## Direct answer\n\nAnswer [S1].`;
    const artifact = artifactOf(draft({ text }), frame({ sources }));
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.sources]).toBe(
      [
        '- S1: A\\_title \\*with\\* \\[markup\\] \\<b\\>\\`code\\`\\</b\\> <https://example.com/a?x=1&y=(2)#frag>',
        '- S2: Unsafe scheme',
        '- S3: Other scheme',
        '- S4: Line break in the URL',
        '- S5: <https://example.com/only-url>',
        '- S6: Source S6',
        '- S7: Hidden character',
        '- S8: Uppercase scheme <HTTPS://EXAMPLE.com/Up>',
        '- S9: Control character',
        '- S10: Backslash',
        '- S11: No scheme',
        '- S12: Space in the URL',
        '- S13: Brackets in the URL',
        '- S14: Plain http <http://example.com/plain>',
      ].join('\n'),
    );
    expect(artifact.markdown).not.toContain('Injected');
    expect(artifact.markdown).not.toContain('javascript:');
  });

  test('the artifact states a coverage limitation when the research was interrupted or stopped with incomplete coverage', () => {
    const interrupted = draft({ completion: 'interrupted', text: INTERRUPTED_TEXT });
    const limited = artifactOf(interrupted, frame({ stopReason: 'budget' }));
    expect(limited.markdown).not.toContain('**Limited coverage.**');
    expect(sectionsOf(limited.markdown)[REPORT_HEADINGS.coverageLimitation]).toBe(`- ${INTERRUPTED_LIMITATION}\n- ${BUDGET_LIMITATION}`);
    // A report that is otherwise verified states the spend limit in its limitation section when coverage is not complete.
    const budget = artifactOf(checkedDraft(), frame({ stopReason: 'budget' }));
    expect(budget.verificationStatus).toBe('verified');
    expect(budget.markdown).not.toContain('**Limited coverage.**');
    expect(sectionsOf(budget.markdown)[REPORT_HEADINGS.coverageLimitation]).toBe(`- ${BUDGET_LIMITATION}`);
    for (const stopReason of ['budget', 'deadline', 'user_finalize', 'degraded'] as const) {
      const artifact = artifactOf(checkedDraft(), frame({ stopReason }));
      expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.coverageLimitation], stopReason).toBe(`- ${LIMITATIONS[stopReason]}`);
    }
    // When every required question is covered, stopping at a deadline, spend or client limit does not flag coverage as limited.
    for (const stopReason of ['budget', 'deadline', 'user_finalize'] as const) {
      const covered = artifactOf(checkedDraft(), frame({ stopReason, coverageComplete: true }));
      expect(REPORT_HEADINGS.coverageLimitation in sectionsOf(covered.markdown), stopReason).toBe(false);
    }
    // Degraded fallback results and interrupted report writing still state their limitation even when coverage is complete.
    const coveredDegraded = artifactOf(checkedDraft(), frame({ stopReason: 'degraded', coverageComplete: true }));
    expect(sectionsOf(coveredDegraded.markdown)[REPORT_HEADINGS.coverageLimitation]).toBe(`- ${LIMITATIONS.degraded}`);
    const coveredInterrupted = artifactOf(interrupted, frame({ stopReason: 'deadline', coverageComplete: true }));
    expect(sectionsOf(coveredInterrupted.markdown)[REPORT_HEADINGS.coverageLimitation]).toBe(`- ${INTERRUPTED_LIMITATION}`);
    // A stop reason that says that the evidence was adequate limits nothing.
    for (const stopReason of ['sufficient', 'low_expected_value', undefined] as const) {
      const artifact = artifactOf(checkedDraft(), frame({ stopReason }));
      expect(REPORT_HEADINGS.coverageLimitation in sectionsOf(artifact.markdown), String(stopReason)).toBe(false);
      expect(artifact.markdown, String(stopReason)).not.toContain('Limited coverage');
    }
  });

  test('coverageLimitationsFor names the interruption first and then the stop reason, for each stop reason of a run', () => {
    expect(RUN_STOP_REASONS).toEqual(['sufficient', 'low_expected_value', 'deadline', 'budget', 'user_finalize', 'degraded']);
    const expected: Partial<Record<(typeof RUN_STOP_REASONS)[number], CoverageLimitation>> = {
      deadline: 'deadline',
      budget: 'budget',
      user_finalize: 'user_finalize',
      degraded: 'degraded',
    };
    const seen: CoverageLimitation[] = [];
    for (const stopReason of RUN_STOP_REASONS) {
      expect(coverageLimitationsFor(stopReason, 'complete'), stopReason).toEqual(expected[stopReason] === undefined ? [] : [expected[stopReason]]);
      expect(coverageLimitationsFor(stopReason, 'interrupted'), stopReason).toEqual(
        expected[stopReason] === undefined ? ['interrupted'] : ['interrupted', expected[stopReason]],
      );
      expect(coverageLimitationsFor(stopReason, 'complete', true), `${stopReason} covered`).toEqual(stopReason === 'degraded' ? ['degraded'] : []);
      expect(coverageLimitationsFor(stopReason, 'interrupted', true), `${stopReason} interrupted covered`).toEqual(
        stopReason === 'degraded' ? ['interrupted', 'degraded'] : ['interrupted'],
      );
      seen.push(...coverageLimitationsFor(stopReason, 'interrupted'));
    }
    // Each limitation has a sentence in the report.
    expect(new Set(seen)).toEqual(new Set(COVERAGE_LIMITATIONS));
    expect(coverageLimitationsFor(undefined, 'complete')).toEqual([]);
    expect(coverageLimitationsFor(undefined, 'interrupted')).toEqual(['interrupted']);
  });

  test('the artifact agrees with the contract schema, and the report.completed event is valid', () => {
    const artifacts = [
      artifactOf(checkedDraft()),
      artifactOf(draft()),
      artifactOf(draft({ verification: { status: 'pending' } })),
      artifactOf(draft({ completion: 'interrupted', text: INTERRUPTED_TEXT })),
      artifactOf(draft({ verification: finished(COMPLETE_TEXT, [claim(SUMMARY_SENTENCE)]) })),
    ];
    for (const artifact of artifacts) {
      expect(ReportArtifactSchema.safeParse(artifact).success).toBe(true);
      expect(['verified', 'partial']).toContain(artifact.verificationStatus);
      const event = safeParseContract(RunEventPayloadSchema, completedEvent(artifact));
      expect(event.success).toBe(true);
      // The schema accepts no other status, so a pending report cannot say that it is verified.
      expect(ReportArtifactSchema.safeParse({ ...artifact, verificationStatus: 'pending' }).success).toBe(false);
    }
    // The strict schema rejects a field that the contract does not have.
    expect(ReportArtifactSchema.safeParse({ ...artifacts[0], labels: ['degraded'] }).success).toBe(false);
  });

  test('a complete draft needs an executive summary and a direct answer with text', () => {
    const noAnswer = COMPLETE_TEXT.replace(`## Direct answer\n\n${ANSWER_SENTENCE}\n\n`, '');
    expect(failureOf(draft({ text: noAnswer }))).toEqual({ code: 'missing_section', section: 'directAnswer', message: 'The complete draft has no section "Direct answer" with text.' });
    expect(failureOf(draft({ text: COMPLETE_TEXT.replace(`## Executive summary\n\n${SUMMARY_SENTENCE}\n\n`, '') }))).toMatchObject({ code: 'missing_section', section: 'executiveSummary' });
    // A section without text is missing, also when it has only whitespace or only a subsection.
    expect(failureOf(draft({ text: COMPLETE_TEXT.replace(SUMMARY_SENTENCE, '  \n\n') }))).toMatchObject({ code: 'missing_section', section: 'executiveSummary' });
    expect(failureOf(draft({ text: COMPLETE_TEXT.replace(ANSWER_SENTENCE, '### Coming later') }))).toMatchObject({ code: 'missing_section' });
    // The executive summary is the first check.
    expect(failureOf(draft({ text: `# ${QUESTION}\n\n## Analysis\n\nText [S1].` }))).toMatchObject({ code: 'missing_section', section: 'executiveSummary' });
    // An interrupted draft does not fail for a missing section.
    expect(artifactOf(draft({ text: noAnswer, completion: 'interrupted' })).verificationStatus).toBe('partial');
  });

  test('the names of the required sections tolerate case, markup, a plural and text after the name', () => {
    for (const [summary, answer] of [
      ['## Executive Summary', '## Direct Answer'],
      ['## executive summary:', '## direct answer.'],
      ['## **Executive summary**', '## _Direct answer_'],
      ['## Executive summary for the CFO', '## Direct answer to the question'],
      ['## Executive summaries', '## Direct answers'],
      ['## Executive summary (TL;DR)', '## Direct answer - short'],
      ['## Executive  summary', '## Direct \t answer'],
      ['### Executive summary', '### Direct answer'],
    ]) {
      const text = COMPLETE_TEXT.replace('## Executive summary', summary).replace('## Direct answer', answer);
      expect(artifactOf(checked(draft({ text }))).verificationStatus, `${summary} / ${answer}`).toBe('verified');
    }
    for (const [summary, answer, section] of [
      ['## Summary', '## Direct answer', 'executiveSummary'],
      ['## TL;DR', '## Direct answer', 'executiveSummary'],
      ['## Executive', '## Direct answer', 'executiveSummary'],
      ['## Executive summary', '## Answer', 'directAnswer'],
      ['## Executive summary', '## Direct', 'directAnswer'],
      ['## Executive summary', '## Con direct answer', 'directAnswer'],
    ] as const) {
      const text = COMPLETE_TEXT.replace('## Executive summary', summary).replace('## Direct answer', answer);
      expect(failureOf(draft({ text })), `${summary} / ${answer}`).toMatchObject({ code: 'missing_section', section });
    }
  });

  test('an unknown citation is an error that names each citation without a captured source', () => {
    const cases: [string, string[]][] = [
      ['[S99]', ['[S99]']],
      ['[s2]', ['[s2]']],
      ['[S02]', ['[S02]']],
      ['[S0]', ['[S0]']],
      ['[S1, S2]', ['[S1, S2]']],
      ['[S1-S3]', ['[S1-S3]']],
      ['[S1–S3]', ['[S1–S3]']],
      ['[S99] and [S99]', ['[S99]']],
      ['[S99] then [s1]', ['[S99]', '[s1]']],
      ['[S1, S2] and [S99]', ['[S1, S2]', '[S99]']],
      ['[S1, S2, S3, S4, S5, S10]', ['[S1, S2, S3, S4, S5, S10]']],
    ];
    for (const [citations, expected] of cases) {
      const text = COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, `Prices are stable ${citations}.`);
      expect(failureOf(draft({ text })), citations).toEqual({ code: 'unknown_citation', citations: expected, message: `The draft has ${expected.length === 1 ? '1 citation' : `${expected.length} citations`} without a captured source: ${expected.join(' ')}.` });
    }
    // Brackets that are not citations are text.
    const text: string = COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, 'Values [1] [^1] [Sx] [S] [S1x] [note] [2026] \\[S99\\] [S-S]');
    // An escaped bracket is text: `\[S99]` and `[S99\]` show a citation, and `\[S3]` does not cite a source.
    const escaped = COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, 'Literal \\[S99] and [S99\\], and \\[S3] is not a citation.');
    expect(artifactOf(checked(draft({ text: escaped }))).verificationStatus).toBe('verified');
    expect(checkCitations('Literal \\[S3].', SOURCES)).toEqual({ cited: [], unresolved: [] });
    expect(artifactOf(checked(draft({ text }))).verificationStatus).toBe('verified');
    // A result of the verification pass that names an unknown citation is refused, also when the text no longer has it.
    const listed = draft({ verification: finished(COMPLETE_TEXT, [], ['[S99]', '[s2]', '[S99]']) });
    const message = 'The draft has 2 citations without a captured source: [S99] [s2].';
    expect(failureOf(listed)).toEqual({ code: 'unknown_citation', citations: ['[S99]', '[s2]'], message });
    // The report of a writer and a fallback report get the same checks.
    expect(failureOf(draft({ origin: 'fallback', verification: finished(COMPLETE_TEXT, [], ['[S99]', '[s2]', '[S99]']) }))).toEqual({ code: 'unknown_citation', citations: ['[S99]', '[s2]'], message });
    // The checks run on the text that the pass checked, not on the text of the draft before the pass.
    const interruptedText = INTERRUPTED_TEXT.replace('[S10]', '[S98]');
    expect(failureOf(draft({ completion: 'interrupted', text: INTERRUPTED_TEXT, verification: finished(interruptedText, [], ['[S99]', '[s2]', '[S99]']) }))).toEqual({
      code: 'unknown_citation',
      citations: ['[S98]', '[S99]', '[s2]'],
      message: 'The draft has 3 citations without a captured source: [S98] [S99] [s2].',
    });
    // A pass that writes an identifier without its brackets has its text in the error as it wrote it.
    const bare = draft({ verification: finished(COMPLETE_TEXT, [], ['S99', 's2', 'S99']) });
    expect(failureOf(bare)).toEqual({ code: 'unknown_citation', citations: ['S99', 's2'], message: 'The draft has 2 citations without a captured source: S99 s2.' });
  });

  test('a draft without a citation gives no report', () => {
    const text = COMPLETE_TEXT.replace(/ \[S\d+\]/g, '');
    expect(text).not.toContain('[S');
    expect(failureOf(draft({ text }))).toEqual({ code: 'no_citations', message: 'The draft cites no source, so the report would be unsourced.' });
    // The citations in the sources section of the writer are not citations of the report.
    const unsourced = `# T\n\n## Executive summary\n\nSummary.\n\n## Direct answer\n\nAnswer.\n\n## Sources\n\n- [S1] A source`;
    expect(failureOf(draft({ text: unsourced }))).toMatchObject({ code: 'no_citations' });
    // The checks run in a fixed order: sections, unknown citations, then no citation.
    expect(failureOf(draft({ text: '# T\n\n## Executive summary\n\nSummary [S99].' }))).toMatchObject({ code: 'missing_section' });
    expect(failureOf(draft({ text: COMPLETE_TEXT.replace(/ \[S\d+\]/g, ' [S99]') }))).toMatchObject({ code: 'unknown_citation' });
  });

  test('the report is not longer than the contract accepts, and the length counts code points', () => {
    const body = (filler: string): string => COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, `Caching ${filler} [S1].`);
    // The length of the artifact grows with the filler by one code point for each code point.
    const probe = artifactOf(draft({ text: body('x') })).markdown;
    const overhead = Array.from(probe).length - 1;
    const fillerLength = CONTRACT_LIMITS.reportChars - overhead;
    const atLimit = build(draft({ text: body('x'.repeat(fillerLength)) }));
    expect(atLimit.success, JSON.stringify(atLimit)).toBe(true);
    if (!atLimit.success) return;
    expect(Array.from(atLimit.value.markdown)).toHaveLength(CONTRACT_LIMITS.reportChars);
    expect(ReportArtifactSchema.safeParse(atLimit.value).success).toBe(true);
    const over = build(draft({ text: body('x'.repeat(fillerLength + 1)) }));
    expect(over).toEqual({
      success: false,
      error: {
        code: 'too_long',
        length: CONTRACT_LIMITS.reportChars + 1,
        limit: CONTRACT_LIMITS.reportChars,
        message: `The report has ${CONTRACT_LIMITS.reportChars + 1} characters, and the contract accepts at most ${CONTRACT_LIMITS.reportChars}.`,
      },
    });
    expect(ReportArtifactSchema.safeParse({ ...atLimit.value, markdown: 'x'.repeat(CONTRACT_LIMITS.reportChars + 1) }).success).toBe(false);
    // A character outside the Basic Multilingual Plane is one character, for the report domain and for the contract.
    const astral = build(draft({ text: body(ASTRAL.repeat(fillerLength)) }));
    expect(astral.success, JSON.stringify(astral)).toBe(true);
    if (!astral.success) return;
    expect(astral.value.markdown.length).toBeGreaterThan(CONTRACT_LIMITS.reportChars);
    expect(ReportArtifactSchema.safeParse(astral.value).success).toBe(true);
    expect(build(draft({ text: body(ASTRAL.repeat(fillerLength + 1)) }))).toMatchObject({ success: false, error: { code: 'too_long' } });
  });

  test('the research date is the UTC date of the freeze, and the report states the instant', () => {
    const late = artifactOf(checkedDraft(), frame({ frozenAt: '2026-11-27T22:30:00-05:00' }));
    expect(sectionsOf(late.markdown)[REPORT_HEADINGS.researchDate]).toBe('2026-11-28 (UTC). The research ended at 2026-11-27T22:30:00-05:00.');
    const early = artifactOf(checkedDraft(), frame({ frozenAt: '2026-11-28T00:30:00+05:30' }));
    expect(sectionsOf(early.markdown)[REPORT_HEADINGS.researchDate]).toBe('2026-11-27 (UTC). The research ended at 2026-11-28T00:30:00+05:30.');
  });

  test('the report domain replaces the source list, the references and the research date of the writer', () => {
    const tail = [
      '## Sources',
      '',
      '- [S4] A source that does not exist: https://invented.example/a',
      '',
      '### Notes on the sources',
      '',
      'More text of the writer.',
      '',
      '## References',
      '',
      '1. An invented reference',
      '',
      '## Research date',
      '',
      '2024-01-01',
      '',
      '## After',
      '',
      'The section after the replaced sections [S2].',
    ].join('\n');
    const artifact = artifactOf(draft({ text: `${COMPLETE_TEXT}\n\n${tail}` }), frame({ caveats: [] }));
    expect(artifact.markdown).toContain('## After\n\nThe section after the replaced sections [S2].');
    expect(artifact.markdown).not.toContain('invented');
    expect(artifact.markdown).not.toContain('2024-01-01');
    expect(artifact.markdown).not.toContain('## References');
    expect(artifact.markdown).not.toContain('More text of the writer.');
    // The report domain writes each replaced section once.
    expect(artifact.markdown.match(/^## Sources$/gm)).toHaveLength(1);
    expect(artifact.markdown.match(/^## Research date$/gm)).toHaveLength(1);
    // The other names of a source list.
    for (const name of ['## Source list', '## Source', '## Bibliography', '## Reference', '## Sources (captured 2026)', '# References', '## source lists:', '## Sources\t']) {
      const text = COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, `${name}\n\nAn invented list.`);
      const built = artifactOf(draft({ text }));
      expect(built.markdown, name).not.toContain('An invented list');
      expect(checkCitations(built.markdown, SOURCES).unresolved, name).toEqual([]);
    }
    // A section of the analysis that starts with the same word stays.
    for (const name of ['## Source code analysis', '## References to standards', '## Research dates in the data', '## Bibliography notes']) {
      expect(artifactOf(draft({ text: COMPLETE_TEXT.replace(ANALYSIS_SENTENCE, `${name}\n\nKept [S1].`) })).markdown, name).toContain(`${name}\n\nKept [S1].`);
    }
  });

  test('the caveats of the report go under the heading of the writer when the writer has that section', () => {
    const writerCaveats = ['## Caveats', '', 'The sample is small.', '', '### Nested caveat', '', 'Still small [S2].', '', '## After', '', 'Text [S1].'].join('\n');
    const artifact = artifactOf(checkedDraft(), frame({ caveats: [] }));
    const merged = artifactOf(checked(draft({ text: `${COMPLETE_TEXT}\n\n${writerCaveats}` })), frame({ caveats: ['A caveat of the research.', 'A second caveat.'] }));
    expect(merged.markdown).toContain(
      ['## Caveats', '', 'The sample is small.', '', '- A caveat of the research.\n- A second caveat.', '', '### Nested caveat', '', 'Still small [S2].', '', '## After', '', 'Text [S1].'].join('\n'),
    );
    expect(merged.markdown.match(/^## Caveats$/gm)).toHaveLength(1);
    // The same rule for the coverage limitation.
    const limitedText = `${COMPLETE_TEXT}\n\n## Coverage limitations\n\nThe writer says that the coverage is thin.\n\n## After\n\nText [S1].`;
    const limited = artifactOf(draft({ text: limitedText }), frame({ stopReason: 'budget' }));
    expect(limited.markdown).toContain(['## Coverage limitations', '', 'The writer says that the coverage is thin.', '', `- ${BUDGET_LIMITATION}`, '', '## After', ''].join('\n'));
    const cut = artifactOf(draft({ completion: 'interrupted', text: limitedText }), frame({ stopReason: 'budget' }));
    expect(cut.markdown).toContain(['## Coverage limitations', '', 'The writer says that the coverage is thin.', '', `- ${INTERRUPTED_LIMITATION}\n- ${BUDGET_LIMITATION}`, '', '## After', ''].join('\n'));
    expect(limited.markdown.match(/^## Coverage limitation/gm)).toHaveLength(1);
    // The bullets have an empty line before them and after them, also when the writer has none.
    const tight = artifactOf(checked(draft({ text: `${COMPLETE_TEXT}\n\n## Caveats\nSmall.\n## After\nText [S1].` })), frame({ caveats: ['A caveat of the research.'] }));
    expect(tight.markdown).toContain('## Caveats\nSmall.\n\n- A caveat of the research.\n\n## After\nText [S1].');
    const blank = artifactOf(checked(draft({ text: `${COMPLETE_TEXT}\n\n## Caveats\n## After\nText [S1].` })), frame({ caveats: ['A caveat of the research.'] }));
    expect(blank.markdown).toContain('## Caveats\n\n- A caveat of the research.\n\n## After\nText [S1].');
    // A section of level 3 is not a section of the report, so the caveats get their own section.
    const nested = artifactOf(checked(draft({ text: `${COMPLETE_TEXT}\n\n## Limits\n\n### Caveats\n\nSmall.` })), frame({ caveats: ['A caveat of the research.'] }));
    expect(nested.markdown).toContain('### Caveats\n\nSmall.');
    expect(sectionsOf(nested.markdown)[REPORT_HEADINGS.caveats]).toBe('- A caveat of the research.');
    expect(sectionsOf(artifact.markdown)[REPORT_HEADINGS.caveats]).toBe('- The evidence record and the checks list no caveat for this report.');
  });

  test('the title is the first heading when it has level 1, and the question is the title otherwise', () => {
    // Text before the title stays before the title, and the body follows the title directly.
    const preamble = artifactOf(draft({ text: `<!-- writer notes -->\n\n${COMPLETE_TEXT}`, verification: { status: 'pending' } }));
    expect(preamble.markdown.startsWith(`<!-- writer notes -->\n\n${TITLE}\n\n## Executive summary`)).toBe(true);
    // A heading in a code block is not the title.
    const code = `# Not the title\n\n${COMPLETE_TEXT.replace(`${TITLE}\n\n`, '')}`.replace('# Not the title', '```\n# Not the title\n```');
    const outlineOfCode = reportSections(artifactOf(draft({ text: code })).markdown).map((section) => section.heading);
    expect(outlineOfCode.slice(0, 2)).toEqual([QUESTION, REPORT_HEADINGS.executiveSummary]);
    expect(outlineOfCode).not.toContain('Not the title');
    // The first heading of another level is not the title, and a later heading of level 1 stays a section.
    const later = artifactOf(draft({ text: `## Scope\n\nNarrow [S1].\n\n## Executive summary\n\nSummary [S2].\n\n## Direct answer\n\nAnswer [S1].\n\n# Appendix\n\nMore [S1].` }));
    expect(later.markdown.startsWith(`# ${QUESTION}\n\n## Scope\n\nNarrow [S1].`)).toBe(true);
    expect(later.markdown).toContain('# Appendix\n\nMore [S1].');
    // A heading of level 1 that names a required section is that section, so the question is the title.
    const sectionFirst = '# Executive summary\n\nSummary [S1].\n\n## Direct answer\n\nAnswer [S2].';
    const named = artifactOf(checked(draft({ text: sectionFirst })));
    expect(named.verificationStatus).toBe('verified');
    expect(named.markdown.startsWith(`# ${QUESTION}\n\n# Executive summary\n\nSummary [S1].`)).toBe(true);
    // A heading without text is not the title.
    const empty = artifactOf(draft({ text: `#\n${COMPLETE_TEXT}` }));
    expect(empty.markdown.startsWith(`# ${QUESTION}\n\n#\n${TITLE}`)).toBe(true);
    // The title is safe when the question has markup.
    const question = 'What is `code` *here*? [S99] <b>x</b>';
    const safe = artifactOf(draft({ text: COMPLETE_TEXT.replace(`${TITLE}\n\n`, '') }), frame({ question }));
    expect(safe.markdown.split('\n')[0]).toBe('# What is \\`code\\` \\*here\\*? \\[S99\\] \\<b\\>x\\</b\\>');
    expect(checkCitations(safe.markdown, SOURCES).unresolved).toEqual([]);
    // Without a title and without a question, the report has no title.
    expect(failureOf(draft({ text: COMPLETE_TEXT.replace(`${TITLE}\n\n`, '') }), frame({ question: ' \n ' }))).toEqual({
      code: 'missing_section',
      section: 'title',
      message: 'The draft has no title and the research question is blank, so the report has no title.',
    });
  });

  test('the rules of a Markdown heading decide what the title is', () => {
    const untitled = COMPLETE_TEXT.replace(`${TITLE}\n\n`, '');
    const titleText = TITLE.slice(2);
    // Closing hashes and more than one space do not change the text of the title.
    const marked = artifactOf(draft({ text: COMPLETE_TEXT.replace(TITLE, `${TITLE} ##`) }));
    expect(reportSections(marked.markdown)[0].heading).toBe(titleText);
    const spaced = artifactOf(draft({ text: COMPLETE_TEXT.replace(TITLE, '#  Fast inference and the cost of deep research') }));
    expect(reportSections(spaced.markdown)[0].heading).toBe(titleText);
    const tabbed = artifactOf(draft({ text: COMPLETE_TEXT.replace(TITLE, `${TITLE}\t`) }));
    expect(reportSections(tabbed.markdown)[0].heading).toBe(titleText);
    // A line of hashes without a space after them is not a heading, and more than six hashes are not a heading.
    // Each line stays in the report as text.
    for (const line of ['#Topic', '####### Not a heading']) {
      const artifact = artifactOf(draft({ text: `${line}\n\n${untitled}` }));
      expect(artifact.markdown.startsWith(`# ${QUESTION}\n\n${line}\n\n## Executive summary`), line).toBe(true);
      expect(reportSections(artifact.markdown).every((section) => section.level <= 6), line).toBe(true);
    }
    // Blank lines at the start of a draft are not a part of the report, and text before the title stays before it.
    const leading = artifactOf(draft({ text: `\n\n${untitled}` }));
    expect(leading.markdown.startsWith(`# ${QUESTION}\n\n## Executive summary`)).toBe(true);
    const noted = artifactOf(draft({ text: `\n\n<!-- writer notes -->\n\n${COMPLETE_TEXT}` }));
    expect(noted.markdown.startsWith(`<!-- writer notes -->\n\n${TITLE}\n\n## Executive summary`)).toBe(true);
    // A question with spaces around it has none in its title.
    const around = artifactOf(draft({ text: untitled }), frame({ question: '  What is the price?  ' }));
    expect(around.markdown.split('\n')[0]).toBe('# What is the price?');
  });

  test('a title that starts with the name of a required section is the title when a later heading names the section', () => {
    // The heading of level 2 that follows a title with the name of a section is that section.
    for (const [name, title] of [
      ['Executive summary', '# Executive summary for the CFO: fast inference and its cost'],
      ['Direct answer', '# Direct answer to the question of the economics of fast inference'],
    ] as const) {
      const artifact = artifactOf(checked(draft({ text: COMPLETE_TEXT.replace(TITLE, title) })));
      expect(artifact.verificationStatus).toBe('verified');
      expect(artifact.markdown.startsWith(`${title}\n\n## Executive summary\n\n`), name).toBe(true);
      // The three sections of the report domain follow the sections of the writer.
      expect(reportSections(artifact.markdown).map((section) => section.heading)).toEqual([title.slice(2), 'Executive summary', 'Direct answer', 'Analysis', 'Caveats', 'Sources', 'Research date']);
    }
  });

  test('the artifact uses line feeds, also when the draft has other line breaks', () => {
    const crlf = COMPLETE_TEXT.replaceAll('\n', '\r\n');
    const artifact = artifactOf(draft({ text: `${crlf}\r\n` }));
    expect(artifact.markdown.includes('\r')).toBe(false);
    expect(artifact.markdown).toBe(artifactOf(draft()).markdown);
    expect(artifactOf(draft({ text: COMPLETE_TEXT.replaceAll('\n', '\r') })).markdown).toBe(artifactOf(draft()).markdown);
  });

  test('text from the research and from the writer cannot add markup or a citation to the lines of the report domain', () => {
    const hostile = frame({
      caveats: [
        '**Bold** caveat <script>alert(1)</script> [S99]',
        '  ',
        'Line one\nline two [S1, S2]',
        '~~struck~~ C:\\path',
        'A URL that a model wrote: https://invented.example/a_b and HTTP://x.example/b.',
      ],
    });
    const artifact = artifactOf(checkedDraft(), hostile);
    const caveats = sectionsOf(artifact.markdown)[REPORT_HEADINGS.caveats];
    expect(caveats).toBe(
      [
        '- \\*\\*Bold\\*\\* caveat \\<script\\>alert(1)\\</script\\> \\[S99\\]',
        '- Line one line two \\[S1, S2\\]',
        '- \\~\\~struck\\~\\~ C:\\\\path',
        // The URL shows each character as it is, and no renderer makes a link of it.
        '- A URL that a model wrote: https\\://invented.example/a\\_b and HTTP\\://x.example/b.',
      ].join('\n'),
    );
    // The title from the question gets the same rule.
    const linked = artifactOf(draft({ text: COMPLETE_TEXT.replace(`${TITLE}\n\n`, '') }), frame({ question: 'What is at https://invented.example/a?' }));
    expect(linked.markdown.split('\n')[0]).toBe('# What is at https\\://invented.example/a?');
    expect(checkCitations(artifact.markdown, SOURCES)).toEqual({ cited: ['S10', 'S2', 'S1'], unresolved: [] });
    // A claim that the checks found unsupported is text in the caveats.
    const listed = artifactOf(draft({ verification: finished(COMPLETE_TEXT, [claim('A claim *with markup* [S98] <img src=x onerror=1>', 'unsupported', { resolved: true })]) }));
    expect(listed.markdown).toContain('- The checks hedged or removed 1 statement that the cited evidence did not support.');
    expect(listed.markdown).not.toContain('<img');
  });

  test('each citation of each artifact resolves to a source of its list', () => {
    const contexts: [ReportDraft, ReportFrame][] = [
      [checkedDraft(), frame()],
      [draft(), frame()],
      [draft({ completion: 'interrupted', text: INTERRUPTED_TEXT }), frame({ stopReason: 'budget' })],
      [draft({ text: `${COMPLETE_TEXT}\n\n## Caveats\n\nSmall.\n\n## Sources\n\n- [S99] invented` }), frame()],
      [draft({ verification: finished(COMPLETE_TEXT, [claim(SUMMARY_SENTENCE)]) }), frame({ stopReason: 'degraded' })],
    ];
    for (const [value, context] of contexts) {
      const artifact = artifactOf(value, context);
      const check = checkCitations(artifact.markdown, context.sources);
      expect(check.unresolved, artifact.markdown).toEqual([]);
      const listed = [...sectionsOf(artifact.markdown)[REPORT_HEADINGS.sources].matchAll(/^- (S\d+):/gm)].map((match) => match[1]).sort();
      expect(listed, artifact.markdown).toEqual([...check.cited].sort());
    }
  });

  test('each combination of origin, completion, result and stop reason gives an artifact that follows the same rules', () => {
    const contexts: ReportFrame[] = [...RUN_STOP_REASONS, undefined].map((stopReason) => frame({ stopReason }));
    const resultsOf = (text: string): (VerificationResult | undefined)[] => [
      undefined,
      { status: 'pending' },
      finished(text),
      finished(text, [claim(SUMMARY_SENTENCE)]),
      finished(text, [claim(ANSWER_SENTENCE, 'contradicted')]),
      finished(text, [claim(ANALYSIS_SENTENCE, 'unsupported', { material: false })]),
      finished(text.replace('Prices fell by a factor of ten', 'Prices may have fallen'), [claim(SUMMARY_SENTENCE, 'unsupported', { resolved: true })]),
    ];
    let built = 0;
    for (const origin of ORIGINS) {
      for (const completion of COMPLETIONS) {
        const text = completion === 'complete' ? COMPLETE_TEXT : INTERRUPTED_TEXT;
        for (const verification of resultsOf(text)) {
          for (const context of contexts) {
            const value = draft({ origin, completion, text, ...(verification === undefined ? {} : { verification }) });
            const label = [origin, completion, verification?.status ?? 'no result', context.stopReason ?? 'no stop reason'].join(', ');
            const result = build(value, context);
            expect(result.success, `${label}: ${JSON.stringify(result)}`).toBe(true);
            if (!result.success) continue;
            built++;
            const artifact = result.value;
            const labels = reportLabels(value);
            const claims = verification?.status === 'finished' ? unresolvedMaterialClaims(verification) : [];
            const sentences = coverageLimitationsFor(context.stopReason, completion).map((limitation) => LIMITATIONS[limitation]);
            const sections = sectionsOf(artifact.markdown);
            // The status of the artifact is the status of the domain. No other path gives `verified`.
            expect(artifact.verificationStatus === 'verified', label).toBe(verificationStatus(value) === 'verified');
            expect(ReportArtifactSchema.safeParse(artifact).success, label).toBe(true);
            // Each caveat and each limit of the draft is in the trailing sections, with no top blockquote banner.
            expect(artifact.markdown.startsWith(`${TITLE}\n\n## Executive summary`), label).toBe(true);
            expect(sections[REPORT_HEADINGS.caveats]?.includes(DEGRADED_CAVEAT), label).toBe(labels.includes('degraded'));
            expect(sections[REPORT_HEADINGS.caveats]?.includes(UNCHECKED_CAVEAT), label).toBe(labels.includes('unverified'));
            expect(/The cited evidence (does not support|contradicts) this statement:/.test(sections[REPORT_HEADINGS.caveats] ?? ''), label).toBe(claims.length > 0);
            const limitation: string | undefined = sentences.length === 0 ? undefined : sentences.map((sentence) => `- ${sentence}`).join('\n');
            expect(sections[REPORT_HEADINGS.coverageLimitation] === limitation, `${label}: ${sections[REPORT_HEADINGS.coverageLimitation]}`).toBe(true);
            expect(artifact.markdown.includes(CUT), label).toBe(completion === 'interrupted');
            // The artifact has its parts, and each citation resolves to a source of its list.
            expect(reportSections(artifact.markdown)[0], label).toMatchObject({ level: 1, heading: TITLE.slice(2) });
            expect(sections[REPORT_HEADINGS.executiveSummary]?.trim().length > 0, label).toBe(true);
            expect(sections[REPORT_HEADINGS.directAnswer]?.trim().length > 0, label).toBe(true);
            expect(sections[REPORT_HEADINGS.researchDate], label).toBe('2026-11-28 (UTC). The research ended at 2026-11-28T03:00:00.000Z.');
            const check = checkCitations(artifact.markdown, context.sources);
            expect(check.unresolved, label).toEqual([]);
            const listed = [...(sections[REPORT_HEADINGS.sources] ?? '').matchAll(/^- (S\d+):/gm)].map((match) => match[1]);
            expect(listed, label).toEqual(['S1', 'S2', 'S10']);
            expect(artifact.revised, label).toBe(reportRevised(value));
            expect(artifact.markdown.includes('\r'), label).toBe(false);
            expect(artifact.markdown.endsWith('\n') && !artifact.markdown.endsWith('\n\n'), label).toBe(true);
            expect(artifact, label).toEqual(artifactOf(value, context));
          }
        }
      }
    }
    expect(built).toBe(ORIGINS.length * COMPLETIONS.length * 7 * contexts.length);
  });

  test('the builder changes nothing that it receives, and it gives the same artifact for the same input', () => {
    const value = deepFreeze(checked(draft({ completion: 'interrupted', text: INTERRUPTED_TEXT })));
    const context = deepFreeze(frame({ stopReason: 'budget' }));
    expect(artifactOf(value, context)).toEqual(artifactOf(value, context));
    expect(value.text).toBe(INTERRUPTED_TEXT);
    expect(context.caveats).toEqual(CAVEATS);
    // An artifact is a new object. It shares no array with the draft or with the frame.
    const artifact = artifactOf(value, context);
    expect(artifact).not.toBe(value);
    expect(Object.keys(artifact)).toEqual(['id', 'runId', 'version', 'markdown', 'verificationStatus', 'revised', 'createdAt']);
  });
});

describe('citations', () => {
  test('checkCitations resolves each citation against the index, in the order of the first appearance and each once', () => {
    const text = 'A [S2] b [S10] c [S2] d [S1] e [S3] f [S1].';
    expect(checkCitations(text, SOURCES)).toEqual({ cited: ['S2', 'S10', 'S1', 'S3'], unresolved: [] });
    expect(checkCitations(text, SOURCES.slice(0, 2))).toEqual({ cited: ['S2', 'S1'], unresolved: ['[S10]', '[S3]'] });
    expect(checkCitations('No citation.', SOURCES)).toEqual({ cited: [], unresolved: [] });
  });

  test('a bracket in a code block or an escaped bracket is text, not a citation', () => {
    const code = ['```', '[S99] and [s1]', '```', '', '~~~txt', '[S01]', '~~~', '', '``double [S97]``', '', '`[S98]` and \\[S97\\]'].join('\n');
    expect(checkCitations(code, SOURCES)).toEqual({ cited: [], unresolved: [] });
    // A fence of the other character inside a code block does not close it.
    const nested = ['~~~', '```', '[S99]', '~~~', '', '[S1]'].join('\n');
    expect(checkCitations(nested, SOURCES)).toEqual({ cited: ['S1'], unresolved: [] });
    // A fence with text after it is an opening fence, and a fence of backticks with a backtick in its text is no fence.
    const opening = ['```js', '[S99]', '```', '', '``` `code`', '[S96]', '', '```', '[S95]'].join('\n');
    expect(checkCitations(opening, SOURCES)).toEqual({ cited: [], unresolved: ['[S96]'] });
    // The text on the line after a closing fence is outside the code block.
    expect(checkCitations(['```', '[S99]', '```', '[S1]'].join('\n'), SOURCES)).toEqual({ cited: ['S1'], unresolved: [] });
    // A fence can have three spaces of indentation.
    expect(checkCitations(['   ```', '[S99]', '   ```', '', '[S1]'].join('\n'), SOURCES)).toEqual({ cited: ['S1'], unresolved: [] });
    // A fence with text after it opens a code block, so it does not close one.
    expect(checkCitations(['```', '[S99]', '```text', '[S98]', '```', '', '[S1]'].join('\n'), SOURCES)).toEqual({ cited: ['S1'], unresolved: [] });
  });
});

describe('URLs that the writer wrote', () => {
  const S1_URL = 'https://pricing.example.com/index';
  const S2_URL = 'https://reports.example.com/latency';
  const INVENTED = 'https://invented.example/a';
  const UNKNOWN_URL = (urls: readonly string[]): ReportError => ({
    code: 'unknown_url',
    urls,
    message: `The draft has ${urls.length === 1 ? '1 URL that is' : `${urls.length} URLs that are`} not the URL of a captured source: ${urls.join(' ')}.`,
  });
  const textWith = (sentence: string): string => [TITLE, '', '## Executive summary', '', `${sentence} [S10].`, '', '## Direct answer', '', ANSWER_SENTENCE].join('\n');
  const writerDraft = (sentence: string): ReportDraft => checked(draft({ text: textWith(sentence) }));

  test('checkUrls finds each URL outside code once, in the order of its first appearance', () => {
    const text = [
      `A link [pricing](${S1_URL}), an autolink <${S2_URL}>, a bare ${S1_URL} and a definition [ref]: ${S2_URL}.`,
      `The same link again: ${S1_URL}. Upper case: HTTPS://PRICING.EXAMPLE.COM/index.`,
      `Inline code \`${INVENTED}\` and a value in a block:`,
      '```',
      INVENTED,
      '```',
      `After the block: ${INVENTED},`,
    ].join('\n');
    expect(checkUrls(text, SOURCES)).toEqual({
      urls: [S1_URL, S2_URL, 'HTTPS://PRICING.EXAMPLE.COM/index', INVENTED],
      unknown: ['HTTPS://PRICING.EXAMPLE.COM/index', INVENTED],
    });
    expect(checkUrls('No address in this text. See section 3.2 and file report-1.html.', SOURCES)).toEqual({ urls: [], unknown: [] });
    // The report domain compares the exact URL: a source is captured with one form of its address.
    expect(checkUrls(`${S1_URL}/`, SOURCES).unknown).toEqual([`${S1_URL}/`]);
  });

  test('the punctuation at the end of a URL is removed before the comparison, and a bracket that closes one of the URL stays', () => {
    // [text with a URL, the URL that the comparison reads]
    const CASES: readonly [string, string][] = [
      [`See ${INVENTED}.`, INVENTED],
      [`(${INVENTED}),`, INVENTED],
      [`[pricing](${INVENTED})`, INVENTED],
      [`[pricing](<${INVENTED}>)`, INVENTED],
      [`[pricing](${INVENTED} "Pricing")`, INVENTED],
      [`"${INVENTED}?"`, INVENTED],
      [`https://en.wikipedia.org/wiki/Foo_(bar).`, 'https://en.wikipedia.org/wiki/Foo_(bar)'],
      [`https://en.wikipedia.org/wiki/Foo_(bar)`, 'https://en.wikipedia.org/wiki/Foo_(bar)'],
      [`(https://en.wikipedia.org/wiki/Foo_(bar)).`, 'https://en.wikipedia.org/wiki/Foo_(bar)'],
      [`(https://en.wikipedia.org/wiki/Foo_(bar)`, 'https://en.wikipedia.org/wiki/Foo_(bar)'],
      [`https://example.org/a[b]`, 'https://example.org/a[b]'],
      ['https://example.org/a...', 'https://example.org/a'],
      ['https://example.org/a:8080:', 'https://example.org/a:8080'],
    ];
    for (const [text, url] of CASES) {
      expect([text, checkUrls(text, []).urls], text).toEqual([text, [url]]);
    }
    // Only the end of a URL loses its punctuation.
    expect(withoutTrailingPunctuation('https://example.org/a.b?c=1.')).toBe('https://example.org/a.b?c=1');
    // The punctuation stays a part of the text of the report.
    const artifact = artifactOf(writerDraft(`(See ${S1_URL}).`));
    expect(artifact.markdown).toContain(`(See ${S1_URL}).`);
  });

  test('an invented link gives unknown_url, and the error lists the URL', () => {
    expect(failureOf(writerDraft(`Provider A is cheap [S1]([pricing](${INVENTED})).`))).toEqual(UNKNOWN_URL([INVENTED]));
    // The form of the probe of the review of T012: a Markdown link and a bare address.
    const probed = draft({
      text: [`# T`, '', '## Executive summary', '', `Provider A is cheap [S1](${INVENTED}). See https://invented.example/b.`, '', '## Direct answer', '', 'Yes [S1].'].join('\n'),
    });
    expect(failureOf(checked(probed))).toEqual(
      UNKNOWN_URL([INVENTED, 'https://invented.example/b']),
    );
    // An autolink and the address of an image give the same error.
    expect(failureOf(writerDraft(`See <${INVENTED}>`))).toEqual(UNKNOWN_URL([INVENTED]));
    expect(failureOf(writerDraft(`![chart](${INVENTED}/chart.png)`))).toEqual(UNKNOWN_URL([`${INVENTED}/chart.png`]));
  });

  test('the URL of a captured source passes, and the artifact keeps it', () => {
    const artifact = artifactOf(writerDraft(`Provider A publishes prices [S1](${S1_URL}). See also <${S2_URL}> and ${S1_URL}.`));
    expect(artifact.verificationStatus).toBe('verified');
    expect(artifact.markdown).toContain(`Provider A publishes prices [S1](${S1_URL}). See also <${S2_URL}> and ${S1_URL}.`);
    expect(SOURCE_LINES).toContain(`- S1: Inference provider pricing index <${S1_URL}>`);
  });

  test('the source list marks the primary sources, and it states the mark once after the list', () => {
    const marked = SOURCES.map((source) => (source.citationId === 'S10' ? { ...source, primary: true as const } : source));
    const artifact = artifactOf(checked(draft()), frame({ sources: marked }));
    expect(sectionsOf(artifact.markdown).Sources).toBe(
      [
        '- S1: Inference provider pricing index <https://pricing.example.com/index>',
        '- S2: Latency report 2026 <https://reports.example.com/latency>',
        '- S10: Cache pricing <https://pricing.example.com/cache> (primary source)',
        '',
        PRIMARY_SOURCE_LEGEND,
      ].join('\n'),
    );
    // A report with no primary source has no mark and no legend.
    expect(sectionsOf(artifactOf(checked(draft())).markdown).Sources).toBe(SOURCE_LINES);
  });

  test('the source list states the canonical link of a page, which has no parameter that tracks a reader', () => {
    const tracked = SOURCES.map((source) =>
      source.citationId === 'S1' ? { ...source, url: 'https://pricing.example.com/index?email_hash=abc', canonicalUrl: S1_URL } : source,
    );
    const artifact = artifactOf(checked(draft()), frame({ sources: tracked }));
    expect(sectionsOf(artifact.markdown).Sources).toContain(`- S1: Inference provider pricing index <${S1_URL}>`);
  });

  test('a URL in inline code or in a code block passes', () => {
    const code = [`The address is \`${INVENTED}\` in the configuration:`, '', '```dotenv', `ENDPOINT=${INVENTED}`, '```', '', `A value in a fenced block with another fence inside:`, '', '~~~', '```', INVENTED, '~~~'].join('\n');
    const result = build(checked(draft({ text: [TITLE, '', '## Executive summary', '', `${code}`, '', '## Direct answer', '', ANSWER_SENTENCE].join('\n') })));
    expect(result.success, JSON.stringify(result)).toBe(true);
    if (!result.success) return;
    expect(result.value.markdown).toContain(code);
    expect(result.value.verificationStatus).toBe('verified');
  });

  test('a backslash ends a URL, and an address with http is an address', () => {
    // [text with a URL, the URL that the comparison reads]
    const CASES: readonly [string, string][] = [
      // A table of Markdown escapes a pipe with a backslash. The backslash and the pipe are not parts of the URL.
      [`| ${INVENTED}\\| next cell |`, INVENTED],
      // A backslash that follows an address ends it, as a space does.
      [`See ${INVENTED}\\. then more text.`, INVENTED],
      ['http://invented.example/a', 'http://invented.example/a'],
      ['HTTP://INVENTED.EXAMPLE/A.', 'HTTP://INVENTED.EXAMPLE/A'],
      // A character of format is not a part of a URL, as a space is not: a zero-width space and a soft hyphen.
      [`See ${INVENTED}\u200Bmore.`, INVENTED],
      [`See ${INVENTED}\u00ADmore.`, INVENTED],
    ];
    for (const [text, url] of CASES) {
      expect([text, checkUrls(text, []).urls], text).toEqual([text, [url]]);
    }
    const both = 'See http://invented.example/a and HTTPS://invented.example/b.';
    expect(checkUrls(both, SOURCES)).toEqual({
      urls: ['http://invented.example/a', 'HTTPS://invented.example/b'],
      unknown: ['http://invented.example/a', 'HTTPS://invented.example/b'],
    });
    // The artifact is not built with an address with http that the writer wrote.
    expect(failureOf(writerDraft('See <http://invented.example/a>.'))).toEqual(UNKNOWN_URL(['http://invented.example/a']));
  });

  test('a draft with an unknown citation and an unknown URL gives unknown_citation: the citations are checked first', () => {
    const text = [TITLE, '', '## Executive summary', '', `Provider A is cheap [S99](${INVENTED}).`, '', '## Direct answer', '', ANSWER_SENTENCE].join('\n');
    expect(failureOf(checked(draft({ text })))).toEqual({
      code: 'unknown_citation',
      citations: ['[S99]'],
      message: 'The draft has 1 citation without a captured source: [S99].',
    });
    // Without the unknown citation, the same draft gives the error of the URL.
    const withCitation = text.replace('[S99]', '[S1]');
    expect(failureOf(checked(draft({ text: withCitation })))).toEqual(UNKNOWN_URL([INVENTED]));
    // A draft with no citation and an unknown address also gives the error of the address: that error comes before
    // the count of the citations.
    const unsourced = [TITLE, '', '## Executive summary', '', `See ${INVENTED}.`, '', '## Direct answer', '', 'Nothing to cite.'].join('\n');
    expect(failureOf(checked(draft({ text: unsourced })))).toEqual(UNKNOWN_URL([INVENTED]));
    expect(failureOf(checked(draft({ text: unsourced.replace(INVENTED, S1_URL) })))).toMatchObject({ code: 'no_citations' });
  });

  test('[S1](https://invented.example/a) gives unknown_url, although the citation resolves', () => {
    const text = textWith(`Provider A is cheap [S1](${INVENTED})`);
    expect(checkCitations(text, SOURCES)).toMatchObject({ cited: ['S1', 'S10'] });
    expect(checkCitations(text, SOURCES).unresolved).toEqual([]);
    expect(failureOf(checked(draft({ text })))).toEqual(UNKNOWN_URL([INVENTED]));
    // A draft with no citation gives no_citations, also when the draft has a URL.
    const unsourced = [TITLE, '', '## Executive summary', '', `See ${S1_URL}.`, '', '## Direct answer', '', 'Nothing to cite.'].join('\n');
    expect(failureOf(checked(draft({ text: unsourced })))).toMatchObject({ code: 'no_citations' });
  });

  test('the URLs that the report domain writes stay out of the check: a caveat keeps its address as text', () => {
    // A caveat of the research is data and not text of the writer. The report shows its address as text.
    const artifact = artifactOf(writerDraft('Provider A is cheap.'), frame({ caveats: ['Caveat with a URL: https://invented.example/c'] }));
    expect(artifact.markdown).toContain('- Caveat with a URL: https\\://invented.example/c');
  });
});

describe('module boundary', () => {
  const dir = resolve(import.meta.dir, '../src/research/reports');
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
  const sources = files.map((file) => [file, readFileSync(join(dir, file), 'utf8')] as const);
  const imports = sources.flatMap(([file, source]) =>
    [...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((match) => [file, match[1]] as const),
  );

  test('the report domain has the expected files', () => {
    expect(files.sort()).toEqual(['artifact.ts', 'citations.ts', 'claims.ts', 'drafts.ts', 'fallback.ts', 'index.ts', 'markdown.ts', 'types.ts', 'verification.ts']);
    expect(imports.length).toBeGreaterThanOrEqual(12);
  });

  test('the report domain imports no outer layer, no module of a runtime and no code of another domain', () => {
    for (const [file, specifier] of imports) {
      const allowed =
        /^\.\/[a-z]+$/.test(specifier) ||
        specifier === '../../service/validation/limits' ||
        specifier === '../runs/index' ||
        specifier === '../evidence/index';
      expect(allowed, `${file} imports ${specifier}`).toBe(true);
    }
    for (const [file, source] of sources) {
      // The run domain and the evidence domain supply types only.
      const other = /^import\s+(type\s+)?\{[^}]*\}\s+from\s+['"]\.\.\/(?:runs|evidence)\/index['"];$/gm;
      const found = [...source.matchAll(other)];
      expect(found.length > 0 || !/\.\.\/(?:runs|evidence)\//.test(source), `${file} imports another domain in another form`).toBe(true);
      for (const match of found) expect(match[1], `${file} imports code of another domain`).toBe('type ');
      expect(source, `${file} has a dynamic import`).not.toMatch(/\bimport\(/);
    }
  });

  test('the report domain uses no network, no file and no database', () => {
    for (const [file, source] of sources) {
      expect(source, `${file} uses a runtime`).not.toMatch(/\b(?:fetch|WebSocket|XMLHttpRequest|require\(|Bun\.|process\.|Deno\.|node:|bun:|pg|absurd)\b/);
    }
  });
});
