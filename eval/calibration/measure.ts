import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { InMemoryProviderAttemptLedger, type ProviderAttempt } from '../../src/providers/attempt-ledger';
import type { CallContext, ClassificationInput, ScoreInput } from '../../src/providers/index';
import { binaryOf, choiceOf, ratingOf } from '../../src/providers/decisions/results';
import {
  RELATIONS,
  type AnswerScreenInput,
  type BinaryJudgment,
  type CitationBatchInput,
  type ChoiceJudgment,
  type ClaimBatchInput,
  type DecisionType,
  type DuplicateInput,
  type Escalation,
  type GapInput,
  type IntentInput,
  type Rating,
  type SourceBatchInput,
  type SourceInput,
} from '../../src/providers/decisions/types';
import { ProviderError } from '../../src/providers/errors';
import { createJevDecisionProvider, type JevAnswer, type JevDecisionProvider, type JevTransport } from '../../src/providers/jev';
import { MEASURED_JEV_CALIBRATION, MEASURED_JEV_CONFIGURATION } from '../../src/providers/jev/contract';
import { distributionOf } from '../../src/providers/jev/protocol';
import { RATING_LEVELS, classificationRequest, ratingRequest } from '../../src/providers/jev/questions';
import { answersPath, type Answer, type AnswersFile, type Form, type MeasuredGroup } from './answers';
import { SET_FILE, SET_PATH, readSet } from './build-set';
import { requestOf, withBackticks } from './requests';
import { developmentTasks, digestOf, digestOfSet, type DecisionSet, type Group, type Method } from './set';

/**
 * Measures the labeled decision set on the hosted adapter Jev (task T035). Each group of the set goes through the
 * method of the adapter that its input is for, with the default configuration of the adapter and with the baseline
 * calibration (`MEASURED_JEV_CALIBRATION`, 0.7 for each decision type). The
 * script reads the key from the variable `TYPESAFE_API_KEY` and writes it nowhere. `answers/<version>.pass-<n>.json`
 * has the answer of each decision with its strength, and the time, the tokens and the charge of each call.
 *
 * The form `backticks` sends the state of each group of a relation, of a source and of an entailment with the path of
 * the state in backticks in each instruction. T004 measured that form, and the adapter states the path without
 * backticks. The same groups in the two forms give the comparison.
 *
 * Usage: `bun run eval/calibration/measure.ts --pass <number> [--form backticks] [--dry] [--out <file>]`
 * `--dry` sends no request: a fake transport answers, so the script checks each input and the mapping of each answer.
 * A pass with a failed group is not a measurement: run the pass again.
 */

const DRY_MODEL = 'jev-dry';
/** The methods whose groups the form `backticks` sends: those whose instruction states the path of the state. */
export const BACKTICK_METHODS: readonly Method[] = ['judgeSources', 'judgeClaims', 'checkCitations'];

export interface MeasureOptions {
  readonly pass: number;
  readonly form: Form;
  /** The transport of the adapter. Without it, the adapter uses the client of the runtime. */
  readonly transport?: JevTransport;
  /** Writes the answers to this file instead of `answers/<version>.pass-<pass>.json`. */
  readonly out?: string;
  readonly log?: (line: string) => void;
}

const defined = <Value extends object>(value: Value): Value => Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined)) as Value;

const base = (decisionType: DecisionType, group: string, slot: number) => ({ id: `${decisionType}:${group}:${slot}`, decisionType, group, slot });

function choice(decisionType: DecisionType, group: string, slot: number, judgment: ChoiceJudgment<string>): Answer {
  return defined({ ...base(decisionType, group, slot), label: judgment.label, strength: judgment.decision.score, concentration: judgment.confidence });
}

function binary(decisionType: DecisionType, group: string, slot: number, judgment: BinaryJudgment): Answer {
  return defined({ ...base(decisionType, group, slot), label: judgment.decision.label, strength: judgment.decision.score, probability: judgment.probability });
}

