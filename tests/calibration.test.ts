import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GAP_IMPORTANCE_LEVELS, DECISION_TYPES } from '../src/providers/decisions/types';
import { skippedGap } from '../src/providers/index';
import { CALIBRATED_JEV_CALIBRATION, JevCalibrationSchema } from '../src/providers/jev/contract';
import { createJevDecisionProvider } from '../src/providers/jev';
import { gapValue } from '../src/worker/followup';
import type { AnswersFile } from '../eval/calibration/answers';
import { BASELINE, confirm, gapWeightOf, intervalOf, isWrong, measureAt, rowsOf, select, type Row } from '../eval/calibration/analysis';
import { calibrate, calibrationOf, type Results } from '../eval/calibration/calibrate';
import { SET_FILE, buildSet, readSet } from '../eval/calibration/build-set';
import { BACKTICK_METHODS, dryTransport, measure } from '../eval/calibration/measure';
import { TYPES_OF, digestOfSet } from '../eval/calibration/set';

const ROOT = join(import.meta.dir, '..');
const CALIBRATION = join(ROOT, 'eval', 'calibration');
const VERSION = 'jev-1.14.0';
const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

function row(id: string, given: string | number | null, label: string | number, strength?: number): Row {
  return { id, decisionType: 'source_relevance', group: id, slot: 0, purpose: 'calibration', label, given, strength, concentration: undefined, screened: false, rule: undefined };
}

