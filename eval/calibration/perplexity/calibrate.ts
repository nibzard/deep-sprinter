// ABOUTME: Selects the cutoff of each decision type for one Perplexity decider from the hand labels and the answers of one pass, by the rule of the README.
// ABOUTME: Usage: bun calibrate.ts [ANSWERS_FILE] [--write]. It reads files only. With `--write`, it stores the calibration next to the labels.
import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { CalibrationSettings } from '../../../src/research/runs/index';
import type { DecisionType } from '../../../src/providers/decisions/types';
import { ANSWERS_OF_THE_CALIBRATION, DIRECTORY, LABELS_FILE, isACopy, readAnswers, readLabels, ruleJudgmentOf, type AnswersFile, type Item, type Labels } from './set';

/** The cutoffs that the rule examines, from 0.50 to 0.99. */
export const GRID: readonly number[] = Object.freeze(Array.from({ length: 50 }, (_, index) => (50 + index) / 100));
/** A cutoff needs this number of certain answers in the set, or the set is too small to state its rate of errors. */
export const MIN_CERTAIN = 20;
/**
 * The largest share of the wrong certain answers that a cutoff admits. The rule compares it with the upper limit of
 * Wilson at 95 percent on one side, so that a small set does not pass on a count of zero errors.
 */
export const MAX_WRONG_RATE = 0.1;
/** The number of the normal distribution at 95 percent on one side. */
const Z = 1.645;
/**
 * The answers of the model to one request can differ in the second decimal place. The rule counts an error that is this
 * near to a cutoff as an error of the cutoff, so that the move of an answer cannot turn it into a certain error.
 */
export const MARGIN = 0.02;
/** A type of two answers needs this number of confirmed items of each answer, or the set cannot show that the cutoff tells the two apart. */
export const MIN_OF_EACH_ANSWER = 10;
// A comparison of two numbers of two decimals can differ in the sixteenth digit.
const EPSILON = 1e-9;

/**
 * The rule of one decision type. `truth` gives the label of a hand as the answer that it makes right: a label with no
 * answer, such as `unsure`, leaves the item out. `costly` names the answers whose error changes what a report states
 * without a further check. A rule with no costly answer counts each error the same.
 */
export interface Rule {
  readonly truth: Readonly<Record<string, string | undefined>>;
  readonly costly: readonly string[];
}

export const RULES: Readonly<Partial<Record<DecisionType, Rule>>> = Object.freeze({
  // A statement with a small lacking part is acceptable in a report: one small part is absent or the scope is slightly
  // off, and a reader accepts the statement. The rule counts the label `minor` with `entailed`. The reading of the
  // label `minor` is a decision of the product. The README of the set states the reading of the research model.
  citation_entailment: { truth: { entailed: 'yes', minor: 'yes', not_entailed: 'no', unsure: undefined }, costly: ['yes'] },
  // A certain `supports` counts the passage as a corroboration of the claim, and a certain `contradicts` marks the claim
  // as contradicted.
  claim_relation: { truth: { supports: 'supports', minor: 'supports', insufficient: 'insufficient', contradicts: 'contradicts', unsure: undefined }, costly: ['supports', 'contradicts'] },
  // A certain `duplicate` merges two statements of the report into one finding.
  duplicate_finding: { truth: { duplicate: 'yes', distinct: 'no', unsure: undefined }, costly: ['yes'] },
  // A certain `yes` of the relevance of a source keeps the source out of the checks of the verification.
  source_relevance: { truth: { yes: 'yes', no: 'no', unsure: undefined }, costly: ['yes'] },
  // A certain `yes` puts a source in the tier `primary` of the ranking.
  primary_source_likelihood: { truth: { yes: 'yes', no: 'no', unsure: undefined }, costly: ['yes'] },
  // A certain `dependent` joins two sources into one independence group, and a certain `independent` keeps two copies
  // of one report apart. Each error moves the count of the independent sources, so each has the same cost. The hands
  // answer the question of one origin with `yes` or `no`.
  source_dependence: { truth: { yes: 'dependent', no: 'independent', unsure: undefined }, costly: [] },
  // A certain `yes` of the screening of an answer spares the check of the research model.
  answer_relevance: { truth: { yes: 'yes', no: 'no', unsure: undefined }, costly: ['yes'] },
  answer_correctness: { truth: { yes: 'yes', no: 'no', unsure: undefined }, costly: ['yes'] },
  // A rating is wrong at 1.5 levels from its label or more. Its error changes the order of the follow-ups only.
  gap_importance: { truth: { '0': '0', '1': '1', '2': '2', '3': '3', '4': '4', unsure: undefined }, costly: [] },
  expected_novelty: { truth: { '0': '0', '1': '1', '2': '2', '3': '3', '4': '4', unsure: undefined }, costly: [] },
});

