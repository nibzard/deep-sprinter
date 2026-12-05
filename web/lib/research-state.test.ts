import { expect, test } from 'bun:test';
import type { ResearchEvent, ResearchRunParams, VerificationStatus } from './research-contract';
import { artifact, card, eventOf, runId, snapshot } from './research-test-fixtures';
import { initialResearchState, researchReducer, stateFromSnapshot } from './research-state';
import type { ResearchState, ResearchStateEvent } from './research-state';

const startedAt = '2026-11-29T09:00:01.000Z';
const endedAt = '2026-11-29T09:04:00.000Z';

type DraftEvent = Extract<ResearchEvent, { type: 'report.started' | 'report.delta' }>;

const start = (id: number, version = 1): DraftEvent => eventOf(id, 'report.started', { version });
const delta = (id: number, version: number, offset: number, text: string): DraftEvent => eventOf(id, 'report.delta', { version, offset, text });
const completed = (id: number, version = 1, revised = false, verificationStatus: VerificationStatus = 'verified') =>
  eventOf(id, 'report.completed', { artifactId: 'artifact_1', version, revised, verificationStatus });

function drafted(...events: DraftEvent[]): ResearchState {
  return events.reduce((state, event) => researchReducer(state, event), stateFromSnapshot(snapshot()));
}

test('applies events idempotently and rejects stale card versions after removal', () => {
  // The cards of a snapshot come in the order of their rank. Cards of the same rank come in the order of their ID.
  const unordered = [card(1, 'finding_03', 1), card(1, 'finding_01', 2), card(1, 'finding_02', 1)];
  expect(unordered.map(({ id }) => id)).toEqual(['finding_03', 'finding_01', 'finding_02']);
  expect(stateFromSnapshot(snapshot({ findings: unordered })).findings).toEqual([unordered[2], unordered[0], unordered[1]]);

  const initial = stateFromSnapshot(snapshot({ eventWatermark: 3, findings: [card(2)] }));
  const stale = eventOf(4, 'finding.upserted', { finding: card(1) });
  const current = eventOf(5, 'finding.upserted', { finding: card(3) });
  const oldRemoval = eventOf(6, 'finding.removed', { findingId: card(3).id, version: 2 });
  const removal = eventOf(7, 'finding.removed', { findingId: card(3).id, version: 3 });

  const first = researchReducer(initial, stale);
  expect(first.findings).toEqual([card(2)]);
  expect(researchReducer(first, stale)).toBe(first);

  const updated = researchReducer(first, current);
  expect(updated.findings).toEqual([card(3)]);
  expect(researchReducer(updated, current)).toBe(updated);
  // The snapshot can hold a card above its watermark. Its event comes again, and the view does not change.
  const again = researchReducer(updated, eventOf(6, 'finding.upserted', { finding: card(3) }));
  expect(again).toEqual({ ...updated, lastEventId: 6 });
  // The list of the cards does not change, so the view gets the list that it has.
  expect(again.findings).toBe(updated.findings);
  const kept = researchReducer(again, oldRemoval);
  expect(kept.findings).toEqual([card(3)]);

  const removed = researchReducer(kept, removal);
  expect(removed.findings).toEqual([]);
  expect(researchReducer(removed, removal)).toBe(removed);
  // The card left at version 3. A card of that version stays out, and the next version comes back.
  expect(researchReducer(removed, eventOf(8, 'finding.upserted', { finding: card(3) })).findings).toEqual([]);
  expect(researchReducer(removed, eventOf(8, 'finding.upserted', { finding: card(4) })).findings).toEqual([card(4)]);
});

test('orders the cards of a list that cannot change, and keeps that list as it is', () => {
  const findings = [card(1, 'finding_03', 3), card(1, 'finding_02', 1), card(1, 'finding_01', 2)];
  Object.freeze(findings);

  const state = stateFromSnapshot(snapshot({ findings }));
  expect(state.findings.map(({ id }) => id)).toEqual(['finding_02', 'finding_01', 'finding_03']);
  expect(state.findings).not.toBe(findings);
  expect(findings.map(({ id }) => id)).toEqual(['finding_03', 'finding_02', 'finding_01']);
});

