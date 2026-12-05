import { afterAll, describe, expect, test } from "bun:test";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interruptedScratch } from "../../spikes/absurd-coordinator/testing/scratch-check";
import { createScratch, leftScratch, removeScratch } from "../../spikes/absurd-coordinator/testing/scratch";
import { CerebrasClient, type ChatBody } from "./lib/cerebras";
import { lockData, lockPath } from "./lib/data";
import { BudgetGuard, TokenBucket, costUsd, emptyUsage, reservationParts } from "./lib/limits";
import {
  CONTROLS,
  capabilitiesPhase,
  overloadPhase,
  probeVerdict,
  quotaPhase,
  roleBody,
  runGroup,
  summarizeChatGroup,
  waitForQuota,
  QUOTA_TRIALS,
  type PhaseContext,
  type ProbeResult,
  type QuotaRequest,
} from "./lib/phases";
import { PROBES } from "./lib/probes";
import { GENERATED_END, GENERATED_START, mergeReport, renderReport } from "./lib/report";
import { validateSchema } from "./lib/schema";
import { distribution, percentile, startLoopMonitor } from "./lib/stats";
import { TypesafeClient, checkAnswer } from "./lib/typesafe";
import {
  FAKE_CEREBRAS_KEY,
  FAKE_MARKERS,
  FAKE_TYPESAFE_KEY,
  sampleValue,
  startFakeCerebras,
  startFakeTypesafe,
} from "./testing/fake-providers";
import { EXTRACTION_SCHEMA, JEV_SHAPES, ROLES, extractionBody } from "./lib/workloads";

const started: { stop: () => void }[] = [];
/** Each control probe runs three times at the start, in the middle and at the end of the capability phase. */
const CONTROL_REQUESTS = CONTROLS.length * 3 * 3;
/** A check of the scratch directories starts a second process of Bun and waits for its end. */
const SCRATCH_LIMIT = 60_000;
const track = <T extends { stop: () => void }>(fake: T): T => {
  started.push(fake);
  return fake;
};
afterAll(() => {
  for (const fake of started) fake.stop();
});

const cerebras = (baseUrl: string, timeoutMs?: number) => new CerebrasClient({ baseUrl, apiKey: FAKE_CEREBRAS_KEY, timeoutMs });
const typesafe = (baseUrl: string) => new TypesafeClient({ baseUrl, apiKey: FAKE_TYPESAFE_KEY });

const streamingBody = (prompt: string): ChatBody => ({
  model: "qwen-3.8-27b",
  reasoning_effort: "low",
  max_completion_tokens: 1536,
  stream: true,
  stream_options: { include_usage: true },
  response_format: { type: "json_schema", json_schema: { name: "extraction", strict: true, schema: EXTRACTION_SCHEMA } },
  messages: [{ role: "user", content: prompt }],
});

function context(fake: { baseUrl: string }, overrides: Partial<PhaseContext> = {}): PhaseContext {
  return {
    cerebras: cerebras(fake.baseUrl),
    typesafe: typesafe("http://127.0.0.1:9/v1"),
    usage: emptyUsage(),
    guard: new BudgetGuard(6, () => 0),
    bucket: null,
    keepContent: true,
    log: () => {},
    sleep: (ms) => Bun.sleep(ms),
    ...overrides,
  };
}

/** A clock that moves only in `sleep`. The timers end the holds of the false server when the clock reaches them. */
function manualClock(maxSleepMs = Infinity) {
  let time = 0;
  const timers: { at: number; release: () => void }[] = [];
  return {
    now: () => time,
    scheduleHoldRelease: (release: () => void, ms: number) => {
      timers.push({ at: time + ms, release });
      timers.sort((a, b) => a.at - b.at);
    },
    sleep: async (ms: number) => {
      const end = time + Math.min(ms, maxSleepMs);
      while (timers[0] && timers[0].at <= end) {
        const timer = timers.shift()!;
        time = timer.at;
        timer.release();
      }
      time = end;
    },
  };
}

const extraction = (i: number) => ({ body: extractionBody(i, { effort: "low", maxTokens: 1536 }), schema: EXTRACTION_SCHEMA });

describe("statistics and schema validation", () => {
  test("percentiles use linear interpolation", () => {
    expect(percentile([4, 1, 3, 2], 50)).toBe(2.5);
    expect(percentile([4, 1, 3, 2], 95)).toBeCloseTo(3.85, 9);
    expect(percentile([], 50)).toBeNaN();
    expect(distribution([1, undefined, 2]).n).toBe(2);
  });

  test("the validator reports the reason and the path of an error", () => {
    const good = sampleValue(EXTRACTION_SCHEMA);
    expect(validateSchema(EXTRACTION_SCHEMA, good)).toBeNull();
    expect(validateSchema(EXTRACTION_SCHEMA, { claims: "x", gaps: [] })).toBe("$.claims: expected array");
    expect(validateSchema(EXTRACTION_SCHEMA, { claims: [] })).toBe("$.gaps: required field is missing");
    expect(validateSchema(EXTRACTION_SCHEMA, { claims: [], gaps: [], extra: 1 })).toBe("$.extra: field is not in the schema");
    const wrongKind = { claims: [{ text: "a", quote: "b", sourceId: 9, kind: "fact" }], gaps: [] };
    expect(validateSchema(EXTRACTION_SCHEMA, wrongKind)).toBe("$.claims[0].sourceId: value breaks maximum 2");
    const wrongEnum = { claims: [{ text: "a", quote: "b", sourceId: 0, kind: "opinion" }], gaps: [] };
    expect(validateSchema(EXTRACTION_SCHEMA, wrongEnum)).toBe("$.claims[0].kind: value is not in the enum");
    expect(validateSchema({ type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "null" }] } }, required: ["a"], additionalProperties: false }, { a: null })).toBeNull();
    expect(validateSchema({ type: "object", properties: { a: { type: "string", pattern: "^[0-9]{4}$" } }, required: ["a"], additionalProperties: false }, { a: "1999" })).toBeNull();
    expect(validateSchema({ type: "object", properties: { a: { type: "string", pattern: "^[0-9]{4}$" } }, required: ["a"], additionalProperties: false }, { a: "The Matrix" })).toContain("pattern");
    expect(validateSchema({ type: "object", properties: { a: { $ref: "#/$defs/x" } }, required: ["a"], additionalProperties: false, $defs: { x: { type: "integer", multipleOf: 10 } } }, { a: 25 })).toContain("multiple of 10");
    expect(validateSchema({ type: "object", properties: { a: { const: "movie" } }, required: ["a"], additionalProperties: false }, { a: "series" })).toContain("const");
  });
});

