import { safeParseContract } from '../../service/validation/errors';
import { text } from '../../service/validation/primitives';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller } from '../call';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { CallContext, ResearchModel } from '../index';
import {
  RESEARCH_ROLE_LIMITS,
  createResearchModel,
  readAnswer,
  repairRequestOf,
  type GenerationMessage,
  type GenerationModel,
  type GenerationRequest,
  type RefusedAnswer,
} from '../generation';
import { errorTextOf, httpFailureCode, retryAfterMsOf, withoutSecret } from '../parallel/http';
import type { ReservationAmounts, TokenUsage } from '../usage';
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
  type CerebrasConfiguration,
} from './contract';
import { answerOf, streamAnswerOf } from './http';

export { CerebrasConfigurationSchema, MEASURED_CEREBRAS_CONFIGURATION, type CerebrasConfiguration } from './contract';

/**
 * The client that sends a request of the adapter. It has the signature of the client of the runtime. A test passes a
 * client that gives recorded answers.
 */
export type CerebrasTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

export interface CerebrasOptions {
  /**
   * The key of the account of the provider. The adapter sends it in the header `authorization` and states it nowhere
   * else.
   */
  readonly apiKey: string;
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
 */
export interface CerebrasResearchModel extends ResearchModel, GenerationModel {
  readonly provider: 'cerebras';
  /** The model that answers, for example `qwen-3.8-27b`. */
  readonly model: string;
  readonly ledger: ProviderAttemptLedger;
}

const PROVIDER = 'cerebras';
const CONFIGURE_SITE = { provider: PROVIDER, operation: 'configure' } as const satisfies ProviderCallSite;
const EVENT_STREAM = 'text/event-stream';
// The key is the value of a header: visible ASCII only. The client refuses another character, and it removes a
// space at an end, which would change the key.
const API_KEY = text(4_096).refine((value) => /^[\x21-\x7e]+$/.test(value), 'a value of visible ASCII characters');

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
 * makes at most one repair, which is a second attempt with the limits of the first (spec.md §5.1). The adapter does
 * not retry: the scheduler decides on a new attempt (spec.md §7.2).
 */
export function createCerebrasResearchModel(options: CerebrasOptions): CerebrasResearchModel {
  const key = safeParseContract(API_KEY, options.apiKey);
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
      message: `The configuration of the Cerebras adapter is not valid: ${checked.error.message}`,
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
  const requestHeaders = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };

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
   * Sends one request and gives the body of the answer of the provider. The form of the body is that of the header
   * `content-type` of the answer and not that of the configuration: an answer is a stream of server-sent events when
   * the provider says so. Each other outcome is a `ProviderError`.
   */
  async function post(
    site: ProviderCallSite,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly streamed: boolean }> {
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
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      // The status of an answer that is not a success is known. The call fails with that status also without a body.
      if (response.ok) throw unreachable(site, cause);
      text = '';
    }
    if (response.ok) {
      return { text, streamed: (response.headers.get('content-type') ?? '').includes(EVENT_STREAM) };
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
        { ...site, model: configuration.model, reservation, timeoutMs: configuration.timeouts.completionMs },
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

  const generation: GenerationModel = Object.freeze({ provider: PROVIDER, complete });
  return Object.freeze({
    provider: PROVIDER,
    model: configuration.model,
    ledger,
    complete,
    ...createResearchModel(generation),
  });
}
