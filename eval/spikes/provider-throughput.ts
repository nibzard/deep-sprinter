#!/usr/bin/env bun
// Measures Cerebras qwen-3.8-27b and TypeSafe Jev for the pre-Milestone 1 spike (spec.md §14).
// See eval/spikes/README.md for the options.

import { rename, unlink } from "node:fs/promises";
import { cpus, loadavg } from "node:os";
import { CerebrasClient } from "./lib/cerebras";
import { lockData, type PhaseResult, type RunData, type RunRecord } from "./lib/data";
import { BudgetGuard, TokenBucket, addUsage, costUsd, emptyUsage, mergeUsage, worstCaseUsd } from "./lib/limits";
import {
  DEFAULT_PLAN,
  PHASES,
  capabilitiesPhase,
  jevPhase,
  modesPhase,
  overloadPhase,
  preflightTokens,
  quotaPhase,
  rolesPhase,
  sendChat,
  summarizeChatGroup,
  summarizeJev,
  throughputPhase,
  type CapabilitiesResult,
  type ChatGroup,
  type JevGroup,
  type PhaseContext,
  type QuotaResult,
  type PhaseName,
  type Plan,
} from "./lib/phases";
import { mergeReport, renderReport } from "./lib/report";
import { counts, distribution, startLoopMonitor } from "./lib/stats";
import { TypesafeClient } from "./lib/typesafe";
import { JEV_SHAPES, QWEN_MODEL } from "./lib/workloads";

const ROOT = `${import.meta.dir}/../..`;
const DATA_FILE = "eval/reports/data/pre-m1-provider-throughput.json";
const REPORT_FILE = "eval/reports/pre-m1-provider-throughput.md";
const REPORT_TITLE = "Provider throughput before Milestone 1";
const CEREBRAS_DEFAULT = "https://api.cerebras.ai/v1";
const TYPESAFE_DEFAULT = "https://api.typesafe.ai/v1";
const DEFAULT_BUDGET_USD = 6;

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_BLOCKED = 2;

interface Options {
  command: "run" | "report" | "help";
  phases: PhaseName[];
  data: string;
  report: string;
  budgetUsd: number;
  admission: boolean;
  perLevel: number;
  samples: number;
  overloadRounds: number;
  jevSequential: number;
  jevRounds: number;
}

function parseArgs(argv: string[]): Options {
  const out: Options = {
    command: "help",
    phases: PHASES,
    data: `${ROOT}/${DATA_FILE}`,
    report: `${ROOT}/${REPORT_FILE}`,
    budgetUsd: DEFAULT_BUDGET_USD,
    admission: true,
    perLevel: DEFAULT_PLAN.perLevel,
    samples: DEFAULT_PLAN.samples,
    overloadRounds: DEFAULT_PLAN.overloadRounds,
    jevSequential: DEFAULT_PLAN.jevSequential,
    jevRounds: DEFAULT_PLAN.jevRounds,
  };
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  if (argv[0] === "run" || argv[0] === "report") out.command = argv[0];
  if (value("--phases")) out.phases = String(value("--phases")).split(",").map((p) => p.trim()) as PhaseName[];
  if (value("--data")) out.data = String(value("--data"));
  if (value("--report")) out.report = String(value("--report"));
  if (value("--budget-usd")) out.budgetUsd = Number(value("--budget-usd"));
  if (argv.includes("--no-admission")) out.admission = false;
  const counts: { [K in "perLevel" | "samples" | "overloadRounds" | "jevSequential" | "jevRounds"]: string } = {
    perLevel: "--per-level",
    samples: "--samples",
    overloadRounds: "--overload-rounds",
    jevSequential: "--jev-sequential",
    jevRounds: "--jev-rounds",
  };
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
    const flag = counts[key];
    if (value(flag)) out[key] = Number(value(flag));
  }
  return out;
}

const usageText = () =>
  [
    "Usage:",
    `  bun run eval/spikes/provider-throughput.ts run [--phases ${PHASES.join(",")}]`,
    "    [--data FILE] [--budget-usd N] [--no-admission] [--per-level N] [--samples N]",
    "    [--overload-rounds N] [--jev-sequential N] [--jev-rounds N]",
    "  bun run eval/spikes/provider-throughput.ts report [--data FILE] [--report FILE]",
    "",
    "Environment: CEREBRAS_API_KEY, TYPESAFE_API_KEY, CEREBRAS_BASE_URL, TYPESAFE_BASE_URL.",
  ].join("\n");

const log = (line: string) => console.log(line);
const absolute = (file: string) => (file.startsWith("/") ? file : `${process.cwd()}/${file}`);

