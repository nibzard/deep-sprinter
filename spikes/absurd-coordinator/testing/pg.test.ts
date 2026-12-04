import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import pg from "pg";
import {
  applyAbsurdSchema,
  clientWithErrorListener,
  createDatabaseStatement,
  createPrivateDatabase,
  freePort,
  postgresBinDir,
  READY_MS,
  SESSIONS_END_MS,
  STALL_MS,
  STOP_MS,
  type PrivateDatabase,
  type PrivateDatabaseOptions,
} from "./pg";
import { registerCleanup, resourcePrefix, sh } from "./resources";

const DROP_ENTRY = join(import.meta.dir, "drop-database.ts");
/** The schema that `absurd-coordinator.test.ts` applies to its database. */
const SCHEMA = join(import.meta.dir, "..", "schema", "absurd-0.5.1.sql");
/** A server for the checks: the cluster of this file, or the server of `TEST_DATABASE_URL`. */
let server: PrivateDatabase;
/**
 * The servers that a hook before a test replaced, because they did not answer. A replaced server can still run: the
 * statement that tests it can get no answer in time. So the hook `afterAll` closes each of them.
 */
const replacedServers: PrivateDatabase[] = [];
/**
 * The environment of the process at the start of this file. The hook before each test puts it back.
 */
const ENVIRONMENT_AT_START: Record<string, string | undefined> = { ...process.env };
/** The function `Date.now` at the start of this file. A spy that a test left behind replaces it. */
const DATE_NOW_AT_START = Date.now;
/**
 * The number of times that the hook before a test put the environment back. A call of `withEnvironment` that began
 * before the last time belongs to a test that ended, so it must not put its values back.
 */
let environmentResets = 0;
/** The checks start Bun and wait for a server. */
const SLOW = 30_000;
/**
 * The time that the server of this file gets to accept a connection and to answer one statement before each test.
 * It is the time of one attempt of the helper. A server that runs answers in a few milliseconds. A server that
 * stopped refuses the connection at once, and a server that stops gives its error at once.
 */
const ANSWER_MS = 2_000;
/**
 * The time before a server that delays its answer gives it. It is longer than the 2 seconds of one attempt of the
 * helper, so at least one attempt fails before the server answers.
 */
const LATE_MS = 3_000;
/**
 * The factor of the clock of `Date.now` in the tests of the default wait. The wait of the helper reads that clock,
 * and the limit of a Bun test counts the time of the machine. A clock that runs 80 times as fast makes the default
 * wait of `READY_MS` pass in one second.
 */
const FAST_CLOCK = 80;
/**
 * The factor of the clock of `Date.now` in the test of the wait of `close`. That wait is `SESSIONS_END_MS`. Without
 * the wait, the drop sends its error to a session a few milliseconds after `close` began (3 and 4 milliseconds in
 * the runs of the check of the mutations on 2026-12-02). So the wait must be much longer than that on the clock of
 * the test. A clock that runs 8 times as fast makes the wait take 0.625 seconds.
 */
const SLOW_CLOCK = 8;
/**
 * The time for which a test holds the end messages of the clients of a pool while `close` runs. A helper that does
 * not wait drops the database 108 to 124 milliseconds after `close` began, and 85 to 263 milliseconds under 24 busy
 * processes on 8 cores (20 iterations each on 2026-12-02), so the test sees that drop.
 */
const HELD_MS = 500;

/**
 * The time that a fake `initdb` waits for the handler of SIGTERM of the supervisor before it sends that signal.
 * A process of Bun installs its handlers about 10 milliseconds after its start when the machine has no load, and
 * later under a load. The wait ends also when no handler came, so a supervisor without the handler gets the signal.
 */
const HANDLER_WAIT_MS = 10_000;

/**
 * The time limit of a test or of a hook with `statements` statements which create or drop a database.
 *
 * A long duration of one of these tests comes from a stall of the disk of the worker machine, and not from a
 * defect of the coordinator. Each `drop database` of a database that exists forces a checkpoint of PostgreSQL,
 * and the statement waits for the end of that checkpoint. On 2026-11-28 one checkpoint took 32.019 seconds, so
 * the limit of 30 seconds of the test ended it. Each statement now has 60 seconds, and the rest of the test has
 * `SLOW`. A test or a hook that calls `createPrivateDatabase` also has `READY_MS` in its limit, the wait for the
 * first connection of the server.
 */
const limitFor = (statements: number): number => SLOW + statements * STALL_MS;
/**
 * A test that starts a real cluster has the time of `initdb` and of the stop. The wait for the first connection of
 * the cluster is `READY_MS`.
 */
const REAL_CLUSTER_MS = 60_000;
/** A test network of RFC 5737. No server has this address. */
const OTHER_HOST = "192.0.2.1";
const OWNER_PREFIX = "looper-resource";

// The wait for the first connection of the server, and two statements: `create database`, and the `drop database`
// of a database that an interrupted run left.
beforeAll(async () => {
  server = await createPrivateDatabase({ suffix: "harness" });
}, READY_MS + limitFor(2));

// One statement: `drop database if exists` at `close`. A server that a hook replaced owns a cluster, so its `close`
// only stops that cluster.
afterAll(async () => {
  for (const replaced of replacedServers) await replaced.close().catch(() => undefined);
  if (server) await server.close();
}, limitFor(1));

/**
 * A test that ends at its limit leaves its state behind, and the tests after it must not fail for that state.
 *
 * Bun 1.4.4 sends SIGTERM to each child process of this file at the limit of a test, so the cluster of `beforeAll`
 * stops also. The body of the test goes on while the tests after it run, and no block `finally` of that test ran
 * yet. So this hook puts back the environment and the spies, and it gives the file a server that answers. On the
 * base revision, 5 of the 27 tests failed after one test ended at its limit, with no stall of the disk (T123,
 * 2026-12-03).
 *
 * The limit has the time for the statement that tests the server, and then the time of `beforeAll`: the wait for
 * the first connection, `initdb` and `create database`.
 */
beforeEach(async () => {
  putEnvironmentBack();
  // A test can leave a spy behind, for example a clock that runs fast. It changes the helper for the next test.
  mock.restore();
  if (!server) return;
  const next = await serverThatAnswers(server);
  if (next !== server) {
    replacedServers.push(server);
    server = next;
  }
}, ANSWER_MS + READY_MS + REAL_CLUSTER_MS + limitFor(1));

/**
 * Puts back the environment of the start of the file. Each call says that a new test began: a call of
 * `withEnvironment` that began before the last call belongs to a test that ended.
 */
