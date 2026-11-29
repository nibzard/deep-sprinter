import type { RunData } from "./data";
import { PRICE_USD_PER_MTOK, costUsd, mergeUsage } from "./limits";
import {
  CONTROLS,
  probeVerdict,
  summarizeChatGroup,
  summarizeJev,
  type ChatGroup,
  type JevGroup,
  type JevSample,
  type ProbeResult,
  type ProbeVerdict,
  type QuotaRequest,
} from "./phases";
import { code, counts, csv, fixed, mdTable, percentile, type Distribution } from "./stats";

export const GENERATED_START = "<!-- generated:start -->";
export const GENERATED_END = "<!-- generated:end -->";
export const DATA_PATH = "eval/reports/data/pre-m1-provider-throughput.json";

function fixed0(v: number): string {
  return fixed(v, 0);
}

const ms = fixed0;
/** Token totals with a thousands separator. */
const tok = (v: number) => fixed0(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
/** A time stamp without milliseconds. */
const stamp = (iso: string) => iso.replace(/\.\d{3}Z$/, "Z");
const pair = (d: Distribution) => `${ms(d.p50)} / ${ms(d.p95)}`;
const share = (n: number, d: number) => (d > 0 ? `${fixed((100 * n) / d, 1)}%` : "n/a");
const sortedCounts = (counts: Record<string, number>) =>
  Object.entries(counts).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
const other = (counts: Record<string, number>) =>
  sortedCounts(counts)
    .filter(([k]) => k !== "200")
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ") || "none";
const allOf = (counts: Record<string, number>) =>
  sortedCounts(counts)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
const uniqueStrings = (values: unknown[]): string[] => [...new Set(values.filter((v): v is string => typeof v === "string"))];
const backticks = (values: string[]) => values.map((v) => `\`${v}\``).join(", ") || "n/a";

type ChatPhase = "throughput" | "modes" | "roles" | "overload";

const chatGroups = (data: RunData, phase: ChatPhase): ChatGroup[] => data[phase]?.groups ?? [];
const allChatGroups = (data: RunData): ChatGroup[] =>
  (["throughput", "modes", "roles", "overload"] as ChatPhase[]).flatMap((phase) => chatGroups(data, phase));
const jevGroups = (data: RunData): JevGroup[] => data.jev?.groups ?? [];

function blocks(...parts: (string | false | undefined | null)[]): string {
  return parts.filter((part) => part !== false && part !== null && part !== undefined && part !== "").join("\n\n");
}

function runFacts(data: RunData): string {
  const env = data.environment;
  const net = env.network;
  const rtts = net?.roundTripMs ?? [];
  const q = PRICE_USD_PER_MTOK["qwen-3.8-27b"];
  const j = PRICE_USD_PER_MTOK.jev;
  return [
    `- Last run: ${stamp(data.updatedAt)}. Times are in Coordinated Universal Time (UTC).`,
    `- Runtime: Bun ${env.bunVersion} on ${env.platform} ${env.arch}.`,
    `- Cerebras base URL: \`${env.cerebrasBaseUrl}\`. TypeSafe base URL: \`${env.typesafeBaseUrl}\`.`,
    net
      ? `- Network baseline: ${rtts.length} warm \`GET /models\` requests to Cerebras at ${stamp(net.measuredAt)} took ${fixed(percentile(rtts, 50), 1)} ms p50 and ${fixed(percentile(rtts, 95), 1)} ms p95. Client latency in this report includes one such round trip.`
      : "- Network baseline: not measured.",
    `- Client-side admission control in the script: ${data.admission ? "on for the capability probes, the throughput phase, the reasoning effort phase and the role phase; off for the quota phase and the overload phase" : "off in all phases"}.`,
    `- Budget guard of the script: $${data.budgetUsd.toFixed(2)} for all runs.`,
    `- Published prices on 2026-11-27: Cerebras lists \`qwen-3.8-27b\` at $${q.input} per million input tokens (cached tokens cost the same) and $${q.output} per million output tokens. TypeSafe lists Jev at $${j.input} per million input tokens, and output tokens are free.`,
  ].join("\n");
}

/** The delay of the event loop of the client in each run that records it. Runs of an earlier version of the script have no record. */
function clientLoad(data: RunData): string {
  const one = (values: number[]) => values.map((v) => v.toFixed(1)).join(", ");
  const rows = data.runs.flatMap((run) => {
    const c = run.client;
    if (!c) return [];
    return [[stamp(run.at), run.phases.join(", "), fixed(c.loopDelayMs.p50, 1), fixed(c.loopDelayMs.p95, 1), fixed(c.loopDelayMs.max, 1), String(c.loopDelayMs.n), one(c.loadAverageStart), one(c.loadAverageEnd)]];
  });
  if (rows.length === 0) return "";
  return blocks(
    "## Client delay and machine load",
    "The script measures every 10 ms how late the event loop of the client runs. A late event loop adds delay to each client time in this report: TTFT, first answer token, total and the Jev latency. The server timing does not include this delay. The load average is that of the whole machine.",
    mdTable(["Run at", "Phases", "Event loop delay p50 (ms)", "p95 (ms)", "Max (ms)", "Samples", "Load average at start (1, 5, 15 min)", "Load average at end"], rows),
  );
}

function modelIdentifiers(data: RunData): string {
  const chat = allChatGroups(data).flatMap((g) => g.samples);
  const probes = data.capabilities?.results ?? [];
  const first = data.firstResponse;
  const jev = data.models.typesafe;
  return [
    `- Cerebras model list at ${stamp(data.models.cerebras.listedAt)} (HTTP ${data.models.cerebras.status}): ${backticks(data.models.cerebras.ids)}.`,
    `- Requested research model: \`qwen-3.8-27b\`. The \`model\` field of the responses: ${backticks(uniqueStrings([...chat, ...probes].map((s) => s.model)))}.`,
    `- \`system_fingerprint\` in the responses: ${backticks(uniqueStrings([...chat, ...probes].map((s) => s.fingerprint)))}.`,
    first?.headers["inference-id"] ? `- One response identifier (\`inference-id\` header): \`${first.headers["inference-id"]}\`.` : "",
    jev.listedAt ? `- TypeSafe model list at ${stamp(jev.listedAt)} (HTTP ${jev.status}): ${backticks(jev.names)}.` : "- TypeSafe model list: not requested.",
    `- Requested decision model: \`jev-latest\`. The \`model\` field of the responses: ${backticks(uniqueStrings(jevGroups(data).flatMap((g) => g.samples.map((s) => s.model))))}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function accountLimits(data: RunData): string {
  const first = data.firstResponse;
  if (!first) return "The script recorded no response headers.";
  const h = first.headers;
  const windows = ["minute", "hour"] as const;
  const rows = [
    ...windows.map((window) => [`Requests per ${window}`, h[`x-ratelimit-limit-requests-${window}`] ?? "not sent", h[`x-ratelimit-remaining-requests-${window}`] ?? "not sent"]),
    ...windows.map((window) => [`Tokens per ${window}`, h[`x-ratelimit-limit-tokens-${window}`] ?? "not sent", h[`x-ratelimit-remaining-tokens-${window}`] ?? "not sent"]),
  ];
  return blocks(
    `Headers of the first chat response at ${stamp(first.at)}. The values apply to the account that ran the script.`,
    mdTable(["Window", "Limit", "Remaining at that response"], rows),
  );
}

const SHAPE_TEXT: Record<JevGroup["shape"], string> = {
  classify: "Classify: `choice` with 4 criteria",
  judge: "Judge: `noul`",
  relation: "Relation: `choice` with 3 criteria",
  score: "Score: `score` with 5 levels",
  batch: "Batch: `choice`, `noul` and `score` in one request",
};

function requestSettings(data: RunData): string {
  const rows: string[][] = [];
  for (const phase of ["throughput", "modes", "roles", "overload"] as ChatPhase[]) {
    for (const g of chatGroups(data, phase)) {
      const role = phase === "roles";
      rows.push([
        role ? "Role limits" : phase === "throughput" ? "Throughput" : phase === "modes" ? "Reasoning effort" : "Overload",
        role ? `Schema for ${String(g.settings.task)}, strict \`json_schema\`` : "Extraction schema, strict `json_schema`",
        String(g.settings.effort ?? "omitted"),
        String(g.settings.maxTokens),
        String(g.settings.temperature),
        phase === "overload" ? "Stream, no admission control" : "Stream, `stream_options.include_usage: true`",
        String(g.concurrency),
        String(g.requests),
      ]);
    }
  }
  const jev = jevGroups(data);
  for (const shape of Object.keys(SHAPE_TEXT) as JevGroup["shape"][]) {
    const mine = jev.filter((g) => g.shape === shape);
    if (mine.length === 0) continue;
    const streams = [...new Set(mine.map((g) => g.concurrency))].sort((a, b) => a - b);
    rows.push([
      "Jev",
      `Model \`jev-latest\`; ${SHAPE_TEXT[shape]}`,
      "not applicable",
      "not applicable",
      "not applicable",
      mine.some((g) => g.mode === "sequential") ? "One request at a time, then a closed loop" : "Closed loop",
      streams.join(", "),
      String(mine.reduce((n, g) => n + g.requests, 0)),
    ]);
  }
  return mdTable(
    ["Phase", "Workload", "Reasoning effort", "Max completion tokens", "Temperature", "Mode", "Streams", "Requests"],
    rows,
  );
}