/** Prints why the command stops before it does its work, and gives the exit code of an error. */
function stopped(error: unknown): number {
  console.error(`STOPPED: ${error instanceof Error ? error.message : String(error)}`);
  return EXIT_ERROR;
}

/** Reads the data file, or `null` when no file is there. A file that is there and cannot be read is an error: the command must not replace the ledger. */
async function loadData(file: string): Promise<RunData | null> {
  const path = absolute(file);
  if (!(await Bun.file(path).exists())) return null;
  const keep = "The command stops and keeps that file. Repair the file, or move it away to start a new ledger.";
  let reason = "";
  const json = await Bun.file(path).json().catch((error: Error) => {
    reason = ` (${error.message})`;
    return undefined;
  });
  if (json === undefined) throw new Error(`The data file ${file} exists and cannot be read as JSON${reason}. ${keep}`);
  if (typeof json !== "object" || json === null || json.schemaVersion !== 1) throw new Error(`The data file ${file} exists and is not a data file of version 1. ${keep}`);
  return json as RunData;
}

async function saveData(file: string, data: RunData): Promise<void> {
  data.updatedAt = new Date().toISOString();
  const path = absolute(file);
  // The rename puts the whole file in place at once, so an interrupt leaves the earlier file or the new one.
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await Bun.write(temporary, `${JSON.stringify(data)}\n`);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function newPlan(options: Options): Plan {
  return {
    ...DEFAULT_PLAN,
    perLevel: options.perLevel,
    samples: options.samples,
    overloadRounds: options.overloadRounds,
    jevSequential: options.jevSequential,
    jevRounds: options.jevRounds,
  };
}

const tally = (values: unknown[]): string =>
  Object.entries(counts(values))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([key, n]) => `${key}: ${n}`)
    .join(", ");

/** One line that describes the result of a phase. */
export function describePhase(phase: PhaseName, value: PhaseResult): string {
  if (phase === "capabilities") {
    const cap = value as CapabilitiesResult;
    return `${cap.results.filter((r) => !r.control).length} probes, HTTP ${tally(cap.results.map((r) => r.status))}, ${cap.inconclusive ?? 0} without a final answer, ${cap.retries ?? 0} sent again`;
  }
  if (phase === "quota") {
    return (value as QuotaResult).trials
      .map((t) => `${t.name}: HTTP ${tally(t.requests.filter((r) => r.role !== "poll").map((r) => r.status))}`)
      .join("; ");
  }
  if (phase === "jev") {
    return (value as { groups: JevGroup[] }).groups
      .map((g) => `${g.key}: total p50/p95 ${Math.round(summarizeJev(g).total.p50)}/${Math.round(summarizeJev(g).total.p95)} ms`)
      .join("; ");
  }
  return (value as { groups: ChatGroup[] }).groups
    .map((g) => {
      const s = summarizeChatGroup(g);
      return `${g.key}: ${s.requests} requests, valid ${s.valid}, HTTP ${tally(Object.entries(s.statusCounts).flatMap(([key, n]) => Array(n).fill(key)))}`;
    })
    .join("; ");
}

/** Moves the result of a phase that is about to run again into the list of superseded results. The spend stays in `runs`. */
function supersede(data: RunData, phase: PhaseName): boolean {
  const value = data[phase] as PhaseResult | null;
  if (!value) return false;
  const results = phase === "capabilities" ? (value as CapabilitiesResult).results.map((r) => ({ ...r, attempts: r.attempts ?? 1 })) : undefined;
  data.superseded.push({ phase, at: value.at, summary: describePhase(phase, value), results });
  data[phase] = null;
  return true;
}

async function networkBaseline(cerebras: CerebrasClient, samples: number): Promise<NonNullable<RunData["environment"]["network"]>> {
  await cerebras.ping();
  await cerebras.ping();
  const roundTripMs: number[] = [];
  for (let i = 0; i < samples; i++) {
    const ping = await cerebras.ping();
    if (ping.status === 200) roundTripMs.push(Math.round(ping.totalMs * 10) / 10);
  }
  return { measuredAt: new Date().toISOString(), roundTripMs };
}

