import {
  OperatorRefusal,
  applyRetention,
  deleteRun,
  retentionPolicyOf,
  type OperatorEnvironment,
  type OperatorOptions,
} from './retention';
import { inspectRun } from './inspect';

/** The command that the arguments of the process state. */
export type OperatorCommand =
  | { readonly command: 'retention' }
  | { readonly command: 'inspect'; readonly runId?: string; readonly full: boolean }
  | { readonly command: 'delete'; readonly runId: string };

const USAGE = 'Usage: bun run ops:retention, bun run ops:inspect-run [<run id> [--full]], or bun run ops:delete-run <run id>';

/** The command of the arguments. Arguments that the usage does not name are a refusal. */
export function commandOf(argv: readonly string[]): OperatorCommand {
  const [verb, argument, flag, ...rest] = argv;
  const runId = argument?.trim();
  if (rest.length > 0) throw new OperatorRefusal(USAGE);
  if (verb === 'inspect') {
    if (runId === undefined && flag === undefined) return { command: 'inspect', full: false };
    if (runId && !runId.startsWith('--') && (flag === undefined || flag === '--full')) return { command: 'inspect', runId, full: flag === '--full' };
  }
  if (flag === undefined && verb === 'retention' && runId === undefined) return { command: 'retention' };
  if (flag === undefined && verb === 'delete' && runId) return { command: 'delete', runId };
  throw new OperatorRefusal(USAGE);
}

export interface CommandOptions extends OperatorOptions {
  /** Writes the message of a refusal. The default writes to the standard error. */
  readonly error?: (line: string) => void;
}

/**
 * Runs one operator command with the variables of the deployment. The result is the exit status of the process: `0`
 * when the command ran, and `1` after a refusal or a failure of the database. A refusal changes nothing.
 */
export async function runOperatorCommand(command: OperatorCommand, environment: OperatorEnvironment = process.env, options: CommandOptions = {}): Promise<number> {
  const out = options.log ?? ((line: string): void => console.log(line));
  const error = options.error ?? ((line: string): void => console.error(line));
  try {
    const connectionString = environment.DATABASE_URL?.trim();
    if (!connectionString) {
      throw new OperatorRefusal(
        'DATABASE_URL is not set. It names the database of the runs, for example postgresql://postgres:postgres@127.0.0.1:5432/deep_sprinter.',
      );
    }
    if (command.command === 'retention') {
      const policy = retentionPolicyOf(environment);
      if (policy === undefined) {
        throw new OperatorRefusal(
          'The deployment states no retention duration. Set RESEARCH_RUN_RETENTION_DAYS, RESEARCH_SOURCE_RETENTION_DAYS, or both.',
        );
      }
      await applyRetention(connectionString, policy, { log: out, ...(options.now === undefined ? {} : { now: options.now }) });
    } else if (command.command === 'inspect') {
      out(JSON.stringify(await inspectRun(connectionString, command.runId, command.full), null, 2));
    } else {
      await deleteRun(connectionString, command.runId, { log: out, ...(options.now === undefined ? {} : { now: options.now }) });
    }
    return 0;
  } catch (failure) {
    error(`The operator command did not run. ${failure instanceof Error ? failure.message : String(failure)}`);
    return 1;
  }
}

// `bun run ops:retention` and `bun run ops:delete-run <run id>`.
if (import.meta.main) {
  let command: OperatorCommand;
  try {
    command = commandOf(process.argv.slice(2));
  } catch (failure) {
    console.error(`The operator command did not run. ${failure instanceof Error ? failure.message : String(failure)}`);
    process.exit(1);
  }
  runOperatorCommand(command).then(
    (status) => process.exit(status),
    (failure: unknown) => {
      console.error(`The operator command did not run. ${failure instanceof Error ? failure.message : String(failure)}`);
      process.exit(1);
    },
  );
}
