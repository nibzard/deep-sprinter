// ABOUTME: Tests of the Perplexity decision adapter (spec.md §15) and of the limiter of the rate of a provider, against a stub server that replays recorded answers.
// ABOUTME: They prove the endpoint and the key, the named model, the thresholds by decision type, the ledger at the price list, the errors of the provider and the limit of the rate.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deploymentConfiguration } from '../src/api/configuration';
import {
  InMemoryProviderAttemptLedger,
  MEASURED_JEV_CALIBRATION,
  MEASURED_PERPLEXITY_CALIBRATION,
  MEASURED_PERPLEXITY_CONFIGURATION,
  MEASURED_PERPLEXITY_ITEMS_PER_REQUEST,
  PERPLEXITY_DECIDER,
  PERPLEXITY_MODELS,
  PERPLEXITY_PROVIDER,
  PERPLEXITY_RATE,
  PROVIDER_LIMITS,
  ProviderError,
  createPerplexityDecisionProvider,
  createRateLimiter,
  perplexityModelOf,
  unknownPerplexityModelMessage,
  type CallContext,
  type RateLimiter,
} from '../src/providers/index';
import { makeProviders } from '../src/worker/providers';

const FIXTURES = join(import.meta.dir, 'fixtures', 'perplexity');
const RUN_ID = 'run_perplexity_test';
const KEY = 'pplx-test-key-of-the-adapter-test-0001';

interface Recorded {
  readonly request: { readonly path: string; readonly body: { readonly state: unknown; readonly questions: Record<string, unknown> } };
  readonly response: { readonly status: number; readonly headers: Record<string, string>; readonly body: unknown };
}

function fixture(name: string): Recorded {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as Recorded;
}

function replay(name: string, change: (body: Record<string, unknown>) => void = () => undefined): Response {
  const { response } = fixture(name);
  const body = structuredClone(response.body) as Record<string, unknown>;
  change(body);
  return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
}

interface Seen {
  readonly path: string;
  readonly authorization: string | null;
  readonly xApiKey: string | null;
  readonly body: Record<string, unknown>;
  /** The time of the arrival, in the milliseconds of the clock of the test. */
  readonly at: number;
}

type Handler = (seen: Seen) => Response;

/** One stub server on this machine that stands in for the endpoint of the decisions of Perplexity. */
function stubDecisions(handler: Handler) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const entry: Seen = {
        path: new URL(request.url).pathname,
        authorization: request.headers.get('authorization'),
        xApiKey: request.headers.get('x-api-key'),
        body: (await request.json()) as Record<string, unknown>,
        at: performance.now(),
      };
      seen.push(entry);
      return handler(entry);
    },
  });
  servers.push(server);
  return { seen };
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function context(): CallContext {
  return { runId: RUN_ID, taskId: 'task_1', traceId: 'trace_1', deadlineMs: Date.now() + 60_000, reservationId: 'reservation_1', signal: new AbortController().signal };
}

function thrownBy(make: () => unknown): ProviderError {
  try {
    make();
  } catch (error) {
    return error as ProviderError;
  }
  throw new Error('The construction did not throw.');
}

async function errorOf(work: () => Promise<unknown>): Promise<ProviderError> {
  try {
    await work();
  } catch (error) {
    return error as ProviderError;
  }
  throw new Error('The call did not throw.');
}

