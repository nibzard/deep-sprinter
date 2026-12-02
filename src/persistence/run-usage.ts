import type { UsageSummary } from '../providers/attempt-ledger';
import { microUsdToUsd } from '../providers/usage';
import type { RunTokenUsage, RunUsage } from '../service/index';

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
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reportedCostUsd: microUsdToUsd(summary.reportedCostMicroUsd),
    estimatedCostUsd: microUsdToUsd(summary.reportedCostMicroUsd + summary.estimatedCostMicroUsd),
    uncertainCostUsd: microUsdToUsd(summary.uncertainCostMicroUsd),
    pendingReservationCostUsd: microUsdToUsd(summary.pendingReservationMicroUsd),
    models: Object.fromEntries(models),
  };
}
