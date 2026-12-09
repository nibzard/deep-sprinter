import { z } from 'zod';
import { safeParseContract } from '../../service/validation/errors';
import { ruleIssue, text } from '../../service/validation/primitives';
import { ProviderError, type ProviderCallSite, type ProviderErrorCode } from '../errors';
import type { SearchResult } from '../index';
import { PROVIDER_LIMITS } from '../requests';
import { BLANK, canonicalizeUrl, contentHashOf, isSourceUrl, type SourceProvider } from '../sources';

/**
 * Why a caller asks for retrieval (spec.md §4.4). The purpose selects the provider: `broad` is a query on the topic,
 * `semantic` is a query that needs an understanding of its meaning, `niche` is a difficult query or a query on a
 * subject that few pages cover, and `independent` is a search for sources that do not depend on the sources of the
 * other queries.
 */
export const RETRIEVAL_PURPOSES = ['broad', 'semantic', 'niche', 'independent'] as const;
export type RetrievalPurpose = (typeof RETRIEVAL_PURPOSES)[number];

/** The role of a provider under the policy. The two roles have two different providers. */
export type RetrievalRole = 'default' | 'complementary';

/**
 * How a call of the policy started. `first`: the call of the purpose. `retry`: a new call to the provider that failed.
 * `switch`: a call to the other provider after a failure. `hedge`: a call to the other provider while the first call
 * of a critical gap had not answered.
 */
export const RETRIEVAL_ATTEMPT_KINDS = ['first', 'retry', 'switch', 'hedge'] as const;
export type RetrievalAttemptKind = (typeof RETRIEVAL_ATTEMPT_KINDS)[number];

const AT_LEAST_ONE = z.int().positive();
const ROLE = z.enum(['default', 'complementary']);

/**
 * The configuration of the retrieval policy. spec.md §4.4 asks that the choice of the provider is configuration.
 */
export const RetrievalConfigurationSchema = z.strictObject({
  /** For each purpose, the provider that serves it. */
  purposes: z.strictObject({ broad: ROLE, semantic: ROLE, niche: ROLE, independent: ROLE }),
  limits: z.strictObject({
    /** The most calls that one retrieval makes. A call that failed counts, and a call that hedges another counts. */
    attempts: z.int().min(1).max(2),
    /** A new call starts only when this time remains before the deadline of the retrieval. */
    minAttemptMs: AT_LEAST_ONE,
    /** A delay that the provider states and that is above this value gets no new call to the same provider. */
    maxRetryDelayMs: AT_LEAST_ONE,
    /** The delay before a new call to the same provider when the provider stated no delay that fits the time. */
    backoffMs: z.int().nonnegative(),
    /** The jitter of a delay is from 0 to this number of milliseconds. */
    jitterMs: z.int().nonnegative(),
    /** The first call of a critical gap that has not answered after this delay starts a call to the other provider. */
    hedgeDelayMs: AT_LEAST_ONE,
  }),
});

export type RetrievalConfiguration = z.output<typeof RetrievalConfigurationSchema>;

/**
 * The configuration that spec.md §4.4 states, with limits that keep a margin on the latency that the documentation of
 * the two providers states and that the live validation of Parallel measured on 2026-11-29 (T021). The validation of
 * these limits on the live providers is the work of T038.
 */
export const DOCUMENTED_RETRIEVAL_CONFIGURATION: RetrievalConfiguration = deepFreeze({
  // Parallel is the default for a broad search. Exa is complementary for semantic discovery, for difficult or niche
  // queries and for independent source discovery.
  purposes: { broad: 'default', semantic: 'complementary', niche: 'complementary', independent: 'complementary' },
  limits: {
    // One call, and at most one call more: a new attempt after a failure, or a call that hedges a critical gap.
    attempts: 2,
    // A fast search took 595 ms at the median on Parallel (live) and takes about one second on Exa (documentation).
    minAttemptMs: 2_000,
    maxRetryDelayMs: 5_000,
    backoffMs: 500,
    jitterMs: 500,
    // The median of a fast search is below one second on each provider. A call that takes longer is in the tail.
    hedgeDelayMs: 2_000,
  },
});

/**
 * The documented configuration for a policy that has the default provider only (spec.md §4.4: "Use the existing
 * search interface with a local corpus or fixtures for a fully offline run"). Each purpose goes to that provider.
 * The limits are those of the documented configuration.
 */
export const ONE_PROVIDER_RETRIEVAL_CONFIGURATION: RetrievalConfiguration = deepFreeze({
  purposes: { broad: 'default', semantic: 'default', niche: 'default', independent: 'default' },
  limits: { ...DOCUMENTED_RETRIEVAL_CONFIGURATION.limits },
});

