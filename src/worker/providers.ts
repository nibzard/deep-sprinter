import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BudgetedProviderAttempts } from '../persistence/postgres/run-budget';
import {
  ANTHROPIC_MODELS,
  ANTHROPIC_PROVIDER,
  DOCUMENTED_EXA_CONFIGURATION,
  DOCUMENTED_PARALLEL_CONFIGURATION,
  DOCUMENTED_RETRIEVAL_CONFIGURATION,
  FIXTURE_DECISION_CALIBRATION,
  FixtureModeRefusedError,
  MEASURED_CEREBRAS_CONFIGURATION,
  MEASURED_JEV_CONFIGURATION,
  MEASURED_PERPLEXITY_CALIBRATION,
  MEASURED_PERPLEXITY_CONFIGURATION,
  ONE_PROVIDER_RETRIEVAL_CONFIGURATION,
  ProviderError,
  OPENAI_COMPATIBLE_PROVIDER,
  PERPLEXITY_MODELS,
  PERPLEXITY_PROVIDER,
  PERPLEXITY_RATE,
  SYSTEMONE_PROVIDER,
  anthropicModelPrices,
  createAnthropicTextModel,
  createCerebrasResearchModel,
  createDirectPageReader,
  createExaSearchProvider,
  createFixtureProviders,
  createJevDecisionProvider,
  createLocalCorpusSearchProvider,
  createLocalDecisionProvider,
  createLocalGenerationModel,
  createPerplexityDecisionProvider,
  createRateLimiter,
  createRuntimeGate,
  localDecisionCalibrationOf,
  localDecisionConfigurationOf,
  localGenerationConfigurationOf,
  createParallelSearchProvider,
  createRetrievalPolicy,
  jevCalibrationOf,
  reportWritersOf,
  selectedFrontierModel,
  selectedJevModel,
  withDecisionFallback,
  type CerebrasConfiguration,
  type DecisionFallback,
  type DecisionFallbackOptions,
  type ExaConfiguration,
  type FallbackRecord,
  type JevConfiguration,
  type PageReader,
  type ParallelConfiguration,
  type PolicyProvider,
  type ProviderAttemptLedger,
  type ResearchFallback,
  type RetrievalConfiguration,
  type RetrievalPolicy,
  type RuntimeGate,
  type TextModel,
  perplexityModelOf,
  unknownPerplexityModelMessage,
  usageTotalsOf,
} from '../providers/index';
import { isProviderApiKey } from '../providers/http';
import type { CalibrationSettings, ModelSelection, RunPolicy } from '../research/runs/index';
import type { WorkerDecisions } from './decisions';
import type { DecisionsFor, WorkerProviders } from './jobs';
import { OPERATIONS_CONFIGURATION } from './settings';
import { searchBudgetOf } from './search-budget';

/** `fixture`: the worker answers with stored test data. `live`: the worker calls the hosted providers. */
export type ProviderMode = 'fixture' | 'live';

const CONFIGURE_SITE = { provider: 'worker', operation: 'configure' } as const;
const JEV = 'jev' as const;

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
  variable: 'CEREBRAS_API_KEY' | 'PARALLEL_API_KEY' | 'EXA_API_KEY' | 'TYPESAFE_API_KEY' | 'PERPLEXITY_API_KEY' | 'ANTHROPIC_API_KEY',
  provider: 'cerebras' | 'parallel' | 'exa' | typeof JEV | typeof PERPLEXITY_PROVIDER | typeof ANTHROPIC_PROVIDER,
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

/** The decision adapters that the worker makes: the hosted Jev and the hosted Perplexity, and a local server of the System One protocol. */
export type DecisionProviderName = typeof JEV | typeof SYSTEMONE_PROVIDER | typeof PERPLEXITY_PROVIDER;
/** The research adapters that the worker makes: the hosted Cerebras, and a local OpenAI-compatible server. */
export type ResearchProviderName = 'cerebras' | typeof OPENAI_COMPATIBLE_PROVIDER;
/** The frontier adapters that the worker makes: the hosted Anthropic. */
export type FrontierProviderName = typeof ANTHROPIC_PROVIDER;
/** `hosted`: each adapter can be hosted or local. `local`: the worker refuses each hosted model adapter (spec.md §5.4). */
export type InferenceProfile = 'hosted' | 'local';

