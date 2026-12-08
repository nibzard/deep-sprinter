// ABOUTME: Reads the answers of the Messages API: the stream of server-sent events (the text of each event, the tokens and the end of the message) and the body of an error.
// ABOUTME: The adapter of Anthropic gives the data of each event to `readEvent`, collects the events with `createMessageStream` and reads an error with `refusalTextOf`.
import { z } from 'zod';
import { costOf } from '../cerebras/contract';
import type { ModelPrices } from '../../research/runs/presets';
import { safeParseContract } from '../../service/validation/errors';
import { ProviderError, type ProviderCallSite } from '../errors';
import { startOfBody } from '../http';
import type { ProviderStated } from '../call';
import type { TokenUsage } from '../usage';

/**
 * How the Messages API states that a message is complete. Each other stop reason means that the message ended before it
 * was complete: `max_tokens` at the limit of the completion tokens, and `refusal` when the model refused to write.
 */
export const COMPLETE_STOP_REASON = 'end_turn';
/** The `detail` of the error for a message that ended before it was complete. */
export const INCOMPLETE_MESSAGE = 'answer.stop_reason';

/** The code of the error for a type of error that an event of the stream states. A type that is not in the table is `provider_unavailable`: the provider accepted the request and its stream failed. */
const CODES_OF_ERROR_TYPES: Readonly<Record<string, ProviderError['code']>> = Object.freeze({
  invalid_request_error: 'provider_rejected',
  authentication_error: 'authentication_failed',
  billing_error: 'provider_rejected',
  permission_error: 'authentication_failed',
  not_found_error: 'provider_rejected',
  request_too_large: 'provider_rejected',
  rate_limit_error: 'rate_limited',
  api_error: 'provider_unavailable',
  overloaded_error: 'provider_unavailable',
});

// The API can add a member to an event, so each schema here names only the members that the adapter reads.
const COUNT = z.int().nonnegative();
const UsageSchema = z.object({
  input_tokens: COUNT.optional(),
  output_tokens: COUNT.optional(),
  cache_read_input_tokens: COUNT.optional(),
  cache_creation_input_tokens: COUNT.optional(),
});
const EventSchema = z.object({
  type: z.string().max(64),
  message: z.object({ usage: UsageSchema.optional() }).optional(),
  delta: z.object({ type: z.string().max(64).optional(), stop_reason: z.string().max(64).nullish(), text: z.string().optional() }).optional(),
  usage: UsageSchema.optional(),
  error: z.object({ type: z.string().max(64).optional(), message: z.string().optional() }).optional(),
});
const ErrorBodySchema = z.object({ error: z.object({ type: z.string().max(64).optional(), message: z.string().optional() }).optional() });
type ReportedUsage = z.output<typeof UsageSchema>;
type ReportedEvent = z.output<typeof EventSchema>;

/**
 * The usage that an event states, and no other count. The event `message_start` states the input tokens. Its count of
 * the output tokens is the count at the start of the message, so the adapter does not read it: the event
 * `message_delta` states the count of the output tokens at the end of the message.
 */
function usageOf(reported: ReportedUsage | undefined, part: 'input' | 'output'): Readonly<TokenUsage> | undefined {
  if (reported === undefined) return undefined;
  if (part === 'output') return reported.output_tokens === undefined ? undefined : Object.freeze({ outputTokens: reported.output_tokens });
  if (reported.input_tokens === undefined && reported.cache_read_input_tokens === undefined) return undefined;
  return Object.freeze({
    ...(reported.input_tokens === undefined ? {} : { inputTokens: reported.input_tokens }),
    ...(reported.cache_read_input_tokens === undefined ? {} : { cacheReadTokens: reported.cache_read_input_tokens }),
  });
}

/**
 * The text of the body of an answer that is not a success: the type and the message of the error of the provider, or the
 * start of the body. The start is at most `maxChars` code points, because an error page can be long.
 */
export function refusalTextOf(body: string, maxChars = 200): string {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    value = undefined;
  }
  const result = safeParseContract(ErrorBodySchema, value);
  const { type, message } = result.success ? (result.data.error ?? {}) : {};
  if (message === undefined || message.trim() === '') return startOfBody(body, maxChars);
  return type === undefined || type.trim() === '' ? message : `${type}: ${message}`;
}

/** What one event of a stream states that the adapter reads. */
export interface StreamEvent {
  readonly type: string;
  /** The text of a `text_delta`. Empty for each other event. */
  readonly text: string;
  /** The tokens that the event states. `undefined` when it states none. */
  readonly usage: Readonly<TokenUsage> | undefined;
  /** The stop reason that the event states. `undefined` when it states none. */
  readonly stopReason: string | undefined;
}

/**
 * Reads the data of one event of a stream of server-sent events. An event that is not JSON, or that does not have the
 * form that the API documents, gives an `invalid_response` error that states the position of the event. An event of the
 * type `error` gives the error of its type.
 */
