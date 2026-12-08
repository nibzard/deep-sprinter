import { attemptsOfRun } from '../persistence/index';
import { openDatabase, OperatorRefusal } from './retention';
import { IdSchema } from '../service/validation/primitives';
import { usageTotalsOf, type ProviderAttempt } from '../providers/attempt-ledger';
import { microUsdToUsd } from '../providers/usage';

const RECENT_RUNS = 20;

/** The calls of one operation, or of one run, and their charge in USD. */
export interface CostSummary {
  /** The calls of the ledger, with the calls that have no outcome. */
  attempts: number;
  succeeded: number;
  failed: number;
  /** The calls that have no outcome. */
  pending: number;
  /** The charges that the providers stated and the charges that an adapter estimated, because a provider stated none. */
  knownUsd: number;
  /**
   * The reservations of the calls that reached a provider and stated no charge, for example a call that timed out.
   * The budget of the run counts them as spend.
   */
  uncertainUsd: number;
  /** The reservations of the calls that have no outcome. They are not charges. */
  pendingReservationUsd: number;
}

/** The passages and the claims of the branch tasks of a run, from the start to the claims that the ledger accepted. */
export interface EvidenceSummary {
  /** The branch tasks that state what became of their evidence. A task that ended before its extraction states none. */
  tasks: number;
  /** The passages of the tasks: one for each source that a task found. */
  passages: number;
  /** The passages that no model can read, because the ledger or the store refuses the capture of their source. */
  unreadable: number;
  /** The passages that a model can read above the limit of passages of one extraction. No model read them. */
  aboveLimit: number;
  /** The passages that the extractions read. */
  read: number;
  /** The claims that the extractions stated. */
  stated: number;
  /** The claims that the task kept: the quote is in the passage that they cite, and their time is in the window of the research. */
  kept: number;
  /** The claims that the ledger accepted as candidates. */
  candidates: number;
}

/** The totals of a run that come before its records: a reader sees them without a sum of the calls and of the tasks. */
export interface RunSummary {
  cost: CostSummary & { byOperation: Readonly<Record<string, CostSummary>> };
  evidence: EvidenceSummary;
}

function costOf(attempts: readonly ProviderAttempt[]): CostSummary {
  const totals = usageTotalsOf(attempts);
  return {
    attempts: totals.attempts,
    succeeded: totals.succeeded,
    failed: totals.failed,
    pending: totals.pending,
    knownUsd: microUsdToUsd(totals.reportedCostMicroUsd + totals.estimatedCostMicroUsd),
    uncertainUsd: microUsdToUsd(totals.uncertainCostMicroUsd),
    pendingReservationUsd: microUsdToUsd(totals.pendingReservationMicroUsd),
  };
}

/**
 * The cost of the calls of a run, as a whole and for each operation. The sums are those of the attempt ledger, so the
 * API and this summary state the same charge for a run.
 */
export function costSummaryOf(attempts: readonly ProviderAttempt[]): CostSummary & { byOperation: Readonly<Record<string, CostSummary>> } {
  const operations = [...new Set(attempts.map(({ operation }) => operation))];
  const byOperation = Object.fromEntries(
    operations.map((operation) => [operation, costOf(attempts.filter((attempt) => attempt.operation === operation))]),
  );
  return { ...costOf(attempts), byOperation };
}

/** A count in a record of a task. A value that is not a finite number counts as zero. */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * The sums of what the branch tasks of a run state about the evidence that their searches found (`reading` of the
 * result of a branch task). Each sum counts a value once for each task: a source that two tasks found counts twice.
 * A task of another kind, a task without a result, and a task that states no reading add nothing.
 */
