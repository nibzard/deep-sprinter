import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import openapiDocument from '../src/api/openapi.json';
import type { CreateRunInput } from '../src/service/index';
import { safeParseContract } from '../src/service/validation/errors';
import { CONTRACT_LIMITS } from '../src/service/validation/limits';
import {
  OPTIMIZE_FOR,
  REPORT_WRITER_MODES,
  RUN_LIFECYCLE_STATUSES,
  STOP_REASONS,
  TERMINAL_RUN_STATUSES as PUBLISHED_TERMINAL_STATUSES,
  CreateRunPayloadSchema,
} from '../src/service/validation/schemas';
import {
  ANTHROPIC_MODEL_PRICES,
  PLAN_CAPS,
  defaultWriterCostUsd,
  frontierModelPrices,
  frontierWriterCostUsd,
  RESEARCH_MODEL_PRICES,
  RESEARCH_MODE_PRESETS,
  RUN_STOP_REASONS,
  TERMINAL_RUN_STATUSES,
  admitRun,
  cancelRun,
  canTransition,
  failByLimit,
  finalizationDeadlineOf,
  finalizationReserveOf,
  intakeOf,
  isRunStopReason,
  isTerminalStatus,
  mapDepthToResearchMode,
  mapResearchModeToDepth,
  minimumLimits,
  offeredWriterModes,
  requestFinalize,
  resolvePreset,
  resolveWriter,
  retryRun,
  stopResearch,
  synthesisDeadlineOf,
  transition,
  tuningOf,
  type AdmissionError,
  type ModePreset,
  type NewRunIdentity,
  type ResearchMode,
  type ResearchRun,
  type ReportWriterMode,
  type RunLimits,
  type RunLifecycleStatus,
  type RunPolicy,
  type RunRequestInput,
  type RunStopReason,
  type StopReason,
} from '../src/research/runs/index';
import { PROVIDER_LIMITS, WRITER_BUDGETS, WRITER_CONTEXT_TOKENS, WRITER_SYSTEM, writerTask } from '../src/providers/index';
import { MEASURED_CEREBRAS_CONFIGURATION, promptTokensOf, reservationOf } from '../src/providers/cerebras/contract';
import { promptTokensOf as anthropicPromptTokensOf, reservationOf as anthropicReservationOf } from '../src/providers/anthropic/contract';
import { MAX_CLAIMS } from '../src/providers/generation/prompts';
import { capabilitiesFixture } from './fixtures/contracts';

test('intake sets breadth and follow-up limits for both modes', () => {
  const simple = { source: 'deterministic_filter', intent: 'lookup', complexity: 'simple', route: 'search_fast' } as const;
  const complex = { ...simple, intent: 'synthesis', complexity: 'complex' } as const;
  for (const [depth, min, max] of [['quick', 4, 8], ['deep', 12, 24]] as const) {
    const run = admit(request({ depth }));
    expect(intakeOf(run, simple).initialBranches).toBe(min);
    expect(intakeOf(run, complex).initialBranches).toBe(max);
    expect(intakeOf(run, simple).followUpTasks).toBeLessThan(intakeOf(run, complex).followUpTasks);
  }
  const limited = admit(request({ harness: harness({ maxBranches: 2, maxSearchRequests: 2 }) }));
  expect(intakeOf(limited, complex)).toMatchObject({ initialBranches: 1, followUpTasks: 1 });
});

// `bun run typecheck` fails when a type of the run domain drifts apart from a type of this file.
type ExpectTrue<Check extends true> = Check;
const STATUSES: RunLifecycleStatus[] = [
  'queued',
  'researching',
  'synthesizing',
  'verifying',
  'completed',
  'partial',
  'failed',
  'cancelled',
];
type EveryStatusIsListed = ExpectTrue<RunLifecycleStatus extends (typeof STATUSES)[number] ? true : false>;
// The input of the create-run use case reaches admission without a conversion.
type CreateRunInputReachesAdmission = ExpectTrue<CreateRunInput extends RunRequestInput ? true : false>;
// Each stop reason that the contract publishes is also a stop reason of a run.
type PublishedStopReasonsAreRunStopReasons = ExpectTrue<StopReason extends RunStopReason ? true : false>;

const NOW = '2026-11-28T03:00:00.000Z';
const OWNER = 'owner_7f3a';
const TOPIC = 'How do fast inference providers change the economics of deep research?';
const RESEARCH = { provider: 'cerebras', model: 'qwen-3.8-27b' };
const FRONTIER = { provider: 'frontier-provider', model: 'frontier-model', version: '2026-11' };
const CALIBRATION = {
  providerId: 'jev',
  modelId: 'jev-1',
  version: 'cal-2026-11-28',
  thresholds: { relevance: 0.7, support: 0.8 },
};
const MODES: readonly ResearchMode[] = ['fast', 'deep'];
const WRITERS: readonly ReportWriterMode[] = ['default', 'sota'];
const TUNING_FIELDS: readonly (keyof RunLimits)[] = [
  'maxBranches',
  'maxSearchRequests',
  'researchDeadlineMs',
  'maxCostUsd',
  'maxWallClockMs',
];
// U+20000 is outside the Basic Multilingual Plane, so it has two UTF-16 code units and one code point.
const ASTRAL = '\u{20000}';
// Whitespace and format characters that do not show: spaces, a line break, a no-break space, a zero-width space, a
// soft hyphen and a byte-order mark.
const INVISIBLE_TOPICS = ['', '   ', '\n\t ', '\u00a0', '\u200b', '\u00ad', '\ufeff'];
const TERMINAL = STATUSES.filter((status) => isTerminalStatus(status));
const ACTIVE = STATUSES.filter((status) => !isTerminalStatus(status));

const policy = (patch: Partial<RunPolicy> = {}): RunPolicy => ({
  writerModes: ['default', 'sota'],
  research: { ...RESEARCH },
  frontier: { ...FRONTIER },
  calibration: { ...CALIBRATION, thresholds: { ...CALIBRATION.thresholds } },
  ...patch,
});
const request = (patch: Partial<RunRequestInput> = {}): RunRequestInput => ({
  topic: TOPIC,
  depth: 'quick',
  harness: { type: 'massively_parallel' },
  ...patch,
});
/** A harness with tuning values that the type of the request does not permit. */
const harness = (patch: Record<string, unknown>): RunRequestInput['harness'] =>
  ({ type: 'massively_parallel', ...patch }) as unknown as RunRequestInput['harness'];
/** A request with a value that its type does not permit. */
const invalid = (value: unknown): RunRequestInput => value as RunRequestInput;

let created = 0;
const identity = (id?: string): NewRunIdentity => ({ id: id ?? `run_${String(++created).padStart(3, '0')}`, createdAt: NOW });

function admit(input: RunRequestInput = request(), policy_ = policy()): ResearchRun {
  const result = admitRun(OWNER, input, policy_, identity());
  if (!result.success) throw new Error(`Admission rejected the request: ${result.error.code} ${result.error.message}`);
  return result.run;
}

function rejectionOf(input: RunRequestInput, policy_ = policy(), ownerId = OWNER): AdmissionError {
  const result = admitRun(ownerId, input, policy_, identity());
  if (result.success) throw new Error('Admission accepted a request that it must reject');
  return result.error;
}

/** The statuses that a run passes through to reach a status. Each step is a legal transition. */
const PATHS: Record<RunLifecycleStatus, readonly RunLifecycleStatus[]> = {
  queued: [],
  researching: ['researching'],
  synthesizing: ['researching', 'synthesizing'],
  verifying: ['researching', 'synthesizing', 'verifying'],
  completed: ['researching', 'synthesizing', 'verifying', 'completed'],
  partial: ['researching', 'synthesizing', 'partial'],
  failed: ['researching', 'failed'],
  cancelled: ['researching', 'cancelled'],
};

function advance(run: ResearchRun, to: RunLifecycleStatus): ResearchRun {
  const result =
    to === 'cancelled' ? { success: true as const, run: cancelRun(run) } : to === 'synthesizing' ? stopResearch(run, 'sufficient') : transition(run, to);
  if (!result.success) throw new Error(result.error.message);
  return result.run;
}

function runIn(status: RunLifecycleStatus, input: RunRequestInput = request()): ResearchRun {
  return PATHS[status].reduce((run, step) => advance(run, step), admit(input));
}

describe('research modes', () => {
  test('quick and deep map onto fast and deep, and the two mappings are the inverse of each other', () => {
    expect(mapDepthToResearchMode('quick')).toBe('fast');
    expect(mapDepthToResearchMode('deep')).toBe('deep');
    for (const mode of MODES) expect(mapDepthToResearchMode(mapResearchModeToDepth(mode))).toBe(mode);
  });
});

