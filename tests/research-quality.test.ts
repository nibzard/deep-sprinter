import { expect, test } from 'bun:test';
import { acceptExtraction } from '../src/providers/generation/answers';
import { planUser } from '../src/providers/generation/prompts';
import { extractionAnswerSchema } from '../src/providers/generation/schemas';
import { assessCoverage } from '../src/research/evidence/consolidate';
import type { ResearchClaim } from '../src/research/evidence/index';
import { researchTimeWindow, timeInResearchWindow } from '../src/research/runs/time-window';

const NOW = '2026-12-07T21:57:00.000Z';
const TOPIC = 'What open-source tools launched in the last 48 hours?';
const WINDOW = { start: '2026-12-05T21:57:00.000Z', end: NOW };

test('a rolling evidence window is anchored to the run clock and handles date precision', () => {
  expect(researchTimeWindow(TOPIC, NOW)).toEqual(WINDOW);
  expect(researchTimeWindow('Which ones launched in the past two years?', NOW)).toBeUndefined();
  expect(researchTimeWindow('Compare the last 7 days and the last 30 days', NOW)).toBeUndefined();
  expect(planUser(TOPIC, NOW)).toContain(WINDOW.start);
  expect(timeInResearchWindow('2026-11-24', WINDOW)).toBe(false);
  expect(timeInResearchWindow('2026-12-05', WINDOW)).toBe(false);
  expect(timeInResearchWindow('2026-12-05T23:00:00+01:00', WINDOW)).toBe(true);
  expect(timeInResearchWindow('2026-12-06', WINDOW)).toBe(true);
  expect(timeInResearchWindow('2026-12-07T21:58:00Z', WINDOW)).toBe(false);
  expect(timeInResearchWindow('2026-11-31', WINDOW)).toBe(false);
});

test('dated extraction leaves out older, undated and ungrounded events and covers only named questions', () => {
  const requiredQuestions = [
    { id: 'release', text: 'Which tools launched within the window?', importance: 1 },
    { id: 'license', text: 'Which license covers each release?', importance: 1 },
  ];
  const quote = 'Tool A was released on 2026-12-06.';
  const answer = acceptExtraction({ claims: [
    { source: 0, quote, text: quote, coveredQuestions: [0, 0, 20], eventTime: '2026-12-06' },
    { source: 0, quote, text: 'Out of date', coveredQuestions: [0], eventTime: '2026-11-24' },
    { source: 0, quote, text: 'Date unknown', coveredQuestions: [0], eventTime: null },
    { source: 0, quote: 'An invented quote.', text: 'Uncited', coveredQuestions: [1], eventTime: '2026-12-06' },
  ] }, {
    sources: [{ id: 'source' }], passages: [{ sourceId: 'source', text: quote }], requiredQuestions, timeWindow: WINDOW,
  }, extractionAnswerSchema(1).shape.claims.element);
  expect(answer).toEqual({ ok: true, value: { claims: [{ sourceId: 'source', quote, text: quote, requiredQuestionIds: ['release'], eventTime: '2026-12-06' }] } });
  if (!answer.ok) throw new Error('Expected the dated extraction to succeed');
  const links = [...answer.value.claims[0]!.requiredQuestionIds!];
  const claims = [{ id: 'claim-1', requiredQuestionIds: links, status: 'supported' }] as ResearchClaim[];
  expect(assessCoverage(claims, { question: TOPIC, requiredQuestions, branches: [] }).map(({ state }) => state)).toEqual(['covered', 'missing']);
});
