import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { appendBatch, createEvidenceLedger } from '../src/research/evidence/index';
import { parseContract } from '../src/service/validation/errors';
import { SourceSnapshotSchema } from '../src/service/validation/schemas';
import {
  DOCUMENTED_EXA_CONFIGURATION,
  DOCUMENTED_PARALLEL_CONFIGURATION,
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  InMemoryProviderAttemptLedger,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  ProviderError,
  RETRIEVAL_ATTEMPT_KINDS,
  RETRIEVAL_PURPOSES,
  RetrievalConfigurationSchema,
  canonicalizeUrl,
  contentHashOf,
  createExaSearchProvider,
  createParallelSearchProvider,
  createRetrievalPolicy,
  excerptSnapshotOf,
  mergeResults,
  normalizeQuery,
  parseRetrievalRequest,
  retrievedResultsOf,
  sourceIdOf,
  uniqueQueries,
  type CallContext,
  type ExaTransport,
  type ParallelTransport,
  type ProviderAttempt,
  type ProviderErrorCode,
  type ProviderErrorOptions,
  type RetrievalAttempt,
  type RetrievalCall,
  type RetrievalConfiguration,
  type RetrievalPolicy,
  type RetrievalPolicyOptions,
  type RetrievalSleep,
  type SearchRequest,
  type SearchResult,
  type SearchProvider,
  type SourceProvider,
} from '../src/providers/index';

// The retrieval policy of spec.md §4.4 and §7.2. It selects the provider of a query, bounds the new attempts after
// a failure, hedges a critical gap and deduplicates the results. No test reaches a network. Most tests use two
// adapters that a script controls and a clock that only a test moves. The last group uses the adapters of Parallel
// and of Exa with the recorded answers of their fixtures, and the clock of the system.

/** 2026-11-28T21:30:00.000Z, the same time as the tests of the adapters. */
const T0_MS = Date.UTC(2026, 10, 28, 21, 30);
const T0_TEXT = '2026-11-28T21:30:00.000Z';
/** `WorkerSettings.callBudgetMs`: the time that the worker gives to one call. */
const CALL_BUDGET_MS = 30_000;
const RUN_ID = 'run_retrieval_test';
const QUERY = 'PostgreSQL logical replication limitations';
// No test has a real key of a provider.
const API_KEY = 'test-key-not-a-secret';
const LIMITS = DOCUMENTED_RETRIEVAL_CONFIGURATION.limits;

const A_URL = 'https://www.iana.org/domains/example';
const B_URL = 'https://www.postgresql.org/docs/current/logical-replication.html';
const C_URL = 'https://www.iana.org/domains/reserved';
const D_URL = 'https://en.wikipedia.org/wiki/ACID';

const page = (url: string, snippet: string, extra: Partial<SearchResult> = {}): SearchResult => ({
  url,
  title: 'A page',
  snippet,
  ...extra,
});
const PAGES = [page(A_URL, 'Example domains.'), page(B_URL, 'Logical replication restrictions.')];
const EXA_PAGES = [page(C_URL, 'A highlight of a page.')];
const SWITCH_ONLY_CODES = ['authentication_failed', 'provider_rejected', 'invalid_response'] as const;

/** The error of a call that the adapter of a test states. */
const failureOf = (code: ProviderErrorCode, extra: Partial<ProviderErrorOptions> = {}): ProviderError =>
  new ProviderError(code, { provider: 'parallel', operation: 'search', message: `The call failed with ${code}.`, ...extra });

/** The error of the adapter of a test when the signal of its call fired. */
const cancelledOf = (provider: SourceProvider): ProviderError =>
  new ProviderError('cancelled', {
    provider,
    operation: 'search',
    message: 'The call was cancelled before the provider answered.',
    sent: true,
  });

/** The error of a call that must fail. The call must throw a `ProviderError` and no other error. */
async function rejectionOf(call: () => unknown): Promise<ProviderError> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      throw new Error(`The policy threw ${String(error)} and not a ProviderError.`, { cause: error });
    }
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

/** Lets the work that started run: two turns of the event loop drain each chain of promises. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 2; turn += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

interface Clock {
  now(): number;
  /** The delays that the policy asked to wait for, in their order. */
  readonly waits: number[];
  /** Schedules `fire` after `delay` milliseconds. */
  after(delay: number, fire: () => void): void;
  /** Lets the work that started run. */
  settle(): Promise<void>;
  /** Moves the clock forward. Each action that is due runs, in the order of its time. */
  advance(delay: number): Promise<void>;
}

/** A clock that moves only when a test moves it. */
function fakeClock(): Clock {
  let ms = T0_MS;
  const waits: number[] = [];
  const actions: { at: number; order: number; fire: () => void }[] = [];
  let order = 0;
  return {
    now: (): number => ms,
    waits,
    after: (delay, fire) => {
      actions.push({ at: ms + delay, order, fire });
      order += 1;
    },
    settle,
    advance: async (delay): Promise<void> => {
      const target = ms + delay;
      for (;;) {
        const due = actions
          .filter((action) => action.at <= target)
          .sort((left, right) => left.at - right.at || left.order - right.order)[0];
        if (due === undefined) break;
        actions.splice(actions.indexOf(due), 1);
        ms = due.at;
        due.fire();
        await settle();
      }
      ms = target;
      await settle();
    },
  };
}

/** The wait of the policy on the clock of a test. It ends at its delay, or before when the signal fires. */
const sleepOf =
  (clock: Clock): RetrievalSleep =>
  (delay, signal) =>
    new Promise<void>((resolve) => {
      let ended = false;
      const done = (): void => {
        if (ended) return;
        ended = true;
        signal.removeEventListener('abort', done);
        resolve();
      };
      clock.waits.push(delay);
      clock.after(delay, done);
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, { once: true });
    });

type Answer =
  | { readonly results: readonly SearchResult[] }
  | { readonly error: ProviderError }
  | { readonly thrown: unknown }
  | { readonly delay: number; readonly results: readonly SearchResult[] }
  | { readonly delay: number; readonly error: ProviderError };

interface FakeAdapter {
  readonly search: SearchProvider['search'];
  /** The requests that the adapter received. */
  readonly calls: SearchRequest[];
  /** The context of each call. */
  readonly contexts: CallContext[];
}

/**
 * A search adapter that gives the scripted answers in order. The last answer repeats. An answer with a `delay`
 * comes after that time of the clock, and the call ends with `cancelled` when its signal fires before.
 */
function fakeAdapter(provider: SourceProvider, clock: Clock, answers: readonly Answer[]): FakeAdapter {
  const calls: SearchRequest[] = [];
  const contexts: CallContext[] = [];
  const search: SearchProvider['search'] = (request, context) => {
    calls.push(request);
    contexts.push(context);
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer === undefined) return Promise.reject(new Error('The test scripted no answer for this call.'));
    if (!('delay' in answer)) {
      if ('results' in answer) return Promise.resolve([...answer.results]);
      if ('thrown' in answer) return Promise.reject(answer.thrown);
      return Promise.reject(answer.error);
    }
    return new Promise<SearchResult[]>((resolve, reject) => {
      let ended = false;
      const cancel = (): void => {
        if (ended) return;
        ended = true;
        reject(cancelledOf(provider));
      };
      clock.after(answer.delay, () => {
        if (ended) return;
        ended = true;
        if ('results' in answer) resolve([...answer.results]);
        else reject(answer.error);
      });
      if (context.signal.aborted) cancel();
      else context.signal.addEventListener('abort', cancel, { once: true });
    });
  };
  return { search, calls, contexts };
}

/** The budget of a test. It admits each call, except those that a script refuses. */
interface Budget {
  readonly calls: RetrievalCall[];
  readonly reserve: (call: RetrievalCall) => string | undefined;
}

function budgetOf(refused: readonly boolean[] = []): Budget {
  const calls: RetrievalCall[] = [];
  return {
    calls,
    reserve: (call) => {
      calls.push(call);
      const index = calls.length - 1;
      return refused[index] === true ? undefined : `reservation_${index + 1}`;
    },
  };
}

interface Script {
  readonly parallel: readonly Answer[];
  readonly exa?: readonly Answer[];
  readonly configuration?: RetrievalConfiguration;
  /** The calls that the budget refuses, by their position from 0. */
  readonly refused?: readonly boolean[];
  readonly random?: () => number;
  /** `true`: the policy has one provider, the default one, and each purpose maps to it. */
  readonly single?: boolean;
  /** The patterns of the links that the deployment refuses. */
  readonly refusedLinks?: readonly RegExp[];
}

interface Rig {
  readonly clock: Clock;
  readonly parallel: FakeAdapter;
  readonly exa: FakeAdapter;
  readonly budget: Budget;
  readonly policy: RetrievalPolicy;
}

/** A policy over two scripted adapters, or over one. */
function rig(script: Script): Rig {
  const clock = fakeClock();
  const parallel = fakeAdapter('parallel', clock, script.parallel);
  const exa = fakeAdapter('exa', clock, script.exa ?? []);
  const budget = budgetOf(script.refused);
  const policy = createRetrievalPolicy({
    default: { name: 'parallel', search: parallel },
    ...(script.single ? {} : { complementary: { name: 'exa', search: exa } }),
    configuration: script.configuration ?? (script.single ? ONE_PROVIDER_RETRIEVAL_CONFIGURATION : DOCUMENTED_RETRIEVAL_CONFIGURATION),
    reserve: budget.reserve,
    now: clock.now,
    ...(script.random === undefined ? {} : { random: script.random }),
    ...(script.refusedLinks === undefined ? {} : { refusedLinks: script.refusedLinks }),
    sleep: sleepOf(clock),
  });
  return { clock, parallel, exa, budget, policy };
}