describe('presets: acceptance 6', () => {
  // The table of spec.md §2.4.
  const SPEC: Record<ResearchMode, Omit<ModePreset, 'minimumResearchMs' | 'minimumResearchCostUsd' | 'sotaCostUsd' | 'verificationCostUsd' | 'tuning'>> = {
    fast: {
      initialBranches: { min: 4, max: 8 },
      maxBranches: 16,
      maxSearchRequests: 24,
      maxSearchRoundsPerBranch: 2,
      evidenceDeadlineMs: 15_000,
      maxWallClockMs: 60_000,
      maxCostUsd: 0.35,
    },
    deep: {
      initialBranches: { min: 12, max: 24 },
      maxBranches: 64,
      maxSearchRequests: 100,
      maxSearchRoundsPerBranch: 3,
      evidenceDeadlineMs: 20_000,
      maxWallClockMs: 120_000,
      maxCostUsd: 1.5,
    },
  };
  // The time budget of synthesis and verification of spec.md §2.4. It is a tuning value of the mode.
  const SYNTHESIS_VERIFICATION: Record<ResearchMode, number> = { fast: 17_000, deep: 40_000 };

  const ceilingOf = (mode: ResearchMode) => {
    const { maxCostUsd, maxWallClockMs, evidenceDeadlineMs } = RESEARCH_MODE_PRESETS[mode];
    return { maxCostUsd, maxWallClockMs, evidenceDeadlineMs };
  };

  test.each(MODES)('the %s preset carries the branches, search requests, rounds, deadlines, wall-clock and spend of spec.md §2.4', (mode) => {
    expect(RESEARCH_MODE_PRESETS[mode]).toMatchObject(SPEC[mode]);
  });

  test('the presets are fast and deep, and they do not change', () => {
    expect(Object.keys(RESEARCH_MODE_PRESETS).sort()).toEqual(['deep', 'fast']);
    expect(Object.isFrozen(RESEARCH_MODE_PRESETS)).toBe(true);
    for (const mode of MODES) {
      expect(Object.isFrozen(RESEARCH_MODE_PRESETS[mode])).toBe(true);
      expect(Object.isFrozen(RESEARCH_MODE_PRESETS[mode].initialBranches)).toBe(true);
      expect(Object.isFrozen(RESEARCH_MODE_PRESETS[mode].tuning)).toBe(true);
    }
  });

  test('the time budget of synthesis and verification is that of spec.md §2.4', () => {
    for (const mode of MODES) expect(RESEARCH_MODE_PRESETS[mode].tuning.synthesisVerificationMs).toBe(SYNTHESIS_VERIFICATION[mode]);
  });

  test('the tuning values of the presets agree with the constants of the port that they replace', () => {
    // A run states its tuning values to the providers. A provider that gets none uses its own constants, so the two
    // must be the same, or a run of the default values would work differently from a direct call.
    for (const mode of MODES) {
      const { tuning } = RESEARCH_MODE_PRESETS[mode];
      expect([tuning.extractionPassages, tuning.extractionClaims], mode).toEqual([PROVIDER_LIMITS.sourcesPerExtraction, MAX_CLAIMS]);
      expect([tuning.writerContextBudget, tuning.writerCompletionBudget], mode).toEqual([
        WRITER_CONTEXT_TOKENS[mode],
        WRITER_BUDGETS[mode].maxCompletionTokens,
      ]);
      // The prompt of the plan asks for at most five branches when a caller states no count.
      expect(tuning.planMaxBranches, mode).toBe(PLAN_CAPS.branches);
    }
    // The task of the plan waits for the results of the first search. Fast measured 1.01 to 1.46 seconds for that
    // search in the baseline of 2026-12-08, so its wait covers them. Deep has no measurement, and twice the time.
    expect(RESEARCH_MODE_PRESETS.fast.tuning.planEvidenceWaitMs).toBe(1_500);
    expect(RESEARCH_MODE_PRESETS.deep.tuning.planEvidenceWaitMs).toBe(3_000);
    // The two follow-up values are the preference `balanced` of the ranking as it was before them.
    for (const mode of MODES) {
      expect([RESEARCH_MODE_PRESETS[mode].tuning.followUpCostWeight, RESEARCH_MODE_PRESETS[mode].tuning.followUpMinBenefitPercent], mode).toEqual([35_000, 20]);
    }
  });

  test('the prices of the reserve of the report are the prices of the adapter of the research model', () => {
    // The reserve estimates the reservation of the adapter. Another price would make the two disagree.
    expect({ ...MEASURED_CEREBRAS_CONFIGURATION.prices.tokens }).toEqual(RESEARCH_MODEL_PRICES);
  });

  test('the ceiling limits of the presets are the published limits of /v1/capabilities', () => {
    const example = openapiDocument.paths['/v1/capabilities'].get.responses['200'].content['application/json'].example;
    for (const mode of MODES) {
      expect(ceilingOf(mode), `${mode} in the OpenAPI example`).toEqual(example.limits[mode]);
      expect(ceilingOf(mode), `${mode} in the contract fixture`).toEqual(capabilitiesFixture.limits[mode]);
    }
  });

  test('each preset accepts a run at its own ceiling with each writer', () => {
    for (const mode of MODES) {
      for (const writer of WRITERS) {
        const least = minimumLimits(resolvePreset(policy(), mode), writer);
        expect(least.maxCostUsd, `${mode} ${writer}`).toBeLessThanOrEqual(RESEARCH_MODE_PRESETS[mode].maxCostUsd);
        expect(least.maxWallClockMs, `${mode} ${writer}`).toBeLessThanOrEqual(RESEARCH_MODE_PRESETS[mode].maxWallClockMs);
        const run = admit(request({ depth: mapResearchModeToDepth(mode), harness: { type: 'massively_parallel', reportWriterMode: writer } }));
        expect(run.configuration.limits.maxCostUsd, `${mode} ${writer}`).toBe(RESEARCH_MODE_PRESETS[mode].maxCostUsd);
      }
    }
  });

  test('the limits of the policy replace the values of the preset, and only the limits that the policy sets', () => {
    const capped = resolvePreset(policy({ ceilings: { fast: { maxCostUsd: 0.2 }, deep: { evidenceDeadlineMs: 15_000 } } }), 'fast');
    expect(capped.maxCostUsd).toBe(0.2);
    expect(capped).toEqual({ ...RESEARCH_MODE_PRESETS.fast, maxCostUsd: 0.2 });
    expect(resolvePreset(policy({ ceilings: { fast: { maxCostUsd: 0.2 } } }), 'deep')).toEqual(RESEARCH_MODE_PRESETS.deep);
    expect(resolvePreset(policy(), 'deep')).toEqual(RESEARCH_MODE_PRESETS.deep);
  });

  test('the tuning values of the policy replace the values of the preset, and only the values that the policy sets', () => {
    const tuned = resolvePreset(policy({ tuning: { fast: { extractionPassages: 20, writerCompletionBudget: 16_384 } } }), 'fast');
    expect(tuned.tuning).toEqual({ ...RESEARCH_MODE_PRESETS.fast.tuning, extractionPassages: 20, writerCompletionBudget: 16_384 });
    expect(resolvePreset(policy({ tuning: { fast: { extractionPassages: 20 } } }), 'deep').tuning).toEqual(RESEARCH_MODE_PRESETS.deep.tuning);
  });
});

describe('the tuning values of a run', () => {
  test('admission seals the tuning values of the policy into the run', () => {
    const run = admit(request(), policy({ tuning: { fast: { synthesisVerificationMs: 25_000, extractionClaims: 6 } } }));
    expect(run.configuration.tuning).toEqual({ ...RESEARCH_MODE_PRESETS.fast.tuning, synthesisVerificationMs: 25_000, extractionClaims: 6 });
    expect(Object.isFrozen(run.configuration.tuning)).toBe(true);
    expect(tuningOf(run)).toEqual({ ...RESEARCH_MODE_PRESETS.fast.tuning, synthesisVerificationMs: 25_000, extractionClaims: 6 });
    // The other mode keeps the values of the preset.
    expect(admit(request({ depth: 'deep' })).configuration.tuning).toEqual(RESEARCH_MODE_PRESETS.deep.tuning);
  });

  test('a run without tuning values uses the values of the preset of its mode', () => {
    const admitted = admit();
    const { tuning, ...without } = admitted.configuration;
    expect(tuning).toEqual(RESEARCH_MODE_PRESETS.fast.tuning);
    const run: ResearchRun = { ...admitted, request: { ...admitted.request, mode: 'deep' }, configuration: without };
    expect(tuningOf(run)).toEqual(RESEARCH_MODE_PRESETS.deep.tuning);
    expect(finalizationReserveOf(run).totalMs).toBe(40_000);
  });

  test('the reserve of the report and the least limits read the window of the run', () => {
    const tuned = policy({ tuning: { fast: { synthesisVerificationMs: 25_000 } } });
    const run = admit(request(), tuned);
    expect(finalizationReserveOf(run)).toMatchObject({ totalMs: 25_000, verificationMs: 5_000 });
    expect(minimumLimits(resolvePreset(tuned, 'fast'), 'default').maxWallClockMs).toBe(3_000 + 25_000);
    // The wall clock must leave the whole window after the least research time.
    const least = request({ harness: harness({ maxWallClockMs: 27_999 }) });
    expect(rejectionOf(least, tuned)).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxWallClockMs', minimum: 28_000 });
    expect(admit(request({ harness: harness({ maxWallClockMs: 28_000 }) }), tuned).configuration.limits.researchDeadlineMs).toBe(3_000);
    // A shorter window gives the research more of the wall clock.
    const shorter = policy({ tuning: { fast: { synthesisVerificationMs: 10_000 } } });
    const low = admit(request({ harness: harness({ maxWallClockMs: 13_000 }) }), shorter);
    expect([low.configuration.limits.researchDeadlineMs, finalizationDeadlineOf(low) - Date.parse(low.createdAt)]).toEqual([3_000, 13_000]);
  });

  test('the reserve of the report covers the reservation of one call of the writer at the budgets of the run', () => {
    for (const mode of MODES) {
      const run = admit(request({ depth: mapResearchModeToDepth(mode) }));
      const { tuning } = RESEARCH_MODE_PRESETS[mode];
      // The reservation that the adapter makes for a request whose evidence fills the budget of its context: the prompt
      // and the limit of the completion tokens (spec.md §7.2).
      const messages = [
        { role: 'system' as const, content: WRITER_SYSTEM },
        { role: 'user' as const, content: `${'x'.repeat(tuning.writerContextBudget * 3)}\n${writerTask(mode)}` },
      ];
      const reservation = reservationOf(promptTokensOf(messages, {}), WRITER_BUDGETS[mode], MEASURED_CEREBRAS_CONFIGURATION.prices);
      expect(finalizationReserveOf(run).writerCostUsd * 1_000_000, mode).toBeGreaterThanOrEqual(reservation.costMicroUsd);
      // The largest charge of a writer in the baseline of 2026-12-08: 18,046 input tokens and 8,334 output tokens.
      expect(finalizationReserveOf(run).writerCostUsd, mode).toBeGreaterThanOrEqual(0.0293);
    }
  });

  test('the reserve of the default writer grows with the budgets of the run, and the reserve of the sota writer does not', () => {
    const tuned = policy({ tuning: { fast: { writerContextBudget: 30_000, writerCompletionBudget: 24_576 } } });
    const wider = admit(request(), tuned);
    const plain = admit(request());
    expect(finalizationReserveOf(wider).writerCostUsd).toBeGreaterThan(finalizationReserveOf(plain).writerCostUsd);
    // The least limit of cost grows with the reserve.
    expect(minimumLimits(resolvePreset(tuned, 'fast'), 'default').maxCostUsd).toBeGreaterThan(minimumLimits(RESEARCH_MODE_PRESETS.fast, 'default').maxCostUsd);
    // The sota writer has the estimate of the preset.
    const sota = { type: 'massively_parallel' as const, reportWriterMode: 'sota' as const };
    expect(finalizationReserveOf(admit(request({ harness: sota }), tuned)).writerCostUsd).toBe(RESEARCH_MODE_PRESETS.fast.sotaCostUsd);
  });

  test('the reserve of the verification covers the checks of the reports of the baseline of 2026-12-08', () => {
    // The checks of one report made nine escalations to the research model, and their charge was $0.0167.
    expect(RESEARCH_MODE_PRESETS.fast.verificationCostUsd).toBeGreaterThanOrEqual(0.0167);
  });
});

