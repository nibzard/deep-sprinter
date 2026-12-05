import type {
  ApiDepth,
  FindingCard,
  ReportWriterMode,
  ResearchEvent,
  ResearchRun,
  ResearchRunReport,
  RunCoverage,
  RunPhase,
  RunStats,
  RunStatus,
  StopReason,
  VerificationStatus,
} from './research-contract';

const NO_COVERAGE: RunCoverage = Object.freeze({ requiredQuestions: 0, covered: 0, partial: 0, missing: 0 });

export type ResearchViewPhase = 'idle' | 'live' | 'report' | 'failed' | 'cancelled';

export interface ResearchDraft {
  version: number;
  text: string;
  /** The count of code points in `text`. An offset of a chunk counts code points and not code units. */
  codePoints: number;
  /** A chunk had an offset above the end of the draft, so a part of the text of the draft is not there. */
  hasGap: boolean;
}

export interface ResearchReport {
  version: number | null;
  markdown: string;
  revised: boolean;
  verificationStatus: VerificationStatus | null;
}

export interface ResearchState {
  phase: ResearchViewPhase;
  runId: string | null;
  topic: string;
  /** The depth of the run: `quick` is the mode Fast. Only the snapshot gives it. */
  depth: ApiDepth | null;
  /** The writer of the report of the run. Only the snapshot gives it. */
  writer: ReportWriterMode | null;
  status: RunStatus | null;
  runPhase: RunPhase | null;
  /** The time of the event `run.started`. */
  startedAt: string | null;
  /** The time of the event `run.terminal`. The elapsed time of a run that ended does not change. */
  endedAt: string | null;
  /** Why the research stopped. The snapshot gives it, also for a run that goes on and writes its report. */
  stopReason: StopReason | null;
  /** The reason of the event `run.terminal`, for example why the run failed. */
  reason: string | null;
  lastEventId: number;
  stats: RunStats;
  /** The counts of the required questions of the plan by the state of their coverage. Only the snapshot gives them. */
  coverage: RunCoverage;
  findings: readonly FindingCard[];
  findingVersions: ReadonlyMap<string, number>;
  draft: ResearchDraft | null;
  report: ResearchReport | null;
}

export const initialResearchState: ResearchState = {
  phase: 'idle',
  runId: null,
  topic: '',
  depth: null,
  writer: null,
  status: null,
  runPhase: null,
  startedAt: null,
  endedAt: null,
  stopReason: null,
  reason: null,
  lastEventId: 0,
  stats: { activeBranches: 0, sourcesExamined: 0, findings: 0 },
  coverage: NO_COVERAGE,
  findings: [],
  findingVersions: new Map(),
  draft: null,
  report: null,
};

export function phaseOf(status: RunStatus): ResearchViewPhase {
  switch (status) {
    case 'completed':
    case 'partial': return 'report';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    default: return 'live';
  }
}

function orderFindings(findings: readonly FindingCard[]): FindingCard[] {
  return [...findings].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
}

export function stateFromSnapshot(snapshot: ResearchRun): ResearchState {
  return {
    ...initialResearchState,
    phase: phaseOf(snapshot.status),
    runId: snapshot.id,
    topic: snapshot.topic,
    depth: snapshot.params.depth,
    // The service states the mode of each run. An omitted mode selects the configured research model (spec.md §8.3).
    writer: snapshot.params.harness.reportWriterMode ?? 'default',
    status: snapshot.status,
    runPhase: snapshot.phase,
    stopReason: snapshot.stopReason,
    lastEventId: snapshot.eventWatermark,
    stats: snapshot.stats,
    coverage: snapshot.coverage,
    findings: orderFindings(snapshot.findings),
    findingVersions: new Map(snapshot.findings.map((card) => [card.id, card.version])),
  };
}

function updateFinding(state: ResearchState, id: string, version: number, card?: FindingCard): ResearchState {
  const knownVersion = state.findingVersions.get(id) ?? 0;
  if (version < knownVersion || (card !== undefined && version === knownVersion)) return state;

  const findings = state.findings.filter((finding) => finding.id !== id);
  if (card !== undefined) findings.push(card);
  const findingVersions = new Map(state.findingVersions).set(id, version);
  return { ...state, findings: orderFindings(findings), findingVersions };
}

