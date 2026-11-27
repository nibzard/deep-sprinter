import type { SourceSnapshot } from '../research/evidence/index';
import type { ReportArtifact } from '../research/reports/index';
import type { Id } from '../research/runs/index';
import type { RunEvent, RunSnapshot } from '../service/index';

export interface RunRepository {
  findById(ownerId: Id, runId: Id): Promise<RunSnapshot | null>;
  listByOwner(ownerId: Id): Promise<RunSnapshot[]>;
  deleteById(ownerId: Id, runId: Id): Promise<void>;
}

export interface EvidenceRepository {
  listSources(runId: Id): Promise<SourceSnapshot[]>;
}

export interface EventStore {
  appendAndAssignSeq(runId: Id, events: Omit<RunEvent, 'runId' | 'seq' | 'createdAt'>[]): Promise<RunEvent[]>;
  listAfter(runId: Id, afterSeq: number): Promise<RunEvent[]>;
}

export interface ReportRepository {
  findLatest(runId: Id): Promise<ReportArtifact | null>;
}
