import type { z } from 'zod';
import { excerptOccurs } from '../../research/evidence/index';
import type { ResearchPlan } from '../../research/runs/index';
import { timeInResearchWindow } from '../../research/runs/time-window';
import { safeParseContract, type ContractValidationError } from '../../service/validation/errors';
import type { ProviderCallSite } from '../errors';
import type { BranchResult, ExtractionInput, ExtractionPassage, ExtractionResult } from '../index';
import { parseSearchRequest, PROVIDER_LIMITS } from '../requests';
import {
  AnalysisAnswerSchema,
  ExtractionAnswerShape,
  PlanAnswerSchema,
  type ExtractionClaim,
  type PlanAnswer,
} from './schemas';
import type { Accepted, AnswerDefect } from './index';

/** The most defects that one repair states. A longer list costs more tokens than it helps. */
const MOST_STATED = 4;

function defectOf(detail: string, message: string, repair: string): AnswerDefect {
  return Object.freeze({ detail, message, repair });
}

/** The defects of one answer as one defect: the first member that is wrong, and each change that the model must make. */
function stated(defects: readonly AnswerDefect[]): AnswerDefect {
  return defectOf(
    defects[0]?.detail ?? 'answer',
    defects.map((defect) => defect.message).join(' '),
    defects.map((defect) => defect.repair).join(' '),
  );
}

/** The defect of an answer that has another form than the one that was asked for. */
function formDefect(error: ContractValidationError): AnswerDefect {
  const first = error.issues[0];
  const member = first === undefined || first.path === '' ? 'answer' : `answer.${first.path}`;
  const problem = first === undefined ? 'The answer is not an object.' : `${member}: ${first.message}`;
  return defectOf(
    member,
    `The answer of the model does not have the form that was asked for. ${problem}`,
    `Keep the form that was asked for and return JSON only. ${problem}`,
  );
}

