import { ApiStartError } from './configuration';
import { ProblemError } from './problems';

/** The name of the variable of the deployment that states the limit of the body of a request, in bytes. */
export const MAX_REQUEST_BODY_BYTES_VARIABLE = 'API_MAX_REQUEST_BODY_BYTES';

/**
 * The default limit of the body of a request, in bytes. A valid request of the contract is far below it: a topic has
 * at most 4,000 code points (16 KB in UTF-8 at most) and the other members are short. The limit stops a client that
 * sends an endless or a huge body before the process reads the body into its memory.
 */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 1_048_576;

/** The most that the deployment can configure. Above it, one request takes a large part of the memory of the process. */
export const MAX_CONFIGURABLE_REQUEST_BODY_BYTES = 16 * 1_048_576;

const BYTES = /^\d{1,9}$/;

/**
 * The limit of the body of a request in bytes, from the variable `API_MAX_REQUEST_BODY_BYTES` of the deployment.
 * An empty or missing variable gives the default. A value that is not an integer from 1 to
 * `MAX_CONFIGURABLE_REQUEST_BODY_BYTES` gives an `ApiStartError`: the message names the variable, and no value of a key.
 */
export function maxRequestBodyBytesOf(environment: Readonly<Record<string, string | undefined>>): number {
  const value = environment[MAX_REQUEST_BODY_BYTES_VARIABLE]?.trim();
  if (!value) return DEFAULT_MAX_REQUEST_BODY_BYTES;
  const number = Number(value);
  if (!BYTES.test(value) || !Number.isSafeInteger(number) || number < 1 || number > MAX_CONFIGURABLE_REQUEST_BODY_BYTES) {
    throw new ApiStartError(
      `Invalid ${MAX_REQUEST_BODY_BYTES_VARIABLE}: ${JSON.stringify(value)} is not an integer from 1 to ${MAX_CONFIGURABLE_REQUEST_BODY_BYTES}.`,
    );
  }
  return number;
}

export function payloadTooLarge(limitBytes: number): ProblemError {
  return new ProblemError(
    'payload_too_large',
    `The body of the request is above the limit of ${limitBytes} bytes. Send a smaller request.`,
    {},
    // The client can still be sending. A connection that closes after the answer ends that exchange at once.
    { Connection: 'close' },
  );
}

/**
 * `true` when the header `Content-Length` of the request states a body above the limit. A header that is not a
 * non-negative integer states no length: the server refuses that request before the handler runs.
 */
export function declaredAboveLimit(request: Request, limitBytes: number): boolean {
  const declared = request.headers.get('Content-Length')?.trim();
  if (declared === undefined || declared === '' || !/^\d+$/.test(declared)) return false;
  return Number(declared) > limitBytes;
}

/**
 * The request body of at most `limitBytes` bytes as a string, or a problem `payload_too_large` when the body is above
 * the limit. The reader counts the bytes as they arrive and stops at the limit: a body above the limit never sits in
 * the memory of the process as a whole, also when the request states no `Content-Length`.
 */
export async function readLimitedBody(request: Request, limitBytes: number): Promise<string> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limitBytes) {
      // The response can leave while the client still sends. The connection closes after the response.
      await reader.cancel().catch(() => undefined);
      throw payloadTooLarge(limitBytes);
    }
    chunks.push(value);
  }
  if (chunks.length === 0) return '';
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
