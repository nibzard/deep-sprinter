import type {
  EvidencePassage,
  ResearchDossier,
  SourceSnapshot,
} from '../research/evidence/index';
import type { ReportChunk } from '../research/reports/index';
import type { Id, ResearchMode, ResearchPlan } from '../research/runs/index';
import type { ResearchTimeWindow } from '../research/runs/time-window';
import type { GenerationMessage } from './generation/index';
import type { WriterCallBudgets } from './writing/limits';

/**
 * What an adapter needs for one call (spec.md §9). The caller of the adapter makes the context. The adapter does
 * not change it.
 */
export interface CallContext {
  /** The run that makes the call. */
  runId: Id;
  /** The durable task, branch or step of the run that makes the call. */
  taskId: Id;
  /** The identifier that correlates the call with the trace of the run. */
  traceId: string;
  /** The deadline of the stage, in UTC milliseconds. A call ends no later than this deadline. */
  deadlineMs: number;
  /** The handle of the budget reservation of the call (spec.md §7.2). The attempt ledger records it. */
  reservationId: Id;
  /** The signal that cancels the call. */
  signal: AbortSignal;
}

export interface SearchRequest {
  query: string;
  maxResults?: number;
  mode?: 'fast' | 'deep';
}

export interface SearchResult {
  url: string;
  title: string;
  snippet: string;
  publishedAt?: string;
  /**
   * The independence group that the adapter states for the source (spec.md §4.5). Two sources of one group, for
   * example a syndicated copy and the source that it copies, are not independent corroboration.
   */
  independenceGroup?: string;
}

/**
 * The answer of one search: the results that the adapter returns, and the number of results of the answer that it
 * left out.
 */
export interface SearchOutcome {
  readonly results: SearchResult[];
  /**
   * The results of the answer that the adapter does not return: a link that is not a source, or a snippet without
   * visible text. A caller that states what a search refused needs that number.
   */
  readonly refused: number;
}

export interface ExtractRequest {
  urls: string[];
}

/**
 * Why a link of an extraction request gave no snapshot. spec.md §4.4: a scanned, oversized or unreadable file returns
 * a typed extraction status.
 */
export type ExtractStatus =
  // The provider states an error for the link. `errorType` and `httpStatus` state what the provider stated.
  | 'provider_error'
  // The provider states a page for the link, and the page has no source text.
  | 'no_text'
  // An earlier link of the request gave the snapshot of the same page.
  | 'repeated_link'
  // The answer states neither a page nor an error for the link.
  | 'missing';

/** A link of an extraction request that gave no snapshot, with its status. */
export interface UnreadLink {
  readonly url: string;
  readonly status: ExtractStatus;
  /** The type of the error as the provider stated it, for example `http_error`. Only with `provider_error`. */
  readonly errorType?: string;
  /** The status of the page as the provider stated it. Only with `provider_error`, when the provider stated one. */
  readonly httpStatus?: number;
}

/** An extraction with the typed status of each link of the request that gave no snapshot. */
export interface ExtractOutcome {
  readonly snapshots: SourceSnapshot[];
  readonly unread: readonly UnreadLink[];
}

/** The text of one passage of a source, as `ExtractionInput.passages` states it. */
export type ExtractionPassage = Pick<EvidencePassage, 'sourceId' | 'text'>;

export interface ExtractionInput {
  question: string;
  objective: string;
  requiredQuestions?: readonly { readonly id: Id; readonly text: string }[];
  timeWindow?: ResearchTimeWindow;
  sources: SourceSnapshot[];
  /**
   * The text of the passages to read. Each passage names a source of `sources`. A source snapshot has no text, so an
   * adapter that sends the text to a hosted model needs the passages (spec.md §8.1). The member is optional: an
   * adapter that reads the text from its own store, as the fixture adapter does, needs none. For a source that has no
   * passage here, an adapter makes no check of the quotes: the evidence ledger makes it (spec.md §4.5).
   */
  passages?: ExtractionPassage[];
  /**
   * The largest number of claims that one extraction states. The task of the prompt names it. Without it, the task
   * names `MAX_CLAIMS`.
   */
  maxClaims?: number;
}

export interface ExtractionResult {
  claims: { text: string; quote: string; sourceId: Id; requiredQuestionIds?: readonly Id[]; eventTime?: string }[];
}

export interface BranchInput {
  objective: string;
  contextSummary: string;
}

export interface BranchResult {
  followUpQueries: string[];
  notes: string;
}

export interface CodeExecutionInput {
  snippet: string;
  inputs: Record<string, unknown>;
}

export interface CodeExecutionResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  durationMs: number;
}

export interface ClassificationInput {
  text: string;
  labels: string[];
}

export interface JudgmentInput {
  claim: string;
  passage: string;
}

export interface ScoreInput {
  prompt: string;
  candidate: string;
}

export interface Decision {
  label: string;
  score?: number;
  uncertain?: boolean;
}

/**
 * spec.md §9 shows a signal as the second argument. The adapters of this module take the `CallContext` in its place:
 * the attempt ledger must record the run, the task, the trace and the reservation of each call, and the context has
 * the signal.
 */
export interface SearchProvider {
  search(request: SearchRequest, context: CallContext): Promise<SearchResult[]>;
  /**
   * The search with the number of results of the answer that the adapter refused (`SearchOutcome.refused`). `results`
   * is what `search` gives. An adapter that states no number has no member, and the policy then counts no refusal
   * of that adapter.
   */
  searchWithCounts?(request: SearchRequest, context: CallContext): Promise<SearchOutcome>;
  /** Provider-managed extraction of known links (spec.md §4.4). */
  extract?(request: ExtractRequest, context: CallContext): Promise<SourceSnapshot[]>;
  /**
   * The extraction with the typed status of each link of the request that gave no snapshot (spec.md §4.4).
   * `snapshots` is what `extract` gives. An adapter that states no status has no member.
   */
  extractWithStatus?(request: ExtractRequest, context: CallContext): Promise<ExtractOutcome>;
}

