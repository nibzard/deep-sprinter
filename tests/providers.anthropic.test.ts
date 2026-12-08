import { describe, expect, test } from 'bun:test';
import { ANTHROPIC_MODEL_PRICES } from '../src/research/runs/presets';
import {
  InMemoryProviderAttemptLedger,
  ProviderError,
  WRITER_BUDGETS,
  WRITER_SYSTEM,
  createAnthropicTextModel,
  type AnthropicTextModel,
  type AnthropicTransport,
  type CallContext,
  type ProviderAttempt,
  type TextRequest,
} from '../src/providers/index';
import {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_COMPLETION_MS,
  ANTHROPIC_ENDPOINT,
  ANTHROPIC_MODELS,
  ANTHROPIC_PROVIDER,
  promptTokensOf,
  reservationOf,
  textBodyOf,
} from '../src/providers/anthropic/contract';

// The adapter of Anthropic (spec.md §5.3). No test reaches a network. A client that the test gives answers each request
// with a stream that the test writes. The streams have the form of the stream of server-sent events of the Messages API.
// No test has a real key, and no recording of the provider exists: the first measurement of the adapter is the first
// run that a deployment makes with a key.

const RUN_ID = 'run_anthropic_test';
/** A clock that does not move: 2026-12-08T03:00:00.000Z. */
const NOW_MS = Date.UTC(2026, 11, 8, 3);
// The position of the key of an account. No test has a real key.
const API_KEY = 'test-key-not-a-secret';
const MODEL = 'claude-opus-5-5';
const PRICES = ANTHROPIC_MODEL_PRICES[MODEL];
if (PRICES === undefined) throw new Error('The price table states the model of the tests.');
const STREAM_TYPE = 'text/event-stream; charset=utf-8';
const MESSAGES = [{ role: 'system' as const, content: WRITER_SYSTEM }, { role: 'user' as const, content: 'Write the report.' }];
const REQUEST: TextRequest = { task: 'report', mode: 'fast', messages: MESSAGES };
const DRAFT = ['# The toll of the Golden Gate Bridge', 'A two-axle vehicle pays $9.75 [S1].'];
const LIMIT = WRITER_BUDGETS.fast.maxCompletionTokens;
/** The count of the input tokens and the count of the output tokens that the answer of a test states. */
const INPUT_TOKENS = 2_000;
const OUTPUT_TOKENS = 120;

function context(overrides: Partial<CallContext> = {}): CallContext {
  return { runId: RUN_ID, taskId: 'task_synthesis', traceId: 'trace_1', deadlineMs: NOW_MS + 60_000, reservationId: 'reservation_1', signal: new AbortController().signal, ...overrides };
}

/** The estimate of the adapter of the input tokens of a text: one token for two ASCII characters, and 2 tokens for each other character. */
function estimateOf(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const character of text) {
    if (character.charCodeAt(0) < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 2) + other * 2;
}

/** The error of a call that must fail. The call must throw a `ProviderError` and no other error. */
async function rejectionOf(call: () => unknown | Promise<unknown>): Promise<ProviderError> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof ProviderError)) throw new Error(`The call threw ${String(error)} and not a ProviderError.`);
    return error;
  }
  throw new Error('The call did not fail.');
}

/** The error of a construction that must fail. The construction must throw a `ProviderError` and no other error. */
function refusalOf(make: () => unknown): ProviderError {
  try {
    make();
  } catch (error) {
    if (!(error instanceof ProviderError)) throw new Error(`The construction threw ${String(error)} and not a ProviderError.`);
    return error;
  }
  throw new Error('The construction did not fail.');
}

