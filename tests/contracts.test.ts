import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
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

/** Each module that the file names: an import, an export from, or a dynamic import. */
function modulesOf(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  const declared = ts.preProcessFile(source).importedFiles.map((imported) => imported.fileName);
  const dynamic = [...source.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  return [...declared, ...dynamic];
}

/** The path that a relative specifier names. A package keeps its name. */
function targetOf(file: string, specifier: string): string {
  return specifier.startsWith('.') ? resolve(dirname(file), specifier) : specifier;
}

/** `true` when the path is inside the directory, and is not the directory itself. */
function inside(directory: string, path: string): boolean {
  return path.startsWith(directory + sep);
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

  test('the domain modules import the domain and the limits only, and the limits import nothing', () => {
    const root = resolve(import.meta.dir, '../src');
    const domain = join(root, 'research');
    const limits = join(root, 'service', 'validation', 'limits');
    const files = listTypeScriptFiles(domain);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      for (const specifier of modulesOf(file)) {
        // A domain module reads no schema and no adapter (spec.md §3.2). It reads a limit from one file.
        const allowed = inside(domain, targetOf(file, specifier)) || targetOf(file, specifier) === limits;
        expect(allowed, `${relative(root, file)} imports ${specifier}`).toBe(true);
      }
    }
    expect(modulesOf(`${limits}.ts`)).toEqual([]);
  });

  test('the service imports the domains and no adapter', () => {
    const root = resolve(import.meta.dir, '../src');
    const allowed = [join(root, 'service'), join(root, 'research')];
    const packages = [/^zod$/, /^node:/];
    const files = listTypeScriptFiles(join(root, 'service'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      for (const specifier of modulesOf(file)) {
        // The service defines its outbound port `RunStore`. An adapter implements it (spec.md §3.2).
        const known = packages.some((pattern) => pattern.test(specifier)) || allowed.some((dir) => inside(dir, targetOf(file, specifier)));
        expect(known, `${relative(root, file)} imports ${specifier}`).toBe(true);
      }
    }
  });
});
