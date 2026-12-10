// ABOUTME: Sends the items of the set to one Perplexity decider through the adapter of the build, in the requests of the worker, and writes one file of answers.
// ABOUTME: Usage: bun replay.ts --pass N [--model M] [--types a,b] [--max-usd X] [--plan]. It reads the key from `PERPLEXITY_API_KEY`, prints no key, and writes no file when a request fails.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JevTransport } from '../../../src/providers/jev/index';
import { InMemoryProviderAttemptLedger, estimatedTokensOf, type CallContext } from '../../../src/providers/index';
import { createPerplexityDecisionProvider, MEASURED_PERPLEXITY_CONFIGURATION, PERPLEXITY_DECIDER } from '../../../src/providers/perplexity/index';
import type { RateLimiter } from '../../../src/providers/rate-limit';
import { PROVIDER_LIMITS } from '../../../src/providers/requests';
import type { DecisionType } from '../../../src/providers/decisions/types';
import { SCREENING_REQUEST_TOKENS, STATEMENTS_PER_REQUEST } from '../../../src/research/reports/claims';
import { compact } from '../../../src/worker/decisions';
import { DIRECTORY, TEXT_OF, isACopy, readBlocks, readLabels, ruleJudgmentOf, type Answer, type Block, type Item, type Labels } from './set';

/** The decision types that have a rule in the calibration. */
export const RULED_TYPES: readonly DecisionType[] = Object.freeze([
  'citation_entailment',
  'claim_relation',
  'duplicate_finding',
  'source_relevance',
  'primary_source_likelihood',
  'source_dependence',
  'gap_importance',
  'expected_novelty',
  'answer_relevance',
  'answer_correctness',
]);

/** Tokens for one character of a request, above the quarter of a token that the measurement saw. The estimate of the cost uses it. */
const TOKENS_OF_A_CHARACTER = 0.3;
/** Characters of the question and of the form of a request, for each item of the state. */
const CHARS_OF_A_QUESTION = 300;
/** Sources in one request. The worker sends the sources that one answer of a search found, and an answer holds ten at the most. */
const SOURCES_PER_REQUEST = 10;
/** The time of one answer, with the wait in the limiter of the rate. */
const ANSWER_MS = 60_000;

export interface ReplayOptions {
  readonly model: string;
  readonly apiKey: string;
  /** The decision types to send. Without it, the replay sends each type that has a rule. */
  readonly types?: readonly DecisionType[];
  /** The sources of the answer of each pair of dependence, by the id of the pair. Without them, the replay reads the file of the set. */
  readonly blocks?: Readonly<Record<string, Block>>;
  /** The transport of the requests. A test gives one that answers from the text of the request. */
  readonly fetch?: JevTransport;
  /** The limiter of the rate. A test gives one that waits for no request. */
  readonly rateLimiter?: RateLimiter;
  readonly now?: () => number;
}

export interface ReplayResult {
  readonly answers: Record<string, Answer>;
  /** The requests that the adapter sent. */
  readonly requests: number;
  /** The milliseconds of each answer, in the order of the requests. */
  readonly times: readonly number[];
  /** The tokens that the provider counted. */
  readonly inputTokens: number;
  /** The requests that failed, with the items of each one. */
  readonly failures: readonly string[];
}

/**
 * One request. `groups` holds the items that one call answers together: one source gives two judgments (its relevance
 * and its primary origin), one gap gives two ratings, and one answer gives two screenings. The other calls answer one
 * item, or the items of one batch of the worker.
 */
export interface Batch {
  readonly kind: 'citations' | 'claims' | 'sources' | 'duplicate' | 'dependence' | 'gaps' | 'screen';
  readonly groups: readonly (readonly Item[])[];
  /** The sources of the answer of a request of dependence, with the position of the pair of the set in them. */
  readonly block?: Block;
  /** The characters of the text that the request holds, with the questions that the worker sends and the replay keeps no answer of. */
  readonly chars: number;
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let at = 0; at < values.length; at += size) groups.push(values.slice(at, at + size));
  return groups;
}

const textOf = (item: Item): string => TEXT_OF[item.decisionType].map((member) => String(item[member])).join('\n');

/** Groups the items by the text that they give to a call. Two items with one text go in one group. */
function groupsOf(items: readonly Item[], keyOf: (item: Item) => string = textOf): Item[][] {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }
  return [...groups.values()];
}