function putEnvironmentBack(): void {
  environmentResets += 1;
  for (const name of Object.keys(process.env)) {
    if (!(name in ENVIRONMENT_AT_START)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(ENVIRONMENT_AT_START)) process.env[name] = value;
}

/**
 * True when the server at `adminUrl` accepts a connection and answers one statement in `ANSWER_MS`.
 */
async function answers(adminUrl: string): Promise<boolean> {
  const client = clientWithErrorListener({ connectionString: adminUrl, connectionTimeoutMillis: ANSWER_MS });
  try {
    await client.connect();
    await client.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * The server for the next test: `current` when it answers, or a new cluster. Only a cluster of this file stops at
 * the limit of a test, because its supervisor is a child process of this file. A server of `TEST_DATABASE_URL` is
 * not, so the function does not test it: when that server stopped, a new private database on it is no help.
 *
 * Each new cluster has a new name, so its start does not touch the directory of the cluster that stops.
 */
async function serverThatAnswers(current: PrivateDatabase): Promise<PrivateDatabase> {
  if (!current.ownsServer || (await answers(current.adminUrl))) return current;
  return createPrivateDatabase({ suffix: `harness-again-${replacedServers.length + 1}` });
}

/**
 * Sets variables of the environment for `run`. Each value before is put back at the end.
 *
 * When the hook before a test puts the environment back after the call began, this call puts nothing back. It
 * belongs to a test that ended at its limit, and the test that runs now has the environment.
 */
async function withEnvironment<T>(variables: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const before = Object.keys(variables).map((name) => [name, process.env[name]] as const);
  const resets = environmentResets;
  for (const [name, value] of Object.entries(variables)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    // No `return` in this block: a `return` in `finally` hides the error of `run`.
    if (resets === environmentResets) {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
}

/** Runs `run` with a clock of `Date.now` that runs `factor` times as fast. `realNow` reads the clock of the machine. */
async function withFastClock<T>(factor: number, run: (realNow: () => number) => Promise<T>): Promise<T> {
  const realNow = Date.now.bind(Date);
  const start = realNow();
  const clock = spyOn(Date, "now").mockImplementation(() => start + (realNow() - start) * factor);
  try {
    return await run(realNow);
  } finally {
    // Bun does not restore a spy at the end of a test.
    clock.mockRestore();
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

/** A promise that the test resolves by hand. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A connection to the server of this file. */
async function withServer(run: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = clientWithErrorListener({ connectionString: server.adminUrl, connectionTimeoutMillis: 10_000 });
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

/** The number of the sessions of clients that are open on the database `name`. */
async function sessionsOn(name: string): Promise<number> {
  let sessions = 0;
  await withServer(async (client) => {
    const result = await client.query<{ sessions: number }>(
      `select count(*)::int as sessions from pg_stat_activity where datname = $1 and backend_type = 'client backend'`,
      [name],
    );
    sessions = result.rows[0].sessions;
  });
  return sessions;
}

/** Calls `createPrivateDatabase`. The result has its database and the statements that the helper sent to the server. */
async function createRecordingStatements(options: PrivateDatabaseOptions): Promise<{ database: PrivateDatabase; statements: unknown[] }> {
  const spy = spyOn(pg.Client.prototype, "query");
  try {
    const database = await createPrivateDatabase(options);
    return { database, statements: spy.mock.calls.map(([statement]) => statement) };
  } finally {
    // Bun does not restore a spy at the end of a test.
    spy.mockRestore();
  }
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

/** A server that delays its answer. `serverThatDelaysItsAnswer` makes it. */
interface DelayedServer {
  /** The URL of the server of this file, with the port of the proxy. */
  url: string;
  /** The number of connections that arrived at the proxy. */
  connections(): number;
  /** From then on, the proxy gives an answer to each connection. Before that, it gives an answer to one connection. */
  answerAll(): void;
  close(): Promise<void>;
}

/**
 * A server that delays its answer: a proxy in front of the server of this file, at a new port. A connection that
 * arrives before `delayMs` passed gets no answer until that time. The proxy then gives an answer to one connection.
 * The helper runs its statements on the first connection that the server accepted, so the test fails when the
 * helper opens a second connection before `answerAll`.
 */
async function serverThatDelaysItsAnswer(serverUrl: string, delayMs: number): Promise<DelayedServer> {
  const target = new URL(serverUrl);
  const answersAfter = Date.now() + delayMs;
  const sockets = new Set<Socket>();
  let connections = 0;
  let answered = 0;
  let answerAll = false;
  const proxy = createServer((socket) => {
    connections += 1;
    // The client sends its first message at once. The proxy keeps that message until it connects the server. The
    // socket is in the flowing mode, so it ends when a client that gave up closes its side.
    const first: Buffer[] = [];
    const keep = (chunk: Buffer) => first.push(chunk);
    socket.on("data", keep);
    socket.on("close", () => sockets.delete(socket));
    // A client that ended its attempt can still cause an error of its socket. That error must not end the test.
    socket.on("error", () => undefined);
    sockets.add(socket);
    setTimeout(() => {
      // The client ended its attempt, because the server gave no answer in 2 seconds.
      if (socket.destroyed) return;
      if (answered > 0 && !answerAll) {
        socket.destroy();
        return;
      }
      answered += 1;
      socket.removeListener("data", keep);
      const upstream = connect({ host: target.hostname, port: Number(target.port) });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      for (const chunk of first) upstream.write(chunk);
      socket.pipe(upstream);
      upstream.pipe(socket);
    }, Math.max(0, answersAfter - Date.now()));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("The proxy has no port.");
  const url = new URL(serverUrl);
  url.port = String(address.port);
  return {
    url: url.toString(),
    connections: () => connections,
    answerAll: () => {
      answerAll = true;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => proxy.close(() => done()));
    },
  };
}

/** A server that holds the messages of its clients. `serverThatHoldsClientMessages` makes it. */
interface HoldingServer {
  /** The URL of the server of this file, with the port of the proxy. */
  url: string;
  /**
   * From then on, the proxy keeps each message that a client sends after the start of its session. So a client
   * that connects after `hold` connects all the same. The proxy also keeps the end of the connection of a client.
   */
  hold(): void;
  /** The number of messages and ends that the proxy keeps. */
  held(): number;
  /** Gives the server each message and each end that the proxy kept. */
  release(): void;
  /** Ends each connection of the proxy. A client of the proxy then sees the end of its connection. The proxy keeps nothing after that. */
  cut(): void;
  close(): Promise<void>;
}

/**
 * A stream between the server and a client. It calls `onReady` when the server ends the start of the session: it
 * sends `ReadyForQuery` (`Z`) for the first time. Before that, the client and the server authenticate the session,
 * and the client sends messages of that authentication.
 */
function untilFirstReadyForQuery(onReady: () => void): Transform {
  let rest = Buffer.alloc(0);
  let ready = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      this.push(chunk);
      rest = Buffer.concat([rest, chunk]);
      let position = 0;
      // Each message of the server has one byte for its type and four bytes for its length, which has those four.
      while (!ready && rest.length - position >= 5) {
        const length = rest.readUInt32BE(position + 1) + 1;
        if (rest.length - position < length) break;
        position += length;
        if (rest[position - length] === 0x5a) ready = true;
      }
      rest = rest.subarray(position);
      if (ready) onReady();
      done();
    },
  });
}

/**
 * A server that can hold the messages of its clients: a proxy in front of the server of this file, at a new port.
 * The server answers each client at once. After `hold`, the proxy keeps what each client sends after the start of
 * its session, until `release`. The start of a session ends when the server is ready for the first query of the
 * client. The server ends the session of a client when it reads the end message of that client. So a client whose
 * end message is kept has no connection in the list of its pool, but its session is open on the server.
 */
async function serverThatHoldsClientMessages(serverUrl: string): Promise<HoldingServer> {
  const target = new URL(serverUrl);
  const sockets = new Set<Socket>();
  const kept: Array<() => void> = [];
  let holding = false;
  // The side of the proxy stays open when a client ends its side. So the connection of a client ends only when the
  // server closes it, as it does when the session ends.
  const proxy = createServer({ allowHalfOpen: true }, (socket) => {
    // A client that ended its connection can still cause an error of its socket. That error must not end the test.
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    sockets.add(socket);
    let started = false;
    const upstream = connect({ host: target.hostname, port: Number(target.port) });
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => socket.destroy());
    sockets.add(upstream);
    const give = (forward: () => void) => (holding ? kept.push(forward) : forward());
    socket.on("data", (chunk: Buffer) => {
      if (started) give(() => upstream.write(chunk));
      else upstream.write(chunk);
    });
    socket.on("end", () => give(() => upstream.end()));
    upstream.pipe(untilFirstReadyForQuery(() => (started = true))).pipe(socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("The proxy has no port.");
  const url = new URL(serverUrl);
  url.port = String(address.port);
  return {
    url: url.toString(),
    hold: () => {
      holding = true;
    },
    held: () => kept.length,
    cut: () => {
      kept.length = 0;
      for (const socket of sockets) socket.destroy();
    },
    release: () => {
      holding = false;
      for (const forward of kept.splice(0)) forward();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => proxy.close(() => done()));
    },
  };
}

/** Waits until `holding` keeps at least one message or one end of a client. */
async function untilHeld(holding: HoldingServer): Promise<void> {
  const until = Date.now() + SLOW;
  while (holding.held() === 0 && Date.now() < until) await Bun.sleep(5);
  expect(holding.held()).toBeGreaterThan(0);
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

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  test("creates its database on the local server and drops it at the end", async () => {
    // Without the variable, this file started a cluster. With the variable, it used that server.
    expect(server.ownsServer).toBe(!process.env.TEST_DATABASE_URL?.trim());
    await withScratch((dir) =>
      withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
        const { database: probe, statements } = await createRecordingStatements({ serverUrl: server.adminUrl, suffix: "probe" });
        const url = new URL(probe.url);
        const admin = new URL(server.adminUrl);
        expect(probe.name).toBe(`${resourcePrefix()}_probe`);
        expect(probe.ownsServer).toBe(false);
        // The database URL is the server URL with the private database in its path.
        expect([url.username, url.host, url.pathname]).toEqual([admin.username, admin.host, `/${probe.name}`]);
        expect(await ownerComment(probe.name)).toBe(`${OWNER_PREFIX}:${resourcePrefix()}`);
        const client = clientWithErrorListener({ connectionString: probe.url });
        await client.connect();
        try {
          expect((await client.query<{ name: string }>(`select current_database() as name`)).rows[0].name).toBe(probe.name);
          // The setting of the database ends each commit without a wait for the disk.
          expect((await client.query<{ synchronous_commit: string }>(`show synchronous_commit`)).rows[0].synchronous_commit).toBe(
            "off",
          );
          // PostgreSQL 15 and later copy no file of the template database: the strategy is `wal_log`. The copy
          // of the files forces a checkpoint, and the statement waits for its end.
          const version = (await client.query<{ version: number }>(`select current_setting('server_version_num')::int as version`)).rows[0]
            .version;
          expect(statements).toContain(createDatabaseStatement(probe.name, version));
        } finally {
          await client.end();
        }

        await probe.close();
        expect(await ownerComment(probe.name)).toBeNull();
        // A second call passes.
        await probe.close();
      }),
    );
  }, READY_MS + limitFor(3));

  // Six statements: `drop database if exists` and `create database` of the test, `drop database` and
  // `create database` in the helper, and `drop database if exists` at `close` and in the `finally`.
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
  }, READY_MS + limitFor(6));

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` in the first run of the cleanup block.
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
        const refused = clientWithErrorListener({ connectionString: refusedUrl.toString(), connectionTimeoutMillis: 10_000 });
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
  }, READY_MS + limitFor(3));

  test("creates its database without a copy of the files of the template database on PostgreSQL 15 and later", () => {
    const name = `${resourcePrefix()}_probe`;
    expect(createDatabaseStatement(name, 150_000)).toBe(`create database "${name}" with strategy = wal_log`);
    expect(createDatabaseStatement(name, 170_012)).toBe(`create database "${name}" with strategy = wal_log`);
    // An older server has no strategy. It copies the files of the template database.
    expect(createDatabaseStatement(name, 140_017)).toBe(`create database "${name}"`);
  });

  test("the wait for the first connection has the time of the start of a server and of one stall of the disk", () => {
    expect(READY_MS).toBe(20_000 + STALL_MS);
  });

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`. The limit has `READY_MS`: the test does not shorten the wait.
  test("waits for a server that accepts its first connection late", async () => {
    const delayed = await serverThatDelaysItsAnswer(server.adminUrl, LATE_MS);
    try {
      await withScratch((dir) =>
        withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
          const started = Date.now();
          const database = await createPrivateDatabase({ serverUrl: delayed.url, suffix: "probe" });
          // The server gave no answer during the first attempt, so the helper tried again.
          expect(Date.now() - started).toBeGreaterThanOrEqual(LATE_MS);
          expect(delayed.connections()).toBeGreaterThan(1);
          expect(await ownerComment(database.name)).toBe(`${OWNER_PREFIX}:${resourcePrefix()}`);
          // The proxy gives no answer to a second connection, so the helper made the database on the first
          // connection that the server accepted. The `close` of the database opens a new connection.
          delayed.answerAll();
          await database.close();
          expect(await ownerComment(database.name)).toBeNull();
        }),
      );
    } finally {
      await delayed.close();
    }
  }, READY_MS + limitFor(3));

  test("a server that stays absent gives an error at the end of the wait, and the error says what to do", async () => {
    const port = await freePort();
    const serverUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;
    await withScratch((dir) =>
      withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
        const started = Date.now();
        const outcome = await attempt({ serverUrl, suffix: "probe", readyTimeoutMs: 1_000 });
        const elapsed = Date.now() - started;
        expect(outcome).toBeInstanceOf(Error);
        const error = outcome as Error;
        expect(error.message).toBe(
          `The test server ${serverUrl} did not accept a connection in 1000 ms. ` +
            "Start it, or unset TEST_DATABASE_URL so that the test starts a throwaway cluster from the PostgreSQL server binaries.",
        );
        expect(String(error.cause)).toContain(`PostgreSQL is not ready: Error: connect ECONNREFUSED 127.0.0.1:${port}`);
        // The helper tried until the end of the wait. Its last attempt can last 2 seconds more.
        expect(elapsed).toBeGreaterThanOrEqual(1_000);
        expect(elapsed).toBeLessThan(1_000 + 3_000);
      }),
    );
  }, SLOW);

  // The limit has no `READY_MS`: a clock that runs fast makes the wait short.
  test("with the default wait, a server that stays absent gives its error when that wait passed", async () => {
    const port = await freePort();
    const serverUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;
    await withFastClock(FAST_CLOCK, () =>
      withScratch((dir) =>
        withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
          const outcome = await attempt({ serverUrl, suffix: "probe" });
          expect(outcome).toBeInstanceOf(Error);
          // The server path of the helper has `READY_MS` as its default wait, and the error keeps its guidance.
          expect((outcome as Error).message).toBe(
            `The test server ${serverUrl} did not accept a connection in ${READY_MS} ms. ` +
              "Start it, or unset TEST_DATABASE_URL so that the test starts a throwaway cluster from the PostgreSQL server binaries.",
          );
        }),
      ),
    );
  }, SLOW);

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`.
  test("close waits for the end of the sessions of its database, so the drop gives no error to a pool that ended", async () => {
    const holding = await serverThatHoldsClientMessages(server.adminUrl);
    try {
      await withScratch((dir) =>
        withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
          const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "sessions" });
          // The end of a test that has a pool on its database: the pool ends, and then the database closes.
          const url = new URL(probe.url);
          url.port = new URL(holding.url).port;
          const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
          const errors: string[] = [];
          let ended = 0;
          pool.on("error", (error: Error & { code?: string }) => errors.push(String(error.code)));
          pool.on("remove", () => {
            ended += 1;
          });
          try {
            await Promise.all(Array.from({ length: 4 }, () => pool.query("select 1")));
            // The proxy keeps the end messages of the four clients. `pg-pool` resolves `end` all the same, and the
            // four sessions stay open on the server.
            holding.hold();
            await pool.end();
            expect(await sessionsOn(probe.name)).toBe(4);

            const closing = probe.close();
            // The sessions are open, so the database stays.
            const until = Date.now() + HELD_MS;
            while (Date.now() < until) {
              expect(await ownerComment(probe.name)).toBe(`${OWNER_PREFIX}:${resourcePrefix()}`);
              await Bun.sleep(20);
            }

            // The end messages reach the server. The sessions end, and the drop runs.
            holding.release();
            await closing;
            expect(await ownerComment(probe.name)).toBeNull();
            while (ended < 4 && Date.now() < until + SLOW) await Bun.sleep(10);
            // Each connection ended, and the drop gave an error to none of them.
            expect(ended).toBe(4);
            expect(errors).toEqual([]);
          } finally {
            holding.release();
            await pool.end().catch(() => undefined);
            await probe.close();
          }
        }),
      );
    } finally {
      await holding.close();
    }
  }, READY_MS + limitFor(3));

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and
  // `drop database` at `close`. The limit has no time for the wait of `close`: a clock that runs fast makes it short.
  test("a session that stays delays the drop by SESSIONS_END_MS at most, and the drop ends that session", async () => {
    await withScratch((dir) =>
      withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
        const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "probe" });
        // A connection that a test forgot to end. Its session stays open.
        const leaker = new pg.Client({ connectionString: probe.url });
        await leaker.connect();
        // After the error of the drop, the server closes the connection, and the client emits a second error.
        leaker.on("error", () => undefined);
        const killed = once(leaker, "error");
        try {
          let waited = 0;
          await withFastClock(SLOW_CLOCK, async (realNow) => {
            const started = realNow();
            const closing = probe.close();
            const [error] = await killed;
            waited = realNow() - started;
            expect((error as { code?: string }).code).toBe("57P01");
            await closing;
          });
          // The drop came when `SESSIONS_END_MS` passed, and not at once.
          expect(waited).toBeGreaterThanOrEqual(SESSIONS_END_MS / SLOW_CLOCK);
          // The error comes from the server, and the load of the machine can delay it.
          expect(waited).toBeLessThan((SESSIONS_END_MS * 10) / SLOW_CLOCK);
          expect(await ownerComment(probe.name)).toBeNull();
        } finally {
          await leaker.end().catch(() => undefined);
          await probe.close();
        }
      }),
    );
  }, READY_MS + limitFor(3));
});

// The two tests that follow need their order, which is the order of this file. The first leaves the state of a test
// that ended at its limit. The hook before the second must put that state back.
/** The end of the body of the first test. The test after it calls this, and it waits for what the call returns. */
let endOfTheBodyBefore: () => Promise<void> = async () => {};

describe("the tests after a test that ends at its limit", () => {
  test("a test that ends at its limit leaves its environment, its clock and its blocks finally behind", async () => {
    const stateIsThere = deferred();
    const bodyEnds = deferred();
    // The calls of the two helpers in that test: its body waits, and no block `finally` of it ran.
    const state = withEnvironment({ SPIKE_PG_BIN: "/of/the/test/before" }, () =>
      withFastClock(FAST_CLOCK, async () => {
        // The end of the body makes the blocks `finally` of the two helpers run.
        endOfTheBodyBefore = () => {
          bodyEnds.resolve();
          return state;
        };
        stateIsThere.resolve();
        await bodyEnds.promise;
      }),
    );
    await stateIsThere.promise;
    // The test ends here, as Bun ends a test at its limit. The state stays.
  });

  test("before each test after that, the hook puts the environment and the clock back, and the end of the body before does not undo the environment of this test", async () => {
    expect(process.env.SPIKE_PG_BIN).toBe(ENVIRONMENT_AT_START.SPIKE_PG_BIN);
    expect(Date.now).toBe(DATE_NOW_AT_START);
    await withEnvironment({ SPIKE_PG_BIN: "/of/the/test/now" }, async () => {
      // The body of the test before gets its turn again now, and its blocks `finally` run.
      await endOfTheBodyBefore();
      expect(process.env.SPIKE_PG_BIN).toBe("/of/the/test/now");
      expect(Date.now).toBe(DATE_NOW_AT_START);
    });
    expect(process.env.SPIKE_PG_BIN).toBe(ENVIRONMENT_AT_START.SPIKE_PG_BIN);
  });

  // The limit has the time of the hook before a test: the statement that tests the server, and then the start of a
  // cluster with its statement.
  test("the hook before a test keeps the server that answers, and it gives a new server for a cluster of this file that stopped", async () => {
    expect(await serverThatAnswers(server)).toBe(server);
    // Nothing listens at the port of a cluster that stopped. Only a cluster of this file can stop at the limit of
    // a test, so the server that stopped owns one.
    const stopped: PrivateDatabase = {
      ...server,
      adminUrl: `postgresql://postgres@127.0.0.1:${await freePort()}/postgres`,
      ownsServer: true,
    };
    const next = await serverThatAnswers(stopped);
    try {
      expect(next).not.toBe(stopped);
      // The new server has a new name. It is of the same kind as the server of this file: a cluster, or a database.
      expect([next.name === server.name, next.ownsServer === server.ownsServer]).toEqual([false, true]);
      expect(await answers(next.adminUrl)).toBe(true);
    } finally {
      // `stopped` is a copy of the server of this file, so its `close` must not run here.
      if (next !== stopped) await next.close();
    }
  }, ANSWER_MS + READY_MS + REAL_CLUSTER_MS + limitFor(1));

  // The five tests that follow end the connection of a client while a statement runs. The stop of a cluster does the
  // same to its clients: a client can see the end of its connection with no error message of the server before it.
  // `pg` gives an error to the statement, and the client emits the same error. A client with no listener for `error`
  // throws then, and Bun fails the test that runs at that moment.

  test("a client with a listener for error gives the error of the connection that ended to the statement that ran, and to nobody else", async () => {
    const holding = await serverThatHoldsClientMessages(server.url);
    try {
      const client = clientWithErrorListener({ connectionString: holding.url });
      await client.connect();
      holding.hold();
      const statement = client.query("select pg_sleep(30)");
      await untilHeld(holding);
      holding.cut();
      await expect(statement).rejects.toThrow("Connection terminated unexpectedly");
      await client.end();
    } finally {
      await holding.close();
    }
  }, SLOW);

  // The limit has `READY_MS` for the wait of the helper. The statement that the proxy keeps never reaches the server.
  test("when the server ends the connection while the helper creates a database, the helper gives the error to the caller and makes no database", async () => {
    const holding = await serverThatHoldsClientMessages(server.adminUrl);
    try {
      await withScratch((dir) =>
        withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
          holding.hold();
          const creating = attempt({ serverUrl: holding.url, suffix: "cut-create" });
          await untilHeld(holding);
          holding.cut();
          const outcome = await creating;
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toBe("Connection terminated unexpectedly");
          expect(await ownerComment(`${resourcePrefix()}_cut-create`)).toBeNull();
        }),
      );
    } finally {
      await holding.close();
    }
  }, READY_MS + SLOW);

  // Three statements: `create database`, the `drop database` of a database that an interrupted run left, and `drop
  // database` at the second `close`. The first `close` sends no statement to the server.
  test("when the server ends the connection while close drops the database, close reports the error and the database stays", async () => {
    const holding = await serverThatHoldsClientMessages(server.adminUrl);
    try {
      await withScratch((dir) =>
        withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
          const probe = await createPrivateDatabase({ serverUrl: holding.url, suffix: "cut-close" });
          const report = spyOn(console, "error").mockImplementation(() => undefined);
          try {
            holding.hold();
            const closing = probe.close();
            await untilHeld(holding);
            holding.cut();
            await closing;
            expect(report).toHaveBeenCalledTimes(1);
            expect(report.mock.calls[0][0]).toBe(`cannot drop ${probe.name}: Error: Connection terminated unexpectedly`);
          } finally {
            report.mockRestore();
            holding.release();
            await probe.close();
          }
        }),
      );
    } finally {
      await holding.close();
    }
  }, READY_MS + limitFor(3));

  // Two statements: `create database` and `drop database` at `close`.
  test("when the server ends the connection while the helper applies the schema, the helper gives the error to the caller", async () => {
    const holding = await serverThatHoldsClientMessages(server.adminUrl);
    try {
      await withScratch((dir) =>
        withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: join(dir, "cleanup.sh") }, async () => {
          const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "cut-schema" });
          try {
            const url = new URL(probe.url);
            url.port = new URL(holding.url).port;
            holding.hold();
            const applying = applyAbsurdSchema({ ...probe, url: url.toString() }, SCHEMA);
            await untilHeld(holding);
            holding.cut();
            await expect(applying).rejects.toThrow("Connection terminated unexpectedly");
          } finally {
            holding.release();
            await probe.close();
          }
        }),
      );
    } finally {
      await holding.close();
    }
  }, READY_MS + limitFor(2));

  // Two statements: `create database` and `drop database` at `close`. The statement of the entry never reaches the
  // server.
  test("the entry of the cleanup passes at once and prints nothing when the server ends its connection", async () => {
    const holding = await serverThatHoldsClientMessages(server.adminUrl);
    try {
      await withScratch(async (dir) => {
        const probe = await createPrivateDatabase({ serverUrl: server.adminUrl, suffix: "cut-entry" });
        try {
          const bin = toolsWithoutPsql(join(dir, "bin"));
          holding.hold();
          const entry = runWithoutPsql(
            [
              "bun",
              "run",
              DROP_ENTRY,
              "--server",
              holding.url,
              "--database",
              probe.name,
              "--owner",
              `${OWNER_PREFIX}:${resourcePrefix()}`,
            ],
            bin,
          );
          await untilHeld(holding);
          holding.cut();
          // The error has no code of the server, so the entry treats the server as one that stopped. The block of the
          // cleanup passes.
          expect(await entry).toEqual({ code: 0, output: "" });
        } finally {
          holding.release();
          await probe.close();
        }
      });
    } finally {
      await holding.close();
    }
  }, READY_MS + limitFor(2));

  test("registerCleanup makes the directory of a new cleanup file, and it refuses a cleanup file that is gone", async () => {
    await withScratch(async (dir) => {
      const file = join(dir, "made", "cleanup.sh");
      await withEnvironment({ LOOPER_RESOURCE_CLEANUP_FILE: file }, async () => {
        registerCleanup("first", "true");
        registerCleanup("first", "true");
        expect(readFileSync(file, "utf8").match(/# BEGIN first/g)).toHaveLength(1);
        // The directory of the file is gone, as it is after a test ended at its limit: a rule removed it, and the
        // variable of the environment still names the file in it. A new directory would keep each block that
        // follows, and no rule could remove it.
        rmSync(dirname(file), { recursive: true });
        expect(() => registerCleanup("second", "true")).toThrow(
          `The cleanup file ${file} is gone, so the cleanup of second is not registered.`,
        );
        expect(existsSync(dirname(file))).toBe(false);
      });
    });
  });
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

/** A postmaster that never accepts a connection. It has no child process, and SIGINT ends it at once. */
const POSTMASTER_THAT_SLEEPS = "#!/bin/sh\nexec sleep 60\n";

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
  const client = clientWithErrorListener({ connectionString: url });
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

/** The directory of the PostgreSQL server binaries of this machine. The tests that need it do not run without it. */
function serverBinaries(): string {
  const dir = postgresBinDir();
  if (!dir) throw new Error("This machine has no PostgreSQL server binaries.");
  return dir;
}

/** An `initdb` that is the `initdb` of this machine. */
function initdbOfTheMachine(): string {
  return `#!/usr/bin/env bash\nexec ${sh(join(serverBinaries(), "initdb"))} "$@"\n`;
}

/**
 * A postmaster for the checks of a statement that fails. The real postmaster of this machine runs behind a
 * script. The script writes the number of that postmaster to `record`, and then the name of each signal that
 * the script gets. The helper stops the script, and the script passes the signal to the postmaster.
 */
function postmasterThatRecords(record: string, before = ""): string {
  const log = sh(record);
  return `#!/usr/bin/env bash
${before}${sh(join(serverBinaries(), "postgres"))} "$@" &
postmaster=$!
echo "$postmaster" > ${log}
trap 'echo INT >> ${log}; kill -INT "$postmaster"' INT
trap 'echo TERM >> ${log}; kill -TERM "$postmaster"' TERM
# A signal ends the wait, so the script waits again for the end of the postmaster.
while kill -0 "$postmaster" 2> /dev/null; do wait "$postmaster"; done
`;
}

/**
 * Lines for a script of a postmaster that put a directory in the data directory of the cluster. The directory
 * permits no write, so no program of this user can remove its files. `$2` is the data directory, after `-D`.
 */
const DIRECTORY_THAT_PERMITS_NO_REMOVAL = 'mkdir -- "$2/stuck"\ntouch "$2/stuck/file"\nchmod 500 "$2/stuck"\n';

/**
 * The processes that have `dir` or a directory below it as their working directory, or `dir` in their command
 * line. Only the postmaster of a cluster has the directory of its data on its command line.
 */
function processesIn(dir: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      // The working directory of a process can be a directory that is gone.
      const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, "");
      if (cwd === dir || cwd.startsWith(`${dir}/`) || readFileSync(`/proc/${entry}/cmdline`).includes(dir)) found.push(Number(entry));
    } catch {
      // The process ended during the read, or another user owns it.
    }
  }
  return found;
}

