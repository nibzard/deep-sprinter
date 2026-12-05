import { z } from 'zod';
import { safeParseContract } from '../../service/validation/errors';
import { STORE_LIMITS } from '../../service/validation/limits';
import { ruleIssue, SourceUrlSchema, text } from '../../service/validation/primitives';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { SearchOutcome, SearchResult, UnreadLink } from '../index';
import { PROVIDER_LIMITS } from '../requests';
import { BLANK, canonicalizeUrl, isSourceLink, pageTitleOf, snippetOfParts, startOf } from '../sources';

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
 * The configuration of the Parallel adapter: spec.md §4.4 asks that the mode names are configuration, and §7.2 and
 * §12.2 that prices are deployment configuration. The limits are those of the service, and each is at most the
 * limit of the port.
 */
export const ParallelConfigurationSchema = z
  .strictObject({
    searchEndpoint: ENDPOINT,
    extractEndpoint: ENDPOINT,
    /**
     * For each mode of a `SearchRequest`, the name of the mode of the provider. A request without a mode takes
     * `fast`.
     */
    modes: z.strictObject({ fast: NAME, deep: NAME }),
    prices: z.strictObject({
      effectiveDate: z.iso.date(),
      /** For each mode name of the provider, the price of one search request. */
      searchRequestMicroUsd: z.record(z.string(), MONEY),
      /** The results that the price of one search request includes. */
      includedResults: MONEY,
      additionalResultMicroUsd: MONEY,
      extractPageMicroUsd: MONEY,
    }),
    limits: z.strictObject({
      /**
       * The code points of a query that the adapter sends. The service uses only the first 200 code points of a query
       * and ignores the rest, so the adapter sends no more than the configuration states.
       */
      queryChars: AT_LEAST_ONE.max(PROVIDER_LIMITS.queryChars),
      maxResults: AT_LEAST_ONE.max(PROVIDER_LIMITS.maxResults),
      urlsPerExtract: AT_LEAST_ONE.max(PROVIDER_LIMITS.urlsPerExtract),
      /**
       * The code points of the content of a page that the adapter gives at most in an extraction. The request asks
       * the provider for that bound on the full content. A code point needs at most four bytes, so the bound keeps
       * each page below the limit of the store.
       */
      pageContentChars: AT_LEAST_ONE.max(Math.floor(STORE_LIMITS.sourceContentBytes / 4)),
    }),
    timeouts: z.strictObject({ searchMs: AT_LEAST_ONE, extractMs: AT_LEAST_ONE }),
    /** The names of the headers of an answer that state the rate limit and the quota. */
    headers: z.strictObject({ rateLimit: z.array(NAME), quota: z.array(NAME) }),
  })
  .check((ctx) => {
    const { modes, prices } = ctx.value;
    // The adapter states an estimate for each call, so each mode that it can send must have a price.
    for (const [mode, name] of Object.entries(modes)) {
      if (prices.searchRequestMicroUsd[name] === undefined) {
        ctx.issues.push(
          ruleIssue(
            ctx.value,
            ['prices', 'searchRequestMicroUsd'],
            'inconsistent_fields',
            `The price list must state the price of the mode "${name}" of modes.${mode}`,
          ),
        );
      }
    }
  });

export type ParallelConfiguration = z.output<typeof ParallelConfigurationSchema>;
export type ParallelPrices = ParallelConfiguration['prices'];

/**
 * The configuration that the public documentation of Parallel stated on 2026-11-29, with the values that calls to the
 * live API confirmed on that day (task T021): the endpoints and the request fields of the v1 API, the modes, the
 * limits and the time limits. The prices are those of the page of pricing. The worker cannot read the price on the
 * account, so no call confirmed that price.
 */
export const DOCUMENTED_PARALLEL_CONFIGURATION: ParallelConfiguration = deepFreeze({
  searchEndpoint: 'https://api.parallel.ai/v1/search',
  extractEndpoint: 'https://api.parallel.ai/v1/extract',
  modes: { fast: 'fast', deep: 'advanced' },
  prices: {
    effectiveDate: '2026-11-29',
    searchRequestMicroUsd: { turbo: 1_000, fast: 1_000, basic: 5_000, advanced: 5_000 },
    includedResults: 10,
    additionalResultMicroUsd: 1_000,
    extractPageMicroUsd: 1_000,
  },
  // The live API used the first 200 code points of a query and cut the rest with a warning. It returned at most 20
  // results in a search. The documentation states at most 20 links in an extraction. For the full content of a page,
  // it gives `{"max_chars_per_result": 50000}` as the form of the bound. The live API cut three pages at exactly
  // 2,000 code points when a request of 2026-11-29 stated that other value (T021). A page of 50,000 code points has
  // at most 200,000 bytes, and the store keeps 1,048,576.
  limits: { queryChars: 200, maxResults: 20, urlsPerExtract: 20, pageContentChars: 50_000 },
  // The slowest answers of the live API took 3.8 seconds for a search and 6.6 seconds for an extraction. The
  // documentation states a timeout of typically 15 to 60 seconds for a live fetch of a page. So the limit of an
  // extraction leaves little room for a live fetch of a slow page.
  timeouts: { searchMs: 15_000, extractMs: 60_000 },
  // The live API stated no rate limit and no quota in a header: none of its 872 answers of 2026-11-29 had one, the
  // eight answers with 429 included. A configuration can name a header that the provider starts to send.
  headers: { rateLimit: [], quota: [] },
});

