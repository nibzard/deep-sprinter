import { safeParseContract } from '../../service/validation/errors';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller } from '../call';
import { ProviderError, type ProviderCallSite } from '../errors';
import { ApiKeySchema, headerValuesOf, httpFailureCode, retryAfterMsOf, withoutSecret } from '../http';
import type { CallContext, SearchOutcome, SearchProvider, SearchRequest, SearchResult } from '../index';
import { parseSearchRequest } from '../requests';
import type { ReservationAmounts } from '../usage';
import {
  ExaConfigurationSchema,
  jsonBodyOf,
  searchAnswerOf,
  searchBodyOf,
  searchChargeMicroUsd,
  searchResultsOf,
  type ExaConfiguration,
} from './contract';
import { errorTextOf } from './http';

export { DOCUMENTED_EXA_CONFIGURATION, ExaConfigurationSchema, type ExaConfiguration, type ExaPrices } from './contract';

/**
 * The client that sends a request of the adapter. It has the signature of the client of the runtime. A test passes a
 * client that gives recorded answers.
 */
export type ExaTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

/**
 * The headers of an answer of the provider that the configuration names. `ProviderAnswer` has no member for them,
 * and the caller of the ledger returns only the value of an answer, so the adapter keeps them (spec.md §7.2).
 */
export interface ExaHeaders {
  readonly status: number;
  /** The headers that the configuration names in `headers.rateLimit` and that the answer had, by name in lower case. */
  readonly rateLimit: Readonly<Record<string, string>>;
  /** The headers that the configuration names in `headers.quota` and that the answer had, by name in lower case. */
  readonly quota: Readonly<Record<string, string>>;
  /** The delay that the header `retry-after` stated, in milliseconds. */
  readonly retryAfterMs?: number;
}

export interface ExaOptions {
  /**
   * The key of the account of the provider. The adapter sends it in the header `x-api-key` and states it nowhere
   * else.
   */
  readonly apiKey: string;
  readonly configuration: ExaConfiguration;
  /** The attempt ledger. Without it, the adapter has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /** The clock in UTC milliseconds. It sets the delay of an HTTP date in `retry-after`. Without it, the adapter reads the system clock. */
  readonly now?: () => number;
  /** The client that sends a request. Without it, the adapter uses the client of the runtime. */
  readonly fetch?: ExaTransport;
}

/**
 * The complementary retrieval adapter of Exa (spec.md §4.4). `search` gives the highlights of each page as excerpts.
 * The adapter has no `extract`: the full content of a known link stays on the adapter of Parallel.
 */
export interface ExaSearchProvider extends SearchProvider {
  /**
   * The search with the number of results of the answer that the adapter refused. `search` gives its `results` only.
   */
  searchWithCounts(request: SearchRequest, context: CallContext): Promise<SearchOutcome>;
  readonly provider: 'exa';
  readonly ledger: ProviderAttemptLedger;
  /**
   * The headers of the answer that the adapter read last. `undefined` before the first answer. A call that reached
   * no answer keeps the state of the last answer.
   */
  lastHeaders(): ExaHeaders | undefined;
}

const SEARCH_SITE = { provider: 'exa', operation: 'search' } as const satisfies ProviderCallSite;
const CONFIGURE_SITE = { provider: 'exa', operation: 'configure' } as const satisfies ProviderCallSite;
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
function unreachable(cause: unknown, key: string): ProviderError {
  return new ProviderError('provider_unavailable', {
    ...SEARCH_SITE,
    detail: 'connection',
    message: withoutSecret(`The adapter could not reach the provider: ${describe(cause)}`, key),
    cause,
  });
}

/** The error of an answer with a status that is not a success. The message states the key nowhere. */
function statusError(
  status: number,
  statusText: string,
  body: string,
  retryAfterMs: number | undefined,
  key: string,
): ProviderError {
  const stated = errorTextOf(body);
  const label = statusText === '' ? String(status) : `${status} ${statusText}`;
  return new ProviderError(httpFailureCode(status), {
    ...SEARCH_SITE,
    detail: 'response.status',
    message: withoutSecret(`The provider answered ${label}${stated === '' ? '.' : `: ${stated}`}`, key),
    // The class keeps the member with the value undefined when the answer stated no delay.
    retryAfterMs,
  });
}

/**
 * Makes the retrieval adapter of Exa. Each call goes through the attempt ledger: the ledger gets the attempt and its
 * reservation before the adapter sends the request, and the outcome, the usage and the charge after the call. The
 * adapter does not retry. The scheduler decides on a new attempt (spec.md §7.2).
 */
