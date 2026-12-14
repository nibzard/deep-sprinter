import type {
  ApiResearchEvent,
  ApiResearchEvents,
  ApiResearchRun,
  ApiResearchRunList,
  ApiResearchRunReport,
  ApiSource,
  ApiSourceList,
} from '../../src/api/responses';
import type { FindingCard, SourceSnapshot, Visual } from '../../src/research/evidence/index';
import type { ReportArtifact } from '../../src/research/reports/index';
import type { RunCapabilities } from '../../src/research/runs/index';
import type { CreateRunInput, RunEvent, RunEventPayload, RunSnapshot } from '../../src/service/index';
import { EMPTY_USAGE } from '../../src/service/snapshot';

export const RUN_ID = 'run_0b7f3c2a-5d21-4e8f-9a47-1c6d2e9f0b35';
export const TIMESTAMP = '2026-11-27T12:37:00.123Z';

const BASE_CARD: Omit<FindingCard, 'id' | 'rank' | 'visual'> = {
  version: 2,
  title: 'Fast inference providers lower the cost of a verified report',
  summary: 'A Qwen 27B writer produces a cited report for about $0.42, and most of the cost is retrieval.',
  claimIds: ['claim_cost_total', 'claim_retrieval_share'],
  sourceIds: ['src_pricing', 'src_latency'],
  sources: [
    { id: 'src_pricing', title: 'Inference provider pricing index', url: 'https://example.org/pricing-index' },
    { id: 'src_latency', title: 'Latency benchmarks for research agents', url: 'https://example.org/latency-benchmarks' },
  ],
  status: 'supported',
};

/** One valid card for every `Visual` kind. */
export const findingCardFixtures: Record<Visual['kind'], FindingCard> = {
  finding: { ...BASE_CARD, id: 'finding_cost', rank: 1, visual: { kind: 'finding' } },
  metric: {
    ...BASE_CARD,
    id: 'finding_cost_per_report',
    rank: 2,
    visual: { kind: 'metric', value: 0.42, unit: 'USD', label: 'Cost per verified report', asOf: '2026-11' },
  },
  comparison: {
    ...BASE_CARD,
    id: 'finding_mode_latency',
    rank: 3,
    visual: {
      kind: 'comparison',
      entries: [
        { label: 'Fast mode', value: '25 s', claimId: 'claim_latency_p50', sourceIds: ['src_latency'] },
        { label: 'Deep mode', value: '60 s', claimId: 'claim_latency_p50', sourceIds: ['src_latency'] },
      ],
    },
  },
  chart: {
    ...BASE_CARD,
    id: 'finding_latency_chart',
    rank: 4,
    visual: {
      kind: 'chart',
      chart: 'bar',
      unit: 'seconds',
      points: [
        { label: 'Fast p50', value: 25, claimId: 'claim_latency_p50', sourceIds: ['src_latency'] },
        { label: 'Fast p95', value: 45, claimId: 'claim_latency_p95', sourceIds: ['src_latency'] },
        { label: 'Deep p50', value: 60 },
      ],
    },
  },
  table: {
    ...BASE_CARD,
    id: 'finding_mode_table',
    rank: 5,
    visual: {
      kind: 'table',
      columns: ['Mode', 'p50', 'p95'],
      rows: [
        ['Fast', '25 s', '45 s'],
        ['Deep', '60 s', '100 s'],
      ],
      cellProvenance: [
        [null, { claimId: 'claim_latency_p50', sourceIds: ['src_latency'] }, { claimId: 'claim_latency_p95' }],
        [null, { claimId: 'claim_latency_p50' }, { sourceIds: ['src_latency'] }],
      ],
    },
  },
  uncertainty: {
    ...BASE_CARD,
    id: 'finding_cost_dispute',
    rank: 6,
    title: 'Retrieval cost estimates disagree',
    summary: 'Two sources report retrieval shares that differ by more than 10 points.',
    claimIds: ['claim_retrieval_share'],
    status: 'contested',
    visual: { kind: 'uncertainty' },
  },
};

