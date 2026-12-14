import { PLAN_CAPS } from './queries';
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
  /** The most branches that the task of the plan asks for. The coordinator keeps at least the initial branches of the intake. */
  readonly planMaxBranches: number;
  /**
   * The time for which the task of the plan waits for the results of the first search of the run, in milliseconds. The
   * plan reads the title, the link and the start of the text of the results that the ledger holds at the end of the
   * wait. A value of 0 makes the plan read the question only.
   */
  readonly planEvidenceWaitMs: number;
  /**
   * The milliseconds that one dollar of estimated cost adds to the denominator of the priority of a follow-up, for the
   * `balanced` preference of a request (`src/worker/followup.ts`). A larger value admits fewer costly follow-ups.
   */
  readonly followUpCostWeight: number;
  /**
   * The least benefit `importance * uncertainty * novelty`, in percent, that admits a follow-up for the `balanced`
   * preference of a request. A larger value admits fewer follow-ups of a small gain.
   */
  readonly followUpMinBenefitPercent: number;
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
  /**
   * The reserve for one synthesis with the `sota` writer on a frontier model whose price this build does not know. A
   * model of `ANTHROPIC_MODEL_PRICES` gets `frontierWriterCostUsd`. The reserve of the `default` writer is
   * `defaultWriterCostUsd` of `tuning`.
   */
  readonly sotaCostUsd: number;
  /** Estimated charge of the verification pass of a report. */
  readonly verificationCostUsd: number;
  /** The values that set how a run of the mode makes its work. */
  readonly tuning: ModeTuning;
}

