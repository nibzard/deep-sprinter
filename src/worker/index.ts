import { hostname } from 'node:os';
import { openPool, PostgresRunStore, PostgresStore } from '../persistence/index';
import { createResearchService, identityOf, type ResearchOperations, type ResearchService, type RunLoop, type StoredTask } from '../service/index';
import { WORKER_TASK_TYPES, type WorkerTaskType } from './keys';
import { COORDINATOR_QUEUE, createCoordinatorHandler, type CoordinatorDependencies } from './coordinator';
import { createJobHandler, type WorkerProviders } from './jobs';
import { createResearchLoop } from './research-loop';
import { searchProvidersOf } from './research-admission';
import { WorkerPools, type TaskHandlerOf } from './pools';
import { fallbackLogFields, makeProviders, providerModeOf, type ProviderMode, type WorkerProviderOptions } from './providers';
import { cancelInQueue, firstCoordinatorTaskOf, reconcile, spawnTask, type Reconciliation } from './reconcile';
import { OPERATIONS_CONFIGURATION, WORKER_ENVIRONMENT, WORKER_SETTINGS, consoleLog, type WorkerLog, type WorkerSettings } from './settings';

export { WORKER_TASK_TYPES, coordinatorTaskKey, jobTaskKey, type WorkerTaskType } from './keys';
export { createResearchLoop, type ResearchLoopOptions } from './research-loop';
export { COORDINATOR_QUEUE, createCoordinatorHandler, type CoordinatorDependencies, type CoordinatorResult, type StaleInvocation } from './coordinator';
export { createJobHandler, type DecisionsFor, type RunCalibration, type WorkerProviders } from './jobs';
export { makeProviders, providerModeOf, type ProviderMode, type WorkerProviderOptions } from './providers';
export { firstCoordinatorTaskOf, reconcile, type Reconciliation } from './reconcile';
export { TaskQueue, WorkerPools, type TaskHandlerOf, type TaskParameters, type TaskSpawner } from './pools';
export { OPERATIONS_CONFIGURATION, WORKER_ENVIRONMENT, WORKER_SETTINGS, type WorkerLog, type WorkerSettings } from './settings';

/** The worker cannot start: a deployment setting is missing or wrong. The message names the setting. */
export class WorkerStartError extends Error {
  readonly code = 'worker_start_refused';

  constructor(message: string) {
    super(message);
    this.name = 'WorkerStartError';
  }
}

export interface WorkerOptions {
  /** `DATABASE_URL`. */
  readonly databaseUrl?: string;
  /** `PROVIDER_MODE`. Without the option: the environment variable. Without the variable: `live`. */
  readonly mode?: ProviderMode;
  /** The environment of the deployment. The default is `NODE_ENV`. */
  readonly environment?: string;
  /** The settings that differ from `WORKER_SETTINGS`. */
  readonly settings?: Partial<WorkerSettings>;
  /** The queues that the process serves with a worker. The default is `WORKER_QUEUES` of the environment, or each queue. */
  readonly queues?: readonly WorkerTaskType[];
  /** The decisions of the coordinator. The default is the research loop (`createResearchLoop`). */
  readonly loop?: RunLoop;
  /** The clock of the process. Each adapter, the job adapter and the coordinator read it. The default is the clock of the system. */
  readonly now?: () => number;
  readonly log?: WorkerLog;
  /** The name of the process in Absurd. The default is the name of the host and the number of the process. */
  readonly workerName?: string;
  /** The keys and the configurations of the providers. Without them: the environment of the process. */
  readonly providers?: Omit<WorkerProviderOptions, 'mode' | 'environment' | 'ledger' | 'now'>;
}

/** A worker process that runs: its pools, its providers, the operations that its handlers call and the use cases of its clients. */
export interface WorkerHandle {
  readonly mode: ProviderMode;
  readonly providers: WorkerProviders;
  readonly settings: WorkerSettings;
  readonly store: PostgresRunStore;
  /**
   * The operations of the handlers and the use cases of the service of the process. A run that a use case makes here
   * gets its first task of the coordinator in the transaction of its creation.
   */
  readonly operations: ResearchService & ResearchOperations;
  readonly pools: WorkerPools;
  /** The queues that this process serves with a worker. */
  readonly queues: readonly WorkerTaskType[];
  /** Runs one pass of the reconciler. Calls that come during a pass share its result. */
  reconcile(): Promise<Reconciliation>;
  /** Stops the workers of the process and closes its connections. A handler that runs ends before the pools stop. */
  close(): Promise<void>;
}

function isConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'conflict';
}

/**
 * The connections of the client of the queue of the coordinator, outside the pool of the worker. A round of the
 * coordinator needs two at one time: the lease sends its heartbeat, and the kernel sends its heartbeat before the
 * commit. The worker of the queue polls with a third, and it writes the outcome or a checkpoint of a task with the
 * fourth.
 */
const COORDINATOR_POOL_SIZE = 4;

/** The queues that `WORKER_QUEUES` names. A name that is no task type stops the worker. */
function queuesOf(value: string | undefined, fallback: readonly WorkerTaskType[]): readonly WorkerTaskType[] {
  if (value === undefined || value.trim() === '') return fallback;
  const queues = value.split(',').map((name) => name.trim());
  for (const queue of queues) {
    if (!(WORKER_TASK_TYPES as readonly string[]).includes(queue)) {
      throw new WorkerStartError(`${WORKER_ENVIRONMENT.queues} names "${queue}". It must name task types: ${WORKER_TASK_TYPES.join(', ')}.`);
    }
  }
  return queues as WorkerTaskType[];
}

/** An integer of 1 or more from the variable `name`, or `undefined` when the variable is absent or empty. */
function positiveIntegerOf(environment: NodeJS.ProcessEnv, name: string): number | undefined {
  const value = environment[name];
  if (value === undefined || value.trim() === '') return undefined;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) throw new WorkerStartError(`${name} is "${value}". It must be an integer of 1 or more.`);
  return count;
}

/**
 * The patterns of the variable `name`: a JSON array of regular expressions. Without the variable, or with an empty
 * value, the list is empty.
 */
function linkPatternsOf(environment: NodeJS.ProcessEnv, name: string): RegExp[] {
  const value = environment[name];
  if (value === undefined || value.trim() === '') return [];
  const refused = (): never => {
    throw new WorkerStartError(`${name} is "${value}". It must be a JSON array of regular expressions.`);
  };
  let list: unknown;
  try {
    list = JSON.parse(value);
  } catch {
    return refused();
  }
  if (!Array.isArray(list) || list.some((pattern) => typeof pattern !== 'string')) return refused();
  try {
    return list.map((pattern) => new RegExp(pattern));
  } catch {
    return refused();
  }
}

function settingsOf(partial: Partial<WorkerSettings> | undefined, environment: NodeJS.ProcessEnv): WorkerSettings {
  const concurrency = { ...WORKER_SETTINGS.concurrency, ...partial?.concurrency };
  const branchConcurrency = positiveIntegerOf(environment, WORKER_ENVIRONMENT.branchConcurrency);
  if (branchConcurrency !== undefined) concurrency['research.branch'] = branchConcurrency;
  // A local model answers more slowly than a hosted model, so a deployment can give each call more time.
  const callBudgetMs = positiveIntegerOf(environment, WORKER_ENVIRONMENT.callBudget);
  return { ...WORKER_SETTINGS, ...(callBudgetMs === undefined ? {} : { callBudgetMs }), ...partial, concurrency };
}

/**
 * Starts one worker process: the composition root of the worker (spec.md §3.2, §7.1, §9).
 *
 * 1. The process makes its providers. The mode comes from the deployment setting `PROVIDER_MODE`. An adapter that
 *    cannot start throws before the process opens a queue, and the caller reports the error. In the live mode the
 *    decision provider comes from `DECISION_PROVIDER`, `DECISION_MODEL` and the key of that provider: `TYPESAFE_API_KEY`
 *    for `jev` (T109), and `PERPLEXITY_API_KEY` for `perplexity`. The process makes the provider of the calibration of
 *    its policy here, so a missing key stops the start. The `sota` report writer comes from `FRONTIER_PROVIDER`,
 *    `FRONTIER_MODEL` and the key of that provider (spec.md §5.3).
 * 2. The process makes one pool of connections, one attempt ledger, and one `Absurd` client for each queue. It starts
 *    a worker for each queue that it serves. The client of the queue of the coordinator gets a second pool, with a few
 *    connections of its own: a round of the coordinator holds the row of its run in one connection of the shared pool,
 *    and its heartbeat must not wait for a connection of that pool.
 * 3. The process reconciles the tasks and the state of the runs, and it repeats that in an interval.
 *
 * The same pools serve each run. A second process that starts with the same database joins the same queues.
 */
