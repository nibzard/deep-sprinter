import { z } from 'zod';
import type { CalibrationSettings } from '../../research/runs/index';
import { safeParseContract } from '../../service/validation/errors';
import { ruleIssue, SourceUrlSchema, text } from '../../service/validation/primitives';
import { DECISION_TYPES, type DecisionThresholds, type DecisionType } from '../decisions/types';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { ProviderOperation } from '../attempt-ledger';
import type { ReservationAmounts } from '../usage';
import type { JevQuestion } from './protocol';

/** The name of the adapter for the attempt ledger and for errors. It is also the `DECISION_PROVIDER` of spec.md §15. */
export const JEV_PROVIDER = 'jev';

const MONEY = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const AT_LEAST_ONE = z.int().positive();
const NAME = text(64);
const VERSION = text(64);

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
 * The configuration of the Jev adapter (spec.md §12.2 asks that prices are deployment configuration). The model is a
 * name or an alias. The context is the number of tokens that the provider admits for a request and for a question.
 */
export const JevConfigurationSchema = z.strictObject({
  endpoint: ENDPOINT,
  /** The model that answers, for example the alias `jev-latest`. */
  model: NAME,
  prices: z.strictObject({
    effectiveDate: z.iso.date(),
    /** The price of one million input tokens and of one million output tokens, in micro-USD. */
    tokens: z.strictObject({ input: MONEY, output: MONEY }),
  }),
  /** The longest time that the adapter waits for one answer. The remaining stage budget can make it shorter. */
  timeouts: z.strictObject({ answerMs: AT_LEAST_ONE }),
  context: z.strictObject({ requestTokens: AT_LEAST_ONE, questionTokens: AT_LEAST_ONE }),
});

export type JevConfiguration = z.output<typeof JevConfigurationSchema>;
export type JevPrices = JevConfiguration['prices'];

/**
 * The most items that the adapter sends in one request, by the method that sends several items of one kind. The answers
 * of a decision model change with the number of the items that share a request, so the cutoffs of a calibration hold for
 * the size of the requests that gave its answers. A method without a limit sends each item of its batch in one request.
 */
export const SystemOneItemsPerRequestSchema = z.strictObject({
  /** The pairs of a claim and a passage that `judgeClaims` sends. */
  claims: AT_LEAST_ONE.optional(),
  /** The statements with their passages that `checkCitations` sends. */
  citations: AT_LEAST_ONE.optional(),
  /** The sources that `judgeSources` sends. */
  sources: AT_LEAST_ONE.optional(),
  /** The pairs that `judgeDependence` sends. Each request holds the sources of its pairs. */
  dependence: AT_LEAST_ONE.optional(),
});

export type SystemOneItemsPerRequest = z.output<typeof SystemOneItemsPerRequestSchema>;

/**
 * The configuration that the measurement of T004 stated on 2026-11-27: the endpoint of the System One protocol, the
 * alias `jev-latest`, and the price of a million tokens. T004 sent no versioned name. The live smoke of T034 sent
 * `jev-1.14.0` once on 2026-11-29: the provider accepted it and stated it as the model of the answer, and it answered
 * 400 `api_usage_error` to a name that it does not know.
 */
export const MEASURED_JEV_CONFIGURATION: JevConfiguration = Object.freeze({
  endpoint: 'https://api.typesafe.ai/v1/systemone',
  model: 'jev-latest',
  prices: Object.freeze({
    effectiveDate: '2026-11-27',
    // $42 for one billion input tokens, which is $0.042 for one million. The output tokens are free of charge.
    tokens: Object.freeze({ input: 42_000, output: 0 }),
  }),
  // T004 measured 566 answers in 17 groups. p50 is 167 to 186 ms, and p95 is 180 to 250 ms. The slowest answer took
  // 451 ms: a judgment on 32 streams. Jev does not stream, so the latency is the time to the whole answer. The limit is
  // about nine times the slowest answer. T004 measured requests of 395 to 741 input tokens only. The live smoke of T034
  // measured 161 to 383 ms on 2026-11-29 for 317 to 4,184 input tokens, and 200 ms for a request of 100 questions.
  timeouts: Object.freeze({ answerMs: 4_000 }),
  // The models page of the documentation states a context of 64k tokens for a request and of 32k for a question. It
  // was read on 2026-11-27 and on 2026-11-29.
  context: Object.freeze({ requestTokens: 64_000, questionTokens: 32_000 }),
});

const UNIT_FRACTION = z.number().min(0).max(1);

// The schema refuses a threshold of a type that this module does not know, and a member that is not a threshold.
const ThresholdsSchema = z
  .object(Object.fromEntries(DECISION_TYPES.map((type) => [type, UNIT_FRACTION.optional()])) as Record<DecisionType, z.ZodOptional<z.ZodNumber>>)
  .strict();

/**
 * The calibration of an adapter of the System One protocol: the adapter, the model of the request, the model version
 * whose thresholds these are, and the thresholds by decision type. `checkedCalibrationOf` refuses a calibration of
 * another adapter.
 */
