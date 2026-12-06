import { Pool } from 'pg';

/**
 * Opens a pool of the application. Each session of the pool has the zone UTC, whatever the zone of the server: a session
 * in another zone changes the result of a statement that follows the calendar, such as an addition of an interval in
 * days. A connection string that sets `options` replaces the zone.
 */
export function openPool(
  connectionString: string,
  settings: { readonly max?: number; readonly connectionTimeoutMillis?: number } = {},
): Pool {
  return new Pool({ ...settings, connectionString, options: '-c TimeZone=UTC' });
}
