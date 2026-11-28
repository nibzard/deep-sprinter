import type { ISODateTime } from '../runs/index';
import { withinLimit } from './text';

/** The reasons of the contract rules that a value of a source, a passage or a candidate claim can break. */
export type ValueProblem =
  | 'invalid_type'
  | 'blank_text'
  | 'too_big'
  | 'invalid_url'
  | 'unsafe_uri_scheme'
  | 'url_with_credentials';

// Whitespace, control and format characters do not show, for example a zero-width space.
const BLANK_TEXT = /^[\p{C}\p{Z}]*$/u;
const SCHEME_PREFIX = /^https?:\/\//i;
// The URL parser drops these characters before it parses, so a stored link can differ from the link that a browser opens.
const URL_HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Z}]/u;
const SOURCE_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

/** The problem of a required text (the rule `text()` of the contract), or `null` when the value is valid. The bound counts Unicode code points, as the contract does. */
export function textProblem(value: unknown, maxChars: number): ValueProblem | null {
  if (typeof value !== 'string') return 'invalid_type';
  if (!withinLimit(value, maxChars)) return 'too_big';
  return BLANK_TEXT.test(value) ? 'blank_text' : null;
}

/** The problem of a source link (the rule `SourceUrlSchema` of the contract), or `null` when the value is valid. */
export function sourceUrlProblem(value: unknown, maxChars: number): ValueProblem | null {
  if (typeof value !== 'string') return 'invalid_type';
  if (!withinLimit(value, maxChars)) return 'too_big';
  let parsed: URL | null = null;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  if (parsed && !SOURCE_SCHEMES.has(parsed.protocol)) return 'unsafe_uri_scheme';
  if (!parsed || !SCHEME_PREFIX.test(value) || URL_HIDDEN_CHARACTER.test(value)) return 'invalid_url';
  return parsed.username !== '' || parsed.password !== '' ? 'url_with_credentials' : null;
}

// The same rule as `z.iso.datetime({ offset: true })` of the contract: a calendar date, a time with seconds, and `Z` or an offset.
const ISO_DATE_TIME =
  /^\d{4}-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** `true` when `value` is an ISO 8601 date-time with a time zone, such as `2026-11-27T12:37:00.123Z` or `2026-11-27T18:07:00+05:30`. */
export function isIsoDateTime(value: unknown): value is ISODateTime {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_TIME.exec(value);
  if (!match) return false;
  const year = Number(value.slice(0, 4));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const month = Number(match[1]);
  const day = Number(match[2]);
  return month >= 1 && day >= 1 && day <= DAYS_IN_MONTH[month - 1]! + (month === 2 && leap ? 1 : 0);
}

/** `true` when `value` is a whole number of 0 or more. */
export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
