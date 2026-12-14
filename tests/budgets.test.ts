import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg, { type Pool } from 'pg';
import { createPrivateDatabase, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { migrate, PostgresRunStore, PostgresStore } from '../src/persistence/index';
import type { BudgetedProviderAttempts } from '../src/persistence/postgres/run-budget';
import { InMemoryProviderAttemptLedger, type ProviderAttempt } from '../src/providers/attempt-ledger';
import { createProviderCaller } from '../src/providers/call';
import { ProviderError } from '../src/providers/errors';
import {
  createExaSearchProvider,
  createParallelSearchProvider,
  DOCUMENTED_EXA_CONFIGURATION,
  DOCUMENTED_PARALLEL_CONFIGURATION,
  FIXTURE_PRICES,
  type CallContext,
  WRITER_BUDGETS,
  WRITER_CONTEXT_TOKENS,
  WRITER_SYSTEM,
  writerTask,
} from '../src/providers/index';
import { MEASURED_CEREBRAS_CONFIGURATION, promptTokensOf, reservationOf } from '../src/providers/cerebras/contract';
import {
  createRetrievalPolicy,
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  type RetrievalCall,
} from '../src/providers/retrieval/index';
import { finalizationReserveOf } from '../src/research/runs/index';
import { createResearchService } from '../src/service/index';
import { OPERATIONS_CONFIGURATION } from '../src/worker/settings';
import { searchBudgetOf } from '../src/worker/search-budget';

let database: PrivateDatabase;
let pool: Pool;
let store: PostgresStore;

const API_KEY = 'test-key-not-a-secret';

beforeAll(async () => {
  database = await createPrivateDatabase({ suffix: 'budgets' });
  pool = new pg.Pool({ connectionString: database.url });
  await migrate(pool);
  store = PostgresStore.open(pool);
}, 180_000);

afterAll(async () => {
  await pool?.end();
  await database?.close();
}, 180_000);

const openService = (): ReturnType<typeof createResearchService> =>
  createResearchService({ store: PostgresRunStore.open(pool), configuration: OPERATIONS_CONFIGURATION });

/**
 * A fast run that researches. Its limit of spend is the least limit of cost of a fast run with the default writer,
 * 66,000 micro-USD, unless `maxCostUsd` states another limit. Its limit of searches is `maxSearchRequests`.
 */
async function researching(maxSearchRequests = 24, maxCostUsd = 0.066): Promise<string> {
  const service = openService();
  const { id } = await service.createRun('budget-owner', {
    topic: 'What changed in search pricing?', depth: 'quick', idempotencyKey: randomUUID(),
    harness: { type: 'massively_parallel', maxCostUsd, maxSearchRequests },
  });
  await service.advanceRun(id, { to: 'researching' });
  return id;
}

/** The `ProviderError` of a call that must refuse. The call must throw a `ProviderError` and no other error. */
async function refusalOf(call: () => unknown): Promise<ProviderError> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      throw new Error(`The call threw ${String(error)} and not a ProviderError.`, { cause: error });
    }
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

function contextOf(runId: string): CallContext {
  return {
    runId, taskId: randomUUID(), traceId: randomUUID(), reservationId: randomUUID(),
    deadlineMs: Date.now() + 5_000, signal: new AbortController().signal,
  };
}

/**
 * A call of `operation` of the run `id` that reserves `costMicroUsd`, with the ledger that enforces the budget of the
 * run. An admitted call ends at once with the charge that it reserved.
 */
async function callOf(id: string, operation: 'plan' | 'synthesize', costMicroUsd: number): Promise<'admitted' | 'refused'> {
  const ledger = store.providerAttempts.budgeted(Date.now);
  const startedAtMs = Date.now();
  try {
    const { id: attemptId } = await ledger.startAttempt({
      ...contextOf(id), provider: 'fixture', operation, startedAtMs, timeoutMs: 5_000,
      reservation: { requests: 1, costMicroUsd },
    });
    await ledger.finishAttempt(attemptId, { status: 'succeeded', endedAtMs: startedAtMs, charge: { kind: 'reported', costMicroUsd } });
    return 'admitted';
  } catch (error) {
    if (!(error instanceof ProviderError) || error.detail !== 'run_budget') throw error;
    expect(error.sent).toBe(false);
    return 'refused';
  }
}

