import { Pool } from 'pg';
import type { RunCapabilities } from '../research/runs/index';
import { PostgresRunStore, readMigrations } from '../persistence/index';
import { createResearchService, identityOf, type DeploymentConfiguration, type ResearchService, type RunScheduling } from '../service/index';
import { COORDINATOR_QUEUE } from '../worker/coordinator';
import { TaskQueue } from '../worker/pools';
import { firstCoordinatorTaskOf, spawnTask } from '../worker/reconcile';
import { WORKER_SETTINGS, consoleLog, type WorkerLog } from '../worker/settings';
import { API_KEY_VARIABLE, type ApiAuth } from './auth';
import { DEFAULT_MAX_REQUEST_BODY_BYTES, MAX_REQUEST_BODY_BYTES_VARIABLE, maxRequestBodyBytesOf } from './body-limit';
import {
  ApiStartError,
  deploymentCapabilities,
  deploymentConfiguration,
  ownerMaxActiveRunsOf,
  ownerRateLimitPerMinuteOf,
  type DeploymentEnvironment,
} from './configuration';
import { ProblemError, problemResponse } from './problems';
import { problemOf } from './responses';
import { dispatchRequest, type OwnerRateLimiter } from './router';
import { createRouteHandlers } from './routes';
import { STREAM_TIMING, idleTimeoutOf, type StreamTiming } from './stream';

export { ApiStartError, deploymentCapabilities, deploymentConfiguration, type DeploymentEnvironment } from './configuration';
export { DEFAULT_MAX_REQUEST_BODY_BYTES, MAX_REQUEST_BODY_BYTES_VARIABLE } from './body-limit';

export interface OwnerRateLimitOptions {
  /** Maximum authenticated requests allowed per owner inside `windowMs`. */
  readonly maxRequests: number;
  /** Sliding window length in milliseconds. */
  readonly windowMs: number;
  /** Clock in UTC milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * The limit of the requests of one owner (spec.md §11: abuse limits). Each owner has its own bucket with the times of
 * its requests. `admit` throws `too_many_requests` with `Retry-After` when the owner sent `maxRequests` requests in
 * the window that ends now.
 */
export function createOwnerRateLimiter(options: OwnerRateLimitOptions): OwnerRateLimiter {
  const buckets = new Map<string, number[]>();
  const now = options.now ?? Date.now;
  return {
    admit(ownerId: string): void {
      const current = now();
      const cutoff = current - options.windowMs;
      const previous = buckets.get(ownerId) ?? [];
      const active = previous.filter((timestamp) => timestamp > cutoff);
      if (active.length >= options.maxRequests) {
        const retryAfterSeconds = Math.max(1, Math.ceil((active[0] + options.windowMs - current) / 1_000));
        buckets.set(ownerId, active);
        throw new ProblemError(
          'too_many_requests',
          `Owner "${ownerId}" exceeded the rate limit of ${options.maxRequests} requests per ${options.windowMs} ms.`,
          {},
          { 'Retry-After': String(retryAfterSeconds) },
        );
      }
      active.push(current);
      buckets.set(ownerId, active);
    },
  };
}

export interface ApiHandlerOptions {
  /**
   * The capabilities of the deployment. The service is the source of them when it is present. Without a service and
   * without capabilities, they come from the environment of the process.
   */
  capabilities?: RunCapabilities;
  /** The research service. Without it, each operation of a run answers `500 internal_error`. */
  service?: ResearchService;
  /** The times of the event stream. Omitted values are those of `STREAM_TIMING`. */
  stream?: Partial<StreamTiming>;
  /** The API key of the deployment. `null` serves an open API. Omit it to read `DEEP_SPRINTER_API_KEY`. */
  apiKey?: string | null;
  /** A value of `production` requires an API key. Default: `NODE_ENV`. */
  environment?: string;
  /**
   * The most bytes that the body of a request may have. A body above it answers `413 payload_too_large` with a problem
   * document. Omit it for the default of `DEFAULT_MAX_REQUEST_BODY_BYTES`. `startApi` reads the variable of the
   * deployment `API_MAX_REQUEST_BODY_BYTES` and gives the value here.
   */
  maxRequestBodyBytes?: number;
  /** Optional per-owner sliding-window rate limit for authenticated API operations. */
  rateLimit?: OwnerRateLimitOptions;
}

function resolveAuth(options: ApiHandlerOptions): ApiAuth {
  return {
    apiKey: options.apiKey === undefined ? process.env[API_KEY_VARIABLE]?.trim() || null : options.apiKey,
    production: (options.environment ?? process.env.NODE_ENV) === 'production',
  };
}

export function createApiHandler(options: ApiHandlerOptions = {}) {
  const maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const handlers = createRouteHandlers(
    options.capabilities ?? deploymentCapabilities(process.env),
    options.stream === undefined ? STREAM_TIMING : { ...STREAM_TIMING, ...options.stream },
    options.service,
    maxRequestBodyBytes,
  );
  const auth = resolveAuth(options);
  const rateLimiter = options.rateLimit === undefined ? undefined : createOwnerRateLimiter(options.rateLimit);

  return async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      return await dispatchRequest(request, url, handlers, auth, maxRequestBodyBytes, rateLimiter);
    } catch (error) {
      return problemResponse(problemOf(error), url.pathname);
    }
  };
}

