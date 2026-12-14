import { createHash } from 'node:crypto';
import { storableText } from '../research/evidence/index';
import type { Id } from '../research/runs/index';
import type { ProviderErrorInfo } from './errors';
import { isCount, type Charge, type ReservationAmounts, type TokenUsage } from './usage';

/** The operation of an adapter that made an attempt. `synthesize` is the call of a report writer (spec.md §7.1: `research.synthesize`). */
export type ProviderOperation =
  | 'search'
  | 'extract'
  | 'plan'
  | 'extract_claims'
  | 'analyze'
  | 'classify'
  | 'judge'
  | 'score'
  | 'synthesize';

/**
 * One call of an adapter to a provider, as the `provider_attempts` table of spec.md §8.1 stores it.
 * The ledger writes the attempt with its reservation before the adapter sends the request. It adds the outcome and
 * the usage after the call.
 */
export interface ProviderAttempt {
  readonly id: Id;
  readonly runId: Id;
  readonly taskId: Id;
  readonly traceId: Id;
  /** The budget reservation of the call. It is the `reservationId` of the `CallContext`. */
  readonly reservationId: Id;
  /** The adapter that made the call, for example `fixture`, `local_corpus` or `cerebras`. */
  readonly provider: string;
  /** The model that answered, when the provider has more than one. */
  readonly model?: string;
  readonly operation: ProviderOperation;
  /** UTC milliseconds at which the ledger recorded the attempt. */
  readonly startedAtMs: number;
  /** The deadline of the stage of the call. */
  readonly deadlineMs: number;
  /** The time limit that the call received: the remaining stage budget or the limit of the adapter, the smaller one. */
  readonly timeoutMs: number;
  readonly reservation: Readonly<ReservationAmounts>;
  /** `pending`: the attempt has no outcome. The reservation of a pending attempt is still in the budget. */
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly endedAtMs?: number;
  readonly durationMs?: number;
  /** Tokens that the provider reported. */
  readonly usage?: Readonly<TokenUsage>;
  /** The charge. An attempt that is no longer pending always has one. */
  readonly charge?: Readonly<Charge>;
  /** Why a failed attempt failed. */
  readonly error?: Readonly<ProviderErrorInfo>;
}

export interface AttemptStart {
  readonly runId: Id;
  readonly taskId: Id;
  readonly traceId: Id;
  readonly reservationId: Id;
  readonly provider: string;
  readonly model?: string;
  readonly operation: ProviderOperation;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly timeoutMs: number;
  readonly reservation: Readonly<ReservationAmounts>;
}

export type AttemptOutcome =
  | {
      readonly status: 'succeeded';
      readonly endedAtMs: number;
      readonly usage?: Readonly<TokenUsage>;
      readonly charge: Readonly<Charge>;
      /** The request and the answer of the call. The ledger keeps the answer for a call with the same request in the same task. */
      readonly response?: { readonly request: unknown; readonly value: unknown };
    }
  | {
      readonly status: 'failed';
      readonly endedAtMs: number;
      readonly error: Readonly<ProviderErrorInfo>;
      readonly usage?: Readonly<TokenUsage>;
      readonly charge: Readonly<Charge>;
    };

/** What names one logical call of an adapter: the adapter, its operation and its request. */
export interface ResponseRequest {
  readonly provider: string;
  readonly operation: ProviderOperation;
  /** The request of the call, when the adapter states it. A call with another request is another logical call. */
  readonly request?: unknown;
}

/**
 * The answer of a logical call that the ledger keeps. `value` is the `value` of the answer of the adapter, as JSON.
 * `answeredAtMs` is the time at which the attempt that made the answer ended.
 */
export interface StoredResponse<T = unknown> {
  readonly attemptId: Id;
  readonly answeredAtMs: number;
  readonly value: T;
}

/**
 * `value` as the text of JSON. Each object is a plain object with its members in the order of their names, and each
 * text that a store cannot keep is the text that it keeps. The result is `undefined` when `value` is not a value of
 * JSON, for example an object of a class.
 */
