import type {
  AcceptedCounts,
  CandidateClaimInput,
  ConsolidationResult,
  EvidenceLedger,
  EvidenceRejection,
  FindingCard,
  FreezeResult,
  PassageInput,
  SourceCapture,
  SourceSnapshot,
  VerdictInput,
} from '../research/evidence/index';
import type { ClaimPass, ReportArtifact, ReportDraft, UnsupportedClaim, VerificationStatus } from '../research/reports/index';
import type {
  ApiDepth,
  DossierStopReason,
  Id,
  ISODateTime,
  IntakeClassification,
  MassivelyParallelHarness,
  OptimizeFor,
  ResearchPlan,
  ReportLimit,
  ResearchRun,
  RunCapabilities,
  RunLifecycleStatus,
  RunLimits,
  RunStopReason,
  StopReason,
} from '../research/runs/index';
import type { RunCursor, StoredTask, TaskOutcome } from './ports';

export type RunPhase = 'discovering' | 'investigating' | 'checking' | 'writing';

export interface RunStats {
  activeBranches: number;
  sourcesExamined: number;
  findings: number;
}

export type RunTimings = Partial<Record<'queued' | 'researching' | 'synthesizing' | 'verifying', number>>;

export interface RunCoverage {
  requiredQuestions: number;
  covered: number;
  partial: number;
  missing: number;
}

export interface RunTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface RunUsageBreakdownItem extends RunTokenUsage {
  provider: string;
  operation: string;
  model?: string;
  attempts: number;
  succeeded: number;
  failed: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  uncertainCostUsd: number;
  pendingReservationCostUsd: number;
}

export interface RunUsage extends RunTokenUsage {
  reportedCostUsd: number;
  /** The known charge of the run: `reportedCostUsd` and the charges that are only estimated. */
  estimatedCostUsd: number;
  /** The reservation of the calls that reached a provider and stated no charge. The budget of the run counts it. */
  uncertainCostUsd: number;
  pendingReservationCostUsd: number;
  sources: number;
  models: Record<string, RunTokenUsage>;
  /** Spend and call counts grouped by provider, operation and model. */
  breakdown?: RunUsageBreakdownItem[];
}

export type RunEventPayload =
  | { type: 'run.started'; startedAt: ISODateTime }
  | { type: 'run.phase'; phase: RunPhase }
  | ({ type: 'run.stats' } & RunStats)
  | { type: 'finding.upserted'; finding: FindingCard }
  | { type: 'finding.removed'; findingId: Id; version: number }
  | { type: 'report.started'; version: number }
  | { type: 'report.delta'; version: number; offset: number; text: string }
  | {
      type: 'report.completed';
      artifactId: Id;
      version: number;
      revised: boolean;
      verificationStatus: VerificationStatus;
    }
  | {
      type: 'run.terminal';
      status: Extract<RunLifecycleStatus, 'completed' | 'partial' | 'failed' | 'cancelled'>;
      reason?: string;
    };

export type RunEvent = RunEventPayload & {
  runId: Id;
  seq: number;
  createdAt: ISODateTime;
};

export interface CreateRunInput {
  topic: string;
  depth: ApiDepth;
  optimizeFor?: OptimizeFor;
  harness: MassivelyParallelHarness;
  idempotencyKey: string;
}

/**
 * The effective request of a run: `params` of `ResearchRun` in the `/v1` contract. Each omitted request value is the
 * default. The same values make the request hash of the idempotency key (spec.md §8.3).
 */
export interface RunParams {
  /** The research question without leading and trailing whitespace. */
  topic: string;
  depth: ApiDepth;
  optimizeFor: OptimizeFor;
  /** The harness of the request after its defaults: the type, the report writer mode and each limit that the request sent. */
  harness: MassivelyParallelHarness;
}

