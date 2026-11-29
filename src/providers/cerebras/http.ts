import { z } from 'zod';
import { safeParseContract } from '../../service/validation/errors';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { TokenUsage } from '../usage';

/**
 * The answer of the provider to one request of the chat completions: the text that the model wrote for the caller, how
 * the answer ended, and the tokens that the provider reported. It has no reasoning of the model: the adapter reads
 * no other member of a message (spec.md §5.1).
 */
export interface ModelAnswer {
  /** The text of the answer of the model. Empty when the model wrote none. */
  readonly content: string;
  /**
   * The `finish_reason` of the provider. `stop` for a complete answer. `length` for an answer that stopped at the limit
   * of the completion tokens. `undefined` when the provider stated none.
   */
  readonly finishReason: string | undefined;
  /** The tokens that the provider reported. `undefined` when it reported none. */
  readonly usage: Readonly<TokenUsage> | undefined;
}

// The API can add a member to an answer, for example `reasoning` in a message of the model. So each schema here
// names only the members that the adapter reads, and it drops each other member.
const COUNT = z.int().nonnegative();
const FINISH_REASON = z.string().max(64).nullish();

const UsageSchema = z.object({
  prompt_tokens: COUNT.optional(),
  completion_tokens: COUNT.optional(),
  prompt_tokens_details: z.object({ cached_tokens: COUNT.optional() }).optional(),
  completion_tokens_details: z.object({ reasoning_tokens: COUNT.optional() }).optional(),
});
const MessageSchema = z.object({ content: z.string().nullish() });
const ChoiceSchema = z.object({ message: MessageSchema.optional(), finish_reason: FINISH_REASON });
// A chunk of a stream states its text in `delta`, as T004 read it. The last chunk can have no choice and only the usage.
const ChunkChoiceSchema = z.object({ delta: MessageSchema.optional(), finish_reason: FINISH_REASON });
const CompletionSchema = z.object({ choices: z.array(ChoiceSchema).min(1), usage: UsageSchema.optional() });
const ChunkSchema = z.object({ choices: z.array(ChunkChoiceSchema).optional(), usage: UsageSchema.optional() });

type Usage = z.output<typeof UsageSchema>;
type Choice = z.output<typeof ChoiceSchema>;
type ChunkChoice = z.output<typeof ChunkChoiceSchema>;

function invalidResponse(site: ProviderCallSite, detail: string, message: string, cause?: unknown): ProviderError {
  return new ProviderError('invalid_response', { ...site, detail, message, cause });
}

/** The body of an answer as JSON that agrees with `schema`. Each other body gives an `invalid_response` error. */
function parsed<T>(schema: z.ZodType<T>, body: string, site: ProviderCallSite, detail: string): T {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch (cause) {
    throw invalidResponse(site, detail, 'The answer of the provider is not JSON.', cause);
  }
  const result = safeParseContract(schema, value);
  if (result.success) return result.data;
  const path = result.error.issues[0]?.path;
  throw invalidResponse(
    site,
    path === undefined || path === '' ? detail : `${detail}.${path}`,
    `The answer of the provider does not have the form that the API documents: ${result.error.message}`,
    result.error,
  );
}

function usageOf(reported: Usage | undefined): Readonly<TokenUsage> | undefined {
  if (reported === undefined) return undefined;
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = reported;
  // The provider reports no tokens for a request that failed before the model ran.
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const cacheReadTokens = reported.prompt_tokens_details?.cached_tokens;
  const reasoningTokens = reported.completion_tokens_details?.reasoning_tokens;
  return Object.freeze({
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    // The reasoning tokens are a part of the completion tokens, not an addition to them.
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  });
}

/** The body of one answer that is not a stream. The request has one message, so the provider makes one choice. */
export function answerOf(body: string, site: ProviderCallSite): ModelAnswer {
  const completion = parsed(CompletionSchema, body, site, 'answer');
  // The schema needs at least one choice.
  const choice = completion.choices[0] as Choice;
  return Object.freeze({
    content: choice.message?.content ?? '',
    finishReason: choice.finish_reason ?? undefined,
    usage: usageOf(completion.usage),
  });
}

const STREAM_END = '[DONE]';

/** The data of each event of a body of server-sent events. A comment and a field of another name give no data. */
function sseDataOf(body: string): string[] {
  const events: string[] = [];
  let pending: string[] = [];
  const flush = (): void => {
    // An event with no line of data, or with blank data only, gives nothing.
    if (pending.some((data) => data.trim() !== '')) events.push(pending.join('\n'));
    pending = [];
  };
  // A stream can end a line with LF, with CRLF or with CR.
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      const data = line.slice('data:'.length).replace(/^ /, '');
      // The last event can have no empty line before the end of the stream.
      if (data === STREAM_END) {
        flush();
        break;
      }
      pending.push(data);
    }
  }
  // The last event can have no empty line after it.
  flush();
  return events;
}

/**
 * The body of one answer that the provider sent as a stream of server-sent events. Each event is a chunk in the form
 * of an answer. The text of the answer is the concatenation of the content of its chunks. The finish reason is that
 * of the last chunk that states one, and the usage is that of the last chunk that states one.
 */
export function streamAnswerOf(body: string, site: ProviderCallSite): ModelAnswer {
  let content = '';
  let finishReason: string | undefined;
  let usage: Readonly<TokenUsage> | undefined;
  for (const [index, event] of sseDataOf(body).entries()) {
    const chunk = parsed(ChunkSchema, event, site, `answer.stream[${index}]`);
    // The request has one message, so each chunk has at most one choice.
    const choice: ChunkChoice | undefined = chunk.choices?.[0];
    if (choice !== undefined) {
      content += choice.delta?.content ?? '';
      finishReason = choice.finish_reason ?? finishReason;
    }
    const stated = usageOf(chunk.usage);
    if (stated !== undefined) usage = stated;
  }
  return Object.freeze({ content, finishReason, usage });
}
