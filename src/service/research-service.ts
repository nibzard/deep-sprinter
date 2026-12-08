import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  CardEvent,
  CandidateClaimInput,
  EvidenceLedger,
  EvidenceRejection,
  PassageInput,
  SourceCapture,
  SourceSnapshot,
  VerdictInput,
} from '../research/evidence/index';
import {
  appendBatch,
  consolidate,
  createEvidenceLedger,
  freezeDossier,
  recordVerdicts,
  setPlan,
  unstorableTextPath,
} from '../research/evidence/index';
import type { ResearchDossier } from '../research/evidence/index';
import type { ReportArtifact, ReportDraft } from '../research/reports/index';
import {
  buildFallbackDraft,
  buildReportArtifact,
  citationVerification,
  frameFromDossier,
  reportText,
  sourcesFromDossier,
  withVerification,
} from '../research/reports/index';
import {
  admitRun,
  cancelRun,
  COMPLEXITIES,
  failByLimit,
  intakeOf,
  INTENTS,
  isTerminalStatus,
  requestFinalize,
  RETRIEVAL_ROUTES,
  stopResearch,
  transition,
  type DossierStopReason,
  type Id,
  type ReportLimit,
  type ResearchPlan,
  type ResearchRun,
  type RunCapabilities,
  type RunLifecycleStatus,
  type RunPolicy,
  type RunRuleError,
  type RunStopReason,
  type RunTransitionResult,
  type TerminalRunStatus,
} from '../research/runs/index';
import {
  capabilitiesOf,
  limitsOf,
  paramsOf,
  requestHashOf,
  runPolicyOf,
  type DeploymentConfiguration,
} from './configuration';
import {
  LATE_DELIVERY,
  RUN_RULE_OUTCOMES,
  SUPERSEDED_DRAFT,
  ServiceError,
  admissionRefusal,
  evidenceRefusal,
  runNotFound,
  serviceErrorOf,
} from './errors';
import type {
  AdvanceRunInput,
  ClaimPassInput,
  ConsolidationResult,
  CreateRunInput,
  DossierFreeze,
  FallbackReportInput,
  FreezeDossierInput,
  ListEventsInput,
  ListRunsInput,
  LoadedRun,
  PlanUpdate,
  RecordEvidenceInput,
  RecordedEvidence,
  RecordVerdictsInput,
  RecordedVerdicts,
  ReportDraftInput,
  ResearchOperations,
  ResearchService,
  RetentionPolicy,
  RetentionPurgeResult,
  RunEvent,
  RunEventPayload,
  RunSnapshot,
  RunSnapshotPage,
  SetPlanInput,
  StopResearchInput,
  TaskDispatch,
  WriterReportInput,
} from './index';
import type { RunHead, RunIdentity, RunScheduling, RunStore, RunView, StoredTask, TaskOutcome } from './ports';
import { deadlineOf } from './snapshot';
import { parseContract, safeParseContract } from './validation/errors';
import { isCredentialValue } from './validation/credentials';
import { CONTRACT_LIMITS, STORE_LIMITS } from './validation/limits';
import { CountSchema, IdSchema, text } from './validation/primitives';
import {
  CreateRunInputSchema,
  ReportArtifactSchema,
  RUN_LIFECYCLE_STATUSES,
  RunCapabilitiesSchema,
  RunCursorSchema,
  RunEventPayloadSchema,
  RunEventSchema,
  RunSnapshotSchema,
  SourceSnapshotSchema,
} from './validation/schemas';

// A page of a list in the `/v1` contract: `limit` is an integer from 1 to 100, and the default is 20.
const PAGE_LIMIT = Object.freeze({ default: 20, max: 100 });
const PageLimitSchema = z.int().min(1).max(PAGE_LIMIT.max);

const ListRunsInputSchema = z.strictObject({ limit: PageLimitSchema.optional(), cursor: RunCursorSchema.optional() });
const ListEventsInputSchema = z.strictObject({ afterSeq: CountSchema.optional(), limit: PageLimitSchema.optional() });
// The domain validates the stop reason, the plan and the batch. These schemas check that the use case received an input of the right shape.
const StopResearchInputSchema = z.strictObject({ reason: z.string() });
const FreezeDossierInputSchema = z.strictObject({ stopReason: z.string() });
const AdvanceRunInputSchema = z.strictObject({
  to: z.enum(RUN_LIFECYCLE_STATUSES).exclude(['synthesizing']),
  reason: text(CONTRACT_LIMITS.terminalReasonChars).optional(),
  stopReason: z.string().optional(),
});
const SetPlanInputSchema: z.ZodType<SetPlanInput> = z.strictObject({
  plan: z.custom<ResearchPlan>(),
  classification: z.strictObject({
    source: z.enum(['decision_provider', 'deterministic_filter', 'research_model', 'skipped']),
    intent: z.enum(INTENTS),
    complexity: z.enum(COMPLEXITIES),
    route: z.enum(RETRIEVAL_ROUTES),
  }).optional(),
});
const RecordEvidenceInputSchema: z.ZodType<RecordEvidenceInput> = z.strictObject({
  taskKey: z.string(),
  part: z.string().regex(/^[a-z][a-z0-9]{0,15}$/).optional(),
  branchId: z.string(),
  sources: z.array(z.custom<SourceCapture>()),
  passages: z.array(z.custom<PassageInput>()),
  candidates: z.array(z.custom<CandidateClaimInput>()),
});
const RecordVerdictsInputSchema: z.ZodType<RecordVerdictsInput> = z.strictObject({
  taskKey: z.string(),
  verdicts: z.array(z.custom<VerdictInput>()),
});
const FallbackReportInputSchema: z.ZodType<FallbackReportInput> = z.strictObject({
  version: z.int().min(1), writerVersion: z.int().min(1).optional(),
});
const WriterReportInputSchema: z.ZodType<WriterReportInput> = z.strictObject({ draft: z.custom<ReportDraft>(), artifact: z.custom<ReportArtifact>() });
const TaskKeySchema = text(CONTRACT_LIMITS.idChars);
const ReportDraftInputSchema: z.ZodType<ReportDraftInput> = z.strictObject({ version: z.int().min(1), taskKey: TaskKeySchema });
// The report domain validates the result of the checks of the claims. This schema checks that the use case received an input of the right shape.
const ClaimPassInputSchema: z.ZodType<ClaimPassInput> = z.strictObject({
  version: z.int().min(1),
  text: z.custom<string>(),
  unsupported: z.custom<ClaimPassInput['unsupported']>(),
  claims: z.custom<ClaimPassInput['claims']>(),
  taskKey: TaskKeySchema,
});
// A chunk of the text of a new version of the report has at most this many code points, as a batch of the chunks of a writer.
const REVISION_CHUNK_POINTS = 16_000;
const TaskDispatchSchema = z.strictObject({ queueName: z.string().min(1), absurdTaskId: z.string().min(1) });

