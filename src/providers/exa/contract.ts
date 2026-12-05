import { z } from 'zod';
import { safeParseContract } from '../../service/validation/errors';
import { ruleIssue, ISODateTimeSchema, SourceUrlSchema, text } from '../../service/validation/primitives';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { SearchOutcome, SearchResult } from '../index';
import { PROVIDER_LIMITS } from '../requests';
import { BLANK, isSourceLink, pageTitleOf, snippetOfParts } from '../sources';

const MONEY = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const AT_LEAST_ONE = z.int().positive();
const NAME = text(64);

/** An endpoint of the provider: a link that the contract permits, without a query and without a fragment. */
const ENDPOINT = z.string().check((ctx) => {
  const link = safeParseContract(SourceUrlSchema, ctx.value);
  if (!link.success) {
    // The rule of a source link states its reason, for example `unsafe_uri_scheme` or `url_with_credentials`.
    for (const issue of link.error.issues) ctx.issues.push(ruleIssue(ctx.value, [], issue.reason, issue.message));
    return;
  }
  const url = new URL(ctx.value);
  if (url.search !== '' || url.hash !== '') {
    ctx.issues.push(ruleIssue(ctx.value, [], 'invalid_url', 'An endpoint must have no query and no fragment'));
  }
});

/**
 * The configuration of the Exa adapter: spec.md §4.4 asks that the mode names are configuration, and §7.2 and §12.2
 * that prices are deployment configuration. The limit is that of the port.
 */
export const ExaConfigurationSchema = z
  .strictObject({
    searchEndpoint: ENDPOINT,
    /**
     * For each mode of a `SearchRequest`, the name of the search type of the provider. A request without a mode
     * takes `fast`.
     */
    modes: z.strictObject({ fast: NAME, deep: NAME }),
    prices: z.strictObject({
      effectiveDate: z.iso.date(),
      /** For each search type of the provider, the price of one search request. */
      searchRequestMicroUsd: z.record(z.string(), MONEY),
      /** The results that the price of one search request includes. */
      includedResults: MONEY,
      additionalResultMicroUsd: MONEY,
    }),
    limits: z.strictObject({ maxResults: AT_LEAST_ONE.max(PROVIDER_LIMITS.maxResults) }),
    /** For each mode of a `SearchRequest`, the longest time in milliseconds that the adapter waits for an answer. */
    timeouts: z.strictObject({ fastMs: AT_LEAST_ONE, deepMs: AT_LEAST_ONE }),
    /** The names of the headers of an answer that state the rate limit and the quota. */
    headers: z.strictObject({ rateLimit: z.array(NAME), quota: z.array(NAME) }),
  })
  .check((ctx) => {
    const { modes, prices } = ctx.value;
    // The adapter states an estimate for each call, so each type that it can send must have a price.
    for (const [mode, name] of Object.entries(modes)) {
      if (prices.searchRequestMicroUsd[name] === undefined) {
        ctx.issues.push(
          ruleIssue(
            ctx.value,
            ['prices', 'searchRequestMicroUsd'],
            'inconsistent_fields',
            `The price list must state the price of the type "${name}" of modes.${mode}`,
          ),
        );
      }
    }
  });

export type ExaConfiguration = z.output<typeof ExaConfigurationSchema>;
export type ExaPrices = ExaConfiguration['prices'];

/**
 * The configuration that the public documentation of Exa stated on 2026-11-29: the endpoint and the request fields
 * of the Search API, the search types, the prices and the limits of the rate. No call to the live API confirmed these
 * values. The validation of the contract is the work of T038.
 */
export const DOCUMENTED_EXA_CONFIGURATION: ExaConfiguration = deepFreeze({
  searchEndpoint: 'https://api.exa.ai/search',
  // `auto` is the documented balance of quality and speed. `deep` is the research mode of the Search API, which the
  // documentation states for research workflows.
  modes: { fast: 'auto', deep: 'deep' },
  prices: {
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
  },
  // The documentation states at most 100 results in one search and no pagination. The port permits 50.
  limits: { maxResults: 50 },
  // The documentation states about one second for `auto` and 4 to 15 seconds for `deep`. The limits keep a margin.
  timeouts: { fastMs: 15_000, deepMs: 30_000 },
  // The documentation states no header of a quota. It states two headers of the queue of the rate limit on each
  // answer that succeeds. A configuration can name a header that the provider starts to send.
  headers: { rateLimit: ['x-exa-queued', 'x-exa-queue-ms'], quota: [] },
});