/** The charge of `tokens` tokens at a price per million tokens, in whole micro-USD. */
const costOf = (tokens: number, microUsdPerMillion: number): number => Math.ceil((tokens * microUsdPerMillion) / 1_000_000);
/** The reservation of the call of the tests: its prompt and the limit of the completion tokens of Fast. */
const RESERVATION = reservationOf(promptTokensOf(MESSAGES), LIMIT, PRICES);
/** The charge of the answer of a test with `output` output tokens: the input tokens at $4 for a million, and the output tokens at $20 for a million. */
const chargeOfAnswer = (output: number): number => costOf(INPUT_TOKENS, 4_000_000) + costOf(output, 20_000_000);

interface Usage {
  readonly input?: number;
  readonly cacheRead?: number;
  readonly output?: number;
}

/**
 * The events of one complete answer: a block of thinking, then a block of text with each piece of the draft. The
 * event `message_start` states the input tokens and the count of the output tokens at the start of the message.
 */
function answerOf(pieces: readonly string[], usage: Usage = {}): unknown[] {
  return [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: usage.input ?? INPUT_TOKENS, cache_read_input_tokens: usage.cacheRead ?? 0, output_tokens: 1 } } },
    { type: 'ping' },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'The instructions ask for a report with citations.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'ErUBCkYIBRgCIkD3' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    ...pieces.map((text) => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })),
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output ?? OUTPUT_TOKENS } },
    { type: 'message_stop' },
  ];
}

/** The events of an answer that the `stopReason` ends, before the event `message_stop`. */
function endedBy(stopReason: string, output: number): unknown[] {
  return [...answerOf([]).filter((event) => (event as { type: string }).type !== 'message_delta' && (event as { type: string }).type !== 'message_stop'), { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: output } }, { type: 'message_stop' }];
}

