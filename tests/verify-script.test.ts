import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { interruptedScratch } from '../spikes/absurd-coordinator/testing/scratch-check';
import { createScratch, leftScratch, removeScratch } from '../spikes/absurd-coordinator/testing/scratch';

const ROOT = resolve(import.meta.dir, '..');
const SCRIPT = 'scripts/verify.sh';
/** One run of the script on a small tree takes about one second. The limit has a wide margin for a loaded machine. */
const TIME_LIMIT = 120_000;
/** The heading of the section that the script prints, with its three numbers. */
const HEADING = /^messages of the failed tests \((\d+) of (\d+), at most (\d+) lines for each, a cut line ends with …\):$/;
const POSITION_LINE = /^ +at <anonymous> \(.+:\d+:\d+\)$/;
const POSITION = 'POSITION';
const ELLIPSIS = '…';
/** The character that a string gets where its bytes are not UTF-8. */
const REPLACEMENT = '�';
/** Looper 0.12.1 keeps this part of the output of a check as the context of a failure. See `failureContext`. */
const CONTEXT_LINES = 24;
const CONTEXT_BYTES = 2048;
/** The limits of the section: `max_tests`, `max_lines`, `max_line`, `max_bytes` and `max_total` in the script. */
const MAX_TESTS = 25;
const MAX_LINES = 12;
const MAX_LINE_BYTES = 240;
const MAX_TEST_BYTES = 1600;
const MAX_SECTION_LINES = 300;
const SUMMARY = /^Ran \d+ tests? across \d+ files?/;
const LAST_LINE = 'FAIL: bun run test ended with status 1 in the copy. 124 is the end of the time limit.';
/** The time limit of the two steps of the evaluation in the script. */
const EVALUATION_LIMIT = 900;
const PYTHON_STEP = 'copy, limit of 900 seconds: python3 -B -m unittest discover -s eval/tests';
const MODEGOLDEN_STEP = 'copy, limit of 900 seconds: bun run modegolden';
const PYTHON_FAIL = 'FAIL: python3 -B -m unittest discover -s eval/tests ended with status 1 in the copy. 124 is the end of the time limit.';
const MODEGOLDEN_FAIL = 'FAIL: bun run modegolden ended with status 1 in the copy. 124 is the end of the time limit.';
/** A run with a server of Compose pulls no image here, starts the database, installs the dependencies and ends. */
const COMPOSE_LIMIT = 300_000;
const GIVEN_SERVER = '127.0.0.1:1/deep_sprinter';

const ONE_FAILED_ASSERTION = `import { describe, expect, test } from 'bun:test';

describe('the planted suite', () => {
  test('the planted test fails on an assertion', () => {
    expect(1).toBe(2);
  });

  test('the planted test passes', () => {
    expect(1).toBe(1);
  });
});
`;

const EACH_TEST_PASSES = `import { describe, expect, test } from 'bun:test';

describe('the planted suite', () => {
  test('the planted test passes', () => {
    expect(1).toBe(1);
  });
});
`;

const MANY_SMALL_FAILURES = `import { describe, expect, test } from 'bun:test';

describe('the small failures', () => {
  for (let i = 0; i < 30; i += 1) {
    test('the failed assertion ' + i, () => {
      expect(1).toBe(2);
    });
  }
});
`;

const MANY_LONG_FAILURES = `import { describe, expect, test } from 'bun:test';

describe('the long failures', () => {
  for (let i = 0; i < 30; i += 1) {
    test('the long difference ' + i, () => {
      const expected: Record<string, string> = {};
      const received: Record<string, string> = {};
      for (let k = 0; k < 20; k += 1) {
        expected['key' + k] = 'expected ' + k + ' ' + 'e'.repeat(120);
        received['key' + k] = 'received ' + k + ' ' + 'r'.repeat(120);
      }
      expect(received).toEqual(expected);
    });
  }
});
`;

// Bun prints the list of the failed tests again at the end of a run when many lines come after the last failure.
const FAILURE_BEFORE_MANY_PASSES = `import { describe, expect, test } from 'bun:test';

describe('the suite with failures and many tests that pass', () => {
  for (let i = 0; i < 12; i += 1) {
    test('the planted test fails on an assertion ' + i, () => {
      expect(1).toBe(2);
    });
  }

  for (let i = 0; i < 48; i += 1) {
    test('the passing test ' + i, () => {
      expect(1).toBe(1);
    });
  }
});
`;

// With its heading, the section of this tree has exactly 300 lines: one block of 11 lines and 24 blocks of 12 lines.
const SECTION_AT_ITS_LIMIT = `import { describe, expect, test } from 'bun:test';

function longDifference(): void {
  const expected: Record<string, string> = {};
  const received: Record<string, string> = {};
  for (let k = 0; k < 20; k += 1) {
    expected['key' + k] = 'expected ' + k + ' ' + 'e'.repeat(120);
    received['key' + k] = 'received ' + k + ' ' + 'r'.repeat(120);
  }
  expect(received).toEqual(expected);
}

describe('the section at its limit', () => {
  test('the long difference 0', longDifference);

  test('the message of nine lines', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 9; i += 1) lines.push('the line ' + i);
    throw new Error(lines.join('\\n'));
  });

  for (let i = 1; i < 25; i += 1) {
    test('the long difference ' + i, longDifference);
  }
});
`;