/** Why a query is not a valid search request, by the rule of `parseSearchRequest`. `undefined` for a valid query. */
function searchQueryProblem(query: string, site: ProviderCallSite): string | undefined {
  try {
    parseSearchRequest({ query }, site);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The defect of a query of a plan or of an analysis that is not a valid search request. */
function queryDefect(member: string, branch: number | undefined, problem: string): AnswerDefect {
  return defectOf(
    `answer.${member}`,
    `answer.${member} is not a valid search request. ${problem}`,
    `In ${branch === undefined ? 'the answer' : `branch ${branch}`}, make ${member} a web search query of at most ` +
      `${PROVIDER_LIMITS.queryChars} characters.`,
  );
}

function planOf(question: string, answer: PlanAnswer): ResearchPlan {
  return {
    question,
    // A question that needs no assumptions has no member, also when the model stated an empty list.
    ...(answer.assumptions === undefined || answer.assumptions.length === 0 ? {} : { assumptions: answer.assumptions }),
    requiredQuestions: answer.requiredQuestions.map((item, index) => ({
      id: `rq-${index + 1}`,
      text: item.text,
      importance: item.importance,
    })),
    branches: answer.branches.map((branch, index) => ({
      id: `branch-${index + 1}`,
      objective: branch.objective,
      // A number that the model stated twice names one required question.
      requiredQuestionIds: [...new Set(branch.requiredQuestions)].map((number) => `rq-${number + 1}`),
      queries: [...branch.queries],
      ...(branch.hypothesis === undefined ? {} : { hypothesis: branch.hypothesis }),
    })),
  };
}

/**
 * Checks the answer of `plan` and gives the plan. A query must be a valid search request. A branch must serve at
 * least one required question, by a number that the answer has. Two assumptions must not have one identifier: the
 * evidence ledger refuses the whole plan for that. The adapter gives the identifiers of the required questions and of
 * the branches, and not the model.
 */
export function acceptPlan(answer: unknown, question: string, site: ProviderCallSite): Accepted<ResearchPlan> {
  const parsed = safeParseContract(PlanAnswerSchema, answer);
  if (!parsed.success) return { ok: false, defect: formDefect(parsed.error) };
  const { assumptions, requiredQuestions, branches } = parsed.data;
  const defects: AnswerDefect[] = [];
  const fail = (defect: AnswerDefect): void => {
    if (defects.length < MOST_STATED) defects.push(defect);
  };
  const statedIds = new Set<string>();
  for (const [index, { id }] of (assumptions ?? []).entries()) {
    if (statedIds.has(id)) {
      fail(
        defectOf(
          `answer.assumptions[${index}].id`,
          `"assumptions[${index}].id" has the identifier of another assumption.`,
          'Give each assumption in "assumptions" its own "id".',
        ),
      );
    }
    statedIds.add(id);
  }
  if (requiredQuestions.length === 0) {
    fail(
      defectOf(
        'answer.requiredQuestions',
        '"requiredQuestions" has no question.',
        'Give at least one required question.',
      ),
    );
  }
  if (branches.length === 0) {
    fail(defectOf('answer.branches', '"branches" has no branch.', 'Give at least one branch.'));
  }
  for (const [index, branch] of branches.entries()) {
    const member = `branches[${index}]`;
    if (branch.queries.length === 0) {
      fail(
        defectOf(
          `answer.${member}.queries`,
          `"${member}.queries" has no query.`,
          `Give at least one query in branch ${index}.`,
        ),
      );
    }
    for (const [number, query] of branch.queries.entries()) {
      const problem = searchQueryProblem(query, site);
      if (problem !== undefined) fail(queryDefect(`${member}.queries[${number}]`, index, problem));
    }
    if (branch.requiredQuestions.length === 0) {
      fail(
        defectOf(
          `answer.${member}.requiredQuestions`,
          `"${member}.requiredQuestions" names no required question.`,
          `Make branch ${index} serve at least one required question.`,
        ),
      );
    }
    // The numbers of the required questions start at 0, so the last one is one below their count.
    const last = requiredQuestions.length - 1;
    for (const [number, required] of branch.requiredQuestions.entries()) {
      if (required < requiredQuestions.length) continue;
      fail(
        defectOf(
          `answer.${member}.requiredQuestions[${number}]`,
          `"${member}.requiredQuestions[${number}]" is ${required}, and the answer has ` +
            `${requiredQuestions.length} required questions${last < 0 ? '.' : `, with the numbers 0 to ${last}.`}`,
          `In branch ${index}, name the required questions by their numbers, from 0 to ${Math.max(0, last)}.`,
        ),
      );
    }
  }
  return defects.length === 0
    ? { ok: true, value: planOf(question, parsed.data) }
    : { ok: false, defect: stated(defects) };
}

/** The defects of the queries of an analysis that are not a valid search request. */
function queryDefectsOf(queries: readonly string[], site: ProviderCallSite): AnswerDefect[] {
  const defects: AnswerDefect[] = [];
  for (const [index, query] of queries.entries()) {
    const problem = searchQueryProblem(query, site);
    if (problem !== undefined && defects.length < MOST_STATED) {
      defects.push(queryDefect(`followUpQueries[${index}]`, undefined, problem));
    }
  }
  return defects;
}

/**
 * Checks the answer of `extract` and gives the claims that the adapter can accept. A claim keeps the source of its
 * number. The adapter leaves out a claim above a bound of the evidence ledger. It also leaves out a claim whose quote
 * does not occur in the text of a passage of its source, by the rule of the ledger (spec.md §4.5). The other claims
 * stay. For a source without a passage in the input, the adapter makes no check of the quote: the ledger makes it.
 */
export function acceptExtraction(
  answer: unknown,
  input: {
    readonly sources: readonly { readonly id: string }[];
    readonly passages: readonly ExtractionPassage[];
    readonly requiredQuestions?: ExtractionInput['requiredQuestions'];
    readonly timeWindow?: ExtractionInput['timeWindow'];
  },
  claimSchema: z.ZodType<ExtractionClaim>,
): Accepted<ExtractionResult> {
  const shape = safeParseContract(ExtractionAnswerShape, answer);
  if (!shape.success) return { ok: false, defect: formDefect(shape.error) };
  const textsOf = new Map<string, string[]>();
  for (const passage of input.passages) {
    textsOf.set(passage.sourceId, [...(textsOf.get(passage.sourceId) ?? []), passage.text]);
  }
  const claims: ExtractionResult['claims'] = [];
  for (const item of shape.data.claims) {
    // Validate the evidence independently so a bad coverage index does not discard an otherwise useful claim.
    const { coveredQuestions, eventTime, ...evidence } = item;
    const claim = safeParseContract(claimSchema, evidence);
    // The claim is above a bound of the ledger, or its number names no source.
    if (!claim.success) continue;
    const sourceId = input.sources[claim.data.source]?.id;
    if (sourceId === undefined) continue;
    const texts = textsOf.get(sourceId);
    if (texts !== undefined && !texts.some((text) => excerptOccurs(claim.data.quote, text))) continue;
    if (input.timeWindow !== undefined && (typeof eventTime !== 'string' || !timeInResearchWindow(eventTime, input.timeWindow))) continue;
    const requiredQuestionIds = input.requiredQuestions === undefined ? undefined : [...new Set(
      (coveredQuestions ?? []).flatMap((index) => input.requiredQuestions?.[index]?.id ?? []),
    )];
    claims.push({
      text: claim.data.text,
      quote: claim.data.quote,
      sourceId,
      ...(requiredQuestionIds === undefined ? {} : { requiredQuestionIds }),
      ...(input.timeWindow === undefined || typeof eventTime !== 'string' ? {} : { eventTime }),
    });
  }
  return { ok: true, value: { claims } };
}

/** Checks the answer of `analyze`. Each follow-up query must be a valid search request. */
export function acceptAnalysis(answer: unknown, site: ProviderCallSite): Accepted<BranchResult> {
  const parsed = safeParseContract(AnalysisAnswerSchema, answer);
  if (!parsed.success) return { ok: false, defect: formDefect(parsed.error) };
  const defects = queryDefectsOf(parsed.data.followUpQueries, site);
  return defects.length === 0
    ? { ok: true, value: { followUpQueries: [...parsed.data.followUpQueries], notes: parsed.data.notes } }
    : { ok: false, defect: stated(defects) };
}
