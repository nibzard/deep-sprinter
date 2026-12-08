import { createHash } from 'node:crypto';
import type { SourceSnapshot } from '../research/evidence/index';
import { isNonPublicHost } from '../research/evidence/links';
import { hasUnstorableText } from '../research/evidence/text';
import type { Id } from '../research/runs/index';
import { ContractValidationError, parseContract, safeParseContract } from '../service/validation/errors';
import { CONTRACT_LIMITS, STORE_LIMITS } from '../service/validation/limits';
import { SourceUrlSchema, text } from '../service/validation/primitives';
import { SourceSnapshotSchema } from '../service/validation/schemas';
import { ProviderError, type ProviderCallSite } from './errors';
import type { SearchResult } from './index';

export type SourceProvider = SourceSnapshot['provider'];
export type SourceCaptureType = SourceSnapshot['captureType'];

// A parameter of a query that starts with this prefix tracks a campaign.
const TRACKING_PREFIX = 'utm_';
// Parameters that track a click or a reader and that select no document.
const TRACKING_PARAMETERS: ReadonlySet<string> = new Set([
  // Identifiers of a click on an advertisement.
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'twclid', 'yclid', '_gl', 'igshid',
  // Identifiers of a newsletter or of a reader.
  '_sp', 'email_hash', 'mc_cid', 'mc_eid', 'mc_uid', 'ml_subscriber', 'ml_subscriber_hash', 'ito', 'wpsrc', 'oly_anon_id', 'oly_enc_id',
  // Identifiers of software for marketing.
  '_hsenc', '_hsmi', '__hsfp', '__hstc', 'hsCtaTracking', 'mkt_tok', 'trk', 'trkCampaign',
]);

/** `true` when a parameter of a query states who clicked or who reads. Such a parameter selects no document. */
function isTrackingParameter(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(TRACKING_PREFIX) || TRACKING_PARAMETERS.has(lower);
}

/**
 * The link that identifies a document: the parsed form of `url`, without an empty fragment and without a parameter
 * that tracks a click or a reader. The URL parser keeps `?#` at the end of a link, so the empty fragment is removed
 * before the parse. The path, the other parameters of the query and a fragment with content stay as they are, because
 * they can select another version of the document. The parameters that stay keep their order and their encoding.
 */
export function canonicalizeUrl(url: string): string {
  const parsed = new URL(url.endsWith('#') ? url.slice(0, -1) : url);
  const pairs = parsed.search.slice(1).split('&');
  const kept = pairs.filter((pair) => !isTrackingParameter(pair.split('=', 1)[0] ?? ''));
  if (kept.length === pairs.length) return parsed.href;
  parsed.search = kept.join('&');
  return parsed.href;
}

/** `true` when the contract permits the link of a source: an absolute http or https link without credentials. */
export function isSourceUrl(value: unknown): value is string {
  return safeParseContract(SourceUrlSchema, value).success;
}

/**
 * `true` when the link of a page that a hosted provider returned can be a source (spec.md §11): the contract permits
 * the link, and a browser reaches its host on the public Internet. A retrieved page must not make a source of a link
 * to the host of the reader, to a private network or to the metadata service of a cloud.
 */
export function isSourceLink(value: unknown): value is string {
  return isSourceUrl(value) && !isNonPublicHost(new URL(value).hostname);
}

/** Why the contract rejects a link of a source. `undefined` when the contract permits the link. */
export function sourceUrlProblem(value: unknown): string | undefined {
  const result = safeParseContract(SourceUrlSchema, value);
  if (result.success) return undefined;
  return result.error.issues.map((issue) => `${issue.reason}: ${issue.message}`).join('; ');
}

/** The SHA-256 digest of the text that an adapter captured: 64 lower-case hexadecimal characters. */
export function contentHashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** The start of `value` with at most `maxChars` code points. Text lengths of the contract count code points. */
export function startOf(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join('');
}

/**
 * `true` when a store can keep `content` as the captured content of a source: its UTF-8 encoding has at most
 * `STORE_LIMITS.sourceContentBytes` bytes. The service refuses a capture above that limit before the store receives
 * the batch of evidence.
 */
export function isStorableContent(content: string): boolean {
  return Buffer.byteLength(content, 'utf8') <= STORE_LIMITS.sourceContentBytes;
}

// Whitespace, control and format characters do not show. It is the rule of the required text of the contract.
export const BLANK = /^[\p{C}\p{Z}]*$/u;
const SOURCE_TITLE = text(CONTRACT_LIMITS.sourceTitleChars);
// A title of a live API can have whitespace at its ends and a run of whitespace inside. One space replaces each run.
const WHITESPACE_RUN = /\s+/gu;

function cutTitle(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || hasUnstorableText(value)) return undefined;
  const title = startOf(value.replace(WHITESPACE_RUN, ' ').trim(), CONTRACT_LIMITS.sourceTitleChars);
  return safeParseContract(SOURCE_TITLE, title).success ? title : undefined;
}

/**
 * The title of a page for a source snapshot: the title of the provider, or the host of its link when the provider
 * states none that the contract permits and the store can keep.
 */
