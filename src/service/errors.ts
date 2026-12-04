import type { AdmissionError, AdmissionErrorCode, RunRuleErrorCode } from '../research/runs/index';
import type { EvidenceError, EvidenceErrorCode } from '../research/evidence/index';
import type { StoreErrorCode } from './ports';
import { ContractValidationError, type ContractIssue } from './validation/errors';

/**
 * The reasons for which a use case refuses its work. The reasons of the run domain and of the evidence domain keep
 * their name, so that an adapter can select its answer with one code (spec.md §9).
 */
export type ServiceErrorCode =
  // The reasons of the admission of a run (`AdmissionErrorCode`).
  | AdmissionErrorCode
  // The reasons of the rules of the lifecycle (`RunRuleErrorCode`). `terminal_immutable` gives an idempotent result.
  | Exclude<RunRuleErrorCode, 'terminal_immutable'>
  // The reasons of the evidence domain (`EvidenceErrorCode`).
  | EvidenceErrorCode
  // The report domain gives no draft or no artifact. `path` has the code of the report domain, for example `no_evidence`.
  | 'report_refused'
  // The run has a terminal status. A late event or a late batch would change the run, so the service refuses it.
  | 'run_terminal'
  // The owner sent the idempotency key before with another request.
  | 'idempotency_conflict'
  // The run does not exist, or it belongs to another owner.
  | 'not_found'
  // A record with the same key exists, or the record changed after the service read it.
  | 'conflict'
  // A value is above a limit in size that the store accepts.
  | 'too_large'
  // The owner reached an active-run or rate limit.
  | 'too_many_requests'
  // The store did not answer. A new attempt can succeed.
  | 'unavailable'
  // A value that the service built or read failed the validation of its contract schema. The service or the stored data has a defect.
  | 'internal_error';

/** The error of a use case. `code` is stable, so that an adapter can select its answer. */
export class ServiceError extends Error {
  readonly code: ServiceErrorCode;
  /** Location of the rejected value, for example `harness.maxCostUsd`. Empty when the error is not about one value. */
  readonly path: string;
  /** The least value that admission accepts. Only `limits_below_minimum` has it. */
  readonly minimum?: number;
  /** The problems that a contract schema found in the input. Only `invalid_request` from a schema has them. */
  readonly issues?: readonly ContractIssue[];

  constructor(
    code: ServiceErrorCode,
    message: string,
    options: { path?: string; minimum?: number; issues?: readonly ContractIssue[]; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ServiceError';
    this.code = code;
    this.path = options.path ?? '';
    if (options.minimum !== undefined) this.minimum = options.minimum;
    if (options.issues !== undefined) this.issues = options.issues;
  }
}

/** What the service does when a rule of the lifecycle stops a change: it refuses, or it gives an idempotent result. */
export type RunRuleOutcome = ServiceErrorCode | 'idempotent';

/** Each reason of the admission as one typed error of the service. The `path` and the `minimum` stay on the error. */
export const ADMISSION_ERRORS: Readonly<Record<AdmissionErrorCode, ServiceErrorCode>> = Object.freeze({
  invalid_request: 'invalid_request',
  request_too_large: 'request_too_large',
  unknown_mode: 'unknown_mode',
  writer_mode_unavailable: 'writer_mode_unavailable',
  limits_below_minimum: 'limits_below_minimum',
  run_not_terminal: 'run_not_terminal',
});

/**
 * Each rule of the lifecycle as one typed error of the service, or as an idempotent result.
 * - A terminal run does not change, so the caller gets the run in its terminal state.
 * - The stop reason of a run is written once. A signal that arrives later changes nothing, so the caller gets the run.
 */
export const RUN_RULE_OUTCOMES: Readonly<Record<RunRuleErrorCode, RunRuleOutcome>> = Object.freeze({
  illegal_transition: 'illegal_transition',
  terminal_immutable: 'idempotent',
  stop_reason_required: 'stop_reason_required',
  stop_reason_set: 'idempotent',
  invalid_stop_reason: 'invalid_stop_reason',
});

/** Each reason of the evidence domain as one typed error of the service. The `path` stays on the error. */
export const EVIDENCE_ERRORS: Readonly<Record<EvidenceErrorCode, ServiceErrorCode>> = Object.freeze({
  invalid_ledger: 'invalid_ledger',
  invalid_plan: 'invalid_plan',
  invalid_batch: 'invalid_batch',
  dossier_frozen: 'dossier_frozen',
  invalid_freeze: 'invalid_freeze',
});

/**
 * Each reason of the store as one typed error of the service. `invalid` is a defect: the service validates each value
 * before the store receives it.
 */
export const STORE_ERRORS: Readonly<Record<StoreErrorCode, ServiceErrorCode>> = Object.freeze({
  not_found: 'not_found',
  conflict: 'conflict',
  too_large: 'too_large',
  invalid: 'internal_error',
  unavailable: 'unavailable',
});

/** The `path` of the refusal for a delivery of the synthesis that comes late: it starts no draft. */
export const LATE_DELIVERY = 'late_delivery';

/**
 * The `path` of the refusal for a delivery of the synthesis that a newer delivery superseded: it publishes no chunk
 * and it stores nothing.
 */
export const SUPERSEDED_DRAFT = 'draft_superseded';

/** The typed error of the service for a rejection of the admission. */
export function admissionRefusal(error: AdmissionError): ServiceError {
  return new ServiceError(ADMISSION_ERRORS[error.code], error.message, {
    path: error.path,
    minimum: error.minimum,
  });
}

/** The typed error of the service for a rejection of the evidence domain. */
export function evidenceRefusal(error: EvidenceError): ServiceError {
  return new ServiceError(EVIDENCE_ERRORS[error.code], error.message, { path: error.path });
}

/** The typed error for a run that the caller does not own, or that does not exist. */
export function runNotFound(runId: string): ServiceError {
  return new ServiceError('not_found', `Run "${runId}" does not exist, or it belongs to another owner.`);
}

function storeCodeOf(error: unknown): StoreErrorCode | null {
  if (!(error instanceof Error)) return null;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && Object.hasOwn(STORE_ERRORS, code) ? (code as StoreErrorCode) : null;
}

/**
 * Gives each error the typed form of the service. An adapter of the store refuses with an error that has a code of
 * `StoreErrorCode`. A contract schema that refuses a value of the service names a defect, and not a bad request.
 * An error of another kind returns as it is.
 */
export function serviceErrorOf(error: unknown): unknown {
  if (error instanceof ServiceError) return error;
  if (error instanceof ContractValidationError) {
    return new ServiceError('internal_error', `A value failed the validation of its contract: ${error.message}`, {
      issues: error.issues,
      cause: error,
    });
  }
  if (storeCodeOf(error) === null) return error;
  const { code, message } = error as { code: StoreErrorCode; message: string };
  return new ServiceError(STORE_ERRORS[code], message, { cause: error });
}
