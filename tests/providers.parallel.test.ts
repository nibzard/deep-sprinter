import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { ContractValidationError, parseContract } from '../src/service/validation/errors';
import { SourceSnapshotSchema } from '../src/service/validation/schemas';
import {
  DOCUMENTED_PARALLEL_CONFIGURATION,
  InMemoryProviderAttemptLedger,
  PROVIDER_LIMITS,
  ParallelConfigurationSchema,
  ProviderError,
  canonicalizeUrl,
  contentHashOf,
  createParallelSearchProvider,
  excerptSnapshotOf,
  sourceIdOf,
  type AttemptOutcome,
  type AttemptStart,
  type CallContext,
  type ParallelConfiguration,
  type ParallelHeaders,
  type ParallelSearchProvider,
  type ProviderAttempt,
  type ProviderAttemptLedger,
  type ProviderErrorCode,
  type SearchResult,
  type UsageSummary,
} from '../src/providers/index';
import { publicationDateOf, searchChargeMicroUsd } from '../src/providers/parallel/contract';
import {
  errorTextOf,
  headerValuesOf,
  httpFailureCode,
  retryAfterMsOf,
  withoutSecret,
} from '../src/providers/parallel/http';

// The Parallel search adapter (spec.md §4.4). No test reaches a network: each test gives the adapter a client that
// answers with a recorded fixture or with a scripted answer. The files under fixtures/parallel come from the public
// documentation of Parallel of 2026-11-28 and not from a call to the live API. The live validation is T021.

const RUN_ID = 'run_parallel_test';
/** A clock that does not move: 2026-11-28T21:30:00.000Z. */
const NOW_MS = Date.UTC(2026, 10, 28, 21, 30);
const NOW_TEXT = '2026-11-28T21:30:00.000Z';
// The position of the key of an account. No test has a real key.
const API_KEY = 'test-key-not-a-secret';
const SITE = { provider: 'parallel', operation: 'search' } as const;
const FIXTURES_DIR = join(import.meta.dir, 'fixtures', 'parallel');
const QUERY = 'Parallel Web Systems products';
const SEARCH_ENDPOINT = 'https://api.parallel.ai/v1/search';
const EXTRACT_ENDPOINT = 'https://api.parallel.ai/v1/extract';
const REQUEST_HEADERS = { 'x-api-key': API_KEY, 'content-type': 'application/json', accept: 'application/json' };
const HISTORY_URL = 'https://www.iana.org/domains/example';
const UN_URL = 'https://www.un.org/en/about-us/history-of-the-un';
const SCAN_URL = 'https://www.example.com/scanned';
const PAGE_URL = 'https://www.example.org/page';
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
function configuration(change?: (value: ParallelConfiguration) => void): ParallelConfiguration {
  const copy = structuredClone(DOCUMENTED_PARALLEL_CONFIGURATION);
  change?.(copy);
  return copy;
}

// The form of a file under fixtures/parallel: a recorded answer of the provider, or the absence of an answer.
const FixtureSchema = z.strictObject({
  name: z.string(),
  source: z.string(),
  request: z.strictObject({
    method: z.literal('POST'),
    path: z.string().startsWith('/v1/'),
    body: z.unknown().optional(),
  }),
  response: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('answer'),
      status: z.int().min(100).max(599),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional(),
    }),
    z.strictObject({ kind: z.literal('no-answer'), cause: z.string() }),
  ]),
});
type Fixture = z.output<typeof FixtureSchema>;
type Recorded = Extract<Fixture['response'], { kind: 'answer' }>;

// The members of an answer that the documentation states and that the adapter reads.
const DocumentedPage = z.object({
  url: z.string(),
  title: z.string().nullable(),
  excerpts: z.array(z.string()),
  publish_date: z.string().nullable(),
});
const DocumentedSearchAnswer = z.object({ results: z.array(DocumentedPage) });
const DocumentedExtractPage = DocumentedPage.extend({ full_content: z.string().nullable() });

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

function pagesOf(name: string): z.output<typeof DocumentedPage>[] {
  return parseContract(DocumentedSearchAnswer, answerOf(name).body).results;
}

function extractPagesOf(name: string): z.output<typeof DocumentedExtractPage>[] {
  return parseContract(z.object({ results: z.array(DocumentedExtractPage) }), answerOf(name).body).results;
}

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

/** The client gives the answer of a recorded fixture: an answer, or no answer before the call ends. */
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

/** A page of an answer. The members that the adapter reads have the value that the provider states for "none". */
function page(
  url: string,
  excerpts: readonly string[],
  members: Record<string, unknown> = {},
): Record<string, unknown> {
  return { url, title: null, publish_date: null, excerpts: [...excerpts], ...members };
}

/** The body of a successful answer of a search, in the form of V1SearchResponse. */
function searchBody(results: readonly unknown[]): Record<string, unknown> {
  return {
    search_id: 'search_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c',
    results,
    warnings: null,
    usage: [{ name: 'sku_search', count: 1 }],
    session_id: 'session_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c',
  };
}

/** The body of a successful answer of an extraction, in the form of V1ExtractResponse. */
function extractBody(results: readonly unknown[], errors: readonly unknown[] = []): Record<string, unknown> {
  return {
    extract_id: 'extract_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c',
    results,
    errors,
    warnings: null,
    usage: [{ name: 'sku_extract_excerpts', count: results.length }],
    session_id: 'session_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c',
  };
}

/** The body of an error answer, in the form of ErrorResponse of the OpenAPI document. */
function refusal(message: string): Record<string, unknown> {
  return { type: 'error', error: { ref_id: 'ref_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c', message, detail: null } };
}

/** `count` pages with text, for an answer of a search. */
const textPages = (count: number): Record<string, unknown>[] =>
  Array.from({ length: count }, (_, index) => page(pageUrl(index), [`Text ${index}.`]));

interface Setup {
  readonly provider: ParallelSearchProvider;
  readonly ledger: ProviderAttemptLedger;
  readonly sent: SentRequest[];
}

