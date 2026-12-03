import { randomUUID } from 'node:crypto';
import type { BudgetedProviderAttempts } from '../persistence/postgres/run-budget';
import {
  DOCUMENTED_EXA_CONFIGURATION,
  DOCUMENTED_PARALLEL_CONFIGURATION,
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  FixtureModeRefusedError,
  MEASURED_CEREBRAS_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  ProviderError,
  createCerebrasResearchModel,
  createExaSearchProvider,
  createFixtureProviders,
  createLocalCorpusSearchProvider,
  createParallelSearchProvider,
  createRetrievalPolicy,
  type CerebrasConfiguration,
  type ExaConfiguration,
  type ParallelConfiguration,
  type PolicyProvider,
  type ProviderAttemptLedger,
  type RetrievalConfiguration,
  type RetrievalPolicy,
  type TextModel,
  reportWritersOf,
} from '../providers/index';
import { isProviderApiKey } from '../providers/http';
import type { RunPolicy } from '../research/runs/index';
import type { WorkerProviders } from './jobs';
import { OPERATIONS_CONFIGURATION } from './settings';
import { searchBudgetOf } from './search-budget';

/** `fixture`: the worker answers with stored test data. `live`: the worker calls the hosted providers. */
export type ProviderMode = 'fixture' | 'live';

const CONFIGURE_SITE = { provider: 'worker', operation: 'configure' } as const;

/** The mode that a deployment setting names. Without a value the mode is `live`. */
export function providerModeOf(value: string | undefined): ProviderMode {
  if (value === undefined || value === '') return 'live';
  if (value === 'fixture' || value === 'live') return value;
  throw new ProviderError('adapter_error', {
    ...CONFIGURE_SITE,
    detail: 'PROVIDER_MODE',
    sent: false,
    message: `PROVIDER_MODE is "${value}". The worker makes only "fixture" and "live".`,
  });
}

/**
 * The key of one adapter of the live mode. A key that is absent, empty or malformed stops the start of the worker,
 * and the error names the variable of the deployment. The value of a key goes to no error.
 *
 * The rule of the form is that of the adapters (`ApiKeySchema`). The worker checks the key before it makes an
 * adapter, because the error of an adapter names its option and not the variable of the deployment.
 */
function requiredKey(
  value: string | undefined,
  variable: 'CEREBRAS_API_KEY' | 'PARALLEL_API_KEY' | 'EXA_API_KEY',
  provider: 'cerebras' | 'parallel' | 'exa',
): string {
  const refused = (message: string): ProviderError =>
    new ProviderError('adapter_error', { provider, operation: 'configure', detail: variable, sent: false, message });
  if (value === undefined || value === '') {
    throw refused(`${variable} is not set. The live mode of the worker needs the key of the ${provider} provider.`);
  }
  if (!isProviderApiKey(value)) {
    throw refused(`${variable} is malformed. A key has 1 to 4,096 visible ASCII characters, with no space and no line end. The live mode of the worker needs the key of the ${provider} provider.`);
  }
  return value;
}

