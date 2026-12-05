import { GAP_IMPORTANCE_LEVELS, GAP_NOVELTY_LEVELS } from '../decisions/types';
import type {
  Complexity,
  DecisionType,
  Intent,
  Relation,
  RetrievalRoute,
} from '../decisions/types';
import { deepFreeze } from '../decisions/results';
import type { JevQuestion, JevQuestionEntry } from './protocol';

/**
 * The questions of each decision in the System One protocol. The state of a request is the content that each of its
 * questions refers to, and an instruction names a member of the state by its path. A question of one item uses the flat
 * state that T004 measured on 2026-11-27. A question of a batch uses a state with the list `items`, and the path
 * `state.items[i]`.
 *
 * Most instructions put the path in backticks, as the documentation shows. The questions of a relation, of a source and
 * of an entailment state the path without backticks: the live smoke of T034 recorded its answers to that text, and no
 * measurement compares the two forms.
 *
 * T004 measured the questions of intent and of gap importance with the text that is here, and the criteria of the
 * question of a relation (2026-11-27). The other questions are new. The live smoke of T034 recorded one answer to each
 * question on 2026-11-29: the files `live-*.json` under tests/fixtures/jev.
 */

interface ChoiceQuestion<Label extends string> {
  readonly type: 'choice';
  readonly instructions: string;
  readonly criteria: Readonly<Record<Label, string>>;
}

/** A question of a request. The question is frozen, because the questions of the adapter are constants that each call shares. */
function entry(id: string, decisionType: DecisionType, question: JevQuestion): JevQuestionEntry {
  return Object.freeze({ id, decisionType, question: deepFreeze(question) });
}

/** The criteria of a noul: what makes the statement true, and what makes it false. */
function noul(instructions: string, criteria: readonly [string, string]): JevQuestion {
  return Object.freeze({ type: 'noul', instructions, criteria: Object.freeze({ true: criteria[0], false: criteria[1] }) });
}

// T004 measured this question with these criteria.
const INTENT: ChoiceQuestion<Intent> = {
  type: 'choice',
  instructions: 'Which kind of research request is `state.question`?',
  criteria: {
    lookup: 'A specific fact, figure, date or definition',
    extraction: 'Structured data pulled from a known set of sources',
    comparison: 'A comparison of two or more options, products or methods',
    synthesis: 'An open-ended analysis that combines many sources into a report',
  },
};
const COMPLEXITY: ChoiceQuestion<Complexity> = {
  type: 'choice',
  instructions: 'How much research does `state.question` need?',
  criteria: {
    simple: 'One fact, definition or figure that one source states',
    moderate: 'A few related points, or one comparison, that some sources answer',
    complex: 'An open analysis that combines many sources, causes or perspectives',
  },
};
const ROUTE: ChoiceQuestion<RetrievalRoute> = {
  type: 'choice',
  instructions: 'Which retrieval route does `state.question` need at the start of the research?',
  criteria: {
    search_fast: 'A web search in the fast mode finds the sources',
    search_deep: 'The question is difficult or niche, or it needs the discovery of independent sources',
    extract: 'The answer is in a known set of sources whose content must be extracted',
  },
};

/** The state of the intent classification: the research question. */
export const intentState = (question: string): Record<string, unknown> => ({ question });

/** The questions of the intent, the complexity and the retrieval route. They share one state, so one request answers them. */
export const intentQuestions = (): JevQuestionEntry[] => [
  entry('intent', 'intent', INTENT),
  entry('complexity', 'complexity', COMPLEXITY),
  entry('route', 'retrieval_route', ROUTE),
];

const sourceQuestions = (source: string, question: string): JevQuestionEntry[] => [
  entry('relevance', 'source_relevance', noul(`Does the source ${source}.title with the excerpt ${source}.snippet help to answer ${question}?`, [
    'The title or the excerpt states information that answers a part of the question',
    'The source is about another subject, or its excerpt has no part of the answer',
  ])),
  entry('primary_source', 'primary_source_likelihood', noul(`Is the source ${source}.title with the excerpt ${source}.snippet a primary source of what it states?`, [
    'It is the origin of the information: an official document, original research or a direct data set',
    'It reports or repeats what another source states, or the excerpt does not show the origin',
  ])),
];

