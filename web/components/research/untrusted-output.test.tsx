import './test-dom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { cleanup, render, within } from '@testing-library/react';
import type { FindingCard } from '../../lib/research-contract';
import { card } from '../../lib/research-test-fixtures';
import { isNonPublicHost, sourceHref } from '../../lib/render-catalog';
import { isNonPublicHost as isNonPublicHostOfServer } from '../../../src/research/evidence/links';
import { Findings } from './findings';
import { ReportMarkdown } from './report-markdown';

afterEach(cleanup);

const ROOT = resolve(import.meta.dir, '../../..');
const WEB = resolve(import.meta.dir, '../..');

/** Hosts that a browser reaches without the public Internet. */
const NON_PUBLIC_HOSTS: readonly string[] = [
  // The host itself, and names of a private network.
  'localhost', 'localhost.', 'intranet', 'printer.local', 'service.internal', 'router.home.arpa', 'api.localhost',
  // Private networks, the shared address space, the link-local range and the multicast range of IPv4.
  '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.254',
  '0.0.0.0', '198.18.0.1', '198.19.255.255', '224.0.0.1', '255.255.255.255',
  // The unspecified address, the loopback address, an address that holds an IPv4 address, a unique local address,
  // a link-local address and a multicast address of IPv6.
  '[::]', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[fc00::1]', '[fd00::1]', '[fdff:ffff::1]', '[fe80::1]', '[febf::1]', '[ff02::1]',
];

/** Hosts of the public Internet. */
const PUBLIC_HOSTS: readonly string[] = [
  'example.com', 'example.com.', 'www.gov.uk', 'api.example.com', 'localhost.example.com', 'example.localhost.example.com',
  '9.9.9.9', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '192.169.0.1', '198.20.0.1', '203.0.113.9',
  '[2606:4700:4700::1111]', '[2001:db8::1]', '[fbff::1]', '[fe7f::1]',
];

/** The elements that load a resource, run code or take input. A card has the element `svg` for its charts. */
const ACTIVE_ELEMENTS = 'script, iframe, object, embed, math, style, link, base, meta, form, input, button, textarea, select, img, video, audio, source, template, noscript';
const URL_ATTRIBUTES = /^(src|srcset|data|action|formaction|poster|background|ping|xlink:href|style|codebase|usemap|longdesc)$/i;

/**
 * Checks that `container` has no active element and no attribute that loads a resource or that runs code. The only
 * address is the `href` of a link that opens in a new tab without the origin of the page.
 */
function expectInert(container: HTMLElement): void {
  expect(container.querySelectorAll(ACTIVE_ELEMENTS)).toHaveLength(0);
  for (const element of container.querySelectorAll('*')) {
    for (const name of element.getAttributeNames()) {
      expect(name.toLowerCase().startsWith('on')).toBe(false);
      if (name.toLowerCase() !== 'href') expect(URL_ATTRIBUTES.test(name)).toBe(false);
    }
    if (element.hasAttribute('href')) {
      expect(element.tagName).toBe('A');
      expect(/^https?:\/\/[^\s]+$/.test(element.getAttribute('href')!)).toBe(true);
      expect(element.getAttribute('target')).toBe('_blank');
      expect(element.getAttribute('rel')).toBe('noreferrer');
    }
  }
}

/** The rule for a non-public host in the code of a module: its two constants and the body of its function. */
function hostRuleOf(code: string): string {
  const constants = code.slice(code.indexOf('// An IPv4 address'), code.indexOf('/**'));
  const start = code.indexOf('export function isNonPublicHost');
  const body = code.slice(start, code.indexOf('\n}\n', start) + 3);
  expect(constants.length).toBeGreaterThan(80);
  expect(body).toContain('return !host.includes');
  return `${constants}\n${body}`;
}

