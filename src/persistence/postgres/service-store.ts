import type { Pool } from 'pg';
import type { FindingCard } from '../../research/evidence/index';
import type { Id, ResearchRun } from '../../research/runs/index';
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
} from '../../service/index';
import type { StoredRun } from './runs';
import { PostgresStore } from './store';

function viewOf(stored: StoredRun, cards: readonly FindingCard[]): RunView {
  return {
    run: stored.run,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    eventWatermark: stored.eventWatermark,
    cards,
  };
}

/**
 * The adapter of the port `RunStore` of the service on PostgreSQL (spec.md §3.2: "PostgreSQL ... implement those
 * interfaces"). The adapter has no rule of its own: it gives the use cases the records of `PostgresStore`.
 *
 * - A view reads the run row before the cards. The watermark of the view is then not above its cards (spec.md §8.2).
 * - `forOwner` gives the store of one owner. Each statement of that store reads and writes the runs of that owner only.
 * - `transaction` runs its work on one connection and in one transaction of `PostgresStore`.
 */
export class PostgresRunStore implements RunStore {
  readonly runs: RunRecords;
  readonly events: EventRecords;
  readonly evidence: EvidenceRecords;
  readonly reports: ReportRecords;

  private constructor(private readonly store: PostgresStore) {
    this.runs = {
      create: async (input: NewRunRecord): Promise<CreateRunOutcome> => {
        const created = await this.store.runs.create(input);
        if (created.outcome === 'conflict') return { outcome: 'conflict' };
        return { outcome: created.outcome, stored: await this.viewOf(created.stored) };
      },
      find: async (runId: Id): Promise<RunView | null> => {
        const stored = await this.store.runs.find(runId);
        return stored === null ? null : this.viewOf(stored);
      },
      list: async ({ limit, before }: { limit: number; before?: RunCursor }) => {
        const page = await this.store.runs.list({ limit, before });
        // One statement reads the cards of the page.
        const cards = await this.store.evidence.cardsOf(page.runs.map((stored) => stored.run.id));
        return {
          runs: page.runs.map((stored) => viewOf(stored, cards.get(stored.run.id) ?? [])),
          nextBefore: page.nextBefore,
        };
      },
      lock: async (runId: Id): Promise<RunView> => this.viewOf(await this.store.runs.lock(runId)),
      update: async (runId: Id, mutate: (run: ResearchRun) => ResearchRun) => {
        const { before, after } = await this.store.runs.revise(runId, mutate);
        const cards = (await this.store.evidence.cardsOf([runId])).get(runId) ?? [];
        return { before: viewOf(before, cards), after: viewOf(after, cards) };
      },
      delete: async (runId: Id): Promise<void> => {
        await this.store.runs.delete(runId);
      },
    };
    this.events = {
      append: (runId, payloads, { at }) => this.store.events.append(runId, payloads, { at }),
      listAfter: (runId, afterSeq, limit) => this.store.events.listAfter(runId, afterSeq, limit),
    };
    this.evidence = {
      loadLedger: (runId) => this.store.evidence.loadLedger(runId),
      saveLedger: async (ledger) => {
        await this.store.evidence.saveLedger(ledger);
      },
      saveCaptures: async (runId, captures) => {
        await this.store.evidence.saveCaptures(runId, captures);
      },
      listSources: (runId) => this.store.evidence.listSources(runId),
      findContent: (runId, sourceId) => this.store.evidence.findContent(runId, sourceId),
    };
    this.reports = {
      saveReport: (artifact) => this.store.artifacts.saveReport(artifact),
      findLatestReport: (runId) => this.store.artifacts.findLatestReport(runId),
    };
  }

  static open(pool: Pool): PostgresRunStore {
    return new PostgresRunStore(PostgresStore.open(pool));
  }

  transaction<T>(work: (tx: RunStore) => Promise<T>): Promise<T> {
    return this.store.transaction((tx) => work(new PostgresRunStore(tx)));
  }

  forOwner(ownerId: Id): RunStore {
    return new PostgresRunStore(this.store.forOwner(ownerId));
  }

  private async viewOf(stored: StoredRun): Promise<RunView> {
    return viewOf(stored, (await this.store.evidence.cardsOf([stored.run.id])).get(stored.run.id) ?? []);
  }
}