function deepFreeze<T>(value: T): T {
  for (const member of Object.values(value as object)) {
    if (typeof member === 'object' && member !== null) deepFreeze(member);
  }
  return Object.freeze(value);
}

// The contract of the provider refuses a member that it does not name in a request, and it can add a member to an
// answer. So the schema of an answer drops a member that it does not know, and it refuses a known member of another
// type. It names only the members that the adapter reads.
const PAGE = {
  url: z.string(),
  title: z.string().nullable().optional(),
  /** The estimated day of publication as `YYYY-MM-DD`. */
  publish_date: z.string().nullable().optional(),
  excerpts: z.array(z.string()),
};

const ParallelExtractPageSchema = z.object({ ...PAGE, full_content: z.string().nullable().optional() });

// An entry of `errors` of an extraction answer: a link of the request that the provider could not read.
const ParallelExtractErrorSchema = z.object({
  url: z.string(),
  /** The kind of the failure, for example `http_error`, `connect_error` or `fetch_error`. */
  error_type: z.string().nullable().optional(),
  /** The status of the page, when the failure states one. */
  http_status_code: z.int().nullable().optional(),
});

export const ParallelSearchAnswerSchema = z.object({ results: z.array(z.object(PAGE)) });
export const ParallelExtractAnswerSchema = z.object({
  results: z.array(ParallelExtractPageSchema),
  errors: z.array(ParallelExtractErrorSchema).optional(),
});
export type ParallelSearchAnswer = z.output<typeof ParallelSearchAnswerSchema>;
export type ParallelSearchPage = ParallelSearchAnswer['results'][number];
export type ParallelExtractPage = z.output<typeof ParallelExtractPageSchema>;
export type ParallelExtractAnswer = z.output<typeof ParallelExtractAnswerSchema>;

function invalidResponse(site: ProviderCallSite, detail: string, message: string, cause?: unknown): ProviderError {
  return new ProviderError('invalid_response', { ...site, detail, message, cause });
}

function parseAnswer<T>(schema: z.ZodType<T>, body: unknown, site: ProviderCallSite): T {
  const parsed = safeParseContract(schema, body);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  throw invalidResponse(
    site,
    first === undefined ? 'body' : first.path || 'body',
    `The answer of the provider does not have the form of its contract: ${parsed.error.message}`,
    parsed.error,
  );
}

/** The body of a successful answer of a search, checked against the form that the documentation states. */
export function searchAnswerOf(body: unknown, site: ProviderCallSite): ParallelSearchAnswer {
  return parseAnswer(ParallelSearchAnswerSchema, body, site);
}

