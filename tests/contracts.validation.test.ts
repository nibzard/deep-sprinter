import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import openapiDocument from '../src/api/openapi.json';
import {
  API_RUN_STATUSES,
  CURSOR_MAX_CHARS,
  ResearchEventSchema,
  ResearchEventsSchema,
  ResearchRunLinksSchema,
  ResearchRunListSchema,
  ResearchRunReportSchema,
  ResearchRunSchema,
  RunStatsSchema,
  SourceListSchema,
  SourceSchema,
  type ApiResearchEvent,
} from '../src/api/responses';
import type { FindingCard, SourceSnapshot, Visual } from '../src/research/evidence/index';
import type { ReportArtifact } from '../src/research/reports/index';
import type { RunCapabilities, RunLimits } from '../src/research/runs/index';
import type { CreateRunInput, RunCoverage, RunCursor, RunEvent, RunEventPayload, RunParams, RunSnapshot, RunTimings, RunUsage } from '../src/service/index';
import {
  CONTRACT_ISSUE_REASONS,
  ContractValidationError,
  parseContract,
  safeParseContract,
  type ContractIssueReason,
} from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { SourceUrlSchema } from '../src/service/validation/primitives';
import {
  API_DEPTHS,
  CHART_TYPES,
  CLAIM_STATUSES,
  OPTIMIZE_FOR,
  REPORT_WRITER_MODES,
  RUN_LIFECYCLE_STATUSES,
  RUN_PHASES,
  SOURCE_CAPTURE_TYPES,
  SOURCE_PROVIDERS,
  STOP_REASONS,
  TERMINAL_RUN_STATUSES,
  VERIFICATION_STATUSES,
  CreateRunInputSchema,
  CreateRunPayloadSchema,
  FindingCardSchema,
  ReportArtifactSchema,
  RunCapabilitiesSchema,
  RunCursorSchema,
  RunEventPayloadSchema,
  RunEventSchema,
  RunLimitsSchema,
  RunParamsSchema,
  RunCoverageSchema,
  RunSnapshotSchema,
  RunTimingsSchema,
  RunUsageSchema,
  SourceSnapshotSchema,
  VisualSchema,
} from '../src/service/validation/schemas';
import {
  TIMESTAMP,
  apiEventFixtures,
  apiEventsFixture,
  apiReportFixture,
  apiRunFixture,
  apiRunListFixture,
  apiRunningRunFixture,
  apiSourceFixture,
  apiSourceListFixture,
  capabilitiesFixture,
  createRunInputFixture,
  createRunPayloadFixture,
  findingCardFixtures,
  reportArtifactFixture,
  runEventFixtures,
  runSnapshotFixture,
  sourceSnapshotFixture,
} from './fixtures/contracts';

// Assignability alone accepts a dropped optional field, so `Marked` wraps each one in a tuple at every depth.
type Marked<T> = T extends readonly (infer Item)[] ? Marked<Item>[]
  : T extends object
    ? { [K in keyof T]-?: {} extends Pick<T, K> ? [Marked<T[K]>] : Marked<T[K]> }
    : T;
// `Parity` is true when a schema output and its TypeScript type have the same fields, optional ones included.
type Parity<Actual, Declared> = [Marked<Actual>] extends [Marked<Declared>]
  ? [Marked<Declared>] extends [Marked<Actual>]
    ? true
    : false
  : false;
type ExpectTrue<Check extends true> = Check;
/** The create-run request body: the service input without the idempotency key. */
type CreateRunPayload = { [K in keyof CreateRunInput as K extends 'idempotencyKey' ? never : K]: CreateRunInput[K] };

// `bun run typecheck` fails when a schema and its TypeScript type drift apart.
type CreateRunPayloadParity = ExpectTrue<Parity<z.output<typeof CreateRunPayloadSchema>, CreateRunPayload>>;
type CreateRunInputParity = ExpectTrue<Parity<z.output<typeof CreateRunInputSchema>, CreateRunInput>>;
type RunCapabilitiesParity = ExpectTrue<Parity<z.output<typeof RunCapabilitiesSchema>, RunCapabilities>>;
type FindingCardParity = ExpectTrue<Parity<z.output<typeof FindingCardSchema>, FindingCard>>;
type VisualParity = ExpectTrue<Parity<z.output<typeof VisualSchema>, Visual>>;
type SourceSnapshotParity = ExpectTrue<Parity<z.output<typeof SourceSnapshotSchema>, SourceSnapshot>>;
type ReportArtifactParity = ExpectTrue<Parity<z.output<typeof ReportArtifactSchema>, ReportArtifact>>;
// `params` of a run snapshot is the effective request of the run. The service returns the same values in each run.
type RunParamsParity = ExpectTrue<Parity<z.output<typeof RunParamsSchema>, RunParams>>;
// The snapshot also returns the limits in force for the run (`limits` of `ResearchRun`).
type RunLimitsParity = ExpectTrue<Parity<z.output<typeof RunLimitsSchema>, RunLimits>>;
// The snapshot also returns the stage times, the coverage of the plan and the usage (`timings`, `coverage` and `usage` of `ResearchRun`).
type RunTimingsParity = ExpectTrue<Parity<z.output<typeof RunTimingsSchema>, RunTimings>>;
type RunCoverageParity = ExpectTrue<Parity<z.output<typeof RunCoverageSchema>, RunCoverage>>;
type RunUsageParity = ExpectTrue<Parity<z.output<typeof RunUsageSchema>, RunUsage>>;
type RunSnapshotParity = ExpectTrue<Parity<z.output<typeof RunSnapshotSchema>, RunSnapshot>>;
type RunEventPayloadParity = ExpectTrue<Parity<z.output<typeof RunEventPayloadSchema>, RunEventPayload>>;
type RunEventParity = ExpectTrue<Parity<z.output<typeof RunEventSchema>, RunEvent>>;
// The cursor of a page is the input of the list of the service, and the adapter of the HTTP boundary encodes it.
type RunCursorParity = ExpectTrue<Parity<z.output<typeof RunCursorSchema>, RunCursor>>;
/** The event of the HTTP boundary: `payload` has the members of one event type of the service, and the envelope has its `type`. */
type PublicEventOf<P extends RunEventPayload> = P extends unknown
  ? { id: number; runId: string; type: P['type']; payload: Omit<P, 'type'>; createdAt: string }
  : never;
// `ResearchEvent` in the document has the payload of each event type of the service inside an envelope.
type ApiResearchEventParity = ExpectTrue<Parity<ApiResearchEvent, PublicEventOf<RunEventPayload>>>;

const L = CONTRACT_LIMITS;
const SOURCE_LINK = 'https://example.org/pricing-index';
const SOURCE_TITLE = 'Inference provider pricing index';
const VISUAL_KINDS = VisualSchema.options.map((option) => option.shape.kind.value);
const RUN_EVENT_TYPES = RunEventPayloadSchema.options.map((option) => option.shape.type.value);
const publicEventOf = (type: RunEventPayload['type']): z.ZodObject =>
  ResearchEventSchema.options.find((option) => option.shape.type.value === type)!;
/** A cursor of a page: the position of a run of the snapshot fixture in the list of the runs. */
const runCursor = { createdAt: runSnapshotFixture.createdAt, id: runSnapshotFixture.id };
const CONTRACT_OBJECTS: [string, z.ZodType, object][] = [
  ['create-run payload', CreateRunPayloadSchema, createRunPayloadFixture],
  ['create-run input', CreateRunInputSchema, createRunInputFixture],
  ['run capabilities', RunCapabilitiesSchema, capabilitiesFixture],
  ['run snapshot', RunSnapshotSchema, runSnapshotFixture],
  ['finding card', FindingCardSchema, findingCardFixtures.finding],
  ['source snapshot', SourceSnapshotSchema, sourceSnapshotFixture],
  ['report artifact', ReportArtifactSchema, reportArtifactFixture],
  ['run cursor', RunCursorSchema, runCursor],
  ['public run', ResearchRunSchema, apiRunFixture],
  ['public run list', ResearchRunListSchema, apiRunListFixture],
  ['public source', SourceSchema, apiSourceFixture],
  ['public source list', SourceListSchema, apiSourceListFixture],
  ['public report', ResearchRunReportSchema, apiReportFixture],
];
const ALL_CASES: [string, z.ZodType, object][] = [
  ...CONTRACT_OBJECTS,
  ...VISUAL_KINDS.map((kind): [string, z.ZodType, object] => [
    `card with a ${kind} visual`,
    FindingCardSchema,
    findingCardFixtures[kind],
  ]),
  ...RUN_EVENT_TYPES.map((type): [string, z.ZodType, object] => [
    `${type} event`,
    RunEventSchema,
    runEventFixtures[type],
  ]),
  ['public events page', ResearchEventsSchema, apiEventsFixture],
];

function rejectionOf(schema: z.ZodType, input: unknown, label = 'a value'): ContractValidationError {
  try {
    parseContract(schema, input);
  } catch (error) {
    if (error instanceof ContractValidationError) return error;
    throw error;
  }
  throw new Error(`The contract schema accepted ${label} that it must reject`);
}

function expectIssue(error: ContractValidationError, path: string, reason: ContractIssueReason): void {
  expect(error.issues).toContainEqual({ path, reason, message: expect.any(String) });
}

function accepts(schema: z.ZodType, input: unknown): void {
  expect(() => parseContract(schema, input)).not.toThrow();
}

const clone = <T>(value: T): T => structuredClone(value);
const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
/** A copy of `value` without one key. JSON data has no key with an `undefined` value. */
const withoutKey = (value: object, name: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));
/** Text with one code point more than the limit permits. */
const over = (limit: keyof typeof L): string => 'x'.repeat(L[limit] + 1);
const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `id_${index}`);
const sources = (count: number): { id: string; title: string; url: string }[] =>
  Array.from({ length: count }, (_, index) => ({ id: `src_${index}`, title: `Source ${index}`, url: SOURCE_LINK }));

const card = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...clone(findingCardFixtures.finding),
  ...patch,
});
const cardWithVisual = (visual: Record<string, unknown>): Record<string, unknown> => card({ visual });
const chart = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  cardWithVisual({ ...clone(findingCardFixtures.chart.visual), ...patch });
const table = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  cardWithVisual({ ...clone(findingCardFixtures.table.visual), ...patch });
const metric = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  cardWithVisual({ kind: 'metric', value: 0.42, unit: 'USD', label: 'Cost per verified report', ...patch });
const comparison = (entries: unknown): Record<string, unknown> => cardWithVisual({ kind: 'comparison', entries });
const cardLink = (url: string): Record<string, unknown> => card({ sources: [{ id: 'src_pricing', title: SOURCE_TITLE, url }] });
const payload = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...createRunPayloadFixture,
  ...patch,
});
const harness = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  payload({ harness: { type: 'massively_parallel', ...patch } });
const snapshot = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...clone(runSnapshotFixture),
  ...patch,
});
const snapshotHarness = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  snapshot({ harness: { type: 'massively_parallel', ...patch } });
const snapshotLimits = (patch: Record<string, unknown>): Record<string, unknown> =>
  snapshot({ limits: { ...runSnapshotFixture.limits, ...patch } });
const snapshotUsage = (patch: Record<string, unknown>): Record<string, unknown> =>
  snapshot({ usage: { ...runSnapshotFixture.usage, ...patch } });
const stats = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'run.stats',
  activeBranches: 6,
  sourcesExamined: 14,
  findings: 3,
  ...patch,
});
const terminal = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'run.terminal',
  status: 'failed',
  ...patch,
});
const sourceLink = (patch: Record<string, unknown>): Record<string, unknown> => ({
  ...clone(sourceSnapshotFixture),
  ...patch,
});
const capabilities = (patch: Record<string, unknown>): Record<string, unknown> => ({
  ...clone(capabilitiesFixture),
  ...patch,
});
const fastLimits = (patch: Record<string, unknown>): Record<string, unknown> =>
  capabilities({ limits: { ...clone(capabilitiesFixture.limits), fast: { ...capabilitiesFixture.limits.fast, ...patch } } });
const deepLimits = (patch: Record<string, unknown>): Record<string, unknown> =>
  capabilities({ limits: { ...clone(capabilitiesFixture.limits), deep: { ...capabilitiesFixture.limits.deep, ...patch } } });