export function storableJson(value: unknown): string | undefined {
  const copy = (item: unknown): unknown => {
    if (typeof item === 'string') return storableText(item);
    if (item === null || typeof item !== 'object') return item;
    if (Array.isArray(item)) return item.map(copy);
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError('The value has an object that is not a plain object.');
    const record = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((name) => [name, copy(record[name])]));
  };
  try {
    return JSON.stringify(copy(value));
  } catch {
    return undefined;
  }
}

/**
 * The key of one logical call in a task: the SHA-256 of the adapter, of its operation and of its request. A repeated
 * delivery of the task gives the same key for the same call. The result is `undefined` when the request is not a
 * value of JSON. That call has no key, and the ledger keeps no response of it.
 */
export function responseKeyOf(call: ResponseRequest): string | undefined {
  const request = storableJson(call.request);
  return request === undefined
    ? undefined
    : createHash('sha256').update(`${call.provider}\n${call.operation}\n${request}`, 'utf8').digest('hex');
}

/**
 * The provider-attempt ledger. An adapter calls `startAttempt` before it sends a request and `finishAttempt` after
 * the call. The ledger does not schedule, admit or retry a call.
 */
export interface ProviderAttemptLedger {
  /** Records the attempt and its reservation. It resolves when the record is durable. */
  startAttempt(input: AttemptStart): Promise<ProviderAttempt>;
  /**
   * Records the outcome and the usage of an attempt that is pending. With `response`, the ledger keeps the answer
   * in the same transaction: a call with the same request in the same task gets that answer. The first answer wins.
   */
  finishAttempt(id: Id, outcome: AttemptOutcome): Promise<ProviderAttempt>;
  getAttempt(id: Id): Promise<ProviderAttempt | null>;
  /** The attempts of one run, in the order in which they started. */
  listAttempts(runId: Id): Promise<ProviderAttempt[]>;
  /** The usage of one run. */
  summarize(runId: Id): Promise<UsageSummary>;
  /** The answer that the ledger kept for one logical call of a task, or `null`. */
  findResponse?<T>(request: ResponseRequest & { readonly runId: Id; readonly taskId: Id }): Promise<StoredResponse<T> | null>;
  /**
   * Ends the reservation of the budget of a call that made no attempt, because the ledger answered it from a stored
   * response. A rejection changes no result of the call.
   */
  releaseReservation?(runId: Id, reservationId: Id): Promise<void>;
};

/**
 * Usage of a group of attempts. The four cost members are kept apart on purpose: spec.md §12.1 asks for reported
 * charges, estimates and outstanding reservations, and §8.1 for the billing uncertainty of each attempt.
 */
export interface UsageTotals {
  readonly attempts: number;
  /** Attempts that started and have no outcome. Their reservation is still in the budget. */
  readonly pending: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  /** Sum of the reservations of all attempts, also of the attempts that are no longer pending. */
  readonly reservedMicroUsd: number;
  /** Charges that the providers stated. */
  readonly reportedCostMicroUsd: number;
  /** Charges that an adapter computed, because the provider stated none. */
  readonly estimatedCostMicroUsd: number;
  /** Reservations of calls that reached a provider and whose charge is unknown. */
  readonly uncertainCostMicroUsd: number;
  /** Reservations of the attempts that are pending. It is not a charge. */
  readonly pendingReservationMicroUsd: number;
  /** Part of a reported or an estimated charge that is above the reservation of the same attempt. */
  readonly excessMicroUsd: number;
}

export interface ProviderUsageBreakdown extends UsageTotals {
  readonly provider: string;
  readonly model?: string;
}

export interface OperationUsageBreakdown extends UsageTotals {
  readonly provider: string;
  readonly operation: ProviderOperation;
  readonly model?: string;
}

export interface UsageSummary extends UsageTotals {
  /** One entry for each provider and model, in the order of the first attempt. */
  readonly byProvider: readonly ProviderUsageBreakdown[];
  /** One entry for each provider, operation and model, in the order of the first attempt. */
  readonly byOperation: readonly OperationUsageBreakdown[];
}

