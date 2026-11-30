import { fitQuery } from './queries';
import type { ResearchPlan } from './types';

/** A source that the research retrieved before the plan of the run arrived. */
export interface FallbackEvidence {
  readonly title: string;
  /** A passage of the source, for example the snippet that the search returned. */
  readonly text?: string;
}

/** The identifier of the required question of a fallback plan: the question of the run. */
export const FALLBACK_QUESTION_ID = 'rq-answer';

/** The most facets that the evidence of the speculative search gives to a fallback plan. */
export const FALLBACK_FACETS = 2;

// Words that name no facet of a subject.
const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    'a an and any are as at be been but by can could did do does for from had has have how in into is it its of on ' +
    'or our should than that the their them there these they this to under was we were what when where which who why will with would'
  ).split(' '),
);
// The words of a question that ask and do not name the subject.
const QUESTION_WORDS: ReadonlySet<string> = new Set(
  'how what which who why when where does do did will would can could should is are was were has have had much many long far often'.split(' '),
);
const WORDS = /[^\p{L}\p{N}]+/gu;
const WORD_CHARS = 3;
const SUBJECT_WORDS = 12;
/** The code points of the objective of a branch, as the ledger and the research model accept them. */
const OBJECTIVE_CHARS = 4_000;

/** The words of a text, in lowercase, without the words that name no subject. */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(WORDS)
    .filter((word) => word !== '' && !QUESTION_WORDS.has(word) && !STOP_WORDS.has(word));
}

/** The subject of a question: its words without the words that ask. */
export function subjectOf(question: string): string {
  return wordsOf(question).slice(0, SUBJECT_WORDS).join(' ');
}

/**
 * The facets that the retrieved evidence adds to the question: the words of the titles and of the passages that occur
 * most, without the words of the question. A title counts twice. The result has at most `FALLBACK_FACETS` words.
 */
export function facetTermsOf(question: string, evidence: readonly FallbackEvidence[]): string[] {
  const own = new Set(wordsOf(question));
  const counts = new Map<string, number>();
  for (const item of evidence) {
    for (const [text, weight] of [
      [item.title, 2],
      [item.text ?? '', 1],
    ] as const) {
      for (const word of wordsOf(text)) {
        if (word.length < WORD_CHARS || own.has(word)) continue;
        counts.set(word, (counts.get(word) ?? 0) + weight);
      }
    }
  }
  return [...counts]
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .slice(0, FALLBACK_FACETS)
    .map(([word]) => word);
}

/**
 * The deterministic plan for a research whose plan failed or exceeded its stage budget (spec.md §4.2). It needs no
 * model: it states the question, one assumption that says how the research reads the question, and branches that pair
 * the subject of the question with each facet of the evidence that the speculative search retrieved.
 *
 * The first query of the plan is not the question itself: the speculative search ran that query. The run keeps the
 * assumptions like those of each other plan, so the clients read how the research reads an ambiguous question and can
 * cancel and refine.
 */
export function fallbackPlan(input: { question: string; evidence: readonly FallbackEvidence[] }): ResearchPlan {
  const question = input.question.trim();
  const subject = subjectOf(question) || question;
  const facets = facetTermsOf(question, input.evidence);
  const branches = [
    { id: 'b-question', objective: `Collect the evidence that answers the question: ${question}`, queries: [`${subject} overview`] },
    ...facets.map((facet, index) => ({ id: `b-facet-${index + 1}`, objective: `Find the evidence that connects "${facet}" with the question: ${question}`, queries: [`${facet} ${subject}`] })),
  ];
  return {
    question,
    assumptions: [{ id: 'asm-literal-reading', text: 'The research reads the question as it is written and takes its most common meaning.' }],
    requiredQuestions: [{ id: FALLBACK_QUESTION_ID, text: question, importance: 1 }],
    branches: branches.map((branch) => ({
      id: branch.id,
      objective: wholeCharacters(branch.objective, OBJECTIVE_CHARS),
      requiredQuestionIds: [FALLBACK_QUESTION_ID],
      queries: [fitQuery(branch.queries[0] ?? subject)],
      queryPurposes: ['broad'],
    })),
  };
}

/** The text with at most `maxChars` code points. A cut ends after a whole character. */
function wholeCharacters(text: string, maxChars: number): string {
  const points = [...text];
  return points.length <= maxChars ? text : points.slice(0, maxChars).join('');
}
