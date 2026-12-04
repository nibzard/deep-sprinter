import { z } from 'zod';
import { JEV_PROVIDER, MEASURED_JEV_CONFIGURATION, jevCalibrationOf, selectedJevModel } from '../providers/jev/contract';
import { FRONTIER_WRITER_PROVIDERS } from '../providers/writing/selection';
import { RESEARCH_MODE_PRESETS, type ModelSelection, type PresetLimits, type ResearchMode, type RunCapabilities } from '../research/runs/index';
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

/** The value of `.env.example` for a model that the deployment selects. It states no model. */
const FRONTIER_PLACEHOLDER = '<deployment-selected-model-id>';
/** The model of the decision adapter: `DECISION_MODEL`, or the model of the measured configuration. */
function decisionModelOf(environment: DeploymentEnvironment): string {
  return selectedJevModel(labelOf(environment, 'DECISION_MODEL', MEASURED_JEV_CONFIGURATION.model)) ?? MEASURED_JEV_CONFIGURATION.model;
}
/** A cost in dollars: digits, with an optional decimal part. */
const DECIMAL = /^\d+(?:\.\d+)?$/;
/** A duration in milliseconds: digits only. A duration is an integer of the contract, and that is a safe integer. */
const INTEGER = /^\d+$/;
const label = text(CONTRACT_LIMITS.writerLabelChars);

/** The value of a variable without the whitespace at its ends. An empty variable is the same as a variable that is not set. */
function valueOf(environment: DeploymentEnvironment, name: string): string | undefined {
  return environment[name]?.trim() || undefined;
}

function invalid(name: string, value: string, expected: string): ApiStartError {
  return new ApiStartError(`Invalid ${name}: ${JSON.stringify(value)} is not ${expected}.`);
}

function numberAboveZero(environment: DeploymentEnvironment, name: string, fallback: number, pattern: RegExp, expected: string): number {
  const value = valueOf(environment, name);
  if (value === undefined) return fallback;
  const number = Number(value);
  // An integer above the range of the contract would make the schema refuse each answer that states the limit.
  if (!pattern.test(value) || !Number.isFinite(number) || number <= 0 || (pattern === INTEGER && !Number.isSafeInteger(number))) {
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
    maxWallClockMs: numberAboveZero(environment, `${prefix}_WALL_CLOCK_MS`, preset.maxWallClockMs, INTEGER, 'an integer above 0'),
    evidenceDeadlineMs: numberAboveZero(environment, `${prefix}_EVIDENCE_DEADLINE_MS`, preset.evidenceDeadlineMs, INTEGER, 'an integer above 0'),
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
 * The frontier writer that the variables of the deployment name (spec.md §5.3), or `null` when they name none.
 * `FRONTIER_MODEL` without a value, or with the placeholder of `.env.example`, names no writer.
 */
function namedFrontier(environment: DeploymentEnvironment): ModelSelection | null {
  const model = valueOf(environment, 'FRONTIER_MODEL');
  if (model === undefined || model === FRONTIER_PLACEHOLDER) return null;
  return { provider: labelOf(environment, 'FRONTIER_PROVIDER', 'anthropic'), model };
}

/**
 * The frontier writer that the API offers (spec.md §5.3), or `null` when it offers none.
 *
 * The offer needs the two sides of the writer:
 * - A worker of the build can make the adapter of the writer: `frontierProviders` names the provider of the writer.
 * - The deployment configures the writer: `FRONTIER_MODEL` names a model, and the key of `FRONTIER_PROVIDER` has a
 *   value. A model without its key stops the start: the API would offer a writer that cannot write.
 *
 * A writer that no worker of the build can make stops nothing: the API offers the default writer only, and
 * `unservedFrontierWriter` names that writer.
 */
function offeredFrontier(environment: DeploymentEnvironment, frontierProviders: readonly string[]): ModelSelection | null {
  const selection = namedFrontier(environment);
  if (selection === null || !frontierProviders.includes(selection.provider)) return null;
  const key = `${selection.provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
  if (valueOf(environment, key) === undefined) {
    throw new ApiStartError(
      `${key} is not set. FRONTIER_MODEL names the frontier writer "${selection.model}" of the provider "${selection.provider}", and that writer needs the key of its provider. Set the key, or remove FRONTIER_MODEL to offer the default writer only.`,
    );
  }
  return selection;
}

/**
 * The frontier writer that the variables of the deployment name and that the API does not offer, or `null`. The API
 * offers the default writer only. The entry of the API reports the writer at its start.
 *
 * `configuration` is the configuration that `deploymentConfiguration` made from the same variables.
 */
export function unservedFrontierWriter(environment: DeploymentEnvironment, configuration: DeploymentConfiguration): ModelSelection | null {
  const selection = namedFrontier(environment);
  return selection === null || configuration.frontier !== null ? null : selection;
}

/**
 * The decision adapter of the deployment (spec.md §15): `DECISION_PROVIDER`. The API makes no decision, but it seals
 * the calibration of that adapter into each new run, and the worker gives the sealed calibration to the adapter. This
 * build knows `jev` only. A value that no adapter knows stops the start, and the message names the value, as it stops
 * the worker. The local adapter `structured-decisions` is the work of T066.
 */
function checkDecisionProvider(environment: DeploymentEnvironment): void {
  const name = valueOf(environment, 'DECISION_PROVIDER');
  if (name !== undefined && name !== JEV_PROVIDER) throw new ApiStartError(`DECISION_PROVIDER is "${name}". This build seals the calibration of "jev" only.`);
}

/**
 * The configuration of the deployment for research runs (spec.md §2.4, §5.3, §15), as the API reads it from its
 * variables. The service seals it into each new run. An entry point calls this before it opens a connection.
 *
 * The calibration is that of the decision adapter for the model of `DECISION_MODEL` (`jevCalibrationOf`). The worker
 * makes the same calibration from the same variables, so a run that the API admits gets the decision provider of a
 * worker of the same deployment without an error of the adapter (T109).
 *
 * `frontierProviders` are the providers with an adapter of a frontier writer in the build. The default is the list of
 * this build (`FRONTIER_WRITER_PROVIDERS`). A test gives the list of another build.
 */
export function deploymentConfiguration(
  environment: DeploymentEnvironment,
  frontierProviders: readonly string[] = FRONTIER_WRITER_PROVIDERS,
): DeploymentConfiguration {
  const research = {
    provider: labelOf(environment, 'RESEARCH_PROVIDER', 'cerebras'),
    model: labelOf(environment, 'RESEARCH_MODEL', 'qwen-3.8-27b'),
  };
  const frontier = offeredFrontier(environment, frontierProviders);
  checkDecisionProvider(environment);
  return {
    writerModes: frontier === null ? ['default'] : ['default', 'sota'],
    research,
    frontier,
    calibration: jevCalibrationOf(decisionModelOf(environment)),
    ceilings: { fast: ceilingsOf(environment, 'fast'), deep: ceilingsOf(environment, 'deep') },
  };
}

/** The capabilities that the deployment publishes at `/v1/capabilities`, from its configuration. */
export function deploymentCapabilities(environment: DeploymentEnvironment): RunCapabilities {
  return capabilitiesOf(deploymentConfiguration(environment));
}
