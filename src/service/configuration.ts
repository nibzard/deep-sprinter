import { createHash } from 'node:crypto';
import {
  mapResearchModeToDepth,
  offeredWriterModes,
  resolvePreset,
  type ModeTuning,
  type ModelSelection,
  type PresetLimits,
  type ResearchMode,
  type ResearchRun,
  type RunCapabilities,
  type RunLimits,
  type RunPolicy,
} from '../research/runs/index';
import type { RunParams } from './index';

/** The one harness type that the `/v1` contract defines (`MassivelyParallelHarness`). */
const HARNESS_TYPE = 'massively_parallel';

/**
 * The configuration of the deployment for research runs (spec.md §2.4, §8.3). An entry point reads it, and the service
 * makes its run policy from it. The values come from the deployment and not from a request.
 */
export type DeploymentConfiguration = RunPolicy;

/** Makes the run policy: a sealed copy of the configuration, so that a later change of the configuration does not change a running service. */
export function runPolicyOf(configuration: DeploymentConfiguration): RunPolicy {
  const { writerModes, research, frontier, calibration, ceilings, tuning } = configuration;
  const ceiling = (limits: Partial<PresetLimits> | undefined): Partial<PresetLimits> | undefined =>
    limits === undefined ? undefined : Object.freeze({ ...limits });
  const sealed = (values: Partial<ModeTuning> | undefined): Partial<ModeTuning> | undefined =>
    values === undefined ? undefined : Object.freeze({ ...values });
  return Object.freeze({
    writerModes: Object.freeze([...writerModes]),
    research: sealedModel(research),
    frontier: frontier === null ? null : sealedModel(frontier),
    calibration: Object.freeze({ ...calibration, thresholds: Object.freeze({ ...calibration.thresholds }) }),
    ...(ceilings === undefined ? {} : { ceilings: Object.freeze({ fast: ceiling(ceilings.fast), deep: ceiling(ceilings.deep) }) }),
    ...(tuning === undefined ? {} : { tuning: Object.freeze({ fast: sealed(tuning.fast), deep: sealed(tuning.deep) }) }),
  });
}

function sealedModel(selection: ModelSelection): ModelSelection {
  return Object.freeze({ ...selection });
}

/**
 * The capabilities of the deployment (spec.md §8.3), from the policy. The default writer is the research model.
 * Each limit is the limit of the preset, with the ceilings of the policy in the place of the values of spec.md §2.4.
 */
export function capabilitiesOf(policy: RunPolicy): RunCapabilities {
  const writerModes = offeredWriterModes(policy);
  const limitsOf = (mode: ResearchMode): PresetLimits => {
    const preset = resolvePreset(policy, mode);
    return { maxCostUsd: preset.maxCostUsd, maxWallClockMs: preset.maxWallClockMs, evidenceDeadlineMs: preset.evidenceDeadlineMs };
  };
  return {
    defaultWriterLabel: policy.research.model,
    writerModes,
    sotaAvailable: writerModes.includes('sota'),
    limits: { fast: limitsOf('fast'), deep: limitsOf('deep') },
  };
}

/** The effective request of an admitted run. Admission applied the defaults and removed the whitespace of the topic. */
export function paramsOf(run: ResearchRun): RunParams {
  const { topic, mode, optimizeFor, reportWriterMode, limits } = run.request;
  return {
    topic,
    depth: mapResearchModeToDepth(mode),
    optimizeFor,
    harness: { type: HARNESS_TYPE, reportWriterMode, ...limits },
  };
}

/** The limits in force for the run: the limits of the preset, lowered by the limits of the request. Admission computed them. */
export function limitsOf(run: ResearchRun): RunLimits {
  const { maxBranches, maxSearchRequests, researchDeadlineMs, maxCostUsd, maxWallClockMs } = run.configuration.limits;
  return { maxBranches, maxSearchRequests, researchDeadlineMs, maxCostUsd, maxWallClockMs };
}

/**
 * The request hash of the idempotency key: the SHA-256 of the effective request in a canonical JSON form. The keys of
 * each object are in the lexical order, so that two requests with the same values have the same hash.
 */
export function requestHashOf(params: RunParams): string {
  return createHash('sha256').update(canonicalJson(params), 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
