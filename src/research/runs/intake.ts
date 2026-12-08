import { RESEARCH_MODE_PRESETS } from './presets';
import { queryPurposesOf } from './queries';
import type { ResearchPlan, ResearchRun } from './types';

type PlanBranch = ResearchPlan['branches'][number];

/** The kinds of research request (spec.md §4.2). */
export const INTENTS = ['lookup', 'extraction', 'comparison', 'synthesis'] as const;
/** How much work a question needs. */
export const COMPLEXITIES = ['simple', 'moderate', 'complex'] as const;
/** How the retrieval of a question starts (spec.md §4.4). */
export const RETRIEVAL_ROUTES = ['search_fast', 'search_deep', 'extract'] as const;

/** The class of a question: its intent, its complexity and its route. `source` names the part that classified it. */
export interface IntakeClassification {
  readonly source: 'decision_provider' | 'deterministic_filter' | 'research_model' | 'skipped';
  readonly intent: typeof INTENTS[number];
  readonly complexity: typeof COMPLEXITIES[number];
  readonly route: typeof RETRIEVAL_ROUTES[number];
}

/** The class of a question as the run configuration seals it, with the breadth that it gives to the run. */
export interface RunIntake extends IntakeClassification {
  /** The number of branches that the research of the run opens at the start (spec.md §2.4). */
  readonly initialBranches: number;
  /** The largest number of follow-up tasks of the run. */
  readonly followUpTasks: number;
}

/**
 * The breadth of a run from the class of its question (spec.md §2.4, §4.2). A simple question uses fewer branches,
 * and it does not pay the overhead of a deep research.
 *
 * `breadth` is 0 for a simple lookup and 7 for a complex synthesis: the complexity counts twice, and the intent once.
 * The target of the branches moves with it, from `min` to `max` of the mode. The limits of the run cap the target, and
 * they keep one branch and one search request for the speculative search. The budget of the follow-ups grows with the
 * target and with the breadth.
 */
export function intakeOf(run: ResearchRun, classification: IntakeClassification): RunIntake {
  const { limits } = run.configuration;
  const { min, max } = RESEARCH_MODE_PRESETS[run.request.mode].initialBranches;
  const breadth = COMPLEXITIES.indexOf(classification.complexity) * 2 + INTENTS.indexOf(classification.intent);
  const target = min + Math.round((max - min) * breadth / 7);
  const initialBranches = Math.max(0, Math.min(target, limits.maxBranches - 1, limits.maxSearchRequests - 1));
  const followUpTasks = Math.min(
    Math.ceil(target * (breadth + 2) / 9),
    limits.maxSearchRequests - 1,
    initialBranches * (limits.maxSearchRoundsPerBranch - 1),
  );
  return Object.freeze({ ...classification, initialBranches, followUpTasks });
}

/**
 * The branches of the plan that open the research, with the target of the intake. A run without an intake opens each
 * branch of its plan.
 *
 * - More branches than the target: the branches that serve the most important questions stay. The order of the plan stays.
 * - Fewer branches in the mode `deep`: the queries of a branch with several queries become one branch for each, until
 *   the run reaches the target. The task of the plan asks for at most `planMaxBranches` branches (five in the presets),
 *   and Deep opens 12 to 24 (spec.md §2.4).
 * - Fewer branches in the mode `fast`: the plan stays as the research model stated it. The evidence budget of Fast is
 *   short, and more branch tasks would wait for a free worker.
 */
export function initialBranchesOf(run: ResearchRun, plan: ResearchPlan): readonly PlanBranch[] {
  const target = run.configuration.intake?.initialBranches;
  if (target === undefined) return plan.branches;
  const branches = chooseBranches(plan, target);
  if (run.request.mode !== 'deep' || branches.length >= target) return branches;

  const extra: PlanBranch[] = [];
  const ids = new Set(plan.branches.map(({ id }) => id));
  for (const [index, branch] of branches.entries()) {
    const purposes = queryPurposesOf(branch);
    const count = Math.min(branch.queries.length - 1, target - branches.length - extra.length);
    if (count < 1) continue;
    const keep = branch.queries.length - count;
    branches[index] = { ...branch, queries: branch.queries.slice(0, keep), queryPurposes: purposes.slice(0, keep) };
    for (let position = keep; position < branch.queries.length; position += 1) {
      let id = `intake-${index + 1}-${position + 1}`;
      while (ids.has(id)) id += '-x';
      ids.add(id);
      extra.push({ ...branch, id, queries: [branch.queries[position]!], queryPurposes: [purposes[position]!] });
    }
  }
  return [...branches, ...extra];
}

/** At most `target` branches of the plan. A question of a higher importance gets its branch before a question of a lower importance. */
function chooseBranches(plan: ResearchPlan, target: number): PlanBranch[] {
  if (plan.branches.length <= target || target === 0) return plan.branches.slice(0, target);
  const chosen = new Set<PlanBranch>();
  const questions = plan.requiredQuestions.slice().sort((left, right) => right.importance - left.importance);
  for (const { id } of questions) {
    if (chosen.size >= target) break;
    if ([...chosen].some((branch) => branch.requiredQuestionIds.includes(id))) continue;
    const branch = plan.branches.find((item) => item.requiredQuestionIds.includes(id));
    if (branch !== undefined) chosen.add(branch);
  }
  for (const branch of plan.branches) {
    if (chosen.size >= target) break;
    chosen.add(branch);
  }
  return plan.branches.filter((branch) => chosen.has(branch));
}
