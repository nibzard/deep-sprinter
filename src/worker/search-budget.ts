import { randomUUID } from 'node:crypto';
import type { BudgetedProviderAttempts, SearchReservation } from '../persistence/postgres/run-budget';
import { ProviderError } from '../providers/errors';
import { searchChargeMicroUsd as exaCost } from '../providers/exa/contract';
import { FIXTURE_PRICES } from '../providers/fixture/adapters';
import { DOCUMENTED_EXA_CONFIGURATION, DOCUMENTED_PARALLEL_CONFIGURATION } from '../providers/index';
import { searchChargeMicroUsd as parallelCost } from '../providers/parallel/contract';
import type { RetrievalCall, RetrievalPolicyOptions } from '../providers/retrieval/index';
import type { WorkerProviderOptions } from './providers';

/** The estimate of one search call. It is the reservation that its adapter records when the call starts. */
function priceOf(call: RetrievalCall, options: WorkerProviderOptions): SearchReservation {
  const { provider, request } = call;
  if (provider === 'parallel' || provider === 'exa') {
    const configuration = provider === 'parallel'
      ? options.parallelConfiguration ?? DOCUMENTED_PARALLEL_CONFIGURATION
      : options.exaConfiguration ?? DOCUMENTED_EXA_CONFIGURATION;
    const { limits, modes, prices } = configuration;
    const model = modes[request.mode ?? 'fast'];
    const results = request.maxResults === undefined ? prices.includedResults : Math.min(request.maxResults, limits.maxResults);
    const costMicroUsd = 'extractPageMicroUsd' in prices
      ? parallelCost(prices, model, results)
      : exaCost(prices, model, results);
    return { provider, model, costMicroUsd };
  }
  return { provider, costMicroUsd: provider === 'fixture' ? FIXTURE_PRICES.searchCallMicroUsd : 0 };
}

/**
 * The hooks of the budget for the retrieval policy of one process: each search reserves its estimate in the ledger
 * before it starts (spec.md §7.2). The ledger refuses the call when the limit of the run admits no such reservation.
 * A search whose answer the ledger keeps reserves nothing: a repeated delivery of the task gets the answer of its
 * first delivery.
 */
export function searchBudgetOf(
  ledger: BudgetedProviderAttempts,
  options: WorkerProviderOptions,
): Pick<RetrievalPolicyOptions, 'reserve' | 'release' | 'stored'> {
  const find = ledger.findResponse;
  return {
    reserve: async (call, context) => {
      const price = priceOf(call, options);
      try {
        return await ledger.reserveSearch({ ...context, reservationId: randomUUID() }, price);
      } catch (cause) {
        if (cause instanceof ProviderError) throw cause;
        throw new ProviderError('ledger_unavailable', {
          provider: call.provider, operation: 'search', sent: false,
          message: `The attempt ledger did not record the reservation, so the adapter did not call the provider: ${describe(cause)}`,
          cause,
        });
      }
    },
    release: ledger.releaseSearch,
    ...(find === undefined ? {} : {
      stored: async (call, context) => {
        const kept = await find({ runId: context.runId, taskId: context.taskId, provider: call.provider, operation: 'search', request: call.request });
        return kept === null ? null : { answeredAtMs: kept.answeredAtMs };
      },
    }),
  };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