export interface ApiOptions {
  /** The database of the runs, `DATABASE_URL`. Without the option: the variable of the deployment. */
  readonly databaseUrl?: string;
  /** The variables of the deployment. The default is the environment of the process. */
  readonly variables?: DeploymentEnvironment;
  /** The environment of the deployment, for example `production`. The default is `NODE_ENV`. */
  readonly environment?: string;
  /** The address of the server. The default is `HOST`, or `127.0.0.1` when that variable has no value. */
  readonly hostname?: string;
  /** The port of the server. `0` gives a free port. The default is `PORT`, or 3001 when that variable has no value. */
  readonly port?: number;
  /** The most connections that the process opens to PostgreSQL. The default is `API_POOL_SIZE`. */
  readonly poolSize?: number;
  /** The times of the event stream. Omitted values are those of `STREAM_TIMING`. */
  readonly stream?: Partial<StreamTiming>;
  /**
   * The scheduling of the durable work of a run. The default puts the first task of the coordinator of a new run in
   * the queue of the coordinator, as the worker does. `null` makes the run without that task: the reconciler of a
   * worker gives the run its coordinator at its next pass.
   */
  readonly scheduling?: RunScheduling | null;
  /** The clock of the process. The creation time of each run reads it. The default is the clock of the system. */
  readonly now?: () => number;
  /**
   * The most bytes that the body of a request may have, as `createApiHandler` states it. The default is the variable of
   * the deployment `API_MAX_REQUEST_BODY_BYTES`, or `DEFAULT_MAX_REQUEST_BODY_BYTES` without the variable.
   */
  readonly maxRequestBodyBytes?: number;
  readonly log?: WorkerLog;
}

/** An API process that runs: its server, its service and the configuration that it seals into each new run. */
export interface ApiHandle {
  readonly server: Bun.Server<undefined>;
  /** The use cases of a client. The process has no operation of a worker. */
  readonly service: ResearchService;
  readonly configuration: DeploymentConfiguration;
  /** Stops the server, with each stream that is open, and closes the connections of the process. */
  close(): Promise<void>;
}

const DEFAULT_PORT = 3001;
/**
 * The connections of the process: one for a request, and the client of the queue of the coordinator uses the same
 * pool. The start of the process needs two: the lock of the creation of the queue, and the creation.
 */
const API_POOL_SIZE = 10;
const CONNECT_MS = 5_000;
const PORT = /^\d{1,5}$/;

function portOf(variables: DeploymentEnvironment): number {
  const value = variables.PORT?.trim();
  if (!value) return DEFAULT_PORT;
  if (!PORT.test(value) || Number(value) > 65_535) throw new ApiStartError(`Invalid PORT: ${JSON.stringify(value)} is not a port, an integer from 0 to 65535.`);
  return Number(value);
}