function deepFreeze<T>(value: T): T {
  for (const member of Object.values(value as object)) {
    if (typeof member === 'object' && member !== null) deepFreeze(member);
  }
  return Object.freeze(value);
}

export interface RetrievalRequest {
  readonly query: string;
  /** The purpose of the query. `broad` when the request states none. */
  readonly purpose?: RetrievalPurpose;
  readonly maxResults?: number;
  /**
   * The mode of the search. `fast` when the request states none. spec.md §4.4: a deeper mode serves only a material
   * unresolved gap, so `deep` needs `gap`.
   */
  readonly mode?: 'fast' | 'deep';
  /** The material gap in the evidence that a search in the mode `deep` closes. */
  readonly gap?: string;
  /**
   * `true` for a gap that stops the research when it stays open. spec.md §4.4: hedge the latency of the tail of a
   * critical gap. The request then can go to both providers, and the first answer wins.
   */
  readonly critical?: boolean;
}

const RetrievalRequestSchema = z
  .strictObject({
    query: text(PROVIDER_LIMITS.queryChars),
    purpose: z.enum(RETRIEVAL_PURPOSES).optional(),
    maxResults: z.int().min(1).max(PROVIDER_LIMITS.maxResults).optional(),
    mode: z.enum(['fast', 'deep']).optional(),
    gap: text(PROVIDER_LIMITS.objectiveChars).optional(),
    critical: z.boolean().optional(),
  })
  .check((ctx) => {
    if (ctx.value.mode === 'deep' && ctx.value.gap === undefined) {
      ctx.issues.push(
        ruleIssue(
          ctx.value,
          ['gap'],
          'inconsistent_fields',
          'A search in the mode "deep" needs the material gap that it closes (spec.md §4.4)',
        ),
      );
    }
  });

export type ParsedRetrievalRequest = z.output<typeof RetrievalRequestSchema>;

const SITE: ProviderCallSite = { provider: 'retrieval', operation: 'search' };

/** Checks a `RetrievalRequest`. A problem is an `invalid_input` error that names the member. */
export function parseRetrievalRequest(request: unknown): ParsedRetrievalRequest {
  const parsed = safeParseContract(RetrievalRequestSchema, request);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  const path = first === undefined ? '' : first.path;
  throw new ProviderError('invalid_input', {
    ...SITE,
    detail: path === '' ? 'request' : `request.${path}`,
    message: `The retrieval request is not valid: ${parsed.error.message}`,
  });
}

// A run of whitespace or control characters, in the form in which the text compares with another text.
const RUNS_OF_BLANK = /[\s\p{Cc}]+/gu;

/**
 * The text in the form in which two texts that differ only in the composed form of their characters or in their
 * whitespace are equal. The compatibility form is not used: it changes characters such as `½` and `℃`, and a query
 * can lose its meaning. Format characters stay, because scripts such as Persian use them in a word.
 */
function flatText(value: string): string {
  return value.normalize('NFC').replace(RUNS_OF_BLANK, ' ').trim();
}

/**
 * The query in its normalized form: the composed Unicode form (NFC), one space for each run of whitespace, and no
 * space at an end. The case stays, because two queries that differ only in their case can have another meaning.
 */
export function normalizeQuery(query: string): string {
  return flatText(query);
}

/** The queries without a repetition, in their order. Each repetition states the first of its form (spec.md §4.4). */
export function uniqueQueries(queries: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const query of queries) {
    const normalized = normalizeQuery(query);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(query);
  }
  return unique;
}

/** A result of retrieval after spec.md §4.4. The snippet, the link and the date of publication are those that the provider stated. */
export interface RetrievedResult extends SearchResult {
  readonly provider: SourceProvider;
  /** When the adapter retrieved the result, as an ISO 8601 date-time. */
  readonly retrievedAt: string;
  /** The position of the result in the answer of its provider, from 0. */
  readonly rank: number;
  /** The link that identifies the document: the parsed form of `url`, without an empty fragment. */
  readonly canonicalUrl: string;
  /** The SHA-256 digest of the snippet. */
  readonly contentHash: string;
  /**
   * A result of a search is a snippet of a page. It is not a passage of a source that a reader inspected. The
   * capture of a full page by an extraction has the other type (spec.md §4.4).
   */
  readonly captureType: 'search_excerpt';
  /** `true` when another link has the same snippet: a repetition, which ranks after the other results. */
  readonly repeated: boolean;
}

/** The results of one answer of a provider. */
export interface RetrievedGroup {
  readonly provider: SourceProvider;
  /** When the adapter retrieved the results, as an ISO 8601 date-time. */
  readonly retrievedAt: string;
  readonly results: readonly SearchResult[];
}

