import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { SourceSnapshot } from '../research/evidence/index';
import type { ReportArtifact } from '../research/reports/index';
import { isTerminalStatus, type RunLifecycleStatus } from '../research/runs/index';
import { ServiceError, type ResearchService, type RunCursor, type RunEvent, type RunEventPayload, type RunSnapshot, type ServiceErrorCode } from '../service/index';
import { ContractValidationError, parseContract, safeParseContract } from '../service/validation/errors';
import { CONTRACT_LIMITS } from '../service/validation/limits';
import { CountSchema, IdSchema, ISODateTimeSchema, PositiveIntSchema, text } from '../service/validation/primitives';
import {
  FindingCardSchema,
  RUN_PHASES,
  TERMINAL_RUN_STATUSES,
  RunLimitsSchema,
  RunParamsSchema,
  RunCursorSchema,
  SourceSnapshotSchema,
  STOP_REASONS,
  VERIFICATION_STATUSES,
} from '../service/validation/schemas';
import { ProblemError, type ProblemCode } from './problems';
import { hasUnstorableText } from './schemas';

/** The statuses of `RunStatus` in the published document. `queued`, `running` and `finalizing` are active. */
export const API_RUN_STATUSES = ['queued', 'running', 'finalizing', 'completed', 'partial', 'failed', 'cancelled'] as const;
export type ApiRunStatus = (typeof API_RUN_STATUSES)[number];
/** A status of the lifecycle as the client sees it. The steps of the report are one status: `finalizing`. */
const STATUS_OF_LIFECYCLE: Readonly<Record<RunLifecycleStatus, ApiRunStatus>> = Object.freeze({
  queued: 'queued',
  researching: 'running',
  synthesizing: 'finalizing',
  verifying: 'finalizing',
  completed: 'completed',
  partial: 'partial',
  failed: 'failed',
  cancelled: 'cancelled',
});

export const RUNS_PATH = '/v1/research-runs';
/** A path of a resource of a run, relative to the origin that serves the API. */
const resourcePath = (suffix: string): z.ZodType<string> => z.templateLiteral([`${RUNS_PATH}/`, IdSchema, suffix]);
const RESOURCE_PATHS = Object.freeze({
  self: resourcePath(''),
  report: resourcePath('/report'),
  sources: resourcePath('/sources'),
  events: resourcePath('/events'),
  stream: resourcePath('/stream'),
});

export const ResearchRunLinksSchema = z.strictObject({
  self: RESOURCE_PATHS.self,
  report: RESOURCE_PATHS.report,
  sources: RESOURCE_PATHS.sources,
  events: RESOURCE_PATHS.events,
  stream: RESOURCE_PATHS.stream,
});
export type ApiResearchRunLinks = z.output<typeof ResearchRunLinksSchema>;

const linksOf = (runId: string): ApiResearchRunLinks => ({
  self: `${RUNS_PATH}/${runId}`,
  report: `${RUNS_PATH}/${runId}/report`,
  sources: `${RUNS_PATH}/${runId}/sources`,
  events: `${RUNS_PATH}/${runId}/events`,
  stream: `${RUNS_PATH}/${runId}/stream`,
});

/** The counts of the last `run.stats` event: the members are the same as `RunStats` in the document. */
export const RunStatsSchema = z.strictObject({ activeBranches: CountSchema, sourcesExamined: CountSchema, findings: CountSchema });
export type ApiRunStats = z.output<typeof RunStatsSchema>;

/** `ResearchRun` in the published document. `deadlineAt`, `timings`, `coverage` and `usage` are absent until the service returns their data. */
export const ResearchRunSchema = z.strictObject({
  id: IdSchema,
  kind: z.literal('massively_parallel'),
  status: z.enum(API_RUN_STATUSES),
  phase: z.enum(RUN_PHASES).nullable(),
  topic: text(CONTRACT_LIMITS.topicChars),
  params: RunParamsSchema,
  createdAt: ISODateTimeSchema,
  updatedAt: ISODateTimeSchema,
  stopReason: z.enum(STOP_REASONS).nullable(),
  eventWatermark: CountSchema,
  findings: z.array(FindingCardSchema).max(CONTRACT_LIMITS.snapshotFindings),
  stats: RunStatsSchema,
  limits: RunLimitsSchema,
  links: ResearchRunLinksSchema,
});
export type ApiResearchRun = z.output<typeof ResearchRunSchema>;

