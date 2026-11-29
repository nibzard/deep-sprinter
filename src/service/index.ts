import type {
  AcceptedCounts,
  CandidateClaimInput,
  ConsolidationResult,
  EvidenceRejection,
  FindingCard,
  FreezeResult,
  PassageInput,
  SourceCapture,
  SourceSnapshot,
} from '../research/evidence/index';
import type { RunCursor } from './ports';
import type { ReportArtifact, VerificationStatus } from '../research/reports/index';
import type {
  ApiDepth,
  Id,
  ISODateTime,
  MassivelyParallelHarness,
  OptimizeFor,
  ResearchPlan,
  ResearchRun,
  RunCapabilities,
  RunLifecycleStatus,
  RunLimits,
  RunStopReason,
  StopReason,
} from '../research/runs/index';

export type RunEventPayload =
  | { type: 'run.started'; startedAt: ISODateTime }
  | { type: 'run.phase'; phase: 'discovering' | 'investigating' | 'checking' | 'writing' }
  | { type: 'run.stats'; activeBranches: number; sourcesExamined: number; findings: number }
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
  /** The limits in force for the run. Admission computed them from the preset and the limits of the request. */
  limits: RunLimits;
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
}

export interface StopResearchInput {
  /** Why the research stopped. The run writes the reason once. */
  reason: RunStopReason;
}

/** What one branch task sends: the captures that its passages quote, the passages and the candidate claims. */
export interface RecordEvidenceInput {
  /** The key of the branch task that made the evidence. It is unique in the run, and it is the identifier of the batch. */
  taskKey: string;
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

export interface SetPlanInput {
  plan: ResearchPlan;
}

export interface PlanUpdate {
  /** `true` when the plan changed the ledger. */
  changed: boolean;
}

export interface FreezeDossierInput {
  /** One of the five stop reasons of a dossier. `low_expected_value` is a reason of a run, and it is not valid here. */
  stopReason: StopReason;
}

/** The result of a freeze: the dossier, `false` when the ledger was frozen before, and the card events that the freeze published. */
export type DossierFreeze = Extract<FreezeResult, { success: true }>;

/**
 * The operations of the coordinator and of the workers (spec.md §9: "Workers use application operations for task
 * completion, evidence freeze and report verification"). They have no owner, because the worker acts for the system.
 *
 * The coordinator calls each operation of one run one at a time. The store serializes the writers of one run.
 */
export interface ResearchOperations {
  /**
   * Changes the status of a run with the rules of the lifecycle. The run gets `run.started` when the research starts,
   * and `run.terminal` when it ends. The status and the event change in one transaction.
   * The start of the research (`to: 'researching'`) gives a run that kept a request to finalize the status
   * `synthesizing` with the stop reason `user_finalize`. That run admits no research work.
   * A status that the rules refuse gives a typed error, or the run when the change has no effect (a terminal run).
   */
  advanceRun(runId: Id, input: AdvanceRunInput): Promise<ResearchRun>;
  /** Stops the research of the run with a stop reason and starts synthesis. This is the only way to `synthesizing`. */
  stopResearch(runId: Id, input: StopResearchInput): Promise<ResearchRun>;
  /** Records the evidence of one branch task. A rejection of one value does not reject the batch. */
  recordEvidence(runId: Id, input: RecordEvidenceInput): Promise<RecordedEvidence>;
  setPlan(runId: Id, input: SetPlanInput): Promise<PlanUpdate>;
  /** Consolidates the ledger and publishes the card events with the ledger in one transaction. */
  consolidateEvidence(runId: Id): Promise<ConsolidationResult>;
  freezeDossier(runId: Id, input: FreezeDossierInput): Promise<DossierFreeze>;
  /**
   * Publishes events that no other operation publishes, for example `run.phase`, `run.stats` and the events of a report.
   * The run must be active: a late event cannot overwrite a terminal state, so no event follows `run.terminal`.
   */
  publishEvents(runId: Id, payloads: readonly RunEventPayload[]): Promise<readonly RunEvent[]>;
}

export {
  ADMISSION_ERRORS,
  EVIDENCE_ERRORS,
  RUN_RULE_OUTCOMES,
  STORE_ERRORS,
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
export { createResearchService, type ResearchServiceOptions } from './research-service';
export { InMemoryRunStore } from './memory-store';
export type {
  CreateRunOutcome,
  EventRecords,
  EvidenceRecords,
  NewRunRecord,
  ReportRecords,
  RunCursor,
  RunIdentity,
  RunRecords,
  RunStore,
  RunView,
  StoreErrorCode,
} from './ports';
export type { RunLimits } from '../research/runs/index';
/** The types of the domain that the inputs and the results of the operations of the service use. */
export type { ConsolidationResult } from '../research/evidence/index';
export type { ResearchPlan } from '../research/runs/index';