export function evidenceSummaryOf(tasks: readonly { readonly task_type: string; readonly result: unknown }[]): EvidenceSummary {
  const sums = { tasks: 0, passages: 0, unreadable: 0, aboveLimit: 0, read: 0, stated: 0, kept: 0, candidates: 0 };
  for (const { task_type, result } of tasks) {
    if (task_type !== 'research.branch' || result === null || typeof result !== 'object') continue;
    const record = result as { reading?: unknown; accepted?: unknown };
    const reading = record.reading;
    if (typeof reading === 'object' && reading !== null) {
      const { passages, unreadable, read, stated, kept } = reading as Record<string, unknown>;
      sums.tasks += 1;
      sums.passages += countOf(passages);
      sums.unreadable += countOf(unreadable);
      sums.aboveLimit += countOf(passages) - countOf(unreadable) - countOf(read);
      sums.read += countOf(read);
      sums.stated += countOf(stated);
      sums.kept += countOf(kept);
    }
    const accepted = record.accepted;
    if (typeof accepted === 'object' && accepted !== null) sums.candidates += countOf((accepted as { candidates?: unknown }).candidates);
  }
  return sums;
}

/** Reads the application log in one repeatable, read-only snapshot. Payloads are local operator data. */
export async function inspectRun(connectionString: string, runId?: string, full = false): Promise<unknown> {
  const id = runId === undefined ? undefined : IdSchema.safeParse(runId);
  if (id?.success === false) throw new OperatorRefusal('The run id is not an identifier of the contract.');
  const pool = await openDatabase(connectionString);
  try {
    if (id === undefined) {
      return (await pool.query(
        `select id, topic, mode, status, stop_reason, created_at, updated_at
         from research_runs order by received_at desc, id desc limit $1`, [RECENT_RUNS],
      )).rows;
    }
    const client = await pool.connect();
    try {
      await client.query('begin isolation level repeatable read read only');
      try {
        const [run] = (await client.query(
          "select to_jsonb(r) - array['owner_id', 'idempotency_key', 'request_hash'] as data from research_runs r where id = $1", [id.data],
        )).rows;
        if (run === undefined) throw new OperatorRefusal(`Run "${id.data}" does not exist.`);
        const read = async (sql: string) => (await client.query(sql, [id.data])).rows;
        // The summary and the records of the trace come from one snapshot, so the totals are the sums of the records.
        const attempts = await attemptsOfRun(client, id.data);
        const tasks = await read('select id, task_type, task_key, attempt, state, created_at, started_at, completed_at, input, result, error from research_run_tasks where run_id = $1 order by created_at, id');
        const trace = {
          summary: { cost: costSummaryOf(attempts), evidence: evidenceSummaryOf(tasks) } satisfies RunSummary,
          run: run.data,
          decisions: await read('select generation, recorded_at, decisions from research_round_diagnostics where run_id = $1 order by generation'),
          tasks,
          providerAttempts: await read('select id, task_id, trace_id, provider, model, operation, status, started_at_ms, duration_ms, timeout_ms, usage, charge, error from provider_attempts where run_id = $1 order by start_seq'),
          events: await read(full
            ? 'select seq, created_at, event_type, payload from research_run_events where run_id = $1 order by seq'
            : "select seq, created_at, event_type, payload from research_run_events where run_id = $1 and event_type not in ('report.delta', 'finding.upserted', 'finding.removed') order by seq"),
          artifacts: await read(full
            ? 'select kind, id, version, verification_status, revised, created_at, markdown, content from research_artifacts where run_id = $1 order by version, kind'
            : 'select kind, id, version, verification_status, revised, created_at from research_artifacts where run_id = $1 order by version, kind'),
          ...(full ? {
            sources: await read("select to_jsonb(s) - 'owner_id' as data from source_snapshots s where run_id = $1 order by position"),
            captures: await read('select source_id, stored_at, content from source_contents where run_id = $1 order by source_id'),
            providerResponses: await read('select attempt_id, task_id, stored_at_ms, answer from provider_responses where run_id = $1 order by stored_at_ms, attempt_id'),
          } : {}),
        };
        await client.query('commit');
        return trace;
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