describe('lifecycle: acceptance 1', () => {
  // The transitions of spec.md §4.1. The test lists them, so that it does not read the table of the module.
  const LEGAL: readonly [RunLifecycleStatus, RunLifecycleStatus][] = [
    ['queued', 'researching'],
    ['queued', 'cancelled'],
    ['researching', 'synthesizing'],
    ['researching', 'cancelled'],
    ['researching', 'failed'],
    ['synthesizing', 'verifying'],
    ['synthesizing', 'cancelled'],
    ['synthesizing', 'partial'],
    ['synthesizing', 'failed'],
    ['verifying', 'completed'],
    ['verifying', 'cancelled'],
    ['verifying', 'partial'],
    ['verifying', 'failed'],
  ];
  const isLegal = (from: RunLifecycleStatus, to: RunLifecycleStatus): boolean =>
    from === to || LEGAL.some(([a, b]) => a === from && b === to);

  test('completed, partial, failed and cancelled are the terminal statuses', () => {
    expect([...TERMINAL_RUN_STATUSES].sort()).toEqual(['cancelled', 'completed', 'failed', 'partial']);
    expect([...TERMINAL_RUN_STATUSES].sort()).toEqual([...PUBLISHED_TERMINAL_STATUSES].sort());
    for (const status of STATUSES) {
      expect(isTerminalStatus(status), status).toBe(TERMINAL.includes(status));
    }
  });

  test('canTransition agrees with the transitions of spec.md §4.1 for each pair of statuses', () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(isLegal(from, to));
      }
    }
  });

  test('each legal transition passes and gives the run the new status', () => {
    for (const [from, to] of LEGAL) {
      if (from === 'researching' && to === 'synthesizing') continue;
      const run = runIn(from);
      const result = transition(run, to);
      expect(result.success, `${from} -> ${to}`).toBe(true);
      if (!result.success) continue;
      expect(result.run.status, `${from} -> ${to}`).toBe(to);
      expect(result.run).not.toBe(run);
      expect(result.run, `${from} -> ${to}`).toEqual({ ...run, status: to });
    }
  });

  test('the lifecycle goes from queued through researching, synthesizing and verifying to completed', () => {
    const run = admit();
    expect(run.status).toBe('queued');
    const researching = advance(run, 'researching');
    expect(researching.status).toBe('researching');
    const synthesizing = advance(researching, 'synthesizing');
    expect(synthesizing.status).toBe('synthesizing');
    const verifying = advance(synthesizing, 'verifying');
    expect(verifying.status).toBe('verifying');
    const completed = advance(verifying, 'completed');
    expect(completed.status).toBe('completed');
    expect([run, researching, synthesizing, verifying, completed].map((step) => step.id)).toEqual(Array(5).fill(run.id));
  });

  test('a change to the status that the run already has changes nothing', () => {
    for (const status of STATUSES) {
      const run = runIn(status);
      const result = transition(run, status);
      expect(result.success, status).toBe(true);
      if (result.success) expect(result.run, status).toBe(run);
    }
  });

  test('an illegal transition is rejected with illegal_transition, and the run does not change', () => {
    for (const from of ACTIVE) {
      const run = runIn(from);
      const before = structuredClone(run);
      for (const to of STATUSES) {
        if (isLegal(from, to)) continue;
        const result = transition(run, to);
        expect(result.success, `${from} -> ${to}`).toBe(false);
        if (!result.success) expect(result.error.code, `${from} -> ${to}`).toBe('illegal_transition');
      }
      expect(run, from).toEqual(before);
    }
  });

  test('research cannot end in partial, and a run cannot skip synthesis or verification', () => {
    const researching = runIn('researching');
    for (const to of ['partial', 'verifying', 'completed'] as const) {
      const result = transition(researching, to);
      expect(result.success, `researching -> ${to}`).toBe(false);
      if (!result.success) expect(result.error.code, `researching -> ${to}`).toBe('illegal_transition');
    }
    for (const to of ['failed', 'synthesizing', 'verifying', 'completed', 'partial'] as const) {
      expect(canTransition('queued', to), `queued -> ${to}`).toBe(false);
    }
    expect(canTransition('synthesizing', 'completed')).toBe(false);
    expect(canTransition('verifying', 'synthesizing')).toBe(false);
    expect(canTransition('verifying', 'researching')).toBe(false);
  });

  test('research stops with a stop reason before synthesis starts', () => {
    const researching = runIn('researching');
    const result = transition(researching, 'synthesizing');
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('stop_reason_required');
    expect(researching.status).toBe('researching');
  });

  test('a run reaches partial and failed from synthesis and from verification, and failed from research', () => {
    for (const from of ['researching', 'synthesizing', 'verifying'] as const) {
      for (const to of ['partial', 'failed'] as const) {
        const result = transition(runIn(from), to);
        expect(result.success, `${from} -> ${to}`).toBe(isLegal(from, to));
      }
    }
    expect(advance(runIn('synthesizing'), 'partial').status).toBe('partial');
    expect(advance(runIn('verifying'), 'partial').status).toBe('partial');
    expect(advance(runIn('researching'), 'failed').status).toBe('failed');
  });

  test('a limit that fails the report of a run becomes its stop reason, and each other run fails as before', () => {
    for (const from of ['synthesizing', 'verifying'] as const) {
      for (const limit of ['budget', 'deadline'] as const) {
        const run = runIn(from);
        // The research of the run stopped with `sufficient`. The limit takes its place: it is the cause of the failure.
        expect(run.stopReason).toBe('sufficient');
        const result = failByLimit(run, 'failed', limit);
        expect(result, `${from} by ${limit}`).toEqual({ success: true, run: { ...run, status: 'failed', stopReason: limit } });
        if (result.success) expect(Object.isFrozen(result.run), `${from} by ${limit}`).toBe(true);
        // The run that the function got did not change.
        expect(run, `${from} by ${limit}`).toMatchObject({ status: from, stopReason: 'sufficient' });
      }
    }
    // A run in research has no stop reason from its research. It fails as `transition` decides, with no stop reason.
    const researching = runIn('researching');
    expect(researching.stopReason).toBeUndefined();
    expect(failByLimit(researching, 'failed', 'budget')).toEqual({ success: true, run: { ...researching, status: 'failed' } });
    expect(failByLimit(researching, 'failed', 'deadline')).toEqual({ success: true, run: { ...researching, status: 'failed' } });
    const refusal = failByLimit(runIn('queued'), 'failed', 'budget');
    expect(refusal).toMatchObject({ success: false, error: { code: 'illegal_transition' } });
    // A run that ended does not change, also when a limit arrives after its end. A run that failed stays as it is.
    for (const status of ['completed', 'partial', 'cancelled'] as const) {
      const ended = runIn(status);
      expect(failByLimit(ended, 'failed', 'deadline'), status).toMatchObject({ success: false, error: { code: 'terminal_immutable' } });
    }
    const failed = runIn('failed');
    expect(failByLimit(failed, 'failed', 'deadline')).toEqual({ success: true, run: failed });
  });

  test('a limit fails the run: each other status and each value that is not a limit is a refusal of a rule', () => {
    const synthesizing = runIn('synthesizing');
    for (const to of ['researching', 'verifying', 'completed', 'partial', 'cancelled'] as const) {
      const refusal = failByLimit(synthesizing, to, 'budget');
      expect(refusal, to).toMatchObject({ success: false, error: { code: 'illegal_transition' } });
      if (!refusal.success) expect(refusal.error.message, to).toContain(to);
    }
    for (const limit of ['sufficient', 'low_expected_value', 'user_finalize', 'degraded', 'because', 7, undefined] as const) {
      const refusal = failByLimit(synthesizing, 'failed', limit as never);
      expect(refusal, String(limit)).toMatchObject({ success: false, error: { code: 'invalid_stop_reason' } });
      if (!refusal.success) expect(refusal.error.message, String(limit)).toContain(String(limit));
    }
    expect(synthesizing).toMatchObject({ status: 'synthesizing', stopReason: 'sufficient' });
  });

  test('the statuses of the domain are the statuses that the contract publishes', () => {
    expect([...RUN_LIFECYCLE_STATUSES].sort()).toEqual([...STATUSES].sort());
  });
});

describe('terminal state: acceptance 2', () => {
  test('a terminal run rejects each change of its status with terminal_immutable', () => {
    for (const status of TERMINAL) {
      const run = runIn(status);
      const before = structuredClone(run);
      for (const to of STATUSES) {
        const result = transition(run, to);
        expect(result.success, `${status} -> ${to}`).toBe(to === status);
        if (!result.success) expect(result.error.code, `${status} -> ${to}`).toBe('terminal_immutable');
      }
      expect(run, status).toEqual(before);
    }
  });

  test('a terminal run is frozen', () => {
    for (const status of TERMINAL) {
      const run = runIn(status);
      expect(Object.isFrozen(run), status).toBe(true);
      expect(() => {
        (run as unknown as { status: string }).status = 'queued';
      }, status).toThrow();
      expect(run.status).toBe(status);
    }
  });

  test('a run that is not terminal is not frozen', () => {
    for (const status of ACTIVE) expect(Object.isFrozen(runIn(status)), status).toBe(false);
  });

  test('a cancel or a finalize after a terminal status returns the same run', () => {
    for (const status of TERMINAL) {
      const run = runIn(status);
      expect(cancelRun(run), status).toBe(run);
      expect(requestFinalize(run), status).toBe(run);
      expect(run.finalizeRequested, status).toBe(false);
    }
  });

  test('a late result or signal cannot replace the cancelled status', () => {
    for (const from of ACTIVE) {
      const cancelled = cancelRun(runIn(from));
      expect(Object.isFrozen(cancelled), from).toBe(true);
      for (const to of STATUSES) {
        if (to === 'cancelled') continue;
        const result = transition(cancelled, to);
        expect(result.success, `cancelled -> ${to}`).toBe(false);
        if (!result.success) expect(result.error.code, `cancelled -> ${to}`).toBe('terminal_immutable');
      }
      const stop = stopResearch(cancelled, 'deadline');
      expect(stop.success, from).toBe(false);
      if (!stop.success) expect(stop.error.code).toBe('terminal_immutable');
      expect(cancelRun(cancelled)).toBe(cancelled);
      expect(requestFinalize(cancelled)).toBe(cancelled);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.finalizeRequested).toBe(false);
    }
  });
});

describe('cancel and finalize requests', () => {
  test('a client can cancel a run in each status that is not terminal', () => {
    for (const from of ACTIVE) {
      const run = runIn(from);
      const cancelled = cancelRun(run);
      expect(cancelled, from).not.toBe(run);
      expect(cancelled, from).toEqual({ ...run, status: 'cancelled' });
      expect(Object.isFrozen(cancelled), from).toBe(true);
      expect(run.status, from).toBe(from);
    }
  });

  test('a finalize request on a queued or a researching run records the request', () => {
    for (const from of ['queued', 'researching'] as const) {
      const run = runIn(from);
      expect(run.finalizeRequested, from).toBe(false);
      const finalized = requestFinalize(run);
      expect(finalized, from).not.toBe(run);
      expect(finalized, from).toEqual({ ...run, finalizeRequested: true });
      expect(finalized.status, from).toBe(from);
      expect(requestFinalize(finalized), from).toBe(finalized);
      expect(run.finalizeRequested, from).toBe(false);
    }
  });

  test('a finalize request on a run in synthesis or verification changes nothing, because research stopped', () => {
    for (const from of ['synthesizing', 'verifying'] as const) {
      const run = runIn(from);
      expect(run.finalizeRequested, from).toBe(false);
      expect(requestFinalize(run), from).toBe(run);
    }
  });

  test('a finalized run stops research with the stop reason user_finalize', () => {
    const finalized = requestFinalize(runIn('researching'));
    const result = stopResearch(finalized, 'user_finalize');
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.run).toEqual({ ...finalized, status: 'synthesizing', stopReason: 'user_finalize' });
  });

  test('a finalize flag stays on the run through the later transitions', () => {
    const finalized = requestFinalize(runIn('queued'));
    const researching = advance(finalized, 'researching');
    expect(researching.finalizeRequested).toBe(true);
    expect(cancelRun(researching).finalizeRequested).toBe(true);
    expect(advance(researching, 'synthesizing').finalizeRequested).toBe(true);
  });
});

