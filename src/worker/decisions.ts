import { intentByFilter, skippedGap, type DecisionProvider, type GapInput, type GapScore, type IntentClassification, type ResearchDecisions } from '../providers/index';
import type { IntakeClassification } from '../research/runs/index';
import type { JobWork } from './jobs';
import { gapsOf } from './followup';

/**
 * The decisions that the providers of a worker process make about a plan and about evidence: the class of the
 * question, the ratings of the gaps, the relevance and the type of a source, the relation of a passage to a claim, the
 * comparison of two statements, the screening of a claim and the entailment of a citation. A process without a decision
 * provider has none, and the rules supply each value, or the evidence states that no one judged it.
 */
export type WorkerDecisions = Partial<
  DecisionProvider & Pick<ResearchDecisions, 'classifyIntent' | 'scoreGap' | 'scoreGaps' | 'judgeSources' | 'judgeClaims' | 'judgeDuplicate' | 'screenAnswer' | 'checkCitation' | 'checkCitations'>
>;

/**
 * `true` when the decisions can screen the entailment of a citation. The job `research.verify` then makes the pass of
 * the claims of a report (spec.md §5.3), and that worker publishes the report of a draft only when the pass ends, so
 * no report is `verified` before it (spec.md §13.5). Without the screening, the citation checks of the report domain
 * are the whole verification, and `verified` means that they passed.
 *
 * The rule is the one of the worker that stores the draft. The workers of one deployment must agree on it. When a
 * worker without the screening stores the report of a draft, a limit that stops the pass of a worker with the
 * screening leaves that report in a run that failed.
 */
export const screensCitations = (decisions: WorkerDecisions | undefined): boolean =>
  decisions?.checkCitations !== undefined || decisions?.checkCitation !== undefined;

/**
 * Classifies the question for the intake of the run (spec.md §4.2). The decision provider classifies it. Without a
 * provider, or when its call fails, the deterministic filter of T034 classifies the question in the same way.
 */
export async function classifyIntake(question: string, decisions: WorkerDecisions | undefined, context: ReturnType<JobWork['call']>): Promise<IntakeClassification> {
  const classification = await Promise.resolve().then(() => decisions?.classifyIntent?.({ question }, context)).catch(() => undefined) ?? intentByFilter(question);
  return intakeLabels(classification);
}

/** The labels of a classification, without its distributions and its confidence. The run configuration seals them. */
export function intakeLabels(classification: IntentClassification): IntakeClassification {
  return {
    source: classification.source,
    intent: classification.intent.label,
    complexity: classification.complexity.label,
    route: classification.route.label,
  };
}

/** The largest number of code points of a text that a rating reads: the question, a gap, or the supported claims. */
const RATED_CHARS = 600;

function compact(text: string): string {
  return [...text].slice(0, RATED_CHARS).join('');
}

/**
 * The ratings of the gaps, in one request when the provider admits a batch. A call that fails rates each gap of the
 * request as skipped: both ratings are uncertain and have no level, so the rule of the ranking supplies each value.
 */
async function scoresOf(inputs: GapInput[], work: JobWork): Promise<readonly GapScore[]> {
  const { providers, call } = work;
  const { decisions } = providers;
  const batch = decisions?.scoreGaps?.bind(decisions);
  if (batch !== undefined) {
    return Promise.resolve().then(() => batch(inputs, call())).catch(() => inputs.map(skippedGap));
  }
  return Promise.all(inputs.map((input) =>
    Promise.resolve().then(() => decisions?.scoreGap?.(input, call())).catch(() => undefined).then((score) => score ?? skippedGap())));
}

/**
 * The job of a rating task. The coordinator admits the task for the gaps that no rating states, and `untilMs` of its
 * input is the time by which the rating ends. The job rates the gaps of its batch that are still open, in one request,
 * and it states each rating with the identifier of its gap. A batch with no open gap makes no call: its evidence
 * arrived, or the research stopped. A call that comes after `untilMs` makes no call either.
 */
export async function rateGapBatch(work: JobWork): Promise<Readonly<Record<string, unknown>>> {
  const { run, task, operations, now } = work;
  const batch = task.input?.gapBatch;
  if (!Array.isArray(batch) || typeof task.input?.untilMs !== 'number' || now() >= task.input.untilMs || run.status !== 'researching') return {};
  const { ledger, run: current } = await operations.loadRun(run.id);
  if (!ledger?.plan || ledger.dossier || current.status !== 'researching') return {};
  const covered = compact(ledger.claims.filter((claim) => claim.status === 'supported').map((claim) => claim.text).join(' ')) || 'No supported claims yet.';
  const questions = gapsOf(ledger).filter(({ id, version }) => batch.some((item) => item?.id === id && item?.version === version));
  if (questions.length === 0) return {};
  const scores = await scoresOf(questions.map(({ text }) => ({ question: compact(run.request.topic), gap: compact(text), covered })), work);
  return { ratings: questions.map(({ id }, index) => ({ id, score: scores[index] ?? skippedGap() })) };
}
