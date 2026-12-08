import { IdSchema } from '../service/validation/primitives';
import { openDatabase, OperatorRefusal } from './retention';

const RECENT_RUNS = 20;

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
        const trace = {
          run: run.data,
          decisions: await read('select generation, recorded_at, decisions from research_round_diagnostics where run_id = $1 order by generation'),
          tasks: await read('select id, task_type, task_key, attempt, state, created_at, started_at, completed_at, input, result, error from research_run_tasks where run_id = $1 order by created_at, id'),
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
