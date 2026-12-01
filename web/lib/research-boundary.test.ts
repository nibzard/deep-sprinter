import { expect, test } from 'bun:test';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';

const directory = import.meta.dir;
const contract = resolve(directory, 'research-contract.ts');

function foreignImports(path: string, code: string, clientFiles: ReadonlySet<string>): string[] {
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];

  function check(specifier: ts.Expression, typeOnly: boolean): void {
    if (ts.isStringLiteralLike(specifier) && specifier.text.startsWith('./')) {
      const base = resolve(dirname(path), specifier.text);
      const target = [base, `${base}.ts`, `${base}.tsx`].find((candidate) => clientFiles.has(candidate));
      if (target !== undefined && (target !== contract || typeOnly)) return;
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

test('keeps production web libraries within client code and public contract types', async () => {
  const clientFiles = new Set(
    [...new Bun.Glob('**/*.{ts,tsx}').scanSync({ cwd: directory })]
      .filter((name) => !/\.test\.tsx?$/.test(name) && name !== 'generate-research-contract.ts' && name !== 'research-test-fixtures.ts')
      .map((name) => resolve(directory, name)),
  );
  expect(clientFiles).toContain(resolve(directory, 'research-client.ts'));
  for (const path of clientFiles) expect(foreignImports(path, await Bun.file(path).text(), clientFiles)).toEqual([]);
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
