import {
  OperatorRefusal,
  applyRetention,
  deleteRun,
  retentionPolicyOf,
  type OperatorEnvironment,
  type OperatorOptions,
} from './retention';

/** The command that the arguments of the process state: the retention policy of the deployment, or the deletion of one run. */
export type OperatorCommand =
  | { readonly command: 'retention' }
  | { readonly command: 'delete'; readonly runId: string };

const USAGE = 'Usage: bun run ops:retention, or bun run ops:delete-run <run id>';

/** The command of the arguments. Arguments that the usage does not name are a refusal. */
export function commandOf(argv: readonly string[]): OperatorCommand {
  const [verb, runId, ...rest] = argv;
  if (rest.length > 0) throw new OperatorRefusal(USAGE);
  if (verb === 'retention' && runId === undefined) return { command: 'retention' };
  if (verb === 'delete' && runId !== undefined && runId.trim() !== '') return { command: 'delete', runId: runId.trim() };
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
