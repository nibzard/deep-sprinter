import { afterAll, afterEach, beforeEach, mock } from "bun:test";
import pg from "pg";
import { clientWithErrorListener, createPrivateDatabase, READY_MS, STALL_MS, type PrivateDatabase } from "./pg";
import { resourcePrefix } from "./resources";

/**
 * The time that the server gets to accept a connection and to answer one statement.
 *
 * A server that runs answers in a few milliseconds: at most 5.9 milliseconds in 300 statements on a machine with no
 * load, and at most 121.9 milliseconds with 32 busy processes on 8 cores (2026-12-05). A server that stopped refuses
 * the connection at once, and a server that stops gives its error at once.
 */
const ANSWER_MS = 2_000;
/** The base time of a hook with one statement that creates or drops a database. `STALL_MS` comes for the statement. */
const SLOW = 30_000;
/** A hook that starts a real cluster has the time of `initdb` and of the stop. */
const REAL_CLUSTER_MS = 60_000;

export interface RepairAfterALimitOptions {
  /** The database of the file. It is undefined before the hook `beforeAll` of the file set it. */
  current(): PrivateDatabase | undefined;
  /**
   * Builds again what the file derived from its database: its pool, its store and so on. It sets the database of the
   * file to `next`. The hook `beforeAll` of the file calls it with the first database, and a hook of the repair
   * calls it with a database on the new cluster.
   */
  rebuild(next: PrivateDatabase): Promise<void>;
  /** The time that `rebuild` gets. A hook of the repair adds it to the time of the statement and of the new cluster. */
  rebuildMs: number;
}

export interface Repair {
  /** Makes a pool of `pg` for a server of the test file. Each pool of the file comes from this function. */
  pool(config: { connectionString: string } & pg.PoolConfig): pg.Pool;
}

/**
 * Repairs the state of a test file after a test of the file ends at its limit.
 *
 * Bun 1.4.4 sends SIGTERM to each child process of the test file at the limit of a test, so the cluster of the file
 * stops also. The body of the test goes on while the tests after it run, and no block `finally` of that test ran
 * yet. Call the function before the hooks of the file, at the top level of the file or in a block `describe`.
 *
 * - A hook `beforeEach` puts back the environment of the start of the file, and it restores each spy that a test
 *   left behind.
 * - The hooks `beforeEach` and `afterEach` give the file a cluster that answers. When the cluster of the file does
 *   not accept a connection and answer one statement in `ANSWER_MS`, the hook starts a new cluster with a new name,
 *   and it calls `rebuild`. With `TEST_DATABASE_URL`, the hooks do not test the server, because only a child process
 *   of the file stops on that signal.
 * - The hook `afterAll` closes each replaced cluster.
 * - Make each pool of `pg` of the file with `pool` of the result.
 *
 * The hook `afterEach` comes before the hooks of the file, so that a hook `beforeAll` of a later block of the file
 * gets a cluster that answers. It reports no error, because Bun runs no hook `afterEach` that comes after a hook that
 * gave an error. The hook `beforeEach` tries again, and it reports the error.
 */
export function repairAfterALimit(options: RepairAfterALimitOptions): Repair {
  const environmentAtStart: Record<string, string | undefined> = { ...process.env };
  /** The databases that a hook replaced, because their cluster did not answer. A replaced cluster can still run. */
  const replaced: PrivateDatabase[] = [];
  // The statement that tests the cluster can take `ANSWER_MS` for its connection and `ANSWER_MS` for its statement.
  const limit = 2 * ANSWER_MS + READY_MS + REAL_CLUSTER_MS + SLOW + STALL_MS + options.rebuildMs;

  const giveAClusterThatAnswers = async (): Promise<void> => {
    const current = options.current();
    // Only a cluster of this file stops on the signal, because its supervisor is a child process of this file. A
    // server of `TEST_DATABASE_URL` is not, and a new private database on it is no help when that server stopped.
    if (!current || !current.ownsServer || (await answers(current.adminUrl))) return;
    const next = await createPrivateDatabase({ suffix: suffixAgain(current.name, replaced.length + 1) });
    replaced.push(current);
    await options.rebuild(next);
  };

  afterEach(() => giveAClusterThatAnswers().catch(() => undefined), limit);
  beforeEach(async () => {
    putEnvironmentBack(environmentAtStart);
    // A test can leave a spy behind, for example a clock that runs fast. It changes the code for the next test.
    mock.restore();
    await giveAClusterThatAnswers();
  }, limit);
  afterAll(async () => {
    for (const database of replaced) await database.close().catch(() => undefined);
  }, limit);

  return { pool: poolOf };
}

