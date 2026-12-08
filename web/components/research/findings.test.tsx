import './test-dom';
import { afterEach, expect, test } from 'bun:test';
import { cleanup, render, within } from '@testing-library/react';
import type { FindingCard, Visual } from '../../lib/research-contract';
import { card } from '../../lib/research-test-fixtures';
import { Findings, VISIBLE_FINDING_LIMIT } from './findings';

afterEach(cleanup);

function finding(rank: number, visual: Visual, overrides: Partial<FindingCard> = {}): FindingCard {
  return {
    ...card(1, `finding_${rank}`, rank),
    title: `Evidence ${rank}`,
    claimIds: ['claim_01'],
    sourceIds: ['source_01'],
    sources: [{ id: 'source_01', title: 'Toll schedule', url: 'https://example.test/tolls' }],
    visual,
    ...overrides,
  };
}

const bars: Visual = { kind: 'chart', chart: 'bar', unit: 'USD', points: [{ label: 'Before', value: -4 }, { label: 'After', value: 6 }] };
const table: Visual = { kind: 'table', columns: ['Year', 'Fee'], rows: [['2025', '4'], ['2026', '6']] };

test('renders the six card kinds and caps visible findings at ten', () => {
  const findings = [
    finding(1, { kind: 'finding' }),
    finding(2, { kind: 'metric', label: 'Current fee', value: 6, unit: 'USD', asOf: 'June 2026' }),
    finding(3, { kind: 'comparison', entries: [{ label: 'Car', value: '6 USD' }, { label: 'Truck', value: '12 USD' }] }),
    finding(4, bars),
    finding(5, table),
    finding(6, { kind: 'uncertainty' }),
    finding(7, { ...bars, chart: 'line' }),
    ...Array.from({ length: 7 }, (_, index) => finding(index + 8, { kind: 'finding' })),
  ];
  const view = render(<Findings findings={findings} />);
  const cards = view.getAllByRole('article');
  expect(VISIBLE_FINDING_LIMIT).toBe(10);
  expect(cards).toHaveLength(VISIBLE_FINDING_LIMIT);
  expect(cards.slice(0, 6).map((element) => element.dataset.kind)).toEqual([
    'finding', 'metric', 'comparison', 'chart', 'table', 'uncertainty',
  ]);
  expect(within(cards[1]).getByText('June 2026')).toBeTruthy();
  expect(within(cards[2]).getByText('12 USD')).toBeTruthy();
  expect(cards[3].querySelectorAll('rect')).toHaveLength(2);
  expect(within(cards[3]).getByText('-4')).toBeTruthy();
  expect(view.getByRole('table', { name: 'Evidence 5' })).toBeTruthy();
  expect(cards[6].querySelector('polyline')).toBeTruthy();
  expect(view.queryAllByRole('heading', { name: 'Evidence 11' })).toHaveLength(0);
});

test('states how many findings it shows and how many the run has, when it shows a part of them', () => {
  const findings = [
    ...Array.from({ length: 13 }, (_, index) => finding(index + 1, { kind: 'finding' })),
    // A refuted finding is no finding that the view shows, so the count leaves it out.
    finding(14, { kind: 'finding' }, { status: 'refuted' }),
  ];
  const many = render(<Findings findings={findings} />);
  const region = (view: ReturnType<typeof render>) => within(view.getByRole('region', { name: 'Findings' }));
  expect(many.getAllByRole('article')).toHaveLength(10);
  expect(region(many).getByText('10 of 13')).toBeTruthy();
  cleanup();

  const few = render(<Findings findings={findings} limit={3} />);
  expect(few.getAllByRole('article')).toHaveLength(3);
  expect(region(few).getByText('3 of 13')).toBeTruthy();
  cleanup();

  const all = render(<Findings findings={findings.slice(0, 5)} />);
  expect(region(all).getByText('5')).toBeTruthy();
  expect(region(all).queryByText(/^5 of/)).toBeNull();
});

test('exposes HTTP and HTTPS citations as external links', () => {
  const view = render(<Findings findings={[finding(1, table, { sources: [
    { id: 'source_01', title: 'Toll schedule', url: 'https://example.test/tolls' },
    { id: 'source_02', title: 'Archive', url: 'http://example.test/archive' },
  ] })]} />);
  const link = view.getByRole('link', { name: 'Toll schedule (opens in a new tab)' });
  expect(link.getAttribute('href')).toBe('https://example.test/tolls');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noreferrer');
  expect(view.getByRole('link', { name: 'Archive (opens in a new tab)' }).getAttribute('href')).toBe('http://example.test/archive');
});