export async function startWorker(options: WorkerOptions = {}): Promise<WorkerHandle> {
  const environment = options.environment ?? process.env.NODE_ENV;
  const mode = providerModeOf(options.mode ?? process.env[WORKER_ENVIRONMENT.providerMode]);
  const settings = settingsOf(options.settings, process.env);
  const queues = queuesOf(process.env[WORKER_ENVIRONMENT.queues], options.queues ?? WORKER_TASK_TYPES);
  const now = options.now ?? Date.now;
  const env = process.env;
  const given = options.providers ?? {};
  // An option of the caller replaces the environment variable.
  const ofDeployment = (value: string | undefined, name: string): string | undefined => value ?? env[name];
  // Each key of the deployment is a secret that the log masks by its value (spec.md §11): an error of a provider or
  // of a queue can state a key that has no prefix, and only the value finds it.
  const secrets = [
    ofDeployment(given.researchApiKey, 'CEREBRAS_API_KEY'),
    ofDeployment(given.searchApiKey, 'PARALLEL_API_KEY'),
    ofDeployment(given.exaApiKey, 'EXA_API_KEY'),
    ofDeployment(given.decisionApiKey, WORKER_ENVIRONMENT.decisionApiKey),
    ofDeployment(given.perplexityApiKey, WORKER_ENVIRONMENT.perplexityApiKey),
    ofDeployment(given.frontierApiKey, WORKER_ENVIRONMENT.frontierApiKey),
  ].filter((secret): secret is string => secret !== undefined && secret !== '');
  const log = options.log ?? consoleLog(secrets);
  const workerName = options.workerName ?? `${hostname()}:${process.pid}`;
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === '') {
    throw new WorkerStartError('DATABASE_URL is not set. The worker needs the database of the runs and of the queues.');
  }

  // The pool opens no connection before the first statement. The providers come first, so that an adapter that
  // cannot start leaves no worker behind.
  const pool = openPool(databaseUrl, { max: settings.poolSize });
  pool.on('error', (error) => log.error('A connection of the worker pool ended with an error.', { error: error.message }));
  let providers: WorkerProviders;
  try {
    const researchApiKey = ofDeployment(given.researchApiKey, 'CEREBRAS_API_KEY');
    const searchApiKey = ofDeployment(given.searchApiKey, 'PARALLEL_API_KEY');
    const exaApiKey = ofDeployment(given.exaApiKey, 'EXA_API_KEY');
    const researchProvider = ofDeployment(given.researchProvider, WORKER_ENVIRONMENT.researchProvider);
    const researchModel = ofDeployment(given.researchModel, WORKER_ENVIRONMENT.researchModel);
    const decisionProvider = ofDeployment(given.decisionProvider, WORKER_ENVIRONMENT.decisionProvider);
    const decisionModel = ofDeployment(given.decisionModel, WORKER_ENVIRONMENT.decisionModel);
    const decisionApiKey = ofDeployment(given.decisionApiKey, WORKER_ENVIRONMENT.decisionApiKey);
    const perplexityApiKey = ofDeployment(given.perplexityApiKey, WORKER_ENVIRONMENT.perplexityApiKey);
    const inferenceProfile = ofDeployment(given.inferenceProfile, WORKER_ENVIRONMENT.inferenceProfile);
    const frontierProvider = ofDeployment(given.frontierProvider, WORKER_ENVIRONMENT.frontierProvider);
    const frontierModel = ofDeployment(given.frontierModel, WORKER_ENVIRONMENT.frontierModel);
    const frontierApiKey = ofDeployment(given.frontierApiKey, WORKER_ENVIRONMENT.frontierApiKey);
    const researchBaseUrl = ofDeployment(given.researchBaseUrl, WORKER_ENVIRONMENT.researchBaseUrl);
    const decisionBaseUrl = ofDeployment(given.decisionBaseUrl, WORKER_ENVIRONMENT.decisionBaseUrl);
    const localRuntimeLimit = given.localRuntimeLimit ?? positiveIntegerOf(env, WORKER_ENVIRONMENT.localRuntimeLimit);
    const refusedLinkPatterns = given.refusedLinkPatterns ?? linkPatternsOf(env, WORKER_ENVIRONMENT.refusedLinkPatterns);
    providers = makeProviders({
      mode,
      environment,
      ledger: PostgresStore.open(pool).providerAttempts.budgeted(now),
      now,
      ...(researchApiKey === undefined ? {} : { researchApiKey }),
      ...(searchApiKey === undefined ? {} : { searchApiKey }),
      ...(exaApiKey === undefined ? {} : { exaApiKey }),
      ...(researchProvider === undefined ? {} : { researchProvider }),
      ...(researchModel === undefined ? {} : { researchModel }),
      ...(decisionProvider === undefined ? {} : { decisionProvider }),
      ...(decisionModel === undefined ? {} : { decisionModel }),
      ...(decisionApiKey === undefined ? {} : { decisionApiKey }),
      ...(perplexityApiKey === undefined ? {} : { perplexityApiKey }),
      ...(inferenceProfile === undefined ? {} : { inferenceProfile }),
      ...(frontierProvider === undefined ? {} : { frontierProvider }),
      ...(frontierModel === undefined ? {} : { frontierModel }),
      ...(frontierApiKey === undefined ? {} : { frontierApiKey }),
      ...(researchBaseUrl === undefined ? {} : { researchBaseUrl }),
      ...(decisionBaseUrl === undefined ? {} : { decisionBaseUrl }),
      ...(localRuntimeLimit === undefined ? {} : { localRuntimeLimit }),
      ...(given.jevConfiguration === undefined ? {} : { jevConfiguration: given.jevConfiguration }),
      ...(given.reserveDecisionFallback === undefined ? {} : { reserveDecisionFallback: given.reserveDecisionFallback }),
      // The log of the process keeps each record of the fallback (spec.md §5.2); the memory of the process keeps a bounded number.
      onDecisionFallback: (record) => log.warn('A call of the decision provider failed, and the fallback made its judgment.', fallbackLogFields(record)),
      ...(given.parallelConfiguration === undefined ? {} : { parallelConfiguration: given.parallelConfiguration }),
      ...(given.exaConfiguration === undefined ? {} : { exaConfiguration: given.exaConfiguration }),
      ...(given.retrievalConfiguration === undefined ? {} : { retrievalConfiguration: given.retrievalConfiguration }),
      ...(refusedLinkPatterns.length === 0 ? {} : { refusedLinkPatterns }),
      ...(given.fixtures === undefined ? {} : { fixtures: given.fixtures }),
      ...(given.corpus === undefined ? {} : { corpus: given.corpus }),
      ...(given.fetch === undefined ? {} : { fetch: given.fetch }),
      ...(given.writerPolicy === undefined ? {} : { writerPolicy: given.writerPolicy }),
      ...(given.textModels === undefined ? {} : { textModels: given.textModels }),
      ...(given.decisions === undefined ? {} : { decisions: given.decisions }),
    });
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }

  const store = PostgresRunStore.open(pool, { signalQueue: COORDINATOR_QUEUE });
  // The process has one clock (T017): the coordinator, the job adapter, each adapter and the time of the records of
  // its runs read it. The deadlines of a run start at its creation time.
  const operations: ResearchService & ResearchOperations = createResearchService({
    store,
    // The policy that made the writers of the process also states the writer that the configuration of a run selects.
    configuration: providers.writerPolicy,
    identity: identityOf(now),
    // The use case that makes a run admits the first task of the coordinator in the transaction of the run (spec.md
    // §4.1). The first round starts when the run commits, and it needs no pass of the reconciler. The service has no
    // dependency on a queue: this composition connects the scheduling to the queues of the process.
    scheduling: { firstTask: firstCoordinatorTaskOf, dispatch: (task) => dispatch(task) },
  });
  const dispatch = async (task: StoredTask): Promise<void> => {
    const spawned = await spawnTask({ pools, settings }, task);
    try {
      await store.tasks.markDispatched(task.runId, task.taskKey, { queueName: spawned.taskType, absurdTaskId: spawned.absurdTaskId });
    } catch (error) {
      // A worker started the task in the meantime, or the record changed. The queue has the task.
      if (!isConflict(error)) throw error;
    }
  };
  const coordinator: CoordinatorDependencies = {
    store,
    // The loop of the process: its decisions rate a gap when the providers of the process can, it admits as many
    // branch tasks at one time as the pool of the worker runs, it estimates a search with the adapter of its purpose,
    // and it verifies the evidence when the decisions of the process can judge a claim and a passage.
    loop: options.loop ?? createResearchLoop({
      scoreGaps: providers.decisions?.scoreGap !== undefined || providers.decisions?.scoreGaps !== undefined,
      branchConcurrency: settings.concurrency['research.branch'],
      searchProviders: searchProvidersOf(providers, options.providers?.retrievalConfiguration),
      verify: providers.decisions?.judgeClaims !== undefined,
      // ...and the job of the verification checks the claims of the report when the decisions can screen a citation.
      checkClaims: providers.decisions?.checkCitations !== undefined || providers.decisions?.checkCitation !== undefined,
    }),
    settings,
    log,
    now,
    dispatch,
    cancel: (task) => cancelInQueue({ pools }, task),
  };
  const handler = (taskType: WorkerTaskType): TaskHandlerOf =>
    taskType === COORDINATOR_QUEUE ? createCoordinatorHandler(coordinator) : createJobHandler(taskType, { operations, providers, settings, log, now });

  // The client of the queue of the coordinator has connections of its own. A round of the coordinator holds the row of
  // its run in a connection of the shared pool, and it sends the heartbeat of its claim in that transaction. The writers
  // of the run can hold each other connection of the shared pool while they wait for that row: the heartbeat would wait
  // for them with no end. The pool opens a connection at its first statement.
  const coordinatorPool = openPool(databaseUrl, { max: COORDINATOR_POOL_SIZE });
  coordinatorPool.on('error', (error) => log.error('A connection of the pool of the coordinator ended with an error.', { error: error.message }));
  const endPools = async (): Promise<void> => {
    await Promise.all([pool.end(), coordinatorPool.end()]).catch(() => undefined);
  };

  let pools: WorkerPools;
  try {
    pools = await WorkerPools.open({ pool, ownPools: { [COORDINATOR_QUEUE]: coordinatorPool }, queues, settings, log, workerName, handler });
  } catch (error) {
    await endPools();
    throw error;
  }

  // One pass runs at a time. The passes of the interval and the calls of the handle share it.
  let pass: Promise<Reconciliation> | null = null;
  const reconcileOnce = (): Promise<Reconciliation> => {
    if (pass === null) {
      pass = reconcile({ store, operations, pools, settings, log, now }).finally(() => {
        pass = null;
      });
    }
    return pass;
  };
  try {
    await reconcileOnce();
  } catch (error) {
    await pools.close().catch(() => undefined);
    await endPools();
    throw error;
  }

  // The line names the search adapters of the process, so that a person who starts the worker sees whether Exa is on.
  // Its field `refusedLinkPatterns` states how many patterns of links the search refuses, so that a batch of the
  // benchmark can state that the deployment blocks the pages that hold the answers of its tasks.
  // The line comes after the first pass of the reconciler: the entry of the process registers its handlers of the
  // signals when this function returns, and nothing waits between that line and their registration. A signal that
  // comes after the line thus stops the worker through `close`, and not with the default action of the signal.
  const retrieval = [providers.retrieval.default.name, providers.retrieval.complementary?.name].filter((name) => name !== undefined);
  log.info(
    providers.label === null ? `The worker started in the live mode. Search adapters: ${retrieval.join(', ')}.` : `The worker started in the fixture mode. ${providers.label}`,
    { mode, queues, worker: workerName, concurrency: settings.concurrency, refusedLinkPatterns: providers.retrieval.refusedLinks.length },
  );
  const timer = setInterval(() => {
    reconcileOnce().catch((error) => log.error('A pass of the reconciler did not end.', { error: error instanceof Error ? error.message : String(error) }));
  }, settings.reconcileIntervalMs);
  timer.unref?.();
  let closed: Promise<void> | null = null;

  return {
    mode,
    providers,
    settings,
    store,
    operations,
    pools,
    queues,
    reconcile: reconcileOnce,
    close: () => {
      if (closed === null) {
        closed = (async () => {
          clearInterval(timer);
          // A pass that runs ends before the pools stop: it needs its connections.
          await (pass ?? Promise.resolve({ dispatched: 0, failed: 0, cancelled: 0, coordinators: 0, failedRuns: 0 })).catch(() => undefined);
          try {
            await pools.close();
          } finally {
            // A worker that did not stop keeps no connection of the process open.
            await Promise.all([pool.end(), coordinatorPool.end()]);
          }
        })();
      }
      return closed;
    },
  };
}

if (import.meta.main) {
  startWorker()
    .then((worker) => {
      const stop = (): void => {
        // A second signal ends the process at once.
        process.once('SIGINT', () => process.exit(130));
        process.once('SIGTERM', () => process.exit(143));
        worker
          .close()
          .catch(() => undefined)
          .finally(() => process.exit(0));
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch((error: unknown) => {
      // The worker reports an error of the start and ends. The message has the name of the setting and no key.
      const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error(`The worker did not start. ${text}`);
      process.exit(1);
    });
}
