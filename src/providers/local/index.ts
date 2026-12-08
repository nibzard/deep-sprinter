// ABOUTME: The adapters of the local inference profile (spec.md §5.4): generation on an OpenAI-compatible server and decisions on a System One server.
// ABOUTME: They reuse the Cerebras and Jev adapters with their own names, endpoints, optional keys, limits, calibration and a shared in-flight gate.
import type { CalibrationSettings } from '../../research/runs/index';
import { ProviderError } from '../errors';
import type { ProviderAttemptLedger } from '../attempt-ledger';
import { MEASURED_CEREBRAS_CONFIGURATION, createChatCompletionsModel, type CerebrasConfiguration, type ChatCompletionsResearchModel } from '../cerebras/index';
import { UNCALIBRATED_JEV_THRESHOLDS, type JevConfiguration } from '../jev/contract';
import { createSystemOneDecisionProvider, type SystemOneDecisionProvider } from '../jev/index';
import { createRuntimeGate, type RuntimeGate, type Transport } from './gate';

export { createRuntimeGate, type RuntimeGate, type Transport } from './gate';

/** The name of the adapter of an OpenAI-compatible generation server. It is also the `RESEARCH_PROVIDER` of spec.md §15. */
export const OPENAI_COMPATIBLE_PROVIDER = 'openai-compatible';
/** The name of the adapter of a local System One decision server. It is also the `DECISION_PROVIDER` of spec.md §15. */
export const SYSTEMONE_PROVIDER = 'systemone';

/** The date of the price list of the local adapters. A local server bills nothing, so each price is 0. */
const LOCAL_PRICE_DATE = '2026-12-08';

/**
 * The longest time for one generation answer. Splash with Qwen4-35B-A3B on an Apple M5 Pro decoded 40 to 93 tokens
 * a second on 2026-12-08, and a plan took 17.8 s with no other request. Two requests share the server, so the limit
 * is long. The time of a stage of the run can make the limit of a call shorter.
 */
export const LOCAL_COMPLETION_TIMEOUT_MS = 300_000;

/**
 * The longest time for one decision answer. On 2026-12-08 Splash answered a decision in 0.18 to 0.95 s with no other
 * request. A decision waits behind the generation requests that the server runs, so the limit is long.
 */
export const LOCAL_DECISION_TIMEOUT_MS = 45_000;

const CONFIGURE_SITE = { operation: 'configure' } as const;

/** The base address of a server, for example `http://127.0.0.1:8123/v1`, with no slash at its end. */
function baseOf(provider: string, variable: string, value: string | undefined): string {
  const base = value?.trim().replace(/\/+$/, '');
  if (base === undefined || base === '') {
    throw new ProviderError('adapter_error', {
      provider,
      ...CONFIGURE_SITE,
      detail: variable,
      sent: false,
      message: `${variable} is not set. The adapter "${provider}" needs the base address of its server, for example http://127.0.0.1:8123/v1.`,
    });
  }
  return base;
}

/** The model of a local adapter. A local server has no default model, so the deployment must name it. */
function modelOf(provider: string, variable: string, value: string | undefined): string {
  const model = value?.trim();
  if (model === undefined || model === '' || model === '<deployment-selected-model-id>' || model === '<local-generation-model-id>') {
    throw new ProviderError('adapter_error', {
      provider,
      ...CONFIGURE_SITE,
      detail: variable,
      sent: false,
      message: `${variable} is not set. The adapter "${provider}" needs the name of the model that its server serves.`,
    });
  }
  return model;
}

/**
 * The configuration of the generation adapter for a server at `baseUrl` (`RESEARCH_BASE_URL`) and the model `model`
 * (`RESEARCH_MODEL`). It has the request rules of the Cerebras adapter: Splash accepted each request of the Cerebras
 * adapter on 2026-12-08, with the strict JSON schema and the reasoning efforts of the table of spec.md §5.1.
 */
