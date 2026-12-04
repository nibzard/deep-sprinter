import { resolveWriter, type ModelSelection, type ReportWriterMode, type RunPolicy, type WriterSelection } from '../../research/runs/index';
import { ProviderError } from '../errors';
import type { ReportWriter, TextModel } from '../index';
import { createModelReportWriter } from './writer';

/** A report writer of a process, with the provider and the model that the configuration of a run names for its mode. */
export interface ConfiguredWriter {
  readonly selection: WriterSelection;
  readonly writer: ReportWriter;
}

export type ReportWriters = readonly ConfiguredWriter[];

/**
 * The providers for which this build has an adapter of a frontier writer, a `TextModel` for the `sota` report writer
 * (spec.md §5.3).
 *
 * The API offers the mode `sota` for a provider of this list only (`src/api/configuration.ts`). So it offers no writer
 * that a worker of this build cannot make. The list is empty. T061 (round m4) adds the name of a provider here and the
 * adapter of that provider in the worker: the two changes make the offer of the API and the writers of the worker meet.
 */
export const FRONTIER_WRITER_PROVIDERS: readonly string[] = Object.freeze([]);

const sameModel = (left: ModelSelection, right: ModelSelection): boolean =>
  left.provider === right.provider && left.model === right.model && left.version === right.version;

const stated = (selection: ModelSelection): string =>
  `${selection.provider} with the model ${selection.model}${selection.version === undefined ? '' : ` in the version ${selection.version}`}`;

/** A defect of the configuration of the deployment for a report writer. The adapter sent nothing. */
function configurationError(provider: string, detail: string, message: string): ProviderError {
  return new ProviderError('adapter_error', { provider, operation: 'synthesize', detail, message, sent: false });
}

/**
 * The report writers of a process, from the policy of the deployment and its adapters (spec.md §5.3, §5.4).
 * - The `default` writer is on the research model. Admission writes that provider and that model in the configuration
 *   of each run that asks for `default`.
 * - The `sota` writer is on the frontier model of the deployment. The policy offers `sota` only when it names one.
 *
 * Each adapter must be the provider and the model that the policy names. Another adapter is a defect of the
 * configuration: the function throws an `adapter_error` with `sent: false` before any call.
 */
export function reportWritersOf(
  policy: RunPolicy,
  models: { readonly research?: TextModel; readonly frontier?: TextModel },
): ReportWriters {
  const writers = (['default', 'sota'] as const satisfies readonly ReportWriterMode[]).flatMap((mode) => {
    const selection = resolveWriter(policy, mode);
    if (selection === null) return [];
    const model = mode === 'sota' ? models.frontier : models.research;
    const detail = `configuration.writer.${mode}`;
    if (model === undefined) {
      throw configurationError(
        selection.provider,
        detail,
        `The process has no adapter for the ${mode} report writer, and the policy names ${stated(selection)}.`,
      );
    }
    if (!sameModel(selection, model)) {
      throw configurationError(
        selection.provider,
        detail,
        `The adapter of the ${mode} report writer is ${stated(model)}, and the policy of the deployment names ${stated(selection)}.`,
      );
    }
    const { provider, model: name, version } = selection;
    return [
      Object.freeze({
        selection: Object.freeze({ mode, ...(version === undefined ? { provider, model: name } : { provider, model: name, version }) }),
        writer: createModelReportWriter(model),
      }),
    ];
  });
  return Object.freeze(writers);
}

/**
 * The writer that the configuration of a run selected at its creation (spec.md §5.3: "Persist the selection so retries
 * and worker restarts can use it"). The selection names the mode, the provider, the model and the version.
 *
 * A process that has no writer with that selection gets an `adapter_error` with `sent: false`. The process does not
 * write the report of the run with another provider or another model.
 */
export function selectReportWriter(writers: ReportWriters, selection: WriterSelection): ReportWriter {
  const found = writers.find(({ selection: own }) => own.mode === selection.mode && sameModel(own, selection));
  if (found !== undefined) return found.writer;
  throw configurationError(
    selection.provider,
    'configuration.writer',
    `No report writer of this process is the writer that the configuration of the run names: ${selection.mode} on ${stated(selection)}. ` +
      'Start the process with that provider and that model.',
  );
}
