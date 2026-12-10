// ABOUTME: Tests of the calibration of the Perplexity deciders (eval/calibration/perplexity): the rule of the cutoffs, the two hands of a label, the files of the set and the replay tool against a stub.
// ABOUTME: They prove the conditions of a cutoff on rows made for the test, that the calibration of the build is the output of the rule on the stored answers, and that the replay sends the requests of the worker.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEASURED_PERPLEXITY_CALIBRATION, PERPLEXITY_DECIDER } from '../src/providers/perplexity/index';
import { createRateLimiter } from '../src/providers/rate-limit';
import { SCREENING_REQUEST_TOKENS, STATEMENTS_PER_REQUEST } from '../src/research/reports/index';
import type { DecisionType } from '../src/providers/decisions/types';
import {
  LEVELS_OF_A_WRONG_RATING,
  MARGIN,
  MAX_WRONG_RATE,
  MIN_CERTAIN,
  MIN_OF_EACH_ANSWER,
  RULES,
  assemble,
  byLabel,
  calibrate,
  failureOf,
  select,
  standingOf,
  tableOf,
  upperLimitOf,
  type Row,
  type Rule,
} from '../eval/calibration/perplexity/calibrate';
import { batchesOf, estimateOf, main, replay } from '../eval/calibration/perplexity/replay';
import {
  ANSWERS_OF_THE_CALIBRATION,
  BLOCKS_FILE,
  LABELS_FILE,
  readAnswers,
  readBlocks,
  readLabels,
  ruleJudgmentOf,
  type Answer,
  type Block,
  type Item,
  type Labels,
} from '../eval/calibration/perplexity/set';

const CITATIONS = RULES.citation_entailment as Rule;

/**
 * The confirmed items that reach the provider and that the file of the calibration does not answer. The README of the set
 * states the same count.
 */
const UNANSWERED_CONFIRMED_ITEMS = 746;

/** The form of the file of the labels, around the items that a test makes. */
const set = (items: Item[]): Labels => ({ version: 1, items });
const GAPS = RULES.gap_importance as Rule;

/** `count` rows of one truth and one label. `strengths` gives the strength of each row, and `wrongAt` the answers that are wrong. */
function rows(count: number, truth: string, strengths: readonly number[], wrongAt: readonly number[] = [], label = truth, type: DecisionType = 'citation_entailment'): Row[] {
  return strengths.slice(0, count).map((strength, index) => ({ id: `${label}${index}`, decisionType: type, truth, label, constructed: false, given: wrongAt.includes(index) ? (truth === 'yes' ? 'no' : 'yes') : truth, strength, wrong: wrongAt.includes(index) }));
}

const EVEN = Array.from({ length: 60 }, (_, index) => 0.6 + index * 0.006);

describe('the limit of Wilson', () => {
  test('it is above the share that the count states, and a small count of zero errors does not pass the limit', () => {
    expect(upperLimitOf(0, 100)).toBeLessThan(MAX_WRONG_RATE);
    expect(upperLimitOf(0, 100)).toBeGreaterThan(0);
    expect(upperLimitOf(0, 24)).toBeGreaterThan(MAX_WRONG_RATE);
    expect(upperLimitOf(0, 25)).toBeLessThan(MAX_WRONG_RATE);
    expect(upperLimitOf(1, 40)).toBeGreaterThan(MAX_WRONG_RATE);
    expect(upperLimitOf(1, 45)).toBeLessThan(MAX_WRONG_RATE);
    expect(upperLimitOf(2, 55)).toBeGreaterThan(MAX_WRONG_RATE);
    expect(upperLimitOf(2, 60)).toBeLessThan(MAX_WRONG_RATE);
  });

  test('it is 1 when the count is zero, and a limit of a share of one', () => {
    expect(upperLimitOf(0, 0)).toBe(1);
    expect(upperLimitOf(10, 10)).toBeGreaterThan(0.9);
    expect(upperLimitOf(10, 10)).toBeLessThanOrEqual(1);
  });
});