/** The distance of a rating from its label at which the rating is wrong. */
export const LEVELS_OF_A_WRONG_RATING = 1.5;

/** The answer that the judgment of a rule in code gives, in the words of the rule of the calibration. */
const ANSWER_OF_A_RULE: Readonly<Record<string, string>> = Object.freeze({ duplicate: 'yes', distinct: 'no', dependent: 'dependent', independent: 'independent' });

/** How the hands of an item stand. Only a confirmed item counts for a cutoff. */
export type Standing = 'confirmed' | 'unconfirmed' | 'undecided';

/**
 * The standing of the hands of an item. An item with one label stands as that label gives it. An item with two labels
 * is confirmed when the two give one answer. A rating is confirmed when the two labels are less than
 * `LEVELS_OF_A_WRONG_RATING` apart.
 */
export function standingOf(item: Item, rule: Rule): Standing {
  const first = rule.truth[String(item.label)];
  if (item.label2 === undefined) return first === undefined ? 'undecided' : 'confirmed';
  const second = rule.truth[String(item.label2)];
  if (typeof item.label === 'number' && typeof item.label2 === 'number') {
    if (first === undefined && second === undefined) return 'undecided';
    if (first === undefined || second === undefined) return 'unconfirmed';
    return Math.abs(item.label - item.label2) < LEVELS_OF_A_WRONG_RATING ? 'confirmed' : 'unconfirmed';
  }
  if (first === undefined && second === undefined) return 'undecided';
  return first !== undefined && first === second ? 'confirmed' : 'unconfirmed';
}

/** The numbers of the items of one type. */
export interface Tally {
  readonly labeled: number;
  /** The items whose hands give one answer. */
  readonly confirmed: number;
  /** The items whose hands do not give one answer: they disagree, or one hand gives no answer. */
  readonly unconfirmed: number;
  /** The items of which each hand gives no answer. */
  readonly undecided: number;
  /** The confirmed items that reach the provider and that the file of the answers does not hold. */
  readonly unanswered: number;
  /** The items that a rule in code decides before the provider. They give no row, and no cutoff reads them. */
  readonly byRule: number;
  /** The items of `byRule` whose two hands confirm an answer that differs from the decision of the rule. */
  readonly byRuleAgainstHands: number;
  /** The items with the label of a second hand. */
  readonly second: number;
  /** The items with the label of a second hand that the two hands confirm. */
  readonly agreed: number;
}

/** One confirmed and answered item with the answer of one model. */
export interface Row {
  readonly id: string;
  readonly decisionType: DecisionType;
  /** The label of the first hand, as the rule reads it: an answer, or the number of a level. */
  readonly truth: string;
  /** The label of the first hand. */
  readonly label: string;
  /** `true` when the item is a copy of another item with one change in its text. Two blind hands confirmed its label again. */
  readonly constructed: boolean;
  /** The answer of the model, in the words of the rule. */
  readonly given: string;
  /** The probability of the answer: of `yes` or of `no` for a noul, of the label for a choice, and the `confidence` for a rating. */
  readonly strength: number;
  /** `true` when the answer differs from the label of a hand. */
  readonly wrong: boolean;
}