/** One valid event for every `RunEventPayload` type, with its envelope. */
export const runEventFixtures: Record<RunEventPayload['type'], RunEvent> = {
  'run.started': { type: 'run.started', startedAt: TIMESTAMP, runId: RUN_ID, seq: 1, createdAt: TIMESTAMP },
  'run.phase': { type: 'run.phase', phase: 'investigating', runId: RUN_ID, seq: 2, createdAt: TIMESTAMP },
  'run.stats': {
    type: 'run.stats',
    activeBranches: 6,
    sourcesExamined: 14,
    findings: 3,
    runId: RUN_ID,
    seq: 3,
    createdAt: TIMESTAMP,
  },
  'finding.upserted': { type: 'finding.upserted', finding: findingCardFixtures.chart, runId: RUN_ID, seq: 4, createdAt: TIMESTAMP },
  'finding.removed': {
    type: 'finding.removed',
    findingId: 'finding_cost_dispute',
    version: 2,
    runId: RUN_ID,
    seq: 5,
    createdAt: TIMESTAMP,
  },
  'report.started': { type: 'report.started', version: 1, runId: RUN_ID, seq: 6, createdAt: TIMESTAMP },
  'report.delta': { type: 'report.delta', version: 1, offset: 0, text: '# Deep research cost\n\n', runId: RUN_ID, seq: 7, createdAt: TIMESTAMP },
  'report.completed': {
    type: 'report.completed',
    artifactId: 'report_0b7f3c2a',
    version: 1,
    revised: true,
    verificationStatus: 'verified',
    runId: RUN_ID,
    seq: 8,
    createdAt: TIMESTAMP,
  },
  'run.terminal': { type: 'run.terminal', status: 'completed', runId: RUN_ID, seq: 9, createdAt: TIMESTAMP },
};

export const runSnapshotFixture: RunSnapshot = {
  id: RUN_ID,
  status: 'researching',
  phase: 'investigating',
  stats: { activeBranches: 1, sourcesExamined: 3, findings: 2 },
  timings: { queued: 500, researching: 3_000 },
  coverage: { requiredQuestions: 3, covered: 1, partial: 1, missing: 1 },
  usage: {
    inputTokens: 500, outputTokens: 100, cacheReadTokens: 20,
    // One call reached its provider and stated no charge. Its reservation is the charge that is not known.
    reportedCostUsd: 0.001, estimatedCostUsd: 0.0014, uncertainCostUsd: 0.0005, pendingReservationCostUsd: 0.002, sources: 3,
    models: { 'qwen-3.8-27b': { inputTokens: 500, outputTokens: 100, cacheReadTokens: 20 } },
  },
  topic: 'How do fast inference providers change the economics of deep research?',
  depth: 'deep',
  // The effective request of the illustrative payload of spec.md §8.3: `optimizeFor` as the request sent it, and the
  // harness after its defaults with one limit that the request sent.
  optimizeFor: 'latency',
  harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxCostUsd: 0.4 },
  // The limits in force: the Deep preset, with the cost limit that the request lowered.
  limits: { maxBranches: 64, maxSearchRequests: 100, researchDeadlineMs: 20_000, maxCostUsd: 0.4, maxWallClockMs: 120_000 },
  // The wall clock of the run ends 120 seconds after its creation.
  deadlineAt: '2026-11-27T12:39:00.123Z',
  eventWatermark: 4,
  findings: [findingCardFixtures.finding, findingCardFixtures.chart],
  createdAt: TIMESTAMP,
  updatedAt: '2026-11-27T12:37:08.500Z',
};

