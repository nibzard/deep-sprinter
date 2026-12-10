// ABOUTME: The contract of the Perplexity decision adapter (spec.md §15): the model that the build knows, its price, the limit of its rate and its calibration.
// ABOUTME: The cutoffs of the calibration come from the labeled decision set in `eval/calibration/perplexity`, and they apply only to the model version that gave its answers.
import type { CalibrationSettings } from '../../research/runs/index';
import { selectedJevModel, type JevConfiguration, type SystemOneItemsPerRequest } from '../jev/contract';
import { PROVIDER_LIMITS } from '../requests';

/** The name of the adapter for the attempt ledger, for errors and for the calibration. It is also the `DECISION_PROVIDER` of spec.md §15. */
export const PERPLEXITY_PROVIDER = 'perplexity';

/**
 * The model of the Perplexity Decisions API that this build knows. The request names the versioned model. An alias, such
 * as `pplx-decider-latest`, moves to a newer model: that model can have another price, and no cutoff of this build applies
 * to it. The documentation of the provider asks to name the versioned model and to calibrate a newer model again.
 */
export const PERPLEXITY_DECIDER = 'pplx-decider-v1.2';

/** The models of the provider whose price and calibration this build knows. */
export const PERPLEXITY_MODELS: readonly string[] = Object.freeze([PERPLEXITY_DECIDER]);

/**
 * The configuration that the measurement of 2026-12-09 stated (the report of that day, and `eval/calibration/perplexity`):
 * the endpoint of the Perplexity Decisions API and the model `pplx-decider-v1.2`. The adapter speaks to it in the System
 * One protocol, so it has the configuration of the Jev adapter.
 */
export const MEASURED_PERPLEXITY_CONFIGURATION: JevConfiguration = Object.freeze({
  endpoint: 'https://api.perplexity.ai/v1/decisions',
  model: PERPLEXITY_DECIDER,
  prices: Object.freeze({
    effectiveDate: '2026-12-09',
    // $0.02 for one million input tokens, which is 20,000 micro-USD. The output tokens are free of charge.
    tokens: Object.freeze({ input: 20_000, output: 0 }),
  }),
  // The replay of 490 requests measured p50 447 ms, p95 948 ms and 1,421 ms for the slowest answer. The examples of the
  // documentation use 30 seconds. A request also waits in the limiter of the rate before it goes, and that wait is in
  // this time.
  timeouts: Object.freeze({ answerMs: 30_000 }),
  // The provider admits 256K input tokens for a request (the API reference, read on 2026-12-09). The training of the
  // model used sequences of about 32K tokens at the most (the model card, read on 2026-12-10). The adapter estimates the
  // tokens with the rules of the Jev adapter, and that estimate was 1.3 times the count of the provider at the least in
  // the 490 requests of the measurement. The largest request had 22,614 tokens. So the context stays at the limit of the
  // Jev adapter. It is a limit of this build. The worker builds the largest requests, those of the screening of the
  // citations, by the same estimate (`SCREENING_REQUEST_TOKENS`).
  context: Object.freeze({ requestTokens: 64_000, questionTokens: 32_000 }),
});

/**
 * The limit of the rate of the provider, and the window of its limiter. Each organization sends 10 requests a second,
 * and each model of the organization shares the limit (the API reference, read on 2026-12-09). The provider counts the
 * requests of each second of its own clock. The window is longer by a tenth of a second, because the network can delay
 * a request of one second of the process into the next second of the provider.
 */
export const PERPLEXITY_RATE: Readonly<{ readonly limit: number; readonly windowMs: number }> = Object.freeze({ limit: 10, windowMs: 1_100 });

/**
 * The most items that the adapter sends in one request, by method. The cutoffs of a calibration hold for the sizes of
 * the requests that gave its answers, because the answers of the decider change with the size of a request. The README
 * of `eval/calibration/perplexity` states the limits.
 *
 * The limit of the dependence is the size of the request of the worker, so the adapter does not cut that request.
 */
export const MEASURED_PERPLEXITY_ITEMS_PER_REQUEST = Object.freeze({ claims: 10, citations: 20, sources: 5, dependence: PROVIDER_LIMITS.pairsPerJudgment } as const satisfies SystemOneItemsPerRequest);

/**
 * The cutoffs of `pplx-decider-v1.2`. Each one is the smallest cutoff that the rule of `eval/calibration/perplexity`
 * admits on the hand labels and on the answers of the first replay of the set (2026-12-09). That replay did not give an
 * answer to each item, so the calibration is not complete: the citations have no cutoff, and five types have none. A
 * decision type with no cutoff makes each of its judgments uncertain. The README of that directory states the rule, the
 * items that have no answer, and the replay that completes the calibration.
 */
export const MEASURED_PERPLEXITY_CALIBRATION: CalibrationSettings = Object.freeze({
  providerId: PERPLEXITY_PROVIDER,
  modelId: PERPLEXITY_DECIDER,
  version: PERPLEXITY_DECIDER,
  thresholds: Object.freeze({ claim_relation: 0.89, duplicate_finding: 0.79, source_relevance: 0.84, primary_source_likelihood: 0.85 }),
});

/**
 * The model that `DECISION_MODEL` selects for the adapter `perplexity`: the value, or `PERPLEXITY_DECIDER` without a
 * value. The placeholder of `.env.example` and an empty value select no model. The value can be a model that this build
 * does not know: `PERPLEXITY_MODELS` states the models that it knows.
 */
export function perplexityModelOf(value: string | undefined): string {
  return selectedJevModel(value) ?? PERPLEXITY_DECIDER;
}

/** The message that stops the API and the worker when `DECISION_MODEL` names a model of Perplexity that this build does not know. */
export function unknownPerplexityModelMessage(model: string): string {
  return `DECISION_MODEL is "${model}". This build knows the price and the calibration of these models of ${PERPLEXITY_PROVIDER} only: ${PERPLEXITY_MODELS.join(', ')}.`;
}
