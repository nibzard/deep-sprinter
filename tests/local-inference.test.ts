// ABOUTME: Tests of the local inference profile (T066, spec.md §5.4) against stub servers that replay answers of Splash with Qwen4-35B-A3B.
// ABOUTME: They prove the endpoints, the absence of keys, the sealed calibration, the profile guard, the local fallback and the shared runtime gate.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deploymentConfiguration, ApiStartError } from '../src/api/configuration';
import {
  InMemoryProviderAttemptLedger,
  MEASURED_JEV_CALIBRATION,
  OPENAI_COMPATIBLE_PROVIDER,
  ProviderError,
  SYSTEMONE_PROVIDER,
  UNCALIBRATED_JEV_THRESHOLDS,
  createLocalDecisionProvider,
  createLocalGenerationModel,
  createRuntimeGate,
  createSourceSnapshot,
  localDecisionCalibrationOf,
  localDecisionConfigurationOf,
  localGenerationConfigurationOf,
  WRITER_BUDGETS,
  type CallContext,
  type ChatCompletionsResearchModel,
  type DecisionFallback,
  type ProviderAttemptLedger,
} from '../src/providers/index';
import { makeProviders } from '../src/worker/providers';

const FIXTURES = join(import.meta.dir, 'fixtures', 'splash');
const MODEL = 'mlx-community/Qwen4-35B-A3B-4bit';
const RUN_ID = 'run_local_test';
const PASSAGE =
  'Developer (Pay as You Go): qwen-3.8-27b has 150K uncached tokens per minute, 750K total tokens per minute and 300 requests per minute. Hourly and daily restrictions do not apply to Developer tier users.';

interface Recorded {
  readonly request: { readonly path: string; readonly body: unknown };
  readonly response: { readonly status: number; readonly headers: Record<string, string>; readonly body: unknown };
}

function fixture(name: string): Recorded {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as Recorded;
}

function replay(name: string): Response {
  const { response } = fixture(name);
  const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
  return new Response(body, { status: response.status, headers: response.headers });
}

interface Seen {
  readonly path: string;
  readonly authorization: string | null;
  readonly body: Record<string, unknown>;
}

type Handler = (path: string, body: Record<string, unknown>) => Response | Promise<Response>;

/** One stub server on this machine that imitates Splash: chat completions and System One on one port. */
function stubSplash(handler: Handler) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as Record<string, unknown>;
      seen.push({ path, authorization: request.headers.get('authorization'), body });
      return handler(path, body);
    },
  });
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, seen };
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function context(overrides: Partial<CallContext> = {}): CallContext {
  return {
    runId: RUN_ID,
    taskId: 'task_1',
    traceId: 'trace_1',
    deadlineMs: Date.now() + 60_000,
    reservationId: 'reservation_1',
    signal: new AbortController().signal,
    ...overrides,
  };
}

function thrownBy(f: () => unknown): ProviderError {
  try {
    f();
  } catch (error) {
    return error as ProviderError;
  }
  throw new Error('The function did not throw.');
}

describe('the configuration of the local adapters', () => {
  test('the endpoints come from the base address, and the prices are zero', () => {
    const generation = localGenerationConfigurationOf('http://127.0.0.1:8123/v1/', MODEL);
    expect([generation.endpoint, generation.model, generation.prices.tokens]).toEqual(['http://127.0.0.1:8123/v1/chat/completions', MODEL, { input: 0, output: 0 }]);
    const decisions = localDecisionConfigurationOf('http://127.0.0.1:8123/v1', MODEL);
    expect([decisions.endpoint, decisions.model, decisions.prices.tokens]).toEqual(['http://127.0.0.1:8123/v1/systemone', MODEL, { input: 0, output: 0 }]);
  });

  test('a missing base address or model names its variable', () => {
    const cases: [() => unknown, string][] = [
      [() => localGenerationConfigurationOf(undefined, MODEL), 'RESEARCH_BASE_URL'],
      [() => localGenerationConfigurationOf('http://127.0.0.1:8123/v1', '<local-generation-model-id>'), 'RESEARCH_MODEL'],
      [() => localDecisionConfigurationOf(' ', MODEL), 'DECISION_BASE_URL'],
      [() => localDecisionConfigurationOf('http://127.0.0.1:8123/v1', undefined), 'DECISION_MODEL'],
    ];
    for (const [make, variable] of cases) {
      const error = thrownBy(make);
      expect(error).toBeInstanceOf(ProviderError);
      expect([error.code, error.detail, error.sent]).toEqual(['adapter_error', variable, false]);
    }
  });

  test('the calibration names the local adapter and the served model, with the uncalibrated thresholds', () => {
    expect(localDecisionCalibrationOf(MODEL)).toEqual({ providerId: SYSTEMONE_PROVIDER, modelId: MODEL, version: MODEL, thresholds: UNCALIBRATED_JEV_THRESHOLDS });
  });
});