// The test 'the assertion before two tests that pass' fails after a passing test that prints the lines of a failure.
// With the variable CLAUDECODE, Bun prints no line `(pass)`, so nothing separates the printed lines from its message.
// The last test passes and prints a line that starts like the message of a test that reached its time limit.
const FORMS_OF_A_FAILURE = `import { beforeEach, describe, expect, test } from 'bun:test';

function helper(): never {
  throw new Error('thrown in a helper');
}

describe('the other forms of a failure', () => {
  test('the difference of two objects', () => {
    expect({ held: false, name: 'x' }).toEqual({ held: true, name: 'x' });
  });

  test('the difference of two arrays with two changes far apart', () => {
    const expected: string[] = [];
    const received: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      expected.push('line ' + i + ' value');
      received.push(i === 0 || i === 39 ? 'line ' + i + ' CHANGED' : 'line ' + i + ' value');
    }
    expect(received).toEqual(expected);
  });

  test('the difference with 600 keys', () => {
    const expected: Record<string, string> = {};
    const received: Record<string, string> = {};
    for (let i = 0; i < 600; i += 1) {
      expected['key' + i] = 'expected ' + i;
      received['key' + i] = 'received ' + i;
    }
    expect(received).toEqual(expected);
  });

  test('the difference with long lines', () => {
    const expected: Record<string, string> = {};
    const received: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) {
      expected['key' + i] = 'expected ' + i + ' ' + 'e'.repeat(300);
      received['key' + i] = 'received ' + i + ' ' + 'r'.repeat(300);
    }
    expect(received).toEqual(expected);
  });

  test('the planted test throws', () => {
    throw new Error('the planted test throws');
  });

  test('the test throws a value that is not an error', () => {
    throw undefined;
  });

  test('the error has another name', () => {
    const error = new Error('the error has another name');
    error.name = 'Failure';
    throw error;
  });

  test('the error comes from a helper', () => {
    helper();
  });

  test('the message has 12 lines and three lines of position', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 12; i += 1) lines.push('the line ' + i);
    lines.push('      at /nowhere/a.test.ts:1:2)', 'at /nowhere/b.test.ts:3:4', 'at /nowhere/c.test.ts:5:6');
    throw new Error(lines.join('\\n'));
  });

  test('the test prints a line of a failure and then throws', () => {
    console.log('error: the line that the test prints');
    throw new TypeError('the message of the throw');
  });

  test('the test prints 20,100 lines and then throws', () => {
    for (let i = 0; i < 20100; i += 1) console.log('the line ' + i + ' that the test prints');
    throw new Error('thrown after 20,100 lines');
  });

  test('the message has more than one line', () => {
    throw new Error(
      'the first line\\nthe line that has TypeError: in the middle\\nthe second line\\n      at /nowhere/a.test.ts:1:2)\\nat /nowhere/b.test.ts:3:4\\n' +
        'x'.repeat(240) +
        '\\n      at /' +
        'long/'.repeat(60) +
        ':5:6',
    );
  });

  test('the test passes and prints the line with the count of Bun', () => {
    console.log('1 tests failed:');
    expect(1).toBe(1);
  });

  test('the test prints the line with the count and then throws', () => {
    console.log('1 tests failed:');
    throw new Error('thrown after the line with the count');
  });

  test('the test reaches its time limit', async () => {
    await new Promise(() => {});
  }, 50);

  test('the line with characters of more than one byte', () => {
    expect('ab' + '\\u00e9\\u6f22\\u{1F600}'.repeat(80)).toBe('x');
  });

  test('the test passes and prints the lines of a failure', () => {
    console.log('(fail) the line that a passing test prints');
    console.log('error: the line that a passing test prints');
    console.log('(fail) the line that a passing test prints after an error');
    console.log('Expected: the line that a passing test prints');
    console.log('      at /nowhere/a.test.ts:1:2)');
    expect(1).toBe(1);
  });

  test('the assertion before two tests that pass', () => {
    expect(1).toBe(2);
  });

  test('the test passes and prints nothing', () => {
    expect(1).toBe(1);
  });

  test('the test passes and prints a line that starts like the message of a time limit', () => {
    console.log('  ^ the line that a passing test prints');
    expect(1).toBe(1);
  });
});

describe('the suite with a hook that reached its time limit', () => {
  beforeEach(async () => {
    await new Promise(() => {});
  }, 50);

  test('the test of the suite', () => {
    expect(1).toBe(1);
  });
});
`;

// The two steps of the evaluation read these files in the copy of the tree. Each one needs no database, and each one
// ends with the status 1 when the step names no server of the tests. The script gives the server of its run to the step.
const PYTHON_TEST_PASSES = `import os
import unittest
from urllib.parse import urlparse


class Planted(unittest.TestCase):
    def test_the_planted_test_passes(self):
        server = urlparse(os.environ["TEST_DATABASE_URL"])
        self.assertEqual((server.hostname, server.port), ("127.0.0.1", 1))
`;

const PYTHON_TEST_FAILS = `import unittest


class Planted(unittest.TestCase):
    def test_the_planted_test_fails(self):
        self.assertEqual(1, 2)
`;

const REPLAY_WITHOUT_DATABASE = `#!/usr/bin/env bash
set -euo pipefail
server="\${TEST_DATABASE_URL#*@}"
if [ "$server" != "${GIVEN_SERVER}" ]; then
  echo "modegolden: TEST_DATABASE_URL names '$server'." >&2
  exit 1
fi
`;

const REPLAY_FAILS = `#!/usr/bin/env bash
echo 'modegolden: the two replays differ.' >&2
exit 1
`;

/** A test that runs in the copy and stops the container of the database of Compose of the run. */
const stopsTheDatabase = (project: string): string => `import { describe, expect, test } from 'bun:test';

describe('the planted suite', () => {
  test('the planted test stops the container of the database and fails', () => {
    const listed = Bun.spawnSync(['docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=${project}']);
    const id = listed.stdout.toString().trim();
    const stopped = Bun.spawnSync(['docker', 'stop', '--time', '5', id]);
    console.log('planted: the container ' + id + ' of the project ${project} stopped with the status ' + stopped.exitCode);
    expect(listed.exitCode).toBe(0);
    expect(id).not.toBe('');
    expect(stopped.exitCode).toBe(0);
    expect(1).toBe(2);
  });
});
`;

interface Run {
  status: number;
  /** The standard output and the error output of the script, in their order. */
  output: string;
  /** The directory of the run, which is also its TMPDIR. */
  directory: string;
}

interface Outcome {
  run: Run;
  tree: string;
  /** The mode, the size and the time of each file of the tree, before the run and after it. */
  before: string[];
  after: string[];
}

