import type { SourceSnapshot } from '../../research/evidence/index';
import type { Id } from '../../research/runs/index';
import { safeParseContract } from '../../service/validation/errors';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller } from '../call';
import { ProviderError, type ProviderCallSite } from '../errors';
import { ApiKeySchema, headerValuesOf, httpFailureCode, retryAfterMsOf, withoutSecret } from '../http';
import type {
  CallContext,
  ExtractOutcome,
  ExtractRequest,
  SearchOutcome,
  SearchProvider,
  SearchRequest,
  SearchResult,
} from '../index';
import { parseExtractRequest, parseSearchRequest } from '../requests';
import { canonicalizeUrl, createSourceSnapshot, isSourceUrl, isoTimeOf, pageTitleOf } from '../sources';
import type { ReservationAmounts } from '../usage';
import {
  ParallelConfigurationSchema,
  extractAnswerOf,
  extractBodyOf,
  jsonBodyOf,
  pageContentOf,
  publicationDateOf,
  searchAnswerOf,
  searchBodyOf,
  searchChargeMicroUsd,
  searchResultsOf,
  unreadLinksOf,
  type ParallelConfiguration,
  type ParallelExtractAnswer,
} from './contract';
import { errorTextOf } from './http';

export {
  DOCUMENTED_PARALLEL_CONFIGURATION,
  ParallelConfigurationSchema,
  type ParallelConfiguration,
  type ParallelPrices,
} from './contract';

/**
 * The client that sends a request of the adapter. It has the signature of the client of the runtime. A test passes a
 * client that gives recorded answers.
 */
export type ParallelTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

/**
 * The quota and rate-limit headers of an answer of the provider. `ProviderAnswer` has no member for them, and the
 * caller of the ledger returns only the value of an answer, so the adapter keeps them (spec.md §7.2).
 */
export interface ParallelHeaders {
  readonly operation: 'search' | 'extract';
  readonly status: number;
  /** The headers that the configuration names in `headers.rateLimit` and that the answer had, by name in lower case. */
  readonly rateLimit: Readonly<Record<string, string>>;
  /** The headers that the configuration names in `headers.quota` and that the answer had, by name in lower case. */
  readonly quota: Readonly<Record<string, string>>;
  /** The delay that the header `retry-after` stated, in milliseconds. */
  readonly retryAfterMs?: number;
}

export interface ParallelOptions {
  /**
   * The key of the account of the provider. The adapter sends it in the header `x-api-key` and states it nowhere
   * else.
   */
  readonly apiKey: string;
  readonly configuration: ParallelConfiguration;
  /** The attempt ledger. Without it, the adapter has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /**
   * The clock in UTC milliseconds. It sets the retrieval time of each snapshot of an extraction and the delay of an
   * HTTP date in `retry-after`. Without it, the adapter reads the system clock.
   */
  readonly now?: () => number;
  /** The client that sends a request. Without it, the adapter uses the client of the runtime. */
  readonly fetch?: ParallelTransport;
}

/**
 * The retrieval adapter of Parallel (spec.md §4.4). `search` gives excerpts. `extract` gives the full content of
 * known links.
 */
export interface ParallelSearchProvider extends SearchProvider {
  /**
   * The search with the number of results of the answer that the adapter refused. `search` gives its `results` only.
   */
  searchWithCounts(request: SearchRequest, context: CallContext): Promise<SearchOutcome>;
  readonly provider: 'parallel';
  readonly ledger: ProviderAttemptLedger;
  /**
   * The headers of the answer that the adapter read last. `undefined` before the first answer. A call that reached
   * no answer keeps the state of the last answer.
   */
  lastHeaders(): ParallelHeaders | undefined;
  extract(request: ExtractRequest, context: CallContext): Promise<SourceSnapshot[]>;
  /** The extraction with the typed status of each link of the request that gave no snapshot (spec.md §4.4). */
  extractWithStatus(request: ExtractRequest, context: CallContext): Promise<ExtractOutcome>;
}

type Operation = 'search' | 'extract';

const SEARCH_SITE = { provider: 'parallel', operation: 'search' } as const satisfies ProviderCallSite;
const EXTRACT_SITE = { provider: 'parallel', operation: 'extract' } as const satisfies ProviderCallSite;
const CONFIGURE_SITE = { provider: 'parallel', operation: 'configure' } as const satisfies ProviderCallSite;
const KEY_HEADER = 'x-api-key';

/**
 * The messages of an error and of the errors that it names as their cause. The caller of the ledger keeps only the
 * message of an error, and a message such as "fetch failed" states its reason only in its cause.
 */
function describe(cause: unknown): string {
  const messages: string[] = [];
  let current: unknown = cause;
  while (current !== undefined && current !== null && messages.length < 5) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = (current as { cause?: unknown }).cause;
  }
  return messages.join('; ');
}

