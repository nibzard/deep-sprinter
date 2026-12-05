/**
 * The processes of the integration tests: the documented entries of the API and of the worker, each as a child of
 * the test, and a private PostgreSQL database for them.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { migrate } from '../../../src/persistence/index';
import { FIXTURE_MODE_LABEL } from '../../../src/providers/index';
import { createPrivateDatabase, READY_MS, type PrivateDatabase } from '../../../spikes/absurd-coordinator/testing/pg';
import { registerProcessCleanup, resourcePrefix } from '../../../spikes/absurd-coordinator/testing/resources';

export const ROOT = resolve(import.meta.dir, '../../..');
/** `bun run dev:api` runs this file. */
export const API_ENTRY = join(ROOT, 'src', 'api', 'index.ts');
/** `bun run dev:worker` runs this file. */
export const WORKER_ENTRY = join(ROOT, 'src', 'worker', 'index.ts');
export const ENVIRONMENT_EXAMPLE = join(ROOT, '.env.example');
/** The prefix of the resources of this operation. Each child has it in its command line, so the cleanup of Looper finds it. */
export const PREFIX = resourcePrefix();
/** The start-up line of the API on its standard output. */
export const API_STARTUP_LINE = /^deep-sprinter API listening on (http:\/\/\S+)$/m;
/** The mode that the line of the start of the worker names, when the worker wrote that line. */
export function workerStarted(output: string): 'fixture' | 'live' | undefined {
  const line = output.split('\n').find((text) => text.includes('"message":"The worker started in the '));
  if (line === undefined) return undefined;
  return JSON.parse(line).message.includes('fixture mode') ? 'fixture' : 'live';
}

/**
 * The variables of the environment of the test runner that a child receives. It gets no other one: the environment
 * of a machine can have keys of providers, and the entries read them. The child starts with `--no-env-file`, so the
 * `.env` of the tree (the copy of `bun run verify` has one) reaches no process of a test.
 */
const INHERITED = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER'];
/** The time that a child has for its start, under the load of the other test files. */
export const START_MS = 60_000;
/** The time that a child has to end after SIGTERM. A worker ends its handlers first. */
export const STOP_MS = 30_000;

export interface Child {
  readonly name: string;
  readonly proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  /** The standard output so far. */
  stdout(): string;
  /** The standard error so far. */
  stderr(): string;
  /** The status of the end of the process, or `null` while it runs. */
  status(): number | null;
  /** Ends the process with SIGTERM, as a deployment does. A process that does not ends with SIGKILL. */
  stop(): Promise<void>;
}

/** The environment of a child: the variables that it inherits, the variables of its deployment, and the private database. */
export function environmentOf(databaseUrl: string, variables: Record<string, string>): Record<string, string> {
  const inherited = Object.fromEntries(INHERITED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
  return { ...inherited, ...variables, DATABASE_URL: databaseUrl };
}

/** Starts one entry with the variables of its deployment. The caller waits for its start with `started`. */
export function spawnEntry(name: string, entry: string, databaseUrl: string, variables: Record<string, string>): Child {
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'run', entry, '--', '--owner', PREFIX], {
    cwd: ROOT,
    env: environmentOf(databaseUrl, variables),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const collect = (chunks: string[]) => {
    const decoder = new TextDecoder();
    return async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) chunks.push(decoder.decode(chunk, { stream: true }));
    };
  };
  void collect(stdout)(proc.stdout);
  void collect(stderr)(proc.stderr);
  // The status comes from the promise of the end. `exitCode` of Bun stays `null` when a signal ended the process.
  let exit: number | null = null;
  void proc.exited.then((code: number) => {
    exit = code;
  });
  let stopping: Promise<void> | null = null;
  const child: Child = {
    name,
    proc,
    stdout: () => stdout.join(''),
    stderr: () => stderr.join(''),
    status: () => exit,
    stop: () => {
      if (stopping === null) {
        stopping = (async () => {
          if (exit === null) proc.kill('SIGTERM');
          const ended = await Promise.race([proc.exited, Bun.sleep(STOP_MS).then(() => 'timeout' as const)]);
          if (ended === 'timeout') {
            proc.kill(9);
            await proc.exited;
          }
          // The streams end after the process. A short wait gives the collectors their last lines.
          await Bun.sleep(100);
        })();
      }
      return stopping;
    },
  };
  return child;
}

/** Polls until `read` returns a value. */
export async function until<T>(read: () => T | undefined | null | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${label}`);
    await Bun.sleep(10);
  }
}

/** Waits for the start of a child. A child that ends first fails with its output. */
export async function started<T extends string>(child: Child, started: (output: string) => T | null | undefined, label: string): Promise<T> {
  try {
    return await until(() => {
      // A signal also ends the wait: `exitCode` of Bun stays `null` after a signal, as the comment above says.
      if (child.proc.exitCode !== null || child.proc.signalCode !== null) {
        throw new Error(`The process "${child.name}" ended with the status ${child.proc.exitCode} and the signal ${child.proc.signalCode}.\n${child.stdout()}${child.stderr()}`);
      }
      return started(child.stdout());
    }, START_MS, label);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nstdout: ${child.stdout()}\nstderr: ${child.stderr()}`, { cause: error });
  }
}

/** Waits for the end of a child that must end by itself, and gives its status. */
export async function ended(child: Child, timeoutMs: number): Promise<number> {
  const status = await Promise.race([child.proc.exited, Bun.sleep(timeoutMs).then(() => 'timeout' as const)]);
  if (status === 'timeout') {
    await child.stop();
    throw new Error(`The process "${child.name}" did not end in ${timeoutMs} ms.\nstdout: ${child.stdout()}\nstderr: ${child.stderr()}`);
  }
  return status;
}

/** Polls until the promise of `read` gives a value. */
export async function eventually<T>(read: () => Promise<T | undefined | null | false>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${label}`);
    await Bun.sleep(15);
  }
}

export interface Database {
  readonly database: PrivateDatabase;
  /** A pool of the test process on that database, with each migration. */
  readonly pool: pg.Pool;
  close(): Promise<void>;
}

/** Makes a private database with each migration. The hook of a file calls it and gives its time to `beforeAll`. */
export async function openDatabase(suffix: string): Promise<Database> {
  registerProcessCleanup(PREFIX);
  const database = await createPrivateDatabase({ suffix });
  const pool = new pg.Pool({ connectionString: database.url, max: 4 });
  pool.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error;
  });
  await migrate(pool);
  return {
    database,
    pool,
    async close() {
      await Promise.race([pool.end(), Bun.sleep(20_000)]);
      await database.close();
    },
  };
}

/** The time that the hook `beforeAll` of a file needs: the first connection of the server, the migrations, and two stalls of the disk. */
export const SETUP_MS = READY_MS + 60_000;

/** The variables of `.env.example`, as a deployment has them after `cp .env.example .env`. A value has no quotes here. */
export function exampleEnvironment(): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const line of readFileSync(ENVIRONMENT_EXAMPLE, 'utf8').split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) variables[match[1]] = match[2];
  }
  return variables;
}
