import type { ChatBody, Message } from "./cerebras";
import type { JevBody } from "./typesafe";

export const QWEN_MODEL = "qwen-3.8-27b";
export const JEV_MODEL = "jev-latest";

export type Obj = Record<string, unknown>;

export const object = (properties: Obj, required: string[] = Object.keys(properties)): Obj => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const jsonSchema = (name: string, schema: unknown, strict = true): Obj => ({
  type: "json_schema",
  json_schema: { name, strict, schema },
});

export const TOPICS: [string, string[]][] = [
  ["What does the Cerebras model page state about the qwen-3.8-27b price?", [
    "Model ID: qwen-3.8-27b. Pricing: $0.99 per million input tokens and $1.49 per million output tokens. Context window: 64K tokens for Free Trial and 128K tokens for paid tiers.",
    "Free Trial rate limits: 300 requests per minute, 150K uncached tokens per minute, 750K total tokens per minute. Developer rate limits match the request and token limits of the Free Trial tier.",
    "Reasoning defaults to high. Set reasoning_effort to none to disable it. The hidden reasoning format is not supported.",
  ]],
  ["Which rate limits apply to qwen-3.8-27b on the Developer tier?", [
    "Developer (Pay as You Go): qwen-3.8-27b has 150K uncached tokens per minute, 750K total tokens per minute and 300 requests per minute.",
    "Cerebras uses a token bucket, so capacity replenishes continuously rather than resetting at fixed intervals.",
    "Hourly and daily restrictions don't apply to Developer tier users. You can use as many tokens as needed within your budget.",
  ]],
  ["How does the Cerebras API estimate token use for rate limiting?", [
    "When you send a request, we estimate the total tokens the request will consume by estimating the input tokens in your prompt and adding either the max_completion_tokens parameter or an analyzed estimate.",
    "If this estimated token consumption would exceed your available token quota, the request is rate limited before processing begins.",
    "This estimate is revised once the request is fully processed and your quota is updated to reflect actual usage.",
  ]],
  ["What does the change log say about Qwen 3.8 27B on public endpoints?", [
    "2026-09-03: qwen-3.8-27b is now available on Cerebras public endpoints. It supports text and image inputs, configurable reasoning, streaming, structured outputs and prompt caching.",
    "2026-09-22: The Developer tier total token rate limit for qwen-3.8-27b is temporarily increased from 450K to 750K tokens per minute.",
    "2026-09-03: gemma-4-31b is no longer available on Cerebras public endpoints. This change doesn't affect Dedicated Endpoints.",
  ]],
  ["Which reasoning effort values does qwen-3.8-27b accept?", [
    "qwen-3.8-27b enables reasoning by default. Use reasoning_effort to select one of the following modes: none, low, medium, high (default).",
    "high selects Qwen's native xhigh reasoning mode. none disables reasoning.",
    "Do not send Qwen-native parameters such as disable_reasoning, enable_thinking, preserve_thinking, or thinking_budget.",
  ]],
  ["What are the strict mode schema rules for structured outputs?", [
    "All schemas must follow these rules: Root must be an object, root must define properties, root unions are not supported, no additional properties, arrays need an item schema.",
    "You must set additionalProperties: false for every object in your schema.",
    "Maximum nesting depth is 10 levels, maximum object properties is 500, maximum total enum values is 500 across all enum properties.",
  ]],
  ["Which JSON Schema keywords are unsupported in strict mode?", [
    "Recursive schemas, external $ref, the $anchor keyword, missing or boolean items, and array-form items are not supported.",
    "Composition keywords oneOf, allOf, and not are not supported. Conditional and dependent schemas are not supported.",
    "String pattern and string format are not supported. Array constraints minItems and maxItems are not supported.",
  ]],
  ["What does the prompt caching guide say about cache hits?", [
    "To get a cache hit, the entire beginning of your prompt must match exactly with a previously cached prefix. Even a single character difference in the first token will result in a cache miss.",
    "Cached data is ephemeral. We guarantee a Time-To-Live (TTL) of 5 minutes, though caches may persist up to 1 hour depending on system load.",
    "We cache in 128-token blocks. If a request or prefix is shorter than 128 tokens, it may not be cached.",
  ]],
  ["How are cached input tokens priced on Cerebras?", [
    "prompt_cache_key is optional and does not affect billing. Cached tokens are priced the same whether or not the key is set.",
    "There is no additional fee for using prompt caching. Input tokens, whether served from the cache or processed fresh, are billed at the standard input token rate for the respective model.",
    "The key value is hashed before it is written to internal logs or metrics.",
  ]],
  ["What limits does the TypeSafe models page list for Jev 1.14?", [
    "Jev 1.14: Model ID jev-1.14.0. Price $42 per Btok, which is $0.042 per Mtok. Context length 64k per-request and 32k per-question.",
    "Jev 1.14 is the newest Jev release, available from October 14, 2026. It accepts text and images.",
    "Output tokens are currently free of charge. A Btok is a billion tokens and an Mtok is a million tokens.",
  ]],
  ["How does a request stay within both TypeSafe context limits?", [
    "A request has to fit two context limits: per_request_context, which is the state plus all questions combined, and per_question_context, which is the state plus any one question.",
    "There is no separate limit on the number of questions in a request. Any number of questions is allowed as long as the request fits both limits.",
    "Long context is off by default. With the header TypeSafe-Danger-Zone-Long-Context set to true, both limits are 262k tokens.",
  ]],
  ["Which errors can the TypeSafe API return?", [
    "400 Bad Request: the body breaks a request rule. With max_tokens_exceeded, the request is longer than the model's context length.",
    "429 Too Many Requests: You have exceeded your rate limit. Back off and retry after a short delay. 529 Overloaded: TypeSafe is temporarily overloaded.",
    "Rate limits are measured in tokens per second and requests per second. A request over either limit returns 429.",
  ]],
  ["What are the three text question types of a System One model?", [
    "A Choice is a question type for selecting one option from a defined set. The answer includes the selected option, a probability for each option, and confidence.",
    "A Noul question asks Jev to evaluate a yes/no question and return the probability that the answer is yes.",
    "A Score is a question type for rating content against ordered, descriptive levels. The answer includes a score, a probability for each level, and confidence.",
  ]],
  ["What does the spec say about time to first useful finding?", [
    "First useful finding target (p50) is at most 3 seconds for both Fast and Deep modes. Evidence dossier ready target (p50) is at most 8 seconds for Fast and 20 seconds for Deep.",
    "Report complete target (p50) is at most 25 seconds for Fast and 60 seconds for Deep. Report complete target (p95) is at most 45 seconds for Fast and 100 seconds for Deep.",
    "Provisional max run spend is $0.35 for Fast and $1.50 for Deep. Hard wall-clock limit is 60 seconds for Fast and 120 seconds for Deep.",
  ]],
  ["Which reasoning effort and completion limits does section 5.1 propose?", [
    "Query expansion: reasoning effort none, 512 completion tokens. Research planning: low, 2,048. Evidence extraction: none or low, 1,536.",
    "Branch analysis: low, 2,048. Gap analysis: low or medium, 2,048. Contradiction resolution: medium, 4,096.",
    "Exceptional hard reasoning: high, 8,192. Reasoning tokens count toward the completion budget where the provider counts them.",
  ]],
  ["What are the illustrative global in-flight caps in section 7.1?", [
    "Active research runs: 8. Research model calls, including synthesis on the same provider: 32.",
    "Search and extract calls: 64. Decision model calls: 64. Report syntheses across both writers: 4.",
    "These are deployment-wide example settings, not expected throughput or hardcoded per-run defaults.",
  ]],
  ["How does section 7.2 describe the lease-based budget chunks?", [
    "Each run atomically leases spend and quota increments from the account pool in PostgreSQL and tracks per-call reservations against the run's protected lease.",
    "Atomically check recorded spend, pending reservations and protected finalization funds against the run limit.",
    "On completion replace the reservation with the provider-reported charge or a labeled estimate. Keep uncertain charges in the budget until they can be reconciled.",
  ]],
  ["What does section 4.5 say about grounding versus answer correctness?", [
    "Grounding is distinct from answer correctness. A passage may support a claim that answers the wrong question, reflects stale data, or misses a material qualifier.",
    "A model's probability is a judgment signal, not a calibrated probability of factual truth unless evaluated as such.",
    "Validate that quoted excerpts occur in the captured content. Reject invented spans or references.",
  ]],
  ["Which fields does a FindingCard contain?", [
    "A FindingCard has an id, a version, a rank, a title, a summary, claim ids, source ids, source summaries, a status and a visual.",
    "The visual kinds are finding, metric, comparison, chart, table and uncertainty. Only evidence-backed numeric values may be charted.",
    "The API publishes validated findings with a server-assigned rank for deterministic ordering and capping of 8 to 12 cards.",
  ]],
  ["What does the RunEvent contract include?", [
    "Run events include run.started, run.phase, run.stats, finding.upserted, finding.removed, report.started, report.delta, report.completed and run.terminal.",
    "Use monotonic per-run sequence numbers with commit-safe ordering. Route claim consolidation and public event projection through the single serialized per-run consolidator.",
    "Coalesce high-frequency stats and batch report deltas, for example 50 to 150 ms, to limit database write amplification.",
  ]],
  ["Which provider timing fields does the Cerebras response carry?", [
    "The time_info object has queue_time, prompt_time, completion_time, total_time and created. The first four are in seconds.",
    "queue_time is the time spent in queue waiting for processing. prompt_time is the time spent processing prompt or input tokens.",
    "completion_time is the time spent generating completion or output tokens. total_time covers the entire request from submission to completion.",
  ]],
  ["What does the usage object of a Cerebras response report?", [
    "usage reports prompt_tokens, completion_tokens and total_tokens. prompt_tokens_details has cached_tokens and image_tokens.",
    "completion_tokens_details has reasoning_tokens, which is included in completion_tokens even when reasoning text is hidden.",
    "system_fingerprint is a fingerprint for the model or backend used to generate the response.",
  ]],
  ["What is the difference between JSON mode and structured outputs?", [
    "JSON mode generates valid JSON without enforcing a specific schema. The model chooses which fields to include based on the prompt.",
    "Structured outputs with strict set to true use constrained decoding to guarantee that output conforms to schemas in the supported JSON Schema subset.",
    "strict false, or omitted, treats the schema as a hint. The model may return additional fields, miss required fields, or use incorrect types.",
  ]],
  ["When did API version 2 become the default?", [
    "As of July 22, 2026, API version 2 is the default. It includes stricter schema validation for structured outputs.",
    "Version 2 also includes stricter validation for multi-turn tool-calling messages and a separate reasoning_logprobs response field.",
    "Override the default API version per request by passing the X-Cerebras-Version-Patch header.",
  ]],
];