export interface RunSnapshot extends RunParams {
  id: Id;
  status: RunLifecycleStatus;
  phase?: RunPhase;
  stats: RunStats;
  timings: RunTimings;
  coverage: RunCoverage;
  usage: RunUsage;
  /** The limits in force for the run. Admission computed them from the preset and the limits of the request. */
  limits: RunLimits;
  /** The end of the time limit of the run (`limits.maxWallClockMs` from its creation). It is `null` until the run starts. */
  deadlineAt: ISODateTime | null;
  stopReason?: StopReason;
  /** Event `id` of the last event that this snapshot includes. Start a stream or an events request at `afterSeq = eventWatermark`. */
  eventWatermark: number;
  /** The finding cards of the last consolidation, in the order of their rank. */
  findings: FindingCard[];
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

/** The input of the list of the runs. `limit` is an integer from 1 to 100, and the default is 20. */
export interface ListRunsInput {
  limit?: number;
  /** The position where the page ends. It is `nextCursor` of the page before. */
  cursor?: RunCursor;
}

export interface RunSnapshotPage {
  /** The runs of the owner, the newest first. */
  runs: RunSnapshot[];
  /** The position of the last run of the page, for `cursor` of the next page. `null` when the page is the last one. */
  nextCursor: RunCursor | null;
}

/** The input of the list of the events. `limit` is an integer from 1 to 100, and the default is 20. */
export interface ListEventsInput {
  /** The events with a sequence above this value. The default is 0, so that the page starts at the first event. */
  afterSeq?: number;
  limit?: number;
}

/**
 * The use cases of a client (spec.md §9). The first argument of a use case that makes a run or names one is the
 * identity of the authenticated caller. `getCapabilities` has no argument. A use case that names a run enforces
 * ownership: a run that belongs to another owner gives `not_found`, as a run that does not exist does.
 * Each use case returns an application result or a `ServiceError`.
 */
export interface ResearchService {
  getCapabilities(): Promise<RunCapabilities>;
  /** Makes a run, once for each idempotency key of the owner. A repeated request returns the first run. The same key with another request gives `idempotency_conflict`. */
  createRun(ownerId: Id, input: CreateRunInput): Promise<RunSnapshot>;
  getRun(ownerId: Id, runId: Id): Promise<RunSnapshot>;
  listRuns(ownerId: Id, input?: ListRunsInput): Promise<RunSnapshotPage>;
  listSources(ownerId: Id, runId: Id): Promise<SourceSnapshot[]>;
  listEvents(ownerId: Id, runId: Id, input?: ListEventsInput): Promise<RunEvent[]>;
  /** The report of the run that has the highest version, or `null` until the run has a report. */
  getReport(ownerId: Id, runId: Id): Promise<ReportArtifact | null>;
  /**
   * Stops new research work and starts the report from the committed evidence (spec.md §4.1). A run in research stops
   * its research with the stop reason `user_finalize`, in one transaction. A run that is still queued keeps the request:
   * its research stops with the same reason when the research starts (`advanceRun`). A repeated request changes nothing.
   */
  finalizeRun(ownerId: Id, runId: Id): Promise<RunSnapshot>;
  /** Stops the whole run, synthesis included. A repeated request returns the cancelled run. */
  cancelRun(ownerId: Id, runId: Id): Promise<RunSnapshot>;
  /** Deletes the run with its events, its sources and its artifacts. */
  deleteRun(ownerId: Id, runId: Id): Promise<void>;
}

export interface AdvanceRunInput {
  /** The status that the run changes to. A run changes to `synthesizing` only through `stopResearch`. */
  to: Exclude<RunLifecycleStatus, 'synthesizing'>;
  /** The reason in `run.terminal` when the status is terminal, for example the reason of a failure. */
  reason?: string;
  /**
   * The limit that stopped the report of the run. It goes only with `to: 'failed'`. It becomes the stop reason of a
   * run in synthesis or in verification, so the snapshot of the run states the cause of its failure.
   */
  stopReason?: ReportLimit;
}

export interface StopResearchInput {
  /** Why the research stopped. The run writes the reason once. */
  reason: RunStopReason;
}

/** What one branch task sends: the captures that its passages quote, the passages and the candidate claims. */
export interface RecordEvidenceInput {
  /**
   * The key of the branch task that made the evidence. It is unique in the run. A task that records one batch makes
   * the key the identifier of the batch. A task that records more than one batch states `part` for each one.
   */
  taskKey: string;
  /** The name of one batch of a task that records its evidence in parts, for example as each of its searches ends. */
  part?: string;
  /** The branch that the task investigated. */
  branchId: Id;
  sources: SourceCapture[];
  passages: PassageInput[];
  candidates: CandidateClaimInput[];
}

export interface RecordedEvidence {
  /** `duplicate`: the ledger applied a batch with the identifier before. The ledger and the captures do not change. */
  outcome: 'applied' | 'duplicate';
  /** The number of sources, passages and candidate claims that the ledger accepted. */
  accepted: AcceptedCounts;
  /** Each source, passage, evidence item or candidate claim that the ledger did not accept, with its location and its code. */
  rejected: readonly EvidenceRejection[];
}

/** What one verification task sends: the verdicts that judges made on the claims of the run (spec.md §4.5). */
export interface RecordVerdictsInput {
  /**
   * The key of the verification task that made the verdicts. It is unique in the run. It is the identifier of the
   * batch of verdicts, so a second delivery of the task changes nothing.
   */
  taskKey: string;
  verdicts: VerdictInput[];
}

export interface RecordedVerdicts {
  /** `duplicate`: the ledger applied a batch of verdicts with the identifier before. The ledger does not change. */
  outcome: 'applied' | 'duplicate';
  /** The number of verdicts that the ledger accepted. */
  accepted: number;
  /** Each verdict that the ledger did not accept, with its location and its code. */
  rejected: readonly EvidenceRejection[];
}

export interface SetPlanInput {
  plan: ResearchPlan;
  classification?: IntakeClassification;
}

export interface PlanUpdate {
  /** `true` when the plan changed the ledger. */
  changed: boolean;
}

export interface FreezeDossierInput {
  /** One of the five stop reasons of a dossier (spec.md §6). `low_expected_value` is a reason of a run, and it is not valid here. */
  stopReason: DossierStopReason;
}

/** The result of a freeze: the dossier, `false` when the ledger was frozen before, and the card events that the freeze published. */
export type DossierFreeze = Extract<FreezeResult, { success: true }>;

/** The committed state of a run, as a worker reads it before it works. The ledger, the draft and the report are `null` until the first write. */
export interface LoadedRun {
  run: ResearchRun;
  synthesisStartedAt?: number;
  ledger: EvidenceLedger | null;
  /** The draft of the report that has the highest version. */
  draft: ReportDraft | null;
  /** The report that has the highest version. */
  report: ReportArtifact | null;
}

/** What a worker sends when it starts a task: the queue that has the task and the identifier of the task in Absurd. */
export interface TaskDispatch {
  queueName: string;
  absurdTaskId: string;
}

/** The minimum version of a new report draft. The first draft has version 1. */
export interface ReportVersionInput {
  version: number;
}

export interface FallbackReportInput extends ReportVersionInput {
  /** The version of the rejected writer stream that this fallback replaces. */
  writerVersion?: number;
}

/** What the delivery of a task of the synthesis sends when it starts a draft. */
export interface ReportDraftInput extends ReportVersionInput {
  /** The record of the task of the delivery. */
  taskKey: string;
}

/** The draft and the artifact that a report writer wrote for one version of the report. */
export interface WriterReportInput {
  draft: ReportDraft;
  artifact: ReportArtifact;
}

/** The result of the pass of the claims of a draft, for the verification of the report. */
export interface ClaimPassInput {
  /** The version of the draft that the pass read. */
  version: number;
  /** The text of the draft with the controlled patches of the pass. It is the text of the draft when the pass patched nothing. */
  text: string;
  /** The claims that the pass found, for the section of the caveats of the report. */
  unsupported: readonly UnsupportedClaim[];
  /** The judgment of each statement that the pass checked, and the latency of the pass. */
  claims: ClaimPass;
  /** The record of the task that did the pass. It names the record when the report gets a new version. */
  taskKey: string;
}

/** Configurable retention durations for terminal runs and captured source contents (spec.md §11). */
export interface RetentionPolicy {
  /** Maximum age in milliseconds for terminal runs before deletion removes them with their events and artifacts. */
  readonly runRetentionMs?: number;
  /** Maximum age in milliseconds for raw captured source contents (`source_contents`). */
  readonly sourceSnapshotRetentionMs?: number;
}

export interface RetentionPurgeResult {
  readonly deletedRuns: number;
  readonly deletedSourceContents: number;
}

/**
 * The operations of the coordinator and of the workers (spec.md §9: "Workers use application operations for task
 * completion, evidence freeze and report verification"). They have no owner, because the worker acts for the system.
 *
 * The coordinator calls each operation of one run one at a time. The store serializes the writers of one run.
 *
 * The operations that write refuse with `run_terminal` when the run has a terminal status. `advanceRun` is the
 * exception: it gives the run as it is. `endTask` records the outcome of a task also after the run ended, so that a
 * worker that meets `run_terminal` can close its task.
 */
export interface ResearchOperations {
  /**
   * Changes the status of a run with the rules of the lifecycle. The run gets `run.started` when the research starts,
   * and `run.terminal` when it ends. The status and the event change in one transaction.
   * The start of the research (`to: 'researching'`) gives a run that kept a request to finalize the status
   * `synthesizing` with the stop reason `user_finalize`. That run admits no research work.
   * A status that the rules refuse gives a typed error, or the run when the change has no effect (a terminal run).
   * A limit that failed the run (`stopReason` with `to: 'failed'`) becomes the stop reason of the run.
   */
  advanceRun(runId: Id, input: AdvanceRunInput): Promise<ResearchRun>;
  /** Stops the research of the run with a stop reason and starts synthesis. This is the only way to `synthesizing`. */
  stopResearch(runId: Id, input: StopResearchInput): Promise<ResearchRun>;
  /** Records the evidence of one branch task. A rejection of one value does not reject the batch. */
  recordEvidence(runId: Id, input: RecordEvidenceInput): Promise<RecordedEvidence>;
  /**
   * Records the verdicts of one verification task: the relation of a passage to a claim, the comparison of two
   * statements, and the screening of a pivotal claim. A rejection of one verdict does not reject the batch.
   */
  recordVerdicts(runId: Id, input: RecordVerdictsInput): Promise<RecordedVerdicts>;
  setPlan(runId: Id, input: SetPlanInput): Promise<PlanUpdate>;
  /** Consolidates the ledger and publishes the card events with the ledger in one transaction. */
  consolidateEvidence(runId: Id): Promise<ConsolidationResult>;
  freezeDossier(runId: Id, input: FreezeDossierInput): Promise<DossierFreeze>;
  /**
   * Publishes events that no other operation publishes, for example `run.phase`, `run.stats` and the events of a report.
   * The run must be active: a late event cannot overwrite a terminal state, so no event follows `run.terminal`.
   * It refuses a chunk of a version of the draft that a later `report.started` superseded (`conflict`, `path` is
   * `SUPERSEDED_DRAFT`): after the start of a version, the stream has no chunk of a version before it.
   */
  publishEvents(runId: Id, payloads: readonly RunEventPayload[]): Promise<readonly RunEvent[]>;
  /**
   * The last event of the run that has one of `types`, or `null` when the run has none. The coordinator reads the
   * phase and the counts that it published last, so that it publishes an event only when they change.
   */
  lastEvent(runId: Id, types: readonly RunEventPayload['type'][]): Promise<RunEvent | null>;
  /** The run and its ledger. The ledger is `null` before the first write. */
  loadRun(runId: Id): Promise<LoadedRun>;
  /** Deletes any run and its associated events, sources, captures, evidence and artifacts on behalf of an authorized operator. */
  deleteRunAsOperator(runId: Id): Promise<void>;
  /** Applies the retention policy, deleting expired terminal runs and expired captured source contents. */
  applyRetentionPolicy(policy?: RetentionPolicy, now?: ISODateTime): Promise<RetentionPurgeResult>;
  /**
   * Records that a worker started the task. A task that ended changes nothing, and the worker gets the stored outcome:
   * a second delivery of a task does no work again. It refuses with `not_found` when the run or the task does not exist.
   *
   * `dispatch` records the queue and the Absurd task when no queue had the task before, for example when the reconciler
   * sent an intended task.
   */
  startTask(runId: Id, taskKey: string, dispatch?: TaskDispatch): Promise<StoredTask>;
  /**
   * Records the outcome of a task. A result gets the next completion sequence of the run. It refuses with `conflict`
   * when the task ended before or when a worker did not start it.
   */
  endTask(runId: Id, taskKey: string, outcome: TaskOutcome): Promise<StoredTask>;
  /**
   * Gives a new draft its version, above each version that the run committed, and publishes `report.started`.
   * It refuses with `not_found` when the record of `taskKey` does not exist, as `startTask` does. It refuses with
   * `conflict` (`path` is `LATE_DELIVERY`) when that record ended, or when a draft of the report is stored with a
   * version at or above `version`: another delivery of the record stored that draft, or a later attempt stored it.
   * The delivery that comes late starts no new version.
   */
  startReportDraft(runId: Id, input: ReportDraftInput): Promise<number>;
  /**
   * Builds and stores a new version of the draft from the frozen dossier without a report writer (spec.md §7.3).
   * The version follows the rule of `startReportDraft`: it is `version` or above.
   * It refuses with `conflict` when the dossier is not frozen, and with `report_refused` when the dossier has no
   * supported claim with a captured source (`path` is then `no_evidence`).
   */
  writeFallbackReport(runId: Id, input: FallbackReportInput): Promise<ReportDraft>;
  /**
   * Stores the draft and the artifact that a report writer wrote (spec.md §5.3) with its event `report.completed`,
   * in one transaction. The writer ran the citation checks of the artifact. A second delivery changes nothing: when
   * the report of the version exists, the operation gives it and publishes no event again.
   * It refuses with `conflict` (`path` is `SUPERSEDED_DRAFT`) when a later version of the draft started: a delivery
   * that a newer delivery superseded stores nothing.
   */
  storeWriterReport(runId: Id, input: WriterReportInput): Promise<ReportArtifact>;
  /**
   * Checks the citations of the latest draft against the frozen dossier, builds the report artifact and stores it with
   * its event `report.completed`, in one transaction. A draft that already has the report of its version gives that
   * report, so a second delivery changes nothing.
   *
   * With `input`, the pass of the claims of `research.verify` ended: the result goes with the draft of its version. A
   * draft that has no report gets the artifact of its version. When the pass changes the text or the verification
   * status of a report that exists, the report gets a new version: `report.started` names it, its chunks and its
   * `report.completed` follow. It refuses with `conflict` (`path` is `LATE_DELIVERY`) when the record of the task
   * ended, and with `conflict` when the draft of `input.version` is no longer the latest draft.
   */
  verifyReport(runId: Id, input?: ClaimPassInput): Promise<ReportArtifact>;
}

export {
  ADMISSION_ERRORS,
  EVIDENCE_ERRORS,
  LATE_DELIVERY,
  RUN_RULE_OUTCOMES,
  STORE_ERRORS,
  SUPERSEDED_DRAFT,
  ServiceError,
  type RunRuleOutcome,
  type ServiceErrorCode,
} from './errors';
export {
  capabilitiesOf,
  limitsOf,
  paramsOf,
  requestHashOf,
  runPolicyOf,
  type DeploymentConfiguration,
} from './configuration';
export { createResearchService, identityOf, type ResearchServiceOptions } from './research-service';
export { InMemoryRunStore } from './memory-store';
export type {
  CreateRunOutcome,
  EventRecords,
  EvidenceRecords,
  NewRunRecord,
  ReportRecords,
  RunCursor,
  RunHead,
  RunIdentity,
  RunRecords,
  RunScheduling,
  RunStore,
  RunUsageReader,
  RunView,
  StoreErrorCode,
  StoredTask,
  TaskIntent,
  TaskOutcome,
  TaskRecords,
  TaskState,
} from './ports';
export type { RoundContext, RoundDecision, RoundPosition, RunLoop } from './run-loop';
export type { RunLimits } from '../research/runs/index';
/** The types of the domain that the inputs and the results of the operations of the service use. */
export type { ConsolidationResult } from '../research/evidence/index';
export type { ResearchPlan } from '../research/runs/index';
