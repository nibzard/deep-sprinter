import { Buffer } from 'node:buffer';
import { hasUnstorableText, type EvidenceLedger } from '../research/evidence/index';
import type { ReportArtifact, ReportDraft } from '../research/reports/index';
import { isTerminalStatus, type Id, type ISODateTime, type ResearchRun } from '../research/runs/index';
import type { RunEvent, RunPhase, RunStats, RunTimings } from './index';
import type {
  CreateRunOutcome,
  EventRecords,
  EvidenceRecords,
  NewRunRecord,
  ReportRecords,
  RunCursor,
  RunHead,
  RunRecords,
  RunStore,
  RunUsageReader,
  RunView,
  StoreErrorCode,
  StoredTask,
  TaskRecords,
  TaskState,
} from './ports';
import { coverageOf, EMPTY_STATS, EMPTY_USAGE, STAMPED_STAGES, timingsOf } from './snapshot';
import { parseContract } from './validation/errors';
import { STORE_LIMITS } from './validation/limits';
import { RunEventPayloadSchema } from './validation/schemas';

/** Everything that the store has of one run. The delete of the run removes this record. */
interface RunRecord {
  run: ResearchRun;
  idempotencyKey: string;
  requestHash: string;
  createdAt: ISODateTime;
  /** The time of the receipt of the run by the store, on the clock of the store. */
  receivedAt: ISODateTime;
  updatedAt: ISODateTime;
  /** The last event sequence that the run allocated. */
  eventWatermark: number;
  events: readonly RunEvent[];
  phase?: RunPhase;
  stats: RunStats;
  stageStarts: RunTimings;
  ledger: EvidenceLedger | null;
  /** The captured content of each source of the ledger, by source identifier, with its storage timestamp. */
  captures: ReadonlyMap<Id, { readonly content: string; readonly storedAt: ISODateTime }>;
  reports: readonly ReportArtifact[];
  drafts: readonly ReportDraft[];
  tasks: readonly StoredTask[];
  /** The last identifier of a task and the last completion sequence of the run. */
  taskSequence: number;
  resultSeq: number;
}

/** The state that each store of one `InMemoryRunStore` shares. A transaction replaces `records` when it commits. */
interface Shared {
  records: Map<Id, RunRecord>;
  /** The transactions run one at a time, in the order in which they start. */
  tail: Promise<unknown>;
  now: () => ISODateTime;
  usage?: RunUsageReader;
}

/** The error of an adapter of the port. `PersistenceError` has the same codes. */
class Refusal extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

const NO_EVENTS: readonly RunEvent[] = [];
const NO_CAPTURES: ReadonlyMap<Id, { readonly content: string; readonly storedAt: ISODateTime }> = new Map();
const NO_REPORTS: readonly ReportArtifact[] = [];
const NO_DRAFTS: readonly ReportDraft[] = [];
const NO_TASKS: readonly StoredTask[] = [];

const TASK_PAGE_SIZE = 500;
const NOT_STARTED: readonly TaskState[] = ['intended', 'queued'];
const NOT_ENDED: readonly TaskState[] = ['intended', 'queued', 'running'];
const UNFINISHED: readonly TaskState[] = ['queued', 'running'];
const ENDED: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];

function notFound(runId: Id): Refusal {
  return new Refusal('not_found', `Run "${runId}" does not exist, or it belongs to another owner than the store.`);
}

/** The order of the list: the time of creation and then the identifier, the newest first. */
function newestFirst(left: RunRecord, right: RunRecord): number {
  return Date.parse(right.createdAt) - Date.parse(left.createdAt) || compareText(right.run.id, left.run.id);
}

/** `true` when the run comes before the position that `cursor` names, so that it is on the next page. */
function isBeforeCursor(record: RunRecord, cursor: RunCursor): boolean {
  const byTime = Date.parse(record.createdAt) - Date.parse(cursor.createdAt);
  return byTime < 0 || (byTime === 0 && compareText(record.run.id, cursor.id) < 0);
}

