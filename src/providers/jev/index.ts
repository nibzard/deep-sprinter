import type { CalibrationSettings } from '../../research/runs/index';
import { safeParseContract } from '../../service/validation/errors';
import { InMemoryProviderAttemptLedger, type ProviderAttemptLedger, type ProviderOperation } from '../attempt-ledger';
import { createProviderCaller } from '../call';
import { dependenceByScreen, duplicateByScreen } from '../decisions/deterministic';
import { binaryOf, choiceOf, decided, deepFreeze, ratingOf } from '../decisions/results';
import {
  COMPLEXITIES,
  DECISION_TYPES,
  GAP_IMPORTANCE_LEVELS,
  GAP_NOVELTY_LEVELS,
  INTENTS,
  RELATIONS,
  RETRIEVAL_ROUTES,
  AnswerScreenInputSchema,
  CitationBatchInputSchema,
  CitationInputSchema,
  ClaimBatchInputSchema,
  DependenceBatchInputSchema,
  DuplicateInputSchema,
  GapInputSchema,
  IntentInputSchema,
  SourceBatchInputSchema,
  SourceInputSchema,
  escalationOf,
  parseDecisionInput,
  type AnswerScreening,
  type CitationCheck,
  type ClaimRelation,
  type Complexity,
  type DependenceJudgment,
  type DuplicateJudgment,
  type GapScore,
  type Intent,
  type IntentClassification,
  type Relation,
  type ResearchDecisions,
  type RetrievalRoute,
  type SourceJudgment,
} from '../decisions/types';
import { ProviderError, type ProviderCallSite } from '../errors';
import type { CallContext, ClassificationInput, Decision, DecisionProvider, JudgmentInput, ScoreInput } from '../index';
import { ApiKeySchema, httpFailureCode, retryAfterMsOf, withoutSecret } from '../http';
import { parseClassificationInput, parseJudgmentInput, parseScoreInput } from '../requests';
import type { TokenUsage } from '../usage';
import {
  JEV_PROVIDER,
  JevConfigurationSchema,
  MEASURED_JEV_CALIBRATION,
  MEASURED_JEV_CONFIGURATION,
  SystemOneItemsPerRequestSchema,
  checkedCalibrationOf,
  costOf,
  operationOf,
  outputTokensOf,
  reservationOf,
  thresholdOf,
  tokensOf,
  type JevConfiguration,
  type SystemOneItemsPerRequest,
} from './contract';
import { failureTextOf, readEnvelope } from './http';
import {
  QUESTION_NAME,
  checkAnswer,
  distributionOf,
  questionProblemOf,
  type AnswerCheck,
  type JevAnswer,
  type JevQuestionEntry,
} from './protocol';
import {
  RATING_LEVELS,
  classificationRequest,
  claimRequest,
  claimsRequest,
  citationRequest,
  citationsRequest,
  dependenceRequest,
  duplicateRequest,
  gapBatchRequest,
  gapRequest,
  intentQuestions,
  intentState,
  ratingRequest,
  screenRequest,
  sourceRequest,
  sourcesRequest,
} from './questions';

export {
  JevCalibrationSchema,
  JevConfigurationSchema,
  MEASURED_JEV_CALIBRATION,
  MEASURED_JEV_CONFIGURATION,
  SystemOneItemsPerRequestSchema,
  UNCALIBRATED_JEV_THRESHOLDS,
  estimatedTokensOf,
  jevCalibrationOf,
  selectedJevModel,
  thresholdOf,
  type JevConfiguration,
  type SystemOneItemsPerRequest,
} from './contract';
export type { JevAnswer, JevQuestion, JevQuestionEntry } from './protocol';

/** The client that sends a request of the adapter. It has the signature of the client of the runtime. A test passes a client that gives recorded answers. */
export type JevTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

export interface JevOptions extends SystemOneOptions {
  /** The key of the account of the provider. The adapter sends it in the header `authorization` and states it nowhere else. */
  readonly apiKey: string;
}

/**
 * The options of a decision provider on a server of the System One protocol. A server on this machine can need no key:
 * without `apiKey`, a request has no header `authorization`.
 */
