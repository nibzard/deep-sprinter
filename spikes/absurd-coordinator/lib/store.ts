import type { Absurd } from "absurd-sdk";
import pg from "pg";
import {
  COORDINATOR_MAX_ATTEMPTS,
  COORDINATOR_TASK,
  COORDINATOR_LOOP_TASK,
  WORKER_MAX_ATTEMPTS,
  WORKER_TASK,
  queueNames,
  wakeEventName,
} from "./settings";

/** `bounded` continues in a new task after a fixed number of waits. `single` uses one task. `loop` is the baseline. */
export type Style = "bounded" | "single" | "loop";

/** `locked` serializes a completion with the coordinator round. `unlocked` is the negative control. */
export type Protocol = "locked" | "unlocked";

export interface RunRow {
  run_id: string;
  style: Style;
  protocol: Protocol;
  expected: number;
  handover_every: number;
  worker_delays_ms: number[];
  deadline_at: Date;
  created_at: Date;
  status: "active" | "completed" | "deadline";
  cursor: string;
  applied_count: number;
  wake_gen: number;
  round: number;
  segment: number;
  wakes_in_segment: number;
  segment_entries: number;
  entries: number;
  epoch: number;
  workers_spawned: boolean;
  terminal_result: unknown;
  terminal_at: Date | null;
}

export interface SeedInput {
  runId: string;
  style: Style;
  protocol: Protocol;
  /** Number of results that complete the run. */
  expected: number;
  /** Waits per coordinator task before a continuation starts a new task. Zero starts no continuation. */
  handoverEvery: number;
  deadlineMs: number;
  /** Delay of each worker in milliseconds. A shorter list repeats its last value. */
  workerDelaysMs: number[];
  /** False when the test commits the results itself, so the coordinator starts no worker tasks. */
  spawnWorkers?: boolean;
}

/**
 * Application tables of the spike.
 *
 * `spike_runs` keeps the reconciliation cursor and the wake generation. `spike_applied` and
 * `spike_effects` record the application of a result. `spike_rounds` records each coordinator
 * round. The other tables serve the measurements and the stop control.
 */
export const APP_SCHEMA = `
create table if not exists spike_runs (
  run_id text primary key,
  style text not null,
  protocol text not null,
  expected integer not null,
  handover_every integer not null,
  worker_delays_ms integer[] not null default '{}',
  deadline_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  status text not null default 'active' check (status in ('active', 'completed', 'deadline')),
  cursor bigint not null default 0,
  applied_count integer not null default 0,
  wake_gen integer not null default 0,
  round integer not null default 0,
  segment integer not null default 0,
  wakes_in_segment integer not null default 0,
  segment_entries integer not null default 0,
  entries integer not null default 0,
  epoch integer not null default 0,
  workers_spawned boolean not null default true,
  terminal_result jsonb,
  terminal_at timestamptz
);

create table if not exists spike_results (
  seq bigserial primary key,
  run_id text not null,
  result_id text not null,
  worker_index integer not null,
  value integer not null,
  signalled_gen integer,
  committed_at timestamptz not null default clock_timestamp(),
  unique (run_id, result_id)
);

create table if not exists spike_applied (
  run_id text not null,
  result_seq bigint not null,
  primary key (run_id, result_seq)
);

create table if not exists spike_effects (
  effect_id bigserial primary key,
  run_id text not null,
  kind text not null,
  result_seq bigint,
  value integer,
  epoch integer not null,
  at timestamptz not null default clock_timestamp()
);

create table if not exists spike_rounds (
  run_id text not null,
  round integer not null,
  segment integer not null,
  epoch integer not null,
  gen_before integer not null,
  gen_after integer not null,
  cursor_before bigint not null,
  cursor_after bigint not null,
  applied integer not null,
  outcome text not null,
  wake_reason text not null,
  at timestamptz not null default clock_timestamp(),
  primary key (run_id, round)
);

create table if not exists spike_continuations (
  run_id text not null,
  segment integer not null,
  from_task_id uuid not null,
  to_task_id uuid not null,
  cursor bigint not null,
  gen integer not null,
  at timestamptz not null default clock_timestamp(),
  primary key (run_id, segment)
);

create table if not exists spike_invocations (
  id bigserial primary key,
  run_id text not null,
  task_id uuid not null,
  segment integer not null,
  epoch integer not null,
  entries integer not null,
  attempt integer,
  checkpoints_loaded integer not null,
  entry_ms integer not null,
  result text,
  pid integer not null,
  at timestamptz not null default clock_timestamp()
);

create table if not exists spike_tasks (
  run_id text not null,
  kind text not null,
  task_id uuid not null,
  primary key (run_id, task_id)
);

create table if not exists spike_hold_hits (
  run_id text not null,
  point text not null,
  pid integer not null,
  hits integer not null,
  primary key (run_id, point, pid)
);

create table if not exists spike_crash_marks (
  mark_id text primary key,
  run_id text not null,
  point text not null,
  nth integer not null,
  pid integer not null,
  at timestamptz not null default clock_timestamp()
);

create table if not exists spike_gates (
  gate_id text primary key,
  released boolean not null default false
);
`;

