import type { ResearchDossier } from '../research/evidence/index';
import {
  SCREENING_REQUEST_TOKENS,
  STATEMENTS_PER_REQUEST,
  afterEscalation,
  afterScreening,
  citationVerification,
  changedConclusions,
  extractStatements,
  passageOf,
  patchClaims,
  sourcesFromDossier,
  withVerification,
  type ClaimPass,
  type ClaimVerdict,
  type DraftStatement,
  type FinishedVerification,
  type LocatedStatement,
  type ReportDraft,
  type Screening,
  type StatementJudgment,
} from '../research/reports/index';
import {
  ProviderError,
  citationByRule,
  contradictsByRule,
  entailmentRequestOf,
  estimatedTokensOf,
  type CallContext,
  type CitationCheck,
  type GenerationModel,
} from '../providers/index';
import type { WorkerDecisions } from './decisions';

/**
 * The checks of the claims of a draft (spec.md §5.3, §7.3, §14): the pass of the job `research.verify` that calls
 * the providers. The report domain extracts the statements, judges each one by a rule, and patches the text.
 *
 * 1. The pass screens each statement of the material claims with the entailment screening of the decision provider.
 *    One request holds 50 statements with the passage that each cites, in the limit of the context of the adapter.
 * 2. The research model reads a statement that the screening did not settle, and each synthesis and calculation that
 *    the screening did not entail with certainty. The calls start together.
 * 3. The pass patches the text: a hedge before a statement that the evidence does not support, and the removal of a
 *    statement that the evidence contradicts.
 *
 * The result states the source of each judgment: the decision provider, a rule in code, the research model, or no one.
 */

/**
 * The most statements that one pass sends to the research model. The fallback of a decision provider makes at most
 * eight calls to the research model in a run, and its kinds of judgment share them.
 */
export const MAX_ESCALATIONS = 8;

/** What the pass needs to call the providers. */
export interface ClaimPassWork {
  readonly dossier: ResearchDossier;
  readonly decisions: WorkerDecisions | undefined;
  /** The research model. It reads a statement that the screening did not settle. */
  readonly judge: GenerationModel | undefined;
  readonly call: () => CallContext;
  readonly now: () => number;
}

export interface CheckedDraft {
  /** The draft with the result of the pass. Its `text` is the text that the writer streamed. */
  readonly draft: ReportDraft;
  /**
   * The result of the pass on the draft. It holds the text with the controlled patches, the claims, and the judgment
   * of each statement with its source.
   */
  readonly result: FinishedVerification;
  readonly pass: ClaimPass;
  /** The number of the statements that cite their evidence in the draft, with the ones that are not material. */
  readonly statements: number;
  /** The statements of the material claims with the verdict `unsupported` or `contradicted`. */
  readonly found: readonly DraftStatement[];
  readonly screeningMs: number;
  readonly escalationMs: number;
}

interface Item {
  readonly located: LocatedStatement;
  readonly passage: string;
}

/**
 * Groups the statements in requests: at most `STATEMENTS_PER_REQUEST` statements, and at most
 * `SCREENING_REQUEST_TOKENS` tokens of statements and passages in the estimate of the decision adapters. A statement
 * that is above that limit alone goes in a request of its own, and the adapter can refuse it.
 *
 * The estimate of the adapter is not a count of characters: it gives two tokens to a digit and to a character of
 * another script. A count of characters let a request go above the context.
 */
