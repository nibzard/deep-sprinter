import type { z } from 'zod';
import type { ResearchPlan } from '../../research/runs/index';
import { createCallContext } from '../call-context';
import type { ProviderCallSite } from '../errors';
import type { BranchResult, CallContext, ExtractionResult, PlanOptions, ResearchModel } from '../index';
import { parseBranchInput, parseExtractionInput, parsePlanOptions, parseQuestion } from '../requests';
import { acceptAnalysis, acceptExtraction, acceptPlan } from './answers';
import {
  ANALYSIS_SYSTEM,
  EXTRACTION_SYSTEM,
  PLAN_SYSTEM,
  analysisUser,
  extractionUser,
  planUser,
} from './prompts';
import type { ResearchRole } from './roles';
import { AnalysisAnswerSchema, PlanAnswerSchema, extractionAnswerSchema } from './schemas';

export { jsonSchemaOf } from './schemas';

export {
  REASONING_EFFORTS,
  RESEARCH_ROLE_LIMITS,
  type ReasoningEffort,
  type ResearchRole,
  type ResearchRoleLimit,
} from './roles';

/** One message of a request, in the form of the chat protocol that the providers of generation speak. */
export interface GenerationMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

/**
 * Why the adapter cannot accept an answer of the model: where the defect is, what it is, and the change that the
 * model must make in a repair.
 */
export interface AnswerDefect {
  /** The member of the answer that has the defect, for example `branches[0].queries[1]`. */
  readonly detail: string;
  /** The defect, for the caller of the adapter. */
  readonly message: string;
  /** The change that the model must make, for the request of the repair. */
  readonly repair: string;
}

/** The result of the check of an answer: its value, or the defect that makes the adapter reject it. */
export type Accepted<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly defect: AnswerDefect };

/** One request of constrained JSON generation (spec.md §5.1). */
export interface GenerationRequest<T> {
  /** The role of the call. It sets the reasoning effort and the limit of the completion tokens. */
  readonly role: ResearchRole;
  readonly messages: readonly GenerationMessage[];
  /** The name of the schema of the answer, for the request to the provider. */
  readonly schemaName: string;
  /** The contract of the answer. The request asks for JSON that agrees with it. */
  readonly schema: z.ZodType;
  /** Checks the JSON that the model answered. The adapter gives the JSON to no other check of the content. */
  readonly accept: (answer: unknown) => Accepted<T>;
}

/**
 * A model that answers constrained JSON (spec.md §5.1). The adapter of Cerebras implements it, and so does an adapter
 * of a self-hosted generation server. `createResearchModel` builds a `ResearchModel` on it.
 */
export interface GenerationModel {
  /** The name of the adapter for the attempt ledger and for errors, for example `cerebras`. */
  readonly provider: string;
  /**
   * Makes one call: it sends the request with the limits of its role, reads the answer of the model and gives the
   * JSON to `accept`. When the answer is not usable, the adapter makes at most one repair with `repairRequestOf`.
   * A call that has no usable answer after that throws a `ProviderError`.
   */
  complete<T>(request: GenerationRequest<T>, context: CallContext): Promise<T>;
}

/** The `detail` of the error for an answer of the model that ended before it was complete. */
export const INCOMPLETE_ANSWER = 'answer.finish_reason';
/** The `detail` of the error for an answer of the model whose content is not JSON. */
export const UNPARSEABLE_ANSWER = 'answer.content';

/**
 * How a provider of the chat protocol states that an answer is complete. Any other value, and a missing value, means
 * that the answer ended before it was complete.
 */
export const COMPLETE_FINISH_REASON = 'stop';
/** How a provider of the chat protocol states that an answer stopped at the limit of the completion tokens. */
export const LIMIT_FINISH_REASON = 'length';

/**
 * The defect of an answer of the model that ended before it was complete (spec.md §5.1: truncation is incomplete).
 * It must not pass as a complete answer.
 */
export function incompleteAnswerDefect(finishReason: string | undefined, maxCompletionTokens: number): AnswerDefect {
  const stoppedAtLimit = finishReason === LIMIT_FINISH_REASON;
  return Object.freeze({
    detail: INCOMPLETE_ANSWER,
    message: stoppedAtLimit
      ? `The answer of the model is incomplete: it stopped at the limit of ${maxCompletionTokens} completion tokens.`
      : finishReason === undefined
        ? 'The answer of the model is incomplete: the provider stated no finish reason.'
        : `The answer of the model is incomplete: the provider ended it with the finish reason "${finishReason}".`,
    repair: stoppedAtLimit
      ? 'Your answer stopped at the limit of the completion tokens. Answer again with fewer items and with shorter ' +
        'text, so that the answer is complete.'
      : 'Your answer ended before it was complete. Answer again with fewer items and with shorter text.',
  });
}

/** The defect of an answer of the model whose content is not JSON. */
export const UNPARSEABLE_ANSWER_DEFECT: AnswerDefect = Object.freeze({
  detail: UNPARSEABLE_ANSWER,
  message: 'The answer of the model is not JSON.',
  repair: 'Your answer is not valid JSON. Return JSON only, with the form that was asked for.',
});