export const JevCalibrationSchema = z.strictObject({
  providerId: NAME,
  modelId: NAME,
  version: VERSION,
  thresholds: ThresholdsSchema,
});

/**
 * The thresholds of Jev before a calibration on a labeled decision set (T035). Each type has 0.7. The documentation of
 * the provider suggests 0.7 for `yes` and 0.3 for `no` for a Noul. For a choice and for a score, it asks to test the
 * threshold on the data of a use. So these values are not a calibration.
 */
export const UNCALIBRATED_JEV_THRESHOLDS: DecisionThresholds = Object.freeze(
  Object.fromEntries(DECISION_TYPES.map((type) => [type, 0.7])) as Record<DecisionType, number>,
);

/**
 * The calibration that matches the measurement of T004 on 2026-11-27: each request named the alias `jev-latest`, and
 * each of the 566 answers stated the model `jev-1.14.0`. Its thresholds are not calibrated.
 */
export const MEASURED_JEV_CALIBRATION: CalibrationSettings = Object.freeze({
  providerId: JEV_PROVIDER,
  modelId: MEASURED_JEV_CONFIGURATION.model,
  version: 'jev-1.14.0',
  thresholds: UNCALIBRATED_JEV_THRESHOLDS,
});

/** The value of `.env.example` for a model that the deployment selects with `DECISION_MODEL`. It states no model. */
const MODEL_PLACEHOLDER = '<deployment-selected-model-id>';

/**
 * The model that a deployment selects with `DECISION_MODEL` (spec.md §15). An empty value, and the placeholder of
 * `.env.example`, select no model: the adapter then requests the model of its configuration.
 */
export function selectedJevModel(value: string | undefined): string | undefined {
  const name = value?.trim();
  return name === undefined || name === '' || name === MODEL_PLACEHOLDER ? undefined : name;
}

/**
 * The calibration of the adapter for the model that its request names. The API seals this calibration into each new run,
 * and the worker gives the sealed calibration to the adapter, so the two processes make one calibration for one deployment.
 *
 * The model of the measurement keeps `MEASURED_JEV_CALIBRATION`. Another model is a name or an alias, and no one knows
 * the version that answers it. The calibration names the model as its version and states no threshold, so each judgment
 * of that model is uncertain until T035 calibrates it on a labeled decision set.
 */
export function jevCalibrationOf(model: string = MEASURED_JEV_CONFIGURATION.model): CalibrationSettings {
  if (model === MEASURED_JEV_CALIBRATION.modelId) return MEASURED_JEV_CALIBRATION;
  return uncalibratedOf(JEV_PROVIDER, model, model);
}

/**
 * The calibration of an adapter for a model that no labeled decision set calibrated: it states no threshold, so each
 * judgment of the model is uncertain. `version` is the model that the answers state.
 */
export function uncalibratedOf(provider: string, model: string, version: string): CalibrationSettings {
  return Object.freeze({ providerId: provider, modelId: model, version, thresholds: Object.freeze({}) });
}

/**
 * The calibration of the adapter from its option. A calibration of another provider or of another model than the model
 * of the request is a configuration error: a threshold belongs to one adapter and to one model.
 */
export function checkedCalibrationOf(
  value: unknown,
  configuration: JevConfiguration,
  site: ProviderCallSite,
  provider: string = JEV_PROVIDER,
  label = 'Jev',
): CalibrationSettings {
  const checked = safeParseContract(JevCalibrationSchema, value);
  if (!checked.success) {
    throw new ProviderError('adapter_error', {
      ...site,
      detail: 'options.calibration',
      message: `The calibration of the ${label} adapter is not valid: ${checked.error.message}`,
      sent: false,
      cause: checked.error,
    });
  }
  if (checked.data.providerId !== provider) {
    throw new ProviderError('adapter_error', {
      ...site,
      detail: 'options.calibration',
      message: `The calibration of the ${label} adapter is not valid: it is for the adapter "${checked.data.providerId}", and this adapter is "${provider}".`,
      sent: false,
    });
  }
  if (checked.data.modelId !== configuration.model) {
    throw new ProviderError('adapter_error', {
      ...site,
      detail: 'options.calibration.modelId',
      message: `The calibration of the ${label} adapter is for the model "${checked.data.modelId}", and the adapter requests "${configuration.model}".`,
      sent: false,
    });
  }
  return Object.freeze({
    providerId: provider,
    modelId: checked.data.modelId,
    version: checked.data.version,
    thresholds: Object.freeze({ ...checked.data.thresholds }),
  });
}

/**
 * The threshold of a decision type for the model of one response. The response states the model that answered, and an
 * alias moves when a new release ships (T004: the alias `jev-latest` answered `jev-1.14.0`). The thresholds apply only
 * when that model is the version of the calibration. Without a threshold, each judgment is uncertain.
 */
export function thresholdOf(calibration: CalibrationSettings, responseModel: string, decisionType: DecisionType): number | undefined {
  if (responseModel !== calibration.version) return undefined;
  return calibration.thresholds[decisionType];
}