function deepFreeze<T>(value: T): T {
  for (const member of Object.values(value as object)) {
    if (typeof member === 'object' && member !== null) deepFreeze(member);
  }
  return Object.freeze(value);
}

// The OpenAPI document of the provider states no member of a result as required, and it permits no member of an
// answer that it does not name. No call to the live API confirmed that shape. So the schema of an answer drops a
// member that it does not know, because a new member must not fail each call, and it refuses a known member of
// another type. It names only the members that the adapter reads.
const RESULT = {
  url: z.string().optional(),
  title: z.string().nullable().optional(),
  /** "An estimate of the creation date", as an ISO 8601 date-time in UTC. */
  publishedDate: z.string().nullable().optional(),
  /** The snippets of the page that the model of the provider identifies as the most relevant. */
  highlights: z.array(z.string()).nullable().optional(),
};

export const ExaSearchAnswerSchema = z.object({ results: z.array(z.object(RESULT)) });
export type ExaSearchAnswer = z.output<typeof ExaSearchAnswerSchema>;
export type ExaSearchResult = ExaSearchAnswer['results'][number];

function invalidResponse(site: ProviderCallSite, detail: string, message: string, cause?: unknown): ProviderError {
  return new ProviderError('invalid_response', { ...site, detail, message, cause });
}

/** The body of a successful answer of a search, checked against the form that the documentation states. */
export function searchAnswerOf(body: unknown, site: ProviderCallSite): ExaSearchAnswer {
  const parsed = safeParseContract(ExaSearchAnswerSchema, body);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  throw invalidResponse(
    site,
    first === undefined ? 'body' : first.path || 'body',
    `The answer of the provider does not have the form of its contract: ${parsed.error.message}`,
    parsed.error,
  );
}

/**
 * The date of publication of the provider, when its value is a date-time that the contract permits. `undefined` when
 * the provider states none, or a value of another form: the day is then not known.
 */
export function publishedDateOf(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  return safeParseContract(ISODateTimeSchema, value).success ? value : undefined;
}

/**
 * The results of a search answer as the port gives them, in the order of the provider. Three results give no result:
 * one without a link, or with a link that cannot be a source, because the caller must get no such link: the contract
 * refuses it, or its host is not on the public Internet (spec.md §11); and one without highlight text, because the
 * adapter is for excerpts (spec.md §4.4). The other results of the answer stay. `refused` has the number of the
 * results that give no result. The provider billed the request, and it gives the same links again for the same
 * query, so a failure of the whole call would only lose the answer.
 */
export function searchResultsOf(answer: ExaSearchAnswer, site: ProviderCallSite): SearchOutcome {
  const results: SearchResult[] = [];
  for (const [index, result] of answer.results.entries()) {
    const url = result.url;
    if (url === undefined || !isSourceLink(url)) continue;
    const snippet = snippetOfParts(result.highlights ?? []);
    if (BLANK.test(snippet)) continue;
    const publishedAt = publishedDateOf(result.publishedDate);
    results.push({
      url,
      title: pageTitleOf({ url, title: result.title }, `results[${index}].title`, site),
      snippet,
      ...(publishedAt === undefined ? {} : { publishedAt }),
    });
  }
  return { results, refused: answer.results.length - results.length };
}

/**
 * The body of a search request. The adapter asks for the highlights of each page, which are the excerpts that the
 * provider selects. Without `numResults`, the provider gives ten results, and the price of a request includes them.
 */
export function searchBodyOf(query: string, typeName: string, maxResults: number | undefined): Record<string, unknown> {
  return {
    query,
    type: typeName,
    ...(maxResults === undefined ? {} : { numResults: maxResults }),
    contents: { highlights: true },
  };
}

/**
 * The price of one search request that gave `results` results: the price of its type, and the price of the results
 * above the included results.
 */
export function searchChargeMicroUsd(prices: ExaPrices, typeName: string, results: number): number {
  // The configuration check states that each type name of the configuration has a price.
  return (
    prices.searchRequestMicroUsd[typeName] +
    prices.additionalResultMicroUsd * Math.max(0, results - prices.includedResults)
  );
}

/** The body of an answer as JSON. An answer that is not JSON is not usable. */
export function jsonBodyOf(body: string, site: ProviderCallSite): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (cause) {
    throw invalidResponse(site, 'body', 'The answer of the provider is not JSON.', cause);
  }
}
