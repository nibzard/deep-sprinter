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
 *
 * `readRetrievedText` is `true` for a plan that read the results of a search. That plan is model output that retrieved
 * text can change, so each of its queries also passes the first rule of `isSafeFollowUpQuery`, as a query of a
 * follow-up does (spec.md §11): it states no link, no operator of a search engine, no address of this host, no mark
 * of a block and no credential. A query that fails stays out, and a branch with no query left stays out. The rule of
 * the topic does not apply to a plan: its objective and its questions are model output of the same call as its queries.
 */
export function dispatchablePlan(plan: ResearchPlan, readRetrievedText = false): ResearchPlan {
  return {
    ...plan,
    branches: plan.branches
      .map((branch) => {
        const purposes = queryPurposesOf(branch);
        const seen = new Set<string>();
        const queries: string[] = [];
        const queryPurposes: QueryPurpose[] = [];
        branch.queries.forEach((query, index) => {
          if (!isSearchableText(query)) return;
          // The cut of two queries can give one query. The purpose of the first one stays with it.
          const fitted = normalizeSpaces(fitQuery(normalizeSpaces(query)));
          if (seen.has(fitted)) return;
          if (readRetrievedText && !isSafeFollowUpQuery(fitted)) return;
          seen.add(fitted);
          queries.push(fitted);
          queryPurposes.push(purposes[index] ?? 'broad');
        });
        return { ...branch, queries, queryPurposes };
      })
      .filter((branch) => !readRetrievedText || branch.queries.length > 0),
  };
}

const SPACES = /\s+/g;
// The patterns that refuse a generated follow-up query (spec.md §11): a scheme of a link, an operator of a search engine
// that aims at one site, the address of this host or of the metadata service of a cloud, a mark of a block that a page
// can forge, and a credential.
const UNSAFE_QUERY_PATTERNS: readonly RegExp[] = Object.freeze([
  /\b(?:https?|ftp|file|javascript|data|vbscript):/i,
  /\b(?:site|inurl|allinurl|cache):/i,
  /\b(?:127(?:\.\d{1,3}){3}|169\.254\.169\.254|0\.0\.0\.0|localhost)\b/i,
  /\[::1\]/i,
  /<<<|<<<END/i,
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)\b/,
]);

// The function words of English. A word of the topic, of the objective or of a question that is in this list says
// nothing about the subject, so a query with only these words in common with them is not on the topic.
const QUERY_STOP_WORDS: ReadonlySet<string> = new Set([
  // The words of two letters. `ll`, `re` and `ve` are the ends of contractions, such as `we'll` and `they're`.
  'am', 'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'if', 'in', 'is', 'it', 'll', 'me', 'my', 'no', 'of', 'on', 'or', 're', 'so', 'to', 'up', 'us', 've', 'we',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'over', 'under', 'about', 'after', 'before',
  'between', 'through', 'during', 'without', 'within', 'along', 'across', 'behind', 'beyond', 'plus', 'except',
  'what', 'which', 'when', 'where', 'who', 'whom', 'whose', 'why', 'how', 'are', 'was', 'were', 'been', 'being',
  'have', 'has', 'had', 'does', 'did', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'not', 'but', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same',
  'than', 'too', 'very', 'just', 'also', 'now', 'then', 'there', 'here', 'their', 'them', 'they', 'its', 'our', 'your',
]);

export interface FollowUpGuardContext {
  /** The research question of the run. */
  readonly topic: string;
  /** The objective of the branch proposing the follow-up queries. */
  readonly objective?: string;
  /** Open required questions or gaps that the branch serves. */
  readonly requiredQuestions?: readonly string[];
}

function normalizeSpaces(query: string): string {
  return query.replaceAll(SPACES, ' ').trim();
}

