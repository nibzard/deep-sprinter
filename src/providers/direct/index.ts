// ABOUTME: The adapter that reads one public page with a direct request and gives its main content as Markdown (spec.md §4.4).
// ABOUTME: It reads public pages of HTML and documents of PDF, it respects the rules of robots of each host, it bounds the time and the size of a read, and the attempt ledger records each read.
import { lookup } from 'node:dns/promises';
import { isNonPublicHost } from '../../research/evidence/links';
import type { SourceCapture } from '../../research/evidence/types';
import type { Id } from '../../research/runs/index';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller } from '../call';
import { ProviderError, type ProviderCallSite } from '../errors';
import { httpFailureCode } from '../http';
import type { CallContext } from '../index';
import { createSourceSnapshot, isSourceLink, isoTimeOf, pageTitleOf } from '../sources';
import { markdownOf, type PageMarkdown } from './markdown';
import { ParsePool } from './parse-pool';
import type { PageRequest } from './pdf';
import { NO_ACCESS, NO_RULES, pathOfLink, permits, PRODUCT_TOKEN, robotsRulesOf, type RobotsRules } from './robots';

export type { PageRequest };

const SITE = { provider: 'direct', operation: 'extract' } as const satisfies ProviderCallSite;

/** A read that states no request: the page of a caller that knows no title and no text of a research. */
const NO_REQUEST: PageRequest = Object.freeze({ title: '', texts: [] });

/**
 * The reader of public pages: the optional adapter of a direct read (spec.md §4.4). The research reads a page in full
 * when a judgment of the decision provider states that the page helps to answer the question.
 */
export interface PageReader {
  /**
   * Reads one public page and gives its capture of the full content: the main content of an HTML page as Markdown,
   * without its navigation and its advertisements, or the text of a document of PDF.
   *
   * The result is `undefined` when the adapter does not read the page, and the research keeps the search excerpt of
   * the source: the link is not a public page of the web, the rules of robots of its host do not permit the read or
   * they state a time between two requests that did not pass, the page answers with another status than a success or
   * with a content that is neither HTML nor PDF, the page is larger than its limit, its content is too short to be a
   * page, or the read ends at its time limit or by a cancellation. A repeated delivery of a task reads its pages
   * again: a page can change, and a read has no charge.
   *
   * `request` states the title that the search gave and the texts of the research. A document of PDF reads it. An HTML
   * page has its own title and its main content fits in a capture, so it needs no request.
   */
  read(url: string, context: CallContext, request?: PageRequest): Promise<SourceCapture | undefined>;
}

export interface DirectPageReaderOptions {
  /** The attempt ledger of the process. Each read is one attempt, and it has no charge. Without it, the adapter keeps its attempts in memory. */
  readonly ledger?: ProviderAttemptLedger;
  /** The UTC clock in milliseconds. Without it, the adapter reads the system clock. */
  readonly now?: () => number;
  /** The client of the runtime: it sends one request and gives its answer. A test gives a client that it controls. */
  readonly fetch?: PageTransport;
  /** Gives each address that a host resolves to. Without it, the adapter asks the resolver of the process. A test gives the addresses. */
  readonly lookup?: (hostname: string) => Promise<readonly string[]>;
  /** Parses one HTML page to Markdown. Without it, the adapter uses the pool of parse threads. A test can give a function. */
  readonly parse?: (html: string, url: string, signal?: AbortSignal) => Promise<PageMarkdown | undefined>;
  /** Reads one document of PDF to text. Without it, the adapter uses the pool of parse threads. A test can give a function. */
  readonly readPdf?: (bytes: Uint8Array, request: PageRequest, signal?: AbortSignal) => Promise<PageMarkdown | undefined>;
}

/**
 * The client that the adapter states to a page. It names the adapter: a page can name the client in its log. The
 * adapter states no browser, and it solves no challenge that tells a client from a browser. A page that refuses the
 * client stays an excerpt.
 */