interface SetupOptions {
  readonly steps?: readonly Step[];
  readonly configuration?: ParallelConfiguration;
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
  const provider = createParallelSearchProvider({
    apiKey: options.apiKey ?? API_KEY,
    configuration: options.configuration ?? DOCUMENTED_PARALLEL_CONFIGURATION,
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
  throw new Error('No test of the Parallel adapter may reach a network.');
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

describe('the Parallel search adapter', () => {
  describe('the configuration', () => {
    test('the documented configuration passes its schema and states the contract of 2026-11-28', () => {
      const parsed = parseContract(ParallelConfigurationSchema, DOCUMENTED_PARALLEL_CONFIGURATION);
      expect(parsed).toEqual(DOCUMENTED_PARALLEL_CONFIGURATION);
      // spec.md §4.4: the endpoints and the names of the modes are configuration. These are the values of the v1 API.
      expect(parsed.searchEndpoint).toBe(SEARCH_ENDPOINT);
      expect(parsed.extractEndpoint).toBe(EXTRACT_ENDPOINT);
      expect(parsed.modes).toEqual({ fast: 'fast', deep: 'advanced' });
      // spec.md §12.2: the prices are deployment configuration. One dollar for 1,000 requests and for 1,000 results.
      expect(parsed.prices).toEqual({
        effectiveDate: '2026-11-28',
        searchRequestMicroUsd: { turbo: 1_000, fast: 1_000, basic: 5_000, advanced: 5_000 },
        includedResults: 10,
        additionalResultMicroUsd: 1_000,
        extractPageMicroUsd: 1_000,
      });
      // The service returns at most 20 results and reads at most 20 links in one extraction.
      expect(parsed.limits).toEqual({ queryChars: PROVIDER_LIMITS.queryChars, maxResults: 20, urlsPerExtract: 20 });
      expect(parsed.timeouts).toEqual({ searchMs: 15_000, extractMs: 60_000 });
      // The documentation states the quota of each minute, and no header that states a quota or a rate limit.
      // The names are the usual ones, and the configuration can replace each.
      expect(parsed.headers).toEqual({
        rateLimit: [
          'retry-after',
          'ratelimit-limit',
          'ratelimit-remaining',
          'ratelimit-reset',
          'x-ratelimit-limit',
          'x-ratelimit-remaining',
          'x-ratelimit-reset',
        ],
        quota: [],
      });
      // No holder of the configuration can change the values that the documentation states.
      expect(Object.isFrozen(DOCUMENTED_PARALLEL_CONFIGURATION.prices.searchRequestMicroUsd)).toBe(true);
      expect(Object.isFrozen(DOCUMENTED_PARALLEL_CONFIGURATION.headers.rateLimit)).toBe(true);
    });

    // [the defect, the member that the error names, the change]
    const BAD_CONFIGURATIONS: readonly [string, string, (value: ParallelConfiguration) => void][] = [
      ['a query in the search endpoint', 'searchEndpoint', (value) => {
        value.searchEndpoint = `${SEARCH_ENDPOINT}?key=1`;
      }],
      ['a fragment in the extraction endpoint', 'extractEndpoint', (value) => {
        value.extractEndpoint = `${EXTRACT_ENDPOINT}#part`;
      }],
      ['a user name and a password in an endpoint', 'searchEndpoint', (value) => {
        value.searchEndpoint = 'https://reader:secret@api.parallel.ai/v1/search';
      }],
      ['an endpoint that is not absolute', 'searchEndpoint', (value) => {
        value.searchEndpoint = 'api.parallel.ai/v1/search';
      }],
      ['an endpoint with another scheme', 'searchEndpoint', (value) => {
        value.searchEndpoint = 'ftp://api.parallel.ai/v1/search';
      }],
      ['a mode that has no price', 'prices.searchRequestMicroUsd', (value) => {
        value.modes = { fast: 'speed', deep: 'advanced' };
      }],
      ['a deep mode that has no price', 'prices.searchRequestMicroUsd', (value) => {
        value.modes = { fast: 'fast', deep: 'performance' };
      }],
      ['an endpoint above the limit of the characters of a link', 'searchEndpoint', (value) => {
        value.searchEndpoint = `${SEARCH_ENDPOINT}/${'x'.repeat(CONTRACT_LIMITS.urlChars)}`;
      }],
      ['a blank mode', 'modes.fast', (value) => {
        value.modes = { fast: '   ', deep: 'advanced' };
      }],
      ['a blank deep mode name that has a price', 'modes.deep', (value) => {
        value.modes = { fast: 'fast', deep: '   ' };
        value.prices.searchRequestMicroUsd = { fast: 1_000, '   ': 5_000 };
      }],
      ['a deep mode name of 65 characters that has a price', 'modes.deep', (value) => {
        const name = 'x'.repeat(65);
        value.modes = { fast: 'fast', deep: name };
        value.prices.searchRequestMicroUsd = { fast: 1_000, [name]: 5_000 };
      }],
      ['a negative price of an additional result', 'prices.additionalResultMicroUsd', (value) => {
        value.prices.additionalResultMicroUsd = -1;
      }],
      ['a negative price of a page of an extraction', 'prices.extractPageMicroUsd', (value) => {
        value.prices.extractPageMicroUsd = -1;
      }],
      ['a negative number of included results', 'prices.includedResults', (value) => {
        value.prices.includedResults = -1;
      }],
      ['a negative price', 'prices.searchRequestMicroUsd.fast', (value) => {
        value.prices.searchRequestMicroUsd = { turbo: 1_000, fast: -1, basic: 5_000, advanced: 5_000 };
      }],
      ['a price that is not an integer', 'prices.includedResults', (value) => {
        value.prices.includedResults = 1.5;
      }],
      ['a limit of query characters above the limit of the port', 'limits.queryChars', (value) => {
        value.limits.queryChars = PROVIDER_LIMITS.queryChars + 1;
      }],
      ['a limit of results above the limit of the port', 'limits.maxResults', (value) => {
        value.limits.maxResults = PROVIDER_LIMITS.maxResults + 1;
      }],
      ['a limit of links above the limit of the port', 'limits.urlsPerExtract', (value) => {
        value.limits.urlsPerExtract = PROVIDER_LIMITS.urlsPerExtract + 1;
      }],
      ['a limit of zero', 'limits.urlsPerExtract', (value) => {
        value.limits.urlsPerExtract = 0;
      }],
      ['a time limit of zero for a search', 'timeouts.searchMs', (value) => {
        value.timeouts.searchMs = 0;
      }],
      ['a time limit of zero for an extraction', 'timeouts.extractMs', (value) => {
        value.timeouts.extractMs = 0;
      }],
      ['a time limit that is text', 'timeouts.extractMs', (value) => {
        (value.timeouts as { extractMs: unknown }).extractMs = '60000';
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
          'parallel',
          'configure',
        ]);
        expect(error.message).toContain('The configuration of the Parallel adapter is not valid:');
        expect(error.message).toContain(member);
      });
    }

    // [the defect, the key]
    const BAD_KEYS: readonly [string, string][] = [
      ['no text', ''],
      ['a blank text', '   '],
      ['a line break', 'key\nother'],
      ['a tab', 'key\tother'],
      ['a space', 'key other'],
      ['a space at the start', ' key-0123456789abcdef'],
      ['a space at the end', 'key-0123456789abcdef '],
      ['a control character', 'key\u0000other'],
      ['a character that is not ASCII', 'cl\u00e9'],
    ];

    for (const [defect, apiKey] of BAD_KEYS) {
      test(`the adapter refuses a key with ${defect}`, () => {
        const error = thrownBy(() => setup({ apiKey }));
        expect([defect, classOf(error), error.provider, error.operation]).toEqual([
          defect,
          ['adapter_error', false, false, 'options.apiKey'],
          'parallel',
          'configure',
        ]);
        expect(error.message).toContain('options.apiKey must be the key of the provider');
        // The message states the defect and not the value.
        if (apiKey.trim() !== '') expect(error.message.includes(apiKey.trim())).toBe(false);
      });
    }

    test('a key has at most 4,096 characters, and a longer key is refused before a call', async () => {
      const longest = 'k'.repeat(4_096);
      const accepted = setup({ apiKey: longest, steps: [json(200, searchBody([]))] });
      await accepted.provider.search({ query: QUERY }, context());
      expect(accepted.sent[0].headers['x-api-key']).toBe(longest);
      const refused = thrownBy(() => setup({ apiKey: `${longest}k` }));
      expect([classOf(refused), refused.operation]).toEqual([
        ['adapter_error', false, false, 'options.apiKey'],
        'configure',
      ]);
      expect(refused.message).toContain('options.apiKey must be the key of the provider');
    });

    test('the error of an endpoint with credentials states the reason of the rule of a source link', () => {
      const withPassword = configuration((value) => {
        value.searchEndpoint = 'https://reader:secret@api.parallel.ai/v1/search';
      });
      const error = thrownBy(() => setup({ configuration: withPassword }));
      // The cause is the error of the contract, with its issues.
      const issues = (error.cause as ContractValidationError).issues;
      expect(issues.map((issue) => [issue.path, issue.reason])).toEqual([['searchEndpoint', 'url_with_credentials']]);
    });

    test('a configuration of another shape is also refused with a ProviderError', () => {
      const base = configuration();
      const noPrices = { ...base, prices: { ...base.prices, searchRequestMicroUsd: [] } };
      const textLimit = { ...base, limits: { ...base.limits, maxResults: '20' } };
      // [the defect, the configuration, a part of the message]
      const OTHER_SHAPES: readonly [string, unknown, string][] = [
        ['the value undefined', undefined, 'expected object, received undefined'],
        ['the value null', null, 'expected object, received null'],
        ['a number', 7, 'expected object, received number'],
        ['text', DOCUMENTED_PARALLEL_CONFIGURATION.searchEndpoint, 'expected object, received string'],
        ['an empty object', {}, 'searchEndpoint'],
        ['modes that are a number', { ...base, modes: 7 }, 'modes'],
        ['prices that are null', { ...base, prices: null }, 'prices'],
        ['a price list that is a list', noPrices, 'prices.searchRequestMicroUsd'],
        ['a limit that is text', textLimit, 'limits.maxResults'],
      ];
      // The value goes to the adapter as it is: `setup` replaces no value by the documented configuration.
      const make = (value: unknown): ParallelSearchProvider =>
        createParallelSearchProvider({
          apiKey: API_KEY,
          configuration: value as ParallelConfiguration,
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
          'parallel',
          'configure',
        ]);
        expect(error.message).toContain(stated);
      }
    });

    test('the endpoints and the names of the modes come from the configuration', async () => {
      const custom = configuration((value) => {
        value.searchEndpoint = 'https://search.example.org/v1/search';
        value.extractEndpoint = 'https://extract.example.org/v1/extract';
        value.modes = { fast: 'turbo', deep: 'basic' };
        value.prices.searchRequestMicroUsd = { turbo: 700, basic: 2_000 };
      });
      const { provider, ledger, sent } = setup({
        configuration: custom,
        steps: [
          json(200, searchBody([page(pageUrl(0), ['Text.'])])),
          json(200, searchBody([])),
          json(200, extractBody([])),
        ],
      });
      await provider.search({ query: QUERY }, context());
      await provider.search({ query: QUERY, mode: 'deep' }, context());
      await provider.extract({ urls: [HISTORY_URL] }, context());
      expect(sent.map((request) => request.endpoint)).toEqual([
        'https://search.example.org/v1/search',
        'https://search.example.org/v1/search',
        'https://extract.example.org/v1/extract',
      ]);
      expect(sent.map((request) => request.body)).toEqual([
        { search_queries: [QUERY], mode: 'turbo' },
        { search_queries: [QUERY], mode: 'basic' },
        { urls: [HISTORY_URL], advanced_settings: { full_content: true } },
      ]);
      // Each mode has the price of its name in the price list.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => [attempt.model, attempt.reservation.costMicroUsd])).toEqual([
        ['turbo', 700],
        ['basic', 2_000],
        [undefined, 1_000],
      ]);
    });

    test('the adapter keeps its own copy of the configuration', async () => {
      const input = configuration();
      const { provider, sent } = setup({ configuration: input, steps: [json(200, searchBody([]))] });
      input.modes.fast = 'turbo';
      input.searchEndpoint = 'https://elsewhere.example.org/search';
      await provider.search({ query: QUERY }, context());
      expect(sent[0].endpoint).toBe(SEARCH_ENDPOINT);
      expect(sent[0].body).toEqual({ search_queries: [QUERY], mode: 'fast' });
    });

    test('without an injected client, the adapter sends with the client of the runtime', async () => {
      const calls: { endpoint: string; init: RequestInit }[] = [];
      const answer = answerOf('search-success');
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        calls.push({ endpoint: String(input), init: init as RequestInit });
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
      }) as unknown as typeof fetch;
      const provider = createParallelSearchProvider({
        apiKey: API_KEY,
        configuration: DOCUMENTED_PARALLEL_CONFIGURATION,
        now: () => NOW_MS,
      });
      const results = await provider.search({ query: QUERY }, context());
      globalThis.fetch = guardFetch;
      expect(results).toHaveLength(5);
      expect(calls).toHaveLength(1);
      expect(calls[0].endpoint).toBe(SEARCH_ENDPOINT);
      const { init } = calls[0];
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual(REQUEST_HEADERS);
      expect(JSON.parse(init.body as string)).toEqual({ search_queries: [QUERY], mode: 'fast' });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      // An adapter without an injected ledger has its own ledger.
      expect(await provider.ledger.listAttempts(RUN_ID)).toHaveLength(1);
    });
  });

  describe('the recorded answers', () => {
    test('each file has the form of a recorded answer, and no call to the live API made it', () => {
      const names = fixtureNames();
      // A success, an empty result, a timeout, a 429 and a 5xx for each operation, and two more answers.
      expect(names).toEqual([
        'extract-429',
        'extract-503',
        'extract-empty',
        'extract-success',
        'extract-timeout',
        'search-401',
        'search-429',
        'search-503',
        'search-empty',
        'search-headers',
        'search-success',
        'search-timeout',
      ]);
      for (const name of names) {
        const fixture = fixtureOf(name);
        expect([name, fixture.request.path, fixture.request.method]).toEqual([
          name,
          `/v1/${name.slice(0, name.indexOf('-'))}`,
          'POST',
        ]);
        const origin = 'Built on 2026-11-28 from the public documentation of Parallel';
        expect(fixture.source.startsWith(`${origin}, and not from a call to the live API`)).toBe(true);
      }
    });
  });

  describe('search', () => {
    test('a search sends the documented request and gives the results of the answer', async () => {
      const { provider, sent } = setup({ steps: [recorded('search-success')] });
      const results = await provider.search({ query: QUERY }, context());
      expect(sent).toHaveLength(1);
      expect([sent[0].endpoint, sent[0].method]).toEqual([SEARCH_ENDPOINT, 'POST']);
      // The documentation states the header `x-api-key` and a body of JSON.
      expect(sent[0].headers).toEqual(REQUEST_HEADERS);
      expect(sent[0].body).toEqual({ search_queries: [QUERY], mode: 'fast' });
      expect(sent[0].signal).toBeInstanceOf(AbortSignal);
      expect(sent[0].signal.aborted).toBe(false);
      // The answer is the sample of the quickstart of the Search API, with five of its ten results.
      const pages = pagesOf('search-success');
      expect(pages).toHaveLength(5);
      // Each page of the sample states a title.
      expect(pages.map((entry) => entry.title === null)).toEqual([false, false, false, false, false]);
      expect(results.map((result) => [result.url, result.title])).toEqual(
        pages.map((entry) => [entry.url, entry.title ?? '']),
      );
      // Each result of the sample has one excerpt, so its snippet is that excerpt.
      for (const [index, result] of results.entries()) expect(result.snippet).toBe(pages[index].excerpts[0]);
      // The recorded answer is the reference. Its first result is here as the file states it.
      const linkedIn =
        'https://www.linkedin.com/posts/analytics-india-magazine_' +
        'former-twitter-ceo-parag-agrawals-new-startup-activity-7394607179896426497-xdcJ';
      expect(results[0]).toEqual({
        url: linkedIn,
        title: 'Parallel Web Systems raises $100M for AI web access - LinkedIn',
        snippet:
          'Parallel Web Systems raises $100M for AI web access - LinkedIn\n' +
          'His new startup, Parallel Web Systems, has just secured a massive $100 million Series A round ' +
          'at a striking $740 million post-money valuation.',
      });
      expect(results[2].url).toBe('https://parallel.ai/products/search');
      const pressRelease = 'NEW YORK and PALO ALTO, Calif., April 8, 2026 /PRNewswire/ -- Genpact';
      expect(results[3].snippet.startsWith(pressRelease)).toBe(true);
      // Only one page of the sample states a day of publication. The others have no member for it.
      expect(results.map((result) => result.publishedAt)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        '2025-11-19T00:00:00.000Z',
      ]);
      expect(results.map((result) => 'publishedAt' in result)).toEqual([false, false, false, false, true]);
      expect(results[4].url).toBe(
        'https://aimagazine.com/magazines/parag-agrawals-parallel-web-systems-raises-100m-for-ai',
      );
    });

    test('the ledger records the attempt with its reservation, its time limit and its estimated charge', async () => {
      const { provider, ledger } = setup({ steps: [recorded('search-success')] });
      await provider.search(
        { query: QUERY, mode: 'deep', maxResults: 20 },
        context({ taskId: 'task_9', traceId: 'trace_9', reservationId: 'reservation_9' }),
      );
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts).toHaveLength(1);
      // A request for 20 results in the deep mode reserves the price of the request and of 10 results more.
      // Five results came, so the estimate is the price of the request.
      expect(attempts[0]).toEqual({
        id: 'att_1',
        runId: RUN_ID,
        taskId: 'task_9',
        traceId: 'trace_9',
        reservationId: 'reservation_9',
        provider: 'parallel',
        operation: 'search',
        model: 'advanced',
        startedAtMs: NOW_MS,
        deadlineMs: NOW_MS + 60_000,
        timeoutMs: 15_000,
        // advanced: 5,000 for the request, and 1,000 for each of the 10 results above the included results.
        reservation: { costMicroUsd: 15_000, requests: 1 },
        status: 'succeeded',
        endedAtMs: NOW_MS,
        durationMs: 0,
        charge: { kind: 'estimated', costMicroUsd: 5_000 },
      });
      expect(Object.isFrozen(attempts[0])).toBe(true);
      // The record has only JSON data, so a ledger can store it.
      expect(JSON.parse(JSON.stringify(attempts[0]))).toEqual(attempts[0]);
    });

    test('an answer without a result gives no result, and the request keeps its price', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('search-empty')] });
      expect(await provider.search({ query: QUERY }, context())).toEqual([]);
      expect(sent[0].body).toEqual({ search_queries: [QUERY], mode: 'fast' });
      const attempts = await ledger.listAttempts(RUN_ID);
      const estimated = { kind: 'estimated', costMicroUsd: 1_000 };
      expect(attempts.map(classOfAttempt)).toEqual([['succeeded', undefined, estimated]]);
    });

    test('no answer within the limit of the adapter is a timeout, and the adapter sends once', async () => {
      const limited = configuration((value) => {
        value.timeouts.searchMs = 40;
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
        'parallel',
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
      expect(classOfAttempt(attempts[0])).toEqual(['failed', 'timeout', { kind: 'uncertain', costMicroUsd: 1_000 }]);
      expect(attempts[0].timeoutMs).toBe(40);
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
        value.timeouts.searchMs = 40;
      });
      const narrow = setup({ configuration: limited, steps: [recorded('search-timeout')] });
      const late = await rejectionOf(() => narrow.provider.search({ query: QUERY }, context()));
      const second = (await narrow.ledger.listAttempts(RUN_ID))[0];
      expect([late.code, second.timeoutMs]).toEqual(['timeout', 40]);
    });

    test('a 429 answer is rate_limited, states the delay of retry-after and sends once', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('search-429'), recorded('search-success')] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(classOf(error)).toEqual(['rate_limited', true, true, 'response.status']);
      expect(error.retryAfterMs).toBe(30_000);
      expect(error.message).toBe(
        'The provider answered 429: Rate limit exceeded. Send fewer requests per minute. ' +
          '(reference search_7c3d1e5a9b4f4c2d8e6f0a1b3c5d7e9f)',
      );
      // spec.md §7.2: the scheduler decides on a new attempt. The adapter does not retry.
      expect(sent).toHaveLength(1);
      const attempts = await ledger.listAttempts(RUN_ID);
      // The request reached the provider and stated no charge, so the ledger keeps the reservation.
      const uncertain = { kind: 'uncertain', costMicroUsd: 1_000 };
      expect(classOfAttempt(attempts[0])).toEqual(['failed', 'rate_limited', uncertain]);
    });

    test('a 429 answer without retry-after states no delay, and an HTTP date states a delay', async () => {
      const limit = (headers: Record<string, string>): Step => json(429, refusal('Rate limit exceeded.'), headers);
      const plain = setup({ steps: [limit({})] });
      const without = await rejectionOf(() => plain.provider.search({ query: QUERY }, context()));
      expect([without.code, without.retryAfterMs]).toEqual(['rate_limited', undefined]);
      // The adapter computes the delay of an HTTP date with its clock.
      const dated = setup({ steps: [limit({ 'retry-after': 'Sat, 28 Nov 2026 21:30:20 GMT' })] });
      const error = await rejectionOf(() => dated.provider.search({ query: QUERY }, context()));
      expect([error.code, error.retryAfterMs, dated.provider.lastHeaders()?.retryAfterMs]).toEqual([
        'rate_limited',
        20_000,
        20_000,
      ]);
    });

    test('a 5xx answer is provider_unavailable and sends once', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('search-503'), recorded('search-success')] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(classOf(error)).toEqual(['provider_unavailable', true, true, 'response.status']);
      expect(error.message).toBe(
        'The provider answered 503: Service temporarily unavailable. Try again later. ' +
          '(reference search_2b8f4c6e1d3a5b7f9e0c2d4a6b8f1e3d)',
      );
      expect(sent).toHaveLength(1);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual([
        'failed',
        'provider_unavailable',
        { kind: 'uncertain', costMicroUsd: 1_000 },
      ]);
    });

    test('a 401 answer is authentication_failed and sends once', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('search-401')] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      // spec.md §7.2: an authentication failure gets no retry.
      expect(classOf(error)).toEqual(['authentication_failed', true, false, 'response.status']);
      expect(error.message).toBe(
        'The provider answered 401: Invalid API key. (reference search_9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d)',
      );
      expect(sent).toHaveLength(1);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual([
        'failed',
        'authentication_failed',
        { kind: 'uncertain', costMicroUsd: 1_000 },
      ]);
    });

    test('an error page that is not JSON gives the start of its text, cut', async () => {
      const html =
        `<html><head><title>500 Internal Server Error</title></head>\n<body>${'x'.repeat(400)}</body></html>`;
      const { provider } = setup({ steps: [raw(500, html, { 'content-type': 'text/html' }), raw(502, null)] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(classOf(error)).toEqual(['provider_unavailable', true, true, 'response.status']);
      const start = 'The provider answered 500: <html><head><title>500 Internal Server Error</title>';
      expect(error.message.startsWith(start)).toBe(true);
      // The adapter cuts an error page to 200 code points.
      expect(Array.from(error.message).length).toBe('The provider answered 500: '.length + 200);
      // An error answer without a body states its status only.
      const empty = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([empty.code, empty.message]).toEqual(['provider_unavailable', 'The provider answered 502.']);
    });

    test('the message of an error answer states the reason phrase of its status when the answer has one', async () => {
      const phrase = (): Step => () => Promise.resolve(new Response(null, { status: 502, statusText: 'Bad Gateway' }));
      const { provider } = setup({ steps: [phrase()] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'provider_unavailable',
        true,
        true,
        'response.status',
        'The provider answered 502 Bad Gateway.',
      ]);
    });

    test('each status gives the code of its class', async () => {
      // [status, code, retryable]. spec.md §7.2: 429, 5xx and a timeout get a bounded retry. A malformed request
      // and an authentication failure get none.
      const CASES: readonly [number, ProviderErrorCode, boolean][] = [
        [400, 'provider_rejected', false],
        [402, 'provider_rejected', false],
        [403, 'authentication_failed', false],
        [404, 'provider_rejected', false],
        [408, 'timeout', true],
        [413, 'provider_rejected', false],
        [422, 'provider_rejected', false],
        [429, 'rate_limited', true],
        [500, 'provider_unavailable', true],
        [502, 'provider_unavailable', true],
        [504, 'provider_unavailable', true],
      ];
      const { provider, ledger, sent } = setup({ steps: CASES.map(([status]) => json(status, refusal('Refused.'))) });
      for (const [status, code, retryable] of CASES) {
        const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
        expect([status, ...classOf(error)]).toEqual([status, code, true, retryable, 'response.status']);
      }
      expect(sent).toHaveLength(CASES.length);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => attempt.status)).toEqual(CASES.map(() => 'failed'));
      expect(attempts.map((attempt) => attempt.error?.code)).toEqual(CASES.map(([, code]) => code));
      // A status that is neither a success nor an error is not usable.
      const redirect = setup({ steps: [raw(302, '', { location: HISTORY_URL })] });
      const error = await rejectionOf(() => redirect.provider.search({ query: QUERY }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'invalid_response',
        true,
        false,
        'response.status',
        'The provider answered 302.',
      ]);
    });

    test('a connection that fails is provider_unavailable, with an uncertain charge', async () => {
      const cause = new Error('connect ECONNREFUSED 1.2.3.4:443');
      const { provider, ledger, sent } = setup({
        steps: [disconnected('fetch failed', cause), recorded('search-success')],
      });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(classOf(error)).toEqual(['provider_unavailable', true, true, 'connection']);
      // The message states the reason that the error names as its cause.
      expect(error.message).toBe(
        'The adapter could not reach the provider: fetch failed; connect ECONNREFUSED 1.2.3.4:443',
      );
      // A cause that is null ends the chain of the messages.
      const none = setup({ steps: [disconnected('fetch failed', null)] });
      const plain = await rejectionOf(() => none.provider.search({ query: QUERY }, context()));
      expect([plain.code, plain.message]).toEqual([
        'provider_unavailable',
        'The adapter could not reach the provider: fetch failed',
      ]);
      // A long chain of causes states its first five messages, so that the message stays short.
      let chain: Error = new Error('cause 7');
      for (let step = 6; step >= 1; step -= 1) chain = new Error(`cause ${step}`, { cause: chain });
      const long = setup({ steps: [disconnected('fetch failed', chain)] });
      const deep = await rejectionOf(() => long.provider.search({ query: QUERY }, context()));
      expect(deep.message).toBe(
        'The adapter could not reach the provider: fetch failed; cause 1; cause 2; cause 3; cause 4',
      );
      expect(sent).toHaveLength(1);
      expect(provider.lastHeaders()).toBeUndefined();
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual([
        'failed',
        'provider_unavailable',
        { kind: 'uncertain', costMicroUsd: 1_000 },
      ]);
    });

    test('an answer whose body stops before it is complete is not usable', async () => {
      const broken = setup({ steps: [interrupted(200)] });
      const lost = await rejectionOf(() => broken.provider.search({ query: QUERY }, context()));
      expect([...classOf(lost), lost.message]).toEqual([
        'provider_unavailable',
        true,
        true,
        'connection',
        'The adapter could not reach the provider: socket hang up',
      ]);
      // The status of an error answer is known, so the call fails with that status.
      const errored = setup({ steps: [interrupted(503)] });
      const error = await rejectionOf(() => errored.provider.search({ query: QUERY }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'provider_unavailable',
        true,
        true,
        'response.status',
        'The provider answered 503.',
      ]);
    });

    test('an answer that is not JSON, or that has another form, is invalid_response', async () => {
      const oneResult = (result: Record<string, unknown>): string => JSON.stringify({ results: [result] });
      // [the defect, the body of a successful answer, `true` when the body is JSON, the member that the error names]
      const CASES: readonly [string, string, boolean, string][] = [
        ['an empty body', '', false, 'body'],
        ['an HTML page', '<html>Gateway Timeout</html>', false, 'body'],
        ['a list', '[]', true, 'body'],
        ['the value null', 'null', true, 'body'],
        ['an object without results', '{}', true, 'results'],
        ['results that are text', JSON.stringify({ results: 'none' }), true, 'results'],
        ['a result that is not an object', JSON.stringify({ results: [null] }), true, 'results[0]'],
        ['a result without a link', oneResult({ excerpts: ['Text.'] }), true, 'results[0].url'],
        ['excerpts that are text', oneResult({ url: PAGE_URL, excerpts: 'Text.' }), true, 'results[0].excerpts'],
        ['a result without excerpts', oneResult({ url: PAGE_URL }), true, 'results[0].excerpts'],
        ['excerpts that are null', oneResult({ url: PAGE_URL, excerpts: null }), true, 'results[0].excerpts'],
        [
          'a title that is a number',
          oneResult({ url: PAGE_URL, title: 7, excerpts: ['Text.'] }),
          true,
          'results[0].title',
        ],
        [
          'a day that is a number',
          oneResult({ url: PAGE_URL, publish_date: 7, excerpts: ['Text.'] }),
          true,
          'results[0].publish_date',
        ],
      ];
      const { provider, ledger, sent } = setup({ steps: CASES.map(([, body]) => raw(200, body)) });
      for (const [defect, , isJson, member] of CASES) {
        const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
        expect([defect, ...classOf(error)]).toEqual([defect, 'invalid_response', true, false, member]);
        // The message states whether the body is not JSON, or has another form than the contract of the provider.
        const start = isJson
          ? 'The answer of the provider does not have the form of its contract:'
          : 'The answer of the provider is not JSON.';
        expect(error.message.startsWith(start)).toBe(true);
        // An error of a member states its path. An error of the whole body states the problem only.
        if (isJson && member !== 'body') expect(error.message).toContain(`${member}: `);
      }
      expect(sent).toHaveLength(CASES.length);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => attempt.status)).toEqual(CASES.map(() => 'failed'));
      expect(attempts.map((attempt) => attempt.error?.code)).toEqual(CASES.map(() => 'invalid_response'));
    });

    test('a member of an answer that the documentation does not name is ignored', async () => {
      const body = searchBody([page(HISTORY_URL, ['Text.'], { title: 'Example Domains', links: [], rank: 1 })]);
      Object.assign(body, { new_member: { nested: [1, 2] } });
      const { provider } = setup({ steps: [json(200, body)] });
      expect(await provider.search({ query: QUERY }, context())).toEqual([
        { url: HISTORY_URL, title: 'Example Domains', snippet: 'Text.' },
      ]);
    });

    test('a link that the contract refuses fails the call with invalid_response', async () => {
      // [the defect, the link]
      const CASES: readonly [string, string][] = [
        ['a relative path', '/report-1'],
        ['a file link', 'file:///etc/passwd'],
        ['a link with a user name and a password', 'https://reader:secret@www.example.org/'],
        ['a link with whitespace', 'https://www.example.org/a b'],
      ];
      for (const [defect, url] of CASES) {
        const body = searchBody([page(HISTORY_URL, ['First.']), page(url, ['Second.'])]);
        const { provider, ledger } = setup({ steps: [json(200, body)] });
        const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
        // A caller never receives a result with a link that the contract refuses: the call fails before it returns.
        expect([defect, ...classOf(error)]).toEqual([defect, 'invalid_response', true, false, 'results[1].url']);
        expect(error.message).toContain(url);
        const attempts = await ledger.listAttempts(RUN_ID);
        expect([defect, ...classOfAttempt(attempts[0])]).toEqual([
          defect,
          'failed',
          'invalid_response',
          { kind: 'uncertain', costMicroUsd: 1_000 },
        ]);
      }
    });

    test('each result carries its link, its title, its snippet and its day of publication when known', async () => {
      const body = searchBody([
        page(HISTORY_URL, ['First excerpt.', '', '   ', 'Second excerpt.'], {
          title: 'Example Domains',
          publish_date: '2026-11-19',
        }),
        page(pageUrl(1), ['Text.'], { title: null, publish_date: null }),
        page(pageUrl(2), ['Text.'], { title: '   ', publish_date: '19 November 2026' }),
        page(pageUrl(3), ['Text.'], { title: `T${'x'.repeat(301)}`, publish_date: '2026-02-30' }),
        page(pageUrl(4), ['Text.'], { title: `${'y'.repeat(299)}${ROCKET}b` }),
        page(pageUrl(5), ['Text.'], { title: INVISIBLE.repeat(301) + 'Visible' }),
        page(pageUrl(6), ['', '   '], { title: 'No text' }),
        // The host keeps the port of the link.
        page('https://www.example.org:8443/page', ['Text.'], { title: null }),
        // An invisible character and a space that does not break show nothing.
        page(pageUrl(7), [INVISIBLE, String.fromCodePoint(0xa0)], { title: 'Invisible text' }),
      ]);
      const { provider } = setup({ steps: [json(200, body)] });
      const results = await provider.search({ query: QUERY }, context());
      expect(results).toEqual([
        // A blank excerpt is left out, and a blank line separates the other excerpts.
        {
          url: HISTORY_URL,
          title: 'Example Domains',
          snippet: 'First excerpt.\n\nSecond excerpt.',
          publishedAt: '2026-11-19T00:00:00.000Z',
        },
        // A provider that states no title gives the host of the link.
        { url: pageUrl(1), title: 'www.example.org', snippet: 'Text.' },
        { url: pageUrl(2), title: 'www.example.org', snippet: 'Text.' },
        // A title is cut to 300 code points.
        { url: pageUrl(3), title: `T${'x'.repeat(299)}`, snippet: 'Text.' },
        // The cut keeps a character of two code units whole.
        { url: pageUrl(4), title: `${'y'.repeat(299)}${ROCKET}`, snippet: 'Text.' },
        // The first 300 code points of the title show nothing, so the result has the host of the link.
        { url: pageUrl(5), title: 'www.example.org', snippet: 'Text.' },
        { url: 'https://www.example.org:8443/page', title: 'www.example.org:8443', snippet: 'Text.' },
      ]);
      // A day in another form than YYYY-MM-DD means that the day is not known.
      const statesDay = results.map((result) => 'publishedAt' in result);
      expect(statesDay).toEqual([true, false, false, false, false, false, false]);
      // Two results without excerpt text that shows give no result.
      expect(results).toHaveLength(7);
    });

    test('a result without excerpt text counts as a result that the provider returned', async () => {
      const twelve = Array.from({ length: 12 }, (_, index) =>
        page(pageUrl(index), index % 3 === 0 ? ['', '   '] : [`Text ${index}.`]),
      );
      const { provider, ledger } = setup({ steps: [json(200, searchBody(twelve))] });
      const results = await provider.search({ query: QUERY }, context());
      expect(results.map((result) => result.url)).toEqual([1, 2, 4, 5, 7, 8, 10, 11].map(pageUrl));
      const attempts = await ledger.listAttempts(RUN_ID);
      // The provider returned 12 results: two are above the included results.
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 3_000 }]);
    });

    test('the reservation covers each result that a call can return, and the estimate those that came', async () => {
      const { provider, ledger, sent } = setup({
        steps: [
          json(200, searchBody(textPages(10))),
          json(200, searchBody(textPages(14))),
          json(200, searchBody(textPages(14))),
          json(200, searchBody(textPages(14))),
        ],
      });
      const requests: SearchResult[][] = [];
      for (const request of [
        { query: QUERY },
        { query: QUERY, maxResults: 14 },
        { query: QUERY, maxResults: 30 },
        { query: QUERY, mode: 'deep' as const, maxResults: 14 },
      ]) {
        requests.push(await provider.search(request, context()));
      }
      expect(requests.map((results) => results.length)).toEqual([10, 14, 14, 14]);
      expect(sent.map((request) => request.body)).toEqual([
        // Without a maximum, the provider gives its default. That default is within the included results.
        { search_queries: [QUERY], mode: 'fast' },
        { search_queries: [QUERY], mode: 'fast', advanced_settings: { max_results: 14 } },
        // The service returns at most 20 results. The adapter sends that limit, so that the reservation covers each
        // result that the call can return.
        { search_queries: [QUERY], mode: 'fast', advanced_settings: { max_results: 20 } },
        { search_queries: [QUERY], mode: 'advanced', advanced_settings: { max_results: 14 } },
      ]);
      // fast: 1,000 for the request and 1,000 for each result above 10. advanced: 5,000 for the request.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => [attempt.model, attempt.reservation.costMicroUsd, attempt.charge])).toEqual([
        ['fast', 1_000, { kind: 'estimated', costMicroUsd: 1_000 }],
        ['fast', 5_000, { kind: 'estimated', costMicroUsd: 5_000 }],
        ['fast', 11_000, { kind: 'estimated', costMicroUsd: 5_000 }],
        ['advanced', 9_000, { kind: 'estimated', costMicroUsd: 9_000 }],
      ]);
      // The usage of a run states each mode on its own line.
      const summary = await ledger.summarize(RUN_ID);
      expect(summary.byProvider.map((line) => [line.provider, line.model, line.attempts])).toEqual([
        ['parallel', 'fast', 3],
        ['parallel', 'advanced', 1],
      ]);
    });

    test('the provider states no charge, so each call states an estimate and no reported charge', async () => {
      const { provider, ledger } = setup({ steps: [recorded('search-success'), recorded('search-429')] });
      await provider.search({ query: QUERY }, context());
      await rejectionOf(() => provider.search({ query: QUERY }, context()));
      const summary = await ledger.summarize(RUN_ID);
      expect([summary.reportedCostMicroUsd, summary.estimatedCostMicroUsd, summary.uncertainCostMicroUsd]).toEqual([
        0,
        1_000,
        1_000,
      ]);
      // The usage of the answer counts items of the provider, not tokens. The adapter states no token usage.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => attempt.usage)).toEqual([undefined, undefined]);
    });

    test('a ledger that cannot record the attempt stops the call before the adapter sends', async () => {
      const { provider, sent } = setup({ ledger: new OfflineLedger(), steps: [recorded('search-success')] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(classOf(error)).toEqual(['ledger_unavailable', false, false, undefined]);
      expect(error.message).toBe(
        'The attempt ledger did not record the call, so the adapter did not call the provider: The ledger is offline.',
      );
      expect(sent).toEqual([]);
    });

    test('a call that the caller cancels while the provider gives no answer is cancelled', async () => {
      const { provider, ledger } = setup({ steps: [recorded('search-timeout')] });
      const controller = new AbortController();
      const call = provider.search({ query: QUERY }, context({ signal: controller.signal }));
      setTimeout(() => controller.abort(), 5);
      const error = await rejectionOf(() => call);
      expect(classOf(error)).toEqual(['cancelled', true, false, undefined]);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual(['failed', 'cancelled', { kind: 'uncertain', costMicroUsd: 1_000 }]);
    });
  });

  describe('requests and contexts that the adapter refuses', () => {
    test('each malformed search request is one invalid_input error, and the adapter sends nothing', async () => {
      // [the defect, the request, the member that the error names]
      const CASES: readonly [string, unknown, string][] = [
        ['no request', undefined, 'request'],
        ['the value null', null, 'request'],
        ['a list', [], 'request'],
        ['text', QUERY, 'request'],
        ['an object without a query', {}, 'request.query'],
        ['a blank query', { query: '   ' }, 'request.query'],
        ['a query that is a number', { query: 7 }, 'request.query'],
        ['a maximum of zero results', { query: QUERY, maxResults: 0 }, 'request.maxResults'],
        [
          'a maximum above the limit of the port',
          { query: QUERY, maxResults: PROVIDER_LIMITS.maxResults + 1 },
          'request.maxResults',
        ],
        ['a maximum that is not an integer', { query: QUERY, maxResults: 1.5 }, 'request.maxResults'],
        ['an unknown mode', { query: QUERY, mode: 'slow' }, 'request.mode'],
      ];
      const { provider, ledger, sent } = setup();
      for (const [defect, request, detail] of CASES) {
        const error = await rejectionOf(() => provider.search(request as never, context()));
        expect([defect, ...classOf(error), error.attemptId, error.operation]).toEqual([
          defect,
          'invalid_input',
          false,
          false,
          detail,
          undefined,
          'search',
        ]);
        expect(error.message).toContain(detail);
      }
      // The adapter sent nothing, so the ledger has no attempt.
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
    });

    test('each malformed extraction request is one invalid_input error, and the adapter sends nothing', async () => {
      const CASES: readonly [string, unknown, string][] = [
        ['no request', undefined, 'request'],
        ['an object without links', {}, 'request.urls'],
        ['a list without a link', { urls: [] }, 'request.urls'],
        ['text in the place of a list', { urls: HISTORY_URL }, 'request.urls'],
        ['a relative path', { urls: [HISTORY_URL, '/report-1'] }, 'request.urls[1]'],
        ['a file link', { urls: ['file:///etc/passwd'] }, 'request.urls[0]'],
        ['a link with credentials', { urls: ['https://reader:secret@www.example.org/'] }, 'request.urls[0]'],
        ['a number', { urls: [7] }, 'request.urls[0]'],
      ];
      const { provider, ledger, sent } = setup();
      for (const [defect, request, detail] of CASES) {
        const error = await rejectionOf(() => provider.extract(request as never, context()));
        expect([defect, ...classOf(error), error.operation]).toEqual([
          defect,
          'invalid_input',
          false,
          false,
          detail,
          'extract',
        ]);
        expect(error.message).toContain(detail);
      }
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
    });

    test('an incomplete CallContext is invalid_context, and the adapter sends nothing', async () => {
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
        const search = await rejectionOf(() => provider.search({ query: QUERY }, value as CallContext));
        expect([defect, ...classOf(search), search.provider, search.operation]).toEqual([
          defect,
          'invalid_context',
          false,
          false,
          expect.any(String),
          'parallel',
          'search',
        ]);
        const extract = await rejectionOf(() => provider.extract({ urls: [HISTORY_URL] }, value as CallContext));
        expect([defect, ...classOf(extract)]).toEqual([defect, 'invalid_context', false, false, expect.any(String)]);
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

    test('a frozen request gives no error: the adapter does not change the request of the caller', async () => {
      const { provider, sent } = setup({ steps: [recorded('search-success'), recorded('extract-success')] });
      expect((await provider.search(Object.freeze({ query: QUERY, maxResults: 20 }), context())).length).toBe(5);
      const urls = [UN_URL, HISTORY_URL, SCAN_URL];
      expect((await provider.extract(Object.freeze({ urls }), context())).length).toBe(2);
      expect(sent.map((request) => request.body)).toEqual([
        { search_queries: [QUERY], mode: 'fast', advanced_settings: { max_results: 20 } },
        { urls: [UN_URL, HISTORY_URL, SCAN_URL], advanced_settings: { full_content: true } },
      ]);
      expect(urls).toEqual([UN_URL, HISTORY_URL, SCAN_URL]);
    });

    test('a query above the limit of the configuration is invalid_input: the limit counts code points', async () => {
      const narrow = configuration((value) => {
        value.limits.queryChars = 10;
      });
      const { provider, ledger, sent } = setup({
        configuration: narrow,
        steps: [json(200, searchBody([])), json(200, searchBody([]))],
      });
      const error = await rejectionOf(() => provider.search({ query: OVERLONG(10) }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'invalid_input',
        false,
        false,
        'request.query',
        'request.query must have at most 10 characters for this provider, not 11.',
      ]);
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
      // The contract counts code points, and so does the limit.
      const rockets = ROCKET.repeat(10);
      expect(await provider.search({ query: rockets }, context())).toEqual([]);
      expect(sent[0].body).toEqual({ search_queries: [rockets], mode: 'fast' });
    });

    test('a query at the limit of the port passes, and one character more is invalid_input', async () => {
      const { provider, ledger, sent } = setup({ steps: [json(200, searchBody([]))] });
      expect(await provider.search({ query: 'x'.repeat(PROVIDER_LIMITS.queryChars) }, context())).toEqual([]);
      const overlong = { query: OVERLONG(PROVIDER_LIMITS.queryChars) };
      const error = await rejectionOf(() => provider.search(overlong, context()));
      expect(classOf(error)).toEqual(['invalid_input', false, false, 'request.query']);
      expect(sent).toHaveLength(1);
      expect(await ledger.listAttempts(RUN_ID)).toHaveLength(1);
    });

    test('a maximum above the limit of the configuration is cut to that limit', async () => {
      const narrow = configuration((value) => {
        value.limits.maxResults = 5;
      });
      const { provider, ledger, sent } = setup({ configuration: narrow, steps: [json(200, searchBody([]))] });
      await provider.search({ query: QUERY, maxResults: 8 }, context());
      expect(sent[0].body).toEqual({ search_queries: [QUERY], mode: 'fast', advanced_settings: { max_results: 5 } });
      // The reservation covers five results, which is within the included results.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0].reservation).toEqual({ costMicroUsd: 1_000, requests: 1 });
    });

    test('an extraction with more links than the limit of the configuration is invalid_input', async () => {
      const narrow = configuration((value) => {
        value.limits.urlsPerExtract = 2;
      });
      const { provider, ledger, sent } = setup({
        configuration: narrow,
        steps: [json(200, extractBody([page(UN_URL, ['Text.'], { full_content: 'Full.' })]))],
      });
      const error = await rejectionOf(() => provider.extract({ urls: [UN_URL, HISTORY_URL, SCAN_URL] }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'invalid_input',
        false,
        false,
        'request.urls',
        'request.urls must have at most 2 links for this provider, not 3.',
      ]);
      expect(sent).toEqual([]);
      expect(await ledger.listAttempts(RUN_ID)).toEqual([]);
      // Two links pass, and each requested link has its price.
      await provider.extract({ urls: [UN_URL, SCAN_URL] }, context());
      expect(sent[0].body).toEqual({ urls: [UN_URL, SCAN_URL], advanced_settings: { full_content: true } });
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 2_000 }]);
    });

    test('an extraction with 20 links passes with the documented limit, and 21 links are invalid_input', async () => {
      const links = (count: number): string[] => Array.from({ length: count }, (_, index) => pageUrl(index));
      const { provider, ledger, sent } = setup({ steps: [json(200, extractBody([]))] });
      // The service reads at most 20 links in one extraction.
      expect(await provider.extract({ urls: links(20) }, context())).toEqual([]);
      const error = await rejectionOf(() => provider.extract({ urls: links(21) }, context()));
      expect([...classOf(error), error.message]).toEqual([
        'invalid_input',
        false,
        false,
        'request.urls',
        'request.urls must have at most 20 links for this provider, not 21.',
      ]);
      expect(sent).toHaveLength(1);
      const attempts = await ledger.listAttempts(RUN_ID);
      const estimated = { kind: 'estimated', costMicroUsd: 20_000 };
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, estimated]);
    });
  });

  describe('excerpts as source snapshots', () => {
    const CAPTURE = { runId: RUN_ID, retrievedAt: NOW_TEXT, provider: 'parallel' as const };

    test('each result becomes a search_excerpt snapshot with the canonical link, the hash and the time', async () => {
      // spec.md §4.4: use the search excerpt first. Keep the time of retrieval, the day of publication when it is
      // known, and the content hash.
      const { provider } = setup({ steps: [recorded('search-success')] });
      const results = await provider.search({ query: QUERY }, context());
      const snapshots = results.map((result) => excerptSnapshotOf(result, CAPTURE, SITE));
      expect(snapshots).toHaveLength(5);
      for (const [index, snapshot] of snapshots.entries()) {
        const result = results[index];
        // Each snapshot passes the contract of a source.
        expect(parseContract(SourceSnapshotSchema, snapshot)).toEqual(snapshot);
        expect(Object.isFrozen(snapshot)).toBe(true);
        expect([snapshot.runId, snapshot.provider, snapshot.captureType, snapshot.retrievedAt]).toEqual([
          RUN_ID,
          'parallel',
          'search_excerpt',
          NOW_TEXT,
        ]);
        // The snapshot has the link that the provider stated and its canonical form.
        expect([snapshot.url, snapshot.canonicalUrl]).toEqual([result.url, canonicalizeUrl(result.url)]);
        expect([snapshot.title, snapshot.contentHash]).toEqual([result.title, contentHashOf(result.snippet)]);
        expect([snapshot.id, snapshot.contentRef]).toEqual([
          sourceIdOf(snapshot.canonicalUrl, 'search_excerpt', snapshot.contentHash),
          `parallel/${snapshot.id}`,
        ]);
        expect(snapshot.publishedAt).toBe(result.publishedAt);
      }
      // The day of publication is present when the provider stated it.
      expect(snapshots.map((snapshot) => snapshot.publishedAt)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        '2025-11-19T00:00:00.000Z',
      ]);
      expect(new Set(snapshots.map((snapshot) => snapshot.id)).size).toBe(5);
    });

    test('the canonical link drops an empty fragment and the case of the host', async () => {
      const { provider } = setup({
        steps: [json(200, searchBody([page(`${HISTORY_URL}#`, ['Text.'], { title: 'Example Domains' })]))],
      });
      // The adapter gives the link as the provider stated it.
      const [result] = await provider.search({ query: QUERY }, context());
      expect(result?.url).toBe(`${HISTORY_URL}#`);
      const snapshot = excerptSnapshotOf(result as SearchResult, CAPTURE, SITE);
      expect([snapshot.url, snapshot.canonicalUrl]).toEqual([`${HISTORY_URL}#`, HISTORY_URL]);
      const upper = excerptSnapshotOf(
        { url: 'HTTPS://WWW.IANA.org/domains/example', title: 'Example Domains', snippet: 'Text.' },
        CAPTURE,
        SITE,
      );
      expect([upper.url, upper.canonicalUrl]).toEqual(['HTTPS://WWW.IANA.org/domains/example', HISTORY_URL]);
    });

    test('a result with a link that the contract refuses gives no snapshot but an error', async () => {
      // The adapter gives no such result: its call fails with invalid_response. The snapshot helper refuses it also.
      const refused = await rejectionOf(() =>
        excerptSnapshotOf({ url: 'file:///etc/passwd', title: 'Password', snippet: 'Text.' }, CAPTURE, SITE),
      );
      expect(classOf(refused)).toEqual(['invalid_response', true, false, 'source.url']);
    });
  });

  describe('extract', () => {
    test('the adapter has the port search and the port extract, and no other port', () => {
      const { provider } = setup();
      // spec.md §4.4: provider-managed extraction is optional. The adapter has it behind `extract`.
      expect(Object.keys(provider).sort()).toEqual(['extract', 'lastHeaders', 'ledger', 'provider', 'search']);
      expect(provider.provider).toBe('parallel');
      expect(Object.isFrozen(provider)).toBe(true);
    });

    test('an extraction sends the documented request and gives a snapshot of each page that it read', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('extract-success')] });
      const urls = [UN_URL, HISTORY_URL, SCAN_URL];
      const snapshots = await provider.extract({ urls }, context());
      expect([sent[0].endpoint, sent[0].method]).toEqual([EXTRACT_ENDPOINT, 'POST']);
      expect(sent[0].headers).toEqual(REQUEST_HEADERS);
      // Full content is off by default, so the request asks for it.
      expect(sent[0].body).toEqual({ urls, advanced_settings: { full_content: true } });
      const pages = extractPagesOf('extract-success');
      expect(pages).toHaveLength(2);
      // The third link is in the list of errors of the answer. It gives no snapshot.
      expect(snapshots.map((snapshot) => [snapshot.url, snapshot.title, snapshot.captureType])).toEqual([
        [UN_URL, 'History of the United Nations | United Nations', 'full_content'],
        [HISTORY_URL, 'Example Domains', 'full_content'],
      ]);
      for (const [index, snapshot] of snapshots.entries()) {
        const entry = pages[index];
        expect(parseContract(SourceSnapshotSchema, snapshot)).toEqual(snapshot);
        expect([snapshot.runId, snapshot.provider, snapshot.retrievedAt]).toEqual([RUN_ID, 'parallel', NOW_TEXT]);
        expect([snapshot.canonicalUrl, snapshot.contentHash]).toEqual([
          entry.url,
          contentHashOf(entry.full_content ?? ''),
        ]);
        expect(snapshot.id).toBe(sourceIdOf(snapshot.canonicalUrl, 'full_content', snapshot.contentHash));
        expect(snapshot.contentRef).toBe(`parallel/${snapshot.id}`);
        // The day of publication is present only when the provider stated one.
        expect(snapshot.publishedAt).toBe(index === 0 ? '2001-01-01T00:00:00.000Z' : undefined);
      }
      // The recorded answer is the reference. The content of each page is here as the file states it.
      expect(snapshots.map((snapshot) => snapshot.contentHash)).toEqual([
        contentHashOf(
          '# History of the United Nations\n\nThe UN Secretariat building in New York City.\n\n' +
            'Representatives of 50 countries gathered in San Francisco in 1945.\n',
        ),
        contentHashOf('# Example Domains\n\nIANA operates the domains example and example.org.\n'),
      ]);
      // The price is for each requested link. The documentation does not state whether a link that the provider
      // could not read is billed, so the estimate counts it.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0]).toEqual({
        id: 'att_1',
        runId: RUN_ID,
        taskId: 'task_1',
        traceId: 'trace_1',
        reservationId: 'reservation_1',
        provider: 'parallel',
        operation: 'extract',
        startedAtMs: NOW_MS,
        deadlineMs: NOW_MS + 60_000,
        timeoutMs: 60_000,
        reservation: { costMicroUsd: 3_000, requests: 1 },
        status: 'succeeded',
        endedAtMs: NOW_MS,
        durationMs: 0,
        charge: { kind: 'estimated', costMicroUsd: 3_000 },
      });
    });

    test('an extraction answer that is not JSON, or that has another form, is invalid_response', async () => {
      const onePage = (result: Record<string, unknown>): string => JSON.stringify({ results: [result] });
      // [the defect, the body of a successful answer, the member that the error names]
      const CASES: readonly [string, string, string][] = [
        ['an empty body', '', 'body'],
        ['an HTML page', '<html>Bad Gateway</html>', 'body'],
        ['an object without results', '{}', 'results'],
        ['a page without a link', onePage({ excerpts: ['Text.'], full_content: 'Full.' }), 'results[0].url'],
        ['a page without excerpts', onePage({ url: UN_URL, full_content: 'Full.' }), 'results[0].excerpts'],
        [
          'a full content that is a number',
          onePage({ url: UN_URL, excerpts: ['Text.'], full_content: 7 }),
          'results[0].full_content',
        ],
      ];
      const { provider, ledger, sent } = setup({ steps: CASES.map(([, body]) => raw(200, body)) });
      for (const [defect, , member] of CASES) {
        const error = await rejectionOf(() => provider.extract({ urls: [UN_URL] }, context()));
        expect([defect, ...classOf(error), error.operation]).toEqual([
          defect,
          'invalid_response',
          true,
          false,
          member,
          'extract',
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

    test('a page without full content gives a search_excerpt snapshot, and a page without text none', async () => {
      const body = extractBody(
        [
          page(pageUrl(0), ['Excerpt only.'], { title: 'Excerpt only', full_content: null }),
          page(pageUrl(1), ['   '], { title: 'No text', full_content: '  \n ' }),
          page(pageUrl(2), ['Falls back.'], { title: 'Blank full content', full_content: '' }),
          page(pageUrl(3), ['Text of a scanned page.'], { title: null }),
        ],
        [{ url: SCAN_URL, error_type: 'fetch_error', http_status_code: 500, content: 'Error fetching content' }],
      );
      const { provider, ledger } = setup({ steps: [json(200, body)] });
      const urls = [SCAN_URL, pageUrl(0), pageUrl(1), pageUrl(2), pageUrl(3)];
      const snapshots = await provider.extract({ urls }, context());
      const stated = snapshots.map((snapshot) => [
        snapshot.url,
        snapshot.title,
        snapshot.captureType,
        snapshot.contentHash,
      ]);
      expect(stated).toEqual([
        [pageUrl(0), 'Excerpt only', 'search_excerpt', contentHashOf('Excerpt only.')],
        [pageUrl(2), 'Blank full content', 'search_excerpt', contentHashOf('Falls back.')],
        // A provider that states no title gives the host of the link.
        [pageUrl(3), 'www.example.org', 'search_excerpt', contentHashOf('Text of a scanned page.')],
      ]);
      // Each requested link has its price, also a link without text and a link in the list of errors.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 5_000 }]);
    });

    test('two links that differ only in spelling give one snapshot', async () => {
      const body = extractBody([
        page(`${HISTORY_URL}#`, ['With a fragment.'], { title: 'With a fragment', full_content: 'Second text.' }),
        page(HISTORY_URL, ['Without a fragment.'], { title: 'Without a fragment', full_content: 'First text.' }),
      ]);
      const { provider } = setup({ steps: [json(200, body)] });
      // The adapter keeps the first page of the answer for a link.
      const snapshots = await provider.extract({ urls: [HISTORY_URL, `${HISTORY_URL}#`] }, context());
      expect(snapshots.map((snapshot) => [snapshot.url, snapshot.title])).toEqual([
        [`${HISTORY_URL}#`, 'With a fragment'],
      ]);
    });

    test('an extraction without a page gives no snapshot, and the requested link keeps its price', async () => {
      const { provider, ledger } = setup({ steps: [recorded('extract-empty')] });
      expect(await provider.extract({ urls: ['https://www.example.com/oversized'] }, context())).toEqual([]);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 1_000 }]);
    });

    test('no answer within the limit of the adapter is a timeout, and the adapter sends once', async () => {
      const limited = configuration((value) => {
        value.timeouts.extractMs = 40;
      });
      const { provider, ledger, sent } = setup({
        configuration: limited,
        steps: [recorded('extract-timeout'), recorded('extract-success')],
      });
      const error = await rejectionOf(() => provider.extract({ urls: [UN_URL] }, context()));
      expect([...classOf(error), error.operation, error.message]).toEqual([
        'timeout',
        true,
        true,
        undefined,
        'extract',
        'The provider did not answer within 40 ms, the time limit of the call.',
      ]);
      expect([sent.length, sent[0].endpoint]).toEqual([1, EXTRACT_ENDPOINT]);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual(['failed', 'timeout', { kind: 'uncertain', costMicroUsd: 1_000 }]);
      expect(attempts[0].timeoutMs).toBe(40);
    });

    test('a 429 and a 5xx answer of an extraction give the codes of a search', async () => {
      const { provider, ledger, sent } = setup({ steps: [recorded('extract-429'), recorded('extract-503')] });
      const limited = await rejectionOf(() => provider.extract({ urls: [UN_URL] }, context()));
      expect([...classOf(limited), limited.operation, limited.retryAfterMs]).toEqual([
        'rate_limited',
        true,
        true,
        'response.status',
        'extract',
        30_000,
      ]);
      const unavailable = await rejectionOf(() => provider.extract({ urls: [UN_URL] }, context()));
      expect([...classOf(unavailable), unavailable.message]).toEqual([
        'provider_unavailable',
        true,
        true,
        'response.status',
        'The provider answered 503: Service temporarily unavailable. Try again later. ' +
          '(reference extract_2b8f4c6e1d3a5b7f9e0c2d4a6b8f1e3d)',
      ]);
      expect(sent.map((request) => request.endpoint)).toEqual([EXTRACT_ENDPOINT, EXTRACT_ENDPOINT]);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts.map((attempt) => attempt.error?.code)).toEqual(['rate_limited', 'provider_unavailable']);
    });

    test('a link of a page that the contract refuses is invalid_response', async () => {
      const body = extractBody([
        page(UN_URL, ['Text.'], { full_content: 'Full.' }),
        page('file:///etc/passwd', ['Text.'], { full_content: 'Full.' }),
      ]);
      const { provider, ledger } = setup({ steps: [json(200, body)] });
      const error = await rejectionOf(() => provider.extract({ urls: [UN_URL, SCAN_URL] }, context()));
      expect([...classOf(error), error.operation]).toEqual([
        'invalid_response',
        true,
        false,
        'results[1].url',
        'extract',
      ]);
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0].status).toBe('failed');
    });
  });

  describe('quota and rate-limit headers', () => {
    test('the adapter reads the rate-limit headers that the configuration names', async () => {
      const { provider } = setup({ steps: [recorded('search-headers')] });
      // spec.md §7.2: reconcile with the rate-limit headers when they are available.
      expect(provider.lastHeaders()).toBeUndefined();
      await provider.search({ query: QUERY }, context());
      const state = provider.lastHeaders() as ParallelHeaders;
      expect(state).toEqual({
        operation: 'search',
        status: 200,
        rateLimit: { 'ratelimit-limit': '600', 'ratelimit-remaining': '597', 'x-ratelimit-reset': '42' },
        quota: {},
      });
      expect('retryAfterMs' in state).toBe(false);
      // No caller can change the state.
      expect([Object.isFrozen(state), Object.isFrozen(state.rateLimit), Object.isFrozen(state.quota)]).toEqual([
        true,
        true,
        true,
      ]);
    });

    test('the names of the quota headers come from the configuration, and a name has no case', async () => {
      const custom = configuration((value) => {
        value.headers.quota = ['X-Quota-Remaining', 'x-quota-reset'];
      });
      const { provider } = setup({
        configuration: custom,
        steps: [
          json(200, searchBody([]), { 'X-QUOTA-REMAINING': '42', 'x-ratelimit-remaining': '599', 'x-unrelated': 'x' }),
        ],
      });
      await provider.search({ query: QUERY }, context());
      expect(provider.lastHeaders()).toEqual({
        operation: 'search',
        status: 200,
        rateLimit: { 'x-ratelimit-remaining': '599' },
        quota: { 'x-quota-remaining': '42' },
      });
    });

    test('an answer without these headers gives empty records', async () => {
      const { provider } = setup({ steps: [raw(200, JSON.stringify(searchBody([])))] });
      await provider.search({ query: QUERY }, context());
      expect(provider.lastHeaders()).toEqual({ operation: 'search', status: 200, rateLimit: {}, quota: {} });
    });

    test('the state is that of the last answer, also of an error answer and of an extraction', async () => {
      const { provider } = setup({
        steps: [recorded('search-headers'), recorded('search-429'), recorded('extract-429')],
      });
      await provider.search({ query: QUERY }, context());
      expect(provider.lastHeaders()?.status).toBe(200);
      await rejectionOf(() => provider.search({ query: QUERY }, context()));
      // The adapter reads the delay of `retry-after` on each answer.
      const limited: ParallelHeaders = {
        operation: 'search',
        status: 429,
        rateLimit: {
          'retry-after': '30',
          'ratelimit-limit': '600',
          'ratelimit-remaining': '0',
          'ratelimit-reset': '30',
        },
        quota: {},
        retryAfterMs: 30_000,
      };
      expect(provider.lastHeaders()).toEqual(limited);
      await rejectionOf(() => provider.extract({ urls: [UN_URL] }, context()));
      const extraction: ParallelHeaders = { ...limited, operation: 'extract' };
      expect(provider.lastHeaders()).toEqual(extraction);
    });

    test('a call that reached no answer keeps the state of the last answer', async () => {
      // The limit of the adapter ends the third call.
      const limited = configuration((value) => {
        value.timeouts.searchMs = 40;
      });
      const { provider } = setup({
        configuration: limited,
        steps: [recorded('search-headers'), disconnected('fetch failed'), recorded('search-timeout')],
      });
      await provider.search({ query: QUERY }, context());
      await rejectionOf(() => provider.search({ query: QUERY }, context()));
      await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(provider.lastHeaders()?.status).toBe(200);
    });
  });

  describe('the codes of an HTTP status', () => {
    test('each code is for a request that the provider received, and two classes can get a new attempt', () => {
      // spec.md §7.2: 429, 5xx, a failed connection and a timeout get a bounded retry. A malformed request and an
      // authentication failure get none.
      const CASES: readonly [ProviderErrorCode, boolean][] = [
        ['provider_rejected', false],
        ['authentication_failed', false],
        ['rate_limited', true],
        ['provider_unavailable', true],
      ];
      for (const [code, retryable] of CASES) {
        const error = new ProviderError(code, { ...SITE, message: 'The provider refused the call.' });
        expect([code, error.sent, error.retryable]).toEqual([code, true, retryable]);
      }
      // The other codes keep their class.
      const OTHERS: readonly [ProviderErrorCode, boolean, boolean][] = [
        ['invalid_input', false, false],
        ['invalid_context', false, false],
        ['timeout', true, true],
        ['invalid_response', true, false],
        ['adapter_error', true, false],
      ];
      for (const [code, sent, retryable] of OTHERS) {
        const error = new ProviderError(code, { ...SITE, message: 'The call failed.' });
        expect([code, error.sent, error.retryable]).toEqual([code, sent, retryable]);
      }
    });

    test('the copy that names the attempt keeps the delay that the provider stated', () => {
      const error = new ProviderError('rate_limited', { ...SITE, message: 'Limited.', retryAfterMs: 30_000 });
      const copy = error.withAttempt('att_7');
      expect([copy.code, copy.attemptId, copy.retryAfterMs, copy.retryable, copy.sent]).toEqual([
        'rate_limited',
        'att_7',
        30_000,
        true,
        true,
      ]);
      // An error without a delay has the value `undefined` for it.
      const plain = new ProviderError('provider_unavailable', { ...SITE, message: 'Down.' });
      expect(plain.retryAfterMs).toBeUndefined();
    });

    test('the record of an error has only JSON data', () => {
      const error = new ProviderError('rate_limited', {
        ...SITE,
        message: 'Limited.',
        detail: 'response.status',
        retryAfterMs: 30_000,
      }).withAttempt('att_1');
      expect(JSON.parse(JSON.stringify(error.toInfo()))).toEqual({
        code: 'rate_limited',
        message: 'Limited.',
        sent: true,
        retryable: true,
        detail: 'response.status',
      });
    });
  });

  describe('the key of the account', () => {
    test('the key is in the header of each request and in no message and no record', async () => {
      const echo = refusal(`Invalid API key: ${API_KEY}.`);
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
      expect(await provider.search({ query: QUERY }, context())).toHaveLength(5);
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
        errors.push(await rejectionOf(() => provider.search(request, context())));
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
      expect(errors[2].message).toBe(
        'The provider answered 401: Invalid API key: [redacted]. (reference ref_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c)',
      );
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
    test('httpFailureCode gives the code of the class of a status', () => {
      const CASES: readonly [number, ProviderErrorCode][] = [
        [100, 'invalid_response'],
        [200, 'invalid_response'],
        [204, 'invalid_response'],
        [301, 'invalid_response'],
        [399, 'invalid_response'],
        [400, 'provider_rejected'],
        [401, 'authentication_failed'],
        [402, 'provider_rejected'],
        [403, 'authentication_failed'],
        [404, 'provider_rejected'],
        [407, 'provider_rejected'],
        [408, 'timeout'],
        [409, 'provider_rejected'],
        [413, 'provider_rejected'],
        [422, 'provider_rejected'],
        [429, 'rate_limited'],
        [430, 'provider_rejected'],
        [499, 'provider_rejected'],
        [500, 'provider_unavailable'],
        [501, 'provider_unavailable'],
        [503, 'provider_unavailable'],
        [599, 'provider_unavailable'],
      ];
      for (const [status, code] of CASES) expect([status, httpFailureCode(status)]).toEqual([status, code]);
    });

    test('retryAfterMsOf reads a number of seconds or an HTTP date', () => {
      // [the value of the header, the delay in milliseconds from NOW_MS]
      const CASES: readonly [string | null, number | undefined][] = [
        [null, undefined],
        ['', undefined],
        ['   ', undefined],
        ['0', 0],
        ['30', 30_000],
        [' 30 ', 30_000],
        ['1.5', 1_500],
        ['120.4', 120_400],
        ['0x10', undefined],
        ['1e3', undefined],
        ['-5', undefined],
        ['+5', undefined],
        ['later', undefined],
        ['1e309', undefined],
        // A number of seconds that gives no safe count of milliseconds states no delay.
        ['9'.repeat(20), undefined],
        ['Sat, 28 Nov 2026 21:30:20 GMT', 20_000],
        ['Sat, 28 Nov 2026 21:30:01 GMT', 1_000],
        // A date in the past asks for no delay.
        ['Sat, 28 Nov 2026 21:29:20 GMT', 0],
      ];
      for (const [value, delay] of CASES) expect([value, retryAfterMsOf(value, NOW_MS)]).toEqual([value, delay]);
    });

    test('headerValuesOf keeps the values of the names that the answer has, by name in lower case', () => {
      const headers = new Headers({ 'RateLimit-Limit': '600', 'X-Other': 'other', 'Retry-After': '30' });
      expect(headerValuesOf(headers, ['ratelimit-limit', 'ratelimit-remaining', 'retry-after'])).toEqual({
        'ratelimit-limit': '600',
        'retry-after': '30',
      });
      // The name can have another case.
      expect(headerValuesOf(headers, ['RATELIMIT-LIMIT'])).toEqual({ 'ratelimit-limit': '600' });
      expect(headerValuesOf(new Headers(), ['ratelimit-limit'])).toEqual({});
    });

    test('errorTextOf states the message of the provider with its reference, or the start of the body', () => {
      const CASES: readonly [string, string][] = [
        ['', ''],
        ['   \n  ', ''],
        [
          JSON.stringify(refusal('Invalid API key.')),
          'Invalid API key. (reference ref_5e2f0d5c9a1b4e8f9a3c6d7e8f0a1b2c)',
        ],
        [JSON.stringify({ error: { message: 'Bad request' } }), 'Bad request'],
        [JSON.stringify({ error: { ref_id: 7, message: 'Bad request' } }), 'Bad request'],
        // A blank message of the provider gives the body of the answer.
        [JSON.stringify({ error: { ref_id: 7, message: '' } }), '{"error":{"ref_id":7,"message":""}}'],
        // A blank message at the top of the body also gives the body, with its whitespace as one space.
        [JSON.stringify({ message: '   ' }), '{"message":" "}'],
        [JSON.stringify({ message: 'No access' }), 'No access'],
        ['<html>  <body>Server\n error</body> </html>', '<html> <body>Server error</body> </html>'],
        // The body is cut to 200 code points, and its whitespace is one space.
        [`<p>${'y'.repeat(250)}</p>`, `<p>${'y'.repeat(197)}`],
        // The cut counts code points, so a character of two code units stays whole.
        [`${ROCKET.repeat(150)}${'y'.repeat(100)}`, `${ROCKET.repeat(150)}${'y'.repeat(50)}`],
      ];
      for (const [body, text] of CASES) expect(errorTextOf(body)).toBe(text);
    });

    test('publicationDateOf accepts only a day that exists, in the form YYYY-MM-DD', () => {
      const CASES: readonly [string | null | undefined, string | undefined][] = [
        ['2025-11-19', '2025-11-19T00:00:00.000Z'],
        ['2026-12-31', '2026-12-31T00:00:00.000Z'],
        ['2024-02-29', '2024-02-29T00:00:00.000Z'],
        // The provider states no day.
        [null, undefined],
        [undefined, undefined],
        ['', undefined],
        // A day that does not exist, or a value of another form, means that the day is not known.
        ['2026-02-30', undefined],
        ['2026-13-01', undefined],
        ['0000-01-01', undefined],
        ['2025-11-19T10:00:00Z', undefined],
        ['19 November 2025', undefined],
        [' 2025-11-19', undefined],
        ['2025-11-19 ', undefined],
        ['2025-1-1', undefined],
      ];
      for (const [value, day] of CASES) expect([value, publicationDateOf(value)]).toEqual([value, day]);
    });

    test('searchChargeMicroUsd adds the price of each result above the included results', () => {
      const { prices } = DOCUMENTED_PARALLEL_CONFIGURATION;
      // [the name of the mode, the results, the charge in micro-USD]
      const CASES: readonly [string, number, number][] = [
        ['turbo', 0, 1_000],
        ['fast', 10, 1_000],
        ['fast', 11, 2_000],
        ['fast', 14, 5_000],
        ['fast', 20, 11_000],
        ['basic', 0, 5_000],
        ['advanced', 14, 9_000],
      ];
      for (const [mode, results, charge] of CASES) {
        expect([mode, results, searchChargeMicroUsd(prices, mode, results)]).toEqual([mode, results, charge]);
      }
    });

    test('withoutSecret replaces each occurrence of the secret', () => {
      expect(withoutSecret('key abc in abc', 'abc')).toBe('key [redacted] in [redacted]');
      expect(withoutSecret('a message', 'none')).toBe('a message');
      expect(withoutSecret('abc', '')).toBe('abc');
    });
  });

  // This test is the last one: it reads the fixtures that each test before it gave to the adapter.
  test('each recorded answer is the input of a test', () => {
    expect([...used].sort()).toEqual(fixtureNames());
  });
});