describe('the conditions of a cutoff', () => {
  test('the smallest admissible cutoff is the first one at which each condition holds', () => {
    // Thirty right answers of each label. The strengths start above 0.60, so each answer is certain at each cutoff of the grid below 0.96.
    const all = [...rows(30, 'yes', EVEN), ...rows(30, 'no', EVEN)];
    const selection = select(all, CITATIONS);
    expect(selection.status).toBe('selected');
    expect(selection.threshold).toBe(0.5);
    expect(selection.certain).toBe(60);
    expect(selection.wrong).toBe(0);
    expect(selection.costly).toBe(0);
    expect(selection.failures).toEqual([]);
    // No cutoff admits fewer than `MIN_CERTAIN` answers: the rule stops there.
    expect(failureOf(all, CITATIONS, 0.96)).toBe('few_certain');
  });

  test('a costly error within the margin of a cutoff makes the cutoff inadmissible, and the next cutoff admits', () => {
    // One item of the answer `no` gets a certain `yes` at 0.70.
    const stray = rows(1, 'no', [0.7], [0]);
    const all = [...rows(30, 'yes', EVEN.map((value) => value + 0.3)), ...rows(30, 'no', EVEN.map((value) => value - 0.01)), ...stray];
    expect(failureOf(all, CITATIONS, 0.69)).toBe('a_costly_error');
    // The margin counts the error for the cutoffs near it.
    expect(failureOf(all, CITATIONS, 0.7 + MARGIN - 0.01)).toBe('a_costly_error');
    expect(failureOf(all, CITATIONS, 0.72)).toBe('a_costly_error');
    expect(failureOf(all, CITATIONS, 0.73)).toBeUndefined();
    const selection = select(all, CITATIONS);
    expect(selection.threshold).toBe(0.73);
    expect(selection.costly).toBe(0);
  });

  test('a type of two answers needs enough items of each answer', () => {
    const few = [...rows(40, 'yes', EVEN.map((value) => value + 0.3)), ...rows(MIN_OF_EACH_ANSWER - 1, 'no', EVEN.map((value) => value + 0.3))];
    expect(failureOf(few, CITATIONS, 0.6)).toBe('few_of_one_answer');
    expect(select(few, CITATIONS).status).toBe('not_calibrated');
    expect(select(few, CITATIONS).failures).toEqual(['few_of_one_answer']);
    const enough = [...rows(40, 'yes', EVEN.map((value) => value + 0.3)), ...rows(MIN_OF_EACH_ANSWER, 'no', EVEN.map((value) => value + 0.3))];
    expect(select(enough, CITATIONS).status).toBe('selected');
  });

  test('a rule of three answers and a rule of ratings have no condition of the answers', () => {
    const relations = rows(30, 'supports', EVEN.map((value) => value + 0.3), [], 'supports', 'claim_relation');
    expect(select(relations, RULES.claim_relation as Rule).status).toBe('selected');
    const ratings = Array.from({ length: 30 }, (_, index) => ({ id: `g${index}`, decisionType: 'gap_importance' as const, truth: '3', label: '3', constructed: false, given: '3', strength: 0.9, wrong: false }));
    expect(select(ratings, GAPS).status).toBe('selected');
  });

  test('the rule stops when the certain answers fall below the least number, and it reports the conditions that no cutoff met', () => {
    // Ten costly errors of a high strength, and fifteen right answers of a lower strength. No cutoff with enough certain answers is without an error.
    const all = [...rows(15, 'yes', EVEN.map((value) => value + 0.3)), ...rows(10, 'no', Array.from({ length: 10 }, () => 0.99), Array.from({ length: 10 }, (_, index) => index))];
    const selection = select(all, CITATIONS);
    expect(selection.status).toBe('not_calibrated');
    expect(selection.certain).toBe(25);
    expect(selection.costly).toBe(10);
    expect(selection.failures).toEqual(['many_errors']);
    // Nineteen right answers: fewer than the least number at each cutoff.
    const few = [...rows(10, 'yes', EVEN.map((value) => value + 0.3)), ...rows(9, 'no', EVEN.map((value) => value + 0.3))];
    const stopped = select(few, CITATIONS);
    expect(stopped.status).toBe('not_calibrated');
    expect(stopped.certain).toBe(19);
    expect(stopped.failures).toEqual([]);
  });

  test('the table of a cutoff names the numbers at it and the first condition that it does not meet', () => {
    // Ninety right answers of a strength of 0.95, and one costly error of a strength of 0.90.
    const all = [...rows(45, 'yes', Array.from({ length: 45 }, () => 0.95)), ...rows(45, 'no', Array.from({ length: 45 }, () => 0.95)), ...rows(1, 'no', [0.9], [0])];
    const table = tableOf(all, CITATIONS);
    expect(table[0]).toContain('cutoff | certain | wrong near the cutoff | costly near the cutoff');
    expect(table[1]).toMatch(/^0\.50 \| 91 \| 1 \| 1 \| .*% \| no \(a_costly_error\)$/);
    expect(table.at(-1)).toMatch(/^0\.95 \| 90 \| 0 \| 0 \| .*% \| yes$/);
  });

  test('the limit of the errors stops a cutoff that has many errors that cost little', () => {
    // Forty right answers and eight wrong answers of a low cost, all of the same strength. The share of errors is above the limit.
    const wrongAt = Array.from({ length: 8 }, (_, index) => index);
    const all = [...rows(8, 'yes', Array.from({ length: 8 }, () => 0.95), wrongAt), ...rows(32, 'no', Array.from({ length: 32 }, () => 0.95)), ...rows(12, 'yes', Array.from({ length: 12 }, () => 0.95))];
    expect(failureOf(all, CITATIONS, 0.9)).toBe('many_errors');
  });
});