const definitions = [
  "- **Streams**: number of workers. A worker sends the next request when its previous response ends (closed loop).",
  "- **Peak in flight**: the highest number of open streams that the client counted.",
  "- **TTFT**: time to first token. It is the client time from dispatch to the first token, reasoning or answer.",
  "- **First answer token**: client time from dispatch to the first token of the answer content, after any reasoning.",
  "- **Total**: client time from dispatch to the end of the stream.",
  "- **Queue, prefill, decode**: the fields `queue_time`, `prompt_time` and `completion_time` of `time_info`. The provider reports them in seconds. This report shows milliseconds.",
  "- **Decode rate**: `completion_tokens` divided by `completion_time`. Reasoning tokens are part of `completion_tokens`.",
  "- **Valid JSON**: the answer content parses as JSON. **Schema valid**: the parsed answer conforms to the request schema.",
  "- **Valid**: HTTP 200, a finish reason, valid JSON, schema valid and no truncation.",
  "- **Truncated**: the finish reason is `length`, so the output stopped at `max_completion_tokens`.",
  "- **Grounded claim**: an extracted claim whose quote is an exact part of the excerpt with the claimed index.",
  "- **Percentiles**: linear interpolation over the sorted values of the HTTP 200 responses. Rates use the HTTP 200 responses as the base.",
].join("\n");

