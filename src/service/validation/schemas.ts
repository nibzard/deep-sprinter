import { z } from 'zod';
import { CONTRACT_LIMITS } from './limits';
import {
  CountSchema,
  IdSchema,
  ISODateTimeSchema,
  PositiveIntSchema,
  SourceUrlSchema,
  ruleIssue,
  text,
} from './primitives';

// Public contract objects are strict: a key that the contract does not define is rejected, not ignored.

export const API_DEPTHS = ['quick', 'deep'] as const;
export const OPTIMIZE_FOR = ['latency', 'balanced', 'quality'] as const;
export const REPORT_WRITER_MODES = ['default', 'sota'] as const;
export const RUN_LIFECYCLE_STATUSES = [
  'queued',
  'researching',
  'synthesizing',
  'verifying',
  'completed',
  'partial',
  'failed',
  'cancelled',
] as const;
export const TERMINAL_RUN_STATUSES = ['completed', 'partial', 'failed', 'cancelled'] as const;
export const STOP_REASONS = ['sufficient', 'low_expected_value', 'deadline', 'budget', 'user_finalize', 'degraded'] as const;
export const RUN_PHASES = ['discovering', 'investigating', 'checking', 'writing'] as const;
export const CLAIM_STATUSES = ['open', 'supported', 'contested', 'refuted'] as const;
export const VERIFICATION_STATUSES = ['verified', 'partial'] as const;
export const SOURCE_PROVIDERS = ['parallel', 'exa', 'steel', 'direct', 'fixture', 'local_corpus'] as const;
export const SOURCE_CAPTURE_TYPES = ['search_excerpt', 'full_content'] as const;
export const CHART_TYPES = ['bar', 'line'] as const;

const MassivelyParallelHarnessSchema = z.strictObject({
  type: z.literal('massively_parallel'),
  reportWriterMode: z.enum(REPORT_WRITER_MODES).optional(),
  // Tuning fields must be positive. The run domain applies the policy caps.
  maxBranches: PositiveIntSchema.optional(),
  maxSearchRequests: PositiveIntSchema.optional(),
  researchDeadlineMs: PositiveIntSchema.optional(),
  maxCostUsd: z.number().positive().optional(),
  maxWallClockMs: PositiveIntSchema.optional(),
});

/** Add a harness here when the deployment can run it. An unlisted `type` is rejected. */
const HarnessSchema = z.discriminatedUnion('type', [MassivelyParallelHarnessSchema]);

/** The create-run payload of spec.md §8.3: the request of a run after the adapter applied its defaults. */
export const CreateRunPayloadSchema = z.strictObject({
  topic: text(CONTRACT_LIMITS.topicChars),
  depth: z.enum(API_DEPTHS),
  optimizeFor: z.enum(OPTIMIZE_FOR).optional(),
  harness: HarnessSchema,
});

/** What the create-run use case receives: the payload and the idempotency key of the request. */
export const CreateRunInputSchema = CreateRunPayloadSchema.extend({
  idempotencyKey: text(CONTRACT_LIMITS.idempotencyKeyMaxChars).min(CONTRACT_LIMITS.idempotencyKeyMinChars),
});

const ModeLimitsSchema = z.strictObject({
  maxCostUsd: z.number().positive(),
  maxWallClockMs: PositiveIntSchema,
  evidenceDeadlineMs: PositiveIntSchema,
});

export const RunCapabilitiesSchema = z
  .strictObject({
    defaultWriterLabel: text(CONTRACT_LIMITS.writerLabelChars),
    writerModes: z.array(z.enum(REPORT_WRITER_MODES)).min(1),
    sotaAvailable: z.boolean(),
    limits: z.strictObject({ fast: ModeLimitsSchema, deep: ModeLimitsSchema }),
  })
  .check((ctx) => {
    const { sotaAvailable, writerModes } = ctx.value;
    // A create request can select each listed mode, and `sota` needs an available SOTA writer.
    if (writerModes.includes('sota') !== sotaAvailable) {
      ctx.issues.push(
        ruleIssue(
          ctx.value,
          [],
          'inconsistent_fields',
          `sotaAvailable is ${sotaAvailable}, but writerModes ${sotaAvailable ? 'does not include' : 'includes'} "sota"`,
        ),
      );
    }
  });

const CitationIdsSchema = z.array(IdSchema).max(CONTRACT_LIMITS.cardCitations);

const provenance = {
  claimId: IdSchema.optional(),
  sourceIds: CitationIdsSchema.optional(),
} as const;

const FindingVisualSchema = z.strictObject({ kind: z.literal('finding') });

const MetricVisualSchema = z.strictObject({
  kind: z.literal('metric'),
  value: z.number(),
  unit: text(CONTRACT_LIMITS.unitChars),
  label: text(CONTRACT_LIMITS.labelChars),
  asOf: text(CONTRACT_LIMITS.asOfChars).optional(),
});