describe('retry: acceptance 2', () => {
  test('a retry of a terminal run starts a new queued run that points to the earlier run', () => {
    for (const status of TERMINAL) {
      const earlier = PATHS[status].reduce((run, step) => advance(run, step), requestFinalize(admit()));
      const result = retryRun(earlier, policy(), identity('run_new'));
      expect(result.success, status).toBe(true);
      if (!result.success) continue;
      expect(result.run, status).toEqual({
        id: 'run_new',
        ownerId: OWNER,
        status: 'queued',
        createdAt: NOW,
        request: earlier.request,
        configuration: earlier.configuration,
        finalizeRequested: false,
        retryOfRunId: earlier.id,
      });
      expect(result.run.id, status).not.toBe(earlier.id);
      expect('stopReason' in result.run, status).toBe(false);
    }
  });

  test('a retry does not change the earlier run', () => {
    for (const status of TERMINAL) {
      const earlier = runIn(status);
      const before = structuredClone(earlier);
      expect(retryRun(earlier, policy(), identity('run_new')).success, status).toBe(true);
      expect(earlier.status, status).toBe(status);
      expect(earlier, status).toEqual(before);
    }
  });

  test('a run that is not terminal cannot start a new run', () => {
    for (const status of ACTIVE) {
      const run = runIn(status);
      const result = retryRun(run, policy(), identity('run_new'));
      expect(result.success, status).toBe(false);
      if (result.success) continue;
      expect(result.error.code, status).toBe('run_not_terminal');
      expect('run' in result, status).toBe(false);
      expect(run.status, status).toBe(status);
    }
  });

  test('a retry passes admission again: a writer mode that the deployment no longer offers rejects it', () => {
    const earlier = runIn('failed', request({ harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }));
    const withoutSota = policy({ writerModes: ['default'], frontier: null });
    const result = retryRun(earlier, withoutSota, identity('run_new'));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('writer_mode_unavailable');
    expect(earlier.status).toBe('failed');
  });

  test('a retry passes admission again: its limits follow the policy in force', () => {
    const earlier = runIn('failed', request({ harness: { type: 'massively_parallel', maxBranches: 3, maxCostUsd: 0.3 } }));
    const capped = policy({ ceilings: { fast: { maxCostUsd: 0.2 } } });
    const result = retryRun(earlier, capped, identity('run_new'));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.run.configuration.limits.maxCostUsd).toBe(0.2);
    expect(result.run.configuration.limits.maxBranches).toBe(3);
    expect(result.run.request).toEqual(earlier.request);
    expect(earlier.configuration.limits.maxCostUsd).toBe(0.3);
  });

  test('a retry keeps the topic, the mode, the optimizeFor value, the writer mode and the limits of the request', () => {
    const input = request({
      topic: `  ${TOPIC}  `,
      depth: 'deep',
      optimizeFor: 'quality',
      harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxBranches: 9, researchDeadlineMs: 9_000 },
    });
    const earlier = runIn('cancelled', input);
    const result = retryRun(earlier, policy(), identity('run_new'));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.run.request).toEqual(earlier.request);
    expect(result.run.request).toEqual({
      topic: TOPIC,
      mode: 'deep',
      optimizeFor: 'quality',
      reportWriterMode: 'sota',
      limits: { maxBranches: 9, researchDeadlineMs: 9_000 },
    });
    expect(result.run.configuration.limits).toEqual({ ...earlier.configuration.limits });
  });
});

describe('admission: acceptance 3', () => {
  test('a valid request gives a queued run with the request, the sealed configuration and no stop reason', () => {
    const run = admitRun(OWNER, request({ topic: `  ${TOPIC}\n`, optimizeFor: 'latency' }), policy(), identity('run_new'));
    expect(run).toEqual({
      success: true,
      run: {
        id: 'run_new',
        ownerId: OWNER,
        status: 'queued',
        createdAt: NOW,
        request: { topic: TOPIC, mode: 'fast', optimizeFor: 'latency', reportWriterMode: 'default', limits: {} },
        configuration: {
          research: RESEARCH,
          writer: { mode: 'default', ...RESEARCH },
          limits: {
            maxBranches: 16,
            maxSearchRequests: 24,
            researchDeadlineMs: 15_000,
            maxCostUsd: 0.35,
            maxWallClockMs: 60_000,
            maxSearchRoundsPerBranch: 2,
          },
          calibration: CALIBRATION,
          tuning: RESEARCH_MODE_PRESETS.fast.tuning,
        },
        finalizeRequested: false,
      },
    });
    expect(run.success, JSON.stringify(run)).toBe(true);
    if (!run.success) return;
    expect('retryOfRunId' in run.run).toBe(false);
    expect('stopReason' in run.run).toBe(false);
  });

  test('admission uses the identity that the caller supplies', () => {
    const first = admitRun(OWNER, request(), policy(), identity('run_a'));
    const second = admitRun(OWNER, request(), policy(), identity('run_a'));
    expect(first).toEqual(second);
    expect(admitRun(OWNER, request(), policy(), { id: 'run_b', createdAt: '2026-12-01T00:00:00.000Z' })).toMatchObject({
      success: true,
      run: { id: 'run_b', createdAt: '2026-12-01T00:00:00.000Z' },
    });
  });

  test('an oversized topic is rejected, and a topic at the limit is accepted', () => {
    const rejected = rejectionOf(request({ topic: 'x'.repeat(CONTRACT_LIMITS.topicChars + 1) }));
    expect(rejected).toMatchObject({ code: 'request_too_large', path: 'topic' });
    expect(admit(request({ topic: 'x'.repeat(CONTRACT_LIMITS.topicChars) })).request.topic).toHaveLength(CONTRACT_LIMITS.topicChars);
    // Leading and trailing whitespace is removed before the length is counted.
    const padded = admit(request({ topic: `  ${'x'.repeat(CONTRACT_LIMITS.topicChars)}  ` }));
    expect(padded.request.topic).toHaveLength(CONTRACT_LIMITS.topicChars);
  });

  test('the topic length counts code points, as the contract does', () => {
    // U+20000 is outside the Basic Multilingual Plane, so it has two UTF-16 code units and one code point.
    const atLimit = admit(request({ topic: ASTRAL.repeat(CONTRACT_LIMITS.topicChars) }));
    expect(atLimit.request.topic.length).toBe(CONTRACT_LIMITS.topicChars * 2);
    expect([...atLimit.request.topic]).toHaveLength(CONTRACT_LIMITS.topicChars);
    expect(rejectionOf(request({ topic: ASTRAL.repeat(CONTRACT_LIMITS.topicChars + 1) }))).toMatchObject({
      code: 'request_too_large',
      path: 'topic',
    });
  });

  test('a topic without a visible character is rejected', () => {
    for (const topic of INVISIBLE_TOPICS) {
      expect(rejectionOf(request({ topic })), JSON.stringify(topic)).toMatchObject({ code: 'invalid_request', path: 'topic' });
    }
  });

  test('a topic that is not a string is rejected', () => {
    for (const topic of [undefined, null, 7, ['a topic'], {}]) {
      expect(rejectionOf(invalid({ topic, depth: 'quick', harness: { type: 'massively_parallel' } })), String(topic)).toMatchObject({
        code: 'invalid_request',
        path: 'topic',
      });
    }
  });

  test('the topic rule of admission is the topic rule of the contract schema', () => {
    // A combining mark alone is text for the contract, so admission accepts it also.
    const mark = String.fromCharCode(0x0301);
    const samples = [
      ...INVISIBLE_TOPICS,
      'a',
      ' a ',
      mark,
      `a${mark}`,
      ASTRAL,
      ASTRAL.repeat(CONTRACT_LIMITS.topicChars),
      ASTRAL.repeat(CONTRACT_LIMITS.topicChars + 1),
      'x'.repeat(CONTRACT_LIMITS.topicChars),
      'x'.repeat(CONTRACT_LIMITS.topicChars + 1),
    ];
    for (const topic of samples) {
      // The HTTP adapter removes the whitespace, and then the schema validates the value.
      const published = safeParseContract(CreateRunPayloadSchema, { topic: topic.trim(), depth: 'quick', harness: { type: 'massively_parallel' } });
      const result = admitRun(OWNER, request({ topic }), policy(), identity());
      expect(result.success, JSON.stringify(topic.slice(0, 12))).toBe(published.success);
    }
  });

  test('an unknown depth is rejected as an unknown mode', () => {
    for (const depth of ['standard', '', 'FAST', 'Quick', 'deep ', 'quick\n']) {
      expect(rejectionOf(request({ depth })), JSON.stringify(depth)).toMatchObject({ code: 'unknown_mode', path: 'depth' });
    }
    for (const depth of [undefined, null, 7]) {
      expect(rejectionOf(invalid({ topic: TOPIC, depth, harness: { type: 'massively_parallel' } })), String(depth)).toMatchObject({
        code: 'unknown_mode',
        path: 'depth',
      });
    }
  });

  test('a harness type that this deployment does not run is rejected as an unknown mode', () => {
    for (const type of ['single_agent', 'campaign_pulses', 'fixed_team', 'async_subagents', 'redundant_fanout', 'auto', 'auto ', '', 'MASSIVELY_PARALLEL']) {
      expect(rejectionOf(request({ harness: harness({ type }) })), JSON.stringify(type)).toMatchObject({ code: 'unknown_mode', path: 'harness.type' });
    }
    expect(rejectionOf(request({ harness: harness({ type: undefined }) }))).toMatchObject({ code: 'unknown_mode', path: 'harness.type' });
  });

  test('a request that is not an object, or that has no harness, is rejected', () => {
    expect(rejectionOf(invalid({ topic: TOPIC, depth: 'quick' }))).toMatchObject({ code: 'invalid_request', path: 'harness' });
    expect(rejectionOf(request({ harness: null as unknown as RunRequestInput['harness'] }))).toMatchObject({ code: 'invalid_request', path: 'harness' });
    expect(rejectionOf(request({ harness: 'massively_parallel' as unknown as RunRequestInput['harness'] }))).toMatchObject({
      code: 'invalid_request',
      path: 'harness',
    });
    for (const input of [null, undefined, 'a topic', 7, []]) {
      expect(rejectionOf(invalid(input)), String(input)).toMatchObject({ code: 'invalid_request', path: '' });
    }
  });

  test('an unknown optimizeFor value is rejected', () => {
    for (const optimizeFor of ['cost', '', 'LATENCY', 'fast', 'balanced ', null]) {
      expect(rejectionOf(request({ optimizeFor: optimizeFor as string })), String(optimizeFor)).toMatchObject({
        code: 'invalid_request',
        path: 'optimizeFor',
      });
    }
  });

  test('a request without an owner is rejected', () => {
    for (const ownerId of ['', ' ', '\u200b', '\t\n']) {
      expect(rejectionOf(request(), policy(), ownerId), JSON.stringify(ownerId)).toMatchObject({ code: 'invalid_request', path: 'ownerId' });
    }
    for (const ownerId of [undefined, null]) {
      expect(admitRun(undefined as unknown as string, request(), policy(), identity()), String(ownerId)).toMatchObject({ success: false });
      expect(admitRun(ownerId as unknown as string, request(), policy(), identity()), String(ownerId)).toMatchObject({
        success: false,
        error: { code: 'invalid_request', path: 'ownerId' },
      });
    }
  });

  test('a reportWriterMode outside its set is rejected as an invalid request', () => {
    for (const reportWriterMode of ['frontier', 'DEFAULT', 'SOTA', 'sota ', '', null, 1]) {
      expect(rejectionOf(request({ harness: harness({ reportWriterMode }) })), String(reportWriterMode)).toMatchObject({
        code: 'invalid_request',
        path: 'harness.reportWriterMode',
      });
    }
  });

  const INVALID_NUMBERS: [string, unknown][] = [
    ['zero', 0],
    ['a negative number', -1],
    ['NaN', Number.NaN],
    ['an infinite number', Number.POSITIVE_INFINITY],
    ['a numeric string', '5'],
    ['null', null],
  ];

  for (const field of TUNING_FIELDS) {
    test.each(INVALID_NUMBERS)(`harness.${field} with %s is rejected`, (_name, value) => {
      expect(rejectionOf(request({ harness: harness({ [field]: value }) }))).toMatchObject({
        code: 'invalid_request',
        path: `harness.${field}`,
      });
    });
  }

  for (const field of TUNING_FIELDS.filter((name) => name !== 'maxCostUsd')) {
    test.each([
      ['a fraction', 1.5],
      ['a number above the safe range', 2 ** 53],
    ])(`harness.${field} with %s is rejected`, (_name, value) => {
      expect(rejectionOf(request({ harness: harness({ [field]: value }) }))).toMatchObject({
        code: 'invalid_request',
        path: `harness.${field}`,
      });
    });
  }

  test('a positive fraction is accepted for the cost limit only', () => {
    expect(admit(request({ harness: harness({ maxCostUsd: 0.25 }) })).configuration.limits.maxCostUsd).toBe(0.25);
    expect(rejectionOf(request({ harness: harness({ maxBranches: 1.5 }) }))).toMatchObject({ code: 'invalid_request', path: 'harness.maxBranches' });
  });

  test('each tuning field accepts a positive value', () => {
    const run = admit(
      request({
        harness: harness({
          maxBranches: 1,
          maxSearchRequests: 1,
          researchDeadlineMs: 5_000,
          maxCostUsd: 0.25,
          maxWallClockMs: 30_000,
        }),
      }),
    );
    expect(run.request.limits).toEqual({
      maxBranches: 1,
      maxSearchRequests: 1,
      researchDeadlineMs: 5_000,
      maxCostUsd: 0.25,
      maxWallClockMs: 30_000,
    });
    expect(run.configuration.limits).toEqual({
      maxBranches: 1,
      maxSearchRequests: 1,
      researchDeadlineMs: 5_000,
      maxCostUsd: 0.25,
      maxWallClockMs: 30_000,
      maxSearchRoundsPerBranch: 2,
    });
  });

  test('a rejected admission has an error and no run', () => {
    const result = admitRun(OWNER, request({ topic: '' }), policy(), identity());
    expect(result.success).toBe(false);
    if (result.success) return;
    expect('run' in result).toBe(false);
    expect(Object.keys(result.error).sort()).toEqual(['code', 'message', 'path']);
    expect(result.error.message.length).toBeGreaterThan(0);
    expect(rejectionOf(request({ harness: harness({ maxCostUsd: 0.01 }) }))).toMatchObject({
      code: 'limits_below_minimum',
      path: 'harness.maxCostUsd',
      minimum: 0.066,
    });
  });

  test('the checks run in a fixed order: size, mode, request fields, writer, limits', () => {
    const broken = invalid({ topic: 'x'.repeat(5_000), depth: 'standard', harness: { type: 'auto', reportWriterMode: 'frontier', maxCostUsd: 0.01 } });
    const step = (patch: Record<string, unknown>): RunRequestInput => ({ ...broken, ...patch }) as RunRequestInput;
    const deep = (tuning: Record<string, unknown> = {}) => step({ topic: TOPIC, depth: 'deep', harness: harness({ reportWriterMode: 'sota', ...tuning }) });
    const at = (input: RunRequestInput): AdmissionError => rejectionOf(input, policy({ frontier: null }));

    expect(at(broken)).toMatchObject({ code: 'request_too_large', path: 'topic' });
    expect(at(step({ topic: TOPIC }))).toMatchObject({ code: 'unknown_mode', path: 'depth' });
    expect(at(step({ topic: TOPIC, depth: 'deep' }))).toMatchObject({ code: 'unknown_mode', path: 'harness.type' });
    expect(at(step({ topic: TOPIC, depth: 'deep', optimizeFor: 'cost', harness: harness({}) }))).toMatchObject({ code: 'invalid_request', path: 'optimizeFor' });
    expect(at(deep({ reportWriterMode: 'frontier', maxCostUsd: -1 }))).toMatchObject({ code: 'invalid_request', path: 'harness.reportWriterMode' });
    expect(at(deep({ maxCostUsd: -1 }))).toMatchObject({ code: 'invalid_request', path: 'harness.maxCostUsd' });
    expect(at(deep())).toMatchObject({ code: 'writer_mode_unavailable', path: 'harness.reportWriterMode' });
    // The cost comes before the wall clock, and the wall clock comes before the research deadline.
    expect(rejectionOf(deep({ maxCostUsd: 0.01, maxWallClockMs: 1_000, researchDeadlineMs: 1 }))).toMatchObject({
      code: 'limits_below_minimum',
      path: 'harness.maxCostUsd',
    });
    expect(rejectionOf(deep({ maxCostUsd: 0.5, maxWallClockMs: 1_000, researchDeadlineMs: 1 }))).toMatchObject({
      code: 'limits_below_minimum',
      path: 'harness.maxWallClockMs',
    });
    expect(rejectionOf(deep({ maxCostUsd: 0.5, maxWallClockMs: 43_000, researchDeadlineMs: 2_000 }))).toMatchObject({
      code: 'limits_below_minimum',
      path: 'harness.researchDeadlineMs',
    });
    expect(admit(deep({ maxCostUsd: 0.5, maxWallClockMs: 43_000 })).configuration.limits.researchDeadlineMs).toBe(3_000);
  });
});

