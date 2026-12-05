import type { EvidenceLedger, FindingCard, SourceCapture, SourceSnapshot } from '../research/evidence/index';
import type { ReportArtifact, ReportDraft } from '../research/reports/index';
import type { Id, ISODateTime, ResearchRun, RunIntake } from '../research/runs/index';
import type { RunCoverage, RunEvent, RunEventPayload, RunPhase, RunStats, RunTimings, RunUsage } from './index';

/**
 * The reasons for which an adapter of this port refuses a statement. The service maps each one to a typed error.
 * `PersistenceError` of the PostgreSQL store has the same codes.
 */
export type StoreErrorCode = 'not_found' | 'conflict' | 'too_large' | 'invalid' | 'unavailable';

/**
 * The store of the runs, as the use cases of the service see it (spec.md §3.2: "Define outbound interfaces in the
 * module that uses them"). `src/persistence` and `src/service/memory-store.ts` implement it.
 *
 * - A store of the system reads and writes each run. The coordinator and the workers use it, because they have no owner.
 * - `forOwner(ownerId)` makes a store that reads and writes only the runs of that owner. For another owner, a read
 *   returns no record and a write refuses with `not_found`. The HTTP adapter uses it.
 */
export interface RunStore {
  readonly runs: RunRecords;
  readonly events: EventRecords;
  readonly evidence: EvidenceRecords;
  readonly reports: ReportRecords;
  /** The durable intent and the state of each unit of work of a run. */
  readonly tasks: TaskRecords;
  /**
   * Runs the work in one transaction. The work receives a store that is bound to that transaction, and it must use that
   * store: a method of another store does not join the transaction. When the work fails, the transaction changes nothing.
   * A transaction inside another transaction joins the outer transaction.
   */
  transaction<T>(work: (tx: RunStore) => Promise<T>): Promise<T>;
  forOwner(ownerId: Id): RunStore;
}

/** A run as the store gives it to the service: the run of the domain and the data of its public snapshot. */
export interface RunView {
  readonly run: ResearchRun;
  readonly phase?: RunPhase;
  readonly stats: RunStats;
  /** The time of each stage of the run, in milliseconds on the clock of the process that made the run. */
  readonly timings: RunTimings;
  readonly coverage: RunCoverage;
  readonly usage: RunUsage;
  /** The time of the creation of the run, on the clock of the process that made it. The form is that of `Date.toISOString()`. */
  readonly createdAt: ISODateTime;
  /** The time of the last change of the status, of the stop reason or of the request to finalize the run, on the clock of `createdAt`. */
  readonly updatedAt: ISODateTime;
  /** The last event sequence that the run allocated. A reader that has this sequence has each event of the run. */
  readonly eventWatermark: number;
  /** The finding cards of the last consolidation, in the order of their rank. The list is empty before the first consolidation. */
  readonly cards: readonly FindingCard[];
}

/**
 * A run without the details of its view. A worker that reads a run in each of its rounds, and a reader that wants to
 * know the status of a run, need no snapshot: the details of a view read the events, the ledger, the sources and the
 * provider attempts of the run.
 */
export interface RunHead {
  readonly run: ResearchRun;
  /** The time at which the synthesis of the run started, in UTC milliseconds. It is absent before `synthesizing`. */
  readonly synthesisStartedAt?: number;
}

export interface RunUsageReader {
  summarize(runId: Id): Promise<Omit<RunUsage, 'sources'>>;
}

/** The position of a run in the list of the runs: the time of creation and then the identifier. */
export interface RunCursor {
  readonly createdAt: ISODateTime;
  readonly id: Id;
}

export interface NewRunRecord {
  readonly run: ResearchRun;
  /** The key of the request that made the run. It is unique for one owner. */
  readonly idempotencyKey: string;
  /** The hash of the request that made the run. It tells a repeated request from a different request. */
  readonly requestHash: string;
}

export type CreateRunOutcome =
  /** The store made the run. */
  | { readonly outcome: 'created'; readonly stored: RunView }
  /** The owner sent this request before with the same request hash. The store returns the run of the first request. */
  | { readonly outcome: 'existing'; readonly stored: RunView }
  /** The owner sent this idempotency key before with another request. The store changed nothing. */
  | { readonly outcome: 'conflict' };

