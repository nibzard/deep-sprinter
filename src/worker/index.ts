export const WORKER_TASK_TYPES = [
  'research.run',
  'research.plan',
  'research.branch',
  'research.synthesize',
  'research.verify',
] as const;

export type WorkerTaskType = (typeof WORKER_TASK_TYPES)[number];

export async function startWorker(): Promise<void> {
  // Placeholder for shared Earendil Absurd worker pool startup (Milestone 1).
  console.log('deep-sprinter worker stub initialized', { tasks: WORKER_TASK_TYPES });
}

if (import.meta.main) {
  await startWorker();
}