function reduceDraft(draft: ResearchDraft | null, event: Extract<ResearchEvent, { type: 'report.started' | 'report.delta' }>): ResearchDraft | null {
  const { version } = event.payload;
  if (event.type === 'report.started') {
    // A draft is the set of the chunks of one version. The start of another version drops the text of the old one.
    if (draft !== null && version <= draft.version) return draft;
    return { version, text: '', codePoints: 0, hasGap: false };
  }
  const { offset, text } = event.payload;
  if (draft === null || draft.version !== version || text === '') return draft;
  // A chunk holds only its new text, but a reconnect can send a chunk that the draft has again. The text that is new
  // starts at the offset, in code points.
  if (offset > draft.codePoints) return { ...draft, hasGap: true };

  const points = Array.from(text);
  const fresh = points.slice(draft.codePoints - offset);
  if (fresh.length === 0) return draft;
  return {
    ...draft,
    text: draft.text + fresh.join(''),
    codePoints: offset + points.length,
  };
}

/** Whether a report of the draft `version` is new to the view: no newer draft and no report of that version is there. */
function canCompleteReport(state: ResearchState, version: number): boolean {
  return version >= (state.draft?.version ?? 1) && version > (state.report?.version ?? 0);
}

export function applyReportArtifact(state: ResearchState, artifact: ResearchRunReport, version: number | null = null, revised = false): ResearchState {
  if (artifact.report === null) return state;
  return {
    ...state,
    phase: 'report',
    draft: null,
    report: { version, markdown: artifact.report, revised, verificationStatus: artifact.verificationStatus },
  };
}

export type ReportCompletionEvent = Extract<ResearchEvent, { type: 'report.completed' }>;
export type ResearchStateEvent = Exclude<ResearchEvent, ReportCompletionEvent>;

export function researchReducer(state: ResearchState, event: ReportCompletionEvent, artifact: ResearchRunReport): ResearchState;
export function researchReducer(state: ResearchState, event: ResearchStateEvent): ResearchState;
export function researchReducer(state: ResearchState, event: ResearchEvent, artifact?: ResearchRunReport): ResearchState {
  if (event.runId !== state.runId || event.id <= state.lastEventId) return state;
  const next: ResearchState = { ...state, lastEventId: event.id };
  switch (event.type) {
    case 'run.started':
      return { ...next, status: 'running', startedAt: event.payload.startedAt };
    case 'run.phase':
      return { ...next, runPhase: event.payload.phase };
    case 'run.stats':
      // The counts are absolute, so each event replaces the counts of the view.
      return { ...next, stats: event.payload };
    case 'finding.upserted':
      return updateFinding(next, event.payload.finding.id, event.payload.finding.version, event.payload.finding);
    case 'finding.removed':
      return updateFinding(next, event.payload.findingId, event.payload.version);
    case 'report.started':
      if (event.payload.version <= (next.report?.version ?? 0)) return next;
      return { ...next, phase: 'live', report: null, draft: reduceDraft(next.draft, event) };
    case 'report.delta':
      return { ...next, draft: reduceDraft(next.draft, event) };
    case 'report.completed': {
      // The report on screen is the persisted artifact and never the text of the draft: the artifact has the
      // caveats, the sources and the date of the research. A completion without an artifact moves the cursor only.
      const { version, revised } = event.payload;
      if (artifact === undefined || !canCompleteReport(next, version)) return next;
      return applyReportArtifact(next, artifact, version, revised);
    }
    case 'run.terminal': {
      const { status, reason } = event.payload;
      return {
        ...next,
        phase: phaseOf(status),
        status,
        runPhase: null,
        reason: reason ?? null,
        endedAt: event.createdAt,
        // A cancelled run keeps its partial history. A run that failed shows its reason and no draft.
        draft: status === 'cancelled' ? next.draft : null,
        report: status === 'failed' ? null : next.report,
      };
    }
    // An event of a type that this client does not know changes nothing except the cursor.
    default:
      return next;
  }
}