test('marks preliminary and disputed findings and omits refuted findings', () => {
  const view = render(<Findings findings={[
    finding(1, { kind: 'finding' }, { status: 'open' }),
    finding(2, { kind: 'uncertainty' }, { status: 'contested' }),
    finding(3, { kind: 'finding' }, { status: 'refuted' }),
  ]} />);
  const [preliminary, disputed] = view.getAllByRole('article');
  expect(within(preliminary).getByText('Preliminary')).toBeTruthy();
  expect(within(disputed).getByText('Disputed')).toBeTruthy();
  expect(view.queryAllByRole('heading', { name: 'Evidence 3' })).toHaveLength(0);
});

test('falls back to plain findings for invalid charts and tables', () => {
  const view = render(<Findings findings={[
    finding(1, { ...bars, points: [{ label: 'Invalid', value: Infinity }] }),
    finding(2, { ...table, rows: [['Too narrow']] }),
    finding(3, bars, { claimIds: [], sourceIds: [], sources: [] }),
    finding(4, { ...table, cellProvenance: [[null, null]] }),
    finding(5, { ...bars, points: Array.from({ length: 51 }, () => ({ label: 'Point', value: 5 })) }),
    finding(6, { ...table, rows: [['Value', 'x'.repeat(201)]] }),
  ]} />);
  const cards = view.getAllByRole('article');
  expect(cards.map((element) => element.dataset.kind)).toEqual(Array<string>(6).fill('finding'));
  expect(view.container.querySelectorAll('svg, table')).toHaveLength(0);
});

test('rejects generated components, expressions, HTML and unsafe links', () => {
  const markup = '<img src=x onerror=alert(1)>';
  const expression = { $eval: 'alert(1)' };
  const view = render(<Findings findings={[
    finding(1, { kind: 'iframe', src: 'https://example.test' } as unknown as Visual),
    finding(2, { kind: 'metric', label: 'Expression', value: expression, unit: 'USD' } as unknown as Visual),
    finding(3, { kind: 'finding' }, { summary: markup, sources: [
      { id: 'safe', title: '<b>Source</b>', url: 'https://example.test/' },
      { id: 'script', title: 'Script', url: 'javascript:alert(1)' },
      { id: 'data', title: 'Data', url: 'data:text/html,<h1>hello</h1>' },
      { id: 'relative', title: 'Relative', url: '//example.test' },
      { id: 'credentials', title: 'Credentials', url: 'https://user@example.test' },
    ] }),
    finding(4, { kind: 'finding', onClick: expression } as unknown as Visual),
  ]} />);
  expect(view.queryAllByRole('heading', { name: 'Evidence 1' })).toHaveLength(0);
  expect(view.queryAllByText('Expression')).toHaveLength(0);
  expect(view.getByText(markup)).toBeTruthy();
  expect(view.getByText('<b>Source</b>', { exact: false })).toBeTruthy();
  expect(view.container.querySelectorAll('iframe, img, b, script, [onclick], [onerror]')).toHaveLength(0);
  const sourced = view.getByRole('heading', { name: 'Evidence 3' }).closest('article')!;
  expect(within(sourced).getAllByRole('link')).toHaveLength(1);
});

function kindsOf(findings: FindingCard[]): (string | undefined)[] {
  return render(<Findings findings={findings} />).getAllByRole('article').map((element) => element.dataset.kind);
}

const entries = [{ label: 'Car', value: '6 USD' }, { label: 'Truck', value: '12 USD' }];
const comparison: Visual = { kind: 'comparison', entries };
const entry = (value: unknown) => ({ label: 'Car', value });
const point = (overrides: object) => Object.assign({ label: 'Point', value: 4 }, overrides);
const tableOf = (columns: number, rows: number): Extract<Visual, { kind: 'table' }> => ({
  kind: 'table',
  columns: Array.from({ length: columns }, () => 'x'.repeat(100)),
  rows: Array.from({ length: rows }, () => Array.from({ length: columns }, () => 'x'.repeat(200))),
});