function scriptedSearch(costMicroUsd: number, fail = false) {
  const ledger = store.providerAttempts.budgeted(Date.now);
  const call = createProviderCaller({ ledger });
  const sent: CallContext[] = [];
  const failure = new ProviderError('provider_unavailable', {
    provider: 'fixture', operation: 'search', sent: true, message: 'The scripted provider did not answer.',
  });
  const policy = createRetrievalPolicy({
    default: {
      name: 'fixture',
      search: {
        search: (_request, context) => call(context, {
          provider: 'fixture', operation: 'search', reservation: { costMicroUsd, requests: 1 },
        }, async () => {
          sent.push(context);
          if (fail) throw failure;
          return { value: [], reportedCostMicroUsd: costMicroUsd };
        }),
      },
    },
    configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
    sleep: async () => undefined,
    reserve: (_call, context) => ledger.reserveSearch({ ...context, reservationId: randomUUID() }, { provider: 'fixture', costMicroUsd }),
    release: ledger.releaseSearch,
  });
  return { policy, ledger, sent, failure };
}

test('recorded spend, pending reservations and uncertain charges refuse the first call', async () => {
  const id = await researching();
  const { policy, ledger, sent } = scriptedSearch(1_001);
  const startedAtMs = Date.now();
  const pending = await store.providerAttempts.startAttempt({
    ...contextOf(id), provider: 'fixture', operation: 'plan', startedAtMs, timeoutMs: 5_000,
    reservation: { requests: 1, costMicroUsd: 4_000 },
  });
  const uncertain = await store.providerAttempts.startAttempt({
    ...contextOf(id), provider: 'fixture', operation: 'analyze', startedAtMs, timeoutMs: 5_000,
    reservation: { requests: 1, costMicroUsd: 3_000 },
  });
  const reported = await store.providerAttempts.startAttempt({
    ...contextOf(id), provider: 'fixture', operation: 'classify', startedAtMs, timeoutMs: 5_000,
    reservation: { requests: 1, costMicroUsd: 2_000 },
  });
  await ledger.finishAttempt(uncertain.id, {
    status: 'failed', endedAtMs: startedAtMs,
    charge: { kind: 'uncertain', costMicroUsd: 3_000 },
    error: { code: 'timeout', message: 'Unknown charge', sent: true, retryable: true },
  });
  await ledger.finishAttempt(reported.id, {
    status: 'succeeded', endedAtMs: startedAtMs, charge: { kind: 'reported', costMicroUsd: 2_000 },
  });
  expect(await policy.retrieve({ query: 'search pricing' }, contextOf(id))).toMatchObject({ refusedBy: 'budget', results: [], attempts: [] });
  expect(sent).toHaveLength(0);
  expect(await ledger.summarize(id)).toMatchObject({ reportedCostMicroUsd: 2_000, uncertainCostMicroUsd: 3_000, pendingReservationMicroUsd: 4_000 });

  await ledger.finishAttempt(pending.id, { status: 'succeeded', endedAtMs: startedAtMs, charge: { kind: 'estimated', costMicroUsd: 3_999 } });
  expect((await policy.retrieve({ query: 'search pricing' }, contextOf(id))).attempts).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test('spend refuses a retry and retrieval returns the error of the last call', async () => {
  const id = await researching();
  const { policy, ledger, sent, failure } = scriptedSearch(6_000, true);
  await expect(policy.retrieve({ query: 'search pricing' }, contextOf(id))).rejects.toMatchObject({
    code: failure.code, message: failure.message, provider: failure.provider, sent: true,
  });
  expect(sent).toHaveLength(1);
  const attempts = await ledger.listAttempts(id);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    reservationId: sent[0].reservationId, status: 'failed', charge: { kind: 'uncertain', costMicroUsd: 6_000 },
  });
});

test('concurrent branches share the search count and the reservation identifies the ledger attempt', async () => {
  const id = await researching(1);
  const { policy, ledger, sent } = scriptedSearch(1_000);
  const results = await Promise.all(['first', 'second', 'third'].map((query) => policy.retrieve({ query }, contextOf(id))));
  expect(results.filter((result) => result.refusedBy === 'budget')).toHaveLength(2);
  expect(sent).toHaveLength(1);
  const attempts = await ledger.listAttempts(id);
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    reservationId: sent[0].reservationId, taskId: sent[0].taskId, status: 'succeeded',
  });
});

