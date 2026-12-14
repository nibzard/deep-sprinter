import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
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

/**
 * Each module that the source names for a value: an import or an export that is not of types only, or a dynamic
 * import. `import type { A } from 'm'` and `import { type A } from 'm'` bring types only, so the module needs no
 * package when the program runs.
 */
function valueModulesIn(source: string): string[] {
  const modules: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
      const named = clause?.namedBindings;
      const namedTypesOnly = clause?.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((element) => element.isTypeOnly);
      const typesOnly = ts.isExportDeclaration(node) ? node.isTypeOnly : clause?.isTypeOnly === true || namedTypesOnly;
      const specifier = node.moduleSpecifier;
      if (!typesOnly && specifier !== undefined && ts.isStringLiteral(specifier)) modules.push(specifier.text);
    }
    if (ts.isCallExpression(node)) {
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
      const specifier = node.arguments[0];
      if (dynamic && specifier !== undefined && ts.isStringLiteral(specifier)) modules.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('module.ts', source, ts.ScriptTarget.Latest, true));
  return modules;
}

const valueModulesOf = (file: string): string[] => valueModulesIn(readFileSync(file, 'utf8'));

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

  test('the reader of the imports sees a module that comes for a value, and it sees no module that comes for types only', () => {
    const source = [
      "import type { A } from 'types-only';",
      "import { type B, type C } from 'two-types';",
      "import { D, type E } from 'one-value';",
      "import * as f from 'namespace';",
      "import g from 'default';",
      "import 'side-effect';",
      "export { h } from 're-export';",
      "export * from 're-export-star';",
      "export type { i } from 'export-type';",
      "const j = await import('dynamic');",
      "const k = require('commonjs');",
      "const l = await import(name);",
    ].join('\n');
    expect(valueModulesIn(source)).toEqual(['one-value', 'namespace', 'default', 'side-effect', 're-export', 're-export-star', 'dynamic', 'commonjs']);
  });

  test('each package that a module of src imports as a value is a dependency of production', () => {
    const root = resolve(import.meta.dir, '..');
    const source = join(root, 'src');
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    // Bun and Node.js give their modules to each process, so the manifest does not list them.
    const given = (specifier: string): boolean => specifier === 'bun' || /^(bun|node):/.test(specifier) || isBuiltin(specifier);
    const files = listTypeScriptFiles(source);
    expect(files.length).toBeGreaterThan(0);
    const missing: string[] = [];
    for (const file of files) {
      for (const specifier of valueModulesOf(file)) {
        // A module of the tree is in the tree. The name of a package ends after its scope and its first name.
        if (inside(source, targetOf(file, specifier)) || given(specifier)) continue;
        const name = specifier.replace(/^((?:@[^/]+\/)?[^/]+).*$/, '$1');
        if (!(name in manifest.dependencies)) missing.push(`${relative(root, file)} imports ${name} as a value, and "dependencies" in package.json does not list it.`);
      }
    }
    expect(missing).toEqual([]);
    // The two packages of the run time come as values into the entries, and they are not packages of development.
    // The entries reach `pg` through the pool of the application, the one module that opens a connection.
    const imports: [file: string, name: string][] = [
      ['src/persistence/postgres/pool.ts', 'pg'],
      ['src/persistence/index.ts', './postgres/pool'],
      ['src/persistence/migrate.ts', './postgres/pool'],
      ['src/worker/index.ts', '../persistence/index'],
      ['src/worker/jobs.ts', 'absurd-sdk'],
      ['src/worker/pools.ts', 'absurd-sdk'],
      ['src/worker/coordinator.ts', 'absurd-sdk'],
      ['src/worker/lease.ts', 'absurd-sdk'],
    ];
    for (const [file, name] of imports) expect(valueModulesOf(join(root, file)), file).toContain(name);
    // `defuddle` and `linkedom` convert a page to Markdown, and `unpdf` reads the text of a document of PDF, in the adapter of the direct read.
    const markdown = valueModulesOf(join(root, 'src/providers/direct/markdown.ts'));
    expect(['defuddle/node', 'linkedom'].every((name) => markdown.includes(name))).toBe(true);
    const pdf = valueModulesOf(join(root, 'src/providers/direct/pdf.ts'));
    expect(pdf).toContain('unpdf');
    expect(Object.keys(manifest.dependencies)).toEqual(['absurd-sdk', 'defuddle', 'linkedom', 'pg', 'unpdf', 'zod']);
  });
});

describe('the commands of the repository and the workflow of CI', () => {
  const root = resolve(import.meta.dir, '..');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { packageManager?: string; scripts: Record<string, string> };
  const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const commands = [...workflow.matchAll(/^ +run: (.+)$/gm)].map((match) => match[1]);

  test('the integration command starts no web client, and it is in package.json and in CI with a PostgreSQL service', () => {
    expect(manifest.scripts['test:integration']).toBe('bun test tests/integration');
    expect(commands).toContain('bun run test:integration');
    expect(workflow).toContain('image: postgres:17-alpine');
    expect(workflow).toContain('TEST_DATABASE_URL: postgresql://postgres:postgres@127.0.0.1:5432/deep_sprinter');
  });

  test('CI installs the Bun version that the manifest names', () => {
    expect(manifest.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/);
    expect(workflow).toContain('oven-sh/setup-bun@v2');
    expect(workflow).toMatch(/^ +bun-version-file: package\.json$/m);
    expect(workflow).not.toMatch(/^ +bun-version:/m);
  });

  // The release notes of actions/checkout v5.0.0 of 2025-08-11 name the change "Update actions checkout to use
  // node 24". v4.3.0 of the same day has no such line, and its action.yml has `using: node20`.
  test('the workflow uses the first major version of actions/checkout that runs on Node.js 24', () => {
    expect(workflow).toContain('- uses: actions/checkout@v5\n');
    expect(workflow).not.toMatch(/actions\/checkout@v[0-47-9]/);
  });

  test('CI makes an install of production in a clean copy and runs the two evaluation checks on its server', () => {
    expect(commands).toContain('bash scripts/production-install.sh');
    expect(commands).toEqual(expect.arrayContaining(['python3 -B -m unittest discover -s eval/tests -v', 'bun run modegolden']));
    // The line of the command, and not a message of the script that names the command.
    const script = readFileSync(join(root, 'scripts/production-install.sh'), 'utf8');
    expect(script).toMatch(/^\(cd "\$COPY" && env -u NODE_ENV bun install --production --frozen-lockfile\) > "\$WORK\/install\.log" 2>&1/m);
  });
});