describe('the two hands of a label', () => {
  const item = (label: Item['label'], label2?: Item['label']): Item => ({ id: 's01', decisionType: 'citation_entailment', statement: 'a', passage: 'b', label, ...(label2 === undefined ? {} : { label2 }) });

  test('an item with one label stands as that label gives it', () => {
    expect(standingOf(item('entailed'), CITATIONS)).toBe('confirmed');
    expect(standingOf(item('minor'), CITATIONS)).toBe('confirmed');
    expect(standingOf(item('unsure'), CITATIONS)).toBe('undecided');
  });

  test('an item with two labels is confirmed when the two give one answer', () => {
    expect(standingOf(item('entailed', 'minor'), CITATIONS)).toBe('confirmed');
    expect(standingOf(item('not_entailed', 'not_entailed'), CITATIONS)).toBe('confirmed');
    expect(standingOf(item('entailed', 'not_entailed'), CITATIONS)).toBe('unconfirmed');
    // One hand gives an answer and the other hand gives none.
    expect(standingOf(item('entailed', 'unsure'), CITATIONS)).toBe('unconfirmed');
    expect(standingOf(item('unsure', 'unsure'), CITATIONS)).toBe('undecided');
  });

  test('a rating is confirmed when the two levels are near, and not when they are far apart', () => {
    const gap = (label: Item['label'], label2: Item['label']): Item => ({ id: 'g01', decisionType: 'gap_importance' as const, question: 'a', covered: 'b', gap: 'c', label, label2 });
    expect(standingOf(gap(2, 3), GAPS)).toBe('confirmed');
    expect(standingOf(gap(2, 2 + LEVELS_OF_A_WRONG_RATING), GAPS)).toBe('unconfirmed');
    expect(standingOf(gap(2, 'unsure'), GAPS)).toBe('unconfirmed');
    expect(standingOf(gap('unsure', 'unsure'), GAPS)).toBe('undecided');
  });

  test('only the confirmed items that the file of the answers holds become rows, and the numbers count the other items', () => {
    const labels = set([item('entailed', 'entailed'), { ...item('entailed', 'not_entailed'), id: 's02' }, { ...item('entailed'), id: 's03' }, { ...item('unsure'), id: 's04' }, { ...item('not_entailed', 'not_entailed'), id: 's05' }]);
    const answers = { model: 'm', provider: 'perplexity' as const, date: '2026-12-10', pass: 1, answers: { s01: { noul: 0.9 }, s03: { noul: 0.2 } } satisfies Record<string, Answer> };
    const { rows: made, tallies } = assemble(labels, answers);
    expect(made.map((row) => [row.id, row.given, row.strength, row.wrong, row.constructed])).toEqual([
      ['s01', 'yes', 0.9, false, false],
      ['s03', 'no', 0.8, true, false],
    ]);
    expect(tallies.citation_entailment).toEqual({ labeled: 5, confirmed: 3, unconfirmed: 1, undecided: 1, unanswered: 1, second: 3, agreed: 2, byRule: 0, byRuleAgainstHands: 0 });
    // An item of a group that starts with `perturbed` is a copy of another item.
    const copy = { ...item('not_entailed', 'not_entailed'), id: 's06', group: 'perturbed_number' };
    const withCopy = { ...answers, answers: { ...answers.answers, s06: { noul: 0.1 } } };
    expect(assemble(set([...labels.items, copy]), withCopy).rows.map((row) => [row.id, row.constructed])).toEqual([
      ['s01', false],
      ['s03', false],
      ['s06', true],
    ]);
  });

  test('an item that a rule in code decides before the provider gives no row, and the numbers state the decision of the rule', () => {
    // The adapter sends a pair of duplicates to the provider only when the rule in code finds it plausible. The hands labeled each pair of the set.
    const pair = (id: string, first: string, second: string, label: string): Item => ({ id, decisionType: 'duplicate_finding', first, second, label, label2: label });
    const labels = set([
      pair('d01', 'The bridge opened in 1883', 'The bridge opened in 1883', 'duplicate'),
      pair('d02', 'The bridge opened in 1883', 'The bridge opened in 1884', 'distinct'),
      pair('d03', 'The bridge opened in 1883', 'Traffic began on the new crossing', 'duplicate'),
      pair('d04', 'The bridge opened in 1883', 'The bridge opened in 1883 after a long period of work', 'duplicate'),
    ]);
    const answers = { model: 'm', provider: 'perplexity' as const, date: '2026-12-10', pass: 1, answers: { d01: { noul: 0.9 }, d02: { noul: 0.2 }, d03: { noul: 0.9 }, d04: { noul: 0.9 } } satisfies Record<string, Answer> };
    const { rows: made, tallies } = assemble(labels, answers);
    // The rule decides the pair of one text, the pair of two numbers, and the pair of two texts with no word in common. It states `distinct` for the last one, and the hands state `duplicate`.
    expect(made.map((row) => row.id)).toEqual(['d04']);
    expect(tallies.duplicate_finding).toEqual({ labeled: 4, confirmed: 4, unconfirmed: 0, undecided: 0, unanswered: 0, second: 4, agreed: 4, byRule: 3, byRuleAgainstHands: 1 });
  });

  test('a rating is wrong when it is far from the level of either hand', () => {
    const gap: Item = { id: 'g01', decisionType: 'gap_importance', question: 'a', covered: 'b', gap: 'c', label: 2, label2: 3 };
    const answers = { model: 'm', provider: 'perplexity' as const, date: '2026-12-10', pass: 1, answers: { g01: { score: 3.6, confidence: 0.9 } } satisfies Record<string, Answer> };
    expect(assemble(set([gap]), answers).rows[0]!.wrong).toBe(true);
    answers.answers.g01 = { score: 2.6, confidence: 0.9 };
    expect(assemble(set([gap]), answers).rows[0]!.wrong).toBe(false);
  });

  test('the table by label shows how many items of each label get a certain answer and what that answer is', () => {
    const all = [...rows(3, 'yes', [0.95, 0.96, 0.7], [], 'entailed'), ...rows(2, 'yes', [0.97, 0.5], [], 'minor')];
    const lines = byLabel(all, 0.9);
    expect(lines).toEqual(['  entailed: 3 items, 2 certain (yes 2), 0 wrong', '  minor: 2 items, 1 certain (yes 1), 0 wrong']);
    const copy = { ...all[0]!, id: 's9', label: 'entailed', constructed: true };
    expect(byLabel([copy, all[1]!], 0.9)).toEqual(['  entailed: 1 items, 1 certain (yes 1), 0 wrong', '  entailed (a copy with one change): 1 items, 1 certain (yes 1), 0 wrong']);
  });

  test('a type with a label that the rule does not know gives no row, and a type without a rule gives no number', () => {
    const intent = { ...item('entailed'), id: 'i01', decisionType: 'intent' as const, text: 'a' };
    const answers = { model: 'm', provider: 'perplexity' as const, date: '2026-12-10', pass: 1, answers: {} };
    const assembled = assemble(set([intent]), answers);
    expect(assembled.rows).toEqual([]);
    expect(assembled.tallies.intent).toBeUndefined();
  });
});