export async function installAppSchema(pool: pg.Pool): Promise<void> {
  await pool.query(APP_SCHEMA);
}

export interface SeededRun {
  coordinatorTaskId: string;
  createdAt: Date;
  deadlineAt: Date;
}

/**
 * Writes the run row and spawns its first coordinator task in one transaction.
 *
 * The idempotency key of the task derives from the run ID and the segment number.
 */
export async function seedRun(pool: pg.Pool, absurd: Absurd, input: SeedInput): Promise<SeededRun> {
  const queues = queueNames(input.runId);
  for (const queue of [queues.coordinator, queues.work]) {
    await absurd.createQueue(queue);
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const run = (
      await client.query<{ created_at: Date; deadline_at: Date }>(
        `insert into spike_runs (run_id, style, protocol, expected, handover_every, worker_delays_ms, deadline_at, workers_spawned)
         values ($1, $2, $3, $4, $5, $6, clock_timestamp() + make_interval(secs => $7), $8)
         returning created_at, deadline_at`,
        [
          input.runId,
          input.style,
          input.protocol,
          input.expected,
          input.handoverEvery,
          input.workerDelaysMs,
          input.deadlineMs / 1000,
          // The coordinator admits the worker tasks in its first round. A run without workers has nothing to admit.
          input.spawnWorkers === false,
        ],
      )
    ).rows[0];
    const taskName = input.style === "loop" ? COORDINATOR_LOOP_TASK : COORDINATOR_TASK;
    const task = await absurd.bindToConnection(client).spawn(taskName, { runId: input.runId, segment: 0 }, {
      queue: queues.coordinator,
      idempotencyKey: coordinatorKey(input.runId, 0),
      maxAttempts: COORDINATOR_MAX_ATTEMPTS,
    });
    await client.query(`insert into spike_tasks (run_id, kind, task_id) values ($1, 'coordinator', $2)`, [
      input.runId,
      task.taskID,
    ]);
    await client.query("commit");
    return { coordinatorTaskId: task.taskID, createdAt: run.created_at, deadlineAt: run.deadline_at };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function coordinatorKey(runId: string, segment: number): string {
  return `coord:${runId}:${segment}`;
}

/**
 * Commits one worker result and signals the coordinator in the same transaction.
 *
 * With the locked protocol, the transaction holds a share lock on the run row before it
 * allocates the sequence number and reads the wake generation. The coordinator round holds the
 * exclusive lock before it reads the results and publishes the next generation. So a completion
 * either commits before the read, or it reads the generation that the round publishes.
 *
 * With the unlocked protocol, a completion can commit between the read of the results and the
 * publish of the next generation. It then signals a generation that no coordinator waits for.
 */
export async function commitResult(
  pool: pg.Pool,
  input: { runId: string; resultId: string; workerIndex: number; value: number },
  protocol: Protocol,
): Promise<"committed" | "duplicate" | "late"> {
  const coordinatorQueue = queueNames(input.runId).coordinator;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const run = (
      await client.query<{ status: string; wake_gen: number }>(
        protocol === "locked"
          ? `select status, wake_gen from spike_runs where run_id = $1 for share`
          : `select status, wake_gen from spike_runs where run_id = $1`,
        [input.runId],
      )
    ).rows[0];
    if (!run) throw new Error(`run ${input.runId} does not exist`);
    const active = run.status === "active";
    const inserted = await client.query(
      `insert into spike_results (run_id, result_id, worker_index, value, signalled_gen)
       values ($1, $2, $3, $4, $5)
       on conflict (run_id, result_id) do nothing`,
      [input.runId, input.resultId, input.workerIndex, input.value, active ? run.wake_gen : null],
    );
    if (inserted.rowCount === 0) {
      await client.query("commit");
      return "duplicate";
    }
    if (active) {
      await client.query(`select absurd.emit_event($1, $2, $3::jsonb)`, [
        coordinatorQueue,
        wakeEventName(input.runId, run.wake_gen),
        JSON.stringify({ generation: run.wake_gen }),
      ]);
    }
    await client.query("commit");
    return active ? "committed" : "late";
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export interface WorkerParams {
  runId: string;
  index: number;
  delayMs: number;
  value: number;
}

/**
 * Spawns the worker tasks of a run on the connection of an open coordinator transaction.
 * The stable key derives from the run ID and the worker index.
 */
export async function spawnWorkers(absurd: Absurd, client: pg.Client, run: RunRow): Promise<void> {
  const bound = absurd.bindToConnection(client);
  const last = run.worker_delays_ms.at(-1) ?? 0;
  for (let index = 0; index < run.expected; index++) {
    const params: WorkerParams = {
      runId: run.run_id,
      index,
      delayMs: run.worker_delays_ms[index] ?? last,
      value: index + 1,
    };
    const task = await bound.spawn(WORKER_TASK, params, {
      queue: queueNames(run.run_id).work,
      idempotencyKey: `work:${run.run_id}:${index}`,
      maxAttempts: WORKER_MAX_ATTEMPTS,
    });
    await client.query(`insert into spike_tasks (run_id, kind, task_id) values ($1, 'worker', $2)`, [run.run_id, task.taskID]);
  }
}