function batch(kind: Batch['kind'], groups: readonly (readonly Item[])[], block?: Block): Batch {
  // A request of dependence holds each source of the answer and each pair of them. The replay keeps the answer of one pair.
  const fillers = block === undefined ? 0 : block.sources.reduce((sum, source) => sum + source.title.length + source.snippet.length, pairsOf(block.sources.length).length * CHARS_OF_A_QUESTION);
  return { kind, groups, ...(block === undefined ? {} : { block }), chars: groups.flat().reduce((sum, item) => sum + textOf(item).length + CHARS_OF_A_QUESTION, fillers) };
}

/** Each pair of the positions of `count` sources, in the order of the worker. */
export function pairsOf(count: number): { first: number; second: number }[] {
  const pairs: { first: number; second: number }[] = [];
  for (let first = 0; first < count; first += 1) for (let second = first + 1; second < count; second += 1) pairs.push({ first, second });
  return pairs;
}

/**
 * The requests of the screening of the statements. The rule is that of the worker (`batchesOf` of
 * `src/worker/report-verification.ts`): at most `STATEMENTS_PER_REQUEST` statements, and at most `SCREENING_REQUEST_TOKENS`
 * tokens of statements and passages in the estimate of the adapter. The statements of the set come first, in the order of
 * the set. A copy then goes
 * in the first request that has room and that does not hold the statement from which it is a copy: a model that reads
 * the two together can compare them, and a report holds no such pair.
 */
function citationBatches(items: readonly Item[]): Batch[] {
  interface Made {
    readonly groups: Item[][];
    tokens: number;
  }
  const made: Made[] = [];
  const tokensOf = (item: Item): number => estimatedTokensOf(item.statement ?? '') + estimatedTokensOf(item.passage ?? '');
  const hasRoom = (request: Made, item: Item): boolean =>
    request.groups.length === 0 || (request.groups.length < STATEMENTS_PER_REQUEST && request.tokens + tokensOf(item) <= SCREENING_REQUEST_TOKENS);
  // A statement goes in the last request, or in a new request when that one has no room for it, as the worker puts it.
  // A copy goes in the first request that has room and that does not hold its statement.
  const place = (item: Item, source?: string): void => {
    const request = source === undefined
      ? made[made.length - 1]
      : made.find((candidate) => hasRoom(candidate, item) && !candidate.groups.some(([other]) => other.id === source));
    if (request === undefined || !hasRoom(request, item)) {
      made.push({ groups: [[item]], tokens: tokensOf(item) });
      return;
    }
    request.groups.push([item]);
    request.tokens += tokensOf(item);
  };
  const statements = items.filter((item) => !isACopy(item));
  const copies = items.filter(isACopy);
  for (const item of statements) place(item);
  for (const item of copies) place(item, item.source);
  return made.map((request) => batch('citations', request.groups));
}

/**
 * The requests of the replay. Each one is a request of the worker: the largest batch of the statements of a report and of
 * the pairs of a claim, one pair of two statements, each pair of the sources of one answer of a search, the sources of one
 * answer, the gaps of one rating task, and one answer of a pivotal claim.
 */
