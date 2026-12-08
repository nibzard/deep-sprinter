import type { PoolClient, QueryResultRow } from 'pg';
import { storableValue } from '../../research/evidence/index';
import type { Id } from '../../research/runs/index';
import type {
  AttemptOutcome,
  AttemptStart,
  ProviderAttempt,
  ProviderAttemptLedger,
  ProviderOperation,
  ResponseRequest,
  StoredResponse,
  UsageSummary,
} from '../../providers/attempt-ledger';
import { storableJson, responseKeyOf, usageSummaryOf } from '../../providers/attempt-ledger';
import type { Charge, ReservationAmounts, TokenUsage } from '../../providers/usage';
import { isCount } from '../../providers/usage';
import { ProviderError, type ProviderErrorInfo } from '../../providers/errors';
import { PersistenceError } from '../errors';
import { OWNED, OWNED_RUN } from './internal';
import { budgetedProviderAttempts, type BudgetedProviderAttempts } from './run-budget';
import type { PostgresStore } from './store';

export interface AttemptRow extends QueryResultRow {
  id: Id;
  run_id: Id;
  task_id: Id;
  trace_id: Id;
  reservation_id: Id;
  provider: string;
  model: string | null;
  operation: ProviderOperation;
  status: ProviderAttempt['status'];
  start_seq: string;
  started_at_ms: string;
  deadline_ms: string;
  timeout_ms: string;
  ended_at_ms: string | null;
  duration_ms: string | null;
  reservation: ReservationAmounts;
  usage: TokenUsage | null;
  charge: Charge | null;
  error: ProviderErrorInfo | null;
}

const COLUMNS = `id, run_id, task_id, trace_id, reservation_id, provider, model, operation, status, start_seq, started_at_ms,
  deadline_ms, timeout_ms, ended_at_ms, duration_ms, reservation, usage, charge, error`;

const RESERVATION_MEMBERS = ['costMicroUsd', 'requests', 'inputTokens', 'outputTokens'] as const;
const USAGE_MEMBERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens'] as const;

// The same check and the same messages as `InMemoryProviderAttemptLedger`. The two ledgers refuse the same input.
function requireCounts(amounts: object, where: string, members: readonly string[]): void {
  if (Array.isArray(amounts)) throw new TypeError(`${where} must be an object that has counts of zero or more.`);
  for (const member of members) {
    const value = (amounts as Record<string, unknown>)[member];
    if (value !== undefined && !isCount(value)) {
      throw new TypeError(`${where}.${member} must be a count of zero or more, not ${String(value)}.`);
    }
  }
}

