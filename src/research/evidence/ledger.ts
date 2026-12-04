import { CONTRACT_LIMITS } from '../../service/validation/limits';
import { resolveCardRanking } from './cards';
import type { Id, ResearchPlan } from '../runs/index';
import type {
  AcceptedCounts,
  AppendBatchResult,
  ClaimJudgment,
  ClaimKind,
  EvidenceBatch,
  EvidenceError,
  EvidenceErrorCode,
  EvidenceLedger,
  EvidencePassage,
  EvidenceRejection,
  EvidenceRejectionCode,
  LedgerResult,
  NewEvidenceLedger,
  PassageInput,
  RecordedCandidate,
  SetPlanResult,
  SourceSnapshot,
} from './types';
import { NOTHING, appended, frozenCopy, sameContent } from './internal';
import { collapseWhitespace, excerptOccursIn, hasUnstorableText, normalizeClaimText, withinLimit } from './text';
import { isCount, isIsoDateTime, sourceUrlProblem, textProblem } from './validate';

/** The largest number of Unicode code points in the text of one passage. */
export const PASSAGE_TEXT_CHARS = 1_000;
const QUALIFIER_CHARS = CONTRACT_LIMITS.labelChars;
const CLAIM_TEXT_CHARS = CONTRACT_LIMITS.cardSummaryChars;
const JUDGMENT_TEXT_CHARS = 500;
/** The message of the rule of the store: the ledger keeps no text with U+0000 or a lone surrogate (`hasUnstorableText`). */
const UNSTORABLE_TEXT = 'The text has U+0000 or a lone surrogate. A store cannot keep it as it is.';

const SOURCE_PROVIDERS: ReadonlySet<string> = new Set(['parallel', 'exa', 'steel', 'direct', 'fixture', 'local_corpus']);
const SOURCE_CAPTURE_TYPES: ReadonlySet<string> = new Set(['search_excerpt', 'full_content']);
/** The relations of a passage to a claim. The set is `Relation`. */
export const RELATIONS: ReadonlySet<string> = new Set(['supports', 'contradicts', 'insufficient']);
const SOURCE_TIERS: ReadonlySet<string> = new Set(['primary', 'secondary', 'blog', 'forum', 'unreliable']);
/**
 * The purposes of a query of a branch (spec.md §4.4). This domain imports the run domain for types only, so the ledger
 * has the copy of `QUERY_PURPOSES` of the run domain. A test of the boundary keeps the two lists equal.
 */
export const QUERY_PURPOSES: ReadonlySet<string> = new Set(['broad', 'semantic', 'niche', 'independent']);

/** The kinds of a claim, from the kind that states the most to the kind that states the least. A merged claim keeps the kind that states the least. */
export const CLAIM_KINDS: readonly ClaimKind[] = ['fact', 'estimate', 'inference', 'hypothesis'];
export const CLAIM_KIND_RANK: Readonly<Record<ClaimKind, number>> = { fact: 0, estimate: 1, inference: 2, hypothesis: 3 };

const NOTHING_COUNTS: AcceptedCounts = Object.freeze({ sources: 0, passages: 0, candidates: 0 });
const NO_VERSIONS: Readonly<Record<string, number>> = Object.freeze({});

export interface Issue {
  path: string;
  code: EvidenceRejectionCode;
  message: string;
}

/** The rule of the contract for one text, and then the rule of the store: a text with U+0000 or a lone surrogate has the code `invalid_value`. */
export function textIssue(path: string, value: unknown, maxChars: number): Issue | null {
  if (typeof value !== 'string') return { path, code: 'invalid_type', message: 'The value is not text.' };
  if (!withinLimit(value, maxChars)) return { path, code: 'too_big', message: `The text has more than ${maxChars} characters.` };
  if (hasUnstorableText(value)) return { path, code: 'invalid_value', message: UNSTORABLE_TEXT };
  return textProblem(value, maxChars) ? { path, code: 'blank_text', message: 'The text has no visible character.' } : null;
}

function urlIssue(path: string, value: unknown): Issue | null {
  const problem = sourceUrlProblem(value, CONTRACT_LIMITS.urlChars);
  // The contract refuses U+0000 in a link, and it accepts a lone surrogate.
  if (!problem) return typeof value === 'string' && hasUnstorableText(value) ? { path, code: 'invalid_value', message: UNSTORABLE_TEXT } : null;
  const messages = {
    invalid_type: 'The link is not text.',
    too_big: `The link has more than ${CONTRACT_LIMITS.urlChars} characters.`,
    invalid_url: 'The link is not an absolute http or https URL without whitespace, control or invisible characters.',
    unsafe_uri_scheme: 'The scheme of the link is not http or https.',
    url_with_credentials: 'The link has a user name or a password.',
    blank_text: 'The link has no visible character.',
  };
  return { path, code: problem, message: messages[problem] };
}

