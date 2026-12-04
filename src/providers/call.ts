import type { Id } from '../research/runs/index';
import { responseKeyOf, type ProviderAttemptLedger, type ProviderOperation, type StoredResponse } from './attempt-ledger';
import { createCallContext } from './call-context';
import { ProviderError, toProviderError, type ProviderCallSite, type ProviderErrorCode } from './errors';
import type { CallContext } from './index';
import { isCount, settleCharge, type Charge, type ReservationAmounts, type TokenUsage } from './usage';

/** What a provider stated for one call: the tokens that it reported and the charge. */
export interface ProviderStated {
  usage?: Readonly<TokenUsage>;
  /** The charge that the provider stated for the call, in micro-USD. */
  reportedCostMicroUsd?: number;
  /** The charge that the adapter computed from usage and a price list, because the provider stated no charge. */
  estimatedCostMicroUsd?: number;
}

/** What an adapter returns to the ledger for one call: the result and the usage that the provider reported. */
export interface ProviderAnswer<T> extends ProviderStated {
  value: T;
}

/**
 * What names one logical call of an adapter. A repeated delivery of the task of the call gives the same key, when
 * the adapter states the `request` of the call. An adapter sends the key to its provider only when the documentation
 * of that provider names an idempotency key.
 */
export interface ProviderCallIdentity {
  readonly idempotencyKey: string;
}

/** The request of an adapter to its provider. The signal ends when the call is cancelled or too late. */
export type ProviderSend<T> = (signal: AbortSignal, identity?: ProviderCallIdentity) => Promise<ProviderAnswer<T>>;

/**
 * The source of the pieces of one streamed call. It yields each piece of the answer once, as the provider sends it.
 * It returns what the provider stated when its answer ended. It throws a `ProviderError` after the last piece when
 * the answer is not usable.
 */
export type ProviderStreamSource<T> = AsyncGenerator<T, ProviderStated | void, void>;

/** Opens the source of the pieces of one streamed call. The signal ends when the call is cancelled or too late. */
export type ProviderOpen<T> = (signal: AbortSignal, identity?: ProviderCallIdentity) => ProviderStreamSource<T>;

export interface ProviderCallSpec {
  /** The adapter that makes the call, for example `fixture`, `local_corpus` or `cerebras`. */
  provider: string;
  operation: ProviderOperation;
  model?: string;
  /**
   * What the adapter sends to its provider, as JSON. A call with the same `request` in the same task is the same
   * logical call: it gets the key of the first call, and the ledger answers it from the stored response of the first
   * call when that call succeeded. A call without `request` has no key.
   */
  request?: unknown;
  /** What the call reserves. The ledger records it before the adapter sends the request. */
  reservation: Readonly<ReservationAmounts>;
  /**
   * The longest time in milliseconds that the adapter waits for the provider. The remaining stage budget can make
   * the time limit shorter.
   */
  timeoutMs?: number;
}

/**
 * Runs one provider call for an adapter. Each call of an adapter goes through it:
 * 1. It checks the `CallContext`.
 * 2. When the adapter states its request and the ledger keeps the answer of that request for the task, it gives that
 *    answer. The call makes no attempt.
 * 3. It records the attempt and its reservation in the ledger.
 * 4. It ends the call at the deadline of the stage or at the limit of the adapter, the earlier one.
 * 5. It records the outcome, the error and the usage in the ledger, and the answer of a successful call.
 * It does not retry, queue or schedule a call.
 *
 * `stated` reads what the provider stated so far in a call that streams. The caller reads it when the signal ends the
 * call, so that the record keeps the usage that the provider stated before.
 */
export interface ProviderCaller {
  <T>(context: CallContext, spec: ProviderCallSpec, send: ProviderSend<T>, stated?: () => ProviderStated | undefined): Promise<T>;

