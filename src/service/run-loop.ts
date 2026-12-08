import type { ReportLimit, ResearchRun } from '../research/runs/index';
import type { ResearchOperations, StoredTask, TaskIntent } from './index';

/**
 * Where the coordinator of a run is on the run row (spec.md §7.1), as the loop sees it. The kernel of the worker
 * (`src/worker`) owns the cursor and stores it in the transaction of the round. The use cases of the service do not
 * read it.
 */
export interface RoundPosition {
  /** The last completion sequence that the round before applied. `outcomes` of the context has each sequence above it. */
  readonly cursor: number;
  /** The number of the wake that the round before stored. It counts the waits of the coordinator of the run. */
  readonly wakeGeneration: number;
  /** The deadline of the current stage, or `null` when the round before set no deadline. */
  readonly deadlineAt: string | null;
}

/** What the research loop reads of an attempt of a provider of the run: its latency, its cost and its requests. */
export interface ResearchAttempt {
  readonly taskId: string;
  readonly provider: string;
  readonly operation: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly durationMs?: number;
  readonly reservation: { readonly requests: number; readonly costMicroUsd: number };
  readonly charge?: { readonly costMicroUsd: number };
}

export interface ResearchDecisionTrace {
  readonly kind: 'initial' | 'follow_up' | 'investigation' | 'stop';
  readonly reason: string;
  readonly branchId?: string;
  readonly questionId?: string;
  readonly round?: number;
  readonly estimatedMs?: number;
  readonly estimatedCostMicroUsd?: number;
  readonly remainingMs?: number;
}

/**
 * What one round of the coordinator of a run sees, and what it can do. The kernel of the worker (`src/worker`) builds
 * the context inside the transaction of the round and calls `RunLoop.round` there (spec.md §7.1, §9).
 *
 * Each member comes from committed state. A round that runs again after a restart makes the same decision, because the
 * operations and the records of the tasks are the state of the run.
 */
export interface RoundContext {
  readonly run: ResearchRun;
  readonly coordinator: RoundPosition;
  /** The tasks that succeeded above the cursor of the round, in the order of their completion. */
  readonly outcomes: readonly StoredTask[];
  /** Each task of the run, in the order of admission. */
  readonly tasks: readonly StoredTask[];
  /** The operations of the service. They commit with the round, or not at all. */
  readonly operations: ResearchOperations;
  /** The time of the round, in UTC milliseconds. */
  readonly now: number;
  /** The attempts of the providers that the run recorded. The loop reads them when it estimates a follow-up. */
  researchAttempts?(): Promise<readonly ResearchAttempt[]>;
  traceResearch?(decision: ResearchDecisionTrace): void;
  /** Writes the intent of a task. A queue receives the task when the round commits. A second call with the same key changes nothing. */
  admit(intent: TaskIntent): Promise<StoredTask>;
  /**
   * Cancels a task that did not end. A task that no worker started gets the state `cancelled`. A task that a worker
   * started keeps its record and loses its task in the queue: its handler ends at its next heartbeat and writes no
   * outcome.
   */
  cancel(taskKey: string): Promise<void>;
}

export type RoundDecision =
  /** The loop starts the next round at once, for example after a change of the status of the run. */
  | { readonly action: 'again' }
  /**
   * The loop waits for a completion or for the end of the wait. The loop wakes at `deadlineAt` even when no task
   * completes. `null` removes the deadline.
   */
  | { readonly action: 'wait'; readonly deadlineAt?: string | null }
  /** The run ended. The coordinator stops. */
  | { readonly action: 'finish' }
  /**
   * The run cannot go on. The kernel fails the run with the reason. `stopReason` names the limit that stopped the
   * report of the run; the kernel writes it as the stop reason of the run.
   */
  | { readonly action: 'fail'; readonly reason: string; readonly stopReason?: ReportLimit };

export interface RunLoop {
  /**
   * Decides one round of a run. The call runs in the transaction of the round: the operations of the context commit
   * with the decision, or not at all. A round is short. It starts no provider call and it waits for nothing.
   */
  round(context: RoundContext): Promise<RoundDecision>;
}