test('the ledger knows a reservation of the budget by its handle, and an attempt that made no reservation is not one', async () => {
  const id = await researching();
  const startedAtMs = Date.now();
  // The ledger alone starts a search with a handle of its own. The budget made no reservation for that handle.
  const free = await store.providerAttempts.startAttempt({
    ...contextOf(id), provider: 'fixture', operation: 'search', startedAtMs, timeoutMs: 5_000,
    reservation: { requests: 1, costMicroUsd: 1_000 },
  });
  expect(await store.providerAttempts.hasSearchReservation(id, free.reservationId)).toBe(false);
  // The hook of the budget reserves a search. Its handle is a reservation of the budget.
  const reserved = await store.providerAttempts.budgeted(Date.now).reserveSearch(contextOf(id), { provider: 'fixture', costMicroUsd: 1_000 });
  expect(reserved).toBeDefined();
  expect(await store.providerAttempts.hasSearchReservation(id, reserved as string)).toBe(true);
});

test('the research leaves the reserve of the report, and the writer gets the rest of the limit of the run', async () => {
  const id = await researching();
  const ledger = store.providerAttempts.budgeted(Date.now);
  // The limit is 66,000 micro-USD. The report keeps 56,000, so the research spends at most 10,000. No writer calls
  // while the run researches.
  expect([await callOf(id, 'plan', 10_001), await callOf(id, 'plan', 10_000), await callOf(id, 'synthesize', 1)]).toEqual(['refused', 'admitted', 'refused']);
  await openService().stopResearch(id, { reason: 'sufficient' });
  // The writer reserves more than its own part of the reserve, 38,000. It gets the rest of the limit of the run, and
  // no research call follows the end of the research.
  expect([await callOf(id, 'plan', 1), await callOf(id, 'synthesize', 56_001), await callOf(id, 'synthesize', 56_000)]).toEqual(['refused', 'refused', 'admitted']);
  expect(await ledger.summarize(id)).toMatchObject({ reportedCostMicroUsd: 66_000, pendingReservationMicroUsd: 0 });
});

test('after the research spends all that it may spend, the call of the writer is admitted at the budgets of its mode, and so are the checks of its report', async () => {
  const id = await researching();
  const { run } = await openService().loadRun(id);
  const { writerCostUsd, verificationCostUsd } = finalizationReserveOf(run);
  const reserve = Math.round((writerCostUsd + verificationCostUsd) * 1_000_000);
  const limit = Math.round(run.configuration.limits.maxCostUsd * 1_000_000);
  // The research spends all that it may spend: the limit less the reserve of the report.
  expect([await callOf(id, 'plan', limit - reserve + 1), await callOf(id, 'plan', limit - reserve)]).toEqual(['refused', 'admitted']);
  // The stop starts the synthesis of the report.
  await openService().stopResearch(id, { reason: 'sufficient' });
  // The reservation that the adapter of the research model makes for the call of the writer: its system message, the
  // evidence of a context that fills the budget of its mode, its task and the limit of the completion tokens.
  const messages = [
    { role: 'system' as const, content: WRITER_SYSTEM },
    { role: 'user' as const, content: `${'x'.repeat(WRITER_CONTEXT_TOKENS.fast * 3)}\n${writerTask('fast')}` },
  ];
  const reservation = reservationOf(promptTokensOf(messages, {}), WRITER_BUDGETS.fast, MEASURED_CEREBRAS_CONFIGURATION.prices);
  expect(reservation.costMicroUsd).toBeLessThanOrEqual(Math.round(writerCostUsd * 1_000_000));
  expect(await callOf(id, 'synthesize', reservation.costMicroUsd)).toBe('admitted');
  await openService().advanceRun(id, { to: 'verifying' });
  // The checks of the report cost the reserve of the verification. A check is admitted while that reserve is whole.
  const checks = Math.round(verificationCostUsd * 1_000_000);
  expect((await attemptOf(contextOf(id), 'analyze', checks)).status).toBe('pending');
  expect(await store.providerAttempts.budgeted(Date.now).summarize(id)).toMatchObject({
    reportedCostMicroUsd: (limit - reserve) + reservation.costMicroUsd, pendingReservationMicroUsd: checks,
  });
});