describe('the local decision adapter', () => {
  test('it posts to /v1/systemone with no key, and the thresholds apply to the served model', async () => {
    const splash = stubSplash(() => replay('systemone-live-source'));
    const ledger = new InMemoryProviderAttemptLedger();
    const provider = createLocalDecisionProvider(localDecisionConfigurationOf(splash.baseUrl, MODEL), localDecisionCalibrationOf(MODEL), { ledger, now: Date.now });
    const judgment = await provider.judgeSource({ question: 'cost of Jev 1.14', title: 'TypeSafe documentation: models', snippet: 'Jev 1.14: Price $42 per Btok.' }, context());
    expect(splash.seen.map(({ path, authorization }) => [path, authorization])).toEqual([['/v1/systemone', null]]);
    expect(splash.seen[0]?.body.model).toBe(MODEL);
    // Splash answered 0.9993 and 0.9996, above the threshold of 0.7, so both judgments are certain.
    expect([judgment.model, Boolean(judgment.relevance.decision.uncertain), Boolean(judgment.primarySource.decision.uncertain)]).toEqual([MODEL, false, false]);
    const [attempt] = await ledger.listAttempts(RUN_ID);
    expect([attempt?.provider, attempt?.status, attempt?.usage, attempt?.charge]).toEqual([
      SYSTEMONE_PROVIDER,
      'succeeded',
      { inputTokens: 422, outputTokens: 0 },
      { kind: 'estimated', costMicroUsd: 0 },
    ]);
  });

  test('an answer of another model than the calibration makes each judgment uncertain', async () => {
    const splash = stubSplash(() => replay('systemone-live-source'));
    // The alias `jev-latest` is the model of the request, and the answer names the served model.
    const provider = createLocalDecisionProvider(localDecisionConfigurationOf(splash.baseUrl, 'jev-latest'), localDecisionCalibrationOf('jev-latest'), {
      ledger: new InMemoryProviderAttemptLedger(),
      now: Date.now,
    });
    const judgment = await provider.judgeSource({ question: 'cost of Jev 1.14', title: 'TypeSafe documentation: models', snippet: 'Jev 1.14: Price $42 per Btok.' }, context());
    expect([Boolean(judgment.relevance.decision.uncertain), Boolean(judgment.primarySource.decision.uncertain)]).toEqual([true, true]);
  });

  test('the recorded batch of claims gives the three relations of Qwen4', async () => {
    const recorded = fixture('systemone-live-claims');
    const splash = stubSplash(() => replay('systemone-live-claims'));
    const provider = createLocalDecisionProvider(localDecisionConfigurationOf(splash.baseUrl, MODEL), localDecisionCalibrationOf(MODEL), { ledger: new InMemoryProviderAttemptLedger(), now: Date.now });
    const body = recorded.request.body as { state: unknown; questions: Record<string, unknown> };
    const answers = await provider.ask(
      { state: body.state, questions: Object.entries(body.questions).map(([id, question]) => ({ id, decisionType: 'claim_relation', question })) as never },
      context(),
    );
    expect(Object.values(answers.answers).map((answer) => (answer as { choice: string }).choice)).toEqual(['supports', 'contradicts', 'insufficient']);
  });

  test('a 422 of the server is an error that states the location of the defect', async () => {
    const splash = stubSplash(() => replay('systemone-live-422-state'));
    const provider = createLocalDecisionProvider(localDecisionConfigurationOf(splash.baseUrl, MODEL), localDecisionCalibrationOf(MODEL), { ledger: new InMemoryProviderAttemptLedger(), now: Date.now });
    const error = (await provider.judgeSource({ question: 'q', title: 't', snippet: 's' }, context()).catch((caught: unknown) => caught)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect([error.provider, error.code]).toEqual([SYSTEMONE_PROVIDER, 'provider_rejected']);
    expect(error.message).toContain('body.state: state must be a string, object, or array');
  });

  test('a calibration of Jev is refused', () => {
    const error = thrownBy(() =>
      createLocalDecisionProvider(localDecisionConfigurationOf('http://127.0.0.1:8123/v1', MEASURED_JEV_CALIBRATION.modelId), MEASURED_JEV_CALIBRATION, {
        ledger: new InMemoryProviderAttemptLedger(),
        now: Date.now,
      }),
    );
    expect([error.code, error.provider, error.detail]).toEqual(['adapter_error', SYSTEMONE_PROVIDER, 'options.calibration']);
    expect(error.message).toContain('it is for the adapter "jev", and this adapter is "systemone"');
  });
});

describe('the local generation adapter', () => {
  test('the recorded extraction of Qwen4 gives claims whose quotes are in the passage, with no key', async () => {
    const splash = stubSplash(() => replay('chat-extract-stream'));
    const ledger = new InMemoryProviderAttemptLedger();
    const model = createLocalGenerationModel(localGenerationConfigurationOf(splash.baseUrl, MODEL), { ledger, now: Date.now });
    const source = createSourceSnapshot(
      { runId: RUN_ID, url: 'https://docs.cerebras.ai/support/rate-limits', title: 'Rate limits', retrievedAt: new Date().toISOString(), provider: 'parallel', captureType: 'full_content', content: PASSAGE },
      { provider: 'test', operation: 'test' },
    );
    const { claims } = await model.extract(
      { question: 'Which rate limits apply to qwen-3.8-27b on the Developer tier?', objective: 'Find the limits.', sources: [source], passages: [{ sourceId: source.id, text: PASSAGE }] },
      context(),
    );
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((claim) => PASSAGE.includes(claim.quote))).toBe(true);
    expect(splash.seen.map(({ path, authorization }) => [path, authorization])).toEqual([['/v1/chat/completions', null]]);
    expect(splash.seen[0]?.body.model).toBe(MODEL);
    const [attempt] = await ledger.listAttempts(RUN_ID);
    expect([attempt?.provider, attempt?.status, attempt?.usage?.inputTokens, attempt?.usage?.outputTokens, attempt?.charge]).toEqual([
      OPENAI_COMPATIBLE_PROVIDER,
      'succeeded',
      545,
      342,
      { kind: 'estimated', costMicroUsd: 0 },
    ]);
  });

  test('the writer streams the recorded text of Qwen4, and the reasoning adds no text', async () => {
    const splash = stubSplash(() => replay('chat-text-stream'));
    const model = createLocalGenerationModel(localGenerationConfigurationOf(splash.baseUrl, MODEL), { ledger: new InMemoryProviderAttemptLedger(), now: Date.now });
    let text = '';
    for await (const piece of model.streamText({ task: 'report', mode: 'fast', messages: [{ role: 'system', content: 'Write a short report.' }, { role: 'user', content: 'Two sentences on token buckets.' }] }, context())) text += piece;
    expect(text.length).toBeGreaterThan(20);
    expect(splash.seen[0]?.body).toMatchObject({ reasoning_effort: WRITER_BUDGETS.fast.effort, max_completion_tokens: WRITER_BUDGETS.fast.maxCompletionTokens });
    expect(splash.seen[0]?.body.response_format).toBeUndefined();
  });
});

