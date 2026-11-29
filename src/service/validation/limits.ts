/**
 * Upper bounds of public contract values.
 * Text lengths count Unicode code points, as JSON Schema `maxLength` and PostgreSQL `char_length` do.
 */
export const CONTRACT_LIMITS = {
  idChars: 128,
  topicChars: 4_000,
  // The `/v1` contract requires at least 8 characters for the `Idempotency-Key` header.
  idempotencyKeyMinChars: 8,
  idempotencyKeyMaxChars: 255,
  writerLabelChars: 100,
  urlChars: 2_048,
  sourceTitleChars: 300,
  contentHashChars: 128,
  contentRefChars: 1_024,
  independenceGroupChars: 200,

  cardTitleChars: 200,
  cardSummaryChars: 1_000,
  cardCitations: 50,
  cardSources: 20,
  labelChars: 200,
  unitChars: 50,
  asOfChars: 100,
  // "Two to five comparable entries" (spec.md §2.2).
  comparisonEntriesMin: 2,
  comparisonEntriesMax: 5,
  comparisonValueChars: 500,
  chartPointsMax: 50,
  chartPointLabelChars: 100,
  tableColumnsMax: 12,
  tableColumnLabelChars: 100,
  tableRowsMax: 50,
  tableCellChars: 200,

  snapshotFindings: 100,
  // Deep reports target 2.5 to 6K tokens (spec.md §2.4), which is about 24K characters.
  reportChars: 200_000,
  terminalReasonChars: 500,
} as const;

/**
 * Limits in bytes of what a store keeps. The service applies a limit before the store receives a batch: one value
 * above a limit is then a rejection of that value, and the other values of the batch are stored. A store keeps its own
 * check, and the schema of the store on PostgreSQL keeps the constraint.
 */
export const STORE_LIMITS = {
  // The captured content of one source.
  sourceContentBytes: 1_048_576,
} as const;
