import type { ResearchMode } from '../../research/runs/index';
import type { ReasoningEffort } from '../generation/roles';

/**
 * The budgets of one call of a report writer (spec.md §5.3: "Set report-specific reasoning and output budgets").
 * The `default` writer and the `sota` writer have the same budgets for a research mode.
 */
export interface WriterBudget {
  /** The effort of reasoning that the call sends. */
  readonly effort: ReasoningEffort;
  /**
   * The largest number of completion tokens of one call. The reasoning tokens are completion tokens, so the limit is
   * above the desired output of the report.
   */
  readonly maxCompletionTokens: number;
  /** The desired report output of spec.md §2.4, in tokens: the least and the most. */
  readonly desiredOutputTokens: readonly [min: number, max: number];
}

/** The initial budgets of the writer, by research mode. The smoke of T024 and the measurements of later rounds tune them. */
export const WRITER_BUDGETS: Readonly<Record<ResearchMode, Readonly<WriterBudget>>> = Object.freeze({
  fast: Object.freeze({
    effort: 'low',
    maxCompletionTokens: 12_288,
    desiredOutputTokens: Object.freeze([1_000, 2_500] as const),
  }),
  deep: Object.freeze({
    effort: 'medium',
    maxCompletionTokens: 12_288,
    desiredOutputTokens: Object.freeze([2_500, 6_000] as const),
  }),
});

/**
 * The budgets of one call of a report writer that the tuning values of a run set (spec.md §2.4). A member that a draft
 * does not state has the value of the research mode: `WRITER_BUDGETS` and `WRITER_CONTEXT_TOKENS`.
 */
export interface WriterCallBudgets {
  /** The input tokens of the evidence that the context of the writer holds, at the most. */
  readonly contextTokens?: number;
  /** The largest number of completion tokens of the call. The reasoning tokens are completion tokens. */
  readonly maxCompletionTokens?: number;
}

// One token is about 0.75 words in English. The instructions state the length in words, because a model cannot count
// its tokens.
const WORDS_PER_TOKEN = 0.75;
const WORDS_STEP = 50;

/** The desired length of the report of a mode, in words: the least and the most, in steps of 50 words. */
export function desiredWords(budget: WriterBudget): readonly [min: number, max: number] {
  const words = (tokens: number): number => Math.round((tokens * WORDS_PER_TOKEN) / WORDS_STEP) * WORDS_STEP;
  return Object.freeze([words(budget.desiredOutputTokens[0]), words(budget.desiredOutputTokens[1])] as const);
}
