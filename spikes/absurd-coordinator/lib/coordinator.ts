import { CancelledTask, FailedTask, TimeoutError } from "absurd-sdk";
import type { Absurd, TaskContext } from "absurd-sdk";
import type pg from "pg";
import type { HoldControl } from "./crash";
import { COORDINATOR_MAX_ATTEMPTS, COORDINATOR_TASK, wakeEventName } from "./settings";
import { coordinatorKey, spawnWorkers, type Protocol, type RunRow } from "./store";

/** How the current coordinator invocation started. */
export type WakeReason = "start" | "resume" | "signal" | "timeout" | "timer";

export interface CoordinatorParams {
  runId: string;
  segment: number;
}

/** The result that Absurd stores when the coordinator task completes. */
export interface CoordinatorResult {
  kind: "stale" | "terminal" | "handover" | "zombie";
  status?: "completed" | "deadline";
  segment: number;
  reason?: string;
}

export interface LoadMetrics {
  /** Checkpoint rows that the last claim of the task loaded. */
  lastLoad(taskId: string): number;
  /** Checkpoint loads and rows of all claims of this node. */
  totals: { loads: number; rows: number };
}

export interface CoordinatorDeps {
  pool: pg.Pool;
  /** A client of the coordinator queue. The handover uses `bindToConnection` on it. */
  absurd: Absurd;
  metrics: LoadMetrics;
}

type RoundOutcome =
  | { kind: "stale"; reason: string }
  | { kind: "blocked" }
  | { kind: "terminal"; status: "completed" | "deadline"; round: number; applied: number }
  | { kind: "handover"; round: number; generation: number; applied: number }
  | { kind: "continue"; round: number; generation: number; applied: number; remainingSeconds: number };

interface RoundInput {
  runId: string;
  segment: number;
  epoch: number;
  taskId: string;
  protocol: Protocol;
  wakeReason: WakeReason;
}

/** Error code of PostgreSQL when `lock_timeout` stops a statement. */
const LOCK_TIMEOUT = "55P03";

/**
 * 0.5.1 has no public run identity on `TaskContext`. The private `task` field holds the
 * attempt number, which the spike only records for the measurements.
 */
function attemptOf(ctx: TaskContext): number | null {
  const task = (ctx as unknown as { task?: { attempt?: unknown } }).task;
  return typeof task?.attempt === "number" ? task.attempt : null;
}

function isLockTimeout(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === LOCK_TIMEOUT;
}

/**
 * Takes a new epoch for this invocation and renews its Absurd lease in one transaction.
 *
 * The update locks the run row before the heartbeat. The heartbeat fails when Absurd already failed
 * the run of this invocation, so the epoch change rolls back. A stopped invocation cannot commit an
 * epoch after another worker claimed the task.
 *
 * A share of the row by a completion, or a lock by an earlier invocation, stops the update with the
 * short lock timeout. The loop then renews the lease and tries again.
 */
export async function takeEpoch(
  pool: pg.Pool,
  ctx: TaskContext,
  params: CoordinatorParams,
  hold: HoldControl,
): Promise<{ run: RunRow; pastDeadline: boolean } | null> {
  for (let pass = 0; ; pass++) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`set local lock_timeout = '250ms'`);
      const rows = (
        await client.query<RunRow & { past_deadline: boolean }>(
          `update spike_runs
              set epoch = epoch + 1, entries = entries + 1, segment_entries = segment_entries + 1
            where run_id = $1 and segment = $2
            returning *, clock_timestamp() >= spike_runs.deadline_at as past_deadline`,
          [params.runId, params.segment],
        )
      ).rows;
      await hold.maybeHold("epoch.before-heartbeat");
      await ctx.heartbeat();
      await client.query("commit");
      const row = rows[0];
      return row ? { run: row, pastDeadline: row.past_deadline } : null;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      if (!isLockTimeout(error)) throw error;
    } finally {
      client.release();
    }
    if (pass > 400) throw new Error(`the run row of ${params.runId} stayed locked`);
    await ctx.heartbeat();
    await Bun.sleep(100);
  }
}

