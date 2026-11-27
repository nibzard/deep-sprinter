/** One Absurd client serves one queue. The coordinator and the workers use different queues. */
export const COORDINATOR_TASK = "spike.coordinate";
export const COORDINATOR_LOOP_TASK = "spike.coordinate.loop";
export const WORKER_TASK = "spike.work";

/** Lease of a claimed run in seconds. A crashed task waits this long before its retry starts. */
export const CLAIM_TIMEOUT_SECONDS = 2;
export const POLL_INTERVAL_SECONDS = 0.1;

/** Each crash of a claimed task uses one attempt. The SDK default of 5 is too low for the crash tests. */
export const COORDINATOR_MAX_ATTEMPTS = 25;
export const WORKER_MAX_ATTEMPTS = 10;

/** A stopped coordinator waits this long for the test before it continues. */
export const HOLD_MAX_WAIT_MS = 8_000;

/**
 * Queues of one run.
 *
 * Each run gets its own queues, so a process that serves one run never claims the tasks of
 * another run. A queue name can have 57 bytes.
 */
export function queueNames(runId: string): { coordinator: string; work: string } {
  if (runId.length > 48) throw new Error(`the run ID ${runId} is too long for a queue name`);
  return { coordinator: `spike_c_${runId}`, work: `spike_w_${runId}` };
}

/** The completion signal of a generation. A generation has one event, because an event name is one-shot in Absurd. */
export function wakeEventName(runId: string, generation: number): string {
  return `wake:${runId}:${generation}`;
}
