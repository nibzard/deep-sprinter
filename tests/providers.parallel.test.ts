import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CONTRACT_LIMITS, STORE_LIMITS } from '../src/service/validation/limits';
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
  isSourceUrl,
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
import { pageContentOf, publicationDateOf, searchChargeMicroUsd, type PageContent } from '../src/providers/parallel/contract';
import { errorTextOf } from '../src/providers/parallel/http';
import { ApiKeySchema, headerValuesOf, httpFailureCode, isProviderApiKey, retryAfterMsOf, withoutSecret } from '../src/providers/http';

// The Parallel search adapter (spec.md §4.4). No test reaches a network: each test gives the adapter a client that
// answers with a recorded fixture or with a scripted answer. Most files under fixtures/parallel are answers of the
// live API of Parallel on 2026-11-29 (task T021). Seven files are built from the public documentation of Parallel:
// six on 2026-11-28, for cases that the live API gave no answer for, and `search-refused-results` on 2026-12-01,
// because no recorded answer of a search has a result that the adapter refuses. The `source` of each file states its
// origin. The recorded answers of an extraction came from two requests of T021: one without a bound on the content of
// a page (`extract-empty` and `extract-success`), and one with a bound of 2,000 characters (`extract-bounded`). The
// adapter of T036 always sends a bound, so a test states the body that it sends where the recorded request has
// another form.

const RUN_ID = 'run_parallel_test';
/** A clock that does not move: 2026-11-28T21:30:00.000Z. */
const NOW_MS = Date.UTC(2026, 10, 28, 21, 30);
const NOW_TEXT = '2026-11-28T21:30:00.000Z';
// The position of the key of an account. No test has a real key.
const API_KEY = 'test-key-not-a-secret';
const SITE = { provider: 'parallel', operation: 'search' } as const;
const FIXTURES_DIR = join(import.meta.dir, 'fixtures', 'parallel');
const QUERY = 'Parallel Web Systems products';
// The first query of the fixed query set of the live validation.
const FIXED_QUERY = 'PostgreSQL logical replication limitations';
/** The code points of a query that the service uses. The rest of a longer query is ignored. */
const SERVICE_QUERY_CHARS = 200;
/** The code points of the content of a page that the documented configuration asks for at most. */
const PAGE_CONTENT_CHARS = 50_000;
/** The bound of the content of a page in the request of the recorded answer `extract-bounded`. */
const RECORDED_BOUND = 2_000;
/** The body of an extraction request of the documented configuration. */
const extractBodySent = (urls: readonly string[]): Record<string, unknown> => ({
  urls: [...urls],
  advanced_settings: { full_content: { max_chars_per_result: PAGE_CONTENT_CHARS } },
});
const SEARCH_ENDPOINT = 'https://api.parallel.ai/v1/search';
const EXTRACT_ENDPOINT = 'https://api.parallel.ai/v1/extract';
const REQUEST_HEADERS = { 'x-api-key': API_KEY, 'content-type': 'application/json', accept: 'application/json' };
const HISTORY_URL = 'https://www.iana.org/domains/example';
const IMAGE_URL = 'https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png';
const UN_URL = 'https://www.un.org/en/about-us/history-of-the-un';
const SCAN_URL = 'https://www.example.com/scanned';
const PAGE_URL = 'https://www.example.org/page';
const OVERLONG = (limit: number): string => 'x'.repeat(limit + 1);
const ROCKET = String.fromCodePoint(0x1f680);
// A zero-width space: a format character that shows nothing.
const INVISIBLE = String.fromCodePoint(0x200b);
// A run of whitespace. A title of the live API has whitespace at its ends and runs of whitespace inside.
const WHITESPACE = /\s+/gu;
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

// [the name of the file, the operation, the origin]. The order is that of `fixtureNames()`.
const FILES: readonly [string, 'search' | 'extract', 'live' | 'built'][] = [
  ['extract-429', 'extract', 'built'],
  ['extract-503', 'extract', 'built'],
  ['extract-bounded', 'extract', 'live'],
  ['extract-empty', 'extract', 'live'],
  ['extract-success', 'extract', 'live'],
  ['extract-timeout', 'extract', 'built'],
  ['fixed-q2-deep', 'search', 'live'],
  ['fixed-q2-fast', 'search', 'live'],
  ['fixed-q3-deep', 'search', 'live'],
  ['fixed-q3-fast', 'search', 'live'],
  ['fixed-q4-deep', 'search', 'live'],
  ['fixed-q4-fast', 'search', 'live'],
  ['fixed-q5-deep', 'search', 'live'],
  ['fixed-q5-fast', 'search', 'live'],
  ['fixed-q6-deep', 'search', 'live'],
  ['fixed-q6-fast', 'search', 'live'],
  ['fixed-q7-deep', 'search', 'live'],
  ['fixed-q7-fast', 'search', 'live'],
  ['search-401', 'search', 'live'],
  ['search-422', 'search', 'live'],
  ['search-429', 'search', 'live'],
  ['search-503', 'search', 'built'],
  ['search-deep', 'search', 'live'],
  ['search-empty', 'search', 'built'],
  ['search-max-results', 'search', 'live'],
  ['search-refused-results', 'search', 'built'],
  ['search-success', 'search', 'live'],
  ['search-timeout', 'search', 'built'],
  ['search-truncated', 'search', 'live'],
];
// The recorded answers of a search with a successful answer, and the mode of the request of the adapter that has
// that answer. The first three and the last one are parts of the fixed query set, which the twelve files `fixed-*`
// cover in both modes.
const RECORDED_SEARCHES: readonly [string, 'fast' | 'deep'][] = [
  ['search-success', 'fast'],
  ['search-deep', 'deep'],
  ['search-max-results', 'fast'],
  ['search-truncated', 'fast'],
  ['fixed-q2-fast', 'fast'],
  ['fixed-q2-deep', 'deep'],
  ['fixed-q3-fast', 'fast'],
  ['fixed-q3-deep', 'deep'],
  ['fixed-q4-fast', 'fast'],
  ['fixed-q4-deep', 'deep'],
  ['fixed-q5-fast', 'fast'],
  ['fixed-q5-deep', 'deep'],
  ['fixed-q6-fast', 'fast'],
  ['fixed-q6-deep', 'deep'],
  ['fixed-q7-fast', 'fast'],
  ['fixed-q7-deep', 'deep'],
];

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

/** The links in the request of a recorded fixture of an extraction. */
function requestLinksOf(name: string): string[] {
  return parseContract(z.object({ urls: z.array(z.string().min(1)) }), fixtureOf(name).request.body).urls;
}

/** The code points of a text. */
const charsOf = (text: string): number => Array.from(text).length;

/**
 * The request of the port that makes the adapter send the request of a recorded fixture of a search. The mode of the
 * port is a parameter, because the fixture states the name that the provider knows.
 */
function searchCallOf(name: string, mode: 'fast' | 'deep'): SearchCall {
  const { search_queries, advanced_settings } = parseContract(
    z.object({
      search_queries: z.array(z.string().min(1)),
      advanced_settings: z.object({ max_results: z.int() }).optional(),
    }),
    fixtureOf(name).request.body,
  );
  return {
    query: search_queries[0],
    mode,
    ...(advanced_settings === undefined ? {} : { maxResults: advanced_settings.max_results }),
  };
}
interface SearchCall {
  readonly query: string;
  readonly mode: 'fast' | 'deep';
  readonly maxResults?: number;
}

