import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { parseContract } from '../src/service/validation/errors';
import { SourceSnapshotSchema } from '../src/service/validation/schemas';
import {
  DOCUMENTED_EXA_CONFIGURATION,
  ExaConfigurationSchema,
  InMemoryProviderAttemptLedger,
  PROVIDER_LIMITS,
  ProviderError,
  canonicalizeUrl,
  contentHashOf,
  createExaSearchProvider,
  excerptSnapshotOf,
  sourceIdOf,
  type AttemptOutcome,
  type AttemptStart,
  type CallContext,
  type ExaConfiguration,
  type ExaHeaders,
  type ExaSearchProvider,
  type ProviderAttempt,
  type ProviderAttemptLedger,
  type ProviderErrorCode,
  type SearchResult,
  type UsageSummary,
} from '../src/providers/index';
import { publishedDateOf, searchChargeMicroUsd } from '../src/providers/exa/contract';
import { errorTextOf } from '../src/providers/exa/http';

// The Exa search adapter, the complementary provider of spec.md §4.4. No test reaches a network, and no file under
// fixtures/exa comes from a call to the live API: no key of Exa was available on 2026-11-29. Each file takes its
// text from the public documentation of Exa, and its `source` states the day of that documentation and which parts
// are an example of a page and which parts are synthetic. The validation of the contract on the live API is the work
// of T038.

const RUN_ID = 'run_exa_test';
/** A clock that does not move: 2026-11-28T21:30:00.000Z. */
const NOW_MS = Date.UTC(2026, 10, 28, 21, 30);
const NOW_TEXT = '2026-11-28T21:30:00.000Z';
// The position of the key of an account. No test has a real key.
const API_KEY = 'test-key-not-a-secret';
const SITE = { provider: 'exa', operation: 'search' } as const;
const FIXTURES_DIR = join(import.meta.dir, 'fixtures', 'exa');
const ENDPOINT = 'https://api.exa.ai/search';
const REQUEST_HEADERS = { 'x-api-key': API_KEY, 'content-type': 'application/json', accept: 'application/json' };
const QUERY = 'recent techniques for improving retrieval in RAG systems';
const START = /^Built on \d{4}-\d{2}-\d{2} from the public documentation of Exa, and not from a call to the live API/;
// The identifier of a request that no page of the documentation states.
const SYNTHETIC_ID = '5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c';
const HISTORY_URL = 'https://www.iana.org/domains/example';
const OVERLONG = (limit: number): string => 'x'.repeat(limit + 1);
const ROCKET = String.fromCodePoint(0x1f680);
// A zero-width space: a format character that shows nothing.
const INVISIBLE = String.fromCodePoint(0x200b);
const pageUrl = (index: number): string => `https://www.example.org/pages/${index}`;

function context(overrides: Partial<CallContext> = {}): CallContext {
  return {
    runId: RUN_ID,
    taskId: 'task_1',
    traceId: 'trace_1',
    deadlineMs: NOW_MS + 60_000,
    reservationId: 'reservation_1',
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** The error of a call that must fail. The call must throw a `ProviderError` and no other error. */
async function rejectionOf(call: () => unknown): Promise<ProviderError> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      throw new Error(`The adapter threw ${String(error)} and not a ProviderError.`, { cause: error });
    }
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

/** The error of a call that must fail before it returns a promise. The call must throw a `ProviderError`. */
function thrownBy(call: () => unknown): ProviderError {
  try {
    call();
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      throw new Error(`The adapter threw ${String(error)} and not a ProviderError.`, { cause: error });
    }
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

/** The class of an error of a call: its code, its flag `sent`, its class of retry and the member that it names. */
function classOf(error: ProviderError): unknown[] {
  return [error.code, error.sent, error.retryable, error.detail];
}

/** The class of an attempt of the ledger: its status, the code of its error and its charge. */
function classOfAttempt(attempt: ProviderAttempt): unknown[] {
  return [attempt.status, attempt.error?.code, attempt.charge];
}

/** A changeable copy of the documented configuration. */
function configuration(change?: (value: ExaConfiguration) => void): ExaConfiguration {
  const copy = structuredClone(DOCUMENTED_EXA_CONFIGURATION);
  change?.(copy);
  return copy;
}

// The form of a file under fixtures/exa: a built answer of the provider, or the absence of an answer.
const FixtureSchema = z.strictObject({
  name: z.string(),
  source: z.string(),
  request: z.strictObject({
    method: z.literal('POST'),
    path: z.literal('/search'),
    body: z.unknown(),
  }),
  response: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('answer'),
      status: z.int().min(100).max(599),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.unknown(),
    }),
    z.strictObject({ kind: z.literal('no-answer'), cause: z.string() }),
  ]),
});
type Fixture = z.output<typeof FixtureSchema>;
type Recorded = Extract<Fixture['response'], { kind: 'answer' }>;

// The files under fixtures/exa, in the order of `fixtureNames()`. For each operation: a success, an empty result, a
// timeout, a 429 and a 5xx. `search-refused-results` is a success with a relative link and a snippet without
// visible text.
const FILES = [
  'search-400',
  'search-401',
  'search-429',
  'search-503',
  'search-empty',
  'search-refused-results',
  'search-success',
  'search-timeout',
  'search-without-highlights',
] as const;
// The files whose answer is an example of a page of the documentation, word for word.
const DOCUMENTED_EXAMPLES: readonly string[] = ['search-400', 'search-success', 'search-without-highlights'];

// The members of an answer that the documentation states and that the adapter reads.
const DocumentedResult = z.object({
  url: z.string().optional(),
  title: z.string().nullable().optional(),
  publishedDate: z.string().nullable().optional(),
  highlights: z.array(z.string()).nullable().optional(),
});
const DocumentedSearchAnswer = z.object({ results: z.array(DocumentedResult) });

function fixtureNames(): string[] {
  return readdirSync(FIXTURES_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -5))
    .sort();
}

function fixtureOf(name: string): Fixture {
  const text = readFileSync(join(FIXTURES_DIR, `${name}.json`), 'utf8');
  const fixture = parseContract(FixtureSchema, JSON.parse(text) as unknown);
  if (fixture.name !== name) throw new Error(`The fixture ${name} names itself "${fixture.name}".`);
  return fixture;
}

function answerOf(name: string): Recorded {
  const { response } = fixtureOf(name);
  if (response.kind !== 'answer') throw new Error(`The fixture ${name} states no answer.`);
  return response;
}

function resultsOf(name: string): z.output<typeof DocumentedResult>[] {
  return parseContract(DocumentedSearchAnswer, answerOf(name).body).results;
}

/** The request of the port that makes the adapter send the request of a fixture. */
function searchCallOf(name: string): { query: string; mode: 'fast' } {
  const body = parseContract(z.object({ query: z.string().min(1) }), fixtureOf(name).request.body);
  return { query: body.query, mode: 'fast' };
}

/** The first `count` code points of `text`. */
const startOf = (text: string, count: number): string => Array.from(text).slice(0, count).join('');

interface SentRequest {
  readonly endpoint: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

/** One answer that the client of a test gives to a request of the adapter. */
type Step = (signal: AbortSignal) => Promise<Response>;

/** The fixtures that a test gave to the adapter. */
const used = new Set<string>();
/** The requests that the adapter sent and that no step of a test scripted. */
let unscripted = 0;

/** The client gives the answer of a built fixture: an answer, or no answer before the call ends. */
function recorded(name: string): Step {
  used.add(name);
  return (signal) => {
    const { response } = fixtureOf(name);
    if (response.kind === 'answer') {
      const body = response.body === undefined ? null : response.body;
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: response.status, headers: response.headers }),
      );
    }
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('The call ended.', 'AbortError')), {
        once: true,
      });
    });
  };
}

/** An answer whose body is text, as the provider sent it. */
function raw(status: number, text: string | null, headers: Record<string, string> = {}): Step {
  return () => Promise.resolve(new Response(text, { status, headers }));
}

/** An answer whose body is JSON. */
function json(status: number, body: unknown, headers: Record<string, string> = {}): Step {
  return raw(status, JSON.stringify(body), headers);
}

/** The client cannot connect, or the connection ends before it sends the request. */
function disconnected(message: string, cause?: unknown): Step {
  const error = cause === undefined ? new TypeError(message) : new TypeError(message, { cause });
  return () => Promise.reject(error);
}

/** An answer whose body stops before it is complete. */
function interrupted(status: number): Step {
  return () =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"results": ['));
            controller.error(new Error('socket hang up'));
          },
        }),
        { status },
      ),
    );
}

/** A result of an answer. A member that the test does not state has the value that the provider states for "none". */
function result(
  url: string,
  highlights: readonly string[],
  members: Record<string, unknown> = {},
): Record<string, unknown> {
  return { title: null, publishedDate: null, highlights: [...highlights], ...members, url };
}

/** The body of a successful answer, in the form SearchResultsResponse of the OpenAPI document. */
function answerBody(results: readonly unknown[]): Record<string, unknown> {
  return { requestId: SYNTHETIC_ID, results };
}

/** The body of an error answer, in the form ErrorResponse of the OpenAPI document. */
function refusal(error: string, tag: string): Record<string, unknown> {
  return { requestId: SYNTHETIC_ID, error, tag };
}

/** `count` results with one highlight each. */
const textResults = (count: number): Record<string, unknown>[] =>
  Array.from({ length: count }, (_, index) => result(pageUrl(index), [`Text ${index}.`]));

interface Setup {
  readonly provider: ExaSearchProvider;
  readonly ledger: ProviderAttemptLedger;
  readonly sent: SentRequest[];
}