function idListIssue(path: string, value: unknown): Issue | null {
  if (!Array.isArray(value)) return { path, code: 'invalid_type', message: 'The value is not an array.' };
  for (const [index, id] of value.entries()) {
    const issue = textIssue(`${path}[${index}]`, id, CONTRACT_LIMITS.idChars);
    if (issue) return issue;
  }
  return null;
}

function stringListIssue(path: string, value: unknown, maxChars: number): Issue | null {
  if (!Array.isArray(value)) return { path, code: 'invalid_type', message: 'The value is not an array.' };
  for (const [index, item] of value.entries()) {
    const issue = textIssue(`${path}[${index}]`, item, maxChars);
    if (issue) return issue;
  }
  return null;
}

/** The rule of the purposes of the queries of a branch: each is one of the four purposes of a query. */
function purposeListIssue(path: string, value: unknown): Issue | null {
  if (!Array.isArray(value)) return { path, code: 'invalid_type', message: 'The purposes are not an array.' };
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !QUERY_PURPOSES.has(item)) {
      return { path: `${path}[${index}]`, code: 'invalid_value', message: 'The purpose of a query is not one of the four purposes of a query.' };
    }
  }
  return null;
}

/** The places that a judgment can come from. The set is `JudgmentSource`. */
const JUDGMENT_SOURCES: ReadonlySet<string> = new Set(['decision_provider', 'deterministic_filter', 'research_model', 'skipped']);

/** The rule of a judgment of a link, and of the decisions of the screening of an answer. */
export function judgmentIssue(path: string, value: ClaimJudgment): Issue | null {
  if (value === null || typeof value !== 'object') return { path, code: 'invalid_type', message: 'The judgment is not an object.' };
  const provider = textIssue(`${path}.providerId`, value.providerId, JUDGMENT_TEXT_CHARS);
  if (provider) return provider;
  for (const field of ['modelId', 'calibrationVersion', 'reason'] as const) {
    if (value[field] === undefined) continue;
    const issue = textIssue(`${path}.${field}`, value[field], JUDGMENT_TEXT_CHARS);
    if (issue) return issue;
  }
  if (value.score !== undefined && (typeof value.score !== 'number' || !Number.isFinite(value.score))) {
    return { path: `${path}.score`, code: 'invalid_value', message: 'The score is not a finite number.' };
  }
  const invalid = (member: string, message: string): Issue => ({ path: `${path}.${member}`, code: 'invalid_value', message });
  if (value.label !== undefined && !RELATIONS.has(value.label)) return invalid('label', 'The label of the judgment is not `supports`, `contradicts` or `insufficient`.');
  if (value.probabilities !== undefined) {
    if (value.probabilities === null || typeof value.probabilities !== 'object') {
      return { path: `${path}.probabilities`, code: 'invalid_type', message: 'The probabilities are not an object.' };
    }
    for (const relation of RELATIONS) {
      const probability: unknown = (value.probabilities as Record<string, unknown>)[relation];
      if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 1) {
        return invalid(`probabilities.${relation}`, 'The probability of a relation is not a number from 0 to 1.');
      }
    }
  }
  if (value.uncertain !== undefined && typeof value.uncertain !== 'boolean') return invalid('uncertain', 'The flag of an uncertain judgment is not true or false.');
  if (value.source !== undefined && !JUDGMENT_SOURCES.has(value.source)) return invalid('source', 'The source of the judgment is not a known source.');
  return null;
}

function error(code: EvidenceErrorCode, path: string, message: string): EvidenceError {
  return Object.freeze({ code, path, message }) as EvidenceError;
}

export function frozenLedger(ledger: EvidenceLedger): { success: false; error: EvidenceError } {
  return {
    success: false,
    error: error(
      'dossier_frozen',
      '',
      `The dossier of run "${ledger.runId}" is frozen. The ledger accepts no batch, no plan and no verdict after the freeze.`,
    ),
  };
}

