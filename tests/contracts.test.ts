import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createApiHandler } from '../src/api/index';
import { mapResearchModeToDepth } from '../src/research/runs/index';

function listTypeScriptFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTypeScriptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('contracts and module boundaries', () => {
  test('mapResearchModeToDepth maps fast/deep to /v1 quick/deep', () => {
    expect(mapResearchModeToDepth('fast')).toBe('quick');
    expect(mapResearchModeToDepth('deep')).toBe('deep');
  });

  test('createApiHandler serves /healthz and /v1/capabilities', async () => {
    const handler = createApiHandler();

    const healthRes = await handler(new Request('http://localhost/healthz'));
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, service: 'deep-sprinter' });

    const capRes = await handler(new Request('http://localhost/v1/capabilities'));
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as {
      writerModes: string[];
      sotaAvailable: boolean;
      limits: { fast: { maxWallClockMs: number }; deep: { maxWallClockMs: number } };
    };
    expect(caps.writerModes).toContain('default');
    expect(caps.limits.fast.maxWallClockMs).toBe(60_000);
    expect(caps.limits.deep.maxWallClockMs).toBe(120_000);
  });

  test('domain modules under src/research do not import outer layers', () => {
    const domainDir = resolve(import.meta.dir, '../src/research');
    const files = listTypeScriptFiles(domainDir);
    expect(files.length).toBeGreaterThan(0);

    const forbidden = /(?:from|import)\s+['"][^'"]*\/(?:api|persistence|worker|providers)(?:\/|['"])/;
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(forbidden.test(source)).toBe(false);
    }
  });
});
