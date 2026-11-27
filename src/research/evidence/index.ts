import type { Id, ISODateTime, ResearchPlan, StopReason } from '../runs/index';

export type ClaimStatus = 'open' | 'supported' | 'contested' | 'refuted';
export type Relation = 'supports' | 'contradicts' | 'insufficient';

export interface SourceSnapshot {
  id: Id;
  runId: Id;
  url: string;
  canonicalUrl: string;
  title: string;
  retrievedAt: ISODateTime;
  publishedAt?: ISODateTime;
  provider: 'parallel' | 'exa' | 'steel' | 'direct' | 'fixture' | 'local_corpus';
  captureType: 'search_excerpt' | 'full_content';
  contentHash: string;
  contentRef: string;
  independenceGroup?: string;
}

export interface EvidencePassage {
  id: Id;
  sourceId: Id;
  text: string;
  pageNumber?: number;
  startOffset?: number;
  endOffset?: number;
}

export interface ResearchClaim {
  id: Id;
  runId: Id;
  version: number;
  text: string;
  kind: 'fact' | 'estimate' | 'inference' | 'hypothesis';
  status: ClaimStatus;
  requiredQuestionIds: Id[];
  branchIds: Id[];
  evidenceIds: Id[];
  qualifiers?: string[];
  asOf?: string;
}

export interface ClaimEvidenceLink {
  claimId: Id;
  passageId: Id;
  relation: Relation;
  judgment?: {
    providerId: string;
    modelId?: string;
    calibrationVersion?: string;
    score?: number;
    reason?: string;
  };
}

export interface DerivedCalculation {
  id: Id;
  snippet: string;
  inputRefs: Id[];
  units?: string;
  runtimeVersion: string;
  output: string;
}

export interface ValueProvenance {
  claimId?: Id;
  sourceIds?: Id[];
}

export interface StructuredTable {
  id: Id;
  title: string;
  columns: string[];
  rows: string[][];
  cellProvenance?: (ValueProvenance | null)[][];
}

export interface ResearchDossier {
  runId: Id;
  version: number;
  frozenAt: ISODateTime;
  question: string;
  plan: ResearchPlan;
  claims: ResearchClaim[];
  passages: EvidencePassage[];
  links: ClaimEvidenceLink[];
  sources: SourceSnapshot[];
  structuredTables?: StructuredTable[];
  derivedCalculations?: DerivedCalculation[];
  unresolved: { questionId?: Id; description: string; importance: number }[];
  coverage: { requiredQuestionId: Id; state: 'covered' | 'partial' | 'missing' }[];
  stopReason: StopReason;
}

export type Visual =
  | { kind: 'finding' }
  | { kind: 'metric'; value: number; unit: string; label: string; asOf?: string }
  | { kind: 'comparison'; entries: { label: string; value: string; claimId?: Id; sourceIds?: Id[] }[] }
  | {
      kind: 'chart';
      chart: 'bar' | 'line';
      unit: string;
      points: ({ label: string; value: number } & ValueProvenance)[];
    }
  | {
      kind: 'table';
      columns: string[];
      rows: string[][];
      cellProvenance?: (ValueProvenance | null)[][];
    }
  | { kind: 'uncertainty' };

export interface FindingCard {
  id: Id;
  version: number;
  rank: number;
  title: string;
  summary: string;
  claimIds: Id[];
  sourceIds: Id[];
  sources: { id: Id; title: string; url: string }[];
  status: ClaimStatus;
  visual: Visual;
}