/** Creates the empty ledger of a run. The ledger reads no clock and makes no input or output: it is plain data. */
export function createEvidenceLedger(input: NewEvidenceLedger): LedgerResult {
  const run = textIssue('runId', input?.runId, CONTRACT_LIMITS.idChars);
  if (run) return { success: false, error: error('invalid_ledger', run.path, run.message) };
  const question = textIssue('question', input?.question, CONTRACT_LIMITS.topicChars);
  if (question) return { success: false, error: error('invalid_ledger', question.path, question.message) };
  if (!isIsoDateTime(input?.referenceTime)) {
    return {
      success: false,
      error: error('invalid_ledger', 'referenceTime', 'The reference time is not an ISO 8601 date-time with a time zone.'),
    };
  }
  const ranking = resolveCardRanking(input.ranking);
  if (!ranking) {
    return {
      success: false,
      error: error('invalid_ledger', 'ranking', 'A rank option is not valid. Each weight is a finite number of 0 or more, their sum is above 0, and the card limit is a whole number from 1 to the contract bound.'),
    };
  }
  const ledger: EvidenceLedger = Object.freeze({
    runId: input.runId,
    question: input.question,
    referenceTime: input.referenceTime,
    ranking,
    batchIds: NOTHING,
    pending: false,
    sources: NOTHING,
    passages: NOTHING,
    candidates: NOTHING,
    verdicts: NOTHING,
    claims: NOTHING,
    links: NOTHING,
    contradictionGroups: NOTHING,
    coverage: NOTHING,
    unresolved: NOTHING,
    cards: NOTHING,
    rankings: NOTHING,
    cardVersions: NO_VERSIONS,
  });
  if (input.plan === undefined) return { success: true, ledger };
  return setPlan(ledger, input.plan);
}

function planIssue(plan: unknown): Issue | null {
  if (plan === null || typeof plan !== 'object') return { path: '', code: 'invalid_type', message: 'The plan is not an object.' };
  const record = plan as Record<string, unknown>;
  const question = textIssue('question', record.question, CONTRACT_LIMITS.topicChars);
  if (question) return question;
  if (record.assumptions !== undefined) {
    if (!Array.isArray(record.assumptions)) return { path: 'assumptions', code: 'invalid_type', message: 'The assumptions are not an array.' };
    const assumptionIds = new Set<string>();
    for (const [index, item] of record.assumptions.entries()) {
      const path = `assumptions[${index}]`;
      if (item === null || typeof item !== 'object') return { path, code: 'invalid_type', message: 'The assumption is not an object.' };
      const assumption = item as Record<string, unknown>;
      const id = textIssue(`${path}.id`, assumption.id, CONTRACT_LIMITS.idChars);
      if (id) return id;
      if (assumptionIds.has(assumption.id as string)) {
        return { path: `${path}.id`, code: 'invalid_value', message: 'Two assumptions have the same identifier.' };
      }
      assumptionIds.add(assumption.id as string);
      const text = textIssue(`${path}.text`, assumption.text, CONTRACT_LIMITS.topicChars);
      if (text) return text;
    }
  }
  if (!Array.isArray(record.requiredQuestions)) {
    return { path: 'requiredQuestions', code: 'invalid_type', message: 'The required questions are not an array.' };
  }
  const questionIds = new Set<string>();
  for (const [index, item] of record.requiredQuestions.entries()) {
    const path = `requiredQuestions[${index}]`;
    if (item === null || typeof item !== 'object') return { path, code: 'invalid_type', message: 'The required question is not an object.' };
    const required = item as Record<string, unknown>;
    const id = textIssue(`${path}.id`, required.id, CONTRACT_LIMITS.idChars);
    if (id) return id;
    if (questionIds.has(required.id as string)) {
      return { path: `${path}.id`, code: 'invalid_value', message: 'Two required questions have the same identifier.' };
    }
    questionIds.add(required.id as string);
    const text = textIssue(`${path}.text`, required.text, CONTRACT_LIMITS.topicChars);
    if (text) return text;
    if (typeof required.importance !== 'number' || !Number.isFinite(required.importance) || required.importance < 0) {
      return { path: `${path}.importance`, code: 'invalid_value', message: 'The importance is a finite number of 0 or more.' };
    }
  }
  if (!Array.isArray(record.branches)) return { path: 'branches', code: 'invalid_type', message: 'The branches are not an array.' };
  const branchIds = new Set<string>();
  for (const [index, item] of record.branches.entries()) {
    const path = `branches[${index}]`;
    if (item === null || typeof item !== 'object') return { path, code: 'invalid_type', message: 'The branch is not an object.' };
    const branch = item as Record<string, unknown>;
    const id = textIssue(`${path}.id`, branch.id, CONTRACT_LIMITS.idChars);
    if (id) return id;
    if (branchIds.has(branch.id as string)) {
      return { path: `${path}.id`, code: 'invalid_value', message: 'Two branches have the same identifier.' };
    }
    branchIds.add(branch.id as string);
    const objective = textIssue(`${path}.objective`, branch.objective, CONTRACT_LIMITS.topicChars);
    if (objective) return objective;
    const questions = idListIssue(`${path}.requiredQuestionIds`, branch.requiredQuestionIds);
    if (questions) return questions;
    const queries = stringListIssue(`${path}.queries`, branch.queries, CONTRACT_LIMITS.topicChars);
    if (queries) return queries;
    if (branch.queryPurposes !== undefined) {
      const purposes = purposeListIssue(`${path}.queryPurposes`, branch.queryPurposes);
      if (purposes) return purposes;
      // `purposeListIssue` and `stringListIssue` passed: the two values are arrays.
      if ((branch.queryPurposes as unknown[]).length !== (branch.queries as unknown[]).length) {
        return { path: `${path}.queryPurposes`, code: 'invalid_value', message: 'The purposes and the queries of the branch have not the same count.' };
      }
    }
    if (branch.hypothesis !== undefined) {
      const hypothesis = textIssue(`${path}.hypothesis`, branch.hypothesis, CONTRACT_LIMITS.topicChars);
      if (hypothesis) return hypothesis;
    }
  }
  return null;
}

