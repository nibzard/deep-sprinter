import { describe, expect, test } from "bun:test";
import { createPrivateDatabase, postgresBinDir } from "./pg";
import { interruptedRepair, type InterruptedRepair } from "./repair-check";
import { resourcePrefix } from "./resources";
import { suffixAgain } from "./repair";
import { leftScratch } from "./scratch";

const HAS_SERVER_BINARIES = postgresBinDir() !== null;
/** Each check starts a second process of Bun, which starts a cluster and ends a test at its limit. */
const CHECK_MS = 180_000;
/** The names that Bun prints have the name of the block of the test. */
const FIRST = "the tests that run after a limit > the first test";
const POOL_ERROR = "the tests that run after a limit > a test whose connection ends while the server answers";

/** Bun reports no error that no test received. Each cluster of the run is gone, with each process of the run, and each block of its cleanup file passes. */
function expectACleanEnd(run: InterruptedRepair): void {
  expect(run.unhandled, run.output).toBe(0);
  expect(run.left, run.output).toEqual([]);
  expect(run.processes, run.output).toEqual([]);
  expect(run.unregistered, run.output).toEqual([]);
  expect(run.cleanupStatus, run.output).toBe(0);
}

describe("the repair after a test of a file ends at its limit", () => {
  test("the suffix of the new database is the suffix of the old one, then the count of the replacements", () => {
    const prefix = resourcePrefix();
    expect(`${prefix}_${suffixAgain(`${prefix}_budgets`, 1)}`).toBe(`${prefix}_budgets-again-1`);
    // The name of a database has 63 characters at most. The limit must not cut the end of the new name, and the new
    // name must not be the old name.
    const longest = `${prefix}_${"x".repeat(63 - prefix.length - 1)}`;
    const suffix = suffixAgain(longest, 12);
    expect(suffix.endsWith("-again-12")).toBe(true);
    expect(`${prefix}_${suffix}`).toHaveLength(63);
    expect(`${prefix}_${suffix}`).not.toBe(longest);
  });

  test.skipIf(!HAS_SERVER_BINARIES)(
    "a test at its limit fails alone: the tests after it get the environment, the spies and a new cluster",
    async () => {
      const run = await interruptedRepair({ mode: "limit" });
      expect([run.status, run.failed, run.atLimit, run.passed], run.output).toEqual([1, [FIRST], [FIRST], 3]);
      const first = `${resourcePrefix()}_repair`;
      expect(run.databases, run.output).toEqual([first, `${first}-again-1`]);
      expect(run.output).toContain(`fixture: pool answered on ${first}-again-1`);
      // The hook `afterEach` replaced the cluster before the hook `beforeAll` of the next block ran.
      expect(run.output).toContain(`fixture: the hook beforeAll of the block answered on ${first}-again-1`);
      expectACleanEnd(run);
    },
    CHECK_MS,
  );

  test.skipIf(!HAS_SERVER_BINARIES)("a server that runs and gives no answer is replaced, and the errors of the connections of that server are dropped", async () => {
    const run = await interruptedRepair({ mode: "frozen" });
    expect([run.status, run.failed, run.atLimit, run.passed], run.output).toEqual([1, [FIRST], [FIRST], 3]);
    expect(run.databases, run.output).toEqual([`${resourcePrefix()}_repair`, `${resourcePrefix()}_repair-again-1`]);
    expectACleanEnd(run);
  }, CHECK_MS);

  test.skipIf(!HAS_SERVER_BINARIES)("when the build on the new cluster fails after the test at its limit, the hook beforeEach builds again", async () => {
    const run = await interruptedRepair({ mode: "retry" });
    // The hook `afterEach` reports no error. The hook `beforeEach` of the next test tried again.
    expect([run.status, run.failed, run.atLimit, run.passed], run.output).toEqual([1, [FIRST], [FIRST], 3]);
    expect(run.databases, run.output).toEqual([`${resourcePrefix()}_repair`, `${resourcePrefix()}_repair-again-1`, `${resourcePrefix()}_repair-again-2`]);
    expect(run.output).toContain(`fixture: pool answered on ${resourcePrefix()}_repair-again-2`);
    expectACleanEnd(run);
  }, CHECK_MS);

  test.skipIf(!HAS_SERVER_BINARIES)("an error of a connection while the server answers fails the test that runs, and the tests after it pass", async () => {
    const run = await interruptedRepair({ mode: "pool-error" });
    expect([run.status, run.failed, run.atLimit, run.passed], run.output).toEqual([1, [POOL_ERROR], [], 3]);
    // The listeners of the pool reported the error, and it failed the test that ran then.
    expect(run.output).toContain("fixture: the connection of a client that stays idle in the pool ended");
    // The server answers, so the hooks replaced nothing.
    expect(run.databases, run.output).toEqual([`${resourcePrefix()}_repair`]);
    expectACleanEnd(run);
  }, CHECK_MS);

  test.skipIf(!HAS_SERVER_BINARIES)("a server that is not a child process of the file stays, and the hooks replace no database", async () => {
    const server = await createPrivateDatabase({ suffix: "repair_check" });
    try {
      const run = await interruptedRepair({ mode: "limit", serverUrl: server.adminUrl });
      expect([run.status, run.failed, run.atLimit, run.passed], run.output).toEqual([1, [FIRST], [FIRST], 3]);
      expect(run.databases, run.output).toEqual([`${resourcePrefix()}_repair`]);
      expect(run.output).toContain(`fixture: the hook beforeAll of the block answered on ${resourcePrefix()}_repair`);
      expectACleanEnd(run);
    } finally {
      await server.close();
    }
  }, CHECK_MS);

  test.skipIf(!HAS_SERVER_BINARIES)("a file with no test at its limit passes, and the hooks replace nothing", async () => {
    const run = await interruptedRepair({ mode: "" });
    expect([run.status, run.failed, run.atLimit, run.passed], run.output).toEqual([0, [], [], 4]);
    expect(run.databases, run.output).toEqual([`${resourcePrefix()}_repair`]);
    expectACleanEnd(run);
  }, CHECK_MS);

  test("leaves no scratch directory that it made at the end of this file", () => {
    expect(leftScratch()).toEqual([]);
  });
});
