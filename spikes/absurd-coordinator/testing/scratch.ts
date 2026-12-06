import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerCleanup, resourcePrefix, sh } from "./resources";

/** The file that says that a directory belongs to an operation. Its content is the resource prefix. */
const MARKER = "looper-resource-prefix";
/** The supervisor of a scratch directory: `testing/scratch-supervisor.ts`. */
const SUPERVISOR = join(import.meta.dir, "scratch-supervisor.ts");

/**
 * The block for the cleanup script of Looper. The block removes the directory only when its marker has the prefix.
 * It also ends a postmaster of a cluster that still runs from below the directory.
 */
function scratchCleanupBlock(dir: string, prefix: string): string {
  return `
_absurd_scratch_dir=${sh(dir)}
_absurd_scratch_prefix=${sh(prefix)}
_absurd_scratch_marker="$_absurd_scratch_dir/${MARKER}"
# The directory belongs to this operation only when its marker has the resource prefix.
if [ -f "$_absurd_scratch_marker" ] && [ "$(cat "$_absurd_scratch_marker")" = "$_absurd_scratch_prefix" ]; then
  # A postmaster of a cluster below the directory can still run when each process of Bun died at once. The child
  # processes of a postmaster end when it ends.
  _absurd_scratch_pids="\$(grep -l -a -F -- "$_absurd_scratch_dir/" /proc/[0-9]*/cmdline 2>/dev/null |
    xargs -r grep -l -a -F -- "-pg/data" 2>/dev/null | sed -e 's|^/proc/||' -e 's|/cmdline\$||' || true)"
  for _absurd_scratch_pid in \$_absurd_scratch_pids; do
    kill -9 "\$_absurd_scratch_pid" 2>/dev/null || true
  done
  # A directory below it can permit no removal: a test of a statement that fails makes one, and its block \`finally\`
  # did not run.
  chmod -R u+rwx -- "\$_absurd_scratch_dir" 2>/dev/null || true
  # Looper sources this file under \`set -e\`, so a failure must not stop the cleanup of the other resources.
  rm -rf -- "\$_absurd_scratch_dir" || echo "cannot remove the scratch directory \$_absurd_scratch_dir" >&2
fi
`;
}

/**
 * Gives `run` a new directory and removes it at the end.
 *
 * The directory has the marker of the operation, so each rule that removes it can check ownership.
 *
 * - The block `finally` removes the directory when `run` ends.
 * - A supervisor process removes the directory when Bun exits before `run` ends, because a test that ends at its
 *   limit does not run that block. See `testing/scratch-supervisor.ts`.
 * - The cleanup file of Looper gets a block for the directory before the directory exists. So the cleanup of Looper
 *   removes the directory also when each process of the test died at once.
 *
 * The two last rules make the directory writable before they remove it. A directory in it can permit no removal when
 * the block `finally` of the test did not run.
 */
export async function withScratch(run: (dir: string) => Promise<void>): Promise<void> {
  const prefix = resourcePrefix();
  const dir = join(tmpdir(), `${prefix}_checks-${randomBytes(6).toString("hex")}`);
  registerCleanup(basename(dir), scratchCleanupBlock(dir, prefix));
  // The name is new, so this call fails when a directory of that name is there.
  mkdirSync(dir);
  writeFileSync(join(dir, MARKER), `${prefix}\n`);
  // The supervisor gets no output stream of this process: a tool that reads the output of a test through a pipe
  // waits until each process with that pipe ends.
  const supervisor = fork(SUPERVISOR, [dir, prefix], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    await run(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } finally {
      if (supervisor.connected) supervisor.disconnect();
    }
  }
}
