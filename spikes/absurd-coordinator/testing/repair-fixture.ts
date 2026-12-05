import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { applyAbsurdSchema, createPrivateDatabase, READY_MS, STALL_MS, type PrivateDatabase } from "./pg";
import { repairAfterALimit } from "./repair";

/**
 * The test file of the checks of the repair after a limit. `interruptedRepair` in `testing/repair-check.ts` runs it
 * in a second process of Bun. `bun test` of the repository does not run it, because its name has no `.test`.
 *
 * The variables of the environment say what the file does:
 *
 * - `REPAIR_MODE`: `limit` ends the first test at its limit. `frozen` stops the postmaster of the server with SIGSTOP
 *   before the first test ends at its limit, so the server runs and gives no answer. Then the connections of the pool
 *   of the first test end with no message of the server, after its limit. `retry` ends the first test at its limit,
 *   and the first build on a new cluster fails, so only the second build repairs the file. `pool-error` ends a
 *   connection of the pool in the third test while the server answers. No value: each test passes.
 * - `REPAIR_SERVER_URL`: the server of the database of the file. With no value, the file starts a cluster of its own.
 * - `REPAIR_RECORD`: the file that gets the name of each database of the file, and `own` or `shared`.
 */

const SCHEMA = join(import.meta.dir, "..", "schema", "absurd-0.5.1.sql");
/** The time of the hook `beforeAll`: the wait for the first connection, and two statements on the database. */
const SETUP = READY_MS + 60_000 + 2 * STALL_MS;
const mode = process.env.REPAIR_MODE ?? "";
const serverUrl = process.env.REPAIR_SERVER_URL ?? "";
const record = process.env.REPAIR_RECORD ?? "";

let database: PrivateDatabase;
let pool: pg.Pool | undefined;
/** The number of the calls of `open`. */
let openings = 0;

function say(event: string): void {
  console.error(`fixture: ${event}`);
}

/** Builds again the pool from `next`, with the schema of Absurd on `next`. A hook of the repair calls it with a database on a new cluster. */
async function open(next: PrivateDatabase): Promise<void> {
  openings += 1;
  if (record) appendFileSync(record, `${next.name} ${next.ownsServer ? "own" : "shared"}\n`);
  // The hook `afterEach` of the repair reports no error. The hook `beforeEach` of the next test calls `open` again.
  if (mode === "retry" && openings === 2) throw new Error("fixture: the first build on a new cluster failed");
  void pool?.end().catch(() => undefined);
  database = next;
  await applyAbsurdSchema(database, SCHEMA);
  pool = repair.pool({ connectionString: database.url, max: 2 });
}

const repair = repairAfterALimit({ current: () => database, rebuild: open, rebuildMs: 60_000 });

beforeAll(async () => {
  await open(await createPrivateDatabase({ suffix: "repair", serverUrl: serverUrl || undefined }));
}, SETUP);

afterAll(async () => {
  // A client that the test at its limit keeps is never released, and `end` of the pool waits for it.
  await Promise.race([pool!.end(), Bun.sleep(5_000)]);
  await database!.close();
}, SETUP);

/** Ends the connection of `client` with no message of the server, as a proxy does that cuts the connection. `pg` emits the error on the client. For a client that stays idle in the pool, `pg-pool` emits the error on the pool too. */
function endTheConnection(client: pg.PoolClient, which: string): void {
  client.connection.stream.destroy(Object.assign(new Error(`fixture: the connection of a client that ${which} ended`), { code: "ECONNRESET" }));
}

/** A statement on the pool of the file: the state that the file derived from its database must answer. */
async function version(): Promise<string> {
  const result = await pool!.query<{ version: string }>("select absurd.get_schema_version() as version");
  return result.rows[0]!.version;
}

describe("the tests that run after a limit", () => {
  test("the first test", async () => {
    expect(await version()).toBe("0.5.1");
    if (mode !== "limit" && mode !== "frozen" && mode !== "retry") return;
    // A connection that stays idle, a client that the test keeps, a spy and a variable of the environment: each one
    // is there when Bun ends the test at its limit, and no block `finally` of the test runs.
    const idle = await pool!.connect();
    const kept = await pool!.connect();
    idle.release();
    void kept;
    process.env.REPAIR_VARIABLE_OF_THE_LIMIT = "stale";
    spyOn(console, "error").mockImplementation(() => undefined);
    if (mode === "frozen") {
      const dataDirectory = (await kept.query<{ data_directory: string }>("show data_directory")).rows[0]!.data_directory;
      process.kill(Number(readFileSync(join(dataDirectory, "postmaster.pid"), "utf8").split("\n")[0]), "SIGSTOP");
      // The body of the test goes on after its limit. Later, the connections of its pool end with no message of the
      // server. The server gives no answer, so the listeners of `pool` drop the two errors.
      setTimeout(() => {
        endTheConnection(idle, "stays idle in the pool");
        endTheConnection(kept, "the test kept");
      }, 1_500);
    }
    await new Promise<void>(() => undefined);
  }, mode === "limit" || mode === "frozen" || mode === "retry" ? 1_000 : 30_000);

  test("the environment and the spies are back, and the pool of the file answers", async () => {
    expect(process.env.REPAIR_VARIABLE_OF_THE_LIMIT).toBeUndefined();
    expect(await version()).toBe("0.5.1");
    // The spy of the first test swallowed this line when the hook did not restore it.
    say(`pool answered on ${database.name}`);
  }, 30_000);

  test("a test whose connection ends while the server answers", async () => {
    if (mode !== "pool-error") return;
    // `pg` gives the error of a connection that ended to the listeners of `pool`. The server answers, so they
    // report the error. It fails the test that runs at that moment: this test.
    const idle = await pool!.connect();
    idle.release();
    setTimeout(() => endTheConnection(idle, "stays idle in the pool"), 50);
    await Bun.sleep(1_000);
  }, 30_000);
});

describe("a block after the limit", () => {
  let before: string;

  beforeAll(async () => {
    // This hook runs before the hook `beforeEach` of the next test. Only the hook `afterEach` of the repair can give
    // it a cluster that answers after the test before it ended at its limit.
    before = await version();
  }, 30_000);

  test("its hook beforeAll got a cluster that answers", () => {
    expect(before).toBe("0.5.1");
    say(`the hook beforeAll of the block answered on ${database.name}`);
  });
});
