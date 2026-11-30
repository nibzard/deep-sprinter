// Offline copies of the two hosted APIs for the tests. Each binds to a free port on 127.0.0.1.
import type { ChatBody } from "../lib/cerebras";
import type { JevBody, JevQuestion } from "../lib/typesafe";

export const FAKE_CEREBRAS_KEY = "fake-cerebras-key";
export const FAKE_TYPESAFE_KEY = "fake-typesafe-key";

type Schema = { [key: string]: unknown } | undefined;
type Headers = Record<string, string>;

const json = (payload: unknown, status = 200, headers: Headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });

/** Builds a value that conforms to a schema of the supported subset. */
export function sampleValue(schema: Schema): unknown {
  if (!schema || typeof schema !== "object") return null;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.anyOf)) return sampleValue(schema.anyOf[0] as Schema);
  switch (schema.type) {
    case "object": {
      const out: Record<string, unknown> = {};
      const properties = (schema.properties ?? {}) as Record<string, Schema>;
      const keys = (schema.required as string[] | undefined) ?? Object.keys(properties);
      for (const key of keys) out[key] = sampleValue(properties[key]);
      return out;
    }
    case "array":
      return [sampleValue(schema.items as Schema)];
    case "string":
      return "sample text";
    case "integer":
      return typeof schema.minimum === "number" ? schema.minimum : 1;
    case "number":
      if (typeof schema.minimum === "number" && typeof schema.maximum === "number") return (schema.minimum + schema.maximum) / 2;
      return typeof schema.maximum === "number" ? Math.min(1.5, schema.maximum) : 1.5;
    case "boolean":
      return true;
    default:
      return null;
  }
}

export interface FakeCerebrasState {
  requests: number;
  rejected: number;
  serverErrors: number;
  /** Number of streaming responses that are open, and the highest such number. */
  open: number;
  peak: number;
  /** Number of responses that hold their reservation now. */
  held: number;
  /** Forces the status of the next chat answers. An entry removes itself when its count reaches zero. */
  failures: { status: number; left: number }[];
  /** Makes `reasoning_effort: "none"` produce reasoning tokens, as a changed provider behavior does. */
  ignoreEffortNone: boolean;
  /** The request bodies that the server received, in order. */
  bodies: ChatBody[];
}

export interface FakeCerebrasOptions {
  models?: string[];
  bucketCapacity?: number;
  /** Time in milliseconds in which an empty token bucket refills. The value 0 makes the account full at each request. */
  refillMs?: number;
  /** The clock of the token account in milliseconds. The default is the clock of the machine. A test can pass a clock that moves only when the test moves it, so that the refill of the account does not depend on the speed of the machine. */
  now?: () => number;
  chunkDelayMs?: number;
  /** Time in milliseconds that the server holds the reservation of a response without streaming. The value `Infinity` holds the reservation until `stopHolding` runs. */
  holdMs?: number;
  /** Time in milliseconds that the server keeps the reservation of a request with a schema and no completion limit after the response ends. The default is 0. */
  holdAfterMs?: number;
  /** Schedules the end of a hold of `holdAfterMs`. The default is the timer of the machine. A test that passes `now` passes a scheduler that moves with that clock. */
  scheduleHoldRelease?: (release: () => void, ms: number) => void;
}

const ALLOWED_FIELDS = new Set([
  "model",
  "messages",
  "reasoning_effort",
  "reasoning_format",
  "max_completion_tokens",
  "max_tokens",
  "temperature",
  "seed",
  "stream",
  "stream_options",
  "response_format",
]);

const EFFORTS = ["none", "low", "medium", "high"];

/** Markers that a test puts into a prompt to force one kind of outcome. */
export const FAKE_MARKERS = {
  truncate: "FAKE_TRUNCATE",
  invalidJson: "FAKE_INVALID_JSON",
  schemaInvalid: "FAKE_SCHEMA_INVALID",
  empty: "FAKE_EMPTY",
  cutStream: "FAKE_CUT_STREAM",
  serverError: "FAKE_HTTP_500",
  slow: "FAKE_SLOW",
} as const;