/**
 * `DECISION_PROVIDER` selects the adapter of the decisions: `jev` or `perplexity`, the hosted adapters, or `systemone`, a
 * local server of the same protocol. A value that no adapter knows stops the process before it reads a task, and the
 * message names the value. An empty value selects `jev`.
 */
export function decisionProviderOf(value: string | undefined): DecisionProviderName {
  const name = value?.trim();
  if (name === undefined || name === '' || name === JEV) return JEV;
  if (name === SYSTEMONE_PROVIDER) return SYSTEMONE_PROVIDER;
  if (name === PERPLEXITY_PROVIDER) return PERPLEXITY_PROVIDER;
  throw new ProviderError('adapter_error', {
    ...CONFIGURE_SITE,
    detail: 'DECISION_PROVIDER',
    sent: false,
    message: `DECISION_PROVIDER is "${name}". The worker makes only "${JEV}", "${SYSTEMONE_PROVIDER}" and "${PERPLEXITY_PROVIDER}".`,
  });
}

/** `RESEARCH_PROVIDER` selects the research adapter. An empty value selects `cerebras`. */
export function researchProviderOf(value: string | undefined): ResearchProviderName {
  const name = value?.trim();
  if (name === undefined || name === '' || name === 'cerebras') return 'cerebras';
  if (name === OPENAI_COMPATIBLE_PROVIDER) return OPENAI_COMPATIBLE_PROVIDER;
  throw new ProviderError('adapter_error', {
    ...CONFIGURE_SITE,
    detail: 'RESEARCH_PROVIDER',
    sent: false,
    message: `RESEARCH_PROVIDER is "${name}". The worker makes only "cerebras" and "${OPENAI_COMPATIBLE_PROVIDER}".`,
  });
}

/**
 * `FRONTIER_PROVIDER` selects the adapter of the frontier writer, the `sota` report writer (spec.md §5.3). An empty
 * value selects `anthropic`. A value that no adapter knows stops the process before it reads a task, and the message
 * names the value, as it stops the API.
 */
export function frontierProviderOf(value: string | undefined): FrontierProviderName {
  const name = value?.trim();
  if (name === undefined || name === '' || name === ANTHROPIC_PROVIDER) return ANTHROPIC_PROVIDER;
  throw new ProviderError('adapter_error', {
    ...CONFIGURE_SITE,
    detail: 'FRONTIER_PROVIDER',
    sent: false,
    message: `FRONTIER_PROVIDER is "${name}". The worker makes only "${ANTHROPIC_PROVIDER}".`,
  });
}

/**
 * `FRONTIER_MODEL`: the model of the frontier writer. Without a value, with an empty value, or with the placeholder of
 * `.env.example`, the process offers the `default` writer only. A model whose price this build does not know stops the
 * start, because the adapter can state no reservation and no charge for it. The message names the variable and the
 * models that the build knows.
 */
export function frontierModelOf(value: string | undefined): string | undefined {
  const model = selectedFrontierModel(value);
  if (model === undefined || anthropicModelPrices(model) !== undefined) return model;
  throw new ProviderError('adapter_error', {
    ...CONFIGURE_SITE,
    detail: 'FRONTIER_MODEL',
    sent: false,
    message: `FRONTIER_MODEL is "${model}". This build knows the price of these models of ${ANTHROPIC_PROVIDER} only: ${ANTHROPIC_MODELS.join(', ')}.`,
  });
}

/**
 * `INFERENCE_PROFILE`. An empty value selects `hosted`. The profile `local` refuses a hosted research adapter and a
 * hosted decision adapter, so no fallback, writer or judge of the process can call a hosted model.
 */