/** Sums the attempts. A pending attempt adds to no charge and no token count. */
export function usageTotalsOf(attempts: readonly ProviderAttempt[]): UsageTotals {
  const totals = {
    attempts: 0,
    pending: 0,
    succeeded: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    reservedMicroUsd: 0,
    reportedCostMicroUsd: 0,
    estimatedCostMicroUsd: 0,
    uncertainCostMicroUsd: 0,
    pendingReservationMicroUsd: 0,
    excessMicroUsd: 0,
  };
  for (const attempt of attempts) {
    const reserved = attempt.reservation.costMicroUsd;
    totals.attempts += 1;
    totals.reservedMicroUsd += reserved;
    if (attempt.status === 'pending') {
      totals.pending += 1;
      totals.pendingReservationMicroUsd += reserved;
      continue;
    }
    totals[attempt.status] += 1;
    totals.inputTokens += attempt.usage?.inputTokens ?? 0;
    totals.outputTokens += attempt.usage?.outputTokens ?? 0;
    totals.cacheReadTokens += attempt.usage?.cacheReadTokens ?? 0;
    const charge = attempt.charge;
    if (charge === undefined) continue;
    if (charge.kind === 'reported') totals.reportedCostMicroUsd += charge.costMicroUsd;
    else if (charge.kind === 'estimated') totals.estimatedCostMicroUsd += charge.costMicroUsd;
    else if (charge.kind === 'uncertain') totals.uncertainCostMicroUsd += charge.costMicroUsd;
    if (charge.kind === 'reported' || charge.kind === 'estimated') {
      // A charge above the reservation stays in the total, so that the total shows the full cost (spec.md §7.2).
      totals.excessMicroUsd += Math.max(0, charge.costMicroUsd - reserved);
    }
  }
  return totals;
}

