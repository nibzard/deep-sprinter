import { z } from 'zod';
import type { ContractIssueReason } from './errors';

/** Upper bounds of public contract values. Text lengths count UTF-16 code units, like `String.prototype.length`. */
export const CONTRACT_LIMITS = {
  idChars: 128,
  topicChars: 4_000,
  // The upstream API requires at least 8 characters for the `Idempotency-Key` header.
  idempotencyKeyMinChars: 8,
  idempotencyKeyMaxChars: 255,
  writerLabelChars: 100,
  urlChars: 2_048,
  sourceTitleChars: 300,
  contentHashChars: 128,
  contentRefChars: 1_024,
  independenceGroupChars: 200,

  cardTitleChars: 200,
  cardSummaryChars: 1_000,
  cardCitations: 50,
  cardSources: 20,
  labelChars: 200,
  unitChars: 50,
  asOfChars: 100,
  // "Two to five comparable entries" (spec.md §2.2).
  comparisonEntriesMin: 2,
  comparisonEntriesMax: 5,
  comparisonValueChars: 500,
  chartPointsMax: 50,
  chartPointLabelChars: 100,
  tableColumnsMax: 12,
  tableColumnLabelChars: 100,
  tableRowsMax: 50,
  tableCellChars: 200,

  snapshotFindings: 100,
  // Deep reports target 2.5–6K tokens (spec.md §2.4), which is about 24K characters.
  reportChars: 200_000,
  terminalReasonChars: 500,
} as const;

/** A failed contract rule, reported with a stable reason. */
export function ruleIssue(
  input: unknown,
  path: PropertyKey[],
  reason: ContractIssueReason,
  message: string,
): z.core.$ZodRawIssue {
  return { code: 'custom', input, path, message, params: { reason } };
}

// Whitespace, control and format characters do not show, for example a zero-width space.
const BLANK_TEXT = /^[\p{C}\p{Z}]*$/u;

/** Required text: a string with at least one visible character and at most `maxChars` code units. */
export function text(maxChars: number): z.ZodString {
  return z.string().max(maxChars).check((ctx) => {
    if (BLANK_TEXT.test(ctx.value)) {
      ctx.issues.push(
        ruleIssue(ctx.value, [], 'blank_text', 'Expected text with at least one visible character'),
      );
    }
  });
}

export const IdSchema = text(CONTRACT_LIMITS.idChars);

/** An ISO 8601 date-time with a time zone, such as `2026-11-27T12:37:00.123Z` or `2026-11-27T18:07:00+05:30`. */
export const ISODateTimeSchema = z.iso.datetime({ offset: true });

export const PositiveIntSchema = z.int().positive();
export const CountSchema = z.int().nonnegative();

const SCHEME_PREFIX = /^https?:\/\//i;
// The URL parser drops these characters before it parses, so a stored link can differ from the link a browser opens.
const URL_HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Z}]/u;
const SOURCE_URL_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** A clickable source link: an absolute http or https URL without embedded credentials. */
export const SourceUrlSchema = z
  .string()
  .max(CONTRACT_LIMITS.urlChars)
  .check((ctx) => {
    const url = parseUrl(ctx.value);
    if (url && !SOURCE_URL_SCHEMES.has(url.protocol)) {
      ctx.issues.push(
        ruleIssue(
          ctx.value,
          [],
          'unsafe_uri_scheme',
          `Unsafe URI scheme "${url.protocol}": source links must use http or https`,
        ),
      );
    } else if (!url || !SCHEME_PREFIX.test(ctx.value) || URL_HIDDEN_CHARACTER.test(ctx.value)) {
      ctx.issues.push(
        ruleIssue(
          ctx.value,
          [],
          'invalid_url',
          'Expected an absolute http or https URL that has no whitespace, control or invisible characters',
        ),
      );
    } else if (url.username !== '' || url.password !== '') {
      ctx.issues.push(
        ruleIssue(ctx.value, [], 'url_with_credentials', 'Source link must not embed a user name or password'),
      );
    }
  });