export interface SystemOneOptions {
  readonly apiKey?: string;
  /** Without it, the adapter uses `MEASURED_JEV_CONFIGURATION`. */
  readonly configuration?: JevConfiguration;
  /**
   * The calibration of the run: the model version whose thresholds apply, and the thresholds by decision type. The
   * run configuration seals it (spec.md §5.4). Without it, the adapter uses `MEASURED_JEV_CALIBRATION`, whose
   * thresholds are not calibrated.
   */
  readonly calibration?: CalibrationSettings;
  /** The attempt ledger. Without it, the adapter has its own ledger, which a restart loses. */
  readonly ledger?: ProviderAttemptLedger;
  /** The clock in UTC milliseconds. The adapter reads it for the delay of the header `retry-after` only. The caller of the ledger reads the same clock. */
  readonly now?: () => number;
  /** The client that sends a request. Without it, the adapter uses the client of the runtime. */
  readonly fetch?: JevTransport;
  /**
   * The header that names a request of the provider in an answer that is not a success. The adapter states that
   * identifier in its error. Without it, the adapter reads `x-typesafe-request-id`, the header of Jev.
   */
  readonly requestIdHeader?: string;
  /**
   * The most items that a method sends in one request, by method. Without it, a method sends each item of its batch in
   * one request. The parts of a batch go at one time, so a batch adds one round trip. A part that fails makes the batch
   * fail.
   */
  readonly itemsPerRequest?: SystemOneItemsPerRequest;
}

/**
 * Sends `items` in requests of at most `size` items, all at one time, and gives the result of each item in the order of
 * `items`. `judge` makes the request of one part and the result of each of its items. Without a limit, one request.
 */
async function byParts<T, R>(items: readonly T[], size: number | undefined, judge: (part: readonly T[]) => Promise<readonly R[]>): Promise<R[]> {
  const part = size ?? items.length;
  const parts: (readonly T[])[] = [];
  for (let at = 0; at < items.length; at += part) parts.push(items.slice(at, at + part));
  const judged = await Promise.all(parts.map(judge));
  return judged.flat();
}

/** A request in the System One protocol: the state that each question refers to, and the questions. */
export interface JevRequest {
  /** The content that each question of the request refers to: a string, an object or an array. */
  readonly state: unknown;
  readonly questions: readonly JevQuestionEntry[];
}

/** The answers of one request after their check at the boundary of the adapter. */
export interface JevAnswers {
  /** The model that answered, as the response states it. */
  readonly model: string;
  readonly answers: Readonly<Record<string, JevAnswer>>;
  readonly usage: Readonly<TokenUsage> | undefined;
}

/** The threshold of the decision of each question of a request, by the name of the question. `undefined` when no threshold applies. */
type ThresholdsOf = ReadonlyMap<string, number | undefined>;

/**
 * The decision provider Jev, hosted by TypeSafe (spec.md §5.2, §7.3, §9). It makes the three requests of
 * `DecisionProvider` and each decision of `ResearchDecisions` in the System One protocol. `ask` sends questions that
 * share one state in one request. The operation of an attempt in the ledger is that of the method: a relation, a
 * relevance, a screening and an entailment are judgments, the intent is a classification, and a gap is a score.
 */
export type JevDecisionProvider = SystemOneDecisionProvider<typeof JEV_PROVIDER>;

/** A decision provider on a server of the System One protocol. `P` is the name of its adapter. */
export interface SystemOneDecisionProvider<P extends string> extends DecisionProvider, ResearchDecisions {
  readonly provider: P;
  /** The model of each request: a name or an alias, for example `jev-latest`. */
  readonly model: string;
  readonly ledger: ProviderAttemptLedger;
  /** A sealed copy of the calibration of the adapter. */
  readonly calibration: CalibrationSettings;
  ask(request: JevRequest, context: CallContext): Promise<JevAnswers>;
}

const REQUEST_ID_HEADER = 'x-typesafe-request-id';
// An identifier of a request of the provider, as the provider states it in a header of an answer that is not a success.
const REQUEST_ID = /^[\x21-\x7e]{1,128}$/;

