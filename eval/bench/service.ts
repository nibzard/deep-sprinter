/**
 * A local Deep Sprinter service for a check of the HTTP benchmark runner (T031): the `/v1` API and one worker in the
 * fixture mode, on a private database and a free port of the loopback interface. The fixture providers make no paid
 * call, so the usage that this service states is no spend.
 *
 * Usage: bun --no-env-file run eval/bench/service.ts [--owner PREFIX] [--port N] [--ready FILE] [--stop FILE]
 *
 * The service writes `{"origin", "pid"}` to the ready file. It stops at the end of its standard input, when the stop
 * file appears, or at SIGINT or SIGTERM. On each path it closes the worker and removes its database.
 */
import { existsSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { createApiHandler } from '../../src/api/index';
import { migrate } from '../../src/persistence/index';
import { startWorker, type WorkerLog } from '../../src/worker/index';
import { createPrivateDatabase } from '../../spikes/absurd-coordinator/testing/pg';
import { registerProcessCleanup, resourcePrefix } from '../../spikes/absurd-coordinator/testing/resources';
import fixtures from '../modegolden/fixtures.json';

const USAGE = 'Usage: bun --no-env-file run eval/bench/service.ts [--owner PREFIX] [--port N] [--ready FILE] [--stop FILE]';
/** The name of the database of the service, after the prefix of the resources. */
const SUFFIX = 'bench';

/** A log that keeps a warning and an error for the process that started the service. */
const log: WorkerLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message) => console.error(message),
  error: (message) => console.error(message),
};

/** The value of an option of the command line. */
function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function checkArguments(flags: string[]): void {
  for (let index = 2; index < process.argv.length; index += 2) {
    if (!flags.includes(process.argv[index]) || process.argv[index + 1] === undefined) throw new Error(USAGE);
  }
}

async function main(): Promise<void> {
  checkArguments(['--owner', '--port', '--ready', '--stop']);
  // The cleanup of Looper finds this process by the prefix in its command line. Register it before any resource exists.
  registerProcessCleanup(argument('--owner') ?? resourcePrefix());
  const database = await createPrivateDatabase({ suffix: SUFFIX });
  try {
    const pool = new pg.Pool({ connectionString: database.url });
    try {
      await migrate(pool);
      // The worker serves the fixture set of modegolden. A prompt that is one of its questions gives a run with
      // findings and a report. Each other prompt gives the run of an unknown question, which ends without a report.
      const worker = await startWorker({
        databaseUrl: database.url,
        mode: 'fixture',
        environment: 'test',
        workerName: `bench-${process.pid}`,
        settings: { reconcileIntervalMs: 250 },
        providers: { fixtures },
        log,
      });
      try {
        const server = Bun.serve({
          hostname: '127.0.0.1',
          port: Number(argument('--port') ?? 0),
          fetch: createApiHandler({ apiKey: process.env.DEEP_SPRINTER_API_KEY || null, environment: 'test', service: worker.operations }),
        });
        const ready = argument('--ready');
        if (ready !== undefined) {
          writeFileSync(ready, `${JSON.stringify({ origin: `http://127.0.0.1:${server.port}`, pid: process.pid })}\n`);
        }
        await new Promise<void>((resolve) => {
          const file = argument('--stop');
          let watch: Timer | undefined;
          const stop = async (): Promise<void> => {
            if (watch !== undefined) clearInterval(watch);
            await server.stop(true);
            resolve();
          };
          watch = setInterval(() => {
            if (file !== undefined && existsSync(file)) void stop();
          }, 250);
          process.on('SIGINT', () => void stop());
          process.on('SIGTERM', () => void stop());
          // The process that started the service closes its standard input to stop the service.
          void (async () => {
            const reader = Bun.stdin.stream().getReader();
            while (!(await reader.read()).done) {
              // The service reads its standard input only to know when it ends.
            }
          })().then(stop, stop);
        });
      } finally {
        await worker.close();
      }
    } finally {
      await pool.end();
    }
  } finally {
    await database.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