describe('report writer mode: acceptance 3', () => {
  test('an omitted reportWriterMode and the value default select the research model', () => {
    for (const reportWriterMode of [undefined, 'default']) {
      const run = admit(request({ harness: harness({ reportWriterMode }) }));
      expect(run.request.reportWriterMode).toBe('default');
      expect(run.configuration.writer).toEqual({ mode: 'default', ...RESEARCH });
    }
  });

  test('sota selects the frontier writer with its model version', () => {
    const run = admit(request({ harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }));
    expect(run.request.reportWriterMode).toBe('sota');
    expect(run.configuration.writer).toEqual({ mode: 'sota', ...FRONTIER });
    expect(run.configuration.research).toEqual(RESEARCH);
  });

  test.each([
    ['the policy does not list sota', { writerModes: ['default'] }],
    ['the deployment has no frontier writer', { frontier: null }],
  ] as const)('sota is rejected with writer_mode_unavailable when %s', (_name, patch) => {
    const policy_ = policy(patch);
    const rejected = rejectionOf(request({ harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }), policy_);
    expect(rejected).toMatchObject({ code: 'writer_mode_unavailable', path: 'harness.reportWriterMode' });
    expect(rejected.message).toContain('Available modes: default.');
    // The default writer still works.
    expect(admit(request(), policy_).configuration.writer.mode).toBe('default');
  });

  test('a mode that the policy does not list is not offered, even when it is default', () => {
    const noWriters = policy({ writerModes: [] });
    expect(rejectionOf(request(), noWriters)).toMatchObject({ code: 'writer_mode_unavailable', path: 'harness.reportWriterMode' });
    expect(offeredWriterModes(noWriters)).toEqual([]);
    expect(offeredWriterModes(policy())).toEqual(['default', 'sota']);
    expect(offeredWriterModes(policy({ frontier: null }))).toEqual(['default']);
    expect(offeredWriterModes(policy({ writerModes: ['sota'] }))).toEqual(['sota']);
  });

  test('resolveWriter gives the model of a mode that the deployment offers, and null for the others', () => {
    expect(resolveWriter(policy(), 'default')).toEqual(RESEARCH);
    expect(resolveWriter(policy(), 'sota')).toEqual(FRONTIER);
    expect(resolveWriter(policy({ writerModes: ['default'] }), 'sota')).toBeNull();
    expect(resolveWriter(policy({ frontier: null }), 'sota')).toBeNull();
  });

  test('the writer modes of the contract are default and sota', () => {
    expect([...REPORT_WRITER_MODES].sort()).toEqual(['default', 'sota']);
  });
});

