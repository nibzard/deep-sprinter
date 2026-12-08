import type { CalibrationSettings, ModelSelection, ResearchMode, ResearchRun, ReportWriterMode } from './types';

/** The limits of one mode that a deployment can override. They are the `limits` of `/v1/capabilities`. */
export interface PresetLimits {
  readonly maxCostUsd: number;
  readonly maxWallClockMs: number;
  readonly evidenceDeadlineMs: number;
}

/**
 * The values of one mode that set how a run makes its work. A limit bounds what a run can spend. A tuning value shapes
 * one kind of call: the time that it gets, what it reads and what it states.
 *
 * The API reads the values from the variables of the deployment, and admission seals them into each run. A retry, a
 * restart and a worker of another process then use the values of the admission of the run.
 *
 * The names of the members have no `token`, because the store refuses a member of a run row whose name has that word
 * (`refuseSecrets`). A budget that counts tokens states its unit in its comment.
 */
export interface ModeTuning {
  /** Time that synthesis and verification keep for themselves ("Synthesis + verification time budget"). The writer gets the time that the verification leaves. */
  readonly synthesisVerificationMs: number;
  /** The passages that one extraction reads, at the most. The port refuses more sources than `PROVIDER_LIMITS.sourcesPerExtraction`. */
  readonly extractionPassages: number;
  /** The claims that one extraction states, at the most. The limit of the completion tokens of the role bounds the answer. */
  readonly extractionClaims: number;
  /** The input tokens of the evidence that the context of a report writer holds, at the most (spec.md §5.3). */
  readonly writerContextBudget: number;
  /** The largest number of completion tokens of one call of a report writer. The reasoning tokens are completion tokens. */
  readonly writerCompletionBudget: number;
}

/** The values of one research mode (spec.md §2.4), with the least limits that admission accepts. */
export interface ModePreset extends PresetLimits {
  /** Number of branches that the first research plan opens. */
  readonly initialBranches: { readonly min: number; readonly max: number };
  /** Maximum number of research branches, with follow-ups. */
  readonly maxBranches: number;
  readonly maxSearchRequests: number;
  readonly maxSearchRoundsPerBranch: number;
  /** Least time for research before synthesis: the speculative search, the plan and the first extraction. */
  readonly minimumResearchMs: number;
  /** Least spend for that research. */
  readonly minimumResearchCostUsd: number;
  /** Estimated charge of one synthesis, by writer mode. */
  readonly synthesisCostUsd: { readonly default: number; readonly sota: number };
  /** Estimated charge of the verification pass. */
  readonly verificationCostUsd: number;
  /** The values that set how a run of the mode makes its work. */
  readonly tuning: ModeTuning;
}

function preset(values: ModePreset): ModePreset {
  return Object.freeze({
    ...values,
    initialBranches: Object.freeze({ ...values.initialBranches }),
    synthesisCostUsd: Object.freeze({ ...values.synthesisCostUsd }),
    tuning: Object.freeze({ ...values.tuning }),
  });
}

/**
 * The Fast and Deep presets.
 *
 * `initialBranches` to `maxWallClockMs` and `maxCostUsd` are the values of spec.md §2.4. `tuning.synthesisVerificationMs`
 * is also a value of that table. The other values are proposed, because the specification gives no number for them:
 * - `minimumResearchMs` is the target for the first useful finding (p50) of spec.md §2.4.
 * - `minimumResearchCostUsd` is the estimated charge of one search request, one plan and one extraction at the
 *   illustrative rates of spec.md §12.2.
 * - `synthesisCostUsd` of Deep is the synthesis of spec.md §12.2. A Fast report is about half as long, so Fast is half.
 * - `verificationCostUsd` is the charge of one synthesis with the default writer, because verification uses the
 *   decision provider and escalates to the research model.
 * - `tuning.extractionPassages` and `tuning.extractionClaims` are what one extraction reads and states since T018.
 * - `tuning.writerContextBudget` is the range of spec.md §5.3: Fast gets the bottom and Deep the top. The limit of the
 *   completion tokens leaves room for the reasoning of the writer above the desired output of the report.
 * Tune the proposed values with measured prices and latencies.
 */