export interface Assembled {
  readonly rows: Row[];
  readonly tallies: Partial<Record<DecisionType, Tally>>;
}

/**
 * The confirmed items of the set that reach the provider and that the file of the answers holds, and the numbers of the
 * items of each type that has a rule. A confirmed item without an answer is not a row: the file of the answers does not
 * hold it, and the set can hold items before a pass. An item that a rule in code decides is not a row, because the
 * provider never reads it. The types of an intent have no rule, because the worker reads the label of an intent and no
 * flag of its judgment.
 */
export function assemble(labels: Labels, answers: AnswersFile): Assembled {
  const rows: Row[] = [];
  const tallies: Partial<Record<DecisionType, Tally>> = {};
  for (const item of labels.items) {
    const rule = RULES[item.decisionType];
    if (rule === undefined) continue;
    const standing = standingOf(item, rule);
    const hasSecond = item.label2 !== undefined;
    const tally = (tallies[item.decisionType] ??= { labeled: 0, confirmed: 0, unconfirmed: 0, undecided: 0, unanswered: 0, byRule: 0, byRuleAgainstHands: 0, second: 0, agreed: 0 });
    const byRule = ruleJudgmentOf(item);
    tallies[item.decisionType] = {
      labeled: tally.labeled + 1,
      confirmed: tally.confirmed + (standing === 'confirmed' ? 1 : 0),
      unconfirmed: tally.unconfirmed + (standing === 'unconfirmed' ? 1 : 0),
      undecided: tally.undecided + (standing === 'undecided' ? 1 : 0),
      unanswered: tally.unanswered,
      byRule: tally.byRule + (byRule === undefined ? 0 : 1),
      byRuleAgainstHands: tally.byRuleAgainstHands + (byRule !== undefined && standing === 'confirmed' && ANSWER_OF_A_RULE[byRule.decision.label] !== rule.truth[String(item.label)] ? 1 : 0),
      second: tally.second + (hasSecond ? 1 : 0),
      agreed: tally.agreed + (hasSecond && standing === 'confirmed' ? 1 : 0),
    };
    // The provider never reads an item that a rule in code decides, so no cutoff reads it.
    if (byRule !== undefined) continue;
    if (standing !== 'confirmed') continue;
    const answer = answers.answers[item.id];
    if (answer === undefined) {
      tallies[item.decisionType] = { ...tallies[item.decisionType]!, unanswered: tally.unanswered + 1 };
      continue;
    }
    const base = { id: item.id, decisionType: item.decisionType, truth: rule.truth[String(item.label)]!, label: String(item.label), constructed: isACopy(item) };
    if ('noul' in answer) {
      const given = answer.noul >= 0.5 ? 'yes' : 'no';
      rows.push({ ...base, given, strength: Math.max(answer.noul, 1 - answer.noul), wrong: given !== base.truth });
    } else if ('choice' in answer) {
      const strength = answer.probabilities[answer.choice];
      if (strength === undefined) throw new Error(`The answer of the item "${item.id}" states no probability for its label "${answer.choice}".`);
      rows.push({ ...base, given: answer.choice, strength, wrong: answer.choice !== base.truth });
    } else {
      // A rating is wrong when it is far from the label of either hand.
      if (typeof item.label !== 'number') throw new Error(`The item "${item.id}" has a rating as its answer and the label "${item.label}".`);
      const far = (level: number): boolean => Math.abs(answer.score - level) >= LEVELS_OF_A_WRONG_RATING;
      const second = typeof item.label2 === 'number' ? item.label2 : item.label;
      rows.push({ ...base, given: String(Math.round(answer.score)), strength: answer.confidence, wrong: far(item.label) || far(second) });
    }
  }
  return { rows, tallies };
}