function describe(cause: unknown): string {
  const messages: string[] = [];
  let current: unknown = cause;
  while (current !== undefined && current !== null && messages.length < 5) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = (current as { cause?: unknown }).cause;
  }
  return messages.join('; ');
}

function invalidInput(site: ProviderCallSite, detail: string, message: string, cause?: unknown): ProviderError {
  return new ProviderError('invalid_input', { ...site, detail, message: `${detail}: ${message}`, cause });
}

/**
 * Checks the questions of a request before the adapter sends it. Each problem is an `invalid_input` error that names
 * the question. The provider answers 400 to a question with a problem, and a call that it refused leaves an uncertain
 * charge in the ledger.
 */
function checkedEntriesOf(questions: readonly JevQuestionEntry[], site: ProviderCallSite): readonly JevQuestionEntry[] {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw invalidInput(site, 'request.questions', 'The request must have at least one question.');
  }
  const ids = new Set<string>();
  return questions.map((value, index) => {
    const detail = `request.questions[${index}]`;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidInput(site, detail, 'Each question must be an object.');
    const { id, decisionType, question } = value as JevQuestionEntry;
    if (typeof id !== 'string' || !QUESTION_NAME.test(id)) {
      throw invalidInput(site, `${detail}.id`, 'The name of a question must have 1 to 64 letters, digits, `_`, `-` or `.`.');
    }
    if (ids.has(id)) throw invalidInput(site, `${detail}.id`, `Two questions have the name "${id}". The provider answers by the name.`);
    ids.add(id);
    if (!DECISION_TYPES.includes(decisionType)) {
      throw invalidInput(site, `${detail}.decisionType`, `The type of the decision must be one of: ${DECISION_TYPES.join(', ')}.`);
    }
    const problem = questionProblemOf(question);
    if (problem !== undefined) throw invalidInput(site, detail, problem);
    return { id, decisionType, question } as const;
  });
}

/**
 * Makes the decision provider Jev. Each HTTP request goes through the attempt ledger: the ledger gets the attempt and
 * its reservation before the adapter sends the request, and the outcome, the usage and the charge after the call. A
 * request with several questions is one call and one attempt: the provider answers a batch in the time of one question.
 * The adapter validates each answer at its boundary, and it makes a decision certain only when the response names the
 * model version of the calibration and the strength of the answer is at or above the threshold of its type. The adapter
 * does not retry: the scheduler decides on a new attempt (spec.md §7.2).
 */
export function createJevDecisionProvider(options: JevOptions): JevDecisionProvider {
  return createSystemOneDecisionProvider(JEV_PROVIDER, 'Jev', options, true);
}

/**
 * Makes a decision provider on a server of the System One protocol, with the rules of `createJevDecisionProvider`.
 * `provider` is the name of the adapter for the attempt ledger, for errors and for the calibration, and `label` names
 * the adapter in a message. When `keyRequired` is `false`, a provider without `apiKey` sends no header `authorization`.
 * Without a configuration and a calibration, the adapter uses those of the measurement of Jev, so an adapter of another
 * name must state both. Without `itemsPerRequest`, each method sends the items of its batch in one request.
 */
