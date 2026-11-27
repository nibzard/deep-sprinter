import type { TaskContext } from "absurd-sdk";
import type pg from "pg";
import { commitResult, type Protocol } from "./store";

export interface WorkerParams {
  runId: string;
  index: number;
  delayMs: number;
  value: number;
}

/**
 * Creates the worker task handler.
 *
 * The worker sleeps in Absurd, so it holds no worker slot. It then commits its result and the
 * completion signal in one transaction, inside a step. A retry after a crash before the step
 * checkpoint finds the result and does not signal again.
 */
export function createWorkerHandler(pool: pg.Pool, protocol: Protocol) {
  return async (params: WorkerParams, ctx: TaskContext): Promise<{ outcome: string }> => {
    if (params.delayMs > 0) await ctx.sleepFor("work-delay", params.delayMs / 1000);
    const outcome = await ctx.step("commit-result", () =>
      commitResult(pool, { runId: params.runId, resultId: `result:${params.index}`, workerIndex: params.index, value: params.value }, protocol),
    );
    return { outcome };
  };
}