export function batchesOf(items: readonly Item[], blocks: Readonly<Record<string, Block>> = {}): Batch[] {
  const of = (decisionType: DecisionType): Item[] => items.filter((item) => item.decisionType === decisionType);
  const singles = (decisionType: DecisionType, kind: Batch['kind'], size: number): Batch[] =>
    chunks(of(decisionType), size).map((group) => batch(kind, group.map((item) => [item])));
  const batches: Batch[] = [
    ...citationBatches(of('citation_entailment')),
    ...singles('claim_relation', 'claims', PROVIDER_LIMITS.pairsPerJudgment),
    // A rule in code judges a pair that is not plausible, and the adapter sends no request for it.
    ...singles('duplicate_finding', 'duplicate', 1).filter((request) => ruleJudgmentOf(request.groups[0]![0]!) === undefined),
  ];
  // The worker sends each pair of the sources of one answer of a search in a request over the sources of the answer.
  for (const item of of('source_dependence')) {
    const pair = [
      { title: item.firstTitle ?? '', snippet: item.firstSnippet ?? '' },
      { title: item.secondTitle ?? '', snippet: item.secondSnippet ?? '' },
    ];
    batches.push(batch('dependence', [[item]], blocks[item.id] ?? { sources: pair, pair: [0, 1] }));
  }
  // The sources of one question go together: one call reads one question.
  const byQuestion = new Map<string, Item[][]>();
  for (const group of groupsOf([...of('source_relevance'), ...of('primary_source_likelihood')])) {
    const question = group[0]!.question ?? '';
    const groups = byQuestion.get(question);
    if (groups === undefined) byQuestion.set(question, [group]);
    else groups.push(group);
  }
  for (const groups of byQuestion.values()) batches.push(...chunks(groups, SOURCES_PER_REQUEST).map((part) => batch('sources', part)));
  // The worker rates the gaps of one rating task in one request, so the gaps of one run go together.
  const gapsOfRun = new Map<string, Item[][]>();
  const runOf = (item: Item): string => item.run ?? '';
  // Two runs can hold one gap of one question. The two ratings of one gap are the items of one text and one run.
  for (const group of groupsOf([...of('gap_importance'), ...of('expected_novelty')], (item) => `${runOf(item)}\n${textOf(item)}`)) {
    gapsOfRun.set(runOf(group[0]!), [...(gapsOfRun.get(runOf(group[0]!)) ?? []), group]);
  }
  for (const groups of gapsOfRun.values()) batches.push(batch('gaps', groups));
  batches.push(...groupsOf([...of('answer_relevance'), ...of('answer_correctness')]).map((group) => batch('screen', [group])));
  return batches;
}

/** The tokens and the cost in USD that the estimate of a replay states. The tokens of the output are free of charge. */
export function estimateOf(batches: readonly Batch[]): { readonly tokens: number; readonly usd: number } {
  const tokens = Math.round(batches.reduce((sum, batch) => sum + batch.chars, 0) * TOKENS_OF_A_CHARACTER);
  return { tokens, usd: (tokens * MEASURED_PERPLEXITY_CONFIGURATION.prices.tokens.input) / 1e12 };
}

/** A member that the answer needs. An answer without it is a failure that names the item. */
function need<T>(value: T | undefined, item: Item, member: string): T {
  if (value === undefined) throw new Error(`The answer to the item "${item.id}" states no ${member}.`);
  return value;
}

/**
 * The blocks of the pairs of dependence of the items: those that the caller gives, or those of the file. A set with no pair
 * of dependence needs no file.
 */
function blocksOf(items: readonly Item[], given?: Readonly<Record<string, Block>>): Readonly<Record<string, Block>> {
  return given ?? (items.some((item) => item.decisionType === 'source_dependence') ? readBlocks() : {});
}