// The files of the set are not in the repository, because they hold the text of the live runs. The tests that read them run on a machine that has the set.
const HAS_THE_SET = existsSync(LABELS_FILE);
const HAS_THE_BLOCKS = existsSync(BLOCKS_FILE);

describe.skipIf(!HAS_THE_SET)('the set and the calibration of the build', () => {
  // Bun runs the body of a block that it skips, so each test reads the files. A read in the body would stop the command.
  test('the set has unique ids and the text of the type of each item, and the file of the answers is valid', () => {
    const labels = readLabels();
    const answers = readAnswers(ANSWERS_OF_THE_CALIBRATION);
    expect(new Set(labels.items.map((item) => item.id)).size).toBe(labels.items.length);
    expect(answers.model).toBe(PERPLEXITY_DECIDER);
    expect(answers.provider).toBe('perplexity');
    // Each answer belongs to an item of the set.
    const ids = new Set(labels.items.map((item) => item.id));
    for (const id of Object.keys(answers.answers)) expect(ids.has(id)).toBe(true);
  });

  test('the file of the answers holds an answer for each confirmed item that the calibration reads, and it states the items without an answer', () => {
    // The hands labeled these confirmed items after the first pass, and a rule in code decides some pairs of duplicates before the provider. The README states the count. A replay of the set gives them an answer.
    const { tallies } = assemble(readLabels(), readAnswers(ANSWERS_OF_THE_CALIBRATION));
    const unanswered = Object.values(tallies).reduce((sum, tally) => sum + (tally?.unanswered ?? 0), 0);
    expect(unanswered).toBe(UNANSWERED_CONFIRMED_ITEMS);
  });

  test('each pair of dependence has the sources of the answer of its search, and they hold the pair', () => {
    const labels = readLabels();
    const blocks = readBlocks();
    for (const item of labels.items.filter((one) => one.decisionType === 'source_dependence')) {
      const block = blocks[item.id];
      expect(block).toBeDefined();
      const [first, second] = block!.pair;
      expect(block!.sources[first]!).toEqual({ title: item.firstTitle!, snippet: item.firstSnippet! });
      expect(block!.sources[second]!).toEqual({ title: item.secondTitle!, snippet: item.secondSnippet! });
      // An answer holds ten sources at the most, so its 45 pairs go in one request.
      expect(block!.sources.length).toBeLessThanOrEqual(10);
    }
  });

  test('the calibration of the build is the output of the rule on the stored answers', () => {
    const { calibration } = calibrate(readLabels(), readAnswers(ANSWERS_OF_THE_CALIBRATION));
    expect(calibration).toEqual(MEASURED_PERPLEXITY_CALIBRATION);
    const stored = JSON.parse(readFileSync(join(LABELS_FILE, '..', `${PERPLEXITY_DECIDER}.json`), 'utf8')) as unknown;
    expect(stored).toEqual(MEASURED_PERPLEXITY_CALIBRATION);
  });
});

