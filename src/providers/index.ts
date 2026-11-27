import type {
  ResearchDossier,
  SourceSnapshot,
} from '../research/evidence/index';
import type { ReportChunk } from '../research/reports/index';
import type { Id, ResearchPlan } from '../research/runs/index';

export interface CallContext {
  runId: Id;
  taskId: Id;
  traceId: string;
  deadlineMs: number;
  reservationId: Id;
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

export interface ExtractionInput {
  question: string;
  objective: string;
  sources: SourceSnapshot[];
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

export interface SearchProvider {
  search(request: SearchRequest, signal: AbortSignal): Promise<SearchResult[]>;
  extract?(request: ExtractRequest, signal: AbortSignal): Promise<SourceSnapshot[]>;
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
