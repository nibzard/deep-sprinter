import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { registerCleanup, resourcePrefix, sh } from "./resources";

/** A database that only this test process uses. `url` connects to it. */
export interface PrivateDatabase {
  name: string;
  url: string;
  /** The `postgres` database of the same server. It creates and drops `name`. */
  adminUrl: string;
  /** True when the test started the PostgreSQL server. */
  ownsServer: boolean;
  close(): Promise<void>;
}

export interface PrivateDatabaseOptions {
  /** A local test server to use instead of a new throwaway cluster. */
  serverUrl?: string;
  /** A suffix that tells databases of parallel test files apart. */
  suffix?: string;
}

const MARKER = "looper-resource-prefix";
const OWNER = "looper-resource";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port ?? 0;
  await server.stop(true);
  if (port === 0) throw new Error("the system gave no free port");
  return port;
}

function postgresBinDir(): string | null {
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

function isAdminUrlLocal(url: URL): boolean {
  if (!url.hostname) return true;
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

async function waitForServer(connectionString: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = new Error(`PostgreSQL did not accept a connection in ${timeoutMs} ms`);
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => {});
      await sleep(100);
    }
  }
  throw new Error(`PostgreSQL is not ready: ${String(lastError)}`, { cause: lastError });
}

interface OwnCluster {
  dir: string;
  dataDir: string;
  port: number;
  adminUrl: string;
  child: ChildProcess;
  pid: number;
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

async function startOwnCluster(prefix: string, logDir: string): Promise<OwnCluster> {
  const bin = postgresBinDir();
  if (!bin) {
    throw new Error(
      "The Absurd coordinator spike needs PostgreSQL. Set TEST_DATABASE_URL to a local test server, " +
        "or install the PostgreSQL server binaries (for example /usr/lib/postgresql/16/bin).",
    );
  }
  const dir = join(logDir, `${prefix}-pg`);
  const dataDir = join(dir, "data");
  stopClusterAtPath(dir, dataDir, prefix);

  registerCleanup(
    `${prefix}-absurd-pg`,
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
  const init = spawnSync(
    join(bin, "initdb"),
    ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-sync", "--no-locale", "-E", "UTF8"],
    { encoding: "utf8" },
  );
  writeFileSync(join(dir, "initdb.log"), `${init.stdout ?? ""}${init.stderr ?? ""}`);
  if (init.status !== 0) {
    throw new Error(`initdb failed with status ${init.status}: ${init.stderr ?? ""}`.slice(0, 2_000));
  }
  writeFileSync(join(dir, MARKER), `${prefix}\n`);

  const port = await freePort();
  const logFd = openSync(join(dir, "postgres.log"), "a");
  const child = spawn(
    join(bin, "postgres"),
    [
      "-D",
      dataDir,
      "-p",
      String(port),
      "-c",
      "listen_addresses=127.0.0.1",
      "-k",
      dir,
      "-c",
      "fsync=off",
      "-c",
      "synchronous_commit=off",
      "-c",
      `max_connections=120`,
    ],
    { stdio: ["ignore", logFd, logFd] },
  );
  closeSync(logFd);
  const adminUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;
  await waitForServer(adminUrl, 20_000);
  return { dir, dataDir, port, adminUrl, child, pid: child.pid ?? 0 };
}

/** Stops a server of this test and removes its directory. */
async function stopOwnCluster(cluster: OwnCluster): Promise<void> {
  const { child, pid } = cluster;
  if (pid && existsSync(`/proc/${pid}`)) {
    try {
      child.kill("SIGTERM");
    } catch {
      // The server already stopped.
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && existsSync(`/proc/${pid}`)) await sleep(25);
    try {
      if (existsSync(`/proc/${pid}`)) child.kill("SIGKILL");
    } catch {
      // The server already stopped.
    }
  }
  rmSync(cluster.dir, { recursive: true, force: true });
}

async function withAdmin<T>(adminUrl: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl });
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
 * Creates a database with a name that starts with the resource prefix.
 *
 * With a local server URL it creates only the database. Without one it starts a throwaway
 * PostgreSQL cluster under the temporary directory. Cleanup is registered before each resource
 * is created.
 */
export async function createPrivateDatabase(options: PrivateDatabaseOptions = {}): Promise<PrivateDatabase> {
  const prefix = resourcePrefix();
  const name = `${prefix}_${options.suffix ?? "absurd"}`.slice(0, 63);
  const owner = `${OWNER}:${prefix}`;

  let cluster: OwnCluster | null = null;
  let adminUrl = options.serverUrl;
  if (!adminUrl) {
    cluster = await startOwnCluster(prefix, process.env.SPIKE_TMPDIR ?? process.env.TMPDIR ?? tmpdir());
    adminUrl = cluster.adminUrl;
  } else if (!isAdminUrlLocal(new URL(adminUrl))) {
    throw new Error(`The spike creates and drops a private database, so the test server must be local: ${adminUrl}`);
  }

  // A database on a server that stays up is dropped by the cleanup script when the test cannot do it.
  // The cleanup of a throwaway cluster removes its databases with the directory.
  if (!cluster) {
    registerCleanup(
      `${prefix}-absurd-db`,
      `
if command -v psql >/dev/null 2>&1; then
  _absurd_db_owner="$(psql ${sh(adminUrl)} -Atc "select coalesce(shobj_description(oid,'pg_database'),'') from pg_database where datname='${name}'" 2>/dev/null || true)"
  if [ "$_absurd_db_owner" = ${sh(owner)} ]; then
    psql ${sh(adminUrl)} -Atc 'drop database if exists "${name}" with (force)' >/dev/null 2>&1 || true
  fi
fi
`,
    );
  }

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  await withAdmin(adminUrl, async (client) => {
    const previous = await ownerOf(client, name);
    if (previous !== null) {
      if (previous !== owner) throw new Error(`database ${name} exists and belongs to another operation`);
      await client.query(`drop database "${name}" with (force)`);
    }
    await client.query(`create database "${name}"`);
    await client.query(`comment on database "${name}" is '${owner.replaceAll("'", "''")}'`);
  });

  return {
    name,
    url: url.toString(),
    adminUrl,
    ownsServer: cluster !== null,
    async close() {
      await withAdmin(adminUrl, async (client) => {
        if ((await ownerOf(client, name)) === owner) await client.query(`drop database "${name}" with (force)`);
      }).catch((error: unknown) => {
        if (!cluster) console.error(`cannot drop ${name}: ${String(error)}`);
      });
      if (cluster) await stopOwnCluster(cluster);
    },
  };
}

/** Applies the pinned Absurd schema to `database`. */
export async function applyAbsurdSchema(database: PrivateDatabase, schemaPath: string): Promise<void> {
  const client = new pg.Client({ connectionString: database.url });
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
