import type { QueryResultRow } from 'pg';
import type { Id, ResearchPlan } from '../../research/runs/index';
import { STORE_LIMITS } from '../../service/validation/limits';
import type {
  CardRanking,
  CardRankingOptions,
  ClaimEvidenceLink,
  ClaimJudgment,
  ClaimKind,
  ClaimStatus,
  ContradictionGroup,
  CoverageEntry,
  EvidenceLedger,
  EvidencePassage,
  FindingCard,
  Relation,
  ResearchClaim,
  ResearchDossier,
  SourceCapture,
  SourceSnapshot,
  SourceTier,
  UnresolvedItem,
  Verdict,
} from '../../research/evidence/index';
import { sameContent } from '../../research/evidence/internal';
import { hasUnstorableText, normalizeClaimText } from '../../research/evidence/text';
import type { RecordedCandidate } from '../../research/evidence/types';
import { PersistenceError } from '../errors';
import { candidateKeyOf } from '../evidence-keys';
import { insertForRun, OWNED, OWNED_RUN, sha256Hex } from './internal';
import type { PostgresStore } from './store';

/**
 * The largest number of bytes of the captured content of one source that the store accepts. The service reads the same
 * limit and applies it before the store receives a batch. The store keeps its own check, and the schema of the table
 * `source_contents` keeps the constraint `source_contents_size`.
 */
export const SOURCE_CONTENT_MAX_BYTES = STORE_LIMITS.sourceContentBytes;

const CAPTURES_PER_STATEMENT = 20;
const RUNS_PER_STATEMENT = 500;

interface StateRow extends QueryResultRow {
  question: string;
  reference_time: string;
  ranking: CardRankingOptions;
  plan: ResearchPlan | null;
  pending: boolean;
  contradiction_groups: readonly ContradictionGroup[];
  coverage: readonly CoverageEntry[];
  unresolved: readonly UnresolvedItem[];
  rankings: readonly CardRanking[];
  card_versions: Readonly<Record<string, number>>;
  verdicts: readonly Verdict[];
  dossier: ResearchDossier | null;
}

interface SourceRow extends QueryResultRow {
  id: string;
  url: string;
  canonical_url: string;
  title: string;
  retrieved_at: string;
  published_at: string | null;
  provider: SourceSnapshot['provider'];
  capture_type: SourceSnapshot['captureType'];
  content_hash: string;
  content_ref: string;
  independence_group: string | null;
}

interface PassageRow extends QueryResultRow {
  id: string;
  source_id: string;
  text: string;
  page_number: string | null;
  start_offset: string | null;
  end_offset: string | null;
}

interface CandidateRow extends QueryResultRow {
  id: string;
  batch_id: string;
  branch_id: string;
  text: string;
  kind: ClaimKind;
  required_question_ids: string[];
  qualifiers: string[] | null;
  as_of: string | null;
}

interface CandidateLinkRow extends QueryResultRow {
  candidate_id: string;
  passage_id: string;
  relation: Relation;
  source_tier: SourceTier | null;
  judgment: ClaimJudgment | null;
}

interface ClaimRow extends QueryResultRow {
  id: string;
  version: number;
  text: string;
  kind: ClaimKind;
  status: ClaimStatus;
  required_question_ids: string[];
  branch_ids: string[];
  evidence_ids: string[];
  qualifiers: string[] | null;
  as_of: string | null;
  independent_corroboration: number | null;
  contradiction_group_ids: string[] | null;
}

interface ClaimLinkRow extends QueryResultRow {
  claim_id: string;
  passage_id: string;
  relation: Relation;
  source_tier: SourceTier | null;
  judgment: ClaimJudgment | null;
  candidate_ids: string[] | null;
}

interface CardRow extends QueryResultRow {
  id: string;
  card: FindingCard;
}

/** The identifiers that the store has, in the order in which the ledger accepted them. */
interface StoredPositions {
  readonly batches: readonly string[];
  readonly sources: readonly string[];
  readonly passages: readonly string[];
  readonly candidates: readonly string[];
  /** The frozen dossier, or `null` when the ledger of the run is not frozen. */
  readonly dossier: ResearchDossier | null;
}

