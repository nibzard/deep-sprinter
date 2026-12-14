import type { UsageSummary } from '../providers/attempt-ledger';
import { microUsdToUsd } from '../providers/usage';
import type { RunTokenUsage, RunUsage, RunUsageBreakdownItem } from '../service/index';

export function runUsageOf(summary: UsageSummary): Omit<RunUsage, 'sources'> {
  const { inputTokens, outputTokens, cacheReadTokens } = summary;
  const models = new Map<string, RunTokenUsage>();
  for (const usage of summary.byProvider) {
    if (usage.model === undefined) continue;
    const totals = models.get(usage.model) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cacheReadTokens += usage.cacheReadTokens;
    models.set(usage.model, totals);
  }
  const breakdown: RunUsageBreakdownItem[] = summary.byOperation
    .map((entry): RunUsageBreakdownItem => ({
      provider: entry.provider,
      operation: entry.operation,
      ...(entry.model === undefined ? {} : { model: entry.model }),
      attempts: entry.attempts,
      succeeded: entry.succeeded,
      failed: entry.failed,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      reportedCostUsd: microUsdToUsd(entry.reportedCostMicroUsd),
      estimatedCostUsd: microUsdToUsd(entry.reportedCostMicroUsd + entry.estimatedCostMicroUsd),
      uncertainCostUsd: microUsdToUsd(entry.uncertainCostMicroUsd),
      pendingReservationCostUsd: microUsdToUsd(entry.pendingReservationMicroUsd),
    }))
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.uncertainCostUsd - a.uncertainCostUsd || b.attempts - a.attempts);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reportedCostUsd: microUsdToUsd(summary.reportedCostMicroUsd),
    estimatedCostUsd: microUsdToUsd(summary.reportedCostMicroUsd + summary.estimatedCostMicroUsd),
    uncertainCostUsd: microUsdToUsd(summary.uncertainCostMicroUsd),
    pendingReservationCostUsd: microUsdToUsd(summary.pendingReservationMicroUsd),
    models: Object.fromEntries(models),
    ...(breakdown.length === 0 ? {} : { breakdown }),
  };
}
