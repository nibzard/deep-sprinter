import type { Id } from '../../research/runs/index';
import { safeParseContract } from '../../service/validation/errors';
import { ProviderError, toProviderError, type ProviderCallSite } from '../errors';
import type { CallContext, SearchOutcome, SearchProvider, SearchRequest } from '../index';
import { isoTimeOf, type SourceProvider } from '../sources';
import {
  RETRIEVAL_PURPOSES,
  RetrievalConfigurationSchema,
  mergeResults,
  normalizeQuery,
  parseRetrievalRequest,
  retrievedResultsOf,
  type ParsedRetrievalRequest,
  type RetrievalAttempt,
  type RetrievalAttemptKind,
  type RetrievalConfiguration,
  type RetrievalOutcome,
  type RetrievalPurpose,
  type RetrievalRequest,
  type RetrievalRole,
} from './contract';

export {
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  RETRIEVAL_ATTEMPT_KINDS,
  RETRIEVAL_PURPOSES,
  RetrievalConfigurationSchema,
  mergeResults,
  normalizeQuery,
  parseRetrievalRequest,
  retrievedResultsOf,
  uniqueQueries,
  type MergedResults,
  type ParsedRetrievalRequest,
  type RetrievalAttempt,
  type RetrievalAttemptKind,
  type RetrievalConfiguration,
  type RetrievalOutcome,
  type RetrievalPurpose,
  type RetrievalRequest,
  type RetrievalRole,
  type RetrievedGroup,
  type RetrievedResult,
} from './contract';

const SITE: ProviderCallSite = { provider: 'retrieval', operation: 'search' };
// These codes on the first call end the attempts on that provider: the policy switches to the other provider at most
// one time (spec.md §7.3).
const SWITCH_ONLY_CODES = new Set([
  'authentication_failed',
  'provider_rejected',
  'invalid_response',
]);

/** A search adapter under the policy. `name` is the provider of the snapshots of its results. */
export interface PolicyProvider {
  readonly name: SourceProvider;
  readonly search: SearchProvider;
}

/** One call that the policy wants to make. `reserve` reads it and gives the handle of the call, or refuses it. */
export interface RetrievalCall {
  readonly provider: SourceProvider;
  /** How the call started. */
  readonly kind: RetrievalAttemptKind;
  /** The purpose of the query. */
  readonly purpose: RetrievalPurpose;
  /** The request of the port that the policy sends. */
  readonly request: Readonly<SearchRequest>;
}

/** A wait that ends at its delay, or before when the signal fires. */
export type RetrievalSleep = (ms: number, signal: AbortSignal) => Promise<void>;

/**
 * What the ledger states about the answer of a call that it keeps: the time at which the attempt that made the answer
 * ended.
 */
export interface StoredAnswer {
  readonly answeredAtMs: number;
}

export interface RetrievalPolicyOptions {
  /** The adapter of the purposes that the configuration maps to `default`. */
  readonly default: PolicyProvider;
  /**
   * The adapter of the purposes that the configuration maps to `complementary`. Without it, each purpose must map
   * to `default`, a failed call gets a new attempt only on the same provider, and no call hedges another.
   */
  readonly complementary?: PolicyProvider;
  readonly configuration: RetrievalConfiguration;
  /**
   * The hook that pays for one call (spec.md §7.2). It gives the handle of the budget reservation of the call, and it
   * returns `undefined` when the budget admits no call. A rejection ends the retrieval, but a hedge that it rejects
   * changes nothing. The policy makes no reservation of its own, and each call needs its own handle, because the
   * ledger names an attempt by its handle.
   */
  readonly reserve: (call: RetrievalCall, context: CallContext) => Id | undefined | Promise<Id | undefined>;
  /**
   * Gives the answer that the ledger keeps for a call (spec.md §7.1), or `null`. The policy asks it before `reserve`.
   * A stored answer needs no admission and no reservation: the adapter of the call gets the answer from the ledger,
   * also when the budget admits no call. After a first answer, the policy asks it again for the time of that answer.
   * The rejection of the hook before a call ends the retrieval, as the rejection of `reserve` does.
   */
  readonly stored?: (call: RetrievalCall, context: CallContext) => Promise<StoredAnswer | null>;
  /**
   * Ends the reservation of a call that made no attempt, because it ended before the adapter recorded the attempt.
   * A rejection changes no result of the call.
   */
  readonly release?: (context: CallContext, reservationId: Id) => Promise<void>;
  /**
   * The patterns of the links that the deployment refuses. A search result whose link matches one of them gives no
   * source: the caller gets no such link, and `refused` counts the result. Without the patterns, no link is refused.
   */
  readonly refusedLinks?: readonly RegExp[];
  /** The clock in UTC milliseconds. Without it, the policy reads the system clock. */
  readonly now?: () => number;
  /** A number from 0 (inclusive) to 1 (exclusive) for the jitter. Without it, the policy uses `Math.random`. */
  readonly random?: () => number;
  /** The wait of a delay. Without it, the policy uses a timer. */
  readonly sleep?: RetrievalSleep;
}