export interface WorkerProviderOptions {
  readonly mode: ProviderMode;
  /** The environment of the deployment, for example `production`, `development` or `test`. The default is `NODE_ENV`. */
  readonly environment: string | undefined;
  /** The one attempt ledger of the process. Each adapter writes its attempts to it. */
  readonly ledger: ProviderAttemptLedger | BudgetedProviderAttempts;
  /** The one clock of the process. Each adapter and the job adapter read it. */
  readonly now: () => number;
  /** The key of the research provider (live mode): `CEREBRAS_API_KEY`. It goes to no log and to no error. */
  readonly researchApiKey?: string;
  /** The key of the search provider (live mode): `PARALLEL_API_KEY`. It goes to no log and to no error. */
  readonly searchApiKey?: string;
  /**
   * The key of the complementary search provider (live mode): `EXA_API_KEY`. It goes to no log and to no error.
   * Without a value the worker makes no adapter of Exa, and Parallel serves each purpose of a query.
   */
  readonly exaApiKey?: string;
  /** `RESEARCH_PROVIDER`. The worker makes only `cerebras`. */
  readonly researchProvider?: string;
  /** `RESEARCH_MODEL`. A value that differs from the model of the measured configuration replaces that model. */
  readonly researchModel?: string;
  /** A configuration of the search provider from the deployment settings. Without it: `DOCUMENTED_PARALLEL_CONFIGURATION`. */
  readonly parallelConfiguration?: ParallelConfiguration;
  /** A configuration of the complementary search provider from the deployment settings. Without it: `DOCUMENTED_EXA_CONFIGURATION`. */
  readonly exaConfiguration?: ExaConfiguration;
  /**
   * A configuration of the retrieval policy from the deployment settings. Without it: the documented configuration,
   * which states the configuration for one provider when the worker has no adapter of Exa.
   */
  readonly retrievalConfiguration?: RetrievalConfiguration;
  /**
   * The policy that names the report writers of the live mode: the modes and their models. Without it, the process
   * offers the `default` writer on its research model and no `sota` writer.
   */
  readonly writerPolicy?: RunPolicy;
  /**
   * The text models that write the reports in place of the adapters of the process. A test gives a model that it
   * controls. Without it, the fixture mode has no text model and the live mode writes with its research model.
   */
  readonly textModels?: { readonly research?: TextModel; readonly frontier?: TextModel };
  readonly decisions?: WorkerProviders['decisions'];
  /**
   * The research model as the second judge of the worker (spec.md §4.5), in place of the research model of the live
   * mode. A test gives a model that it controls. The fixture mode has no research model that answers constrained
   * JSON, so it has no second judge without this value.
   */
  readonly judge?: WorkerProviders['judge'];
  /** A fixture set in place of the default set (fixture mode). Its type is `FixtureSetInput`. */
  readonly fixtures?: unknown;
  /** The documents of the local corpus search provider (fixture mode). Without them: the search adapter of the fixture set. */
  readonly corpus?: readonly unknown[];
  readonly fetch?: typeof fetch;
}

/**
 * The retrieval policy over the search adapters of the process (spec.md §4.4). Each call gets its own handle of
 * reservation, because the ledger names an attempt by its handle.
 *
 * Without a configuration of the deployment, the policy has the documented configuration: Parallel and Exa share the
 * purposes when both adapters exist, and the default adapter serves each purpose when it is alone.
 */
function retrievalOf(
  primary: PolicyProvider,
  complementary: PolicyProvider | undefined,
  configuration: RetrievalConfiguration | undefined,
  now: () => number,
  budget: ReturnType<typeof searchBudgetOf>,
): RetrievalPolicy {
  return createRetrievalPolicy({
    default: primary,
    ...(complementary === undefined ? {} : { complementary }),
    configuration: configuration ?? (complementary === undefined ? ONE_PROVIDER_RETRIEVAL_CONFIGURATION : DOCUMENTED_RETRIEVAL_CONFIGURATION),
    ...budget,
    now,
  });
}

/** The policy of the writers of a process that has one text model: the `default` writer on that model. */
function writerPolicyOf(provider: string, model: string): RunPolicy {
  return { writerModes: ['default'], research: { provider, model }, frontier: null, calibration: { providerId: provider, modelId: model, version: '1', thresholds: {} } };
}

/**
 * Makes the providers of one worker process. The process gives them one ledger and one clock (T017: "one clock and
 * one ledger per process").
 *
 * - The fixture mode makes the fixture adapters. It makes no adapter of a hosted provider. The environment
 *   `production` refuses the mode.
 * - The live mode makes the research model of Cerebras and the search adapter of Parallel. Without a key, or with
 *   a key that has a space, a line end or another character that is not visible ASCII, the composition throws
 *   `ProviderError` with the code `adapter_error`, the operation `configure` and `sent: false`. The error names the
 *   variable of the key and no value. The caller reports that error when the worker starts.
 * - With `EXA_API_KEY`, the live mode makes the search adapter of Exa too. Exa is then the complementary provider
 *   of the retrieval policy. Without that key, the policy has one provider and no call switches. A key of Exa that
 *   is present has the rule of the other keys: a malformed key stops the start and names `EXA_API_KEY`.
 * - The live mode makes its report writers with `reportWritersOf` (T024). Without `writerPolicy`, the process offers
 *   the `default` writer on the research model. A policy that names a writer without its adapter is a defect of the
 *   configuration: the function throws `adapter_error` with `sent: false`, as for a missing key.
 * - The result states the policy that made the writers (`writerPolicy`). The service of the process makes the
 *   configuration of its runs with it, so that the writer that the configuration of a run names is a writer of the
 *   process.
 */