export const capabilitiesFixture: RunCapabilities = {
  defaultWriterLabel: 'qwen-3.8-27b',
  writerModes: ['default', 'sota'],
  sotaAvailable: true,
  limits: {
    fast: { maxCostUsd: 0.35, maxWallClockMs: 60_000, evidenceDeadlineMs: 15_000 },
    deep: { maxCostUsd: 1.5, maxWallClockMs: 120_000, evidenceDeadlineMs: 20_000 },
  },
};

export const sourceSnapshotFixture: SourceSnapshot = {
  id: 'src_pricing',
  runId: RUN_ID,
  url: 'https://example.org/pricing-index?year=2026',
  canonicalUrl: 'https://example.org/pricing-index',
  title: 'Inference provider pricing index',
  retrievedAt: TIMESTAMP,
  publishedAt: '2026-11-01T08:00:00Z',
  provider: 'parallel',
  captureType: 'search_excerpt',
  contentHash: 'a3f1c9d2e5b74860a1c3e9f2d4b6a8c0e2f4a6b8d0c2e4f6a8b0d2c4e6f8a0b2',
  contentRef: `content/${RUN_ID}/src_pricing`,
  independenceGroup: 'example.org',
};

export const reportArtifactFixture: ReportArtifact = {
  id: 'report_0b7f3c2a',
  runId: RUN_ID,
  version: 1,
  verificationStatus: 'verified',
  revised: true,
  createdAt: TIMESTAMP,
  markdown: [
    '# The economics of deep research on fast inference providers',
    '',
    '## Executive summary',
    '',
    'Hosted small models cut the cost of a verified report to about $0.42, and retrieval is the largest share [S1].',
    '',
    '## Analysis',
    '',
    '| Mode | p50 latency | Cost |',
    '|---|---|---:|',
    '| Fast | 25 s | $0.35 |',
    '| Deep | 60 s | $1.50 |',
    '',
    '## Sources',
    '',
    '- S1: Inference provider pricing index',
    '',
  ].join('\n'),
};

/** The illustrative create payload of spec.md §8.3. */
export const createRunPayloadFixture: Omit<CreateRunInput, 'idempotencyKey'> = {
  topic: 'How do fast inference providers change the economics of deep research?',
  depth: 'deep',
  optimizeFor: 'latency',
  harness: { type: 'massively_parallel', reportWriterMode: 'sota' },
};

export const createRunInputFixture: CreateRunInput = {
  ...createRunPayloadFixture,
  idempotencyKey: '4f9d2c7a-8e1b-4c3a-9d6f-2b7e5a1c8d40',
};

const RUN_PATH = `/v1/research-runs/${RUN_ID}`;
const RUN_LINKS = {
  self: RUN_PATH,
  report: `${RUN_PATH}/report`,
  sources: `${RUN_PATH}/sources`,
  events: `${RUN_PATH}/events`,
  stream: `${RUN_PATH}/stream`,
};

/**
 * `ResearchRun` in the published document: a run that waits for its research. It has no event, so it has no phase.
 * It has no plan, no provider call and no stage after `queued`. Each nullable member is `null`, so that the sweep of
 * the tests can replace each other member with `null`.
 */