function isCostly(row: Row, rule: Rule): boolean {
  return row.wrong && rule.costly.includes(row.given);
}

/** The answers that the rule knows, without those that give no answer. */
function answersOf(rule: Rule): string[] {
  return [...new Set(Object.values(rule.truth).filter((truth): truth is string => truth !== undefined))];
}

/** `true` when a type of two answers has `MIN_OF_EACH_ANSWER` rows of each. A type of one answer, of three or more, and a rating has no condition. */
export function hasEachAnswer(rows: readonly Row[], rule: Rule): boolean {
  const answers = answersOf(rule);
  if (answers.length !== 2) return true;
  return answers.every((answer) => rows.filter((row) => row.truth === answer).length >= MIN_OF_EACH_ANSWER);
}

/** The numbers of one cutoff. `certain` counts at the cutoff. `wrong` and `costly` count at the cutoff less the margin. */
export function countsAt(rows: readonly Row[], rule: Rule, cutoff: number): { readonly certain: number; readonly wrong: number; readonly costly: number } {
  return {
    certain: rows.filter((row) => row.strength >= cutoff - EPSILON).length,
    wrong: rows.filter((row) => row.wrong && row.strength >= cutoff - MARGIN - EPSILON).length,
    costly: rows.filter((row) => isCostly(row, rule) && row.strength >= cutoff - MARGIN - EPSILON).length,
  };
}

/** The upper limit of the share of `wrong` in `of` answers, by the limit of Wilson at 95 percent on one side. */
export function upperLimitOf(wrong: number, of: number): number {
  if (of === 0) return 1;
  const share = wrong / of;
  const zSquared = Z * Z;
  const denominator = 1 + zSquared / of;
  const center = (share + zSquared / (2 * of)) / denominator;
  const half = (Z * Math.sqrt((share * (1 - share)) / of + zSquared / (4 * of * of))) / denominator;
  return center + half;
}

/** The upper limit of the share of the wrong answers near a cutoff, in the answers near it. */
export function limitAt(rows: readonly Row[], cutoff: number): number {
  const near = rows.filter((row) => row.strength >= cutoff - MARGIN - EPSILON);
  return upperLimitOf(near.filter((row) => row.wrong).length, near.length);
}

/** The conditions of a cutoff, in the order in which the rule examines them. */
export type Failure = 'few_certain' | 'few_of_one_answer' | 'many_errors' | 'a_costly_error';

/** The first condition that a cutoff does not meet, or `undefined` when the cutoff is admissible. */
export function failureOf(rows: readonly Row[], rule: Rule, cutoff: number): Failure | undefined {
  const { costly } = countsAt(rows, rule, cutoff);
  if (countsAt(rows, rule, cutoff).certain < MIN_CERTAIN) return 'few_certain';
  if (!hasEachAnswer(rows, rule)) return 'few_of_one_answer';
  if (limitAt(rows, cutoff) > MAX_WRONG_RATE + EPSILON) return 'many_errors';
  if (rule.costly.length > 0 && costly > 0) return 'a_costly_error';
  return undefined;
}

/** A cutoff is admissible when it meets each condition of the rule. */
export function isAdmissible(rows: readonly Row[], rule: Rule, cutoff: number): boolean {
  return failureOf(rows, rule, cutoff) === undefined;
}

export interface Selection {
  readonly status: 'selected' | 'not_calibrated';
  /** The smallest admissible cutoff of the grid. */
  readonly threshold?: number;
  /** The certain answers at the cutoff, and the errors near it. */
  readonly certain: number;
  readonly wrong: number;
  readonly costly: number;
  /** The upper limit of the share of the wrong answers near the cutoff. */
  readonly limit: number;
  /** The conditions that no examined cutoff met. A condition that one cutoff met is not in the list. */
  readonly failures: readonly Failure[];
}