export function inferenceProfileOf(value: string | undefined, research: ResearchProviderName, decisions: DecisionProviderName): InferenceProfile {
  const name = value?.trim();
  if (name === undefined || name === '' || name === 'hosted') return 'hosted';
  if (name !== 'local') {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'INFERENCE_PROFILE',
      sent: false,
      message: `INFERENCE_PROFILE is "${name}". The worker knows only "hosted" and "local".`,
    });
  }
  const hosted = [
    ...(research === OPENAI_COMPATIBLE_PROVIDER ? [] : [`RESEARCH_PROVIDER "${research}"`]),
    ...(decisions === SYSTEMONE_PROVIDER ? [] : [`DECISION_PROVIDER "${decisions}"`]),
  ];
  if (hosted.length > 0) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'INFERENCE_PROFILE',
      sent: false,
      message: `INFERENCE_PROFILE is "local", and ${hosted.join(' and ')} is hosted. The local profile needs RESEARCH_PROVIDER "${OPENAI_COMPATIBLE_PROVIDER}" and DECISION_PROVIDER "${SYSTEMONE_PROVIDER}".`,
    });
  }
  return 'local';
}

/**
 * The configuration of the Perplexity adapter for the model that `DECISION_MODEL` selects. The adapter has the
 * configuration of its measurement. A model whose price and calibration this build does not know stops the start, as a
 * model of the frontier writer does, and the message names the variable and the models that the build knows. The API
 * stops at the same values with the same message.
 */
function perplexityConfigurationOf(value: string | undefined): JevConfiguration {
  const model = perplexityModelOf(value);
  if (!PERPLEXITY_MODELS.includes(model)) {
    throw new ProviderError('adapter_error', { ...CONFIGURE_SITE, detail: 'DECISION_MODEL', sent: false, message: unknownPerplexityModelMessage(model) });
  }
  return { ...MEASURED_PERPLEXITY_CONFIGURATION, model };
}

/** The default of `LOCAL_RUNTIME_MAX_INFLIGHT`: the `--max-concurrent-requests 2` of the Splash server of 2026-12-08. */
export const LOCAL_RUNTIME_MAX_INFLIGHT = 2;

