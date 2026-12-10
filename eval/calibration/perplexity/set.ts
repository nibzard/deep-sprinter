// ABOUTME: The labeled decision set of the Perplexity deciders: the form of an item, of a file of labels, of a file of answers, of the blocks of dependence and of the stored requests of the citations, and the readers.
// ABOUTME: An item is one decision with the text that a hand read and its label. A file of answers holds what one model answered to each item, by id.
import { z } from 'zod';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dependenceByScreen, duplicateByScreen } from '../../../src/providers/decisions/deterministic';
import { DECISION_TYPES, type DecisionType } from '../../../src/providers/decisions/types';
import type { DependenceJudgment, DuplicateJudgment } from '../../../src/providers/decisions/types';

export const DIRECTORY = import.meta.dir;
export const LABELS_FILE = join(DIRECTORY, 'labels.json');
export const BLOCKS_FILE = join(DIRECTORY, 'dependence-blocks.json');
/** The file of the requests of the citations that the worker stored for the reports of the set. The replay sends them as the worker sent them. */
export const STORED_CITATIONS_FILE = join(DIRECTORY, 'citation-batches.json');
/** The start of the `group` of an item that is a copy of another item with one change in its text. */
export const PERTURBED = 'perturbed';
/** The file of answers from which the cutoffs of the build come. A replay of the set writes a file of a pass in `answers`. */
export const ANSWERS_OF_THE_CALIBRATION = join(DIRECTORY, 'answers', 'pplx-decider-v1.2.pass-4.json');

const UNIT_FRACTION = z.number().min(0).max(1);
const NAME = z.string().min(1).max(64);
const TEXT = z.string();

/** An answer by the kind of its question: yes or no (`noul`), a choice, or a rating (a `score` on the levels and its `confidence`). */
export const AnswerSchema = z.union([
  z.object({ noul: UNIT_FRACTION }).strict(),
  z.object({ choice: NAME, probabilities: z.record(z.string(), UNIT_FRACTION) }).strict(),
  z.object({ score: z.number().min(0), confidence: UNIT_FRACTION }).strict(),
]);

/** One labeled decision. The members of the text are those that the question of the decision type reads. */
export const ItemSchema = z.object({
  id: z.string().regex(/^[a-z]+[0-9]+[a-z]?$/),
  decisionType: z.enum(DECISION_TYPES),
  /** The run whose stored result gave the text of the decision. */
  run: NAME.optional(),
  /** The stratum of the sample. The strata make the sample hold more of the answers that are near a cutoff. A group that starts with `perturbed` is an item that is a copy of another item with one change in its text. */
  group: NAME.optional(),
  /** The kind of a statement of a report. */
  kind: z.enum(['single', 'synthesis', 'calculated']).optional(),
  question: TEXT.optional(),
  title: TEXT.optional(),
  snippet: TEXT.optional(),
  statement: TEXT.optional(),
  passage: TEXT.optional(),
  claim: TEXT.optional(),
  first: TEXT.optional(),
  second: TEXT.optional(),
  firstTitle: TEXT.optional(),
  firstSnippet: TEXT.optional(),
  secondTitle: TEXT.optional(),
  secondSnippet: TEXT.optional(),
  answer: TEXT.optional(),
  evidence: TEXT.optional(),
  covered: TEXT.optional(),
  gap: TEXT.optional(),
  text: TEXT.optional(),
  prompt: TEXT.optional(),
  candidate: TEXT.optional(),
  /** A label of a hand in the words of the decision, or the number of a level of a rating. */
  label: z.union([NAME, z.int().nonnegative()]),
  /** The label of a second hand. The calibration counts an item only when the two hands give one answer. */
  label2: z.union([NAME, z.int().nonnegative()]).optional(),
  /** The id of the item from which this item is a copy, when that item has an id in the set or in a pool of the sample. */
  source: NAME.optional(),
});

/** The file of the labels. It holds no answer of a model: a hand labeled each item before it saw any answer. */
export const LabelsSchema = z
  .object({
    version: z.literal(1),
    items: z.array(ItemSchema),
  })
  .strict();

/** One pass of one model: its answer to each item of the set, in the requests of the shape that the worker sends. */
export const AnswersFileSchema = z
  .object({
    model: NAME,
    provider: z.literal('perplexity'),
    date: z.iso.date(),
    pass: z.int().positive(),
    answers: z.record(z.string(), AnswerSchema),
  })
  .strict();

/**
 * The sources that one answer of a search found, in the order of the answer. The worker judges each pair of the sources of
 * one answer in a request over these sources. `pair` is the position of the two sources of the item in `sources`.
 */