test('a reservation that ended before its request counts no search, as a call that sent no request', async () => {
  const id = await researching(2);
  const ledger = store.providerAttempts.budgeted(Date.now);
  const startedAtMs = Date.now();
  const reserve = async (): Promise<{ context: CallContext; reservationId: string | undefined }> => {
    const context = contextOf(id);
    return { context, reservationId: await ledger.reserveSearch(context, { provider: 'fixture', costMicroUsd: 100 }) };
  };
  const claim = (context: CallContext): Promise<ProviderAttempt> =>
    ledger.startAttempt({
      ...context, provider: 'fixture', operation: 'search', startedAtMs, timeoutMs: 5_000,
      reservation: { costMicroUsd: 100, requests: 1 },
    });
  // The reservation of a search that did not start ends. It counts no search. Its handle names no attempt that a
  // call can start.
  const released = await reserve();
  await ledger.releaseSearch(released.context, released.context.reservationId);
  expect((await refusalOf(() => claim(released.context))).detail).toBe('run_budget');
  // This call ended before its request left the process. It counts no search.
  const unsent = await reserve();
  await ledger.finishAttempt((await claim(unsent.context)).id, {
    status: 'failed', endedAtMs: startedAtMs, charge: { kind: 'none', costMicroUsd: 0 },
    error: { code: 'cancelled', message: 'The call was cancelled before its request.', sent: false, retryable: false },
  });
  // The two searches that the limit permits get a handle, and a fifth reservation gets none.
  const first = await reserve();
  const second = await reserve();
  expect([released.reservationId, unsent.reservationId, first.reservationId, second.reservationId].every((handle) => handle !== undefined)).toBe(true);
  expect((await reserve()).reservationId).toBeUndefined();
  // Each handle names the attempt of its call in the ledger.
  const claimed = await Promise.all([claim(first.context), claim(second.context)]);
  expect(claimed.map((attempt) => attempt.reservationId)).toEqual([first.context.reservationId, second.context.reservationId]);
  // A handle names one attempt. A second call with it is refused.
  expect((await refusalOf(() => claim(first.context))).detail).toBe('run_budget');
  expect((await ledger.listAttempts(id)).map((attempt) => attempt.status)).toEqual(['failed', 'failed', 'pending', 'pending']);
  // The reservations of the two calls in flight are pending. No attempt names a model, so the usage has no model.
  expect((await openService().getRun('budget-owner', id)).usage).toEqual({
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0, pendingReservationCostUsd: 0.0002, sources: 0, models: {},
    breakdown: [{
      provider: 'fixture', operation: 'search', attempts: 4, succeeded: 0, failed: 2,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0, pendingReservationCostUsd: 0.0002,
    }],
  });
});

test('a ledger that cannot record a reservation refuses the search before its request, and the error names the cause', async () => {
  const id = await researching();
  const cause = new Error('connection reset');
  const ledger: BudgetedProviderAttempts = {
    ...store.providerAttempts.budgeted(Date.now),
    reserveSearch: async () => {
      throw cause;
    },
  };
  const hooks = searchBudgetOf(ledger, { mode: 'live', environment: 'test', ledger, now: Date.now });
  const call: RetrievalCall = { provider: 'fixture', kind: 'first', purpose: 'broad', request: { query: 'search pricing', mode: 'fast' } };
  const error = await refusalOf(() => hooks.reserve(call, contextOf(id)));
  expect([error.code, error.sent, error.cause]).toEqual(['ledger_unavailable', false, cause]);
  expect(error.message).toContain('the adapter did not call the provider: connection reset');
  expect(await ledger.listAttempts(id)).toEqual([]);
});

test('a provider timeout expires after the UTC clock moves backwards', async () => {
  let utc = Date.now();
  const call = createProviderCaller({ ledger: new InMemoryProviderAttemptLedger(), now: () => utc });
  const result = call({ ...contextOf('timer-test'), deadlineMs: utc + 500 }, {
    provider: 'fixture', operation: 'plan', reservation: { requests: 1, costMicroUsd: 500 }, timeoutMs: 20,
  }, async () => {
    utc -= 10_000;
    return new Promise<never>(() => undefined);
  });
  await expect(result).rejects.toMatchObject({ code: 'timeout', sent: true });
});

test('search reservations use the configured provider, mode and result limit', async () => {
  const id = await researching();
  const ledger = store.providerAttempts.budgeted(Date.now);
  const parallel = DOCUMENTED_PARALLEL_CONFIGURATION;
  const exa = DOCUMENTED_EXA_CONFIGURATION;
  const hooks = searchBudgetOf(ledger, {
    mode: 'live', environment: 'test', ledger, now: Date.now,
    parallelConfiguration: {
      ...parallel, limits: { ...parallel.limits, maxResults: 4 },
      prices: { ...parallel.prices, includedResults: 2, additionalResultMicroUsd: 200, searchRequestMicroUsd: { [parallel.modes.deep]: 6_000 } },
    },
    exaConfiguration: {
      ...exa, prices: { ...exa.prices, includedResults: 4, searchRequestMicroUsd: { [exa.modes.fast]: 1_000 } },
    },
  });
  const request = { query: 'search pricing' };
  await hooks.reserve({ provider: 'parallel', kind: 'first', purpose: 'broad', request: { ...request, mode: 'deep', maxResults: 10 } }, contextOf(id));
  await hooks.reserve({ provider: 'exa', kind: 'switch', purpose: 'semantic', request }, contextOf(id));
  expect(await ledger.listAttempts(id)).toMatchObject([
    { provider: 'parallel', model: parallel.modes.deep, reservation: { costMicroUsd: 6_400 } },
    { provider: 'exa', model: exa.modes.fast, reservation: { costMicroUsd: 1_000 } },
  ]);
});

