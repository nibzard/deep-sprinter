// Entry of one process node. The crash test starts, kills and restarts this process.
import { parseHold } from "./crash";
import { startNode } from "./node";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const databaseUrl = argument("--database");
const runId = argument("--run");
if (!databaseUrl || !runId) {
  console.error("usage: bun run process.ts --database URL --run ID [--worker-id ID] [--hold POINT@N]");
  process.exit(64);
}

const node = await startNode({
  databaseUrl,
  runId,
  workerId: argument("--worker-id") ?? `node-${process.pid}`,
  hold: parseHold(argument("--hold")),
});

process.exit(await node.exited);
