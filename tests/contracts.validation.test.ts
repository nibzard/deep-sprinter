import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { FindingCard, SourceSnapshot, Visual } from '../src/research/evidence/index';
import type { ReportArtifact } from '../src/research/reports/index';
import type { RunCapabilities } from '../src/research/runs/index';
import type { CreateRunInput, RunEvent, RunEventPayload, RunSnapshot } from '../src/service/index';
import {
  CONTRACT_ISSUE_REASONS,
  ContractValidationError,
  parseContract,
  type ContractIssueReason,
} from '../src/service/validation/errors';
import { CONTRACT_LIMITS, SourceUrlSchema } from '../src/service/validation/primitives';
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
  RunEventPayloadSchema,
  RunEventSchema,
  RunSnapshotSchema,
  SourceSnapshotSchema,
  VisualSchema,
} from '../src/service/validation/schemas';
import {
  TIMESTAMP,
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
type RunSnapshotParity = ExpectTrue<Parity<z.output<typeof RunSnapshotSchema>, RunSnapshot>>;
type RunEventPayloadParity = ExpectTrue<Parity<z.output<typeof RunEventPayloadSchema>, RunEventPayload>>;
type RunEventParity = ExpectTrue<Parity<z.output<typeof RunEventSchema>, RunEvent>>;

const VISUAL_KINDS = VisualSchema.options.map((option) => option.shape.kind.value);
const RUN_EVENT_TYPES = RunEventPayloadSchema.options.map((option) => option.shape.type.value);

const CONTRACT_OBJECTS: [string, z.ZodType, object][] = [
  ['create-run payload', CreateRunPayloadSchema, createRunPayloadFixture],
  ['create-run input', CreateRunInputSchema, createRunInputFixture],
  ['run capabilities', RunCapabilitiesSchema, capabilitiesFixture],
  ['run snapshot', RunSnapshotSchema, runSnapshotFixture],
  ['finding card', FindingCardSchema, findingCardFixtures.finding],
  ['source snapshot', SourceSnapshotSchema, sourceSnapshotFixture],
  ['report artifact', ReportArtifactSchema, reportArtifactFixture],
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
];

function rejectionOf(schema: z.ZodType, input: unknown): ContractValidationError {
  try {
    parseContract(schema, input);
  } catch (error) {
    if (error instanceof ContractValidationError) return error;
    throw error;
  }
  throw new Error('The contract schema accepted a value that it must reject');
}

function expectIssue(error: ContractValidationError, path: string, reason: ContractIssueReason): void {
  expect(error.issues).toContainEqual({ path, reason, message: expect.any(String) });
}

function accepts(schema: z.ZodType, input: unknown): void {
  expect(() => parseContract(schema, input)).not.toThrow();
}

const clone = <T>(value: T): T => structuredClone(value);
const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const card = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...clone(findingCardFixtures.finding),
  ...patch,
});
const cardWithVisual = (visual: Record<string, unknown>): Record<string, unknown> => card({ visual });
const chart = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  cardWithVisual({ ...clone(findingCardFixtures.chart.visual), ...patch });
const table = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  cardWithVisual({ ...clone(findingCardFixtures.table.visual), ...patch });
const payload = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...createRunPayloadFixture,
  ...patch,
});
const harness = (patch: Record<string, unknown> = {}): Record<string, unknown> =>
  payload({ harness: { type: 'massively_parallel', ...patch } });
const event = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...runEventFixtures['run.stats'],
  ...patch,
});
const cardLink = (url: string): Record<string, unknown> =>
  card({ sources: [{ id: 'src_pricing', title: 'Inference provider pricing index', url }] });
const sourceLink = (patch: Record<string, unknown>): Record<string, unknown> => ({
  ...clone(sourceSnapshotFixture),
  ...patch,
});

interface Rejection {
  name: string;
  schema: z.ZodType;
  input: unknown;
  path: string;
  reason: ContractIssueReason;
}

