import { describe, expect, test } from "bun:test";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resourcePrefix } from "./resources";
import { createScratch, leftScratch, removeScratch, withScratch } from "./scratch";
import { interruptedScratch, type InterruptedScratch } from "./scratch-check";

const SUPERVISOR = join(import.meta.dir, "scratch-supervisor.ts");
/** The checks start a second process of Bun and wait for its end. */
const CHECK_MS = 60_000;
/** The files of a directory of the check of a removal that collides with the removal of another process. */
const RACE_FILES = 400;
const RACE_TRIALS = 3;

describe("a scratch directory of a test", () => {
  test("is there in the test, and it is gone after the test", async () => {
    const made: string[] = [];
    await withScratch("matrix", async (directory) => {
      made.push(directory, await createScratch("matrix"));
      expect(basename(directory).startsWith(`${resourcePrefix()}_matrix-`)).toBe(true);
      expect(existsSync(directory)).toBe(true);
      expect(existsSync(made[1])).toBe(true);
      // The removal of one directory leaves the other one.
      await removeScratch(directory);
      expect(existsSync(directory)).toBe(false);
      expect(existsSync(made[1])).toBe(true);
      await removeScratch(made[1]);
      expect(existsSync(made[1])).toBe(false);
    });
    expect(made.map((directory) => existsSync(directory))).toEqual([false, false]);
    // A directory that is gone needs no removal, and the removal gives no error.
    await removeScratch(made[0]);
    await removeScratch(made[1]);
  });

  test("has a block in the cleanup file of Looper, and the block passes two times under set -e", async () => {
    const work = await createScratch("block");
    const file = join(work, "cleanup.sh");
    const saved = process.env.LOOPER_RESOURCE_CLEANUP_FILE;
    process.env.LOOPER_RESOURCE_CLEANUP_FILE = file;
    let directory: string | undefined;
    try {
      directory = await createScratch("block");
      expect(existsSync(directory)).toBe(true);
      expect(readFileSync(file, "utf8")).toContain(`# BEGIN ${basename(directory)}`);
      // The first run removes the directory that stayed. The second run finds no directory, and it passes.
      expect(Bun.spawnSync(["bash", "-e", file]).exitCode).toBe(0);
      expect(existsSync(directory)).toBe(false);
      expect(Bun.spawnSync(["bash", "-e", file]).exitCode).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.LOOPER_RESOURCE_CLEANUP_FILE;
      else process.env.LOOPER_RESOURCE_CLEANUP_FILE = saved;
      if (directory !== undefined) await removeScratch(directory);
      await removeScratch(work);
    }
  });

  test("is gone when bun test --bail stops the file before the hook afterAll", async () => {
    const run = await interruptedScratch({ shape: "hook", ends: "bail", labels: ["a", "b"] });
    expect(run.output).toContain("Bailed out after 1 failure");
    expect(run.output).not.toContain("fixture: removed");
    expectTheRemoval(run, 2);
  }, CHECK_MS);

  test("is gone when the test ends at its limit before the block finally runs", async () => {
    const run = await interruptedScratch({ shape: "body", ends: "limit", labels: ["c"] });
    expect(run.output).toContain("this test timed out after");
    expect(run.output).not.toContain("fixture: removed");
    expectTheRemoval(run, 1);
  }, CHECK_MS);

  test("is gone when a signal ends Bun before the hook afterEach runs", async () => {
    const run = await interruptedScratch({ shape: "afterEach", ends: "kill", labels: ["d", "e"] });
    expect(run.status).toBe(137);
    expect(run.output).not.toContain("fixture: removed");
    expectTheRemoval(run, 2);
  }, CHECK_MS);

  test("stays when another test of the file ends at its limit", async () => {
    // Bun sends SIGTERM at the limit of a test. The supervisor must not act on that signal.
    const run = await interruptedScratch({ shape: "hook", ends: "signal", labels: ["f"] });
    expect(run.output).toContain("this test timed out after");
    expect(run.second).toBe("there");
    expect(run.output).toContain("(pass) the second test of the fixture reads the directories");
    // The hook afterAll removed the directory at the end of the file.
    expect(run.output).toContain("fixture: removed 1 directories");
    expectTheRemoval(run, 1);
  }, CHECK_MS);

  test("gets a new supervisor when the old one ended, and the new one removes it", async () => {
    const run = await interruptedScratch({ shape: "hook", ends: "bail", labels: ["g", "h", "i"], killsSupervisor: true });
    expect(run.output).toContain("fixture: ended its supervisor");
    expect(run.output).toContain("Bailed out after 1 failure");
    expectTheRemoval(run, 3);
  }, CHECK_MS);

  test("gets a new supervisor that removes each directory of the file when Bun is ended by a signal", async () => {
    const run = await interruptedScratch({ shape: "afterEach", ends: "kill", labels: ["j", "k", "l"], killsSupervisor: true });
    expect(run.status).toBe(137);
    expect(run.output).toContain("fixture: ended its supervisor");
    expectTheRemoval(run, 3);
  }, CHECK_MS);

  test("lets a script end after its last scratch directory is gone", async () => {
    // A channel of IPC keeps the event loop of a script alive. The helper must release the supervisor.
    const script = [
      `const { createScratch, removeScratch } = await import(${JSON.stringify(join(import.meta.dir, "scratch.ts"))});`,
      'const directory = await createScratch("script");',
      "await removeScratch(directory);",
    ].join(" ");
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      env: { PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), LOOPER_RESOURCE_PREFIX: resourcePrefix() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [status, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect([status, output]).toEqual([0, ""]);
  }, 30_000);

  test("does not remove a directory that has another name", async () => {
    const foreign = mkdtempSync(join(tmpdir(), "other-"));
    const child = fork(SUPERVISOR, [resourcePrefix()], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const answer = (): Promise<unknown> =>
      new Promise((resolve, reject) => {
        child.once("message", resolve);
        child.once("error", reject);
        child.once("exit", () => reject(new Error("The supervisor ended before it answered.")));
      });
    try {
      await answer();
      // Only the helper sends `track`. This directory has a name of another kind.
      child.send({ op: "track", directory: foreign }, () => undefined);
      expect(await answer()).toEqual({ op: "tracked", directory: foreign });
      child.disconnect();
      const status = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      expect(status).toBe(0);
      expect(existsSync(foreign)).toBe(true);
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
  }, CHECK_MS);

  test("is gone when another process removes an entry of it at the same time", async () => {
    for (let trial = 0; trial < RACE_TRIALS; trial += 1) {
      const directory = await createScratch("race");
      const inner = join(directory, "inner");
      mkdirSync(inner);
      for (let index = 0; index < RACE_FILES; index += 1) writeFileSync(join(inner, `${index}.txt`), "x");
      const other = Bun.spawn(["rm", "-rf", inner], { stdout: "ignore", stderr: "ignore" });
      // The removal starts when the other process began to remove the files.
      let count = RACE_FILES;
      while (count === RACE_FILES && other.exitCode === null) {
        try {
          count = readdirSync(inner).length;
        } catch {
          count = 0;
        }
      }
      await removeScratch(directory);
      await other.exited;
      expect(existsSync(directory)).toBe(false);
    }
  }, 30_000);

  test("leaves no directory that it made at the end of this file", () => {
    expect(leftScratch()).toEqual([]);
  });
});

/** The second process made `count` directories, and each directory and each process of the run is gone. */
function expectTheRemoval(run: InterruptedScratch, count: number): void {
  expect(run.made).toHaveLength(count);
  expect(run.left).toEqual([]);
  expect(run.processes).toEqual([]);
  // Each directory has a block in the cleanup file of the run, and each block passes when its directory is gone.
  expect(run.unregistered).toEqual([]);
  expect(run.cleanupStatus).toBe(0);
}
