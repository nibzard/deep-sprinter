import { CerebrasClient, compact, usageOf, type ChatBody, type ChatRecord } from "./cerebras";
import { BudgetGuard, addUsage, estimateReservation, reservationParts, worstCaseUsd, type TokenBucket, type Usage } from "./limits";
import { counts, distribution, sum, type Distribution } from "./stats";
import { TypesafeClient, type JevRecord } from "./typesafe";
import { EXTRACTION_SCHEMA, JEV_SHAPES, QWEN_MODEL, ROLES, extractionBody, extractionInput, object, type JevShape, type Obj, type Role } from "./workloads";
import { PROBES, type Probe, type ProbeGroup } from "./probes";
import { parseJson } from "./schema";

export type PhaseName = "capabilities" | "quota" | "throughput" | "modes" | "roles" | "overload" | "jev";
export const PHASES: PhaseName[] = ["capabilities", "quota", "throughput", "modes", "roles", "overload", "jev"];

export interface Sample extends ChatRecord {
  i: number;
  claims?: number;
  grounded?: number;
}

export interface ChatGroup {
  phase: string;
  key: string;
  concurrency: number;
  settings: Record<string, unknown>;
  requests: number;
  wallMs: number;
  peakInFlight: number;
  admissionWaits: { count: number; totalMs: number };
  quotaWaitMs: number;
  samples: Sample[];
}

export interface PhaseContext {
  cerebras: CerebrasClient;
  typesafe: TypesafeClient;
  usage: Usage;
  guard: BudgetGuard;
  bucket: TokenBucket | null;
  keepContent: boolean;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** The clock of the waits and of the quota phase, in milliseconds. The default is the clock of the machine. A test that moves time in `sleep` passes the clock of that time here. */
  now?: () => number;
}

export interface Plan {
  levels: number[];
  perLevel: number;
  samples: number;
  overloadRounds: number;
  jevSequential: number;
  jevRounds: number;
  throughput: { effort: string; maxTokens: number; temperature: number };
}

export const DEFAULT_PLAN: Plan = {
  levels: [4, 16, 32],
  perLevel: 64,
  samples: 12,
  overloadRounds: 8,
  jevSequential: 30,
  jevRounds: 2,
  throughput: { effort: "low", maxTokens: 1536, temperature: 0.2 },
};

const tinyBody = (): ChatBody => ({
  model: QWEN_MODEL,
  reasoning_effort: "none",
  max_completion_tokens: 16,
  messages: [{ role: "user", content: "Reply with the word ok." }],
});

const warmBody = (): ChatBody => ({
  model: QWEN_MODEL,
  reasoning_effort: "none",
  max_completion_tokens: 32,
  stream: true,
  stream_options: { include_usage: true },
  messages: [{ role: "user", content: "Count from 1 to 5." }],
});

export async function sendChat(
  ctx: PhaseContext,
  body: ChatBody,
  schema?: unknown,
  around?: (call: () => Promise<ChatRecord>) => Promise<ChatRecord>,
): Promise<{ rec: ChatRecord; waitMs: number }> {
  const parts = reservationParts(body);
  const reservation = parts.prompt + parts.completion;
  const usd = worstCaseUsd("qwen-3.8-27b", parts.prompt, parts.completion);
  ctx.guard.reserve(usd);
  try {
    let waitMs = 0;
    if (ctx.bucket) {
      waitMs = ctx.bucket.delayFor(reservation);
      while (waitMs > 0) {
        await ctx.sleep(waitMs);
        waitMs = ctx.bucket.delayFor(reservation);
      }
      ctx.bucket.take(reservation);
    }
    try {
      const call = () =>
        ctx.cerebras.chat(body, schema, (atHeaders) => {
          if (atHeaders.remainingTokensMinute !== undefined) ctx.bucket?.observe(atHeaders.remainingTokensMinute);
        });
      const rec = await (around ? around(call) : call());
      const usage = usageOf(rec);
      if (usage) addUsage(ctx.usage, { qwen: usage, qwenRequests: 1 });
      ctx.bucket?.settle(reservation, usage ? usage.promptTokens + usage.completionTokens : 0);
      return { rec, waitMs };
    } catch (e) {
      ctx.bucket?.settle(reservation, 0);
      throw e;
    }
  } finally {
    ctx.guard.release(usd);
  }
}

export interface QuotaWait {
  waitMs: number;
  limitTokensMinute?: number;
  samples: { atMs: number; remaining: number }[];
}

