import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** `dev:api` runs this file with `bun run`. */
const ENTRY_POINT = resolve(import.meta.dir, '../src/api/index.ts');
const STARTUP_LINE = /^deep-sprinter API listening on (http:\/\/\S+)$/m;
/** `ss` reads the socket table, and `127.0.0.2` is a second loopback address. Linux has both. */
const LINUX = process.platform === 'linux';
const TIME_LIMIT = 15_000;

interface Configuration {
  name: string;
  /** The variables of the process. The variables `HOST` and `PORT` of the test runner do not reach it. */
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

interface RunningApi {
  /** The start-up line of the standard output. */
  line: string;
  /** The identifier of the process. The process owns the socket of the API. */
  pid: number;
  /** The port that the start-up line names. */
  port: number;
}

const processes: { child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>; directory: string }[] = [];

/** Starts the entry point and waits for its start-up line. A port of 0 puts the socket on a free port. */
async function startApi(variables: Record<string, string>, port = 0): Promise<RunningApi> {
  // Bun reads `.env` files from the working directory. An empty directory gives the process only the variables of this test.
  const directory = mkdtempSync(join(tmpdir(), 'deep-sprinter-api-'));
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== 'HOST' && name !== 'PORT'),
  );
  const child = Bun.spawn({
    cmd: ['bun', 'run', ENTRY_POINT],
    cwd: directory,
    env: { ...inherited, ...variables, PORT: String(port) },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  processes.push({ child, directory });

  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) output += decoder.decode(value, { stream: true });
    const match = STARTUP_LINE.exec(output);
    if (match) return { line: match[0], pid: child.pid, port: Number(new URL(match[1]).port) };
    if (done) throw new Error(`The API ended before its start-up line.\nstdout: ${output}\nstderr: ${await new Response(child.stderr).text()}`);
  }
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

afterAll(async () => {
  for (const { child, directory } of processes) {
    child.kill();
    await child.exited;
    rmSync(directory, { recursive: true, force: true });
  }
  // The held socket closes after the API processes. Then no other run of the test gets the port of the held socket while an API has it.
  held?.stop(true);
});

describe('the listen address of the API', () => {
  for (const { name, variables, address, linuxOnly, heldPort } of CONFIGURATIONS) {
    describe.skipIf(linuxOnly === true && !LINUX)(name, () => {
      let api: RunningApi;

      beforeAll(async () => {
        api = await startApi(variables, heldPort === true ? held?.port : 0);
      }, TIME_LIMIT);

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
    });
  }
});
