import { z } from 'zod';
import type { SourceSnapshot } from '../../research/evidence/index';
import { safeParseContract } from '../../service/validation/errors';
import { CONTRACT_LIMITS } from '../../service/validation/limits';
import { ISODateTimeSchema, SourceUrlSchema, text } from '../../service/validation/primitives';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller } from '../call';
import { createCallContext } from '../call-context';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { CallContext, ExtractRequest, SearchProvider, SearchResult } from '../index';
import { PROVIDER_LIMITS, parseExtractRequest, parseSearchRequest } from '../requests';
import { canonicalizeUrl, createSourceSnapshot, isoTimeOf } from '../sources';
import { snippetOf, termsOf } from '../text';
import type { ReservationAmounts } from '../usage';

/**
 * The shape of a document of a local corpus. The adapter reads the corpus from memory and makes no network call.
 * spec.md §5.4: "Use the existing search interface with a local corpus or fixtures for a fully offline run."
 */
export const CorpusDocumentSchema = z.strictObject({
  /** An absolute http or https link without credentials, as for each source of the contract. */
  url: SourceUrlSchema,
  title: text(CONTRACT_LIMITS.sourceTitleChars),
  publishedAt: ISODateTimeSchema.optional(),
  /** Documents with the same group depend on one origin. They are not independent corroboration. */
  independenceGroup: text(CONTRACT_LIMITS.independenceGroupChars).optional(),
  content: text(PROVIDER_LIMITS.documentChars),
});
export type CorpusDocumentInput = z.output<typeof CorpusDocumentSchema>;

export interface LocalCorpusOptions {
  /** The documents of the corpus. The adapter checks each document when it starts. */
  readonly documents: readonly unknown[];
  /** The attempt ledger. Without it, the corpus has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /**
   * The clock in UTC milliseconds. It sets the retrieval time of each snapshot and the time of each ledger record.
   * Without it, the adapter reads the system clock.
   */
  readonly now?: () => number;
  /** The number of results of a search that gives no maximum. Default: 5. */
  readonly defaultMaxResults?: number;
}

/** The retrieval adapter of a local corpus. Its `extract` is always there, because the corpus has the content of each document. */
export interface LocalCorpusSearchProvider extends SearchProvider {
  readonly provider: 'local_corpus';
  /** The number of documents of the corpus. */
  readonly documentCount: number;
  readonly ledger: ProviderAttemptLedger;
  extract(request: ExtractRequest, context: CallContext): Promise<SourceSnapshot[]>;
}

interface CorpusEntry {
  readonly url: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly publishedAt?: string;
  readonly independenceGroup?: string;
  readonly content: string;
  readonly titleTerms: ReadonlySet<string>;
  readonly contentTerms: ReadonlySet<string>;
}

const LOAD_SITE: ProviderCallSite = Object.freeze({ provider: 'local_corpus', operation: 'load' });
const SEARCH_SITE = { provider: 'local_corpus', operation: 'search' } as const satisfies ProviderCallSite;
const EXTRACT_SITE = { provider: 'local_corpus', operation: 'extract' } as const satisfies ProviderCallSite;

const DEFAULT_MAX_RESULTS = 5;
const SNIPPET_CHARS = 320;
const TITLE_TERM_POINTS = 2;
const CONTENT_TERM_POINTS = 1;

// A local corpus has no billable price. The ledger records the call with a reservation of zero.
const RESERVATION: Readonly<ReservationAmounts> = Object.freeze({ costMicroUsd: 0, requests: 1 });

/** A corpus that does not load sends no request, so the error is not `sent`. */
function loadError(detail: string, message: string): ProviderError {
  return new ProviderError('invalid_response', { ...LOAD_SITE, detail, message, sent: false });
}

function loadCorpus(documents: readonly unknown[]): CorpusEntry[] {
  if (!Array.isArray(documents)) throw loadError('documents', 'The corpus must be a list of documents.');
  const entries: CorpusEntry[] = [];
  documents.forEach((value, index) => {
    const parsed = safeParseContract(CorpusDocumentSchema, value);
    if (!parsed.success) {
      throw loadError(`documents[${index}]`, `The corpus document is not valid. ${parsed.error.message}`);
    }
    const document = parsed.data;
    const canonicalUrl = canonicalizeUrl(document.url);
    if (entries.some((entry) => entry.canonicalUrl === canonicalUrl)) {
      throw loadError(
        `documents[${index}].url`,
        `Two documents of the corpus have the same canonical link: ${canonicalUrl}.`,
      );
    }
    entries.push(Object.freeze({
      url: document.url,
      canonicalUrl,
      title: document.title,
      ...(document.publishedAt === undefined ? {} : { publishedAt: document.publishedAt }),
      ...(document.independenceGroup === undefined ? {} : { independenceGroup: document.independenceGroup }),
      content: document.content,
      titleTerms: new Set(termsOf(document.title)),
      contentTerms: new Set(termsOf(document.content)),
    }));
  });
  return entries;
}

