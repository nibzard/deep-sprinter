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

/** Maximum characters kept for a free-text log field so logs omit full source text and prompts by default (spec.md §11). */
export const MAX_LOG_TEXT_CHARS = 500;

const REDACTED_LOG_PARTS: readonly string[] = Object.freeze([
  'secret',
  'password',
  'passwd',
  'apikey',
  'authorization',
  'credential',
  'privatekey',
  'accesstoken',
  'refreshtoken',
  'apitoken',
  'authtoken',
  'sessiontoken',
  'bearer',
  'cookie',
  'prompt',
  'sourcetext',
  'rawhtml',
  'passage',
  'snippet',
  'capture',
]);

const REDACTED_LOG_NAMES: ReadonlySet<string> = new Set(['key', 'auth', 'messages', 'content', 'html', 'body']);
const LOG_TOKEN_COUNT = /^(?:cache|context|input|limit|max|output|prompt|read|reasoning|total)+tokens?$/;

const SECRET_TEXT_PATTERNS: readonly RegExp[] = Object.freeze([
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^@\s/]+@/gi,
]);

function isRedactedLogKey(name: string): boolean {
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (LOG_TOKEN_COUNT.test(plain)) return false;
  if (REDACTED_LOG_NAMES.has(plain)) return true;
  if (REDACTED_LOG_PARTS.some((part) => plain.includes(part))) return true;
  return plain.includes('token');
}

/**
 * A value that a log must never write. A key of a provider has no prefix that a pattern knows, so a log that receives
 * such a key in the message of an error can find it by its value only. A value with less than 8 characters is not a
 * secret here: to mask it would damage each line that has those characters.
 */
export type LogSecret = string;

/** The least characters of a secret that a log masks by its value. */
const LEAST_SECRET_CHARS = 8;

/** Removes each secret of `secrets` from `text`, also when JSON wrote it with escape sequences. */
export function withoutLogSecrets(text: string, secrets: readonly LogSecret[]): string {
  let safe = text;
  for (const secret of secrets) {
    if (secret.length < LEAST_SECRET_CHARS) continue;
    // A message can hold the secret as it is, or as a JSON string that states its escapes, for example `\/` for `/`.
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) safe = safe.split(form).join('[REDACTED]');
  }
  return safe;
}

/** Masks credential patterns and the secrets that the caller names, and caps long strings, so logs omit secrets, prompts and full source text by default. */
export function sanitizeLogText(value: string, maxChars: number = MAX_LOG_TEXT_CHARS, secrets: readonly LogSecret[] = []): string {
  let text = withoutLogSecrets(value, secrets);
  for (const pattern of SECRET_TEXT_PATTERNS) {
    text = text.replace(pattern, (match, prefix?: string) => (typeof prefix === 'string' && match.includes('://') ? `${prefix}[REDACTED]@` : '[REDACTED]'));
  }
  const points = [...text];
  return points.length <= maxChars ? text : `${points.slice(0, maxChars).join('')}...[truncated]`;
}

function sanitizeLogValue(value: unknown, secrets: readonly LogSecret[], depth = 0): unknown {
  if (typeof value === 'string') return sanitizeLogText(value, MAX_LOG_TEXT_CHARS, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '[omitted]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeLogValue(item, secrets, depth + 1));
  return sanitizeLogFields(value as Readonly<Record<string, unknown>>, depth + 1, secrets);
}

/** Omits prompt, source-text and credential fields from structured log entries by default (spec.md §11). */
export function sanitizeLogFields(fields: Readonly<Record<string, unknown>>, depth = 0, secrets: readonly LogSecret[] = []): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (isRedactedLogKey(key)) continue;
    safe[key] = sanitizeLogValue(value, secrets, depth);
  }
  return safe;
}

/**
 * The log of a development process: each level goes to the console as one line of JSON, omitting prompts, source text
 * and secrets by default. `secrets` are the keys of the deployment (spec.md §11: no secret in a log). The log masks
 * each one by its value in each string that it writes, so a message of an error that states a key states `[REDACTED]`.
 */
export function consoleLog(secrets: readonly LogSecret[] = []): WorkerLog {
  const line = (level: string, write: (text: string) => void) => (message: string, fields?: Readonly<Record<string, unknown>>) => {
    const safeFields = fields === undefined ? {} : sanitizeLogFields(fields, 0, secrets);
    write(JSON.stringify({ level, at: new Date().toISOString(), message: sanitizeLogText(message, MAX_LOG_TEXT_CHARS, secrets), ...safeFields }));
  };
  return {
    debug: line('debug', (text) => console.debug(text)),
    info: line('info', (text) => console.info(text)),
    warn: line('warn', (text) => console.warn(text)),
    error: line('error', (text) => console.error(text)),
  };
}

/**
 * The settings of the worker pools on `absurd-sdk` 0.5.1. The lease and the poll interval are the values of the spike
 * of the coordinator (T005), and the two limits of the attempts are its constants for the crash tests
 * (`spikes/absurd-coordinator/README.md`). No measurement supports the other values: they are defaults.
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
  /** The name of the research provider of the live mode: `cerebras` or `openai-compatible`. */
  researchProvider: 'RESEARCH_PROVIDER',
  /** The provider of the `sota` report writer: `anthropic`. */
  frontierProvider: 'FRONTIER_PROVIDER',
  /** The model of the `sota` report writer. The placeholder of `.env.example` and an empty value configure no frontier writer. */
  frontierModel: 'FRONTIER_MODEL',
  /** The key of the frontier writer: the key of the provider `anthropic`. */
  frontierApiKey: 'ANTHROPIC_API_KEY',
  /** The base address of the `openai-compatible` server, for example `http://127.0.0.1:8123/v1`. */
  researchBaseUrl: 'RESEARCH_BASE_URL',
  /** `hosted` or `local`. The profile `local` refuses each hosted model adapter. */
  inferenceProfile: 'INFERENCE_PROFILE',
  /** The decision provider: `jev`, `perplexity` or `systemone`. The worker reads it in the two modes, and `jev` is the value without the variable. */
  decisionProvider: 'DECISION_PROVIDER',
  /** The base address of the `systemone` server, for example `http://127.0.0.1:8123/v1`. */
  decisionBaseUrl: 'DECISION_BASE_URL',
  /** The most requests that the process sends at the same time to one local runtime. */
  localRuntimeLimit: 'LOCAL_RUNTIME_MAX_INFLIGHT',
  /** The time that one provider call has, in milliseconds (`callBudgetMs`). */
  callBudget: 'WORKER_CALL_BUDGET_MS',
  /** A JSON array of regular expressions. A search result whose link matches one of them gives no source. */
  refusedLinkPatterns: 'SEARCH_REFUSED_LINK_PATTERNS',
  /** `DECISION_MODEL`. Without the variable, a hosted decision adapter requests the model of its measured configuration. */
  decisionModel: 'DECISION_MODEL',
  /** The key of Jev, the decision provider `jev`, in the live mode. */
  decisionApiKey: 'TYPESAFE_API_KEY',
  /** The key of Perplexity, the decision provider `perplexity`, in the live mode. */
  perplexityApiKey: 'PERPLEXITY_API_KEY',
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