/** The body of a stream of server-sent events: each event states its type, then its data as JSON. */
function bodyOf(events: readonly unknown[]): string {
  return events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

interface Sent {
  readonly endpoint: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

/** A client that gives each request to `reply`. It keeps what each request sent. */
function network(reply: (sent: Sent) => Response | Promise<Response>): { fetch: AnthropicTransport; seen: Sent[] } {
  const seen: Sent[] = [];
  const client = async (endpoint: string, init: RequestInit): Promise<Response> => {
    const sent: Sent = { endpoint, method: init.method, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) as Record<string, unknown> };
    seen.push(sent);
    return reply(sent);
  };
  return { fetch: client, seen };
}

/** A stream of server-sent events as the answer of the provider. A part of the body has `chunkBytes` bytes. */
function streamOf(events: readonly unknown[], options: { readonly chunkBytes?: number; readonly contentType?: string; readonly status?: number } = {}): Response {
  const bytes = new TextEncoder().encode(bodyOf(events));
  const chunkBytes = options.chunkBytes ?? 7;
  const body = new ReadableStream<Uint8Array>({
    start(controller): void {
      for (let at = 0; at < bytes.length; at += chunkBytes) controller.enqueue(bytes.subarray(at, at + chunkBytes));
      controller.close();
    },
  });
  return new Response(body, { status: options.status ?? 200, headers: { 'content-type': options.contentType ?? STREAM_TYPE } });
}

/** The answer of the provider to a request that it refuses: the type and the message of the error, with the status. */
function refused(status: number, type = 'invalid_request_error', headers: Record<string, string> = {}): Response {
  return Response.json({ type: 'error', error: { type, message: 'The request has a defect.' } }, { status, headers });
}

const modelOf = (fetch: AnthropicTransport, now: () => number = () => NOW_MS, ledger = new InMemoryProviderAttemptLedger()): AnthropicTextModel =>
  createAnthropicTextModel({ apiKey: API_KEY, model: MODEL, ledger, now, fetch });

async function piecesOf(model: AnthropicTextModel, request: TextRequest = REQUEST, own: CallContext = context()): Promise<string[]> {
  const pieces: string[] = [];
  for await (const piece of model.streamText(request, own)) pieces.push(piece);
  return pieces;
}

/** Reads the stream of one call and gives its pieces and its error. The call must fail. */
async function failingPiecesOf(model: AnthropicTextModel, own: CallContext = context()): Promise<{ pieces: string[]; error: ProviderError }> {
  const pieces: string[] = [];
  const error = await rejectionOf(async () => {
    for await (const piece of model.streamText(REQUEST, own)) pieces.push(piece);
  });
  return { pieces, error };
}

describe('the adapter of Anthropic: the request', () => {
  test('sends the messages of the report writer to the Messages API with the effort and the limit of the mode', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT)));
    const model = modelOf(remote.fetch);
    await piecesOf(model, REQUEST, context());
    await piecesOf(model, { ...REQUEST, mode: 'deep' }, context());
    await piecesOf(model, { ...REQUEST, maxCompletionTokens: 4_096 }, context());
    expect(remote.seen.map(({ endpoint, method }) => [endpoint, method])).toEqual([[ANTHROPIC_ENDPOINT, 'POST'], [ANTHROPIC_ENDPOINT, 'POST'], [ANTHROPIC_ENDPOINT, 'POST']]);
    // The key is in the header `x-api-key`, and in no other member of the request.
    for (const sent of remote.seen) {
      expect(Object.fromEntries(sent.headers)).toEqual({ 'x-api-key': API_KEY, 'anthropic-version': ANTHROPIC_API_VERSION, 'content-type': 'application/json' });
      expect(JSON.stringify(sent.body)).not.toContain(API_KEY);
    }
    const base = {
      model: MODEL,
      max_tokens: LIMIT,
      stream: true,
      system: WRITER_SYSTEM,
      messages: [{ role: 'user', content: 'Write the report.' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    };
    expect(remote.seen.map(({ body }) => body)).toEqual([base, { ...base, output_config: { effort: 'medium' } }, { ...base, max_tokens: 4_096 }]);
    expect(remote.seen[0]?.body).toEqual(textBodyOf(MODEL, WRITER_BUDGETS.fast.effort, WRITER_BUDGETS.fast.maxCompletionTokens, MESSAGES));
  });

  test('sends nothing before the consumer asks for the first piece', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT)));
    const ledger = new InMemoryProviderAttemptLedger();
    const model = modelOf(remote.fetch, () => NOW_MS, ledger);
    const pieces = model.streamText(REQUEST, context());
    expect([remote.seen.length, (await ledger.listAttempts(RUN_ID)).length]).toEqual([0, 0]);
    await pieces.next();
    expect([remote.seen.length, (await ledger.listAttempts(RUN_ID)).length]).toEqual([1, 1]);
    await pieces.return(undefined);
  });

  test('states the model, the reservation and the time limit of the call to the ledger before it sends', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT)));
    const ledger = new InMemoryProviderAttemptLedger();
    const model = modelOf(remote.fetch, () => NOW_MS, ledger);
    await piecesOf(model, REQUEST, context({ deadlineMs: NOW_MS + 10_000 }));
    // The estimate of the prompt counts the form of the request, a mark for each message and the estimate of the text of each message.
    const promptTokens = promptTokensOf(MESSAGES);
    expect(promptTokens).toBe(128 + 8 * 2 + estimateOf(WRITER_SYSTEM) + estimateOf('Write the report.'));
    expect(RESERVATION).toEqual({ costMicroUsd: costOf(promptTokens, 4_000_000) + costOf(LIMIT, 20_000_000), requests: 1, inputTokens: promptTokens, outputTokens: LIMIT });
    const attempts: ProviderAttempt[] = await ledger.listAttempts(RUN_ID);
    expect(attempts).toMatchObject([{ provider: 'anthropic', operation: 'synthesize', model: MODEL, status: 'succeeded', reservationId: 'reservation_1', reservation: RESERVATION, timeoutMs: 10_000 }]);
    expect(attempts[0]?.startedAtMs).toBe(NOW_MS);
    // The time limit of the adapter ends a call whose stage has more time. The call is in another task, so the ledger
    // does not answer it from the answer of the first call.
    await piecesOf(model, REQUEST, context({ taskId: 'task_synthesis_again', traceId: 'trace_2', deadlineMs: NOW_MS + 600_000, reservationId: 'reservation_2' }));
    expect((await ledger.listAttempts(RUN_ID))[1]).toMatchObject({ taskId: 'task_synthesis_again', timeoutMs: ANTHROPIC_COMPLETION_MS });
  });

  test('a repeated call with the same request in the same task makes no attempt, and gives the answer that the ledger keeps', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT)));
    const ledger = new InMemoryProviderAttemptLedger();
    const model = modelOf(remote.fetch, () => NOW_MS, ledger);
    expect(await piecesOf(model)).toEqual(DRAFT);
    expect(await piecesOf(model)).toEqual(DRAFT);
    // The request reached the provider once.
    expect([remote.seen.length, (await ledger.listAttempts(RUN_ID)).length]).toEqual([1, 1]);
  });
});

