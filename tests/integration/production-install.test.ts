/**
 * The packages of production alone run the application. `scripts/production-install.sh` makes an install of
 * production in a clean copy of the tree, and then the migration, the worker and the API run from that copy. The
 * step of CI runs the same script. The database is private and empty, so the migration of the script makes its
 * tables, and the worker of the script makes the queues.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { WORKER_TASK_TYPES } from '../../src/worker/keys';
import { createPrivateDatabase, type PrivateDatabase } from '../../spikes/absurd-coordinator/testing/pg';
import { registerProcessCleanup } from '../../spikes/absurd-coordinator/testing/resources';
import { interruptedScratch } from '../../spikes/absurd-coordinator/testing/scratch-check';
import { createScratch, leftScratch, removeScratch } from '../../spikes/absurd-coordinator/testing/scratch';
import { PREFIX, ROOT, SETUP_MS, environmentOf } from './support/processes';

const SCRIPT = join(ROOT, 'scripts', 'production-install.sh');
/** The content of the cleanup file of Looper, or an empty string when the script added no block. */
const cleanupOf = (directory: string): string => {
  try {
    return readFileSync(join(directory, 'cleanup.sh'), 'utf8');
  } catch {
    return '';
  }
};

interface Run {
  status: number | null;
  /** The standard output and the error output of the script, in their order. */
  output: string;
  /** The directory of the run, which is also its TMPDIR. It also receives the cleanup file of Looper. */
  directory: string;
  /** The content of the cleanup file of Looper. */
  cleanup: string;
}

/** Runs the script as the step of CI runs it, with `variables` above the inherited environment and without the variables in `without`. */
async function run(variables: Record<string, string>, without: readonly string[] = []): Promise<Run> {
  const directory = await createScratch('production-install');
  const inherited = environmentOf('', {});
  // `environmentOf` names the database of a child. The variables of the call decide whether the script gets one.
  delete inherited.DATABASE_URL;
  for (const name of without) delete inherited[name];
  const child = Bun.spawn(['bash', '-c', 'exec bash "$0" 2>&1', SCRIPT], {
    cwd: ROOT,
    env: { ...inherited, TMPDIR: directory, LOOPER_RESOURCE_PREFIX: PREFIX, LOOPER_RESOURCE_CLEANUP_FILE: join(directory, 'cleanup.sh'), ...variables },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { status, output, directory, cleanup: cleanupOf(directory) };
}

/** A check of the scratch directories starts a second process of Bun and waits for its end. */
const SCRATCH_LIMIT = 60_000;
let database: PrivateDatabase;
let outcome: Run;

beforeAll(async () => {
  registerProcessCleanup(PREFIX);
  database = await createPrivateDatabase({ suffix: 'integration_production' });
  outcome = await run({ DATABASE_URL: database.url });
}, SETUP_MS + 180_000);

afterAll(async () => {
  await database?.close();
  if (outcome !== undefined) await removeScratch(outcome.directory);
}, 120_000);

test('the install of production has no package of development, and it runs the migration, the worker and the API', async () => {
  expect(outcome.status, outcome.output).toBe(0);
  expect(outcome.output.trimEnd().split('\n')).toEqual([
    expect.stringMatching(/^production install: \d+ packages installed in the clean copy, and no package of development\.$/),
    'production install: the migration ran on the database of DATABASE_URL.',
    'production install: the worker started in the fixture mode.',
    expect.stringMatching(/^production install: the API of the copy answered 200 on \/healthz and on \/v1\/capabilities, on http:\/\/127\.0\.0\.1:\d+\.$/),
    'production install: the worker and the API ended with the status 0 after SIGTERM.',
    expect.stringMatching(/^production install passed in \d+ seconds\.$/),
  ]);
  console.log(outcome.output.trimEnd());

  // The migration of the copy made the schema, and the first start of the worker made the five queues.
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    expect((await client.query<{ version: string }>('select absurd.get_schema_version() as version')).rows).toEqual([{ version: '0.5.1' }]);
    const queues = (await client.query<{ queue_name: string }>('select queue_name from absurd.list_queues()')).rows.map((row) => row.queue_name);
    expect(queues.sort()).toEqual([...WORKER_TASK_TYPES].sort());
  } finally {
    await client.end();
  }
});

test('the script removes its copy and its processes, and the cleanup of Looper has a block that passes after that', () => {
  expect(readdirSync(outcome.directory).sort()).toEqual(['cleanup.sh']);
  // A process of the copy keeps its directory as its working directory, with the note `(deleted)`.
  const processes = readdirSync('/proc')
    .filter((name) => /^[0-9]+$/.test(name))
    .filter((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`).startsWith(outcome.directory);
      } catch {
        return false;
      }
    });
  expect(processes).toEqual([]);
  expect(outcome.cleanup).toContain('# BEGIN ds-production-install');
  expect(outcome.cleanup).toContain(`rm -rf -- '${outcome.directory}/ds-production-install.`);
  // Looper runs its cleanup file under `set -e` after the operation. The copy is gone, and the block must pass.
  const again = Bun.spawnSync(['bash', '-e', join(outcome.directory, 'cleanup.sh')], { stdout: 'pipe', stderr: 'pipe' });
  expect({ status: again.exitCode, output: again.stderr.toString() }).toEqual({ status: 0, output: '' });
});

test('without DATABASE_URL the script ends with the status 1 and names the variable', async () => {
  const refused = await run({});
  try {
    expect(refused.status).toBe(1);
    expect(refused.output).toBe('FAIL: DATABASE_URL is not set. The script migrates that database and starts the worker and the API on it.\n');
    // The script ended before it made a copy, so it left no file and no block.
    expect(readdirSync(refused.directory)).toEqual([]);
    expect(refused.cleanup).toBe('');
  } finally {
    await removeScratch(refused.directory);
  }
});

test('without DATABASE_URL and without HOME, the script ends with the status 1 and names the variable', async () => {
  // The script runs under `set -u`. A read of `$HOME` without a value stopped it before the check of `DATABASE_URL`.
  const refused = await run({}, ['HOME']);
  try {
    expect(refused.status).toBe(1);
    expect(refused.output).toBe('FAIL: DATABASE_URL is not set. The script migrates that database and starts the worker and the API on it.\n');
  } finally {
    await removeScratch(refused.directory);
  }
});

describe('the scratch directories of this file', () => {
  test('the file makes each scratch directory with createScratch', () => {
    // The pattern has no full name of a function, so the source of this test does not match it.
    expect(readFileSync(import.meta.path, 'utf8')).not.toMatch(/mk(d)?temp/i);
  });

  test('bun test --bail leaves no scratch directory of the file', async () => {
    // The hook afterAll of this file removes the directory of the run, and `bun test --bail` runs no hook afterAll.
    const run = await interruptedScratch({ shape: 'hook', ends: 'bail', labels: ['production-install'] });
    expect(run.output).toContain('Bailed out after 1 failure');
    expect(run.made).toHaveLength(1);
    expect(run.unregistered).toEqual([]);
    expect(run.left).toEqual([]);
    expect(run.processes).toEqual([]);
  }, SCRATCH_LIMIT);
});

// The other hook afterAll of this file removed its directory before this one runs.
afterAll(() => {
  expect(leftScratch(), 'A scratch directory of a test of this file is still there.').toEqual([]);
});
