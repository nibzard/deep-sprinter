import { dispatchableFollowUps, type DossierStopReason, type ResearchPlan, type ResearchRun, type RunStopReason } from '../research/runs/index';
import type { RoundContext, RoundDecision, RunLoop, StoredTask, TaskIntent, TaskState } from '../service/index';
import { jobTaskKey } from './keys';

const DEFAULT_MAX_ATTEMPTS = 3;
const TASK_ENDED: readonly TaskState[] = ['succeeded', 'failed', 'cancelled'];
/** A branch has one round of search, and one more round for the follow-up queries of its analysis. */
const ROUNDS_PER_BRANCH = 2;

/** How one unit of work stands after the round. */
type WorkStep =
  /** A task of the work did not end, or the round admitted an attempt. */
  | { readonly state: 'open' }
  /** The last attempt succeeded. */
  | { readonly state: 'ended'; readonly task: StoredTask }
  /** The last attempt failed or was cancelled, and the work has no attempt left. */
  | { readonly state: 'gave_up'; readonly task: StoredTask };

function planIntent(run: ResearchRun, attempt: number): TaskIntent {
  return {
    runId: run.id,
    taskType: 'research.plan',
    taskKey: jobTaskKey('research.plan', run.id, run.request.topic, attempt),
    attempt,
    input: { question: run.request.topic },
  };
}

function branchIntent(run: ResearchRun, branchId: string, objective: string, queries: readonly string[], round: number, attempt: number): TaskIntent {
  const work = { branchId, objective, queries, round };
  return { runId: run.id, taskType: 'research.branch', taskKey: jobTaskKey('research.branch', run.id, work, attempt), attempt, input: work };
}

function reportIntent(type: 'research.synthesize' | 'research.verify', run: ResearchRun, version: number, attempt: number): TaskIntent {
  const work = { version };
  return { runId: run.id, taskType: type, taskKey: jobTaskKey(type, run.id, work, attempt), attempt, input: work };
}

/** A failure that says that a new attempt cannot succeed, for example a report with no evidence, ends the work at once. */
function retryable(task: StoredTask): boolean {
  return task.error?.retryable !== false;
}

/**
 * The next step of one unit of work. The round admits the first attempt when no task of the work exists, and the next
 * attempt when the last one failed, can succeed again and has attempts left. A task that did not end keeps the work open.
 */
async function stepWork(
  context: RoundContext,
  maxAttempts: number,
  type: string,
  intentOf: (attempt: number) => TaskIntent,
  belongs: (task: StoredTask) => boolean = () => true,
): Promise<WorkStep> {
  const own = context.tasks.filter((task) => task.taskType === type && belongs(task));
  const latest = own.reduce<StoredTask | undefined>(
    (last, task) => (last === undefined || task.attempt > last.attempt ? task : last),
    undefined,
  );
  if (latest === undefined) {
    await context.admit(intentOf(1));
    return { state: 'open' };
  }
  if (!TASK_ENDED.includes(latest.state)) return { state: 'open' };
  if (latest.state === 'failed' && latest.attempt < maxAttempts && retryable(latest)) {
    await context.admit(intentOf(latest.attempt + 1));
    return { state: 'open' };
  }
  return latest.state === 'succeeded' ? { state: 'ended', task: latest } : { state: 'gave_up', task: latest };
}

/**
 * The follow-up queries that the analysis of the first round of a branch proposed, in the form that the coordinator
 * dispatches. The analysis is model output that retrieved text can change, so each query passes the rules of
 * `isSafeFollowUpQuery` with the topic of the run, the objective of the branch and the questions that it serves
 * (spec.md §11). The research loop gives the same rules to its follow-up queries.
 */
function followUpQueriesOf(task: StoredTask, run: ResearchRun, plan: ResearchPlan, branch: ResearchPlan['branches'][number]): string[] {
  return dispatchableFollowUps(task.result?.followUpQueries, {
    topic: run.request.topic,
    objective: branch.objective,
    requiredQuestions: plan.requiredQuestions.filter((question) => branch.requiredQuestionIds.includes(question.id)).map((question) => question.text),
  });
}

/** The text of the failure of a task, for the reason of a run that cannot go on. */
function failureOf(task: StoredTask): string {
  const error = task.error;
  const code = typeof error?.code === 'string' ? error.code : 'unknown';
  return `${task.taskType} "${task.taskKey}" ended ${task.state} with the code "${code}"`;
}

/** `low_expected_value` is a reason of a run that a dossier does not have (spec.md §6). */
function dossierReason(stopReason: RunStopReason | undefined): DossierStopReason {
  return stopReason !== undefined && stopReason !== 'low_expected_value' ? stopReason : 'sufficient';
}

/**
 * The default loop of the coordinator of the worker process. A deployment that has its own decisions of the
 * coordinator gives its `RunLoop` to `startWorker`.
 */
export interface SequentialRunLoopOptions {
  /** The number of attempts of one unit of work before the loop gives the work up. The default is 3. */
  maxAttempts?: number;
}

/**
 * The default loop of the coordinator. It runs the stages of a run one after the other (spec.md §9): plan, the branches
 * of the plan with one round of follow-up queries, the freeze of the dossier, one draft of the report and its verification.
 *
 * The loop reads the plan and the records of the tasks. It keeps no state of its own, so a coordinator that starts again
 * after a crash goes on where the committed state stands. It applies the research deadline of the run. The limits of
 * cost and of search requests are the work of the research coordinator (spec.md §4.6).
 */
