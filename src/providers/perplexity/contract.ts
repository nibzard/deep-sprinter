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
 * The most items that the adapter sends in one request, by method. These are the sizes of the requests that gave the
 * answers of the file of the calibration (`ANSWERS_OF_THE_CALIBRATION` of `eval/calibration/perplexity`), so the
 * cutoffs hold for them. The answers of the decider change with the size of a request. On the claim relations, 66 of
 * 68 items are right in requests of 10 pairs and 47 to 56 in requests of 50, and the rule selects no cutoff for the
 * latter. The citations are measured in the stored requests of the reports, which hold 19 statements at the most. The
 * sources give the same answers in requests of 5, 8 and 10, and the worker sends 5 at the most.
 *
 * The limit of the dependence is the size of the request of the worker, so the adapter does not cut that request. The
 * provider admits 10 requests a second for one organization, and the searches of one stage of a run end together.
 * Each search waits for the judgments of its sources before its branch continues. A limit of 10 pairs made 6 requests
 * for a search of 10 sources. In a run of the Fast mode (2026-12-10), 62 requests started in the same half second,
 * 22 of them ended at their deadline, and 5 branches of 6 failed. In the request of the worker, a search makes 3
 * requests, and the rule selects 0.98 with 61 certain answers and 3 wrong. The README of that directory states the
 * measurements.
 */
export const MEASURED_PERPLEXITY_ITEMS_PER_REQUEST = Object.freeze({ claims: 10, citations: 20, sources: 5, dependence: PROVIDER_LIMITS.pairsPerJudgment } as const satisfies SystemOneItemsPerRequest);

/**
 * The cutoffs of `pplx-decider-v1.2`. Each one is the smallest cutoff that the rule of `eval/calibration/perplexity`
 * admits on the hand labels and on the answers of the file of the calibration, the replay of 2026-12-10 in the shape
 * of production. That replay sent each item in the request that the worker sends through this adapter
 * (`MEASURED_PERPLEXITY_ITEMS_PER_REQUEST`). No cutoff of `answer_relevance` meets the conditions, so each judgment
 * of that type is uncertain and the research model checks each pivotal claim. The cutoff of the citations settles 23
 * of the 133 natural statements of the set, all right, and it refuses 19 of the 138 copies with one change. The README
 * of that directory states the rule and the numbers.
 */
export const MEASURED_PERPLEXITY_CALIBRATION: CalibrationSettings = Object.freeze({
  providerId: PERPLEXITY_PROVIDER,
  modelId: PERPLEXITY_DECIDER,
  version: PERPLEXITY_DECIDER,
  thresholds: Object.freeze({
    citation_entailment: 0.97,
    claim_relation: 0.7,
    duplicate_finding: 0.76,
    source_relevance: 0.68,
    primary_source_likelihood: 0.84,
    source_dependence: 0.98,
    answer_correctness: 0.77,
    gap_importance: 0.5,
    expected_novelty: 0.5,
  }),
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
