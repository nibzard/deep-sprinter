import { expect, test } from 'bun:test';
import { createJevDecisionProvider, GAP_IMPORTANCE_LEVELS, GAP_NOVELTY_LEVELS, ratingOf, skippedGap, type GapScore } from '../src/providers/index';
import { createEvidenceLedger, setPlan } from '../src/research/evidence/index';
import { coverageState, materialQuestions } from '../src/research/evidence/material';
import { admitRun, type ResearchRun } from '../src/research/runs/index';
import type { ResearchAttempt } from '../src/service/run-loop';
import type { StoredTask } from '../src/service/index';
import { gapValue, rankGap, type Gap } from '../src/worker/followup';
import { rateLimitUntil, researchAdmission } from '../src/worker/research-admission';
import { OPERATIONS_CONFIGURATION } from '../src/worker/settings';

const NOW = Date.UTC(2026, 11, 1, 10);
const missing: Gap = { id: 'gap-1', text: 'Which trains run on Sundays?', importance: 1, state: 'missing', version: 'missing' };
const estimate = { latencyMs: 2_000, costMicroUsd: 5_000, readyAt: 0 };

test('priority uses the rule, coverage and bounded ratings', () => {
  const score = (confidence: number): GapScore => ({
    source: 'decision_provider',
    importance: ratingOf({ score: 0, confidence }, GAP_IMPORTANCE_LEVELS, 0.7),
    novelty: ratingOf({ score: 0, confidence }, GAP_NOVELTY_LEVELS, 0.7),
  });
  const base = rankGap(missing, estimate, 'balanced');
  expect(base).toEqual({ priority: 0.85 / (2_000 + 35_000 * 0.005 + 1), critical: true, worthwhile: true });
  expect(rankGap(missing, estimate, 'balanced', skippedGap())).toEqual(base);
  const uncertain = rankGap(missing, estimate, 'balanced', score(0.6));
  const certain = rankGap(missing, estimate, 'balanced', score(0.9));
  expect(uncertain.priority).toBeLessThan(base.priority);
  expect(certain.priority).toBeLessThan(uncertain.priority);
  expect([uncertain.critical, certain.critical]).toEqual([true, false]);
  // An uncertain rating moves the value of the rule by a tenth of its level, and a certain rating by a quarter.
  expect(gapValue(missing, score(0.6)).importance).toBeCloseTo(1 - 0.1 * 0.6);
  expect(gapValue(missing, score(0.9)).importance).toBeCloseTo(1 - 0.25 * 0.9);
  expect(gapValue({ ...missing, state: 'partial' }, score(0.9)).uncertainty).toBe(0.65);
  expect(rankGap({ ...missing, state: 'covered' }, estimate, 'quality', score(0.9)).priority).toBe(0);
});

test('a required question is material from the importance 0.8, and a question without an assessment is missing', () => {
  const created = createEvidenceLedger({ runId: 'run-test', question: missing.text, referenceTime: new Date(NOW).toISOString() });
  if (!created.success) throw new Error(created.error.message);
  const planned = setPlan(created.ledger, {
    question: missing.text,
    requiredQuestions: [
      { id: 'high', text: 'Which trains run on Sundays?', importance: 1 },
      { id: 'edge', text: 'Which trains run at night?', importance: 0.8 },
      { id: 'low', text: 'Which trains have tables?', importance: 0.79 },
    ],
    branches: [{ id: 'b-1', objective: 'Find the trains.', requiredQuestionIds: ['high'], queries: ['Sunday trains'] }],
  });
  if (!planned.success) throw new Error(planned.error.message);
  expect(materialQuestions(planned.ledger).map(({ id }) => id)).toEqual(['high', 'edge']);
  expect(coverageState(planned.ledger, 'high')).toBe('missing');
});