export function makeProviders(options: WorkerProviderOptions): WorkerProviders {
  const { mode, ledger, now } = options;
  const budget = 'reserveSearch' in ledger ? searchBudgetOf(ledger, options) : { reserve: () => randomUUID() };
  const fetch = options.fetch === undefined ? {} : { fetch: options.fetch };
  if (mode === 'fixture') {
    // The fixture mode answers with stored test data. The adapter refuses the environment `production` by itself.
    if (process.env.NODE_ENV === 'production') throw new FixtureModeRefusedError('production');
    const fixture = createFixtureProviders({ environment: options.environment, ...(options.fixtures === undefined ? {} : { fixtures: options.fixtures }), ledger, now });
    // A local corpus replaces the search adapter of the fixture set. It gets the same ledger and the same clock.
    const corpus = options.corpus === undefined ? null : createLocalCorpusSearchProvider({ documents: options.corpus, ledger, now });
    // The fixture mode has no text model. Its reports are the fallback report of the report domain. A text model that
    // the caller gives writes them, through the same writers as the live mode.
    const textModels = options.textModels ?? {};
    const textPolicy =
      textModels.research === undefined ? options.writerPolicy : (options.writerPolicy ?? writerPolicyOf(textModels.research.provider, textModels.research.model));
    const writers = textPolicy === undefined ? null : reportWritersOf(textPolicy, textModels);
    return {
      mode,
      label: fixture.label,
      retrieval: retrievalOf({ name: corpus === null ? 'fixture' : corpus.provider, search: corpus ?? fixture.search }, undefined, options.retrievalConfiguration, now, budget),
      research: fixture.research,
      decisions: options.decisions ?? fixture.decisions,
      ...(options.judge === undefined ? {} : { judge: options.judge }),
      writers,
      writerPolicy: textPolicy ?? OPERATIONS_CONFIGURATION,
    };
  }
  if (options.researchProvider !== undefined && options.researchProvider.trim() !== '' && options.researchProvider.trim() !== 'cerebras') {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'RESEARCH_PROVIDER',
      sent: false,
      message: `RESEARCH_PROVIDER is "${options.researchProvider}". The worker makes only "cerebras".`,
    });
  }
  const measured = MEASURED_CEREBRAS_CONFIGURATION;
  const model = options.researchModel?.trim();
  // Without a configuration the adapter uses the measured configuration.
  const configuration: CerebrasConfiguration | undefined =
    model === undefined || model === '' || model === measured.model ? undefined : { ...measured, model };
  const research = createCerebrasResearchModel({ apiKey: requiredKey(options.researchApiKey, 'CEREBRAS_API_KEY', 'cerebras'), ...(configuration === undefined ? {} : { configuration }), ledger, now, ...fetch });
  const search = createParallelSearchProvider({
    apiKey: requiredKey(options.searchApiKey, 'PARALLEL_API_KEY', 'parallel'),
    configuration: options.parallelConfiguration ?? DOCUMENTED_PARALLEL_CONFIGURATION,
    ledger,
    now,
    ...fetch,
  });
  // The key of Exa is optional: a deployment can have the default provider only. A key that is present has the rule
  // of the other keys.
  const exa =
    options.exaApiKey === undefined || options.exaApiKey === ''
      ? undefined
      : createExaSearchProvider({
          apiKey: requiredKey(options.exaApiKey, 'EXA_API_KEY', 'exa'),
          configuration: options.exaConfiguration ?? DOCUMENTED_EXA_CONFIGURATION,
          ledger,
          now,
          ...fetch,
        });
  // The report writers of the process (spec.md §5.3). The `default` writer is the research model. The process has no
  // adapter of a frontier provider, so a policy that offers `sota` refuses the start before the process opens a queue.
  const textModels = options.textModels ?? {};
  const policy = options.writerPolicy ?? writerPolicyOf(research.provider, research.model);
  const writers = reportWritersOf(policy, {
    research: textModels.research ?? research,
    ...(textModels.frontier === undefined ? {} : { frontier: textModels.frontier }),
  });
  return {
    mode,
    label: null,
    retrieval: retrievalOf({ name: search.provider, search }, exa === undefined ? undefined : { name: exa.provider, search: exa }, options.retrievalConfiguration, now, budget),
    research,
    // The research model answers constrained JSON, so it is the second judge of the worker.
    judge: options.judge ?? research,
    ...(options.decisions === undefined ? {} : { decisions: options.decisions }),
    writers,
    writerPolicy: policy,
  };
}
