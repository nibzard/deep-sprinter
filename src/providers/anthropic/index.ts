// ABOUTME: The adapter of Anthropic: a text model that writes the `sota` report on a frontier model of the Messages API.
// ABOUTME: Each request goes through the attempt ledger, which gets the reservation before the call and the tokens and the charge after it.
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller, type ProviderStreamSource } from '../call';
import { createEventSplitter } from '../cerebras/http';
import { ProviderError, type ProviderCallSite } from '../errors';
import { ApiKeySchema, httpFailureCode, retryAfterMsOf, withoutSecret } from '../http';
import type { ModelPrices } from '../../research/runs/presets';
import type { CallContext, TextModel, TextRequest } from '../index';
import { parseTextRequest } from '../requests';
import { WRITER_BUDGETS } from '../writing/limits';
import { WRITER_OPERATION } from '../writing/writer';
import { safeParseContract } from '../../service/validation/errors';
import {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_COMPLETION_MS,
  ANTHROPIC_ENDPOINT,
  ANTHROPIC_MODELS,
  ANTHROPIC_PROVIDER,
  anthropicModelPrices,
  promptTokensOf,
  reservationOf,
  selectedFrontierModel,
  textBodyOf,
} from './contract';
import { createMessageStream, readEvent, refusalTextOf } from './http';

export { ANTHROPIC_ENDPOINT, ANTHROPIC_MODELS, ANTHROPIC_PROVIDER, anthropicModelPrices, selectedFrontierModel } from './contract';

/**
 * The client that sends a request of the adapter. It has the signature of the client of the runtime. A test passes a
 * client that gives recorded answers.
 */
export type AnthropicTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

export interface AnthropicOptions {
  /**
   * The key of the account of the provider (`ANTHROPIC_API_KEY`). The adapter sends it in the header `x-api-key` and
   * states it nowhere else.
   */
  readonly apiKey: string;
  /** The model that answers, for example `claude-opus-5-5`. Its price is in `ANTHROPIC_MODEL_PRICES`. */
  readonly model: string;
  /** The attempt ledger. Without it, the adapter has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /**
   * The clock in UTC milliseconds. It is also the clock of the attempt ledger's caller. The adapter itself reads it
   * only for the delay of an HTTP date in the header `retry-after` of an answer that is not a success. Without it,
   * the adapter reads the system clock.
   */
  readonly now?: () => number;
  /** The client that sends a request. Without it, the adapter uses the client of the runtime. */
  readonly fetch?: AnthropicTransport;
}

/** The text model of Anthropic: the `sota` report writer of a deployment (spec.md §5.3). */
export interface AnthropicTextModel extends TextModel {
  readonly provider: typeof ANTHROPIC_PROVIDER;
  readonly ledger: ProviderAttemptLedger;
}

const EVENT_STREAM = 'text/event-stream';
const CONFIGURE_SITE = { provider: ANTHROPIC_PROVIDER, operation: 'configure' } as const satisfies ProviderCallSite;

/**
 * The messages of an error and of the errors that it names as their cause. The caller of the ledger keeps only the
 * message of an error, and a message such as "fetch failed" states its reason only in its cause.
 */
function describe(cause: unknown): string {
  const messages: string[] = [];
  let current: unknown = cause;
  while (current !== undefined && current !== null && messages.length < 5) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = (current as { cause?: unknown }).cause;
  }
  return messages.join('; ');
}

/**
 * Makes the text model of Anthropic. Each HTTP request goes through the attempt ledger: the ledger gets the attempt
 * and its reservation before the adapter sends the request, and the outcome, the tokens and the charge after the call.
 * The adapter computes the charge from the tokens that the provider states and the price of the model, because the
 * provider states no charge. The call makes no retry and no repair: the scheduler decides on a new attempt (spec.md
 * §7.2).
 *
 * A model whose price this build does not know stops the construction with an `adapter_error`, because the adapter can
 * state no reservation and no charge for it.
 */
