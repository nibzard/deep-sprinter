import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionType, DuplicateScreen, Escalation } from '../../src/providers/decisions/types';
import type { Method } from './set';

/** One decision of the provider for one place of the input of a group. The analysis compares it with the label of the same identifier. */
export interface Answer {
  readonly id: string;
  readonly decisionType: DecisionType;
  readonly group: string;
  readonly slot: number;
  /** The label that the provider chose, or the number of the level of a rating. `null` when the provider stated no level. */
  readonly label: string | number | null;
  /**
   * The strength that the adapter compares with the threshold of the type: the probability of the label, or the
   * concentration of a rating. It is absent when the provider stated none, or when a rule in code made the decision.
   */
  readonly strength?: number;
  /** The concentration of a choice. For a rating, it is the strength. */
  readonly concentration?: number;
  /** The position of a rating on its levels, from 0 to 1. */
  readonly position?: number;
  /** The probability of `yes`, of `entailed` or of `duplicate`, as the provider stated it. */
  readonly probability?: number;
  /** A rule in code made the decision of a duplicate pair, so the provider judged no pair. */
  readonly screen?: DuplicateScreen;
}

export interface MeasuredGroup {
  readonly id: string;
  readonly method: Method;
  readonly purpose: 'calibration' | 'latency';
  readonly batch?: string;
  /** The number of items of the input: sources, pairs, citations or gaps. It is 1 for the other methods. */
  readonly items: number;
  /** The model that answered, as the answer states it. */
  readonly model?: string;
  /** The calls that the group made. A duplicate pair that a rule in code decided makes no call. */
  readonly attempts: number;
  /** The sum of the time of the calls of the group, in milliseconds, as the attempt ledger states it. */
  readonly latencyMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly chargeMicroUsd?: number;
  /** The escalation that the adapter decided for a screening, at the calibration of the measurement. */
  readonly escalation?: Escalation;
  readonly answers: readonly Answer[];
  /** The call failed. A new run of the measurement measures the group again. */
  readonly error?: { readonly code: string; readonly message: string };
}

export type Form = 'adapter' | 'backticks';

export interface AnswersFile {
  readonly version: 'answers-v1';
  /** `adapter`: the questions of the adapter. `backticks`: the same state with the path of the state in backticks in each instruction, the form that T004 measured. */
  readonly form: Form;
  readonly pass: number;
  readonly set: { readonly file: string; readonly sha256: string; readonly digest: string };
  readonly configuration: { readonly endpoint: string; readonly model: string; readonly answerTimeoutMs: number };
  /** The calibration of the adapter during the measurement: a threshold of 0.7 for each type. The analysis applies each threshold of its grid to the strengths. */
  readonly calibration: { readonly version: string; readonly thresholds: Readonly<Record<string, number>> };
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly groups: readonly MeasuredGroup[];
}

export const ANSWERS_DIR = join(import.meta.dir, 'answers');

/** The path of the file of the answers of one pass: `answers/<version>[.backticks].pass-<pass>.json`. */
export const answersPath = (version: string, form: Form, pass: number): string => join(ANSWERS_DIR, `${version}${form === 'backticks' ? '.backticks' : ''}.pass-${pass}.json`);

export function readAnswers(path: string): AnswersFile {
  return JSON.parse(readFileSync(path, 'utf8')) as AnswersFile;
}

/** The file of the answers of one pass, when a measurement wrote it. The version is in the name of the file. */
export function findAnswers(version: string, form: Form, pass: number): string | undefined {
  const path = answersPath(version, form, pass);
  return existsSync(path) ? path : undefined;
}