const STATE_COLUMNS = `question, reference_time, ranking, plan, pending, contradiction_groups, coverage, unresolved, rankings, card_versions, verdicts`;

function snapshotOf(row: SourceRow, runId: string): SourceSnapshot {
  return {
    id: row.id,
    runId,
    url: row.url,
    canonicalUrl: row.canonical_url,
    title: row.title,
    retrievedAt: row.retrieved_at,
    ...(row.published_at === null ? {} : { publishedAt: row.published_at }),
    provider: row.provider,
    captureType: row.capture_type,
    contentHash: row.content_hash,
    contentRef: row.content_ref,
    ...(row.independence_group === null ? {} : { independenceGroup: row.independence_group }),
  };
}

function passageOf(row: PassageRow): EvidencePassage {
  return {
    id: row.id,
    sourceId: row.source_id,
    text: row.text,
    ...(row.page_number === null ? {} : { pageNumber: Number(row.page_number) }),
    ...(row.start_offset === null ? {} : { startOffset: Number(row.start_offset), endOffset: Number(row.end_offset) }),
  };
}

function claimOf(row: ClaimRow, runId: string): ResearchClaim {
  return {
    id: row.id,
    runId,
    version: row.version,
    text: row.text,
    kind: row.kind,
    status: row.status,
    requiredQuestionIds: row.required_question_ids,
    branchIds: row.branch_ids,
    evidenceIds: row.evidence_ids,
    ...(row.qualifiers === null ? {} : { qualifiers: row.qualifiers }),
    ...(row.as_of === null ? {} : { asOf: row.as_of }),
    ...(row.independent_corroboration === null ? {} : { independentCorroboration: row.independent_corroboration }),
    // The column accepts null. A row without a list is a claim in no group.
    contradictionGroupIds: row.contradiction_group_ids ?? [],
  };
}

function linkOf(row: ClaimLinkRow): ClaimEvidenceLink {
  return {
    claimId: row.claim_id,
    passageId: row.passage_id,
    relation: row.relation,
    ...(row.source_tier === null ? {} : { sourceTier: row.source_tier }),
    ...(row.judgment === null ? {} : { judgment: row.judgment }),
    ...(row.candidate_ids === null ? {} : { candidateIds: row.candidate_ids }),
  };
}

/** `true` when the store has each identifier of `stored` at the same position as `ids`. */
function checkPrefix(stored: readonly string[], ids: readonly string[], record: string, runId: string): void {
  const same = stored.length <= ids.length && stored.every((id, index) => ids[index] === id);
  if (!same) {
    throw new PersistenceError(
      'conflict',
      `The ${record} records of run "${runId}" changed after this ledger was read. Read the ledger and write it in one transaction.`,
    );
  }
}

/** The sources, the passages, the candidate claims, the claims, the links and the cards, each in the order of its position. */
async function readRecords(tx: PostgresStore, runId: string) {
  const rows = async <R extends QueryResultRow>(sql: string): Promise<R[]> => (await tx.query<R>(sql, [tx.owner, runId])).rows;
  const batches = await rows<{ id: string }>(
    `select id from evidence_batches where run_id = $2 and ${OWNED} order by position`,
  );
  const sources = await rows<SourceRow>(
    `select id, url, canonical_url, title, retrieved_at, published_at, provider, capture_type, content_hash, content_ref,
       independence_group
     from source_snapshots where run_id = $2 and ${OWNED} order by position`,
  );
  const passages = await rows<PassageRow>(
    `select id, source_id, text, page_number, start_offset, end_offset
     from evidence_passages where run_id = $2 and ${OWNED} order by position`,
  );
  const candidates = await rows<CandidateRow>(
    `select id, batch_id, branch_id, text, kind, required_question_ids, qualifiers, as_of
     from evidence_candidates where run_id = $2 and ${OWNED} order by position`,
  );
  const candidateLinks = await rows<CandidateLinkRow>(
    `select candidate_id, passage_id, relation, source_tier, judgment
     from candidate_evidence_links where run_id = $2 and ${OWNED} order by candidate_id, position`,
  );
  const claims = await rows<ClaimRow>(
    `select id, version, text, kind, status, required_question_ids, branch_ids, evidence_ids, qualifiers, as_of,
       independent_corroboration, contradiction_group_ids
     from research_claims where run_id = $2 and ${OWNED} order by position`,
  );
  const claimLinks = await rows<ClaimLinkRow>(
    `select l.claim_id, l.passage_id, l.relation, l.source_tier, l.judgment, l.candidate_ids
     from claim_evidence_links l
     join research_claims c on c.run_id = l.run_id and c.id = l.claim_id
     where l.run_id = $2 and ($1::text is null or l.owner_id = $1::text)
     order by c.position, l.position`,
  );
  const cards = await rows<CardRow>(`select id, card from finding_cards where run_id = $2 and ${OWNED} order by position`);
  return { batches, sources, passages, candidates, candidateLinks, claims, claimLinks, cards };
}

