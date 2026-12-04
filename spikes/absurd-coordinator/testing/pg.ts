import { fork, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import type { ClusterStart, ClusterStatus } from "./pg-supervisor";
import { registerCleanup, resourcePrefix, sh } from "./resources";

/** A database that only this test process uses. `url` connects to it. */
export interface PrivateDatabase {
  name: string;
  url: string;
  /** The URL of the server. Its connections create and drop `name`. */
  adminUrl: string;
  /** True when the test started the PostgreSQL server. */
  ownsServer: boolean;
  /** Drops the database. The drop waits for the end of the sessions of the database (`SESSIONS_END_MS`). */
  close(): Promise<void>;
}

export interface PrivateDatabaseOptions {
  /** A local test server to use instead of a new throwaway cluster. `TEST_DATABASE_URL` is the default. */
  serverUrl?: string;
  /** A suffix that tells databases of parallel test files apart. */
  suffix?: string;
  /** The time that the server, or a new cluster, gets to accept its first connection. The default is `READY_MS`. */
  readyTimeoutMs?: number;
}

const MARKER = "looper-resource-prefix";
const OWNER = "looper-resource";

/** A connection URL of a local test server. With it, the test needs no PostgreSQL server binaries. */
const SERVER_VARIABLE = "TEST_DATABASE_URL";
/** The lines at the end of the log of the postmaster that the error of a cluster that does not start has. */
const LOG_TAIL_LINES = 20;
// The Looper cleanup has a limit of 30 seconds, so a connection must not wait longer.
export const ADMIN_CONNECT_MS = 5_000;
/**
 * The time that one statement which creates or drops a database can wait in a stall of the disk.
 *
 * Each `drop database` of a database that exists forces a checkpoint of PostgreSQL, and the statement waits for
 * the end of that checkpoint. A stall of the disk of the worker machine makes that wait long: one checkpoint took
 * 32.019 seconds on 2026-11-28. A test or a hook gives this time to each of its statements which create or drop
 * a database.
 */
export const STALL_MS = 60_000;
/**
 * The time that the server, or a new cluster, gets to accept its first connection: the time of its start and the
 * time of one stall of the disk. A server that runs can accept its first connection late when the disk stalls. A
 * check of Looper failed that way on 2026-11-30 with a wait of 20 seconds: the hook `beforeAll` of
 * `tests/worker.test.ts` failed, and the tests of that file did not run. A test or a hook that calls
 * `createPrivateDatabase` has this time in its limit.
 */
export const READY_MS = 20_000 + STALL_MS;
/**
 * The time that a throwaway cluster gets to stop on its fast shutdown. After it, the supervisor of the cluster sends
 * SIGKILL to each process of the cluster. The stop of a cluster that has no load takes a fraction of a second, so a
 * longer stop comes from a stall of the disk or from a process that does not end.
 */
export const STOP_MS = 10_000;
/**
 * The time that `close` waits for the end of the sessions of its database before it drops the database.
 *
 * `pg-pool` 3.14.0 resolves `pool.end()` when it removed its clients from its list. Their connections to the server
 * are open at that moment. The drop of the database ends each session that is open. A backend that gets the signal
 * of the drop before it reads the end message of its client sends the error `57P01` to the client, and the pool
 * emits that error. A test that has no listener for `error` on its pool then fails. On 2026-12-01, the script
 * `teardown_race.ts` measured 24 errors in 300 repetitions of the end of a test of `tests/persistence.test.ts`,
 * under 24 busy processes on 8 cores.
 *
 * The sessions of a pool that ended need less than 68 milliseconds under that load (at most 67.79 milliseconds in
 * 300 iterations on 2026-12-02).
 * A session that stays longer delays the drop by at most this time. The drop then ends that session, and its client
 * gets the error `57P01`.
 */
export const SESSIONS_END_MS = 5_000;
/** The time between two reads of the sessions of the database in `close`. */
const SESSIONS_POLL_MS = 2;
/** The first version of PostgreSQL that has the strategy `wal_log` for `create database`. */
const WAL_LOG_VERSION = 150_000;
/** The supervisor of a throwaway cluster: `testing/pg-supervisor.ts`. */
const SUPERVISOR = join(import.meta.dir, "pg-supervisor.ts");
/** Drops a private database for the Looper cleanup script. */
const DROP_ENTRY = join(import.meta.dir, "drop-database.ts");
/** Hosts of this machine: a socket directory, a loopback address, or `localhost`. */
const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1"]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A client of `pg` that has a listener for `error`.
 *
 * When the server ends a connection, `pg` gives an error to the statement that runs on it, and the client emits the
 * same error. A client with no listener for `error` throws then. In a test, Bun gives that error to the test that
 * runs at that moment. After the limit of a test, the supervisor ends the cluster of that test, and a client of that
 * test with no listener fails the test that runs then. The error reaches the caller through the statement, so the
 * listener does nothing.
 */
export function clientWithErrorListener(config: pg.ClientConfig): pg.Client {
  const client = new pg.Client(config);
  client.on("error", () => undefined);
  return client;
}

export async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port ?? 0;
  await server.stop(true);
  if (port === 0) throw new Error("the system gave no free port");
  return port;
}

