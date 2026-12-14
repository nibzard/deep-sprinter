// Generated from src/api/openapi.json. Run bun web/lib/generate-research-contract.ts from the repository root.

export type ProblemDetails = {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
};

export type BadRequestProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/bad_request";
  title?: "Bad Request";
  status?: 400;
  path?: string;
  issues?: Array<{
    path: string;
    reason: string;
    message: string;
  }>;
  minimum?: number;
};

export type HarnessUnavailableProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/harness_unavailable";
  title?: "Harness Unavailable";
  status?: 400;
  harness: string | null;
  supportedHarnesses: Array<string>;
};

export type UnauthorizedProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/unauthorized";
  title?: "Unauthorized";
  status?: 401;
};

export type NotFoundProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/not_found";
  title?: "Not Found";
  status?: 404;
};

export type MethodNotAllowedProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/method_not_allowed";
  title?: "Method Not Allowed";
  status?: 405;
};

export type ConflictProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/conflict";
  title?: "Conflict";
  status?: 409;
};

export type PayloadTooLargeProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/payload_too_large";
  title?: "Payload Too Large";
  status?: 413;
};

export type UnsupportedMediaTypeProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/unsupported_media_type";
  title?: "Unsupported Media Type";
  status?: 415;
};

export type TooManyRequestsProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/too_many_requests";
  title?: "Too Many Requests";
  status?: 429;
};

export type InternalErrorProblem = ProblemDetails & {
  type?: "https://durable-researcher.local/problems/internal_error";
  title?: "Internal Error";
  status?: 500;
  issues?: Array<{
    path: string;
    reason: string;
    message: string;
  }>;
};

export type RunCapabilities = {
  defaultWriterLabel: string;
  writerModes: Array<ReportWriterMode>;
  sotaAvailable: boolean;
  limits: {
    fast: PresetLimits;
    deep: PresetLimits;
  };
};

export type PresetLimits = {
  maxCostUsd: number;
  maxWallClockMs: number;
  evidenceDeadlineMs: number;
};

export type ReportWriterMode = "default" | "sota";

export type CreateResearchRunRequest = {
  topic: string;
  depth?: ApiDepth;
  optimizeFor?: OptimizeFor;
  harness?: MassivelyParallelHarness;
};

export type ApiDepth = "quick" | "deep";

export type OptimizeFor = "latency" | "balanced" | "quality";

export type MassivelyParallelHarness = {
  type: "massively_parallel";
  reportWriterMode?: ReportWriterMode;
  maxBranches?: number;
  maxSearchRequests?: number;
  researchDeadlineMs?: number;
  maxCostUsd?: number;
  maxWallClockMs?: number;
};

export type RunStatus = "queued" | "running" | "finalizing" | "completed" | "partial" | "failed" | "cancelled";

export type RunPhase = "discovering" | "investigating" | "checking" | "writing";

export type StopReason = "sufficient" | "low_expected_value" | "deadline" | "budget" | "user_finalize" | "degraded";

export type RunLimits = {
  maxBranches: number;
  maxSearchRequests: number;
  researchDeadlineMs: number;
  maxCostUsd: number;
  maxWallClockMs: number;
};

export type RunTimings = {
  queued?: number;
  researching?: number;
  synthesizing?: number;
  verifying?: number;
};

export type RunCoverage = {
  requiredQuestions: number;
  covered: number;
  partial: number;
  missing: number;
};

export type RunUsageBreakdownItem = {
  provider: string;
  operation: string;
  model?: string;
  attempts: number;
  succeeded: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  uncertainCostUsd: number;
  pendingReservationCostUsd: number;
};

export type RunUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedCostUsd: number;
  reportedCostUsd: number;
  uncertainCostUsd: number;
  pendingReservationCostUsd: number;
  sources: number;
  models: Record<string, unknown>;
  breakdown?: Array<RunUsageBreakdownItem>;
};

export type RunStats = {
  activeBranches: number;
  sourcesExamined: number;
  findings: number;
};

export type ResearchRunLinks = {
  self: string;
  report: string;
  sources: string;
  events: string;
  stream: string;
};

export type ResearchRunParams = {
  topic: string;
  depth: ApiDepth;
  optimizeFor: OptimizeFor;
  harness: MassivelyParallelHarness;
};

export type ResearchRun = {
  id: string;
  kind: "massively_parallel";
  status: RunStatus;
  phase: "discovering" | "investigating" | "checking" | "writing" | null;
  topic: string;
  params: ResearchRunParams;
  createdAt: string;
  updatedAt: string;
  deadlineAt: string | null;
  stopReason: StopReason | null;
  eventWatermark: number;
  findings: Array<FindingCard>;
  stats: RunStats;
  limits: RunLimits;
  timings: RunTimings;
  coverage: RunCoverage;
  usage: RunUsage;
  links: ResearchRunLinks;
};

