/**
 * Allowlisted json-render component catalog mapping FindingCard visuals
 * (finding, metric, comparison, chart, table, uncertainty) to shadcn/ui components
 * without executing arbitrary code or raw HTML (spec.md §2.2, §6.1).
 */
export const ALLOWED_VISUAL_KINDS = [
  'finding',
  'metric',
  'comparison',
  'chart',
  'table',
  'uncertainty',
] as const;
