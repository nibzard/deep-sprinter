import type { QueryResultRow } from 'pg';
import type { RunCursor, RunTimings } from '../../service/index';
import { STAMPED_STAGES } from '../../service/snapshot';
import type {
  Id,
  OptimizeFor,
  ReportWriterMode,
  RequestedLimits,
  ResearchMode,
  ResearchRun,
  RunConfiguration,
  RunIntake,
  RunLifecycleStatus,
  RunStopReason,
} from '../../research/runs/index';
import { PersistenceError } from '../errors';
import { refuseSecrets } from '../guards';
import { lockOwner, lockRunBudget, notFound, OWNED, OWNED_RUN } from './internal';
import type { PostgresStore } from './store';

export interface StoredRun {
  readonly run: ResearchRun;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  /** The time of the creation of the run, on the clock of the process that made it. The form is that of `Date.toISOString()`. */
  readonly createdAt: string;
  /** The time of the receipt of the run by the store, on the clock of the store. The form is that of `Date.toISOString()`. */
  readonly receivedAt: string;
  /** The time of the last change of the run, on the clock of the process that made the run. The form is that of `Date.toISOString()`. */
  readonly updatedAt: string;
  /** The last event sequence that the run allocated. A reader that has this sequence has each event of the run. */
  readonly eventWatermark: number;
  /** The time at which the run entered each stage, on the clock of the process that made the run. */
  readonly stageStarts: RunTimings;
  readonly coordinator: CoordinatorState;
}

export interface CreateRunInput {
  readonly run: ResearchRun;
  /** The key of the request that made the run. It is unique for one owner. */
  readonly idempotencyKey: string;
  /** The hash of the request that made the run. It tells a repeated request from a different request. */
  readonly requestHash: string;
}

export type CreateRunResult =
  /** The store made the run. */
  | { readonly outcome: 'created'; readonly stored: StoredRun }
  /** The owner sent this request before with the same request hash. The store returns the run of the first request. */
  | { readonly outcome: 'existing'; readonly stored: StoredRun }
  /** The owner sent this idempotency key before with another request. The store changed nothing. */
  | { readonly outcome: 'conflict' };

export interface RunPage {
  readonly runs: readonly StoredRun[];
  /** The position of the last run of the page, for `before` of the next page. `null` when the page is the last one. */
  readonly nextBefore: RunCursor | null;
}

export interface RunPageOptions {
  readonly limit?: number;
  readonly before?: RunCursor;
}

/**
 * The reconciliation cursor of the coordinator on the run row (spec.md §7.1). The table `spike_runs` of the Absurd
 * coordinator spike is the model. The kernel of the worker (`src/worker`) reads and writes it. The use cases of the
 * service do not read it, so it is not a part of the port `RunStore`.
 */
export interface CoordinatorState {
  /** The last completion sequence that the coordinator applied. A completion has a sequence above it or none. */
  readonly cursor: number;
  /** The number of the wake that the coordinator waits for. The coordinator increases it before it waits. */
  readonly wakeGeneration: number;
  /** The fence of the coordinator: a round of an earlier epoch has no effect. */
  readonly epoch: number;
  readonly status: 'active' | 'completed' | 'deadline';
  /** The time at which the research of the run must stop. */
  readonly deadlineAt: string | null;
}

/** The parts of the cursor that a round changes. */
export interface CoordinatorPatch {
  readonly cursor?: number;
  readonly wakeGeneration?: number;
  readonly epoch?: number;
  readonly status?: CoordinatorState['status'];
  readonly deadlineAt?: string | null;
}

/** The cursor of the coordinator on the run row. `PostgresRunStore` is the adapter. */
export interface CoordinatorRecords {
  /** The cursor of the coordinator, or `null` when the store has no run that the caller may read. */
  get(runId: Id): Promise<CoordinatorState | null>;
  /**
   * Sets parts of the cursor. The cursor and the wake generation do not go back: the store refuses a smaller value
   * with `conflict`. Call it in a transaction that has `lock` of the run, so that one coordinator round changes the
   * cursor at a time.
   */
  set(runId: Id, patch: CoordinatorPatch): Promise<CoordinatorState>;
  /**
   * Starts an invocation of the coordinator: it locks the run row, increases the epoch by one and gives the new state.
   * A round of the invocation writes only while the run row has that epoch.
   *
   * `beforeCommit` runs after the store took the lock and before it commits. The coordinator sends the heartbeat of its
   * lease there, so that a process that paused and lost its lease writes no epoch. When `beforeCommit` fails, the
   * transaction changes nothing.
   *
   * The statement waits a short time for the lock of another writer. When that time ends, the result is `null` and the
   * store changed nothing.
   */
  take(runId: Id, beforeCommit?: () => Promise<void>): Promise<CoordinatorState | null>;
  /**
   * The active runs that have no coordinator task which did not end. Each of them needs a new coordinator, for example
   * after a restart. The store gives the oldest first.
   */
  withoutCoordinator(options?: { limit?: number }): Promise<Id[]>;
}

