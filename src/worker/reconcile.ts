import { isTerminalStatus, type Id, type ResearchRun } from '../research/runs/index';
import type { PostgresRunStore } from '../persistence/index';
import { createResearchService, identityOf, type ResearchOperations, type StoredTask, type TaskIntent, type TaskState } from '../service/index';
import { WORKER_TASK_TYPES, coordinatorTaskKey, type WorkerTaskType } from './keys';
import { COORDINATOR_QUEUE } from './coordinator';
import type { TaskSpawner, WorkerPools } from './pools';
import { OPERATIONS_CONFIGURATION, type WorkerLog, type WorkerSettings } from './settings';

const ENDED: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];
const NOT_STARTED: readonly TaskState[] = ['intended', 'queued'];
const OPEN_PAGE = 500;
const TASK_PAGE = 5_000;
/** A coordinator task that ended with this result gave the run to its next task. It is not a failure of the coordinator. */
const HANDOVER = 'handover';

/** What the pass decided for one run under the lock of its row. */
interface CoordinatorDecision {
  /** The pass failed the run, because its coordinator ended too many times. */
  readonly failed: boolean;
  /** The coordinator task that the pass admitted, or `null` when it admitted none. */
  readonly task: StoredTask | null;
}

/** What one pass of the reconciler did. Each number counts records. */
export interface Reconciliation {
  /** Intended tasks that the pass put in a queue. */
  dispatched: number;
  /** Open records that the pass closed: their Absurd task can no longer run, or the run ended. */
  failed: number;
  /** Records that the pass cancelled, with their Absurd task. */
  cancelled: number;
  /** Active runs without a coordinator task. The pass admitted a coordinator task for each. */
  coordinators: number;
  /** Active runs whose coordinator ended too many times. The pass failed each run with a reason. */
  failedRuns: number;
}

export interface ReconcilerDependencies {
  readonly store: PostgresRunStore;
  readonly operations: ResearchOperations;
  readonly pools: Pick<WorkerPools, 'spawn' | 'state' | 'cancel'>;
  readonly settings: WorkerSettings;
  readonly log: WorkerLog;
  /** The clock of the worker, in UTC milliseconds. The service that fails a run reads the time of its events from it. */
  readonly now: () => number;
}

function isConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'conflict';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function taskTypeOf(task: StoredTask): WorkerTaskType | null {
  return (WORKER_TASK_TYPES as readonly string[]).includes(task.taskType) ? (task.taskType as WorkerTaskType) : null;
}

/**
 * The first task of the coordinator of a new run (spec.md §4.1). The worker and the API admit it in the transaction
 * that makes the run: the first round starts when the run commits, and it needs no pass of the reconciler.
 */
export function firstCoordinatorTaskOf(run: ResearchRun): TaskIntent {
  return { runId: run.id, taskType: COORDINATOR_QUEUE, taskKey: coordinatorTaskKey(run.id, 1), attempt: 1, input: { generation: 0 } };
}

/**
 * Puts the record in its queue and gives the identifier of the Absurd task. The Absurd task gets the key of the
 * record, so a second call gives the first Absurd task and changes nothing. `pools` is the pools of a worker, or the
 * one queue of the API.
 */
export async function spawnTask(
  deps: { pools: TaskSpawner; settings: Pick<WorkerSettings, 'coordinatorMaxAttempts' | 'jobMaxAttempts'> },
  task: StoredTask,
): Promise<{ taskType: WorkerTaskType; absurdTaskId: string }> {
  const taskType = taskTypeOf(task);
  if (taskType === null) {
    throw new Error(`The task "${task.taskKey}" of run "${task.runId}" has the type "${task.taskType}", and no queue serves it.`);
  }
  const spawned = await deps.pools.spawn(
    taskType,
    { runId: task.runId, taskKey: task.taskKey, attempt: task.attempt },
    { idempotencyKey: task.taskKey, maxAttempts: taskType === COORDINATOR_QUEUE ? deps.settings.coordinatorMaxAttempts : deps.settings.jobMaxAttempts },
  );
  return { taskType, absurdTaskId: spawned.taskID };
}

/** Removes the Absurd task of a record from its queue. A handler that runs the task sees the cancellation at its next heartbeat. */
export async function cancelInQueue(deps: Pick<ReconcilerDependencies, 'pools'>, task: StoredTask): Promise<void> {
  const taskType = taskTypeOf(task);
  if (taskType === null || task.absurdTaskId === null) return;
  await deps.pools.cancel(taskType, task.absurdTaskId);
}

