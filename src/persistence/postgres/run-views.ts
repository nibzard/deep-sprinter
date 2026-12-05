import type { QueryResultRow } from 'pg';
import type { CoverageEntry, FindingCard } from '../../research/evidence/index';
import type { Id } from '../../research/runs/index';
import type { RunCursor, RunEventPayload, RunHead, RunPhase, RunView } from '../../service/index';
import { coverageOf, EMPTY_STATS, startsOf, timingsOf } from '../../service/snapshot';
import { runUsageOf } from '../run-usage';
import { notFound, OWNED_RUN } from './internal';
import { summarizeAttemptRows, type AttemptRow } from './provider-attempts';
import { RUN_COLUMNS_OF_R, type RunPageOptions, type RunRow, storedOf, type StoredRun } from './runs';
import type { PostgresStore } from './store';

/** The members of the view of a run that are not in the row of the run. */
interface Details extends QueryResultRow {
  now: Date;
  phase: RunPhase | null;
  stats: Extract<RunEventPayload, { type: 'run.stats' }> | null;
  coverage: CoverageEntry[] | null;
  required_questions: number | null;
  sources: number;
  attempts: AttemptRow[];
  cards: FindingCard[];
}

/** A row of a run with the details of its view. */
type ViewRow = RunRow & Details;

/**
 * The details of the view of a run, as columns of a statement that selects the row of the run with the alias `r`:
 * the last phase and the last stats at or below the watermark of the run, its coverage, the count of its sources,
 * its provider attempts and its cards. An event above the watermark is in none of them.
 * `now` is the time of the statement on the clock of the process that made the run: the store measures the time of a
 * run on its own clock. The epochs keep that time exact in a zone of the session that changes its hour.
 */
const VIEW_COLUMNS = `to_timestamp(extract(epoch from r.created_at) + extract(epoch from statement_timestamp()) - extract(epoch from r.received_at)) as now,
  (select payload ->> 'phase' from research_run_events
   where run_id = r.id and event_type = 'run.phase' and seq <= r.event_seq order by seq desc limit 1) as phase,
  (select payload from research_run_events
   where run_id = r.id and event_type = 'run.stats' and seq <= r.event_seq order by seq desc limit 1) as stats,
  l.coverage, jsonb_array_length(l.plan -> 'requiredQuestions') as required_questions,
  (select count(distinct canonical_url)::int from source_snapshots where run_id = r.id) as sources,
  array(select to_jsonb(a) from provider_attempts a where a.run_id = r.id order by a.start_seq) as attempts,
  array(select card from finding_cards where run_id = r.id order by position) as cards`;

/** The ledger of the run gives the coverage of the view to `VIEW_COLUMNS`. */
const VIEW_JOIN = 'left join evidence_ledgers l on l.run_id = r.id';

const ONE_RUN = `from research_runs r ${VIEW_JOIN} where r.id = $2 and ${OWNED_RUN}`;

/** The run of a stored record and the time at which its synthesis started, without the details of a view. */
export function headOf(stored: StoredRun): RunHead {
  const { run, updatedAt, stageStarts } = stored;
  const { synthesizing } = startsOf(stageStarts, run.status, Date.parse(updatedAt));
  return { run, ...(synthesizing === undefined ? {} : { synthesisStartedAt: synthesizing }) };
}

function viewOf(stored: StoredRun, details: Details): RunView {
  const { run, createdAt, updatedAt, eventWatermark, stageStarts } = stored;
  const { phase, stats } = details;
  const stages = startsOf(stageStarts, run.status, Date.parse(updatedAt));
  return {
    run,
    createdAt,
    updatedAt,
    eventWatermark,
    ...(phase === null ? {} : { phase }),
    stats: stats === null ? EMPTY_STATS : { activeBranches: stats.activeBranches, sourcesExamined: stats.sourcesExamined, findings: stats.findings },
    timings: timingsOf(stages, run.status, Date.parse(createdAt), Date.parse(updatedAt), details.now.getTime()),
    coverage: coverageOf(details.coverage ?? [], details.required_questions ?? 0),
    usage: { ...runUsageOf(summarizeAttemptRows(details.attempts)), sources: details.sources },
    cards: details.cards,
  };
}

/** The row of a run with the details of its view, or `undefined` when the store has no run that the caller may read. */
async function rowOf(store: PostgresStore, runId: Id): Promise<ViewRow | undefined> {
  const result = await store.query<ViewRow>(`select ${RUN_COLUMNS_OF_R}, ${VIEW_COLUMNS} ${ONE_RUN}`, [store.owner, runId]);
  return result.rows[0];
}

/**
 * The view of a run, or `null` when the store has no run that the caller may read. One statement reads the row and
 * the details, so they are of one state of the database: the phase and the stats are the last of their events at or
 * below the watermark of the view, and each card of the view is at or below it (spec.md §8.2).
 */
export async function findRunView(store: PostgresStore, runId: Id): Promise<RunView | null> {
  const row = await rowOf(store, runId);
  return row === undefined ? null : viewOf(storedOf(row), row);
}

/**
 * The view of a run as `findRunView` gives it. The write lock of the row of the run lasts until the end of the
 * transaction of the caller. The lock is one statement before the read of the details: a statement of `READ COMMITTED`
 * reads the state at its start, so a read that waits for the lock inside its statement misses what the holder commits.
 * It refuses with `not_found` when the store has no run that the caller may read.
 */
export async function lockRunView(store: PostgresStore, runId: Id): Promise<RunView> {
  await store.runs.lock(runId);
  const view = await findRunView(store, runId);
  if (view === null) throw notFound(runId);
  return view;
}

/** A page of views. One statement reads the rows of the page and the details of each of its runs. */
export async function listRunViews(
  store: PostgresStore,
  options: RunPageOptions,
): Promise<{ runs: RunView[]; nextBefore: RunCursor | null }> {
  const page = await store.runs.pageRows<ViewRow>(options, `${RUN_COLUMNS_OF_R}, ${VIEW_COLUMNS}`, VIEW_JOIN);
  return { runs: page.rows.map((row) => viewOf(storedOf(row), row)), nextBefore: page.nextBefore };
}

/**
 * The views of the states of one run that `runs` names, in that order. The states differ in the row of the run only:
 * a change of the status, of the stop reason or of the request to finalize the run. One statement reads the details
 * of the run as they are after the change, and each view has them. The caller made the change in the transaction that
 * holds the lock of the run, so no writer changed the details between the two states.
 */
export async function runViewsOf(store: PostgresStore, runs: readonly StoredRun[]): Promise<RunView[]> {
  const current = runs.at(-1);
  if (current === undefined) return [];
  const result = await store.query<Details>(`select ${VIEW_COLUMNS} ${ONE_RUN}`, [store.owner, current.run.id]);
  const details = result.rows[0];
  if (details === undefined) throw notFound(current.run.id);
  return runs.map((stored) => viewOf(stored, details));
}
