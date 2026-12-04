import { FIXTURE_DECISION_CALIBRATION } from '../providers/index';
import type { DeploymentConfiguration } from '../service/index';
import type { WorkerTaskType } from './keys';

/**
 * The configuration that the worker gives to the factory of the service. The operations that the worker calls read no
 * policy of the deployment: each limit and each model of a run are in the configuration of the run. The factory needs
 * a configuration, so the worker gives this one. Each part of the worker gives the same configuration. Its calibration
 * names the decision provider of the fixture mode, which judges each run of the fixture mode.
 */
export const OPERATIONS_CONFIGURATION: DeploymentConfiguration = Object.freeze({
  writerModes: Object.freeze(['default'] as const),
  research: Object.freeze({ provider: 'worker', model: 'operations' }),
  frontier: null,
  calibration: FIXTURE_DECISION_CALIBRATION,
});

/**
 * The log of the worker process. The worker writes no key and no prompt to it: it writes the mode, the names of the
 * queues and the state of a task.
 */
export interface WorkerLog {
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
}

/** The log of a development process: each level goes to the console as one line of JSON. */
export function consoleLog(): WorkerLog {
  const line = (level: string, write: (text: string) => void) => (message: string, fields?: Readonly<Record<string, unknown>>) => {
    write(JSON.stringify({ level, at: new Date().toISOString(), message, ...fields }));
  };
  return {
    debug: line('debug', (text) => console.debug(text)),
    info: line('info', (text) => console.info(text)),
    warn: line('warn', (text) => console.warn(text)),
    error: line('error', (text) => console.error(text)),
  };
}

/**
 * The settings of the worker pools. The values of the lease and of the attempts are the values that the spike of the
 * coordinator (T005) proved on `absurd-sdk` 0.5.1 (`spikes/absurd-coordinator/lib/settings.ts`).
 */
export interface WorkerSettings {
  /** The lease of a claim, in seconds. A handler sends a heartbeat in each half of the lease while it works. */
  claimTimeoutSeconds: number;
  /** The seconds between two polls of a worker that has capacity. */
  pollIntervalSeconds: number;
  /** A handler that runs longer than two leases keeps its process. The handler sends heartbeats instead. */
  fatalOnLeaseTimeout: false;
  /** The attempts of one coordinator task in Absurd. An invocation that loses its lease uses one attempt. */
  coordinatorMaxAttempts: number;
  /** The attempts of one job task in Absurd. */
  jobMaxAttempts: number;
  /** How many handlers of one task type run at the same time in one process. */
  concurrency: Readonly<Record<WorkerTaskType, number>>;
  /**
   * The rounds of one task of the coordinator after which its next wait admits the next task of the coordinator. The
   * count starts at the generation that the admission of the task stored. Each claim of a task loads each checkpoint
   * of the task, and each wait adds one, so one task with many waits reads more rows at each wake.
   */
  handoverWaits: number;
  /** The coordinator wakes at least this often, in milliseconds, also when no task completes. */
  idleWakeMs: number;
  /** The time between two passes of the reconciler, in milliseconds. */
  reconcileIntervalMs: number;
  /** The rounds that a coordinator runs one after the other without a wait before it waits for a short time. */
  maxRoundsWithoutWait: number;
  /** The coordinator tasks of one run that ended while the run is active before the reconciler fails the run. */
  maxCoordinatorRestarts: number;
  /** The most connections that the worker process opens to PostgreSQL. The start of the process needs two: the lock of the creation of the queues, and the creation. */
  poolSize: number;
  /** The time that one provider call has, in milliseconds. The job adapter sets the deadline of the call with it. */
  callBudgetMs: number;
}

export const WORKER_SETTINGS: WorkerSettings = Object.freeze({
  claimTimeoutSeconds: 2,
  pollIntervalSeconds: 0.1,
  fatalOnLeaseTimeout: false,
  coordinatorMaxAttempts: 25,
  jobMaxAttempts: 10,
  concurrency: Object.freeze({
    'research.run': 1,
    'research.plan': 2,
    'research.branch': 8,
    'research.synthesize': 2,
    'research.verify': 2,
  }),
  handoverWaits: 50,
  idleWakeMs: 5_000,
  reconcileIntervalMs: 2_000,
  maxRoundsWithoutWait: 25,
  maxCoordinatorRestarts: 8,
  poolSize: 24,
  callBudgetMs: 30_000,
});

/** The names of the environment variables of the worker process. */
export const WORKER_ENVIRONMENT = Object.freeze({
  /** `fixture` or `live`. Without the variable the mode is `live`. */
  providerMode: 'PROVIDER_MODE',
  /** The queues that the process serves, as a list that commas join. Without the variable the process serves each queue. */
  queues: 'WORKER_QUEUES',
  /** How many handlers of `research.branch` run at the same time in the process. */
  branchConcurrency: 'WORKER_BRANCH_CONCURRENCY',
  /** The research model of the live mode. It replaces the model of the measured configuration. */
  researchModel: 'RESEARCH_MODEL',
  /** The name of the research provider of the live mode. The worker makes only `cerebras`. */
  researchProvider: 'RESEARCH_PROVIDER',
  /** The decision provider. The worker reads it in the two modes. It makes `jev` only, and `jev` is also the value without the variable. */
  decisionProvider: 'DECISION_PROVIDER',
  /** `DECISION_MODEL`. Without the variable, the decision adapter requests the model of the measured configuration. */
  decisionModel: 'DECISION_MODEL',
  /** The key of the decision provider of the live mode: `TYPESAFE_API_KEY`. */
  decisionApiKey: 'TYPESAFE_API_KEY',
});

/** The log that the Absurd client of a queue gets: its messages go to the debug level of the worker. */
export function absurdLog(log: WorkerLog): { log(...values: unknown[]): void; info(...values: unknown[]): void; warn(...values: unknown[]): void; error(...values: unknown[]): void } {
  const debug = (...values: unknown[]): void => log.debug(values.map((value) => String(value)).join(' '));
  return { log: debug, info: debug, warn: debug, error: debug };
}

/** `true` when `value` is a plain error of the system and not one of the two errors that end a handler of Absurd. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
