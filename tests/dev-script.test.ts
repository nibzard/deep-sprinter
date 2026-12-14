import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { interruptedScratch } from '../spikes/absurd-coordinator/testing/scratch-check';
import { createScratch, leftScratch, removeScratch } from '../spikes/absurd-coordinator/testing/scratch';

const ROOT = resolve(import.meta.dir, '..');
const SCRIPT = 'scripts/dev.sh';
/** The limit for the start of the processes: each is a Bun process, and a loaded machine needs more time. */
const START_LIMIT = 30_000;
const STOP_LIMIT = 10_000;
/** The labels of the scratch directories of this file. */
const LABELS = ['dev-script-tree', 'dev-script-run'];
/** A check of the scratch directories starts a second process of Bun and waits for its end. */
const SCRATCH_LIMIT = 60_000;
const ENDED = 'A process of the command ended, so the command stops the others.';
const USAGE = 'Usage: bash scripts/dev.sh [--no-web]';

// Each process writes one file when it starts.
const API = `import { renameSync, writeFileSync } from 'node:fs';
const server = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('api') });
const record = JSON.stringify({ pid: process.pid, port: server.port, key: process.env.DEEP_SPRINTER_API_KEY ?? null });
writeFileSync(process.env.STUB_OUT + '/api.part', record);
renameSync(process.env.STUB_OUT + '/api.part', process.env.STUB_OUT + '/api.json');
`;

const WORKER = `import { renameSync, writeFileSync } from 'node:fs';
const record = JSON.stringify({ pid: process.pid, mode: process.env.PROVIDER_MODE ?? null });
writeFileSync(process.env.STUB_OUT + '/worker.part', record);
renameSync(process.env.STUB_OUT + '/worker.part', process.env.STUB_OUT + '/worker.json');
if (process.env.STUB_ENDS) process.exit(3);
setInterval(() => {}, 1000);
`;

const WEB = `import { renameSync, writeFileSync } from 'node:fs';
const record = JSON.stringify({
  pid: process.pid,
  port: process.argv[process.argv.indexOf('--port') + 1] ?? null,
  url: process.env.DEEP_SPRINTER_API_URL ?? null,
  key: process.env.DEEP_SPRINTER_API_KEY ?? null,
});
writeFileSync(process.env.STUB_OUT + '/web.part', record);
renameSync(process.env.STUB_OUT + '/web.part', process.env.STUB_OUT + '/web.json');
setInterval(() => {}, 1000);
`;

type Name = 'api' | 'worker' | 'web';
interface Started {
  pid: number;
  port?: number | string | null;
  key?: string | null;
  mode?: string | null;
  url?: string | null;
}
interface Run {
  started(name: Name): Started | null;
  status(): Promise<number>;
  // Each line that the command printed, after its end.
  output(): Promise<string[]>;
  // The signal goes to the script of the command only: the trap of the script must stop each process.
  stop(signal: NodeJS.Signals): Promise<number>;
}

const created: string[] = [];
const running: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const child of running.splice(0)) child.kill();
  for (const path of created.splice(0)) {
    for (const pid of processesIn(path)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* The process ended. */ }
    }
    await removeScratch(path);
  }
});

/** The directory of a process, or an empty string for a process that ended or that belongs to another user. */
function cwdOf(pid: string): string {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return '';
  }
}

/** The processes that have their directory in `directory`. A process that ended has no directory. */
function processesIn(directory: string): string[] {
  return readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name)).filter((pid) => cwdOf(pid).startsWith(directory));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parentOf(pid: number): number {
  return Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]);
}

/** The script of the command, which is the parent of the API. The test sends no signal to a process of another name. */
function scriptOf(apiPid: number): number {
  const pid = parentOf(apiPid);
  if (!readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('dev.sh')) throw new Error('The parent of the API is not the script of the command.');
  return pid;
}

async function until(condition: () => boolean, limit: number): Promise<void> {
  const end = Date.now() + limit;
  while (!condition()) {
    if (Date.now() > end) throw new Error('The command did not reach the expected state in the time limit.');
    await Bun.sleep(50);
  }
}

function freePort(): number {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = server.port ?? 0;
  server.stop(true);
  return port;
}

/** A tree with the manifest and the script of the repository, one small process in place of each server, and a `.env` file. */
async function makeTree(dotEnv: Record<string, string> = {}): Promise<string> {
  const tree = await createScratch('dev-script-tree');
  created.push(tree);
  for (const name of [SCRIPT, 'package.json']) {
    mkdirSync(dirname(join(tree, name)), { recursive: true });
    copyFileSync(resolve(ROOT, name), join(tree, name));
  }
  const files: Record<string, string> = {
    'src/api/index.ts': API,
    'src/worker/index.ts': WORKER,
    'web/package.json': `${JSON.stringify({ name: 'web', private: true, scripts: { dev: 'bun stub.ts' } }, null, 2)}\n`,
    'web/stub.ts': WEB,
  };
  if (Object.keys(dotEnv).length > 0) {
    files['.env'] = `${Object.entries(dotEnv).map(([name, value]) => `${name}=${value}`).join('\n')}\n`;
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, name)), { recursive: true });
    writeFileSync(join(tree, name), content);
  }
  return tree;
}

