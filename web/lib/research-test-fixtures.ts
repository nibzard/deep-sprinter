import type { FindingCard, ResearchEvent, ResearchRun, ResearchRunReport } from './research-contract';

export const runId = 'run_001';
export const origin = 'http://api.test';
export const runsPath = '/v1/research-runs';
export const runPath = `${runsPath}/${runId}`;
export const at = '2026-11-29T09:00:00.000Z';

const links: ResearchRun['links'] = {
  self: runPath,
  events: `${runPath}/events`,
  report: `${runPath}/report`,
  sources: `${runPath}/sources`,
  stream: `${runPath}/stream`,
};

export function snapshot(overrides: Partial<ResearchRun> = {}): ResearchRun {
  return {
    id: runId,
    kind: 'massively_parallel',
    status: 'running',
    phase: 'discovering',
    topic: 'How much does the bridge toll cost?',
    params: { topic: 'How much does the bridge toll cost?', depth: 'quick', optimizeFor: 'balanced', harness: { type: 'massively_parallel' } },
    createdAt: at,
    updatedAt: at,
    stopReason: null,
    eventWatermark: 0,
    findings: [],
    stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
    links,
    ...overrides,
  };
}

export function card(version: number, id = 'finding_01', rank = 1): FindingCard {
  return { id, version, rank, title: 'Bridge toll', summary: 'Toll evidence', claimIds: [], sourceIds: [], sources: [], status: 'supported', visual: { kind: 'finding' } };
}

type EventOf<Type extends ResearchEvent['type']> = Extract<ResearchEvent, { type: Type }>;

export function eventOf<Type extends ResearchEvent['type']>(id: number, type: Type, payload: EventOf<Type>['payload']): EventOf<Type> {
  return { id, type, payload, runId, createdAt: at } as EventOf<Type>;
}

export function artifact(overrides: Partial<ResearchRunReport> = {}): ResearchRunReport {
  return { id: runId, status: 'completed', report: '# Persisted report', verificationStatus: 'verified', links, ...overrides };
}
