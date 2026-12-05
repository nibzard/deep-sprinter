import { Absurd } from "absurd-sdk";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import pg from "pg";
import { gateId, parseHold, type HoldSpec } from "./lib/crash";
import { invariantViolations } from "./lib/invariants";
import { EXIT_TERMINAL, startNode, type NodeHandle } from "./lib/node";
import { COORDINATOR_TASK, queueNames } from "./lib/settings";
import {
  commitResult,
  coordinatorKey,
  installAppSchema,
  seedRun,
  type Protocol,
  type RunRow,
  type SeedInput,
  type Style,
} from "./lib/store";
import { applyAbsurdSchema, createPrivateDatabase, READY_MS, STALL_MS, type PrivateDatabase } from "./testing/pg";
import { repairAfterALimit } from "./testing/repair";
import { registerProcessCleanup, resourcePrefix } from "./testing/resources";

const PROCESS = resolve(import.meta.dir, "lib/process.ts");
const SCHEMA = resolve(import.meta.dir, "schema/absurd-0.5.1.sql");
/** A test that waits for leases and timers. */
const SLOW = 90_000;

let database: PrivateDatabase;
let pool: pg.Pool;
let seeder: Absurd;
const nodes: NodeHandle[] = [];
const children: Child[] = [];
let childCount = 0;
let nodeCount = 0;

interface Child {
  runId: string;
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  output: () => string;
}

interface RoundRow {
  round: number;
  segment: number;
  epoch: number;
  gen_before: number;
  gen_after: number;
  cursor_before: string;
  cursor_after: string;
  applied: number;
  outcome: string;
  wake_reason: string;
}

interface ResultRow {
  seq: string;
  result_id: string;
  worker_index: number;
  value: number;
  signalled_gen: number | null;
  committed_at: Date;
}

interface TaskRow {
  task_id: string;
  state: string;
  attempts: number;
  idempotency_key: string;
  params: unknown;
  completed_payload: unknown;
}

/** Applies the schema of Absurd to `next`, then builds again the pool and the seeder from it. A hook of the repair calls it with a database on a new cluster. */
async function open(next: PrivateDatabase): Promise<void> {
  // The cluster of the database before stopped, so nobody waits for the end of its pool.
  void pool?.end().catch(() => undefined);
  database = next;
  await applyAbsurdSchema(database, SCHEMA);
  pool = repair.pool({ connectionString: database.url, max: 12 });
  await installAppSchema(pool);
  seeder = new Absurd({ db: pool });
}

const repair = repairAfterALimit({ current: () => database, rebuild: open, rebuildMs: 60_000 });

// Each statement which creates or drops a database has the time of a stall of the disk in the limit of a hook.
// The cause of a long duration is that stall, and not a defect of the coordinator. `testing/pg.test.ts` has
// the cause, and `testing/pg.ts` has the time.
// Two statements: `create database`, and the `drop database` of a database that an interrupted run left.
// The wait for the first connection of the server is `READY_MS`.
beforeAll(async () => {
  registerProcessCleanup(resourcePrefix());
  await open(await createPrivateDatabase());
}, READY_MS + 60_000 + 2 * STALL_MS);

// One statement: `drop database if exists` at `close`.
afterAll(async () => {
  for (const child of children) if (child.proc.exitCode === null) child.proc.kill(9);
  for (const node of nodes) await node.stop().catch(() => {});
  if (pool) await pool.end();
  if (database) await database.close();
}, 60_000 + STALL_MS);

