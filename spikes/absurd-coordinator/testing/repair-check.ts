import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { postgresBinDir } from "./pg";
import { resourcePrefix } from "./resources";
import { createScratch, removeScratch } from "./scratch";

/** The test file that the check runs in a second process of Bun. */
const FIXTURE = join(import.meta.dir, "repair-fixture.ts");
/** The time that the second process gets for its run: the start of two clusters, and the tests. */
const RUN_MS = 120_000;
/** The time for the removal of the clusters of the second run, and for the end of its processes. */
const GONE_MS = 10_000;
/** The name of the variable of the environment that marks each process of a second run. */
const TAG = "REPAIR_RUN";
/** A line of Bun for a test: `(pass) name [1.23ms]` or `(fail) name [4.56ms]`. */
const RESULT = /^\((pass|fail)\) (.*) \[[0-9.]+ms\]$/;
/** The title that Bun prints before it repeats the tests that failed. */
const FAILED_TITLE = /^ *[0-9]+ tests? failed:$/;

export interface InterruptedRepairOptions {
  /** The value of `REPAIR_MODE` for the fixture. */
  mode: "limit" | "frozen" | "retry" | "pool-error" | "";
  /** A server that is not a child process of the fixture. With no value, the fixture starts a cluster of its own. */
  serverUrl?: string;
}

/** The result of a second run: how it ended, and what stayed. */
export interface InterruptedRepair {
  /** The exit status of the second process of Bun. */
  status: number;
  /** The text that the second process wrote. */
  output: string;
  /** The number of the lines `(pass)`. */
  passed: number;
  /** The names of the tests with a line `(fail)`. */
  failed: string[];
  /** The names of the tests that Bun ended at their limit. */
  atLimit: string[];
  /** The name of each database of the fixture, in the order of their creation. */
  databases: string[];
  /** The number of the errors that Bun reports as `N errors` at the end of a run: errors that no test received. */
  unhandled: number;
  /** The clusters of the second run with a directory that is there after the run. */
  left: string[];
  /** The processes of the second run that are still there. The list is empty when the run ended. */
  processes: number[];
  /** The exit status of `bash -e` on the cleanup file of the run after the end. Each block must pass when its resource is gone. */
  cleanupStatus: number | null;
  /** The databases of the second run that have no block in the cleanup file of the run. The list must be empty. */
  unregistered: string[];
}

/** The identifier of the block of the cleanup file for a line of the record: `<name>-pg` for a cluster of the fixture, and `<name>-db` for a database on a server that stays up. */
function blockOf(recorded: string): string {
  const [name, kind] = recorded.split(" ");
  return `${name}-${kind === "own" ? "pg" : "db"}`;
}

/** The processes that started with `tag` in their environment: the second process of Bun and each process it started. */
function processesOf(tag: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(`${TAG}=${tag}`)) pids.push(Number(entry));
    } catch {
      // The process ended, or another user owns it.
    }
  }
  return pids;
}

/**
 * Runs `testing/repair-fixture.ts` in a second process of Bun and gives how its run ended.
 *
 * When `serverUrl` has no value, the second process starts its cluster below a directory of this process. The
 * function removes that directory at the end. So a check that fails leaves no directory and no process.
 */
export async function interruptedRepair(options: InterruptedRepairOptions): Promise<InterruptedRepair> {
  const work = await createScratch("repair-check");
  const tag = randomBytes(6).toString("hex");
  const record = join(work, "record");
  const cleanup = join(work, "cleanup.sh");
  try {
    // The fixture has no `TEST_DATABASE_URL`: it starts a cluster of its own, or it uses `REPAIR_SERVER_URL`.
    const runner = Bun.spawn([process.execPath, "test", "--no-env-file", FIXTURE], {
      env: {
        SPIKE_PG_BIN: postgresBinDir() ?? "",
        TMPDIR: work,
        LOOPER_RESOURCE_PREFIX: resourcePrefix(),
        LOOPER_RESOURCE_CLEANUP_FILE: cleanup,
        REPAIR_RUN: tag,
        REPAIR_MODE: options.mode,
        REPAIR_RECORD: record,
        ...(options.serverUrl ? { REPAIR_SERVER_URL: options.serverUrl } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: RUN_MS,
    });
    const [status, output] = await Promise.all([
      runner.exited,
      Promise.all([new Response(runner.stdout).text(), new Response(runner.stderr).text()]).then((parts) => parts.join("")),
    ]);
    // Bun repeats the tests that failed after a title. The lines after that title are no results of the run.
    const lines = output.split("\n");
    const end = lines.findIndex((line) => FAILED_TITLE.test(line));
    const results = end === -1 ? lines : lines.slice(0, end);
    const failed: string[] = [];
    const atLimit: string[] = [];
    let passed = 0;
    for (const [index, line] of results.entries()) {
      const match = RESULT.exec(line);
      if (!match) continue;
      if (match[1] === "pass") passed += 1;
      else failed.push(match[2]);
      // Bun prints the cause of a test under the line of that test.
      if (/^ *\^ this test timed out after/.test(results[index + 1] ?? "")) atLimit.push(match[2]);
    }
    // Each line of the record is the name of a database, then `own` for a cluster of the fixture or `shared`.
    const recorded = existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
    const directories = recorded.filter((line) => line.endsWith(" own")).map((line) => join(work, `${line.split(" ")[0]}-pg`));
    // The supervisor of a cluster removes its directory after the test that ended at its limit.
    const deadline = Date.now() + GONE_MS;
    let left = directories.filter((directory) => existsSync(directory));
    while ((left.length > 0 || processesOf(tag).length > 0) && Date.now() < deadline) {
      await Bun.sleep(20);
      left = directories.filter((directory) => existsSync(directory));
    }
    const cleanupText = existsSync(cleanup) ? readFileSync(cleanup, "utf8") : "";
    return {
      status,
      output,
      passed,
      failed,
      atLimit,
      databases: recorded.map((line) => line.split(" ")[0]),
      unhandled: Number(/\n *[0-9]+ errors?\n/.exec(`\n${output}\n`)?.[0].match(/[0-9]+/)?.[0] ?? 0),
      left,
      processes: processesOf(tag),
      cleanupStatus: existsSync(cleanup) ? Bun.spawnSync(["bash", "-e", cleanup]).exitCode : null,
      unregistered: recorded.filter((line) => !cleanupText.includes(`# BEGIN ${blockOf(line)}`)).map((line) => line.split(" ")[0]),
    };
  } finally {
    // A check that failed can leave processes and directories of the second run.
    for (const pid of processesOf(tag)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process ended.
      }
    }
    await removeScratch(work);
  }
}