describe("probe definitions", () => {
  test("each probe sends the reasoning option that its name states", () => {
    const efforts = ["none", "low", "medium", "high"];
    for (const probe of PROBES) {
      const stated = /reasoning_effort (\w+)/.exec(probe.name)?.[1];
      if (stated === "omitted") expect(JSON.stringify(probe.body)).not.toContain("reasoning_effort");
      else if (stated !== undefined) expect(probe.body.reasoning_effort).toBe(stated);
      else if (probe.name.startsWith("disable_reasoning")) expect("reasoning_effort" in probe.body).toBe(false);
      else expect(efforts).toContain(String(probe.body.reasoning_effort));
    }
    const body = (name: string) => PROBES.find((p) => p.name === name)!.body;
    expect(body("reasoning_effort none").reasoning_effort).toBe("none");
    expect(body("reasoning_effort xhigh").reasoning_effort).toBe("xhigh");
    expect(body("reasoning_effort none, enable_thinking true").reasoning_effort).toBe("none");
    expect(body("reasoning_format parsed").reasoning_effort).toBe("low");
    expect(body("response_format json_object").reasoning_effort).toBe("none");
    expect(body("disable_reasoning true, reasoning_effort high")).toMatchObject({ disable_reasoning: true, reasoning_effort: "high" });
    expect(body("reasoning_effort omitted, extraction prompt").max_completion_tokens).toBe(1536);
    expect(new Set(PROBES.map((p) => p.name)).size).toBe(PROBES.length);
  });

  test("each probe states its completion limit, except the three probes of the omitted limit", () => {
    const withoutLimit = PROBES.filter((p) => p.body.max_completion_tokens === undefined && p.body.max_tokens === undefined);
    expect(withoutLimit.map((p) => [p.group, p.name])).toEqual([
      ["Completion limit omitted", "max_completion_tokens omitted, plain prompt"],
      ["Completion limit omitted", "max_completion_tokens omitted, json_schema with bounded fields"],
      ["Completion limit omitted", "max_completion_tokens omitted, json_schema with string fields"],
    ]);
    // The account limit is 150,000 tokens per minute, so the reservation of one probe cannot fill it.
    expect(Math.max(...PROBES.map((p) => Number(p.body.max_completion_tokens ?? p.body.max_tokens ?? 0)))).toBeLessThan(150_000 / 3);
  });

  test("only a 200 answer or a 4xx answer other than 429 settles a probe", () => {
    const result: ProbeResult = { group: "Limits and parameters", name: "x", attempts: 1, ms: 0, observation: "" };
    expect([200, 400, 401, 422, 429, 500, 503, undefined].map((status) => probeVerdict({ ...result, status }))).toEqual([
      "accepted",
      "rejected",
      "rejected",
      "rejected",
      "inconclusive",
      "inconclusive",
      "inconclusive",
      "inconclusive",
    ]);
  });
});

describe("event loop and spend", () => {
  test("the loop monitor reports how late the event loop runs", async () => {
    const monitor = startLoopMonitor(5);
    const end = performance.now() + 80;
    while (performance.now() < end) {
      // A busy wait blocks the event loop.
    }
    await Bun.sleep(30);
    monitor.stop();
    const delays = distribution(monitor.delays);
    expect(delays.n).toBeGreaterThan(2);
    expect(delays.max).toBeGreaterThan(60);
    expect(delays.min).toBeLessThan(5);
  });

  test("cost follows the published prices", () => {
    const usage = emptyUsage();
    usage.qwenRequests = 2;
    usage.qwen.promptTokens = 1_000_000;
    usage.qwen.completionTokens = 1_000_000;
    usage.jevRequests = 1;
    usage.jev.inputTokens = 1_000_000;
    expect(costUsd(usage)).toEqual({ cerebras: 2.48, typesafe: 0.042, total: 2.522 });
  });

  test("the guard stops a reservation that is above the free budget", () => {
    let spent = 0;
    const guard = new BudgetGuard(1, () => spent);
    guard.reserve(0.6);
    expect(() => guard.reserve(0.5)).toThrow(/Budget guard/);
    guard.release(0.6);
    spent = 0.4;
    guard.reserve(0.6);
    expect(() => guard.reserve(0.01)).toThrow(/Budget guard/);
  });

  test("the mirror refills over one minute, settles to actual use and follows the provider", () => {
    let clock = 0;
    const bucket = new TokenBucket(6_000, () => clock);
    expect(bucket.delayFor(6_000)).toBe(0);
    bucket.take(6_000);
    expect(bucket.outstanding).toBe(1);
    expect(bucket.delayFor(100)).toBe(1_000);
    clock = 1_000;
    expect(bucket.delayFor(100)).toBe(0);
    bucket.take(100);
    bucket.settle(6_000, 500);
    bucket.settle(100, 40);
    expect(bucket.available).toBe(5_560);
    clock = 2_000;
    bucket.observe(1_000);
    expect(bucket.available).toBe(1_000);
    bucket.observe(9_000);
    expect(bucket.available).toBe(1_000);
  });

  test("the reservation is the completion limit up to 16,384, and 16,384 without a limit", () => {
    // The account of the provider took these numbers on 2026-11-27.
    const messages = [{ content: "Reply with the word ok." }];
    const completion = (maxCompletionTokens?: number) =>
      reservationParts({ messages, ...(maxCompletionTokens === undefined ? {} : { max_completion_tokens: maxCompletionTokens }) }).completion;
    expect(completion(7_000)).toBe(7_000);
    expect(completion(16_384)).toBe(16_384);
    expect(completion(20_000)).toBe(16_384);
    expect(completion(40_961)).toBe(16_384);
    expect(completion(-1)).toBe(16_384);
    expect(completion()).toBe(16_384);
  });
});

describe("data file lock", () => {
  test("a second run on the same data file stops, and the lock ends with the first run", () => {
    const file = join(tmpdir(), `provider-throughput-lock-${process.pid}.json`);
    const unlock = lockData(file);
    try {
      expect(readFileSync(lockPath(file), "utf8")).toBe(String(process.pid));
      expect(() => lockData(file)).toThrow(`another run (process ${process.pid}) writes this data file`);
      expect(lockPath(file)).not.toBe(lockPath(`${file}.other`));
    } finally {
      unlock();
    }
    expect(existsSync(lockPath(file))).toBe(false);
  });

  test("the lock of a process that no longer runs is removed", () => {
    const file = join(tmpdir(), `provider-throughput-lock-stale-${process.pid}.json`);
    const dead = Bun.spawnSync([process.execPath, "-e", ""]).pid;
    writeFileSync(lockPath(file), String(dead));
    const unlock = lockData(file);
    expect(readFileSync(lockPath(file), "utf8")).toBe(String(process.pid));
    unlock();
    expect(existsSync(lockPath(file))).toBe(false);
  });
});