function throughputSection(data: RunData): string {
  const groups = chatGroups(data, "throughput");
  if (groups.length === 0) return "";
  const summaries = groups.map((g) => summarizeChatGroup(g));
  const { effort, maxTokens, temperature } = data.plan.throughput;
  const validity = mdTable(
    ["Streams", "Requests", "HTTP 200", "Valid JSON", "Schema valid", "Truncated", "Valid", "429", "5xx", "Other outcomes"],
    summaries.map((s, i) => [
      String(groups[i].concurrency),
      String(s.requests),
      String(s.ok),
      `${s.jsonOk} (${share(s.jsonOk, s.ok)})`,
      `${s.schemaOk} (${share(s.schemaOk, s.ok)})`,
      `${s.truncated} (${share(s.truncated, s.ok)})`,
      `${s.valid} (${share(s.valid, s.ok)})`,
      String(s.rateLimited),
      String(s.serverErrors),
      other(s.statusCounts),
    ]),
  );
  const latency = mdTable(
    ["Streams", "TTFT p50", "TTFT p95", "TTFT p99", "First answer p50", "First answer p95", "Total p50", "Total p95", "Total p99", "Total max"],
    summaries.map((s, i) => [
      String(groups[i].concurrency),
      ...[s.ttft.p50, s.ttft.p95, s.ttft.p99, s.ttfa.p50, s.ttfa.p95, s.total.p50, s.total.p95, s.total.p99].map(ms),
      ms(s.total.max),
    ]),
  );
  const server = mdTable(
    ["Streams", "Queue p50", "Queue p95", "Queue p99", "Queue max", "Prefill p50", "Prefill p95", "Decode p50", "Decode p95", "Decode rate p50", "Decode rate p95"],
    summaries.map((s, i) => [
      String(groups[i].concurrency),
      ...[s.queue.p50, s.queue.p95, s.queue.p99, s.queue.max, s.prefill.p50, s.prefill.p95, s.decode.p50, s.decode.p95].map(ms),
      tok(s.providerDecode.p50),
      tok(s.providerDecode.p95),
    ]),
  );
  const volume = mdTable(
    ["Streams", "Wall time", "Peak in flight", "Requests/s", "Completion tokens/s", "All tokens/s", "Prompt tokens", "Cached tokens", "Completion tokens", "Reasoning tokens (share)", "Claims, grounded (share)"],
    groups.map((g, i) => {
      const s = summaries[i];
      const seconds = g.wallMs / 1000;
      return [
        String(g.concurrency),
        String(g.wallMs),
        String(g.peakInFlight),
        fixed(s.requests / seconds, 2),
        tok(s.completionTokens / seconds),
        tok((s.promptTokens + s.completionTokens) / seconds),
        tok(s.promptTokens),
        tok(s.cachedTokens),
        tok(s.completionTokens),
        `${tok(s.reasoningTokens)} (${share(s.reasoningTokens, s.completionTokens)})`,
        `${tok(s.claims)} (${share(s.grounded, s.claims)})`,
      ];
    }),
  );
  const notes = groups.map(
    (g) =>
      `- ${g.key}: wait for a full token bucket ${g.quotaWaitMs} ms, admission waits of the client-side mirror ${g.admissionWaits.count} (${g.admissionWaits.totalMs} ms).`,
  );
  return blocks(
    "## Streaming throughput by concurrency level",
    `Every level sends ${groups[0].requests} requests of the extraction workload with \`reasoning_effort: "${effort}"\`, \`max_completion_tokens: ${maxTokens}\`, \`temperature: ${temperature}\` and a strict \`json_schema\`. The script waits for a full token bucket, then opens two warm-up requests per stream before each level.`,
    "### Output validity and errors",
    validity,
    "### Client latency in milliseconds",
    latency,
    "### Server timing in milliseconds and decode rate in tokens per second",
    server,
    "### Throughput and token usage",
    volume,
    "### Run notes",
    notes.join("\n"),
  );
}