/** The directory of the PostgreSQL server binaries of this machine. Null when the machine has none. */
export function postgresBinDir(): string | null {
  const override = process.env.SPIKE_PG_BIN;
  if (override) return override;
  const root = "/usr/lib/postgresql";
  if (!existsSync(root)) return null;
  const versions = readdirSync(root).sort((a, b) => Number(a) - Number(b));
  for (const version of versions.reverse()) {
    const dir = join(root, version, "bin");
    if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "postgres"))) return dir;
  }
  return null;
}

/** The connection URL of the test server in `TEST_DATABASE_URL`. Empty when the variable is empty. */
function serverFromEnvironment(): string {
  return process.env.TEST_DATABASE_URL?.trim() ?? "";
}

/** The URL for an error message. The password is not shown. */
function displayUrl(url: URL): string {
  if (url.password) url.password = "***";
  return url.toString();
}

/**
 * Checks the URL of the test server and returns it.
 *
 * The server must be on this machine, because the test creates and drops a database on it. `pg`
 * takes the host from the URL, from the `host` parameter of the URL, or from `PGHOST`. The check
 * reads the host from `pg`, so none of the three can point to another host.
 */
function checkServerUrl(connectionString: string): URL {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(`${SERVER_VARIABLE} is not a connection URL. Use postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(`${SERVER_VARIABLE} must start with postgresql://`);
  }
  const { host } = new pg.Client({ connectionString });
  const local = String(host).split(",").every((entry) => LOCAL_HOSTS.has(entry.trim()) || entry.trim().startsWith("/"));
  if (!local) {
    throw new Error(`The spike creates and drops a private database, so the test server must be local: ${displayUrl(url)}`);
  }
  return url;
}

/**
 * Waits until the server accepts a connection, and returns the client of that connection. Each attempt ends after
 * 2 seconds without an answer, so the wait tries again until `timeoutMs` passed. `stopped` returns the reason why
 * the server ended. A postmaster that ended cannot accept a connection later, so the wait stops at once.
 */
async function waitForServer(connectionString: string, timeoutMs: number, stopped?: () => string | undefined): Promise<pg.Client> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = new Error(`PostgreSQL did not accept a connection in ${timeoutMs} ms`);
  while (Date.now() < deadline) {
    const client = clientWithErrorListener({ connectionString, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      return client;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => {});
      const reason = stopped?.();
      if (reason) throw new Error(reason, { cause: error });
      await sleep(100);
    }
  }
  throw new Error(`PostgreSQL is not ready: ${String(lastError)}`, { cause: lastError });
}

/** The last lines of the log of a postmaster. */
function logTail(path: string): string {
  const text = existsSync(path) ? readFileSync(path, "utf8").trimEnd() : "";
  return text ? text.split("\n").slice(-LOG_TAIL_LINES).join("\n") : "(the log is empty)";
}