test('a search of the fixture mode reserves the price of one search call of the fixtures, and the error of the ledger passes unchanged', async () => {
  const id = await researching();
  const ledger = store.providerAttempts.budgeted(Date.now);
  const hooks = searchBudgetOf(ledger, { mode: 'fixture', environment: 'test', ledger, now: Date.now });
  const call: RetrievalCall = { provider: 'fixture', kind: 'first', purpose: 'broad', request: { query: 'search pricing' } };
  await hooks.reserve(call, contextOf(id));
  expect(await ledger.listAttempts(id)).toMatchObject([
    { provider: 'fixture', operation: 'search', status: 'pending', reservation: { costMicroUsd: FIXTURE_PRICES.searchCallMicroUsd, requests: 1 } },
  ]);
  // The call ended before its reservation. The error of the ledger is the error of the hook: the hooks wrap no error
  // of a provider.
  const controller = new AbortController();
  controller.abort();
  const error = await refusalOf(() => hooks.reserve(call, { ...contextOf(id), signal: controller.signal }));
  expect([error.code, error.sent, error.message, error.cause]).toEqual(['cancelled', false, 'The search ended before it started.', undefined]);
  expect(await ledger.listAttempts(id)).toHaveLength(1);
});

test('a search whose deadline passed gets no reservation: the hook refuses it before its request, and the ledger records nothing', async () => {
  const id = await researching();
  const ledger = store.providerAttempts.budgeted(Date.now);
  const hooks = searchBudgetOf(ledger, { mode: 'fixture', environment: 'test', ledger, now: Date.now });
  const call: RetrievalCall = { provider: 'fixture', kind: 'first', purpose: 'broad', request: { query: 'search pricing' } };
  // The signal of the call is not aborted. Its deadline alone refuses the call.
  const late = { ...contextOf(id), deadlineMs: Date.now() - 1 };
  const error = await refusalOf(() => hooks.reserve(call, late));
  expect(late.signal.aborted).toBe(false);
  expect([error.code, error.sent, error.message]).toEqual(['timeout', false, 'The search ended before it started.']);
  expect(await ledger.listAttempts(id)).toEqual([]);
  expect((await openService().getRun('budget-owner', id)).usage.pendingReservationCostUsd).toBe(0);
});

test('a search that ends before its attempt ends its reservation: the ledger keeps no reservation in flight', async () => {
  // The policy reserves the estimate of the search before the call. The caller cancels the call before its attempt
  // starts, so the call makes no request and no attempt. The hook of the release ends the reservation.
  const id = await researching();
  const ledger = store.providerAttempts.budgeted(Date.now);
  const hooks = searchBudgetOf(ledger, { mode: 'fixture', environment: 'test', ledger, now: Date.now });
  const call = createProviderCaller({ ledger });
  const controller = new AbortController();
  const policy = createRetrievalPolicy({
    default: {
      name: 'fixture',
      search: {
        search: (_request, context) => {
          controller.abort();
          return call(context, {
            provider: 'fixture', operation: 'search', reservation: { costMicroUsd: FIXTURE_PRICES.searchCallMicroUsd, requests: 1 },
          }, async () => ({ value: [], reportedCostMicroUsd: FIXTURE_PRICES.searchCallMicroUsd }));
        },
      },
    },
    configuration: ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
    sleep: async () => undefined,
    reserve: hooks.reserve,
    release: hooks.release,
  });
  // A call that someone cancelled gets no new attempt: the retrieval ends with the error of that call.
  await expect(policy.retrieve({ query: 'search pricing' }, { ...contextOf(id), signal: controller.signal }))
    .rejects.toMatchObject({ code: 'cancelled', sent: false });
  expect(await ledger.listAttempts(id)).toMatchObject([
    {
      provider: 'fixture', operation: 'search', status: 'failed', charge: { kind: 'none', costMicroUsd: 0 },
      error: { code: 'cancelled', sent: false },
    },
  ]);
  // The reservation ended, so the usage of the run has no reservation in flight.
  expect((await openService().getRun('budget-owner', id)).usage.pendingReservationCostUsd).toBe(0);
});