/**
 * The migrations of this package that the database did not apply. A database without the table of the migrations has
 * none of them. The run of a worker or of the API reads tables and functions that the migrations make, so the start
 * stops here with the command that applies them.
 */
async function pendingMigrations(pool: Pool): Promise<{ pending: string[]; total: number }> {
  const migrations = readMigrations().map((migration) => migration.id);
  let applied: Set<string>;
  try {
    applied = new Set((await pool.query<{ id: string }>('select id from schema_migrations')).rows.map((row) => row.id));
  } catch (error) {
    // SQLSTATE `42P01`: the table `schema_migrations` does not exist.
    if ((error as { code?: unknown } | null)?.code === '42P01') return { pending: migrations, total: migrations.length };
    // A connection that the server refused, or a database that does not exist. The message of `pg` has no password.
    throw new ApiStartError(`The API cannot read the database of DATABASE_URL. ${(error as Error).message}`, { cause: error });
  }
  return { pending: migrations.filter((id) => !applied.has(id)), total: migrations.length };
}

function isConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'conflict';
}

/**
 * The scheduling of the API process: the use case that makes a run admits the first task of its coordinator in the
 * transaction of the run (spec.md §4.1), and this composition puts the task in the queue of the coordinator. The
 * service has no dependency on a queue.
 *
 * A dispatch that fails is no error of the request: the run exists, the record of the task stays, and the first step
 * of the next pass of the reconciler of a worker puts the task in the queue.
 */