test('keeps the bars of a chart in the view box, in proportion and on the zero line', () => {
  const view = render(<Findings findings={[finding(1, bars), finding(2, { ...bars, chart: 'line' })]} />);
  const [barChart, lineChart] = view.getAllByRole('article');
  expect(within(barChart).getByText('Bar chart · USD')).toBeTruthy();
  expect(within(lineChart).getByText('Line chart · USD')).toBeTruthy();

  const [negative, positive] = [...barChart.querySelectorAll('rect')].map((rect) => ({
    y: Number(rect.getAttribute('y')), height: Number(rect.getAttribute('height')),
  }));
  // The view box is 300 by 100. The bar of -4 goes down from the zero line and the bar of 6 goes up.
  expect(positive.y).toBeCloseTo(5, 3);
  expect(negative.y + negative.height).toBeCloseTo(95, 3);
  expect(positive.y + positive.height).toBeCloseTo(negative.y, 3);
  expect(positive.height / negative.height).toBeCloseTo(6 / 4, 3);
  expect(Number(barChart.querySelector('line')!.getAttribute('y1'))).toBeCloseTo(negative.y, 3);

  // Each bar starts at the value zero, also when each value is positive.
  const positiveOnly = render(<Findings findings={[finding(3, { ...bars, points: [{ label: 'Before', value: 4 }, { label: 'After', value: 6 }] })]} />);
  const [smaller, larger] = [...positiveOnly.container.querySelectorAll('rect')].map((rect) => Number(rect.getAttribute('height')));
  expect(Number(positiveOnly.container.querySelector('line')!.getAttribute('y1'))).toBeCloseTo(95, 3);
  expect(larger / smaller).toBeCloseTo(6 / 4, 3);

  // The zero line is at the top of a chart with negative values only.
  const negativeOnly = render(<Findings findings={[finding(3, { ...bars, points: [{ label: 'Before', value: -4 }, { label: 'After', value: -6 }] })]} />);
  expect(Number(negativeOnly.container.querySelector('line')!.getAttribute('y1'))).toBeCloseTo(5, 3);
  const [smallerNegative, largerNegative] = [...negativeOnly.container.querySelectorAll('rect')].map((rect) => Number(rect.getAttribute('height')));
  expect(largerNegative).toBeCloseTo(90, 3);
  expect(smallerNegative / largerNegative).toBeCloseTo(4 / 6, 3);
});

test('renders a metric without a date and a table with the provenance of its cells', () => {
  const view = render(<Findings findings={[
    finding(1, { kind: 'metric', label: 'Fee', value: 6, unit: 'USD' }),
    finding(2, { kind: 'metric', label: 'Toll', value: 12, unit: 'USD', asOf: 'June 2026' }),
    finding(3, { ...table, cellProvenance: [[{ claimId: 'claim_01' }, null], [null, null]] }),
  ]} />);
  const [metric, dated, cells] = view.getAllByRole('article');
  expect([metric, dated, cells].map((element) => element.dataset.kind)).toEqual(['metric', 'metric', 'table']);
  expect(metric.querySelectorAll('.metric-date')).toHaveLength(0);
  expect(dated.querySelectorAll('.metric-date')).toHaveLength(1);
  expect(within(dated).getByText('June 2026').className).toBe('metric-date');
  expect(view.getByRole('table', { name: 'Evidence 3' })).toBeTruthy();
  // A region that scrolls must receive the focus from the keyboard.
  expect(view.getByRole('region', { name: 'Evidence 3' }).getAttribute('tabindex')).toBe('0');
});

test('shows a source as a link only with a safe address and a title of text', () => {
  const address = `https://example.test/${'a'.repeat(2_027)}`;
  const view = render(<Findings findings={[
    finding(1, { kind: 'finding' }, { sources: [
      { id: 'object', title: { $eval: 'alert(1)' }, url: 'https://example.test/object' },
      { id: 'number', title: 5, url: 'https://example.test/number' },
      { id: 'unsafe', title: 'Unsafe', url: 'javascript:alert(1)' },
      { id: 'long', title: 'Long', url: `https://example.test/${'a'.repeat(2_028)}` },
    ] as unknown as FindingCard['sources'] }),
    // 2048 characters is the longest address that a link accepts.
    finding(2, { kind: 'finding' }, { sources: [{ id: 'at_limit', title: 'At the limit', url: address }] }),
    finding(3, { kind: 'finding' }, { sources: [{ id: 'unsafe', title: 'Unsafe', url: 'data:text/html,<h1>hello</h1>' }] }),
  ]} />);
  const [none, atLimit, onlyUnsafe] = view.getAllByRole('article');
  expect(none.querySelector('h3')!.textContent).toBe('Evidence 1');
  expect(none.querySelectorAll('a')).toHaveLength(0);
  expect(onlyUnsafe.querySelectorAll('a, ul')).toHaveLength(0);
  expect(within(atLimit).getByRole('link', { name: 'At the limit (opens in a new tab)' }).getAttribute('href')).toBe(address);
});

