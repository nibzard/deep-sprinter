import { createHash } from 'node:crypto';
import {
  meaningDifferences,
  normalizeClaimText,
  proposeMergeCandidates,
  statementRoots,
  type AnswerVerdict,
  type ClaimJudgment,
  type DuplicateVerdict,
  type EvidenceLedger,
  type JudgmentSource,
  type Relation,
  type ResearchClaim,
  type VerdictInput,
} from '../research/evidence/index';
import { MATERIAL_IMPORTANCE, materialQuestions } from '../research/evidence/material';
import {
  contradictsByRule,
  correctnessRequestOf,
  decisionOf,
  duplicateByScreen,
  escalationOf,
  PROVIDER_LIMITS,
  relationRequestOf,
  type AnswerScreenInput,
  type AnswerScreening,
  type BinaryJudgment,
  type ClaimRelation,
  type Decision,
  type DuplicateJudgment,
  type Escalation,
  type GenerationModel,
  type JudgedByModel,
} from '../providers/index';
import { ServiceError, type StoredTask } from '../service/index';
import { canonicalJson } from './keys';
import type { JobWork } from './jobs';

/**
 * The time that a verification task has to end after its admission. The coordinator ends a task that is open after
 * that time. The measured latency of Jev is 250 ms at p95, and that of a call of the research model is 2,966 ms at
 * p95 (T004): the time admits a few requests of each provider. A task that ends earlier releases the coordinator at
 * once, because the coordinator waits for the event of its end. A task whose work is not done at that time states
 * what is left, and the coordinator admits a new one for it.
 */
export const VERIFICATION_BUDGET_MS = 10_000;
/**
 * The least time that a verification task needs to be useful. The coordinator admits none for a shorter time, and it
 * collects the sources of the branches in no window when the window leaves less. The time admits four requests of Jev
 * at p95, or one call of the research model at p50 (T004).
 */
export const VERIFICATION_MIN_MS = 1_000;
/**
 * The time that the deadline of the wait of the coordinator adds to the budget of a verification at the least. The
 * coordinator waits for the event of a task that ends only while its deadline is at least `EVENT_WAIT_MIN_MS` away.
 */
export const VERIFICATION_WAKE_MARGIN_MS = 250;
/**
 * The time for which the coordinator collects the sources that the branches flagged before it admits a verification.
 * Several branches that end together send their sources in one task.
 */
export const VERIFICATION_WINDOW_MS = 500;
/** The most pairs that one verification task judges. A request admits `PROVIDER_LIMITS.pairsPerJudgment` pairs. */
const MAX_PAIRS_PER_TASK = 4 * PROVIDER_LIMITS.pairsPerJudgment;
/** The pivotal claims that one verification task screens. A run investigates a small number of high-impact claims. */
const PIVOTAL_CLAIMS_PER_TASK = 3;
/** The contradicting pairs that one verification task gives to its second judge. */
const SECOND_CHECKS_PER_TASK = 4;
/** The pairs of similar claims that one verification task gives to the decision provider. */
const DUPLICATE_CHECKS_PER_TASK = 10;
/** The claims of one required question that the comparison of duplicates reads. Its cost grows with the square. */
const DUPLICATE_CLAIMS_PER_QUESTION = 300;
/** The claims of one required question that the rule of a contradiction reads. */
const RULE_CLAIMS_PER_QUESTION = 12;
/** The passages of one required question that the rule of a contradiction reads. */
const RULE_PASSAGES_PER_QUESTION = 40;
/** The supporting passages that the screening of a claim reads. */
const SCREEN_EVIDENCE_PASSAGES = 5;

/** A source that a branch task sends to the verification, with the required questions that its branch served. */
export interface ReviewFlag {
  readonly source: string;
  readonly questions: readonly string[];
}

/**
 * An independent investigation that a verification asks for (spec.md §4.3): the competing claims of a contradiction
 * group on a material question, or a pivotal claim that the evidence does not establish. `key` names one
 * investigation in a run, so the run admits one branch for it.
 */
export interface Investigation {
  readonly kind: 'contradiction' | 'correctness';
  readonly key: string;
  readonly questionId: string;
  readonly claims: readonly string[];
}

