import { chmodSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The file that says that a directory belongs to an operation. Its content is the resource prefix. */
const MARKER = "looper-resource-prefix";

/**
 * The supervisor of the scratch directory of a test: `bun scratch-supervisor.ts DIRECTORY PREFIX`.
 *
 * Bun 1.4.4 sends SIGTERM to each process of a test file when a test ends at its limit, and it can exit before the
 * body of that test ends. Then the block `finally` of the test does not run, so no code of the test process can
 * remove the directory of the test. The helper `testing/scratch.ts` starts this process for each directory.
 *
 * 1. The supervisor waits for the end of its connection to the test process. That end comes when the test removed
 *    its directory, or when Bun exited. SIGTERM from Bun and SIGINT from a terminal do not end the supervisor:
 *    the body of the test can still run.
 * 2. It removes the directory only when the marker of the directory has the resource prefix. A directory without
 *    that marker stays: the directory is gone, or another operation owns it.
 *
 * A directory below the directory of the test can permit no removal: a test of a statement that fails makes one, and
 * the block `finally` of that test did not run. So the supervisor makes each directory writable before the removal.
 */
const [dir, prefix] = process.argv.slice(2);
process.on("SIGINT", () => undefined);
process.on("SIGTERM", () => undefined);
// A test process that ended before the first statement of the supervisor left no connection.
if (process.connected) await new Promise<void>((resolve) => process.once("disconnect", resolve));

/** True when the marker of the directory has the resource prefix of this operation. */
function owned(): boolean {
  try {
    return readFileSync(join(dir, MARKER), "utf8").trim() === prefix;
  } catch {
    // The directory has no marker: it is gone, or another operation owns it.
    return false;
  }
}

/** Makes `directory` and each directory below it writable for its owner. The change comes first: a directory without the right to read has no entries to list before it. */
function makeWritable(directory: string): void {
  chmodSync(directory, 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(join(directory, entry.name));
  }
}

if (owned()) {
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