/** The most characters in a cursor of a page. A cursor is the base64 of the JSON of `{ createdAt, id }`, and an identifier has at most 128 code points, so 512 bytes. */
export const CURSOR_MAX_CHARS = 1_024;
export const ResearchRunListSchema = z.strictObject({
  data: z.array(ResearchRunSchema),
  nextCursor: text(CURSOR_MAX_CHARS).nullable(),
});
export type ApiResearchRunList = z.output<typeof ResearchRunListSchema>;

/** `Source` in the published document: the metadata of a source. The reference to the captured content stays in the service. */
export const SourceSchema = SourceSnapshotSchema.omit({ contentRef: true });
export type ApiSource = z.output<typeof SourceSchema>;
export const SourceListSchema = z.strictObject({ data: z.array(SourceSchema) });
export type ApiSourceList = z.output<typeof SourceListSchema>;

/** The members of a public event around its `payload`. `id` is the sequence number that the service names `seq`. */
const EVENT_ENVELOPE = { id: PositiveIntSchema, runId: IdSchema, createdAt: ISODateTimeSchema };

/** `ResearchEvent` in the published document. `payload` has the members of the event, and the envelope has its `type`. */
export const ResearchEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...EVENT_ENVELOPE, type: z.literal('run.started'), payload: z.strictObject({ startedAt: ISODateTimeSchema }) }),
  z.strictObject({ ...EVENT_ENVELOPE, type: z.literal('run.phase'), payload: z.strictObject({ phase: z.enum(RUN_PHASES) }) }),
  z.strictObject({ ...EVENT_ENVELOPE, type: z.literal('run.stats'), payload: RunStatsSchema }),
  z.strictObject({ ...EVENT_ENVELOPE, type: z.literal('finding.upserted'), payload: z.strictObject({ finding: FindingCardSchema }) }),
  z.strictObject({
    ...EVENT_ENVELOPE,
    type: z.literal('finding.removed'),
    payload: z.strictObject({ findingId: IdSchema, version: PositiveIntSchema }),
  }),
  z.strictObject({ ...EVENT_ENVELOPE, type: z.literal('report.started'), payload: z.strictObject({ version: PositiveIntSchema }) }),
  z.strictObject({
    ...EVENT_ENVELOPE,
    type: z.literal('report.delta'),
    // A chunk can be empty or only whitespace: it is a part of a stream, not a required text.
    // `offset` counts Unicode code points from the start of the draft, and `text` is the new text only.
    payload: z.strictObject({ version: PositiveIntSchema, offset: CountSchema, text: z.string().max(CONTRACT_LIMITS.reportChars) }),
  }),
  z.strictObject({
    ...EVENT_ENVELOPE,
    type: z.literal('report.completed'),
    payload: z.strictObject({
      artifactId: IdSchema,
      version: PositiveIntSchema,
      revised: z.boolean(),
      verificationStatus: z.enum(VERIFICATION_STATUSES),
    }),
  }),
  z.strictObject({
    ...EVENT_ENVELOPE,
    type: z.literal('run.terminal'),
    payload: z.strictObject({ status: z.enum(TERMINAL_RUN_STATUSES), reason: text(CONTRACT_LIMITS.terminalReasonChars).optional() }),
  }),
]);
export type ApiResearchEvent = z.output<typeof ResearchEventSchema>;
export const ResearchEventsSchema = z.strictObject({ data: z.array(ResearchEventSchema) });
export type ApiResearchEvents = z.output<typeof ResearchEventsSchema>;

export const ResearchRunReportSchema = z.strictObject({
  id: IdSchema,
  status: z.enum(API_RUN_STATUSES),
  report: text(CONTRACT_LIMITS.reportChars).nullable(),
  verificationStatus: z.enum(VERIFICATION_STATUSES).nullable(),
  links: ResearchRunLinksSchema,
});
export type ApiResearchRunReport = z.output<typeof ResearchRunReportSchema>;

/** The phase and the stats of a run at the event watermark of its snapshot. */
export interface RunProgress {
  phase: ApiResearchRun['phase'];
  stats: ApiRunStats;
}

