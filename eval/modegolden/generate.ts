import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { migrate, PostgresStore } from '../../src/persistence/index';
import type { ResearchDossier } from '../../src/research/evidence/index';
import { FIXTURE_TIME_MS, loadFixtureSet, usageSummaryOf } from '../../src/providers/index';
import { isTerminalStatus } from '../../src/research/runs/index';
import { startWorker, type WorkerHandle, type WorkerLog } from '../../src/worker/index';
import { createPrivateDatabase } from '../../spikes/absurd-coordinator/testing/pg';
import fixtures from './fixtures.json';

const OWNER = 'modegolden';
const USAGE = 'Usage: bun run eval/modegolden/generate.ts OUTPUT_DIR [--now EPOCH_MS]';

/** The log of the replay: a warning and an error go to the error stream, and the other lines stay out. */
const log: WorkerLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message) => console.error(message),
  error: (message) => console.error(message),
};

interface Options {
  readonly output: string;
  /** The one clock of the replay, in UTC milliseconds. */
  readonly now: () => number;
}

function optionsOf(args: readonly string[]): Options | string {
  const [output, flag, value, ...extra] = args;
  if (!output || extra.length > 0 || (flag !== undefined && (flag !== '--now' || value === undefined))) return USAGE;
  if (flag === undefined) return { output, now: () => FIXTURE_TIME_MS };
  const time = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(time)) return `${USAGE}\n--now needs a count of UTC milliseconds.`;
  return { output, now: () => time };
}

/** The ledger as data that two replays can compare: its counts, and a digest of the order of its sources and claims. */
function evidenceOf(dossier: ResearchDossier) {
  const order = JSON.stringify({
    sources: dossier.sources.map((source) => source.url),
    claims: dossier.claims.map((claim) => [claim.text, claim.status, claim.requiredQuestionIds]),
    coverage: dossier.coverage.map((entry) => [entry.requiredQuestionId, entry.state]),
  });
  return {
    frozenAt: dossier.frozenAt,
    stopReason: dossier.stopReason,
    sources: dossier.sources.length,
    passages: dossier.passages.length,
    claims: dossier.claims.length,
    coverage: dossier.coverage.map((entry) => entry.state),
    unresolved: dossier.unresolved.length,
    order: createHash('sha256').update(order).digest('hex'),
  };
}

async function replay(
  worker: WorkerHandle,
  ledger: PostgresStore['providerAttempts'],
  fixture: ReturnType<typeof loadFixtureSet>['cases'][number],
  options: Options,
): Promise<void> {
  const { id } = await worker.operations.createRun(OWNER, {
    topic: fixture.question,
    depth: 'quick',
    harness: { type: 'massively_parallel' },
    idempotencyKey: `modegolden-${fixture.id}`,
  });
  // The elapsed time is real: the clock of the run is not the clock of this wait.
  const deadline = performance.now() + 60_000;
  for (;;) {
    const run = await worker.operations.getRun(OWNER, id);
    if (isTerminalStatus(run.status)) {
      const { draft, report, ledger: evidence } = await worker.operations.loadRun(id);
      const dossier = evidence?.dossier;
      if (draft?.origin !== 'fallback' || !report?.markdown || !dossier || run.stopReason === undefined) {
        throw new Error(`${fixture.id} ended with ${run.status} and ${run.stopReason} without a fallback report.`);
      }
      const attempts = await ledger.listAttempts(id);
      const paidCalls = attempts.filter(({ provider }) => provider !== 'fixture').length;
      if (paidCalls !== 0 || attempts.length === 0 || attempts.some(({ status }) => status === 'pending')) {
        throw new Error(`${fixture.id} did not finish with settled fixture attempts only.`);
      }
      const { byProvider, ...totals } = usageSummaryOf(attempts);
      // The usage comes from the prices of the fixture adapters. It is no spend.
      const calls = attempts
        .map(({ operation, status, startedAtMs, endedAtMs, durationMs, usage, charge }) => ({
          operation,
          status,
          startedAtMs,
          endedAtMs,
          durationMs,
          usage,
          charge,
        }))
        .map((call) => JSON.stringify(call))
        .sort()
        .map((call) => JSON.parse(call));
      const usage = {
        status: run.status,
        stopReason: run.stopReason,
        verification: report.verificationStatus,
        paidCalls,
        simulated: true,
        usage: { ...totals, byProvider: [...byProvider].sort((a, b) => a.provider.localeCompare(b.provider)) },
        calls,
      };
      await writeFile(join(options.output, `${fixture.id}.md`), report.markdown);
      await writeFile(join(options.output, `${fixture.id}.usage.json`), `${JSON.stringify(usage, null, 2)}\n`);
      await writeFile(join(options.output, `${fixture.id}.evidence.json`), `${JSON.stringify(evidenceOf(dossier), null, 2)}\n`);
      console.log(`${fixture.id} ${run.stopReason}, ${attempts.length} fixture attempts, ${paidCalls} paid calls`);
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error(`${fixture.id} did not finish in 60 seconds. Last status was ${run.status}.`);
    }
    await Bun.sleep(50);
  }
}

async function generate(options: Options): Promise<void> {
  const { cases } = loadFixtureSet(fixtures);
  await mkdir(options.output, { recursive: true });

  // A fixed name gives one cleanup block for this operation, and it replaces a cluster that an interrupted replay left.
  const database = await createPrivateDatabase({ suffix: 'modegolden' });
  const systemDate = Date;
  try {
    // Two services of the coordinator read the system clock: `src/worker/coordinator.ts` gives no `identity` to its
    // two services of `createResearchService`. The time of the freeze of a dossier and the time of the events that
    // these services write come from `new Date()` there, not from the clock of the worker. The replay gives
    // `new Date()` without an argument the time of its own clock. `Date.now()` and `new Date(time)` do not change.
    globalThis.Date = new Proxy(systemDate, {
      construct(target, args, newTarget) {
        return Reflect.construct(target, args.length === 0 ? [options.now()] : args, newTarget);
      },
    });
    const pool = new pg.Pool({ connectionString: database.url });
    try {
      await migrate(pool);
      const worker = await startWorker({
        databaseUrl: database.url,
        mode: 'fixture',
        environment: 'test',
        workerName: 'modegolden',
        providers: { fixtures },
        now: options.now,
        log,
      });
      try {
        const { providerAttempts } = PostgresStore.open(pool);
        for (const fixture of cases) await replay(worker, providerAttempts, fixture, options);
      } finally {
        await worker.close();
      }
    } finally {
      globalThis.Date = systemDate;
      await pool.end();
    }
  } finally {
    await database.close();
  }
}

const options = optionsOf(Bun.argv.slice(2));
if (typeof options === 'string') {
  console.error(options);
  process.exitCode = 1;
} else {
  await generate(options);
}