test('after the research of the run ends, a search gets no reservation, and a search attempt is refused', async () => {
  const id = await researching();
  const ledger = store.providerAttempts.budgeted(Date.now);
  // This reservation is in flight when the research of the run ends.
  const inFlight = contextOf(id);
  expect(await ledger.reserveSearch(inFlight, { provider: 'fixture', costMicroUsd: 1_000 })).toBe(inFlight.reservationId);
  await openService().stopResearch(id, { reason: 'sufficient' });
  const claim = (context: CallContext): Promise<ProviderAttempt> =>
    ledger.startAttempt({
      ...context, provider: 'fixture', operation: 'search', startedAtMs: Date.now(), timeoutMs: 5_000,
      reservation: { costMicroUsd: 1_000, requests: 1 },
    });
  // The call that reserved before the end, and a call without a reservation: the ledger records no attempt.
  for (const context of [inFlight, contextOf(id)]) {
    const error = await refusalOf(() => claim(context));
    expect([error.code, error.sent, error.detail]).toEqual(['provider_rejected', false, 'run_budget']);
  }
  expect(await ledger.reserveSearch(contextOf(id), { provider: 'fixture', costMicroUsd: 1_000 })).toBeUndefined();
  // The ledger has the one reservation of before the end. Its call makes no request, so it ends.
  expect((await ledger.listAttempts(id)).map((attempt) => [attempt.reservationId, attempt.status])).toEqual([[inFlight.reservationId, 'pending']]);
  await ledger.releaseSearch(inFlight, inFlight.reservationId);
  expect((await ledger.listAttempts(id)).map((attempt) => [attempt.status, attempt.charge?.kind])).toEqual([['failed', 'none']]);
});

/** A fast run that is in verification. Its limit of spend is 66,000 micro-USD, and its reserve of verification is 18,000. */
async function verifying(): Promise<string> {
  const id = await researching();
  await openService().stopResearch(id, { reason: 'sufficient' });
  await openService().advanceRun(id, { to: 'verifying' });
  return id;
}

/** Starts an attempt of `operation` that reserves `costMicroUsd`, with the ledger that enforces the budget. */
const attemptOf = (context: CallContext, operation: 'judge' | 'analyze' | 'synthesize' | 'plan', costMicroUsd: number): Promise<ProviderAttempt> =>
  store.providerAttempts.budgeted(Date.now).startAttempt({
    ...context, provider: 'fixture', operation, startedAtMs: Date.now(), timeoutMs: 5_000,
    reservation: { costMicroUsd, requests: 1 },
  });

test('a call of the decision provider in verification is admitted, the escalation to the research model is admitted, and a call of the research is refused', async () => {
  const id = await verifying();
  // The checks of the claims of the report spend the reserve of the verification. They protect no part of it after them.
  const judge = await attemptOf(contextOf(id), 'judge', 1_000);
  const escalation = await attemptOf(contextOf(id), 'analyze', 1_000);
  expect([judge.status, escalation.status]).toEqual(['pending', 'pending']);
  // A call of the research, as a plan, belongs to no verification. The ledger records no attempt.
  const error = await refusalOf(() => attemptOf(contextOf(id), 'plan', 1_000));
  expect([error.code, error.sent, error.detail]).toEqual(['provider_rejected', false, 'run_budget']);
  expect((await store.providerAttempts.listAttempts(id)).map((attempt) => attempt.operation)).toEqual(['judge', 'analyze']);
});

test('the same call of the decision provider in a terminal status of the run is refused, and the ledger records no attempt', async () => {
  const id = await verifying();
  await openService().advanceRun(id, { to: 'failed', reason: 'The test ends the run.' });
  const error = await refusalOf(() => attemptOf(contextOf(id), 'judge', 1_000));
  expect([error.code, error.sent, error.detail]).toEqual(['provider_rejected', false, 'run_budget']);
  expect(await store.providerAttempts.listAttempts(id)).toEqual([]);
});

