import type { ResearchDossier } from '../../research/evidence/index';
import {
  buildReportArtifact,
  citationVerification,
  draftFromChunks,
  frameFromDossier,
  sourcesFromDossier,
  withVerification,
  type NewArtifactIdentity,
  type ReportArtifact,
  type ReportChunk,
  type ReportDraft,
  type ReportError,
} from '../../research/reports/index';
import { ProviderError } from '../errors';
import type { CallContext, ReportWriter, WriterDraft } from '../index';

export interface WriteReportInput {
  readonly writer: ReportWriter;
  readonly dossier: ResearchDossier;
  readonly context: CallContext;
  /** The research mode and the number of the draft. */
  readonly draft: WriterDraft;
  readonly identity: NewArtifactIdentity;
  /** The worker will verify that the cited passages support the material claims. */
  readonly pendingClaimCheck?: boolean;
  /** Receives each chunk of the draft when it arrives, before the writer streams the next one. `onChunk` publishes the event `report.delta`. */
  readonly onChunk?: (chunk: ReportChunk) => void | Promise<void>;
}

/**
 * The result of one call of a report writer (spec.md §5.3, §7.3).
 * - `success` is `true` when the artifact exists: the draft is complete, or the writer stopped after it wrote text and
 *   the artifact of the interrupted draft is partial and labeled. `stopped` is then the error that stopped the writer.
 * - `success` is `false` when no artifact exists: the writer wrote no text, the caller cancelled the run, or the report
 *   domain refuses the draft. `draft` is then the text that the writer streamed, and `stopped` is the error that stopped
 *   the writer.
 *
 * `draft` is the text that the writer streamed, with the result of the citation checks of the report domain in its
 * `verification`. The pass of `research.verify` starts from that result.
 */
export type WriteReportResult =
  | {
      readonly success: true;
      readonly value: { readonly draft: ReportDraft; readonly artifact: ReportArtifact };
      readonly stopped?: ProviderError;
    }
  | {
      readonly success: false;
      readonly error: ReportError | ProviderError;
      readonly draft?: ReportDraft;
      readonly stopped?: ProviderError;
    };

/**
 * Writes the report of a frozen dossier with one writer: the draft, then the artifact (spec.md §2.3, §5.3, §7.3).
 *
 * The draft is the text that the writer streamed. It arrives in chunks, and `onChunk` receives each one as it arrives.
 * The draft is made with `draftFromChunks` and the artifact with `buildReportArtifact`: this function has no other rule
 * of the chunks or of the report. The citation index of the artifact is the index of the dossier.
 *
 * A writer that ends with an error after it wrote text gives an interrupted draft. The artifact of an interrupted draft
 * is `partial`, and the report states that the writing was interrupted: the run finalizes a clearly labeled partial
 * result. When the writer wrote no text, when the caller cancelled the run, or when the report domain refuses the draft
 * (an unknown citation, for example), the result is a failure that states the error.
 */
export async function writeReport(input: WriteReportInput): Promise<WriteReportResult> {
  const { writer, dossier, context, draft, identity, onChunk } = input;
  const chunks: ReportChunk[] = [];
  let stopped: ProviderError | undefined;
  try {
    for await (const chunk of writer.stream(dossier, context, draft)) {
      chunks.push(chunk);
      await onChunk?.(chunk);
    }
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    stopped = error;
  }
  // A cancelled run ends without a report, and a writer that wrote no text leaves nothing for a report.
  if (stopped !== undefined && (stopped.code === 'cancelled' || chunks.length === 0)) {
    return { success: false, error: stopped };
  }

  const streamed = draftFromChunks({
    runId: dossier.runId,
    version: draft.version,
    origin: 'writer',
    completion: stopped === undefined ? 'complete' : 'interrupted',
    chunks,
  });
  if (!streamed.success) return { success: false, error: streamed.error, ...(stopped === undefined ? {} : { stopped }) };

  // The artifact gets the citation checks of the report domain, as the fallback report does. The pass of
  // `research.verify` adds the checks of the claims, and it starts from the result of these checks (spec.md §5.3).
  const sources = sourcesFromDossier(dossier);
  const checked = withVerification(streamed.value, input.pendingClaimCheck
    ? { status: 'pending' }
    : citationVerification(streamed.value, sources));
  const artifact = buildReportArtifact(checked, frameFromDossier(dossier), identity);
  if (!artifact.success) {
    return { success: false, error: artifact.error, draft: checked, ...(stopped === undefined ? {} : { stopped }) };
  }
  return {
    success: true,
    value: { draft: checked, artifact: artifact.value },
    ...(stopped === undefined ? {} : { stopped }),
  };
}