/** Polls until `read` returns a value. */
async function until<T>(
  read: () => Promise<T | undefined | null | false>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${label}`);
    await Bun.sleep(15);
  }
}

function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms: ${label}`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function seed(partial: Partial<SeedInput> & { runId: string }): SeedInput {
  return {
    style: "bounded",
    protocol: "locked",
    expected: 3,
    handoverEvery: 0,
    deadlineMs: 30_000,
    workerDelaysMs: [0],
    spawnWorkers: false,
    ...partial,
  };
}

const runOf = async (runId: string): Promise<RunRow> =>
  (await pool.query<RunRow>(`select * from spike_runs where run_id = $1`, [runId])).rows[0];

const roundsOf = async (runId: string): Promise<RoundRow[]> =>
  (await pool.query<RoundRow>(`select * from spike_rounds where run_id = $1 order by round`, [runId])).rows;

const resultsOf = async (runId: string): Promise<ResultRow[]> =>
  (await pool.query<ResultRow>(`select * from spike_results where run_id = $1 order by seq`, [runId])).rows;

/** The Absurd tasks of the coordinator queue of a run. */
const coordinatorTasks = async (runId: string): Promise<TaskRow[]> =>
  (
    await pool.query<TaskRow>(
      `select task_id, state, attempts, idempotency_key, params, completed_payload from absurd."t_${queueNames(runId).coordinator}" order by idempotency_key`,
    )
  ).rows;

/** Runs a query that must return one row with one column `value`. `runId` is the first parameter. */
const scalar = async <T>(sql: string, runId: string, params: unknown[] = []): Promise<T> =>
  (await pool.query<{ value: T }>(sql, [runId, ...params])).rows[0].value;

const complete = (runId: string, index: number, protocol: Protocol = "locked") =>
  commitResult(pool, { runId, resultId: `result:${index}`, workerIndex: index, value: index + 1 }, protocol);

const waitRound = (runId: string, round: number) =>
  until(async () => (await roundsOf(runId)).find((row) => row.round === round), 15_000, `round ${round} of ${runId}`);

const waitApplied = (runId: string, count: number) =>
  until(async () => ((await runOf(runId)).applied_count >= count ? count : undefined), 15_000, `${count} applied results of ${runId}`);

const waitTerminal = (runId: string, timeoutMs = 20_000) =>
  until(async () => {
    const run = await runOf(runId);
    return run.status === "active" ? undefined : run;
  }, timeoutMs, `a terminal state of ${runId}`);

/**
 * Waits until the coordinator task of a run sleeps. A completion then wakes the task. Without the
 * wait, a completion can arrive before the coordinator starts its own wait. Absurd then resolves
 * the wait in the same invocation, and one invocation runs two rounds.
 */
const waitSleeping = (runId: string) =>
  until(
    async () =>
      pool
        .query<{ state: string }>(
          `select state from absurd."t_${queueNames(runId).coordinator}" where state in ('pending', 'running', 'sleeping')`,
        )
        .then((result) => (result.rows.length === 1 && result.rows[0].state === "sleeping" ? "sleeping" : undefined)),
    15_000,
    `the sleep of the coordinator of ${runId}`,
  );

/** Commits the results from `firstIndex` one at a time. Each result wakes the coordinator once. */
async function drive(runId: string, firstIndex: number, protocol: Protocol = "locked"): Promise<void> {
  const { expected } = await runOf(runId);
  for (let index = firstIndex; index < expected; index++) {
    await waitApplied(runId, index);
    expect(await complete(runId, index, protocol)).toBe("committed");
  }
}

/** Like `drive`, but each completion waits until the coordinator sleeps. So one invocation runs one round. */
async function driveSleeping(runId: string, firstIndex: number): Promise<void> {
  const { expected } = await runOf(runId);
  for (let index = firstIndex; index < expected; index++) {
    await waitApplied(runId, index);
    await waitSleeping(runId);
    expect(await complete(runId, index)).toBe("committed");
  }
}

async function expectClean(runId: string): Promise<void> {
  expect(await invariantViolations(pool, runId)).toEqual([]);
}

/** Prints the rows of a run with seconds from its creation. A failed test shows them in its log. */
async function dump(runId: string, label: string): Promise<void> {
  const seconds = (column: string) => `round(extract(epoch from (${column} - s.created_at))::numeric, 3) as t`;
  const query = (sql: string) => pool.query(sql, [runId]).then((result) => result.rows);
  const tables = [
    `select x.round, x.segment, x.epoch, x.gen_before, x.gen_after, x.cursor_after, x.applied, x.outcome, x.wake_reason, ${seconds("x.at")}
       from spike_rounds x, spike_runs s where x.run_id = $1 and s.run_id = $1 order by x.round`,
    `select x.seq, x.worker_index, x.signalled_gen, ${seconds("x.committed_at")}
       from spike_results x, spike_runs s where x.run_id = $1 and s.run_id = $1 order by x.seq`,
    `select x.effect_id, x.kind, x.result_seq, x.epoch, ${seconds("x.at")}
       from spike_effects x, spike_runs s where x.run_id = $1 and s.run_id = $1 order by x.effect_id`,
    `select x.id, x.segment, x.epoch, x.entries, x.attempt, x.checkpoints_loaded, x.result, x.pid, ${seconds("x.at")}
       from spike_invocations x, spike_runs s where x.run_id = $1 and s.run_id = $1 order by x.id`,
  ];
  console.error(`--- ${label}: ${runId} ---`);
  for (const sql of tables) console.table(await query(sql));
}

/** Runs one part of a test and prints the rows of the run when it fails. */
async function guarded<T>(runId: string, label: string, part: () => Promise<T>): Promise<T> {
  try {
    return await part();
  } catch (error) {
    await dump(runId, label);
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Counts the rows that a committed apply or a committed terminal round leaves. */
async function expectState(
  runId: string,
  expected: {
    applied: number;
    effects: number;
    terminal?: number;
    status?: RunRow["status"];
    generation?: number;
    segment?: number;
    rounds?: number;
  },
): Promise<void> {
  const run = await runOf(runId);
  const counts = (
    await pool.query<{ applied: number; effects: number; terminal: number }>(
      `select (select count(*)::int from spike_applied where run_id = $1) as applied,
              (select count(*)::int from spike_effects where run_id = $1 and kind = 'apply') as effects,
              (select count(*)::int from spike_effects where run_id = $1 and kind = 'terminal') as terminal`,
      [runId],
    )
  ).rows[0];
  expect(counts).toEqual({ applied: expected.applied, effects: expected.effects, terminal: expected.terminal ?? 0 });
  if (expected.status !== undefined) expect(run.status).toBe(expected.status);
  if (expected.generation !== undefined) expect(run.wake_gen).toBe(expected.generation);
  if (expected.segment !== undefined) expect(run.segment).toBe(expected.segment);
  if (expected.rounds !== undefined) expect((await roundsOf(runId)).length).toBe(expected.rounds);
}

async function startInProcess(runId: string, hold?: string): Promise<NodeHandle> {
  const node = await startNode({
    databaseUrl: database.url,
    runId,
    workerId: `${runId}-node-${++nodeCount}`,
    hold: parseHold(hold),
    maxLifetimeMs: 80_000,
  });
  nodes.push(node);
  return node;
}

/** Starts one coordinator process. It stops itself when the run is terminal. */
function startChild(runId: string, hold?: string): Child {
  const args = [
    process.execPath,
    "run",
    PROCESS,
    "--database",
    database.url,
    "--run",
    runId,
    "--worker-id",
    `${runId}-${++childCount}`,
    "--owner",
    resourcePrefix(),
  ];
  if (hold) args.push("--hold", hold);
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const lines: string[] = [];
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) lines.push(new TextDecoder().decode(chunk));
  };
  void collect(proc.stdout);
  void collect(proc.stderr);
  const child: Child = { runId, proc, output: () => lines.join("") };
  children.push(child);
  return child;
}

/** Kills a process with SIGKILL and waits until it is gone. */
async function kill(child: Child): Promise<void> {
  child.proc.kill(9);
  await child.proc.exited;
}

function waitForMark(runId: string, hold: string) {
  const spec = parseHold(hold) as HoldSpec;
  return until(
    async () =>
      (await pool.query<{ mark_id: string; pid: number }>(`select mark_id, pid from spike_crash_marks where mark_id = $1`, [
        gateId(runId, spec),
      ])).rows[0],
    20_000,
    `the forced point ${hold} of ${runId}`,
  );
}

const openGate = (markId: string) =>
  pool.query(`insert into spike_gates (gate_id, released) values ($1, true) on conflict (gate_id) do update set released = true`, [markId]);

describe("crash and restart at forced points", () => {
  interface Scenario {
    name: string;
    seed: SeedInput;
    /** One forced point for each process life. The test kills the process at each point. */
    holds: string[];
    /** Brings the process to the forced point of a life. */
    prepare?: (runId: string, life: number) => Promise<void>;
    atPoint?: (runId: string, life: number) => Promise<void>;
    afterKill?: (runId: string, life: number) => Promise<void>;
    /** Brings the last process to the terminal state. */
    drive?: (runId: string) => Promise<void>;
    expect: "completed" | "deadline";
    atEnd?: (runId: string) => Promise<void>;
  }

  async function runScenario(scenario: Scenario): Promise<{ scenario: string; killToEntryMs: number }> {
    const { runId } = scenario.seed;
    await seedRun(pool, seeder, scenario.seed);
    let child = startChild(runId, scenario.holds[0]);
    let killToEntry: Promise<number> | null = null;
    try {
      for (let life = 0; life < scenario.holds.length; life++) {
        await scenario.prepare?.(runId, life);
        const mark = await waitForMark(runId, scenario.holds[life]);
        expect(mark.pid).toBe(child.proc.pid);
        await scenario.atPoint?.(runId, life);
        const killedAt = Date.now();
        await kill(child);
        await scenario.afterKill?.(runId, life);
        await expectClean(runId);
        child = startChild(runId, scenario.holds[life + 1]);
        if (!scenario.holds[life + 1]) {
          // The last restart has no forced point. Measure when its first coordinator invocation starts.
          const restarted = child.proc.pid;
          killToEntry = until(
            async () =>
              pool
                .query(`select 1 from spike_invocations where run_id = $1 and pid = $2`, [runId, restarted])
                .then((result) => (result.rowCount ? Date.now() - killedAt : undefined)),
            30_000,
            `the first entry of the restarted ${runId}`,
          );
        }
      }
      await scenario.drive?.(runId);
      const run = await waitTerminal(runId, 30_000);
      expect(await within(child.proc.exited, 20_000, `the exit of the last process of ${runId}`)).toBe(EXIT_TERMINAL);
      expect(run.status).toBe(scenario.expect);
      await expectClean(runId);
      await scenario.atEnd?.(runId);
      if (!killToEntry) throw new Error(`${scenario.name} has no restart without a forced point`);
      return { scenario: scenario.name, killToEntryMs: await killToEntry };
    } catch (error) {
      for (const other of children) {
        if (other.runId === runId) console.error(`--- output of ${runId} pid ${other.proc.pid} ---\n${other.output()}`);
      }
      await dump(runId, scenario.name);
      throw new Error(`${scenario.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  const applyOnce = async (runId: string): Promise<void> => {
    const effects = await scalar<string[]>(
      `select array_agg(result_seq::text order by result_seq) as value from spike_effects where run_id = $1 and kind = 'apply'`,
      runId,
    );
    const results = await scalar<string[]>(
      `select array_agg(seq::text order by seq) as value from spike_results where run_id = $1`,
      runId,
    );
    expect(effects).toEqual(results);
  };

  /** Brings the process to the forced point of its terminal round. That is the fourth round. */
  const toTerminalRound = async (runId: string): Promise<void> => {
    await waitRound(runId, 0);
    await drive(runId, 0);
  };

  const scenarios: Scenario[] = [
    {
      name: "kill before the commit of the apply transaction",
      seed: seed({ runId: "crash-apply-before" }),
      holds: ["apply.before-commit@1"],
      prepare: async (runId) => {
        await waitRound(runId, 0);
        await complete(runId, 0);
      },
      atPoint: (runId) => expectState(runId, { applied: 0, effects: 0, generation: 1, rounds: 1 }),
      afterKill: (runId) => expectState(runId, { applied: 0, effects: 0, generation: 1, rounds: 1 }),
      drive: (runId) => drive(runId, 1),
      expect: "completed",
      atEnd: applyOnce,
    },
    {
      name: "kill after the commit and before the sleep, then during the replay",
      seed: seed({ runId: "crash-commit-replay" }),
      holds: ["apply.after-commit@1", "replay@1"],
      prepare: async (runId, life) => {
        if (life === 0) {
          await waitRound(runId, 0);
          await waitSleeping(runId);
          await complete(runId, 0);
        }
      },
      // Round 0 starts the run. Round 1 applies the first result, and its commit is the first forced point.
      atPoint: (runId) => expectState(runId, { applied: 1, effects: 1, generation: 2, rounds: 2 }),
      afterKill: async (runId, life) => {
        await expectState(runId, { applied: 1, effects: 1, generation: 2, rounds: 2 });
        // Life 1 stopped after it took its epoch for the replay, before its first round.
        expect(Number((await runOf(runId)).entries)).toBe(life === 0 ? 2 : 3);
      },
      // The last process claims the task when the lease expires. The second result is committed
      // before that, so the replayed handler applies it in its first round.
      drive: async (runId) => {
        expect(await complete(runId, 1)).toBe("committed");
        await driveSleeping(runId, 2);
      },
      expect: "completed",
      atEnd: async (runId) => {
        await applyOnce(runId);
        const invocations = await pool.query<{ result: string | null; pid: number }>(
          `select result, pid from spike_invocations where run_id = $1 order by id`,
          [runId],
        );
        const lives = children.filter((other) => other.runId === runId).map((other) => other.proc.pid);
        expect(lives).toHaveLength(3);
        // Each killed invocation stopped before its wait: the first after its commit, the second
        // at the replay. The last process applied the open result, waited once, and ended the run.
        expect(invocations.rows.map((row) => [lives.indexOf(row.pid), row.result])).toEqual([
          [0, "waiting"],
          [0, "entered"],
          [1, "entered"],
          [2, "waiting"],
          [2, "terminal"],
        ]);
      },
    },
    {
      name: "kill before the commit of the terminal round",
      seed: seed({ runId: "crash-final-before" }),
      holds: ["finalize.before-commit@1"],
      prepare: toTerminalRound,
      atPoint: (runId) => expectState(runId, { applied: 2, effects: 2, status: "active", rounds: 3 }),
      afterKill: (runId) => expectState(runId, { applied: 2, effects: 2, status: "active", rounds: 3 }),
      expect: "completed",
      atEnd: async (runId) => {
        await applyOnce(runId);
        await expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" });
      },
    },
    {
      name: "kill after the commit of the terminal round",
      seed: seed({ runId: "crash-final-after" }),
      holds: ["finalize.after-commit@1"],
      prepare: toTerminalRound,
      atPoint: (runId) => expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" }),
      afterKill: (runId) => expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" }),
      expect: "completed",
      atEnd: async (runId) => {
        await expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" });
        const tasks = await coordinatorTasks(runId);
        expect(tasks.map((task) => [task.state, task.attempts, (task.completed_payload as { kind: string }).kind])).toEqual([
          ["completed", 2, "terminal"],
        ]);
      },
    },
    {
      name: "kill before the commit of the continuation",
      seed: seed({ runId: "crash-hand-before", expected: 4, handoverEvery: 3 }),
      holds: ["handover.before-commit@1"],
      prepare: async (runId) => {
        await waitRound(runId, 0);
        await complete(runId, 0);
        await waitApplied(runId, 1);
        await complete(runId, 1);
        await waitApplied(runId, 2);
        await complete(runId, 2);
      },
      atPoint: (runId) => expectState(runId, { applied: 2, effects: 2, generation: 3, segment: 0, rounds: 3 }),
      afterKill: async (runId) => {
        await expectState(runId, { applied: 2, effects: 2, generation: 3, segment: 0, rounds: 3 });
        expect((await coordinatorTasks(runId)).map((task) => task.idempotency_key)).toEqual([coordinatorKey(runId, 0)]);
        expect(await scalar<number>(`select count(*)::int as value from spike_continuations where run_id = $1`, runId)).toBe(0);
      },
      drive: (runId) => drive(runId, 3),
      expect: "completed",
      atEnd: async (runId) => {
        await applyOnce(runId);
        const tasks = await coordinatorTasks(runId);
        expect(tasks.map((task) => [task.state, (task.completed_payload as { kind: string }).kind])).toEqual([
          ["completed", "handover"],
          ["completed", "terminal"],
        ]);
        expect(await scalar<number>(`select count(*)::int as value from spike_continuations where run_id = $1`, runId)).toBe(1);
      },
    },
    {
      name: "kill after the commit of the continuation",
      seed: seed({ runId: "crash-hand-after", expected: 4, handoverEvery: 3 }),
      holds: ["handover.after-commit@1"],
      prepare: async (runId) => {
        await waitRound(runId, 0);
        await complete(runId, 0);
        await waitApplied(runId, 1);
        await complete(runId, 1);
        await waitApplied(runId, 2);
        await complete(runId, 2);
      },
      atPoint: (runId) => expectState(runId, { applied: 3, effects: 3, generation: 4, segment: 1, rounds: 4 }),
      afterKill: async (runId) => {
        await expectState(runId, { applied: 3, effects: 3, generation: 4, segment: 1, rounds: 4 });
        // The continuation task and the segment change committed together.
        expect((await coordinatorTasks(runId)).map((task) => [task.idempotency_key, task.state])).toEqual([
          [coordinatorKey(runId, 0), "running"],
          [coordinatorKey(runId, 1), "pending"],
        ]);
      },
      drive: (runId) => drive(runId, 3),
      expect: "completed",
      atEnd: async (runId) => {
        await applyOnce(runId);
        // The earlier segment saw the new segment and stopped without a write.
        const tasks = await coordinatorTasks(runId);
        expect(tasks.map((task) => [task.state, task.attempts, (task.completed_payload as { kind: string }).kind])).toEqual([
          ["completed", 2, "stale"],
          ["completed", 1, "terminal"],
        ]);
        expect(await scalar<number>(`select count(*)::int as value from spike_continuations where run_id = $1`, runId)).toBe(1);
      },
    },
    {
      name: "kill before the commit while worker tasks sleep in Absurd",
      seed: seed({ runId: "crash-workers", expected: 4, spawnWorkers: true, workerDelaysMs: [300, 700, 1200, 2600] }),
      holds: ["apply.before-commit@1"],
      afterKill: (runId) => expectState(runId, { applied: 0, effects: 0 }),
      expect: "completed",
      atEnd: async (runId) => {
        await applyOnce(runId);
        await expectState(runId, { applied: 4, effects: 4, terminal: 1, status: "completed" });
        const workerTasks = await pool.query<{ state: string }>(
          `select state from absurd."t_${queueNames(runId).work}" order by idempotency_key`,
        );
        expect(workerTasks.rows.map((row) => row.state)).toEqual(["completed", "completed", "completed", "completed"]);
      },
    },
  ];

  test("every committed result applies exactly once and each run reaches a terminal state", async () => {
    const outcomes = await Promise.allSettled(scenarios.map(runScenario));
    const failures = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [String(outcome.reason)] : []));
    expect(failures).toEqual([]);
    console.table(outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : [])));
  }, SLOW);
});

describe("an invocation that lost its claim", () => {
  /** The rounds that carry the epoch of one invocation. */
  const roundsOfEpoch = async (runId: string, epoch: number) =>
    (await roundsOf(runId)).filter((row) => row.epoch === epoch).map((row) => row.round);

  const exitsOf = async (...processes: Child[]): Promise<void> => {
    for (const child of processes) {
      expect(await within(child.proc.exited, 20_000, `exit of ${child.proc.pid}`)).toBe(EXIT_TERMINAL);
    }
  };

  test("writes nothing after another process took over, also when it holds the run row", async () => {
    const outside = async (): Promise<void> => {
      const runId = "zombie-outside";
      await seedRun(pool, seeder, seed({ runId }));
      const first = startChild(runId, "apply.after-commit@1");
      await waitRound(runId, 0);
      await waitSleeping(runId);
      await complete(runId, 0);
      const mark = await waitForMark(runId, "apply.after-commit@1");
      const second = startChild(runId);
      // The claim of the first process expires. The second process fails its run and takes over.
      await until(
        () =>
          pool.query(`select 1 from spike_invocations where run_id = $1 and pid = $2`, [runId, second.proc.pid]).then(
            (result) => (result.rowCount ?? 0) >= 1,
          ),
        15_000,
        `the take-over of ${runId}`,
      );
      await openGate(mark.mark_id);
      await drive(runId, 1);
      await waitTerminal(runId);
      await exitsOf(first, second);
      await expectClean(runId);
      // The first process took epoch 1 for round 0 and epoch 2 for the held round.
      // The invocation with epoch 2 committed only round 1, before the take-over.
      expect(await roundsOfEpoch(runId, 1)).toEqual([0]);
      expect(await roundsOfEpoch(runId, 2)).toEqual([1]);
      await expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" });
    };

    const locked = async (): Promise<void> => {
      const runId = "zombie-locked";
      await seedRun(pool, seeder, seed({ runId }));
      const first = startChild(runId, "apply.before-commit@1");
      await waitRound(runId, 0);
      await waitSleeping(runId);
      await complete(runId, 0);
      const mark = await waitForMark(runId, "apply.before-commit@1");
      const second = startChild(runId);
      // The first process keeps the run row locked, so the second process cannot take an epoch.
      await Bun.sleep(3_200);
      expect(Number((await runOf(runId)).entries)).toBe(2);
      expect((await roundsOf(runId)).map((row) => row.round)).toEqual([0]);
      await openGate(mark.mark_id);
      await drive(runId, 1);
      await waitTerminal(runId);
      await exitsOf(first, second);
      await expectClean(runId);
      // The held invocation has epoch 2. It committed its open round after the release, once.
      expect(await roundsOfEpoch(runId, 1)).toEqual([0]);
      expect(await roundsOfEpoch(runId, 2)).toEqual([1]);
      await expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" });
      const firstEffect = await scalar<number>(
        `select count(*)::int as value from spike_effects where run_id = $1 and kind = 'apply' and result_seq = (select min(seq) from spike_results where run_id = $1)`,
        runId,
      );
      expect(firstEffect).toBe(1);
    };

    const entry = async (): Promise<void> => {
      const runId = "zombie-entry";
      await seedRun(pool, seeder, seed({ runId }));
      const first = startChild(runId, "epoch.before-heartbeat@2");
      await waitRound(runId, 0);
      await waitSleeping(runId);
      await complete(runId, 0);
      const mark = await waitForMark(runId, "epoch.before-heartbeat@2");
      // The woken invocation changed the epoch, but it did not commit the change.
      expect(Number((await runOf(runId)).epoch)).toBe(1);
      const second = startChild(runId);
      // The lease of the first process expires, so the second process claims the retry. It cannot
      // take an epoch while the first process holds the run row.
      await until(
        async () => ((await coordinatorTasks(runId))[0]?.attempts >= 2 ? true : undefined),
        15_000,
        `the retry of the coordinator task of ${runId}`,
      );
      await Bun.sleep(500);
      expect(Number((await runOf(runId)).entries)).toBe(1);
      await openGate(mark.mark_id);
      // The heartbeat of the stopped invocation fails, so its epoch change rolls back.
      await driveSleeping(runId, 1);
      await waitTerminal(runId);
      await exitsOf(first, second);
      await expectClean(runId);
      // The first process took only the epoch of round 0. The second process took the next one.
      expect(await roundsOfEpoch(runId, 1)).toEqual([0]);
      expect(await roundsOfEpoch(runId, 2)).toEqual([1]);
      const owners = (
        await pool.query<{ pid: number }>(`select pid from spike_invocations where run_id = $1 order by id`, [runId])
      ).rows.map((row) => row.pid);
      // The second invocation of the run is the take-over. Each later wake can reach either process.
      expect(owners.slice(0, 2)).toEqual([first.proc.pid, second.proc.pid]);
      await expectState(runId, { applied: 3, effects: 3, terminal: 1, status: "completed" });
    };

    const outcomes = await Promise.allSettled([
      guarded("zombie-outside", "take-over while the earlier invocation is outside its transaction", outside),
      guarded("zombie-locked", "take-over while the earlier invocation holds the run row", locked),
      guarded("zombie-entry", "take-over while the earlier invocation holds its uncommitted epoch change", entry),
    ]);
    const failures = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [String(outcome.reason)] : []));
    expect(failures).toEqual([]);
  }, SLOW);
});

describe("wake-up protocol", () => {
  test("a completion in the read window of a round waits for the publish and wakes the coordinator", async () => {
    const runId = "window-locked";
    await seedRun(pool, seeder, seed({ runId, deadlineMs: 15_000 }));
    const node = await startInProcess(runId, "round.before-publish@1");
    const mark = await waitForMark(runId, "round.before-publish@1");
    let settled = false;
    const completion = complete(runId, 0).then((outcome) => {
      settled = true;
      return outcome;
    });
    await Bun.sleep(500);
    // The share lock of the completion waits for the round that holds the run row.
    expect(settled).toBe(false);
    expect(await scalar<number>(`select count(*)::int as value from spike_results where run_id = $1`, runId)).toBe(0);
    await openGate(mark.mark_id);
    expect(await completion).toBe("committed");
    await drive(runId, 1);
    const run = await waitTerminal(runId);
    expect(run.status).toBe("completed");
    const rounds = await roundsOf(runId);
    expect(rounds.map((row) => [row.wake_reason, row.applied])).toEqual([
      ["start", 0],
      ["signal", 1],
      ["signal", 1],
      ["signal", 1],
    ]);
    // The completion read the generation that the round published.
    expect((await resultsOf(runId)).map((row) => row.signalled_gen)).toEqual([1, 2, 3]);
    await expectClean(runId);
    expect(await within(node.exited, 15_000, "exit of the node")).toBe(EXIT_TERMINAL);
  }, SLOW);

  test("negative control: without the row lock, a completion in the read window signals a stale generation", async () => {
    const runId = "window-unlocked";
    await seedRun(pool, seeder, seed({ runId, protocol: "unlocked", deadlineMs: 3_000 }));
    const node = await startInProcess(runId, "round.before-publish@1");
    const mark = await waitForMark(runId, "round.before-publish@1");
    expect(await complete(runId, 0, "unlocked")).toBe("committed");
    // The completion signals generation 0. No coordinator waits for generation 0 after round 0.
    expect((await resultsOf(runId))[0].signalled_gen).toBe(0);
    await openGate(mark.mark_id);
    await waitRound(runId, 0);
    await Bun.sleep(600);
    const idle = await runOf(runId);
    expect(idle.status).toBe("active");
    expect(idle.applied_count).toBe(0);
    const violations = await invariantViolations(pool, runId);
    expect(violations.some((violation) => /signaled generation 0 after the round of that generation read the results/.test(violation))).toBe(
      true,
    );
    // Only the timer of the deadline applies the result.
    const run = await waitTerminal(runId, 10_000);
    expect(run.status).toBe("deadline");
    expect(run.applied_count).toBe(1);
    const waitSeconds = await scalar<string>(
      `select extract(epoch from ((select min(at) from spike_effects where run_id = $1 and kind = 'apply') - (select min(committed_at) from spike_results where run_id = $1)))::text as value`,
      runId,
    );
    expect(Number(waitSeconds)).toBeGreaterThan(0.8);
    // The other results arrive late. They let the node stop, and the run does not apply them.
    expect(await complete(runId, 1, "unlocked")).toBe("late");
    expect(await complete(runId, 2, "unlocked")).toBe("late");
    expect(await within(node.exited, 15_000, "exit of the node")).toBe(EXIT_TERMINAL);
    expect((await runOf(runId)).applied_count).toBe(1);
  }, SLOW);

  test("the coordinator wakes on the deadline without a worker event and applies no late result", async () => {
    const runId = "deadline";
    const seeded = await seedRun(
      pool,
      seeder,
      seed({ runId, expected: 4, spawnWorkers: true, deadlineMs: 2_500, workerDelaysMs: [300, 500, 4_000, 4_400] }),
    );
    const node = await startInProcess(runId);
    const run = await waitTerminal(runId, 10_000);
    expect(run.status).toBe("deadline");
    const lateMs = Number(run.terminal_at) - Number(seeded.deadlineAt);
    expect(lateMs).toBeGreaterThanOrEqual(-50);
    expect(lateMs).toBeLessThan(1_000);
    console.table([{ check: "terminal round after the deadline", ms: lateMs }]);
    expect((await roundsOf(runId)).at(-1)?.wake_reason).toBe("timer");
    // The node stops when the late workers committed their results.
    expect(await within(node.exited, 15_000, "exit of the node")).toBe(EXIT_TERMINAL);
    const results = await resultsOf(runId);
    expect(results.map((row) => row.signalled_gen === null)).toEqual([false, false, true, true]);
    await expectState(runId, { applied: 2, effects: 2, terminal: 1, status: "deadline" });
    await expectClean(runId);
  }, SLOW);

  test("completions of one wait coalesce into one wake, and a continuation bounds the waits of a task", async () => {
    const runId = "coalesce";
    await seedRun(pool, seeder, seed({ runId, expected: 9, handoverEvery: 4 }));
    await guarded(runId, "coalescing", async () => {
      const node = await startInProcess(runId);
      await waitRound(runId, 0);
      // The coordinator sleeps on generation 1.
      await Bun.sleep(400);
      const outcomes = await Promise.all([0, 1, 2, 3, 4].map((index) => complete(runId, index)));
      expect(outcomes).toEqual(["committed", "committed", "committed", "committed", "committed"]);
      // Each of the next three completions wakes its own round. The fourth round starts the continuation.
      for (const index of [5, 6, 7]) {
        await waitApplied(runId, index);
        expect(await complete(runId, index)).toBe("committed");
      }
      await waitRound(runId, 5);
      // The continuation published its generation before the last completion.
      expect(await complete(runId, 8)).toBe("committed");
      const run = await waitTerminal(runId);
      expect(run.status).toBe("completed");
      const rounds = await roundsOf(runId);
      // Five completions share generation 1, so one round applies all five.
      expect(new Set((await resultsOf(runId)).slice(0, 5).map((row) => row.signalled_gen))).toEqual(new Set([1]));
      expect(rounds.map((row) => [row.segment, row.applied, row.outcome])).toEqual([
        [0, 0, "continue"],
        [0, 5, "continue"],
        [0, 1, "continue"],
        [0, 1, "continue"],
        [0, 1, "handover"],
        [1, 0, "continue"],
        [1, 1, "completed"],
      ]);
      // Absurd stores the result of a handler after the commit of its last round. The node exits
      // when each task of the run is terminal, so the states of the tasks are final after its exit.
      expect(await within(node.exited, 15_000, "exit of the node")).toBe(EXIT_TERMINAL);
      const tasks = (await coordinatorTasks(runId)).map((task) => [task.state, (task.completed_payload as { kind: string }).kind]);
      expect(tasks).toEqual([
        ["completed", "handover"],
        ["completed", "terminal"],
      ]);
      await expectClean(runId);
    });
  }, SLOW);
});

describe("replay history", () => {
  test("a continuation bounds the history that each wake loads, and loop replay grows with the rounds", async () => {
    const wakes = 24;
    const handoverEvery = 4;
    const styles: { style: Style; handoverEvery: number }[] = [
      { style: "loop", handoverEvery: 0 },
      { style: "single", handoverEvery: 0 },
      { style: "bounded", handoverEvery },
    ];
    const measured = await Promise.all(
      styles.map(async ({ style, handoverEvery }) => {
        const runId = `measure-${style}`;
        await seedRun(pool, seeder, seed({ runId, style, handoverEvery, expected: wakes + 1, deadlineMs: 60_000 }));
        const node = await startInProcess(runId);
        return guarded(runId, `measure ${style}`, async () => {
          // Round 0 reads before the first completion, so each round after it applies one result.
          await waitRound(runId, 0);
          await waitSleeping(runId);
          for (let index = 0; index <= wakes; index++) {
            await waitApplied(runId, index);
            await waitSleeping(runId);
            expect(await complete(runId, index)).toBe("committed");
          }
          await waitTerminal(runId, 30_000);
          expect(await within(node.exited, 15_000, `exit of the node of ${runId}`)).toBe(EXIT_TERMINAL);
          await expectClean(runId);
          const loaded = (
            await pool.query<{ checkpoints_loaded: number }>(`select checkpoints_loaded from spike_invocations where run_id = $1`, [runId])
          ).rows.map((row) => row.checkpoints_loaded);
          const checkpoints = (
            await pool.query<{ total: number; per_task: number }>(
              `select sum(per_task)::int as total, max(per_task)::int as per_task
                 from (select count(*) as per_task from absurd."c_${queueNames(runId).coordinator}" group by task_id) of_task`,
            )
          ).rows[0];
          const wakeMs = Number(
            await scalar<string>(
              `select extract(epoch from avg(nx.at - r.committed_at)) * 1000 as value
                 from spike_results r join spike_rounds nx on nx.run_id = r.run_id and nx.gen_before = r.signalled_gen
                where r.run_id = $1`,
              runId,
            ),
          );
          return {
            style,
            invocations: loaded.length,
            maxRowsPerWake: Math.max(...loaded),
            rowsLoadedTotal: loaded.reduce((sum, rows) => sum + rows, 0),
            checkpointRows: checkpoints.total,
            maxRowsPerTask: checkpoints.per_task,
            coordinatorTasks: (await coordinatorTasks(runId)).length,
            meanWakeMs: Math.round(wakeMs),
          };
        });
      }),
    );
    console.table(measured);
    const byStyle = Object.fromEntries(measured.map((row) => [row.style, row]));
    // Each coordinator task waits `handoverEvery` times and loads at most one checkpoint row per wait.
    // The first round of a task reads before the next completion, so each task but the last applies
    // `handoverEvery` results.
    expect(byStyle.bounded.maxRowsPerWake).toBe(handoverEvery);
    expect(byStyle.bounded.maxRowsPerTask).toBe(handoverEvery);
    expect(byStyle.bounded.invocations).toBe(wakes + 1 + Math.ceil((wakes + 1) / handoverEvery));
    expect(byStyle.bounded.coordinatorTasks).toBe(Math.ceil((wakes + 1) / handoverEvery));
    // One task keeps one checkpoint row per wait, so the last wake loads all earlier waits.
    expect(byStyle.single.coordinatorTasks).toBe(1);
    expect(byStyle.single.maxRowsPerWake).toBe(wakes + 1);
    expect(byStyle.single.checkpointRows).toBe(wakes + 1);
    // The loop also replays each round step, so its history grows about three times as fast.
    expect(byStyle.loop.maxRowsPerWake).toBeGreaterThanOrEqual(3 * wakes);
    expect(byStyle.loop.rowsLoadedTotal).toBeGreaterThan(2 * byStyle.single.rowsLoadedTotal);
    expect(byStyle.single.rowsLoadedTotal).toBeGreaterThan(4 * byStyle.bounded.rowsLoadedTotal);
  }, SLOW);
});

describe("Absurd primitives", () => {
  test("a task spawn shares the transaction of an application write, and a repeated key returns the first task", async () => {
    const key = "coord:tx-spawn:0";
    const queue = queueNames("tx-spawn").coordinator;
    const client = await pool.connect();
    const task = () => client.query<TaskRow>(`select * from absurd."t_${queue}" where idempotency_key = $1`, [key]);
    try {
      await seeder.createQueue(queue);
      await client.query("begin");
      const rolledBack = await seeder.bindToConnection(client).spawn(COORDINATOR_TASK, { runId: "tx-spawn", segment: 0 }, { queue, idempotencyKey: key });
      await client.query("rollback");
      expect(rolledBack.created).toBe(true);
      expect((await task()).rowCount).toBe(0);

      await client.query("begin");
      const bound = seeder.bindToConnection(client);
      const first = await bound.spawn(COORDINATOR_TASK, { runId: "tx-spawn", segment: 0 }, { queue, idempotencyKey: key });
      // A second spawn with the same key ignores its parameters and returns the first task.
      const again = await bound.spawn(COORDINATOR_TASK, { runId: "another-run", segment: 9 }, { queue, idempotencyKey: key });
      await client.query("commit");
      expect(first.created).toBe(true);
      expect(again.created).toBe(false);
      expect(again.taskID).toBe(first.taskID);
      expect((await task()).rows[0].params).toEqual({ runId: "tx-spawn", segment: 0 });
      await seeder.cancelTask(first.taskID, queue);
    } finally {
      client.release();
    }
  }, SLOW);

  test("an event keeps the payload of its first emit", async () => {
    const queue = queueNames("event-once").coordinator;
    await seeder.createQueue(queue);
    const emit = (payload: unknown) =>
      pool.query(`select absurd.emit_event($1, $2, $3::jsonb)`, [queue, "signal", JSON.stringify(payload)]);
    await emit({ attempt: 1 });
    await emit({ attempt: 2 });
    const row = (
      await pool.query<{ payload: unknown }>(`select payload from absurd."e_${queue}" where event_name = $1`, ["signal"])
    ).rows[0];
    expect(row.payload).toEqual({ attempt: 1 });
  }, SLOW);
});