function rating(decisionType: DecisionType, group: string, slot: number, value: Rating): Answer {
  return defined({ ...base(decisionType, group, slot), label: value.level ?? null, strength: value.decision.score === undefined ? undefined : value.confidence, position: value.decision.score, concentration: value.confidence });
}

interface Called {
  readonly model: string | undefined;
  readonly answers: readonly Answer[];
  readonly escalation?: Escalation;
}

/** Sends the input of a group through the method of the adapter. The classification and the rating use `ask` with the request of the port, because the port returns the decision alone and no concentration. */
async function callOf(jev: JevDecisionProvider, group: string, method: Method, input: unknown, context: CallContext): Promise<Called> {
  switch (method) {
    case 'classifyIntent': {
      const result = await jev.classifyIntent(input as IntentInput, context);
      return {
        model: result.model,
        answers: [choice('intent', group, 0, result.intent), choice('complexity', group, 0, result.complexity), choice('retrieval_route', group, 0, result.route)],
      };
    }
    case 'classify': {
      const parsed = input as ClassificationInput;
      const answers = await jev.ask(classificationRequest(parsed), context);
      const answer = answers.answers['label'];
      if (answer?.type !== 'choice') throw new Error('The answer to a classification is not a choice.');
      return { model: answers.model, answers: [choice('classification', group, 0, choiceOf(answer.choice, distributionOf(answer.probabilities, parsed.labels), answer.confidence, undefined))] };
    }
    case 'score': {
      const answers = await jev.ask(ratingRequest(input as ScoreInput), context);
      const answer = answers.answers['rating'];
      if (answer?.type !== 'score') throw new Error('The answer to a rating is not a score.');
      return { model: answers.model, answers: [rating('rating', group, 0, ratingOf(answer, RATING_LEVELS, undefined))] };
    }
    case 'judgeSource': {
      const result = await jev.judgeSource(input as SourceInput, context);
      return { model: result.model, answers: [binary('source_relevance', group, 0, result.relevance), binary('primary_source_likelihood', group, 0, result.primarySource)] };
    }
    case 'judgeSources': {
      const results = await jev.judgeSources(input as SourceBatchInput, context);
      return {
        model: results[0]?.model,
        answers: results.flatMap((result, slot) => [binary('source_relevance', group, slot, result.relevance), binary('primary_source_likelihood', group, slot, result.primarySource)]),
      };
    }
    case 'judgeClaims': {
      const results = await jev.judgeClaims(input as ClaimBatchInput, context);
      return { model: results[0]?.model, answers: results.map((result, slot) => choice('claim_relation', group, slot, result.relation)) };
    }
    case 'checkCitations': {
      const results = await jev.checkCitations(input as CitationBatchInput, context);
      return { model: results[0]?.model, answers: results.map((result, slot) => defined({ ...base('citation_entailment', group, slot), label: result.decision.label, strength: result.decision.score, probability: result.probability })) };
    }
    case 'judgeDuplicate': {
      const result = await jev.judgeDuplicate(input as DuplicateInput, context);
      return { model: result.model, answers: [defined({ ...base('duplicate_finding', group, 0), label: result.decision.label, strength: result.decision.score, probability: result.probability, screen: result.screen })] };
    }
    case 'scoreGaps': {
      // The port makes the method of a batch optional. The adapter of Jev has it.
      if (jev.scoreGaps === undefined) throw new Error('The adapter has no method scoreGaps.');
      const results = await jev.scoreGaps(input as GapInput[], context);
      return { model: results[0]?.model, answers: results.flatMap((result, slot) => [rating('gap_importance', group, slot, result.importance), rating('expected_novelty', group, slot, result.novelty)]) };
    }
    case 'screenAnswer': {
      const result = await jev.screenAnswer(input as AnswerScreenInput, context);
      return { model: result.model, answers: [binary('answer_relevance', group, 0, result.relevance), binary('answer_correctness', group, 0, result.correctness)], escalation: result.escalation };
    }
  }
}

