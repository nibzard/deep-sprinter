import type { CallContext } from '../../providers/index';
import { usageTotalsOf, type AttemptStart, type ProviderAttempt, type ProviderAttemptLedger } from '../../providers/attempt-ledger';
import { ProviderError } from '../../providers/errors';
import { usdToMicroUsd } from '../../providers/usage';
import { finalizationReserveOf } from '../../research/runs/presets';
import type { ResearchRun } from '../../research/runs/index';
import { lockRunBudget, notFound, OWNED_RUN } from './internal';
import { attemptOf, type AttemptRow } from './provider-attempts';
import { RUN_COLUMNS_OF_R, type RunRow, storedOf } from './runs';
import type { PostgresStore } from './store';

export interface SearchReservation {
  provider: string;
  model?: string;
  costMicroUsd: number;
}

export interface BudgetedProviderAttempts extends ProviderAttemptLedger {
  reserveSearch(context: CallContext, reservation: SearchReservation): Promise<string | undefined>;
  releaseSearch(context: CallContext, reservationId: string): Promise<void>;
}

/** A row of a run with the attempts of the run, as the statement of an admission reads it. */
type AdmissionRow = RunRow & { attempts: AttemptRow[] };

/** A search attempt that made a request to its provider, or that can still make one. */
const sent = (attempt: ProviderAttempt): boolean => attempt.status !== 'failed' || attempt.error?.sent !== false;

/**
 * Where a call spends the limit of the run.
 * - `search` and `research`: a call of the research. It leaves the reserve of the writer and of the verification.
 * - `writer`: the call that writes the report. The writer and the verification share their reserve, so a writer that
 *   reserves more than its part has the limit of the run as its only bound.
 * - `check`: a call that checks the claims of the report. It spends the reserve of the verification and protects
 *   nothing after it: the pass stops at the first refusal, and the statements that it did not check stay unsettled.
 * - `repair`: a new call of the writer for a repair. It leaves the reserve of the verification whole, for the checks
 *   of the draft that it writes.
 */
type Stage = 'search' | 'research' | 'writer' | 'check' | 'repair';

/**
 * `true` when the limit of the run admits a call that reserves `cost`. Recorded charges, estimates, uncertain charges
 * and the reservations of the calls in flight count as spend. The research leaves the reserve of the selected writer
 * and of the verification. The searches count the calls in flight, and a call that ended before its request left the
 * process counts no search.
 */
function fits(attempts: readonly ProviderAttempt[], run: ResearchRun, cost: number, stage: Stage): boolean {
  const usage = usageTotalsOf(attempts);
  const { writerCostUsd, verificationCostUsd } = finalizationReserveOf(run);
  const limit = usdToMicroUsd(run.configuration.limits.maxCostUsd);
  const used = usage.reportedCostMicroUsd + usage.estimatedCostMicroUsd + usage.uncertainCostMicroUsd + usage.pendingReservationMicroUsd;
  const protectedCost = stage === 'writer' || stage === 'check' ? 0
    : stage === 'repair' ? usdToMicroUsd(verificationCostUsd)
    : usdToMicroUsd(writerCostUsd) + usdToMicroUsd(verificationCostUsd);
  if (stage === 'search') {
    const requests = attempts.reduce((count, attempt) => count + (attempt.operation === 'search' && sent(attempt) ? attempt.reservation.requests : 0), 0);
    if (requests >= run.configuration.limits.maxSearchRequests) return false;
  }
  return used + protectedCost + cost <= limit;
}

function refusal(input: AttemptStart): ProviderError {
  return new ProviderError('provider_rejected', {
    provider: input.provider, operation: input.operation, sent: false, detail: 'run_budget',
    message: 'The run budget refused this provider call.',
  });
}

/**
 * The run of an admission with the attempts of the run. The lock of the budget of the run is one statement before the
 * read, and an admission holds it until the end of its transaction. A statement of `READ COMMITTED` reads the state at
 * its start: a read that waits for the lock inside its statement misses what the holder commits. So each admission
 * decides on the spend that the admissions before it recorded.
 */