/** A throwaway cluster under its supervisor. `stop()` ends each process of the cluster and removes its directory. */
interface OwnCluster {
  adminUrl: string;
  stop(): Promise<void>;
}

/** Stops a server that runs from `dataDir` and removes the directory, when the marker matches. */
function stopClusterAtPath(dir: string, dataDir: string, prefix: string): void {
  const marker = join(dir, MARKER);
  if (!existsSync(marker) || readFileSync(marker, "utf8").trim() !== prefix) return;
  const pidFile = join(dataDir, "postmaster.pid");
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8").split("\n")[0]);
    const cmdline = `/proc/${pid}/cmdline`;
    if (Number.isInteger(pid) && pid > 1 && existsSync(cmdline) && readFileSync(cmdline).includes(dataDir)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // The server already stopped.
      }
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && existsSync(`/proc/${pid}`)) {
        sleepSync(50);
      }
      try {
        if (existsSync(`/proc/${pid}`)) process.kill(pid, "SIGKILL");
      } catch {
        // The server already stopped.
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Starts a throwaway cluster under its own directory. `name` tells the clusters of test files apart. The cluster
 * listens on `127.0.0.1` only. The result has the cluster and the client of the first connection that it accepted.
 * When the cluster does not start, its processes stop, its directory goes, and the error has the last lines of
 * the log of the postmaster.
 *
 * The postmaster runs under a supervisor, `pg-supervisor.ts`. The supervisor also stops the cluster and removes its
 * directory when a test ends at its limit, or when this process ends before `stop`.
 */
async function startOwnCluster(
  prefix: string,
  logDir: string,
  name: string,
  readyTimeoutMs: number,
): Promise<{ cluster: OwnCluster; client: pg.Client }> {
  const bin = postgresBinDir();
  if (!bin) {
    throw new Error(
      "The Absurd coordinator spike needs PostgreSQL. Set TEST_DATABASE_URL to a local test server, " +
        "or install the PostgreSQL server binaries (for example /usr/lib/postgresql/16/bin).",
    );
  }
  const dir = join(logDir, `${name}-pg`);
  const dataDir = join(dir, "data");
  stopClusterAtPath(dir, dataDir, prefix);
  // `stopClusterAtPath` removed the directory of an earlier run of this operation. A directory that is still there
  // has no marker of this operation, so the helper must leave it there.
  const directoryToKeep = existsSync(dir);

  registerCleanup(
    `${name}-pg`,
    `
_absurd_pg_dir=${sh(dir)}
_absurd_pg_data=${sh(dataDir)}
_absurd_pg_prefix=${sh(prefix)}
_absurd_pg_marker="$_absurd_pg_dir/${MARKER}"
# The directory belongs to this operation only when its marker has the resource prefix.
if [ -f "$_absurd_pg_marker" ] && [ "$(cat "$_absurd_pg_marker")" = "$_absurd_pg_prefix" ]; then
  if [ -f "$_absurd_pg_data/postmaster.pid" ]; then
    _absurd_pg_pid="$(head -n 1 "$_absurd_pg_data/postmaster.pid")"
    if [ -n "$_absurd_pg_pid" ] && [ -e "/proc/$_absurd_pg_pid/cmdline" ] && grep -q -a -F -- "$_absurd_pg_data" "/proc/$_absurd_pg_pid/cmdline"; then
      kill "$_absurd_pg_pid" 2>/dev/null || true
      _absurd_pg_wait=0
      while [ "$_absurd_pg_wait" -lt 50 ] && [ -e "/proc/$_absurd_pg_pid" ]; do
        sleep 0.2
        _absurd_pg_wait=$((_absurd_pg_wait + 1))
      done
      kill -9 "$_absurd_pg_pid" 2>/dev/null || true
    fi
  fi
  rm -rf -- "$_absurd_pg_dir"
fi
`,
  );

  mkdirSync(dir, { recursive: true });
  // The supervisor starts before `initdb`: a process of Bun needs about 10 milliseconds to install its handlers for
  // signals, and `initdb` gives it that time. So a test that ends at its limit while the cluster starts meets a
  // supervisor that can stop the cluster and remove its directory. When the limit ends during `initdb`, Bun ends
  // `initdb` and the supervisor, and the helper removes the directory below.
  // The supervisor gets no output stream of this process. A tool that reads the output of a test through a pipe
  // waits until each process with that pipe ends, and the supervisor can still stop its cluster after Bun exits.
  // Its error output comes to this process, for the error of a cluster that does not start.
  const supervisor = fork(SUPERVISOR, [dir], { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  supervisor.stderr?.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-2_000);
  });
  let stopped: string | undefined;
  let cleanupError: string | undefined;
  supervisor.on("message", (status: ClusterStatus) => {
    if ("stopped" in status) stopped = status.stopped;
    else cleanupError = status.cleanupError;
  });
  supervisor.once("error", (error) => {
    stopped = `PostgreSQL did not start: ${error.message}`;
  });
  const exited = new Promise<number | null>((resolve) => {
    supervisor.once("close", (code, signal) => {
      const how = `PostgreSQL supervisor stopped with ${signal ? `signal ${signal}` : `exit status ${code}`}.`;
      stopped ??= code === 0 || !stderr.trim() ? how : `${how}\n${stderr.trim()}`;
      resolve(code);
    });
  });

  const init = spawnSync(
    join(bin, "initdb"),
    ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-sync", "--no-locale", "-E", "UTF8"],
    { encoding: "utf8" },
  );
  if (init.status !== 0) {
    // No postmaster will start, so the supervisor has nothing to stop.
    supervisor.kill("SIGINT");
    if (!directoryToKeep) rmSync(dir, { recursive: true, force: true });
    // The status is null when the program could not start. `error` then has the reason.
    const reason = `${init.stderr ?? ""}${init.error?.message ?? ""}`;
    throw new Error(`initdb failed with status ${init.status}: ${reason}`.slice(0, 2_000));
  }
  writeFileSync(join(dir, "initdb.log"), `${init.stdout ?? ""}${init.stderr ?? ""}`);
  // The port must stay free until the postmaster binds it, so the helper chooses it after `initdb`.
  const port = await freePort();
  const log = join(dir, "postgres.log");
  // The supervisor removes the directory of the cluster at its end. It starts the postmaster after this marker,
  // which says that the directory belongs to this operation.
  writeFileSync(join(dir, MARKER), `${prefix}\n`);
  const cluster: OwnCluster = {
    adminUrl: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    async stop() {
      // The exit status 0 of the supervisor says that it removed the directory. Each other status says that the
      // helper must stop a server that stays and remove the directory.
      if (supervisor.connected) supervisor.kill("SIGINT");
      const code = await exited;
      if (cleanupError) throw new Error(cleanupError);
      if (code !== 0) stopClusterAtPath(dir, dataDir, prefix);
    },
  };
  try {
    const start: ClusterStart = {
      command: join(bin, "postgres"),
      args: [
        "-D",
        dataDir,
        "-p",
        String(port),
        "-c",
        "listen_addresses=127.0.0.1",
        // The cluster has no Unix socket, so its directory can have a long path.
        "-c",
        "unix_socket_directories=",
        "-c",
        "fsync=off",
        "-c",
        "synchronous_commit=off",
        "-c",
        `max_connections=120`,
      ],
      log,
      forceAfterMs: STOP_MS,
    };
    supervisor.send(start);
    const client = await waitForServer(cluster.adminUrl, readyTimeoutMs, () => stopped);
    return { cluster, client };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const tail = logTail(log);
    await cluster.stop();
    throw new Error(`The throwaway PostgreSQL cluster does not start. ${reason}\nLast lines of the log of the postmaster:\n${tail}`, {
      cause: error,
    });
  }
}