const NO_STATS: ApiRunStats = Object.freeze({ activeBranches: 0, sourcesExamined: 0, findings: 0 });
/** The largest page of events that the service gives. The stream reads pages of this size. */
export const EVENT_PAGE = 100;

/**
 * Reads the phase and the stats of a run at the event watermark of its snapshot: the last `run.phase` event and the
 * last `run.stats` event up to the watermark. The service lists events from their start only, so the read walks back
 * from the watermark one page at a time and stops when it has both. A run that ended has no phase.
 */
export async function progressOf(service: ResearchService, ownerId: string, snapshot: RunSnapshot): Promise<RunProgress> {
  const ended = isTerminalStatus(snapshot.status);
  let phase: RunProgress['phase'] = null;
  let stats: ApiRunStats | undefined;
  let last = snapshot.eventWatermark;
  while (last > 0 && (stats === undefined || (!ended && phase === null))) {
    const events = await service.listEvents(ownerId, snapshot.id, { afterSeq: Math.max(0, last - EVENT_PAGE), limit: EVENT_PAGE });
    // An event above the watermark came after the snapshot. The snapshot does not include it.
    const included = events.filter((event) => event.seq <= last);
    if (included.length === 0) break;
    for (let index = included.length - 1; index >= 0; index -= 1) {
      const event = included[index];
      if (event.type === 'run.stats' && stats === undefined) {
        stats = { activeBranches: event.activeBranches, sourcesExamined: event.sourcesExamined, findings: event.findings };
      } else if (!ended && phase === null && event.type === 'run.phase') {
        phase = event.phase;
      }
    }
    last = included[0].seq - 1;
  }
  return { phase, stats: stats ?? NO_STATS };
}

export function publicRun(snapshot: RunSnapshot, progress: RunProgress): ApiResearchRun {
  return {
    id: snapshot.id,
    kind: snapshot.harness.type,
    status: STATUS_OF_LIFECYCLE[snapshot.status],
    phase: progress.phase,
    topic: snapshot.topic,
    params: { topic: snapshot.topic, depth: snapshot.depth, optimizeFor: snapshot.optimizeFor, harness: snapshot.harness },
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    stopReason: snapshot.stopReason ?? null,
    eventWatermark: snapshot.eventWatermark,
    findings: snapshot.findings,
    stats: progress.stats,
    limits: snapshot.limits,
    links: linksOf(snapshot.id),
  };
}

/** The snapshot of a run as the client sees it. */
export async function publicRunOf(service: ResearchService, ownerId: string, snapshot: RunSnapshot): Promise<ApiResearchRun> {
  return publicRun(snapshot, await progressOf(service, ownerId, snapshot));
}

export function publicSource(source: SourceSnapshot): ApiSource {
  const { id, runId, url, canonicalUrl, title, retrievedAt, publishedAt, provider, captureType, contentHash, independenceGroup } = source;
  return {
    id,
    runId,
    url,
    canonicalUrl,
    title,
    retrievedAt,
    provider,
    captureType,
    contentHash,
    ...(publishedAt === undefined ? {} : { publishedAt }),
    ...(independenceGroup === undefined ? {} : { independenceGroup }),
  };
}

/** The event of the service as one type for each kind of event. A `switch` on `type` then narrows the whole event. */
type TypedRunEvent = {
  [K in RunEventPayload['type']]: Extract<RunEventPayload, { type: K }> & Pick<RunEvent, 'seq' | 'runId' | 'createdAt'>;
}[RunEventPayload['type']];

export function publicEvent(event: TypedRunEvent): ApiResearchEvent {
  // One case for each type of event: in each case the compiler checks the members of the payload against the document.
  switch (event.type) {
    case 'run.started': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'run.phase': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'run.stats': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'finding.upserted': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'finding.removed': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'report.started': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'report.delta': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'report.completed': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
    case 'run.terminal': {
      const { seq, runId, createdAt, type, ...payload } = event;
      return { id: seq, runId, createdAt, type, payload };
    }
  }
}

export function publicReport(snapshot: RunSnapshot, report: ReportArtifact | null): ApiResearchRunReport {
  return {
    id: snapshot.id,
    status: STATUS_OF_LIFECYCLE[snapshot.status],
    report: report === null ? null : report.markdown,
    verificationStatus: report === null ? null : report.verificationStatus,
    links: linksOf(snapshot.id),
  };
}