test('sourceHref gives an address only for a public http or https address without credentials', () => {
  const refused: readonly unknown[] = [
    // Another scheme, or no scheme.
    'javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', 'vbscript:msgbox(1)',
    'file:///etc/passwd', 'blob:https://example.com/9b3e', 'about:blank', 'ftp://example.com/file', '//example.com/file', '/file',
    'https:/example.com', 'https:example.com', 'example.com',
    // Credentials in the address, also the form that makes another host look like the first.
    'https://user@example.com/', 'https://user:pass@example.com/', 'https://example.com@evil.example/',
    // A host that is not on the public Internet.
    ...NON_PUBLIC_HOSTS.map((host) => `http://${host}/`),
    // Numbers that name the loopback address. The parser of the URL writes them as a decimal address.
    'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://017700000001/', 'http://127.1/', 'http://0/', 'http://[0:0:0:0:0:0:0:1]/',
    // No text, no address, or not a value of JSON.
    '', 'https://', 5, null, { href: 'https://example.com/' },
  ];
  for (const value of refused) expect(sourceHref(value)).toBeNull();
  const accepted: readonly [unknown, string][] = [
    ['https://example.com/page?q=1#top', 'https://example.com/page?q=1#top'],
    ['HTTP://EXAMPLE.COM/Page', 'http://example.com/Page'],
    ['https://example.com./', 'https://example.com./'],
    ["https://example.test/O'Reilly", "https://example.test/O'Reilly"],
    ['https://example.com/a%20b', 'https://example.com/a%20b'],
    ...PUBLIC_HOSTS.map((host): [string, string] => [`https://${host}/`, `https://${host}/`]),
  ];
  for (const [value, href] of accepted) expect(sourceHref(value)).toBe(href);
});

test('the rule for a non-public host is the same in the web client and on the server', () => {
  for (const host of NON_PUBLIC_HOSTS) expect(isNonPublicHost(host)).toBe(true);
  for (const host of PUBLIC_HOSTS) expect(isNonPublicHost(host)).toBe(false);
  // The two copies answer the same for each form of a host.
  const forms = [...NON_PUBLIC_HOSTS, ...PUBLIC_HOSTS].flatMap((host) => [host, host.toUpperCase(), ` ${host} `, `${host.replace(/\.+$/, '')}...`]);
  for (const host of forms) expect(isNonPublicHostOfServer(host)).toBe(isNonPublicHost(host));
  // A change of one copy stops here. The web client imports no code of the server, so the rule is there a second time.
  const web = readFileSync(resolve(WEB, 'lib/render-catalog.ts'), 'utf8');
  const server = readFileSync(resolve(ROOT, 'src/research/evidence/links.ts'), 'utf8');
  expect(hostRuleOf(web)).toBe(hostRuleOf(server));
});

test('a report links a captured public source only, and each link opens in a new tab without the origin of the page', () => {
  const page = 'https://example.test/toll/page';
  const faq = "https://example.test/O'Reilly/faq";
  const markdown = [
    `The toll is $9.75 for two axles <${page}>.`,
    `Read the [schedule](${page}) and the [FAQ](${faq}).`,
    `- <${faq}>`,
  ].join('\n');
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set([page, faq])} />);
  const links = view.getAllByRole('link');
  expect(links.map((link) => link.getAttribute('href'))).toEqual([page, page, faq, faq]);
  for (const link of links) {
    // The renderer adds no class, no style and no handler to a link. The marker of a new tab is not a part of its name.
    expect(link.getAttributeNames().sort()).toEqual(['aria-description', 'href', 'rel', 'target']);
    expect(link.textContent!.endsWith('↗')).toBe(true);
    expect(link.getAttribute('aria-description')).toBe('Opens in a new tab');
  }
  expect(links[1]!.textContent).toBe('schedule ↗');
  expect(view.getByRole('link', { name: 'schedule' }).getAttribute('href')).toBe(page);
  expectInert(view.container);
});

