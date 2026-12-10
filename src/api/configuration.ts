import { z } from 'zod';
import { ANTHROPIC_MODELS, ANTHROPIC_PROVIDER, anthropicModelPrices, selectedFrontierModel } from '../providers/anthropic/contract';
import { JEV_PROVIDER, MEASURED_JEV_CONFIGURATION, jevCalibrationOf, selectedJevModel } from '../providers/jev/contract';
import { MEASURED_PERPLEXITY_CALIBRATION, PERPLEXITY_MODELS, PERPLEXITY_PROVIDER, perplexityModelOf, unknownPerplexityModelMessage } from '../providers/perplexity/contract';
import { OPENAI_COMPATIBLE_PROVIDER, SYSTEMONE_PROVIDER, localDecisionCalibrationOf } from '../providers/local/index';
import type { CalibrationSettings } from '../research/runs/index';
import { RESEARCH_MODE_PRESETS, type ModeTuning, type ModelSelection, type PresetLimits, type ResearchMode, type RunCapabilities } from '../research/runs/index';
import { MAX_WRITER_CONTEXT_TOKENS, PROVIDER_LIMITS } from '../providers/index';
import { capabilitiesOf, type DeploymentConfiguration } from '../service/index';
import { CONTRACT_LIMITS } from '../service/validation/limits';
import { text } from '../service/validation/primitives';

/** The variables of a deployment. A variable that the deployment does not set has no value. */
export type DeploymentEnvironment = Readonly<Record<string, string | undefined>>;

/** The API cannot start: the value of a variable of the deployment is missing or wrong. The message names the variable. */
export class ApiStartError extends Error {
  readonly code = 'api_start_refused';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ApiStartError';
  }
}

/** The model of the decision adapter: `DECISION_MODEL`, or the model of the measured configuration. */
function decisionModelOf(environment: DeploymentEnvironment): string {
  return selectedJevModel(labelOf(environment, 'DECISION_MODEL', MEASURED_JEV_CONFIGURATION.model)) ?? MEASURED_JEV_CONFIGURATION.model;
}
/** A cost in dollars: digits, with an optional decimal part. */
const DECIMAL = /^\d+(?:\.\d+)?$/;
/** A duration in milliseconds: digits only. A duration is an integer of the contract, and that is a safe integer. */
const INTEGER = /^\d+$/;
const label = text(CONTRACT_LIMITS.writerLabelChars);

/**
 * The largest wall-clock limit of a run, in milliseconds: one day. The snapshot of a run states the end of its wall
 * clock as a date-time of the contract, whose latest instant is `9999-12-31T23:59:59.999Z`. A limit above the range of
 * a date puts that end outside the contract, so the entry refuses it. One day is a decision of the product: the presets
 * are 60 seconds for Fast and 120 seconds for Deep (spec.md §2.4), and campaigns of several days are outside V1
 * (spec.md §1.2).
 */
export const MAX_WALL_CLOCK_MS = 86_400_000;

/** The value of a variable without the whitespace at its ends. An empty variable is the same as a variable that is not set. */
function valueOf(environment: DeploymentEnvironment, name: string): string | undefined {
  return environment[name]?.trim() || undefined;
}

function invalid(name: string, value: string, expected: string): ApiStartError {
  return new ApiStartError(`Invalid ${name}: ${JSON.stringify(value)} is not ${expected}.`);
}

function numberAboveZero(
  environment: DeploymentEnvironment,
  name: string,
  fallback: number,
  pattern: RegExp,
  expected: string,
  maximum = Number.POSITIVE_INFINITY,
): number {
  const value = valueOf(environment, name);
  if (value === undefined) return fallback;
  const number = Number(value);
  // An integer above the range of the contract would make the schema refuse each answer that states the limit.
  if (!pattern.test(value) || !Number.isFinite(number) || number <= 0 || number > maximum || (pattern === INTEGER && !Number.isSafeInteger(number))) {
    throw invalid(name, value, expected);
  }
  return number;
}