test('the tuning values of the run set the balanced preference, and optimizeFor moves them', () => {
  const partial = { ...missing, state: 'partial' } as const;
  const balanced = { followUpCostWeight: 35_000, followUpMinBenefitPercent: 20 };
  // The values of the presets are the preference that the ranking had before the tuning values.
  expect(rankGap(missing, estimate, 'balanced', undefined, balanced)).toEqual(rankGap(missing, estimate, 'balanced'));
  // A larger cost weight gives the cost of a follow-up more weight in the denominator of the priority.
  const heavy = rankGap(missing, estimate, 'balanced', undefined, { ...balanced, followUpCostWeight: 70_000 });
  expect(heavy.priority).toBe(0.85 / (2_000 + 70_000 * 0.005 + 1));
  expect(heavy.priority).toBeLessThan(rankGap(missing, estimate, 'balanced').priority);
  // A larger least benefit skips a follow-up of a smaller gain. The partial gap has a benefit of 1 * 0.65 * 0.55.
  expect(rankGap(partial, estimate, 'balanced', undefined, balanced).worthwhile).toBe(true);
  expect(rankGap(partial, estimate, 'balanced', undefined, { ...balanced, followUpMinBenefitPercent: 36 }).worthwhile).toBe(false);
  // `latency` lets a cost weigh 3.5 times more and needs twice the benefit. `quality` lets a cost weigh 80/35 as much
  // and needs 60 percent of the benefit.
  const tuning = { followUpCostWeight: 70_000, followUpMinBenefitPercent: 10 };
  expect(rankGap(missing, estimate, 'latency', undefined, tuning).priority).toBe(0.85 / (2_000 + 70_000 * 10 / 35 * 0.005 + 1));
  expect(rankGap(missing, estimate, 'quality', undefined, tuning).priority).toBe(0.85 / (2_000 + 70_000 * 80 / 35 * 0.005 + 1));
  // A partial gap of the importance 0.4 has a benefit of 0.143, and one of the importance 0.2 has 0.0715.
  const small = { ...partial, importance: 0.4 };
  expect([rankGap(small, estimate, 'balanced', undefined, tuning).worthwhile, rankGap(small, estimate, 'latency', undefined, tuning).worthwhile, rankGap(small, estimate, 'quality', undefined, tuning).worthwhile]).toEqual([true, false, true]);
  const tiny = { ...partial, importance: 0.2 };
  expect([rankGap(tiny, estimate, 'balanced', undefined, tuning).worthwhile, rankGap(tiny, estimate, 'quality', undefined, tuning).worthwhile]).toEqual([false, true]);
});

test('quality pursues a partial answer that the latency preference skips', () => {
  const partial = { ...missing, state: 'partial' } as const;
  expect(rankGap(partial, estimate, 'latency').worthwhile).toBe(false);
  expect(rankGap(partial, estimate, 'quality').worthwhile).toBe(true);
});

/** The record of a branch task of the run that ended after a queue of 900 ms. */
const recordOf = (run: ResearchRun): StoredTask => ({
  id: 1, taskKey: 'branch-1', taskType: 'research.branch', runId: run.id, state: 'succeeded', attempt: 1,
  input: { gap: missing.text }, result: null, error: null, resultSeq: 1, queueName: null, absurdTaskId: null,
  createdAt: run.createdAt, startedAt: new Date(NOW + 900).toISOString(), updatedAt: run.createdAt, completedAt: run.createdAt,
});

function admitted(): ResearchRun {
  const result = admitRun('owner', {
    topic: missing.text, depth: 'quick', harness: { type: 'massively_parallel', maxSearchRequests: 4, maxCostUsd: 0.08 },
  }, OPERATIONS_CONFIGURATION, { id: 'run-test', createdAt: new Date(NOW).toISOString() });
  if (!result.success) throw new Error(result.error.message);
  return result.run;
}

test('telemetry prices work and protects the finalization reserve', () => {
  const run = admitted();
  const task = recordOf(run);
  const search: ResearchAttempt = {
    taskId: task.taskKey, provider: 'parallel', operation: 'search', status: 'succeeded', durationMs: 1_100,
    charge: { costMicroUsd: 6_000 }, reservation: { requests: 1, costMicroUsd: 5_000 },
  };
  const pending: ResearchAttempt = {
    taskId: 'running-call', provider: 'fixture', operation: 'plan', status: 'pending', reservation: { requests: 1, costMicroUsd: 9_000 },
  };
  const admission = researchAdmission({ run, tasks: [task] }, [search, pending]);
  // The estimate reads the queue and the search that succeeded. The claims and the analysis have no measurement.
  const measured = admission.estimate(['broad'], 'deep');
  expect(measured).toEqual({ latencyMs: 2_850, costMicroUsd: 10_500, readyAt: 0 });
  expect(admission.requestRoom()).toBe(3);
  expect(admission.fits(measured)).toBe(false);
  expect(admission.fits({ ...measured, costMicroUsd: 9_000 })).toBe(true);
  admission.add({ ...measured, costMicroUsd: 9_000 }, 3);
  expect(admission.requestRoom()).toBe(0);
  expect(admission.fits({ ...measured, costMicroUsd: 1 })).toBe(false);
});

