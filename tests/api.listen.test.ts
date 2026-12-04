import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { deploymentCapabilities } from '../src/api/configuration';
import { migrate } from '../src/persistence/index';
import { RESEARCH_MODE_PRESETS } from '../src/research/runs/index';
import { parseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { RunCapabilitiesSchema } from '../src/service/validation/schemas';
import { createPrivateDatabase, READY_MS, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { registerCleanup, resourcePrefix, sh } from '../spikes/absurd-coordinator/testing/resources';

/** `dev:api` runs this file with `bun run`. */
const ENTRY_POINT = resolve(import.meta.dir, '../src/api/index.ts');
const STARTUP_LINE = /^deep-sprinter API listening on (http:\/\/\S+)$/m;
/** `ss` reads the socket table, and `127.0.0.2` is a second loopback address. Linux has both. */
const LINUX = process.platform === 'linux';
const TIME_LIMIT = 15_000;
/** The start of a process that ends with an error, under the load of the other test files. */
const REFUSAL_LIMIT = 60_000;
/**
 * The variables of the environment of the test runner that a process of the test receives. It gets no other one: the
 * environment of a machine can have keys of providers, and the entry reads them.
 */
const INHERITED = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER'];
const REFUSED = 'The API did not start. ';

interface Configuration {
  name: string;
  /** The variables of the process above `DATABASE_URL`. The variables `HOST` and `PORT` of the test runner do not reach it. */
  variables: Record<string, string>;
  /** The address of the socket and of the start-up log line. */
  address: string;
  /** The configuration needs an address that only Linux has. */
  linuxOnly?: boolean;
  /** The API takes the port of the held socket, so the test process has a socket with the port of the API on `127.0.0.1`. */
  heldPort?: boolean;
}

const CONFIGURATIONS: Configuration[] = [
  { name: 'with the default configuration', variables: {}, address: '127.0.0.1' },
  { name: 'with an empty HOST', variables: { HOST: '' }, address: '127.0.0.1' },
  { name: 'with HOST=127.0.0.2', variables: { HOST: '127.0.0.2' }, address: '127.0.0.2', linuxOnly: true, heldPort: true },
];

/** One refusal of the start: the variables of the process and the text that its error must have. */
interface Refusal {
  name: string;
  variables: Record<string, string>;
  /** The process ends with this status. The default is 1. */
  status?: number;
  /** Parts of the line of the error, in their order. */
  error: string[];
  /** The variable names a database that the test made for this refusal. */
  bareDatabase?: boolean;
}

interface RunningApi {
  /** The start-up line of the standard output. */
  line: string;
  /** The identifier of the process. The process owns the socket of the API. */
  pid: number;
  /** The port that the start-up line names. */
  port: number;
  /** The standard error of the process so far. */
  stderr(): string;
}

/** The database of the API processes of the test, with each migration. The entry needs one. */
let database: PrivateDatabase;
/** Each stream of each child of the test. A hook reads them after the end of the process. */
const processes: { child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>; directory: string; stdout: string[]; stderr: string[] }[] = [];

/** The variables of the process: the few variables of the test runner that it needs to start, the database, then `variables`. */
function environmentOf(variables: Record<string, string>): Record<string, string> {
  const inherited = Object.fromEntries(INHERITED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
  return { ...inherited, DATABASE_URL: database.url, ...variables };
}

/** The name of each temporary directory of a process of the entry point. */
const PROCESS_DIRECTORY = `${realpathSync(tmpdir())}/deep-sprinter-api-`;

/**
 * Registers the stop of the processes of the entry point that a test leaves when it ends at its time limit. Looper
 * runs the block after the operation. A process is one of them when its command line has the entry point of this tree
 * and its working directory is a directory of a process of this test.
 */
function registerEntryCleanup(): void {
  registerCleanup(
    `${resourcePrefix()}-api-entry`,
    `
for _api_pid in $(pgrep -f -- ${sh(ENTRY_POINT)} 2>/dev/null || true); do
  case "$(readlink "/proc/$_api_pid/cwd" 2>/dev/null)" in ${sh(PROCESS_DIRECTORY)}*) kill -9 "$_api_pid" 2>/dev/null || true ;; esac
done
`,
  );
}

/** Starts the entry point. Bun reads `.env` files from the working directory. An empty directory gives the process only the variables of the test. */
function spawnEntry(variables: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'deep-sprinter-api-'));
  const child = Bun.spawn({
    cmd: ['bun', 'run', ENTRY_POINT],
    cwd: directory,
    env: environmentOf(variables),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const record = { child, directory, stdout: [] as string[], stderr: [] as string[] };
  const collect = (chunks: string[]) => async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) chunks.push(decoder.decode(chunk, { stream: true }));
  };
  void collect(record.stdout)(child.stdout);
  void collect(record.stderr)(child.stderr);
  processes.push(record);
  return record;
}

/** Starts the entry point and waits for its start-up line. A port of 0 puts the socket on a free port. */
async function startApi(variables: Record<string, string>, port = 0): Promise<RunningApi> {
  const record = spawnEntry({ ...variables, PORT: String(port) });
  const deadline = Date.now() + REFUSAL_LIMIT;
  for (;;) {
    const match = STARTUP_LINE.exec(record.stdout.join(''));
    if (match) return { line: match[0], pid: record.child.pid, port: Number(new URL(match[1]).port), stderr: () => record.stderr.join('') };
    if (record.child.exitCode !== null) {
      // The collectors of the streams end after the process. A short wait gives them its last lines.
      await Bun.sleep(100);
      throw new Error(`The API ended before its start-up line.\nstdout: ${record.stdout.join('')}\nstderr: ${record.stderr.join('')}`);
    }
    if (Date.now() > deadline) throw new Error(`The API gave no start-up line in ${REFUSAL_LIMIT} ms.\nstdout: ${record.stdout.join('')}\nstderr: ${record.stderr.join('')}`);
    await Bun.sleep(10);
  }
}

/** Each complete line of JSON that a running API wrote to its standard error so far. */
function objectsOf(api: RunningApi): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const line of api.stderr().split('\n')) {
    try {
      objects.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // The line is not JSON, or the process did not write its end.
    }
  }
  return objects;
}