/** The limits of one mode that the deployment sets. A variable that is not set leaves the value of the preset (spec.md §2.4). */
function ceilingsOf(environment: DeploymentEnvironment, mode: ResearchMode): PresetLimits {
  const preset = RESEARCH_MODE_PRESETS[mode];
  const prefix = `RESEARCH_${mode.toUpperCase()}`;
  return {
    maxCostUsd: numberAboveZero(environment, `${prefix}_MAX_COST_USD`, preset.maxCostUsd, DECIMAL, 'a number above 0'),
    maxWallClockMs: numberAboveZero(
      environment,
      `${prefix}_WALL_CLOCK_MS`,
      preset.maxWallClockMs,
      INTEGER,
      `an integer from 1 to ${MAX_WALL_CLOCK_MS}`,
      MAX_WALL_CLOCK_MS,
    ),
    evidenceDeadlineMs: numberAboveZero(environment, `${prefix}_EVIDENCE_DEADLINE_MS`, preset.evidenceDeadlineMs, INTEGER, 'an integer above 0'),
  };
}

/**
 * An integer from `minimum` to `maximum` that a variable of the deployment states. A variable that is not set gives the
 * fallback.
 */
function integerOf(environment: DeploymentEnvironment, name: string, fallback: number, minimum: number, maximum: number): number {
  const value = valueOf(environment, name);
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!INTEGER.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw invalid(name, value, `an integer from ${minimum} to ${maximum}`);
  }
  return number;
}

/** The largest limit of the completion tokens of a report writer that a deployment sets: four times the value of the preset. The reservation of the call grows with the limit. */
const MOST_WRITER_COMPLETION_TOKENS = 32_768;

/** The most branches that a deployment lets the task of the plan ask for: the largest number of initial branches of a mode. */
const MOST_PLAN_BRANCHES_OF_A_MODE = Math.max(...Object.values(RESEARCH_MODE_PRESETS).map((preset) => preset.initialBranches.max));

/**
 * The tuning values of one mode that the deployment sets (spec.md §2.4, §5.1, §5.3). A variable that is not set leaves
 * the value of the preset.
 *
 * - The window of synthesis and verification is at most one day, as the wall clock is. A window that leaves the wall
 *   clock no time for research makes admission refuse each run of the mode (`limits_below_minimum`).
 * - One extraction reads at most the sources that the port admits (`PROVIDER_LIMITS.sourcesPerExtraction`), and it states
 *   at most the claims that the port admits (`PROVIDER_LIMITS.claimsPerExtraction`).
 * - The evidence of the context of the writer is in one message of the port. `MAX_WRITER_CONTEXT_TOKENS` leaves half of
 *   that message for the question, the plan, the citation index and the instructions.
 * - The limit of the completion tokens of the writer is at most `MOST_WRITER_COMPLETION_TOKENS`.
 * - The most branches of the plan is at most `MOST_PLAN_BRANCHES_OF_A_MODE`. A plan of more branches opens no more
 *   branches than the target of the intake.
 * - The wait of the plan for the results of the first search is from 0 to one day, as the wall clock is. A wait of 0
 *   makes the plan read the question only.
 * - The cost weight of a follow-up is from 0 to one day of milliseconds for one dollar. The least benefit of a follow-up
 *   is from 0 to 100 percent.
 */
function modeTuningOf(environment: DeploymentEnvironment, mode: ResearchMode): Partial<ModeTuning> {
  const preset = RESEARCH_MODE_PRESETS[mode].tuning;
  const prefix = `RESEARCH_${mode.toUpperCase()}`;
  return {
    synthesisVerificationMs: integerOf(environment, `${prefix}_SYNTHESIS_VERIFICATION_MS`, preset.synthesisVerificationMs, 1, MAX_WALL_CLOCK_MS),
    extractionPassages: integerOf(environment, `${prefix}_EXTRACTION_PASSAGES`, preset.extractionPassages, 1, PROVIDER_LIMITS.sourcesPerExtraction),
    extractionClaims: integerOf(environment, `${prefix}_EXTRACTION_CLAIMS`, preset.extractionClaims, 1, PROVIDER_LIMITS.claimsPerExtraction),
    writerContextBudget: integerOf(environment, `${prefix}_WRITER_CONTEXT_TOKENS`, preset.writerContextBudget, 1, MAX_WRITER_CONTEXT_TOKENS),
    writerCompletionBudget: integerOf(environment, `${prefix}_WRITER_MAX_COMPLETION_TOKENS`, preset.writerCompletionBudget, 1, MOST_WRITER_COMPLETION_TOKENS),
    planMaxBranches: integerOf(environment, `${prefix}_PLAN_MAX_BRANCHES`, preset.planMaxBranches, 1, MOST_PLAN_BRANCHES_OF_A_MODE),
    planEvidenceWaitMs: integerOf(environment, `${prefix}_PLAN_EVIDENCE_WAIT_MS`, preset.planEvidenceWaitMs, 0, MAX_WALL_CLOCK_MS),
    followUpCostWeight: integerOf(environment, `${prefix}_FOLLOW_UP_COST_WEIGHT`, preset.followUpCostWeight, 0, MAX_WALL_CLOCK_MS),
    followUpMinBenefitPercent: integerOf(environment, `${prefix}_FOLLOW_UP_MIN_BENEFIT_PERCENT`, preset.followUpMinBenefitPercent, 0, 100),
  };
}