/** Sums the attempts of a run, as a whole, for each provider and model, and for each operation. */
export function usageSummaryOf(attempts: readonly ProviderAttempt[]): UsageSummary {
  const groups = new Map<string, { provider: string; model?: string; attempts: ProviderAttempt[] }>();
  const opGroups = new Map<string, { provider: string; operation: ProviderOperation; model?: string; attempts: ProviderAttempt[] }>();
  for (const attempt of attempts) {
    const key = attempt.model === undefined ? attempt.provider : `${attempt.provider}\n${attempt.model}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        provider: attempt.provider,
        ...(attempt.model === undefined ? {} : { model: attempt.model }),
        attempts: [attempt],
      });
    } else group.attempts.push(attempt);

    const opKey = attempt.model === undefined ? `${attempt.provider}\n${attempt.operation}` : `${attempt.provider}\n${attempt.operation}\n${attempt.model}`;
    const opGroup = opGroups.get(opKey);
    if (opGroup === undefined) {
      opGroups.set(opKey, {
        provider: attempt.provider,
        operation: attempt.operation,
        ...(attempt.model === undefined ? {} : { model: attempt.model }),
        attempts: [attempt],
      });
    } else opGroup.attempts.push(attempt);
  }
  const byProvider = [...groups.values()].map((group) =>
    Object.freeze({ provider: group.provider, ...('model' in group ? { model: group.model } : {}), ...usageTotalsOf(group.attempts) }),
  );
  const byOperation = [...opGroups.values()].map((group) =>
    Object.freeze({
      provider: group.provider,
      operation: group.operation,
      ...('model' in group ? { model: group.model } : {}),
      ...usageTotalsOf(group.attempts),
    }),
  );
  return Object.freeze({ ...usageTotalsOf(attempts), byProvider: Object.freeze(byProvider), byOperation: Object.freeze(byOperation) });
}

function freezeRecord<T>(value: T): T {
  for (const member of Object.values(value as object)) {
    if (typeof member === 'object' && member !== null) freezeRecord(member);
  }
  return Object.freeze(value) as T;
}

function requireCounts(amounts: object, where: string, members: readonly string[]): void {
  if (Array.isArray(amounts)) throw new TypeError(`${where} must be an object that has counts of zero or more.`);
  for (const member of members) {
    const value = (amounts as Record<string, unknown>)[member];
    if (value !== undefined && !isCount(value)) {
      throw new TypeError(`${where}.${member} must be a count of zero or more, not ${String(value)}.`);
    }
  }
}

const RESERVATION_MEMBERS = ['costMicroUsd', 'requests', 'inputTokens', 'outputTokens'] as const;
const USAGE_MEMBERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens'] as const;

function responseId(runId: Id, taskId: Id, key: string): string {
  return `${runId}\n${taskId}\n${key}`;
}

/** The ledger of one process. Tests, fixture mode and the domain tests use it. A restart loses its records. */
export class InMemoryProviderAttemptLedger implements ProviderAttemptLedger {
  private readonly attempts = new Map<Id, ProviderAttempt>();
  private readonly idsByRun = new Map<Id, Id[]>();
  private readonly responses = new Map<string, StoredResponse>();
  private sequence = 0;

  async startAttempt(input: AttemptStart): Promise<ProviderAttempt> {
    requireCounts(input.reservation as object, 'reservation', RESERVATION_MEMBERS);
    this.sequence += 1;
    const { reservation, model, ...rest } = input;
    const attempt: ProviderAttempt = freezeRecord({
      id: `att_${this.sequence}`,
      ...rest,
      ...(model === undefined ? {} : { model }),
      reservation: { ...reservation },
      status: 'pending',
    });
    this.attempts.set(attempt.id, attempt);
    const ids = this.idsByRun.get(attempt.runId);
    if (ids === undefined) this.idsByRun.set(attempt.runId, [attempt.id]);
    else ids.push(attempt.id);
    return attempt;
  }

  async finishAttempt(id: Id, outcome: AttemptOutcome): Promise<ProviderAttempt> {
    const attempt = this.attempts.get(id);
    if (attempt === undefined) throw new Error(`No provider attempt has the id "${id}".`);
    if (attempt.status !== 'pending') {
      throw new Error(`Provider attempt "${id}" is already ${attempt.status}. An attempt settles once.`);
    }
    if (outcome.usage !== undefined) requireCounts(outcome.usage as object, 'usage', USAGE_MEMBERS);
    if (!isCount(outcome.charge.costMicroUsd)) {
      throw new TypeError(`charge.costMicroUsd must be a count of zero or more, not ${String(outcome.charge.costMicroUsd)}.`);
    }
    const settled: ProviderAttempt = freezeRecord({
      ...attempt,
      ...(outcome.usage === undefined ? {} : { usage: { ...outcome.usage } }),
      ...('error' in outcome ? { error: { ...outcome.error } } : {}),
      charge: { ...outcome.charge },
      status: outcome.status,
      endedAtMs: outcome.endedAtMs,
      durationMs: Math.max(0, outcome.endedAtMs - attempt.startedAtMs),
    });
    this.attempts.set(id, settled);
    if (outcome.status === 'succeeded' && outcome.response !== undefined) this.keepResponse(settled, outcome.endedAtMs, outcome.response);
    return settled;
  }

  /** Keeps the answer as JSON, as a store keeps it. The first answer of a request in a task is the one that stays. */
  private keepResponse(attempt: ProviderAttempt, answeredAtMs: number, response: { readonly request: unknown; readonly value: unknown }): void {
    const key = responseKeyOf({ provider: attempt.provider, operation: attempt.operation, request: response.request });
    const answer = key === undefined ? undefined : storableJson(response.value);
    if (key === undefined || answer === undefined) return;
    const id = responseId(attempt.runId, attempt.taskId, key);
    if (!this.responses.has(id)) {
      this.responses.set(id, freezeRecord({ attemptId: attempt.id, answeredAtMs, value: JSON.parse(answer) }));
    }
  }

  async findResponse<T>(request: ResponseRequest & { readonly runId: Id; readonly taskId: Id }): Promise<StoredResponse<T> | null> {
    const key = responseKeyOf(request);
    const stored = key === undefined ? undefined : this.responses.get(responseId(request.runId, request.taskId, key));
    return (stored as StoredResponse<T> | undefined) ?? null;
  }

  async getAttempt(id: Id): Promise<ProviderAttempt | null> {
    return this.attempts.get(id) ?? null;
  }

  async listAttempts(runId: Id): Promise<ProviderAttempt[]> {
    return (this.idsByRun.get(runId) ?? []).map((id) => this.attempts.get(id) as ProviderAttempt);
  }

  async summarize(runId: Id): Promise<UsageSummary> {
    return usageSummaryOf(await this.listAttempts(runId));
  }
}