function modesSection(data: RunData): string {
  const groups = chatGroups(data, "modes");
  if (groups.length === 0) return "";
  const rows = groups.map((g) => {
    const s = summarizeChatGroup(g);
    const maxCompletion = Math.max(0, ...g.samples.map((x) => x.completionTokens ?? 0));
    return [
      String(g.settings.effort ?? "omitted"),
      String(s.ok),
      `${s.valid} (${share(s.valid, s.ok)})`,
      `${s.truncated} (${share(s.truncated, s.ok)})`,
      `${s.ok - s.jsonOk} (${share(s.ok - s.jsonOk, s.ok)})`,
      pair(s.ttft),
      s.ttfa.n ? pair(s.ttfa) : "no answer token",
      `${ms(s.total.p50)} / ${ms(s.total.p95)} / ${ms(s.total.max)}`,
      `${tok(s.completionTokens / Math.max(s.ok, 1))} / ${tok(maxCompletion)}`,
      `${tok(s.reasoningTokens)} (${share(s.reasoningTokens, s.completionTokens)})`,
      `${tok(s.claims)} (${share(s.grounded, s.claims)})`,
      other(s.statusCounts),
    ];
  });
  return blocks(
    "## Reasoning effort at the extraction budget",
    `The extraction workload with \`max_completion_tokens: ${data.plan.throughput.maxTokens}\` on 4 streams. Each effort has ${groups[0].requests} requests. "Omitted" sends no \`reasoning_effort\` field.`,
    mdTable(
      ["Reasoning effort", "HTTP 200", "Valid", "Truncated", "Invalid JSON", "TTFT p50 / p95", "First answer p50 / p95", "Total p50 / p95 / max", "Completion tokens, mean / max", "Reasoning tokens (share)", "Claims, grounded (share)", "Other outcomes"],
      rows,
    ),
  );
}

function rolesSection(data: RunData): string {
  const groups = chatGroups(data, "roles");
  if (groups.length === 0) return "";
  const rows = groups.map((g) => {
    const s = summarizeChatGroup(g);
    const maxCompletion = Math.max(0, ...g.samples.map((x) => x.completionTokens ?? 0));
    return [
      String(g.settings.task),
      String(g.settings.effort),
      String(g.settings.maxTokens),
      String(s.dispatched),
      `${s.valid} (${share(s.valid, s.ok)})`,
      String(s.truncated),
      String(s.ok - s.valid - s.truncated),
      `${tok(s.promptTokens / Math.max(s.ok, 1))} / ${tok(s.completionTokens / Math.max(s.ok, 1))} / ${tok(maxCompletion)}`,
      share(s.reasoningTokens, s.completionTokens),
      pair(s.ttft),
      s.ttfa.n ? pair(s.ttfa) : "no answer token",
      `${ms(s.total.p50)} / ${ms(s.total.p95)} / ${ms(s.total.max)}`,
      ms(s.queue.p95),
      other(s.statusCounts),
    ];
  });
  return blocks(
    "## Role limits of `spec.md` section 5.1",
    `Each row of the section 5.1 table runs with its own reasoning effort and completion budget. Each group has ${groups[0].requests} requests on 4 streams. The column "Tokens, mean prompt / mean completion / max completion" shows the use against the budget.`,
    mdTable(
      ["Task", "Effort", "Max completion", "Requests", "Valid", "Truncated", "Invalid, not truncated", "Tokens, mean prompt / mean completion / max completion", "Reasoning share", "TTFT p50 / p95", "First answer p50 / p95", "Total p50 / p95 / max", "Queue p95", "Other outcomes"],
      rows,
    ),
  );
}