/**
 * Waits for a line of the level `warn` on the standard error of a running API, and gives each line of that level. The
 * process writes the line before its start-up line, but the two streams are separate, so the line can come later.
 */
async function warnLinesOf(api: RunningApi): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + TIME_LIMIT;
  for (;;) {
    const lines = objectsOf(api).filter((line) => line.level === 'warn');
    if (lines.length > 0) return lines;
    if (Date.now() > deadline) throw new Error(`The process wrote no line of the level "warn" to its standard error.\nstderr: ${api.stderr()}`);
    await Bun.sleep(10);
  }
}

/** Runs the entry point once and gives how it ended. A process that runs after the limit fails the test. */
async function runEntry(variables: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }> {
  const record = spawnEntry(variables);
  const status = await Promise.race([record.child.exited, Bun.sleep(REFUSAL_LIMIT).then(() => 'timeout' as const)]);
  if (status === 'timeout') {
    record.child.kill(9);
    await record.child.exited;
    throw new Error(`The entry of the API did not end in ${REFUSAL_LIMIT} ms with the variables ${JSON.stringify(variables)}.\n${record.stdout.join('')}${record.stderr.join('')}`);
  }
  await Bun.sleep(100);
  return { status, stdout: record.stdout.join(''), stderr: record.stderr.join('') };
}

