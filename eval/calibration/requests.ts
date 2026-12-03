import type { JevRequest } from '../../src/providers/jev';
import {
  classificationRequest,
  citationsRequest,
  claimsRequest,
  duplicateRequest,
  gapBatchRequest,
  intentQuestions,
  intentState,
  ratingRequest,
  screenRequest,
  sourceRequest,
  sourcesRequest,
} from '../../src/providers/jev/questions';
import type { Method } from './set';

/** The request that the method of the adapter sends for the input of a group. Each case is the builder of `questions.ts` that the adapter uses. */
export function requestOf(method: Method, input: unknown): JevRequest {
  switch (method) {
    case 'classifyIntent':
      return { state: intentState((input as { question: string }).question), questions: intentQuestions() };
    case 'judgeSource':
      return sourceRequest(input as { question: string; title: string; snippet: string });
    case 'judgeSources':
      return sourcesRequest((input as { question: string }).question, (input as { sources: { title: string; snippet: string }[] }).sources);
    case 'judgeClaims':
      return claimsRequest((input as { pairs: { claim: string; passage: string }[] }).pairs);
    case 'checkCitations':
      return citationsRequest((input as { citations: { statement: string; passage: string }[] }).citations);
    case 'judgeDuplicate':
      return duplicateRequest(input as { first: string; second: string });
    case 'scoreGaps':
      return gapBatchRequest(input as { question: string; covered: string; gap: string }[]);
    case 'screenAnswer':
      return screenRequest(input as { question: string; answer: string; evidence: string });
    case 'classify':
      return classificationRequest(input as { text: string; labels: readonly string[] });
    case 'score':
      return ratingRequest(input as { prompt: string; candidate: string });
  }
}

/** The path of a member of the state in an instruction, as `state.items[2].passage`. */
const PATH = /state(?:\.[a-z]+(?:\[\d+\])?)+/g;

/** The same request with the path of the state in backticks in each instruction. T004 measured the relation with backticks. */
export function withBackticks(request: JevRequest): JevRequest {
  return {
    state: request.state,
    questions: request.questions.map((entry) => ({ ...entry, question: { ...entry.question, instructions: (entry.question.instructions ?? '').replace(PATH, (path) => `\`${path}\``) } })),
  };
}