/** What a verification task verifies: the sources that the branches flagged, and the state of the ledger. */
export interface VerificationObjective {
  readonly review: readonly ReviewFlag[];
  /** The state of the ledger for which the coordinator admitted the verification (`verificationFingerprint`). */
  readonly saw: string;
  /** The number of the task that the run admits for this state of the ledger, from 1. */
  readonly part: number;
}

/** A statement of a claim and the passage of a source that the verification judges against it. */
export interface ClaimPassagePair {
  /** The statement of the claim, in its normalized form. */
  readonly claim: string;
  readonly passageId: string;
}

/** A claim and the required question that it answers: the claim is pivotal for that question, and no screening states it. */
interface Pivotal {
  readonly claim: ResearchClaim;
  readonly questionId: string;
}

/** A screening that the code escalated to the research model, and whose check no task made. */
interface OpenEscalation {
  readonly claim: ResearchClaim;
  readonly questionId: string;
  /** The verdict of the screening that the code escalated. */
  readonly verdict: AnswerVerdict;
}

/**
 * The work of a verification that needs no source that a branch flagged (spec.md §4.5). A verdict ends each part: the
 * next verification of the run finds only what is still open.
 */
export interface VerificationWork {
  /**
   * The pairs of a statement and a passage that no verdict states: the pairs of each contradiction group, and then the
   * candidates of the rule of a contradiction among the claims of one required question.
   */
  readonly pairs: readonly ClaimPassagePair[];
  /** The supported claim of the highest rank of each question that is material to the answer, when no screening states it. At most three. */
  readonly pivotal: readonly Pivotal[];
  /**
   * The pairs of statements that a comparison found similar, that no verdict compares, and that only the decision
   * provider can judge. At most ten.
   */
  readonly duplicates: readonly (readonly [string, string])[];
  /** The screenings that the code escalated to the research model, when the time of their task ended before the check. */
  readonly escalations: readonly OpenEscalation[];
}

/**
 * The work of a verification of the ledger that needs no flagged source. The questions that are material to the answer
 * come first. The function reads the ledger only: it makes no provider call, so the coordinator can read it in a round.
 */