const systemIdentity: RunIdentity = {
  newRunId: () => `run_${randomUUID()}`,
  now: () => new Date().toISOString(),
};

/**
 * The identity of the runs of a process that reads its time with `now`: a random identifier, and the time of that
 * clock. A worker gives its clock here, so that the creation time of its runs and the deadlines that the worker
 * computes from it come from one clock.
 */
export function identityOf(now: () => number): RunIdentity {
  return { newRunId: systemIdentity.newRunId, now: () => new Date(now()).toISOString() };
}

/** The run as the `/v1` contract publishes it, before the validation of its schema. */
function snapshotOf(view: RunView): RunSnapshot {
  const { run } = view;
  return {
    id: run.id,
    status: run.status,
    ...(view.phase === undefined ? {} : { phase: view.phase }),
    stats: view.stats,
    timings: view.timings,
    coverage: view.coverage,
    usage: view.usage,
    ...paramsOf(run),
    limits: limitsOf(run),
    deadlineAt: deadlineOf(run),
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    eventWatermark: view.eventWatermark,
    findings: [...view.cards],
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

/** The captures of the sources that the ledger has after the batch. The store accepts a capture only for one of them. */
function acceptedCaptures(ledger: EvidenceLedger, captures: readonly SourceCapture[]): SourceCapture[] {
  const stored = new Set(ledger.sources.map((source) => `${source.id}\n${source.canonicalUrl}\n${source.contentHash}`));
  return captures.filter(({ snapshot }) => {
    if (snapshot === null || typeof snapshot !== 'object') return false;
    return stored.has(`${snapshot.id}\n${snapshot.canonicalUrl}\n${snapshot.contentHash}`);
  });
}

/**
 * Takes the captures out of a batch that the store cannot keep (spec.md §4.3: one value above a limit is a rejection
 * of that value). The ledger then rejects the passages that quote such a source and the candidates that need them, and
 * it applies the other values of the batch. `indexes` gives the location of each capture that stays in the batch that
 * the caller delivered.
 */
function withinStoreLimit(captures: readonly SourceCapture[]): { sources: SourceCapture[]; indexes: number[]; rejected: EvidenceRejection[] } {
  const sources: SourceCapture[] = [];
  const indexes: number[] = [];
  const rejected: EvidenceRejection[] = [];
  captures.forEach((capture, index) => {
    if (typeof capture?.content === 'string' && Buffer.byteLength(capture.content, 'utf8') > STORE_LIMITS.sourceContentBytes) {
      rejected.push({
        path: `sources[${index}].content`,
        code: 'too_big',
        message: `The captured content of the source has more than ${STORE_LIMITS.sourceContentBytes} bytes.`,
      });
      return;
    }
    sources.push(capture);
    indexes.push(index);
  });
  return { sources, indexes, rejected };
}

/**
 * A rejection of the ledger with the location that its source has in the batch that the caller delivered. The ledger
 * saw the batch without the captures above the limit of the store. The copy is frozen, as the rejection of the ledger is.
 */
function inDeliveredBatch(rejection: EvidenceRejection, indexes: readonly number[]): EvidenceRejection {
  const location = /^sources\[(\d+)\]/.exec(rejection.path);
  if (location === null) return rejection;
  return Object.freeze({ ...rejection, path: rejection.path.replace(location[0], `sources[${indexes[Number(location[1])]}]`) });
}

export interface ResearchServiceOptions {
  /** The store of the runs. The use cases of a client use it for one owner, and the operations use it for the system. */
  store: RunStore;
  /** The configuration of the deployment. The service makes its run policy from it. */
  configuration: DeploymentConfiguration;
  /** Gives a new run its identifier and the time. The default is a random identifier and the clock of the system. */
  identity?: RunIdentity;
  /**
   * The largest number of finding cards that one consolidation publishes. spec.md §2.2 asks for a visible limit of
   * about 8 to 12 cards, configurable in code. The ledger fixes the value at its creation. The default is the bound of
   * the contract.
   */
  cardLimit?: number;
  /**
   * The scheduling of the durable work of a run. With it, the use case that makes a run admits the first task of its
   * coordinator in the transaction that makes the run (spec.md §4.1). Without it, the creation writes the run only, and
   * the reconciler of a worker gives the run its coordinator.
   */
  scheduling?: RunScheduling;
  /** Maximum active (non-terminal) runs admitted at once for a single owner. Omit for no per-owner active-run cap. */
  maxActiveRunsPerOwner?: number;
  /** Retention policy for terminal runs and captured source contents. */
  retention?: RetentionPolicy;
}

const UNSTORABLE_TEXT = 'has a text with U+0000 or a lone surrogate. A store cannot keep it as it is.';

/**
 * The rule of the store for the value that a use case receives (spec.md §8.1). The service applies it before the store
 * receives the value, so the refusal is typed and the record stays as it is.
 */
function unstorableRefusal(what: string, path: string): ServiceError {
  return new ServiceError('invalid_request', `${what} ${UNSTORABLE_TEXT} The location is "${path}".`, { path });
}

/**
 * The finalize action (spec.md §4.1). The run domain records the request. A run in research then stops its research
 * with the reason of the action, so the run admits no new research work. A run that is still queued keeps the request,
 * and `startResearch` stops its research when the research starts.
 */
const FINALIZE_STOP_REASON: RunStopReason = 'user_finalize';

function finalize(run: ResearchRun): ResearchRun {
  const requested = requestFinalize(run);
  if (requested.status !== 'researching') return requested;
  const stopped = stopResearch(requested, FINALIZE_STOP_REASON);
  return stopped.success ? stopped.run : requested;
}

/** Starts the research. A run that kept a request to finalize goes on to synthesis, so it admits no research work. */
function startResearch(run: ResearchRun): RunTransitionResult {
  const started = transition(run, 'researching');
  return started.success && started.run.finalizeRequested ? stopResearch(started.run, FINALIZE_STOP_REASON) : started;
}

/** Makes the service: the use cases of a client and the operations of the coordinator and of the workers. */
export function createResearchService(options: ResearchServiceOptions): ResearchService & ResearchOperations {
  return new DefaultResearchService(options);
}

class DefaultResearchService {
  private readonly store: RunStore;
  private readonly policy: RunPolicy;
  private readonly identity: RunIdentity;
  private readonly cardLimit: number;
  private readonly scheduling: RunScheduling | undefined;
  private readonly maxActiveRunsPerOwner: number | undefined;
  private readonly retention: RetentionPolicy | undefined;

  constructor(options: ResearchServiceOptions) {
    this.store = options.store;
    this.policy = runPolicyOf(options.configuration);
    this.identity = options.identity ?? systemIdentity;
    this.cardLimit = options.cardLimit ?? CONTRACT_LIMITS.snapshotFindings;
    this.scheduling = options.scheduling;
    this.maxActiveRunsPerOwner = options.maxActiveRunsPerOwner;
    this.retention = options.retention;
  }

  getCapabilities(): Promise<RunCapabilities> {
    return this.use(async () => parseContract(RunCapabilitiesSchema, capabilitiesOf(this.policy)));
  }

  createRun(ownerId: Id, input: CreateRunInput): Promise<RunSnapshot> {
    return this.use(async () => {
      const store = this.owned(ownerId);
      // The admission of the run domain checks the request and applies its defaults. The service supplies the identity of the new run.
      const admitted = admitRun(ownerId, input, this.policy, {
        id: this.identity.newRunId(),
        createdAt: this.identity.now(),
      });
      if (!admitted.success) throw admissionRefusal(admitted.error);
      // The store refuses a topic that is only a credential as the input of a task in each round (spec.md §11), so the service refuses it.
      if (isCredentialValue(admitted.run.request.topic)) {
        throw new ServiceError('invalid_request', 'The topic has the form of a credential. Send a research question, and no key and no token.', { path: 'topic' });
      }
      const idempotencyKey = this.parse(CreateRunInputSchema.shape.idempotencyKey, input.idempotencyKey, 'idempotencyKey');
      // The hash covers the effective request, so that a repeated request finds the run of its first delivery.
      const requestHash = requestHashOf(paramsOf(admitted.run));
      const record = { run: admitted.run, idempotencyKey, requestHash };
      const scheduling = this.scheduling;
      const created = await store.transaction(async (tx) => {
        // The lock of the owner keeps two requests of one owner from counting the active runs before either makes its run.
        if (this.maxActiveRunsPerOwner !== undefined) await tx.runs.lockOwner();
        const activeBefore = this.maxActiveRunsPerOwner === undefined ? 0 : await tx.runs.countActive();
        const outcome = await tx.runs.create(record);
        if (outcome.outcome === 'conflict') return { ...outcome, snapshot: null, firstTask: null };
        if (outcome.outcome === 'created' && this.maxActiveRunsPerOwner !== undefined && activeBefore >= this.maxActiveRunsPerOwner) {
          throw new ServiceError(
            'too_many_requests',
            `Owner "${ownerId}" already has ${activeBefore} active research runs (limit ${this.maxActiveRunsPerOwner}). Wait for an active run to finish or cancel one before starting another.`,
          );
        }
        // The snapshot of the answer passes its schema before the commit. A 5xx of this use case then leaves no run
        // behind that can spend without a client that knows its identifier.
        const snapshot = this.snapshot(outcome.stored);
        if (outcome.outcome !== 'created' || scheduling === undefined) return { ...outcome, snapshot, firstTask: null };
        // The run and the record of its first task exist together or not at all (spec.md §4.1). The scheduler states
        // the task, and the service knows no queue.
        const intent = scheduling.firstTask(outcome.stored.run);
        const location = unstorableTextPath(intent.input, 'input');
        if (location !== null) throw unstorableRefusal(`The input of the task "${intent.taskKey}"`, location);
        const { task, created: admittedTask } = await tx.tasks.admit(intent);
        return { ...outcome, snapshot, firstTask: admittedTask ? task : null };
      });
      if (created.outcome === 'conflict') {
        throw new ServiceError(
          'idempotency_conflict',
          `The idempotency key "${idempotencyKey}" was used before with another request. Send that request again with its values, or use another key.`,
        );
      }
      // The queue receives the task after the commit. The run exists, so a start that fails is no error of this use
      // case: the record of the task stays, and the reconciler of a worker sends it.
      if (created.firstTask !== null) await scheduling?.dispatch(created.firstTask).catch(() => undefined);
      return created.snapshot;
    });
  }

  getRun(ownerId: Id, runId: Id): Promise<RunSnapshot> {
    return this.use(async () => this.snapshot(await this.view(this.owned(ownerId, runId), runId)));
  }

  listRuns(ownerId: Id, input: ListRunsInput = {}): Promise<RunSnapshotPage> {
    return this.use(async () => {
      const store = this.owned(ownerId);
      const query = this.parse(ListRunsInputSchema, input);
      const page = await store.runs.list({
        limit: query.limit ?? PAGE_LIMIT.default,
        ...(query.cursor === undefined ? {} : { before: query.cursor }),
      });
      const runs = parseContract(z.array(RunSnapshotSchema), page.runs.map(snapshotOf));
      return { runs, nextCursor: page.nextBefore };
    });
  }

  listSources(ownerId: Id, runId: Id): Promise<SourceSnapshot[]> {
    return this.use(async () => {
      const store = this.owned(ownerId, runId);
      await this.head(store, runId);
      return parseContract(z.array(SourceSnapshotSchema), await store.evidence.listSources(runId));
    });
  }

  listEvents(ownerId: Id, runId: Id, input: ListEventsInput = {}): Promise<RunEvent[]> {
    return this.use(async () => {
      const store = this.owned(ownerId, runId);
      const query = this.parse(ListEventsInputSchema, input);
      await this.head(store, runId);
      const events = await store.events.listAfter(runId, query.afterSeq ?? 0, query.limit ?? PAGE_LIMIT.default);
      return parseContract(z.array(RunEventSchema), events);
    });
  }

  getReport(ownerId: Id, runId: Id): Promise<ReportArtifact | null> {
    return this.use(async () => {
      const store = this.owned(ownerId, runId);
      await this.head(store, runId);
      const report = await store.reports.findLatestReport(runId);
      return report === null ? null : parseContract(ReportArtifactSchema, report);
    });
  }

  finalizeRun(ownerId: Id, runId: Id): Promise<RunSnapshot> {
    return this.use(() =>
      this.owned(ownerId, runId).transaction(async (tx) => {
        // The store applies the rule to the run that it locked, so a change of another writer is not lost.
        const { before, after } = await tx.runs.update(runId, finalize);
        // The coordinator reads the new status in its next round. The wake starts that round at once, also when a
        // provider call is in flight and no task ends (spec.md §4.1).
        if (before.run.status !== after.run.status) await tx.tasks.wake(runId);
        return this.snapshot(after);
      }),
    );
  }

  cancelRun(ownerId: Id, runId: Id): Promise<RunSnapshot> {
    return this.use(() =>
      this.owned(ownerId, runId).transaction(async (tx) => {
        const { before, after } = await tx.runs.update(runId, cancelRun);
        await this.announce(tx, before.run.status, after.run);
        // The snapshot has the events of this transaction: its watermark is above `run.terminal`.
        return this.snapshot(await this.view(tx, runId));
      }),
    );
  }

  deleteRun(ownerId: Id, runId: Id): Promise<void> {
    return this.use(async () => {
      await this.owned(ownerId, runId).runs.delete(runId);
    });
  }

  deleteRunAsOperator(runId: Id): Promise<void> {
    return this.use(async () => {
      this.parse(IdSchema, runId, 'runId');
      await this.store.runs.delete(runId);
    });
  }

  applyRetentionPolicy(policy: RetentionPolicy | undefined = this.retention, now: string = this.identity.now()): Promise<RetentionPurgeResult> {
    return this.use(async () => {
      const effective = policy ?? {};
      const nowMs = Date.parse(now);
      if (!Number.isFinite(nowMs)) {
        throw new ServiceError('invalid_request', 'Retention reference time must be a valid ISO-8601 timestamp.', { path: 'now' });
      }
      let deletedRuns = 0;
      let deletedSourceContents = 0;
      if (effective.runRetentionMs !== undefined) {
        if (!Number.isFinite(effective.runRetentionMs) || effective.runRetentionMs <= 0) {
          throw new ServiceError('invalid_request', 'runRetentionMs must be a positive number.', { path: 'runRetentionMs' });
        }
        deletedRuns = await this.store.runs.deleteExpired(new Date(nowMs - effective.runRetentionMs).toISOString());
      }
      if (effective.sourceSnapshotRetentionMs !== undefined) {
        if (!Number.isFinite(effective.sourceSnapshotRetentionMs) || effective.sourceSnapshotRetentionMs <= 0) {
          throw new ServiceError('invalid_request', 'sourceSnapshotRetentionMs must be a positive number.', { path: 'sourceSnapshotRetentionMs' });
        }
        deletedSourceContents = await this.store.evidence.deleteExpiredCaptures(
          new Date(nowMs - effective.sourceSnapshotRetentionMs).toISOString(),
        );
      }
      return { deletedRuns, deletedSourceContents };
    });
  }

  advanceRun(runId: Id, input: AdvanceRunInput): Promise<ResearchRun> {
    return this.use(async () => {
      const { to, reason, stopReason } = this.parse(AdvanceRunInputSchema, input);
      if (to === 'researching') return this.change(runId, startResearch);
      // The run domain decides what a limit does: it refuses a value that is not a limit, it fails the run, and the stop
      // reason of the run states the cause.
      if (stopReason !== undefined) return this.change(runId, (run) => failByLimit(run, to, stopReason as ReportLimit), reason);
      return this.change(runId, (run) => transition(run, to), reason);
    });
  }

  stopResearch(runId: Id, input: StopResearchInput): Promise<ResearchRun> {
    return this.use(async () => {
      const { reason } = this.parse(StopResearchInputSchema, input);
      // The run domain refuses a value that is not a stop reason.
      return this.change(runId, (run) => stopResearch(run, reason as RunStopReason));
    });
  }

  recordEvidence(runId: Id, input: RecordEvidenceInput): Promise<RecordedEvidence> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const batch = this.parse(RecordEvidenceInputSchema, input);
        const { run, ledger } = await this.ledgerOf(tx, runId);
        // A capture above the limit of the store is one rejection. The batch goes on without that source.
        const storable = withinStoreLimit(batch.sources);
        // The identifier of the batch is the key of the branch task, with the name of its part when the task records
        // more than one batch. A task key is unique in the run, so a second delivery of the task gives `duplicate`
        // and changes nothing.
        const result = appendBatch(ledger, {
          id: batch.part === undefined ? batch.taskKey : `${batch.taskKey}:${batch.part}`,
          runId,
          branchId: batch.branchId,
          sources: storable.sources,
          passages: batch.passages,
          candidates: batch.candidates,
        });
        if (!result.success) throw evidenceRefusal(result.error);
        if (result.outcome === 'duplicate') {
          // The first delivery wins. Its answer named the rejections of the batch.
          return { outcome: result.outcome, accepted: result.accepted, rejected: result.rejected };
        }
        await this.commit(tx, run, result.ledger, []);
        await tx.evidence.saveCaptures(runId, acceptedCaptures(result.ledger, storable.sources));
        if (run.status === 'researching' && result.ledger.candidates !== ledger.candidates) await tx.tasks.wake(runId);
        // Each rejection names the location of its value in the batch that the caller delivered.
        return {
          outcome: result.outcome,
          accepted: result.accepted,
          rejected: [...storable.rejected, ...result.rejected.map((rejection) => inDeliveredBatch(rejection, storable.indexes))],
        };
      }),
    );
  }

  recordVerdicts(runId: Id, input: RecordVerdictsInput): Promise<RecordedVerdicts> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { taskKey, verdicts } = this.parse(RecordVerdictsInputSchema, input);
        const { run, ledger } = await this.ledgerOf(tx, runId);
        // The identifier of the batch is the key of the verification task. The key is unique in the run, so a second
        // delivery of the task gives `duplicate` and changes nothing.
        const result = recordVerdicts(ledger, { id: taskKey, runId, verdicts });
        if (!result.success) throw evidenceRefusal(result.error);
        // A batch without an accepted verdict writes nothing.
        if (result.outcome === 'applied' && result.accepted > 0) {
          await this.commit(tx, run, result.ledger, []);
          // The coordinator consolidates the verdicts: a verdict can change a claim, a link or a contradiction group.
          if (run.status === 'researching') await tx.tasks.wake(runId);
        }
        return { outcome: result.outcome, accepted: result.accepted, rejected: result.rejected };
      }),
    );
  }

  setPlan(runId: Id, input: SetPlanInput): Promise<PlanUpdate> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { plan, classification } = this.parse(SetPlanInputSchema, input);
        const { run, ledger } = await this.ledgerOf(tx, runId);
        const result = setPlan(ledger, plan);
        if (!result.success) throw evidenceRefusal(result.error);
        if (classification !== undefined && ledger.plan === undefined && run.status === 'researching') {
          await tx.runs.sealIntake(runId, intakeOf(run, classification));
        }
        // A plan that changes nothing writes nothing.
        if (result.changed) await this.commit(tx, run, result.ledger, []);
        return { changed: result.changed };
      }),
    );
  }

  consolidateEvidence(runId: Id): Promise<ConsolidationResult> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { run, ledger } = await this.ledgerOf(tx, runId);
        const result = consolidate(ledger);
        // The consolidation changes the ledger only while evidence is pending. The write stores the end of that state,
        // also when no card moved: else each later call would read the same pending evidence.
        if (ledger.pending) await this.commit(tx, run, result.ledger, result.events);
        return result;
      }),
    );
  }

  freezeDossier(runId: Id, input: FreezeDossierInput): Promise<DossierFreeze> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { stopReason } = this.parse(FreezeDossierInputSchema, input);
        const { run, ledger } = await this.ledgerOf(tx, runId);
        // The evidence domain validates the stop reason and the time. It reads no clock, so the service passes the time of the freeze.
        const result = freezeDossier(ledger, { frozenAt: this.identity.now(), stopReason: stopReason as DossierStopReason });
        if (!result.success) throw evidenceRefusal(result.error);
        // A second freeze changes nothing and returns the dossier of the first freeze.
        if (result.frozen) await this.commit(tx, run, result.ledger, result.events);
        return result;
      }),
    );
  }

  /** Publishes events that no other operation publishes. The run must be active: no event follows its `run.terminal`. */
  publishEvents(runId: Id, payloads: readonly RunEventPayload[]): Promise<readonly RunEvent[]> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const events = this.parse(z.array(RunEventPayloadSchema), payloads);
        const { run } = await tx.runs.lock(runId);
        // A late event cannot overwrite a terminal state (spec.md §7.3). The run is read under its lock.
        if (isTerminalStatus(run.status)) {
          throw new ServiceError('run_terminal', `Run "${run.id}" has the terminal status "${run.status}". A late event is refused.`);
        }
        // The run is read under its lock, so the latest version of the draft is the one that the next event follows.
        const versions = events.flatMap((event) => (event.type === 'report.delta' ? [event.version] : []));
        if (versions.length > 0) {
          const started = await tx.events.latest(runId, ['report.started']);
          if (started?.type === 'report.started' && versions.some((version) => version < started.version)) {
            throw new ServiceError('conflict', `A later version of the draft of run "${runId}" started. A chunk of a delivery of an earlier version is not published.`, {
              path: SUPERSEDED_DRAFT,
            });
          }
        }
        return parseContract(z.array(RunEventSchema), await tx.events.append(run.id, events, { at: this.identity.now() }));
      }),
    );
  }

  lastEvent(runId: Id, types: readonly RunEventPayload['type'][]): Promise<RunEvent | null> {
    return this.use(async () => {
      // The read refuses a run that the store cannot read.
      await this.head(this.store, runId);
      return this.store.events.latest(runId, types);
    });
  }

  loadRun(runId: Id): Promise<LoadedRun> {
    return this.use(async () => {
      // The worker reads the run in each of its rounds. It needs no view: the details of a view cost reads of the
      // events, of the sources and of the provider attempts of the run.
      const head = await this.store.runs.head(runId);
      if (head === null) throw runNotFound(runId);
      return {
        ...head,
        ledger: await this.store.evidence.loadLedger(runId),
        draft: await this.store.reports.findLatestDraft(runId),
        report: await this.store.reports.findLatestReport(runId),
      };
    });
  }

  startTask(runId: Id, taskKey: string, dispatch?: TaskDispatch): Promise<StoredTask> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        this.parse(TaskKeySchema, taskKey, 'taskKey');
        const known = dispatch === undefined ? undefined : this.parse(TaskDispatchSchema, dispatch, 'dispatch');
        const task = await tx.tasks.get(runId, taskKey);
        if (task === null) throw runNotFound(runId);
        // A task that ended has its completion time. That task is a delivery that comes late: the worker gets the
        // stored outcome and does no work.
        if (task.completedAt !== null) return task;
        const { run } = await tx.runs.lock(runId);
        this.refuseTerminal(run);
        // A worker that has the task proves that a queue sent it, also when no spawn marked the record.
        if (known !== undefined && (task.state === 'intended' || task.queueName === null)) {
          await tx.tasks.markDispatched(runId, taskKey, known);
        }
        return tx.tasks.start(runId, taskKey);
      }),
    );
  }

  endTask(runId: Id, taskKey: string, outcome: TaskOutcome): Promise<StoredTask> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        this.parse(TaskKeySchema, taskKey, 'taskKey');
        // The result and the error of a task are data of JSON. A text of a provider in them passes the rule of the
        // store here, before the store receives it.
        const location = unstorableTextPath(outcome.ok ? outcome.result : outcome.error, outcome.ok ? 'result' : 'error');
        if (location !== null) throw unstorableRefusal(`The ${outcome.ok ? 'result' : 'error'} of the task "${taskKey}"`, location);
        // The lock of the run row comes first, as in each writer of a run. The store gives the completion its sequence.
        await tx.runs.lock(runId);
        return outcome.ok ? tx.tasks.complete(runId, taskKey, outcome.result) : tx.tasks.fail(runId, taskKey, outcome.error);
      }),
    );
  }

  startReportDraft(runId: Id, input: ReportDraftInput): Promise<number> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const started = this.parse(ReportDraftInputSchema, input);
        const { run } = await tx.runs.lock(runId);
        this.refuseTerminal(run);
        return this.startDraft(tx, runId, started);
      }),
    );
  }

  /**
   * Starts a new version of the draft of a report and publishes `report.started` for it (spec.md §8.2). The version is
   * above each version that the run committed.
   */
  private async startDraft(tx: RunStore, runId: Id, { version: minimum, taskKey }: ReportDraftInput): Promise<number> {
    const task = await tx.tasks.get(runId, taskKey);
    if (task === null) throw runNotFound(runId);
    const stored = await tx.reports.findLatestDraft(runId);
    // Two deliveries of one record can run at the same time. The record ended, or a draft of the report is stored
    // at or above the minimum of the record: this delivery comes late and starts no new version. That draft came
    // from another delivery of the record or from a later attempt: each of them starts a version at or above it.
    if (task.completedAt !== null || (stored !== null && stored.version >= minimum)) {
      throw new ServiceError('conflict', `The task "${taskKey}" of run "${runId}" ended, or another delivery stored a draft of the report. This delivery starts no new draft.`, {
        path: LATE_DELIVERY,
      });
    }
    const version = await this.nextReportVersion(tx, runId, minimum);
    await tx.events.append(runId, [{ type: 'report.started', version }], { at: this.identity.now() });
    return version;
  }

  writeFallbackReport(runId: Id, input: FallbackReportInput): Promise<ReportDraft> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { version: minimum, writerVersion } = this.parse(FallbackReportInputSchema, input);
        const { run, ledger } = await this.ledgerOf(tx, runId);
        this.refuseTerminal(run);
        if (ledger.dossier === undefined) {
          throw new ServiceError('conflict', `Run "${runId}" has no frozen dossier. The report needs the dossier of a stopped research.`);
        }
        let version: number;
        if (writerVersion === undefined) {
          version = await this.nextReportVersion(tx, runId, minimum);
        } else {
          const started = await tx.events.latest(runId, ['report.started']);
          const draft = await tx.reports.findLatestDraft(runId);
          version = Math.max(minimum, writerVersion + 1);
          if (started?.type !== 'report.started' || started.version !== writerVersion) {
            throw new ServiceError('conflict', 'A later delivery superseded this writer draft.', { path: SUPERSEDED_DRAFT });
          }
          if (draft?.version === version && draft.origin === 'fallback') return draft;
          if (draft !== null && draft.version >= writerVersion) {
            throw new ServiceError('conflict', 'The run already has a newer draft.', { path: SUPERSEDED_DRAFT });
          }
        }
        const built = buildFallbackDraft(ledger.dossier, version);
        if (!built.success) throw new ServiceError('report_refused', built.error.message, { path: built.error.code });
        return tx.reports.saveReportDraft(built.value);
      }),
    );
  }

  private async nextReportVersion(tx: RunStore, runId: Id, minimum: number): Promise<number> {
    const started = await tx.events.latest(runId, ['report.started']);
    const draft = await tx.reports.findLatestDraft(runId);
    return Math.max(minimum, (started?.type === 'report.started' ? started.version : 0) + 1, (draft?.version ?? 0) + 1);
  }

  /**
   * Makes the report of the latest draft of a run (spec.md §5.3, §7.3), in one transaction.
   *
   * Without `input`, the operation checks the citations of the draft against the frozen dossier. It is the whole
   * verification of a draft of the fallback report.
   *
   * With `input`, the pass of the claims of `research.verify` ended for the draft of `input.version`, and its result
   * goes with the draft. A draft that has no report gets the artifact of its version. The report of the draft of a
   * writer exists since its citation checks: when the pass changes the text or the verification status, the report
   * gets a new version. A version does not change, and a client applies one completion event for each version
   * (spec.md §8.2). The new version is above each version that the run committed.
   */
  verifyReport(runId: Id, input?: ClaimPassInput): Promise<ReportArtifact> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { run, ledger } = await this.ledgerOf(tx, runId);
        this.refuseTerminal(run);
        const draft = await tx.reports.findLatestDraft(runId);
        const previous = await tx.reports.findLatestReport(runId);
        if (input === undefined) {
          // The report of the version exists: a second verification gives it and publishes no event again.
          if (previous !== null && draft !== null && previous.version === draft.version) return previous;
          if (draft === null || ledger.dossier === undefined) {
            throw new ServiceError('conflict', `Run "${runId}" has no draft of the report, so there is nothing to verify.`);
          }
          // The citation checks of the report domain are the verification of this revision (spec.md §7.3). A draft that
          // carries a finished result keeps it.
          const checked = draft.verification === undefined ? withVerification(draft, citationVerification(draft, sourcesFromDossier(ledger.dossier))) : draft;
          return this.storeCheckedReport(tx, ledger.dossier, checked);
        }
        const result = this.parse(ClaimPassInputSchema, input);
        const location = unstorableTextPath(result, 'input');
        if (location !== null) throw unstorableRefusal('The result of the checks of the claims', location);
        // The pass read the latest draft of the run. A draft of another version is stored when a delivery of the task
        // ended while this one ran: the result of that delivery stands.
        if (draft === null || ledger.dossier === undefined || draft.version !== result.version) {
          throw new ServiceError('conflict', `The latest draft of run "${runId}" is not the draft of version ${result.version} that the checks of the claims read, so their result is not stored.`);
        }
        const dossier = ledger.dossier;
        // The pass starts from the result of the citation checks of the draft.
        const citations = draft.verification?.status === 'finished' ? draft.verification : citationVerification(draft, sourcesFromDossier(dossier));
        const checked = withVerification(draft, { ...citations, text: result.text, unsupported: result.unsupported, claims: result.claims });
        const built = this.artifactOf(checked, dossier);
        // The draft has no report. This is the report of its version.
        if (previous === null || previous.version < draft.version) {
          await tx.reports.saveReportDraft(checked);
          return this.storeCheckedReport(tx, dossier, checked);
        }
        // The writer stored the report of this version after the citation checks. The pass adds its result to the
        // draft. The report stays as it is when its artifact does not change.
        if (built.verificationStatus === previous.verificationStatus && built.markdown === previous.markdown) {
          await tx.reports.saveReportDraft(checked);
          return previous;
        }
        return this.storeRevision(tx, runId, result.taskKey, dossier, checked);
      }),
    );
  }

  /** The artifact of a draft with its verification result, or the refusal of the report domain. */
  private artifactOf(draft: ReportDraft, dossier: ResearchDossier): ReportArtifact {
    const built = buildReportArtifact(draft, frameFromDossier(dossier), { id: `report_${randomUUID()}`, createdAt: this.identity.now() });
    if (!built.success) throw new ServiceError('report_refused', built.error.message, { path: built.error.code });
    return built.value;
  }

  /** Stores the artifact of the version of a checked draft and publishes `report.completed`. */
  private async storeCheckedReport(tx: RunStore, dossier: ResearchDossier, checked: ReportDraft): Promise<ReportArtifact> {
    const stored = await tx.reports.saveReport(this.artifactOf(checked, dossier));
    // The event of the report comes before the terminal status of the run: the coordinator ends the run after this call.
    await this.publishReport(tx, stored);
    return stored;
  }

  /**
   * Stores the result of the pass of the claims as a new version of the draft (spec.md §8.2): `report.started`, the
   * chunks of the text of the report, the draft and its artifact with `report.completed`. Each version of a draft has
   * one text in the events of the run. The draft keeps the text that the writer streamed, and the text with the
   * patches of the pass is in its verification result: the event then states that the report is revised.
   */
  private async storeRevision(tx: RunStore, runId: Id, taskKey: string, dossier: ResearchDossier, checked: ReportDraft): Promise<ReportArtifact> {
    const version = await this.startDraft(tx, runId, { version: checked.version + 1, taskKey });
    const points = Array.from(reportText(checked));
    const deltas: RunEventPayload[] = [];
    for (let offset = 0; offset < points.length; offset += REVISION_CHUNK_POINTS) {
      deltas.push({ type: 'report.delta', version, offset, text: points.slice(offset, offset + REVISION_CHUNK_POINTS).join('') });
    }
    if (deltas.length > 0) await tx.events.append(runId, deltas, { at: this.identity.now() });
    const revised: ReportDraft = { ...checked, version };
    await tx.reports.saveReportDraft(revised);
    return this.storeCheckedReport(tx, dossier, revised);
  }

  storeWriterReport(runId: Id, input: WriterReportInput): Promise<ReportArtifact> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { draft, artifact } = this.parse(WriterReportInputSchema, input);
        const { run } = await tx.runs.lock(runId);
        this.refuseTerminal(run);
        // The report of the version exists: a second delivery gives it and publishes no event again.
        const previous = await tx.reports.findLatestReport(runId);
        if (previous !== null && previous.version === artifact.version) return previous;
        // A newer delivery of the record started the next version of the draft. Its chunks go out under that version, so
        // this delivery stores nothing: one text for each version of a draft (spec.md §8.2).
        const started = await tx.events.latest(runId, ['report.started']);
        if (started?.type === 'report.started' && started.version > artifact.version) {
          throw new ServiceError('conflict', `A later version of the draft of run "${runId}" started. The delivery of version ${artifact.version} stores nothing.`, {
            path: SUPERSEDED_DRAFT,
          });
        }
        if (draft.runId !== runId || artifact.runId !== runId || draft.version !== artifact.version) {
          throw new ServiceError('invalid_request', 'The draft and the artifact must belong to this run and have the same version.');
        }
        // The text of the draft came from the writer. The store keeps no text with U+0000 or a lone surrogate.
        const location = unstorableTextPath(draft, 'draft');
        if (location !== null) throw unstorableRefusal('The draft of the report', location);
        await tx.reports.saveReportDraft(draft);
        const stored = await tx.reports.saveReport(artifact);
        await this.publishReport(tx, stored);
        return stored;
      }),
    );
  }

  /** Appends `report.completed`. The coordinator ends the run after this event, and the two agree (spec.md §5.3). */
  private async publishReport(tx: RunStore, stored: ReportArtifact): Promise<void> {
    await tx.events.append(
      stored.runId,
      [
        {
          type: 'report.completed',
          artifactId: stored.id,
          version: stored.version,
          revised: stored.revised,
          verificationStatus: stored.verificationStatus,
        },
      ],
      { at: this.identity.now() },
    );
  }

  /**
   * Changes the status of a run with a rule of the run domain. One table says whether a refusal of the rule is a typed
   * error or an idempotent result. The status and the events of the change commit in one transaction.
   */
  private change(runId: Id, rule: (run: ResearchRun) => RunTransitionResult, reason?: string): Promise<ResearchRun> {
    return this.store.transaction(async (tx) => {
      // The store applies the rule to the run that it locked. A refusal leaves the run as it is.
      const verdict: { refusal?: RunRuleError } = {};
      const { before, after } = await tx.runs.update(runId, (locked) => {
        const result = rule(locked);
        if (result.success) return result.run;
        verdict.refusal = result.error;
        return locked;
      });
      if (verdict.refusal !== undefined) {
        const outcome = RUN_RULE_OUTCOMES[verdict.refusal.code];
        if (outcome === 'idempotent') return before.run;
        throw new ServiceError(outcome, verdict.refusal.message);
      }
      await this.announce(tx, before.run.status, after.run, reason);
      return after.run;
    });
  }

  /**
   * Publishes the events of a change of the status: `run.started` when the research starts, and `run.terminal` when
   * the run ends. Call it in the transaction that wrote the status. A status that the run already has appends no
   * event, so a replayed step and a repeated cancel append no event two times.
   */
  private async announce(tx: RunStore, previous: RunLifecycleStatus, next: ResearchRun, reason?: string): Promise<void> {
    const at = this.identity.now();
    // A run that kept a request to finalize goes from `queued` to `synthesizing`. Its research started then: the run
    // left the queue and did not end.
    if (previous === 'queued' && !isTerminalStatus(next.status)) {
      await tx.events.append(next.id, [{ type: 'run.started', startedAt: at }], { at });
    }
    if (previous !== next.status && isTerminalStatus(next.status)) {
      const status = next.status as TerminalRunStatus;
      await tx.events.append(next.id, [{ type: 'run.terminal', status, ...(reason === undefined ? {} : { reason }) }], { at });
    }
  }

  /** Writes the ledger and publishes its card events with it, in the transaction of the caller (spec.md §3.2, §8.2). */
  private async commit(tx: RunStore, run: ResearchRun, ledger: EvidenceLedger, events: readonly CardEvent[]): Promise<void> {
    this.refuseTerminal(run);
    await tx.evidence.saveLedger(ledger);
    if (events.length > 0) await tx.events.append(run.id, events, { at: this.identity.now() });
  }

  /** A late batch, plan, consolidation or report cannot change a run that ended (spec.md §7.3). The run is read under its lock. */
  private refuseTerminal(run: ResearchRun): void {
    if (isTerminalStatus(run.status)) {
      throw new ServiceError('run_terminal', `Run "${run.id}" has the terminal status "${run.status}". A late change is refused.`);
    }
  }

  /**
   * The run and its ledger, or a new empty ledger the first time. The lock comes before the first read: the writers of
   * one run run one at a time, and each reads the status after the writer before it.
   *
   * The service sets `referenceTime` to the creation time of the run and `cardLimit`, because the ledger reads no clock
   * and has no configuration.
   */
  private async ledgerOf(tx: RunStore, runId: Id): Promise<{ run: ResearchRun; ledger: EvidenceLedger }> {
    const { run } = await tx.runs.lock(runId);
    const stored = await tx.evidence.loadLedger(runId);
    if (stored !== null) return { run, ledger: stored };
    const created = createEvidenceLedger({
      runId,
      question: run.request.topic,
      referenceTime: run.createdAt,
      ranking: { cardLimit: this.cardLimit },
    });
    if (!created.success) throw evidenceRefusal(created.error);
    return { run, ledger: created.ledger };
  }

  /**
   * Refuses with `not_found` when the store has no run that the caller may read. The read builds no view: an operation
   * that needs the existence of the run needs none of its details.
   */
  private async head(store: RunStore, runId: Id): Promise<RunHead> {
    const head = await store.runs.head(runId);
    if (head === null) throw runNotFound(runId);
    return head;
  }

  /** The run in the store with the data of its snapshot, or `not_found` when the store has no run that the caller may read. */
  private async view(store: RunStore, runId: Id): Promise<RunView> {
    const view = await store.runs.find(runId);
    if (view === null) throw runNotFound(runId);
    return view;
  }

  private snapshot(view: RunView): RunSnapshot {
    return parseContract(RunSnapshotSchema, snapshotOf(view));
  }

  /** The store of one owner. The identity is typed input: a value that is not an identifier is a bad request. */
  private owned(ownerId: Id, runId?: Id): RunStore {
    this.parse(IdSchema, ownerId, 'ownerId');
    if (runId !== undefined) this.parse(IdSchema, runId, 'runId');
    return this.store.forOwner(ownerId);
  }

  /** Validates the input of a use case. A value that is not valid is a bad request with the location of the value. */
  private parse<T>(schema: z.ZodType<T>, input: unknown, name = ''): T {
    const result = safeParseContract(schema, input);
    if (result.success) return result.data;
    const [first] = result.error.issues;
    throw new ServiceError('invalid_request', `${name === '' ? 'The input of the use case' : `"${name}"`} is not valid. ${result.error.message}`, {
      path: name === '' ? (first?.path ?? '') : name,
      issues: result.error.issues,
    });
  }

  /** Runs a use case and gives each error of an adapter the typed form of the service. */
  private async use<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw serviceErrorOf(error);
    }
  }
}
