import type { QueryResultRow } from 'pg';
import { unstorableTextPath } from '../../research/evidence/index';
import type { Id } from '../../research/runs/index';
import type { StoredTask, TaskIntent, TaskState } from '../../service/index';
import { PersistenceError } from '../errors';
import { refuseSecrets } from '../guards';
import { notFound, OWNED, OWNED_RUN } from './internal';
import type { PostgresStore } from './store';

interface TaskRow extends QueryResultRow {
  id: string;
  task_type: string;
  task_key: string;
  attempt: number;
  state: TaskState;
  queue_name: string | null;
  absurd_task_id: string | null;
  input: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  result_seq: string | null;
  created_at: Date;
  updated_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

const COLUMNS = `id, task_type, task_key, attempt, state, queue_name, absurd_task_id, input, result, error, result_seq,
  created_at, updated_at, started_at, completed_at`;

const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 5_000;

const NOT_STARTED: readonly TaskState[] = ['intended', 'queued'];
const NOT_ENDED: readonly TaskState[] = ['intended', 'queued', 'running'];
const UNFINISHED: readonly TaskState[] = ['queued', 'running'];

function taskOf(row: TaskRow, runId: Id): StoredTask {
  return {
    id: Number(row.id),
    runId,
    taskType: row.task_type,
    taskKey: row.task_key,
    attempt: row.attempt,
    state: row.state,
    queueName: row.queue_name,
    absurdTaskId: row.absurd_task_id,
    input: row.input,
    result: row.result,
    error: row.error,
    resultSeq: row.result_seq === null ? null : Number(row.result_seq),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    startedAt: row.started_at === null ? null : row.started_at.toISOString(),
    completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
  };
}

/**
 * The durable intent of each unit of work of a run (spec.md §7.1). The coordinator writes the intent before a queue
 * gets the task. After a restart, the coordinator reads the records: an intended task that no queue has starts again,
 * and a task that ended is not repeated.
 *
 * `result_seq` gives the order of the completions of a run. The coordinator reads the completions above its cursor
 * with `listSucceededAfter` and moves the cursor on the run row (`runs.setCoordinator`).
 */
export class TasksRepository {
  constructor(private readonly store: PostgresStore) {}

  /**
   * Writes the intent of a task. The key of the task makes it unique in its run: a second call with the same key
   * returns the stored record and changes nothing.
   */
  async admit(intent: TaskIntent): Promise<{ task: StoredTask; created: boolean }> {
    if (intent.input !== undefined) refuseSecrets(intent.input, `The input of the task "${intent.taskKey}"`);
    if (intent.input !== undefined) refuseUnstorable(intent.input, `The input of the task "${intent.taskKey}"`);
    return this.store.transaction(async (tx) => {
      await tx.runs.lock(intent.runId);
      const inserted = await tx.query(
        `insert into research_run_tasks (run_id, owner_id, task_type, task_key, attempt, input)
         select r.id, r.owner_id, $3::varchar, $4::text, $5::integer, $6::jsonb
         from research_runs r
         where r.id = $2 and ${OWNED_RUN}
         on conflict (run_id, task_key) do nothing`,
        [tx.owner, intent.runId, intent.taskType, intent.taskKey, intent.attempt ?? 1, intent.input === undefined ? null : JSON.stringify(intent.input)],
      );
      return { task: await readTask(tx, intent.runId, intent.taskKey), created: inserted.rowCount === 1 };
    });
  }

  async get(runId: Id, taskKey: string): Promise<StoredTask | null> {
    const result = await this.store.query<TaskRow>(
      `select ${COLUMNS} from research_run_tasks where run_id = $2 and task_key = $3 and ${OWNED}`,
      [this.store.owner, runId, taskKey],
    );
    return result.rows[0] === undefined ? null : taskOf(result.rows[0], runId);
  }

