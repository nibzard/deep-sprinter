import type { QueryPurpose, ResearchPlan } from './types';

/**
 * The largest number of code points of a query that the coordinator dispatches. The live API of Parallel uses the
 * first 200 code points of a query and cuts the rest (T021, 2026-11-29). The coordinator makes the queries, so it
 * states each one in the form that each provider reads as it is.
 */
export const SEARCH_QUERY_CHARS = 200;

/** The query with at most `maxChars` code points. A query that is cut ends after a whole word and a whole character. */
export function fitQuery(query: string, maxChars: number = SEARCH_QUERY_CHARS): string {
  const points = [...query];
  if (points.length <= maxChars) return query;
  let head = points.slice(0, maxChars).join('');
  // The cut ends after a whole word when that word is not most of the query.
  const lastWord = head.search(/\S+\s*$/);
  if (lastWord >= maxChars / 2) head = head.slice(0, lastWord);
  return head.trimEnd();
}

// A query on a subject that few pages cover states a year, a version or a quoted phrase.
const SPECIFIC = /\b(19|20)\d{2}\b|\bv?\d+\.\d+\b|"[^"]+"|“[^”]+”/;
// A query that needs an understanding of its meaning has the form of a question.
const QUESTION = /\?\s*$|^(what|which|when|where|who|why|how)\b/i;

/**
 * The purpose of one query of a plan that states no purpose (spec.md §4.4). The rule follows the definitions of the
 * purposes, and it keeps most queries `broad`:
 * 1. `niche`: the query states a year, a version or a quoted phrase.
 * 2. `independent`: the branch states a hypothesis, so its queries look for sources that do not depend on the others.
 * 3. `semantic`: the query has the form of a question.
 * 4. `broad`: each other query.
 */
export function queryPurposeOf(query: string, branch: { readonly hypothesis?: string }): QueryPurpose {
  if (SPECIFIC.test(query)) return 'niche';
  if (branch.hypothesis !== undefined) return 'independent';
  if (QUESTION.test(query)) return 'semantic';
  return 'broad';
}

/** The purpose of each query of a branch: the purpose that the branch states, or the purpose by the rule. */
export function queryPurposesOf(branch: Pick<ResearchPlan['branches'][number], 'queries' | 'queryPurposes' | 'hypothesis'>): QueryPurpose[] {
  if (branch.queryPurposes !== undefined && branch.queryPurposes.length === branch.queries.length) return [...branch.queryPurposes];
  return branch.queries.map((query) => queryPurposeOf(query, branch));
}

/**
 * Why a plan cannot guide a research, or `null` when it can. The research model bounds no count (T018), so the
 * coordinator checks the plan: it has at least one required question and at least one branch, and a branch has at
 * least one query. The location names the member of the plan and no text of the model.
 */
export function planDefect(plan: ResearchPlan): string | null {
  if (plan.requiredQuestions.length === 0) return 'requiredQuestions';
  if (plan.branches.length === 0) return 'branches';
  const empty = plan.branches.findIndex((branch) => branch.queries.length === 0);
  return empty === -1 ? null : `branches[${empty}].queries`;
}

/**
 * What the prompt of the plan asks for (T018). The research model bounds no count, and the answer can state more, so
 * the coordinator caps the plan at these counts before the ledger keeps it. The limits of the run (spec.md §4.6) cut
 * the plan again at its dispatch.
 *
 * The prompt names no count for the assumptions. Each assumption takes the place of one card of the claims, so the
 * coordinator bounds it: three is the most that the hosted model stated in the 8 live calls of T018.
 */
export const PLAN_CAPS = Object.freeze({ requiredQuestions: 6, branches: 5, queriesPerBranch: 4, followUpQueries: 5, assumptions: 3 });

// The character that no store of JSON keeps, and that a search request refuses.
const NUL = String.fromCharCode(0);

/** `true` when a query can go to a search request and to the store: it is not blank, and it has no U+0000 or lone surrogate. */
export function isSearchableText(query: string): boolean {
  return query.trim() !== '' && !query.includes(NUL) && query.isWellFormed();
}

/**
 * The plan with at most the counts of `PLAN_CAPS`. The branches, the questions and the assumptions keep their order,
 * so the first angles of the model stay. An assumption whose identifier or text cannot go to the store stays out
 * before the count is cut.
 */
export function cappedPlan(plan: ResearchPlan, branchCap: number = PLAN_CAPS.branches): ResearchPlan {
  return {
    ...plan,
    ...(plan.assumptions === undefined
      ? {}
      : { assumptions: plan.assumptions.filter((assumption) => isSearchableText(assumption.id) && isSearchableText(assumption.text)).slice(0, PLAN_CAPS.assumptions) }),
    requiredQuestions: plan.requiredQuestions.slice(0, PLAN_CAPS.requiredQuestions),
    branches: plan.branches.slice(0, branchCap).map((branch) => ({ ...branch, queries: branch.queries.slice(0, PLAN_CAPS.queriesPerBranch) })),
  };
}

/**
 * The plan in the form that the coordinator dispatches: each query is searchable, has at most `SEARCH_QUERY_CHARS` code
 * points and has its purpose. A query that is not searchable stays out. A branch that states its purposes keeps them.
 */
export function dispatchablePlan(plan: ResearchPlan): ResearchPlan {
  return {
    ...plan,
    branches: plan.branches.map((branch) => {
      const purposes = queryPurposesOf(branch);
      const seen = new Set<string>();
      const queries: string[] = [];
      const queryPurposes: QueryPurpose[] = [];
      branch.queries.forEach((query, index) => {
        if (!isSearchableText(query)) return;
        // The cut of two queries can give one query. The purpose of the first one stays with it.
        const fitted = normalizeSpaces(fitQuery(normalizeSpaces(query)));
        if (seen.has(fitted)) return;
        seen.add(fitted);
        queries.push(fitted);
        queryPurposes.push(purposes[index] ?? 'broad');
      });
      return { ...branch, queries, queryPurposes };
    }),
  };
}

const SPACES = /\s+/g;

function normalizeSpaces(query: string): string {
  return query.replaceAll(SPACES, ' ').trim();
}

/**
 * The follow-up queries of an analysis in the form that the coordinator dispatches: each one is searchable, has at
 * most `SEARCH_QUERY_CHARS` code points, and the list has no repetition and at most `PLAN_CAPS.followUpQueries` items.
 * An analysis that states no list gives no query.
 */
export function dispatchableFollowUps(answer: unknown): string[] {
  const kept: string[] = [];
  for (const query of Array.isArray(answer) ? answer : []) {
    if (typeof query !== 'string' || !isSearchableText(query)) continue;
    const fitted = normalizeSpaces(fitQuery(normalizeSpaces(query)));
    if (!kept.includes(fitted)) kept.push(fitted);
    if (kept.length === PLAN_CAPS.followUpQueries) break;
  }
  return kept;
}
