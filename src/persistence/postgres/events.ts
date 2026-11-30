import type { Id } from '../../research/runs/index';
import type { RunEvent, RunEventPayload } from '../../service/index';
import { parseContract } from '../../service/validation/errors';
import { RunEventPayloadSchema } from '../../service/validation/schemas';
import { notFound, OWNED, OWNED_RUN } from './internal';
import type { PostgresStore } from './store';

const DEFAULT_PAGE_SIZE = 1_000;
const MAX_PAGE_SIZE = 5_000;
const MAX_EVENTS_PER_STATEMENT = 500;

interface EventRow {
  seq: string;
  payload: RunEventPayload;
}

/**
 * The public events of each run (spec.md §8.2). The event sequence `seq` counts from 1 in each run.
 *
 * The sequence is safe against the order of the commits. The run row allocates the sequences of one `append` in one
 * statement, and the statement locks the row until the transaction commits. A second `append` waits, so it gets the
 * next sequences after the first one commits. A reader that reads `seq` above its last sequence misses no event: each
 * event with a lower sequence committed first. The sequence has no gap: a transaction that rolls back gives the run
 * row its previous sequence, and the next `append` receives the sequences that it allocated.
 */
export class EventsRepository {
  constructor(private readonly store: PostgresStore) {}

  /**
   * Appends events to a run and gives each event its sequence. The store checks each event with the public event
   * schema before it writes. The schema refuses an unknown member, so an event has no prompt and no source text.
   *
   * Call it in the transaction that writes the data of the events: then the data and the events commit together.
   */
  async append(runId: Id, payloads: readonly RunEventPayload[], options: { at?: string } = {}): Promise<RunEvent[]> {
    const events = payloads.map((payload) => parseContract(RunEventPayloadSchema, payload));
    if (events.length === 0) return [];
    return this.store.transaction(async (tx) => {
      // `event_seq` becomes the last sequence of this append. The first one is `event_seq - count + 1`.
      const allocated = await tx.query<{ first: string }>(
        `update research_runs set event_seq = event_seq + $3 where id = $2 and ${OWNED} returning event_seq - $3 + 1 as first`,
        [tx.owner, runId, events.length],
      );
      if (allocated.rowCount === 0) throw notFound(runId);
      const first = Number(allocated.rows[0].first);
      // The store reads the clock after it has the sequences, so that an event of a later sequence has no earlier time
      // than an event that waited for it.
      const at = options.at ?? new Date().toISOString();
      const stored: RunEvent[] = [];
      for (let start = 0; start < events.length; start += MAX_EVENTS_PER_STATEMENT) {
        const chunk = events.slice(start, start + MAX_EVENTS_PER_STATEMENT);
        const values = chunk.map((_, index) => `($${3 + 2 * index}::bigint, $${4 + 2 * index}::jsonb)`).join(', ');
        const result = await tx.query<EventRow>(
          `insert into research_run_events (run_id, owner_id, seq, payload, created_at)
           select r.id, r.owner_id, v.seq, v.payload, $${3 + 2 * chunk.length}::timestamptz
           from (values ${values}) as v(seq, payload)
           cross join research_runs r
           where r.id = $2 and ${OWNED_RUN}
           returning seq, payload`,
          [tx.owner, runId, ...chunk.flatMap((event, index) => [String(first + start + index), JSON.stringify(event)]), at],
        );
        stored.push(...result.rows.map((row) => ({ runId, seq: Number(row.seq), createdAt: at, ...row.payload })));
      }
      return stored.sort((left, right) => left.seq - right.seq);
    });
  }

  /** The events of a run with a sequence above `afterSeq`, in the order of the sequence. */
  async listAfter(runId: Id, afterSeq = 0, limit = DEFAULT_PAGE_SIZE): Promise<RunEvent[]> {
    const result = await this.store.query<EventRow & { created_at: Date }>(
      `select seq, payload, created_at from research_run_events
       where run_id = $2 and seq > $3 and ${OWNED}
       order by seq
       limit $4`,
      [this.store.owner, runId, afterSeq, Math.min(Math.max(1, limit), MAX_PAGE_SIZE)],
    );
    return result.rows.map((row) => ({ runId, seq: Number(row.seq), createdAt: row.created_at.toISOString(), ...row.payload }));
  }

  /** The last event of the run that has one of `types`. The column `event_type` is a value of the payload. */
  async latest(runId: Id, types: readonly RunEventPayload['type'][]): Promise<RunEvent | null> {
    const result = await this.store.query<EventRow & { created_at: Date }>(
      `select seq, payload, created_at from research_run_events
       where run_id = $2 and event_type = any($3::varchar[]) and ${OWNED}
       order by seq desc
       limit 1`,
      [this.store.owner, runId, types],
    );
    const row = result.rows[0];
    return row === undefined ? null : { runId, seq: Number(row.seq), createdAt: row.created_at.toISOString(), ...row.payload };
  }
}