function numbersAt(rows: readonly Row[], rule: Rule, cutoff: number): Omit<Selection, 'status' | 'threshold' | 'failures'> {
  return { ...countsAt(rows, rule, cutoff), limit: limitAt(rows, cutoff) };
}

/** The rule for the rows of one decision type: the smallest admissible cutoff, or no cutoff. Without a cutoff, the build makes each judgment of the type uncertain. */
export function select(rows: readonly Row[], rule: Rule): Selection {
  const failures = new Set<Failure>();
  for (const cutoff of GRID) {
    const failure = failureOf(rows, rule, cutoff);
    if (failure === 'few_certain') {
      // The certain answers become fewer as the cutoff rises.
      break;
    }
    if (failure === undefined) return { status: 'selected', threshold: cutoff, ...numbersAt(rows, rule, cutoff), failures: [] };
    failures.add(failure);
  }
  const atLowest = numbersAt(rows, rule, GRID[0]!);
  return { status: 'not_calibrated', ...atLowest, failures: [...failures] };
}

export interface Calibrated extends Selection {
  readonly tally: Tally;
}

/** The cutoffs of one model from its answers to the set. A type without an admissible cutoff has no threshold. */
export function calibrate(labels: Labels, answers: AnswersFile): { readonly calibration: CalibrationSettings; readonly selections: Partial<Record<DecisionType, Calibrated>> } {
  const thresholds: Partial<Record<DecisionType, number>> = {};
  const selections: Partial<Record<DecisionType, Calibrated>> = {};
  const { rows, tallies } = assemble(labels, answers);
  for (const decisionType of Object.keys(tallies) as DecisionType[]) {
    const selection = select(
      rows.filter((row) => row.decisionType === decisionType),
      RULES[decisionType] as Rule,
    );
    if (selection.threshold !== undefined) thresholds[decisionType] = selection.threshold;
    selections[decisionType] = { ...selection, tally: tallies[decisionType]! };
  }
  return {
    calibration: { providerId: answers.provider, modelId: answers.model, version: answers.model, thresholds },
    selections,
  };
}

/** The end of the line of the items that are copies, in the table by label. */
const CONSTRUCTED = ' (a copy with one change)';

const PERCENT = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 });

/** The table of one type: the numbers of each cutoff of the grid up to the one that leaves fewer than `MIN_CERTAIN` answers. */
export function tableOf(rows: readonly Row[], rule: Rule): string[] {
  const lines = ['cutoff | certain | wrong near the cutoff | costly near the cutoff | upper limit of the wrong share | admissible'];
  for (const cutoff of GRID) {
    const { certain, wrong, costly } = countsAt(rows, rule, cutoff);
    if (certain < MIN_CERTAIN) break;
    const failure = failureOf(rows, rule, cutoff);
    lines.push(`${cutoff.toFixed(2)} | ${certain} | ${wrong} | ${costly} | ${PERCENT.format(limitAt(rows, cutoff))} | ${failure === undefined ? 'yes' : `no (${failure})`}`);
  }
  return lines;
}

/**
 * The certain answers at a cutoff by the label of the first hand. The line of a label that the rule accepts with a
 * reservation, such as `minor`, shows how many of its items get a certain answer. The items that are copies are on
 * their own line.
 */
export function byLabel(rows: readonly Row[], cutoff: number): string[] {
  const keyOf = (row: Row): string => `${row.label}${row.constructed ? CONSTRUCTED : ''}`;
  const labels = [...new Set(rows.map(keyOf))].sort();
  return labels.map((label) => {
    const ofLabel = rows.filter((row) => keyOf(row) === label);
    const certain = ofLabel.filter((row) => row.strength >= cutoff - EPSILON);
    const given = new Map<string, number>();
    for (const row of certain) given.set(row.given, (given.get(row.given) ?? 0) + 1);
    const answers = [...given.entries()].sort(([first], [second]) => first.localeCompare(second)).map(([word, count]) => `${word} ${count}`);
    const wrong = certain.filter((row) => row.wrong).length;
    return `  ${label}: ${ofLabel.length} items, ${certain.length} certain${answers.length === 0 ? '' : ` (${answers.join(', ')})`}, ${wrong} wrong`;
  });
}