test('a refusal of a provider holds the searches of that provider until the delay that it stated ends', () => {
  const run = admitted();
  const refused: StoredTask = {
    ...recordOf(run), taskKey: 'branch-refused', state: 'succeeded', completedAt: new Date(NOW + 400).toISOString(),
    result: { failedQueries: [
      { query: 'Sunday trains', error: { code: 'rate_limited', provider: 'parallel', retryAfterMs: 600 } },
      // A refusal that states no delay: the admission expects the default wait.
      { query: 'Holiday trains', error: { code: 'rate_limited', provider: 'exa' } },
      // A query that failed for another reason holds nothing.
      { query: 'Night trains', error: { code: 'timeout', provider: 'parallel', retryAfterMs: 9_000 } },
    ] },
  };
  const failed: StoredTask = {
    ...recordOf(run), taskKey: 'branch-failed', state: 'failed', completedAt: new Date(NOW + 700).toISOString(), result: null,
    error: { code: 'rate_limited', provider: 'exa', retryAfterMs: 200 },
  };
  const open: StoredTask = { ...recordOf(run), taskKey: 'branch-open', state: 'running', completedAt: null, result: null };
  expect(rateLimitUntil('parallel', [refused, failed, open])).toBe(NOW + 1_000);
  expect(rateLimitUntil('exa', [refused, failed])).toBe(NOW + 1_400);
  expect(rateLimitUntil(undefined, [refused, failed])).toBe(NOW + 1_400);
  expect(rateLimitUntil('another-provider', [refused, failed])).toBe(0);
  expect(rateLimitUntil('parallel', [open])).toBe(0);
  const providers = { broad: 'parallel', semantic: 'exa', niche: 'exa', independent: 'exa' };
  const admission = researchAdmission({ run, tasks: [refused, failed] }, [], providers);
  expect(admission.estimate(['broad'], 'deep').readyAt).toBe(NOW + 1_000);
  expect(admission.estimate(['semantic', 'niche'], 'deep').readyAt).toBe(NOW + 1_400);
  // A search of a provider that refused nothing starts at once.
  expect(researchAdmission({ run, tasks: [refused, failed] }, [], { ...providers, broad: 'another-provider' }).estimate(['broad'], 'deep').readyAt).toBe(0);
});

test('Jev sends both ratings for each gap in one request', async () => {
  const gaps = ['Sunday service', 'Holiday service'].map((gap) => ({ question: missing.text, covered: 'Weekday service', gap }));
  const requests: { state: unknown; questions: Record<string, { instructions: string }> }[] = [];
  const provider = createJevDecisionProvider({
    apiKey: 'test-fixture', now: () => NOW,
    fetch: async (_endpoint, init) => {
      const body = JSON.parse(String(init.body)) as typeof requests[number];
      requests.push(body);
      const answers = Object.fromEntries(Object.keys(body.questions).map((id, index) => [id, {
        type: 'score', score: index + 1, probabilities: { [index + 1]: 1 }, confidence: 1,
      }]));
      return Response.json({ model: 'jev-1.14', answers });
    },
  });
  const context = {
    runId: 'run-test', taskId: 'rating-task', traceId: 'trace-test', reservationId: 'reserve-test',
    deadlineMs: NOW + 1_000, signal: new AbortController().signal,
  };
  const scores = await provider.scoreGaps!(gaps, context);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.state).toEqual({ gaps });
  expect(Object.keys(requests[0]?.questions ?? {})).toEqual(['gap_0_importance', 'gap_0_novelty', 'gap_1_importance', 'gap_1_novelty']);
  expect(requests[0]?.questions.gap_1_novelty?.instructions).toContain('state.gaps[1].covered');
  expect(scores.map(({ importance, novelty }) => [importance.level, novelty.level])).toEqual([[1, 2], [3, 4]]);
  expect(await provider.ledger.listAttempts('run-test')).toHaveLength(1);
  const single = await provider.scoreGap(gaps[0]!, { ...context, reservationId: 'reserve-single' });
  expect(single).toMatchObject({ importance: { level: 1 }, novelty: { level: 2 } });
  expect(requests[1]?.state).toEqual(gaps[0]);
  expect(Object.keys(requests[1]?.questions ?? {})).toEqual(['importance', 'novelty']);
});
