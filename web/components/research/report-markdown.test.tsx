import './test-dom';
import { afterEach, expect, test } from 'bun:test';
import { cleanup, render, within } from '@testing-library/react';
import { ReportMarkdown } from './report-markdown';

afterEach(cleanup);

test('links a captured source with an apostrophe and renders raw HTML as text', () => {
  const url = "https://example.test/O'Reilly";
  const script = '<script>alert(1)</script>';
  const anchor = '<a href="https://example.test/">x</a>';
  const markdown = `- Source: <${url}>\n- ${script}\n- ${anchor}`;
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set([url, 'https://example.test/'])} />);

  expect(view.getByRole('link', { name: url }).getAttribute('href')).toBe(url);
  expect(view.getAllByRole('link')).toHaveLength(1);
  expect(view.getByText(script)).toBeTruthy();
  expect(view.getByText(anchor)).toBeTruthy();
  expect(view.container.querySelector('script')).toBeNull();
});

test('renders report headings, paragraphs, emphasis, lists, tables, quotes and code', () => {
  const markdown = [
    '# The title', '## Executive summary ###', '',
    'A **strong** and *qualified* claim with `offset`.',
    'The paragraph continues here.',
    '',
    '> Evidence from the source.',
    '',
    '- First finding', '- Second finding',
    '',
    '3. First step', '4. Second step',
    '',
    '| Measure | Result |', '| --- | ---: |', '| Cost | 2 \\| 3 |',
    '',
    '~~~ts', '# Not a heading', '<script>inside code</script>', '~~~',
    '',
    'Escaped \\*stars\\* and \\<strong\\>.',
  ].join('\n');
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set()} />);

  expect(view.getByRole('heading', { level: 1, name: 'The title' })).toBeTruthy();
  expect(view.getByRole('heading', { level: 2, name: 'Executive summary' })).toBeTruthy();
  expect(view.container.querySelector('strong')?.textContent).toBe('strong');
  expect(view.container.querySelector('em')?.textContent).toBe('qualified');
  expect(view.container.querySelector('p code')?.textContent).toBe('offset');
  expect(view.container.querySelector('p')?.textContent).toContain('The paragraph continues here.');
  expect(view.container.querySelector('blockquote')?.textContent).toBe('Evidence from the source.');
  const [unordered, ordered] = view.getAllByRole('list');
  expect(within(unordered).getAllByRole('listitem')).toHaveLength(2);
  expect(within(ordered).getAllByRole('listitem')).toHaveLength(2);
  expect(ordered.getAttribute('start')).toBe('3');
  const table = within(view.getByRole('table'));
  expect(table.getByRole('columnheader', { name: 'Measure' })).toBeTruthy();
  expect(table.getByRole('cell', { name: '2 | 3' })).toBeTruthy();
  expect(view.container.querySelector('pre code')?.textContent).toBe('# Not a heading\n<script>inside code</script>');
  expect(view.queryByRole('heading', { name: 'Not a heading' })).toBeNull();
  expect(view.getByText('Escaped *stars* and <strong>.')).toBeTruthy();
  expect(view.container.querySelector('script')).toBeNull();
});

test('renders the lines that follow an item of a list as a part of that item', () => {
  const markdown = [
    '1. First item',
    '   - A sub-point at three spaces.',
    '',
    '    - A sub-point at four spaces.',
    '',
    '   The item continues with a paragraph.',
    '',
    '       let code = 1;',
    '',
    '2. Second item',
    '   that continues on its second line.',
    '',
    '- A parent',
    '  - A child at two spaces',
    '- Another parent',
  ].join('\n');
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set()} />);

  // A blank line between two items of a list does not end the list.
  const [ordered, nested, unordered, children] = view.getAllByRole('list');
  expect(Array.from(view.getAllByRole('list'), (list) => list.tagName)).toEqual(['OL', 'UL', 'UL', 'UL']);
  expect(within(nested).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['A sub-point at three spaces.', 'A sub-point at four spaces.']);
  expect(ordered.children).toHaveLength(2);
  expect(ordered.firstElementChild!.contains(nested)).toBe(true);
  expect(within(ordered).getByText('The item continues with a paragraph.').tagName).toBe('P');
  expect(within(ordered).getByText('let code = 1;').tagName).toBe('CODE');
  expect(ordered.children[1]!.textContent).toBe('Second item\nthat continues on its second line.');
  expect(unordered.children).toHaveLength(2);
  expect(unordered.firstElementChild!.contains(children)).toBe(true);
  expect(unordered.children[1]!.textContent).toBe('Another parent');
  expect(within(children).getAllByRole('listitem')).toHaveLength(1);
  // An indented line is code only when no item of a list takes it.
  expect(Array.from(view.container.querySelectorAll('pre'), (pre) => pre.textContent)).toEqual(['let code = 1;']);
});

test('renders a thematic break as a rule that ends the paragraph before it', () => {
  const markdown = ['Before the break.', '---', 'After the break.', '* * *', '- - -', 'The end.'].join('\n');
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set()} />);

  expect(view.getAllByRole('separator')).toHaveLength(3);
  expect(Array.from(view.container.firstElementChild!.children, (block) => [block.tagName, block.textContent])).toEqual([
    ['P', 'Before the break.'], ['HR', ''], ['P', 'After the break.'], ['HR', ''], ['HR', ''], ['P', 'The end.'],
  ]);
  expect(view.queryByRole('list')).toBeNull();
});

test('opens a code span at the first backtick of a run and an emphasis with an underscore after a non-word character only', () => {
  const lines = [
    'A backtick in a run: ``b` c.',
    'Emphasis in a run: ``*a*` x.',
    'Code in emphasis *`b`* and a backtick in code ``a`b``.',
    'No emphasis in snake_case_name, but _this_ is emphasis.',
    'A star before a space *a * is text.',
  ];
  const view = render(<ReportMarkdown markdown={lines.join('\n')} sources={new Set()} />);
  const paragraph = view.container.querySelector('p')!;

  expect(Array.from(paragraph.querySelectorAll('code'), (code) => code.textContent)).toEqual(['b', 'a`b']);
  expect(Array.from(paragraph.querySelectorAll('em'), (em) => em.textContent)).toEqual(['a', 'b', 'this']);
  expect(paragraph.textContent).toBe([
    'A backtick in a run: ``b` c.',
    'Emphasis in a run: ``a` x.',
    'Code in emphasis b and a backtick in code a`b.',
    'No emphasis in snake_case_name, but this is emphasis.',
    'A star before a space *a * is text.',
  ].join('\n'));
});
