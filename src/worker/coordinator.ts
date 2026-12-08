import { setTimeout as sleep } from 'node:timers/promises';
import { CancelledTask, FailedTask, TimeoutError, type TaskContext } from 'absurd-sdk';
import { isTerminalStatus } from '../research/runs/index';
import { GuardedValueError, wakeEventName, type CoordinatorState, type PostgresRunStore } from '../persistence/index';
import {
  ServiceError,
  createResearchService,
  identityOf,
  type ResearchOperations,
  type RoundDecision,
  type RunLoop,
  type StoredTask,
  type TaskIntent,
} from '../service/index';
import type { ResearchDecisionTrace } from '../service/run-loop';
import { coordinatorTaskKey } from './keys';
import { Lease } from './lease';
import type { TaskParameters } from './pools';
import { OPERATIONS_CONFIGURATION, type WorkerLog, type WorkerSettings } from './settings';

/**
 * How one invocation of the coordinator ended. Each result is the outcome of its record.
 * - `finished`: the run ended.
 * - `terminal`: the run had a terminal status when the invocation started.
 * - `handover`: the invocation admitted the next task of the coordinator.
 *
 * An invocation that lost the epoch returns `{ kind: 'stale' }` and writes nothing. An invocation that lost its claim,
 * or whose task Absurd cancelled, gives the error of Absurd to Absurd and writes nothing.
 */
export type CoordinatorResult = { readonly kind: 'finished' | 'terminal' } | { readonly kind: 'handover'; readonly segment: number };

/** The answer of an invocation that lost the epoch of the run. It writes nothing, and it is no outcome of a record. */
export interface StaleInvocation {
  readonly kind: 'stale';
}

export const COORDINATOR_QUEUE = 'research.run';

const OUTCOME_PAGE = 500;
const TASK_PAGE = 5_000;
/**
 * The least time to the deadline of a wait for which the invocation waits for the event of its generation. The timeout
 * of `awaitEvent` is in whole seconds. A deadline that is nearer uses the timer of the run, and no event of a task
 * that ends wakes the invocation before that timer ends.
 */
export const EVENT_WAIT_MIN_MS = 1_000;

/** The passes with which the invocation waits for the lock of the run row, as in the spike (T005). */
const LOCK_PASSES = 400;
const LOCK_RETRY_MS = 100;
const TOO_MANY_ROUNDS_MS = 50;

/** What the invocation does after a round. */
type RoundPlan =
  | { readonly kind: 'stale' | 'terminal' | 'finished' }
  | { readonly kind: 'handover'; readonly segment: number }
  /** The invocation starts the next round. `wait` is the wake that it waits for before the round, or `null`. */
  | { readonly kind: 'continue'; readonly wait: { readonly generation: number; readonly deadlineAt: string | null } | null };

export interface CoordinatorDependencies {
  /** The store of the system on PostgreSQL. The kernel reads and writes the cursor of the coordinator on the run row. */
  readonly store: PostgresRunStore;
  readonly loop: RunLoop;
  readonly settings: WorkerSettings;
  readonly log: WorkerLog;
  /** The clock of the waits and of each round, in UTC milliseconds. */
  readonly now: () => number;
  /** Puts a task that a round admitted in its queue. It runs after the round commits. */
  readonly dispatch: (task: StoredTask) => Promise<void>;
  /** Removes a task that a round cancelled from its queue. It runs after the round commits. */
  readonly cancel: (task: StoredTask) => Promise<void>;
}

function isConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'conflict';
}

/**
 * Makes the handler of `research.run`: the coordinator of one run (spec.md §7.1, §9). The handler is the kernel that
 * T005 proved. The decisions are the work of the `RunLoop`.
 *
 * 1. The invocation takes the epoch of the run in one transaction. It sends the heartbeat of its claim before that
 *    transaction commits. A round writes only while the run row has the epoch of the invocation.
 * 2. A round runs in one transaction: it locks the run row, reads the completions above its cursor and the records of
 *    the tasks, calls the loop, and stores the cursor and the next wake generation. The round that ends the run ends
 *    the record of this task in the same transaction.
 * 3. The invocation waits for the lock of the run row a short time, for the epoch and for each round. The statement
 *    that reaches the end of that time ends with a typed error, and the invocation tries again a bounded number of
 *    times. The writers of a run can hold the row for longer than that time, one after the other.
 * 4. Each heartbeat of the invocation goes through the client of the queue of the coordinator. That client has
 *    connections of its own, so a heartbeat never waits for a connection of the pool of the worker. A round holds one
 *    of them, and the writers of the run can hold each other one of them while they wait for the row.
 * 5. The invocation waits for the event of the generation. A task that ends emits that event in the transaction of
 *    its outcome. The timeout of the wait wakes the invocation also when no task ends. A wait that finds no event
 *    ends the invocation: Absurd starts the handler again at the event or at the end of the timeout. Each start takes
 *    the epoch and runs its round from the committed state.
 * 6. After a fixed number of rounds of one task of the coordinator, the wait of a round admits the next task of the
 *    coordinator. The count starts at the generation that the admission of the task stored, so that each new start of
 *    the handler goes on with it. Each claim of a task loads each checkpoint of that task, and each wait adds one.
 */