  /** The tasks of a run in the order of their creation, or only the tasks that have one state. */
  async list(runId: Id, options: { state?: TaskState; limit?: number } = {}): Promise<StoredTask[]> {
    const result = await this.store.query<TaskRow>(
      `select ${COLUMNS} from research_run_tasks where run_id = $2 and ${OWNED} and ($3::varchar is null or state = $3::varchar)
       order by id limit $4`,
      [this.store.owner, runId, options.state ?? null, Math.min(Math.max(1, options.limit ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE)],
    );
    return result.rows.map((row) => taskOf(row, runId));
  }

  /** The tasks of a run that succeeded, in the order of their completion, above `afterSeq`. */
  async listSucceededAfter(runId: Id, afterSeq: number, limit = DEFAULT_PAGE_SIZE): Promise<StoredTask[]> {
    const result = await this.store.query<TaskRow>(
      `select ${COLUMNS} from research_run_tasks
       where run_id = $2 and state = 'succeeded' and result_seq > $3 and ${OWNED}
       order by result_seq limit $4`,
      [this.store.owner, runId, afterSeq, Math.min(Math.max(1, limit), MAX_PAGE_SIZE)],
    );
    return result.rows.map((row) => taskOf(row, runId));
  }

  /**
   * The tasks of all the runs that did not end, the oldest first. The reconciler of the workers reads them. The
   * statement joins the run row, so a run that the store cannot read gives no task.
   */
  async listOpen(options: { limit?: number } = {}): Promise<StoredTask[]> {
    const result = await this.store.query<TaskRow>(
      `select t.id, t.task_type, t.task_key, t.attempt, t.state, t.queue_name, t.absurd_task_id, t.input, t.result, t.error,
         t.result_seq, t.created_at, t.updated_at, t.started_at, t.completed_at, t.run_id
       from research_run_tasks t join research_runs r on r.id = t.run_id
       where t.state in ('intended', 'queued', 'running') and ${OWNED_RUN}
       order by t.created_at, t.id limit $2`,
      [this.store.owner, Math.min(Math.max(1, options.limit ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE)],
    );
    return result.rows.map((row) => taskOf(row, row.run_id));
  }

  /**
   * The intended tasks of all the runs, the oldest first. The first step of the reconciler reads them in a page of
   * their own, so records that are queued or running do not hide an intent that waits for its queue.
   */
  async listIntended(options: { limit?: number } = {}): Promise<StoredTask[]> {
    const result = await this.store.query<TaskRow>(
      `select t.id, t.task_type, t.task_key, t.attempt, t.state, t.queue_name, t.absurd_task_id, t.input, t.result, t.error,
         t.result_seq, t.created_at, t.updated_at, t.started_at, t.completed_at, t.run_id
       from research_run_tasks t join research_runs r on r.id = t.run_id
       where t.state = 'intended' and ${OWNED_RUN}
       order by t.created_at, t.id limit $2`,
      [this.store.owner, Math.min(Math.max(1, options.limit ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE)],
    );
    return result.rows.map((row) => taskOf(row, row.run_id));
  }

  /** Records that the queue has the task. The dispatcher calls it after it spawns the Absurd task. */
  async markDispatched(runId: Id, taskKey: string, dispatch: { queueName: string; absurdTaskId: string }): Promise<StoredTask> {
    return (await this.recordDispatch(runId, taskKey, dispatch)).task;
  }

  /**
   * Records that the queue has the task, and states whether the store wrote. A record that is queued and names that
   * dispatch already changes nothing: two dispatchers that spawn a task at the same time get the same Absurd task, and
   * the second call gives the stored record.
   */
  async recordDispatch(
    runId: Id,
    taskKey: string,
    dispatch: { queueName: string; absurdTaskId: string },
  ): Promise<{ task: StoredTask; changed: boolean }> {
    let changed = true;
    const task = await this.change(runId, taskKey, NOT_STARTED, async (tx, current) => {
      if (current.state === 'queued' && current.queue_name === dispatch.queueName && current.absurd_task_id === dispatch.absurdTaskId) {
        changed = false;
        return current;
      }
      const result = await tx.query<TaskRow>(
        `update research_run_tasks set state = 'queued', queue_name = $4, absurd_task_id = $5, updated_at = clock_timestamp()
         where run_id = $2 and task_key = $3 and ${OWNED}
         returning ${COLUMNS}`,
        [tx.owner, runId, taskKey, dispatch.queueName, dispatch.absurdTaskId],
      );
      return result.rows[0];
    });
    return { task, changed };
  }

  /** Records that a worker started the task. A worker that starts the task again after a crash changes nothing. */
  async start(runId: Id, taskKey: string): Promise<StoredTask> {
    return this.change(runId, taskKey, NOT_ENDED, async (tx) => {
      const result = await tx.query<TaskRow>(
        `update research_run_tasks
         set state = 'running', started_at = coalesce(started_at, clock_timestamp()), updated_at = clock_timestamp()
         where run_id = $2 and task_key = $3 and ${OWNED}
         returning ${COLUMNS}`,
        [tx.owner, runId, taskKey],
      );
      return result.rows[0];
    });
  }

  /**
   * Records the result of the task. The run row gives the completion its sequence: the statement locks the run row
   * until the transaction commits, so each completion of a run has its own sequence and an earlier sequence commits first.
   */
  async complete(runId: Id, taskKey: string, result: Readonly<Record<string, unknown>>): Promise<StoredTask> {
    refuseUnstorable(result, `The result of the task "${taskKey}"`);
    return this.change(runId, taskKey, UNFINISHED, async (tx) => {
      const allocated = await tx.query<{ result_seq: string }>(
        `update research_runs set result_seq = result_seq + 1 where id = $2 and ${OWNED} returning result_seq`,
        [tx.owner, runId],
      );
      const updated = await tx.query<TaskRow>(
        `update research_run_tasks
         set state = 'succeeded', result = $4::jsonb, result_seq = $5, completed_at = clock_timestamp(), updated_at = clock_timestamp()
         where run_id = $2 and task_key = $3 and ${OWNED}
         returning ${COLUMNS}`,
        [tx.owner, runId, taskKey, JSON.stringify(result), allocated.rows[0].result_seq],
      );
      return updated.rows[0];
    });
  }

  /** Records that the task failed. A failed task has no completion sequence. */
  async fail(runId: Id, taskKey: string, error: Readonly<Record<string, unknown>>): Promise<StoredTask> {
    refuseUnstorable(error, `The error of the task "${taskKey}"`);
    return this.change(runId, taskKey, UNFINISHED, async (tx) => {
      const result = await tx.query<TaskRow>(
        `update research_run_tasks
         set state = 'failed', error = $4::jsonb, completed_at = clock_timestamp(), updated_at = clock_timestamp()
         where run_id = $2 and task_key = $3 and ${OWNED}
         returning ${COLUMNS}`,
        [tx.owner, runId, taskKey, JSON.stringify(error)],
      );
      return result.rows[0];
    });
  }

  /** Records that the coordinator cancelled the task before a worker started it. */
  async cancel(runId: Id, taskKey: string): Promise<StoredTask> {
    return this.change(runId, taskKey, NOT_STARTED, async (tx) => {
      const result = await tx.query<TaskRow>(
        `update research_run_tasks
         set state = 'cancelled', completed_at = clock_timestamp(), updated_at = clock_timestamp()
         where run_id = $2 and task_key = $3 and ${OWNED}
         returning ${COLUMNS}`,
        [tx.owner, runId, taskKey],
      );
      return result.rows[0];
    });
  }

  /**
   * Changes the state of a task. The task must have one of `states`. A task that the store cannot read gives
   * `not_found`. A task in another state gives `conflict`, and the store changes nothing.
   */
  private async change(
    runId: Id,
    taskKey: string,
    states: readonly TaskState[],
    write: (tx: PostgresStore, current: TaskRow) => Promise<TaskRow | undefined>,
  ): Promise<StoredTask> {
    return this.store.transaction(async (tx) => {
      // The run row comes first, as in each writer of a run. `complete` changes the run row, and a deletion of the run
      // locks each record of the run. One order of the two locks lets them run one at a time.
      await tx.runs.lock(runId);
      const locked = await tx.query<TaskRow>(
        `select ${COLUMNS} from research_run_tasks where run_id = $2 and task_key = $3 and ${OWNED} for update`,
        [tx.owner, runId, taskKey],
      );
      const current = locked.rows[0];
      if (current === undefined) throw notFound(runId);
      if (!states.includes(current.state)) {
        throw new PersistenceError(
          'conflict',
          `The task "${taskKey}" of run "${runId}" has the state "${current.state}". This change needs the state ${states.join(' or ')}.`,
        );
      }
      const row = await write(tx, current);
      if (row === undefined) throw notFound(runId);
      return taskOf(row, runId);
    });
  }
}

async function readTask(tx: PostgresStore, runId: Id, taskKey: string): Promise<StoredTask> {
  const task = await tx.tasks.get(runId, taskKey);
  if (task === null) throw notFound(runId);
  return task;
}

/**
 * The rule of the store for the data of a record of a task (spec.md §8.1): a value of JSON has no text with U+0000 or a
 * lone surrogate. PostgreSQL refuses such a value with an error of its own, and the record would stay as it is. The
 * store refuses it here with `invalid`, before the statement.
 */
function refuseUnstorable(value: Readonly<Record<string, unknown>>, what: string): void {
  const location = unstorableTextPath(value);
  if (location === null) return;
  throw new PersistenceError('invalid', `${what} has a text with U+0000 or a lone surrogate, at "${location}". A store cannot keep it as it is.`);
}