export const apiRunFixture: ApiResearchRun = {
  id: RUN_ID,
  kind: 'massively_parallel',
  status: 'queued',
  phase: null,
  topic: runSnapshotFixture.topic,
  params: {
    topic: runSnapshotFixture.topic,
    depth: runSnapshotFixture.depth,
    optimizeFor: runSnapshotFixture.optimizeFor,
    harness: runSnapshotFixture.harness,
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  deadlineAt: null,
  stopReason: null,
  eventWatermark: 0,
  findings: [],
  stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
  limits: runSnapshotFixture.limits,
  timings: { queued: 0 },
  coverage: { requiredQuestions: 0, covered: 0, partial: 0, missing: 0 },
  usage: { ...EMPTY_USAGE, sources: 0 },
  links: RUN_LINKS,
};

/** The same run while it researches: it has a deadline, a phase, stats and cards at its event watermark. */
export const apiRunningRunFixture: ApiResearchRun = {
  ...apiRunFixture,
  status: 'running',
  phase: 'investigating',
  updatedAt: '2026-11-27T12:37:08.500Z',
  deadlineAt: runSnapshotFixture.deadlineAt,
  eventWatermark: runSnapshotFixture.eventWatermark,
  findings: runSnapshotFixture.findings,
  stats: { activeBranches: 6, sourcesExamined: 14, findings: 3 },
  timings: runSnapshotFixture.timings,
  coverage: runSnapshotFixture.coverage,
  usage: runSnapshotFixture.usage,
};

/** `ResearchRunList` in the published document: the last page has no cursor for a next page. */
export const apiRunListFixture: ApiResearchRunList = { data: [apiRunFixture], nextCursor: null };

/** `Source` in the published document: the metadata of the source. The reference to the captured content stays in the service. */
export const apiSourceFixture: ApiSource = {
  id: sourceSnapshotFixture.id,
  runId: RUN_ID,
  url: sourceSnapshotFixture.url,
  canonicalUrl: sourceSnapshotFixture.canonicalUrl,
  title: sourceSnapshotFixture.title,
  retrievedAt: TIMESTAMP,
  publishedAt: sourceSnapshotFixture.publishedAt,
  provider: sourceSnapshotFixture.provider,
  captureType: sourceSnapshotFixture.captureType,
  contentHash: sourceSnapshotFixture.contentHash,
  independenceGroup: sourceSnapshotFixture.independenceGroup,
};

export const apiSourceListFixture: ApiSourceList = { data: [apiSourceFixture] };

/** `ResearchRunReport` in the published document: the run has no report. */
export const apiReportFixture: ApiResearchRunReport = {
  id: RUN_ID,
  status: 'finalizing',
  report: null,
  verificationStatus: null,
  links: RUN_LINKS,
};

/** One valid public event for every event type. Each one is the event of `runEventFixtures` in the public envelope. */
export const apiEventFixtures: Record<RunEventPayload['type'], ApiResearchEvent> = {
  'run.started': { id: 1, runId: RUN_ID, type: 'run.started', payload: { startedAt: TIMESTAMP }, createdAt: TIMESTAMP },
  'run.phase': { id: 2, runId: RUN_ID, type: 'run.phase', payload: { phase: 'investigating' }, createdAt: TIMESTAMP },
  'run.stats': {
    id: 3,
    runId: RUN_ID,
    type: 'run.stats',
    payload: { activeBranches: 6, sourcesExamined: 14, findings: 3 },
    createdAt: TIMESTAMP,
  },
  'finding.upserted': {
    id: 4,
    runId: RUN_ID,
    type: 'finding.upserted',
    payload: { finding: findingCardFixtures.chart },
    createdAt: TIMESTAMP,
  },
  'finding.removed': {
    id: 5,
    runId: RUN_ID,
    type: 'finding.removed',
    payload: { findingId: 'finding_cost_dispute', version: 2 },
    createdAt: TIMESTAMP,
  },
  'report.started': { id: 6, runId: RUN_ID, type: 'report.started', payload: { version: 1 }, createdAt: TIMESTAMP },
  'report.delta': {
    id: 7,
    runId: RUN_ID,
    type: 'report.delta',
    payload: { version: 1, offset: 0, text: '# Deep research cost\n\n' },
    createdAt: TIMESTAMP,
  },
  'report.completed': {
    id: 8,
    runId: RUN_ID,
    type: 'report.completed',
    payload: { artifactId: 'report_0b7f3c2a', version: 1, revised: true, verificationStatus: 'verified' },
    createdAt: TIMESTAMP,
  },
  'run.terminal': { id: 9, runId: RUN_ID, type: 'run.terminal', payload: { status: 'completed' }, createdAt: TIMESTAMP },
};

export const apiEventsFixture: ApiResearchEvents = { data: Object.values(apiEventFixtures) };
