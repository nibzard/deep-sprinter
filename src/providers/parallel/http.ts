import { startOfBody } from '../http';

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
  return startOfBody(shown, maxChars);
}
