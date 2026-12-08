import {
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  type RetrievalConfiguration,
} from '../providers/index';
import { finalizationReserveOf, type QueryPurpose, type ResearchRun } from '../research/runs/index';
import type { RoundContext, ResearchAttempt } from '../service/run-loop';
import type { StoredTask } from '../service/index';
import { BRANCH_SEARCH_CONCURRENCY, type WorkerProviders } from './jobs';

export type SearchProviders = Readonly<Record<QueryPurpose, string>>;

export function searchProvidersOf({ retrieval }: WorkerProviders, configuration?: RetrievalConfiguration): SearchProviders {
  const { complementary, default: primary } = retrieval;
  const { purposes } = configuration ?? (complementary === undefined ? ONE_PROVIDER_RETRIEVAL_CONFIGURATION : DOCUMENTED_RETRIEVAL_CONFIGURATION);
  const provider = (purpose: QueryPurpose) => purposes[purpose] === 'complementary' ? complementary?.name ?? primary.name : primary.name;
  return { broad: provider('broad'), semantic: provider('semantic'), niche: provider('niche'), independent: provider('independent') };
}

type SearchMode = 'fast' | 'deep';

function searchModeOf(task: StoredTask | undefined): SearchMode {
  return task?.input?.gap === undefined || task.input.searchMode === 'fast' ? 'fast' : 'deep';
}

export interface WorkEstimate {
  readonly latencyMs: number;
  readonly costMicroUsd: number;
  /** The time from which the searches of the work can pass. It is later than `now` when a provider refused a search and stated a delay. */
  readonly readyAt: number;
}

const OPEN_STATES = ['intended', 'queued', 'running'];

export function taskOpen(task: StoredTask): boolean {
  return OPEN_STATES.includes(task.state);
}

/** The wait after a search that a provider refused with `rate_limited` when the refusal states no delay. */
export const RATE_LIMIT_WAIT_MS = 1_000;

type ErrorRecord = Readonly<Record<string, unknown>>;

/** The delay that a `rate_limited` refusal states, or the default wait. `undefined` when the error is no such refusal. */
export function rateLimitWaitOf(error: ErrorRecord | undefined): number | undefined {
  if (error?.code !== 'rate_limited') return undefined;
  const stated = error.retryAfterMs;
  return typeof stated === 'number' && Number.isFinite(stated) ? Math.max(0, stated) : RATE_LIMIT_WAIT_MS;
}

/** The errors of the queries of a branch task that failed, as the result of the task states them. */
function queryFailuresOf(value: unknown): ErrorRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const error = (item as { error?: unknown } | null)?.error;
    return typeof error === 'object' && error !== null ? [error as ErrorRecord] : [];
  });
}

/**
 * The time from which a search of `provider` has a chance to pass. The run has no limiter of a provider (spec.md §4.6:
 * the limit of the rate of the calls to a provider is the work of a later task). The run reads what it measured: a
 * branch task that ended with a query that the provider refused with `rate_limited` holds the searches of that provider
 * until the delay that the provider stated ends. The task states the queries that failed in `failedQueries`, and it
 * fails with the refusal when each query failed.
 */
export function rateLimitUntil(provider: string | undefined, tasks: readonly StoredTask[]): number {
  let until = 0;
  for (const task of tasks) {
    if (task.taskType !== 'research.branch' || task.completedAt === null) continue;
    const errors: (ErrorRecord | null)[] = [task.error, ...queryFailuresOf(task.result?.failedQueries)];
    for (const error of errors) {
      if (provider !== undefined && error?.provider !== provider) continue;
      const wait = rateLimitWaitOf(error ?? undefined);
      if (wait !== undefined) until = Math.max(until, Date.parse(task.completedAt) + wait);
    }
  }
  return until;
}

/**
 * The estimate of one search before the run has a measurement, by provider and mode: its latency in milliseconds and
 * its cost in micro-dollars. The costs follow the documented prices of the modes of Parallel and of Exa (T021, T036).
 * `fixture` and `local_corpus` are the providers of the offline modes. The other values are proposed defaults.
 */
const SEARCH_ESTIMATE = {
  parallel: { fast: [600, 1_000], deep: [1_500, 5_000] },
  exa: { fast: [1_000, 7_000], deep: [4_000, 12_000] },
  local_corpus: { fast: [100, 0], deep: [100, 0] },
  fixture: { fast: [100, 1_000], deep: [100, 1_000] },
  other: { fast: [800, 1_000], deep: [1_500, 5_000] },
} as const;
const CLAIMS_ESTIMATE = [500, 3_000] as const;
const ANALYSIS_ESTIMATE = [350, 1_500] as const;
const QUEUE_ESTIMATE_MS = 150;

function estimateFor(provider: string | undefined, mode: SearchMode) {
  const name = provider as keyof typeof SEARCH_ESTIMATE;
  return (Object.hasOwn(SEARCH_ESTIMATE, name) ? SEARCH_ESTIMATE[name] : SEARCH_ESTIMATE.other)[mode];
}

function median(values: readonly number[], estimate: number): number {
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? estimate;
}