function coordinatorScheduling(store: PostgresRunStore, queue: TaskQueue, log: WorkerLog): RunScheduling {
  return {
    firstTask: firstCoordinatorTaskOf,
    dispatch: async (task) => {
      try {
        const spawned = await spawnTask({ pools: queue, settings: WORKER_SETTINGS }, task);
        await store.tasks.markDispatched(task.runId, task.taskKey, { queueName: spawned.taskType, absurdTaskId: spawned.absurdTaskId });
      } catch (error) {
        // A worker started the task in the meantime, or the record changed. The queue has the task.
        if (isConflict(error)) return;
        log.warn('The API could not put the first task of a run in the queue of the coordinator. The reconciler of a worker sends it.', {
          runId: task.runId,
          taskKey: task.taskKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/**
 * Starts one API process: the composition root of the HTTP adapter (spec.md §3.2, §7.1, §8.3).
 *
 * 1. The process reads the configuration of the deployment from its variables. A value that is not valid stops the
 *    start, and the message names the variable. The service seals the configuration into each new run.
 * 2. The process needs `DATABASE_URL`, and that database needs each migration. The pool opens no connection before the
 *    read of the migrations.
 * 3. The store of the process has the queue of the coordinator as its signal queue: a request to finalize a run wakes
 *    its coordinator at once, also when a provider call is in flight (spec.md §4.1).
 * 4. The process makes the queue of the coordinator when the database has no queue with that name. It starts no
 *    worker: the workers of the deployment serve the queues.
 * 5. The server gets an idle timeout that takes six heartbeats of a stream. Without it, `Bun.serve` ends a stream
 *    10 seconds after its last write.
 */
export async function startApi(options: ApiOptions = {}): Promise<ApiHandle> {
  const variables = options.variables ?? process.env;
  // The configuration comes first. Its error needs no connection, so a process without a database reports it too.
  const configuration = deploymentConfiguration(variables);
  // The limit of the body is read here for the same reason: a value that is not valid stops the start.
  const maxRequestBodyBytes = options.maxRequestBodyBytes ?? maxRequestBodyBytesOf(variables);
  const maxActiveRunsPerOwner = ownerMaxActiveRunsOf(variables);
  const rateLimitPerMinute = ownerRateLimitPerMinuteOf(variables);
  // Without `hostname`, Bun listens on each interface. An empty `HOST` keeps the API on loopback, so only this machine reaches it.
  const hostname = options.hostname ?? (variables.HOST?.trim() || '127.0.0.1');
  const port = options.port ?? portOf(variables);
  const databaseUrl = options.databaseUrl ?? variables.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ApiStartError('DATABASE_URL is not set. The API needs the database of the runs, for example postgresql://postgres:postgres@127.0.0.1:5432/deep_sprinter.');
  }
  const now = options.now ?? Date.now;
  // The key of the deployment is a secret that the log masks by its value (spec.md §11).
  const apiKey = variables[API_KEY_VARIABLE]?.trim() || null;
  const log = options.log ?? consoleLog(apiKey === null ? [] : [apiKey]);

  const pool = new Pool({ connectionString: databaseUrl, max: options.poolSize ?? API_POOL_SIZE, connectionTimeoutMillis: CONNECT_MS });
  pool.on('error', (error) => log.error('A connection of the API pool ended with an error.', { error: error.message }));
  let queue: TaskQueue | null = null;
  try {
    const { pending, total } = await pendingMigrations(pool);
    if (pending.length > 0) {
      throw new ApiStartError(`The database of DATABASE_URL has ${total - pending.length} of the ${total} migrations. Run \`bun run db:migrate\` before the API.`);
    }
    const store = PostgresRunStore.open(pool, { signalQueue: COORDINATOR_QUEUE });
    queue = await TaskQueue.open({ pool, taskType: COORDINATOR_QUEUE, settings: WORKER_SETTINGS, log });
    const scheduling = options.scheduling === undefined ? coordinatorScheduling(store, queue, log) : (options.scheduling ?? undefined);
    const service = createResearchService({
      store,
      configuration,
      identity: identityOf(now),
      ...(scheduling === undefined ? {} : { scheduling }),
      ...(maxActiveRunsPerOwner === undefined ? {} : { maxActiveRunsPerOwner }),
    });
    const stream = options.stream === undefined ? STREAM_TIMING : { ...STREAM_TIMING, ...options.stream };
    let server: Bun.Server<undefined>;
    try {
      server = Bun.serve({
        hostname,
        port,
        idleTimeout: idleTimeoutOf(stream.heartbeatMs),
        // Bun's built-in 413 response sends no Content-Type and no body before `fetch` runs. Allowing requests into
        // `fetch` lets the router and `readLimitedBody` enforce `maxRequestBodyBytes` without buffering oversized
        // payloads and return an RFC 9457 `application/problem+json` response.
        maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        fetch: createApiHandler({
          service,
          stream,
          apiKey,
          environment: options.environment ?? variables.NODE_ENV,
          maxRequestBodyBytes,
          ...(rateLimitPerMinute === undefined ? {} : { rateLimit: { maxRequests: rateLimitPerMinute, windowMs: 60_000, now } }),
        }),
      });
    } catch (error) {
      // Bun reports a port that another process holds, for example.
      throw new ApiStartError(`The API cannot listen on ${hostname}:${port}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    let closed: Promise<void> | null = null;
    return {
      server,
      service,
      configuration,
      close: () => {
        if (closed === null) {
          closed = (async () => {
            // `true` ends each stream that is open: a stream does not end by itself, and a stop that waits would not end.
            await server.stop(true);
            try {
              await queue?.close();
            } finally {
              await pool.end();
            }
          })();
        }
        return closed;
      },
    };
  } catch (error) {
    await queue?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    throw error;
  }
}

if (import.meta.main) {
  startApi()
    .then((api) => {
      console.log(`deep-sprinter API listening on ${api.server.url.origin}`);
      const stop = (): void => {
        // A second signal ends the process at once.
        process.once('SIGINT', () => process.exit(130));
        process.once('SIGTERM', () => process.exit(143));
        api.close()
          .catch(() => undefined)
          .finally(() => process.exit(0));
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch((error: unknown) => {
      // The API reports an error of the start and ends. The message has the name of the variable and no value of a key.
      const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error(`The API did not start. ${text}`);
      process.exit(1);
    });
}
