import type { z } from 'zod';
import type { ApiDepth, MassivelyParallelHarness, OptimizeFor, ReportWriterMode } from '../research/runs/index';
import type { CreateRunInput } from '../service/index';
import { safeParseContract } from '../service/validation/errors';
import { CreateRunInputSchema } from '../service/validation/schemas';
import { DEFAULT_MAX_REQUEST_BODY_BYTES, declaredAboveLimit, payloadTooLarge, readLimitedBody } from './body-limit';
import { ProblemError } from './problems';

const DEPTHS: Record<ApiDepth, true> = { quick: true, deep: true };
const GOALS: Record<OptimizeFor, true> = { latency: true, balanced: true, quality: true };
const WRITER_MODES: Record<ReportWriterMode, true> = { default: true, sota: true };

const DEFAULT_DEPTH: ApiDepth = 'quick';
const DEFAULT_GOAL: OptimizeFor = 'balanced';

const RUNNABLE_HARNESS_TYPE = 'massively_parallel';
/** What an omitted `harness` and `harness.type: auto` select, by `optimizeFor`, as in the API that `/v1` continues. */
const AUTO_HARNESS_BY_GOAL: Record<OptimizeFor, string> = {
  latency: 'fixed_team',
  balanced: 'campaign_pulses',
  quality: 'redundant_fanout',
};

const HARNESS_TYPES: Record<string, true> = {
  auto: true,
  single_agent: true,
  campaign_pulses: true,
  fixed_team: true,
  async_subagents: true,
  orchestrator_blocking_subagents: true,
  redundant_fanout: true,
  [RUNNABLE_HARNESS_TYPE]: true,
};

const REQUEST_FIELDS = new Set(['topic', 'depth', 'optimizeFor', 'harness']);

type FieldCheck = (value: unknown, field: string) => unknown;

const HARNESS_FIELD_CHECKS: Record<string, FieldCheck> = {
  reportWriterMode: (value, field) => oneOf(value, field, WRITER_MODES),
  maxBranches: positiveInteger,
  maxSearchRequests: positiveInteger,
  researchDeadlineMs: positiveInteger,
  maxCostUsd: positiveNumber,
  maxWallClockMs: positiveInteger,
};

const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
const IDEMPOTENCY_KEY_MIN_LENGTH = 8;

interface CreateRunRequest {
  topic: string;
  depth: ApiDepth;
  optimizeFor: OptimizeFor;
  harness: MassivelyParallelHarness;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when a string inside `value` has a character that the store cannot keep. PostgreSQL refuses U+0000 in a text,
 * and it writes U+FFFD for a lone surrogate, because UTF-8 has no bytes for it. The function walks a decoded value.
 */
export function hasUnstorableText(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000') || !value.isWellFormed();
  if (Array.isArray(value)) return value.some(hasUnstorableText);
  return isRecord(value) && Object.values(value).some(hasUnstorableText);
}

/** A string of a request that the store cannot keep is a bad request at `path`. The store then never sees it. */
function refuseUnstorableText(value: string, name: string, path: string): void {
  if (hasUnstorableText(value)) {
    throw new ProblemError('bad_request', `${name} must not contain U+0000 or a lone surrogate`, { path });
  }
}

function oneOf<T extends string>(value: unknown, field: string, allowed: Record<T, true>): T {
  if (typeof value === 'string' && Object.hasOwn(allowed, value)) return value as T;
  throw new ProblemError('bad_request', `${field} must be one of ${Object.keys(allowed).join(', ')}`, { path: field });
}

function positiveNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ProblemError('bad_request', `${field} must be a positive number`, { path: field });
  }
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  const number = positiveNumber(value, field);
  if (!Number.isInteger(number)) throw new ProblemError('bad_request', `${field} must be an integer`, { path: field });
  return number;
}

function harnessUnavailable(harness: string | null, goal: OptimizeFor): ProblemError {
  const fix = `Set harness.type to ${RUNNABLE_HARNESS_TYPE}.`;
  let detail: string;
  if (harness === null || harness === 'auto') {
    const selected = AUTO_HARNESS_BY_GOAL[goal];
    const selector = harness === null ? 'An omitted harness' : 'The auto harness';
    detail = `${selector} selects ${selected}. This deployment cannot run ${selected}. ${fix}`;
  } else {
    detail = `This deployment cannot run the ${harness} harness. ${fix}`;
  }
  return new ProblemError('harness_unavailable', detail, {
    harness,
    supportedHarnesses: [RUNNABLE_HARNESS_TYPE],
  });
}