export function createCoordinatorHandler(deps: CoordinatorDependencies): (params: TaskParameters, ctx: TaskContext) => Promise<CoordinatorResult | StaleInvocation> {
  const { store, loop, settings, log, now } = deps;
  const heartbeatMs = Math.max(250, (settings.claimTimeoutSeconds * 1_000) / 2);

  return async (params: TaskParameters, ctx: TaskContext): Promise<CoordinatorResult | StaleInvocation> => {
    const { runId, taskKey, attempt } = params;
    // The services of the invocation read the clock of the worker: the time of each record that they write comes from it.
    const operations: ResearchOperations = createResearchService({ store, configuration: OPERATIONS_CONFIGURATION, identity: identityOf(now) });
    const lease = new Lease(ctx, heartbeatMs, (message) => log.warn(message, { runId, taskKey }));
    const end = async (plan: Exclude<RoundPlan, { kind: 'continue' }>): Promise<CoordinatorResult | StaleInvocation> => {
      // Another invocation has the epoch. Its record is open, so this invocation writes no outcome.
      if (plan.kind === 'stale') return { kind: 'stale' };
      const result: CoordinatorResult = plan.kind === 'handover' ? { kind: 'handover', segment: plan.segment } : { kind: plan.kind };
      // A round that ended the run ended the record of this task in its transaction.
      if (plan.kind !== 'finished') {
        try {
          await operations.endTask(runId, taskKey, { ok: true, result: { ...result } });
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
      }
      return result;
    };

    try {
      // Absurd gave the claim to this invocation. The heartbeats keep it while the invocation works. The first one
      // proves that the invocation still has its claim, also when Absurd gave the task again after a lost claim.
      await lease.start();
      // The generation at the admission of this task is where the count of the rounds of a handover starts. A record
      // without a generation counts from the start of the run.
      let firstGeneration = 0;
      // The record of this task. A task that ended belongs to an invocation that came before: this one does nothing.
      try {
        const record = await operations.startTask(runId, taskKey, { queueName: COORDINATOR_QUEUE, absurdTaskId: ctx.taskID });
        // `queued` and `running` are the states of a task that Absurd gives again after a lost claim.
        if (record.state !== 'queued' && record.state !== 'running') return { kind: 'stale' };
        if (typeof record.input?.generation === 'number') firstGeneration = record.input.generation;
      } catch (error) {
        if (error instanceof ServiceError && error.code === 'run_terminal') {
          try {
            await operations.endTask(runId, taskKey, { ok: false, error: { code: 'run_terminal' } });
          } catch (refusal) {
            if (!isConflict(refusal)) throw refusal;
          }
          return { kind: 'terminal' };
        }
        if (error instanceof ServiceError && error.code === 'not_found') return { kind: 'stale' };
        throw error;
      }
      // The record was written after a wait for the lock of the run row. The claim can have ended during that wait.
      lease.assertAlive();

      /**
       * Takes the lock of the run row for `attempt`. The store waits a short time for that lock: when another writer
       * held it for longer, `attempt` gives `null` and the store changed nothing. The writers of a run can hold the row
       * for longer than that time, one after the other, so the invocation tries again a bounded number of times. It
       * stops at once when its claim ends or when Absurd cancels its task.
       */
      const withRowLock = async <T>(attempt: () => Promise<T | null>, step: string): Promise<T> => {
        let result: T | null = null;
        for (let pass = 0; pass < LOCK_PASSES && result === null; pass += 1) {
          lease.assertAlive();
          if (pass > 0) await sleep(LOCK_RETRY_MS);
          result = await attempt();
        }
        if (result === null) throw new Error(`The coordinator of run "${runId}" did not get the lock of the run row${step}.`);
        return result;
      };

      // The fence. The statement of the epoch and the heartbeat of the claim commit together, and each writer of the run
      // row holds it for a short time.
      let entry: CoordinatorState;
      try {
        entry = await withRowLock(() => store.coordinator.take(runId, () => ctx.heartbeat()), '');
      } catch (error) {
        // The run does not exist any more.
        if ((error as { code?: unknown } | null)?.code !== 'not_found') throw error;
        return { kind: 'stale' };
      }

      const round = async (epoch: number): Promise<RoundPlan> => {
        const admitted: StoredTask[] = [];
        const cancelled: StoredTask[] = [];
        const admit = async (tx: PostgresRunStore, intent: TaskIntent): Promise<StoredTask> => {
          const { task } = await tx.tasks.admit(intent);
          if (!admitted.some((known) => known.taskKey === task.taskKey)) admitted.push(task);
          return task;
        };
        // Each new round admits the same refused input (spec.md §11), so the run ends here with the cause of the refusal.
        const guarded: RunLoop = {
          round: (context) =>
            loop.round(context).catch((error: unknown): RoundDecision => {
              if (!(error instanceof GuardedValueError)) throw error;
              // The tasks that the round admitted before the refusal go to no queue. The reconciler cancels their records.
              admitted.length = 0;
              return { action: 'fail', reason: `The store refused the input of a task of the run. ${error.message}` };
            }),
        };
        // The store takes the lock of the run row before it calls this work, and the transaction of the work keeps it.
        const work = async (tx: PostgresRunStore): Promise<RoundPlan> => {
          const view = await tx.runs.lock(runId);
          const current = await tx.coordinator.get(runId);
          // The lock of the run row and the read of the cursor are in one transaction: another invocation of the
          // coordinator cannot change the epoch after this read.
          if (current === null || current.epoch !== epoch) return { kind: 'stale' } as RoundPlan;
          if (isTerminalStatus(view.run.status)) {
            if (current.status === 'active') await tx.coordinator.set(runId, { status: 'completed', deadlineAt: null });
            return { kind: 'terminal' } as RoundPlan;
          }
          const outcomes = await tx.tasks.listSucceededAfter(runId, current.cursor, OUTCOME_PAGE);
          const tasks = await tx.tasks.list(runId, { limit: TASK_PAGE });
          // The service of the round reads the clock of the worker, as the service of the handler does.
          const roundOperations: ResearchOperations = createResearchService({ store: tx, configuration: OPERATIONS_CONFIGURATION, identity: identityOf(now) });
          const at = now();
          const researchTrace = new Map<string, ResearchDecisionTrace>();
          const decision: RoundDecision = await guarded.round({
            run: view.run,
            coordinator: current,
            outcomes,
            tasks,
            operations: roundOperations,
            now: at,
            // The attempts of the providers that the run recorded: the loop estimates a follow-up with them.
            researchAttempts: () => tx.listProviderAttempts(runId),
            traceResearch: (trace) => {
              const { kind, branchId, questionId, round, reason } = trace;
              researchTrace.set(JSON.stringify([kind, branchId, questionId, round, reason]), trace);
            },
            admit: (intent) => admit(tx, intent),
            cancel: async (taskKeyOf) => {
              try {
                cancelled.push(await tx.tasks.cancel(runId, taskKeyOf));
              } catch (error) {
                if (!isConflict(error)) throw error;
                // A worker started the task and it did not end. Its record stays as it is. The queue gets the
                // cancellation after the commit: the handler of the task ends at its next heartbeat and writes no
                // outcome, and the reconciler closes the record. Evidence that the task recorded stays for the diagnostics.
                const started = await tx.tasks.get(runId, taskKeyOf);
                if (started !== null && started.state === 'running') cancelled.push(started);
              }
            },
          });
          await tx.recordResearchRound(runId, current.wakeGeneration, at, [...researchTrace.values()]);
          // The heartbeat is the last statement before the commit. Its statement needs a connection of the pool of its
          // own, so it never waits for a connection of the pool of the worker. A process that paused lost its claim:
          // the run is then cancelled or failed, the heartbeat refuses, and the round changes nothing.
          const commit = async (value: RoundPlan): Promise<RoundPlan> => {
            await ctx.heartbeat();
            return value;
          };
          const cursor = outcomes.reduce((highest, task) => Math.max(highest, task.resultSeq ?? 0), current.cursor);
          const nextGeneration = current.wakeGeneration + 1;
          // The record of this task ends with the run, in this transaction. After the commit, each open record of a run
          // that ended belongs to the reconciler, which closes it with `run_terminal`.
          if (decision.action === 'finish' || decision.action === 'fail') {
            await roundOperations.endTask(runId, taskKey, { ok: true, result: { kind: 'finished' } });
          }
          if (decision.action === 'finish') {
            await tx.coordinator.set(runId, { cursor, status: 'completed', deadlineAt: null });
            return commit({ kind: 'finished' });
          }
          if (decision.action === 'fail') {
            await roundOperations.advanceRun(runId, { to: 'failed', reason: decision.reason, ...(decision.stopReason === undefined ? {} : { stopReason: decision.stopReason }) });
            await tx.coordinator.set(runId, { cursor, status: 'completed', deadlineAt: null });
            return commit({ kind: 'finished' });
          }
          const deadlineAt = decision.action === 'wait' && 'deadlineAt' in decision ? decision.deadlineAt : current.deadlineAt;
          const waits = current.wakeGeneration - firstGeneration;
          if (decision.action === 'wait' && waits >= settings.handoverWaits) {
            // The continuation: the next task of the coordinator and this round commit together. Each admission of a
            // task of the coordinator stores its segment as the number of its attempt. A start of this task after a
            // crash that followed that commit admits the same task again: the key gives the stored record.
            const nextSegment = attempt + 1;
            await admit(tx, { runId, taskType: COORDINATOR_QUEUE, taskKey: coordinatorTaskKey(runId, nextSegment), attempt: nextSegment, input: { generation: nextGeneration } });
            await tx.coordinator.set(runId, { cursor, wakeGeneration: nextGeneration, deadlineAt });
            return commit({ kind: 'handover', segment: nextSegment });
          }
          await tx.coordinator.set(runId, { cursor, wakeGeneration: nextGeneration, ...(decision.action === 'wait' && 'deadlineAt' in decision ? { deadlineAt } : {}) });
          return commit(decision.action === 'wait' ? { kind: 'continue', wait: { generation: nextGeneration, deadlineAt: deadlineAt ?? null } } : { kind: 'continue', wait: null });
        };
        // The statement of the lock ends with a typed error when another writer holds the row for longer than its wait,
        // and the transaction of that pass changed nothing. The next pass collects the tasks of its own transaction.
        const plan = await withRowLock(() => {
          admitted.length = 0;
          cancelled.length = 0;
          return store.locked(runId, work);
        }, ' for a round');
        // The queues change after the commit. A crash before this point leaves an intended task, and the reconciler sends it.
        await Promise.all(admitted.map((task) => deps.dispatch(task).catch((error) => log.error('The coordinator did not put a task in its queue.', { runId, taskKey: task.taskKey, error: error instanceof Error ? error.message : String(error) }))));
        await Promise.all(cancelled.map((task) => deps.cancel(task).catch((error) => log.warn('The coordinator did not cancel a task in its queue.', { runId, taskKey: task.taskKey, error: error instanceof Error ? error.message : String(error) }))));
        return plan;
      };

      /**
       * Waits for the wake. The answer tells whether the invocation waited. A wake that is not there ends the
       * invocation with the error of the SDK: Absurd starts the handler again at the wake.
       */
      const wait = async (wake: { generation: number; deadlineAt: string | null }): Promise<boolean> => {
        // The stage deadline wakes the coordinator even when no task ends.
        const remainingMs = wake.deadlineAt === null ? settings.idleWakeMs : Math.min(settings.idleWakeMs, Date.parse(wake.deadlineAt) - now());
        if (remainingMs >= EVENT_WAIT_MIN_MS) {
          try {
            await ctx.awaitEvent(wakeEventName(runId, wake.generation), { timeout: Math.floor(remainingMs / EVENT_WAIT_MIN_MS) });
          } catch (error) {
            // The timeout ended. The next round reads the state of the run.
            if (!(error instanceof TimeoutError)) throw error;
          }
          return true;
        }
        // The timeout is in whole seconds. A last wait below one second uses the timer of the run.
        if (remainingMs > 0) {
          // The timer ends the invocation in the same way as an event that is not there.
          await ctx.sleepUntil(`deadline:${runId}:${wake.generation}`, new Date(now() + remainingMs + 5));
          return true;
        }
        // The time of the deadline passed before the round committed.
        return false;
      };

      let roundsWithoutWait = 0;
      for (;;) {
        const plan = await round(entry.epoch);
        if (plan.kind !== 'continue') return end(plan);
        const waited = plan.wait === null ? false : await wait(plan.wait);
        roundsWithoutWait = waited ? 0 : roundsWithoutWait + 1;
        if (roundsWithoutWait > settings.maxRoundsWithoutWait) {
          // A loop that asks for a new round each time must not run without end.
          await sleep(TOO_MANY_ROUNDS_MS);
          roundsWithoutWait = 0;
        }
      }
    } catch (error) {
      // Absurd cancelled the task, or the claim ended and the task has another worker. This invocation wrote nothing.
      // The error goes back to Absurd, which then neither completes the task nor fails it.
      if (error instanceof CancelledTask || error instanceof FailedTask) {
        log.warn('The coordinator lost its claim, or Absurd cancelled its task.', { runId, taskKey, cause: error instanceof CancelledTask ? 'cancelled' : 'claim_ended' });
      }
      throw error;
    } finally {
      // A run that sleeps has no claim. A wait ends the invocation, so the heartbeats stop with it.
      await lease.stop();
    }
  };
}
