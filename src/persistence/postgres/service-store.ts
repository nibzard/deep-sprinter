import type { Pool } from 'pg';
import type { Id, ResearchRun } from '../../research/runs/index';
import type {
  CreateRunOutcome,
  EventRecords,
  EvidenceRecords,
  NewRunRecord,
  ReportRecords,
  RunCursor,
  RunHead,
  RunRecords,
  RunStore,
  RunView,
  StoredTask,
  TaskIntent,
  TaskRecords,
} from '../../service/index';
import { PersistenceError } from '../errors';
import type { ResearchDecisionTrace } from '../../service/run-loop';
import { insertForRun, notFound, OWNED } from './internal';
import type { CoordinatorPatch, CoordinatorRecords, CoordinatorState, StoredRun } from './runs';
import { findRunView, headOf, listRunViews, lockRunView, runViewsOf } from './run-views';
import { PostgresStore } from './store';

/** The text of the event that wakes the coordinator of a run. The first event of a name wins, so each wake generation has its own name. */
export function wakeEventName(runId: string, generation: number): string {
  return `wake:${runId}:${generation}`;
}

const OPEN_RUNS_PAGE_SIZE = 50;

/** The statement of Absurd 0.5.1 that emits an event, as the migration `0002` defines it. */
const EMIT_EVENT = `select absurd.emit_event($1::text, $2::text, $3::jsonb)`;

/**
 * The records of the tasks on PostgreSQL. The reconciler of the worker reads the intended tasks in a page of their
 * own; the port `RunStore` needs only `listOpen`.
 */
export interface PostgresTaskRecords extends TaskRecords {
  listIntended(options?: { limit?: number }): Promise<StoredTask[]>;
  /**
   * Records the dispatch of a task as `markDispatched` does, and states whether the store wrote. `changed` is `false`
   * when the record already names that dispatch: a second dispatcher that spawned the same Absurd task changes nothing.
   */
  recordDispatch(runId: Id, taskKey: string, dispatch: { queueName: string; absurdTaskId: string }): Promise<{ task: StoredTask; changed: boolean }>;
}

/** `true` when the database ended a statement because the lock timeout passed (SQLSTATE `55P03`). */
export function isLockTimeout(error: unknown): boolean {
  if (!(error instanceof PersistenceError) || error.code !== 'unavailable') return false;
  return (error.cause as { code?: unknown } | undefined)?.code === '55P03';
}

export interface PostgresRunStoreOptions {
  /**
   * The name of the queue of the coordinator. When it is set, the store emits the wake event of the run in the
   * transaction that records the outcome of a task (spec.md §7.1), and in the transaction of `tasks.wake`. The
   * coordinator waits for that event between its rounds.
   */
  signalQueue?: string;
}

/**
 * The adapter of the port `RunStore` of the service on PostgreSQL (spec.md §3.2: "PostgreSQL ... implement those
 * interfaces"). The adapter has no rule of its own: it gives the use cases the records of `PostgresStore`.
 *
 * - A view reads the run row and its details in one statement (spec.md §8.2), in one state of the database. So the
 *   phase and the stats of the view are the last of their events at or below its watermark, and each card of the view
 *   is at or below it. A page reads its runs and their details in one statement too.
 * - `lock` takes the lock of the row of the run in one statement and reads the view in the next one, so the view has
 *   the changes that the holder of the lock before it committed.
 * - `forOwner` gives the store of one owner. Each statement of that store reads and writes the runs of that owner only.
 * - `transaction` runs its work on one connection and in one transaction of `PostgresStore`.
 */
export class PostgresRunStore implements RunStore {
  readonly runs: RunRecords;
  readonly events: EventRecords;
  readonly evidence: EvidenceRecords;
  readonly reports: ReportRecords;
  readonly tasks: PostgresTaskRecords;
  /**
   * The cursor of the coordinator on the run row. It is not a part of the port `RunStore`: only the kernel and the
   * reconciler of the worker (`src/worker`) use it.
   */
  readonly coordinator: CoordinatorRecords;

