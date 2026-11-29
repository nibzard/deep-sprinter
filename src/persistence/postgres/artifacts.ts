import type { QueryResultRow } from 'pg';
import type { ReportArtifact, ReportDraft, VerificationStatus } from '../../research/reports/index';
import type { Id } from '../../research/runs/index';
import { PersistenceError } from '../errors';
import { notFound, OWNED, OWNED_RUN } from './internal';
import type { PostgresStore } from './store';

interface ArtifactRow extends QueryResultRow {
  id: string;
  version: number;
  markdown: string | null;
  verification_status: VerificationStatus | null;
  revised: boolean | null;
  content: Record<string, unknown> | null;
  created_at: Date;
}

const COLUMNS = 'id, version, markdown, verification_status, revised, content, created_at';

function artifactOf(row: ArtifactRow, runId: Id): ReportArtifact {
  return {
    id: row.id,
    runId,
    version: row.version,
    markdown: row.markdown ?? '',
    verificationStatus: row.verification_status ?? 'partial',
    revised: row.revised ?? false,
    createdAt: row.created_at.toISOString(),
  };
}

/** The reports and the drafts of each run (spec.md §2.3). The frozen dossier has the table `research_artifacts` too. */
export class ArtifactsRepository {
  constructor(private readonly store: PostgresStore) {}

  /**
   * Stores one version of the report. A version does not change: when the store has the version, it keeps that report.
   * The result is the report that the store has.
   */
  async saveReport(artifact: ReportArtifact): Promise<ReportArtifact> {
    return this.store.transaction(async (tx) => {
      await tx.query(
        `insert into research_artifacts (run_id, owner_id, kind, version, id, markdown, verification_status, revised, created_at)
         select r.id, r.owner_id, 'report', $3::integer, $4::varchar, $5::varchar, $6::varchar, $7::boolean,
           $8::timestamptz
         from research_runs r
         where r.id = $2 and ${OWNED_RUN}
         on conflict (run_id, kind, version) do nothing`,
        [
          tx.owner,
          artifact.runId,
          artifact.version,
          artifact.id,
          artifact.markdown,
          artifact.verificationStatus,
          artifact.revised,
          new Date(artifact.createdAt),
        ],
      );
      const stored = await tx.query<ArtifactRow>(
        `select ${COLUMNS} from research_artifacts where run_id = $2 and kind = 'report' and version = $3 and ${OWNED}`,
        [tx.owner, artifact.runId, artifact.version],
      );
      const row = stored.rows[0];
      if (row === undefined) throw notFound(artifact.runId);
      return artifactOf(row, artifact.runId);
    });
  }

  /** The report of the run that has the highest version, or `null` when the run has no report. */
  async findLatestReport(runId: Id): Promise<ReportArtifact | null> {
    const result = await this.store.query<ArtifactRow>(
      `select ${COLUMNS} from research_artifacts where run_id = $2 and kind = 'report' and ${OWNED} order by version desc limit 1`,
      [this.store.owner, runId],
    );
    const row = result.rows[0];
    return row === undefined ? null : artifactOf(row, runId);
  }

  /** Stores one draft of the report. A new text of the same version replaces the stored text. */
  async saveDraft(draft: ReportDraft): Promise<ReportDraft> {
    const content = {
      origin: draft.origin,
      completion: draft.completion,
      ...(draft.verification === undefined ? {} : { verification: draft.verification }),
    };
    return this.store.transaction(async (tx) => {
      const result = await tx.query<ArtifactRow>(
        `insert into research_artifacts (run_id, owner_id, kind, version, id, markdown, content, created_at)
         select r.id, r.owner_id, 'report_draft', $3::integer, $4::varchar, $5::varchar, $6::jsonb, clock_timestamp()
         from research_runs r
         where r.id = $2 and ${OWNED_RUN}
         on conflict (run_id, kind, version) do update set
           markdown = excluded.markdown, content = excluded.content, created_at = excluded.created_at
         returning ${COLUMNS}`,
        [tx.owner, draft.runId, draft.version, `draft-${draft.version}`, draft.text, JSON.stringify(content)],
      );
      const row = result.rows[0];
      if (row === undefined) throw notFound(draft.runId);
      return draftOf(row, draft.runId);
    });
  }

  /** The draft of the run that has the highest version, or `null` when the run has no draft. */
  async findLatestDraft(runId: Id): Promise<ReportDraft | null> {
    const result = await this.store.query<ArtifactRow>(
      `select ${COLUMNS} from research_artifacts where run_id = $2 and kind = 'report_draft' and ${OWNED}
       order by version desc limit 1`,
      [this.store.owner, runId],
    );
    const row = result.rows[0];
    return row === undefined ? null : draftOf(row, runId);
  }
}

function draftOf(row: ArtifactRow, runId: Id): ReportDraft {
  const content = row.content;
  if (content === null || typeof content.origin !== 'string' || typeof content.completion !== 'string') {
    throw new PersistenceError('invalid', `The draft ${row.id} of run "${runId}" has no origin and no completion.`);
  }
  return {
    runId,
    version: row.version,
    origin: content.origin as ReportDraft['origin'],
    completion: content.completion as ReportDraft['completion'],
    text: row.markdown ?? '',
    ...(content.verification === undefined ? {} : { verification: content.verification as ReportDraft['verification'] }),
  };
}