/** The body of a successful answer of an extraction, checked against the form that the documentation states. */
export function extractAnswerOf(body: unknown, site: ProviderCallSite): ParallelExtractAnswer {
  return parseAnswer(ParallelExtractAnswerSchema, body, site);
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The day of publication of the provider as the first instant of that day in UTC. `undefined` when the provider
 * states no day, or a value that is not a day in the form `YYYY-MM-DD`: the contract needs a date-time, so a value
 * of another form means that the day is not known.
 */
export function publicationDateOf(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const match = DAY.exec(value);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  // A day that does not exist, such as 2026-02-30, moves to another month or to another year.
  const exists = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1;
  return exists ? date.toISOString() : undefined;
}

/**
 * The results of a search answer as the port gives them, in the order of the provider. Two pages give no result:
 * one without excerpt text, because the adapter is for excerpts (spec.md §4.4), and one with a link that cannot be
 * a source, because the caller must get no such link: the contract refuses it, or its host is not on the public
 * Internet (spec.md §11). The other results of the answer stay. `refused` has the number of the pages that give no
 * result. The provider billed the request, and it gives the same links again for the same query, so a failure of
 * the whole call would only lose the answer.
 */
export function searchResultsOf(answer: ParallelSearchAnswer, site: ProviderCallSite): SearchOutcome {
  const results: SearchResult[] = [];
  for (const [index, page] of answer.results.entries()) {
    if (!isSourceLink(page.url)) continue;
    const snippet = snippetOfParts(page.excerpts);
    if (BLANK.test(snippet)) continue;
    const publishedAt = publicationDateOf(page.publish_date);
    results.push({
      url: page.url,
      title: pageTitleOf(page, `results[${index}].title`, site),
      snippet,
      ...(publishedAt === undefined ? {} : { publishedAt }),
    });
  }
  return { results, refused: answer.results.length - results.length };
}

export interface PageContent {
  readonly captureType: 'full_content' | 'search_excerpt';
  readonly content: string;
}

// The markup of an image in an extraction answer of Parallel. The full content of a link of an image is a description
// that the model of the provider wrote, between `<img>` and `</img>` (the live API on 2026-11-29:
// `tests/fixtures/parallel/extract-success.json`). The pattern removes that pair, a tag `<img ...>` with no end, and a
// closing tag with no start. The body of a pair stops at the next `<img`.
const IMAGE_MARKUP = /<\/img\s*>|<img(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>(?:(?:(?!<img(?=[\s/>])).)*?<\/img\s*>)?/gis;

/**
 * The content of one page of an extraction answer: its full content, or its excerpts when it has no full content. Each
 * has at most `pageContentChars` code points: the request asks the provider for that bound, and the adapter cuts a
 * page that the provider states above it. The content has no markup of an image.
 *
 * `undefined` when the page has no source text, and a snapshot of another source must then close the gap (spec.md
 * §4.4). A link of an image gives a page whose full content is only a description of the image. That page gives no
 * snapshot of any type, and `unreadLinksOf` states `no_text` for it.
 */
export function pageContentOf(page: ParallelExtractPage, pageContentChars: number): PageContent | undefined {
  const full = page.full_content ?? '';
  const text = full.replace(IMAGE_MARKUP, '');
  if (!BLANK.test(text)) {
    return { captureType: 'full_content', content: startOf(text, pageContentChars) };
  }
  if (text !== full) return undefined;
  const snippet = snippetOfParts(page.excerpts.map((excerpt) => excerpt.replace(IMAGE_MARKUP, '')));
  return BLANK.test(snippet) ? undefined : { captureType: 'search_excerpt', content: startOf(snippet, pageContentChars) };
}

/**
 * The body of a search request. The provider requires `search_queries`. A request with only `objective` fails.
 * `max_results` is a member of `advanced_settings`. The request states at most `queryChars` code points of the query:
 * the service ignores the rest.
 */
export function searchBodyOf(
  query: string,
  modeName: string,
  maxResults: number | undefined,
  queryChars: number,
): Record<string, unknown> {
  return {
    search_queries: [startOf(query, queryChars)],
    mode: modeName,
    // Without a maximum, the provider gives its own default. That default is within the included results of the price.
    ...(maxResults === undefined ? {} : { advanced_settings: { max_results: maxResults } }),
  };
}

/**
 * The body of an extraction request. Full content is off by default, so the request asks for it, with the bound
 * `max_chars_per_result` on the content of each page.
 */
export function extractBodyOf(urls: readonly string[], pageContentChars: number): Record<string, unknown> {
  return { urls: [...urls], advanced_settings: { full_content: { max_chars_per_result: pageContentChars } } };
}

/**
 * The price of one search request that gave `results` results: the price of its mode, and the price of the results
 * above the included results.
 */
export function searchChargeMicroUsd(prices: ParallelPrices, modeName: string, results: number): number {
  // The configuration check states that each mode name of the configuration has a price.
  return (
    prices.searchRequestMicroUsd[modeName] +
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

/**
 * The typed status of each link of an extraction request that gave no snapshot (spec.md §4.4). The snapshots are
 * those of the same answer. Each link of the request is the link of a snapshot or is in the result, once. A page
 * without source text has `no_text`, also a page whose full content is only a description of an image.
 */
export function unreadLinksOf(
  answer: ParallelExtractAnswer,
  urls: readonly string[],
  snapshots: readonly { readonly url: string; readonly canonicalUrl: string }[],
): readonly UnreadLink[] {
  const read = new Set(snapshots.map((snapshot) => snapshot.url));
  const captured = new Set(snapshots.map((snapshot) => snapshot.canonicalUrl));
  const errors = new Map((answer.errors ?? []).map((error) => [error.url, error]));
  const pages = new Set(answer.results.map((page) => page.url));
  const unread: UnreadLink[] = [];
  for (const url of urls) {
    if (read.has(url)) continue;
    const error = errors.get(url);
    if (error !== undefined) {
      unread.push(
        Object.freeze({
          url,
          status: 'provider_error',
          ...(error.error_type === null || error.error_type === undefined ? {} : { errorType: error.error_type }),
          ...(error.http_status_code === null || error.http_status_code === undefined
            ? {}
            : { httpStatus: error.http_status_code }),
        }),
      );
      continue;
    }
    // The provider read a page for an earlier link whose canonical link is that of this link.
    if (captured.has(canonicalizeUrl(url))) {
      unread.push(Object.freeze({ url, status: 'repeated_link' }));
      continue;
    }
    // The request admitted the link, and the answer states its page. Only a page without source text gives no
    // snapshot then.
    unread.push(Object.freeze({ url, status: pages.has(url) ? 'no_text' : 'missing' }));
  }
  return Object.freeze(unread);
}