export async function waitForQuota(ctx: PhaseContext, minAvailable: number, pollMs = 5_000, maxMs = 120_000): Promise<QuotaWait> {
  const now = ctx.now ?? (() => performance.now());
  const start = now();
  const samples: QuotaWait["samples"] = [];
  let limit: number | undefined;
  for (;;) {
    const { rec } = await sendChat(ctx, tinyBody());
    const reported = Number(rec.rateLimit?.["x-ratelimit-limit-tokens-minute"]);
    if (Number.isFinite(reported)) limit = reported;
    const remaining = rec.remainingTokensMinute ?? Infinity;
    samples.push({ atMs: Math.round(now() - start), remaining });
    if (remaining >= minAvailable || now() - start > maxMs) {
      ctx.bucket?.reset(remaining);
      return { waitMs: Math.round(now() - start), limitTokensMinute: limit, samples };
    }
    // The documentation describes a bucket that refills evenly over one minute. A small deficit needs a short sleep only.
    const refillMs = ((minAvailable - remaining) / (limit && limit > 0 ? limit : 150_000)) * 60_000;
    await ctx.sleep(Math.max(250, Math.min(pollMs, refillMs)));
  }
}

export async function warmUp(ctx: PhaseContext, concurrency: number): Promise<void> {
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let i = 0; i < 2; i++) await sendChat(ctx, warmBody());
  }));
}

interface GroupSpec {
  phase: string;
  key: string;
  concurrency: number;
  requests: number;
  settings: Record<string, unknown>;
  build: (i: number) => { body: ChatBody; schema?: unknown; note?: (rec: ChatRecord) => Partial<Sample> };
}

export async function runGroup(ctx: PhaseContext, spec: GroupSpec): Promise<ChatGroup> {
  const { concurrency, requests } = spec;
  const samples: Sample[] = [];
  const admissionWaits = { count: 0, totalMs: 0 };
  let next = 0;
  let inFlight = 0;
  let peak = 0;
  let stopped: string | undefined;
  const start = performance.now();

  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= requests) return;
      if (stopped !== undefined) {
        samples.push({ i, error: `not dispatched: ${stopped}` });
        return;
      }
      const task = spec.build(i);
      let sent: { rec: ChatRecord; waitMs: number };
      try {
        sent = await sendChat(ctx, task.body, task.schema, async (call) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          try {
            return await call();
          } finally {
            inFlight--;
          }
        });
      } catch (e) {
        stopped = e instanceof Error ? e.message : String(e);
        samples.push({ i, error: `not dispatched: ${stopped}` });
        return;
      }
      admissionWaits.totalMs += sent.waitMs;
      if (sent.waitMs > 0) admissionWaits.count++;
      samples.push({ i, ...compact(sent.rec, ctx.keepContent && !sent.rec.valid), ...task.note?.(sent.rec) });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  samples.sort((a, b) => a.i - b.i);
  if (stopped) ctx.log(`  stopped early: ${stopped}`);
  return {
    phase: spec.phase,
    key: spec.key,
    concurrency,
    settings: spec.settings,
    requests,
    wallMs: Math.round(performance.now() - start),
    peakInFlight: peak,
    admissionWaits: { count: admissionWaits.count, totalMs: Math.round(admissionWaits.totalMs) },
    quotaWaitMs: 0,
    samples,
  };
}

const grounding = (i: number, rec: ChatRecord): Partial<Sample> => {
  const parsed = parseJson(rec.content ?? "").value as { claims?: { quote?: string; sourceId?: number }[] } | null;
  const claims = Array.isArray(parsed?.claims) ? parsed.claims : [];
  const { excerpts } = extractionInput(i);
  const grounded = claims.filter((c) => typeof c?.quote === "string" && excerpts[c.sourceId ?? -1]?.includes(c.quote)).length;
  return { claims: claims.length, grounded };
};

export async function throughputPhase(ctx: PhaseContext, plan: Plan, bucketCapacity: number): Promise<{ groups: ChatGroup[]; warmUpRequests: number }> {
  const groups: ChatGroup[] = [];
  for (const concurrency of plan.levels) {
    ctx.log(`level ${concurrency}: waiting for a full token bucket`);
    const quota = await waitForQuota(ctx, bucketCapacity - 1_000);
    ctx.log(`level ${concurrency}: bucket ready after ${quota.waitMs} ms`);
    await warmUp(ctx, concurrency);
    const group = await runGroup(ctx, {
      phase: "throughput",
      key: `${concurrency} streams`,
      concurrency,
      requests: plan.perLevel,
      settings: { ...plan.throughput },
      build: (i) => ({ body: extractionBody(i, plan.throughput), schema: EXTRACTION_SCHEMA, note: (rec) => grounding(i, rec) }),
    });
    group.quotaWaitMs = quota.waitMs;
    groups.push(group);
    const s = summarizeChatGroup(group);
    ctx.log(
      `level ${concurrency}: ${group.requests} requests, peak ${group.peakInFlight}, valid ${s.valid}, truncated ${s.truncated}, ` +
        `status ${JSON.stringify(s.statusCounts)}, ttft p50/p95 ${Math.round(s.ttft.p50)}/${Math.round(s.ttft.p95)} ms, ` +
        `total p50/p95 ${Math.round(s.total.p50)}/${Math.round(s.total.p95)} ms`,
    );
  }
  return { groups, warmUpRequests: plan.levels.reduce((n, c) => n + 2 * c, 0) };
}