export function startFakeCerebras(options: FakeCerebrasOptions = {}) {
  const capacity = options.bucketCapacity ?? 60_000;
  const refillMs = options.refillMs ?? 5_000;
  const chunkDelayMs = options.chunkDelayMs ?? 4;
  const holdMs = options.holdMs ?? 0;
  const holdAfterMs = options.holdAfterMs ?? 0;
  const scheduleHoldRelease = options.scheduleHoldRelease ?? setTimeout;
  let holding = holdMs > 0;
  /** The functions that end the holds which wait for `stopHolding`. */
  const holds = new Set<() => void>();
  const models = options.models ?? ["qwen-3.8-27b", "gpt-oss-120b"];
  const state: FakeCerebrasState = { requests: 0, rejected: 0, serverErrors: 0, open: 0, peak: 0, held: 0, failures: [], ignoreEffortNone: false, bodies: [] };
  const now = options.now ?? (() => performance.now());
  let bucket = capacity;
  let updatedAt = now();
  let sequence = 0;

  const refill = () => {
    const at = now();
    // A refill time of 0 makes the account full at each request.
    bucket = refillMs > 0 ? Math.min(capacity, bucket + ((at - updatedAt) / refillMs) * capacity) : capacity;
    updatedAt = at;
  };
  const rateHeaders = (): Headers => ({
    "x-ratelimit-limit-requests-minute": "450",
    "x-ratelimit-limit-tokens-minute": String(capacity),
    "x-ratelimit-limit-requests-hour": "27000",
    "x-ratelimit-limit-tokens-hour": "9000000",
    "x-ratelimit-remaining-requests-minute": "400",
    "x-ratelimit-remaining-tokens-minute": String(Math.max(0, Math.floor(bucket))),
    "x-ratelimit-remaining-requests-hour": "26000",
    "x-ratelimit-remaining-tokens-hour": "8900000",
  });

  async function chat(body: ChatBody): Promise<Response> {
    const text = body.messages.map((m) => m.content).join("\n");
    const promptTokens = Math.ceil(text.length / 4);
    const reasoningTokens = body.reasoning_effort === "none" && !state.ignoreEffortNone ? 0 : 12;
    const format = body.response_format as { type?: string; json_schema?: { schema?: Schema } } | undefined;
    const schema = format?.type === "json_schema" ? format.json_schema?.schema : undefined;
    // The reservation follows the account of the provider: the completion limit up to 16,384, and 16,384 for the limit -1 and for a request that omits the limit.
    const limit = Number(body.max_completion_tokens);
    const reserved = promptTokens + (Number.isFinite(limit) && limit > 0 ? Math.min(limit, 16_384) : 16_384);

    refill();
    if (bucket < reserved) {
      state.rejected++;
      return json(
        {
          message: "Tokens per minute limit exceeded - too many tokens processed.",
          type: "too_many_tokens_error",
          param: "quota",
          code: "token_quota_exceeded",
        },
        429,
        { ...rateHeaders(), "retry-after": "60" },
      );
    }
    bucket -= reserved;
    // As at the provider, the header of an accepted response includes the reservation of its own request.
    const headers = rateHeaders();
    if (schema && schema.type !== "object") {
      // As at the provider, the API rejects a schema without an object at the root after the account took the reservation, and the reservation stays in the account.
      return json({ message: "Extra top level keys found in JSON schema: {'items'.", type: "invalid_request_error", param: "response_format", code: "wrong_api_format" }, 400, headers);
    }
    if (holding) {
      state.held++;
      if (holdMs === Infinity) await new Promise<void>((resolve) => holds.add(resolve));
      else await Bun.sleep(holdMs);
      state.held--;
    }
    const release = (actual: number) => {
      refill();
      const giveBack = () => {
        refill();
        bucket = Math.min(capacity, bucket + reserved - actual);
      };
      // A test can make the server keep the reservation of a schema request without a completion limit for a time after the response ends.
      if (!Number.isFinite(limit) && schema && holdAfterMs > 0) scheduleHoldRelease(giveBack, holdAfterMs);
      else giveBack();
    };

    if (text.includes(FAKE_MARKERS.serverError)) {
      release(0);
      state.serverErrors++;
      return json({ error: { message: "Internal server error" } }, 500, headers);
    }
    if (text.includes(FAKE_MARKERS.slow)) await Bun.sleep(400);

    let content = schema ? JSON.stringify(sampleValue(schema)) : "The answer is 391.";
    let finish: string = "stop";
    if (text.includes(FAKE_MARKERS.truncate)) {
      content = '{"claims":[{"text":"cut';
      finish = "length";
    }
    if (text.includes(FAKE_MARKERS.invalidJson)) content = "not json {";
    if (text.includes(FAKE_MARKERS.schemaInvalid)) content = '{"claims":"wrong type","gaps":[]}';
    if (text.includes(FAKE_MARKERS.empty)) content = "";
    const cut = text.includes(FAKE_MARKERS.cutStream);

    const completionTokens = reasoningTokens + 8 + Math.ceil(content.length / 4);
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: reasoningTokens },
    };
    const id = `chatcmpl-fake-${++sequence}`;
    const wireHeaders = { ...headers, "inference-id": id, "x-request-id": `req-${sequence}` };
    const fingerprint = "fp_fake_fingerprint";

    if (body.stream !== true) {
      release(promptTokens + completionTokens);
      return json(
        {
          id,
          object: "chat.completion",
          model: body.model,
          system_fingerprint: fingerprint,
          choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content, reasoning: reasoningTokens ? "Let me think." : null } }],
          usage,
          time_info: { queue_time: 0.008, prompt_time: 0.009, completion_time: 0.02, total_time: 0.037, created: 0 },
        },
        200,
        wireHeaders,
      );
    }

    const pieces = Array.from({ length: 6 }, (_, i) => content.slice(Math.floor((i * content.length) / 6), Math.floor(((i + 1) * content.length) / 6)));
    const tokenChunks = (reasoningTokens ? 2 : 0) + pieces.filter((piece) => piece.length > 0).length;
    const decodeSeconds = (tokenChunks * chunkDelayMs) / 1000;
    const encoder = new TextEncoder();
    const chunk = (delta: unknown, finishReason: string | null = null) => ({
      id,
      object: "chat.completion.chunk",
      model: body.model,
      system_fingerprint: fingerprint,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const stream = new ReadableStream({
      async start(controller) {
        state.open++;
        state.peak = Math.max(state.peak, state.open);
        let open = true;
        const send = async (payload: unknown) => {
          await Bun.sleep(chunkDelayMs);
          if (open) controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        };
        try {
          release(promptTokens + completionTokens);
          await send(chunk({ role: "assistant", content: "" }));
          if (reasoningTokens) {
            await send(chunk({ reasoning: "Let me think." }));
            await send(chunk({ reasoning: " More thought." }));
          }
          for (const piece of pieces) if (piece) await send(chunk({ content: piece }));
          if (!cut) {
            await send({
              ...chunk({}, finish),
              usage,
              time_info: { queue_time: 0.008, prompt_time: 0.009, completion_time: decodeSeconds, total_time: 0.017 + decodeSeconds },
            });
            if (open) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
        } catch {
          open = false;
        } finally {
          state.open--;
          try {
            controller.close();
          } catch {
            open = false;
          }
        }
      },
    });
    return new Response(stream, { status: 200, headers: { ...wireHeaders, "content-type": "text/event-stream" } });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const authorized = req.headers.get("authorization") === `Bearer ${FAKE_CEREBRAS_KEY}`;
      if (req.method === "GET" && url.pathname === "/v1/models") {
        if (!authorized) return json({ error: { message: "Invalid API key" } }, 401);
        return json({ object: "list", data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "fake" })) });
      }
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") return json({ error: { message: "Not found" } }, 404);
      if (!authorized) return json({ error: { message: "Invalid API key", type: "invalid_request_error" } }, 401);
      const body = (await req.json()) as ChatBody;
      state.requests++;
      state.bodies.push(body);
      const unknown = Object.keys(body).filter((key) => !ALLOWED_FIELDS.has(key));
      if (unknown.length) return json({ message: `Unknown parameter: ${unknown[0]}.`, type: "invalid_request_error" }, 400);
      const effort = body.reasoning_effort;
      if (typeof effort === "string" && !EFFORTS.includes(effort)) {
        return json({ message: `reasoning_effort: '${body.reasoning_effort}' is not one of ${JSON.stringify(EFFORTS)}`, type: "invalid_request_error", param: "validation_error", code: "wrong_api_format" }, 400);
      }
      const forced = state.failures[0];
      if (forced) {
        if (--forced.left <= 0) state.failures.shift();
        if (forced.status === 429) {
          state.rejected++;
          return json(
            { message: "Tokens per minute limit exceeded - too many tokens processed.", type: "too_many_tokens_error", param: "quota", code: "token_quota_exceeded" },
            429,
            { ...rateHeaders(), "retry-after": "60" },
          );
        }
        state.serverErrors++;
        return json({ error: { message: "Internal server error" } }, forced.status);
      }
      return chat(body);
    },
  });

  // Ends each hold that runs now. No later response holds its reservation.
  const stopHolding = () => {
    holding = false;
    for (const end of holds) end();
    holds.clear();
  };
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, port: server.port, state, stopHolding, stop: () => server.stop(true) };
}