/** The origin of a base address, which names its runtime. A base address that is not a URL is its own runtime. */
function runtimeOf(baseUrl: string | undefined): string {
  try {
    return new URL(baseUrl ?? '').origin;
  } catch {
    return baseUrl ?? '';
  }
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
  /** `RESEARCH_PROVIDER`: `cerebras` or `openai-compatible`. Without a value the worker makes `cerebras`. */
  readonly researchProvider?: string;
  /** `INFERENCE_PROFILE`: `hosted` or `local`. Without a value the profile is `hosted`. */
  readonly inferenceProfile?: string;
  /** `RESEARCH_BASE_URL`: the base address of the `openai-compatible` server, for example `http://127.0.0.1:8123/v1`. */
  readonly researchBaseUrl?: string;
  /** `DECISION_BASE_URL`: the base address of the `systemone` server, for example `http://127.0.0.1:8123/v1`. */
  readonly decisionBaseUrl?: string;
  /**
   * `LOCAL_RUNTIME_MAX_INFLIGHT`: the most requests that the process sends at the same time to one local runtime.
   * The two local adapters share one gate when their base addresses have the same origin. Without a value: 2.
   */
  readonly localRuntimeLimit?: number;
  /** `RESEARCH_MODEL`. A value that differs from the model of the measured configuration replaces that model. */
  readonly researchModel?: string;
  /** `FRONTIER_PROVIDER`: the provider of the `sota` report writer. Without a value: `anthropic`. */
  readonly frontierProvider?: string;
  /**
   * `FRONTIER_MODEL`: the model of the `sota` report writer. Without a value, the process offers the `default` writer
   * only. The placeholder of `.env.example` and an empty value configure no frontier writer.
   */
  readonly frontierModel?: string;
  /** The key of the frontier provider (live mode): `ANTHROPIC_API_KEY`. It goes to no log and to no error. */
  readonly frontierApiKey?: string;
  /** `DECISION_PROVIDER`: `jev`, `perplexity` or `systemone`. Without a value the worker makes `jev`. */
  readonly decisionProvider?: string;
  /**
   * `DECISION_MODEL` (live mode). For `jev`, a value replaces the model of the configuration of the adapter, and it can be
   * any name. For `perplexity`, the value must be empty or name a model of `PERPLEXITY_MODELS`.
   */
  readonly decisionModel?: string;
  /** The key of Jev (live mode): `TYPESAFE_API_KEY`. The worker reads it when `DECISION_PROVIDER` is `jev`. It goes to no log and to no error. */
  readonly decisionApiKey?: string;
  /** The key of Perplexity (live mode): `PERPLEXITY_API_KEY`. The worker reads it when `DECISION_PROVIDER` is `perplexity`. It goes to no log and to no error. */
  readonly perplexityApiKey?: string;
  /** A configuration of the Jev adapter from the deployment settings. Without it: `MEASURED_JEV_CONFIGURATION`. */
  readonly jevConfiguration?: JevConfiguration;
  /**
   * The hook that reserves the budget of one call that the fallback of the decisions makes to the research model
   * (`ResearchFallback.reserve`). The fallback makes no reservation of its own. Without the hook, the budget of the
   * process admits no call, and the fallback uses its rules only.
   */
  readonly reserveDecisionFallback?: ResearchFallback['reserve'];
  /** The sink of the records of the fallback of the decisions: the process writes each record to its log. */
  readonly onDecisionFallback?: DecisionFallbackOptions['onFallback'];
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
   * `SEARCH_REFUSED_LINK_PATTERNS`: the patterns of the links that the search refuses. A search result whose link
   * matches one of them gives no source. Without the patterns, the search refuses no link.
   */
  readonly refusedLinkPatterns?: readonly RegExp[];
  /**
   * The policy that names the report writers of the live mode: the modes and their models. Without it, the process
   * offers the `default` writer on its research model, and the `sota` writer when `frontierModel` names a frontier model.
   */
  readonly writerPolicy?: RunPolicy;
  /**
   * The text models that write the reports in place of the adapters of the process. A test gives a model that it
   * controls. Without it, the fixture mode has no text model and the live mode writes with its research model.
   */
  readonly textModels?: { readonly research?: TextModel; readonly frontier?: TextModel };
  /**
   * The decisions of each run in place of the decision provider of the process. A test gives a provider that it
   * controls. With this option the process makes no decision provider, and each run gets this one.
   */
  readonly decisions?: WorkerDecisions;
  /**
   * The research model as the second judge of the worker (spec.md §4.5), in place of the research model of the live
   * mode. A test gives a model that it controls. The fixture mode has no research model that answers constrained
   * JSON, so it has no second judge without this value.
   */
  readonly judge?: WorkerProviders['judge'];
  /**
   * The reader of public pages in place of the reader of the process (spec.md §4.4). A test gives a reader that it
   * controls. Without it, the live mode reads pages with the direct reader, and the fixture mode reads no page.
   */
  readonly pages?: PageReader;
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
  refusedLinks: readonly RegExp[] | undefined,
  now: () => number,
  budget: ReturnType<typeof searchBudgetOf>,
): RetrievalPolicy {
  return createRetrievalPolicy({
    default: primary,
    ...(complementary === undefined ? {} : { complementary }),
    configuration: configuration ?? (complementary === undefined ? ONE_PROVIDER_RETRIEVAL_CONFIGURATION : DOCUMENTED_RETRIEVAL_CONFIGURATION),
    ...(refusedLinks === undefined ? {} : { refusedLinks }),
    ...budget,
    now,
  });
}

/**
 * The policy of the writers of a process: the `default` writer on the research model, and the `sota` writer on the
 * frontier model when the process has one. The policy also seals the calibration of the decision provider of the
 * process into each run.
 */
function writerPolicyOf(research: ModelSelection, frontier: ModelSelection | null, calibration: CalibrationSettings): RunPolicy {
  return { writerModes: frontier === null ? ['default'] : ['default', 'sota'], research, frontier, calibration };
}

