import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SourceSnapshot } from '../src/research/evidence/index';
import type { ContractIssueReason } from '../src/service/validation/errors';
import { parseContract, safeParseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import { SourceUrlSchema } from '../src/service/validation/primitives';
import { SOURCE_CAPTURE_TYPES, SOURCE_PROVIDERS, SourceSnapshotSchema } from '../src/service/validation/schemas';
import {
  CALL_CONTEXT_IDENTIFIERS,
  DEFAULT_FIXTURE_SET,
  FIXTURE_MODE_LABEL,
  FIXTURE_PRICES,
  FIXTURE_TIME_MS,
  FixtureModeRefusedError,
  InMemoryProviderAttemptLedger,
  ProviderError,
  canonicalizeUrl,
  containsText,
  contentHashOf,
  countWords,
  createCallContext,
  createFixtureProviders,
  createLocalCorpusSearchProvider,
  createProviderCaller,
  createSourceSnapshot,
  excerptSnapshotOf,
  isSourceUrl,
  loadFixtureSet,
  matchKey,
  microUsdToUsd,
  PROVIDER_LIMITS,
  settleCharge,
  snippetOf,
  sourceUrlProblem,
  termsOf,
  toProviderError,
  usageSummaryOf,
  usageTotalsOf,
  usdToMicroUsd,
  wordsOf,
  type AttemptOutcome,
  type AttemptStart,
  type CallContext,
  type DecisionProvider,
  type FixtureCaseInput,
  type FixtureProviders,
  type FixtureProvidersOptions,
  type FixtureSetInput,
  type LocalCorpusSearchProvider,
  type ProviderAnswer,
  type ProviderAttempt,
  type ProviderAttemptLedger,
  type ProviderCallSpec,
  type ProviderErrorCode,
  type ProviderOperation,
  type ResearchModel,
  type SearchProvider,
} from '../src/providers/index';

const RUN_ID = 'run_providers_test';
const ENVIRONMENT = 'test';
const SITE = { provider: 'fixture', operation: 'search' } as const;
const CORPUS_FILE = join(import.meta.dir, 'fixtures', 'providers', 'local-corpus.json');
const PROVIDERS_DIR = join(import.meta.dir, '..', 'src', 'providers');
const FIXTURE_URL = 'https://fixture.example.org/cost-model';
const CORPUS_URL = 'https://corpus.example.org/guides/decoding-basics';
const UNKNOWN_QUESTION = 'Which lantern holds the tide gauge of the north basin?';
const ALL_FIXTURE_URLS: string[] = DEFAULT_FIXTURE_SET.documents.map((document) => document.url);
const OVERLONG = (limit: number): string => 'x'.repeat(limit + 1);

// The links that a source of the contract can never have (spec.md §13.4 and the repair of T017).
const UNSAFE_LINKS: readonly [string, string, ContractIssueReason][] = [
  ['a relative path', '/report-1', 'invalid_url'],
  ['a path without a leading slash', 'report-1.html', 'invalid_url'],
  ['a file URL', 'file:///report-1', 'unsafe_uri_scheme'],
  ['a URL with a user name and a password', 'https://reader:secret@fixture.example.org/report-1', 'url_with_credentials'],
  ['a URL with a user name', 'https://reader@fixture.example.org/report-1', 'url_with_credentials'],
  ['a URL whose host is a user name', 'https://fixture.example.org@evil.example/report-1', 'url_with_credentials'],
  ['a scheme-relative URL', '//fixture.example.org/report-1', 'invalid_url'],
  ['a URL without a scheme', 'fixture.example.org/report-1', 'invalid_url'],
  ['an ftp URL', 'ftp://fixture.example.org/report-1', 'unsafe_uri_scheme'],
  ['a javascript URL', 'javascript:alert(1)', 'unsafe_uri_scheme'],
  ['a data URL', 'data:text/html,report-1', 'unsafe_uri_scheme'],
  ['a URL with whitespace', 'https://fixture.example.org/report 1', 'invalid_url'],
  ['a URL with an invisible character', 'https://fixture.example.org/report-1\u200b', 'invalid_url'],
];

function SIGNAL(): AbortSignal {
  return new AbortController().signal;
}

function context(overrides: Partial<CallContext> = {}): CallContext {
  return {
    runId: RUN_ID,
    taskId: 'task_1',
    traceId: 'trace_1',
    deadlineMs: FIXTURE_TIME_MS + 60_000,
    reservationId: 'reservation_1',
    signal: SIGNAL(),
    ...overrides,
  };
}

/** The error of a call that must fail. The call must throw a `ProviderError` and no other error. */
async function rejectionOf(call: () => unknown): Promise<ProviderError> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      throw new Error(`The adapter threw ${String(error)} and not a ProviderError.`, { cause: error });
    }
    return error;
  }
  throw new Error('The call gave a result and no error.');
}

/** The value as plain data: no frozen object and no absent member. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value === undefined ? null : value)) as T;
}

/** A count of words that does not use the code of the adapters: a run of ASCII letters or a run of ASCII digits. */
function asciiWords(text: string): number {
  const runs = (piece: string): number => (piece.match(/[A-Za-z]+|[0-9]+/g) ?? []).length;
  return text.split(/[^A-Za-z0-9]+/).reduce((count, piece) => count + runs(piece), 0);
}

function fixtureCase(kind: FixtureCaseInput['kind']): FixtureCaseInput {
  const entry = DEFAULT_FIXTURE_SET.cases.find((candidate) => candidate.kind === kind);
  if (entry === undefined) throw new Error(`The default fixture set has no case of the kind ${kind}.`);
  return entry;
}

/** A copy of the default fixture set with one change. */
function changedSet(change: (set: FixtureSetInput) => void): FixtureSetInput {
  const set = structuredClone(DEFAULT_FIXTURE_SET);
  change(set);
  return set;
}

function corpusDocuments(): unknown[] {
  return JSON.parse(readFileSync(CORPUS_FILE, 'utf8')) as unknown[];
}

function corpus(options: { documents?: readonly unknown[]; ledger?: ProviderAttemptLedger } = {}): LocalCorpusSearchProvider {
  return createLocalCorpusSearchProvider({
    documents: options.documents ?? corpusDocuments(),
    now: () => FIXTURE_TIME_MS,
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
  });
}

function attemptOf(overrides: Partial<ProviderAttempt> = {}): ProviderAttempt {
  return {
    id: 'att_1',
    runId: RUN_ID,
    taskId: 'task_1',
    traceId: 'trace_1',
    reservationId: 'reservation_1',
    provider: 'probe',
    operation: 'search',
    startedAtMs: 0,
    deadlineMs: 100,
    timeoutMs: 100,
    reservation: { costMicroUsd: 100, requests: 1 },
    status: 'succeeded',
    ...overrides,
  };
}

function snapshotFixture(overrides: Partial<SourceSnapshot> = {}): SourceSnapshot {
  return {
    id: 'src_000000000000000000000000',
    runId: RUN_ID,
    url: FIXTURE_URL,
    canonicalUrl: FIXTURE_URL,
    title: 'Illustrative cost model of a deep research run',
    retrievedAt: '2026-11-27T12:00:00.000Z',
    provider: 'fixture',
    captureType: 'search_excerpt',
    contentHash: contentHashOf('A quote of the source.'),
    contentRef: 'fixture/src_000000000000000000000000',
    ...overrides,
  };
}

/** A ledger that records the order of its calls and that can fail on demand. */
class ProbeLedger implements ProviderAttemptLedger {
  readonly events: string[] = [];
  failStart = false;
  failFinish = false;
  onStart: (() => void) | undefined;
  /** When it is set, `finishAttempt` waits for this promise before it records the outcome. */
  finishGate: Promise<void> | undefined;
  private readonly base = new InMemoryProviderAttemptLedger();

  async startAttempt(input: AttemptStart): Promise<ProviderAttempt> {
    this.events.push('start');
    if (this.failStart) throw new Error('The ledger is offline.');
    this.onStart?.();
    return this.base.startAttempt(input);
  }

  async finishAttempt(id: string, outcome: AttemptOutcome): Promise<ProviderAttempt> {
    this.events.push(`finish:${id}:${outcome.status}`);
    if (this.failFinish) throw new Error('The ledger is offline.');
    if (this.finishGate !== undefined) await this.finishGate;
    return this.base.finishAttempt(id, outcome);
  }

  async getAttempt(id: string): Promise<ProviderAttempt | null> {
    return this.base.getAttempt(id);
  }

  async listAttempts(runId: string): Promise<ProviderAttempt[]> {
    return this.base.listAttempts(runId);
  }

  async summarize(runId: string) {
    return this.base.summarize(runId);
  }
}

/** A provider call that gives no answer until its signal fires. */
function noAnswer(onSignal: () => void = () => undefined): (signal: AbortSignal) => Promise<ProviderAnswer<never>> {
  return (signal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          onSignal();
          reject(new ProviderError('cancelled', { ...SITE, message: 'The signal ended the call.' }));
        },
        { once: true },
      );
    });
}

// One call of an adapter: its valid request, its bad requests and the way to run it.
interface AdapterCall {
  readonly name: string;
  readonly operation: ProviderOperation;
  readonly request: unknown;
  readonly badRequests: readonly [string, unknown][];
  readonly run: (request: unknown, context: CallContext) => Promise<unknown>;
  readonly ledger: ProviderAttemptLedger;
}

const BAD_SEARCH_REQUESTS: readonly [string, unknown][] = [
  ['undefined', undefined],
  ['null', null],
  ['a list', []],
  ['text', 'cost model'],
  ['an object without a query', {}],
  ['a blank query', { query: '   ' }],
  ['a query that is a number', { query: 7 }],
  ['a query above the limit of characters', { query: OVERLONG(PROVIDER_LIMITS.queryChars) }],
  ['a maximum of zero results', { query: 'cost', maxResults: 0 }],
  ['a maximum above the limit of results', { query: 'cost', maxResults: PROVIDER_LIMITS.maxResults + 1 }],
  ['a maximum that is not an integer', { query: 'cost', maxResults: 2.5 }],
  ['a maximum that is text', { query: 'cost', maxResults: '5' }],
  ['an unknown mode', { query: 'cost', mode: 'slow' }],
];

function badExtractRequests(url: string): readonly [string, unknown][] {
  return [
    ['undefined', undefined],
    ['an object without links', {}],
    ['no link', { urls: [] }],
    ['one link instead of a list', { urls: url }],
    ['a link that is a number', { urls: [7] }],
    ['a blank link', { urls: ['   '] }],
    ['a number of links above the limit', { urls: Array.from({ length: PROVIDER_LIMITS.urlsPerExtract + 1 }, () => url) }],
    ...UNSAFE_LINKS.map(([label, link]): [string, unknown] => [`a request with ${label}`, { urls: [url, link] }]),
  ];
}