test('starts the run at run.started and replaces the phase and the counts with their events', () => {
  const running = researchReducer(stateFromSnapshot(snapshot({ status: 'queued' })), eventOf(1, 'run.started', { startedAt }));
  expect(running).toMatchObject({ phase: 'live', status: 'running', startedAt });
  const investigating = researchReducer(running, eventOf(2, 'run.phase', { phase: 'investigating' }));
  expect(investigating.runPhase).toBe('investigating');
  const counted = researchReducer(investigating, eventOf(3, 'run.stats', { activeBranches: 4, sourcesExamined: 12, findings: 2 }));
  expect(counted.stats).toEqual({ activeBranches: 4, sourcesExamined: 12, findings: 2 });
  // The counts are absolute. A later event replaces them, also when a count goes down.
  const fewer = researchReducer(counted, eventOf(4, 'run.stats', { activeBranches: 1, sourcesExamined: 12, findings: 3 }));
  expect(fewer.stats).toEqual({ activeBranches: 1, sourcesExamined: 12, findings: 3 });
  expect(researchReducer(fewer, eventOf(4, 'run.stats', { activeBranches: 9, sourcesExamined: 9, findings: 9 }))).toBe(fewer);
  // No run is open, or the event belongs to another run. The view does not change.
  expect(researchReducer(initialResearchState, eventOf(1, 'run.phase', { phase: 'writing' }))).toBe(initialResearchState);
  const other = { ...eventOf(2, 'run.stats', { activeBranches: 9, sourcesExamined: 9, findings: 9 }), runId: 'run_other' };
  expect(researchReducer(running, other)).toBe(running);
});

test('ignores an event of a type that the client does not know', () => {
  const live = stateFromSnapshot(snapshot());
  const unknown = { ...eventOf(1, 'run.phase', { phase: 'writing' }), type: 'run.future' } as unknown as ResearchStateEvent;
  const next = researchReducer(live, unknown);
  expect(next).toEqual({ ...live, lastEventId: 1 });
  expect(researchReducer(next, eventOf(2, 'run.phase', { phase: 'checking' })).runPhase).toBe('checking');
});

test('puts each chunk at its offset in code points and adds only the text that is new', () => {
  const first = drafted(start(1), delta(2, 1, 0, 'A😀B'));
  // The second chunk starts after the character outside the Basic Multilingual Plane. Its offset is 2 in code points
  // and 3 in code units.
  const state = researchReducer(first, delta(3, 1, 2, 'BC'));
  expect(state.draft).toMatchObject({ version: 1, text: 'A😀BC', codePoints: 4, hasGap: false });
  expect(researchReducer(state, delta(4, 1, 4, 'DE')).draft?.text).toBe('A😀BCDE');

  // A chunk that the draft already has changes nothing.
  const copyAgain = researchReducer(state, delta(3, 1, 2, 'BC'));
  expect(copyAgain).toBe(state);
  expect(researchReducer(state, delta(5, 1, 0, 'A😀B')).draft).toBe(state.draft);
  expect(researchReducer(state, delta(5, 1, 2, 'BC')).draft).toBe(state.draft);
  // A chunk with an offset inside the draft adds the part after its end only.
  expect(researchReducer(state, delta(5, 1, 3, 'CDEF')).draft).toMatchObject({ text: 'A😀BCDEF', codePoints: 7 });
});

test('keeps one draft: a chunk of another version changes nothing, and a new version drops the text before', () => {
  const live = stateFromSnapshot(snapshot());
  // A chunk before the start of a draft belongs to no draft.
  expect(researchReducer(live, delta(1, 1, 0, 'Orphan')).draft).toBeNull();
  const first = researchReducer(live, start(1));
  expect(first.draft).toMatchObject({ version: 1, text: '', codePoints: 0, hasGap: false });
  const state = researchReducer(first, delta(2, 1, 0, 'One'));
  for (const version of [0, 2]) {
    expect(researchReducer(state, delta(3, version, 0, 'Other')).draft).toBe(state.draft);
  }
  // A replay sends the start of the same version again. The draft stays.
  expect(researchReducer(state, start(3)).draft).toBe(state.draft);

  const second = researchReducer(state, start(3, 2));
  expect(second.draft).toMatchObject({ version: 2, text: '', codePoints: 0, hasGap: false });
  expect(researchReducer(second, delta(4, 1, 0, 'Late')).draft).toBe(second.draft);
  expect(researchReducer(second, start(4, 1)).draft).toBe(second.draft);
  expect(researchReducer(second, delta(4, 2, 0, 'New')).draft).toMatchObject({ version: 2, text: 'New' });
});