/**
 * Sets the plan of the run. The required questions of the new plan join the required questions that the ledger already
 * has (the rule `setRequiredClaims` of the upstream ledger): a question keeps its first text and its first importance,
 * and a question with a new identifier comes last. The question, the assumptions and the branches of the plan change to
 * the new values.
 *
 * The plan is one value: a text that is not valid refuses the whole plan, with the location of that text. A text with
 * U+0000 or a lone surrogate is one of them.
 */
export function setPlan(ledger: EvidenceLedger, plan: ResearchPlan): SetPlanResult {
  if (ledger.dossier) return frozenLedger(ledger);
  const issue = planIssue(plan);
  if (issue) return { success: false, error: error('invalid_plan', issue.path, issue.message) };

  const requiredQuestions = [...(ledger.plan?.requiredQuestions ?? [])];
  const known = new Set(requiredQuestions.map((question) => question.id));
  let added = false;
  for (const question of plan.requiredQuestions) {
    if (known.has(question.id)) continue;
    known.add(question.id);
    requiredQuestions.push(question);
    added = true;
  }
  // The assumptions and the purposes of the queries of the branches are data of the plan: the ledger keeps them.
  const merged: ResearchPlan = { question: plan.question, ...(plan.assumptions === undefined ? {} : { assumptions: plan.assumptions }), requiredQuestions, branches: plan.branches };
  const changed = added || !sameContent(ledger.plan, merged);
  return {
    success: true,
    changed,
    ledger: Object.freeze({
      ...ledger,
      plan: frozenCopy(merged),
      pending: ledger.pending || changed,
    }),
  };
}

function passageKey(passage: Pick<EvidencePassage, 'sourceId' | 'text'> & Partial<EvidencePassage>): string {
  return JSON.stringify([passage.sourceId, passage.pageNumber ?? null, normalizeClaimText(passage.text)]);
}

function candidateKey(candidate: Omit<RecordedCandidate, 'id' | 'batchId' | 'branchId'>): string {
  // The batch identifier and the branch are not part of the key: the same contribution that arrives with another batch
  // identifier changes nothing, and the ledger compares a candidate claim only with the candidate claims of its branch.
  return JSON.stringify([
    normalizeClaimText(candidate.text),
    candidate.kind,
    [...candidate.requiredQuestionIds].sort(),
    [...(candidate.qualifiers ?? [])].sort(),
    candidate.asOf ?? null,
    candidate.evidence.map((item) => [item.passageId, item.relation]).sort(),
  ]);
}

