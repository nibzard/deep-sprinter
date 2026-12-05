import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { resourcePrefix } from "./resources";
import { createScratch, removeScratch } from "./scratch";

/** The test file that the check runs in a second process of Bun. */
const FIXTURE = join(import.meta.dir, "scratch-fixture.ts");
/** The time that the second process gets for its run. */
const RUN_MS = 60_000;
/** The time for the removal of the directories of the second run, and for the end of its processes. */
const GONE_MS = 10_000;
/** The name of the variable of the environment that marks each process of a second run. */
const TAG = "SCRATCH_RUN";

/** `shape` says where the test file makes its directories and where it removes them. `ends` says how Bun exits. */
export type InterruptedScratchOptions = {
  shape: "hook" | "body" | "afterEach";
  ends: "bail" | "limit" | "kill" | "signal" | "";
  /** The labels of the directories. The second process makes one directory for each label. */
  labels: string[];
  /** True when the second process ends its supervisor after the first directory. */
  killsSupervisor?: boolean;
};

/** The result of a second run: what stayed, and how the run ended. */
export type InterruptedScratch = {
  /** The names of the directories that the second process made. */
  made: string[];
  /** The directories that are there after the second process and each process it started ended. */
  left: string[];
  /** The processes of the second run that are still there. The list is empty when the run ended. */
  processes: number[];
  /** The exit status of the second process of Bun. */
  status: number;
  /** The text that the second process wrote. */
  output: string;
  /** The directories of the second run that have no block in the cleanup file of the run. The list must be empty. */
  unregistered: string[];
  /** The exit status of `bash -e` on the cleanup file of the run after the end. Each block must pass when its directory is gone. */
  cleanupStatus: number | null;
  /** The result of the second test of the file in the mode `signal`: `there` when it found each directory. */
  second: string | undefined;
};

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
 * Runs `testing/scratch-fixture.ts` in a second process of Bun and ends that process before its code removes the
 * directories of the test. The second process makes its directories below a directory of this process, and the
 * function removes that directory at the end. So a check that fails leaves no directory and no process.
 *
 * Each test file that uses `createScratch` needs its own check, because the rules that remove a directory act in the
 * process of the test file.
 */
export async function interruptedScratch(options: InterruptedScratchOptions): Promise<InterruptedScratch> {
  const work = await createScratch("scratch-check");
  const tag = randomBytes(6).toString("hex");
  const record = join(work, "record");
  const cleanup = join(work, "cleanup.sh");
  try {
    const runner = Bun.spawn([process.execPath, "test", "--no-env-file", ...(options.ends === "bail" ? ["--bail"] : []), FIXTURE], {
      env: {
        TMPDIR: work,
        LOOPER_RESOURCE_PREFIX: resourcePrefix(),
        LOOPER_RESOURCE_CLEANUP_FILE: cleanup,
        SCRATCH_RUN: tag,
        SCRATCH_SHAPE: options.shape,
        SCRATCH_ENDS: options.ends,
        SCRATCH_LABELS: options.labels.join(","),
        SCRATCH_RECORD: record,
        ...(options.killsSupervisor ? { SCRATCH_KILLS_SUPERVISOR: "1" } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: RUN_MS,
    });
    const output = Promise.all([new Response(runner.stdout).text(), new Response(runner.stderr).text()]).then((parts) => parts.join(""));
    if (options.ends === "kill") {
      // The record says that each directory of the run is there.
      const deadline = Date.now() + RUN_MS;
      while (!existsSync(record) && runner.exitCode === null && Date.now() < deadline) await Bun.sleep(5);
      runner.kill(9);
    }
    const [status, text] = await Promise.all([runner.exited, output]);
    const made = existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
    // The supervisor of the second process removes the directories after Bun exited.
    const deadline = Date.now() + GONE_MS;
    let left = made.filter((directory) => existsSync(directory));
    while ((left.length > 0 || processesOf(tag).length > 0) && Date.now() < deadline) {
      await Bun.sleep(20);
      left = made.filter((directory) => existsSync(directory));
    }
    const cleanupText = existsSync(cleanup) ? readFileSync(cleanup, "utf8") : "";
    const cleanupStatus = existsSync(cleanup) ? Bun.spawnSync(["bash", "-e", cleanup]).exitCode : null;
    const second = existsSync(`${record}.second`) ? readFileSync(`${record}.second`, "utf8") : undefined;
    const unregistered = made.filter((directory) => !cleanupText.includes(`# BEGIN ${basename(directory)}`));
    return { made, left, processes: processesOf(tag), status, output: text, unregistered, cleanupStatus, second };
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