describe('limits: acceptance 3 and acceptance 4', () => {
  // The least cost and wall-clock of each mode with each writer.
  // The reserve of the default writer is the reservation of its call at the budgets of the preset, in a thousandth of
  // a dollar: Fast (15,000 + 4,000) x 0.99 + 12,288 x 1.49 = 37,120 micro-USD, and Deep (50,000 + 4,000) x 0.99 +
  // 12,288 x 1.49 = 71,770 micro-USD.
  const LEAST_COST: Record<ResearchMode, Record<ReportWriterMode, number>> = {
    fast: { default: 0.066, sota: 0.133 },
    deep: { default: 0.118, sota: 0.256 },
  };
  const LEAST_WALL_CLOCK: Record<ResearchMode, number> = { fast: 20_000, deep: 43_000 };

  test('the least limits are the minimum work plus the finalization reserve', () => {
    for (const mode of MODES) {
      for (const writer of WRITERS) {
        expect(minimumLimits(resolvePreset(policy(), mode), writer), `${mode} ${writer}`).toEqual({
          maxCostUsd: LEAST_COST[mode][writer],
          maxWallClockMs: LEAST_WALL_CLOCK[mode],
        });
      }
      const preset = RESEARCH_MODE_PRESETS[mode];
      for (const writer of WRITERS) {
        const sum = preset.minimumResearchCostUsd + (writer === 'sota' ? preset.sotaCostUsd : defaultWriterCostUsd(preset.tuning)) + preset.verificationCostUsd;
        expect(LEAST_COST[mode][writer], `${mode} ${writer}`).toBeCloseTo(sum, 9);
      }
      expect(LEAST_WALL_CLOCK[mode]).toBe(preset.minimumResearchMs + preset.tuning.synthesisVerificationMs);
    }
  });

  test('the least limit of cost is exact under ceilings of the policy: 0.1 + 0.2 + 0.3 is 0.6, and a request at that limit is accepted', () => {
    // The addition of the three decimals gives 0.6000000000000001. The domain adds the costs in micro-dollars. The
    // ceiling of the cost is above the least limit, so the limit of the request stays the value of the request.
    // (179,000 + 4,000) x 0.99 + 12,288 x 1.49 = 199,480 micro-USD, and the reserve of the writer rounds up to 0.2.
    const ceilings = { fast: { maxCostUsd: 1, minimumResearchCostUsd: 0.1, verificationCostUsd: 0.3 } };
    const tuned = policy({ ceilings, tuning: { fast: { writerContextBudget: 179_000 } } });
    expect(minimumLimits(resolvePreset(tuned, 'fast'), 'default').maxCostUsd).toBe(0.6);
    const input = (maxCostUsd: number) => request({ depth: mapResearchModeToDepth('fast'), harness: harness({ maxCostUsd }) });
    expect(admit(input(0.6), tuned).configuration.limits.maxCostUsd).toBe(0.6);
    expect(rejectionOf(input(0.599_999), tuned)).toMatchObject({
      code: 'limits_below_minimum', path: 'harness.maxCostUsd', minimum: 0.6,
    });
  });

  describe.each(MODES)('with the %s preset', (mode) => {
    const depth = mapResearchModeToDepth(mode);
    const preset = RESEARCH_MODE_PRESETS[mode];
    const input = (tuning: Record<string, unknown> = {}) => request({ depth, harness: harness(tuning) });

    test.each(WRITERS)('a cost limit below the least limit of the %s writer is rejected, and the least limit is accepted', (writer) => {
      const least = LEAST_COST[mode][writer];
      const below = rejectionOf(input({ reportWriterMode: writer, maxCostUsd: least - 0.000_001 }));
      expect(below).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxCostUsd', minimum: least });
      expect(below.message).toContain(`At least ${least} USD`);
      const accepted = admit(input({ reportWriterMode: writer, maxCostUsd: least }));
      expect(accepted.configuration.limits.maxCostUsd).toBe(least);
      expect(accepted.configuration.writer.mode).toBe(writer);
    });

    test('a cost limit that cannot cover the minimum work and the finalization reserve is rejected', () => {
      for (const maxCostUsd of [0.000_000_001, 0.01, 0.02]) {
        expect(rejectionOf(input({ maxCostUsd })), String(maxCostUsd)).toMatchObject({
          code: 'limits_below_minimum',
          path: 'harness.maxCostUsd',
          minimum: LEAST_COST[mode].default,
        });
      }
    });

    test('a wall-clock limit below the least limit is rejected, and the least limit is accepted', () => {
      const least = LEAST_WALL_CLOCK[mode];
      for (const maxWallClockMs of [1, 999, least - 1]) {
        const rejected = rejectionOf(input({ maxWallClockMs }));
        expect(rejected, String(maxWallClockMs)).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxWallClockMs', minimum: least });
        expect(rejected.message, String(maxWallClockMs)).toContain(`At least ${least} ms`);
      }
      expect(admit(input({ maxWallClockMs: least })).configuration.limits.maxWallClockMs).toBe(least);
    });

    test('a research deadline below the minimum research time is rejected, and the minimum is accepted', () => {
      const least = preset.minimumResearchMs;
      const rejected = rejectionOf(input({ researchDeadlineMs: least - 1 }));
      expect(rejected).toMatchObject({ code: 'limits_below_minimum', path: 'harness.researchDeadlineMs', minimum: least });
      expect(admit(input({ researchDeadlineMs: least })).configuration.limits.researchDeadlineMs).toBe(least);
      expect(admit(input({ researchDeadlineMs: preset.evidenceDeadlineMs + 1 })).configuration.limits.researchDeadlineMs).toBe(preset.evidenceDeadlineMs);
    });

    test('the research deadline leaves the reserve for synthesis and verification inside the wall clock', () => {
      const reserve = preset.tuning.synthesisVerificationMs;
      const cases: [number, number][] = [
        [LEAST_WALL_CLOCK[mode], preset.minimumResearchMs],
        [LEAST_WALL_CLOCK[mode] + 1, preset.minimumResearchMs + 1],
        [LEAST_WALL_CLOCK[mode] + 10_000, Math.min(preset.evidenceDeadlineMs, preset.minimumResearchMs + 10_000)],
        [reserve + preset.evidenceDeadlineMs, preset.evidenceDeadlineMs],
        [preset.maxWallClockMs, preset.evidenceDeadlineMs],
      ];
      for (const [maxWallClockMs, researchDeadlineMs] of cases) {
        const limits = admit(input({ maxWallClockMs })).configuration.limits;
        expect(limits, `wall clock ${maxWallClockMs}`).toMatchObject({ maxWallClockMs, researchDeadlineMs });
        expect(maxWallClockMs - limits.researchDeadlineMs, `wall clock ${maxWallClockMs}`).toBeGreaterThanOrEqual(reserve);
      }
    });

    test('a client limit only lowers the preset', () => {
      const ceiling: Record<keyof RunLimits, number> = {
        maxBranches: preset.maxBranches,
        maxSearchRequests: preset.maxSearchRequests,
        researchDeadlineMs: preset.evidenceDeadlineMs,
        maxCostUsd: preset.maxCostUsd,
        maxWallClockMs: preset.maxWallClockMs,
      };
      for (const field of TUNING_FIELDS) {
        const withLimit = (value: number) => admit(input({ [field]: value })).configuration.limits[field];
        expect(withLimit(ceiling[field] / 2), `${field}: a lower client value`).toBe(ceiling[field] / 2);
        expect(withLimit(ceiling[field]), `${field}: a client value that is equal to the preset`).toBe(ceiling[field]);
        expect(withLimit(ceiling[field] * 2), `${field}: a higher client value`).toBe(ceiling[field]);
      }
    });

    test('a request without tuning values gets the limits of the preset', () => {
      expect(admit(request({ depth })).configuration.limits).toEqual({
        maxBranches: preset.maxBranches,
        maxSearchRequests: preset.maxSearchRequests,
        researchDeadlineMs: preset.evidenceDeadlineMs,
        maxCostUsd: preset.maxCostUsd,
        maxWallClockMs: preset.maxWallClockMs,
        maxSearchRoundsPerBranch: preset.maxSearchRoundsPerBranch,
      });
    });
  });

  test('the search rounds per branch are the value of the preset, and a client cannot change them', () => {
    expect(admit(request()).configuration.limits.maxSearchRoundsPerBranch).toBe(2);
    expect(admit(request({ depth: 'deep' })).configuration.limits.maxSearchRoundsPerBranch).toBe(3);
    const ignored = admit(request({ harness: harness({ maxSearchRoundsPerBranch: 99 }) })).configuration.limits;
    expect(ignored.maxSearchRoundsPerBranch).toBe(2);
  });

  test('the SOTA writer needs a larger cost limit than the default writer', () => {
    const withWriter = (writer: ReportWriterMode) => (maxCostUsd: number) =>
      request({ depth: 'deep', harness: { type: 'massively_parallel', reportWriterMode: writer, maxCostUsd } });
    expect(rejectionOf(withWriter('sota')(0.15))).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxCostUsd', minimum: 0.256 });
    expect(admit(withWriter('default')(0.15)).configuration.limits.maxCostUsd).toBe(0.15);
    expect(admit(withWriter('sota')(0.256)).configuration.limits.maxCostUsd).toBe(0.256);
  });

  test('the cost limit compares in micro-dollars, so that the least limit passes', () => {
    expect(admit(request({ harness: harness({ maxCostUsd: 0.065_999_6 }) })).configuration.limits.maxCostUsd).toBe(0.065_999_6);
    expect(rejectionOf(request({ harness: harness({ maxCostUsd: 0.065_999_4 }) }))).toMatchObject({ code: 'limits_below_minimum' });
  });

  test('the limits of the policy are the ceiling of a run', () => {
    const capped = policy({ ceilings: { fast: { maxCostUsd: 0.2, maxWallClockMs: 30_000, evidenceDeadlineMs: 5_000 } } });
    expect(admit(request(), capped).configuration.limits).toEqual({
      maxBranches: 16,
      maxSearchRequests: 24,
      researchDeadlineMs: 5_000,
      maxCostUsd: 0.2,
      maxWallClockMs: 30_000,
      maxSearchRoundsPerBranch: 2,
    });
    const lowered = admit(request({ harness: { type: 'massively_parallel', maxCostUsd: 0.15, maxWallClockMs: 25_000, researchDeadlineMs: 4_000 } }), capped);
    expect(lowered.configuration.limits).toMatchObject({ maxCostUsd: 0.15, maxWallClockMs: 25_000, researchDeadlineMs: 4_000 });
    // The other mode keeps the values of spec.md §2.4.
    expect(admit(request({ depth: 'deep' }), capped).configuration.limits.maxCostUsd).toBe(1.5);
  });

  test('a ceiling of the policy that cannot cover the minimum work rejects each request of the mode', () => {
    const tooLow = policy({ ceilings: { fast: { maxCostUsd: 0.02 } } });
    expect(rejectionOf(request(), tooLow)).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxCostUsd', minimum: 0.066 });
    const tooShort = policy({ ceilings: { deep: { evidenceDeadlineMs: 2_000 } } });
    expect(rejectionOf(request({ depth: 'deep' }), tooShort)).toMatchObject({
      code: 'limits_below_minimum',
      path: 'harness.researchDeadlineMs',
      minimum: 3_000,
    });
  });
});