/** The retrieval policy of spec.md §4.4: it selects the provider of a query, bounds the new attempts and deduplicates. */
export interface RetrievalPolicy {
  readonly default: PolicyProvider;
  /** `undefined` without a complementary provider. */
  readonly complementary: PolicyProvider | undefined;
  /** The patterns of the links that the deployment refuses. An empty list refuses no link. */
  readonly refusedLinks: readonly RegExp[];
  /**
   * Retrieves sources for one query.
   * - The purpose of the query selects one provider. The query goes to that provider only, also when the policy has
   *   two. It goes to the other provider only after a failure of the first, or to hedge the latency of a critical gap.
   * - Every search is in the mode `fast`, unless the request states a deeper mode with the gap that it closes.
   * - After a failure, the policy makes at most `limits.attempts` calls in total, and a new call only when the time
   *   before the deadline and the budget admit it.
   * - After an authentication failure, a refused request or an invalid answer on the first call, the policy sends
   *   the query to the other provider one time, with no delay. It makes no new attempt on the provider that failed.
   *   When the other provider is absent or does not fit, the retrieval throws the error of the first call.
   * - Cancellation, invalid input, invalid context, ledger failure and adapter defects trigger no new attempt.
   *
   * The result states the results with their provider, their time of retrieval and their content hash. A retrieval
   * that fails throws the `ProviderError` of its last call. A retrieval that the budget refuses gives no result and
   * states `refusedBy: "budget"`.
   */
  retrieve(request: RetrievalRequest, context: CallContext): Promise<RetrievalOutcome>;
}

type Settled =
  | ({ readonly ok: true; readonly endedAtMs: number } & SearchOutcome)
  | { readonly ok: false; readonly error: ProviderError; readonly endedAtMs: number };

/** A call of the policy that started and did not end. */
interface Flight {
  readonly provider: PolicyProvider;
  readonly kind: RetrievalAttemptKind;
  readonly startedAtMs: number;
  /** The delay that the policy waited before the call. */
  readonly waitedMs: number;
  /** Its signal ends the call, also when the caller did not cancel the retrieval. */
  readonly controller: AbortController;
  /** The time at which the provider answered, when the ledger states it. A replayed answer keeps the time of its first attempt. */
  answeredAtMs: number | undefined;
  /** The call. It never rejects. */
  readonly call: Promise<Settled>;
}

type Event = { readonly flight: Flight; readonly settled: Settled } | { readonly hedge: PolicyProvider };

/** The call that the policy makes after a failure. `error` is that failure. */
interface Plan {
  readonly provider: PolicyProvider;
  readonly kind: 'retry' | 'switch';
  /** The delay before the call. */
  readonly delayMs: number;
  readonly error: ProviderError;
}

const TIMER_SLEEP: RetrievalSleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });

/**
 * Makes the retrieval policy. The configuration is checked here, and each purpose must have its provider, so that a
 * defect of the configuration shows before the first call.
 */