/** Sends the same state with the path of the state in backticks in each instruction, and reads the answers as the adapter reads them. */
async function callWithBackticks(jev: JevDecisionProvider, group: string, method: Method, input: unknown, context: CallContext): Promise<Called> {
  const answers = await jev.ask(withBackticks(requestOf(method, input)), context);
  const raw = <Type extends 'noul' | 'choice'>(id: string, type: Type): Extract<JevAnswer, { readonly type: Type }> => {
    const answer = answers.answers[id];
    if (answer?.type !== type) throw new Error(`The answer to the question "${id}" is not a ${type}.`);
    return answer as Extract<JevAnswer, { readonly type: Type }>;
  };
  const entailed = (slot: number): Answer => {
    const probability = raw(`item_${slot}_entailed`, 'noul').noul;
    return defined({ ...base('citation_entailment', group, slot), label: probability >= 0.5 ? 'entailed' : 'not_entailed', strength: Math.max(probability, 1 - probability), probability });
  };
  const count = (items: unknown): number => (Array.isArray(items) ? items.length : 0);
  if (method === 'judgeSources') {
    const sources = (input as SourceBatchInput).sources;
    return {
      model: answers.model,
      answers: sources.flatMap((_, slot) => [binary('source_relevance', group, slot, binaryOf(raw(`item_${slot}_relevance`, 'noul').noul, undefined)), binary('primary_source_likelihood', group, slot, binaryOf(raw(`item_${slot}_primary_source`, 'noul').noul, undefined))]),
    };
  }
  if (method === 'judgeClaims') {
    const pairs = (input as ClaimBatchInput).pairs;
    return {
      model: answers.model,
      answers: pairs.map((_, slot) => {
        const answer = raw(`item_${slot}_relation`, 'choice');
        return choice('claim_relation', group, slot, choiceOf(answer.choice, distributionOf(answer.probabilities, RELATIONS), answer.confidence, undefined));
      }),
    };
  }
  return { model: answers.model, answers: Array.from({ length: count((input as CitationBatchInput).citations) }, (_, slot) => entailed(slot)) };
}

/** The text of each task of the development manifest, from the local cache of the datasets. The text stays out of the answers. */
function textsOfTasks(): ReadonlyMap<string, string> {
  return new Map(developmentTasks().flatMap((task) => (task.text === undefined ? [] : [[`${task.benchmark}:${task.row}`, task.text] as const])));
}

function inputOf(group: Group, texts: ReadonlyMap<string, string>): unknown {
  const reference = group.reference;
  if (reference === undefined) return group.input;
  const text = texts.get(`${reference.benchmark}:${reference.row}`);
  if (text === undefined) throw new Error(`The cache of the datasets has no text for the task ${reference.benchmark}:${reference.row}, so the measurement cannot send its question.`);
  if (digestOf(text) !== reference.questionSha256) throw new Error(`The text of the task ${reference.benchmark}:${reference.row} has another digest than the set states.`);
  return group.method === 'classifyIntent' ? { ...(group.input as object), question: text } : { ...(group.input as object), text };
}

function itemsOf(method: Method, input: unknown): number {
  const list = (input as { sources?: unknown[]; pairs?: unknown[]; citations?: unknown[] }) ?? {};
  if (method === 'judgeSources') return list.sources?.length ?? 0;
  if (method === 'judgeClaims') return list.pairs?.length ?? 0;
  if (method === 'checkCitations') return list.citations?.length ?? 0;
  return Array.isArray(input) ? input.length : 1;
}

const sumOf = (attempts: readonly ProviderAttempt[], value: (attempt: ProviderAttempt) => number | undefined): number | undefined => {
  const values = attempts.map(value);
  return values.some((member) => member !== undefined) ? values.reduce<number>((sum, member) => sum + (member ?? 0), 0) : undefined;
};