function preset(values: ModePreset): ModePreset {
  return Object.freeze({
    ...values,
    initialBranches: Object.freeze({ ...values.initialBranches }),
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
 * - `sotaCostUsd` of Deep is the synthesis of spec.md §12.2. A Fast report is about half as long, so Fast is half.
 *   The value is for a frontier model of an unknown price. A model of the price table of Anthropic reserves the
 *   reservation of its call.
 * - The charge of the `default` writer is `defaultWriterCostUsd` of the tuning values: the reservation of its call.
 * - `verificationCostUsd` of Fast is the largest charge of the checks of one report in the baseline of 2026-12-08
 *   ($0.0167 over 8 runs) with a margin. Deep has twice that value, because its report is twice as long. No
 *   measurement of Deep exists.
 * - `tuning.extractionPassages` and `tuning.extractionClaims` are what one extraction reads and states since T018.
 * - `tuning.writerContextBudget` is the range of spec.md §5.3: Fast gets the bottom and Deep the top. The limit of the
 *   completion tokens leaves room for the reasoning of the writer above the desired output of the report.
 * - `tuning.planMaxBranches` is the count that the task of the plan asked for since T018. The baseline of 2026-12-08
 *   states 5 branches in 9 runs of 12, at an intake target of 7 or 8: the count stops the plan before the intake does.
 *   A Fast run has 24 search requests, so 8 branches need 2 or 3 queries each. Measure before you change the value.
 * - `tuning.planEvidenceWaitMs` gives the plan the results of the first search when that search is fast enough. In the
 *   baseline of 2026-12-08 (Fast), the first search recorded its sources 1.01 to 1.46 seconds after the creation of
 *   the run, and the task of the plan started 0.1 to 0.2 seconds after that creation. Fast waits 1.5 seconds from the
 *   start of its task of the plan. Deep waits twice that time, because it has twice the time for research. No
 *   measurement of Deep exists.
 * - `tuning.followUpCostWeight` and `tuning.followUpMinBenefitPercent` are the values of the preference `balanced` of
 *   the ranking of the follow-ups (`src/worker/followup.ts`), as they were before they were tuning values. No
 *   measurement supports another value.
 * Tune the proposed values with measured prices and latencies.
 */
export const RESEARCH_MODE_PRESETS: Readonly<Record<ResearchMode, ModePreset>> = Object.freeze({
  fast: preset({
    initialBranches: { min: 4, max: 8 },
    maxBranches: 16,
    maxSearchRequests: 24,
    maxSearchRoundsPerBranch: 2,
    evidenceDeadlineMs: 15_000,
    maxWallClockMs: 60_000,
    maxCostUsd: 0.35,
    minimumResearchMs: 3_000,
    minimumResearchCostUsd: 0.01,
    sotaCostUsd: 0.105,
    verificationCostUsd: 0.018,
    tuning: {
      synthesisVerificationMs: 17_000,
      extractionPassages: 50,
      extractionClaims: 10,
      writerContextBudget: 15_000,
      writerCompletionBudget: 12_288,
      planMaxBranches: PLAN_CAPS.branches,
      planEvidenceWaitMs: 1_500,
      followUpCostWeight: 35_000,
      followUpMinBenefitPercent: 20,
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
    sotaCostUsd: 0.21,
    verificationCostUsd: 0.036,
    tuning: {
      synthesisVerificationMs: 40_000,
      extractionPassages: 50,
      extractionClaims: 10,
      writerContextBudget: 50_000,
      writerCompletionBudget: 12_288,
      planMaxBranches: PLAN_CAPS.branches,
      planEvidenceWaitMs: 3_000,
      followUpCostWeight: 35_000,
      followUpMinBenefitPercent: 20,
    },
  }),
});

/**
 * The prices of a million tokens of the hosted research model, in micro-USD. They are the prices of the measured
 * configuration of its adapter (`MEASURED_CEREBRAS_CONFIGURATION`), and a test pins the two together. The reserve of the
 * `default` report writer is an estimate from them. A deployment with a research model of other prices, as a local
 * model, gets the estimate at these prices.
 */
export const RESEARCH_MODEL_PRICES = Object.freeze({ input: 990_000, output: 1_490_000 });

/** The price of a million input tokens and of a million output tokens, in micro-USD. */
export interface ModelPrices {
  readonly input: number;
  readonly output: number;
}

/**
 * The prices of a million tokens of each model of Anthropic that this build knows. They are the prices that the
 * provider published on 2026-11-03 for a prompt of 100K tokens or fewer. The adapter of the frontier writer
 * (`src/providers/anthropic`) reads the same table, so the reserve of a run and the reservation of its call use one
 * price list. The API and the worker stop their start at a model that is not in the table: a reserve at a wrong price
 * admits work that the limit of the run cannot pay.
 */
export const ANTHROPIC_MODEL_PRICES: Readonly<Record<string, ModelPrices>> = Object.freeze({
  'claude-opus-5-5': Object.freeze({ input: 4_000_000, output: 20_000_000 }),
  'claude-sonnet-5-5': Object.freeze({ input: 2_000_000, output: 10_000_000 }),
  'claude-haiku-5-5': Object.freeze({ input: 100_000, output: 500_000 }),
  'claude-opus-5': Object.freeze({ input: 5_000_000, output: 25_000_000 }),
  'claude-opus-4-8': Object.freeze({ input: 5_000_000, output: 25_000_000 }),
  'claude-opus-4-7': Object.freeze({ input: 5_000_000, output: 25_000_000 }),
  'claude-opus-4-6': Object.freeze({ input: 5_000_000, output: 25_000_000 }),
  'claude-sonnet-5': Object.freeze({ input: 2_000_000, output: 10_000_000 }),
  'claude-sonnet-4-6': Object.freeze({ input: 3_000_000, output: 15_000_000 }),
  'claude-fable-5-2': Object.freeze({ input: 8_000_000, output: 40_000_000 }),
  'claude-fable-5-1': Object.freeze({ input: 10_000_000, output: 50_000_000 }),
  'claude-fable-5': Object.freeze({ input: 10_000_000, output: 50_000_000 }),
});

/**
 * The input tokens of the most ample request of a frontier report writer for each token of the budget of the evidence
 * of its context and of the margin of the request. The context of a writer counts one token for three characters
 * (`CHARACTERS_PER_TOKEN` of `src/providers/writing/context.ts`). The adapter of Anthropic estimates one token for two
 * ASCII characters, and no measurement of that adapter states the count of the provider. The reserve uses the same
 * estimate, so the research protects what the call reserves.
 */
const FRONTIER_TOKENS_PER_CONTEXT_TOKEN = 3 / 2;

/** The prices of the frontier model of a selection, or `undefined` for a model whose price this build does not know. */
export function frontierModelPrices(frontier: ModelSelection): ModelPrices | undefined {
  return Object.hasOwn(ANTHROPIC_MODEL_PRICES, frontier.model) ? ANTHROPIC_MODEL_PRICES[frontier.model] : undefined;
}

/**
 * The spend that one call of the `sota` report writer reserves at the most on a model of the price table: the estimate
 * of the adapter of Anthropic for a prompt at the budget of the evidence of the run and at the margin of the request,
 * and the limit of the completion tokens of the run. The value rounds up to a thousandth of a dollar.
 */
export function frontierWriterCostUsd(tuning: ModeTuning, prices: ModelPrices): number {
  const microUsd =
    priceOf(Math.ceil((tuning.writerContextBudget + WRITER_REQUEST_MARGIN_TOKENS) * FRONTIER_TOKENS_PER_CONTEXT_TOKEN), prices.input) +
    priceOf(tuning.writerCompletionBudget, prices.output);
  return Math.ceil(microUsd / 1_000) / 1_000;
}

/**
 * The tokens of the request of a report writer above the budget of the evidence of its context: the instructions, the
 * question, the plan, the citation index and the marks of the blocks. The largest request of the baseline of 2026-12-08
 * had 3,046 such tokens: 18,046 input tokens at a budget of 15,000.
 */
export const WRITER_REQUEST_MARGIN_TOKENS = 4_000;

/** The price of `tokens` tokens at a price per million tokens, in whole micro-USD. It is the arithmetic of `costOf` of the adapter. */
const priceOf = (tokens: number, microUsdPerMillionTokens: number): number => Math.ceil((tokens * microUsdPerMillionTokens) / 1_000_000);

/**
 * The spend that one call of the `default` report writer reserves at the most: its prompt at the budget of the evidence
 * of the run and at the margin of the request, and the limit of the completion tokens of the run (spec.md §7.2). The
 * research admits no work that needs this spend. The value rounds up to a thousandth of a dollar.
 */
export function defaultWriterCostUsd(tuning: ModeTuning): number {
  const microUsd =
    priceOf(tuning.writerContextBudget + WRITER_REQUEST_MARGIN_TOKENS, RESEARCH_MODEL_PRICES.input) +
    priceOf(tuning.writerCompletionBudget, RESEARCH_MODEL_PRICES.output);
  return Math.ceil(microUsd / 1_000) / 1_000;
}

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
  // Addition in micro-dollars keeps a sum such as 0.038 + 0.018 + 0.01 equal to 0.066.
  const micro = values.reduce((sum, value) => sum + Math.round(value * 1_000_000), 0);
  return micro / 1_000_000;
}

/**
 * The least cost and wall-clock that a run accepts (spec.md §4.2, §7.2).
 * Research needs its minimum. Synthesis with verification needs its reserve before research work is admitted.
 * `writer` is the provider and model that write the report in `writerMode`. Without it, the `sota` writer reserves
 * the estimate of the preset for a frontier model of an unknown price.
 */
export function minimumLimits(
  preset: ModePreset,
  writerMode: ReportWriterMode,
  writer: ModelSelection | null = null,
): { maxCostUsd: number; maxWallClockMs: number } {
  return {
    maxCostUsd: addUsd(preset.minimumResearchCostUsd, writerCostUsd(preset, writerMode, preset.tuning, writer), preset.verificationCostUsd),
    maxWallClockMs: preset.minimumResearchMs + preset.tuning.synthesisVerificationMs,
  };
}

/**
 * The spend that a run keeps for one call of its report writer: the reservation of the `default` writer at the tuning
 * values of the run, or the reservation of the `sota` writer at the prices of the frontier model of the run. A frontier
 * model of an unknown price gets the estimate of the preset.
 */
function writerCostUsd(preset: ModePreset, writerMode: ReportWriterMode, tuning: ModeTuning, writer: ModelSelection | null): number {
  if (writerMode === 'default') return defaultWriterCostUsd(tuning);
  const prices = writer === null ? undefined : frontierModelPrices(writer);
  return prices === undefined ? preset.sotaCostUsd : frontierWriterCostUsd(tuning, prices);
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
    writerCostUsd: writerCostUsd(preset, run.configuration.writer.mode, tuningOf(run), run.configuration.writer),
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
