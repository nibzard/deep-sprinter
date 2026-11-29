import type { CalibrationSettings, ModelSelection, ResearchMode, ReportWriterMode } from './types';

/** The limits of one mode that a deployment can override. They are the `limits` of `/v1/capabilities`. */
export interface PresetLimits {
  readonly maxCostUsd: number;
  readonly maxWallClockMs: number;
  readonly evidenceDeadlineMs: number;
}

/** The values of one research mode (spec.md §2.4), with the least limits that admission accepts. */
export interface ModePreset extends PresetLimits {
  /** Number of branches that the first research plan opens. */
  readonly initialBranches: { readonly min: number; readonly max: number };
  /** Maximum number of research branches, with follow-ups. */
  readonly maxBranches: number;
  readonly maxSearchRequests: number;
  readonly maxSearchRoundsPerBranch: number;
  /** Time that synthesis and verification keep for themselves ("Synthesis + verification time budget"). */
  readonly synthesisVerificationMs: number;
  /** Least time for research before synthesis: the speculative search, the plan and the first extraction. */
  readonly minimumResearchMs: number;
  /** Least spend for that research. */
  readonly minimumResearchCostUsd: number;
  /** Estimated charge of one synthesis, by writer mode. */
  readonly synthesisCostUsd: { readonly default: number; readonly sota: number };
  /** Estimated charge of the verification pass. */
  readonly verificationCostUsd: number;
}

function preset(values: ModePreset): ModePreset {
  return Object.freeze({
    ...values,
    initialBranches: Object.freeze({ ...values.initialBranches }),
    synthesisCostUsd: Object.freeze({ ...values.synthesisCostUsd }),
  });
}

/**
 * The Fast and Deep presets.
 *
 * `initialBranches` to `maxWallClockMs` and `maxCostUsd` are the values of spec.md §2.4. The other values are
 * proposed, because the specification gives no number for them:
 * - `minimumResearchMs` is the target for the first useful finding (p50) of spec.md §2.4.
 * - `minimumResearchCostUsd` is the estimated charge of one search request, one plan and one extraction at the
 *   illustrative rates of spec.md §12.2.
 * - `synthesisCostUsd` of Deep is the synthesis of spec.md §12.2. A Fast report is about half as long, so Fast is half.
 * - `verificationCostUsd` is the charge of one synthesis with the default writer, because verification uses the
 *   decision provider and escalates to the research model.
 * Tune the proposed values with measured prices and latencies.
 */
export const RESEARCH_MODE_PRESETS: Readonly<Record<ResearchMode, ModePreset>> = Object.freeze({
  fast: preset({
    initialBranches: { min: 4, max: 8 },
    maxBranches: 16,
    maxSearchRequests: 24,
    maxSearchRoundsPerBranch: 2,
    evidenceDeadlineMs: 8_000,
    synthesisVerificationMs: 17_000,
    maxWallClockMs: 60_000,
    maxCostUsd: 0.35,
    minimumResearchMs: 3_000,
    minimumResearchCostUsd: 0.01,
    synthesisCostUsd: { default: 0.013, sota: 0.105 },
    verificationCostUsd: 0.013,
  }),
  deep: preset({
    initialBranches: { min: 12, max: 24 },
    maxBranches: 64,
    maxSearchRequests: 100,
    maxSearchRoundsPerBranch: 3,
    evidenceDeadlineMs: 20_000,
    synthesisVerificationMs: 40_000,
    maxWallClockMs: 120_000,
    maxCostUsd: 1.5,
    minimumResearchMs: 3_000,
    minimumResearchCostUsd: 0.01,
    synthesisCostUsd: { default: 0.026, sota: 0.21 },
    verificationCostUsd: 0.026,
  }),
});

/** The server policy that admission applies to each request. The deployment configures it. */
export interface RunPolicy {
  /** Report writer modes that the deployment offers. `sota` also needs `frontier`. */
  writerModes: readonly ReportWriterMode[];
  /** Provider and model for the plan, the extraction, the branch analysis and the `default` report writer. */
  research: ModelSelection;
  /** Provider and model of the `sota` report writer. `null` when the deployment has no SOTA writer. */
  frontier: ModelSelection | null;
  calibration: CalibrationSettings;
  /** Limits that replace the values of spec.md §2.4, by mode. */
  ceilings?: Partial<Record<ResearchMode, Partial<PresetLimits>>>;
}

/** The preset of `mode` with the limits of the policy in the place of the values of spec.md §2.4. */
export function resolvePreset(policy: RunPolicy, mode: ResearchMode): ModePreset {
  return { ...RESEARCH_MODE_PRESETS[mode], ...policy.ceilings?.[mode] };
}

function addUsd(...values: number[]): number {
  // Addition in micro-dollars keeps a sum such as 0.013 + 0.013 + 0.01 equal to 0.036.
  const micro = values.reduce((sum, value) => sum + Math.round(value * 1_000_000), 0);
  return micro / 1_000_000;
}

/**
 * The least cost and wall-clock that a run accepts (spec.md §4.2, §7.2).
 * Research needs its minimum. Synthesis with verification needs its reserve before research work is admitted.
 */
export function minimumLimits(
  preset: ModePreset,
  writerMode: ReportWriterMode,
): { maxCostUsd: number; maxWallClockMs: number } {
  return {
    maxCostUsd: addUsd(preset.minimumResearchCostUsd, preset.synthesisCostUsd[writerMode], preset.verificationCostUsd),
    maxWallClockMs: preset.minimumResearchMs + preset.synthesisVerificationMs,
  };
}
