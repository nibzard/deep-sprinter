import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DECISION_TYPES, type DecisionType, type Escalation } from '../../src/providers/decisions/types';
import { JevCalibrationSchema } from '../../src/providers/jev/contract';
import type { CalibrationSettings } from '../../src/research/runs/index';
import {
  BASELINE,
  FOLDS,
  GRID,
  MAX_ERROR_PERCENT,
  MIN_CERTAIN,
  RATING_ERROR_LEVELS,
  agreementOf,
  confirm,
  crossValidate,
  distanceOf,
  escalationOfAnswers,
  gapWeightOf,
  isWrong,
  latencyOf,
  measureAt,
  pointAt,
  rowsOf,
  sameLabel,
  select,
  type Agreement,
  type AtThreshold,
  type Confirmation,
  type CrossValidation,
  type DistanceReport,
  type GapWeight,
  type Latency,
  type Point,
  type Selection,
} from './analysis';
import { readAnswers, type AnswersFile, type Form } from './answers';
import { SET_FILE, SET_PATH, readSet } from './build-set';
import { versionOf } from './measure';
import { TYPES_OF, digestOfSet, type Method } from './set';

/**
 * Applies the rule of `preregistration.md` to the four files of answers of one model version, and writes two files:
 * - `results/<version>.json`: the numbers of each decision type, and the diagnostics.
 * - `<version>.json`: the `CalibrationSettings` value, with a threshold for each type that the two passes confirm.
 *
 * Usage: `bun run eval/calibration/calibrate.ts --version <model> [--answers <dir>] [--out <dir>]`. The directories
 * have their default in `eval/calibration`. A dry run writes to a directory outside the repository. The script makes no
 * call.
 */

const ANALYSIS = 'eval/calibration/analysis.ts';
const PREREGISTRATION = 'eval/calibration/preregistration.md';
const ANSWERS_PATH = 'eval/calibration/answers';
const RESULTS_PATH = 'eval/calibration/results';
const PASSES = [1, 2] as const;
type Pass = (typeof PASSES)[number];
const FORMS: readonly Form[] = ['adapter', 'backticks'];
const RATINGS: readonly DecisionType[] = ['rating', 'gap_importance', 'expected_novelty'];

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const absolute = (path: string): string => join(import.meta.dir, '..', '..', path);

export interface TypeResult {
  /** The labeled answers of the groups of calibration on pass 1, without the pairs that the lexical screen decided. */
  readonly rows: number;
  readonly grid: readonly (Point & { readonly threshold: number })[];
  readonly selection: Selection;
  readonly confirmation: Confirmation;
  readonly crossValidation: CrossValidation;
  /** The threshold of the calibration value. `null`: the type has none, so each of its judgments is uncertain. */
  readonly threshold: number | null;
  readonly passes: readonly { readonly pass: Pass; readonly atThreshold: AtThreshold; readonly atBaseline: AtThreshold }[];
}

export interface Results {
  readonly version: 'calibration-results-v1';
  readonly providerId: 'jev';
  readonly modelId: string;
  /** The model version that answered each group. */
  readonly model: string;
  readonly set: { readonly file: string; readonly sha256: string; readonly digest: string; readonly version: string; readonly labeled: number; readonly excluded: number; readonly groups: number };
  readonly preregistration: { readonly file: string; readonly sha256: string; readonly analysis: { readonly file: string; readonly sha256: string } };
  readonly rule: { readonly grid: readonly number[]; readonly minCertain: number; readonly maxErrorPercent: number; readonly ratingErrorLevels: number; readonly baseline: number; readonly folds: number; readonly interval: string };
  readonly disclosure: string;
  readonly answers: readonly {
    readonly file: string;
    readonly form: Form;
    readonly pass: Pass;
    readonly sha256: string;
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly groups: number;
    readonly answers: number;
    readonly latency: Latency;
  }[];
  readonly types: Readonly<Record<DecisionType, TypeResult>>;
  readonly screening: readonly { readonly pass: Pass; readonly atThreshold: Readonly<Record<Escalation, number>>; readonly atBaseline: Readonly<Record<Escalation, number>> }[];
  readonly latency: Readonly<Record<Form, readonly ({ readonly pass: Pass; readonly method: Method; readonly purpose: 'calibration' | 'latency' } & Latency)[]>>;
  readonly agreement: Readonly<Record<Form, readonly ({ readonly pass: Pass } & Agreement)[]>>;
  readonly duplicates: readonly { readonly pass: Pass; readonly decided: number; readonly right: number }[];
  readonly forms: readonly { readonly pass: Pass; readonly decisionType: DecisionType; readonly pairs: number; readonly sameLabel: number; readonly adapter: AtThreshold; readonly backticks: AtThreshold }[];
  readonly distance: readonly ({ readonly pass: Pass; readonly decisionType: DecisionType } & DistanceReport)[];
  readonly gapWeight: readonly ({ readonly pass: Pass } & GapWeight)[];
}