/** A row of the table `research_runs`, with each column of `RUN_COLUMNS`. */
export interface RunRow extends QueryResultRow {
  id: Id;
  owner_id: Id;
  status: RunLifecycleStatus;
  topic: string;
  mode: ResearchMode;
  optimize_for: OptimizeFor;
  report_writer_mode: ReportWriterMode;
  requested_limits: RequestedLimits;
  configuration: RunConfiguration;
  stop_reason: RunStopReason | null;
  finalize_requested: boolean;
  retry_of_run_id: Id | null;
  idempotency_key: string;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
  received_at: Date;
  event_seq: string;
  stage_starts: RunTimings;
  coordinator_cursor: string;
  coordinator_wake_generation: number;
  coordinator_epoch: number;
  coordinator_status: CoordinatorState['status'];
  coordinator_deadline_at: Date | null;
}

/** Each column of a row of the table `research_runs`. */
export const RUN_COLUMNS = `id, owner_id, status, topic, mode, optimize_for, report_writer_mode, requested_limits, configuration,
  stop_reason, finalize_requested, retry_of_run_id, idempotency_key, request_hash, created_at, updated_at, received_at, event_seq,
  stage_starts, coordinator_cursor, coordinator_wake_generation, coordinator_epoch, coordinator_status, coordinator_deadline_at`;

/** `RUN_COLUMNS` with the alias `r` of the table, for a statement that joins another table that has a column of the same name. */
export const RUN_COLUMNS_OF_R = RUN_COLUMNS.split(',').map((column) => `r.${column.trim()}`).join(', ');

const COORDINATOR_COLUMNS = `coordinator_cursor, coordinator_wake_generation, coordinator_epoch, coordinator_status,
  coordinator_deadline_at`;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
/** The time that a statement of a reconciliation waits for the lock of another writer of a run. */
const LOCK_WAIT = '250ms';

function runOf(row: RunRow): ResearchRun {
  return {
    id: row.id,
    ownerId: row.owner_id,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    request: {
      topic: row.topic,
      mode: row.mode,
      optimizeFor: row.optimize_for,
      reportWriterMode: row.report_writer_mode,
      limits: row.requested_limits,
    },
    configuration: row.configuration,
    ...(row.stop_reason === null ? {} : { stopReason: row.stop_reason }),
    finalizeRequested: row.finalize_requested,
    ...(row.retry_of_run_id === null ? {} : { retryOfRunId: row.retry_of_run_id }),
  };
}

function coordinatorOf(row: RunRow): CoordinatorState {
  return {
    cursor: Number(row.coordinator_cursor),
    wakeGeneration: row.coordinator_wake_generation,
    epoch: row.coordinator_epoch,
    status: row.coordinator_status,
    deadlineAt: row.coordinator_deadline_at === null ? null : row.coordinator_deadline_at.toISOString(),
  };
}

/** The run of a row that has each column of `RUN_COLUMNS`. */
export function storedOf(row: RunRow): StoredRun {
  return {
    run: runOf(row),
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    createdAt: row.created_at.toISOString(),
    receivedAt: row.received_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    eventWatermark: Number(row.event_seq),
    stageStarts: row.stage_starts,
    coordinator: coordinatorOf(row),
  };
}

/** The runs of the store: creation, reading, the changes of the lifecycle, deletion and the cursor of the coordinator. */
export class RunRepository {
  constructor(private readonly store: PostgresStore) {}