const ComparisonVisualSchema = z.strictObject({
  kind: z.literal('comparison'),
  entries: z
    .array(
      z.strictObject({
        label: text(CONTRACT_LIMITS.labelChars),
        value: text(CONTRACT_LIMITS.comparisonValueChars),
        ...provenance,
      }),
    )
    .min(CONTRACT_LIMITS.comparisonEntriesMin)
    .max(CONTRACT_LIMITS.comparisonEntriesMax),
});

const ChartVisualSchema = z.strictObject({
  kind: z.literal('chart'),
  chart: z.enum(CHART_TYPES),
  unit: text(CONTRACT_LIMITS.unitChars),
  points: z
    .array(
      z.strictObject({
        label: text(CONTRACT_LIMITS.chartPointLabelChars),
        value: z.number(),
        ...provenance,
      }),
    )
    .min(1)
    .max(CONTRACT_LIMITS.chartPointsMax),
});

const TableVisualSchema = z
  .strictObject({
    kind: z.literal('table'),
    columns: z
      .array(text(CONTRACT_LIMITS.tableColumnLabelChars))
      .min(1)
      .max(CONTRACT_LIMITS.tableColumnsMax),
    // An empty cell is valid. A cell never has to show a value.
    rows: z
      .array(z.array(z.string().max(CONTRACT_LIMITS.tableCellChars)))
      .min(1)
      .max(CONTRACT_LIMITS.tableRowsMax),
    cellProvenance: z.array(z.array(z.strictObject(provenance).nullable())).optional(),
  })
  .check((ctx) => {
    const { columns, rows, cellProvenance } = ctx.value;
    rows.forEach((row, index) => {
      if (row.length !== columns.length) {
        ctx.issues.push(
          ruleIssue(
            row,
            ['rows', index],
            'row_width_mismatch',
            `Expected ${columns.length} cells in row ${index}, received ${row.length}`,
          ),
        );
      }
    });
    cellProvenance?.forEach((row, index) => {
      if (row.length !== columns.length) {
        ctx.issues.push(
          ruleIssue(
            row,
            ['cellProvenance', index],
            'row_width_mismatch',
            `Expected ${columns.length} cells in cellProvenance row ${index}, received ${row.length}`,
          ),
        );
      }
    });
    if (cellProvenance && cellProvenance.length !== rows.length) {
      ctx.issues.push(
        ruleIssue(
          cellProvenance,
          ['cellProvenance'],
          'provenance_shape_mismatch',
          `Expected ${rows.length} rows in cellProvenance, received ${cellProvenance.length}`,
        ),
      );
    }
  });

const UncertaintyVisualSchema = z.strictObject({ kind: z.literal('uncertainty') });

/** The closed set of card kinds (spec.md §2.2, §6.1). */
export const VisualSchema = z.discriminatedUnion('kind', [
  FindingVisualSchema,
  MetricVisualSchema,
  ComparisonVisualSchema,
  ChartVisualSchema,
  TableVisualSchema,
  UncertaintyVisualSchema,
]);

export const FindingCardSchema = z.strictObject({
  id: IdSchema,
  version: PositiveIntSchema,
  rank: CountSchema,
  title: text(CONTRACT_LIMITS.cardTitleChars),
  summary: text(CONTRACT_LIMITS.cardSummaryChars),
  claimIds: CitationIdsSchema,
  sourceIds: CitationIdsSchema,
  sources: z
    .array(
      z.strictObject({
        id: IdSchema,
        title: text(CONTRACT_LIMITS.sourceTitleChars),
        url: SourceUrlSchema,
      }),
    )
    .max(CONTRACT_LIMITS.cardSources),
  status: z.enum(CLAIM_STATUSES),
  visual: VisualSchema,
});

export const SourceSnapshotSchema = z.strictObject({
  id: IdSchema,
  runId: IdSchema,
  url: SourceUrlSchema,
  canonicalUrl: SourceUrlSchema,
  title: text(CONTRACT_LIMITS.sourceTitleChars),
  retrievedAt: ISODateTimeSchema,
  publishedAt: ISODateTimeSchema.optional(),
  provider: z.enum(SOURCE_PROVIDERS),
  captureType: z.enum(SOURCE_CAPTURE_TYPES),
  contentHash: text(CONTRACT_LIMITS.contentHashChars),
  contentRef: text(CONTRACT_LIMITS.contentRefChars),
  independenceGroup: text(CONTRACT_LIMITS.independenceGroupChars).optional(),
});

export const ReportArtifactSchema = z.strictObject({
  id: IdSchema,
  runId: IdSchema,
  version: PositiveIntSchema,
  markdown: text(CONTRACT_LIMITS.reportChars),
  verificationStatus: z.enum(VERIFICATION_STATUSES),
  revised: z.boolean(),
  createdAt: ISODateTimeSchema,
});

/** The effective request of a run: `params` of `ResearchRun` in the `/v1` contract. Each omitted request value is the default. */
export const RunParamsSchema = z.strictObject({
  topic: text(CONTRACT_LIMITS.topicChars),
  depth: z.enum(API_DEPTHS),
  optimizeFor: z.enum(OPTIMIZE_FOR),
  harness: HarnessSchema,
});

