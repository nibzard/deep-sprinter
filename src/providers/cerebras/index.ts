import { safeParseContract } from '../../service/validation/errors';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller, type ProviderStated, type ProviderStreamSource } from '../call';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { CallContext, ResearchModel, TextModel, TextRequest } from '../index';
import {
  COMPLETE_FINISH_REASON,
  INCOMPLETE_ANSWER,
  RESEARCH_ROLE_LIMITS,
  createResearchModel,
  incompleteAnswerDefect,
  readAnswer,
  repairRequestOf,
  type GenerationMessage,
  type GenerationModel,
  type GenerationRequest,
  type RefusedAnswer,
} from '../generation';
import { ApiKeySchema, httpFailureCode, retryAfterMsOf, withoutSecret } from '../http';
import { errorTextOf } from '../parallel/http';
import { parseTextRequest } from '../requests';
import type { ReservationAmounts, TokenUsage } from '../usage';
import { WRITER_BUDGETS } from '../writing/limits';
import {
  CerebrasConfigurationSchema,
  MEASURED_CEREBRAS_CONFIGURATION,
  SCHEMA_NAME,
  chatBodyOf,
  costOf,
  effortOf,
  promptTokensOf,
  reservationOf,
  strictSchemaOf,
  textBodyOf,
  type CerebrasConfiguration,
} from './contract';
import { answerOf, createEventSplitter, createStreamAnswer, streamAnswerOf, streamChunkOf, type ModelAnswer } from './http';

export { CerebrasConfigurationSchema, MEASURED_CEREBRAS_CONFIGURATION, type CerebrasConfiguration } from './contract';

/**
 * The client that sends a request of the adapter. It has the signature of the client of the runtime. A test passes a
 * client that gives recorded answers.
 */
export type CerebrasTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

export interface CerebrasOptions extends ChatCompletionsOptions {
  /**
   * The key of the account of the provider. The adapter sends it in the header `authorization` and states it nowhere
   * else.
   */
  readonly apiKey: string;
}

/**
 * The options of a model on a server of the chat completions protocol. A server on this machine can need no key:
 * without `apiKey`, a request has no header `authorization`.
 */
export interface ChatCompletionsOptions {
  readonly apiKey?: string;
  /** Without it, the adapter uses `MEASURED_CEREBRAS_CONFIGURATION`. */
  readonly configuration?: CerebrasConfiguration;
  /** The attempt ledger. Without it, the adapter has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /**
   * The clock in UTC milliseconds. It is also the clock of the attempt ledger's caller. The adapter itself reads it
   * only for the delay of an HTTP date in the header `retry-after` of an answer that is not a success. Without it,
   * the adapter reads the system clock.
   */
  readonly now?: () => number;
  /** The client that sends a request. Without it, the adapter uses the client of the runtime. */
  readonly fetch?: CerebrasTransport;
}

/**
 * The research model of Cerebras (spec.md §5.1, §9): `plan`, `extract` and `analyze` on the hosted model
 * `qwen-3.8-27b`. `complete` is the same calls for each role of the table of limits, for a caller that needs one.
 * `streamText` is the call of a report writer (spec.md §5.3).
 */
export type CerebrasResearchModel = ChatCompletionsResearchModel<'cerebras'>;

/** A research model on a server of the chat completions protocol. `P` is the name of its adapter. */
export interface ChatCompletionsResearchModel<P extends string> extends ResearchModel, GenerationModel, TextModel {
  readonly provider: P;
  /** The model that answers, for example `qwen-3.8-27b`. */
  readonly model: string;
  readonly ledger: ProviderAttemptLedger;
}

const EVENT_STREAM = 'text/event-stream';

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
 * Makes the research model of Cerebras. Each HTTP request goes through the attempt ledger: the ledger gets the attempt
 * and its reservation before the adapter sends the request, and the outcome, the usage and the charge after the call.
 * A request sends the reasoning effort and the limit of the completion tokens of its role, and it asks for JSON that
 * agrees with a strict schema. When the answer of the model is incomplete, is not JSON or fails its check, the adapter
 * makes at most one repair, which is a second attempt with the limits of the first (spec.md §5.1). The call of a
 * report writer, `streamText`, asks for text and streams it, and it makes no repair. The adapter does
 * not retry: the scheduler decides on a new attempt (spec.md §7.2).
 */
export function createCerebrasResearchModel(options: CerebrasOptions): CerebrasResearchModel {
  return createChatCompletionsModel('cerebras', 'Cerebras', options, true);
}

/**
 * Makes a research model on a server of the chat completions protocol, with the rules of `createCerebrasResearchModel`.
 * `provider` is the name of the adapter for the attempt ledger and for errors, and `label` names the adapter in a
 * message. When `keyRequired` is `false`, a model without `apiKey` sends no header `authorization`.
 */
