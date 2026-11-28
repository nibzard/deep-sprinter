import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const SCRIPT = 'scripts/verify.sh';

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