  /**
   * Runs one provider call that streams its answer (spec.md §5.3, §7.3). The call is the same call as above, with
   * these rules:
   * - Each piece passes through one slot to the consumer. The call ends only after the consumer has read the last
   *   piece, so the attempt stays `pending`, the timer stays active and the signal stays active during the stream.
   * - When the signal fires, the stream ends with `cancelled` or `timeout` after the piece that the consumer read last.
   * - The stream ends after the ledger recorded the outcome. A ledger that cannot record it gives `ledger_unavailable`
   *   after the last piece.
   * - A consumer that stops reading cancels the call.
   * Nothing is sent before the consumer asks for the first piece.
   */
  readonly stream: <T>(context: CallContext, spec: ProviderCallSpec, open: ProviderOpen<T>) => AsyncGenerator<T, void, void>;
}

export interface ProviderCallerOptions {
  ledger: ProviderAttemptLedger;
  /** The UTC clock in milliseconds. A test can supply a clock that does not move. */
  now?: () => number;
}

// A timer accepts at most 2^31 - 1 milliseconds.
const LONGEST_TIMER_MS = 2 ** 31 - 1;
const RESERVATION_MEMBERS = ['costMicroUsd', 'requests', 'inputTokens', 'outputTokens'] as const;
const USAGE_MEMBERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens'] as const;
const CHARGE_MEMBERS = ['reportedCostMicroUsd', 'estimatedCostMicroUsd'] as const;
// The reason of the rejection that ends a call when its signal fires. It is not an error of a provider.
const SIGNAL_ENDED = Symbol('signal ended');

function adapterFault(site: ProviderCallSite, detail: string, message: string): ProviderError {
  return new ProviderError('adapter_error', { ...site, detail, message });
}

function checkCounts(amounts: unknown, members: readonly string[], where: string, site: ProviderCallSite): void {
  if (typeof amounts !== 'object' || amounts === null || Array.isArray(amounts)) {
    throw adapterFault(site, where, `${where} must be an object that has counts of zero or more.`);
  }
  for (const member of members) {
    const value = (amounts as Record<string, unknown>)[member];
    if (value !== undefined && !isCount(value)) {
      throw adapterFault(site, `${where}.${member}`, `${where}.${member} must be a count of zero or more, not ${String(value)}.`);
    }
  }
}