const apiRun = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ ...clone(apiRunFixture), ...patch });
const apiRunningRun = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ ...clone(apiRunningRunFixture), ...patch });
const apiSource = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ ...clone(apiSourceFixture), ...patch });
const apiReport = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ ...clone(apiReportFixture), ...patch });
const apiEvent = (type: RunEventPayload['type'], patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...clone(apiEventFixtures[type]),
  ...patch,
});

interface Rejection {
  name: string;
  schema: z.ZodType;
  input: unknown;
  path: string;
  reason: ContractIssueReason;
  /** The entry of `CONTRACT_LIMITS` that the case breaks. */
  limit?: keyof typeof L;
}

const REJECTIONS: Rejection[] = [
  // Unknown visual kinds and unknown members of other tagged unions.
  { name: 'an unknown visual kind', schema: FindingCardSchema, input: cardWithVisual({ kind: 'sparkline' }), path: 'visual.kind', reason: 'invalid_discriminator' },
  { name: 'a visual without a kind', schema: FindingCardSchema, input: cardWithVisual({}), path: 'visual.kind', reason: 'invalid_discriminator' },
  { name: 'a visual whose kind is not a string', schema: FindingCardSchema, input: cardWithVisual({ kind: 7 }), path: 'visual.kind', reason: 'invalid_discriminator' },
  { name: 'an unknown run event type', schema: RunEventPayloadSchema, input: stats({ type: 'run.progress' }), path: 'type', reason: 'invalid_discriminator' },
  { name: 'a run event type that is not a string', schema: RunEventPayloadSchema, input: stats({ type: ['run.stats'] }), path: 'type', reason: 'invalid_discriminator' },
  { name: 'a harness type this deployment cannot run', schema: CreateRunPayloadSchema, input: payload({ harness: { type: 'single_agent' } }), path: 'harness.type', reason: 'invalid_discriminator' },
  { name: 'an unknown visual kind inside an event', schema: RunEventPayloadSchema, input: { type: 'finding.upserted', finding: cardWithVisual({ kind: 'iframe', src: SOURCE_LINK }) }, path: 'finding.visual.kind', reason: 'invalid_discriminator' },

  // Non-numeric chart points and metric values.
  { name: 'a chart point value given as a numeric string', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: '25' }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a chart point value given as an expression', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: '=SUM(A1:A2)' }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a null chart point value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: null }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a NaN chart point value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: NaN }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'an infinite chart point value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: Infinity }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a chart point without a value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50' }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a metric value given as a numeric string', schema: FindingCardSchema, input: metric({ value: '0.42' }), path: 'visual.value', reason: 'invalid_type' },
  { name: 'a NaN metric value', schema: FindingCardSchema, input: metric({ value: NaN }), path: 'visual.value', reason: 'invalid_type' },

  // Row widths.
  { name: 'a table row with fewer cells than columns', schema: FindingCardSchema, input: table({ rows: [['Fast', '25 s']] }), path: 'visual.rows[0]', reason: 'row_width_mismatch' },
  { name: 'a table row with more cells than columns', schema: FindingCardSchema, input: table({ rows: [['Fast', '25 s', '45 s', 'extra']] }), path: 'visual.rows[0]', reason: 'row_width_mismatch' },
  { name: 'a cell provenance row with fewer cells than columns', schema: FindingCardSchema, input: table({ cellProvenance: [[null], [null, { claimId: 'claim_latency_p50' }, null]] }), path: 'visual.cellProvenance[0]', reason: 'row_width_mismatch' },
  { name: 'a cell provenance grid with fewer rows than the table', schema: FindingCardSchema, input: table({ cellProvenance: [[null, null, null]] }), path: 'visual.cellProvenance', reason: 'provenance_shape_mismatch' },
  { name: 'a table row with the wrong width inside a snapshot', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), findings: [table({ rows: [['Fast']] })] }, path: 'findings[0].visual.rows[0]', reason: 'row_width_mismatch' },

  // A wrong shape gets a typed error, never an error of a rule that counts the cells.
  { name: 'a table whose columns are not an array', schema: FindingCardSchema, input: table({ columns: 'Mode', cellProvenance: undefined }), path: 'visual.columns', reason: 'invalid_type' },
  { name: 'a table whose rows are not an array', schema: FindingCardSchema, input: table({ rows: 'Fast', cellProvenance: undefined }), path: 'visual.rows', reason: 'invalid_type' },
  { name: 'a table row that is not an array', schema: FindingCardSchema, input: table({ rows: ['Fast'], cellProvenance: undefined }), path: 'visual.rows[0]', reason: 'invalid_type' },
  { name: 'a table cell that is not a string', schema: FindingCardSchema, input: table({ rows: [['Fast', 25, '45 s']], cellProvenance: undefined }), path: 'visual.rows[0][1]', reason: 'invalid_type' },
  { name: 'a cell provenance grid that is not an array', schema: FindingCardSchema, input: table({ cellProvenance: 'none' }), path: 'visual.cellProvenance', reason: 'invalid_type' },
  { name: 'a cell provenance row that is not an array', schema: FindingCardSchema, input: table({ cellProvenance: [null, [null, null, null]] }), path: 'visual.cellProvenance[0]', reason: 'invalid_type' },
  { name: 'a cell provenance cell that is a number', schema: FindingCardSchema, input: table({ cellProvenance: [[1, null, null], [null, null, null]] }), path: 'visual.cellProvenance[0][0]', reason: 'invalid_type' },
  { name: 'a chart whose points are not an array', schema: FindingCardSchema, input: chart({ points: { label: 'Fast p50', value: 25 } }), path: 'visual.points', reason: 'invalid_type' },
  { name: 'a chart point that is not an object', schema: FindingCardSchema, input: chart({ points: [25] }), path: 'visual.points[0]', reason: 'invalid_type' },
  { name: 'a comparison whose entries are not an array', schema: FindingCardSchema, input: comparison('Fast, Deep'), path: 'visual.entries', reason: 'invalid_type' },
  { name: 'a card whose sources are not an array', schema: FindingCardSchema, input: card({ sources: SOURCE_LINK }), path: 'sources', reason: 'invalid_type' },
  { name: 'capabilities whose writer modes are not an array', schema: RunCapabilitiesSchema, input: capabilities({ writerModes: 'sota' }), path: 'writerModes', reason: 'invalid_type' },

  // Over-length text and counts. Each entry of `CONTRACT_LIMITS` has at least one case.
  { name: 'a card title over the length limit', limit: 'cardTitleChars', schema: FindingCardSchema, input: card({ title: over('cardTitleChars') }), path: 'title', reason: 'too_big' },
  { name: 'a card summary over the length limit', limit: 'cardSummaryChars', schema: FindingCardSchema, input: card({ summary: over('cardSummaryChars') }), path: 'summary', reason: 'too_big' },
  { name: 'a card id over the length limit', limit: 'idChars', schema: FindingCardSchema, input: card({ id: over('idChars') }), path: 'id', reason: 'too_big' },
  { name: 'a source id over the length limit', limit: 'idChars', schema: SourceSnapshotSchema, input: sourceLink({ id: over('idChars') }), path: 'id', reason: 'too_big' },
  { name: 'a card with more citations than the limit', limit: 'cardCitations', schema: FindingCardSchema, input: card({ claimIds: ids(L.cardCitations + 1) }), path: 'claimIds', reason: 'too_big' },
  { name: 'a card with more source ids than the limit', limit: 'cardCitations', schema: FindingCardSchema, input: card({ sourceIds: ids(L.cardCitations + 1) }), path: 'sourceIds', reason: 'too_big' },
  { name: 'a chart point with more source ids than the limit', limit: 'cardCitations', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: 25, sourceIds: ids(L.cardCitations + 1) }] }), path: 'visual.points[0].sourceIds', reason: 'too_big' },
  { name: 'a card with more sources than the limit', limit: 'cardSources', schema: FindingCardSchema, input: card({ sources: sources(L.cardSources + 1) }), path: 'sources', reason: 'too_big' },
  { name: 'a card source title over the length limit', limit: 'sourceTitleChars', schema: FindingCardSchema, input: card({ sources: [{ id: 'src_pricing', title: over('sourceTitleChars'), url: SOURCE_LINK }] }), path: 'sources[0].title', reason: 'too_big' },
  { name: 'a source snapshot title over the length limit', limit: 'sourceTitleChars', schema: SourceSnapshotSchema, input: sourceLink({ title: over('sourceTitleChars') }), path: 'title', reason: 'too_big' },
  { name: 'a card source link over the length limit', limit: 'urlChars', schema: FindingCardSchema, input: cardLink(`https://example.org/${'a'.repeat(L.urlChars)}`), path: 'sources[0].url', reason: 'too_big' },
  { name: 'a source snapshot link over the length limit', limit: 'urlChars', schema: SourceSnapshotSchema, input: sourceLink({ url: `https://example.org/${'a'.repeat(L.urlChars)}` }), path: 'url', reason: 'too_big' },
  { name: 'a canonical link over the length limit', limit: 'urlChars', schema: SourceSnapshotSchema, input: sourceLink({ canonicalUrl: `https://example.org/${'a'.repeat(L.urlChars)}` }), path: 'canonicalUrl', reason: 'too_big' },
  { name: 'a metric label over the length limit', limit: 'labelChars', schema: FindingCardSchema, input: metric({ label: over('labelChars') }), path: 'visual.label', reason: 'too_big' },
  { name: 'a comparison entry label over the length limit', limit: 'labelChars', schema: FindingCardSchema, input: comparison([{ label: over('labelChars'), value: '25 s' }, { label: 'Deep mode', value: '60 s' }]), path: 'visual.entries[0].label', reason: 'too_big' },
  { name: 'a metric unit over the length limit', limit: 'unitChars', schema: FindingCardSchema, input: metric({ unit: over('unitChars') }), path: 'visual.unit', reason: 'too_big' },
  { name: 'a chart unit over the length limit', limit: 'unitChars', schema: FindingCardSchema, input: chart({ unit: over('unitChars') }), path: 'visual.unit', reason: 'too_big' },
  { name: 'a metric date over the length limit', limit: 'asOfChars', schema: FindingCardSchema, input: metric({ asOf: over('asOfChars') }), path: 'visual.asOf', reason: 'too_big' },
  { name: 'a comparison value over the length limit', limit: 'comparisonValueChars', schema: FindingCardSchema, input: comparison([{ label: 'Fast mode', value: over('comparisonValueChars') }, { label: 'Deep mode', value: '60 s' }]), path: 'visual.entries[0].value', reason: 'too_big' },
  { name: 'a comparison with six entries', limit: 'comparisonEntriesMax', schema: FindingCardSchema, input: comparison(Array.from({ length: L.comparisonEntriesMax + 1 }, (_, index) => ({ label: `Entry ${index}`, value: `${index}` }))), path: 'visual.entries', reason: 'too_big' },
  { name: 'a comparison with one entry', limit: 'comparisonEntriesMin', schema: FindingCardSchema, input: comparison([{ label: 'Fast mode', value: '25 s' }]), path: 'visual.entries', reason: 'too_small' },
  { name: 'a chart point label over the length limit', limit: 'chartPointLabelChars', schema: FindingCardSchema, input: chart({ points: [{ label: over('chartPointLabelChars'), value: 25 }] }), path: 'visual.points[0].label', reason: 'too_big' },
  { name: 'a chart with more points than the limit', limit: 'chartPointsMax', schema: FindingCardSchema, input: chart({ points: Array.from({ length: L.chartPointsMax + 1 }, (_, index) => ({ label: `Point ${index}`, value: index })) }), path: 'visual.points', reason: 'too_big' },
  { name: 'a chart without points', schema: FindingCardSchema, input: chart({ points: [] }), path: 'visual.points', reason: 'too_small' },
  { name: 'a table column label over the length limit', limit: 'tableColumnLabelChars', schema: FindingCardSchema, input: table({ columns: [over('tableColumnLabelChars'), 'p50', 'p95'] }), path: 'visual.columns[0]', reason: 'too_big' },
  { name: 'a table with more columns than the limit', limit: 'tableColumnsMax', schema: FindingCardSchema, input: table({ columns: Array.from({ length: L.tableColumnsMax + 1 }, (_, index) => `Column ${index}`), cellProvenance: undefined }), path: 'visual.columns', reason: 'too_big' },
  { name: 'a table without columns', schema: FindingCardSchema, input: table({ columns: [], cellProvenance: undefined }), path: 'visual.columns', reason: 'too_small' },
  { name: 'a table cell over the length limit', limit: 'tableCellChars', schema: FindingCardSchema, input: table({ rows: [[over('tableCellChars'), '25 s', '45 s']] }), path: 'visual.rows[0][0]', reason: 'too_big' },
  { name: 'a table with more rows than the limit', limit: 'tableRowsMax', schema: FindingCardSchema, input: table({ rows: Array.from({ length: L.tableRowsMax + 1 }, () => ['Fast', '25 s', '45 s']), cellProvenance: undefined }), path: 'visual.rows', reason: 'too_big' },
  { name: 'a table without rows', schema: FindingCardSchema, input: table({ rows: [], cellProvenance: undefined }), path: 'visual.rows', reason: 'too_small' },
  { name: 'a topic over the length limit', limit: 'topicChars', schema: CreateRunPayloadSchema, input: payload({ topic: over('topicChars') }), path: 'topic', reason: 'too_big' },
  { name: 'a snapshot topic over the length limit', limit: 'topicChars', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), topic: over('topicChars') }, path: 'topic', reason: 'too_big' },
  { name: 'an idempotency key shorter than 8 characters', limit: 'idempotencyKeyMinChars', schema: CreateRunInputSchema, input: { ...clone(createRunInputFixture), idempotencyKey: 'abc' }, path: 'idempotencyKey', reason: 'too_small' },
  { name: 'an idempotency key over the length limit', limit: 'idempotencyKeyMaxChars', schema: CreateRunInputSchema, input: { ...clone(createRunInputFixture), idempotencyKey: 'k'.repeat(L.idempotencyKeyMaxChars + 1) }, path: 'idempotencyKey', reason: 'too_big' },
  { name: 'a writer label over the length limit', limit: 'writerLabelChars', schema: RunCapabilitiesSchema, input: capabilities({ defaultWriterLabel: over('writerLabelChars') }), path: 'defaultWriterLabel', reason: 'too_big' },
  { name: 'a snapshot with more findings than the limit', limit: 'snapshotFindings', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), findings: Array.from({ length: L.snapshotFindings + 1 }, () => clone(findingCardFixtures.finding)) }, path: 'findings', reason: 'too_big' },
  { name: 'a content hash over the length limit', limit: 'contentHashChars', schema: SourceSnapshotSchema, input: sourceLink({ contentHash: over('contentHashChars') }), path: 'contentHash', reason: 'too_big' },
  { name: 'a content reference over the length limit', limit: 'contentRefChars', schema: SourceSnapshotSchema, input: sourceLink({ contentRef: over('contentRefChars') }), path: 'contentRef', reason: 'too_big' },
  { name: 'an independence group over the length limit', limit: 'independenceGroupChars', schema: SourceSnapshotSchema, input: sourceLink({ independenceGroup: over('independenceGroupChars') }), path: 'independenceGroup', reason: 'too_big' },
  { name: 'a report over the length limit', limit: 'reportChars', schema: ReportArtifactSchema, input: { ...clone(reportArtifactFixture), markdown: over('reportChars') }, path: 'markdown', reason: 'too_big' },
  { name: 'a report delta over the length limit', limit: 'reportChars', schema: RunEventPayloadSchema, input: { type: 'report.delta', version: 1, offset: 0, text: over('reportChars') }, path: 'text', reason: 'too_big' },
  { name: 'a terminal reason over the length limit', limit: 'terminalReasonChars', schema: RunEventPayloadSchema, input: terminal({ reason: over('terminalReasonChars') }), path: 'reason', reason: 'too_big' },

  // Unsafe URI schemes and malformed links.
  { name: 'a card source link with a javascript: scheme', schema: FindingCardSchema, input: cardLink('javascript:alert(1)'), path: 'sources[0].url', reason: 'unsafe_uri_scheme' },
  { name: 'a card source link with a data: scheme', schema: FindingCardSchema, input: cardLink('data:text/html,<script>alert(1)</script>'), path: 'sources[0].url', reason: 'unsafe_uri_scheme' },
  { name: 'a card source link with a relative URL', schema: FindingCardSchema, input: cardLink('/pricing-index'), path: 'sources[0].url', reason: 'invalid_url' },
  { name: 'a card source link with embedded credentials', schema: FindingCardSchema, input: cardLink('https://user:secret@example.org/'), path: 'sources[0].url', reason: 'url_with_credentials' },
  { name: 'a source snapshot URL with a file: scheme', schema: SourceSnapshotSchema, input: sourceLink({ url: 'file:///etc/passwd' }), path: 'url', reason: 'unsafe_uri_scheme' },
  { name: 'a canonical URL with a javascript: scheme', schema: SourceSnapshotSchema, input: sourceLink({ canonicalUrl: 'javascript:alert(1)' }), path: 'canonicalUrl', reason: 'unsafe_uri_scheme' },
  { name: 'a relative canonical URL', schema: SourceSnapshotSchema, input: sourceLink({ canonicalUrl: '//example.org/pricing-index' }), path: 'canonicalUrl', reason: 'invalid_url' },
  { name: 'a card source link with a javascript: scheme inside an event', schema: RunEventSchema, input: { type: 'finding.upserted', finding: cardLink('vbscript:msgbox(1)'), runId: runEventFixtures['finding.upserted'].runId, seq: 4, createdAt: TIMESTAMP }, path: 'finding.sources[0].url', reason: 'unsafe_uri_scheme' },

  // Unknown keys: unknown components, actions and HTML in a visual, and misspelled fields.
  { name: 'a visual with an extra html key', schema: FindingCardSchema, input: cardWithVisual({ kind: 'finding', html: '<script>alert(1)</script>' }), path: 'visual', reason: 'unrecognized_keys' },
  { name: 'a chart with an extra action key', schema: FindingCardSchema, input: chart({ action: 'open_url' }), path: 'visual', reason: 'unrecognized_keys' },
  { name: 'a card with an extra top-level key', schema: FindingCardSchema, input: card({ component: 'iframe' }), path: '', reason: 'unrecognized_keys' },
  { name: 'a misspelled harness limit', schema: CreateRunPayloadSchema, input: harness({ maxCostUSD: 0.05 }), path: 'harness', reason: 'unrecognized_keys' },
  { name: 'a create payload with an extra top-level key', schema: CreateRunPayloadSchema, input: payload({ mode: 'survey' }), path: '', reason: 'unrecognized_keys' },
  { name: 'a source snapshot with an extra key', schema: SourceSnapshotSchema, input: sourceLink({ content: 'full page text' }), path: '', reason: 'unrecognized_keys' },
  { name: 'a misspelled harness limit in a snapshot', schema: RunSnapshotSchema, input: snapshotHarness({ maxCostUSD: 0.05 }), path: 'harness', reason: 'unrecognized_keys' },
  { name: 'a misspelled limit in the limits in force', schema: RunSnapshotSchema, input: snapshotLimits({ maxCostUSD: 0.4 }), path: 'limits', reason: 'unrecognized_keys' },

  // Blank required text.
  { name: 'a blank card summary', schema: FindingCardSchema, input: card({ summary: ' \n ' }), path: 'summary', reason: 'blank_text' },
  { name: 'a blank card id', schema: FindingCardSchema, input: card({ id: '' }), path: 'id', reason: 'blank_text' },
  { name: 'a blank topic', schema: CreateRunPayloadSchema, input: payload({ topic: '   ' }), path: 'topic', reason: 'blank_text' },
  { name: 'a card title of zero-width spaces', schema: FindingCardSchema, input: card({ title: '\u200b\u200b' }), path: 'title', reason: 'blank_text' },
  { name: 'a blank source title', schema: SourceSnapshotSchema, input: sourceLink({ title: '' }), path: 'title', reason: 'blank_text' },
  { name: 'a blank content hash', schema: SourceSnapshotSchema, input: sourceLink({ contentHash: ' ' }), path: 'contentHash', reason: 'blank_text' },
  { name: 'a blank content reference', schema: SourceSnapshotSchema, input: sourceLink({ contentRef: '\t' }), path: 'contentRef', reason: 'blank_text' },
  { name: 'a blank report', schema: ReportArtifactSchema, input: { ...clone(reportArtifactFixture), markdown: '\n\n' }, path: 'markdown', reason: 'blank_text' },
  { name: 'a blank writer label', schema: RunCapabilitiesSchema, input: capabilities({ defaultWriterLabel: ' ' }), path: 'defaultWriterLabel', reason: 'blank_text' },
  { name: 'a blank metric label', schema: FindingCardSchema, input: metric({ label: ' ' }), path: 'visual.label', reason: 'blank_text' },
  { name: 'a blank table column label', schema: FindingCardSchema, input: table({ columns: [' '] }), path: 'visual.columns[0]', reason: 'blank_text' },
  { name: 'a blank terminal reason', schema: RunEventPayloadSchema, input: terminal({ reason: ' ' }), path: 'reason', reason: 'blank_text' },
  { name: 'a blank idempotency key', schema: CreateRunInputSchema, input: { ...clone(createRunInputFixture), idempotencyKey: ' '.repeat(L.idempotencyKeyMinChars) }, path: 'idempotencyKey', reason: 'blank_text' },

  // Malformed date-times.
  { name: 'a timestamp without a time zone', schema: RunEventPayloadSchema, input: { type: 'run.started', startedAt: '2026-11-27T12:37:00' }, path: 'startedAt', reason: 'invalid_format' },
  { name: 'a snapshot creation date without a time', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), createdAt: '2026-11-27' }, path: 'createdAt', reason: 'invalid_format' },

  // Unknown enum values.
  { name: 'an unknown claim status', schema: FindingCardSchema, input: card({ status: 'done' }), path: 'status', reason: 'invalid_value' },
  { name: 'an unknown chart type', schema: FindingCardSchema, input: chart({ chart: 'pie' }), path: 'visual.chart', reason: 'invalid_value' },
  { name: 'an unknown depth', schema: CreateRunPayloadSchema, input: payload({ depth: 'standard' }), path: 'depth', reason: 'invalid_value' },
  { name: 'an unknown depth in a snapshot', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), depth: 'standard' }, path: 'depth', reason: 'invalid_value' },
  { name: 'an unknown optimizeFor value in a snapshot', schema: RunSnapshotSchema, input: snapshot({ optimizeFor: 'cost' }), path: 'optimizeFor', reason: 'invalid_value' },
  { name: 'an unknown report writer mode in a snapshot', schema: RunSnapshotSchema, input: snapshotHarness({ reportWriterMode: 'frontier' }), path: 'harness.reportWriterMode', reason: 'invalid_value' },
  { name: 'an unknown optimizeFor value', schema: CreateRunPayloadSchema, input: payload({ optimizeFor: 'cost' }), path: 'optimizeFor', reason: 'invalid_value' },
  { name: 'an unknown report writer mode', schema: CreateRunPayloadSchema, input: harness({ reportWriterMode: 'frontier' }), path: 'harness.reportWriterMode', reason: 'invalid_value' },
  { name: 'a non-terminal status in run.terminal', schema: RunEventPayloadSchema, input: terminal({ status: 'researching' }), path: 'status', reason: 'invalid_value' },
  { name: 'an unknown verification status', schema: ReportArtifactSchema, input: { ...clone(reportArtifactFixture), verificationStatus: 'pending' }, path: 'verificationStatus', reason: 'invalid_value' },
  { name: 'an unknown run status', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), status: 'running' }, path: 'status', reason: 'invalid_value' },
  { name: 'an unknown snapshot phase', schema: RunSnapshotSchema, input: snapshot({ phase: 'planning' }), path: 'phase', reason: 'invalid_value' },
  { name: 'a snapshot with a negative elapsed time', schema: RunSnapshotSchema, input: snapshot({ timings: { queued: -1 } }), path: 'timings.queued', reason: 'too_small' },
  { name: 'a snapshot with a negative reported cost', schema: RunSnapshotSchema, input: snapshotUsage({ reportedCostUsd: -0.001 }), path: 'usage.reportedCostUsd', reason: 'too_small' },
  { name: 'a snapshot with a negative estimated cost', schema: RunSnapshotSchema, input: snapshotUsage({ estimatedCostUsd: -0.000_1 }), path: 'usage.estimatedCostUsd', reason: 'too_small' },
  { name: 'a snapshot with a negative uncertain charge', schema: RunSnapshotSchema, input: snapshotUsage({ uncertainCostUsd: -0.000_5 }), path: 'usage.uncertainCostUsd', reason: 'too_small' },
  { name: 'a snapshot with a negative pending reservation', schema: RunSnapshotSchema, input: snapshotUsage({ pendingReservationCostUsd: -0.002 }), path: 'usage.pendingReservationCostUsd', reason: 'too_small' },
  { name: 'a snapshot with a negative count of the questions without an answer', schema: RunSnapshotSchema, input: snapshot({ coverage: { ...runSnapshotFixture.coverage, missing: -1 } }), path: 'coverage.missing', reason: 'too_small' },
  { name: 'a snapshot with a count of the questions without an answer that is not an integer', schema: RunSnapshotSchema, input: snapshot({ coverage: { ...runSnapshotFixture.coverage, missing: 0.5 } }), path: 'coverage.missing', reason: 'invalid_type' },
  { name: 'a snapshot without stats', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'stats'), path: 'stats', reason: 'invalid_type' },
  { name: 'a snapshot without coverage', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'coverage'), path: 'coverage', reason: 'invalid_type' },
  { name: 'a snapshot without usage', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'usage'), path: 'usage', reason: 'invalid_type' },
  { name: 'a run status with surrounding whitespace', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), status: 'completed ' }, path: 'status', reason: 'invalid_value' },
  { name: 'an unknown stop reason', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), stopReason: 'timeout' }, path: 'stopReason', reason: 'invalid_value' },
  { name: 'a null stop reason', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), stopReason: null }, path: 'stopReason', reason: 'invalid_value' },
  { name: 'an unknown source provider', schema: SourceSnapshotSchema, input: sourceLink({ provider: 'serper' }), path: 'provider', reason: 'invalid_value' },
  { name: 'an unknown capture type', schema: SourceSnapshotSchema, input: sourceLink({ captureType: 'snippet' }), path: 'captureType', reason: 'invalid_value' },
  { name: 'an unknown writer mode in capabilities', schema: RunCapabilitiesSchema, input: capabilities({ writerModes: ['default', 'frontier'] }), path: 'writerModes[1]', reason: 'invalid_value' },

  // Numeric ranges.
  { name: 'a zero cost limit', schema: CreateRunPayloadSchema, input: harness({ maxCostUsd: 0 }), path: 'harness.maxCostUsd', reason: 'too_small' },
  { name: 'an infinite cost limit', schema: CreateRunPayloadSchema, input: harness({ maxCostUsd: Infinity }), path: 'harness.maxCostUsd', reason: 'invalid_type' },
  { name: 'a negative wall-clock limit', schema: CreateRunPayloadSchema, input: harness({ maxWallClockMs: -1 }), path: 'harness.maxWallClockMs', reason: 'too_small' },
  { name: 'a wall-clock limit above the safe integer range', schema: CreateRunPayloadSchema, input: harness({ maxWallClockMs: 2 ** 53 }), path: 'harness.maxWallClockMs', reason: 'too_big' },
  { name: 'a fractional branch limit', schema: CreateRunPayloadSchema, input: harness({ maxBranches: 2.5 }), path: 'harness.maxBranches', reason: 'invalid_type' },
  { name: 'a search request limit given as a numeric string', schema: CreateRunPayloadSchema, input: harness({ maxSearchRequests: '10' }), path: 'harness.maxSearchRequests', reason: 'invalid_type' },
  { name: 'a fractional search request limit', schema: CreateRunPayloadSchema, input: harness({ maxSearchRequests: 2.5 }), path: 'harness.maxSearchRequests', reason: 'invalid_type' },
  { name: 'a zero evidence deadline in a request', schema: CreateRunPayloadSchema, input: harness({ researchDeadlineMs: 0 }), path: 'harness.researchDeadlineMs', reason: 'too_small' },
  { name: 'a zero cost limit in a snapshot', schema: RunSnapshotSchema, input: snapshotHarness({ maxCostUsd: 0 }), path: 'harness.maxCostUsd', reason: 'too_small' },
  { name: 'a fractional branch limit in a snapshot', schema: RunSnapshotSchema, input: snapshotHarness({ maxBranches: 2.5 }), path: 'harness.maxBranches', reason: 'invalid_type' },
  { name: 'a zero cost limit in the limits in force', schema: RunSnapshotSchema, input: snapshotLimits({ maxCostUsd: 0 }), path: 'limits.maxCostUsd', reason: 'too_small' },
  { name: 'a fractional branch limit in the limits in force', schema: RunSnapshotSchema, input: snapshotLimits({ maxBranches: 2.5 }), path: 'limits.maxBranches', reason: 'invalid_type' },
  { name: 'a wall-clock limit given as text in the limits in force', schema: RunSnapshotSchema, input: snapshotLimits({ maxWallClockMs: '120000' }), path: 'limits.maxWallClockMs', reason: 'invalid_type' },
  { name: 'a zero ceiling cost in capabilities', schema: RunCapabilitiesSchema, input: fastLimits({ maxCostUsd: 0 }), path: 'limits.fast.maxCostUsd', reason: 'too_small' },
  { name: 'a zero wall-clock ceiling in capabilities', schema: RunCapabilitiesSchema, input: fastLimits({ maxWallClockMs: 0 }), path: 'limits.fast.maxWallClockMs', reason: 'too_small' },
  { name: 'a fractional evidence deadline in capabilities', schema: RunCapabilitiesSchema, input: deepLimits({ evidenceDeadlineMs: 1.5 }), path: 'limits.deep.evidenceDeadlineMs', reason: 'invalid_type' },

  // Missing and mistyped fields.
  { name: 'a create payload that is not an object', schema: CreateRunPayloadSchema, input: 'research now', path: '', reason: 'invalid_type' },
  { name: 'a create payload given as an array', schema: CreateRunPayloadSchema, input: [createRunPayloadFixture], path: '', reason: 'invalid_type' },
  { name: 'a create payload without a topic', schema: CreateRunPayloadSchema, input: withoutKey(createRunPayloadFixture, 'topic'), path: 'topic', reason: 'invalid_type' },
  { name: 'a topic that is not a string', schema: CreateRunPayloadSchema, input: payload({ topic: 42 }), path: 'topic', reason: 'invalid_type' },
  { name: 'a create payload without a harness', schema: CreateRunPayloadSchema, input: withoutKey(createRunPayloadFixture, 'harness'), path: 'harness', reason: 'invalid_type' },
  // Zod reports a missing enum as an unknown value, and a missing key of another type as a wrong type.
  { name: 'a create payload without a depth', schema: CreateRunPayloadSchema, input: withoutKey(createRunPayloadFixture, 'depth'), path: 'depth', reason: 'invalid_value' },
  { name: 'a harness that is not an object', schema: CreateRunPayloadSchema, input: payload({ harness: 'massively_parallel' }), path: 'harness', reason: 'invalid_type' },
  { name: 'a run event without a run id', schema: RunEventSchema, input: { type: 'run.started', startedAt: TIMESTAMP }, path: 'runId', reason: 'invalid_type' },
  { name: 'a run event that is not an object', schema: RunEventSchema, input: null, path: '', reason: 'invalid_type' },
  { name: 'a payload member of one event type in an event of another type', schema: RunEventSchema, input: { ...clone(runEventFixtures['run.started']), finding: cardWithVisual({ kind: 'finding' }) }, path: '', reason: 'unrecognized_keys' },
  { name: 'finding.removed without a version', schema: RunEventPayloadSchema, input: { type: 'finding.removed', findingId: 'finding_cost' }, path: 'version', reason: 'invalid_type' },
  { name: 'finding.upserted without a finding', schema: RunEventPayloadSchema, input: { type: 'finding.upserted' }, path: 'finding', reason: 'invalid_type' },
  { name: 'capabilities without limits', schema: RunCapabilitiesSchema, input: { defaultWriterLabel: 'qwen-3.8-27b', writerModes: ['default'], sotaAvailable: false }, path: 'limits', reason: 'invalid_type' },
  { name: 'capabilities without a writer mode', schema: RunCapabilitiesSchema, input: capabilities({ writerModes: [], sotaAvailable: false }), path: 'writerModes', reason: 'too_small' },
  { name: 'a run event without a creation date', schema: RunEventSchema, input: withoutKey(runEventFixtures['run.started'], 'createdAt'), path: 'createdAt', reason: 'invalid_type' },
  { name: 'a snapshot without an update date', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'updatedAt'), path: 'updatedAt', reason: 'invalid_type' },
  { name: 'a snapshot without a deadline', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'deadlineAt'), path: 'deadlineAt', reason: 'invalid_type' },

  // `params` is a required member of `ResearchRun`: the four members are in each snapshot.
  { name: 'a snapshot without a topic', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'topic'), path: 'topic', reason: 'invalid_type' },
  { name: 'a snapshot without a depth', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'depth'), path: 'depth', reason: 'invalid_value' },
  { name: 'a snapshot without an optimizeFor value', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'optimizeFor'), path: 'optimizeFor', reason: 'invalid_value' },
  { name: 'a snapshot without a harness', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'harness'), path: 'harness', reason: 'invalid_type' },
  { name: 'a harness type this deployment cannot run, in a snapshot', schema: RunSnapshotSchema, input: snapshot({ harness: { type: 'single_agent' } }), path: 'harness.type', reason: 'invalid_discriminator' },
  // spec.md §8.3 asks the run snapshot for the effective limits.
  { name: 'a snapshot without the limits in force', schema: RunSnapshotSchema, input: withoutKey(runSnapshotFixture, 'limits'), path: 'limits', reason: 'invalid_type' },
  { name: 'the limits in force without a wall-clock limit', schema: RunSnapshotSchema, input: snapshot({ limits: withoutKey(runSnapshotFixture.limits, 'maxWallClockMs') }), path: 'limits.maxWallClockMs', reason: 'invalid_type' },

  // Fields that contradict each other.
  { name: 'capabilities that list sota but report it unavailable', schema: RunCapabilitiesSchema, input: capabilities({ sotaAvailable: false }), path: '', reason: 'inconsistent_fields' },
  { name: 'capabilities that report sota available but do not list it', schema: RunCapabilitiesSchema, input: capabilities({ writerModes: ['default'] }), path: '', reason: 'inconsistent_fields' },

  // Public responses of the HTTP boundary (`src/api/responses.ts`).
  { name: 'a public source with the reference to its captured content', schema: SourceSchema, input: clone(sourceSnapshotFixture), path: '', reason: 'unrecognized_keys' },
  { name: 'a public run without its links', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'links'), path: 'links', reason: 'invalid_type' },
  // Zod reports a missing enum as an unknown value, and a missing key of another type as a wrong type.
  { name: 'a public run without the member for its stop reason', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'stopReason'), path: 'stopReason', reason: 'invalid_value' },
  { name: 'a public run with a status of the lifecycle of the service', schema: ResearchRunSchema, input: apiRun({ status: 'researching' }), path: 'status', reason: 'invalid_value' },
  { name: 'a public run without the limits in force', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'limits'), path: 'limits', reason: 'invalid_type' },
  // `deadlineAt`, `timings`, `coverage` and `usage` are required members of `ResearchRun`: each answer of a run states them.
  { name: 'a public run without its deadline', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'deadlineAt'), path: 'deadlineAt', reason: 'invalid_type' },
  { name: 'a public run without its stage times', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'timings'), path: 'timings', reason: 'invalid_type' },
  { name: 'a public run with a stage time of an unknown stage', schema: ResearchRunSchema, input: apiRun({ timings: { queued: 0, waiting: 1 } }), path: 'timings', reason: 'unrecognized_keys' },
  { name: 'a public run without its coverage', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'coverage'), path: 'coverage', reason: 'invalid_type' },
  { name: 'a public run without its usage', schema: ResearchRunSchema, input: withoutKey(apiRunFixture, 'usage'), path: 'usage', reason: 'invalid_type' },
  { name: 'a public run without the uncertain charge in its usage', schema: ResearchRunSchema, input: apiRunningRun({ usage: withoutKey(apiRunningRunFixture.usage, 'uncertainCostUsd') }), path: 'usage.uncertainCostUsd', reason: 'invalid_type' },
  { name: 'a public run with a negative uncertain charge', schema: ResearchRunSchema, input: apiRunningRun({ usage: { ...apiRunningRunFixture.usage, uncertainCostUsd: -0.000_5 } }), path: 'usage.uncertainCostUsd', reason: 'too_small' },
  { name: 'a link of a public run that is not a path of the run', schema: ResearchRunSchema, input: apiRun({ links: { ...apiRunFixture.links, self: 'https://example.org/run' } }), path: 'links.self', reason: 'invalid_format' },
  { name: 'a public run list without the member for the next cursor', schema: ResearchRunListSchema, input: withoutKey(apiRunListFixture, 'nextCursor'), path: 'nextCursor', reason: 'invalid_type' },
  { name: 'a cursor of a page over the length limit', schema: ResearchRunListSchema, input: { data: [], nextCursor: 'x'.repeat(CURSOR_MAX_CHARS + 1) }, path: 'nextCursor', reason: 'too_big' },
  { name: 'a public report with a blank report', schema: ResearchRunReportSchema, input: apiReport({ report: ' \n' }), path: 'report', reason: 'blank_text' },
  { name: 'a public event in the flat form of the service', schema: ResearchEventSchema, input: { ...clone(runEventFixtures['run.phase']), id: 2 }, path: 'payload', reason: 'invalid_type' },
  { name: 'a public event whose payload has its type again', schema: ResearchEventSchema, input: apiEvent('run.phase', { payload: { phase: 'investigating', type: 'run.phase' } }), path: 'payload', reason: 'unrecognized_keys' },
  { name: 'a public event without its sequence number', schema: ResearchEventSchema, input: withoutKey(apiEventFixtures['run.started'], 'id'), path: 'id', reason: 'invalid_type' },
  { name: 'a public event page with an event of an unknown type', schema: ResearchEventsSchema, input: { data: [apiEvent('run.phase', { type: 'run.progress' })] }, path: 'data[0].type', reason: 'invalid_discriminator' },

  // The cursor of a page: the adapter checks it before it encodes it, and the service reads it as the input of the list.
  { name: 'a cursor with a member that is not of a cursor', schema: RunCursorSchema, input: { ...runCursor, k: 9 }, path: '', reason: 'unrecognized_keys' },
  { name: 'a cursor without its identifier', schema: RunCursorSchema, input: withoutKey(runCursor, 'id'), path: 'id', reason: 'invalid_type' },
  { name: 'a cursor whose identifier is not text', schema: RunCursorSchema, input: { ...runCursor, id: 7 }, path: 'id', reason: 'invalid_type' },
  { name: 'a cursor with a time that is not a date and a time', schema: RunCursorSchema, input: { ...runCursor, createdAt: 'yesterday' }, path: 'createdAt', reason: 'invalid_format' },
];

