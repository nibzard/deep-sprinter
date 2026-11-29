import { safeParseContract } from '../service/validation/errors';
import { IdSchema } from '../service/validation/primitives';
import type { CallContext } from './index';
import { ProviderError } from './errors';

/** The members of a `CallContext` that make a call. `signal` is not one of them: it ends a call. */
export const CALL_CONTEXT_IDENTIFIERS = ['runId', 'taskId', 'traceId', 'reservationId'] as const;

interface ErrorSite {
  provider: string;
  operation: string;
}

const DEFAULT_SITE: ErrorSite = { provider: 'unknown', operation: 'unknown' };

function invalidContext(member: string, message: string, site: ErrorSite): ProviderError {
  return new ProviderError('invalid_context', { ...site, detail: member === '' ? 'CallContext' : `CallContext.${member}`, message });
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return value instanceof AbortSignal;
}

/**
 * Checks that `value` has each member of a `CallContext` (spec.md §9) and returns a frozen copy with these members.
 * The copy drops every other member, also a member that a caller adds later.
 */
export function createCallContext(value: CallContext, site: ErrorSite = DEFAULT_SITE): CallContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidContext('', 'A provider call needs a CallContext object.', site);
  }
  const context = value as unknown as Record<string, unknown>;
  const identifiers: Record<string, string> = {};
  for (const member of CALL_CONTEXT_IDENTIFIERS) {
    const result = safeParseContract(IdSchema, context[member]);
    if (!result.success) {
      throw invalidContext(member, `CallContext.${member} must be text with at least one visible character.`, site);
    }
    identifiers[member] = result.data;
  }
  if (typeof context.deadlineMs !== 'number' || !Number.isSafeInteger(context.deadlineMs) || context.deadlineMs <= 0) {
    throw invalidContext('deadlineMs', 'CallContext.deadlineMs must be a positive integer of UTC milliseconds.', site);
  }
  if (!isAbortSignal(context.signal)) {
    throw invalidContext('signal', 'CallContext.signal must be an AbortSignal.', site);
  }
  return Object.freeze({
    runId: identifiers.runId,
    taskId: identifiers.taskId,
    traceId: identifiers.traceId,
    deadlineMs: context.deadlineMs,
    reservationId: identifiers.reservationId,
    signal: context.signal,
  });
}