export const BlockSchema = z
  .object({
    sources: z.array(z.object({ title: TEXT, snippet: TEXT }).strict()).min(2),
    pair: z.tuple([z.int().nonnegative(), z.int().nonnegative()]),
  })
  .strict();

/** The sources of the answer of each pair of dependence of the set, by the id of the pair. */
export const BlocksSchema = z
  .object({
    version: z.literal(1),
    blocks: z.record(z.string(), BlockSchema),
  })
  .strict();

/** A statement of a report with the passage that it cites, as a request of the citations holds it. */
const StoredStatementSchema = z.object({ statement: TEXT, passage: TEXT }).strict();

/**
 * The requests of the citations that the worker sent for the reports of the set. A statement of the set that is not a copy
 * has its place in them: `at` states the number of its request and the position of the statement in it. A copy of the set
 * is not in them: the replay puts it in the place of the statement from which it is a copy.
 */
export const StoredCitationsSchema = z
  .object({
    version: z.literal(1),
    requests: z.array(z.object({ items: z.array(StoredStatementSchema) }).strict()),
    at: z.record(z.string(), z.tuple([z.int().nonnegative(), z.int().nonnegative()])),
  })
  .strict();

export type Answer = z.output<typeof AnswerSchema>;
export type Block = z.output<typeof BlockSchema>;
export type StoredCitations = z.output<typeof StoredCitationsSchema>;
export type Item = z.output<typeof ItemSchema>;
export type Labels = z.output<typeof LabelsSchema>;
export type AnswersFile = z.output<typeof AnswersFileSchema>;

/** The members of the text of an item that the question of each decision type reads. */
export const TEXT_OF: Readonly<Record<DecisionType, readonly (keyof Item)[]>> = Object.freeze({
  classification: ['text'],
  rating: ['prompt', 'candidate'],
  intent: ['question'],
  complexity: ['question'],
  retrieval_route: ['question'],
  source_relevance: ['question', 'title', 'snippet'],
  primary_source_likelihood: ['question', 'title', 'snippet'],
  claim_relation: ['claim', 'passage'],
  citation_entailment: ['statement', 'passage'],
  duplicate_finding: ['first', 'second'],
  source_dependence: ['firstTitle', 'firstSnippet', 'secondTitle', 'secondSnippet'],
  gap_importance: ['question', 'covered', 'gap'],
  expected_novelty: ['question', 'covered', 'gap'],
  answer_relevance: ['question', 'answer', 'evidence'],
  answer_correctness: ['question', 'answer', 'evidence'],
});

function read<T>(schema: z.ZodType<T>, path: string): T {
  if (!existsSync(path)) {
    throw new Error(`${path} is not on this machine. The files of the set are not in the repository, because they hold the text of the live runs. The README of ${DIRECTORY} states them.`);
  }
  const result = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  if (!result.success) throw new Error(`${path} is not valid: ${result.error.message}`);
  return result.data;
}

/** The labeled items of the set. Two items with one id, or an item without the text of its type, stop the reader. */
export function readLabels(path: string = LABELS_FILE): Labels {
  const labels = read(LabelsSchema, path);
  const ids = new Set<string>();
  for (const item of labels.items) {
    if (ids.has(item.id)) throw new Error(`${path}: two items have the id "${item.id}".`);
    ids.add(item.id);
    for (const member of TEXT_OF[item.decisionType]) {
      if (item[member] === undefined) throw new Error(`${path}: the item "${item.id}" of the type "${item.decisionType}" has no "${member}".`);
    }
  }
  return labels;
}

export function readAnswers(path: string): AnswersFile {
  return read(AnswersFileSchema, path);
}

export function readBlocks(path: string = BLOCKS_FILE): Record<string, Block> {
  return read(BlocksSchema, path).blocks;
}

export function readStoredCitations(path: string = STORED_CITATIONS_FILE): StoredCitations {
  return read(StoredCitationsSchema, path);
}

/** `true` when the item is a copy of another item with one change in its text. */
export const isACopy = (item: Item): boolean => item.group?.startsWith(PERTURBED) === true;

/**
 * The judgment that a rule in code makes on the item before the provider reads it, or `undefined` when the item goes to
 * the provider. The adapter judges a pair of duplicates whose normalized texts are the same, and a pair that is too
 * different to be a candidate of a merge. The worker judges two sources whose texts are the same.
 */
export function ruleJudgmentOf(item: Item): DuplicateJudgment | DependenceJudgment | undefined {
  if (item.decisionType === 'duplicate_finding') return duplicateByScreen(item.first ?? '', item.second ?? '');
  if (item.decisionType === 'source_dependence') {
    return dependenceByScreen({ title: item.firstTitle ?? '', snippet: item.firstSnippet ?? '' }, { title: item.secondTitle ?? '', snippet: item.secondSnippet ?? '' });
  }
  return undefined;
}
