// ABOUTME: Tests of the operator tool that inspects a run: the summary of the cost and of the evidence of a run, and the command that prints it.
// ABOUTME: The functions of the summary run on values that a test made. The command reads a private database of the test.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import pg, { type Pool } from 'pg';
import { createPrivateDatabase, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { migrate, PostgresRunStore, PostgresStore } from '../src/persistence/index';
import { runUsageOf } from '../src/persistence/run-usage';
import type { AttemptOutcome, ProviderAttempt } from '../src/providers/attempt-ledger';
import type { Charge } from '../src/providers/usage';
import { commandOf, runOperatorCommand } from '../src/operator/index';
import { costSummaryOf, evidenceSummaryOf } from '../src/operator/inspect';
import { createResearchService } from '../src/service/index';
import { jobTaskKey } from '../src/worker/keys';
import { OPERATIONS_CONFIGURATION } from '../src/worker/settings';

const OWNER = 'operator-owner';
const TOPIC = 'What is the two-axle toll of the Golden Gate Bridge in 2026?';
const DATABASE = 180_000;

let database: PrivateDatabase;
let pool: Pool;

beforeAll(async () => {
  database = await createPrivateDatabase({ suffix: 'operator' });
  pool = new pg.Pool({ connectionString: database.url });
  await migrate(pool);
}, DATABASE);

afterAll(async () => {
  await pool?.end();
  await database?.close();
}, DATABASE);

let ids = 0;

/** An attempt of a provider of one run. A status of `pending` gives an attempt without an outcome and without a charge. */
function attempt(
  operation: ProviderAttempt['operation'],
  charge: Charge | undefined,
  status: ProviderAttempt['status'] = 'succeeded',
  reservedMicroUsd = 1_000,
): ProviderAttempt {
  ids += 1;
  return {
    id: `attempt_${ids}`,
    runId: 'run_operator',
    taskId: 'task_1',
    traceId: 'trace_1',
    reservationId: `reservation_${ids}`,
    provider: 'cerebras',
    operation,
    startedAtMs: 0,
    deadlineMs: 1_000,
    timeoutMs: 1_000,
    reservation: { requests: 1, costMicroUsd: reservedMicroUsd },
    status,
    ...(status === 'pending' ? {} : { endedAtMs: 10, durationMs: 10, usage: { inputTokens: 10, outputTokens: 5 } }),
    ...(charge === undefined ? {} : { charge }),
  };
}

test('the summary of the cost counts each call once by the kind of its charge, for the run and for each operation', () => {
  const cost = costSummaryOf([
    attempt('plan', { kind: 'estimated', costMicroUsd: 3_271 }),
    attempt('analyze', { kind: 'estimated', costMicroUsd: 2_804 }),
    attempt('analyze', { kind: 'reported', costMicroUsd: 200 }, 'failed', 250),
    attempt('synthesize', { kind: 'uncertain', costMicroUsd: 11_562 }, 'failed', 11_562),
    attempt('judge', { kind: 'none', costMicroUsd: 0 }, 'failed', 0),
    attempt('extract_claims', undefined, 'pending', 9_590),
  ]);
  const nothing = { attempts: 0, succeeded: 0, failed: 0, pending: 0, knownUsd: 0, uncertainUsd: 0, pendingReservationUsd: 0 };
  expect(cost).toEqual({
    attempts: 6,
    succeeded: 2,
    failed: 3,
    pending: 1,
    knownUsd: 0.006275,
    uncertainUsd: 0.011562,
    pendingReservationUsd: 0.00959,
    byOperation: {
      plan: { ...nothing, attempts: 1, succeeded: 1, knownUsd: 0.003271 },
      analyze: { ...nothing, attempts: 2, succeeded: 1, failed: 1, knownUsd: 0.003004 },
      synthesize: { ...nothing, attempts: 1, failed: 1, uncertainUsd: 0.011562 },
      judge: { ...nothing, attempts: 1, failed: 1 },
      extract_claims: { ...nothing, attempts: 1, pending: 1, pendingReservationUsd: 0.00959 },
    },
  });
  // A run without a call costs nothing.
  expect(costSummaryOf([])).toEqual({ ...nothing, byOperation: {} });
});

test('the summary of the evidence sums what the branch tasks state about the evidence that their searches found', () => {
  const evidence = evidenceSummaryOf([
    // A task of another kind reads no passage.
    { task_type: 'research.plan', result: { reading: { passages: 9, unreadable: 0, read: 9, stated: 9, kept: 9 } } },
    {
      task_type: 'research.branch',
      result: { round: 1, sources: 40, outcome: 'applied', accepted: { sources: 40, passages: 40, candidates: 8 }, reading: { passages: 40, unreadable: 1, read: 39, stated: 9, kept: 8 } },
    },
    {
      task_type: 'research.branch',
      result: { round: 1, sources: 30, outcome: 'applied', accepted: { sources: 30, passages: 30, candidates: 5 }, reading: { passages: 30, unreadable: 0, read: 20, stated: 6, kept: 5 } },
    },
    // A task that ended before its extraction states no reading.
    { task_type: 'research.branch', result: { round: 2, sources: 12, outcome: 'late', accepted: { sources: 12, passages: 12, candidates: 0 } } },
    { task_type: 'research.branch', result: null },
  ]);
  // Of 70 passages, one is unreadable and ten are above the limit of an extraction, so the extractions read 59. The
  // extractions stated 15 claims and kept 13: the quote of two is not in the passage that they cite.
  expect(evidence).toEqual({ tasks: 2, passages: 70, unreadable: 1, aboveLimit: 10, read: 59, stated: 15, kept: 13, candidates: 13 });
  expect(evidenceSummaryOf([])).toEqual({ tasks: 0, passages: 0, unreadable: 0, aboveLimit: 0, read: 0, stated: 0, kept: 0, candidates: 0 });
});

test('the inspect command prints a summary of the cost and of the evidence of the run, and its cost is the charge that the API states', async () => {
  const service = createResearchService({ store: PostgresRunStore.open(pool), configuration: OPERATIONS_CONFIGURATION });
  const { id } = await service.createRun(OWNER, { topic: TOPIC, depth: 'quick', idempotencyKey: randomUUID(), harness: { type: 'massively_parallel' } });
  await service.advanceRun(id, { to: 'researching' });
  // Two branch tasks end with what became of their evidence. A third ends before its extraction.
  const tasks = PostgresStore.open(pool).tasks;
  const readings = [
    { sources: 40, accepted: 8, reading: { passages: 40, unreadable: 1, read: 39, stated: 9, kept: 8 } },
    { sources: 30, accepted: 5, reading: { passages: 30, unreadable: 0, read: 20, stated: 6, kept: 5 } },
    { sources: 12, accepted: 0, reading: undefined },
  ];
  for (const [index, item] of readings.entries()) {
    const work = { branchId: `branch-${index}`, objective: `The objective of branch ${index}.`, queries: ['Golden Gate Bridge toll'], round: 1 };
    const taskKey = jobTaskKey('research.branch', id, work, 1);
    await tasks.admit({ runId: id, taskType: 'research.branch', taskKey, attempt: 1, input: work });
    await tasks.start(id, taskKey);
    await tasks.complete(id, taskKey, {
      round: 1,
      sources: item.sources,
      outcome: item.reading === undefined ? 'late' : 'applied',
      accepted: { sources: item.sources, passages: item.sources, candidates: item.accepted },
      ...(item.reading === undefined ? {} : { reading: item.reading }),
    });
  }
  // The ledger of the run has a call with a charge that an adapter estimated and a call that stated no charge.
  const ledger = PostgresStore.open(pool).providerAttempts;
  const calls: readonly [operation: ProviderAttempt['operation'], reservedMicroUsd: number, outcome: AttemptOutcome][] = [
    ['plan', 4_387, { status: 'succeeded', endedAtMs: 10, charge: { kind: 'estimated', costMicroUsd: 3_271 } }],
    ['synthesize', 11_562, { status: 'failed', endedAtMs: 10, error: { code: 'timeout', message: 'The call timed out.', sent: true, retryable: true }, charge: { kind: 'uncertain', costMicroUsd: 11_562 } }],
  ];
  for (const [operation, reservedMicroUsd, outcome] of calls) {
    const startedAtMs = Date.now();
    const { id: attemptId } = await ledger.startAttempt({
      runId: id,
      taskId: 'task_1',
      traceId: 'trace_1',
      reservationId: randomUUID(),
      provider: 'cerebras',
      operation,
      startedAtMs,
      deadlineMs: startedAtMs + 10_000,
      timeoutMs: 5_000,
      reservation: { requests: 1, costMicroUsd: reservedMicroUsd },
    });
    await ledger.finishAttempt(attemptId, { ...outcome, endedAtMs: startedAtMs + 10 });
  }

  const lines: string[] = [];
  expect(await runOperatorCommand(commandOf(['inspect', id]), { DATABASE_URL: database.url }, { log: (line) => lines.push(line) })).toBe(0);

  // The summary is the first member of the document.
  const trace = JSON.parse(lines[0]!) as { summary: unknown; providerAttempts: unknown[]; tasks: { result: unknown }[] };
  expect(Object.keys(trace)[0]).toBe('summary');
  expect(trace.summary).toEqual({
    cost: {
      attempts: 2,
      succeeded: 1,
      failed: 1,
      pending: 0,
      knownUsd: 0.003271,
      uncertainUsd: 0.011562,
      pendingReservationUsd: 0,
      byOperation: {
        plan: { attempts: 1, succeeded: 1, failed: 0, pending: 0, knownUsd: 0.003271, uncertainUsd: 0, pendingReservationUsd: 0 },
        synthesize: { attempts: 1, succeeded: 0, failed: 1, pending: 0, knownUsd: 0, uncertainUsd: 0.011562, pendingReservationUsd: 0 },
      },
    },
    evidence: { tasks: 2, passages: 70, unreadable: 1, aboveLimit: 10, read: 59, stated: 15, kept: 13, candidates: 13 },
  });
  // The summary states the same numbers as the calls and the tasks of the rest of the document.
  expect(trace.providerAttempts).toHaveLength(2);
  expect(trace.tasks.filter((task) => task.result !== null)).toHaveLength(3);
  // The cost of the summary is the charge that the API states for the run.
  const usage = runUsageOf(await ledger.summarize(id));
  const summary = trace.summary as { cost: { knownUsd: number; uncertainUsd: number; pendingReservationUsd: number } };
  expect(summary.cost).toMatchObject({ knownUsd: usage.estimatedCostUsd, uncertainUsd: usage.uncertainCostUsd, pendingReservationUsd: usage.pendingReservationCostUsd });
  await service.cancelRun(OWNER, id);
}, DATABASE);