const USER_AGENT = 'Mozilla/5.0 (compatible; deep-sprinter/0.1)';
const REQUEST_HEADERS = Object.freeze({
  'user-agent': USER_AGENT,
  accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5',
  'accept-language': 'en-US,en;q=0.9',
});
/** The longest time of one read, with its redirects and its parse. A read that needs more time ends, and the page stays an excerpt. */
export const PAGE_READ_MS = 2_500;
/** The most bytes of one page of HTML. A larger page stays an excerpt: its parse would take the processor for a long time. */
export const PAGE_MAX_BYTES = 2_000_000;
/**
 * The most bytes of one document of PDF. A larger document stays an excerpt. A document of PDF holds more pages than
 * an HTML page, and its text is longer. The extraction of the text of a document of 6 MB and 48 pages takes 30 milliseconds.
 */
export const PDF_MAX_BYTES = 10_000_000;
/** The most redirects that one read follows. */
const MAX_REDIRECTS = 3;
/** The most redirects that the request of the file of robots of a host follows. RFC 9309, §2.3.1.2 asks for at least five. */
const MAX_ROBOTS_REDIRECTS = 5;
/** The most bytes of the file of robots that the adapter reads. RFC 9309, §2.5 asks for a limit of at least 500 KiB. */
const ROBOTS_MAX_BYTES = 500 * 1024;
/** The time that the adapter keeps the rules of a host. RFC 9309, §2.4 asks for at most 24 hours. */
const ROBOTS_CACHE_MS = 3_600_000;
/** The time that the adapter keeps that the file of robots of a host could not be read, before it reads the file again. */
const ROBOTS_RETRY_MS = 60_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const HTML_TYPES: readonly string[] = ['text/html', 'application/xhtml+xml'];
const PDF_TYPES: readonly string[] = ['application/pdf'];
const CHARSET = /charset=["']?([\w-]+)/i;
// A word of a title: three or more letters, or a number, or an acronym in capital letters.
const TITLE_WORD = /\p{L}{3,}|\p{N}{2,}|[A-Z]{2,}/gu;

/**
 * `true` when the page that a read found is the page that the search named. The title of a search result is the title
 * of the page when the search read it. A page whose title shares too few words with that title is another page: a
 * notice that refuses the client, a page of consent, or the first page of a site. At least a third of the words of the
 * shorter title occur in the other title. A title without a word agrees with each title.
 */
export function isNamedPage(expected: string, title: string): boolean {
  const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(TITLE_WORD) ?? []));
  const sought = wordsOf(expected);
  const found = wordsOf(title);
  if (sought.size === 0 || found.size === 0) return true;
  const shared = [...sought].filter((word) => found.has(word)).length;
  return 3 * shared >= Math.min(sought.size, found.size);
}
// The outcomes of a read that state that the adapter does not read the page. They are no failure of the research.
const NOT_READ: ReadonlySet<string> = new Set(['timeout', 'cancelled', 'provider_rejected', 'authentication_failed', 'rate_limited', 'provider_unavailable', 'invalid_response']);

/** The document that a read found: an HTML page as text, or the bytes of a document of PDF. */
type FetchedPage =
  | { readonly kind: 'html'; readonly url: string; readonly html: string }
  | { readonly kind: 'pdf'; readonly url: string; readonly pdf: Uint8Array };

/** A request of one page: its address, the init of the request and the answer of the client. */
export type PageTransport = (url: string, init: RequestInit) => Promise<Response>;

const transportOf = (options: DirectPageReaderOptions): PageTransport => options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));

async function addressesOf(hostname: string): Promise<readonly string[]> {
  return (await lookup(hostname, { all: true })).map(({ address }) => address);
}