function checkedAnswer<T>(answer: unknown, site: ProviderCallSite): ProviderAnswer<T> {
  if (typeof answer !== 'object' || answer === null || !('value' in answer)) {
    throw adapterFault(site, 'answer', 'The adapter returned no answer object with a member "value".');
  }
  const value = answer as ProviderAnswer<T>;
  if (value.usage !== undefined) checkCounts(value.usage, USAGE_MEMBERS, 'usage', site);
  checkCounts(value, CHARGE_MEMBERS, 'answer', site);
  return value;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * A rejection with the error of a call whose outcome the ledger did not record. The error keeps the usage and the
 * charge, so that a caller can still account for them.
 */
function outcomeFailure(
  site: ProviderCallSite,
  attemptId: Id,
  outcome: 'succeeded' | ProviderErrorCode,
  charge: Readonly<Charge>,
  usage: Readonly<TokenUsage> | undefined,
  cause: unknown,
): Promise<never> {
  return Promise.reject(
    new ProviderError('ledger_unavailable', {
      ...site,
      message: `The attempt ledger did not record that attempt "${attemptId}" ${
        outcome === 'succeeded' ? 'succeeded' : `failed with "${outcome}"`
      }. The attempt stays pending with its reservation: ${describe(cause)}`,
      sent: true,
      attemptId,
      usage,
      reportedCostMicroUsd: charge.kind === 'reported' ? charge.costMicroUsd : undefined,
      estimatedCostMicroUsd: charge.kind === 'estimated' ? charge.costMicroUsd : undefined,
      cause,
    }),
  );
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(reason: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * One slot between the adapter and the consumer of a stream. A piece waits in the slot until the consumer reads it, and
 * the adapter gets the next piece only then. The end of the call wakes the consumer, and a call that ends while a piece
 * waits in the slot stops the adapter.
 */
interface Handoff<T> {
  /** The next piece of the stream, its end, or the error of the call. */
  next(): Promise<IteratorResult<T>>;
  /** Puts a piece in the slot. It resolves when the consumer has read it, and it rejects when the call ends first. */
  put(piece: T): Promise<void>;
  /** Ends the call for the consumer and for the adapter. `error` is absent when the call succeeded. */
  end(error?: { readonly reason: unknown }): void;
}

function createHandoff<T>(): Handoff<T> {
  let queued: IteratorYieldResult<T> | undefined;
  let ended: { readonly reason: unknown } | undefined | 'succeeded';
  let reading: Deferred | undefined;
  let writing: Deferred | undefined;
  return {
    async next(): Promise<IteratorResult<T>> {
      for (;;) {
        // A call that ended with an error ends the stream with that error. A piece still in the slot is not given.
        if (ended === 'succeeded') return { value: undefined as never, done: true };
        if (ended !== undefined) throw ended.reason;
        if (queued !== undefined) {
          const piece = queued;
          queued = undefined;
          writing?.resolve();
          writing = undefined;
          return piece;
        }
        reading = deferred();
        await reading.promise;
      }
    },
    put(piece: T): Promise<void> {
      queued = { value: piece, done: false };
      reading?.resolve();
      reading = undefined;
      writing = deferred();
      return writing.promise;
    },
    end(error?: { readonly reason: unknown }): void {
      ended = error ?? 'succeeded';
      reading?.resolve();
      reading = undefined;
      if (writing !== undefined) {
        // The adapter cannot give its piece to the consumer now. The error makes it stop.
        if (error === undefined) writing.resolve();
        else writing.reject(error.reason);
        writing = undefined;
      }
    },
  };
}

export function createProviderCaller(options: ProviderCallerOptions): ProviderCaller {
  const { ledger } = options;
  const now = options.now ?? (() => Date.now());

  async function callProvider<T>(
    context: CallContext,
    spec: ProviderCallSpec,
    send: ProviderSend<T>,
    stated?: () => ProviderStated | undefined,
  ): Promise<T> {
    const site: ProviderCallSite = { provider: spec.provider, operation: spec.operation };
    const callContext = createCallContext(context, site);
    const key = responseKeyOf(spec);
    const identity: ProviderCallIdentity | undefined = key === undefined ? undefined : { idempotencyKey: key };
    checkCounts(spec.reservation, RESERVATION_MEMBERS, 'reservation', site);
    if (spec.timeoutMs !== undefined && !(Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0)) {
      throw adapterFault(
        site,
        'timeoutMs',
        `timeoutMs must be a positive number of milliseconds, not ${String(spec.timeoutMs)}.`,
      );
    }

    // A call that is cancelled or too late is not sent, so the ledger records no attempt and no reservation.
    const endedBeforeSend = (code: 'cancelled' | 'timeout', message: string): ProviderError =>
      new ProviderError(code, { ...site, message, sent: false });
    if (callContext.signal.aborted) throw endedBeforeSend('cancelled', 'The call was cancelled before it was sent.');
    const startedAtMs = now();
    if (callContext.deadlineMs <= startedAtMs) {
      throw endedBeforeSend(
        'timeout',
        `The deadline of the stage passed ${startedAtMs - callContext.deadlineMs} ms before the call, so the adapter sent nothing.`,
      );
    }
    // spec.md §7.2: an external call gets a timeout that is not longer than the remaining stage budget.
    const timeoutMs = Math.min(callContext.deadlineMs - startedAtMs, spec.timeoutMs ?? LONGEST_TIMER_MS);
    const reservedMicroUsd = spec.reservation.costMicroUsd;

    // spec.md §7.1: cache reusable successful responses. A repeated delivery of a task makes the call of the first
    // delivery again. The ledger keeps the answer of that call.
    if (key !== undefined && ledger.findResponse !== undefined) {
      let stored: StoredResponse<T> | null;
      try {
        stored = await ledger.findResponse<T>({
          runId: callContext.runId,
          taskId: callContext.taskId,
          provider: spec.provider,
          operation: spec.operation,
          request: spec.request,
        });
      } catch (cause) {
        throw new ProviderError('ledger_unavailable', {
          ...site,
          message: `The attempt ledger did not say whether it keeps the answer of the call, so the adapter did not call the provider: ${describe(cause)}`,
          sent: false,
          cause,
        });
      }
      if (stored !== null) {
        // The call makes no attempt, so the reservation of its budget ends. When that end fails, the reservation
        // stays in the ledger and the budget stays conservative.
        await ledger.releaseReservation?.(callContext.runId, callContext.reservationId).catch(() => undefined);
        return stored.value;
      }
    }

    let attempt;
    try {
      attempt = await ledger.startAttempt({
        runId: callContext.runId,
        taskId: callContext.taskId,
        traceId: callContext.traceId,
        reservationId: callContext.reservationId,
        provider: spec.provider,
        ...(spec.model === undefined ? {} : { model: spec.model }),
        operation: spec.operation,
        startedAtMs,
        deadlineMs: callContext.deadlineMs,
        timeoutMs,
        reservation: { ...spec.reservation },
      });
    } catch (cause) {
      throw new ProviderError('ledger_unavailable', {
        ...site,
        message: `The attempt ledger did not record the call, so the adapter did not call the provider: ${describe(cause)}`,
        sent: false,
        cause,
      });
    }

    const controller = new AbortController();
    const signal = AbortSignal.any([callContext.signal, controller.signal]);
    // The adapter cannot tell a cancellation from a time limit. The signal of the caller can.
    const signalError = (sent: boolean, stated: ProviderStated | undefined, cause?: ProviderError): ProviderError => {
      const cancelled = callContext.signal.aborted;
      return new ProviderError(cancelled ? 'cancelled' : 'timeout', {
        ...site,
        message: cancelled
          ? 'The call was cancelled before the provider answered.'
          : `The provider did not answer within ${timeoutMs} ms, the time limit of the call.`,
        sent,
        usage: stated?.usage,
        reportedCostMicroUsd: stated?.reportedCostMicroUsd,
        estimatedCostMicroUsd: stated?.estimatedCostMicroUsd,
        cause,
      });
    };
    let rejectEnded!: (reason: unknown) => void;
    const ended = new Promise<never>((_, reject) => {
      rejectEnded = reject;
    });
    const onAbort = (): void => rejectEnded(SIGNAL_ENDED);
    // The call can end before the provider call reads `ended`, for example when the ledger write passes the deadline.
    // No code reads this rejection then, so it is read here.
    ended.catch(() => undefined);
    signal.addEventListener('abort', onAbort, { once: true });

    const settle = async (outcome: Parameters<ProviderAttemptLedger['finishAttempt']>[1]): Promise<void> => {
      try {
        await ledger.finishAttempt(attempt.id, outcome);
      } catch (cause) {
        return await outcomeFailure(
          site,
          attempt.id,
          outcome.status === 'succeeded' ? 'succeeded' : outcome.error.code,
          outcome.charge,
          outcome.usage,
          cause,
        );
      }
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The ledger write took time. The call can be cancelled or too late now, and the adapter sent nothing.
      if (signal.aborted || callContext.deadlineMs <= now()) {
        const early = signalError(false, undefined);
        await settle({
          status: 'failed',
          endedAtMs: now(),
          error: early.toInfo(),
          charge: settleCharge({ sent: false, reservedMicroUsd }),
        });
        throw early.withAttempt(attempt.id);
      }
      timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, callContext.deadlineMs - now()));

      let answer: ProviderAnswer<T>;
      try {
        answer = checkedAnswer(await Promise.race([send(signal, identity), ended]), site);
      } catch (error) {
        // What the provider stated before the signal fired stays in the record: on the error of the adapter, or on the
        // source of a stream.
        const refused = error instanceof ProviderError ? error : undefined;
        const failure = signal.aborted ? signalError(true, refused ?? stated?.(), refused) : toProviderError(error, site);
        await settle({
          status: 'failed',
          endedAtMs: now(),
          error: failure.toInfo(),
          ...(failure.usage === undefined ? {} : { usage: failure.usage }),
          charge: settleCharge({
            sent: failure.sent,
            reservedMicroUsd,
            reportedCostMicroUsd: failure.reportedCostMicroUsd,
            estimatedCostMicroUsd: failure.estimatedCostMicroUsd,
          }),
        });
        throw failure.withAttempt(attempt.id);
      }

      await settle({
        status: 'succeeded',
        endedAtMs: now(),
        ...(answer.usage === undefined ? {} : { usage: answer.usage }),
        charge: settleCharge({
          sent: true,
          reservedMicroUsd,
          reportedCostMicroUsd: answer.reportedCostMicroUsd,
          estimatedCostMicroUsd: answer.estimatedCostMicroUsd,
        }),
        ...(key === undefined ? {} : { response: { request: spec.request, value: answer.value } }),
      });
      return answer.value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  function streamProvider<T>(context: CallContext, spec: ProviderCallSpec, open: ProviderOpen<T>): AsyncGenerator<T, void, void> {
    const handoff = createHandoff<T>();
    // A consumer that stops reading cancels the call. The caller of the ledger sees the signal of this context.
    const stopped = new AbortController();
    const streamContext: CallContext = { ...context, signal: AbortSignal.any([context.signal, stopped.signal]) };
    let stated: ProviderStated | undefined;
    // The adapter sets it when it opens its source. It stays `false` when the ledger answers from a stored response.
    let opened = false;

    // The answer of the call is the list of its pieces, so that the ledger keeps it for a repeated delivery of the task.
    const send: ProviderSend<readonly T[]> = async (signal, identity) => {
      const source = open(signal, identity);
      opened = true;
      const pieces: T[] = [];
      try {
        for (;;) {
          const step = await source.next();
          if (step.done) {
            stated = step.value ?? undefined;
            return {
              value: pieces,
              ...(stated?.usage === undefined ? {} : { usage: stated.usage }),
              ...(stated?.reportedCostMicroUsd === undefined ? {} : { reportedCostMicroUsd: stated.reportedCostMicroUsd }),
              ...(stated?.estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd: stated.estimatedCostMicroUsd }),
            };
          }
          // The attempt stays pending until the consumer has read this piece.
          await handoff.put(step.value);
          pieces.push(step.value);
        }
      } catch (error) {
        if (error instanceof ProviderError) stated = error;
        throw error;
      } finally {
        // A call that ended while a piece waited leaves the source at its last piece. Its own end releases the answer.
        await source.return(undefined).catch(() => undefined);
      }
    };

    return (async function* streamed(): AsyncGenerator<T, void, void> {
      const call = callProvider<readonly T[]>(streamContext, spec, send, () => stated);
      call
        // A stored response sent nothing, so its pieces go to the consumer here.
        .then(async (pieces) => {
          for (const piece of opened ? [] : pieces) {
            if (stopped.signal.aborted) return;
            await handoff.put(piece);
          }
        })
        .then(
          () => handoff.end(),
          (reason: unknown) => handoff.end({ reason }),
        );
      try {
        for (;;) {
          const step = await handoff.next();
          if (step.done) return;
          yield step.value;
        }
      } finally {
        stopped.abort();
        // The attempt is recorded once. A consumer that returned early waits here for that record.
        await call.catch(() => undefined);
        // A stored piece that waits for the consumer ends the wait, because the consumer stopped.
        handoff.end();
      }
    })();
  }

  return Object.assign(callProvider, { stream: streamProvider });
}