  private constructor(
    private readonly store: PostgresStore,
    private readonly signalQueue: string | null,
  ) {
    this.runs = {
      create: async (input: NewRunRecord): Promise<CreateRunOutcome> => {
        const created = await this.store.runs.create(input);
        if (created.outcome === 'conflict') return { outcome: 'conflict' };
        // Another connection can delete the run between the statement that made it and the statement of its view.
        const stored = await findRunView(this.store, created.stored.run.id);
        if (stored === null) throw notFound(created.stored.run.id);
        return { outcome: created.outcome, stored };
      },
      find: (runId: Id): Promise<RunView | null> => findRunView(this.store, runId),
      head: async (runId: Id): Promise<RunHead | null> => {
        const stored = await this.store.runs.find(runId);
        return stored === null ? null : headOf(stored);
      },
      list: (options: { limit: number; before?: RunCursor }) => listRunViews(this.store, options),
      // The caller reads the run under the lock before a write of its transaction.
      lock: (runId: Id): Promise<RunView> => this.store.transaction((tx) => lockRunView(tx, runId)),
      sealIntake: (runId, intake) => this.store.runs.sealIntake(runId, intake),
      update: (runId: Id, mutate: (run: ResearchRun) => ResearchRun) => this.store.transaction(async (tx) => {
        const { before, after } = await tx.runs.revise(runId, mutate);
        const [beforeView, afterView] = await runViewsOf(tx, [before, after]);
        return { before: beforeView, after: afterView };
      }),
      delete: async (runId: Id): Promise<void> => {
        await this.store.runs.delete(runId);
      },
      lockOwner: () => this.store.runs.lockOwner(),
      countActive: () => this.store.runs.countActive(),
      deleteExpired: (cutoff) => this.store.runs.deleteExpired(cutoff),
    };
    this.events = {
      append: (runId, payloads, { at }) => this.store.events.append(runId, payloads, { at }),
      listAfter: (runId, afterSeq, limit) => this.store.events.listAfter(runId, afterSeq, limit),
      latest: (runId, types) => this.store.events.latest(runId, types),
    };
    this.evidence = {
      loadLedger: (runId) => this.store.evidence.loadLedger(runId),
      saveLedger: async (ledger) => {
        await this.store.evidence.saveLedger(ledger);
      },
      saveCaptures: async (runId, captures) => {
        await this.store.evidence.saveCaptures(runId, captures);
      },
      listSources: (runId) => this.store.evidence.listSources(runId),
      findContent: (runId, sourceId) => this.store.evidence.findContent(runId, sourceId),
      deleteExpiredCaptures: (cutoff) => this.store.evidence.deleteExpiredCaptures(cutoff),
    };
    this.reports = {
      saveReport: (artifact) => this.store.artifacts.saveReport(artifact),
      findLatestReport: (runId) => this.store.artifacts.findLatestReport(runId),
      saveReportDraft: (draft) => this.store.artifacts.saveDraft(draft),
      findLatestDraft: (runId) => this.store.artifacts.findLatestDraft(runId),
    };
    this.tasks = {
      admit: (intent: TaskIntent) => this.store.tasks.admit(intent),
      get: (runId, taskKey) => this.store.tasks.get(runId, taskKey),
      list: (runId, options) => this.store.tasks.list(runId, options),
      listOpen: (options) => this.store.tasks.listOpen(options),
      listIntended: (options) => this.store.tasks.listIntended(options),
      listSucceededAfter: (runId, afterSeq, limit) => this.store.tasks.listSucceededAfter(runId, afterSeq, limit),
      markDispatched: (runId, taskKey, dispatch) => this.store.tasks.markDispatched(runId, taskKey, dispatch),
      recordDispatch: (runId, taskKey, dispatch) => this.store.tasks.recordDispatch(runId, taskKey, dispatch),
      start: (runId, taskKey) => this.store.tasks.start(runId, taskKey),
      // The outcome of a task and its wake event commit together. The coordinator reads the outcomes above its cursor
      // before it waits for the event of a generation, so no completion is lost between the two.
      complete: (runId, taskKey, result) => this.endTask(runId, taskKey, (tx) => tx.tasks.complete(runId, taskKey, result)),
      fail: (runId, taskKey, error) => this.endTask(runId, taskKey, (tx) => tx.tasks.fail(runId, taskKey, error)),
      cancel: (runId, taskKey) => this.store.tasks.cancel(runId, taskKey),
      // The wake commits with the change that the coordinator must read. The store without a signal queue does nothing:
      // the coordinator reads the change at the end of its idle time.
      wake: async (runId) => {
        if (this.signalQueue !== null) await this.signal(this.store, runId, { cause: 'status_changed' });
      },
    };
    this.coordinator = {
      get: async (runId) => (await this.store.runs.find(runId))?.coordinator ?? null,
      set: async (runId: Id, patch: CoordinatorPatch): Promise<CoordinatorState> => {
        // A member that the patch does not name keeps its value.
        const named = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
        return this.store.runs.setCoordinator(runId, named);
      },
      take: async (runId, beforeCommit): Promise<CoordinatorState | null> => {
        try {
          return await this.store.runs.takeCoordinatorEpoch(runId, beforeCommit);
        } catch (error) {
          // Another writer holds the lock of the run row for longer than the wait. Nothing changed.
          if (isLockTimeout(error)) return null;
          throw error;
        }
      },
      withoutCoordinator: async (options) =>
        (await this.store.runs.listWithoutCoordinator(options?.limit ?? OPEN_RUNS_PAGE_SIZE)).map((stored) => stored.run.id),
    };
  }