export function createChatCompletionsModel<P extends string>(
  provider: P,
  label: string,
  options: ChatCompletionsOptions,
  keyRequired: boolean,
): ChatCompletionsResearchModel<P> {
  const PROVIDER = provider;
  const CONFIGURE_SITE = { provider: PROVIDER, operation: 'configure' } as const satisfies ProviderCallSite;
  const TEXT_SITE = { provider: PROVIDER, operation: 'synthesize' } as const satisfies ProviderCallSite;
  const key = !keyRequired && options.apiKey === undefined ? { success: true as const, data: '' } : safeParseContract(ApiKeySchema, options.apiKey);
  if (!key.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.apiKey',
      message: `options.apiKey must be the key of the provider: ${key.error.message}`,
      sent: false,
    });
  }
  const checked = safeParseContract(CerebrasConfigurationSchema, options.configuration ?? MEASURED_CEREBRAS_CONFIGURATION);
  if (!checked.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.configuration',
      message: `The configuration of the ${label} adapter is not valid: ${checked.error.message}`,
      sent: false,
      cause: checked.error,
    });
  }
  const configuration = checked.data;
  const apiKey = key.data;
  const { prices } = configuration;
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });
  const transport: CerebrasTransport = options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
  const requestHeaders: Record<string, string> = apiKey === '' ? { 'content-type': 'application/json' } : { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };

  /** A call that reached no answer: the adapter could not connect, or the connection ended before the answer. */
  function unreachable(site: ProviderCallSite, cause: unknown): ProviderError {
    return new ProviderError('provider_unavailable', {
      ...site,
      detail: 'connection',
      message: withoutSecret(`The adapter could not reach the provider: ${describe(cause)}`, apiKey),
      cause,
    });
  }

  /**
   * Sends one request and gives the answer of the provider when it is a success. Each other outcome is a `ProviderError`:
   * the adapter could not connect, or the provider answered with a status that is not a success. The form of the body of
   * a success is that of the header `content-type` of the answer and not that of the configuration: an answer is a
   * stream of server-sent events when the provider says so.
   */
  async function send(site: ProviderCallSite, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await transport(configuration.endpoint, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal,
      });
    } catch (cause) {
      throw unreachable(site, cause);
    }
    if (response.ok) return response;
    let text: string;
    try {
      text = await response.text();
    } catch {
      // The status of an answer that is not a success is known. The call fails with that status also without a body.
      text = '';
    }
    const stated = errorTextOf(text);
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

  /** Sends one request and gives the whole body of the answer of the provider. */
  async function post(
    site: ProviderCallSite,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly streamed: boolean }> {
    const response = await send(site, body, signal);
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw unreachable(site, cause);
    }
    return { text, streamed: (response.headers.get('content-type') ?? '').includes(EVENT_STREAM) };
  }

  /** The charge of one answer from its tokens and the price list. The provider states no charge. */
  function chargeOf(usage: Readonly<TokenUsage> | undefined): number | undefined {
    if (usage === undefined) return undefined;
    return costOf(usage.inputTokens ?? 0, prices.tokens.input) + costOf(usage.outputTokens ?? 0, prices.tokens.output);
  }

  async function complete<T>(request: GenerationRequest<T>, context: CallContext): Promise<T> {
    const limit = RESEARCH_ROLE_LIMITS[request.role];
    const site = { provider: PROVIDER, operation: limit.operation } as const satisfies ProviderCallSite;
    // The provider answers 400 to a request without the name of its schema, and to a schema that breaks its rules. The
    // adapter states each defect before it sends, so that the call leaves no uncertain charge in the ledger.
    const name = safeParseContract(SCHEMA_NAME, request.schemaName);
    if (!name.success) {
      throw new ProviderError('adapter_error', {
        ...site,
        detail: 'request.schemaName',
        message: `request.schemaName must name the schema of the answer: ${name.error.message}`,
        sent: false,
      });
    }
    const schema = strictSchemaOf(request.schema, site);
    const effort = effortOf(configuration.efforts, request.role);
    // What the adapter found wrong in the answer that made the call fail. Only such a failure gets a repair.
    let refused: RefusedAnswer | undefined;

    /** Sends one request, with one attempt in the ledger, and gives the answer that `accept` of the request accepted. */
    const send = async (messages: readonly GenerationMessage[]): Promise<T> => {
      const body = chatBodyOf(configuration, effort, limit.maxCompletionTokens, messages, request.schemaName, schema);
      const reservation: Readonly<ReservationAmounts> = reservationOf(promptTokensOf(messages, schema), limit, prices);
      return caller(
        context,
        { ...site, model: configuration.model, request: body, reservation, timeoutMs: configuration.timeouts.completionMs },
        async (signal) => {
          const { text, streamed } = await post(site, body, signal);
          const answer = streamed ? streamAnswerOf(text, site) : answerOf(text, site);
          const read = readAnswer(answer, request.accept, limit.maxCompletionTokens);
          if (!read.ok) {
            refused = read;
            // The answer is incomplete or not usable. The provider charged for its tokens, so the error keeps them.
            throw new ProviderError('invalid_response', {
              ...site,
              detail: read.defect.detail,
              message: read.defect.message,
              usage: answer.usage,
              estimatedCostMicroUsd: chargeOf(answer.usage),
            });
          }
          return { value: read.value, usage: answer.usage, estimatedCostMicroUsd: chargeOf(answer.usage) };
        },
      );
    };

    try {
      return await send(request.messages);
    } catch (error) {
      if (refused === undefined || !(error instanceof ProviderError) || error.code !== 'invalid_response') throw error;
      return send(repairRequestOf(request, refused.answer, refused.defect).messages);
    }
  }

  /**
   * The call of a report writer (spec.md §5.3). The request sends the reasoning effort and the limit of the completion
   * tokens of the budgets of the mode, as each other request does, and no `response_format`. The request can state
   * its own limit of the completion tokens: the adapter then sends that limit, and the reservation of the call counts
   * it. The answer is a stream: the adapter gives the text of `delta.content` of each chunk as the chunk arrives. The
   * call makes no retry and no repair. An answer that ended before it was complete is an error after its last piece:
   * the finish reason `length` means that the draft is truncated.
   */
  async function* streamText(request: TextRequest, context: CallContext): AsyncGenerator<string, void, void> {
    const parsed = parseTextRequest(request, TEXT_SITE);
    const budget = parsed.maxCompletionTokens === undefined
      ? WRITER_BUDGETS[parsed.mode]
      : { ...WRITER_BUDGETS[parsed.mode], maxCompletionTokens: parsed.maxCompletionTokens };
    const site = TEXT_SITE;
    const body = textBodyOf(configuration, budget.effort, budget.maxCompletionTokens, parsed.messages);
    // The request has no schema, so the estimate of its prompt counts its messages and the fixed part of the prompt.
    const reservation = reservationOf(promptTokensOf(parsed.messages, {}), budget, prices);

    /** The error for an answer that is not complete. The provider charged for its tokens, so the error keeps them. */
    const incomplete = (answer: ModelAnswer): ProviderError =>
      new ProviderError('invalid_response', {
        ...site,
        detail: INCOMPLETE_ANSWER,
        message: incompleteAnswerDefect(answer.finishReason, budget.maxCompletionTokens).message,
        usage: answer.usage,
        estimatedCostMicroUsd: chargeOf(answer.usage),
      });
    /** What a complete answer stated: the tokens that the provider reported and the charge computed from them. */
    const stated = (answer: ModelAnswer): ProviderStated => ({
      ...(answer.usage === undefined ? {} : { usage: answer.usage }),
      ...(chargeOf(answer.usage) === undefined ? {} : { estimatedCostMicroUsd: chargeOf(answer.usage) }),
    });

    yield* caller.stream(
      context,
      { ...site, model: configuration.model, request: body, reservation, timeoutMs: configuration.timeouts.completionMs },
      async function* (signal): ProviderStreamSource<string> {
        const response = await send(site, body, signal);
        if (!(response.headers.get('content-type') ?? '').includes(EVENT_STREAM)) {
          // The provider sent one answer that is not a stream. The draft is that one piece.
          let text: string;
          try {
            text = await response.text();
          } catch (cause) {
            throw unreachable(site, cause);
          }
          // The text comes first, as in a stream: the error of an answer that is not complete comes after its last piece.
          const answer = answerOf(text, site);
          if (answer.content !== '') yield answer.content;
          if (answer.finishReason !== COMPLETE_FINISH_REASON) throw incomplete(answer);
          return stated(answer);
        }
        const reader = response.body?.getReader();
        if (reader === undefined) throw incomplete({ content: '', finishReason: undefined, usage: undefined });
        // The decoder keeps the bytes of a character that a part of the body cuts in two.
        const decoder = new TextDecoder();
        const splitter = createEventSplitter();
        const answer = createStreamAnswer();
        let index = 0;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            const events = done
              ? [...splitter.push(decoder.decode()), ...splitter.end()]
              : splitter.push(decoder.decode(value, { stream: true }));
            for (const event of events) {
              const chunk = streamChunkOf(event, site, index++);
              answer.add(chunk);
              // A chunk that states only its reasoning, its finish reason or its usage adds no text.
              if (chunk.content !== '') yield chunk.content;
            }
            if (done) break;
          }
        } catch (cause) {
          // The connection ended before the answer, or the signal of the call ended it. A chunk that is not valid is
          // an error of the answer: it states the position of that chunk.
          if (cause instanceof ProviderError) throw cause;
          throw unreachable(site, cause);
        } finally {
          // A consumer that stopped reading, or a call that ended, leaves the answer: the connection is free then.
          await reader.cancel().catch(() => undefined);
        }
        const result = answer.answer();
        if (result.finishReason !== COMPLETE_FINISH_REASON) throw incomplete(result);
        return stated(result);
      },
    );
  }

  const generation: GenerationModel = Object.freeze({ provider: PROVIDER, complete });
  return Object.freeze({
    provider: PROVIDER,
    model: configuration.model,
    ledger,
    complete,
    streamText,
    ...createResearchModel(generation),
  });
}