/**
 * Reads the records of an active run and gives it a coordinator task, or fails it, in one transaction that holds the
 * lock of the run row.
 *
 * The list of the runs comes from before the transaction. Another process can have given the run its coordinator task
 * since then, and the run can have ended. The pass reads the records under the lock, so it admits no second coordinator
 * task for a run that has one. Each active run has one coordinator task that did not end.
 *
 * The result is `null` when another writer holds the run row for longer than the wait. The store changed nothing.
 */
async function decideCoordinator(deps: ReconcilerDependencies, runId: Id): Promise<CoordinatorDecision | null> {
  const { store, settings, now } = deps;
  return store.locked(runId, async (tx) => {
    const head = await tx.runs.head(runId);
    if (head === null || isTerminalStatus(head.run.status)) return { failed: false, task: null };
    const coordinators = (await tx.tasks.list(runId, { limit: TASK_PAGE })).filter((task) => task.taskType === COORDINATOR_QUEUE);
    // Another process admitted the coordinator task after the list of the pass, or a coordinator handed the run over.
    if (coordinators.some((task) => !ENDED.includes(task.state))) return { failed: false, task: null };
    // A handover ends a coordinator task in the normal flow of a long run.
    const stopped = coordinators.filter((task) => task.result?.kind !== HANDOVER).length;
    if (stopped >= settings.maxCoordinatorRestarts) {
      // A queued run cannot fail (spec.md §4.1). Its research starts and ends in the same transaction, so the client
      // gets a run that ended with a reason, and not a run that stays in the queue.
      const operations: ResearchOperations = createResearchService({ store: tx, configuration: OPERATIONS_CONFIGURATION, identity: identityOf(now) });
      if (head.run.status === 'queued') await operations.advanceRun(runId, { to: 'researching' });
      await operations.advanceRun(runId, { to: 'failed', reason: `The coordinator of the run ended ${stopped} times before the run ended.` });
      return { failed: true, task: null };
    }
    const segment = coordinators.reduce((highest, task) => Math.max(highest, task.attempt), 0) + 1;
    const { task } = await tx.tasks.admit({
      runId,
      taskType: COORDINATOR_QUEUE,
      taskKey: coordinatorTaskKey(runId, segment),
      attempt: segment,
      // The count of the rounds of the next task of the coordinator starts at the generation that the run stored last.
      input: { generation: (await tx.coordinator.get(runId))?.wakeGeneration ?? 0 },
    });
    return { failed: false, task };
  });
}

/**
 * Puts the queues and the records in agreement. The worker runs it when it starts and then in an interval (spec.md
 * §7.1: "on startup, reconcile orphaned tasks and interrupted state transitions").
 *
 * Each step reads committed state and writes through the store or through the operations of the service. A step is
 * safe to run again, and safe in two processes at the same time: a second call gives the first record or refuses
 * with `conflict`.
 *
 * 1. Intended tasks go to their queue. Each enqueue is outside the transaction of the application write that needs
 *    it, so a process writes the intent of a task in that transaction and spawns the Absurd task after the commit.
 *    The intent and this step take the place of an outbox (spec.md §7.1). A dispatch that fails, or a crash between
 *    the spawn and the record of the dispatch, leaves an intended task, and the next pass sends it. The Absurd task
 *    gets the key of the record, so a repeated spawn gives the first Absurd task.
 * 2. The tasks of a run that ended stop. The record is cancelled, or closed with `run_terminal` when a worker started it.
 * 3. An open record whose Absurd task can no longer run closes with the reason.
 * 4. An active run without a coordinator task gets one. A run whose coordinator ended too many times fails with a reason.
 *    The pass decides and admits in one transaction that holds the lock of the run row, so two processes that read the
 *    same list admit one coordinator task.
 */
