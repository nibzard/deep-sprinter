import { CONTRACT_LIMITS } from '../../service/validation/limits';
import {
  isTerminalStatus,
  mapDepthToResearchMode,
  mapResearchModeToDepth,
  type EffectiveLimits,
  type Id,
  type ISODateTime,
  type ModelSelection,
  type OptimizeFor,
  type ReportWriterMode,
  type RequestedLimits,
  type ResearchMode,
  type ResearchRun,
  type RunConfiguration,
  type RunLimits,
  type RunRequest,
  type RunRequestInput,
} from './types';
import { minimumLimits, resolvePreset, type ModePreset, type RunPolicy } from './presets';

export type AdmissionErrorCode =
  // A field is missing, has the wrong type or has a value outside its set.
  | 'invalid_request'
  // The topic is longer than the contract permits.
  | 'request_too_large'
  // `depth` or `harness.type` is not a mode that this service runs.
  | 'unknown_mode'
  // `reportWriterMode` is a mode that this deployment does not offer.
  | 'writer_mode_unavailable'
  // A limit cannot cover the minimum work and the finalization reserve.
  | 'limits_below_minimum'
  // A retry needs a terminal run.
  | 'run_not_terminal';

export interface AdmissionError {
  /** Stable reason code. */
  code: AdmissionErrorCode;
  /** Location of the rejected value, for example `harness.maxCostUsd`. Empty for the whole request. */
  path: string;
  message: string;
  /** The least value that admission accepts. Only `limits_below_minimum` has it. */
  minimum?: number;
}

export type AdmissionResult = { success: true; run: ResearchRun } | { success: false; error: AdmissionError };

/** The identifier and the creation time of a new run. The caller supplies them, so that admission stays pure. */
export interface NewRunIdentity {
  id: Id;
  createdAt: ISODateTime;
}

// Whitespace, control and format characters do not show. The contract schemas use the same rule for required text.
const BLANK_TEXT = /^[\p{C}\p{Z}]*$/u;
const HARNESS_TYPE = 'massively_parallel';
const OPTIMIZE_FOR_VALUES: readonly OptimizeFor[] = ['latency', 'balanced', 'quality'];
const WRITER_MODE_VALUES: readonly ReportWriterMode[] = ['default', 'sota'];
const TUNING_FIELDS: readonly (keyof RunLimits)[] = [
  'maxBranches',
  'maxSearchRequests',
  'researchDeadlineMs',
  'maxCostUsd',
  'maxWallClockMs',
];

function rejection(code: AdmissionErrorCode, path: string, message: string, minimum?: number): AdmissionResult {
  return { success: false, error: minimum === undefined ? { code, path, message } : { code, path, message, minimum } };
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || BLANK_TEXT.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value);
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isPositiveNumber(value) && Number.isSafeInteger(value);
}

// Limits compare in micro-dollars, so that a limit that is equal to the least accepted value passes.
function microUsd(usd: number): number {
  return Math.round(usd * 1_000_000);
}

/** The provider and model that write the report in `mode`, or `null` when the deployment does not offer the mode. */
export function resolveWriter(policy: RunPolicy, mode: ReportWriterMode): ModelSelection | null {
  if (!policy.writerModes.includes(mode)) return null;
  return mode === 'sota' ? policy.frontier : policy.research;
}

/** The report writer modes that a create request can select. */
export function offeredWriterModes(policy: RunPolicy): ReportWriterMode[] {
  return WRITER_MODE_VALUES.filter((mode) => resolveWriter(policy, mode) !== null);
}

function copyModel(source: ModelSelection): ModelSelection {
  const { provider, model, version } = source;
  return Object.freeze(version === undefined ? { provider, model } : { provider, model, version });
}

function requestInputOf(request: RunRequest): RunRequestInput {
  return {
    topic: request.topic,
    depth: mapResearchModeToDepth(request.mode),
    optimizeFor: request.optimizeFor,
    harness: { type: HARNESS_TYPE, reportWriterMode: request.reportWriterMode, ...request.limits },
  };
}