function snapshotIssue(runId: Id, snapshot: SourceSnapshot): Issue | null {
  if (snapshot === null || typeof snapshot !== 'object') {
    return { path: '', code: 'invalid_type', message: 'The source snapshot is not an object.' };
  }
  if (snapshot.runId !== runId) {
    return {
      path: '.runId',
      code: 'run_mismatch',
      message: `The source belongs to the run "${String(snapshot.runId)}", but this ledger is the ledger of the run "${runId}".`,
    };
  }
  const id = textIssue('.id', snapshot.id, CONTRACT_LIMITS.idChars);
  if (id) return id;
  for (const field of ['url', 'canonicalUrl'] as const) {
    const url = urlIssue(`.${field}`, snapshot[field]);
    if (url) return url;
  }
  const title = textIssue('.title', snapshot.title, CONTRACT_LIMITS.sourceTitleChars);
  if (title) return title;
  for (const field of ['retrievedAt', 'publishedAt'] as const) {
    if (snapshot[field] !== undefined && !isIsoDateTime(snapshot[field])) {
      return { path: `.${field}`, code: 'invalid_format', message: 'The value is not an ISO 8601 date-time with a time zone.' };
    }
  }
  if (!SOURCE_PROVIDERS.has(snapshot.provider)) {
    return { path: '.provider', code: 'invalid_value', message: 'The provider is not one of the known providers.' };
  }
  if (!SOURCE_CAPTURE_TYPES.has(snapshot.captureType)) {
    return { path: '.captureType', code: 'invalid_value', message: 'The capture type is not `search_excerpt` or `full_content`.' };
  }
  const contentHash = textIssue('.contentHash', snapshot.contentHash, CONTRACT_LIMITS.contentHashChars);
  if (contentHash) return contentHash;
  const contentRef = textIssue('.contentRef', snapshot.contentRef, CONTRACT_LIMITS.contentRefChars);
  if (contentRef) return contentRef;
  if (snapshot.independenceGroup !== undefined) {
    const group = textIssue('.independenceGroup', snapshot.independenceGroup, CONTRACT_LIMITS.independenceGroupChars);
    if (group) return group;
  }
  return null;
}

/** A source of a batch that the ledger accepted, with the content that the provider returned. */
interface AcceptedSource {
  snapshot: SourceSnapshot;
  content: string;
  /** The content without the whitespace at its ends, with each whitespace run changed to one space. The ledger computes it once per batch. */
  flatContent?: string;
  /** The content as Unicode code points. The ledger computes it once per batch, when a passage with offsets cites the source. */
  points?: string[];
}

/**
 * The problem of the offsets of a passage, or `null` when the passage is valid. A passage without offsets must occur
 * in the captured content of its source. A passage with offsets selects a part of that content: it has both offsets,
 * each offset is a whole number of code points, the start is less than the end, the end is not beyond the content,
 * and the part between the offsets is the quoted text.
 */
function offsetsIssue(input: PassageInput, source: AcceptedSource): Issue | null {
  const { startOffset, endOffset } = input;
  if (startOffset === undefined && endOffset === undefined) {
    source.flatContent ??= collapseWhitespace(source.content);
    return excerptOccursIn(input.text, source.flatContent)
      ? null
      : {
          path: '.text',
          code: 'excerpt_not_found',
          message: 'The quoted text does not occur in the captured content of its source. Only whitespace can differ.',
        };
  }
  const invalid = (path: string, message: string): Issue => ({ path, code: 'invalid_value', message });
  if (startOffset === undefined || endOffset === undefined) {
    return invalid(startOffset === undefined ? '.startOffset' : '.endOffset', 'A passage has both offsets or neither.');
  }
  if (!isCount(startOffset)) return invalid('.startOffset', 'The start offset is a whole number of 0 or more.');
  if (!isCount(endOffset)) return invalid('.endOffset', 'The end offset is a whole number of 0 or more.');
  if (startOffset >= endOffset) return invalid('.startOffset', 'The start offset is less than the end offset.');
  const points = (source.points ??= Array.from(source.content));
  if (endOffset > points.length) return invalid('.endOffset', 'The end offset is beyond the captured content.');
  if (collapseWhitespace(points.slice(startOffset, endOffset).join('')) !== collapseWhitespace(input.text)) {
    return { path: '.startOffset', code: 'offset_mismatch', message: 'The captured content between the offsets is not the quoted text.' };
  }
  return null;
}

