import type { SourceSnapshot } from '../../research/evidence/index';
import type { CalibrationSettings, ResearchPlan } from '../../research/runs/index';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger } from '../attempt-ledger';
import { createProviderCaller, type ProviderAnswer } from '../call';
import { createCallContext } from '../call-context';
import { ProviderError, type ProviderCallSite } from '../errors';
import type {
  BranchResult,
  CallContext,
  ClassificationInput,
  Decision,
  DecisionProvider,
  ExtractionResult,
  ExtractRequest,
  JudgmentInput,
  ResearchModel,
  ScoreInput,
  SearchProvider,
  SearchResult,
} from '../index';
import {
  PROVIDER_LIMITS,
  parseBranchInput,
  parseClassificationInput,
  parseExtractionInput,
  parseExtractRequest,
  parseJudgmentInput,
  parseQuestion,
  parseScoreInput,
  parseSearchRequest,
} from '../requests';
import { canonicalizeUrl, contentHashOf, createSourceSnapshot, isoTimeOf } from '../sources';
import { containsText, countWords, matchKey, termsOf } from '../text';
import type { ReservationAmounts } from '../usage';
import { DEFAULT_FIXTURE_SET } from './data';
import type { FixtureCaseKind } from './schema';
import { deepFreeze, loadFixtureSet, type FixtureDocumentEntry, type FixtureSet } from './set';

/** The label of the fixture mode. A development deployment shows it on each run and on each report. */
export const FIXTURE_MODE_LABEL = 'FIXTURE MODE: stored test fixtures, not live providers';

/**
 * The fixed clock of the fixture mode: 2026-11-27T12:00:00.000Z. Each call happens at this time, so each answer and
 * each ledger record repeat. An adapter compares the deadline of a `CallContext` with this clock. A test that needs
 * a time limit passes a deadline of `FIXTURE_TIME_MS` plus a budget, or it gives the set a clock that moves (`now`).
 */
export const FIXTURE_TIME_MS: number = Date.UTC(2026, 10, 27, 12, 0, 0, 0);

/**
 * The calibration of the fixture decision provider (T109). It names that provider, and the fixture mode seals it into
 * its runs: a threshold belongs to one decision adapter, and a policy that seals the model of a research model states a
 * calibration that no decision provider has. The decisions come from the stored test data, so the calibration states no
 * threshold.
 *
 * The provider accepts each calibration that the configuration of a run seals. The fixture adapters stand in for the
 * hosted adapters, so the provider also answers for a run whose calibration names Jev, for example a run that the API
 * of the deployment sealed.
 */
export const FIXTURE_DECISION_CALIBRATION: CalibrationSettings = Object.freeze({
  providerId: 'fixture',
  modelId: 'judge-1',
  version: '1',
  thresholds: Object.freeze({}),
});

interface TokenPrices {
  /** Micro-USD for one million input tokens. */
  readonly input: number;
  /** Micro-USD for one million output tokens. */
  readonly output: number;
}

/** Illustrative prices from the cost model of spec.md §12.2. A search call states its charge. A model call states no charge, so the adapter computes an estimate. */
export const FIXTURE_PRICES: Readonly<{
  searchCallMicroUsd: number;
  extractCallMicroUsd: number;
  research: TokenPrices;
  decision: TokenPrices;
}> = Object.freeze({
  searchCallMicroUsd: 1_000,
  extractCallMicroUsd: 2_500,
  research: Object.freeze({ input: 500_000, output: 1_000_000 }),
  decision: Object.freeze({ input: 42_000, output: 0 }),
});

const TOKENS_PER_PRICE_UNIT = 1_000_000;
const DEFAULT_MAX_RESULTS = 5;

function costOf(tokens: number, microUsdPerMillionTokens: number): number {
  return Math.ceil((tokens * microUsdPerMillionTokens) / TOKENS_PER_PRICE_UNIT);
}