export type ResearchRunList = {
  data: Array<ResearchRun>;
  nextCursor: string | null;
};

export type SourceList = {
  data: Array<Source>;
};

export type Source = {
  id: string;
  runId: string;
  url: string;
  canonicalUrl: string;
  title: string;
  retrievedAt: string;
  publishedAt?: string;
  provider: "parallel" | "exa" | "steel" | "direct" | "fixture" | "local_corpus";
  captureType: "search_excerpt" | "full_content";
  contentHash: string;
  independenceGroup?: string;
};

export type VerificationStatus = "verified" | "partial";

export type ResearchRunReport = {
  id: string;
  status: RunStatus;
  report: string | null;
  verificationStatus: "verified" | "partial" | null;
  links: ResearchRunLinks;
};

export type RunEventType = "run.started" | "run.phase" | "run.stats" | "finding.upserted" | "finding.removed" | "report.started" | "report.delta" | "report.completed" | "run.terminal";

export type ResearchEvents = {
  data: Array<ResearchEvent>;
};

export type ResearchEvent = {
  id: number;
  runId: string;
  type: RunEventType;
  payload: object;
  createdAt: string;
} & ({
  type: "run.started";
  payload: RunStartedPayload;
} | {
  type: "run.phase";
  payload: RunPhasePayload;
} | {
  type: "run.stats";
  payload: RunStats;
} | {
  type: "finding.upserted";
  payload: FindingUpsertedPayload;
} | {
  type: "finding.removed";
  payload: FindingRemovedPayload;
} | {
  type: "report.started";
  payload: ReportStartedPayload;
} | {
  type: "report.delta";
  payload: ReportDeltaPayload;
} | {
  type: "report.completed";
  payload: ReportCompletedPayload;
} | {
  type: "run.terminal";
  payload: RunTerminalPayload;
});

export type RunStartedPayload = {
  startedAt: string;
};

export type RunPhasePayload = {
  phase: RunPhase;
};

export type FindingUpsertedPayload = {
  finding: FindingCard;
};

export type FindingRemovedPayload = {
  findingId: string;
  version: number;
};

export type ReportStartedPayload = {
  version: number;
};

export type ReportDeltaPayload = {
  version: number;
  offset: number;
  text: string;
};

export type ReportCompletedPayload = {
  artifactId: string;
  version: number;
  revised: boolean;
  verificationStatus: VerificationStatus;
};

export type RunTerminalPayload = {
  status: "completed" | "partial" | "failed" | "cancelled";
  reason?: string;
};

export type ClaimStatus = "open" | "supported" | "contested" | "refuted";

export type ValueProvenance = {
  claimId?: string;
  sourceIds?: Array<string>;
};

export type FindingCardSource = {
  id: string;
  title: string;
  url: string;
};

export type FindingCard = {
  id: string;
  version: number;
  rank: number;
  title: string;
  summary: string;
  claimIds: Array<string>;
  sourceIds: Array<string>;
  sources: Array<FindingCardSource>;
  status: ClaimStatus;
  visual: Visual;
};

export type Visual = FindingVisual | MetricVisual | ComparisonVisual | ChartVisual | TableVisual | UncertaintyVisual;

export type FindingVisual = {
  kind: "finding";
};

export type MetricVisual = {
  kind: "metric";
  value: number;
  unit: string;
  label: string;
  asOf?: string;
};

export type ComparisonEntry = {
  label: string;
  value: string;
  claimId?: string;
  sourceIds?: Array<string>;
};

export type ComparisonVisual = {
  kind: "comparison";
  entries: Array<ComparisonEntry>;
};

export type ChartPoint = {
  label: string;
  value: number;
  claimId?: string;
  sourceIds?: Array<string>;
};

export type ChartVisual = {
  kind: "chart";
  chart: "bar" | "line";
  unit: string;
  points: Array<ChartPoint>;
};

export type TableVisual = {
  kind: "table";
  columns: Array<string>;
  rows: Array<Array<string>>;
  cellProvenance?: Array<Array<ValueProvenance | null>>;
};

export type UncertaintyVisual = {
  kind: "uncertainty";
};

export interface ResearchOperations {
  getCapabilities: { response: RunCapabilities };
  createRun: { request: CreateResearchRunRequest; response: ResearchRun };
  listRuns: { response: ResearchRunList };
  getRun: { response: ResearchRun };
  deleteRun: { response: void };
  listSources: { response: SourceList };
  listEvents: { response: ResearchEvents };
  streamRunEvents: { response: ResearchEvent };
  getReport: { response: ResearchRunReport };
  finalizeRun: { response: ResearchRunReport };
  cancelRun: { response: ResearchRun };
}