function admit(
  ownerId: string,
  input: RunRequestInput,
  policy: RunPolicy,
  identity: NewRunIdentity,
  retryOfRunId?: Id,
): AdmissionResult {
  if (isBlank(ownerId)) return rejection('invalid_request', 'ownerId', 'The request needs an owner.');
  if (!isRecord(input)) return rejection('invalid_request', '', 'The request must be an object.');

  const topic = isBlank(input.topic) ? '' : input.topic.trim();
  if (topic === '') return rejection('invalid_request', 'topic', 'topic must be text with at least one visible character.');
  const topicChars = [...topic].length;
  if (topicChars > CONTRACT_LIMITS.topicChars) {
    return rejection(
      'request_too_large',
      'topic',
      `topic has ${topicChars} characters. At most ${CONTRACT_LIMITS.topicChars} are accepted.`,
    );
  }

  const mode = input.depth === 'quick' || input.depth === 'deep' ? mapDepthToResearchMode(input.depth) : undefined;
  if (mode === undefined) return rejection('unknown_mode', 'depth', 'depth must be quick or deep.');

  const optimizeFor = input.optimizeFor === undefined ? 'balanced' : oneOf(OPTIMIZE_FOR_VALUES, input.optimizeFor);
  if (optimizeFor === undefined) {
    return rejection('invalid_request', 'optimizeFor', 'optimizeFor must be latency, balanced or quality.');
  }

  if (!isRecord(input.harness)) return rejection('invalid_request', 'harness', 'harness must be an object.');
  const harness = input.harness;
  if (harness.type !== HARNESS_TYPE) {
    return rejection('unknown_mode', 'harness.type', `This deployment runs the ${HARNESS_TYPE} harness only.`);
  }

  const writerMode =
    harness.reportWriterMode === undefined ? 'default' : oneOf(WRITER_MODE_VALUES, harness.reportWriterMode);
  if (writerMode === undefined) {
    return rejection('invalid_request', 'harness.reportWriterMode', 'harness.reportWriterMode must be default or sota.');
  }

  const requested: RequestedLimits = {};
  for (const field of TUNING_FIELDS) {
    const value = harness[field];
    if (value === undefined) continue;
    const expectsInteger = field !== 'maxCostUsd';
    if (expectsInteger ? !isPositiveInteger(value) : !isPositiveNumber(value)) {
      return rejection(
        'invalid_request',
        `harness.${field}`,
        `harness.${field} must be a positive ${expectsInteger ? 'integer' : 'number'}.`,
      );
    }
    requested[field] = value;
  }

  const writer = resolveWriter(policy, writerMode);
  if (writer === null) {
    return rejection(
      'writer_mode_unavailable',
      'harness.reportWriterMode',
      `reportWriterMode "${writerMode}" is not available in this deployment. Available modes: ${offeredWriterModes(policy).join(', ')}.`,
    );
  }

  const preset: ModePreset = resolvePreset(policy, mode);
  const minimum = minimumLimits(preset, writerMode, writer);

  const maxCostUsd = Math.min(preset.maxCostUsd, requested.maxCostUsd ?? Infinity);
  if (microUsd(maxCostUsd) < microUsd(minimum.maxCostUsd)) {
    return rejection(
      'limits_below_minimum',
      'harness.maxCostUsd',
      `The cost limit ${maxCostUsd} USD cannot cover the minimum work and the finalization reserve. At least ${minimum.maxCostUsd} USD is needed.`,
      minimum.maxCostUsd,
    );
  }

  const maxWallClockMs = Math.min(preset.maxWallClockMs, requested.maxWallClockMs ?? Infinity);
  if (maxWallClockMs < minimum.maxWallClockMs) {
    return rejection(
      'limits_below_minimum',
      'harness.maxWallClockMs',
      `The wall-clock limit ${maxWallClockMs} ms cannot cover the minimum work and the finalization reserve. At least ${minimum.maxWallClockMs} ms is needed.`,
      minimum.maxWallClockMs,
    );
  }

  // The research deadline leaves the reserve for synthesis and verification inside the wall clock.
  const researchDeadlineMs = Math.min(
    preset.evidenceDeadlineMs,
    requested.researchDeadlineMs ?? Infinity,
    maxWallClockMs - preset.tuning.synthesisVerificationMs,
  );
  if (researchDeadlineMs < preset.minimumResearchMs) {
    return rejection(
      'limits_below_minimum',
      'harness.researchDeadlineMs',
      `The research deadline ${researchDeadlineMs} ms cannot cover the minimum research work. At least ${preset.minimumResearchMs} ms is needed.`,
      preset.minimumResearchMs,
    );
  }

  const limits: EffectiveLimits = Object.freeze({
    maxBranches: Math.min(preset.maxBranches, requested.maxBranches ?? Infinity),
    maxSearchRequests: Math.min(preset.maxSearchRequests, requested.maxSearchRequests ?? Infinity),
    researchDeadlineMs,
    maxCostUsd,
    maxWallClockMs,
    maxSearchRoundsPerBranch: preset.maxSearchRoundsPerBranch,
  });

  const { providerId, modelId, version, thresholds } = policy.calibration;
  const configuration: RunConfiguration = Object.freeze({
    research: copyModel(policy.research),
    writer: Object.freeze({ mode: writerMode, ...copyModel(writer) }),
    limits,
    calibration: Object.freeze({ providerId, modelId, version, thresholds: Object.freeze({ ...thresholds }) }),
    tuning: Object.freeze({ ...preset.tuning }),
  });
  const request: RunRequest = Object.freeze({
    topic,
    mode,
    optimizeFor,
    reportWriterMode: writerMode,
    limits: Object.freeze({ ...requested }),
  });

  const run: ResearchRun = {
    id: identity.id,
    ownerId,
    status: 'queued',
    createdAt: identity.createdAt,
    request,
    configuration,
    finalizeRequested: false,
    ...(retryOfRunId === undefined ? {} : { retryOfRunId }),
  };
  return { success: true, run };
}

/**
 * Checks a create request and makes the queued run (spec.md §4.2).
 * The result has the run with its sealed configuration, or the reason for the rejection.
 */
export function admitRun(
  ownerId: string,
  input: RunRequestInput,
  policy: RunPolicy,
  identity: NewRunIdentity,
): AdmissionResult {
  return admit(ownerId, input, policy, identity);
}

/**
 * Starts a new run for a terminal run (spec.md §4.1): a new identifier, the same owner and the same request.
 * Admission checks the request again, and the earlier run does not change.
 */
export function retryRun(previous: ResearchRun, policy: RunPolicy, identity: NewRunIdentity): AdmissionResult {
  if (!isTerminalStatus(previous.status)) {
    return rejection(
      'run_not_terminal',
      '',
      `Only a terminal run can start a new run. Run ${previous.id} has the status ${previous.status}.`,
    );
  }
  return admit(previous.ownerId, requestInputOf(previous.request), policy, identity, previous.id);
}