type Files = Readonly<Record<Form, Readonly<Record<Pass, { readonly file: AnswersFile; readonly sha256: string }>>>>;

/** The file of answers of one pass. It must be a measurement of the current set by one model version. */
function measuredFile(version: string, form: Form, pass: Pass, sha256OfSet: string, digest: string, directory: string): { readonly file: AnswersFile; readonly sha256: string } {
  const path = join(directory, `${version}${form === 'backticks' ? '.backticks' : ''}.pass-${pass}.json`);
  if (!existsSync(path)) throw new Error(`No file of answers is at ${path}. Run measure.ts for the form ${form}, pass ${pass}.`);
  const file = readAnswers(path);
  if (file.version !== 'answers-v1' || file.form !== form || file.pass !== pass) throw new Error(`The file ${path} is not the file of the form ${form} and of the pass ${pass}.`);
  if (file.set.sha256 !== sha256OfSet || file.set.digest !== digest) throw new Error(`The file ${path} states another set than ${SET_PATH}.`);
  const failed = file.groups.filter(({ error }) => error !== undefined).map(({ id }) => id);
  if (failed.length > 0) throw new Error(`The pass ${pass} of the form ${form} has ${failed.length} failed groups: ${failed.join(', ')}. Run the pass again.`);
  const model = versionOf(file);
  if (model !== version) throw new Error(`The file ${path} states the model ${model}, and the calibration is for ${version}.`);
  return { file, sha256: sha256(path) };
}

/** The four files of answers of a model version in the directory of the answers. */
function measuredFiles(version: string, directory: string): Files {
  const sha256OfSet = sha256(SET_FILE);
  const digest = digestOfSet(readSet());
  const ofForm = (form: Form) => ({ 1: measuredFile(version, form, 1, sha256OfSet, digest, directory), 2: measuredFile(version, form, 2, sha256OfSet, digest, directory) });
  return { adapter: ofForm('adapter'), backticks: ofForm('backticks') };
}

/** The `CalibrationSettings` value of the results: a threshold for each type that pass 2 confirms. */
export function calibrationOf(results: Results): CalibrationSettings {
  const thresholds = Object.fromEntries(DECISION_TYPES.flatMap((type) => (results.types[type].threshold === null ? [] : [[type, results.types[type].threshold]])));
  return { providerId: 'jev', modelId: results.modelId, version: results.model, thresholds };
}

