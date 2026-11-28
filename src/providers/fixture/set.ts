import { safeParseContract } from '../../service/validation/errors';
import type { ResearchPlan } from '../../research/runs/index';
import type { BranchResult, Decision } from '../index';
import { ProviderError, type ProviderCallSite } from '../errors';
import { canonicalizeUrl } from '../sources';
import { containsText, matchKey } from '../text';
import { FixtureSetSchema, type FixtureCaseKind, type FixtureSetData } from './schema';

const LOAD_SITE: ProviderCallSite = Object.freeze({ provider: 'fixture', operation: 'load' });

// A match key has no control character, so this separator cannot occur in a stored key.
const KEY_SEPARATOR = '\u0000';

export interface FixtureDocumentEntry {
  readonly id: string;
  readonly url: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly publishedAt?: string;
  readonly independenceGroup?: string;
  readonly snippet: string;
  readonly content: string;
  /** The keywords of the document as match keys. */
  readonly keywords: ReadonlySet<string>;
}

export interface FixtureClaim {
  readonly text: string;
  readonly quote: string;
  readonly document: FixtureDocumentEntry;
}

/** One question of the fixture set with each stored answer for it. */
export interface FixtureCaseEntry {
  readonly id: string;
  readonly kind: FixtureCaseKind;
  readonly question: string;
  readonly stall: boolean;
  /** The plan is frozen. `plan` returns the same object for each call. */
  readonly plan: ResearchPlan;
  /** The answer of `analyze` for each branch id of the plan. */
  readonly analyses: ReadonlyMap<string, BranchResult>;
  readonly claims: readonly FixtureClaim[];
}

export interface FixtureSet {
  readonly name: string;
  readonly documents: readonly FixtureDocumentEntry[];
  readonly cases: readonly FixtureCaseEntry[];
  readonly documentsByCanonicalUrl: ReadonlyMap<string, FixtureDocumentEntry>;
  readonly casesByQuestion: ReadonlyMap<string, FixtureCaseEntry>;
  readonly analysesByObjective: ReadonlyMap<string, BranchResult>;
  /** Key: the text and the labels. */
  readonly classifications: ReadonlyMap<string, Decision>;
  /** Key: the claim and the passage. */
  readonly judgments: ReadonlyMap<string, Decision>;
  /** Key: the prompt and the candidate. */
  readonly scores: ReadonlyMap<string, Decision>;
}

/** A set that does not load sends no request, so the error is not `sent`. */
function loadError(detail: string, message: string): ProviderError {
  return new ProviderError('invalid_response', { ...LOAD_SITE, detail, message, sent: false });
}

/** Freezes a value and each object in it. The type stays the one of the argument, so that the value agrees with a port type. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** A copy of data that has only objects, arrays and primitives. It keeps the data of the caller apart from the set. */
function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clonePlain) as T;
  if (typeof value !== 'object' || value === null) return value;
  const copy: Record<string, unknown> = {};
  for (const [member, child] of Object.entries(value)) copy[member] = clonePlain(child);
  return copy as T;
}

function storedKey(...parts: string[]): string {
  return parts.map(matchKey).join(KEY_SEPARATOR);
}

function loadDocuments(data: FixtureSetData): FixtureDocumentEntry[] {
  const entries: FixtureDocumentEntry[] = [];
  data.documents.forEach((document, index) => {
    const id = entries.find((entry) => entry.id === document.id);
    if (id !== undefined) throw loadError(`documents[${index}].id`, `Two documents have the id "${document.id}".`);
    const canonicalUrl = canonicalizeUrl(document.url);
    const sameLink = entries.find((entry) => entry.canonicalUrl === canonicalUrl);
    if (sameLink !== undefined) {
      throw loadError(
        `documents[${index}].url`,
        `The documents "${sameLink.id}" and "${document.id}" have the same canonical link: ${canonicalUrl}.`,
      );
    }
    entries.push(
      deepFreeze({
        id: document.id,
        url: document.url,
        canonicalUrl,
        title: document.title,
        ...(document.publishedAt === undefined ? {} : { publishedAt: document.publishedAt }),
        ...(document.independenceGroup === undefined
          ? {}
          : { independenceGroup: document.independenceGroup }),
        snippet: document.snippet,
        content: document.content,
        keywords: new Set(document.keywords.map(matchKey)),
      }),
    );
  });
  return entries;
}