/** The replay of one pass. Each item goes to the provider in the request of its batch, and each answer comes back in the form of the file of answers. */
export async function replay(labels: Labels, options: ReplayOptions): Promise<ReplayResult & { readonly batches: readonly Batch[] }> {
  const { model, apiKey, types, now = Date.now, rateLimiter } = options;
  const wanted = new Set<DecisionType>(types ?? RULED_TYPES);
  const items = labels.items.filter((item) => wanted.has(item.decisionType));
  const batches = batchesOf(items, blocksOf(items, options.blocks));
  const answers: Record<string, Answer> = {};
  const failures: string[] = [];
  const times: number[] = [];
  let inputTokens = 0;
  /** The client of the replay: it notes the time and the tokens of each answer. */
  const transport: JevTransport = async (endpoint, init) => {
    const started = performance.now();
    const response = await (options.fetch ?? ((url, request) => globalThis.fetch(url, request)))(endpoint, init);
    times.push(Math.round(performance.now() - started));
    const usage = (await response.clone().json()) as { usage?: { input_tokens?: number; inputTokens?: number } } | null;
    inputTokens += usage?.usage?.input_tokens ?? usage?.usage?.inputTokens ?? 0;
    return response;
  };
  const provider = createPerplexityDecisionProvider({
    apiKey,
    ledger: new InMemoryProviderAttemptLedger(),
    rateLimiter,
    fetch: transport,
    configuration: { ...MEASURED_PERPLEXITY_CONFIGURATION, model },
  });
  let calls = 0;
  const context = (): CallContext => {
    calls += 1;
    return { runId: 'run_calibration', taskId: `task_${calls}`, traceId: `trace_${calls}`, deadlineMs: now() + ANSWER_MS, reservationId: `reservation_${calls}`, signal: new AbortController().signal };
  };
  /** Keeps the answer of an item that the replay asked for. */
  const keep = (item: Item, answer: Answer): void => {
    if (wanted.has(item.decisionType)) answers[item.id] = answer;
  };
  const noulOf = (probability: number | undefined, item: Item): Answer => ({ noul: need(probability, item, 'probability') });
  const first = (group: readonly Item[]): Item => group[0]!;
  const hidden = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replaceAll(apiKey, '[hidden]').slice(0, 300);

  for (const { kind, groups, block } of batches) {
    const ids = groups.flat().map((item) => item.id).join(', ');
    try {
      if (kind === 'citations') {
        const checks = await provider.checkCitations({ citations: groups.map((group) => ({ statement: first(group).statement!, passage: first(group).passage! })) }, context());
        groups.forEach((group, index) => {
          const check = checks[index];
          keep(first(group), noulOf(check?.probability, first(group)));
        });
      } else if (kind === 'claims') {
        const relations = await provider.judgeClaims({ pairs: groups.map((group) => ({ claim: first(group).claim!, passage: first(group).passage! })) }, context());
        groups.forEach((group, index) => {
          const relation = relations[index];
          keep(first(group), { choice: need(relation?.relation.label, first(group), 'label'), probabilities: need(relation?.relation.probabilities, first(group), 'probabilities') });
        });
      } else if (kind === 'duplicate') {
        const item = first(groups[0]!);
        keep(item, noulOf((await provider.judgeDuplicate({ first: item.first!, second: item.second! }, context())).probability, item));
      } else if (kind === 'dependence') {
        const item = first(groups[0]!);
        const { sources, pair } = block!;
        const pairs = pairsOf(sources.length);
        const [left, right] = [Math.min(...pair), Math.max(...pair)];
        const asked = pairs.findIndex(({ first: a, second: b }) => a === left && b === right);
        if (asked < 0) throw new Error(`The sources at ${pair.join(' and ')} are not a pair of the block of the item "${item.id}".`);
        const judgment = (await provider.judgeDependence({ sources, pairs }, context()))[asked];
        const probability = need(judgment?.probability, item, 'probability');
        keep(item, { choice: need(judgment.decision.label, item, 'label'), probabilities: { dependent: probability, independent: 1 - probability } });
      } else if (kind === 'sources') {
        const item = first(groups[0]!);
        const judgments = await provider.judgeSources(
          { question: need(item.question, item, 'question'), sources: groups.map((group) => ({ title: first(group).title!, snippet: first(group).snippet! })) },
          context(),
        );
        groups.forEach((group, index) => {
          const judgment = judgments[index];
          for (const item of group) {
            keep(item, noulOf((item.decisionType === 'source_relevance' ? judgment?.relevance : judgment?.primarySource)?.probability, item));
          }
        });
      } else if (kind === 'gaps') {
        // The worker reads at most 600 code points of the question and of the gap.
        const inputs = groups.map((group) => {
          const item = first(group);
          return { question: compact(need(item.question, item, 'question')), gap: compact(need(item.gap, item, 'gap')), covered: need(item.covered, item, 'covered') };
        });
        const scores = await provider.scoreGaps!(inputs, context());
        groups.forEach((group, index) => {
          for (const item of group) {
            const rating = item.decisionType === 'gap_importance' ? scores[index]?.importance : scores[index]?.novelty;
            keep(item, { score: need(rating?.level, item, 'score'), confidence: need(rating?.confidence, item, 'confidence') });
          }
        });
      } else {
        const group = groups[0]!;
        const item = first(group);
        const screening = await provider.screenAnswer(
          { question: need(item.question, item, 'question'), answer: need(item.answer, item, 'answer'), evidence: need(item.evidence, item, 'evidence'), pivotal: true },
          context(),
        );
        for (const item of group) {
          keep(item, noulOf((item.decisionType === 'answer_relevance' ? screening.relevance : screening.correctness).probability, item));
        }
      }
    } catch (error) {
      failures.push(`${kind} ${ids}: ${hidden(error)}`);
    }
  }
  return { answers, requests: times.length, times, inputTokens, failures, batches };
}

const percentile = (values: readonly number[], at: number): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(at * sorted.length))]!;
};

/** The cost of `tokens` of input in USD, at the price of the configuration. */
export const costOf = (tokens: number): number => (tokens * MEASURED_PERPLEXITY_CONFIGURATION.prices.tokens.input) / 1e12;

