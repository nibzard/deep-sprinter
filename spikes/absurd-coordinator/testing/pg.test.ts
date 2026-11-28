import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { createPrivateDatabase, freePort, postgresBinDir, type PrivateDatabase, type PrivateDatabaseOptions } from "./pg";
import { resourcePrefix } from "./resources";

const DROP_ENTRY = join(import.meta.dir, "drop-database.ts");
/** A server for the checks: the cluster of this file, or the server of `TEST_DATABASE_URL`. */
let server: PrivateDatabase;
/** The checks start Bun and wait for a server. */
const SLOW = 30_000;
/** A test network of RFC 5737. No server has this address. */
const OTHER_HOST = "192.0.2.1";
const OWNER_PREFIX = "looper-resource";

beforeAll(async () => {
  server = await createPrivateDatabase({ suffix: "harness" });
}, 60_000);

afterAll(async () => {
  if (server) await server.close();
}, 60_000);

/** Sets variables of the environment for `run`. Each value before is put back at the end. */
async function withEnvironment<T>(variables: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const before = Object.keys(variables).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(variables)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Gives `run` a new directory and removes it at the end. */
async function withScratch(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `${resourcePrefix()}_checks-`));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A connection to the server of this file. */
async function withServer(run: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: server.adminUrl, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await run(client);
  } finally {
    await client.end();
  }
}

/** The owner comment of a database. Null when the database does not exist. */
async function ownerComment(name: string): Promise<string | null> {
  let comment: string | null = null;
  await withServer(async (client) => {
    const result = await client.query<{ comment: string | null }>(
      `select shobj_description(oid, 'pg_database') as comment from pg_database where datname = $1`,
      [name],
    );
    comment = result.rows[0]?.comment ?? null;
  });
  return comment;
}

/** Makes a directory that has Bash and Bun as its only commands. */
function toolsWithoutPsql(dir: string): string {
  const bash = Bun.which("bash");
  if (!bash) throw new Error("bash is not on the path");
  mkdirSync(dir);
  symlinkSync(bash, join(dir, "bash"));
  symlinkSync(process.execPath, join(dir, "bun"));
  return dir;
}

/** Runs a command with that directory as its only path. No PostgreSQL client tool is reachable. */
async function runWithoutPsql(command: string[], path: string): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(command, {
    env: { PATH: path },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [output, code] = await Promise.all([
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join("")),
    proc.exited,
  ]);
  return { code, output };
}