/** Starts one documented command of the tree. The command gets a clean environment and the given variables. */
async function start(tree: string, command: string, variables: Record<string, string> = {}): Promise<Run> {
  const directory = await createScratch('dev-script-run');
  created.push(directory);
  const out = join(directory, 'out');
  mkdirSync(out);
  const child = Bun.spawn({
    cmd: ['bun', 'run', command],
    cwd: tree,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: directory, STUB_OUT: out, ...variables },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  running.push(child);
  const exited = child.exited;
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([lines, errors]) => [...lines.split('\n'), ...errors.split('\n')]);
  const started = (name: Name): Started | null => {
    const path = join(out, `${name}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Started) : null;
  };
  return {
    started,
    status: () => exited,
    output: () => output,
    async stop(signal) {
      const api = started('api');
      if (api === null) throw new Error('The API did not start.');
      process.kill(scriptOf(api.pid), signal);
      return exited;
    },
  };
}

async function waitForStart(run: Run, ...names: Name[]): Promise<Started[]> {
  let found: (Started | null)[] = [];
  await until(() => {
    found = names.map((name) => run.started(name));
    return found.every((process) => process !== null);
  }, START_LIMIT);
  return found as Started[];
}

/** The command ended with the status, and no process of the command stays. */
async function expectEnded(run: Run, tree: string, status: number): Promise<void> {
  expect(await run.status()).toBe(status);
  await until(() => processesIn(tree).length === 0, STOP_LIMIT);
}

const PORTS: readonly [string, Record<string, string>][] = [['absent', {}], ['0', { PORT: '0' }]];

describe('the command that starts the API, the worker and the web client', () => {
  test('bun run dev and bun run dev:api-worker start scripts/dev.sh with Bash, and Bash parses it', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(manifest.scripts.dev).toBe(`bash ${SCRIPT}`);
    expect(manifest.scripts['dev:api-worker']).toBe(`bash ${SCRIPT} --no-web`);
    expect(readFileSync(resolve(ROOT, SCRIPT), 'utf8').split('\n')[0]).toBe('set -euo pipefail');
    const parsed = Bun.spawnSync(['bash', '-n', SCRIPT], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    expect({ exitCode: parsed.exitCode, stderr: parsed.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' });
  });

  test('the setup guide documents the two commands below one heading, and the README links to it', () => {
    const setup = readFileSync(resolve(ROOT, 'docs', 'setup.md'), 'utf8').split('\n');
    const heading = setup.indexOf('## Start the three processes with one command');
    expect(heading).toBeGreaterThan(0);
    const end = setup.findIndex((line, index) => index > heading && line.startsWith('## '));
    const section = setup.slice(heading, end === -1 ? undefined : end).join('\n');
    expect(section).toContain('```bash\nbun run dev\n```');
    expect(section).toContain('```bash\nbun run dev:api-worker\n```');
    expect(section).toContain('Ctrl+C');
    const readme = readFileSync(resolve(ROOT, 'README.md'), 'utf8');
    // The quickstart starts the three processes with the command.
    expect(readme).toContain('# 6. Start the API, a worker with the stored fixtures, and the web client\nbun run dev\n');
    expect(readme).toContain('[Start the three processes with one command](docs/setup.md#start-the-three-processes-with-one-command)');
  });

  test.each([{ args: ['--other'] }, { args: ['--no-web', 'extra'] }, { args: ['--no-web', '--no-web'] }])(
    'the script answers the arguments $args with the usage and the status 2, and starts no process',
    async ({ args }) => {
      const tree = await makeTree();
      const parsed = Bun.spawnSync(['bash', SCRIPT, ...args], { cwd: tree, env: { PATH: process.env.PATH ?? '' }, stdout: 'pipe', stderr: 'pipe' });
      expect({ exitCode: parsed.exitCode, stdout: parsed.stdout.toString(), stderr: parsed.stderr.toString().trim() })
        .toEqual({ exitCode: 2, stdout: '', stderr: USAGE });
      expect(processesIn(tree)).toEqual([]);
    },
  );

  test('bun run dev starts the three processes, and the web client gets the address and the key of the API', async () => {
    const tree = await makeTree();
    const port = freePort();
    const webPort = freePort();
    const run = await start(tree, 'dev', { PORT: String(port), WEB_PORT: String(webPort), DEEP_SPRINTER_API_KEY: 'key-of-the-environment' });
    const [api, worker, web] = await waitForStart(run, 'api', 'worker', 'web');
    expect({ api: alive(api.pid), worker: alive(worker.pid), web: alive(web.pid) }).toEqual({ api: true, worker: true, web: true });
    expect({ port: api.port, key: api.key }).toEqual({ port, key: 'key-of-the-environment' });
    expect(worker.mode).toBe('fixture');
    expect({ port: web.port, url: web.url, key: web.key })
      .toEqual({ port: String(webPort), url: `http://127.0.0.1:${port}`, key: 'key-of-the-environment' });
    expect(await run.stop('SIGINT')).toBe(130);
    await expectEnded(run, tree, 130);
    const lines = await run.output();
    expect(lines).toContain(`The API listens on http://127.0.0.1:${port} and one worker uses the stored fixtures.`);
    expect(lines).toContain(`The web client is on http://127.0.0.1:${webPort}.`);
    expect(lines).not.toContain(ENDED);
  });

  test('SIGTERM ends the command with the status 143 and stops the three processes', async () => {
    const tree = await makeTree();
    const run = await start(tree, 'dev');
    await waitForStart(run, 'api', 'worker', 'web');
    expect(await run.stop('SIGTERM')).toBe(143);
    await expectEnded(run, tree, 143);
    expect(await run.output()).not.toContain(ENDED);
  });

  test.each(PORTS)(
    'bun run dev selects a free port for the API when PORT is $0, and the web client gets that port',
    async (_, variables) => {
      const tree = await makeTree();
      const run = await start(tree, 'dev', variables);
      const [api, worker, web] = await waitForStart(run, 'api', 'worker', 'web');
      expect(Number(api.port) > 0).toBe(true);
      expect(Number(web.port) > 0).toBe(true);
      expect({ worker: alive(worker.pid), url: web.url }).toEqual({ worker: true, url: `http://127.0.0.1:${api.port}` });
      await run.stop('SIGINT');
      await expectEnded(run, tree, 130);
      const lines = await run.output();
      expect(lines).toContain(`The API listens on http://127.0.0.1:${api.port} and one worker uses the stored fixtures.`);
      expect(lines).toContain(`The web client is on http://127.0.0.1:${web.port}.`);
    },
  );

  test('the API and the web client read the key of the environment first and then the key of the .env file', async () => {
    const tree = await makeTree({ DEEP_SPRINTER_API_KEY: 'key-of-the-file' });
    const keys: readonly [Record<string, string>, string][] = [
      [{ DEEP_SPRINTER_API_KEY: 'key-of-the-environment' }, 'key-of-the-environment'],
      [{}, 'key-of-the-file'],
    ];
    for (const [variables, key] of keys) {
      const run = await start(tree, 'dev', variables);
      const [api, , web] = await waitForStart(run, 'api', 'worker', 'web');
      expect({ api: api.key, web: web.key }).toEqual({ api: key, web: key });
      await run.stop('SIGINT');
      await expectEnded(run, tree, 130);
    }
  });

  test('bun run dev:api-worker starts the API and the worker, and no web client', async () => {
    const tree = await makeTree();
    const run = await start(tree, 'dev:api-worker');
    const [api, worker] = await waitForStart(run, 'api', 'worker');
    expect({ api: alive(api.pid), worker: alive(worker.pid), mode: worker.mode }).toEqual({ api: true, worker: true, mode: 'fixture' });
    await run.stop('SIGINT');
    await expectEnded(run, tree, 130);
    const lines = await run.output();
    expect(run.started('web')).toBeNull();
    expect(lines.some((line) => line.includes('The web client is on'))).toBe(false);
    expect(lines).toContain(`The API listens on http://127.0.0.1:${api.port} and one worker uses the stored fixtures.`);
  });

  test('when one process ends, the command stops the other process and ends with the status 1', async () => {
    const tree = await makeTree();
    const run = await start(tree, 'dev:api-worker', { STUB_ENDS: '1' });
    await waitForStart(run, 'api');
    await expectEnded(run, tree, 1);
    expect(await run.output()).toContain(ENDED);
  });
});

describe('the scratch directories of this file', () => {
  test('the file makes each scratch directory with createScratch', () => {
    // The pattern has no full name of a function, so the source of this test does not match it.
    expect(readFileSync(import.meta.path, 'utf8')).not.toMatch(/mk(d)?temp/i);
  });

  test('a signal that ends Bun leaves no scratch directory of the file', async () => {
    // The hook afterEach of this file removes the directories after each test. A signal ends Bun before the hook runs.
    const run = await interruptedScratch({ shape: 'afterEach', ends: 'kill', labels: LABELS });
    expect(run.status).toBe(137);
    expect(run.made).toHaveLength(LABELS.length);
    expect(run.unregistered).toEqual([]);
    expect(run.left).toEqual([]);
    expect(run.processes).toEqual([]);
  }, SCRATCH_LIMIT);
});

// The hook afterEach of this file removed the directories of the last test before this one runs.
afterAll(() => {
  expect(leftScratch(), 'A scratch directory of a test of this file is still there.').toEqual([]);
});