test('puts the text of a batch at the offset of its first chunk, as it does for single chunks', () => {
  const single = drafted(start(1), delta(2, 1, 0, 'Alpha '), delta(3, 1, 6, 'beta '), delta(4, 1, 11, 'gamma'));
  expect(single.draft).toMatchObject({ text: 'Alpha beta gamma', codePoints: 16 });
  // A batch is one event. Its offset is the offset of its first chunk and its text is the text of its chunks.
  const batch = drafted(start(1), delta(2, 1, 0, 'Alpha beta gamma'));
  expect(batch.draft).toEqual(single.draft);
  // A batch after a chunk with an offset inside the text of the batch adds the rest of the batch.
  const mixed = drafted(start(1), delta(2, 1, 0, 'Alpha '), delta(3, 1, 0, 'Alpha beta gamma'));
  expect(mixed.draft).toEqual(single.draft);
  expect(drafted(start(1), delta(2, 1, 0, 'Alpha beta gamma'), delta(3, 1, 6, 'beta ')).draft).toEqual(batch.draft);
});

test('lets a chunk without text change nothing, also when its offset is above the end of the draft', () => {
  const state = drafted(start(1), delta(2, 1, 0, 'One'));
  expect(researchReducer(state, delta(3, 1, 3, '')).draft).toBe(state.draft);
  expect(researchReducer(state, delta(3, 1, 9, ''))).toEqual({ ...state, lastEventId: 3 });
});

test('marks a draft that lacks a chunk when an offset is above its end', () => {
  const state = drafted(start(1), delta(2, 1, 0, 'One'));
  const hole = researchReducer(state, delta(3, 1, 5, 'six'));
  expect(hole.draft).toMatchObject({ text: 'One', codePoints: 3, hasGap: true });
  // The chunk that fills the hole extends the draft. The view can still say that a chunk came late.
  const filled = researchReducer(hole, delta(4, 1, 3, 'Fourfive'));
  expect(filled.draft).toMatchObject({ text: 'OneFourfive', codePoints: 11, hasGap: true });
});

test('shows the persisted artifact as the report at each completion, and never the text of the draft', () => {
  const draft = drafted(start(1), delta(2, 1, 0, '## Draft'), delta(3, 1, 8, ' body'));
  expect(draft.draft?.text).toBe('## Draft body');
  const cases = [
    { revised: true, verificationStatus: 'verified', persisted: artifact() },
    { revised: false, verificationStatus: 'partial', persisted: artifact({ status: 'partial', verificationStatus: 'partial' }) },
    { revised: false, verificationStatus: 'verified', persisted: artifact() },
  ] as const;
  for (const { revised, verificationStatus, persisted } of cases) {
    const event = completed(4, 1, revised, verificationStatus);
    const state = researchReducer(draft, event, persisted);
    expect(state).toMatchObject({
      phase: 'report', status: 'running', draft: null, lastEventId: 4,
      report: { version: 1, markdown: '# Persisted report', revised, verificationStatus },
    });
    expect(researchReducer(state, event, persisted)).toBe(state);
  }
});

test('moves the cursor and keeps the draft when the completion is old or its artifact has no report', () => {
  const draft = drafted(start(1), delta(2, 1, 0, '## Draft'));
  const noReport = researchReducer(draft, completed(3), artifact({ report: null, verificationStatus: null }));
  expect(noReport).toEqual({ ...draft, lastEventId: 3 });

  const second = drafted(start(1), delta(2, 1, 0, '## Draft'), start(3, 2), delta(4, 1, 0, '## New'));
  const old = researchReducer(second, completed(5, 1, true), artifact());
  expect(old).toEqual({ ...second, lastEventId: 5 });

  // A report on screen stays until a draft of the next version starts.
  const report = researchReducer(draft, completed(3), artifact());
  const sameStart = researchReducer(report, start(4, 1));
  expect(sameStart).toEqual({ ...report, lastEventId: 4 });
  const nextDraft = researchReducer(report, start(4, 2));
  expect(nextDraft).toMatchObject({ phase: 'live', report: null, draft: { version: 2, text: '' } });

  // A run that failed after its completion shows no report. The event moves the cursor only.
  const failed = { ...eventOf(4, 'run.terminal', { status: 'failed', reason: 'Writer timed out' }), createdAt: endedAt };
  expect(researchReducer(report, failed)).toMatchObject({ phase: 'failed', report: null, draft: null, lastEventId: 4 });
});

