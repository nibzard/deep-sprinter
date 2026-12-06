import { migrate, type MigrationReport } from './runner';
import { openPool } from './postgres/pool';

/** Connects to the database at `connectionString` and applies the migrations. The pool ends before the result returns. */
export async function runMigrations(
  connectionString: string,
  log: (line: string) => void = (line) => console.log(line),
): Promise<MigrationReport> {
  const pool = openPool(connectionString, { connectionTimeoutMillis: 5_000 });
  try {
    const report = await migrate(pool);
    for (const { id, executionMs } of report.applied) log(`applied ${id} in ${executionMs} ms`);
    const count = report.applied.length + report.skipped.length;
    log(
      report.applied.length === 0
        ? `The database schema is up to date: ${count} ${count === 1 ? 'migration' : 'migrations'}.`
        : `The database schema is up to date: ${count} ${count === 1 ? 'migration' : 'migrations'}, ${report.applied.length} of them in this run.`,
    );
    return report;
  } finally {
    await pool.end();
  }
}

// `bun run db:migrate`. Run it before the API and before each worker starts.
if (import.meta.main) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is not set. It names the database that the migrations apply to, for example postgresql://postgres:postgres@127.0.0.1:5432/deep_sprinter.');
    process.exit(1);
  }
  runMigrations(connectionString).catch((error: unknown) => {
    console.error(`The migrations did not complete: ${(error as Error).message}`);
    process.exit(1);
  });
}