async function insertRound(
  client: pg.Client,
  run: RunRow,
  input: RoundInput,
  fields: { cursorAfter: string; applied: number; genAfter: number; outcome: string },
): Promise<void> {
  await client.query(
    `insert into spike_rounds
       (run_id, round, segment, epoch, gen_before, gen_after, cursor_before, cursor_after, applied, outcome, wake_reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      run.run_id,
      run.round,
      run.segment,
      input.epoch,
      run.wake_gen,
      fields.genAfter,
      run.cursor,
      fields.cursorAfter,
      fields.applied,
      fields.outcome,
      input.wakeReason,
    ],
  );
}

/**
 * Runs one coordinator round in one transaction.
 *
 * With the locked protocol, the transaction locks the run row before it reads. It then applies
 * the results after the cursor, records the effect of each one, and publishes the next wake
 * generation. A completion that signals the new generation commits after this transaction, so
 * the next round reads its result.
 */
async function reconcileRound(deps: CoordinatorDeps, input: RoundInput, hold: HoldControl): Promise<RoundOutcome> {
  const client = await deps.pool.connect();
  try {
    await client.query("begin");
    await client.query(`set local lock_timeout = '250ms'`);
    const run = (
      await client.query<RunRow>(
        `select * from spike_runs where run_id = $1${input.protocol === "locked" ? " for update" : ""}`,
        [input.runId],
      )
    ).rows[0];
    if (!run) throw new Error(`run ${input.runId} does not exist`);
    if (run.epoch !== input.epoch || run.segment !== input.segment) {
      await client.query("rollback");
      return { kind: "stale", reason: `epoch ${run.epoch}/${input.epoch}, segment ${run.segment}/${input.segment}` };
    }
    if (run.status !== "active") {
      await client.query("rollback");
      return { kind: "terminal", status: run.status, round: run.round, applied: 0 };
    }

    // Admit the worker tasks once. The task spawn and the flag share this transaction.
    if (!run.workers_spawned) {
      await spawnWorkers(deps.absurd, client, run);
      await client.query(`update spike_runs set workers_spawned = true where run_id = $1`, [run.run_id]);
    }

    // Apply the results after the cursor. The effect table has no unique constraint:
    // the cursor and this transaction give the exactly-once behavior.
    const applied = (
      await client.query<{ count: number; max_seq: string | null }>(
        `with inserted as (
           insert into spike_applied (run_id, result_seq)
           select $1, seq from spike_results where run_id = $1 and seq > $2 order by seq
           on conflict do nothing
           returning result_seq
         ), effects as (
           insert into spike_effects (run_id, kind, result_seq, value, epoch)
           select $1, 'apply', i.result_seq, r.value, $3
             from inserted i join spike_results r on r.run_id = $1 and r.seq = i.result_seq
         )
         select (select count(*)::int from inserted) as count, (select max(result_seq)::text from inserted) as max_seq`,
        [run.run_id, run.cursor, input.epoch],
      )
    ).rows[0];
    const appliedCount = applied.count;
    const cursorAfter = applied.max_seq ?? run.cursor;
    const appliedTotal = run.applied_count + appliedCount;
    const round = run.round;

    // The lost wake-up window of the unlocked protocol is between this read and the publish.
    await hold.maybeHold("round.before-publish");

    const clock = (
      await client.query<{ past: boolean; remaining: string }>(
        `select clock_timestamp() >= r.deadline_at as past,
                extract(epoch from (r.deadline_at - clock_timestamp()))::text as remaining
           from spike_runs r where r.run_id = $1`,
        [run.run_id],
      )
    ).rows[0];

    if (appliedTotal >= run.expected || clock.past) {
      const status = appliedTotal >= run.expected ? "completed" : "deadline";
      await client.query(
        `update spike_runs
            set status = $2, cursor = $3, applied_count = $4,
                terminal_result = $5::jsonb, terminal_at = clock_timestamp()
          where run_id = $1`,
        [
          run.run_id,
          status,
          cursorAfter,
          appliedTotal,
          JSON.stringify({ status, applied: appliedTotal, expected: run.expected }),
        ],
      );
      await insertRound(client, run, input, {
        cursorAfter,
        applied: appliedCount,
        genAfter: run.wake_gen,
        outcome: status,
      });
      await client.query(`insert into spike_effects (run_id, kind, epoch) values ($1, 'terminal', $2)`, [
        run.run_id,
        input.epoch,
      ]);
      await hold.maybeHold("finalize.before-commit");
      await client.query("commit");
      await hold.maybeHold("finalize.after-commit");
      return { kind: "terminal", status, round, applied: appliedCount };
    }

    const generation = run.wake_gen + 1;
    // The continuation checkpoint: a task waits `handover_every` times, then a new task continues.
    const handover = run.handover_every > 0 && run.wakes_in_segment + 1 > run.handover_every;
    let toTaskId = "";
    if (handover) {
      // The continuation checkpoint: the next segment task and the segment change commit together.
      const next = run.segment + 1;
      toTaskId = (
        await deps.absurd.bindToConnection(client).spawn(COORDINATOR_TASK, { runId: run.run_id, segment: next }, {
          idempotencyKey: coordinatorKey(run.run_id, next),
          maxAttempts: COORDINATOR_MAX_ATTEMPTS,
        })
      ).taskID;
      await client.query(
        `insert into spike_continuations (run_id, segment, from_task_id, to_task_id, cursor, gen)
         values ($1, $2, $3, $4, $5, $6)`,
        [run.run_id, next, input.taskId, toTaskId, cursorAfter, generation],
      );
      await client.query(`insert into spike_tasks (run_id, kind, task_id) values ($1, 'coordinator', $2)`, [
        run.run_id,
        toTaskId,
      ]);
      await client.query(
        `update spike_runs
            set cursor = $2, applied_count = $3, wake_gen = $4, round = round + 1,
                segment = $5, wakes_in_segment = 0, segment_entries = 0
          where run_id = $1`,
        [run.run_id, cursorAfter, appliedTotal, generation, next],
      );
    } else {
      await client.query(
        `update spike_runs
            set cursor = $2, applied_count = $3, wake_gen = $4, round = round + 1,
                wakes_in_segment = wakes_in_segment + 1
          where run_id = $1`,
        [run.run_id, cursorAfter, appliedTotal, generation],
      );
    }
    await insertRound(client, run, input, {
      cursorAfter,
      applied: appliedCount,
      genAfter: generation,
      outcome: handover ? "handover" : "continue",
    });
    if (handover) await hold.maybeHold("handover.before-commit");
    if (appliedCount > 0) await hold.maybeHold("apply.before-commit");
    await client.query("commit");
    if (appliedCount > 0) await hold.maybeHold("apply.after-commit");
    if (handover) {
      await hold.maybeHold("handover.after-commit");
      return { kind: "handover", round, generation, applied: appliedCount };
    }
    return { kind: "continue", round, generation, applied: appliedCount, remainingSeconds: Number(clock.remaining) };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    if (isLockTimeout(error)) return { kind: "blocked" };
    throw error;
  } finally {
    client.release();
  }
}

/** Runs a round. When an earlier invocation still holds the run row, the round waits. */
async function runRound(deps: CoordinatorDeps, ctx: TaskContext, input: RoundInput, hold: HoldControl): Promise<RoundOutcome> {
  for (let pass = 0; ; pass++) {
    const outcome = await reconcileRound(deps, input, hold);
    if (outcome.kind !== "blocked") return outcome;
    if (pass > 400) throw new Error(`the run row of ${input.runId} stayed locked`);
    await ctx.heartbeat();
    await Bun.sleep(100);
  }
}

interface Entry {
  taken: RunRow;
  invocationId: string;
  wakeReason: WakeReason;
}

async function enter(
  deps: CoordinatorDeps,
  ctx: TaskContext,
  params: CoordinatorParams,
  hold: HoldControl,
): Promise<Entry | CoordinatorResult> {
  const invokedAt = Date.now();
  let taken: Awaited<ReturnType<typeof takeEpoch>>;
  try {
    taken = await takeEpoch(deps.pool, ctx, params, hold);
  } catch (error) {
    // The heartbeat failed, so Absurd already failed or cancelled the run of this invocation.
    if (error instanceof FailedTask || error instanceof CancelledTask) return { kind: "zombie", segment: params.segment };
    throw error;
  }
  if (!taken) return { kind: "stale", segment: params.segment, reason: "segment" };
  const run = taken.run;
  const invocationId = (
    await deps.pool.query<{ id: string }>(
      `insert into spike_invocations
         (run_id, task_id, segment, epoch, entries, attempt, checkpoints_loaded, entry_ms, result, pid)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'entered', $9)
       returning id::text as id`,
      [
        run.run_id,
        ctx.taskID,
        run.segment,
        run.epoch,
        run.entries,
        attemptOf(ctx),
        deps.metrics.lastLoad(ctx.taskID),
        Date.now() - invokedAt,
        process.pid,
      ],
    )
  ).rows[0].id;
  await hold.maybeHold("replay", { active: Number(run.entries) >= 2 });
  return { taken: run, invocationId, wakeReason: wakeReasonAtEntry(ctx, run, taken.pastDeadline) };
}

/**
 * Tells why Absurd started this invocation. 0.5.1 has no public reason for a re-invocation.
 * The private claim fields tell a signal from a timeout. A timer wake is never before the deadline.
 */
function wakeReasonAtEntry(ctx: TaskContext, run: RunRow, pastDeadline: boolean): WakeReason {
  if (Number(run.segment_entries) === 1) return "start";
  const claim = (ctx as unknown as { task?: { wake_event?: string | null; event_payload?: unknown } }).task;
  if (claim?.wake_event) return "timeout";
  if (claim && claim.event_payload !== null && claim.event_payload !== undefined && !pastDeadline) return "signal";
  return pastDeadline ? "timer" : "resume";
}

async function markInvocation(pool: pg.Pool, invocationId: string, result: string): Promise<void> {
  await pool.query(`update spike_invocations set result = $2 where id = $1`, [invocationId, result]);
}

async function recordResult(pool: pg.Pool, invocationId: string, result: CoordinatorResult): Promise<void> {
  await markInvocation(pool, invocationId, `${result.kind}${result.reason ? `: ${result.reason}` : ""}`);
}

/**
 * Waits for the next completion or the deadline.
 *
 * `awaitEvent` floors the timeout to whole seconds. The last second uses `sleepUntil`, so the
 * deadline holds with millisecond precision. A unique step name keeps each wait its own checkpoint.
 */
async function waitForWake(
  ctx: TaskContext,
  runId: string,
  outcome: { generation: number; remainingSeconds: number },
  waitKey: string,
): Promise<WakeReason> {
  if (outcome.remainingSeconds >= 1) {
    try {
      await ctx.awaitEvent(wakeEventName(runId, outcome.generation), {
        timeout: Math.floor(outcome.remainingSeconds),
      });
      return "signal";
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error;
      return "timeout";
    }
  }
  await ctx.sleepUntil(`deadline-wait:${waitKey}`, new Date(Date.now() + outcome.remainingSeconds * 1000 + 5));
  return "timer";
}

/**
 * Creates the coordinator task handler.
 *
 * Each invocation takes a new epoch, and each round writes only when the run row still has that
 * epoch. An invocation that lost its claim cannot take an epoch, and its open round stops with the
 * epoch check. So it writes nothing after a new invocation took over.
 */
export function createCoordinator(deps: CoordinatorDeps, hold: HoldControl) {
  return async (params: CoordinatorParams, ctx: TaskContext): Promise<CoordinatorResult> => {
    const entry = await enter(deps, ctx, params, hold);
    if (!("taken" in entry)) return entry;
    const { taken, invocationId } = entry;
    const input: Omit<RoundInput, "wakeReason"> = {
      runId: taken.run_id,
      segment: taken.segment,
      epoch: taken.epoch,
      taskId: ctx.taskID,
      protocol: taken.protocol,
    };
    let { wakeReason } = entry;
    let waits = 0;
    for (;;) {
      const outcome = await runRound(deps, ctx, { ...input, wakeReason }, hold);
      switch (outcome.kind) {
        case "stale":
          await recordResult(deps.pool, invocationId, { kind: "stale", segment: taken.segment, reason: outcome.reason });
          return { kind: "stale", segment: taken.segment, reason: outcome.reason };
        case "terminal": {
          const result: CoordinatorResult = { kind: "terminal", status: outcome.status, segment: taken.segment };
          await recordResult(deps.pool, invocationId, result);
          return result;
        }
        case "handover":
          await recordResult(deps.pool, invocationId, { kind: "handover", segment: taken.segment });
          return { kind: "handover", segment: taken.segment };
        case "continue":
          await markInvocation(deps.pool, invocationId, "waiting");
          wakeReason = await waitForWake(ctx, taken.run_id, outcome, `${taken.entries}:${waits++}`);
      }
    }
  };
}

/**
 * Creates the baseline handler of unbounded loop replay.
 *
 * Each round and each wait is a step with a new checkpoint name. On each wake, Absurd loads all
 * checkpoints of the task and the handler walks through all earlier rounds before it reaches
 * the current one.
 */
export function createLoopCoordinator(deps: CoordinatorDeps, hold: HoldControl) {
  return async (params: CoordinatorParams, ctx: TaskContext): Promise<CoordinatorResult> => {
    const entry = await enter(deps, ctx, params, hold);
    if (!("taken" in entry)) return entry;
    const { taken, invocationId } = entry;
    const base: Omit<RoundInput, "wakeReason"> = {
      runId: taken.run_id,
      segment: taken.segment,
      epoch: taken.epoch,
      taskId: ctx.taskID,
      protocol: taken.protocol,
    };
    let { wakeReason } = entry;
    for (let round = 0; ; round++) {
      const outcome = await ctx.step("round", async () => {
        const current = await runRound(deps, ctx, { ...base, wakeReason }, hold);
        return current;
      });
      switch (outcome.kind) {
        case "stale":
          await recordResult(deps.pool, invocationId, { kind: "stale", segment: taken.segment, reason: outcome.reason });
          return { kind: "stale", segment: taken.segment, reason: outcome.reason };
        case "terminal": {
          const result: CoordinatorResult = { kind: "terminal", status: outcome.status, segment: taken.segment };
          await recordResult(deps.pool, invocationId, result);
          return result;
        }
        case "continue": {
          await markInvocation(deps.pool, invocationId, "waiting");
          const event = wakeEventName(taken.run_id, outcome.generation);
          // The wait is a step also when it times out: a timed-out `awaitEvent` writes no
          // checkpoint, so a replay would wait again on the old event.
          const woke = await ctx.step("wait", async (): Promise<WakeReason> => {
            if (outcome.remainingSeconds < 1) return "timer";
            try {
              await ctx.awaitEvent(event, { timeout: Math.floor(outcome.remainingSeconds) });
              return "signal";
            } catch (error) {
              if (!(error instanceof TimeoutError)) throw error;
              return "timeout";
            }
          });
          if (woke === "timer") {
            await ctx.sleepUntil(`deadline-wait:${taken.entries}:${round}`, new Date(Date.now() + outcome.remainingSeconds * 1000 + 5));
          }
          wakeReason = woke;
        }
      }
    }
  };
}
