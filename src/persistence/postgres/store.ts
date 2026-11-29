import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import type { Id } from '../../research/runs/index';
import { ArtifactsRepository } from './artifacts';
import { EvidenceRepository } from './evidence';
import { EventsRepository } from './events';
import { toPersistenceError } from './internal';
import { PostgresProviderAttemptLedger } from './provider-attempts';
import { RunRepository } from './runs';
import { TasksRepository } from './tasks';

/**
 * The store of Deep Sprinter on PostgreSQL.
 *
 * Each statement of the store checks ownership:
 * - `PostgresStore.open(pool)` makes a store of the system. It reads and writes each run. Workers and the coordinator
 *   use it, because they have no owner.
 * - `forOwner(ownerId)` makes a store that reads and writes only the runs of that owner. The API uses it. For another
 *   owner, a read returns no record and a write throws `not_found`.
 *
 * `transaction` runs its work on one connection and in one transaction. The work receives a store that is bound to
 * that transaction, and it must use that store. A transaction inside another transaction joins the outer transaction.
 */
export class PostgresStore {
  readonly runs: RunRepository;
  readonly events: EventsRepository;
  readonly evidence: EvidenceRepository;
  readonly artifacts: ArtifactsRepository;
  readonly tasks: TasksRepository;
  readonly providerAttempts: PostgresProviderAttemptLedger;

  private constructor(
    readonly pool: Pool,
    /** `null` for a store of the system. */
    readonly owner: Id | null,
    private readonly client: PoolClient | null,
  ) {
    this.runs = new RunRepository(this);
    this.events = new EventsRepository(this);
    this.evidence = new EvidenceRepository(this);
    this.artifacts = new ArtifactsRepository(this);
    this.tasks = new TasksRepository(this);
    this.providerAttempts = new PostgresProviderAttemptLedger(this);
  }

  static open(pool: Pool): PostgresStore {
    return new PostgresStore(pool, null, null);
  }

  forOwner(ownerId: Id): PostgresStore {
    return new PostgresStore(this.pool, ownerId, this.client);
  }

  async transaction<T>(work: (tx: PostgresStore) => Promise<T>): Promise<T> {
    if (this.client) return work(this);
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw toPersistenceError(error);
    }
    let broken = false;
    try {
      await client.query('begin');
      try {
        const result = await work(new PostgresStore(this.pool, this.owner, client));
        await client.query('commit');
        return result;
      } catch (error) {
        // A rollback that fails means that the connection is not usable.
        await client.query('rollback').catch(() => {
          broken = true;
        });
        throw error;
      }
    } catch (error) {
      throw toPersistenceError(error);
    } finally {
      client.release(broken);
    }
  }

  /** Runs one statement on the connection of the transaction, or on the pool. The caller supplies the owner at `$1`. */
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> {
    const result = this.client ? this.client.query(text, values) : this.pool.query(text, values);
    return result.catch((error: unknown) => {
      throw toPersistenceError(error);
    });
  }
}