describe('the reserve of the sota writer on a model whose price the build knows', () => {
  const SONNET = { provider: 'anthropic', model: 'claude-sonnet-5-5' };
  const OPUS = { provider: 'anthropic', model: 'claude-opus-5-5' };
  const sotaRequest = (mode: ResearchMode): RunRequestInput =>
    request({ depth: mapResearchModeToDepth(mode), harness: { type: 'massively_parallel', reportWriterMode: 'sota' } });
  // The ceiling of the cost of Fast does not cover Opus 5.5, so the deployment raises it.
  const RAISED = { fast: { maxCostUsd: 0.6 } };

  test('the reserve is the reservation of the call of the writer at the prices of the model, and it sets the least limit of cost', () => {
    // [the mode, the model, the reserve of the writer, the least limit of cost]
    // Fast reserves ceil((15,000 + 4,000) x 1.5) = 28,500 input tokens and 12,288 output tokens. Deep reserves
    // ceil((50,000 + 4,000) x 1.5) = 81,000 input tokens.
    //   Sonnet 5.5 at $2 and $10 for a million tokens: Fast 57,000 + 122,880 = 179,880 micro-USD, Deep 162,000 +
    //   122,880 = 284,880 micro-USD.
    //   Opus 5.5 at $4 and $20 for a million tokens: Fast 114,000 + 245,760 = 359,760 micro-USD, Deep 324,000 +
    //   245,760 = 569,760 micro-USD.
    // The least limit of cost adds the minimum of the research ($0.01) and the reserve of the verification (Fast
    // $0.018, Deep $0.036).
    const cases = [
      ['fast', SONNET, 0.180, 0.208],
      ['fast', OPUS, 0.360, 0.388],
      ['deep', SONNET, 0.285, 0.331],
      ['deep', OPUS, 0.570, 0.616],
    ] as const;
    for (const [mode, frontier, reserve, least] of cases) {
      const run = admit(sotaRequest(mode), policy({ frontier, ceilings: RAISED }));
      expect([run.configuration.writer, finalizationReserveOf(run).writerCostUsd], `${mode} ${frontier.model}`).toEqual([{ mode: 'sota', provider: 'anthropic', model: frontier.model }, reserve]);
      expect(minimumLimits(RESEARCH_MODE_PRESETS[mode], 'sota', frontier), `${mode} ${frontier.model}`).toEqual({ maxCostUsd: least, maxWallClockMs: RESEARCH_MODE_PRESETS[mode].minimumResearchMs + RESEARCH_MODE_PRESETS[mode].tuning.synthesisVerificationMs });
      expect(frontierWriterCostUsd(tuningOf(run), ANTHROPIC_MODEL_PRICES[frontier.model]), `${mode} ${frontier.model}`).toBe(reserve);
    }
    // A model whose price the build does not know keeps the estimate of the preset.
    expect(frontierModelPrices(FRONTIER)).toBeUndefined();
    expect(finalizationReserveOf(admit(sotaRequest('fast'))).writerCostUsd).toBe(RESEARCH_MODE_PRESETS.fast.sotaCostUsd);
    // The table has the price of each model of its keys.
    for (const [model, prices] of Object.entries(ANTHROPIC_MODEL_PRICES)) {
      expect(Object.isFrozen(prices), model).toBe(true);
      expect(frontierModelPrices({ provider: 'anthropic', model }), model).toBe(prices);
    }
  });

  test('the configuration guide states the prices of each model of the table and the least limit of cost of each mode', () => {
    const readme = readFileSync(resolve(import.meta.dir, '..', 'docs', 'configuration.md'), 'utf8');
    // A row of the table names one or more models, its two prices for a million tokens, and the least limit of Fast and of Deep.
    const rows = readme.split('\n').filter((line) => line.startsWith('| `claude-'));
    const stated = rows.flatMap((row) => {
      const [models, input, output, fast, deep] = row.split('|').slice(1, -1).map((cell) => cell.trim());
      return (models?.match(/`[^`]+`/g) ?? []).map((name) => ({ model: name.slice(1, -1), input: Number(input?.slice(1)), output: Number(output?.slice(1)), fast: Number(fast?.slice(1)), deep: Number(deep?.slice(1)) }));
    });
    expect(stated.map(({ model }) => model).sort()).toEqual(Object.keys(ANTHROPIC_MODEL_PRICES).sort());
    for (const { model, input, output, fast, deep } of stated) {
      const frontier = { provider: 'anthropic', model };
      expect(ANTHROPIC_MODEL_PRICES[model], model).toEqual({ input: Math.round(input * 1_000_000), output: Math.round(output * 1_000_000) });
      expect([minimumLimits(RESEARCH_MODE_PRESETS.fast, 'sota', frontier).maxCostUsd, minimumLimits(RESEARCH_MODE_PRESETS.deep, 'sota', frontier).maxCostUsd], model).toEqual([fast, deep]);
    }
    // With the cost limits of the presets, Fast admits the models of the table up to Sonnet 4.6, and Deep admits each one.
    const admitted = (mode: ResearchMode, model: string) => minimumLimits(RESEARCH_MODE_PRESETS[mode], 'sota', { provider: 'anthropic', model }).maxCostUsd <= RESEARCH_MODE_PRESETS[mode].maxCostUsd;
    expect(stated.filter(({ model }) => admitted('fast', model)).map(({ model }) => model).sort()).toEqual(['claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-5']);
    expect(stated.every(({ model }) => admitted('deep', model))).toBe(true);
  });

  test('the reserve covers the reservation that the adapter of Anthropic makes for a request whose evidence fills the budget of its context', () => {
    for (const mode of MODES) {
      for (const [model, prices] of Object.entries(ANTHROPIC_MODEL_PRICES)) {
        const { tuning } = RESEARCH_MODE_PRESETS[mode];
        // The context of a writer counts one token for three characters. The estimate of the adapter of Anthropic counts
        // one token for two ASCII characters, so the adapter reserves more input tokens than the context counts.
        const messages = [
          { role: 'system' as const, content: WRITER_SYSTEM },
          { role: 'user' as const, content: `${'x'.repeat(tuning.writerContextBudget * 3)}\n${writerTask(mode)}` },
        ];
        const reservation = anthropicReservationOf(anthropicPromptTokensOf(messages), WRITER_BUDGETS[mode].maxCompletionTokens, prices);
        // A run seals the same reserve (`finalizationReserveOf`).
        expect(frontierWriterCostUsd(tuning, prices) * 1_000_000, `${mode} ${model}`).toBeGreaterThanOrEqual(reservation.costMicroUsd);
      }
    }
  });

  test('the reserve grows with the budgets of the writer, and the least limit of cost grows with it', () => {
    const tuned = policy({ frontier: SONNET, ceilings: RAISED, tuning: { fast: { writerContextBudget: 30_000, writerCompletionBudget: 24_576 } } });
    const plain = admit(sotaRequest('fast'), policy({ frontier: SONNET, ceilings: RAISED }));
    const wider = admit(sotaRequest('fast'), tuned);
    expect(finalizationReserveOf(wider).writerCostUsd).toBeGreaterThan(finalizationReserveOf(plain).writerCostUsd);
    expect(finalizationReserveOf(wider).writerCostUsd).toBe(frontierWriterCostUsd(tuningOf(wider), ANTHROPIC_MODEL_PRICES[SONNET.model]));
    expect(minimumLimits(resolvePreset(tuned, 'fast'), 'sota', SONNET).maxCostUsd).toBeGreaterThan(minimumLimits(RESEARCH_MODE_PRESETS.fast, 'sota', SONNET).maxCostUsd);
  });

  test('a Fast run with Opus 5.5 as its sota writer needs a cost limit above the ceiling of the preset', () => {
    // The least limit of Fast with Opus 5.5 is above the ceiling of the preset, so the deployment must raise the ceiling.
    expect(rejectionOf(sotaRequest('fast'), policy({ frontier: OPUS }))).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxCostUsd', minimum: 0.388 });
    const raised = policy({ frontier: OPUS, ceilings: { fast: { maxCostUsd: 0.6 } } });
    expect(admit(sotaRequest('fast'), raised).configuration.limits.maxCostUsd).toBe(0.6);
    expect(rejectionOf(sotaRequest('fast'), policy({ frontier: OPUS, ceilings: { fast: { maxCostUsd: 0.387 } } }))).toMatchObject({ code: 'limits_below_minimum', path: 'harness.maxCostUsd', minimum: 0.388 });
    // The ceiling of Deep admits the model.
    expect(admit(sotaRequest('deep'), policy({ frontier: OPUS })).configuration.limits.maxCostUsd).toBe(RESEARCH_MODE_PRESETS.deep.maxCostUsd);
    // A request that states its own cost limit states one at or above the least limit.
    const stated = (maxCostUsd: number) => request({ depth: 'quick', harness: harness({ reportWriterMode: 'sota', maxCostUsd }) });
    expect(admit(stated(0.388), policy({ frontier: OPUS, ceilings: { fast: { maxCostUsd: 0.6 } } })).configuration.limits.maxCostUsd).toBe(0.388);
  });
});

describe('the reserve of the report: acceptance 2 and acceptance 4', () => {
  test('the deadline of the research leaves the time of synthesis and verification inside the wall clock of the run', () => {
    for (const mode of MODES) {
      const preset = RESEARCH_MODE_PRESETS[mode];
      const depth = mapResearchModeToDepth(mode);
      const least = preset.minimumResearchMs + preset.tuning.synthesisVerificationMs;
      const clocks = [least, Math.floor((least + preset.maxWallClockMs) / 2), preset.maxWallClockMs];
      for (const maxWallClockMs of clocks) {
        const run = admit(request({ depth, harness: harness({ maxWallClockMs }) }));
        const created = Date.parse(run.createdAt);
        const { researchDeadlineMs } = run.configuration.limits;
        const final = finalizationDeadlineOf(run);
        const label = `${mode} with a wall clock of ${maxWallClockMs} ms`;
        // The report is final when a synthesis that starts at the deadline of the research ends. That time is inside
        // the wall clock of the run, and the verification has one fifth of it after the drafting.
        expect(final, label).toBe(created + researchDeadlineMs + preset.tuning.synthesisVerificationMs);
        expect(final - created, label).toBeLessThanOrEqual(maxWallClockMs);
        expect(final - synthesisDeadlineOf(run), label).toBe(Math.round(preset.tuning.synthesisVerificationMs / 5));
      }
    }
  });

  test('the deadlines follow the start of the synthesis, and a late start has the time that is left', () => {
    const run = admit();
    const created = Date.parse(run.createdAt);
    const { researchDeadlineMs } = run.configuration.limits;
    expect(finalizationReserveOf(run)).toEqual({ totalMs: 17_000, verificationMs: 3_400, writerCostUsd: 0.038, verificationCostUsd: 0.018 });
    const sota = { ...run, configuration: { ...run.configuration, writer: { ...run.configuration.writer, mode: 'sota' as const } } };
    expect(finalizationReserveOf(sota).writerCostUsd).toBe(0.105);
    // The synthesis starts 1,000 ms after the creation of the run.
    expect([synthesisDeadlineOf(run, created + 1_000), finalizationDeadlineOf(run, created + 1_000)]).toEqual([created + 14_600, created + 18_000]);
    // The synthesis starts after the deadline of the research. It then has the time that is left there.
    const late = [synthesisDeadlineOf(run, created + 30_000), finalizationDeadlineOf(run, created + 30_000)];
    expect(late).toEqual([created + researchDeadlineMs + 13_600, created + researchDeadlineMs + 17_000]);
    // Without the time of the start, the synthesis starts when the research ends at its deadline.
    expect(finalizationDeadlineOf(run)).toBe(created + researchDeadlineMs + 17_000);
  });
});

describe('optimizeFor: acceptance 5', () => {
  test('optimizeFor is balanced when the request omits it', () => {
    expect(admit(request()).request.optimizeFor).toBe('balanced');
    const omitted = admitRun(OWNER, invalid({ topic: TOPIC, depth: 'quick', harness: { type: 'massively_parallel' } }), policy(), identity());
    expect(omitted.success && omitted.run.request.optimizeFor).toBe('balanced');
    const nulled = admitRun(OWNER, request({ optimizeFor: undefined }), policy(), identity());
    expect(nulled.success && nulled.run.request.optimizeFor).toBe('balanced');
  });

  test.each(OPTIMIZE_FOR)('optimizeFor keeps the value %s of the contract', (optimizeFor) => {
    expect(admit(request({ optimizeFor })).request.optimizeFor).toBe(optimizeFor);
  });

  test('the contract and the domain have the same three values', () => {
    expect([...OPTIMIZE_FOR].sort()).toEqual(['balanced', 'latency', 'quality']);
    expect(OPTIMIZE_FOR.map((optimizeFor) => admit(request({ optimizeFor })).request.optimizeFor)).toEqual([...OPTIMIZE_FOR]);
  });
});

describe('configuration snapshot: acceptance 7', () => {
  test('the run stores the resolved provider, model, writer mode, limits, calibration settings and tuning values', () => {
    const run = admit(request({ depth: 'deep', harness: { type: 'massively_parallel', reportWriterMode: 'sota', maxBranches: 8 } }));
    expect(run.configuration).toEqual({
      research: { provider: 'cerebras', model: 'qwen-3.8-27b' },
      writer: { mode: 'sota', provider: 'frontier-provider', model: 'frontier-model', version: '2026-11' },
      limits: {
        maxBranches: 8,
        maxSearchRequests: 100,
        researchDeadlineMs: 20_000,
        maxCostUsd: 1.5,
        maxWallClockMs: 120_000,
        maxSearchRoundsPerBranch: 3,
      },
      calibration: {
        providerId: 'jev',
        modelId: 'jev-1',
        version: 'cal-2026-11-28',
        thresholds: { relevance: 0.7, support: 0.8 },
      },
      tuning: RESEARCH_MODE_PRESETS.deep.tuning,
    });
    expect(Object.keys(run.configuration).sort()).toEqual(['calibration', 'limits', 'research', 'tuning', 'writer']);
  });

  test('the configuration is sealed on each level', () => {
    const { configuration } = admit();
    for (const part of [configuration, configuration.research, configuration.writer, configuration.limits, configuration.calibration, configuration.calibration.thresholds]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(() => {
      (configuration.limits as unknown as { maxBranches: number }).maxBranches = 1;
    }).toThrow();
    expect(() => {
      (configuration.calibration.thresholds as unknown as Record<string, number>).relevance = 0;
    }).toThrow();
    expect(() => {
      (configuration.writer as unknown as { model: string }).model = 'another-model';
    }).toThrow();
    expect(configuration.limits.maxBranches).toBe(16);
    expect(configuration.calibration.thresholds.relevance).toBe(0.7);
    expect(configuration.writer.model).toBe(RESEARCH.model);
  });

  test('the request of the run is sealed', () => {
    const { request: stored } = admit(request({ harness: { type: 'massively_parallel', maxBranches: 2 } }));
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.limits)).toBe(true);
    expect(() => {
      (stored.limits as unknown as Record<string, number>).maxBranches = 99;
    }).toThrow();
    expect(stored.limits.maxBranches).toBe(2);
  });

  test('the configuration does not change when the policy changes after admission', () => {
    const mutable = policy();
    const run = admit(request({ harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }), mutable);
    expect(run.configuration.research).not.toBe(mutable.research);
    expect(run.configuration.writer).not.toBe(mutable.frontier);
    mutable.research.model = 'another-model';
    mutable.frontier!.model = 'another-frontier-model';
    mutable.calibration.version = 'cal-2027-01-01';
    (mutable.calibration.thresholds as Record<string, number>).relevance = 0.1;
    expect(run.configuration.research).toEqual(RESEARCH);
    expect(run.configuration.writer).toEqual({ mode: 'sota', ...FRONTIER });
    expect(run.configuration.calibration).toEqual(CALIBRATION);
  });

  test('the model version is stored when the provider reports one, and the key is absent otherwise', () => {
    const run = admit(request({ harness: { type: 'massively_parallel', reportWriterMode: 'sota' } }));
    expect('version' in run.configuration.writer).toBe(true);
    expect('version' in run.configuration.research).toBe(false);
    expect(Object.keys(run.configuration.research)).toEqual(['provider', 'model']);
    const versioned = admit(request(), policy({ research: { ...RESEARCH, version: '2026-11-20' } }));
    expect(versioned.configuration.research).toEqual({ ...RESEARCH, version: '2026-11-20' });
  });

  test('the configuration and the request stay the same object through each transition', () => {
    for (const status of STATUSES) {
      const queued = admit();
      const { configuration, request: stored } = queued;
      const run = PATHS[status].reduce((current, step) => advance(current, step), queued);
      expect(run.configuration, status).toBe(configuration);
      expect(run.request, status).toBe(stored);
    }
    const researching = runIn('researching');
    expect(requestFinalize(researching).configuration).toBe(researching.configuration);
  });

  test('the run keeps the limit values that the client sent, and only those', () => {
    expect(admit(request()).request.limits).toEqual({});
    expect(admit(request({ harness: { type: 'massively_parallel', maxCostUsd: 0.2, maxSearchRequests: 3 } })).request.limits).toEqual({
      maxCostUsd: 0.2,
      maxSearchRequests: 3,
    });
    expect(Object.keys(admit(request()).configuration.limits).sort()).toEqual([
      'maxBranches',
      'maxCostUsd',
      'maxSearchRequests',
      'maxSearchRoundsPerBranch',
      'maxWallClockMs',
      'researchDeadlineMs',
    ]);
  });
});

describe('stop reasons: acceptance 8', () => {
  // The stop conditions of spec.md §4.6 and §8.3, with their stable value.
  const CONDITIONS: [string, RunStopReason][] = [
    ['the coverage is adequate', 'sufficient'],
    ['more evidence is unlikely to change the answer', 'low_expected_value'],
    ['the time limit for evidence collection ended', 'deadline'],
    ['the spend limit ended', 'budget'],
    ['a client sent the finalize action', 'user_finalize'],
    ['a fallback produced the result', 'degraded'],
  ];

  test('each stop condition has one stable value', () => {
    expect(new Set(CONDITIONS.map(([, reason]) => reason)).size).toBe(CONDITIONS.length);
    for (const [condition, reason] of CONDITIONS) {
      expect(isRunStopReason(reason), condition).toBe(true);
      expect(RUN_STOP_REASONS.includes(reason), condition).toBe(true);
    }
  });

  test('the stop reasons of a run are the stable values of the specification', () => {
    expect([...RUN_STOP_REASONS]).toEqual(['sufficient', 'low_expected_value', 'deadline', 'budget', 'user_finalize', 'degraded']);
    // The contract publishes each stop reason of a run.
    expect([...STOP_REASONS]).toEqual([...RUN_STOP_REASONS]);
    const inSchema: string[] = [...STOP_REASONS];
    // The sort is on a copy: the API serves the document of its module, and the order of its values is a part of the contract.
    const inOpenapi: string[] = [...openapiDocument.components.schemas.StopReason.enum];
    expect(inSchema.sort()).toEqual(inOpenapi.sort());
  });

  test('a value outside the stop reasons is not a stop reason', () => {
    for (const value of ['cancelled', 'user_cancel', 'goal_met', 'SUFFICIENT', '', 'sufficient ', null, undefined, 0]) {
      expect(isRunStopReason(value), String(value)).toBe(false);
    }
  });

  test.each(CONDITIONS)('research stops because %s, and the stop reason stays on the run', (_condition, reason) => {
    const researching = runIn('researching');
    const result = stopResearch(researching, reason);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.run).toEqual({ ...researching, status: 'synthesizing', stopReason: reason });
    for (const path of [
      ['verifying', 'completed'],
      ['verifying', 'partial'],
      ['verifying', 'failed'],
      ['partial'],
      ['failed'],
    ] as RunLifecycleStatus[][]) {
      const run = path.reduce((current, status) => advance(current, status), result.run);
      expect(run.status, `${reason}: ${path.join(', ')}`).toBe(path[path.length - 1]);
      expect(run.stopReason, `${reason}: ${path.join(', ')}`).toBe(reason);
    }
  });

  test('a reason outside the stop reasons is rejected, and the run does not change', () => {
    const researching = runIn('researching');
    const before = structuredClone(researching);
    for (const reason of ['cancelled', 'goal_met', '', null, undefined]) {
      const result = stopResearch(researching, reason as RunStopReason);
      expect(result.success, String(reason)).toBe(false);
      if (!result.success) expect(result.error.code, String(reason)).toBe('invalid_stop_reason');
    }
    expect(researching).toEqual(before);
  });

  test('the stop reason is written once', () => {
    const stopped = advance(runIn('researching'), 'synthesizing');
    const same = stopResearch(stopped, 'sufficient');
    expect(same.success).toBe(true);
    if (same.success) expect(same.run).toBe(stopped);
    const other = stopResearch(stopped, 'deadline');
    expect(other.success).toBe(false);
    if (!other.success) expect(other.error.code).toBe('stop_reason_set');
    expect(stopped.stopReason).toBe('sufficient');
  });

  test('research cannot stop in a status that comes before research or after research', () => {
    for (const status of ['queued', 'verifying'] as const) {
      const run = runIn(status);
      const result = stopResearch(run, 'deadline');
      expect(result.success, status).toBe(false);
      if (!result.success) expect(result.error.code, status).toBe('illegal_transition');
      expect(run.status, status).toBe(status);
    }
    for (const status of TERMINAL) {
      const run = runIn(status);
      const result = stopResearch(run, 'deadline');
      expect(result.success, status).toBe(false);
      if (!result.success) expect(result.error.code, status).toBe('terminal_immutable');
    }
  });

  test('a run has a stop reason only after research stops with one', () => {
    for (const status of ['queued', 'researching', 'cancelled', 'failed'] as const) {
      expect('stopReason' in runIn(status), status).toBe(false);
    }
    for (const status of ['synthesizing', 'verifying', 'completed', 'partial'] as const) {
      expect(runIn(status).stopReason, status).toBe('sufficient');
    }
  });
});

describe('module boundary', () => {
  test('the run domain imports no outer layer and no module of a runtime', () => {
    const dir = resolve(import.meta.dir, '../src/research/runs');
    const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
    const imports = files.flatMap((file) =>
      [...readFileSync(join(dir, file), 'utf8').matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((match) => [file, match[1]] as const),
    );
    expect(files.sort()).toEqual(['admission.ts', 'fallback.ts', 'index.ts', 'intake.ts', 'lifecycle.ts', 'presets.ts', 'queries.ts', 'time-window.ts', 'types.ts']);
    expect(imports.length).toBeGreaterThanOrEqual(5);
    for (const [file, specifier] of imports) {
      const allowed = specifier === '../../service/validation/limits' || /^\.\/[a-z-]+$/.test(specifier);
      expect(allowed, `${file} imports ${specifier}`).toBe(true);
    }
  });
});
