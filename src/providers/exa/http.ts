import { startOfBody } from '../http';

function recordOf(value: unknown): Record<string, unknown> | undefined {
  const isRecord = typeof value === 'object' && value !== null && !Array.isArray(value);
  return isRecord ? (value as Record<string, unknown>) : undefined;
}

/**
 * The message of an error answer. The envelope of the provider states a message in `error` and a tag in `tag`. The
 * message and the tag are cut, because an error page can be long. An answer with no message gives the start of its
 * body.
 */
export function errorTextOf(body: string, maxChars = 200): string {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    value = undefined;
  }
  const record = recordOf(value);
  const message = record?.error;
  if (typeof message === 'string' && message.trim() !== '') {
    const stated = startOfBody(message, maxChars);
    const tag = record?.tag;
    return typeof tag === 'string' && tag.trim() !== '' ? `${stated} (tag ${startOfBody(tag, 64)})` : stated;
  }
  return startOfBody(body, maxChars);
}