describe("Cerebras client", () => {
  test("a valid streamed response is measured and marked valid", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 5 }));
    const rec = await cerebras(fake.baseUrl).chat(streamingBody("Extract claims."), EXTRACTION_SCHEMA);
    expect(rec.status).toBe(200);
    expect(rec.done).toBe(true);
    expect(rec.finish).toBe("stop");
    expect(rec.jsonOk).toBe(true);
    expect(rec.schemaOk).toBe(true);
    expect(rec.valid).toBe(true);
    expect(rec.model).toBe("qwen-3.8-27b");
    expect(rec.fingerprint).toBe("fp_fake_fingerprint");
    expect(rec.queueMs).toBeCloseTo(8, 5);
    expect(rec.prefillMs).toBeCloseTo(9, 5);
    expect(rec.ttftMs).toBeGreaterThan(0);
    expect(rec.ttfaMs).toBeGreaterThanOrEqual(rec.ttftMs!);
    expect(rec.tLastTokenMs).toBeGreaterThanOrEqual(rec.ttfaMs!);
    expect(rec.totalMs).toBeGreaterThanOrEqual(rec.tLastTokenMs!);
    expect(rec.reasoningTokens).toBe(12);
    expect(rec.completionTokens).toBeGreaterThan(12);
    expect(rec.providerDecodeTokPerSec).toBeGreaterThan(0);
    expect(rec.retryAfterSec).toBeUndefined();
    expect(rec.rateLimit?.["x-ratelimit-limit-tokens-minute"]).toBe("60000");
  });

  test("a truncated response, invalid JSON, a schema error and a cut stream are not valid", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0 }));
    const client = cerebras(fake.baseUrl);
    const truncated = await client.chat(streamingBody(`Extract claims. ${FAKE_MARKERS.truncate}`), EXTRACTION_SCHEMA);
    expect(truncated.finish).toBe("length");
    expect(truncated.truncated).toBe(true);
    expect(truncated.valid).toBe(false);
    expect(truncated.content).toContain("cut");
    const invalid = await client.chat(streamingBody(`Extract claims. ${FAKE_MARKERS.invalidJson}`), EXTRACTION_SCHEMA);
    expect(invalid.jsonOk).toBe(false);
    expect(invalid.valid).toBe(false);
    const schemaError = await client.chat(streamingBody(`Extract claims. ${FAKE_MARKERS.schemaInvalid}`), EXTRACTION_SCHEMA);
    expect(schemaError.jsonOk).toBe(true);
    expect(schemaError.schemaOk).toBe(false);
    expect(schemaError.schemaError).toBe("$.claims: expected array");
    const cut = await client.chat(streamingBody(`Extract claims. ${FAKE_MARKERS.cutStream}`), EXTRACTION_SCHEMA);
    expect(cut.done).toBe(false);
    expect(cut.finish).toBeUndefined();
    expect(cut.valid).toBe(false);
  });

  test("429, 5xx, a timeout and a rejected key are recorded, not thrown", async () => {
    // Each large request reserves 2,904 of the 3,000 tokens in the account. The server holds the reservation of the first request, so the second request gets 429. No time of the machine is part of this order.
    const fake = track(startFakeCerebras({ bucketCapacity: 3_000, chunkDelayMs: 0, holdMs: Infinity }));
    const client = cerebras(fake.baseUrl);
    const large = (prompt: string): ChatBody => ({ ...streamingBody(prompt), max_completion_tokens: 2_900 });
    const held = client.chat(large("Extract claims."));
    while (fake.state.held === 0) await Bun.sleep(1);
    const rateLimited = await client.chat(large("Extract claims."));
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.retryAfterSec).toBe(60);
    expect(rateLimited.errorBody).toContain("token_quota_exceeded");
    expect(rateLimited.valid).toBe(false);
    expect(rateLimited.error).toBeUndefined();
    fake.stopHolding();
    const accepted = await held;
    expect(accepted.status).toBe(200);
    expect(accepted.error).toBeUndefined();

    const error = await client.chat(streamingBody(`Extract claims. ${FAKE_MARKERS.serverError}`));
    expect(error.status).toBe(500);
    expect(error.errorBody).toContain("Internal server error");
    expect(error.error).toBeUndefined();

    // The server delays the slow answer by 400 ms. Only this request has a limit. The limit is far below that delay, so the request ends before the answer at each speed of the machine.
    const slow = await cerebras(fake.baseUrl, 80).chat(streamingBody(`Extract claims. ${FAKE_MARKERS.slow}`));
    expect(slow.status).toBeUndefined();
    expect(slow.error).toContain("TimeoutError");

    const wrongKey = await new CerebrasClient({ baseUrl: fake.baseUrl, apiKey: "wrong" }).chat(streamingBody("Extract claims."));
    expect(wrongKey.status).toBe(401);
    expect(wrongKey.error).toBeUndefined();
  });

  test("a response without streaming is measured too", async () => {
    const fake = track(startFakeCerebras());
    const body = streamingBody("Extract claims.");
    delete body.stream;
    delete body.stream_options;
    const rec = await cerebras(fake.baseUrl).chat(body, EXTRACTION_SCHEMA);
    expect(rec.status).toBe(200);
    expect(rec.valid).toBe(true);
    expect(rec.providerDecodeTokPerSec).toBeCloseTo(rec.completionTokens! / 0.02, 5);
    expect(rec.queueMs).toBeCloseTo(8, 5);
  });
});

describe("TypeSafe client", () => {
  test("classify, judge and score answers are checked and summarized", async () => {
    const fake = track(startFakeTypesafe());
    const client = typesafe(fake.baseUrl);
    const classify = await client.systemone(JEV_SHAPES.classify(0));
    expect(classify.status).toBe(200);
    expect(classify.valid).toBe(true);
    expect(classify.model).toBe("jev-1.14.0");
    expect(classify.summary).toBe("intent=synthesis");
    expect(classify.inputTokens).toBeGreaterThan(400);
    expect(classify.requestId).toMatch(/^req_fake_/);
    const judge = await client.systemone(JEV_SHAPES.judge(0));
    expect(judge.summary).toBe("supported=0.81");
    const score = await client.systemone(JEV_SHAPES.score(0));
    expect(score.summary).toBe("gap_importance=2.50");
    expect(score.valid).toBe(true);
    const batch = await client.systemone(JEV_SHAPES.batch(0));
    expect(batch.valid).toBe(true);
    expect(batch.summary?.split(" ")).toHaveLength(3);
    expect(checkAnswer({ type: "choice", criteria: { a: "A", b: "B" } }, { choice: "c" })).toContain("not a criterion");
    expect(checkAnswer({ type: "noul" }, { noul: 1.2 })).toBe("noul is not a probability");
    expect(checkAnswer({ type: "score", criteria: ["a", "b"] }, { score: 2 })).toBe("score is outside the levels");
  });

  test("429 and a rejected key are recorded", async () => {
    const fake = track(startFakeTypesafe());
    const limited = await typesafe(fake.baseUrl).systemone({ ...JEV_SHAPES.judge(0), state: { ...(JEV_SHAPES.judge(0).state as object), failWith: 429 } });
    expect(limited.status).toBe(429);
    expect(limited.valid).toBeFalse();
    expect(limited.errorBody).toContain("Too many requests");
    const wrongKey = await new TypesafeClient({ baseUrl: fake.baseUrl, apiKey: "wrong" }).systemone(JEV_SHAPES.judge(0));
    expect(wrongKey.status).toBe(401);
  });
});

