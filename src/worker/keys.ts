import { createHash } from 'node:crypto';

/** The types of the work of a run. Each type has one queue, and the queue has the name of the type. */
export const WORKER_TASK_TYPES = ['research.run', 'research.plan', 'research.branch', 'research.synthesize', 'research.verify'] as const;

/** `research.run` is the coordinator of one run. Each other type is one kind of job of a worker. */
export type WorkerTaskType = (typeof WORKER_TASK_TYPES)[number];
export type JobTaskType = Exclude<WorkerTaskType, 'research.run'>;

/** The key of a coordinator task. `segment` counts the Absurd tasks of the coordinator of the run, from 1. */
export function coordinatorTaskKey(runId: string, segment: number): string {
  return `coord:${runId}:${segment}`;
}

/**
 * The key of a job. It is stable: the run, the objective of the work and the number of the attempt give the same key
 * on each computation (spec.md §7.1). A new attempt of the same work has a new key, so a retry is a new task.
 * The objective is a digest, because an objective can be longer than the column of the key.
 */
export function jobTaskKey(type: JobTaskType, runId: string, objective: unknown, attempt: number): string {
  if (attempt < 1 || !Number.isInteger(attempt)) throw new RangeError(`The number of an attempt is an integer of 1 or more, not ${attempt}.`);
  return `${type.slice('research.'.length)}:${runId}:${digestOf(objective)}:${attempt}`;
}

const OBJECTIVE_DIGEST_CHARS = 16;

function digestOf(objective: unknown): string {
  return createHash('sha256').update(canonicalJson(objective)).digest('hex').slice(0, OBJECTIVE_DIGEST_CHARS);
}

/** JSON in one fixed form: the keys of each object are in the order of the code points, so equal values give equal text. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}