export function createAnthropicTextModel(options: AnthropicOptions): AnthropicTextModel {
  const key = safeParseContract(ApiKeySchema, options.apiKey);
  if (!key.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.apiKey',
      message: `options.apiKey must be the key of the provider: ${key.error.message}`,
      sent: false,
    });
  }
  const known = anthropicModelPrices(selectedFrontierModel(options.model) ?? options.model);
  if (known === undefined) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.model',
      message: `options.model must name a model whose price this build knows: ${ANTHROPIC_MODELS.join(', ')}.`,
      sent: false,
    });
  }
  // A `const` with the type without `undefined`: a function that reads it needs no check.
  const prices: ModelPrices = known;
  const apiKey = key.data;
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });
  const transport: AnthropicTransport = options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
  const requestHeaders: Record<string, string> = { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_API_VERSION, 'content-type': 'application/json' };
  const site = { provider: ANTHROPIC_PROVIDER, operation: WRITER_OPERATION } as const satisfies ProviderCallSite;

  /** A call that reached no answer: the adapter could not connect, or the connection ended before the answer. */
  function unreachable(cause: unknown): ProviderError {
    return new ProviderError('provider_unavailable', {
      ...site,
      detail: 'connection',
      message: withoutSecret(`The adapter could not reach the provider: ${describe(cause)}`, apiKey),
      cause,
    });
  }

  /**
   * Sends one request and gives the answer of the provider when it is a success. Each other outcome is a `ProviderError`:
   * the adapter could not connect, or the provider answered with a status that is not a success. The message of the
   * error states the type and the message of the error of the provider.
   */
  async function send(body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await transport(ANTHROPIC_ENDPOINT, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body), signal });
    } catch (cause) {
      throw unreachable(cause);
    }
    if (response.ok) return response;
    let text: string;
    try {
      text = await response.text();
    } catch {
      // The status of an answer that is not a success is known. The call fails with that status also without a body.
      text = '';
    }
    const stated = refusalTextOf(text);
    const label = response.statusText === '' ? String(response.status) : `${response.status} ${response.statusText}`;
    // The adapter reads its clock for the delay of an HTTP date in `retry-after`, and for nothing else.
    const retryAfter = response.headers.get('retry-after');
    throw new ProviderError(httpFailureCode(response.status), {
      ...site,
      detail: 'response.status',
      message: withoutSecret(`The provider answered ${label}${stated === '' ? '.' : `: ${stated}`}`, apiKey),
      retryAfterMs: retryAfter === null ? undefined : retryAfterMsOf(retryAfter, now()),
    });
  }

  /**
   * The call of a report writer (spec.md §5.3). The request states the effort and the limit of the completion tokens of
   * the budgets of the mode. The request can state its own limit of the completion tokens: the adapter then sends that
   * limit, and the reservation of the call counts it. The answer is a stream of server-sent events: the adapter gives
   * the text of each `text_delta` as the event arrives. The call makes no retry and no repair. A message that ended
   * before it was complete is an error after its last piece.
   */
  async function* streamText(request: TextRequest, context: CallContext): AsyncGenerator<string, void, void> {
    const parsed = parseTextRequest(request, site);
    const budget = parsed.maxCompletionTokens === undefined
      ? WRITER_BUDGETS[parsed.mode]
      : { ...WRITER_BUDGETS[parsed.mode], maxCompletionTokens: parsed.maxCompletionTokens };
    const body = textBodyOf(options.model, budget.effort, budget.maxCompletionTokens, parsed.messages);
    const reservation = reservationOf(promptTokensOf(parsed.messages), budget.maxCompletionTokens, prices);

    yield* caller.stream(
      context,
      { ...site, model: options.model, request: body, reservation, timeoutMs: ANTHROPIC_COMPLETION_MS },
      async function* (signal): ProviderStreamSource<string> {
        const response = await send(body, signal);
        if (!(response.headers.get('content-type') ?? '').includes(EVENT_STREAM)) {
          // The call ends with no answer that the adapter can read, so the connection is free.
          await response.body?.cancel().catch(() => undefined);
          throw new ProviderError('invalid_response', { ...site, detail: 'answer', message: 'The provider sent its answer in a form that is not a stream.' });
        }
        const reader = response.body?.getReader();
        if (reader === undefined) throw new ProviderError('invalid_response', { ...site, detail: 'answer', message: 'The answer of the provider has no body.' });
        // The decoder keeps the bytes of a character that a part of the body cuts in two.
        const decoder = new TextDecoder();
        const splitter = createEventSplitter();
        const stream = createMessageStream(site);
        let index = 0;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            const events = done
              ? [...splitter.push(decoder.decode()), ...splitter.end()]
              : splitter.push(decoder.decode(value, { stream: true }));
            for (const data of events) {
              // An event of thinking, of the start of a block or of the usage adds no text.
              const text = stream.add(readEvent(data, site, index++));
              if (text !== '') yield text;
            }
            if (done) break;
          }
        } catch (cause) {
          // The connection ended before the answer, or the signal of the call ended it. An event that is not valid is
          // an error of the answer: it states the position of that event.
          if (cause instanceof ProviderError) throw cause;
          throw unreachable(cause);
        } finally {
          // A consumer that stopped reading, or a call that ended, leaves the answer: the connection is free then.
          await reader.cancel().catch(() => undefined);
        }
        return stream.answer(prices, budget.maxCompletionTokens);
      },
    );
  }

  return Object.freeze({ provider: ANTHROPIC_PROVIDER, model: options.model, ledger, streamText });
}