  static open(pool: Pool, options: PostgresRunStoreOptions = {}): PostgresRunStore {
    return new PostgresRunStore(PostgresStore.open(pool), options.signalQueue ?? null);
  }

  /** The attempts of the providers that the run recorded. A round of the coordinator reads them for its estimates. */
  async recordResearchRound(runId: Id, generation: number, at: number, decisions: readonly ResearchDecisionTrace[]): Promise<void> {
    if (decisions.length === 0) return;
    await insertForRun(this.store, runId, {
      table: 'research_round_diagnostics',
      columns: ['generation::integer', 'recorded_at::timestamptz', 'decisions::jsonb'],
      rows: [[generation, new Date(at).toISOString(), JSON.stringify(decisions)]],
      conflict: 'on conflict (run_id, generation) do nothing',
    });
  }

  listProviderAttempts(runId: Id) {
    return this.store.providerAttempts.listAttempts(runId);
  }

  /** The work receives a store of this class, bound to the transaction. The work can then use `coordinator` in it. */
  transaction<T>(work: (tx: PostgresRunStore) => Promise<T>): Promise<T> {
    return this.store.transaction((tx) => work(new PostgresRunStore(tx, this.signalQueue)));
  }

  /**
   * Runs the work in one transaction that holds the write lock of the run row from its first statement. What the work
   * reads in that transaction includes each change that a writer before it committed. The worker uses it to decide and
   * to write in one step (spec.md §7.1).
   *
   * The lock waits a short time for another writer. When that time ends, the result is `null` and the store changed
   * nothing: the caller repeats its step later.
   */
  locked<T>(runId: Id, work: (tx: PostgresRunStore) => Promise<T>): Promise<T | null> {
    return this.store
      .transaction(async (bound) => {
        // The statement of the lock timeout and the lock run on the connection of the transaction.
        await bound.runs.lockWithWait(runId);
        return work(new PostgresRunStore(bound, this.signalQueue));
      })
      .catch((error: unknown) => {
        // Another writer holds the lock of the run row for longer than the wait. Nothing changed.
        if (isLockTimeout(error)) return null;
        throw error;
      });
  }

  forOwner(ownerId: Id): RunStore {
    return new PostgresRunStore(this.store.forOwner(ownerId), this.signalQueue);
  }

  /**
   * Records the outcome of a task in one transaction with the event that wakes the coordinator. The run row gives the
   * completion its sequence, and the statement that takes the row also reads the wake generation: the event has the
   * name of the generation that the coordinator waits for.
   */
  private async endTask(
    runId: Id,
    taskKey: string,
    write: (tx: PostgresStore) => Promise<StoredTask>,
  ): Promise<StoredTask> {
    return this.store.transaction(async (tx) => {
      const task = await write(tx);
      if (this.signalQueue !== null) await this.signal(tx, runId, { taskKey });
      return task;
    });
  }

  private async signal(tx: PostgresStore, runId: Id, cause: Readonly<Record<string, unknown>>): Promise<void> {
    // The column has an alias, because the name of the field of the row is the name of the column.
    const result = await tx.query<{ wake_generation: number }>(
      `select coordinator_wake_generation as wake_generation from research_runs where id = $2 and ${OWNED}`,
      [tx.owner, runId],
    );
    const generation = result.rows[0]?.wake_generation;
    if (generation === undefined) return;
    await tx.query(EMIT_EVENT, [this.signalQueue, wakeEventName(runId, generation), JSON.stringify(cause)]);
  }
}