async function run(options: Options): Promise<number> {
  const plan = newPlan(options);
  const unknown = options.phases.filter((p) => !PHASES.includes(p));
  const counts = [plan.perLevel, plan.samples, plan.overloadRounds, plan.jevSequential, plan.jevRounds];
  if (unknown.length || counts.some((n) => !Number.isInteger(n) || n < 1) || !Number.isFinite(options.budgetUsd) || options.budgetUsd <= 0) {
    console.error("Invalid arguments. Each count must be a positive integer, and the budget must be a positive number.");
    return EXIT_ERROR;
  }

  const needsCerebras = options.phases.some((p) => p !== "jev");
  const needsTypesafe = options.phases.includes("jev");
  const missing = [
    ...(needsCerebras && !process.env.CEREBRAS_API_KEY ? ["CEREBRAS_API_KEY"] : []),
    ...(needsTypesafe && !process.env.TYPESAFE_API_KEY ? ["TYPESAFE_API_KEY"] : []),
  ];
  if (missing.length) {
    console.error(`BLOCKED: missing credential ${missing.join(", ")}. Set the environment variable, then run the command again.`);
    return EXIT_BLOCKED;
  }

  const cerebrasBaseUrl = process.env.CEREBRAS_BASE_URL ?? CEREBRAS_DEFAULT;
  const typesafeBaseUrl = process.env.TYPESAFE_BASE_URL ?? TYPESAFE_DEFAULT;
  const cerebras = new CerebrasClient({ baseUrl: cerebrasBaseUrl, apiKey: process.env.CEREBRAS_API_KEY ?? "" });
  const typesafe = new TypesafeClient({ baseUrl: typesafeBaseUrl, apiKey: process.env.TYPESAFE_API_KEY ?? "" });

  const now = () => new Date().toISOString();
  let previous: RunData | null;
  try {
    previous = await loadData(options.data);
  } catch (error) {
    return stopped(error);
  }
  const data: RunData = previous ?? {
    schemaVersion: 1,
    createdAt: now(),
    updatedAt: now(),
    environment: { bunVersion: Bun.version, platform: process.platform, arch: process.arch, cerebrasBaseUrl, typesafeBaseUrl, network: null },
    models: { cerebras: { listedAt: "", status: 0, ids: [] }, typesafe: { listedAt: "", status: 0, names: [] } },
    plan,
    budgetUsd: options.budgetUsd,
    admission: options.admission,
    firstResponse: null,
    capabilities: null,
    quota: null,
    throughput: null,
    modes: null,
    roles: null,
    overload: null,
    jev: null,
    superseded: [],
    runs: [],
  };
  // A data file of an earlier version of the script has no list of superseded results.
  data.superseded ??= [];
  data.plan = plan;
  data.budgetUsd = options.budgetUsd;
  data.admission = options.admission;
  data.environment = { ...data.environment, bunVersion: Bun.version, platform: process.platform, arch: process.arch, cerebrasBaseUrl, typesafeBaseUrl };

  if (needsCerebras) {
    const models = await cerebras.listModels();
    data.models.cerebras = { listedAt: now(), status: models.status, ids: models.ids };
    if (models.status !== 200 || !models.ids.includes(QWEN_MODEL)) {
      console.error(`BLOCKED: Cerebras does not list the model ${QWEN_MODEL} for this account (HTTP ${models.status}; listed: ${models.ids.join(", ") || "none"}).`);
      return EXIT_BLOCKED;
    }
  }
  if (needsTypesafe) {
    const models = await typesafe.listModels();
    data.models.typesafe = { listedAt: now(), status: models.status, names: models.names };
    if (models.status !== 200) {
      console.error(`BLOCKED: the TypeSafe model list is not available (HTTP ${models.status}).`);
      return EXIT_BLOCKED;
    }
  }

  let unlock: () => void;
  try {
    unlock = lockData(absolute(options.data));
  } catch (error) {
    return stopped(error);
  }

  // The run record enters the ledger before the first request, so that the guard and the report count every request.
  const record: RunRecord = { at: now(), phases: options.phases, plan, usage: emptyUsage() };
  data.runs.push(record);
  const spent = () => costUsd(mergeUsage(data.runs.map((r) => r.usage))).total;
  const ctx: PhaseContext = {
    cerebras,
    typesafe,
    usage: record.usage,
    guard: new BudgetGuard(options.budgetUsd, spent),
    bucket: null,
    keepContent: true,
    log,
    sleep: (ms) => Bun.sleep(ms),
  };
  // The saves run one at a time: two writes to the same temporary file can mix their bytes.
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    const next = saving.then(() => saveData(options.data, data));
    saving = next.catch(() => {});
    return next;
  };

  // One small request per provider proves the credential and the model before the phases start.
  let bucketCapacity = 150_000;
  if (needsCerebras) {
    const { rec } = await sendChat(ctx, {
      model: QWEN_MODEL,
      reasoning_effort: "none",
      max_completion_tokens: 16,
      messages: [{ role: "user", content: "Reply with the word ok." }],
    });
    if (rec.status !== 200 || typeof rec.model !== "string") {
      console.error(`BLOCKED: Cerebras did not serve ${QWEN_MODEL} (HTTP ${rec.status ?? "none"} ${rec.error ?? ""} ${rec.errorBody ?? ""})`.trim());
      unlock();
      return EXIT_BLOCKED;
    }
    const limit = Number(rec.rateLimit?.["x-ratelimit-limit-tokens-minute"]);
    if (Number.isFinite(limit) && limit > 0) bucketCapacity = limit;
    if (!data.firstResponse) data.firstResponse = { at: now(), headers: rec.rateLimit ?? {} };
    if (!data.environment.network) data.environment.network = await networkBaseline(cerebras, 20);
  }
  if (needsTypesafe) {
    const first = await typesafe.systemone(JEV_SHAPES.classify(0));
    if (first.status !== 200 || typeof first.model !== "string") {
      console.error(`BLOCKED: TypeSafe did not serve the Jev model (HTTP ${first.status ?? "none"} ${first.errorBody ?? first.error ?? ""})`.trim());
      unlock();
      return EXIT_BLOCKED;
    }
    addUsage(record.usage, { jev: { inputTokens: first.inputTokens ?? 0, outputTokens: first.outputTokens ?? 0 }, jevRequests: 1 });
  }

  const estimate = preflightTokens(plan, options.phases);
  const worstCase = worstCaseUsd("qwen-3.8-27b", estimate.qwenTokens, estimate.qwenTokens) + worstCaseUsd("jev", estimate.jevTokens, 0);
  log(`Plan: phases ${options.phases.join(", ")}; worst-case estimate $${worstCase.toFixed(2)}; spend before this run $${spent().toFixed(4)}; budget $${options.budgetUsd.toFixed(2)}.`);
  if (spent() + worstCase > options.budgetUsd) {
    console.error(`STOPPED: the worst-case estimate of $${worstCase.toFixed(2)} is above the free budget of $${(options.budgetUsd - spent()).toFixed(2)}. Lower the sample counts.`);
    unlock();
    return EXIT_ERROR;
  }
  ctx.bucket = options.admission ? new TokenBucket(bucketCapacity) : null;
  log(`Token bucket capacity from the response headers: ${bucketCapacity} tokens per minute.`);

  const saver = setInterval(() => void save().catch(() => {}), 5_000);
  const monitor = startLoopMonitor();
  const loadAverageStart = loadavg();
  let exit = EXIT_OK;
  try {
    for (const phase of options.phases) {
      log(`=== ${phase}`);
      if (supersede(data, phase)) log("  the earlier result of this phase is kept under superseded results");
      const at = now();
      if (phase === "capabilities") data.capabilities = await capabilitiesPhase(ctx);
      if (phase === "quota") data.quota = await quotaPhase(ctx);
      if (phase === "throughput") data.throughput = { at, groups: (await throughputPhase(ctx, plan, bucketCapacity)).groups };
      if (phase === "modes") data.modes = { at, groups: await modesPhase(ctx, plan) };
      if (phase === "roles") data.roles = { at, groups: await rolesPhase(ctx, plan) };
      if (phase === "overload") data.overload = { at, ...(await overloadPhase(ctx, plan, bucketCapacity)) };
      if (phase === "jev") data.jev = { at, groups: await jevPhase(ctx, plan) };
      await save();
    }
  } catch (e) {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    exit = EXIT_ERROR;
  } finally {
    clearInterval(saver);
    monitor.stop();
    record.client = { loopDelayMs: distribution(monitor.delays), loadAverageStart, loadAverageEnd: loadavg(), cpus: cpus().length };
    await save().catch(() => {});
    unlock();
  }

  const cost = costUsd(record.usage);
  log(`This run: ${record.usage.qwenRequests} Qwen requests and ${record.usage.jevRequests} Jev requests for $${cost.total.toFixed(4)}. All runs: $${spent().toFixed(4)}.`);
  return exit;
}

async function report(options: Options): Promise<number> {
  let data: RunData | null;
  try {
    data = await loadData(options.data);
  } catch (error) {
    return stopped(error);
  }
  if (!data) {
    console.error(`No data file at ${options.data}. Run the "run" command first.`);
    return EXIT_ERROR;
  }
  const existing = await Bun.file(absolute(options.report)).text().catch(() => null);
  const merged = mergeReport(existing, renderReport(data), REPORT_TITLE);
  await Bun.write(absolute(options.report), merged);
  log(`Report written to ${options.report} (${merged.length} characters).`);
  return EXIT_OK;
}

const options = parseArgs(process.argv.slice(2));
if (options.command === "help" || process.argv.includes("--help") || process.argv.includes("-h")) {
  log(usageText());
  process.exit(EXIT_OK);
}
process.exit(await (options.command === "run" ? run(options) : report(options)));