export function readEvent(data: string, site: ProviderCallSite, index: number): StreamEvent {
  const detail = `answer.stream[${index}]`;
  let value: unknown;
  try {
    value = JSON.parse(data) as unknown;
  } catch (cause) {
    throw new ProviderError('invalid_response', { ...site, detail, message: 'An event of the stream of the provider is not JSON.', cause });
  }
  const result = safeParseContract(EventSchema, value);
  if (!result.success) {
    const path = result.error.issues[0]?.path;
    throw new ProviderError('invalid_response', {
      ...site,
      detail: path === undefined || path === '' ? detail : `${detail}.${path}`,
      message: `An event of the stream of the provider does not have the form that the API documents: ${result.error.message}`,
      cause: result.error,
    });
  }
  const event: ReportedEvent = result.data;
  if (event.type === 'error') {
    const type = event.error?.type;
    throw new ProviderError(type === undefined || !Object.hasOwn(CODES_OF_ERROR_TYPES, type) ? 'provider_unavailable' : CODES_OF_ERROR_TYPES[type], {
      ...site,
      detail: `${detail}.error`,
      message: `The provider stated an error in its stream${type === undefined ? '' : ` of the type "${type}"`}${event.error?.message === undefined ? '.' : `: ${event.error.message}`}`,
    });
  }
  const usage = usageOf(event.type === 'message_start' ? event.message?.usage : event.type === 'message_delta' ? event.usage : undefined, event.type === 'message_delta' ? 'output' : 'input');
  return Object.freeze({
    type: event.type,
    text: event.type === 'content_block_delta' && event.delta?.type === 'text_delta' ? (event.delta.text ?? '') : '',
    usage,
    stopReason: event.type === 'message_delta' ? (event.delta?.stop_reason ?? undefined) : undefined,
  });
}

/** The stream of one message while the adapter reads it. */
export interface MessageStream {
  /** Adds one event and gives the text that it adds to the message. Empty for an event that adds no text. */
  add(event: StreamEvent): string;
  /**
   * The message when the body of the stream ended. The message must end with the event `message_stop` and with the stop
   * reason `end_turn`. Each other end is an `invalid_response` error. The error keeps the tokens and the charge when the
   * provider stated both counts: a stream that ended before its usage states no charge, so the ledger keeps the
   * reservation of the call as an uncertain charge. `maxCompletionTokens` is the limit of the completion tokens of the
   * request, for the message of an answer that stopped at that limit.
   */
  answer(prices: ModelPrices, maxCompletionTokens: number): ProviderStated;
}

/**
 * Collects the events of one stream of the Messages API into one message. The input tokens come with the event
 * `message_start`, the text comes with each `text_delta`, and the stop reason and the output tokens come with the event
 * `message_delta` before `message_stop`. The text of a block of thinking is not the text of the message.
 */
export function createMessageStream(site: ProviderCallSite): MessageStream {
  let text = '';
  let inputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let outputTokens: number | undefined;
  let stopReason: string | undefined;
  let stopped = false;
  return {
    add(event): string {
      if (event.type === 'message_stop') stopped = true;
      if (event.usage !== undefined) {
        inputTokens = event.usage.inputTokens ?? inputTokens;
        cacheReadTokens = event.usage.cacheReadTokens ?? cacheReadTokens;
        outputTokens = event.usage.outputTokens ?? outputTokens;
      }
      if (event.stopReason !== undefined) stopReason = event.stopReason;
      text += event.text;
      return event.text;
    },
    answer(prices, maxCompletionTokens) {
      const stated = (): Readonly<TokenUsage> | undefined =>
        inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined
          ? undefined
          : Object.freeze({
              ...(inputTokens === undefined ? {} : { inputTokens }),
              ...(outputTokens === undefined ? {} : { outputTokens }),
              ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
            });
      // The tokens that a cache read states cost less than the other input tokens. The estimate counts them at the
      // price of the input tokens, so that it stays above the charge of the provider.
      const chargeOf = (usage: Readonly<TokenUsage> | undefined): number | undefined =>
        usage === undefined ? undefined : costOf((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0), prices.input) + costOf(usage.outputTokens ?? 0, prices.output);
      const incomplete = (message: string): ProviderError => {
        // The error keeps the usage only when the provider stated the two counts. One count alone makes an estimate
        // that is lower than the charge.
        const usage = inputTokens !== undefined && outputTokens !== undefined ? stated() : undefined;
        const estimatedCostMicroUsd = chargeOf(usage);
        return new ProviderError('invalid_response', {
          ...site,
          detail: INCOMPLETE_MESSAGE,
          message,
          ...(usage === undefined ? {} : { usage, estimatedCostMicroUsd }),
        });
      };
      if (!stopped) {
        throw incomplete('The answer of the model is incomplete: the provider ended the stream before the message ended.');
      }
      if (stopReason !== COMPLETE_STOP_REASON) {
        throw incomplete(
          stopReason === undefined
            ? 'The answer of the model is incomplete: the provider stated no stop reason.'
            : stopReason === 'max_tokens'
              ? `The answer of the model is incomplete: it stopped at the limit of ${maxCompletionTokens} completion tokens.`
              : stopReason === 'refusal'
                ? 'The answer of the model is incomplete: the model refused to write it.'
                : `The answer of the model is incomplete: the provider ended it with the stop reason "${stopReason}".`,
        );
      }
      // An answer that ended with no usage states no charge, and the ledger keeps the reservation as an uncertain charge.
      const usage = stated();
      const estimatedCostMicroUsd = chargeOf(usage);
      return { ...(usage === undefined ? {} : { usage }), ...(estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd }) };
    },
  };
}