export function verificationWorkOf(ledger: EvidenceLedger): VerificationWork {
  const rootOf = statementRoots(ledger.verdicts);
  const claimById = new Map(ledger.claims.map((claim) => [claim.id, claim] as const));
  const statementOf = (claim: ResearchClaim): string => normalizeClaimText(claim.text);
  const passageText = new Map(ledger.passages.map(({ id, text }) => [id, text] as const));
  const required = ledger.plan?.requiredQuestions ?? [];
  const material = new Set(materialQuestions(ledger).map(({ id }) => id));
  // The questions that are material to the answer come first.
  const questions = required
    .map((question, index) => ({ question, index }))
    .sort((left, right) => Number(material.has(right.question.id)) - Number(material.has(left.question.id)) || left.index - right.index)
    .map(({ question }) => question);
  const keyOf = (claim: string, passageId: string): string => `${rootOf(claim)}|${passageId}`;
  const judged = new Set<string>();
  for (const verdict of ledger.verdicts) {
    if (verdict.kind === 'relation') judged.add(keyOf(verdict.claim, verdict.passageId));
  }
  // 1. The pairs that no verdict states, in the order of their importance.
  const pairs: ClaimPassagePair[] = [];
  const add = (claim: string, passageId: string): void => {
    const key = keyOf(claim, passageId);
    if (judged.has(key) || !passageText.has(passageId)) return;
    judged.add(key);
    pairs.push({ claim, passageId });
  };
  for (const group of ledger.contradictionGroups) {
    for (const { claimId, supportingPassageIds, contradictingPassageIds } of group.members) {
      const claim = claimById.get(claimId);
      if (claim !== undefined) for (const passageId of [...supportingPassageIds, ...contradictingPassageIds]) add(statementOf(claim), passageId);
    }
  }
  // A contradiction that the rule finds is a candidate. The decision provider makes the verdict.
  for (const { id } of questions) {
    const claims = ledger.claims.filter((claim) => claim.requiredQuestionIds.includes(id) && claim.status !== 'open');
    const claimIds = new Set(claims.map(({ id: claimId }) => claimId));
    const passageIds = [...new Set(ledger.links.filter(({ claimId }) => claimIds.has(claimId)).map(({ passageId }) => passageId))]
      .slice(0, RULE_PASSAGES_PER_QUESTION);
    for (const claim of claims.slice(0, RULE_CLAIMS_PER_QUESTION)) {
      for (const passageId of passageIds) if (contradictsByRule(claim.text, passageText.get(passageId) ?? '')) add(statementOf(claim), passageId);
    }
  }
  // 3. The pivotal claims: a main conclusion of the report depends on the answer to a question that is material to the
  // answer (spec.md §4.5, §4.6). The supported claim of the highest rank of each such question is pivotal when no
  // group holds it and no screening states it.
  const screened = new Set(
    ledger.verdicts.flatMap((verdict) => (verdict.kind === 'answer' ? [`${rootOf(verdict.claim)}|${verdict.questionId}`] : [])),
  );
  const ranked = ledger.rankings.flatMap(({ claimId }) => claimById.get(claimId) ?? []);
  const pivotal = questions.flatMap(({ id }) => {
    if (!material.has(id)) return [];
    const claim = ranked.find((candidate) => candidate.requiredQuestionIds.includes(id) && candidate.status === 'supported' && candidate.contradictionGroupIds.length === 0);
    return claim === undefined || screened.has(`${rootOf(statementOf(claim))}|${id}`) ? [] : [{ claim, questionId: id }];
  }).slice(0, PIVOTAL_CLAIMS_PER_TASK);
  // 3b. A screening escalated the claim to the research model, and the time of its task ended before the check. The
  // escalation is still open, so the next verification makes the check. The last verdict on a statement and a question
  // states the screening.
  const escalations: OpenEscalation[] = [];
  const screenings = new Map<string, AnswerVerdict>();
  for (const verdict of ledger.verdicts) {
    if (verdict.kind === 'answer') screenings.set(`${rootOf(verdict.claim)}|${verdict.questionId}`, verdict);
  }
  for (const [key, verdict] of screenings) {
    if ((verdict.escalation !== 'research_model' && verdict.escalation !== 'both') || verdict.judgment.source === 'research_model') continue;
    const claim = [...claimById.values()].find((candidate) => key === `${rootOf(statementOf(candidate))}|${verdict.questionId}`);
    if (claim !== undefined) escalations.push({ claim, questionId: verdict.questionId, verdict });
  }
  // 4. The similar pairs of the claims of one required question. The comparison merges nothing: a verdict does. The
  // comparison reads the claims that have support: their number is what the corroboration of a claim counts.
  const compared = new Set(
    ledger.verdicts.flatMap((verdict) => (verdict.kind === 'duplicate' ? [[...verdict.claims].sort().join('|')] : [])),
  );
  const duplicates: [string, string][] = [];
  questions: for (const { id } of questions) {
    const claims = ledger.claims.filter((claim) => claim.requiredQuestionIds.includes(id) && claim.status === 'supported').slice(0, DUPLICATE_CLAIMS_PER_QUESTION);
    for (const { claimIds } of proposeMergeCandidates(claims)) {
      if (duplicates.length >= DUPLICATE_CHECKS_PER_TASK) break questions;
      const first = claimById.get(claimIds[0]);
      const second = claimById.get(claimIds[1]);
      if (first === undefined || second === undefined) continue;
      const statements: [string, string] = [statementOf(first), statementOf(second)];
      const key = [...statements].sort().join('|');
      if (compared.has(key)) continue;
      compared.add(key);
      // The words made the decision, or the pair is implausible: only a pair that the words leave open goes on.
      if (duplicateByScreen(statements[0], statements[1]) !== undefined) continue;
      duplicates.push(statements);
    }
  }
  return { pairs, pivotal, duplicates, escalations };
}

/** `true` when a verification of the state of the ledger has work that needs no source that a branch flagged. */
export function hasVerificationWork(ledger: EvidenceLedger): boolean {
  const { pairs, pivotal, duplicates, escalations } = verificationWorkOf(ledger);
  return pairs.length > 0 || pivotal.length > 0 || duplicates.length > 0 || escalations.length > 0;
}

/** A relation verdict that the ledger stores or that a task makes. */
type RelationInput = Extract<VerdictInput, { kind: 'relation' }>;