function validateHarness(value: unknown, goal: OptimizeFor): MassivelyParallelHarness {
  if (value === undefined) throw harnessUnavailable(null, goal);
  if (!isRecord(value)) throw new ProblemError('bad_request', 'harness must be an object', { path: 'harness' });

  const type = value.type;
  if (typeof type !== 'string' || !Object.hasOwn(HARNESS_TYPES, type)) {
    throw new ProblemError('bad_request', 'harness.type is invalid', { path: 'harness.type' });
  }
  if (type !== RUNNABLE_HARNESS_TYPE) throw harnessUnavailable(type, goal);

  const harness: MassivelyParallelHarness = { type: RUNNABLE_HARNESS_TYPE };
  for (const [field, raw] of Object.entries(value)) {
    if (field === 'type' || raw === undefined) continue;
    const check = Object.hasOwn(HARNESS_FIELD_CHECKS, field) ? HARNESS_FIELD_CHECKS[field] : undefined;
    if (check === undefined) throw new ProblemError('bad_request', `Unknown field harness.${field}`, { path: `harness.${field}` });
    const checked = check(raw, `harness.${field}`);
    if (checked !== undefined) Object.assign(harness, { [field]: checked });
  }
  return harness;
}

export function validateCreateRunRequest(body: unknown): CreateRunRequest {
  if (!isRecord(body)) throw new ProblemError('bad_request', 'Request body must be a JSON object');
  for (const field of Object.keys(body)) {
    if (!REQUEST_FIELDS.has(field)) throw new ProblemError('bad_request', `Unknown field ${field}`, { path: field });
  }

  const topic = body.topic;
  if (typeof topic !== 'string' || topic.trim() === '') {
    throw new ProblemError('bad_request', 'topic is required', { path: 'topic' });
  }
  refuseUnstorableText(topic, 'topic', 'topic');

  const goal = body.optimizeFor === undefined ? DEFAULT_GOAL : oneOf(body.optimizeFor, 'optimizeFor', GOALS);
  return {
    topic: topic.trim(),
    depth: body.depth === undefined ? DEFAULT_DEPTH : oneOf(body.depth, 'depth', DEPTHS),
    optimizeFor: goal,
    harness: validateHarness(body.harness, goal),
  };
}

/** The body of a request as JSON, or a problem. The body has at most `maxBytes` bytes: a body above the limit gives `payload_too_large`. */
export async function readJsonBody(request: Request, maxBytes: number = DEFAULT_MAX_REQUEST_BODY_BYTES): Promise<unknown> {
  if (declaredAboveLimit(request, maxBytes)) throw payloadTooLarge(maxBytes);
  const contentType = request.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new ProblemError('unsupported_media_type', 'Content-Type must be application/json');
  }
  const text = await readLimitedBody(request, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new ProblemError('bad_request', 'Request body must be valid JSON');
  }
}

export function requireIdempotencyKey(request: Request): string {
  // The document has no member for a header, so `path` has the name of the parameter in camel case.
  const value = request.headers.get('Idempotency-Key')?.trim() ?? '';
  if (value === '') throw new ProblemError('bad_request', 'Idempotency-Key header is required', { path: 'idempotencyKey' });
  if (value.length < IDEMPOTENCY_KEY_MIN_LENGTH) {
    throw new ProblemError('bad_request', `Idempotency-Key must be at least ${IDEMPOTENCY_KEY_MIN_LENGTH} characters`, {
      path: 'idempotencyKey',
    });
  }
  return value;
}

/** Validates a value of a request with a schema of the contract. A value that the schema refuses is a bad request with the issues of the schema. */
function contractInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = safeParseContract(schema, input);
  if (result.success) return result.data;
  const { message, issues } = result.error;
  const [first] = issues;
  // The problem has `path` when each issue names the same value.
  const path = first !== undefined && issues.every((issue) => issue.path === first.path) ? first.path : '';
  throw new ProblemError('bad_request', message, { ...(path === '' ? {} : { path }), issues });
}

/**
 * Reads a create request. The checks of the media type, the JSON, the body and the key come first, and then the
 * schema of the contract checks the request with its defaults. The service receives the trimmed `Idempotency-Key`.
 */
export async function readCreateRunInput(request: Request, maxBytes: number = DEFAULT_MAX_REQUEST_BODY_BYTES): Promise<CreateRunInput> {
  const { topic, depth, optimizeFor, harness } = validateCreateRunRequest(await readJsonBody(request, maxBytes));
  const idempotencyKey = requireIdempotencyKey(request);
  return contractInput(CreateRunInputSchema, { topic, depth, optimizeFor, harness, idempotencyKey });
}

function digitsOnly(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseLimit(value: string | null): number {
  if (value === null || value === '') return DEFAULT_PAGE_LIMIT;
  const limit = digitsOnly(value);
  if (limit === null || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new ProblemError('bad_request', `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`, { path: 'limit' });
  }
  return limit;
}

/** Reads an event cursor. The result is `undefined` when the value is omitted or empty. `path` is the location of the value in a problem. */
export function parseEventCursor(value: string | null, name = 'after', path = name): number | undefined {
  if (value === null || value === '') return undefined;
  const cursor = digitsOnly(value);
  if (cursor === null) throw new ProblemError('bad_request', `${name} must be a non-negative integer`, { path });
  return cursor;
}