async function storedPositions(tx: PostgresStore, runId: string): Promise<StoredPositions> {
  const ids = async (table: string): Promise<string[]> => {
    const result = await tx.query<{ id: string }>(`select id from ${table} where run_id = $2 and ${OWNED} order by position`, [
      tx.owner,
      runId,
    ]);
    return result.rows.map((row) => row.id);
  };
  const batches = await ids('evidence_batches');
  const sources = await ids('source_snapshots');
  const passages = await ids('evidence_passages');
  const candidates = await ids('evidence_candidates');
  const dossier = await tx.query<{ content: ResearchDossier | null }>(
    `select content from research_artifacts where run_id = $2 and kind = 'dossier' and ${OWNED}`,
    [tx.owner, runId],
  );
  return { batches, sources, passages, candidates, dossier: dossier.rows[0]?.content ?? null };
}

/**
 * The evidence ledger of each run on PostgreSQL (spec.md §8.1, §8.2). The ledger itself is the pure module
 * `src/research/evidence`: the store reads the ledger, and it writes the ledger that a function of that module
 * returned. The store computes no claim, no rank and no identifier.
 *
 * Each identifier follows the order in which the ledger accepted the records: the store keeps the identifier with
 * the record and the order of the records. It does not build the ledger again from the batches, because a rebuild
 * that groups the batches in another way gives other identifiers to the contradiction groups.
 */
export class EvidenceRepository {
  constructor(private readonly store: PostgresStore) {}

  /**
   * Reads the ledger of a run. The result is `null` when the store has no ledger for the run.
   *
   * The read takes the write lock of the run until the end of the transaction. Read the ledger, change it with a
   * function of the domain and call `saveLedger` in one transaction: then two writers of one run run one at a time,
   * and the second writer reads the ledger after the first writer commits.
   */
  async loadLedger(runId: string): Promise<EvidenceLedger | null> {
    return this.store.transaction(async (tx) => {
      await tx.runs.lock(runId);
      const result = await tx.query<StateRow>(
        `select ${STATE_COLUMNS},
           (select a.content from research_artifacts a
            where a.run_id = l.run_id and a.kind = 'dossier' and ($1::text is null or a.owner_id = $1::text)) as dossier
         from evidence_ledgers l
         where l.run_id = $2 and ($1::text is null or l.owner_id = $1::text)`,
        [tx.owner, runId],
      );
      const state = result.rows[0];
      if (state === undefined) return null;
      const records = await readRecords(tx, runId);
      const evidenceOf = new Map<string, RecordedCandidate['evidence']>();
      for (const row of records.candidateLinks) {
        const evidence = evidenceOf.get(row.candidate_id) ?? [];
        evidence.push({
          passageId: row.passage_id,
          relation: row.relation,
          ...(row.source_tier === null ? {} : { sourceTier: row.source_tier }),
          ...(row.judgment === null ? {} : { judgment: row.judgment }),
        });
        evidenceOf.set(row.candidate_id, evidence);
      }
      return Object.freeze({
        runId,
        question: state.question,
        referenceTime: state.reference_time,
        ranking: state.ranking,
        ...(state.plan === null ? {} : { plan: state.plan }),
        batchIds: records.batches.map((row) => row.id),
        pending: state.pending,
        sources: records.sources.map((row) => snapshotOf(row, runId)),
        passages: records.passages.map(passageOf),
        verdicts: state.verdicts,
        candidates: records.candidates.map((row) => ({
          id: row.id,
          batchId: row.batch_id,
          branchId: row.branch_id,
          text: row.text,
          kind: row.kind,
          requiredQuestionIds: row.required_question_ids,
          ...(row.qualifiers === null ? {} : { qualifiers: row.qualifiers }),
          ...(row.as_of === null ? {} : { asOf: row.as_of }),
          evidence: evidenceOf.get(row.id) ?? [],
        })),
        claims: records.claims.map((row) => claimOf(row, runId)),
        links: records.claimLinks.map(linkOf),
        contradictionGroups: state.contradiction_groups,
        coverage: state.coverage,
        unresolved: state.unresolved,
        cards: records.cards.map((row) => row.card),
        rankings: state.rankings,
        cardVersions: state.card_versions,
        ...(state.dossier === null ? {} : { dossier: state.dossier }),
      });
    });
  }

