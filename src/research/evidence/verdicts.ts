import { CONTRACT_LIMITS } from '../../service/validation/limits';
import type {
  AnswerVerdict,
  ClaimJudgment,
  DuplicateVerdict,
  EvidenceError,
  EvidenceErrorCode,
  EvidenceLedger,
  EvidenceRejection,
  JudgmentDecision,
  RecordVerdictsResult,
  RelationVerdict,
  Verdict,
  VerdictBatch,
  VerdictInput,
} from './types';
import { NOTHING, appended, frozenCopy } from './internal';
import { normalizeClaimText } from './text';
import { RELATIONS, frozenLedger, judgmentIssue, textIssue, type Issue } from './ledger';

const DUPLICATE_LABELS: ReadonlySet<string> = new Set(['duplicate', 'distinct']);
const ANSWER_LABELS: ReadonlySet<string> = new Set(['yes', 'no']);
const ESCALATIONS: ReadonlySet<string> = new Set(['none', 'research_model', 'more_retrieval', 'both']);
/** The largest number of verdicts of one batch. A verification task states a part of the verdicts of a run. */
const MAX_VERDICTS_PER_BATCH = 500;

function failure(code: EvidenceErrorCode, path: string, message: string): { success: false; error: EvidenceError } {
  return { success: false, error: Object.freeze({ code, path, message }) as EvidenceError };
}

/** The rule of one decision of a judge: its label is `yes` or `no`, its score is a finite number, and its flag is true or false. */
function decisionIssue(path: string, value: JudgmentDecision): Issue | null {
  if (value === null || typeof value !== 'object') return { path, code: 'invalid_type', message: 'The decision is not an object.' };
  if (typeof value.label !== 'string' || !ANSWER_LABELS.has(value.label)) {
    return { path: `${path}.label`, code: 'invalid_verdict', message: 'The label of the decision is not `yes` or `no`.' };
  }
  if (value.score !== undefined && (typeof value.score !== 'number' || !Number.isFinite(value.score))) {
    return { path: `${path}.score`, code: 'invalid_value', message: 'The score is not a finite number.' };
  }
  if (value.uncertain !== undefined && typeof value.uncertain !== 'boolean') {
    return { path: `${path}.uncertain`, code: 'invalid_value', message: 'The flag of an uncertain decision is not true or false.' };
  }
  return null;
}

function unknownClaim(path: string): Issue {
  return { path, code: 'unknown_claim', message: 'The verdict names no statement that a candidate claim of the ledger states.' };
}

/** The rule of the claim of a verdict, and then the rule of the ledger: a verdict names a statement of a raw candidate claim. */
function statementIssue(path: string, claim: unknown, statements: ReadonlySet<string>): Issue | null {
  const text = textIssue(path, claim, CONTRACT_LIMITS.cardSummaryChars);
  if (text) return text;
  return typeof claim === 'string' && statements.has(claim) ? null : unknownClaim(path);
}

/**
 * The rule of one verdict (spec.md §4.5).
 * - A verdict names a statement that a raw candidate claim of the ledger states, in its normalized text.
 * - A relation verdict names a stored passage, a relation, and a judgment whose label is that relation.
 * - A duplicate verdict names two different statements, and its label is `duplicate` or `distinct`.
 * - An answer verdict names a required question of the plan. The relevance and the correctness are two decisions with
 *   the labels `yes` and `no`. The escalation is one of the four values.
 */