export function pageTitleOf(
  page: { url: string; title?: string | null },
  detail: string,
  site: ProviderCallSite,
): string {
  const title = cutTitle(page.title) ?? cutTitle(new URL(page.url).host);
  if (title === undefined) {
    throw new ProviderError('invalid_response', {
      ...site,
      detail,
      message: `The provider stated no title that the contract permits for the page "${page.url}".`,
    });
  }
  return title;
}

/**
 * The parts of the snippet of one page, its excerpts or its highlights, as one snippet. A part that shows nothing is
 * left out, and a blank line separates the others.
 */
export function snippetOfParts(parts: readonly string[]): string {
  return parts.filter((part) => !BLANK.test(part)).join('\n\n');
}

export interface ExcerptCaptureInput {
  readonly runId: Id;
  /** When the adapter retrieved the excerpt, as an ISO 8601 date-time. */
  readonly retrievedAt: string;
  readonly provider: SourceProvider;
  readonly independenceGroup?: string;
}

/** The snapshot of a search result: a `search_excerpt` capture whose content hash is the hash of the snippet. */
export function excerptSnapshotOf(
  result: SearchResult,
  capture: ExcerptCaptureInput,
  site: ProviderCallSite,
): SourceSnapshot {
  return createSourceSnapshot(
    {
      runId: capture.runId,
      url: result.url,
      title: result.title,
      retrievedAt: capture.retrievedAt,
      ...(result.publishedAt === undefined ? {} : { publishedAt: result.publishedAt }),
      provider: capture.provider,
      captureType: 'search_excerpt',
      content: result.snippet,
      ...(capture.independenceGroup === undefined ? {} : { independenceGroup: capture.independenceGroup }),
    },
    site,
  );
}

/** The identifier of a source: a digest of the canonical link, the capture type and the content hash. */
export function sourceIdOf(canonicalUrl: string, captureType: SourceCaptureType, contentHash: string): Id {
  const digest = createHash('sha256').update(`${canonicalUrl}\n${captureType}\n${contentHash}`, 'utf8').digest('hex');
  return `src_${digest.slice(0, 24)}`;
}

/** A UTC time in milliseconds as an ISO 8601 date-time, such as `2026-11-28T05:00:00.000Z`. */
export function isoTimeOf(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

function rejectedLink(site: ProviderCallSite, link: unknown, problem: string): ProviderError {
  return new ProviderError('invalid_response', {
    ...site,
    detail: 'source.url',
    message: `The contract does not permit the source link "${String(link)}": ${problem}`,
  });
}

export interface SourceSnapshotInput {
  readonly runId: Id;
  /** The link that the adapter retrieved. */
  readonly url: string;
  /** The canonical link, when the adapter knows it. Without it, the adapter derives it from `url`. */
  readonly canonicalUrl?: string;
  readonly title: string;
  /** When the adapter captured the content, as an ISO 8601 date-time. */
  readonly retrievedAt: string;
  readonly publishedAt?: string;
  readonly provider: SourceProvider;
  readonly captureType: SourceCaptureType;
  /** The text that the adapter captured. The content hash is the hash of this text. */
  readonly content: string;
  readonly independenceGroup?: string;
}

/**
 * Makes a source snapshot that passes `SourceSnapshotSchema`. Each link must be an absolute http or https link
 * without credentials. A title with U+0000 or with a lone surrogate becomes the host of the link, because the store
 * cannot keep that text. A snapshot is frozen. The content itself stays with the adapter. `contentRef` names where
 * the adapter keeps it.
 */
export function createSourceSnapshot(input: SourceSnapshotInput, site: ProviderCallSite): SourceSnapshot {
  const urlProblem = sourceUrlProblem(input.url);
  if (urlProblem !== undefined) {
    throw rejectedLink(site, input.url, urlProblem);
  }
  // The contract validation at the end refuses a `canonicalUrl` of the adapter that it does not permit.
  const canonicalUrl = input.canonicalUrl ?? canonicalizeUrl(input.url);
  const contentHash = contentHashOf(input.content);
  const id = sourceIdOf(canonicalUrl, input.captureType, contentHash);
  const snapshot = {
    id,
    runId: input.runId,
    url: input.url,
    canonicalUrl,
    // The store refuses a title with U+0000 or with a lone surrogate. The host of the link is the title then, as when
    // the provider states no title.
    title: hasUnstorableText(input.title) ? pageTitleOf({ url: input.url }, 'source.title', site) : input.title,
    retrievedAt: input.retrievedAt,
    ...(input.publishedAt === undefined ? {} : { publishedAt: input.publishedAt }),
    provider: input.provider,
    captureType: input.captureType,
    contentHash,
    contentRef: `${input.provider}/${id}`,
    ...(input.independenceGroup === undefined ? {} : { independenceGroup: input.independenceGroup }),
  };
  try {
    return Object.freeze(parseContract(SourceSnapshotSchema, snapshot));
  } catch (error) {
    if (!(error instanceof ContractValidationError)) throw error;
    throw new ProviderError('invalid_response', {
      ...site,
      detail: `source.${error.issues[0]?.path || 'id'}`,
      message: `The contract does not permit the source snapshot: ${error.message}`,
      cause: error,
    });
  }
}
