import type { ProviderErrorCode } from '../errors';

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

function recordOf(value: unknown): Record<string, unknown> | undefined {
  const isRecord = typeof value === 'object' && value !== null && !Array.isArray(value);
  return isRecord ? (value as Record<string, unknown>) : undefined;
}

/** The location and the message of one error of a validation, such as `body.mode: Input should be 'fast'`. */
function validationErrorOf(value: unknown, maxChars: number): string | undefined {
  const record = recordOf(value);
  const message = record?.msg;
  if (typeof message !== 'string' || message.trim() === '') return undefined;
  const stated = Array.from(message.trim()).slice(0, maxChars).join('');
  const location = Array.isArray(record?.loc) ? record.loc.map(String).join('.') : '';
  return location === '' ? stated : `${location}: ${stated}`;
}

/**
 * The message of an error answer: `error.message` of the provider, or the start of the body. When `error.detail.errors`
 * states the errors of a validation, the message also states the location and the message of the first three. The body
 * and the message of each error of a validation are cut, because an error page can be long.
 */
export function errorTextOf(body: string, maxChars = 200): string {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    value = undefined;
  }
  const parsed = recordOf(value);
  const error = recordOf(parsed?.error);
  const message = error?.message;
  if (typeof message === 'string' && message.trim() !== '') {
    const detail = recordOf(error?.detail);
    const errors: unknown[] = Array.isArray(detail?.errors) ? detail.errors : [];
    const stated = errors
      .slice(0, 3)
      .map((entry) => validationErrorOf(entry, maxChars))
      .filter((entry): entry is string => entry !== undefined);
    const text = stated.length === 0 ? message : `${message} ${stated.join('; ')}`;
    const reference = typeof error?.ref_id === 'string' ? error.ref_id : '';
    return reference === '' ? text : `${text} (reference ${reference})`;
  }
  const own = parsed?.message;
  const shown = typeof own === 'string' && own.trim() !== '' ? own : body;
  const flat = shown.replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, maxChars).join('');
}