export function createRetrievalPolicy(options: RetrievalPolicyOptions): RetrievalPolicy {
  const checked = safeParseContract(RetrievalConfigurationSchema, options.configuration);
  if (!checked.success) {
    throw new ProviderError('adapter_error', {
      ...SITE,
      detail: 'options.configuration',
      message: `The configuration of the retrieval policy is not valid: ${checked.error.message}`,
      sent: false,
      cause: checked.error,
    });
  }
  const { purposes, limits } = checked.data;
  const complementary = options.complementary;
  const refusedLinks: readonly RegExp[] = Object.freeze([...(options.refusedLinks ?? [])]);
  if (complementary !== undefined && complementary.name === options.default.name) {
    throw new ProviderError('adapter_error', {
      ...SITE,
      detail: 'options.complementary',
      message: `options.complementary must be another provider than options.default, not "${complementary.name}".`,
      sent: false,
    });
  }
  const providerOf = (role: RetrievalRole): PolicyProvider => {
    const chosen = role === 'default' ? options.default : complementary;
    if (chosen === undefined) {
      throw new ProviderError('adapter_error', {
        ...SITE,
        detail: 'options.complementary',
        message: 'The configuration of the retrieval policy maps a purpose to the role "complementary", and the policy has no complementary provider.',
        sent: false,
      });
    }
    return chosen;
  };
  for (const purpose of RETRIEVAL_PURPOSES) providerOf(purposes[purpose]);
  const now = options.now ?? ((): number => Date.now());
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? TIMER_SLEEP;

  async function retrieve(request: RetrievalRequest, context: CallContext): Promise<RetrievalOutcome> {
    const parsed: ParsedRetrievalRequest = parseRetrievalRequest(request);
    const purpose = parsed.purpose ?? 'broad';
    const searchRequest: SearchRequest = Object.freeze({
      query: normalizeQuery(parsed.query),
      ...(parsed.maxResults === undefined ? {} : { maxResults: parsed.maxResults }),
      // spec.md §4.4: the fast modes serve most calls. The request schema refuses `deep` without a material gap.
      mode: parsed.mode ?? 'fast',
    });
    const startedAtMs = now();
    // Its abort ends the timer of a hedge and each call that stays in flight. It ends also a call that waits.
    const own = new AbortController();
    const signal = AbortSignal.any([context.signal, own.signal]);
    let left = limits.attempts;
    const attempts: RetrievalAttempt[] = [];
    const pending = new Set<Flight>();

    /** The other provider: the one that did not make the call. `undefined` when the policy has one provider. */
    const otherOf = (provider: PolicyProvider): PolicyProvider | undefined => {
      if (complementary === undefined) return undefined;
      return provider.name === options.default.name ? complementary : options.default;
    };

    /** A new call has this time for its answer when the delay and `minAttemptMs` fit before the deadline. */
    const fits = (delayMs: number): boolean => now() + delayMs + limits.minAttemptMs <= context.deadlineMs;

    const callOf = (provider: PolicyProvider, reservationId: Id, callSignal: AbortSignal): Promise<Settled> => {
      const callContext: CallContext = { ...context, reservationId, signal: callSignal };
      // The async function makes an error that the adapter throws before its first `await` a rejection.
      const search = provider.search;
      return (async (): Promise<SearchOutcome> => {
        if (search.searchWithCounts !== undefined) return search.searchWithCounts(searchRequest, callContext);
        return { results: await search.search(searchRequest, callContext), refused: 0 };
      })().then(
        (outcome): Settled => ({ ok: true, ...outcome, endedAtMs: now() }),
        (error: unknown): Settled => ({ ok: false, error: toProviderError(error, SITE), endedAtMs: now() }),
      );
    };

    /**
     * Starts one call when the limit of attempts and the budget admit it. The reservation of the budget can refuse the
     * call, or fail. The first call and a new call after a failure then end the retrieval. A hedge that did not start
     * changes nothing: its first call stays.
     */
    const start = (provider: PolicyProvider, kind: RetrievalAttemptKind, waitedMs: number): Flight | undefined | Promise<Flight | undefined> => {
      if (left < 1) return undefined;
      const call: RetrievalCall = { provider: provider.name, kind, purpose, request: searchRequest };
      const launch = (reservationId: Id | undefined, kept: StoredAnswer | null): Flight | undefined => {
        if (reservationId === undefined) return undefined;
        left -= 1;
        const controller = new AbortController();
        const startedAtMs = now();
        const answered = callOf(provider, reservationId, AbortSignal.any([signal, controller.signal]));
        const release = options.release;
        let flight: Flight;
        flight = {
          provider, kind, startedAtMs, waitedMs, controller,
          answeredAtMs: kept?.answeredAtMs,
          call: (release === undefined ? answered : answered.then(async (settled) => {
            // A call that made no attempt ends its reservation. When that end fails, the reservation stays pending in
            // the ledger: the budget stays conservative, and the call keeps its result.
            if (!settled.ok && settled.error.attemptId === undefined) await release(context, reservationId).catch(() => undefined);
            return settled;
          })).then(async (settled) => {
            // The time of retrieval of a first answer is the end of its attempt, as the ledger states it. A repeated
            // delivery of the task then reads the sources with the same time, and the call that reads them gets its
            // stored answer.
            if (settled.ok && flight.answeredAtMs === undefined && options.stored !== undefined) {
              flight.answeredAtMs = (await options.stored(call, context).catch(() => null))?.answeredAtMs;
            }
            return settled;
          }),
        };
        pending.add(flight);
        return flight;
      };
      const refuse = (error: unknown): never => {
        throw toProviderError(error, SITE);
      };
      const started = (kept: StoredAnswer | null): Flight | undefined | Promise<Flight | undefined> => {
        // The reservation of the context of the retrieval names no booked search: the adapter of a replayed answer makes no attempt.
        const reservation = kept === null ? options.reserve(call, context) : context.reservationId;
        return typeof reservation === 'string' || reservation === undefined ? launch(reservation, kept) : reservation.then((id) => launch(id, kept), refuse);
      };
      return options.stored === undefined ? started(null) : options.stored(call, context).then(started, refuse);
    };

    const recordOf = (flight: Flight, settled: Settled, policyCancelled: boolean): RetrievalAttempt =>
      Object.freeze({
        provider: flight.provider.name,
        kind: flight.kind,
        outcome: settled.ok ? 'succeeded' : policyCancelled ? 'cancelled' : settled.error.code,
        durationMs: settled.endedAtMs - flight.startedAtMs,
        ...(settled.ok ? { results: settled.results.length } : {}),
        ...(flight.kind === 'retry' ? { waitedMs: flight.waitedMs } : {}),
      });

    /**
     * Ends each call in flight and gives their records. A record of a call that succeeded states that it succeeded.
     * Its results are dropped.
     */
    const cancelPending = async (): Promise<RetrievalAttempt[]> => {
      const flights = [...pending];
      pending.clear();
      for (const flight of flights) flight.controller.abort();
      const records: RetrievalAttempt[] = [];
      for (const flight of flights) records.push(recordOf(flight, await flight.call, true));
      return records;
    };

    /**
     * The new call after a failure:
     * 0. One of `SWITCH_ONLY_CODES` on the first call: the policy switches to the other provider at once, and only
     *    there. A call that is not the first gets no new attempt, so the other provider gets the query one time.
     * 1. The provider stated a delay (spec.md §7.2). The policy waits for it and makes a new call to the same
     *    provider when the delay is short and when the time permits.
     * 2. Without such a delay, the other provider has another limit of the rate and another failure domain, so the
     *    policy switches.
     * 3. Without another provider, the policy makes a new call to the same provider after the backoff.
     * Each delay gets its jitter. A new call needs the time for its delay and for its answer before the deadline.
     */
    const planAfter = (flight: Flight, error: ProviderError): Plan | undefined => {
      if (left < 1) return undefined;
      const other = otherOf(flight.provider);
      const switchTo = (): Plan | undefined =>
        other !== undefined && fits(0) ? { provider: other, kind: 'switch', delayMs: 0, error } : undefined;
      if (SWITCH_ONLY_CODES.has(error.code)) {
        return flight.kind === 'first' && !signal.aborted ? switchTo() : undefined;
      }
      if (!error.retryable) return undefined;
      const jitter = Math.floor(random() * (limits.jitterMs + 1));
      const retryAfter = (delayMs: number): Plan | undefined =>
        fits(delayMs + jitter) ? { provider: flight.provider, kind: 'retry', delayMs: delayMs + jitter, error } : undefined;
      if (error.retryAfterMs !== undefined) {
        return (error.retryAfterMs <= limits.maxRetryDelayMs ? retryAfter(error.retryAfterMs) : undefined) ?? switchTo();
      }
      return switchTo() ?? retryAfter(limits.backoffMs);
    };

    try {
      // The budget can refuse the first call. The retrieval then makes no call and finds nothing.
      const first = start(providerOf(purposes[purpose]), 'first', 0);
      if ((first instanceof Promise ? await first : first) === undefined) {
        return Object.freeze({
          results: Object.freeze([]),
          refused: 0,
          duplicates: 0,
          attempts: Object.freeze(attempts),
          durationMs: now() - startedAtMs,
          refusedBy: 'budget',
        });
      }
      let hedged = false;
      for (;;) {
        // spec.md §4.4: hedge the latency of the tail on a critical gap. A first call that is still waiting after
        // `hedgeDelayMs` gets a call to the other provider with the same request. The first answer wins.
        const leading = [...pending].find((flight) => flight.kind === 'first');
        const beside = leading === undefined ? undefined : otherOf(leading.provider);
        const hedge =
          beside !== undefined && left > 0 && parsed.critical === true && !hedged
            ? sleep(limits.hedgeDelayMs, signal).then((): Event => ({ hedge: beside }))
            : undefined;
        if (hedge !== undefined) hedged = true;
        const event = await Promise.race([
          ...[...pending].map((flight) => flight.call.then((settled): Event => ({ flight, settled }))),
          ...(hedge === undefined ? [] : [hedge]),
        ]);
        if ('hedge' in event) {
          // The budget can refuse the hedge, or the reservation can fail. The first call stays.
          const hedgeCall = start(event.hedge, 'hedge', 0);
          if (hedgeCall instanceof Promise) await hedgeCall.catch(() => undefined);
          continue;
        }
        const { flight, settled } = event;
        pending.delete(flight);
        if (settled.ok) {
          const won = retrievedResultsOf(
            {
              provider: flight.provider.name,
              retrievedAt: isoTimeOf(flight.answeredAtMs ?? settled.endedAtMs),
              results: settled.results,
            },
            refusedLinks,
          );
          const merged = mergeResults([won.results]);
          attempts.push(recordOf(flight, settled, false), ...(await cancelPending()));
          return Object.freeze({
            results: merged.results,
            refused: settled.refused + won.refused,
            duplicates: merged.duplicates,
            attempts: Object.freeze(attempts),
            durationMs: settled.endedAtMs - startedAtMs,
          });
        }
        attempts.push(recordOf(flight, settled, false));
        // A call that hedges another can be in flight. It can still answer, so the policy waits for it.
        const plan = pending.size > 0 ? undefined : planAfter(flight, settled.error);
        if (plan === undefined) {
          if (pending.size > 0) continue;
          await cancelPending();
          throw settled.error;
        }
        if (plan.delayMs > 0) {
          await sleep(plan.delayMs, signal);
          // The sleep ends before its delay when the caller cancels the retrieval.
          if (signal.aborted) {
            await cancelPending();
            throw new ProviderError('cancelled', {
              ...SITE,
              message: 'The retrieval was cancelled before its new attempt.',
              sent: true,
              cause: settled.error,
            });
          }
        }
        // The budget can refuse the new call. The retrieval then fails with the error of its last call.
        const next = start(plan.provider, plan.kind, plan.delayMs);
        if ((next instanceof Promise ? await next : next) === undefined) {
          await cancelPending();
          throw settled.error;
        }
      }
    } finally {
      own.abort();
    }
  }

  return Object.freeze({
    default: options.default,
    complementary,
    refusedLinks,
    retrieve,
  });
}