  /**
   * Writes the ledger that a function of the domain returned. The statement and the events of the same change commit
   * in one transaction when the caller appends them with the transaction of this call (spec.md §8.2):
   *
   * - `appendBatch`: the store adds the batch, and each source, passage and candidate claim that is new, with the
   *   identifier and the position of the ledger. The store adds no record of a batch that it has.
   * - `consolidate` and `freezeDossier`: the store replaces the claims, the links and the cards, and it writes the
   *   frozen dossier once as an internal artifact.
   *
   * The store refuses to write when the stored records are not the first records of this ledger: another writer
   * changed the run after this copy was read. It also refuses a change after the freeze.
   */
  async saveLedger(ledger: EvidenceLedger): Promise<void> {
    const runId = ledger.runId;
    await this.store.transaction(async (tx) => {
      await tx.runs.lock(runId);
      const stored = await storedPositions(tx, runId);
      if (stored.dossier !== null) {
        // The first freeze wins. A ledger with another content cannot replace the frozen dossier or its records.
        const same =
          ledger.dossier !== undefined &&
          stored.batches.length === ledger.batchIds.length &&
          sameContent(ledger.dossier, stored.dossier);
        if (!same) {
          throw new PersistenceError(
            'conflict',
            `The dossier of run "${runId}" is frozen. The store accepts no batch, no plan and no change after the freeze.`,
          );
        }
        return;
      }
      checkPrefix(stored.batches, ledger.batchIds, 'batch', runId);
      checkPrefix(
        stored.sources,
        ledger.sources.map((source) => source.id),
        'source',
        runId,
      );
      checkPrefix(
        stored.passages,
        ledger.passages.map((passage) => passage.id),
        'passage',
        runId,
      );
      checkPrefix(
        stored.candidates,
        ledger.candidates.map((candidate) => candidate.id),
        'candidate claim',
        runId,
      );

      // 1. The batches that the ledger applied after the last write.
      await insertForRun(tx, runId, {
        table: 'evidence_batches',
        columns: ['position::integer', 'id::varchar'],
        rows: ledger.batchIds.slice(stored.batches.length).map((id, index) => [stored.batches.length + index + 1, id]),
      });

      // 2. The source snapshots. A source is unique by its identifier, and by its canonical URL with its content hash.
      const sources = ledger.sources.slice(stored.sources.length);
      await insertForRun(tx, runId, {
        table: 'source_snapshots',
        columns: [
          'position::integer',
          'id::varchar',
          'url::varchar',
          'canonical_url::varchar',
          'canonical_url_hash::text',
          'title::varchar',
          'retrieved_at::text',
          'published_at::text',
          'provider::varchar',
          'capture_type::varchar',
          'content_hash::varchar',
          'content_ref::varchar',
          'independence_group::varchar',
        ],
        rows: sources.map((source, index) => [
          stored.sources.length + index + 1,
          source.id,
          source.url,
          source.canonicalUrl,
          sha256Hex(source.canonicalUrl),
          source.title,
          source.retrievedAt,
          source.publishedAt ?? null,
          source.provider,
          source.captureType,
          source.contentHash,
          source.contentRef,
          source.independenceGroup ?? null,
        ]),
      });

      // 3. The passages. A passage is unique by its source, its page and its normalized text.
      const passages = ledger.passages.slice(stored.passages.length);
      await insertForRun(tx, runId, {
        table: 'evidence_passages',
        columns: [
          'position::integer',
          'id::varchar',
          'source_id::varchar',
          'text::varchar',
          'normalized_text::text',
          'text_hash::text',
          'page_number::bigint',
          'start_offset::bigint',
          'end_offset::bigint',
        ],
        rows: passages.map((passage, index) => {
          const normalized = normalizeClaimText(passage.text);
          return [
            stored.passages.length + index + 1,
            passage.id,
            passage.sourceId,
            passage.text,
            normalized,
            sha256Hex(normalized),
            passage.pageNumber ?? null,
            passage.startOffset ?? null,
            passage.endOffset ?? null,
          ];
        }),
      });

      // 4. The raw candidate claims with their evidence. A candidate claim is unique by its branch and the key of its content.
      const candidates = ledger.candidates.slice(stored.candidates.length);
      await insertForRun(tx, runId, {
        table: 'evidence_candidates',
        columns: [
          'position::integer',
          'id::varchar',
          'batch_id::varchar',
          'branch_id::varchar',
          'text::varchar',
          'kind::varchar',
          'required_question_ids::jsonb',
          'qualifiers::jsonb',
          'as_of::varchar',
          'content_key::text',
          'key_hash::text',
        ],
        rows: candidates.map((candidate, index) => {
          const key = JSON.stringify(candidateKeyOf(candidate));
          return [
            stored.candidates.length + index + 1,
            candidate.id,
            candidate.batchId,
            candidate.branchId,
            candidate.text,
            candidate.kind,
            JSON.stringify(candidate.requiredQuestionIds),
            candidate.qualifiers === undefined ? null : JSON.stringify(candidate.qualifiers),
            candidate.asOf ?? null,
            key,
            sha256Hex(key),
          ];
        }),
      });
      await insertForRun(tx, runId, {
        table: 'candidate_evidence_links',
        columns: [
          'candidate_id::varchar',
          'passage_id::varchar',
          'relation::varchar',
          'position::integer',
          'source_tier::varchar',
          'judgment::jsonb',
        ],
        rows: candidates.flatMap((candidate) =>
          candidate.evidence.map((item, index) => [
            candidate.id,
            item.passageId,
            item.relation,
            index + 1,
            item.sourceTier ?? null,
            item.judgment === undefined ? null : JSON.stringify(item.judgment),
          ]),
        ),
      });

      // 5. The result of the last consolidation, when the ledger has no batch and no plan to consolidate.
      if (!ledger.pending) {
        for (const table of ['claim_evidence_links', 'finding_cards', 'research_claims']) {
          await tx.query(`delete from ${table} where run_id = $2 and ${OWNED}`, [tx.owner, runId]);
        }
        await insertForRun(tx, runId, {
          table: 'research_claims',
          columns: [
            'position::integer',
            'id::varchar',
            'version::integer',
            'text::varchar',
            'normalized_text::text',
            'text_hash::text',
            'kind::varchar',
            'status::varchar',
            'required_question_ids::jsonb',
            'branch_ids::jsonb',
            'evidence_ids::jsonb',
            'qualifiers::jsonb',
            'as_of::varchar',
            'independent_corroboration::integer',
            'contradiction_group_ids::jsonb',
          ],
          rows: ledger.claims.map((claim, index) => {
            const normalized = normalizeClaimText(claim.text);
            return [
              index + 1,
              claim.id,
              claim.version,
              claim.text,
              normalized,
              sha256Hex(normalized),
              claim.kind,
              claim.status,
              JSON.stringify(claim.requiredQuestionIds),
              JSON.stringify(claim.branchIds),
              JSON.stringify(claim.evidenceIds),
              claim.qualifiers === undefined ? null : JSON.stringify(claim.qualifiers),
              claim.asOf ?? null,
              claim.independentCorroboration ?? null,
              JSON.stringify(claim.contradictionGroupIds),
            ];
          }),
        });
        await insertForRun(tx, runId, {
          table: 'claim_evidence_links',
          columns: [
            'position::integer',
            'claim_id::varchar',
            'passage_id::varchar',
            'relation::varchar',
            'source_tier::varchar',
            'judgment::jsonb',
            'candidate_ids::jsonb',
          ],
          rows: ledger.links.map((link, index) => [
            index + 1,
            link.claimId,
            link.passageId,
            link.relation,
            link.sourceTier ?? null,
            link.judgment === undefined ? null : JSON.stringify(link.judgment),
            link.candidateIds === undefined ? null : JSON.stringify(link.candidateIds),
          ]),
        });
        await insertForRun(tx, runId, {
          table: 'finding_cards',
          columns: ['position::integer', 'id::varchar', 'card::jsonb'],
          rows: ledger.cards.map((card, index) => [index + 1, card.id, JSON.stringify(card)]),
        });
      }

      // 6. The state that has no table of its own.
      await tx.query(
        `insert into evidence_ledgers (run_id, owner_id, question, reference_time, ranking, plan, pending,
           contradiction_groups, coverage, unresolved, rankings, card_versions, verdicts, updated_at)
         select r.id, r.owner_id, $3, $4, $5::jsonb, $6::jsonb, $7::boolean, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb,
           $12::jsonb, $13::jsonb, clock_timestamp()
         from research_runs r
         where r.id = $2 and ${OWNED_RUN}
         on conflict (run_id) do update set
           question = excluded.question,
           reference_time = excluded.reference_time,
           ranking = excluded.ranking,
           plan = excluded.plan,
           pending = excluded.pending,
           contradiction_groups = excluded.contradiction_groups,
           coverage = excluded.coverage,
           unresolved = excluded.unresolved,
           rankings = excluded.rankings,
           card_versions = excluded.card_versions,
           verdicts = excluded.verdicts,
           updated_at = clock_timestamp()`,
        [
          tx.owner,
          runId,
          ledger.question,
          ledger.referenceTime,
          JSON.stringify(ledger.ranking),
          ledger.plan === undefined ? null : JSON.stringify(ledger.plan),
          ledger.pending,
          JSON.stringify(ledger.contradictionGroups),
          JSON.stringify(ledger.coverage),
          JSON.stringify(ledger.unresolved),
          JSON.stringify(ledger.rankings),
          JSON.stringify(ledger.cardVersions),
          JSON.stringify(ledger.verdicts),
        ],
      );

      // 7. The frozen dossier, once. The partial unique index on (run_id) where kind = 'dossier' keeps it unique.
      if (ledger.dossier !== undefined) {
        await tx.query(
          `insert into research_artifacts (run_id, owner_id, kind, version, id, content, created_at)
           select r.id, r.owner_id, 'dossier', $3::integer, $4::varchar, $5::jsonb, clock_timestamp()
           from research_runs r
           where r.id = $2 and ${OWNED_RUN}
           on conflict (run_id, kind, version) do nothing`,
          [tx.owner, runId, ledger.dossier.version, `dossier-${ledger.dossier.version}`, JSON.stringify(ledger.dossier)],
        );
      }
    });
  }