/**
 * The run of a record and the time at which its synthesis started, without the details of a view. The store keeps the
 * time at which a run enters each stage, so a run in `synthesizing` has that time.
 */
function headOf({ run, stageStarts }: RunRecord): RunHead {
  const { synthesizing } = stageStarts;
  return { run, ...(synthesizing === undefined ? {} : { synthesisStartedAt: synthesizing }) };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The time of the store on the clock of the process that made the run. The store measures the time of a run on its own clock. */
function stamped({ createdAt, receivedAt }: Pick<RunRecord, 'createdAt' | 'receivedAt'>, now: ISODateTime): ISODateTime {
  return new Date(Date.parse(createdAt) + Date.parse(now) - Date.parse(receivedAt)).toISOString();
}

async function createRecord(
  records: Map<Id, RunRecord>,
  input: NewRunRecord,
  owner: Id | null,
  viewOf: (record: RunRecord) => Promise<RunView>,
  /** The time of the receipt of the run, on the clock of the store. */
  receivedAt: ISODateTime,
): Promise<CreateRunOutcome> {
  const { run } = input;
  if (owner !== null && owner !== run.ownerId) {
    throw new Refusal('invalid', `The store of one owner does not make a run for the owner "${run.ownerId}".`);
  }
  // The store looks for the key before the identifier, as the store on PostgreSQL does. A statement that ran before
  // then finds its run, also when the identifier is the same.
  const first = [...records.values()].find(
    (record) => record.run.ownerId === run.ownerId && record.idempotencyKey === input.idempotencyKey,
  );
  if (first !== undefined) {
    return first.requestHash === input.requestHash ? { outcome: 'existing', stored: await viewOf(first) } : { outcome: 'conflict' };
  }
  // No run has this key. A run with this identifier has another key, so the store makes no second run with it.
  if (records.has(run.id)) throw new Refusal('conflict', `The store made no run for the idempotency key "${input.idempotencyKey}".`);
  const record: RunRecord = {
    run,
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    createdAt: run.createdAt,
    receivedAt,
    updatedAt: run.createdAt,
    eventWatermark: 0,
    events: NO_EVENTS,
    stats: EMPTY_STATS,
    stageStarts: {},
    ledger: null,
    captures: NO_CAPTURES,
    reports: NO_REPORTS,
    drafts: NO_DRAFTS,
    tasks: NO_TASKS,
    taskSequence: 0,
    resultSeq: 0,
  };
  records.set(run.id, record);
  return { outcome: 'created', stored: await viewOf(record) };
}

/**
 * The store of the service in the memory of the process. It implements `RunStore` for the tests and for a local run
 * without PostgreSQL. It keeps the rules of the store that the use cases depend on:
 *
 * - Ownership. A store of the system reads and writes each run. `forOwner` makes a store that sees one owner only.
 * - Atomicity. The work of a transaction sees its own writes. When the work fails, the store changes nothing, because
 *   the transaction works on a draft of the records.
 * - Serialization. The transactions run one at a time, as the writers of one run do on PostgreSQL.
 */
export class InMemoryRunStore implements RunStore {
  readonly runs: RunRecords;
  readonly events: EventRecords;
  readonly evidence: EvidenceRecords;
  readonly reports: ReportRecords;
  readonly tasks: TaskRecords;

  private constructor(
    private readonly shared: Shared,
    /** The draft of the open transaction. A store that is not in a transaction does not use it. */
    private readonly draft: Map<Id, RunRecord>,
    /** `null` for a store of the system. */
    private readonly owner: Id | null,
    /** `true` in the store that a transaction receives. */
    private readonly open: boolean,
  ) {
    const viewOf = async (record: RunRecord): Promise<RunView> => {
      const { run, createdAt, updatedAt, eventWatermark, ledger, phase, stats, stageStarts } = record;
      const now = Date.parse(stamped(record, this.shared.now()));
      const usage = await (this.shared.usage?.summarize(run.id) ?? EMPTY_USAGE);
      // The store keeps the time at which a run enters each of its stages.
      return {
        run,
        createdAt,
        updatedAt,
        eventWatermark,
        ...(phase === undefined ? {} : { phase }),
        stats,
        timings: timingsOf(stageStarts, run.status, Date.parse(createdAt), Date.parse(updatedAt), now),
        coverage: coverageOf(ledger?.coverage ?? [], ledger?.plan?.requiredQuestions.length ?? 0),
        usage: { ...usage, sources: new Set(ledger?.sources.map(({ canonicalUrl }) => canonicalUrl)).size },
        cards: ledger?.cards ?? [],
      };
    };
    this.runs = {
      create: (input) => this.exclusive((records) => createRecord(records, input, this.owner, viewOf, this.shared.now())),
      find: async (runId) => {
        const record = this.readable(runId);
        return record === null ? null : viewOf(record);
      },
      head: async (runId) => {
        const record = this.readable(runId);
        return record === null ? null : headOf(record);
      },
      list: async ({ limit, before }) => {
        const matching = [...this.rows.values()]
          .filter((record) => this.owns(record) && (before === undefined || isBeforeCursor(record, before)))
          .sort(newestFirst);
        const page = matching.slice(0, limit);
        const last = page.at(-1);
        return {
          runs: await Promise.all(page.map(viewOf)),
          // `nextBefore` is `null` on the last page: no run follows it.
          nextBefore: matching.length > limit && last !== undefined ? { createdAt: last.createdAt, id: last.run.id } : null,
        };
      },
      // The transactions of this store run one at a time, so the lock only refuses a run that the store cannot write.
      lock: async (runId) => viewOf(this.writable(this.rows, runId)),
      sealIntake: (runId, intake) => this.exclusive((records) => {
        const record = this.writable(records, runId);
        const { run } = record;
        if (run.status !== 'researching' || run.configuration.intake !== undefined) return;
        records.set(runId, { ...record, run: { ...run, configuration: Object.freeze({ ...run.configuration, intake }) } });
      }),
      update: (runId, mutate) =>
        this.exclusive(async (records) => {
          const record = this.writable(records, runId);
          // The function of the domain runs on the record that this store locked, so its read loses no change.
          const next = mutate(record.run);
          const unchanged =
            next.status === record.run.status &&
            next.stopReason === record.run.stopReason &&
            next.finalizeRequested === record.run.finalizeRequested;
          if (unchanged) {
            const view = await viewOf(record);
            return { before: view, after: view };
          }
          const updatedAt = stamped(record, this.shared.now());
          // A run that enters a stage keeps the time of that change as the start of the stage.
          const entered = next.status !== record.run.status && (STAMPED_STAGES as readonly string[]).includes(next.status);
          const stageStarts = entered ? { ...record.stageStarts, [next.status as keyof RunTimings]: Date.parse(updatedAt) } : record.stageStarts;
          const changed: RunRecord = { ...record, run: next, updatedAt, stageStarts };
          records.set(runId, changed);
          const [before, after] = await Promise.all([viewOf(record), viewOf(changed)]);
          return { before, after };
        }),
      delete: (runId) =>
        this.exclusive((records) => {
          this.writable(records, runId);
          records.delete(runId);
        }),
      // The transactions of this store run one at a time, so the owner needs no lock.
      lockOwner: async () => undefined,
      countActive: async () =>
        [...this.rows.values()].filter((record) => this.owns(record) && !isTerminalStatus(record.run.status)).length,
      deleteExpired: (cutoff) =>
        this.exclusive((records) => {
          const cutoffMs = Date.parse(cutoff);
          let deleted = 0;
          for (const [id, record] of records) {
            if (this.owns(record) && isTerminalStatus(record.run.status) && Date.parse(record.updatedAt) < cutoffMs) {
              records.delete(id);
              deleted += 1;
            }
          }
          return deleted;
        }),
    };
    this.events = {
      append: (runId, payloads, { at }) =>
        this.exclusive((records) => {
          const events = payloads.map((payload) => parseContract(RunEventPayloadSchema, payload));
          const record = this.writable(records, runId);
          const first = record.eventWatermark + 1;
          const stored = events.map((payload, index) => ({ runId, seq: first + index, createdAt: at, ...payload }));
          const phase = events.findLast((event) => event.type === 'run.phase')?.phase;
          const latest = events.findLast((event) => event.type === 'run.stats');
          records.set(runId, {
            ...record,
            eventWatermark: first + events.length - 1,
            events: [...record.events, ...stored],
            ...(phase === undefined ? {} : { phase }),
            ...(latest === undefined ? {} : { stats: { activeBranches: latest.activeBranches, sourcesExamined: latest.sourcesExamined, findings: latest.findings } }),
          });
          return stored;
        }),
      listAfter: async (runId, afterSeq, limit) => {
        const record = this.readable(runId);
        return record === null ? [] : record.events.filter((event) => event.seq > afterSeq).slice(0, limit);
      },
      latest: async (runId, types) => {
        const record = this.readable(runId);
        return record === null ? null : (record.events.findLast((event) => types.includes(event.type)) ?? null);
      },
    };
    this.evidence = {
      // `null` is a run without a ledger. A run that the store cannot read refuses, as the store on PostgreSQL does.
      loadLedger: async (runId) => {
        const record = this.readable(runId);
        if (record === null) throw notFound(runId);
        return record.ledger;
      },
      saveLedger: (ledger) =>
        this.exclusive((records) => {
          const record = this.writable(records, ledger.runId);
          records.set(ledger.runId, { ...record, ledger });
        }),
      saveCaptures: (runId, captures) =>
        this.exclusive((records) => {
          const record = this.writable(records, runId);
          // The store keeps the limit in size of its content, and it keeps no content with U+0000 or a lone surrogate. It
          // checks each capture before the first write.
          for (const { snapshot, content } of captures) {
            if (Buffer.byteLength(content, 'utf8') > STORE_LIMITS.sourceContentBytes) {
              throw new Refusal('too_large', `The captured content of the source "${snapshot.id}" is above the limit in size.`);
            }
            if (hasUnstorableText(content)) {
              throw new Refusal('invalid', `The captured content of the source "${snapshot.id}" has U+0000 or a lone surrogate. The store cannot keep it as it is.`);
            }
          }
          // The store accepts a capture only for a source that the ledger has, and a source keeps its first content.
          const known = new Set(record.ledger?.sources.map((source) => source.id));
          const next = new Map(record.captures);
          for (const { snapshot, content } of captures) {
            if (snapshot.runId !== runId) {
              throw new Refusal('invalid', `The source "${snapshot.id}" belongs to the run "${snapshot.runId}", not to the run "${runId}".`);
            }
            if (known.has(snapshot.id) && !next.has(snapshot.id)) next.set(snapshot.id, { content, storedAt: this.shared.now() });
          }
          records.set(runId, { ...record, captures: next });
        }),
      listSources: async (runId) => [...(this.readable(runId)?.ledger?.sources ?? [])],
      findContent: async (runId, sourceId) => this.readable(runId)?.captures.get(sourceId)?.content ?? null,
      deleteExpiredCaptures: (cutoff) =>
        this.exclusive((records) => {
          const cutoffMs = Date.parse(cutoff);
          let deleted = 0;
          for (const [id, record] of records) {
            if (!this.owns(record) || record.captures.size === 0) continue;
            const remaining = new Map<Id, { readonly content: string; readonly storedAt: ISODateTime }>();
            for (const [sourceId, entry] of record.captures) {
              if (Date.parse(entry.storedAt) < cutoffMs) deleted += 1;
              else remaining.set(sourceId, entry);
            }
            if (remaining.size !== record.captures.size) records.set(id, { ...record, captures: remaining });
          }
          return deleted;
        }),
    };
    this.reports = {
      saveReport: (artifact) =>
        this.exclusive((records) => {
          const record = this.writable(records, artifact.runId);
          // A version does not change: when the store has the version, it keeps that report.
          const stored = record.reports.find((report) => report.version === artifact.version);
          if (stored !== undefined) return stored;
          records.set(artifact.runId, { ...record, reports: [...record.reports, artifact] });
          return artifact;
        }),
      findLatestReport: async (runId) => {
        const record = this.readable(runId);
        return record === null ? null : ([...record.reports].sort((left, right) => right.version - left.version)[0] ?? null);
      },
      saveReportDraft: (draft) =>
        this.exclusive((records) => {
          const record = this.writable(records, draft.runId);
          // A new text of the same version replaces the stored text.
          const drafts = record.drafts.some((item) => item.version === draft.version)
            ? record.drafts.map((item) => (item.version === draft.version ? draft : item))
            : [...record.drafts, draft];
          records.set(draft.runId, { ...record, drafts });
          return draft;
        }),
      findLatestDraft: async (runId) => {
        const record = this.readable(runId);
        return record === null ? null : ([...record.drafts].sort((left, right) => right.version - left.version)[0] ?? null);
      },
    };
    this.tasks = {
      admit: (intent) =>
        this.exclusive((records) => {
          const record = this.writable(records, intent.runId);
          const existing = record.tasks.find((task) => task.taskKey === intent.taskKey);
          if (existing !== undefined) return { task: existing, created: false };
          const at = this.shared.now();
          const task: StoredTask = {
            id: record.taskSequence + 1,
            runId: intent.runId,
            taskType: intent.taskType,
            taskKey: intent.taskKey,
            attempt: intent.attempt ?? 1,
            state: 'intended',
            queueName: null,
            absurdTaskId: null,
            input: intent.input ?? null,
            result: null,
            error: null,
            resultSeq: null,
            createdAt: at,
            updatedAt: at,
            startedAt: null,
            completedAt: null,
          };
          records.set(intent.runId, { ...record, tasks: [...record.tasks, task], taskSequence: task.id });
          return { task, created: true };
        }),
      get: async (runId, taskKey) => this.readable(runId)?.tasks.find((task) => task.taskKey === taskKey) ?? null,
      list: async (runId, { state, limit } = {}) => {
        const record = this.readable(runId);
        return record === null ? [] : record.tasks.filter((task) => state === undefined || task.state === state).slice(0, limit ?? TASK_PAGE_SIZE);
      },
      listOpen: async ({ limit } = {}) =>
        [...this.rows.values()]
          .filter((record) => this.owns(record))
          .flatMap((record) => record.tasks)
          .filter((task) => !ENDED.includes(task.state))
          .sort((left, right) => compareText(left.createdAt, right.createdAt) || left.id - right.id)
          .slice(0, limit ?? TASK_PAGE_SIZE),
      listSucceededAfter: async (runId, afterSeq, limit = TASK_PAGE_SIZE) => {
        const record = this.readable(runId);
        return record === null
          ? []
          : record.tasks
              .filter((task) => task.state === 'succeeded' && (task.resultSeq ?? 0) > afterSeq)
              .sort((left, right) => (left.resultSeq ?? 0) - (right.resultSeq ?? 0))
              .slice(0, limit);
      },
      markDispatched: (runId, taskKey, dispatch) =>
        this.changeTask(runId, taskKey, NOT_STARTED, (task, at) => ({
          ...task,
          state: 'queued',
          queueName: dispatch.queueName,
          absurdTaskId: dispatch.absurdTaskId,
          updatedAt: at,
        })),
      start: (runId, taskKey) =>
        this.changeTask(runId, taskKey, NOT_ENDED, (task, at) => ({
          ...task,
          state: 'running',
          startedAt: task.startedAt ?? at,
          updatedAt: at,
        })),
      complete: (runId, taskKey, result) =>
        this.changeTask(runId, taskKey, UNFINISHED, (task, at, record) => ({
          task: { ...task, state: 'succeeded', result, resultSeq: record.resultSeq + 1, completedAt: at, updatedAt: at },
          resultSeq: record.resultSeq + 1,
        })),
      fail: (runId, taskKey, error) =>
        this.changeTask(runId, taskKey, UNFINISHED, (task, at) => ({
          ...task,
          state: 'failed',
          error,
          completedAt: at,
          updatedAt: at,
        })),
      cancel: (runId, taskKey) =>
        this.changeTask(runId, taskKey, NOT_STARTED, (task, at) => ({
          ...task,
          state: 'cancelled',
          completedAt: at,
          updatedAt: at,
        })),
      // The store of the memory has no coordinator that waits for an event.
      wake: async () => undefined,
    };
  }

  /** Changes the state of a task. The task must have one of `states`, or the store refuses with `conflict`. */
  private changeTask(
    runId: Id,
    taskKey: string,
    states: readonly TaskState[],
    write: (task: StoredTask, at: ISODateTime, record: RunRecord) => StoredTask | { task: StoredTask; resultSeq: number },
  ): Promise<StoredTask> {
    return this.exclusive((records) => {
      const record = this.writable(records, runId);
      const task = record.tasks.find((item) => item.taskKey === taskKey);
      if (task === undefined) throw notFound(runId);
      if (!states.includes(task.state)) {
        throw new Refusal('conflict', `The task "${taskKey}" of run "${runId}" has the state "${task.state}". This change needs the state ${states.join(' or ')}.`);
      }
      const written = write(task, this.shared.now(), record);
      const next = 'task' in written ? written.task : written;
      records.set(runId, {
        ...record,
        tasks: record.tasks.map((item) => (item.taskKey === taskKey ? next : item)),
        ...('task' in written ? { resultSeq: written.resultSeq } : {}),
      });
      return next;
    });
  }

  static open(options: { now?: () => ISODateTime; usage?: RunUsageReader } = {}): InMemoryRunStore {
    const shared: Shared = {
      records: new Map(),
      tail: Promise.resolve(),
      now: options.now ?? (() => new Date().toISOString()),
      ...(options.usage === undefined ? {} : { usage: options.usage }),
    };
    return new InMemoryRunStore(shared, shared.records, null, false);
  }

  forOwner(ownerId: Id): RunStore {
    return new InMemoryRunStore(this.shared, this.draft, ownerId, this.open);
  }

  transaction<T>(work: (tx: RunStore) => Promise<T>): Promise<T> {
    if (this.open) return work(this);
    return this.exclusive((records) => work(new InMemoryRunStore(this.shared, records, this.owner, true)));
  }

  /** The records that this store reads: the committed records, or the draft of the open transaction. */
  private get rows(): Map<Id, RunRecord> {
    return this.open ? this.draft : this.shared.records;
  }

  private owns(record: RunRecord): boolean {
    return this.owner === null || record.run.ownerId === this.owner;
  }

  private readable(runId: Id): RunRecord | null {
    const record = this.rows.get(runId);
    return record !== undefined && this.owns(record) ? record : null;
  }

  private writable(records: Map<Id, RunRecord>, runId: Id): RunRecord {
    const record = records.get(runId);
    if (record === undefined || !this.owns(record)) throw notFound(runId);
    return record;
  }

  /**
   * Runs the work with records that it can change. In a transaction, the work joins the open transaction. Outside a
   * transaction, it waits for the transaction that runs, and it works on a draft that becomes the committed records
   * when the work succeeds.
   */
  private exclusive<T>(work: (records: Map<Id, RunRecord>) => Promise<T> | T): Promise<T> {
    if (this.open) return Promise.resolve().then(() => work(this.draft));
    const previous = this.shared.tail;
    let release: () => void = () => {};
    this.shared.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await previous;
      const draft = new Map(this.shared.records);
      try {
        const result = await work(draft);
        this.shared.records = draft;
        return result;
      } finally {
        release();
      }
    })();
  }
}
