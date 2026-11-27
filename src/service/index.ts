import type { FindingCard, SourceSnapshot } from '../research/evidence/index';
import type { ReportArtifact, VerificationStatus } from '../research/reports/index';
import type {
  ApiDepth,
  Id,
  ISODateTime,
  MassivelyParallelHarness,
  OptimizeFor,
  RunCapabilities,
  RunLifecycleStatus,
  StopReason,
} from '../research/runs/index';

export type RunEventPayload =
  | { type: 'run.started'; startedAt: ISODateTime }
  | { type: 'run.phase'; phase: 'discovering' | 'investigating' | 'checking' | 'writing' }
  | { type: 'run.stats'; activeBranches: number; sourcesExamined: number; findings: number }
  | { type: 'finding.upserted'; finding: FindingCard }
  | { type: 'finding.removed'; findingId: Id; version: number }
  | { type: 'report.started'; version: number }
  | { type: 'report.delta'; version: number; offset: number; text: string }
  | {
      type: 'report.completed';
      artifactId: Id;
      version: number;
      revised: boolean;
      verificationStatus: VerificationStatus;
    }
  | {
      type: 'run.terminal';
      status: Extract<RunLifecycleStatus, 'completed' | 'partial' | 'failed' | 'cancelled'>;
      reason?: string;
    };

export type RunEvent = RunEventPayload & {
  runId: Id;
  seq: number;
  createdAt: ISODateTime;
};

export interface CreateRunInput {
  topic: string;
  depth: ApiDepth;
  optimizeFor?: OptimizeFor;
  harness: MassivelyParallelHarness;
  idempotencyKey: string;
}

export interface RunSnapshot {
  id: Id;
  status: RunLifecycleStatus;
  topic: string;
  depth: ApiDepth;
  stopReason?: StopReason;
  eventWatermark: number;
  findings: FindingCard[];
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

export interface ResearchService {
  getCapabilities(): Promise<RunCapabilities>;
  createRun(ownerId: Id, input: CreateRunInput): Promise<RunSnapshot>;
  getRun(ownerId: Id, runId: Id): Promise<RunSnapshot | null>;
  listRuns(ownerId: Id): Promise<RunSnapshot[]>;
  listSources(ownerId: Id, runId: Id): Promise<SourceSnapshot[]>;
  listEvents(ownerId: Id, runId: Id, afterSeq?: number): Promise<RunEvent[]>;
  getReport(ownerId: Id, runId: Id): Promise<ReportArtifact | null>;
  finalizeRun(ownerId: Id, runId: Id): Promise<RunSnapshot>;
  cancelRun(ownerId: Id, runId: Id): Promise<RunSnapshot>;
  deleteRun(ownerId: Id, runId: Id): Promise<void>;
}