interface ContextChange {
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

/** The context of a call of the worker: the budget of a call of 30 seconds. */
function contextOf(clock: Clock, change: ContextChange = {}): CallContext {
  return {
    runId: RUN_ID,
    taskId: 'task_1',
    traceId: 'trace_1',
    deadlineMs: clock.now() + CALL_BUDGET_MS,
    reservationId: 'reservation_of_the_caller',
    signal: new AbortController().signal,
    ...change,
  };
}

/** A changeable copy of the documented configuration, after `change`. */
function configuration(change: (copy: RetrievalConfiguration) => void): RetrievalConfiguration {
  const copy = structuredClone(DOCUMENTED_RETRIEVAL_CONFIGURATION);
  change(copy);
  return copy;
}

/** The calls that the policy asked the budget to pay for: provider, kind, purpose and request. */
function askedOf(budget: Budget): unknown[] {
  return budget.calls.map((call) => [call.provider, call.kind, call.purpose, call.request]);
}

/** The class of each attempt: provider, kind, outcome, duration, number of results and time waited. */
function classesOf(attempts: readonly RetrievalAttempt[]): unknown[] {
  return attempts.map((attempt) => [
    attempt.provider,
    attempt.kind,
    attempt.outcome,
    attempt.durationMs,
    attempt.results,
    attempt.waitedMs,
  ]);
}

const group = (provider: SourceProvider, results: readonly SearchResult[]) =>
  retrievedResultsOf({ provider, retrievedAt: T0_TEXT, results: [...results] }).results;

describe('the configuration of the policy', () => {
  test('the documented configuration states the purposes and the limits', () => {
    expect(parseContract(RetrievalConfigurationSchema, DOCUMENTED_RETRIEVAL_CONFIGURATION)).toEqual(
      DOCUMENTED_RETRIEVAL_CONFIGURATION,
    );
    expect(DOCUMENTED_RETRIEVAL_CONFIGURATION.purposes).toEqual({
      broad: 'default',
      semantic: 'complementary',
      niche: 'complementary',
      independent: 'complementary',
    });
    expect(DOCUMENTED_RETRIEVAL_CONFIGURATION.limits).toEqual({
      attempts: 2,
      minAttemptMs: 2_000,
      maxRetryDelayMs: 5_000,
      backoffMs: 500,
      jitterMs: 500,
      hedgeDelayMs: 2_000,
    });
    expect([
      Object.isFrozen(DOCUMENTED_RETRIEVAL_CONFIGURATION),
      Object.isFrozen(DOCUMENTED_RETRIEVAL_CONFIGURATION.limits),
      Object.isFrozen(DOCUMENTED_RETRIEVAL_CONFIGURATION.purposes),
    ]).toEqual([true, true, true]);
  });

  test('the purposes and the kinds of attempt are the stated lists', () => {
    expect(RETRIEVAL_PURPOSES).toEqual(['broad', 'semantic', 'niche', 'independent']);
    expect(RETRIEVAL_ATTEMPT_KINDS).toEqual(['first', 'retry', 'switch', 'hedge']);
  });

  test('a configuration of another form is refused when the policy is made', () => {
    const cases: [string, (copy: RetrievalConfiguration) => void][] = [
      ['limits.attempts', (copy) => void (copy.limits.attempts = 0)],
      ['limits.attempts', (copy) => void (copy.limits.attempts = 3)],
      ['limits.minAttemptMs', (copy) => void (copy.limits.minAttemptMs = 0)],
      ['limits.jitterMs', (copy) => void (copy.limits.jitterMs = -1)],
      ['limits.hedgeDelayMs', (copy) => void (copy.limits.hedgeDelayMs = 0)],
      ['purposes.semantic', (copy) => void (copy.purposes.semantic = 'exa' as never)],
      ['limits', (copy) => void Object.assign(copy.limits, { other: 1 })],
    ];
    for (const [where, change] of cases) {
      const clock = fakeClock();
      const adapter = fakeAdapter('parallel', clock, [{ results: PAGES }]);
      const error = rejectionSyncOf(() =>
        createRetrievalPolicy({
          default: { name: 'parallel', search: adapter },
          configuration: configuration(change),
          reserve: () => 'reservation_1',
        }),
      );
      expect([error.code, error.detail, error.sent, error.provider, error.operation]).toEqual([
        'adapter_error',
        'options.configuration',
        false,
        'retrieval',
        'search',
      ]);
      expect(error.message.startsWith('The configuration of the retrieval policy is not valid: ')).toBe(true);
      expect(error.message).toContain(where);
      expect(adapter.calls).toHaveLength(0);
    }
  });

  test('the complementary provider is another provider than the default one', () => {
    const clock = fakeClock();
    const adapter = fakeAdapter('parallel', clock, [{ results: PAGES }]);
    const error = rejectionSyncOf(() =>
      createRetrievalPolicy({
        default: { name: 'parallel', search: adapter },
        complementary: { name: 'parallel', search: adapter },
        configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
        reserve: () => 'reservation_1',
      }),
    );
    expect([error.code, error.detail, error.sent]).toEqual(['adapter_error', 'options.complementary', false]);
    expect(error.message).toBe('options.complementary must be another provider than options.default, not "parallel".');
  });

  test('each purpose needs its provider', () => {
    const clock = fakeClock();
    const adapter = fakeAdapter('parallel', clock, [{ results: PAGES }]);
    const error = rejectionSyncOf(() =>
      createRetrievalPolicy({
        default: { name: 'parallel', search: adapter },
        configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
        reserve: () => 'reservation_1',
      }),
    );
    expect([error.code, error.detail, error.sent]).toEqual(['adapter_error', 'options.complementary', false]);
    expect(error.message).toBe(
      'The configuration of the retrieval policy maps a purpose to the role "complementary", and the policy has no complementary provider.',
    );
    const single = createRetrievalPolicy({
      default: { name: 'parallel', search: adapter },
      configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
      reserve: () => 'reservation_1',
    });
    expect(single.complementary).toBeUndefined();
    expect(single.default.name).toBe('parallel');
  });

  test('the configuration for one provider sends each purpose to the default provider', async () => {
    expect(parseContract(RetrievalConfigurationSchema, ONE_PROVIDER_RETRIEVAL_CONFIGURATION)).toEqual(ONE_PROVIDER_RETRIEVAL_CONFIGURATION);
    expect(ONE_PROVIDER_RETRIEVAL_CONFIGURATION.limits).toEqual(DOCUMENTED_RETRIEVAL_CONFIGURATION.limits);
    expect([
      Object.isFrozen(ONE_PROVIDER_RETRIEVAL_CONFIGURATION),
      Object.isFrozen(ONE_PROVIDER_RETRIEVAL_CONFIGURATION.limits),
      Object.isFrozen(ONE_PROVIDER_RETRIEVAL_CONFIGURATION.purposes),
    ]).toEqual([true, true, true]);
    const r = rig({ single: true, parallel: [{ results: PAGES }] });
    for (const purpose of RETRIEVAL_PURPOSES) {
      const outcome = await r.policy.retrieve({ query: QUERY, purpose }, contextOf(r.clock));
      expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
    }
    expect(r.budget.calls.map((call) => call.purpose)).toEqual([...RETRIEVAL_PURPOSES]);
    // No caller can change the policy. The adapters stay those of the caller, and a policy with one provider has no
    // other adapter.
    expect(Object.isFrozen(r.policy)).toBe(true);
    expect(r.policy.default.search).toBe(r.parallel);
    expect(r.policy.complementary).toBeUndefined();
  });
});

/** The error of a call that must fail before it returns a promise. */
function rejectionSyncOf(call: () => unknown): ProviderError {
  try {
    call();
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      throw new Error(`The policy threw ${String(error)} and not a ProviderError.`, { cause: error });
    }
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

describe('the request of the policy', () => {
  test('a request of another form is refused before any call', async () => {
    const cases: [unknown, string][] = [
      [undefined, 'request'],
      [{}, 'request.query'],
      [{ query: '' }, 'request.query'],
      [{ query: 'x'.repeat(4_001) }, 'request.query'],
      [{ query: 'q', purpose: 'wide' }, 'request.purpose'],
      [{ query: 'q', maxResults: 0 }, 'request.maxResults'],
      [{ query: 'q', maxResults: 51 }, 'request.maxResults'],
      [{ query: 'q', mode: 'turbo' }, 'request.mode'],
      [{ query: 'q', critical: 'yes' }, 'request.critical'],
      [{ query: 'q', other: 1 }, 'request'],
    ];
    for (const [request, detail] of cases) {
      const r = rig({ parallel: [{ results: PAGES }] });
      const error = await rejectionOf(() => r.policy.retrieve(request as { query: string }, contextOf(r.clock)));
      expect([error.code, error.detail, error.sent, error.provider, error.operation]).toEqual([
        'invalid_input',
        detail,
        false,
        'retrieval',
        'search',
      ]);
      expect(error.message.startsWith('The retrieval request is not valid: ')).toBe(true);
      expect(r.budget.calls).toHaveLength(0);
      expect(r.parallel.calls).toHaveLength(0);
    }
  });

  test('a search in a deeper mode needs the material gap that it closes', () => {
    const without = parseRequestErrorOf({ query: QUERY, mode: 'deep' });
    expect([without.code, without.detail]).toEqual(['invalid_input', 'request.gap']);
    expect(parseRetrievalRequest({ query: QUERY, mode: 'deep', gap: 'The date of the first release is not known.' })).toEqual({
      query: QUERY,
      mode: 'deep',
      gap: 'The date of the first release is not known.',
    });
    const blank = parseRequestErrorOf({ query: QUERY, mode: 'deep', gap: ' \u200b ' });
    expect([blank.code, blank.detail]).toEqual(['invalid_input', 'request.gap']);
  });

  test('a valid request gives its purpose, its count of results, its gap and its flag', () => {
    expect(
      parseRetrievalRequest({
        query: QUERY,
        purpose: 'niche',
        maxResults: 8,
        mode: 'fast',
        gap: 'A gap that a fast search can serve too.',
        critical: true,
      }),
    ).toEqual({ query: QUERY, purpose: 'niche', maxResults: 8, mode: 'fast', gap: 'A gap that a fast search can serve too.', critical: true });
  });

  test('a query takes the composed form of its characters and one space for each run of whitespace', () => {
    expect(normalizeQuery('  Postgrésql \tlogical replication  ')).toBe('Postgrésql logical replication');
    // The case stays, because it can change the meaning.
    expect(normalizeQuery('PostgreSQL')).toBe('PostgreSQL');
    // The compatibility form changes characters. It is not used.
    expect(normalizeQuery('Water boils at 100℃ and ½')).toBe('Water boils at 100℃ and ½');
    // Control characters that are not whitespace become a space.
    expect(normalizeQuery('a\u0000b\u0007c')).toBe('a b c');
    // Format characters stay. Persian uses a zero-width non-joiner inside a word.
    const persian = 'می\u200cشود';
    expect(normalizeQuery(persian)).toBe(persian);
  });

  test('the queries without a repetition keep the first of each form and their order', () => {
    expect(
      uniqueQueries([
        'PostgreSQL  replication',
        'postgresql replication',
        'PostgreSQL replication',
        'Exa search',
        ' Exa  search ',
        'Exa search',
      ]),
    ).toEqual(['PostgreSQL  replication', 'postgresql replication', 'Exa search']);
    expect(uniqueQueries([])).toEqual([]);
  });
});

/** The error of `parseRetrievalRequest` for a request that it must refuse. */
function parseRequestErrorOf(request: unknown): ProviderError {
  return rejectionSyncOf(() => parseRetrievalRequest(request));
}

describe('the provider of a query', () => {
  test('a query without a purpose goes to the default provider only', async () => {
    const r = rig({ parallel: [{ results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(r.parallel.calls).toEqual([{ query: QUERY, mode: 'fast' }]);
    expect(r.exa.calls).toHaveLength(0);
    expect(askedOf(r.budget)).toEqual([['parallel', 'first', 'broad', { query: QUERY, mode: 'fast' }]]);
    expect(outcome).toEqual({
      results: outcome.results,
      refused: 0,
      duplicates: 0,
      attempts: [{ provider: 'parallel', kind: 'first', outcome: 'succeeded', durationMs: 0, results: 2 }],
      durationMs: 0,
    });
    expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
    expect('refusedBy' in outcome).toBe(false);
    // The outcome, its results, its list of calls and the record of each call do not change.
    expect([
      Object.isFrozen(outcome),
      Object.isFrozen(outcome.results),
      Object.isFrozen(outcome.attempts),
      Object.isFrozen(outcome.attempts[0] ?? {}),
      Object.isFrozen(outcome.results[0] ?? {}),
    ]).toEqual([true, true, true, true, true]);
  });

  test.each(['semantic', 'niche', 'independent'] as const)('a query with the purpose %s goes to the complementary provider only', async (purpose) => {
    const r = rig({ parallel: [{ results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const outcome = await r.policy.retrieve({ query: QUERY, purpose }, contextOf(r.clock));
    expect(r.parallel.calls).toHaveLength(0);
    expect(r.exa.calls).toEqual([{ query: QUERY, mode: 'fast' }]);
    expect(askedOf(r.budget)).toEqual([['exa', 'first', purpose, { query: QUERY, mode: 'fast' }]]);
    expect(outcome.results.map((result) => result.provider)).toEqual(['exa']);
    expect(classesOf(outcome.attempts)).toEqual([['exa', 'first', 'succeeded', 0, 1, undefined]]);
  });

  test('the purposes are configuration, and the roles select the provider', async () => {
    const purposes = { broad: 'default', semantic: 'default', niche: 'complementary', independent: 'default' };
    const r = rig({ parallel: [{ results: PAGES }], exa: [{ results: EXA_PAGES }], configuration: configuration((copy) => void Object.assign(copy.purposes, purposes)) });
    await r.policy.retrieve({ query: QUERY, purpose: 'semantic' }, contextOf(r.clock));
    await r.policy.retrieve({ query: QUERY, purpose: 'niche' }, contextOf(r.clock));
    await r.policy.retrieve({ query: QUERY, purpose: 'independent' }, contextOf(r.clock));
    expect([r.parallel.calls.length, r.exa.calls.length]).toEqual([2, 1]);
    expect(r.budget.calls.map((call) => [call.purpose, call.provider])).toEqual([
      ['semantic', 'parallel'],
      ['niche', 'exa'],
      ['independent', 'parallel'],
    ]);
    // The names of the providers do not select: the default role does.
    const clock = fakeClock();
    const first = fakeAdapter('exa', clock, [{ results: EXA_PAGES }]);
    const second = fakeAdapter('parallel', clock, [{ results: PAGES }]);
    const swapped = createRetrievalPolicy({
      default: { name: 'exa', search: first },
      complementary: { name: 'parallel', search: second },
      configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
      reserve: () => 'reservation_1',
      now: clock.now,
    });
    await swapped.retrieve({ query: QUERY }, contextOf(clock));
    await swapped.retrieve({ query: QUERY, purpose: 'niche' }, contextOf(clock));
    expect([first.calls.length, second.calls.length]).toEqual([1, 1]);
    expect(r.policy.complementary?.name).toBe('exa');
  });

  test('a request without a mode is a fast search, and a request states its count of results', async () => {
    const r = rig({ parallel: [{ results: PAGES }, { results: PAGES }, { results: PAGES.slice(0, 1) }] });
    await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.policy.retrieve({ query: QUERY, maxResults: 8 }, contextOf(r.clock));
    await r.policy.retrieve({ query: QUERY, maxResults: 1 }, contextOf(r.clock));
    expect(r.parallel.calls).toEqual([
      { query: QUERY, mode: 'fast' },
      { query: QUERY, maxResults: 8, mode: 'fast' },
      { query: QUERY, maxResults: 1, mode: 'fast' },
    ]);
    // Without a maximum, the request has no member for it, so that the provider gives its default.
    expect('maxResults' in r.parallel.calls[0]!).toBe(false);
    expect(Object.isFrozen(r.parallel.calls[0])).toBe(true);
  });

  test('a deeper mode goes to the provider of the query, and the gap stays out of the request of the port', async () => {
    const gap = 'The limits of the replication of sequences are not known.';
    const r = rig({ parallel: [{ results: PAGES }] });
    const outcome = await r.policy.retrieve({ query: QUERY, mode: 'deep', gap }, contextOf(r.clock));
    expect(r.parallel.calls).toEqual([{ query: QUERY, mode: 'deep' }]);
    expect('gap' in r.parallel.calls[0]).toBe(false);
    expect(outcome.results).toHaveLength(2);
  });

  test('the provider receives the query in its normalized form', async () => {
    const r = rig({ parallel: [{ results: PAGES }] });
    await r.policy.retrieve({ query: '  PostgreSQL\n  replication  ' }, contextOf(r.clock));
    expect(r.parallel.calls[0]?.query).toBe('PostgreSQL replication');
  });

  test('a query without a result is a retrieval that found nothing, and not a failure', async () => {
    const r = rig({ parallel: [{ results: [] }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(outcome).toEqual({
      results: [],
      refused: 0,
      duplicates: 0,
      attempts: [{ provider: 'parallel', kind: 'first', outcome: 'succeeded', durationMs: 0, results: 0 }],
      durationMs: 0,
    });
    expect(r.exa.calls).toHaveLength(0);
  });
});

describe('a new attempt after a failure', () => {
  test('a throttle that states no delay switches to the other provider', async () => {
    const throttled = failureOf('rate_limited');
    const r = rig({ parallel: [{ error: throttled }], exa: [{ results: EXA_PAGES }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', 0, undefined, undefined],
      ['exa', 'switch', 'succeeded', 0, 1, undefined],
    ]);
    expect(outcome.results.map((result) => result.provider)).toEqual(['exa']);
    expect(r.clock.waits).toEqual([]);
    // The other provider gets the same request.
    expect(r.exa.calls[0]).toEqual(r.parallel.calls[0]);
    expect(r.budget.calls.map((call) => call.kind)).toEqual(['first', 'switch']);
  });

  test.each(['provider_unavailable', 'timeout'] as const)('a failure with the code %s switches too', async (code) => {
    const r = rig({ parallel: [{ error: failureOf(code) }], exa: [{ results: EXA_PAGES }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', code, 0, undefined, undefined],
      ['exa', 'switch', 'succeeded', 0, 1, undefined],
    ]);
    expect(r.clock.waits).toEqual([]);
  });

  test.each([
    'invalid_input',
    'adapter_error',
    'ledger_unavailable',
    'invalid_context',
  ] as const)('a local failure with the code %s gets no new attempt', async (code) => {
    const failure = failureOf(code);
    const r = rig({ parallel: [{ error: failure }], exa: [{ results: EXA_PAGES }] });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect(error).toBe(failure);
    expect(r.exa.calls).toHaveLength(0);
    expect(r.budget.calls.map((call) => call.kind)).toEqual(['first']);
    expect(r.clock.waits).toEqual([]);
  });

  for (const [first, other, purpose] of [
    ['parallel', 'exa', 'broad'],
    ['exa', 'parallel', 'semantic'],
  ] as const) {
    test.each(SWITCH_ONLY_CODES)(`%s from ${first} switches once to ${other} without a delay`, async (code) => {
      const failure = failureOf(code, { provider: first, retryAfterMs: 1_000 });
      const failed = [{ error: failure }];
      const succeeded = [{ results: EXA_PAGES }];
      const r = rig(first === 'parallel' ? { parallel: failed, exa: succeeded } : { parallel: succeeded, exa: failed });
      const outcome = await r.policy.retrieve({ query: QUERY, purpose }, contextOf(r.clock));
      expect(classesOf(outcome.attempts)).toEqual([
        [first, 'first', code, 0, undefined, undefined],
        [other, 'switch', 'succeeded', 0, 1, undefined],
      ]);
      expect(r[first].calls).toHaveLength(1);
      expect(r[other].calls).toEqual(r[first].calls);
      expect(r.clock.waits).toEqual([]);
    });
  }

  test.each(SWITCH_ONLY_CODES)('%s keeps the first error when a switch cannot start', async (code) => {
    const failure = failureOf(code);
    const parallel = [{ error: failure }];
    const noProvider = rig({ parallel, single: true });
    const noTime = rig({ parallel });
    const noBudget = rig({ parallel, refused: [false, true] });
    for (const r of [noProvider, noTime, noBudget]) {
      const context = r === noTime ? { deadlineMs: r.clock.now() + LIMITS.minAttemptMs - 1 } : {};
      const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock, context)));
      expect(error).toBe(failure);
      expect([r.parallel.calls.length, r.exa.calls.length, r.clock.waits.length]).toEqual([1, 0, 0]);
      expect(r.budget.calls.map(({ kind }) => kind)).toEqual(r === noBudget ? ['first', 'switch'] : ['first']);
    }
  });

  // The other provider gets the query one time: when its call fails too, the retrieval ends with the error of that
  // call, and each provider got one call.
  for (const [first, other, purpose] of [
    ['parallel', 'exa', 'broad'],
    ['exa', 'parallel', 'semantic'],
  ] as const) {
    test.each(SWITCH_ONLY_CODES)(`%s from ${first} and a failed switch to ${other} end the retrieval after two calls`, async (code) => {
      for (const otherCode of ['provider_unavailable', code] as const) {
        const failure = failureOf(code, { provider: first });
        const otherFailure = failureOf(otherCode, { provider: other });
        const failed = [{ error: failure }];
        const failedToo = [{ error: otherFailure }];
        const r = rig(first === 'parallel' ? { parallel: failed, exa: failedToo } : { parallel: failedToo, exa: failed });
        const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY, purpose }, contextOf(r.clock)));
        expect([otherCode, error]).toEqual([otherCode, otherFailure]);
        expect([otherCode, r.parallel.calls.length, r.exa.calls.length, r.clock.waits.length]).toEqual([otherCode, 1, 1, 0]);
        // The budget paid for the first call and for one switch, and for no third call.
        expect([otherCode, r.budget.calls.map(({ provider, kind }) => [provider, kind])]).toEqual([
          otherCode,
          [
            [first, 'first'],
            [other, 'switch'],
          ],
        ]);
      }
    });
  }

  test.each(SWITCH_ONLY_CODES)('%s at the moment of a cancellation of the caller gets no switch', async (code) => {
    const clock = fakeClock();
    const controller = new AbortController();
    const failure = failureOf(code);
    const requests: SearchRequest[] = [];
    // The answer of the provider and the cancellation of the caller arrive together.
    const racing: SearchProvider = {
      search: async (request) => {
        requests.push(request);
        controller.abort();
        throw failure;
      },
    };
    const exa = fakeAdapter('exa', clock, [{ results: EXA_PAGES }]);
    const budget = budgetOf();
    const policy = createRetrievalPolicy({
      default: { name: 'parallel', search: racing },
      complementary: { name: 'exa', search: exa },
      configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
      reserve: budget.reserve,
      now: clock.now,
      sleep: sleepOf(clock),
    });
    const error = await rejectionOf(() => policy.retrieve({ query: QUERY }, contextOf(clock, { signal: controller.signal })));
    // The retrieval ends with the error of the call. The other provider gets no call, and the budget pays for one call.
    expect(error).toBe(failure);
    expect([requests.length, exa.calls.length, budget.calls.map(({ kind }) => kind)]).toEqual([1, 0, ['first']]);
  });

  test('a cancelled call gets no new attempt', async () => {
    const failure = failureOf('cancelled');
    const r = rig({ parallel: [{ error: failure }], exa: [{ results: EXA_PAGES }] });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect(error).toBe(failure);
    expect([r.exa.calls.length, r.budget.calls.length]).toEqual([0, 1]);
  });

  test('an error that the adapter did not classify is a defect of the adapter, and it gets no new attempt', async () => {
    const r = rig({ parallel: [{ thrown: new TypeError('The adapter broke.') }], exa: [{ results: EXA_PAGES }] });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect([error.code, error.provider, error.operation]).toEqual(['adapter_error', 'retrieval', 'search']);
    expect(error.message).toBe('The adapter raised an error that it did not classify: The adapter broke.');
    expect(r.exa.calls).toHaveLength(0);
  });

  test('the provider stated a delay: the policy waits for it and its jitter, then asks the same provider', async () => {
    const r = rig({
      parallel: [{ error: failureOf('rate_limited', { retryAfterMs: 1_000 }) }, { results: PAGES }],
      random: () => 0.5,
    });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([1_250]);
    expect([r.parallel.calls.length, r.exa.calls.length]).toEqual([1, 0]);
    await r.clock.advance(1_249);
    expect(r.parallel.calls).toHaveLength(1);
    await r.clock.advance(1);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'parallel', kind: 'first', outcome: 'rate_limited', durationMs: 0 },
      { provider: 'parallel', kind: 'retry', outcome: 'succeeded', durationMs: 0, results: 2, waitedMs: 1_250 },
    ]);
    expect([outcome.durationMs, r.exa.calls.length]).toEqual([1_250, 0]);
    expect(r.parallel.calls[1]).toEqual(r.parallel.calls[0]);
    expect(r.budget.calls.map((call) => [call.provider, call.kind])).toEqual([
      ['parallel', 'first'],
      ['parallel', 'retry'],
    ]);
  });

  test.each([
    [0, 1_000],
    [0.5, 1_250],
    [0.9999, 1_500],
  ] as const)('the jitter is from 0 to its limit: a number %s of the source gives a wait of %d ms', async (draw, waitedMs) => {
    const r = rig({
      parallel: [{ error: failureOf('rate_limited', { retryAfterMs: 1_000 }) }, { results: PAGES }],
      random: () => draw,
    });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([waitedMs]);
    await r.clock.advance(waitedMs);
    const outcome = await pending;
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', 0, undefined, undefined],
      ['parallel', 'retry', 'succeeded', 0, 2, waitedMs],
    ]);
  });

  test('a stated delay above the maximum switches to the other provider without a wait', async () => {
    const r = rig({
      parallel: [{ error: failureOf('rate_limited', { retryAfterMs: LIMITS.maxRetryDelayMs + 1 }) }],
      exa: [{ results: EXA_PAGES }],
    });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', 0, undefined, undefined],
      ['exa', 'switch', 'succeeded', 0, 1, undefined],
    ]);
    expect(r.clock.waits).toEqual([]);
  });

  test('a stated delay at the maximum still gets its retry on the same provider', async () => {
    const r = rig({
      parallel: [{ error: failureOf('rate_limited', { retryAfterMs: LIMITS.maxRetryDelayMs }) }, { results: PAGES }],
      random: () => 0,
    });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([LIMITS.maxRetryDelayMs]);
    await r.clock.advance(LIMITS.maxRetryDelayMs);
    const outcome = await pending;
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', 0, undefined, undefined],
      ['parallel', 'retry', 'succeeded', 0, 2, LIMITS.maxRetryDelayMs],
    ]);
  });

  test('a stated delay for which the time does not permit makes the policy switch', async () => {
    const r = rig({
      parallel: [{ error: failureOf('rate_limited', { retryAfterMs: 1_000 }) }],
      exa: [{ results: EXA_PAGES }],
      random: () => 0.5,
    });
    // The wait of 1,250 ms and the 2,000 ms of the new call end after a deadline that is 3,000 ms away.
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock, { deadlineMs: T0_MS + 3_000 }));
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', 0, undefined, undefined],
      ['exa', 'switch', 'succeeded', 0, 1, undefined],
    ]);
    expect(r.clock.waits).toEqual([]);
  });

  test('a stated delay for which the time does not permit gives no new call when there is one provider', async () => {
    const failure = failureOf('rate_limited', { retryAfterMs: 1_000 });
    const r = rig({ single: true, parallel: [{ error: failure }], random: () => 0.5 });
    const error = await rejectionOf(() =>
      r.policy.retrieve({ query: QUERY }, contextOf(r.clock, { deadlineMs: T0_MS + 3_000 })),
    );
    expect(error).toBe(failure);
    expect(r.clock.waits).toEqual([]);
    expect(r.budget.calls).toHaveLength(1);
  });

  test('a new call starts only when the time for its answer remains before the deadline', async () => {
    const failure = failureOf('provider_unavailable');
    const r = rig({ parallel: [{ error: failure }], exa: [{ results: EXA_PAGES }] });
    const error = await rejectionOf(() =>
      r.policy.retrieve({ query: QUERY }, contextOf(r.clock, { deadlineMs: T0_MS + LIMITS.minAttemptMs - 500 })),
    );
    expect(error).toBe(failure);
    expect([r.exa.calls.length, r.clock.waits.length]).toEqual([0, 0]);
    expect(r.budget.calls.map((call) => call.kind)).toEqual(['first']);
  });

  test('a new call starts when the minimum time of its answer ends exactly at the deadline', async () => {
    const r = rig({ parallel: [{ error: failureOf('provider_unavailable') }], exa: [{ results: EXA_PAGES }] });
    // The call to the other provider starts at once. Its 2,000 ms end at the deadline.
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock, { deadlineMs: T0_MS + LIMITS.minAttemptMs }));
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'provider_unavailable', 0, undefined, undefined],
      ['exa', 'switch', 'succeeded', 0, 1, undefined],
    ]);
    expect(r.clock.waits).toEqual([]);
  });

  test('without another provider, a failed call gets one new attempt after the backoff and its jitter', async () => {
    const r = rig({
      single: true,
      parallel: [{ error: failureOf('provider_unavailable') }, { results: PAGES }],
      random: () => 0.5,
    });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([LIMITS.backoffMs + 250]);
    await r.clock.advance(LIMITS.backoffMs + 250);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'parallel', kind: 'first', outcome: 'provider_unavailable', durationMs: 0 },
      { provider: 'parallel', kind: 'retry', outcome: 'succeeded', durationMs: 0, results: 2, waitedMs: 750 },
    ]);
    expect(outcome.durationMs).toBe(750);
  });

  test('a timeout gets a new attempt on the same provider only when the policy has one provider', async () => {
    const failure = failureOf('timeout');
    const r = rig({ single: true, parallel: [{ error: failure }, { results: PAGES }], random: () => 0 });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([LIMITS.backoffMs]);
    await r.clock.advance(LIMITS.backoffMs);
    expect(classesOf((await pending).attempts)).toEqual([
      ['parallel', 'first', 'timeout', 0, undefined, undefined],
      ['parallel', 'retry', 'succeeded', 0, 2, LIMITS.backoffMs],
    ]);
  });

  test('the limit of attempts bounds the new attempts: two failures end the retrieval with the error of the last call', async () => {
    const first = failureOf('provider_unavailable');
    const last = new ProviderError('provider_unavailable', { provider: 'exa', operation: 'search', message: 'Exa failed too.' });
    const r = rig({ parallel: [{ error: first }], exa: [{ error: last }] });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect(error).toBe(last);
    expect([r.parallel.calls.length, r.exa.calls.length, r.budget.calls.length]).toEqual([1, 1, 2]);
  });

  test('no wait follows the failure of the last call that the limit permits', async () => {
    const last = failureOf('timeout');
    const r = rig({ single: true, parallel: [{ error: failureOf('timeout') }, { error: last }], random: () => 0 });
    // The handler of the rejection is attached at once, because the retrieval ends while the clock moves.
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock)).then(
      (): undefined => undefined,
      (error: unknown) => error,
    );
    await r.clock.settle();
    expect(r.clock.waits).toEqual([LIMITS.backoffMs]);
    await r.clock.advance(LIMITS.backoffMs);
    // The policy waited for the backoff of the new attempt, and for nothing after the second failure.
    expect(await pending).toBe(last);
    expect(r.clock.waits).toEqual([LIMITS.backoffMs]);
    expect(r.parallel.calls).toHaveLength(2);
  });

  test('a stated delay of one millisecond gives a wait of one millisecond', async () => {
    const r = rig({
      single: true,
      parallel: [{ error: failureOf('rate_limited', { retryAfterMs: 1 }) }, { results: PAGES }],
      random: () => 0,
    });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([1]);
    await r.clock.advance(1);
    expect(classesOf((await pending).attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', 0, undefined, undefined],
      ['parallel', 'retry', 'succeeded', 0, 2, 1],
    ]);
  });

  test('without an injected sleep, a wait ends at once when the caller cancelled before it started', async () => {
    const calls: SearchRequest[] = [];
    // The adapter does not read the signal of its call. It fails after the cancellation, for another reason.
    const stubborn: SearchProvider = {
      search: (request) => {
        calls.push(request);
        return new Promise<SearchResult[]>((_, reject) => setTimeout(() => reject(failureOf('timeout')), 5));
      },
    };
    const policy = createRetrievalPolicy({
      default: { name: 'parallel', search: stubborn },
      configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
      reserve: () => 'reservation_1',
    });
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();
    const error = await rejectionOf(() =>
      policy.retrieve(
        { query: QUERY },
        { ...contextOf(fakeClock(), { signal: controller.signal }), deadlineMs: Date.now() + CALL_BUDGET_MS },
      ),
    );
    expect([error.code, error.provider, error.sent]).toEqual(['cancelled', 'retrieval', true]);
    expect((error.cause as ProviderError).code).toBe('timeout');
    // The backoff before a new attempt is 500 ms. The retrieval did not wait for it.
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(calls).toHaveLength(1);
  });

  test('a limit of one attempt gives no new call after a failure', async () => {
    const failure = failureOf('provider_unavailable');
    const r = rig({
      parallel: [{ error: failure }],
      exa: [{ results: EXA_PAGES }],
      configuration: configuration((copy) => void (copy.limits.attempts = 1)),
    });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect(error).toBe(failure);
    expect([r.exa.calls.length, r.budget.calls.length]).toEqual([0, 1]);
  });

  test('the budget refuses the first call: the retrieval makes no call and finds nothing', async () => {
    const r = rig({ parallel: [{ results: PAGES }], refused: [true] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(outcome).toEqual({
      results: [],
      refused: 0,
      duplicates: 0,
      attempts: [],
      durationMs: 0,
      refusedBy: 'budget',
    });
    expect([r.parallel.calls.length, r.exa.calls.length, r.budget.calls.map((call) => call.kind)]).toEqual([0, 0, ['first']]);
    expect([Object.isFrozen(outcome), Object.isFrozen(outcome.results), Object.isFrozen(outcome.attempts)]).toEqual([true, true, true]);
  });

  test('the budget refuses the new attempt: the retrieval fails with the error of its last call', async () => {
    const failure = failureOf('rate_limited');
    const r = rig({ parallel: [{ error: failure }], exa: [{ results: EXA_PAGES }], refused: [false, true] });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect(error).toBe(failure);
    expect(r.exa.calls).toHaveLength(0);
    expect(r.budget.calls.map((call) => [call.provider, call.kind])).toEqual([
      ['parallel', 'first'],
      ['exa', 'switch'],
    ]);
  });

  test('each call gets the handle that the budget gave, and the context of the caller', async () => {
    const r = rig({ parallel: [{ error: failureOf('provider_unavailable') }], exa: [{ results: EXA_PAGES }] });
    const context = contextOf(r.clock);
    await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(r.parallel.contexts[0]).toMatchObject({
      runId: RUN_ID,
      taskId: 'task_1',
      traceId: 'trace_1',
      deadlineMs: T0_MS + CALL_BUDGET_MS,
      reservationId: 'reservation_1',
    });
    expect(r.exa.contexts[0]?.reservationId).toBe('reservation_2');
    // The signal of a call is not the signal of the caller. It ends when the retrieval ends.
    expect(r.parallel.contexts[0]?.signal).not.toBe(context.signal);
    expect([r.parallel.contexts[0]?.signal.aborted, r.exa.contexts[0]?.signal.aborted, context.signal.aborted]).toEqual([
      true,
      true,
      false,
    ]);
  });

  test('a cancellation of the caller while a call waits ends the retrieval, and it gets no new attempt', async () => {
    const r = rig({ parallel: [{ delay: 60_000, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const controller = new AbortController();
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock, { signal: controller.signal }));
    await r.clock.settle();
    expect(r.parallel.calls).toHaveLength(1);
    controller.abort();
    const error = await rejectionOf(() => pending);
    expect([error.code, error.provider, error.message]).toEqual([
      'cancelled',
      'parallel',
      'The call was cancelled before the provider answered.',
    ]);
    expect([r.exa.calls.length, r.budget.calls.length]).toEqual([0, 1]);
  });

  test('a cancellation of the caller during the wait before a new attempt ends the retrieval', async () => {
    const failure = failureOf('rate_limited', { retryAfterMs: 1_000 });
    const r = rig({ parallel: [{ error: failure }, { results: PAGES }], random: () => 0.5 });
    const controller = new AbortController();
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock, { signal: controller.signal }));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([1_250]);
    controller.abort();
    const error = await rejectionOf(() => pending);
    expect([error.code, error.sent, error.message, error.provider]).toEqual([
      'cancelled',
      true,
      'The retrieval was cancelled before its new attempt.',
      'retrieval',
    ]);
    expect(error.cause).toBe(failure);
    expect([r.parallel.calls.length, r.exa.calls.length]).toEqual([1, 0]);
  });
});