function batchIssue(ledger: EvidenceLedger, batch: EvidenceBatch): EvidenceError | null {
  const fail = (path: string, message: string): EvidenceError => error('invalid_batch', path, message);
  if (batch === null || typeof batch !== 'object') return fail('', 'The batch is not an object.');
  const id = textIssue('id', batch.id, CONTRACT_LIMITS.idChars);
  if (id) return fail(id.path, `The batch identifier is not valid. ${id.message}`);
  const branch = textIssue('branchId', batch.branchId, CONTRACT_LIMITS.idChars);
  if (branch) return fail(branch.path, `The branch identifier is not valid. ${branch.message}`);
  if (batch.runId !== ledger.runId) {
    return fail('runId', `The batch belongs to the run "${String(batch.runId)}", but this ledger is the ledger of the run "${ledger.runId}".`);
  }
  for (const field of ['sources', 'passages', 'candidates'] as const) {
    if (!Array.isArray(batch[field])) return fail(field, 'The value is not an array.');
  }
  const sourceIds = new Set<Id>();
  for (const [index, capture] of batch.sources.entries()) {
    const sourceId = capture?.snapshot?.id;
    if (typeof sourceId !== 'string') continue;
    if (sourceIds.has(sourceId)) return fail(`sources[${index}].snapshot.id`, `Two sources of the batch have the identifier "${sourceId}".`);
    sourceIds.add(sourceId);
  }
  const passageKeys = new Set<string>();
  for (const [index, passage] of batch.passages.entries()) {
    if (typeof passage?.key !== 'string') continue;
    if (passageKeys.has(passage.key)) return fail(`passages[${index}].key`, `Two passages of the batch have the key "${passage.key}".`);
    passageKeys.add(passage.key);
  }
  const candidateKeys = new Set<string>();
  for (const [index, candidate] of batch.candidates.entries()) {
    if (typeof candidate?.key !== 'string') continue;
    if (candidateKeys.has(candidate.key)) return fail(`candidates[${index}].key`, `Two candidate claims of the batch have the key "${candidate.key}".`);
    candidateKeys.add(candidate.key);
  }
  return null;
}

/** The records that `include` accepts, in groups with the same normalized text. */
function indexByText<T>(records: readonly T[], text: (record: T) => string, include: (record: T) => boolean): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const record of records) {
    if (include(record)) indexIn(index, normalizeClaimText(text(record)), record);
  }
  return index;
}

function indexIn<T>(index: Map<string, T[]>, text: string, record: T): void {
  const group = index.get(text);
  if (group) group.push(record);
  else index.set(text, [record]);
}

/**
 * Appends what one branch worker contributed in one step (spec.md §4.3, §4.5). The ledger never changes a source
 * snapshot, a passage or a raw candidate claim, and it does not change a canonical claim here: only `consolidate` does.
 *
 * The operation is idempotent:
 * - A batch identifier that the ledger already applied changes nothing (`duplicate`). The first delivery wins.
 * - A source snapshot with the canonical URL and the content hash of a stored source is that source. The passages of
 *   the batch that quote it use the stored source.
 * - A passage with the same source, page and text as a stored passage is that passage.
 * - A raw candidate claim that a branch stated before is not stored again.
 *
 * A bad source, passage, evidence item or candidate claim is rejected on its own. The result lists each rejection with
 * its location and its code. The ledger accepts the other values of the batch.
 *
 * A text with U+0000 or a lone surrogate is rejected in the same way with `invalid_value`, because a store cannot keep
 * it (`hasUnstorableText`). The contract accepts both. The text can be the captured content of a source, a text of its
 * snapshot, the text of a passage or of a candidate claim, or a member of a list.
 */
