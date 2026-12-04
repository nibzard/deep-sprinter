import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createScratch, removeScratch } from "./scratch";

/**
 * The test file of the checks of the scratch directories. `interruptedScratch` in `testing/scratch-check.ts` runs it
 * in a second process of Bun. `bun test` of the repository does not run it, because its name has no `.test`.
 *
 * The variables of the environment say what the file does:
 *
 * - `SCRATCH_SHAPE`: `hook` makes the directories in `beforeAll` and removes them in `afterAll`. `body` makes them in
 *   the test and removes them in a block `finally`. `afterEach` makes them in the test and removes them in `afterEach`.
 * - `SCRATCH_ENDS`: `bail` fails the test, so `bun test --bail` stops. `limit` lets the body of the test wait past the
 *   limit of the test. `kill` lets the body wait until the check ends the process. `signal` ends the first test at
 *   its limit, and a second test reads the directories. No value: the test passes.
 * - `SCRATCH_LABELS`: the labels of the directories, with a comma between them.
 * - `SCRATCH_RECORD`: the file that gets the names of the directories.
 * - `SCRATCH_KILLS_SUPERVISOR`: `1` ends the supervisor of this process after the first directory. The next directory
 *   gets a new supervisor.
 */

/** The limit of the test that waits past its limit. The first directory starts the supervisor, which needs time. */
const LIMIT_MS = 2_000;
const shape = process.env.SCRATCH_SHAPE ?? "";
const ends = process.env.SCRATCH_ENDS ?? "";
const labels = (process.env.SCRATCH_LABELS ?? "").split(",").filter(Boolean);
const record = process.env.SCRATCH_RECORD ?? "";
const killsSupervisor = process.env.SCRATCH_KILLS_SUPERVISOR === "1";
const made: string[] = [];

function say(event: string): void {
  console.error(`fixture: ${event}`);
}

/** Ends each process of this file that is a child of this process: the supervisor of the scratch directories. */
function endSupervisor(): void {
  for (const entry of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const command = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (parent !== process.pid || !command.includes("scratch-supervisor.ts")) continue;
      process.kill(Number(entry), "SIGKILL");
      say("ended its supervisor");
    } catch {
      // The process ended.
    }
  }
}

async function make(): Promise<void> {
  for (const label of labels) {
    made.push(await createScratch(label));
    if (killsSupervisor && made.length === 1) endSupervisor();
  }
  writeFileSync(record, `${made.join("\n")}\n`);
}

async function remove(): Promise<void> {
  say(`removed ${made.length} directories`);
  for (const directory of made) await removeScratch(directory);
}

beforeAll(async () => {
  if (shape === "hook") await make();
});
afterEach(async () => {
  if (shape === "afterEach") await remove();
});
afterAll(async () => {
  if (shape === "hook") await remove();
});

test("the test of the fixture", async () => {
  if (shape !== "hook") await make();
  if (ends === "bail") {
    expect(1).toBe(2);
  } else if (ends === "limit" || ends === "kill") {
    try {
      await Bun.sleep(30_000);
    } finally {
      await remove();
    }
  } else if (ends === "signal") {
    await Bun.sleep(30_000);
  }
}, ends === "signal" ? 300 : LIMIT_MS);

test("the second test of the fixture reads the directories", async () => {
  if (ends !== "signal") return;
  // A supervisor that acts on a signal needs a little time. The directories must be there after that time.
  await Bun.sleep(100);
  const there = made.length === labels.length && made.every((directory) => existsSync(directory));
  writeFileSync(`${record}.second`, there ? "there" : "gone");
});