/**
 * A call that reached no answer: the adapter could not connect, or the connection ended before the answer was
 * complete. The message states the key nowhere.
 */
function unreachable(operation: Operation, cause: unknown, key: string): ProviderError {
  return new ProviderError('provider_unavailable', {
    provider: 'parallel',
    operation,
    detail: 'connection',
    message: withoutSecret(`The adapter could not reach the provider: ${describe(cause)}`, key),
    cause,
  });
}

/** The error of an answer with a status that is not a success. The message states the key nowhere. */
function statusError(
  operation: Operation,
  status: number,
  statusText: string,
  body: string,
  retryAfterMs: number | undefined,
  key: string,
): ProviderError {
  const stated = errorTextOf(body);
  const label = statusText === '' ? String(status) : `${status} ${statusText}`;
  return new ProviderError(httpFailureCode(status), {
    provider: 'parallel',
    operation,
    detail: 'response.status',
    message: withoutSecret(`The provider answered ${label}${stated === '' ? '.' : `: ${stated}`}`, key),
    // The class keeps the member with the value undefined when the answer stated no delay.
    retryAfterMs,
  });
}

/**
 * Makes the retrieval adapter of Parallel. Each call goes through the attempt ledger: the ledger gets the attempt
 * and its reservation before the adapter sends the request, and the outcome, the usage and the charge after the call.
 * The adapter does not retry. The scheduler decides on a new attempt (spec.md §7.2).
 */