describe('the adapter of Anthropic: the answer', () => {
  test('streams the text of each piece that the model writes as the event arrives, and not its reasoning', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT)));
    expect(await piecesOf(modelOf(remote.fetch))).toEqual(DRAFT);
    expect(await piecesOf(modelOf(network(() => streamOf(answerOf([], { output: 40 }))).fetch))).toEqual([]);
    // A piece of text that is empty adds nothing, and it gives no piece.
    const empty = network(() => streamOf(answerOf(['', ...DRAFT, ''])));
    expect(await piecesOf(modelOf(empty.fetch))).toEqual(DRAFT);
  });

  test('records the tokens that the provider stated and the charge at the prices of the model', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT, { input: 1_000, cacheRead: 500, output: 30 })));
    const ledger = new InMemoryProviderAttemptLedger();
    await piecesOf(modelOf(remote.fetch, () => NOW_MS, ledger));
    // The tokens that a cache read states cost less than the other input tokens at the provider. The estimate counts
    // them at the price of the input tokens, so that it stays above the charge of the provider.
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([
      { status: 'succeeded', usage: { inputTokens: 1_000, cacheReadTokens: 500, outputTokens: 30 }, charge: { kind: 'estimated', costMicroUsd: costOf(1_500, 4_000_000) + costOf(30, 20_000_000) } },
    ]);
  });

  test('reads the pieces whole when a part of the body cuts a character or a line break in two', async () => {
    // The draft has the character U+20AC, which has three bytes in UTF-8. The line breaks of the body are those of Windows.
    const draft = ['The district states 9.75 \u{20AC} [S1].', ' A second piece.'];
    const bytes = new TextEncoder().encode(bodyOf(answerOf(draft)).replace(/\n/g, '\r\n'));
    const euro = bytes.indexOf(0xe2);
    const lineBreak = bytes.indexOf(13);
    if (euro < 0 || lineBreak < 0) throw new Error('The body of the test has no character of three bytes and no line break of Windows.');
    // The ends of the parts: each fifth byte, and the bytes inside the character and inside the line break.
    const ends = [euro + 1, euro + 2, lineBreak + 1];
    for (let at = 5; at < bytes.length; at += 5) ends.push(at);
    const parts: Uint8Array[] = [];
    let start = 0;
    for (const end of ends.sort((left, right) => left - right)) {
      parts.push(bytes.subarray(start, end));
      start = end;
    }
    parts.push(bytes.subarray(start));
    const body = new ReadableStream<Uint8Array>({ start(controller): void { for (const part of parts) controller.enqueue(part); controller.close(); } });
    const remote = network(() => new Response(body, { status: 200, headers: { 'content-type': STREAM_TYPE } }));
    expect(await piecesOf(modelOf(remote.fetch))).toEqual(draft);
  });

  test('an answer that stopped at the limit of the completion tokens is an error after its last piece, and it keeps the tokens and the charge', async () => {
    const remote = network(() => streamOf(endedBy('max_tokens', LIMIT)));
    const ledger = new InMemoryProviderAttemptLedger();
    const { pieces, error } = await failingPiecesOf(modelOf(remote.fetch, () => NOW_MS, ledger));
    // The pieces that the model wrote come first. The error comes after the last one.
    expect(pieces).toEqual([]);
    expect(error).toMatchObject({ code: 'invalid_response', provider: 'anthropic', operation: 'synthesize', detail: 'answer.stop_reason', sent: true, retryable: false });
    expect(error.message).toBe(`The answer of the model is incomplete: it stopped at the limit of ${LIMIT} completion tokens.`);
    const charge = chargeOfAnswer(LIMIT);
    expect({ usage: error.usage, estimatedCostMicroUsd: error.estimatedCostMicroUsd }).toEqual({ usage: { inputTokens: INPUT_TOKENS, cacheReadTokens: 0, outputTokens: LIMIT }, estimatedCostMicroUsd: charge });
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ status: 'failed', error: { code: 'invalid_response', detail: 'answer.stop_reason' }, usage: { outputTokens: LIMIT }, charge: { kind: 'estimated', costMicroUsd: charge } }]);
    // The pieces of a draft that the limit cut come before the error.
    const cut = network(() => streamOf([...answerOf(DRAFT).filter((event) => (event as { type: string }).type !== 'message_delta'), { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: LIMIT } }]));
    expect(await failingPiecesOf(modelOf(cut.fetch))).toMatchObject({ pieces: DRAFT, error: { code: 'invalid_response', detail: 'answer.stop_reason' } });
  });

  test('an answer that the model refused is an error that states the refusal', async () => {
    const remote = network(() => streamOf(endedBy('refusal', 40)));
    const { pieces, error } = await failingPiecesOf(modelOf(remote.fetch));
    expect(pieces).toEqual([]);
    expect(error).toMatchObject({ code: 'invalid_response', detail: 'answer.stop_reason' });
    expect(error.message).toBe('The answer of the model is incomplete: the model refused to write it.');
    expect(error.usage).toEqual({ inputTokens: INPUT_TOKENS, cacheReadTokens: 0, outputTokens: 40 });
    // Each other stop reason ends a message before it is complete, and the message of the error names it.
    const other = network(() => streamOf(endedBy('pause_turn', OUTPUT_TOKENS)));
    expect((await failingPiecesOf(modelOf(other.fetch))).error.message).toBe('The answer of the model is incomplete: the provider ended it with the stop reason "pause_turn".');
  });

  test('a stream that ends before the message ends is an error after its last piece, and it keeps the tokens that the stream stated', async () => {
    const events = answerOf(DRAFT).filter((event) => (event as { type: string }).type !== 'message_stop');
    const ledger = new InMemoryProviderAttemptLedger();
    const { pieces, error } = await failingPiecesOf(modelOf(network(() => streamOf(events)).fetch, () => NOW_MS, ledger));
    expect(pieces).toEqual(DRAFT);
    expect(error).toMatchObject({ code: 'invalid_response', detail: 'answer.stop_reason', sent: true });
    expect(error.message).toBe('The answer of the model is incomplete: the provider ended the stream before the message ended.');
    expect({ usage: error.usage, estimatedCostMicroUsd: error.estimatedCostMicroUsd }).toEqual({ usage: { inputTokens: INPUT_TOKENS, cacheReadTokens: 0, outputTokens: OUTPUT_TOKENS }, estimatedCostMicroUsd: chargeOfAnswer(OUTPUT_TOKENS) });
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ status: 'failed', charge: { kind: 'estimated', costMicroUsd: chargeOfAnswer(OUTPUT_TOKENS) } }]);
  });

  test('a stream that ends before the provider states its output tokens keeps the reservation as an uncertain charge', async () => {
    // The count of the output tokens at the start of the message is not the count at its end. The adapter states no
    // charge from it, so the budget of the run stays above the charge of the provider.
    const events = answerOf(DRAFT).filter((event) => !['message_stop', 'message_delta'].includes((event as { type: string }).type));
    const ledger = new InMemoryProviderAttemptLedger();
    const { pieces, error } = await failingPiecesOf(modelOf(network(() => streamOf(events)).fetch, () => NOW_MS, ledger));
    expect(pieces).toEqual(DRAFT);
    expect(error).toMatchObject({ code: 'invalid_response', usage: undefined, estimatedCostMicroUsd: undefined });
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ status: 'failed', charge: { kind: 'uncertain', costMicroUsd: RESERVATION.costMicroUsd } }]);
    expect((await ledger.listAttempts(RUN_ID))[0]?.usage).toBeUndefined();
  });

  test('an error in the stream is the error of the type that the provider states', async () => {
    const cases = [
      ['overloaded_error', 'provider_unavailable', true],
      ['api_error', 'provider_unavailable', true],
      ['rate_limit_error', 'rate_limited', true],
      ['invalid_request_error', 'provider_rejected', false],
      ['billing_error', 'provider_rejected', false],
      ['not_found_error', 'provider_rejected', false],
      ['a_type_of_a_later_version', 'provider_unavailable', true],
    ] as const;
    for (const [type, code, retryable] of cases) {
      const remote = network(() => streamOf([{ type: 'message_start', message: { usage: { input_tokens: 2_000, output_tokens: 1 } } }, { type: 'error', error: { type, message: 'The provider is busy.' } }]));
      const { pieces, error } = await failingPiecesOf(modelOf(remote.fetch));
      expect(pieces, type).toEqual([]);
      expect({ code: error.code, detail: error.detail, retryable: error.retryable, message: error.message, sent: error.sent }, type).toEqual({
        code,
        detail: 'answer.stream[1].error',
        retryable,
        sent: true,
        message: `The provider stated an error in its stream of the type "${type}": The provider is busy.`,
      });
    }
  });

  test('an event that is not JSON, or that has no form that the API documents, is an invalid response that states its position', async () => {
    const [start] = answerOf([]);
    // The start of the message, then an event whose data is not JSON, then the end of the message.
    const body = `event: message_start\ndata: ${JSON.stringify(start)}\n\ndata: {not json}\n\n${bodyOf([{ type: 'message_stop' }])}`;
    const notJson = network(() => new Response(body, { status: 200, headers: { 'content-type': STREAM_TYPE } }));
    const first = await failingPiecesOf(modelOf(notJson.fetch));
    expect(first.error).toMatchObject({ code: 'invalid_response', detail: 'answer.stream[1]' });
    expect(first.error.message).toBe('An event of the stream of the provider is not JSON.');
    const undocumented = network(() => streamOf([{ type: 'ping' }, { delta: { type: 'text_delta', text: 'x' } }]));
    expect((await failingPiecesOf(modelOf(undocumented.fetch))).error).toMatchObject({ code: 'invalid_response', detail: 'answer.stream[1].type' });
  });

  test('an answer whose body is not a stream is an invalid response, and it releases the connection', async () => {
    let released = false;
    const remote = network(() => {
      const body = new ReadableStream<Uint8Array>({ pull(controller): void { controller.enqueue(new TextEncoder().encode('{"type":"message"}')); }, cancel(): void { released = true; } });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const { error } = await failingPiecesOf(modelOf(remote.fetch));
    expect(error).toMatchObject({ code: 'invalid_response', detail: 'answer', sent: true });
    expect(error.message).toBe('The provider sent its answer in a form that is not a stream.');
    expect(released).toBe(true);
    // An answer with no body at all gives no piece.
    const empty = network(() => new Response(null, { status: 200, headers: { 'content-type': STREAM_TYPE } }));
    expect((await failingPiecesOf(modelOf(empty.fetch))).error.message).toBe('The answer of the provider has no body.');
  });
});

