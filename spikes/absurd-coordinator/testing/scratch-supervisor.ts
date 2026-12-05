import { ownsScratch, removeTree, type ScratchReply, type ScratchRequest } from "./scratch";

/**
 * The supervisor of the scratch directories of a test file: `bun scratch-supervisor.ts PREFIX`.
 * The helper `testing/scratch.ts` starts it before the first directory of a test file.
 *
 * Bun 1.4.4 can exit before the body of a test ends: at the limit of a test, or with `bun test --bail`, which runs no
 * hook `afterAll`. Then no code of the test process removes the directories of the test. This process removes them
 * when its connection to the test process ends, which comes when Bun exited.
 *
 * 1. It ignores SIGINT, SIGTERM and SIGHUP. Bun sends SIGTERM at the limit of a test, and the other tests of the file
 *    still need their directories.
 * 2. It removes a directory only when its name has the resource prefix of the operation. A directory with another
 *    name stays: it belongs to another operation.
 */

const [prefix] = process.argv.slice(2);
/** The directories that the test process made and did not remove. */
const tracked = new Set<string>();

process.on("SIGINT", () => undefined);
process.on("SIGTERM", () => undefined);
process.on("SIGHUP", () => undefined);
process.on("message", (request: ScratchRequest) => {
  if (request.op === "forget") {
    tracked.delete(request.directory);
    return;
  }
  tracked.add(request.directory);
  const reply: ScratchReply = { op: "tracked", directory: request.directory };
  process.send?.(reply, () => undefined);
});

async function removeTracked(): Promise<void> {
  let stays = false;
  for (const directory of tracked) {
    if (!ownsScratch(directory, prefix)) continue;
    try {
      await removeTree(directory);
    } catch {
      stays = true;
    }
  }
  process.exit(stays ? 1 : 0);
}

if (process.connected) {
  process.once("disconnect", removeTracked);
  const ready: ScratchReply = { op: "ready" };
  process.send?.(ready, () => undefined);
} else {
  // The test process ended before the first statement of this process. No message came.
  await removeTracked();
}
