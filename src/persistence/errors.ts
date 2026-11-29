/** The reasons for which the store refuses a statement. */
export type PersistenceErrorCode =
  // The run or the record does not exist, or it belongs to another owner than the store.
  | 'not_found'
  // A record with the same key exists, or the record changed after the store read its copy.
  | 'conflict'
  // A value is above the limit in size that the store accepts.
  | 'too_large'
  // A value breaks a rule of the database, or it has a secret that a run row must not have.
  | 'invalid'
  // The database did not answer, or it refused the statement for a reason that a new attempt can solve.
  | 'unavailable';

/** The error of the store. `code` is stable, so that a caller can select its answer. */
export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode;

  constructor(code: PersistenceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PersistenceError';
    this.code = code;
  }
}