function loadCases(data: FixtureSetData, documentsById: ReadonlyMap<string, FixtureDocumentEntry>): FixtureCaseEntry[] {
  const entries: FixtureCaseEntry[] = [];
  data.cases.forEach((fixture, index) => {
    const at = `cases[${index}]`;
    const sameId = entries.find((entry) => entry.id === fixture.id);
    if (sameId !== undefined) throw loadError(`${at}.id`, `Two cases have the id "${fixture.id}".`);
    const questionKey = matchKey(fixture.question);
    const sameQuestion = entries.find((entry) => matchKey(entry.question) === questionKey);
    if (sameQuestion !== undefined) {
      throw loadError(`${at}.question`, `The cases "${sameQuestion.id}" and "${fixture.id}" have the same question.`);
    }
    if (matchKey(fixture.plan.question) !== questionKey) {
      throw loadError(`${at}.plan.question`, `The plan of the case "${fixture.id}" answers another question than the case.`);
    }

    const questionIds = new Set<string>();
    fixture.plan.requiredQuestions.forEach((required, position) => {
      if (questionIds.has(required.id)) {
        throw loadError(`${at}.plan.requiredQuestions[${position}].id`, `Two required questions have the id "${required.id}".`);
      }
      questionIds.add(required.id);
    });
    const branchIds = new Set<string>();
    fixture.plan.branches.forEach((branch, position) => {
      if (branchIds.has(branch.id)) {
        throw loadError(`${at}.plan.branches[${position}].id`, `Two branches have the id "${branch.id}".`);
      }
      branchIds.add(branch.id);
      for (const id of branch.requiredQuestionIds) {
        if (!questionIds.has(id)) {
          throw loadError(`${at}.plan.branches[${position}].requiredQuestionIds`, `The branch "${branch.id}" requires the unknown question "${id}".`);
        }
      }
    });

    const analyses = new Map<string, BranchResult>();
    fixture.analyses.forEach((analysis, position) => {
      if (!branchIds.has(analysis.branchId)) {
        throw loadError(`${at}.analyses[${position}].branchId`, `No branch of the case "${fixture.id}" has the id "${analysis.branchId}".`);
      }
      if (analyses.has(analysis.branchId)) {
        throw loadError(`${at}.analyses[${position}].branchId`, `Two analyses are stored for the branch "${analysis.branchId}".`);
      }
      analyses.set(
        analysis.branchId,
        deepFreeze({ followUpQueries: [...analysis.followUpQueries], notes: analysis.notes }),
      );
    });

    const claims = fixture.claims.map((claim, position) => {
      const document = documentsById.get(claim.document);
      if (document === undefined) {
        throw loadError(`${at}.claims[${position}].document`, `No document has the id "${claim.document}".`);
      }
      if (!containsText(document.content, claim.quote)) {
        throw loadError(
          `${at}.claims[${position}].quote`,
          `The quote does not occur in the content of the document "${claim.document}": "${claim.quote}".`,
        );
      }
      return deepFreeze({ text: claim.text, quote: claim.quote, document });
    });

    entries.push(
      deepFreeze({
        id: fixture.id,
        kind: fixture.kind,
        question: fixture.question,
        stall: fixture.stall === true,
        plan: deepFreeze(clonePlain(fixture.plan)) as ResearchPlan,
        analyses,
        claims,
      }),
    );
  });
  return entries;
}

function loadDecisions(data: FixtureSetData): Pick<FixtureSet, 'classifications' | 'judgments' | 'scores'> {
  const classifications = new Map<string, Decision>();
  const judgments = new Map<string, Decision>();
  const scores = new Map<string, Decision>();
  data.cases.forEach((fixture, index) => {
    const at = `cases[${index}]`;
    fixture.classifications.forEach((entry, position) => {
      if (!entry.labels.some((label) => matchKey(label) === matchKey(entry.decision.label))) {
        throw loadError(
          `${at}.classifications[${position}].decision.label`,
          `The stored label "${entry.decision.label}" is not one of the labels of the request.`,
        );
      }
      classifications.set(storedKey(entry.text, ...entry.labels), deepFreeze({ ...entry.decision }));
    });
    fixture.judgments.forEach((entry) => {
      judgments.set(storedKey(entry.claim, entry.passage), deepFreeze({ ...entry.decision }));
    });
    fixture.scores.forEach((entry) => {
      scores.set(storedKey(entry.prompt, entry.candidate), deepFreeze({ ...entry.decision }));
    });
  });
  return { classifications, judgments, scores };
}

/**
 * Checks a fixture set and makes the indexes that the adapters read. Each problem is an `invalid_response` error
 * that names the member. The set that this function returns is frozen.
 */
export function loadFixtureSet(input: unknown): FixtureSet {
  const parsed = safeParseContract(FixtureSetSchema, input);
  if (!parsed.success) {
    throw loadError(parsed.error.issues[0]?.path || '', `The fixture set is not valid. ${parsed.error.message}`);
  }
  const data = parsed.data;
  const documents = loadDocuments(data);
  const documentsById = new Map(documents.map((document) => [document.id, document] as const));
  const cases = loadCases(data, documentsById);

  const analysesByObjective = new Map<string, BranchResult>();
  for (const entry of cases) {
    for (const [branchId, analysis] of entry.analyses) {
      const branch = entry.plan.branches.find((candidate) => candidate.id === branchId);
      if (branch === undefined) continue;
      const key = matchKey(branch.objective);
      if (analysesByObjective.has(key)) {
        throw loadError('cases', `Two branches of the fixture set have the objective "${branch.objective}".`);
      }
      analysesByObjective.set(key, analysis);
    }
  }

  return Object.freeze({
    name: data.name,
    documents,
    cases,
    documentsByCanonicalUrl: new Map(documents.map((document) => [document.canonicalUrl, document] as const)),
    casesByQuestion: new Map(cases.map((entry) => [matchKey(entry.question), entry] as const)),
    analysesByObjective,
    ...loadDecisions(data),
  });
}