/** The body of an answer, or `undefined` when the body is larger than `maxBytes`. The read of the body stops at the limit. */
async function bodyOf(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** The text of the body in the character set that the answer states. A character set that the runtime does not know reads as UTF-8. */
function textOf(bytes: Uint8Array, contentType: string): string {
  const label = CHARSET.exec(contentType)?.[1];
  if (label === undefined) return new TextDecoder('utf-8').decode(bytes);
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/**
 * Makes the adapter of the direct read.
 *
 * One read makes one request to the page, and at most `MAX_REDIRECTS` requests to the pages where it leads. The
 * adapter sends no credential. Before each request, the link must be a public page of the web (`isSourceLink`), and
 * each address that its host resolves to must be public too: a search result is text of a third party, and it must not
 * lead the process to a host of a private network. The client of the runtime resolves the host a second time when it
 * connects, so a host that changes its address between the two resolutions can still lead to another address.
 *
 * Before the first request to a host, the adapter reads the rules of robots of the host (`robots.ts`), and it keeps
 * them for an hour. The read of the rules makes one request more, and it is a part of the attempt of the read.
 *
 * The read goes through the caller of the providers: the attempt ledger records it with the operation `extract` and
 * the provider `direct`, and the read ends at the deadline of its stage and at `PAGE_READ_MS`, the earlier one.
 */
export function createDirectPageReader(options: DirectPageReaderOptions = {}): PageReader {
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });
  const transport = transportOf(options);
  const resolveHost = options.lookup ?? addressesOf;
  let pool: ParsePool | undefined;
  const parse = options.parse ?? ((html: string, url: string, signal?: AbortSignal): Promise<PageMarkdown | undefined> => {
    pool ??= new ParsePool();
    return pool.parse(html, url, signal);
  });
  const readPdf = options.readPdf ?? ((bytes: Uint8Array, request: PageRequest, signal?: AbortSignal): Promise<PageMarkdown | undefined> => {
    pool ??= new ParsePool();
    return pool.pdf(bytes, request, signal);
  });
  const reservation = Object.freeze({ costMicroUsd: 0, requests: 1 });

  /** Ends the body of an answer that the adapter does not read, so that the client frees its connection. */
  const discard = async (response: Response): Promise<void> => {
    await response.body?.cancel().catch(() => undefined);
  };

  /** Sends one request. A client that cannot reach the page gives an error of a provider that is not available. */
  async function request(url: URL, signal: AbortSignal): Promise<Response> {
    try {
      return await transport(url.href, { headers: REQUEST_HEADERS, redirect: 'manual', signal });
    } catch (cause) {
      // The caller of the ledger names a cancellation and a time limit from the signal, so it replaces this error then.
      if (signal.aborted) throw cause;
      throw new ProviderError('provider_unavailable', { ...SITE, message: 'The adapter could not reach the page.', cause });
    }
  }

  /** `true` when each address of the host is a public address of the Internet. */
  async function isPublicHost(url: URL): Promise<boolean> {
    // `isSourceLink` checked a literal address.
    if (url.hostname.startsWith('[')) return true;
    try {
      const addresses = await resolveHost(url.hostname);
      return addresses.length > 0 && addresses.every((address) => !isNonPublicHost(address.includes(':') ? `[${address}]` : address));
    } catch {
      return false;
    }
  }

  /**
   * The rules of robots of a host. The request of the file makes the checks of a request of a page: the host must be
   * public at each redirect. A host that answers that it has no file of robots permits each page (RFC 9309, §2.3.1.3).
   * A host that the adapter cannot reach, that answers with an error or with a status of a limit of its rate, or whose
   * file is too large to read permits no page (§2.3.1.4).
   */
  async function loadRules(origin: string): Promise<RobotsRules> {
    let url = new URL('/robots.txt', origin);
    // More than one read can share this load, so it ends at a limit of its own and not at the limit of one read.
    const signal = AbortSignal.timeout(PAGE_READ_MS);
    for (let hop = 0; hop <= MAX_ROBOTS_REDIRECTS; hop += 1) {
      if (!(await isPublicHost(url))) return NO_ACCESS;
      let response: Response;
      try {
        response = await request(url, signal);
      } catch {
        return NO_ACCESS;
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await discard(response);
        if (location === null) return NO_ACCESS;
        try {
          url = new URL(location, url);
        } catch {
          return NO_ACCESS;
        }
        continue;
      }
      if (!response.ok) {
        await discard(response);
        return response.status >= 500 || response.status === 429 ? NO_ACCESS : NO_RULES;
      }
      const bytes = await bodyOf(response, ROBOTS_MAX_BYTES);
      return bytes === undefined ? NO_ACCESS : robotsRulesOf(textOf(bytes, response.headers.get('content-type') ?? ''), PRODUCT_TOKEN);
    }
    return NO_ACCESS;
  }

  // The rules of each host that the adapter read and the time of the read, the loads of rules that run, and the time
  // of the last request of the adapter to each host.
  const hosts = new Map<string, { at: number; rules: RobotsRules }>();
  const loads = new Map<string, Promise<RobotsRules>>();
  const requests = new Map<string, number>();

  /** The rules of the host of a link. The adapter reads the file of robots of a host one time in an hour, also when reads of its pages start together. */
  function rulesOf(url: URL): Promise<RobotsRules> {
    const known = hosts.get(url.origin);
    if (known !== undefined && now() - known.at < (known.rules === NO_ACCESS ? ROBOTS_RETRY_MS : ROBOTS_CACHE_MS)) return Promise.resolve(known.rules);
    const running = loads.get(url.origin);
    if (running !== undefined) return running;
    const load = loadRules(url.origin)
      .then((rules) => {
        hosts.set(url.origin, { at: now(), rules });
        return rules;
      })
      .finally(() => {
        loads.delete(url.origin);
      });
    loads.set(url.origin, load);
    return load;
  }

  function refused(status: number): ProviderError {
    return new ProviderError(httpFailureCode(status), { ...SITE, message: `The page answered with the status ${status}, so the adapter did not read it.` });
  }

  async function fetchPage(link: URL, signal: AbortSignal): Promise<FetchedPage | undefined> {
    let url = link;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!(await isPublicHost(url))) return undefined;
      const rules = await rulesOf(url);
      // The read ended while the adapter read the rules, or the rules of the host do not permit the page.
      if (signal.aborted || !permits(rules, pathOfLink(url))) return undefined;
      // The host states the least time between two requests of a client. A page before that time stays an excerpt.
      const last = requests.get(url.origin);
      if (rules.delayMs > 0 && last !== undefined && now() - last < rules.delayMs) return undefined;
      requests.set(url.origin, now());
      const response = await request(url, signal);
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await discard(response);
        if (location === null) return undefined;
        try {
          url = new URL(location, url);
        } catch {
          return undefined;
        }
        continue;
      }
      if (!response.ok) {
        await discard(response);
        throw refused(response.status);
      }
      const contentType = response.headers.get('content-type') ?? '';
      const type = contentType.toLowerCase();
      if (HTML_TYPES.some((html) => type.includes(html))) {
        const bytes = await bodyOf(response, PAGE_MAX_BYTES);
        return bytes === undefined ? undefined : { kind: 'html', url: url.href, html: textOf(bytes, contentType) };
      }
      if (!PDF_TYPES.some((pdf) => type.includes(pdf))) {
        await discard(response);
        return undefined;
      }
      const bytes = await bodyOf(response, PDF_MAX_BYTES);
      return bytes === undefined ? undefined : { kind: 'pdf', url: url.href, pdf: bytes };
    }
    return undefined;
  }

  function captureOf(url: string, page: PageMarkdown, runId: Id): SourceCapture {
    const snapshot = createSourceSnapshot(
      {
        runId,
        url,
        title: pageTitleOf({ url, title: page.title }, 'page.title', SITE),
        retrievedAt: isoTimeOf(now()),
        ...(page.publishedAt === undefined ? {} : { publishedAt: page.publishedAt }),
        provider: 'direct',
        captureType: 'full_content',
        content: page.content,
      },
      SITE,
    );
    return { snapshot, content: page.content };
  }

  return Object.freeze({
    async read(url: string, context: CallContext, request?: PageRequest): Promise<SourceCapture | undefined> {
      let link: URL;
      try {
        link = new URL(url);
      } catch {
        return undefined;
      }
      // A link that is not a public page makes no attempt.
      if (!isSourceLink(link.href)) return undefined;
      try {
        const { page } = await caller(context, { ...SITE, reservation, timeoutMs: PAGE_READ_MS }, async (signal) => {
          const fetched = await fetchPage(link, signal);
          const markdown =
            fetched === undefined ? undefined : fetched.kind === 'pdf' ? await readPdf(fetched.pdf, request ?? NO_REQUEST, signal) : await parse(fetched.html, fetched.url, signal);
          return {
            value: { page: fetched === undefined || markdown === undefined ? null : captureOf(fetched.url, markdown, context.runId) },
            estimatedCostMicroUsd: 0,
          };
        });
        return page ?? undefined;
      } catch (error) {
        if (error instanceof ProviderError && NOT_READ.has(error.code)) return undefined;
        throw error;
      }
    },
  });
}