/** The operation of the attempt ledger for a question: by its type. */
const OPERATION_OF: Readonly<Record<JevQuestion['type'], ProviderOperation>> = Object.freeze({
  choice: 'classify',
  noul: 'judge',
  score: 'score',
});

/**
 * The operation of the attempt ledger for a direct request of `ask`: that of its first question. A method of the
 * adapter states the operation of its port instead. The ledger has no operation for a batch.
 */
export function operationOf(questions: readonly JevQuestion[]): ProviderOperation {
  return OPERATION_OF[questions[0]?.type ?? 'noul'];
}

// The provider counts the tokens of a request with its own tokenizer. The estimate stays above each measured count:
// a fixed part of 256 tokens, one token for 3 ASCII characters that are not digits, and 2 tokens for a digit or for a
// character of another script.
// - T004 reported 395 to 741 input tokens for 566 requests of 519 to 1,697 characters of JSON, on 2026-11-27. The
//   estimate is above each count by 24 to 148 tokens.
// - The live smoke of T034 reported 24 counts on 2026-11-29, for 317 to 4,184 tokens. A passage of numbers gave 2,723
//   tokens for 1,654 digits: a digit costs about 1.3 tokens, and the first rule of one token for 3 characters stated
//   1,180. The estimate is above each count by 16 to 1,819 tokens.
// No request above 4,184 tokens was measured with a count: the provider refused a request of about 429,000 characters.
const ASCII_CHARACTERS_PER_TOKEN = 3;
// The estimate counts two tokens for a digit, and the measurement of 2026-11-29 states about 1.3.
const TOKENS_PER_DIGIT = 2;
const TOKENS_PER_OTHER_CHARACTER = 2;
const TOKENS_OF_REQUEST = 256;

/**
 * An estimate of the tokens of one text that stays above the count of the provider in each measured request. Each
 * decision adapter refuses a request above the context of its model by this estimate. The worker builds its requests
 * by the same estimate.
 */
export function estimatedTokensOf(value: string): number {
  let plain = 0;
  let digits = 0;
  let other = 0;
  for (const character of value) {
    if (character.charCodeAt(0) >= 0x80) other += 1;
    else if (character >= '0' && character <= '9') digits += 1;
    else plain += 1;
  }
  return Math.ceil(plain / ASCII_CHARACTERS_PER_TOKEN) + digits * TOKENS_PER_DIGIT + other * TOKENS_PER_OTHER_CHARACTER;
}

/**
 * The tokens of one request and of its largest question, as estimates. `bodyText` is the JSON of the whole request.
 * The provider evaluates the state for each question, so the tokens of a question are those of the state and of that
 * question.
 */
export function tokensOf(
  bodyText: string,
  stateText: string,
  questionTexts: readonly string[],
): { readonly inputTokens: number; readonly questionTokens: number } {
  return {
    inputTokens: TOKENS_OF_REQUEST + estimatedTokensOf(bodyText),
    questionTokens: TOKENS_OF_REQUEST + estimatedTokensOf(stateText) + Math.max(0, ...questionTexts.map(estimatedTokensOf)),
  };
}

// The output tokens that one question reserves: more than the most that was measured for each kind of question. T004
// measured 20 tokens for a noul, 20 for a score, 51 for a choice of four criteria, and 84 for a batch of three
// questions. The live smoke of T034 measured 210 tokens for a choice of 20 criteria on 2026-11-29: about 9.5 tokens
// for a criterion whose name is short. The name of a criterion is in the key of each probability, so a long name
// costs more.
const OUTPUT_TOKENS_PER_QUESTION = 32;
const OUTPUT_TOKENS_PER_CRITERION = 10;

/** The output tokens that one request reserves: 32 for each question, and for each criterion of a choice 10 and one token for 3 characters of its name. */
export function outputTokensOf(questions: readonly JevQuestion[]): number {
  return questions.reduce((sum, question) => {
    if (question.type !== 'choice') return sum + OUTPUT_TOKENS_PER_QUESTION;
    const ofCriteria = Object.keys(question.criteria).reduce((total, name) => total + OUTPUT_TOKENS_PER_CRITERION + Math.ceil(name.length / ASCII_CHARACTERS_PER_TOKEN), 0);
    return sum + OUTPUT_TOKENS_PER_QUESTION + ofCriteria;
  }, 0);
}

/** The price of `tokens` tokens at a price per million tokens, in whole micro-USD. */
export function costOf(tokens: number, microUsdPerMillionTokens: number): number {
  return Math.ceil((tokens * microUsdPerMillionTokens) / 1_000_000);
}

/** What one request reserves (spec.md §7.2): its estimated input tokens and output tokens at the price list. A batch is one request. */
export function reservationOf(inputTokens: number, outputTokens: number, prices: JevPrices): Readonly<ReservationAmounts> {
  return {
    costMicroUsd: costOf(inputTokens, prices.tokens.input) + costOf(outputTokens, prices.tokens.output),
    requests: 1,
    inputTokens,
    outputTokens,
  };
}