export const MODE_EFFORTS: (string | undefined)[] = [undefined, "none", "low", "medium", "high"];

export async function modesPhase(ctx: PhaseContext, plan: Plan): Promise<ChatGroup[]> {
  const groups: ChatGroup[] = [];
  for (const effort of MODE_EFFORTS) {
    const settings = { effort, maxTokens: plan.throughput.maxTokens, temperature: 0.2 };
    const quota = await waitForQuota(ctx, 40_000);
    const group = await runGroup(ctx, {
      phase: "modes",
      key: effort === undefined ? "effort omitted (provider default)" : `effort ${effort}`,
      concurrency: 4,
      requests: plan.samples,
      settings,
      build: (i) => ({ body: extractionBody(i, { ...settings }), note: (rec) => grounding(i, rec) }),
    });
    group.quotaWaitMs = quota.waitMs;
    groups.push(group);
    const s = summarizeChatGroup(group);
    ctx.log(`${group.key}: valid ${s.valid}/${s.requests}, truncated ${s.truncated}, reasoning ${s.reasoningTokens} of ${s.completionTokens} completion tokens`);
  }
  return groups;
}

export async function rolesPhase(ctx: PhaseContext, plan: Plan): Promise<ChatGroup[]> {
  const groups: ChatGroup[] = [];
  for (const role of ROLES) {
    const quota = await waitForQuota(ctx, 40_000);
    const group = await runGroup(ctx, {
      phase: "roles",
      key: role.key,
      concurrency: 4,
      requests: plan.samples,
      settings: { task: role.task, effort: role.effort ?? "omitted", maxTokens: role.maxTokens, temperature: 0.2 },
      build: (i) => ({ body: roleBody(role, i), schema: role.schema }),
    });
    group.quotaWaitMs = quota.waitMs;
    groups.push(group);
    const s = summarizeChatGroup(group);
    ctx.log(`${role.key}: valid ${s.valid}/${s.requests}, truncated ${s.truncated}, status ${JSON.stringify(s.statusCounts)}`);
  }
  return groups;
}

export function roleBody(role: Role, i: number): ChatBody {
  return {
    model: QWEN_MODEL,
    ...(role.effort === undefined ? {} : { reasoning_effort: role.effort }),
    max_completion_tokens: role.maxTokens,
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
    response_format: { type: "json_schema", json_schema: { name: "role", strict: true, schema: role.schema } },
    messages: [
      { role: "system", content: role.system },
      { role: "user", content: role.user(i) },
    ],
  };
}

export async function overloadPhase(ctx: PhaseContext, plan: Plan, bucketCapacity: number): Promise<{ groups: ChatGroup[]; recovery: QuotaWait }> {
  const free = { ...ctx, bucket: null };
  const concurrency = Math.max(...plan.levels);
  const quota = await waitForQuota(free, bucketCapacity - 1_000);
  await warmUp(free, concurrency);
  const group = await runGroup(free, {
    phase: "overload",
    key: `${concurrency} streams, no admission control`,
    concurrency,
    requests: concurrency * plan.overloadRounds,
    settings: { ...plan.throughput, admission: "off" },
    build: (i) => ({ body: extractionBody(i, plan.throughput), schema: EXTRACTION_SCHEMA, note: (rec) => grounding(i, rec) }),
  });
  group.quotaWaitMs = quota.waitMs;
  const s = summarizeChatGroup(group);
  ctx.log(`overload: ${group.requests} requests, status ${JSON.stringify(s.statusCounts)}, wall ${group.wallMs} ms`);
  ctx.log("overload: recording the token bucket recovery");
  const recovery = await waitForQuota(free, bucketCapacity - 1_000, 2_500, 90_000);
  return { groups: [group], recovery };
}

export type ProbeVerdict = "accepted" | "rejected" | "inconclusive";

export interface ProbeResult {
  group: ProbeGroup;
  name: string;
  status?: number;
  attempts: number;
  ms: number;
  model?: string;
  fingerprint?: string;
  remainingTokensMinute?: number;
  retryAfterSec?: number;
  observation: string;
  /** Marks a control probe: a request with a known answer that runs again at fixed points of the phase. */
  control?: boolean;
  /** Whether a control probe gave its expected answer. */
  matched?: boolean;
}

