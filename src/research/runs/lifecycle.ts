import {
  isRunStopReason,
  isTerminalStatus,
  type ResearchRun,
  type RunLifecycleStatus,
  type RunStopReason,
} from './types';

/**
 * The statuses that a run can change to, by the status that it has (spec.md §4.1).
 * - A client can cancel a run in each status that is not terminal.
 * - Research that finds no meaningful evidence fails without a report. `partial` needs a report, so it follows
 *   synthesis or verification only.
 */
const NEXT_STATUSES: Readonly<Record<RunLifecycleStatus, readonly RunLifecycleStatus[]>> = {
  queued: ['researching', 'cancelled'],
  researching: ['synthesizing', 'cancelled', 'failed'],
  synthesizing: ['verifying', 'cancelled', 'partial', 'failed'],
  verifying: ['completed', 'cancelled', 'partial', 'failed'],
  completed: [],
  partial: [],
  failed: [],
  cancelled: [],
};

/** The statuses in which the coordinator can still admit research work. */
const RESEARCH_ADMITTING: readonly RunLifecycleStatus[] = ['queued', 'researching'];

export type RunRuleErrorCode =
  | 'illegal_transition'
  | 'terminal_immutable'
  | 'stop_reason_required'
  | 'stop_reason_set'
  | 'invalid_stop_reason';

export interface RunRuleError {
  /** Stable reason code. */
  code: RunRuleErrorCode;
  message: string;
}

export type RunTransitionResult = { success: true; run: ResearchRun } | { success: false; error: RunRuleError };

/** `true` when a run can have the status `to`. A change to the status that the run already has changes nothing. */
export function canTransition(from: RunLifecycleStatus, to: RunLifecycleStatus): boolean {
  return from === to || NEXT_STATUSES[from].includes(to);
}

function failure(code: RunRuleErrorCode, message: string): RunTransitionResult {
  return { success: false, error: { code, message } };
}

function settle(run: ResearchRun): ResearchRun {
  return isTerminalStatus(run.status) ? Object.freeze(run) : run;
}

/** Changes the status of a run. The result has the run, or the rule that stops the change. */
export function transition(run: ResearchRun, to: RunLifecycleStatus): RunTransitionResult {
  if (run.status === to) return { success: true, run };
  if (isTerminalStatus(run.status)) {
    return failure('terminal_immutable', `Run ${run.id} is ${run.status} and does not change again.`);
  }
  if (!NEXT_STATUSES[run.status].includes(to)) {
    return failure('illegal_transition', `A run cannot change from ${run.status} to ${to}.`);
  }
  if (to === 'synthesizing' && run.stopReason === undefined) {
    return failure('stop_reason_required', 'Research must stop with a stop reason before synthesis starts.');
  }
  return { success: true, run: settle({ ...run, status: to }) };
}

/** Stops the research of a run with a stop reason and starts synthesis. */
export function stopResearch(run: ResearchRun, reason: RunStopReason): RunTransitionResult {
  if (!isRunStopReason(reason)) {
    return failure('invalid_stop_reason', `"${String(reason)}" is not a stop reason.`);
  }
  if (run.status === 'researching') {
    return { success: true, run: settle({ ...run, status: 'synthesizing', stopReason: reason }) };
  }
  // The stop reason is written once. A signal that arrives again cannot change why research stopped.
  if (run.status === 'synthesizing') {
    return run.stopReason === reason
      ? { success: true, run }
      : failure('stop_reason_set', `Research of run ${run.id} stopped because of ${run.stopReason}.`);
  }
  return transition(run, 'synthesizing');
}

/** The limits that can fail a run after its research stopped: its spend limit and its time limit. */
export type ReportLimit = Extract<RunStopReason, 'budget' | 'deadline'>;

/**
 * Changes the status of a run to `to` because its limit `limit` stopped its report (spec.md §7.3, row "Selected writer
 * fails before completion"; §8.3: "Use stable stop reasons for ... deadline, budget and user actions").
 *
 * A limit fails the run: `to` is `failed`, and each other status is an illegal transition. A run in synthesis or in
 * verification gets the stop reason of the limit in the place of the reason of its research stop: the limit is then the
 * cause that the run has no report, and the snapshot of the run has no other member for it. Each other run fails as
 * `transition` decides, and it keeps its stop reason.
 */
export function failByLimit(run: ResearchRun, to: RunLifecycleStatus, limit: ReportLimit): RunTransitionResult {
  if (limit !== 'budget' && limit !== 'deadline') {
    return failure('invalid_stop_reason', `"${String(limit)}" is not a limit that can stop the report of a run.`);
  }
  if (to !== 'failed') {
    return failure('illegal_transition', `A limit that stopped the report of run ${run.id} fails the run. It does not change it to ${to}.`);
  }
  if (run.status !== 'synthesizing' && run.status !== 'verifying') return transition(run, 'failed');
  return { success: true, run: settle({ ...run, status: 'failed', stopReason: limit }) };
}

/** Stops the whole run, including synthesis (spec.md §4.1). A terminal run does not change. */
export function cancelRun(run: ResearchRun): ResearchRun {
  const result = transition(run, 'cancelled');
  return result.success ? result.run : run;
}

/**
 * Records that a client asked to stop new research and to proceed with the committed evidence (spec.md §4.1).
 * Research already stopped in `synthesizing` and in `verifying`. A terminal run does not change.
 */
export function requestFinalize(run: ResearchRun): ResearchRun {
  if (run.finalizeRequested || !RESEARCH_ADMITTING.includes(run.status)) return run;
  return { ...run, finalizeRequested: true };
}