describe('public contract schemas', () => {
  describe('valid fixtures', () => {
    test('a finding card fixture exists for every visual kind and passes', () => {
      expect(Object.keys(findingCardFixtures).sort()).toEqual([...VISUAL_KINDS].sort());
      for (const kind of VISUAL_KINDS) {
        const fixture = findingCardFixtures[kind];
        expect<string>(fixture.visual.kind).toBe(kind);
        expect(parseContract(FindingCardSchema, fixture)).toEqual(fixture);
        expect(parseContract(VisualSchema, fixture.visual)).toEqual(fixture.visual);
      }
    });

    test('a run event fixture exists for every event type and passes as a payload and as an event', () => {
      expect(Object.keys(runEventFixtures).sort()).toEqual([...RUN_EVENT_TYPES].sort());
      for (const type of RUN_EVENT_TYPES) {
        const fixture = runEventFixtures[type];
        const withoutEnvelope = Object.fromEntries(
          Object.entries(fixture).filter(([key]) => !['runId', 'seq', 'createdAt'].includes(key)),
        );
        expect<unknown>(parseContract(RunEventPayloadSchema, withoutEnvelope)).toEqual(withoutEnvelope);
        expect(parseContract(RunEventSchema, fixture)).toEqual(fixture);
      }
    });

    test('every card kind passes inside a finding.upserted event', () => {
      for (const fixture of Object.values(findingCardFixtures)) {
        accepts(RunEventPayloadSchema, { type: 'finding.upserted', finding: fixture });
      }
    });

    test('every fixture passes after a JSON round trip', () => {
      for (const [, schema, fixture] of ALL_CASES) accepts(schema, roundTrip(fixture));
    });

    test('parsing returns data equal to the input and does not change the input', () => {
      for (const [, schema, fixture] of ALL_CASES) {
        const before = clone(fixture);
        expect(parseContract(schema, fixture)).toEqual(fixture);
        expect(fixture).toEqual(before);
      }
    });
  });

  describe('rejected values', () => {
    for (const rejection of REJECTIONS) {
      test(`rejects ${rejection.name}`, () => {
        expectIssue(rejectionOf(rejection.schema, rejection.input), rejection.path, rejection.reason);
      });
    }

    test('every limit in CONTRACT_LIMITS rejects a value that breaks it', () => {
      const broken: ReadonlySet<string> = new Set(
        REJECTIONS.flatMap((rejection) => (rejection.limit === undefined ? [] : [rejection.limit])),
      );
      expect([...broken].sort()).toEqual(Object.keys(L).sort());
    });

    test('every reason in CONTRACT_ISSUE_REASONS is produced by a rejection', () => {
      expect(new Set(REJECTIONS.map((rejection) => rejection.reason))).toEqual(new Set(CONTRACT_ISSUE_REASONS));
    });

    test('every reported reason is a code of CONTRACT_ISSUE_REASONS', () => {
      const codes: ReadonlySet<string> = new Set(CONTRACT_ISSUE_REASONS);
      for (const rejection of REJECTIONS) {
        for (const { reason } of rejectionOf(rejection.schema, rejection.input).issues) {
          expect(codes.has(reason), `${rejection.name} reported ${reason}`).toBe(true);
        }
      }
    });

    test('reports a code of the schema library that the contract does not use as invalid_value', () => {
      const error = rejectionOf(z.number().multipleOf(2), 3);
      expectIssue(error, '', 'invalid_value');
    });

    test('throws a ContractValidationError, not the error of the schema library', () => {
      const error = rejectionOf(FindingCardSchema, cardWithVisual({ kind: 'sparkline' }));
      expect(error).toBeInstanceOf(ContractValidationError);
      expect(error).not.toBeInstanceOf(z.ZodError);
      expect(error.name).toBe('ContractValidationError');
      expect(error.issues).toEqual([
        { path: 'visual.kind', reason: 'invalid_discriminator', message: expect.any(String) },
      ]);
      expect(error.message).toBe(`visual.kind: ${error.issues[0].message}`);
    });

    test('safeParseContract returns the typed error and does not throw', () => {
      const valid = clone(findingCardFixtures.finding);
      expect(safeParseContract(FindingCardSchema, valid)).toEqual({ success: true, data: valid });
      const result = safeParseContract(FindingCardSchema, cardWithVisual({ kind: 'sparkline' }));
      if (result.success) throw new Error('The contract schema accepted a value that it must reject');
      expect(result.error).toBeInstanceOf(ContractValidationError);
      expectIssue(result.error, 'visual.kind', 'invalid_discriminator');
    });

    test('reports every wrong row in one error', () => {
      const error = rejectionOf(
        FindingCardSchema,
        table({ rows: [['Fast'], ['Deep', '60 s', '100 s', 'extra']], cellProvenance: [[null], [null, null, null]] }),
      );
      expect(error.issues.map(({ path, reason }) => [path, reason])).toEqual([
        ['visual.rows[0]', 'row_width_mismatch'],
        ['visual.rows[1]', 'row_width_mismatch'],
        ['visual.cellProvenance[0]', 'row_width_mismatch'],
      ]);
    });

    test('reports a problem once when more than one schema branch finds it', () => {
      const error = rejectionOf(RunEventSchema, null);
      expect(error.issues).toHaveLength(1);
      expectIssue(error, '', 'invalid_type');
    });
  });

  describe('every member of every fixture', () => {
    // The cases above name one field for each rule. The sweep here applies a rule to each member of each fixture.
    const at = (path: string, key: PropertyKey): string =>
      typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${String(key)}` : String(key);
    const isObject = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value);

    /** A shallow copy of an object or an array in which the member `key` has the value `member`. */
    function replaced<T>(value: T, key: PropertyKey, member: unknown): T {
      if (Array.isArray(value)) {
        const copy = [...value];
        copy[key as number] = member;
        return copy as unknown as T;
      }
      return { ...(value as object), [key]: member } as T;
    }

    /**
     * Every member of `value`, also inside a nested object or array, with its path such as `sources[0].url`.
     * The third item returns a copy of `value` in which the member is replaced.
     */
    function membersIn<T>(value: T): Generator<[string, unknown, (replacement: unknown) => T]> {
      return nodesIn<T>(value, '', (node: unknown) => node as T);
    }

    /** The recursive part of `membersIn`. `rebuild` returns a copy of the whole value in which this node has the given value. */
    function* nodesIn<T>(
      value: unknown,
      path: string,
      rebuild: (node: unknown) => T,
    ): Generator<[string, unknown, (replacement: unknown) => T]> {
      if (value === null || typeof value !== 'object') return;
      const entries: [PropertyKey, unknown][] = Array.isArray(value)
        ? value.map((item, index): [PropertyKey, unknown] => [index, item])
        : Object.entries(value);
      for (const [key, member] of entries) {
        const memberPath = at(path, key);
        const withMember = (replacement: unknown): T => rebuild(replaced(value, key, replacement));
        yield [memberPath, member, withMember];
        yield* nodesIn(member, memberPath, withMember);
      }
    }

    /** Each fixture member for which `is` returns true: its path, its schema, its value and its replace function. */
    function* membersWhere(
      is: (member: unknown) => boolean,
    ): Generator<[string, z.ZodType, unknown, (replacement: unknown) => object]> {
      for (const [, schema, fixture] of ALL_CASES) {
        for (const [path, member, withMember] of membersIn(fixture)) {
          if (is(member)) yield [path, schema, member, withMember];
        }
      }
    }

    test('the walk reaches nested members', () => {
      const pathsOf = (fixture: object): string[] => [...membersIn(fixture)].map(([path]) => path);
      expect(pathsOf(findingCardFixtures.table)).toEqual(
        expect.arrayContaining(['visual', 'visual.rows[0][1]', 'visual.cellProvenance[0][1]', 'visual.cellProvenance[1][2]']),
      );
      expect(pathsOf(findingCardFixtures.chart)).toEqual(expect.arrayContaining(['visual.points[0]']));
      expect(pathsOf(findingCardFixtures.comparison)).toEqual(expect.arrayContaining(['visual.entries[0]']));
      expect(pathsOf(createRunPayloadFixture)).toEqual(expect.arrayContaining(['harness']));
      expect(pathsOf(capabilitiesFixture)).toEqual(expect.arrayContaining(['limits', 'limits.fast', 'limits.deep']));
      expect(pathsOf(runEventFixtures['finding.upserted'])).toEqual(
        expect.arrayContaining(['finding', 'finding.sources[0]', 'finding.visual']),
      );
    });

    for (const [name, schema, fixture] of ALL_CASES) {
      test(`rejects an unknown key on every object in a ${name}`, () => {
        for (const [path, member, withMember] of membersIn(fixture)) {
          if (!isObject(member)) continue;
          const error = rejectionOf(schema, withMember({ ...member, unexpected: true }));
          const issues = error.issues.map(({ path, reason }) => [path, reason]);
          // `usage.models` is a record of the usage of a model. An unknown key there is a value of the wrong type.
          const expected = path.endsWith('usage.models') ? [`${path}.unexpected`, 'invalid_type'] : [path, 'unrecognized_keys'];
          expect(issues, `key added at "${path || 'the root'}"`).toEqual([expected]);
        }
      });
    }

    test('rejects text over the longest limit in every text field', () => {
      const overLongestLimit = 'x'.repeat(L.reportChars + 1);
      let count = 0;
      for (const [path, schema, , withMember] of membersWhere((member) => typeof member === 'string')) {
        const error = rejectionOf(schema, withMember(overLongestLimit), `over-length text at "${path}"`);
        expect(error.issues.map((issue) => issue.path), path).toContain(path);
        count += 1;
      }
      expect(count).toBeGreaterThan(100);
    });

    test('rejects text without a visible character in every text field, except in a report delta and a table cell', () => {
      // A report delta is a part of a stream, and an empty table cell is valid. A public event has the delta in `payload`.
      const BLANK_ACCEPTED: (string | RegExp)[] = ['text', /^visual\.rows\[\d+\]\[\d+\]$/, /^(data\[\d+\]\.)?payload\.text$/];
      let accepted = 0;
      for (const [path, schema, , withMember] of membersWhere((member) => typeof member === 'string')) {
        const isException = BLANK_ACCEPTED.some((allowed) =>
          typeof allowed === 'string' ? path === allowed : allowed.test(path),
        );
        if (isException) {
          accepts(schema, withMember(' \n'));
          accepted += 1;
        } else {
          rejectionOf(schema, withMember(' \n'), `blank text at "${path}"`);
        }
      }
      expect(accepted).toBeGreaterThan(0);
    });

    test('rejects text, NaN and infinity in every number field', () => {
      let count = 0;
      for (const [path, schema, , withMember] of membersWhere((member) => typeof member === 'number')) {
        for (const replacement of ['1', NaN, Infinity]) {
          rejectionOf(schema, withMember(replacement), `${replacement} at "${path}"`);
        }
        count += 1;
      }
      expect(count).toBeGreaterThan(10);
    });

    test('rejects a number and text in every boolean field', () => {
      for (const [path, schema, , withMember] of membersWhere((member) => typeof member === 'boolean')) {
        for (const replacement of [0, 'true']) {
          rejectionOf(schema, withMember(replacement), `${replacement} at "${path}"`);
        }
      }
    });

    test('rejects a date-time without a time zone in every date-time field', () => {
      let count = 0;
      for (const [path, schema, , withMember] of membersWhere((member) => typeof member === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(member))) {
        for (const replacement of ['2026-11-27', '2026-11-27T12:37:00']) {
          expectIssue(rejectionOf(schema, withMember(replacement), `${replacement} at "${path}"`), path, 'invalid_format');
        }
        count += 1;
      }
      expect(count).toBeGreaterThan(5);
    });

    test('rejects an unsafe URI scheme in every source link', () => {
      const names = new Set<string>();
      let count = 0;
      for (const [path, schema, , withMember] of membersWhere((member) => typeof member === 'string' && /^https?:\/\//i.test(member))) {
        expectIssue(rejectionOf(schema, withMember('javascript:alert(1)')), path, 'unsafe_uri_scheme');
        names.add(path.slice(path.lastIndexOf('.') + 1));
        count += 1;
      }
      expect(names).toEqual(new Set(['url', 'canonicalUrl']));
      expect(count).toBeGreaterThan(10);
    });

    test('rejects null in every member, except in a cell of the provenance grid', () => {
      // A `null` cell is a cell without provenance, and a run that did not start has no deadline. The other nullable
      // members of a public response are `null` in their fixtures.
      const NULL_ACCEPTED = /^(visual\.cellProvenance\[\d+\]\[\d+\]|deadlineAt)$/;
      let accepted = 0;
      for (const [path, schema, , withMember] of membersWhere((member) => member !== null)) {
        if (NULL_ACCEPTED.test(path)) {
          accepts(schema, withMember(null));
          accepted += 1;
        } else {
          rejectionOf(schema, withMember(null), `null at "${path}"`);
        }
      }
      expect(accepted).toBeGreaterThan(0);
    });
  });

  describe('source links', () => {
    const REJECTED_LINKS: [string, ContractIssueReason][] = [
      ['javascript:alert(1)', 'unsafe_uri_scheme'],
      ['JaVaScRiPt:alert(1)', 'unsafe_uri_scheme'],
      ['java\tscript:alert(1)', 'unsafe_uri_scheme'],
      [' javascript:alert(1)', 'unsafe_uri_scheme'],
      ['data:text/html,<script>alert(1)</script>', 'unsafe_uri_scheme'],
      ['vbscript:msgbox(1)', 'unsafe_uri_scheme'],
      ['file:///etc/passwd', 'unsafe_uri_scheme'],
      ['ftp://example.org/report.pdf', 'unsafe_uri_scheme'],
      ['mailto:research@example.org', 'unsafe_uri_scheme'],
      ['blob:https://example.org/1234', 'unsafe_uri_scheme'],
      ['view-source:https://example.org/', 'unsafe_uri_scheme'],
      ['//example.org/pricing-index', 'invalid_url'],
      ['/pricing-index', 'invalid_url'],
      ['pricing index', 'invalid_url'],
      ['', 'invalid_url'],
      ['http:example.org/pricing-index', 'invalid_url'],
      ['https:///', 'invalid_url'],
      ['https://example.org:99999/', 'invalid_url'],
      ['https://example.org/a\nb', 'invalid_url'],
      ['https://example.org/pricing\tindex', 'invalid_url'],
      ['https://example.org/pricing\rindex', 'invalid_url'],
      ['https://example.org/pricing\u0000index', 'invalid_url'],
      ['https://example.org/pricing ', 'invalid_url'],
      ['https://example.org/pricing\u00a0index', 'invalid_url'],
      ['https://example.org/\u200bpricing', 'invalid_url'],
      ['https://user:secret@example.org/', 'url_with_credentials'],
      ['https://user:@example.org/', 'url_with_credentials'],
      ['https://user@example.org/', 'url_with_credentials'],
      ['https://example.org@evil.example/pricing', 'url_with_credentials'],
    ];
    const ACCEPTED_LINKS = [
      'http://example.org/pricing-index',
      'https://example.org/pricing-index',
      'HTTPS://EXAMPLE.ORG/pricing-index',
      'https://example.org:8443/pricing-index?year=2026&mode=full#table-2',
      'https://example.org/%C3%A4/report',
      'https://bücher.example/report',
      'http://192.0.2.10/report.pdf',
      'https://doi.org/10.1000/xyz123',
      // The scheme is in the path, so the link opens a page of the host.
      'https://example.org/%6Aavascript:alert(1)',
    ];

    for (const [link, reason] of REJECTED_LINKS) {
      test(`rejects the link ${JSON.stringify(link)}`, () => {
        const error = rejectionOf(SourceUrlSchema, link);
        expectIssue(error, '', reason);
        expect(error.issues).toHaveLength(1);
      });
    }

    test('accepts absolute http and https links without changes', () => {
      for (const link of ACCEPTED_LINKS) expect(parseContract(SourceUrlSchema, link)).toBe(link);
    });
  });

  describe('date-times', () => {
    const withRetrievedAt = (retrievedAt: string): Record<string, unknown> => sourceLink({ retrievedAt });
    const ACCEPTED_DATE_TIMES = [
      '2026-11-27T12:37:00.123Z',
      '2026-11-27T12:37:00Z',
      '2026-11-27T18:07:00+05:30',
      '2026-11-27T04:07:00.5-08:00',
      '2024-02-29T00:00:00Z',
    ];
    const REJECTED_DATE_TIMES = [
      '2026-11-27T12:37:00', // Without a time zone.
      '2026-11-27T18:07:00+0530', // Offset without a colon.
      '2026-11-27T18:07:00+00', // Offset with hours only.
      '2026-11-27 12:37:00Z', // Space instead of "T".
      '2026-11-27t12:37:00z', // Lower case "t" and "z".
      '2026-11-27T25:00:00Z', // Impossible hour.
      '2026-02-30T00:00:00Z', // Impossible date.
      '2026-11-27T12:37Z', // Without seconds.
      '2026-11-27T23:59:60Z', // Leap second.
      '2026-11-27', // Date only.
      '1764247020000', // Epoch milliseconds.
    ];

    test('accepts UTC and offset time zones', () => {
      for (const retrievedAt of ACCEPTED_DATE_TIMES) {
        expect<unknown>(parseContract(SourceSnapshotSchema, withRetrievedAt(retrievedAt))).toEqual(withRetrievedAt(retrievedAt));
      }
    });

    for (const retrievedAt of REJECTED_DATE_TIMES) {
      test(`rejects the date-time ${JSON.stringify(retrievedAt)}`, () => {
        expectIssue(rejectionOf(SourceSnapshotSchema, withRetrievedAt(retrievedAt)), 'retrievedAt', 'invalid_format');
      });
    }
  });

  describe('versions and counters', () => {
    const VERSIONED: [string, z.ZodType, (value: unknown) => unknown, string][] = [
      ['a card', FindingCardSchema, (value) => card({ version: value }), 'version'],
      ['finding.removed', RunEventPayloadSchema, (value) => ({ type: 'finding.removed', findingId: 'finding_cost', version: value }), 'version'],
      ['report.started', RunEventPayloadSchema, (value) => ({ type: 'report.started', version: value }), 'version'],
      ['report.delta', RunEventPayloadSchema, (value) => ({ type: 'report.delta', version: value, offset: 0, text: 'text' }), 'version'],
      ['report.completed', RunEventPayloadSchema, (value) => ({ type: 'report.completed', artifactId: 'report_1', version: value, revised: false, verificationStatus: 'verified' }), 'version'],
      ['a report artifact', ReportArtifactSchema, (value) => ({ ...clone(reportArtifactFixture), version: value }), 'version'],
      ['a run event', RunEventSchema, (value) => ({ ...clone(runEventFixtures['run.started']), seq: value }), 'seq'],
      ['a public event', ResearchEventSchema, (value) => apiEvent('run.started', { id: value }), 'id'],
    ];
    const COUNTED: [string, z.ZodType, (value: unknown) => unknown, string][] = [
      ['a card rank', FindingCardSchema, (value) => card({ rank: value }), 'rank'],
      ['activeBranches', RunEventPayloadSchema, (value) => stats({ activeBranches: value }), 'activeBranches'],
      ['sourcesExamined', RunEventPayloadSchema, (value) => stats({ sourcesExamined: value }), 'sourcesExamined'],
      ['findings', RunEventPayloadSchema, (value) => stats({ findings: value }), 'findings'],
      ['a report delta offset', RunEventPayloadSchema, (value) => ({ type: 'report.delta', version: 1, offset: value, text: 'text' }), 'offset'],
      ['an event watermark', RunSnapshotSchema, (value) => ({ ...clone(runSnapshotFixture), eventWatermark: value }), 'eventWatermark'],
      ['an event watermark of a public run', ResearchRunSchema, (value) => apiRun({ eventWatermark: value }), 'eventWatermark'],
      ['sourcesExamined in a public run', ResearchRunSchema, (value) => apiRun({ stats: { ...apiRunFixture.stats, sourcesExamined: value } }), 'stats.sourcesExamined'],
    ];

    for (const [name, schema, build, path] of VERSIONED) {
      test(`the version or sequence number of ${name} is a positive integer`, () => {
        accepts(schema, build(1));
        expectIssue(rejectionOf(schema, build(0)), path, 'too_small');
        expectIssue(rejectionOf(schema, build(1.5)), path, 'invalid_type');
        expectIssue(rejectionOf(schema, build('2')), path, 'invalid_type');
      });
    }

    for (const [name, schema, build, path] of COUNTED) {
      test(`${name} is a non-negative integer`, () => {
        accepts(schema, build(0));
        expectIssue(rejectionOf(schema, build(-1)), path, 'too_small');
        expectIssue(rejectionOf(schema, build(1.5)), path, 'invalid_type');
        expectIssue(rejectionOf(schema, build('1')), path, 'invalid_type');
      });
    }
  });

  describe('bounds', () => {
    test('accepts text at the length limits', () => {
      accepts(FindingCardSchema, card({
        title: 'x'.repeat(L.cardTitleChars),
        summary: 'y'.repeat(L.cardSummaryChars),
      }));
      accepts(CreateRunPayloadSchema, payload({ topic: 'x'.repeat(L.topicChars) }));
      accepts(ReportArtifactSchema, { ...clone(reportArtifactFixture), markdown: 'x'.repeat(L.reportChars) });
      accepts(RunEventPayloadSchema, { type: 'report.delta', version: 1, offset: 0, text: 'x'.repeat(L.reportChars) });
      accepts(CreateRunInputSchema, { ...clone(createRunInputFixture), idempotencyKey: 'k'.repeat(L.idempotencyKeyMaxChars) });
    });

    test('accepts a source link at the length limit', () => {
      const prefix = 'https://example.org/';
      const link = `${prefix}${'a'.repeat(L.urlChars - prefix.length)}`;
      expect(parseContract(SourceUrlSchema, link)).toBe(link);
    });

    test('counts code points, so one emoji is one character', () => {
      const emoji = '\u{1F600}';
      const title = emoji.repeat(L.cardTitleChars);
      accepts(FindingCardSchema, card({ title }));
      expectIssue(rejectionOf(FindingCardSchema, card({ title: `${title}${emoji}` })), 'title', 'too_big');

      const prefix = 'https://example.org/';
      accepts(SourceUrlSchema, `${prefix}${emoji.repeat(L.urlChars - prefix.length)}`);
      expectIssue(rejectionOf(SourceUrlSchema, `${prefix}${emoji.repeat(L.urlChars - prefix.length + 1)}`), '', 'too_big');
    });

    test('accepts an invisible character between visible characters', () => {
      accepts(FindingCardSchema, card({ title: 'Cost per\u200breport' }));
    });

    test('accepts an empty and a whitespace-only report delta, as the published contract does', () => {
      for (const text of ['', '\n\n']) {
        accepts(RunEventPayloadSchema, { type: 'report.delta', version: 1, offset: 18, text });
      }
    });

    test('accepts a comparison with two and with five entries', () => {
      for (const count of [L.comparisonEntriesMin, L.comparisonEntriesMax]) {
        const entries = Array.from({ length: count }, (_, index) => ({ label: `Mode ${index}`, value: `${index} s` }));
        accepts(FindingCardSchema, comparison(entries));
      }
    });

    test('accepts a chart with one and with the maximum number of points', () => {
      for (const count of [1, L.chartPointsMax]) {
        const points = Array.from({ length: count }, (_, index) => ({ label: `Point ${index}`, value: index }));
        for (const chartType of CHART_TYPES) accepts(FindingCardSchema, chart({ chart: chartType, points }));
      }
    });

    test('accepts a table at the size limits, with empty cells and without provenance', () => {
      const width = L.tableColumnsMax;
      const columns = Array.from({ length: width }, (_, index) => `Column ${index}`);
      const rows = Array.from({ length: L.tableRowsMax }, () => Array.from({ length: width }, () => ''));
      rows[0][0] = 'x'.repeat(L.tableCellChars);
      accepts(FindingCardSchema, table({ columns, rows, cellProvenance: undefined }));
      accepts(FindingCardSchema, table({ columns, rows, cellProvenance: rows.map((row) => row.map(() => null)) }));
    });

    test('accepts limits at the smallest useful values', () => {
      accepts(CreateRunPayloadSchema, harness({ maxCostUsd: 0.001, maxBranches: 1, maxSearchRequests: 1, researchDeadlineMs: 1, maxWallClockMs: 1 }));
      accepts(CreateRunInputSchema, { ...clone(createRunInputFixture), idempotencyKey: 'k'.repeat(L.idempotencyKeyMinChars) });
      accepts(RunSnapshotSchema, { ...clone(runSnapshotFixture), eventWatermark: 0 });
      accepts(FindingCardSchema, card({ rank: 0, version: 1 }));
    });
  });

  describe('public responses of the HTTP boundary', () => {
    test('each public event fixture is the event of the service in the envelope of the document', () => {
      expect(Object.keys(apiEventFixtures).sort()).toEqual([...RUN_EVENT_TYPES].sort());
      for (const type of RUN_EVENT_TYPES) {
        // The members of the event of the service, without its envelope and its `type`, are the payload of the public event.
        const { seq, runId, createdAt, ...members } = runEventFixtures[type];
        expect<unknown>(apiEventFixtures[type], type).toEqual({ id: seq, runId, type, payload: withoutKey(members, 'type'), createdAt });
        expect<unknown>(parseContract(ResearchEventSchema, apiEventFixtures[type])).toEqual(apiEventFixtures[type]);
      }
    });

    test('a public source is the source snapshot of the service without the reference to the captured content', () => {
      expect<unknown>(parseContract(SourceSchema, apiSourceFixture)).toEqual(withoutKey(sourceSnapshotFixture, 'contentRef'));
      accepts(SourceSchema, apiSource({ publishedAt: undefined, independenceGroup: undefined }));
    });

    test('a public report has the text of the report artifact and its verification status', () => {
      const withReport = apiReport({
        status: 'completed',
        report: reportArtifactFixture.markdown,
        verificationStatus: reportArtifactFixture.verificationStatus,
      });
      expect<unknown>(parseContract(ResearchRunReportSchema, withReport)).toEqual(withReport);
      accepts(ResearchRunReportSchema, apiReport({ report: 'x'.repeat(L.reportChars) }));
    });

    test('a public run list accepts a cursor, also one at the length limit', () => {
      for (const nextCursor of ['eyJrIjo5fQ', 'k'.repeat(CURSOR_MAX_CHARS)]) {
        accepts(ResearchRunListSchema, { data: [], nextCursor });
      }
    });
  });

  describe('enumerations', () => {
    const ENUM_FIELDS: [string, z.ZodType, (value: unknown) => unknown, string, readonly unknown[]][] = [
      ['run phase', RunEventPayloadSchema, (value) => ({ type: 'run.phase', phase: value }), 'phase', RUN_PHASES],
      ['terminal run status', RunEventPayloadSchema, (value) => terminal({ status: value }), 'status', TERMINAL_RUN_STATUSES],
      ['verification status in report.completed', RunEventPayloadSchema, (value) => ({ type: 'report.completed', artifactId: 'report_1', version: 1, revised: false, verificationStatus: value }), 'verificationStatus', VERIFICATION_STATUSES],
      ['claim status', FindingCardSchema, (value) => card({ status: value }), 'status', CLAIM_STATUSES],
      ['run lifecycle status', RunSnapshotSchema, (value) => ({ ...clone(runSnapshotFixture), status: value }), 'status', RUN_LIFECYCLE_STATUSES],
      ['stop reason', RunSnapshotSchema, (value) => ({ ...clone(runSnapshotFixture), stopReason: value }), 'stopReason', STOP_REASONS],
      ['depth', CreateRunPayloadSchema, (value) => payload({ depth: value }), 'depth', API_DEPTHS],
      ['depth in a snapshot', RunSnapshotSchema, (value) => snapshot({ depth: value }), 'depth', API_DEPTHS],
      ['optimizeFor value', CreateRunPayloadSchema, (value) => payload({ optimizeFor: value }), 'optimizeFor', OPTIMIZE_FOR],
      ['optimizeFor value in a snapshot', RunSnapshotSchema, (value) => snapshot({ optimizeFor: value }), 'optimizeFor', OPTIMIZE_FOR],
      ['report writer mode', CreateRunPayloadSchema, (value) => harness({ reportWriterMode: value }), 'harness.reportWriterMode', REPORT_WRITER_MODES],
      ['report writer mode in a snapshot', RunSnapshotSchema, (value) => snapshotHarness({ reportWriterMode: value }), 'harness.reportWriterMode', REPORT_WRITER_MODES],
      ['source provider', SourceSnapshotSchema, (value) => sourceLink({ provider: value }), 'provider', SOURCE_PROVIDERS],
      ['source capture type', SourceSnapshotSchema, (value) => sourceLink({ captureType: value }), 'captureType', SOURCE_CAPTURE_TYPES],
      ['chart type', FindingCardSchema, (value) => chart({ chart: value }), 'visual.chart', CHART_TYPES],
      ['public run status', ResearchRunSchema, (value) => apiRun({ status: value }), 'status', API_RUN_STATUSES],
      ['public run phase', ResearchRunSchema, (value) => apiRun({ phase: value }), 'phase', RUN_PHASES],
      ['public stop reason', ResearchRunSchema, (value) => apiRun({ stopReason: value }), 'stopReason', STOP_REASONS],
      ['verification status of a public report', ResearchRunReportSchema, (value) => apiReport({ verificationStatus: value }), 'verificationStatus', VERIFICATION_STATUSES],
      ['source provider in a public source', SourceSchema, (value) => apiSource({ provider: value }), 'provider', SOURCE_PROVIDERS],
    ];

    for (const [name, schema, build, path, values] of ENUM_FIELDS) {
      test(`every ${name} is accepted and an unknown one is rejected`, () => {
        for (const value of values) accepts(schema, build(value));
        expectIssue(rejectionOf(schema, build('unknown')), path, 'invalid_value');
      });
    }

    test('a public run accepts each state of a run that the document lists, with and without a phase and a stop reason', () => {
      // `phase` is null before the first `run.phase` event and after a terminal status. `stopReason` is null while the run is active.
      expect<unknown>(parseContract(ResearchRunSchema, apiRunningRunFixture)).toEqual(apiRunningRunFixture);
      accepts(ResearchRunSchema, apiRun({ status: 'completed', phase: null, stopReason: 'low_expected_value' }));
      expect<unknown>(parseContract(ResearchRunSchema, apiRun({ stopReason: 'low_expected_value' }))).toEqual(apiRun({ stopReason: 'low_expected_value' }));
      for (const phase of [' \n', 'investigating ', 'Investigating']) {
        expectIssue(rejectionOf(ResearchRunSchema, apiRunningRun({ phase })), 'phase', 'invalid_value');
      }
    });

    test('capabilities accept a deployment with and without sota', () => {
      accepts(RunCapabilitiesSchema, capabilities({ writerModes: ['default'], sotaAvailable: false }));
      accepts(RunCapabilitiesSchema, capabilitiesFixture);
    });
  });

  describe('create-run payload', () => {
    test('accepts the illustrative payload of spec.md §8.3', () => {
      expect(parseContract(CreateRunPayloadSchema, createRunPayloadFixture)).toEqual(createRunPayloadFixture);
    });

    test('accepts a harness with only its type', () => {
      accepts(CreateRunPayloadSchema, { topic: 'What changed in inference pricing in 2026?', depth: 'quick', harness: { type: 'massively_parallel' } });
    });

    test('accepts an omitted, a default and a sota report writer mode', () => {
      for (const reportWriterMode of [undefined, 'default', 'sota']) {
        accepts(CreateRunPayloadSchema, payload({ harness: { type: 'massively_parallel', reportWriterMode } }));
      }
    });

    test('accepts a payload after a JSON round trip', () => {
      accepts(CreateRunPayloadSchema, roundTrip(payload()));
    });
  });

  describe('published OpenAPI document', () => {
    // `src/api/openapi.json` is the contract of the HTTP boundary. The card and the event payloads are the same data there.
    type JsonSchema = Record<string, any>;
    const published: JsonSchema = openapiDocument.components.schemas;
    const eventOf = (type: RunEventPayload['type']): z.ZodObject =>
      RunEventPayloadSchema.options.find((option) => option.shape.type.value === type)!;
    const visualOf = (kind: Visual['kind']): z.ZodObject =>
      VisualSchema.options.find((option) => option.shape.kind.value === kind)!;
    const harnessSchema: z.ZodObject = CreateRunPayloadSchema.shape.harness.options[0];
    const snapshotHarnessSchema: z.ZodObject = RunSnapshotSchema.shape.harness.options[0];

    /** The schema inside a wrapper: the item of an array, or the inner schema of an optional or nullable field. */
    function innerOf(schema: z.ZodType): z.ZodObject {
      const wrapper = schema as z.ZodArray<z.ZodObject> | z.ZodNullable<z.ZodObject> | z.ZodOptional<z.ZodObject>;
      return 'element' in wrapper ? wrapper.element : wrapper.unwrap();
    }

    /** Follows a local `$ref` and merges `allOf`. */
    function resolve(node: any): any {
      if (typeof node?.$ref === 'string') return resolve(published[node.$ref.split('/').pop()]);
      if (Array.isArray(node?.allOf)) return Object.assign({}, ...node.allOf.map(resolve));
      return node ?? {};
    }

    /** The members of an object schema in the document. A name that ends in `?` is optional. */
    function membersOf(node: any): string[] {
      const schema = resolve(node);
      const required = new Set<string>(schema.required ?? []);
      return Object.keys(schema.properties ?? {})
        .map((name) => (required.has(name) ? name : `${name}?`))
        .sort();
    }

    /** The members of a strict object schema, in the form of `membersOf`. */
    function schemaMembers(schema: z.ZodObject): string[] {
      const shape = schema.shape as Record<string, z.ZodType>;
      return Object.keys(shape)
        .map((name) => (shape[name].isOptional() ? `${name}?` : name))
        .sort();
    }

    /** Each member of a `oneOf` list in the document, keyed by the value of its `discriminator`. */
    function documentVariants(node: any, discriminator: string): Record<string, string[]> {
      return Object.fromEntries(
        resolve(node).oneOf.map((variant: any) => {
          const resolved = resolve(variant);
          return [resolved.properties[discriminator].const, membersOf(resolved)];
        }),
      );
    }

    /** Each member of a discriminated union schema, in the form of `documentVariants`. */
    function schemaVariants(union: { options: readonly z.ZodObject[] }, discriminator: string): Record<string, string[]> {
      return Object.fromEntries(
        union.options.map((option) => {
          const tag = (option.shape as Record<string, z.ZodLiteral<string>>)[discriminator];
          return [tag.value, schemaMembers(option)];
        }),
      );
    }

    /** The payload members of an event type in the document. */
    function documentPayloadMembers(type: string): string[] {
      const branch = resolve(published.ResearchEvent).oneOf.find((item: any) => resolve(item).properties.type.const === type);
      return membersOf(resolve(branch).properties.payload);
    }

    test('the document and the schemas have the same visual kinds and the same members', () => {
      expect(schemaVariants(VisualSchema, 'kind')).toEqual(documentVariants(published.Visual, 'kind'));
    });

    test('the document and the schemas have the same payload members for every event type', () => {
      for (const type of RUN_EVENT_TYPES) {
        const members = schemaMembers(eventOf(type)).filter((name) => name !== 'type');
        expect(members, `payload of ${type}`).toEqual(documentPayloadMembers(type));
      }
    });

    test('the finding card, its sources, the chart points and the provenance members agree with the document', () => {
      expect(schemaMembers(FindingCardSchema)).toEqual(membersOf(published.FindingCard));
      expect(schemaMembers(innerOf(FindingCardSchema.shape.sources))).toEqual(membersOf(published.FindingCardSource));
      expect(schemaMembers(innerOf(visualOf('comparison').shape.entries))).toEqual(membersOf(published.ComparisonEntry));
      expect(schemaMembers(innerOf(visualOf('chart').shape.points))).toEqual(membersOf(published.ChartPoint));
      // `cellProvenance` is an optional field that holds an array of rows. A row is an array of nullable objects.
      const cell = innerOf(innerOf(innerOf(innerOf(visualOf('table').shape.cellProvenance))));
      expect(schemaMembers(cell)).toEqual(membersOf(published.ValueProvenance));
    });

    test('the harness and the capabilities agree with the document', () => {
      expect(schemaMembers(harnessSchema)).toEqual(membersOf(published.MassivelyParallelHarness));
      expect(schemaMembers(RunCapabilitiesSchema)).toEqual(membersOf(published.RunCapabilities));
      const limits = (RunCapabilitiesSchema.shape.limits as z.ZodObject).shape as Record<string, z.ZodObject>;
      expect(schemaMembers(limits.fast)).toEqual(membersOf(published.PresetLimits));
      expect(schemaMembers(limits.deep)).toEqual(membersOf(published.PresetLimits));
    });

    test('the params of a run snapshot agree with the document, and each is the member of the create request', () => {
      // `params` is a required member of `ResearchRun`. The service returns the effective request in each snapshot.
      expect(schemaMembers(RunParamsSchema)).toEqual(membersOf(published.ResearchRunParams));
      expect(resolve(published.ResearchRun).required).toContain('params');
      // The request can omit `optimizeFor`. The snapshot of the run has the default of the request, so the member is required there.
      const withoutOption = (member: string): string => member.replace(/\?$/, '');
      expect(schemaMembers(RunParamsSchema)).toEqual(schemaMembers(CreateRunPayloadSchema).map(withoutOption));
      expect(schemaMembers(CreateRunPayloadSchema).filter((member) => member.endsWith('?'))).toEqual(['optimizeFor?']);
      expect(Object.values(RunParamsSchema.shape).every((member) => !member.isOptional())).toBe(true);
    });

    test('the limits in force of a run snapshot agree with the document', () => {
      // Admission computes the limits of each run, so `limits` is a required member of `ResearchRun` and of each snapshot.
      expect(schemaMembers(RunLimitsSchema)).toEqual(membersOf(published.RunLimits));
      expect(resolve(published.ResearchRun).required).toContain('limits');
      expect(RunSnapshotSchema.shape.limits.isOptional()).toBe(false);
    });

    test('the stage times, the coverage and the usage of a run snapshot agree with the document', () => {
      expect(schemaMembers(RunTimingsSchema)).toEqual(membersOf(published.RunTimings));
      expect(schemaMembers(RunCoverageSchema)).toEqual(membersOf(published.RunCoverage));
      // `uncertainCostUsd` states the charges that are not known, apart from the known charge.
      expect(schemaMembers(RunUsageSchema)).toEqual(membersOf(published.RunUsage));
      expect(membersOf(published.RunUsage)).toContain('uncertainCostUsd');
    });

    test('the public run agrees with the document, and its objects are the schemas of the service', () => {
      // Create, get, list and cancel answer each member of `ResearchRun` from the snapshot of the run. No member is optional.
      expect(schemaMembers(ResearchRunSchema)).toEqual(membersOf(published.ResearchRun));
      expect(membersOf(published.ResearchRun).filter((member) => member.endsWith('?'))).toEqual([]);
      expect(schemaMembers(RunStatsSchema)).toEqual(membersOf(published.RunStats));
      expect(schemaMembers(ResearchRunLinksSchema)).toEqual(membersOf(published.ResearchRunLinks));
      // The tests above compare each of these schemas with the document.
      expect(ResearchRunSchema.shape.params).toBe(RunParamsSchema);
      expect(ResearchRunSchema.shape.limits).toBe(RunLimitsSchema);
      expect(ResearchRunSchema.shape.findings.element).toBe(FindingCardSchema);
      expect(ResearchRunSchema.shape.deadlineAt.unwrap()).toBe(RunSnapshotSchema.shape.deadlineAt.unwrap());
      expect(ResearchRunSchema.shape.timings).toBe(RunTimingsSchema);
      expect(ResearchRunSchema.shape.coverage).toBe(RunCoverageSchema);
      expect(ResearchRunSchema.shape.usage).toBe(RunUsageSchema);
      expect(publicEventOf('run.stats').shape.payload).toBe(RunStatsSchema);
    });

    test('the example of a run in the document passes the schema of the public run', () => {
      const example: unknown = openapiDocument.components.examples.ResearchRun.value;
      expect<unknown>(parseContract(ResearchRunSchema, example)).toEqual(example);
    });

    test('the public list, report, source and event page agree with the document', () => {
      expect(schemaMembers(ResearchRunListSchema)).toEqual(membersOf(published.ResearchRunList));
      expect(innerOf(ResearchRunListSchema.shape.data)).toBe(ResearchRunSchema);
      expect(schemaMembers(ResearchRunReportSchema)).toEqual(membersOf(published.ResearchRunReport));
      expect(schemaMembers(SourceSchema)).toEqual(membersOf(published.Source));
      expect(schemaMembers(SourceListSchema)).toEqual(membersOf(published.SourceList));
      expect(innerOf(SourceListSchema.shape.data)).toBe(SourceSchema);
      expect(schemaMembers(ResearchEventsSchema)).toEqual(membersOf(published.ResearchEvents));
    });

    test('each public event has the envelope of the document, and the payload of its event type', () => {
      const envelope = ['createdAt', 'id', 'payload', 'runId', 'type'];
      expect([...resolve(published.ResearchEvent).required].sort()).toEqual(envelope);
      expect(Object.keys(documentVariants(published.ResearchEvent, 'type')).sort()).toEqual([...RUN_EVENT_TYPES].sort());
      for (const type of RUN_EVENT_TYPES) {
        const variant = publicEventOf(type);
        expect(schemaMembers(variant), type).toEqual(envelope);
        // The payload of the public event has the members of the event type of the service, without `type`.
        expect(schemaMembers(variant.shape.payload), type).toEqual(schemaMembers(eventOf(type)).filter((member) => member !== 'type'));
      }
    });

    test('every closed set that the two share is the same', () => {
      const CLOSED_SETS: [string, readonly string[], readonly string[]][] = [
        ['visual kind', VISUAL_KINDS, Object.keys(documentVariants(published.Visual, 'kind'))],
        ['run event type', RUN_EVENT_TYPES, published.RunEventType.enum],
        ['claim status', FindingCardSchema.shape.status.options, published.ClaimStatus.enum],
        ['run phase', eventOf('run.phase').shape.phase.options, published.RunPhase.enum],
        ['terminal run status', eventOf('run.terminal').shape.status.options, resolve(published.RunTerminalPayload).properties.status.enum],
        ['verification status', ReportArtifactSchema.shape.verificationStatus.options, published.VerificationStatus.enum],
        ['stop reason', RunSnapshotSchema.shape.stopReason.unwrap().options, published.StopReason.enum],
        ['report writer mode', harnessSchema.shape.reportWriterMode.unwrap().options, published.ReportWriterMode.enum],
        ['report writer mode in a snapshot', snapshotHarnessSchema.shape.reportWriterMode.unwrap().options, published.ReportWriterMode.enum],
        ['depth', CreateRunPayloadSchema.shape.depth.options, published.ApiDepth.enum],
        ['depth in a snapshot', RunSnapshotSchema.shape.depth.options, published.ApiDepth.enum],
        ['optimizeFor value', CreateRunPayloadSchema.shape.optimizeFor.unwrap().options, published.OptimizeFor.enum],
        ['optimizeFor value in a snapshot', RunSnapshotSchema.shape.optimizeFor.options, published.OptimizeFor.enum],
        ['source provider', SourceSnapshotSchema.shape.provider.options, resolve(published.Source).properties.provider.enum],
        ['source capture type', SourceSnapshotSchema.shape.captureType.options, resolve(published.Source).properties.captureType.enum],
        ['chart type', visualOf('chart').shape.chart.options, resolve(published.ChartVisual).properties.chart.enum],
        ['public run status', API_RUN_STATUSES, published.RunStatus.enum],
        ['public run phase', ResearchRunSchema.shape.phase.unwrap().options, published.RunPhase.enum],
        ['public run kind', ResearchRunSchema.shape.kind.values, resolve(published.ResearchRun).properties.kind.enum],
        ['public stop reason', ResearchRunSchema.shape.stopReason.unwrap().options, published.StopReason.enum],
        ['verification status of a public report', ResearchRunReportSchema.shape.verificationStatus.unwrap().options, published.VerificationStatus.enum],
        ['source provider in a public source', SourceSchema.shape.provider.options, resolve(published.Source).properties.provider.enum],
        ['source capture type in a public source', SourceSchema.shape.captureType.options, resolve(published.Source).properties.captureType.enum],
        ['public event type', ResearchEventSchema.options.map((option) => option.shape.type.value), published.RunEventType.enum],
        ['run phase in a public event', publicEventOf('run.phase').shape.payload.shape.phase.options, published.RunPhase.enum],
        [
          'terminal run status in a public event',
          publicEventOf('run.terminal').shape.payload.shape.status.options,
          resolve(published.RunTerminalPayload).properties.status.enum,
        ],
        [
          'verification status in a public report.completed',
          publicEventOf('report.completed').shape.payload.shape.verificationStatus.options,
          published.VerificationStatus.enum,
        ],
      ];
      for (const [name, inSchemas, inDocument] of CLOSED_SETS) {
        expect([...inSchemas].sort(), `${name} in the schemas and in the document`).toEqual([...inDocument].sort());
      }
    });
  });
});
