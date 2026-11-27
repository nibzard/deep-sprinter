import { Absurd } from "absurd-sdk";
import pg from "pg";
import { createHoldControl, type HoldSpec } from "./crash";
import { createCoordinator, createLoopCoordinator, type CoordinatorResult, type LoadMetrics } from "./coordinator";
import {
  CLAIM_TIMEOUT_SECONDS,
  COORDINATOR_LOOP_TASK,
  COORDINATOR_TASK,
  POLL_INTERVAL_SECONDS,
  WORKER_TASK,
  queueNames,
} from "./settings";
import type { Protocol } from "./store";
import { createWorkerHandler } from "./worker";

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);

/** The run is terminal, all results are in, and no task of the run runs in Absurd. */
export const EXIT_TERMINAL = 0;
/** `stop()` stopped the node before the run was terminal. */
export const EXIT_STOPPED = 2;
/** The run was not terminal before the lifetime of the node ended. */
export const EXIT_LIFETIME = 3;

export interface NodeOptions {
  databaseUrl: string;
  runId: string;
  workerId: string;
  hold?: HoldSpec | null;
  claimTimeoutSeconds?: number;
  pollIntervalSeconds?: number;
  /** The node stops with exit code 3 when the run is not terminal after this time. */
  maxLifetimeMs?: number;
}

export interface NodeHandle {
  metrics: LoadMetrics;
  /** Stops the workers and closes the pool. A second call has no effect. */
  stop(): Promise<void>;
  /** The exit code of the node. */
  exited: Promise<number>;
}

type Query = (text: string | { text: string }, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;

/**
 * Wraps the pool for the Absurd clients and counts the checkpoint rows that each claim loads.
 * Absurd calls `absurd.get_task_checkpoint_states(queue, task_id, run_id)` before each handler start.
 */
export function createCountingQuery(pool: pg.Pool): { query: Query; metrics: LoadMetrics } {
  const lastRows = new Map<string, number>();
  const totals = { loads: 0, rows: 0 };
  const query: Query = async (text, values) => {
    const sql = typeof text === "string" ? text : text.text;
    const result = await (pool.query as unknown as Query)(sql, values);
    if (sql.includes("absurd.get_task_checkpoint_states(")) {
      const taskId = String(values?.[1]);
      totals.loads += 1;
      totals.rows += result.rowCount ?? 0;
      lastRows.set(taskId, result.rowCount ?? 0);
    }
    return result;
  };
  return {
    query,
    metrics: {
      lastLoad: (taskId) => lastRows.get(taskId) ?? 0,
      totals,
    },
  };
}

/**
 * Starts one process node of the prototype: a worker for the coordinator queue of the run, a
 * worker for its worker queue, and a watch that stops the node when the run is terminal.
 *
 * `fatalOnLeaseTimeout` is off. Its default stops the whole process when one handler holds its
 * claim for twice the claim timeout, which a stop of the crash test would trigger.
 */
export async function startNode(options: NodeOptions): Promise<NodeHandle> {
  const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 8 });
  const tag = `[node ${options.workerId} pid ${process.pid}]`;
  pool.on("error", (error) => console.error(`${tag} pool error: ${String(error)}`));
  const { query, metrics } = createCountingQuery(pool);
  const log = {
    log: () => {},
    info: () => {},
    warn: (...parts: unknown[]) => console.error(`${tag} absurd: ${parts.map(String).join(" ")}`),
    error: (...parts: unknown[]) => console.error(`${tag} absurd: ${parts.map(String).join(" ")}`),
  };
  const claimTimeout = options.claimTimeoutSeconds ?? CLAIM_TIMEOUT_SECONDS;
  const pollInterval = options.pollIntervalSeconds ?? POLL_INTERVAL_SECONDS;
  const run = (await pool.query<{ protocol: Protocol }>(`select protocol from spike_runs where run_id = $1`, [options.runId])).rows[0];
  if (!run) throw new Error(`run ${options.runId} does not exist`);

  const queues = queueNames(options.runId);
  const coordinator = new Absurd({ db: { query } as unknown as pg.Pool, queueName: queues.coordinator, log });
  const workers = new Absurd({ db: { query } as unknown as pg.Pool, queueName: queues.work, log });
  const hold = createHoldControl(pool, options.runId, options.hold ?? null);
  const deps = { pool, absurd: coordinator, metrics };
  const onError = (error: unknown) => console.error(`${tag} worker error: ${error instanceof Error ? error.message : String(error)}`);
  coordinator.registerTask({ name: COORDINATOR_TASK }, createCoordinator(deps, hold));
  coordinator.registerTask({ name: COORDINATOR_LOOP_TASK }, createLoopCoordinator(deps, hold));
  workers.registerTask({ name: WORKER_TASK }, createWorkerHandler(pool, run.protocol));

  // One coordinator slot: a second slot would claim the retry of a stopped invocation in the same process.
  const workerOptions = { claimTimeout, pollInterval, concurrency: 1, fatalOnLeaseTimeout: false, onError };
  const coordinatorWorker = await coordinator.startWorker({ ...workerOptions, workerId: `${options.workerId}:coord` });
  const workWorker = await workers.startWorker({ ...workerOptions, workerId: `${options.workerId}:work`, concurrency: 8 });

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      await coordinatorWorker.close();
      await workWorker.close();
      await pool.end();
    })();
    return stopPromise;
  };

  /** True when Absurd still runs a task of this run, or must still fail a claim of a dead process. */
  const hasLiveTasks = async (): Promise<boolean> => {
    const tasks = (await pool.query<{ kind: string; task_id: string }>(`select kind, task_id from spike_tasks where run_id = $1`, [
      options.runId,
    ])).rows;
    const states = await Promise.all(
      tasks.map((task) => (task.kind === "worker" ? workers : coordinator).fetchTaskResult(task.task_id)),
    );
    return states.some((state) => state !== null && !TERMINAL_STATES.has(state.state));
  };

  const lifetime = Date.now() + (options.maxLifetimeMs ?? 120_000);
  const exited = (async (): Promise<number> => {
    let code = EXIT_LIFETIME;
    for (;;) {
      if (stopPromise) {
        code = EXIT_STOPPED;
        break;
      }
      const state = (
        await pool.query<{ status: string; expected: number; results: number }>(
          `select r.status, r.expected, (select count(*)::int from spike_results s where s.run_id = r.run_id) as results
             from spike_runs r where r.run_id = $1`,
          [options.runId],
        )
      ).rows[0];
      if (state && state.status !== "active" && state.results >= state.expected && !(await hasLiveTasks())) {
        code = EXIT_TERMINAL;
        break;
      }
      if (Date.now() > lifetime) {
        console.error(`${tag} stopped: the run is not terminal after ${options.maxLifetimeMs ?? 120_000} ms`);
        break;
      }
      await Bun.sleep(100);
    }
    await stop();
    return code;
  })();

  return { metrics, stop, exited };
}