test('a call of the verification that costs more than the spend left is refused, and a repair of the writer must leave the reserve of the verification whole', async () => {
  // A check of 18,000 leaves 48,000 of the limit. A check of 49,000 costs more than that, and one of 48,000 is the last that fits.
  const id = await verifying();
  await attemptOf(contextOf(id), 'judge', 18_000);
  const refused = await refusalOf(() => attemptOf(contextOf(id), 'judge', 49_000));
  expect([refused.code, refused.detail]).toEqual(['provider_rejected', 'run_budget']);
  expect((await attemptOf(contextOf(id), 'judge', 48_000)).status).toBe('pending');
  expect(await refusalOf(() => attemptOf(contextOf(id), 'judge', 1))).toMatchObject({ detail: 'run_budget' });
  // A new call of the writer is the repair of a statement that the checks found. It leaves the 18,000 of the reserve of the verification for the checks of its draft: a repair of 48,000 fits, and one of 49,000 does not.
  const other = await verifying();
  expect((await attemptOf(contextOf(other), 'synthesize', 48_000)).status).toBe('pending');
  const late = await refusalOf(() => attemptOf(contextOf(other), 'synthesize', 49_000));
  expect([late.code, late.detail]).toEqual(['provider_rejected', 'run_budget']);
  expect((await store.providerAttempts.listAttempts(other)).map((attempt) => attempt.reservation.costMicroUsd)).toEqual([48_000]);
});

test('a reservation waits for the lock of the budget of its run', async () => {
  const id = await researching();
  const holder = await pool.connect();
  const lock = "select pg_advisory_xact_lock(hashtextextended('run-budget:' || $1::text, 0))";
  try {
    await holder.query('begin');
    await holder.query(lock, [id]);
    let booked = false;
    const reserving = store.providerAttempts.budgeted(Date.now)
      .reserveSearch(contextOf(id), { provider: 'fixture', costMicroUsd: 1_000 })
      .then((reservationId) => {
        booked = true;
        return reservationId;
      });
    await Bun.sleep(150);
    expect(booked).toBe(false);
    await holder.query('rollback');
    // The reservation starts when the other connection releases the lock.
    expect(await reserving).toBeDefined();
    expect((await store.providerAttempts.listAttempts(id)).map((attempt) => attempt.status)).toEqual(['pending']);
    // A change of the status of the run takes the same lock, so no call starts after the run left its stage.
    await holder.query('begin');
    await holder.query(lock, [id]);
    let changed = false;
    const stopping = openService().stopResearch(id, { reason: 'sufficient' }).then(() => {
      changed = true;
    });
    await Bun.sleep(150);
    expect(changed).toBe(false);
    await holder.query('rollback');
    await stopping;
    expect((await openService().getRun('budget-owner', id)).status).toBe('synthesizing');
  } finally {
    holder.release();
  }
});

test('admissions that wait for the lock of the budget decide on the reservations that the admissions before them commit', async () => {
  // The limit leaves 10,000 micro-USD to the research of the run (66,000 less the reserve of 56,000). A reservation of
  // 3,000 takes 3,000 of it, so the budget admits three. Eight reservations wait for a holder of the lock. Each one
  // reads the state after it has the lock, so it counts the reservations that the ones before it committed.
  const id = await researching(24);
  const ledger = store.providerAttempts.budgeted(Date.now);
  const holder = await pool.connect();
  const lock = "select pg_advisory_xact_lock(hashtextextended('run-budget:' || $1::text, 0))";
  const waitingForTheLock = async (count: number): Promise<void> => {
    // The holder of the lock counts the reservations that wait for it: each one has a lock of the budget that it does not hold.
    const limit = Date.now() + 10_000;
    for (;;) {
      const { rows: [{ waiting }] } = await holder.query<{ waiting: number }>(
        "select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted",
      );
      if (waiting >= count) return;
      if (Date.now() > limit) throw new Error(`${waiting} of ${count} reservations wait for the lock of the budget.`);
      await Bun.sleep(20);
    }
  };
  try {
    await holder.query('begin');
    await holder.query(lock, [id]);
    const reserving = Array.from({ length: 8 }, () => ledger.reserveSearch(contextOf(id), { provider: 'fixture', costMicroUsd: 3_000 }));
    await waitingForTheLock(8);
    await holder.query('commit');
    const handles = await Promise.all(reserving);
    expect(handles.filter((handle) => handle !== undefined)).toHaveLength(3);
    expect((await ledger.listAttempts(id)).map((attempt) => [attempt.status, attempt.reservation.costMicroUsd]))
      .toEqual([['pending', 3_000], ['pending', 3_000], ['pending', 3_000]]);
  } finally {
    await holder.query('rollback').catch(() => undefined);
    holder.release();
  }
});

