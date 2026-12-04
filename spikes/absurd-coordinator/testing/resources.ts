import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const HEADER = [
  "#!/usr/bin/env bash",
  "# Cleanup of the temporary resources of one Looper operation.",
  "# Looper sources this file under `set -e`, so each block must pass when its resource is gone.",
  "",
].join("\n");

/** Quotes one value for Bash. The value must be one line. */
export function sh(value: string): string {
  if (value.includes("\n")) throw new Error(`cannot quote a value with a line break: ${value}`);
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The cleanup files that this process wrote a block to. */
const writtenFiles = new Set<string>();

/**
 * Adds one block to the Looper cleanup script. Call it before the resource exists.
 * A block with the same id is added once, so setup cleanup stays intact.
 *
 * The function makes the directory of a new file. It refuses to make the directory of a file that is gone. A test
 * that ends at its limit can leave `LOOPER_RESOURCE_CLEANUP_FILE` at a file inside a directory that was removed. A
 * new directory for that file would keep the blocks that follow, and no rule could remove it. The function throws,
 * so the caller makes no resource without a cleanup.
 */
export function registerCleanup(id: string, block: string): void {
  const file = process.env.LOOPER_RESOURCE_CLEANUP_FILE;
  if (!file) return;
  if (writtenFiles.has(file) && !existsSync(file)) {
    throw new Error(
      `The cleanup file ${file} is gone, so the cleanup of ${id} is not registered. ` +
        "LOOPER_RESOURCE_CLEANUP_FILE names a file that this process wrote to, and its directory was removed.",
    );
  }
  const begin = `# BEGIN ${id}`;
  if (existsSync(file) && readFileSync(file, "utf8").includes(begin)) return;
  mkdirSync(dirname(file), { recursive: true });
  const header = existsSync(file) ? "" : HEADER;
  appendFileSync(file, `${header}${begin}\n${block.trim()}\n# END ${id}\n\n`);
  writtenFiles.add(file);
}

export function resourcePrefix(): string {
  const prefix = process.env.LOOPER_RESOURCE_PREFIX ?? `absurd_spike_${process.pid}`;
  return prefix.replaceAll(/[^a-z0-9_]/g, "_").replace(/^[0-9]/, "p$&");
}

/**
 * Registers the cleanup of the coordinator processes of the spike. Call it before the first
 * process starts. Each process carries the resource prefix in its command line with `--owner`.
 */
export function registerProcessCleanup(prefix: string): void {
  registerCleanup(
    `${prefix}-absurd-processes`,
    `
# Only a process with the resource prefix in its command line belongs to this operation.
for _absurd_pid in $(pgrep -f -- ${sh(`--owner ${prefix}`)} 2>/dev/null || true); do
  kill -9 "$_absurd_pid" 2>/dev/null || true
done
`,
  );
}
