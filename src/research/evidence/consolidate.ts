import { cardForAssumption, cardForClaim, cardIdForAssumption, cardIdForClaim, cardSources, rankClaims, supportScore } from './cards';
import { claimStatus, evidentiarySupport, independentCorroboration, indexEvidence } from './claims';
import { CLAIM_KIND_RANK } from './ledger';
import type { Id, ResearchPlan } from '../runs/index';
import type {
  AnswerVerdict,
  CardEvent,
  ClaimEvidenceLink,
  ClaimJudgment,
  ClaimKind,
  ConsolidationResult,
  ContradictionGroup,
  CoverageEntry,
  CoverageState,
  EvidenceLedger,
  FindingCard,
  Relation,
  RelationVerdict,
  ResearchClaim,
  SourceTier,
  UnresolvedItem,
  Verdict,
} from './types';
import { NOTHING, deepFreeze, sameContent } from './internal';
import { normalizeClaimText, truncateText } from './text';

const CLAIM_ID_PREFIX = 'claim-';
const GROUP_ID_PREFIX = 'contradiction-';
const MAX_UNRESOLVED_ITEMS = 200;
const QUOTE_CHARS = 160;

interface LinkDraft {
  passageId: Id;
  relation: Relation;
  sourceTier?: SourceTier;
  judgment?: ClaimJudgment;
  candidateIds: Id[];
}

interface ClaimDraft {
  text: string;
  kind: ClaimKind;
  requiredQuestionIds: Id[];
  branchIds: Id[];
  qualifiers: string[] | undefined;
  asOf: string | undefined;
  links: LinkDraft[];
  /** The judgment of the last verdict on each passage of the claim. */
  verdicts: Map<Id, ClaimJudgment>;
}

/** The judgment of the last verdict on each link, by claim and by passage. A link without an entry has no verdict. */
type VerdictIndex = ReadonlyMap<Id, ReadonlyMap<Id, ClaimJudgment>>;

function add<T>(value: T, to: T[]): void {
  if (!to.includes(value)) to.push(value);
}

function withoutVersion<T extends { version: number }>(value: T): Omit<T, 'version'> {
  const content = { ...value } as Partial<T>;
  delete content.version;
  return content as Omit<T, 'version'>;
}

function claimNumber(claimId: Id): number {
  return Number(claimId.slice(CLAIM_ID_PREFIX.length));
}

function lowest(claims: readonly ResearchClaim[]): ResearchClaim {
  return claims.reduce((first, claim) => (claimNumber(claim.id) < claimNumber(first.id) ? claim : first));
}

function passageNumber(passageId: Id): number {
  return Number(passageId.slice('passage-'.length));
}

function groupNumber(groupId: Id): number {
  return Number(groupId.slice(GROUP_ID_PREFIX.length));
}

function listFor<T>(map: Map<Id, T[]>, key: Id): T[] {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  return list;
}

function quotedList(texts: readonly string[]): string {
  if (texts.length <= 1) return texts.map((text) => `"${text}"`).join('');
  return `${texts.slice(0, -1).map((text) => `"${text}"`).join(', ')} and "${texts[texts.length - 1]}"`;
}

function quoted(text: string): string {
  return `"${truncateText(text, QUOTE_CHARS)}"`;
}

/**
 * The statements that the verdicts joined, as one root for each statement (spec.md §4.5). Two claims with the same
 * meaning in other words stay two claims until a verdict of `duplicate` states that they are the same statement, and
 * its judgment is certain at the threshold. The strength of a judgment is a signal: it sets only its uncertainty. The
 * root of a set of joined statements is the statement that comes first in code unit order. `text` is a statement in
 * its normalized form.
 */
export function statementRoots(verdicts: readonly Verdict[]): (text: string) => string {
  const parent = new Map<string, string>();
  const rootOf = (text: string): string => {
    // A statement that no verdict joined is its own root. The parent of each statement comes before it in code unit
    // order, so each chain ends and no chain has a cycle.
    let root = text;
    for (let next = parent.get(root); next !== undefined && next !== root; next = parent.get(root)) root = next;
    parent.set(text, root);
    return root;
  };
  for (const verdict of verdicts) {
    if (verdict.kind !== 'duplicate' || verdict.label !== 'duplicate' || verdict.judgment.uncertain === true) continue;
    const first = rootOf(verdict.claims[0]);
    const second = rootOf(verdict.claims[1]);
    if (first < second) parent.set(second, first);
    else if (second < first) parent.set(first, second);
  }
  return rootOf;
}