/** An answer to each question of a request: `no` 0.1 to a noul, and `supports` 0.9 to a choice. */
function generic(seen: Seen): Response {
  const questions = seen.body.questions as Record<string, { readonly type: string }>;
  const answers = Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [id, question.type === 'noul' ? { type: 'noul', noul: 0.1 } : { type: 'choice', choice: 'supports', probabilities: { supports: 0.9, contradicts: 0.05, insufficient: 0.05 } }]),
  );
  return new Response(JSON.stringify({ model: PERPLEXITY_DECIDER, answers, usage: { input_tokens: 100 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}

const claims = (count: number) => Array.from({ length: count }, (_, index) => ({ claim: `Claim ${index}.`, passage: `Passage ${index}.` }));
const citations = (count: number) => Array.from({ length: count }, (_, index) => ({ statement: `Statement ${index}.`, passage: `Passage ${index}.` }));
const sources = (count: number) => Array.from({ length: count }, (_, index) => ({ title: `Title ${index}`, snippet: `Snippet ${index}.` }));

/** Each pair of the positions of `count` sources, with the lower number first. */
const pairsOf = (count: number): { first: number; second: number }[] => Array.from({ length: count }, (_, first) => Array.from({ length: count - first - 1 }, (_, at) => ({ first, second: first + at + 1 }))).flat();

/** The state and the questions of a recorded request, in the form that the adapter sends them. */
function recorded(name: string): { readonly state: unknown; readonly questions: Record<string, unknown> } {
  return fixture(name).request.body;
}

const CITATIONS = recorded('decisions-citations').state as { readonly items: readonly { readonly statement: string; readonly passage: string }[] };

/** Sends `count` requests through the limiter and gives the time of each send, in their order. The clock of the test is the clock of the limiter. */
async function sendTimes(limiter: RateLimiter, count: number, answerMs = 0): Promise<number[]> {
  const times: number[] = [];
  const send = limiter.wrap(async () => {
    times.push(performance.now());
    await new Promise<void>((resolve) => setTimeout(resolve, answerMs));
    return new Response(null);
  });
  await Promise.all(Array.from({ length: count }, () => send('https://rate.example.test/v1/decisions', { method: 'POST' })));
  return times;
}

describe('the limiter of the rate of a provider', () => {
  test('it sends at most `limit` requests in each window, and a request that waits goes in the order of its arrival', async () => {
    const limiter = createRateLimiter(3, 60, performance.now);
    const times = await sendTimes(limiter, 7);
    expect(times).toHaveLength(7);
    // The first three go at once.
    expect(times[2]! - times[0]!).toBeLessThan(30);
    // Each later send waits until the send three places before it leaves the window. The clock of the test reads the
    // time of the send a little after the limiter read it.
    for (let index = 3; index < times.length; index++) expect(times[index]! - times[index - 3]!).toBeGreaterThanOrEqual(59);
    expect(limiter.waiting()).toBe(0);
    expect(limiter.sent()).toBeLessThanOrEqual(3);
  }, 10_000);

  test('a slow answer holds no place: the limiter counts the sends and not the ends of the answers', async () => {
    const times = await sendTimes(createRateLimiter(2, 60, performance.now), 4, 250);
    // The third send waits for the end of the window of 60 ms, and not for the end of the first answers at 250 ms.
    expect(times[2]! - times[0]!).toBeGreaterThanOrEqual(59);
    expect(times[2]! - times[0]!).toBeLessThan(200);
  }, 10_000);

  test('a request whose signal aborts while it waits fails with the reason of the signal and leaves the queue', async () => {
    const limiter = createRateLimiter(1, 10_000, performance.now);
    const send = limiter.wrap(async () => new Response(null));
    await send('https://rate.example.test/', { method: 'POST' });
    const controller = new AbortController();
    const waiting = send('https://rate.example.test/', { method: 'POST', signal: controller.signal });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect([limiter.sent(), limiter.waiting()]).toEqual([1, 1]);
    controller.abort(new Error('The stage ended.'));
    await expect(waiting).rejects.toThrow('The stage ended.');
    expect(limiter.waiting()).toBe(0);
  }, 10_000);

  test('the limit and the window must be integers of 1 or more', () => {
    for (const [limit, windowMs] of [[0, 1_000], [1.5, 1_000], [10, 0], [10, Number.NaN]] as const) {
      expect(() => createRateLimiter(limit, windowMs)).toThrow(RangeError);
    }
  });
});

describe('the Perplexity decision adapter', () => {
  test('it posts the versioned model to /v1/decisions with the key in the header `authorization`, and it sends no other member', async () => {
    const stub = stubDecisions(() => replay('decisions-citations'));
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    await provider.checkCitations({ citations: CITATIONS.items }, context());
    const [request] = stub.seen;
    expect(request?.path).toBe('/v1/decisions');
    // The documentation states that the provider reads no header `x-api-key`.
    expect([request?.authorization, request?.xApiKey]).toEqual([`Bearer ${KEY}`, null]);
    expect(Object.keys(request!.body).sort()).toEqual(['model', 'questions', 'state']);
    expect(request?.body.model).toBe(PERPLEXITY_DECIDER);
    expect([MEASURED_PERPLEXITY_CONFIGURATION.endpoint, MEASURED_PERPLEXITY_CONFIGURATION.model]).toEqual(['https://api.perplexity.ai/v1/decisions', PERPLEXITY_DECIDER]);
  });

  test('the recorded answers give certain judgments at or above the cutoff of their type, and uncertain ones below it', async () => {
    const stub = stubDecisions(() => replay('decisions-source'));
    // The recorded answers give `yes` 0.9850 to the relevance and 0.7546 to the type of the source. The cutoffs are between the two.
    const calibration = { ...MEASURED_PERPLEXITY_CALIBRATION, thresholds: { source_relevance: 0.9, primary_source_likelihood: 0.9 } };
    const ledger = new InMemoryProviderAttemptLedger();
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, calibration, ledger, now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    const judgment = await provider.judgeSource({ question: 'cost of Jev 1.14', title: 'TypeSafe documentation: models', snippet: 'Jev 1.14: Price $42 per Btok, which is $0.042 per Mtok.' }, context());
    // A decision that is certain has no member `uncertain`.
    expect(judgment.relevance).toEqual({ decision: { label: 'yes', score: 0.9850327512522988 }, probability: 0.9850327512522988 });
    expect(judgment.primarySource.decision).toEqual({ label: 'yes', score: 0.7545756968189521, uncertain: true });
    expect(await ledger.listAttempts(RUN_ID)).toHaveLength(1);
  });

  test('a type without a threshold gives uncertain judgments, and each judgment keeps its strength', async () => {
    const stub = stubDecisions(() => replay('decisions-citations'));
    // The calibration states no cutoff for the check of a citation.
    const calibration = { ...MEASURED_PERPLEXITY_CALIBRATION, thresholds: {} };
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, calibration, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    const checks = await provider.checkCitations({ citations: CITATIONS.items }, context());
    expect(checks.map((check) => [check.decision.label, check.decision.score, Boolean(check.decision.uncertain)])).toEqual([
      ['entailed', 0.9985658732126601, true],
      ['not_entailed', 0.9985135212919666, true],
      ['not_entailed', 0.9992235164867343, true],
    ]);
    expect(checks.map((check) => [check.source, check.model])).toEqual(Array.from({ length: 3 }, () => ['decision_provider', PERPLEXITY_DECIDER]));
  });

  test('a choice uses the probability of its label as its strength', async () => {
    const stub = stubDecisions(() => replay('decisions-claims'));
    const calibration = { ...MEASURED_PERPLEXITY_CALIBRATION, thresholds: { claim_relation: 0.95 } };
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, calibration, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    // The recorded request states the pairs in `state.items`, which is where the request of the adapter puts `pairs`.
    const { state } = recorded('decisions-claims');
    const relations = await provider.judgeClaims({ pairs: (state as { readonly items: readonly { readonly claim: string; readonly passage: string }[] }).items }, context());
    expect(relations.map((relation) => [relation.relation.label, relation.relation.decision.score, Boolean(relation.relation.decision.uncertain)])).toEqual([
      // The recorded answer gives `supports` 0.9418, which is below the cutoff.
      ['supports', 0.9418119420693271, true],
      ['contradicts', 0.9894156064276365, false],
      ['insufficient', 0.9935306509364386, false],
    ]);
  });

  test('the ledger states the adapter, the model, the tokens that the provider counted and the charge at the price list', async () => {
    const stub = stubDecisions(() => replay('decisions-citations'));
    const ledger = new InMemoryProviderAttemptLedger();
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger, now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    await provider.checkCitations({ citations: CITATIONS.items }, context());
    // The record kept 404 input tokens and no output tokens. One million input tokens cost 20,000 micro-USD, so 404 tokens cost 9.
    const [attempt] = await ledger.listAttempts(RUN_ID);
    expect([attempt?.provider, attempt?.model, attempt?.operation, attempt?.status, attempt?.usage, attempt?.charge, attempt?.timeoutMs]).toEqual([
      PERPLEXITY_PROVIDER,
      PERPLEXITY_DECIDER,
      'judge',
      'succeeded',
      { inputTokens: 404 },
      { kind: 'estimated', costMicroUsd: 9 },
      MEASURED_PERPLEXITY_CONFIGURATION.timeouts.answerMs,
    ]);
    expect(attempt?.reservation.costMicroUsd).toBeGreaterThan(0);
    expect(stub.seen).toHaveLength(1);
  });

  test('an answer that names another model than the calibration makes each judgment uncertain', async () => {
    const stub = stubDecisions(() => replay('decisions-citations', (body) => (body.model = 'pplx-decider-v1.3')));
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    const checks = await provider.checkCitations({ citations: CITATIONS.items }, context());
    expect(checks.map((check) => [check.model, Boolean(check.decision.uncertain)])).toEqual(Array.from({ length: 3 }, () => ['pplx-decider-v1.3', true]));
  });

  test('a calibration of another adapter or of another model stops the construction, and the adapter sends nothing', () => {
    const stub = stubDecisions(() => replay('decisions-citations'));
    for (const [calibration, detail, part] of [
      [MEASURED_JEV_CALIBRATION, 'options.calibration', 'it is for the adapter "jev", and this adapter is "perplexity"'],
      [{ ...MEASURED_PERPLEXITY_CALIBRATION, modelId: 'pplx-decider-v1.3' }, 'options.calibration.modelId', 'is for the model "pplx-decider-v1.3", and the adapter requests "pplx-decider-v1.2"'],
    ] as const) {
      const error = thrownBy(() => createPerplexityDecisionProvider({ apiKey: KEY, calibration, ledger: new InMemoryProviderAttemptLedger(), now: Date.now }));
      expect([error.code, error.provider, error.operation, error.detail, error.sent]).toEqual(['adapter_error', PERPLEXITY_PROVIDER, 'configure', detail, false]);
      expect(error.message).toContain(part);
    }
    expect(stub.seen).toEqual([]);
  });

  test('without a limit from its caller, the adapter sends at most 10 claims, 20 citations and 5 sources in one request, and the pairs of dependence of one call in one request', async () => {
    expect(MEASURED_PERPLEXITY_ITEMS_PER_REQUEST).toEqual({ claims: 10, citations: 20, sources: 5, dependence: 50 });
    // The limit of the dependence is the size of the request of the worker, so the adapter does not cut that request.
    expect(MEASURED_PERPLEXITY_ITEMS_PER_REQUEST.dependence).toBe(PROVIDER_LIMITS.pairsPerJudgment);
    const stub = stubDecisions(generic);
    const ledger = new InMemoryProviderAttemptLedger();
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger, now: Date.now, rateLimiter: createRateLimiter(1_000_000, 1_000), fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    // The number of questions of each request that one call sends, in their order.
    const questionsOf = async (call: () => Promise<unknown>): Promise<number[]> => {
      const before = stub.seen.length;
      await call();
      return stub.seen.slice(before).map((request) => Object.keys(request.body.questions as object).length);
    };
    expect(await questionsOf(() => provider.judgeClaims({ pairs: claims(23) }, context()))).toEqual([10, 10, 3]);
    // A source has two questions.
    expect(await questionsOf(() => provider.judgeSources({ question: 'cost of Jev 1.14', sources: sources(11) }, context()))).toEqual([10, 10, 2]);
    expect(await questionsOf(() => provider.checkCitations({ citations: citations(41) }, context()))).toEqual([20, 20, 1]);
    expect(await questionsOf(() => provider.judgeDependence({ sources: sources(8), pairs: pairsOf(8).slice(0, 21) }, context()))).toEqual([21]);
    expect(await ledger.listAttempts(RUN_ID)).toHaveLength(10);
  });

  test('a limit from the caller replaces the measured limits as a whole', async () => {
    const stub = stubDecisions(generic);
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, rateLimiter: createRateLimiter(1_000_000, 1_000), fetch: (endpoint, init) => fetch(stubUrl(endpoint), init), itemsPerRequest: { claims: 2 } });
    await provider.judgeClaims({ pairs: claims(5) }, context());
    expect(stub.seen.map((request) => Object.keys(request.body.questions as object).length)).toEqual([2, 2, 1]);
    // The value states no limit of the citations, so the adapter sends each citation of the batch in one request.
    stub.seen.length = 0;
    await provider.checkCitations({ citations: citations(21) }, context());
    expect(stub.seen).toHaveLength(1);
  });

  test('the adapter needs the key of the provider', () => {
    for (const options of [{}, { apiKey: '' }, { apiKey: 'a key with a space' }]) {
      const error = thrownBy(() => createPerplexityDecisionProvider({ ...options, ledger: new InMemoryProviderAttemptLedger(), now: Date.now } as Parameters<typeof createPerplexityDecisionProvider>[0]));
      expect([error.code, error.detail]).toEqual(['adapter_error', 'options.apiKey']);
    }
  });

  test('a 429 is `rate_limited`: the error states the delay of the header `retry-after` and the identifier of the request, and no key', async () => {
    // The documentation states this body and this header for an answer of 429. No measurement of this build received one.
    const stub = stubDecisions(() =>
      new Response(JSON.stringify({ error: { message: 'Request rate limit exceeded, please try again later.', type: 'too_many_requests', param: null, code: null } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '2', 'x-request-id': '7a1504a6-a884-48e6-af6c-0c3140aeb6db' },
      }),
    );
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    const error = await errorOf(() => provider.checkCitations({ citations: CITATIONS.items }, context()));
    expect([error.code, error.provider, error.detail, error.retryAfterMs]).toEqual(['rate_limited', PERPLEXITY_PROVIDER, 'response.status', 2_000]);
    expect(error.message).toBe('The provider answered 429 Too Many Requests (request 7a1504a6-a884-48e6-af6c-0c3140aeb6db): Request rate limit exceeded, please try again later.');
  });

  test('the errors of the provider state the message of the body of the error and the identifier of the request', async () => {
    // The documentation states this body for a key that is not valid. The answer of 401 has no header of an identifier.
    const stub = stubDecisions(() => new Response(JSON.stringify({ error: { message: 'Invalid API key provided.', type: 'invalid_api_key', code: 401 } }), { status: 401, headers: { 'content-type': 'application/json' } }));
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    const error = await errorOf(() => provider.checkCitations({ citations: CITATIONS.items }, context()));
    expect([error.code, error.message]).toEqual(['authentication_failed', 'The provider answered 401 Unauthorized: Invalid API key provided.']);
  });

  test('the adapter sends at most ten requests in one second without a limiter from its caller', async () => {
    const stub = stubDecisions(() => replay('decisions-citations'));
    const provider = createPerplexityDecisionProvider({ apiKey: KEY, ledger: new InMemoryProviderAttemptLedger(), now: Date.now, fetch: (endpoint, init) => fetch(stubUrl(endpoint), init) });
    expect(PERPLEXITY_RATE).toEqual({ limit: 10, windowMs: 1_100 });
    await Promise.all(Array.from({ length: 12 }, () => provider.checkCitations({ citations: CITATIONS.items }, context())));
    const times = stub.seen.map((request) => request.at);
    expect(times).toHaveLength(12);
    // The eleventh request waits until the window of the first ten ends.
    expect(times[10]! - times[0]!).toBeGreaterThanOrEqual(1_095);
  }, 10_000);

  test('the adapters of one process share the limiter of their caller', async () => {
    const stub = stubDecisions(() => replay('decisions-citations'));
    const ledger = new InMemoryProviderAttemptLedger();
    const limiter = createRateLimiter(4, 80, performance.now);
    const fetchOf = (endpoint: string, init: RequestInit): Promise<Response> => fetch(stubUrl(endpoint), init);
    const first = createPerplexityDecisionProvider({ apiKey: KEY, ledger, now: Date.now, rateLimiter: limiter, fetch: fetchOf });
    const second = createPerplexityDecisionProvider({ apiKey: KEY, ledger, now: Date.now, rateLimiter: limiter, calibration: { ...MEASURED_PERPLEXITY_CALIBRATION, thresholds: {} }, fetch: fetchOf });
    await Promise.all([...Array.from({ length: 3 }, () => first.checkCitations({ citations: CITATIONS.items }, context())), ...Array.from({ length: 3 }, () => second.checkCitations({ citations: CITATIONS.items }, context()))]);
    const times = stub.seen.map((request) => request.at);
    expect(times).toHaveLength(6);
    for (let index = 4; index < times.length; index++) expect(times[index]! - times[index - 4]!).toBeGreaterThanOrEqual(79);
  }, 10_000);
});

describe('the selection of the model and of the adapter by the API and by the worker', () => {
  test('an empty value and the placeholder select the versioned model, and this build knows that model only', () => {
    expect(PERPLEXITY_MODELS).toEqual([PERPLEXITY_DECIDER]);
    expect([perplexityModelOf(undefined), perplexityModelOf(' '), perplexityModelOf('<deployment-selected-model-id>'), perplexityModelOf(` ${PERPLEXITY_DECIDER} `)]).toEqual(
      Array.from({ length: 4 }, () => PERPLEXITY_DECIDER),
    );
    // An alias moves to a newer model, so it names no model whose price and calibration this build knows.
    expect(perplexityModelOf('pplx-decider-latest')).toBe('pplx-decider-latest');
    expect(unknownPerplexityModelMessage('pplx-decider-latest')).toBe(
      `DECISION_MODEL is "pplx-decider-latest". This build knows the price and the calibration of these models of ${PERPLEXITY_PROVIDER} only: ${PERPLEXITY_DECIDER}.`,
    );
  });

  test('the calibration of the build names the adapter and the versioned model, and each threshold is from 0 to 1', () => {
    const { thresholds } = MEASURED_PERPLEXITY_CALIBRATION;
    expect(MEASURED_PERPLEXITY_CALIBRATION).toEqual({ providerId: PERPLEXITY_PROVIDER, modelId: PERPLEXITY_DECIDER, version: PERPLEXITY_DECIDER, thresholds });
    expect(Object.keys(thresholds).length).toBeGreaterThan(0);
    for (const value of Object.values(thresholds)) expect(value).toBeGreaterThanOrEqual(0.5);
    // The worker reads the three labels of an intent and no flag of that judgment, so those types need no threshold.
    for (const type of ['intent', 'complexity', 'retrieval_route'] as const) expect(thresholds[type]).toBeUndefined();
  });

  test('the API seals the calibration of the Perplexity adapter, and it stops at a model that this build does not know', () => {
    for (const environment of [{ DECISION_PROVIDER: 'perplexity' }, { DECISION_PROVIDER: ' perplexity ', DECISION_MODEL: PERPLEXITY_DECIDER }, { DECISION_PROVIDER: 'perplexity', DECISION_MODEL: ' ' }]) {
      expect(deploymentConfiguration(environment).calibration).toEqual(MEASURED_PERPLEXITY_CALIBRATION);
    }
    expect(() => deploymentConfiguration({ DECISION_PROVIDER: 'perplexity', DECISION_MODEL: 'pplx-decider-latest' })).toThrow(unknownPerplexityModelMessage('pplx-decider-latest'));
    // A decision provider that no adapter knows stops the API as it stops the worker.
    expect(() => deploymentConfiguration({ DECISION_PROVIDER: 'structured-decisions' })).toThrow(
      'DECISION_PROVIDER is "structured-decisions". This build seals the calibration of "jev", "systemone" and "perplexity" only.',
    );
  });

  test('the worker stops at a model that this build does not know, with the message of the API, and it sends nothing', () => {
    const error = thrownBy(() => makeProviders({ mode: 'live', environment: 'test', ledger: new InMemoryProviderAttemptLedger(), now: Date.now, decisionProvider: 'perplexity', decisionModel: 'pplx-decider-v1.3', researchApiKey: KEY, searchApiKey: KEY, perplexityApiKey: KEY }));
    expect([error.code, error.provider, error.operation, error.detail, error.sent]).toEqual(['adapter_error', 'worker', 'configure', 'DECISION_MODEL', false]);
    expect(error.message).toBe(unknownPerplexityModelMessage('pplx-decider-v1.3'));
    // The local profile refuses the adapter in the worker as it does in the API.
    const hosted = thrownBy(() => makeProviders({ mode: 'live', environment: 'test', ledger: new InMemoryProviderAttemptLedger(), now: Date.now, decisionProvider: 'perplexity', inferenceProfile: 'local', researchApiKey: KEY, searchApiKey: KEY, perplexityApiKey: KEY }));
    expect(hosted.message).toContain('DECISION_PROVIDER "perplexity" is hosted');
  });
});

/** The address of the stub server in place of the host of the endpoint. The adapter keeps the path of its configuration. */
function stubUrl(endpoint: string): URL {
  return new URL(new URL(endpoint).pathname, `http://127.0.0.1:${servers[0]!.port}`);
}