function verdictIssue(ledger: EvidenceLedger, statements: ReadonlySet<string>, verdict: VerdictInput, path: string): Issue | null {
  if (verdict === null || typeof verdict !== 'object') return { path, code: 'invalid_type', message: 'The verdict is not an object.' };
  const judgment = (verdict as { judgment: ClaimJudgment }).judgment;
  const issue = judgmentIssue(`${path}.judgment`, judgment);
  if (issue) return issue;
  const invalid = (member: string, message: string): Issue => ({ path: `${path}.${member}`, code: 'invalid_verdict', message });
  if (verdict.kind === 'relation') {
    const claim = statementIssue(`${path}.claim`, verdict.claim, statements);
    if (claim) return claim;
    const passage = textIssue(`${path}.passageId`, verdict.passageId, CONTRACT_LIMITS.idChars);
    if (passage) return passage;
    if (!ledger.passages.some((stored) => stored.id === verdict.passageId)) {
      return { path: `${path}.passageId`, code: 'unknown_passage', message: 'The verdict names no stored passage.' };
    }
    if (!RELATIONS.has(verdict.relation)) return invalid('relation', 'The relation of the verdict is not `supports`, `contradicts` or `insufficient`.');
    if (judgment.label !== undefined && judgment.label !== verdict.relation) {
      return { path: `${path}.judgment.label`, code: 'invalid_verdict', message: 'The label of the judgment is not the relation of the verdict.' };
    }
    return null;
  }
  if (verdict.kind === 'duplicate') {
    if (!Array.isArray(verdict.claims) || verdict.claims.length !== 2) return invalid('claims', 'A duplicate verdict names two statements.');
    for (const [index, claim] of verdict.claims.entries()) {
      const statement = statementIssue(`${path}.claims[${index}]`, claim, statements);
      if (statement) return statement;
    }
    if (verdict.claims[0] === verdict.claims[1]) return invalid('claims', 'The two statements of a duplicate verdict are the same statement.');
    if (verdict.label !== 'duplicate' && verdict.label !== 'distinct') return invalid('label', 'The label of a duplicate verdict is not `duplicate` or `distinct`.');
    return null;
  }
  if (verdict.kind === 'answer') {
    const claim = statementIssue(`${path}.claim`, verdict.claim, statements);
    if (claim) return claim;
    const question = textIssue(`${path}.questionId`, verdict.questionId, CONTRACT_LIMITS.idChars);
    if (question) return question;
    if (!ledger.plan?.requiredQuestions.some((required) => required.id === verdict.questionId)) {
      return invalid('questionId', 'The verdict names no required question of the plan.');
    }
    const relevance = decisionIssue(`${path}.relevance`, verdict.relevance);
    if (relevance) return relevance;
    const correctness = decisionIssue(`${path}.correctness`, verdict.correctness);
    if (correctness) return correctness;
    if (!ESCALATIONS.has(verdict.escalation)) {
      return invalid('escalation', 'The escalation is not `none`, `research_model`, `more_retrieval` or `both`.');
    }
    return null;
  }
  return { path: `${path}.kind`, code: 'invalid_verdict', message: 'The kind of the verdict is not `relation`, `duplicate` or `answer`.' };
}

function verdictBatchIssue(ledger: EvidenceLedger, batch: VerdictBatch): EvidenceError | null {
  const fail = (path: string, message: string): EvidenceError => Object.freeze({ code: 'invalid_batch', path, message }) as EvidenceError;
  if (batch === null || typeof batch !== 'object') return fail('', 'The batch is not an object.');
  const id = textIssue('id', batch.id, CONTRACT_LIMITS.idChars);
  if (id) return fail(id.path, `The batch identifier is not valid. ${id.message}`);
  if (batch.runId !== ledger.runId) {
    return fail('runId', `The batch belongs to the run "${String(batch.runId)}", but this ledger is the ledger of the run "${ledger.runId}".`);
  }
  if (!Array.isArray(batch.verdicts)) return fail('verdicts', 'The value is not an array.');
  if (batch.verdicts.length > MAX_VERDICTS_PER_BATCH) return fail('verdicts', `The batch has more than ${MAX_VERDICTS_PER_BATCH} verdicts.`);
  return null;
}

/**
 * Stores the verdicts that judges made (spec.md §4.5): the relation of a passage to a claim, the comparison of two
 * statements, and the screening of a pivotal claim. The ledger appends each verdict with its identifier `verdict-<n>`.
 * It never changes a verdict.
 *
 * A verdict does not change a canonical claim here: the next consolidation reads the verdicts. The function is pure.
 *
 * The operation is idempotent:
 * - A batch identifier that the ledger already applied changes nothing (`duplicate`). The first delivery wins.
 * - A verdict that the ledger refuses is a rejection with its location. The other verdicts of the batch are stored.
 * - A ledger with a frozen dossier, or a batch with an invalid identity, gives an error and stores nothing.
 */
export function recordVerdicts(ledger: EvidenceLedger, batch: VerdictBatch): RecordVerdictsResult {
  if (ledger.dossier) return frozenLedger(ledger);
  const problem = verdictBatchIssue(ledger, batch);
  if (problem) return { success: false, error: problem };
  const stored = ledger.verdicts.filter((verdict) => verdict.batchId === batch.id);
  if (stored.length > 0) return { success: true, ledger, outcome: 'duplicate', accepted: stored.length, rejected: NOTHING };
  const statements = new Set(ledger.candidates.map((candidate) => normalizeClaimText(candidate.text)));
  const accepted: Verdict[] = [];
  const rejected: EvidenceRejection[] = [];
  for (const [index, verdict] of batch.verdicts.entries()) {
    const issue = verdictIssue(ledger, statements, verdict, `verdicts[${index}]`);
    if (issue) rejected.push(Object.freeze(issue));
    else accepted.push(frozenCopy({ ...verdict, id: `verdict-${ledger.verdicts.length + accepted.length + 1}`, batchId: batch.id }));
  }
  if (accepted.length === 0) return { success: true, ledger, outcome: 'applied', accepted: 0, rejected: Object.freeze(rejected) };
  return {
    success: true,
    ledger: Object.freeze({ ...ledger, pending: true, verdicts: appended(ledger.verdicts, accepted) }),
    outcome: 'applied',
    accepted: accepted.length,
    rejected: rejected.length === 0 ? NOTHING : Object.freeze(rejected),
  };
}
