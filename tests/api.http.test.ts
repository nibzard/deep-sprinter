import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import openapiDocument from '../src/api/openapi.json';
import { createApiHandler } from '../src/api/index';
import { ProblemError, PROBLEM_STATUS, type ProblemCode } from '../src/api/problems';
import {
  ResearchEventSchema,
  ResearchEventsSchema,
  ResearchRunListSchema,
  ResearchRunReportSchema,
  ResearchRunSchema,
  RUNS_PATH,
  SourceListSchema,
  encodeCursor,
  problemOf,
  type ApiResearchEvent,
  type ApiResearchRun,
  type ApiResearchRunList,
  type ApiResearchRunReport,
  type ApiSourceList,
} from '../src/api/responses';
import { runUsageOf } from '../src/persistence/run-usage';
import { migrate, PostgresRunStore } from '../src/persistence/index';
import { InMemoryProviderAttemptLedger } from '../src/providers/attempt-ledger';
import { RESEARCH_MODE_PRESETS, type ResearchPlan } from '../src/research/runs/index';
import {
  ADMISSION_ERRORS,
  EVIDENCE_ERRORS,
  RUN_RULE_OUTCOMES,
  STORE_ERRORS,
  InMemoryRunStore,
  ServiceError,
  createResearchService,
  type CreateRunInput,
  type DeploymentConfiguration,
  type ListRunsInput,
  type RecordEvidenceInput,
  type ResearchOperations,
  type ResearchService,
  type RunEvent,
  type RunEventPayload,
  type RunPhase,
  type RunSnapshot,
  type RunUsageReader,
  type ServiceErrorCode,
} from '../src/service/index';
import { parseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { RunCapabilitiesSchema, STOP_REASONS } from '../src/service/validation/schemas';
import { createPrivateDatabase, STALL_MS, type PrivateDatabase } from '../spikes/absurd-coordinator/testing/pg';
import { repairAfterALimit } from '../spikes/absurd-coordinator/testing/repair';
import { reportArtifactFixture } from './fixtures/contracts';

type Json = Record<string, any>;

/** The published document, read where a test compares a response with it. */
const document = openapiDocument as unknown as Json;
const PROBLEM_TYPE = 'https://durable-researcher.local/problems';
const PROBLEM_MEDIA_TYPE = 'application/problem+json';
const ORIGIN = 'http://api.test';
/** The owner of each caller of the open API at this revision (spec.md §8.3). */
const CALLER = 'default';
const OTHER = 'owner_mallory';
const AT = '2026-11-29T09:00:00.000Z';
const TOPIC = 'What changed in inference pricing in 2026?';
const BODY: Record<string, unknown> = { topic: TOPIC, harness: { type: 'massively_parallel' } };
const KEY = 'idempotency-key-0001';
/** The members of each problem of RFC 9457 that the document publishes. */
const PROBLEM_MEMBERS = ['detail', 'instance', 'status', 'title', 'type'];
/**
 * The problems of a request with a string that the store cannot keep. PostgreSQL refuses U+0000 in a text, and it
 * writes U+FFFD for a lone surrogate. The adapter refuses the request before the service sees it.
 */
const UNSTORABLE_TOPIC: Json = {
  type: `${PROBLEM_TYPE}/bad_request`,
  title: 'Bad Request',
  status: 400,
  detail: 'topic must not contain U+0000 or a lone surrogate',
  instance: RUNS_PATH,
  path: 'topic',
};
const UNSTORABLE_CURSOR: Json = {
  ...UNSTORABLE_TOPIC,
  detail: 'cursor is not a cursor that this API gave. Pass nextCursor of the previous page without a change.',
  path: 'cursor',
};

const CONFIGURATION: DeploymentConfiguration = {
  writerModes: ['default', 'sota'],
  research: { provider: 'fixture', model: 'research-1' },
  frontier: { provider: 'fixture', model: 'frontier-1' },
  calibration: { providerId: 'fixture', modelId: 'judge-1', version: '1', thresholds: { duplicate: 0.8 } },
};
/** A deployment that has no frontier model, so it cannot write a report in the `sota` mode. */
const DEFAULT_ONLY: DeploymentConfiguration = { ...CONFIGURATION, writerModes: ['default'], frontier: null };

const PLAN: ResearchPlan = {
  question: TOPIC,
  requiredQuestions: [{ id: 'q_toll', text: 'What is the toll?', importance: 3 }],
  branches: [],
};
const CONTENT = 'The Golden Gate Bridge district reports that the toll for a two-axle vehicle is $9.75.';
const SOURCE_LINK = 'https://goldengate.org/toll';

/** What one branch task sends: one source and one claim that quotes it. */
function batch(runId: string): RecordEvidenceInput {
  return {
    taskKey: 'branch_a:1',
    branchId: 'branch_a',
    sources: [
      {
        snapshot: {
          id: 'src_district',
          runId,
          url: SOURCE_LINK,
          canonicalUrl: SOURCE_LINK,
          title: 'District toll page',
          retrievedAt: '2026-11-28T04:00:00.000Z',
          publishedAt: '2026-11-01T08:00:00Z',
          provider: 'parallel',
          captureType: 'full_content',
          contentHash: createHash('sha256').update(CONTENT, 'utf8').digest('hex'),
          contentRef: `content/${runId}/src_district`,
        },
        content: CONTENT,
      },
    ],
    passages: [{ key: 'p0', sourceId: 'src_district', text: 'the toll for a two-axle vehicle is $9.75' }],
    candidates: [
      {
        key: 'c0',
        text: 'The Golden Gate Bridge toll for a two-axle vehicle is $9.75.',
        kind: 'fact',
        requiredQuestionIds: [],
        evidence: [{ passageKey: 'p0', relation: 'supports' }],
      },
    ],
  };
}

interface Call {
  method: string;
  args: unknown[];
}

interface Rig {
  readonly store: InMemoryRunStore;
  /** The service that the API calls. A test uses it as the worker. */
  readonly service: ResearchService & ResearchOperations;
  /** The API with the research service. */
  readonly api: (request: Request) => Promise<Response>;
  /** Each call of the service that the API made, in its order, with its arguments. */
  readonly calls: Call[];
  call(method: string, path: string, init?: RequestInit): Promise<Response>;
  /** A create request with a new idempotency key, unless `headers` names one. */
  create(body?: unknown, headers?: Record<string, string>): Promise<Response>;
  /** Moves the clock of the service and of the store. The default is one second. */
  tick(ms?: number): void;
}

let keys = 0;

function rig(
  configuration: DeploymentConfiguration = CONFIGURATION,
  options: { usage?: RunUsageReader } = {},
): Rig {
  let now = Date.parse(AT);
  let count = 0;
  const clock = (): string => new Date(now).toISOString();
  const store = InMemoryRunStore.open({ now: clock, ...(options.usage === undefined ? {} : { usage: options.usage }) });
  const service = createResearchService({
    store,
    configuration,
    identity: { newRunId: () => `run_${String(++count).padStart(3, '0')}`, now: clock },
  });
  // The API calls the service through a report of each call. The service itself sees no change.
  const calls: Call[] = [];
  const reported = new Proxy(service, {
    get: (target, name) => {
      const member = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        calls.push({ method: String(name), args });
        return member.apply(target, args);
      };
    },
  }) as ResearchService & ResearchOperations;
  const api = createApiHandler({ apiKey: null, environment: 'test', service: reported });
  return {
    store,
    service,
    calls,
    api,
    call: (method, path, init = {}) => api(new Request(`${ORIGIN}${path}`, { method, ...init })),
    create: (body = BODY, headers = {}) =>
      api(
        new Request(`${ORIGIN}${RUNS_PATH}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `idempotency-key-${String(++keys).padStart(4, '0')}`,
            ...headers,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      ),
    tick: (ms = 1_000) => {
      now += ms;
    },
  };
}

/** The service with some methods replaced. The other methods are those of the service. */
function patched(service: ResearchService, replacements: Record<string, unknown>): ResearchService {
  return new Proxy(service, {
    get: (target, name) => {
      const replacement = replacements[String(name)];
      return replacement === undefined ? Reflect.get(target, name) : replacement;
    },
  });
}

/** A handler of the API around the service of the rig, with some methods of the service replaced. */
function apiWith(r: Rig, replacements: Record<string, unknown>): (request: Request) => Promise<Response> {
  return createApiHandler({ apiKey: null, environment: 'test', service: patched(r.service, replacements) });
}

const runPath = (runId: string): string => `${RUNS_PATH}/${runId}`;
const linksOf = (runId: string) => ({
  self: `/v1/research-runs/${runId}`,
  report: `/v1/research-runs/${runId}/report`,
  sources: `/v1/research-runs/${runId}/sources`,
  events: `/v1/research-runs/${runId}/events`,
  stream: `/v1/research-runs/${runId}/stream`,
});

async function json(response: Response): Promise<Json> {
  expect(response.headers.get('Content-Type')).toBe('application/json;charset=utf-8');
  return response.json();
}

/** The body of a problem response. The media type is the one that the document names. */
async function problem(response: Response): Promise<Json> {
  expect(response.headers.get('Content-Type')).toBe(PROBLEM_MEDIA_TYPE);
  return response.json();
}

/** A run of the API as the document publishes it. The body must pass its schema. */
async function runOf(response: Response): Promise<ApiResearchRun> {
  return parseContract(ResearchRunSchema, await json(response));
}

async function listPage(r: Rig, query = ''): Promise<ApiResearchRunList> {
  return parseContract(ResearchRunListSchema, await json(await r.call('GET', `${RUNS_PATH}${query}`)));
}

/** A new run that the API made. */
async function newRun(r: Rig): Promise<{ id: string; path: string }> {
  const run = await runOf(await r.create());
  return { id: run.id, path: runPath(run.id) };
}

/** A run in research, with a plan, the evidence of one branch task and one consolidation, as the worker makes it. */
async function researched(r: Rig, runId: string): Promise<void> {
  await r.service.advanceRun(runId, { to: 'researching' });
  await r.service.setPlan(runId, { plan: PLAN });
  await r.service.recordEvidence(runId, batch(runId));
  await r.service.consolidateEvidence(runId);
}

/** Brings a run to its end with a verified report, as the worker does. A queued run starts its research first. */
async function completed(r: Rig, runId: string): Promise<void> {
  if ((await r.service.getRun(CALLER, runId)).status === 'queued') await r.service.advanceRun(runId, { to: 'researching' });
  await r.service.stopResearch(runId, { reason: 'sufficient' });
  await r.service.freezeDossier(runId, { stopReason: 'sufficient' });
  await r.service.advanceRun(runId, { to: 'verifying' });
  await r.store.reports.saveReport({ ...reportArtifactFixture, id: 'report_1', runId, version: 1, createdAt: AT });
  await r.service.advanceRun(runId, { to: 'completed' });
}

const stats = (activeBranches: number, sourcesExamined: number, findings: number): RunEventPayload => ({
  type: 'run.stats',
  activeBranches,
  sourcesExamined,
  findings,
});
const phase = (value: 'discovering' | 'investigating' | 'checking' | 'writing'): RunEventPayload => ({
  type: 'run.phase',
  phase: value,
});
const fillers = (count: number): RunEventPayload[] =>
  Array.from({ length: count }, (): RunEventPayload => ({ type: 'finding.removed', findingId: 'finding_old', version: 1 }));

/** The event of the service in the form of the document: `payload` has the members of the event, and the envelope has its `type`. */
function publicForm({ seq, runId, createdAt, type, ...members }: RunEvent): ApiResearchEvent {
  const payload = Object.fromEntries(Object.entries(members).filter(([key]) => key !== 'type'));
  return { id: seq, runId, type, payload, createdAt } as ApiResearchEvent;
}

const eventCount = (r: Rig, runId: string): Promise<number> =>
  r.service.listEvents(CALLER, runId, { limit: 100 }).then((events) => events.length);

describe('the /v1 HTTP endpoints on the research service', () => {
  describe('the capabilities', () => {
    test('come from the service of the deployment, and pass their schema', async () => {
      const r = rig();
      const response = await r.call('GET', '/v1/capabilities');
      expect([response.status, await json(response)]).toEqual([200, await r.service.getCapabilities()]);
      expect(r.calls.map(({ method }) => method)).toEqual(['getCapabilities']);
    });

    test('a result of the service that its schema refuses gives 500 internal_error with the issues of the schema', async () => {
      const r = rig();
      const capabilities = await r.service.getCapabilities();
      const response = await apiWith(r, { getCapabilities: async () => ({ ...capabilities, sotaAvailable: 'yes' }) })(
        new Request(`${ORIGIN}/v1/capabilities`),
      );
      expect([response.status, await problem(response)]).toEqual([
        500,
        {
          type: `${PROBLEM_TYPE}/internal_error`,
          title: 'Internal Error',
          status: 500,
          detail: 'A result of the service does not agree with the contract.',
          instance: '/v1/capabilities',
          issues: [{ path: 'sotaAvailable', reason: 'invalid_type', message: expect.any(String) }],
        },
      ]);
    });
  });

  describe('the creation of a run', () => {
    test('answers 202 with the run of the document, the Location of the run and Retry-After', async () => {
      const r = rig();
      const response = await r.create();
      const run = await runOf(response);
      const snapshot = await r.service.getRun(CALLER, run.id);

      expect([response.status, response.headers.get('Location'), response.headers.get('Retry-After')]).toEqual([202, linksOf(run.id).self, '5']);
      // The headers are those that the document names for the create response.
      expect(Object.keys(document.paths[RUNS_PATH].post.responses['202'].headers).sort()).toEqual(['Location', 'Retry-After']);
      expect(run).toEqual({
        id: 'run_001',
        kind: 'massively_parallel',
        status: 'queued',
        phase: null,
        topic: TOPIC,
        params: { topic: TOPIC, depth: 'quick', optimizeFor: 'balanced', harness: snapshot.harness },
        createdAt: AT,
        updatedAt: AT,
        // A run that waits for its research has no deadline, no stage after `queued`, no plan and no provider call.
        deadlineAt: null,
        stopReason: null,
        eventWatermark: 0,
        findings: [],
        stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
        limits: snapshot.limits,
        timings: { queued: 0 },
        coverage: { requiredQuestions: 0, covered: 0, partial: 0, missing: 0 },
        usage: {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
          reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0, pendingReservationCostUsd: 0, sources: 0, models: {},
        },
        links: linksOf(run.id),
      });
      // Each member of the run is a required member of the document: the answer lacks none and has no other one.
      expect(Object.keys(run).sort()).toEqual([...document.components.schemas.ResearchRun.required].sort());
    });

    test('applies the defaults of the request, removes the whitespace of the topic, and gives the service the trimmed key', async () => {
      const r = rig();
      const run = await runOf(
        await r.create({ topic: `\n  ${TOPIC}  `, harness: { type: 'massively_parallel' } }, { 'Idempotency-Key': '  padded-key-9  ' }),
      );

      expect([run.topic, run.params.topic, run.params.depth, run.params.optimizeFor]).toEqual([TOPIC, TOPIC, 'quick', 'balanced']);
      const input = r.calls.find(({ method }) => method === 'createRun')?.args[1] as { topic: string; idempotencyKey: string };
      expect([input.topic, input.idempotencyKey]).toEqual([TOPIC, 'padded-key-9']);
    });

    test('the same key without its whitespace gives the same run: the key reached the service without the whitespace', async () => {
      const r = rig();
      const first = await runOf(await r.create(BODY, { 'Idempotency-Key': '  padded-key-9  ' }));
      const second = await runOf(await r.create(BODY, { 'Idempotency-Key': 'padded-key-9' }));
      expect([second.id, second.createdAt]).toEqual([first.id, first.createdAt]);
      expect((await r.service.listRuns(CALLER)).runs).toHaveLength(1);
    });

    test('maps the Fast mode to depth quick and the Deep mode to depth deep, with the limits of their presets', async () => {
      const r = rig();
      const { limits } = await r.service.getCapabilities();
      const quick = await runOf(await r.create({ ...BODY, depth: 'quick' }));
      const deep = await runOf(await r.create({ ...BODY, depth: 'deep' }));
      const { fast, deep: deepPreset } = RESEARCH_MODE_PRESETS;
      // The run has the limits in force: the three limits of its preset, and its count of branches and of requests.
      const limitsOf = (preset: { maxCostUsd: number; maxWallClockMs: number; evidenceDeadlineMs: number; maxBranches: number; maxSearchRequests: number }) => ({
        maxCostUsd: preset.maxCostUsd,
        maxWallClockMs: preset.maxWallClockMs,
        researchDeadlineMs: preset.evidenceDeadlineMs,
        maxBranches: preset.maxBranches,
        maxSearchRequests: preset.maxSearchRequests,
      });
      expect([quick.params.depth, quick.limits]).toEqual(['quick', expect.objectContaining({ maxWallClockMs: 60_000 })]);
      expect(quick.limits).toEqual(limitsOf(fast));
      expect([deep.params.depth, deep.limits]).toEqual(['deep', expect.objectContaining({ maxWallClockMs: 120_000 })]);
      expect(deep.limits).toEqual(limitsOf(deepPreset));
      // The capabilities publish the three limits that the document names for each preset.
      expect(limits).toEqual({
        fast: { maxCostUsd: fast.maxCostUsd, maxWallClockMs: fast.maxWallClockMs, evidenceDeadlineMs: fast.evidenceDeadlineMs },
        deep: { maxCostUsd: deepPreset.maxCostUsd, maxWallClockMs: deepPreset.maxWallClockMs, evidenceDeadlineMs: deepPreset.evidenceDeadlineMs },
      });
    });

    test('a repeated create with the same key and the same request answers 202 with the same Location', async () => {
      const r = rig();
      const first = await r.create(BODY, { 'Idempotency-Key': KEY });
      const second = await r.create(BODY, { 'Idempotency-Key': KEY });
      expect([second.status, second.headers.get('Location')]).toEqual([202, first.headers.get('Location')]);
      expect(await second.json()).toEqual(await first.json());
      expect((await r.service.listRuns(CALLER)).runs).toHaveLength(1);
    });

    test('the same key with another request gives 409 conflict, and the store keeps one run', async () => {
      const r = rig();
      const first = await runOf(await r.create(BODY, { 'Idempotency-Key': KEY }));
      const conflict = await r.create({ ...BODY, topic: `${TOPIC} In Europe?` }, { 'Idempotency-Key': KEY });
      expect([conflict.status, await problem(conflict)]).toEqual([
        409,
        {
          type: `${PROBLEM_TYPE}/conflict`,
          title: 'Conflict',
          status: 409,
          detail: 'The idempotency key "idempotency-key-0001" was used before with another request. Send that request again with its values, or use another key.',
          instance: RUNS_PATH,
        },
      ]);
      expect((await r.service.listRuns(CALLER)).runs.map(({ id }) => id)).toEqual([first.id]);
    });

    test('a new run whose snapshot the contract refuses gives 500 internal_error, and the store keeps no run and no key', async () => {
      // The cause is a ceiling of the deployment above the range of the integers of the contract: the admission accepts
      // the limit, and the schema of the snapshot refuses it. The service validates the snapshot before the commit, so
      // the refusal leaves no run that can spend.
      const r = rig({ ...CONFIGURATION, ceilings: { fast: { maxWallClockMs: 2 ** 53 } } });
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const refused = await r.create(BODY, { 'Idempotency-Key': KEY });
        expect([refused.status, await problem(refused)]).toEqual([
          500,
          { type: `${PROBLEM_TYPE}/internal_error`, title: 'Internal Error', status: 500, detail: 'Unexpected error', instance: RUNS_PATH },
        ]);
        expect(logged.mock.calls).toEqual([['API request failed', expect.any(ServiceError)]]);
        // No run exists after the refusal: the list of the API is empty.
        expect(await listPage(r)).toEqual({ data: [], nextCursor: null });
        // The key made no run. A deployment with valid ceilings makes a new run with that key on the same store.
        const healthy = createResearchService({
          store: r.store,
          configuration: CONFIGURATION,
          identity: { newRunId: () => 'run_healthy', now: () => AT },
        });
        const made = await healthy.createRun(CALLER, { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: KEY });
        expect([made.id, made.status]).toEqual(['run_healthy', 'queued']);
      } finally {
        logged.mockRestore();
      }
    });

    test('an unavailable report writer mode gives 400 harness_unavailable that names the harness that runs here', async () => {
      const r = rig(DEFAULT_ONLY);
      const response = await r.create({ ...BODY, harness: { type: 'massively_parallel', reportWriterMode: 'sota' } });
      expect([response.status, await problem(response)]).toEqual([
        400,
        {
          type: `${PROBLEM_TYPE}/harness_unavailable`,
          title: 'Harness Unavailable',
          status: 400,
          detail: 'reportWriterMode "sota" is not available in this deployment. Available modes: default.',
          instance: RUNS_PATH,
          harness: 'massively_parallel',
          supportedHarnesses: ['massively_parallel'],
        },
      ]);
      expect((await r.service.listRuns(CALLER)).runs).toEqual([]);
    });

    test('a limit that cannot cover the minimum work gives 400 bad_request with the path and the minimum', async () => {
      const r = rig();
      const response = await r.create({ ...BODY, harness: { type: 'massively_parallel', maxCostUsd: 0.001 } });
      const body = await problem(response);
      expect([response.status, body.type, body.path]).toEqual([400, `${PROBLEM_TYPE}/bad_request`, 'harness.maxCostUsd']);
      expect(body.minimum).toBeGreaterThan(0.001);
      expect(Object.keys(body).sort()).toEqual([...PROBLEM_MEMBERS, 'minimum', 'path'].sort());
    });

    test('a value that the schema of the contract refuses gives 400 bad_request with the issues of the schema', async () => {
      const r = rig();
      // The character U+200B is invisible, and `trim` keeps it. Only the schema of the contract refuses the topic.
      const invisible = await r.create({ ...BODY, topic: '​' });
      const body = await problem(invisible);
      expect([invisible.status, body.type, body.path, body.detail]).toEqual([
        400,
        `${PROBLEM_TYPE}/bad_request`,
        'topic',
        expect.stringContaining('topic'),
      ]);
      expect(body.issues).toEqual([{ path: 'topic', reason: 'blank_text', message: expect.any(String) }]);

      const longKey = await r.create(BODY, { 'Idempotency-Key': 'k'.repeat(CONTRACT_LIMITS.idempotencyKeyMaxChars + 1) });
      expect((await problem(longKey)).issues).toEqual([{ path: 'idempotencyKey', reason: 'too_big', message: expect.any(String) }]);
      expect((await r.service.listRuns(CALLER)).runs).toEqual([]);
    });

    test('a topic with a character that the store cannot keep gives 400 bad_request at topic, before the service sees it', async () => {
      const r = rig();
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        r.calls.length = 0;
        const cases: [label: string, topic: string][] = [
          ['U+0000', 'A\u0000B'],
          ['only U+0000', '\u0000'],
          ['U+0000 and whitespace', ' \u0000 '],
          ['a lone high surrogate', `A${String.fromCharCode(0xd800)}B`],
          ['a lone low surrogate', `A${String.fromCharCode(0xdfff)}B`],
        ];
        for (const [label, topic] of cases) {
          const response = await r.create({ ...BODY, topic });
          expect([response.status, await problem(response)], label).toEqual([400, UNSTORABLE_TOPIC]);
        }
        // The adapter refuses the request. The service gets no call, the API writes no error log and the store gets no value.
        expect(r.calls).toEqual([]);
        expect(logged).not.toHaveBeenCalled();
        expect((await r.service.listRuns(CALLER)).runs).toEqual([]);
      } finally {
        logged.mockRestore();
      }
    });

    test('each other control character, an invisible character and a character outside the basic plane stay in the topic', async () => {
      const r = rig();
      const topics = ['A\u0001B', 'A\u007fB', `A${String.fromCharCode(0x200b)}B`, 'A😀B', `A${String.fromCodePoint(0x10400)}B`];
      const stored: [string, string][] = [];

      for (const topic of topics) {
        const run = await runOf(await r.create({ ...BODY, topic }));
        stored.push([run.topic, (await r.service.getRun(CALLER, run.id)).topic]);
      }
      expect(stored).toEqual(topics.map((topic): [string, string] => [topic, topic]));
    });
  });

  describe('the list of the runs', () => {
    test('is paginated with an opaque cursor: each page continues after the one before, newest first', async () => {
      const r = rig();
      const made = [await newRun(r), await newRun(r), await newRun(r), await newRun(r), await newRun(r)];
      const newestFirst = made.map(({ id }) => id).reverse();

      const first = await listPage(r, '?limit=2');
      expect([first.data.map(({ id }) => id)]).toEqual([newestFirst.slice(0, 2)]);
      // The cursor is opaque: it is not the identifier or the time of a run, in a form that a client can read.
      expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      for (const { id } of made) expect(first.nextCursor).not.toContain(id.replace(/^run_/, ''));

      const second = await listPage(r, `?limit=2&cursor=${first.nextCursor}`);
      const third = await listPage(r, `?limit=2&cursor=${second.nextCursor}`);
      expect([second.data.map(({ id }) => id), third.data.map(({ id }) => id)]).toEqual([newestFirst.slice(2, 4), newestFirst.slice(4, 5)]);
      // The last page has no cursor.
      expect(third.nextCursor).toBeNull();
    });

    test('a full page that ends at the last run has no cursor', async () => {
      const r = rig();
      const made = [await newRun(r), await newRun(r), await newRun(r)];
      const page = await listPage(r, '?limit=3');
      expect([page.data.map(({ id }) => id), page.nextCursor]).toEqual([made.map(({ id }) => id).reverse(), null]);
    });

    test('the default page has 20 runs, and the page after it has the rest', async () => {
      const r = rig();
      for (let index = 0; index < 21; index += 1) await newRun(r);
      const page = await listPage(r);
      expect([page.data.length, page.nextCursor !== null]).toEqual([20, true]);
      const rest = await listPage(r, `?cursor=${page.nextCursor}`);
      expect([rest.data.length, rest.nextCursor]).toEqual([1, null]);
    });

    test('a cursor that no page gave gives 400 bad_request at cursor', async () => {
      const r = rig();
      await newRun(r);
      const refused = async (cursor: string): Promise<Json> =>
        problem(await r.call('GET', `${RUNS_PATH}?cursor=${encodeURIComponent(cursor)}`));
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
      const noString = 'Invalid input: expected string, received undefined';

      // Two values do not decode to JSON. The adapter refuses them, and the service gets no call.
      r.calls.length = 0;
      for (const cursor of ['%%%%', 'bm90IGpzb24']) {
        expect([await refused(cursor), r.calls], cursor).toEqual([
          {
            type: `${PROBLEM_TYPE}/bad_request`,
            title: 'Bad Request',
            status: 400,
            detail: 'cursor is not a cursor that this API gave. Pass nextCursor of the previous page without a change.',
            instance: RUNS_PATH,
            path: 'cursor',
          },
          [],
        ]);
      }

      // Three values decode to JSON, but no page gave them. The schema of the service refuses the shape. The problem
      // has the path, the issues and the message of the service.
      const missing = await refused(encode({}));
      expect(missing).toEqual({
        type: `${PROBLEM_TYPE}/bad_request`,
        title: 'Bad Request',
        status: 400,
        detail: `The input of the use case is not valid. cursor.createdAt: ${noString}; cursor.id: ${noString}`,
        instance: RUNS_PATH,
        path: 'cursor.createdAt',
        issues: [
          { path: 'cursor.createdAt', reason: 'invalid_type', message: noString },
          { path: 'cursor.id', reason: 'invalid_type', message: noString },
        ],
      });
      const unknownMember = await refused(encode({ k: 9 }));
      const unknownKey = { path: 'cursor', reason: 'unrecognized_keys', message: 'Unrecognized key: "k"' };
      expect([unknownMember.path, unknownMember.issues, unknownMember.detail]).toEqual([
        'cursor.createdAt',
        [
          { path: 'cursor.createdAt', reason: 'invalid_type', message: noString },
          { path: 'cursor.id', reason: 'invalid_type', message: noString },
          unknownKey,
        ],
        `The input of the use case is not valid. cursor.createdAt: ${noString}; cursor.id: ${noString}; cursor: ${unknownKey.message}`,
      ]);
      const wrongType = await refused(encode(42));
      expect([wrongType.path, wrongType.issues.map(({ path, reason }: Json) => [path, reason])]).toEqual([
        'cursor',
        [['cursor', 'invalid_type']],
      ]);
      expect(wrongType.detail).toBe(`The input of the use case is not valid. cursor: ${wrongType.issues[0].message}`);
      // JSON `null` decodes, and the schema of the service refuses it at `cursor`. It is not a request without a cursor.
      const jsonNull = await refused(encode(null));
      expect([jsonNull.path, jsonNull.issues.map(({ path, reason }: Json) => [path, reason])]).toEqual(['cursor', [['cursor', 'invalid_type']]]);

      // The example of the document is a cursor that the API gives for the run of its example. A list accepts it.
      const example: string = document.components.parameters.ListCursor.schema.examples[0];
      expect(example).toBe(encodeCursor({ createdAt: '2026-11-27T18:42:03.000Z', id: 'run_4f6c2a10' }));
      const documented = await listPage(r, `?cursor=${encodeURIComponent(example)}`);
      expect([documented.data, documented.nextCursor]).toEqual([[], null]);
      // `{"k":9}` in base64url passes the checks of the adapter, and the service refuses it with the problem of a
      // cursor with an unknown member.
      expect(await refused('eyJrIjo5fQ')).toEqual(unknownMember);
      // A value with the shape of a cursor reaches the list of the service.
      const shaped = await listPage(r, `?cursor=${encode({ createdAt: AT, id: 'run_001' })}`);
      expect([shaped.data, shaped.nextCursor]).toEqual([[], null]);
    });

    test('a cursor with a character that the store cannot keep gives 400 bad_request at cursor, before the service sees it', async () => {
      const r = rig();
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        r.calls.length = 0;
        // The JSON has the escape of the character, so the text of the cursor has no raw byte of it. `JSON.parse` makes the character.
        const cases: [label: string, json: string][] = [
          ['U+0000 in the id', '{"createdAt":"2026-11-30T00:00:00.000Z","id":"a\\u0000b"}'],
          ['U+0000 in the time', '{"createdAt":"2026-11-30T00:00:00.000\\u0000Z","id":"a"}'],
          ['a lone surrogate in the id', '{"createdAt":"2026-11-30T00:00:00.000Z","id":"a\\ud800b"}'],
          ['U+0000 in a member that is not a cursor', '{"id":"a","note":"x\\u0000"}'],
          ['U+0000 in a nested value', '{"id":"a","notes":[1,{"text":"x\\u0000"}]}'],
        ];
        // The time with U+0000 does not reach the check of the shape in the service, so the problem names `cursor` and not `cursor.createdAt`.
        for (const [label, json] of cases) {
          const response = await r.call('GET', `${RUNS_PATH}?cursor=${Buffer.from(json, 'utf8').toString('base64url')}`);
          expect([await problem(response), r.calls], label).toEqual([UNSTORABLE_CURSOR, []]);
        }
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });

    test('each run of a page is the run that the read of one run gives', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      expect((await listPage(r)).data).toEqual([await runOf(await r.call('GET', runPath(id)))]);
    });

    test('the runs of another owner are not in the list', async () => {
      const r = rig();
      const own = await newRun(r);
      await r.service.createRun(OTHER, { topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' }, idempotencyKey: KEY });
      expect((await listPage(r)).data.map(({ id }) => id)).toEqual([own.id]);
    });
  });

  describe('the read of a run', () => {
    test('returns the state of the run, the cards and one event watermark of the service', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      const response = await r.call('GET', path);
      const run = await runOf(response);
      const snapshot = await r.service.getRun(CALLER, id);

      expect([response.status, run.id, run.kind, run.status, run.topic, run.createdAt, run.updatedAt]).toEqual([
        200,
        id,
        'massively_parallel',
        'running',
        TOPIC,
        snapshot.createdAt,
        snapshot.updatedAt,
      ]);
      // The cards and the watermark are those of one snapshot of the service.
      expect([run.findings, run.eventWatermark, run.findings.length > 0]).toEqual([snapshot.findings, snapshot.eventWatermark, true]);
      expect([run.params, run.limits, run.stopReason, run.links]).toEqual([
        { topic: snapshot.topic, depth: snapshot.depth, optimizeFor: snapshot.optimizeFor, harness: snapshot.harness },
        snapshot.limits,
        null,
        linksOf(id),
      ]);
      // The snapshot has no phase and counts of zero: the run has no `run.phase` event and no `run.stats` event.
      expect([run.phase, run.stats]).toEqual([null, { activeBranches: 0, sourcesExamined: 0, findings: 0 }]);
    });

    test('the phase and the stats are the last ones up to the watermark of the snapshot', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      await r.service.publishEvents(id, [
        phase('discovering'),
        stats(1, 2, 3),
        ...fillers(10),
        phase('investigating'),
        stats(4, 5, 6),
        ...fillers(5),
        stats(7, 8, 9),
      ]);
      const run = await runOf(await r.call('GET', path));
      expect([run.status, run.phase, run.stats]).toEqual(['running', 'investigating', { activeBranches: 7, sourcesExamined: 8, findings: 9 }]);
    });

    test('an event that came after the snapshot does not show: the phase and the stats stay those of the watermark', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      await r.service.publishEvents(id, [phase('discovering'), stats(4, 5, 6)]);
      const watermark = (await r.service.getRun(CALLER, id)).eventWatermark;

      // A worker writes two events after the service read the snapshot and before the adapter built the answer.
      const api = apiWith(r, {
        getRun: async (ownerId: string, runId: string) => {
          const snapshot = await r.service.getRun(ownerId, runId);
          await r.service.publishEvents(runId, [phase('writing'), stats(90, 91, 92)]);
          return snapshot;
        },
      });
      const run = await runOf(await api(new Request(`${ORIGIN}${path}`)));
      expect([run.eventWatermark, run.phase, run.stats]).toEqual([watermark, 'discovering', { activeBranches: 4, sourcesExamined: 5, findings: 6 }]);
      // A read that comes later sees the later events.
      const later = await runOf(await r.call('GET', path));
      expect([later.eventWatermark, later.phase, later.stats]).toEqual([watermark + 2, 'writing', { activeBranches: 90, sourcesExamined: 91, findings: 92 }]);
    });

    test('one read of a run makes one call of the service and no call of the events, also when the last phase and stats are far behind the watermark', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      // 250 events came after the last `run.phase` event and the last `run.stats` event.
      await r.service.publishEvents(id, [phase('writing'), stats(7, 8, 9), ...fillers(250)]);
      r.calls.length = 0;

      const run = await runOf(await r.call('GET', path));
      expect([run.phase, run.stats]).toEqual(['writing', { activeBranches: 7, sourcesExamined: 8, findings: 9 }]);
      expect(r.calls).toEqual([{ method: 'getRun', args: [CALLER, id] }]);
    });

    test('one page of the list makes one call of the service and no call of the events of a run', async () => {
      const r = rig();
      for (let index = 0; index < 3; index += 1) {
        const { id } = await newRun(r);
        await researched(r, id);
        await r.service.publishEvents(id, [phase('checking'), stats(1, 2, 3), ...fillers(250)]);
      }
      r.calls.length = 0;

      const page = await listPage(r);
      expect(page.data.map(({ phase, stats }) => [phase, stats])).toEqual(
        page.data.map(() => ['checking', { activeBranches: 1, sourcesExamined: 2, findings: 3 }]),
      );
      expect(r.calls).toEqual([{ method: 'listRuns', args: [CALLER, { limit: 20 }] }]);
    });

    test('a run that ended has no phase and keeps the stats of its last run.stats event', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      await r.service.publishEvents(id, [phase('investigating'), stats(4, 5, 6)]);
      await r.service.cancelRun(CALLER, id);
      const run = await runOf(await r.call('GET', path));
      expect([run.status, run.phase, run.stats]).toEqual(['cancelled', null, { activeBranches: 4, sourcesExamined: 5, findings: 6 }]);
    });

    test('the statuses of the service are the statuses of the document', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      const statusOf = async (): Promise<string> => (await runOf(await r.call('GET', path))).status;
      const seen: [string, string][] = [];
      const step = async (name: string): Promise<void> => {
        seen.push([name, await statusOf()]);
      };
      await step('at creation');
      await r.service.advanceRun(id, { to: 'researching' });
      await step('after run.started');
      await r.service.stopResearch(id, { reason: 'low_expected_value' });
      await step('after the research stopped');
      await r.service.advanceRun(id, { to: 'verifying' });
      await step('during verification');
      await r.service.advanceRun(id, { to: 'completed' });
      await step('at the end');

      expect(seen).toEqual([
        ['at creation', 'queued'],
        ['after run.started', 'running'],
        ['after the research stopped', 'finalizing'],
        ['during verification', 'finalizing'],
        ['at the end', 'completed'],
      ]);
      expect([...document.components.schemas.RunStatus.enum].sort()).toEqual(
        ['queued', 'running', 'finalizing', 'completed', 'partial', 'failed', 'cancelled'].sort(),
      );
    });

    test('a run in the partial state or in the failed state of the service has that status in its run and in its report', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      // No use case of the service puts a run in `partial` at this revision, and the read of `failed` is not in the
      // other tests. So the test replaces the read of the run.
      const snapshot = await r.service.getRun(CALLER, id);
      for (const status of ['partial', 'failed'] as const) {
        const api = apiWith(r, { getRun: async () => ({ ...snapshot, status }) });
        const run = await runOf(await api(new Request(`${ORIGIN}${path}`)));
        expect([run.status, run.phase], status).toEqual([status, null]);
        const report = parseContract(ResearchRunReportSchema, await json(await api(new Request(`${ORIGIN}${path}/report`))));
        expect(report.status, status).toBe(status);
      }
    });

    test('a run that stopped for low expected value returns that stop reason, also after it ended', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await r.service.advanceRun(id, { to: 'researching' });
      await r.service.stopResearch(id, { reason: 'low_expected_value' });
      const stopped = await runOf(await r.call('GET', path));
      expect([stopped.status, stopped.stopReason, STOP_REASONS]).toEqual(['finalizing', 'low_expected_value', expect.arrayContaining(['low_expected_value'])]);

      await r.service.advanceRun(id, { to: 'verifying' });
      await r.service.advanceRun(id, { to: 'completed' });
      const ended = await runOf(await r.call('GET', path));
      expect([ended.status, ended.phase, ended.stopReason]).toEqual(['completed', null, 'low_expected_value']);
    });
  });

  describe('the budget data of a run', () => {
    /** The members of an answer of a run that come from the snapshot of the service. */
    const dataOf = ({
      deadlineAt, limits, timings, coverage, usage, stats, phase,
    }: Pick<RunSnapshot, 'deadlineAt' | 'limits' | 'timings' | 'coverage' | 'usage' | 'stats'> & { phase?: RunPhase | null }) => ({
      deadlineAt, limits, timings, coverage, usage, stats, phase: phase ?? null,
    });

    test('GET /v1/capabilities and create, get, list and cancel return the values of the service', async () => {
      const attempts = new InMemoryProviderAttemptLedger();
      const r = rig(CONFIGURATION, { usage: { summarize: async (id) => runUsageOf(await attempts.summarize(id)) } });
      // Each snapshot that the service gave for an answer of a run, in the order of the answers.
      const given: RunSnapshot[] = [];
      const recorded = (snapshot: RunSnapshot): RunSnapshot => {
        given.push(snapshot);
        return snapshot;
      };
      const ofTheService = await r.service.getCapabilities();
      const api = createApiHandler({
        apiKey: null,
        environment: 'test',
        // The capabilities of the handler differ from those of the service. The answer is those of the service.
        capabilities: { ...ofTheService, limits: { ...ofTheService.limits, fast: { ...ofTheService.limits.fast, maxCostUsd: 0.5 } } },
        service: patched(r.service, {
          createRun: async (ownerId: string, input: CreateRunInput) => recorded(await r.service.createRun(ownerId, input)),
          getRun: async (ownerId: string, runId: string) => recorded(await r.service.getRun(ownerId, runId)),
          listRuns: async (ownerId: string, input?: ListRunsInput) => {
            const page = await r.service.listRuns(ownerId, input);
            page.runs.forEach(recorded);
            return page;
          },
          cancelRun: async (ownerId: string, runId: string) => recorded(await r.service.cancelRun(ownerId, runId)),
        }),
      });
      const get = (target: string): Promise<Response> => api(new Request(`${ORIGIN}${target}`));
      const post = (target: string, body?: string): Promise<Response> =>
        api(new Request(`${ORIGIN}${target}`, { method: 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY }, body }) }));

      // 1. Create. The answer is the run that waits for its research.
      const created = await runOf(await post(RUNS_PATH, JSON.stringify(BODY)));
      // The run waits 5 seconds, researches for 2 seconds, and gets a plan, the evidence of one branch task and one consolidation.
      r.tick(5_000);
      await r.service.advanceRun(created.id, { to: 'researching' });
      r.tick(2_000);
      await researched(r, created.id);
      // One provider call ended and stated its tokens and its charge. One call is in flight.
      const call = (reservationId: string) =>
        attempts.startAttempt({
          runId: created.id, taskId: 'task', traceId: 'trace', reservationId, provider: 'fixture', model: 'model',
          operation: 'plan', startedAtMs: 1, deadlineMs: 100, timeoutMs: 99,
          reservation: { costMicroUsd: 500, requests: 1 },
        });
      const done = await call('done');
      await attempts.finishAttempt(done.id, { status: 'succeeded', endedAtMs: 2, charge: { kind: 'reported', costMicroUsd: 400 }, usage: { inputTokens: 7, outputTokens: 3 } });
      await call('in flight');
      r.tick(3_000);

      // 2 and 3. Read and list.
      const read = await runOf(await get(created.links.self));
      const listed = parseContract(ResearchRunListSchema, await json(await get(RUNS_PATH)));
      // 4. Cancel, four seconds later.
      r.tick(4_000);
      const cancelled = await runOf(await post(`${created.links.self}/actions/cancel`));
      const capabilities = await json(await get('/v1/capabilities'));

      // The capabilities are those of the service, and not those of the handler.
      expect(capabilities).toEqual(ofTheService);
      // Each answer of a run states the data of the snapshot that the service gave for it.
      expect([given.map(({ status }) => status)]).toEqual([['queued', 'researching', 'researching', 'cancelled']]);
      const [atCreate, atRead, atList, atCancel] = given;
      expect([dataOf(created), dataOf(read), listed.data.map(dataOf), dataOf(cancelled)]).toEqual([
        dataOf(atCreate), dataOf(atRead), [dataOf(atList)], dataOf(atCancel),
      ]);

      // The data is that of the run and not a constant: the answers of the read and of the list state the deadline of
      // the run, its two stage times, its plan, its source and its two provider calls.
      const { fast } = RESEARCH_MODE_PRESETS;
      expect(dataOf(created)).toEqual({
        deadlineAt: null,
        limits: { maxCostUsd: fast.maxCostUsd, maxWallClockMs: fast.maxWallClockMs, researchDeadlineMs: fast.evidenceDeadlineMs, maxBranches: fast.maxBranches, maxSearchRequests: fast.maxSearchRequests },
        timings: { queued: 0 },
        coverage: { requiredQuestions: 0, covered: 0, partial: 0, missing: 0 },
        usage: {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
          reportedCostUsd: 0, estimatedCostUsd: 0, uncertainCostUsd: 0, pendingReservationCostUsd: 0, sources: 0, models: {},
        },
        stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
        phase: null,
      });
      const ofResearch = {
        deadlineAt: new Date(Date.parse(created.createdAt) + created.limits.maxWallClockMs).toISOString(),
        limits: created.limits,
        timings: { queued: 5_000, researching: 5_000 },
        coverage: { requiredQuestions: 1, covered: 0, partial: 0, missing: 1 },
        usage: {
          inputTokens: 7, outputTokens: 3, cacheReadTokens: 0,
          // The known charge (`estimatedCostUsd`) holds the reported charge. The call in flight is a pending reservation.
          reportedCostUsd: 0.0004, estimatedCostUsd: 0.0004, uncertainCostUsd: 0, pendingReservationCostUsd: 0.0005, sources: 1,
          models: { model: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 } },
        },
        stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
        phase: null,
      };
      expect([dataOf(read), listed.data.map(dataOf)]).toEqual([ofResearch, [ofResearch]]);
      // The cancel ends the research 9 seconds after the creation. The deadline and the charges stay.
      expect(dataOf(cancelled)).toEqual({ ...ofResearch, timings: { queued: 5_000, researching: 9_000 } });
    });
  });

  describe('the sources of a run', () => {
    test('return the metadata of the captured sources, without the reference to the captured content', async () => {
      const r = rig();
      const { id } = await newRun(r);
      expect(parseContract(SourceListSchema, await json(await r.call('GET', `${runPath(id)}/sources`)))).toEqual({ data: [] });

      await r.service.recordEvidence(id, batch(id));
      const response = await r.call('GET', `${runPath(id)}/sources`);
      const page: ApiSourceList = parseContract(SourceListSchema, await json(response));
      const [captured] = batch(id).sources;
      const metadata = Object.fromEntries(Object.entries(captured.snapshot).filter(([key]) => key !== 'contentRef'));
      expect(response.status).toBe(200);
      expect<unknown>(page).toEqual({ data: [metadata] });
      expect(page.data[0]).toEqual(expect.objectContaining({ id: 'src_district', runId: id, url: SOURCE_LINK, provider: 'parallel' }));
      // The reference to the content stays in the service, and the document does not publish it.
      expect('contentRef' in page.data[0]).toBe(false);
      expect(Object.keys(document.components.schemas.Source.properties)).not.toContain('contentRef');

      // The optional members are in the response when the source has them, and absent when it has none.
      const link = 'https://news.example.org/toll';
      const news = {
        ...captured.snapshot,
        id: 'src_news',
        url: link,
        canonicalUrl: link,
        title: 'News on the toll',
        independenceGroup: 'district',
      };
      await r.service.recordEvidence(id, { ...batch(id), taskKey: 'branch_b:1', branchId: 'branch_b', sources: [{ ...captured, snapshot: news }] });
      const two = parseContract(SourceListSchema, await json(await r.call('GET', `${runPath(id)}/sources`)));
      expect(two.data.map(({ id: sourceId, publishedAt, independenceGroup }) => [sourceId, publishedAt, independenceGroup])).toEqual([
        ['src_district', captured.snapshot.publishedAt, undefined],
        ['src_news', captured.snapshot.publishedAt, 'district'],
      ]);
    });
  });

  describe('the events of a run', () => {
    test('page after a sequence number, in order, and each event has the envelope of the document', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await r.service.advanceRun(id, { to: 'researching' });
      await r.service.publishEvents(id, [phase('investigating'), stats(1, 2, 3), stats(4, 5, 6), ...fillers(22)]);
      const stored = await r.service.listEvents(CALLER, id, { limit: 100 });
      expect(stored).toHaveLength(26);

      const first = await r.call('GET', `${runPath(id)}/events?after=2&limit=2`);
      const page = parseContract(ResearchEventsSchema, await json(first));
      expect([first.status, page]).toEqual([200, { data: stored.slice(2, 4).map(publicForm) }]);
      expect(page.data[0]).toEqual({
        id: 3,
        runId: id,
        type: 'run.stats',
        payload: { activeBranches: 1, sourcesExamined: 2, findings: 3 },
        createdAt: expect.any(String),
      });
      // `payload` has the members of the event, and the envelope has its `type`.
      expect([Object.keys(page.data[0]).sort(), Object.keys(page.data[0].payload)]).toEqual([
        ['createdAt', 'id', 'payload', 'runId', 'type'],
        ['activeBranches', 'sourcesExamined', 'findings'],
      ]);

      // An omitted and an empty `after` start at the first event. The default page has 20 events.
      for (const query of ['', '?after=']) {
        expect(parseContract(ResearchEventsSchema, await json(await r.call('GET', `${runPath(id)}/events${query}`)))).toEqual({
          data: stored.slice(0, 20).map(publicForm),
        });
      }
      expect(parseContract(ResearchEventsSchema, await json(await r.call('GET', `${runPath(id)}/events?after=0&limit=100`)))).toEqual({
        data: stored.map(publicForm),
      });
      // A poll after the last event gives an empty page. Its `id` stays the cursor of the next poll.
      const last = stored.at(-1)?.seq ?? 0;
      expect(await json(await r.call('GET', `${runPath(id)}/events?after=${last}`))).toEqual({ data: [] });
      expect(await json(await r.call('GET', `${runPath(id)}/events?after=${last + 500}`))).toEqual({ data: [] });
    });

    test('each event type has the members of its type inside the envelope', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      await r.service.publishEvents(id, [
        phase('writing'),
        { type: 'finding.removed', findingId: 'finding_old', version: 2 },
        { type: 'report.started', version: 1 },
        { type: 'report.delta', version: 1, offset: 0, text: '# Report\n\n' },
        { type: 'report.completed', artifactId: 'report_1', version: 1, revised: false, verificationStatus: 'verified' },
      ]);
      await r.service.advanceRun(id, { to: 'failed', reason: 'No evidence.' });
      const page = parseContract(ResearchEventsSchema, await json(await r.call('GET', `${runPath(id)}/events?limit=100`)));
      const stored = await r.service.listEvents(CALLER, id, { limit: 100 });
      expect(page).toEqual({ data: stored.map(publicForm) });
      expect(page.data.map(({ type }) => type)).toEqual([
        'run.started',
        'finding.upserted',
        'run.phase',
        'finding.removed',
        'report.started',
        'report.delta',
        'report.completed',
        'run.terminal',
      ]);
      // Each event passes the schema of the document.
      for (const event of page.data) expect(parseContract(ResearchEventSchema, event)).toEqual(event);
      expect(page.data.at(-1)).toEqual({
        id: stored.length,
        runId: id,
        type: 'run.terminal',
        payload: { status: 'failed', reason: 'No evidence.' },
        createdAt: expect.any(String),
      });
    });
  });

  describe('the report of a run', () => {
    test('is null until the run has a report, and is then the persisted report with its verification status', async () => {
      const r = rig();
      const { id } = await newRun(r);
      const path = `${runPath(id)}/report`;
      const read = async (): Promise<ApiResearchRunReport> => parseContract(ResearchRunReportSchema, await json(await r.call('GET', path)));
      expect(await read()).toEqual({ id, status: 'queued', report: null, verificationStatus: null, links: linksOf(id) });

      await completed(r, id);
      expect(await read()).toEqual({
        id,
        status: 'completed',
        report: reportArtifactFixture.markdown,
        verificationStatus: 'verified',
        links: linksOf(id),
      });
    });

    test('a newer report replaces the older one: the read returns the report with the highest version', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await r.store.reports.saveReport({ ...reportArtifactFixture, id: 'report_1', runId: id, version: 1, createdAt: AT });
      await r.store.reports.saveReport({
        ...reportArtifactFixture,
        id: 'report_2',
        runId: id,
        version: 2,
        verificationStatus: 'partial',
        markdown: '# A second report\n',
        createdAt: AT,
      });
      const report = parseContract(ResearchRunReportSchema, await json(await r.call('GET', `${runPath(id)}/report`)));
      expect([report.report, report.verificationStatus]).toEqual(['# A second report\n', 'partial']);
    });
  });

  describe('the finalize action', () => {
    test('stops the research and answers the report of the document: no report until the run has one', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      const response = await r.call('POST', `${runPath(id)}/actions/finalize`);
      expect([response.status, await json(response)]).toEqual([
        200,
        { id, status: 'finalizing', report: null, verificationStatus: null, links: linksOf(id) },
      ]);
      expect((await runOf(await r.call('GET', runPath(id)))).stopReason).toBe('user_finalize');
    });

    test('is idempotent: a repeated request answers the same body, changes nothing and publishes no event', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      const path = `${runPath(id)}/actions/finalize`;
      const first = await r.call('POST', path);
      const firstBody = await first.text();
      // The elapsed time of the stage in course follows the clock, so the comparison leaves it out.
      const state = async () => [{ ...await r.service.getRun(CALLER, id), timings: {} }, await eventCount(r, id)];
      const before = await state();
      r.tick(60_000);
      const second = await r.call('POST', path);
      const third = await r.call('POST', path);
      expect([first.status, second.status, third.status, await second.text(), await third.text()]).toEqual([200, 200, 200, firstBody, firstBody]);
      expect(await state()).toEqual(before);
    });

    test('a request after the run has its report answers the persisted report, and the run stays as it is', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      const path = `${runPath(id)}/actions/finalize`;
      await r.call('POST', path);
      await completed(r, id);
      const before = [await r.service.getRun(CALLER, id), await eventCount(r, id)];

      const response = await r.call('POST', path);
      expect([response.status, await json(response)]).toEqual([
        200,
        { id, status: 'completed', report: reportArtifactFixture.markdown, verificationStatus: 'verified', links: linksOf(id) },
      ]);
      expect([await r.service.getRun(CALLER, id), await eventCount(r, id)]).toEqual(before);
    });

    test('a run that is still queued keeps the request and stays queued', async () => {
      const r = rig();
      const { id } = await newRun(r);
      const response = await r.call('POST', `${runPath(id)}/actions/finalize`);
      expect(await json(response)).toEqual({ id, status: 'queued', report: null, verificationStatus: null, links: linksOf(id) });
      expect((await runOf(await r.call('GET', runPath(id)))).status).toBe('queued');
    });
  });

  describe('the cancel action', () => {
    test('stops the whole run and answers the run of the document with no phase', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      await r.service.publishEvents(id, [phase('investigating'), stats(4, 5, 6)]);
      const response = await r.call('POST', `${runPath(id)}/actions/cancel`);
      const run = await runOf(response);
      expect([response.status, run.id, run.status, run.phase, run.stopReason, run.stats]).toEqual([
        200,
        id,
        'cancelled',
        null,
        null,
        { activeBranches: 4, sourcesExamined: 5, findings: 6 },
      ]);
      // `run.terminal` is the last event of the run, and the snapshot includes it.
      const stored = await r.service.listEvents(CALLER, id, { limit: 100 });
      expect([stored.at(-1)?.type, run.eventWatermark]).toEqual(['run.terminal', stored.length]);
    });

    test('is idempotent: a repeated request answers the same body and appends no second run.terminal', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      const path = `${runPath(id)}/actions/cancel`;
      const first = await r.call('POST', path);
      const events = await eventCount(r, id);
      r.tick(60_000);
      const second = await r.call('POST', path);
      expect([second.status, await second.text()]).toEqual([200, await first.text()]);
      expect(await eventCount(r, id)).toBe(events);
      expect((await r.service.listEvents(CALLER, id, { limit: 100 })).filter((event) => event.type === 'run.terminal')).toHaveLength(1);
    });

    test('a run that stopped its research keeps the reason why it stopped', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await r.service.advanceRun(id, { to: 'researching' });
      await r.service.stopResearch(id, { reason: 'low_expected_value' });
      const run = await runOf(await r.call('POST', `${runPath(id)}/actions/cancel`));
      expect([run.status, run.stopReason]).toEqual(['cancelled', 'low_expected_value']);
    });

    test('a cancel on a run that ended in another way changes nothing', async () => {
      const r = rig();
      const { id } = await newRun(r);
      await researched(r, id);
      await completed(r, id);
      const before = await r.service.getRun(CALLER, id);
      const run = await runOf(await r.call('POST', `${runPath(id)}/actions/cancel`));
      expect([run.status, run.stopReason, await r.service.getRun(CALLER, id)]).toEqual(['completed', 'sufficient', before]);
    });
  });

  describe('the delete of a run', () => {
    test('removes an owned run and answers 204 without a body: a second delete and a read give 404', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      const response = await r.call('DELETE', path);
      expect([response.status, response.headers.get('Content-Type'), await response.text()]).toEqual([204, null, '']);
      expect([await r.store.runs.find(id), (await r.service.listRuns(CALLER)).runs]).toEqual([null, []]);

      for (const refused of [await r.call('GET', path), await r.call('DELETE', path)]) {
        expect([refused.status, (await problem(refused)).type]).toEqual([404, `${PROBLEM_TYPE}/not_found`]);
      }
    });

    test('a run of another owner gives 404 for each operation, and the run does not change', async () => {
      const r = rig();
      // The API is open, so each caller is the owner `default`. The service makes a run for another owner.
      const foreign = await r.service.createRun(OTHER, {
        topic: TOPIC,
        depth: 'quick',
        harness: { type: 'massively_parallel' },
        idempotencyKey: KEY,
      });
      const own = await newRun(r);
      const path = runPath(foreign.id);
      const operations: [method: string, suffix: string][] = [
        ['GET', ''],
        ['GET', '/report'],
        ['GET', '/sources'],
        ['GET', '/events'],
        ['POST', '/actions/finalize'],
        ['POST', '/actions/cancel'],
        ['DELETE', ''],
      ];
      for (const [method, suffix] of operations) {
        const answer = await r.call(method, `${path}${suffix}`);
        const body = await problem(answer);
        // The service writes the message: it names the run, and it does not tell which of the two causes applies.
        expect([answer.status, body.type, body.title, body.status, body.instance, body.detail], `${method} ${suffix}`).toEqual([
          404,
          `${PROBLEM_TYPE}/not_found`,
          'Not Found',
          404,
          `${path}${suffix}`,
          expect.stringContaining(`Run "${foreign.id}"`),
        ]);
        expect(Object.keys(body).sort(), `${method} ${suffix}`).toEqual(PROBLEM_MEMBERS);
      }
      expect((await r.service.getRun(OTHER, foreign.id)).id).toBe(foreign.id);
      expect((await listPage(r)).data.map(({ id }) => id)).toEqual([own.id]);
    });

    test('a path id that is too long gives 400 bad_request at runId at each operation of a run, and the stream does not open', async () => {
      const r = rig();
      await newRun(r);
      // 129 characters: one above the limit of an identifier.
      const long = `run_${'a'.repeat(125)}`;
      expect(long.length).toBe(CONTRACT_LIMITS.idChars + 1);
      const operations: [method: string, suffix: string][] = [
        ['GET', ''],
        ['DELETE', ''],
        ['GET', '/sources'],
        ['GET', '/events'],
        ['GET', '/stream'],
        ['GET', '/report'],
        ['POST', '/actions/finalize'],
        ['POST', '/actions/cancel'],
      ];
      // The adapter does not check the length of the id. The contract of the service refuses it, as it refuses a long
      // topic. The stream and the read of the report read the run first, so `getRun` refuses the id there.
      const names = ['getRun', 'deleteRun', 'listSources', 'listEvents', 'getRun', 'getRun', 'finalizeRun', 'cancelRun'];
      r.calls.length = 0;
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        for (const [method, suffix] of operations) {
          const path = `${runPath(long)}${suffix}`;
          const response = await r.call(method, path);
          const body = await problem(response);
          expect([response.status, body.type, body.path, body.detail, body.instance], `${method} ${suffix}`).toEqual([
            400,
            `${PROBLEM_TYPE}/bad_request`,
            'runId',
            expect.stringContaining('Too big'),
            path,
          ]);
        }
        expect(r.calls.map(({ method, args }) => [method, args[0], args[1]])).toEqual(
          names.map((name): [string, string, string] => [name, CALLER, long]),
        );
        // The stream read the run before it opened, and the read refused the id. So the API writes no error log.
        expect(logged).not.toHaveBeenCalled();

        // An id at the limit is valid. The service answers for the unknown run.
        const atLimit = `run_${'a'.repeat(124)}`;
        expect((await problem(await r.call('GET', runPath(atLimit)))).type).toBe(`${PROBLEM_TYPE}/not_found`);
      } finally {
        logged.mockRestore();
      }
    });

    test('the idempotency key of a deleted run is free for a new run', async () => {
      const r = rig();
      const first = await runOf(await r.create(BODY, { 'Idempotency-Key': KEY }));
      await r.call('DELETE', runPath(first.id));
      const second = await runOf(await r.create(BODY, { 'Idempotency-Key': KEY }));
      expect(second.id).not.toBe(first.id);
    });
  });

  describe('the errors of the service', () => {
    test('an error of another kind gives the 500 problem that hides the cause and logs it', async () => {
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      const api = apiWith(rig(), {
        getRun: async () => {
          throw new TypeError('postgres://user:secret@db/internal');
        },
      });
      const response = await api(new Request(`${ORIGIN}${runPath('run_001')}`));
      expect([response.status, await problem(response)]).toEqual([
        500,
        {
          type: `${PROBLEM_TYPE}/internal_error`,
          title: 'Internal Error',
          status: 500,
          detail: 'Unexpected error',
          instance: runPath('run_001'),
        },
      ]);
      expect(logged.mock.calls).toEqual([['API request failed', expect.any(TypeError)]]);
      logged.mockRestore();
    });

    test('a typed error of the service that no class of the document describes gives the same hidden 500', async () => {
      const api = apiWith(rig(), {
        listRuns: async () => {
          throw new ServiceError('unavailable', 'The store did not answer.');
        },
      });
      const response = await api(new Request(`${ORIGIN}${RUNS_PATH}`));
      expect([response.status, (await problem(response)).detail]).toEqual([500, 'Unexpected error']);
    });

    test('each code of an error of the service selects one class of the document, or the error that the response hides', () => {
      const EXPECTED: Record<ServiceErrorCode, ProblemCode | 'hidden'> = {
        invalid_request: 'bad_request',
        request_too_large: 'bad_request',
        unknown_mode: 'bad_request',
        writer_mode_unavailable: 'harness_unavailable',
        limits_below_minimum: 'bad_request',
        run_not_terminal: 'conflict',
        illegal_transition: 'hidden',
        stop_reason_required: 'hidden',
        stop_reason_set: 'hidden',
        invalid_stop_reason: 'hidden',
        invalid_ledger: 'hidden',
        invalid_plan: 'hidden',
        invalid_batch: 'hidden',
        dossier_frozen: 'hidden',
        invalid_freeze: 'hidden',
        report_refused: 'hidden',
        run_terminal: 'hidden',
        idempotency_conflict: 'conflict',
        not_found: 'not_found',
        conflict: 'conflict',
        too_large: 'bad_request',
        too_many_requests: 'too_many_requests',
        unavailable: 'hidden',
        internal_error: 'hidden',
      };
      // The table names each code that the service can make, also those that no use case makes at this revision.
      const codes = new Set<ServiceErrorCode>([
        ...Object.values(ADMISSION_ERRORS),
        // `terminal_immutable` gives an idempotent result, so it makes no error of the service.
        ...(Object.keys(RUN_RULE_OUTCOMES).filter((key) => key !== 'terminal_immutable') as ServiceErrorCode[]),
        ...Object.values(EVIDENCE_ERRORS),
        ...Object.values(STORE_ERRORS),
        'report_refused',
        'run_terminal',
        'idempotency_conflict',
        'too_many_requests',
      ]);
      expect(Object.keys(EXPECTED).sort()).toEqual([...codes].sort());

      for (const [code, expected] of Object.entries(EXPECTED) as [ServiceErrorCode, ProblemCode | 'hidden'][]) {
        const error = new ServiceError(code, 'The message of the service.');
        const selected = problemOf(error);
        if (expected === 'hidden') {
          // The error returns as it is, so the response hides it and logs it.
          expect(selected, code).toBe(error);
          continue;
        }
        expect(selected, code).toBeInstanceOf(ProblemError);
        const problem = selected as ProblemError;
        expect([problem.code, problem.status, problem.type, problem.message], code).toEqual([
          expected,
          PROBLEM_STATUS[expected],
          `${PROBLEM_TYPE}/${expected}`,
          'The message of the service.',
        ]);
      }
    });

    test('a bad request keeps the path, the minimum and the issues of its error, and the other classes add no member', () => {
      const issue = { path: 'cursor', reason: 'invalid_type' as const, message: 'Invalid input: expected object, received number' };
      const bad = problemOf(new ServiceError('invalid_request', 'The input is not valid.', { path: 'cursor', issues: [issue] })) as ProblemError;
      expect([bad.extensions, bad.message]).toEqual([
        { path: 'cursor', issues: [issue] },
        // The message of the problem is the message of the service, without a change.
        'The input is not valid.',
      ]);
      const low = problemOf(
        new ServiceError('limits_below_minimum', 'The limit is below the minimum.', { path: 'harness.maxCostUsd', minimum: 0.02 }),
      ) as ProblemError;
      expect([low.extensions, low.message]).toEqual([{ path: 'harness.maxCostUsd', minimum: 0.02 }, 'The limit is below the minimum.']);
      const unavailable = problemOf(
        new ServiceError('writer_mode_unavailable', 'The mode is not available.', { path: 'harness.reportWriterMode', issues: [issue] }),
      ) as ProblemError;
      expect([unavailable.extensions, unavailable.message]).toEqual([
        { harness: 'massively_parallel', supportedHarnesses: ['massively_parallel'] },
        'The mode is not available.',
      ]);
      for (const code of ['not_found', 'conflict', 'run_not_terminal'] as const) {
        const plain = problemOf(new ServiceError(code, 'The message.', { path: 'ignored', minimum: 1, issues: [issue] })) as ProblemError;
        expect([plain.extensions, plain.message], code).toEqual([{}, 'The message.']);
      }
      // A bad request with no issue has no member `issues`. The member is absent also when the list is empty.
      for (const issues of [undefined, []]) {
        const bare = problemOf(new ServiceError('unknown_mode', 'The mode is not known.', { issues })) as ProblemError;
        expect(bare.extensions).toStrictEqual({});
      }
    });

    test('a member of the payload of an event that its schema refuses gives 500 internal_error with the issue of the schema', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await r.service.publishEvents(id, [{ type: 'finding.removed', findingId: 'finding_old', version: 2 }]);
      await r.service.cancelRun(CALLER, id);
      const events = await r.service.listEvents(CALLER, id, { limit: 100 });
      // The service gives the reason of the end as text, and the version of a finding starts at one. A value that the
      // document refuses passes no schema, also when it comes in the envelope of its type of event.
      const cases: [type: string, corrupt: Record<string, unknown>, member: string, reason: string][] = [
        ['run.terminal', { reason: 7 }, 'reason', 'invalid_type'],
        ['finding.removed', { version: 0 }, 'version', 'too_small'],
      ];
      for (const [type, corrupt, member, reason] of cases) {
        const index = events.findIndex(({ type: name }) => name === type);
        expect(index, type).toBeGreaterThanOrEqual(0);
        const changed = events.map((event) => (event.type === type ? { ...event, ...corrupt } : event));
        const response = await apiWith(r, { listEvents: async () => changed })(new Request(`${ORIGIN}${path}/events`));
        const body = await problem(response);
        expect([response.status, body.type, body.issues], type).toEqual([
          500,
          `${PROBLEM_TYPE}/internal_error`,
          [{ path: `data[${index}].payload.${member}`, reason, message: expect.any(String) }],
        ]);
      }
    });

    test('a public response that its schema refuses gives 500 internal_error with the issues of the schema', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await researched(r, id);
      const snapshot = await r.service.getRun(CALLER, id);
      const [event] = await r.service.listEvents(CALLER, id, { limit: 1 });
      const [source] = await r.service.listSources(CALLER, id);
      const capabilities = await r.service.getCapabilities();
      type Api = (request: Request) => Promise<Response>;
      const get =
        (target: string): ((api: Api) => Promise<Response>) =>
        (api) =>
          api(new Request(`${ORIGIN}${target}`));
      const post =
        (target: string): ((api: Api) => Promise<Response>) =>
        (api) =>
          api(new Request(`${ORIGIN}${target}`, { method: 'POST' }));
      const create = (api: Api): Promise<Response> =>
        api(
          new Request(`${ORIGIN}${RUNS_PATH}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
            body: JSON.stringify(BODY),
          }),
        );
      // Each case replaces one method of the service by a result that one public schema refuses.
      const cases: [method: string, result: unknown, call: (api: Api) => Promise<Response>, instance: string, path: string, reason: string][] = [
        ['createRun', { ...snapshot, eventWatermark: -1 }, create, RUNS_PATH, 'eventWatermark', 'too_small'],
        ['getRun', { ...snapshot, status: 'paused' }, get(path), path, 'status', 'invalid_value'],
        // A snapshot without its usage is no run of the document: the adapter sends no run without it.
        ['getRun', Object.fromEntries(Object.entries(snapshot).filter(([member]) => member !== 'usage')), get(path), path, 'usage', 'invalid_type'],
        // The adapter checks the cursor before the string hides its members.
        ['listRuns', { runs: [snapshot], nextCursor: { createdAt: AT, id: 7 } }, get(RUNS_PATH), RUNS_PATH, 'nextCursor.id', 'invalid_type'],
        // The schema of a public source has no `contentRef`, and it still refuses an unsafe URI scheme.
        ['listSources', [{ ...source, url: 'javascript:alert(1)' }], get(`${path}/sources`), `${path}/sources`, 'data[0].url', 'unsafe_uri_scheme'],
        ['listEvents', [{ ...event, type: 'run.paused' }], get(`${path}/events`), `${path}/events`, 'data[0]', 'invalid_type'],
        ['getReport', { ...reportArtifactFixture, runId: id, markdown: ' ' }, get(`${path}/report`), `${path}/report`, 'report', 'blank_text'],
        ['finalizeRun', { ...snapshot, status: 'paused' }, post(`${path}/actions/finalize`), `${path}/actions/finalize`, 'status', 'invalid_value'],
        ['cancelRun', { ...snapshot, createdAt: 'yesterday' }, post(`${path}/actions/cancel`), `${path}/actions/cancel`, 'createdAt', 'invalid_format'],
        ['getCapabilities', { ...capabilities, sotaAvailable: 'yes' }, get('/v1/capabilities'), '/v1/capabilities', 'sotaAvailable', 'invalid_type'],
      ];
      for (const [method, result, call, instance, member, reason] of cases) {
        const response = await call(apiWith(r, { [method]: async () => result }));
        const body = await problem(response);
        expect([response.status, body.type, body.detail, body.instance], method).toEqual([
          500,
          `${PROBLEM_TYPE}/internal_error`,
          'A result of the service does not agree with the contract.',
          instance,
        ]);
        expect(body.issues, method).toEqual([{ path: member, reason, message: expect.any(String) }]);
      }
    });
  });

  describe('the adapter and the service', () => {
    test('the adapter refuses a request that the document refuses, before the service sees it', async () => {
      const r = rig();
      const { id } = await newRun(r);
      const path = runPath(id);
      r.calls.length = 0;
      const textBody = r.call('POST', RUNS_PATH, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: TOPIC });
      const refused: [name: string, status: number, code: string, pending: Promise<Response>][] = [
        ['limit=0', 400, 'bad_request', r.call('GET', `${RUNS_PATH}?limit=0`)],
        ['limit=101', 400, 'bad_request', r.call('GET', `${RUNS_PATH}?limit=101`)],
        ['after=-1', 400, 'bad_request', r.call('GET', `${path}/events?after=-1`)],
        ['after=soon', 400, 'bad_request', r.call('GET', `${path}/events?after=soon`)],
        ['after=1.5', 400, 'bad_request', r.call('GET', `${path}/events?after=1.5`)],
        ['a body that is not JSON', 400, 'bad_request', r.create('{')],
        ['an unknown field', 400, 'bad_request', r.create({ ...BODY, width: 2 })],
        ['no key', 400, 'bad_request', r.create(BODY, { 'Idempotency-Key': '' })],
        ['a key of seven characters', 400, 'bad_request', r.create(BODY, { 'Idempotency-Key': 'short-7' })],
        ['an unknown depth', 400, 'bad_request', r.create({ ...BODY, depth: 'fast' })],
        ['a harness that does not run here', 400, 'harness_unavailable', r.create({ topic: TOPIC })],
        ['a text body', 415, 'unsupported_media_type', textBody],
      ];
      for (const [name, status, code, pending] of refused) {
        const response = await pending;
        expect([response.status, (await problem(response)).type], name).toEqual([status, `${PROBLEM_TYPE}/${code}`]);
      }
      expect(r.calls).toEqual([]);
    });

    test('a limit of the harness that is not a positive number gives 400 bad_request that names the field, before the service sees it', async () => {
      const r = rig();
      r.calls.length = 0;
      const cases: [field: string, value: unknown, detail: string][] = [
        ['maxBranches', '5', 'harness.maxBranches must be a positive number'],
        ['maxBranches', null, 'harness.maxBranches must be a positive number'],
        ['maxBranches', 0, 'harness.maxBranches must be a positive number'],
        ['maxBranches', 1.5, 'harness.maxBranches must be an integer'],
        ['maxCostUsd', '0.5', 'harness.maxCostUsd must be a positive number'],
        ['maxCostUsd', null, 'harness.maxCostUsd must be a positive number'],
        ['maxCostUsd', 0, 'harness.maxCostUsd must be a positive number'],
      ];
      for (const [field, value, detail] of cases) {
        const response = await r.create({ topic: TOPIC, harness: { type: 'massively_parallel', [field]: value } });
        const body = await problem(response);
        expect([response.status, body.type, body.detail, 'issues' in body], `${field}: ${String(value)}`).toEqual([
          400,
          `${PROBLEM_TYPE}/bad_request`,
          detail,
          false,
        ]);
      }
      expect(r.calls).toEqual([]);
    });

    test('the adapter gives each call of the service the owner of the principal, without a change', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      r.calls.length = 0;
      for (const [method, suffix] of [
        ['GET', ''],
        ['GET', '/sources'],
        ['GET', '/events'],
        ['GET', '/report'],
        ['POST', '/actions/finalize'],
        ['POST', '/actions/cancel'],
        ['DELETE', ''],
      ] as const) {
        await r.call(method, `${path}${suffix}`);
      }
      await r.call('GET', RUNS_PATH);
      // Each use case of a client has the identity of the caller as its first argument.
      expect(r.calls.map(({ method, args }) => [method, args[0], args[1]])).toEqual([
        ['getRun', CALLER, id],
        ['listSources', CALLER, id],
        ['listEvents', CALLER, id],
        ['getRun', CALLER, id],
        ['getReport', CALLER, id],
        ['finalizeRun', CALLER, id],
        ['getReport', CALLER, id],
        ['cancelRun', CALLER, id],
        ['deleteRun', CALLER, id],
        ['listRuns', CALLER, { limit: 20 }],
      ]);
    });

    test('a deployment with an API key requires it before the service sees the request', async () => {
      const r = rig();
      const api = createApiHandler({ apiKey: 'secret-key', environment: 'test', service: r.service });
      const refused = await api(new Request(`${ORIGIN}${RUNS_PATH}`));
      expect([refused.status, r.calls]).toEqual([401, []]);
      const accepted = await api(new Request(`${ORIGIN}${RUNS_PATH}`, { headers: { Authorization: 'Bearer secret-key' } }));
      expect(accepted.status).toBe(200);
    });

    test('a topic or a key above the limit of the document and of the contract gives 400 bad_request with the issues', async () => {
      const r = rig();
      // The document and the contract have the same limits. The API does not validate the body against the document:
      // the contract of the service refuses the value above the limit.
      const topic = document.components.schemas.CreateResearchRunRequest.properties.topic;
      const key = document.components.parameters.IdempotencyKey.schema;
      expect([topic.maxLength, key.minLength, key.maxLength]).toEqual([
        CONTRACT_LIMITS.topicChars,
        CONTRACT_LIMITS.idempotencyKeyMinChars,
        CONTRACT_LIMITS.idempotencyKeyMaxChars,
      ]);
      // A topic of 4,001 characters: one above the limit.
      const response = await r.create({ ...BODY, topic: 'x'.repeat(4_001) });
      const body = await problem(response);
      expect([response.status, body.type, body.path]).toEqual([400, `${PROBLEM_TYPE}/bad_request`, 'topic']);
      expect(body.issues).toEqual([{ path: 'topic', reason: 'too_big', message: expect.any(String) }]);

      // A key of 256 characters: one above the limit.
      const longKey = await problem(
        await r.create(BODY, { 'Idempotency-Key': 'k'.repeat(CONTRACT_LIMITS.idempotencyKeyMaxChars + 1) }),
      );
      expect([longKey.type, longKey.path, longKey.issues.map(({ path, reason }: Json) => [path, reason])]).toEqual([
        `${PROBLEM_TYPE}/bad_request`,
        'idempotencyKey',
        [['idempotencyKey', 'too_big']],
      ]);

      // Two refused values: the problem names no single path, and it has the issue of each value.
      const both = await problem(
        await r.create(
          { ...BODY, topic: 'x'.repeat(CONTRACT_LIMITS.topicChars + 1) },
          { 'Idempotency-Key': 'k'.repeat(CONTRACT_LIMITS.idempotencyKeyMaxChars + 1) },
        ),
      );
      expect(['path' in both, both.issues.map(({ path }: Json) => path)]).toEqual([false, ['topic', 'idempotencyKey']]);
      expect((await r.service.listRuns(CALLER)).runs).toEqual([]);
    });
  });

  describe('the published document', () => {
    test('each success response has the status and the schema that the document names for its operation', async () => {
      const r = rig();
      const { id, path } = await newRun(r);
      await completed(r, id);
      const SCHEMAS: Record<string, z.ZodType> = {
        ResearchRun: ResearchRunSchema,
        ResearchRunList: ResearchRunListSchema,
        ResearchRunReport: ResearchRunReportSchema,
        ResearchEvents: ResearchEventsSchema,
        SourceList: SourceListSchema,
        RunCapabilities: RunCapabilitiesSchema,
      };
      const cases: [method: string, template: string, make: () => Promise<Response>][] = [
        ['GET', '/v1/capabilities', () => r.call('GET', '/v1/capabilities')],
        ['POST', RUNS_PATH, () => r.create()],
        ['GET', RUNS_PATH, () => r.call('GET', RUNS_PATH)],
        ['GET', '/v1/research-runs/{id}', () => r.call('GET', path)],
        ['GET', '/v1/research-runs/{id}/sources', () => r.call('GET', `${path}/sources`)],
        ['GET', '/v1/research-runs/{id}/events', () => r.call('GET', `${path}/events`)],
        ['GET', '/v1/research-runs/{id}/report', () => r.call('GET', `${path}/report`)],
        ['POST', '/v1/research-runs/{id}/actions/finalize', () => r.call('POST', `${path}/actions/finalize`)],
        ['POST', '/v1/research-runs/{id}/actions/cancel', () => r.call('POST', `${path}/actions/cancel`)],
        ['DELETE', '/v1/research-runs/{id}', () => r.call('DELETE', path)],
      ];
      for (const [method, template, make] of cases) {
        const operation = document.paths[template][method.toLowerCase()];
        const [status, response] = Object.entries(operation.responses).find(([code]) => code[0] === '2') as [string, Json];
        const answer = await make();
        expect([method, template, answer.status]).toEqual([method, template, Number(status)]);
        const content = response.content?.['application/json'];
        if (content === undefined) {
          // `DELETE` answers 204 without a body.
          expect([method, await answer.text()]).toEqual([method, '']);
          continue;
        }
        const name = content.schema.$ref.split('/').pop();
        expect(Object.keys(SCHEMAS), `${method} ${template}`).toContain(name);
        const text = await answer.clone().text();
        expect(() => parseContract(SCHEMAS[name], JSON.parse(text)), `${method} ${template}`).not.toThrow();
      }
    });

    test('each problem has the status, the type and the members that the document declares for its class', async () => {
      const defaultOnly = rig(DEFAULT_ONLY);
      const r = rig();
      // The key already made a run, so the same key with another body gives a conflict.
      await r.create(BODY, { 'Idempotency-Key': KEY });
      const cases: [code: ProblemCode, instance: string, make: () => Promise<Response>][] = [
        ['bad_request', RUNS_PATH, () => r.call('GET', `${RUNS_PATH}?limit=0`)],
        ['bad_request', RUNS_PATH, () => r.create({ ...BODY, harness: { type: 'massively_parallel', maxCostUsd: 0.001 } })],
        ['harness_unavailable', RUNS_PATH, () => defaultOnly.create({ ...BODY, harness: { type: 'massively_parallel', reportWriterMode: 'sota' } })],
        ['harness_unavailable', RUNS_PATH, () => r.create({ topic: TOPIC })],
        ['not_found', runPath('run_unknown'), () => r.call('GET', runPath('run_unknown'))],
        ['conflict', RUNS_PATH, () => r.create({ ...BODY, topic: 'Another question.' }, { 'Idempotency-Key': KEY })],
        [
          'internal_error',
          '/v1/capabilities',
          () => apiWith(r, { getCapabilities: async () => ({ ...CONFIGURATION }) })(new Request(`${ORIGIN}/v1/capabilities`)),
        ],
      ];
      const nameOf = (code: string): string => `${code[0].toUpperCase()}${code.slice(1).replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase())}Problem`;
      for (const [code, instance, make] of cases) {
        const response = await make();
        const body = await problem(response);
        const members = document.components.schemas[nameOf(code)].allOf[1];
        // The status, the type, the title and the instance are those of the class in the document.
        expect([response.status, body.type, body.title, body.status, body.instance], `${instance} ${code}`).toEqual([
          PROBLEM_STATUS[code],
          members.properties.type.const,
          members.properties.title.const,
          members.properties.status.const,
          instance,
        ]);
        // Each member of the body is a member of RFC 9457, or a member that the document declares for the class.
        const declared = [...PROBLEM_MEMBERS, ...Object.keys(members.properties)];
        expect(Object.keys(body).filter((member) => !declared.includes(member)), `${instance} ${code}`).toEqual([]);
        // Each member that the document requires for the class is in the body.
        for (const member of members.required ?? []) expect(Object.keys(body), `${instance} ${code}`).toContain(member);
      }
      // The document declares the members that the adapter adds.
      expect(Object.keys(document.components.schemas.BadRequestProblem.allOf[1].properties).sort()).toEqual(
        ['issues', 'minimum', 'path', 'status', 'title', 'type'].sort(),
      );
      expect(Object.keys(document.components.schemas.InternalErrorProblem.allOf[1].properties).sort()).toEqual(
        ['issues', 'status', 'title', 'type'].sort(),
      );
      expect(document.components.schemas.HarnessUnavailableProblem.allOf[1].required).toEqual(['harness', 'supportedHarnesses']);
    });
  });

  describe('without a research service', () => {
    test('each operation of a run answers 500 internal_error after the checks of its request', async () => {
      const api = createApiHandler({ apiKey: null, environment: 'test' });
      const path = runPath('run_001');
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const cases: [name: string, make: () => Promise<Response>][] = [
          [
            'createRun',
            () =>
              api(
                new Request(`${ORIGIN}${RUNS_PATH}`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
                  body: JSON.stringify(BODY),
                }),
              ),
          ],
          // The cursor has the shape of a cursor of this API, so the checks of the request accept it.
          [
            'listRuns',
            () =>
              api(
                new Request(
                  `${ORIGIN}${RUNS_PATH}?limit=20&cursor=${Buffer.from(JSON.stringify({ createdAt: AT, id: 'run_001' }), 'utf8').toString('base64url')}`,
                ),
              ),
          ],
          ['getRun', () => api(new Request(`${ORIGIN}${path}`))],
          ['deleteRun', () => api(new Request(`${ORIGIN}${path}`, { method: 'DELETE' }))],
          ['listSources', () => api(new Request(`${ORIGIN}${path}/sources`))],
          ['listEvents', () => api(new Request(`${ORIGIN}${path}/events?after=1&limit=5`))],
          ['streamRunEvents', () => api(new Request(`${ORIGIN}${path}/stream`))],
          ['getReport', () => api(new Request(`${ORIGIN}${path}/report`))],
          ['finalizeRun', () => api(new Request(`${ORIGIN}${path}/actions/finalize`, { method: 'POST' }))],
          ['cancelRun', () => api(new Request(`${ORIGIN}${path}/actions/cancel`, { method: 'POST' }))],
        ];
        for (const [name, make] of cases) {
          const response = await make();
          const body = await problem(response);
          expect([response.status, body.type, body.detail], name).toEqual([
            500,
            `${PROBLEM_TYPE}/internal_error`,
            'This API has no research service.',
          ]);
          expect(Object.keys(body).sort(), name).toEqual(PROBLEM_MEMBERS);
        }
        // The answer is a problem of the contract. It is not an unexpected error, so the API writes no error log.
        expect(logged).not.toHaveBeenCalled();

        // The checks of the adapter come first. Each refusal has its problem, and the stream does not open.
        const refused: [name: string, request: Request, detail: unknown, path: string][] = [
          ['the limit of a page', new Request(`${ORIGIN}${RUNS_PATH}?limit=0`), 'limit must be an integer between 1 and 100', 'limit'],
          [
            'a body that is not JSON',
            new Request(`${ORIGIN}${RUNS_PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY }, body: '{' }),
            expect.any(String),
            'absent',
          ],
          [
            'no Idempotency-Key',
            new Request(`${ORIGIN}${RUNS_PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(BODY) }),
            expect.any(String),
            'idempotencyKey',
          ],
          ['the cursor at the stream', new Request(`${ORIGIN}${path}/stream?after=-1`), 'after must be a non-negative integer', 'after'],
          [
            'Last-Event-ID at the stream',
            new Request(`${ORIGIN}${path}/stream`, { headers: { 'Last-Event-ID': 'x' } }),
            'Last-Event-ID must be a non-negative integer',
            'lastEventId',
          ],
        ];
        for (const [name, request, detail, member] of refused) {
          const response = await api(request);
          const body = await problem(response);
          expect([response.status, body.type, body.detail, 'path' in body ? body.path : 'absent'], name).toEqual([
            400,
            `${PROBLEM_TYPE}/bad_request`,
            detail,
            member,
          ]);
        }
      } finally {
        logged.mockRestore();
      }
    });
  });

  describe('over a socket', () => {
    test('the responses on the wire are those of the handler: create, read, follow the events, read the report, delete', async () => {
      const r = rig();
      // Port 0 puts the socket on a free port of the loopback address.
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: r.api });
      try {
        const origin = `http://127.0.0.1:${server.port}`;
        const created = await fetch(`${origin}${RUNS_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': KEY },
          body: JSON.stringify(BODY),
        });
        const run: ApiResearchRun = await created.json();
        expect([created.status, created.headers.get('Location'), created.headers.get('Retry-After')]).toEqual([202, run.links.self, '5']);

        await researched(r, run.id);
        await r.service.publishEvents(run.id, [phase('investigating'), stats(4, 5, 6)]);
        await completed(r, run.id);

        const events = await fetch(`${origin}${run.links.events}?after=0&limit=100`);
        const page: ApiResearchEvent[] = (await events.json()).data;
        expect(page.at(-1)).toMatchObject({ type: 'run.terminal', payload: { status: 'completed' } });
        const read = await fetch(`${origin}${run.links.self}`);
        expect([(await read.json()).status, read.headers.get('Content-Type')]).toEqual(['completed', 'application/json;charset=utf-8']);
        const report = await fetch(`${origin}${run.links.report}`);
        expect([report.status, (await report.json()).verificationStatus]).toEqual([200, 'verified']);

        const deleted = await fetch(`${origin}${run.links.self}`, { method: 'DELETE' });
        expect([deleted.status, await deleted.text()]).toEqual([204, '']);
        const missing = await fetch(`${origin}${run.links.report}`);
        expect([missing.status, missing.headers.get('Content-Type'), (await missing.json()).type]).toEqual([
          404,
          PROBLEM_MEDIA_TYPE,
          `${PROBLEM_TYPE}/not_found`,
        ]);
      } finally {
        server.stop(true);
      }
    });
  });
});

/**
 * The store of PostgreSQL refuses some strings of a client. Each test of this block runs on a private PostgreSQL
 * database, because the in-memory adapters above keep each of these strings.
 */
describe('a string of a client that PostgreSQL cannot keep', () => {
  const SLOW = 60_000;
  const SETUP = 180_000;
  /** The time limit of a test or of a hook with `statements` statements which create or drop a database. `tests/persistence.test.ts` has the cause. */
  const limitFor = (statements: number): number => SLOW + statements * STALL_MS;
  let database: PrivateDatabase;
  let pool: Pool;

  /** Builds again the pool from `next`. A hook of the repair calls it with a database on a new cluster. */
  async function open(next: PrivateDatabase): Promise<void> {
    // The cluster of the database before stopped, so nobody waits for the end of its pool.
    void pool?.end().catch(() => undefined);
    database = next;
    pool = repair.pool({ connectionString: database.url, max: 4 });
    await migrate(pool);
  }

  const repair = repairAfterALimit({ current: () => database, rebuild: open, rebuildMs: SETUP });

  // Two statements: `create database`, and the `drop database` of a database that an interrupted run left.
  beforeAll(async () => {
    await open(await createPrivateDatabase({ suffix: 'api_http' }));
  }, SETUP + 2 * STALL_MS);

  // One statement: `drop database if exists` at `close`.
  afterAll(async () => {
    await pool?.end();
    await database?.close();
  }, SETUP + STALL_MS);

  /** The API on the research service on PostgreSQL. Each test calls it inside the test, so a hook that failed fails that test with its cause. */
  const apiOn = (): ((request: Request) => Promise<Response>) =>
    createApiHandler({
      apiKey: null,
      environment: 'test',
      service: createResearchService({ store: PostgresRunStore.open(pool), configuration: CONFIGURATION }),
    });
  const create = (api: (request: Request) => Promise<Response>, body: string, key = KEY): Promise<Response> =>
    api(
      new Request(`${ORIGIN}${RUNS_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body,
      }),
    );
  const runCount = async (): Promise<number> =>
    (await pool.query<{ count: number }>('select count(*)::int as count from research_runs')).rows[0].count;

  describe('U+0000', () => {
    test('in a topic gives 400 bad_request at topic, no error log and no row of the run', async () => {
      const api = apiOn();
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const before = await runCount();
        // The body of the review, and a topic that has no other character.
        for (const body of ['{"topic":"A\\u0000B","harness":{"type":"massively_parallel"}}', '{"topic":"\\u0000","harness":{"type":"massively_parallel"}}']) {
          const response = await create(api, body);
          expect([response.status, await problem(response)], body).toEqual([400, UNSTORABLE_TOPIC]);
        }
        // PostgreSQL refuses U+0000 with the code 22021. The adapter refuses the request first, so the API writes no
        // error log and the store gets no value.
        expect(logged).not.toHaveBeenCalled();
        expect(await runCount()).toBe(before);
        // No idempotency key stayed, so the same key with a topic that the store keeps makes a run.
        expect((await create(api, JSON.stringify(BODY))).status).toBe(202);
        expect(await runCount()).toBe(before + 1);
      } finally {
        logged.mockRestore();
      }
    }, limitFor(0));

    test('in the id of a cursor gives 400 bad_request at cursor and no error log', async () => {
      const api = apiOn();
      const logged = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const json = '{"createdAt":"2026-11-30T00:00:00.000Z","id":"a\\u0000b"}';
        const response = await api(new Request(`${ORIGIN}${RUNS_PATH}?cursor=${Buffer.from(json, 'utf8').toString('base64url')}`));
        expect([response.status, await problem(response)]).toEqual([400, UNSTORABLE_CURSOR]);
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    }, limitFor(0));
  });

  test('a lone surrogate in a topic gives 400 bad_request at topic and no row: the store writes U+FFFD in its place', async () => {
    const api = apiOn();
    const before = await runCount();
    const response = await create(api, '{"topic":"A\\ud800B","harness":{"type":"massively_parallel"}}');
    expect([response.status, await problem(response)]).toEqual([400, UNSTORABLE_TOPIC]);
    expect(await runCount()).toBe(before);
  }, limitFor(0));

  test('another control character and an emoji come back in the topic as the client sent them', async () => {
    const api = apiOn();
    const topics = ['A\u0001B', 'A\u007fB', 'A😀B'];
    const stored: string[] = [];

    for (const [index, topic] of topics.entries()) {
      const response = await create(api, JSON.stringify({ ...BODY, topic }), `idempotency-key-pg-${index}`);
      expect(response.status, JSON.stringify(topic)).toBe(202);
      const run = await runOf(response);
      stored.push((await json(await api(new Request(`${ORIGIN}${runPath(run.id)}`)))).topic);
    }
    expect(stored).toEqual(topics);
  }, limitFor(0));
});