/** The first `count` code points of `text`. The adapter uses the same cut for a query. */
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
    test('the documented configuration passes its schema and states the contract of 2026-11-29', () => {
      const parsed = parseContract(ParallelConfigurationSchema, DOCUMENTED_PARALLEL_CONFIGURATION);
      expect(parsed).toEqual(DOCUMENTED_PARALLEL_CONFIGURATION);
      // spec.md §4.4: the endpoints and the names of the modes are configuration. Calls to the live API of 2026-11-29
      // confirmed these values of the v1 API (T021).
      expect(parsed.searchEndpoint).toBe(SEARCH_ENDPOINT);
      expect(parsed.extractEndpoint).toBe(EXTRACT_ENDPOINT);
      expect(parsed.modes).toEqual({ fast: 'fast', deep: 'advanced' });
      // spec.md §12.2: the prices are deployment configuration. The page of pricing of 2026-11-29 states these
      // prices. The `usage` of each live answer counted the same items. The worker cannot read the price on the
      // account, so no call confirmed that price.
      expect(parsed.prices).toEqual({
        effectiveDate: '2026-11-29',
        searchRequestMicroUsd: { turbo: 1_000, fast: 1_000, basic: 5_000, advanced: 5_000 },
        includedResults: 10,
        additionalResultMicroUsd: 1_000,
        extractPageMicroUsd: 1_000,
      });
      // The live API used the first 200 code points of a query and cut the rest with a warning. It returned at most
      // 20 results in a search. The documentation states at most 20 links in an extraction. For the full content of
      // a page, the documentation gives `max_chars_per_result` with the value 50,000.
      expect(parsed.limits).toEqual({
        queryChars: SERVICE_QUERY_CHARS,
        maxResults: 20,
        urlsPerExtract: 20,
        pageContentChars: PAGE_CONTENT_CHARS,
      });
      // A code point has at most four bytes, so a page at the bound stays below the limit of the store.
      expect(4 * parsed.limits.pageContentChars).toBeLessThanOrEqual(STORE_LIMITS.sourceContentBytes);
      // The slowest answers of the live API took 3.8 seconds for a search and 6.6 seconds for an extraction. The
      // limits keep a margin.
      expect(parsed.timeouts).toEqual({ searchMs: 15_000, extractMs: 60_000 });
      // The live API stated no rate limit and no quota in a header of its 872 answers of 2026-11-29, the eight
      // answers with 429 included. So the configuration names no header. A deployment can name one.
      expect(parsed.headers).toEqual({ rateLimit: [], quota: [] });
      // No holder of the configuration can change the values that the documentation states.
      expect(Object.isFrozen(DOCUMENTED_PARALLEL_CONFIGURATION.prices.searchRequestMicroUsd)).toBe(true);
      expect(Object.isFrozen(DOCUMENTED_PARALLEL_CONFIGURATION.headers.rateLimit)).toBe(true);
      expect(parsed.limits.queryChars).toBeLessThan(PROVIDER_LIMITS.queryChars);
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
      // A page at the largest bound has at most the bytes of the limit of the store. One code point more can go
      // above it.
      [
        'a bound of the content of a page above the limit of the store',
        'limits.pageContentChars',
        (value) => {
          value.limits.pageContentChars = Math.floor(STORE_LIMITS.sourceContentBytes / 4) + 1;
        },
      ],
      ['a bound of the content of a page of zero', 'limits.pageContentChars', (value) => {
        value.limits.pageContentChars = 0;
      }],
      [
        'a bound of the content of a page that is not an integer',
        'limits.pageContentChars',
        (value) => {
          (value.limits as { pageContentChars: unknown }).pageContentChars = 2000.5;
        },
      ],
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

    test('the largest bound of the content of a page is one quarter of the limit of the store, in code points', () => {
      const largest = Math.floor(STORE_LIMITS.sourceContentBytes / 4);
      const parsed = parseContract(
        ParallelConfigurationSchema,
        configuration((value) => void (value.limits.pageContentChars = largest)),
      );
      // A code point has at most four bytes, so a page at the largest bound stays below the limit of the store.
      expect([parsed.limits.pageContentChars, 4 * largest <= STORE_LIMITS.sourceContentBytes]).toEqual([largest, true]);
      expect(largest).toBe(262_144);
    });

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

    test('the schema refuses a mode, a time limit and a group of headers that it does not name', () => {
      const base = configuration();
      // [the defect, the configuration, the member that has one more]
      const EXTRA: readonly [string, unknown, string][] = [
        ['a third mode', { ...base, modes: { ...base.modes, turbo: 'turbo' } }, 'modes'],
        ['a third time limit', { ...base, timeouts: { ...base.timeouts, pollMs: 1_000 } }, 'timeouts'],
        ['a third group of headers', { ...base, headers: { ...base.headers, spend: ['x-spend'] } }, 'headers'],
      ];
      for (const [defect, value, member] of EXTRA) {
        const parsed = ParallelConfigurationSchema.safeParse(value);
        // The adapter sends two modes, uses two time limits and reads two groups of headers. A third would state a
        // contract that the adapter does not apply.
        expect([
          defect,
          parsed.success,
          parsed.success ? [] : parsed.error.issues.map((issue) => [issue.code, issue.path]),
        ]).toEqual([defect, false, [['unrecognized_keys', [member]]]]);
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
        { urls: [HISTORY_URL], advanced_settings: { full_content: { max_chars_per_result: PAGE_CONTENT_CHARS } } },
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
      const results = await provider.search({ query: FIXED_QUERY }, context());
      globalThis.fetch = guardFetch;
      // The recorded answer has ten results, and each one passes the contract.
      expect(results).toHaveLength(10);
      expect(calls).toHaveLength(1);
      expect(calls[0].endpoint).toBe(SEARCH_ENDPOINT);
      const { init } = calls[0];
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual(REQUEST_HEADERS);
      expect(JSON.parse(init.body as string)).toEqual({ search_queries: [FIXED_QUERY], mode: 'fast' });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      // An adapter without an injected ledger has its own ledger.
      expect(await provider.ledger.listAttempts(RUN_ID)).toHaveLength(1);
    });
  });

  describe('the recorded answers', () => {
    test('each file has the form of a recorded answer, and no call to the live API made it', () => {
      // 22 answers of the live API and 7 built files. For each operation: a success, a 429, a 5xx and a timeout.
      expect(fixtureNames()).toEqual(FILES.map(([name]) => name));
      expect(FILES.filter(([, , origin]) => origin === 'live')).toHaveLength(22);
      expect(FILES.filter(([, , origin]) => origin === 'built')).toHaveLength(7);
      for (const [name, operation, origin] of FILES) {
        const fixture = fixtureOf(name);
        expect([name, fixture.request.path, fixture.request.method]).toEqual([name, `/v1/${operation}`, 'POST']);
        const start =
          origin === 'live'
            ? /^Recorded from the live API of Parallel on 2026-11-29 \(task T021\), at /
            : /^Built on \d{4}-\d{2}-\d{2} from the public documentation of Parallel, and not from a call to the live API/;
        expect([name, start.test(fixture.source)]).toEqual([name, true]);
        // A request states the form of the API of the documentation: `search_queries` or `urls`.
        const body = fixture.request.body as Record<string, unknown>;
        expect([name, operation === 'search' ? 'search_queries' in body : 'urls' in body]).toEqual([name, true]);
        // No file keeps a cookie or a header that states the transport, and none names the header of the key.
        const text = JSON.stringify(fixture);
        expect(text.includes('set-cookie')).toBe(false);
        expect(text.includes('x-api-key')).toBe(false);
      }
    });

    test('the fixed query set has one recorded answer in each mode for each of its seven queries', () => {
      // The first query of the set is in `search-success` and `search-deep`. The other six are in the twelve files.
      const fixed = FILES.filter(([name]) => name.startsWith('fixed-')).map(([name]) => name);
      expect(fixed).toEqual(
        ['q2', 'q3', 'q4', 'q5', 'q6', 'q7'].flatMap((query) => [`fixed-${query}-deep`, `fixed-${query}-fast`]),
      );
      const queries = new Set(fixed.map((name) => searchCallOf(name, 'fast').query));
      expect(queries.size).toBe(6);
      // Each answer has ten results, which is the default of the service. The meaningless query also gave pages.
      for (const name of fixed) expect(pagesOf(name)).toHaveLength(10);
    });
  });

  describe('search', () => {
    test('Parallel counts a refused link and a blank excerpt', async () => {
      const { provider } = setup({ steps: [recorded('search-refused-results'), recorded('search-refused-results')] });
      const request = searchCallOf('search-refused-results', 'fast');
      const outcome = await provider.searchWithCounts(request, context());
      expect(outcome.refused).toBe(2);
      expect(outcome.results.map(({ url }) => url)).toEqual(['https://www.postgresql.org/docs/current/logical-replication.html']);
      expect(await provider.search(request, context({ reservationId: 'reservation_2' }))).toEqual(outcome.results);
    });

    test('a search sends the request of the API and gives the results of the answer', async () => {
      const call = searchCallOf('search-success', 'fast');
      const { provider, sent } = setup({ steps: [recorded('search-success')] });
      const results = await provider.search(call, context());
      expect(sent).toHaveLength(1);
      expect([sent[0].endpoint, sent[0].method]).toEqual([SEARCH_ENDPOINT, 'POST']);
      // The documentation states the header `x-api-key` and a body of JSON. The adapter sends the request of the
      // recorded exchange.
      expect(sent[0].headers).toEqual(REQUEST_HEADERS);
      expect(sent[0].body).toEqual(fixtureOf('search-success').request.body);
      expect(sent[0].signal).toBeInstanceOf(AbortSignal);
      expect(sent[0].signal.aborted).toBe(false);
      // The recorded answer is the reference. Each page states a title, one excerpt and a link that passes the
      // contract.
      const pages = pagesOf('search-success');
      expect(pages).toHaveLength(10);
      for (const page of pages) {
        expect([page.title !== null, page.excerpts.length, isSourceUrl(page.url)]).toEqual([true, 1, true]);
      }
      expect(results.map((result) => result.url)).toEqual(pages.map((entry) => entry.url));
      // Each result has one excerpt, so its snippet is that excerpt.
      for (const [index, result] of results.entries()) expect(result.snippet).toBe(pages[index].excerpts[0]);
      // The first result is here as the file states it. Its page states a day of publication.
      expect(results[0]).toEqual({
        url: 'https://www.postgresql.org/docs/current/logical-replication-restrictions.html',
        title: 'PostgreSQL: Documentation: 19: 29.9. Restrictions',
        snippet: pages[0].excerpts[0],
        publishedAt: '2026-11-19T00:00:00.000Z',
      });
      // The recorded title has a non-breaking space before "Restrictions". The adapter gives one ordinary space.
      expect(pages[0].title).toBe('PostgreSQL: Documentation: 19: 29.9.\u00a0Restrictions');
      // The recorded title of the seventh page starts with a line break and ends with a line break and spaces.
      expect(pages[6].title).toBe('\n        First steps with Logical Replication in PostgreSQL | boringSQL\n    ');
      expect(results[6].title).toBe('First steps with Logical Replication in PostgreSQL | boringSQL');
      // A page that states no day of publication gives a result without the member for it.
      expect(pages.filter((entry) => entry.publish_date === null).length).toBe(2);
      expect(results.map((result) => 'publishedAt' in result)).toEqual([
        true,
        false,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
      ]);
      expect(results.map((result) => result.publishedAt)).toEqual(
        pages.map((entry) => publicationDateOf(entry.publish_date)),
      );
    });

    test('each recorded answer of a search passes the adapter, which sends the request of its record', async () => {
      // The fixed query set of the live validation of 2026-11-29 (T021): the first query in `search-success` and
      // `search-deep`, and the other six queries in both modes in the twelve files `fixed-*`.
      expect(RECORDED_SEARCHES.filter(([name]) => name.startsWith('fixed-'))).toHaveLength(12);
      const capture = { runId: RUN_ID, retrievedAt: NOW_TEXT, provider: 'parallel' as const };
      const { prices } = DOCUMENTED_PARALLEL_CONFIGURATION;
      for (const [name, mode] of RECORDED_SEARCHES) {
        const fixture = fixtureOf(name);
        const call = searchCallOf(name, mode);
        const recordedBody = fixture.request.body as {
          search_queries: string[];
          mode: string;
          advanced_settings?: { max_results: number };
        };
        const { provider, ledger, sent } = setup({ steps: [recorded(name)] });
        const results = await provider.search(call, context());
        // The adapter sends one request, and its body is the request of the record with the query cut to 200 code
        // points. Only `search-truncated` has a longer query in its record: the service cut it on that day.
        expect([name, sent.length, sent[0].endpoint]).toEqual([name, 1, SEARCH_ENDPOINT]);
        expect([name, sent[0].body]).toEqual([
          name,
          {
            search_queries: [startOf(recordedBody.search_queries[0], SERVICE_QUERY_CHARS)],
            mode: recordedBody.mode,
            ...(recordedBody.advanced_settings === undefined ? {} : { advanced_settings: recordedBody.advanced_settings }),
          },
        ]);
        // Each page of the answer gives one result: no link and no title of the live API met a rule that refuses it.
        // Each answer has the number of results that its request asked for: 10 by default.
        const pages = pagesOf(name);
        expect([name, results.length, pages.length]).toEqual([
          name,
          recordedBody.advanced_settings?.max_results ?? 10,
          recordedBody.advanced_settings?.max_results ?? 10,
        ]);
        for (const [index, result] of results.entries()) {
          const page = pages[index];
          // Each result passes the contract of a source.
          const snapshot = excerptSnapshotOf(result, capture, SITE);
          expect([name, index, parseContract(SourceSnapshotSchema, snapshot)]).toEqual([name, index, snapshot]);
          expect([name, index, result.url, result.snippet]).toEqual([name, index, page.url, page.excerpts[0]]);
          // The title is the recorded title after one space replaced each run of whitespace.
          const title = page.title as string;
          expect([name, index, result.title]).toEqual([name, index, title.replace(WHITESPACE, ' ').trim()]);
          expect([name, index, 'publishedAt' in result]).toEqual([name, index, page.publish_date !== null]);
          if (page.publish_date !== null) {
            expect([name, index, result.publishedAt]).toEqual([name, index, publicationDateOf(page.publish_date)]);
          }
        }
        // The estimate has the price of the request and of the results above the included results.
        const attempts = await ledger.listAttempts(RUN_ID);
        const charge = { kind: 'estimated', costMicroUsd: searchChargeMicroUsd(prices, recordedBody.mode, pages.length) };
        expect([name, attempts.length, classOfAttempt(attempts[0]), attempts[0].model]).toEqual([
          name,
          1,
          ['succeeded', undefined, charge],
          recordedBody.mode,
        ]);
        // The recorded answer has no header of a rate limit or of a quota, and the configuration names none.
        expect([name, provider.lastHeaders()]).toEqual([
          name,
          { operation: 'search', status: 200, rateLimit: {}, quota: {} },
        ]);
      }
    });

    test('each recorded answer of a search has the form that the live API stated on 2026-11-29', () => {
      for (const [name] of RECORDED_SEARCHES) {
        const body = answerOf(name).body as Record<string, unknown>;
        // `metadata` is not in the OpenAPI document, and each answer of the live API had it with the value null.
        expect([name, Object.keys(body).sort()]).toEqual([
          name,
          ['metadata', 'results', 'search_id', 'session_id', 'usage', 'warnings'],
        ]);
        expect([name, body.metadata, typeof body.search_id, typeof body.session_id]).toEqual([
          name,
          null,
          'string',
          'string',
        ]);
        // Each answer had `warnings`: null, or a list.
        expect([name, body.warnings === null || Array.isArray(body.warnings)]).toEqual([name, true]);
        for (const page of body.results as Record<string, unknown>[]) {
          // Each page has exactly these four members, and one excerpt.
          expect([name, Object.keys(page).sort()]).toEqual([name, ['excerpts', 'publish_date', 'title', 'url']]);
          expect([name, typeof page.title, typeof page.url, page.excerpts]).toEqual([
            name,
            'string',
            'string',
            expect.arrayContaining([expect.any(String)]),
          ]);
          expect([name, (page.excerpts as unknown[]).length]).toEqual([name, 1]);
          // A page states a day in the form YYYY-MM-DD, or null. No page had another form.
          expect([name, page.publish_date === null || typeof page.publish_date === 'string']).toEqual([name, true]);
          if (typeof page.publish_date === 'string') expect(page.publish_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
      }
    });

    test('the usage of a recorded answer counts the search and the results above the included results', () => {
      const { includedResults } = DOCUMENTED_PARALLEL_CONFIGURATION.prices;
      const sizes: Record<string, number> = {};
      for (const [name] of RECORDED_SEARCHES) {
        const body = answerOf(name).body as { results: unknown[]; usage: { name: string; count: number }[] };
        sizes[name] = body.results.length;
        const additional = Math.max(0, body.results.length - includedResults);
        // The `usage` of the live API counts one search and each result above the included results.
        expect([name, body.usage]).toEqual([
          name,
          [
            { name: 'sku_search', count: 1 },
            ...(additional === 0 ? [] : [{ name: 'sku_additional_search_results', count: additional }]),
          ],
        ]);
      }
      // Without a maximum in its request, the service gave 10 results. Only the request for 20 got 20.
      expect(sizes).toEqual({
        'search-success': 10,
        'search-deep': 10,
        'search-max-results': 20,
        'search-truncated': 10,
        ...Object.fromEntries(
          RECORDED_SEARCHES.filter(([name]) => name.startsWith('fixed-')).map(([name]) => [name, 10]),
        ),
      });
    });

    test('a request for 20 results reserves the price of 20 results, and the estimate has the 20 that came', async () => {
      const call = searchCallOf('search-max-results', 'fast');
      expect(call).toEqual({ query: FIXED_QUERY, mode: 'fast', maxResults: 20 });
      const { provider, ledger, sent } = setup({ steps: [recorded('search-max-results')] });
      const results = await provider.search(call, context());
      expect(sent[0].body).toEqual({
        search_queries: [FIXED_QUERY],
        mode: 'fast',
        advanced_settings: { max_results: 20 },
      });
      // The cap of the service is 20 results, and the answer has 20.
      expect(results).toHaveLength(20);
      expect(new Set(results.map((result) => result.url)).size).toBe(20);
      // fast: 1,000 for the request and 1,000 for each of the 10 results above the included results.
      expect(await ledger.listAttempts(RUN_ID)).toMatchObject([
        {
          model: 'fast',
          reservation: { costMicroUsd: 11_000, requests: 1 },
          status: 'succeeded',
          charge: { kind: 'estimated', costMicroUsd: 11_000 },
        },
      ]);
    });

    test('the live API cut a query of 311 code points to 200 and stated a warning', async () => {
      const { search_queries, mode } = fixtureOf('search-truncated').request.body as {
        search_queries: string[];
        mode: string;
      };
      expect([Array.from(search_queries[0]).length, mode]).toEqual([311, 'fast']);
      const body = answerOf('search-truncated').body as { warnings: unknown };
      expect(body.warnings).toEqual([
        {
          type: 'input_validation_warning',
          message: '1 of 1 search_queries were truncated to the maximum allowed length of 200 characters.',
          detail: null,
        },
      ]);
      // The adapter now makes the cut itself, so the service gets a query of 200 code points and states no warning.
      const { provider, sent } = setup({ steps: [recorded('search-truncated')] });
      expect(await provider.search({ query: search_queries[0] }, context())).toHaveLength(10);
      expect(sent[0].body).toEqual({
        search_queries: [startOf(search_queries[0], SERVICE_QUERY_CHARS)],
        mode: 'fast',
      });
      // The adapter sent that cut query on the same day, and its answer is `fixed-q5-fast`.
      expect(searchCallOf('fixed-q5-fast', 'fast').query).toBe(startOf(search_queries[0], SERVICE_QUERY_CHARS));
      expect(searchCallOf('fixed-q5-deep', 'deep').query).toBe(startOf(search_queries[0], SERVICE_QUERY_CHARS));
    });

    test('the ledger records the attempt with its reservation, its time limit and its estimated charge', async () => {
      const { provider, ledger } = setup({ steps: [recorded('search-success')] });
      await provider.search(
        { query: FIXED_QUERY, mode: 'deep', maxResults: 20 },
        context({ taskId: 'task_9', traceId: 'trace_9', reservationId: 'reservation_9' }),
      );
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts).toHaveLength(1);
      // A request for 20 results in the deep mode reserves the price of the request and of 10 results more.
      // Ten results came, so the estimate is the price of the request.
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

    test('a 429 answer of the live API is rate_limited, states no delay and sends once', async () => {
      // The provider limited the rate after 600 searches in a window of 60 seconds (T021). Its answer has the
      // members `code` and `message`, and no header `retry-after`.
      const call = searchCallOf('search-429', 'fast');
      const { provider, ledger, sent } = setup({ steps: [recorded('search-429'), recorded('search-success')] });
      const error = await rejectionOf(() => provider.search(call, context()));
      expect(classOf(error)).toEqual(['rate_limited', true, true, 'response.status']);
      // The answer stated no delay, so the error has the member with the value undefined.
      expect(error.retryAfterMs).toBeUndefined();
      expect(error.message).toBe(
        'The provider answered 429: Rate limit exceeded for quota: /*/search@key-quota_search_pm. ' +
          'Please contact support@parallel.ai for higher rate limits.',
      );
      // The documented configuration names no header of a rate limit, and the answer has none.
      expect(provider.lastHeaders()).toEqual({ operation: 'search', status: 429, rateLimit: {}, quota: {} });
      // spec.md §7.2: the scheduler decides on a new attempt. The adapter does not retry.
      expect(sent).toHaveLength(1);
      const attempts = await ledger.listAttempts(RUN_ID);
      // The request reached the provider and stated no charge, so the ledger keeps the reservation.
      const uncertain = { kind: 'uncertain', costMicroUsd: 1_000 };
      expect(classOfAttempt(attempts[0])).toEqual(['failed', 'rate_limited', uncertain]);
    });

    test('a 429 answer with a header retry-after of a number of seconds states the delay', async () => {
      const limited = (): Step => json(429, { code: 8, message: 'Rate limit exceeded.' }, { 'retry-after': '30' });
      const { provider, ledger, sent } = setup({ steps: [limited(), recorded('search-success')] });
      const error = await rejectionOf(() => provider.search({ query: QUERY }, context()));
      expect(classOf(error)).toEqual(['rate_limited', true, true, 'response.status']);
      expect(error.retryAfterMs).toBe(30_000);
      expect(error.message).toBe('The provider answered 429: Rate limit exceeded.');
      // The adapter reads the header `retry-after` on each answer, whatever the configuration names.
      expect(provider.lastHeaders()).toEqual({
        operation: 'search',
        status: 429,
        rateLimit: {},
        quota: {},
        retryAfterMs: 30_000,
      });
      expect(sent).toHaveLength(1);
      expect(classOfAttempt((await ledger.listAttempts(RUN_ID))[0])).toEqual([
        'failed',
        'rate_limited',
        { kind: 'uncertain', costMicroUsd: 1_000 },
      ]);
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
      // The recorded answer has the members `code` and `message`, and no reference. The adapter sent it with a key
      // that the provider refuses (T021).
      const call = searchCallOf('search-401', 'fast');
      const { provider, ledger, sent } = setup({ steps: [recorded('search-401')] });
      const error = await rejectionOf(() => provider.search(call, context()));
      // spec.md §7.2: an authentication failure gets no retry.
      expect(classOf(error)).toEqual(['authentication_failed', true, false, 'response.status']);
      expect(error.message).toBe('The provider answered 401: Invalid API key (C.1)');
      expect(sent).toHaveLength(1);
      expect(provider.lastHeaders()).toEqual({ operation: 'search', status: 401, rateLimit: {}, quota: {} });
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual([
        'failed',
        'authentication_failed',
        { kind: 'uncertain', costMicroUsd: 1_000 },
      ]);
    });

    test('a 422 answer is provider_rejected, and the message states the error of the validation', async () => {
      // The adapter sent this request with a configuration that names the mode `slow`, which the provider refuses
      // (T021). The body has the error object of the OpenAPI document with the errors of the validation.
      const call = searchCallOf('search-422', 'fast');
      const custom = configuration((value) => {
        value.modes.fast = 'slow';
        value.prices.searchRequestMicroUsd.slow = 1_000;
      });
      const { provider, ledger, sent } = setup({ configuration: custom, steps: [recorded('search-422')] });
      const error = await rejectionOf(() => provider.search(call, context()));
      expect(classOf(error)).toEqual(['provider_rejected', true, false, 'response.status']);
      // The recorded answer keeps no reason phrase, so the message states the status only.
      expect(error.message).toBe(
        "The provider answered 422: Request validation error. body.mode: Input should be 'turbo', 'fast', 'basic' or " +
          "'advanced' (reference 07baf75bb65048ad695afccc4b3e01ea)",
      );
      expect(sent).toHaveLength(1);
      // The `ref_id` of the body equals the header `x-request-id` of the recorded answer.
      const answer = answerOf('search-422');
      expect(answer.headers?.['x-request-id']).toBe('07baf75bb65048ad695afccc4b3e01ea');
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(classOfAttempt(attempts[0])).toEqual([
        'failed',
        'provider_rejected',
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

    test('a result with a link that the contract refuses gives no result, and the other results stay', async () => {
      // The live validation of 2026-11-29 found no such link in 3,077 results of a search (T021). The decision of
      // T021 is to leave the result out: the provider billed the request, and it gives the same links again for the
      // same query, so a failure of the whole call would only lose the answer. The worker skips such a link also.
      // [the defect, the link]
      const CASES: readonly [string, string][] = [
        ['a relative path', '/report-1'],
        ['a file link', 'file:///etc/passwd'],
        ['a link with a user name and a password', 'https://reader:secret@www.example.org/'],
        ['a link with whitespace', 'https://www.example.org/a b'],
        ['a link above the limit of the characters', `https://www.example.org/${'x'.repeat(CONTRACT_LIMITS.urlChars)}`],
        ['a link with an invisible character', `https://www.example.org/a${INVISIBLE}b`],
      ];
      for (const [defect, url] of CASES) {
        // The answer has ten pages with a link that passes and one page with the refused link.
        const body = searchBody([...textPages(10), page(url, ['Refused.'])]);
        const { provider, ledger } = setup({ steps: [json(200, body)] });
        const results = await provider.search({ query: QUERY }, context());
        // A caller never receives a result with a link that the contract refuses.
        expect([defect, results.map((result) => result.url)]).toEqual([
          defect,
          Array.from({ length: 10 }, (_, index) => pageUrl(index)),
        ]);
        // The provider returned 11 results, so the estimate counts one result above the included results.
        const attempts = await ledger.listAttempts(RUN_ID);
        expect([defect, ...classOfAttempt(attempts[0])]).toEqual([
          defect,
          'succeeded',
          undefined,
          { kind: 'estimated', costMicroUsd: 2_000 },
        ]);
      }
      // The link is the only result of the answer: the caller gets no result and no error.
      const only = setup({ steps: [json(200, searchBody([page('file:///etc/passwd', ['Password.'])]))] });
      expect(await only.provider.search({ query: QUERY }, context())).toEqual([]);
      expect(classOfAttempt((await only.ledger.listAttempts(RUN_ID))[0])).toEqual([
        'succeeded',
        undefined,
        { kind: 'estimated', costMicroUsd: 1_000 },
      ]);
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
        // A title of the live API has whitespace at its ends and a run of whitespace inside (T021). One space
        // replaces each run.
        page(pageUrl(8), ['Text.'], { title: ' \n  Example   Domains \t' }),
        // A non-breaking space is whitespace.
        page(pageUrl(9), ['Text.'], { title: 'Example\u00a0Domain' }),
        // The cut to 300 code points counts the title after the change of its whitespace.
        page(pageUrl(10), ['Text.'], { title: `   ${'z'.repeat(150)}\n\n${'z'.repeat(160)}   ` }),
        // A title with only whitespace and an invisible character gives the host of the link.
        page(pageUrl(11), ['Text.'], { title: ' \u200b \n' }),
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
        { url: pageUrl(8), title: 'Example Domains', snippet: 'Text.' },
        { url: pageUrl(9), title: 'Example Domain', snippet: 'Text.' },
        { url: pageUrl(10), title: `${'z'.repeat(150)} ${'z'.repeat(149)}`, snippet: 'Text.' },
        { url: pageUrl(11), title: 'www.example.org', snippet: 'Text.' },
      ]);
      // A day in another form than YYYY-MM-DD means that the day is not known.
      const statesDay = results.map((result) => 'publishedAt' in result);
      expect(statesDay).toEqual([true, false, false, false, false, false, false, false, false, false, false]);
      // Two results without excerpt text that shows give no result.
      expect(results).toHaveLength(11);
    });

    test('a result without excerpt text counts as a result that the provider returned', async () => {
      // A page without an excerpt and a page with excerpts that show nothing count in the same way.
      const twelve = Array.from({ length: 12 }, (_, index) =>
        page(
          pageUrl(index),
          index % 3 !== 0 ? [`Text ${index}.`] : index % 2 === 0 ? [] : ['', '   '],
        ),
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
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
      const { provider, ledger } = setup({ steps: [recorded('search-success'), recorded('search-429')] });
      await provider.search({ query: QUERY }, own());
      await rejectionOf(() => provider.search({ query: QUERY }, own()));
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
        // The live API echoes such a link in its answer (T021). The adapter refuses the request, so it never gets
        // such a page from a request of its own.
        [
          'a link above the limit of the characters of a link',
          { urls: [`https://www.example.org/?k=${'x'.repeat(CONTRACT_LIMITS.urlChars)}`] },
          'request.urls[0]',
        ],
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
      expect((await provider.search(Object.freeze({ query: FIXED_QUERY, maxResults: 20 }), context())).length).toBe(10);
      const urls = [UN_URL, HISTORY_URL, SCAN_URL];
      // The scripted answer has six text pages and one image page.
      expect((await provider.extract(Object.freeze({ urls }), context())).length).toBe(6);
      expect(sent.map((request) => request.body)).toEqual([
        { search_queries: [FIXED_QUERY], mode: 'fast', advanced_settings: { max_results: 20 } },
        extractBodySent([UN_URL, HISTORY_URL, SCAN_URL]),
      ]);
      expect(urls).toEqual([UN_URL, HISTORY_URL, SCAN_URL]);
    });

    test('a query above the limit of the configuration is cut to that limit, which counts code points', async () => {
      // The live API used the first 200 code points of a query and ignored the rest with a warning (T021). The
      // adapter makes that cut itself, so that it sends no text that the service ignores.
      const narrow = configuration((value) => {
        value.limits.queryChars = 10;
      });
      const { provider, ledger, sent } = setup({
        configuration: narrow,
        steps: [json(200, searchBody([])), json(200, searchBody([]))],
      });
      // The cut keeps a whole query at the limit and cuts one code point more.
      expect(await provider.search({ query: OVERLONG(10) }, context())).toEqual([]);
      expect(sent[0].body).toEqual({ search_queries: ['x'.repeat(10)], mode: 'fast' });
      // The contract counts code points, and so does the limit: ten rockets are ten code points.
      const rockets = ROCKET.repeat(10);
      expect(await provider.search({ query: rockets }, context())).toEqual([]);
      expect(sent[1].body).toEqual({ search_queries: [rockets], mode: 'fast' });
      // Each call is one attempt of the ledger, because the adapter sent each one.
      expect(await ledger.listAttempts(RUN_ID)).toHaveLength(2);
    });

    test('the documented configuration cuts a query to 200 code points, as the live API does', async () => {
      const query = `${'a'.repeat(199)}${ROCKET}${'b'.repeat(50)}`;
      const { provider, sent } = setup({ steps: [json(200, searchBody([]))] });
      await provider.search({ query }, context());
      // The cut counts code points and not code units: the rocket is the 200th code point, and it stays whole.
      expect(sent[0].body).toEqual({ search_queries: [`${'a'.repeat(199)}${ROCKET}`], mode: 'fast' });
    });

    test('a query at the limit of the port passes, and one code point more is invalid_input', async () => {
      const { provider, ledger, sent } = setup({ steps: [json(200, searchBody([]))] });
      const longest = 'x'.repeat(PROVIDER_LIMITS.queryChars);
      expect(await provider.search({ query: longest }, context())).toEqual([]);
      // The port takes a query of 4,000 code points. The documented configuration sends its first 200 code points.
      expect(sent[0].body).toEqual({ search_queries: [longest.slice(0, SERVICE_QUERY_CHARS)], mode: 'fast' });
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
      // Two links pass. The reservation counts the two requested links.
      await provider.extract({ urls: [UN_URL, SCAN_URL] }, context());
      expect(sent[0].body).toEqual(extractBodySent([UN_URL, SCAN_URL]));
      // The answer has one page, so the estimate after the call counts one page.
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0].reservation).toEqual({ costMicroUsd: 2_000, requests: 1 });
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 1_000 }]);
    });

    test('an extraction with 20 links passes with the documented limit, and 21 links are invalid_input', async () => {
      const links = (count: number): string[] => Array.from({ length: count }, (_, index) => pageUrl(index));
      // The answer has one page for each requested link.
      const pages = links(20).map((url) => page(url, ['Text.'], { full_content: 'Full.' }));
      const { provider, ledger, sent } = setup({ steps: [json(200, extractBody(pages))] });
      // The service reads at most 20 links in one extraction.
      expect(await provider.extract({ urls: links(20) }, context())).toHaveLength(20);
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
      // The reservation and the estimate are equal: the provider read each link.
      expect(attempts[0]).toMatchObject({
        reservation: { costMicroUsd: 20_000, requests: 1 },
        charge: { kind: 'estimated', costMicroUsd: 20_000 },
      });
    });

    test('the estimate of an extraction counts the pages of the answer and not the links of the request', async () => {
      // The `usage` of each live answer of 2026-11-29 counted the pages of the answer: a link that the provider
      // could not read was not counted (T021).
      const body = extractBody(
        [page(pageUrl(0), ['Text.'], { full_content: 'Full.' }), page(pageUrl(1), ['Text.'], { full_content: null })],
        [
          { url: SCAN_URL, error_type: 'http_error', http_status_code: 404, content: null },
          { url: HISTORY_URL, error_type: 'connect_error', http_status_code: null, content: null },
        ],
      );
      const urls = [pageUrl(0), pageUrl(1), SCAN_URL, HISTORY_URL];
      const { provider, ledger } = setup({ steps: [json(200, body)] });
      expect(await provider.extract({ urls }, context())).toHaveLength(2);
      const attempts = await ledger.listAttempts(RUN_ID);
      // The reservation counts four links. The estimate counts the two pages of the answer.
      expect(attempts[0]).toMatchObject({
        reservation: { costMicroUsd: 4_000, requests: 1 },
        charge: { kind: 'estimated', costMicroUsd: 2_000 },
      });
    });
  });

  describe('excerpts as source snapshots', () => {
    const CAPTURE = { runId: RUN_ID, retrievedAt: NOW_TEXT, provider: 'parallel' as const };

    test('each result becomes a search_excerpt snapshot with the canonical link, the hash and the time', async () => {
      // spec.md §4.4: use the search excerpt first. Keep the time of retrieval, the day of publication when it is
      // known, and the content hash.
      const call = searchCallOf('search-success', 'fast');
      const { provider } = setup({ steps: [recorded('search-success')] });
      const results = await provider.search(call, context());
      const snapshots = results.map((result) => excerptSnapshotOf(result, CAPTURE, SITE));
      expect(snapshots).toHaveLength(10);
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
      expect(snapshots.map((snapshot) => snapshot.publishedAt === undefined)).toEqual([
        false,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
      ]);
      expect(new Set(snapshots.map((snapshot) => snapshot.id)).size).toBe(10);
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
      // The adapter gives no such result: it leaves it out. The snapshot helper refuses it also, so a caller that
      // builds a snapshot from another source gets an error and not a source with such a link.
      const refused = await rejectionOf(() =>
        excerptSnapshotOf({ url: 'file:///etc/passwd', title: 'Password', snippet: 'Text.' }, CAPTURE, SITE),
      );
      expect(classOf(refused)).toEqual(['invalid_response', true, false, 'source.url']);
    });
  });

  describe('extract', () => {
    test('the adapter exposes search and extraction with counts and statuses', () => {
      const { provider } = setup();
      // spec.md §4.4: provider-managed extraction is optional. The adapter has it behind `extract`, and the status of
      // each link that gave no snapshot is behind `extractWithStatus`.
      expect(Object.keys(provider).sort()).toEqual([
        'extract',
        'extractWithStatus',
        'lastHeaders',
        'ledger',
        'provider',
        'search',
        'searchWithCounts',
      ]);
      expect(provider.provider).toBe('parallel');
      expect(Object.isFrozen(provider)).toBe(true);
    });

    test('an extraction sends the request of the API with the bound of its configuration, and captures each text page', async () => {
      // The recorded answer came from a request that bounded the content of each page to 2,000 characters. The bound
      // is configuration, so the configuration of this test states that value, and the adapter sends the request of
      // the recorded exchange.
      const fixture = fixtureOf('extract-bounded');
      const urls = parseContract(z.object({ urls: z.array(z.string().min(1)) }), fixture.request.body).urls;
      const bounded = configuration((value) => {
        value.limits.pageContentChars = RECORDED_BOUND;
      });
      const { provider, ledger, sent } = setup({ configuration: bounded, steps: [recorded('extract-bounded')] });
      const snapshots = await provider.extract({ urls }, context());
      expect([sent[0].endpoint, sent[0].method]).toEqual([EXTRACT_ENDPOINT, 'POST']);
      expect(sent[0].headers).toEqual(REQUEST_HEADERS);
      // The request asks for the full content, because it is off by default, and it bounds the content of each page.
      // The adapter sends the request of the recorded exchange: ten links of mixed kinds.
      expect(sent[0].body).toEqual(fixture.request.body);
      expect(urls).toHaveLength(10);
      const pages = extractPagesOf('extract-bounded');
      expect(pages).toHaveLength(7);
      // Two links of the request are in `errors` of the answer, so they give no snapshot. One other link has the
      // same path as a link of the request with another scheme, and the answer states no page and no error for it.
      // The image page gives no snapshot. The snapshots are in the order of the answer.
      expect(snapshots.map((snapshot) => [snapshot.url, snapshot.title, snapshot.captureType])).toEqual([
        ['https://www.iana.org/robots.txt', 'iana.org', 'full_content'],
        [
          'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf',
          'Dummy PDF file',
          'full_content',
        ],
        ['https://www.iana.org/domains/example', 'Example Domains', 'full_content'],
        [
          'https://www.postgresql.org/docs/current/logical-replication.html',
          'PostgreSQL: Documentation: 19: Chapter 29. Logical Replication',
          'full_content',
        ],
        ['https://en.wikipedia.org/wiki/ACID', 'ACID - Wikipedia', 'full_content'],
        ['https://example.com/', 'Example Domain', 'full_content'],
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
        expect(snapshot.publishedAt).toBe(publicationDateOf(entry.publish_date));
        expect('publishedAt' in snapshot).toBe(entry.publish_date !== null);
      }
      expect(snapshots.filter((snapshot) => 'publishedAt' in snapshot)).toHaveLength(4);
      // The recorded answer is the reference. The content of one page is here as the file states it.
      expect(snapshots[0].contentHash).toBe(contentHashOf(pages[0].full_content ?? ''));
      // The recorded title of the page of the PostgreSQL documentation has two non-breaking spaces. The adapter
      // gives ordinary spaces.
      expect(pages[3].title?.split(String.fromCodePoint(0xa0)).length).toBe(3);
      // The reservation counts each requested link, because the answer is not known before the call. The `usage` of
      // each live answer of 2026-11-29 counted the pages of the answer and not the links of the request, so the
      // estimate after the call counts those (T021).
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
        reservation: { costMicroUsd: 10_000, requests: 1 },
        status: 'succeeded',
        endedAtMs: NOW_MS,
        durationMs: 0,
        charge: { kind: 'estimated', costMicroUsd: 7_000 },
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
          // Each page of the 30 live answers of an extraction had one excerpt. A page without an excerpt is valid.
          page(pageUrl(4), [], { title: 'No excerpt', full_content: null }),
        ],
        [{ url: SCAN_URL, error_type: 'fetch_error', http_status_code: 500, content: 'Error fetching content' }],
      );
      const { provider, ledger } = setup({ steps: [json(200, body)] });
      const urls = [SCAN_URL, pageUrl(0), pageUrl(1), pageUrl(2), pageUrl(3), pageUrl(4)];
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
      // The answer has five pages, so the estimate counts five pages. A page without text counts too. The link in the
      // list of errors gives no page and counts nowhere: `usage` counted only the pages on 2026-11-29 (T021).
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts[0].reservation).toEqual({ costMicroUsd: 6_000, requests: 1 });
      expect(classOfAttempt(attempts[0])).toEqual(['succeeded', undefined, { kind: 'estimated', costMicroUsd: 5_000 }]);
    });

    test('a page whose title shows nothing gives the host of its link, as a page without a title does', async () => {
      const body = extractBody([
        page(pageUrl(0), ['Text.'], { title: ' \u200b \n' }),
        page(pageUrl(1), ['Text.'], { title: null }),
      ]);
      const { provider } = setup({ steps: [json(200, body)] });
      const snapshots = await provider.extract({ urls: [pageUrl(0), pageUrl(1)] }, context());
      expect(snapshots.map((snapshot) => snapshot.title)).toEqual(['www.example.org', 'www.example.org']);
    });

    test('a page without a title gives the first 300 code points of its host when the host is longer', async () => {
      // The URL parser accepts a host of any length. The contract limits a title to 300 code points.
      const long = (letter: string) => letter.repeat(63);
      const host = ['a', 'b', 'c', 'd', 'e'].map(long).join('.');
      const url = `https://${host}/page`;
      const body = extractBody([page(url, ['Text.'], { title: null })]);
      const { provider } = setup({ steps: [json(200, body)] });
      const snapshots = await provider.extract({ urls: [url] }, context());
      expect([host.length, snapshots.map((snapshot) => snapshot.title)]).toEqual([
        319,
        [`${['a', 'b', 'c', 'd'].map(long).join('.')}.${'e'.repeat(44)}`],
      ]);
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

    test('an extraction whose link the provider could not read gives no snapshot, and the estimate is zero', async () => {
      // The recorded answer states one error and no page. Its `usage` is empty (T021). The recorded request had no
      // bound on the content of a page. The adapter always sends the bound of its configuration.
      const fixture = fixtureOf('extract-empty');
      const { urls } = parseContract(z.object({ urls: z.array(z.string().min(1)) }), fixture.request.body);
      const { provider, ledger, sent } = setup({ steps: [recorded('extract-empty')] });
      expect(await provider.extract({ urls }, context())).toEqual([]);
      expect(sent[0].body).toEqual(extractBodySent(urls));
      const attempts = await ledger.listAttempts(RUN_ID);
      // The reservation counts the requested link. No page came, so the estimate is zero.
      expect(attempts[0]).toMatchObject({
        reservation: { costMicroUsd: 1_000, requests: 1 },
        charge: { kind: 'estimated', costMicroUsd: 0 },
      });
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

    test('a page with a link that the contract refuses gives no snapshot, and the other pages stay', async () => {
      // [the defect, the link]
      const CASES: readonly [string, string][] = [
        ['a relative path', '/report-1'],
        ['a file link', 'file:///etc/passwd'],
        // The live API echoed a link of 2,139 characters and a link with credentials, in two probes of T021.
        ['a link with a user name and a password', 'https://user:pass@www.iana.org/domains/example'],
        ['a link above the limit of the characters', `https://www.iana.org/domains/example?k=${'x'.repeat(2_100)}`],
      ];
      for (const [defect, url] of CASES) {
        const body = extractBody([
          page(UN_URL, ['Text.'], { title: 'History of the United Nations', full_content: 'Full.' }),
          page(url, ['Text.'], { title: 'Refused', full_content: 'Full.' }),
          page(HISTORY_URL, ['Text.'], { title: 'Example Domains', full_content: 'Full.' }),
        ]);
        const { provider, ledger } = setup({ steps: [json(200, body)] });
        const snapshots = await provider.extract({ urls: [UN_URL, HISTORY_URL, SCAN_URL] }, context());
        // A caller never receives a source with a link that the contract refuses.
        expect([defect, snapshots.map((snapshot) => snapshot.url)]).toEqual([defect, [UN_URL, HISTORY_URL]]);
        // The provider returned three pages, and the estimate counts each of them.
        const attempts = await ledger.listAttempts(RUN_ID);
        expect([defect, classOfAttempt(attempts[0])]).toEqual([
          defect,
          ['succeeded', undefined, { kind: 'estimated', costMicroUsd: 3_000 }],
        ]);
      }
    });
  });

  describe('the typed status of a link that gave no snapshot', () => {
    test('each link that gave no snapshot has a typed status, with a recorded answer', async () => {
      // spec.md §4.4: a scanned, oversized or unreadable file returns a typed extraction status. The recorded answer
      // has two entries in `errors`: a page that does not exist, and a host that does not exist (T021).
      const urls = requestLinksOf('extract-success');
      const { provider, sent } = setup({ steps: [recorded('extract-success'), recorded('extract-success')] });
      const outcome = await provider.extractWithStatus({ urls }, context());
      // The recorded request had no bound on the content of a page. The adapter sends the bound of its configuration.
      expect(sent[0].body).toEqual(extractBodySent(urls));
      // `snapshots` is what `extract` gives.
      expect(outcome.snapshots).toEqual(await provider.extract({ urls }, context()));
      expect(outcome.snapshots).toHaveLength(6);
      expect(outcome.snapshots.some(({ url }) => url === IMAGE_URL)).toBe(false);
      // The statuses are in the order of the request. Each one states the type and the status that the provider
      // stated. It has no member for a value that the provider did not state.
      expect(outcome.unread).toEqual([
        {
          url: 'https://www.iana.org/domains/no-such-page-t021',
          status: 'provider_error',
          errorType: 'http_error',
          httpStatus: 404,
        },
        // The answer states neither a page nor an error for the link with the scheme http.
        { url: 'http://www.iana.org/domains/example', status: 'missing' },
        { url: 'https://does-not-exist-t021.example/', status: 'provider_error', errorType: 'connect_error' },
        { url: IMAGE_URL, status: 'no_text' },
      ]);
      // Each link of the request is the link of a snapshot, or it has its status. No link is in the two lists.
      const snapshotted = outcome.snapshots.map((snapshot) => snapshot.url);
      const unread = outcome.unread.map((link) => link.url);
      expect(new Set(urls)).toEqual(new Set([...snapshotted, ...unread]));
      expect([...snapshotted, ...unread]).toHaveLength(urls.length);
      expect([Object.isFrozen(outcome), Object.isFrozen(outcome.unread), Object.isFrozen(outcome.unread[0])]).toEqual([
        true,
        true,
        true,
      ]);
    });

    test('extraction removes image markup from mixed pages', async () => {
      const pages = extractPagesOf('extract-success');
      const image = pages.find(({ url }) => url === IMAGE_URL);
      const page = pages.find(({ url }) => url === HISTORY_URL);
      if (!image?.full_content || !page?.full_content) throw new Error('The recorded pages must have full content.');
      const inline = '<img alt="A > B" src="/image.png">';
      const full = { ...page, full_content: `${inline}${page.full_content}\n\n${image.full_content}` };
      const excerpt = { ...page, url: PAGE_URL, full_content: null, excerpts: [`<img>A label with <b>markup</b>.</img>Text.${inline}`] };
      const { provider } = setup({ steps: [json(200, extractBody([full, excerpt]))] });
      const outcome = await provider.extractWithStatus({ urls: [full.url, excerpt.url] }, context());
      expect(outcome.unread).toEqual([]);
      expect(outcome.snapshots.map(({ captureType, contentHash }) => [captureType, contentHash])).toEqual([
        ['full_content', contentHashOf(`${page.full_content}\n\n`)],
        ['search_excerpt', contentHashOf('Text.')],
      ]);
    });

    test('pageContentOf removes the markup of an image, and a page with a description of an image only has no content', () => {
      const BOUND = 50_000;
      const recorded = extractPagesOf('extract-success').find(({ url }) => url === IMAGE_URL);
      if (recorded === undefined) throw new Error('The recorded answer must state the page of the image.');
      // The recorded page of an image: its full content is a description between `<img>` and `</img>`.
      expect([recorded.full_content?.startsWith('<img>'), recorded.full_content?.endsWith('</img>')]).toEqual([true, true]);
      expect([pageContentOf(recorded, BOUND), pageContentOf({ ...recorded, excerpts: ['Text.'] }, BOUND)]).toEqual([undefined, undefined]);
      const page = (full_content: string | null, excerpts: readonly string[] = []): Parameters<typeof pageContentOf>[0] => ({ ...recorded, full_content, excerpts: [...excerpts] });
      const full = (content: string): PageContent => ({ captureType: 'full_content', content });
      const excerpt = (content: string): PageContent => ({ captureType: 'search_excerpt', content });
      // [the case, the page, the content that the adapter captures]
      const CASES: readonly [string, Parameters<typeof pageContentOf>[0], PageContent | undefined][] = [
        ['a tag with no end inside text', page('Before.<img alt="A > B" src="/image.png">After.'), full('Before.After.')],
        ['a pair inside text, across lines', page('Before.<img>\nA description\nwith <b>markup</b>.</img>\nAfter.'), full('Before.\nAfter.')],
        ['a closing tag with no start, with a space', page('</img >Before.'), full('Before.')],
        ['a pair in capitals', page('Before.<IMG CLASS="a">After</img >.'), full('Before..')],
        ['a tag with an angle bracket in an attribute', page('<img alt="<img>">A description.</img>Tail.'), full('Tail.')],
        ['a pair in each of two parts of an excerpt', page(null, ['<img>A label.</img>Text.<img src="x">', 'More.']), excerpt('Text.\n\nMore.')],
        ['a description only, in an excerpt', page(null, ['<img>A label.</img>']), undefined],
        ['a word that starts like the tag', page('A <image src="x"> and an <imgx> stay.'), full('A <image src="x"> and an <imgx> stay.')],
      ];
      for (const [label, stated, content] of CASES) {
        expect([label, pageContentOf(stated, BOUND)]).toEqual([label, content]);
      }
      // The bound of the configuration cuts the text that stays.
      expect(pageContentOf(page('<img>A label.</img>Tail.'), 2)).toEqual(full('Ta'));
    });

    test('a link of a large file for which the provider states an error has the status provider_error, with a recorded answer', async () => {
      // The request states one link, of a large file in the PDF format. The answer states one error with the status
      // 404 and no page (T021). The answer does not state the cause: the size of the file, or its address.
      const urls = requestLinksOf('extract-empty');
      const { provider } = setup({ steps: [recorded('extract-empty')] });
      const outcome = await provider.extractWithStatus({ urls }, context());
      expect([outcome.snapshots, outcome.unread]).toEqual([
        [],
        [
          {
            url: 'https://www.postgresql.org/docs/current/pdf/postgresql.pdf',
            status: 'provider_error',
            errorType: 'http_error',
            httpStatus: 404,
          },
        ],
      ]);
    });

    test('a page without text is no_text, a link that repeats a page is repeated_link, and a link without a page is missing', async () => {
      const body = extractBody([
        page(UN_URL, ['Text.'], { title: 'History of the United Nations', full_content: 'Full.' }),
        page(SCAN_URL, ['   '], { title: 'Scanned page', full_content: '  ' }),
        page(`${UN_URL}#`, ['Other text.'], { title: 'Other text', full_content: 'Other full.' }),
      ]);
      const urls = [UN_URL, HISTORY_URL, SCAN_URL, `${UN_URL}#`];
      const { provider } = setup({ steps: [json(200, body)] });
      const { snapshots, unread } = await provider.extractWithStatus({ urls }, context());
      expect(snapshots.map((snapshot) => snapshot.url)).toEqual([UN_URL]);
      expect(unread).toEqual([
        // The request admitted the link, and the answer states neither a page nor an error for it.
        { url: HISTORY_URL, status: 'missing' },
        // A page that the provider read without text: for example a scanned document.
        { url: SCAN_URL, status: 'no_text' },
        // The adapter gave the page of this link for an earlier link, in another spelling.
        { url: `${UN_URL}#`, status: 'repeated_link' },
      ]);
      // No caller can change the list or one of its links.
      expect([Object.isFrozen(unread), ...unread.map((link) => Object.isFrozen(link))]).toEqual([true, true, true, true]);
    });

    test('an entry of errors states its type and its status only when the provider stated them', async () => {
      const body = extractBody(
        [page(UN_URL, ['Text.'], { title: 'History of the United Nations', full_content: 'Full.' })],
        [
          { url: SCAN_URL, error_type: null, http_status_code: null, content: null },
          { url: HISTORY_URL, error_type: 'fetch_error', http_status_code: 500, content: 'Error fetching content' },
          // A page of the answer and an error have the same link. The page wins.
          { url: UN_URL, error_type: 'http_error', http_status_code: 404, content: null },
          // The request did not state this link, so the answer states no status for it.
          { url: pageUrl(0), error_type: 'http_error', http_status_code: 403, content: null },
        ],
      );
      const urls = [UN_URL, SCAN_URL, HISTORY_URL];
      const { provider } = setup({ steps: [json(200, body)] });
      const outcome = await provider.extractWithStatus({ urls }, context());
      expect([outcome.snapshots.map((snapshot) => snapshot.url), outcome.unread]).toEqual([
        [UN_URL],
        [
          { url: SCAN_URL, status: 'provider_error' },
          { url: HISTORY_URL, status: 'provider_error', errorType: 'fetch_error', httpStatus: 500 },
        ],
      ]);
    });

    test('a member errors of another form is invalid_response', async () => {
      const entry = (members: Record<string, unknown>): string => JSON.stringify({ results: [], errors: [members] });
      // [the defect, the body of a successful answer, the member that the error names]
      const CASES: readonly [string, string, string][] = [
        ['errors that is an object', JSON.stringify({ results: [], errors: {} }), 'errors'],
        ['an entry of errors that is text', JSON.stringify({ results: [], errors: [UN_URL] }), 'errors[0]'],
        ['an entry of errors without a link', entry({ error_type: 'http_error' }), 'errors[0].url'],
        ['an error type that is a number', entry({ url: UN_URL, error_type: 7 }), 'errors[0].error_type'],
        ['a status that is text', entry({ url: UN_URL, http_status_code: '404' }), 'errors[0].http_status_code'],
      ];
      const { provider, ledger } = setup({ steps: CASES.map(([, body]) => raw(200, body)) });
      for (const [defect, , member] of CASES) {
        const error = await rejectionOf(() => provider.extractWithStatus({ urls: [UN_URL] }, context()));
        expect([defect, ...classOf(error), error.operation]).toEqual([
          defect,
          'invalid_response',
          true,
          false,
          member,
          'extract',
        ]);
        expect(error.message).toContain(`${member}: `);
      }
      expect((await ledger.listAttempts(RUN_ID)).map((attempt) => attempt.error?.code)).toEqual(
        CASES.map(() => 'invalid_response'),
      );
    });

    test('an extraction that fails gives no outcome: the call ends with the error of its call', async () => {
      const { provider } = setup({ steps: [recorded('extract-503')] });
      const error = await rejectionOf(() => provider.extractWithStatus({ urls: [UN_URL] }, context()));
      expect([...classOf(error), error.operation]).toEqual([
        'provider_unavailable',
        true,
        true,
        'response.status',
        'extract',
      ]);
    });
  });

  describe('the bound of the content of a page', () => {
    test('the documented configuration asks for at most 50,000 characters and preserves the text pages', async () => {
      // The documentation of Parallel gives `{"max_chars_per_result": 50000}` as the form of the bound. A page of
      // 50,000 code points has at most 200,000 bytes, and the store keeps 1,048,576.
      const urls = requestLinksOf('extract-success');
      const { provider, sent } = setup({ steps: [recorded('extract-success')] });
      const snapshots = await provider.extract({ urls }, context());
      expect(sent[0].body).toEqual(extractBodySent(urls));
      // The recorded answer came from a request without a bound. Its longest page has 34,276 code points, so each
      // page is below the bound, and each text snapshot has the content that the provider stated.
      const pages = extractPagesOf('extract-success');
      expect(pages.map((page) => charsOf(page.full_content ?? ''))).toEqual([24, 21, 2_218, 5_606, 34_276, 958, 664]);
      const textPages = pages.filter(({ url }) => url !== IMAGE_URL);
      expect(snapshots.map((snapshot) => snapshot.contentHash)).toEqual(
        textPages.map((page) => contentHashOf(page.full_content ?? '')),
      );
      expect(snapshots.map((snapshot) => snapshot.captureType)).toEqual(textPages.map(() => 'full_content'));
    });

    test('a page above the bound is cut, with the recorded answer of a request that states the bound', async () => {
      // The live API cut the full content of each of three long pages at exactly 2,000 code points. Each cut content
      // is the start of the content of the same page in the answer without a bound (T021). The bound is
      // configuration, so the configuration of this test states the value of the recorded request.
      const urls = requestLinksOf('extract-bounded');
      const narrow = configuration((value) => {
        value.limits.pageContentChars = RECORDED_BOUND;
      });
      const { provider, sent } = setup({ configuration: narrow, steps: [recorded('extract-bounded')] });
      const snapshots = await provider.extract({ urls }, context());
      expect(sent[0].body).toEqual({
        urls,
        advanced_settings: { full_content: { max_chars_per_result: RECORDED_BOUND } },
      });
      const pages = extractPagesOf('extract-bounded');
      const unbounded = new Map(extractPagesOf('extract-success').map((page) => [page.url, page]));
      // [the link, the code points of the full content, the code points of the excerpts]
      expect(
        pages.map((page) => [
          page.url,
          charsOf(page.full_content ?? ''),
          page.excerpts.reduce((sum, excerpt) => sum + charsOf(excerpt), 0),
        ]),
      ).toEqual([
        ['https://www.iana.org/robots.txt', 24, 24],
        ['https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf', 21, 21],
        ['https://www.iana.org/domains/example', 2_000, 2_218],
        ['https://www.postgresql.org/docs/current/logical-replication.html', 2_000, 5_606],
        ['https://en.wikipedia.org/wiki/ACID', 2_000, 34_276],
        ['https://example.com/', 958, 958],
        [IMAGE_URL, 664, 664],
      ]);
      for (const [index, snapshot] of snapshots.entries()) {
        const page = pages[index];
        const full = page.full_content ?? '';
        // The snapshot has the content as the provider stated it: a start of the content without the bound.
        expect([snapshot.url, snapshot.captureType, snapshot.contentHash]).toEqual([
          page.url,
          'full_content',
          contentHashOf(full),
        ]);
        expect(charsOf(full)).toBeLessThanOrEqual(RECORDED_BOUND);
        expect((unbounded.get(page.url)?.full_content ?? '').startsWith(full)).toBe(true);
      }
      // Three pages are cut at the bound. Three other pages give whole text snapshots.
      const cut = pages.filter((page) => page.full_content !== unbounded.get(page.url)?.full_content);
      expect(snapshots).toHaveLength(pages.length - 1);
      expect(cut.map((page) => [charsOf(page.full_content ?? ''), charsOf(unbounded.get(page.url)?.full_content ?? '')])).toEqual([
        [2_000, 2_218],
        [2_000, 5_606],
        [2_000, 34_276],
      ]);
    });

    test('the cut of the adapter on the recorded answer without a bound gives the content of the recorded answer with the bound', async () => {
      // The two recorded answers came from requests with the same ten links. With the bound of 2,000 characters,
      // the adapter cuts each page of the answer without a bound. The result is the answer that the provider gave
      // for the request with that bound, so the identifier of each source is the same.
      const narrow = configuration((value) => {
        value.limits.pageContentChars = RECORDED_BOUND;
      });
      const urls = requestLinksOf('extract-success');
      const cutHere = setup({ configuration: narrow, steps: [recorded('extract-success')] });
      const cutThere = setup({ configuration: narrow, steps: [recorded('extract-bounded')] });
      const here = await cutHere.provider.extract({ urls }, context());
      const there = await cutThere.provider.extract({ urls }, context());
      expect(here.map((snapshot) => snapshot.id)).toEqual(there.map((snapshot) => snapshot.id));
      expect(here.map((snapshot) => snapshot.contentHash)).toEqual(there.map((snapshot) => snapshot.contentHash));
      expect(here).toHaveLength(6);
    });

    test('the adapter also cuts a page that the provider states above the bound of the request', async () => {
      // The cut counts code points, so a character of two code units stays whole.
      const long = `${ROCKET}${'b'.repeat(PAGE_CONTENT_CHARS + 500)}`;
      const excerpts = [ROCKET, `${'c'.repeat(PAGE_CONTENT_CHARS)}`];
      const body = extractBody([
        page(UN_URL, ['Excerpt.'], { title: 'Long full content', full_content: long }),
        page(HISTORY_URL, excerpts, { title: 'Long excerpts', full_content: null }),
        page(SCAN_URL, excerpts, { title: 'Blank full content', full_content: '' }),
      ]);
      const urls = [UN_URL, HISTORY_URL, SCAN_URL];
      const { provider } = setup({ steps: [json(200, body)] });
      const snapshots = await provider.extract({ urls }, context());
      // The content of a page without full content is its excerpts, with a blank line between them. The adapter cuts
      // that content too.
      const cutExcerpts = contentHashOf(`${ROCKET}\n\n${'c'.repeat(PAGE_CONTENT_CHARS - 3)}`);
      expect(snapshots.map((snapshot) => [snapshot.url, snapshot.captureType, snapshot.contentHash])).toEqual([
        // The cut counts code points and not code units: the rocket is one code point of two code units.
        [UN_URL, 'full_content', contentHashOf(`${ROCKET}${'b'.repeat(PAGE_CONTENT_CHARS - 1)}`)],
        [HISTORY_URL, 'search_excerpt', cutExcerpts],
        [SCAN_URL, 'search_excerpt', cutExcerpts],
      ]);
      // A cut in code units would state another content.
      expect(snapshots[0].contentHash).not.toBe(contentHashOf(long.slice(0, PAGE_CONTENT_CHARS)));
    });
  });

  describe('quota and rate-limit headers', () => {
    test('the live API states no rate limit and no quota in a header, and its answer gives empty records', async () => {
      // None of the 872 answers of the live API of 2026-11-29 had a header of a rate limit or of a quota, and no
      // answer with 429 had `retry-after` (T021). So the documented configuration names no header.
      expect(DOCUMENTED_PARALLEL_CONFIGURATION.headers).toEqual({ rateLimit: [], quota: [] });
      // [the fixture, the status of its answer, `true` when the adapter fails the call]
      const CASES: readonly [string, number, boolean][] = [
        ['search-success', 200, false],
        ['search-deep', 200, false],
        ['fixed-q7-fast', 200, false],
        ['search-429', 429, true],
        ['search-401', 401, true],
      ];
      for (const [name, status, fails] of CASES) {
        const { provider, sent } = setup({ steps: [recorded(name)] });
        expect(provider.lastHeaders()).toBeUndefined();
        const call = searchCallOf(name, name === 'search-deep' ? 'deep' : 'fast');
        await (fails ? rejectionOf(() => provider.search(call, context())) : provider.search(call, context()));
        expect(sent).toHaveLength(1);
        expect([name, provider.lastHeaders()]).toEqual([
          name,
          { operation: 'search', status, rateLimit: {}, quota: {} },
        ]);
      }
    });

    test('the adapter reads the rate-limit headers that the configuration names', async () => {
      const custom = configuration((value) => {
        value.headers.rateLimit = ['ratelimit-limit', 'ratelimit-remaining', 'x-ratelimit-reset'];
      });
      const headers = { 'ratelimit-limit': '600', 'ratelimit-remaining': '597', 'x-ratelimit-reset': '42' };
      const { provider } = setup({ configuration: custom, steps: [json(200, searchBody([]), headers)] });
      // spec.md §7.2: reconcile with the rate-limit headers when they are available.
      expect(provider.lastHeaders()).toBeUndefined();
      await provider.search({ query: QUERY }, context());
      const state = provider.lastHeaders() as ParallelHeaders;
      expect(state).toEqual({ operation: 'search', status: 200, rateLimit: headers, quota: {} });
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
        value.headers.quota = ['X-Quota-Remaining', 'x-quota-reset'];
        value.headers.rateLimit = ['X-RateLimit-Remaining'];
      });
      const { provider } = setup({
        configuration: custom,
        steps: [
          json(200, searchBody([]), { 'X-QUOTA-REMAINING': '42', 'x-ratelimit-remaining': '599', 'x-unrelated': 'x' }),
        ],
      });
      await provider.search({ query: QUERY }, context());
      // A name of the answer that the configuration does not name is not kept.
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
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
      const custom = configuration((value) => {
        value.headers.rateLimit = ['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'];
      });
      const headers = { 'ratelimit-limit': '600', 'ratelimit-remaining': '599', 'ratelimit-reset': '42' };
      const { provider } = setup({
        configuration: custom,
        steps: [json(200, searchBody([]), headers), recorded('search-429'), recorded('extract-429')],
      });
      await provider.search({ query: QUERY }, own());
      expect(provider.lastHeaders()).toEqual({ operation: 'search', status: 200, rateLimit: headers, quota: {} });
      // The live answer with 429 has no header of a rate limit and no `retry-after` (T021).
      await rejectionOf(() => provider.search({ query: QUERY }, own()));
      expect(provider.lastHeaders()).toEqual({ operation: 'search', status: 429, rateLimit: {}, quota: {} });
      // The built answer with 429 states the headers and a delay of 30 seconds. The adapter reads the delay of
      // `retry-after` on each answer.
      await rejectionOf(() => provider.extract({ urls: [UN_URL] }, own()));
      const extraction: ParallelHeaders = {
        operation: 'extract',
        status: 429,
        rateLimit: { 'ratelimit-limit': '600', 'ratelimit-remaining': '0', 'ratelimit-reset': '30' },
        quota: {},
        retryAfterMs: 30_000,
      };
      expect(provider.lastHeaders()).toEqual(extraction);
    });

    test('a call that reached no answer keeps the state of the last answer', async () => {
      // The limit of the adapter ends the third call.
      const limited = configuration((value) => {
        value.timeouts.searchMs = 40;
      });
      const { provider } = setup({
        configuration: limited,
        steps: [recorded('search-success'), disconnected('fetch failed'), recorded('search-timeout')],
      });
      await provider.search({ query: FIXED_QUERY }, context());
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
      // A call that repeats the request of an earlier call of one task gets the stored answer of that call. The calls
      // of this test are separate logical calls, so each has its own task.
      let ownTask = 0;
      const own = (overrides: Partial<CallContext> = {}): CallContext => context({ taskId: `task_of_the_test_${++ownTask}`, ...overrides });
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
      expect(await provider.search({ query: QUERY }, own())).toHaveLength(10);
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
        // The product of a decimal by 1,000 can be a little below an integer. The delay is the nearest integer.
        ['1.005', 1_005],
        ['4.015', 4_015],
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
        // The body of an answer with 401 or with 429 of the live API has the members `code` and `message` (T021).
        [JSON.stringify({ code: 16, message: 'Invalid API key (C.1)' }), 'Invalid API key (C.1)'],
        // The body of the live answer with 404 has only `detail`. No member states a message, so the text is the body.
        [JSON.stringify({ detail: 'Not Found' }), '{"detail":"Not Found"}'],
        // An answer with 422 has `detail.errors`. The message states the location and the message of each of the
        // first three errors.
        [
          JSON.stringify({
            type: 'error',
            error: {
              ref_id: 'ba96f5e249b49048f45e2d237ada8a5e',
              message: 'Request validation error.',
              detail: {
                errors: [
                  { type: 'literal_error', loc: ['body', 'mode'], msg: "Input should be 'fast'", input: 'slow' },
                  { type: 'extra_forbidden', loc: ['body', 'max_results'], msg: 'Extra inputs are not permitted', input: 10 },
                  { type: 'missing', loc: ['body', 'search_queries'], msg: 'Field required' },
                  { type: 'string_type', loc: ['body', 'objective'], msg: 'Input should be a valid string' },
                ],
              },
            },
          }),
          "Request validation error. body.mode: Input should be 'fast'; body.max_results: Extra inputs are not " +
            'permitted; body.search_queries: Field required (reference ba96f5e249b49048f45e2d237ada8a5e)',
        ],
        // An entry of `errors` without a message or without text gives nothing, and `errors` of another type is
        // ignored. A blank message of the provider gives the body of the answer.
        [
          JSON.stringify({ error: { message: 'Request validation error.', detail: { errors: [{ loc: ['body'] }, 7] } } }),
          'Request validation error.',
        ],
        [
          JSON.stringify({ error: { message: 'Request validation error.', detail: { errors: 'none' } } }),
          'Request validation error.',
        ],
        [JSON.stringify({ error: { message: '', detail: { errors: [{ loc: ['body'], msg: 'Field required' }] } } }), '{"error":{"message":"","detail":{"errors":[{"loc":["body"],"msg":"Field required"}]}}}'],
      ];
      for (const [body, text] of CASES) {
        expect([body.slice(0, 40), errorTextOf(body)]).toEqual([body.slice(0, 40), text]);
      }
      // A long message of one error of a validation is cut to the limit. The message of the provider is not cut.
      const long = errorTextOf(
        JSON.stringify({ error: { message: 'm'.repeat(250), detail: { errors: [{ loc: ['body'], msg: 'e'.repeat(250) }] } } }),
        20,
      );
      expect(long).toBe(`${'m'.repeat(250)} body: ${'e'.repeat(20)}`);
      // The cut of the message of one error of a validation counts code points, as the cut of the body does.
      const astral = errorTextOf(
        JSON.stringify({
          error: { message: 'm', detail: { errors: [{ loc: ['body'], msg: `${ROCKET.repeat(11)}${'e'.repeat(10)}` }] } },
        }),
        20,
      );
      expect(astral).toBe(`m body: ${ROCKET.repeat(11)}${'e'.repeat(9)}`);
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

    test('ApiKeySchema accepts 1 to 4,096 visible ASCII characters only, and isProviderApiKey states the same', () => {
      const longest = 'k'.repeat(4_096);
      // Each character from `!` (33) to `~` (126).
      const visibleAscii = String.fromCodePoint(...Array.from({ length: 94 }, (_, index) => 33 + index));
      // [the case, the value, whether the rule accepts the value]
      const CASES: readonly [string, string, boolean][] = [
        ['one visible character', 'k', true],
        ['each visible ASCII character', visibleAscii, true],
        ['4,096 visible characters', longest, true],
        ['the empty text', '', false],
        ['a blank text', ' \t ', false],
        ['a space', 'fake-prefix fake-suffix', false],
        ['a space at an end', 'fake-prefix ', false],
        ['a line end', 'fake-prefix\n', false],
        ['a carriage return', 'fake-prefix\r', false],
        ['a tab', 'fake-prefix\tfake-suffix', false],
        ['a control character', 'fake-prefix\u0000fake-suffix', false],
        ['a character that is not ASCII', 'fake-préfix', false],
        // A line separator is a space to the rule, so an escape states it here.
        ['a line separator', 'fake-prefix\u2028fake-suffix', false],
        ['4,097 visible characters', `${longest}k`, false],
      ];
      for (const [label, value, accepted] of CASES) {
        expect([label, isProviderApiKey(value), ApiKeySchema.safeParse(value).success]).toEqual([label, accepted, accepted]);
      }
    });
  });

  // This test is the last one: it reads the fixtures that each test before it gave to the adapter.
  test('each recorded answer is the input of a test', () => {
    expect([...used].sort()).toEqual(fixtureNames());
  });
});