/** A fake transport for a dry run. Each answer comes from a digest of the name of its question, so two dry runs give the same answers. */
export const dryTransport: JevTransport = async (_endpoint, init) => {
  const body = JSON.parse(String(init.body)) as { questions: Record<string, { readonly type: 'choice' | 'noul' | 'score'; readonly criteria?: Record<string, unknown> }> };
  const fraction = (id: string, salt: number): number => createHash('sha256').update(`${id}:${salt}`).digest().readUInt32BE(0) / 0x1_0000_0000;
  const answers = Object.fromEntries(
    Object.entries(body.questions).map(([id, question]) => {
      if (question.type === 'noul') return [id, { type: 'noul', noul: Math.round(fraction(id, 0) * 100) / 100 }];
      if (question.type === 'choice') {
        const labels = Object.keys(question.criteria ?? {});
        const weights = labels.map((_label, index) => Math.pow(fraction(id, index + 1), 3));
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        const probabilities = Object.fromEntries(labels.map((label, index) => [label, weights[index]! / total]));
        const top = labels.reduce((best, label) => ((probabilities[label] ?? 0) > (probabilities[best] ?? 0) ? label : best), labels[0] ?? '');
        const stated = probabilities[top] ?? 0;
        return [id, { type: 'choice', choice: top, probabilities, confidence: Math.round(stated * 100) / 100 }];
      }
      const levels = Object.keys(question.criteria ?? {}).length;
      const score = Math.round(fraction(id, 0) * (levels - 1) * 100) / 100;
      const concentration = Math.round(fraction(id, 1) * 100) / 100;
      return [id, { type: 'score', score, confidence: concentration }];
    }),
  );
  return new Response(JSON.stringify({ model: DRY_MODEL, answers, usage: { input_tokens: 600, output_tokens: 30 } }), { status: 200, headers: { 'content-type': 'application/json' } });
};