async function withAdmin<T>(adminUrl: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  // The timeout stops a wait on a server that stopped. The cleanup of an interrupted test uses it.
  const client = clientWithErrorListener({ connectionString: adminUrl, connectionTimeoutMillis: ADMIN_CONNECT_MS });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function ownerOf(client: pg.Client, name: string): Promise<string | null> {
  const result = await client.query<{ owner: string | null }>(
    `select shobj_description(oid, 'pg_database') as owner from pg_database where datname = $1`,
    [name],
  );
  return result.rows[0]?.owner ?? null;
}

/**
 * The number of the sessions of clients that are open on the database `name`.
 *
 * A session leaves `pg_stat_activity` when its backend is near its end. From that moment, the backend ignores the
 * signal of `drop database`, so the drop sends no error to a client.
 */
async function sessionsOn(client: pg.Client, name: string): Promise<number> {
  const result = await client.query<{ sessions: number }>(
    `select count(*)::int as sessions from pg_stat_activity where datname = $1 and backend_type = 'client backend'`,
    [name],
  );
  return result.rows[0]?.sessions ?? 0;
}

/** Drops the private database `name` on a connection to its server, when the owner comment is `owner`. */
export async function dropPrivateDatabase(client: pg.Client, name: string, owner: string): Promise<void> {
  if ((await ownerOf(client, name)) === owner) await client.query(`drop database if exists "${name}" with (force)`);
}

/**
 * True when no PostgreSQL server answers at the address, so a private database there is out of
 * reach. A server that answers refuses with a code of five characters, for example `28P01`.
 */
export function isServerGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code);
}