test('gives no link for an address with a backslash, a character of control, of format or of space', () => {
  const unsafe = [
    ['backslash', 'https://example.test\\@evil.example'],
    ['tab', 'https://example.test/\tevil.example'],
    ['new line', 'https://example.test/\nevil.example'],
    ['null', 'https://example.test/\u0000'],
    ['space', 'https://example.test/a b'],
    ['right-to-left override', 'https://example.test/‮evil'],
    ['zero width space', 'https://example.test/a​b'],
  ] as const;
  const refused = render(<Findings findings={[finding(1, { kind: 'finding' }, {
    sources: unsafe.map(([id, url]) => ({ id, title: id, url })),
  })]} />);
  expect(refused.container.querySelectorAll('a')).toHaveLength(0);
  expect(refused.container.querySelectorAll('h3')).toHaveLength(1);

  // The encoded form of a space is a character of an address.
  const encoded = render(<Findings findings={[finding(2, { kind: 'finding' }, {
    sources: [{ id: 'encoded', title: 'Encoded', url: 'https://example.test/a%20b?x=1#top' }],
  })]} />);
  expect(encoded.getByRole('link', { name: 'Encoded (opens in a new tab)' }).getAttribute('href')).toBe('https://example.test/a%20b?x=1#top');
});

test('renders no card for a title or a summary that is not text and no section without a card', () => {
  const view = render(<Findings findings={[
    finding(1, { kind: 'finding' }, { title: { $eval: 'alert(1)' } } as unknown as Partial<FindingCard>),
    finding(2, { kind: 'finding' }, { summary: [1, 2] } as unknown as Partial<FindingCard>),
  ]} />);
  expect(view.container.childElementCount).toBe(0);
});

test('falls back to a plain finding for a metric that is not valid', () => {
  expect(kindsOf([
    finding(1, { kind: 'metric', label: 'Fee', value: NaN, unit: 'USD' }),
    finding(2, { kind: 'metric', label: 'Fee', value: 6, unit: ' ' }),
    finding(3, { kind: 'metric', label: 'Fee', value: 6, unit: 'x'.repeat(51) }),
    finding(4, { kind: 'metric', label: 'x'.repeat(201), value: 6, unit: 'USD' }),
    finding(5, { kind: 'metric', label: 'Fee', value: 6, unit: 'USD', asOf: 'x'.repeat(101) }),
  ])).toEqual(Array<string>(5).fill('finding'));
});

test('falls back to a plain finding for a comparison that is not valid', () => {
  expect(kindsOf([
    finding(1, { ...comparison, entries: [] }),
    finding(2, { ...comparison, entries: [entries[0]] }),
    finding(3, { ...comparison, entries: Array.from({ length: 6 }, () => entries[0]) }),
    finding(4, { ...comparison, entries: [entry(6), entries[0]] } as unknown as Visual),
    finding(5, { ...comparison, entries: [{ label: 'x'.repeat(201), value: '6 USD' }, entries[0]] }),
    finding(6, { ...comparison, entries: [{ label: 'Car', value: 'x'.repeat(501) }, entries[0]] }),
    finding(7, { ...comparison, entries: 'Car, Truck' } as unknown as Visual),
  ])).toEqual(Array<string>(7).fill('finding'));
});

test('falls back to a plain finding for a chart that is not valid', () => {
  expect(kindsOf([
    finding(1, { ...bars, chart: 'pie' } as unknown as Visual),
    finding(2, { ...bars, points: 'Before, After' } as unknown as Visual),
    finding(3, { ...bars, points: [] }),
    finding(4, { ...bars, unit: ' ' }),
    finding(5, { ...bars, unit: 'x'.repeat(51) }),
    finding(6, { ...bars, points: [{ label: '', value: 4 }, { label: 'x'.repeat(101), value: 6 }] }),
    finding(7, { ...bars, points: [point({ claimId: 'claim_other' }), point({ sourceIds: ['source_other'] })] }),
    // The claim of the first point is not a claim of its card, and the point names no source of its card.
    finding(8, { ...bars, points: [point({ claimId: 'claim_other' }), point({})] }),
    finding(9, { ...bars, points: [{ label: 'x'.repeat(101), value: 4 }, { label: 'After', value: 6 }] }),
  ])).toEqual(Array<string>(9).fill('finding'));
});