export function attemptOf(row: AttemptRow): ProviderAttempt {
  const ended = row.ended_at_ms === null ? {} : { endedAtMs: Number(row.ended_at_ms), durationMs: Number(row.duration_ms) };
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    traceId: row.trace_id,
    reservationId: row.reservation_id,
    provider: row.provider,
    ...(row.model === null ? {} : { model: row.model }),
    operation: row.operation,
    startedAtMs: Number(row.started_at_ms),
    deadlineMs: Number(row.deadline_ms),
    timeoutMs: Number(row.timeout_ms),
    reservation: row.reservation,
    status: row.status,
    ...ended,
    ...(row.usage === null ? {} : { usage: row.usage }),
    ...(row.charge === null ? {} : { charge: row.charge }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export function summarizeAttemptRows(rows: readonly AttemptRow[]): UsageSummary {
  return usageSummaryOf(rows.map(attemptOf));
}

/** The attempts of a run that a connection reads, for each owner. The operator reads a run in one transaction on that connection. */
export async function attemptsOfRun(client: PoolClient, runId: Id): Promise<ProviderAttempt[]> {
  const result = await client.query<AttemptRow>(`select ${COLUMNS} from provider_attempts where run_id = $1 order by start_seq`, [runId]);
  return result.rows.map(attemptOf);
}

/**
 * The provider-attempt ledger on PostgreSQL (spec.md §7.2, §8.1). It has the operations and the records of
 * `InMemoryProviderAttemptLedger`, and its records survive a restart of the process.
 *
 * - `startAttempt` commits the attempt with its reservation before it returns. An adapter sends a request only after
 *   that, so a call without a record spends nothing. The attempt stays `pending` between `startAttempt` and
 *   `finishAttempt`.
 * - An attempt settles once: a second `finishAttempt` refuses and changes nothing.
 * - After a restart, an attempt that is still `pending` stays `pending` with its reservation. The ledger changes an
 *   attempt only through `startAttempt` and `finishAttempt`. So the budget stays conservative: `summarize` counts the
 *   reservation of the attempt in `pendingReservationMicroUsd`, and it counts no charge for it. An attempt whose
 *   process ended can still settle with `finishAttempt`.
 */
export class PostgresProviderAttemptLedger implements ProviderAttemptLedger {
  constructor(private readonly store: PostgresStore) {}

  budgeted(now: () => number): BudgetedProviderAttempts {
    return budgetedProviderAttempts(this.store, now);
  }

  async startAttempt(input: AttemptStart): Promise<ProviderAttempt> {
    return this.insertAttempt(input, null);
  }

  async bookSearch(input: AttemptStart): Promise<ProviderAttempt> {
    return this.insertAttempt(input, false);
  }

  async claimSearch(input: AttemptStart): Promise<ProviderAttempt | null> {
    const result = await this.store.query<AttemptRow>(
      `update provider_attempts
       set budget_claimed = true, started_at_ms = $6, deadline_ms = $7, timeout_ms = $8
       where ${OWNED} and run_id = $2 and reservation_id = $3 and budget_claimed = false
         and provider = $4 and reservation = $5::jsonb
         and task_id = $9 and trace_id = $10 and model is not distinct from $11
       returning ${COLUMNS}`,
      [this.store.owner, input.runId, input.reservationId, input.provider, JSON.stringify(input.reservation),
        input.startedAtMs, input.deadlineMs, input.timeoutMs, input.taskId, input.traceId, input.model ?? null],
    );
    return result.rows[0] === undefined ? null : attemptOf(result.rows[0]);
  }

  async hasSearchReservation(runId: Id, reservationId: Id): Promise<boolean> {
    const result = await this.store.query(
      `select 1 from provider_attempts where run_id = $2 and reservation_id = $3 and budget_claimed is not null and ${OWNED}`,
      [this.store.owner, runId, reservationId],
    );
    return result.rows.length !== 0;
  }

  async releaseSearch(runId: Id, reservationId: Id, now: number): Promise<void> {
    const error = new ProviderError('cancelled', { provider: 'retrieval', operation: 'search', sent: false, message: 'The reserved search did not start.' });
    await this.store.query(
      `update provider_attempts
       set budget_claimed = true, status = 'failed', ended_at_ms = greatest(started_at_ms, $4::bigint),
           duration_ms = greatest(0, $4::bigint - started_at_ms), error = $5::jsonb,
           charge = '{"kind":"none","costMicroUsd":0}'::jsonb
       where ${OWNED} and run_id = $2 and reservation_id = $3 and budget_claimed = false`,
      [this.store.owner, runId, reservationId, now, JSON.stringify(error.toInfo())],
    );
  }

  /** The answer that the ledger kept for one logical call of a task, or `null`. */
  async findResponse<T>(request: ResponseRequest & { runId: Id; taskId: Id }): Promise<StoredResponse<T> | null> {
    const key = responseKeyOf(request);
    if (key === undefined) return null;
    const result = await this.store.query<{ attempt_id: Id; stored_at_ms: string; answer: T }>(
      `select attempt_id, stored_at_ms, answer from provider_responses where run_id = $2 and task_id = $3 and response_key = $4 and ${OWNED}`,
      [this.store.owner, request.runId, request.taskId, key],
    );
    const row = result.rows[0];
    return row === undefined ? null : { attemptId: row.attempt_id, answeredAtMs: Number(row.stored_at_ms), value: row.answer };
  }

  private async insertAttempt(input: AttemptStart, budgetClaimed: boolean | null): Promise<ProviderAttempt> {
    requireCounts(input.reservation as object, 'reservation', RESERVATION_MEMBERS);
    const { reservation, model } = input;
    return this.store.transaction(async (tx) => {
      // The identifier has the number of the attempt in the order of all attempts. `start_seq` of a run gives that order.
      const inserted = await tx.query<AttemptRow>(
        `with slot as (select nextval('provider_attempt_seq') as n)
         insert into provider_attempts (id, start_seq, run_id, owner_id, task_id, trace_id, reservation_id, provider, model,
           operation, status, started_at_ms, deadline_ms, timeout_ms, reservation, budget_claimed)
         select 'att_' || slot.n::text, slot.n, r.id, r.owner_id, $3, $4, $5, $6, $7, $8, 'pending', $9::bigint, $10::bigint,
           $11::bigint, $12::jsonb, $13
         from slot
         cross join research_runs r
         where r.id = $2 and ${OWNED_RUN}
         returning ${COLUMNS}`,
        [
          tx.owner,
          input.runId,
          input.taskId,
          input.traceId,
          input.reservationId,
          input.provider,
          model ?? null,
          input.operation,
          input.startedAtMs,
          input.deadlineMs,
          input.timeoutMs,
          JSON.stringify({ ...reservation }),
          budgetClaimed,
        ],
      );
      const row = inserted.rows[0];
      // The run does not exist, or it belongs to another owner than the store. Nothing was recorded.
      if (row === undefined) {
        throw new PersistenceError(
          'not_found',
          `The attempt ledger did not record the call, because run "${input.runId}" does not exist for this store.`,
        );
      }
      return attemptOf(row);
    });
  }

  async finishAttempt(id: Id, outcome: AttemptOutcome): Promise<ProviderAttempt> {
    return this.store.transaction(async (tx) => {
      // The run row comes first, as in each writer of a run, because `deleteRun` locks the run row and then each attempt.
      await tx.query(
        `select r.id from research_runs r where r.id = (select run_id from provider_attempts where id = $2) and ${OWNED_RUN} for key share`,
        [tx.owner, id],
      );
      // The row lock makes two callers settle an attempt once: the second caller reads the status that the first wrote.
      const locked = await tx.query<AttemptRow>(
        `select ${COLUMNS} from provider_attempts where id = $2 and ${OWNED} for update`,
        [tx.owner, id],
      );
      const current = locked.rows[0];
      if (current === undefined) throw new PersistenceError('not_found', `No provider attempt has the id "${id}".`);
      if (current.status !== 'pending') {
        throw new PersistenceError('conflict', `Provider attempt "${id}" is already ${current.status}. An attempt settles once.`);
      }
      if (outcome.usage !== undefined) requireCounts(outcome.usage as object, 'usage', USAGE_MEMBERS);
      if (!isCount(outcome.charge.costMicroUsd)) {
        throw new TypeError(`charge.costMicroUsd must be a count of zero or more, not ${String(outcome.charge.costMicroUsd)}.`);
      }
      const durationMs = Math.max(0, outcome.endedAtMs - Number(current.started_at_ms));
      const updated = await tx.query<AttemptRow>(
        `update provider_attempts
         set status = $3, ended_at_ms = $4::bigint, duration_ms = $5::bigint, usage = $6::jsonb, charge = $7::jsonb,
           error = $8::jsonb
         where id = $2 and ${OWNED}
         returning ${COLUMNS}`,
        [
          tx.owner,
          id,
          outcome.status,
          outcome.endedAtMs,
          durationMs,
          outcome.usage === undefined ? null : JSON.stringify(outcome.usage),
          JSON.stringify(outcome.charge),
          // The error is for the diagnostics, and its message can quote a text of an answer. A text that the store
          // cannot keep loses each U+0000 and each lone surrogate, and the attempt settles in each case. An attempt
          // that stays `pending` keeps its reservation.
          'error' in outcome ? JSON.stringify(storableValue(outcome.error)) : null,
        ],
      );
      // The answer of a successful call stays with its attempt for a repeated delivery of the task. The primary key
      // keeps the first answer of a request in a task. An answer that is not a value of JSON is not kept.
      if (outcome.status === 'succeeded' && outcome.response !== undefined) {
        const key = responseKeyOf({ provider: current.provider, operation: current.operation, request: outcome.response.request });
        const answer = key === undefined ? undefined : storableJson(outcome.response.value);
        if (key !== undefined && answer !== undefined) {
          await tx.query(
            `insert into provider_responses (run_id, owner_id, task_id, response_key, attempt_id, answer, stored_at_ms)
             select run_id, owner_id, task_id, $3, id, $4::jsonb, $5::bigint from provider_attempts where id = $2 and ${OWNED}
             on conflict do nothing`,
            [tx.owner, id, key, answer, outcome.endedAtMs],
          );
        }
      }
      return attemptOf(updated.rows[0]);
    });
  }

  async getAttempt(id: Id): Promise<ProviderAttempt | null> {
    const result = await this.store.query<AttemptRow>(
      `select ${COLUMNS} from provider_attempts where id = $2 and ${OWNED}`,
      [this.store.owner, id],
    );
    return result.rows[0] === undefined ? null : attemptOf(result.rows[0]);
  }

  async listAttempts(runId: Id): Promise<ProviderAttempt[]> {
    const result = await this.store.query<AttemptRow>(
      `select ${COLUMNS} from provider_attempts where run_id = $2 and ${OWNED} order by start_seq`,
      [this.store.owner, runId],
    );
    return result.rows.map(attemptOf);
  }

  async summarize(runId: Id): Promise<UsageSummary> {
    return usageSummaryOf(await this.listAttempts(runId));
  }
}