export function createSystemOneDecisionProvider<P extends string>(
  provider: P,
  label: string,
  options: SystemOneOptions,
  keyRequired: boolean,
): SystemOneDecisionProvider<P> {
  const PROVIDER = provider;
  const CONFIGURE_SITE = { provider: PROVIDER, operation: 'configure' } as const satisfies ProviderCallSite;
  const siteOf = (operation: string): ProviderCallSite => ({ provider: PROVIDER, operation });
  const key = !keyRequired && options.apiKey === undefined ? { success: true as const, data: '' } : safeParseContract(ApiKeySchema, options.apiKey);
  if (!key.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.apiKey',
      message: `options.apiKey must be the key of the provider: ${key.error.message}`,
      sent: false,
    });
  }
  const checked = safeParseContract(JevConfigurationSchema, options.configuration ?? MEASURED_JEV_CONFIGURATION);
  if (!checked.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.configuration',
      message: `The configuration of the ${label} adapter is not valid: ${checked.error.message}`,
      sent: false,
      cause: checked.error,
    });
  }
  const configuration = checked.data;
  const limits = safeParseContract(SystemOneItemsPerRequestSchema, options.itemsPerRequest ?? {});
  if (!limits.success) {
    throw new ProviderError('adapter_error', {
      ...CONFIGURE_SITE,
      detail: 'options.itemsPerRequest',
      message: `The limits of the items of a request of the ${label} adapter are not valid: ${limits.error.message}`,
      sent: false,
      cause: limits.error,
    });
  }
  const itemsPerRequest = limits.data;
  const calibration = checkedCalibrationOf(options.calibration ?? MEASURED_JEV_CALIBRATION, configuration, CONFIGURE_SITE, PROVIDER, label);
  const apiKey = key.data;
  const { prices } = configuration;
  const ledger = options.ledger ?? new InMemoryProviderAttemptLedger();
  const now = options.now ?? ((): number => Date.now());
  const caller = createProviderCaller({ ledger, now });
  const transport: JevTransport = options.fetch ?? ((endpoint, init) => globalThis.fetch(endpoint, init));
  const requestHeaders: Record<string, string> = apiKey === '' ? { 'content-type': 'application/json' } : { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };

  /** A call that reached no answer: the adapter could not connect, or the connection ended before the answer. */
  function unreachable(site: ProviderCallSite, cause: unknown): ProviderError {
    return new ProviderError('provider_unavailable', {
      ...site,
      detail: 'connection',
      message: withoutSecret(`The adapter could not reach the provider: ${describe(cause)}`, apiKey),
      cause,
    });
  }

  /** Sends one request and gives the body of the answer of the provider when it is a success. */
  async function post(site: ProviderCallSite, body: string, signal: AbortSignal): Promise<string> {
    let response: Response;
    try {
      response = await transport(configuration.endpoint, { method: 'POST', headers: requestHeaders, body, signal });
    } catch (cause) {
      throw unreachable(site, cause);
    }
    let bodyOfAnswer: string;
    try {
      bodyOfAnswer = await response.text();
    } catch (cause) {
      throw unreachable(site, cause);
    }
    if (response.ok) return bodyOfAnswer;
    const stated = failureTextOf(bodyOfAnswer);
    const label = response.statusText === '' ? String(response.status) : `${response.status} ${response.statusText}`;
    const requestId = response.headers.get(options.requestIdHeader ?? REQUEST_ID_HEADER) ?? '';
    const reference = REQUEST_ID.test(requestId) ? ` (request ${requestId})` : '';
    // The adapter reads its clock for the delay in `retry-after` when the header is present, and for nothing else.
    const retryAfter = response.headers.get('retry-after');
    throw new ProviderError(httpFailureCode(response.status), {
      ...site,
      detail: 'response.status',
      message: withoutSecret(`The provider answered ${label}${reference}${stated === '' ? '.' : `: ${stated}`}`, apiKey),
      retryAfterMs: retryAfter === null ? undefined : retryAfterMsOf(retryAfter, now()),
    });
  }

  /** The charge of one answer from its tokens and the price list. The provider states no charge. */
  function chargeOf(usage: Readonly<TokenUsage> | undefined): number | undefined {
    if (usage === undefined) return undefined;
    return costOf(usage.inputTokens ?? 0, prices.tokens.input) + costOf(usage.outputTokens ?? 0, prices.tokens.output);
  }

  /**
   * The threshold of the decision of each question of `request`, for the model of one response. A question states its
   * decision type (`questions.ts`), so the threshold of a type applies to the decision that its question makes.
   * `undefined` when the question states no type, or when no threshold applies.
   */
  function thresholdsFor(request: JevRequest, answers: JevAnswers): ThresholdsOf {
    return new Map(request.questions.map((entry): readonly [string, number | undefined] => [entry.id, thresholdOf(calibration, answers.model, entry.decisionType)]));
  }

  /**
   * Sends one request and gives the answer of each question after its check. `site` names the method in an error of
   * the request, and `operation` is the operation of the attempt in the ledger. The adapter states each defect of the
   * request before it sends it. A defect of an answer is an `invalid_response` error with the usage of the answer,
   * because the provider charged for it.
   */
  async function ask(request: JevRequest, context: CallContext, site: ProviderCallSite = siteOf('ask'), operation?: ProviderOperation): Promise<JevAnswers> {
    const entries = checkedEntriesOf(request.questions, site);
    let stateText: string | undefined;
    try {
      stateText = JSON.stringify(request.state);
    } catch {
      stateText = undefined;
    }
    const state = request.state;
    if (stateText === undefined || state === null || typeof state !== 'object' && typeof state !== 'string') {
      throw invalidInput(site, 'request.state', 'The state must be a string, an object or an array of data that JSON can state.');
    }
    const questionTexts = entries.map((entry) => JSON.stringify(entry.question));
    const body = JSON.stringify({
      model: configuration.model,
      state,
      questions: Object.fromEntries(entries.map((entry) => [entry.id, entry.question])),
    });
    // The provider answers 400 to a request above the context of the model. The adapter states it before it sends.
    const tokens = tokensOf(body, stateText, questionTexts);
    if (tokens.inputTokens > configuration.context.requestTokens) {
      throw invalidInput(
        site,
        'request.state',
        `The request has about ${tokens.inputTokens} input tokens, and the model admits ${configuration.context.requestTokens} for a request. Send a shorter state or fewer questions.`,
      );
    }
    if (tokens.questionTokens > configuration.context.questionTokens) {
      throw invalidInput(
        site,
        'request.state',
        `The state has about ${tokens.questionTokens} tokens, and the model admits ${configuration.context.questionTokens} for a question. Send a shorter state.`,
      );
    }
    const questions = entries.map((entry) => entry.question);
    // A method of the adapter states the operation of its attempt. A direct request of `ask` has the operation of its first question.
    const siteOfAttempt = { provider: PROVIDER, operation: operation ?? operationOf(questions) } as const satisfies ProviderCallSite;
    return deepFreeze(
      await caller(
        context,
        {
          ...siteOfAttempt,
          model: configuration.model,
          request: body,
          reservation: reservationOf(tokens.inputTokens, outputTokensOf(questions), prices),
          timeoutMs: configuration.timeouts.answerMs,
        },
        async (signal) => {
          const envelope = readEnvelope(await post(siteOfAttempt, body, signal), siteOfAttempt);
          const answers: Record<string, JevAnswer> = {};
          for (const entry of entries) {
            const raw = Object.hasOwn(envelope.answers, entry.id) ? envelope.answers[entry.id] : undefined;
            const check: AnswerCheck =
              raw === undefined ? { ok: false, problem: 'The provider stated no answer for the question.' } : checkAnswer(entry.question, raw);
            if (!check.ok) {
              throw new ProviderError('invalid_response', {
                ...siteOfAttempt,
                detail: `answers.${entry.id}`,
                message: `The answer of the question "${entry.id}" is not usable. ${check.problem}`,
                usage: envelope.usage,
                estimatedCostMicroUsd: chargeOf(envelope.usage),
              });
            }
            answers[entry.id] = check.answer;
          }
          return { value: { model: envelope.model, answers, usage: envelope.usage }, usage: envelope.usage, estimatedCostMicroUsd: chargeOf(envelope.usage) };
        },
      ),
    );
  }

  /**
   * The answer of one question, with the type that its question asked for. `ask` refused an answer that was absent or
   * of another type, so each method reads the answer of a question of its own request. `type` only selects that type.
   */
  function answerOf<T extends JevAnswer['type']>(answers: JevAnswers, id: string, _type: T): Extract<JevAnswer, { readonly type: T }> {
    return answers.answers[id] as Extract<JevAnswer, { readonly type: T }>;
  }

  /** The result of one decision of the provider. It states the model that answered. */
  function byProvider<T extends object>(model: string, body: T): T & { readonly source: 'decision_provider'; readonly model: string } {
    return deepFreeze({ source: 'decision_provider', model, ...body });
  }

  /** The judgment of two outcomes from the answer of a noul. */
  function noulOf(answers: JevAnswers, id: string, threshold: ThresholdsOf) {
    return binaryOf(answerOf(answers, id, 'noul').noul, threshold.get(id));
  }

  /** The relation of a passage to a claim, with the distribution over the three relations. */
  function relationOf(answers: JevAnswers, id: string, threshold: ThresholdsOf): ClaimRelation['relation'] {
    const answer = answerOf(answers, id, 'choice');
    return choiceOf(answer.choice as Relation, distributionOf(answer.probabilities, RELATIONS), answer.confidence, threshold.get(id));
  }

  /** The judgment of a source: its relevance and its likelihood of being a primary source. `prefix` is empty for one source, and `item_<number>_` in a batch. */
  function sourceOf(answers: JevAnswers, prefix: string, threshold: ThresholdsOf): Omit<SourceJudgment, 'source' | 'model'> {
    return {
      relevance: noulOf(answers, `${prefix}relevance`, threshold),
      primarySource: noulOf(answers, `${prefix}primary_source`, threshold),
    };
  }

  function gapOf(answers: JevAnswers, thresholds: ThresholdsOf, prefix = ''): GapScore {
    const importance = `${prefix}importance`;
    const novelty = `${prefix}novelty`;
    return byProvider(answers.model, {
      importance: ratingOf(answerOf(answers, importance, 'score'), GAP_IMPORTANCE_LEVELS, thresholds.get(importance)),
      novelty: ratingOf(answerOf(answers, novelty, 'score'), GAP_NOVELTY_LEVELS, thresholds.get(novelty)),
    });
  }

  function citationOf(answers: JevAnswers, id: string, threshold: ThresholdsOf): Omit<CitationCheck, 'source' | 'model'> {
    const probability = answerOf(answers, id, 'noul').noul;
    const label = probability >= 0.5 ? 'entailed' : 'not_entailed';
    return { decision: decided(label, probability >= 0.5 ? probability : 1 - probability, threshold.get(id)), probability };
  }

  /** The judgment of the dependence of a pair of sources from the answer of a noul. The strength is the distance of the probability from 0.5. */
  function dependenceOf(answers: JevAnswers, id: string, threshold: ThresholdsOf): Omit<DependenceJudgment, 'source' | 'model' | 'screen'> {
    const probability = answerOf(answers, id, 'noul').noul;
    return { decision: decided(probability >= 0.5 ? 'dependent' : 'independent', probability >= 0.5 ? probability : 1 - probability, threshold.get(id)), probability };
  }

  const decisions: ResearchDecisions = {
    async classifyIntent(input, context): Promise<IntentClassification> {
      const site = siteOf('classify_intent');
      const parsed = parseDecisionInput(IntentInputSchema, input, site, 'classifyIntent');
      const request: JevRequest = { state: intentState(parsed.question), questions: intentQuestions() };
      const answers = await ask(request, context, site, 'classify');
      const threshold = thresholdsFor(request, answers);
      const intent = answerOf(answers, 'intent', 'choice');
      const complexity = answerOf(answers, 'complexity', 'choice');
      const route = answerOf(answers, 'route', 'choice');
      return byProvider(answers.model, {
        intent: choiceOf(intent.choice as Intent, distributionOf(intent.probabilities, INTENTS), intent.confidence, threshold.get('intent')),
        complexity: choiceOf(complexity.choice as Complexity, distributionOf(complexity.probabilities, COMPLEXITIES), complexity.confidence, threshold.get('complexity')),
        route: choiceOf(route.choice as RetrievalRoute, distributionOf(route.probabilities, RETRIEVAL_ROUTES), route.confidence, threshold.get('route')),
      });
    },

    async judgeSource(input, context): Promise<SourceJudgment> {
      const site = siteOf('judge_source');
      const parsed = parseDecisionInput(SourceInputSchema, input, site, 'judgeSource');
      const request = sourceRequest(parsed);
      const answers = await ask(request, context, site, 'judge');
      return byProvider(answers.model, sourceOf(answers, '', thresholdsFor(request, answers)));
    },

    async judgeSources(input, context): Promise<readonly SourceJudgment[]> {
      const site = siteOf('judge_sources');
      const parsed = parseDecisionInput(SourceBatchInputSchema, input, site, 'judgeSources');
      const judged = await byParts(parsed.sources, itemsPerRequest.sources, async (part) => {
        const request = sourcesRequest(parsed.question, part);
        const answers = await ask(request, context, site, 'judge');
        const threshold = thresholdsFor(request, answers);
        return part.map((_, index) => byProvider(answers.model, sourceOf(answers, `item_${index}_`, threshold)));
      });
      return deepFreeze(judged);
    },

    async judgeClaim(input, context): Promise<ClaimRelation> {
      const site = siteOf('judge_claim');
      const parsed = parseJudgmentInput(input, site);
      const request = claimRequest(parsed);
      const answers = await ask(request, context, site, 'judge');
      return byProvider(answers.model, { relation: relationOf(answers, 'relation', thresholdsFor(request, answers)) });
    },

    async judgeClaims(input, context): Promise<readonly ClaimRelation[]> {
      const site = siteOf('judge_claims');
      const parsed = parseDecisionInput(ClaimBatchInputSchema, input, site, 'judgeClaims');
      const judged = await byParts(parsed.pairs, itemsPerRequest.claims, async (part) => {
        const request = claimsRequest(part);
        const answers = await ask(request, context, site, 'judge');
        const threshold = thresholdsFor(request, answers);
        return part.map((_, index) => byProvider(answers.model, { relation: relationOf(answers, `item_${index}_relation`, threshold) }));
      });
      return deepFreeze(judged);
    },

    async judgeDuplicate(input, context): Promise<DuplicateJudgment> {
      const site = siteOf('judge_duplicate');
      const parsed = parseDecisionInput(DuplicateInputSchema, input, site, 'judgeDuplicate');
      // A comparison of the two texts decides the pairs that it can. The provider judges only a pair that it finds plausible.
      const screened = duplicateByScreen(parsed.first, parsed.second);
      if (screened !== undefined) return screened;
      const request = duplicateRequest(parsed);
      const answers = await ask(request, context, site, 'judge');
      const probability = answerOf(answers, 'duplicate', 'noul').noul;
      return byProvider(answers.model, {
        decision: decided(probability >= 0.5 ? 'duplicate' : 'distinct', probability >= 0.5 ? probability : 1 - probability, thresholdsFor(request, answers).get('duplicate')),
        screen: 'decision_provider',
        probability,
      });
    },

    async judgeDependence(input, context): Promise<readonly DependenceJudgment[]> {
      const site = siteOf('judge_dependence');
      const parsed = parseDecisionInput(DependenceBatchInputSchema, input, site, 'judgeDependence');
      // A comparison of the texts of the two sources decides a copy. The provider judges each other pair.
      const screened = parsed.pairs.map((pair) => dependenceByScreen(parsed.sources[pair.first]!, parsed.sources[pair.second]!));
      const asked = parsed.pairs.filter((_, index) => screened[index] === undefined);
      if (asked.length === 0) return deepFreeze(screened.filter((judgment): judgment is DependenceJudgment => judgment !== undefined));
      const judged = await byParts(asked, itemsPerRequest.dependence, async (part) => {
        const request = dependenceRequest(parsed.sources, part);
        const answers = await ask(request, context, site, 'judge');
        const threshold = thresholdsFor(request, answers);
        return part.map((_, index): DependenceJudgment => byProvider(answers.model, { ...dependenceOf(answers, `pair_${index}`, threshold), screen: 'decision_provider' }));
      });
      // `position` is the number of each pair that the provider judged, in the order of the pairs.
      let position = 0;
      return deepFreeze(
        parsed.pairs.map((_, index): DependenceJudgment => {
          const judgment = screened[index];
          if (judgment !== undefined) return judgment;
          const askedAt = position;
          position += 1;
          return judged[askedAt]!;
        }),
      );
    },

    async scoreGap(input, context): Promise<GapScore> {
      const site = siteOf('score_gap');
      const parsed = parseDecisionInput(GapInputSchema, input, site, 'scoreGap');
      const request = gapRequest(parsed);
      const answers = await ask(request, context, site, 'score');
      return gapOf(answers, thresholdsFor(request, answers));
    },

    async scoreGaps(inputs, context): Promise<readonly GapScore[]> {
      if (inputs.length === 0) return [];
      const site = siteOf('score_gap');
      const parsed = inputs.map((input) => parseDecisionInput(GapInputSchema, input, site, 'scoreGaps'));
      const request = gapBatchRequest(parsed);
      const answers = await ask(request, context, site, 'score');
      const thresholds = thresholdsFor(request, answers);
      return parsed.map((_, index) => gapOf(answers, thresholds, `gap_${index}_`));
    },

    async screenAnswer(input, context): Promise<AnswerScreening> {
      const site = siteOf('screen_answer');
      const parsed = parseDecisionInput(AnswerScreenInputSchema, input, site, 'screenAnswer');
      const request = screenRequest(parsed);
      const answers = await ask(request, context, site, 'judge');
      const threshold = thresholdsFor(request, answers);
      const relevance = noulOf(answers, 'relevance', threshold);
      const correctness = noulOf(answers, 'correctness', threshold);
      return byProvider(answers.model, {
        relevance,
        correctness,
        escalation: escalationOf(relevance, correctness, { pivotal: parsed.pivotal, researchModelChecked: false }),
      });
    },

    async checkCitation(input, context): Promise<CitationCheck> {
      const site = siteOf('check_citation');
      const parsed = parseDecisionInput(CitationInputSchema, input, site, 'checkCitation');
      const request = citationRequest(parsed);
      const answers = await ask(request, context, site, 'judge');
      return byProvider(answers.model, citationOf(answers, 'entailed', thresholdsFor(request, answers)));
    },

    async checkCitations(input, context): Promise<readonly CitationCheck[]> {
      const site = siteOf('check_citations');
      const parsed = parseDecisionInput(CitationBatchInputSchema, input, site, 'checkCitations');
      const judged = await byParts(parsed.citations, itemsPerRequest.citations, async (part) => {
        const request = citationsRequest(part);
        const answers = await ask(request, context, site, 'judge');
        const threshold = thresholdsFor(request, answers);
        return part.map((_, index) => byProvider(answers.model, citationOf(answers, `item_${index}_entailed`, threshold)));
      });
      return deepFreeze(judged);
    },
  };

  const port: DecisionProvider = {
    async classify(input: ClassificationInput, context: CallContext): Promise<Decision> {
      const site = siteOf('classify');
      const parsed = parseClassificationInput(input, site);
      const request = classificationRequest(parsed);
      const answers = await ask(request, context, site, 'classify');
      const answer = answerOf(answers, 'label', 'choice');
      return choiceOf(answer.choice, distributionOf(answer.probabilities, parsed.labels), answer.confidence, thresholdsFor(request, answers).get('label')).decision;
    },

    async judge(input: JudgmentInput, context: CallContext): Promise<Decision> {
      const site = siteOf('judge');
      const parsed = parseJudgmentInput(input, site);
      const request = claimRequest(parsed);
      const answers = await ask(request, context, site, 'judge');
      return relationOf(answers, 'relation', thresholdsFor(request, answers)).decision;
    },

    async score(input: ScoreInput, context: CallContext): Promise<Decision> {
      const site = siteOf('score');
      const parsed = parseScoreInput(input, site);
      const request = ratingRequest(parsed);
      const answers = await ask(request, context, site, 'score');
      return ratingOf(answerOf(answers, 'rating', 'score'), RATING_LEVELS, thresholdsFor(request, answers).get('rating')).decision;
    },
  };

  return Object.freeze({
    provider: PROVIDER,
    model: configuration.model,
    ledger,
    calibration,
    ask,
    ...port,
    ...decisions,
  });
}