describe('the adapter of Anthropic: a request that the provider refuses', () => {
  test('a 429 is `rate_limited` with the delay that the header `retry-after` states', async () => {
    const remote = network(() => refused(429, 'rate_limit_error', { 'retry-after': '7' }));
    const ledger = new InMemoryProviderAttemptLedger();
    const { pieces, error } = await failingPiecesOf(modelOf(remote.fetch, () => NOW_MS, ledger));
    expect(pieces).toEqual([]);
    expect(error).toMatchObject({ code: 'rate_limited', provider: 'anthropic', operation: 'synthesize', detail: 'response.status', sent: true, retryAfterMs: 7_000 });
    expect(error.message).toBe('The provider answered 429: rate_limit_error: The request has a defect.');
    // The request reached the provider, and the provider stated no charge. The reservation stays as an uncertain charge.
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ status: 'failed', error: { code: 'rate_limited' }, charge: { kind: 'uncertain', costMicroUsd: RESERVATION.costMicroUsd } }]);
  });

  test('each status of a refusal has its code, and the message states the type of the error of the provider', async () => {
    const cases = [
      [401, 'authentication_error', 'authentication_failed', false],
      [402, 'billing_error', 'provider_rejected', false],
      [403, 'permission_error', 'authentication_failed', false],
      [404, 'not_found_error', 'provider_rejected', false],
      [400, 'invalid_request_error', 'provider_rejected', false],
      [413, 'request_too_large', 'provider_rejected', false],
      [500, 'api_error', 'provider_unavailable', true],
      [529, 'overloaded_error', 'provider_unavailable', true],
    ] as const;
    for (const [status, type, code, retryable] of cases) {
      const remote = network(() => refused(status, type));
      const { error } = await failingPiecesOf(modelOf(remote.fetch));
      expect([error.code, error.retryable, error.detail, error.sent], String(status)).toEqual([code, retryable, 'response.status', true]);
      expect(error.message, String(status)).toBe(`The provider answered ${status}: ${type}: The request has a defect.`);
    }
    // A body that states no message of an error gives the start of the body.
    const page = network(() => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    expect((await failingPiecesOf(modelOf(page.fetch))).error.message).toBe('The provider answered 502: <html><body>502 Bad Gateway</body></html>');
  });

  test('the key of the account is in no message of an error', async () => {
    const remote = network(() => Response.json({ type: 'error', error: { type: 'authentication_error', message: `The key ${API_KEY} is not valid.` } }, { status: 401 }));
    const { error } = await failingPiecesOf(modelOf(remote.fetch));
    expect(error.message).toBe('The provider answered 401: authentication_error: The key [redacted] is not valid.');
    expect(JSON.stringify(error.toInfo())).not.toContain(API_KEY);
  });

  test('a connection that fails is `provider_unavailable`', async () => {
    const offline = network(() => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:443') });
    });
    const { error } = await failingPiecesOf(modelOf(offline.fetch));
    expect(error).toMatchObject({ code: 'provider_unavailable', detail: 'connection', sent: true });
    expect(error.message).toBe('The adapter could not reach the provider: fetch failed; connect ECONNREFUSED 127.0.0.1:443');
  });

  test('a stream that breaks before its end is `provider_unavailable`', async () => {
    // The provider sent the start of its answer. The connection ended with an error at the part that follows.
    const head = new TextEncoder().encode(bodyOf(answerOf(DRAFT))).subarray(0, 400);
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(head);
      },
      pull(controller): void {
        controller.error(new Error('socket hang up'));
      },
    });
    const remote = network(() => new Response(body, { status: 200, headers: { 'content-type': STREAM_TYPE } }));
    const { error } = await failingPiecesOf(modelOf(remote.fetch));
    expect(error).toMatchObject({ code: 'provider_unavailable', detail: 'connection', message: 'The adapter could not reach the provider: socket hang up' });
  });

  test('the cancellation of the call ends the stream with `cancelled`', async () => {
    const remote = network(() => streamOf(answerOf(DRAFT), { chunkBytes: 1_000_000 }));
    const controller = new AbortController();
    const ledger = new InMemoryProviderAttemptLedger();
    const stream = modelOf(remote.fetch, () => NOW_MS, ledger).streamText(REQUEST, context({ signal: controller.signal }));
    expect((await stream.next()).value).toBe(DRAFT[0]);
    controller.abort();
    // A piece that the stream gave before the cancellation can still come.
    const error = await rejectionOf(async () => {
      for await (const _ of stream) {
        // The stream ends with the error of the cancellation.
      }
    });
    expect(error).toMatchObject({ code: 'cancelled', sent: true });
    expect(await ledger.listAttempts(RUN_ID)).toMatchObject([{ status: 'failed', error: { code: 'cancelled' }, charge: { kind: 'uncertain', costMicroUsd: RESERVATION.costMicroUsd } }]);
  });
});

