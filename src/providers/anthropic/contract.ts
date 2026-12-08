// ABOUTME: The contract of the adapter of Anthropic with the Messages API: the body of a request for text, the estimate of its prompt and the reservation of its call.
// ABOUTME: The adapter of the frontier report writer (`src/providers/anthropic/index.ts`) and its tests read it.
import { ANTHROPIC_MODEL_PRICES, type ModelPrices } from '../../research/runs/presets';
import { costOf } from '../cerebras/contract';
import type { GenerationMessage } from '../generation/index';
import type { ReasoningEffort } from '../generation/roles';
import type { ReservationAmounts } from '../usage';

/** The name of the adapter for the attempt ledger and for errors. It is the only value of `FRONTIER_PROVIDER` that this build makes. */
export const ANTHROPIC_PROVIDER = 'anthropic';
/** The value of `.env.example` for `FRONTIER_MODEL`, the model of the frontier writer that the deployment selects. It states no model. */
export const FRONTIER_MODEL_PLACEHOLDER = '<deployment-selected-model-id>';
/** The endpoint of the Messages API. */
export const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1/messages';
/** The version of the API. Each request states it in the header `anthropic-version`. */
export const ANTHROPIC_API_VERSION = '2026-10-21';
/**
 * The longest time that the adapter waits for one answer. The deadline of the stage can make it shorter. A frontier
 * model thinks before it writes, so its answer takes more time than the answer of the research model.
 */
export const ANTHROPIC_COMPLETION_MS = 120_000;
/** The models whose price this build knows (`ANTHROPIC_MODEL_PRICES`). */
export const ANTHROPIC_MODELS: readonly string[] = Object.freeze(Object.keys(ANTHROPIC_MODEL_PRICES));

/**
 * The model that a deployment selects with `FRONTIER_MODEL` (spec.md §5.3). An empty value, and the placeholder of
 * `.env.example`, select no model: the deployment then offers no frontier writer.
 */
export function selectedFrontierModel(value: string | undefined): string | undefined {
  const model = value?.trim();
  return model === undefined || model === '' || model === FRONTIER_MODEL_PLACEHOLDER ? undefined : model;
}

/** The prices of a million tokens of `model`, or `undefined` for a model whose price this build does not know. */
export function anthropicModelPrices(model: string): ModelPrices | undefined {
  return Object.hasOwn(ANTHROPIC_MODEL_PRICES, model) ? ANTHROPIC_MODEL_PRICES[model] : undefined;
}

/**
 * The body of a request for text to the Messages API (spec.md §5.3). The messages of the role `system` are the `system`
 * of the request, and each other message keeps its role. The request asks for a stream, because the report publishes
 * each piece of the draft as it arrives. It states the effort of the budgets of the mode: the model thinks before it
 * writes, and a larger effort makes it think longer. It states no temperature and no other value of the sampling: the
 * API refuses them.
 */
export function textBodyOf(
  model: string,
  effort: ReasoningEffort,
  maxCompletionTokens: number,
  messages: readonly GenerationMessage[],
): Record<string, unknown> {
  const system = messages.filter(({ role }) => role === 'system').map(({ content }) => content).join('\n\n');
  return {
    model,
    max_tokens: maxCompletionTokens,
    stream: true,
    ...(system === '' ? {} : { system }),
    messages: messages.filter(({ role }) => role !== 'system').map(({ role, content }) => ({ role, content })),
    thinking: { type: 'adaptive' },
    output_config: { effort },
  };
}

// No measurement of this adapter states the count of the provider. The models with the tokenizer of Sonnet 5 count
// about 30 percent more tokens for a text than Sonnet 4.6. The estimate counts one token for two ASCII characters, so
// that it stays above that count with a margin, and a character of another script counts as 2 tokens. It also counts
// the form of the request and a mark for each message, as the estimate of the adapter of Cerebras does.
const ASCII_CHARACTERS_PER_TOKEN = 2;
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

/** An estimate of the input tokens of one request: its messages and the fixed part of the prompt. */
export function promptTokensOf(messages: readonly GenerationMessage[]): number {
  let tokens = TOKENS_OF_TEMPLATE + TOKENS_PER_MESSAGE * messages.length;
  for (const message of messages) tokens += estimatedTokensOf(message.content);
  return tokens;
}

/** What one request of a report writer reserves (spec.md §7.2): its prompt and the limit of its completion tokens. */
export function reservationOf(promptTokens: number, maxCompletionTokens: number, prices: ModelPrices): Readonly<ReservationAmounts> {
  return {
    costMicroUsd: costOf(promptTokens, prices.input) + costOf(maxCompletionTokens, prices.output),
    requests: 1,
    inputTokens: promptTokens,
    outputTokens: maxCompletionTokens,
  };
}
