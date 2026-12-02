import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";

/**
 * The start of the postmaster: the one message that the helper sends to the supervisor. The helper sends it after
 * `initdb` and after it wrote the marker of the operation. So the directory that the supervisor removes at its end
 * belongs to that operation.
 */
export interface ClusterStart {
  command: string;
  args: string[];
  /** The file that gets the output of the postmaster. */
  log: string;
  /** The time that the postmaster gets for its fast shutdown. */
  forceAfterMs: number;
}

/** A message to the helper. `stopped` says that the postmaster is not running, and why. `cleanupError` says that the directory of the cluster stays. */
export type ClusterStatus = { stopped: string } | { cleanupError: string };

function report(status: ClusterStatus): void {
  if (process.connected) process.send?.(status, () => {});
}

/**
 * The processes of the cluster that run. A process of the cluster is in the group `group` of the postmaster, or it
 * has `dir` or a directory below it as its working directory. The second rule is necessary: each child of a
 * postmaster of PostgreSQL starts a session and a group of its own, and it has the data directory as its working
 * directory. A process that ended, and that its parent did not collect yet, does not run.
 */
function clusterProcesses(dir: string, group: number): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const [state, , groupId] = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 3);
      if (state === "Z") continue;
      // The working directory of a process can be a directory that is gone.
      const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, "");
      if (Number(groupId) === group || cwd === dir || cwd.startsWith(`${dir}/`)) pids.push(pid);
    } catch {
      // The process ended during the read, or another user owns it.
    }
  }
  return pids;
}

/** Sends SIGKILL to each process of the group `group`. The group can be empty. */
function killGroup(group: number): void {
  try {
    process.kill(-group, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Sends SIGKILL to each process of the cluster: each process that runs now, and each process of the group `group`. */
function killCluster(dir: string, group: number): void {
  const pids = clusterProcesses(dir, group);
  killGroup(group);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      // A process of the group ended between the scan and this signal, because of the signal to the group.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

/**
 * The supervisor of a throwaway cluster: `bun pg-supervisor.ts DIRECTORY`. The helper `testing/pg.ts` starts it.
 *
 * Bun 1.4.4 sends SIGTERM to each process of a test file when a test ends at its limit, and it can exit before the
 * body of that test ends. Then no code of the test can stop the cluster or remove its directory. The postmaster runs
 * under this process, and this process ends the cluster in each of these cases.
 *
 * 1. The supervisor starts before `initdb`. It waits for the start message, or for a request to stop: SIGINT from the
 *    helper, SIGTERM from Bun, or the end of its connection to the helper.
 * 2. It starts the postmaster in a session and a group of its own. So no signal to the test process or to its group
 *    reaches the postmaster.
 * 3. At a request to stop, the postmaster gets SIGINT, the fast shutdown of PostgreSQL. When it does not stop in the
 *    time of the message, its group gets SIGKILL. After the end of the postmaster, each process of the cluster that
 *    stays gets SIGKILL: each process of the group of the postmaster, and each process that has the directory of the
 *    cluster as its working directory. The kernel ends a process that it cannot interrupt at a later time, so the
 *    supervisor waits until no process of the cluster runs.
 * 4. It removes the directory.
 *
 * The exit status is 0 when the supervisor removed the directory. It is 1 when it did not: a request to stop came
 * before the start message, so no process runs and the helper removes the directory; or the directory has a file that
 * the supervisor cannot remove, and it tells the helper.
 */
const dir = realpathSync(process.argv[2]);
let stopping = false;
const shutdown = Promise.withResolvers<void>();
const stop = (): void => {
  stopping = true;
  shutdown.resolve();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.once("disconnect", stop);
const start = Promise.withResolvers<ClusterStart>();
process.on("message", (message: ClusterStart) => start.resolve(message));

await Promise.race([start.promise, shutdown.promise]);
if (stopping) process.exit(1);

const { command, args, log, forceAfterMs } = await start.promise;
const logFd = openSync(log, "a");
const postgres: ChildProcess = spawn(command, args, { detached: true, stdio: ["ignore", logFd, logFd] });
closeSync(logFd);
const group = postgres.pid ?? 0;
const exited = new Promise<void>((resolve) => {
  postgres.once("exit", (code, signal) => {
    report({ stopped: `PostgreSQL stopped at its start with ${signal ? `signal ${signal}` : `exit status ${code}`}.` });
    resolve();
  });
  postgres.once("error", (error) => {
    report({ stopped: `PostgreSQL did not start: ${error.message}` });
    resolve();
  });
});
await shutdown.promise;
if (group > 0) {
  postgres.kill("SIGINT");
  const force = setTimeout(() => killGroup(group), forceAfterMs);
  await exited;
  clearTimeout(force);
  // The postmaster ended, but a process of the cluster can stay: for example a child in a session of its own.
  if (clusterProcesses(dir, group).length > 0) {
    killCluster(dir, group);
    while (clusterProcesses(dir, group).length > 0) await Bun.sleep(25);
  }
}
try {
  rmSync(dir, { recursive: true, force: true });
} catch (error) {
  report({ cleanupError: String(error) });
  process.exitCode = 1;
}
if (process.connected) process.disconnect?.();