describe('the adapter of Anthropic: the configuration', () => {
  test('refuses a model whose price this build does not know, and names the models that it knows', () => {
    const remote = network(() => streamOf(answerOf(DRAFT)));
    // A member of the prototype of an object is no model.
    for (const model of ['claude-test-writer', 'constructor', 'toString', 'claude-opus-5-5-latest', '']) {
      const error = refusalOf(() => createAnthropicTextModel({ apiKey: API_KEY, model, fetch: remote.fetch }));
      expect(error, model).toMatchObject({ code: 'adapter_error', provider: 'anthropic', operation: 'configure', detail: 'options.model', sent: false, retryable: false });
      expect(error.message, model).toBe(`options.model must name a model whose price this build knows: ${ANTHROPIC_MODELS.join(', ')}.`);
    }
    expect(remote.seen).toEqual([]);
  });

  test('refuses a key that is malformed, and states no value of it', () => {
    for (const apiKey of ['', 'a key with a space', 'a\nkey']) {
      const error = refusalOf(() => createAnthropicTextModel({ apiKey, model: MODEL }));
      expect(error).toMatchObject({ code: 'adapter_error', provider: 'anthropic', operation: 'configure', detail: 'options.apiKey', sent: false });
      if (apiKey.trim() !== '') expect(error.message).not.toContain(apiKey.trim());
    }
  });

  test('each model of the price table gives its adapter, and its name is the model that answers', async () => {
    expect(ANTHROPIC_MODELS).toContain(MODEL);
    for (const model of ANTHROPIC_MODELS) {
      const remote = network(() => streamOf(answerOf([model])));
      const adapter = createAnthropicTextModel({ apiKey: API_KEY, model, now: () => NOW_MS, fetch: remote.fetch });
      expect([adapter.provider, adapter.model, adapter.version], model).toEqual(['anthropic', model, undefined]);
      expect(await piecesOf(adapter), model).toEqual([model]);
      expect(remote.seen[0]?.body.model, model).toBe(model);
    }
  });

  test('the body of a request has only the members that the API documents', () => {
    expect(Object.keys(textBodyOf(MODEL, 'low', 100, MESSAGES)).sort()).toEqual(['max_tokens', 'messages', 'model', 'output_config', 'stream', 'system', 'thinking']);
    // A request with no message of the role `system` has no member `system`. A message of another role keeps its role.
    const turns = [{ role: 'user' as const, content: 'One.' }, { role: 'assistant' as const, content: 'Two.' }, { role: 'user' as const, content: 'Three.' }];
    expect(textBodyOf(MODEL, 'low', 100, turns)).toEqual({ model: MODEL, max_tokens: 100, stream: true, messages: turns, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });
});