export interface FakeTypesafeOptions {
  models?: string[];
  delayMs?: number;
}

function answer(question: JevQuestion): Record<string, unknown> {
  if (question.type === "noul") return { type: "noul", noul: 0.81 };
  const criteria = question.criteria;
  if (question.type === "score") {
    const levels = Array.isArray(criteria) ? criteria : Object.keys(criteria as object);
    return { type: "score", score: 2.5, confidence: 0.55, legend: Object.fromEntries(levels.map((_, i) => [String(i), "level"])), probabilities: {} };
  }
  const labels = Object.keys(criteria as object);
  const picked = labels[labels.length - 1];
  return { type: "choice", choice: picked, confidence: 0.97, probabilities: Object.fromEntries(labels.map((label) => [label, label === picked ? 0.97 : 0.01])) };
}

export function startFakeTypesafe(options: FakeTypesafeOptions = {}) {
  const models = options.models ?? ["jev-latest", "jev-preview"];
  const delayMs = options.delayMs ?? 8;
  const state = { requests: 0, rejected: 0, open: 0, peak: 0 };
  let sequence = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const requestId = { "x-typesafe-request-id": `req_fake_${++sequence}` };
      const authorized = req.headers.get("authorization") === `Bearer ${FAKE_TYPESAFE_KEY}`;
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({ models: models.map((name) => ({ name, description: "fake" })) }, { status: authorized ? 200 : 401 });
      }
      if (req.method !== "POST" || url.pathname !== "/v1/systemone") return Response.json({ error: "Not found" }, { status: 404 });
      if (!authorized) return Response.json({ error: "Invalid API key" }, { status: 401, headers: requestId });
      const body = (await req.json()) as JevBody & { state?: { failWith?: number } };
      state.requests++;
      const failWith = body.state?.failWith;
      if (typeof failWith === "number") {
        state.rejected++;
        return Response.json({ error: "Too many requests" }, { status: failWith, headers: { ...requestId, "retry-after": "1" } });
      }
      state.open++;
      state.peak = Math.max(state.peak, state.open);
      try {
        await Bun.sleep(delayMs);
        const count = Object.keys(body.questions).length;
        return Response.json(
          {
            model: "jev-1.14.0",
            answers: Object.fromEntries(Object.entries(body.questions).map(([id, question]) => [id, answer(question)])),
            usage: { input_tokens: 400 + Math.ceil(JSON.stringify(body).length / 10), output_tokens: 20 * count },
          },
          { headers: requestId },
        );
      } finally {
        state.open--;
      }
    },
  });

  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, port: server.port, state, stop: () => server.stop(true) };
}
