import type { ResearchClaim, ResearchDossier } from '../evidence/index';
import type { Id } from '../runs/index';
import { buildReportArtifact, countText } from './artifact';
import { citationNumber } from './citations';
import { escapeInline } from './markdown';
import type { NewArtifactIdentity, ReportArtifact, ReportDraft, ReportFrame, ReportResult, ReportSource } from './types';
import { citationVerification, withVerification } from './verification';

/**
 * The citation index of a report: one source for each page that the research captured, in the order of the identifiers
 * of the index of the dossier. The source of a page is its first capture. The index of the dossier decides the
 * identifiers (`citationIndexFor`), so a dossier that an older build froze keeps the identifiers that its draft cites.
 */
export function sourcesFromDossier(dossier: ResearchDossier): ReportSource[] {
  const pages = new Map<string, ReportSource>();
  for (const { citationId, sourceId, title, url, canonicalUrl } of dossier.citations) {
    if (pages.has(citationId)) continue;
    pages.set(citationId, { citationId, sourceId, title, url, ...(canonicalUrl === undefined ? {} : { canonicalUrl }) });
  }
  return [...pages.values()];
}

interface SourcedClaim {
  readonly claim: ResearchClaim;
  /** The citations of the captured sources that support the claim, each once, in the order of their number. */
  readonly citations: readonly string[];
}

/** A link of a claim that the citation index resolves: the passage and the citation of the source that captured it. */
export interface ClaimEvidence {
  readonly passageId: Id;
  /** The identifier of the page of the passage in the index of the dossier, such as `S1`. */
  readonly citation: string;
}

/** The links of a claim that the citation index resolves, by their relation, in the order of the links of the dossier. */
export interface ClaimLinks {
  readonly supports: readonly ClaimEvidence[];
  readonly contradicts: readonly ClaimEvidence[];
}

/**
 * The links of each claim that name a passage of a source of the citation index (spec.md §6). The identifiers are
 * those of the index of the dossier: `S1` is its first page. A passage of each capture of a page gives the identifier
 * of that page. A claim without such a link has no entry. The fallback report and the context of the writer read the
 * same rule.
 */
export function claimLinksByClaim(dossier: ResearchDossier): ReadonlyMap<Id, ClaimLinks> {
  const citationOfSource = new Map(dossier.citations.map((citation) => [citation.sourceId, citation.citationId]));
  const sourceOfPassage = new Map(dossier.passages.map((passage) => [passage.id, passage.sourceId]));
  const links = new Map<string, { supports: ClaimEvidence[]; contradicts: ClaimEvidence[] }>();
  for (const link of dossier.links) {
    if (link.relation !== 'supports' && link.relation !== 'contradicts') continue;
    const citation = citationOfSource.get(sourceOfPassage.get(link.passageId) ?? '');
    if (citation === undefined) continue;
    const sides = links.get(link.claimId) ?? { supports: [], contradicts: [] };
    sides[link.relation].push({ passageId: link.passageId, citation });
    links.set(link.claimId, sides);
  }
  return links;
}

/** Each citation once, in the order of its number. */
function citationsOf(evidence: readonly ClaimEvidence[]): string[] {
  return [...new Set(evidence.map((link) => link.citation))].sort((left, right) => citationNumber(left) - citationNumber(right));
}

/** The supported claims of a dossier that have a supporting passage from a source of the citation index, in the order of the dossier. */
function sourcedClaims(dossier: ResearchDossier): SourcedClaim[] {
  const links = claimLinksByClaim(dossier);
  const sourced: SourcedClaim[] = [];
  for (const claim of dossier.claims) {
    // A claim that is open, contested or refuted is not a statement that the evidence supports.
    if (claim.status !== 'supported') continue;
    const citations = citationsOf(links.get(claim.id)?.supports ?? []);
    if (citations.length > 0) sourced.push({ claim, citations });
  }
  return sourced;
}

function claimLine({ claim, citations }: SourcedClaim): string {
  const conditions = [...(claim.qualifiers ?? []), ...(claim.asOf === undefined ? [] : [`as of ${claim.asOf}`])];
  const text = escapeInline(claim.text);
  const qualified = conditions.length === 0 ? text : `${text} (${escapeInline(conditions.join('; '))})`;
  return `- ${qualified} ${citations.map((citation) => `[${citation}]`).join(' ')}`;
}

const OTHER_CLAIMS = 'Other supported claims';

/**
 * Builds a degraded report from the evidence of a frozen dossier (spec.md §7.3). The report lists the supported claims
 * under the required questions that they answer. It has no synthesis, and it is unverified until the citation checks run.
 */