/** The suffix that makes `create database` fail: it has a double quote. */
const SUFFIX_THAT_FAILS = 'probe"4';

/** Calls the helper with the suffix that fails. The error is the error of the statement. */
async function attemptThatFails(): Promise<void> {
  const outcome = await attempt({ suffix: SUFFIX_THAT_FAILS });
  expect(outcome).toBeInstanceOf(Error);
  // The helper added nothing to the error.
  expect((outcome as Error).message).toBe('syntax error at or near "4"');
  expect((outcome as { code?: string }).code).toBe("42601");
}

/**
 * A test file for a second process of Bun. Its hook `beforeAll` starts a cluster of its own, and it writes the
 * numbers of the processes of the cluster to `record`: the postmaster, and each process in `pg_stat_activity`.
 * `body` has the tests of the file and its other hooks.
 */
function fixtureThatStartsCluster(suffix: string, pidFile: string, record: string, body: string): string {
  return `
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import pg from ${JSON.stringify(import.meta.resolve("pg"))};
import { createPrivateDatabase } from ${JSON.stringify(join(import.meta.dir, "pg.ts"))};

let client;
beforeAll(async () => {
  const database = await createPrivateDatabase({ suffix: ${JSON.stringify(suffix)} });
  client = new pg.Client({ connectionString: database.url });
  // The cluster ends while the connection is open. That error must not end the file.
  client.on("error", () => {});
  await client.connect();
  const { rows } = await client.query("select pid from pg_stat_activity");
  const postmaster = Number(readFileSync(${JSON.stringify(pidFile)}, "utf8").split("\\n")[0]);
  writeFileSync(${JSON.stringify(`${record}.part`)}, JSON.stringify([postmaster, ...rows.map(({ pid }) => pid)]));
  renameSync(${JSON.stringify(`${record}.part`)}, ${JSON.stringify(record)});
}, ${READY_MS + REAL_CLUSTER_MS});

${body}
`;
}