export const RESEARCH_MODE_PRESETS: Readonly<Record<ResearchMode, ModePreset>> = Object.freeze({
  fast: preset({
    initialBranches: { min: 4, max: 8 },
    maxBranches: 16,
    maxSearchRequests: 24,
    maxSearchRoundsPerBranch: 2,
    evidenceDeadlineMs: 8_000,
    maxWallClockMs: 60_000,
    maxCostUsd: 0.35,
    minimumResearchMs: 3_000,
    minimumResearchCostUsd: 0.01,
    synthesisCostUsd: { default: 0.013, sota: 0.105 },
    verificationCostUsd: 0.013,
    tuning: {
      synthesisVerificationMs: 17_000,
      extractionPassages: 50,
      extractionClaims: 10,
      writerContextBudget: 15_000,
      writerCompletionBudget: 12_288,
    },
  }),
  deep: preset({
    initialBranches: { min: 12, max: 24 },
    maxBranches: 64,
    maxSearchRequests: 100,
    maxSearchRoundsPerBranch: 3,
    evidenceDeadlineMs: 20_000,
    maxWallClockMs: 120_000,
    maxCostUsd: 1.5,
    minimumResearchMs: 3_000,
    minimumResearchCostUsd: 0.01,
    synthesisCostUsd: { default: 0.026, sota: 0.21 },
    verificationCostUsd: 0.026,
    tuning: {
      synthesisVerificationMs: 40_000,
      extractionPassages: 50,
      extractionClaims: 10,
      writerContextBudget: 50_000,
      writerCompletionBudget: 12_288,
    },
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
  /** Tuning values that replace the values of the preset, by mode. */
  tuning?: Partial<Record<ResearchMode, Partial<ModeTuning>>>;
}

/** The preset of `mode` with the limits and the tuning values of the policy in the place of the values of the preset. */
export function resolvePreset(policy: RunPolicy, mode: ResearchMode): ModePreset {
  const preset = RESEARCH_MODE_PRESETS[mode];
  return { ...preset, ...policy.ceilings?.[mode], tuning: { ...preset.tuning, ...policy.tuning?.[mode] } };
}

/**
 * The tuning values in force for a run. Admission seals them into the run. A run without them uses the values of the
 * preset of its mode: a run that a build before the tuning values admitted, and a run of a test.
 */
export function tuningOf(run: Pick<ResearchRun, 'request' | 'configuration'>): ModeTuning {
  return { ...RESEARCH_MODE_PRESETS[run.request.mode].tuning, ...run.configuration.tuning };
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
    maxWallClockMs: preset.minimumResearchMs + preset.tuning.synthesisVerificationMs,
  };
}

/** The share of the verification in the time of synthesis and verification. The specification asks for an explicit window and gives no split. */
const VERIFICATION_SHARE = 1 / 5;

/**
 * What a run keeps for its report: the time and the spend of its selected writer and of its verification. The research
 * admits no work that needs one of them (spec.md §2.4, §7.2). The writer gets the time that the verification leaves.
 */
export function finalizationReserveOf(run: ResearchRun) {
  const preset = RESEARCH_MODE_PRESETS[run.request.mode];
  const { synthesisVerificationMs } = tuningOf(run);
  return {
    totalMs: synthesisVerificationMs,
    verificationMs: Math.round(synthesisVerificationMs * VERIFICATION_SHARE),
    writerCostUsd: preset.synthesisCostUsd[run.configuration.writer.mode],
    verificationCostUsd: preset.verificationCostUsd,
  };
}

/**
 * The time at which the report of the run is final, in UTC milliseconds. Synthesis and verification have their time
 * budget from the start of the synthesis. The admission gives the research a deadline that leaves that budget inside
 * the wall clock of the run (spec.md §2.4), so the report is final before the wall clock ends. A synthesis that
 * starts after the deadline of the research has the time that is left there. Without the time of the start, the
 * synthesis starts when the research ends at its deadline.
 */
export function finalizationDeadlineOf(run: ResearchRun, synthesisStartedAt?: number): number {
  const researchEnd = Date.parse(run.createdAt) + run.configuration.limits.researchDeadlineMs;
  const start = Math.min(synthesisStartedAt ?? researchEnd, researchEnd);
  return start + finalizationReserveOf(run).totalMs;
}

/** The time at which the drafting ends. The verification has its window after it (spec.md §2.4). */
export function synthesisDeadlineOf(run: ResearchRun, synthesisStartedAt?: number): number {
  return finalizationDeadlineOf(run, synthesisStartedAt) - finalizationReserveOf(run).verificationMs;
}