/** The state of the ledger that a verification reads. A change of it gives the next verification new work. */
export function verificationFingerprint(ledger: EvidenceLedger): string {
  return createHash('sha256')
    .update(canonicalJson([ledger.claims.map(({ id, version }) => [id, version]), ledger.passages.length, ledger.verdicts.length]))
    .digest('hex')
    .slice(0, 16);
}

/** `true` for the record of a task that verifies the claims of its run (`verification` in its input). */
export function isVerificationTask(task: StoredTask): boolean {
  return task.taskType === 'research.plan' && typeof task.input?.verification === 'object' && task.input.verification !== null;
}

/** The objective of a verification task, or `undefined` when a record states none that the job can read. */
export function verificationObjectiveOf(task: StoredTask): VerificationObjective | undefined {
  const stated = task.taskType === 'research.plan' ? (task.input?.verification as Partial<VerificationObjective> | null | undefined) : undefined;
  const flags: unknown = stated?.review;
  const saw = stated?.saw;
  if (stated === null || stated === undefined || !Array.isArray(flags) || typeof saw !== 'string') return undefined;
  return {
    review: (flags as unknown[]).flatMap((value: unknown) => {
      const flag = value as Partial<ReviewFlag> | null | undefined;
      return typeof flag?.source === 'string' && Array.isArray(flag.questions)
        ? [{ source: flag.source, questions: flag.questions.filter((id): id is string => typeof id === 'string') }]
        : [];
    }),
    saw,
    part: typeof stated.part === 'number' ? stated.part : 1,
  };
}

/** The investigations that the verification tasks of a run stated, each once, in the order of their tasks. */
export function investigationsOf(tasks: readonly StoredTask[]): Investigation[] {
  const investigations: Investigation[] = [];
  for (const task of tasks) {
    if (!isVerificationTask(task) || task.state !== 'succeeded' || !Array.isArray(task.result?.investigations)) continue;
    for (const item of task.result.investigations as Partial<Investigation>[]) {
      const valid =
        (item?.kind === 'contradiction' || item?.kind === 'correctness') && typeof item.key === 'string' &&
        typeof item.questionId === 'string' && Array.isArray(item.claims) && item.claims.length > 0 &&
        item.claims.every((claim) => typeof claim === 'string');
      if (valid && !investigations.some(({ key }) => key === item.key)) {
        investigations.push({ kind: item.kind, key: item.key, questionId: item.questionId, claims: item.claims as string[] });
      }
    }
  }
  return investigations;
}

/** The identifier of the model of a generation model, when its adapter states one. */
function modelIdOf(model: GenerationModel): string | undefined {
  const stated = (model as { model?: unknown }).model;
  return typeof stated === 'string' && stated !== '' ? stated : undefined;
}

/**
 * The job of a verification task (spec.md §4.5): it judges the claims that the evidence of the run makes doubtful,
 * and it screens the pivotal conclusions. `untilMs` of the input of the task is the time by which the verification
 * ends. The verdicts come from the decision provider through `judgeClaims`. A contradiction that a rule in code finds
 * is a candidate for this judgment and not a verdict.
 *
 * 1. It selects the pairs of a claim and a passage that no verdict states: the pairs of each contradiction group, the
 *    candidates of the rule of a contradiction among the claims of one required question, and the passages of the
 *    sources that the branches flagged. It judges them in requests of `PROVIDER_LIMITS.pairsPerJudgment` pairs.
 * 2. A contradiction group on a material question whose claims state different values gets a second check: the
 *    research model judges each contradicting pair again. The verdict states whether the two judges agree. The group
 *    also asks for an independent investigation of the competing answers.
 * 3. The supported claim of the highest rank of each material question is pivotal. `screenAnswer` judges its relevance
 *    and its correctness apart. An uncertain screening goes to the research model, a claim that the evidence does not
 *    establish goes to more retrieval, and the verdict states the escalation. The task ends at `untilMs` with the
 *    verdicts that it made. It states the work that it did not end, and the next task takes that work: a second check
 *    that the time cut off, a screening that it did not start, and the check of the research model that an earlier
 *    screening asked for.
 * 4. The similar pairs of the claims of one required question go to `judgeDuplicate`. A verdict of `duplicate` that is
 *    certain at the threshold confirms that two statements make the same claim. The comparison merges nothing.
 *
 * The task records its verdicts in one batch. Its key is the identifier of the batch, so a second delivery of the
 * task changes nothing. A judgment that no one made (`skipped`) is no verdict: the link that the extraction made stays.
 * The strength and the distribution of a judgment are signals: the ledger stores them, and no rule of the status, the
 * support or the rank reads them.
 */