export async function measure(options: MeasureOptions): Promise<AnswersFile> {
  const set = readSet();
  const setDigest = digestOfSet(set);
  const { pass, form } = options;
  const log = options.log ?? (() => undefined);
  const apiKey = options.transport === undefined ? (process.env.TYPESAFE_API_KEY ?? '') : 'dry-run-without-a-key';
  const ledger = new InMemoryProviderAttemptLedger();
  // The measurement runs at the baseline calibration, as the pre-registration states, whatever the default of the adapter is.
  const jev = createJevDecisionProvider({ apiKey, ledger, calibration: MEASURED_JEV_CALIBRATION, ...(options.transport === undefined ? {} : { fetch: options.transport }) });
  const runId = `t035-${form}-pass-${pass}`;
  const texts = textsOfTasks();
  const dry = options.transport === dryTransport;
  const groups: MeasuredGroup[] = [];
  let failures = 0;
  const startedAt = new Date().toISOString();
  for (const [index, group] of set.groups.entries()) {
    if (form === 'backticks' && !BACKTICK_METHODS.includes(group.method)) continue;
    const context: CallContext = { runId, taskId: group.id, traceId: `${runId}-${index}`, deadlineMs: Date.now() + 120_000, reservationId: `reservation-${index}`, signal: new AbortController().signal };
    const before = (await ledger.listAttempts(runId)).length;
    const attemptsOf = async (): Promise<ProviderAttempt[]> => (await ledger.listAttempts(runId)).slice(before);
    const record = { id: group.id, method: group.method, purpose: group.purpose, ...(group.batch === undefined ? {} : { batch: group.batch }) };
    try {
      const input = inputOf(group, texts);
      const called = form === 'backticks' ? await callWithBackticks(jev, group.id, group.method, input, context) : await callOf(jev, group.id, group.method, input, context);
      const attempts = await attemptsOf();
      const measured: MeasuredGroup = {
        ...record,
        items: itemsOf(group.method, input),
        ...(called.model === undefined ? {} : { model: called.model }),
        attempts: attempts.length,
        latencyMs: sumOf(attempts, ({ durationMs }) => durationMs),
        inputTokens: sumOf(attempts, ({ usage }) => usage?.inputTokens),
        outputTokens: sumOf(attempts, ({ usage }) => usage?.outputTokens),
        chargeMicroUsd: sumOf(attempts, ({ charge }) => charge?.costMicroUsd),
        ...(called.escalation === undefined ? {} : { escalation: called.escalation }),
        answers: called.answers,
      };
      groups.push(measured);
      log(`${group.id.padEnd(34)} ${group.method.padEnd(14)} ${String(measured.items).padStart(2)} items ${String(measured.latencyMs).padStart(5)} ms ${measured.attempts} call(s)`);
    } catch (error) {
      failures += 1;
      const attempts = await attemptsOf();
      const code = error instanceof ProviderError ? error.code : error instanceof Error ? error.name : 'Error';
      const message = error instanceof ProviderError ? error.message : error instanceof Error ? error.message : String(error);
      groups.push({ ...record, items: 0, attempts: attempts.length, answers: [], error: { code, message: message.replaceAll(apiKey, '[key]') } });
      log(`${group.id.padEnd(34)} ${group.method.padEnd(14)} FAILED ${code}: ${String(error instanceof ProviderError ? error.message : message).replaceAll(apiKey, '[key]').slice(0, 300)}`);
    }
  }
  const file: AnswersFile = {
    version: 'answers-v1',
    form,
    pass,
    set: { file: SET_PATH, sha256: digestOf(readFileSync(SET_FILE, 'utf8')), digest: setDigest },
    configuration: { endpoint: MEASURED_JEV_CONFIGURATION.endpoint, model: jev.model, answerTimeoutMs: MEASURED_JEV_CONFIGURATION.timeouts.answerMs },
    calibration: { version: jev.calibration.version, thresholds: Object.fromEntries(Object.entries(jev.calibration.thresholds).filter((pair): pair is [string, number] => pair[1] !== undefined)) },
    startedAt,
    finishedAt: new Date().toISOString(),
    groups,
  };
  if (options.out !== undefined || !dry) {
    const out = options.out ?? answersPath(versionOf(file), form, pass);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(file, null, 1)}\n`);
    log(`wrote ${out}`);
  }
  return file;
}

/** The one model that answered each group. A pass with two models is not a measurement of one version. */
export function versionOf(file: AnswersFile): string {
  const models = [...new Set(file.groups.flatMap(({ model }) => (model === undefined ? [] : [model])))];
  if (models.length !== 1) throw new Error(`The answers state ${models.length} models (${models.join(', ')}), and a calibration belongs to one model version.`);
  return models[0]!;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const valueOf = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
  };
  const pass = Number(valueOf('--pass'));
  const form: Form = args.includes('--form') && valueOf('--form') === 'backticks' ? 'backticks' : 'adapter';
  const dry = args.includes('--dry');
  const out = valueOf('--out');
  if (!Number.isInteger(pass) || pass < 1) {
    console.error('Usage: bun run eval/calibration/measure.ts --pass <number> [--form backticks] [--dry] [--out <file>]');
    process.exit(2);
  }
  if (!dry && (process.env.TYPESAFE_API_KEY ?? '') === '') {
    console.error('The variable TYPESAFE_API_KEY is absent, so the measurement cannot call the hosted adapter.');
    process.exit(2);
  }
  measure({ pass, form, transport: dry ? dryTransport : undefined, ...(out === undefined ? {} : { out }), log: (line) => console.log(line) })
    .then((file) => {
      const answers = file.groups.reduce((sum, { answers }) => sum + answers.length, 0);
      const failed = file.groups.filter(({ error }) => error !== undefined).length;
      console.log(`pass ${file.pass} (${file.form}): ${file.groups.length} groups, ${answers} answers, ${failed} failed`);
      process.exitCode = failed === 0 ? 0 : 1;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
