import { z } from 'zod';
import { safeParseContract } from '../../service/validation/errors';
import { ruleIssue, SourceUrlSchema, text } from '../../service/validation/primitives';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { GenerationMessage } from '../generation/index';
import {
  REASONING_EFFORTS,
  RESEARCH_ROLE_LIMITS,
  type ReasoningEffort,
  type ResearchRole,
  type ResearchRoleLimit,
} from '../generation/roles';
import { jsonSchemaOf } from '../generation/schemas';
import type { ReservationAmounts } from '../usage';

const MONEY = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const AT_LEAST_ONE = z.int().positive();
const NAME = text(64);
/** The `name` of the schema in a request. The API answers 400 to a request without it (T004). */
export const SCHEMA_NAME = text(256);

/** An endpoint of the provider: a link that the contract permits, without a query and without a fragment. */
const ENDPOINT = z.string().check((ctx) => {
  const link = safeParseContract(SourceUrlSchema, ctx.value);
  if (!link.success) {
    // The rule of a source link states its reason, for example `unsafe_uri_scheme` or `url_with_credentials`.
    for (const issue of link.error.issues) ctx.issues.push(ruleIssue(ctx.value, [], issue.reason, issue.message));
    return;
  }
  const url = new URL(ctx.value);
  if (url.search !== '' || url.hash !== '') {
    ctx.issues.push(ruleIssue(ctx.value, [], 'invalid_url', 'An endpoint must have no query and no fragment'));
  }
});

/**
 * The configuration of the Cerebras adapter. spec.md §12.2 asks that prices are deployment configuration, and §5.1
 * that each role has its own reasoning effort and limit of completion tokens.
 */
export const CerebrasConfigurationSchema = z.strictObject({
  endpoint: ENDPOINT,
  /** The model that answers, for example `qwen-3.8-27b`. */
  model: NAME,
  /** The temperature of each call. The API accepts 0 to 2. T004 measured 0.2 with each effort. */
  temperature: z.number().min(0).max(2),
  /**
   * `true` to ask for each answer as a stream of server-sent events, with the usage in its last chunk. The adapter
   * reads an answer in both forms.
   */
  stream: z.boolean(),
  /**
   * For each role for which spec.md §5.1 permits two efforts, the effort that a call sends. Each other role has one
   * effort, which is not configuration.
   */
  efforts: z
    .strictObject({ extraction: z.enum(REASONING_EFFORTS), gap_analysis: z.enum(REASONING_EFFORTS) })
    .check((ctx) => {
      for (const role of ['extraction', 'gap_analysis'] as const) {
        const permitted = RESEARCH_ROLE_LIMITS[role].efforts;
        if (permitted.includes(ctx.value[role])) continue;
        ctx.issues.push(
          ruleIssue(
            ctx.value,
            ['efforts', role],
            'invalid_value',
            `The table of limits of spec.md §5.1 permits only "${permitted.join('" or "')}" for the role ${role}`,
          ),
        );
      }
    }),
  prices: z.strictObject({
    effectiveDate: z.iso.date(),
    /** The price of one million input tokens and of one million output tokens. */
    tokens: z.strictObject({ input: MONEY, output: MONEY }),
  }),
  /** The longest time that the adapter waits for one answer. The remaining stage budget can make it shorter. */
  timeouts: z.strictObject({ completionMs: AT_LEAST_ONE }),
});

export type CerebrasConfiguration = z.output<typeof CerebrasConfigurationSchema>;
export type CerebrasPrices = CerebrasConfiguration['prices'];

/**
 * The configuration that the measurement of T004 stated on 2026-11-27: the endpoint of the chat completions, the
 * model `qwen-3.8-27b` with a temperature of 0.2, a stream, and the price of a million tokens. The limit of the
 * completion tokens of each role is in `RESEARCH_ROLE_LIMITS`, and the adapter sends it on each call.
 */
export const MEASURED_CEREBRAS_CONFIGURATION: CerebrasConfiguration = Object.freeze({
  endpoint: 'https://api.cerebras.ai/v1/chat/completions',
  model: 'qwen-3.8-27b',
  temperature: 0.2,
  // T004 measured each group of the table of spec.md §5.1 with a stream and with `stream_options.include_usage`.
  stream: true,
  // The first effort of each row of the table of spec.md §5.1.
  efforts: Object.freeze({ extraction: 'none', gap_analysis: 'low' }),
  prices: Object.freeze({
    effectiveDate: '2026-11-27',
    // $0.99 for one million input tokens and $1.49 for one million output tokens.
    tokens: Object.freeze({ input: 990_000, output: 1_490_000 }),
  }),
  // T004 measured 3,584 ms at most for one answer of the nine role groups, with 190 ms at most in the queue (`eval/reports/data/pre-m1-provider-throughput.json`).
  timeouts: Object.freeze({ completionMs: 30_000 }),
});