/**
 * A relation verdict on one claim. The verdict states the relation of its passage to the claim, so it replaces each
 * link of that passage: the last verdict on a passage wins. The new link keeps the source tier and the raw candidate
 * claims of the links that stated the same relation. A merge or a verdict removes no raw candidate claim.
 */
function applyVerdict(draft: ClaimDraft, verdict: RelationVerdict): void {
  const former = draft.links.filter((link) => link.passageId === verdict.passageId);
  // The link keeps the source tier and the raw candidate claims of each link that it replaces. A verdict changes the
  // relation of a passage, and it removes no evidence.
  const tier = former.find((link) => link.sourceTier !== undefined)?.sourceTier;
  const link: LinkDraft = {
    passageId: verdict.passageId,
    relation: verdict.relation,
    ...(tier !== undefined && { sourceTier: tier }),
    judgment: verdict.judgment,
    candidateIds: former.flatMap((item) => [...item.candidateIds]),
  };
  const position = former.length === 0 ? -1 : draft.links.indexOf(former[0]);
  for (const item of former) draft.links.splice(draft.links.indexOf(item), 1);
  draft.links.splice(position === -1 ? draft.links.length : position, 0, link);
  draft.verdicts.set(verdict.passageId, verdict.judgment);
}

/**
 * Why the claims are a group, as text (spec.md §6): each passage of the group with the claims that it supports and the
 * claims that it contradicts, and the count of these relations that have a verdict. The ledger keeps the claims apart
 * and computes no average.
 */
function justificationOf(
  group: Omit<ContradictionGroup, 'id' | 'justification'>,
  sourceLabel: (passageId: Id) => string,
  textOf: ReadonlyMap<Id, string>,
  verdictOf: VerdictIndex,
): string {
  const parts: string[] = [];
  let total = 0;
  let judged = 0;
  let uncertain = 0;
  for (const passageId of group.passageIds) {
    const relations: string[] = [];
    for (const relation of ['supports', 'contradicts'] as const) {
      const claimIds = group.members
        .filter((member) => (relation === 'supports' ? member.supportingPassageIds : member.contradictingPassageIds).includes(passageId))
        .map((member) => member.claimId);
      if (claimIds.length === 0) continue;
      relations.push(`${relation} ${quotedList(claimIds.map((id) => truncateText(textOf.get(id) ?? id, QUOTE_CHARS)))}`);
      for (const claimId of claimIds) {
        total += 1;
        const judgment = verdictOf.get(claimId)?.get(passageId);
        if (judgment === undefined) continue;
        judged += 1;
        if (judgment.uncertain === true) uncertain += 1;
      }
    }
    if (relations.length > 0) parts.push(`${sourceLabel(passageId)} ${relations.join(' and ')}.`);
  }
  const verdict =
    judged === 0
      ? 'No verdict states these relations.'
      : `${judged} of ${total} relations ${judged === 1 ? 'has' : 'have'} a verdict${uncertain === 0 ? '.' : `, and ${uncertain} of them ${uncertain === 1 ? 'is' : 'are'} uncertain at the threshold.`}`;
  return `${parts.join(' ')} ${verdict} The claims stay apart: the ledger computes no average.`;
}

/**
 * The claims that answer each required question of the plan, and the state of each question. A ledger without a plan
 * has no coverage entry. The claims are in the order of the plan.
 */
export function assessCoverage(claims: readonly ResearchClaim[], plan: ResearchPlan | undefined): readonly CoverageEntry[] {
  if (!plan) return NOTHING;
  return Object.freeze(
    plan.requiredQuestions.map((question) => {
      const linked = claims.filter((claim) => claim.requiredQuestionIds.includes(question.id));
      const state: CoverageState = linked.some((claim) => claim.status === 'contested' || claim.status === 'refuted')
        ? 'partial'
        : linked.some((claim) => claim.status === 'supported')
          ? 'covered'
          : 'missing';
      return deepFreeze({ requiredQuestionId: question.id, state, claimIds: linked.map((claim) => claim.id) });
    }),
  );
}

