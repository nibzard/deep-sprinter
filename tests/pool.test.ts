import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { openPool } from '../src/persistence/index';
import { createPrivateDatabase, READY_MS, STALL_MS } from '../spikes/absurd-coordinator/testing/pg';

const ROOT = join(import.meta.dir, '..');
const POOL_OF_THE_APPLICATION = join(ROOT, 'src', 'persistence', 'postgres', 'pool.ts');
const OPENS_A_CONNECTION = /\bnew\s+(?:pg\.)?(?:Pool|Client)\(/;

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}

describe('the pool of the application', () => {
  test('no other module of the application opens a connection to the database', () => {
    // A pool that a module opens on its own has no zone. Its sessions have the zone of the server.
    const opened = sourcesUnder(join(ROOT, 'src')).filter((path) => OPENS_A_CONNECTION.test(readFileSync(path, 'utf8')));
    expect(opened).toEqual([POOL_OF_THE_APPLICATION]);
  });

  test('each session has the zone UTC, whatever the zone of the database', async () => {
    // A session that states no zone has the zone of its database. `Europe/Zagreb` lost an hour on 2026-03-29, so the day
    // that starts on 2026-03-28 at 12:00 UTC has 23 hours in that zone and 24 hours in UTC.
    // Three statements: `create database`, `alter database` and `drop database`.
    const database = await createPrivateDatabase({ suffix: 'pool' });
    try {
      const admin = new pg.Pool({ connectionString: database.adminUrl, max: 1 });
      try {
        await admin.query(`alter database "${database.name}" set timezone to 'Europe/Zagreb'`);
      } finally {
        await admin.end();
      }
      const control = new pg.Pool({ connectionString: database.url, max: 1 });
      const application = openPool(database.url, { max: 1 });
      try {
        const zoneOf = async (pool: pg.Pool): Promise<string> =>
          (await pool.query<{ zone: string }>("select current_setting('TimeZone') as zone")).rows[0]!.zone;
        const hoursOfTheDay = async (pool: pg.Pool): Promise<number> => {
          const start = "timestamptz '2026-03-28 12:00:00+00'";
          const result = await pool.query<{ seconds: string }>(
            `select extract(epoch from ${start} + interval '1 day') - extract(epoch from ${start}) as seconds`,
          );
          return Number(result.rows[0]!.seconds) / 3_600;
        };
        expect([await zoneOf(control), await hoursOfTheDay(control)]).toEqual(['Europe/Zagreb', 23]);
        expect([await zoneOf(application), await hoursOfTheDay(application)]).toEqual(['UTC', 24]);
      } finally {
        await Promise.all([control.end(), application.end()]);
      }
    } finally {
      await database.close();
    }
  }, 60_000 + 3 * STALL_MS + READY_MS);
});