export function createParallelSearchProvider(options: ParallelOptions): ParallelSearchProvider {
  const key = safeParseContract(ApiKeySchema, options.apiKey);
  if (!key.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.apiKey',
      message: `options.apiKey must be the key of the provider: ${key.error.message}.`,
      sent: false,
    });
  }
  const checked = safeParseContract(ParallelConfigurationSchema, options.configuration);
  if (!checked.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.configuration',
      message: `The configuration of the Parallel adapter is not valid: ${checked.error.message}`,
      sent: false,
      cause: checked.error,
    });
  }
  const { searchEndpoint, extractEndpoint, modes, prices, limits, timeouts, headers } = checked.data;
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });
  const transport: ParallelTransport = options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
  const apiKey = key.data;
  const requestHeaders = { [KEY_HEADER]: apiKey, 'content-type': 'application/json', accept: 'application/json' };
  let lastHeaders: ParallelHeaders | undefined;

  /**
   * Keeps the headers of an answer, so that a caller can read the quota and the rate limit that the provider stated.
   * It gives the delay that the header `retry-after` stated.
   */
  function remember(operation: Operation, status: number, stated: Headers): number | undefined {
    const retryAfterMs = retryAfterMsOf(stated.get('retry-after'), now());
    lastHeaders = Object.freeze({
      operation,
      status,
      rateLimit: Object.freeze(headerValuesOf(stated, headers.rateLimit)),
      quota: Object.freeze(headerValuesOf(stated, headers.quota)),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
    return retryAfterMs;
  }

  /** Sends one request and gives the body of a successful answer. Each other outcome is a `ProviderError`. */
  async function post(
    operation: Operation,
    endpoint: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    let response: Response;
    try {
      response = await transport(endpoint, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal,
      });
    } catch (cause) {
      throw unreachable(operation, cause, apiKey);
    }
    const retryAfterMs = remember(operation, response.status, response.headers);
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      // The status of an error answer is known. The call fails with that status also when the body did not arrive.
      if (response.ok) throw unreachable(operation, cause, apiKey);
      text = '';
    }
    if (!response.ok) {
      throw statusError(operation, response.status, response.statusText, text, retryAfterMs, apiKey);
    }
    return text;
  }

  /** The plan of one search: the query, the name of the mode, the maximum and the reservation of the call. */
  function planOf(request: SearchRequest) {
    const parsed = parseSearchRequest(request, SEARCH_SITE);
    const modeName = parsed.mode === 'deep' ? modes.deep : modes.fast;
    // The service reduces a maximum above its own limit to that limit. The adapter sends that limit, so that its
    // reservation covers no more results than the service can return.
    const maxResults = parsed.maxResults === undefined ? undefined : Math.min(parsed.maxResults, limits.maxResults);
    // Without a maximum, the service gives its default. The price of a request includes that number of results.
    const resultsWanted = maxResults ?? prices.includedResults;
    const reservation: Readonly<ReservationAmounts> = {
      costMicroUsd: searchChargeMicroUsd(prices, modeName, resultsWanted),
      requests: 1,
    };
    return { query: parsed.query, modeName, maxResults, reservation };
  }

  /**
   * The snapshots of the pages of an extraction answer, in the order of the provider. Three pages give no snapshot:
   * one with a link that the contract refuses, because the caller must get no such link; one without source text; and
   * one whose canonical link is that of an earlier page. The other pages stay, for the reasons that
   * `searchResultsOf` states.
   */
  function snapshotsOf(
    answer: ParallelExtractAnswer,
    runId: Id,
    retrievedAt: string,
    pageContentChars: number,
  ): SourceSnapshot[] {
    const snapshots: SourceSnapshot[] = [];
    const captured = new Set<string>();
    answer.results.forEach((page, index) => {
      if (!isSourceUrl(page.url)) return;
      const url = page.url;
      const content = pageContentOf(page, pageContentChars);
      if (content === undefined) return;
      const canonicalUrl = canonicalizeUrl(url);
      // Two links of the request that differ only in spelling give one page.
      if (captured.has(canonicalUrl)) return;
      captured.add(canonicalUrl);
      const publishedAt = publicationDateOf(page.publish_date);
      snapshots.push(
        createSourceSnapshot(
          {
            runId,
            url,
            title: pageTitleOf(page, `results[${index}].title`, EXTRACT_SITE),
            retrievedAt,
            ...(publishedAt === undefined ? {} : { publishedAt }),
            provider: 'parallel',
            captureType: content.captureType,
            content: content.content,
          },
          EXTRACT_SITE,
        ),
      );
    });
    return snapshots;
  }

  /** The links of an extraction request. More links than the limit of the configuration state is an `invalid_input`. */
  function extractUrlsOf(request: ExtractRequest): readonly string[] {
    const urls = parseExtractRequest(request, EXTRACT_SITE);
    if (urls.length > limits.urlsPerExtract) {
      throw new ProviderError('invalid_input', {
        ...EXTRACT_SITE,
        detail: 'request.urls',
        message:
          `request.urls must have at most ${limits.urlsPerExtract} links for this provider, not ${urls.length}.`,
      });
    }
    return urls;
  }

  /**
   * Gives the full content of each link, or its excerpts when the provider has no full content. The request bounds
   * the content of each page. A link that gave no snapshot is in `unread` with its status.
   */
  async function extractWithStatus(request: ExtractRequest, context: CallContext): Promise<ExtractOutcome> {
    const urls = extractUrlsOf(request);
    // The reservation counts each link of the request, because the answer is not known before the call. The
    // documentation does not state whether a link that the provider could not read is billed. The `usage` of each
    // live answer of 2026-11-29 counted only the pages of the answer, so the estimate after the call counts those.
    const reservation: Readonly<ReservationAmounts> = {
      costMicroUsd: prices.extractPageMicroUsd * urls.length,
      requests: 1,
    };
    return caller(context, { ...EXTRACT_SITE, request, reservation, timeoutMs: timeouts.extractMs }, async (signal) => {
      const text = await post('extract', extractEndpoint, extractBodyOf(urls, limits.pageContentChars), signal);
      const answer = extractAnswerOf(jsonBodyOf(text, EXTRACT_SITE), EXTRACT_SITE);
      // The caller of the ledger checked the CallContext, so its run identifier is known here.
      const snapshots = snapshotsOf(answer, context.runId, isoTimeOf(now()), limits.pageContentChars);
      return {
        value: Object.freeze({ snapshots, unread: unreadLinksOf(answer, urls, snapshots) }),
        estimatedCostMicroUsd: prices.extractPageMicroUsd * answer.results.length,
      };
    });
  }

  const provider: ParallelSearchProvider = {
    provider: 'parallel',
    ledger,

    search: async (request, context): Promise<SearchResult[]> =>
      (await provider.searchWithCounts(request, context)).results,

    async searchWithCounts(request: SearchRequest, context: CallContext): Promise<SearchOutcome> {
      const { query, modeName, maxResults, reservation } = planOf(request);
      return caller(
        context,
        { ...SEARCH_SITE, model: modeName, request, reservation, timeoutMs: timeouts.searchMs },
        async (signal) => {
          const body = searchBodyOf(query, modeName, maxResults, limits.queryChars);
          const text = await post('search', searchEndpoint, body, signal);
          const answer = searchAnswerOf(jsonBodyOf(text, SEARCH_SITE), SEARCH_SITE);
          // The provider states no charge. The price list gives an estimate from the mode and from the results that
          // came. The `usage` of each live answer of 2026-11-29 counted the same results.
          return {
            value: searchResultsOf(answer, SEARCH_SITE),
            estimatedCostMicroUsd: searchChargeMicroUsd(prices, modeName, answer.results.length),
          };
        },
      );
    },

    /** Gives the snapshots of the extraction. `extractWithStatus` states also the status of each link that gave none. */
    extract: async (request, context): Promise<SourceSnapshot[]> => (await extractWithStatus(request, context)).snapshots,

    extractWithStatus,

    lastHeaders(): ParallelHeaders | undefined {
      return lastHeaders;
    },
  };
  return Object.freeze(provider);
}