function overloadSection(data: RunData): string {
  const overload = data.overload;
  const group = overload?.groups[0];
  if (!overload || !group) return "";
  const s = summarizeChatGroup(group);
  const rejected = group.samples.filter((x) => x.status === 429);
  const first = rejected[0];
  const accepted = group.samples.filter((x) => x.status === 200);
  const lowest = Math.min(...group.samples.map((x) => x.remainingTokensMinute ?? Infinity));
  const seconds = group.wallMs / 1000;
  const allTokens = s.promptTokens + s.completionTokens;
  const sample = first
    ? blocks(
        `Example of a 429 response (request ${first.i}, ${ms(first.totalMs ?? 0)} ms after dispatch):`,
        ["```", `retry-after: ${first.retryAfterSec ?? "not sent"}`, `x-ratelimit-remaining-tokens-minute: ${first.remainingTokensMinute ?? "not sent"}`, code(first.errorBody ?? ""), "```"].join("\n"),
      )
    : "The run recorded no 429 response.";
  return blocks(
    "## Overload behavior with admission control off",
    `${group.concurrency} streams send ${group.requests} requests of the extraction workload with no client-side admission control. The burst starts with a full token bucket.`,
    [
      `- Outcomes: ${allOf(s.statusCounts)}.`,
      `- Of the HTTP 200 responses: valid ${s.valid}, truncated ${s.truncated}, invalid JSON ${s.ok - s.jsonOk}.`,
      `- Wall time ${group.wallMs} ms. Peak in flight ${group.peakInFlight}. The accepted responses report ${tok(allTokens)} tokens, that is ${tok(allTokens / seconds)} tokens per second.`,
      `- Lowest value of \`x-ratelimit-remaining-tokens-minute\` in a response header: ${Number.isFinite(lowest) ? tok(lowest) : "not sent"}.`,
      rejected.length ? `- \`retry-after\` in the 429 responses: ${[...new Set(rejected.map((x) => String(x.retryAfterSec)))].join(", ")}.` : "",
    ].join("\n"),
    sample,
    "Token bucket recovery after the burst. Each row is one small request. Its response header reports the remaining tokens per minute.",
    mdTable(
      ["Milliseconds after the burst", "Remaining tokens per minute"],
      overload.recovery.samples.map((p) => [String(p.atMs), tok(p.remaining)]),
    ),
    accepted.length
      ? `Remaining tokens per minute in the headers of the accepted requests, in request order: ${accepted.map((x) => (x.remainingTokensMinute === undefined ? "n/a" : tok(x.remainingTokensMinute))).join(", ")}.`
      : "",
  );
}