/** What a call reserves: the price of the largest input and of the largest completion of the call (spec.md §5.1). */
function reservationOf(inputTokens: number, outputTokens: number, prices: TokenPrices): ReservationAmounts {
  return Object.freeze({
    costMicroUsd: costOf(inputTokens, prices.input) + costOf(outputTokens, prices.output),
    requests: 1,
    inputTokens,
    outputTokens,
  });
}

const RESERVATIONS: Readonly<Record<'search' | 'extract' | 'plan' | 'extract_claims' | 'analyze' | 'decision', Readonly<ReservationAmounts>>> =
  Object.freeze({
    search: Object.freeze({ costMicroUsd: FIXTURE_PRICES.searchCallMicroUsd, requests: 1 }),
    extract: Object.freeze({ costMicroUsd: FIXTURE_PRICES.extractCallMicroUsd, requests: 1 }),
    plan: reservationOf(2_000, 2_048, FIXTURE_PRICES.research),
    extract_claims: reservationOf(12_000, 1_536, FIXTURE_PRICES.research),
    analyze: reservationOf(8_000, 2_048, FIXTURE_PRICES.research),
    decision: reservationOf(600, 0, FIXTURE_PRICES.decision),
  });

const SEARCH_SITE = { provider: 'fixture', operation: 'search' } as const satisfies ProviderCallSite;
const EXTRACT_SITE = { provider: 'fixture', operation: 'extract' } as const satisfies ProviderCallSite;
const PLAN_SITE = { provider: 'fixture', operation: 'plan' } as const satisfies ProviderCallSite;
const CLAIMS_SITE = { provider: 'fixture', operation: 'extract_claims' } as const satisfies ProviderCallSite;
const ANALYZE_SITE = { provider: 'fixture', operation: 'analyze' } as const satisfies ProviderCallSite;
const CLASSIFY_SITE = { provider: 'fixture', operation: 'classify' } as const satisfies ProviderCallSite;
const JUDGE_SITE = { provider: 'fixture', operation: 'judge' } as const satisfies ProviderCallSite;
const SCORE_SITE = { provider: 'fixture', operation: 'score' } as const satisfies ProviderCallSite;

/** The error of an attempt to start the fixture mode in production (spec.md §15). */
export class FixtureModeRefusedError extends Error {
  readonly code = 'fixture_mode_refused' as const;
  readonly environment: string;

  constructor(environment: string) {
    super(
      `The fixture mode is not permitted in the environment "${environment}". It answers with stored test data, so it is for development and for tests.`,
    );
    this.name = 'FixtureModeRefusedError';
    this.environment = environment;
  }
}

export interface FixtureProvidersOptions {
  /** The deployment environment. Without it, the adapter reads the environment variable `NODE_ENV`. */
  readonly environment?: string;
  /** A fixture set in place of the default set. Its type is `FixtureSetInput`. */
  readonly fixtures?: unknown;
  /** The attempt ledger. Without it, the set has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /** The clock in UTC milliseconds. Without it, the clock stays at `FIXTURE_TIME_MS`. */
  readonly now?: () => number;
  /**
   * A call of this function when the research model makes the plan of a question that the fixture set does not hold.
   * It names the run and the task of the call. The model answers with its general plan, and the set stores no claim
   * for that question. A worker of the fixture mode writes a line in its log for each call.
   */
  readonly onGenericPlan?: GenericPlanNotice;
}

/** What tells the process that the research model made the plan of a question that the fixture set does not hold. */
export type GenericPlanNotice = (call: { readonly runId: string; readonly taskId: string }) => void;

/** The search adapter of the fixture mode. Its `extract` is always there, because the fixture set has the content of each document. */
export interface FixtureSearchProvider extends SearchProvider {
  extract(request: ExtractRequest, context: CallContext): Promise<SourceSnapshot[]>;
}

export interface FixtureProviders {
  readonly mode: 'fixture';
  /** `FIXTURE_MODE_LABEL`. */
  readonly label: string;
  readonly search: FixtureSearchProvider;
  readonly research: ResearchModel;
  readonly decisions: DecisionProvider;
  readonly ledger: ProviderAttemptLedger;
  /** The fixture set with its indexes. */
  readonly set: FixtureSet;
  /** The question of the case of a kind. The value is `undefined` when the set has no case of that kind. */
  questionOf(kind: FixtureCaseKind): string | undefined;
}