/** The local address of each TCP socket of the process that listens on the port, as `ss` prints it: `127.0.0.1:3001`, `*:3001` or `[::]:3001`. */
function listeningAddresses(pid: number, port: number): string[] {
  // A socket of another process can have the port on another address, so the read takes the sockets of one process only.
  const table = Bun.spawnSync(['ss', '-ltnpH'], { stdout: 'pipe', stderr: 'pipe' });
  if (!table.success) throw new Error(`ss ended with status ${table.exitCode}: ${table.stderr.toString()}`);
  const processOfRow = new RegExp(`pid=${pid}[,)]`);
  return table.stdout
    .toString()
    .split('\n')
    .filter((row) => processOfRow.test(row))
    // The fourth column is the local address.
    .map((row) => row.trim().split(/\s+/)[3])
    .filter((local) => local.endsWith(`:${port}`));
}

/** A socket of the test process on `127.0.0.1`. The kernel can give its number of port to a socket on another address, so the test must pass while this socket exists. */
const held = LINUX
  ? Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('another process') })
  : undefined;

beforeAll(async () => {
  registerEntryCleanup();
  database = await createPrivateDatabase({ suffix: 'api_listen' });
  const pool = new pg.Pool({ connectionString: database.url });
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}, READY_MS + 30_000);

afterAll(async () => {
  for (const { child, directory } of processes) {
    child.kill();
    await child.exited;
    rmSync(directory, { recursive: true, force: true });
  }
  // The held socket closes after the API processes. Then no other run of the test gets the port of the held socket while an API has it.
  held?.stop(true);
  await database?.close();
}, 30_000 + 2 * 60_000);

