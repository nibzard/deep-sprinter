import { createHash } from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Id } from '../../research/runs/index';
import { PersistenceError } from '../errors';
import type { PostgresStore } from './store';

/**
 * `true` for a row that the store can read. In each statement of the store, `$1` is the owner of the store.
 * It is `null` for a store of the system (workers and the coordinator), which reads each run.
 */
export const OWNED = '($1::text is null or owner_id = $1::text)';

/** `OWNED` for the table `research_runs` with the alias `r`. A statement about one run has the run at `$2`. */
export const OWNED_RUN = '($1::text is null or r.owner_id = $1::text)';

/** The SHA-256 of the UTF-8 bytes of `text`, as lowercase hex. A unique key of the schema holds this value. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function notFound(runId: Id): PersistenceError {
  return new PersistenceError('not_found', `Run "${runId}" does not exist, or it belongs to another owner than the store.`);
}

export async function lockRunBudget(store: PostgresStore, runId: Id): Promise<void> {
  await store.query("select pg_advisory_xact_lock(hashtextextended('run-budget:' || $1::text, 0))", [runId]);
}

/** Takes the lock of one owner until the transaction ends. A store without an owner locks nothing. */
export async function lockOwner(store: PostgresStore, owner: Id | null): Promise<void> {
  await store.query("select pg_advisory_xact_lock(hashtextextended('owner:' || $1::text, 0))", [owner]);
}

export interface Insert {
  readonly table: string;
  /** The columns after `run_id` and `owner_id`, each with the type of its column after `::`, for example `position::integer`. */
  readonly columns: readonly string[];
  /** The values of each row, in the order of `columns`. */
  readonly rows: readonly (readonly unknown[])[];
  /** The clause that starts with `on conflict`. Without it, a row with the same key makes the statement fail. */
  readonly conflict?: string;
  readonly returning?: string;
}

// A statement has much fewer parameters than the limit of PostgreSQL, so that one row can be large.
const MAX_PARAMETERS = 2_000;

/**
 * Inserts rows that belong to the run `$2`. The statement reads `run_id` and `owner_id` from the run row, and it
 * inserts no row when the store cannot read the run.
 *
 * Without `conflict`, no inserted row means that the run does not exist for the store, and the helper throws
 * `not_found`.
 */
export async function insertForRun(store: PostgresStore, runId: Id, insert: Insert): Promise<QueryResult> {
  if (insert.rows.length === 0) return emptyResult();
  const names = insert.columns.map((column) => column.split('::')[0]);
  const width = insert.columns.length;
  const perStatement = Math.max(1, Math.floor(MAX_PARAMETERS / width));
  let rowCount = 0;
  let rows: QueryResultRow[] = [];
  let fields: QueryResult['fields'] = [];
  for (let start = 0; start < insert.rows.length; start += perStatement) {
    const chunk = insert.rows.slice(start, start + perStatement);
    const values = chunk
      .map((row, index) => `(${row.map((_, column) => `$${3 + index * width + column}${castOf(insert.columns[column])}`).join(', ')})`)
      .join(', ');
    const sql = [
      `insert into ${insert.table} (run_id, owner_id, ${names.join(', ')})`,
      `select r.id, r.owner_id, ${names.map((_, index) => `v.c${index}`).join(', ')}`,
      `from (values ${values}) as v(${names.map((_, index) => `c${index}`).join(', ')})`,
      `cross join research_runs r`,
      `where r.id = $2 and ${OWNED_RUN}`,
      ...(insert.conflict ? [insert.conflict] : []),
      ...(insert.returning ? [`returning ${insert.returning}`] : []),
    ].join('\n');
    const result = await store.query(sql, [store.owner, runId, ...chunk.flat()]);
    rowCount += result.rowCount ?? 0;
    rows = [...rows, ...result.rows];
    fields = result.fields;
  }
  if (rowCount === 0 && insert.conflict === undefined) throw notFound(runId);
  return { rows, rowCount, fields, command: 'INSERT', oid: 0 };
}

function castOf(column: string): string {
  const separator = column.indexOf('::');
  return separator === -1 ? '' : column.slice(separator);
}

function emptyResult(): QueryResult {
  return { rows: [], rowCount: 0, fields: [], command: 'INSERT', oid: 0 };
}

// The codes of a connection that ended before the server answered.
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** The class of each SQLSTATE that says that the database is not available at this moment. */
const UNAVAILABLE_CLASSES: ReadonlySet<string> = new Set(['08', '53', '57', '58']);

const INVALID_STATES: ReadonlySet<string> = new Set([
  '22003', // numeric_value_out_of_range
  '22007', // invalid_datetime_format
  '22008', // datetime_field_overflow
  '22021', // character_not_in_repertoire
  '22P02', // invalid_text_representation
  '22P03', // invalid_binary_representation
  // A character that the database cannot keep, for example U+0000 in a value of JSON (spec.md §8.1).
  '22P05', // untranslatable_character
  '23502', // not_null_violation
]);

const RETRY_STATES: ReadonlySet<string> = new Set(['40001', '40P01']);

function unavailable(message: string, cause: unknown): PersistenceError {
  return new PersistenceError('unavailable', `The database did not accept the statement. ${message}`, { cause });
}

/**
 * Converts an error of `pg` to a `PersistenceError` with a stable code. The message has the text of the database.
 * The error keeps the error of the database as its `cause`. An error that needs no conversion returns as it is.
 */
export function toPersistenceError(error: unknown): unknown {
  if (error instanceof PersistenceError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const message = (error as { message?: unknown } | null)?.message;
  const text = typeof message === 'string' ? message : String(error);
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) {
    if (typeof code === 'string' && CONNECTION_CODES.has(code)) return unavailable(text, error);
    if (error instanceof Error && /connection terminated|connection timeout/i.test(text)) return unavailable(text, error);
    return error;
  }
  const constraint = (error as { constraint?: unknown }).constraint;
  switch (true) {
    case code === '23505':
      return new PersistenceError('conflict', `A record with the same key already exists. ${text}`, { cause: error });
    case code === '23503':
      return new PersistenceError('not_found', `A record that the statement needs does not exist. ${text}`, { cause: error });
    case code === '23514' && constraint === 'source_contents_size':
      return new PersistenceError('too_large', `The captured content of a source is above the limit in size. ${text}`, { cause: error });
    case code === '23514':
      return new PersistenceError('invalid', `A value breaks a rule of the database. ${text}`, { cause: error });
    case code === '22001':
      return new PersistenceError('too_large', `A value is too long for its column. ${text}`, { cause: error });
    case INVALID_STATES.has(code):
      return new PersistenceError('invalid', `A value has not the form that the database accepts. ${text}`, { cause: error });
    case RETRY_STATES.has(code):
      // A serialization failure or a deadlock: another transaction was first. A new statement can succeed.
      return new PersistenceError('conflict', `Another transaction was first. Read the data again. ${text}`, { cause: error });
    case code === '55P03':
      // Another writer held the lock for longer than `lock_timeout`. `isLockTimeout` reads the cause.
      return unavailable(text, error);
    case UNAVAILABLE_CLASSES.has(code.slice(0, 2)):
      return unavailable(text, error);
    default:
      return error;
  }
}