export interface RunRecords {
  /** Makes the run, once for each idempotency key of one owner. */
  create(input: NewRunRecord): Promise<CreateRunOutcome>;
  /**
   * The run, or `null` when the store has no run that the caller may read.
   * The store reads `eventWatermark` before it reads `cards`: a card of the view is then at least as new as each event
   * up to the watermark (spec.md §8.2). A stream that starts at the watermark sends an event for each newer card again.
   */
  find(runId: Id): Promise<RunView | null>;
  /**
   * The run and the time at which its synthesis started, or `null` when the store has no run that the caller may read.
   * The store reads no detail of a view (`RunHead`), so a reader that needs the run alone makes the store read less.
   */
  head(runId: Id): Promise<RunHead | null>;
  /**
   * Takes the lock of the run until the end of the transaction and gives the run as the store has it under the lock.
   * Call it in a transaction and before the first read of the run, when a later write of the transaction depends on the
   * status of the run. It refuses with `not_found` when the store has no run that the caller may read.
   */
  lock(runId: Id): Promise<RunView>;
  sealIntake(runId: Id, intake: RunIntake): Promise<void>;
  /**
   * The runs, the newest first. Each page ends at the position that `before` names. `nextBefore` is `null` on the last
   * page, also when the page is full: the contract says that `nextCursor` is `null` on the last page.
   */
  list(options: { limit: number; before?: RunCursor }): Promise<{ readonly runs: readonly RunView[]; readonly nextBefore: RunCursor | null }>;
  /**
   * Changes the run with a function of the run domain, under the lock of the run. The function receives the run as the
   * store has it after it took the lock, and it returns the run after the change. When it returns the run that it
   * received, the store writes nothing. The store writes the status, the stop reason and the flag of a requested
   * finalization. It refuses with `not_found` when it has no run that the caller may write.
   *
   * The result has the run before the change and the run after the change, each with its cards.
   */
  update(runId: Id, mutate: (run: ResearchRun) => ResearchRun): Promise<{ before: RunView; after: RunView }>;
  /** Deletes the run with each record that belongs to it: events, sources, evidence, artifacts and tasks. */
  delete(runId: Id): Promise<void>;
  /** Takes the lock of the owner until the transaction ends. Call it before `countActive` when the transaction makes a run below a limit. */
  lockOwner(): Promise<void>;
  /** Number of active (non-terminal) runs visible to this store. */
  countActive(): Promise<number>;
  /** Deletes terminal runs updated before `cutoff` along with their events, sources, evidence, artifacts and tasks. */
  deleteExpired(cutoff: ISODateTime): Promise<number>;
}

export interface EventRecords {
  /** Appends events to the run and gives each event its sequence. `at` is the time of each event. */
  append(runId: Id, payloads: readonly RunEventPayload[], options: { at: ISODateTime }): Promise<readonly RunEvent[]>;
  /** The events of the run with a sequence above `afterSeq`, in the order of the sequence. */
  listAfter(runId: Id, afterSeq: number, limit: number): Promise<readonly RunEvent[]>;
  /** The last event of the run that has one of `types`, or `null` when the run has no such event. */
  latest(runId: Id, types: readonly RunEventPayload['type'][]): Promise<RunEvent | null>;
}

export interface EvidenceRecords {
  /**
   * The ledger of the run, or `null` before the first write. Call `lock` of the run before it in the same transaction:
   * the writers of one run then run one at a time, and each reads the ledger after the writer before it.
   * It refuses with `not_found` when the store has no run that the caller may read.
   */
  loadLedger(runId: Id): Promise<EvidenceLedger | null>;
  /** Writes the ledger that a function of the evidence domain returned. */
  saveLedger(ledger: EvidenceLedger): Promise<void>;
  /** Stores the captured content of sources that the ledger has. Call it after `saveLedger`, in the same transaction. */
  saveCaptures(runId: Id, captures: readonly SourceCapture[]): Promise<void>;
  /** The source snapshots of the run, in the order in which the ledger accepted them. */
  listSources(runId: Id): Promise<readonly SourceSnapshot[]>;
  /** The captured content of one source of the ledger, or `null` when the store has no content for it. */
  findContent(runId: Id, sourceId: Id): Promise<string | null>;
  /** Deletes stored source capture contents written before `cutoff`. */
  deleteExpiredCaptures(cutoff: ISODateTime): Promise<number>;
}

export interface ReportRecords {
  /** Stores one version of the report. A version does not change. */
  saveReport(artifact: ReportArtifact): Promise<ReportArtifact>;
  /** The report of the run that has the highest version, or `null` when the run has no report. */
  findLatestReport(runId: Id): Promise<ReportArtifact | null>;
  /**
   * Stores one version of a draft of the report. A draft with the same text and the same version changes nothing.
   * A new text of the same version replaces the stored text, so that a writer that starts again stores its whole draft.
   */
  saveReportDraft(draft: ReportDraft): Promise<ReportDraft>;
  /** The draft of the run that has the highest version, or `null` when the run has no draft. */
  findLatestDraft(runId: Id): Promise<ReportDraft | null>;
}

/**
 * The state of a task record (spec.md §7.1):
 * - `intended`: the store has the intent. No queue has the task.
 * - `queued`: a queue has the task.
 * - `running`: a worker started the task.
 * - `succeeded`, `failed`: the task ended. A succeeded task has a result and a completion sequence.
 * - `cancelled`: the coordinator cancelled the task before a worker started it.
 */