/** Starts a second process of Bun on the test file `file`, with the arguments `args` of `bun test`. The file starts its cluster under `scratch`. */
function startSecondBun(scratch: string, file: string, args: string[]) {
  return Bun.spawn([process.execPath, "test", "--no-env-file", ...args, file], {
    // The file has no `TEST_DATABASE_URL`, so it starts a cluster of its own.
    env: {
      SPIKE_PG_BIN: serverBinaries(),
      SPIKE_TMPDIR: scratch,
      LOOPER_RESOURCE_PREFIX: resourcePrefix(),
      LOOPER_RESOURCE_CLEANUP_FILE: join(scratch, "cleanup.sh"),
    },
    stdout: "ignore",
    stderr: "pipe",
    timeout: READY_MS + REAL_CLUSTER_MS + SLOW,
  });
}

/** The directory of a cluster, when it is still there, and each process of the cluster that still runs. `recorded` has the numbers of its processes. */
function clusterLeftovers(dir: string, dataDir: string, recorded: number[]): { directory: boolean; processes: number[] } {
  return {
    directory: existsSync(dir),
    processes: [...new Set([...recorded.filter((pid) => existsSync(`/proc/${pid}`)), ...processesIn(dataDir)])],
  };
}

/** Sends SIGKILL to each process of `pids` that still runs. */
function endProcesses(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process ended.
    }
  }
}

