import type { Id, ISODateTime } from '../runs/index';

export type VerificationStatus = 'verified' | 'partial';

export interface ReportChunk {
  version: number;
  offset: number;
  text: string;
}

export interface ReportArtifact {
  id: Id;
  runId: Id;
  version: number;
  markdown: string;
  verificationStatus: VerificationStatus;
  revised: boolean;
  createdAt: ISODateTime;
}