export async function reconcile(deps: ReconcilerDependencies): Promise<Reconciliation> {
  const { store, operations, log } = deps;
  const result: Reconciliation = { dispatched: 0, failed: 0, cancelled: 0, coordinators: 0, failedRuns: 0 };
  const report = (step: string, task: StoredTask, error: unknown): void => {
    if (!isConflict(error)) log.warn(`The reconciler could not complete a step.`, { step, runId: task.runId, taskKey: task.taskKey, error: describe(error) });
  };
  const open = await store.tasks.listOpen({ limit: OPEN_PAGE });
  // The intended tasks have a page of their own: the records that are queued or running do not hide an intent that
  // waits for its queue. A record can be in both lists.
  const intended = new Map<string, StoredTask>();
  for (const task of [...open, ...(await store.tasks.listIntended({ limit: OPEN_PAGE }))]) {
    if (task.state === 'intended') intended.set(`${task.runId}\n${task.taskKey}`, task);
  }

  // Each run is read once in the pass.
  const statusOfRun = new Map<Id, boolean>();
  const endedRun = async (runId: Id): Promise<boolean> => {
    const known = statusOfRun.get(runId);
    if (known !== undefined) return known;
    const head = await store.runs.head(runId);
    const ended = head === null || isTerminalStatus(head.run.status);
    statusOfRun.set(runId, ended);
    return ended;
  };

  // 1. Intended tasks. A task of a run that ended goes to no queue: the next step cancels it.
  const tracked: StoredTask[] = open.filter((task) => task.state !== 'intended');
  for (const task of intended.values()) {
    if (await endedRun(task.runId)) {
      tracked.push(task);
      continue;
    }
    try {
      const spawned = await spawnTask(deps, task);
      const { task: dispatched, changed } = await store.tasks.recordDispatch(task.runId, task.taskKey, {
        queueName: spawned.taskType,
        absurdTaskId: spawned.absurdTaskId,
      });
      tracked.push(dispatched);
      // Two passes that read the same intent get the same Absurd task. The pass that finds the record dispatched changes nothing.
      if (changed) result.dispatched += 1;
    } catch (error) {
      report('dispatch', task, error);
    }
  }

  // 2. Runs that ended.
  const active: StoredTask[] = [];
  for (const task of tracked) {
    if (!(await endedRun(task.runId))) {
      active.push(task);
      continue;
    }
    try {
      if (NOT_STARTED.includes(task.state)) {
        await store.tasks.cancel(task.runId, task.taskKey);
        result.cancelled += 1;
      } else {
        await operations.endTask(task.runId, task.taskKey, { ok: false, error: { code: 'run_terminal' } });
        result.failed += 1;
      }
      await cancelInQueue(deps, task);
    } catch (error) {
      report('ended-run', task, error);
    }
  }

  // 3. Open records of active runs: can the Absurd task still run?
  for (const task of active) {
    const taskType = taskTypeOf(task);
    if (taskType === null || task.absurdTaskId === null) continue;
    try {
      const state = await deps.pools.state(taskType, task.absurdTaskId);
      // A missing or failed Absurd task leaves work that a new attempt can do. A cancellation is a decision.
      const reason: Readonly<Record<string, unknown>> | null =
        state === null
          ? { code: 'queue_task_missing', retryable: true }
          : state.state === 'failed'
            ? { code: 'queue_task_failed', retryable: true }
            : state.state === 'cancelled'
              ? { code: 'cancelled', retryable: false }
              : state.state === 'completed'
                ? { code: 'no_outcome', retryable: true }
                : null;
      if (reason === null) continue;
      await operations.endTask(task.runId, task.taskKey, { ok: false, error: reason });
      result.failed += 1;
    } catch (error) {
      report('orphan', task, error);
    }
  }

  // 4. Active runs without a coordinator task. The queues change after the transaction of the decision. A crash
  //    before the dispatch leaves an intended task, and the first step of the next pass sends it.
  for (const runId of await store.coordinator.withoutCoordinator({ limit: OPEN_PAGE })) {
    try {
      // `null`: another writer holds the run row for longer than the wait. The next pass reads the run again.
      const decision = await decideCoordinator(deps, runId);
      if (decision === null) continue;
      if (decision.failed) {
        result.failedRuns += 1;
        continue;
      }
      if (decision.task === null) continue;
      const spawned = await spawnTask(deps, decision.task);
      await store.tasks.markDispatched(runId, decision.task.taskKey, { queueName: spawned.taskType, absurdTaskId: spawned.absurdTaskId });
      result.coordinators += 1;
    } catch (error) {
      if (!isConflict(error)) log.warn('The reconciler could not start a coordinator task.', { runId, error: describe(error) });
    }
  }
  return result;
}