/** Ends a cluster that a failed check left under `dataDir`. Only a process with that directory on its command line, or as its working directory, is part of the cluster. */
function endProcessesIn(dataDir: string): void {
  endProcesses(processesIn(dataDir));
}

/**
 * True when the record of the child in its own session says that it has a group of its own, and `dataDirectory`
 * as its working directory. `dataDirectory` is the path that the kernel reports, so it has no symbolic link.
 */
function isRecordOfAChildInItsOwnSession(record: string, dataDirectory: string): boolean {
  const [pid, group, directory] = existsSync(record) ? readFileSync(record, "utf8").trim().split(/\s+/) : [];
  return group === pid && directory === dataDirectory;
}

/**
 * Lines for a script of a fake postmaster. They start a process with the two properties of a child of a postmaster of
 * PostgreSQL: it is in a session and a group of its own, and its working directory is the directory of the data.
 * `marker` is its name. It writes its number, its group and its working directory to `record`. `$2` is the directory
 * of the data, after `-D`.
 */
function childInItsOwnSession(marker: string, record: string): string {
  return `( cd -- "$2" && exec setsid bash -c 'read -r _ _ _ _ group _ < "/proc/$$/stat"; echo "$$ $group $(pwd -P)" > ${sh(record)}; exec -a "$0" sleep 300' "${marker}" ) < /dev/null > /dev/null 2>&1 &
`;
}

