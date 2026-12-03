import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionType } from '../../src/providers/decisions/types';
import { pageTitleOf, snippetOfParts } from '../../src/providers/sources';

/**
 * The labeled decision set of T035 (spec.md §5.2, §13.4). A label file states each label with its rationale and its
 * provenance. `build-set.ts` writes the set to `decision-set.v1.json`.
 *
 * The set has three parts:
 * - `evidence`: each file that the set reads, with the digest of its content.
 * - `groups`: one input of one method of the adapter. The measurement sends each group as the worker would send it.
 * - `items`: one labeled decision: the decision type, the group, the place in the result of the group, the label, the
 *   rationale and the provenance. A decision whose label a careful reader can dispute is in `excluded`, with the reason.
 */

export const SET_VERSION = 'decision-set-v1';
export const LABELER = 'coding agent, task T035, 2026-12-03. No human made a label.';

export type Method =
  | 'classifyIntent'
  | 'judgeSource'
  | 'judgeSources'
  | 'judgeClaims'
  | 'judgeDuplicate'
  | 'scoreGaps'
  | 'screenAnswer'
  | 'checkCitations'
  | 'classify'
  | 'score';

/** The decision types that a method states for one place of its result. */
export const TYPES_OF: Readonly<Record<Method, readonly DecisionType[]>> = {
  classifyIntent: ['intent', 'complexity', 'retrieval_route'],
  judgeSource: ['source_relevance', 'primary_source_likelihood'],
  judgeSources: ['source_relevance', 'primary_source_likelihood'],
  judgeClaims: ['claim_relation'],
  judgeDuplicate: ['duplicate_finding'],
  scoreGaps: ['gap_importance', 'expected_novelty'],
  screenAnswer: ['answer_relevance', 'answer_correctness'],
  checkCitations: ['citation_entailment'],
  classify: ['classification'],
  score: ['rating'],
};

export type Label = string | number;

/** Where the text of a state comes from. `live`: a fixture that records the answer of a live provider. `fixture`: data that a fixture of the repository states. `authored`: written for this set. */
export type ProvenanceKind = 'live' | 'fixture' | 'authored';

/** How a label was made. `by_construction`: the item was built to have the label, as a number that changed. `agent_reading`: the labeler read the criteria and the text. `fixture_key`: a key of a fixture states the label. */
export type Labeling = 'by_construction' | 'agent_reading' | 'fixture_key';

export interface Provenance {
  readonly kind: ProvenanceKind;
  /** The file and the place in it, or `authored`. */
  readonly from: string;
  readonly labeling: Labeling;
}

/** The value that the rule of the ranking (`src/worker/followup.ts`) gives to a gap without a rating. */
export interface GapRule {
  readonly planImportance: number;
  readonly state: 'covered' | 'partial' | 'missing';
  /** Where the plan importance comes from. */
  readonly from: string;
}

export interface Item {
  readonly id: string;
  readonly decisionType: DecisionType;
  readonly group: string;
  /** The place in the result of the group: the index of the source, of the pair, of the citation or of the gap. It is 0 for a result that is not a list. */
  readonly slot: number;
  /** `yes` or `no`, a label of the question, or the number of a level from 0. */
  readonly label: Label;
  readonly rationale: string;
  readonly provenance: Provenance;
  /** Only for the rating of a gap whose plan states an importance: a case of the fixture `modegolden`, or a captured plan. */
  readonly rule?: GapRule;
}

export interface Excluded {
  readonly id: string;
  readonly decisionType: DecisionType;
  readonly group: string;
  readonly slot: number;
  readonly reason: string;
}

/** A question of a benchmark. The set states the reference and not the text, because the datasets stay out of the repository. */
export interface QuestionReference {
  readonly benchmark: string;
  readonly publisher: string;
  readonly revision: string;
  readonly file: string;
  readonly sha256: string;
  readonly row: number;
  readonly field: 'problem' | 'prompt';
  readonly taskId: string;
  /** The digest of the text of the question. The measurement refuses a text with another digest. */
  readonly questionSha256: string;
}

export interface Group {
  readonly id: string;
  readonly method: Method;
  /**
   * `calibration`: the answers select the threshold. `latency`: the answers measure the latency of a call of one item
   * and its agreement with the call of a batch. The answers of a `latency` group select no threshold.
   */
  readonly purpose: 'calibration' | 'latency';
  /** A group of latency: the group of the batch that has the item of this group. */
  readonly batch?: string;
  /** The input of the method of the adapter. For a group with a `reference`, the measurement adds the text of the question to the input. */
  readonly input: unknown;
  /** A question of a benchmark whose text stays out of the repository. */
  readonly reference?: QuestionReference;
  /** The identifiers of the files of `evidence` that the input comes from. */
  readonly evidence: readonly string[];
}