function jevSection(data: RunData): string {
  const groups = jevGroups(data);
  if (groups.length === 0) return "";
  const models = [...new Set(groups.flatMap((g) => g.samples.map((s) => s.model)).filter((v): v is string => typeof v === "string"))];
  const table = (mode: JevGroup["mode"], withStreams: boolean) =>
    mdTable(
      ["Request shape", ...(withStreams ? ["Streams"] : []), "Requests", "Peak in flight", "Valid", "p50", "p95", "p99", "Mean", "Min", "Max", "Requests/s", "Input tokens", "Output tokens", "Other outcomes"],
      groups
        .filter((g) => g.mode === mode)
        .map((g) => {
          const s = summarizeJev(g);
          return [
            SHAPE_TEXT[g.shape],
            ...(withStreams ? [String(g.concurrency)] : []),
            String(s.n),
            String(g.peakInFlight),
            String(s.valid),
            ms(s.total.p50),
            ms(s.total.p95),
            ms(s.total.p99),
            ms(s.total.mean),
            ms(s.total.min),
            ms(s.total.max),
            fixed(g.requests / (g.wallMs / 1000), 1),
            `${tok(s.inputTokens[0])} to ${tok(s.inputTokens[1])}`,
            `${tok(s.outputTokens[0])} to ${tok(s.outputTokens[1])}`,
            other(s.statusCounts),
          ];
        }),
    );
  const sequential = groups.filter((g) => g.mode === "sequential");
  const answers = (Object.keys(SHAPE_TEXT) as JevGroup["shape"][])
    .filter((shape) => shape !== "batch" && groups.some((g) => g.shape === shape))
    .map((shape) => {
      const samples: JevSample[] = groups.filter((g) => g.shape === shape).flatMap((g) => g.samples);
      const tally: Record<string, number> = {};
      for (const sample of samples) {
        if (sample.status !== 200) continue;
        const label = (sample.summary ?? "").replace(/=\d+\.\d+/g, (digits) => `=${Number(digits.slice(1)).toFixed(1)}`);
        tally[label] = (tally[label] ?? 0) + 1;
      }
      const entries = Object.entries(tally).sort((a, b) => b[1] - a[1]);
      return `- ${SHAPE_TEXT[shape]}: ${entries.map(([k, v]) => `${k} (${v} requests)`).join("; ")}.`;
    });
  return blocks(
    "## Jev latency",
    `All requests use the model alias \`jev-latest\`. The responses report ${models.map((m) => `\`${m}\``).join(", ")}. Latency is the client time from dispatch to the full response, in milliseconds. The sequential measurements use warm connections and exclude one warm-up request per shape.`,
    "### Sequential requests",
    sequential.length ? `Latency in milliseconds. ${sequential[0].requests} requests per shape.` : "No sequential requests.",
    table("sequential", false),
    "### Concurrent requests",
    "Latency in milliseconds. Each group is a closed loop with the shown number of streams.",
    table("concurrent", true),
    "### Answer distribution over all Jev requests",
    answers.join("\n"),
  );
}

const VERDICT_TEXT: Record<ProbeVerdict, string> = { accepted: "Accepted", rejected: "Rejected", inconclusive: "Inconclusive" };

/** The parts of an observation that must be the same when the API behavior is the same. */
function signature(r: ProbeResult): string {
  const reasoning = /reasoning (\d+)/.exec(r.observation)?.[1];
  return [
    `HTTP ${r.status ?? "none"}`,
    /JSON (ok|invalid)/.exec(r.observation)?.[1] ?? "",
    r.group === "Reasoning control" && reasoning !== undefined ? `reasoning ${Number(reasoning) === 0 ? "0" : "above 0"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

function capabilitiesSection(data: RunData): string {
  const cap = data.capabilities;
  const probes = cap?.results.filter((r) => !r.control) ?? [];
  if (!cap || probes.length === 0) return "";
  const verdicts = counts(probes.map(probeVerdict));
  const controls = cap.results.filter((r) => r.control);
  const list = (values: string[]) => values.map(code).join("; ") || "none";
  const parts = [
    blocks(
      "## Options that the deployed model accepts",
      "Each probe is one request to `qwen-3.8-27b`. **Accepted** means HTTP 200. **Rejected** means an HTTP 4xx answer with an error message, so the API does not support the option. **Inconclusive** means that the API gave no such answer in the attempts of the probe.",
      [
        `- Probes: ${probes.length} from ${stamp(cap.at)} to ${stamp(cap.endedAt)}. Accepted ${verdicts.accepted ?? 0}, rejected ${verdicts.rejected ?? 0}, inconclusive ${verdicts.inconclusive ?? 0}.`,
        `- Control probes: ${cap.controls.matched} of ${cap.controls.total} gave the expected answer. Expected answers: ${CONTROLS.map((c) => `\`reasoning_effort: "${c.probe.body.reasoning_effort}"\` gives ${c.expect}`).join("; ")}. Each control probe ran at the start, in the middle and at the end of the phase.`,
        `- Requests that the script sent again after a 429 answer, a 5xx answer or a missing answer: ${cap.retries}.`,
        `- \`model\` in the responses: ${backticks(uniqueStrings(cap.results.map((r) => r.model)))}. \`system_fingerprint\` in the responses: ${backticks(uniqueStrings(cap.results.map((r) => r.fingerprint)))}.`,
        '"tokens A+B" in the observations shows prompt tokens and completion tokens. The probes with "extraction prompt" use the workload of the throughput phase.',
      ].join("\n"),
    ),
  ];
  for (const group of [...new Set(probes.map((r) => r.group))]) {
    const mine = probes.filter((r) => r.group === group);
    const of = (verdict: ProbeVerdict) => mine.filter((r) => probeVerdict(r) === verdict);
    parts.push(
      blocks(
        `### ${group}`,
        [
          `- **Accepted (${of("accepted").length}):** ${list(of("accepted").map((r) => r.name))}.`,
          `- **Rejected (${of("rejected").length}):** ${list(of("rejected").map((r) => `${r.name} (HTTP ${r.status})`))}.`,
          of("inconclusive").length ? `- **Inconclusive (${of("inconclusive").length}):** ${list(of("inconclusive").map((r) => r.name))}.` : "",
        ].join("\n"),
        mdTable(
          ["Probe", "Verdict", "HTTP", "Attempts", "Observation"],
          mine.map((r) => [code(r.name), VERDICT_TEXT[probeVerdict(r)], String(r.status ?? "none"), String(r.attempts ?? 1), code(r.observation)]),
        ),
      ),
    );
  }
  if (controls.length > 0) {
    parts.push(
      blocks(
        "### Control probes",
        mdTable(
          ["Probe", "Expected answer", "Answer as expected", "HTTP", "Observation"],
          controls.map((r) => {
            const expect = CONTROLS.find((c) => c.probe.name === r.name)?.expect ?? "n/a";
            return [code(r.name), expect, r.matched === undefined ? "no final answer" : r.matched ? "yes" : "no", String(r.status ?? "none"), code(r.observation)];
          }),
        ),
      ),
    );
  }
  return parts.join("\n\n");
}

/** Up to six values as a list. A longer list shows the first value, the lowest value, the highest value and the last value. */
function shortList(values: number[], format: (v: number) => string): string {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return "not sent";
  if (finite.length <= 6) return finite.map(format).join("; ");
  return `first ${format(finite[0]!)}; lowest ${format(Math.min(...finite))}; highest ${format(Math.max(...finite))}; last ${format(finite[finite.length - 1]!)}`;
}

