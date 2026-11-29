import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  CardEvent,
  CandidateClaimInput,
  EvidenceLedger,
  PassageInput,
  SourceCapture,
  SourceSnapshot,
} from '../research/evidence/index';
import { appendBatch, consolidate, createEvidenceLedger, freezeDossier, setPlan } from '../research/evidence/index';
import type { ReportArtifact } from '../research/reports/index';
import {
  admitRun,
  cancelRun,
  isTerminalStatus,
  requestFinalize,
  stopResearch,
  transition,
  type Id,
  type ResearchPlan,
  type ResearchRun,
  type RunCapabilities,
  type RunLifecycleStatus,
  type RunPolicy,
  type RunRuleError,
  type RunStopReason,
  type RunTransitionResult,
  type StopReason,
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
import { RUN_RULE_OUTCOMES, ServiceError, admissionRefusal, evidenceRefusal, runNotFound, serviceErrorOf } from './errors';
import type {
  AdvanceRunInput,
  ConsolidationResult,
  CreateRunInput,
  DossierFreeze,
  FreezeDossierInput,
  ListEventsInput,
  ListRunsInput,
  PlanUpdate,
  RecordEvidenceInput,
  RecordedEvidence,
  ResearchOperations,
  ResearchService,
  RunEvent,
  RunEventPayload,
  RunSnapshot,
  RunSnapshotPage,
  SetPlanInput,
  StopResearchInput,
} from './index';
import type { RunIdentity, RunStore, RunView } from './ports';
import { parseContract, safeParseContract } from './validation/errors';
import { CONTRACT_LIMITS } from './validation/limits';
import { CountSchema, IdSchema, ISODateTimeSchema, text } from './validation/primitives';
import {
  CreateRunInputSchema,
  ReportArtifactSchema,
  RUN_LIFECYCLE_STATUSES,
  RunCapabilitiesSchema,
  RunEventPayloadSchema,
  RunEventSchema,
  RunSnapshotSchema,
  SourceSnapshotSchema,
} from './validation/schemas';

// A page of a list in the `/v1` contract: `limit` is an integer from 1 to 100, and the default is 20.
const PAGE_LIMIT = Object.freeze({ default: 20, max: 100 });
const PageLimitSchema = z.int().min(1).max(PAGE_LIMIT.max);

const CursorSchema = z.strictObject({ createdAt: ISODateTimeSchema, id: IdSchema });
const ListRunsInputSchema = z.strictObject({ limit: PageLimitSchema.optional(), cursor: CursorSchema.optional() });
const ListEventsInputSchema = z.strictObject({ afterSeq: CountSchema.optional(), limit: PageLimitSchema.optional() });
// The domain validates the stop reason, the plan and the batch. These schemas check that the use case received an input of the right shape.
const StopResearchInputSchema = z.strictObject({ reason: z.string() });
const FreezeDossierInputSchema = z.strictObject({ stopReason: z.string() });
const AdvanceRunInputSchema = z.strictObject({
  to: z.enum(RUN_LIFECYCLE_STATUSES).exclude(['synthesizing']),
  reason: text(CONTRACT_LIMITS.terminalReasonChars).optional(),
});
const SetPlanInputSchema: z.ZodType<SetPlanInput> = z.strictObject({ plan: z.custom<ResearchPlan>() });
const RecordEvidenceInputSchema: z.ZodType<RecordEvidenceInput> = z.strictObject({
  taskKey: z.string(),
  branchId: z.string(),
  sources: z.array(z.custom<SourceCapture>()),
  passages: z.array(z.custom<PassageInput>()),
  candidates: z.array(z.custom<CandidateClaimInput>()),
});

const systemIdentity: RunIdentity = {
  newRunId: () => `run_${randomUUID()}`,
  now: () => new Date().toISOString(),
};

/** The run as the `/v1` contract publishes it, before the validation of its schema. */
function snapshotOf(view: RunView): RunSnapshot {
  const { run } = view;
  return {
    id: run.id,
    status: run.status,
    ...paramsOf(run),
    limits: limitsOf(run),
    // The contract has five stop reasons. The validation refuses the sixth reason of the run domain until the contract publishes it.
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason as StopReason }),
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

  constructor(options: ResearchServiceOptions) {
    this.store = options.store;
    this.policy = runPolicyOf(options.configuration);
    this.identity = options.identity ?? systemIdentity;
    this.cardLimit = options.cardLimit ?? CONTRACT_LIMITS.snapshotFindings;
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
      const idempotencyKey = this.parse(CreateRunInputSchema.shape.idempotencyKey, input.idempotencyKey, 'idempotencyKey');
      // The hash covers the effective request, so that a repeated request finds the run of its first delivery.
      const requestHash = requestHashOf(paramsOf(admitted.run));
      const created = await store.runs.create({ run: admitted.run, idempotencyKey, requestHash });
      if (created.outcome === 'conflict') {
        throw new ServiceError(
          'idempotency_conflict',
          `The idempotency key "${idempotencyKey}" was used before with another request. Send that request again with its values, or use another key.`,
        );
      }
      return this.snapshot(created.stored);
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
      await this.view(store, runId);
      return parseContract(z.array(SourceSnapshotSchema), await store.evidence.listSources(runId));
    });
  }

  listEvents(ownerId: Id, runId: Id, input: ListEventsInput = {}): Promise<RunEvent[]> {
    return this.use(async () => {
      const store = this.owned(ownerId, runId);
      const query = this.parse(ListEventsInputSchema, input);
      await this.view(store, runId);
      const events = await store.events.listAfter(runId, query.afterSeq ?? 0, query.limit ?? PAGE_LIMIT.default);
      return parseContract(z.array(RunEventSchema), events);
    });
  }

  getReport(ownerId: Id, runId: Id): Promise<ReportArtifact | null> {
    return this.use(async () => {
      const store = this.owned(ownerId, runId);
      await this.view(store, runId);
      const report = await store.reports.findLatestReport(runId);
      return report === null ? null : parseContract(ReportArtifactSchema, report);
    });
  }

  finalizeRun(ownerId: Id, runId: Id): Promise<RunSnapshot> {
    return this.use(() =>
      this.owned(ownerId, runId).transaction(async (tx) => {
        // The store applies the rule to the run that it locked, so a change of another writer is not lost.
        const { after } = await tx.runs.update(runId, finalize);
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

  advanceRun(runId: Id, input: AdvanceRunInput): Promise<ResearchRun> {
    return this.use(async () => {
      const { to, reason } = this.parse(AdvanceRunInputSchema, input);
      if (to === 'researching') return this.change(runId, startResearch);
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
        // The identifier of the batch is the key of the branch task. A task key is unique in the run, so a second
        // delivery of the task gives `duplicate` and changes nothing.
        const result = appendBatch(ledger, {
          id: batch.taskKey,
          runId,
          branchId: batch.branchId,
          sources: batch.sources,
          passages: batch.passages,
          candidates: batch.candidates,
        });
        if (!result.success) throw evidenceRefusal(result.error);
        if (result.outcome === 'applied') {
          await this.commit(tx, run, result.ledger, []);
          await tx.evidence.saveCaptures(runId, acceptedCaptures(result.ledger, batch.sources));
        }
        return { outcome: result.outcome, accepted: result.accepted, rejected: result.rejected };
      }),
    );
  }

  setPlan(runId: Id, input: SetPlanInput): Promise<PlanUpdate> {
    return this.use(() =>
      this.store.transaction(async (tx) => {
        const { plan } = this.parse(SetPlanInputSchema, input);
        const { run, ledger } = await this.ledgerOf(tx, runId);
        const result = setPlan(ledger, plan);
        if (!result.success) throw evidenceRefusal(result.error);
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
        // `changed` decides the write of the ledger, and `events` decides the events. The two can differ: a link or a
        // rank value can change when no card moves. A write that needs an event would lose that change.
        if (result.changed) await this.commit(tx, run, result.ledger, result.events);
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
        const result = freezeDossier(ledger, { frozenAt: this.identity.now(), stopReason: stopReason as StopReason });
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
        return parseContract(z.array(RunEventSchema), await tx.events.append(run.id, events, { at: this.identity.now() }));
      }),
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
    // A late batch, plan or consolidation cannot change a run that ended (spec.md §7.3).
    if (isTerminalStatus(run.status)) {
      throw new ServiceError('run_terminal', `Run "${run.id}" has the terminal status "${run.status}". A late change is refused.`);
    }
    await tx.evidence.saveLedger(ledger);
    if (events.length > 0) await tx.events.append(run.id, events, { at: this.identity.now() });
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

  /** The run in the store, or `not_found` when the store has no run that the caller may read. */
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
