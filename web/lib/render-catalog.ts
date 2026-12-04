import type { ChartVisual, FindingCard, TableVisual, Visual } from './research-contract';

export const ALLOWED_VISUAL_KINDS = [
  'finding',
  'metric',
  'comparison',
  'chart',
  'table',
  'uncertainty',
] as const;

const PLAIN_FINDING = { kind: 'finding' } as const;

function textWithin(value: unknown, max: number, allowBlank = false): value is string {
  return typeof value === 'string' && (allowBlank || !/^[\p{C}\p{Z}]*$/u.test(value)) && Array.from(value).length <= max;
}

function validProvenance(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { claimId, sourceIds } = value as Record<string, unknown>;
  return (claimId === undefined || textWithin(claimId, 128)) &&
    (sourceIds === undefined || (Array.isArray(sourceIds) && sourceIds.length <= 50 &&
      sourceIds.every((id) => textWithin(id, 128))));
}

function validChart(visual: ChartVisual, card: FindingCard): boolean {
  if ((visual.chart !== 'bar' && visual.chart !== 'line') || !textWithin(visual.unit, 50) ||
    !Array.isArray(visual.points) || visual.points.length < 1 || visual.points.length > 50) return false;

  const claims = new Set(Array.isArray(card.claimIds) ? card.claimIds : []);
  const sources = new Set(Array.isArray(card.sourceIds) ? card.sourceIds : []);
  const sharedEvidence = claims.size === 1 || (claims.size === 0 && sources.size === 1);

  return visual.points.every((point) => {
    if (!validProvenance(point) || !textWithin(point.label, 100) || !Number.isFinite(point.value)) return false;
    if (point.claimId === undefined && !point.sourceIds?.length) return sharedEvidence;
    return (point.claimId !== undefined && claims.has(point.claimId)) ||
      point.sourceIds?.some((id) => sources.has(id)) === true;
  });
}

function validTable(visual: TableVisual): boolean {
  const { columns, rows, cellProvenance } = visual;
  return Array.isArray(columns) && columns.length >= 1 && columns.length <= 12 &&
    columns.every((label) => textWithin(label, 100)) &&
    Array.isArray(rows) && rows.length >= 1 && rows.length <= 50 &&
    rows.every((row) => Array.isArray(row) && row.length === columns.length && row.every((cell) => textWithin(cell, 200, true))) &&
    (cellProvenance === undefined || (Array.isArray(cellProvenance) && cellProvenance.length === rows.length &&
      cellProvenance.every((row) => Array.isArray(row) && row.length === columns.length &&
        row.every((cell) => cell === null || validProvenance(cell)))));
}

export function displayVisual(card: FindingCard): Visual | null {
  const { visual } = card;
  if (!visual || !ALLOWED_VISUAL_KINDS.some((kind) => kind === visual.kind)) return null;

  switch (visual.kind) {
    case 'finding':
    case 'uncertainty': return visual;
    case 'metric': return Number.isFinite(visual.value) && textWithin(visual.unit, 50) && textWithin(visual.label, 200) &&
      (visual.asOf === undefined || textWithin(visual.asOf, 100)) ? visual : PLAIN_FINDING;
    case 'comparison': return Array.isArray(visual.entries) && visual.entries.length >= 2 && visual.entries.length <= 5 &&
      visual.entries.every((entry) => validProvenance(entry) && textWithin(entry.label, 200) && textWithin(entry.value, 500))
      ? visual : PLAIN_FINDING;
    case 'chart': return validChart(visual, card) ? visual : PLAIN_FINDING;
    case 'table': return validTable(visual) ? visual : PLAIN_FINDING;
  }
}

// An IPv4 address as four decimal numbers: the form that the URL parser writes, also for a number, an octal or a
// hexadecimal form of the address.
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// The names that a name server of a private network resolves.
const PRIVATE_NAME_SUFFIXES: readonly string[] = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * `true` when a browser reaches `hostname` without the public Internet (spec.md §11: validate external source links):
 * the host itself, a private network, a link-local address or the metadata service of a cloud.
 *
 * `hostname` is the form that the URL parser gives: lower-case letters, no dot at the end, and brackets around an
 * IPv6 address. A name of one label, such as `intranet`, is not a name of the public Internet.
 *
 * The same rule is `isNonPublicHost` of `src/research/evidence/links.ts`. The web client imports no code of the
 * server, so the rule is here a second time.
 */
export function isNonPublicHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    const address = host.slice(1, -1);
    // `::1`, `::` and each address that holds an IPv4 address (`::ffff:127.0.0.1`) start with two colons.
    if (address.startsWith('::')) return true;
    const first = Number.parseInt(address.split(':')[0] ?? '', 16);
    if (!Number.isFinite(first)) return true;
    // fc00::/7 is a unique local address, fe80::/10 is a link-local address and ff00::/8 is multicast.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
  }
  const ipv4 = IPV4.exec(host);
  if (ipv4 !== null) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return (
      first === 0 || first === 10 || first === 127 || (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) || (first === 198 && second >= 18 && second <= 19) || first >= 224
    );
  }
  return !host.includes('.') || host === 'localhost' || PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** The address that a source link opens, or `null` when the client shows the link as text: the link is not a public http or https address without credentials. */
export function sourceHref(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2_048 || !/^https?:\/\//i.test(value) ||
    /[\\\p{Cc}\p{Cf}\p{Z}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || isNonPublicHost(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}
