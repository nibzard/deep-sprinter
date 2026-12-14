import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { ResearchClient } from '../../lib/research-client';
import type { StopReason } from '../../lib/research-contract';
import type { ResearchDraft, ResearchReport, ResearchState } from '../../lib/research-state';
import { ReportMarkdown } from './report-markdown';

const NO_SOURCES: ReadonlySet<string> = new Set();
const COVERAGE_CAVEAT = 'Coverage is limited. This report covers only part of the research question.';
const VERIFICATION_CAVEAT =
  'Verification changed or flagged this report. The cited evidence does not confirm some claims, or the checks could not settle them. The section "Caveats" lists them.';
const NO_CAUSE_CAVEAT = 'This report is partial. The research service gave no cause.';

/**
 * The stop reasons that end the research before its coverage is adequate, with the sentence of the banner. The report
 * states the same limitation in its section "Coverage limitation" (`LIMITATION_SENTENCES` of the server). The web client
 * imports no code of the server, so the sentences are here a second time.
 */
const LIMIT_CAVEATS: Readonly<Partial<Record<StopReason, string>>> = {
  deadline: 'Coverage is limited. Research stopped at the time limit for evidence collection, so the evidence covers less than the question asks.',
  budget: 'Coverage is limited. Research reached a limit on work or spend, so the evidence covers less than the question asks.',
  user_finalize: 'Coverage is limited. A client ended the research before it was complete, so the evidence covers less than the question asks.',
  degraded: 'Coverage is limited. A fallback produced a part of the research result, so the evidence can cover less than the question asks.',
};

/**
 * The sentences of the footer notice of a report. Each one states a cause that applies to the run (spec.md §2.1):
 * - A `partial` run with a gap in its coverage states the limited coverage, naming the limit that stopped research when
 *   one applies. When every required question is covered (`partial === 0 && missing === 0`), stopping at a time, budget
 *   or client limit does not flag coverage as limited.
 * - A report whose verification is partial states what its checks found, also before its run ends.
 * - A `partial` run with neither of these states the cause that the service gives in the reason of `run.terminal`,
 *   for example a report that a fallback built. It does not state a limited coverage that the run does not have.
 */
export function reportCaveats({ status, coverage, reason, stopReason, report }: Pick<ResearchState, 'status' | 'coverage' | 'reason' | 'stopReason' | 'report'>): string[] {
  const caveats: string[] = [];
  const coverageComplete = coverage.requiredQuestions > 0 && coverage.partial === 0 && coverage.missing === 0;
  const limit = stopReason === null ? undefined : LIMIT_CAVEATS[stopReason];
  if (status === 'partial' && limit !== undefined && (!coverageComplete || stopReason === 'degraded')) caveats.push(limit);
  else if (status === 'partial' && coverage.partial + coverage.missing > 0) caveats.push(COVERAGE_CAVEAT);
  if (report?.verificationStatus === 'partial') caveats.push(VERIFICATION_CAVEAT);
  if (status === 'partial' && caveats.length === 0) caveats.push(reason ?? NO_CAUSE_CAVEAT);
  return caveats;
}

function CopyReport({ markdown }: { markdown: string }): ReactElement {
  const [message, setMessage] = useState<string | null>(null);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(markdown);
      setMessage('Report copied.');
    } catch {
      setMessage('Could not copy the report. You can select its text to copy it.');
    }
  }

  return (
    <div className="report-copy">
      <button className="report-button" type="button" onClick={copy}>
        <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><rect x="5" y="5" width="8" height="8" rx="1.5" /><path d="M11 5V4.5A1.5 1.5 0 0 0 9.5 3h-5A1.5 1.5 0 0 0 3 4.5v5A1.5 1.5 0 0 0 4.5 11H5" /></svg>
        Copy Markdown
      </button>
      {message !== null && <p role="status">{message}</p>}
    </div>
  );
}

export function ReportPanel({ runId, draft, report, caveats, listSources, streaming = false }: {
  runId: string | null;
  draft: ResearchDraft | null;
  report: ResearchReport | null;
  /** One sentence for each cause that qualifies the report. See `reportCaveats`. */
  caveats: readonly string[];
  listSources: ResearchClient['listSources'];
  /** The draft still grows. */
  streaming?: boolean;
}): ReactElement {
  const [captured, setCaptured] = useState<{
    runId: string;
    report: ResearchReport;
    urls: ReadonlySet<string>;
  } | null>(null);

  useEffect(() => {
    if (runId === null || report === null) return;
    const controller = new AbortController();
    void listSources(runId, controller.signal).then(({ data }) => {
      const urls = new Set(data.filter((source) => source.runId === runId)
        .flatMap((source) => [source.url, source.canonicalUrl]));
      if (!controller.signal.aborted) setCaptured({ runId, report, urls });
    }).catch(() => {});
    return () => controller.abort();
  }, [runId, report, listSources]);

  const sources = captured?.runId === runId && captured.report === report ? captured.urls : NO_SOURCES;
  const markdown = report?.markdown ?? draft?.text ?? '';

  return (
    <section className="report-panel" aria-labelledby="report-heading" data-state={report === null ? 'draft' : 'final'}
      data-streaming={streaming || undefined}>
      <div className="report-header">
        <div>
          <h2 id="report-heading">{report === null ? 'Report draft' : 'Research report'}</h2>
          {report === null && <p className="report-note">Draft · Not verified</p>}
          {report?.verificationStatus === 'verified' && report.revised && <p className="report-note">Verified with revisions</p>}
        </div>
        {report !== null && <CopyReport markdown={report.markdown} />}
      </div>
      <div className="report-document" role="region" aria-label="Report content" tabIndex={0}>
        <ReportMarkdown markdown={markdown} sources={sources} />
      </div>
      {report !== null && caveats.length > 0 && <p className="report-caveat" role="status">{caveats.join(' ')}</p>}
    </section>
  );
}
