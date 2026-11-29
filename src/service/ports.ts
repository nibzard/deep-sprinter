import type { EvidenceLedger, FindingCard, SourceCapture, SourceSnapshot } from '../research/evidence/index';
import type { ReportArtifact } from '../research/reports/index';
import type { Id, ISODateTime, ResearchRun } from '../research/runs/index';
import type { RunEvent, RunEventPayload } from './index';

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
  /** The time of the creation of the run, in the form of `Date.toISOString()`. */
  readonly createdAt: ISODateTime;
  /** The time of the last change of the status, of the stop reason or of the request to finalize the run. */
  readonly updatedAt: ISODateTime;
  /** The last event sequence that the run allocated. A reader that has this sequence has each event of the run. */
  readonly eventWatermark: number;
  /** The finding cards of the last consolidation, in the order of their rank. The list is empty before the first consolidation. */
  readonly cards: readonly FindingCard[];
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
   * Takes the lock of the run until the end of the transaction and gives the run as the store has it under the lock.
   * Call it in a transaction and before the first read of the run, when a later write of the transaction depends on the
   * status of the run. It refuses with `not_found` when the store has no run that the caller may read.
   */
  lock(runId: Id): Promise<RunView>;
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
  /** Deletes the run with each record that belongs to it: events, sources, evidence and artifacts. */
  delete(runId: Id): Promise<void>;
}

export interface EventRecords {
  /** Appends events to the run and gives each event its sequence. `at` is the time of each event. */
  append(runId: Id, payloads: readonly RunEventPayload[], options: { at: ISODateTime }): Promise<readonly RunEvent[]>;
  /** The events of the run with a sequence above `afterSeq`, in the order of the sequence. */
  listAfter(runId: Id, afterSeq: number, limit: number): Promise<readonly RunEvent[]>;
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
}

export interface ReportRecords {
  /** Stores one version of the report. A version does not change. */
  saveReport(artifact: ReportArtifact): Promise<ReportArtifact>;
  /** The report of the run that has the highest version, or `null` when the run has no report. */
  findLatestReport(runId: Id): Promise<ReportArtifact | null>;
}

/** Gives a new run its identifier and the time. The service reads the time and the generator through it, so that a test can give fixed values. */
export interface RunIdentity {
  newRunId(): Id;
  now(): ISODateTime;
}