/**
 * The cleanup block for a database on a server that stays up. An interrupted test leaves that
 * database. The block runs the drop entry, which needs Bun and no PostgreSQL client tool.
 */
function databaseCleanupBlock(adminUrl: string, name: string, owner: string): string {
  return `
# The database ${name} stays on the test server when a test stops before its end.
# The entry drops it only when the owner comment of the database names this operation.
_absurd_drop=${sh(DROP_ENTRY)}
if [ -f "$_absurd_drop" ]; then
  command -v bun >/dev/null 2>&1 || export PATH="\${HOME:-}/.bun/bin:$PATH"
  bun "$_absurd_drop" --server ${sh(adminUrl)} --database ${sh(name)} --owner ${sh(owner)} || true
fi
`;
}

/**
 * The statement that creates the database `name`. `serverVersion` is the number of `server_version_num`.
 *
 * PostgreSQL 15 and later write the template database to the write-ahead log with the strategy `wal_log`, so
 * they copy no file. The copy of the files forces checkpoints, and the statement waits for their end. A stall
 * of the disk makes that wait long. An older server has no strategy and copies the files.
 */
export function createDatabaseStatement(name: string, serverVersion: number): string {
  return serverVersion >= WAL_LOG_VERSION ? `create database "${name}" with strategy = wal_log` : `create database "${name}"`;
}

/** The number of the version of the server, for example 160015 for PostgreSQL 16.15. */
async function serverVersion(client: pg.Client): Promise<number> {
  const result = await client.query<{ version: number }>("select current_setting('server_version_num')::int as version");
  return result.rows[0].version;
}

/**
 * Makes the private database `name` on `client`, and ends the connection. A database of this operation that an
 * interrupted run left is replaced. A database of another operation stays, and the error says so.
 */
async function createDatabaseOn(client: pg.Client, name: string, owner: string): Promise<void> {
  try {
    const previous = await ownerOf(client, name);
    if (previous !== null) {
      if (previous !== owner) throw new Error(`database ${name} exists and belongs to another operation`);
      await client.query(`drop database "${name}" with (force)`);
    }
    await client.query(createDatabaseStatement(name, await serverVersion(client)));
    await client.query(`comment on database "${name}" is '${owner.replaceAll("'", "''")}'`);
    // The timings of the spike count the wakes of a coordinator. A commit that waits for its fsync
    // makes each wake as slow as the disk. The setting ends with the database.
    await client.query(`alter database "${name}" set synchronous_commit = off`);
  } finally {
    await client.end();
  }
}