describe('the runtime gate', () => {
  test('a request waits for a place, and the place returns when the body ends', async () => {
    const gate = createRuntimeGate(1);
    const releases: (() => void)[] = [];
    const transport = gate.wrap(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              releases.push(() => {
                controller.enqueue(new TextEncoder().encode('done'));
                controller.close();
              });
            },
          }),
        ),
    );
    const first = await transport('http://127.0.0.1/a', {});
    const second = transport('http://127.0.0.1/b', {});
    await Bun.sleep(5);
    expect([gate.inFlight(), gate.waiting(), releases.length]).toEqual([1, 1, 1]);
    releases[0]?.();
    expect(await first.text()).toBe('done');
    const admitted = await second;
    expect([gate.inFlight(), gate.waiting()]).toEqual([1, 0]);
    releases[1]?.();
    await admitted.text();
    expect(gate.inFlight()).toBe(0);
  });

  test('a request whose signal aborts while it waits leaves the queue', async () => {
    const gate = createRuntimeGate(1);
    const transport = gate.wrap(async () => new Response(null, { status: 204 }));
    const held = gate.wrap(async () => new Response(new ReadableStream({ start() {} })));
    const first = await held('http://127.0.0.1/a', {});
    const controller = new AbortController();
    const waiting = transport('http://127.0.0.1/b', { signal: controller.signal });
    controller.abort(new Error('stage ended'));
    await expect(waiting).rejects.toThrow('stage ended');
    expect(gate.waiting()).toBe(0);
    await first.body?.cancel();
    expect(gate.inFlight()).toBe(0);
  });

  test('a transport that fails gives its place back', async () => {
    const gate = createRuntimeGate(1);
    const transport = gate.wrap(async () => {
      throw new Error('connection refused');
    });
    await expect(transport('http://127.0.0.1/a', {})).rejects.toThrow('connection refused');
    expect(gate.inFlight()).toBe(0);
  });
});

