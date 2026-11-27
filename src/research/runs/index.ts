export type Id = string;
export type ISODateTime = string;

export type ResearchMode = 'fast' | 'deep';
export type ApiDepth = 'quick' | 'deep';
export type OptimizeFor = 'latency' | 'balanced' | 'quality';
export type ReportWriterMode = 'default' | 'sota';

export type RunLifecycleStatus =
  | 'queued'
  | 'researching'
  | 'synthesizing'
  | 'verifying'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

export type StopReason =
  | 'sufficient'
  | 'deadline'
  | 'budget'
  | 'user_finalize'
  | 'degraded';

export interface MassivelyParallelHarness {
  type: 'massively_parallel';
  reportWriterMode?: ReportWriterMode;
  maxBranches?: number;
  maxSearchRequests?: number;
  researchDeadlineMs?: number;
  maxCostUsd?: number;
  maxWallClockMs?: number;
}

export interface ResearchPlan {
  question: string;
  requiredQuestions: { id: Id; text: string; importance: number }[];
  branches: {
    id: Id;
    objective: string;
    requiredQuestionIds: Id[];
    queries: string[];
    hypothesis?: string;
  }[];
}

export interface RunCapabilities {
  defaultWriterLabel: string;
  writerModes: ReportWriterMode[];
  sotaAvailable: boolean;
  limits: {
    fast: { maxCostUsd: number; maxWallClockMs: number; evidenceDeadlineMs: number };
    deep: { maxCostUsd: number; maxWallClockMs: number; evidenceDeadlineMs: number };
  };
}

/** Maps UI/domain ResearchMode ('fast' | 'deep') onto legacy /v1 depth ('quick' | 'deep'). */
export function mapResearchModeToDepth(mode: ResearchMode): ApiDepth {
  return mode === 'fast' ? 'quick' : 'deep';
}