describe('the files of the environment of the repository', () => {
  const root = resolve(import.meta.dir, '..');
  const read = (path: string): string => readFileSync(join(root, path), 'utf8');

  test('the example of the environment gives one port to the database, and the quickstart copies the example before it starts the database', () => {
    const example = read('.env.example');
    const valueOf = (name: string): string | undefined => new RegExp(`^${name}=(.*)$`, 'm').exec(example)?.[1];
    const port = valueOf('POSTGRES_PORT');
    expect(port).toMatch(/^\d+$/);
    expect(valueOf('TEST_DATABASE_URL')).toBe(valueOf('DATABASE_URL'));
    expect(valueOf('DATABASE_URL')).toMatch(new RegExp(`^postgresql://[^\\s]*@127\\.0\\.0\\.1:${port}/deep_sprinter$`));
    // Compose reads `POSTGRES_PORT` from `.env` when it makes the container, so `.env` must exist before that command.
    const readme = read('README.md');
    const start = readme.indexOf('## Quickstart\n');
    const quickstart = readme.slice(start, readme.indexOf('\n## ', start + 1));
    expect(quickstart).toContain('cp .env.example .env');
    expect(quickstart.indexOf('cp .env.example .env')).toBeLessThan(quickstart.indexOf('docker compose up -d'));
  });

  test('.gitignore ignores each file of the environment that Bun reads, and keeps the example and the schema', () => {
    // Bun reads `.env`, `.env.local` and `.env.<NODE_ENV>`, and `bun test` sets `NODE_ENV` to `test`.
    const rules = read('.gitignore').split('\n');
    expect(rules).toContain('.env');
    expect(rules).toContain('.env.*');
    expect(rules).toContain('!.env.example');
    expect(rules).toContain('!.env.schema');
  });

  test('the schema of Varlock declares each variable of the example of the environment one time, and no other variable', () => {
    // Varlock treats a variable of `.env` that the schema does not declare as a secret, and its proxy gives a
    // placeholder in its place to the process. Thus the two files must have the same names.
    const names = (pattern: RegExp, text: string): string[] => [...text.matchAll(pattern)].map((match) => match[1]);
    const ofExample = names(/^(?:#\s*)?([A-Z][A-Z0-9_]+)=/gm, read('.env.example'));
    const ofSchema = names(/^([A-Z][A-Z0-9_]+)=/gm, read('.env.schema'));
    expect(new Set(ofSchema).size).toBe(ofSchema.length);
    expect([...new Set(ofSchema)].sort()).toEqual([...new Set(ofExample)].sort());
  });

  test('the live worker starts in the session of the proxy of Varlock, and the proxy script clears each key that the schema binds to a host', () => {
    // A variable of the environment has priority over the store, and the proxy puts that value on the wire. Thus the
    // script clears these variables before the session starts.
    const schema = read('.env.schema');
    const rule = /^# @proxy\(domain="[^"]+"\)\n(?:# @placeholder=[^\n]*\n)?([A-Z][A-Z0-9_]+)=/gm;
    const bound = [...schema.matchAll(rule)].map((match) => match[1]);
    expect(bound.length).toBeGreaterThan(0);
    const script = read('scripts/proxy.sh');
    for (const name of bound) expect(script, name).toContain(`-u ${name}`);
    // The key of the API is the key that a client sends to the API. The process must keep it.
    expect(script).not.toContain('-u DEEP_SPRINTER_API_KEY');
    expect(script).toContain('varlock proxy run --inject vars -- "$@"');
    const parsed = Bun.spawnSync(['bash', '-n', join(root, 'scripts/proxy.sh')], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    expect({ exitCode: parsed.exitCode, stderr: parsed.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' });
    // The manifest, the setup guide and the notes for the agents name the command.
    const manifest = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(manifest.scripts['dev:worker:live']).toBe('bash scripts/proxy.sh bun run src/worker/index.ts');
    expect(read('AGENTS.md')).toContain('`bun run dev:worker:live`');
    const setup = read('docs/setup.md').split('\n');
    const heading = setup.indexOf('## The keys of the providers in a password store');
    expect(heading).toBeGreaterThan(0);
    const section = setup.slice(heading, setup.findIndex((line, index) => index > heading && line.startsWith('## '))).join('\n');
    expect(section).toContain('```bash\nbun run dev:worker:live\n```');
  });

  test('the two scripts that copy the tree leave out each file of the environment that Bun reads', () => {
    // The copy of `scripts/verify.sh` needs `.env.example`, so the scripts name the files and not `.env.*`.
    const files = ['.env', '.env.local', '.env.development', '.env.production', '.env.test'];
    for (const script of ['scripts/verify.sh', 'scripts/production-install.sh']) {
      const excluded = [...read(script).matchAll(/--exclude=(\S+)/g)].map((match) => match[1].replace(/^'|'$/g, ''));
      expect(excluded, script).toEqual(expect.arrayContaining(files));
    }
  });
});