  /**
   * Stores the captured content of sources. A source keeps the content of its first capture, because the content hash
   * is a part of the key of a source. The store accepts a capture only for a source that it has: call this method
   * after `saveLedger` of the batch, in the same transaction.
   *
   * The content of one capture has a limit in bytes (`SOURCE_CONTENT_MAX_BYTES`). The store checks the limit before it
   * writes, and the database refuses a larger content too. The store also refuses a content with U+0000 or a lone
   * surrogate before it writes. The database refuses U+0000 itself, but it would write U+FFFD in the place of a lone
   * surrogate.
   *
   * Returns the number of captures that the store added.
   */
  async saveCaptures(runId: string, captures: readonly SourceCapture[]): Promise<number> {
    for (const { snapshot, content } of captures) {
      if (snapshot.runId !== runId) {
        throw new PersistenceError('invalid', `The source "${snapshot.id}" belongs to the run "${snapshot.runId}", not to the run "${runId}".`);
      }
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > SOURCE_CONTENT_MAX_BYTES) {
        throw new PersistenceError(
          'too_large',
          `The captured content of the source "${snapshot.id}" has ${bytes} bytes. The store accepts at most ${SOURCE_CONTENT_MAX_BYTES}.`,
        );
      }
      if (hasUnstorableText(content)) {
        throw new PersistenceError(
          'invalid',
          `The captured content of the source "${snapshot.id}" has U+0000 or a lone surrogate. The store cannot keep it as it is.`,
        );
      }
    }
    let added = 0;
    await this.store.transaction(async (tx) => {
      await tx.runs.lock(runId);
      for (let start = 0; start < captures.length; start += CAPTURES_PER_STATEMENT) {
        const chunk = captures.slice(start, start + CAPTURES_PER_STATEMENT);
        const values = chunk.map((_, index) => `($${3 + 2 * index}::varchar, $${4 + 2 * index}::text)`).join(', ');
        const result = await tx.query(
          `insert into source_contents (run_id, owner_id, source_id, content)
           select r.id, r.owner_id, s.id, v.content
           from (values ${values}) as v(source_id, content)
           join source_snapshots s on s.run_id = $2 and s.id = v.source_id
           join research_runs r on r.id = s.run_id
           where ${OWNED_RUN}
           on conflict (run_id, source_id) do nothing`,
          [tx.owner, runId, ...chunk.flatMap(({ snapshot, content }) => [snapshot.id, content])],
        );
        added += result.rowCount ?? 0;
      }
    });
    return added;
  }

  /**
   * The finding cards of the last consolidation of each run, by run, in the order of their rank. A run without cards
   * has no entry. Read the run rows before this: each run then has a watermark that is not above its cards here.
   */
  async cardsOf(runIds: readonly Id[]): Promise<Map<Id, FindingCard[]>> {
    const cards = new Map<Id, FindingCard[]>();
    for (let start = 0; start < runIds.length; start += RUNS_PER_STATEMENT) {
      const result = await this.store.query<CardRow & { run_id: Id }>(
        `select run_id, card from finding_cards
         where run_id = any($2::varchar[]) and ${OWNED}
         order by run_id, position`,
        [this.store.owner, runIds.slice(start, start + RUNS_PER_STATEMENT)],
      );
      for (const row of result.rows) {
        const list = cards.get(row.run_id);
        if (list === undefined) cards.set(row.run_id, [row.card]);
        else list.push(row.card);
      }
    }
    return cards;
  }

  /** The source snapshots of a run, in the order in which the ledger accepted them. It is the order of `S1`, `S2` and so on. */
  async listSources(runId: string): Promise<SourceSnapshot[]> {
    const result = await this.store.query<SourceRow>(
      `select id, url, canonical_url, title, retrieved_at, published_at, provider, capture_type, content_hash, content_ref,
         independence_group
       from source_snapshots where run_id = $2 and ${OWNED} order by position`,
      [this.store.owner, runId],
    );
    return result.rows.map((row) => snapshotOf(row, runId));
  }

  /** The captured content of one source of a run, or `null` when the store has no content for it. */
  async findContent(runId: string, sourceId: string): Promise<string | null> {
    const result = await this.store.query<{ content: string }>(
      `select content from source_contents where run_id = $2 and source_id = $3 and ${OWNED}`,
      [this.store.owner, runId, sourceId],
    );
    return result.rows[0]?.content ?? null;
  }

  /** Deletes stored source capture contents written before `cutoff`. */
  async deleteExpiredCaptures(cutoff: string): Promise<number> {
    const result = await this.store.query(
      `delete from source_contents where ${OWNED} and stored_at < $2::timestamptz`,
      [this.store.owner, cutoff],
    );
    return result.rowCount ?? 0;
  }
}