const question = (i: number): string => TOPICS[i % TOPICS.length][0];
const excerpt = (i: number, k: number): string => TOPICS[(i + k) % TOPICS.length][1][k];

export function extractionInput(i: number): { question: string; excerpts: string[] } {
  const found = [excerpt(i, 0), TOPICS[(i + 1) % TOPICS.length][1][1], excerpt(i, 7)];
  const shift = Math.floor(i / TOPICS.length) % 3;
  return { question: question(i), excerpts: [...found.slice(shift), ...found.slice(0, shift)] };
}

export const EXTRACTION_SCHEMA = object({
  claims: {
    type: "array",
    items: object({
      text: { type: "string" },
      quote: { type: "string" },
      sourceId: { type: "integer", minimum: 0, maximum: 2 },
      kind: { type: "string", enum: ["fact", "estimate", "inference"] },
    }),
  },
  gaps: { type: "array", items: { type: "string" } },
});

const EXTRACTION_SYSTEM =
  "You extract candidate claims from search excerpts for a research assistant. Each claim is atomic, uses an exact quote from one excerpt, and names its source by index. Return JSON only.";

export interface GenerationSettings {
  effort?: string;
  maxTokens: number;
  stream?: boolean;
  temperature?: number;
}

export function generationBody(system: string, user: string, schema: unknown, name: string, settings: GenerationSettings): ChatBody {
  const stream = settings.stream ?? true;
  return {
    model: QWEN_MODEL,
    ...(settings.effort === undefined ? {} : { reasoning_effort: settings.effort }),
    max_completion_tokens: settings.maxTokens,
    temperature: settings.temperature ?? 0.2,
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    response_format: jsonSchema(name, schema),
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
}

export function extractionUser(i: number): string {
  const { question: q, excerpts } = extractionInput(i);
  return `Research question: ${q}\n\nExcerpts:\n[0] ${excerpts[0]}\n[1] ${excerpts[1]}\n[2] ${excerpts[2]}\n\nExtract 3 to 5 atomic claims. Set sourceId to the excerpt index of the exact quote. List material gaps in the evidence.`;
}

export function extractionBody(i: number, settings: GenerationSettings): ChatBody {
  return generationBody(EXTRACTION_SYSTEM, extractionUser(i), EXTRACTION_SCHEMA, "extraction", settings);
}

const COVERED = [
  ["Pricing of two inference providers", "Published decode speeds of both providers", "One vendor case study"],
  ["The request limit of the hosted endpoint", "The per-minute token limit", "The error body of a rate-limit response"],
  ["What a choice question returns", "What a noul question returns", "The price per million input tokens"],
  ["The latency of the research model", "The latency of the decision model", "The cost of one extraction call"],
  ["The fields of the usage object", "The fields of the time_info object", "The meaning of finish_reason length"],
  ["The default reasoning effort", "The four accepted reasoning effort values", "The schema rules for strict mode"],
];

const CONTRADICTIONS: [string, string, string, string][] = [
  ["qwen-3.8-27b has a context window of 64K tokens.", "Context window: 64K tokens (65,536) for Free Trial and 128K tokens (131,072) for paid tiers and trial customers.",
    "The context window of qwen-3.8-27b is 128K tokens on every tier.", "Pricing and limits: the context window is 64K for Free Trial and 128K for paid tiers. Maximum output is 32K for Free Trial and 40K for paid tiers."],
  ["Free Trial rate limits allow 300 requests per minute.", "Free Trial rate limits: 300 requests per minute, 150K uncached tokens per minute, 750K total tokens per minute.",
    "Free Trial accounts can send 450 requests per minute.", "The measured response headers of one Free Trial account on 2026-11-27 show x-ratelimit-limit-requests-minute: 450. The documentation page lists 300."],
  ["Cached input tokens cost half the standard input price.", "prompt_cache_key is optional and does not affect billing. Cached tokens are priced the same whether or not the key is set.",
    "Input tokens served from the cache are billed at the standard input token rate.", "There is no additional fee for using prompt caching. Input tokens, whether served from the cache or processed fresh, are billed at the standard input token rate."],
  ["The prompt cache time-to-live is guaranteed to be one hour.", "Cached data is ephemeral. We guarantee a Time-To-Live (TTL) of 5 minutes, though caches may persist up to 1 hour depending on system load.",
    "The provider guarantees a cache time-to-live of 5 minutes.", "We guarantee a Time-To-Live (TTL) of 5 minutes. Caches may persist up to 1 hour, but that longer time is not guaranteed."],
  ["Jev output tokens cost $0.042 per million tokens.", "Jev 1.14: Price $42 per Btok, which is $0.042 per Mtok. Output tokens are currently free of charge.",
    "Jev charges only for input tokens.", "Price $42 per Btok for input. Output tokens are currently free of charge. A Btok is a billion tokens."],
  ["API version 2 has been the default since January 2026.", "As of July 22, 2026, API version 2 is the default. It includes stricter schema validation for structured outputs.",
    "API version 2 became the default on July 22, 2026.", "Change log: as of July 22, 2026, API version 2 is the default. Override it per request with the X-Cerebras-Version-Patch header."],
];

const HARD_PROBLEMS = [
  "A token bucket holds 150,000 tokens and refills evenly over each minute. A burst of 128 requests uses 1,189 tokens each and completes in 6 seconds, starting from a full bucket. How many tokens does the bucket hold when the burst ends? Give the number.",
  "A run makes 12 extraction calls. Each call sends 467 prompt tokens and 722 completion tokens. Input costs $0.99 per million tokens and output costs $1.49 per million tokens. What is the cost of the 12 calls in US dollars, to six decimal places?",
  "Thirty-two streams each deliver 722 completion tokens at 2,400 tokens per second. Prefill takes 10 ms and the queue wait is 20 ms. How long does one wave take from dispatch to the last token, in milliseconds, to the nearest millisecond?",
  "A job needs 240 decision calls. Each call takes 175 ms when calls run one at a time. With 16 concurrent calls and no queuing, what is the shortest possible wall time in milliseconds, to the nearest millisecond?",
  "A provider counts 900,000 tokens in the current hour against a limit of 9,000,000 tokens per hour and 150,000 tokens per minute. Sustained use runs at 2,500 tokens per second. Which limit is reached first, and after how many seconds from full availability?",
  "Three workers process 90 tasks. Worker A handles 40 percent, worker B handles 35 percent, and worker C handles the rest. Each task takes 0.8 s. How long does the slowest worker take, in seconds?",
];

const list = (items: string[]) => items.map((x) => `- ${x}`).join("\n");

export interface Role {
  key: string;
  task: string;
  effort: string | undefined;
  maxTokens: number;
  schema: Obj;
  system: string;
  user: (i: number) => string;
}

const specRow = (task: string, effort: string | undefined, maxTokens: number, schema: Obj, system: string, user: (i: number) => string): Role => ({
  key: `${task} (${effort ?? "default"}, ${maxTokens})`,
  task,
  effort,
  maxTokens,
  schema,
  system,
  user,
});

function gapUser(i: number): string {
  return `Research question: ${question(i)}\n\nPoints already covered:\n${list(COVERED[i % COVERED.length])}\n\nList the gaps that matter for a complete answer. Give one search query for each gap.`;
}

const GAP_SCHEMA = object({
  gaps: {
    type: "array",
    items: object({ gap: { type: "string" }, importance: { type: "string", enum: ["minor", "useful", "important", "critical"] }, query: { type: "string" } }),
  },
});
const GAP_SYSTEM = "You find gaps in the evidence of a research run. Return JSON only.";

/** One entry per reasoning-effort variant of each `spec.md` §5.1 row. */
export const ROLES: Role[] = [
  specRow("Query expansion", "none", 512, object({ queries: { type: "array", items: { type: "string" } } }),
    "You turn a research question into web search queries for a research assistant. Return JSON only.",
    (i) => `Research question: ${question(i)}\n\nWrite up to five web search queries that find the answer.`),
  specRow("Research planning", "low", 2048, object({
    steps: { type: "array", items: object({ step: { type: "integer", minimum: 1, maximum: 12 }, query: { type: "string" }, purpose: { type: "string" }, kind: { type: "string", enum: ["search", "extract", "compare", "synthesize"] } }) },
  }),
    "You plan a short research process for a research assistant. Each step is one web search or one page extraction. Return JSON only.",
    (i) => `Research question: ${question(i)}\n\nPlan up to six steps. Each step has one search query or one page to extract, with its purpose.`),
  specRow("Evidence extraction", "none", 1536, EXTRACTION_SCHEMA, EXTRACTION_SYSTEM, extractionUser),
  specRow("Evidence extraction", "low", 1536, EXTRACTION_SCHEMA, EXTRACTION_SYSTEM, extractionUser),
  specRow("Branch analysis", "low", 2048, object({ followUpQueries: { type: "array", items: { type: "string" } }, notes: { type: "string" } }),
    "You analyze one branch of a research run. You say which follow-up queries are worth running. Return JSON only.",
    (i) => `Research question: ${question(i)}\n\nClaims found so far:\n${list([excerpt(i, 0), excerpt(i + 1, 1), excerpt(i + 7, 2)])}\n\nList the follow-up queries that close the largest gaps, then add short notes.`),
  specRow("Gap analysis", "low", 2048, GAP_SCHEMA, GAP_SYSTEM, gapUser),
  specRow("Gap analysis", "medium", 2048, GAP_SCHEMA, GAP_SYSTEM, gapUser),
  specRow("Contradiction resolution", "medium", 4096, object({
    verdict: { type: "string", enum: ["first", "second", "both_partly_right", "insufficient_evidence"] },
    resolvedClaim: { type: "string" },
    justification: { type: "string" },
  }),
    "You resolve contradictions between two sources. The sources have equal authority unless one quotes a primary measurement. Return JSON only.",
    (i) => {
      const [a, sa, b, sb] = CONTRADICTIONS[i % CONTRADICTIONS.length];
      return `Statement A: ${a}\nSource A: ${sa}\n\nStatement B: ${b}\nSource B: ${sb}\n\nDecide which statement is right. Give one resolved claim and a short justification.`;
    }),
  specRow("Exceptional hard reasoning", "high", 8192, object({ answer: { type: "string" }, justification: { type: "string" }, confidence: { type: "number", minimum: 0, maximum: 1 } }),
    "You solve one quantitative problem about inference systems. Return JSON only with the final answer, a short justification and your confidence from 0 to 1.",
    (i) => `Problem: ${HARD_PROBLEMS[i % HARD_PROBLEMS.length]}`),
];

export const JEV_QUESTIONS = [
  "How do fast inference providers change the economics of deep research?",
  "What year did the first commercial photovoltaic panel go on sale?",
  "Which is cheaper for 1,000 extraction calls: Jev at $0.042 per million input tokens or a 27B model at $0.99 per million input tokens?",
  "Explain how a token bucket rate limiter behaves when a burst of 32 requests arrives.",
];

export const JEV_CLAIMS: [string, string][] = [
  ["Cerebras lists qwen-3.8-27b at $0.99 per million input tokens and $1.49 per million output tokens.", "Model ID: qwen-3.8-27b. Pricing: $0.99 per million input tokens and $1.49 per million output tokens. Context window: 64K tokens for Free Trial."],
  ["The qwen-3.8-27b context window is 256K tokens on paid tiers.", "Context window: 64K tokens (65,536) for Free Trial and 128K tokens (131,072) for paid tiers and trial customers. Maximum output: 32K tokens for Free Trial and 40K tokens for paid tiers."],
  ["Jev 1.14 accepts audio and video input.", "Jev 1.14 reads natural-language text, sent as a string, a JSON object, or an array of text values. It also reads PNG and JPEG images anywhere in the request. It does not natively accept audio or video."],
  ["Cerebras guarantees a prompt cache TTL of one hour.", "Cached data is ephemeral. We guarantee a Time-To-Live (TTL) of 5 minutes, though caches may persist up to 1 hour depending on system load."],
];

export const JEV_GAPS: [string, string, string][] = [
  [JEV_QUESTIONS[0], "Pricing of two inference providers, published decode speeds, one case study", "No primary source gives the cost per verified report before 2025"],
  [JEV_QUESTIONS[1], "Three vendor pricing pages and one benchmark blog post", "No independent measurement of queue time at 64 concurrent streams"],
  [JEV_QUESTIONS[2], "Vendor documentation for request limits and error codes", "A second source confirms the same request limit, and the publication date of the first source is known"],
];

const INTENT = {
  type: "choice",
  instructions: "Which kind of research request is `state.question`?",
  criteria: {
    lookup: "A specific fact, figure, date or definition",
    extraction: "Structured data pulled from a known set of sources",
    comparison: "A comparison of two or more options, products or methods",
    synthesis: "An open-ended analysis that combines many sources into a report",
  },
} as const;

const SUPPORTED = {
  type: "noul",
  instructions: "Does `state.passage` support `state.claim` as stated, with the same numbers and units?",
  criteria: {
    true: "The passage states or directly implies every part of the claim",
    false: "The passage contradicts the claim, lacks a needed part, or is irrelevant",
  },
} as const;

const RELATION = {
  type: "choice",
  instructions: "How does `state.passage` relate to `state.claim`?",
  criteria: {
    supports: "The passage states or directly implies every part of the claim",
    contradicts: "The passage states a different value, date or fact for the same point",
    insufficient: "The passage lacks a needed part of the claim or is irrelevant",
  },
} as const;

const GAP_IMPORTANCE = {
  type: "score",
  instructions: "How important is closing `state.gap` for a complete answer to `state.question`?",
  criteria: [
    "Not needed: the answer is complete without it",
    "Minor: a nice-to-have detail",
    "Useful: strengthens one section",
    "Important: a material part of the answer is weak without it",
    "Critical: the main conclusion cannot stand without it",
  ],
} as const;

export type JevShape = "classify" | "judge" | "score" | "relation" | "batch";

export const JEV_SHAPES: Record<JevShape, (i: number) => JevBody> = {
  classify: (i) => ({
    model: JEV_MODEL,
    state: { question: JEV_QUESTIONS[i % 4], mode: i % 2 ? "deep" : "fast" },
    questions: { intent: INTENT },
  }),
  judge: (i) => {
    const [claim, passage] = JEV_CLAIMS[i % JEV_CLAIMS.length];
    return { model: JEV_MODEL, state: { claim, passage }, questions: { supported: SUPPORTED } };
  },
  relation: (i) => {
    const [claim, passage] = JEV_CLAIMS[i % JEV_CLAIMS.length];
    return { model: JEV_MODEL, state: { claim, passage }, questions: { relation: RELATION } };
  },
  score: (i) => {
    const [q, covered, gap] = JEV_GAPS[i % JEV_GAPS.length];
    return { model: JEV_MODEL, state: { question: q, covered, gap }, questions: { gap_importance: GAP_IMPORTANCE } };
  },
  batch: (i) => {
    const [claim, passage] = JEV_CLAIMS[i % JEV_CLAIMS.length];
    const [q, covered, gap] = JEV_GAPS[i % JEV_GAPS.length];
    return { model: JEV_MODEL, state: { question: q, claim, passage, covered, gap }, questions: { intent: INTENT, supported: SUPPORTED, gap_importance: GAP_IMPORTANCE } };
  },
};