function fixtureCalls(fixture: FixtureProviders): AdapterCall[] {
  const answerable = fixture.questionOf('answerable') as string;
  const extraction = { question: answerable, objective: 'Find the cost shares.', sources: [] };
  const stored = fixtureCase('answerable').classifications[0];
  const judgment = { claim: 'Only a billable API call spends money.', passage: 'Only a billable API call spends money.' };
  const scoring = { prompt: 'How important is the gap?', candidate: 'rq-cost-shares' };
  const branch = { objective: 'Find the shares of retrieval in the cost of a research run.', contextSummary: 'A summary of the branch.' };
  const calls: AdapterCall[] = [
    {
      name: 'search',
      operation: 'search',
      request: { query: 'search pricing' },
      badRequests: BAD_SEARCH_REQUESTS,
      run: (request, callContext) => fixture.search.search(request as never, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'extract content',
      operation: 'extract',
      request: { urls: [FIXTURE_URL] },
      badRequests: badExtractRequests(FIXTURE_URL),
      run: (request, callContext) => fixture.search.extract(request as never, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'plan',
      operation: 'plan',
      request: answerable,
      badRequests: [
        ['undefined', undefined],
        ['null', null],
        ['a number', 7],
        ['a list', ['a question']],
        ['blank text', '  \t '],
        ['a question above the limit of characters', OVERLONG(CONTRACT_LIMITS.topicChars)],
      ],
      run: (request, callContext) => fixture.research.plan(request as string, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'extract claims',
      operation: 'extract_claims',
      request: extraction,
      badRequests: [
        ['undefined', undefined],
        ['an object without sources', { question: 'q', objective: 'o' }],
        ['a blank question', { ...extraction, question: ' ' }],
        ['a blank objective', { ...extraction, objective: '' }],
        ['sources that are text', { ...extraction, sources: 'none' }],
        ['a number of sources above the limit', { ...extraction, sources: Array.from({ length: PROVIDER_LIMITS.sourcesPerExtraction + 1 }, (_, index) => snapshotFixture({ id: `src_${String(index).padStart(24, '0')}` })) }],
        ['a source that is an empty object', { ...extraction, sources: [{}] }],
        ['a source with an unknown member', { ...extraction, sources: [{ ...snapshotFixture(), extra: true }] }],
        ['a source with a relative link', { ...extraction, sources: [{ ...snapshotFixture(), url: '/report-1' }] }],
        ['a source with a file link', { ...extraction, sources: [{ ...snapshotFixture(), url: 'file:///report-1' }] }],
        ['a source with credentials in its link', { ...extraction, sources: [{ ...snapshotFixture(), url: 'https://reader:secret@fixture.example.org/report-1' }] }],
        ['two sources with one identifier', { ...extraction, sources: [snapshotFixture(), snapshotFixture()] }],
      ],
      run: (request, callContext) => fixture.research.extract(request as never, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'analyze',
      operation: 'analyze',
      request: branch,
      badRequests: [
        ['undefined', undefined],
        ['an object without an objective', { contextSummary: 's' }],
        ['a blank objective', { objective: ' ', contextSummary: 's' }],
        ['a blank summary', { objective: 'o', contextSummary: ' ' }],
        ['an objective above the limit of characters', { objective: OVERLONG(PROVIDER_LIMITS.objectiveChars), contextSummary: 's' }],
        ['a summary above the limit of characters', { objective: 'o', contextSummary: OVERLONG(PROVIDER_LIMITS.contextSummaryChars) }],
      ],
      run: (request, callContext) => fixture.research.analyze(request as never, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'classify',
      operation: 'classify',
      request: { text: stored.text, labels: stored.labels },
      badRequests: [
        ['undefined', undefined],
        ['an object without labels', { text: 't' }],
        ['a blank text', { text: '', labels: ['a'] }],
        ['no label', { text: 't', labels: [] }],
        ['a label that is a number', { text: 't', labels: [1] }],
        ['a blank label', { text: 't', labels: [' '] }],
        ['a number of labels above the limit', { text: 't', labels: Array.from({ length: PROVIDER_LIMITS.labelsPerClassification + 1 }, () => 'a label') }],
        ['a label above the limit of characters', { text: 't', labels: [OVERLONG(CONTRACT_LIMITS.labelChars)] }],
        ['text above the limit of characters', { text: OVERLONG(PROVIDER_LIMITS.classificationTextChars), labels: ['a'] }],
      ],
      run: (request, callContext) => fixture.decisions.classify(request as never, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'judge',
      operation: 'judge',
      request: judgment,
      badRequests: [
        ['undefined', undefined],
        ['an object without a passage', { claim: 'c' }],
        ['a blank claim', { claim: '', passage: 'p' }],
        ['a blank passage', { claim: 'c', passage: '' }],
        ['a claim above the limit of characters', { claim: OVERLONG(PROVIDER_LIMITS.claimChars), passage: 'p' }],
        ['a passage above the limit of characters', { claim: 'c', passage: OVERLONG(PROVIDER_LIMITS.passageChars) }],
      ],
      run: (request, callContext) => fixture.decisions.judge(request as never, callContext),
      ledger: fixture.ledger,
    },
    {
      name: 'score',
      operation: 'score',
      request: scoring,
      badRequests: [
        ['undefined', undefined],
        ['an object without a candidate', { prompt: 'p' }],
        ['a blank prompt', { prompt: '', candidate: 'c' }],
        ['a blank candidate', { prompt: 'p', candidate: ' ' }],
        ['a prompt above the limit of characters', { prompt: OVERLONG(CONTRACT_LIMITS.topicChars), candidate: 'c' }],
        ['a candidate above the limit of characters', { prompt: 'p', candidate: OVERLONG(PROVIDER_LIMITS.passageChars) }],
      ],
      run: (request, callContext) => fixture.decisions.score(request as never, callContext),
      ledger: fixture.ledger,
    },
  ];
  return calls;
}

function corpusCalls(provider: LocalCorpusSearchProvider): AdapterCall[] {
  const extract = provider.extract as (request: unknown, callContext: CallContext) => Promise<unknown>;
  return [
    {
      name: 'search',
      operation: 'search',
      request: { query: 'decoding' },
      badRequests: BAD_SEARCH_REQUESTS,
      run: (request, callContext) => provider.search(request as never, callContext),
      ledger: provider.ledger,
    },
    {
      name: 'extract content',
      operation: 'extract',
      request: { urls: [CORPUS_URL] },
      badRequests: badExtractRequests(CORPUS_URL),
      run: (request, callContext) => extract(request, callContext),
      ledger: provider.ledger,
    },
  ];
}

interface Family {
  readonly name: string;
  readonly calls: () => AdapterCall[];
}

const FAMILIES: readonly Family[] = [
  { name: 'fixture adapter', calls: () => fixtureCalls(createFixtureProviders({ environment: ENVIRONMENT })) },
  { name: 'local corpus adapter', calls: () => corpusCalls(corpus({ documents: [] })) },
];

describe('provider adapters', () => {
  describe('CallContext', () => {
    test('has the deadline, the cancellation signal, the trace, run and task identifiers and the reservation handle', () => {
      expect([...CALL_CONTEXT_IDENTIFIERS]).toEqual(['runId', 'taskId', 'traceId', 'reservationId']);
      const signal = SIGNAL();
      const given: Record<string, unknown> = { ...context(), signal, extra: 'dropped' };
      const checked = createCallContext(given as unknown as CallContext, SITE);
      expect(checked).toEqual({
        runId: RUN_ID,
        taskId: 'task_1',
        traceId: 'trace_1',
        deadlineMs: FIXTURE_TIME_MS + 60_000,
        reservationId: 'reservation_1',
        signal,
      });
      expect(Object.keys(checked).sort()).toEqual(['deadlineMs', 'reservationId', 'runId', 'signal', 'taskId', 'traceId']);
      expect(Object.isFrozen(checked)).toBe(true);
    });

    const NOT_CONTEXTS: readonly [string, unknown][] = [
      ['undefined', undefined],
      ['null', null],
      ['a list', []],
      ['text', 'context'],
    ];
    // [label, the change, the member that the error names]
    const BAD_MEMBERS: readonly [string, Partial<CallContext>, string][] = [
      ['no runId', { runId: undefined }, 'CallContext.runId'],
      ['no taskId', { taskId: undefined }, 'CallContext.taskId'],
      ['no traceId', { traceId: undefined }, 'CallContext.traceId'],
      ['no reservation handle', { reservationId: undefined }, 'CallContext.reservationId'],
      ['no deadline', { deadlineMs: undefined }, 'CallContext.deadlineMs'],
      ['no signal', { signal: undefined }, 'CallContext.signal'],
      ['a blank runId', { runId: '  ' }, 'CallContext.runId'],
      ['a blank taskId', { taskId: '\t' }, 'CallContext.taskId'],
      ['a blank traceId', { traceId: '' }, 'CallContext.traceId'],
      ['a blank reservation handle', { reservationId: ' ' }, 'CallContext.reservationId'],
      ['a runId that is a number', { runId: 7 as unknown as string }, 'CallContext.runId'],
      ['a runId above 128 characters', { runId: OVERLONG(CONTRACT_LIMITS.idChars) }, 'CallContext.runId'],
      ['a reservation handle above 128 characters', { reservationId: OVERLONG(CONTRACT_LIMITS.idChars) }, 'CallContext.reservationId'],
      ['a deadline of zero', { deadlineMs: 0 }, 'CallContext.deadlineMs'],
      ['a negative deadline', { deadlineMs: -1 }, 'CallContext.deadlineMs'],
      ['a deadline that is not an integer', { deadlineMs: 1.5 }, 'CallContext.deadlineMs'],
      ['a deadline that is text', { deadlineMs: 'soon' as unknown as number }, 'CallContext.deadlineMs'],
      ['a deadline that is not finite', { deadlineMs: Infinity }, 'CallContext.deadlineMs'],
      ['a deadline above the safe range', { deadlineMs: 2 ** 53 }, 'CallContext.deadlineMs'],
      ['a signal that is an object', { signal: {} as unknown as AbortSignal }, 'CallContext.signal'],
      ['a signal that is a function', { signal: (() => undefined) as unknown as AbortSignal }, 'CallContext.signal'],
    ];

    for (const family of FAMILIES) {
      for (const [label, bad] of NOT_CONTEXTS) {
        test(`${family.name}: each call refuses a context that is ${label}`, async () => {
          for (const entry of family.calls()) {
            const error = await rejectionOf(() => entry.run(entry.request, bad as CallContext));
            expect([entry.name, error.code, error.sent]).toEqual([entry.name, 'invalid_context', false]);
            expect(await entry.ledger.listAttempts(RUN_ID)).toEqual([]);
          }
        });
      }
      for (const [label, override, detail] of BAD_MEMBERS) {
        test(`${family.name}: each call refuses a context with ${label}`, async () => {
          for (const entry of family.calls()) {
            const error = await rejectionOf(() => entry.run(entry.request, context(override)));
            expect([entry.name, error.code, error.sent, error.detail]).toEqual([entry.name, 'invalid_context', false, detail]);
            expect(error.operation).toBe(entry.operation);
            expect(await entry.ledger.listAttempts(RUN_ID)).toEqual([]);
          }
        });
      }
    }

    test('each call checks the context before its request', async () => {
      for (const family of FAMILIES) {
        for (const entry of family.calls()) {
          // The request and the context are both not valid. The error is about the context.
          const absent = await rejectionOf(() => entry.run(undefined, undefined as unknown as CallContext));
          expect([family.name, entry.name, absent.code, absent.detail]).toEqual([family.name, entry.name, 'invalid_context', 'CallContext']);
          const late = await rejectionOf(() => entry.run(undefined, context({ deadlineMs: 0 })));
          expect([family.name, entry.name, late.code, late.detail]).toEqual([family.name, entry.name, 'invalid_context', 'CallContext.deadlineMs']);
          expect(await entry.ledger.listAttempts(RUN_ID)).toEqual([]);
        }
      }
    });

    test('the provider caller refuses a context that is not valid before the ledger records anything', async () => {
      const SPEC: ProviderCallSpec = Object.freeze({ provider: 'probe', operation: 'search', reservation: Object.freeze({ costMicroUsd: 40, requests: 1 }) });
      const ledger = new ProbeLedger();
      let sends = 0;
      const caller = createProviderCaller({ ledger, now: () => 1_000 });
      const send = async (): Promise<ProviderAnswer<number>> => {
        sends += 1;
        return { value: 1 };
      };
      for (const [label, bad] of NOT_CONTEXTS) {
        const error = await rejectionOf(() => caller(bad as CallContext, SPEC, send));
        expect([label, error.code, error.detail, error.provider, error.operation, error.sent]).toEqual([label, 'invalid_context', 'CallContext', 'probe', 'search', false]);
      }
      for (const [label, override, detail] of BAD_MEMBERS) {
        const error = await rejectionOf(() => caller(context(override), SPEC, send));
        expect([label, error.code, error.sent, error.detail]).toEqual([label, 'invalid_context', false, detail]);
      }
      expect([sends, ledger.events]).toEqual([0, []]);
      // A member that `CallContext` does not define does not reach the ledger.
      const given: Record<string, unknown> = { ...context({ runId: 'run_extra_member' }), extra: 'dropped' };
      await caller(given as unknown as CallContext, SPEC, send);
      const [attempt] = await ledger.listAttempts('run_extra_member');
      expect([sends, attempt?.status, Object.keys(attempt as object).includes('extra')]).toEqual([1, 'succeeded', false]);
    });

    test('every adapter records the run, the task, the trace and the reservation handle of its context', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const fixture = createFixtureProviders({ environment: ENVIRONMENT, ledger });
      const local = corpus({ ledger });
      const callContext = context({ runId: 'run_ids', taskId: 'branch-cost-shares', traceId: 'trace_77', reservationId: 'reservation_9' });
      for (const entry of [...fixtureCalls(fixture), ...corpusCalls(local)]) await entry.run(entry.request, callContext);
      const attempts = await ledger.listAttempts('run_ids');
      expect(attempts.map((attempt) => [attempt.provider, attempt.operation, attempt.status])).toEqual([
        ['fixture', 'search', 'succeeded'],
        ['fixture', 'extract', 'succeeded'],
        ['fixture', 'plan', 'succeeded'],
        ['fixture', 'extract_claims', 'succeeded'],
        ['fixture', 'analyze', 'succeeded'],
        ['fixture', 'classify', 'succeeded'],
        ['fixture', 'judge', 'succeeded'],
        ['fixture', 'score', 'succeeded'],
        ['local_corpus', 'search', 'succeeded'],
        ['local_corpus', 'extract', 'succeeded'],
      ]);
      for (const attempt of attempts) {
        expect([attempt.runId, attempt.taskId, attempt.traceId, attempt.reservationId]).toEqual(['run_ids', 'branch-cost-shares', 'trace_77', 'reservation_9']);
      }
    });
  });

  describe('the provider caller', () => {
    const NOW = 1_000;
    const SPEC: ProviderCallSpec = Object.freeze({
      provider: 'probe',
      operation: 'search',
      reservation: Object.freeze({ costMicroUsd: 40, requests: 1 }),
    });

    test('records the attempt and its reservation before the call and the usage after the call', async () => {
      const ledger = new ProbeLedger();
      const events: string[] = [];
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const result = await caller(
        context({ deadlineMs: NOW + 800, runId: 'run_order' }),
        { ...SPEC, operation: 'plan', model: 'probe-1', reservation: { costMicroUsd: 500, requests: 1, inputTokens: 100, outputTokens: 200 } },
        async () => {
          events.push('send');
          const pending = await ledger.listAttempts('run_order');
          expect(pending).toHaveLength(1);
          expect(pending[0]).toMatchObject({
            id: 'att_1',
            status: 'pending',
            runId: 'run_order',
            taskId: 'task_1',
            traceId: 'trace_1',
            reservationId: 'reservation_1',
            provider: 'probe',
            model: 'probe-1',
            operation: 'plan',
            startedAtMs: NOW,
            deadlineMs: NOW + 800,
            timeoutMs: 800,
            reservation: { costMicroUsd: 500, requests: 1, inputTokens: 100, outputTokens: 200 },
          });
          expect(pending[0].charge).toBeUndefined();
          expect(pending[0].endedAtMs).toBeUndefined();
          return { value: 'plan', usage: { inputTokens: 90, outputTokens: 12 }, estimatedCostMicroUsd: 57 };
        },
      );
      expect(result).toBe('plan');
      // The ledger sees the start before the request and the outcome after it.
      expect(events).toEqual(['send']);
      expect(ledger.events).toEqual(['start', 'finish:att_1:succeeded']);
      const attempt = (await ledger.listAttempts('run_order'))[0];
      expect(attempt).toMatchObject({
        status: 'succeeded',
        endedAtMs: NOW,
        durationMs: 0,
        usage: { inputTokens: 90, outputTokens: 12 },
        charge: { kind: 'estimated', costMicroUsd: 57 },
      });
      expect(attempt.error).toBeUndefined();
    });

    test('the time limit of a call is the smaller one of the remaining stage budget and the limit of the adapter', async () => {
      // [stage budget, limit of the adapter, expected time limit]
      const CASES: readonly [number, number | undefined, number][] = [
        [800, undefined, 800],
        [800, 200, 200],
        [800, 5_000, 800],
        [1, undefined, 1],
      ];
      for (const [budget, limit, expected] of CASES) {
        const timer = spyOn(globalThis, 'setTimeout');
        try {
          const ledger = new InMemoryProviderAttemptLedger();
          const caller = createProviderCaller({ ledger, now: () => NOW });
          const runId = `run_limit_${budget}_${String(limit)}`;
          await caller(
            context({ deadlineMs: NOW + budget, runId }),
            { ...SPEC, ...(limit === undefined ? {} : { timeoutMs: limit }) },
            async () => ({ value: 'ok', reportedCostMicroUsd: 40 }),
          );
          expect(timer.mock.calls.map((call) => call[1])).toEqual([expected]);
          const attempt = (await ledger.listAttempts(runId))[0];
          expect([attempt.timeoutMs, attempt.deadlineMs, attempt.startedAtMs]).toEqual([expected, NOW + budget, NOW]);
        } finally {
          timer.mockRestore();
        }
      }
    });

    test('a call that is too late or cancelled gives no request to the provider and records nothing', async () => {
      const ledger = new ProbeLedger();
      let sends = 0;
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const send = async (): Promise<ProviderAnswer<number>> => {
        sends += 1;
        return { value: 1 };
      };
      // The deadline passed 40 ms before the call.
      const late = await rejectionOf(() => caller(context({ deadlineMs: NOW - 40, runId: 'run_none' }), SPEC, send));
      expect([late.code, late.sent, late.attemptId, late.retryable]).toEqual(['timeout', false, undefined, true]);
      expect(late.message).toBe('The deadline of the stage passed 40 ms before the call, so the adapter sent nothing.');
      // A call at its deadline is also too late.
      const atDeadline = await rejectionOf(() => caller(context({ deadlineMs: NOW, runId: 'run_none' }), SPEC, send));
      expect([atDeadline.code, atDeadline.sent, atDeadline.message]).toEqual([
        'timeout',
        false,
        'The deadline of the stage passed 0 ms before the call, so the adapter sent nothing.',
      ]);
      const controller = new AbortController();
      controller.abort();
      const cancelled = await rejectionOf(() => caller(context({ signal: controller.signal, runId: 'run_none' }), SPEC, send));
      expect([cancelled.code, cancelled.sent, cancelled.attemptId]).toEqual(['cancelled', false, undefined]);
      expect(cancelled.message).toBe('The call was cancelled before it was sent.');
      expect(sends).toBe(0);
      expect(ledger.events).toEqual([]);
    });

    test('the deadline or the cancellation can come while the ledger writes. Then the provider gets no request', async () => {
      let sends = 0;
      const send = async (): Promise<ProviderAnswer<number>> => {
        sends += 1;
        return { value: 1 };
      };

      // The clock passes the deadline while the ledger records the attempt.
      const lateLedger = new ProbeLedger();
      let clock = NOW;
      lateLedger.onStart = () => {
        clock += 900;
      };
      const lateCaller = createProviderCaller({ ledger: lateLedger, now: () => clock });
      const late = await rejectionOf(() => lateCaller(context({ deadlineMs: NOW + 800, runId: 'run_during' }), SPEC, send));
      expect([late.code, late.sent, late.attemptId]).toEqual(['timeout', false, 'att_1']);
      expect(late.message).toBe('The provider did not answer within 800 ms, the time limit of the call.');

      // The caller cancels the call while the ledger records the attempt.
      const cancelLedger = new ProbeLedger();
      const controller = new AbortController();
      cancelLedger.onStart = () => controller.abort();
      const cancelCaller = createProviderCaller({ ledger: cancelLedger, now: () => NOW });
      const cancelled = await rejectionOf(() => cancelCaller(context({ signal: controller.signal, runId: 'run_during' }), SPEC, send));
      expect([cancelled.code, cancelled.sent, cancelled.attemptId]).toEqual(['cancelled', false, 'att_1']);
      expect(cancelled.message).toBe('The call was cancelled before the provider answered.');

      expect(sends).toBe(0);
      // [ledger, the code, the time at which the record says that the call ended]
      const ENDED: readonly [ProbeLedger, string, number][] = [
        [lateLedger, 'timeout', NOW + 900],
        [cancelLedger, 'cancelled', NOW],
      ];
      for (const [ledger, code, endedAtMs] of ENDED) {
        const attempts = await ledger.listAttempts('run_during');
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({ status: 'failed', endedAtMs, durationMs: endedAtMs - NOW, error: { code, sent: false }, charge: { kind: 'none', costMicroUsd: 0 } });
        expect(ledger.events).toEqual(['start', 'finish:att_1:failed']);
      }
    });

    test('ends a call that gives no answer no later than the remaining stage budget', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger });
      const budgetMs = 60;
      const started = performance.now();
      const error = await rejectionOf(() => caller(context({ deadlineMs: Date.now() + budgetMs, runId: 'run_late_answer' }), SPEC, noAnswer()));
      const elapsedMs = performance.now() - started;
      expect([error.code, error.sent, error.retryable]).toEqual(['timeout', true, true]);
      expect(error.message).toMatch(/did not answer within \d+ ms/);
      // A timer can end a little after its time. The machine can hold the process for a moment.
      expect(elapsedMs).toBeGreaterThanOrEqual(budgetMs - 5);
      expect(elapsedMs).toBeLessThan(budgetMs + 2_000);
      const attempts = await ledger.listAttempts('run_late_answer');
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        status: 'failed',
        error: { code: 'timeout', sent: true, retryable: true },
        // The request reached the provider and its charge is unknown. The reservation stays in the budget.
        charge: { kind: 'uncertain', costMicroUsd: 40 },
      });
      expect(attempts[0].timeoutMs).toBeLessThanOrEqual(budgetMs);
      expect(attempts[0].timeoutMs).toBeGreaterThan(budgetMs - 50);
    });

    test('the limit of the adapter ends a call before the stage budget ends', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger });
      const limitMs = 40;
      const started = performance.now();
      const error = await rejectionOf(() =>
        caller(context({ deadlineMs: Date.now() + 8_000, runId: 'run_adapter_limit' }), { ...SPEC, timeoutMs: limitMs }, noAnswer()),
      );
      const elapsedMs = performance.now() - started;
      expect(error.code).toBe('timeout');
      expect(elapsedMs).toBeGreaterThanOrEqual(limitMs - 5);
      // The stage budget is 8 seconds. The call ended long before it.
      expect(elapsedMs).toBeLessThan(4_000);
      expect((await ledger.listAttempts('run_adapter_limit'))[0].timeoutMs).toBe(limitMs);
    });

    test('the cancellation signal ends a call while the provider answers', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger });
      const controller = new AbortController();
      let signalled = 0;
      const pending = caller(context({ signal: controller.signal, runId: 'run_cancel', deadlineMs: Date.now() + 8_000 }), SPEC, noAnswer(() => void (signalled += 1)));
      await Bun.sleep(5);
      controller.abort();
      const error = await rejectionOf(() => pending);
      expect([error.code, error.sent, signalled]).toEqual(['cancelled', true, 1]);
      expect(error.retryable).toBe(false);
      const attempts = await ledger.listAttempts('run_cancel');
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ status: 'failed', error: { code: 'cancelled', sent: true, retryable: false }, charge: { kind: 'uncertain', costMicroUsd: 40 } });
    });

    test('a provider error keeps the tokens and the charge that the provider stated before it failed', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const error = await rejectionOf(() =>
        caller(
          context({ runId: 'run_provider_error' }),
          { ...SPEC, operation: 'plan', reservation: { costMicroUsd: 3_048, requests: 1 } },
          async () => {
            throw new ProviderError('invalid_response', {
              provider: 'probe',
              operation: 'plan',
              message: 'The answer stopped at the token limit.',
              usage: { inputTokens: 100, outputTokens: 2_048 },
              reportedCostMicroUsd: 300,
            });
          },
        ),
      );
      expect([error.code, error.attemptId]).toEqual(['invalid_response', 'att_1']);
      const attempt = (await ledger.listAttempts('run_provider_error'))[0];
      expect(attempt).toMatchObject({
        status: 'failed',
        usage: { inputTokens: 100, outputTokens: 2_048 },
        charge: { kind: 'reported', costMicroUsd: 300 },
        error: { code: 'invalid_response', sent: true, retryable: false },
      });
    });

    // [label, what the provider does, the code of the error]
    const FAILURES: readonly [string, () => unknown, ProviderErrorCode][] = [
      [
        'an Error',
        () => {
          throw new Error('socket hang up');
        },
        'adapter_error',
      ],
      [
        'a string',
        () => {
          throw 'offline';
        },
        'adapter_error',
      ],
      [
        'an object',
        () => {
          throw { status: 503 };
        },
        'adapter_error',
      ],
      [
        'undefined',
        () => {
          throw undefined;
        },
        'adapter_error',
      ],
      [
        'a ProviderError of the adapter',
        () => {
          throw new ProviderError('invalid_response', { provider: 'probe', operation: 'search', message: 'The answer is not JSON.' });
        },
        'invalid_response',
      ],
      ['an answer that is undefined', () => undefined, 'adapter_error'],
      ['an answer that is null', () => null, 'adapter_error'],
      ['an answer without a value', () => ({ usage: { inputTokens: 3 } }), 'adapter_error'],
      ['an answer with a negative count of tokens', () => ({ value: 1, usage: { inputTokens: -1 } }), 'adapter_error'],
      ['an answer with a count that is not an integer', () => ({ value: 1, usage: { outputTokens: 1.5 } }), 'adapter_error'],
      ['an answer whose usage is a list', () => ({ value: 1, usage: [] }), 'adapter_error'],
      ['an answer whose usage is text', () => ({ value: 1, usage: 'none' }), 'adapter_error'],
      ['an answer with a charge that is not an integer', () => ({ value: 1, reportedCostMicroUsd: 1.5 }), 'adapter_error'],
      ['an answer with a negative charge', () => ({ value: 1, estimatedCostMicroUsd: -3 }), 'adapter_error'],
    ];

    for (const [label, behavior, code] of FAILURES) {
      test(`a provider that gives ${label} gives one ${code} error and no other error`, async () => {
        let sends = 0;
        const ledger = new InMemoryProviderAttemptLedger();
        const caller = createProviderCaller({ ledger, now: () => NOW });
        const error = await rejectionOf(() =>
          caller(
            context({ runId: 'run_failures' }),
            SPEC,
            async () => {
              sends += 1;
              return (await behavior()) as ProviderAnswer<number>;
            },
          ),
        );
        // The adapter made one request. It did not retry the call.
        expect(sends).toBe(1);
        expect([error.code, error.provider, error.operation, error.attemptId]).toEqual([code, 'probe', 'search', 'att_1']);
        expect(error.message.length).toBeGreaterThan(0);
        const attempts = await ledger.listAttempts('run_failures');
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({ status: 'failed', error: { code, retryable: false }, charge: { kind: 'uncertain', costMicroUsd: 40 } });
      });
    }

    test('the time that the ledger write took comes from the time limit of the call', async () => {
      const timer = spyOn(globalThis, 'setTimeout');
      try {
        const ledger = new ProbeLedger();
        let clock = NOW;
        ledger.onStart = () => {
          clock += 500;
        };
        const caller = createProviderCaller({ ledger, now: () => clock });
        await caller(context({ deadlineMs: NOW + 800, runId: 'run_slow_ledger' }), SPEC, async () => ({ value: 'ok', reportedCostMicroUsd: 40 }));
        // 300 ms of the stage budget of 800 ms are left after the ledger write.
        expect(timer.mock.calls.map((call) => call[1])).toEqual([300]);
        const attempt = (await ledger.listAttempts('run_slow_ledger'))[0];
        // The record keeps the limit that the call had when it started.
        expect([attempt.timeoutMs, attempt.startedAtMs, attempt.endedAtMs]).toEqual([800, NOW, NOW + 500]);
      } finally {
        timer.mockRestore();
      }
    });

    test('a call that the adapter did not send has the charge none, and the timer of a call ends with the call', async () => {
      const set = spyOn(globalThis, 'setTimeout');
      const clear = spyOn(globalThis, 'clearTimeout');
      try {
        const ledger = new InMemoryProviderAttemptLedger();
        const caller = createProviderCaller({ ledger, now: () => NOW });
        const error = await rejectionOf(() =>
          caller(
            context({ runId: 'run_not_sent' }),
            SPEC,
            async () => {
              throw new ProviderError('adapter_error', {
                provider: 'probe',
                operation: 'search',
                message: 'The adapter could not build its request.',
                sent: false,
              });
            },
          ),
        );
        expect([error.code, error.sent]).toEqual(['adapter_error', false]);
        // Nothing reached the provider, so nothing can be charged and no reservation stays.
        expect((await ledger.listAttempts('run_not_sent'))[0]).toMatchObject({ status: 'failed', error: { sent: false }, charge: { kind: 'none', costMicroUsd: 0 } });
        // The timer of the call is the timer that the adapter set, and the call cleared it.
        expect(set.mock.calls).toHaveLength(1);
        const timerOfTheCall = set.mock.results[0]?.value as Parameters<typeof clearTimeout>[0];
        expect(clear.mock.calls.map((call) => call[0])).toEqual([timerOfTheCall]);
      } finally {
        set.mockRestore();
        clear.mockRestore();
      }
    });

    test('a call returns after the ledger recorded its outcome', async () => {
      const ledger = new ProbeLedger();
      let release!: () => void;
      ledger.finishGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const caller = createProviderCaller({ ledger, now: () => NOW });
      let returned = false;
      const pending = caller(context({ runId: 'run_settle_first' }), SPEC, async () => ({ value: 'ok' })).then((value) => {
        returned = true;
        return value;
      });
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      // The ledger got the outcome and is not durable yet. The call still waits.
      expect([returned, ledger.events, (await ledger.listAttempts('run_settle_first'))[0]?.status]).toEqual([
        false,
        ['start', 'finish:att_1:succeeded'],
        'pending',
      ]);
      release();
      expect(await pending).toBe('ok');
      expect((await ledger.listAttempts('run_settle_first'))[0]?.status).toBe('succeeded');
    });

    test('the caller ends a call also when the adapter ignores the cancellation signal', async () => {
      // A client of a provider can hang. It gives no answer and it does not read the signal.
      const hanging = (): Promise<ProviderAnswer<never>> => new Promise<never>(() => undefined);
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const late = await rejectionOf(() => caller(context({ deadlineMs: NOW + 40, runId: 'run_hanging' }), SPEC, hanging));
      expect([late.code, late.sent, late.message]).toEqual(['timeout', true, 'The provider did not answer within 40 ms, the time limit of the call.']);
      const controller = new AbortController();
      const pending = caller(context({ signal: controller.signal, deadlineMs: NOW + 8_000, runId: 'run_hanging' }), SPEC, hanging);
      await Bun.sleep(5);
      controller.abort();
      const cancelled = await rejectionOf(() => pending);
      expect([cancelled.code, cancelled.sent, cancelled.message]).toEqual(['cancelled', true, 'The call was cancelled before the provider answered.']);
      expect((await ledger.listAttempts('run_hanging')).map((attempt) => [attempt.status, attempt.error?.code, attempt.charge])).toEqual([
        ['failed', 'timeout', { kind: 'uncertain', costMicroUsd: 40 }],
        ['failed', 'cancelled', { kind: 'uncertain', costMicroUsd: 40 }],
      ]);
    });

    test('a call that the signal ended has the uncertain charge. The adapter states its usage only after the signal', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const error = await rejectionOf(() =>
        caller(
          context({ deadlineMs: NOW + 20, runId: 'run_cut_off' }),
          SPEC,
          async (signal) => {
            await new Promise<void>((resolve) => void signal.addEventListener('abort', () => resolve(), { once: true }));
            // The adapter states a charge only now, after the signal ended the call. The call does not wait for it.
            throw new ProviderError('timeout', {
              provider: 'probe',
              operation: 'search',
              message: 'The answer is truncated.',
              usage: { inputTokens: 12, outputTokens: 30 },
              reportedCostMicroUsd: 70,
            });
          },
        ),
      );
      // Nothing in the record states what the provider charges. The reservation stays in the budget (spec.md §7.2).
      expect([error.code, error.sent, error.attemptId, error.usage, error.reportedCostMicroUsd]).toEqual(['timeout', true, 'att_1', undefined, undefined]);
      const attempt = (await ledger.listAttempts('run_cut_off'))[0];
      expect([attempt?.status, attempt?.usage, attempt?.charge]).toEqual(['failed', undefined, { kind: 'uncertain', costMicroUsd: 40 }]);
    });

    test('a provider that stated tokens and a charge just before the signal fired keeps them in the record', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const controller = new AbortController();
      const error = await rejectionOf(() =>
        caller(
          context({ signal: controller.signal, runId: 'run_stated_then_cancelled' }),
          SPEC,
          // The provider fails, and the caller cancels the call in the next turn.
          () => {
            const failed = Promise.reject<ProviderAnswer<never>>(
              new ProviderError('invalid_response', {
                provider: 'probe',
                operation: 'search',
                message: 'The answer is truncated.',
                usage: { inputTokens: 12, outputTokens: 30 },
                reportedCostMicroUsd: 70,
              }),
            );
            queueMicrotask(() => controller.abort());
            return failed;
          },
        ),
      );
      expect([error.code, error.sent, error.attemptId, error.usage, error.reportedCostMicroUsd]).toEqual(['cancelled', true, 'att_1', { inputTokens: 12, outputTokens: 30 }, 70]);
      expect((await ledger.listAttempts('run_stated_then_cancelled'))[0]).toMatchObject({
        status: 'failed',
        error: { code: 'cancelled', sent: true },
        usage: { inputTokens: 12, outputTokens: 30 },
        charge: { kind: 'reported', costMicroUsd: 70 },
      });
    });

    test('a stage budget above the longest timer gives the call the longest timer', async () => {
      const timer = spyOn(globalThis, 'setTimeout');
      try {
        const ledger = new InMemoryProviderAttemptLedger();
        const caller = createProviderCaller({ ledger, now: () => NOW });
        // A budget of 46 days is above the delay that a timer accepts.
        await caller(context({ deadlineMs: NOW + 4_000_000_000, runId: 'run_long_budget' }), SPEC, async () => ({ value: 'ok' }));
        const longest = 2 ** 31 - 1;
        expect(timer.mock.calls.map((call) => call[1])).toEqual([longest]);
        expect((await ledger.listAttempts('run_long_budget'))[0]?.timeoutMs).toBe(longest);
      } finally {
        timer.mockRestore();
      }
    });

    test('a cancellation while the ledger records an early end causes no rejection that no code reads', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const ledger = new ProbeLedger();
        let clock = NOW;
        ledger.onStart = () => {
          clock += 900;
        };
        let release!: () => void;
        ledger.finishGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const controller = new AbortController();
        const caller = createProviderCaller({ ledger, now: () => clock });
        // The deadline passes during the ledger write. The ledger then writes the early end, and it is slow.
        const pending = rejectionOf(() => caller(context({ signal: controller.signal, deadlineMs: NOW + 800, runId: 'run_unread' }), SPEC, async () => ({ value: 1 })));
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
        expect(ledger.events).toEqual(['start', 'finish:att_1:failed']);
        controller.abort();
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
        release();
        const error = await pending;
        expect([error.code, error.sent, unhandled]).toEqual(['timeout', false, []]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('a timeout does not send the request again, although a timeout is retryable', async () => {
      let sends = 0;
      const ledger = new InMemoryProviderAttemptLedger();
      const caller = createProviderCaller({ ledger });
      const counting = (signal: AbortSignal): Promise<ProviderAnswer<never>> => {
        sends += 1;
        return noAnswer()(signal);
      };
      const error = await rejectionOf(() => caller(context({ deadlineMs: Date.now() + 30, runId: 'run_no_retry' }), SPEC, counting));
      expect([error.code, error.retryable, sends]).toEqual(['timeout', true, 1]);
      expect(await ledger.listAttempts('run_no_retry')).toHaveLength(1);
    });

    test('a ledger that cannot record the call stops the call before the provider gets a request', async () => {
      const ledger = new ProbeLedger();
      ledger.failStart = true;
      let sends = 0;
      const caller = createProviderCaller({ ledger, now: () => NOW });
      const error = await rejectionOf(() =>
        caller(
          context({ runId: 'run_ledger_start' }),
          SPEC,
          async () => {
            sends += 1;
            return { value: 1 };
          },
        ),
      );
      expect([error.code, error.sent, sends]).toEqual(['ledger_unavailable', false, 0]);
      expect(error.message).toContain('did not record the call');
      expect(await ledger.listAttempts('run_ledger_start')).toEqual([]);
    });

    test('a ledger that cannot record the outcome keeps the attempt pending and reports the tokens and the charge', async () => {
      for (const failed of [false, true]) {
        const ledger = new ProbeLedger();
        ledger.failFinish = true;
        const caller = createProviderCaller({ ledger, now: () => NOW });
        const error = await rejectionOf(() =>
          caller(
            context({ runId: 'run_ledger_finish' }),
            SPEC,
            async () => {
              if (failed) {
                throw new ProviderError('invalid_response', { provider: 'probe', operation: 'search', message: 'bad JSON', usage: { inputTokens: 9 }, estimatedCostMicroUsd: 4 });
              }
              return { value: 1, usage: { inputTokens: 10, outputTokens: 2 }, estimatedCostMicroUsd: 12 };
            },
          ),
        );
        expect([error.code, error.sent, error.attemptId]).toEqual(['ledger_unavailable', true, 'att_1']);
        expect(error.message).toContain(failed ? 'failed with "invalid_response"' : 'succeeded');
        const attempts = await ledger.listAttempts('run_ledger_finish');
        expect(attempts).toHaveLength(1);
        expect(attempts[0].status).toBe('pending');
        expect(error.usage).toEqual(failed ? { inputTokens: 9 } : { inputTokens: 10, outputTokens: 2 });
        expect(error.estimatedCostMicroUsd).toBe(failed ? 4 : 12);
        expect(error.reportedCostMicroUsd).toBeUndefined();
      }
    });

    test('a reservation or a time limit of the adapter that is not a count is refused before the ledger', async () => {
      const RESERVATION = { costMicroUsd: 1, requests: 1 };
      const BAD_SPECS: readonly [string, ProviderCallSpec][] = [
        ['a negative reservation', { ...SPEC, reservation: { costMicroUsd: -1, requests: 1 } }],
        ['a reservation that is not an integer', { ...SPEC, reservation: { costMicroUsd: 1.5, requests: 1 } }],
        ['a negative count of requests', { ...SPEC, reservation: { costMicroUsd: 1, requests: -1 } }],
        ['a negative count of input tokens', { ...SPEC, reservation: { ...RESERVATION, inputTokens: -5 } }],
        ['no reservation', { ...SPEC, reservation: undefined as unknown as typeof RESERVATION }],
        ['a reservation that is a number', { ...SPEC, reservation: 40 as unknown as typeof RESERVATION }],
        ['a reservation that is a list', { ...SPEC, reservation: [] as unknown as typeof RESERVATION }],
        ['a time limit of zero', { ...SPEC, timeoutMs: 0 }],
        ['a negative time limit', { ...SPEC, timeoutMs: -5 }],
        ['a time limit that is text', { ...SPEC, timeoutMs: 'soon' as unknown as number }],
        ['a time limit that is not finite', { ...SPEC, timeoutMs: Infinity }],
      ];
      for (const [label, spec] of BAD_SPECS) {
        const ledger = new ProbeLedger();
        let sends = 0;
        const caller = createProviderCaller({ ledger, now: () => NOW });
        const error = await rejectionOf(() =>
          caller(
            context({ runId: 'run_bad_spec' }),
            spec,
            async () => {
              sends += 1;
              return { value: 1 };
            },
          ),
        );
        expect([label, error.code, sends]).toEqual([label, 'adapter_error', 0]);
        expect(ledger.events).toEqual([]);
      }
    });
  });

  describe('the attempt ledger', () => {
    const START: AttemptStart = {
      runId: 'run_ledger',
      taskId: 'task_1',
      traceId: 'trace_1',
      reservationId: 'reservation_1',
      provider: 'probe',
      operation: 'search',
      startedAtMs: 1_000,
      deadlineMs: 2_000,
      timeoutMs: 1_000,
      reservation: { costMicroUsd: 100, requests: 1, inputTokens: 50 },
    };
    const NONE = Object.freeze({ kind: 'none', costMicroUsd: 0 } as const);

    test('an attempt is pending until its outcome is recorded', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const pending = await ledger.startAttempt(START);
      expect(pending).toMatchObject({ id: 'att_1', status: 'pending', reservation: { costMicroUsd: 100, requests: 1, inputTokens: 50 } });
      expect(Object.isFrozen(pending)).toBe(true);
      expect(Object.isFrozen(pending.reservation)).toBe(true);
      expect(await ledger.getAttempt('att_1')).toEqual(pending);
      const settled = await ledger.finishAttempt('att_1', { status: 'succeeded', endedAtMs: 1_250, usage: { inputTokens: 40 }, charge: { kind: 'reported', costMicroUsd: 90 } });
      expect(settled).toMatchObject({
        id: 'att_1',
        status: 'succeeded',
        endedAtMs: 1_250,
        durationMs: 250,
        usage: { inputTokens: 40 },
        charge: { kind: 'reported', costMicroUsd: 90 },
      });
      expect(Object.isFrozen(settled)).toBe(true);
      expect(await ledger.getAttempt('att_1')).toEqual(settled);
      expect(await ledger.getAttempt('att_no_such_attempt')).toBeNull();
    });

    test('a record keeps the model of its attempt. Without a model it has no member `model`', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      expect(await ledger.startAttempt({ ...START, operation: 'plan', model: 'probe-large' })).toMatchObject({ id: 'att_1', provider: 'probe', model: 'probe-large' });
      expect(await ledger.startAttempt(START)).not.toHaveProperty('model');
    });

    test('the ledger of one process loses its records at a restart', async () => {
      await new InMemoryProviderAttemptLedger().startAttempt(START);
      expect(await new InMemoryProviderAttemptLedger().listAttempts('run_ledger')).toEqual([]);
    });

    test('an attempt settles once', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const first = await ledger.startAttempt(START);
      await ledger.finishAttempt(first.id, { status: 'succeeded', endedAtMs: 1_100, charge: NONE });
      await expect(
        ledger.finishAttempt(first.id, { status: 'failed', endedAtMs: 1_200, error: { code: 'timeout', message: 'late', sent: true, retryable: true }, charge: { kind: 'uncertain', costMicroUsd: 100 } }),
      ).rejects.toThrow('settles once');
      expect((await ledger.getAttempt(first.id))?.status).toBe('succeeded');
    });

    test('the ledger refuses an outcome for an attempt that it does not have', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      await expect(ledger.finishAttempt('att_none', { status: 'succeeded', endedAtMs: 1, charge: NONE })).rejects.toThrow('att_none');
    });

    test('the ledger refuses amounts that are not counts', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const BAD_AMOUNTS: readonly unknown[] = [-1, 1.5, Number.NaN, Infinity, '1'];
      for (const value of BAD_AMOUNTS) {
        const amount = value as number;
        await expect(ledger.startAttempt({ ...START, reservation: { costMicroUsd: amount, requests: 1 } })).rejects.toThrow(TypeError);
        await expect(ledger.startAttempt({ ...START, reservation: { costMicroUsd: 1, requests: amount } })).rejects.toThrow(TypeError);
        await expect(ledger.startAttempt({ ...START, reservation: { costMicroUsd: 1, requests: 1, inputTokens: amount } })).rejects.toThrow(TypeError);
      }
      await expect(ledger.startAttempt({ ...START, reservation: [] as unknown as AttemptStart['reservation'] })).rejects.toThrow(TypeError);
      expect(await ledger.listAttempts('run_ledger')).toEqual([]);

      const first = await ledger.startAttempt(START);
      for (const value of BAD_AMOUNTS) {
        const amount = value as number;
        await expect(ledger.finishAttempt(first.id, { status: 'succeeded', endedAtMs: 1_100, usage: { inputTokens: amount }, charge: NONE })).rejects.toThrow(TypeError);
        await expect(ledger.finishAttempt(first.id, { status: 'succeeded', endedAtMs: 1_100, charge: { kind: 'reported', costMicroUsd: amount } })).rejects.toThrow(TypeError);
      }
      // None of the refused outcomes settled the attempt.
      expect((await ledger.getAttempt(first.id))?.status).toBe('pending');
    });

    test('the ledger lists the attempts of one run in the order in which they started', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      for (const runId of ['run_a', 'run_b', 'run_a']) await ledger.startAttempt({ ...START, runId });
      expect((await ledger.listAttempts('run_a')).map((attempt) => attempt.id)).toEqual(['att_1', 'att_3']);
      expect((await ledger.listAttempts('run_b')).map((attempt) => attempt.id)).toEqual(['att_2']);
      expect(await ledger.listAttempts('run_none')).toEqual([]);
    });

    test('a duration is never negative when the clock of the outcome is before the clock of the start', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const first = await ledger.startAttempt(START);
      const settled = await ledger.finishAttempt(first.id, { status: 'failed', endedAtMs: 900, error: { code: 'cancelled', message: 'ended', sent: false, retryable: false }, charge: NONE });
      expect(settled.durationMs).toBe(0);
    });

    test('the summary of a run comes from its attempts', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const first = await ledger.startAttempt(START);
      await ledger.startAttempt({ ...START, runId: 'run_other' });
      await ledger.finishAttempt(first.id, { status: 'succeeded', endedAtMs: 1_100, usage: { inputTokens: 4 }, charge: { kind: 'reported', costMicroUsd: 90 } });
      const attempts = await ledger.listAttempts('run_ledger');
      expect(await ledger.summarize('run_ledger')).toEqual(usageSummaryOf(attempts));
      expect((await ledger.summarize('run_ledger')).reportedCostMicroUsd).toBe(90);
      expect((await ledger.summarize('run_other')).pendingReservationMicroUsd).toBe(100);
    });
  });

  describe('charges and usage', () => {
    // [label, the input, the expected charge]
    const CASES: readonly [string, Parameters<typeof settleCharge>[0], ReturnType<typeof settleCharge>][] = [
      ['a request that was not sent', { sent: false, reservedMicroUsd: 500 }, { kind: 'none', costMicroUsd: 0 }],
      ['a request that was not sent and that has a reported charge', { sent: false, reservedMicroUsd: 500, reportedCostMicroUsd: 500 }, { kind: 'none', costMicroUsd: 0 }],
      ['a provider that stated its charge', { sent: true, reservedMicroUsd: 500, reportedCostMicroUsd: 120 }, { kind: 'reported', costMicroUsd: 120 }],
      ['a reported charge and an estimate', { sent: true, reservedMicroUsd: 500, reportedCostMicroUsd: 120, estimatedCostMicroUsd: 480 }, { kind: 'reported', costMicroUsd: 120 }],
      ['a provider that stated no charge and an adapter estimate', { sent: true, reservedMicroUsd: 500, estimatedCostMicroUsd: 480 }, { kind: 'estimated', costMicroUsd: 480 }],
      ['a request that reached the provider and that has no charge', { sent: true, reservedMicroUsd: 500 }, { kind: 'uncertain', costMicroUsd: 500 }],
      ['a request that reached a provider without a price', { sent: true, reservedMicroUsd: 0 }, { kind: 'none', costMicroUsd: 0 }],
      ['a reported charge of zero', { sent: true, reservedMicroUsd: 500, reportedCostMicroUsd: 0 }, { kind: 'reported', costMicroUsd: 0 }],
    ];

    for (const [label, input, expected] of CASES) {
      test(`the charge of ${label} is ${expected.kind}`, () => {
        expect(settleCharge(input)).toEqual(expected);
      });
    }

    test('a usage summary keeps reported charges, estimates, uncertain charges and pending reservations apart', () => {
      const attempts: ProviderAttempt[] = [
        attemptOf({ id: 'att_1', charge: { kind: 'reported', costMicroUsd: 120 }, usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 4 } }),
        attemptOf({ id: 'att_2', charge: { kind: 'estimated', costMicroUsd: 30 }, usage: { inputTokens: 7 } }),
        attemptOf({
          id: 'att_3',
          status: 'failed',
          error: { code: 'timeout', message: 'late', sent: true, retryable: true },
          charge: { kind: 'uncertain', costMicroUsd: 50 },
          reservation: { costMicroUsd: 50, requests: 1 },
        }),
        attemptOf({
          id: 'att_4',
          status: 'failed',
          error: { code: 'invalid_input', message: 'bad', sent: false, retryable: false },
          charge: { kind: 'none', costMicroUsd: 0 },
          reservation: { costMicroUsd: 100, requests: 1 },
        }),
        attemptOf({ id: 'att_5', status: 'pending', reservation: { costMicroUsd: 70, requests: 1 } }),
      ];
      const expected = {
        attempts: 5,
        pending: 1,
        succeeded: 2,
        failed: 2,
        inputTokens: 17,
        outputTokens: 3,
        cacheReadTokens: 4,
        reservedMicroUsd: 420,
        reportedCostMicroUsd: 120,
        estimatedCostMicroUsd: 30,
        uncertainCostMicroUsd: 50,
        pendingReservationMicroUsd: 70,
        // The reported charge of the first attempt is 20 micro-USD above its reservation.
        excessMicroUsd: 20,
      };
      expect(usageTotalsOf(attempts)).toEqual(expected);
      expect(usageSummaryOf(attempts)).toEqual({ ...expected, byProvider: [{ provider: 'probe', ...expected }] });
      // A pending attempt adds to no charge.
      expect(expected.reportedCostMicroUsd + expected.estimatedCostMicroUsd + expected.uncertainCostMicroUsd).toBe(200);
    });

    test('a charge above the reservation stays in the total', () => {
      const above = usageTotalsOf([attemptOf({ charge: { kind: 'estimated', costMicroUsd: 150 }, reservation: { costMicroUsd: 100, requests: 1 } })]);
      expect([above.estimatedCostMicroUsd, above.excessMicroUsd]).toEqual([150, 50]);
      const below = usageTotalsOf([attemptOf({ charge: { kind: 'estimated', costMicroUsd: 40 } })]);
      expect([below.estimatedCostMicroUsd, below.excessMicroUsd]).toEqual([40, 0]);
      // An uncertain charge is a reservation that stays. It has no excess.
      const uncertain = usageTotalsOf([attemptOf({ charge: { kind: 'uncertain', costMicroUsd: 100 }, reservation: { costMicroUsd: 60, requests: 1 } })]);
      expect(uncertain.excessMicroUsd).toBe(0);
    });

    test('the usage of a run is also totalled for each provider and model', () => {
      const attempts: ProviderAttempt[] = [
        attemptOf({ id: 'att_1', provider: 'fixture', operation: 'search', charge: { kind: 'reported', costMicroUsd: 1_000 }, reservation: { costMicroUsd: 1_000, requests: 1 } }),
        attemptOf({ id: 'att_2', provider: 'fixture', operation: 'plan', model: 'fixture-research', charge: { kind: 'estimated', costMicroUsd: 200 }, usage: { inputTokens: 11, outputTokens: 197 }, reservation: { costMicroUsd: 3_048, requests: 1 } }),
        attemptOf({ id: 'att_3', provider: 'local_corpus', operation: 'search', charge: { kind: 'none', costMicroUsd: 0 }, reservation: { costMicroUsd: 0, requests: 1 } }),
        attemptOf({ id: 'att_4', provider: 'fixture', operation: 'plan', model: 'fixture-research', charge: { kind: 'estimated', costMicroUsd: 57 }, usage: { inputTokens: 7, outputTokens: 53 }, reservation: { costMicroUsd: 3_048, requests: 1 } }),
      ];
      const summary = usageSummaryOf(attempts);
      expect(summary.byProvider.map((group) => [group.provider, group.model, group.attempts, group.reportedCostMicroUsd, group.estimatedCostMicroUsd])).toEqual([
        ['fixture', undefined, 1, 1_000, 0],
        ['fixture', 'fixture-research', 2, 0, 257],
        ['local_corpus', undefined, 1, 0, 0],
      ]);
      expect(summary.byProvider[1]).toMatchObject({ inputTokens: 18, outputTokens: 250, reservedMicroUsd: 6_096 });
      expect(summary.byProvider[0]).not.toHaveProperty('model');
      expect(Object.isFrozen(summary.byProvider)).toBe(true);
    });

    test('the totals of no attempt are zero', () => {
      const zero = { attempts: 0, pending: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reservedMicroUsd: 0, reportedCostMicroUsd: 0, estimatedCostMicroUsd: 0, uncertainCostMicroUsd: 0, pendingReservationMicroUsd: 0, excessMicroUsd: 0 };
      expect(usageTotalsOf([])).toEqual(zero);
      expect(usageSummaryOf([])).toEqual({ ...zero, byProvider: [] });
    });

    test('money is an integer count of micro-USD that changes to USD without a rounding difference', () => {
      expect(usdToMicroUsd(1)).toBe(1_000_000);
      expect(usdToMicroUsd(0.0000015)).toBe(2);
      expect(usdToMicroUsd(0.042)).toBe(42_000);
      expect(microUsdToUsd(42_000)).toBe(0.042);
      expect(microUsdToUsd(1_500_000)).toBe(1.5);
    });
  });

  describe('errors', () => {
    test('a provider error is an Error with a stable code, the call site and the side of the request', () => {
      const error = new ProviderError('timeout', { provider: 'probe', operation: 'search', message: 'The provider did not answer.' });
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('ProviderError');
      expect([error.code, error.provider, error.operation, error.sent, error.detail]).toEqual(['timeout', 'probe', 'search', true, undefined]);
    });

    // [code, sent by default, retryable]
    const CODES: readonly [ProviderErrorCode, boolean, boolean][] = [
      ['invalid_input', false, false],
      ['invalid_context', false, false],
      ['cancelled', true, false],
      ['timeout', true, true],
      ['invalid_response', true, false],
      ['ledger_unavailable', false, false],
      ['adapter_error', true, false],
    ];

    for (const [code, sent, retryable] of CODES) {
      test(`the code ${code} is ${sent ? 'sent' : 'not sent'} and ${retryable ? 'retryable' : 'not retryable'} by default`, () => {
        const error = new ProviderError(code, { provider: 'probe', operation: 'search', message: 'A message.' });
        expect([error.code, error.sent, error.retryable]).toEqual([code, sent, retryable]);
      });
    }

    test('the side of the request can differ from the default of the code', () => {
      const error = new ProviderError('cancelled', { provider: 'probe', operation: 'search', message: 'ended', sent: false });
      expect(error.sent).toBe(false);
      expect(error.toInfo().sent).toBe(false);
    });

    test('toInfo has only data that a record can store', () => {
      const withDetail = new ProviderError('invalid_response', {
        provider: 'fixture',
        operation: 'plan',
        detail: 'answer',
        message: 'The answer is not JSON.',
      }).toInfo();
      expect([withDetail.code, withDetail.message, withDetail.sent, withDetail.retryable, withDetail.detail]).toEqual([
        'invalid_response',
        'The answer is not JSON.',
        true,
        false,
        'answer',
      ]);
      const withoutDetail = new ProviderError('timeout', {
        provider: 'probe',
        operation: 'search',
        message: 'late',
      }).toInfo() as unknown as Record<string, unknown>;
      expect([withoutDetail.code, withoutDetail.message, withoutDetail.sent, withoutDetail.retryable]).toEqual(['timeout', 'late', true, true]);
      expect(withoutDetail.detail).toBeUndefined();
      // JSON can store each member: the cause and the stack of the error are not in the record.
      for (const info of [withDetail, withoutDetail]) expect(JSON.parse(JSON.stringify(info))).toEqual(info);
    });

    test('withAttempt gives a copy that names the attempt and keeps the rest', () => {
      const error = new ProviderError('timeout', {
        provider: 'probe',
        operation: 'plan',
        detail: 'answer',
        message: 'The provider did not answer.',
        usage: { inputTokens: 4 },
        reportedCostMicroUsd: 9,
      });
      const copy = error.withAttempt('att_7');
      expect(copy).not.toBe(error);
      expect(copy).toMatchObject({ attemptId: 'att_7', code: 'timeout', detail: 'answer', usage: { inputTokens: 4 }, reportedCostMicroUsd: 9, sent: true });
      expect(error.attemptId).toBeUndefined();
    });

    test('toProviderError keeps a ProviderError and classifies each other error as an adapter error', () => {
      const own = new ProviderError('invalid_response', { provider: 'probe', operation: 'search', message: 'bad JSON' });
      expect(toProviderError(own, SITE)).toBe(own);
      const cause = new TypeError('connection refused');
      const wrapped = toProviderError(cause, SITE);
      expect([wrapped.code, wrapped.provider, wrapped.operation, wrapped.sent]).toEqual(['adapter_error', 'fixture', 'search', true]);
      expect(wrapped.message).toContain('connection refused');
      expect(wrapped.cause).toBe(cause);
      expect(toProviderError('offline', SITE).code).toBe('adapter_error');
      expect(toProviderError(undefined, SITE).message).toContain('undefined');
    });
  });

  describe('fixture mode', () => {
    const STALL_QUESTION = 'Which fixture call gives no answer?';
    const STALLED_CASE: FixtureCaseInput = {
      id: 'stalled',
      kind: 'answerable',
      question: STALL_QUESTION,
      stall: true,
      plan: {
        question: STALL_QUESTION,
        requiredQuestions: [{ id: 'rq-stall', text: STALL_QUESTION, importance: 1 }],
        branches: [{ id: 'b-stall', objective: 'Wait for an answer that never comes.', requiredQuestionIds: ['rq-stall'], queries: [STALL_QUESTION] }],
      },
      analyses: [],
      claims: [],
      classifications: [],
      judgments: [],
      scores: [],
    };
    const RETRIEVED_AT = '2026-11-27T12:00:00.000Z';
    const COST_MODEL_URL = 'https://fixture.example.org/cost-model';

    function fixture(options: FixtureProvidersOptions = {}): FixtureProviders {
      return createFixtureProviders({ environment: ENVIRONMENT, ...options });
    }

    /** The search results of a question as `search_excerpt` snapshots. */
    async function excerptSources(providers: FixtureProviders, question: string): Promise<SourceSnapshot[]> {
      const results = await providers.search.search({ query: question }, context());
      return results.map((result) => excerptSnapshotOf(result, { runId: RUN_ID, retrievedAt: RETRIEVED_AT, provider: 'fixture' }, SITE));
    }

    async function contentSources(providers: FixtureProviders): Promise<SourceSnapshot[]> {
      return providers.search.extract({ urls: ALL_FIXTURE_URLS }, context());
    }

    /** Each call of the fixture adapters with fixed inputs. The keys of the result name the calls. */
    async function outputsOf(providers: FixtureProviders, reverse = false): Promise<Record<string, unknown>> {
      const answerable = providers.questionOf('answerable') as string;
      const ambiguous = providers.questionOf('ambiguous') as string;
      const insufficient = providers.questionOf('insufficient_evidence') as string;
      const stored = fixtureCase('answerable');
      const branchObjective = async (question: string): Promise<string> => (await providers.research.plan(question, context())).branches[0].objective;
      const claimsWith = (question: string, full: boolean) => async (): Promise<unknown> => {
        const sources = [...(await excerptSources(providers, question)), ...(full ? await contentSources(providers) : [])];
        return providers.research.extract({ question, objective: 'Find the cost shares.', sources }, context());
      };
      const calls: [string, () => Promise<unknown>][] = [
        ['search of the answerable question', () => providers.search.search({ query: answerable }, context())],
        ['search of the ambiguous question', () => providers.search.search({ query: ambiguous }, context())],
        ['search of the question with insufficient evidence', () => providers.search.search({ query: insufficient }, context())],
        ['search of an unknown question', () => providers.search.search({ query: UNKNOWN_QUESTION }, context())],
        ['search with a maximum', () => providers.search.search({ query: 'cost model', maxResults: 2 }, context())],
        ['extraction of the content of each document', () => contentSources(providers)],
        ['plan of the answerable question', () => providers.research.plan(answerable, context())],
        ['plan of the ambiguous question', () => providers.research.plan(ambiguous, context())],
        ['plan of the question with insufficient evidence', () => providers.research.plan(insufficient, context())],
        ['plan of an unknown question', () => providers.research.plan(UNKNOWN_QUESTION, context())],
        ['claims from excerpts', claimsWith(answerable, false)],
        ['claims from the full content', claimsWith(answerable, true)],
        ['claims for the ambiguous question', claimsWith(ambiguous, true)],
        ['claims for the question with insufficient evidence', claimsWith(insufficient, true)],
        ['claims for an unknown question', claimsWith(UNKNOWN_QUESTION, false)],
        ['analysis of a stored branch', async () => providers.research.analyze({ objective: await branchObjective(answerable), contextSummary: 'Three sources agree.' }, context())],
        ['analysis of a branch of the ambiguous question', async () => providers.research.analyze({ objective: await branchObjective(ambiguous), contextSummary: 'Two meanings.' }, context())],
        ['analysis of the branch of the question with insufficient evidence', async () => providers.research.analyze({ objective: await branchObjective(insufficient), contextSummary: 'One tangential source.' }, context())],
        ['analysis of an unknown objective', () => providers.research.analyze({ objective: 'Find the lost lantern of the north basin.', contextSummary: 'Nothing.' }, context())],
        ['a stored classification', () => {
          const entry = stored.classifications[0];
          return providers.decisions.classify({ text: entry.text, labels: entry.labels }, context());
        }],
        ['a stored classification with other labels', () => providers.decisions.classify({ text: stored.classifications[0].text, labels: ['a', 'b'] }, context())],
        ['a classification without a stored decision', () => providers.decisions.classify({ text: 'A text that the fixture set does not store.', labels: ['relevant', 'irrelevant'] }, context())],
        ['a stored judgment that supports', () => {
          const entry = stored.judgments[0];
          return providers.decisions.judge({ claim: entry.claim, passage: entry.passage }, context());
        }],
        ['a stored judgment that contradicts', () => {
          const entry = stored.judgments[1];
          return providers.decisions.judge({ claim: entry.claim, passage: entry.passage }, context());
        }],
        ['a stored judgment that is insufficient', () => {
          const entry = fixtureCase('insufficient_evidence').judgments[0];
          return providers.decisions.judge({ claim: entry.claim, passage: entry.passage }, context());
        }],
        ['a judgment of a passage that contains the claim', () => providers.decisions.judge({ claim: 'snakes without venom', passage: 'Pythons are   snakes without venom. They live on three continents.' }, context())],
        ['a judgment of a passage that does not contain the claim', () => providers.decisions.judge({ claim: 'a length of more than 6 meters', passage: 'Pythons are snakes without venom.' }, context())],
        ['a stored score', () => {
          const entry = stored.scores[0];
          return providers.decisions.score({ prompt: entry.prompt, candidate: entry.candidate }, context());
        }],
        ['a score without a stored value', () => providers.decisions.score({ prompt: 'How important is the gap?', candidate: 'rq-unknown' }, context())],
        ['a classification of the ambiguous question', () => {
          const entry = fixtureCase('ambiguous').classifications[0];
          return providers.decisions.classify({ text: entry.text, labels: entry.labels }, context());
        }],
      ];
      const record: Record<string, unknown> = {};
      for (const [name, call] of reverse ? [...calls].reverse() : calls) record[name] = plain(await call());
      return record;
    }

    test('the default fixture set has an answerable question, an ambiguous question and a question with insufficient evidence', () => {
      const set = loadFixtureSet(DEFAULT_FIXTURE_SET);
      expect(set.cases.map((entry) => [entry.id, entry.kind])).toEqual([
        ['answerable', 'answerable'],
        ['ambiguous', 'ambiguous'],
        ['insufficient-evidence', 'insufficient_evidence'],
      ]);
      expect(new Set(set.cases.map((entry) => entry.question)).size).toBe(3);
      for (const entry of set.cases) {
        expect(entry.plan.question).toBe(entry.question);
        expect(entry.plan.branches.length).toBeGreaterThan(0);
        expect(entry.stall).toBe(false);
      }
      expect(Object.isFrozen(set)).toBe(true);
      expect(Object.isFrozen(set.cases[0].plan)).toBe(true);
      // A set answers `questionOf` for each kind of spec.md §13.4.
      const providers = fixture();
      expect(['answerable', 'ambiguous', 'insufficient_evidence'].map((kind) => providers.questionOf(kind as FixtureCaseInput['kind']))).toEqual(set.cases.map((entry) => entry.question));
    });

    test('the section of README.md on the stored fixtures names the three questions of the default fixture set and the end of a run of another question', () => {
      const readme = readFileSync(join(import.meta.dir, '..', 'README.md'), 'utf8').split('\n');
      const heading = readme.indexOf('### Start the API and the worker without the web client');
      expect(heading).toBeGreaterThan(0);
      const section = readme.slice(heading, readme.indexOf('\n### ', heading)).join('\n');
      const providers = fixture();
      // The section states the count, and the reader can copy each question. A change of a question of the set changes
      // the section.
      expect(section).toContain('stored answers for three questions');
      for (const kind of ['answerable', 'ambiguous', 'insufficient_evidence'] as const) {
        expect(section).toContain(`\`${providers.questionOf(kind) as string}\``);
      }
      // The section states the end of a run of a question that the set does not hold, and the line of the worker.
      expect(section).toContain('`failed`');
      expect(section).toContain('`low_expected_value`');
      expect(section).toContain('The research found no meaningful evidence, so there is no report.');
      expect(section).toContain('no stored answer');
      expect(section).toContain('one line');
    });

    test('the same fixture inputs give the same outputs in two adapter sets, also after time passed', async () => {
      const first = fixture();
      const before = await outputsOf(first);
      expect(Object.keys(before).length).toBeGreaterThan(20);
      await Bun.sleep(20);
      const second = fixture();
      expect(await outputsOf(second)).toEqual(before);
      // A repeated call on the same set gives the same outputs.
      expect(await outputsOf(first)).toEqual(before);
    });

    test('the outputs do not depend on the order of the calls', async () => {
      const forward = await outputsOf(fixture());
      expect(await outputsOf(fixture(), true)).toEqual(forward);
    });

    test('the ledger records of the same calls are the same', async () => {
      const first = fixture();
      await outputsOf(first);
      const second = fixture();
      await outputsOf(second);
      expect(plain(await first.ledger.listAttempts(RUN_ID))).toEqual(plain(await second.ledger.listAttempts(RUN_ID)));
      expect(plain(await first.ledger.summarize(RUN_ID))).toEqual(plain(await second.ledger.summarize(RUN_ID)));
      // The calls make 30 logical calls. A call that repeats the request of an earlier call of the task gets the
      // stored answer of that call, and it records no attempt (spec.md §7.1). The repeated calls are the searches, the
      // extraction of the content and the plans that the calls of the claims and of the analyses make again.
      expect((await first.ledger.listAttempts(RUN_ID)).length).toBe(30);
    });

    test('a call that repeats the request of an earlier call of the task gets the stored answer and records no attempt', async () => {
      const providers = fixture();
      const before = await providers.search.search({ query: 'cost model' }, context());
      const limited = await providers.search.search({ query: 'cost model', maxResults: 2 }, context());
      const recorded = await providers.ledger.listAttempts(RUN_ID);
      expect(recorded).toHaveLength(2);
      // The same request in the same task: the ledger answers, and the adapter sends nothing.
      expect(await providers.search.search({ query: 'cost model' }, context())).toEqual(before);
      // A request with the same members in another order is the same request, also with another trace and reservation.
      expect(await providers.search.search({ maxResults: 2, query: 'cost model' }, { ...context(), traceId: 'trace_2', reservationId: 'reservation_2' })).toEqual(limited);
      expect(await providers.ledger.listAttempts(RUN_ID)).toEqual(recorded);
      // Another request, and the same request in another task, make a call.
      await providers.search.search({ query: 'cost model', maxResults: 1 }, context());
      await providers.search.search({ query: 'cost model' }, { ...context(), taskId: 'task_2' });
      expect(await providers.ledger.listAttempts(RUN_ID)).toHaveLength(recorded.length + 2);
    });

    test('the clock of the set is the only source of the retrieval time', async () => {
      const atNoon = await fixture().search.extract({ urls: [COST_MODEL_URL] }, context());
      const later = await fixture({ now: () => FIXTURE_TIME_MS + 5_000 }).search.extract({ urls: [COST_MODEL_URL] }, context());
      expect(atNoon[0].retrievedAt).toBe(RETRIEVED_AT);
      expect(later[0].retrievedAt).toBe('2026-11-27T12:00:05.000Z');
      expect({ ...later[0], retrievedAt: atNoon[0].retrievedAt }).toEqual(atNoon[0]);
      expect(FIXTURE_TIME_MS).toBe(Date.parse(RETRIEVED_AT));
    });

    test('search ranks the documents by the number of query terms that equal a keyword', async () => {
      const providers = fixture();
      const answerable = providers.questionOf('answerable') as string;
      const results = await providers.search.search({ query: answerable }, context());
      expect(results.map((result) => result.url)).toEqual([
        COST_MODEL_URL,
        'https://fixture.example.org/latency-targets',
        'https://fixture.example.org/news/cost-model-roundup',
        'https://fixture.example.org/token-pricing',
        'https://fixture.example.org/decode-speed',
      ]);
      expect(results[0]).toEqual({
        url: COST_MODEL_URL,
        title: 'Illustrative cost model of a deep research run',
        snippet:
          'Retrieval adds $0.200 to the shared research subtotal of $0.396, so search and extraction are nearly half of the research cost of an illustrative Deep run.',
        publishedAt: '2026-11-20T09:00:00.000Z',
        independenceGroup: 'cost-model',
      });
      // A document without a publication date has no `publishedAt` member, and one without a group has no `independenceGroup` member.
      expect(Object.keys(results[4]).sort()).toEqual(['snippet', 'title', 'url']);
      // The roundup is derivative reporting of the cost model, so it shares the group of the cost model.
      expect(results.map((result) => result.independenceGroup)).toEqual(['cost-model', undefined, 'cost-model', undefined, undefined]);
      expect(await providers.search.search({ query: answerable, maxResults: 2 }, context())).toEqual(results.slice(0, 2));
      // Capital letters and stop words do not change a search.
      expect(await providers.search.search({ query: `  HOW   do ${answerable.toUpperCase()}  ` }, context())).toEqual(results);
      expect(await providers.search.search({ query: UNKNOWN_QUESTION }, context())).toEqual([]);
    });

    test('a claim needs its quote in the captured text, so an excerpt can give fewer claims than the full content', async () => {
      const providers = fixture();
      const answerable = providers.questionOf('answerable') as string;
      const excerpts = await excerptSources(providers, answerable);
      const full = await contentSources(providers);
      const sources = [...excerpts, ...full];
      const fromExcerpts = await providers.research.extract({ question: answerable, objective: 'Find the cost shares.', sources: excerpts }, context());
      const fromFull = await providers.research.extract({ question: answerable, objective: 'Find the cost shares.', sources }, context());
      expect(fromExcerpts.claims).toHaveLength(2);
      expect(fromFull.claims).toHaveLength(9);
      expect(new Set(fromFull.claims.map((claim) => claim.text)).size).toBe(8);
      const documents = new Map(loadFixtureSet(DEFAULT_FIXTURE_SET).documents.map((document) => [document.canonicalUrl, document]));
      for (const claim of [...fromExcerpts.claims, ...fromFull.claims]) {
        const source = sources.find((candidate) => candidate.id === claim.sourceId) as SourceSnapshot;
        expect(source).toBeDefined();
        const document = documents.get(source.canonicalUrl) as { snippet: string; content: string };
        const captured = source.captureType === 'search_excerpt' ? document.snippet : document.content;
        expect(containsText(captured, claim.quote)).toBe(true);
        expect(source.contentHash).toBe(contentHashOf(captured));
      }
      // The main estimate is in the content of two documents. No excerpt has its quote.
      const main = fromFull.claims.filter((claim) => claim.text.includes('nearly half'));
      expect(main.map((claim) => claim.sourceId)).toEqual([full[0].id, full[6].id]);
      expect(main.every((claim) => sources.find((candidate) => candidate.id === claim.sourceId)?.captureType === 'full_content')).toBe(true);
    });

    test('the ambiguous question has two branches with competing hypotheses and a plan that states its assumptions', async () => {
      const providers = fixture();
      const ambiguous = providers.questionOf('ambiguous') as string;
      const plan = await providers.research.plan(ambiguous, context());
      expect(plan.branches).toHaveLength(2);
      const hypotheses = plan.branches.map((branch) => branch.hypothesis);
      expect(hypotheses[0]).toContain('programming language');
      expect(hypotheses[1]).toContain('snake');
      // spec.md §4.2: the plan states its assumptions. The member passes to the caller.
      const assumptions = (plan as unknown as { assumptions?: { id: string; text: string }[] }).assumptions;
      expect(assumptions?.map((assumption) => typeof assumption.id === 'string' && assumption.text.length > 0)).toEqual([true]);
      expect(plan.requiredQuestions.map((question) => question.id)).toEqual(['rq-meaning', 'rq-popularity']);
      // A search for the ambiguous question gives the documents of each meaning.
      const results = await providers.search.search({ query: ambiguous }, context());
      expect(results.map((result) => result.url)).toEqual([
        'https://fixture.example.org/python/language-survey',
        'https://fixture.example.org/python/language-docs',
        'https://fixture.example.org/python/snake',
      ]);
      // The decision provider is uncertain about the question.
      const entry = fixtureCase('ambiguous').classifications[0];
      expect(await providers.decisions.classify({ text: entry.text, labels: entry.labels }, context())).toEqual({ label: 'lookup', score: 0.5, uncertain: true });
      const claims = await providers.research.extract({ question: ambiguous, objective: 'o', sources: [...(await excerptSources(providers, ambiguous)), ...(await contentSources(providers))] }, context());
      // The claims answer two different meanings of the question.
      expect(claims.claims.map((claim) => claim.text)).toEqual([
        'In an illustrative 2026 survey, 38% of 2,000 developers wrote Python code.',
        'A count of projects is one measure of the popularity of a language.',
        'The reticulated python grows to a length of more than 6 meters.',
      ]);
    });

    test('the question with insufficient evidence gives sources but no claim and no follow-up query', async () => {
      const providers = fixture();
      const insufficient = providers.questionOf('insufficient_evidence') as string;
      const results = await providers.search.search({ query: insufficient }, context());
      expect(results.map((result) => result.url)).toContain('https://fixture.example.org/token-pricing');
      const sources = [...(await excerptSources(providers, insufficient)), ...(await contentSources(providers))];
      const extraction = await providers.research.extract({ question: insufficient, objective: 'Find a price for 2030.', sources }, context());
      expect(extraction).toEqual({ claims: [] });
      const plan = await providers.research.plan(insufficient, context());
      expect(plan.requiredQuestions).toEqual([{ id: 'rq-price-2030', text: insufficient, importance: 1 }]);
      const analysis = await providers.research.analyze({ objective: plan.branches[0].objective, contextSummary: 'One source lists current rates.' }, context());
      expect(analysis.followUpQueries).toEqual([]);
      expect(analysis.notes).toContain('No source states a price or a forecast for 2030');
      // A claim about the price of 2030 is not supported by the source that lists current rates.
      const judgment = fixtureCase('insufficient_evidence').judgments[0];
      expect(await providers.decisions.judge({ claim: judgment.claim, passage: judgment.passage }, context())).toEqual({ label: 'insufficient', score: 0.95 });
    });

    test('a question that the fixture set does not store gets a plan of two branches, no claim and uncertain decisions', async () => {
      const providers = fixture();
      const plan = await providers.research.plan(UNKNOWN_QUESTION, context());
      expect(plan.question).toBe(UNKNOWN_QUESTION);
      expect(plan.requiredQuestions).toEqual([{ id: 'rq-answer', text: UNKNOWN_QUESTION, importance: 1 }]);
      expect(plan.branches.map((branch) => branch.id)).toEqual(['b-primary', 'b-counter']);
      for (const branch of plan.branches) {
        expect(branch.requiredQuestionIds).toEqual(['rq-answer']);
        expect(branch.queries[0].length).toBeGreaterThan(0);
      }
      expect(plan.branches[1].hypothesis).toBeUndefined();
      expect(plan.branches[1].queries).toEqual(['lantern holds tide gauge north basin limitations']);
      // A long question gives the second branch a query of its first eight terms.
      const long = 'Which alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lantern weighs more?';
      const longPlan = await providers.research.plan(long, context());
      expect(longPlan.branches.map((branch) => branch.queries)).toEqual([
        [long],
        ['alpha bravo charlie delta echo foxtrot golf hotel limitations'],
      ]);
      const extraction = await providers.research.extract({ question: UNKNOWN_QUESTION, objective: 'o', sources: await contentSources(providers) }, context());
      expect(extraction).toEqual({ claims: [] });
      const analysis = await providers.research.analyze({ objective: 'An objective that the set does not store.', contextSummary: 's' }, context());
      expect(analysis.followUpQueries).toEqual([]);
      expect(analysis.notes).toContain('stores no analysis');
      expect(await providers.decisions.classify({ text: 'An unknown text.', labels: ['first', 'second'] }, context())).toEqual({ label: 'first', uncertain: true });
      expect(await providers.decisions.score({ prompt: 'p', candidate: 'c' }, context())).toEqual({ label: 'score', uncertain: true });
    });

    test('the adapters tell the process when they make the plan of a question that the fixture set does not store, and at no other call', async () => {
      const notices: { runId: string; taskId: string }[] = [];
      const providers = fixture({ onGenericPlan: (call) => { notices.push({ ...call }); } });
      // One call that makes a general plan gives one notice. The notice names the run and the task of the call.
      await providers.research.plan(UNKNOWN_QUESTION, context({ runId: 'run_unstored', taskId: 'task_plan' }));
      expect(notices).toEqual([{ runId: 'run_unstored', taskId: 'task_plan' }]);
      notices.length = 0;
      // A repeated call with the same request in the same task gets the stored answer of the ledger. It makes no plan.
      await providers.research.plan(UNKNOWN_QUESTION, context({ runId: 'run_unstored', taskId: 'task_plan' }));
      expect(notices).toEqual([]);
      // The same question in capital letters is another request for the ledger. It makes a plan, and the notice comes
      // again.
      await providers.research.plan(UNKNOWN_QUESTION.toUpperCase(), context({ taskId: 'task_other_case' }));
      expect(notices).toEqual([{ runId: RUN_ID, taskId: 'task_other_case' }]);
      notices.length = 0;
      // The match key of a stored question accepts a difference of case and of whitespace. These plans are stored.
      const answerable = providers.questionOf('answerable') as string;
      await providers.research.plan(answerable.toUpperCase(), context());
      await providers.research.plan(answerable.replaceAll(' ', '   '), context());
      for (const kind of ['ambiguous', 'insufficient_evidence'] as const) {
        await providers.research.plan(providers.questionOf(kind) as string, context());
      }
      // The other adapters make no plan.
      await providers.search.search({ query: 'lantern tide gauge' }, context());
      await providers.research.extract({ question: UNKNOWN_QUESTION, objective: 'o', sources: await contentSources(providers) }, context());
      await providers.research.analyze({ objective: 'Find the lost lantern.', contextSummary: 's' }, context());
      await providers.decisions.classify({ text: 'An unknown text.', labels: ['first', 'second'] }, context());
      await providers.decisions.judge({ claim: 'A claim.', passage: 'A passage.' }, context());
      await providers.decisions.score({ prompt: 'p', candidate: 'c' }, context());
      expect(notices).toEqual([]);
      // Without the function, the adapters give the same answers.
      const plain = fixture();
      expect(await plain.research.plan(UNKNOWN_QUESTION, context())).toEqual(await providers.research.plan(UNKNOWN_QUESTION, context()));
      expect(plain.questionOf('answerable')).toBe(providers.questionOf('answerable'));
    });

    test('a question of stop words only gives the query "limitations" to the branch for counter-evidence', async () => {
      const providers = fixture();
      const question = 'What is it?';
      expect(termsOf(question)).toEqual([]);
      const plan = await providers.research.plan(question, context());
      expect(plan.branches.map((branch) => branch.queries)).toEqual([[question], ['limitations']]);
    });

    test('each query of a plan is a query that the search accepts, also for a question at the limit of the topic', async () => {
      const providers = fixture();
      const SUFFIX = ' limitations';
      const words = Array.from({ length: 8 }, (_, index) => String(index).repeat(498));
      // [label, question]: one word, eight long words and a ninth word, and one word of letters with two code units.
      const QUESTIONS: readonly [string, string][] = [
        ['one word', 'x'.repeat(CONTRACT_LIMITS.topicChars)],
        ['eight long words and a ninth word', `${words.join(' ')} tail`],
        ['one word of letters with two code units', '\u{10400}'.repeat(CONTRACT_LIMITS.topicChars)],
      ];
      for (const [label, question] of QUESTIONS) {
        const subject = termsOf(question).slice(0, 8).join(' ');
        const plan = await providers.research.plan(question, context());
        const queries = plan.branches.flatMap((branch) => branch.queries);
        // The first branch searches for the question. The second branch searches for the start of the subject.
        expect([label, queries[0]]).toEqual([label, question]);
        expect([label, queries[1].startsWith(subject.slice(0, 100)), queries[1].endsWith(SUFFIX)]).toEqual([label, true, true]);
        expect([label, Array.from(queries[1]).length]).toEqual([
          label,
          Math.min(PROVIDER_LIMITS.queryChars, Array.from(subject).length + SUFFIX.length),
        ]);
        for (const query of queries) {
          // A query above the limit would give an `invalid_input` error.
          expect([label, Array.isArray(await providers.search.search({ query }, context()))]).toEqual([label, true]);
        }
      }
    });

    test('a claim needs a source whose content hash is the hash of the text of the fixture set', async () => {
      const providers = fixture();
      const answerable = providers.questionOf('answerable') as string;
      const results = await providers.search.search({ query: answerable }, context());
      const stored = excerptSnapshotOf(results[1], { runId: RUN_ID, retrievedAt: RETRIEVED_AT, provider: 'fixture' }, SITE);
      // The same link and capture type as `stored`, but the hash of another text. The adapter does not know that text.
      const changed: SourceSnapshot = { ...stored, id: 'src_other_text', contentHash: contentHashOf('Another text.') };
      const claim = { text: 'Fast research has an evidence-collection budget of 8 seconds.', quote: 'Fast research has an evidence-collection budget of 8 seconds', sourceId: stored.id };
      const claimsOf = async (sources: SourceSnapshot[]): Promise<unknown> =>
        (await providers.research.extract({ question: answerable, objective: 'o', sources }, context())).claims;
      expect(await claimsOf([stored])).toEqual([claim]);
      // A source with another hash can hold no quote of the set.
      expect(await claimsOf([changed])).toEqual([]);
      // The source with another hash comes first. It gives no claim, and the stored source gives the claim.
      expect(await claimsOf([changed, stored])).toEqual([claim]);
      // The link of the source is in a second form. The adapter finds the document by its canonical link.
      const second = results[1];
      const fragment = excerptSnapshotOf({ ...second, url: `${second.url}#` }, { runId: RUN_ID, retrievedAt: RETRIEVED_AT, provider: 'fixture' }, SITE);
      expect(await claimsOf([fragment])).toEqual([{ ...claim, sourceId: fragment.id }]);
    });

    test('a stored decision needs the same labels. Other labels give an uncertain decision', async () => {
      const providers = fixture();
      const stored = fixtureCase('answerable').classifications[0];
      expect(stored.decision).toEqual({ label: 'synthesis', score: 0.9 });
      expect(await providers.decisions.classify({ text: stored.text, labels: stored.labels }, context())).toEqual({ label: 'synthesis', score: 0.9 });
      // Capital letters and whitespace do not change the key of a stored decision.
      expect(await providers.decisions.classify({ text: ` ${stored.text.toUpperCase()} `, labels: stored.labels.map((label) => label.toUpperCase()) }, context())).toEqual({ label: 'synthesis', score: 0.9 });
      expect(await providers.decisions.classify({ text: stored.text, labels: ['lookup', 'synthesis'] }, context())).toEqual({ label: 'lookup', uncertain: true });
    });

    test('a judgment without a stored verdict depends on the text of the passage', async () => {
      const providers = fixture();
      // Only whitespace can differ between the claim and the passage.
      const supports = await providers.decisions.judge({ claim: 'snakes without   venom', passage: 'Pythons are snakes without\nvenom. They live on three continents.' }, context());
      expect(supports).toEqual({ label: 'supports', score: 1 });
      const insufficient = await providers.decisions.judge({ claim: 'a length of more than 6 meters', passage: 'Pythons are snakes without venom.' }, context());
      expect(insufficient).toEqual({ label: 'insufficient', score: 0, uncertain: true });
      // A stored verdict comes first. The text rule cannot give `contradicts`.
      const contradicts = fixtureCase('answerable').judgments[1];
      expect(await providers.decisions.judge({ claim: contradicts.claim, passage: contradicts.passage }, context())).toEqual({ label: 'contradicts', score: 0.7 });
    });

    test('a stored score answers its prompt and its candidate. Each other pair gives no score', async () => {
      const providers = fixture();
      const stored = fixtureCase('answerable').scores[0];
      expect(stored.decision).toEqual({ label: 'score', score: 0.6 });
      expect(await providers.decisions.score({ prompt: stored.prompt, candidate: stored.candidate }, context())).toEqual({ label: 'score', score: 0.6 });
      // Capital letters and whitespace do not change the key of a stored score.
      expect(await providers.decisions.score({ prompt: ` ${stored.prompt.toUpperCase()} `, candidate: stored.candidate }, context())).toEqual({ label: 'score', score: 0.6 });
      for (const other of [{ prompt: 'Another prompt.', candidate: stored.candidate }, { prompt: stored.prompt, candidate: 'rq-other' }]) {
        expect(await providers.decisions.score(other, context())).toEqual({ label: 'score', uncertain: true });
      }
    });

    test('each fixture call records its usage and its charge under the kind that fits it', async () => {
      const providers = fixture();
      for (const entry of fixtureCalls(providers)) await entry.run(entry.request, context());
      const byOperation = new Map((await providers.ledger.listAttempts(RUN_ID)).map((attempt) => [attempt.operation, attempt]));
      expect([...byOperation.keys()]).toEqual(['search', 'extract', 'plan', 'extract_claims', 'analyze', 'classify', 'judge', 'score']);
      // A search call and an extraction state their charge.
      for (const operation of ['search', 'extract'] as const) {
        const attempt = byOperation.get(operation) as ProviderAttempt;
        expect([attempt.status, attempt.charge, attempt.usage]).toEqual([
          'succeeded',
          { kind: 'reported', costMicroUsd: operation === 'search' ? FIXTURE_PRICES.searchCallMicroUsd : FIXTURE_PRICES.extractCallMicroUsd },
          undefined,
        ]);
      }
      // A model call states no charge. The adapter estimates it from the tokens.
      const plan = byOperation.get('plan') as ProviderAttempt;
      expect(plan.usage).toEqual({ inputTokens: 11, outputTokens: 197 });
      // 11 input tokens cost 5.5 micro-USD, and the estimate rounds up. Each output token costs 1 micro-USD.
      expect(plan.charge).toEqual({ kind: 'estimated', costMicroUsd: 6 + 197 });
      expect(plan.reservation).toEqual({ costMicroUsd: 3_048, requests: 1, inputTokens: 2_000, outputTokens: 2_048 });
      for (const operation of ['extract_claims', 'analyze', 'classify', 'judge', 'score'] as const) {
        const attempt = byOperation.get(operation) as ProviderAttempt;
        expect([attempt.status, attempt.charge?.kind]).toEqual(['succeeded', 'estimated']);
        expect(Number.isSafeInteger(attempt.charge?.costMicroUsd)).toBe(true);
        for (const count of Object.values(attempt.usage ?? {})) expect(Number.isSafeInteger(count)).toBe(true);
        expect(attempt.reservation.requests).toBe(1);
      }
    });

    test('each model call states its input tokens, its output tokens and its estimated charge', async () => {
      const providers = fixture();
      const answerable = providers.questionOf('answerable') as string;
      const stored = fixtureCase('answerable');
      const objective = 'Find the shares of retrieval in the cost of a research run.';
      const contextSummary = 'A summary of the branch.';
      const claim = 'Only a billable API call spends money.';
      const values: Record<string, unknown> = {
        plan: await providers.research.plan(answerable, context()),
        extract_claims: await providers.research.extract({ question: answerable, objective: 'Find the cost shares.', sources: [] }, context()),
        analyze: await providers.research.analyze({ objective, contextSummary }, context()),
        classify: await providers.decisions.classify({ text: stored.classifications[0].text, labels: stored.classifications[0].labels }, context()),
        judge: await providers.decisions.judge({ claim, passage: claim }, context()),
        score: await providers.decisions.score({ prompt: 'How important is the gap?', candidate: 'rq-cost-shares' }, context()),
      };
      // The input tokens are the words of the request. The output tokens are the words of the answer as JSON.
      const inputWords: Record<string, number> = {
        plan: asciiWords(answerable),
        extract_claims: asciiWords(answerable) + asciiWords('Find the cost shares.'),
        analyze: asciiWords(objective) + asciiWords(contextSummary),
        classify: asciiWords(stored.classifications[0].text) + asciiWords(stored.classifications[0].labels.join(' ')),
        judge: asciiWords(claim) + asciiWords(claim),
        score: asciiWords('How important is the gap?') + asciiWords('rq-cost-shares'),
      };
      // [operation, input tokens, output tokens, the estimated charge in micro-USD]
      const EXPECTED: readonly [ProviderOperation, number, number, number][] = [
        ['plan', 11, 197, 203],
        ['extract_claims', 15, 1, 9],
        ['analyze', 17, 11, 20],
        ['classify', 15, 5, 1],
        ['judge', 14, 4, 1],
        ['score', 8, 4, 1],
      ];
      const byOperation = new Map((await providers.ledger.listAttempts(RUN_ID)).map((attempt) => [attempt.operation, attempt]));
      expect([...byOperation.keys()]).toEqual(EXPECTED.map(([operation]) => operation));
      for (const [operation, inputTokens, outputTokens, costMicroUsd] of EXPECTED) {
        const attempt = byOperation.get(operation) as ProviderAttempt;
        expect([operation, attempt.usage, attempt.charge]).toEqual([operation, { inputTokens, outputTokens }, { kind: 'estimated', costMicroUsd }]);
        expect([operation, inputWords[operation], asciiWords(JSON.stringify(values[operation]))]).toEqual([operation, inputTokens, outputTokens]);
      }
      // The titles of the sources are a part of the input tokens of `extract`.
      const results = await providers.search.search({ query: answerable }, context());
      const sources = results.map((result) => excerptSnapshotOf(result, { runId: RUN_ID, retrievedAt: '2026-11-27T12:00:00.000Z', provider: 'fixture' }, SITE));
      const extraction = await providers.research.extract({ question: answerable, objective: 'Find the cost shares.', sources }, context());
      const withSources = (await providers.ledger.listAttempts(RUN_ID)).at(-1) as ProviderAttempt;
      const titleWords = results.reduce((count, result) => count + asciiWords(result.title), 0);
      const outputTokens = asciiWords(JSON.stringify(extraction));
      expect(titleWords).toBeGreaterThan(0);
      expect([withSources.usage, withSources.charge]).toEqual([
        { inputTokens: 15 + titleWords, outputTokens },
        { kind: 'estimated', costMicroUsd: Math.ceil((15 + titleWords) / 2) + outputTokens },
      ]);
    });

    test('a charge above the reservation stays in the total of the run', async () => {
      const providers = fixture();
      // A summary of 20,000 words needs more input tokens than the call reserved.
      const summaryText = 'word '.repeat(20_000).trim();
      await providers.research.analyze({ objective: 'An objective that the set does not store.', contextSummary: summaryText }, context());
      const [attempt] = await providers.ledger.listAttempts(RUN_ID);
      expect(attempt.usage?.inputTokens).toBe(20_008);
      expect(attempt.reservation.costMicroUsd).toBe(6_048);
      expect(attempt.charge?.kind).toBe('estimated');
      expect((attempt.charge?.costMicroUsd as number) - 6_048).toBeGreaterThan(0);
      const totals = await providers.ledger.summarize(RUN_ID);
      expect(totals.excessMicroUsd).toBe((attempt.charge?.costMicroUsd as number) - 6_048);
      expect(totals.estimatedCostMicroUsd).toBe(attempt.charge?.costMicroUsd as number);
    });

    test('one ledger for the fixture adapters and the local corpus keeps their usage apart', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const providers = fixture({ ledger });
      const local = corpus({ ledger });
      for (const entry of [...fixtureCalls(providers), ...corpusCalls(local)]) await entry.run(entry.request, context());
      const summary = await ledger.summarize(RUN_ID);
      expect(summary.byProvider.map((group) => [group.provider, group.attempts, group.succeeded, group.reportedCostMicroUsd, group.reservedMicroUsd])).toEqual([
        ['fixture', 8, 8, FIXTURE_PRICES.searchCallMicroUsd + FIXTURE_PRICES.extractCallMicroUsd, 3_048 + 1_000 + 2_500 + 7_536 + 6_048 + 26 + 26 + 26],
        ['local_corpus', 2, 2, 0, 0],
      ]);
      expect(summary.byProvider[1]).toMatchObject({ estimatedCostMicroUsd: 0, uncertainCostMicroUsd: 0, pendingReservationMicroUsd: 0, excessMicroUsd: 0 });
      expect(summary.attempts).toBe(10);
    });

    /** A set with one more case whose `plan` call gives no answer. The clock moves. */
    function stalled(): FixtureProviders {
      const copy = structuredClone(DEFAULT_FIXTURE_SET);
      return fixture({ fixtures: { ...copy, name: 'with-a-stalled-case', cases: [...copy.cases, STALLED_CASE] }, now: () => Math.round(performance.now()) });
    }

    test('a fixture call that gives no answer ends no later than the deadline of the stage', async () => {
      const providers = stalled();
      const budgetMs = 60;
      const started = performance.now();
      const error = await rejectionOf(() => providers.research.plan(STALL_QUESTION, context({ deadlineMs: Math.round(performance.now()) + budgetMs })));
      const elapsedMs = performance.now() - started;
      expect([error.code, error.sent, error.provider, error.operation]).toEqual(['timeout', true, 'fixture', 'plan']);
      expect(elapsedMs).toBeGreaterThanOrEqual(budgetMs - 5);
      expect(elapsedMs).toBeLessThan(budgetMs + 2_000);
      const attempts = await providers.ledger.listAttempts(RUN_ID);
      // One attempt: the adapter did not send the request again.
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        operation: 'plan',
        status: 'failed',
        error: { code: 'timeout', sent: true, retryable: true },
        charge: { kind: 'uncertain', costMicroUsd: 3_048 },
      });
      expect(attempts[0].timeoutMs).toBeLessThanOrEqual(budgetMs);
    });

    test('the cancellation signal ends a fixture call that gives no answer', async () => {
      const providers = stalled();
      const controller = new AbortController();
      const pending = providers.research.plan(STALL_QUESTION, context({ signal: controller.signal }));
      await Bun.sleep(5);
      controller.abort();
      const error = await rejectionOf(() => pending);
      expect([error.code, error.sent]).toEqual(['cancelled', true]);
      const attempts = await providers.ledger.listAttempts(RUN_ID);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ status: 'failed', error: { code: 'cancelled', sent: true }, charge: { kind: 'uncertain', costMicroUsd: 3_048 } });
    });

    test('the adapters implement the ports and have no method that retries, queues or schedules', () => {
      const providers = fixture();
      // Each adapter agrees with its port.
      const search: SearchProvider = providers.search;
      const research: ResearchModel = providers.research;
      const decisions: DecisionProvider = providers.decisions;
      const local: SearchProvider = createLocalCorpusSearchProvider({ documents: [] });
      expect([typeof search.search, typeof research.plan, typeof research.extract, typeof research.analyze, typeof decisions.classify, typeof decisions.judge, typeof decisions.score, typeof local.search]).toEqual(Array.from({ length: 8 }, () => 'function'));
      const methodNames = (value: object): string[] => Object.entries(value).filter(([, member]) => typeof member === 'function').map(([name]) => name).sort();
      expect(methodNames(providers.search)).toEqual(['extract', 'search']);
      expect(methodNames(providers.research)).toEqual(['analyze', 'extract', 'plan']);
      expect(methodNames(providers.decisions)).toEqual(['classify', 'judge', 'score']);
      expect(methodNames(local)).toEqual(['extract', 'search']);
    });

    test('the fixture mode is labeled in development', () => {
      for (const environment of ['development', ENVIRONMENT, 'local', '']) {
        const providers = createFixtureProviders({ environment });
        expect([providers.mode, providers.label]).toEqual(['fixture', FIXTURE_MODE_LABEL]);
      }
      expect(FIXTURE_MODE_LABEL).toBe('FIXTURE MODE: stored test fixtures, not live providers');
    });

    test('each source and each attempt of the fixture mode is labeled as a fixture', async () => {
      const providers = fixture();
      const snapshots = await providers.search.extract({ urls: ALL_FIXTURE_URLS }, context());
      expect(snapshots).toHaveLength(ALL_FIXTURE_URLS.length);
      expect(new Set(snapshots.map((snapshot) => snapshot.provider))).toEqual(new Set(['fixture']));
      for (const snapshot of snapshots) expect(snapshot.contentRef.startsWith('fixture/')).toBe(true);
      // A link that the set does not have gives no snapshot. A link in a second form gives one snapshot.
      const again = await providers.search.extract({ urls: [FIXTURE_URL, 'https://fixture.example.org/unknown', `${FIXTURE_URL}#`] }, context());
      expect(again.map((snapshot) => snapshot.id)).toEqual([snapshots[0]?.id]);
      expect(again[0]?.url).toBe(FIXTURE_URL);
      // A snapshot keeps the link that the caller gave. Its canonical link and its identifier are those of the document.
      const fragment = await providers.search.extract({ urls: [`${FIXTURE_URL}#`] }, context());
      expect([fragment[0]?.url, fragment[0]?.canonicalUrl, fragment[0]?.id]).toEqual([`${FIXTURE_URL}#`, FIXTURE_URL, snapshots[0]?.id]);
      expect((await providers.ledger.listAttempts(RUN_ID)).map((attempt) => attempt.provider)).toEqual(['fixture', 'fixture', 'fixture']);
    });

    test('production refuses the fixture mode by option', () => {
      let refused: unknown;
      try {
        createFixtureProviders({ environment: 'production', fixtures: DEFAULT_FIXTURE_SET });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(FixtureModeRefusedError);
      const error = refused as FixtureModeRefusedError;
      expect([error.code, error.environment, error.name]).toEqual(['fixture_mode_refused', 'production', 'FixtureModeRefusedError']);
      expect(error.message).toContain('production');
      expect(error).not.toBeInstanceOf(ProviderError);
    });

    /** Runs `call` with `NODE_ENV` set to `environment`. The variable has its old value afterwards. */
    function withNodeEnvironment(environment: string, call: () => void): void {
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = environment;
      try {
        call();
      } finally {
        if (previous === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previous;
      }
    }

    test('production refuses the fixture mode by NODE_ENV', () => {
      withNodeEnvironment('production', () => {
        expect(() => createFixtureProviders()).toThrow(FixtureModeRefusedError);
        // An explicit environment that is not production comes before NODE_ENV.
        expect(createFixtureProviders({ environment: 'development' }).mode).toBe('fixture');
      });
    });

    test('without NODE_ENV the fixture mode is labeled and is not refused', () => {
      const previous = process.env.NODE_ENV;
      withNodeEnvironment('', () => {
        delete process.env.NODE_ENV;
        expect(createFixtureProviders().label).toBe(FIXTURE_MODE_LABEL);
      });
      // The variable has its old value after the test.
      expect(process.env.NODE_ENV).toBe(previous);
    });

    for (const environment of ['development', ENVIRONMENT]) {
      test(`NODE_ENV ${environment} labels the fixture mode and does not refuse it`, () => {
        withNodeEnvironment(environment, () => {
          expect(createFixtureProviders().label).toBe(FIXTURE_MODE_LABEL);
        });
      });
    }

    /** A copy of the default set with a member `extra` at `target`. The schema knows no such member. */
    function withExtraMember(target: 'root' | 'document' | 'case'): unknown {
      const set = structuredClone(DEFAULT_FIXTURE_SET);
      if (target === 'root') return { ...set, extra: true };
      const owner: Record<string, unknown> = target === 'document' ? set.documents[0] : set.cases[0];
      const withExtra: Record<string, unknown> = { ...owner, extra: true };
      if (target === 'document') set.documents[0] = withExtra as typeof set.documents[0];
      else set.cases[0] = withExtra as typeof set.cases[0];
      return set;
    }

    // [label, the set, the member that the error names. An unknown member of the root has no path: the message names the member.]
    const SET_SHAPES: readonly [string, unknown, string][] = [
      ['a version above 1', { ...structuredClone(DEFAULT_FIXTURE_SET), version: 2 }, 'version'],
      ['an unknown member of the root', withExtraMember('root'), ''],
      ['an unknown member of a document', withExtraMember('document'), 'documents[0]'],
      ['an unknown member of a case', withExtraMember('case'), 'cases[0]'],
      ['a document with a relative link', changedSet((set) => void (set.documents[0].url = '/report-1')), 'documents[0].url'],
      ['a document with a file link', changedSet((set) => void (set.documents[0].url = 'file:///report-1')), 'documents[0].url'],
      ['a document with a link that has a user name and a password', changedSet((set) => void (set.documents[0].url = 'https://reader:secret@fixture.example.org/report-1')), 'documents[0].url'],
      ['a document without keywords', changedSet((set) => void (set.documents[0].keywords = [])), 'documents[0].keywords'],
      ['a document with a blank title', changedSet((set) => void (set.documents[0].title = ' ')), 'documents[0].title'],
      ['a case of an unknown kind', changedSet((set) => void (set.cases[0].kind = 'other' as never)), 'cases[0].kind'],
      ['a judgment whose label is not a relation', changedSet((set) => void (set.cases[0].judgments[0].decision.label = 'maybe' as never)), 'cases[0].judgments[0].decision.label'],
      ['a score above 1', changedSet((set) => void (set.cases[0].scores[0].decision.score = 2)), 'cases[0].scores[0].decision.score'],
      ['text instead of a set', 'not a set', ''],
    ];

    for (const [label, value, detail] of SET_SHAPES) {
      test(`a fixture set with ${label} does not load`, () => {
        let refused: unknown;
        try {
          loadFixtureSet(value);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        const error = refused as ProviderError;
        expect([error.code, error.provider, error.operation, error.sent, error.detail]).toEqual(['invalid_response', 'fixture', 'load', false, detail]);
        expect(error.message).toContain('The fixture set is not valid.');
        if (label.includes('unknown member')) {
          expect(error.message).toContain('Unrecognized key: "extra"');
          expect(error.message.startsWith(detail === '' ? 'The fixture set' : `The fixture set is not valid. ${detail}: `)).toBe(true);
        }
        expect(() => createFixtureProviders({ environment: ENVIRONMENT, fixtures: value })).toThrow(ProviderError);
      });
    }

    // [label, the change, the member that the error names]
    const SET_RULES: readonly [string, (set: FixtureSetInput) => void, string][] = [
      ['a document id that occurs twice', (set) => void (set.documents[1].id = set.documents[0].id), 'documents[1].id'],
      ['two documents with one canonical link', (set) => void (set.documents[1].url = 'https://FIXTURE.example.org/cost-model'), 'documents[1].url'],
      ['a case id that occurs twice', (set) => void (set.cases[1].id = set.cases[0].id), 'cases[1].id'],
      ['two cases with one question', (set) => {
        set.cases[1].question = `  ${set.cases[0].question.toUpperCase()} `;
        set.cases[1].plan.question = set.cases[0].question;
      }, 'cases[1].question'],
      ['a plan that answers another question', (set) => void (set.cases[0].plan.question = 'Another question?'), 'cases[0].plan.question'],
      ['a required question id that occurs twice', (set) => void (set.cases[0].plan.requiredQuestions[1].id = set.cases[0].plan.requiredQuestions[0].id), 'cases[0].plan.requiredQuestions[1].id'],
      ['a branch id that occurs twice', (set) => void (set.cases[0].plan.branches[1].id = set.cases[0].plan.branches[0].id), 'cases[0].plan.branches[1].id'],
      ['a branch that requires an unknown question', (set) => void set.cases[0].plan.branches[0].requiredQuestionIds.push('rq-missing'), 'cases[0].plan.branches[0].requiredQuestionIds'],
      ['an analysis of an unknown branch', (set) => void (set.cases[0].analyses[0].branchId = 'b-missing'), 'cases[0].analyses[0].branchId'],
      ['two analyses of one branch', (set) => void (set.cases[0].analyses[1].branchId = set.cases[0].analyses[0].branchId), 'cases[0].analyses[1].branchId'],
      ['a claim of an unknown document', (set) => void (set.cases[0].claims[0].document = 'no-such-document'), 'cases[0].claims[0].document'],
      ['a claim quote that is not in the content of its document', (set) => void (set.cases[0].claims[0].quote = 'This sentence is in no document.'), 'cases[0].claims[0].quote'],
      ['a stored label that is not one of the labels of the request', (set) => void (set.cases[0].classifications[0].decision.label = 'a-label-not-requested'), 'cases[0].classifications[0].decision.label'],
      ['two branches with one objective and an analysis', (set) => void (set.cases[1].plan.branches[0].objective = set.cases[0].plan.branches[0].objective), 'cases'],
    ];

    for (const [label, change, detail] of SET_RULES) {
      test(`a fixture set with ${label} does not load`, () => {
        let refused: unknown;
        try {
          loadFixtureSet(changedSet(change));
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        const error = refused as ProviderError;
        expect([error.code, error.operation, error.detail]).toEqual(['invalid_response', 'load', detail]);
        expect(error.message.length).toBeGreaterThan(0);
      });
    }

    test('the loader leaves the data of the caller as it was', async () => {
      const data = structuredClone(DEFAULT_FIXTURE_SET);
      // A member that `ResearchPlan` does not define passes with its own objects.
      const branch = data.cases[0].plan.branches[0] as unknown as { assumptions?: object[] };
      branch.assumptions = [{ id: 'asm-first', text: 'The first source is available.' }];
      const providers = fixture({ fixtures: data });
      const question = providers.questionOf('answerable') as string;
      const before = await providers.research.plan(question, context());
      expect(Object.isFrozen(data.cases[0].plan)).toBe(false);
      expect(Object.isFrozen(data.cases[0].plan.branches)).toBe(false);
      expect(Object.isFrozen(data.documents[0])).toBe(false);
      expect([Object.isFrozen(branch.assumptions), Object.isFrozen(branch.assumptions?.[0])]).toEqual([false, false]);
      // The plan of the adapter has a frozen copy of the member.
      const assumptions = (before.branches[0] as unknown as { assumptions: object[] }).assumptions;
      expect([Object.isFrozen(assumptions), Object.isFrozen(assumptions[0]), assumptions[0] === branch.assumptions?.[0]]).toEqual([true, true, false]);
      // A change of the data after the load changes no output.
      data.cases[0].plan.branches[0].objective = 'Changed after the load.';
      data.cases[0].analyses[0].notes = 'Changed after the load.';
      expect(await providers.research.plan(question, context())).toEqual(before);
    });

    test('a plan is frozen, so that a caller cannot change the set', async () => {
      const providers = fixture();
      const plan = await providers.research.plan(providers.questionOf('answerable') as string, context());
      expect(Object.isFrozen(plan)).toBe(true);
      expect(Object.isFrozen(plan.branches)).toBe(true);
      expect(() => void (plan.branches[0].objective = 'Changed.')).toThrow();
    });

    test('stored analyses and decisions are frozen, so that a caller cannot change the set', async () => {
      const providers = fixture();
      const stored = fixtureCase('answerable');
      const plan = await providers.research.plan(providers.questionOf('answerable') as string, context());
      const analysis = await providers.research.analyze({ objective: plan.branches[0].objective, contextSummary: 's' }, context());
      const decision = await providers.decisions.classify({ text: stored.classifications[0].text, labels: stored.classifications[0].labels }, context());
      const verdict = await providers.decisions.judge({ claim: stored.judgments[0].claim, passage: stored.judgments[0].passage }, context());
      const score = await providers.decisions.score({ prompt: stored.scores[0].prompt, candidate: stored.scores[0].candidate }, context());
      for (const answer of [analysis, analysis.followUpQueries, decision, verdict, score]) expect(Object.isFrozen(answer)).toBe(true);
      expect([decision, verdict, score]).toEqual([{ label: 'synthesis', score: 0.9 }, stored.judgments[0].decision, { label: 'score', score: 0.6 }]);
    });

    test('a custom fixture set answers for its own question', async () => {
      const data = structuredClone(DEFAULT_FIXTURE_SET);
      const custom: FixtureCaseInput = {
        ...STALLED_CASE,
        id: 'custom',
        stall: false,
        question: 'What does the harbor lantern weigh?',
        plan: { question: 'What does the harbor lantern weigh?', requiredQuestions: [{ id: 'rq-lantern', text: 'What does the harbor lantern weigh?', importance: 0.5 }], branches: [{ id: 'b-lantern', objective: 'Weigh the lantern of the harbor.', requiredQuestionIds: ['rq-lantern'], queries: ['harbor lantern weight'], assumptions: [{ id: 'asm-unit', text: 'The weight is in kilograms.' }] }] },
        analyses: [{ branchId: 'b-lantern', followUpQueries: ['harbor lantern mass'], notes: 'One source states the weight.' }],
      };
      // A keyword matches a query term also when capital letters differ.
      const lantern = {
        id: 'harbor-lantern',
        // A link in another form: the canonical link is `https://fixture.example.org/harbor-lantern`.
        url: 'https://FIXTURE.example.org:443/harbor-lantern',
        title: 'The lantern of the north harbor',
        keywords: ['Harbor', 'LANTERN', 'weigh'],
        snippet: 'The lantern of the north harbor weighs 40 kilograms.',
        content: 'The lantern of the north harbor weighs 40 kilograms. The harbor authority replaced it in an illustrative year.',
      };
      const providers = fixture({ fixtures: { ...data, documents: [...data.documents, lantern], cases: [...data.cases, custom] } });
      // A search result keeps the link of the set. The adapter finds the document by its canonical link.
      expect((await providers.search.search({ query: 'the harbor LANTERN' }, context())).map((result) => result.url)).toEqual([
        'https://FIXTURE.example.org:443/harbor-lantern',
      ]);
      const lanternContent = await providers.search.extract({ urls: ['https://fixture.example.org/harbor-lantern'] }, context());
      expect(lanternContent.map((snapshot) => [snapshot.url, snapshot.canonicalUrl, snapshot.contentHash])).toEqual([
        ['https://fixture.example.org/harbor-lantern', 'https://fixture.example.org/harbor-lantern', contentHashOf(lantern.content)],
      ]);
      const plan = await providers.research.plan(custom.question, context());
      expect(plan.branches[0].queries).toEqual(['harbor lantern weight']);
      // A member that `ResearchPlan` does not define passes to the caller at each depth of the branch.
      expect((plan.branches[0] as unknown as { assumptions: unknown }).assumptions).toEqual([{ id: 'asm-unit', text: 'The weight is in kilograms.' }]);
      expect(await providers.research.analyze({ objective: plan.branches[0].objective, contextSummary: 's' }, context())).toEqual({ followUpQueries: ['harbor lantern mass'], notes: 'One source states the weight.' });
      expect(providers.questionOf('answerable')).toBe(data.cases[0].question);
    });
  });

  // The text of the message of the contract for each reason that makes a link unsafe for a source.
  const UNSAFE_PHRASE: Readonly<Partial<Record<ContractIssueReason, string>>> = {
    invalid_url: 'Expected an absolute http or https URL',
    unsafe_uri_scheme: 'Unsafe URI scheme',
    url_with_credentials: 'Source link must not embed a user name or password',
  };

  describe('requests', () => {
    for (const family of FAMILIES) {
      for (const entry of family.calls()) {
        test(`${family.name}: ${entry.name} refuses each malformed request with one error and sends nothing`, async () => {
          expect(entry.badRequests.length).toBeGreaterThan(5);
          for (const [label, request] of entry.badRequests) {
            const error = await rejectionOf(() => entry.run(request, context()));
            expect([label, error.code, error.sent, error.retryable]).toEqual([label, 'invalid_input', false, false]);
            expect([label, error.operation]).toEqual([label, entry.operation]);
            expect(['fixture', 'local_corpus']).toContain(error.provider);
            expect(error.detail?.length).toBeGreaterThan(0);
            expect(error.message).toContain(error.detail as string);
            expect(error.attemptId).toBeUndefined();
            // The adapter sent nothing, so the ledger has no attempt.
            expect(await entry.ledger.listAttempts(RUN_ID)).toEqual([]);
          }
        });
      }
    }

    test('the error of a malformed request names the member of the request', async () => {
      const fixture = createFixtureProviders({ environment: ENVIRONMENT });
      const local = corpus();
      // Each wrapper takes a request of any shape.
      const search = (request: unknown, callContext: CallContext): Promise<unknown> => fixture.search.search(request as never, callContext);
      const localSearch = (request: unknown, callContext: CallContext): Promise<unknown> => local.search(request as never, callContext);
      const extractContent = (request: unknown, callContext: CallContext): Promise<unknown> => fixture.search.extract(request as never, callContext);
      const localExtract = (request: unknown, callContext: CallContext): Promise<unknown> => local.extract(request as never, callContext);
      const plan = (question: unknown, callContext: CallContext): Promise<unknown> => fixture.research.plan(question as never, callContext);
      const claims = (input: unknown, callContext: CallContext): Promise<unknown> => fixture.research.extract(input as never, callContext);
      const analyze = (input: unknown, callContext: CallContext): Promise<unknown> => fixture.research.analyze(input as never, callContext);
      const classify = (input: unknown, callContext: CallContext): Promise<unknown> => fixture.decisions.classify(input as never, callContext);
      const judge = (input: unknown, callContext: CallContext): Promise<unknown> => fixture.decisions.judge(input as never, callContext);
      const score = (input: unknown, callContext: CallContext): Promise<unknown> => fixture.decisions.score(input as never, callContext);
      const duplicateSources = [snapshotFixture(), snapshotFixture()];
      // [call, how to run it, the member that the error names]
      const DETAILS: readonly [string, (callContext: CallContext) => Promise<unknown>, string][] = [
        ['search', (callContext) => search([], callContext), 'request'],
        ['search', (callContext) => search({ query: '   ' }, callContext), 'request.query'],
        ['search', (callContext) => search({ query: 'cost', maxResults: 0 }, callContext), 'request.maxResults'],
        ['search', (callContext) => search({ query: 'cost', mode: 'slow' }, callContext), 'request.mode'],
        ['local search', (callContext) => localSearch({ query: 'cost', maxResults: PROVIDER_LIMITS.maxResults + 1 }, callContext), 'request.maxResults'],
        ['extract content', (callContext) => extractContent({ urls: [] }, callContext), 'request.urls'],
        ['extract content', (callContext) => extractContent({ urls: [FIXTURE_URL, 7] }, callContext), 'request.urls[1]'],
        ['extract content', (callContext) => extractContent({ urls: [FIXTURE_URL, 'file:///report-1'] }, callContext), 'request.urls[1]'],
        ['local extract content', (callContext) => localExtract({ urls: [CORPUS_URL, '/report-1'] }, callContext), 'request.urls[1]'],
        ['plan', (callContext) => plan('  ', callContext), 'question'],
        ['extract claims', (callContext) => claims({ question: 'q', objective: 'o' }, callContext), 'input.sources'],
        ['extract claims', (callContext) => claims({ question: 'q', objective: 'o', sources: [{ url: '/report-1' }] }, callContext), 'input.sources[0]'],
        ['extract claims', (callContext) => claims({ question: 'q', objective: 'o', sources: duplicateSources }, callContext), 'input.sources'],
        ['analyze', (callContext) => analyze({ objective: 'o', contextSummary: '' }, callContext), 'input.contextSummary'],
        ['classify', (callContext) => classify({ text: 't', labels: ['ok', 5] }, callContext), 'input.labels[1]'],
        ['judge', (callContext) => judge({ claim: 'c' }, callContext), 'input.passage'],
        ['score', (callContext) => score({ prompt: 'p', candidate: ' ' }, callContext), 'input.candidate'],
      ];
      for (const [call, run, detail] of DETAILS) {
        const error = await rejectionOf(() => run(context()));
        expect([call, error.code, error.sent, error.detail]).toEqual([call, 'invalid_input', false, detail]);
        expect(error.message).toContain(detail);
      }
      // No request reached a provider.
      expect(await fixture.ledger.listAttempts(RUN_ID)).toEqual([]);
      expect(await local.ledger.listAttempts(RUN_ID)).toEqual([]);
    });

    test('an extraction input accepts a number of sources at the limit and refuses one more', async () => {
      const providers = createFixtureProviders({ environment: ENVIRONMENT });
      const limit = PROVIDER_LIMITS.sourcesPerExtraction;
      const sources = (count: number): SourceSnapshot[] => Array.from({ length: count }, (_, index) => snapshotFixture({ id: `src_${String(index).padStart(24, '0')}` }));
      expect(await providers.research.extract({ question: 'q', objective: 'o', sources: sources(limit) }, context())).toEqual({ claims: [] });
      const error = await rejectionOf(() => providers.research.extract({ question: 'q', objective: 'o', sources: sources(limit + 1) }, context()));
      expect([error.code, error.detail]).toEqual(['invalid_input', 'input.sources']);
      // One call reached the ledger: the call at the limit.
      expect((await providers.ledger.listAttempts(RUN_ID)).map((attempt) => attempt.operation)).toEqual(['extract_claims']);
    });

    test('a frozen request gives no error: the adapters do not change the request of the caller', async () => {
      const fixture = createFixtureProviders({ environment: ENVIRONMENT });
      const results = await fixture.search.search(Object.freeze({ query: 'search pricing' }), context());
      expect(results.length).toBeGreaterThan(0);
      const sources = [Object.freeze(snapshotFixture())];
      const extraction = await fixture.research.extract(Object.freeze({ question: 'q', objective: 'o', sources }), context());
      expect(extraction).toEqual({ claims: [] });
      expect(Object.isFrozen(sources[0])).toBe(true);
      const local = corpus();
      expect((await local.search(Object.freeze({ query: 'decoding' }), context())).length).toBeGreaterThan(0);
      expect(await local.extract(Object.freeze({ urls: [CORPUS_URL] }), context())).toHaveLength(1);
    });

    test('each limit is a positive safe integer, and a query can be as long as a question', () => {
      for (const [name, limit] of Object.entries(PROVIDER_LIMITS)) {
        expect([name, Number.isSafeInteger(limit) && limit > 0]).toEqual([name, true]);
      }
      // A plan gives the whole question as its first query.
      expect(PROVIDER_LIMITS.queryChars >= CONTRACT_LIMITS.topicChars).toBe(true);
    });
  });

  describe('the ledger records of the adapters', () => {
    test('each attempt has a charge and a usage in one shape, and JSON can store the record', async () => {
      const ledger = new InMemoryProviderAttemptLedger();
      const fixture = createFixtureProviders({ environment: ENVIRONMENT, ledger });
      const local = corpus({ ledger });
      for (const entry of [...fixtureCalls(fixture), ...corpusCalls(local)]) await entry.run(entry.request, context());
      const attempts = await ledger.listAttempts(RUN_ID);
      expect(attempts).toHaveLength(10);
      for (const attempt of attempts) {
        expect(attempt.status).toBe('succeeded');
        expect(attempt.error).toBeUndefined();
        expect(['reported', 'estimated', 'uncertain', 'none']).toContain(attempt.charge?.kind as string);
        expect(Number.isSafeInteger(attempt.charge?.costMicroUsd)).toBe(true);
        for (const [member, count] of Object.entries(attempt.usage ?? {})) {
          expect(['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens']).toContain(member);
          expect(Number.isSafeInteger(count)).toBe(true);
        }
        expect(Number.isSafeInteger(attempt.reservation.costMicroUsd)).toBe(true);
        expect(attempt.reservation.requests).toBe(1);
        expect(JSON.parse(JSON.stringify(attempt))).toEqual(attempt);
        expect(Object.isFrozen(attempt)).toBe(true);
      }
    });
  });

  describe('the local corpus', () => {
    interface CorpusDocument {
      readonly url: string;
      readonly title: string;
      readonly content: string;
      readonly publishedAt?: string;
      readonly independenceGroup?: string;
    }

    const GUIDE = 'https://corpus.example.org/guides/';
    const NOTE = 'https://corpus.example.org/notes/';
    const PYTHON_URL = 'https://corpus.example.org/reference/reticulated-python';
    const CORPUS_URLS: string[] = (corpusDocuments() as { url: string }[]).map((document) => document.url);

    function doc(url: string, title: string, content: string, publishedAt?: string): CorpusDocument {
      return { url, title, content, ...(publishedAt === undefined ? {} : { publishedAt }) };
    }

    function contentOf(url: string): string {
      const document = (corpusDocuments() as { url: string; content: string }[]).find((entry) => entry.url === url);
      if (document === undefined) throw new Error(`The corpus file has no document with the link ${url}.`);
      return document.content;
    }

    function urlsOf(results: readonly { url: string }[]): string[] {
      return results.map((result) => result.url);
    }

    test('the corpus file has five documents with links that the contract permits', () => {
      expect(CORPUS_URLS).toEqual([
        `${GUIDE}decoding-basics`,
        `${GUIDE}latency-targets`,
        `${NOTE}pricing-notes`,
        `${GUIDE}decoding-scale`,
        PYTHON_URL,
      ]);
      for (const url of CORPUS_URLS) expect(isSourceUrl(url)).toBe(true);
      expect(corpus().documentCount).toBe(5);
    });

    test('a search ranks the documents by the query terms in the title and in the content', async () => {
      const provider = corpus();
      const both = await provider.search({ query: 'decoding latency' }, context());
      expect(urlsOf(both)).toEqual([`${GUIDE}decoding-basics`, `${GUIDE}latency-targets`, `${GUIDE}decoding-scale`, `${NOTE}pricing-notes`]);
      // A term in the title scores more than the same term in the content.
      const one = await provider.search({ query: 'decoding' }, context());
      expect(urlsOf(one)).toEqual([`${GUIDE}decoding-basics`, `${GUIDE}decoding-scale`, `${GUIDE}latency-targets`, `${NOTE}pricing-notes`]);
      // A document without a query term is not a result.
      expect(urlsOf(one)).not.toContain(PYTHON_URL);
      expect(await provider.search({ query: UNKNOWN_QUESTION }, context())).toEqual([]);
      expect(urlsOf(await provider.search({ query: 'decoding latency', maxResults: 2 }, context()))).toEqual(urlsOf(both).slice(0, 2));
      // Capital letters and whitespace do not change a search.
      expect(await provider.search({ query: '  DECODING   Latency ' }, context())).toEqual(both);
    });

    test('documents with the same score follow the order of their canonical link, not the order of the file', async () => {
      const first = doc(`${GUIDE}z-last`, 'Same title', 'Same content.');
      const second = doc(`${GUIDE}a-first`, 'Same title', 'Same content.');
      const expected = [`${GUIDE}a-first`, `${GUIDE}z-last`];
      expect(urlsOf(await corpus({ documents: [first, second] }).search({ query: 'same' }, context()))).toEqual(expected);
      expect(urlsOf(await corpus({ documents: [second, first] }).search({ query: 'same' }, context()))).toEqual(expected);
    });

    test('a query term in the title scores more than a query term in the content', async () => {
      const documents = [
        doc(`${GUIDE}aaa-content`, 'A different title', 'The harbor lantern weighs 9 kilograms.'),
        doc(`${GUIDE}zzz-title`, 'The harbor lantern', 'It is a different text without the word.'),
      ];
      const results = await corpus({ documents }).search({ query: 'harbor lantern' }, context());
      // The link of the second document is the larger one. Its score decides.
      expect(urlsOf(results)).toEqual([`${GUIDE}zzz-title`, `${GUIDE}aaa-content`]);
    });

    test('a search without a maximum gives five results. The corpus can set another maximum', async () => {
      const documents = Array.from({ length: 7 }, (_, index) => doc(`${GUIDE}doc-${index}`, `Decoding note ${index}`, 'Decoding is one stage of an answer.'));
      const provider = corpus({ documents });
      expect(await provider.search({ query: 'decoding' }, context())).toHaveLength(5);
      expect(await provider.search({ query: 'decoding', maxResults: 1 }, context())).toHaveLength(1);
      const limited = createLocalCorpusSearchProvider({ documents, defaultMaxResults: 3, now: () => FIXTURE_TIME_MS });
      expect(await limited.search({ query: 'decoding' }, context())).toHaveLength(3);
      // The maximum of a request comes before the maximum of the corpus.
      expect(await limited.search({ query: 'decoding', maxResults: 6 }, context())).toHaveLength(6);
    });

    test('a result has the link, the title, the snippet and the publication date of its document', async () => {
      const provider = corpus();
      const [python] = await provider.search({ query: 'reticulated' }, context());
      // A short document gives its whole content.
      expect(python).toEqual({ url: PYTHON_URL, title: 'Reticulated python', snippet: contentOf(PYTHON_URL) });
      const basics = (await provider.search({ query: 'decoding latency' }, context()))[0];
      expect([basics.url, basics.title, basics.publishedAt]).toEqual([`${GUIDE}decoding-basics`, 'Decoding basics for small language models', '2026-10-02T09:00:00.000Z']);
      expect(basics.snippet.length).toBeLessThanOrEqual(320);
      expect(basics.snippet).toMatch(/decoding/i);
      expect(basics.snippet).toContain('latency');
    });

    test('the snippet of a long document has at most 320 characters and marks each cut', async () => {
      const late = doc(`${NOTE}late`, 'Pricing notes', `${'a'.repeat(500)} decoding ${'b'.repeat(100)}`);
      const early = doc(`${NOTE}early`, 'Decoding notes', `${'a'.repeat(100)} decoding ${'b'.repeat(500)}`);
      const results = await corpus({ documents: [late, early] }).search({ query: 'decoding' }, context());
      const byUrl = new Map(results.map((result) => [result.url, result]));
      // The term is near the end: the snippet has a mark at its start only.
      expect(byUrl.get(`${NOTE}late`)?.snippet).toBe(`…${'a'.repeat(105)} decoding ${'b'.repeat(100)}`);
      // The term is near the start: the snippet has a mark at its end only.
      expect(byUrl.get(`${NOTE}early`)?.snippet).toBe(`${'a'.repeat(100)} decoding ${'b'.repeat(208)}…`);
      for (const result of results) expect(result.snippet.length).toBeLessThanOrEqual(320);
    });

    test('extraction gives the full content of each known link as one source snapshot', async () => {
      const provider = corpus();
      const snapshots = await provider.extract({ urls: CORPUS_URLS }, context());
      expect(urlsOf(snapshots)).toEqual(CORPUS_URLS);
      expect(snapshots.map((snapshot) => snapshot.contentHash)).toEqual(CORPUS_URLS.map((url) => contentHashOf(contentOf(url))));
      expect(new Set(snapshots.map((snapshot) => snapshot.captureType))).toEqual(new Set(['full_content']));
      expect(new Set(snapshots.map((snapshot) => snapshot.retrievedAt))).toEqual(new Set(['2026-11-27T12:00:00.000Z']));
      // A link that the corpus does not have gives no snapshot. A link that occurs twice gives one snapshot.
      const some = await provider.extract({ urls: [CORPUS_URL, 'https://corpus.example.org/unknown', `${CORPUS_URL}#`] }, context());
      expect(some).toHaveLength(1);
      expect(await provider.extract({ urls: ['https://corpus.example.org/unknown'] }, context())).toEqual([]);
      // Another case of the host and an empty fragment give the same document and the same source identifier.
      const other = await provider.extract({ urls: ['HTTPS://CORPUS.example.org/guides/decoding-basics#'] }, context());
      expect([other[0].url, other[0].canonicalUrl, other[0].id]).toEqual(['HTTPS://CORPUS.example.org/guides/decoding-basics#', CORPUS_URL, snapshots[0].id]);
    });

    test('a corpus document can have an independence group and a link in another form', async () => {
      const linked = 'https://CORPUS.example.org:443/guides/decoding-basics';
      const documents = [
        doc(linked, 'Decoding basics', 'Decoding is one stage of an answer.', '2026-10-02T09:00:00.000Z'),
        { ...doc(`${GUIDE}other`, 'Other title', 'Decoding is elsewhere.'), independenceGroup: 'corpus-guide' },
      ];
      const provider = corpus({ documents });
      // A search result keeps the link of the corpus.
      expect(urlsOf(await provider.search({ query: 'decoding' }, context()))).toEqual([linked, `${GUIDE}other`]);
      // The adapter finds a document by its canonical link. The snapshot keeps the link that the caller gave.
      const snapshots = await provider.extract({ urls: ['https://corpus.example.org/guides/decoding-basics'] }, context());
      expect(snapshots.map((snapshot) => [snapshot.url, snapshot.canonicalUrl, snapshot.title, snapshot.publishedAt, snapshot.independenceGroup])).toEqual([
        ['https://corpus.example.org/guides/decoding-basics', 'https://corpus.example.org/guides/decoding-basics', 'Decoding basics', '2026-10-02T09:00:00.000Z', undefined],
      ]);
      const [other] = await provider.extract({ urls: [`${GUIDE}other`] }, context());
      expect(other.independenceGroup).toBe('corpus-guide');
    });

    test('a corpus call has no price: the ledger records a reservation of zero and the charge kind none', async () => {
      const provider = corpus();
      for (const entry of corpusCalls(provider)) await entry.run(entry.request, context());
      const attempts = await provider.ledger.listAttempts(RUN_ID);
      const NOTHING = { costMicroUsd: 0, requests: 1 } as const;
      const NONE = { kind: 'none', costMicroUsd: 0 } as const;
      expect(attempts.map((attempt) => [attempt.operation, attempt.status, attempt.reservation, attempt.charge, attempt.usage])).toEqual([
        ['search', 'succeeded', NOTHING, NONE, undefined],
        ['extract', 'succeeded', NOTHING, NONE, undefined],
      ]);
      expect(await provider.ledger.summarize(RUN_ID)).toMatchObject({
        attempts: 2,
        reservedMicroUsd: 0,
        reportedCostMicroUsd: 0,
        estimatedCostMicroUsd: 0,
        uncertainCostMicroUsd: 0,
        pendingReservationMicroUsd: 0,
        excessMicroUsd: 0,
        byProvider: [{ provider: 'local_corpus', attempts: 2 }],
      });
    });

    for (const [label, link, reason] of UNSAFE_LINKS) {
      test(`a corpus document with ${label} does not load`, () => {
        const documents: unknown[] = [corpusDocuments()[0], { ...doc(`${GUIDE}other`, 'Other', 'Other content.'), url: link }];
        let refused: unknown;
        try {
          createLocalCorpusSearchProvider({ documents, now: () => FIXTURE_TIME_MS });
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        const error = refused as ProviderError;
        expect([error.code, error.provider, error.operation, error.sent, error.detail]).toEqual(['invalid_response', 'local_corpus', 'load', false, 'documents[1]']);
        expect(error.message).toContain(UNSAFE_PHRASE[reason] as string);
      });
    }

    test('a corpus with a problem in its documents does not load', () => {
      const [first, second] = corpusDocuments() as [object, object];
      // [label, the documents, the member that the error names]
      const PROBLEMS: readonly [string, unknown[], string][] = [
        ['no list of documents', 'not a list' as unknown as unknown[], 'documents'],
        ['two documents with one canonical link', [first, { ...second, url: 'https://CORPUS.example.org/guides/decoding-basics' }], 'documents[1].url'],
        ['a document without content', [{ url: CORPUS_URL, title: 'A title' }], 'documents[0]'],
        ['a document with an unknown member', [{ ...first, extra: true }], 'documents[0]'],
        ['a document with a blank title', [{ url: CORPUS_URL, title: ' ', content: 'Text.' }], 'documents[0]'],
        ['a document with a publication date that is not a date', [{ url: CORPUS_URL, title: 'A title', content: 'Text.', publishedAt: 'yesterday' }], 'documents[0]'],
        ['a document with content above the limit of characters', [{ url: CORPUS_URL, title: 'A title', content: 'c'.repeat(PROVIDER_LIMITS.documentChars + 1) }], 'documents[0]'],
        ['a document with a blank independence group', [{ url: CORPUS_URL, title: 'A title', content: 'Text.', independenceGroup: ' ' }], 'documents[0]'],
        ['a document with an independence group above the limit of characters', [
          { url: CORPUS_URL, title: 'A title', content: 'Text.', independenceGroup: 'g'.repeat(CONTRACT_LIMITS.independenceGroupChars + 1) },
        ], 'documents[0]'],
      ];
      for (const [label, documents, detail] of PROBLEMS) {
        let refused: unknown;
        try {
          createLocalCorpusSearchProvider({ documents, now: () => FIXTURE_TIME_MS });
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        const error = refused as ProviderError;
        expect([label, error.code, error.provider, error.operation, error.sent, error.detail]).toEqual([label, 'invalid_response', 'local_corpus', 'load', false, detail]);
      }
    });

    test('a maximum of results of the corpus that is not valid is an adapter error', () => {
      for (const defaultMaxResults of [0, PROVIDER_LIMITS.maxResults + 1, 2.5, Number.NaN, '5']) {
        let refused: unknown;
        try {
          createLocalCorpusSearchProvider({ documents: [], defaultMaxResults: defaultMaxResults as number });
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        const error = refused as ProviderError;
        expect([String(defaultMaxResults), error.code, error.provider, error.operation, error.detail]).toEqual([String(defaultMaxResults), 'adapter_error', 'local_corpus', 'load', 'defaultMaxResults']);
      }
    });

    test('the same corpus and the same clock give the same outputs and the same ledger records', async () => {
      const outputs = async (provider: LocalCorpusSearchProvider): Promise<unknown> => ({
        search: await provider.search({ query: 'decoding latency' }, context()),
        content: await provider.extract({ urls: CORPUS_URLS }, context()),
      });
      const first = corpus();
      const before = plain(await outputs(first));
      await Bun.sleep(20);
      const second = corpus();
      expect(plain(await outputs(second))).toEqual(before);
      expect(plain(await second.ledger.listAttempts(RUN_ID))).toEqual(plain(await first.ledger.listAttempts(RUN_ID)));
      expect(plain(await outputs(corpus()))).toEqual(before);
      // The adapter does not freeze the data of the caller.
      const documents = corpusDocuments();
      const provider = corpus({ documents });
      expect(Object.isFrozen(documents[0])).toBe(false);
      expect(await outputs(provider)).toEqual(before);
    });

    test('without a clock the adapter reads the system clock for the retrieval time', async () => {
      const provider = createLocalCorpusSearchProvider({ documents: corpusDocuments() });
      const before = Date.now();
      const [snapshot] = await provider.extract({ urls: [CORPUS_URL] }, context({ deadlineMs: before + 60_000 }));
      const retrievedAt = Date.parse(snapshot.retrievedAt);
      expect(retrievedAt).toBeGreaterThanOrEqual(before - 1_000);
      expect(retrievedAt).toBeLessThanOrEqual(Date.now() + 1_000);
    });

    test('the adapter names its provider and has only the methods of its port', () => {
      const provider = corpus();
      expect([provider.provider, provider.documentCount, Object.isFrozen(provider)]).toEqual(['local_corpus', 5, true]);
      expect(provider.ledger).toBeDefined();
    });
  });

  describe('source snapshots', () => {
    const RETRIEVED_AT = '2026-11-27T12:00:00.000Z';
    const CAPTURE = Object.freeze({ runId: RUN_ID, retrievedAt: RETRIEVED_AT, provider: 'fixture' as const });
    const CORPUS_URLS: string[] = (corpusDocuments() as { url: string }[]).map((document) => document.url);

    /** Each group of snapshots that the adapters give for fixed inputs. The keys name the groups. */
    async function snapshotGroups(): Promise<Record<string, SourceSnapshot[]>> {
      const fixture = createFixtureProviders({ environment: ENVIRONMENT });
      const excerptsOf = async (kind: FixtureCaseInput['kind']): Promise<SourceSnapshot[]> => {
        const results = await fixture.search.search({ query: fixture.questionOf(kind) as string }, context());
        return results.map((result) => excerptSnapshotOf(result, CAPTURE, SITE));
      };
      return {
        'the content of each fixture document': await fixture.search.extract({ urls: ALL_FIXTURE_URLS }, context()),
        'the excerpts of the answerable question': await excerptsOf('answerable'),
        'the excerpts of the ambiguous question': await excerptsOf('ambiguous'),
        'the excerpts of the question with insufficient evidence': await excerptsOf('insufficient_evidence'),
        'the content of each corpus document': await corpus().extract({ urls: CORPUS_URLS }, context()),
      };
    }

    test('each source of the fixture adapters and of the local corpus passes SourceSnapshotSchema', async () => {
      const groups = await snapshotGroups();
      expect(Object.keys(groups).sort()).toEqual([
        'the content of each corpus document',
        'the content of each fixture document',
        'the excerpts of the ambiguous question',
        'the excerpts of the answerable question',
        'the excerpts of the question with insufficient evidence',
      ]);
      const providers = new Set<string>();
      const captureTypes = new Set<string>();
      for (const snapshots of Object.values(groups)) {
        expect(snapshots.length).toBeGreaterThan(0);
        for (const snapshot of snapshots) {
          // `parseContract` throws when the snapshot does not agree with the contract.
          expect(parseContract(SourceSnapshotSchema, snapshot)).toEqual(snapshot);
          expect(['fixture', 'local_corpus']).toContain(snapshot.provider);
          expect(SOURCE_PROVIDERS).toContain(snapshot.provider);
          expect(SOURCE_CAPTURE_TYPES).toContain(snapshot.captureType);
          expect(['search_excerpt', 'full_content']).toContain(snapshot.captureType);
          expect(Object.isFrozen(snapshot)).toBe(true);
          expect(snapshot.contentRef).toBe(`${snapshot.provider}/${snapshot.id}`);
          providers.add(snapshot.provider);
          captureTypes.add(snapshot.captureType);
        }
      }
      expect([...providers].sort()).toEqual(['fixture', 'local_corpus']);
      expect([...captureTypes].sort()).toEqual(['full_content', 'search_excerpt']);
      expect(new Set(groups['the content of each corpus document'].map((snapshot) => snapshot.provider))).toEqual(new Set(['local_corpus']));
      expect(new Set(groups['the excerpts of the answerable question'].map((snapshot) => snapshot.captureType))).toEqual(new Set(['search_excerpt']));
      expect(new Set(groups['the content of each fixture document'].map((snapshot) => snapshot.captureType))).toEqual(new Set(['full_content']));
    });

    test('each link of a source is an absolute http or https link without a user name or a password', async () => {
      for (const snapshots of Object.values(await snapshotGroups())) {
        for (const snapshot of snapshots) {
          const url = new URL(snapshot.url);
          expect(['http:', 'https:']).toContain(url.protocol);
          expect([url.username, url.password]).toEqual(['', '']);
          expect(snapshot.canonicalUrl).toBe(url.href);
        }
      }
    });

    for (const [label, link, reason] of UNSAFE_LINKS) {
      test(`a source with ${label} is refused at each point where a link enters`, async () => {
        // 1) The contract refuses the link for its reason.
        const contract = safeParseContract(SourceUrlSchema, link);
        if (contract.success) throw new Error(`The contract permits ${label}.`);
        expect(contract.error.issues[0]?.reason).toBe(reason);
        expect(sourceUrlProblem(link)?.startsWith(`${reason}: `)).toBe(true);
        expect(isSourceUrl(link)).toBe(false);
        // 2) A snapshot with the link does not pass SourceSnapshotSchema.
        expect(safeParseContract(SourceSnapshotSchema, snapshotFixture({ url: link, canonicalUrl: link })).success).toBe(false);
        // 3) A snapshot with the link is not made, neither for `url` nor for `canonicalUrl`.
        const input = { runId: RUN_ID, url: link, title: 'A title', retrievedAt: RETRIEVED_AT, provider: 'fixture' as const, captureType: 'search_excerpt' as const, content: 'Text.' };
        let refused: unknown;
        try {
          createSourceSnapshot(input, SITE);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        const asUrl = refused as ProviderError;
        expect([asUrl.code, asUrl.provider, asUrl.operation, asUrl.detail]).toEqual(['invalid_response', 'fixture', 'search', 'source.url']);
        expect(asUrl.message).toContain(UNSAFE_PHRASE[reason] as string);
        refused = undefined;
        try {
          createSourceSnapshot({ ...input, url: FIXTURE_URL, canonicalUrl: link }, SITE);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        expect([(refused as ProviderError).code, (refused as ProviderError).detail]).toEqual(['invalid_response', 'source.canonicalUrl']);
        expect((refused as ProviderError).message).toContain(UNSAFE_PHRASE[reason] as string);
        // 4) The snapshot of a search result with the link is not made.
        refused = undefined;
        try {
          excerptSnapshotOf({ url: link, title: 'A title', snippet: 'Text.' }, CAPTURE, SITE);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(ProviderError);
        expect([((refused as ProviderError).code), (refused as ProviderError).detail]).toEqual(['invalid_response', 'source.url']);
        // 5) A fixture set and a corpus do not load with the link in a document.
        expect(() => loadFixtureSet(changedSet((set) => void (set.documents[0].url = link)))).toThrow(ProviderError);
        expect(() => createLocalCorpusSearchProvider({ documents: [{ url: link, title: 'A title', content: 'Text.' }] })).toThrow(ProviderError);
        // 6) A request to extract the link gives no snapshot and records no attempt.
        const fixture = createFixtureProviders({ environment: ENVIRONMENT });
        const local = corpus();
        for (const adapter of [fixture.search, local]) {
          const error = await rejectionOf(() => adapter.extract({ urls: [FIXTURE_URL, link] }, context()));
          expect([error.code, error.sent, error.detail]).toEqual(['invalid_input', false, 'request.urls[1]']);
          expect(error.message).toContain('absolute http or https link without a user name or password');
        }
        expect(await fixture.ledger.listAttempts(RUN_ID)).toEqual([]);
        expect(await local.ledger.listAttempts(RUN_ID)).toEqual([]);
        // 7) The research model refuses an input that has a source with the link.
        const claimError = await rejectionOf(() =>
          fixture.research.extract({ question: 'q', objective: 'o', sources: [snapshotFixture({ url: link, canonicalUrl: link })] }, context()),
        );
        expect([claimError.code, claimError.sent, claimError.detail]).toEqual(['invalid_input', false, 'input.sources[0]']);
        expect(await fixture.ledger.listAttempts(RUN_ID)).toEqual([]);
      });
    }

    test('the content hash is the hash of the captured text. The identifier depends on the link, the capture type and the hash', async () => {
      const fixture = createFixtureProviders({ environment: ENVIRONMENT });
      const answerable = fixture.questionOf('answerable') as string;
      const results = await fixture.search.search({ query: answerable }, context());
      const documents = new Map(loadFixtureSet(DEFAULT_FIXTURE_SET).documents.map((document) => [document.canonicalUrl, document]));
      const excerpts = results.map((result) => excerptSnapshotOf(result, CAPTURE, SITE));
      const content = await fixture.search.extract({ urls: results.map((result) => result.url) }, context());
      for (const [index, result] of results.entries()) {
        const document = documents.get(canonicalizeUrl(result.url)) as { snippet: string; content: string };
        expect(excerpts[index]?.contentHash).toBe(contentHashOf(document.snippet));
        expect(content[index]?.contentHash).toBe(contentHashOf(document.content));
        // One document has one source identifier for each capture type, because the captured text differs.
        expect(excerpts[index]?.id).not.toBe(content[index]?.id);
        expect(excerpts[index]?.id).toMatch(/^src_[0-9a-f]{24}$/);
      }
      // The identifier is the start of the SHA-256 digest of the canonical link, the capture type and the hash.
      const digest = createHash('sha256').update(`${canonicalizeUrl(results[0].url)}\nsearch_excerpt\n${contentHashOf(documents.get(canonicalizeUrl(results[0].url))?.snippet as string)}`).digest('hex');
      expect(excerpts[0]?.id).toBe(`src_${digest.slice(0, 24)}`);
      // The same inputs give the same identifier.
      expect(results.map((result) => excerptSnapshotOf(result, CAPTURE, SITE).id)).toEqual(excerpts.map((snapshot) => snapshot.id));
      // A link, a capture type or a text that differs gives an identifier that differs.
      const base = { runId: RUN_ID, url: FIXTURE_URL, title: 'A title', retrievedAt: RETRIEVED_AT, provider: 'fixture' as const, captureType: 'search_excerpt' as const, content: 'Text A.' };
      const ids = [
        createSourceSnapshot(base, SITE).id,
        createSourceSnapshot({ ...base, content: 'Text B.' }, SITE).id,
        createSourceSnapshot({ ...base, captureType: 'full_content' }, SITE).id,
        createSourceSnapshot({ ...base, url: 'https://fixture.example.org/other' }, SITE).id,
        createSourceSnapshot({ ...base, url: 'http://fixture.example.org/cost-model' }, SITE).id,
      ];
      expect(new Set(ids).size).toBe(ids.length);
      // The run and the retrieval time do not change the identifier.
      expect(createSourceSnapshot({ ...base, runId: 'run_other', retrievedAt: '2026-11-28T05:00:00.000Z', title: 'Another title' }, SITE).id).toBe(ids[0]);
    });

    test('a source keeps the independence group and the publication date of its document', async () => {
      const fixture = createFixtureProviders({ environment: ENVIRONMENT });
      const snapshots = await fixture.search.extract({ urls: ALL_FIXTURE_URLS }, context());
      expect(snapshots.filter((snapshot) => snapshot.independenceGroup !== undefined).map((snapshot) => [snapshot.url, snapshot.independenceGroup])).toEqual([
        ['https://fixture.example.org/cost-model', 'cost-model'],
        ['https://fixture.example.org/synthesis-cost', 'cost-model'],
        ['https://fixture.example.org/news/cost-model-roundup', 'cost-model'],
      ]);
      expect(snapshots[0]?.publishedAt).toBe('2026-11-20T09:00:00.000Z');
      expect(snapshots[5]).not.toHaveProperty('publishedAt');
      // An excerpt can have an independence group.
      const grouped = excerptSnapshotOf(
        { url: FIXTURE_URL, title: 'A title', snippet: 'Text.' },
        { ...CAPTURE, independenceGroup: 'cost-model' },
        SITE,
      );
      expect(parseContract(SourceSnapshotSchema, grouped)).toEqual(grouped);
      // An excerpt keeps the title and the publication date of its search result.
      const excerpt = excerptSnapshotOf({ url: FIXTURE_URL, title: 'A title', snippet: 'Text.', publishedAt: '2026-11-20T09:00:00.000Z' }, CAPTURE, SITE);
      expect([excerpt.title, excerpt.publishedAt, excerpt.independenceGroup]).toEqual(['A title', '2026-11-20T09:00:00.000Z', undefined]);
    });

    test('a snapshot keeps its title. A title above the limit of the contract gives an invalid_response', () => {
      const base = { runId: RUN_ID, url: FIXTURE_URL, retrievedAt: RETRIEVED_AT, provider: 'fixture' as const, captureType: 'full_content' as const, content: 'Text.' };
      const snapshot = createSourceSnapshot({ ...base, title: 'A title' }, SITE);
      expect([snapshot.title, snapshot.publishedAt, snapshot.independenceGroup]).toEqual(['A title', undefined, undefined]);
      // The title is not a part of the identifier.
      expect(createSourceSnapshot({ ...base, title: 'Another title' }, SITE).id).toBe(snapshot.id);
      let refused: unknown;
      try {
        createSourceSnapshot({ ...base, title: OVERLONG(CONTRACT_LIMITS.sourceTitleChars) }, SITE);
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(ProviderError);
      expect([(refused as ProviderError).code, (refused as ProviderError).detail]).toEqual(['invalid_response', 'source.title']);
      expect((refused as ProviderError).message).toContain('The contract does not permit the source snapshot');
    });

    test('a title with U+0000 or with a lone surrogate gives the host of the link as the title, for each capture type', () => {
      const base = { runId: RUN_ID, url: 'https://example.org/docs/a-page', retrievedAt: RETRIEVED_AT, provider: 'fixture' as const, content: 'Text.' };
      // [the defect, the title]. A lone surrogate is written by its code unit, because the file must be well-formed.
      const DEFECTS: readonly [string, string][] = [
        ['U+0000', 'A title\u0000with a cut'],
        ['a lone high surrogate', 'A title \ud800with a gap'],
        ['a lone low surrogate', 'A title \udc00with a gap'],
      ];
      for (const captureType of ['search_excerpt', 'full_content'] as const) {
        // A title that the store can keep stays as it is.
        expect([captureType, createSourceSnapshot({ ...base, captureType, title: 'A title' }, SITE).title]).toEqual([captureType, 'A title']);
        for (const [defect, title] of DEFECTS) {
          const snapshot = createSourceSnapshot({ ...base, captureType, title }, SITE);
          // The snapshot passes the contract and its title is the host of the link.
          expect([captureType, defect, parseContract(SourceSnapshotSchema, snapshot).title]).toEqual([captureType, defect, 'example.org']);
        }
      }
    });

    test('a snapshot is plain data that passes the contract after JSON stores it', async () => {
      const [snapshot] = await corpus().extract({ urls: [CORPUS_URL] }, context());
      const stored = JSON.parse(JSON.stringify(snapshot)) as SourceSnapshot;
      expect(parseContract(SourceSnapshotSchema, stored)).toEqual(stored);
    });
  });

  describe('text and link helpers', () => {
    test('the match key of a text ignores case, the width of a character and whitespace', () => {
      expect(matchKey('  How\u00a0popular\u00a0is\nPYTHON?  ')).toBe('how popular is python?');
      // U+1D400 is a mathematical bold capital A. Its normalized form is the letter A.
      expect(matchKey('\u{1D400} text')).toBe('a text');
      expect(matchKey(' \t ')).toBe('');
      // A zero-width space, a word joiner and a control character separate words. The class `\s` does not know them.
      expect(matchKey('cost\u200bmodel\u2060runs\u0001fast')).toBe('cost model runs fast');
      expect(termsOf('cost\u200bmodel')).toEqual(['cost', 'model']);
      expect(wordsOf('9\u200b2030')).toEqual(['9', '2030']);
    });

    test('containsText ignores whitespace only', () => {
      expect(containsText('Pythons are\nsnakes   without venom.', 'snakes without\u00a0venom')).toBe(true);
      expect(containsText('Pythons are snakes without venom.', 'Snakes without venom')).toBe(false);
      expect(containsText('Pythons are snakes without venom.', '')).toBe(false);
      expect(containsText('Pythons are snakes without venom.', 'snakes with venom')).toBe(false);
    });

    test('the terms of a query are its words without stop words, and each term occurs once', () => {
      expect(termsOf('  HOW the Cost and THE cost? ')).toEqual(['cost']);
      expect(termsOf('What will Qwen inference cost in 2030?')).toEqual(['qwen', 'inference', 'cost', '2030']);
      expect(termsOf('')).toEqual([]);
      expect(wordsOf('2,000 developers and 6,000 tokens')).toEqual(['2', '000', 'developers', 'and', '6', '000', 'tokens']);
      expect(countWords('How do fast inference providers change the economics of deep research?')).toBe(11);
      expect(countWords(' \t ')).toBe(0);
    });

    test('a snippet has at most the maximum length and marks each cut', () => {
      expect(snippetOf(' Short   text\nhere. ', ['text'], 320)).toBe('Short text here.');
      const maxLength = 100;
      // 98 characters stay for the text. One third of them can come before the term.
      expect(snippetOf(`${'a'.repeat(60)} decoding ${'b'.repeat(200)}`, ['decoding'], maxLength)).toBe(`…${'a'.repeat(31)} decoding ${'b'.repeat(57)}…`);
      // A text with the maximum length stays whole. One more character gives a snippet with a mark at its end.
      expect(snippetOf('x'.repeat(maxLength), [], maxLength)).toBe('x'.repeat(maxLength));
      expect(snippetOf('x'.repeat(maxLength + 1), [], maxLength)).toBe(`${'x'.repeat(98)}…`);
      // No term occurs: the snippet starts at the first character.
      expect(snippetOf(`${'c'.repeat(150)} decoding ${'d'.repeat(10)}`, ['absent'], maxLength)).toBe(`${'c'.repeat(98)}…`);
      // The term is the last word: the snippet ends at the last character.
      expect(snippetOf(`${'c'.repeat(150)} decoding`, ['decoding'], maxLength)).toBe(`…${'c'.repeat(31)} decoding`);
    });

    test('a cut of a snippet does not divide a pair of surrogates', () => {
      // U+10400 is a letter of the Deseret alphabet. It has two code units, and NFKC does not change it.
      const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      // The cut at the end falls between the two code units of the pair without the rule.
      const cutAtEnd = snippetOf(`${'a'.repeat(97)}\u{10400}${'b'.repeat(150)}`, [], 100);
      expect(cutAtEnd).toBe(`${'a'.repeat(97)}…`);
      // The cut at the start falls between the two code units of the pair without the rule.
      const cutAtStart = snippetOf(`${'a'.repeat(56)}\u{10400}${'a'.repeat(30)} decoding ${'b'.repeat(150)}`, ['decoding'], 100);
      expect(cutAtStart.startsWith(`…\u{10400}${'a'.repeat(30)} decoding `)).toBe(true);
      expect(cutAtStart.length).toBeLessThanOrEqual(100);
      for (const snippet of [cutAtEnd, cutAtStart]) expect(loneSurrogate.test(snippet)).toBe(false);
    });

    test('the canonical link is the parsed link without an empty fragment', () => {
      // The URL parser keeps an empty query. The adapter removes an empty fragment.
      expect(canonicalizeUrl('https://FIXTURE.example.org:443/report-1?#')).toBe('https://fixture.example.org/report-1?');
      expect(canonicalizeUrl('https://fixture.example.org')).toBe('https://fixture.example.org/');
      expect(canonicalizeUrl('https://fixture.example.org/report-1?version=2#part-2')).toBe('https://fixture.example.org/report-1?version=2#part-2');
      expect(() => canonicalizeUrl('/report-1')).toThrow(TypeError);
    });

    test('sourceUrlProblem gives the reason of the contract, or nothing for a link that the contract permits', () => {
      expect(sourceUrlProblem(FIXTURE_URL)).toBeUndefined();
      expect(isSourceUrl(FIXTURE_URL)).toBe(true);
      expect(sourceUrlProblem('http://fixture.example.org/report-1')).toBeUndefined();
      for (const [label, link, reason] of UNSAFE_LINKS) {
        expect([label, sourceUrlProblem(link)?.startsWith(`${reason}: `)]).toEqual([label, true]);
        expect(isSourceUrl(link)).toBe(false);
      }
      expect(sourceUrlProblem(undefined as unknown as string)).toContain('invalid_type: ');
      expect(sourceUrlProblem(7)).toContain('invalid_type: ');
      expect(isSourceUrl(undefined)).toBe(false);
      expect(isSourceUrl(7)).toBe(false);
    });
  });

  describe('no network and no clock of the wall', () => {
    const NETWORK = ['fetch(', 'XMLHttpRequest', 'WebSocket', 'node:http', 'node:https', 'node:net', 'node:dns', 'node:tls', 'node:dgram', 'undici'];
    const CLOCK_OR_TIMER = ['Math.random', 'Date.now', 'new Date(', 'performance.now(', 'setTimeout(', 'setInterval(', 'setImmediate(', 'Bun.sleep', 'node:timers'];

    function typescriptFiles(directory: string): string[] {
      return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? typescriptFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
      });
    }

    /** The specifiers of the imports of `file` that load a module. An import for types only loads no module. */
    function runtimeImports(file: string): string[] {
      return new Bun.Transpiler({ loader: 'ts' })
        .scanImports(readFileSync(file, 'utf8'))
        .map((entry) => entry.path)
        .filter((specifier) => specifier.startsWith('.'));
    }

    /** The files that `roots` reach through the imports that load a module inside the repository. */
    function importClosure(roots: readonly string[]): Set<string> {
      const seen = new Set<string>();
      const queue = [...roots];
      while (queue.length > 0) {
        const file = queue.pop() as string;
        if (seen.has(file)) continue;
        seen.add(file);
        for (const specifier of runtimeImports(file)) {
          const base = join(dirname(file), specifier);
          for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(candidate)) queue.push(candidate);
        }
      }
      return seen;
    }

    test('the closure of the imports follows the imports that load a module, not the imports for types only', () => {
      // The adapters take their ports from `index.ts` for types only, and they take `ProviderError` for a value.
      const adapters = join(PROVIDERS_DIR, 'fixture', 'adapters.ts');
      expect(runtimeImports(adapters)).toContain('../errors');
      expect(runtimeImports(adapters)).not.toContain('../index');
      expect(runtimeImports(join(PROVIDERS_DIR, 'errors.ts'))).toEqual([]);
      const closure = importClosure([adapters]);
      expect(closure.has(join(PROVIDERS_DIR, 'errors.ts'))).toBe(true);
      expect(closure.has(join(PROVIDERS_DIR, 'index.ts'))).toBe(false);
    });

    test('the fixture adapters use no clock of the wall, no random number and no timer', () => {
      const fixtureFiles = typescriptFiles(join(PROVIDERS_DIR, 'fixture'));
      expect(fixtureFiles.includes(join(PROVIDERS_DIR, 'fixture', 'adapters.ts'))).toBe(true);
      for (const file of fixtureFiles) {
        const source = readFileSync(file, 'utf8');
        for (const token of [...NETWORK, ...CLOCK_OR_TIMER]) expect(source.includes(token), `${token} is in ${file}`).toBe(false);
      }
    });

    test('no module of the fixture mode and of the local corpus can reach a network', () => {
      const adapters = [...typescriptFiles(join(PROVIDERS_DIR, 'fixture')), ...typescriptFiles(join(PROVIDERS_DIR, 'local-corpus'))];
      const closure = [...importClosure(adapters)];
      // The closure has the adapters, the provider caller, the request parsers, the source helpers and the contract validation.
      expect(closure.some((file) => file.endsWith(join('providers', 'call.ts')))).toBe(true);
      expect(closure.some((file) => file.endsWith(join('service', 'validation', 'schemas.ts')))).toBe(true);
      expect(closure.length).toBeGreaterThan(8);
      // The barrel exports each adapter. An adapter that calls a network must not become a module of the fixture mode.
      expect(closure).not.toContain(join(PROVIDERS_DIR, 'index.ts'));
      for (const file of closure) {
        const source = readFileSync(file, 'utf8');
        for (const token of NETWORK) expect(source.includes(token), `${token} is in ${file}`).toBe(false);
      }
    });

    test('no call of an adapter reaches a network', async () => {
      let attempts = 0;
      const original = globalThis.fetch;
      globalThis.fetch = (() => {
        attempts += 1;
        throw new Error('No call of an adapter may reach a network.');
      }) as unknown as typeof fetch;
      try {
        const fixture = createFixtureProviders({ environment: ENVIRONMENT });
        const local = corpus();
        for (const entry of [...fixtureCalls(fixture), ...corpusCalls(local)]) await entry.run(entry.request, context());
      } finally {
        globalThis.fetch = original;
      }
      expect(attempts).toBe(0);
    });
  });
});