describe("the private test database", () => {
  test("TEST_DATABASE_URL names the server, and the test refuses a server on another host", async () => {
    // Each form lets `pg` connect to another host. The check must stop it before a connection.
    const forms: [serverUrl: string, environment: Record<string, string | undefined>, error: RegExp][] = [
      [`postgresql://postgres:secret@${OTHER_HOST}:5432/postgres`, {}, /must be local: postgresql:\/\/postgres:\*\*\*@192\.0\.2\.1/],
      // The `host` parameter of the URL has priority over the host of the URL.
      [`postgresql://postgres@127.0.0.1:5432/postgres?host=${OTHER_HOST}`, {}, /must be local/],
      // A URL without a host makes `pg` read the host from `PGHOST`.
      ["postgresql:///postgres", { PGHOST: OTHER_HOST }, /must be local/],
      ["postgres", {}, /is not a connection URL/],
      ["socket:///var/run/postgresql?db=postgres", {}, /must start with postgresql:\/\//],
    ];
    for (const [serverUrl, environment, error] of forms) {
      const outcome: unknown = await withEnvironment({ TEST_DATABASE_URL: serverUrl, ...environment }, () =>
        createPrivateDatabase().then(
          async (database) => {
            // A cluster that a wrong check starts must stop.
            await database.close();
            return "created";
          },
          (reason: unknown) => reason,
        ),
      );
      expect(outcome, serverUrl).toBeInstanceOf(Error);
      expect((outcome as Error).message, serverUrl).toMatch(error);
    }
  }, SLOW);

  test("creates its database on the local server and drops it at the end", async () => {
    // Without the variable, this file started a cluster. With the variable, it used that server.
    expect(server.ownsServer).toBe(!process.env.TEST_DATABASE_URL?.trim());
    await withScratch((dir) =>
      withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
        const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "probe" });
        const url = new URL(probe.url);
        const admin = new URL(server.adminUrl);
        expect(probe.name).toBe(`${resourcePrefix()}_probe`);
        expect(probe.ownsServer).toBe(false);
        // The database URL is the server URL with the private database in its path.
        expect([url.username, url.host, url.pathname]).toEqual([admin.username, admin.host, `/${probe.name}`]);
        expect(await ownerComment(probe.name)).toBe(`${OWNER_PREFIX}:${resourcePrefix()}`);
        const client = new pg.Client({ connectionString: probe.url });
        await client.connect();
        try {
          expect((await client.query<{ name: string }>(`select current_database() as name`)).rows[0].name).toBe(probe.name);
          // The setting of the database ends each commit without a wait for the disk.
          expect((await client.query<{ synchronous_commit: string }>(`show synchronous_commit`)).rows[0].synchronous_commit).toBe(
            "off",
          );
        } finally {
          await client.end();
        }

        await probe.close();
        expect(await ownerComment(probe.name)).toBeNull();
        // A second call passes.
        await probe.close();
      }),
    );
  }, SLOW);

  test("keeps a database of another operation and replaces a database of this operation", async () => {
    const name = `${resourcePrefix()}_probe`;
    await withScratch((dir) =>
      withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
        await withServer(async (client) => {
          await client.query(`drop database if exists "${name}" with (force)`);
          await client.query(`create database "${name}"`);
          await client.query(`comment on database "${name}" is '${OWNER_PREFIX}:another-operation'`);
        });
        try {
          await expect(createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "probe" })).rejects.toThrow(/belongs to another operation/);
          expect(await ownerComment(name)).toBe(`${OWNER_PREFIX}:another-operation`);
          // A database with the owner of this operation stayed after an interrupted run.
          await withServer(async (client) => {
            await client.query(`comment on database "${name}" is '${OWNER_PREFIX}:${resourcePrefix()}'`);
          });
          const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "probe" });
          expect(await ownerComment(name)).toBe(`${OWNER_PREFIX}:${resourcePrefix()}`);
          await probe.close();
        } finally {
          await withServer(async (client) => {
            await client.query(`drop database if exists "${name}" with (force)`);
          });
        }
        expect(await ownerComment(name)).toBeNull();
      }),
    );
  }, SLOW);

  test("the registered cleanup drops the database of an interrupted test with Bun as its only tool", async () => {
    await withScratch(async (dir) => {
      const file = join(dir, "cleanup.sh");
      const bin = toolsWithoutPsql(join(dir, "bin"));
      // The check of the proof: the path has no PostgreSQL client tool.
      const lookup = await runWithoutPsql(["bash", "-c", "command -v psql"], bin);
      expect([lookup.code, lookup.output]).toEqual([1, ""]);
      await withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: file }, async () => {
        const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "probe" });
        // The test stops here without `close`, so its database stays on the server.
        const script = await Bun.file(file).text();
        expect(script).toContain(`# BEGIN ${probe.name}-db`);
        expect(script).not.toContain("psql");
        // Looper sources the file under `set -e`.
        const source = () => runWithoutPsql(["bash", "-e", "-c", '. "$1"', "bash", file], bin);
        expect((await source()).code).toBe(0);
        expect(await ownerComment(probe.name)).toBeNull();
        // The block must pass when its resource is gone.
        expect((await source()).code).toBe(0);

        // Looper stops the server of its checks before the cleanup. The entry then passes at once,
        // and it prints nothing.
        const closed = await freePort();
        const entry = (serverUrl: string) =>
          runWithoutPsql(["bun", "run", DROP_ENTRY, "--server", serverUrl, "--database", "absurd_none", "--owner", `${OWNER_PREFIX}:none`], bin);
        const stopped = await entry(`postgresql://postgres@127.0.0.1:${closed}/postgres`);
        expect([stopped.code, stopped.output]).toEqual([0, ""]);

        // A server that refuses the credentials is running, so the entry must report the database.
        const refusedUrl = new URL(server.adminUrl);
        refusedUrl.password = "not-the-password";
        const refused = new pg.Client({ connectionString: refusedUrl.toString(), connectionTimeoutMillis: 10_000 });
        const refusesPassword = await refused.connect().then(
          () => false,
          (error: unknown) => (error as { code?: string }).code === "28P01",
        );
        await refused.end().catch(() => {});
        if (refusesPassword) {
          const reported = await entry(refusedUrl.toString());
          expect(reported.code).toBe(1);
          expect(reported.output).toContain("cannot drop the private database absurd_none: password authentication failed");
        }
        await probe.close();
      });
    });
  }, SLOW);
});