/** The limits in force for a run (`RunLimits` in the `/v1` contract): the limits of the preset, lowered by the limits of the request. */
export const RunLimitsSchema = z.strictObject({
  maxBranches: PositiveIntSchema,
  maxSearchRequests: PositiveIntSchema,
  researchDeadlineMs: PositiveIntSchema,
  maxCostUsd: z.number().positive(),
  maxWallClockMs: PositiveIntSchema,
});

const RunStatsSchema = z.strictObject({
  activeBranches: CountSchema,
  sourcesExamined: CountSchema,
  findings: CountSchema,
});

const RunTokenUsageSchema = z.strictObject({
  inputTokens: CountSchema,
  outputTokens: CountSchema,
  cacheReadTokens: CountSchema,
});

/** The elapsed time of each lifecycle stage of a run, in milliseconds (`RunTimings` in the `/v1` contract). A member is present after its stage starts. */
export const RunTimingsSchema = z.strictObject({
  queued: CountSchema.optional(),
  researching: CountSchema.optional(),
  synthesizing: CountSchema.optional(),
  verifying: CountSchema.optional(),
});

/** The coverage of the required questions of the plan of a run (`RunCoverage` in the `/v1` contract). */
export const RunCoverageSchema = z.strictObject({
  requiredQuestions: CountSchema,
  covered: CountSchema,
  partial: CountSchema,
  missing: CountSchema,
});

/** One row of the usage breakdown of a run, grouped by provider, operation and model. */
export const RunUsageBreakdownItemSchema = RunTokenUsageSchema.extend({
  provider: z.string().min(1),
  operation: z.string().min(1),
  model: z.string().min(1).optional(),
  attempts: CountSchema,
  succeeded: CountSchema,
  failed: CountSchema,
  reportedCostUsd: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  uncertainCostUsd: z.number().nonnegative(),
  pendingReservationCostUsd: z.number().nonnegative(),
});

/** `RunUsage` in the `/v1` contract: the tokens, the charges and the reservations of a run. */
export const RunUsageSchema = RunTokenUsageSchema.extend({
  reportedCostUsd: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  uncertainCostUsd: z.number().nonnegative(),
  pendingReservationCostUsd: z.number().nonnegative(),
  sources: CountSchema,
  models: z.record(z.string(), RunTokenUsageSchema),
  breakdown: z.array(RunUsageBreakdownItemSchema).optional(),
});

export const RunSnapshotSchema = z.strictObject({
  id: IdSchema,
  status: z.enum(RUN_LIFECYCLE_STATUSES),
  phase: z.enum(RUN_PHASES).optional(),
  stats: RunStatsSchema,
  timings: RunTimingsSchema,
  coverage: RunCoverageSchema,
  usage: RunUsageSchema,
  ...RunParamsSchema.shape,
  limits: RunLimitsSchema,
  deadlineAt: ISODateTimeSchema.nullable(),
  stopReason: z.enum(STOP_REASONS).optional(),
  eventWatermark: CountSchema,
  findings: z.array(FindingCardSchema).max(CONTRACT_LIMITS.snapshotFindings),
  createdAt: ISODateTimeSchema,
  updatedAt: ISODateTimeSchema,
});

/** The position of a run in the list of the runs (`RunCursor` of a store): the time of creation and then the identifier. */
export const RunCursorSchema = z.strictObject({ createdAt: ISODateTimeSchema, id: IdSchema });

export const RunEventPayloadSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('run.started'), startedAt: ISODateTimeSchema }),
  z.strictObject({ type: z.literal('run.phase'), phase: z.enum(RUN_PHASES) }),
  RunStatsSchema.extend({
    type: z.literal('run.stats'),
  }),
  z.strictObject({ type: z.literal('finding.upserted'), finding: FindingCardSchema }),
  z.strictObject({ type: z.literal('finding.removed'), findingId: IdSchema, version: PositiveIntSchema }),
  z.strictObject({ type: z.literal('report.started'), version: PositiveIntSchema }),
  // A chunk can be empty or only whitespace: it is a part of a stream, not a required text.
  // `offset` is the position of `text` in the draft, in Unicode code points from the start of the draft. `text` is the
  // new text only: the stream sends each chunk as the writer made it, and it changes no offset.
  z.strictObject({
    type: z.literal('report.delta'),
    version: PositiveIntSchema,
    offset: CountSchema,
    text: z.string().max(CONTRACT_LIMITS.reportChars),
  }),
  z.strictObject({
    type: z.literal('report.completed'),
    artifactId: IdSchema,
    version: PositiveIntSchema,
    revised: z.boolean(),
    verificationStatus: z.enum(VERIFICATION_STATUSES),
  }),
  z.strictObject({
    type: z.literal('run.terminal'),
    status: z.enum(TERMINAL_RUN_STATUSES),
    reason: text(CONTRACT_LIMITS.terminalReasonChars).optional(),
  }),
]);

/** A run event payload with its per-run envelope (spec.md §8.2). */
export const RunEventSchema = z.intersection(
  RunEventPayloadSchema,
  z.strictObject({ runId: IdSchema, seq: PositiveIntSchema, createdAt: ISODateTimeSchema }),
);