/** The state and the questions of the relevance judgment of one source. */
export function sourceRequest(input: { question: string; title: string; snippet: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } {
  return { state: { question: input.question, title: input.title, snippet: input.snippet }, questions: sourceQuestions('state', 'state.question') };
}

/** The state and the questions of the relevance judgment of several sources in one request. The name of each question states the number of its source. */
export function sourcesRequest(question: string, sources: readonly { title: string; snippet: string }[]): { state: Record<string, unknown>; questions: JevQuestionEntry[] } {
  return {
    state: { question, items: sources.map((source) => ({ title: source.title, snippet: source.snippet })) },
    questions: sources.flatMap((_, index) => sourceQuestions(`state.items[${index}]`, 'state.question').map((item) => entry(`item_${index}_${item.id}`, item.decisionType, item.question))),
  };
}

// T004 measured these criteria on 2026-11-27, with the paths of the state in backticks in the instruction.
const RELATION_CRITERIA: Readonly<Record<Relation, string>> = {
  supports: 'The passage states or directly implies every part of the claim',
  contradicts: 'The passage states a different value, date or fact for the same point',
  insufficient: 'The passage lacks a needed part of the claim or is irrelevant',
};

const relationEntry = (id: string, path: string): JevQuestionEntry =>
  entry(id, 'claim_relation', { type: 'choice', instructions: `How does ${path}.passage relate to ${path}.claim?`, criteria: RELATION_CRITERIA });

/** The state and the question of the relation judgment of one claim and its passage. */
export const claimRequest = (input: { claim: string; passage: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { claim: input.claim, passage: input.passage },
  questions: [relationEntry('relation', 'state')],
});

/** The state and the questions of the relation judgment of several claim-passage pairs in one request. */
export const claimsRequest = (pairs: readonly { claim: string; passage: string }[]): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { items: pairs.map((pair) => ({ claim: pair.claim, passage: pair.passage })) },
  questions: pairs.map((_, index) => relationEntry(`item_${index}_relation`, `state.items[${index}]`)),
});

const DUPLICATE: JevQuestion = noul('Do `state.first` and `state.second` make the same statement?', [
  'They state the same fact or claim with the same meaning, numbers, dates and qualifiers',
  'They state different facts or claims, or they differ in a number, a date, a unit, a negation or an entity',
]);

/** The state and the question of the duplicate judgment of two statements. */
export const duplicateRequest = (input: { first: string; second: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { first: input.first, second: input.second },
  questions: [entry('duplicate', 'duplicate_finding', DUPLICATE)],
});

const DEPENDENT = (first: string, second: string): JevQuestion =>
  noul(`Do the sources at \`${first}\` and \`${second}\` derive from one origin?`, [
    'One is a copy or a syndication of the other, or one repeats or rewords what the other states, as a report of a press release does',
    'Each states its own reporting, analysis or data, or they share only a subject',
  ]);

/**
 * The state and the questions of the dependence judgment of pairs of sources (spec.md §4.5). The state has each source
 * that a pair names, once, in the order of its first pair. A source in the state is its title and its excerpt. No
 * measurement and no live smoke has read an answer to this question.
 */
export function dependenceRequest(
  sources: readonly { title: string; snippet: string }[],
  pairs: readonly { first: number; second: number }[],
): { state: Record<string, unknown>; questions: JevQuestionEntry[] } {
  const used = [...new Set(pairs.flatMap((pair) => [pair.first, pair.second]))];
  const positionOf = new Map(used.map((at, position) => [at, position] as const));
  const pathOf = (at: number): string => `state.items[${positionOf.get(at)}]`;
  return {
    state: { items: used.map((at) => ({ title: sources[at]!.title, snippet: sources[at]!.snippet })) },
    questions: pairs.map((pair, index) => entry(`pair_${index}`, 'source_dependence', DEPENDENT(pathOf(pair.first), pathOf(pair.second)))),
  };
}

// T004 measured the question of importance with these levels.
const IMPORTANCE = {
  type: 'score',
  instructions: 'How important is closing `state.gap` for a complete answer to `state.question`?',
  criteria: GAP_IMPORTANCE_LEVELS,
} as const satisfies JevQuestion;
const NOVELTY = {
  type: 'score',
  instructions: 'How much new information does closing `state.gap` add to what `state.covered` states?',
  criteria: GAP_NOVELTY_LEVELS,
} as const satisfies JevQuestion;

