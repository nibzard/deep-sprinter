import type { Id } from '../research/runs/index';
import type { TokenUsage } from './usage';

// The rule of the store for a text (spec.md §8.1): each U+0000 and each lone surrogate becomes U+FFFD. This module
// loads no other module, so `storableText` of the evidence domain has one copy here.
const NUL = String.fromCharCode(0);
const REPLACEMENT = String.fromCharCode(0xfffd);
const storableText = (text: string): string => (text.includes(NUL) || !text.isWellFormed() ? text.split(NUL).join(REPLACEMENT).toWellFormed() : text);

/**
 * Stable reasons for which an adapter call gave no usable result.
 * An adapter throws no other error for a failed call, so a caller can branch on `code`.
 */
export type ProviderErrorCode =
  // The request to the adapter is malformed. The adapter sent nothing.
  | 'invalid_input'
  // The call context is incomplete. The adapter sent nothing.
  | 'invalid_context'
  // The cancellation signal of the call fired.
  | 'cancelled'
  // The deadline of the call ended before the provider answered.
  | 'timeout'
  // The answer of the provider is not usable. For example: it is not valid JSON, it fails its schema, it is
  // truncated, or it has a source link that the contract does not permit.
  | 'invalid_response'
  // The attempt ledger did not record the call or its outcome.
  | 'ledger_unavailable'
  // The adapter raised an error that it did not classify.
  | 'adapter_error'
  // The provider answered 400 or another 4xx status that names a defect of the request or of the account. spec.md §7.2:
  // a malformed request gets no retry.
  | 'provider_rejected'
  // The provider answered 401 or 403. spec.md §7.2: an authentication failure gets no retry.
  | 'authentication_failed'
  // The provider answered 429.
  | 'rate_limited'
  // The provider answered 5xx, or the adapter could not connect to it.
  | 'provider_unavailable';

// spec.md §7.2: a 429 answer, a 5xx answer, a connection that failed and a timeout get a bounded retry when time and
// budget permit. The scheduler decides; an adapter never retries.
const RETRYABLE_CODES: ReadonlySet<ProviderErrorCode> = new Set<ProviderErrorCode>([
  'timeout',
  'rate_limited',
  'provider_unavailable',
]);

// A code that can occur on one side of the request only has its value of `sent` here. The caller of the ledger sets
// `sent` for `cancelled`, `timeout` and `ledger_unavailable`, because each can occur on both sides.
const SENT_BY_DEFAULT: Readonly<Record<ProviderErrorCode, boolean>> = {
  invalid_input: false,
  invalid_context: false,
  cancelled: true,
  timeout: true,
  invalid_response: true,
  ledger_unavailable: false,
  adapter_error: true,
  provider_rejected: true,
  authentication_failed: true,
  rate_limited: true,
  provider_unavailable: true,
};

/** The part of an error that a ledger record keeps. It has only JSON data, so a record can be stored. */
export interface ProviderErrorInfo {
  readonly code: ProviderErrorCode;
  readonly message: string;
  /** `true` when the request reached the provider. The provider may have charged for it. */
  readonly sent: boolean;
  readonly retryable: boolean;
  readonly detail?: string;
}

/** The adapter and the operation that an error is about. */
export interface ProviderCallSite {
  provider: string;
  operation: string;
}

export interface ProviderErrorOptions extends ProviderCallSite {
  message: string;
  /** The member of the request or of the answer that the error is about, for example `request.query`. */
  detail?: string;
  /** `false` when the request did not reach the provider. Without it, the value comes from the code. */
  sent?: boolean;
  /** The attempt that the ledger started for the call. The caller of the ledger sets it. */
  attemptId?: Id;
  /** Tokens and charge that the provider reported before the call failed, for example for a truncated answer. */
  usage?: Readonly<TokenUsage>;
  reportedCostMicroUsd?: number;
  estimatedCostMicroUsd?: number;
  /** The delay in milliseconds that the provider stated for the next call. A scheduler reads it. No adapter waits. */
  retryAfterMs?: number;
  cause?: unknown;
}

/** The typed error of a provider call. Every adapter throws this error and no other error for a failed call. */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  /** The adapter that made the call, for example `fixture`, `local_corpus` or `cerebras`. */
  readonly provider: string;
  /** The operation of the adapter, for example `search` or `plan`. */
  readonly operation: string;
  readonly detail?: string;
  /** `true` when the request reached the provider. The provider may have charged for it. */
  readonly sent: boolean;
  readonly attemptId?: Id;
  readonly usage?: Readonly<TokenUsage>;
  readonly reportedCostMicroUsd?: number;
  readonly estimatedCostMicroUsd?: number;
  /** The delay that the provider stated for the next call, in milliseconds, when it stated one. */
  readonly retryAfterMs?: number;

  constructor(code: ProviderErrorCode, options: ProviderErrorOptions) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    this.provider = options.provider;
    this.operation = options.operation;
    this.detail = options.detail;
    this.sent = options.sent ?? SENT_BY_DEFAULT[code];
    this.attemptId = options.attemptId;
    this.usage = options.usage;
    this.reportedCostMicroUsd = options.reportedCostMicroUsd;
    this.estimatedCostMicroUsd = options.estimatedCostMicroUsd;
    this.retryAfterMs = options.retryAfterMs;
  }

  /** `true` when the scheduler can try the call again in its budget. */
  get retryable(): boolean {
    return RETRYABLE_CODES.has(this.code);
  }

  /** `true` when the budget of the run refused the call before it left the process. The ledger of the attempts wraps that refusal. */
  get budgetRefused(): boolean {
    return this.code === 'ledger_unavailable' && this.cause instanceof ProviderError && this.cause.detail === 'run_budget';
  }

  /** A copy of the error that names the attempt of the call. */
  withAttempt(attemptId: Id): ProviderError {
    return new ProviderError(this.code, {
      provider: this.provider,
      operation: this.operation,
      message: this.message,
      detail: this.detail,
      sent: this.sent,
      attemptId,
      usage: this.usage,
      reportedCostMicroUsd: this.reportedCostMicroUsd,
      estimatedCostMicroUsd: this.estimatedCostMicroUsd,
      retryAfterMs: this.retryAfterMs,
      cause: this.cause,
    });
  }

  toInfo(): ProviderErrorInfo {
    return {
      code: this.code,
      message: this.message,
      sent: this.sent,
      retryable: this.retryable,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    };
  }
}

/**
 * The error of a call as a `ProviderError`. An error that the adapter did not classify is an `adapter_error`.
 *
 * The message quotes the message of the error, and that message can hold U+0000 or a lone surrogate: Bun 1.4.4 quotes
 * the character in "Unrecognized token" of `JSON.parse`. The ledger of the attempts keeps the error in the store, and
 * the store keeps no such text (spec.md §8.1), so each character becomes U+FFFD here.
 */
export function toProviderError(error: unknown, site: ProviderCallSite): ProviderError {
  if (error instanceof ProviderError) return error;
  const text = error instanceof Error ? error.message : String(error);
  return new ProviderError('adapter_error', {
    ...site,
    message: `The adapter raised an error that it did not classify: ${storableText(text)}`,
    cause: error,
  });
}