/**
 * The contradiction groups of the links (spec.md §6). A passage that supports one claim and contradicts another
 * claim makes the two claims incompatible. The claims stay apart: this function makes no claim and changes no text.
 * Two incompatible pairs that share a claim form one group.
 *
 * Each identifier names one group in a run. A conflict does not disappear, so each group of `previous` is a part of
 * one group of the result:
 * - A group that has one or more groups of `previous` keeps the highest identifier of those groups. The identifier of
 *   a group stays the same while the group grows, and a merged group has one identifier.
 * - Each other group is new. It gets the next number above each number in use, so no identifier names two groups.
 *   The new groups get their numbers in the order of their lowest claim.
 * The result is in the order of the identifiers. Each group states why it is a group (`justification`).
 */
function contradictionGroups(
  links: readonly ClaimEvidenceLink[],
  previous: readonly ContradictionGroup[],
  sourceLabel: (passageId: Id) => string,
  textOf: ReadonlyMap<Id, string>,
  verdictOf: VerdictIndex,
): readonly ContradictionGroup[] {
  const byPassage = new Map<Id, { supports: Id[]; contradicts: Id[] }>();
  for (const link of links) {
    if (link.relation === 'insufficient') continue;
    const entry = byPassage.get(link.passageId) ?? { supports: [], contradicts: [] };
    byPassage.set(link.passageId, entry);
    (link.relation === 'supports' ? entry.supports : entry.contradicts).push(link.claimId);
  }
  // Each set of incompatible claims has the claim with the lowest number as its root.
  const parent = new Map<Id, Id>();
  const find = (id: Id): Id => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as Id;
    parent.set(id, root);
    return root;
  };
  for (const { supports, contradicts } of byPassage.values()) {
    for (const left of supports) {
      for (const right of contradicts) {
        if (left === right) continue;
        if (!parent.has(left)) parent.set(left, left);
        if (!parent.has(right)) parent.set(right, right);
        const leftRoot = find(left);
        const rightRoot = find(right);
        if (leftRoot === rightRoot) continue;
        if (claimNumber(leftRoot) < claimNumber(rightRoot)) parent.set(rightRoot, leftRoot);
        else parent.set(leftRoot, rightRoot);
      }
    }
  }
  const members = new Map<Id, Id[]>();
  for (const id of parent.keys()) add(id, listFor(members, find(id)));
  const unnamed: Omit<ContradictionGroup, 'id'>[] = [];
  // The order of the groups does not depend on the order of the links.
  const roots = [...members.keys()].sort((left, right) => claimNumber(left) - claimNumber(right));
  for (const root of roots) {
    const claimIds = [...(members.get(root) as Id[])].sort((left, right) => claimNumber(left) - claimNumber(right));
    if (claimIds.length < 2) continue;
    const passageIds: Id[] = [];
    const supporting = new Map<Id, Id[]>();
    const contradicting = new Map<Id, Id[]>();
    for (const [passageId, entry] of byPassage) {
      const supports = entry.supports.filter((id) => find(id) === root);
      const contradicts = entry.contradicts.filter((id) => find(id) === root);
      // A passage belongs to the group only when it puts two different claims of the group against each other.
      if (!supports.some((left) => contradicts.some((right) => left !== right))) continue;
      passageIds.push(passageId);
      for (const id of supports) add(passageId, listFor(supporting, id));
      for (const id of contradicts) add(passageId, listFor(contradicting, id));
    }
    passageIds.sort((left, right) => passageNumber(left) - passageNumber(right));
    const group = {
      claimIds,
      passageIds,
      members: claimIds.map((claimId) => ({
        claimId,
        supportingPassageIds: supporting.get(claimId) ?? [],
        contradictingPassageIds: contradicting.get(claimId) ?? [],
      })),
    };
    unnamed.push({ ...group, justification: justificationOf(group, sourceLabel, textOf, verdictOf) });
  }
  if (unnamed.length === 0) return NOTHING;
  let next = Math.max(0, ...previous.map((group) => groupNumber(group.id))) + 1;
  const named = unnamed.map((group) => {
    const claims = new Set(group.claimIds);
    const absorbed = previous.filter((old) => old.claimIds.every((id) => claims.has(id)));
    const number = absorbed.length === 0 ? next++ : Math.max(...absorbed.map((old) => groupNumber(old.id)));
    return deepFreeze({ id: `${GROUP_ID_PREFIX}${number}`, ...group });
  });
  return Object.freeze(named.sort((left, right) => groupNumber(left.id) - groupNumber(right.id)));
}