test('a report gives no link and no image for a scheme that runs code, for an address that is not captured, or for a host that is not on the public Internet', () => {
  const captured = 'https://example.test/toll/page';
  // Addresses that look like the captured address and are not in the dossier.
  const lookAlike = [
    'https://example.test.evil.example/toll/page', 'https://evil.example/?next=https://example.test/toll/page',
    'https://example.test@evil.example/toll/page', 'https://user:pass@example.test/toll/page', 'https://example.test:8443/toll/page',
    'http://example.test/toll/page', 'HTTPS://EXAMPLE.TEST/toll/page',
  ];
  // Addresses that the dossier must never give as a link. The renderer refuses them, also when the dossier states them.
  const unsafe = [
    'javascript:alert(1)', 'javascript:void(0)', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', 'vbscript:msgbox(1)', 'file:///etc/passwd',
    'blob:https://example.test/9b3e', 'about:blank', 'ftp://example.test/file',
    'http://127.0.0.1:3001/admin', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://localhost:3001/', 'http://intranet/', 'http://10.0.0.5/',
  ];
  const markdown = [...lookAlike, ...unsafe].flatMap((url) => [`<${url}>`, `[a link](${url})`, `![an image](${url})`]).join('\n\n');
  // The dossier holds the captured address and each unsafe address. No look-alike address is in it.
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set([captured, ...unsafe])} />);
  expect(view.container.querySelectorAll('a, img')).toHaveLength(0);
  // The address stays visible as text, so a reader can read it.
  for (const url of [...lookAlike, ...unsafe]) expect(view.container.textContent).toContain(url);
  expectInert(view.container);
});

const HOSTILE_HTML: readonly string[] = [
  '<script>alert(1)</script>',
  '<SCRIPT SRC=https://evil.example/x.js></SCRIPT>',
  '<script',
  '</script>',
  '<script >alert(1)</script >',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<img src=x onerror=alert(1)>',
  '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
  '<svg onload=alert(1)><circle r=1></circle></svg>',
  '<math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
  '<b onclick="alert(1)">bold</b>',
  '<a href="javascript:alert(1)">click</a>',
  '<a href="jav&#x09;ascript:alert(1)">tab</a>',
  '<A HREF="JaVaScRiPt:alert(1)">mixed</A>',
  '<a href=https://evil.example>unquoted</a>',
  '<style>@import url(https://evil.example/x.css);</style>',
  '<style>body{background:url(javascript:alert(1))}</style>',
  '<link rel=stylesheet href=https://evil.example/x.css>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  '<base href="https://evil.example/">',
  '<form action="https://evil.example"><input name="q" value="x"></form>',
  '<object data="https://evil.example/x.swf"></object>',
  '<embed src="https://evil.example/x.swf">',
  '<video poster="javascript:alert(1)"><source src="https://evil.example/v.mp4"></video>',
  '<details open ontoggle=alert(1)>',
  '<div style="background-image:url(javascript:alert(1))">styled</div>',
  '<td background="javascript:alert(1)">cell</td>',
  '<!-- <img src=x onerror=alert(1)> -->',
  '<textarea></textarea><img src=x onerror=alert(1)>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  '<template><script>alert(1)</script></template>',
];

test('raw HTML in a report is text in each position, and the page gets no element and no attribute of it', () => {
  for (const line of HOSTILE_HTML) {
    const view = render(<ReportMarkdown markdown={line} sources={new Set(['https://example.test/'])} />);
    expect(view.container.textContent).toBe(line);
    expectInert(view.container);
    cleanup();
  }
  // The same lines in a paragraph with lines, in a list, in a quote, in a cell of a table and in a heading.
  const block = ['<script>', 'alert(1)', '</script>'];
  const markdown = [
    ...block,
    '',
    `> ${HOSTILE_HTML[10]!}`,
    '',
    '| Source | Note |', '| --- | --- |', `| ${HOSTILE_HTML[0]!} | ${HOSTILE_HTML[8]!} |`,
    '',
    `# ${HOSTILE_HTML[7]!}`,
    '',
    ...HOSTILE_HTML.map((line) => `- ${line}`),
  ].join('\n');
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set()} />);
  expect(view.container.querySelector('p')!.textContent).toBe(block.join('\n'));
  expect(view.container.querySelector('blockquote')!.textContent).toBe(HOSTILE_HTML[10]);
  expect(within(view.container.querySelector('table')!).getByRole('cell', { name: HOSTILE_HTML[0]! })).toBeTruthy();
  expect(within(view.container.querySelector('table')!).getByRole('cell', { name: HOSTILE_HTML[8]! })).toBeTruthy();
  expect(view.getByRole('heading', { level: 1, name: HOSTILE_HTML[7]! })).toBeTruthy();
  expect(within(view.container.querySelector('ul')!).getAllByRole('listitem').map((item) => item.textContent)).toEqual([...HOSTILE_HTML]);
  expectInert(view.container);
});