/**
 * What a call of `plan` reads and states (spec.md §4.2). Each member is optional. A call that states no result reads
 * the question only, and its task asks for at most five branches.
 */
export interface PlanOptions {
  /**
   * The results of a search of the question that the run made before the plan. The task tells the model that the
   * results are data: the first findings of the research, and not established facts.
   */
  readonly results?: readonly PlanResult[];
  /** The most branches that the plan states. Without it, the task of the plan asks for at most five branches. */
  readonly maxBranches?: number;
}

/** A result of a search that a call of `plan` reads: its title, its link and the start of its text. */
export interface PlanResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface ResearchModel {
  plan(question: string, context: CallContext, referenceTime?: string, options?: PlanOptions): Promise<ResearchPlan>;
  extract(input: ExtractionInput, context: CallContext): Promise<ExtractionResult>;
  analyze(input: BranchInput, context: CallContext): Promise<BranchResult>;
}

export interface CodeExecutor {
  execute(input: CodeExecutionInput, context: CallContext): Promise<CodeExecutionResult>;
}

export interface DecisionProvider {
  classify(input: ClassificationInput, context: CallContext): Promise<Decision>;
  judge(input: JudgmentInput, context: CallContext): Promise<Decision>;
  score(input: ScoreInput, context: CallContext): Promise<Decision>;
}

/** The tasks that ask a model for text without a schema. `report`: the model writes the draft of a report (spec.md §5.3). */
export type TextTask = 'report';

/** A request for text that a model writes freely. */
export interface TextRequest {
  /** The task of the call. */
  readonly task: TextTask;
  /** The research mode of the run. With the task, it sets the reasoning effort and the limit of the completion tokens. */
  readonly mode: ResearchMode;
  /** The messages of the request, in the form of the chat protocol that the providers of generation speak. */
  readonly messages: readonly GenerationMessage[];
  /**
   * The largest number of completion tokens of the call, when the caller sets it. Without it, the adapter sends the
   * limit of the budget of the mode.
   */
  readonly maxCompletionTokens?: number;
}

/**
 * A model that writes text (spec.md §5.3). The adapter of Cerebras implements it for the `default` writer, and the
 * adapter of Anthropic implements it for the `sota` writer.
 */
export interface TextModel {
  /** The name of the adapter for the attempt ledger and for errors, for example `cerebras`. */
  readonly provider: string;
  /** The model that answers, for example `qwen-3.8-27b`. */
  readonly model: string;
  /**
   * The version of the model, when the provider reports one. It must be the version that the policy of the deployment
   * names for the writer (spec.md §5.3: a retry and a restart use the model of the selection).
   */
  readonly version?: string;
  /**
   * Streams the text of one answer, one piece for each part that the model writes, as the provider sends it. Each call
   * goes through the attempt ledger. The call makes no retry and no repair: an answer that ended before it was complete
   * throws a `ProviderError` after its last piece. Nothing is sent before the consumer asks for the first piece.
   */
  streamText(request: TextRequest, context: CallContext): AsyncGenerator<string, void, void>;
}

/** What one draft of a report needs from its run. */
export interface WriterDraft {
  /** The research mode. It sets the budgets of the call of the writer and the length that the instructions ask for. */
  readonly mode: ResearchMode;
  /** The number of the draft. A retry of the writer starts the next number. */
  readonly version: number;
  /**
   * The statements of the draft before this one that the checks of the claims found unsupported or contradicted. The
   * writer then writes the report again (spec.md §7.3): it states each point only when a passage of the context
   * supports it. Absent for a draft that is no repair.
   */
  readonly repair?: readonly string[];
  /**
   * The budgets of the call, from the tuning values of the run. A member that the draft does not state has the value
   * of the research mode.
   */
  readonly budgets?: WriterCallBudgets;
}

/**
 * Writes the report of a frozen dossier (spec.md §2.3, §5.3). The `default` writer and the `sota` writer have this
 * port. `createModelReportWriter` builds one on a `TextModel`.
 */
export interface ReportWriter {
  /**
   * Streams one draft: one coherent Markdown report that synthesizes the evidence, with citations in the form `[S1]`
   * that resolve against the citation index of the dossier. Each piece that the model writes is one `ReportChunk`, and
   * `offset` counts Unicode code points from the start of the draft. A high surrogate at the end of a piece ends no
   * chunk: it is the first character of the next chunk, so a chunk is well-formed Unicode text when the piece is. A
   * high surrogate that no next piece completes is not in the draft, also when the stream ends or fails after it. The
   * draft then has one code point less than the text of the model for each character that no piece completed. A call
   * that ends with an error throws a `ProviderError` after the piece that the model wrote last.
   */
  stream(dossier: ResearchDossier, context: CallContext, draft: WriterDraft): AsyncIterable<ReportChunk>;
}

export * from './anthropic';
export * from './attempt-ledger';
export * from './call';
export * from './call-context';
export * from './cerebras';
export * from './decisions';
export * from './direct';
export * from './errors';
export * from './exa';
export * from './fixture';
export * from './generation';
export * from './jev';
export * from './local';
export * from './local-corpus';
export * from './parallel';
export * from './perplexity';
export * from './rate-limit';
export * from './requests';
export * from './retrieval';
export * from './sources';
export * from './text';
export * from './usage';
export * from './writing';
