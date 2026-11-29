import type { EvidenceLedger } from '../research/evidence/index';
import type { ReportArtifact } from '../research/reports/index';
import type { Id, ISODateTime, ResearchRun } from '../research/runs/index';
import type { RunEvent } from './index';
import type {
  CreateRunOutcome,
  EventRecords,
  EvidenceRecords,
  NewRunRecord,
  ReportRecords,
  RunCursor,
  RunRecords,
  RunStore,
  RunView,
  StoreErrorCode,
} from './ports';
import { parseContract } from './validation/errors';
import { RunEventPayloadSchema } from './validation/schemas';

/** Everything that the store has of one run. The delete of the run removes this record. */
interface RunRecord {
  run: ResearchRun;
  idempotencyKey: string;
  requestHash: string;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
  /** The last event sequence that the run allocated. */
  eventWatermark: number;
  events: readonly RunEvent[];
  ledger: EvidenceLedger | null;
  /** The captured content of each source of the ledger, by source identifier. */
  captures: ReadonlyMap<Id, string>;
  reports: readonly ReportArtifact[];
}

/** The state that each store of one `InMemoryRunStore` shares. A transaction replaces `records` when it commits. */
interface Shared {
  records: Map<Id, RunRecord>;
  /** The transactions run one at a time, in the order in which they start. */
  tail: Promise<unknown>;
  now: () => ISODateTime;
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
const NO_CAPTURES: ReadonlyMap<Id, string> = new Map();
const NO_REPORTS: readonly ReportArtifact[] = [];

function viewOf(record: RunRecord): RunView {
  return {
    run: record.run,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    eventWatermark: record.eventWatermark,
    cards: record.ledger?.cards ?? [],
  };
}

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

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function createRecord(records: Map<Id, RunRecord>, input: NewRunRecord, owner: Id | null): CreateRunOutcome {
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
    return first.requestHash === input.requestHash ? { outcome: 'existing', stored: viewOf(first) } : { outcome: 'conflict' };
  }
  // No run has this key. A run with this identifier has another key, so the store makes no second run with it.
  if (records.has(run.id)) throw new Refusal('conflict', `The store made no run for the idempotency key "${input.idempotencyKey}".`);
  const record: RunRecord = {
    run,
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    createdAt: run.createdAt,
    updatedAt: run.createdAt,
    eventWatermark: 0,
    events: NO_EVENTS,
    ledger: null,
    captures: NO_CAPTURES,
    reports: NO_REPORTS,
  };
  records.set(run.id, record);
  return { outcome: 'created', stored: viewOf(record) };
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

  private constructor(
    private readonly shared: Shared,
    /** The draft of the open transaction. A store that is not in a transaction does not use it. */
    private readonly draft: Map<Id, RunRecord>,
    /** `null` for a store of the system. */
    private readonly owner: Id | null,
    /** `true` in the store that a transaction receives. */
    private readonly open: boolean,
  ) {
    this.runs = {
      create: (input) => this.exclusive((records) => createRecord(records, input, this.owner)),
      find: async (runId) => {
        const record = this.readable(runId);
        return record === null ? null : viewOf(record);
      },
      list: async ({ limit, before }) => {
        const matching = [...this.rows.values()]
          .filter((record) => this.owns(record) && (before === undefined || isBeforeCursor(record, before)))
          .sort(newestFirst);
        const page = matching.slice(0, limit);
        const last = page.at(-1);
        return {
          runs: page.map(viewOf),
          // `nextBefore` is `null` on the last page: no run follows it.
          nextBefore: matching.length > limit && last !== undefined ? { createdAt: last.createdAt, id: last.run.id } : null,
        };
      },
      // The transactions of this store run one at a time, so the lock only refuses a run that the store cannot write.
      lock: async (runId) => viewOf(this.writable(this.rows, runId)),
      update: (runId, mutate) =>
        this.exclusive((records) => {
          const record = this.writable(records, runId);
          // The function of the domain runs on the record that this store locked, so its read loses no change.
          const next = mutate(record.run);
          const unchanged =
            next.status === record.run.status &&
            next.stopReason === record.run.stopReason &&
            next.finalizeRequested === record.run.finalizeRequested;
          if (unchanged) {
            const view = viewOf(record);
            return { before: view, after: view };
          }
          const changed: RunRecord = { ...record, run: next, updatedAt: this.shared.now() };
          records.set(runId, changed);
          return { before: viewOf(record), after: viewOf(changed) };
        }),
      delete: (runId) =>
        this.exclusive((records) => {
          this.writable(records, runId);
          records.delete(runId);
        }),
    };
    this.events = {
      append: (runId, payloads, { at }) =>
        this.exclusive((records) => {
          const events = payloads.map((payload) => parseContract(RunEventPayloadSchema, payload));
          const record = this.writable(records, runId);
          const first = record.eventWatermark + 1;
          const stored = events.map((payload, index) => ({ runId, seq: first + index, createdAt: at, ...payload }));
          records.set(runId, { ...record, eventWatermark: first + events.length - 1, events: [...record.events, ...stored] });
          return stored;
        }),
      listAfter: async (runId, afterSeq, limit) => {
        const record = this.readable(runId);
        return record === null ? [] : record.events.filter((event) => event.seq > afterSeq).slice(0, limit);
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
          // The store accepts a capture only for a source that the ledger has, and a source keeps its first content.
          const known = new Set(record.ledger?.sources.map((source) => source.id));
          const next = new Map(record.captures);
          for (const { snapshot, content } of captures) {
            if (snapshot.runId !== runId) {
              throw new Refusal('invalid', `The source "${snapshot.id}" belongs to the run "${snapshot.runId}", not to the run "${runId}".`);
            }
            if (known.has(snapshot.id) && !next.has(snapshot.id)) next.set(snapshot.id, content);
          }
          records.set(runId, { ...record, captures: next });
        }),
      listSources: async (runId) => [...(this.readable(runId)?.ledger?.sources ?? [])],
      findContent: async (runId, sourceId) => this.readable(runId)?.captures.get(sourceId) ?? null,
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
    };
  }

  static open(options: { now?: () => ISODateTime } = {}): InMemoryRunStore {
    const shared: Shared = { records: new Map(), tail: Promise.resolve(), now: options.now ?? (() => new Date().toISOString()) };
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