async function runForAdmission(tx: PostgresStore, runId: string): Promise<{ run: ResearchRun; attempts: ProviderAttempt[] }> {
  await lockRunBudget(tx, runId);
  const result = await tx.query<AdmissionRow>(
    `select ${RUN_COLUMNS_OF_R},
       array(select to_jsonb(a) from provider_attempts a where a.run_id = r.id order by a.start_seq) as attempts
     from research_runs r where r.id = $2 and ${OWNED_RUN}`,
    [tx.owner, runId],
  );
  const row = result.rows[0];
  if (row === undefined) throw notFound(runId);
  return { run: storedOf(row).run, attempts: row.attempts.map(attemptOf) };
}

export function budgetedProviderAttempts(store: PostgresStore, now: () => number): BudgetedProviderAttempts {
  const ledger = store.providerAttempts;
  return {
    async reserveSearch(context, { provider, model, costMicroUsd }) {
      return store.transaction(async (tx) => {
        const { run, attempts } = await runForAdmission(tx, context.runId);
        const startedAtMs = now();
        if (context.signal.aborted || context.deadlineMs <= startedAtMs) {
          throw new ProviderError(context.signal.aborted ? 'cancelled' : 'timeout', {
            provider, operation: 'search', sent: false, message: 'The search ended before it started.',
          });
        }
        if (run.status !== 'researching') return undefined;
        if (!fits(attempts, run, costMicroUsd, 'search')) return undefined;
        const { reservationId } = await tx.providerAttempts.bookSearch({
          runId: run.id, taskId: context.taskId, traceId: context.traceId, reservationId: context.reservationId,
          provider, ...(model === undefined ? {} : { model }),
          operation: 'search', startedAtMs, deadlineMs: context.deadlineMs, timeoutMs: context.deadlineMs - startedAtMs,
          reservation: { costMicroUsd, requests: 1 },
        });
        return reservationId;
      });
    },
    releaseSearch: (context, reservationId) => ledger.releaseSearch(context.runId, reservationId, now()),
    startAttempt: (input) => store.transaction(async (tx) => {
      const { run, attempts } = await runForAdmission(tx, input.runId);
      if (input.operation === 'search') {
        if (run.status !== 'researching') throw refusal(input);
        const claimed = await tx.providerAttempts.claimSearch(input);
        if (claimed !== null) return claimed;
        if (await tx.providerAttempts.hasSearchReservation(input.runId, input.reservationId) ||
            !fits(attempts, run, input.reservation.costMicroUsd, 'search')) throw refusal(input);
        return tx.providerAttempts.startAttempt(input);
      }
      if (run.status === 'verifying') {
        // The checks of the claims of the report (spec.md §5.3): the screening of the decision provider and the
        // escalation to the research model read the reserve of the verification. A new call of the writer is the
        // targeted repair of a statement that the checks found. Each other operation is a call of the research.
        const check = input.operation === 'judge' || input.operation === 'analyze';
        if (!check && input.operation !== 'synthesize') throw refusal(input);
        if (!fits(attempts, run, input.reservation.costMicroUsd, check ? 'check' : 'repair')) throw refusal(input);
        return tx.providerAttempts.startAttempt(input);
      }
      const writer = input.operation === 'synthesize';
      if (run.status !== (writer ? 'synthesizing' : 'researching') ||
          !fits(attempts, run, input.reservation.costMicroUsd, writer ? 'writer' : 'research')) throw refusal(input);
      return tx.providerAttempts.startAttempt(input);
    }),
    // The settlement of an attempt takes no lock of the budget: it would change no decision. An admission counts the
    // reservation of a call in flight, and an admission that holds the lock decides before the settlement commits.
    finishAttempt: (id, outcome) => ledger.finishAttempt(id, outcome),
    findResponse: (request) => ledger.findResponse(request),
    // A call that the ledger answered from a stored response made no attempt. Its reservation is a search that did not start.
    releaseReservation: (runId, reservationId) => ledger.releaseSearch(runId, reservationId, now()),
    getAttempt: (id) => ledger.getAttempt(id),
    listAttempts: (id) => ledger.listAttempts(id),
    summarize: (id) => ledger.summarize(id),
  };
}
