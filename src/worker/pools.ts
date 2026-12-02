import { Absurd, type SpawnResult, type TaskContext, type TaskHandler, type TaskResultSnapshot } from 'absurd-sdk';
import type pg from 'pg';
import { WORKER_TASK_TYPES, type WorkerTaskType } from './keys';
import { absurdLog, type WorkerLog, type WorkerSettings } from './settings';

/** The options of one spawn: the key makes the spawn idempotent, and `maxAttempts` bounds the attempts of the task. */
export interface SpawnOptions {
  idempotencyKey: string;
  maxAttempts: number;
}

/** A process that puts a task in the queue of its type: `WorkerPools`, or `TaskQueue` for the one queue that it has. */
export interface TaskSpawner {
  spawn(taskType: WorkerTaskType, params: TaskParameters, options: SpawnOptions): Promise<SpawnResult>;
}

/** The parameters of each Absurd task. Version 0.5.1 has no public run identifier or wake reason on `TaskContext`. */
export interface TaskParameters {
  runId: string;
  taskKey: string;
  /** The number of the attempt for a job, and the number of the segment for the coordinator. */
  attempt: number;
}

export type TaskHandlerOf = (params: TaskParameters, ctx: TaskContext) => Promise<unknown>;

/**
 * The key of the advisory lock of the creation of the queues: the eight bytes of `absurd-q` as one integer. Each
 * process that starts takes the same lock.
 */
const QUEUE_LOCK = '7017298117664189809';

/**
 * The shared pools of the workers (spec.md §7.1): one queue for each task type, with the name of the type, and one
 * `Absurd` client for each queue. Each queue has one task name, the name of its type.
 *
 * Each process has a client for each queue, so that it can put a task in each queue. A process starts a worker only
 * for the queues that it serves, and it registers the handlers of those queues before it claims a task.
 *
 * The clients share one connection pool. A process makes a queue only when the database has no queue with that name.
 *
 * A queue can get a pool of its own. The heartbeat of a handler is a statement of its client. A handler that holds a
 * connection of the shared pool in a transaction, and that sends its heartbeat in that transaction, waits for a second
 * connection of the shared pool. The writers of the run of that handler can hold each other connection of the shared
 * pool while they wait for the lock that the transaction keeps, and the two waits then have no end. The queue of the
 * coordinator gets a pool of its own, so its heartbeat never waits for a connection of the shared pool.
 */
export class WorkerPools {
  private constructor(
    readonly pool: pg.Pool,
    private readonly ownPools: ReadonlyMap<WorkerTaskType, pg.Pool>,
    private readonly clients: ReadonlyMap<WorkerTaskType, Absurd>,
    private readonly workers: readonly { close(): Promise<void> }[],
  ) {}

  static async open(options: {
    pool: pg.Pool;
    /**
     * The queues whose client gets a pool of its own. The statements of that client go to that pool: the polls, the
     * claims, the heartbeats and the outcomes of its tasks. The caller ends each pool. A queue that is not named uses
     * `pool`.
     */
    ownPools?: Readonly<Partial<Record<WorkerTaskType, pg.Pool>>>;
    /** The queues that the process serves with a worker. */
    queues: readonly WorkerTaskType[];
    settings: WorkerSettings;
    log: WorkerLog;
    /** The name of the process in the `claimed_by` column of Absurd. */
    workerName: string;
    /** Gives the handler of one queue. */
    handler: (taskType: WorkerTaskType) => TaskHandlerOf;
  }): Promise<WorkerPools> {
    const { pool, queues, settings, log, workerName, handler } = options;
    const ownPools = new Map(Object.entries(options.ownPools ?? {}) as [WorkerTaskType, pg.Pool][]);
    const clients = new Map<WorkerTaskType, Absurd>();
    const workers: { close(): Promise<void> }[] = [];
    try {
      for (const taskType of WORKER_TASK_TYPES) {
        clients.set(taskType, new Absurd({ db: ownPools.get(taskType) ?? pool, queueName: taskType, defaultMaxAttempts: settings.jobMaxAttempts, log: absurdLog(log) }));
      }
      await makeQueues(pool, clients);
      for (const [taskType, client] of clients) {
        if (!queues.includes(taskType)) continue;
        // Each client has its own task registry, so the client of a queue registers only the task of that queue.
        client.registerTask({ name: taskType }, handler(taskType) as TaskHandler);
        workers.push(
          await client.startWorker({
            workerId: `${workerName}:${taskType}`,
            claimTimeout: settings.claimTimeoutSeconds,
            pollInterval: settings.pollIntervalSeconds,
            concurrency: settings.concurrency[taskType],
            fatalOnLeaseTimeout: settings.fatalOnLeaseTimeout,
            onError: (error) => log.error('The loop of a worker did not complete a poll.', { error: error.message }),
          }),
        );
      }
    } catch (error) {
      await WorkerPools.closeAll(workers, [...clients.values()]);
      throw error;
    }
    return new WorkerPools(pool, ownPools, clients, workers);
  }