  /**
   * Makes the run, once for each idempotency key of one owner. The request hash tells a repeated request from a
   * different request with the same key.
   *
   * The store refuses a configuration or limits that have a secret or a prompt. A run row stores neither.
   */
  async create(input: CreateRunInput): Promise<CreateRunResult> {
    const { run } = input;
    if (this.store.owner !== null && this.store.owner !== run.ownerId) {
      throw new PersistenceError('invalid', `The store of one owner does not make a run for the owner "${run.ownerId}".`);
    }
    refuseSecrets(run.request.limits, 'run.request.limits');
    refuseSecrets(run.configuration, 'run.configuration');
    return this.store.transaction(async (tx) => {
      if (run.retryOfRunId !== undefined) {
        const previous = await tx.runs.find(run.retryOfRunId);
        if (previous === null || previous.run.ownerId !== run.ownerId) throw notFound(run.retryOfRunId);
      }
      const createdAt = new Date(run.createdAt);
      const inserted = await tx.query(
        `insert into research_runs (id, owner_id, status, topic, mode, optimize_for, report_writer_mode, requested_limits,
            configuration, stop_reason, finalize_requested, retry_of_run_id, idempotency_key, request_hash, created_at,
            updated_at, received_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15, $15, clock_timestamp())
         on conflict do nothing`,
        [
          run.id,
          run.ownerId,
          run.status,
          run.request.topic,
          run.request.mode,
          run.request.optimizeFor,
          run.request.reportWriterMode,
          JSON.stringify(run.request.limits),
          JSON.stringify(run.configuration),
          run.stopReason ?? null,
          run.finalizeRequested,
          run.retryOfRunId ?? null,
          input.idempotencyKey,
          input.requestHash,
          createdAt,
        ],
      );
      if (inserted.rowCount === 1) {
        const stored = await tx.runs.find(run.id);
        if (stored === null) throw notFound(run.id);
        return { outcome: 'created', stored };
      }
      // The statement wrote no row: the store has a run with this idempotency key, or a run with this identifier.
      // A statement of this transaction waited for a request that was in flight, so the run of that request is
      // visible here.
      const first = await tx.query<RunRow>(
        `select ${RUN_COLUMNS} from research_runs where owner_id = $1 and idempotency_key = $2`,
        [run.ownerId, input.idempotencyKey],
      );
      const row = first.rows[0];
      if (row === undefined) {
        throw new PersistenceError('conflict', `The store made no run for the idempotency key "${input.idempotencyKey}".`);
      }
      return row.request_hash === input.requestHash ? { outcome: 'existing', stored: storedOf(row) } : { outcome: 'conflict' };
    });
  }

  async find(runId: Id): Promise<StoredRun | null> {
    const result = await this.store.query<RunRow>(
      `select ${RUN_COLUMNS} from research_runs r where r.id = $2 and ${OWNED_RUN}`,
      [this.store.owner, runId],
    );
    return result.rows[0] === undefined ? null : storedOf(result.rows[0]);
  }

  /**
   * The runs, the newest first. Each page ends at the position that `before` names. The order is the time of creation
   * and then the identifier, so a new run does not move a run of an earlier page.
   *
   * `nextBefore` is `null` on the last page. The statement reads one run more than the page: that run tells whether a
   * run follows the page.
   */
  async list(options: RunPageOptions = {}): Promise<RunPage> {
    const { rows, nextBefore } = await this.pageRows<RunRow>(options);
    return { runs: rows.map(storedOf), nextBefore };
  }