// A stored key is the match keys of its parts. A match key has no control character.
const KEY_SEPARATOR = '\u0000';

// A call that must hit its time limit gives no answer until the signal of the call fires.
function stalled<T>(signal: AbortSignal, site: ProviderCallSite): Promise<ProviderAnswer<T>> {
  return new Promise<never>((_, reject) => {
    const end = (): void => {
      reject(new ProviderError('cancelled', { ...site, message: 'The fixture call ended without an answer.' }));
    };
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
  });
}

/** The answer of a model call: the value, the token usage and the estimated charge. */
function modelAnswer<T>(value: T, inputTokens: number, prices: TokenPrices): ProviderAnswer<T> {
  const outputTokens = countWords(JSON.stringify(value));
  return {
    value,
    usage: { inputTokens, outputTokens },
    estimatedCostMicroUsd: costOf(inputTokens, prices.input) + costOf(outputTokens, prices.output),
  };
}

function toSearchResult(document: FixtureDocumentEntry): SearchResult {
  return {
    url: document.url,
    title: document.title,
    snippet: document.snippet,
    ...(document.publishedAt === undefined ? {} : { publishedAt: document.publishedAt }),
    ...(document.independenceGroup === undefined ? {} : { independenceGroup: document.independenceGroup }),
  };
}

/** The documents for which the most query terms equal a keyword. Documents with the same count keep the order of the set. */
function rankDocuments(set: FixtureSet, query: string, maxResults: number): FixtureDocumentEntry[] {
  const terms = termsOf(query);
  return set.documents
    .map((document, position) => ({
      document,
      position,
      score: terms.reduce((count, term) => count + (document.keywords.has(term) ? 1 : 0), 0),
    }))
    .filter((entry) => entry.score > 0)
    .sort((first, second) => second.score - first.score || first.position - second.position)
    .slice(0, maxResults)
    .map((entry) => entry.document);
}

const COUNTER_SUFFIX = ' limitations';

/** The start of `text` with at most `maxChars` code points. */
function startOf(text: string, maxChars: number): string {
  return Array.from(text).slice(0, maxChars).join('');
}

/** The plan for a question that the fixture set does not store: one branch for an answer and one branch for counter-evidence. */
function genericPlan(question: string): ResearchPlan {
  const subject = termsOf(question).slice(0, 8).join(' ');
  // A question at the limit of the topic gives a subject that is too long for a query with the suffix.
  const counterQuery = `${startOf(subject, PROVIDER_LIMITS.queryChars - COUNTER_SUFFIX.length)}${COUNTER_SUFFIX}`.trimStart();
  return {
    question,
    requiredQuestions: [{ id: 'rq-answer', text: question, importance: 1 }],
    branches: [
      {
        id: 'b-primary',
        objective: 'Find primary sources that answer the question.',
        requiredQuestionIds: ['rq-answer'],
        queries: [question],
      },
      {
        id: 'b-counter',
        objective: 'Find counter-evidence and limits for the answer to the question.',
        requiredQuestionIds: ['rq-answer'],
        queries: [counterQuery],
      },
    ],
  };
}

/**
 * The stored claims of a question for the sources of the input. A claim needs a source whose content hash is the
 * hash of the text that the fixture set has for that link and capture type. The quote must occur in that text, so a
 * short excerpt can give fewer claims than the full content. Each claim of a document occurs once: with the first
 * source of that document that has its quote.
 */
function claimsFor(set: FixtureSet, question: string, sources: readonly SourceSnapshot[]): ExtractionResult['claims'] {
  const entry = set.casesByQuestion.get(matchKey(question));
  if (entry === undefined) return [];
  const claims: ExtractionResult['claims'] = [];
  const returned = new Set<string>();
  for (const source of sources) {
    const document = set.documentsByCanonicalUrl.get(source.canonicalUrl);
    if (document === undefined) continue;
    const captured = source.captureType === 'search_excerpt' ? document.snippet : document.content;
    if (source.contentHash !== contentHashOf(captured)) continue;
    for (const claim of entry.claims) {
      if (claim.document !== document || !containsText(captured, claim.quote)) continue;
      const key = `${claim.text}${KEY_SEPARATOR}${document.id}`;
      if (returned.has(key)) continue;
      returned.add(key);
      claims.push({ text: claim.text, quote: claim.quote, sourceId: source.id });
    }
  }
  return claims;
}