function batchesOf(items: readonly Item[]): Item[][] {
  const groups: Item[][] = [];
  let group: Item[] = [];
  let tokens = 0;
  for (const item of items) {
    const size = estimatedTokensOf(item.located.statement.text) + estimatedTokensOf(item.passage);
    if (group.length > 0 && (group.length >= STATEMENTS_PER_REQUEST || tokens + size > SCREENING_REQUEST_TOKENS)) {
      groups.push(group);
      group = [];
      tokens = 0;
    }
    group.push(item);
    tokens += size;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** The screening of a statement as the port of the decisions states it. A judgment of no one is skipped. */
function screeningOf(check: CitationCheck): Screening {
  const label = check.source === 'skipped' ? undefined : check.decision.label;
  const settled = label === 'entailed' || label === 'not_entailed';
  // A rule in code states each of its judgments as uncertain. Its `entailed` is a fact of the two texts, because the
  // passage contains the statement. Its `not_entailed` is a candidate of contradiction, and a model must judge it.
  const contained = check.source === 'deterministic_filter' && label === 'entailed';
  return { source: check.source, label: settled ? label : 'skipped', certain: settled && (contained || check.decision.uncertain !== true) };
}

/** `true` when an error of a provider ends the pass: the caller cancelled the run, or the budget of the run refused the call. */
const stopsPass = (error: unknown): boolean => error instanceof ProviderError && (error.code === 'cancelled' || error.budgetRefused);

/**
 * Checks the claims of a draft, and patches its text (spec.md §5.3, §7.3).
 *
 * The pass starts from the result of the citation checks of the draft. It reads the statements of the material claims:
 * the statements of the executive summary and of the direct answer. It sends each one to the screening with the passage
 * that it cites. A statement of the decision provider that is certain settles its statement, except a synthesis and a
 * calculation that the screening does not entail: those go to the research model. The research model also reads each
 * statement with an uncertain screening: at most `MAX_ESCALATIONS` in one pass, and the conclusions first. The calls
 * start together, so the pass takes the time of the slowest call.
 *
 * When the decision provider fails, a rule in code judges the statements of the request. A statement that no one
 * judged stays unsettled, and the report is `partial` when the statement is material. The time limit of the job ends
 * the screening and the escalation: the statements that they did not settle stay unsettled. A refusal of the budget
 * of the run ends the pass with its error.
 */
export async function checkClaims(work: ClaimPassWork, draft: ReportDraft): Promise<CheckedDraft> {
  const { dossier, decisions, judge, call, now } = work;
  const startedAt = now();
  const deadline = call().deadlineMs;
  const statements = extractStatements(draft.text, dossier);
  const material = statements.filter(({ statement }) => statement.material);
  const passages = new Map(material.map((located) => [located.key, passageOf(dossier, located.statement)]));
  const judgments = new Map<string, StatementJudgment>();
  const unsettled = (located: LocatedStatement): StatementJudgment => ({ ...located.statement, source: 'skipped', label: 'skipped', certain: false, verdict: 'unsettled' });

  // 1. The screening of the decision provider.
  let screeningMs = 0;
  const screenings = new Map<string, Screening>();
  const batch = decisions?.checkCitations?.bind(decisions);
  const single = decisions?.checkCitation?.bind(decisions);
  if (batch !== undefined || single !== undefined) {
    const screeningStartedAt = now();
    const pairOf = ({ located }: Item) => ({ statement: located.statement.text, passage: passages.get(located.key) ?? '' });
    const ask = async (items: readonly Item[]): Promise<readonly (CitationCheck | undefined)[]> =>
      batch !== undefined ? batch({ citations: items.map(pairOf) }, call()) : Promise.all(items.map((item) => single?.(pairOf(item), call())));
    for (const group of batchesOf(material.flatMap((located) => {
      const passage = passages.get(located.key) ?? '';
      return passage === '' ? [] : [{ located, passage }];
    }))) {
      if (now() >= deadline) break;
      let checks: readonly (CitationCheck | undefined)[];
      try {
        checks = await ask(group);
      } catch (error) {
        if (stopsPass(error)) throw error;
        // The provider did not answer. A rule in code judges each statement of the request, as the fallback of a
        // decision provider does.
        for (const { located } of group) {
          const byRule = citationByRule(pairOf({ located, passage: passages.get(located.key) ?? '' }));
          if (byRule !== undefined) screenings.set(located.key, screeningOf(byRule));
        }
        continue;
      }
      group.forEach(({ located }, index) => {
        const check = checks[index];
        if (check !== undefined) screenings.set(located.key, screeningOf(check));
      });
    }
    screeningMs = now() - screeningStartedAt;
  }

  // 2. The verdict of each statement after the screening.
  const escalation: Item[] = [];
  for (const located of material) {
    if ((passages.get(located.key) ?? '') === '') {
      // The dossier holds no passage and no table for the sources of the statement. Nothing in the evidence supports it.
      judgments.set(located.key, { ...located.statement, source: 'deterministic_filter', label: 'not_entailed', certain: true, verdict: 'unsupported' });
      continue;
    }
    const screening = screenings.get(located.key);
    if (screening === undefined || screening.source === 'skipped') {
      judgments.set(located.key, unsettled(located));
      continue;
    }
    const after = afterScreening(located.statement, screening);
    judgments.set(located.key, { ...located.statement, source: screening.source, label: screening.label, certain: screening.certain, verdict: after.verdict });
    if (after.escalate) escalation.push({ located, passage: passages.get(located.key) ?? '' });
  }

  // 3. The escalation to the research model. The conclusions go first, and the calls start together: a slow statement
  //    delays no other, and the pass takes the time of the slowest call.
  let escalationMs = 0;
  if (judge !== undefined && escalation.length > 0 && now() < deadline) {
    const escalationStartedAt = now();
    escalation.sort((left, right) => Number(right.located.statement.conclusion) - Number(left.located.statement.conclusion));
    /** Reads one statement and keeps the judgment of the model. A model that gave no usable answer leaves the screening. */
    const read = async ({ located, passage }: Item): Promise<void> => {
      let answer: { entailed: boolean; confidence: number } | undefined;
      try {
        answer = await judge.complete(entailmentRequestOf({ statement: located.statement.text, passage }), call());
      } catch (error) {
        if (stopsPass(error)) throw error;
      }
      if (answer === undefined) return;
      judgments.set(located.key, {
        ...located.statement,
        source: 'research_model',
        label: answer.entailed ? 'entailed' : 'not_entailed',
        certain: true,
        verdict: afterEscalation(answer.entailed, !answer.entailed && contradictsByRule(located.statement.text, passage)),
      });
    };
    // The reservations of the calls in flight count as spend. The budget of the run can refuse a call for that reason
    // while it admits the other calls. The pass reads each refused statement one after another when the others end.
    const refused: Item[] = [];
    await Promise.all(escalation.slice(0, MAX_ESCALATIONS).map(async (item) => {
      try {
        await read(item);
      } catch (error) {
        if (!(error instanceof ProviderError && error.budgetRefused)) throw error;
        refused.push(item);
      }
    }));
    for (const item of refused) {
      if (now() >= deadline) break;
      await read(item);
    }
    escalationMs = now() - escalationStartedAt;
  }

  // 4. The controlled patch of the text.
  const patched = patchClaims(draft.text, statements, (key) => judgments.get(key)?.verdict, dossier);
  const sources = sourcesFromDossier(dossier);
  const citations = draft.verification?.status === 'finished' ? draft.verification : citationVerification(draft, sources);
  const pass: ClaimPass = { status: 'finished', judgments: material.map((located) => judgments.get(located.key) ?? unsettled(located)), latencyMs: now() - startedAt };
  const result: FinishedVerification = { ...citations, text: patched.text, unsupported: patched.unsupported, claims: pass };
  return {
    draft: withVerification(draft, result),
    result,
    statements: statements.length,
    pass,
    found: material.filter(({ key }) => ['unsupported', 'contradicted'].includes(judgments.get(key)?.verdict ?? '')).map(({ statement }) => statement),
    screeningMs,
    escalationMs,
  };
}

/** What the record of the task states about the checks of the claims: their counts, the source of each judgment, and the time that they took. */
export function claimPassSummary(checked: CheckedDraft, options: { readonly repaired: boolean; readonly verificationLatencyMs: number }): Readonly<Record<string, unknown>> {
  const countOf = (values: readonly string[]): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  };
  const { unsupported } = checked.result;
  return {
    statements: checked.statements,
    checked: checked.pass.judgments.length,
    verdicts: countOf(checked.pass.judgments.map(({ verdict }) => verdict)),
    sources: countOf(checked.pass.judgments.map(({ source }) => source)),
    /** The statements that the pass hedged or removed. */
    patched: unsupported.filter((claim) => claim.resolved).length,
    /** The statements that no judgment settled. They stay in the report as they are. */
    unsettled: unsupported.filter((claim) => !claim.resolved).length,
    /** The hedged or removed statements of the executive summary. They change a conclusion of the report. */
    conclusionsChanged: changedConclusions(checked.result).length,
    repaired: options.repaired,
    latencyMs: checked.pass.latencyMs,
    verificationLatencyMs: options.verificationLatencyMs,
    screeningMs: checked.screeningMs,
    escalationMs: checked.escalationMs,
  };
}