interface Section {
  shown: number;
  total: number;
  /** The index of the heading in the lines of the output. */
  at: number;
  /** One block for each failed test of the section. The first line of a block is the line `(fail)` of the test. */
  blocks: string[][];
}

const created: string[] = [];
/** The labels of the scratch directories of this file. */
const LABELS = ['verify-script-tree', 'verify-script-run', 'verify-script-artifacts'];
/** A check of the scratch directories starts a second process of Bun and waits for its end. */
const SCRATCH_LIMIT = 60_000;

/** Stops the test with a message. Bun 1.4.4 has no function `fail` in `bun:test`. */
function fail(message: string): never {
  throw new Error(message);
}

/**
 * Makes a small tree for one run of the script. The tree has the manifests and the lockfiles of the repository, the
 * script, the two files of the evaluation that its steps read, and the given test files. The type check of the tree
 * does nothing, because the tree has no source. `scripts` replaces commands of the manifest of the root, and `files`
 * copies more files of the repository into the tree.
 */
async function makeTree(tests: Record<string, string>, options: { scripts?: Record<string, string>; files?: string[] } = {}): Promise<string> {
  const tree = await createScratch('verify-script-tree');
  created.push(tree);
  for (const name of ['package.json', 'bun.lock', 'web/package.json', 'web/bun.lock', SCRIPT, ...(options.files ?? [])]) {
    mkdirSync(dirname(join(tree, name)), { recursive: true });
    copyFileSync(resolve(ROOT, name), join(tree, name));
  }
  const manifest = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  manifest.scripts.typecheck = 'echo typecheck';
  Object.assign(manifest.scripts, options.scripts);
  writeFileSync(join(tree, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [name, content] of Object.entries({ 'eval/tests/test_planted.py': PYTHON_TEST_PASSES, 'eval/modegolden/check.sh': REPLAY_WITHOUT_DATABASE, ...tests })) {
    mkdirSync(dirname(join(tree, name)), { recursive: true });
    writeFileSync(join(tree, name), content);
  }
  return tree;
}

/**
 * Runs the script on the tree and waits for its end. The command gets a clean environment. `TEST_DATABASE_URL` names
 * the local host, so the script starts no server: the planted tests use no database.
 */
async function runVerify(tree: string, variables: Record<string, string>): Promise<Run> {
  const directory = await createScratch('verify-script-run');
  created.push(directory);
  const child = Bun.spawn({
    cmd: ['bash', '-c', 'exec bash "$0" 2>&1', join(tree, SCRIPT)],
    cwd: directory,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: directory,
      LOOPER_RESOURCE_PREFIX: `verify_script_${process.pid}`,
      LOOPER_RESOURCE_CLEANUP_FILE: join(directory, 'cleanup.sh'),
      TEST_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:1/deep_sprinter',
      ...variables,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { status, output, directory };
}

/** Makes the tree, runs the script on it, and records the files of the tree before the run and after it. */
async function exercise(
  tests: Record<string, string>,
  options: { variables?: Record<string, string>; scripts?: Record<string, string>; files?: string[] } = {},
): Promise<Outcome> {
  const tree = await makeTree(tests, { scripts: options.scripts, files: options.files });
  const before = snapshot(tree);
  const run = await runVerify(tree, options.variables ?? {});
  return { run, tree, before, after: snapshot(tree) };
}

/** The section of the messages, from its heading to the line `FAIL:`. The value is `null` without a heading. */
function messagesOf(output: string): Section | null {
  const lines = output.split('\n');
  const at = lines.findIndex((line) => HEADING.test(line));
  if (at < 0) return null;
  const match = HEADING.exec(lines[at]);
  if (!match) throw new Error(`The heading of the messages does not match: ${lines[at]}`);
  const blocks: string[][] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.startsWith('FAIL: ')) break;
    if (line.startsWith('(fail) ') || blocks.length === 0) blocks.push([]);
    blocks[blocks.length - 1].push(line);
  }
  return { shown: Number(match[1]), total: Number(match[2]), at, blocks };
}

/** The section of the messages in the output of the run. The test stops when the output has no section. */
function sectionOf(outcome: Outcome): Section {
  return messagesOf(outcome.run.output) ?? fail('The output has no section of the messages.');
}

/**
 * The part of the output that Looper keeps as the context of a failure: `boundedContextOf` in
 * `internal/looper/failure.go` of Looper 0.12.1.
 */
function failureContext(output: string): string {
  const lines = output.split('\n').slice(-CONTEXT_LINES).join('\n').trim();
  const bytes = Buffer.from(lines, 'utf8');
  if (bytes.length <= CONTEXT_BYTES) return lines;
  let start = bytes.length - (CONTEXT_BYTES - Buffer.byteLength(ELLIPSIS));
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return ELLIPSIS + bytes.subarray(start).toString('utf8');
}

/** The block without the duration in its line `(fail)`, and with `POSITION` for its line of the position. */
function normalize(block: string[]): string[] {
  return block.map((line) => (POSITION_LINE.test(line) ? POSITION : line.replace(/ \[[\d.]+m?s\]$/, '')));
}

/** The bytes of the block, with one byte for the line break after each line. */
function bytesOf(block: string[]): number {
  return block.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1, 0);
}

/** The block of the test with the given first line, without its duration. */
function blockOf(section: Section, first: string): string[] {
  const prefix = first.replace(/ \[[\d.]+m?s\]$/, '');
  const block = section.blocks.find((lines) => lines[0].replace(/ \[[\d.]+m?s\]$/, '') === prefix);
  if (!block) throw new Error(`The section has no block for the test "${prefix}".`);
  return block;
}

/** The index of the last line that passes the test, or -1. */
function lastIndex(lines: string[], passes: (line: string) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i -= 1) if (passes(lines[i])) return i;
  return -1;
}

/** The mode, the size and the time of each file of the tree. */
function snapshot(tree: string): string[] {
  const entries: string[] = [];
  const walk = (relative: string): void => {
    for (const name of readdirSync(join(tree, relative)).sort()) {
      const path = join(relative, name);
      const status = statSync(join(tree, path));
      if (status.isDirectory()) walk(path);
      else entries.push(`${path} ${status.mode} ${status.size} ${status.mtimeMs}`);
    }
  };
  walk('');
  return entries;
}