export function appendBatch(ledger: EvidenceLedger, batch: EvidenceBatch): AppendBatchResult {
  if (ledger.dossier) return frozenLedger(ledger);
  const issue = batchIssue(ledger, batch);
  if (issue) return { success: false, error: issue };
  if (ledger.batchIds.includes(batch.id)) {
    return { success: true, ledger, outcome: 'duplicate', accepted: NOTHING_COUNTS, rejected: NOTHING };
  }

  const rejected: EvidenceRejection[] = [];
  const reject = (path: string, issue: Issue): void => {
    rejected.push(Object.freeze({ path: `${path}${issue.path}`, code: issue.code, message: issue.message }));
  };

  // 1. The source snapshots and their captured content. The index of each stored source is its identifier and the
  // pair of its canonical URL and its content hash (spec.md §8.1).
  const sourceByBatchId = new Map<Id, AcceptedSource>();
  const storedById = new Map(ledger.sources.map((source) => [source.id, source] as const));
  const storedByKey = new Map<string, Map<string, SourceSnapshot>>();
  for (const source of ledger.sources) {
    let byHash = storedByKey.get(source.canonicalUrl);
    if (!byHash) storedByKey.set(source.canonicalUrl, (byHash = new Map()));
    byHash.set(source.contentHash, source);
  }
  const newSources: SourceSnapshot[] = [];
  let acceptedSources = 0;
  for (const [index, capture] of batch.sources.entries()) {
    const path = `sources[${index}].snapshot`;
    const snapshot = capture?.snapshot as SourceSnapshot;
    const snapshotProblem = snapshotIssue(ledger.runId, snapshot);
    if (snapshotProblem) {
      reject(path, snapshotProblem);
      continue;
    }
    if (typeof capture.content !== 'string') {
      reject(`sources[${index}]`, { path: '.content', code: 'invalid_type', message: 'The captured content is not text.' });
      continue;
    }
    if (hasUnstorableText(capture.content)) {
      reject(`sources[${index}]`, { path: '.content', code: 'invalid_value', message: UNSTORABLE_TEXT });
      continue;
    }
    const sameId = storedById.get(snapshot.id);
    if (sameId && (sameId.canonicalUrl !== snapshot.canonicalUrl || sameId.contentHash !== snapshot.contentHash)) {
      reject(path, {
        path: '.id',
        code: 'id_conflict',
        message: 'A stored source has this identifier with another canonical URL or another content hash. A source snapshot does not change.',
      });
      continue;
    }
    const stored = sameId ?? storedByKey.get(snapshot.canonicalUrl)?.get(snapshot.contentHash);
    if (stored) {
      sourceByBatchId.set(snapshot.id, { snapshot: stored, content: capture.content });
    } else {
      const copy = frozenCopy(snapshot);
      // A capture later in this batch can use this source with another identifier.
      let byHash = storedByKey.get(copy.canonicalUrl);
      if (!byHash) storedByKey.set(copy.canonicalUrl, (byHash = new Map()));
      byHash.set(copy.contentHash, copy);
      newSources.push(copy);
      sourceByBatchId.set(snapshot.id, { snapshot: copy, content: capture.content });
    }
    acceptedSources += 1;
  }

  // 2. The passages. Each passage must occur in the captured content of the source that it quotes (spec.md §4.3).
  // A stored passage can be the same as a passage of this batch only when it quotes a source of this batch and has
  // the same normalized text. The index compares the text first: that costs less than the complete key of a passage.
  const passageByKey = new Map<string, EvidencePassage>();
  const passageRejection = new Map<string, EvidenceRejection>();
  const storedSourceIds = new Set<Id>();
  for (const { snapshot } of sourceByBatchId.values()) storedSourceIds.add(snapshot.id);
  const storedPassages = indexByText(
    ledger.passages,
    (passage) => passage.text,
    (passage) => storedSourceIds.has(passage.sourceId),
  );
  const newPassages: EvidencePassage[] = [];
  let acceptedPassages = 0;
  for (const [index, input] of batch.passages.entries()) {
    const path = `passages[${index}]`;
    const source = sourceByBatchId.get(input?.sourceId as Id);
    if (!source) {
      const rejection = Object.freeze({
        path,
        code: 'unknown_source' as const,
        message: `The passage quotes the source "${String(input?.sourceId)}", which is not in this batch or which the ledger rejected.`,
      });
      rejected.push(rejection);
      passageRejection.set(input?.key as string, rejection);
      continue;
    }
    const problem =
      textIssue('.text', input.text, PASSAGE_TEXT_CHARS) ??
      (input.pageNumber !== undefined && !isCount(input.pageNumber)
        ? { path: '.pageNumber', code: 'invalid_value' as const, message: 'The page number is a whole number of 0 or more.' }
        : null) ??
      offsetsIssue(input, source);
    if (problem) {
      const rejection = Object.freeze({ path: `${path}${problem.path}`, code: problem.code, message: problem.message });
      rejected.push(rejection);
      passageRejection.set(input.key, rejection);
      continue;
    }
    const key = passageKey({ sourceId: source.snapshot.id, text: input.text, pageNumber: input.pageNumber });
    const text = normalizeClaimText(input.text);
    let passage = (storedPassages.get(text) ?? []).find((item) => passageKey(item) === key);
    if (!passage) {
      passage = frozenCopy({
        id: `passage-${ledger.passages.length + newPassages.length + 1}`,
        sourceId: source.snapshot.id,
        // The ledger stores the quoted text without the whitespace at its ends, as the upstream ledger does.
        text: input.text.trim(),
        ...(input.pageNumber !== undefined && { pageNumber: input.pageNumber }),
        ...(input.startOffset !== undefined && { startOffset: input.startOffset, endOffset: input.endOffset }),
      });
      indexIn(storedPassages, text, passage);
      newPassages.push(passage);
    }
    passageByKey.set(input.key, passage);
    acceptedPassages += 1;
  }

  // 3. The raw candidate claims with their evidence.
  const accepted: Omit<RecordedCandidate, 'id'>[] = [];
  for (const [index, input] of batch.candidates.entries()) {
    const path = `candidates[${index}]`;
    const text = typeof input?.text === 'string' ? input.text.trim() : input?.text;
    const problem =
      textIssue('.text', text, CLAIM_TEXT_CHARS) ??
      (CLAIM_KINDS.includes(input?.kind) ? null : { path: '.kind', code: 'invalid_value' as const, message: 'The kind is not `fact`, `estimate`, `inference` or `hypothesis`.' }) ??
      idListIssue('.requiredQuestionIds', input?.requiredQuestionIds) ??
      (input?.qualifiers === undefined ? null : stringListIssue('.qualifiers', input.qualifiers, QUALIFIER_CHARS)) ??
      (input?.asOf === undefined ? null : textIssue('.asOf', input.asOf, CONTRACT_LIMITS.asOfChars));
    if (problem) {
      reject(path, problem);
      continue;
    }
    if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
      reject(path, { path: '.evidence', code: 'evidence_required', message: 'A candidate claim needs at least one evidence passage.' });
      continue;
    }
    const evidence: RecordedCandidate['evidence'] = [];
    for (const [position, item] of input.evidence.entries()) {
      const itemPath = `${path}.evidence[${position}]`;
      const passage = passageByKey.get(item?.passageKey as string);
      if (!passage) {
        const cause = passageRejection.get(item?.passageKey as string);
        reject(itemPath, {
          path: '',
          code: cause?.code ?? 'unknown_passage',
          message: cause
            ? `The passage of this evidence item was rejected: ${cause.message}`
            : 'The passage of this evidence item is not in this batch, or the ledger rejected it.',
        });
        continue;
      }
      const itemProblem =
        (RELATIONS.has(item.relation) ? null : { path: '.relation', code: 'invalid_value' as const, message: 'The relation is not `supports`, `contradicts` or `insufficient`.' }) ??
        (item.sourceTier === undefined || SOURCE_TIERS.has(item.sourceTier)
          ? null
          : { path: '.sourceTier', code: 'invalid_value' as const, message: 'The source tier is not a known tier.' }) ??
        (item.judgment === undefined ? null : judgmentIssue('.judgment', item.judgment));
      if (itemProblem) {
        reject(itemPath, itemProblem);
        continue;
      }
      if (evidence.some((link) => link.passageId === passage.id && link.relation === item.relation)) continue;
      evidence.push({
        passageId: passage.id,
        relation: item.relation,
        ...(item.sourceTier !== undefined && { sourceTier: item.sourceTier }),
        ...(item.judgment !== undefined && { judgment: item.judgment }),
      });
    }
    if (evidence.length === 0) {
      reject(path, { path: '', code: 'evidence_required', message: 'The candidate claim has no accepted evidence passage.' });
      continue;
    }
    accepted.push({
      batchId: batch.id,
      branchId: batch.branchId,
      text: text as string,
      kind: input.kind,
      requiredQuestionIds: [...input.requiredQuestionIds],
      ...(input.qualifiers !== undefined && { qualifiers: [...input.qualifiers] }),
      ...(input.asOf !== undefined && { asOf: input.asOf }),
      evidence,
    });
  }
  // A stored candidate claim can be the same as a candidate of this batch only when the same branch stated it with
  // the same normalized text.
  const storedCandidates = indexByText(
    ledger.candidates,
    (candidate) => candidate.text,
    (candidate) => candidate.branchId === batch.branchId,
  );
  const newCandidates: RecordedCandidate[] = [];
  for (const candidate of accepted) {
    const text = normalizeClaimText(candidate.text);
    const key = candidateKey(candidate);
    if ((storedCandidates.get(text) ?? []).some((stored) => candidateKey(stored) === key)) continue;
    const record = frozenCopy({ ...candidate, id: `candidate-${ledger.candidates.length + newCandidates.length + 1}` });
    indexIn(storedCandidates, text, record);
    newCandidates.push(record);
  }

  return {
    success: true,
    outcome: 'applied',
    ledger: Object.freeze({
      ...ledger,
      batchIds: [...ledger.batchIds, batch.id],
      pending: ledger.pending || newCandidates.length > 0,
      sources: appended(ledger.sources, newSources),
      passages: appended(ledger.passages, newPassages),
      candidates: appended(ledger.candidates, newCandidates),
    }),
    accepted: Object.freeze({ sources: acceptedSources, passages: acceptedPassages, candidates: accepted.length }),
    rejected: rejected.length === 0 ? NOTHING : Object.freeze(rejected),
  };
}