/** The state and the questions of the rating of a gap: its importance and its expected novelty. */
export const gapRequest = (input: { question: string; covered: string; gap: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { question: input.question, covered: input.covered, gap: input.gap },
  questions: [entry('importance', 'gap_importance', IMPORTANCE), entry('novelty', 'expected_novelty', NOVELTY)],
});

export function gapBatchRequest(inputs: readonly { question: string; covered: string; gap: string }[]) {
  const questions = inputs.flatMap((_, index) => {
    const path = `state.gaps[${index}]`;
    return [
      entry(`gap_${index}_importance`, 'gap_importance', { ...IMPORTANCE, instructions: IMPORTANCE.instructions.replaceAll('state.', `${path}.`) }),
      entry(`gap_${index}_novelty`, 'expected_novelty', { ...NOVELTY, instructions: NOVELTY.instructions.replaceAll('state.', `${path}.`) }),
    ];
  });
  return { state: { gaps: inputs }, questions };
}

/** The state and the questions of the screening of an answer: its relevance and its correctness. */
export const screenRequest = (input: { question: string; answer: string; evidence: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { question: input.question, answer: input.answer, evidence: input.evidence },
  questions: [
    entry('relevance', 'answer_relevance', noul('Does `state.answer` address `state.question`?', [
      'The answer answers the question, or a material part of it',
      'The answer answers another question, or a negligible part of this question',
    ])),
    entry('correctness', 'answer_correctness', noul('Is `state.answer` correct according to `state.evidence`?', [
      'The evidence states or directly implies every part of the answer, with the same numbers, units and dates',
      'The evidence contradicts the answer, lacks a needed part, or is irrelevant',
    ])),
  ],
});

const entailedEntry = (id: string, path: string): JevQuestionEntry =>
  entry(id, 'citation_entailment', noul(`Does ${path}.passage entail ${path}.statement?`, [
    'The passage states or directly implies every part of the statement, with the same numbers, units and dates',
    'The passage contradicts the statement, lacks a needed part, or is irrelevant',
  ]));

/** The state and the question of the citation entailment screening of one statement. */
export const citationRequest = (input: { statement: string; passage: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { statement: input.statement, passage: input.passage },
  questions: [entailedEntry('entailed', 'state')],
});

/** The state and the questions of the citation entailment screening of several statements in one request. */
export const citationsRequest = (citations: readonly { statement: string; passage: string }[]): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { items: citations.map((citation) => ({ statement: citation.statement, passage: citation.passage })) },
  questions: citations.map((_, index) => entailedEntry(`item_${index}_entailed`, `state.items[${index}]`)),
});

/** The levels of the rating of `DecisionProvider.score`: how well a candidate meets a prompt. */
export const RATING_LEVELS: readonly string[] = Object.freeze([
  'Not at all: the candidate does not meet the request',
  'Slightly: the candidate meets a small part of the request',
  'Partly: the candidate meets about half of the request',
  'Mostly: the candidate meets almost all of the request',
  'Fully: the candidate meets the whole request',
]);

/** The state and the question of `DecisionProvider.classify`. The provider reads each label by its name alone. */
export const classificationRequest = (input: { text: string; labels: readonly string[] }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { text: input.text },
  questions: [
    entry(
      'label',
      'classification',
      // A description that is `null` states that the criterion has none.
      { type: 'choice', instructions: 'Which option describes `state.text`?', criteria: Object.fromEntries(input.labels.map((label) => [label, null])) },
    ),
  ],
});

/** The state and the question of `DecisionProvider.score`. */
export const ratingRequest = (input: { prompt: string; candidate: string }): { state: Record<string, unknown>; questions: JevQuestionEntry[] } => ({
  state: { prompt: input.prompt, candidate: input.candidate },
  questions: [
    entry(
      'rating',
      'rating',
      { type: 'score', instructions: 'How well does `state.candidate` meet the request in `state.prompt`?', criteria: RATING_LEVELS },
    ),
  ],
});
