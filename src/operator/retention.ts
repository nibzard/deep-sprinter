import type { Pool } from 'pg';
import { openPool, PostgresRunStore, readMigrations } from '../persistence/index';
import { createResearchService, identityOf, type RetentionPolicy, type RetentionPurgeResult } from '../service/index';
import { IdSchema } from '../service/validation/primitives';
import { OPERATIONS_CONFIGURATION } from '../worker/settings';

/** The variables of a deployment. A variable that the deployment does not set has no value. */
export type OperatorEnvironment = Readonly<Record<string, string | undefined>>;

/** The operator command stops before it changes the database. The message names the variable or the argument. */
export class OperatorRefusal extends Error {
  readonly code = 'operator_refused';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OperatorRefusal';
  }
}

const MS_PER_DAY = 86_400_000;
const INTEGER = /^\d+$/;

function retentionDaysOf(environment: OperatorEnvironment, name: string): number | undefined {
  const value = environment[name]?.trim();
  if (!value) return undefined;
  const days = Number(value);
  if (!INTEGER.test(value) || !Number.isSafeInteger(days) || days <= 0) {
    throw new OperatorRefusal(`Invalid ${name}: ${JSON.stringify(value)} is not an integer above 0.`);
  }
  return days;
}

/**
 * The retention policy of the deployment (spec.md §11): `RESEARCH_RUN_RETENTION_DAYS` states the longest age of a run
 * that ended, and `RESEARCH_SOURCE_RETENTION_DAYS` states the longest age of a captured content. Each value is a number
 * of days. `undefined` when the deployment states no duration: nothing is deleted then.
 */
export function retentionPolicyOf(environment: OperatorEnvironment): RetentionPolicy | undefined {
  const runDays = retentionDaysOf(environment, 'RESEARCH_RUN_RETENTION_DAYS');
  const sourceDays = retentionDaysOf(environment, 'RESEARCH_SOURCE_RETENTION_DAYS');
  if (runDays === undefined && sourceDays === undefined) return undefined;
  return {
    ...(runDays === undefined ? {} : { runRetentionMs: runDays * MS_PER_DAY }),
    ...(sourceDays === undefined ? {} : { sourceSnapshotRetentionMs: sourceDays * MS_PER_DAY }),
  };
}

export interface OperatorOptions {
  /** The clock of the operator, in UTC milliseconds. The default is the clock of the system. */
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

const CONNECT_MS = 5_000;

/** Opens the database of the runs and checks that each migration is applied. The caller ends the pool. */
export async function openDatabase(connectionString: string): Promise<Pool> {
  const pool = openPool(connectionString, { max: 1, connectionTimeoutMillis: CONNECT_MS });
  try {
    let applied: string[];
    try {
      applied = (await pool.query<{ id: string }>('select id from schema_migrations')).rows.map((row) => row.id);
    } catch (error) {
      // SQLSTATE `42P01`: the database has no table of the migrations, so it has no migration.
      if ((error as { code?: unknown } | null)?.code === '42P01') applied = [];
      else {
        throw new OperatorRefusal(`The operator command cannot read the database of DATABASE_URL. ${(error as Error).message}`, { cause: error });
      }
    }
    const pending = readMigrations().filter((migration) => !applied.includes(migration.id));
    if (pending.length > 0) {
      throw new OperatorRefusal(
        `The database of DATABASE_URL lacks ${pending.length} ${pending.length === 1 ? 'migration' : 'migrations'}, and the first is ${pending[0]!.id}. Run \`bun run db:migrate\` first.`,
      );
    }
    return pool;
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

/**
 * Applies a retention policy (spec.md §11). The runs that ended before the duration of the policy go, and the database
 * removes their events, their sources, their evidence and their artifacts with them. The captured contents that the
 * duration of the policy outdates go from the runs that stay. A run that is still active stays in each case.
 *
 * The statements delete rows that exist, so two operators can run the command at the same time.
 */
export async function applyRetention(
  connectionString: string,
  policy: RetentionPolicy,
  options: OperatorOptions = {},
): Promise<RetentionPurgeResult> {
  const log = options.log ?? ((): void => undefined);
  const pool = await openDatabase(connectionString);
  try {
    const service = createResearchService({
      store: PostgresRunStore.open(pool),
      configuration: OPERATIONS_CONFIGURATION,
      identity: identityOf(options.now ?? Date.now),
    });
    const result = await service.applyRetentionPolicy(policy);
    log(
      `The retention policy deleted ${result.deletedRuns} ${result.deletedRuns === 1 ? 'run' : 'runs'} and ` +
        `${result.deletedSourceContents} captured ${result.deletedSourceContents === 1 ? 'content' : 'contents'}.`,
    );
    return result;
  } finally {
    await pool.end();
  }
}

/**
 * Deletes one run for an operator (spec.md §11): the run goes with its events, its sources, its captures, its evidence,
 * its artifacts and its tasks. The command reads the run before it deletes, so a run that does not exist is a refusal
 * that states the identifier, and the answer names the owner of the run that the command deleted.
 */
export async function deleteRun(
  connectionString: string,
  runId: string,
  options: OperatorOptions = {},
): Promise<{ readonly runId: string; readonly ownerId: string; readonly status: string }> {
  const id = IdSchema.safeParse(runId);
  if (!id.success) throw new OperatorRefusal(`The run id ${JSON.stringify(runId)} is not an identifier of the contract.`);
  const log = options.log ?? ((): void => undefined);
  const pool = await openDatabase(connectionString);
  try {
    const store = PostgresRunStore.open(pool);
    const head = await store.runs.head(id.data);
    if (head === null) throw new OperatorRefusal(`Run "${id.data}" does not exist. The command deleted nothing.`);
    await createResearchService({ store, configuration: OPERATIONS_CONFIGURATION }).deleteRunAsOperator(id.data);
    log(`The operator deleted run "${id.data}" of owner "${head.run.ownerId}" with its status "${head.run.status}", and each record that belonged to it.`);
    return { runId: id.data, ownerId: head.run.ownerId, status: head.run.status };
  } finally {
    await pool.end();
  }
}