describe('the reservation of the budget', () => {
  /** A policy with one provider over the adapters of a rig, with the hooks of the budget of the test. */
  function policyWith(r: Rig, hooks: Pick<RetrievalPolicyOptions, 'reserve' | 'release'>): RetrievalPolicy {
    return createRetrievalPolicy({
      default: { name: 'parallel', search: r.parallel },
      configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
      now: r.clock.now,
      sleep: sleepOf(r.clock),
      ...hooks,
    });
  }

  test('a reservation that fails ends the retrieval with an error of the provider, before any call', async () => {
    const r = rig({ parallel: [{ results: PAGES }], single: true });
    const policy = policyWith(r, { reserve: () => Promise.reject(new Error('The ledger is not available.')) });
    const error = await rejectionOf(() => policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect([error instanceof ProviderError, error.code, error.cause]).toEqual([
      true,
      'adapter_error',
      new Error('The ledger is not available.'),
    ]);
    expect(r.parallel.calls).toHaveLength(0);
  });

  test('a call that made no attempt ends its reservation, also when the ledger cannot record that end', async () => {
    // The adapter ended the call before it recorded an attempt, so no attempt can end the reservation.
    const failure = failureOf('cancelled', { sent: false, message: 'The call ended before its attempt.' });
    const r = rig({ parallel: [{ thrown: failure }], single: true });
    const ended: [CallContext, string][] = [];
    const policy = policyWith(r, {
      reserve: () => 'reservation_1',
      release: async (context, reservationId) => {
        ended.push([context, reservationId]);
        throw new Error('The ledger is not available.');
      },
    });
    const context = contextOf(r.clock);
    const error = await rejectionOf(() => policy.retrieve({ query: QUERY }, context));
    expect(error).toBe(failure);
    expect(ended).toEqual([[context, 'reservation_1']]);
  });

  test('a call that recorded its attempt ends no reservation by the hook, and a call that answers ends none', async () => {
    // The attempt of the call ends its reservation in the ledger.
    const failure = failureOf('provider_rejected').withAttempt('attempt_1');
    const r = rig({ parallel: [{ error: failure }, { results: PAGES }], single: true });
    const ended: string[] = [];
    const policy = policyWith(r, {
      reserve: () => 'reservation_1',
      release: async (_, reservationId) => {
        ended.push(reservationId);
      },
    });
    const first = await rejectionOf(() => policy.retrieve({ query: QUERY }, contextOf(r.clock)));
    expect(first).toBe(failure);
    const second = await policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(second.results.map((result) => result.url)).toEqual([A_URL, B_URL]);
    expect([r.parallel.calls.length, ended]).toEqual([2, []]);
  });
});

describe('a hedge on a critical gap', () => {
  test('a first call that did not answer after the delay of the hedge gets a call to the other provider', async () => {
    const r = rig({ parallel: [{ delay: 5_000, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.settle();
    expect(r.clock.waits).toEqual([LIMITS.hedgeDelayMs]);
    expect(r.exa.calls).toHaveLength(0);
    await r.clock.advance(LIMITS.hedgeDelayMs - 1);
    expect(r.exa.calls).toHaveLength(0);
    await r.clock.advance(1);
    expect(r.exa.calls).toHaveLength(1);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'exa', kind: 'hedge', outcome: 'succeeded', durationMs: 0, results: 1 },
      { provider: 'parallel', kind: 'first', outcome: 'cancelled', durationMs: LIMITS.hedgeDelayMs },
    ]);
    expect(outcome.results.map((result) => result.provider)).toEqual(['exa']);
    expect(outcome.durationMs).toBe(LIMITS.hedgeDelayMs);
    expect(r.parallel.contexts[0]?.signal.aborted).toBe(true);
  });

  test('the first answer wins: a first call that answers before the delay of the hedge needs no other provider', async () => {
    const r = rig({ parallel: [{ delay: 1_000, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(1_000);
    const outcome = await pending;
    expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
    expect(classesOf(outcome.attempts)).toEqual([['parallel', 'first', 'succeeded', 1_000, 2, undefined]]);
    expect(r.exa.calls).toHaveLength(0);
    expect(r.budget.calls.map((call) => call.kind)).toEqual(['first']);
  });

  test('the first answer wins also when the call that hedges started and answers later', async () => {
    const r = rig({ parallel: [{ delay: 2_500, results: PAGES }], exa: [{ delay: 3_000, results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs);
    expect(r.exa.calls).toHaveLength(1);
    await r.clock.advance(500);
    const outcome = await pending;
    expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
    expect(outcome.attempts).toEqual([
      { provider: 'parallel', kind: 'first', outcome: 'succeeded', durationMs: 2_500, results: 2 },
      { provider: 'exa', kind: 'hedge', outcome: 'cancelled', durationMs: 500 },
    ]);
    expect(outcome.durationMs).toBe(2_500);
    expect(r.exa.contexts[0]?.signal.aborted).toBe(true);
  });

  test('the record of a call that the policy cancelled states "cancelled" also when its adapter fails for another reason', async () => {
    const clock = fakeClock();
    const parallel = fakeAdapter('parallel', clock, [{ delay: 2_500, results: PAGES }]);
    // The adapter of the hedge does not read the signal of its call. It fails 1,500 ms after its start.
    const stubborn: FakeAdapter = {
      search: () => new Promise<SearchResult[]>((_, reject) => clock.after(1_500, () => reject(failureOf('timeout')))),
      calls: [],
      contexts: [],
    };
    const policy = createRetrievalPolicy({
      default: { name: 'parallel', search: parallel },
      complementary: { name: 'exa', search: stubborn },
      configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
      reserve: budgetOf().reserve,
      now: clock.now,
      sleep: sleepOf(clock),
    });
    const pending = policy.retrieve({ query: QUERY, critical: true }, contextOf(clock));
    // The first call answers at 2,500 ms. The hedge started at 2,000 ms, and the policy cancelled it then.
    await clock.advance(3_500);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'parallel', kind: 'first', outcome: 'succeeded', durationMs: 2_500, results: 2 },
      { provider: 'exa', kind: 'hedge', outcome: 'cancelled', durationMs: 1_500 },
    ]);
    expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
  });

  test('the call that hedges gets the same request and the purpose of the query', async () => {
    const r = rig({ parallel: [{ delay: 60_000, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, maxResults: 6, critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs);
    await pending;
    expect(r.exa.calls[0]).toEqual(r.parallel.calls[0]);
    expect(r.exa.calls[0]?.maxResults).toBe(6);
    expect(askedOf(r.budget)).toEqual([
      ['parallel', 'first', 'broad', { query: QUERY, maxResults: 6, mode: 'fast' }],
      ['exa', 'hedge', 'broad', { query: QUERY, maxResults: 6, mode: 'fast' }],
    ]);
  });

  test('a hedge on a complementary purpose goes to the default provider', async () => {
    const r = rig({ parallel: [{ results: PAGES }], exa: [{ delay: 5_000, results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, purpose: 'semantic', critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'parallel', kind: 'hedge', outcome: 'succeeded', durationMs: 0, results: 2 },
      { provider: 'exa', kind: 'first', outcome: 'cancelled', durationMs: LIMITS.hedgeDelayMs },
    ]);
    expect(r.budget.calls.map((call) => [call.provider, call.kind, call.purpose])).toEqual([
      ['exa', 'first', 'semantic'],
      ['parallel', 'hedge', 'semantic'],
    ]);
  });

  test('a call that hedges another can answer after the first call failed', async () => {
    const r = rig({
      parallel: [{ delay: 2_500, error: failureOf('provider_unavailable') }],
      exa: [{ delay: 2_000, results: EXA_PAGES }],
    });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs + 500);
    expect(r.parallel.calls).toHaveLength(1);
    await r.clock.advance(1_500);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'parallel', kind: 'first', outcome: 'provider_unavailable', durationMs: 2_500 },
      { provider: 'exa', kind: 'hedge', outcome: 'succeeded', durationMs: 2_000, results: 1 },
    ]);
    expect(outcome.durationMs).toBe(4_000);
    expect(r.clock.waits).toEqual([LIMITS.hedgeDelayMs]);
    expect(r.budget.calls).toHaveLength(2);
  });

  test('two calls that both fail end the retrieval with the error of the call that ended last', async () => {
    const last = new ProviderError('rate_limited', { provider: 'exa', operation: 'search', message: 'Exa throttled.' });
    const r = rig({
      parallel: [{ delay: 2_500, error: failureOf('provider_unavailable') }],
      exa: [{ delay: 2_000, error: last }],
    });
    // The handler of the rejection is attached at once, because the retrieval ends while the clock moves.
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock)).then(
      (): undefined => undefined,
      (error: unknown) => error,
    );
    await r.clock.advance(4_000);
    expect(await pending).toBe(last);
    expect(r.clock.waits).toEqual([LIMITS.hedgeDelayMs]);
  });

  test('no hedge when the gap is not critical, and then no wait', async () => {
    const r = rig({ parallel: [{ delay: 3_000, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, critical: false }, contextOf(r.clock));
    await r.clock.advance(3_000);
    const outcome = await pending;
    expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
    expect([r.exa.calls.length, r.clock.waits.length]).toEqual([0, 0]);
  });

  test('no hedge without the flag of a critical gap', async () => {
    const r = rig({ parallel: [{ delay: 3_000, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.advance(3_000);
    await pending;
    expect([r.exa.calls.length, r.clock.waits.length]).toEqual([0, 0]);
  });

  test('no hedge without another provider, and no wait', async () => {
    const r = rig({ single: true, parallel: [{ delay: 3_000, results: PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(3_000);
    const outcome = await pending;
    expect(classesOf(outcome.attempts)).toEqual([['parallel', 'first', 'succeeded', 3_000, 2, undefined]]);
    expect(r.clock.waits).toEqual([]);
  });

  test('no hedge when the limit of attempts permits no second call, and no wait', async () => {
    const r = rig({
      parallel: [{ delay: 3_000, results: PAGES }],
      exa: [{ results: EXA_PAGES }],
      configuration: configuration((copy) => void (copy.limits.attempts = 1)),
    });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(3_000);
    await pending;
    expect([r.exa.calls.length, r.clock.waits.length]).toEqual([0, 0]);
  });

  test('the budget can refuse the call that hedges: the first call stays and can answer', async () => {
    const r = rig({ parallel: [{ delay: 2_500, results: PAGES }], refused: [false, true] });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs);
    expect(r.exa.calls).toHaveLength(0);
    expect(r.budget.calls.map((call) => [call.provider, call.kind])).toEqual([
      ['parallel', 'first'],
      ['exa', 'hedge'],
    ]);
    await r.clock.advance(500);
    const outcome = await pending;
    expect(classesOf(outcome.attempts)).toEqual([['parallel', 'first', 'succeeded', 2_500, 2, undefined]]);
    expect(r.clock.waits).toEqual([LIMITS.hedgeDelayMs]);
  });

  test('a hedge whose reservation fails starts no call: the first call stays and can answer', async () => {
    const r = rig({ parallel: [{ delay: 2_500, results: PAGES }], exa: [{ results: EXA_PAGES }] });
    const asked: string[] = [];
    const policy = createRetrievalPolicy({
      default: { name: 'parallel', search: r.parallel },
      complementary: { name: 'exa', search: r.exa },
      configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
      reserve: (call) => {
        asked.push(call.kind);
        // The ledger did not record the reservation of the hedge.
        return call.kind === 'hedge' ? Promise.reject(new Error('The ledger is not available.')) : 'reservation_1';
      },
      now: r.clock.now,
      sleep: sleepOf(r.clock),
    });
    const pending = policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs);
    expect(asked).toEqual(['first', 'hedge']);
    await r.clock.advance(500);
    const outcome = await pending;
    expect(outcome.results.map((result) => result.provider)).toEqual(['parallel', 'parallel']);
    expect(classesOf(outcome.attempts)).toEqual([['parallel', 'first', 'succeeded', 2_500, 2, undefined]]);
    expect(r.exa.calls).toHaveLength(0);
  });

  test('only one call hedges a retrieval', async () => {
    // The call that hedges fails at once. The first call is still waiting, and no second call hedges it.
    const r = rig({
      parallel: [{ delay: 5_000, results: PAGES }],
      exa: [{ error: failureOf('provider_unavailable') }],
    });
    const pending = r.policy.retrieve({ query: QUERY, critical: true }, contextOf(r.clock));
    await r.clock.advance(LIMITS.hedgeDelayMs);
    expect(r.exa.calls).toHaveLength(1);
    await r.clock.advance(1_000);
    expect(r.exa.calls).toHaveLength(1);
    await r.clock.advance(2_000);
    const outcome = await pending;
    expect(outcome.attempts).toEqual([
      { provider: 'exa', kind: 'hedge', outcome: 'provider_unavailable', durationMs: 0 },
      { provider: 'parallel', kind: 'first', outcome: 'succeeded', durationMs: 5_000, results: 2 },
    ]);
    expect(r.budget.calls).toHaveLength(2);
  });
});

describe('deduplication after retrieval', () => {
  test('the same link with the same content is one source, also across two providers', () => {
    const merged = mergeResults([group('parallel', PAGES), group('exa', PAGES)]);
    expect(merged.duplicates).toBe(2);
    expect(merged.results.map((result) => [result.url, result.provider, result.rank])).toEqual([
      [A_URL, 'parallel', 0],
      [B_URL, 'parallel', 1],
    ]);
    expect([Object.isFrozen(merged), Object.isFrozen(merged.results)]).toEqual([true, true]);
    expect(mergeResults([])).toEqual({ results: [], duplicates: 0 });
  });

  test.each([
    ['two versions of a document', 'https://www.iana.org/help/domains/https-parameters', 'https://www.iana.org/help/domains/https-parameters-2'],
    ['two editions of a manual', 'https://www.postgresql.org/docs/16/logical-replication.html', 'https://www.postgresql.org/docs/17/logical-replication.html'],
    ['two date ranges of a data set', 'https://example.org/data?from=2024-01-01&to=2024-12-31', 'https://example.org/data?from=2025-01-01&to=2025-12-31'],
    ['two editions by a query', 'https://example.org/report?edition=first', 'https://example.org/report?edition=second'],
    ['two editions by a fragment', 'https://example.org/handbook#2024-edition', 'https://example.org/handbook#2025-edition'],
    ['two sections of one page', 'https://example.org/report#results', 'https://example.org/report#method'],
    ['two schemes', 'http://example.org/report', 'https://example.org/report'],
    // The canonical form of a link does not decode a percent-encoded character. Two such links stay two sources.
    ['the code of a character', 'https://www.iana.org/domains/%65xample', 'https://www.iana.org/domains/example'],
    ['two hosts', 'https://example.org/report', 'https://www.example.org/report'],
  ])(`two links that differ only by %s are two sources`, (_case, first, second) => {
    const merged = mergeResults([group('parallel', [page(first, 'Text of the first page.'), page(second, 'Text of the second page.')])]);
    expect(merged.results.map((result) => result.url)).toEqual([first, second]);
    expect(merged.duplicates).toBe(0);
    expect(merged.results.map((result) => result.repeated)).toEqual([false, false]);
  });

  test.each([
    ['the case of the scheme and the host', 'HTTP://WWW.IANA.ORG:80/domains/example', 'http://www.iana.org/domains/example'],
    ['the default port', 'http://www.iana.org:80/domains/example', 'http://www.iana.org/domains/example'],
    ['an empty fragment', 'https://www.iana.org/domains/example#', 'https://www.iana.org/domains/example'],
  ])('two links that differ only by %s are one source', (_case, first, second) => {
    const merged = mergeResults([group('parallel', [page(first, 'Example domains.'), page(second, 'Example domains.')])]);
    expect(merged.results.map((result) => result.url)).toEqual([first]);
    expect(merged.duplicates).toBe(1);
  });

  test('the same link with other content is another capture of the page', () => {
    const merged = mergeResults([group('parallel', [page(A_URL, 'Example domains.'), page(A_URL, 'Reserved domains.')])]);
    expect(merged.results.map((result) => result.contentHash)).toEqual([
      contentHashOf('Example domains.'),
      contentHashOf('Reserved domains.'),
    ]);
    expect([merged.duplicates, merged.results.map((result) => result.repeated)]).toEqual([0, [false, false]]);
  });

  test('a repetition ranks after the other results and states that it repeats', () => {
    const merged = mergeResults([
      group('parallel', [
        page(A_URL, 'The same text.'),
        page(B_URL, 'Another text.'),
        page(C_URL, 'The  same text.'),
        page(D_URL, 'A third text.'),
      ]),
    ]);
    expect(merged.results.map((result) => [result.url, result.repeated])).toEqual([
      [B_URL, false],
      [D_URL, false],
      [A_URL, true],
      [C_URL, true],
    ]);
    expect(merged.duplicates).toBe(0);
    for (const result of merged.results) expect(Object.isFrozen(result)).toBe(true);
  });

  test('the same snippet in the answers of two providers is a repetition when the links differ', () => {
    const merged = mergeResults([
      group('parallel', [page(A_URL, 'One text.')]),
      group('exa', [page(C_URL, 'One text.'), page(D_URL, 'Another text.')]),
    ]);
    expect(merged.results.map((result) => [result.url, result.provider, result.repeated])).toEqual([
      [D_URL, 'exa', false],
      [A_URL, 'parallel', true],
      [C_URL, 'exa', true],
    ]);
  });

  test('a result without a usable link or without visible text is refused and counted', () => {
    const refused = retrievedResultsOf({
      provider: 'exa',
      retrievedAt: T0_TEXT,
      results: [page(A_URL, 'Example domains.'), page('javascript:alert(1)', 'A script.'), page(B_URL, ' \u200b '), page(C_URL, 'Reserved domains.')],
    });
    expect(refused.results.map((result) => result.url)).toEqual([A_URL, C_URL]);
    expect(refused.results.map((result) => result.rank)).toEqual([0, 3]);
    expect(refused.refused).toBe(2);
  });

  test('a result whose link matches a pattern that the deployment refuses is refused and counted', async () => {
    const direct = retrievedResultsOf(
      { provider: 'exa', retrievedAt: T0_TEXT, results: [page(A_URL, 'Example domains.'), page(B_URL, 'Replication.'), page(D_URL, 'ACID.')] },
      [/iana\.org/, /POSTGRES/i],
    );
    expect(direct.results.map((result) => result.url)).toEqual([D_URL]);
    expect(direct.refused).toBe(2);
    // Through the policy: the adapter makes its call, and the caller gets no refused link.
    const r = rig({ single: true, refusedLinks: [/wiki/], parallel: [{ results: [page(A_URL, 'Example domains.'), page(D_URL, 'ACID.')] }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(r.parallel.calls).toHaveLength(1);
    expect(outcome.results.map((result) => result.url)).toEqual([A_URL]);
    expect(outcome.refused).toBe(1);
    expect(r.policy.refusedLinks).toEqual([/wiki/]);
    // Without a pattern of the deployment, the policy refuses no link.
    expect(rig({ single: true, parallel: [] }).policy.refusedLinks).toEqual([]);
  });

  test('through the policy: a repetition in one answer ranks last, and refused results are counted', async () => {
    const r = rig({
      parallel: [
        {
          results: [
            page(A_URL, 'The same text.'),
            page(B_URL, 'Another text.'),
            page(C_URL, 'The same text.'),
            page('javascript:alert(1)', 'A script.'),
          ],
        },
      ],
    });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(outcome.results.map((result) => [result.url, result.repeated])).toEqual([
      [B_URL, false],
      [A_URL, true],
      [C_URL, true],
    ]);
    expect([outcome.refused, outcome.duplicates]).toEqual([1, 0]);
  });
});

describe('what a result keeps', () => {
  test('a result keeps its provider, its time of retrieval, its rank, its canonical link, its hash, its date and its snippet', async () => {
    const publishedAt = '2026-11-20T00:00:00.000Z';
    const r = rig({ parallel: [{ results: [page(A_URL, 'Example domains.', { publishedAt }), page(B_URL, 'Logical replication restrictions.')] }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(outcome.results[0]).toEqual({
      url: A_URL,
      title: 'A page',
      snippet: 'Example domains.',
      publishedAt,
      provider: 'parallel',
      retrievedAt: T0_TEXT,
      rank: 0,
      canonicalUrl: canonicalizeUrl(A_URL),
      contentHash: contentHashOf('Example domains.'),
      captureType: 'search_excerpt',
      repeated: false,
    });
    // The snippet is exact: the policy does not normalize it.
    expect(outcome.results[0]?.snippet).toBe('Example domains.');
    expect('publishedAt' in (outcome.results[1] ?? {})).toBe(false);
    expect(Object.isFrozen(outcome.results[0])).toBe(true);
  });

  test('the time of retrieval is the end of the call that won', async () => {
    const r = rig({ parallel: [{ delay: 1_234, results: PAGES }] });
    const pending = r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    await r.clock.advance(1_234);
    const outcome = await pending;
    expect(outcome.results.map((result) => result.retrievedAt)).toEqual(['2026-11-28T21:30:01.234Z', '2026-11-28T21:30:01.234Z']);
    expect(outcome.durationMs).toBe(1_234);
  });

  test('the result of Exa keeps Exa as its provider when Exa answers a switch', async () => {
    const r = rig({ parallel: [{ error: failureOf('provider_unavailable') }], exa: [{ results: EXA_PAGES }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    expect(outcome.results[0]).toMatchObject({ provider: 'exa', url: C_URL, rank: 0, captureType: 'search_excerpt' });
  });

  test('a snapshot of a result is a capture of a search excerpt, and it is valid', async () => {
    const publishedAt = '2026-11-20T00:00:00.000Z';
    const r = rig({ parallel: [{ results: [page(A_URL, 'Example domains.', { publishedAt })] }] });
    const outcome = await r.policy.retrieve({ query: QUERY }, contextOf(r.clock));
    const result = outcome.results[0];
    if (result === undefined) throw new Error('The retrieval gave no result.');
    const snapshot = excerptSnapshotOf(result, { runId: RUN_ID, retrievedAt: result.retrievedAt, provider: result.provider }, { provider: result.provider, operation: 'search' });
    expect(snapshot).toMatchObject({
      runId: RUN_ID,
      url: A_URL,
      canonicalUrl: result.canonicalUrl,
      title: 'A page',
      retrievedAt: T0_TEXT,
      publishedAt,
      provider: 'parallel',
      captureType: 'search_excerpt',
      contentHash: result.contentHash,
    });
    expect(snapshot.id).toBe(sourceIdOf(result.canonicalUrl, 'search_excerpt', result.contentHash));
    expect(parseContract(SourceSnapshotSchema, snapshot)).toEqual(snapshot);
    // The capture of the full content of the same page is another source: its type is part of its identifier.
    expect(sourceIdOf(result.canonicalUrl, 'full_content', result.contentHash)).not.toBe(snapshot.id);
  });
});

// The policy with the adapters of Parallel and of Exa. The adapters send their requests to a client of the test,
// which gives the answer of a fixture of the adapter. The clock is the clock of the system, because the caller of the
// ledger uses a real timer for the limit of a call.

/** The form of a file under fixtures/parallel and under fixtures/exa that this test reads. */
const FixtureSchema = z.object({
  name: z.string(),
  response: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('answer'),
      status: z.number(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional(),
    }),
    z.object({ kind: z.literal('no-answer'), cause: z.string() }),
  ]),
});

type WireStep = (init: RequestInit) => Promise<Response>;

interface Wire<T> {
  readonly fetch: T;
  /** The endpoint and the body of each request that the adapter sent. */
  readonly requests: { endpoint: string; body: unknown }[];
}

/** A client that gives the scripted answers in order. The last answer repeats. */
function wireOf<T extends ParallelTransport | ExaTransport>(steps: WireStep[]): Wire<T> {
  const requests: { endpoint: string; body: unknown }[] = [];
  let sent = 0;
  const fetch = (endpoint: string, init: RequestInit): Promise<Response> => {
    requests.push({ endpoint, body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined });
    const step = steps[Math.min(sent, steps.length - 1)];
    sent += 1;
    if (step === undefined) return Promise.reject(new Error('The test scripted no answer for this request.'));
    return step(init);
  };
  return { fetch: fetch as T, requests };
}

/** The provider gave no answer before the call ended. */
const silent =
  (): WireStep =>
  (init) =>
    new Promise<Response>((_, reject) => {
      const signal = init.signal;
      if (signal === null || signal === undefined) {
        reject(new Error('The adapter sent no signal.'));
        return;
      }
      signal.addEventListener('abort', () => reject(new DOMException('The call ended.', 'AbortError')), { once: true });
    });

/** The client gives the answer of a fixture of Parallel or of Exa. */
function recorded(provider: 'parallel' | 'exa', name: string): WireStep {
  const fixture = parseContract(
    FixtureSchema,
    JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', provider, `${name}.json`), 'utf8')) as unknown,
  );
  if (fixture.name !== name) throw new Error(`The fixture ${name} names itself "${fixture.name}".`);
  const { response } = fixture;
  if (response.kind === 'no-answer') return silent();
  return () =>
    Promise.resolve(
      new Response(response.body === undefined ? null : JSON.stringify(response.body), {
        status: response.status,
        headers: response.headers,
      }),
    );
}

/** An answer whose body is JSON. */
const json =
  (status: number, body: unknown, headers: Record<string, string> = {}): WireStep =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers }));

interface LiveRig {
  readonly ledger: InMemoryProviderAttemptLedger;
  readonly parallelWire: Wire<ParallelTransport>;
  readonly exaWire: Wire<ExaTransport>;
  readonly budget: Budget;
  readonly policy: RetrievalPolicy;
}

/** A policy over the adapters of Parallel and of Exa. `change` sets the limits of the adapters and of the policy. */
function liveRig(
  steps: { readonly parallel: WireStep[]; readonly exa: WireStep[] },
  change: {
    readonly parallelMs?: number;
    readonly hedgeDelayMs?: number;
    readonly refused?: readonly boolean[];
  } = {},
): LiveRig {
  const ledger = new InMemoryProviderAttemptLedger();
  const parallelWire = wireOf<ParallelTransport>(steps.parallel);
  const exaWire = wireOf<ExaTransport>(steps.exa);
  const parallel = createParallelSearchProvider({
    apiKey: API_KEY,
    configuration: change.parallelMs === undefined
      ? DOCUMENTED_PARALLEL_CONFIGURATION
      : { ...structuredClone(DOCUMENTED_PARALLEL_CONFIGURATION), timeouts: { ...DOCUMENTED_PARALLEL_CONFIGURATION.timeouts, searchMs: change.parallelMs } },
    ledger,
    fetch: parallelWire.fetch,
  });
  const exa = createExaSearchProvider({ apiKey: API_KEY, configuration: DOCUMENTED_EXA_CONFIGURATION, ledger, fetch: exaWire.fetch });
  const budget = budgetOf(change.refused);
  const policy = createRetrievalPolicy({
    default: { name: 'parallel', search: parallel },
    complementary: { name: 'exa', search: exa },
    configuration:
      change.hedgeDelayMs === undefined
        ? DOCUMENTED_RETRIEVAL_CONFIGURATION
        : { ...structuredClone(DOCUMENTED_RETRIEVAL_CONFIGURATION), limits: { ...LIMITS, hedgeDelayMs: change.hedgeDelayMs } },
    reserve: budget.reserve,
  });
  return { ledger, parallelWire, exaWire, budget, policy };
}

function liveContext(): CallContext {
  return {
    runId: RUN_ID,
    taskId: 'task_1',
    traceId: 'trace_1',
    deadlineMs: Date.now() + CALL_BUDGET_MS,
    reservationId: 'reservation_of_the_caller',
    signal: new AbortController().signal,
  };
}

/** The class of each attempt of the ledger: provider, status, the code of its error and the handle of its reservation. */
function ledgerClasses(ledger: InMemoryProviderAttemptLedger): Promise<unknown[]> {
  return ledger.listAttempts(RUN_ID).then((attempts: ProviderAttempt[]) =>
    attempts.map((attempt) => [attempt.provider, attempt.status, attempt.error?.code, attempt.reservationId]),
  );
}

const EXA_DEEP_ANSWER = {
  requestId: '5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c',
  results: [{ url: C_URL, title: 'Reserved domains', highlights: ['A highlight of a deep search.'], publishedDate: '2026-11-20T00:00:00.000Z' }],
};

describe('the policy with the adapters of Parallel and of Exa', () => {
  test('a broad query goes to Parallel only, in the fast mode, with one query and no objective', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-success')], exa: [recorded('exa', 'search-success')] });
    const outcome = await r.policy.retrieve({ query: QUERY }, liveContext());
    expect(r.parallelWire.requests).toEqual([
      { endpoint: 'https://api.parallel.ai/v1/search', body: { search_queries: [QUERY], mode: 'fast' } },
    ]);
    expect(r.exaWire.requests).toHaveLength(0);
    expect(outcome.results.map((result) => result.provider).every((provider) => provider === 'parallel')).toBe(true);
    expect(outcome.results.length).toBeGreaterThan(0);
    expect(classesOf(outcome.attempts)).toEqual([['parallel', 'first', 'succeeded', outcome.attempts[0]?.durationMs, outcome.results.length, undefined]]);
    expect(await ledgerClasses(r.ledger)).toEqual([['parallel', 'succeeded', undefined, 'reservation_1']]);
  });

  test('a semantic query goes to Exa only, in the type of its fast mode, with highlights', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-success')], exa: [recorded('exa', 'search-success')] });
    const outcome = await r.policy.retrieve({ query: QUERY, purpose: 'semantic' }, liveContext());
    expect(r.exaWire.requests).toEqual([
      { endpoint: 'https://api.exa.ai/search', body: { query: QUERY, type: 'auto', contents: { highlights: true } } },
    ]);
    expect(r.parallelWire.requests).toHaveLength(0);
    expect(outcome.results.map((result) => [result.provider, result.captureType, result.contentHash])).toEqual([
      ['exa', 'search_excerpt', contentHashOf(outcome.results[0]?.snippet ?? '')],
      ['exa', 'search_excerpt', contentHashOf(outcome.results[1]?.snippet ?? '')],
    ]);
    expect(outcome.results.every((result) => result.retrievedAt >= '2026-11-28')).toBe(true);
    expect(await ledgerClasses(r.ledger)).toEqual([['exa', 'succeeded', undefined, 'reservation_1']]);
  });

  test('a 429 of Parallel that the live API answered makes the policy switch to Exa, and each call is one attempt', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-429')], exa: [recorded('exa', 'search-success')] });
    const outcome = await r.policy.retrieve({ query: QUERY }, liveContext());
    expect(classesOf(outcome.attempts)).toEqual([
      ['parallel', 'first', 'rate_limited', outcome.attempts[0]?.durationMs, undefined, undefined],
      ['exa', 'switch', 'succeeded', outcome.attempts[1]?.durationMs, 2, undefined],
    ]);
    expect(outcome.results.map((result) => result.provider)).toEqual(['exa', 'exa']);
    expect(await ledgerClasses(r.ledger)).toEqual([
      ['parallel', 'failed', 'rate_limited', 'reservation_1'],
      ['exa', 'succeeded', undefined, 'reservation_2'],
    ]);
  });

  test('a 503 of Parallel makes the policy switch to Exa', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-503')], exa: [recorded('exa', 'search-success')] });
    const outcome = await r.policy.retrieve({ query: QUERY }, liveContext());
    expect(outcome.attempts.map((attempt) => [attempt.provider, attempt.kind, attempt.outcome])).toEqual([
      ['parallel', 'first', 'provider_unavailable'],
      ['exa', 'switch', 'succeeded'],
    ]);
  });

  test('a timeout of Parallel makes the policy switch to Exa', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-timeout')], exa: [recorded('exa', 'search-success')] }, { parallelMs: 40 });
    const startedAt = Date.now();
    const outcome = await r.policy.retrieve({ query: QUERY }, liveContext());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40);
    expect(outcome.attempts.map((attempt) => [attempt.provider, attempt.kind, attempt.outcome, attempt.results])).toEqual([
      ['parallel', 'first', 'timeout', undefined],
      ['exa', 'switch', 'succeeded', 2],
    ]);
    expect(await ledgerClasses(r.ledger)).toEqual([
      ['parallel', 'failed', 'timeout', 'reservation_1'],
      ['exa', 'succeeded', undefined, 'reservation_2'],
    ]);
  });

  test('a 429 of Exa after a 429 of Parallel ends the retrieval with the error of Exa', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-429')], exa: [recorded('exa', 'search-429')] });
    const error = await rejectionOf(() => r.policy.retrieve({ query: QUERY }, liveContext()));
    expect([error.code, error.provider, error.retryAfterMs]).toEqual(['rate_limited', 'exa', undefined]);
    expect(error.message).toBe(
      'The provider answered 429: Your API key, team, or network exceeded its own rate limit — reduce your request rate. (tag RATE_LIMIT_EXCEEDED)',
    );
    expect(await ledgerClasses(r.ledger)).toEqual([
      ['parallel', 'failed', 'rate_limited', 'reservation_1'],
      ['exa', 'failed', 'rate_limited', 'reservation_2'],
    ]);
  });

  test('a 429 of Parallel that states a delay makes the policy wait for it and ask Parallel again', async () => {
    const ledger = new InMemoryProviderAttemptLedger();
    // The adapter states the delay of the header `retry-after` in milliseconds. The policy adds its jitter, and the
    // source of the test gives the half of the jitter each time.
    const parallelWire = wireOf<ParallelTransport>([
      json(429, { error: 'The rate limit of the account.' }, { 'retry-after': '0' }),
      recorded('parallel', 'search-success'),
    ]);
    const parallel = createParallelSearchProvider({
      apiKey: API_KEY,
      configuration: DOCUMENTED_PARALLEL_CONFIGURATION,
      ledger,
      fetch: parallelWire.fetch,
    });
    const exaWire = wireOf<ExaTransport>([recorded('exa', 'search-success')]);
    const exa = createExaSearchProvider({ apiKey: API_KEY, configuration: DOCUMENTED_EXA_CONFIGURATION, ledger, fetch: exaWire.fetch });
    const budget = budgetOf();
    const policy = createRetrievalPolicy({
      default: { name: 'parallel', search: parallel },
      complementary: { name: 'exa', search: exa },
      configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
      reserve: budget.reserve,
      random: () => 0.5,
    });
    const outcome = await policy.retrieve({ query: QUERY }, liveContext());
    expect(outcome.attempts.map((attempt) => [attempt.provider, attempt.kind, attempt.outcome, attempt.results, attempt.waitedMs])).toEqual([
      ['parallel', 'first', 'rate_limited', undefined, undefined],
      ['parallel', 'retry', 'succeeded', outcome.results.length, 250],
    ]);
    expect(outcome.results.length).toBeGreaterThan(0);
    expect(outcome.durationMs).toBeGreaterThanOrEqual(250);
    expect(exaWire.requests).toHaveLength(0);
    expect(await ledgerClasses(ledger)).toEqual([
      ['parallel', 'failed', 'rate_limited', 'reservation_1'],
      ['parallel', 'succeeded', undefined, 'reservation_2'],
    ]);
  });

  test('a request that Parallel refuses switches to Exa', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-422')], exa: [recorded('exa', 'search-success')] });
    const outcome = await r.policy.retrieve({ query: QUERY }, liveContext());
    expect(outcome.attempts.map(({ provider, kind, outcome }) => [provider, kind, outcome])).toEqual([
      ['parallel', 'first', 'provider_rejected'],
      ['exa', 'switch', 'succeeded'],
    ]);
    expect([r.parallelWire.requests.length, r.exaWire.requests.length]).toEqual([1, 1]);
    expect(await ledgerClasses(r.ledger)).toEqual([
      ['parallel', 'failed', 'provider_rejected', 'reservation_1'],
      ['exa', 'succeeded', undefined, 'reservation_2'],
    ]);
  });

  // [the answer of the first provider, the step that gives it, the code of the error of its adapter]
  const REFUSED_ANSWERS: readonly [string, (provider: 'parallel' | 'exa') => WireStep, ProviderErrorCode][] = [
    ['an answer with the status 401', (provider) => recorded(provider, 'search-401'), 'authentication_failed'],
    ['an answer with the status 400 or 422', (provider) => recorded(provider, provider === 'parallel' ? 'search-422' : 'search-400'), 'provider_rejected'],
    ['an answer with a status of success and a body of another form', () => json(200, { results: 'another form' }), 'invalid_response'],
  ];
  // Each code of the rule of the switch, through the adapters: the error of the adapter of the first provider has
  // that code, and the policy sends the same query to the other provider one time.
  for (const [first, other, purpose] of [
    ['parallel', 'exa', 'broad'],
    ['exa', 'parallel', 'semantic'],
  ] as const) {
    test.each(REFUSED_ANSWERS)(`with ${first} first, ${'%s'} makes the policy switch to ${other}`, async (_label, stepOf, code) => {
      const success = recorded(other, 'search-success');
      const r = liveRig(first === 'parallel' ? { parallel: [stepOf('parallel')], exa: [success] } : { parallel: [success], exa: [stepOf('exa')] });
      const outcome = await r.policy.retrieve({ query: QUERY, purpose }, liveContext());
      expect(outcome.attempts.map(({ provider, kind, outcome }) => [provider, kind, outcome])).toEqual([
        [first, 'first', code],
        [other, 'switch', 'succeeded'],
      ]);
      // Each result of the outcome comes from the other provider.
      expect([...new Set(outcome.results.map((result) => result.provider))]).toEqual([other]);
      expect([r.parallelWire.requests.length, r.exaWire.requests.length]).toEqual([1, 1]);
      expect(await ledgerClasses(r.ledger)).toEqual([
        [first, 'failed', code, 'reservation_1'],
        [other, 'succeeded', undefined, 'reservation_2'],
      ]);
    });
  }

  test('the policy reports refusals from both hosted adapters', async () => {
    const r = liveRig({
      parallel: [recorded('parallel', 'search-refused-results')],
      exa: [recorded('exa', 'search-refused-results')],
    });
    for (const purpose of ['broad', 'semantic'] as const) {
      const outcome = await r.policy.retrieve({ query: QUERY, purpose }, liveContext());
      expect([outcome.results.length, outcome.refused, outcome.duplicates]).toEqual([1, 2, 0]);
    }
    expect([r.parallelWire.requests.length, r.exaWire.requests.length]).toEqual([1, 1]);
  });

  test('both adapters use the host for an unstorable title and keep its passage', async () => {
    const pages = ['\u0000', '\ud800'].map((character, index) => ({
      url: `https://docs.example.org/source-${index}`,
      title: `Title with ${character} inside`,
      text: `Source passage ${index}.`,
    }));
    const r = liveRig({
      parallel: [json(200, { results: pages.map(({ url, title, text }) => ({ url, title, excerpts: [text] })) })],
      exa: [json(200, { results: pages.map(({ url, title, text }) => ({ url, title, highlights: [text] })) })],
    });
    for (const purpose of ['broad', 'semantic'] as const) {
      const outcome = await r.policy.retrieve({ query: QUERY, purpose }, liveContext());
      expect(outcome.results.map(({ title }) => title)).toEqual(['docs.example.org', 'docs.example.org']);
      const sources = outcome.results.map((result) => ({
        snapshot: excerptSnapshotOf(result, { runId: RUN_ID, retrievedAt: result.retrievedAt, provider: result.provider }, { provider: result.provider, operation: 'search' }),
        content: result.snippet,
      }));
      const empty = createEvidenceLedger({ runId: RUN_ID, question: QUERY, referenceTime: T0_TEXT });
      if (!empty.success) throw new Error(empty.error.message);
      const appended = appendBatch(empty.ledger, {
        id: 'batch_1',
        runId: RUN_ID,
        branchId: 'branch_1',
        sources,
        passages: sources.map(({ snapshot, content }, index) => ({ key: `p${index}`, sourceId: snapshot.id, text: content })),
        candidates: [],
      });
      expect(appended).toMatchObject({ success: true, accepted: { sources: 2, passages: 2 }, rejected: [] });
    }
  });

  test('a long query reaches Parallel cut at the limit of its adapter, and Exa with its full text', async () => {
    const long = 'x'.repeat(201);
    // The adapter of Parallel sends the first 200 code points of a query (T021). The adapter of Exa states no such
    // limit. The policy gives each adapter the request of the port as it is.
    const cut = liveRig({ parallel: [recorded('parallel', 'search-success')], exa: [] });
    await cut.policy.retrieve({ query: long }, liveContext());
    expect(cut.parallelWire.requests[0]?.body).toEqual({ search_queries: ['x'.repeat(200)], mode: 'fast' });
    const full = liveRig({ parallel: [recorded('parallel', 'search-503')], exa: [recorded('exa', 'search-success')] });
    await full.policy.retrieve({ query: long }, liveContext());
    expect(full.exaWire.requests[0]?.body).toEqual({ query: long, type: 'auto', contents: { highlights: true } });
  });

  test('a deeper mode for a material gap sends the deeper mode of each provider', async () => {
    const gap = 'The limits of the replication of sequences are not known.';
    const deep = liveRig({ parallel: [recorded('parallel', 'search-deep')], exa: [recorded('exa', 'search-empty')] });
    await deep.policy.retrieve({ query: QUERY, mode: 'deep', gap }, liveContext());
    expect(deep.parallelWire.requests[0]?.body).toEqual({ search_queries: [QUERY], mode: 'advanced' });
    const switched = liveRig({ parallel: [recorded('parallel', 'search-503')], exa: [json(200, EXA_DEEP_ANSWER)] });
    const outcome = await switched.policy.retrieve({ query: QUERY, mode: 'deep', gap }, liveContext());
    expect(switched.exaWire.requests[0]?.body).toEqual({ query: QUERY, type: 'deep', contents: { highlights: true } });
    expect(outcome.results.map((result) => [result.provider, result.publishedAt])).toEqual([['exa', '2026-11-20T00:00:00.000Z']]);
  });

  test('a critical gap that Parallel does not answer is hedged on Exa with the clock of the system', async () => {
    const r = liveRig({ parallel: [silent()], exa: [recorded('exa', 'search-success')] }, { hedgeDelayMs: 20 });
    const outcome = await r.policy.retrieve({ query: QUERY, critical: true }, liveContext());
    expect(outcome.attempts.map((attempt) => [attempt.provider, attempt.kind, attempt.outcome, attempt.results])).toEqual([
      ['exa', 'hedge', 'succeeded', 2],
      ['parallel', 'first', 'cancelled', undefined],
    ]);
    expect(outcome.results.map((result) => result.provider)).toEqual(['exa', 'exa']);
    expect(outcome.attempts[1]?.durationMs).toBeGreaterThanOrEqual(20);
    // The ledger lists the attempts in the order in which they started.
    expect(await ledgerClasses(r.ledger)).toEqual([
      ['parallel', 'failed', 'cancelled', 'reservation_1'],
      ['exa', 'succeeded', undefined, 'reservation_2'],
    ]);
  });

  test('a critical gap that is not slow needs no hedge', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-success')], exa: [recorded('exa', 'search-success')] }, { hedgeDelayMs: 60 });
    const outcome = await r.policy.retrieve({ query: QUERY, critical: true }, liveContext());
    expect(outcome.results.map((result) => result.provider).every((provider) => provider === 'parallel')).toBe(true);
    expect(r.exaWire.requests).toHaveLength(0);
  });

  test('the budget refuses the first call of a live deployment: no request leaves the process', async () => {
    const r = liveRig({ parallel: [recorded('parallel', 'search-success')], exa: [recorded('exa', 'search-success')] }, { refused: [true] });
    const outcome = await r.policy.retrieve({ query: QUERY }, liveContext());
    expect([outcome.refusedBy, outcome.results.length, outcome.attempts.length]).toEqual(['budget', 0, 0]);
    expect([r.parallelWire.requests.length, r.exaWire.requests.length, (await r.ledger.listAttempts(RUN_ID)).length]).toEqual([0, 0, 0]);
  });
});