/** True when the machine has the PostgreSQL server binaries for a new cluster. */
const HAS_SERVER_BINARIES = postgresBinDir() !== null;

/** An `initdb` that makes only the directory of the data. */
const INITDB_THAT_MAKES_DIRECTORY = '#!/usr/bin/env bash\nmkdir -p -- "$2"\n';

/** An `initdb` that fails with a message. */
const INITDB_THAT_FAILS = '#!/usr/bin/env bash\necho "initdb: error: the fake initdb fails" >&2\nexit 1\n';

/** A postmaster that stops at its start, as PostgreSQL does after a FATAL error. It writes 30 lines to its log first. */
const POSTMASTER_THAT_STOPS = `#!/usr/bin/env bash
for line in {1..30}; do echo "LOG:  line $line"; done
echo "FATAL:  the fake postmaster cannot start"
exit 1
`;

/**
 * A postmaster that never accepts a connection. Its children stand for the processes of a cluster, and each has
 * `marker` in its command line. SIGINT is a fast shutdown: the postmaster stops each child before it stops.
 */
function postmasterThatWaits(marker: string): string {
  return `#!/usr/bin/env bash
echo "LOG:  the fake postmaster waits"
for child in 1 2 3; do
  exec -a "${marker}" sleep 30 < /dev/null > /dev/null 2>&1 &
  children+=($!)
done
sleep 30 &
waiter=$!
trap 'kill "$waiter" "\${children[@]}" 2> /dev/null; wait; exit 130' INT
wait "$waiter"
`;
}

/** The variables that make the helper start a cluster from the programs in `bin` under `root`. */
function ownClusterEnvironment(bin: string, root: string, cleanup: string): Record<string, string | undefined> {
  return { TEST_DATABASE_URL: undefined, SPIKE_PG_BIN: bin, SPIKE_TMPDIR: root, LOOPER_RESOURCE_CLEANUP_FILE: cleanup };
}

