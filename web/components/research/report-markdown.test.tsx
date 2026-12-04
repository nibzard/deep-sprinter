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