/** A dry pass with the cache of the datasets hidden: `HOME` and `XDG_CACHE_HOME` point to an empty directory. */
async function dryPassWithoutDatasets(): Promise<AnswersFile> {
  const home = process.env.HOME;
  const xdg = process.env.XDG_CACHE_HOME;
  const empty = mkdtempSync(join(tmpdir(), 't035-'));
  process.env.HOME = empty;
  process.env.XDG_CACHE_HOME = empty;
  try {
    return await measure({ pass: 1, form: 'adapter', transport: dryTransport });
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (xdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = xdg;
    rmSync(empty, { recursive: true, force: true });
  }
}

test('the selection takes the smallest threshold with 20 certain answers and at most 5 percent of errors', () => {
  const strong = Array.from({ length: 22 }, (_, index) => row(`right-${index}`, 'yes', 'yes', 0.9));
  const weak = Array.from({ length: 2 }, (_, index) => row(`weak-${index}`, 'yes', 'yes', 0.4));
  // At 0.60 and below, 2 of 24 certain answers are wrong (40 > 24). At 0.65, 1 of 23 is wrong.
  expect(select([...strong, row('wrong-strong', 'yes', 'no', 0.9), row('wrong-middle', 'yes', 'no', 0.6), ...weak])).toEqual({ status: 'selected', threshold: 0.65, certain: 23, errors: 1 });
  // One error among 20 is admissible, and two are not.
  const twenty = [...strong.slice(0, 19), row('wrong-strong', 'yes', 'no', 0.9)];
  expect(select(twenty)).toEqual({ status: 'selected', threshold: 0.5, certain: 20, errors: 1 });
  expect(select([...strong.slice(0, 18), row('wrong-a', 'yes', 'no', 0.9), row('wrong-b', 'yes', 'no', 0.9)])).toEqual({ status: 'not_calibrated' });
  expect(select(strong.slice(0, 19))).toEqual({ status: 'not_calibrated' });
});

test('pass 2 confirms a threshold only with 20 certain answers and at most 5 percent of errors', () => {
  const good = Array.from({ length: 30 }, (_, index) => row(`good-${index}`, 'yes', 'yes', 0.8));
  const selection = select(good);
  expect(selection).toEqual({ status: 'selected', threshold: 0.5, certain: 30, errors: 0 });
  expect(confirm(good, selection)).toEqual({ status: 'confirmed', threshold: 0.5, certain: 30, errors: 0 });
  // Two errors among 30: 40 > 30.
  const two = good.map((entry, index) => (index < 2 ? { ...entry, label: 'no' } : entry));
  expect(confirm(two, selection)).toEqual({ status: 'not_confirmed', threshold: 0.5, certain: 30, errors: 2 });
  expect(confirm(good.slice(0, 19), selection)).toEqual({ status: 'not_confirmed', threshold: 0.5, certain: 19, errors: 0 });
  expect(confirm(good, { status: 'not_calibrated' })).toEqual({ status: 'not_tested' });
});

test('the interval of Clopper–Pearson agrees with the exact tails of the binomial law', () => {
  // A search on the binomial tails with exact coefficients gives these values.
  expect(intervalOf(5, 100)).toEqual({ low: 0.0164, high: 0.1128 });
  expect(intervalOf(1, 24)).toEqual({ low: 0.0011, high: 0.2112 });
  expect(intervalOf(0, 33)).toEqual({ low: 0, high: 0.1058 });
  expect(intervalOf(3, 40)).toEqual({ low: 0.0157, high: 0.2039 });
  expect(intervalOf(2, 2)).toEqual({ low: 0.1581, high: 1 });
  expect(intervalOf(7, 60)).toEqual({ low: 0.0482, high: 0.2257 });
  expect(intervalOf(0, 0)).toBeUndefined();
});

test('a rating is wrong at 1.5 levels from its label or more, and a choice is wrong when its label differs', () => {
  const rating = (given: number | null, label: number): Row => ({ ...row('rating', given, label, 0.9), decisionType: 'gap_importance' });
  expect([isWrong(rating(3.49, 2)), isWrong(rating(3.5, 2)), isWrong(rating(null, 2)), isWrong(row('choice', 'no', 'yes', 0.9)), isWrong(row('choice', 'yes', 'yes', 0.9))])
    .toEqual([false, true, false, true, false]);
});

test('the numbers at a threshold give the coverage, the errors, the recall by class and the answers without support that the code accepts', () => {
  const rows = [
    row('a', 'supports', 'supports', 0.9),
    row('b', 'supports', 'insufficient', 0.9),
    row('c', 'contradicts', 'supports', 0.6),
    row('d', 'supports', 'contradicts', 0.6),
  ].map((entry) => ({ ...entry, decisionType: 'claim_relation' as const }));
  const at = measureAt(rows, BASELINE);
  expect(at.coverage).toEqual({ count: 2, of: 4, share: 0.5 });
  expect(at.errorsAmongCertain).toEqual({ errors: 1, certain: 2, share: 0.5, interval: { low: 0.0126, high: 0.9874 } });
  expect(at.errorsAmongAll).toEqual({ count: 3, of: 4, share: 0.75 });
  expect(at.recall).toEqual({ contradicts: { count: 0, of: 1, share: 0 }, insufficient: { count: 0, of: 1, share: 0 }, supports: { count: 1, of: 2, share: 0.5 } });
  expect([at.minRecall, at.unsupportedAccepted]).toEqual([0, { count: 1, of: 2, share: 0.5 }]);
  // Without a threshold, each answer is uncertain and the code accepts none.
  const none = measureAt(rows, null);
  expect([none.coverage.count, none.errorsAmongCertain.errors, none.errorsAmongCertain.interval, none.unsupportedAccepted?.count, none.minRecall]).toEqual([0, 0, null, 0, 0]);
});

test('the gap weight reads the code of the ranking: a certain rating moves the rule by a quarter of its confidence, and an uncertain rating by a tenth', () => {
  const gap = { id: 'gap', text: '', version: '', importance: 3, state: 'missing' as const };
  const rating = (uncertain: boolean) => ({ decision: { label: 'score', score: 0.25, uncertain }, level: 1, levels: GAP_IMPORTANCE_LEVELS, confidence: 0.8 });
  const value = (uncertain: boolean): number => gapValue(gap, { ...skippedGap(), importance: rating(uncertain) }).importance;
  expect(value(false)).toBeCloseTo(0.85, 12);
  expect(value(true)).toBeCloseTo(0.94, 12);
  const gapRow = (id: string, strength: number): Row => ({
    id,
    decisionType: 'gap_importance',
    group: 'gaps',
    slot: Number(id),
    purpose: 'calibration',
    label: 2,
    given: 1,
    strength,
    concentration: 0.8,
    screened: false,
    rule: { planImportance: 3, state: 'missing', from: 'test' },
  });
  const weight = gapWeightOf([gapRow('0', 0.9), gapRow('1', 0.5)], { importance: BASELINE, novelty: BASELINE });
  // One item of a class is below the limit of 10, so each weight stays.
  expect(weight.certain).toMatchObject({ tuples: 1, influential: 1, proposed: 0.25, fitted: 0.8333, replace: false });
  expect(weight.uncertain).toMatchObject({ tuples: 1, influential: 1, proposed: 0.1, replace: false });
  expect(weight.decision).toBe('keep');
});

test('the set of the file is the set that the label files build, and each answer of a dry pass has its label or its exclusion', async () => {
  const built = buildSet();
  const file = readSet();
  expect(digestOfSet(file)).toBe(digestOfSet(built));
  for (const decisionType of DECISION_TYPES) expect(file.items.some((item) => item.decisionType === decisionType)).toBe(true);
  for (const item of file.items) expect([item.rationale.length > 0, item.provenance.from.length > 0]).toEqual([true, true]);
  for (const entry of file.excluded) expect(entry.reason.length > 0).toBe(true);
  // The dry pass hides the cache of the datasets. The measurement then refuses each group by reference: it sends no
  // question whose text it cannot check.
  const pass = await dryPassWithoutDatasets();
  const refused = file.groups.filter(({ reference }) => reference !== undefined).map(({ id }) => id).sort();
  const failed = pass.groups.filter(({ error }) => error !== undefined);
  expect(failed.map(({ id }) => id).sort()).toEqual(refused);
  for (const { error } of failed) expect(error?.message).toContain('The cache of the datasets has no text');
  // `rowsOf` throws when an answer has no label and no exclusion.
  const rows = rowsOf(file, pass);
  const unanswered = [...file.items, ...file.excluded].filter(({ group }) => refused.includes(group)).length;
  expect(pass.groups.reduce((sum, { answers }) => sum + answers.length, 0)).toBe(file.items.length + file.excluded.length - unanswered);
  // Each decision type has answers. `classification` also has groups that are not by reference.
  expect([...new Set(rows.map(({ decisionType }) => decisionType))].sort()).toEqual([...DECISION_TYPES].sort());
});

test('the stored calibration is the value that the stored results give, each pass answers each item of its groups, and the results name the rule and the set of the repository', () => {
  const results = JSON.parse(readFileSync(join(CALIBRATION, 'results', `${VERSION}.json`), 'utf8')) as Results;
  const value = JevCalibrationSchema.parse(calibrationOf(results));
  expect([value.providerId, value.modelId, value.version]).toEqual(['jev', 'jev-latest', VERSION]);
  expect(readFileSync(join(CALIBRATION, `${VERSION}.json`), 'utf8')).toBe(`${JSON.stringify(value, null, 2)}\n`);
  // The adapter uses the stored calibration when a caller states none.
  expect(createJevDecisionProvider({ apiKey: 'k'.repeat(16) }).calibration).toEqual(value);
  expect(CALIBRATED_JEV_CALIBRATION).toEqual(value);
  for (const decisionType of DECISION_TYPES) {
    const { selection, confirmation, threshold } = results.types[decisionType];
    expect(value.thresholds[decisionType]).toBe(threshold ?? undefined);
    expect(threshold).toBe(confirmation.status === 'confirmed' && selection.status === 'selected' ? selection.threshold : null);
  }
  expect(results.preregistration.sha256).toBe(sha256(join(CALIBRATION, 'preregistration.md')));
  expect(results.preregistration.analysis.sha256).toBe(sha256(join(CALIBRATION, 'analysis.ts')));
  expect([results.set.sha256, results.set.digest]).toEqual([sha256(SET_FILE), digestOfSet(readSet())]);
  const set = readSet();
  const methods = new Map(set.groups.map((group) => [group.id, group.method] as const));
  for (const answers of results.answers) {
    expect(sha256(join(ROOT, answers.file))).toBe(answers.sha256);
    // Each pass gives one answer to each item and to each exclusion of the groups of its form.
    const forms: readonly string[] = answers.form === 'adapter' ? Object.keys(TYPES_OF) : BACKTICK_METHODS;
    const expected = [...set.items, ...set.excluded].filter(({ group }) => forms.includes(methods.get(group)!)).map(({ id }) => id).sort();
    const file = JSON.parse(readFileSync(join(ROOT, answers.file), 'utf8')) as AnswersFile;
    expect(file.groups.flatMap(({ answers: given }) => given.map(({ id }) => id)).sort()).toEqual(expected);
  }
});

test('the stored results are the results that the rule of the tree gives on the stored answers', () => {
  const stored = readFileSync(join(CALIBRATION, 'results', `${VERSION}.json`), 'utf8');
  const { disclosure } = JSON.parse(stored) as Results;
  expect(`${JSON.stringify(calibrate(VERSION, disclosure), null, 1)}\n`).toBe(stored);
});

test('a decision type has a threshold in the value only when pass 2 confirms the threshold of pass 1', () => {
  const directory = mkdtempSync(join(tmpdir(), 't035-answers-'));
  for (const name of [`jev-1.14.0.pass-1.json`, `jev-1.14.0.backticks.pass-1.json`, `jev-1.14.0.backticks.pass-2.json`]) {
    copyFileSync(join(CALIBRATION, 'answers', name), join(directory, name));
  }
  // A copy of pass 2 with two changes: the provider gives the wrong label `no` with a high strength to 20 sources labeled
  // `yes` that it answered right, and it states no strength for the intent.
  interface EditableAnswer {
    id: string;
    decisionType: string;
    label: string | number | null;
    strength?: number;
  }
  const second = JSON.parse(readFileSync(join(CALIBRATION, 'answers', `jev-1.14.0.pass-2.json`), 'utf8')) as { groups: { purpose: string; answers: EditableAnswer[] }[] };
  const labeledYes = new Set(readSet().items.filter(({ decisionType, label }) => decisionType === 'source_relevance' && label === 'yes').map(({ id }) => id));
  let flipped = 0;
  let weakened = 0;
  for (const group of second.groups) {
    for (const answer of group.answers) {
      if (group.purpose === 'calibration' && labeledYes.has(answer.id) && answer.label === 'yes' && (answer.strength ?? 0) >= 0.6 && flipped < 20) {
        answer.label = 'no';
        answer.strength = 0.99;
        flipped += 1;
      }
      if (answer.decisionType === 'intent') {
        delete answer.strength;
        weakened += 1;
      }
    }
  }
  expect([flipped, weakened > 0]).toEqual([20, true]);
  writeFileSync(join(directory, `jev-1.14.0.pass-2.json`), JSON.stringify(second));
  try {
    const results = calibrate(VERSION, '', directory);
    // Pass 2 had 124 certain answers with 4 errors. The 20 changes make 24 errors: 24 × 20 > 124.
    expect([results.types.source_relevance.selection.status, results.types.source_relevance.confirmation]).toEqual(['selected', { status: 'not_confirmed', threshold: 0.6, certain: 124, errors: 24 }]);
    expect(results.types.intent.confirmation).toEqual({ status: 'not_confirmed', threshold: 0.95, certain: 0, errors: 0 });
    const value = JevCalibrationSchema.parse(calibrationOf(results));
    // The five other confirmed types keep their threshold, in the order of `DECISION_TYPES`.
    expect(Object.keys(value.thresholds)).toEqual(['claim_relation', 'duplicate_finding', 'answer_relevance', 'answer_correctness', 'citation_entailment']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