export type TaskState = 'intended' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface StoredTask {
  readonly id: number;
  readonly runId: Id;
  /** The type of the work, for example `research.branch`. */
  readonly taskType: string;
  /** The stable key of the work. A retry of the same work has a new key, because the key has the number of the attempt. */
  readonly taskKey: string;
  readonly attempt: number;
  readonly state: TaskState;
  /** The queue that has the task and the identifier of the task in Absurd. */
  readonly queueName: string | null;
  readonly absurdTaskId: string | null;
  readonly input: Readonly<Record<string, unknown>> | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly error: Readonly<Record<string, unknown>> | null;
  /** The order of the completion between the completions of the run. The cursor of the coordinator counts in it. */
  readonly resultSeq: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface TaskIntent {
  readonly runId: Id;
  readonly taskType: string;
  readonly taskKey: string;
  /** The number of the attempt. The first attempt is 1. */
  readonly attempt?: number;
  /** The data that the work needs. It has no prompt and no secret. */
  readonly input?: Readonly<Record<string, unknown>>;
}

/** How a task ended, as a worker reports it to `endTask`. */
export type TaskOutcome =
  | { readonly ok: true; readonly result: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly error: Readonly<Record<string, unknown>> };

/**
 * The durable intent of each unit of work of a run. The coordinator writes the intent before a queue gets the task.
 * After a restart, a worker reads the records: a task that ended is not repeated, and a task that no queue has starts.
 */
export interface TaskRecords {
  /**
   * Writes the intent of a task. The key of the task makes it unique in its run: a second call with the same key
   * returns the stored record and `created: false`, and it changes nothing.
   */
  admit(intent: TaskIntent): Promise<{ task: StoredTask; created: boolean }>;
  /** The record of the task, or `null` when the run has no task with that key. */
  get(runId: Id, taskKey: string): Promise<StoredTask | null>;
  /** The tasks of the run in the order of their creation, or only the tasks that have one state. */
  list(runId: Id, options?: { state?: TaskState; limit?: number }): Promise<StoredTask[]>;
  /**
   * The tasks of all the runs that did not end (`intended`, `queued` or `running`), the oldest first. The reconciler
   * of the workers reads them after a restart.
   */
  listOpen(options?: { limit?: number }): Promise<StoredTask[]>;
  /** The tasks of the run that succeeded, in the order of their completion, above `afterSeq`. */
  listSucceededAfter(runId: Id, afterSeq: number, limit?: number): Promise<StoredTask[]>;
  /** Records that the queue has the task. It refuses with `conflict` when a worker started the task or the task ended. */
  markDispatched(runId: Id, taskKey: string, dispatch: { queueName: string; absurdTaskId: string }): Promise<StoredTask>;
  /** Records that a worker started the task. It refuses with `conflict` when the task ended. */
  start(runId: Id, taskKey: string): Promise<StoredTask>;
  /**
   * Records the result of the task and gives the completion its sequence. The run row gives the sequence, so each
   * completion of a run has its own sequence, and an earlier sequence commits before a later one.
   */
  complete(runId: Id, taskKey: string, result: Readonly<Record<string, unknown>>): Promise<StoredTask>;
  /** Records that the task failed. A failed task has no completion sequence. */
  fail(runId: Id, taskKey: string, error: Readonly<Record<string, unknown>>): Promise<StoredTask>;
  /** Records that the coordinator cancelled the task before a worker started it. */
  cancel(runId: Id, taskKey: string): Promise<StoredTask>;
  /**
   * Wakes the coordinator of the run as the end of a task record does (spec.md §4.1). Call it in the transaction that
   * changed what the coordinator reads, for example the status of the run. A store that has a signal queue emits the
   * wake event of the generation that the coordinator waits for. A store without one does nothing: the coordinator
   * reads the change in its next round.
   */
  wake(runId: Id): Promise<void>;
}

/**
 * The scheduling of the durable work of a run (spec.md §4.1: create the run and enqueue its durable execution in one
 * transaction). The service calls it in the transaction that makes a run. The composition of a process connects it to
 * its queues, so the service has no dependency on a queue.
 */
export interface RunScheduling {
  /** The first task of the coordinator of a new run. */
  firstTask(run: ResearchRun): TaskIntent;
  /**
   * Starts a task whose record committed. An error changes nothing for the use case that admitted the record: the
   * record stays, and the reconciler of a worker sends the task.
   */
  dispatch(task: StoredTask): Promise<void>;
}

/** Gives a new run its identifier and the time. The service reads the time and the generator through it, so that a test can give fixed values. */
export interface RunIdentity {
  newRunId(): Id;
  now(): ISODateTime;
}