function measured(samples: readonly ResearchAttempt[], estimate: readonly [number, number]): [number, number] {
  return [
    median(samples.flatMap(({ durationMs }) => durationMs === undefined ? [] : [durationMs]), estimate[0]),
    median(samples.flatMap(({ charge }) => charge === undefined ? [] : [charge.costMicroUsd]), estimate[1]),
  ];
}

function providerCost(attempt: ResearchAttempt): number {
  return attempt.charge?.costMicroUsd ?? attempt.reservation.costMicroUsd;
}

function researchSpendOf(run: ResearchRun): number {
  const { writerCostUsd, verificationCostUsd } = finalizationReserveOf(run);
  return Math.round((run.configuration.limits.maxCostUsd - writerCostUsd - verificationCostUsd) * 1_000_000);
}

/**
 * What the research of a run spent and stated, and what a new branch task needs. The estimates come from the attempts
 * of the run that succeeded; the run has no measurement of an operation before its first success (spec.md §4.6:
 * "Estimate latency and cost from measured provider telemetry").
 */
export function researchAdmission(
  context: Pick<RoundContext, 'run' | 'tasks'>,
  attempts: readonly ResearchAttempt[],
  providers?: SearchProviders,
) {
  const { run, tasks } = context;
  const branches = tasks.filter((task) => task.taskType === 'research.branch');
  const byTask = new Map(
    branches.map((task) => [task.taskKey.length <= 128 ? task.taskKey : `${task.taskType}:${task.id}`, task]),
  );
  const settled = attempts.filter((attempt) => attempt.status === 'succeeded');
  const search = settled.filter((attempt) => attempt.operation === 'search');
  const queueMs = median(branches.flatMap(({ startedAt, createdAt }) =>
    startedAt === null ? [] : [Math.max(0, Date.parse(startedAt) - Date.parse(createdAt))]), QUEUE_ESTIMATE_MS);
  const [claimsMs, claimsCost] = measured(settled.filter((attempt) => attempt.operation === 'extract_claims'), CLAIMS_ESTIMATE);
  const [analysisMs, analysisCost] = measured(settled.filter((attempt) => attempt.operation === 'analyze'), ANALYSIS_ESTIMATE);
  const limited = new Map<string | undefined, number>();

  function estimate(purposes: readonly QueryPurpose[], mode: SearchMode): WorkEstimate {
    const searches = purposes.map((purpose) => {
      const provider = providers?.[purpose];
      const related = search.filter((attempt) => provider === undefined || attempt.provider === provider);
      const samples = related.filter((attempt) => searchModeOf(byTask.get(attempt.taskId)) === mode);
      const [latencyMs, costMicroUsd] = measured(samples, estimateFor(provider, mode));
      if (!limited.has(provider)) limited.set(provider, rateLimitUntil(provider, tasks));
      return { latencyMs, costMicroUsd, readyAt: limited.get(provider)! };
    });
    let latencyMs = queueMs + claimsMs + analysisMs;
    for (let index = 0; index < searches.length; index += BRANCH_SEARCH_CONCURRENCY) {
      latencyMs += Math.max(...searches.slice(index, index + BRANCH_SEARCH_CONCURRENCY).map((item) => item.latencyMs));
    }
    const costMicroUsd = claimsCost + analysisCost + searches.reduce((sum, item) => sum + item.costMicroUsd, 0);
    const readyAt = Math.max(0, ...searches.map((item) => item.readyAt));
    return { latencyMs: Math.max(1, latencyMs), costMicroUsd, readyAt };
  }

  let spend = attempts.reduce((sum, attempt) => sum + providerCost(attempt), 0);
  let requests = attempts.reduce((sum, attempt) => sum + (attempt.operation === 'search' ? attempt.reservation.requests : 0), 0);
  for (const [taskId, task] of byTask) {
    if (!taskOpen(task) || !Array.isArray(task.input?.queries)) continue;
    const tracked = attempts.filter((attempt) => attempt.taskId === taskId);
    const searches = tracked.filter((attempt) => attempt.operation === 'search').length;
    const outstanding = task.input.queries.length - searches;
    if (outstanding > 0) {
      const mode = searchModeOf(task);
      const purposes = Array.isArray(task.input.queryPurposes) ? task.input.queryPurposes as QueryPurpose[] : [];
      const untracked = Array.from({ length: outstanding }, (_, index) => purposes[searches + index] ?? 'broad' as const);
      spend += untracked
        .reduce((sum, purpose) => sum + estimate([purpose], mode).costMicroUsd - claimsCost - analysisCost, 0);
      requests += outstanding;
    }
    if (!tracked.some((attempt) => attempt.operation === 'extract_claims')) spend += claimsCost;
    if (task.input.speculative !== true && !tracked.some((attempt) => attempt.operation === 'analyze')) spend += analysisCost;
  }

  return {
    estimate,
    requestRoom: () => Math.max(0, run.configuration.limits.maxSearchRequests - requests),
    fits: ({ costMicroUsd }: WorkEstimate) => spend + costMicroUsd <= researchSpendOf(run),
    add: ({ costMicroUsd }: WorkEstimate, queryCount: number) => {
      spend += costMicroUsd;
      requests += queryCount;
    },
  };
}
