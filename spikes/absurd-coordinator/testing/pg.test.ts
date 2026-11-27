import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createPrivateDatabase, freePort, type PrivateDatabase } from "./pg";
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