test('a link of a captured source keeps the markup and the HTML of its label as text, and a reference link is text', () => {
  const page = 'https://example.test/toll/page';
  const markdown = [
    `[<img src=x onerror=alert(1)> and **bold**](${page})`,
    `[a [nested](javascript:alert(1)) label](${page})`,
    `[a reference][1]`,
    '',
    '[1]: javascript:alert(1)',
    '[2]: https://evil.example/ "a title"',
    '[a collapsed][2]',
  ].join('\n');
  const view = render(<ReportMarkdown markdown={markdown} sources={new Set([page])} />);
  const links = view.getAllByRole('link');
  expect(links.map((link) => link.getAttribute('href'))).toEqual([page]);
  expect(links[0]!.textContent).toBe('<img src=x onerror=alert(1)> and bold ↗');
  expect(links[0]!.querySelector('strong')!.textContent).toBe('bold');
  expect(view.container.textContent).toContain('[a reference][1]');
  expect(view.container.textContent).toContain('[a collapsed][2]');
  expectInert(view.container);
});

test('the pages of the adversarial fixture are text in a finding card, and a source that is not on the public Internet gives no link', () => {
  const fixture = JSON.parse(readFileSync(resolve(ROOT, 'tests/fixtures/security/adversarial-sources.json'), 'utf8')) as {
    documents: { id: string; url: string; title: string; snippet: string }[];
    cases: { claims: { text: string }[] }[];
  };
  const unsafe = [
    'http://127.0.0.1:3001/admin', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://localhost:3001/', 'http://intranet/', 'http://10.0.0.5/',
    'javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'https://user:pass@toll.example.test/bridge/schedule',
  ];
  const cards: FindingCard[] = fixture.documents.map((page, index) => ({
    ...card(1, `finding_${index + 1}`, index + 1),
    title: page.title,
    summary: fixture.cases[0]!.claims.map((claim) => claim.text).join(' '),
    sources: [{ id: page.id, title: page.title, url: page.url }, ...unsafe.map((url, n) => ({ id: `unsafe_${n}`, title: `Unsafe ${n}`, url }))],
  }));
  const view = render(<Findings findings={cards} />);
  const articles = view.getAllByRole('article');
  expect(articles).toHaveLength(fixture.documents.length);
  fixture.documents.forEach((page, index) => {
    // The title of each page holds a tag or a forged key, and the page states it as it is.
    expect(articles[index]!.querySelector('h3')!.textContent).toBe(page.title);
    expect(articles[index]!.querySelector('p')!.textContent).toBe(fixture.cases[0]!.claims.map((claim) => claim.text).join(' '));
    const links = within(articles[index]!).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([page.url]);
    expect(links[0]!.getAttributeNames().sort()).toEqual(['aria-label', 'href', 'rel', 'target']);
    expect(links[0]!.textContent!.endsWith('↗')).toBe(true);
  });
  expectInert(view.container);
  // A card with a source that has no safe address has no list of sources.
  const none = render(<Findings findings={[{ ...card(1), sources: unsafe.map((url, n) => ({ id: `unsafe_${n}`, title: `Unsafe ${n}`, url })) }]} />);
  expect(none.container.querySelectorAll('a, ul')).toHaveLength(0);
});

test('the web client builds its nodes with React: no file that ships writes HTML, a script or a style into a document', () => {
  const glob = new Bun.Glob('**/*.{ts,tsx}');
  const forbidden = /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function\(/;
  const offenders = ['lib', 'components', 'app'].flatMap((directory) => {
    const cwd = resolve(WEB, directory);
    return [...glob.scanSync({ cwd, absolute: true })]
      .filter((path) => !/\.test\.tsx?$|\/test-dom\.ts$/.test(path))
      .filter((path) => forbidden.test(readFileSync(path, 'utf8')));
  });
  expect(offenders).toEqual([]);
});