/** A transport that gives a recorded answer of a search provider, and keeps the body of each request. */
function recordedAnswers(provider: 'parallel' | 'exa', name: string): { fetch: typeof fetch; requests: unknown[] } {
  const recorded = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', provider, `${name}.json`), 'utf8')) as {
    response: { status: number; headers?: Record<string, string>; body: unknown };
  };
  const requests: unknown[] = [];
  const transport = async (_endpoint: string, init: RequestInit): Promise<Response> => {
    requests.push(JSON.parse(String(init.body)));
    const { status, headers, body } = recorded.response;
    return new Response(JSON.stringify(body), { status, headers });
  };
  return { fetch: transport as typeof fetch, requests };
}

test('the estimate of the hook is the reservation that the adapter of each search provider records', async () => {
  // The ledger gives the reservation of a handle to the attempt of the call only when the adapter reserves the same
  // amounts, the same provider and the same model. Another estimate refuses the call before its request.
  const id = await researching(24, 0.1);
  const ledger = store.providerAttempts.budgeted(Date.now);
  const hooks = searchBudgetOf(ledger, { mode: 'live', environment: 'test', ledger, now: Date.now });
  const parallelWire = recordedAnswers('parallel', 'search-max-results');
  const exaWire = recordedAnswers('exa', 'search-success');
  const parallel = createParallelSearchProvider({ apiKey: API_KEY, configuration: DOCUMENTED_PARALLEL_CONFIGURATION, ledger, fetch: parallelWire.fetch });
  const exa = createExaSearchProvider({ apiKey: API_KEY, configuration: DOCUMENTED_EXA_CONFIGURATION, ledger, fetch: exaWire.fetch });
  const policy = createRetrievalPolicy({
    default: { name: 'parallel', search: parallel },
    complementary: { name: 'exa', search: exa },
    configuration: DOCUMENTED_RETRIEVAL_CONFIGURATION,
    reserve: hooks.reserve,
    release: hooks.release,
  });
  const query = 'search pricing';
  const outcomes = [
    // The maximum of results is 20. The price has the request and the 10 results above the included ones.
    await policy.retrieve({ query, maxResults: 20 }, contextOf(id)),
    // The type of the fast mode of Exa, without a maximum: the price of the request.
    await policy.retrieve({ query, purpose: 'semantic' }, contextOf(id)),
    // The deeper mode of Parallel for a material gap.
    await policy.retrieve({ query, mode: 'deep', gap: 'The price of a search of 20 results is not known.' }, contextOf(id)),
  ];
  expect(outcomes.map((outcome) => outcome.attempts.map((attempt) => [attempt.provider, attempt.outcome]))).toEqual([
    [['parallel', 'succeeded']],
    [['exa', 'succeeded']],
    [['parallel', 'succeeded']],
  ]);
  expect(await ledger.listAttempts(id)).toMatchObject([
    { provider: 'parallel', model: 'fast', status: 'succeeded', reservation: { costMicroUsd: 11_000, requests: 1 } },
    { provider: 'exa', model: 'auto', status: 'succeeded', reservation: { costMicroUsd: 7_000, requests: 1 } },
    { provider: 'parallel', model: 'advanced', status: 'succeeded', reservation: { costMicroUsd: 5_000, requests: 1 } },
  ]);
  expect([parallelWire.requests, exaWire.requests].map((requests) => requests.length)).toEqual([2, 1]);
  // A handle of another price names no attempt of the call. The ledger refuses the call before its request, and the
  // caller of the provider gives that refusal as the cause of its error. A handle of the same price under another
  // name of a model names no attempt either.
  const stale = contextOf(id);
  await ledger.reserveSearch(stale, { provider: 'parallel', model: 'fast', costMicroUsd: 1_000 });
  const refused = await refusalOf(() => parallel.search({ query, maxResults: 20 }, stale));
  const cause = refused.cause as ProviderError;
  expect([refused.code, refused.sent, cause.code, cause.detail, refused.attemptId]).toEqual([
    'ledger_unavailable', false, 'provider_rejected', 'run_budget', undefined,
  ]);
  expect(parallelWire.requests).toHaveLength(2);
  const otherModel = contextOf(id);
  await ledger.reserveSearch(otherModel, { provider: 'exa', model: 'fast', costMicroUsd: 7_000 });
  const refusedToo = await refusalOf(() => exa.search({ query }, otherModel));
  expect([(refusedToo.cause as ProviderError).detail, exaWire.requests.length]).toEqual(['run_budget', 1]);
});