export function localGenerationConfigurationOf(baseUrl: string | undefined, model: string | undefined): CerebrasConfiguration {
  return {
    ...MEASURED_CEREBRAS_CONFIGURATION,
    endpoint: `${baseOf(OPENAI_COMPATIBLE_PROVIDER, 'RESEARCH_BASE_URL', baseUrl)}/chat/completions`,
    model: modelOf(OPENAI_COMPATIBLE_PROVIDER, 'RESEARCH_MODEL', model),
    prices: { effectiveDate: LOCAL_PRICE_DATE, tokens: { input: 0, output: 0 } },
    timeouts: { completionMs: LOCAL_COMPLETION_TIMEOUT_MS },
  };
}

/**
 * The configuration of the decision adapter for a server at `baseUrl` (`DECISION_BASE_URL`) and the model `model`
 * (`DECISION_MODEL`). The context limits are those of Jev, because the adapter counts tokens with the estimate of Jev.
 */
export function localDecisionConfigurationOf(baseUrl: string | undefined, model: string | undefined): JevConfiguration {
  return {
    endpoint: `${baseOf(SYSTEMONE_PROVIDER, 'DECISION_BASE_URL', baseUrl)}/systemone`,
    model: modelOf(SYSTEMONE_PROVIDER, 'DECISION_MODEL', model),
    prices: { effectiveDate: LOCAL_PRICE_DATE, tokens: { input: 0, output: 0 } },
    timeouts: { answerMs: LOCAL_DECISION_TIMEOUT_MS },
    context: { requestTokens: 64_000, questionTokens: 32_000 },
  };
}

/**
 * The calibration of the local decision adapter for `model`. Its thresholds are the uncalibrated thresholds of Jev.
 * They apply only when the answer states `model` as the model that answered: Splash states the name that the request
 * names, so set `DECISION_MODEL` to the name of the served model, not to an alias. The API and the worker seal the
 * same calibration with this function.
 */
export function localDecisionCalibrationOf(model: string): CalibrationSettings {
  return Object.freeze({ providerId: SYSTEMONE_PROVIDER, modelId: model, version: model, thresholds: UNCALIBRATED_JEV_THRESHOLDS });
}

export interface LocalAdapterOptions {
  /** The key of the server, when it needs one. Without it, a request has no header `authorization`. */
  readonly apiKey?: string;
  readonly ledger: ProviderAttemptLedger;
  readonly now: () => number;
  /** The gate of the runtime of the server. Each request waits for a place in the gate. */
  readonly gate?: RuntimeGate;
  readonly fetch?: Transport;
}

function transportOf(options: LocalAdapterOptions): Transport | undefined {
  if (options.gate === undefined) return options.fetch;
  return options.gate.wrap(options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init)));
}

/** The research model on a local OpenAI-compatible server, for example Splash or vLLM. */
export function createLocalGenerationModel(
  configuration: CerebrasConfiguration,
  options: LocalAdapterOptions,
): ChatCompletionsResearchModel<typeof OPENAI_COMPATIBLE_PROVIDER> {
  const fetch = transportOf(options);
  return createChatCompletionsModel(
    OPENAI_COMPATIBLE_PROVIDER,
    'local generation',
    { configuration, ledger: options.ledger, now: options.now, ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }), ...(fetch === undefined ? {} : { fetch }) },
    false,
  );
}

/** The decision provider on a local System One server, for example Splash. */
export function createLocalDecisionProvider(
  configuration: JevConfiguration,
  calibration: CalibrationSettings,
  options: LocalAdapterOptions,
): SystemOneDecisionProvider<typeof SYSTEMONE_PROVIDER> {
  const fetch = transportOf(options);
  return createSystemOneDecisionProvider(
    SYSTEMONE_PROVIDER,
    'local decision',
    { configuration, calibration, ledger: options.ledger, now: options.now, ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }), ...(fetch === undefined ? {} : { fetch }) },
    false,
  );
}