describe("measurement phases", () => {
  // Bun ends a test after 5 s, and a test that ends by that limit also changes the result of the tests after it. The false server shares the event loop of the client, so a slow machine needs much more time for a test with many steps. Each limit of this block covers a machine that needs 50 ms for one step of the client (one call of fetch or one read of a chunk), with a margin of at least 1.4.
  test("the runner holds 4, 16 and 32 streams open at the same time", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 10, bucketCapacity: 150_000 }));
    const ctx = context(fake);
    for (const concurrency of [4, 16, 32]) {
      fake.state.peak = 0;
      const group = await runGroup(ctx, {
        phase: "throughput",
        key: `${concurrency} streams`,
        concurrency,
        requests: concurrency * 2,
        settings: {},
        build: extraction,
      });
      expect(group.peakInFlight).toBe(concurrency);
      expect(fake.state.peak).toBe(concurrency);
      expect(group.samples).toHaveLength(concurrency * 2);
      expect(group.samples.every((s) => s.valid)).toBe(true);
      const summary = summarizeChatGroup(group);
      expect(summary.ok).toBe(concurrency * 2);
      expect(summary.valid).toBe(concurrency * 2);
      expect(summary.truncated).toBe(0);
      expect(summary.rateLimited).toBe(0);
      expect(summary.serverErrors).toBe(0);
      expect(summary.ttft.n).toBe(concurrency * 2);
      expect(summary.providerDecode.n).toBe(concurrency * 2);
      expect(summary.completionTokens).toBeGreaterThan(0);
      expect(ctx.usage.qwenRequests).toBeGreaterThan(0);
    }
    expect(costUsd(ctx.usage).total).toBeGreaterThan(0);
  }, 90_000);

  test("the summary counts truncation, invalid output, 429 and 5xx per group", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000 }));
    const ctx = context(fake);
    const markers = [FAKE_MARKERS.truncate, FAKE_MARKERS.invalidJson, FAKE_MARKERS.serverError, ""];
    const group = await runGroup(ctx, {
      phase: "test",
      key: "mixed",
      concurrency: 1,
      requests: 12,
      settings: {},
      build: (i) => {
        const task = extraction(i);
        task.body.messages[1] = { role: "user", content: `${task.body.messages[1].content} ${markers[i % 4]}` };
        return task;
      },
    });
    const summary = summarizeChatGroup(group);
    expect(summary.requests).toBe(12);
    expect(summary.ok).toBe(9);
    expect(summary.valid).toBe(3);
    expect(summary.jsonOk).toBe(3);
    expect(summary.truncated).toBe(3);
    expect(summary.serverErrors).toBe(3);
    expect(summary.statusCounts["200"]).toBe(9);
    expect(summary.statusCounts["500"]).toBe(3);
  });

  test("the budget guard stops dispatch and the group records what was not sent", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 5 }));
    const ctx = context(fake);
    ctx.guard = new BudgetGuard(0.005, () => costUsd(ctx.usage).total);
    const group = await runGroup(ctx, { phase: "test", key: "budget", concurrency: 2, requests: 12, settings: {}, build: extraction });
    const summary = summarizeChatGroup(group);
    expect(summary.dispatched).toBe(1);
    expect(summary.statusCounts["not dispatched"]).toBe(11);
    expect(group.samples.find((s) => s.error?.startsWith("not dispatched: Budget guard"))).toBeDefined();
  });

  test("the overload phase records 429 responses and the recovery of the token bucket", async () => {
    // The account of the server reads the clock of the test. The clock moves only when the phase sleeps, and the phase sleeps only in the recovery. So the group sees an account without refill at each speed of the machine, and the 429 answers do not depend on the time between the two rounds.
    let clock = 0;
    const fake = track(startFakeCerebras({ chunkDelayMs: 2, bucketCapacity: 12_000, refillMs: 1_000, now: () => clock }));
    const ctx = context(fake, { bucket: new TokenBucket(12_000, () => clock), sleep: async (ms) => { clock += ms; } });
    const result = await overloadPhase(ctx, { ...DEFAULT_TEST_PLAN, overloadRounds: 2 }, 12_000);
    const summary = summarizeChatGroup(result.groups[0]);
    expect(summary.requests).toBe(64);
    expect(summary.ok + summary.rateLimited).toBe(64);
    expect(summary.rateLimited).toBeGreaterThan(0);
    expect(summary.ok).toBeGreaterThan(0);
    expect(result.groups[0].peakInFlight).toBeLessThanOrEqual(32);
    const rejected = result.groups[0].samples.find((s) => s.status === 429)!;
    expect(rejected.retryAfterSec).toBe(60);
    expect(rejected.errorBody).toContain("token_quota_exceeded");
    // The group drained the account. The first poll of the recovery reads it below the level that the phase waits for, and a poll after one wait reads it full again.
    expect(result.recovery.samples[0]!.remaining).toBeLessThan(11_000);
    expect(result.recovery.samples.at(-1)!.remaining).toBeGreaterThanOrEqual(11_000);
    expect(ctx.bucket!.outstanding).toBe(0);
  }, 90_000);

  test("the quota wait polls until the provider reports a full bucket", async () => {
    const { now, sleep } = manualClock();
    const fake = track(startFakeCerebras({ bucketCapacity: 12_000, refillMs: 1_200, chunkDelayMs: 0, now }));
    const ctx = context(fake, { now, sleep });
    const full = await waitForQuota(ctx, 11_000, 20);
    expect(full.samples).toHaveLength(1);
    expect(full.limitTokensMinute).toBe(12_000);
    const big = await ctx.cerebras.chat({ model: "qwen-3.8-27b", reasoning_effort: "none", max_completion_tokens: 16, messages: [{ role: "user", content: "x".repeat(40_000) }] });
    expect(big.status).toBe(200);
    const waited = await waitForQuota(ctx, 11_000, 100);
    // Each wait of the phase moves the clock of the test by 250 ms. So the account is full at the fifth sample, 1,000 ms after the first.
    expect(waited.samples).toHaveLength(5);
    expect(waited.samples.map((s) => s.atMs)).toEqual([0, 250, 500, 750, 1_000]);
    expect(waited.waitMs).toBe(1_000);
    expect(waited.samples[0].remaining).toBeLessThan(11_000);
    expect(waited.samples.at(-1)!.remaining).toBeGreaterThanOrEqual(11_000);
    const again = await ctx.cerebras.chat({ model: "qwen-3.8-27b", reasoning_effort: "none", max_completion_tokens: 16, messages: [{ role: "user", content: "x".repeat(40_000) }] });
    expect(again.status).toBe(200);
    // The wait stops at its limit of 300 ms on the clock of the test, although the account is not full.
    const limited = await waitForQuota(ctx, 11_000, 100, 300);
    expect(limited.samples.map((s) => s.atMs)).toEqual([0, 250, 500]);
    expect(limited.waitMs).toBe(500);
    expect(limited.samples.at(-1)!.remaining).toBeLessThan(11_000);
  });

  const measured = (trial: { requests: QuotaRequest[] }) => trial.requests.filter((r) => r.role !== "poll");
  const polls = (trial: { requests: QuotaRequest[] }) => trial.requests.filter((r) => r.role === "poll");
  const within = (value: number | undefined, low: number, high: number) => {
    expect(value).toBeGreaterThanOrEqual(low);
    expect(value).toBeLessThan(high);
  };

  test("the quota phase records the reservations of concurrent requests and their release at completion", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000, refillMs: 600_000, holdMs: 80 }));
    const ctx = context(fake, { bucket: new TokenBucket(150_000), sleep: async () => {} });
    const result = await quotaPhase(ctx, [QUOTA_TRIALS[0]!]);
    const trial = result.trials[0]!;
    const mine = measured(trial);
    expect(result.limitTokensMinute).toBe(150_000);
    expect(mine.map((r) => r.role)).toEqual(["gate", ...Array<QuotaRequest["role"]>(20).fill("burst"), "after"]);
    expect(mine.every((r) => r.status === 200)).toBe(true);
    expect(polls(trial)).toHaveLength(1);
    expect(trial.releasedAfterMs).toBeGreaterThanOrEqual(0);
    // The reservation is the completion limit plus the prompt estimate: 7,025 tokens.
    within(mine[0]!.remainingTokensMinute, 142_900, 143_000);
    // 18 of the 20 reservations are in the account at the same time.
    within(Math.min(...mine.map((r) => r.remainingTokensMinute!)), 9_800, 10_500);
    // The account released the reservations when the responses ended. The request that follows needs only its own reservation.
    expect(mine.at(-1)).toMatchObject({ role: "after", status: 200 });
    expect(trial.afterDelayMs).toBeGreaterThanOrEqual(0);
    within(mine.at(-1)!.remainingTokensMinute, 142_000, 143_000);
    expect(fake.state.bodies.slice(0, 22).every((b) => b.max_completion_tokens === 7_000 && b.reasoning_effort === "none" && !("response_format" in b))).toBe(true);
    expect(ctx.bucket!.outstanding).toBe(0);
  }, 10_000);

  test("the quota phase records the reservation of each kind of request, and the reservation that a rejected request keeps", async () => {
    // The clock of the server does not move, so its account does not refill. Each remaining value below is then a function of the requests alone, at each speed of the machine.
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000, now: () => 0 }));
    const ctx = context(fake, { sleep: async () => {} });
    const result = await quotaPhase(ctx, QUOTA_TRIALS.slice(1));
    const [plain, bounded, strings, rejectedNoLimit, rejectedLimit, unlimited, large] = result.trials.map((t) => measured(t));
    expect(result.trials.map((t) => t.requests.length)).toEqual([2, 2, 6, 53, 53, 51, 51]);
    for (const requests of [plain!, bounded!, strings!, unlimited!, large!]) expect(requests.every((r) => r.status === 200)).toBe(true);
    for (const requests of [rejectedNoLimit!, rejectedLimit!]) expect(requests.every((r) => r.status === 400)).toBe(true);
    // Without a limit the reservation is 16,384 tokens plus the prompt estimate, for a plain prompt and for a request with a schema.
    within(plain![0]!.remainingTokensMinute, 133_500, 134_000);
    within(bounded![0]!.remainingTokensMinute, 133_500, 134_000);
    within(strings![0]!.remainingTokensMinute, 133_500, 134_000);
    // The limit -1 reserves 16,390 tokens, the same number as a request without a limit. Each poll before it reserves 22 tokens and leaves 19 in the account.
    const firstPoll = polls(result.trials[4]!)[0]!.remainingTokensMinute!;
    within(unlimited![0]!.remainingTokensMinute! - firstPoll, 22 - 50 * 19 - 16_390, 22 - 50 * 19 - 16_390 + 50);
    // A limit of 40,961 reserves the same 16,390 tokens. It follows the 50 polls of the trial before.
    const lastPoll = polls(result.trials[5]!)[0]!.remainingTokensMinute!;
    within(large![0]!.remainingTokensMinute! - lastPoll, 22 - 50 * 19 - 16_390, 22 - 50 * 19 - 16_390 + 100);
    // This server releases the reservation of each accepted request at completion, so the first poll of each of these trials reports a full account.
    expect(result.trials.slice(0, 3).map((t) => polls(t).length)).toEqual([1, 1, 1]);
    // A request that the API rejects keeps its reservation: 16,393 tokens without a limit, and 265 tokens with a limit of 256.
    within(rejectedNoLimit![1]!.remainingTokensMinute! - rejectedNoLimit![0]!.remainingTokensMinute!, -16_800, -16_000);
    within(rejectedNoLimit![2]!.remainingTokensMinute! - rejectedNoLimit![1]!.remainingTokensMinute!, -16_800, -16_000);
    within(rejectedLimit![1]!.remainingTokensMinute! - rejectedLimit![0]!.remainingTokensMinute!, -300, -250);
    within(rejectedLimit![2]!.remainingTokensMinute! - rejectedLimit![1]!.remainingTokensMinute!, -300, -250);
    // This server does not refill, so no poll of the last four trials reports a full account.
    for (const trial of result.trials.slice(4)) {
      expect(polls(trial)).toHaveLength(50);
      expect(trial.releasedAfterMs).toBeNull();
    }
    const bodies = fake.state.bodies;
    expect(bodies).toHaveLength(218);
    const [plainBody, boundedBody, stringBody, rejectedNoLimitBody, rejectedLimitBody, unlimitedBody, largeBody] = [bodies[0]!, bodies[2]!, bodies[4]!, bodies[10]!, bodies[63]!, bodies[116]!, bodies[167]!];
    for (const body of [plainBody, boundedBody, stringBody, rejectedNoLimitBody]) expect("max_completion_tokens" in body).toBe(false);
    expect("response_format" in plainBody).toBe(false);
    for (const body of [boundedBody, stringBody]) expect(body.response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
    for (const body of [rejectedNoLimitBody, rejectedLimitBody]) {
      expect(body.response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true, schema: { type: "array" } } });
    }
    expect(rejectedLimitBody.max_completion_tokens).toBe(256);
    expect(unlimitedBody.max_completion_tokens).toBe(-1);
    expect(largeBody.max_completion_tokens).toBe(40_961);
    expect(bodies.filter((b) => b.max_completion_tokens === 16 && !("response_format" in b))).toHaveLength(203);
  }, 60_000);

  test("the quota phase records each rejected request of a trial and waits between the attempts", async () => {
    // The account of 10,000 tokens admits the requests with a limit. A request without a limit needs 16,390 tokens, and the limit -1 needs the same number.
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 10_000, refillMs: 200 }));
    const lines: string[] = [];
    const waits: number[] = [];
    const ctx = context(fake, {
      log: (line) => lines.push(line),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const result = await quotaPhase(ctx);
    expect(result.limitTokensMinute).toBe(10_000);
    for (const trial of [result.trials[1]!, result.trials[2]!, result.trials[3]!, result.trials[4]!, result.trials[6]!, result.trials[7]!]) {
      expect(measured(trial)).toHaveLength(25);
      expect(measured(trial).every((r) => r.role === "gate" && r.status === 429 && r.retryAfterSec === 60)).toBe(true);
      expect(polls(trial)).toHaveLength(1);
    }
    expect(measured(result.trials[0]!).every((r) => r.status === 200)).toBe(true);
    expect(measured(result.trials[5]!).every((r) => r.status === 400)).toBe(true);
    expect(waits.filter((ms) => ms === 5_000)).toHaveLength(144);
    expect(waits.filter((ms) => ms === 1_000)).toHaveLength(2);
    expect(waits).toHaveLength(154);
    expect(lines.filter((line) => line.includes("the account rejects the request"))).toHaveLength(6);
    // The account holds no reservation after each trial of this server, so each poll reports a full account.
    expect(lines.filter((line) => line.includes("the account was full again"))).toHaveLength(8);
    expect(lines.filter((line) => line.includes("the account was not full again"))).toHaveLength(0);
  }, 50_000);

  test("the quota phase reads the account until a reservation that stays after the response is gone", async () => {
    const { now, sleep, scheduleHoldRelease } = manualClock(50);
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000, refillMs: 600_000, holdAfterMs: 500, now, scheduleHoldRelease }));
    const ctx = context(fake, { now, sleep });
    const result = await quotaPhase(ctx, [QUOTA_TRIALS[0]!, QUOTA_TRIALS[1]!, QUOTA_TRIALS[2]!, QUOTA_TRIALS[3]!, QUOTA_TRIALS[6]!]);
    const [burst, plain, bounded, strings, unlimited] = result.trials;
    // A plain prompt and a request with a completion limit do not keep their reservation.
    for (const trial of [burst!, plain!, unlimited!]) {
      expect(polls(trial)).toHaveLength(1);
      expect(trial.releasedAfterMs).toBe(0);
    }
    // This server keeps the reservation of 16,400 tokens for 500 ms. The account of 150,000 tokens holds nine of them. Each poll moves the clock of the test by 50 ms. So the eleventh poll is the first that reports a full account, 500 ms after the last response.
    expect(measured(strings!).map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    for (const trial of [bounded!, strings!]) {
      expect(polls(trial)).toHaveLength(11);
      expect(trial.releasedAfterMs).toBe(500);
      expect(polls(trial).at(-1)!.remainingTokensMinute).toBeGreaterThan(148_000);
    }
    expect(measured(bounded!)[0]!.remainingTokensMinute).toBeLessThan(134_000);
  }, 20_000);

  test("the quota phase reads the account until the refill removes the reservations of rejected requests", async () => {
    // The server refills 100,000 tokens per second, so it removes the three kept reservations of 16,400 tokens in about half a second. Each poll moves the clock of the test by 50 ms. So the ninth poll is the first that reports a full account, 400 ms after the last response.
    const { now, sleep } = manualClock(50);
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000, refillMs: 1_500, now }));
    const ctx = context(fake, { now, sleep });
    const result = await quotaPhase(ctx, [QUOTA_TRIALS[4]!, QUOTA_TRIALS[5]!]);
    const [rejectedNoLimit, rejectedLimit] = result.trials;
    for (const trial of result.trials) expect(measured(trial).map((r) => r.status)).toEqual([400, 400, 400]);
    const first = polls(rejectedNoLimit!);
    expect(first).toHaveLength(9);
    expect(rejectedNoLimit!.releasedAfterMs).toBe(400);
    // Each poll reports more remaining tokens than the poll before, until the account is full.
    const remaining = first.map((r) => r.remainingTokensMinute!);
    expect(remaining.every((value, i) => i === 0 || value > remaining[i - 1]!)).toBe(true);
    expect(remaining.at(-1)!).toBeGreaterThanOrEqual(148_000);
    // A limit of 256 tokens keeps only 792 tokens in the account, so the first poll reports a full account.
    expect(polls(rejectedLimit!)).toHaveLength(1);
    expect(rejectedLimit!.releasedAfterMs).toBe(0);
    // The time of each request counts from the start of its trial on the clock of the test.
    for (const trial of result.trials) expect(trial.requests[0]!.atMs).toBe(0);
  });

  test("the quota phase stops reading the account after 50 polls", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000, refillMs: 600_000, holdAfterMs: 60_000 }));
    const lines: string[] = [];
    const ctx = context(fake, { sleep: (ms) => Bun.sleep(Math.min(ms, 1)), log: (line) => lines.push(line) });
    const result = await quotaPhase(ctx, [QUOTA_TRIALS[2]!, QUOTA_TRIALS[3]!]);
    const [bounded, strings] = result.trials;
    // This server keeps the reservation of 16,400 tokens for 60 seconds. Five requests of the second trial hold 82,000 of the 150,000 tokens.
    expect(measured(strings!).map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    for (const trial of [bounded!, strings!]) {
      expect(measured(trial).every((r) => r.status === 200)).toBe(true);
      expect(polls(trial)).toHaveLength(50);
      expect(trial.releasedAfterMs).toBeNull();
    }
    expect(lines.filter((line) => line.includes("the account was not full again within 50 polls"))).toHaveLength(2);
  }, 30_000);

  test("the request on the wire carries the settings of the workload and of each role", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000 }));
    const low = { effort: "low", maxTokens: 1536, temperature: 0.2 };
    const group = await runGroup(context(fake), {
      phase: "test",
      key: "wire",
      concurrency: 1,
      requests: 2,
      settings: {},
      build: (i) => ({ body: extractionBody(3, i % 2 ? { maxTokens: 1536, temperature: 0.2 } : low), schema: EXTRACTION_SCHEMA }),
    });
    expect(group.samples.every((s) => s.valid)).toBe(true);
    const [withEffort, withoutEffort] = fake.state.bodies;
    expect(withEffort).toMatchObject({ model: "qwen-3.8-27b", reasoning_effort: "low", max_completion_tokens: 1536, temperature: 0.2, stream: true, stream_options: { include_usage: true } });
    expect(withEffort.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "extraction", strict: true, schema: EXTRACTION_SCHEMA } });
    expect(withEffort.messages).toHaveLength(2);
    expect("reasoning_effort" in withoutEffort).toBe(false);
    expect(withoutEffort.max_completion_tokens).toBe(1536);
    const hard = roleBody(ROLES[8], 0);
    expect(hard).toMatchObject({ reasoning_effort: "high", max_completion_tokens: 8192, temperature: 0.2, stream: true });
    expect(roleBody(ROLES[0], 0).reasoning_effort).toBe("none");
    expect(ROLES.map((r) => [r.task, r.effort, r.maxTokens])).toEqual([
      ["Query expansion", "none", 512],
      ["Research planning", "low", 2048],
      ["Evidence extraction", "none", 1536],
      ["Evidence extraction", "low", 1536],
      ["Branch analysis", "low", 2048],
      ["Gap analysis", "low", 2048],
      ["Gap analysis", "medium", 2048],
      ["Contradiction resolution", "medium", 4096],
      ["Exceptional hard reasoning", "high", 8192],
    ]);
  });

  test("the capability phase retries a 429 and a 5xx answer, and runs the control probes", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000 }));
    const lines: string[] = [];
    const ctx = context(fake, { sleep: async () => {}, log: (line) => lines.push(line) });
    fake.state.failures.push({ status: 429, left: 1 }, { status: 500, left: 1 });
    const result = await capabilitiesPhase(ctx);
    const probes = result.results.filter((r) => !r.control);
    const controls = result.results.filter((r) => r.control);
    expect(probes.map((r) => r.name)).toEqual(PROBES.map((p) => p.name));
    expect(probes.every((r) => probeVerdict(r) !== "inconclusive")).toBe(true);
    expect(controls).toHaveLength(CONTROL_REQUESTS);
    expect(controls[0]).toMatchObject({ attempts: 3, matched: true, status: 200, model: "qwen-3.8-27b", fingerprint: "fp_fake_fingerprint" });
    expect(result.retries).toBe(2);
    expect(result.inconclusive).toBe(0);
    expect(result.controls).toEqual({ total: CONTROL_REQUESTS, matched: CONTROL_REQUESTS });
    expect(result.endedAt >= result.at).toBe(true);
    expect(lines.filter((line) => line.startsWith("  retry"))).toHaveLength(2);
  }, 35_000);

  test("a persistent 429 leaves a probe without an answer, and a changed answer marks the control probes", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 0, bucketCapacity: 150_000 }));
    const lines: string[] = [];
    const ctx = context(fake, { sleep: async () => {}, log: (line) => lines.push(line) });
    fake.state.ignoreEffortNone = true;
    fake.state.failures.push({ status: 429, left: 8 });
    const result = await capabilitiesPhase(ctx);
    const probes = result.results.filter((r) => !r.control);
    // The first two control probes with `none` use the eight forced answers: three attempts each, then two attempts of the next control.
    expect(result.controls).toEqual({ total: CONTROL_REQUESTS - 2, matched: CONTROL_REQUESTS / 2 });
    expect(result.inconclusive).toBe(2);
    expect(probes.every((r) => probeVerdict(r) !== "inconclusive")).toBe(true);
    expect(probes.find((r) => r.name === "reasoning_effort none")).toMatchObject({ status: 200 });
    expect(probes.find((r) => r.name === "reasoning_effort none")!.observation).toContain("reasoning 12");
    expect(lines.some((line) => line.includes("control probe gave another answer"))).toBe(true);
    expect(lines.filter((line) => line.includes("inconclusive after 3 attempts"))).toHaveLength(2);
  }, 35_000);
});