export interface Evidence {
  readonly id: string;
  readonly file: string;
  readonly sha256: string;
  /** What the file is, from the member `source` of a fixture when it has one. */
  readonly source: string;
}

export interface DecisionSet {
  readonly version: string;
  readonly labeler: string;
  readonly evidence: readonly Evidence[];
  readonly groups: readonly Group[];
  readonly items: readonly Item[];
  readonly excluded: readonly Excluded[];
}

const ROOT = join(import.meta.dir, '..', '..');
const SITE = { provider: 'calibration', operation: 'read' } as const;

function read(file: string): string {
  return readFileSync(join(ROOT, file), 'utf8');
}

function jsonOf(file: string): unknown {
  return JSON.parse(read(file));
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface Fixture {
  readonly name?: string;
  readonly source?: string;
  readonly [member: string]: unknown;
}

/** The files that the set reads. Each call returns the same record for the same file, with one digest. */
const evidenceOf = new Map<string, Evidence>();
function evidence(file: string): Evidence {
  let record = evidenceOf.get(file);
  if (record === undefined) {
    const text = read(file);
    const parsed = file.endsWith('.json') ? (JSON.parse(text) as Fixture) : {};
    record = Object.freeze({ id: file, file, sha256: digest(text), source: typeof parsed.source === 'string' ? parsed.source : '' });
    evidenceOf.set(file, record);
  }
  return record;
}

export interface Source {
  readonly title: string;
  readonly snippet: string;
}

export interface SearchResult extends Source {
  readonly query: Query;
  /** The file of the fixture that recorded the search, relative to the root of the repository. */
  readonly file: string;
  readonly recording: string;
  readonly index: number;
  readonly url: string;
  /** The provenance of the title and the snippet. */
  readonly from: string;
}

export interface Query {
  readonly id: string;
  readonly text: string;
  /** `live`: the query states a subject. `nonsense`: five words without a meaning. */
  readonly kind: 'live' | 'nonsense';
  readonly from: string;
}

const PARALLEL = 'tests/fixtures/parallel';
const SEARCH_RECORDINGS: Readonly<Record<string, readonly string[]>> = {
  q1: ['search-max-results', 'search-deep', 'search-success'],
  q2: ['fixed-q2-deep', 'fixed-q2-fast'],
  q3: ['fixed-q3-deep', 'fixed-q3-fast'],
  q4: ['fixed-q4-deep', 'fixed-q4-fast'],
  q5: ['fixed-q5-deep', 'fixed-q5-fast'],
  q6: ['fixed-q6-deep', 'fixed-q6-fast'],
  q7: ['fixed-q7-deep', 'fixed-q7-fast'],
};

interface SearchFixture {
  readonly request: { readonly body: { readonly search_queries: readonly string[] } };
  readonly response: { readonly body: { readonly results: readonly { readonly url: string; readonly title?: string | null; readonly excerpts: readonly string[] }[] } };
}

/**
 * The results that the recorded live searches of T021 (2026-11-29) returned for seven queries. Each query has its
 * recordings in the order of `SEARCH_RECORDINGS`. A page that two recordings return is in the set once, with the title
 * and the excerpt of its first recording. The title and the snippet are those that the adapter of Parallel states
 * (`pageTitleOf`, `snippetOfParts`). The order is stable: a label file names a result by its place in this list.
 */
export function searchResults(): readonly SearchResult[] {
  const results: SearchResult[] = [];
  for (const [id, recordings] of Object.entries(SEARCH_RECORDINGS)) {
    const seen = new Set<string>();
    let text: string | undefined;
    for (const recording of recordings) {
      const file = `${PARALLEL}/${recording}.json`;
      const fixture = jsonOf(file) as SearchFixture;
      const query = fixture.request.body.search_queries[0];
      if (query === undefined) throw new Error(`${file} states no query.`);
      if (text === undefined) text = query;
      if (query !== text) throw new Error(`${file} states the query "${query}", and the first recording states "${text}".`);
      for (const [index, page] of fixture.response.body.results.entries()) {
        if (seen.has(page.url)) continue;
        seen.add(page.url);
        const from = `${file}#/response/body/results/${index}`;
        results.push({
          query: { id, text, kind: id === 'q7' ? 'nonsense' : 'live', from: `${file}#/request/body/search_queries/0` },
          file,
          recording,
          index,
          url: page.url,
          from,
          title: pageTitleOf({ url: page.url, title: page.title }, `results[${index}].title`, SITE),
          snippet: snippetOfParts(page.excerpts),
        });
      }
    }
  }
  return results;
}

export interface Document extends Source {
  readonly id: string;
  readonly content: string;
  readonly from: string;
}

export interface FixtureAnswer {
  readonly expected_answers: readonly string[];
  readonly expected_confidence: string;
}

export interface FixtureCase {
  readonly id: string;
  readonly question: string;
  /** The label of the intent that the fixture states for the question (`classifications[0].decision.label`). */
  readonly intentOfFixture: string;
  readonly requiredQuestions: readonly { readonly id: string; readonly text: string; readonly importance: number }[];
  /** The claims that the fixture adapter of the research model stated, with the document that each quote names. */
  readonly claims: readonly { readonly text: string; readonly quote: string; readonly document: string }[];
}

/** The twelve documents and the four cases of the fixture `modegolden` (invented documents of `example.org`). */
export const MODEGOLDEN = 'eval/modegolden/fixtures.json';
export const KEY = 'eval/modegolden/key.json';

export function modegolden(): { readonly documents: readonly Document[]; readonly cases: readonly FixtureCase[]; readonly answers: Readonly<Record<string, FixtureAnswer>> } {
  const fixture = jsonOf(MODEGOLDEN) as {
    documents: readonly { id: string; title: string; snippet: string; content: string }[];
    cases: readonly {
      id: string;
      question: string;
      classifications: readonly { decision: { label: string } }[];
      plan: { requiredQuestions: { id: string; text: string; importance: number }[] };
      claims: readonly { text: string; quote: string; document: string }[];
    }[];
  };
  return {
    documents: fixture.documents.map(({ id, title, snippet, content }) => ({ id, title, snippet, content, from: `${MODEGOLDEN}#/documents/${id}` })),
    cases: fixture.cases.map((fixtureCase) => ({
      id: fixtureCase.id,
      question: fixtureCase.question,
      intentOfFixture: fixtureCase.classifications[0]?.decision.label ?? '',
      requiredQuestions: fixtureCase.plan.requiredQuestions,
      claims: fixtureCase.claims,
    })),
    answers: jsonOf(KEY) as Record<string, FixtureAnswer>,
  };
}

/** A page of the recorded live extraction of T021 (2026-11-29), by a part of its link. */
export const EXTRACT_FIXTURE = `${PARALLEL}/extract-success.json`;

export function extractedPage(urlPart: string): { readonly url: string; readonly content: string; readonly file: string; readonly from: string } {
  const file = EXTRACT_FIXTURE;
  const fixture = jsonOf(file) as { response: { body: { results: readonly { url: string; full_content: string | null }[] } } };
  const [index, page] = fixture.response.body.results.entries().find(([, page]) => page.url.includes(urlPart)) ?? [];
  if (page === undefined) throw new Error(`${file} has no page whose link contains "${urlPart}".`);
  return { url: page.url, content: page.full_content ?? '', file, from: `${file}#/response/body/results/${index}/full_content` };
}

/** The file of a recorded request of the fixtures `tests/fixtures/jev`. */
export const jevFixture = (name: string): string => `tests/fixtures/jev/${name}.json`;

/** The state of a recorded request of the fixtures `tests/fixtures/jev`. */
export function jevState(name: string): { readonly state: unknown; readonly file: string; readonly from: string } {
  const file = jevFixture(name);
  const fixture = jsonOf(file) as { request: { body: { state: unknown } } };
  return { state: fixture.request.body.state, file, from: `${file}#/request/body/state` };
}

/** The JSON that the answer of the research model states in a recorded stream of T018 (2026-11-29 and 2026-12-01). */
export const cerebrasFixture = (name: string): string => `tests/fixtures/cerebras/${name}.json`;

export function plannedJson(name: string): { readonly value: unknown; readonly file: string; readonly from: string } {
  const file = cerebrasFixture(name);
  const fixture = jsonOf(file) as { response: { body: string } };
  const text: string[] = [];
  for (const line of fixture.response.body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') continue;
    for (const choice of (JSON.parse(payload) as { choices?: { delta?: { content?: string } }[] }).choices ?? []) {
      if (choice.delta?.content) text.push(choice.delta.content);
    }
  }
  return { value: JSON.parse(text.join('')) as unknown, file, from: `${file}#/response/body` };
}

/** The twelve tasks of the development manifest, by reference. The text of a question comes from the local cache of the datasets when it exists. */
export function developmentTasks(): readonly (QuestionReference & { readonly text?: string })[] {
  const manifestFile = 'eval/manifests/development-v1.json';
  const manifest = jsonOf(manifestFile) as {
    benchmarks: Record<string, { publisher: string; revision: string; file: string; sha256: string; tasks: { id: string; row: number }[] }>;
  };
  const tasks: (QuestionReference & { text?: string })[] = [];
  // The directory of the cache is that of the evaluation harness (`eval/harness/batch.py`): `XDG_CACHE_HOME`, or `.cache` of the home directory.
  const cache = join(process.env.XDG_CACHE_HOME || join(process.env.HOME ?? '', '.cache'), 'deep-sprinter/datasets');
  for (const [benchmark, group] of Object.entries(manifest.benchmarks)) {
    const file = join(cache, group.publisher.replaceAll('/', '__'), group.revision, group.file);
    let rows: Record<string, unknown>[] | undefined;
    try {
      const text = readFileSync(file, 'utf8');
      rows = text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
      if (digest(text) !== group.sha256) throw new Error(`The digest of ${file} is not the digest of the manifest.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const field = rows !== undefined && 'problem' in rows[0]! ? 'problem' : 'prompt';
    for (const task of group.tasks) {
      const text = rows?.[task.row]?.[field];
      tasks.push({
        benchmark,
        publisher: group.publisher,
        revision: group.revision,
        file: group.file,
        sha256: group.sha256,
        row: task.row,
        field,
        taskId: task.id,
        questionSha256: typeof text === 'string' ? digest(text) : '',
        ...(typeof text === 'string' ? { text } : {}),
      });
    }
  }
  return tasks;
}

export const digestOf = digest;

/** Collects the groups, the items and the excluded decisions of the label files. */
export class SetBuilder {
  readonly groups: Group[] = [];
  readonly items: Item[] = [];
  readonly excluded: Excluded[] = [];
  private readonly ids = new Set<string>();
  private readonly places = new Map<string, Set<DecisionType>>();

  private use(id: string): void {
    if (this.ids.has(id)) throw new Error(`The set states the identifier "${id}" twice.`);
    this.ids.add(id);
  }

  private claim(group: string, slot: number, decisionType: DecisionType): string {
    const place = `${group}:${slot}`;
    const types = this.places.get(place) ?? new Set<DecisionType>();
    if (types.has(decisionType)) throw new Error(`The set states two labels or exclusions for ${decisionType} at ${place}.`);
    types.add(decisionType);
    this.places.set(place, types);
    return place;
  }

  /** Adds the input of one method of the adapter. `files` are the paths of the files that the input comes from. */
  group(id: string, method: Method, input: unknown, files: readonly string[] = [], purpose: 'calibration' | 'latency' = 'calibration'): string {
    this.use(id);
    this.groups.push({ id, method, input, purpose, evidence: [...new Set(files)].map((file) => evidence(file).id) });
    return id;
  }

  /** Adds a call of one item that measures the latency. `batch` is the group of the batch that has the item. */
  latency(id: string, method: Method, input: unknown, batch: string, files: readonly string[] = []): string {
    this.use(id);
    this.groups.push({ id, method, input, purpose: 'latency', batch, evidence: [...new Set(files)].map((file) => evidence(file).id) });
    return id;
  }

  /**
   * Adds a question of a benchmark by reference. The set states no text of a benchmark. `input` states the parts of
   * the input that are not the question, as the names of the labels of a classification.
   */
  referenced(id: string, method: Method, reference: QuestionReference, file: string, input: unknown = {}): string {
    this.use(id);
    this.groups.push({ id, method, purpose: 'calibration', input, reference, evidence: [evidence(file).id] });
    return id;
  }

  item(decisionType: DecisionType, group: string, slot: number, label: Label, rationale: string, provenance: Provenance, rule?: GapRule): void {
    const id = `${decisionType}:${this.claim(group, slot, decisionType)}`;
    this.use(id);
    this.items.push({ id, decisionType, group, slot, label, rationale, provenance, ...(rule === undefined ? {} : { rule }) });
  }

  /** A decision of the group whose label a careful reader can dispute. The measurement records the answer and counts no error. */
  exclude(decisionType: DecisionType, group: string, slot: number, reason: string): void {
    const id = `${decisionType}:${this.claim(group, slot, decisionType)}`;
    this.use(id);
    this.excluded.push({ id, decisionType, group, slot, reason });
  }

  set(): DecisionSet {
    const groupIds = new Set(this.groups.map(({ id }) => id));
    for (const entry of [...this.items, ...this.excluded]) {
      if (!groupIds.has(entry.group)) throw new Error(`"${entry.id}" names the group "${entry.group}", and the set has no group with that name.`);
      if (!TYPES_OF[this.groups.find(({ id }) => id === entry.group)!.method].includes(entry.decisionType)) {
        throw new Error(`"${entry.id}" states a decision type that the method of its group does not make.`);
      }
    }
    return { version: SET_VERSION, labeler: LABELER, evidence: [...evidenceOf.values()], groups: this.groups, items: this.items, excluded: this.excluded };
  }
}

/** The digest of the labels and of the inputs of the set. A change of a label or of a text of an input changes it. */
export function digestOfSet(set: DecisionSet): string {
  const canonical = JSON.stringify({ groups: set.groups, items: set.items, excluded: set.excluded });
  return digest(canonical);
}

/** The JSON of the set, as the builder writes it to its file. */
export function writeSet(set: DecisionSet): string {
  return `${JSON.stringify(set, null, 1)}\n`;
}
