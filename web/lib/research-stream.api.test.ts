import { expect, test } from 'bun:test';
import { createApiHandler } from '../../src/api/index';
import { createResearchService, InMemoryRunStore } from '../../src/service/index';
import { createResearchClient } from './research-client';
import type { ResearchState } from './research-state';
import { subscribeToResearchRun } from './research-stream';
import { at, origin, runId } from './research-test-fixtures';

/** The service and the API of the project on a store in memory. The client reaches the API through its `fetch`. */
function fixture() {
  const store = InMemoryRunStore.open({ now: () => at });
  const apiKey = crypto.randomUUID();
  const service = createResearchService({
    store,
    configuration: {
      writerModes: ['default'],
      research: { provider: 'fixture', model: 'research' },
      frontier: null,
      calibration: { providerId: 'fixture', modelId: 'judge', version: '1', thresholds: { duplicate: 0.8 } },
    },
    identity: { newRunId: () => runId, now: () => at },
  });
  const handle = createApiHandler({ service, apiKey, environment: 'test' });
  const client = createResearchClient({ apiKey, baseUrl: origin, fetch: (url, init) => handle(new Request(url, init)) });
  return { client, service, store };
}

/** One page that follows the run. `stop` closes its subscription when the test ends. */
function follower(client: ReturnType<typeof createResearchClient>) {
  const states: ResearchState[] = [];
  const controller = new AbortController();
  const done = subscribeToResearchRun(client, { runId, onState: (state) => { states.push(state); }, reconnectDelayMs: 0, signal: controller.signal });
  done.catch(() => undefined);
  return { states, done, stop: () => controller.abort() };
}

async function until(condition: () => boolean): Promise<void> {
  const limit = Date.now() + 4_000;
  while (!condition()) {
    if (Date.now() > limit) throw new Error('The stream did not deliver an event in time');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test('follows a run through the API from its start to its persisted report', async () => {
  const { client, service, store } = fixture();
  await client.createRun({ topic: 'A topic', harness: { type: 'massively_parallel' } }, 'test-request-01');
  const page = follower(client);
  let reloaded: ReturnType<typeof follower> | undefined;
  try {
    await until(() => page.states.length === 1);
    expect(page.states[0]).toMatchObject({ phase: 'live', status: 'queued', lastEventId: 0, startedAt: null });

    await service.advanceRun(runId, { to: 'researching' });
    await until(() => page.states.at(-1)?.lastEventId === 1);
    expect(page.states.at(-1)).toMatchObject({ status: 'running', startedAt: at });

    await service.publishEvents(runId, [
      { type: 'run.phase', phase: 'investigating' },
      { type: 'run.stats', activeBranches: 3, sourcesExamined: 12, findings: 1 },
    ]);
    await until(() => page.states.at(-1)?.lastEventId === 3);
    await service.stopResearch(runId, { reason: 'sufficient' });
    await service.publishEvents(runId, [
      { type: 'run.phase', phase: 'writing' },
      { type: 'report.started', version: 1 },
      { type: 'report.delta', version: 1, offset: 0, text: '## Draft 😀' },
    ]);
    await until(() => page.states.at(-1)?.lastEventId === 6);
    // No event after `run.started` announces a change of the status. The line of the view reads the phase.
    expect(page.states.at(-1)).toMatchObject({
      status: 'running', stopReason: null, runPhase: 'writing', stats: { activeBranches: 3, sourcesExamined: 12, findings: 1 },
      draft: { version: 1, text: '## Draft 😀', hasGap: false },
    });

    // A page that loads while the run writes its report gets the draft from the log, at the watermark of its snapshot.
    const loaded = follower(client);
    reloaded = loaded;
    await until(() => loaded.states.length === 1);
    expect(loaded.states[0]).toMatchObject({
      status: 'finalizing', stopReason: 'sufficient', startedAt: at, lastEventId: 6, draft: { version: 1, text: '## Draft 😀' },
    });

    // The worker stores the artifact before it publishes the completion.
    await store.transaction((tx) =>
      tx.reports.saveReport({ id: 'report_1', runId, version: 1, markdown: '# Persisted report', verificationStatus: 'verified', revised: false, createdAt: at }));
    await service.publishEvents(runId, [
      { type: 'report.delta', version: 1, offset: 10, text: ' and more' },
      { type: 'report.completed', artifactId: 'report_1', version: 1, revised: false, verificationStatus: 'verified' },
    ]);
    await service.advanceRun(runId, { to: 'verifying' });
    await service.advanceRun(runId, { to: 'completed' });

    // The page that followed the run from its start and the page that loaded in the middle end at the same state.
    // One member differs: only the snapshot says why the research stopped, and no event does.
    const live = await page.done;
    expect(live).toMatchObject({
      phase: 'report', status: 'completed', lastEventId: 9, startedAt: at, endedAt: at, stopReason: null, reason: null, draft: null,
      report: { version: 1, markdown: '# Persisted report', revised: false, verificationStatus: 'verified' },
    });
    expect(page.states.at(-3)).toMatchObject({ draft: { text: '## Draft 😀 and more' } });
    expect(await loaded.done).toEqual({ ...live, stopReason: 'sufficient' });

    // A page that loads after the end reads the snapshot, the log and the report. It opens no stream.
    const after = follower(client);
    try {
      await after.done;
      expect(after.states).toEqual([{ ...live, stopReason: 'sufficient' }]);
    } finally {
      after.stop();
    }
  } finally {
    page.stop();
    reloaded?.stop();
  }
});