/** The fields of the log for one record of the fallback of the decisions (spec.md §5.2), with the cost of its calls to the research model. */
export function fallbackLogFields(record: FallbackRecord): Readonly<Record<string, unknown>> {
  const { reportedCostMicroUsd, estimatedCostMicroUsd, uncertainCostMicroUsd } = usageTotalsOf(record.researchCalls.flatMap((call) => call.attempts));
  return {
    runId: record.runId,
    taskId: record.taskId,
    operation: record.operation,
    cause: record.cause,
    coverage: record.coverage,
    researchCalls: record.researchCalls.length,
    researchCallsFailed: record.researchCalls.filter((call) => call.outcome === 'failed').length,
    researchCallsRefused: record.refused,
    // The known charge, as `estimatedCostUsd` of the usage of a run states it.
    researchCostMicroUsd: reportedCostMicroUsd + estimatedCostMicroUsd,
    researchUncertainCostMicroUsd: uncertainCostMicroUsd,
  };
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
 *   the `default` writer on the research model, and the `sota` writer on the frontier model that `FRONTIER_MODEL`
 *   names (spec.md §5.3). The adapter of that writer is Anthropic (`FRONTIER_PROVIDER`), and its key is
 *   `ANTHROPIC_API_KEY`, with the rule of the other keys. A model whose price this build does not know, a provider that
 *   the worker does not make, and a frontier model in the local profile stop the start, as they stop the API. A policy
 *   that names a writer without its adapter is a defect of the configuration: the function throws `adapter_error` with
 *   `sent: false`, as for a missing key.
 * - The result states the policy that made the writers (`writerPolicy`). The service of the process makes the
 *   configuration of its runs with it, so that the writer that the configuration of a run names is a writer of the
 *   process. The policy also seals the calibration of the decision provider of the process into each run.
 * - `DECISION_PROVIDER` selects the decision adapter: `jev`, `perplexity` or `systemone`. A value that the worker does
 *   not make throws `adapter_error` with the detail `DECISION_PROVIDER`, and the message names the value.
 * - The live mode makes its decision provider `jev` with `createJevDecisionProvider`, in its fallback (T109; spec.md §5.2,
 *   §5.4). The adapter gets the ledger, the clock and the client of the process. Admission seals a calibration into each
 *   run, and the process makes one decision provider for each calibration: `decisionsFor` gives the provider of a
 *   calibration and makes it at its first call. The adapter validates the calibration, so a calibration of another
 *   adapter or of another model is an error that names the member. Without `TYPESAFE_API_KEY`, or with a malformed key,
 *   the start stops as for the other keys. The process makes the provider of the calibration of its own policy at once,
 *   so that error stops the process before it opens a queue. Without `DECISION_MODEL` and without a configuration of the
 *   adapter, the calibration is `MEASURED_JEV_CALIBRATION`. `jevCalibrationOf` makes the calibration of another model,
 *   and the API seals the same calibration into the runs that it admits.
 * - `DECISION_PROVIDER=perplexity` makes the decision provider of the Perplexity Decisions API with
 *   `createPerplexityDecisionProvider`. It has the configuration and the calibration of `pplx-decider-v1.2`
 *   (`MEASURED_PERPLEXITY_CONFIGURATION`, `MEASURED_PERPLEXITY_CALIBRATION`), and its key is `PERPLEXITY_API_KEY`, with
 *   the rule of the other keys. `DECISION_MODEL` must be empty or name that model: an alias moves to a newer model, whose
 *   price and calibration this build does not know, so another name stops the start with the detail `DECISION_MODEL`. The
 *   API seals the same calibration and stops at the same values. Each request of the adapter waits in one limiter of the
 *   rate of the process, because the limit of the provider is that of the organization.
 * - The fixture mode gives its fixture decision provider to each run, with no fallback. That provider implements
 *   `DecisionProvider` only, so the rules of the worker make each other decision. Its policy seals the calibration of
 *   that provider (`FIXTURE_DECISION_CALIBRATION`).
 * - A caller that states `decisions` gives one decision provider to each run, and the process makes none.
 * - The live mode reads public pages with `createDirectPageReader`, and the attempt ledger of the process records each
 *   read. The fixture mode reads no page. A caller that states `pages` gives its reader to each run.
 */
export function makeProviders(options: WorkerProviderOptions): WorkerProviders {
  const { mode, ledger, now } = options;
  const budget = 'reserveSearch' in ledger ? searchBudgetOf(ledger, options) : { reserve: () => randomUUID() };
  // The two blocks are independent: the budget is for the adapters of the search, and this check is for the adapter of
  // the decisions.
  const decisionProvider = decisionProviderOf(options.decisionProvider);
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
      textModels.research === undefined
        ? options.writerPolicy
        : (options.writerPolicy ?? writerPolicyOf({ provider: textModels.research.provider, model: textModels.research.model }, null, FIXTURE_DECISION_CALIBRATION));
    const writers = textPolicy === undefined ? null : reportWritersOf(textPolicy, textModels);
    // The fixture decision provider has no fallback, and it answers for each calibration of a run: the fixture adapters
    // stand in for the hosted adapters.
    const decisions: WorkerDecisions = options.decisions ?? fixture.decisions;
    return {
      mode,
      label: fixture.label,
      retrieval: retrievalOf({ name: corpus === null ? 'fixture' : corpus.provider, search: corpus ?? fixture.search }, undefined, options.retrievalConfiguration, options.refusedLinkPatterns, now, budget),
      // The fixture mode reads no page: it makes no request that its fixture set does not state.
      ...(options.pages === undefined ? {} : { pages: options.pages }),
      research: fixture.research,
      decisions,
      decisionsFor: () => decisions,
      ...(options.judge === undefined ? {} : { judge: options.judge }),
      writers,
      writerPolicy: textPolicy ?? OPERATIONS_CONFIGURATION,
    };
  }
  const researchProvider = researchProviderOf(options.researchProvider);
  const profile = inferenceProfileOf(options.inferenceProfile, researchProvider, decisionProvider);
  // The local adapters of one runtime share one gate: generation and decisions on one accelerator count together.
  const gates = new Map<string, RuntimeGate>();
  const gateOf = (baseUrl: string | undefined): RuntimeGate => {
    const runtime = runtimeOf(baseUrl);
    const known = gates.get(runtime);
    if (known !== undefined) return known;
    const made = createRuntimeGate(options.localRuntimeLimit ?? LOCAL_RUNTIME_MAX_INFLIGHT);
    gates.set(runtime, made);
    return made;
  };
  const measured = MEASURED_CEREBRAS_CONFIGURATION;
  const model = options.researchModel?.trim();
  // Without a configuration the adapter uses the measured configuration.
  const configuration: CerebrasConfiguration | undefined =
    model === undefined || model === '' || model === measured.model ? undefined : { ...measured, model };
  const research =
    researchProvider === OPENAI_COMPATIBLE_PROVIDER
      ? createLocalGenerationModel(localGenerationConfigurationOf(options.researchBaseUrl, options.researchModel), {
          ledger,
          now,
          gate: gateOf(options.researchBaseUrl),
          ...fetch,
        })
      : createCerebrasResearchModel({ apiKey: requiredKey(options.researchApiKey, 'CEREBRAS_API_KEY', 'cerebras'), ...(configuration === undefined ? {} : { configuration }), ledger, now, ...fetch });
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
  // The decision adapters (T109). A local adapter has the configuration of its server. The hosted adapters have the
  // configuration of their measurement, and `DECISION_MODEL` selects the model of the request: any name for Jev, and a
  // versioned model for Perplexity. The model of the request decides the calibration that the process seals into its runs.
  const local = decisionProvider === SYSTEMONE_PROVIDER;
  const perplexity = decisionProvider === PERPLEXITY_PROVIDER;
  const decisionModel = local || perplexity ? undefined : selectedJevModel(options.decisionModel);
  // The errors of a configuration stop the start, as a missing key does.
  const decisionConfiguration: JevConfiguration | undefined = local
    ? localDecisionConfigurationOf(options.decisionBaseUrl, options.decisionModel)
    : perplexity
      ? perplexityConfigurationOf(options.decisionModel)
      : decisionModel === undefined
        ? options.jevConfiguration
        : { ...(options.jevConfiguration ?? MEASURED_JEV_CONFIGURATION), model: decisionModel };
  // A local server needs no key. Each hosted adapter reads the variable of its own key.
  const decisionApiKey = local ? '' : perplexity ? requiredKey(options.perplexityApiKey, 'PERPLEXITY_API_KEY', PERPLEXITY_PROVIDER) : requiredKey(options.decisionApiKey, 'TYPESAFE_API_KEY', JEV);
  const decisionGate = local ? gateOf(options.decisionBaseUrl) : undefined;
  // The limit of the rate of Perplexity is that of the organization, so the adapters of the process share one limiter.
  const perplexityRate = perplexity ? createRateLimiter(PERPLEXITY_RATE.limit, PERPLEXITY_RATE.windowMs, now) : undefined;
  // The fallback makes no reservation of its own. The hook of the caller reserves a call, and without the hook the
  // budget of the process admits none: the fallback then uses its rules only.
  const reserve: ResearchFallback['reserve'] = options.reserveDecisionFallback ?? ((): undefined => undefined);
  const byCalibration = new Map<CalibrationSettings, DecisionFallback>();
  const decisionsFor: DecisionsFor = ({ calibration }) => {
    for (const [sealed, known] of byCalibration) {
      if (isDeepStrictEqual(sealed, calibration)) return known;
    }
    const primary =
      local && decisionConfiguration !== undefined
        ? createLocalDecisionProvider(decisionConfiguration, calibration, { ledger, now, ...(decisionGate === undefined ? {} : { gate: decisionGate }), ...fetch })
        : perplexity
          ? createPerplexityDecisionProvider({
              apiKey: decisionApiKey,
              configuration: decisionConfiguration,
              calibration,
              ledger,
              now,
              ...(perplexityRate === undefined ? {} : { rateLimiter: perplexityRate }),
              ...fetch,
            })
          : createJevDecisionProvider({ apiKey: decisionApiKey, ledger, now, ...(decisionConfiguration === undefined ? {} : { configuration: decisionConfiguration }), calibration, ...fetch });
    const made = withDecisionFallback({
      primary,
      research: { model: research, reserve },
      ledger,
      now,
      ...(options.onDecisionFallback === undefined ? {} : { onFallback: options.onDecisionFallback }),
    });
    byCalibration.set(primary.calibration, made);
    return made;
  };
  // The frontier writer of the deployment (spec.md §5.3). Without `FRONTIER_MODEL` the process offers the `default`
  // writer only. The key of the provider has the rule of the other keys, and its error names the variable.
  const frontierModel = frontierModelOf(options.frontierModel);
  if (profile === 'local' && frontierModel !== undefined) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'INFERENCE_PROFILE',
      sent: false,
      message: `INFERENCE_PROFILE is "local", and FRONTIER_MODEL names the hosted writer "${frontierModel}". Remove FRONTIER_MODEL: the local profile offers the default writer only.`,
    });
  }
  const textModels = options.textModels ?? {};
  const frontier: TextModel | undefined =
    textModels.frontier ??
    (frontierModel === undefined
      ? undefined
      : createAnthropicTextModel({
          apiKey: requiredKey(options.frontierApiKey, 'ANTHROPIC_API_KEY', frontierProviderOf(options.frontierProvider)),
          model: frontierModel,
          ledger,
          now,
          ...fetch,
        }));
  // The report writers of the process. The `default` writer is the research model, and the `sota` writer is the frontier model.
  const calibration =
    local && decisionConfiguration !== undefined
      ? localDecisionCalibrationOf(decisionConfiguration.model)
      : perplexity
        ? MEASURED_PERPLEXITY_CALIBRATION
        : jevCalibrationOf(decisionConfiguration?.model);
  const policy =
    options.writerPolicy ??
    writerPolicyOf({ provider: research.provider, model: research.model }, frontier === undefined ? null : { provider: frontier.provider, model: frontier.model }, calibration);
  const writers = reportWritersOf(policy, {
    research: textModels.research ?? research,
    ...(frontier === undefined ? {} : { frontier }),
  });
  // The process makes the provider of the calibration of its policy at once: a missing key or a calibration that the
  // adapter refuses stops the process before it opens a queue. A caller that states the decisions gives one provider to
  // each run.
  const decisions = options.decisions ?? decisionsFor(policy);
  return {
    mode,
    label: null,
    retrieval: retrievalOf({ name: search.provider, search }, exa === undefined ? undefined : { name: exa.provider, search: exa }, options.retrievalConfiguration, options.refusedLinkPatterns, now, budget),
    // The reader of public pages (spec.md §4.4). It reads a page with one direct request, and its attempt has no charge.
    pages: options.pages ?? createDirectPageReader({ ledger, now, ...fetch }),
    research,
    // The research model answers constrained JSON, so it is the second judge of the worker.
    judge: options.judge ?? research,
    decisions,
    decisionsFor: options.decisions === undefined ? decisionsFor : () => decisions,
    writers,
    writerPolicy: policy,
  };
}
