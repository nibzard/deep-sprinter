import type { RunIntake } from './intake';
import type { ModeTuning } from './presets';

export type Id = string;
export type ISODateTime = string;

/** `fast` and `deep` set the research depth (spec.md §2.4). */
export type ResearchMode = 'fast' | 'deep';
/** The values of `depth` in the `/v1` contract. `quick` runs the Fast preset and `deep` runs the Deep preset. */
export type ApiDepth = 'quick' | 'deep';
export type OptimizeFor = 'latency' | 'balanced' | 'quality';
export type ReportWriterMode = 'default' | 'sota';

/** A status of a run that can still change. */
export type ActiveRunStatus = 'queued' | 'researching' | 'synthesizing' | 'verifying';
/** A status of a run that does not change again. */
export type TerminalRunStatus = 'completed' | 'partial' | 'failed' | 'cancelled';
export type RunLifecycleStatus = ActiveRunStatus | TerminalRunStatus;

export const TERMINAL_RUN_STATUSES: readonly TerminalRunStatus[] = ['completed', 'partial', 'failed', 'cancelled'];

export function isTerminalStatus(status: RunLifecycleStatus): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

/**
 * Why the research of a run stopped (spec.md §4.6, §8.3):
 * `sufficient`: the coverage is adequate. `low_expected_value`: more evidence is unlikely to change the answer.
 * `deadline`: the time limit for evidence collection ended. `budget`: the research reached a limit on work or on
 * spend (spec.md §4.6): its spend limit, or a cap on its follow-ups, its tasks, its attempts or the depth of a branch.
 * `user_finalize`: a client sent the finalize action. `degraded`: a fallback produced the result.
 */
export const RUN_STOP_REASONS = [
  'sufficient',
  'low_expected_value',
  'deadline',
  'budget',
  'user_finalize',
  'degraded',
] as const;
export type RunStopReason = (typeof RUN_STOP_REASONS)[number];
/** The stop reasons that the `/v1` contract publishes for a run. The service and the evidence domain use this name. */
export type StopReason = RunStopReason;
/** The stop reasons that a frozen dossier publishes (spec.md §6). A dossier has no `low_expected_value`. */
export type DossierStopReason = Exclude<StopReason, 'low_expected_value'>;

export function isRunStopReason(value: unknown): value is RunStopReason {
  return (RUN_STOP_REASONS as readonly unknown[]).includes(value);
}

export interface MassivelyParallelHarness {
  type: 'massively_parallel';
  reportWriterMode?: ReportWriterMode;
  maxBranches?: number;
  maxSearchRequests?: number;
  researchDeadlineMs?: number;
  maxCostUsd?: number;
  maxWallClockMs?: number;
}

/**
 * Why a plan asks for a query (spec.md §4.4). The purpose selects the search provider: `broad` is a query on the
 * topic, `semantic` is a query that needs an understanding of its meaning, `niche` is a difficult query or a query on
 * a subject that few pages cover, and `independent` is a search for sources that do not depend on the other queries.
 */
export const QUERY_PURPOSES = ['broad', 'semantic', 'niche', 'independent'] as const;
export type QueryPurpose = (typeof QUERY_PURPOSES)[number];

/** An assumption that a plan makes about an ambiguous question (spec.md §4.2). The clients read each one at once. */
export interface PlanAssumption {
  id: Id;
  text: string;
}

export interface ResearchPlan {
  question: string;
  /** The assumptions that the plan makes about an ambiguous question. A question that needs none has no assumptions. */
  assumptions?: PlanAssumption[];
  requiredQuestions: { id: Id; text: string; importance: number }[];
  branches: {
    id: Id;
    objective: string;
    requiredQuestionIds: Id[];
    queries: string[];
    /** `queryPurposes[i]` is the purpose of `queries[i]`. A branch that states no purpose asks for `broad` queries. */
    queryPurposes?: QueryPurpose[];
    hypothesis?: string;
  }[];
}