/**
 * A postmaster that ignores its fast shutdown. Its children stand for the processes of a cluster, and each has
 * `marker` in its command line: three are in the group of the postmaster, and one is in a session of its own. The
 * last one writes its properties to `record`.
 */
function postmasterThatIgnoresFastShutdown(marker: string, record: string): string {
  return `#!/usr/bin/env bash
echo "LOG:  the fake postmaster ignores SIGINT"
trap '' INT
for child in 1 2 3; do
  exec -a "${marker}" sleep 300 < /dev/null > /dev/null 2>&1 &
done
${childInItsOwnSession(marker, record)}wait
`;
}

/**
 * A postmaster that stops on its fast shutdown, SIGINT, and leaves its children. They stand for processes of a
 * cluster that are in the group of the postmaster and that stay without it, and each has `marker` in its command
 * line. The postmaster writes `INT` to `record` when it gets that signal.
 */
function postmasterThatStopsAndLeavesChildren(marker: string, record: string): string {
  return `#!/usr/bin/env bash
echo "LOG:  the fake postmaster leaves its children"
for child in 1 2 3; do
  exec -a "${marker}" sleep 300 < /dev/null > /dev/null 2>&1 &
done
trap 'echo INT > ${sh(record)}; exit 130' INT
wait
`;
}

/**
 * Lines for a script of a fake `initdb`. They put the number of the supervisor of the cluster in `supervisor_pid`,
 * or an empty value when no supervisor runs. `$2` is the directory of the data. The command line of a supervisor
 * has the program of the supervisor and the directory of its cluster.
 */
const SUPERVISOR_PID = `supervisor=${sh(join(import.meta.dir, "pg-supervisor.ts"))}
cluster="$(dirname "$2")"
supervisor_pid=
for file in /proc/[0-9]*/cmdline; do
  program=; script=; argument=
  # The redirection of the error output comes first. A process can end between the listing and the open, and Bash
  # writes the error of that open to the error output that it has at that point. That error must not mix with the
  # message of the fake initdb, which the error of the helper has.
  { read -r -d '' program; read -r -d '' script; read -r -d '' argument; } 2> /dev/null < "$file"
  if [ "$script" = "$supervisor" ] && [ "$argument" = "$cluster" ]; then supervisor_pid="\${file#/proc/}"; supervisor_pid="\${supervisor_pid%/cmdline}"; fi
done
`;

/**
 * Lines for a script of a fake `initdb`. `catches_sigterm <pid>` is true when the process catches SIGTERM. The
 * mask `SigCgt` in `/proc/<pid>/status` has the bit 14 for that signal, from the moment that its handler is there.
 */
const CATCHES_SIGTERM = `catches_sigterm() {
  local name mask
  while read -r name mask; do
    if [ "$name" = SigCgt: ]; then [ $(( (0x$mask >> 14) & 1 )) = 1 ] && return 0; return 1; fi
  done 2> /dev/null < "/proc/$1/status"
  return 1
}
`;

/** An `initdb` that counts the supervisors of its cluster for up to 2 seconds, and then fails. `record` gets 1 when one runs, and 0 when none runs. */
function initdbThatCountsSupervisors(record: string): string {
  return `#!/usr/bin/env bash
for attempt in $(seq 1 100); do
  ${SUPERVISOR_PID}
  [ -n "$supervisor_pid" ] && break
  sleep 0.02
done
if [ -n "$supervisor_pid" ]; then echo 1 > ${sh(record)}; else echo 0 > ${sh(record)}; fi
echo "initdb: error: the fake initdb fails" >&2
exit 1
`;
}

/**
 * An `initdb` that makes the directory of the data and sends SIGTERM to the supervisor of its cluster. It ends when
 * the supervisor ended. It sends the signal only when the supervisor catches SIGTERM, or when no handler came in
 * `HANDLER_WAIT_MS`. `record` gets `handler` in the first case and `none` in the second.
 */
