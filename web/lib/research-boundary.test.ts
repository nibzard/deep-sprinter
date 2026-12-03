import { expect, test } from 'bun:test';
import { basename, dirname, resolve } from 'node:path';
import ts from 'typescript';

const directory = import.meta.dir;
const web = resolve(directory, '..');
const contract = resolve(directory, 'research-contract.ts');
const component = resolve(web, 'components/research/research-screen.tsx');
const page = resolve(web, 'app/page.tsx');
const layout = resolve(web, 'app/layout.tsx');
const route = resolve(web, 'app/api/v1/[...path]/route.ts');

/** The code of the server that one file of the web client may import. The proxy route runs on the server. */
const SERVER_IMPORTS: ReadonlyMap<string, readonly string[]> = new Map([
  [route, ['node:net']],
]);

function foreignImports(path: string, code: string, clientFiles: ReadonlySet<string>): string[] {
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];

  function check(specifier: ts.Expression, typeOnly: boolean): void {
    if (ts.isStringLiteralLike(specifier)) {
      const name = specifier.text;
      if (name === 'react' || (name === 'next' && typeOnly)) return;
      if (SERVER_IMPORTS.get(path)?.includes(name)) return;
      if (name.startsWith('.')) {
        // A style sheet has no code.
        if (name.endsWith('.css')) return;
        const base = resolve(dirname(path), name);
        const target = [base, `${base}.ts`, `${base}.tsx`].find((candidate) => clientFiles.has(candidate));
        if (target !== undefined && (target !== contract || typeOnly)) return;
      }
    }
    errors.push(specifier.getText(source));
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) check(node.moduleSpecifier, node.importClause?.isTypeOnly === true);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) check(node.moduleSpecifier, node.isTypeOnly);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal, true);
    if (ts.isExternalModuleReference(node)) check(node.expression, false);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) {
      if (node.arguments[0]) check(node.arguments[0], false);
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  errors.push(...source.referencedFiles.map(({ fileName }) => fileName));
  errors.push(...source.typeReferenceDirectives.map(({ fileName }) => fileName));
  return errors;
}

const DEVELOPMENT_FILE = /\.test\.tsx?$|^(test-dom|generate-research-contract|research-test-fixtures)\.ts$/;

/** Each file that ships: the libraries, the components, and each page and route of the application. */
function productionFiles(): ReadonlySet<string> {
  const glob = new Bun.Glob('**/*.{ts,tsx}');
  return new Set(['lib', 'components', 'app'].flatMap((name) => {
    const cwd = resolve(web, name);
    return [...glob.scanSync({ cwd })]
      .filter((file) => !DEVELOPMENT_FILE.test(basename(file)))
      .map((file) => resolve(cwd, file));
  }));
}

test('keeps production web libraries, components, pages and routes within client code and public contract types', async () => {
  const clientFiles = productionFiles();
  expect(clientFiles).toContain(resolve(directory, 'research-client.ts'));
  expect(clientFiles).toContain(component);
  expect(clientFiles).toContain(page);
  expect(clientFiles).toContain(layout);
  expect(clientFiles).toContain(route);
  // Tests and files of development stay out.
  expect(clientFiles.has(resolve(directory, 'research-boundary.test.ts'))).toBe(false);
  expect(clientFiles.has(resolve(web, 'components/research/test-dom.ts'))).toBe(false);
  expect(clientFiles.has(resolve(directory, 'generate-research-contract.ts'))).toBe(false);
  expect(clientFiles.has(resolve(web, 'app/api/v1/[...path]/route.test.ts'))).toBe(false);
  // The route imports no file of src. Each import of server code is named in the code of the test.
  expect([...SERVER_IMPORTS]).toEqual([[route, ['node:net']]]);
  for (const path of clientFiles) expect(foreignImports(path, await Bun.file(path).text(), clientFiles)).toEqual([]);
});

test.each([
  ['page', page],
  ['component', component],
])('rejects an import of the service from a %s', (_, path) => {
  const source = "import { createResearchService } from '../../src/service';";
  expect(foreignImports(path, source, productionFiles())).toEqual(["'../../src/service'"]);
});

test('rejects a type import from the server in a component', () => {
  const source = "import type { RunEvent } from '../../../src/service/index';";
  expect(foreignImports(component, source, productionFiles())).toEqual(["'../../../src/service/index'"]);
});

test('rejects a value import of the contract from a component and from a page, and accepts their type imports', () => {
  const files = productionFiles();
  expect(foreignImports(component, "import { ResearchEvent } from '../../lib/research-contract';", files)).toEqual(["'../../lib/research-contract'"]);
  expect(foreignImports(page, "import { ResearchEvent } from '../lib/research-contract';", files)).toEqual(["'../lib/research-contract'"]);
  expect(foreignImports(page, "import type { ResearchEvent } from '../lib/research-contract';", files)).toEqual([]);
});

test('accepts a component value import from another component', () => {
  const source = "import { Findings } from './findings';";
  expect(foreignImports(component, source, productionFiles())).toEqual([]);
});

test('admits the type of next and the style sheet of the layout, and refuses a value of next in a page', () => {
  const files = productionFiles();
  expect(foreignImports(layout, "import type { Metadata } from 'next';\nimport './globals.css';\nimport type { ReactElement } from 'react';", files)).toEqual([]);
  expect(foreignImports(page, "import { Metadata } from 'next';\nimport { headers } from 'next/headers';", files))
    .toEqual(["'next'", "'next/headers'"]);
  // A relative import with no file of the client as its target is foreign, with one exception: a style sheet.
  expect(foreignImports(page, "import './generate-research-contract';", files)).toEqual(["'./generate-research-contract'"]);
});

test('admits node:net in the proxy route only, and no other import of server code', () => {
  const files = productionFiles();
  expect(foreignImports(route, "import { isIP } from 'node:net';\nimport type { ResearchRun } from '../../../../lib/research-contract';", files)).toEqual([]);
  expect(foreignImports(route, "import { readFileSync } from 'node:fs';\nimport { openDb } from '../../../src/storage/db';", files))
    .toEqual(["'node:fs'", "'../../../src/storage/db'"]);
  expect(foreignImports(page, "import { isIP } from 'node:net';", files)).toEqual(["'node:net'"]);
  expect(foreignImports(component, "import { isIP } from 'node:net';", files)).toEqual(["'node:net'"]);
});

test('rejects server imports, build tooling and runtime contract imports', () => {
  const source = `
    import type { RunEvent } from '../../src/service/index';
    import './generate-research-contract';
    export * from './research-contract';
    import('../../src/api/index');
    import type { ResearchEvent } from './research-contract';
  `;
  expect(foreignImports(resolve(directory, 'probe.ts'), source, new Set([contract]))).toEqual([
    "'../../src/service/index'", "'./generate-research-contract'", "'./research-contract'", "'../../src/api/index'",
  ]);
});

test('defaults the web development and start scripts to loopback', async () => {
  const { scripts } = await Bun.file(resolve(web, 'package.json')).json();
  expect(scripts.dev).toBe('next dev --hostname 127.0.0.1');
  expect(scripts.start).toBe('next start --hostname 127.0.0.1');
});