/** The numbers of a replay, on one line. */
export function summaryOf(result: ReplayResult): string {
  return `requests ${result.requests}, failed ${result.failures.length}, p50 ${percentile(result.times, 0.5)} ms, p95 ${percentile(result.times, 0.95)} ms, max ${Math.max(0, ...result.times)} ms, ${result.inputTokens} input tokens, ${costOf(result.inputTokens)} USD.`;
}

export interface CommandIO {
  readonly labels: Labels;
  /** The directory of the files of answers. */
  readonly answersDir: string;
  /** The key of the provider, from the environment of the command. */
  readonly apiKey: string | undefined;
  /** The date of the file of answers, as `YYYY-MM-DD`. */
  readonly date: string;
  /** The transport of the requests. A test gives one that answers from the text of the request. */
  readonly fetch?: JevTransport;
  /** Each line that the command prints. */
  readonly log: (line: string) => void;
}

/** `bun replay.ts --pass N [--model M] [--types a,b] [--max-usd X] [--plan]`: one file of answers in `answers`, or with `--plan` the estimate only. The result is the exit status. */
export async function main(argv: readonly string[], io: CommandIO): Promise<number> {
  const { log } = io;
  const option = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  // The plan names no file, so it needs no number of a pass.
  const pass = Number(option('--pass') ?? (argv.includes('--plan') ? '1' : NaN));
  const model = option('--model') ?? PERPLEXITY_DECIDER;
  const types = option('--types')?.split(',') as DecisionType[] | undefined;
  const maxUsd = Number(option('--max-usd') ?? '0.05');
  if (!Number.isInteger(pass) || pass < 1) {
    log('Usage: bun replay.ts --pass N [--model M] [--types a,b] [--max-usd X] [--plan].');
    return 1;
  }
  const items = io.labels.items.filter((item) => (types ?? RULED_TYPES).includes(item.decisionType));
  const blocks = blocksOf(items);
  const batches = batchesOf(items, blocks);
  const estimate = estimateOf(batches);
  const typesSent = RULED_TYPES.filter((decisionType) => items.some((item) => item.decisionType === decisionType));
  // A rule in code judges some pairs of duplicates before the provider, so the replay sends no request for them.
  const byRule = items.length - batches.flatMap((batch) => batch.groups.flat()).length;
  log(
    `${model}: ${items.length - byRule} items in ${batches.length} requests (${typesSent.join(', ')}). The estimate is ${estimate.tokens} input tokens and ${estimate.usd} USD. The limit is ${maxUsd} USD.` +
      (byRule === 0 ? '' : ` A rule in code decides ${byRule} items before the provider, and the replay sends no request for them.`),
  );
  if (argv.includes('--plan')) return 0;
  if (estimate.usd > maxUsd) {
    log('The estimate is above the limit. Select fewer types with `--types`, or set `--max-usd` higher.');
    return 1;
  }
  if (io.apiKey === undefined || io.apiKey === '') {
    log('PERPLEXITY_API_KEY is not set. Start this command with `bash scripts/proxy.sh`, as README.md states.');
    return 1;
  }
  const target = join(io.answersDir, `${model}.pass-${pass}.json`);
  if (existsSync(target)) {
    log(`${target} is in the directory. Give a new number with \`--pass\`.`);
    return 1;
  }
  const result = await replay(io.labels, { model, apiKey: io.apiKey, types, blocks, fetch: io.fetch });
  log(summaryOf(result));
  for (const failure of result.failures) log(`FAILED ${failure}`);
  if (result.failures.length > 0) {
    log('A request failed, so the replay writes no file. Start it again with a new number of a pass.');
    return 1;
  }
  mkdirSync(io.answersDir, { recursive: true });
  const file = { model, provider: 'perplexity', date: io.date, pass, answers: result.answers };
  writeFileSync(target, `${JSON.stringify(file, null, 1)}\n`);
  log(`The answers of ${Object.keys(result.answers).length} items are in ${target}.`);
  return 0;
}

if (import.meta.main) {
  process.exit(
    await main(process.argv.slice(2), {
      labels: readLabels(),
      answersDir: join(DIRECTORY, 'answers'),
      apiKey: process.env.PERPLEXITY_API_KEY,
      date: new Date().toISOString().slice(0, 10),
      log: (line) => console.log(line),
    }),
  );
}