describe('the local profile of the worker', () => {
  /** The research model and the decisions of the policy of the process, with the types of their adapters. */
  function partsOf(providers: ReturnType<typeof makeProviders>) {
    return {
      research: providers.research as ChatCompletionsResearchModel<string>,
      // The live mode makes each provider in its fallback, which has each method of the decisions.
      decisions: providers.decisionsFor!(providers.writerPolicy) as DecisionFallback,
    };
  }

  function local(baseUrl: string, overrides: Partial<Parameters<typeof makeProviders>[0]> = {}) {
    return makeProviders({
      mode: 'live',
      environment: 'test',
      ledger: new InMemoryProviderAttemptLedger(),
      now: Date.now,
      inferenceProfile: 'local',
      researchProvider: OPENAI_COMPATIBLE_PROVIDER,
      researchBaseUrl: baseUrl,
      researchModel: MODEL,
      decisionProvider: SYSTEMONE_PROVIDER,
      decisionBaseUrl: baseUrl,
      decisionModel: MODEL,
      searchApiKey: 'test-key-not-a-secret',
      ...overrides,
    });
  }

  test('the profile starts without a key of a hosted model, and seals the local calibration', () => {
    const providers = local('http://127.0.0.1:8123/v1');
    const { research } = partsOf(providers);
    expect([research.provider, research.model]).toEqual([OPENAI_COMPATIBLE_PROVIDER, MODEL]);
    expect(providers.writerPolicy.calibration).toEqual(localDecisionCalibrationOf(MODEL));
    expect(providers.writerPolicy.research).toEqual({ provider: OPENAI_COMPATIBLE_PROVIDER, model: MODEL });
  });

  test('the API seals the calibration that the worker seals', () => {
    const environment = {
      INFERENCE_PROFILE: 'local',
      RESEARCH_PROVIDER: OPENAI_COMPATIBLE_PROVIDER,
      RESEARCH_MODEL: MODEL,
      DECISION_PROVIDER: SYSTEMONE_PROVIDER,
      DECISION_MODEL: MODEL,
    };
    const configuration = deploymentConfiguration(environment);
    expect(configuration.calibration).toEqual(local('http://127.0.0.1:8123/v1').writerPolicy.calibration);
    expect(configuration.research).toEqual({ provider: OPENAI_COMPATIBLE_PROVIDER, model: MODEL });
    expect(configuration.writerModes).toEqual(['default']);
  });

  test('the local profile refuses a hosted adapter in the worker and in the API', () => {
    const hostedResearch = thrownBy(() => local('http://127.0.0.1:8123/v1', { researchProvider: 'cerebras', researchApiKey: 'test-key-not-a-secret' }));
    expect([hostedResearch.code, hostedResearch.detail]).toEqual(['adapter_error', 'INFERENCE_PROFILE']);
    expect(hostedResearch.message).toContain('RESEARCH_PROVIDER "cerebras" is hosted');
    const hostedDecisions = thrownBy(() => local('http://127.0.0.1:8123/v1', { decisionProvider: 'jev', decisionApiKey: 'test-key-not-a-secret' }));
    expect(hostedDecisions.message).toContain('DECISION_PROVIDER "jev" is hosted');
    expect(() => deploymentConfiguration({ INFERENCE_PROFILE: 'local', DECISION_PROVIDER: SYSTEMONE_PROVIDER, DECISION_MODEL: MODEL })).toThrow(ApiStartError);
  });

  test('the local profile offers no hosted frontier writer', () => {
    const environment = {
      INFERENCE_PROFILE: 'local',
      RESEARCH_PROVIDER: OPENAI_COMPATIBLE_PROVIDER,
      RESEARCH_MODEL: MODEL,
      DECISION_PROVIDER: SYSTEMONE_PROVIDER,
      DECISION_MODEL: MODEL,
      FRONTIER_PROVIDER: 'anthropic',
      FRONTIER_MODEL: 'claude-opus-5-5',
      ANTHROPIC_API_KEY: 'test-key-not-a-secret',
    };
    expect(() => deploymentConfiguration(environment)).toThrow('the local profile offers the default writer only');
  });

  test('a local decision adapter with a hosted research model is a valid hosted profile', () => {
    const providers = local('http://127.0.0.1:8123/v1', { inferenceProfile: undefined, researchProvider: 'cerebras', researchModel: undefined, researchApiKey: 'test-key-not-a-secret' });
    expect([partsOf(providers).research.provider, providers.writerPolicy.calibration.providerId]).toEqual(['cerebras', SYSTEMONE_PROVIDER]);
  });

  test('a failed decision falls back to the local generation model, and no call goes to a hosted model', async () => {
    const splash = stubSplash((path) => {
      if (path === '/v1/systemone') return new Response(JSON.stringify({ detail: 'overloaded' }), { status: 503, headers: { 'content-type': 'application/json' } });
      const chunk = { choices: [{ index: 0, delta: { content: '{"relation":"supports","confidence":0.9}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 12 } };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    });
    const ledger: ProviderAttemptLedger = new InMemoryProviderAttemptLedger();
    const { decisions } = partsOf(local(splash.baseUrl, { ledger, reserveDecisionFallback: () => 'fallback_reservation' }));
    const relation = await decisions.judgeClaim({ claim: 'The limit is 300 requests per minute.', passage: 'The tier allows 300 requests per minute.' }, context());
    expect(relation.source).toBe('research_model');
    expect(splash.seen.map((request) => request.path)).toEqual(['/v1/systemone', '/v1/chat/completions']);
    const attempts = await ledger.listAttempts(RUN_ID);
    expect([...new Set(attempts.map((attempt) => attempt.provider))].sort()).toEqual([OPENAI_COMPATIBLE_PROVIDER, SYSTEMONE_PROVIDER]);
  });

  test('generation and decisions on one origin share one gate', async () => {
    let open = 0;
    let most = 0;
    const splash = stubSplash(async (path) => {
      open += 1;
      most = Math.max(most, open);
      await Bun.sleep(20);
      open -= 1;
      if (path === '/v1/systemone') return replay('systemone-live-source');
      return replay('chat-text-stream');
    });
    const { research, decisions } = partsOf(local(splash.baseUrl, { localRuntimeLimit: 1 }));
    const write = async (): Promise<void> => {
      for await (const _ of research.streamText({ task: 'report', mode: 'fast', messages: [{ role: 'user', content: 'Two sentences.' }] }, context())) void _;
    };
    await Promise.all([
      write(),
      decisions.judgeSource({ question: 'cost of Jev 1.14', title: 'TypeSafe documentation: models', snippet: 'Jev 1.14: Price $42 per Btok.' }, context({ taskId: 'task_2' })),
      write(),
    ]);
    expect([splash.seen.length, most]).toEqual([3, 1]);
  });
});