  /** The pool of the client of one queue: the pool of its own, or the shared pool of the worker. */
  poolOf(taskType: WorkerTaskType): pg.Pool {
    return this.ownPools.get(taskType) ?? this.pool;
  }

  /** Puts the task in the queue of its type. The key makes the spawn idempotent: a second spawn gives the first task. */
  spawn(taskType: WorkerTaskType, params: TaskParameters, options: SpawnOptions): Promise<SpawnResult> {
    return spawnIn(this.client(taskType), taskType, params, options);
  }

  /** The state of the Absurd task, or `null` when the queue has no task with that identifier. */
  state(taskType: WorkerTaskType, absurdTaskId: string): Promise<TaskResultSnapshot | null> {
    return this.client(taskType).fetchTaskResult(absurdTaskId, { queue: taskType });
  }

  cancel(taskType: WorkerTaskType, absurdTaskId: string): Promise<void> {
    return this.client(taskType).cancelTask(absurdTaskId, taskType);
  }

  /** Stops the workers of this process. The caller closes each pool, the shared pool and the pools of its own. */
  async close(): Promise<void> {
    await WorkerPools.closeAll(this.workers, [...this.clients.values()]);
  }

  private client(taskType: WorkerTaskType): Absurd {
    const client = this.clients.get(taskType);
    if (client === undefined) throw new Error(`The worker has no client for the queue "${taskType}".`);
    return client;
  }

  private static async closeAll(workers: readonly { close(): Promise<void> }[], clients: readonly Absurd[]): Promise<void> {
    const stopped = await Promise.allSettled(workers.map((worker) => worker.close()));
    // The clients own no pool, so `close` stops a worker and keeps the connections of each pool.
    await Promise.allSettled(clients.map((client) => client.close()));
    const failure = stopped.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}

/**
 * The client of one queue for a process that puts tasks in that queue and serves no worker. The API has one for the
 * queue of the coordinator: the use case that makes a run puts the first task of its coordinator there (spec.md §4.1).
 *
 * The start makes the queue when the database has no queue with that name. It takes the lock of `makeQueues`, so a
 * worker that starts at the same time sees the queue, and the process never creates a queue that exists.
 */
export class TaskQueue implements TaskSpawner {
  private constructor(
    readonly taskType: WorkerTaskType,
    private readonly client: Absurd,
  ) {}

  static async open(options: { pool: pg.Pool; taskType: WorkerTaskType; settings: WorkerSettings; log: WorkerLog }): Promise<TaskQueue> {
    const { pool, taskType } = options;
    const client = new Absurd({ db: pool, queueName: taskType, defaultMaxAttempts: options.settings.jobMaxAttempts, log: absurdLog(options.log) });
    try {
      await makeQueues(pool, new Map([[taskType, client]]));
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
    return new TaskQueue(taskType, client);
  }

  /** Puts the task in the queue of this client. A task of another type has no queue here. */
  spawn(taskType: WorkerTaskType, params: TaskParameters, options: SpawnOptions): Promise<SpawnResult> {
    if (taskType !== this.taskType) throw new Error(`This process has the queue "${this.taskType}" only, and the task asks for "${taskType}".`);
    return spawnIn(this.client, taskType, params, options);
  }

  /** Closes the client. The caller ends the pool. */
  close(): Promise<void> {
    return this.client.close();
  }
}

/**
 * Makes each queue that the database does not have. The processes that start together take one advisory lock, so
 * one process makes a queue and each other process sees that queue.
 *
 * A process makes no queue that exists. The creation of a queue that exists takes a shared lock on each table of
 * the queue until its transaction ends. A transaction of a worker that the creation waits for can wait for one of
 * those locks in its turn: the database then reports a deadlock. A test run of the worker met that deadlock when
 * a process started while another process delivered the completion signal of a task.
 *
 * The lock holds one connection of the pool, and the creation takes a second connection.
 */
async function makeQueues(pool: pg.Pool, clients: ReadonlyMap<WorkerTaskType, Absurd>): Promise<void> {
  const connection = await pool.connect();
  try {
    await connection.query('select pg_advisory_lock($1::bigint)', [QUEUE_LOCK]);
    try {
      const existing = new Set((await connection.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name));
      for (const [taskType, client] of clients) {
        if (!existing.has(taskType)) await client.createQueue(taskType);
      }
    } finally {
      await connection.query('select pg_advisory_unlock($1::bigint)', [QUEUE_LOCK]);
    }
  } finally {
    connection.release();
  }
}

function spawnIn(client: Absurd, taskType: WorkerTaskType, params: TaskParameters, options: SpawnOptions): Promise<SpawnResult> {
  // The queue is named also for a client that serves the queue, because a process that does not serve it has the
  // name of the task in no registry.
  return client.spawn(taskType, params, {
    queue: taskType,
    idempotencyKey: options.idempotencyKey,
    maxAttempts: options.maxAttempts,
  });
}