/** The directory of the process, or an empty string for a process that ended or that belongs to another user. */
function cwdOf(pid: string): string {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return '';
  }
}

/** The numbers of the processes that run in the directory or in a directory below it. */
function processesIn(directory: string): string[] {
  return readdirSync('/proc')
    .filter((name) => /^[0-9]+$/.test(name))
    .filter((pid) => cwdOf(pid).startsWith(directory));
}

/** The run changed no file of the tree, and it left no file in its TMPDIR and no process. */
function expectNothingLeft(outcome: Outcome): void {
  expect(outcome.after).toEqual(outcome.before);
  expect(readdirSync(outcome.run.directory).sort()).toEqual(['cleanup.sh']);
  expect(processesIn(outcome.tree)).toEqual([]);
  expect(processesIn(outcome.run.directory)).toEqual([]);
}

describe('the verify command', () => {
  test('bun run verify starts scripts/verify.sh with Bash', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(manifest.scripts.verify).toBe(`bash ${SCRIPT}`);
  });

  // `bash -n` parses the script and runs no command, so this test starts no database.
  test('Bash parses scripts/verify.sh', () => {
    expect(readFileSync(resolve(ROOT, SCRIPT), 'utf8').split('\n')[0]).toBe('set -euo pipefail');
    const parsed = Bun.spawnSync(['bash', '-n', SCRIPT], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    expect({ exitCode: parsed.exitCode, stderr: parsed.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' });
  });
});

describe('the message of a failed test in the output of the verify command', () => {
  afterAll(async () => {
    for (const path of created) await removeScratch(path);
  });

  describe('one test fails on an assertion', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': ONE_FAILED_ASSERTION });
    }, TIME_LIMIT);

    // Item 5 of the acceptance.
    test('the command ends with a status other than 0, and the output has the name of the test', () => {
      expect(outcome.run.status).not.toBe(0);
      expect(outcome.run.output).toContain('(fail) the planted suite > the planted test fails on an assertion [');
      expect(outcome.run.output.trimEnd().split('\n').at(-1)).toBe(LAST_LINE);
    });

    // Item 1 of the acceptance: the lines are in the form in which Bun prints them.
    test('the output has the line error:, the lines Expected: and Received:, and the line of the position', () => {
      const section = sectionOf(outcome);
      expect(section.blocks).toHaveLength(1);
      expect(normalize(section.blocks[0])).toEqual([
        '(fail) the planted suite > the planted test fails on an assertion',
        'error: expect(received).toBe(expected)',
        'Expected: 2',
        'Received: 1',
        POSITION,
      ]);
      expect(section.blocks[0].at(-1)).toMatch(/^ +at <anonymous> \(.+\/planted\.test\.ts:5:15\)$/);
    });

    // Item 2 of the acceptance.
    test('the lines stand after the summary lines of the test run and before the last line FAIL:', () => {
      const section = sectionOf(outcome);
      const lines = outcome.run.output.split('\n');
      const summary = lastIndex(lines, (line) => SUMMARY.test(line));
      expect(summary).toBeGreaterThan(0);
      expect(lines.slice(summary + 1, section.at)).toEqual(['error: script "test" exited with code 1']);
      expect(lines.slice(section.at + 1 + section.blocks[0].length).filter((line) => line !== '')).toEqual([LAST_LINE]);
    });

    test('the lines are in the last 24 lines and in the last 2,048 bytes of the output', () => {
      const block = sectionOf(outcome).blocks[0];
      expect(block.length + 2).toBeLessThanOrEqual(CONTEXT_LINES);
      expect(failureContext(outcome.run.output)).toContain(block.join('\n'));
    });

    // Item 8 of the acceptance, after a failure.
    test('the command changes no file of the tree, and it leaves no file and no process', () => {
      expectNothingLeft(outcome);
    });
  });

  describe('the command of the tests ends with the status 0 but prints a failed test', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': ONE_FAILED_ASSERTION }, { scripts: { test: 'bun test || true' } });
    }, TIME_LIMIT);

    test('the output has the messages before the last line FAIL: of the script', () => {
      const section = sectionOf(outcome);
      expect(outcome.run.status).toBe(1);
      expect(outcome.run.output).toContain('bun run test: 1 pass, 1 fail, in 1 summary lines.');
      expect(normalize(section.blocks[0])).toEqual([
        '(fail) the planted suite > the planted test fails on an assertion',
        'error: expect(received).toBe(expected)',
        'Expected: 2',
        'Received: 1',
        POSITION,
      ]);
      const lines = outcome.run.output.split('\n');
      expect(lines.slice(section.at + 1 + section.blocks[0].length).filter((line) => line !== '')).toEqual([
        'FAIL: bun run test reported 1 failed test(s).',
      ]);
    });
  });

  // Bun prints lines `(pass)` in a terminal, and it prints none when CLAUDECODE is set.
  for (const [label, variables] of [['in a terminal', {}], ['with CLAUDECODE', { CLAUDECODE: '1' }]] as const) {
    describe(label, () => {
      let outcome: Outcome;

      beforeAll(async () => {
        outcome = await exercise({ 'planted.test.ts': FORMS_OF_A_FAILURE }, { variables });
      }, TIME_LIMIT);

      const block = (name: string): string[] =>
        blockOf(sectionOf(outcome), `(fail) the other forms of a failure > ${name}`);

      test('a test that throws has its line of the error and its position', () => {
        expect(normalize(block('the planted test throws'))).toEqual([
          '(fail) the other forms of a failure > the planted test throws',
          'error: the planted test throws',
          POSITION,
        ]);
        expect(normalize(block('the test prints a line of a failure and then throws'))).toEqual([
          '(fail) the other forms of a failure > the test prints a line of a failure and then throws',
          'TypeError: the message of the throw',
          POSITION,
        ]);
      });

      test('a test that prints more lines than the register of the script keeps has its line of the error', () => {
        expect(normalize(block('the test prints 20,100 lines and then throws'))).toEqual([
          '(fail) the other forms of a failure > the test prints 20,100 lines and then throws',
          'error: thrown after 20,100 lines',
          POSITION,
        ]);
      });

      test('a thrown value that is not an error, and an error with another name, have their first line', () => {
        expect(normalize(block('the test throws a value that is not an error'))).toEqual([
          '(fail) the other forms of a failure > the test throws a value that is not an error',
          'error: undefined',
          POSITION,
        ]);
        expect(normalize(block('the error has another name'))).toEqual([
          '(fail) the other forms of a failure > the error has another name',
          'Failure: the error has another name',
          POSITION,
        ]);
      });

      test('a difference has its lines that changed, and it has no context line and no line @@', () => {
        expect(normalize(block('the difference of two objects'))).toEqual([
          '(fail) the other forms of a failure > the difference of two objects',
          'error: expect(received).toEqual(expected)',
          '-   "held": true,',
          '+   "held": false,',
          '- Expected  - 1',
          '+ Received  + 1',
          POSITION,
        ]);
        expect(normalize(block('the difference of two arrays with two changes far apart'))).toEqual([
          '(fail) the other forms of a failure > the difference of two arrays with two changes far apart',
          'error: expect(received).toEqual(expected)',
          '-   "line 0 value",',
          '+   "line 0 CHANGED",',
          '-   "line 39 value",',
          '+   "line 39 CHANGED",',
          '- Expected  - 2',
          '+ Received  + 2',
          POSITION,
        ]);
      });

      test('a difference with more lines than the block keeps has its line of error and its position', () => {
        const long = block('the difference with 600 keys');
        expect(long).toHaveLength(MAX_LINES);
        expect(long[1]).toBe('error: expect(received).toEqual(expected)');
        expect(long.slice(2, -1).every((line) => line.startsWith('-   "key'))).toBe(true);
        expect(long.at(-1)).toMatch(POSITION_LINE);
      });

      test('a message with two lines of position keeps the two, in their order', () => {
        expect(normalize(block('the error comes from a helper'))).toEqual([
          '(fail) the other forms of a failure > the error comes from a helper',
          'error: thrown in a helper',
          expect.stringMatching(/^ +at helper \(.+:\d+:\d+\)$/),
          POSITION,
        ]);
      });

      test('a message with more lines than the block permits keeps its last two lines of position', () => {
        expect(normalize(block('the message has 12 lines and three lines of position'))).toEqual([
          '(fail) the other forms of a failure > the message has 12 lines and three lines of position',
          'error: the line 1',
          ...Array.from({ length: 8 }, (_, i) => `the line ${i + 2}`),
          'at /nowhere/c.test.ts:5:6',
          POSITION,
        ]);
      });

      test('a message of more than one line keeps its lines in order, and a line of 240 bytes stays whole', () => {
        // The last line `at` that the message names has 315 bytes. The cut keeps 237 bytes, then the ellipsis follows.
        const lines = normalize(block('the message has more than one line')).slice(1);
        const cut = '      at /' + 'long/'.repeat(45) + 'lo' + ELLIPSIS;
        expect(lines).toEqual([
          'error: the first line',
          'the line that has TypeError: in the middle',
          'the second line',
          '      at /nowhere/a.test.ts:1:2)',
          'at /nowhere/b.test.ts:3:4',
          'x'.repeat(MAX_LINE_BYTES),
          cut,
          POSITION,
        ]);
        expect(Buffer.byteLength(cut, 'utf8')).toBe(MAX_LINE_BYTES);
      });

      test('a failure after a line with the count of Bun has its block, and a time limit after it also', () => {
        expect(normalize(block('the test prints the line with the count and then throws'))).toEqual([
          '(fail) the other forms of a failure > the test prints the line with the count and then throws',
          'error: thrown after the line with the count',
          POSITION,
        ]);
        expect(normalize(block('the test reaches its time limit'))).toEqual([
          '(fail) the other forms of a failure > the test reaches its time limit',
          '  ^ this test timed out after 50ms.',
        ]);
      });

      test('a test that reached its time limit has the line of Bun after its line (fail)', () => {
        expect(normalize(block('the test reaches its time limit'))).toEqual([
          '(fail) the other forms of a failure > the test reaches its time limit',
          '  ^ this test timed out after 50ms.',
        ]);
      });

      test('a hook that reached its time limit has the line of Bun after the line (fail) of its test', () => {
        const name = '(fail) the suite with a hook that reached its time limit > the test of the suite';
        expect(normalize(blockOf(sectionOf(outcome), name))).toEqual([
          name,
          '  ^ a beforeEach/afterEach hook timed out for this test.',
        ]);
      });

      test('a line (fail) that a test prints gives a block from the line error: that follows it', () => {
        const section = sectionOf(outcome);
        expect(blockOf(section, '(fail) the line that a passing test prints')).toEqual([
          '(fail) the line that a passing test prints',
        ]);
        expect(blockOf(section, '(fail) the line that a passing test prints after an error')).toEqual([
          '(fail) the line that a passing test prints after an error',
          'error: the line that a passing test prints',
        ]);
      });

      // The line that the next test prints starts like the message of a test that reached its time limit.
      test('the block of a failed test keeps its lines when the next test prints a line that starts with ^', () => {
        expect(normalize(block('the assertion before two tests that pass'))).toEqual([
          '(fail) the other forms of a failure > the assertion before two tests that pass',
          'error: expect(received).toBe(expected)',
          'Expected: 2',
          'Received: 1',
          POSITION,
        ]);
      });

      test('a line of more than 240 bytes ends with an ellipsis, and each character stays whole', () => {
        const multiByte = block('the line with characters of more than one byte');
        const received = multiByte.find((line) => line.startsWith('Received: '));
        if (!received) throw new Error(`The block has no line that starts with Received: ${JSON.stringify(multiByte)}`);
        // Before the groups, the line has 13 bytes. A group has 9 bytes. The cut keeps 237 bytes, so it ends after 8
        // bytes of the 25th group, in the character of four bytes. The script removes that part.
        expect(received.startsWith('Received: "abé漢')).toBe(true);
        expect(received.endsWith('漢…')).toBe(true);
        expect(Buffer.byteLength(received, 'utf8')).toBe(237);
        expect(normalize(multiByte).slice(1)).toEqual([
          'error: expect(received).toBe(expected)',
          'Expected: "x"',
          received,
          POSITION,
        ]);
        expect(outcome.run.output).not.toContain(REPLACEMENT);
      });

      test('a message with long lines stops at 1,600 bytes, and its line of the position is whole', () => {
        const long = block('the difference with long lines');
        expect(long.length).toBeGreaterThanOrEqual(3);
        expect(long.length).toBeLessThanOrEqual(MAX_LINES);
        expect(bytesOf(long)).toBeGreaterThanOrEqual(MAX_TEST_BYTES - 8);
        expect(bytesOf(long)).toBeLessThanOrEqual(MAX_TEST_BYTES);
        expect(long.at(-1)).toMatch(POSITION_LINE);
        expect(long.slice(1, -1).filter((line) => line.endsWith(ELLIPSIS)).length).toBeGreaterThanOrEqual(5);
        for (const line of long.slice(1, -1)) {
          expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(MAX_LINE_BYTES);
        }
      });
    });
  }

  describe('more tests fail than the section shows', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': MANY_SMALL_FAILURES });
    }, TIME_LIMIT);

    // Item 3 of the acceptance: at most 25 tests.
    test('the section has the last 25 failed tests, and the names of the 25 last failed tests come before it', () => {
      const section = sectionOf(outcome);
      expect(section.shown).toBe(MAX_TESTS);
      expect(section.total).toBe(30);
      expect(section.blocks.map((current) => normalize(current)[0])).toEqual(
        Array.from({ length: MAX_TESTS }, (_, i) => `(fail) the small failures > the failed assertion ${i + 5}`),
      );
      const names = outcome.run.output.split('\n').filter((line) => line.startsWith('(fail) '));
      expect(names.slice(0, MAX_TESTS).map((name) => normalize([name])[0])).toEqual(
        Array.from({ length: MAX_TESTS }, (_, i) => `(fail) the small failures > the failed assertion ${i + 5}`),
      );
      expect(section.blocks.every((block) => normalize(block).length === 5)).toBe(true);
    });
  });

  describe('the lines of the failed tests are more than the section permits', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': MANY_LONG_FAILURES });
    }, TIME_LIMIT);

    // Item 3 of the acceptance: at most 12 lines for each test and at most 300 lines.
    test('each block has at most 12 lines, and the section has at most 300 lines with its heading', () => {
      const section = sectionOf(outcome);
      expect(section.total).toBe(30);
      expect(section.blocks).toHaveLength(section.shown);
      for (const current of section.blocks) {
        expect(current.length).toBeGreaterThanOrEqual(1);
        expect(current.length).toBeLessThanOrEqual(MAX_LINES);
        expect(current[0].startsWith('(fail) ')).toBe(true);
        expect(current.slice(1).some((line) => line.startsWith('(fail) '))).toBe(false);
      }
      const linesOfBlocks = section.blocks.reduce((sum, current) => sum + current.length, 0);
      expect(linesOfBlocks + 1).toBeLessThanOrEqual(MAX_SECTION_LINES);
    });

    test('the section has the last 24 tests, because 25 blocks of 12 lines and the heading exceed 300 lines', () => {
      const section = sectionOf(outcome);
      expect(section.blocks[0]).toHaveLength(MAX_LINES);
      expect(section.shown).toBe(24);
      expect(section.blocks.map((current) => normalize(current)[0])).toEqual(
        Array.from({ length: 24 }, (_, i) => `(fail) the long failures > the long difference ${i + 6}`),
      );
      expect(outcome.run.status).not.toBe(0);
      expect(outcome.run.output.trimEnd().split('\n').at(-1)).toBe(LAST_LINE);
    });
  });

  describe('Bun prints the list of the failed tests at the end of the run', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': FAILURE_BEFORE_MANY_PASSES });
    }, TIME_LIMIT);

    const names = Array.from(
      { length: 12 },
      (_, i) => `(fail) the suite with failures and many tests that pass > the planted test fails on an assertion ${i}`,
    );
    const message = ['error: expect(received).toBe(expected)', 'Expected: 2', 'Received: 1', POSITION];

    test('each failed test has one block, with the lines of its message', () => {
      expect(outcome.run.output).toContain('\n12 tests failed:\n');
      const section = sectionOf(outcome);
      expect(section.total).toBe(names.length);
      expect(section.blocks.map((block) => normalize(block)[0])).toEqual(names);
      for (const block of section.blocks) expect(normalize(block).slice(1)).toEqual(message);
      expect(outcome.run.status).not.toBe(0);
      expect(outcome.run.output.trimEnd().split('\n').at(-1)).toBe(LAST_LINE);
    });

    test('the list of the names before the end of the log has the name of each test one time', () => {
      const output = outcome.run.output.split('\n');
      const step = output.indexOf('copy, limit of 2400 seconds: bun run test');
      expect(step).toBeGreaterThan(0);
      const listed = output.slice(step + 1, step + 1 + names.length).map((line) => line.replace(/ \[[\d.]+m?s\]$/, ''));
      expect(listed).toEqual(names);
      expect(output[step + 1 + names.length]).toMatch(/^\(pass\) /);
    });
  });

  describe('the section has exactly the lines that it permits', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': SECTION_AT_ITS_LIMIT });
    }, TIME_LIMIT);

    test('the section has 300 lines with its heading, and it has 25 blocks', () => {
      const section = sectionOf(outcome);
      expect(section.shown).toBe(MAX_TESTS);
      expect(section.total).toBe(26);
      expect(section.blocks).toHaveLength(MAX_TESTS);
      expect(section.blocks.reduce((sum, current) => sum + current.length, 0) + 1).toBe(MAX_SECTION_LINES);
    });

    test('the section keeps the block of 11 lines that comes before the last 24 blocks', () => {
      const section = sectionOf(outcome);
      expect(normalize(section.blocks[0])).toEqual([
        '(fail) the section at its limit > the message of nine lines',
        'error: the line 1',
        ...Array.from({ length: 8 }, (_, i) => `the line ${i + 2}`),
        POSITION,
      ]);
      const firstLines = section.blocks.map((current) => normalize(current)[0]);
      expect(firstLines[1]).toBe('(fail) the section at its limit > the long difference 1');
      expect(firstLines[MAX_TESTS - 1]).toBe('(fail) the section at its limit > the long difference 24');
      expect(outcome.run.status).not.toBe(0);
    });
  });

  describe('a step that is not a test fails', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({}, { scripts: { typecheck: 'echo "a type error" >&2; exit 1' } });
    }, TIME_LIMIT);

    test('the output has no section of the messages, and its last lines are the end of the log and FAIL:', () => {
      expect(outcome.run.status).toBe(1);
      expect(messagesOf(outcome.run.output)).toBeNull();
      expect(outcome.run.output).not.toMatch(/^messages of the failed tests/m);
      expect(outcome.run.output).not.toContain('(fail) ');
      expect(outcome.run.output.trimEnd().split('\n').slice(-3)).toEqual([
        'a type error',
        'error: script "typecheck" exited with code 1',
        'FAIL: bun run typecheck ended with status 1 in the copy. 124 is the end of the time limit.',
      ]);
    });
  });

  describe('each test passes', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({ 'planted.test.ts': EACH_TEST_PASSES, 'web/smoke.test.ts': EACH_TEST_PASSES });
    }, TIME_LIMIT);

    // Item 4 of the acceptance.
    test('the output of the step bun run test does not change, and the command ends with the status 0', () => {
      expect(outcome.run.status).toBe(0);
      expect(messagesOf(outcome.run.output)).toBeNull();
      expect(outcome.run.output.trimEnd().split('\n')).toEqual([
        'PostgreSQL server: the server of TEST_DATABASE_URL',
        expect.stringMatching(/^copy of the tree: .+\/ds-verify\.[A-Za-z0-9]{8}\/clean$/),
        'copy, limit of 600 seconds: bun install --frozen-lockfile',
        'copy, limit of 600 seconds: bun install --frozen-lockfile --cwd web',
        'copy, limit of 900 seconds: bun run typecheck',
        'copy, limit of 2400 seconds: bun run test',
        'bun run test: 2 pass, 0 fail, in 2 summary lines.',
        // The two steps of the evaluation come after the tests. Each one names the server of the run: the planted
        // test of Python and the planted replay end with the status 1 when the step names no server.
        PYTHON_STEP,
        MODEGOLDEN_STEP,
        expect.stringMatching(/^verify passed in \d+ seconds\.$/),
      ]);
    });

    // Item 8 of the acceptance, after a pass.
    test('the command changes no file of the tree, and it leaves no file and no process', () => {
      expectNothingLeft(outcome);
    });
  });

  describe('a test of Python fails', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({
        'planted.test.ts': EACH_TEST_PASSES,
        'web/smoke.test.ts': EACH_TEST_PASSES,
        'eval/tests/test_planted.py': PYTHON_TEST_FAILS,
      });
    }, TIME_LIMIT);

    test('the command ends with a status other than 0, names the command of Python, and runs no replay', () => {
      expect(outcome.run.status).toBe(1);
      const lines = outcome.run.output.trimEnd().split('\n');
      expect(lines.filter((line) => line.startsWith('copy, limit of') || line.startsWith('bun run test: '))).toEqual([
        'copy, limit of 600 seconds: bun install --frozen-lockfile',
        'copy, limit of 600 seconds: bun install --frozen-lockfile --cwd web',
        'copy, limit of 900 seconds: bun run typecheck',
        'copy, limit of 2400 seconds: bun run test',
        'bun run test: 2 pass, 0 fail, in 2 summary lines.',
        PYTHON_STEP,
      ]);
      // The end of the log of the step of Python comes before the line FAIL: that names its command.
      expect(lines.slice(-3)).toEqual(['', 'FAILED (failures=1)', PYTHON_FAIL]);
      expect(outcome.run.output).not.toContain('bun run modegolden');
      expect(messagesOf(outcome.run.output)).toBeNull();
    });

    test('the command changes no file of the tree, and it leaves no file and no process', () => {
      expectNothingLeft(outcome);
    });
  });

  describe('the replay of modegolden fails', () => {
    let outcome: Outcome;

    beforeAll(async () => {
      outcome = await exercise({
        'planted.test.ts': EACH_TEST_PASSES,
        'web/smoke.test.ts': EACH_TEST_PASSES,
        'eval/modegolden/check.sh': REPLAY_FAILS,
      });
    }, TIME_LIMIT);

    test('the command ends with a status other than 0, names the replay, and the step of Python passed before it', () => {
      expect(outcome.run.status).toBe(1);
      const lines = outcome.run.output.trimEnd().split('\n');
      expect(lines.filter((line) => line.startsWith('copy, limit of') || line.startsWith('bun run test: '))).toEqual([
        'copy, limit of 600 seconds: bun install --frozen-lockfile',
        'copy, limit of 600 seconds: bun install --frozen-lockfile --cwd web',
        'copy, limit of 900 seconds: bun run typecheck',
        'copy, limit of 2400 seconds: bun run test',
        'bun run test: 2 pass, 0 fail, in 2 summary lines.',
        PYTHON_STEP,
        MODEGOLDEN_STEP,
      ]);
      // The end of the log of the step of the replay comes before the line FAIL: that names the replay.
      expect(lines.slice(-3)).toEqual(['modegolden: the two replays differ.', 'error: script "modegolden" exited with code 1', MODEGOLDEN_FAIL]);
    });

    test('the command changes no file of the tree, and it leaves no file and no process', () => {
      expectNothingLeft(outcome);
    });
  });

  // The two steps of the evaluation read the same log variable as the step of the tests. The summary of the tests
  // must read the log of that step after the two steps replaced the variable.
  test('the summary of the tests comes before the two steps of the evaluation, and each step has its time limit', () => {
    const script = readFileSync(resolve(ROOT, SCRIPT), 'utf8');
    const order = ['step 2400 bun run test', 'TEST_LOG="$LOG"', `step ${EVALUATION_LIMIT} python3 -B -m unittest discover -s eval/tests`, `step ${EVALUATION_LIMIT} bun run modegolden`, 'verify passed in'].map(
      (text) => script.indexOf(text),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(script).toContain('STEP_ENV=(TEST_DATABASE_URL="$URL")');
  });
});