describe('the listen address of the API', () => {
  for (const { name, variables, address, linuxOnly, heldPort } of CONFIGURATIONS) {
    describe.skipIf(linuxOnly === true && !LINUX)(name, () => {
      let api: RunningApi;

      beforeAll(async () => {
        api = await startApi(variables, heldPort === true ? held?.port : 0);
      }, REFUSAL_LIMIT);

      test(`the start-up line names http://${address} and the port`, () => {
        expect(api.line).toBe(`deep-sprinter API listening on http://${address}:${api.port}`);
      });

      test('the address of the start-up line answers /healthz', async () => {
        const response = await fetch(`http://${address}:${api.port}/healthz`);
        expect([response.status, await response.json()]).toEqual([200, { ok: true, service: 'deep-sprinter' }]);
      }, TIME_LIMIT);

      if (heldPort === true) {
        test.skipIf(!LINUX)('the test process has a socket with the port on 127.0.0.1', () => {
          expect(listeningAddresses(process.pid, api.port)).toEqual([`127.0.0.1:${api.port}`]);
        }, TIME_LIMIT);
      }

      test.skipIf(!LINUX)('the API process listens on this address only', () => {
        expect(listeningAddresses(api.pid, api.port)).toEqual([`${address}:${api.port}`]);
      }, TIME_LIMIT);

      test('the address of the start-up line answers a client that sends no key', async () => {
        // The deployment of the test has no API key, so the API is open. The service of the process reads the capabilities.
        const response = await fetch(`http://${address}:${api.port}/v1/capabilities`);
        expect([response.status, (await response.json()).writerModes]).toEqual([200, ['default']]);
      }, TIME_LIMIT);
    });
  }

  // The entry reports an error of the start and ends. Nothing comes to the standard output, and the message names the
  // variable and no value of a key.
  const REFUSALS: Refusal[] = [
    { name: 'without DATABASE_URL', variables: { DATABASE_URL: '' }, error: [`${REFUSED}ApiStartError: DATABASE_URL is not set.`] },
    { name: 'with a cost that is not a number', variables: { RESEARCH_FAST_MAX_COST_USD: 'cheap' }, error: [`${REFUSED}ApiStartError: Invalid RESEARCH_FAST_MAX_COST_USD: "cheap" is not a number above 0.`] },
    { name: 'with a cost of zero', variables: { RESEARCH_DEEP_MAX_COST_USD: '0' }, error: ['Invalid RESEARCH_DEEP_MAX_COST_USD: "0" is not a number above 0.'] },
    { name: 'with a duration that is not an integer', variables: { RESEARCH_DEEP_WALL_CLOCK_MS: '12.5' }, error: ['Invalid RESEARCH_DEEP_WALL_CLOCK_MS: "12.5" is not an integer above 0.'] },
    { name: 'with a deadline that is not a number', variables: { RESEARCH_FAST_EVIDENCE_DEADLINE_MS: '8s' }, error: ['Invalid RESEARCH_FAST_EVIDENCE_DEADLINE_MS: "8s" is not an integer above 0.'] },
    { name: 'with a port that is not a port', variables: { PORT: 'abc' }, error: ['Invalid PORT: "abc" is not a port, an integer from 0 to 65535.'] },
    { name: 'with a database that refuses the connection', variables: { DATABASE_URL: 'postgresql://postgres:not-the-password@127.0.0.1:1/deep_sprinter' }, error: ['The API cannot read the database of DATABASE_URL.'] },
    { name: 'with a database that has no migration', variables: {}, bareDatabase: true, error: ['The database of DATABASE_URL has 0 of the 5 migrations. Run `bun run db:migrate` before the API.'] },
  ];

  for (const { name, variables, error, bareDatabase } of REFUSALS) {
    test(`the entry does not start ${name}`, async () => {
      const saved = database;
      if (bareDatabase) database = await createPrivateDatabase({ suffix: 'api_bare' });
      let ended: { status: number; stdout: string; stderr: string };
      try {
        ended = await runEntry(variables);
      } finally {
        if (bareDatabase) {
          await database.close();
          database = saved;
        }
      }
      expect([ended.status, ended.stdout], ended.stderr).toEqual([1, '']);
      // The line has each part in its order, and no line after it.
      const lines = ended.stderr.split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe('');
      let rest = lines[0];
      for (const part of error) {
        const at = rest.indexOf(part);
        expect(at, `${JSON.stringify(part)} in ${JSON.stringify(lines[0])}`).toBeGreaterThanOrEqual(0);
        rest = rest.slice(at + part.length);
      }
      // The message has no password and no key of the environment of the process.
      expect(ended.stderr).not.toContain('not-the-password');
    }, REFUSAL_LIMIT + 2 * 60_000);
  }

  // The capabilities publish the configuration of the deployment. The entry validates each value of a variable before
  // it opens a connection: a value that is not valid stops the start, and the message names the variable. An empty
  // variable is the same as a variable that is not set.
  interface Value {
    name: string;
    variables: Record<string, string>;
    /** The entry does not start. This is the message of its error, without the name of the error. */
    refusal?: string;
    /** The API starts, and `GET /v1/capabilities` states these members, at their path. */
    published?: Record<string, unknown>;
    /**
     * The API starts, and its standard error gets one line of the level `warn` with these members. Without it, the
     * standard error names no frontier model.
     */
    warning?: Record<string, unknown>;
  }
  const INVISIBLE = '\u200b';
  const FRONTIER_KEY = 'frontier-test-key-that-no-output-must-name';
  const DEFAULT_WRITER_ONLY = { sotaAvailable: false, writerModes: ['default'] };
  /** The members of the line that the API writes when `FRONTIER_MODEL` names a model that no worker of this build can use. */
  const namedWriter = (model: string, provider: string): Record<string, unknown> => ({
    message: `FRONTIER_MODEL names the frontier writer "${model}" of the provider "${provider}", and this build has no adapter for it. No worker can write with it, so the API offers the default writer only.`,
    provider,
    model,
  });
  const VALUES: Value[] = [
    { name: 'RESEARCH_FAST_MAX_COST_USD with text that is not a number', variables: { RESEARCH_FAST_MAX_COST_USD: 'abc' }, refusal: 'Invalid RESEARCH_FAST_MAX_COST_USD: "abc" is not a number above 0.' },
    { name: 'an empty RESEARCH_FAST_MAX_COST_USD', variables: { RESEARCH_FAST_MAX_COST_USD: '' }, published: { 'limits.fast.maxCostUsd': RESEARCH_MODE_PRESETS.fast.maxCostUsd } },
    // A valid number replaces the limit of the preset: a published limit is the value of the configuration and not a constant.
    { name: 'RESEARCH_FAST_MAX_COST_USD with a number', variables: { RESEARCH_FAST_MAX_COST_USD: '0.5' }, published: { 'limits.fast.maxCostUsd': 0.5 } },
    { name: 'RESEARCH_DEEP_WALL_CLOCK_MS with text that is not a number', variables: { RESEARCH_DEEP_WALL_CLOCK_MS: 'abc' }, refusal: 'Invalid RESEARCH_DEEP_WALL_CLOCK_MS: "abc" is not an integer above 0.' },
    { name: 'an empty RESEARCH_DEEP_WALL_CLOCK_MS', variables: { RESEARCH_DEEP_WALL_CLOCK_MS: '' }, published: { 'limits.deep.maxWallClockMs': RESEARCH_MODE_PRESETS.deep.maxWallClockMs } },
    { name: 'RESEARCH_DEEP_WALL_CLOCK_MS with an integer', variables: { RESEARCH_DEEP_WALL_CLOCK_MS: '130000' }, published: { 'limits.deep.maxWallClockMs': 130_000 } },
    // An integer of the contract is a safe integer. A duration above that range makes the schema of each answer refuse the limit.
    {
      name: 'RESEARCH_FAST_WALL_CLOCK_MS above the range of the integers of the contract',
      variables: { RESEARCH_FAST_WALL_CLOCK_MS: String(Number.MAX_SAFE_INTEGER + 1) },
      refusal: `Invalid RESEARCH_FAST_WALL_CLOCK_MS: "${Number.MAX_SAFE_INTEGER + 1}" is not an integer above 0.`,
    },
    {
      name: 'RESEARCH_DEEP_EVIDENCE_DEADLINE_MS far above the range of the integers of the contract',
      variables: { RESEARCH_DEEP_EVIDENCE_DEADLINE_MS: '99999999999999999999' },
      refusal: 'Invalid RESEARCH_DEEP_EVIDENCE_DEADLINE_MS: "99999999999999999999" is not an integer above 0.',
    },
    // The refusal starts above the range: the last integer of the contract is valid, and the capabilities publish it.
    {
      name: 'RESEARCH_FAST_WALL_CLOCK_MS with the last integer of the contract',
      variables: { RESEARCH_FAST_WALL_CLOCK_MS: String(Number.MAX_SAFE_INTEGER) },
      published: { 'limits.fast.maxWallClockMs': Number.MAX_SAFE_INTEGER },
    },
    // A model is a name, so text is a valid value of `RESEARCH_MODEL`. The capabilities publish it as the label of the default writer.
    { name: 'RESEARCH_MODEL with text', variables: { RESEARCH_MODEL: 'abc' }, published: { defaultWriterLabel: 'abc' } },
    {
      name: 'RESEARCH_MODEL with a name that has no visible character',
      variables: { RESEARCH_MODEL: INVISIBLE },
      refusal: `Invalid RESEARCH_MODEL: ${JSON.stringify(INVISIBLE)} is not a name with at least one visible character and at most ${CONTRACT_LIMITS.writerLabelChars} code points.`,
    },
    { name: 'an empty RESEARCH_MODEL', variables: { RESEARCH_MODEL: '' }, published: { defaultWriterLabel: 'qwen-3.8-27b' } },
    // No worker of this build has the adapter of a frontier writer (T061 adds it). For each value of `FRONTIER_MODEL`, the
    // entry starts and the capabilities offer the default writer only: the API offers no writer that a worker cannot
    // make (T126). A model that no worker can use gets one line on the standard error.
    { name: 'the placeholder of a frontier model', variables: { FRONTIER_MODEL: '<deployment-selected-model-id>' }, published: DEFAULT_WRITER_ONLY },
    { name: 'an empty FRONTIER_MODEL', variables: { FRONTIER_MODEL: '' }, published: DEFAULT_WRITER_ONLY },
    { name: 'a frontier model and no key for its provider', variables: { FRONTIER_MODEL: 'claude-test-writer' }, published: DEFAULT_WRITER_ONLY, warning: namedWriter('claude-test-writer', 'anthropic') },
    { name: 'a frontier model with the key of its provider', variables: { FRONTIER_MODEL: 'claude-test-writer', ANTHROPIC_API_KEY: FRONTIER_KEY }, published: DEFAULT_WRITER_ONLY, warning: namedWriter('claude-test-writer', 'anthropic') },
    {
      name: 'a frontier model of another provider with its key',
      variables: { FRONTIER_MODEL: 'gpt-test-writer', FRONTIER_PROVIDER: 'openai', OPENAI_API_KEY: FRONTIER_KEY },
      published: DEFAULT_WRITER_ONLY,
      warning: namedWriter('gpt-test-writer', 'openai'),
    },
    // The entry validates the name of the provider also when no worker has the adapter of that provider.
    {
      name: 'FRONTIER_PROVIDER with a name that has no visible character',
      variables: { FRONTIER_MODEL: 'claude-test-writer', FRONTIER_PROVIDER: INVISIBLE },
      refusal: `Invalid FRONTIER_PROVIDER: ${JSON.stringify(INVISIBLE)} is not a name with at least one visible character and at most ${CONTRACT_LIMITS.writerLabelChars} code points.`,
    },
  ];
  const memberAt = (body: unknown, path: string): unknown => path.split('.').reduce((node: any, member: string) => node[member], body);

  for (const { name, variables, refusal, published, warning } of VALUES) {
    test(`the entry and GET /v1/capabilities handle ${name}`, async () => {
      if (refusal !== undefined) {
        const ended = await runEntry(variables);
        expect([ended.status, ended.stdout, ended.stderr], name).toEqual([1, '', `${REFUSED}ApiStartError: ${refusal}\n`]);
        return;
      }
      const api = await startApi(variables);
      const response = await fetch(`http://127.0.0.1:${api.port}/v1/capabilities`, { signal: AbortSignal.timeout(TIME_LIMIT) });
      const body = await response.json();
      // The body passes the schema that the document publishes for the capabilities.
      expect([response.status, parseContract(RunCapabilitiesSchema, body)], name).toEqual([200, body]);
      // The limits and the label are the values of the configuration that the entry validated, and an empty variable gives the default.
      for (const [path, value] of Object.entries(published ?? {})) expect(memberAt(body, path), `${name}: ${path}`).toEqual(value);
      expect(body, name).toEqual(deploymentCapabilities(variables));
      // The process writes a line for a frontier model that no worker can use, and no line for the other values.
      if (warning === undefined) {
        await Bun.sleep(100);
        expect(api.stderr(), name).not.toContain('FRONTIER_MODEL');
      } else {
        expect(await warnLinesOf(api), name).toEqual([{ level: 'warn', at: expect.any(String), ...warning }]);
      }
      // The standard error names no key of the variables.
      for (const [variable, value] of Object.entries(variables)) {
        if (variable.endsWith('_API_KEY') && value !== '') expect(api.stderr(), name).not.toContain(value);
      }
    }, REFUSAL_LIMIT + 2 * 60_000);
  }

  test.skipIf(!LINUX)('the entry does not start on a port that another process holds, and the message names the address', async () => {
    const heldByTest = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('another process') });
    try {
      const ended = await runEntry({ HOST: '127.0.0.1', PORT: String(heldByTest.port) });
      expect([ended.status, ended.stdout]).toEqual([1, '']);
      expect(ended.stderr).toContain(`The API did not start. ApiStartError: The API cannot listen on 127.0.0.1:${heldByTest.port}.`);
    } finally {
      heldByTest.stop(true);
    }
  }, REFUSAL_LIMIT);
});
