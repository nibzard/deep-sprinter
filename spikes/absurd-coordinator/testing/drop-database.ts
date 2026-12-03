// Cleanup entry for the Looper cleanup script of an interrupted test. It drops one private
// database of the spike when the owner comment of the database names the operation.
// Usage: bun run drop-database.ts --server URL --database NAME --owner OWNER
import pg from "pg";
import { ADMIN_CONNECT_MS, clientWithErrorListener, dropPrivateDatabase, isServerGone } from "./pg";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const server = argument("--server");
const database = argument("--database");
const owner = argument("--owner");
if (!server || !database || !owner) {
  console.error("usage: bun run drop-database.ts --server URL --database NAME --owner OWNER");
  process.exit(64);
}

const client = clientWithErrorListener({ connectionString: server, connectionTimeoutMillis: ADMIN_CONNECT_MS });
try {
  await client.connect();
  await dropPrivateDatabase(client, database, owner);
} catch (error) {
  // A server that stopped has nothing to drop now. The cleanup block must pass in that case.
  if (isServerGone(error)) process.exit(0);
  // A private database that stays on a running server must reach the operator.
  console.error(`cannot drop the private database ${database}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
} finally {
  await client.end();
}