export function calibrate(version: string, disclosure: string, directory = absolute(ANSWERS_PATH)): Results {
  const files = measuredFiles(version, directory);
  const set = readSet();
  const answers = (form: Form, pass: Pass): AnswersFile => files[form][pass].file;
  const rows = (form: Form, pass: Pass) => rowsOf(set, answers(form, pass));
  // Section 1.7: a pair that the lexical screen decided makes no call, so it selects no threshold and it is not in the coverage.
  const calibrationRows = (pass: Pass, decisionType: DecisionType) =>
    rows('adapter', pass).filter((row) => row.purpose === 'calibration' && !row.screened && row.decisionType === decisionType);
  const resultOf = (decisionType: DecisionType): TypeResult => {
    const first = calibrationRows(1, decisionType);
    const selection = select(first);
    const confirmation = confirm(calibrationRows(2, decisionType), selection);
    // Section 6: the numbers come at the threshold of the selection, and at the baseline when pass 1 selected none.
    const reported = selection.status === 'selected' ? selection.threshold : BASELINE;
    return {
      rows: first.length,
      grid: GRID.map((gridThreshold) => ({ threshold: gridThreshold, ...pointAt(first, gridThreshold) })),
      selection,
      confirmation,
      crossValidation: crossValidate(first),
      threshold: confirmation.status === 'confirmed' ? confirmation.threshold : null,
      passes: PASSES.map((pass) => ({ pass, atThreshold: measureAt(calibrationRows(pass, decisionType), reported), atBaseline: measureAt(calibrationRows(pass, decisionType), BASELINE) })),
    };
  };
  const types = {
    classification: resultOf('classification'),
    rating: resultOf('rating'),
    intent: resultOf('intent'),
    complexity: resultOf('complexity'),
    retrieval_route: resultOf('retrieval_route'),
    source_relevance: resultOf('source_relevance'),
    primary_source_likelihood: resultOf('primary_source_likelihood'),
    claim_relation: resultOf('claim_relation'),
    duplicate_finding: resultOf('duplicate_finding'),
    gap_importance: resultOf('gap_importance'),
    expected_novelty: resultOf('expected_novelty'),
    answer_relevance: resultOf('answer_relevance'),
    answer_correctness: resultOf('answer_correctness'),
    citation_entailment: resultOf('citation_entailment'),
  };
  const orBaseline = (decisionType: DecisionType): number => types[decisionType].threshold ?? BASELINE;
  const latencyByForm = (form: Form): Results['latency'][Form] =>
    PASSES.flatMap((pass) =>
      (Object.keys(TYPES_OF) as Method[]).flatMap((method) =>
        (['calibration', 'latency'] as const).map((purpose) => ({
          pass,
          method,
          purpose,
          ...latencyOf(answers(form, pass).groups.filter((group) => group.method === method && group.purpose === purpose)),
        })),
      ),
    );
  const agreementByForm = (form: Form): Results['agreement'][Form] => PASSES.map((pass) => ({ pass, ...agreementOf(answers(form, pass).groups) }));
  const backtickMethods = [...new Set(answers('backticks', 1).groups.map(({ method }) => method))];
  const backtickTypes = backtickMethods.flatMap((method) => TYPES_OF[method]);
  return {
    version: 'calibration-results-v1',
    providerId: 'jev',
    modelId: answers('adapter', 1).configuration.model,
    model: version,
    set: { file: SET_PATH, sha256: sha256(SET_FILE), digest: digestOfSet(set), version: set.version, labeled: set.items.length, excluded: set.excluded.length, groups: set.groups.length },
    preregistration: { file: PREREGISTRATION, sha256: sha256(absolute(PREREGISTRATION)), analysis: { file: ANALYSIS, sha256: sha256(absolute(ANALYSIS)) } },
    rule: {
      grid: GRID,
      minCertain: MIN_CERTAIN,
      maxErrorPercent: MAX_ERROR_PERCENT,
      ratingErrorLevels: RATING_ERROR_LEVELS,
      baseline: BASELINE,
      folds: FOLDS,
      interval: 'Clopper-Pearson, 95 percent',
    },
    disclosure,
    answers: FORMS.flatMap((form) =>
      PASSES.map((pass) => {
        const file = answers(form, pass);
        return {
          file: `${ANSWERS_PATH}/${version}${form === 'backticks' ? '.backticks' : ''}.pass-${pass}.json`,
          form,
          pass,
          sha256: files[form][pass].sha256,
          startedAt: file.startedAt,
          finishedAt: file.finishedAt,
          groups: file.groups.length,
          answers: file.groups.reduce((sum, { answers }) => sum + answers.length, 0),
          latency: latencyOf(file.groups),
        };
      }),
    ),
    types,
    screening: PASSES.map((pass) => ({
      pass,
      atThreshold: escalationOfAnswers(rows('adapter', pass), orBaseline('answer_relevance'), orBaseline('answer_correctness')),
      atBaseline: escalationOfAnswers(rows('adapter', pass), BASELINE, BASELINE),
    })),
    latency: {
      adapter: latencyByForm('adapter'),
      backticks: latencyByForm('backticks'),
    },
    agreement: {
      adapter: agreementByForm('adapter'),
      backticks: agreementByForm('backticks'),
    },
    duplicates: PASSES.map((pass) => {
      const decided = rows('adapter', pass).filter((row) => row.decisionType === 'duplicate_finding' && row.screened);
      return { pass, decided: decided.length, right: decided.filter((row) => !isWrong(row)).length };
    }),
    forms: PASSES.flatMap((pass) =>
      backtickTypes.map((decisionType) => {
        const adapter = new Map(rows('adapter', pass).filter((row) => row.decisionType === decisionType).map((row) => [row.id, row] as const));
        const backticks = rows('backticks', pass).filter((row) => row.decisionType === decisionType && adapter.has(row.id));
        const at = orBaseline(decisionType);
        return {
          pass,
          decisionType,
          pairs: backticks.length,
          sameLabel: backticks.filter((row) => sameLabel({ label: row.given }, { label: adapter.get(row.id)!.given })).length,
          adapter: measureAt(backticks.map((row) => adapter.get(row.id)!), at),
          backticks: measureAt(backticks, at),
        };
      }),
    ),
    distance: PASSES.flatMap((pass) => RATINGS.map((decisionType) => ({ pass, decisionType, ...distanceOf(calibrationRows(pass, decisionType), orBaseline(decisionType)) }))),
    gapWeight: PASSES.map((pass) => ({
    pass,
    ...gapWeightOf(rows('adapter', pass).filter((row) => row.purpose === 'calibration' && !row.screened), { importance: orBaseline('gap_importance'), novelty: orBaseline('expected_novelty') }),
  })),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const valueOf = (name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const version = valueOf('--version');
  if (version === undefined || version.startsWith('--')) {
    console.error('Usage: bun run eval/calibration/calibrate.ts --version <model> [--answers <dir>] [--out <dir>]');
    process.exit(2);
  }
  const directory = (path: string | undefined, defaultPath: string): string => (path === undefined ? absolute(defaultPath) : resolve(path));
  const out = directory(valueOf('--out'), 'eval/calibration');
  const disclosure = `An unplanned live pass ran on 2026-12-03 before the pre-registration. The analysis does not read it. See ${PREREGISTRATION}.`;
  const results = calibrate(version, disclosure, directory(valueOf('--answers'), ANSWERS_PATH));
  const value = JevCalibrationSchema.parse(calibrationOf(results));
  mkdirSync(join(out, 'results'), { recursive: true });
  writeFileSync(join(out, 'results', `${version}.json`), `${JSON.stringify(results, null, 1)}\n`);
  writeFileSync(join(out, `${version}.json`), `${JSON.stringify(value, null, 2)}\n`);
  const at = ({ coverage, errorsAmongCertain }: AtThreshold): string =>
    `${String(coverage.count).padStart(3)}/${String(coverage.of).padEnd(3)} certain, ${String(errorsAmongCertain.errors).padStart(3)}/${String(errorsAmongCertain.certain).padEnd(3)} wrong`;
  for (const type of DECISION_TYPES) {
    const { rows, selection, confirmation, threshold, passes } = results.types[type];
    console.log(
      `${type.padEnd(24)} rows ${String(rows).padStart(3)}  ${selection.status === 'selected' ? `selected ${selection.threshold}` : 'not_calibrated'}  ${confirmation.status.padEnd(13)} threshold ${threshold ?? 'none'}  pass 1: ${at(passes[0]!.atThreshold)}  pass 2: ${at(passes[1]!.atThreshold)}  baseline: ${at(passes[1]!.atBaseline)}`,
    );
  }
  console.log(`thresholds: ${JSON.stringify(value.thresholds)}`);
  console.log(`wrote ${out}/results/${version}.json and ${out}/${version}.json`);
}