// A word of a script that separates its words with spaces: two or more letters or digits. An apostrophe is not a
// letter, so `bridge's` gives the word `bridge`.
const WORD = /[\p{L}\p{N}]{2,}/gu;
// A script that writes no space between its words, such as the scripts of Chinese, Japanese, Korean and Thai.
const WITHOUT_SPACES = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]`;
const RUN_WITHOUT_SPACES = new RegExp(`${WITHOUT_SPACES}+`, 'gu');

/** The words of `text` that can say something about a subject. */
function contentTokens(text: string): string[] {
  const plain = text.toLowerCase();
  const words: string[] = [];
  // A script without spaces between its words gives each sequence of two characters of a run as a word.
  for (const run of plain.match(RUN_WITHOUT_SPACES) ?? []) {
    const points = [...run];
    for (let index = 0; index + 1 < points.length; index += 1) words.push(points[index]! + points[index + 1]!);
  }
  words.push(...(plain.replace(RUN_WITHOUT_SPACES, ' ').match(WORD) ?? []));
  return words.filter((word) => !QUERY_STOP_WORDS.has(word));
}

// The least letters of a word for which one change gives the same word. A shorter word is often another word with one
// change, as `price` and `prime`.
const SPELLING_WORD_CHARS = 6;

/**
 * `true` when `left` and `right` are the same word, or one word after one change: a letter replaced, added or removed,
 * or two adjacent letters exchanged.
 */
function withinOneChange(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.abs(left.length - right.length) > 1) return false;
  const [short, long] = left.length < right.length ? [left, right] : [right, left];
  let at = 0;
  while (at < short.length && short[at] === long[at]) at += 1;
  if (at === short.length) return true;
  if (short.length < long.length) return short.slice(at) === long.slice(at + 1);
  if (short.slice(at + 1) === long.slice(at + 1)) return true;
  return short.slice(at + 2) === long.slice(at + 2) && short[at] === long[at + 1] && short[at + 1] === long[at];
}

function sharesTopicToken(queryTokens: readonly string[], referenceTokens: ReadonlySet<string>): boolean {
  const names = [...referenceTokens].filter((token) => token.length >= SPELLING_WORD_CHARS);
  for (const token of queryTokens) {
    if (referenceTokens.has(token)) return true;
    if (token.length >= 4) {
      const prefix = token.slice(0, 4);
      for (const ref of referenceTokens) {
        if (ref.length >= 4 && ref.slice(0, 4) === prefix) return true;
      }
    }
    if (token.length >= SPELLING_WORD_CHARS && names.some((name) => withinOneChange(token, name))) return true;
  }
  return false;
}

/**
 * `true` when a generated follow-up query can go to a search request (spec.md §11: a page must not make the research
 * spend its budget on other subjects, or send a prompt to a host of an attacker).
 *
 * 1. The query is searchable, and it states no scheme of a link, no operator of a search engine that aims at one site,
 *    no address of the host or of the metadata service of a cloud, no mark of a block and no credential.
 * 2. With a `context`, the query is also on the topic. It has a word of the topic, of the objective or of one of the
 *    questions. A word has two or more letters or digits and is not a function word of English. A word of four or more
 *    characters is the same word when its four first characters are the same, so `tolls` has the word `toll`. A word of
 *    six or more letters is also the same word after one change, so `Diocletian` has the word `dicoletian` of a topic
 *    with a misspelled name. A script that writes no space between its words gives each sequence of two characters as
 *    a word. When the topic, the objective and the questions have no word, no query is on the topic.
 *
 * Without a `context`, the query has no topic: the first rule stays.
 */
export function isSafeFollowUpQuery(query: string, context?: FollowUpGuardContext): boolean {
  if (!isSearchableText(query)) return false;
  if (UNSAFE_QUERY_PATTERNS.some((pattern) => pattern.test(query))) return false;
  if (context === undefined) return true;
  const reference = new Set<string>([
    ...contentTokens(context.topic),
    ...(context.objective === undefined ? [] : contentTokens(context.objective)),
    ...(context.requiredQuestions ?? []).flatMap(contentTokens),
  ]);
  // The subject has no word, so no rule can tell a query that is on the topic from one that is not.
  if (reference.size === 0) return false;
  const queryTokens = contentTokens(query);
  return queryTokens.length > 0 && sharesTopicToken(queryTokens, reference);
}

/**
 * The follow-up queries of an analysis in the form that the coordinator dispatches: each one is searchable, passes the
 * rules of `isSafeFollowUpQuery`, has at most `SEARCH_QUERY_CHARS` code points, and the list has no repetition and at
 * most `PLAN_CAPS.followUpQueries` items. An analysis that states no list gives no query.
 *
 * The analysis is model output that retrieved text can change. Each loop of the coordinator gives the `context` of the
 * branch, or an analysis that a page changed makes the research search on another subject.
 */
export function dispatchableFollowUps(answer: unknown, context?: FollowUpGuardContext): string[] {
  const kept: string[] = [];
  for (const query of Array.isArray(answer) ? answer : []) {
    if (typeof query !== 'string' || !isSearchableText(query)) continue;
    const fitted = normalizeSpaces(fitQuery(normalizeSpaces(query)));
    if (!isSafeFollowUpQuery(fitted, context)) continue;
    if (!kept.includes(fitted)) kept.push(fitted);
    if (kept.length === PLAN_CAPS.followUpQueries) break;
  }
  return kept;
}