/** The processes that have `text` in their command line. */
function processesWith(text: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`).includes(text)) found.push(Number(entry));
    } catch {
      // The process ended during the read.
    }
  }
  return found;
}

/** Calls `createPrivateDatabase`. The result is its error, or `created` when it makes a database. */
function attempt(options: PrivateDatabaseOptions): Promise<Error | "created"> {
  return createPrivateDatabase(options).then(
    () => "created" as const,
    (error: unknown) => error as Error,
  );
}

interface ClusterState {
  dataDirectory: string;
  socketDirectories: string;
  address: string;
  port: number;
  /** The files of a Unix socket in the directory of the cluster. */
  sockets: string[];
  /** Each process of the cluster but the postmaster. `pg_stat_activity` lists the child processes of the postmaster. */
  processes: number[];
}

/** Reads the state of the cluster at `url` through one connection. */
async function readClusterState(url: string): Promise<ClusterState> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const server = (
      await client.query<{ data_directory: string; unix_socket_directories: string; address: string; port: number }>(
        `select current_setting('data_directory') as data_directory, current_setting('unix_socket_directories') as unix_socket_directories,
          host(inet_server_addr()) as address, inet_server_port() as port`,
      )
    ).rows[0];
    const processes = (await client.query<{ pid: number }>("select pid from pg_stat_activity")).rows.map((row) => row.pid);
    return {
      dataDirectory: server.data_directory,
      socketDirectories: server.unix_socket_directories,
      address: server.address,
      port: server.port,
      sockets: readdirSync(dirname(server.data_directory)).filter((entry) => entry.startsWith(".s.")),
      processes,
    };
  } finally {
    await client.end();
  }
}

/** Gives `run` a directory with the fake `programs` of a cluster and a new directory for the cluster. */
async function withFakeCluster(scratch: string, programs: { initdb?: string; postgres?: string }, run: (bin: string, root: string) => Promise<void>): Promise<void> {
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  for (const [name, script] of Object.entries(programs)) writeFileSync(join(bin, name), script, { mode: 0o755 });
  const root = join(scratch, "tmp");
  mkdirSync(root);
  await withEnvironment(ownClusterEnvironment(bin, root, join(scratch, "cleanup.sh")), () => run(bin, root));
}

describe("the throwaway cluster", () => {
  test.skipIf(!HAS_SERVER_BINARIES)(
    "starts without a Unix socket under a path of 250 characters or more, and stops each process at the end",
    async () => {
      // A Unix socket path has a limit of 107 bytes. A cluster with a socket does not start under a longer path.
      await withScratch(async (scratch) => {
        const long = join(scratch, `${resourcePrefix()}_long`, "l".repeat(200), "o".repeat(60));
        mkdirSync(long, { recursive: true });
        expect(long.length).toBeGreaterThanOrEqual(250);
        await withEnvironment(
          { TEST_DATABASE_URL: undefined, SPIKE_TMPDIR: long, LOOPER_RESOURCE_CLEANUP_FILE: join(scratch, "cleanup.sh") },
          async () => {
            const database = await createPrivateDatabase({ suffix: "long" });
            let state: ClusterState;
            try {
              state = await readClusterState(database.url);
            } finally {
              await database.close();
            }
            const url = new URL(database.url);
            expect(database.ownsServer).toBe(true);
            expect(state.dataDirectory.startsWith(`${realpathSync(long)}/`)).toBe(true);
            // The test connects through 127.0.0.1, because the cluster has no Unix socket.
            expect(url.hostname).toBe("127.0.0.1");
            expect([state.address, String(state.port)]).toEqual(["127.0.0.1", url.port]);
            expect([state.socketDirectories, state.sockets]).toEqual(["", []]);
            // The cluster stopped: each of its processes ended, and its directory is gone.
            expect(state.processes.length).toBeGreaterThan(1);
            expect(state.processes.filter((pid) => existsSync(`/proc/${pid}`))).toEqual([]);
            expect(existsSync(dirname(state.dataDirectory))).toBe(false);
          },
        );
      });
    },
    // A real cluster needs the time of `initdb`, and the disk of the machine stalls at times.
    60_000,
  );

  test("when initdb fails, the helper removes its directory and the error has the reason", async () => {
    // `initdb` fails with a message, or the program is missing.
    const cases: [programs: { initdb?: string }, error: RegExp][] = [
      [{ initdb: INITDB_THAT_FAILS }, /initdb failed with status 1: initdb: error: the fake initdb fails/],
      [{}, /initdb failed with status null: ENOENT/],
    ];
    for (const [programs, error] of cases) {
      await withScratch((scratch) =>
        withFakeCluster(scratch, programs, async (_bin, root) => {
          const outcome = await attempt({ suffix: "initdb" });
          expect(outcome, JSON.stringify(programs)).toBeInstanceOf(Error);
          expect((outcome as Error).message, JSON.stringify(programs)).toMatch(error);
          expect(readdirSync(root), JSON.stringify(programs)).toEqual([]);
        }),
      );
    }
  }, SLOW);

  test("when the postmaster stops at its start, the helper removes its directory and the error has the last lines of the log", async () => {
    await withScratch((scratch) =>
      withFakeCluster(scratch, { initdb: INITDB_THAT_MAKES_DIRECTORY, postgres: POSTMASTER_THAT_STOPS }, async (_bin, root) => {
        const outcome = await attempt({ suffix: "stops" });
        expect(outcome).toBeInstanceOf(Error);
        const error = (outcome as Error).message;
        // The helper does not wait for the time limit, because the postmaster ended.
        expect(error).toContain("The throwaway PostgreSQL cluster does not start. PostgreSQL stopped at its start with exit status 1.");
        expect(error).toContain("Last lines of the log of the postmaster:\n");
        expect(error.trimEnd().split("\n").at(-1)).toBe("FATAL:  the fake postmaster cannot start");
        expect(readdirSync(root)).toEqual([]);
      }),
    );
  }, SLOW);

  test("when the program of the postmaster is missing, the helper removes its directory and reports the error", async () => {
    await withScratch((scratch) =>
      withFakeCluster(scratch, { initdb: INITDB_THAT_MAKES_DIRECTORY }, async (_bin, root) => {
        const outcome = await attempt({ suffix: "missing" });
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toContain("PostgreSQL did not start: ENOENT");
        expect(readdirSync(root)).toEqual([]);
      }),
    );
  }, SLOW);

  test("when the postmaster is not ready in time, the helper stops each process of the cluster, removes its directory and reports the log", async () => {
    const marker = `${resourcePrefix()}_child_of_the_fake_postmaster`;
    await withScratch((scratch) =>
      withFakeCluster(scratch, { initdb: INITDB_THAT_MAKES_DIRECTORY, postgres: postmasterThatWaits(marker) }, async (bin, root) => {
        const outcome = await attempt({ suffix: "waits", readyTimeoutMs: 1_000 });
        expect(outcome).toBeInstanceOf(Error);
        const error = (outcome as Error).message;
        expect(error).toContain("The throwaway PostgreSQL cluster does not start. PostgreSQL is not ready: Error: connect ECONNREFUSED 127.0.0.1:");
        expect(error.trimEnd().split("\n").at(-1)).toBe("LOG:  the fake postmaster waits");
        expect(readdirSync(root)).toEqual([]);
        // The postmaster ended after its three children.
        expect(processesWith(bin)).toEqual([]);
        expect(processesWith(marker)).toEqual([]);
      }),
    );
  }, SLOW);

  test("when the directory of the cluster has the marker of another operation, the helper keeps it", async () => {
    await withScratch((scratch) =>
      withFakeCluster(scratch, { initdb: INITDB_THAT_FAILS }, async (_bin, root) => {
        // A directory of another operation, with data in it, so that `initdb` cannot use it.
        const dir = join(root, `${resourcePrefix()}_other-pg`);
        mkdirSync(join(dir, "data"), { recursive: true });
        writeFileSync(join(dir, "data", "PG_VERSION"), "16\n");
        writeFileSync(join(dir, "looper-resource-prefix"), "another-operation\n");

        const outcome = await attempt({ suffix: "other" });
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toMatch(/initdb failed with status 1: initdb: error: the fake initdb fails/);
        // The directory of the other operation is still there, with its data and its marker.
        expect(existsSync(join(dir, "data", "PG_VERSION"))).toBe(true);
        expect(readFileSync(join(dir, "looper-resource-prefix"), "utf8")).toBe("another-operation\n");
      }),
    );
  }, SLOW);
});