/**
 * The parts of the research question that the evidence does not settle (spec.md §6): a required question without a
 * supported claim, each contradiction group, a verdict that contradicts a claim and that is uncertain at the threshold,
 * and a pivotal claim that its screening refused or left open. The unresolved list keeps a contradiction as it is.
 */
function unresolvedItems(
  plan: ResearchPlan | undefined,
  coverage: readonly CoverageEntry[],
  claims: readonly ResearchClaim[],
  groups: readonly ContradictionGroup[],
  links: readonly ClaimEvidenceLink[],
  verdicts: readonly Verdict[],
  rootOf: (text: string) => string,
  verdictOf: VerdictIndex,
): readonly UnresolvedItem[] {
  const questions = new Map((plan?.requiredQuestions ?? []).map((question) => [question.id, question] as const));
  const text = new Map(claims.map((claim) => [claim.id, claim.text] as const));
  const questionIds = new Map(claims.map((claim) => [claim.id, claim.requiredQuestionIds] as const));
  const importance = (id: Id): number => questions.get(id)?.importance ?? 0;
  const importanceOf = (claimId: Id): number => Math.max(0, ...(questionIds.get(claimId) ?? []).map(importance));
  const items: UnresolvedItem[] = [];
  for (const entry of coverage) {
    if (entry.state === 'covered') continue;
    const question = questions.get(entry.requiredQuestionId)?.text ?? entry.requiredQuestionId;
    items.push(
      deepFreeze({
        questionId: entry.requiredQuestionId,
        description:
          entry.state === 'missing'
            ? `No supported finding answers this required question: "${question}"`
            : `A finding that answers this required question is contested or refuted, so its answer is not sure: "${question}"`,
        importance: importance(entry.requiredQuestionId),
      }),
    );
  }
  for (const group of groups) {
    const quotedClaims = group.claimIds.map((id) => quoted(text.get(id) ?? id));
    let uncertain = 0;
    for (const member of group.members) {
      for (const passageId of [...member.supportingPassageIds, ...member.contradictingPassageIds]) {
        if (verdictOf.get(member.claimId)?.get(passageId)?.uncertain === true) uncertain += 1;
      }
    }
    const suffix = uncertain === 0 ? '' : ` The checks of the evidence were not sure in ${uncertain} ${uncertain === 1 ? 'case' : 'cases'}.`;
    items.push(
      deepFreeze({
        claimIds: group.claimIds,
        description: `The evidence disagrees between ${group.claimIds.length} findings, and the research did not settle which is correct: ${quotedClaims.join(' and ')}${suffix}`,
        importance: Math.max(0, ...group.claimIds.map(importanceOf)),
      }),
    );
  }
  const grouped = new Set(groups.flatMap((group) => [...group.claimIds]));
  const listed = new Set<Id>();
  for (const link of links) {
    // A relation that is uncertain at the threshold goes to the unresolved contradictions.
    if (link.relation !== 'contradicts' || grouped.has(link.claimId) || listed.has(link.claimId)) continue;
    if (verdictOf.get(link.claimId)?.get(link.passageId)?.uncertain !== true) continue;
    listed.add(link.claimId);
    items.push(
      deepFreeze({
        claimIds: [link.claimId],
        description: `The evidence may contradict this finding, because the checks of one source were not sure: ${quoted(text.get(link.claimId) ?? link.claimId)}`,
        importance: importanceOf(link.claimId),
      }),
    );
  }
  // The screening of a pivotal claim: the last verdict on a statement and a required question states the outcome.
  const screenings = new Map<string, AnswerVerdict>();
  for (const verdict of verdicts) {
    if (verdict.kind === 'answer') screenings.set(`${rootOf(verdict.claim)}|${verdict.questionId}`, verdict);
  }
  for (const claim of claims) {
    const root = rootOf(normalizeClaimText(claim.text));
    for (const questionId of claim.requiredQuestionIds) {
      const verdict = screenings.get(`${root}|${questionId}`);
      if (!verdict) continue;
      const importance = importanceOf(claim.id);
      const description =
        verdict.relevance.label === 'no'
          ? `The main finding of this required question does not answer it: "${questions.get(questionId)?.text ?? questionId}". The finding is: ${quoted(claim.text)}`
          : verdict.correctness.label === 'no'
            ? `The evidence does not prove a main finding: ${quoted(claim.text)}`
            : verdict.escalation === 'research_model' || verdict.escalation === 'both'
              ? `The checks of a main finding did not end: ${quoted(claim.text)}`
              : verdict.relevance.uncertain === true || verdict.correctness.uncertain === true
                ? `The checks were not sure of a main finding: ${quoted(claim.text)}`
                : undefined;
      if (description === undefined) continue;
      const claimIds = [claim.id];
      items.push(deepFreeze(verdict.relevance.label === 'no' ? { questionId, claimIds, description, importance } : { claimIds, description, importance }));
    }
  }
  return items.length === 0 ? NOTHING : Object.freeze(items.slice(0, MAX_UNRESOLVED_ITEMS));
}

