import { randomUUID } from 'node:crypto';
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
} from '../providers/index';
import type { WorkerProviders } from './jobs';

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
 * The key of one adapter of the live mode. An empty key stops the start of the worker, and the error names the
 * variable of the deployment. The value of a key goes to no error.
 */
function requiredKey(value: string | undefined, variable: 'CEREBRAS_API_KEY' | 'PARALLEL_API_KEY', provider: 'cerebras' | 'parallel'): string {
  if (value === undefined || value === '') {
    throw new ProviderError('adapter_error', {
      provider,
      operation: 'configure',
      detail: variable,
      sent: false,
      message: `${variable} is not set. The live mode of the worker needs the key of the ${provider} provider.`,
    });
  }
  return value;
}

export interface WorkerProviderOptions {
  readonly mode: ProviderMode;
  /** The environment of the deployment, for example `production`, `development` or `test`. The default is `NODE_ENV`. */
  readonly environment: string | undefined;
  /** The one attempt ledger of the process. Each adapter writes its attempts to it. */
  readonly ledger: ProviderAttemptLedger;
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
): RetrievalPolicy {
  return createRetrievalPolicy({
    default: primary,
    ...(complementary === undefined ? {} : { complementary }),
    configuration: configuration ?? (complementary === undefined ? ONE_PROVIDER_RETRIEVAL_CONFIGURATION : DOCUMENTED_RETRIEVAL_CONFIGURATION),
    reserve: (): string => randomUUID(),
    now,
  });
}

/**
 * Makes the providers of one worker process. The process gives them one ledger and one clock (T017: "one clock and
 * one ledger per process").
 *
 * - The fixture mode makes the fixture adapters. It makes no adapter of a hosted provider. The environment
 *   `production` refuses the mode.
 * - The live mode makes the research model of Cerebras and the search adapter of Parallel. Without a key, the
 *   composition throws `ProviderError` with the code `adapter_error`, the operation `configure` and `sent: false`.
 *   The error names the variable of the key and no value. The caller reports that error when the worker starts.
 * - With `EXA_API_KEY`, the live mode makes the search adapter of Exa too. Exa is then the complementary provider
 *   of the retrieval policy. Without that key, the policy has one provider and no call switches.
 */
export function makeProviders(options: WorkerProviderOptions): WorkerProviders {
  const { mode, ledger, now } = options;
  const fetch = options.fetch === undefined ? {} : { fetch: options.fetch };
  if (mode === 'fixture') {
    // The fixture mode answers with stored test data. The adapter refuses the environment `production` by itself.
    if (process.env.NODE_ENV === 'production') throw new FixtureModeRefusedError('production');
    const fixture = createFixtureProviders({ environment: options.environment, ...(options.fixtures === undefined ? {} : { fixtures: options.fixtures }), ledger, now });
    // A local corpus replaces the search adapter of the fixture set. It gets the same ledger and the same clock.
    const corpus = options.corpus === undefined ? null : createLocalCorpusSearchProvider({ documents: options.corpus, ledger, now });
    return {
      mode,
      label: fixture.label,
      retrieval: retrievalOf({ name: corpus === null ? 'fixture' : corpus.provider, search: corpus ?? fixture.search }, undefined, options.retrievalConfiguration, now),
      research: fixture.research,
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
  // The key of Exa is optional: a deployment can have the default provider only.
  const exa =
    options.exaApiKey === undefined || options.exaApiKey === ''
      ? undefined
      : createExaSearchProvider({ apiKey: options.exaApiKey, configuration: options.exaConfiguration ?? DOCUMENTED_EXA_CONFIGURATION, ledger, now, ...fetch });
  return {
    mode,
    label: null,
    retrieval: retrievalOf({ name: search.provider, search }, exa === undefined ? undefined : { name: exa.provider, search: exa }, options.retrievalConfiguration, now),
    research,
  };
}