const FOREIGN_CURSOR = 'cursor is not a cursor that this API gave. Pass nextCursor of the previous page without a change.';

/**
 * The cursor of a page of the service as one opaque string. The client passes it back without a change. The schema
 * of the cursor checks the value first: inside the string, no schema of a response can check it.
 */
export function encodeCursor(cursor: RunCursor): string {
  const checked = safeParseContract(RunCursorSchema, cursor);
  if (!checked.success) {
    throw new ContractValidationError(checked.error.issues.map((issue) => ({ ...issue, path: `nextCursor.${issue.path}` })));
  }
  return Buffer.from(JSON.stringify(checked.data), 'utf8').toString('base64url');
}

const foreignCursor = (): ProblemError => new ProblemError('bad_request', FOREIGN_CURSOR, { path: 'cursor' });

/**
 * The value of the `cursor` parameter. `undefined` when the client sent none. A value that does not decode is a bad
 * request here. A value that decodes goes to the service: its schema refuses a shape that is not a cursor. The store
 * cannot keep a text with U+0000 or a lone surrogate, so no page gave a cursor with one.
 */
export function decodeCursor(value: string | null): unknown {
  if (value === null || value === '') return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw foreignCursor();
  }
  if (hasUnstorableText(decoded)) throw foreignCursor();
  return decoded;
}

/** The response with a body of a public type. The schema of the type must accept the body. */
export function jsonBody<T>(schema: z.ZodType<T>, body: unknown, init?: ResponseInit): Response {
  return Response.json(parseContract(schema, body), init);
}

/** The class of the problem for each code of an error of the service. `unexpected` hides the error as `internal_error`. */
const PROBLEM_OF_SERVICE_ERROR: Readonly<Record<ServiceErrorCode, ProblemCode | 'unexpected'>> = Object.freeze({
  invalid_request: 'bad_request',
  request_too_large: 'bad_request',
  unknown_mode: 'bad_request',
  writer_mode_unavailable: 'harness_unavailable',
  limits_below_minimum: 'bad_request',
  run_not_terminal: 'conflict',
  illegal_transition: 'unexpected',
  stop_reason_required: 'unexpected',
  stop_reason_set: 'unexpected',
  invalid_stop_reason: 'unexpected',
  invalid_ledger: 'unexpected',
  invalid_plan: 'unexpected',
  invalid_batch: 'unexpected',
  dossier_frozen: 'unexpected',
  invalid_freeze: 'unexpected',
  report_refused: 'unexpected',
  run_terminal: 'unexpected',
  idempotency_conflict: 'conflict',
  not_found: 'not_found',
  conflict: 'conflict',
  too_large: 'bad_request',
  unavailable: 'unexpected',
  internal_error: 'unexpected',
});
const RUNNABLE_HARNESS_TYPE = 'massively_parallel';

/**
 * The problem for an error of a request. The members of the problem are the members that the document declares for
 * the class of the error: `path`, `issues` and `minimum` for a bad request, and the harnesses for an unavailable one.
 * A result of the service that its schema refuses is an internal error with the issues of the schema. An error that
 * no class of the document describes returns as it is, so the response hides it and logs it.
 */
export function problemOf(error: unknown): unknown {
  if (error instanceof ContractValidationError) {
    return new ProblemError('internal_error', 'A result of the service does not agree with the contract.', { issues: error.issues });
  }
  if (!(error instanceof ServiceError)) return error;
  const code = PROBLEM_OF_SERVICE_ERROR[error.code];
  if (code === 'unexpected') return error;
  if (code === 'harness_unavailable') {
    return new ProblemError(code, error.message, { harness: RUNNABLE_HARNESS_TYPE, supportedHarnesses: [RUNNABLE_HARNESS_TYPE] });
  }
  // The document declares `path`, `issues` and `minimum` for a bad request only.
  const members: Record<string, unknown> = {};
  if (code === 'bad_request') {
    if (error.path !== '') members.path = error.path;
    if (error.minimum !== undefined) members.minimum = error.minimum;
    if (error.issues !== undefined && error.issues.length > 0) members.issues = error.issues;
  }
  return new ProblemError(code, error.message, members);
}