export async function verifyEvidence(work: JobWork): Promise<Readonly<Record<string, unknown>>> {
  const { run, task, operations, providers, call, now } = work;
  const objective = verificationObjectiveOf(task);
  const untilMs = task.input?.untilMs;
  if (objective === undefined || typeof untilMs !== 'number' || now() >= untilMs || run.status !== 'researching') return {};
  const decisions = providers.decisions;
  // The coordinator admits a verification task only when the decisions of the process can judge a pair.
  const judge = decisions?.judgeClaims?.bind(decisions);
  if (decisions === undefined || judge === undefined) return { skipped: 'no_decision_provider', investigations: [] };
  const loaded = await operations.loadRun(run.id);
  const ledger = loaded.ledger;
  if (!ledger?.plan || ledger.dossier || loaded.run.status !== 'researching') return {};

  const { calibration } = run.configuration;
  const rootOf = statementRoots(ledger.verdicts);
  const claimById = new Map(ledger.claims.map((claim) => [claim.id, claim] as const));
  const statementOf = (claim: ResearchClaim): string => normalizeClaimText(claim.text);
  const passageText = new Map(ledger.passages.map(({ id, text }) => [id, text] as const));
  const questionById = new Map(ledger.plan.requiredQuestions.map((question) => [question.id, question] as const));
  const material = (id: string): boolean => (questionById.get(id)?.importance ?? 0) >= MATERIAL_IMPORTANCE;
  const keyOf = (claim: string, passageId: string): string => `${rootOf(claim)}|${passageId}`;
  /** The last verdict on each pair: one that the ledger stores, or one that this task makes. A pair with a verdict is judged. */
  const latest = new Map<string, RelationInput>();
  for (const verdict of ledger.verdicts) {
    if (verdict.kind === 'relation') latest.set(keyOf(verdict.claim, verdict.passageId), verdict);
  }
  const linksOfPassage = new Map<string, typeof ledger.links>();
  for (const link of ledger.links) linksOfPassage.set(link.passageId, [...(linksOfPassage.get(link.passageId) ?? []), link]);
  /**
   * The strength and the uncertainty that a judge stated, as the ledger stores them. `source` names the judge: the
   * decision provider, or a rule or the research model when the fallback of the process made the judgment.
   */
  const judgmentOf = (result: JudgedByModel & { readonly source: JudgmentSource }, decision: { readonly score?: number; readonly uncertain?: boolean }): ClaimJudgment => ({
    providerId: calibration.providerId,
    calibrationVersion: calibration.version,
    ...(decision.score === undefined ? {} : { score: decision.score }),
    ...(decision.uncertain === undefined ? {} : { uncertain: decision.uncertain }),
    ...(result.model === undefined ? {} : { modelId: result.model }),
    source: result.source,
  });

  // The work that needs no flagged source. The coordinator reads the same selection to admit the last verification of
  // a run.
  const selected = verificationWorkOf(ledger);

  // 1. The pairs that no verdict states, in the order of their importance.
  const pairs: ClaimPassagePair[] = [];
  const seen = new Set<string>();
  /** The pairs that the task left out because its limit of pairs is full. The next task takes them. */
  let overflow = 0;
  const add = (claim: string, passageId: string): void => {
    const key = keyOf(claim, passageId);
    if (seen.has(key) || latest.has(key) || !passageText.has(passageId)) return;
    seen.add(key);
    if (pairs.length >= MAX_PAIRS_PER_TASK) {
      overflow += 1;
      return;
    }
    pairs.push({ claim, passageId });
  };
  for (const { claim, passageId } of selected.pairs) add(claim, passageId);
  // The passages of the sources that the branches flagged. A passage can contradict a claim of high impact that
  // answers a question of its branch, also when no claim cites the passage.
  const ranked = ledger.rankings.flatMap(({ claimId }) => claimById.get(claimId) ?? []);
  for (const flag of objective.review) {
    for (const passage of ledger.passages) {
      if (passage.sourceId !== flag.source) continue;
      for (const link of linksOfPassage.get(passage.id) ?? []) {
        const claim = claimById.get(link.claimId);
        if (claim !== undefined && link.relation !== 'insufficient') add(statementOf(claim), passage.id);
      }
      for (const questionId of flag.questions) {
        for (const claim of ranked.filter((claim) => claim.status === 'supported' && claim.requiredQuestionIds.includes(questionId)).slice(0, PIVOTAL_CLAIMS_PER_TASK)) {
          add(statementOf(claim), passage.id);
        }
      }
    }
  }

  const verdicts: VerdictInput[] = [];
  const late = (): boolean => now() >= untilMs;
  let sent = 0;
  let failed = 0;
  let unjudged = 0;
  let relationVerdicts = 0;
  let firstFailure: unknown;
  for (let at = 0; at < pairs.length && !late(); at += PROVIDER_LIMITS.pairsPerJudgment) {
    const batch = pairs.slice(at, at + PROVIDER_LIMITS.pairsPerJudgment);
    let results: readonly ClaimRelation[] | undefined;
    try {
      results = await judge({ pairs: batch.map(({ claim, passageId }) => ({ claim, passage: passageText.get(passageId) ?? '' })) }, call());
    } catch (error) {
      failed += batch.length;
      firstFailure ??= error;
      break;
    }
    sent += batch.length;
    batch.forEach((pair, index) => {
      const result = results![index];
      // A judgment that no one made is no verdict.
      if (result === undefined || result.source === 'skipped') {
        unjudged += 1;
        return;
      }
      const verdict: RelationInput = {
        kind: 'relation',
        claim: pair.claim,
        passageId: pair.passageId,
        relation: result.relation.label,
        judgment: {
          ...judgmentOf(result, result.relation.decision),
          label: result.relation.label,
          ...(result.relation.probabilities === undefined ? {} : { probabilities: result.relation.probabilities as Readonly<Record<Relation, number>> }),
        },
      };
      verdicts.push(verdict);
      latest.set(keyOf(pair.claim, pair.passageId), verdict);
      relationVerdicts += 1;
    });
  }

  // 2. The second check of a contradiction on a critical numerical claim, and its investigation.
  const second = providers.judge;
  let checked = 0;
  let unchecked = 0;
  let deferred = 0;
  const investigations: Investigation[] = [];
  for (const group of ledger.contradictionGroups) {
    const members = group.members.flatMap((member) => {
      const claim = claimById.get(member.claimId);
      return claim === undefined ? [] : [{ claim, passageIds: member.contradictingPassageIds }];
    });
    const claims = members.map(({ claim }) => claim);
    const questionId = [...new Set(claims.flatMap(({ requiredQuestionIds }) => requiredQuestionIds))].find(material);
    // The claims state different values: the question has competing answers.
    const competing = members.length === group.members.length && members.length > 1 &&
      claims.some((left, index) => claims.slice(index + 1).some((right) => meaningDifferences(left.text, right.text).includes('value')));
    // A verdict that denies each contradiction of the group ends the dispute.
    const opposed = members.some(({ claim, passageIds }) =>
      passageIds.some((passageId) => {
        const verdict = latest.get(keyOf(statementOf(claim), passageId));
        return verdict === undefined || verdict.relation === 'contradicts';
      }));
    if (questionId === undefined || !competing || !opposed) continue;
    investigations.push({ kind: 'contradiction', key: `group:${group.id}`, questionId, claims: claims.map(({ text }) => text) });
    if (second === undefined) continue;
    for (const { claim, passageIds } of members) {
      for (const passageId of passageIds) {
        const first = latest.get(keyOf(statementOf(claim), passageId));
        // A contradiction that the decision provider stated gets one second check. The verdict of that check replaces it.
        if (first === undefined || first.relation !== 'contradicts' || first.judgment.source !== 'decision_provider') continue;
        if (late()) {
          deferred += 1;
          continue;
        }
        if (checked >= SECOND_CHECKS_PER_TASK) continue;
        const answer = await second.complete(relationRequestOf({ claim: first.claim, passage: passageText.get(passageId) ?? '' }), call()).catch(() => undefined);
        if (answer === undefined) {
          unchecked += 1;
          if (late()) deferred += 1;
          continue;
        }
        checked += 1;
        // The judges agree: the verdict stands, and it is certain when the decision provider was certain. They
        // disagree: the verdict keeps the contradiction that the decision provider stated, and it is uncertain. The
        // confidence of the research model is a signal and not a calibrated probability.
        const agree = answer.relation === first.relation;
        const strength = `strength ${first.judgment.score ?? 'none'}`;
        const confidence = `confidence ${answer.confidence}`;
        verdicts.push({
          kind: 'relation',
          claim: first.claim,
          passageId,
          relation: first.relation,
          judgment: {
            providerId: second.provider,
            ...(modelIdOf(second) === undefined ? {} : { modelId: modelIdOf(second) }),
            score: answer.confidence,
            label: first.relation,
            uncertain: !agree || first.judgment.uncertain === true,
            source: 'research_model',
            reason: agree
              ? `The decision provider states ${first.relation} (${strength}) and the research model states ${answer.relation} (${confidence}). The judges agree.`
              : `The decision provider states ${first.relation} (${strength}) and the research model states ${answer.relation} (${confidence}). The judges disagree, so the verdict is uncertain.`,
          },
        });
      }
    }
  }

  // 3. The screening of the pivotal conclusions: the relevance and the correctness apart.
  let screened = 0;
  let unscreened = 0;
  let escalated = 0;
  /** The question, the claim and the passages that support it, as the screening and its check read them. */
  const screeningInputOf = (claim: ResearchClaim, questionId: string): AnswerScreenInput => {
    const supporting = [...new Set(ledger.links.filter((link) => link.claimId === claim.id && link.relation === 'supports').map(({ passageId }) => passageId))]
      .slice(0, SCREEN_EVIDENCE_PASSAGES)
      .flatMap((passageId) => passageText.get(passageId) ?? []);
    return { question: questionById.get(questionId)?.text ?? '', answer: claim.text, evidence: supporting.join('\n'), pivotal: true };
  };
  /** The verdict of a screening of a claim, with the judgment of the judge that made it. */
  const answerVerdict = (claim: ResearchClaim, questionId: string, result: Pick<AnswerScreening, 'relevance' | 'correctness' | 'escalation'>, judgment: ClaimJudgment): VerdictInput => ({
    kind: 'answer',
    claim: statementOf(claim),
    questionId,
    relevance: result.relevance.decision,
    correctness: result.correctness.decision,
    escalation: result.escalation,
    judgment,
  });
  /** The investigation that an escalation to more retrieval asks for. */
  const retrievalInvestigation = (claim: ResearchClaim, questionId: string, escalation: Escalation): void => {
    if (escalation === 'more_retrieval' || escalation === 'both') {
      investigations.push({ kind: 'correctness', key: `claim:${rootOf(statementOf(claim))}`, questionId, claims: [claim.text] });
    }
  };
  /**
   * The check of the research model that an escalation asks for. The verdict of the check keeps the relevance of the
   * screening and states the escalation that remains. The result is `undefined` when no check ran: the escalation
   * stays open, and the unresolved list keeps the claim.
   */
  const researchCheck = async (claim: ResearchClaim, questionId: string, relevance: Decision): Promise<Escalation | undefined> => {
    escalated += 1;
    if (second === undefined || late()) return undefined;
    const check = await second.complete(correctnessRequestOf(screeningInputOf(claim, questionId)), call()).catch(() => undefined);
    if (check === undefined) {
      if (late()) deferred += 1;
      return undefined;
    }
    // The confidence of the research model is a signal and not a calibrated probability, so the verdict is uncertain.
    const correctness: BinaryJudgment = { decision: decisionOf(check.correct ? 'yes' : 'no', check.confidence, true) };
    const escalation = escalationOf({ decision: relevance }, correctness, { pivotal: true, researchModelChecked: true });
    verdicts.push(
      answerVerdict(claim, questionId, { relevance: { decision: relevance }, correctness, escalation }, {
        providerId: second.provider,
        ...(modelIdOf(second) === undefined ? {} : { modelId: modelIdOf(second) }),
        score: check.confidence,
        uncertain: true,
        source: 'research_model',
        reason: `The screening escalated the claim. The research model states that the evidence ${check.correct ? 'establishes' : 'does not establish'} it.`,
      }),
    );
    return escalation;
  };
  const screen = decisions.screenAnswer?.bind(decisions);
  if (screen !== undefined) {
    for (const { claim, questionId } of selected.pivotal) {
      if (late()) {
        deferred += 1;
        continue;
      }
      const first = await screen(screeningInputOf(claim, questionId), call()).catch(() => undefined);
      // A screening that no one made states the safe label of a judgment that no one made. It is no verdict.
      if (first === undefined || first.source === 'skipped') {
        unscreened += 1;
        continue;
      }
      verdicts.push(answerVerdict(claim, questionId, first, {
        ...judgmentOf(first, first.correctness.decision),
        uncertain: first.relevance.decision.uncertain === true || first.correctness.decision.uncertain === true,
        reason: `The relevance is ${first.relevance.decision.label} and the correctness is ${first.correctness.decision.label}.`,
      }));
      screened += 1;
      // Without the check, the escalation of the screening stands.
      const escalation = first.escalation === 'research_model' || first.escalation === 'both'
        ? (await researchCheck(claim, questionId, first.relevance.decision)) ?? first.escalation
        : first.escalation;
      retrievalInvestigation(claim, questionId, escalation);
    }
    // A screening of an earlier task escalated its claim, and the time of that task ended before the check. Without a
    // research model in the process, the escalation stays open.
    for (const { claim, questionId, verdict } of selected.escalations) {
      if (late()) {
        deferred += 1;
        continue;
      }
      if (second !== undefined) retrievalInvestigation(claim, questionId, (await researchCheck(claim, questionId, verdict.relevance)) ?? verdict.escalation);
    }
  }

  // 4. The similar pairs of the claims of one required question. The comparison merges nothing: a verdict does.
  let duplicates = 0;
  let compared = 0;
  const compare = decisions.judgeDuplicate?.bind(decisions);
  if (compare !== undefined) {
    for (const statements of selected.duplicates) {
      if (late() || compared >= DUPLICATE_CHECKS_PER_TASK) break;
      compared += 1;
      const result = await compare({ first: statements[0], second: statements[1] }, call()).catch(() => undefined);
      if (result === undefined || result.source === 'skipped') continue;
      // Two statements make the same claim only when the decision provider confirmed it and its judgment is certain.
      const same = result.decision.label === 'duplicate' && result.decision.uncertain !== true;
      const judgment: ClaimJudgment = {
        ...judgmentOf(result, result.decision),
        ...(same ? {} : { reason: `The decision provider states ${result.decision.label} with the strength ${result.decision.score ?? 'none'}. The two claims stay apart.` }),
      };
      verdicts.push({ kind: 'duplicate', claims: statements, label: same ? 'duplicate' : 'distinct', judgment } satisfies DuplicateVerdict);
      duplicates += 1;
    }
  }

  // A decision provider that answered nothing makes the task fail, so the coordinator admits a new attempt.
  if (verdicts.length === 0 && firstFailure !== undefined) throw firstFailure;
  let accepted = 0;
  let rejected = 0;
  if (verdicts.length > 0) {
    try {
      const recorded = await operations.recordVerdicts(run.id, { taskKey: task.taskKey, verdicts });
      accepted = recorded.accepted;
      rejected = recorded.rejected.length;
    } catch (error) {
      // The research of the run stopped. The verdicts came too late for the dossier.
      if (!(error instanceof ServiceError && error.code === 'dossier_frozen')) throw error;
      return { outcome: 'late', verdicts: verdicts.length, investigations };
    }
  }
  return {
    pairs: pairs.length,
    sent,
    verdicts: relationVerdicts,
    unjudged,
    failed,
    /** The pairs that the task did not reach before its time ended, and the pairs that its limit left out. */
    remaining: overflow + pairs.length - sent - failed,
    checked,
    unchecked,
    screened,
    unscreened,
    escalated,
    /** The second checks and the screenings that the task did not end before its time ended. */
    deferred,
    duplicates,
    compared,
    investigations,
    accepted,
    rejected,
    saw: objective.saw,
  };
}