export interface RunCapabilities {
  defaultWriterLabel: string;
  writerModes: ReportWriterMode[];
  sotaAvailable: boolean;
  limits: {
    fast: { maxCostUsd: number; maxWallClockMs: number; evidenceDeadlineMs: number };
    deep: { maxCostUsd: number; maxWallClockMs: number; evidenceDeadlineMs: number };
  };
}

/** Maps UI/domain ResearchMode ('fast' | 'deep') onto legacy /v1 depth ('quick' | 'deep'). */
export function mapResearchModeToDepth(mode: ResearchMode): ApiDepth {
  return mode === 'fast' ? 'quick' : 'deep';
}

/** Maps the `/v1` depth of a request onto the research mode that selects the preset (spec.md §8.3). */
export function mapDepthToResearchMode(depth: ApiDepth): ResearchMode {
  return depth === 'deep' ? 'deep' : 'fast';
}

/** The limits that a client can send in `harness`. They are also the `limits` that the `/v1` contract returns for a run. */
export interface RunLimits {
  maxBranches: number;
  maxSearchRequests: number;
  /** Time limit for evidence collection. It does not include the time reserved for synthesis and verification. */
  researchDeadlineMs: number;
  maxCostUsd: number;
  maxWallClockMs: number;
}

/** The limits in force for a run: the values of spec.md §2.4, lowered by the values of the request. */
export interface EffectiveLimits extends RunLimits {
  maxSearchRoundsPerBranch: number;
}

/** Limit values that a client sent. An omitted limit has no key. */
export type RequestedLimits = Partial<RunLimits>;

/** A provider with one of its models. */
export interface ModelSelection {
  provider: string;
  model: string;
  /** Version or revision of the model, when the provider reports one. */
  version?: string;
}

/** The report writer of a run (spec.md §5.3). */
export interface WriterSelection extends ModelSelection {
  mode: ReportWriterMode;
}

/**
 * The decision thresholds that a run uses (spec.md §5.2, §5.4).
 * A threshold of one model does not apply to another model, so the settings name their model and their version.
 */
export interface CalibrationSettings {
  providerId: string;
  modelId: string;
  version: string;
  /** Threshold by decision type, as a number from 0 to 1. */
  thresholds: Readonly<Record<string, number>>;
}

/** The resolved configuration of a run. Admission seals it on the run, so that a retry or a restart uses the same settings. */
export interface RunConfiguration {
  /** Provider and model for the plan, the extraction and the branch analysis. */
  readonly research: ModelSelection;
  readonly writer: WriterSelection;
  readonly limits: EffectiveLimits;
  readonly calibration: CalibrationSettings;
  readonly intake?: RunIntake;
  /** The tuning values in force for the run. A run that a build before them admitted has none; `tuningOf` states the values of each run. */
  readonly tuning?: ModeTuning;
}

/** A request of a run after admission applied its defaults. */
export interface RunRequest {
  /** The research question without leading and trailing whitespace. */
  readonly topic: string;
  readonly mode: ResearchMode;
  readonly optimizeFor: OptimizeFor;
  readonly reportWriterMode: ReportWriterMode;
  readonly limits: RequestedLimits;
}

/** A create request before admission checks it. The fields have wide types, so that an invalid value can reach the check. */
export interface RunRequestInput {
  topic: string;
  depth: string;
  optimizeFor?: string;
  harness: {
    type: string;
    reportWriterMode?: string;
    maxBranches?: number;
    maxSearchRequests?: number;
    researchDeadlineMs?: number;
    maxCostUsd?: number;
    maxWallClockMs?: number;
  };
}

export interface ResearchRun {
  readonly id: Id;
  readonly ownerId: Id;
  readonly status: RunLifecycleStatus;
  readonly createdAt: ISODateTime;
  readonly request: RunRequest;
  readonly configuration: RunConfiguration;
  /**
   * Why research stopped. A limit that fails the run after its research stopped replaces it with `budget` or
   * `deadline`. A run that fails or that is cancelled before research stops has no stop reason.
   */
  readonly stopReason?: RunStopReason;
  /** A client asked to stop new research and to proceed with the committed evidence (spec.md §4.1). */
  readonly finalizeRequested: boolean;
  /** The terminal run that this run repeats. */
  readonly retryOfRunId?: Id;
}
