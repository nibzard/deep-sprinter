import type { z } from 'zod';
import type { SourceSnapshot } from '../research/evidence/index';
import { safeParseContract } from '../service/validation/errors';
import { CONTRACT_LIMITS } from '../service/validation/limits';
import { ISODateTimeSchema, text } from '../service/validation/primitives';
import { SourceSnapshotSchema } from '../service/validation/schemas';
import { ProviderError, type ProviderCallSite } from './errors';
import type {
  BranchInput,
  ClassificationInput,
  ExtractionInput,
  ExtractionPassage,
  GenerationMessage,
  JudgmentInput,
  PlanOptions,
  PlanResult,
  ScoreInput,
} from './index';
import { isSourceUrl } from './sources';

/** Upper bounds of a request to an adapter. A request above a bound is an `invalid_input` error. */
export const PROVIDER_LIMITS = {
  /** A plan gives the whole question as its first query, so this is the limit of the characters of a question. */
  queryChars: CONTRACT_LIMITS.topicChars,
  maxResults: 50,
  urlsPerExtract: 50,
  /** The text of one document of a fixture set or of a local corpus. */
  documentChars: 200_000,
  objectiveChars: 4_000,
  contextSummaryChars: 200_000,
  sourcesPerExtraction: 50,
  /** Claims in the answer of one extraction. */
  claimsPerExtraction: 100,
  classificationTextChars: 50_000,
  labelsPerClassification: 50,
  claimChars: 2_000,
  passageChars: 50_000,
  /** Sources in one request of relevance judgments. */
  sourcesPerJudgment: 50,
  /** Pairs in one request: a claim and a passage, or a statement and a passage. */
  pairsPerJudgment: 50,
  /** The text of one message of a request for text, for example the context of a report writer. */
  textMessageChars: 400_000,
  messagesPerTextRequest: 8,
} as const;

interface TextField {
  readonly maxChars: number;
  readonly schema: z.ZodString;
}

function field(maxChars: number): TextField {
  return { maxChars, schema: text(maxChars) };
}

const QUERY = field(PROVIDER_LIMITS.queryChars);
const TOPIC = field(CONTRACT_LIMITS.topicChars);
const LABEL = field(CONTRACT_LIMITS.labelChars);
const URL_TEXT = field(CONTRACT_LIMITS.urlChars);
const OBJECTIVE = field(PROVIDER_LIMITS.objectiveChars);
const CONTEXT_SUMMARY = field(PROVIDER_LIMITS.contextSummaryChars);
const CLASSIFICATION_TEXT = field(PROVIDER_LIMITS.classificationTextChars);
const CLAIM = field(PROVIDER_LIMITS.claimChars);
const PASSAGE = field(PROVIDER_LIMITS.passageChars);
const TEXT_MESSAGE = field(PROVIDER_LIMITS.textMessageChars);
// The title, the link and the text of one result that a call of `plan` reads.
const PLAN_RESULT_TEXT = field(CONTRACT_LIMITS.topicChars);
const IDENTIFIER = field(CONTRACT_LIMITS.idChars);

function invalidInput(site: ProviderCallSite, detail: string, message: string): ProviderError {
  return new ProviderError('invalid_input', { ...site, detail, message });
}

function requireText(site: ProviderCallSite, detail: string, value: unknown, limit: TextField): string {
  const result = safeParseContract(limit.schema, value);
  if (result.success) return result.data;
  throw invalidInput(
    site,
    detail,
    `${detail} must be text with at least one visible character and at most ${limit.maxChars} characters.`,
  );
}

