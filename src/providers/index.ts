import type {
  EvidencePassage,
  ResearchDossier,
  SourceSnapshot,
} from '../research/evidence/index';
import type { ReportChunk } from '../research/reports/index';
import type { Id, ResearchPlan } from '../research/runs/index';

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
}

export interface ExtractRequest {
  urls: string[];
}

/** The text of one passage of a source, as `ExtractionInput.passages` states it. */
export type ExtractionPassage = Pick<EvidencePassage, 'sourceId' | 'text'>;

export interface ExtractionInput {
  question: string;
  objective: string;
  sources: SourceSnapshot[];
  /**
   * The text of the passages to read. Each passage names a source of `sources`. A source snapshot has no text, so an
   * adapter that sends the text to a hosted model needs the passages (spec.md §8.1). The member is optional: an
   * adapter that reads the text from its own store, as the fixture adapter does, needs none. For a source that has no
   * passage here, an adapter makes no check of the quotes: the evidence ledger makes it (spec.md §4.5).
   */
  passages?: ExtractionPassage[];
}

export interface ExtractionResult {
  claims: { text: string; quote: string; sourceId: Id }[];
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
  /** Provider-managed extraction of known links (spec.md §4.4). */
  extract?(request: ExtractRequest, context: CallContext): Promise<SourceSnapshot[]>;
}

export interface ResearchModel {
  plan(question: string, context: CallContext): Promise<ResearchPlan>;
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

export interface ReportWriter {
  stream(dossier: ResearchDossier, context: CallContext): AsyncIterable<ReportChunk>;
}

export * from './attempt-ledger';
export * from './call';
export * from './call-context';
export * from './cerebras';
export * from './errors';
export * from './fixture';
export * from './generation';
export * from './local-corpus';
export * from './parallel';
export * from './requests';
export * from './sources';
export * from './text';
export * from './usage';