function quotaSection(data: RunData): string {
  const quota = data.quota;
  if (!quota || quota.trials.length === 0) return "";
  const limit = quota.limitTokensMinute ?? NaN;
  const usedAt = (r: QuotaRequest) => (r.remainingTokensMinute === undefined ? NaN : limit - r.remainingTokensMinute);
  const rows = quota.trials.map((t) => {
    const mine = t.requests.filter((r) => r.role !== "poll");
    const pollRows = t.requests.filter((r) => r.role === "poll");
    const after = mine.find((r) => r.role === "after");
    const statuses = counts(mine.map((r) => r.status ?? "none"));
    return [
      t.name,
      String(mine.length),
      String(statuses[200] ?? 0),
      String(statuses[429] ?? 0),
      other(statuses),
      shortList(mine.map(usedAt), tok),
      after ? `HTTP ${after.status ?? "none"}, ${t.afterDelayMs ?? 0} ms after the end of the last response of the burst` : "not applicable",
      shortList(pollRows.map((r) => r.remainingTokensMinute ?? NaN), tok),
      t.releasedAfterMs === null ? `not within ${pollRows.length} polls` : `at poll ${pollRows.length}, ${t.releasedAfterMs} ms after the last measured response`,
    ];
  });
  return blocks(
    "## Quota account of the provider",
    `The phase measures how many tokens the account reserves for one request, and when the account releases them. The response headers report a limit of ${tok(limit)} tokens per minute. Each request uses \`reasoning_effort: "none"\` and no stream. The name of the trial gives the completion limit, the schema and the number of requests. The column "Account used" is the limit minus the value of \`x-ratelimit-remaining-tokens-minute\` in the response header. The value includes the reservation of the request of that response. Each trial starts with one request of its kind, and the trial waits until the account admits that request.`,
    "A 400 answer carries no rate-limit header. The column \"Account used\" shows \"not sent\" for such a request, and its reservation is visible only in the polls.",
    "After the measured requests, small requests without a schema read the account: the first one at once, then one every 2 seconds, up to 50. The account is full again when its remaining tokens are within 2,000 of the limit. The last column gives the dispatch time of the first poll that reported a full account.",
    `Trials ran from ${stamp(quota.at)} to ${stamp(quota.endedAt)}. The appendix has one row for each request.`,
    mdTable(
      ["Trial", "Requests", "HTTP 200", "429", "Other outcomes", "Account used at each measured response", "Request after the burst", "Remaining at the polls", "Account full again"],
      rows,
    ),
  );
}

/** Results of phases that a later run replaced. */
function supersededSection(data: RunData): string {
  const list = data.superseded ?? [];
  if (list.length === 0) return "";
  const current = new Map((data.capabilities?.results ?? []).map((r) => [r.name, r]));
  const differs = list.flatMap((s) =>
    (s.results ?? [])
      .filter((r) => !r.control && probeVerdict(r) !== "inconclusive")
      .flatMap((r) => {
        const now = current.get(r.name);
        return now && probeVerdict(now) !== "inconclusive" && signature(r) !== signature(now) ? [{ at: s.at, earlier: r, now }] : [];
      })
  );
  return blocks(
    "## Superseded attempts",
    "A later run replaced these phase results. They stay here as evidence. Their spend stays in the token usage table.",
    mdTable(["Start (UTC)", "Phase", "Result"], list.map((s) => [stamp(s.at), s.phase, code(s.summary)])),
    differs.length
      ? blocks(
          `${differs.length} probes of earlier attempts of the capabilities phase gave another answer than the last run. The comparison uses the probes with a final answer in both attempts. A different answer can come from a change of the API or from a change of the script. See the reading at the top of this report.`,
          mdTable(
            ["Probe", "Earlier answer", "Last run"],
            differs.map((d) => [code(d.earlier.name), `${stamp(d.at)}: ${code(signature(d.earlier))}`, code(signature(d.now))]),
          ),
        )
      : "",
  );
}

function costSection(data: RunData): string {
  const total = mergeUsage(data.runs.map((r) => r.usage));
  const cost = costUsd(total);
  const row = (at: string, phases: string, u: RunData["runs"][number]["usage"]) => {
    const c = costUsd(u);
    return [
      at,
      phases,
      tok(u.qwenRequests),
      tok(u.qwen.promptTokens),
      tok(u.qwen.completionTokens),
      tok(u.jevRequests),
      tok(u.jev.inputTokens),
      `$${c.cerebras.toFixed(4)}`,
      `$${c.typesafe.toFixed(4)}`,
      `$${c.total.toFixed(4)}`,
    ];
  };
  const rows = [...data.runs.map((r) => row(stamp(r.at), r.phases.join(", "), r.usage)), row("Total", "", total)];
  const q = PRICE_USD_PER_MTOK["qwen-3.8-27b"];
  const j = PRICE_USD_PER_MTOK.jev;
  return blocks(
    "## Token usage and cost",
    "Neither API returns a monetary amount. The script computes the cost as provider-reported token usage times the published price of 2026-11-27.",
    mdTable(
      ["Run (UTC)", "Phases", "Qwen requests", "Qwen prompt tokens", "Qwen completion tokens", "Jev requests", "Jev input tokens", "Cerebras cost", "TypeSafe cost", "Total"],
      rows,
    ),
    [
      `- Cerebras: prompt tokens x $${q.input} plus completion tokens x $${q.output}, each per million tokens. Cached prompt tokens cost the same as other prompt tokens.`,
      `- TypeSafe: input tokens x $${j.input} per million tokens. Output tokens are free.`,
      `- Total spend of all runs of this script: $${cost.total.toFixed(4)} of the $${data.budgetUsd.toFixed(2)} budget.`,
      "- Each run counts every request that it sends, including warm-up requests and token bucket polls.",
      ...(data.ledgerNote ? [`- Repaired ledger: ${data.ledgerNote}`] : []),
    ].join("\n"),
  );
}