/**
 * `bun calibrate.ts [ANSWERS_FILE] [--write]`: the table and the cutoff of each type, and with `--write` the file of the
 * calibration. A path that is not absolute is in the directory of the set.
 */
function main(argv: readonly string[]): void {
  const write = argv.includes('--write');
  const given = argv.find((argument) => !argument.startsWith('--'));
  const path = given === undefined || isAbsolute(given) ? given ?? ANSWERS_OF_THE_CALIBRATION : join(DIRECTORY, given);
  const labels = readLabels();
  const answers = readAnswers(path);
  const { calibration, selections } = calibrate(labels, answers);
  const { rows } = assemble(labels, answers);
  console.log(
    `The answers of ${answers.model} to ${labels.items.length} labeled items (${path}). Rule: the smallest cutoff of the grid with ${MIN_CERTAIN} certain answers, ` +
      `with ${MIN_OF_EACH_ANSWER} confirmed items of each answer for a type of two answers, with an upper limit of the share of the wrong answers of ${PERCENT.format(MAX_WRONG_RATE)} ` +
      `(Wilson, 95 percent), and with no costly error within ${MARGIN} of the cutoff.`,
  );
  for (const [decisionType, selection] of Object.entries(selections) as [DecisionType, Calibrated][]) {
    const { tally } = selection;
    console.log(
      `\n${decisionType}: ${tally.labeled} labeled, ${tally.confirmed} confirmed, ${tally.unconfirmed} not confirmed, ${tally.undecided} undecided` +
        (tally.second === 0 ? '' : `; two hands on ${tally.second} items, they agree on ${tally.agreed}`) +
        (tally.unanswered === 0 ? '' : `; no answer for ${tally.unanswered} confirmed items`) +
        (tally.byRule === 0 ? '' : `; a rule in code decides ${tally.byRule} items before the provider, and ${tally.byRuleAgainstHands} of them against the answer of the two hands`),
    );
    const ofRows = rows.filter((row) => row.decisionType === decisionType);
    const rule = RULES[decisionType] as Rule;
    console.log(tableOf(ofRows, rule).join('\n'));
    if (selection.status === 'selected') {
      console.log(`selected ${selection.threshold!.toFixed(2)}: ${selection.certain} certain, ${selection.wrong} wrong and ${selection.costly} costly within the margin, the upper limit of the wrong share ${PERCENT.format(selection.limit)}.`);
      console.log('The certain answers by the label of the first hand:');
      console.log(byLabel(ofRows, selection.threshold!).join('\n'));
    } else {
      const failures = selection.failures.length === 0 ? 'few certain answers at each cutoff' : `no cutoff met: ${selection.failures.join(', ')}`;
      console.log(`no cutoff (${failures}): each judgment of the type is uncertain. At ${GRID[0]!.toFixed(2)}: ${selection.certain} certain, ${selection.wrong} wrong, ${selection.costly} costly.`);
    }
  }
  const types = Object.keys(RULES) as DecisionType[];
  for (const decisionType of types) {
    if (selections[decisionType] === undefined) console.log(`\n${decisionType}: no labeled item`);
  }
  console.log('\nThe calibration:');
  console.log(JSON.stringify(calibration, null, 2));
  if (write) {
    const target = join(DIRECTORY, `${answers.model}.json`);
    writeFileSync(target, `${JSON.stringify(calibration, null, 2)}\n`);
    console.log(`\nIt is in ${target}.`);
  }
}

if (import.meta.main) main(process.argv.slice(2));

export { LABELS_FILE, readAnswers, readLabels };
