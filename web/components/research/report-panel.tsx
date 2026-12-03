import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { ResearchClient } from '../../lib/research-client';
import type { ResearchDraft, ResearchReport } from '../../lib/research-state';
import { ReportMarkdown } from './report-markdown';

const NO_SOURCES: ReadonlySet<string> = new Set();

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
      <button className="report-button" type="button" onClick={copy}>Copy Markdown</button>
      {message !== null && <p role="status">{message}</p>}
    </div>
  );
}

export function ReportPanel({ runId, draft, report, partial, listSources }: {
  runId: string | null;
  draft: ResearchDraft | null;
  report: ResearchReport | null;
  partial: boolean;
  listSources: ResearchClient['listSources'];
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
  const limitedVerification = report?.verificationStatus === 'partial';

  return (
    <section className="report-panel" aria-labelledby="report-heading">
      <div className="report-header">
        <div>
          <h2 id="report-heading">{report === null ? 'Report draft' : 'Research report'}</h2>
          {report === null && <p className="report-note">Draft · Not verified</p>}
          {report?.verificationStatus === 'verified' && report.revised && <p className="report-note">Verified with revisions</p>}
        </div>
        {report !== null && <CopyReport markdown={report.markdown} />}
      </div>
      {report !== null && (partial || limitedVerification) && (
        <p className="report-caveat" role="status">
          {limitedVerification
            ? 'Verification is limited. Some claims or coverage could not be fully checked.'
            : 'Coverage is limited. This report covers only part of the research question.'}
        </p>
      )}
      <div className="report-document" role="region" aria-label="Report content" tabIndex={0}>
        <ReportMarkdown markdown={markdown} sources={sources} />
      </div>
    </section>
  );
}