test('falls back to a plain finding for a table that is not valid', () => {
  expect(kindsOf([
    finding(1, { ...table, columns: [], rows: [[]] }),
    finding(2, { ...table, rows: [] }),
    finding(3, tableOf(13, 1)),
    finding(4, tableOf(2, 51)),
    finding(5, { ...table, columns: ['', 'Fee'] }),
    finding(6, { ...table, columns: ['x'.repeat(101), 'Fee'] }),
    finding(7, { ...table, cellProvenance: [[null], [null, null]] }),
    finding(8, { ...table, cellProvenance: [[{ claimId: 5 }, null], [null, null]] } as unknown as Visual),
  ])).toEqual(Array<string>(8).fill('finding'));
});

test('accepts a chart, a comparison and a table at the limits of the catalog', () => {
  const provenance = { claimId: 'claim_01', sourceIds: Array<string>(50).fill('source_01') };
  expect(kindsOf([
    finding(1, { kind: 'metric', label: 'x'.repeat(200), value: 6, unit: 'x'.repeat(50), asOf: 'x'.repeat(100) }),
    finding(2, { ...bars, points: Array.from({ length: 50 }, (_, index) =>
      point({ ...provenance, label: `Point ${index}`.padEnd(100, 'x'), value: index })) }),
    finding(3, { ...bars, points: [point({})] }),
    finding(4, { kind: 'comparison', entries: [
      { label: 'x'.repeat(200), value: 'x'.repeat(500), claimId: 'x'.repeat(128) },
      { label: 'Car', value: '6 USD', sourceIds: ['x'.repeat(128)] },
      entries[0], entries[1], { label: 'Bike', value: '1 USD' },
    ] }),
    finding(5, { ...tableOf(12, 50), cellProvenance: Array.from({ length: 50 }, () =>
      Array.from({ length: 12 }, (_, column) => (column === 0 ? { claimId: 'claim_01' } : null))) }),
    finding(6, { ...table, columns: ['Year'], rows: [['2025']] }),
  ])).toEqual(['metric', 'chart', 'chart', 'comparison', 'table', 'table']);
});

test('accepts a point that names a claim or a source of its card and refuses one that names neither', () => {
  expect(kindsOf([
    finding(1, { ...bars, points: [point({ claimId: 'claim_01' }), point({ sourceIds: ['source_01'] })] }),
    finding(2, { ...bars, points: [point({ claimId: 'claim_other', sourceIds: ['source_01'] }), point({})] }),
    finding(3, bars, { claimIds: [], sourceIds: ['source_01'] }),
    finding(4, { ...bars, points: [point({ claimId: 'claim_01' }), point({ claimId: 'claim_02', sourceIds: ['source_01'] })] },
      { claimIds: ['claim_01', 'claim_02'] }),
    // A point without provenance does not tell which of the two claims of its card it supports.
    finding(5, bars, { claimIds: ['claim_01', 'claim_02'], sourceIds: ['source_01'] }),
    finding(6, bars, { claimIds: ['claim_01', 'claim_02'] }),
  ])).toEqual(['chart', 'chart', 'chart', 'chart', 'finding', 'finding']);
});

const invalidProvenance: [string, unknown][] = [
  ['a number for the claim', { claimId: 7 }],
  ['a claim of 129 characters', { claimId: 'x'.repeat(129) }],
  ['a text for the sources', { sourceIds: 'source_01' }],
  ['a number in the sources', { sourceIds: ['source_01', 5] }],
  ['51 sources', { sourceIds: Array<string>(51).fill('source_01') }],
  ['a source of 129 characters', { sourceIds: ['x'.repeat(129)] }],
  ['a valid claim and sources that are not a list', { claimId: 'claim_01', sourceIds: 5 }],
];

test.each(invalidProvenance)('refuses a provenance that is %s in a point, an entry or a cell', (_name, provenance) => {
  expect(kindsOf([
    finding(1, { ...bars, points: [point(provenance as object), point({})] } as unknown as Visual),
    finding(2, { ...comparison, entries: [Object.assign({ label: 'Car', value: '6 USD' }, provenance), entries[0]] } as unknown as Visual),
    finding(3, { ...table, cellProvenance: [[provenance, null], [null, null]] } as unknown as Visual),
  ])).toEqual(['finding', 'finding', 'finding']);
});

test('refuses a cell provenance that is a number, a text or a list', () => {
  expect(kindsOf([
    finding(1, { ...table, cellProvenance: [[5, null], [null, null]] } as unknown as Visual),
    finding(2, { ...table, cellProvenance: [['claim_01', null], [null, null]] } as unknown as Visual),
    finding(3, { ...table, cellProvenance: [[[], null], [null, null]] } as unknown as Visual),
  ])).toEqual(['finding', 'finding', 'finding']);
});