function requireObject(site: ProviderCallSite, detail: string, value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidInput(site, detail, `${detail} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireList(site: ProviderCallSite, detail: string, value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw invalidInput(site, detail, `${detail} must be a list with ${min} to ${max} items.`);
  }
  return value;
}

function requireMaxResults(site: ProviderCallSite, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > PROVIDER_LIMITS.maxResults) {
    throw invalidInput(
      site,
      'request.maxResults',
      `request.maxResults must be an integer from 1 to ${PROVIDER_LIMITS.maxResults}, not ${String(value)}.`,
    );
  }
  return value;
}

/** A count from 1 to `max` that the caller states, or `undefined` when the caller states none. */
function requireCount(site: ProviderCallSite, detail: string, value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? 'an integer of 1 or more' : `an integer from 1 to ${max}`;
    throw invalidInput(site, detail, `${detail} must be ${range}, not ${String(value)}.`);
  }
  return value;
}

function requireMode(site: ProviderCallSite, value: unknown): 'fast' | 'deep' | undefined {
  if (value === undefined || value === 'fast' || value === 'deep') return value;
  throw invalidInput(site, 'request.mode', `request.mode must be "fast" or "deep", not ${String(value)}.`);
}

/** Checks the question of `plan`: text with at most the characters of a topic of a run. */
export function parseQuestion(question: unknown, site: ProviderCallSite): string {
  return requireText(site, 'question', question, TOPIC);
}

export interface ParsedSearchRequest {
  readonly query: string;
  /** The maximum that the request states. `undefined` when the request states none. */
  readonly maxResults: number | undefined;
  /** The mode that the request states. `undefined` when the request states none. */
  readonly mode: 'fast' | 'deep' | undefined;
}

/** Checks a `SearchRequest`. Each problem is an `invalid_input` error that names the member. */
export function parseSearchRequest(request: unknown, site: ProviderCallSite): ParsedSearchRequest {
  const record = requireObject(site, 'request', request);
  const query = requireText(site, 'request.query', record.query, QUERY);
  const maxResults = requireMaxResults(site, record.maxResults);
  const mode = requireMode(site, record.mode);
  return Object.freeze({ query, maxResults, mode });
}

/**
 * Checks an `ExtractRequest`. Each link must be an absolute http or https link without credentials: the adapter
 * gives no request to a link of another kind.
 */
export function parseExtractRequest(request: unknown, site: ProviderCallSite): readonly string[] {
  const record = requireObject(site, 'request', request);
  const list = requireList(site, 'request.urls', record.urls, 1, PROVIDER_LIMITS.urlsPerExtract);
  return Object.freeze(
    list.map((value, index) => {
      const url = requireText(site, `request.urls[${index}]`, value, URL_TEXT);
      if (!isSourceUrl(url)) {
        throw invalidInput(
          site,
          `request.urls[${index}]`,
          `request.urls[${index}] must be an absolute http or https link without a user name or password, not "${url}".`,
        );
      }
      return url;
    }),
  );
}

/**
 * An `ExtractionInput` after its check. The list of passages is there also when the input stated none: it is empty
 * then, so that an adapter needs no check for the member.
 */
export type ParsedExtractionInput = ExtractionInput & { readonly passages: readonly ExtractionPassage[] };

/**
 * Checks an `ExtractionInput`. Each source must pass `SourceSnapshotSchema`. Each passage must name a source of
 * `sources`, and its text must have at most `PROVIDER_LIMITS.passageChars` characters.
 */
export function parseExtractionInput(input: unknown, site: ProviderCallSite): ParsedExtractionInput {
  const record = requireObject(site, 'input', input);
  const question = requireText(site, 'input.question', record.question, TOPIC);
  const objective = requireText(site, 'input.objective', record.objective, OBJECTIVE);
  const list = requireList(site, 'input.sources', record.sources, 0, PROVIDER_LIMITS.sourcesPerExtraction);
  const sources = list.map((value, index): SourceSnapshot => {
    const result = safeParseContract(SourceSnapshotSchema, value);
    if (!result.success) {
      throw invalidInput(
        site,
        `input.sources[${index}]`,
        `input.sources[${index}] must be a source snapshot that passes SourceSnapshotSchema: ${result.error.message}`,
      );
    }
    return result.data;
  });
  if (new Set(sources.map((source) => source.id)).size !== sources.length) {
    throw invalidInput(site, 'input.sources', 'input.sources must have one snapshot for each source identifier.');
  }
  // The member is optional in the input.
  const stated = record.passages;
  if (stated !== undefined && !Array.isArray(stated)) {
    throw invalidInput(site, 'input.passages', 'input.passages must be a list of passages.');
  }
  const passages: ExtractionPassage[] = ((stated ?? []) as unknown[]).map((value, index): ExtractionPassage => {
    const detail = `input.passages[${index}]`;
    const passage = requireObject(site, detail, value);
    return {
      sourceId: requireText(site, `${detail}.sourceId`, passage.sourceId, IDENTIFIER),
      text: requireText(site, `${detail}.text`, passage.text, PASSAGE),
    };
  });
  const known = new Set(sources.map((source) => source.id));
  for (const [index, passage] of passages.entries()) {
    if (!known.has(passage.sourceId)) {
      throw invalidInput(
        site,
        `input.passages[${index}].sourceId`,
        `input.passages[${index}].sourceId must be the identifier of a source of input.sources.`,
      );
    }
  }
  const requiredQuestions = record.requiredQuestions === undefined ? undefined
    : requireList(site, 'input.requiredQuestions', record.requiredQuestions, 0, 64).map((value, index) => {
        const path = `input.requiredQuestions[${index}]`;
        const item = requireObject(site, path, value);
        return { id: requireText(site, `${path}.id`, item.id, IDENTIFIER), text: requireText(site, `${path}.text`, item.text, TOPIC) };
      });
  // The member is optional in the input. The port bounds it, so that the task of the prompt states a count that a model can write.
  const maxClaims = requireCount(site, 'input.maxClaims', record.maxClaims, PROVIDER_LIMITS.claimsPerExtraction);
  let timeWindow: ExtractionInput['timeWindow'];
  if (record.timeWindow !== undefined) {
    const value = requireObject(site, 'input.timeWindow', record.timeWindow);
    const start = ISODateTimeSchema.safeParse(value.start);
    const end = ISODateTimeSchema.safeParse(value.end);
    if (!start.success || !end.success || Date.parse(start.data) >= Date.parse(end.data)) {
      throw invalidInput(site, 'input.timeWindow', 'The evidence window requires an ISO start before its ISO end.');
    }
    timeWindow = { start: start.data, end: end.data };
  }
  return Object.freeze({
    question, objective, sources, passages,
    ...(requiredQuestions === undefined ? {} : { requiredQuestions }),
    ...(timeWindow === undefined ? {} : { timeWindow }),
    ...(maxClaims === undefined ? {} : { maxClaims }),
  });
}

/** The most branches that a call of `plan` can state. */
export const MOST_PLAN_BRANCHES = 50;
/** The most results that a call of `plan` reads in one request. */
export const MOST_PLAN_RESULTS = 50;

/**
 * Checks the options of a call of `plan`. `maxBranches` is an integer from 1 to `MOST_PLAN_BRANCHES`, and `results`
 * is a list of at most `MOST_PLAN_RESULTS` results. A result has a `title`, a `url` and a `snippet`, and each is text
 * with at most the characters of a topic of a run.
 */
export function parsePlanOptions(options: unknown, site: ProviderCallSite): PlanOptions {
  if (options === undefined) return {};
  const record = requireObject(site, 'options', options);
  const maxBranches = requireCount(site, 'options.maxBranches', record.maxBranches, MOST_PLAN_BRANCHES);
  const list = record.results === undefined ? [] : requireList(site, 'options.results', record.results, 0, MOST_PLAN_RESULTS);
  const results = list.map((value, index): PlanResult => {
    const detail = `options.results[${index}]`;
    const result = requireObject(site, detail, value);
    return {
      title: requireText(site, `${detail}.title`, result.title, PLAN_RESULT_TEXT),
      url: requireText(site, `${detail}.url`, result.url, PLAN_RESULT_TEXT),
      snippet: requireText(site, `${detail}.snippet`, result.snippet, PLAN_RESULT_TEXT),
    };
  });
  return Object.freeze({
    ...(maxBranches === undefined ? {} : { maxBranches }),
    ...(results.length === 0 ? {} : { results: Object.freeze(results) }),
  });
}

export function parseBranchInput(input: unknown, site: ProviderCallSite): BranchInput {
  const record = requireObject(site, 'input', input);
  return Object.freeze({
    objective: requireText(site, 'input.objective', record.objective, OBJECTIVE),
    contextSummary: requireText(site, 'input.contextSummary', record.contextSummary, CONTEXT_SUMMARY),
  });
}

export function parseClassificationInput(input: unknown, site: ProviderCallSite): ClassificationInput {
  const record = requireObject(site, 'input', input);
  const labels = requireList(site, 'input.labels', record.labels, 1, PROVIDER_LIMITS.labelsPerClassification).map(
    (value, index) => requireText(site, `input.labels[${index}]`, value, LABEL),
  );
  return Object.freeze({
    text: requireText(site, 'input.text', record.text, CLASSIFICATION_TEXT),
    labels,
  });
}

export function parseJudgmentInput(input: unknown, site: ProviderCallSite): JudgmentInput {
  const record = requireObject(site, 'input', input);
  return Object.freeze({
    claim: requireText(site, 'input.claim', record.claim, CLAIM),
    passage: requireText(site, 'input.passage', record.passage, PASSAGE),
  });
}

export function parseScoreInput(input: unknown, site: ProviderCallSite): ScoreInput {
  const record = requireObject(site, 'input', input);
  return Object.freeze({
    prompt: requireText(site, 'input.prompt', record.prompt, TOPIC),
    candidate: requireText(site, 'input.candidate', record.candidate, PASSAGE),
  });
}

/** A `TextRequest` after its check. Its messages are in the form in which the adapter sends them. */
export interface ParsedTextRequest {
  readonly mode: 'fast' | 'deep';
  readonly messages: readonly GenerationMessage[];
  /** The limit of the completion tokens that the request states. Absent when the request states none. */
  readonly maxCompletionTokens?: number;
}

/**
 * Checks a `TextRequest`. The task is `report` and the mode is `fast` or `deep`. The request has 1 to
 * `PROVIDER_LIMITS.messagesPerTextRequest` messages, and the content of each is text with at most
 * `PROVIDER_LIMITS.textMessageChars` characters. `maxCompletionTokens` is optional, and it is an integer of 1 or more.
 * Each problem is an `invalid_input` error that names the member.
 */
export function parseTextRequest(request: unknown, site: ProviderCallSite): ParsedTextRequest {
  const record = requireObject(site, 'request', request);
  if (record.task !== 'report') {
    throw invalidInput(site, 'request.task', `request.task must be "report", not ${String(record.task)}.`);
  }
  const mode = requireMode(site, record.mode);
  if (mode === undefined) {
    throw invalidInput(site, 'request.mode', `request.mode must be "fast" or "deep", not ${String(record.mode)}.`);
  }
  const list = requireList(site, 'request.messages', record.messages, 1, PROVIDER_LIMITS.messagesPerTextRequest);
  const messages = list.map((value, index): GenerationMessage => {
    const detail = `request.messages[${index}]`;
    const message = requireObject(site, detail, value);
    const role = message.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      throw invalidInput(site, `${detail}.role`, `${detail}.role must be "system", "user" or "assistant", not ${String(role)}.`);
    }
    return { role, content: requireText(site, `${detail}.content`, message.content, TEXT_MESSAGE) };
  });
  const maxCompletionTokens = requireCount(site, 'request.maxCompletionTokens', record.maxCompletionTokens);
  return Object.freeze({ mode, messages: Object.freeze(messages), ...(maxCompletionTokens === undefined ? {} : { maxCompletionTokens }) });
}