export interface CapabilitiesResult {
  at: string;
  endedAt: string;
  results: ProbeResult[];
  /** Requests that the script sent again because the provider answered 429 or 5xx, or did not answer. */
  retries: number;
  /** Probes without a final answer after the retries. */
  inconclusive: number;
  /** Control probes that gave the expected answer, and the number of control probes with an answer. */
  controls: { total: number; matched: number };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** An HTTP 200 answer or an HTTP 4xx answer other than 429 settles a probe. A 429 answer, a 5xx answer or a missing answer does not. */
export function probeVerdict(result: ProbeResult): ProbeVerdict {
  if (result.status === 200) return "accepted";
  if (result.status !== undefined && result.status >= 400 && result.status < 500 && result.status !== 429) return "rejected";
  return "inconclusive";
}

export function probeObservation(probe: Probe, rec: ChatRecord): string {
  if (rec.status !== 200) return clip((rec.errorBody ?? rec.error ?? "").replaceAll(/\s+/g, " "), 230);
  const tokens = `${rec.promptTokens ?? "?"}+${rec.completionTokens ?? "?"}`;
  const reasoning = rec.reasoningTokens ?? 0;
  const parts = [`finish ${rec.finish}, tokens ${tokens}, reasoning ${reasoning}`];
  if (probe.body.stream === true) parts.push(`stream done ${rec.done}, ${rec.chunks} chunks`);
  if (probe.body.response_format) parts.push(`JSON ${rec.jsonOk ? "ok" : "invalid"}`);
  if (probe.group === "Reasoning control") {
    parts.push(`content ${JSON.stringify(clip(rec.content ?? "", 70))}`);
    if (rec.reasoningChars) parts.push(`reasoning chars ${rec.reasoningChars}`);
  } else if (probe.group === "Constraint enforcement" || probe.group === "Structured output") {
    parts.push(`content ${JSON.stringify(clip(rec.content ?? "", 70))}`);
  } else if (probe.group === "Completion limit omitted") {
    const limit = rec.rateLimit?.["x-ratelimit-limit-tokens-minute"];
    parts.push(`account remaining ${rec.remainingTokensMinute ?? "not sent"} of ${limit ?? "?"} tokens per minute`);
  }
  return parts.join("; ");
}

const RETRIES_PER_PROBE = 2;
const RETRY_BUDGET_MS = 600_000;

interface Control {
  probe: Probe;
  expect: string;
  matches: (rec: ChatRecord) => boolean;
}

const probeNamed = (name: string): Probe => {
  const probe = PROBES.find((p) => p.name === name);
  if (!probe) throw new Error(`Unknown probe: ${name}`);
  return probe;
};

/** Requests with an answer that earlier measurements established. They show whether the API changes its behavior during the phase. */
export const CONTROLS: Control[] = [
  { probe: { ...probeNamed("reasoning_effort none"), control: true }, expect: "HTTP 200 and no reasoning token", matches: (rec) => rec.status === 200 && rec.reasoningTokens === 0 },
  { probe: { ...probeNamed("reasoning_effort xhigh"), control: true }, expect: "HTTP 400", matches: (rec) => rec.status === 400 },
];

/** Each control probe runs this number of times at the start, in the middle and at the end of the phase. */
const CONTROL_REPEATS = 3;
const CONTROL_POINTS = 3;

/** The wait after an answer that does not settle a probe. The provider sends `retry-after` in seconds with a 429 answer. */
const retryWaitMs = (rec: ChatRecord): number =>
  rec.status === 429 ? Math.max(10_000, Math.min(60_000, (rec.retryAfterSec ?? 0) * 1000)) : 10_000;

export async function capabilitiesPhase(ctx: PhaseContext): Promise<CapabilitiesResult> {
  const at = new Date().toISOString();
  const middle = Math.floor(PROBES.length / 2);
  const controls = (): Probe[] => CONTROLS.flatMap((c) => Array.from({ length: CONTROL_REPEATS }, () => c.probe));
  const queue: Probe[] = [...controls(), ...PROBES.slice(0, middle), ...controls(), ...PROBES.slice(middle), ...controls()];
  const results: ProbeResult[] = [];
  let retries = 0;
  let spentWaiting = 0;

  for (const probe of queue) {
    const control = probe.control ? CONTROLS.find((c) => c.probe === probe) : undefined;
    let attempts = 0;
    for (;;) {
      attempts++;
      const { rec } = await sendChat(ctx, probe.body);
      const settled = rec.status !== undefined && rec.status !== 429 && rec.status < 500;
      const result: ProbeResult = {
        group: probe.group,
        name: probe.name,
        status: rec.status,
        attempts,
        ms: Math.round(rec.totalMs ?? 0),
        model: rec.model,
        fingerprint: rec.fingerprint,
        remainingTokensMinute: rec.remainingTokensMinute,
        retryAfterSec: rec.retryAfterSec,
        observation: probeObservation(probe, rec),
      };
      if (control) {
        result.control = true;
        if (settled) result.matched = control.matches(rec);
      }
      const wait = retryWaitMs(rec);
      if (settled || attempts > RETRIES_PER_PROBE || spentWaiting + wait > RETRY_BUDGET_MS) {
        results.push(result);
        if (!settled) ctx.log(`  inconclusive after ${attempts} attempts: ${probe.name} (HTTP ${rec.status ?? rec.error ?? "no answer"})`);
        else if (control && !result.matched) ctx.log(`  control probe gave another answer: ${probe.name} (HTTP ${rec.status})`);
        break;
      }
      spentWaiting += wait;
      retries++;
      ctx.log(`  retry ${attempts}: ${probe.name} (HTTP ${rec.status ?? rec.error ?? "no answer"}; wait ${wait / 1000} s)`);
      await ctx.sleep(wait);
    }
  }
  const answered = results.filter((r) => r.control && r.matched !== undefined);
  return {
    at,
    endedAt: new Date().toISOString(),
    results,
    retries,
    inconclusive: results.filter((r) => probeVerdict(r) === "inconclusive").length,
    controls: { total: answered.length, matched: answered.filter((r) => r.matched).length },
  };
}

export interface JevSample extends JevRecord {
  i: number;
}

export interface QuotaRequest {
  /** `gate` requests run one at a time until the account accepts one. `burst` requests are the measured requests of the trial. `after` follows a burst. `poll` requests read the account after the measured requests. */
  role: "gate" | "burst" | "after" | "poll";
  i: number;
  at: string;
  /** Milliseconds from the start of the trial to the dispatch. */
  atMs: number;
  ms: number;
  status?: number;
  remainingTokensMinute?: number;
  retryAfterSec?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface QuotaTrialSpec {
  name: string;
  /** `max_completion_tokens` of each request. `null` omits the limit. */
  maxCompletionTokens: number | null;
  /** A strict `json_schema` response format, or `null` for a plain answer. */
  schema: Obj | null;
  /** Requests that the trial sends at the same time. */
  concurrency: number;
  /** Requests that the trial sends one after another with `gapMs` between them. The default is 1 request. */
  repeats?: number;
  gapMs?: number;
}

export interface QuotaTrial extends QuotaTrialSpec {
  requests: QuotaRequest[];
  /** Time from the end of the last response of the burst to the dispatch of the request that follows it. */
  afterDelayMs?: number;
  /** Milliseconds from the end of the last measured response to the dispatch of the first poll that reports a full account. `null` means that no poll reported a full account in time. */
  releasedAfterMs: number | null;
}

export interface QuotaResult {
  at: string;
  endedAt: string;
  limitTokensMinute?: number;
  trials: QuotaTrial[];
}

const STRING_FIELDS_SCHEMA = object({ title: { type: "string" }, director: { type: "string" }, year: { type: "integer" } });
const BOUNDED_FIELDS_SCHEMA = object({
  rating: { type: "string", enum: ["G", "PG", "PG-13", "R"] },
  year: { type: "integer", minimum: 1900, maximum: 1999 },
});
/** The API rejects this schema with HTTP 400, because the root is an array. The account takes the reservation before the API answers. */
const REJECTED_SCHEMA = { type: "array", items: { type: "string" } };

/** Each trial measures the reservation that the account takes for one kind of request. 20 requests with a limit of 7,000 need about 140,200 of the 150,000 tokens. */
export const QUOTA_TRIALS: QuotaTrialSpec[] = [
  { name: "Limit 7,000, 20 requests at the same time, then 1 request", maxCompletionTokens: 7_000, schema: null, concurrency: 20 },
  { name: "Limit omitted, plain prompt", maxCompletionTokens: null, schema: null, concurrency: 1 },
  { name: "Limit omitted, schema with bounded fields", maxCompletionTokens: null, schema: BOUNDED_FIELDS_SCHEMA, concurrency: 1 },
  { name: "Limit omitted, schema with string fields, 5 requests 2 seconds apart", maxCompletionTokens: null, schema: STRING_FIELDS_SCHEMA, concurrency: 1, repeats: 5, gapMs: 2_000 },
  { name: "Limit omitted, 3 requests with a schema that the API rejects", maxCompletionTokens: null, schema: REJECTED_SCHEMA, concurrency: 1, repeats: 3, gapMs: 1_000 },
  { name: "Limit 256, 3 requests with a schema that the API rejects", maxCompletionTokens: 256, schema: REJECTED_SCHEMA, concurrency: 1, repeats: 3, gapMs: 1_000 },
  { name: "Limit -1, plain prompt", maxCompletionTokens: -1, schema: null, concurrency: 1 },
  { name: "Limit 40,961, plain prompt", maxCompletionTokens: 40_961, schema: null, concurrency: 1 },
];

const QUOTA_GATE_TRIES = 24;
const QUOTA_GATE_WAIT_MS = 5_000;
const QUOTA_POLL_MS = 2_000;
const QUOTA_POLL_MAX = 50;
/** The answers of the phase use fewer tokens than this, so an account within this distance of its limit holds no reservation. */
const QUOTA_FULL_MARGIN = 2_000;

const quotaBody = (maxCompletionTokens: number | null, schema: Obj | null): ChatBody => ({
  model: QWEN_MODEL,
  reasoning_effort: "none",
  ...(maxCompletionTokens === null ? {} : { max_completion_tokens: maxCompletionTokens }),
  ...(schema ? { response_format: { type: "json_schema", json_schema: { name: "quota", strict: true, schema } } } : {}),
  messages: [{ role: "user", content: schema ? "Name the director of The Matrix." : "Reply with the word ok." }],
});
const QUOTA_POLL_BODY = quotaBody(16, null);

const measured = (trial: QuotaTrial) => trial.requests.filter((r) => r.role !== "poll");

export async function quotaPhase(ctx: PhaseContext, trials: QuotaTrialSpec[] = QUOTA_TRIALS): Promise<QuotaResult> {
  // The client-side mirror stays off, because the phase measures the account of the provider.
  const free = { ...ctx, bucket: null };
  const now = ctx.now ?? (() => performance.now());
  const result: QuotaResult = { at: new Date().toISOString(), endedAt: "", trials: [] };
  for (const spec of trials) {
    const body = quotaBody(spec.maxCompletionTokens, spec.schema);
    const trial: QuotaTrial = { ...spec, requests: [], releasedAfterMs: null };
    const start = now();
    const send = async (role: QuotaRequest["role"], i: number, body: ChatBody) => {
      const dispatchedAt = now();
      const atMs = dispatchedAt - start;
      const at = new Date().toISOString();
      const { rec } = await sendChat(free, body);
      const limit = Number(rec.rateLimit?.["x-ratelimit-limit-tokens-minute"]);
      if (Number.isFinite(limit) && limit > 0) result.limitTokensMinute = limit;
      // The time of the client is on the clock of the machine. A context with a clock of its own reads the duration of a request on that clock.
      const ms = Math.round(ctx.now ? now() - dispatchedAt : (rec.totalMs ?? 0));
      trial.requests.push({
        role,
        i,
        at,
        atMs: Math.round(atMs),
        ms,
        status: rec.status,
        remainingTokensMinute: rec.remainingTokensMinute,
        retryAfterSec: rec.retryAfterSec,
        promptTokens: rec.promptTokens,
        completionTokens: rec.completionTokens,
      });
      return { status: rec.status ?? 0, atMs, endMs: atMs + ms, remaining: rec.remainingTokensMinute };
    };
    // A trial starts only when the account admits a request of its kind, so that an earlier trial does not change its result. An answer other than 429 means that the account admitted the request.
    let accepted = false;
    for (let i = 0; ; i++) {
      const first = await send("gate", i, body);
      accepted = first.status !== 429 && first.status !== 0;
      if (accepted || i >= QUOTA_GATE_TRIES) break;
      if (i === 0) ctx.log(`  ${spec.name}: the account rejects the request, so the trial waits for free capacity`);
      await ctx.sleep(QUOTA_GATE_WAIT_MS);
    }
    if (accepted) {
      if (spec.concurrency > 1) {
        const burst = await Promise.all(Array.from({ length: spec.concurrency }, (_, i) => send("burst", i, body)));
        const after = await send("after", 0, body);
        trial.afterDelayMs = Math.max(0, Math.round(after.atMs - Math.max(...burst.map((b) => b.endMs))));
      }
      for (let i = 1; i < (spec.repeats ?? 1); i++) {
        await ctx.sleep(spec.gapMs ?? 0);
        await send("burst", i, body);
      }
    }
    // A request that the API rejects keeps its reservation, and the account removes used tokens in steps. Small requests without a schema read the account until it is full again.
    const lastEndMs = Math.max(...trial.requests.map((r) => r.atMs + r.ms));
    const isFull = (r: { status: number; remaining?: number }) =>
      r.status === 200 && r.remaining !== undefined && r.remaining >= (result.limitTokensMinute ?? Infinity) - QUOTA_FULL_MARGIN;
    let waitMs = 0;
    for (let poll = 0; poll < QUOTA_POLL_MAX; poll++) {
      await ctx.sleep(waitMs);
      waitMs = QUOTA_POLL_MS;
      const r = await send("poll", poll, QUOTA_POLL_BODY);
      if (isFull(r)) {
        trial.releasedAfterMs = Math.max(0, Math.round(r.atMs - lastEndMs));
        break;
      }
    }
    result.trials.push(trial);
    ctx.log(
      `${spec.name}: HTTP ${Object.entries(counts(measured(trial).map((r) => r.status ?? "no answer"))).map(([k, n]) => `${k}: ${n}`).join(", ")}; ` +
        (trial.releasedAfterMs === null ? `the account was not full again within ${QUOTA_POLL_MAX} polls` : `the account was full again ${trial.releasedAfterMs} ms after the last response`),
    );
  }
  result.endedAt = new Date().toISOString();
  return result;
}

export interface JevGroup {
  phase: "jev";
  key: string;
  shape: JevShape;
  mode: "sequential" | "concurrent";
  concurrency: number;
  requests: number;
  wallMs: number;
  peakInFlight: number;
  samples: JevSample[];
}

const JEV_SEQUENTIAL: JevShape[] = ["classify", "judge", "relation", "score", "batch"];
const JEV_CONCURRENT: JevShape[] = ["classify", "judge", "score", "batch"];

async function sendJev(ctx: PhaseContext, shape: JevShape, i: number): Promise<JevRecord> {
  const usd = worstCaseUsd("jev", 2_000, 200);
  ctx.guard.reserve(usd);
  try {
    const rec = await ctx.typesafe.systemone(JEV_SHAPES[shape](i));
    if (rec.status === 200) {
      addUsage(ctx.usage, { jev: { inputTokens: rec.inputTokens ?? 0, outputTokens: rec.outputTokens ?? 0 }, jevRequests: 1 });
    }
    return rec;
  } finally {
    ctx.guard.release(usd);
  }
}

export async function jevPhase(ctx: PhaseContext, plan: Plan): Promise<JevGroup[]> {
  const groups: JevGroup[] = [];
  for (const shape of JEV_SEQUENTIAL) {
    await sendJev(ctx, shape, 99);
    const samples: JevSample[] = [];
    const start = performance.now();
    for (let i = 0; i < plan.jevSequential; i++) samples.push({ i, ...await sendJev(ctx, shape, i) });
    groups.push({ phase: "jev", key: `${shape}, sequential`, shape, mode: "sequential", concurrency: 1, requests: samples.length, wallMs: Math.round(performance.now() - start), peakInFlight: 1, samples });
  }
  for (const concurrency of plan.levels) {
    for (const shape of JEV_CONCURRENT) {
      const requests = concurrency * plan.jevRounds;
      const samples: JevSample[] = [];
      let next = 0;
      let inFlight = 0;
      let peak = 0;
      const start = performance.now();
      const worker = async (): Promise<void> => {
        for (;;) {
          const i = next++;
          if (i >= requests) return;
          inFlight++;
          peak = Math.max(peak, inFlight);
          try {
            samples.push({ i, ...await sendJev(ctx, shape, i) });
          } finally {
            inFlight--;
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
      samples.sort((a, b) => a.i - b.i);
      groups.push({ phase: "jev", key: `${shape}, ${concurrency} streams`, shape, mode: "concurrent", concurrency, requests, wallMs: Math.round(performance.now() - start), peakInFlight: peak, samples });
    }
  }
  for (const group of groups) {
    const s = summarizeJev(group);
    ctx.log(
      `jev ${group.key}: ${s.n} requests, peak ${group.peakInFlight}, p50/p95/p99 ${Math.round(s.total.p50)}/${Math.round(s.total.p95)}/${Math.round(s.total.p99)} ms, ` +
        `status ${JSON.stringify(s.statusCounts)}`,
    );
  }
  return groups;
}

export function preflightTokens(plan: Plan, phases: PhaseName[]): { qwenTokens: number; jevTokens: number } {
  const promptOf = (body: ChatBody) => Math.ceil(body.messages.reduce((n, m) => n + m.content.length, 0) / 3);
  let qwen = 0;
  let jev = 0;
  if (phases.includes("capabilities")) {
    qwen += sum(PROBES.map((p) => estimateReservation(p.body))) + CONTROL_POINTS * CONTROL_REPEATS * sum(CONTROLS.map((c) => estimateReservation(c.probe.body)));
  }
  // A rejected gate request costs nothing, so the estimate counts only the requests that the account can accept.
  if (phases.includes("quota")) {
    qwen += QUOTA_TRIALS.reduce((n, t) => n + (t.concurrency > 1 ? t.concurrency + 2 : t.repeats ?? 1) * estimateReservation(quotaBody(t.maxCompletionTokens, t.schema)), 0);
    qwen += QUOTA_TRIALS.length * QUOTA_POLL_MAX * estimateReservation(QUOTA_POLL_BODY);
  }
  const extraction = promptOf(extractionBody(0, plan.throughput)) + plan.throughput.maxTokens;
  if (phases.includes("throughput")) qwen += plan.levels.reduce((n, c) => n + plan.perLevel + 2 * c, 0) * extraction;
  if (phases.includes("modes")) qwen += MODE_EFFORTS.length * plan.samples * extraction;
  if (phases.includes("roles")) qwen += plan.samples * ROLES.reduce((n, role) => n + promptOf(roleBody(role, 0)) + role.maxTokens, 0);
  if (phases.includes("overload")) qwen += (Math.max(...plan.levels) * (plan.overloadRounds + 8) + 40) * extraction;
  if (phases.includes("jev")) {
    jev += (JEV_SEQUENTIAL.length * (plan.jevSequential + 1) + plan.levels.length * JEV_CONCURRENT.length * Math.max(...plan.levels) * plan.jevRounds) * 2_000;
  }
  return { qwenTokens: qwen, jevTokens: jev };
}

export interface ChatSummary {
  requests: number;
  dispatched: number;
  ok: number;
  valid: number;
  jsonOk: number;
  schemaOk: number;
  truncated: number;
  notDone: number;
  rateLimited: number;
  serverErrors: number;
  statusCounts: Record<string, number>;
  ttft: Distribution;
  ttfa: Distribution;
  total: Distribution;
  queue: Distribution;
  prefill: Distribution;
  decode: Distribution;
  serverTotal: Distribution;
  providerDecode: Distribution;
  clientDecode: Distribution;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  claims: number;
  grounded: number;
}

function statusCountsOf(group: ChatGroup): Record<string, number> {
  const out = counts(
    group.samples.map((s) =>
      s.status === undefined
        ? s.error?.startsWith("not dispatched")
          ? "not dispatched"
          : `error: ${clip(s.error ?? s.errorBody ?? "no status", 80)}`
        : s.status,
    ),
  );
  const missing = group.requests - group.samples.length;
  if (missing > 0) out["not dispatched"] = (out["not dispatched"] ?? 0) + missing;
  return out;
}

export function summarizeChatGroup(group: ChatGroup): ChatSummary {
  const dispatched = group.samples.filter((s) => s.status !== undefined);
  const ok = dispatched.filter((s) => s.status === 200);
  const of = (pick: (s: Sample) => number | undefined) => distribution(ok.map(pick));
  const valid = ok.filter((s) => s.valid).length;
  return {
    requests: group.requests,
    dispatched: dispatched.length,
    ok: ok.length,
    valid,
    jsonOk: ok.filter((s) => s.jsonOk).length,
    schemaOk: ok.filter((s) => s.schemaOk).length,
    truncated: ok.filter((s) => s.truncated).length,
    notDone: ok.filter((s) => s.done !== true).length,
    rateLimited: dispatched.filter((s) => s.status === 429).length,
    serverErrors: dispatched.filter((s) => (s.status ?? 0) >= 500).length,
    statusCounts: statusCountsOf(group),
    ttft: of((s) => s.ttftMs),
    ttfa: of((s) => s.ttfaMs),
    total: of((s) => s.totalMs),
    queue: of((s) => s.queueMs),
    prefill: of((s) => s.prefillMs),
    decode: of((s) => s.decodeMs),
    serverTotal: of((s) => s.serverTotalMs),
    providerDecode: of((s) => s.providerDecodeTokPerSec),
    clientDecode: of((s) => s.clientDecodeTokPerSec),
    promptTokens: sum(ok.map((s) => s.promptTokens ?? 0)),
    cachedTokens: sum(ok.map((s) => s.cachedTokens ?? 0)),
    completionTokens: sum(ok.map((s) => s.completionTokens ?? 0)),
    reasoningTokens: sum(ok.map((s) => s.reasoningTokens ?? 0)),
    claims: sum(ok.map((s) => s.claims ?? 0)),
    grounded: sum(ok.map((s) => s.grounded ?? 0)),
  };
}

export interface JevSummary {
  n: number;
  valid: number;
  statusCounts: Record<string, number>;
  total: Distribution;
  inputTokens: [number, number];
  outputTokens: [number, number];
}

export function summarizeJev(group: JevGroup): JevSummary {
  const samples = group.samples;
  const ok = samples.filter((s) => s.status === 200);
  const range = (pick: (s: JevSample) => number | undefined): [number, number] => {
    const values = ok.map(pick).filter((v): v is number => v !== undefined);
    return values.length ? [Math.min(...values), Math.max(...values)] : [NaN, NaN];
  };
  return {
    n: samples.length,
    valid: ok.filter((s) => s.valid).length,
    statusCounts: counts(samples.map((s) => s.status ?? `error: ${clip(s.error ?? "no status", 80)}`)),
    total: distribution(ok.map((s) => s.totalMs)),
    inputTokens: range((s) => s.inputTokens),
    outputTokens: range((s) => s.outputTokens),
  };
}