/**
 * Creates a database with a name that starts with the resource prefix.
 *
 * The server is `options.serverUrl`, or else the server in `TEST_DATABASE_URL`. That server must be
 * on this machine. With a server, only the database is private, and `close` drops it. Without a
 * server, a throwaway PostgreSQL cluster starts under the temporary directory. Cleanup is
 * registered before each resource is created.
 *
 * `close` waits for the end of the sessions of the database before the drop, for `SESSIONS_END_MS` at
 * most. So a caller ends its pools and its connections first, and it can then call `close` at once.
 *
 * The helper waits `readyTimeoutMs`, or else `READY_MS`, for the first connection of the server or of the cluster.
 * The statements run on that connection.
 *
 * When a statement fails after the cluster started, the helper stops the cluster and removes its
 * directory. The error is the error of the statement.
 */
export async function createPrivateDatabase(options: PrivateDatabaseOptions = {}): Promise<PrivateDatabase> {
  const prefix = resourcePrefix();
  const name = `${prefix}_${options.suffix ?? "absurd"}`.slice(0, 63);
  const owner = `${OWNER}:${prefix}`;
  const readyMs = options.readyTimeoutMs ?? READY_MS;

  let cluster: OwnCluster | null = null;
  let adminUrl = options.serverUrl ?? serverFromEnvironment();
  let client: pg.Client;
  if (!adminUrl) {
    const started = await startOwnCluster(
      prefix,
      process.env.SPIKE_TMPDIR ?? process.env.TMPDIR ?? tmpdir(),
      name,
      readyMs,
    );
    cluster = started.cluster;
    adminUrl = cluster.adminUrl;
    client = started.client;
  } else {
    const server = checkServerUrl(adminUrl);
    registerCleanup(`${name}-db`, databaseCleanupBlock(adminUrl, name, owner));
    // The server can be a database container that started a moment ago. It can also be a server that runs and
    // accepts its first connection late, because the disk stalls.
    try {
      client = await waitForServer(adminUrl, readyMs);
    } catch (error) {
      throw new Error(
        `The test server ${displayUrl(server)} did not accept a connection in ${readyMs} ms. ` +
          `Start it, or unset ${SERVER_VARIABLE} so that the test starts a throwaway cluster from the PostgreSQL server binaries.`,
        { cause: error },
      );
    }
  }

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  // The statements run on the first connection that the server accepted. The helper opens no connection between
  // the wait and its statements, so a stall of the disk cannot delay a connection there.
  try {
    await createDatabaseOn(client, name, owner);
  } catch (error) {
    // No test receives this cluster, so its `close` cannot stop it. When the stop fails, the error of the
    // statement must stay the error of the helper. The cleanup block removes what stays.
    if (cluster) {
      await cluster.stop().catch((reason: unknown) => console.error(`cannot stop the cluster of ${name}: ${String(reason)}`));
    }
    throw error;
  }

  return {
    name,
    url: url.toString(),
    adminUrl,
    ownsServer: cluster !== null,
    async close() {
      await withAdmin(adminUrl, async (client) => {
        // A pool that ended can have sessions that are open on the database. The drop would end them with `57P01`.
        const deadline = Date.now() + SESSIONS_END_MS;
        while ((await sessionsOn(client, name)) > 0 && Date.now() < deadline) await sleep(SESSIONS_POLL_MS);
        await dropPrivateDatabase(client, name, owner);
      }).catch((error: unknown) => {
        if (!cluster) console.error(`cannot drop ${name}: ${String(error)}`);
      });
      if (cluster) await cluster.stop();
    },
  };
}

/** Applies the pinned Absurd schema to `database`. */
export async function applyAbsurdSchema(database: PrivateDatabase, schemaPath: string): Promise<void> {
  const client = clientWithErrorListener({ connectionString: database.url });
  await client.connect();
  try {
    await client.query(readFileSync(schemaPath, "utf8"));
    const version = await client.query<{ version: string }>("select absurd.get_schema_version() as version");
    if (version.rows[0].version !== "0.5.1") {
      throw new Error(`the schema reports version ${version.rows[0].version}, expected 0.5.1`);
    }
  } finally {
    await client.end();
  }
}
