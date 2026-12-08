import { consolidate } from './consolidate';
import type { DossierStopReason, ResearchPlan } from '../runs/index';
import type {
  Citation,
  EvidenceLedger,
  FreezeInput,
  FreezeResult,
  SourceSnapshot,
} from './types';
import { NOTHING, frozenCopy } from './internal';
import { isIsoDateTime } from './validate';

/** The stop reasons that a frozen dossier publishes (spec.md §6). */
export const DOSSIER_STOP_REASONS: readonly DossierStopReason[] = ['sufficient', 'deadline', 'budget', 'user_finalize', 'degraded'];

function invalid(path: string, message: string): FreezeResult {
  return {
    success: false,
    error: Object.freeze({ code: 'invalid_freeze' as const, path, message }),
  };
}

/**
 * The citation index of the sources of a dossier (spec.md §5.3, §6): one entry for each source, in the order of
 * `sources`. A source is one capture of a page, so the entry of a capture states the page: the identifier is `S` and
 * the position of the first capture of the page in `sources`, plus one. A page that a later capture repeats keeps the
 * identifier of its first capture. The ledger appends each source snapshot once, and the order of the appended sources
 * does not change, so a frozen dossier always gives the same identifiers to its pages.
 * The identifiers of a report are the identifiers of this index: a citation of `S1` names the first page of the frozen
 * dossier.
 */
export function citationIndexFor(sources: readonly SourceSnapshot[]): readonly Citation[] {
  if (sources.length === 0) return NOTHING;
  const pages = new Map<string, number>();
  return Object.freeze(
    sources.map((source) => {
      let page = pages.get(source.canonicalUrl);
      if (page === undefined) pages.set(source.canonicalUrl, (page = pages.size + 1));
      return Object.freeze({
        citationId: `S${page}`,
        sourceId: source.id,
        title: source.title,
        url: source.url,
        canonicalUrl: source.canonicalUrl,
      });
    }),
  );
}

/**
 * The count of the pages that a run examined (spec.md §2.1: "distinct sources examined"). A source of the ledger is a
 * page with one captured content, so a page with two excerpts makes two sources. A reader counts that page once.
 */
export function distinctSourceCount(sources: readonly Pick<SourceSnapshot, 'canonicalUrl'>[]): number {
  return new Set(sources.map((source) => source.canonicalUrl)).size;
}

/**
 * Freezes the dossier of a run (spec.md §4.6, §6). The dossier is the complete immutable record of the evidence at
 * this moment. Its version is 1.
 *
 * A batch, a plan or a batch of verdicts that the ledger did not consolidate yet is consolidated first. The events of the result publish
 * the cards of that consolidation: the coordinator publishes them with the freeze.
 *
 * After the freeze, the ledger accepts no batch, no plan and no verdict, and `consolidate` changes nothing. A late result cannot
 * change the dossier (spec.md §4.6). A second call with the frozen ledger changes nothing and returns the same dossier.
 */
export function freezeDossier(ledger: EvidenceLedger, input: FreezeInput): FreezeResult {
  if (!isIsoDateTime(input?.frozenAt)) {
    return invalid('frozenAt', 'The freeze time is not an ISO 8601 date-time with a time zone.');
  }
  if (!DOSSIER_STOP_REASONS.includes(input.stopReason)) {
    return invalid('stopReason', 'The stop reason is not a stop reason of a dossier.');
  }
  const frozen = ledger.dossier;
  if (frozen) return { success: true, ledger, dossier: frozen, frozen: false, events: NOTHING };

  const current = ledger.pending ? consolidate(ledger) : { ledger, events: NOTHING };
  const plan: ResearchPlan =
    current.ledger.plan ?? { question: current.ledger.question, requiredQuestions: [], branches: [] };
  const dossier = frozenCopy({
    runId: current.ledger.runId,
    version: 1,
    frozenAt: input.frozenAt,
    question: current.ledger.question,
    plan,
    claims: current.ledger.claims,
    passages: current.ledger.passages,
    links: current.ledger.links,
    sources: current.ledger.sources,
    contradictionGroups: current.ledger.contradictionGroups,
    unresolved: current.ledger.unresolved,
    coverage: current.ledger.coverage,
    verdicts: current.ledger.verdicts,
    citations: citationIndexFor(current.ledger.sources),
    stopReason: input.stopReason,
  });
  return {
    success: true,
    ledger: Object.freeze({ ...current.ledger, pending: false, dossier }),
    dossier,
    frozen: true,
    events: current.events,
  };
}
