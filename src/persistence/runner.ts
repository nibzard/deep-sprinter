import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { toPersistenceError } from './postgres/internal';

/** One migration: one SQL file of the migrations directory. */
export interface Migration {
  /** The file name without `.sql`, for example `0001_initial_schema`. The migration table knows the migration by it. */
  readonly id: string;
  /** The SHA-256 of the file, as lowercase hex. A migration that the database applied must not change. */
  readonly checksum: string;
  readonly sql: string;
}

export interface AppliedMigration {
  readonly id: string;
  readonly executionMs: number;
}

export interface MigrationReport {
  /** The migrations that this run applied, in order. The database rolled none of them back. */
  readonly applied: readonly AppliedMigration[];
  /** The migrations that an earlier run applied, in order. */
  readonly skipped: readonly string[];
}

// Four digits, then a name of lower-case letters, digits, dots and underscores. The sort order of the names is the
// order of the migrations.
const FILE_NAME = /^\d{4}_[a-z0-9]+(?:[._][a-z0-9]+)*\.sql$/;
// The lock makes one runner wait until the other one commits. The second runner then reads the new migration table.
const LOCK = "hashtextextended('deep_sprinter.schema_migrations', 0)";

const MIGRATION_TABLE = `
create table if not exists schema_migrations (
  id varchar(255) primary key,
  checksum char(64) not null,
  applied_at timestamptz not null default clock_timestamp(),
  execution_ms integer not null
)`;

interface StoredMigration {
  id: string;
  checksum: string;
}

/** Reads the migrations of `directory`. The default is the migrations directory of this package. */
export function readMigrations(directory: string = join(import.meta.dir, 'migrations')): Migration[] {
  const names = readdirSync(directory);
  // A file of SQL with another name is a migration that the reader would drop in silence, so it is an error.
  for (const name of names) {
    if (name.toLowerCase().endsWith('.sql') && !FILE_NAME.test(name)) {
      throw new Error(`The file "${name}" in ${directory} is a file of SQL with a name that the runner does not read: the name needs four digits, then lower-case letters, digits, dots or underscores.`);
    }
  }
  const migrations = names
    .filter((name) => FILE_NAME.test(name))
    .sort()
    .map((name) => {
      const bytes = readFileSync(join(directory, name));
      return {
        id: name.slice(0, -'.sql'.length),
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sql: bytes.toString('utf8'),
      };
    });
  const numbers = new Set<string>();
  for (const migration of migrations) {
    const number = migration.id.slice(0, 4);
    if (numbers.has(number)) throw new Error(`Two migrations have the number ${number} in ${directory}.`);
    numbers.add(number);
  }
  return migrations;
}

/**
 * Applies each migration that the database did not apply yet (`bun run db:migrate`).
 *
 * The run is safe to repeat and safe to start from an empty database. It applies each pending migration once:
 *
 * - One run is one transaction. The database has each migration of the run or none of them.
 * - The migration table `schema_migrations` keeps the identifier and the checksum of each applied migration. The
 *   runner does not apply a migration that the table has. This matters for a migration that fails when it runs a
 *   second time, such as the schema of Absurd.
 * - A runner refuses to continue when an applied migration has another checksum, or when the table has a migration
 *   that the directory does not have.
 */
export async function migrate(pool: Pool, migrations: readonly Migration[] = readMigrations()): Promise<MigrationReport> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw toPersistenceError(error);
  }
  let broken = false;
  try {
    await client.query('begin');
    await client.query(`select pg_advisory_xact_lock(${LOCK})`);
    await client.query(MIGRATION_TABLE);
    const stored = await client.query<StoredMigration>('select id, checksum from schema_migrations order by id');
    const checksums = new Map(stored.rows.map((row) => [row.id, row.checksum] as const));
    const known = new Set(migrations.map((migration) => migration.id));
    for (const id of checksums.keys()) {
      if (!known.has(id)) throw new Error(`The database applied the migration "${id}", but the migrations have no file for it.`);
    }
    const pending: Migration[] = [];
    for (const migration of migrations) {
      const checksum = checksums.get(migration.id);
      if (checksum === undefined) pending.push(migration);
      else if (checksum !== migration.checksum) {
        throw new Error(`The migration "${migration.id}" changed after the database applied it. Write a new migration for the change.`);
      }
    }
    const applied: AppliedMigration[] = [];
    for (const migration of pending) {
      const started = Date.now();
      try {
        await client.query(migration.sql);
      } catch (cause) {
        throw new Error(`The migration "${migration.id}" failed. The database applied no migration of this run. ${(cause as Error).message}`, {
          cause,
        });
      }
      const executionMs = Date.now() - started;
      await client.query('insert into schema_migrations (id, checksum, execution_ms) values ($1, $2, $3)', [
        migration.id,
        migration.checksum,
        executionMs,
      ]);
      applied.push({ id: migration.id, executionMs });
    }
    await client.query('commit');
    return { applied, skipped: stored.rows.map((row) => row.id) };
  } catch (error) {
    await client.query('rollback').catch(() => {
      broken = true;
    });
    throw toPersistenceError(error);
  } finally {
    client.release(broken);
  }
}