function initdbThatStopsSupervisor(record: string): string {
  return `#!/usr/bin/env bash
mkdir -p -- "$2"
for attempt in $(seq 1 100); do
  ${SUPERVISOR_PID}
  [ -n "$supervisor_pid" ] && break
  sleep 0.02
done
[ -z "$supervisor_pid" ] && exit 0
${CATCHES_SIGTERM}
# The supervisor catches SIGTERM only after its handlers are there. The signal comes after that moment.
caught=
for attempt in $(seq 1 $(( ${HANDLER_WAIT_MS} / 10 ))); do
  if catches_sigterm "$supervisor_pid"; then caught=1; break; fi
  sleep 0.01
done
if [ -n "$caught" ]; then echo handler > ${sh(record)}; else echo none > ${sh(record)}; fi
kill -TERM "$supervisor_pid"
# A process that ended has an empty command line.
for attempt in $(seq 1 100); do
  ${SUPERVISOR_PID}
  [ -z "$supervisor_pid" ] && exit 0
  sleep 0.02
done
exit 0
`;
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
    // The wait for the first connection of the cluster, and two statements: `create database` and `drop database`
    // at `close`.
    READY_MS + limitFor(2),
  );

  test.skipIf(!HAS_SERVER_BINARIES)(
    "waits for a cluster that accepts its first connection late",
    async () => {
      await withScratch(async (scratch) => {
        const record = join(scratch, "record");
        // The postmaster of the machine starts 3 seconds after the helper started its program. No process listens
        // at the port of the cluster before that, so the first attempts of the helper fail.
        await withFakeCluster(
          scratch,
          { initdb: initdbOfTheMachine(), postgres: postmasterThatRecords(record, `sleep ${LATE_MS / 1_000}\n`) },
          async (_bin, root) => {
            const started = Date.now();
            const database = await createPrivateDatabase({ suffix: "late" });
            try {
              expect(Date.now() - started).toBeGreaterThanOrEqual(LATE_MS);
              expect(database.ownsServer).toBe(true);
            } finally {
              await database.close();
            }
            // The cluster stopped, and its directory is gone.
            expect(readdirSync(root)).toEqual([]);
          },
        );
      });
    },
    // The wait for the first connection of the cluster, and two statements: `create database` and `drop database`
    // at `close`.
    READY_MS + limitFor(2),
  );

  test.skipIf(!HAS_SERVER_BINARIES)(
    "when a statement fails after the cluster started, the helper stops the cluster with a fast shutdown, removes its directory and reports the error",
    async () => {
      await withScratch(async (scratch) => {
        const record = join(scratch, "record");
        await withFakeCluster(scratch, { initdb: initdbOfTheMachine(), postgres: postmasterThatRecords(record) }, async (_bin, root) => {
          // The cluster started before the statement that fails.
          await attemptThatFails();
          // The helper asked for one fast shutdown, and it sent no other signal. The script passed the signal to
          // the postmaster.
          const [postmaster, ...signals] = readFileSync(record, "utf8").trimEnd().split("\n");
          expect(signals).toEqual(["INT"]);
          // The postmaster ended, with each process of the cluster, and the directory of the cluster is gone.
          expect(existsSync(`/proc/${postmaster}`)).toBe(false);
          expect(processesIn(realpathSync(root))).toEqual([]);
          expect(readdirSync(root)).toEqual([]);
        });
      });
    },
    // The wait for the first connection of the cluster is `READY_MS`, and `REAL_CLUSTER_MS` has the rest.
    READY_MS + REAL_CLUSTER_MS,
  );

  test.skipIf(!HAS_SERVER_BINARIES)(
    "when the helper cannot remove the directory of the cluster after a failed statement, the cluster stops and the error is still the error of the statement",
    async () => {
      await withScratch(async (scratch) => {
        const record = join(scratch, "record");
        const cluster = `${resourcePrefix()}_${SUFFIX_THAT_FAILS}-pg`;
        // The helper reports the removal that failed. The test takes its message.
        const report = spyOn(console, "error").mockImplementation(() => undefined);
        try {
          await withFakeCluster(
            scratch,
            { initdb: initdbOfTheMachine(), postgres: postmasterThatRecords(record, DIRECTORY_THAT_PERMITS_NO_REMOVAL) },
            async (_bin, root) => {
              try {
                await attemptThatFails();
                const [postmaster, ...signals] = readFileSync(record, "utf8").trimEnd().split("\n");
                expect(signals).toEqual(["INT"]);
                expect(existsSync(`/proc/${postmaster}`)).toBe(false);
                expect(processesIn(realpathSync(root))).toEqual([]);
                // The directory of the cluster stays, and the helper reported it.
                expect(readdirSync(root)).toEqual([cluster]);
                expect(report).toHaveBeenCalledTimes(1);
                expect(String(report.mock.calls[0][0])).toContain(`cannot stop the cluster of ${resourcePrefix()}_${SUFFIX_THAT_FAILS}`);
                expect(String(report.mock.calls[0][0])).toContain("EACCES");
              } finally {
                // The directory permits no removal. The end of the test removes it, also after an assertion that
                // failed: then the removal must not replace the error of the assertion.
                const stuck = join(root, cluster, "data", "stuck");
                if (existsSync(stuck)) chmodSync(stuck, 0o700);
              }
            },
          );
        } finally {
          report.mockRestore();
        }
      });
    },
    // The wait for the first connection of the cluster is `READY_MS`, and `REAL_CLUSTER_MS` has the rest.
    READY_MS + REAL_CLUSTER_MS,
  );

  test.skipIf(!HAS_SERVER_BINARIES)(
    "when a test ends at its limit, each process of the cluster ends and its directory is gone while Bun still runs",
    async () => {
      await withScratch(async (scratch) => {
        const dir = join(scratch, `${resourcePrefix()}_limit-pg`);
        const dataDir = join(dir, "data");
        const record = join(scratch, "processes.json");
        const finished = join(scratch, "finished");
        const fixture = join(scratch, "limit.test.ts");
        writeFileSync(
          fixture,
          fixtureThatStartsCluster("limit", join(dataDir, "postmaster.pid"), record, `
test("the body of this test never ends", async () => {
  try {
    void client.query("select pg_sleep(60)").catch(() => {});
    await new Promise(() => {});
  } finally {
    writeFileSync(${JSON.stringify(finished)}, "");
  }
}, 100);

// The other tests of the file end after the limit of the first test. Bun exits at their end.
test("the other tests of the file", async () => {
  await Bun.sleep(2000);
});
`),
        );
        const runner = startSecondBun(scratch, fixture, []);
        const output = new Response(runner.stderr).text();
        let exited = false;
        const ended = runner.exited.then((code) => {
          exited = true;
          return code;
        });
        try {
          const deadline = Date.now() + SLOW;
          while (!existsSync(record) && !exited && Date.now() < deadline) await Bun.sleep(25);
          const recorded: number[] = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : [];
          let state = clusterLeftovers(dir, dataDir, recorded);
          while ((state.directory || state.processes.length > 0) && !exited && Date.now() < deadline) {
            await Bun.sleep(25);
            state = clusterLeftovers(dir, dataDir, recorded);
          }
          // Bun sends SIGTERM to each process of the file at the limit of the test. The cluster ended on that
          // signal, and not at the exit of Bun.
          const endedWhileBunRuns = !exited;
          const [code, text] = await Promise.all([ended, output]);
          expect([code, existsSync(finished)]).toEqual([1, false]);
          expect(text).toContain("(fail) the body of this test never ends");
          expect(text).toContain("this test timed out after 100ms");
          expect(recorded.length).toBeGreaterThan(1);
          expect(recorded.every((pid) => Number.isInteger(pid) && pid > 1)).toBe(true);
          expect([endedWhileBunRuns, state]).toEqual([true, { directory: false, processes: [] }]);
        } finally {
          endProcessesIn(dataDir);
        }
      });
    },
    // The wait for the first connection of the cluster, the stop, and the two seconds of the second test of the
    // fixture. The cluster has no statement which creates or drops a database.
    READY_MS + REAL_CLUSTER_MS + 2 * SLOW,
  );

  // `bun test --bail` runs no hook `afterAll` when a test fails. So no code of the file stops its cluster. Bun exits,
  // and the supervisor loses its connection to the helper.
  test.skipIf(!HAS_SERVER_BINARIES)(
    "when Bun exits before the hook afterAll runs, each process of the cluster ends and its directory is gone",
    async () => {
      await withScratch(async (scratch) => {
        const dir = join(scratch, `${resourcePrefix()}_bail-pg`);
        const dataDir = join(dir, "data");
        const record = join(scratch, "processes.json");
        const afterAllRan = join(scratch, "after-all");
        const fixture = join(scratch, "bail.test.ts");
        writeFileSync(
          fixture,
          fixtureThatStartsCluster("bail", join(dataDir, "postmaster.pid"), record, `
test("a test that fails", () => {
  expect(1).toBe(2);
});

afterAll(() => {
  writeFileSync(${JSON.stringify(afterAllRan)}, "");
});
`),
        );
        const runner = startSecondBun(scratch, fixture, ["--bail"]);
        const output = new Response(runner.stderr).text();
        try {
          const [code, text] = await Promise.all([runner.exited, output]);
          expect(code).toBe(1);
          expect(text).toContain("Bailed out after 1 failure");
          // Bun ran no hook `afterAll`, so no code of the file stopped the cluster.
          expect(existsSync(afterAllRan)).toBe(false);
          const recorded: number[] = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : [];
          expect(recorded.length).toBeGreaterThan(1);
          const deadline = Date.now() + SLOW;
          let state = clusterLeftovers(dir, dataDir, recorded);
          while ((state.directory || state.processes.length > 0) && Date.now() < deadline) {
            await Bun.sleep(25);
            state = clusterLeftovers(dir, dataDir, recorded);
          }
          expect(state).toEqual({ directory: false, processes: [] });
        } finally {
          endProcessesIn(dataDir);
        }
      });
    },
    // The wait for the first connection of the cluster and the stop.
    READY_MS + REAL_CLUSTER_MS + SLOW,
  );

  test("when the postmaster ignores its fast shutdown, the helper ends each process of the cluster after the stop time and removes its directory", async () => {
    const marker = `${resourcePrefix()}_child_of_the_postmaster_that_ignores_sigint`;
    await withScratch(async (scratch) => {
      const childRecord = join(scratch, "child");
      // The path of the cluster has a symbolic link. The working directory that the kernel reports has no link.
      const real = join(scratch, "real");
      const link = join(scratch, "link");
      mkdirSync(real);
      symlinkSync(real, link);
      try {
        await withFakeCluster(
          link,
          { initdb: INITDB_THAT_MAKES_DIRECTORY, postgres: postmasterThatIgnoresFastShutdown(marker, childRecord) },
          async (_bin, root) => {
            const started = Date.now();
            const dataDirectory = join(realpathSync(root), `${resourcePrefix()}_ignores-pg`, "data");
            const outcome = await attempt({ suffix: "ignores", readyTimeoutMs: 200 });
            expect(outcome).toBeInstanceOf(Error);
            expect((outcome as Error).message).toContain("The throwaway PostgreSQL cluster does not start. PostgreSQL is not ready: Error: connect ECONNREFUSED 127.0.0.1:");
            // The helper gave the postmaster the stop time for its fast shutdown. The postmaster did not stop, so the
            // supervisor sent SIGKILL to its group. The child in its own session was not in that group: the supervisor
            // found it by its working directory, and it sent SIGKILL.
            expect(Date.now() - started).toBeGreaterThanOrEqual(STOP_MS);
            expect(isRecordOfAChildInItsOwnSession(childRecord, dataDirectory)).toBe(true);
            expect(processesWith(marker)).toEqual([]);
            expect(readdirSync(root)).toEqual([]);
          },
        );
      } finally {
        // A failed check can leave the fake postmaster and its children.
        endProcesses([...processesWith(marker), ...processesWith(join(link, "bin"))]);
      }
    });
  }, SLOW + STOP_MS);

  test("when the postmaster stops on its fast shutdown and a process of its group stays, the helper ends that process and removes its directory", async () => {
    const marker = `${resourcePrefix()}_child_of_the_postmaster_that_leaves_its_children`;
    await withScratch(async (scratch) => {
      const record = join(scratch, "record");
      try {
        await withFakeCluster(
          scratch,
          { initdb: INITDB_THAT_MAKES_DIRECTORY, postgres: postmasterThatStopsAndLeavesChildren(marker, record) },
          async (_bin, root) => {
            const started = Date.now();
            const outcome = await attempt({ suffix: "stays", readyTimeoutMs: 200 });
            expect(outcome).toBeInstanceOf(Error);
            expect((outcome as Error).message).toContain("The throwaway PostgreSQL cluster does not start. PostgreSQL is not ready: Error: connect ECONNREFUSED 127.0.0.1:");
            // The postmaster got its fast shutdown, and it stopped on that signal. So the stop did not wait for the
            // time of the forced stop.
            expect(readFileSync(record, "utf8")).toBe("INT\n");
            expect(Date.now() - started).toBeLessThan(STOP_MS);
            // The children stayed after their postmaster. The supervisor sent SIGKILL to each process of its group.
            expect(processesWith(marker)).toEqual([]);
            expect(readdirSync(root)).toEqual([]);
          },
        );
      } finally {
        endProcesses([...processesWith(marker), ...processesWith(join(scratch, "bin"))]);
      }
    });
  }, SLOW);

  // A process of Bun needs about 10 milliseconds to install its handlers for signals. On 2026-12-02, a limit that
  // ended in the 30 milliseconds after the fork of a supervisor left the directory of the cluster in 11 of 39 runs,
  // when the helper forked the supervisor after `initdb`.
  test("the supervisor of the cluster starts before initdb, and it ends when initdb fails", async () => {
    await withScratch(async (scratch) => {
      const record = join(scratch, "supervisors");
      await withFakeCluster(scratch, { initdb: initdbThatCountsSupervisors(record) }, async (_bin, root) => {
        const outcome = await attempt({ suffix: "early" });
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toMatch(/initdb failed with status 1: initdb: error: the fake initdb fails/);
        // One supervisor ran while `initdb` ran.
        expect(readFileSync(record, "utf8").trim()).toBe("1");
        // `initdb` failed, so the helper removed the directory. No postmaster will start, so the supervisor ended.
        expect(readdirSync(root)).toEqual([]);
        const dir = join(root, `${resourcePrefix()}_early-pg`);
        const deadline = Date.now() + SLOW;
        while (processesWith(dir).length > 0 && Date.now() < deadline) await Bun.sleep(25);
        expect(processesWith(dir)).toEqual([]);
      });
    });
  }, SLOW);

  // Bun sends SIGTERM at the limit of a test. When the signal ends the supervisor before the helper sends the start of
  // the postmaster, the supervisor cannot remove the directory of the cluster. Its exit status says so.
  //
  // The supervisor has its handler for SIGTERM only after its first statements. A signal that comes before that
  // moment ends the supervisor by the default action, and the helper reports the signal and not the exit status.
  // On 2026-12-03, the supervisor had its handlers 7.8 to 14.6 milliseconds after `fork` with no load, and 11.1 to
  // 207.9 milliseconds with 64 busy processes on 8 cores. So the `initdb` waits for the handler before it sends the
  // signal. A supervisor without the handler comes to the end of the wait, and the record says so.
  test("when the supervisor gets a request to stop before the postmaster starts, the helper reports a cluster that does not start and removes its directory", async () => {
    await withScratch(async (scratch) => {
      const record = join(scratch, "handler");
      await withFakeCluster(scratch, { initdb: initdbThatStopsSupervisor(record) }, async (_bin, root) => {
        const outcome = await attempt({ suffix: "signal", readyTimeoutMs: 200 });
        // The `initdb` sent the signal after the handler of the supervisor was there.
        expect(readFileSync(record, "utf8")).toBe("handler\n");
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toContain("The throwaway PostgreSQL cluster does not start. PostgreSQL supervisor stopped with exit status 1.");
        expect(readdirSync(root)).toEqual([]);
      });
    });
  }, SLOW);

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

  // The limit has no `READY_MS`: a clock that runs fast makes the wait short.
  test("with the default wait, a cluster that never accepts a connection gives its error when that wait passed", async () => {
    await withFastClock(FAST_CLOCK, async (realNow) =>
      withScratch((scratch) =>
        withFakeCluster(scratch, { initdb: INITDB_THAT_MAKES_DIRECTORY, postgres: POSTMASTER_THAT_SLEEPS }, async (_bin, root) => {
          const started = realNow();
          const outcome = await attempt({ suffix: "never" });
          const elapsed = realNow() - started;
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toContain(
            "The throwaway PostgreSQL cluster does not start. PostgreSQL is not ready: Error: connect ECONNREFUSED 127.0.0.1:",
          );
          expect(readdirSync(root)).toEqual([]);
          // The cluster path of the helper has `READY_MS` as its default wait, so the error came when that wait passed.
          expect(elapsed).toBeGreaterThanOrEqual(READY_MS / FAST_CLOCK);
        }),
      ),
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