/** The name of a model or of a provider, or its default when the deployment sets none. */
function labelOf(environment: DeploymentEnvironment, name: string, fallback: string): string {
  const value = valueOf(environment, name);
  if (value === undefined) return fallback;
  const result = label.safeParse(value);
  if (!result.success) throw invalid(name, value, `a name with at least one visible character and at most ${CONTRACT_LIMITS.writerLabelChars} code points`);
  return value;
}

/**
 * The frontier writer of the deployment (spec.md §5.3), or `null` when the deployment configures none.
 *
 * The writer is a model of a provider and the key of that provider. `FRONTIER_MODEL` without a value, or with the
 * placeholder of `.env.example`, configures no writer. A provider that this build makes no adapter for, a model whose
 * price this build does not know, and a model without its key stop the start: the API would offer a writer that the
 * worker cannot make or that cannot write. The worker stops at the same values, with the same rule.
 */
function frontierOf(environment: DeploymentEnvironment): ModelSelection | null {
  const model = selectedFrontierModel(environment.FRONTIER_MODEL);
  if (model === undefined) return null;
  const provider = labelOf(environment, 'FRONTIER_PROVIDER', ANTHROPIC_PROVIDER);
  if (provider !== ANTHROPIC_PROVIDER) {
    throw new ApiStartError(`FRONTIER_PROVIDER is "${provider}". This build makes the frontier writer "${ANTHROPIC_PROVIDER}" only.`);
  }
  if (anthropicModelPrices(model) === undefined) {
    throw new ApiStartError(`FRONTIER_MODEL is "${model}". This build knows the price of these models of ${ANTHROPIC_PROVIDER} only: ${ANTHROPIC_MODELS.join(', ')}.`);
  }
  const key = `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
  if (valueOf(environment, key) === undefined) {
    throw new ApiStartError(`${key} is not set. FRONTIER_MODEL names the frontier writer "${model}" of the provider "${provider}", and that writer needs the key of its provider. Set the key, or remove FRONTIER_MODEL to offer the default writer only.`);
  }
  return { provider, model };
}

/**
 * The calibration of the decision adapter of the deployment (spec.md §15): `DECISION_PROVIDER` and `DECISION_MODEL`.
 * The API makes no decision, but it seals the calibration of that adapter into each new run, and the worker gives the
 * sealed calibration to the adapter. A value that no adapter knows stops the start, and the message names the value,
 * as it stops the worker. The local adapter `systemone` has no default model, so it needs `DECISION_MODEL`. The adapter
 * `perplexity` knows one versioned model: `DECISION_MODEL` must be empty or name that model.
 */
function calibrationOf(environment: DeploymentEnvironment): CalibrationSettings {
  const name = valueOf(environment, 'DECISION_PROVIDER');
  if (name === undefined || name === JEV_PROVIDER) return jevCalibrationOf(decisionModelOf(environment));
  if (name === PERPLEXITY_PROVIDER) {
    const model = perplexityModelOf(valueOf(environment, 'DECISION_MODEL'));
    if (!PERPLEXITY_MODELS.includes(model)) throw new ApiStartError(unknownPerplexityModelMessage(model));
    return MEASURED_PERPLEXITY_CALIBRATION;
  }
  if (name !== SYSTEMONE_PROVIDER) {
    throw new ApiStartError(`DECISION_PROVIDER is "${name}". This build seals the calibration of "${JEV_PROVIDER}", "${SYSTEMONE_PROVIDER}" and "${PERPLEXITY_PROVIDER}" only.`);
  }
  const model = selectedJevModel(valueOf(environment, 'DECISION_MODEL'));
  if (model === undefined) throw new ApiStartError(`DECISION_MODEL is not set. DECISION_PROVIDER "${SYSTEMONE_PROVIDER}" needs the name of the model that its server serves.`);
  return localDecisionCalibrationOf(model);
}

/**
 * `INFERENCE_PROFILE` (spec.md §5.4): `hosted`, or `local`. The profile `local` needs the local research adapter and
 * the local decision adapter, as the worker does. It offers no frontier writer, because each frontier writer of this
 * build is hosted: a `FRONTIER_MODEL` in that profile stops the start.
 */
function checkInferenceProfile(environment: DeploymentEnvironment, frontier: ModelSelection | null): void {
  const profile = valueOf(environment, 'INFERENCE_PROFILE');
  if (profile === undefined || profile === 'hosted') return;
  if (profile !== 'local') throw new ApiStartError(`INFERENCE_PROFILE is "${profile}". The API knows only "hosted" and "local".`);
  const research = valueOf(environment, 'RESEARCH_PROVIDER') ?? 'cerebras';
  const decisions = valueOf(environment, 'DECISION_PROVIDER') ?? JEV_PROVIDER;
  if (research !== OPENAI_COMPATIBLE_PROVIDER || decisions !== SYSTEMONE_PROVIDER) {
    throw new ApiStartError(
      `INFERENCE_PROFILE is "local", and RESEARCH_PROVIDER is "${research}" and DECISION_PROVIDER is "${decisions}". The local profile needs RESEARCH_PROVIDER "${OPENAI_COMPATIBLE_PROVIDER}" and DECISION_PROVIDER "${SYSTEMONE_PROVIDER}".`,
    );
  }
  if (frontier !== null) {
    throw new ApiStartError(`INFERENCE_PROFILE is "local", and FRONTIER_MODEL names the hosted writer "${frontier.model}". Remove FRONTIER_MODEL: the local profile offers the default writer only.`);
  }
}

/**
 * The configuration of the deployment for research runs (spec.md §2.4, §5.3, §15), as the API reads it from its
 * variables. The service seals it into each new run. An entry point calls this before it opens a connection.
 *
 * The calibration is that of the decision adapter for the model of `DECISION_MODEL` (`jevCalibrationOf`,
 * `MEASURED_PERPLEXITY_CALIBRATION`, or `localDecisionCalibrationOf` for `systemone`). The worker makes the same
 * calibration from the same variables, so a run that the API admits gets the decision provider of a worker of the same
 * deployment without an error of the adapter (T109).
 */
export function deploymentConfiguration(environment: DeploymentEnvironment): DeploymentConfiguration {
  const research = {
    provider: labelOf(environment, 'RESEARCH_PROVIDER', 'cerebras'),
    model: labelOf(environment, 'RESEARCH_MODEL', 'qwen-3.8-27b'),
  };
  const frontier = frontierOf(environment);
  checkInferenceProfile(environment, frontier);
  return {
    writerModes: frontier === null ? ['default'] : ['default', 'sota'],
    research,
    frontier,
    calibration: calibrationOf(environment),
    ceilings: { fast: ceilingsOf(environment, 'fast'), deep: ceilingsOf(environment, 'deep') },
    tuning: { fast: modeTuningOf(environment, 'fast'), deep: modeTuningOf(environment, 'deep') },
  };
}

/** The capabilities that the deployment publishes at `/v1/capabilities`, from its configuration. */
export function deploymentCapabilities(environment: DeploymentEnvironment): RunCapabilities {
  return capabilitiesOf(deploymentConfiguration(environment));
}

function optionalPositiveInt(environment: DeploymentEnvironment, name: string): number | undefined {
  const value = valueOf(environment, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!INTEGER.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw invalid(name, value, 'an integer above 0');
  }
  return parsed;
}

/** Optional per-owner active-run admission limit from `RESEARCH_OWNER_MAX_ACTIVE_RUNS`. */
export function ownerMaxActiveRunsOf(environment: DeploymentEnvironment): number | undefined {
  return optionalPositiveInt(environment, 'RESEARCH_OWNER_MAX_ACTIVE_RUNS');
}

/** Optional per-owner request rate limit (requests per minute) from `API_OWNER_RATE_LIMIT_PER_MINUTE`. */
export function ownerRateLimitPerMinuteOf(environment: DeploymentEnvironment): number | undefined {
  return optionalPositiveInt(environment, 'API_OWNER_RATE_LIMIT_PER_MINUTE');
}
