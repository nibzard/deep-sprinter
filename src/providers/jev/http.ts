import { z } from 'zod';
import { safeParseContract } from '../../service/validation/errors';
import { text } from '../../service/validation/primitives';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { TokenUsage } from '../usage';

/**
 * The answer of the provider to one request: the model that answered, the answer of each named question as the
 * provider stated it, and the tokens that the provider reported.
 */
export interface JevEnvelope {
  /** The name of the model that answered. It can differ from the alias of the request. */
  readonly model: string;
  readonly answers: Readonly<Record<string, unknown>>;
  /** `undefined` when the provider reported no count of tokens. */
  readonly usage: Readonly<TokenUsage> | undefined;
}

// The API can add a member to an answer, so the schema names only the members that the adapter reads.
const COUNT = z.int().nonnegative();
const EnvelopeSchema = z.object({
  model: text(64),
  answers: z.record(z.string(), z.unknown()),
  usage: z.object({ input_tokens: COUNT.optional(), output_tokens: COUNT.optional() }).optional(),
});

/**
 * Reads the body of an answer that has the status 200. Each other body gives an `invalid_response` error: without
 * the name of the model that answered, no threshold applies, and without an answer to each question the adapter has
 * no decision.
 */
export function readEnvelope(body: string, site: ProviderCallSite): JevEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch (cause) {
    throw new ProviderError('invalid_response', { ...site, detail: 'answer', message: 'The answer of the provider is not JSON.', cause });
  }
  const result = safeParseContract(EnvelopeSchema, value);
  if (!result.success) {
    const first = result.error.issues[0];
    const member = first.path === '' ? 'answer' : `answer.${first.path}`;
    throw new ProviderError('invalid_response', {
      ...site,
      detail: member,
      message: `The answer of the provider does not have the form that the API documents: ${result.error.message}`,
      cause: result.error,
    });
  }
  const { input_tokens: inputTokens, output_tokens: outputTokens } = result.data.usage ?? {};
  return Object.freeze({
    model: result.data.model,
    answers: result.data.answers,
    // The provider reports no tokens for a request that failed before the model ran.
    usage: inputTokens === undefined && outputTokens === undefined ? undefined : Object.freeze({ ...(inputTokens === undefined ? {} : { inputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }) }),
  });
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function statedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * The message of an answer with a status that is not a success. The provider states it in `detail`: a text, an object
 * with a message, or the list of the errors of a validation. Without a `detail`, the message is `message` or the start
 * of the body. The text is cut, because an error page can be long.
 */
export function failureTextOf(body: string, maxChars = 200): string {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    value = undefined;
  }
  const parsed = recordOf(value);
  const detail = parsed?.detail;
  const errors = Array.isArray(detail)
    ? detail.slice(0, 3).flatMap((item) => {
        const error = recordOf(item);
        const message = statedText(error?.msg);
        // The location of an error of a validation is a path, for example `body.state`.
        const location = Array.isArray(error?.loc) ? error.loc.map(String).join('.') : undefined;
        return message === undefined ? [] : [location === undefined || location === '' ? message : `${location}: ${message}`];
      })
    : [];
  const stated =
    statedText(detail) ??
    (errors.length > 0 ? errors.join('; ') : undefined) ??
    statedText(recordOf(detail)?.message) ??
    statedText(recordOf(detail)?.msg) ??
    // The live smoke of T034 on 2026-11-29 recorded `{"detail":{"error_type":"max_tokens_exceeded"}}`: a type and no message.
    statedText(recordOf(detail)?.error_type) ??
    // The body of an error of Perplexity is `{"error": {"message": "..."}}`.
    statedText(recordOf(parsed?.error)?.message) ??
    statedText(parsed?.error) ??
    statedText(parsed?.message) ??
    body;
  const flat = stated.replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, maxChars).join('');
}