describe('the replay tool', () => {
  const item = (id: string, decisionType: DecisionType, text: Record<string, string>): Item => ({ id, decisionType, label: 'entailed', ...text });

  interface Seen {
    readonly requests: Record<string, unknown>[];
    readonly questions: string[][];
  }

  /** A transport that answers each question of a request with the same shape as the endpoint of the provider. */
  function transport(state: Seen): (endpoint: string, init: RequestInit) => Promise<Response> {
    return async (_endpoint, init) => {
      const body = JSON.parse(String(init.body)) as { state: unknown; questions: Record<string, { type: string }> };
      state.requests.push(body.state as Record<string, unknown>);
      state.questions.push(Object.keys(body.questions));
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, question]) => [
          id,
          question.type === 'noul' ? { type: 'noul', noul: 0.9 } : question.type === 'choice' ? { type: 'choice', choice: 'supports', confidence: 0.9, probabilities: { supports: 0.9, contradicts: 0.05, insufficient: 0.05 } } : { type: 'score', score: 2.5, confidence: 0.9 },
        ]),
      );
      return new Response(JSON.stringify({ model: PERPLEXITY_DECIDER, answers, usage: { input_tokens: 100 } }), { status: 200, headers: { 'x-request-id': 'request_1' } });
    };
  }

  test('the requests hold the items as the worker sends them: citations and claims in batches, one source in one place, and two judgments of one call', () => {
    const items = [
      ...Array.from({ length: 51 }, (_, index) => item(`s${index}`, 'citation_entailment', { statement: 'a', passage: 'b' })),
      item('r1', 'claim_relation', { claim: 'a', passage: 'b' }),
      item('d1', 'duplicate_finding', { first: 'The bridge opened in 1883', second: 'The bridge opened in 1883 after a long period of work' }),
      item('v1', 'source_relevance', { question: 'q', title: 't', snippet: 'p' }),
      item('p1', 'primary_source_likelihood', { question: 'q', title: 't', snippet: 'p' }),
      item('v2', 'source_relevance', { question: 'q', title: 't2', snippet: 'p2' }),
      item('x1', 'source_dependence', { firstTitle: 'a', firstSnippet: 'b', secondTitle: 'c', secondSnippet: 'd' }),
      item('g1', 'gap_importance', { question: 'q', covered: 'c', gap: 'g' }),
      item('n1', 'expected_novelty', { question: 'q', covered: 'c', gap: 'g' }),
      item('a1', 'answer_relevance', { question: 'q', answer: 'x', evidence: 'e' }),
      item('c1', 'answer_correctness', { question: 'q', answer: 'x', evidence: 'e' }),
    ];
    const batches = batchesOf(items);
    expect(batches.map((batch) => `${batch.kind}:${batch.groups.length}`)).toEqual(['citations:50', 'citations:1', 'claims:1', 'duplicate:1', 'dependence:1', 'sources:2', 'gaps:1', 'screen:1']);
    expect(batches.filter((batch) => batch.kind === 'sources')[0]!.groups).toHaveLength(2);
  });

  test('the replay keeps one answer for each item of the types that it asked for', async () => {
    const items = [item('s1', 'citation_entailment', { statement: 'a', passage: 'b' }), item('v1', 'source_relevance', { question: 'q', title: 't', snippet: 'p' }), item('p1', 'primary_source_likelihood', { question: 'q', title: 't', snippet: 'p' }), item('g1', 'gap_importance', { question: 'q', covered: 'c', gap: 'g' }), item('n1', 'expected_novelty', { question: 'q', covered: 'c', gap: 'g' })];
    const state: Seen = { requests: [], questions: [] };
    const result = await replay(set(items), { model: PERPLEXITY_DECIDER, apiKey: 'key-of-the-test', fetch: transport(state) });
    expect(result.failures).toEqual([]);
    expect(Object.keys(result.answers).sort()).toEqual(['g1', 'n1', 'p1', 's1', 'v1']);
    expect(result.answers.s1).toEqual({ noul: 0.9 });
    expect(result.answers.g1).toEqual({ score: 2.5, confidence: 0.9 });
    expect(result.requests).toBe(3);
    expect(result.inputTokens).toBe(300);
    // The two judgments of one source and the two ratings of one gap come each from one request.
    expect(state.requests).toHaveLength(3);
    expect(state.questions).toEqual([['item_0_entailed'], ['item_0_relevance', 'item_0_primary_source'], ['gap_0_importance', 'gap_0_novelty']]);
    expect(estimateOf(result.batches).usd).toBeGreaterThan(0);
  });

  test('a request of the screening holds at most 50 statements, and at most the tokens of the worker, as the worker sends them', () => {
    // The limit of the tokens leaves the state of the request under the context that the adapter admits for a question.
    expect(STATEMENTS_PER_REQUEST).toBe(50);
    expect(SCREENING_REQUEST_TOKENS).toBe(24_000);
    const long = 'x'.repeat((SCREENING_REQUEST_TOKENS - 30) * 3);
    const batches = batchesOf([item('s1', 'citation_entailment', { statement: 'a', passage: long }), item('s2', 'citation_entailment', { statement: 'a', passage: long }), item('s3', 'citation_entailment', { statement: 'a', passage: 'b' })]);
    expect(batches.map((batch) => batch.groups.map(([one]) => one.id))).toEqual([['s1'], ['s2', 's3']]);
    expect(batches.filter((batch) => batch.kind === 'citations')).toHaveLength(2);
  });

  test('a copy does not go in the request that holds the statement from which it is a copy', () => {
    const statements = Array.from({ length: 49 }, (_, index) => item(`s${index + 1}`, 'citation_entailment', { statement: 'a', passage: 'b' }));
    const copy = (id: string, source: string): Item => ({ ...item(id, 'citation_entailment', { statement: 'a changed statement', passage: 'b' }), group: 'perturbed_number', source });
    const batches = batchesOf([...statements, copy('c1', 's1'), copy('c2', 's50')]);
    // The first request has room for one statement. The copy of `s1` goes in the second request, and the copy of a statement outside the first request fills the first.
    expect(batches.map((batch) => batch.groups.map(([one]) => one.id))).toEqual([[...statements.map((one) => one.id), 'c2'], ['c1']]);
  });

  test('a pair of duplicates that a rule in code decides does not go to the provider', () => {
    const batches = batchesOf([
      item('d1', 'duplicate_finding', { first: 'The bridge opened in 1883', second: 'The bridge opened in 1883' }),
      item('d2', 'duplicate_finding', { first: 'The bridge opened in 1883', second: 'The bridge opened in 1883 after a long period of work' }),
    ]);
    expect(batches.map((batch) => batch.groups.map(([one]) => one.id))).toEqual([['d2']]);
  });

  test('one request of dependence holds the sources of the answer of the search and each pair of them', async () => {
    const sources = Array.from({ length: 10 }, (_, index) => ({ title: `title ${index}`, snippet: `text ${index}` }));
    const dependence: Item = { id: 'x1', decisionType: 'source_dependence', firstTitle: 'title 3', firstSnippet: 'text 3', secondTitle: 'title 8', secondSnippet: 'text 8', label: 'no', label2: 'no' };
    const block: Block = { sources, pair: [3, 8] };
    const state: Seen = { requests: [], questions: [] };
    const result = await replay(set([dependence]), { model: PERPLEXITY_DECIDER, apiKey: 'key-of-the-test', blocks: { x1: block }, fetch: transport(state) });
    expect(result.failures).toEqual([]);
    expect(state.requests).toHaveLength(1);
    expect((state.requests[0]!.items as { title: string }[]).map((one) => one.title)).toEqual(sources.map((one) => one.title));
    expect(state.questions[0]).toHaveLength(45);
    expect(result.answers.x1).toMatchObject({ choice: 'dependent' });
    expect(result.requests).toBe(1);
  });

  test('the gaps of one run go in one request, and each text is cut as the worker cuts it', async () => {
    const long = 'q'.repeat(700);
    const gap = (id: string, decisionType: DecisionType, run: string, question: string): Item => ({ id, decisionType, run, question, covered: 'c', gap: 'g', label: 'yes' });
    const items = [gap('g1', 'gap_importance', 'run_1', long), gap('n1', 'expected_novelty', 'run_1', long), gap('g2', 'gap_importance', 'run_1', 'q'), gap('n2', 'expected_novelty', 'run_1', 'q'), gap('g3', 'gap_importance', 'run_2', 'q'), gap('n3', 'expected_novelty', 'run_2', 'q')];
    expect(batchesOf(items).map((batch) => `${batch.kind}:${batch.groups.length}`)).toEqual(['gaps:2', 'gaps:1']);
    const state: Seen = { requests: [], questions: [] };
    const result = await replay(set(items), { model: PERPLEXITY_DECIDER, apiKey: 'key-of-the-test', fetch: transport(state) });
    expect(result.failures).toEqual([]);
    expect(state.requests).toHaveLength(2);
    expect(state.questions).toEqual([['gap_0_importance', 'gap_0_novelty', 'gap_1_importance', 'gap_1_novelty'], ['gap_0_importance', 'gap_0_novelty']]);
    // The worker reads at most 600 code points of the question and of the gap.
    expect((state.requests[0]!.gaps as { question: string }[]).map((one) => one.question.length)).toEqual([600, 1]);
    expect(Object.keys(result.answers).sort()).toEqual(['g1', 'g2', 'g3', 'n1', 'n2', 'n3']);
  });

  test.skipIf(!HAS_THE_SET || !HAS_THE_BLOCKS)('a replay of the whole set with a stub refuses no request and answers each item that reaches the provider', async () => {
    const labels = readLabels();
    const state: Seen = { requests: [], questions: [] };
    const result = await replay(labels, { model: PERPLEXITY_DECIDER, apiKey: 'key-of-the-test', rateLimiter: createRateLimiter(1_000_000, 1_000), fetch: transport(state) });
    expect(result.failures).toEqual([]);
    const reaching = labels.items.filter((item) => ruleJudgmentOf(item) === undefined);
    expect(Object.keys(result.answers).sort()).toEqual(reaching.map((item) => item.id).sort());
    expect(result.requests).toBe(result.batches.length);
    // The adapter sent each request: the estimate of its tokens stayed in the context of the model.
    expect(state.requests).toHaveLength(result.requests);
  });

  test('a request that fails names the items and the replay writes no answer for them', async () => {
    const items = [item('s1', 'citation_entailment', { statement: 'a', passage: 'b' }), item('s2', 'citation_entailment', { statement: 'a', passage: 'b' })];
    const result = await replay(set(items), { model: PERPLEXITY_DECIDER, apiKey: 'key-of-the-test', fetch: async () => new Response('{}', { status: 500 }) });
    expect(result.answers).toEqual({});
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('citations s1, s2');
    expect(result.requests).toBe(1);
  });

  /** Runs the command on one item, in a directory of its own. */
  async function command(argv: readonly string[], io: { apiKey?: string; fetch?: (endpoint: string, init: RequestInit) => Promise<Response> } = {}): Promise<{ code: number; lines: string[]; files: string[] }> {
    const lines: string[] = [];
    const answersDir = mkdtempSync(join(tmpdir(), 'calibration-replay-'));
    const items = [item('s1', 'citation_entailment', { statement: 'a', passage: 'b' })];
    try {
      const code = await main(argv, { labels: set(items), answersDir, apiKey: 'key-of-the-test', date: '2026-12-10', fetch: transport({ requests: [], questions: [] }), log: (line) => lines.push(line), ...io });
      return { code, lines, files: existsSync(answersDir) ? [...new Bun.Glob('*.json').scanSync({ cwd: answersDir, onlyFiles: true })] : [] };
    } finally {
      rmSync(answersDir, { recursive: true, force: true });
    }
  }

  test('with `--plan` the command prints the estimate and sends nothing', async () => {
    const { code, lines, files } = await command(['--pass', '2', '--plan'], { fetch: async () => { throw new Error('The plan must send no request.'); } });
    expect(code).toBe(0);
    expect(files).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('1 items in 1 requests (citation_entailment)');
  });

  test('the command writes the file of a pass in the form that the calibrator reads', async () => {
    const answersDir = mkdtempSync(join(tmpdir(), 'calibration-replay-'));
    try {
      const code = await main(['--pass', '2'], { labels: set([item('s1', 'citation_entailment', { statement: 'a', passage: 'b' })]), answersDir, apiKey: 'key-of-the-test', date: '2026-12-10', fetch: transport({ requests: [], questions: [] }), log: () => undefined });
      expect(code).toBe(0);
      const file = readAnswers(join(answersDir, `${PERPLEXITY_DECIDER}.pass-2.json`));
      expect(file.pass).toBe(2);
      expect(file.date).toBe('2026-12-10');
      expect(file.answers).toEqual({ s1: { noul: 0.9 } });
    } finally {
      rmSync(answersDir, { recursive: true, force: true });
    }
  });

  test('the command refuses to write over the file of a pass that is there', async () => {
    const answersDir = mkdtempSync(join(tmpdir(), 'calibration-replay-'));
    try {
      const io = { labels: set([item('s1', 'citation_entailment', { statement: 'a', passage: 'b' })]), answersDir, apiKey: 'key-of-the-test', date: '2026-12-10', log: () => undefined };
      expect(await main(['--pass', '1'], { ...io, fetch: transport({ requests: [], questions: [] }) })).toBe(0);
      const lines: string[] = [];
      const code = await main(['--pass', '1'], { ...io, fetch: async (): Promise<Response> => { throw new Error('The command must send no request.'); }, log: (line) => lines.push(line) });
      expect(code).toBe(1);
      expect(lines.at(-1)).toContain('is in the directory');
    } finally {
      rmSync(answersDir, { recursive: true, force: true });
    }
  });

  test('without a key, above the limit, or with a request that failed, the command writes nothing and exits with 1', async () => {
    const noKey = await command(['--pass', '2'], { apiKey: undefined });
    expect(noKey.code).toBe(1);
    expect(noKey.lines.at(-1)).toContain('PERPLEXITY_API_KEY');
    expect(noKey.files).toEqual([]);

    const aboveLimit = await command(['--pass', '2', '--max-usd', '0']);
    expect(aboveLimit.code).toBe(1);
    expect(aboveLimit.lines.at(-1)).toContain('above the limit');
    expect(aboveLimit.files).toEqual([]);

    const failed = await command(['--pass', '2'], { fetch: async () => new Response('{}', { status: 500 }) });
    expect(failed.code).toBe(1);
    expect(failed.lines.at(-1)).toContain('writes no file');
    expect(failed.files).toEqual([]);

    const usage = await command(['--pass', '0']);
    expect(usage.code).toBe(1);
    expect(usage.lines.at(-1)).toContain('Usage');
  });
});
