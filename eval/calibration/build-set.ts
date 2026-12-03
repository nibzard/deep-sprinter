import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addClaimLabels } from './labels-claims';
import { addDecisionLabels } from './labels-decisions';
import { addScreenLabels } from './labels-screen';
import { addSourceLabels } from './labels-sources';
import { SetBuilder, TYPES_OF, digestOfSet, writeSet, type DecisionSet } from './set';

/** The path of the labeled decision set from the root of the repository. It is the input of the measurement. */
export const SET_PATH = 'eval/calibration/decision-set.v1.json';
export const SET_FILE = join(import.meta.dir, 'decision-set.v1.json');

export function buildSet(): DecisionSet {
  const builder = new SetBuilder();
  addSourceLabels(builder);
  addClaimLabels(builder);
  addScreenLabels(builder);
  addDecisionLabels(builder);
  return builder.set();
}

/** The set of the file. The measurement and the calibration read the file, so they use the set that the digest names. */
export function readSet(): DecisionSet {
  return JSON.parse(readFileSync(SET_FILE, 'utf8')) as DecisionSet;
}

if (import.meta.main) {
  const set = buildSet();
  const json = writeSet(set);
  writeFileSync(SET_FILE, json);
  const count = (entries: readonly { decisionType: string }[], type: string): number => entries.filter(({ decisionType }) => decisionType === type).length;
  console.log(`digest ${digestOfSet(set)}`);
  console.log(`groups ${set.groups.length}: ${Object.entries(TYPES_OF)
    .map(([method]) => `${method} ${set.groups.filter(({ method: found }) => found === method).length}`)
    .join(', ')}`);
  console.log(`latency groups ${set.groups.filter(({ purpose }) => purpose === 'latency').length}; groups by reference ${set.groups.filter(({ reference }) => reference !== undefined).length}; evidence files ${set.evidence.length}; bytes ${json.length}`);
  for (const types of Object.values(TYPES_OF)) {
    for (const type of types) console.log(`${type.padEnd(24)} labeled ${String(count(set.items, type)).padStart(4)}  excluded ${String(count(set.excluded, type)).padStart(3)}`);
  }
}