export function createExaSearchProvider(options: ExaOptions): ExaSearchProvider {
  const key = safeParseContract(ApiKeySchema, options.apiKey);
  if (!key.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.apiKey',
      message: `options.apiKey must be the key of the provider: ${key.error.message}.`,
      sent: false,
    });
  }
  const checked = safeParseContract(ExaConfigurationSchema, options.configuration);
  if (!checked.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.configuration',
      message: `The configuration of the Exa adapter is not valid: ${checked.error.message}`,
      sent: false,
      cause: checked.error,
    });
  }
  const { searchEndpoint, modes, prices, limits, timeouts, headers } = checked.data;
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });
  const transport: ExaTransport = options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
  const apiKey = key.data;
  // The OpenAPI document of the provider states the header `x-api-key` and a body of JSON.
  const requestHeaders = { [KEY_HEADER]: apiKey, 'content-type': 'application/json', accept: 'application/json' };
  let lastHeaders: ExaHeaders | undefined;

  /**
   * Keeps the headers of an answer, so that a caller can read the queue of the rate limit that the provider stated.
   * It gives the delay that the header `retry-after` stated.
   */
  function remember(status: number, stated: Headers): number | undefined {
    const retryAfterMs = retryAfterMsOf(stated.get('retry-after'), now());
    lastHeaders = Object.freeze({
      status,
      rateLimit: Object.freeze(headerValuesOf(stated, headers.rateLimit)),
      quota: Object.freeze(headerValuesOf(stated, headers.quota)),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
    return retryAfterMs;
  }

  /** Sends one request and gives the body of a successful answer. Each other outcome is a `ProviderError`. */
  async function post(body: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    let response: Response;
    try {
      response = await transport(searchEndpoint, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal,
      });
    } catch (cause) {
      throw unreachable(cause, apiKey);
    }
    const retryAfterMs = remember(response.status, response.headers);
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      // The status of an error answer is known. The call fails with that status also when the body did not arrive.
      if (response.ok) throw unreachable(cause, apiKey);
      text = '';
    }
    if (!response.ok) {
      throw statusError(response.status, response.statusText, text, retryAfterMs, apiKey);
    }
    return text;
  }

  /** The plan of one search: the query, the name of the type, the maximum and the reservation of the call. */
  function planOf(request: SearchRequest) {
    const parsed = parseSearchRequest(request, SEARCH_SITE);
    const typeName = parsed.mode === 'deep' ? modes.deep : modes.fast;
    // The service reduces a maximum above its own limit to that limit. The adapter sends that limit, so that its
    // reservation covers no more results than the service can return.
    const maxResults = parsed.maxResults === undefined ? undefined : Math.min(parsed.maxResults, limits.maxResults);
    // Without a maximum, the service gives its default. The price of a request includes that number of results.
    const resultsWanted = maxResults ?? prices.includedResults;
    const reservation: Readonly<ReservationAmounts> = {
      costMicroUsd: searchChargeMicroUsd(prices, typeName, resultsWanted),
      requests: 1,
    };
    return { query: parsed.query, typeName, maxResults, reservation, timeoutMs: parsed.mode === 'deep' ? timeouts.deepMs : timeouts.fastMs };
  }

  const provider: ExaSearchProvider = {
    provider: 'exa',
    ledger,

    search: async (request, context): Promise<SearchResult[]> =>
      (await provider.searchWithCounts(request, context)).results,

    async searchWithCounts(request: SearchRequest, context: CallContext): Promise<SearchOutcome> {
      const { query, typeName, maxResults, reservation, timeoutMs } = planOf(request);
      return caller(context, { ...SEARCH_SITE, model: typeName, request, reservation, timeoutMs }, async (signal) => {
        const text = await post(searchBodyOf(query, typeName, maxResults), signal);
        const answer = searchAnswerOf(jsonBodyOf(text, SEARCH_SITE), SEARCH_SITE);
        // The answer states `costDollars` as an estimate and not as an invoice record, and the adapter does not read
        // it. The price list gives an estimate from the type and from the results that came.
        return {
          value: searchResultsOf(answer, SEARCH_SITE),
          estimatedCostMicroUsd: searchChargeMicroUsd(prices, typeName, answer.results.length),
        };
      });
    },

    lastHeaders(): ExaHeaders | undefined {
      return lastHeaders;
    },
  };
  return Object.freeze(provider);
}