function appendix(data: RunData): string {
  const head = ["phase", "group", "streams", "i", "status", "finish", "valid", "truncated", "ttft_ms", "ttfa_ms", "total_ms", "queue_ms", "prefill_ms", "decode_ms", "server_total_ms", "decode_tok_s", "prompt_tokens", "completion_tokens", "reasoning_tokens", "cached_tokens", "remaining_tokens_minute"];
  const rows: unknown[][] = [];
  for (const g of allChatGroups(data)) {
    for (const s of g.samples) {
      rows.push([
        g.phase,
        g.key,
        g.concurrency,
        s.i,
        s.status,
        s.finish,
        s.valid,
        s.truncated,
        s.ttftMs,
        s.ttfaMs,
        s.totalMs,
        s.queueMs,
        s.prefillMs,
        s.decodeMs,
        s.serverTotalMs,
        s.providerDecodeTokPerSec,
        s.promptTokens,
        s.completionTokens,
        s.reasoningTokens,
        s.cachedTokens,
        s.remainingTokensMinute,
      ]);
    }
  }
  const jevRows = jevGroups(data).flatMap((g) =>
    g.samples.map((s) => [g.shape, g.mode, g.concurrency, s.i, s.status, s.totalMs, s.inputTokens, s.outputTokens, s.model, s.summary ?? s.errorBody ?? s.error]),
  );
  const quotaRows = (data.quota?.trials ?? []).flatMap((t) =>
    t.requests.map((r) => [t.name, r.role, r.i, r.at, r.atMs, r.ms, r.status, r.remainingTokensMinute, r.retryAfterSec, r.promptTokens, r.completionTokens]),
  );
  return blocks(
    "## Appendix: raw per-request data",
    `The file \`${DATA_PATH}\` holds the same records with the error bodies and the settings of each group.`,
    rows.length
      ? blocks(`### Qwen requests (${rows.length} rows)`, ["Time columns are milliseconds. The decode rate is provider-reported completion tokens per second of `completion_time`.", "```csv", csv(head, rows), "```"].join("\n"))
      : "",
    quotaRows.length
      ? blocks(
          `### Quota requests (${quotaRows.length} rows)`,
          "```csv",
          csv(["trial", "role", "i", "at_utc", "at_ms", "ms", "status", "remaining_tokens_minute", "retry_after_s", "prompt_tokens", "completion_tokens"], quotaRows),
          "```",
        )
      : "",
    jevRows.length ? blocks(`### Jev requests (${jevRows.length} rows)`, "```csv", csv(["shape", "mode", "streams", "i", "status", "total_ms", "input_tokens", "output_tokens", "model", "answer"], jevRows), "```") : "",
  );
}

export function renderReport(data: RunData): string {
  return blocks(
    GENERATED_START,
    "## Run facts",
    runFacts(data),
    clientLoad(data),
    "## Model identifiers",
    modelIdentifiers(data),
    "## Account limits",
    accountLimits(data),
    "## Request settings",
    requestSettings(data),
    "## Metric definitions",
    definitions,
    throughputSection(data),
    modesSection(data),
    rolesSection(data),
    overloadSection(data),
    quotaSection(data),
    jevSection(data),
    capabilitiesSection(data),
    supersededSection(data),
    costSection(data),
    appendix(data),
    GENERATED_END,
  );
}

/** Replaces the generated block of a report and keeps the text outside the block. */
export function mergeReport(existing: string | null, generated: string, title: string): string {
  if (existing === null) {
    return `# ${title}\n\n<!-- Write the reading of the results here. The block below is generated. -->\n\n${generated}\n`;
  }
  const start = existing.indexOf(GENERATED_START);
  const end = existing.indexOf(GENERATED_END);
  if (start < 0 || end < start) return `${existing.replace(/\n+$/, "")}\n\n${generated}\n`;
  return `${existing.slice(0, start)}${generated}${existing.slice(end + GENERATED_END.length)}`;
}