  /**
   * The statement of a page, as `list` reads it, with other columns.
   *
   * `columns` takes the place of the columns of a run, and `joins` follow the table of the runs. Both can use the
   * alias `r` of the row of a run. The caller states the type `R` of the rows. `nextBefore` is as in `list`.
   */
  async pageRows<R extends QueryResultRow>(
    options: RunPageOptions = {},
    columns: string = RUN_COLUMNS,
    joins = '',
  ): Promise<{ rows: R[]; nextBefore: RunPage['nextBefore'] }> {
    const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);
    const before = options.before;
    const result = await this.store.query<R>(
      `select ${columns} from research_runs r ${joins}
       where ${OWNED_RUN} and ($2::timestamptz is null or (r.created_at, r.id) < ($2::timestamptz, $3::text))
       order by r.created_at desc, r.id desc
       limit $4`,
      [this.store.owner, before?.createdAt ?? null, before?.id ?? null, limit + 1],
    );
    const rows = result.rows.slice(0, limit);
    const last = rows.at(-1) as RunRow | undefined;
    return {
      rows,
      nextBefore: result.rows.length > limit && last !== undefined ? { createdAt: last.created_at.toISOString(), id: last.id } : null,
    };
  }

  /**
   * Changes a run with the function of the run domain. The function receives the run as the store has it and returns
   * the run after the change. The store writes the status, the stop reason and the flag of a requested finalization.
   * This operation preserves the request, configuration, owner and time of creation.
   */
  async update(runId: Id, mutate: (run: ResearchRun) => ResearchRun): Promise<StoredRun> {
    return (await this.revise(runId, mutate)).after;
  }

  /**
   * Changes a run as `update` does, and gives the run before the change and the run after the change. The function of
   * the domain runs on the row that the store locked, so a rule reads the status after each writer before it.
   *
   * A run that enters a stage keeps the time of that change as the start of the stage. The change of the status and
   * the admission of a provider call of the run run one at a time, so no call of a stage starts after the run left it.
   */
  async revise(runId: Id, mutate: (run: ResearchRun) => ResearchRun): Promise<{ before: StoredRun; after: StoredRun }> {
    return this.store.transaction(async (tx) => {
      const row = await lockRow(tx, runId);
      const current = runOf(row);
      const next = mutate(current);
      if (next.id !== current.id || next.ownerId !== current.ownerId || next.createdAt !== current.createdAt) {
        throw new PersistenceError('invalid', `The identifier, the owner and the time of creation of run "${runId}" do not change.`);
      }
      const stopReason = next.stopReason ?? null;
      if (next.status === row.status && stopReason === row.stop_reason && next.finalizeRequested === row.finalize_requested) {
        return { before: storedOf(row), after: storedOf(row) };
      }
      if (next.status !== current.status) await lockRunBudget(tx, runId);
      // The store measures the time of the run on its own clock, and it writes the stamp on the clock of the process
      // that made the run. The epochs keep the stamp exact in a zone of the session that changes its hour.
      const result = await tx.query<RunRow>(
        `with stamp as (select greatest($6::timestamptz, to_timestamp(extract(epoch from $8::timestamptz) + extract(epoch from clock_timestamp()) - extract(epoch from $9::timestamptz))) as at)
         update research_runs r
         set status = $3::varchar, stop_reason = $4, finalize_requested = $5, updated_at = stamp.at,
             stage_starts = case when r.status <> $3::varchar and $3::varchar = any($7::varchar[])
               then stage_starts || jsonb_build_object($3::varchar, floor(extract(epoch from stamp.at) * 1000)::bigint)
               else stage_starts end
         from stamp
         where r.id = $2 and ${OWNED_RUN}
         returning ${RUN_COLUMNS}`,
        [tx.owner, runId, next.status, stopReason, next.finalizeRequested, row.updated_at, STAMPED_STAGES, row.created_at, row.received_at],
      );
      return { before: storedOf(row), after: storedOf(result.rows[0]) };
    });
  }

  /**
   * Adds the intake of the run to its configuration. The intake is sealed once, and only while the run is in research.
   * A run that has an intake, or that left the status `researching`, does not change.
   */
  async sealIntake(runId: Id, intake: RunIntake): Promise<void> {
    refuseSecrets(intake, 'run.configuration.intake');
    const result = await this.store.query(
      `update research_runs r
       set configuration = configuration || jsonb_build_object('intake', $3::jsonb)
       where r.id = $2 and ${OWNED_RUN} and status = 'researching' and not (configuration ? 'intake')`,
      [this.store.owner, runId, JSON.stringify(intake)],
    );
    if (result.rowCount === 0 && await this.find(runId) === null) throw notFound(runId);
  }

  /** Deletes the run with each record that belongs to it. */
  async delete(runId: Id): Promise<void> {
    const result = await this.store.query(`delete from research_runs where id = $2 and ${OWNED}`, [this.store.owner, runId]);
    if (result.rowCount === 0) throw notFound(runId);
  }

  /** Takes the lock of the owner of the store until the transaction ends. A store of the system locks nothing. */
  async lockOwner(): Promise<void> {
    await lockOwner(this.store, this.store.owner);
  }

  /** Counts active (non-terminal) runs visible to this store. */
  async countActive(): Promise<number> {
    const result = await this.store.query<{ count: string }>(
      `select count(*)::text as count from research_runs where ${OWNED} and status in ('queued', 'researching', 'synthesizing', 'verifying')`,
      [this.store.owner],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  /** Deletes terminal runs updated before `cutoff`, cascading to events, sources, evidence, artifacts and tasks. */
  async deleteExpired(cutoff: string): Promise<number> {
    const result = await this.store.query(
      `delete from research_runs where ${OWNED} and status in ('completed', 'partial', 'failed', 'cancelled') and updated_at < $2::timestamptz`,
      [this.store.owner, cutoff],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Sets the cursor of the coordinator. The run row keeps it with the wake generation and the epoch (spec.md §7.1).
   * The cursor, the wake generation and the epoch do not go back: the store refuses a smaller value.
   * Call it in a transaction that has `lock`, so that one coordinator round changes the cursor at a time.
   */
  async setCoordinator(runId: Id, patch: CoordinatorPatch): Promise<CoordinatorState> {
    return this.store.transaction(async (tx) => {
      const row = await lockRow(tx, runId);
      const current = coordinatorOf(row);
      const next = { ...current, ...patch };
      if (next.cursor < current.cursor || next.wakeGeneration < current.wakeGeneration || next.epoch < current.epoch) {
        throw new PersistenceError('conflict', `The cursor, the wake generation and the epoch of run "${runId}" do not go back.`);
      }
      const result = await tx.query<RunRow>(
        `update research_runs
         set coordinator_cursor = $3, coordinator_wake_generation = $4, coordinator_epoch = $5, coordinator_status = $6,
             coordinator_deadline_at = $7::timestamptz
         where id = $2 and ${OWNED}
         returning ${COORDINATOR_COLUMNS}`,
        [tx.owner, runId, next.cursor, next.wakeGeneration, next.epoch, next.status, next.deadlineAt],
      );
      return coordinatorOf(result.rows[0]);
    });
  }

  /**
   * Increases the epoch of the coordinator in one transaction and gives the new state. The statement waits a short
   * time for the lock of another writer: when that time ends, the store refuses with `unavailable` and the cause
   * `55P03`. The spike of the coordinator (T005) has the same rule in `takeEpoch`.
   *
   * `beforeCommit` runs after the statement and before the commit, on the same transaction.
   */
  async takeCoordinatorEpoch(runId: Id, beforeCommit?: () => Promise<void>): Promise<CoordinatorState> {
    return this.store.transaction(async (tx) => {
      // The timeout is for the rest of this transaction.
      await tx.query(`set local lock_timeout = '${LOCK_WAIT}'`);
      const result = await tx.query<RunRow>(
        `update research_runs set coordinator_epoch = coordinator_epoch + 1
         where id = $2 and ${OWNED}
         returning ${COORDINATOR_COLUMNS}`,
        [tx.owner, runId],
      );
      const row = result.rows[0];
      if (row === undefined) throw notFound(runId);
      await beforeCommit?.();
      return coordinatorOf(row);
    });
  }

  /**
   * The active runs that have no coordinator task which did not end, the oldest first. After a restart, each of them
   * needs a new coordinator task.
   */
  async listWithoutCoordinator(limit: number): Promise<StoredRun[]> {
    const result = await this.store.query<RunRow>(
      `select ${RUN_COLUMNS} from research_runs r
       where ${OWNED_RUN} and status in ('queued', 'researching', 'synthesizing', 'verifying')
         and not exists (
           select 1 from research_run_tasks t
           where t.run_id = r.id and t.task_type = 'research.run' and t.state in ('intended', 'queued', 'running'))
       order by created_at, id limit $2`,
      [this.store.owner, Math.min(Math.max(1, limit), MAX_PAGE_SIZE)],
    );
    return result.rows.map(storedOf);
  }

  /**
   * Takes the write lock of the run row until the end of the transaction, and gives the run as the store has it under
   * the lock. Each writer of a run takes it first, so the writers of one run run one at a time. The lock does not stop
   * a record of another table that names the run.
   */
  async lock(runId: Id): Promise<StoredRun> {
    return storedOf(await lockRow(this.store, runId));
  }

  /**
   * Takes the lock as `lock` does, and waits a short time for the lock of another writer. Call it as the first
   * statement of a transaction: the timeout then holds for the rest of that transaction. When the time ends, the store
   * refuses with `unavailable` and the cause `55P03`.
   */
  async lockWithWait(runId: Id): Promise<StoredRun> {
    await this.store.query(`set local lock_timeout = '${LOCK_WAIT}'`);
    return this.lock(runId);
  }
}

async function lockRow(store: PostgresStore, runId: Id): Promise<RunRow> {
  const result = await store.query<RunRow>(
    `select ${RUN_COLUMNS} from research_runs r where r.id = $2 and ${OWNED_RUN} for no key update`,
    [store.owner, runId],
  );
  const row = result.rows[0];
  if (row === undefined) throw notFound(runId);
  return row;
}