const REJECTIONS: Rejection[] = [
  // Unknown visual kinds and unknown members of other tagged unions.
  { name: 'an unknown visual kind', schema: FindingCardSchema, input: cardWithVisual({ kind: 'sparkline' }), path: 'visual.kind', reason: 'invalid_discriminator' },
  { name: 'a visual without a kind', schema: FindingCardSchema, input: cardWithVisual({}), path: 'visual.kind', reason: 'invalid_discriminator' },
  { name: 'a visual whose kind is not a string', schema: FindingCardSchema, input: cardWithVisual({ kind: 7 }), path: 'visual.kind', reason: 'invalid_discriminator' },
  { name: 'an unknown run event type', schema: RunEventPayloadSchema, input: event({ type: 'run.progress' }), path: 'type', reason: 'invalid_discriminator' },
  { name: 'a harness type this deployment cannot run', schema: CreateRunPayloadSchema, input: payload({ harness: { type: 'single_agent' } }), path: 'harness.type', reason: 'invalid_discriminator' },
  { name: 'an unknown visual kind inside an event', schema: RunEventPayloadSchema, input: { type: 'finding.upserted', finding: cardWithVisual({ kind: 'iframe', src: 'https://example.org' }) }, path: 'finding.visual.kind', reason: 'invalid_discriminator' },

  // Non-numeric chart points and metric values.
  { name: 'a chart point value given as a numeric string', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: '25' }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a chart point value given as an expression', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: '=SUM(A1:A2)' }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a null chart point value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: null }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a NaN chart point value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: NaN }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'an infinite chart point value', schema: FindingCardSchema, input: chart({ points: [{ label: 'Fast p50', value: Infinity }] }), path: 'visual.points[0].value', reason: 'invalid_type' },
  { name: 'a metric value given as a numeric string', schema: FindingCardSchema, input: cardWithVisual({ kind: 'metric', value: '0.42', unit: 'USD', label: 'Cost' }), path: 'visual.value', reason: 'invalid_type' },

  // Row widths.
  { name: 'a table row with fewer cells than columns', schema: FindingCardSchema, input: table({ rows: [['Fast', '25 s']] }), path: 'visual.rows[0]', reason: 'row_width_mismatch' },
  { name: 'a table row with more cells than columns', schema: FindingCardSchema, input: table({ rows: [['Fast', '25 s', '45 s', 'extra']] }), path: 'visual.rows[0]', reason: 'row_width_mismatch' },
  { name: 'a cell provenance row with fewer cells than columns', schema: FindingCardSchema, input: table({ cellProvenance: [[null], [null, { claimId: 'claim_latency_p50' }, null]] }), path: 'visual.cellProvenance[0]', reason: 'row_width_mismatch' },
  { name: 'a cell provenance grid with fewer rows than the table', schema: FindingCardSchema, input: table({ cellProvenance: [[null, null, null]] }), path: 'visual.cellProvenance', reason: 'provenance_shape_mismatch' },
  { name: 'a table row with the wrong width inside a snapshot', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), findings: [table({ rows: [['Fast']] })] }, path: 'findings[0].visual.rows[0]', reason: 'row_width_mismatch' },

  // Over-length text.
  { name: 'a card title over the length limit', schema: FindingCardSchema, input: card({ title: 'x'.repeat(CONTRACT_LIMITS.cardTitleChars + 1) }), path: 'title', reason: 'too_big' },
  { name: 'a topic over the length limit', schema: CreateRunPayloadSchema, input: payload({ topic: 'x'.repeat(CONTRACT_LIMITS.topicChars + 1) }), path: 'topic', reason: 'too_big' },
  { name: 'a chart point label over the length limit', schema: FindingCardSchema, input: chart({ points: [{ label: 'x'.repeat(CONTRACT_LIMITS.chartPointLabelChars + 1), value: 25 }] }), path: 'visual.points[0].label', reason: 'too_big' },
  { name: 'a table cell over the length limit', schema: FindingCardSchema, input: table({ rows: [['x'.repeat(CONTRACT_LIMITS.tableCellChars + 1), '25 s', '45 s']] }), path: 'visual.rows[0][0]', reason: 'too_big' },
  { name: 'a source link over the length limit', schema: FindingCardSchema, input: cardLink(`https://example.org/${'a'.repeat(CONTRACT_LIMITS.urlChars)}`), path: 'sources[0].url', reason: 'too_big' },
  { name: 'a report over the length limit', schema: ReportArtifactSchema, input: { ...clone(reportArtifactFixture), markdown: 'x'.repeat(CONTRACT_LIMITS.reportChars + 1) }, path: 'markdown', reason: 'too_big' },
  { name: 'a report delta over the length limit', schema: RunEventPayloadSchema, input: { type: 'report.delta', version: 1, offset: 0, text: 'x'.repeat(CONTRACT_LIMITS.reportChars + 1) }, path: 'text', reason: 'too_big' },
  { name: 'a content reference over the length limit', schema: SourceSnapshotSchema, input: sourceLink({ contentRef: 'x'.repeat(CONTRACT_LIMITS.contentRefChars + 1) }), path: 'contentRef', reason: 'too_big' },
  { name: 'an id over the length limit', schema: SourceSnapshotSchema, input: sourceLink({ id: 'x'.repeat(CONTRACT_LIMITS.idChars + 1) }), path: 'id', reason: 'too_big' },

  // Unsafe URI schemes and malformed links.
  { name: 'a card source link with a javascript: scheme', schema: FindingCardSchema, input: cardLink('javascript:alert(1)'), path: 'sources[0].url', reason: 'unsafe_uri_scheme' },
  { name: 'a card source link with a data: scheme', schema: FindingCardSchema, input: cardLink('data:text/html,<script>alert(1)</script>'), path: 'sources[0].url', reason: 'unsafe_uri_scheme' },
  { name: 'a card source link with a relative URL', schema: FindingCardSchema, input: cardLink('/pricing-index'), path: 'sources[0].url', reason: 'invalid_url' },
  { name: 'a card source link with embedded credentials', schema: FindingCardSchema, input: cardLink('https://user:secret@example.org/'), path: 'sources[0].url', reason: 'url_with_credentials' },
  { name: 'a source snapshot URL with a file: scheme', schema: SourceSnapshotSchema, input: sourceLink({ url: 'file:///etc/passwd' }), path: 'url', reason: 'unsafe_uri_scheme' },
  { name: 'a relative canonical URL', schema: SourceSnapshotSchema, input: sourceLink({ canonicalUrl: '//example.org/pricing-index' }), path: 'canonicalUrl', reason: 'invalid_url' },
  { name: 'a card source link with a javascript: scheme inside an event', schema: RunEventSchema, input: { type: 'finding.upserted', finding: cardLink('vbscript:msgbox(1)'), runId: runEventFixtures['finding.upserted'].runId, seq: 4, createdAt: TIMESTAMP }, path: 'finding.sources[0].url', reason: 'unsafe_uri_scheme' },

  // Unknown keys: unknown components, actions and HTML in a visual, and misspelled fields.
  { name: 'a visual with an extra html key', schema: FindingCardSchema, input: cardWithVisual({ kind: 'finding', html: '<script>alert(1)</script>' }), path: 'visual', reason: 'unrecognized_keys' },
  { name: 'a chart with an extra action key', schema: FindingCardSchema, input: chart({ action: 'open_url' }), path: 'visual', reason: 'unrecognized_keys' },
  { name: 'a card with an extra top-level key', schema: FindingCardSchema, input: card({ component: 'iframe' }), path: '', reason: 'unrecognized_keys' },
  { name: 'a misspelled harness limit', schema: CreateRunPayloadSchema, input: harness({ maxCostUSD: 0.05 }), path: 'harness', reason: 'unrecognized_keys' },
  { name: 'a create payload with an extra top-level key', schema: CreateRunPayloadSchema, input: payload({ mode: 'survey' }), path: '', reason: 'unrecognized_keys' },
  { name: 'a source snapshot with an extra key', schema: SourceSnapshotSchema, input: sourceLink({ content: 'full page text' }), path: '', reason: 'unrecognized_keys' },

  // Blank required text.
  { name: 'a blank card summary', schema: FindingCardSchema, input: card({ summary: ' \n ' }), path: 'summary', reason: 'blank_text' },
  { name: 'a blank card id', schema: FindingCardSchema, input: card({ id: '' }), path: 'id', reason: 'blank_text' },
  { name: 'a blank topic', schema: CreateRunPayloadSchema, input: payload({ topic: '   ' }), path: 'topic', reason: 'blank_text' },
  { name: 'a card title of zero-width spaces', schema: FindingCardSchema, input: card({ title: '\u200b\u200b' }), path: 'title', reason: 'blank_text' },
  { name: 'a blank source title', schema: SourceSnapshotSchema, input: sourceLink({ title: '' }), path: 'title', reason: 'blank_text' },
  { name: 'a blank report', schema: ReportArtifactSchema, input: { ...clone(reportArtifactFixture), markdown: '\n\n' }, path: 'markdown', reason: 'blank_text' },
  { name: 'a blank writer label', schema: RunCapabilitiesSchema, input: { ...clone(capabilitiesFixture), defaultWriterLabel: ' ' }, path: 'defaultWriterLabel', reason: 'blank_text' },
  { name: 'a blank idempotency key', schema: CreateRunInputSchema, input: { ...clone(createRunInputFixture), idempotencyKey: ' '.repeat(CONTRACT_LIMITS.idempotencyKeyMinChars) }, path: 'idempotencyKey', reason: 'blank_text' },

  // Malformed date-times.
  { name: 'a timestamp without a time zone', schema: RunEventPayloadSchema, input: { type: 'run.started', startedAt: '2026-11-27T12:37:00' }, path: 'startedAt', reason: 'invalid_format' },
  { name: 'a snapshot creation date without a time', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), createdAt: '2026-11-27' }, path: 'createdAt', reason: 'invalid_format' },

  // Unknown enum values.
  { name: 'an unknown claim status', schema: FindingCardSchema, input: card({ status: 'done' }), path: 'status', reason: 'invalid_value' },
  { name: 'an unknown chart type', schema: FindingCardSchema, input: chart({ chart: 'pie' }), path: 'visual.chart', reason: 'invalid_value' },
  { name: 'an unknown depth', schema: CreateRunPayloadSchema, input: payload({ depth: 'standard' }), path: 'depth', reason: 'invalid_value' },
  { name: 'an unknown optimizeFor value', schema: CreateRunPayloadSchema, input: payload({ optimizeFor: 'cost' }), path: 'optimizeFor', reason: 'invalid_value' },
  { name: 'an unknown report writer mode', schema: CreateRunPayloadSchema, input: harness({ reportWriterMode: 'frontier' }), path: 'harness.reportWriterMode', reason: 'invalid_value' },
  { name: 'a non-terminal status in run.terminal', schema: RunEventPayloadSchema, input: { type: 'run.terminal', status: 'researching' }, path: 'status', reason: 'invalid_value' },
  { name: 'an unknown verification status', schema: ReportArtifactSchema, input: { ...clone(reportArtifactFixture), verificationStatus: 'pending' }, path: 'verificationStatus', reason: 'invalid_value' },
  { name: 'an unknown run status', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), status: 'running' }, path: 'status', reason: 'invalid_value' },
  { name: 'an unknown stop reason', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), stopReason: 'timeout' }, path: 'stopReason', reason: 'invalid_value' },
  { name: 'an unknown source provider', schema: SourceSnapshotSchema, input: sourceLink({ provider: 'serper' }), path: 'provider', reason: 'invalid_value' },
  { name: 'an unknown capture type', schema: SourceSnapshotSchema, input: sourceLink({ captureType: 'snippet' }), path: 'captureType', reason: 'invalid_value' },
  { name: 'an unknown writer mode in capabilities', schema: RunCapabilitiesSchema, input: { ...clone(capabilitiesFixture), writerModes: ['default', 'frontier'] }, path: 'writerModes[1]', reason: 'invalid_value' },

  // Numeric ranges.
  { name: 'card version 0', schema: FindingCardSchema, input: card({ version: 0 }), path: 'version', reason: 'too_small' },
  { name: 'a negative card rank', schema: FindingCardSchema, input: card({ rank: -1 }), path: 'rank', reason: 'too_small' },
  { name: 'a fractional card version', schema: FindingCardSchema, input: card({ version: 1.5 }), path: 'version', reason: 'invalid_type' },
  { name: 'a card version given as a numeric string', schema: FindingCardSchema, input: card({ version: '2' }), path: 'version', reason: 'invalid_type' },
  { name: 'a negative stat', schema: RunEventPayloadSchema, input: event({ activeBranches: -1 }), path: 'activeBranches', reason: 'too_small' },
  { name: 'a fractional stat', schema: RunEventPayloadSchema, input: event({ findings: 1.5 }), path: 'findings', reason: 'invalid_type' },
  { name: 'run event sequence number 0', schema: RunEventSchema, input: { ...clone(runEventFixtures['run.started']), seq: 0 }, path: 'seq', reason: 'too_small' },
  { name: 'a negative report delta offset', schema: RunEventPayloadSchema, input: { type: 'report.delta', version: 1, offset: -1, text: 'text' }, path: 'offset', reason: 'too_small' },
  { name: 'a negative event watermark', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), eventWatermark: -1 }, path: 'eventWatermark', reason: 'too_small' },
  { name: 'a fractional event watermark', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), eventWatermark: 1.5 }, path: 'eventWatermark', reason: 'invalid_type' },
  { name: 'a zero cost limit', schema: CreateRunPayloadSchema, input: harness({ maxCostUsd: 0 }), path: 'harness.maxCostUsd', reason: 'too_small' },
  { name: 'a negative wall-clock limit', schema: CreateRunPayloadSchema, input: harness({ maxWallClockMs: -1 }), path: 'harness.maxWallClockMs', reason: 'too_small' },
  { name: 'a wall-clock limit above the safe integer range', schema: CreateRunPayloadSchema, input: harness({ maxWallClockMs: 2 ** 53 }), path: 'harness.maxWallClockMs', reason: 'too_big' },
  { name: 'a fractional branch limit', schema: CreateRunPayloadSchema, input: harness({ maxBranches: 2.5 }), path: 'harness.maxBranches', reason: 'invalid_type' },
  { name: 'a search request limit given as a numeric string', schema: CreateRunPayloadSchema, input: harness({ maxSearchRequests: '10' }), path: 'harness.maxSearchRequests', reason: 'invalid_type' },
  { name: 'a zero ceiling cost in capabilities', schema: RunCapabilitiesSchema, input: { ...clone(capabilitiesFixture), limits: { ...clone(capabilitiesFixture.limits), fast: { maxCostUsd: 0, maxWallClockMs: 60_000, evidenceDeadlineMs: 8_000 } } }, path: 'limits.fast.maxCostUsd', reason: 'too_small' },
  { name: 'a fractional evidence deadline in capabilities', schema: RunCapabilitiesSchema, input: { ...clone(capabilitiesFixture), limits: { ...clone(capabilitiesFixture.limits), deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 1.5 } } }, path: 'limits.deep.evidenceDeadlineMs', reason: 'invalid_type' },

  // Counts outside their bounds.
  { name: 'a comparison with one entry', schema: FindingCardSchema, input: cardWithVisual({ kind: 'comparison', entries: [{ label: 'Fast mode', value: '25 s' }] }), path: 'visual.entries', reason: 'too_small' },
  { name: 'a comparison with six entries', schema: FindingCardSchema, input: cardWithVisual({ kind: 'comparison', entries: Array.from({ length: 6 }, (_, index) => ({ label: `Entry ${index}`, value: `${index}` })) }), path: 'visual.entries', reason: 'too_big' },
  { name: 'a chart without points', schema: FindingCardSchema, input: chart({ points: [] }), path: 'visual.points', reason: 'too_small' },
  { name: 'a chart with more points than the limit', schema: FindingCardSchema, input: chart({ points: Array.from({ length: CONTRACT_LIMITS.chartPointsMax + 1 }, (_, index) => ({ label: `Point ${index}`, value: index })) }), path: 'visual.points', reason: 'too_big' },
  { name: 'a table without rows', schema: FindingCardSchema, input: table({ rows: [] }), path: 'visual.rows', reason: 'too_small' },
  { name: 'a table with more columns than the limit', schema: FindingCardSchema, input: table({ columns: Array.from({ length: CONTRACT_LIMITS.tableColumnsMax + 1 }, (_, index) => `Column ${index}`), cellProvenance: undefined }), path: 'visual.columns', reason: 'too_big' },
  { name: 'a table with more rows than the limit', schema: FindingCardSchema, input: table({ rows: Array.from({ length: CONTRACT_LIMITS.tableRowsMax + 1 }, () => ['Fast', '25 s', '45 s']), cellProvenance: undefined }), path: 'visual.rows', reason: 'too_big' },
  { name: 'a card with more sources than the limit', schema: FindingCardSchema, input: card({ sources: Array.from({ length: CONTRACT_LIMITS.cardSources + 1 }, (_, index) => ({ id: `src_${index}`, title: `Source ${index}`, url: 'https://example.org/' })) }), path: 'sources', reason: 'too_big' },
  { name: 'a snapshot with more findings than the limit', schema: RunSnapshotSchema, input: { ...clone(runSnapshotFixture), findings: Array.from({ length: CONTRACT_LIMITS.snapshotFindings + 1 }, () => clone(findingCardFixtures.finding)) }, path: 'findings', reason: 'too_big' },
  { name: 'an empty report delta', schema: RunEventPayloadSchema, input: { type: 'report.delta', version: 1, offset: 0, text: '' }, path: 'text', reason: 'too_small' },
  { name: 'an idempotency key shorter than 8 characters', schema: CreateRunInputSchema, input: { ...clone(createRunInputFixture), idempotencyKey: 'abc' }, path: 'idempotencyKey', reason: 'too_small' },

  // Missing and mistyped fields.
  { name: 'a create payload that is not an object', schema: CreateRunPayloadSchema, input: 'research now', path: '', reason: 'invalid_type' },
  { name: 'a create payload without a topic', schema: CreateRunPayloadSchema, input: payload({ topic: undefined }), path: 'topic', reason: 'invalid_type' },
  { name: 'a create payload without a harness', schema: CreateRunPayloadSchema, input: payload({ harness: undefined }), path: 'harness', reason: 'invalid_type' },
  { name: 'a run event without a run id', schema: RunEventSchema, input: { type: 'run.started', startedAt: TIMESTAMP }, path: 'runId', reason: 'invalid_type' },
  { name: 'a run event that is not an object', schema: RunEventSchema, input: null, path: '', reason: 'invalid_type' },
  { name: 'finding.removed without a version', schema: RunEventPayloadSchema, input: { type: 'finding.removed', findingId: 'finding_cost' }, path: 'version', reason: 'invalid_type' },
  { name: 'capabilities without limits', schema: RunCapabilitiesSchema, input: { defaultWriterLabel: 'qwen-3.8-27b', writerModes: ['default'], sotaAvailable: false }, path: 'limits', reason: 'invalid_type' },

  // Fields that contradict each other.
  { name: 'capabilities that list sota but report it unavailable', schema: RunCapabilitiesSchema, input: { ...clone(capabilitiesFixture), sotaAvailable: false }, path: '', reason: 'inconsistent_fields' },
  { name: 'capabilities that report sota available but do not list it', schema: RunCapabilitiesSchema, input: { ...clone(capabilitiesFixture), writerModes: ['default'] }, path: '', reason: 'inconsistent_fields' },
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

    test('every reason in CONTRACT_ISSUE_REASONS is produced by a rejection', () => {
      expect(new Set(REJECTIONS.map((rejection) => rejection.reason))).toEqual(new Set(CONTRACT_ISSUE_REASONS));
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

  describe('unknown keys', () => {
    const at = (path: string, key: string | number): string =>
      typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key;

    /** Every plain object in `value` with its path, such as `sources[0]`. An array is a location, not an object. */
    function* objectsIn(value: unknown, path = ''): Generator<[string, object]> {
      if (value === null || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) yield* objectsIn(item, at(path, index));
        return;
      }
      yield [path, value];
      for (const [key, item] of Object.entries(value)) yield* objectsIn(item, at(path, key));
    }

    /** A deep copy of `value` in which the object at `targetPath` has one more key. */
    function withExtraKey<T>(value: T, targetPath: string, path = ''): T {
      if (value === null || typeof value !== 'object') return value;
      if (path === targetPath) return { ...value, unexpected: true };
      if (Array.isArray(value)) {
        return value.map((item, index) => withExtraKey(item, targetPath, at(path, index))) as unknown as T;
      }
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, withExtraKey(item, targetPath, at(path, key))]),
      ) as T;
    }

    test('the walk reaches nested objects', () => {
      const pathsOf = (fixture: object): string[] => [...objectsIn(fixture)].map(([path]) => path);
      expect(pathsOf(findingCardFixtures.table)).toEqual(
        expect.arrayContaining(['visual', 'visual.cellProvenance[0][1]', 'visual.cellProvenance[1][2]']),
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
        for (const [path] of objectsIn(fixture)) {
          const error = rejectionOf(schema, withExtraKey(fixture, path));
          const issues = error.issues.map(({ path, reason }) => [path, reason]);
          expect(issues, `key added at "${path || 'the root'}"`).toEqual([[path, 'unrecognized_keys']]);
        }
      });
    }
  });

  describe('source links', () => {
    const REJECTED_LINKS: [string, ContractIssueReason][] = [
      ['javascript:alert(1)', 'unsafe_uri_scheme'],
      ['JaVaScRiPt:alert(1)', 'unsafe_uri_scheme'],
      ['java\tscript:alert(1)', 'unsafe_uri_scheme'],
      ['\u0020javascript:alert(1)', 'unsafe_uri_scheme'],
      ['data:text/html,<script>alert(1)</script>', 'unsafe_uri_scheme'],
      ['vbscript:msgbox(1)', 'unsafe_uri_scheme'],
      ['file:///etc/passwd', 'unsafe_uri_scheme'],
      ['ftp://example.org/report.pdf', 'unsafe_uri_scheme'],
      ['mailto:research@example.org', 'unsafe_uri_scheme'],
      ['//example.org/pricing-index', 'invalid_url'],
      ['/pricing-index', 'invalid_url'],
      ['pricing index', 'invalid_url'],
      ['', 'invalid_url'],
      ['http:example.org/pricing-index', 'invalid_url'],
      ['https://example.org/a\nb', 'invalid_url'],
      ['https://example.org/pricing\u00a0index', 'invalid_url'],
      ['https://example.org/\u200bpricing', 'invalid_url'],
      ['https://user:secret@example.org/', 'url_with_credentials'],
      ['https://user@example.org/', 'url_with_credentials'],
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
      '2026-11-27T25:00:00Z', // Impossible hour.
      '2026-02-30T00:00:00Z', // Impossible date.
      '2026-11-27T12:37Z', // Without seconds.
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

  describe('bounds', () => {
    test('accepts text at the length limits', () => {
      accepts(FindingCardSchema, card({
        title: 'x'.repeat(CONTRACT_LIMITS.cardTitleChars),
        summary: 'y'.repeat(CONTRACT_LIMITS.cardSummaryChars),
      }));
      accepts(CreateRunPayloadSchema, payload({ topic: 'x'.repeat(CONTRACT_LIMITS.topicChars) }));
      accepts(ReportArtifactSchema, { ...clone(reportArtifactFixture), markdown: 'x'.repeat(CONTRACT_LIMITS.reportChars) });
      accepts(RunEventPayloadSchema, { type: 'report.delta', version: 1, offset: 0, text: 'x'.repeat(CONTRACT_LIMITS.reportChars) });
      accepts(CreateRunInputSchema, { ...clone(createRunInputFixture), idempotencyKey: 'k'.repeat(CONTRACT_LIMITS.idempotencyKeyMaxChars) });
    });

    test('accepts a source link at the length limit', () => {
      const link = `https://example.org/${'a'.repeat(CONTRACT_LIMITS.urlChars - 'https://example.org/'.length)}`;
      expect(parseContract(SourceUrlSchema, link)).toBe(link);
    });

    test('accepts an invisible character between visible characters', () => {
      accepts(FindingCardSchema, card({ title: 'Cost per\u200breport' }));
    });

    test('accepts a whitespace-only report delta', () => {
      accepts(RunEventPayloadSchema, { type: 'report.delta', version: 1, offset: 18, text: '\n\n' });
    });

    test('accepts a comparison with two and with five entries', () => {
      for (const count of [CONTRACT_LIMITS.comparisonEntriesMin, CONTRACT_LIMITS.comparisonEntriesMax]) {
        const entries = Array.from({ length: count }, (_, index) => ({ label: `Mode ${index}`, value: `${index} s` }));
        accepts(FindingCardSchema, cardWithVisual({ kind: 'comparison', entries }));
      }
    });

    test('accepts a chart with one and with the maximum number of points', () => {
      for (const count of [1, CONTRACT_LIMITS.chartPointsMax]) {
        const points = Array.from({ length: count }, (_, index) => ({ label: `Point ${index}`, value: index }));
        for (const chartType of CHART_TYPES) accepts(FindingCardSchema, chart({ chart: chartType, points }));
      }
    });

    test('accepts a table at the size limits, with empty cells and without provenance', () => {
      const width = CONTRACT_LIMITS.tableColumnsMax;
      const columns = Array.from({ length: width }, (_, index) => `Column ${index}`);
      const rows = Array.from({ length: CONTRACT_LIMITS.tableRowsMax }, () => Array.from({ length: width }, () => ''));
      rows[0][0] = 'x'.repeat(CONTRACT_LIMITS.tableCellChars);
      accepts(FindingCardSchema, table({ columns, rows, cellProvenance: undefined }));
      accepts(FindingCardSchema, table({ columns, rows, cellProvenance: rows.map((row) => row.map(() => null)) }));
    });

    test('accepts limits at the smallest useful values', () => {
      accepts(CreateRunPayloadSchema, harness({ maxCostUsd: 0.001, maxBranches: 1, maxSearchRequests: 1, researchDeadlineMs: 1, maxWallClockMs: 1 }));
      accepts(CreateRunInputSchema, { ...clone(createRunInputFixture), idempotencyKey: 'k'.repeat(CONTRACT_LIMITS.idempotencyKeyMinChars) });
      accepts(RunSnapshotSchema, { ...clone(runSnapshotFixture), eventWatermark: 0 });
      accepts(FindingCardSchema, card({ rank: 0, version: 1 }));
    });
  });

  describe('enumerations', () => {
    const ENUM_FIELDS: [string, z.ZodType, (value: unknown) => unknown, string, readonly unknown[]][] = [
      ['run phase', RunEventPayloadSchema, (value) => ({ type: 'run.phase', phase: value }), 'phase', RUN_PHASES],
      ['terminal run status', RunEventPayloadSchema, (value) => ({ type: 'run.terminal', status: value }), 'status', TERMINAL_RUN_STATUSES],
      ['verification status in report.completed', RunEventPayloadSchema, (value) => ({ type: 'report.completed', artifactId: 'report_1', version: 1, revised: false, verificationStatus: value }), 'verificationStatus', VERIFICATION_STATUSES],
      ['claim status', FindingCardSchema, (value) => card({ status: value }), 'status', CLAIM_STATUSES],
      ['run lifecycle status', RunSnapshotSchema, (value) => ({ ...clone(runSnapshotFixture), status: value }), 'status', RUN_LIFECYCLE_STATUSES],
      ['stop reason', RunSnapshotSchema, (value) => ({ ...clone(runSnapshotFixture), stopReason: value }), 'stopReason', STOP_REASONS],
      ['depth', CreateRunPayloadSchema, (value) => payload({ depth: value }), 'depth', API_DEPTHS],
      ['optimizeFor value', CreateRunPayloadSchema, (value) => payload({ optimizeFor: value }), 'optimizeFor', OPTIMIZE_FOR],
      ['report writer mode', CreateRunPayloadSchema, (value) => harness({ reportWriterMode: value }), 'harness.reportWriterMode', REPORT_WRITER_MODES],
      ['source provider', SourceSnapshotSchema, (value) => sourceLink({ provider: value }), 'provider', SOURCE_PROVIDERS],
      ['source capture type', SourceSnapshotSchema, (value) => sourceLink({ captureType: value }), 'captureType', SOURCE_CAPTURE_TYPES],
      ['chart type', FindingCardSchema, (value) => chart({ chart: value }), 'visual.chart', CHART_TYPES],
    ];

    for (const [name, schema, build, path, values] of ENUM_FIELDS) {
      test(`every ${name} is accepted and an unknown one is rejected`, () => {
        for (const value of values) accepts(schema, build(value));
        expectIssue(rejectionOf(schema, build('unknown')), path, 'invalid_value');
      });
    }

    test('capabilities accept a deployment with and without sota', () => {
      accepts(RunCapabilitiesSchema, { ...clone(capabilitiesFixture), writerModes: ['default'], sotaAvailable: false });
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
});