interface SetupOptions {
  readonly steps?: readonly Step[];
  readonly configuration?: ExaConfiguration;
  readonly apiKey?: string;
  readonly ledger?: ProviderAttemptLedger;
}

/** An adapter with the documented configuration, a clock that does not move and a client that gives `steps` in turn. */
function setup(options: SetupOptions = {}): Setup {
  const sent: SentRequest[] = [];
  const steps = [...(options.steps ?? [])];
  const client = async (endpoint: string, init: RequestInit): Promise<Response> => {
    const signal = init.signal as AbortSignal;
    sent.push({
      endpoint,
      method: init.method ?? '',
      headers: init.headers as unknown as Record<string, string>,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body,
      signal,
    });
    const step = steps.shift();
    if (step === undefined) {
      unscripted += 1;
      throw new TypeError('The adapter sent a request that the test did not script.');
    }
    return step(signal);
  };
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const provider = createExaSearchProvider({
    apiKey: options.apiKey ?? API_KEY,
    configuration: options.configuration ?? DOCUMENTED_EXA_CONFIGURATION,
    ledger,
    now: () => NOW_MS,
    fetch: client,
  });
  return { provider, ledger, sent };
}

/** A ledger that cannot record the start of an attempt. */
class OfflineLedger implements ProviderAttemptLedger {
  private readonly base = new InMemoryProviderAttemptLedger();

  startAttempt(_input: AttemptStart): Promise<ProviderAttempt> {
    return Promise.reject(new Error('The ledger is offline.'));
  }

  finishAttempt(id: string, outcome: AttemptOutcome): Promise<ProviderAttempt> {
    return this.base.finishAttempt(id, outcome);
  }

  getAttempt(id: string): Promise<ProviderAttempt | null> {
    return this.base.getAttempt(id);
  }

  listAttempts(runId: string): Promise<ProviderAttempt[]> {
    return this.base.listAttempts(runId);
  }

  summarize(runId: string): Promise<UsageSummary> {
    return this.base.summarize(runId);
  }
}

// No test may reach a network. The client of the runtime refuses each call until a test states otherwise.
const runtimeFetch = globalThis.fetch;
let networkAttempts = 0;
const guard = (): never => {
  networkAttempts += 1;
  throw new Error('No test of the Exa adapter may reach a network.');
};
const guardFetch = guard as unknown as typeof fetch;

beforeEach(() => {
  networkAttempts = 0;
  unscripted = 0;
  globalThis.fetch = guardFetch;
});

afterEach(() => {
  globalThis.fetch = runtimeFetch;
  expect([networkAttempts, unscripted]).toEqual([0, 0]);
});