/** The effort of reasoning that a call of the role sends: that of its row of the table of spec.md §5.1. */
export function effortOf(efforts: CerebrasConfiguration['efforts'], role: ResearchRole): ReasoningEffort {
  if (role === 'extraction') return efforts.extraction;
  if (role === 'gap_analysis') return efforts.gap_analysis;
  // Each other role has one effort, and it is the first of its row.
  return RESEARCH_ROLE_LIMITS[role].efforts[0];
}

/**
 * The body of a request to the chat completions. The API refuses a member that it does not name (T004), so the body
 * has only these members. `reasoning_effort` must be there: without it the model reasons at the effort `high`, and
 * most answers then stop at the limit of the completion tokens. The API refuses `enable_thinking`,
 * `thinking_budget` and `preserve_thinking`. It accepts `disable_reasoning` alone and refuses it with `reasoning_effort`. The adapter sends none.
 */
export function chatBodyOf(
  configuration: CerebrasConfiguration,
  effort: ReasoningEffort,
  maxCompletionTokens: number,
  messages: readonly GenerationMessage[],
  schemaName: string,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return {
    model: configuration.model,
    messages: messages.map(({ role, content }) => ({ role, content })),
    reasoning_effort: effort,
    // An omitted limit reserves 16,384 tokens of the account for one call.
    max_completion_tokens: maxCompletionTokens,
    temperature: configuration.temperature,
    ...(configuration.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    response_format: {
      type: 'json_schema',
      json_schema: { name: schemaName, strict: true, schema },
    },
  };
}

/**
 * The body of a request for text, which a report writer makes (spec.md §5.3). It has the members of `chatBodyOf` and
 * no `response_format`: the model writes its answer as it wants. The request always asks for a stream, because the
 * report publishes each piece of the draft as it arrives.
 */
export function textBodyOf(
  configuration: CerebrasConfiguration,
  effort: ReasoningEffort,
  maxCompletionTokens: number,
  messages: readonly GenerationMessage[],
): Record<string, unknown> {
  return {
    model: configuration.model,
    messages: messages.map(({ role, content }) => ({ role, content })),
    reasoning_effort: effort,
    max_completion_tokens: maxCompletionTokens,
    temperature: configuration.temperature,
    stream: true,
    stream_options: { include_usage: true },
  };
}

// The provider counts the tokens of a prompt with its own tokenizer. One token for 3 ASCII characters stays above
// that count for text in English, which has about 4 characters for a token. A character of another script counts as
// 2 tokens. The provider also counts the chat template and the schema: T004 reported 34 to 93 tokens more than the
// estimate of the messages and of the schema, so the reservation counts 128 tokens and 8 for each message.
const ASCII_CHARACTERS_PER_TOKEN = 3;
const TOKENS_PER_OTHER_CHARACTER = 2;
const TOKENS_OF_TEMPLATE = 128;
const TOKENS_PER_MESSAGE = 8;

function estimatedTokensOf(value: string): number {
  let ascii = 0;
  let other = 0;
  for (const character of value) {
    if (character.charCodeAt(0) < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / ASCII_CHARACTERS_PER_TOKEN) + other * TOKENS_PER_OTHER_CHARACTER;
}

/** An estimate of the input tokens of one request: its messages, its schema and the fixed part of the prompt. */
export function promptTokensOf(messages: readonly GenerationMessage[], schema: Record<string, unknown>): number {
  let tokens = TOKENS_OF_TEMPLATE + TOKENS_PER_MESSAGE * messages.length;
  tokens += Math.ceil(JSON.stringify(schema).length / ASCII_CHARACTERS_PER_TOKEN);
  for (const message of messages) tokens += estimatedTokensOf(message.content);
  return tokens;
}

/** The price of `tokens` tokens at a price per million tokens, in whole micro-USD. */
export function costOf(tokens: number, microUsdPerMillionTokens: number): number {
  return Math.ceil((tokens * microUsdPerMillionTokens) / 1_000_000);
}

/** What one request reserves (spec.md §7.2): its prompt and the limit of the completion tokens of its role, or of its budgets when the caller is a report writer. */
export function reservationOf(
  promptTokens: number,
  limit: Pick<ResearchRoleLimit, 'maxCompletionTokens'>,
  prices: CerebrasPrices,
): Readonly<ReservationAmounts> {
  return {
    costMicroUsd: costOf(promptTokens, prices.tokens.input) + costOf(limit.maxCompletionTokens, prices.tokens.output),
    requests: 1,
    inputTokens: promptTokens,
    outputTokens: limit.maxCompletionTokens,
  };
}

// The API refused these keywords in the schema of a structured output on 2026-11-27 (T004, the probe "Schema shape"
// in eval/reports/pre-m1-provider-throughput.md). For `$ref`, the API accepted a reference to a definition of `$defs`
// and refused a recursive and an external reference. The adapter refuses each `$ref`, because it does not resolve
// references. The API accepts `anyOf`, an enum, bounds of a number, the length of a string, the length of an array and
// annotations. A keyword that the probe did not state is left to the provider.
const REFUSED_KEYWORDS = [
  '$ref',
  'const',
  'oneOf',
  'allOf',
  'nullable',
  'if',
  'then',
  'patternProperties',
  'unevaluatedProperties',
  'dependentRequired',
  'minProperties',
  'maxProperties',
  'uniqueItems',
  'prefixItems',
] as const;
// The API accepts 10 nested levels and refuses 12 (T004). A level is a schema that has schemas below it: an object, an
// array or a union. The root is the level 1. A leaf makes no level: the probe that the API accepted is a chain of 10
// objects that ends in a string. A depth of 11 lies between the two measurements, and the adapter refuses it.
const LONGEST_DEPTH = 10;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  const isRecord = typeof value === 'object' && value !== null && !Array.isArray(value);
  return isRecord ? (value as Record<string, unknown>) : undefined;
}

/**
 * The first rule of the provider for a structured output that `schema` does not follow. `undefined` for a valid schema.
 * The conversion of zod 4.6.7 can state only `$ref` and `const` of the list of refused keywords. The other entries
 * are rules that the probe of T004 measured.
 */
export function strictProblemOf(schema: Record<string, unknown>): string | undefined {
  const visit = (value: unknown, path: string, levelsAbove: number): string | undefined => {
    const node = recordOf(value);
    if (node === undefined) return `${path} is not a schema.`;
    for (const keyword of REFUSED_KEYWORDS) {
      if (keyword in node) return `${path} has the keyword "${keyword}".`;
    }
    const depth = levelsAbove + (node.type === 'object' || node.type === 'array' || Array.isArray(node.anyOf) ? 1 : 0);
    if (depth > LONGEST_DEPTH) return `${path} has a nesting depth above ${LONGEST_DEPTH}.`;
    if (node.type === 'object') {
      const properties = node.properties;
      if (typeof properties !== 'object' || properties === null || Object.keys(properties).length === 0) {
        return `${path} is an object without properties.`;
      }
      if (node.additionalProperties !== false) return `${path} is an object without "additionalProperties": false.`;
      for (const [name, property] of Object.entries(properties)) {
        const problem = visit(property, `${path}.${name}`, depth);
        if (problem !== undefined) return problem;
      }
    } else if (node.type === 'array') {
      const items = node.items;
      if (typeof items !== 'object' || items === null || Array.isArray(items)) {
        return `${path} is an array without one schema for its items.`;
      }
      return visit(items, `${path}.items`, depth);
    } else if (Array.isArray(node.anyOf)) {
      for (const [index, branch] of node.anyOf.entries()) {
        const problem = visit(branch, `${path}.anyOf[${index}]`, depth);
        if (problem !== undefined) return problem;
      }
    }
    return undefined;
  };
  if (schema.type !== 'object') return '$ (the root) is not an object.';
  return visit(schema, '$', 0);
}

const schemas = new WeakMap<z.ZodType, Record<string, unknown>>();

/**
 * The JSON Schema of a contract of an answer in the form that the provider accepts for a structured output. The
 * adapter checks the rules of the provider before it sends a request, because the provider answers 400 to a request
 * with another schema. The root must be an object with properties, and each object must refuse other members.
 */
export function strictSchemaOf(schema: z.ZodType, site: ProviderCallSite): Record<string, unknown> {
  const known = schemas.get(schema);
  if (known !== undefined) return known;
  const refused = (message: string, cause?: unknown): ProviderError =>
    new ProviderError('adapter_error', { ...site, detail: 'response_format', message, sent: false, cause });
  let json: Record<string, unknown>;
  try {
    json = jsonSchemaOf(schema);
  } catch (cause) {
    throw refused(`The adapter cannot state the contract of the answer as JSON Schema: ${describe(cause)}`, cause);
  }
  const problem = strictProblemOf(json);
  if (problem !== undefined) {
    throw refused(`The contract of the answer does not follow the rules of the provider for a structured output: ${problem}`);
  }
  schemas.set(schema, json);
  return json;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
