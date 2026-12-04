import { type ChildProcess, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerCleanup, resourcePrefix, sh } from "./resources";

/**
 * The supervisor of the scratch directories of a test file. It starts with `bun scratch-supervisor.ts PREFIX`.
 */
const SUPERVISOR = join(import.meta.dir, "scratch-supervisor.ts");
const DID_NOT = "The supervisor of the scratch directories did not";
/**
 * The time that the supervisor gets for its start and for each answer. A process of Bun needs about 10 milliseconds
 * before its first statement with no load of the machine, and up to 210 milliseconds with 64 busy processes on 8
 * cores. A supervisor that gives no answer in this time does not run.
 */
const ANSWER_MS = 30_000;
/** The pause between two attempts to remove a directory, and the number of the attempts after the first. */
const REMOVE_PAUSE_MS = 10;
const REMOVE_ATTEMPTS = 200;

/** A message to the supervisor. `track` names a directory before it exists, and `forget` names a directory that the test removed. */
export type ScratchRequest = { op: "track" | "forget"; directory: string };
/** A message of the supervisor. `ready` comes at its start, and `tracked` answers `track`. */
export type ScratchReply = { op: "ready" } | { op: "tracked"; directory: string };

/** The start of the name of each scratch directory with `label`: the resource prefix of the operation, then the label. */
export function scratchPrefix(label: string): string {
  return `${resourcePrefix()}_${label}-`;
}

/** True when the name of `directory` says that a test of the operation with `prefix` made the directory. */
export function ownsScratch(directory: string, prefix: string): boolean {
  return basename(directory).startsWith(`${prefix}_`);
}

/**
 * Removes `directory` with each entry below it. An error says when the directory is still there.
 *
 * In Bun 1.4.4, `rmSync` with `recursive` and `force` stops at the first entry that another process removed, and it
 * gives no error. So the removal starts again until the directory is gone.
 */
export async function removeTree(directory: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= REMOVE_ATTEMPTS; attempt += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      lastError = undefined;
    } catch (error) {
      // Another process can remove an entry of the directory during the removal, or it can add one.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
      lastError = error;
    }
    if (!existsSync(directory)) return;
    if (attempt < REMOVE_ATTEMPTS) await Bun.sleep(REMOVE_PAUSE_MS);
  }
  throw lastError ?? new Error(`The directory ${directory} is still there after ${REMOVE_ATTEMPTS + 1} attempts to remove it.`);
}

/** The supervisor of this process: `undefined` before its start and after its end. */
let supervisor: ChildProcess | undefined;
/** The directories that this process made with `createScratch` and did not remove. A new supervisor gets them. */
const live = new Set<string>();

/**
 * The scratch directories that this process made and did not remove. The list must be empty after the last test of a
 * file. A directory that an earlier run left below the temporary directory is not in the list: a look at the names
 * below that directory blames this run for the directory of that run.
 */
export function leftScratch(): string[] {
  return [...live].filter((directory) => existsSync(directory));
}

/**
 * Sends `request` to the supervisor `child` and waits for a message that `accepts` gets. The wait ends with an error
 * when the supervisor ends, when it gets no message, or when it gives no answer in `ANSWER_MS`.
 */
function exchange(child: ChildProcess, request: ScratchRequest | undefined, accepts: (reply: ScratchReply) => boolean): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onMessage = (reply: ScratchReply): void => {
      if (accepts(reply)) finish();
    };
    const onExit = (): void => finish(new Error(`${DID_NOT} answer: it ended.`));
    const onError = (error: Error): void => finish(new Error(`${DID_NOT} start: ${error.message}`));
    const timer = setTimeout(() => finish(new Error(`${DID_NOT} answer in ${ANSWER_MS} ms.`)), ANSWER_MS);
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    if (request === undefined) return;
    child.send(request, (error) => {
      if (error) finish(new Error(`${DID_NOT} get the message: ${error.message}`));
    });
  });
}

/**
 * The supervisor of this process. The first call starts it and waits for its start. A later call starts a new
 * supervisor when the old one ended, and the new one gets each directory that stays.
 */
async function supervisorOfThisProcess(): Promise<ChildProcess> {
  if (supervisor !== undefined) return supervisor;
  // The supervisor gets no output stream of this process. A tool that reads the output of a test through a pipe
  // waits until each process with that pipe ends, and the supervisor can still act after Bun exited.
  const child = fork(SUPERVISOR, [resourcePrefix()], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  // A channel of IPC keeps the event loop of this process alive. A script must end without a wait for the supervisor.
  child.unref();
  child.on("exit", () => {
    if (supervisor === child) supervisor = undefined;
  });
  await exchange(child, undefined, (reply) => reply.op === "ready");
  supervisor = child;
  for (const directory of live) {
    await exchange(child, { op: "track", directory }, (reply) => reply.op === "tracked" && reply.directory === directory);
  }
  return child;
}

/**
 * Gives the directory to the supervisor before the directory exists. A supervisor that ended has a successor, and
 * the successor gets the directory. The notice of the end of a supervisor comes with its event `exit`, which can
 * come after the next call of this function.
 */
async function track(directory: string): Promise<void> {
  let child = await supervisorOfThisProcess();
  const accepts = (reply: ScratchReply): boolean => reply.op === "tracked" && reply.directory === directory;
  try {
    await exchange(child, { op: "track", directory }, accepts);
  } catch (error) {
    // One new start is enough. A supervisor that stays silent gets no successor.
    if (child.connected && child.exitCode === null) throw error;
    supervisor = undefined;
    child = await supervisorOfThisProcess();
    await exchange(child, { op: "track", directory }, accepts);
  }
}

/** The block for the cleanup script of Looper. It removes the directory when it is there, and it passes when it is gone. */
function cleanupBlock(directory: string): string {
  return `
_scratch_directory=${sh(directory)}
if [ -d "$_scratch_directory" ]; then
  # Looper sources this file under \`set -e\`, so a failure must not stop the cleanup of the other resources.
  rm -rf -- "$_scratch_directory" || echo "cannot remove the directory of a test: $_scratch_directory" >&2
fi
`;
}

/**
 * Makes a new directory for a test below the temporary directory of the process, and gives its path.
 *
 * The name of the directory has the resource prefix of the operation, so each rule that removes it knows its owner.
 * Bun can exit before the code of a test runs: at the limit of a test, or with `bun test --bail`, which runs no hook
 * `afterAll`. Three rules remove the directory:
 *
 * - `removeScratch` when the code of the test runs.
 * - The supervisor `testing/scratch-supervisor.ts` when Bun exited. It gets the directory before it exists, and it
 *   acts at the end of its connection to this process.
 * - The cleanup file of Looper when each process died at once. It gets a block before the directory exists.
 */
export async function createScratch(label: string): Promise<string> {
  const directory = join(tmpdir(), `${scratchPrefix(label)}${randomBytes(6).toString("hex")}`);
  registerCleanup(basename(directory), cleanupBlock(directory));
  await track(directory);
  // The name is new, so this call fails when a directory of that name is there.
  mkdirSync(directory, { mode: 0o700 });
  live.add(directory);
  return directory;
}

/** Removes a directory of `createScratch`. An error says when the directory is still there. */
export async function removeScratch(directory: string): Promise<void> {
  await removeTree(directory);
  live.delete(directory);
  if (supervisor?.connected) supervisor.send({ op: "forget", directory }, () => undefined);
}

/** Gives `run` a new directory and removes it at the end of `run`. */
export async function withScratch<T>(label: string, run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await createScratch(label);
  try {
    return await run(directory);
  } finally {
    await removeScratch(directory);
  }
}