describe('the Exa search adapter', () => {
  describe('the configuration', () => {
    test('the documented configuration passes its schema and states the documentation of 2026-11-29', () => {
      const parsed = parseContract(ExaConfigurationSchema, DOCUMENTED_EXA_CONFIGURATION);
      expect(parsed).toEqual(DOCUMENTED_EXA_CONFIGURATION);
      // spec.md §4.4: the endpoint and the names of the modes are configuration. The OpenAPI document states the
      // path `/search` of the host `api.exa.ai`. `auto` is the documented balance of quality and speed. `deep` is
      // the research type of the Search API. No call to the live API confirmed these values.
      expect(parsed.searchEndpoint).toBe(ENDPOINT);
      expect(parsed.modes).toEqual({ fast: 'auto', deep: 'deep' });
      // spec.md §12.2: the prices are deployment configuration. The page of pricing of 2026-11-29 states these
      // prices per 1,000 requests, and one dollar for each 1,000 results above the ten that a request includes.
      expect(parsed.prices).toEqual({
        effectiveDate: '2026-11-29',
        searchRequestMicroUsd: {
          lite: 4_000,
          instant: 4_000,
          auto: 7_000,
          fast: 7_000,
          'deep-lite': 12_000,
          deep: 12_000,
          'deep-reasoning': 15_000,
        },
        includedResults: 10,
        additionalResultMicroUsd: 1_000,
      });
      // The documentation states at most 100 results in one search. The port permits 50.
      expect(parsed.limits).toEqual({ maxResults: PROVIDER_LIMITS.maxResults });
      // The quickstart states about one second for `auto`, and the page of pricing states 4 to 15 seconds for
      // `deep`. The limits keep a margin.
      expect(parsed.timeouts).toEqual({ fastMs: 15_000, deepMs: 30_000 });
      // The documentation states two headers of the queue of the rate limit on an answer, and no header of a quota.
      expect(parsed.headers).toEqual({ rateLimit: ['x-exa-queued', 'x-exa-queue-ms'], quota: [] });
      // No holder of the configuration can change the values that the documentation states.
      expect(Object.isFrozen(DOCUMENTED_EXA_CONFIGURATION.prices.searchRequestMicroUsd)).toBe(true);
      expect(Object.isFrozen(DOCUMENTED_EXA_CONFIGURATION.headers.rateLimit)).toBe(true);
      expect(Object.isFrozen(DOCUMENTED_EXA_CONFIGURATION.limits)).toBe(true);
    });

    // [the defect, the member that the error names, the change]
    const BAD_CONFIGURATIONS: readonly [string, string, (value: ExaConfiguration) => void][] = [
      ['a query in the endpoint', 'searchEndpoint', (value) => {
        value.searchEndpoint = `${ENDPOINT}?key=1`;
      }],
      ['a fragment in the endpoint', 'searchEndpoint', (value) => {
        value.searchEndpoint = `${ENDPOINT}#part`;
      }],
      ['a user name and a password in the endpoint', 'searchEndpoint', (value) => {
        value.searchEndpoint = 'https://reader:secret@api.exa.ai/search';
      }],
      ['an endpoint that is not absolute', 'searchEndpoint', (value) => {
        value.searchEndpoint = 'api.exa.ai/search';
      }],
      ['an endpoint with another scheme', 'searchEndpoint', (value) => {
        value.searchEndpoint = 'ftp://api.exa.ai/search';
      }],
      ['an endpoint above the limit of the characters of a link', 'searchEndpoint', (value) => {
        value.searchEndpoint = `${ENDPOINT}/${'x'.repeat(CONTRACT_LIMITS.urlChars)}`;
      }],
      ['a mode that has no price', 'prices.searchRequestMicroUsd', (value) => {
        value.modes = { fast: 'speed', deep: 'deep' };
      }],
      ['a deep mode that has no price', 'prices.searchRequestMicroUsd', (value) => {
        value.modes = { fast: 'auto', deep: 'research' };
      }],
      ['a blank mode', 'modes.fast', (value) => {
        value.modes = { fast: '   ', deep: 'deep' };
      }],
      ['a blank deep mode name that has a price', 'modes.deep', (value) => {
        value.modes = { fast: 'auto', deep: '   ' };
        value.prices.searchRequestMicroUsd = { auto: 7_000, '   ': 12_000 };
      }],
      ['a deep mode name of 65 characters that has a price', 'modes.deep', (value) => {
        const name = 'x'.repeat(65);
        value.modes = { fast: 'auto', deep: name };
        value.prices.searchRequestMicroUsd = { auto: 7_000, [name]: 12_000 };
      }],
      ['a negative price of an additional result', 'prices.additionalResultMicroUsd', (value) => {
        value.prices.additionalResultMicroUsd = -1;
      }],
      ['a negative number of included results', 'prices.includedResults', (value) => {
        value.prices.includedResults = -1;
      }],
      ['a negative price', 'prices.searchRequestMicroUsd.auto', (value) => {
        value.prices.searchRequestMicroUsd = { auto: -1 };
      }],
      ['a price that is not an integer', 'prices.includedResults', (value) => {
        value.prices.includedResults = 1.5;
      }],
      ['a limit of results above the limit of the port', 'limits.maxResults', (value) => {
        value.limits.maxResults = PROVIDER_LIMITS.maxResults + 1;
      }],
      ['a limit of results of zero', 'limits.maxResults', (value) => {
        value.limits.maxResults = 0;
      }],
      ['a time limit of zero for a fast search', 'timeouts.fastMs', (value) => {
        value.timeouts.fastMs = 0;
      }],
      ['a time limit of zero for a deep search', 'timeouts.deepMs', (value) => {
        value.timeouts.deepMs = 0;
      }],
      ['a time limit that is text', 'timeouts.deepMs', (value) => {
        (value.timeouts as { deepMs: unknown }).deepMs = '30000';
      }],
      ['a date that is not a date', 'prices.effectiveDate', (value) => {
        value.prices.effectiveDate = '2026-02-30';
      }],
      ['an unknown member', 'extra', (value) => {
        Object.assign(value, { extra: true });
      }],
      ['a missing member', 'headers', (value) => {
        delete (value as { headers?: unknown }).headers;
      }],
      ['a blank name of a header', 'headers.rateLimit', (value) => {
        value.headers.rateLimit = ['   '];
      }],
      ['a name of a header that is too long', 'headers.quota', (value) => {
        value.headers.quota = ['x'.repeat(65)];
      }],
    ];

    for (const [defect, member, change] of BAD_CONFIGURATIONS) {
      test(`the adapter refuses a configuration with ${defect}`, () => {
        const error = thrownBy(() => setup({ configuration: configuration(change) }));
        expect([defect, classOf(error), error.provider, error.operation]).toEqual([
          defect,
          ['adapter_error', false, false, 'options.configuration'],
          'exa',
          'configure',
        ]);
        expect(error.message).toContain('The configuration of the Exa adapter is not valid:');
        expect(error.message).toContain(member);
      });
    }

    // [the defect, the key]
    const BAD_KEYS: readonly [string, string][] = [
      ['no text', ''],
      ['a blank text', '   '],
      ['a line break', 'before-line-end\nafter-line-end'],
      ['a tab', 'key\tother'],
      ['a space', 'before-space after-space'],
      ['a space at the start', ' key-0123456789abcdef'],
      ['a space at the end', 'key-0123456789abcdef '],
      ['a control character', 'key\u0000other'],
      ['a character that is not ASCII', 'clé'],
    ];

    for (const [defect, apiKey] of BAD_KEYS) {
      test(`the adapter refuses a key with ${defect}`, () => {
        const error = thrownBy(() => setup({ apiKey }));
        // The adapter names its option. The worker checks the key of the deployment before it makes the adapter, and
        // its error names the variable of the deployment (`tests/worker.test.ts`).
        expect([defect, classOf(error), error.provider, error.operation]).toEqual([
          defect,
          ['adapter_error', false, false, 'options.apiKey'],
          'exa',
          'configure',
        ]);
        expect(error.message).toContain('options.apiKey must be the key of the provider');
        // The message states the defect and not the value.
        if (apiKey.trim() !== '') expect(error.message.includes(apiKey.trim())).toBe(false);
      });
    }

    test('a key has at most 4,096 characters, and a longer key is refused before a call', async () => {
      const longest = 'k'.repeat(4_096);
      const accepted = setup({ apiKey: longest, steps: [json(200, answerBody([]))] });
      await accepted.provider.search({ query: QUERY }, context());
      expect(accepted.sent[0].headers['x-api-key']).toBe(longest);
      const refused = thrownBy(() => setup({ apiKey: `${longest}k` }));
      expect([classOf(refused), refused.operation]).toEqual([
        ['adapter_error', false, false, 'options.apiKey'],
        'configure',
      ]);
      expect(refused.message).toContain('options.apiKey must be the key of the provider');
    });

    test('a configuration of another shape is also refused with a ProviderError', () => {
      const base = configuration();
      const noPrices = { ...base, prices: { ...base.prices, searchRequestMicroUsd: [] } };
      const textLimit = { ...base, limits: { ...base.limits, maxResults: '50' } };
      // [the defect, the configuration, a part of the message]
      const OTHER_SHAPES: readonly [string, unknown, string][] = [
        ['the value undefined', undefined, 'expected object, received undefined'],
        ['the value null', null, 'expected object, received null'],
        ['a number', 7, 'expected object, received number'],
        ['text', DOCUMENTED_EXA_CONFIGURATION.searchEndpoint, 'expected object, received string'],
        ['an empty object', {}, 'searchEndpoint'],
        ['modes that are a number', { ...base, modes: 7 }, 'modes'],
        ['prices that are null', { ...base, prices: null }, 'prices'],
        ['a price list that is a list', noPrices, 'prices.searchRequestMicroUsd'],
        ['a limit that is text', textLimit, 'limits.maxResults'],
      ];
      // The value goes to the adapter as it is: `setup` replaces no value by the documented configuration.
      const make = (value: unknown): ExaSearchProvider =>
        createExaSearchProvider({
          apiKey: API_KEY,
          configuration: value as ExaConfiguration,
          fetch: () => {
            unscripted += 1;
            return Promise.reject(new TypeError('The adapter must send nothing.'));
          },
        });
      for (const [defect, value, stated] of OTHER_SHAPES) {
        const error = thrownBy(() => make(value));
        expect([defect, classOf(error), error.provider, error.operation]).toEqual([
          defect,
          ['adapter_error', false, false, 'options.configuration'],
          'exa',
          'configure',
        ]);
        expect(error.message).toContain(stated);
      }
    });

    test('the schema refuses a mode, a time limit and a group of headers that it does not name', () => {
      const base = configuration();
      // [the defect, the configuration, the member that has one more]
      const EXTRA: readonly [string, unknown, string][] = [
        ['a third mode', { ...base, modes: { ...base.modes, lite: 'lite' } }, 'modes'],
        ['a third time limit', { ...base, timeouts: { ...base.timeouts, pollMs: 1_000 } }, 'timeouts'],
        ['a third group of headers', { ...base, headers: { ...base.headers, spend: ['x-spend'] } }, 'headers'],
      ];
      for (const [defect, value, member] of EXTRA) {
        const parsed = ExaConfigurationSchema.safeParse(value);
        // The adapter sends two modes, uses two time limits and reads two groups of headers. A third would state a
        // contract that the adapter does not apply.
        expect([
          defect,
          parsed.success,
          parsed.success ? [] : parsed.error.issues.map((issue) => [issue.code, issue.path]),
        ]).toEqual([defect, false, [['unrecognized_keys', [member]]]]);
      }
    });

    test('the endpoint and the names of the modes come from the configuration', async () => {
      const custom = configuration((value) => {
        value.searchEndpoint = 'https://search.example.org/search';
        value.modes = { fast: 'lite', deep: 'deep-lite' };
      });
      const { provider, ledger, sent } = setup({
        configuration: custom,
        steps: [json(200, answerBody([])), json(200, answerBody([]))],
      });
      await provider.search({ query: QUERY }, context());
      await provider.search({ query: QUERY, mode: 'deep' }, context());
      expect(sent.map((request) => request.endpoint)).toEqual([
        'https://search.example.org/search',
        'https://search.example.org/search',
      ]);
      expect(sent.map((request) => request.body)).toEqual([
        { query: QUERY, type: 'lite', contents: { highlights: true } },
        { query: QUERY, type: 'deep-lite', contents: { highlights: true } },
      ]);
      // Each mode has the price of its name in the price list, and its own time limit.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(
        attempts.map((attempt) => [attempt.model, attempt.reservation.costMicroUsd, attempt.timeoutMs]),
      ).toEqual([
        ['lite', 4_000, 15_000],
        ['deep-lite', 12_000, 30_000],
      ]);
    });

    test('the adapter keeps its own copy of the configuration', async () => {
      const input = configuration();
      const { provider, sent } = setup({ configuration: input, steps: [json(200, answerBody([]))] });
      input.modes.fast = 'lite';
      input.searchEndpoint = 'https://elsewhere.example.org/search';
      await provider.search({ query: QUERY }, context());
      expect(sent[0].endpoint).toBe(ENDPOINT);
      expect(sent[0].body).toEqual(fixtureOf('search-success').request.body);
    });

    test('without an injected client, the adapter sends with the client of the runtime', async () => {
      const calls: { endpoint: string; init: RequestInit }[] = [];
      const answer = answerOf('search-success');
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        calls.push({ endpoint: String(input), init: init as RequestInit });
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
      }) as unknown as typeof fetch;
      const provider = createExaSearchProvider({
        apiKey: API_KEY,
        configuration: DOCUMENTED_EXA_CONFIGURATION,
        now: () => NOW_MS,
      });
      const results = await provider.search({ query: QUERY }, context());
      globalThis.fetch = guardFetch;
      // The documented example has two results, and each one passes the contract.
      expect(results).toHaveLength(2);
      expect(calls).toHaveLength(1);
      expect(calls[0].endpoint).toBe(ENDPOINT);
      const { init } = calls[0];
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual(REQUEST_HEADERS);
      expect(JSON.parse(init.body as string)).toEqual(fixtureOf('search-success').request.body);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      // An adapter without an injected ledger has its own ledger.
      expect(await provider.ledger.listAttempts(RUN_ID)).toHaveLength(1);
    });
  });

  describe('the built answers', () => {
    test('each file has the form of an answer, states its origin, and no call to the live API made it', () => {
      expect(fixtureNames()).toEqual([...FILES]);
      for (const name of FILES) {
        const fixture = fixtureOf(name);
        expect([name, START.test(fixture.source)]).toEqual([name, true]);
        // A request states the form of the API of the documentation: a query, a type and a request for the
        // highlights. It states no objective.
        const body = parseContract(
          z.object({
            query: z.string().min(1),
            type: z.string().min(1),
            contents: z.object({ highlights: z.literal(true) }),
          }),
          fixture.request.body,
        );
        expect([name, 'objective' in body]).toEqual([name, false]);
        // No file names the header of the key or the name of the variable of the environment.
        const text = JSON.stringify(fixture);
        expect([name, text.includes('x-api-key'), text.includes('EXA_API_KEY')]).toEqual([name, false, false]);
        // Three answers are an example of a page, word for word. Each other answer has a synthetic identifier. The
        // file of the timeout keeps no body.
        const synthetic = JSON.stringify(fixture.response).includes(SYNTHETIC_ID);
        expect([name, synthetic]).toEqual([
          name,
          fixture.response.kind === 'answer' && !DOCUMENTED_EXAMPLES.includes(name),
        ]);
      }
      expect(fixtureOf('search-timeout').response.kind).toBe('no-answer');
    });
  });

  describe('search', () => {
    test('the adapter exposes search and refusal counts', () => {
      const { provider } = setup();
      expect(Object.keys(provider).sort()).toEqual(['lastHeaders', 'ledger', 'provider', 'search', 'searchWithCounts']);
      expect(provider.provider).toBe('exa');
      expect(Object.isFrozen(provider)).toBe(true);
    });

    test('Exa counts a refused link and a blank highlight', async () => {
      const { provider } = setup({ steps: [recorded('search-refused-results'), recorded('search-refused-results')] });
      const request = searchCallOf('search-refused-results');
      const outcome = await provider.searchWithCounts(request, context());
      expect(outcome.refused).toBe(2);
      expect(outcome.results.map(({ url }) => url)).toEqual(['https://www.postgresql.org/docs/current/logical-replication.html']);
      expect(await provider.search(request, context({ reservationId: 'reservation_2' }))).toEqual(outcome.results);
    });

    test('a search sends the request of the documentation and gives the highlights of each result as excerpts', async () => {
      const call = searchCallOf('search-success');
      const fixture = fixtureOf('search-success');
      const { provider, ledger, sent } = setup({ steps: [recorded('search-success')] });
      const results = await provider.search(call, context());
      expect(sent).toHaveLength(1);
      expect([sent[0].endpoint, sent[0].method]).toEqual([ENDPOINT, 'POST']);
      // The OpenAPI document states the header `x-api-key` and a body of JSON. The adapter sends one query, its
      // type and a request for the highlights. It sends no objective and no number of results, so the provider
      // gives its default, which the price of a request includes.
      expect(sent[0].headers).toEqual(REQUEST_HEADERS);
      expect(sent[0].body).toEqual(fixture.request.body);
      expect(sent[0].signal).toBeInstanceOf(AbortSignal);
      expect(sent[0].signal.aborted).toBe(false);
      // The documented answer is the reference. Each result states a link, a title and one highlight.
      const documented = resultsOf('search-success');
      expect(documented).toHaveLength(2);
      for (const entry of documented) {
        expect([entry.title !== null, entry.highlights?.length, typeof entry.url]).toEqual([true, 1, 'string']);
      }
      // Each result has one highlight, so its snippet is that highlight. Each link and each title is a string, as
      // stated above.
      expect(results.map((item) => [item.url, item.title])).toEqual(
        documented.map((entry) => [String(entry.url), String(entry.title)]),
      );
      expect(results.map((item) => item.snippet)).toEqual(
        documented.map((entry) => String(entry.highlights?.[0])),
      );
      // The second result states a date of publication. The adapter keeps it as the provider stated it.
      expect(results.map((item) => item.publishedAt)).toEqual([undefined, '2025-04-14T00:00:00.000Z']);
      // The answer states `costDollars` of 0.007 dollars. The adapter reads no charge from the answer. Its estimate
      // comes from the price list: the type `auto` and two results.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0]).toEqual({
        id: 'att_1',
        runId: RUN_ID,
        taskId: 'task_1',
        traceId: 'trace_1',
        reservationId: 'reservation_1',
        provider: 'exa',
        model: 'auto',
        operation: 'search',
        startedAtMs: NOW_MS,
        deadlineMs: NOW_MS + 60_000,
        timeoutMs: 15_000,
        reservation: { costMicroUsd: 7_000, requests: 1 },
        status: 'succeeded',
        endedAtMs: NOW_MS,
        durationMs: 0,
        charge: { kind: 'estimated', costMicroUsd: 7_000 },
      });
      expect(Object.isFrozen(attempts[0])).toBe(true);
      // The record has only JSON data, so a ledger can store it.
      expect(JSON.parse(JSON.stringify(attempts[0]))).toEqual(attempts[0]);
    });

    test('an answer without a result gives no result, and the request keeps its price', async () => {
      const call = searchCallOf('search-empty');
      const { provider, ledger, sent } = setup({ steps: [recorded('search-empty')] });
      expect(await provider.search(call, context())).toEqual([]);
      expect(sent[0].body).toEqual(fixtureOf('search-empty').request.body);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map(classOfAttempt)).toEqual([
        ['succeeded', undefined, { kind: 'estimated', costMicroUsd: 7_000 }],
      ]);
    });

    test('a result without highlights gives no result, with the documented example of a warning', async () => {
      // The page of the best practices states that a warning changes neither the status code nor the results. The
      // adapter is for excerpts, so a result without highlights gives no result.
      const call = searchCallOf('search-without-highlights');
      const { provider, ledger } = setup({ steps: [recorded('search-without-highlights')] });
      expect(await provider.search(call, context())).toEqual([]);
      expect((await ledger.listAttempts(RUN_ID)).map(classOfAttempt)).toEqual([
        ['succeeded', undefined, { kind: 'estimated', costMicroUsd: 7_000 }],
      ]);
    });

    test('a result without highlight text gives no result, and the other results stay', async () => {
      // The OpenAPI document states no member of a result as required.
      const body = answerBody([
        result(pageUrl(0), ['First.']),
        result(pageUrl(1), []),
        result(pageUrl(2), [], { highlights: null }),
        result(pageUrl(3), ['   ', '']),
        result(pageUrl(4), [INVISIBLE]),
        result(pageUrl(5), ['Sixth.']),
      ]);
      const { provider, ledger } = setup({ steps: [json(200, body)] });
      const results = await provider.search({ query: QUERY }, context());
      // The provider billed the request, so a failure of the whole call would only lose the answer.
      expect(results.map((item) => item.url)).toEqual([pageUrl(0), pageUrl(5)]);
      // The provider returned six results. The estimate is the price of the request.
      expect((await ledger.listAttempts(RUN_ID)).map(classOfAttempt)).toEqual([
        ['succeeded', undefined, { kind: 'estimated', costMicroUsd: 7_000 }],
      ]);
    });

    test('a result without a link gives no result, and the other results stay', async () => {
      const noLink = { title: 'No link', publishedDate: null, highlights: ['Text.'] };
      const body = answerBody([noLink, result(pageUrl(1), ['Second.'])]);
      const { provider, ledger } = setup({ steps: [json(200, body)] });
      const results = await provider.search({ query: QUERY }, context());
      expect(results.map((item) => item.url)).toEqual([pageUrl(1)]);
      expect((await ledger.listAttempts(RUN_ID)).map(classOfAttempt)).toEqual([
        ['succeeded', undefined, { kind: 'estimated', costMicroUsd: 7_000 }],
      ]);
    });

    test('a result with a link that the contract refuses gives no result, and the other results stay', async () => {
      // [the defect, the link]
      const CASES: readonly [string, string][] = [
        ['a relative path', '/report-1'],
        ['a file link', 'file:///etc/passwd'],
        ['a link with a user name and a password', 'https://user:pass@www.iana.org/domains/example'],
        ['a link above the limit of the characters', `https://www.iana.org/domains/example?k=${'x'.repeat(2_100)}`],
      ];
      for (const [defect, url] of CASES) {
        const body = answerBody([result(url, ['Text.']), result(HISTORY_URL, ['Text of the page.'])]);
        const { provider } = setup({ steps: [json(200, body)] });
        const results = await provider.search({ query: QUERY }, context());
        // A caller never receives a source with a link that the contract refuses.
        expect([defect, results.map((item) => item.url)]).toEqual([defect, [HISTORY_URL]]);
      }
    });

    test('several highlights give one snippet, a blank line separates them, and a blank highlight is left out', async () => {
      const body = answerBody([result(HISTORY_URL, ['First.', '', '   ', 'Second.'], { title: 'Example Domains' })]);
      const { provider } = setup({ steps: [json(200, body)] });
      expect(await provider.search({ query: QUERY }, context())).toEqual([
        { url: HISTORY_URL, title: 'Example Domains', snippet: 'First.\n\nSecond.' },
      ]);
    });

    test('the title is that of the provider, or the host of the link when it states none that the contract permits', async () => {
      const long = `Title ${'t'.repeat(400)}`;
      const body = answerBody([
        result(pageUrl(0), ['Text.'], { title: 'History  of the\n United Nations ' }),
        result(pageUrl(1), ['Text.'], { title: null }),
        result(pageUrl(2), ['Text.'], { title: '   ' }),
        result('https://WWW.IANA.org/domains/example', ['Text.']),
        result(pageUrl(3), ['Text.'], { title: long }),
      ]);
      const { provider } = setup({ steps: [json(200, body)] });
      const results = await provider.search({ query: QUERY }, context());
      expect(results.map((item) => item.title)).toEqual([
        'History of the United Nations',
        'www.example.org',
        'www.example.org',
        'www.iana.org',
        // The limit of the contract counts code points.
        startOf(long, CONTRACT_LIMITS.sourceTitleChars),
      ]);
    });

    test('the date of publication stays as the provider stated it, and a value of another form gives none', async () => {
      // The OpenAPI document states an ISO 8601 date-time in UTC, for example `2025-04-14T00:00:00.000Z`. A date
      // known only to the day has the time midnight.
      // [the value of the provider, the date of the result]
      const CASES: readonly [string | null | undefined, string | undefined][] = [
        ['2025-04-14T00:00:00.000Z', '2025-04-14T00:00:00.000Z'],
        ['2025-04-14T23:59:59.999Z', '2025-04-14T23:59:59.999Z'],
        [null, undefined],
        [undefined, undefined],
        // A day without a time, or a value of another form: the day is not known.
        ['2025-04-14', undefined],
        ['2025-13-01T00:00:00.000Z', undefined],
        ['2025-04-14T00:00:00.000Z ', undefined],
        ['', undefined],
      ];
      for (const [value, publishedAt] of CASES) {
        const members = value === undefined ? {} : { publishedDate: value };
        const body = answerBody([result(HISTORY_URL, ['Text.'], members)]);
        const { provider } = setup({ steps: [json(200, body)] });
        const [only] = await provider.search({ query: QUERY }, context());
        expect([value, only.publishedAt, 'publishedAt' in only]).toEqual([
          value,
          publishedAt,
          publishedAt !== undefined,
        ]);
      }
    });

    test('a member of an answer or of a result that the adapter does not read is ignored', async () => {
      // The OpenAPI document permits no member of an answer that it does not name, and no call to the live API
      // confirmed that shape. A member that the adapter does not read must not fail the call.
      const body = {
        requestId: SYNTHETIC_ID,
        results: [
          {
            id: HISTORY_URL,
            url: HISTORY_URL,
            title: 'Example Domains',
            author: null,
            highlights: ['Text.'],
            summary: 'A summary.',
            image: null,
            favicon: null,
            subpages: [],
            score: 0.5,
            publishedDate: '2026-09-27T00:00:00.000Z',
          },
        ],
        searchTime: 120.5,
        costDollars: { total: 0.007, search: { neural: 0.007 } },
        resolvedSearchType: 'neural',
        warnings: [{ code: 'IGNORED_FIELD', path: '/startCrawlDate', message: 'Ignored.' }],
        notices: [
          {
            code: 'RESTRICTIONS_RELAXED',
            path: '/query',
            message: 'Relaxed.',
            details: { relaxed: [{ kind: 'site', operator: 'site:usa.diabetes.org' }] },
          },
        ],
      };
      const { provider } = setup({ steps: [json(200, body)] });
      expect(await provider.search({ query: QUERY }, context())).toEqual([
        { url: HISTORY_URL, title: 'Example Domains', snippet: 'Text.', publishedAt: '2026-09-27T00:00:00.000Z' },
      ]);
    });

    test('an answer that is not JSON, or that has another form, is invalid_response', async () => {
      const one = (members: Record<string, unknown>): string => JSON.stringify(answerBody([members]));
      const link = { url: HISTORY_URL };
      const text = { url: HISTORY_URL, highlights: ['Text.'] };
      // [the defect, the body of a successful answer, the member that the error names]
      const CASES: readonly [string, string, string][] = [
        ['an empty body', '', 'body'],
        ['an HTML page', '<html>Bad Gateway</html>', 'body'],
        ['a body that is a list', '[]', 'body'],
        ['an object without results', JSON.stringify({ requestId: SYNTHETIC_ID }), 'results'],
        ['results that is an object', JSON.stringify({ results: {} }), 'results'],
        ['a result that is text', JSON.stringify({ results: [HISTORY_URL] }), 'results[0]'],
        ['a link that is null', one({ ...text, url: null }), 'results[0].url'],
        ['a link that is a number', one({ ...text, url: 7 }), 'results[0].url'],
        ['a title that is a number', one({ ...text, title: 7 }), 'results[0].title'],
        ['a date that is a number', one({ ...text, publishedDate: 7 }), 'results[0].publishedDate'],
        ['highlights that are text', one({ ...link, highlights: 'Text.' }), 'results[0].highlights'],
        ['a highlight that is a number', one({ ...link, highlights: [7] }), 'results[0].highlights[0]'],
      ];
      const { provider, ledger, sent } = setup({ steps: CASES.map(([, body]) => raw(200, body)) });
      for (const [defect, , member] of CASES) {
        const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
        expect([defect, ...classOf(error), error.provider, error.operation]).toEqual([
          defect,
          'invalid_response',
          true,
          false,
          member,
          'exa',
          'search',
        ]);
        // An error of a member states its path. An error of the whole body states the problem only.
        if (member !== 'body') expect(error.message).toContain(`${member}: `);
      }
      expect(sent).toHaveLength(CASES.length);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => [attempt.status, attempt.error?.code])).toEqual(
        CASES.map(() => ['failed', 'invalid_response']),
      );
    });

    test('no answer within the limit of the adapter is a timeout, and the adapter sends once', async () => {
      const limited = configuration((value) => {
        value.timeouts.fastMs = 40;
      });
      // A second answer is available. The adapter must not retry the call.
      const { provider, ledger, sent } = setup({
        configuration: limited,
        steps: [recorded('search-timeout'), recorded('search-success')],
      });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([...classOf(error), error.provider, error.operation, error.attemptId]).toEqual([
        'timeout',
        true,
        true,
        undefined,
        'exa',
        'search',
        'att_1',
      ]);
      expect(error.message).toBe('The provider did not answer within 40 ms, the time limit of the call.');
      expect(sent).toHaveLength(1);
      expect(sent[0].signal.aborted).toBe(true);
      // No answer came, so the adapter read no header.
      expect(provider.lastHeaders()).toBeUndefined();
      // The request reached the provider, so its charge is unknown. The ledger keeps the reservation.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual(['failed', 'timeout', { kind: 'uncertain', costMicroUsd: 7_000 }]);
      expect(attempts[0].timeoutMs).toBe(40);
    });

    test('the message of a call that reached no answer states at most five causes, also a cause that is not an error', async () => {
      // The innermost cause is not an error. Six errors are above it.
      let cause: unknown = 'ECONNRESET';
      for (const text of ['six', 'five', 'four', 'three', 'two', 'one']) cause = new TypeError(text, { cause });
      const { provider } = setup({
        steps: [disconnected('fetch failed', cause), disconnected('fetch failed', 'ECONNRESET')],
      });
      const first = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      const second = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([first.code, first.message, second.message]).toEqual([
        'provider_unavailable',
        'The adapter could not reach the provider: fetch failed; one; two; three; four',
        'The adapter could not reach the provider: fetch failed; ECONNRESET',
      ]);
    });

    test('the call ends at the earlier one of the deadline of the stage and the limit of the adapter', async () => {
      // The remaining budget of the stage is shorter than the limit of the adapter.
      const short = setup({ steps: [recorded('search-timeout')] });
      const early = await rejectionOf(() =>
        short.provider.search({ query: QUERY }, context({ deadlineMs: NOW_MS + 30 })),
      );
      const first = (await short.ledger.listAttempts(RUN_ID))[0];
      expect([early.code, first.timeoutMs]).toEqual(['timeout', 30]);
      // The limit of the adapter is shorter than the remaining budget of the stage.
      const limited = configuration((value) => {
        value.timeouts.fastMs = 40;
      });
      const narrow = setup({ configuration: limited, steps: [recorded('search-timeout')] });
      const late = await rejectionOf(() => narrow.provider.search({ query: QUERY }, context()));
      const second = (await narrow.ledger.listAttempts(RUN_ID))[0];
      expect([late.code, second.timeoutMs]).toEqual(['timeout', 40]);
    });

    test('a 429 answer is rate_limited, states no delay, and the adapter sends once', async () => {
      // The page of the error codes states to wait for the seconds of `Retry-After` when that header is present.
      // The file has no such header, because no call confirmed that the live API sends one.
      const call = searchCallOf('search-429');
      const { provider, ledger, sent } = setup({ steps: [recorded('search-429')] });
      const error = await rejectionOf(() => provider.search(call, context()));
      expect([...classOf(error), error.provider, error.operation]).toEqual([
        'rate_limited',
        true,
        true,
        'response.status',
        'exa',
        'search',
      ]);
      expect(error.retryAfterMs).toBeUndefined();
      expect(error.message).toBe(
        'The provider answered 429: Your API key, team, or network exceeded its own rate limit — reduce your ' +
          'request rate. (tag RATE_LIMIT_EXCEEDED)',
      );
      expect(sent).toHaveLength(1);
      expect(sent[0].body).toEqual(fixtureOf('search-429').request.body);
      // The request reached the provider, so its charge is unknown. The ledger keeps the reservation.
      expect((await ledger.listAttempts(RUN_ID)).map(classOfAttempt)).toEqual([
        ['failed', 'rate_limited', { kind: 'uncertain', costMicroUsd: 7_000 }],
      ]);
    });

    test('a 503 answer is provider_unavailable with the tag of the provider, and the adapter sends once', async () => {
      const call = searchCallOf('search-503');
      const { provider, ledger } = setup({ steps: [recorded('search-503')] });
      const error = await rejectionOf(() => provider.search(call, context()));
      expect([...classOf(error), error.retryAfterMs, error.message]).toEqual([
        'provider_unavailable',
        true,
        true,
        'response.status',
        undefined,
        'The provider answered 503: Exa is temporarily over capacity and shed the request before processing it — ' +
          'retry with exponential backoff. (tag SERVICE_OVERLOADED)',
      ]);
      // The page of the error codes states that the provider did not process and did not bill such a request. The
      // adapter cannot read that on the answer, so it states no charge and the ledger keeps the reservation.
      expect((await ledger.listAttempts(RUN_ID)).map(classOfAttempt)).toEqual([
        ['failed', 'provider_unavailable', { kind: 'uncertain', costMicroUsd: 7_000 }],
      ]);
    });

    test('a 400 answer is provider_rejected and a 401 answer is authentication_failed', async () => {
      // The request of the file with 400 states a type that the Search API does not name. The adapter sends it only
      // when the configuration names that type.
      const speed = configuration((value) => {
        value.modes = { fast: 'speed', deep: 'deep' };
        value.prices.searchRequestMicroUsd = { speed: 7_000, deep: 12_000 };
      });
      const malformed = setup({ configuration: speed, steps: [recorded('search-400')] });
      const rejected = await rejectionOf(() => malformed.provider.search(searchCallOf('search-400'), context()));
      expect(malformed.sent[0].body).toEqual(fixtureOf('search-400').request.body);
      expect([...classOf(rejected), rejected.retryable, rejected.message]).toEqual([
        'provider_rejected',
        true,
        false,
        'response.status',
        false,
        'The provider answered 400: Invalid request body | Validation error: Invalid value for type ' +
          '(tag INVALID_REQUEST_BODY)',
      ]);
      const noKey = setup({ steps: [recorded('search-401')] });
      const unknown = await rejectionOf(() => noKey.provider.search(searchCallOf('search-401'), context()));
      expect([...classOf(unknown), unknown.retryable, unknown.message]).toEqual([
        'authentication_failed',
        true,
        false,
        'response.status',
        false,
        'The provider answered 401: The API key is missing, empty, or invalid. (tag INVALID_API_KEY)',
      ]);
    });

    test('a stated retry-after gives the delay of the error, and the adapter does not wait', async () => {
      // spec.md §7.2: the scheduler decides on a new attempt. The adapter reads the delay and sends once.
      const limited = json(
        429,
        refusal('Your API key, team, or network exceeded its own rate limit — reduce your request rate.', 'RATE_LIMIT_EXCEEDED'),
        { 'retry-after': '2' },
      );
      const { provider, ledger, sent } = setup({ steps: [limited] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([classOf(error), error.retryAfterMs, sent.length]).toEqual([
        ['rate_limited', true, true, 'response.status'],
        2_000,
        1,
      ]);
      // The ledger record has only JSON data. The delay is not a member of it.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(JSON.parse(JSON.stringify(attempts[0]))).toEqual(attempts[0]);
      expect(attempts[0].error).toEqual({
        code: 'rate_limited',
        message: 'The provider answered 429: Your API key, team, or network exceeded its own rate limit — reduce ' +
          'your request rate. (tag RATE_LIMIT_EXCEEDED)',
        sent: true,
        retryable: true,
        detail: 'response.status',
      });
    });

    test('each status of an error answer gives the code of its class', async () => {
      // The tags of the first seven rows are those of the page of the error codes. The page states that its set of
      // tags is open, so the other tags are examples.
      // [the status, the tag, the code, `true` when the code can get a new attempt]
      const CASES: readonly [number, string, ProviderErrorCode, boolean][] = [
        [400, 'INVALID_REQUEST', 'provider_rejected', false],
        [401, 'INVALID_API_KEY', 'authentication_failed', false],
        [402, 'NO_MORE_CREDITS', 'provider_rejected', false],
        [403, 'FEATURE_DISABLED', 'authentication_failed', false],
        [404, 'NOT_FOUND', 'provider_rejected', false],
        [422, 'INVALID_REQUEST', 'provider_rejected', false],
        [429, 'RATE_LIMIT_EXCEEDED', 'rate_limited', true],
        [500, 'INTERNAL_SERVER_ERROR', 'provider_unavailable', true],
        [503, 'SERVICE_OVERLOADED', 'provider_unavailable', true],
        [504, 'TIMEOUT', 'provider_unavailable', true],
      ];
      const { provider, ledger, sent } = setup({
        steps: CASES.map(([status, tag]) => json(status, refusal('The request failed.', tag))),
      });
      for (const [status, tag, code, retryable] of CASES) {
        const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
        expect([status, error.code, error.retryable, error.sent, error.retryAfterMs, error.message]).toEqual([
          status,
          code,
          retryable,
          true,
          undefined,
          `The provider answered ${status}: The request failed. (tag ${tag})`,
        ]);
      }
      expect(sent).toHaveLength(CASES.length);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => attempt.error?.code)).toEqual(CASES.map(([, , code]) => code));
      // spec.md §7.2: an exhausted budget gets no retry. The status 402 is `provider_rejected`.
      expect(attempts[2].error?.retryable).toBe(false);
    });

    test('the message of an error answer states the text of its status when the answer has one', async () => {
      const stated: Step = () =>
        Promise.resolve(
          new Response(JSON.stringify(refusal('The request failed.', 'RATE_LIMIT_EXCEEDED')), {
            status: 429,
            statusText: 'Too Many Requests',
          }),
        );
      const { provider } = setup({ steps: [stated] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(error.message).toBe('The provider answered 429 Too Many Requests: The request failed. (tag RATE_LIMIT_EXCEEDED)');
    });

    test('the message of a failed call states the start of a body that is not the form of an error', async () => {
      const long = `<p>${'y'.repeat(250)}</p>`;
      const { provider, sent } = setup({
        steps: [
          raw(500, '<html>Bad Gateway</html>'),
          raw(502, ''),
          json(500, { message: 'No access' }),
          raw(500, long),
        ],
      });
      const errors: ProviderError[] = [];
      for (let index = 0; index < 4; index += 1) {
        errors.push(await rejectionOf(() => provider.search({ query: QUERY }, context())));
      }
      expect(errors.map((error) => error.code)).toEqual([
        'provider_unavailable',
        'provider_unavailable',
        'provider_unavailable',
        'provider_unavailable',
      ]);
      expect(errors.map((error) => error.message)).toEqual([
        'The provider answered 500: <html>Bad Gateway</html>',
        'The provider answered 502.',
        'The provider answered 500: {"message":"No access"}',
        // The body is cut to 200 code points.
        `The provider answered 500: ${startOf(long, 200)}`,
      ]);
      expect(sent).toHaveLength(4);
    });

    test('a maximum above the limit of the configuration is cut to that limit, and the reservation covers it', async () => {
      const narrow = configuration((value) => {
        value.limits.maxResults = 5;
      });
      const { provider, ledger, sent } = setup({
        configuration: narrow,
        steps: [json(200, answerBody(textResults(3)))],
      });
      // The port permits 50 results. The limit of this configuration is lower.
      await provider.search({ query: QUERY, maxResults: 8 }, context());
      expect(sent[0].body).toEqual({ query: QUERY, type: 'auto', numResults: 5, contents: { highlights: true } });
      // The reservation covers five results, which is within the included results. Three results came, so the
      // estimate after the call is the price of the request.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0].reservation).toEqual({ costMicroUsd: 7_000, requests: 1 });
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 7_000 }]);
    });

    test('the documented limit is that of the port, and a request at that limit sends its number', async () => {
      const { provider, ledger, sent } = setup({ steps: [json(200, answerBody([]))] });
      await provider.search({ query: QUERY, maxResults: PROVIDER_LIMITS.maxResults }, context());
      expect(sent[0].body).toEqual({ query: QUERY, type: 'auto', numResults: 50, contents: { highlights: true } });
      // 7,000 for the request, and 1,000 for each of the 40 results above the included results.
      expect((await ledger.listAttempts(RUN_ID))[0].reservation).toEqual({ costMicroUsd: 47_000, requests: 1 });
    });

    test('the estimate after the call counts the results above the included results', async () => {
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
      // [the results of the answer, the charge in micro-USD]
      const CASES: readonly [number, number][] = [
        [0, 7_000],
        [10, 7_000],
        [11, 8_000],
        [12, 9_000],
        [20, 17_000],
      ];
      const { provider, ledger } = setup({ steps: CASES.map(([count]) => json(200, answerBody(textResults(count)))) });
      for (const [count] of CASES) expect(await provider.search({ query: QUERY }, own())).toHaveLength(count);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => attempt.charge)).toEqual(
        CASES.map(([, charge]) => ({ kind: 'estimated', costMicroUsd: charge })),
      );
    });

    test('a maximum that the port refuses is invalid_input, and the adapter sends nothing', async () => {
      // [the defect, the request, the member that the error names]
      const CASES: readonly [string, unknown, string][] = [
        ['a maximum of zero', { query: QUERY, maxResults: 0 }, 'request.maxResults'],
        ['a maximum above the limit of the port', { query: QUERY, maxResults: PROVIDER_LIMITS.maxResults + 1 }, 'request.maxResults'],
        ['a maximum that is not an integer', { query: QUERY, maxResults: 1.5 }, 'request.maxResults'],
        ['a maximum that is text', { query: QUERY, maxResults: '10' }, 'request.maxResults'],
        ['no query', { maxResults: 10 }, 'request.query'],
        ['a blank query', { query: '   ' }, 'request.query'],
        ['a query of a format character only', { query: INVISIBLE }, 'request.query'],
        ['a query that is a number', { query: 7 }, 'request.query'],
        ['a query above the limit of the port', { query: OVERLONG(PROVIDER_LIMITS.queryChars) }, 'request.query'],
        ['a mode that the port does not name', { query: QUERY, mode: 'turbo' }, 'request.mode'],
        ['a request that is text', QUERY, 'request'],
        ['no request', undefined, 'request'],
      ];
      const { provider, ledger, sent } = setup();
      for (const [defect, request, detail] of CASES) {
        const error = await rejectionOf(() => provider.search(request as never, context()));
        expect([defect, ...classOf(error), error.provider, error.operation]).toEqual([
          defect,
          'invalid_input',
          false,
          false,
          detail,
          'exa',
          'search',
        ]);
        expect(error.message).toContain(detail);
      }
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
    });

    test('a frozen request gives no error: the adapter does not change the request of the caller', async () => {
      const { provider, sent } = setup({ steps: [json(200, answerBody([]))] });
      expect(await provider.search(Object.freeze({ query: QUERY, maxResults: 5 }), context())).toEqual([]);
      expect(sent[0].body).toEqual({ query: QUERY, type: 'auto', numResults: 5, contents: { highlights: true } });
    });

    test('the mode deep sends the type of the configuration with its price and its own time limit', async () => {
      const { provider, ledger, sent } = setup({ steps: [json(200, answerBody([]))] });
      await provider.search({ query: QUERY, mode: 'deep' }, context());
      // spec.md §4.4: a deeper mode serves only a material unresolved gap. The policy of retrieval refuses the mode
      // without a gap. The adapter sends what it receives.
      expect(sent[0].body).toEqual({ query: QUERY, type: 'deep', contents: { highlights: true } });
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0]).toMatchObject({
        model: 'deep',
        timeoutMs: 30_000,
        reservation: { costMicroUsd: 12_000, requests: 1 },
        charge: { kind: 'estimated', costMicroUsd: 12_000 },
      });
    });

    test('the adapter does not retry: a failed call sends one request, and a new call is that of the caller', async () => {
      // spec.md §7.2: the scheduler decides. The policy of retrieval makes the new attempt.
      const { provider, sent } = setup({ steps: [recorded('search-503'), recorded('search-success')] });
      await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(sent).toHaveLength(1);
      expect(await provider.search({ query: QUERY }, context())).toHaveLength(2);
      expect(sent).toHaveLength(2);
    });

    test('an incomplete CallContext is invalid_context, and the adapter sends nothing', async () => {
      // [the defect, the context]
      const CASES: readonly [string, unknown][] = [
        ['no context', undefined],
        ['the value null', null],
        ['a missing run', { ...context(), runId: undefined }],
        ['a blank task', { ...context(), taskId: ' ' }],
        ['a missing trace', { ...context(), traceId: undefined }],
        ['a missing reservation', { ...context(), reservationId: undefined }],
        ['a deadline of zero', { ...context(), deadlineMs: 0 }],
        ['a deadline that is not an integer', { ...context(), deadlineMs: 1.5 }],
        ['a signal that is text', { ...context(), signal: 'none' }],
      ];
      const { provider, ledger, sent } = setup();
      for (const [defect, value] of CASES) {
        const error = await rejectionOf(() => provider.search({ query: QUERY }, value as CallContext));
        expect([defect, ...classOf(error), error.provider, error.operation]).toEqual([
          defect,
          'invalid_context',
          false,
          false,
          expect.any(String),
          'exa',
          'search',
        ]);
      }
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
    });

    test('a call that is cancelled or too late is not sent and has no attempt', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('search-success')] });
      const controller = new AbortController();
      controller.abort();
      const cancelled = await rejectionOf(() =>
        provider.search({ query: QUERY }, context({ signal: controller.signal })),
      );
      // A cancellation is not a failure of the provider: the scheduler decides what follows.
      expect([...classOf(cancelled), cancelled.message]).toEqual([
        'cancelled',
        false,
        false,
        undefined,
        'The call was cancelled before it was sent.',
      ]);
      const late = await rejectionOf(() => provider.search({ query: QUERY }, context({ deadlineMs: NOW_MS })));
      expect([...classOf(late), late.message]).toEqual([
        'timeout',
        false,
        true,
        undefined,
        'The deadline of the stage passed 0 ms before the call, so the adapter sent nothing.',
      ]);
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
    });

    test('a call that the caller cancels ends with cancelled, before or after the request reached the provider', async () => {
      // The cancellation comes while the ledger records the attempt. The adapter sends nothing then: `sent` is
      // false and the charge is none. The caller of the ledger states the message of a call that was in progress.
      const early = setup({ steps: [recorded('search-timeout')] });
      const before = new AbortController();
      const pendingBefore = early.provider.search({ query: QUERY }, context({ signal: before.signal }));
      before.abort();
      const notSent = await rejectionOf(() => pendingBefore);
      expect([...classOf(notSent), notSent.attemptId, notSent.message]).toEqual([
        'cancelled',
        false,
        false,
        undefined,
        'att_1',
        'The call was cancelled before the provider answered.',
      ]);
      expect(early.sent).toEqual([]);
      expect(classOfAttempt((await early.ledger.listAttempts(RUN_ID))[0])).toEqual([
        'failed',
        'cancelled',
        { kind: 'none', costMicroUsd: 0 },
      ]);
      // The cancellation comes after the request reached the provider. The provider may have charged for it.
      const late = setup({ steps: [recorded('search-timeout')] });
      const after = new AbortController();
      const pendingAfter = late.provider.search({ query: QUERY }, context({ signal: after.signal }));
      while (late.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      after.abort();
      const sent = await rejectionOf(() => pendingAfter);
      expect([...classOf(sent), sent.provider, sent.attemptId, sent.message]).toEqual([
        'cancelled',
        true,
        false,
        undefined,
        'exa',
        'att_1',
        'The call was cancelled before the provider answered.',
      ]);
      expect([late.sent.length, late.sent[0].signal.aborted]).toEqual([1, true]);
      expect(classOfAttempt((await late.ledger.listAttempts(RUN_ID))[0])).toEqual([
        'failed',
        'cancelled',
        { kind: 'uncertain', costMicroUsd: 7_000 },
      ]);
    });

    test('a ledger that cannot record the call stops it before the adapter sends', async () => {
      const { provider, sent } = setup({ ledger: new OfflineLedger() });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'ledger_unavailable',
        false,
        false,
        undefined,
        'The attempt ledger did not record the call, so the adapter did not call the provider: The ledger is offline.',
      ]);
      expect(sent).toEqual([]);
    });
  });

  describe('highlights as source snapshots', () => {
    const CAPTURE = { runId: RUN_ID, retrievedAt: NOW_TEXT, provider: 'exa' as const };

    test('each result becomes a search_excerpt snapshot with the canonical link, the hash and the time', async () => {
      // spec.md §4.4: use the search excerpt first. Keep the time of retrieval, the date of publication when it is
      // known, and the content hash.
      const call = searchCallOf('search-success');
      const { provider } = setup({ steps: [recorded('search-success')] });
      const results = await provider.search(call, context());
      const snapshots = results.map((item) => excerptSnapshotOf(item, CAPTURE, SITE));
      expect(snapshots).toHaveLength(2);
      for (const [index, snapshot] of snapshots.entries()) {
        const item = results[index];
        // Each snapshot passes the contract of a source.
        expect(parseContract(SourceSnapshotSchema, snapshot)).toEqual(snapshot);
        expect(Object.isFrozen(snapshot)).toBe(true);
        expect([snapshot.runId, snapshot.provider, snapshot.captureType, snapshot.retrievedAt]).toEqual([
          RUN_ID,
          'exa',
          'search_excerpt',
          NOW_TEXT,
        ]);
        // The snapshot has the link that the provider stated and its canonical form.
        expect([snapshot.url, snapshot.canonicalUrl]).toEqual([item.url, canonicalizeUrl(item.url)]);
        expect([snapshot.title, snapshot.contentHash]).toEqual([item.title, contentHashOf(item.snippet)]);
        expect([snapshot.id, snapshot.contentRef]).toEqual([
          sourceIdOf(snapshot.canonicalUrl, 'search_excerpt', snapshot.contentHash),
          `exa/${snapshot.id}`,
        ]);
        expect(snapshot.publishedAt).toBe(item.publishedAt);
      }
      expect(snapshots.map((snapshot) => snapshot.publishedAt)).toEqual([undefined, '2025-04-14T00:00:00.000Z']);
      // The provider gives the same document at two links. Each link gives its own source.
      expect(new Set(snapshots.map((snapshot) => snapshot.id)).size).toBe(2);
    });

    test('a snapshot states that a search result is a snippet of a page and not a passage of a source that a reader inspected', async () => {
      // spec.md §4.4: the search excerpt comes first. A passage comes from a source that the evidence ledger holds.
      const body = answerBody([result(HISTORY_URL, ['Example domains are for examples.'], { title: 'Example Domain' })]);
      const { provider } = setup({ steps: [json(200, body)] });
      const [item] = await provider.search({ query: QUERY }, context());
      const snapshot = excerptSnapshotOf(item as SearchResult, CAPTURE, SITE);
      expect(snapshot.captureType).toBe('search_excerpt');
      expect(snapshot.contentRef).toBe(`exa/${snapshot.id}`);
    });
  });

  describe('headers of the rate limit', () => {
    test('the documented configuration names the two headers of the queue of the rate limit and no header of a quota', () => {
      // The OpenAPI document states `x-exa-queued` and `x-exa-queue-ms` on an answer that succeeds, and no header
      // of a quota.
      expect(DOCUMENTED_EXA_CONFIGURATION.headers).toEqual({
        rateLimit: ['x-exa-queued', 'x-exa-queue-ms'],
        quota: [],
      });
    });

    test('the adapter reads the headers that the configuration names', async () => {
      const headers = { 'x-exa-queued': 'true', 'x-exa-queue-ms': '412', 'x-request-id': SYNTHETIC_ID };
      const { provider } = setup({ steps: [json(200, answerBody([]), headers)] });
      // spec.md §7.2: reconcile with the rate-limit headers when they are available.
      expect(provider.lastHeaders()).toBeUndefined();
      await provider.search({ query: QUERY }, context());
      const state = provider.lastHeaders() as ExaHeaders;
      // The request identifier is not a header of a rate limit, so the adapter keeps no value of it.
      expect(state).toEqual({ status: 200, rateLimit: { 'x-exa-queued': 'true', 'x-exa-queue-ms': '412' }, quota: {} });
      expect('retryAfterMs' in state).toBe(false);
      // No caller can change the state.
      expect([Object.isFrozen(state), Object.isFrozen(state.rateLimit), Object.isFrozen(state.quota)]).toEqual([
        true,
        true,
        true,
      ]);
    });

    test('the names of the headers come from the configuration, and a name has no case', async () => {
      const custom = configuration((value) => {
        value.headers.quota = ['X-Quota-Remaining'];
        value.headers.rateLimit = ['X-RateLimit-Remaining'];
      });
      const { provider } = setup({
        configuration: custom,
        steps: [
          json(200, answerBody([]), { 'X-QUOTA-REMAINING': '42', 'x-ratelimit-remaining': '5', 'x-exa-queued': 'true' }),
        ],
      });
      await provider.search({ query: QUERY }, context());
      // A name of the answer that the configuration does not name is not kept.
      expect(provider.lastHeaders()).toEqual({
        status: 200,
        rateLimit: { 'x-ratelimit-remaining': '5' },
        quota: { 'x-quota-remaining': '42' },
      });
    });

    test('an answer without these headers gives empty records', async () => {
      const { provider } = setup({ steps: [recorded('search-success')] });
      await provider.search({ query: QUERY }, context());
      expect(provider.lastHeaders()).toEqual({ status: 200, rateLimit: {}, quota: {} });
    });

    test('the state is that of the last answer, also of an error answer', async () => {
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
      const headers = { 'x-exa-queued': 'true', 'x-exa-queue-ms': '1500' };
      const { provider } = setup({
        steps: [json(200, answerBody([]), headers), recorded('search-429'), recorded('search-401')],
      });
      await provider.search({ query: QUERY }, own());
      expect(provider.lastHeaders()).toEqual({
        status: 200,
        rateLimit: { 'x-exa-queued': 'true', 'x-exa-queue-ms': '1500' },
        quota: {},
      });
      // The built answer with 429 states no header of the queue and no `retry-after`.
      await rejectionOf(() => provider.search({ query: QUERY }, own()));
      expect(provider.lastHeaders()).toEqual({ status: 429, rateLimit: {}, quota: {} });
      await rejectionOf(() => provider.search({ query: QUERY }, own()));
      expect(provider.lastHeaders()).toEqual({ status: 401, rateLimit: {}, quota: {} });
    });

    test('the state states the delay that the header `retry-after` stated', async () => {
      const { provider } = setup({
        steps: [json(429, refusal('The request failed.', 'RATE_LIMIT_EXCEEDED'), { 'retry-after': '2' })],
      });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([error.code, error.retryAfterMs]).toEqual(['rate_limited', 2_000]);
      // A scheduler reads the delay in the state of the last answer.
      expect(provider.lastHeaders()).toEqual({ status: 429, rateLimit: {}, quota: {}, retryAfterMs: 2_000 });
    });

    test('a call that reached no answer keeps the state of the last answer', async () => {
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
      const limited = configuration((value) => {
        value.timeouts.fastMs = 40;
      });
      const { provider } = setup({
        configuration: limited,
        steps: [recorded('search-success'), disconnected('fetch failed'), recorded('search-timeout')],
      });
      await provider.search({ query: QUERY }, own());
      await rejectionOf(() => provider.search({ query: QUERY }, own()));
      await rejectionOf(() => provider.search({ query: QUERY }, own()));
      expect(provider.lastHeaders()?.status).toBe(200);
    });
  });

  describe('the key of the account', () => {
    test('the key is in the header of each request and in no message and no record', async () => {
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
      const echo = refusal(`Invalid API key: ${API_KEY}.`, 'INVALID_API_KEY');
      // A provider can state the key that it refuses in its message, and an error of the client can state the value
      // of a header. The adapter replaces the key in each message.
      const { provider, ledger, sent } = setup({
        steps: [
          recorded('search-success'),
          recorded('search-429'),
          raw(500, `<p>${API_KEY}</p>`),
          json(401, echo),
          json(400, echo),
          raw(200, '<html>'),
          disconnected(`invalid header value "${API_KEY}"`),
          interrupted(200),
        ],
      });
      expect(await provider.search({ query: QUERY }, own())).toHaveLength(2);
      const errors: ProviderError[] = [];
      for (const request of [
        { query: QUERY },
        { query: QUERY },
        { query: QUERY },
        { query: QUERY },
        { query: QUERY },
        { query: QUERY },
        { query: QUERY },
        { query: OVERLONG(PROVIDER_LIMITS.queryChars) },
        { query: '   ' },
      ]) {
        errors.push(await rejectionOf(() => provider.search(request, own())));
      }
      // Each kind of failure that can state text from outside occurred: a limit, an error status, a message that is
      // not JSON, a connection that failed and a body that stopped.
      expect(errors.map((error) => error.code)).toEqual([
        'rate_limited',
        'provider_unavailable',
        'authentication_failed',
        'provider_rejected',
        'invalid_response',
        'provider_unavailable',
        'provider_unavailable',
        'invalid_input',
        'invalid_input',
      ]);
      expect(errors[2].message).toBe('The provider answered 401: Invalid API key: [redacted]. (tag INVALID_API_KEY)');
      expect(errors[1].message).toBe('The provider answered 500: <p>[redacted]</p>');
      expect(errors[5].message).toBe('The adapter could not reach the provider: invalid header value "[redacted]"');
      // The key is in the header of each request that the adapter sent, and in no other place.
      expect(sent).toHaveLength(8);
      for (const request of sent) expect(request.headers['x-api-key']).toBe(API_KEY);
      const stated = JSON.stringify({
        errors: errors.map((error) => [error.message, error.detail, error.toInfo()]),
        records: await ledger.listAttempts(RUN_ID),
        headers: provider.lastHeaders(),
        summary: await ledger.summarize(RUN_ID),
      });
      expect(stated.includes(API_KEY)).toBe(false);
    });

    test('the error of a bad key states the defect and not the value', () => {
      const error = thrownBy(() => setup({ apiKey: `${API_KEY}\n` }));
      expect(classOf(error)).toEqual(['adapter_error', false, false, 'options.apiKey']);
      expect(error.message.includes(API_KEY)).toBe(false);
    });
  });

  describe('helpers of the adapter', () => {
    test('errorTextOf states the message of the provider with its tag, or the start of the body', () => {
      const envelope = (error: unknown, tag?: unknown): string =>
        JSON.stringify(tag === undefined ? { error } : { error, tag });
      // [the body of the answer, the text of the message]
      const CASES: readonly [string, string][] = [
        ['', ''],
        ['   \n  ', ''],
        // The example of the page of the error codes.
        [
          JSON.stringify({
            requestId: '67207943fab9832d162b5317f4cca830',
            error: 'Invalid request body | Validation error: Invalid value for type',
            tag: 'INVALID_REQUEST_BODY',
          }),
          'Invalid request body | Validation error: Invalid value for type (tag INVALID_REQUEST_BODY)',
        ],
        // A message without a tag.
        [envelope('Bad request'), 'Bad request'],
        [JSON.stringify({ error: { message: 'Bad request' } }), '{"error":{"message":"Bad request"}}'],
        // A blank message gives the body of the answer, with its whitespace as one space.
        [envelope('   '), '{"error":" "}'],
        [envelope(''), '{"error":""}'],
        // A blank tag states no tag.
        [envelope('No access', '  '), 'No access'],
        ['<html>  <body>Server\n error</body> </html>', '<html> <body>Server error</body> </html>'],
        // The message is cut to 200 code points, and the tag to 64. Their whitespace is one space.
        [envelope('y'.repeat(250)), 'y'.repeat(200)],
        [envelope('m'.repeat(250), 'T'.repeat(100)), `${'m'.repeat(200)} (tag ${'T'.repeat(64)})`],
        // The cut counts code points, so a character of two code units stays whole.
        [envelope(`${ROCKET.repeat(150)}${'y'.repeat(100)}`), `${ROCKET.repeat(150)}${'y'.repeat(50)}`],
        // A body that is not JSON gives its start, cut to 200 code points.
        [`<p>${'y'.repeat(250)}</p>`, `<p>${'y'.repeat(197)}`],
        // A body of JSON that is not an object gives its start.
        ['null', 'null'],
        ['42', '42'],
        ['[1, 2]', '[1, 2]'],
        ['"text"', '"text"'],
      ];
      for (const [body, text] of CASES) {
        expect([body.slice(0, 40), errorTextOf(body)]).toEqual([body.slice(0, 40), text]);
      }
      // The limit of the cut is a parameter.
      expect(errorTextOf(envelope('m'.repeat(250), 'T'.repeat(100)), 20)).toBe(
        `${'m'.repeat(20)} (tag ${'T'.repeat(64)})`,
      );
    });

    test('publishedDateOf gives the value only when it is a date-time that the contract permits', () => {
      // [the value of the provider, the date of the result]
      const CASES: readonly [string | null | undefined, string | undefined][] = [
        ['2025-04-14T00:00:00.000Z', '2025-04-14T00:00:00.000Z'],
        ['2024-02-29T12:30:00.000Z', '2024-02-29T12:30:00.000Z'],
        ['2025-04-14T12:30:00+02:00', '2025-04-14T12:30:00+02:00'],
        [null, undefined],
        [undefined, undefined],
        ['2025-04-14', undefined],
        ['2025-02-29T00:00:00.000Z', undefined],
        ['2025-04-14T25:00:00.000Z', undefined],
        [' 2025-04-14T00:00:00.000Z', undefined],
        ['', undefined],
      ];
      for (const [value, date] of CASES) expect([value, publishedDateOf(value)]).toEqual([value, date]);
    });

    test('searchChargeMicroUsd adds the price of each result above the included results', () => {
      const { prices } = DOCUMENTED_EXA_CONFIGURATION;
      // [the name of the type, the results, the charge in micro-USD]
      const CASES: readonly [string, number, number][] = [
        ['auto', 0, 7_000],
        ['auto', 10, 7_000],
        ['auto', 11, 8_000],
        ['auto', 20, 17_000],
        ['auto', 50, 47_000],
        ['lite', 10, 4_000],
        ['instant', 3, 4_000],
        ['deep', 12, 14_000],
        ['deep-lite', 0, 12_000],
        ['deep-reasoning', 10, 15_000],
      ];
      for (const [type, results, charge] of CASES) {
        expect([type, results, searchChargeMicroUsd(prices, type, results)]).toEqual([type, results, charge]);
      }
    });
  });

  // This test is the last one: it reads the fixtures that each test before it gave to the adapter.
  test('each built answer is the input of a test', () => {
    expect([...used].sort()).toEqual(fixtureNames());
  });
});