/** Puts back the environment of the start of the file. */
function putEnvironmentBack(environmentAtStart: Record<string, string | undefined>): void {
  for (const name of Object.keys(process.env)) {
    if (!(name in environmentAtStart)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(environmentAtStart)) process.env[name] = value;
}

/**
 * True when the server at `adminUrl` accepts a connection and answers one statement in `ANSWER_MS`. The connection
 * and the statement each have that time.
 */
async function answers(adminUrl: string): Promise<boolean> {
  const client = clientWithErrorListener({
    connectionString: adminUrl,
    connectionTimeoutMillis: ANSWER_MS,
    options: `-c statement_timeout=${ANSWER_MS}`,
  });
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
 * The suffix of the database that replaces the database `name`: the suffix of that database, then `-again-<count>`.
 * The limit of 63 characters of a name must not cut that end, so the new name is never the name that it replaces.
 */
export function suffixAgain(name: string, count: number): string {
  const prefix = resourcePrefix();
  const suffix = name.startsWith(`${prefix}_`) ? name.slice(prefix.length + 1) : name;
  const end = `-again-${count}`;
  return `${suffix.slice(0, 63 - prefix.length - 1 - end.length)}${end}`;
}

/**
 * Makes a pool of `pg` for a test file.
 *
 * A connection that the server ends gives an error to its client, and `pg` emits the error on the pool. Without a
 * listener, Bun fails the test that runs at that moment. The pool has a listener for `error`, and each client that
 * a test checks out has it too.
 *
 * The listeners ignore the error `57P01`: `drop database` and the fast shutdown of the server end a connection with
 * it. Then `pg` gives the error "Connection terminated unexpectedly" for the end of that connection, and the listeners
 * ignore that error on the same client.
 *
 * For each other error, a statement tests the server of the pool. The server of a cluster that stopped at the limit of
 * a test does not answer, and the error belongs to that limit, so the listeners drop it. When the server answers, the
 * error is a defect, and the listeners throw it, so that Bun fails the test that runs at that moment.
 */
function poolOf(config: { connectionString: string } & pg.PoolConfig): pg.Pool {
  const pool = new pg.Pool(config);
  // The statement that tests the server connects to the database `postgres` of the server of the pool.
  const server = new URL(config.connectionString);
  server.pathname = "/postgres";
  /** The errors that wait for the statement that tests the server. The first error starts that statement. */
  const errors: (Error & { code?: string })[] = [];
  /** The clients that got the error `57P01`. */
  const endedByTheServer = new WeakSet<pg.PoolClient>();
  const onError = (error: Error & { code?: string }, client?: pg.PoolClient): void => {
    if (error.code === "57P01") {
      if (client) endedByTheServer.add(client);
      return;
    }
    if (client && endedByTheServer.delete(client)) return;
    errors.push(error);
    if (errors.length === 1) void reportUnlessTheServerStopped(server, errors);
  };
  // A client that a test checks out has no listener of the pool for `error`. The pool gives the client with its error.
  pool.on("connect", (client) => client.on("error", (error) => onError(error, client)));
  pool.on("error", (error, client) => onError(error, client));
  return pool;
}

/** Throws the first error of `errors` in a new task when the server answers. Each error of a server that stopped is gone. */
async function reportUnlessTheServerStopped(server: URL, errors: unknown[]): Promise<void> {
  const first = (await answers(server.toString())) ? errors[0] : undefined;
  errors.length = 0;
  if (first !== undefined) setTimeout(() => { throw first; });
}