// Each adapter gives this same object to many calls, so it is frozen.
const NO_ANALYSIS: BranchResult = deepFreeze({
  followUpQueries: [],
  notes: 'The fixture set stores no analysis for this objective.',
});

/** A decision without a score: the adapter got no usable score. */
const NO_SCORE: Decision = deepFreeze({ label: 'score', uncertain: true });

/**
 * Makes the fixture adapters: a `SearchProvider`, a `ResearchModel` and a `DecisionProvider` that answer from a
 * fixture set. The adapters make no network call. Each call goes through the attempt ledger.
 * The fixture mode is for development and for tests. In production this function throws a `FixtureModeRefusedError`.
 */
export function createFixtureProviders(options: FixtureProvidersOptions = {}): FixtureProviders {
  const environment = options.environment ?? process.env.NODE_ENV;
  if (environment === 'production') throw new FixtureModeRefusedError(environment);
  const set = loadFixtureSet(options.fixtures ?? DEFAULT_FIXTURE_SET);
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => FIXTURE_TIME_MS);
  const caller = createProviderCaller({ ledger, now });
  const onGenericPlan = options.onGenericPlan;
  const storedKey = (...parts: string[]): string => parts.map(matchKey).join(KEY_SEPARATOR);

  const search: FixtureSearchProvider = {
    async search(request, context): Promise<SearchResult[]> {
      createCallContext(context, SEARCH_SITE);
      const parsed = parseSearchRequest(request, SEARCH_SITE);
      return caller(context, { ...SEARCH_SITE, request, reservation: RESERVATIONS.search }, async () => ({
        value: rankDocuments(set, parsed.query, parsed.maxResults ?? DEFAULT_MAX_RESULTS).map(toSearchResult),
        reportedCostMicroUsd: FIXTURE_PRICES.searchCallMicroUsd,
      }));
    },

    /** Gives the full content of each link that the fixture set has. A link that the set does not have gives no snapshot. */
    async extract(request, context): Promise<SourceSnapshot[]> {
      const callContext = createCallContext(context, EXTRACT_SITE);
      const urls = parseExtractRequest(request, EXTRACT_SITE);
      return caller(context, { ...EXTRACT_SITE, request, reservation: RESERVATIONS.extract }, async () => {
        const snapshots: SourceSnapshot[] = [];
        const captured = new Set<string>();
        for (const url of urls) {
          const document = set.documentsByCanonicalUrl.get(canonicalizeUrl(url));
          if (document === undefined || captured.has(document.canonicalUrl)) continue;
          captured.add(document.canonicalUrl);
          snapshots.push(
            createSourceSnapshot(
              {
                runId: callContext.runId,
                url,
                title: document.title,
                retrievedAt: isoTimeOf(now()),
                ...(document.publishedAt === undefined ? {} : { publishedAt: document.publishedAt }),
                ...(document.independenceGroup === undefined
                  ? {}
                  : { independenceGroup: document.independenceGroup }),
                provider: 'fixture',
                captureType: 'full_content',
                content: document.content,
              },
              EXTRACT_SITE,
            ),
          );
        }
        return { value: snapshots, reportedCostMicroUsd: FIXTURE_PRICES.extractCallMicroUsd };
      });
    },
  };

  const research: ResearchModel = {
    async plan(question, context): Promise<ResearchPlan> {
      const callContext = createCallContext(context, PLAN_SITE);
      const text = parseQuestion(question, PLAN_SITE);
      return caller(context, { ...PLAN_SITE, request: question, reservation: RESERVATIONS.plan }, async (signal) => {
        const entry = set.casesByQuestion.get(matchKey(text));
        if (entry?.stall === true) return stalled<ResearchPlan>(signal, PLAN_SITE);
        // The set has no case for the question, so this call makes the general plan.
        if (entry === undefined) onGenericPlan?.({ runId: callContext.runId, taskId: callContext.taskId });
        return modelAnswer(entry?.plan ?? genericPlan(text), countWords(text), FIXTURE_PRICES.research);
      });
    },

    async extract(input, context): Promise<ExtractionResult> {
      createCallContext(context, CLAIMS_SITE);
      const parsed = parseExtractionInput(input, CLAIMS_SITE);
      return caller(context, { ...CLAIMS_SITE, request: input, reservation: RESERVATIONS.extract_claims }, async () => {
        const sourceTokens = parsed.sources.reduce((count, source) => count + countWords(source.title), 0);
        return modelAnswer(
          { claims: claimsFor(set, parsed.question, parsed.sources) },
          countWords(parsed.question) + countWords(parsed.objective) + sourceTokens,
          FIXTURE_PRICES.research,
        );
      });
    },

    async analyze(input, context): Promise<BranchResult> {
      createCallContext(context, ANALYZE_SITE);
      const parsed = parseBranchInput(input, ANALYZE_SITE);
      return caller(context, { ...ANALYZE_SITE, request: input, reservation: RESERVATIONS.analyze }, async () =>
        modelAnswer(
          set.analysesByObjective.get(matchKey(parsed.objective)) ?? NO_ANALYSIS,
          countWords(parsed.objective) + countWords(parsed.contextSummary),
          FIXTURE_PRICES.research,
        ),
      );
    },
  };

  const decisions: DecisionProvider = {
    async classify(input: ClassificationInput, context): Promise<Decision> {
      createCallContext(context, CLASSIFY_SITE);
      const parsed = parseClassificationInput(input, CLASSIFY_SITE);
      return caller(context, { ...CLASSIFY_SITE, request: input, reservation: RESERVATIONS.decision }, async () => {
        // A text without a stored decision gets the first requested label. The decision is uncertain.
        const decision: Decision = set.classifications.get(storedKey(parsed.text, ...parsed.labels)) ?? {
          label: parsed.labels[0],
          uncertain: true,
        };
        return modelAnswer(decision, countWords(parsed.text) + countWords(parsed.labels.join(' ')), FIXTURE_PRICES.decision);
      });
    },

    async judge(input: JudgmentInput, context): Promise<Decision> {
      createCallContext(context, JUDGE_SITE);
      const parsed = parseJudgmentInput(input, JUDGE_SITE);
      return caller(context, { ...JUDGE_SITE, request: input, reservation: RESERVATIONS.decision }, async () => {
        // A pair without a stored verdict: a passage that contains the claim text supports it. Each other passage is insufficient.
        const decision: Decision =
          set.judgments.get(storedKey(parsed.claim, parsed.passage)) ??
          (containsText(parsed.passage, parsed.claim)
            ? { label: 'supports', score: 1 }
            : { label: 'insufficient', score: 0, uncertain: true });
        return modelAnswer(decision, countWords(parsed.claim) + countWords(parsed.passage), FIXTURE_PRICES.decision);
      });
    },

    async score(input: ScoreInput, context): Promise<Decision> {
      createCallContext(context, SCORE_SITE);
      const parsed = parseScoreInput(input, SCORE_SITE);
      return caller(context, { ...SCORE_SITE, request: input, reservation: RESERVATIONS.decision }, async () =>
        modelAnswer(
          set.scores.get(storedKey(parsed.prompt, parsed.candidate)) ?? NO_SCORE,
          countWords(parsed.prompt) + countWords(parsed.candidate),
          FIXTURE_PRICES.decision,
        ),
      );
    },
  };

  return Object.freeze({
    mode: 'fixture',
    label: FIXTURE_MODE_LABEL,
    search,
    research,
    decisions,
    ledger,
    set,
    questionOf: (kind: FixtureCaseKind): string | undefined => set.cases.find((entry) => entry.kind === kind)?.question,
  });
}
