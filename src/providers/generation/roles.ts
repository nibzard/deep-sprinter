import type { ProviderOperation } from '../attempt-ledger';

/** The efforts of reasoning that the table of limits of spec.md §5.1 names, from no reasoning to the most. */
export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * The tasks of the research generation, as the table of limits of spec.md §5.1 names them. `ResearchModel` has an
 * operation for three of them. A caller can request each role through `GenerationModel.complete`.
 */
export type ResearchRole =
  | 'query_expansion'
  | 'planning'
  | 'extraction'
  | 'branch_analysis'
  | 'gap_analysis'
  | 'contradiction_resolution'
  | 'hard_reasoning';

export interface ResearchRoleLimit {
  /** The efforts of reasoning that the row of the table permits. The first one is the default. */
  readonly efforts: readonly ReasoningEffort[];
  /** The largest number of completion tokens of one call. The reasoning tokens are completion tokens. */
  readonly maxCompletionTokens: number;
  /** The operation of the attempt ledger (spec.md §8.1) for a call of the role. */
  readonly operation: ProviderOperation;
}

/**
 * The initial per-call limits of spec.md §5.1. A call of a role sends the effort of its row and never asks for more
 * completion tokens than its row states. An omitted limit reserves 16,384 tokens of the account for one call.
 */
export const RESEARCH_ROLE_LIMITS: Readonly<Record<ResearchRole, Readonly<ResearchRoleLimit>>> = Object.freeze({
  query_expansion: Object.freeze({
    efforts: Object.freeze(['none'] as const),
    maxCompletionTokens: 512,
    operation: 'plan',
  }),
  planning: Object.freeze({
    efforts: Object.freeze(['low'] as const),
    maxCompletionTokens: 2_048,
    operation: 'plan',
  }),
  extraction: Object.freeze({
    efforts: Object.freeze(['none', 'low'] as const),
    maxCompletionTokens: 1_536,
    operation: 'extract_claims',
  }),
  branch_analysis: Object.freeze({
    efforts: Object.freeze(['low'] as const),
    maxCompletionTokens: 2_048,
    operation: 'analyze',
  }),
  gap_analysis: Object.freeze({
    efforts: Object.freeze(['low', 'medium'] as const),
    maxCompletionTokens: 2_048,
    operation: 'analyze',
  }),
  contradiction_resolution: Object.freeze({
    efforts: Object.freeze(['medium'] as const),
    maxCompletionTokens: 4_096,
    operation: 'analyze',
  }),
  hard_reasoning: Object.freeze({
    efforts: Object.freeze(['high'] as const),
    maxCompletionTokens: 8_192,
    operation: 'analyze',
  }),
});