export function buildFallbackDraft(dossier: ResearchDossier, version: number): ReportResult<ReportDraft> {
  const sourced = sourcedClaims(dossier);
  if (sourced.length === 0) {
    return {
      success: false,
      error: {
        code: 'no_evidence',
        message: 'The dossier has no supported claim with a captured source, so a fallback report would be unsourced.',
      },
    };
  }

  const answers = (entry: SourcedClaim, questionId: string): boolean => entry.claim.requiredQuestionIds.includes(questionId);
  const groups = dossier.plan.requiredQuestions.map((question) => ({
    title: question.text,
    claims: sourced.filter((entry) => answers(entry, question.id)),
  }));
  const known = dossier.plan.requiredQuestions.map((question) => question.id);
  const other = sourced.filter((entry) => !entry.claim.requiredQuestionIds.some((id) => known.includes(id)));
  if (other.length > 0) groups.push({ title: OTHER_CLAIMS, claims: other });
  const filled = groups.filter((group) => group.claims.length > 0);

  const sourceCount = new Set(sourced.flatMap((entry) => entry.citations)).size;
  const summary = [
    `The captured evidence supports ${countText(sourced.length, 'claim')} from ${countText(sourceCount, 'source')}.`,
  ];
  if (known.length > 0) {
    const answered = known.filter((id) => sourced.some((entry) => answers(entry, id))).length;
    summary.push(`It has evidence for ${answered} of ${countText(known.length, 'required question')}.`);
  }
  summary.push('A fallback built this report from the claims one by one. It does not synthesize them.');
  const lines = [`# ${escapeInline(dossier.question)}`, '', '## Executive summary', '', summary.join(' '), ''];
  // The summary names the first claim of each group. A claim can answer two questions, so its line appears at the first
  // group only. Without required questions, the summary names the first three claims.
  const leading = known.length > 0 ? filled.map((group) => group.claims[0]) : sourced.slice(0, 3);
  const seenClaimIds = new Set<Id>();
  for (const entry of leading) {
    if (seenClaimIds.has(entry.claim.id)) continue;
    seenClaimIds.add(entry.claim.id);
    lines.push(claimLine(entry));
  }

  lines.push('', '## Direct answer', '', 'Each statement below cites the sources that support it.');
  for (const group of filled) {
    lines.push('');
    // Without required questions, the claims are one list.
    if (known.length > 0) lines.push(`### ${escapeInline(group.title)}`, '');
    lines.push(...group.claims.map(claimLine));
  }
  return {
    success: true,
    value: { runId: dossier.runId, version, origin: 'fallback', completion: 'complete', text: `${lines.join('\n')}\n` },
  };
}

/**
 * The caveats of the research of a dossier as plain text: the required questions without a full answer, the unresolved
 * items and the contested claims. Each fact has one line. An item of a question without a full answer that names no
 * finding states the line of the coverage. An item whose claims are all contested states the line of that claim.
 */
export function caveatsFromDossier(dossier: ResearchDossier): string[] {
  const caveats: string[] = [];
  const questionText = new Map(dossier.plan.requiredQuestions.map((question) => [question.id, question.text]));
  const open = new Set(dossier.coverage.filter((item) => item.state !== 'covered').map((item) => item.requiredQuestionId));
  const contested = new Set(dossier.claims.filter((claim) => claim.status === 'contested').map((claim) => claim.id));
  for (const item of dossier.coverage) {
    if (item.state === 'covered') continue;
    const question = questionText.get(item.requiredQuestionId);
    const subject = question === undefined ? 'a required question' : `the required question "${question}"`;
    caveats.push(`${item.state === 'missing' ? 'No captured evidence answers' : 'The evidence partly answers'} ${subject}.`);
  }
  for (const item of dossier.unresolved) {
    const named = item.claimIds ?? [];
    if (item.questionId !== undefined && named.length === 0 && open.has(item.questionId)) continue;
    if (named.length > 0 && named.every((id) => contested.has(id))) continue;
    caveats.push(item.description);
  }
  for (const claim of dossier.claims) {
    if (claim.status === 'contested') caveats.push(`The evidence disagrees on this claim: "${claim.text}".`);
  }
  return caveats;
}

/**
 * What a report needs from its dossier: the question, the freeze time, the citation index, the caveats and the stop
 * reason. The citation index marks a page as a primary source when a link that supports a claim states that a passage
 * of a capture of that page comes from a primary source.
 */
export function frameFromDossier(dossier: ResearchDossier): ReportFrame {
  const citationOfSource = new Map(dossier.citations.map((citation) => [citation.sourceId, citation.citationId]));
  const sourceOfPassage = new Map(dossier.passages.map((passage) => [passage.id, passage.sourceId]));
  const primary = new Set(
    dossier.links.flatMap(({ relation, sourceTier, passageId }) => {
      if (relation !== 'supports' || sourceTier !== 'primary') return [];
      const citation = citationOfSource.get(sourceOfPassage.get(passageId) ?? '');
      return citation === undefined ? [] : [citation];
    }),
  );
  return {
    question: dossier.question,
    frozenAt: dossier.frozenAt,
    sources: sourcesFromDossier(dossier).map((source) => (primary.has(source.citationId) ? { ...source, primary: true } : source)),
    caveats: caveatsFromDossier(dossier),
    stopReason: dossier.stopReason,
    coverageComplete: dossier.coverage.length > 0 && dossier.coverage.every((entry) => entry.state === 'covered'),
  };
}

/**
 * Builds the final artifact of a fallback report. The report gets the status `verified` only when the same citation
 * checks pass that a report of a writer passes (spec.md §7.3).
 */
export function buildFallbackReport(
  dossier: ResearchDossier,
  version: number,
  identity: NewArtifactIdentity,
): ReportResult<ReportArtifact> {
  const draft = buildFallbackDraft(dossier, version);
  if (!draft.success) return draft;
  const checked = withVerification(draft.value, citationVerification(draft.value, sourcesFromDossier(dossier)));
  return buildReportArtifact(checked, frameFromDossier(dossier), identity);
}