/**
 * The results of one answer as `RetrievedResult`, in the order of the provider. A result that gives no source leaves
 * the list: one with a link that the contract refuses, because the caller must get no such link, one with a link
 * that matches a pattern of `refusedLinks`, and one with a snippet without visible text. `refused` counts them.
 */
export function retrievedResultsOf(
  group: RetrievedGroup,
  refusedLinks: readonly RegExp[] = [],
): { readonly results: RetrievedResult[]; readonly refused: number } {
  const results: RetrievedResult[] = [];
  let refused = 0;
  for (const [rank, result] of group.results.entries()) {
    if (!isSourceUrl(result.url) || BLANK.test(result.snippet) || refusedLinks.some((pattern) => pattern.test(result.url))) {
      refused += 1;
      continue;
    }
    results.push(
      Object.freeze({
        url: result.url,
        title: result.title,
        snippet: result.snippet,
        ...(result.publishedAt === undefined ? {} : { publishedAt: result.publishedAt }),
        ...(result.independenceGroup === undefined ? {} : { independenceGroup: result.independenceGroup }),
        provider: group.provider,
        retrievedAt: group.retrievedAt,
        rank,
        canonicalUrl: canonicalizeUrl(result.url),
        contentHash: contentHashOf(result.snippet),
        captureType: 'search_excerpt',
        repeated: false,
      }),
    );
  }
  return { results, refused };
}

export interface MergedResults {
  readonly results: readonly RetrievedResult[];
  /** The results that repeat a source of a result before them. */
  readonly duplicates: number;
}

const sourceKeyOf = (result: { readonly canonicalUrl: string; readonly contentHash: string }): string =>
  `${result.canonicalUrl}\n${result.contentHash}`;

/**
 * The results of several answers as one list (spec.md §4.4):
 * - A result repeats a source when the canonical link and the content hash are those of a result before it. It
 *   leaves the list. Two links are two sources when their canonical links differ. The canonical link keeps the path,
 *   the query and a fragment with content, so two versions, two date ranges or two editions of a document are two
 *   sources also when their links differ only there.
 * - A repetition ranks last: a result whose snippet is at another link comes after the other results. The other
 *   results keep the order of their provider.
 */
export function mergeResults(lists: readonly (readonly RetrievedResult[])[]): MergedResults {
  const seen = new Set<string>();
  const kept: RetrievedResult[] = [];
  let duplicates = 0;
  for (const list of lists) {
    for (const result of list) {
      const key = sourceKeyOf(result);
      if (seen.has(key)) {
        duplicates += 1;
        continue;
      }
      seen.add(key);
      kept.push(result);
    }
  }
  // The canonical links at which each snippet is.
  const links = new Map<string, Set<string>>();
  for (const result of kept) {
    const snippet = flatText(result.snippet);
    const at = links.get(snippet) ?? new Set<string>();
    at.add(result.canonicalUrl);
    links.set(snippet, at);
  }
  const isRepetition = (result: RetrievedResult): boolean => (links.get(flatText(result.snippet))?.size ?? 0) > 1;
  const fresh = kept.filter((result) => !isRepetition(result));
  const repeated = kept.filter(isRepetition).map((result) => (result.repeated ? result : Object.freeze({ ...result, repeated: true })));
  return Object.freeze({ results: Object.freeze([...fresh, ...repeated]), duplicates });
}

/** One call of the policy to a provider. */
export interface RetrievalAttempt {
  readonly provider: SourceProvider;
  readonly kind: RetrievalAttemptKind;
  /** `succeeded`, `cancelled` by the policy, or the code of the error of the call. */
  readonly outcome: 'succeeded' | 'cancelled' | ProviderErrorCode;
  /** The time from the start of the call to its end, in milliseconds. */
  readonly durationMs: number;
  /** The number of results of a call that succeeded. */
  readonly results?: number;
  /** The time that the policy waited before a call of the kind `retry`. */
  readonly waitedMs?: number;
}

export interface RetrievalOutcome {
  /** The results of the answer that won, after `mergeResults`. */
  readonly results: readonly RetrievedResult[];
  /**
   * The results of the search that gave no source: a link that is not a source, a link that the deployment refuses,
   * or a snippet without visible text. It has the count of the adapter of the call that won and the count of the
   * results that the adapter returned and that `retrievedResultsOf` refuses. The two have no common result. A call
   * that failed gives no count, and a hedge that was still in flight gives none, because its results are dropped.
   */
  readonly refused: number;
  /** The results that repeat a source in the answer that won. */
  readonly duplicates: number;
  /** The calls that the policy made, in the order in which they ended. */
  readonly attempts: readonly RetrievalAttempt[];
  /** The time from the start of the retrieval to its answer, in milliseconds. */
  readonly durationMs: number;
  /** `budget`: the budget admitted no call, so the retrieval made none and found nothing. */
  readonly refusedBy?: 'budget';
}