/**
 * The documents for which the query terms occur in the title or in the content. A term in the title scores more
 * than a term in the content. Documents with the same score follow the order of their canonical link.
 */
function rankEntries(entries: readonly CorpusEntry[], query: string, maxResults: number): CorpusEntry[] {
  const terms = termsOf(query);
  return entries
    .map((entry) => ({
      entry,
      score: terms.reduce(
        (count, term) =>
          count + (entry.titleTerms.has(term) ? TITLE_TERM_POINTS : 0) + (entry.contentTerms.has(term) ? CONTENT_TERM_POINTS : 0),
        0,
      ),
    }))
    .filter((scored) => scored.score > 0)
    .sort(
      (first, second) =>
        second.score - first.score ||
        (first.entry.canonicalUrl < second.entry.canonicalUrl ? -1 : first.entry.canonicalUrl > second.entry.canonicalUrl ? 1 : 0),
    )
    .slice(0, maxResults)
    .map((scored) => scored.entry);
}

/**
 * Makes the retrieval adapter of a local corpus. It implements `SearchProvider` for spec.md §9. `search` gives an
 * excerpt of each document that matches the query. `extract` gives the full content of a known link.
 * The adapter makes no network call. Each call goes through the attempt ledger.
 */
export function createLocalCorpusSearchProvider(options: LocalCorpusOptions): LocalCorpusSearchProvider {
  const defaultMaxResults = options.defaultMaxResults ?? DEFAULT_MAX_RESULTS;
  if (!Number.isInteger(defaultMaxResults) || defaultMaxResults < 1 || defaultMaxResults > PROVIDER_LIMITS.maxResults) {
    throw new ProviderError('adapter_error', {
      ...LOAD_SITE,
      detail: 'defaultMaxResults',
      message: `defaultMaxResults must be an integer from 1 to ${PROVIDER_LIMITS.maxResults}, not ${String(defaultMaxResults)}.`,
    });
  }
  const entries = loadCorpus(options.documents);
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });

  const provider: LocalCorpusSearchProvider = {
    provider: 'local_corpus',
    documentCount: entries.length,
    ledger,

    async search(request, context): Promise<SearchResult[]> {
      createCallContext(context, SEARCH_SITE);
      const parsed = parseSearchRequest(request, SEARCH_SITE);
      return caller(context, { ...SEARCH_SITE, request, reservation: RESERVATION }, async () => {
        const terms = termsOf(parsed.query);
        const results = rankEntries(entries, parsed.query, parsed.maxResults ?? defaultMaxResults).map((entry) => ({
          url: entry.url,
          title: entry.title,
          snippet: snippetOf(entry.content, terms, SNIPPET_CHARS),
          ...(entry.publishedAt === undefined ? {} : { publishedAt: entry.publishedAt }),
          ...(entry.independenceGroup === undefined ? {} : { independenceGroup: entry.independenceGroup }),
        }));
        // The adapter states no charge, because a local corpus has no price.
        return { value: results };
      });
    },

    /** Gives the full content of each link of the corpus: a `full_content` capture. A link that the corpus does not have gives no snapshot. */
    async extract(request, context): Promise<SourceSnapshot[]> {
      const callContext = createCallContext(context, EXTRACT_SITE);
      const urls = parseExtractRequest(request, EXTRACT_SITE);
      return caller(context, { ...EXTRACT_SITE, request, reservation: RESERVATION }, async () => {
        const retrievedAt = isoTimeOf(now());
        const snapshots: SourceSnapshot[] = [];
        const captured = new Set<string>();
        for (const url of urls) {
          const entry = entries.find((candidate) => candidate.canonicalUrl === canonicalizeUrl(url));
          if (entry === undefined || captured.has(entry.canonicalUrl)) continue;
          captured.add(entry.canonicalUrl);
          snapshots.push(
            createSourceSnapshot(
              {
                runId: callContext.runId,
                url,
                title: entry.title,
                retrievedAt,
                ...(entry.publishedAt === undefined ? {} : { publishedAt: entry.publishedAt }),
                ...(entry.independenceGroup === undefined ? {} : { independenceGroup: entry.independenceGroup }),
                provider: 'local_corpus',
                captureType: 'full_content',
                content: entry.content,
              },
              EXTRACT_SITE,
            ),
          );
        }
        return { value: snapshots };
      });
    },
  };
  return Object.freeze(provider);
}
