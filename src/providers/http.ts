import { text } from '../service/validation/primitives';
import type { ProviderErrorCode } from './errors';

// The key is the value of a header: visible ASCII only. The client refuses another character, and it removes a
// space at an end, which would change the key.
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

/** The key of a hosted provider: 1 to 4,096 visible ASCII characters. */
export const ApiKeySchema = text(4_096).refine(
  (value) => VISIBLE_ASCII.test(value),
  'a value of visible ASCII characters',
);

/** Whether `value` is a key that `ApiKeySchema` accepts. */
export function isProviderApiKey(value: string): boolean {
  return ApiKeySchema.safeParse(value).success;
}

/**
 * The code for a status of the provider that is not a success (spec.md §7.2). A 429, a 5xx and a 408 can succeed on
 * a new attempt. A request that the provider refuses, and credentials that it refuses, cannot.
 */
export function httpFailureCode(status: number): ProviderErrorCode {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'authentication_failed';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'provider_unavailable';
  if (status >= 400) return 'provider_rejected';
  // A status of another class with no usable answer, for example a redirect that the client did not follow.
  return 'invalid_response';
}

// The forms of the header `retry-after` (RFC 9110): a number of seconds, or an HTTP date. An HTTP date states the
// name of a day or of a month, which keeps a number of another form, such as `-5`, from reading as a year.
const DELAY_SECONDS = /^\d+(?:\.\d+)?$/;
const HAS_A_NAME = /[A-Za-z]/;

/**
 * The delay that the header `retry-after` states, in milliseconds. The header states a number of seconds or an HTTP
 * date. `undefined` when the header is absent, or when its value has neither form.
 */
export function retryAfterMsOf(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (DELAY_SECONDS.test(text)) {
    const delayMs = Math.round(Number(text) * 1000);
    return Number.isSafeInteger(delayMs) ? delayMs : undefined;
  }
  if (!HAS_A_NAME.test(text)) return undefined;
  const dateMs = Date.parse(text);
  // A date in the past asks for no delay.
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - nowMs);
}

/**
 * `text` with each occurrence of `secret` replaced by a marker. A provider can state the key that it refuses in the
 * message of its error, and an error of the client can state the value of a header. The adapter sends the key and
 * states it nowhere else.
 */
export function withoutSecret(text: string, secret: string): string {
  return secret === '' || !text.includes(secret) ? text : text.split(secret).join('[redacted]');
}

/** The values of the headers that `names` names and that the answer has, by name in lower case. */
export function headerValuesOf(headers: Headers, names: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) values[name.toLowerCase()] = value;
  }
  return values;
}

/**
 * The start of `body` as one line: its whitespace is one space, and it has at most `maxChars` code points. It is the
 * text of an error answer that states no message.
 */
export function startOfBody(body: string, maxChars: number): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, maxChars).join('');
}