export function createSequentialRunLoop(options: SequentialRunLoopOptions = {}): RunLoop {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const step = (context: RoundContext, type: string, intentOf: (attempt: number) => TaskIntent, belongs?: (task: StoredTask) => boolean) =>
    stepWork(context, maxAttempts, type, intentOf, belongs);

  const research = async (context: RoundContext): Promise<RoundDecision> => {
    const { run, operations } = context;
    const { deadlineAt } = context.coordinator;
    // The deadline ends the research in each state of the plan, also while the plan is open.
    if (deadlineAt !== null && context.now >= Date.parse(deadlineAt)) {
      // The research must stop. A task that did not start is cancelled, and a late result stays for the diagnostics.
      for (const task of context.tasks) {
        if (task.state === 'intended' || task.state === 'queued') await context.cancel(task.taskKey);
      }
      await operations.stopResearch(run.id, { reason: 'deadline' });
      return { action: 'again' };
    }
    const { ledger } = await operations.loadRun(run.id);
    const plan = ledger?.plan;
    if (plan === undefined) {
      const planning = await step(context, 'research.plan', (attempt) => planIntent(run, attempt));
      return planning.state === 'gave_up'
        ? { action: 'fail', reason: `The run has no plan. ${failureOf(planning.task)}.` }
        : { action: 'wait', deadlineAt: context.coordinator.deadlineAt };
    }
    let open = false;
    let evidenced = false;
    const branches = plan.branches.slice(0, run.configuration.limits.maxBranches);
    for (const branch of branches) {
      const inBranch = (round: number) => (task: StoredTask) => task.input?.branchId === branch.id && task.input?.round === round;
      const first = await step(context, 'research.branch', (attempt) => branchIntent(run, branch.id, branch.objective, branch.queries, 1, attempt), inBranch(1));
      if (first.state === 'open') {
        open = true;
        continue;
      }
      if (first.state === 'gave_up') continue;
      evidenced = true;
      const followUp = followUpQueriesOf(first.task, run, plan, branch);
      if (followUp.length === 0) continue;
      const second = await step(
        context,
        'research.branch',
        (attempt) => branchIntent(run, branch.id, branch.objective, followUp, ROUNDS_PER_BRANCH, attempt),
        inBranch(ROUNDS_PER_BRANCH),
      );
      if (second.state === 'open') open = true;
    }
    if (!open) {
      await operations.stopResearch(run.id, { reason: evidenced ? 'sufficient' : 'degraded' });
      return { action: 'again' };
    }
    return { action: 'wait', deadlineAt };
  };

  const synthesize = async (context: RoundContext): Promise<RoundDecision> => {
    const { run, operations } = context;
    const { ledger, draft } = await operations.loadRun(run.id);
    if (ledger?.dossier == null) {
      await operations.freezeDossier(run.id, { stopReason: dossierReason(run.stopReason) });
      return { action: 'again' };
    }
    if (draft === null) {
      const writing = await step(context, 'research.synthesize', (attempt) => reportIntent('research.synthesize', run, 1, attempt));
      if (writing.state === 'gave_up') return { action: 'fail', reason: `The run has no draft of the report. ${failureOf(writing.task)}.` };
      return { action: 'wait', deadlineAt: null };
    }
    await step(context, 'research.verify', (attempt) => reportIntent('research.verify', run, draft.version, attempt));
    await operations.advanceRun(run.id, { to: 'verifying' });
    return { action: 'wait', deadlineAt: null };
  };

  const verify = async (context: RoundContext): Promise<RoundDecision> => {
    const { run, operations } = context;
    const { draft, report } = await operations.loadRun(run.id);
    if (draft === null) return { action: 'fail', reason: 'The run is in verification and has no draft of the report.' };
    if (report !== null && report.version >= draft.version) {
      // The status agrees with the report (spec.md §5.3, §7.3): `completed` needs a verified report of a writer.
      await operations.advanceRun(run.id, { to: report.verificationStatus === 'verified' && draft.origin === 'writer' ? 'completed' : 'partial' });
      return { action: 'finish' };
    }
    const verification = await step(context, 'research.verify', (attempt) => reportIntent('research.verify', run, draft.version, attempt));
    return verification.state === 'gave_up'
      ? { action: 'fail', reason: `The report of the run failed verification. ${failureOf(verification.task)}.` }
      : { action: 'wait', deadlineAt: null };
  };

  return {
    async round(context) {
      const { run, operations } = context;
      switch (run.status) {
        case 'queued': {
          const started = await operations.advanceRun(run.id, { to: 'researching' });
          // A run that kept a request to finalize goes on to synthesis. The next round freezes the dossier.
          if (started.status !== 'researching') return { action: 'again' };
          await step(context, 'research.plan', (attempt) => planIntent(started, attempt));
          const deadlineAt = new Date(context.now + started.configuration.limits.researchDeadlineMs).toISOString();
          return { action: 'wait', deadlineAt };
        }
        case 'researching':
          return research(context);
        case 'synthesizing':
          return synthesize(context);
        case 'verifying':
          return verify(context);
        default:
          return { action: 'finish' };
      }
    },
  };
}