const DEFAULT_TEST_PLAN = {
  levels: [4, 16, 32],
  perLevel: 32,
  samples: 2,
  overloadRounds: 2,
  jevSequential: 2,
  jevRounds: 1,
  throughput: { effort: "low", maxTokens: 1536, temperature: 0.2 },
};

describe("report", () => {
  test("merging keeps the text outside the generated block", () => {
    const fresh = mergeReport(null, `${GENERATED_START}\nfirst\n${GENERATED_END}`, "Title");
    expect(fresh).toContain("# Title");
    expect(fresh).toContain("first");
    const merged = mergeReport(`# Title\n\nReading.\n\n${GENERATED_START}\nfirst\n${GENERATED_END}\n\nAfter.\n`, `${GENERATED_START}\nsecond\n${GENERATED_END}`, "Title");
    expect(merged).toBe(`# Title\n\nReading.\n\n${GENERATED_START}\nsecond\n${GENERATED_END}\n\nAfter.\n`);
    expect(mergeReport("No block.\n", "added", "Title")).toBe("No block.\n\nadded\n");
  });
});

describe("command line end to end against offline copies", () => {
  const script = `${import.meta.dir}/provider-throughput.ts`;

  async function cli(args: string[], env: Record<string, string>) {
    const child = Bun.spawn(["bun", script, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  }

  test("run and report produce the data file and the report", async () => {
    const fake = track(startFakeCerebras({ chunkDelayMs: 4, bucketCapacity: 150_000, refillMs: 0 }));
    const jev = track(startFakeTypesafe({ delayMs: 15 }));
    const folder = await createScratch("spike");
    const data = `${folder}/data.json`;
    const reportFile = `${folder}/report.md`;
    const env = {
      CEREBRAS_API_KEY: FAKE_CEREBRAS_KEY,
      CEREBRAS_BASE_URL: fake.baseUrl,
      TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY,
      TYPESAFE_BASE_URL: jev.baseUrl,
    };
    const args = ["--per-level", "32", "--samples", "2", "--jev-sequential", "3", "--jev-rounds", "1", "--data", data];
    try {
    const run = await cli(["run", "--phases", "capabilities,quota,throughput,modes,roles,jev", ...args], env);
    expect(run.code).toBe(0);
    const saved = (await Bun.file(data).json()) as RunDataLike;
    expect(saved.runs).toHaveLength(1);
    expect(saved.runs[0].phases).toEqual(["capabilities", "quota", "throughput", "modes", "roles", "jev"]);
    // Each run records the delay of the event loop of the client and the load of the machine.
    expect(saved.runs[0].client!.loopDelayMs.n).toBeGreaterThan(10);
    expect(saved.runs[0].client!.cpus).toBeGreaterThan(0);
    expect(saved.runs[0].client!.loadAverageStart).toHaveLength(3);
    expect(saved.quota!.trials.map((t) => t.requests.filter((r) => r.role !== "poll").length)).toEqual([22, 1, 1, 5, 3, 3, 1, 1]);
    expect(saved.throughput!.groups.map((g) => g.concurrency)).toEqual([4, 16, 32]);
    for (const group of saved.throughput!.groups) {
      expect(group.peakInFlight).toBe(group.concurrency);
      expect(group.samples.every((s) => s.valid)).toBe(true);
    }
    expect(fake.state.peak).toBe(32);
    expect(saved.capabilities!.results.length).toBeGreaterThan(50);
    expect(saved.modes!.groups).toHaveLength(5);
    expect(saved.roles!.groups).toHaveLength(9);
    expect(saved.jev!.groups.find((g) => g.key === "classify, 32 streams")!.peakInFlight).toBe(32);
    expect(saved.firstResponse!.headers["x-ratelimit-limit-tokens-minute"]).toBe("150000");
    expect(saved.environment.network!.roundTripMs).toHaveLength(20);

    const reported = await cli(["report", "--data", data, "--report", reportFile], env);
    expect(reported.code).toBe(0);
    const report = await Bun.file(reportFile).text();
    expect(report).toContain("# Provider throughput before Milestone 1");
    expect(report).toContain("## Streaming throughput by concurrency level");
    expect(report).toContain("### Sequential requests");
    expect(report).toContain("Classify: `choice` with 4 criteria");
    expect(report).toContain("Judge: `noul`");
    expect(report).toContain("Score: `score` with 5 levels");
    expect(report).toContain("## Token usage and cost");
    expect(report).toContain("jev-1.14.0");
    expect(report).toContain("```csv");
    expect(report).toContain("## Quota account of the provider");
    expect(report).toContain("### Quota requests (45 rows)");
    expect(report).toContain("at poll 1,");
    expect(report).toContain("## Client delay and machine load");
    expect(report).toContain("Event loop delay p50 (ms)");

    await Bun.write(reportFile, report.replace("# Provider throughput before Milestone 1", "# Hand-written reading\n\n# Provider throughput before Milestone 1"));
    await cli(["report", "--data", data, "--report", reportFile], env);
    expect(await Bun.file(reportFile).text()).toContain("# Hand-written reading");

    // The provider changes its behavior, and the phase runs again.
    fake.state.ignoreEffortNone = true;
    // The descriptor keeps the earlier file in place, so its number differs from the number of the new file at the path.
    const earlier = openSync(data, "r");
    const again = await cli(["run", "--phases", "capabilities", "--data", data], env);
    expect(again.code).toBe(0);
    expect(statSync(data).ino).not.toBe(fstatSync(earlier).ino);
    closeSync(earlier);
    const rerun = (await Bun.file(data).json()) as RunDataLike;
    expect(rerun.runs).toHaveLength(2);
    expect(rerun.superseded).toHaveLength(1);
    expect(rerun.superseded[0].phase).toBe("capabilities");
    expect(rerun.superseded[0].results).toHaveLength(PROBES.length + CONTROL_REQUESTS);
    expect(rerun.capabilities!.controls).toEqual({ total: CONTROL_REQUESTS, matched: CONTROL_REQUESTS / 2 });
    expect(rerun.throughput!.groups).toHaveLength(3);
    await cli(["report", "--data", data, "--report", reportFile], env);
    const changed = await Bun.file(reportFile).text();
    expect(changed).toContain("# Hand-written reading");
    expect(changed).toContain("## Superseded attempts");
    expect(changed).toContain("gave another answer than the last run");
    expect(changed).toContain(`Control probes: ${CONTROL_REQUESTS / 2} of ${CONTROL_REQUESTS} gave the expected answer`);
    expect(existsSync(lockPath(data))).toBe(false);

    // A second run stops while another run writes the same data file.
    const hold = lockData(data);
    const second = await cli(["run", "--phases", "jev", "--data", data], env);
    hold();
    expect(second.code).toBe(1);
    expect(second.stderr).toContain(`STOPPED: another run (process ${process.pid}) writes this data file`);
    expect((await Bun.file(data).json() as RunDataLike).runs).toHaveLength(2);
    // The rename moved each temporary file, so no temporary file stays next to the data file.
    expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await removeScratch(folder);
    }
  }, 60_000);

  test("a data file that is there and does not parse stops the run and the report, and the file stays", async () => {
    const fake = track(startFakeCerebras({}));
    const folder = await createScratch("spike");
    const data = `${folder}/data.json`;
    const env = { CEREBRAS_API_KEY: FAKE_CEREBRAS_KEY, CEREBRAS_BASE_URL: fake.baseUrl };
    try {
      // An interrupt during a write leaves a part of the file, or an empty file.
      for (const content of ['{"schemaVersion": 1, "runs": [', "", "[]", '{"schemaVersion": 2, "runs": []}']) {
        writeFileSync(data, content);
        const run = await cli(["run", "--phases", "capabilities", "--data", data], env);
        expect(run.code).toBe(1);
        expect(run.stderr).toContain(`STOPPED: The data file ${data} exists`);
        expect(readFileSync(data, "utf8")).toBe(content);
        const reported = await cli(["report", "--data", data, "--report", `${folder}/report.md`], env);
        expect(reported.code).toBe(1);
        expect(reported.stderr).toContain(`STOPPED: The data file ${data} exists`);
        expect(existsSync(`${folder}/report.md`)).toBe(false);
        expect(existsSync(lockPath(data))).toBe(false);
      }
      // The command stopped before it sent a request to the provider.
      expect(fake.state.requests).toBe(0);
    } finally {
      await removeScratch(folder);
    }
  }, 60_000);

  test("a missing credential, a rejected credential and a missing model block the run", async () => {
    const fake = track(startFakeCerebras({ models: ["gpt-oss-120b"] }));
    const folder = await createScratch("spike");
    try {
    const args = ["--phases", "capabilities", "--data", `${folder}/data.json`];
    const missing = await cli(["run", ...args], { CEREBRAS_API_KEY: "", TYPESAFE_API_KEY: "" });
    expect(missing.code).toBe(2);
    expect(missing.stdout + missing.stderr).toContain("BLOCKED: missing credential CEREBRAS_API_KEY");
    const rejected = await cli(["run", ...args], { CEREBRAS_API_KEY: "wrong", CEREBRAS_BASE_URL: fake.baseUrl });
    expect(rejected.code).toBe(2);
    expect(rejected.stdout + rejected.stderr).toContain("qwen-3.8-27b");
    const absent = await cli(["run", ...args], { CEREBRAS_API_KEY: FAKE_CEREBRAS_KEY, CEREBRAS_BASE_URL: fake.baseUrl });
    expect(absent.code).toBe(2);
    expect(absent.stdout + absent.stderr).toContain("does not list the model qwen-3.8-27b");
    expect(await Bun.file(`${folder}/data.json`).exists()).toBe(false);
    } finally {
      await removeScratch(folder);
    }
  }, 60_000);
});

interface RunDataLike {
  runs: { phases: string[]; client?: { loopDelayMs: { n: number }; cpus: number; loadAverageStart: number[] } }[];
  superseded: { phase: string; results: unknown[] }[];
  quota: { trials: { requests: { role: string }[] }[] } | null;
  throughput: { groups: { concurrency: number; peakInFlight: number; samples: { valid?: boolean }[] }[] } | null;
  capabilities: { results: unknown[]; controls: { total: number; matched: number } } | null;
  modes: { groups: unknown[] } | null;
  roles: { groups: unknown[] } | null;
  jev: { groups: { key: string; peakInFlight: number }[] } | null;
  firstResponse: { headers: Record<string, string> } | null;
  environment: { network: { roundTripMs: number[] } | null };
}

describe("the scratch directories of this file", () => {
  test("the file makes each scratch directory with createScratch", () => {
    // The pattern has no full name of a function, so the source of this test does not match it.
    expect(readFileSync(import.meta.path, "utf8")).not.toMatch(/mk(d)?temp/i);
  });

  test("a test that ends at its limit leaves no scratch directory of the file", async () => {
    // The block finally of the test removes the directory. Bun exits at the limit of a test, before that block runs.
    const run = await interruptedScratch({ shape: "body", ends: "limit", labels: ["spike"] });
    expect(run.output).toContain("this test timed out after");
    expect(run.made).toHaveLength(1);
    expect(run.unregistered).toEqual([]);
    expect(run.left).toEqual([]);
    expect(run.processes).toEqual([]);
  }, SCRATCH_LIMIT);
});

// Each test of this file removes its scratch directory before it ends.
afterAll(() => {
  expect(leftScratch(), "A scratch directory of a test of this file is still there.").toEqual([]);
});