test('maps snapshots and terminal events to the five view phases', () => {
  const noCoverage = { requiredQuestions: 0, covered: 0, partial: 0, missing: 0 };
  expect(initialResearchState).toEqual({
    phase: 'idle', runId: null, topic: '', depth: null, writer: null, status: null, runPhase: null, startedAt: null, endedAt: null,
    stopReason: null, reason: null,
    lastEventId: 0, stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 }, coverage: noCoverage, findings: [], findingVersions: new Map(),
    draft: null, report: null,
  });
  for (const status of ['queued', 'running', 'finalizing'] as const) {
    expect(stateFromSnapshot(snapshot({ status })).phase).toBe('live');
  }

  // The snapshot gives the topic, the depth, the writer, the public status, the phase, the counts, the coverage and why the research stopped.
  const counts = { activeBranches: 2, sourcesExamined: 17, findings: 1 };
  const coverage = { requiredQuestions: 3, covered: 2, partial: 0, missing: 1 };
  const live = stateFromSnapshot(snapshot({
    topic: 'Tolls of bridges', status: 'finalizing', phase: 'writing', stats: counts, coverage, stopReason: 'deadline', eventWatermark: 7, findings: [card(1)],
  }));
  expect(live).toEqual({
    phase: 'live', runId: runId, topic: 'Tolls of bridges', depth: 'quick', writer: 'default', status: 'finalizing', runPhase: 'writing',
    startedAt: null, endedAt: null,
    stopReason: 'deadline', reason: null, lastEventId: 7, stats: counts, coverage, findings: [card(1)], findingVersions: new Map([['finding_01', 1]]),
    draft: null, report: null,
  });
  // The events of the log change no member of the coverage: it stays the one of the snapshot.
  expect(researchReducer(live, eventOf(8, 'run.terminal', { status: 'partial' })).coverage).toBe(coverage);

  const writing = researchReducer(live, eventOf(8, 'run.phase', { phase: 'writing' }));
  const withDraft = researchReducer(writing, start(9));
  const draft = researchReducer(withDraft, delta(10, 1, 0, 'Draft'));
  const ends = [
    { status: 'completed', phase: 'report', reason: null },
    { status: 'partial', phase: 'report', reason: null },
    { status: 'failed', phase: 'failed', reason: 'Writer timed out' },
    { status: 'cancelled', phase: 'cancelled', reason: null },
  ] as const;
  for (const { status, phase, reason } of ends) {
    expect(stateFromSnapshot(snapshot({ status, phase: null })).phase).toBe(phase);
    const event = { ...eventOf(11, 'run.terminal', reason === null ? { status } : { status, reason }), createdAt: endedAt };
    const terminal = researchReducer(draft, event);
    expect(terminal).toMatchObject({ phase, status, reason, stopReason: 'deadline', startedAt: null, endedAt, runPhase: null, findings: [card(1)] });
    // A cancelled run keeps its partial history. A run that ended in each other way shows no draft.
    expect(terminal.draft).toBe(status === 'cancelled' ? draft.draft : null);
  }
});

test('takes the depth and the writer of the run from the params of its snapshot, and keeps them through its events', () => {
  const params: ResearchRunParams = {
    topic: 'Tolls of bridges', depth: 'deep', optimizeFor: 'latency', harness: { type: 'massively_parallel', reportWriterMode: 'sota' },
  };
  const live = stateFromSnapshot(snapshot({ topic: params.topic, params }));
  expect(live).toMatchObject({ topic: 'Tolls of bridges', depth: 'deep', writer: 'sota' });
  // No event of the log gives the depth or the writer. The state keeps the ones of the snapshot.
  const ended = researchReducer(live, { ...eventOf(1, 'run.terminal', { status: 'completed' }), createdAt: endedAt });
  expect(ended).toMatchObject({ phase: 'report', depth: 'deep', writer: 'sota' });

  const writerMode = (reportWriterMode: ResearchRunParams['harness']['reportWriterMode']): string | null =>
    stateFromSnapshot(snapshot({ params: { ...params, harness: { type: 'massively_parallel', reportWriterMode } } })).writer;
  // A stated mode `default` is the configured research model. An omitted mode selects it too (spec.md section 8.3).
  expect(writerMode('default')).toBe('default');
  expect(writerMode(undefined)).toBe('default');
  expect(stateFromSnapshot(snapshot({ params: { ...params, depth: 'quick' } })).depth).toBe('quick');
});
