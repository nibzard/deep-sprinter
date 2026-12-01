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

export function sourceHref(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2_048 || !/^https?:\/\//i.test(value) ||
    /[\\\p{Cc}\p{Cf}\p{Z}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}