/**
 * The request of the one repair of a call (spec.md §5.1: at most one bounded repair). It has the limits of the first
 * request. It states the change that the model must make, after the answer of the model when that answer is JSON.
 */
export function repairRequestOf<T>(
  request: GenerationRequest<T>,
  answer: unknown | undefined,
  defect: AnswerDefect,
): GenerationRequest<T> {
  return Object.freeze({
    role: request.role,
    schemaName: request.schemaName,
    schema: request.schema,
    accept: request.accept,
    messages: Object.freeze([
      ...request.messages,
      // An answer that is not complete or not JSON is of no use to the model: the repair states the change only.
      ...(answer === undefined ? [] : [{ role: 'assistant' as const, content: JSON.stringify(answer) }]),
      { role: 'user' as const, content: `Your answer has a defect. ${defect.repair} Return JSON only.` },
    ]),
  });
}

/** The text that the model answered to one request, and how the answer ended. It has no reasoning of the model. */
export interface GeneratedText {
  readonly content: string;
  /** The `finish_reason` of the provider. `undefined` when the provider stated none. */
  readonly finishReason: string | undefined;
}

/** An answer of the model that the adapter refuses, with what the request of a repair needs. */
export interface RefusedAnswer {
  readonly defect: AnswerDefect;
  /** The JSON of the answer when the answer is JSON. `undefined` for an answer that is not complete or not JSON. */
  readonly answer: unknown;
}

/**
 * Reads the text of one answer of the model (spec.md §5.1). An answer that ended before it was complete is
 * incomplete, and it must not pass as an answer. The text must be JSON, and `accept` must accept the JSON. When the
 * adapter refuses the answer, the result states the defect and the JSON for the one repair.
 */
export function readAnswer<T>(
  text: GeneratedText,
  accept: (answer: unknown) => Accepted<T>,
  maxCompletionTokens: number,
): { readonly ok: true; readonly value: T } | ({ readonly ok: false } & RefusedAnswer) {
  if (text.finishReason !== COMPLETE_FINISH_REASON) {
    return { ok: false, defect: incompleteAnswerDefect(text.finishReason, maxCompletionTokens), answer: undefined };
  }
  let answer: unknown;
  try {
    answer = JSON.parse(text.content) as unknown;
  } catch {
    return { ok: false, defect: UNPARSEABLE_ANSWER_DEFECT, answer: undefined };
  }
  const accepted = accept(answer);
  return accepted.ok ? accepted : { ok: false, defect: accepted.defect, answer };
}

/**
 * The `ResearchModel` of spec.md §9 on a model of constrained JSON generation. Each operation checks the
 * `CallContext` and the input of the caller before the first call, makes the prompt of its role, and checks the
 * answer of the model.
 */
export function createResearchModel(generation: GenerationModel): ResearchModel {
  const model: ResearchModel = {
    async plan(question, context, referenceTime, options): Promise<ResearchPlan> {
      const site: ProviderCallSite = { provider: generation.provider, operation: 'plan' };
      createCallContext(context, site);
      const text = parseQuestion(question, site);
      const stated = parsePlanOptions(options, site);
      return generation.complete(
        {
          role: 'planning',
          schemaName: 'research_plan',
          schema: PlanAnswerSchema,
          messages: [
            { role: 'system', content: PLAN_SYSTEM },
            { role: 'user', content: planUser(text, referenceTime, stated) },
          ],
          accept: (answer) => acceptPlan(answer, text, site),
        },
        context,
      );
    },

    async extract(input, context): Promise<ExtractionResult> {
      const site: ProviderCallSite = { provider: generation.provider, operation: 'extract_claims' };
      createCallContext(context, site);
      const parsed = parseExtractionInput(input, site);
      // Without a source there is no text to read. The adapter makes no call, so the ledger has no attempt.
      if (parsed.sources.length === 0) return { claims: [] };
      const base = extractionAnswerSchema(parsed.sources.length);
      const schema = extractionAnswerSchema(parsed.sources.length, parsed.requiredQuestions?.length, parsed.timeWindow !== undefined);
      return generation.complete(
        {
          role: 'extraction',
          schemaName: 'evidence_extraction',
          schema,
          messages: [
            { role: 'system', content: EXTRACTION_SYSTEM },
            { role: 'user', content: extractionUser(parsed) },
          ],
          accept: (answer) => acceptExtraction(answer, parsed, base.shape.claims.element),
        },
        context,
      );
    },

    async analyze(input, context): Promise<BranchResult> {
      const site: ProviderCallSite = { provider: generation.provider, operation: 'analyze' };
      createCallContext(context, site);
      const parsed = parseBranchInput(input, site);
      return generation.complete(
        {
          role: 'branch_analysis',
          schemaName: 'branch_analysis',
          schema: AnalysisAnswerSchema,
          messages: [
            { role: 'system', content: ANALYSIS_SYSTEM },
            { role: 'user', content: analysisUser(parsed) },
          ],
          accept: (answer) => acceptAnalysis(answer, site),
        },
        context,
      );
    },
  };
  return Object.freeze(model);
}