/**
 * The one serialized step that changes the canonical claims of a run (spec.md §4.3, §4.5). The coordinator runs it
 * for one run at a time, after one or more batches or verdicts. The function is pure: it returns a new ledger.
 *
 * The step:
 * 1. Merges the raw candidate claims into canonical claims. Claims with the same normalized text are one claim. Two
 *    claims with the same meaning in other words are one claim only after a verdict of `duplicate` confirmed it: the
 *    consolidation merges nothing on its own. A claim keeps its identifier `claim-<n>` and its text, and its version
 *    increases when its content changes. A merge keeps each evidence link and each raw candidate claim.
 * 2. Stores one link for each passage and relation of a claim. The link names each raw candidate that stated it. The
 *    last relation verdict on a passage states the relation of its link.
 * 3. Assigns a contradiction group to incompatible claims. The group states its justification.
 * 4. Updates the coverage of the required questions and the unresolved list.
 * 5. Ranks the claims and projects one finding card for each ranked claim. Then it projects one compact card for each
 *    assumption of the plan (spec.md §2.1), after the cards of the claims. The events of the result publish the new
 *    cards, the changed cards and the cards that the rank, a refutation, a merge or a new plan removed.
 *
 * No rule of the status, the support or the rank reads the score or the probabilities of a judgment.
 *
 * A consolidation without a new batch, plan or verdict changes nothing and returns the same ledger.
 */