/** `true` when Docker with the Compose plugin answers on this machine. The test of the log of Compose needs it. */
const composeUsable = (): boolean => {
  for (const command of [['docker', 'info'], ['docker', 'compose', 'version']]) {
    if (Bun.spawnSync(command, { stdout: 'ignore', stderr: 'ignore', timeout: 20_000 }).exitCode !== 0) return false;
  }
  return true;
};

describe.skipIf(!composeUsable())('the PostgreSQL container of Compose stops during a run', () => {
  const project = `verify_script_${process.pid}_db`;
  /** A run of Looper keeps the artifacts of its operation in a directory like this one. */
  let artifacts: string;
  let temporary: Outcome;
  let ofArtifacts: Outcome;

  /** The directory that keeps the log of a run, in the directory of its parent. */
  const keptOf = (parent: string): string =>
    readdirSync(parent).find((name) => name.startsWith('ds-verify-postgres-log.')) ?? fail(`The run left no directory of the log in ${parent}.`);

  beforeAll(async () => {
    // The caller names no server, so the script starts the server of Compose of the run.
    const tests = { 'planted.test.ts': stopsTheDatabase(project) };
    artifacts = await createScratch('verify-script-artifacts');
    created.push(artifacts);
    temporary = await exercise(tests, { variables: { TEST_DATABASE_URL: '' }, files: ['docker-compose.yml'] });
    ofArtifacts = await exercise(tests, { variables: { TEST_DATABASE_URL: '', LOOPER_ARTIFACT_DIR: artifacts }, files: ['docker-compose.yml'] });
  }, 2 * COMPOSE_LIMIT);

  afterAll(async () => {
    Bun.spawnSync(['docker', 'compose', '--project-name', project, 'down', '--volumes', '--remove-orphans'], { cwd: ROOT, stdout: 'ignore', stderr: 'ignore' });
    for (const path of created.splice(0)) await removeScratch(path);
  });

  /** The run failed on its test, its last line names the log in `parent`, and that log has the start and the stop. */
  const expectKeptLog = (outcome: Outcome, parent: string): string => {
    const kept = keptOf(parent);
    expect(outcome.run.status).toBe(1);
    expect(outcome.run.output).toContain('(fail) the planted suite > the planted test stops the container of the database and fails [');
    expect(outcome.run.output).toContain('private PostgreSQL server: Compose project ' + project);
    expect(outcome.run.output.trimEnd().split('\n').slice(-2)).toEqual([
      'FAIL: bun run test ended with status 1 in the copy. 124 is the end of the time limit.',
      `FAIL: the run failed. The log of the PostgreSQL container of Compose is in ${parent}/${kept}/postgres.log`,
    ]);
    // The log has the start of the database and the stop that the planted test made.
    const log = readFileSync(join(parent, kept, 'postgres.log'), 'utf8');
    expect(log).toContain('database system is ready to accept connections');
    expect(log).toMatch(/database system is shut down|received (fast |smart )?shutdown request/);
    return kept;
  };

  test('the run fails, and the script keeps the log of the container in a directory that stays after the run', () => {
    expectKeptLog(temporary, temporary.run.directory);
  });

  test('the cleanup removes the container, and the cleanup of Looper has the directory of the log', () => {
    const left = Bun.spawnSync(['docker', 'ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`]);
    expect(left.stdout.toString().trim()).toBe('');
    const kept = keptOf(temporary.run.directory);
    const cleanup = readFileSync(join(temporary.run.directory, 'cleanup.sh'), 'utf8');
    expect(cleanup).toContain(`rm -rf -- '${temporary.run.directory}/${kept}'`);
    // The directory of the log is the only entry that the run leaves in its directory.
    expect(readdirSync(temporary.run.directory).sort()).toEqual(['cleanup.sh', kept]);
    expect(temporary.after).toEqual(temporary.before);
  });

  test('a run of Looper keeps the log in its directory of artifacts, and the cleanup of Looper does not remove it', () => {
    const kept = expectKeptLog(ofArtifacts, artifacts);
    expect(readdirSync(join(artifacts, kept)).sort()).toEqual(['postgres.log']);
    expect(readdirSync(ofArtifacts.run.directory).sort()).toEqual(['cleanup.sh']);
    const cleanup = readFileSync(join(ofArtifacts.run.directory, 'cleanup.sh'), 'utf8');
    expect(cleanup).not.toContain('ds-verify-postgres-log');
    expect(ofArtifacts.after).toEqual(ofArtifacts.before);
  });
});

describe('the scratch directories of this file', () => {
  test('the file makes each scratch directory with createScratch', () => {
    // The pattern has no full name of a function, so the source of this test does not match it.
    expect(readFileSync(import.meta.path, 'utf8')).not.toMatch(/mk(d)?temp/i);
  });

  test('bun test --bail leaves no scratch directory of the file', async () => {
    // The hooks afterAll of this file remove the directories, and `bun test --bail` runs no hook afterAll.
    const run = await interruptedScratch({ shape: 'hook', ends: 'bail', labels: LABELS });
    expect(run.output).toContain('Bailed out after 1 failure');
    expect(run.made).toHaveLength(LABELS.length);
    expect(run.unregistered).toEqual([]);
    expect(run.left).toEqual([]);
    expect(run.processes).toEqual([]);
  }, SCRATCH_LIMIT);
});

// The other hooks afterAll of this file removed their directories before this one runs.
afterAll(() => {
  expect(leftScratch(), 'A scratch directory of a test of this file is still there.').toEqual([]);
});
