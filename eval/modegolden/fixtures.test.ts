import { expect, test } from 'bun:test';
import {
  FIXTURE_CASE_KINDS,
  FIXTURE_TIME_MS,
  containsText,
  createFixtureProviders,
  loadFixtureSet,
  type CallContext,
  type FixtureProviders,
} from '../../src/providers/index';
import expectedScores from './expected-scores.json';
import fixtures from './fixtures.json';
import key from './key.json';

/** The intents of spec.md section 4.2. The classification of each case stores one. */
const MODES = ['lookup', 'extraction', 'comparison', 'synthesis'];
const UNANSWERED = /^No captured evidence answers the required question "(.+?)"\.?$/;

const CONTEXT: CallContext = Object.freeze({
  runId: 'run_modegolden',
  taskId: 'task_1',
  traceId: 'trace_1',
  deadlineMs: FIXTURE_TIME_MS + 60_000,
  reservationId: 'reservation_1',
  signal: new AbortController().signal,
});

const idOfUrl = new Map(fixtures.documents.map((document) => [document.url, document.id]));

/** The documents that a search returns, in their rank order. */
async function found(providers: FixtureProviders, query: string): Promise<string[]> {
  const results = await providers.search.search({ query }, CONTEXT);
  return results.map(({ url }) => idOfUrl.get(url) ?? url);
}

/** The question of a case and the query of each branch of its plan. */
function queriesOf(fixture: (typeof fixtures.cases)[number]): string[] {
  return [fixture.question, ...fixture.plan.branches.flatMap((branch) => branch.queries)];
}

test('the set has one case for each intent, one case of each kind at least, and a key for each case', () => {
  const { cases, documents } = loadFixtureSet(fixtures);
  expect(cases).toHaveLength(4);
  expect(new Set(cases.map((fixture) => fixture.kind))).toEqual(new Set(FIXTURE_CASE_KINDS));
  expect(fixtures.cases.map((fixture) => fixture.classifications[0]?.decision.label).sort()).toEqual([...MODES].sort());
  expect(cases.map(({ id }) => id).sort()).toEqual(Object.keys(key).sort());
  expect(documents).toHaveLength(new Set(documents.map(({ id }) => id)).size);
  for (const fixture of fixtures.cases) {
    for (const branch of fixture.plan.branches) {
      expect(fixture.analyses.some((analysis) => analysis.branchId === branch.id)).toBe(true);
    }
  }
});

test('each expected answer is a claim of its case, or names a required question that no branch can answer', () => {
  for (const fixture of fixtures.cases) {
    const questionOf = new Map(fixture.plan.requiredQuestions.map((question) => [question.text, question]));
    const claims = fixture.claims.map((claim) => claim.text.toLowerCase());
    for (const answer of key[fixture.id as keyof typeof key].expected_answers) {
      const unanswered = UNANSWERED.exec(answer);
      if (unanswered) {
        expect(questionOf.has(unanswered[1] ?? '')).toBe(true);
      } else {
        expect(claims.some((claim) => claim.includes(answer.toLowerCase()))).toBe(true);
      }
      expect(fixture.question.toLowerCase()).not.toContain(answer.toLowerCase());
    }
  }
});

test('the quote of each claim occurs in the snippet that a search returns', () => {
  for (const fixture of fixtures.cases) {
    for (const claim of fixture.claims) {
      const document = fixtures.documents.find((candidate) => candidate.id === claim.document);
      expect(document).toBeDefined();
      expect(containsText(document?.snippet ?? '', claim.quote)).toBe(true);
    }
  }
});

test('each search that finds a document puts the documents with claims first and in the order of the set', async () => {
  // The searches of one branch run together, and each one adds its sources to the ledger when it ends. The numbers
  // of the citations stay the same only when each search that finds a document gives the cited documents its first
  // places. A search that finds nothing records no source.
  const providers = createFixtureProviders({ environment: 'test', fixtures });
  for (const fixture of fixtures.cases) {
    const cited = fixtures.documents
      .filter((document) => fixture.claims.some((claim) => claim.document === document.id))
      .map(({ id }) => id);
    for (const query of queriesOf(fixture)) {
      const order = await found(providers, query);
      if (order.length > 0) expect(order.slice(0, cited.length)).toEqual(cited);
    }
  }
});

test('a required question without an answer belongs to a branch whose searches find no document with a claim', async () => {
  const providers = createFixtureProviders({ environment: 'test', fixtures });
  for (const fixture of fixtures.cases) {
    const claims = new Set(fixture.claims.map((claim) => claim.document));
    const answerless = new Set<string>();
    for (const branch of fixture.plan.branches) {
      const results = await Promise.all(branch.queries.map((query) => found(providers, query)));
      if (results.flat().some((id) => claims.has(id))) continue;
      for (const id of branch.requiredQuestionIds) answerless.add(fixture.plan.requiredQuestions.find((q) => q.id === id)?.text ?? '');
    }
    const expected = key[fixture.id as keyof typeof key].expected_answers
      .map((answer) => UNANSWERED.exec(answer)?.[1])
      .filter((text): text is string => text !== undefined);
    expect(expected.sort()).toEqual([...answerless].sort());
  }
});

test('the searches of a case find only the documents of that case, and each document is found', async () => {
  const providers = createFixtureProviders({ environment: 'test', fixtures });
  const owner = new Map<string, string>();
  for (const fixture of fixtures.cases) {
    for (const query of queriesOf(fixture)) {
      for (const id of await found(providers, query)) {
        expect(owner.get(id) ?? fixture.id).toBe(fixture.id);
        owner.set(id, fixture.id);
      }
    }
  }
  expect([...owner.keys()].sort()).toEqual(fixtures.documents.map(({ id }) => id).sort());
});

test('the expected scores agree with the key', () => {
  const cases = expectedScores.cases as Record<string, { expected: number; expected_confidence: string }>;
  expect(Object.keys(cases).sort()).toEqual(Object.keys(key).sort());
  for (const [id, entry] of Object.entries(key)) {
    expect(cases[id]?.expected).toBe(entry.expected_answers.length);
    expect(cases[id]?.expected_confidence).toBe(entry.expected_confidence);
  }
});
