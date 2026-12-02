import type { CoverageEntry } from '../research/evidence/index';
import { isTerminalStatus, type ResearchRun, type RunLifecycleStatus } from '../research/runs/index';
import type { RunCoverage, RunStats, RunTimings, RunUsage } from './index';

export const EMPTY_STATS: RunStats = Object.freeze({ activeBranches: 0, sourcesExamined: 0, findings: 0 });

export const EMPTY_USAGE: Omit<RunUsage, 'sources'> = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  reportedCostUsd: 0,
  estimatedCostUsd: 0,
  uncertainCostUsd: 0,
  pendingReservationCostUsd: 0,
  models: Object.freeze({}),
});

export function coverageOf(entries: readonly CoverageEntry[], requiredQuestions: number): RunCoverage {
  const counts = { requiredQuestions, covered: 0, partial: 0, missing: requiredQuestions - entries.length };
  for (const entry of entries) counts[entry.state] += 1;
  return counts;
}

/** The stages of a run after `queued`. A store keeps the time at which a run enters each of them. */
export const STAMPED_STAGES = ['researching', 'synthesizing', 'verifying'] as const;
const STAGES = ['queued', ...STAMPED_STAGES] as const;

/**
 * The times at which a run entered its stages. A run that is in a stage without a time entered that stage before the
 * store kept times: the time of its last change is then the start of the stage.
 */
export function startsOf(stamped: RunTimings, status: RunLifecycleStatus, updatedAt: number): RunTimings {
  const stage = (STAMPED_STAGES as readonly string[]).includes(status) ? (status as keyof RunTimings) : undefined;
  return stage === undefined || stamped[stage] !== undefined ? stamped : { ...stamped, [stage]: updatedAt };
}

/**
 * The time that each stage of the run took, in milliseconds. A stage in course follows the clock. After a terminal
 * status, each stage ends where the next starts, and the last one ends at the last change of the run.
 */
export function timingsOf(starts: RunTimings, status: RunLifecycleStatus, createdAt: number, updatedAt: number, now: number): RunTimings {
  const end = isTerminalStatus(status) ? updatedAt : now;
  const stages = { ...starts, queued: createdAt };
  const timings: RunTimings = {};
  let next = end;
  for (const stage of [...STAGES].reverse()) {
    const start = stages[stage];
    if (start === undefined) continue;
    timings[stage] = Math.max(0, next - start);
    next = start;
  }
  return timings;
}

/** The end of the time limit of the run, in the form of `Date.toISOString()`. It is `null` until the run starts. */
export function deadlineOf(run: ResearchRun): string | null {
  if (run.status === 'queued') return null;
  return new Date(Date.parse(run.createdAt) + run.configuration.limits.maxWallClockMs).toISOString();
}
