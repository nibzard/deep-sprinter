import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ALLOWED_VISUAL_KINDS } from './render-catalog';

const SPEC_CATALOG_HEADING = '### 2.2 Visual progress canvas';
const SPEC_CATALOG_TABLE_HEADER = '| Card | Content |';

function specCardKinds(): string[] {
  const spec = readFileSync(resolve(import.meta.dir, '../../spec.md'), 'utf8');
  const sectionStart = spec.indexOf(SPEC_CATALOG_HEADING);
  if (sectionStart === -1) {
    throw new Error(`spec.md has no section "${SPEC_CATALOG_HEADING}"`);
  }

  const sectionEnd = spec.indexOf('\n### ', sectionStart + SPEC_CATALOG_HEADING.length);
  const section = spec.slice(sectionStart, sectionEnd === -1 ? undefined : sectionEnd);
  const tableStart = section.indexOf(SPEC_CATALOG_TABLE_HEADER);
  if (tableStart === -1) {
    throw new Error(`spec.md §2.2 has no table with header "${SPEC_CATALOG_TABLE_HEADER}"`);
  }

  const kinds: string[] = [];
  for (const row of section.slice(tableStart).split('\n').slice(2)) {
    if (!row.startsWith('|')) break;
    kinds.push(row.split('|')[1].trim().toLowerCase());
  }
  return kinds;
}

describe('render catalog', () => {
  test('spec.md §2.2 lists the six card kinds', () => {
    expect(specCardKinds()).toEqual(['finding', 'metric', 'comparison', 'chart', 'table', 'uncertainty']);
  });

  test('ALLOWED_VISUAL_KINDS equals the card kinds of spec.md §2.2', () => {
    expect<string[]>([...ALLOWED_VISUAL_KINDS]).toEqual(specCardKinds());
  });
});
