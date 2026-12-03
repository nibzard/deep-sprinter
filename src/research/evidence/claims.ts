import type { Id, ISODateTime } from '../runs/index';
import type {
  ClaimEvidenceLink,
  ClaimStatus,
  Evidence,
  EvidencePassage,
  SourceSnapshot,
  SourceTier,
  SupportLevel,
} from './types';
import { NOTHING } from './internal';
import { normalizeClaimText } from './text';

/** The rank of each source tier. A higher rank is a more authoritative source. */
const TIER_RANK: Readonly<Record<SourceTier, number>> = {
  primary: 5,
  secondary: 4,
  blog: 3,
  forum: 2,
  unreliable: 1,
};

/** The tier of a link when the branch did not set one. The upstream ledger uses the same value. */
export const DEFAULT_SOURCE_TIER: SourceTier = 'secondary';

/** The part of a link that the rules of the support of a claim read. */
type LinkEvidence = Pick<ClaimEvidenceLink, 'passageId' | 'sourceTier'>;

// The upstream ledger uses both values: an excerpt with more than 40 characters is evidence that a host copied from
// another host, and support that is more than 5 years old is less valuable.
const COPIED_EXCERPT_CHARS = 40;
const STALE_AFTER_YEARS = 5;
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/** The status of a claim from the number of passages that support it and the number of passages that contradict it. */
export function claimStatus(supportLinks: number, contradictionLinks: number): ClaimStatus {
  if (supportLinks === 0 && contradictionLinks > 0) return 'refuted';
  if (supportLinks > 0 && contradictionLinks > 0) return 'contested';
  if (supportLinks > 0) return 'supported';
  return 'open';
}

/** The most authoritative tier of a list of tiers that has at least one item. */
export function bestSourceTier(tiers: readonly SourceTier[]): SourceTier {
  let best = tiers[0] as SourceTier;
  for (const tier of tiers) if (TIER_RANK[tier] > TIER_RANK[best]) best = tier;
  return best;
}

function normalizedHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return url.toLowerCase().replace(/^www\./, '');
  }
}

/**
 * The independence group of one supporting passage (the rule `independenceKey` of the upstream ledger).
 * - A source that states an independence group belongs to that group on each host. A syndicated copy and a report that
 *   derives from a source state the group of that source, so they count once.
 * - A source without a group: a passage with a normalized excerpt of more than 40 UTF-16 code units, the count of the
 *   upstream rule, is its own group on all hosts. The same long excerpt on two hosts is one copied passage, and it
 *   counts once. A shorter passage belongs to the group of its host.
 */
export function independenceKey(source: Pick<SourceSnapshot, 'canonicalUrl' | 'independenceGroup'>, passageText: string): string {
  if (source.independenceGroup !== undefined) return `group:${source.independenceGroup}`;
  const excerpt = normalizeClaimText(passageText);
  return excerpt.length > COPIED_EXCERPT_CHARS ? `excerpt:${excerpt}` : `host:${normalizedHost(source.canonicalUrl)}`;
}

/** Each passage with the source snapshot that captured it. A passage without a source is not in the result. */
export function indexEvidence(
  sources: readonly SourceSnapshot[],
  passages: readonly EvidencePassage[],
): ReadonlyMap<Id, Evidence> {
  const snapshotById = new Map(sources.map((source) => [source.id, source] as const));
  const index = new Map<Id, Evidence>();
  for (const passage of passages) {
    const source = snapshotById.get(passage.sourceId);
    if (source) index.set(passage.id, { passage, source });
  }
  return index;
}

/** The number of independence groups in the supporting passages of a claim (upstream `independentSourceCount`). */
export function independentCorroboration(
  supportLinks: readonly LinkEvidence[],
  evidence: ReadonlyMap<Id, Evidence>,
): number {
  const groups = new Set<string>();
  for (const link of supportLinks) {
    const item = evidence.get(link.passageId);
    if (item) groups.add(independenceKey(item.source, item.passage.text));
  }
  return groups.size;
}

function isStale(supportLinks: readonly LinkEvidence[], evidence: ReadonlyMap<Id, Evidence>, referenceTime: ISODateTime): boolean {
  const reference = Date.parse(referenceTime);
  let newest = Number.NEGATIVE_INFINITY;
  for (const link of supportLinks) {
    const publishedAt = evidence.get(link.passageId)?.source.publishedAt;
    if (publishedAt === undefined) continue;
    const published = Date.parse(publishedAt);
    if (Number.isFinite(published) && published > newest) newest = published;
  }
  return newest !== Number.NEGATIVE_INFINITY && (reference - newest) / YEAR_MS > STALE_AFTER_YEARS;
}

/**
 * How well the evidence supports a claim (the rule `computeConfidence` of the upstream ledger).
 * A claim without support, or with a contradiction, has `low` support. Otherwise:
 * - Two or more independent sources of tier `primary` or `secondary` give `high`, or `medium` when the newest source is more than 5 years old.
 * - A source of tier `forum` or `unreliable` gives `low`.
 * - Each other source gives `medium`, or `low` when the newest source is more than 5 years old.
 *
 * The age of a source is the difference between `referenceTime` and its publication date. The upstream ledger reads the
 * clock for this difference. This function takes the time as an argument, so that the same evidence always gives the same result.
 */
export function evidentiarySupport(
  supportLinks: readonly LinkEvidence[],
  contradictionLinks: readonly LinkEvidence[],
  evidence: ReadonlyMap<Id, Evidence>,
  referenceTime: ISODateTime,
): SupportLevel {
  if (supportLinks.length === 0 || contradictionLinks.length > 0) return 'low';
  const independent = independentCorroboration(supportLinks, evidence);
  const tier = bestSourceTier(supportLinks.map((link) => link.sourceTier ?? DEFAULT_SOURCE_TIER));
  const stale = isStale(supportLinks, evidence, referenceTime);
  if (independent >= 2 && (tier === 'primary' || tier === 'secondary')) return stale ? 'medium' : 'high';
  if (tier === 'forum' || tier === 'unreliable') return 'low';
  return stale ? 'low' : 'medium';
}

/**
 * The passages that support the given claims, each once, in the order of `passages` (the rule
 * `supportingExcerptsForClaims` of the upstream ledger). Two passages with the same text after trim and lower case
 * are one passage: the result keeps the first.
 */
export function supportingPassagesForClaims(
  claims: readonly Id[],
  links: readonly ClaimEvidenceLink[],
  passages: readonly EvidencePassage[],
  sources: readonly SourceSnapshot[],
): readonly Evidence[] {
  const wanted = new Set(claims);
  const supporting = new Set<Id>();
  for (const link of links) {
    if (link.relation === 'supports' && wanted.has(link.claimId)) supporting.add(link.passageId);
  }
  const evidence = indexEvidence(sources, passages);
  const seen = new Set<string>();
  const result: Evidence[] = [];
  for (const passage of passages) {
    if (!supporting.has(passage.id)) continue;
    const key = passage.text.trim().toLowerCase();
    if (key === '' || seen.has(key)) continue;
    const item = evidence.get(passage.id);
    if (!item) continue;
    seen.add(key);
    result.push(item);
  }
  return result.length === 0 ? NOTHING : Object.freeze(result);
}