export function consolidate(ledger: EvidenceLedger): ConsolidationResult {
  if (!ledger.pending) return { ledger, changed: false, events: NOTHING };
  const evidence = indexEvidence(ledger.sources, ledger.passages);
  const rootOf = statementRoots(ledger.verdicts);

  // 1. The raw candidate claims, in the order of their first statement, as one draft for each canonical claim.
  const drafts = new Map<string, ClaimDraft>();
  for (const candidate of ledger.candidates) {
    const key = rootOf(normalizeClaimText(candidate.text));
    let draft = drafts.get(key);
    if (!draft) {
      draft = {
        text: candidate.text,
        kind: candidate.kind,
        requiredQuestionIds: [],
        branchIds: [],
        qualifiers: candidate.qualifiers ? [...candidate.qualifiers] : undefined,
        asOf: candidate.asOf,
        links: [],
        verdicts: new Map(),
      };
      drafts.set(key, draft);
    }
    if (CLAIM_KIND_RANK[candidate.kind] > CLAIM_KIND_RANK[draft.kind]) draft.kind = candidate.kind;
    for (const id of candidate.requiredQuestionIds) add(id, draft.requiredQuestionIds);
    add(candidate.branchId, draft.branchIds);
    for (const qualifier of candidate.qualifiers ?? []) add(qualifier, (draft.qualifiers ??= []));
    for (const item of candidate.evidence) {
      const link = draft.links.find((item2) => item2.passageId === item.passageId && item2.relation === item.relation);
      if (link) link.candidateIds.push(candidate.id);
      else {
        draft.links.push({
          passageId: item.passageId,
          relation: item.relation,
          ...(item.sourceTier !== undefined && { sourceTier: item.sourceTier }),
          ...(item.judgment !== undefined && { judgment: item.judgment }),
          candidateIds: [candidate.id],
        });
      }
    }
  }
  for (const verdict of ledger.verdicts) {
    if (verdict.kind !== 'relation') continue;
    const draft = drafts.get(rootOf(verdict.claim));
    if (draft) applyVerdict(draft, verdict);
  }

  // The claims of the last consolidation, by the root of their statement. A claim keeps its number and its text.
  const previousByRoot = new Map<string, ResearchClaim[]>();
  for (const claim of ledger.claims) add(claim, listFor(previousByRoot, rootOf(normalizeClaimText(claim.text))));
  for (const [key, previous] of previousByRoot) {
    const draft = drafts.get(key);
    if (draft && previous.length > 0) draft.text = lowest(previous).text;
  }

  // 2. The links and the state of each claim that does not depend on a contradiction group. A claim of the last
  // consolidation keeps its number: a group of merged claims takes the lowest number, and each other claim gets the
  // next number above each number in use.
  const links: ClaimEvidenceLink[] = [];
  const verdictIndex = new Map<Id, Map<Id, ClaimJudgment>>();
  let highest = Math.max(0, ...ledger.claims.map((claim) => claimNumber(claim.id)));
  const states = [...drafts].map(([key, draft]) => {
    const previous = previousByRoot.get(key) ?? [];
    const number = previous.length > 0 ? Math.min(...previous.map((claim) => claimNumber(claim.id))) : ++highest;
    const claimId = `${CLAIM_ID_PREFIX}${number}`;
    if (draft.verdicts.size > 0) verdictIndex.set(claimId, draft.verdicts);
    for (const link of draft.links) {
      links.push(
        deepFreeze({
          claimId,
          passageId: link.passageId,
          relation: link.relation,
          ...(link.sourceTier !== undefined && { sourceTier: link.sourceTier }),
          ...(link.judgment !== undefined && { judgment: link.judgment }),
          candidateIds: [...link.candidateIds],
        }),
      );
    }
    const supportLinks = draft.links.filter((link) => link.relation === 'supports');
    const contradictionLinks = draft.links.filter((link) => link.relation === 'contradicts');
    const level = evidentiarySupport(supportLinks, contradictionLinks, evidence, ledger.referenceTime);
    return {
      claimId,
      previous,
      support: supportScore(level),
      content: {
        id: claimId,
        runId: ledger.runId,
        text: draft.text,
        kind: draft.kind,
        status: claimStatus(supportLinks.length, contradictionLinks.length),
        requiredQuestionIds: deepFreeze([...draft.requiredQuestionIds]),
        branchIds: deepFreeze([...draft.branchIds]),
        evidenceIds: deepFreeze(draft.links.map((link) => link.passageId)),
        ...(draft.qualifiers !== undefined && { qualifiers: deepFreeze([...draft.qualifiers]) }),
        ...(draft.asOf !== undefined && { asOf: draft.asOf }),
        independentCorroboration: independentCorroboration(supportLinks, evidence),
      },
    };
  });

  // 3. The contradiction groups. Each group keeps the identifier that it has.
  const sourceNumberOf = new Map(ledger.sources.map((source, index) => [source.id, index + 1] as const));
  const sourceLabel = (passageId: Id): string => {
    const sourceId = evidence.get(passageId)?.source.id;
    return `S${sourceId === undefined ? '?' : sourceNumberOf.get(sourceId) ?? '?'}`;
  };
  const textOf = new Map(states.map((state) => [state.claimId, state.content.text] as const));
  const groups = contradictionGroups(links, ledger.contradictionGroups, sourceLabel, textOf, verdictIndex);
  const groupsOfClaim = new Map<Id, Id[]>();
  for (const group of groups) {
    for (const claimId of group.claimIds) add(group.id, listFor(groupsOfClaim, claimId));
  }

  // 4. The canonical claims. A claim with new content gets the next version. An unchanged claim stays the same object.
  const claims: ResearchClaim[] = states.map(({ claimId, content, previous }) => {
    const next = { ...content, contradictionGroupIds: deepFreeze([...(groupsOfClaim.get(claimId) ?? [])]) };
    if (previous.length === 1 && sameContent(withoutVersion(previous[0]), next)) return previous[0];
    const version = previous.length === 0 ? 1 : Math.max(...previous.map((claim) => claim.version)) + 1;
    return deepFreeze({ ...next, version });
  });
  const claimById = new Map(claims.map((claim) => [claim.id, claim] as const));
  const coverage = assessCoverage(claims, ledger.plan);
  const unresolved = unresolvedItems(ledger.plan, coverage, claims, groups, links, ledger.verdicts, rootOf, verdictIndex);

  // 5. The rank and the cards.
  const importance = new Map((ledger.plan?.requiredQuestions ?? []).map((question) => [question.id, question.importance] as const));
  // The cards of the assumptions of the plan come after the cards of the claims. The count of each kind stays in the
  // card limit of the ledger, which is the bound of the contract for the findings of a run.
  const assumptions = ledger.plan?.assumptions ?? [];
  const rankings = rankClaims({
    claims,
    support: new Map(states.map((state) => [state.claimId, state.support] as const)),
    importance,
    options: assumptions.length === 0 ? ledger.ranking : { ...ledger.ranking, cardLimit: Math.max(1, ledger.ranking.cardLimit - assumptions.length) },
  });
  const previousCards = new Map(ledger.cards.map((card) => [card.id, card] as const));
  const cardVersions: Record<string, number> = { ...ledger.cardVersions };
  const cards: FindingCard[] = [];
  const events: CardEvent[] = [];
  for (const ranking of rankings) {
    const claim = claimById.get(ranking.claimId) as ResearchClaim;
    const sources = cardSources(claim.id, links, evidence);
    const previous = previousCards.get(cardIdForClaim(claim.id));
    const next = cardForClaim(claim, ranking.rank, (cardVersions[cardIdForClaim(claim.id)] ?? 0) + 1, sources);
    if (previous && sameContent(withoutVersion(previous), withoutVersion(next))) {
      cards.push(previous);
      continue;
    }
    cardVersions[next.id] = next.version;
    cards.push(next);
    events.push(Object.freeze({ type: 'finding.upserted', finding: next }));
  }
  for (const assumption of assumptions) {
    const cardId = cardIdForAssumption(assumption.id);
    const previous = previousCards.get(cardId);
    const next = cardForAssumption(assumption, cards.length + 1, (cardVersions[cardId] ?? 0) + 1);
    if (previous && sameContent(withoutVersion(previous), withoutVersion(next))) {
      cards.push(previous);
      continue;
    }
    cardVersions[cardId] = next.version;
    cards.push(next);
    events.push(Object.freeze({ type: 'finding.upserted', finding: next }));
  }
  for (const previous of ledger.cards) {
    if (cards.some((card) => card.id === previous.id)) continue;
    const version = (cardVersions[previous.id] ?? previous.version) + 1;
    cardVersions[previous.id] = version;
    events.push(Object.freeze({ type: 'finding.removed', findingId: previous.id, version }));
  }

  // 6. The result. A value that did not change is the value of the input ledger.
  const claimsChanged = !sameList(ledger.claims, claims);
  // A link can change alone: a candidate claim that differs only in `asOf` joins a link and changes no claim.
  const linksChanged = !sameContent(ledger.links, links);
  const groupsChanged = !sameContent(ledger.contradictionGroups, groups);
  const coverageChanged = !sameContent(ledger.coverage, coverage);
  const unresolvedChanged = !sameContent(ledger.unresolved, unresolved);
  const cardsChanged = !sameList(ledger.cards, cards);
  // The factor values of a rank can change without a card change: a claim gets a required question, or the plan gets
  // a question of a higher importance. No card moves, and no card has a factor value.
  const rankingsChanged = !sameContent(ledger.rankings, rankings);
  // The arrays that grow with a run are copies without a freeze (see `appendBatch`).
  const keep = <T>(before: readonly T[], after: readonly T[], changed: boolean): readonly T[] =>
    changed ? [...after] : before;
  return {
    ledger: Object.freeze({
      ...ledger,
      pending: false,
      links: keep(ledger.links, links, linksChanged),
      claims: keep(ledger.claims, claims, claimsChanged),
      contradictionGroups: groupsChanged ? groups : ledger.contradictionGroups,
      coverage: coverageChanged ? coverage : ledger.coverage,
      unresolved: unresolvedChanged ? unresolved : ledger.unresolved,
      cards: keep(ledger.cards, cards, cardsChanged),
      rankings: cardsChanged || rankingsChanged ? rankings : ledger.rankings,
      cardVersions: Object.freeze(cardVersions),
    }),
    changed: claimsChanged || linksChanged || groupsChanged || coverageChanged || unresolvedChanged || cardsChanged || rankingsChanged,
    events: events.length === 0 ? NOTHING : Object.freeze(events),
  };
}

function sameList<T>(before: readonly T[], after: readonly T[]): boolean {
  return before.length === after.length && before.every((item, index) => item === after[index]);
}
