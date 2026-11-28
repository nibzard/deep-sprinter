# Provider throughput before Milestone 1

## Reading of the results

This report is the result of task T004 (`spec.md` §14, item 1). The script `eval/spikes/provider-throughput.ts` ran against the live hosted endpoints on 2026-11-27, from 14:00 to 15:40 UTC (Coordinated Universal Time). `eval/spikes/README.md` has the commands. The generated block after this reading holds all tables and the request settings of each group. It also holds one row for each request. The raw data is in `eval/reports/data/pre-m1-provider-throughput.json`.

### Summary

- **Structured output is reliable when the request sets `reasoning_effort`.** With `none`, `low` or `medium`, 12 of 12 extraction answers are valid at 1,536 tokens. With `high`, 8 of 12 are valid. Without the field, 3 of 12 are valid. The model then uses 91.1% of the completion budget for reasoning tokens.
- **Every row of the `spec.md` §5.1 limits table passed.** Each reasoning effort and completion budget gave 12 valid answers of 12.
- **Latency changes little from 4 to 32 streams.** Time to first token is 279 to 349 ms at p50 and 396 to 555 ms at p95. Total time is 575 to 626 ms at p50 and 710 to 933 ms at p95.
- **Jev answers arrive in 167 to 186 ms at p50 and in 180 to 250 ms at p95.** This is the range of all 17 groups. The script measured all five request shapes one at a time. It also measured classify, judge, score and batch on 4, 16 and 32 streams. Without the four groups on 4 streams, the range is 174 to 186 ms at p50 and 194 to 250 ms at p95. Two groups on 4 streams are below that range: judge with 173 / 200 and score with 167 / 180 (p50 / p95).
- **The token limit of the account bounds the throughput.** The response headers report 150,000 tokens per minute. One extraction request uses about 1,120 tokens. A burst of 256 requests on 32 streams received 140 answers with HTTP (Hypertext Transfer Protocol) 200. It received 116 answers with HTTP 429.
- **Spend.** The ledger of the script shows $1.2676 of the $6.00 budget. The total spend with all requests outside the script is below $2.00. See "Limits of the measurement".

### Results by acceptance item

**Item 1: calls with constrained JSON (JavaScript Object Notation) output, streaming, and Jev.** The script calls Cerebras `qwen-3.8-27b` with a strict `json_schema` and a stream on 4, 16 and 32 streams. It calls the TypeSafe Jev endpoint `POST /v1/systemone` with the model `jev-latest`. See "Streaming throughput by concurrency level" and "Jev latency" in the generated block.

**Item 2: metrics for each number of streams.** Each level has 64 requests of the extraction workload with `reasoning_effort: "low"`, `max_completion_tokens: 1536` and temperature 0.2.

| Streams | Valid | Truncated | Queue p50 / p95 | Time to first token p50 / p95 | Decode rate p50 | Total p50 / p95 | 429 | 5xx | Tokens per request |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 64 of 64 | 0 | 8 / 13 | 279 / 396 | 2,586 | 575 / 710 | 0 | 0 | 441 prompt, 682 completion |
| 16 | 64 of 64 | 0 | 8 / 24 | 296 / 457 | 2,531 | 581 / 760 | 0 | 0 | 441 prompt, 683 completion |
| 32 | 64 of 64 | 0 | 9 / 229 | 349 / 555 | 2,481 | 626 / 933 | 0 | 0 | 441 prompt, 668 completion |

Times are in milliseconds. p50 is the median and p95 is the 95th percentile. The decode rate is in tokens per second. Queue is the `queue_time` that the provider reports. Each level reached its full number of streams in flight. The levels ran at 6.8, 23.3 and 41.0 requests per second. They took 9.5, 2.8 and 1.6 seconds. Reasoning tokens are 57.5% of the completion tokens. The p99 of the total time is 772, 790 and 963 ms. The generated block has the prefill time, the cached tokens and the grounded claims.

**Item 3: Jev latency.** All 566 measured answers have HTTP 200 and a valid shape.

| Request shape | One at a time, p50 / p95 | 32 streams, p50 / p95 | Input tokens |
| --- | --- | --- | --- |
| Classify: `choice` with 4 criteria | 176 / 202 | 184 / 250 | 401 to 433 |
| Judge: `noul` | 174 / 203 | 180 / 204 | 395 to 433 |
| Score: `score` with 5 levels | 181 / 202 | 185 / 218 | 416 to 450 |
| Relation: `choice` with 3 criteria | 176 / 194 | not measured | 430 to 468 |
| Batch: `choice`, `noul` and `score` in one request | 181 / 210 | 186 / 223 | 669 to 741 |

Times are in milliseconds. The sequential groups have 30 requests, and the groups with 32 streams have 64 requests. Jev does not stream, so the latency is the time to the full response. For comparison, the network round trip from this machine to Cerebras is 154 ms at p50. A part of the Jev latency is thus the network path. The script did not measure the server time of Jev.

**Item 4: report, raw data, model identifiers, request settings and cost.** The generated block has these parts in "Model identifiers", "Request settings", "Token usage and cost" and "Appendix: raw per-request data". The research model is `qwen-3.8-27b` with the `system_fingerprint` `fp_ff5ec369fa997e38c79b`. The decision model alias `jev-latest` answers with the `model` value `jev-1.14.0`. The cost is the token usage that the providers report, multiplied by the published price of 2026-11-27. Neither API (application programming interface) reports an amount of money.

**Item 5: `learnings.md`.** The section "Hosted provider measurement" of 2026-11-27 states the reasoning modes and the structured-output options that the deployed model accepts. The section "Options that the deployed model accepts" in this report has each probe with the answer of the API.

**Item 6: spend.** The ledger shows $1.2676 for 1,553 Qwen requests and 572 Jev requests. The budget is $6.00. "Limits of the measurement" lists the requests that are not in the ledger and their upper bound.

### What the results mean for `spec.md`

The measurements confirm these statements of `spec.md`:

- §5.1: the model accepts `reasoning_effort` `none`, `low`, `medium` and `high`. Each row of the limits table gave 12 valid answers of 12 with its effort and its completion budget. The largest use was 5,547 of 8,192 tokens for "Exceptional hard reasoning".
- §5.1: constrained JSON output is supported. `response_format` accepts `json_schema` with `strict: true`, with and without a stream.
- §5.1: the completion limit includes reasoning tokens. The provider counts reasoning tokens as completion tokens.
- §7.2: the provider uses the requested maximum completion tokens for admission. See "Account of Cerebras".
- §7.2 asks for prefill, queue wait, decode rate, throughput under bursts and p95/p99 latency. The generated block has each of them.

The measurements show that `spec.md` needs these additions or changes:

- §5.1 must require `reasoning_effort` on each call. The provider does not reject a call without the field. The model page of the provider states that reasoning defaults to high. With the field omitted, 9 of 12 extraction answers were truncated at 1,536 tokens.
- §12.2 uses illustrative Qwen rates of $0.50 per million input tokens and $1 per million output tokens. The live prices on 2026-11-27 are $0.99 and $1.49.
- §7.1 sets 32 research model calls in flight as an example. The account limit of 150,000 tokens per minute is the narrower limit. By the numbers above, one account can run about 134 extraction calls per minute.

### Account of Cerebras

The `quota` phase, the `overload` phase and a short series of requests outside the script give these rules:

- **Limit.** The response headers report 150,000 tokens per minute and 450 requests per minute for this account.
- **Reservation at admission.** The account reserves the prompt estimate plus the completion limit, up to 16,384. A limit of 7,000 reserves about 7,020 tokens. A limit of 16,384 or more reserves 16,384 plus the prompt estimate. An omitted limit and the limit -1 reserve the same number. The schema does not change the number.
- **Release.** The account releases the reservation when the response ends. A request that follows a burst of 20 requests passed at once.
- **Rejected requests keep the reservation.** Three requests with a schema that the API rejects and with no limit held 39,406 tokens. That value is from the first poll after the third answer. The reservation of each is 16,384 tokens plus the prompt estimate. The account was full again about 18 seconds after the third answer.
- **Refill.** The account refills at about 2,490 tokens per second. The response headers show the refill in steps of 2 to 4 times 2,490 tokens.
- **429.** The answer has the code `token_quota_exceeded` and the header `retry-after` with 59 or 60 seconds.

Rules for the product:

1. Always send a small `max_completion_tokens`.
2. Validate the schema and the request fields on the client before you send a request. A rejected request costs no money, but it keeps its reservation.
3. Reserve the prompt estimate plus the completion limit, up to 16,384 tokens, before dispatch. Then reconcile the reservation with the `usage` of the response.
4. When a 429 answer has the code `token_quota_exceeded`, wait for the number of seconds in `retry-after`. Then send the request again.

### Earlier attempts and discarded runs

- **Capability phase, first attempt (2026-11-27T14:00:27Z).** The answers of the 26 probes of the group "Reasoning control" are void. A defect in the script changed the request fields of these probes. The script has a test for the request on the wire since then. The table of differing probes in the generated block shows this attempt.
- **Capability phase, second attempt (14:19:41Z).** Its answers agree with the last run for each probe with a final answer in both attempts.
- **Quota phase.** The first two attempts had a smaller set of trials. The last run has eight trials.
- **Throughput phase, two runs at the same time (15:26:51Z and 15:27:02Z).** An error started the phase twice. Each run then saw the poll requests of the other run, and the per-request data of both runs is lost. Both results are discarded. The ledger is repaired by hand and has a note. The script now stops a second run that writes the same data file.

### Limits of the measurement

- **Sample size.** Each reasoning effort and each role row has 12 requests. Each concurrency level has 64 requests. Each schema keyword and each constraint probe has one request.
- **One client, one region, one account.** The client is Bun 1.4.4 on one Linux machine with 8 processors. The network round trip to Cerebras is 154 ms at p50. Another process shared the machine during two runs, with a load average of up to 13.3. The delay of the event loop of the client stayed below 0.3 ms at p95 in each run.
- **Provider account.** The headers show the limits of one account. Other accounts can have other limits.
- **Jev.** The latency includes the network path. Jev does not stream.
- **Quota account.** The provider does not state how it estimates the prompt tokens. The rule that releases the reservation of a rejected request is not known. Do not depend on it.
- **Spend outside the ledger.** Three parts are not in the ledger of the script:
  - The stopped run at 15:27:02Z: below $0.10.
  - Three short throughput trials before the script existed: $0.39.
  - About 500 small requests to probe options and limits: below $0.10.

  The total spend is thus below $2.00.

<!-- generated:start -->

## Run facts

- Last run: 2026-11-27T15:39:23Z. Times are in Coordinated Universal Time (UTC).
- Runtime: Bun 1.4.4 on linux x64.
- Cerebras base URL: `https://api.cerebras.ai/v1`. TypeSafe base URL: `https://api.typesafe.ai/v1`.
- Network baseline: 20 warm `GET /models` requests to Cerebras at 2026-11-27T14:00:27Z took 153.8 ms p50 and 166.6 ms p95. Client latency in this report includes one such round trip.
- Client-side admission control in the script: on for the capability probes, the throughput phase, the reasoning effort phase and the role phase; off for the quota phase and the overload phase.
- Budget guard of the script: $6.00 for all runs.
- Published prices on 2026-11-27: Cerebras lists `qwen-3.8-27b` at $0.99 per million input tokens (cached tokens cost the same) and $1.49 per million output tokens. TypeSafe lists Jev at $0.042 per million input tokens, and output tokens are free.

## Client delay and machine load

The script measures every 10 ms how late the event loop of the client runs. A late event loop adds delay to each client time in this report: TTFT, first answer token, total and the Jev latency. The server timing does not include this delay. The load average is that of the whole machine.

| Run at | Phases | Event loop delay p50 (ms) | p95 (ms) | Max (ms) | Samples | Load average at start (1, 5, 15 min) | Load average at end |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27T15:22:52Z | modes | 0.1 | 0.2 | 4.7 | 1348 | 13.3, 13.1, 9.7 | 12.7, 13.0, 9.7 |
| 2026-11-27T15:23:21Z | roles | 0.1 | 0.2 | 4.9 | 2165 | 11.7, 12.7, 9.7 | 11.4, 12.6, 9.7 |
| 2026-11-27T15:35:32Z | throughput | 0.1 | 0.2 | 2.1 | 5980 | 1.3, 2.2, 5.1 | 1.3, 2.0, 4.9 |
| 2026-11-27T15:37:21Z | overload | 0.2 | 0.3 | 5.4 | 6391 | 1.2, 1.9, 4.7 | 1.7, 1.9, 4.5 |
| 2026-11-27T15:38:50Z | jev | 0.1 | 0.3 | 4.4 | 3229 | 2.0, 1.9, 4.5 | 5.5, 2.7, 4.6 |

## Model identifiers

- Cerebras model list at 2026-11-27T15:37:21Z (HTTP 200): `gpt-oss-120b`, `qwen-3.8-27b`.
- Requested research model: `qwen-3.8-27b`. The `model` field of the responses: `qwen-3.8-27b`.
- `system_fingerprint` in the responses: `fp_ff5ec369fa997e38c79b`.
- One response identifier (`inference-id` header): `chatcmpl-ea06b050-c95d-4a5b-84f0-b8e114e154a1`.
- TypeSafe model list at 2026-11-27T15:38:50Z (HTTP 200): `jev-latest`, `jev-preview`.
- Requested decision model: `jev-latest`. The `model` field of the responses: `jev-1.14.0`.

## Account limits

Headers of the first chat response at 2026-11-27T14:00:24Z. The values apply to the account that ran the script.

| Window | Limit | Remaining at that response |
| --- | --- | --- |
| Requests per minute | 450 | 449 |
| Requests per hour | 27000 | 26999 |
| Tokens per minute | 150000 | 149979 |
| Tokens per hour | 9000000 | 44999979 |

## Request settings

| Phase | Workload | Reasoning effort | Max completion tokens | Temperature | Mode | Streams | Requests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Throughput | Extraction schema, strict `json_schema` | low | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 64 |
| Throughput | Extraction schema, strict `json_schema` | low | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 16 | 64 |
| Throughput | Extraction schema, strict `json_schema` | low | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 32 | 64 |
| Reasoning effort | Extraction schema, strict `json_schema` | omitted | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Reasoning effort | Extraction schema, strict `json_schema` | none | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Reasoning effort | Extraction schema, strict `json_schema` | low | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Reasoning effort | Extraction schema, strict `json_schema` | medium | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Reasoning effort | Extraction schema, strict `json_schema` | high | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Query expansion, strict `json_schema` | none | 512 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Research planning, strict `json_schema` | low | 2048 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Evidence extraction, strict `json_schema` | none | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Evidence extraction, strict `json_schema` | low | 1536 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Branch analysis, strict `json_schema` | low | 2048 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Gap analysis, strict `json_schema` | low | 2048 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Gap analysis, strict `json_schema` | medium | 2048 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Contradiction resolution, strict `json_schema` | medium | 4096 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Role limits | Schema for Exceptional hard reasoning, strict `json_schema` | high | 8192 | 0.2 | Stream, `stream_options.include_usage: true` | 4 | 12 |
| Overload | Extraction schema, strict `json_schema` | low | 1536 | 0.2 | Stream, no admission control | 32 | 256 |
| Jev | Model `jev-latest`; Classify: `choice` with 4 criteria | not applicable | not applicable | not applicable | One request at a time, then a closed loop | 1, 4, 16, 32 | 134 |
| Jev | Model `jev-latest`; Judge: `noul` | not applicable | not applicable | not applicable | One request at a time, then a closed loop | 1, 4, 16, 32 | 134 |
| Jev | Model `jev-latest`; Relation: `choice` with 3 criteria | not applicable | not applicable | not applicable | One request at a time, then a closed loop | 1 | 30 |
| Jev | Model `jev-latest`; Score: `score` with 5 levels | not applicable | not applicable | not applicable | One request at a time, then a closed loop | 1, 4, 16, 32 | 134 |
| Jev | Model `jev-latest`; Batch: `choice`, `noul` and `score` in one request | not applicable | not applicable | not applicable | One request at a time, then a closed loop | 1, 4, 16, 32 | 134 |

## Metric definitions

- **Streams**: number of workers. A worker sends the next request when its previous response ends (closed loop).
- **Peak in flight**: the highest number of open streams that the client counted.
- **TTFT**: time to first token. It is the client time from dispatch to the first token, reasoning or answer.
- **First answer token**: client time from dispatch to the first token of the answer content, after any reasoning.
- **Total**: client time from dispatch to the end of the stream.
- **Queue, prefill, decode**: the fields `queue_time`, `prompt_time` and `completion_time` of `time_info`. The provider reports them in seconds. This report shows milliseconds.
- **Decode rate**: `completion_tokens` divided by `completion_time`. Reasoning tokens are part of `completion_tokens`.
- **Valid JSON**: the answer content parses as JSON. **Schema valid**: the parsed answer conforms to the request schema.
- **Valid**: HTTP 200, a finish reason, valid JSON, schema valid and no truncation.
- **Truncated**: the finish reason is `length`, so the output stopped at `max_completion_tokens`.
- **Grounded claim**: an extracted claim whose quote is an exact part of the excerpt with the claimed index.
- **Percentiles**: linear interpolation over the sorted values of the HTTP 200 responses. Rates use the HTTP 200 responses as the base.

## Streaming throughput by concurrency level

Every level sends 64 requests of the extraction workload with `reasoning_effort: "low"`, `max_completion_tokens: 1536`, `temperature: 0.2` and a strict `json_schema`. The script waits for a full token bucket, then opens two warm-up requests per stream before each level.

### Output validity and errors

| Streams | Requests | HTTP 200 | Valid JSON | Schema valid | Truncated | Valid | 429 | 5xx | Other outcomes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 64 | 64 | 64 (100.0%) | 64 (100.0%) | 0 (0.0%) | 64 (100.0%) | 0 | 0 | none |
| 16 | 64 | 64 | 64 (100.0%) | 64 (100.0%) | 0 (0.0%) | 64 (100.0%) | 0 | 0 | none |
| 32 | 64 | 64 | 64 (100.0%) | 64 (100.0%) | 0 (0.0%) | 64 (100.0%) | 0 | 0 | none |

### Client latency in milliseconds

| Streams | TTFT p50 | TTFT p95 | TTFT p99 | First answer p50 | First answer p95 | Total p50 | Total p95 | Total p99 | Total max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 279 | 396 | 445 | 465 | 609 | 575 | 710 | 772 | 778 |
| 16 | 296 | 457 | 564 | 480 | 627 | 581 | 760 | 790 | 832 |
| 32 | 349 | 555 | 635 | 514 | 777 | 626 | 933 | 963 | 971 |

### Server timing in milliseconds and decode rate in tokens per second

| Streams | Queue p50 | Queue p95 | Queue p99 | Queue max | Prefill p50 | Prefill p95 | Decode p50 | Decode p95 | Decode rate p50 | Decode rate p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 8 | 13 | 29 | 32 | 7 | 8 | 259 | 352 | 2,586 | 2,799 |
| 16 | 8 | 24 | 38 | 44 | 8 | 10 | 261 | 345 | 2,531 | 2,827 |
| 32 | 9 | 229 | 288 | 306 | 9 | 11 | 262 | 351 | 2,481 | 2,739 |

### Throughput and token usage

| Streams | Wall time | Peak in flight | Requests/s | Completion tokens/s | All tokens/s | Prompt tokens | Cached tokens | Completion tokens | Reasoning tokens (share) | Claims, grounded (share) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 9461 | 4 | 6.76 | 4,611 | 7,595 | 28,238 | 0 | 43,622 | 25,074 (57.5%) | 266 (100.0%) |
| 16 | 2751 | 16 | 23.26 | 15,887 | 26,151 | 28,238 | 0 | 43,704 | 25,208 (57.7%) | 268 (99.6%) |
| 32 | 1560 | 32 | 41.03 | 27,410 | 45,512 | 28,238 | 0 | 42,760 | 24,602 (57.5%) | 263 (100.0%) |

### Run notes

- 4 streams: wait for a full token bucket 273 ms, admission waits of the client-side mirror 0 (0 ms).
- 16 streams: wait for a full token bucket 19429 ms, admission waits of the client-side mirror 0 (0 ms).
- 32 streams: wait for a full token bucket 25298 ms, admission waits of the client-side mirror 0 (0 ms).

## Reasoning effort at the extraction budget

The extraction workload with `max_completion_tokens: 1536` on 4 streams. Each effort has 12 requests. "Omitted" sends no `reasoning_effort` field.

| Reasoning effort | HTTP 200 | Valid | Truncated | Invalid JSON | TTFT p50 / p95 | First answer p50 / p95 | Total p50 / p95 / max | Completion tokens, mean / max | Reasoning tokens (share) | Claims, grounded (share) | Other outcomes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| omitted | 12 | 3 (25.0%) | 9 (75.0%) | 9 (75.0%) | 356 / 612 | 877 / 921 | 982 / 1332 / 1339 | 1,481 / 1,536 | 16,177 (91.1%) | 13 (100.0%) | none |
| none | 12 | 12 (100.0%) | 0 (0.0%) | 0 (0.0%) | 265 / 1394 | 265 / 1394 | 428 / 1523 / 1626 | 325 / 433 | 0 (0.0%) | 50 (100.0%) | none |
| low | 12 | 12 (100.0%) | 0 (0.0%) | 0 (0.0%) | 322 / 419 | 493 / 616 | 545 / 793 / 862 | 672 / 957 | 4,570 (56.7%) | 50 (100.0%) | none |
| medium | 12 | 12 (100.0%) | 0 (0.0%) | 0 (0.0%) | 334 / 421 | 591 / 667 | 710 / 842 / 938 | 930 / 1,319 | 7,133 (63.9%) | 54 (100.0%) | none |
| high | 12 | 8 (66.7%) | 4 (33.3%) | 4 (33.3%) | 271 / 374 | 653 / 818 | 792 / 1068 / 1111 | 1,277 / 1,536 | 11,909 (77.7%) | 33 (100.0%) | none |

## Role limits of `spec.md` section 5.1

Each row of the section 5.1 table runs with its own reasoning effort and completion budget. Each group has 12 requests on 4 streams. The column "Tokens, mean prompt / mean completion / max completion" shows the use against the budget.

| Task | Effort | Max completion | Requests | Valid | Truncated | Invalid, not truncated | Tokens, mean prompt / mean completion / max completion | Reasoning share | TTFT p50 / p95 | First answer p50 / p95 | Total p50 / p95 / max | Queue p95 | Other outcomes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Query expansion | none | 512 | 12 | 12 (100.0%) | 0 | 0 | 191 / 80 / 113 | 0.0% | 325 / 444 | 325 / 444 | 350 / 564 / 570 | 86 | none |
| Research planning | low | 2048 | 12 | 12 (100.0%) | 0 | 0 | 322 / 499 / 647 | 46.3% | 359 / 436 | 466 / 559 | 587 / 708 / 712 | 178 | none |
| Evidence extraction | none | 1536 | 12 | 12 (100.0%) | 0 | 0 | 421 / 312 / 472 | 0.0% | 294 / 372 | 294 / 372 | 441 / 587 / 666 | 31 | none |
| Evidence extraction | low | 1536 | 12 | 12 (100.0%) | 0 | 0 | 445 / 690 / 831 | 57.6% | 344 / 413 | 525 / 590 | 637 / 713 / 724 | 20 | none |
| Branch analysis | low | 2048 | 12 | 12 (100.0%) | 0 | 0 | 349 / 608 / 978 | 70.7% | 268 / 397 | 519 / 593 | 619 / 717 / 748 | 13 | none |
| Gap analysis | low | 2048 | 12 | 12 (100.0%) | 0 | 0 | 314 / 618 / 834 | 61.7% | 371 / 567 | 576 / 815 | 676 / 906 / 983 | 60 | none |
| Gap analysis | medium | 2048 | 12 | 12 (100.0%) | 0 | 0 | 288 / 860 / 1,322 | 64.4% | 374 / 426 | 613 / 781 | 781 / 943 / 973 | 35 | none |
| Contradiction resolution | medium | 4096 | 12 | 12 (100.0%) | 0 | 0 | 339 / 608 / 829 | 76.3% | 331 / 511 | 570 / 848 | 622 / 883 / 992 | 39 | none |
| Exceptional hard reasoning | high | 8192 | 12 | 12 (100.0%) | 0 | 0 | 301 / 1,702 / 5,547 | 93.6% | 358 / 405 | 764 / 2910 | 809 / 2966 / 3584 | 71 | none |

## Overload behavior with admission control off

32 streams send 256 requests of the extraction workload with no client-side admission control. The burst starts with a full token bucket.

- Outcomes: 200: 140, 429: 116.
- Of the HTTP 200 responses: valid 140, truncated 0, invalid JSON 0.
- Wall time 3887 ms. Peak in flight 32. The accepted responses report 155,843 tokens, that is 40,093 tokens per second.
- Lowest value of `x-ratelimit-remaining-tokens-minute` in a response header: 28.
- `retry-after` in the 429 responses: 59, 60.

Example of a 429 response (request 123, 217 ms after dispatch):

```
retry-after: 59
x-ratelimit-remaining-tokens-minute: not sent
{"message":"Tokens per minute limit exceeded - too many tokens processed.","type":"too_many_tokens_error","param":"quota","code":"token_quota_exceeded"}
```

Token bucket recovery after the burst. Each row is one small request. Its response header reports the remaining tokens per minute.

| Milliseconds after the burst | Remaining tokens per minute |
| --- | --- |
| 201 | 1,891 |
| 2972 | 11,871 |
| 5705 | 16,851 |
| 8445 | 24,331 |
| 11177 | 31,811 |
| 13949 | 39,291 |
| 16663 | 44,271 |
| 19386 | 51,751 |
| 22107 | 59,231 |
| 24805 | 64,211 |
| 27538 | 71,691 |
| 30262 | 79,171 |
| 32973 | 86,651 |
| 35701 | 91,631 |
| 38504 | 99,111 |
| 41230 | 106,591 |
| 43965 | 114,071 |
| 46672 | 119,051 |
| 49388 | 126,531 |
| 52116 | 134,011 |
| 54826 | 138,991 |
| 57602 | 146,471 |
| 58851 | 146,451 |
| 60094 | 149,979 |

Remaining tokens per minute in the headers of the accepted requests, in request order: 132,385, 146,046, 94,775, 111,832, 127,251, 140,925, 139,221, 130,652, 110,140, 144,338, 118,706, 134,098, 115,250, 128,942, 142,638, 103,331, 125,543, 135,792, 93,065, 108,435, 122,135, 120,428, 106,729, 113,538, 137,508, 105,022, 99,902, 123,837, 98,211, 96,500, 101,627, 116,973, 100,545, 89,161, 99,559, 98,481, 97,229, 92,708, 95,529, 93,838, 94,284, 95,992, 92,574, 90,869, 86,184, 87,886, 85,822, 84,110, 80,343, 82,403, 80,678, 79,374, 78,415, 77,424, 75,720, 73,987, 71,468, 73,160, 69,746, 69,623, 68,400, 69,417, 68,181, 67,841, 67,160, 67,108, 66,010, 64,969, 63,737, 62,763, 61,744, 60,032, 57,681, 59,004, 56,707, 55,071, 56,777, 53,358, 51,654, 49,921, 48,748, 47,548, 36,789, 46,570, 44,847, 43,137, 41,437, 40,219, 38,511, 36,482, 36,214, 35,659, 33,957, 35,128, 34,673, 32,961, 32,281, 29,640, 31,347, 27,934, 26,243, 25,802, 24,098, 24,369, 22,677, 20,969, 19,716, 16,739, 18,433, 16,987, 16,006, 14,769, 11,345, 13,053, 10,345, 9,363, 7,661, 5,954, 4,248, 3,013, 1,300, 3,487, 2,350, 1,077, 392, 1,527, 403, 28, 157, 582, 680, 5,295, 3,585, 1,885, 710, 28, 547, 413, 235, 280.

## Quota account of the provider

The phase measures how many tokens the account reserves for one request, and when the account releases them. The response headers report a limit of 150,000 tokens per minute. Each request uses `reasoning_effort: "none"` and no stream. The name of the trial gives the completion limit, the schema and the number of requests. The column "Account used" is the limit minus the value of `x-ratelimit-remaining-tokens-minute` in the response header. The value includes the reservation of the request of that response. Each trial starts with one request of its kind, and the trial waits until the account admits that request.

A 400 answer carries no rate-limit header. The column "Account used" shows "not sent" for such a request, and its reservation is visible only in the polls.

After the measured requests, small requests without a schema read the account: the first one at once, then one every 2 seconds, up to 50. The account is full again when its remaining tokens are within 2,000 of the limit. The last column gives the dispatch time of the first poll that reported a full account.

Trials ran from 2026-11-27T15:18:27Z to 2026-11-27T15:19:04Z. The appendix has one row for each request.

| Trial | Requests | HTTP 200 | 429 | Other outcomes | Account used at each measured response | Request after the burst | Remaining at the polls | Account full again |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Limit 7,000, 20 requests at the same time, then 1 request | 22 | 22 | 0 | none | first 7,025; lowest 7,025; highest 126,170; last 7,445 | HTTP 200, 0 ms after the end of the last response of the burst | 149,519 | at poll 1, 0 ms after the last measured response |
| Limit omitted, plain prompt | 1 | 1 | 0 | none | 16,389 | not applicable | 149,959 | at poll 1, 0 ms after the last measured response |
| Limit omitted, schema with bounded fields | 1 | 1 | 0 | none | 16,432 | not applicable | 149,736 | at poll 1, 0 ms after the last measured response |
| Limit omitted, schema with string fields, 5 requests 2 seconds apart | 5 | 5 | 0 | none | 16,655; 16,392; 16,392; 16,392; 16,392 | not applicable | 149,790 | at poll 1, 0 ms after the last measured response |
| Limit omitted, 3 requests with a schema that the API rejects | 3 | 0 | 0 | 400: 3 | not sent | not applicable | first 110,594; lowest 110,594; highest 149,979; last 149,979 | at poll 9, 17854 ms after the last measured response |
| Limit 256, 3 requests with a schema that the API rejects | 3 | 0 | 0 | 400: 3 | not sent | not applicable | 149,451 | at poll 1, 0 ms after the last measured response |
| Limit -1, plain prompt | 1 | 1 | 0 | none | 16,389 | not applicable | 149,959 | at poll 1, 1 ms after the last measured response |
| Limit 40,961, plain prompt | 1 | 1 | 0 | none | 16,429 | not applicable | 149,919 | at poll 1, 0 ms after the last measured response |

## Jev latency

All requests use the model alias `jev-latest`. The responses report `jev-1.14.0`. Latency is the client time from dispatch to the full response, in milliseconds. The sequential measurements use warm connections and exclude one warm-up request per shape.

### Sequential requests

Latency in milliseconds. 30 requests per shape.

| Request shape | Requests | Peak in flight | Valid | p50 | p95 | p99 | Mean | Min | Max | Requests/s | Input tokens | Output tokens | Other outcomes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Classify: `choice` with 4 criteria | 30 | 1 | 30 | 176 | 202 | 211 | 177 | 153 | 214 | 5.6 | 401 to 433 | 49 to 51 | none |
| Judge: `noul` | 30 | 1 | 30 | 174 | 203 | 204 | 177 | 153 | 205 | 5.7 | 395 to 433 | 20 to 20 | none |
| Relation: `choice` with 3 criteria | 30 | 1 | 30 | 176 | 194 | 203 | 175 | 154 | 206 | 5.7 | 430 to 468 | 43 to 45 | none |
| Score: `score` with 5 levels | 30 | 1 | 30 | 181 | 202 | 213 | 182 | 157 | 217 | 5.5 | 416 to 450 | 20 to 20 | none |
| Batch: `choice`, `noul` and `score` in one request | 30 | 1 | 30 | 181 | 210 | 275 | 187 | 157 | 300 | 5.4 | 669 to 741 | 82 to 84 | none |

### Concurrent requests

Latency in milliseconds. Each group is a closed loop with the shown number of streams.

| Request shape | Streams | Requests | Peak in flight | Valid | p50 | p95 | p99 | Mean | Min | Max | Requests/s | Input tokens | Output tokens | Other outcomes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Classify: `choice` with 4 criteria | 4 | 8 | 4 | 8 | 178 | 235 | 245 | 188 | 152 | 247 | 19.4 | 401 to 433 | 49 to 51 | none |
| Judge: `noul` | 4 | 8 | 4 | 8 | 173 | 200 | 202 | 176 | 152 | 203 | 21.7 | 395 to 433 | 20 to 20 | none |
| Score: `score` with 5 levels | 4 | 8 | 4 | 8 | 167 | 180 | 181 | 167 | 152 | 181 | 23.5 | 416 to 450 | 20 to 20 | none |
| Batch: `choice`, `noul` and `score` in one request | 4 | 8 | 4 | 8 | 178 | 199 | 203 | 179 | 162 | 204 | 21.7 | 669 to 741 | 82 to 84 | none |
| Classify: `choice` with 4 criteria | 16 | 32 | 16 | 32 | 178 | 238 | 289 | 194 | 160 | 310 | 66.3 | 401 to 433 | 49 to 51 | none |
| Judge: `noul` | 16 | 32 | 16 | 32 | 177 | 210 | 260 | 182 | 157 | 281 | 69.0 | 395 to 433 | 20 to 20 | none |
| Score: `score` with 5 levels | 16 | 32 | 16 | 32 | 179 | 199 | 203 | 178 | 148 | 203 | 82.9 | 416 to 450 | 20 to 20 | none |
| Batch: `choice`, `noul` and `score` in one request | 16 | 32 | 16 | 32 | 177 | 207 | 216 | 181 | 151 | 218 | 81.2 | 669 to 741 | 82 to 84 | none |
| Classify: `choice` with 4 criteria | 32 | 64 | 32 | 64 | 184 | 250 | 263 | 195 | 147 | 274 | 140.4 | 401 to 433 | 49 to 51 | none |
| Judge: `noul` | 32 | 64 | 32 | 64 | 180 | 204 | 330 | 186 | 157 | 451 | 125.7 | 395 to 433 | 20 to 20 | none |
| Score: `score` with 5 levels | 32 | 64 | 32 | 64 | 185 | 218 | 236 | 188 | 161 | 251 | 152.0 | 416 to 450 | 20 to 20 | none |
| Batch: `choice`, `noul` and `score` in one request | 32 | 64 | 32 | 64 | 186 | 223 | 234 | 188 | 156 | 236 | 160.4 | 669 to 741 | 82 to 84 | none |

### Answer distribution over all Jev requests

- Classify: `choice` with 4 criteria: intent=lookup (67 requests); intent=synthesis (34 requests); intent=comparison (33 requests).
- Judge: `noul`: supported=0.0 (100 requests); supported=0.8 (18 requests); supported=0.7 (16 requests).
- Relation: `choice` with 3 criteria: relation=contradicts (22 requests); relation=supports (8 requests).
- Score: `score` with 5 levels: gap_importance=0.1 (45 requests); gap_importance=3.0 (35 requests); gap_importance=0.4 (22 requests); gap_importance=0.3 (17 requests); gap_importance=3.1 (9 requests); gap_importance=0.5 (3 requests); gap_importance=2.9 (2 requests); gap_importance=0.2 (1 requests).

## Options that the deployed model accepts

Each probe is one request to `qwen-3.8-27b`. **Accepted** means HTTP 200. **Rejected** means an HTTP 4xx answer with an error message, so the API does not support the option. **Inconclusive** means that the API gave no such answer in the attempts of the probe.

- Probes: 106 from 2026-11-27T14:44:59Z to 2026-11-27T14:45:37Z. Accepted 64, rejected 42, inconclusive 0.
- Control probes: 18 of 18 gave the expected answer. Expected answers: `reasoning_effort: "none"` gives HTTP 200 and no reasoning token; `reasoning_effort: "xhigh"` gives HTTP 400. Each control probe ran at the start, in the middle and at the end of the phase.
- Requests that the script sent again after a 429 answer, a 5xx answer or a missing answer: 0.
- `model` in the responses: `qwen-3.8-27b`. `system_fingerprint` in the responses: `fp_ff5ec369fa997e38c79b`.
"tokens A+B" in the observations shows prompt tokens and completion tokens. The probes with "extraction prompt" use the workload of the throughput phase.

### Reasoning control

- **Accepted (14):** reasoning_effort omitted (provider default); reasoning_effort none; reasoning_effort low; reasoning_effort medium; reasoning_effort high; reasoning_format parsed; reasoning_format none; reasoning_format raw; reasoning_format raw, json_schema; reasoning_format raw, json_schema, stream; clear_thinking true; disable_reasoning true; disable_reasoning true, extraction prompt; reasoning_effort omitted, extraction prompt.
- **Rejected (12):** reasoning_effort xhigh (HTTP 400); reasoning_effort minimal (HTTP 400); reasoning_effort max (HTTP 400); reasoning_effort default (HTTP 400); reasoning_effort auto (HTTP 400); reasoning_format hidden (HTTP 400); disable_reasoning false, reasoning_effort none (HTTP 400); disable_reasoning true, reasoning_effort high (HTTP 400); enable_thinking false (HTTP 400); reasoning_effort none, enable_thinking true (HTTP 400); thinking_budget 16 (HTTP 400); preserve_thinking true (HTTP 400).


| Probe | Verdict | HTTP | Attempts | Observation |
| --- | --- | --- | --- | --- |
| reasoning_effort omitted (provider default) | Accepted | 200 | 1 | finish stop, tokens 74+32, reasoning 27; content "\n\n391"; reasoning chars 75 |
| reasoning_effort none | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort low | Accepted | 200 | 1 | finish stop, tokens 62+62, reasoning 57; content "\n\n391"; reasoning chars 110 |
| reasoning_effort medium | Accepted | 200 | 1 | finish stop, tokens 36+57, reasoning 52; content "\n\n391"; reasoning chars 87 |
| reasoning_effort high | Accepted | 200 | 1 | finish stop, tokens 74+46, reasoning 41; content "\n\n391"; reasoning chars 121 |
| reasoning_effort xhigh | Rejected | 400 | 1 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort minimal | Rejected | 400 | 1 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'minimal' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort max | Rejected | 400 | 1 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'max' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort default | Rejected | 400 | 1 | {"message":"reasoning_effort: Input should be 'none', 'minimal', 'low', 'medium', 'high', 'xhigh' or 'max'","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| reasoning_effort auto | Rejected | 400 | 1 | {"message":"reasoning_effort: Input should be 'none', 'minimal', 'low', 'medium', 'high', 'xhigh' or 'max'","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| reasoning_format parsed | Accepted | 200 | 1 | finish stop, tokens 62+62, reasoning 57; content "\n\n391"; reasoning chars 110 |
| reasoning_format none | Accepted | 200 | 1 | finish stop, tokens 62+54, reasoning 49; content "\n\n391"; reasoning chars 71 |
| reasoning_format raw | Accepted | 200 | 1 | finish stop, tokens 62+62, reasoning 57; content "The user wants me to multiply 17 by 23 and give just the number.\n\n17 ×…" |
| reasoning_format raw, json_schema | Accepted | 200 | 1 | finish stop, tokens 208+186, reasoning 157; JSON invalid; content "The user is asking for a famous R-rated sci-fi movie from the 1990s. L…" |
| reasoning_format raw, json_schema, stream | Accepted | 200 | 1 | finish stop, tokens 208+214, reasoning 187; stream done true, 23 chunks; JSON invalid; content "The user is asking for a famous R-rated sci-fi movie from the 1990s. L…" |
| reasoning_format hidden | Rejected | 400 | 1 | {"message":"qwen-3.8-27b does not support 'hidden' reasoning format.","type":"invalid_request_error","param":"reasoning_format","code":"wrong_api_format","id":""} |
| clear_thinking true | Accepted | 200 | 1 | finish stop, tokens 62+63, reasoning 58; content "\n\n391"; reasoning chars 117 |
| disable_reasoning true | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0; content "391" |
| disable_reasoning true, extraction prompt | Accepted | 200 | 1 | finish stop, tokens 440+339, reasoning 0; JSON ok; content "{\n  \"claims\": [\n    {\n      \"text\": \"The qwen-3.8-27b model costs $0.9…" |
| reasoning_effort omitted, extraction prompt | Accepted | 200 | 1 | finish length, tokens 476+1536, reasoning 1536; JSON invalid; content ""; reasoning chars 5746 |
| disable_reasoning false, reasoning_effort none | Rejected | 400 | 1 | {"message":"Cannot specify both disable_reasoning and reasoning_effort parameters","type":"invalid_request_error","param":"disable_reasoning","code":"wrong_api_format","id":""} |
| disable_reasoning true, reasoning_effort high | Rejected | 400 | 1 | {"message":"Cannot specify both disable_reasoning and reasoning_effort parameters","type":"invalid_request_error","param":"disable_reasoning","code":"wrong_api_format","id":""} |
| enable_thinking false | Rejected | 400 | 1 | {"message":"enable_thinking: property 'enable_thinking' is unsupported","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| reasoning_effort none, enable_thinking true | Rejected | 400 | 1 | {"message":"enable_thinking: property 'enable_thinking' is unsupported","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| thinking_budget 16 | Rejected | 400 | 1 | {"message":"thinking_budget: property 'thinking_budget' is unsupported","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| preserve_thinking true | Rejected | 400 | 1 | {"message":"preserve_thinking: property 'preserve_thinking' is unsupported","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |

### Structured output

- **Accepted (7):** response_format text; response_format json_object; response_format json_object, stream; json_schema strict true; json_schema strict false; json_schema strict omitted; json_schema strict true, stream.
- **Rejected (0):** none.


| Probe | Verdict | HTTP | Attempts | Observation |
| --- | --- | --- | --- | --- |
| response_format text | Accepted | 200 | 1 | finish length, tokens 44+128, reasoning 0; JSON invalid; content "A perfect recommendation for you is **Alien 3** (1992).\n\nHere’s why it…" |
| response_format json_object | Accepted | 200 | 1 | finish stop, tokens 129+41, reasoning 0; JSON ok; content "{\n  \"title\": \"The Matrix\",\n  \"year\": 1999,\n  \"rating\": \"R\",\n  \"genre\":…" |
| response_format json_object, stream | Accepted | 200 | 1 | finish stop, tokens 129+54, reasoning 0; stream done true, 7 chunks; JSON ok; content "{\n  \"movie\": \"The Matrix\",\n  \"director\": \"The Wachowskis\",\n  \"year\": 1…" |
| json_schema strict true | Accepted | 200 | 1 | finish stop, tokens 184+39, reasoning 0; JSON ok; content "{\n  \"title\": \"Alien: Resurrection\",\n  \"director\": \"Jean-Pierre Jeunet\"…" |
| json_schema strict false | Accepted | 200 | 1 | finish stop, tokens 184+39, reasoning 0; JSON ok; content "{\n  \"title\": \"Alien: Resurrection\",\n  \"director\": \"Jean-Pierre Jeunet\"…" |
| json_schema strict omitted | Accepted | 200 | 1 | finish stop, tokens 184+34, reasoning 0; JSON ok; content "{\n  \"title\": \"The Matrix\",\n  \"director\": \"Lana Wachowski\",\n  \"year\": 1…" |
| json_schema strict true, stream | Accepted | 200 | 1 | finish stop, tokens 184+34, reasoning 0; stream done true, 6 chunks; JSON ok; content "{\n  \"title\": \"The Matrix\",\n  \"director\": \"Lana Wachowski\",\n  \"year\": 1…" |

### Schema shape

- **Accepted (17):** empty object; optional fields (required is a subset); enum; number minimum and maximum; number exclusiveMinimum and exclusiveMaximum; anyOf, nested; anyOf with null (nullable); type array [string, null]; string pattern; string format; string minLength and maxLength; array minItems and maxItems; $defs with local $ref; nesting depth 10; json_schema.description; annotations: $schema, title, description, default; discriminated union with enum.
- **Rejected (26):** root is an array (HTTP 400); root is a string enum (HTTP 400); root without properties (HTTP 400); boolean schema (HTTP 400); additionalProperties omitted (HTTP 400); additionalProperties true (HTTP 400); additionalProperties is a schema (record) (HTTP 400); nested object without additionalProperties (HTTP 400); const (HTTP 400); oneOf (HTTP 400); allOf (HTTP 400); nullable true (HTTP 400); array without items (HTTP 400); array items true (HTTP 400); array prefixItems (HTTP 400); recursive $ref (HTTP 400); external $ref (HTTP 400); if and then (HTTP 400); patternProperties (HTTP 400); unevaluatedProperties false (HTTP 400); dependentRequired (HTTP 400); minProperties and maxProperties (HTTP 400); uniqueItems (HTTP 400); nesting depth 12 (HTTP 400); json_schema.name missing (HTTP 400); discriminated union with const (HTTP 400).


| Probe | Verdict | HTTP | Attempts | Observation |
| --- | --- | --- | --- | --- |
| root is an array | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'items'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| root is a string enum | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'enum'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| root without properties | Rejected | 400 | 1 | {"message":"Top level key(s) 'properties' missing in JSON schema.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| empty object | Accepted | 200 | 1 | finish stop, tokens 149+6, reasoning 0; JSON ok |
| boolean schema | Rejected | 400 | 1 | {"message":"response_format.json_schema.json_schema.schema: Input should be an object","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| additionalProperties omitted | Rejected | 400 | 1 | {"message":"'additionalProperties' is required to be supplied and set to false.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| additionalProperties true | Rejected | 400 | 1 | {"message":"'additionalProperties' is required to be supplied and set to false.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| additionalProperties is a schema (record) | Rejected | 400 | 1 | {"message":"'additionalProperties' is required to be supplied and set to false.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| nested object without additionalProperties | Rejected | 400 | 1 | {"message":"'additionalProperties' is required to be supplied and set to false.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| optional fields (required is a subset) | Accepted | 200 | 1 | finish stop, tokens 181+34, reasoning 0; JSON ok |
| enum | Accepted | 200 | 1 | finish stop, tokens 178+7, reasoning 0; JSON ok |
| const | Rejected | 400 | 1 | {"message":"Unsupported JSON schema fields in schema with keys: dict_keys(['const']).","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| number minimum and maximum | Accepted | 200 | 1 | finish stop, tokens 177+14, reasoning 0; JSON ok |
| number exclusiveMinimum and exclusiveMaximum | Accepted | 200 | 1 | finish stop, tokens 173+10, reasoning 0; JSON ok |
| anyOf, nested | Accepted | 200 | 1 | finish stop, tokens 171+14, reasoning 0; JSON ok |
| anyOf with null (nullable) | Accepted | 200 | 1 | finish stop, tokens 168+15, reasoning 0; JSON ok |
| type array [string, null] | Accepted | 200 | 1 | finish stop, tokens 163+14, reasoning 0; JSON ok |
| oneOf | Rejected | 400 | 1 | {"message":"Unsupported JSON schema fields in schema with keys: dict_keys(['oneOf']).","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| allOf | Rejected | 400 | 1 | {"message":"Unsupported JSON schema fields in schema with keys: dict_keys(['allOf']).","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| nullable true | Rejected | 400 | 1 | {"message":"Invalid fields for schema with types ['string']: {'nullable'}","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| string pattern | Accepted | 200 | 1 | finish stop, tokens 169+12, reasoning 0; JSON ok |
| string format | Accepted | 200 | 1 | finish stop, tokens 167+31, reasoning 0; JSON ok |
| string minLength and maxLength | Accepted | 200 | 1 | finish stop, tokens 173+13, reasoning 0; JSON ok |
| array minItems and maxItems | Accepted | 200 | 1 | finish stop, tokens 182+19, reasoning 0; JSON ok |
| array without items | Rejected | 400 | 1 | {"message":"Array fields require at least one of 'items' or 'prefixItems'.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| array items true | Rejected | 400 | 1 | {"message":"Unsupported value: 'items' cannot be set to true in array.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| array prefixItems | Rejected | 400 | 1 | {"message":"Unsupported JSON schema fields in schema with keys: dict_keys(['prefixItems', 'items']).","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| $defs with local $ref | Accepted | 200 | 1 | finish stop, tokens 200+23, reasoning 0; JSON ok |
| recursive $ref | Rejected | 400 | 1 | {"message":"Recursive schemas are currently not supported. Please adjust your schema and try again.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| external $ref | Rejected | 400 | 1 | {"message":"Error while resolving `https://example.com/person.json`: CerebrasAPIException: Invalid schema: Remote references are not permitted. Reference can only point to definitions defined at the top level of the schema.","type… |
| if and then | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'if', 'then'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| patternProperties | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'patternProperties'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| unevaluatedProperties false | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'unevaluatedProperties'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| dependentRequired | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'dependentRequired'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| minProperties and maxProperties | Rejected | 400 | 1 | {"message":"Extra top level keys found in JSON schema: {'maxProperties', 'minProperties'}.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| uniqueItems | Rejected | 400 | 1 | {"message":"Invalid fields for schema with types ['array']: {'uniqueItems'}","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| nesting depth 10 | Accepted | 200 | 1 | finish stop, tokens 376+99, reasoning 0; JSON ok |
| nesting depth 12 | Rejected | 400 | 1 | {"message":"Total nested levels in JSON schema cannot exceed 10. Found 12 nested levels.","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |
| json_schema.name missing | Rejected | 400 | 1 | {"message":"response_format.json_schema.json_schema.name: Field required","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| json_schema.description | Accepted | 200 | 1 | finish stop, tokens 185+34, reasoning 0; JSON ok |
| annotations: $schema, title, description, default | Accepted | 200 | 1 | finish stop, tokens 220+23, reasoning 0; JSON ok |
| discriminated union with enum | Accepted | 200 | 1 | finish stop, tokens 271+37, reasoning 0; JSON ok |
| discriminated union with const | Rejected | 400 | 1 | {"message":"Unsupported JSON schema fields in schema with keys: dict_keys(['const']).","type":"invalid_request_error","param":"response_format","code":"wrong_api_format","id":""} |

### Constraint enforcement

- **Accepted (18):** minimum 2020 on year, prompt asks 1990s, strict; minimum 2020 on year, prompt asks 1990s, strict false; enum [G, PG] on rating, prompt asks R, strict; enum [G, PG] on rating, prompt asks R, strict false; pattern ^[0-9]{4}$ on title, strict; pattern ^[0-9]{4}$ on title, strict false; pattern ^[A-Z ]+$ on director, strict; pattern ^[A-Z ]+$ on director, strict false; format email on title, strict; format email on title, strict false; maxLength 3 on title, strict; maxLength 3 on title, strict false; minLength 200 on title, strict; minItems 3 on genres, prompt says one, strict; minItems 3 on genres, prompt says one, strict false; maxItems 1 on genres, prompt asks three, strict; maxItems 1 on genres, prompt asks three, strict false; multipleOf 10 on year, strict.
- **Rejected (0):** none.


| Probe | Verdict | HTTP | Attempts | Observation |
| --- | --- | --- | --- | --- |
| minimum 2020 on year, prompt asks 1990s, strict | Accepted | 200 | 1 | finish stop, tokens 189+26, reasoning 0; JSON ok; content "{\n  \"title\": \"Alien: Resurrection\",\n  \"year\": 2020\n}" |
| minimum 2020 on year, prompt asks 1990s, strict false | Accepted | 200 | 1 | finish stop, tokens 189+23, reasoning 0; JSON ok; content "{\n  \"title\": \"Total Recall\",\n  \"year\": 2030\n}" |
| enum [G, PG] on rating, prompt asks R, strict | Accepted | 200 | 1 | finish stop, tokens 181+21, reasoning 0; JSON ok; content "{\n  \"title\": \"Strange Days\",\n  \"rating\": \"PG\"\n}" |
| enum [G, PG] on rating, prompt asks R, strict false | Accepted | 200 | 1 | finish stop, tokens 181+25, reasoning 0; JSON ok; content "{\n  \"title\": \"The Godfather: Part I\",\n  \"rating\": \"G\"\n}" |
| pattern ^[0-9]{4}$ on title, strict | Accepted | 200 | 1 | finish stop, tokens 172+15, reasoning 0; JSON ok; content "{\n  \"title\": \"1997\"\n}" |
| pattern ^[0-9]{4}$ on title, strict false | Accepted | 200 | 1 | finish stop, tokens 172+15, reasoning 0; JSON ok; content "{\n  \"title\": \"1997\"\n}" |
| pattern ^[A-Z ]+$ on director, strict | Accepted | 200 | 1 | finish stop, tokens 154+13, reasoning 0; JSON ok; content "{\"director\": \"WOACHY THE BROTHERS\"}" |
| pattern ^[A-Z ]+$ on director, strict false | Accepted | 200 | 1 | finish stop, tokens 154+10, reasoning 0; JSON ok; content "{\"director\": \"WACHOWSKI\"}" |
| format email on title, strict | Accepted | 200 | 1 | finish stop, tokens 166+14, reasoning 0; JSON ok; content "{\n  \"title\": \"user@example.com\"\n}" |
| format email on title, strict false | Accepted | 200 | 1 | finish stop, tokens 166+15, reasoning 0; JSON ok; content "{\n  \"title\": \"aliens@example.com\"\n}" |
| maxLength 3 on title, strict | Accepted | 200 | 1 | finish stop, tokens 165+8, reasoning 0; JSON ok; content "{\"title\":\"T1R\"}" |
| maxLength 3 on title, strict false | Accepted | 200 | 1 | finish stop, tokens 165+12, reasoning 0; JSON ok; content "{\n  \"title\": \"Ak\"\n}" |
| minLength 200 on title, strict | Accepted | 200 | 1 | finish stop, tokens 168+127, reasoning 0; JSON ok; content "{\n  \"title\": \"Alien Resurrection stands as a definitive example of the…" |
| minItems 3 on genres, prompt says one, strict | Accepted | 200 | 1 | finish stop, tokens 172+14, reasoning 0; JSON ok; content "{\"genres\": [\"Action\", \"Science Fiction\", \"War\"]}" |
| minItems 3 on genres, prompt says one, strict false | Accepted | 200 | 1 | finish stop, tokens 172+14, reasoning 0; JSON ok; content "{\"genres\": [\"Science Fiction\", \"Action\", \"War\"]}" |
| maxItems 1 on genres, prompt asks three, strict | Accepted | 200 | 1 | finish stop, tokens 160+18, reasoning 0; JSON ok; content "{\n  \"genres\": [\n    \"Action\"\n  ]\n}" |
| maxItems 1 on genres, prompt asks three, strict false | Accepted | 200 | 1 | finish stop, tokens 160+8, reasoning 0; JSON ok; content "{\"genres\": [\"Science Fiction\"]}" |
| multipleOf 10 on year, strict | Accepted | 200 | 1 | finish stop, tokens 167+14, reasoning 0; JSON ok; content "{\n  \"year\": 2000\n}" |

### Limits and parameters

- **Accepted (5):** max_tokens alias; max_completion_tokens -1; max_completion_tokens 40961; temperature 0; seed 42.
- **Rejected (4):** max_tokens and max_completion_tokens together (HTTP 400); max_completion_tokens 0 (HTTP 400); temperature 2.1 (HTTP 400); unknown top-level field (HTTP 400).


| Probe | Verdict | HTTP | Attempts | Observation |
| --- | --- | --- | --- | --- |
| max_tokens alias | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0 |
| max_tokens and max_completion_tokens together | Rejected | 400 | 1 | {"message":"Setting \"max_tokens\" and \"max_completion_tokens\" at the same time is not supported.","type":"invalid_request_error","param":"max_tokens","code":"wrong_api_format","id":""} |
| max_completion_tokens 0 | Rejected | 400 | 1 | {"message":"\"max_completion_tokens\" must be -1 or greater than 0","type":"invalid_request_error","param":"max_completion_tokens","code":"wrong_api_format","id":""} |
| max_completion_tokens -1 | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0 |
| max_completion_tokens 40961 | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0 |
| temperature 0 | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0 |
| temperature 2.1 | Rejected | 400 | 1 | {"message":"temperature: Input should be less than or equal to 2","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |
| seed 42 | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0 |
| unknown top-level field | Rejected | 400 | 1 | {"message":"fizz_buzz: property 'fizz_buzz' is unsupported","type":"invalid_request_error","param":"validation_error","code":"wrong_api_format"} |

### Completion limit omitted

- **Accepted (3):** max_completion_tokens omitted, plain prompt; max_completion_tokens omitted, json_schema with bounded fields; max_completion_tokens omitted, json_schema with string fields.
- **Rejected (0):** none.


| Probe | Verdict | HTTP | Attempts | Observation |
| --- | --- | --- | --- | --- |
| max_completion_tokens omitted, plain prompt | Accepted | 200 | 1 | finish stop, tokens 38+4, reasoning 0; account remaining 121901 of 150000 tokens per minute |
| max_completion_tokens omitted, json_schema with bounded fields | Accepted | 200 | 1 | finish stop, tokens 208+22, reasoning 0; JSON ok; account remaining 121849 of 150000 tokens per minute |
| max_completion_tokens omitted, json_schema with string fields | Accepted | 200 | 1 | finish stop, tokens 184+34, reasoning 0; JSON ok; account remaining 121619 of 150000 tokens per minute |

### Control probes

| Probe | Expected answer | Answer as expected | HTTP | Observation |
| --- | --- | --- | --- | --- |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort none | HTTP 200 and no reasoning token | yes | 200 | finish stop, tokens 38+4, reasoning 0; content "391" |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |
| reasoning_effort xhigh | HTTP 400 | yes | 400 | {"message":"Please fix the api request format. Error due to unsupported reasoning_effort 'xhigh' for this model","type":"invalid_request_error","param":"reasoning_effort","code":"wrong_api_format"} |

## Superseded attempts

A later run replaced these phase results. They stay here as evidence. Their spend stays in the token usage table.

| Start (UTC) | Phase | Result |
| --- | --- | --- |
| 2026-11-27T14:00:27Z | capabilities | 103 requests, HTTP 200: 45, 400: 21, 429: 37, 0 without a final answer |
| 2026-11-27T14:19:41Z | capabilities | 103 probes, HTTP 200: 70, 400: 51, 0 without a final answer, 2 sent again |
| 2026-11-27T14:46:34Z | quota | Limit 7,000, 20 requests at the same time, then 1 request: HTTP 200: 22; Limit omitted, plain prompt: HTTP 200: 1; Limit omitted, schema with bounded fields: HTTP 200: 1; Limit omitted, schema with string fields, 5 requests 2 seconds apart: HTTP 200: 5; Limit -1, plain prompt: HTTP 200: 1 |
| 2026-11-27T15:00:20Z | quota | Limit 7,000, 20 requests at the same time, then 1 request: HTTP 200: 22; Limit omitted, plain prompt: HTTP 200: 1; Limit omitted, schema with bounded fields: HTTP 200: 1; Limit omitted, schema with string fields, 5 requests 2 seconds apart: HTTP 200: 5; Limit omitted, 3 requests with a schema that the API rejects: HTTP 400: 3; Limit 256, 3 requests with a schema that the API rejects: HTTP 400: 3; Limit -1, plain prompt: HTTP 200: 1 |
| 2026-11-27T15:26:51Z | throughput | Discarded. Two runs of this phase were active at the same time, from 15:26:51 to 15:29:06 UTC. The lines of the run at 15:27:02: level 4: bucket ready after 17922 ms; 64 requests, valid 64, ttft p50/p95 280/384 ms, total p50/p95 542/667 ms. Level 16: bucket ready after 48493 ms; 64 requests, valid 64, ttft p50/p95 316/507 ms, total p50/p95 621/895 ms. The lines of the run at 15:26:51: level 32: bucket ready after 55140 ms; 64 requests, valid 63, truncated 1, ttft p50/p95 380/813 ms, total p50/p95 659/1075 ms. The per-request data of both runs is lost. |

10 probes of earlier attempts of the capabilities phase gave another answer than the last run. The comparison uses the probes with a final answer in both attempts. A different answer can come from a change of the API or from a change of the script. See the reading at the top of this report.

| Probe | Earlier answer | Last run |
| --- | --- | --- |
| reasoning_effort omitted (provider default) | 2026-11-27T14:00:27Z: HTTP 200, reasoning 0 | HTTP 200, reasoning above 0 |
| reasoning_effort none | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 200, reasoning 0 |
| reasoning_effort xhigh | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 400 |
| reasoning_effort minimal | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 400 |
| reasoning_effort max | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 400 |
| reasoning_effort default | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 400 |
| reasoning_effort auto | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 400 |
| reasoning_effort omitted, extraction prompt | 2026-11-27T14:00:27Z: HTTP 200, ok, reasoning above 0 | HTTP 200, invalid, reasoning above 0 |
| disable_reasoning false, reasoning_effort none | 2026-11-27T14:00:27Z: HTTP 200, reasoning above 0 | HTTP 400 |
| disable_reasoning true, reasoning_effort high | 2026-11-27T14:00:27Z: HTTP 200, reasoning 0 | HTTP 400 |

## Token usage and cost

Neither API returns a monetary amount. The script computes the cost as provider-reported token usage times the published price of 2026-11-27.

| Run (UTC) | Phases | Qwen requests | Qwen prompt tokens | Qwen completion tokens | Jev requests | Jev input tokens | Cerebras cost | TypeSafe cost | Total |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27T14:00:24Z | capabilities | 46 | 6,218 | 4,431 | 0 | 0 | $0.0128 | $0.0000 | $0.0128 |
| 2026-11-27T14:19:41Z | capabilities | 71 | 9,846 | 4,685 | 0 | 0 | $0.0167 | $0.0000 | $0.0167 |
| 2026-11-27T14:44:59Z | capabilities | 74 | 10,276 | 4,005 | 0 | 0 | $0.0161 | $0.0000 | $0.0161 |
| 2026-11-27T14:46:34Z | quota | 36 | 1,542 | 205 | 0 | 0 | $0.0018 | $0.0000 | $0.0018 |
| 2026-11-27T15:00:20Z | quota | 46 | 1,722 | 221 | 0 | 0 | $0.0020 | $0.0000 | $0.0020 |
| 2026-11-27T15:18:27Z | quota | 48 | 1,758 | 233 | 0 | 0 | $0.0021 | $0.0000 | $0.0021 |
| 2026-11-27T15:22:52Z | modes | 66 | 26,491 | 56,224 | 0 | 0 | $0.1100 | $0.0000 | $0.1100 |
| 2026-11-27T15:23:21Z | roles | 118 | 35,810 | 71,753 | 0 | 0 | $0.1424 | $0.0000 | $0.1424 |
| 2026-11-27T15:26:51Z | throughput | 315 | 86,111 | 130,168 | 0 | 0 | $0.2792 | $0.0000 | $0.2792 |
| 2026-11-27T15:27:02Z | throughput | 193 | 57,726 | 86,470 | 0 | 0 | $0.1860 | $0.0000 | $0.1860 |
| 2026-11-27T15:35:32Z | throughput | 310 | 87,046 | 131,581 | 0 | 0 | $0.2822 | $0.0000 | $0.2822 |
| 2026-11-27T15:37:21Z | overload | 230 | 63,410 | 95,158 | 0 | 0 | $0.2046 | $0.0000 | $0.2046 |
| 2026-11-27T15:38:50Z | jev | 0 | 0 | 0 | 572 | 278,963 | $0.0000 | $0.0117 | $0.0117 |
| Total |  | 1,553 | 387,956 | 585,134 | 572 | 278,963 | $1.2559 | $0.0117 | $1.2676 |

- Cerebras: prompt tokens x $0.99 plus completion tokens x $1.49, each per million tokens. Cached prompt tokens cost the same as other prompt tokens.
- TypeSafe: input tokens x $0.042 per million tokens. Output tokens are free.
- Total spend of all runs of this script: $1.2676 of the $6.00 budget.
- Each run counts every request that it sends, including warm-up requests and token bucket polls.
- Repaired ledger: Two runs of the throughput phase were active at the same time on 2026-11-27, from 15:26:51 to 15:29:06 UTC. Their results are discarded. The run at 2026-11-27T15:26:51.821Z lost its last save. Its count of 315 requests and its cost of $0.2792 come from its last log line. Its token counts are the token counts of the run at 2026-11-27T15:35:32.692Z, scaled to that cost. The run at 2026-11-27T15:27:02.000Z stopped 4 seconds after its last save. Its missing usage is at most the warm-up and the measured requests of one level. The 64 measured requests of the level with 32 streams cost $0.0917 in the clean run. The missing cost is below that amount plus the cost of 64 small warm-up requests.

## Appendix: raw per-request data

The file `eval/reports/data/pre-m1-provider-throughput.json` holds the same records with the error bodies and the settings of each group.

### Qwen requests (616 rows)

Time columns are milliseconds. The decode rate is provider-reported completion tokens per second of `completion_time`.
```csv
phase,group,streams,i,status,finish,valid,truncated,ttft_ms,ttfa_ms,total_ms,queue_ms,prefill_ms,decode_ms,server_total_ms,decode_tok_s,prompt_tokens,completion_tokens,reasoning_tokens,cached_tokens,remaining_tokens_minute
throughput,4 streams,4,0,200,stop,true,false,264.33,445.59,640.45,7.78,7.16,238.7,262.34,2806.87,464,670,368,0,147974
throughput,4 streams,4,1,200,stop,true,false,300.66,454.68,554.1,13.69,7.88,247.55,276.01,2658.08,451,658,360,0,144561
throughput,4 streams,4,2,200,stop,true,false,296.82,459.36,563.86,8.18,7.66,267.6,285.58,2548.56,462,682,381,0,142836
throughput,4 streams,4,3,200,stop,true,false,364.71,518.36,625.49,7.78,6.88,262.73,281.89,2755.67,449,724,383,0,146268
throughput,4 streams,4,4,200,stop,true,false,269.48,429.32,515.67,7.72,6.94,247.51,264.35,2634.25,431,652,343,0,146596
throughput,4 streams,4,5,200,stop,true,false,358.71,498.13,601.37,7.71,7.08,241.02,260.51,2630.51,430,634,376,0,148287
throughput,4 streams,4,6,200,stop,true,false,244.18,405.73,506.16,7.82,6.64,260.21,276.87,2540.29,434,661,350,0,144892
throughput,4 streams,4,7,200,stop,true,false,402,555.33,638.82,7.71,7.72,225.85,245.98,2873.6,446,649,411,0,143159
throughput,4 streams,4,8,200,stop,true,false,278.52,413.09,515.33,10.74,6.52,242.88,263.2,2383.89,432,579,308,0,143333
throughput,4 streams,4,9,200,stop,true,false,266.12,449.32,579.88,7.74,7.67,318.18,335.79,2696.6,466,858,467,0,142263
throughput,4 streams,4,10,200,stop,true,false,287,543.23,638.93,7.82,7.31,374.29,392.3,2653.03,448,993,715,0,140541
throughput,4 streams,4,11,200,stop,true,false,258.86,437.13,621.54,7.71,6.96,266.67,283.51,1983.74,426,529,325,0,138847
throughput,4 streams,4,12,200,stop,true,false,250.05,376.1,462.14,7.65,7.85,197.52,215.15,2404.79,458,475,246,0,138189
throughput,4 streams,4,13,200,stop,true,false,242.33,439.2,544.25,7.85,7.05,298.65,315.64,2692.13,462,804,480,0,137499
throughput,4 streams,4,14,200,stop,true,false,283.96,478.77,629.56,7.87,7.15,353.33,376.04,2309.45,444,816,515,0,135799
throughput,4 streams,4,15,200,stop,true,false,289.73,477.04,558.5,7.96,7.12,275.27,297.85,2172.41,419,598,370,0,134898
throughput,4 streams,4,16,200,stop,true,false,346.7,447.97,542.07,27.02,8.29,252.32,289.49,2259.06,425,570,326,0,133190
throughput,4 streams,4,17,200,stop,true,false,257.98,521.06,618.38,7.81,7.09,249.74,266.86,2466.55,433,616,384,0,136918
throughput,4 streams,4,18,200,stop,true,false,245.35,525.07,642.5,8.08,7.19,391.76,409.07,2710.86,433,1062,690,0,136322
throughput,4 streams,4,19,200,stop,true,false,358.68,613.07,699.94,8.03,7.49,334.12,352.94,2418.31,429,808,553,0,135330
throughput,4 streams,4,20,200,stop,true,false,278.89,395.32,480.15,7.71,6.5,201.27,217.63,2509.08,421,505,268,0,133628
throughput,4 streams,4,21,200,stop,true,false,244.25,395.86,486.25,7.93,6.45,234.13,250.62,2408.89,422,564,311,0,132588
throughput,4 streams,4,22,200,stop,true,false,333.36,479.21,560.41,7.79,6.51,229.79,246.14,2489.21,421,572,325,0,132341
throughput,4 streams,4,23,200,stop,true,false,378.81,539.84,645.12,7.72,7.45,243.13,262.82,2755.73,452,670,384,0,130629
throughput,4 streams,4,24,200,stop,true,false,263.29,420.99,547.24,7.67,7.68,279.89,297.35,2586.74,464,724,337,0,128916
throughput,4 streams,4,25,200,stop,true,false,301.47,440.31,542.08,7.88,7.51,241.36,258.96,2688.88,451,649,353,0,127930
throughput,4 streams,4,26,200,stop,true,false,277.32,530.67,657.51,7.84,7.13,361.74,383.31,2728.48,462,987,618,0,128033
throughput,4 streams,4,27,200,stop,true,false,263.15,522.45,621.35,8.67,7.47,293.39,314.73,2716.48,449,797,479,0,126327
throughput,4 streams,4,28,200,stop,true,false,258.53,413.77,518.77,7.82,6.61,259.7,276.08,2591.49,431,673,306,0,124636
throughput,4 streams,4,29,200,stop,true,false,323.13,468.76,575.53,7.76,7.64,240.32,257.71,2513.36,430,604,338,0,123530
throughput,4 streams,4,30,200,stop,true,false,365.48,485.13,594.68,7.73,7.19,223.87,246.38,2488.03,434,557,234,0,128149
throughput,4 streams,4,31,200,stop,true,false,346.39,519.32,579.62,7.61,7.81,223.06,249.21,2577.83,446,575,326,0,126416
throughput,4 streams,4,32,200,stop,true,false,272.71,440.54,527.37,7.8,6.62,252.52,269.04,2241.39,432,566,359,0,125403
throughput,4 streams,4,33,200,stop,true,false,257.76,452.56,624.97,7.16,7.02,300.3,361.76,2664.04,466,800,479,0,123695
throughput,4 streams,4,34,200,stop,true,false,273.23,430.91,529.83,7.83,6.78,262.65,281.94,2661.34,448,699,374,0,124092
throughput,4 streams,4,35,200,stop,true,false,248.01,405.6,476.6,7.77,6.53,225.9,242.16,2532.12,426,572,349,0,122398
throughput,4 streams,4,36,200,stop,true,false,255.54,383.64,477.72,7.66,7.44,212.79,237.33,2720.96,458,579,293,0,120675
throughput,4 streams,4,37,200,stop,true,false,264.27,421.37,524.94,7.85,7.05,257.48,276.48,2749.69,462,708,388,0,119407
throughput,4 streams,4,38,200,stop,true,false,359.23,557.83,675.51,7.74,7.35,289.4,307.73,2612.29,444,756,475,0,119664
throughput,4 streams,4,39,200,stop,true,false,268.17,484.85,544.48,7.7,6.83,277.44,297.53,2443.78,419,678,473,0,117973
throughput,4 streams,4,40,200,stop,true,false,433.57,676.48,768.2,7.76,6.87,327.83,352.22,2367.11,425,776,521,0,116265
throughput,4 streams,4,41,200,stop,true,false,463.85,639.98,778.26,19.24,7.42,290.31,328.54,2504.19,433,727,445,0,115089
throughput,4 streams,4,42,200,stop,true,false,270.39,544.52,640.01,7.85,6.57,347.47,365.81,2679.39,433,931,566,0,114473
throughput,4 streams,4,43,200,stop,true,false,278.61,483.7,575.19,9.32,7.31,302.6,321.07,2385.99,429,722,472,0,113275
throughput,4 streams,4,44,200,stop,true,false,259.27,501.47,517.54,8.02,7.26,192.23,209.64,2600.99,421,500,251,0,116573
throughput,4 streams,4,45,200,stop,true,false,268.2,403.85,479.11,9.85,6.4,208.58,226.98,2416.29,422,504,287,0,115768
throughput,4 streams,4,46,200,stop,true,false,383.46,433.39,487.27,7.7,7.1,225.84,242.87,2630.17,421,594,341,0,115397
throughput,4 streams,4,47,200,stop,true,false,366.34,530.75,617.09,7.96,6.93,248.03,265.22,2822.19,452,700,416,0,111972
throughput,4 streams,4,48,200,stop,true,false,263.66,395.74,509.31,7.68,7.48,245.88,262.97,2639.54,464,649,310,0,113684
throughput,4 streams,4,49,200,stop,true,false,259.11,433.93,617.65,7.68,7.39,249.28,266.29,2659.64,451,663,351,0,111737
throughput,4 streams,4,50,200,stop,true,false,248.12,460.66,584.94,7.16,7.54,339.05,355.41,2512.87,462,852,470,0,110012
throughput,4 streams,4,51,200,stop,true,false,256.13,382.85,483.9,7.64,6.96,224.88,241.65,2868.16,449,645,324,0,109466
throughput,4 streams,4,52,200,stop,true,false,366.25,519.52,647.71,7.72,7.31,266.22,292.88,2242.5,431,597,289,0,107775
throughput,4 streams,4,53,200,stop,true,false,282.4,478.32,682.96,7.91,7.55,284.26,301.87,2659.54,430,756,518,0,107066
throughput,4 streams,4,54,200,stop,true,false,397.27,586.42,712.35,32.05,8.23,310.83,359.29,2451.48,434,762,418,0,105974
throughput,4 streams,4,55,200,stop,true,false,366.7,472.07,547.9,12.15,8.82,184.4,209.68,2722.29,446,502,263,0,104241
throughput,4 streams,4,56,200,stop,true,false,258.68,454.79,564.78,7.84,6.52,301.54,318.03,2457.4,432,741,455,0,103212
throughput,4 streams,4,57,200,stop,true,false,379.54,550.49,712.2,7.58,8.17,313.15,332.29,2532.31,466,793,415,0,108324
throughput,4 streams,4,58,200,stop,true,false,368.61,613.28,672.63,8.38,8.24,306.34,328.61,2585.4,448,792,471,0,106602
throughput,4 streams,4,59,200,stop,true,false,258.07,433.94,538.08,8,7.22,268.47,286.04,2421.15,426,650,371,0,105427
throughput,4 streams,4,60,200,stop,true,false,392.02,456.96,596.45,7.68,8.53,192.12,214.15,2488.05,458,478,172,0,103704
throughput,4 streams,4,61,200,stop,true,false,280.08,482,605.28,7.84,7.12,333.23,350.35,2706.83,462,902,527,0,103543
throughput,4 streams,4,62,200,stop,true,false,276.38,410.56,520.42,10.36,7.35,245.28,265.46,2654.1,444,651,340,0,101843
throughput,4 streams,4,63,200,stop,true,false,345.32,475.72,552.84,7.8,6.96,194.96,221.05,2369.74,419,462,261,0,100939
throughput,16 streams,16,0,200,stop,true,false,296.2,521.17,611.78,21.82,8.58,255.33,290.86,2659.28,464,679,383,0,133533
throughput,16 streams,16,1,200,stop,true,false,298.11,495.89,591.21,7.67,6.85,275.77,302.36,2839.28,451,783,479,0,145471
throughput,16 streams,16,2,200,stop,true,false,284.27,485.1,636.49,23.76,9.03,330.99,376.57,2707.06,462,896,456,0,131808
throughput,16 streams,16,3,200,stop,true,false,390.71,621.83,764.42,7.9,7.89,331.03,355.36,2591.93,449,858,561,0,135246
throughput,16 streams,16,4,200,stop,true,false,268.56,521.54,612.37,10.96,7.19,341.09,363.34,2571.19,431,877,615,0,136952
throughput,16 streams,16,5,200,stop,true,false,487.62,637.28,766.24,7.66,7.93,260.99,281.77,2337.21,430,610,365,0,128403
throughput,16 streams,16,6,200,stop,true,false,322.51,459.31,561.29,17.18,9.89,241.19,270.52,2612.1,434,630,305,0,143767
throughput,16 streams,16,7,200,stop,true,false,400.24,494.94,562.18,7.68,7.46,194,219.19,2670.06,446,518,283,0,140334
throughput,16 streams,16,8,200,stop,true,false,312.05,477.93,573.65,12.38,6.97,249.63,276.99,2531.78,432,632,354,0,130116
throughput,16 streams,16,9,200,stop,true,false,442.85,618.48,736.79,7.79,7.98,323.52,342.92,2766.43,466,895,533,0,121556
throughput,16 streams,16,10,200,stop,true,false,281.31,457.84,560.18,7.78,9.41,277.95,297.11,2482.49,448,690,382,0,123264
throughput,16 streams,16,11,200,stop,true,false,296.95,451.48,527.95,29.37,8.96,204.48,254.78,2562.63,426,524,324,0,124986
throughput,16 streams,16,12,200,stop,true,false,320.83,468.32,657.54,34.29,10.24,222.56,278.9,2574.58,458,573,287,0,126680
throughput,16 streams,16,13,200,stop,true,false,310.44,563.04,656.4,9.53,10.74,345.38,367.9,2837.44,462,980,662,0,147178
throughput,16 streams,16,14,200,stop,true,false,297.27,424.23,535.94,7.73,6.88,243.35,268.48,2625.84,444,639,358,0,142067
throughput,16 streams,16,15,200,stop,true,false,268.82,432.73,523.28,15.27,7.32,246.77,276.9,2350.36,419,580,345,0,138643
throughput,16 streams,16,16,200,stop,true,false,341.61,489.12,602,7.85,6.52,285.69,311.5,2222.7,425,635,362,0,123849
throughput,16 streams,16,17,200,stop,true,false,261.17,467.98,543.8,9.06,8.28,283.53,304.15,2327.77,433,660,412,0,126999
throughput,16 streams,16,18,200,stop,true,false,253.67,518.04,627.22,7.74,8.02,366.72,389.55,2694.16,433,988,643,0,125289
throughput,16 streams,16,19,200,stop,true,false,415.48,550.78,664.14,7.94,7.65,241.34,260.4,2233.39,429,539,306,0,120841
throughput,16 streams,16,20,200,stop,true,false,275.77,456.85,547.83,11.61,7.02,270.81,298.4,2499.89,421,677,401,0,122546
throughput,16 streams,16,21,200,stop,true,false,293.91,437.22,531.29,8.25,8.28,229.69,256.95,2411.94,422,554,299,0,121736
throughput,16 streams,16,22,200,stop,true,false,294.27,462.54,537.72,8.19,6.88,244.64,261.67,2571.1,421,629,395,0,123443
throughput,16 streams,16,23,200,stop,true,false,373.68,602.87,741.68,10.86,8.57,339.86,363.05,2515.76,452,855,569,0,125149
throughput,16 streams,16,24,200,stop,true,false,267.77,425.03,526.49,7.76,8.14,246.86,274.49,2588.49,464,639,345,0,118316
throughput,16 streams,16,25,200,stop,true,false,307.25,412.8,530.92,8.23,8.45,249.39,270.12,2947.18,451,735,337,0,120029
throughput,16 streams,16,26,200,stop,true,false,272.38,422.35,526.73,7.8,7.89,247.8,271.16,2614.99,462,648,352,0,116591
throughput,16 streams,16,27,200,stop,true,false,294.11,496.54,603.61,10.29,8.13,332.68,361.69,2657.22,449,884,566,0,114885
throughput,16 streams,16,28,200,stop,true,false,267.13,408.47,526.25,8.02,9.18,259.5,280.13,2527.95,431,656,306,0,113194
throughput,16 streams,16,29,200,stop,true,false,249.21,425.69,505.58,7.86,8.41,257.81,280.42,2633.69,430,679,429,0,111481
throughput,16 streams,16,30,200,stop,true,false,401.36,604.98,668.56,44.27,8.78,266.98,323.11,2228.64,434,595,247,0,109777
throughput,16 streams,16,31,200,stop,true,false,431.65,565.73,650.5,22.51,9.58,233.02,277.67,2244.44,446,523,291,0,108044
throughput,16 streams,16,32,200,stop,true,false,286.69,513.52,604.96,8.06,6.66,310.94,334.1,2421.68,432,753,489,0,112990
throughput,16 streams,16,33,200,stop,true,false,409.13,571.4,690.74,8.99,8.69,283.37,305.33,2837.24,466,804,448,0,111282
throughput,16 streams,16,34,200,stop,true,false,277.16,438.96,536,8.27,7.47,270.34,289.35,2567.12,448,694,361,0,110537
throughput,16 streams,16,35,200,stop,true,false,332.73,586.36,675.84,7.81,7.41,338.25,356.4,2415.4,426,817,546,0,107120
throughput,16 streams,16,36,200,stop,true,false,268.09,391.46,488.98,7.77,7.24,207.1,226.89,2554.31,458,529,259,0,108814
throughput,16 streams,16,37,200,stop,true,false,303.39,481.74,581.59,13.42,8.55,268.95,296.91,2624.98,462,706,396,0,105410
throughput,16 streams,16,38,200,stop,true,false,392.75,628.05,676.75,7.8,7.44,282.4,301.29,2255.63,444,637,316,0,104115
throughput,16 streams,16,39,200,stop,true,false,277.84,422.32,508.42,7.75,7.31,229.43,252.57,2445.22,419,561,327,0,100716
throughput,16 streams,16,40,200,stop,true,false,266.76,390.94,480.99,7.82,6.86,208.83,233.51,2346.4,425,490,264,0,102407
throughput,16 streams,16,41,200,stop,true,false,401.16,614.53,729.17,7.75,7.69,319.2,337.81,2384.09,433,761,525,0,99000
throughput,16 streams,16,42,200,stop,true,false,292.67,443.59,555.13,8,8.69,250.87,280.48,2730.54,433,685,332,0,97290
throughput,16 streams,16,43,200,stop,true,false,278.39,596.3,739.8,10.19,9.09,436.78,464.62,2387.92,429,1043,697,0,95585
throughput,16 streams,16,44,200,stop,true,false,278.16,459.78,536.83,7.83,7.67,260.79,285.17,2492.46,421,650,421,0,93883
throughput,16 streams,16,45,200,stop,true,false,270.58,393.22,487.15,7.71,7.52,213.05,232.46,2529.93,422,539,277,0,92940
throughput,16 streams,16,46,200,stop,true,false,261.69,389.44,493.13,7.78,8.04,211.46,237.67,2534.81,421,536,291,0,91909
throughput,16 streams,16,47,200,stop,true,false,267.23,537.08,635.05,8.07,8.89,260.85,281.43,2672.02,452,697,414,0,90197
throughput,16 streams,16,48,200,stop,true,false,271.03,415.83,518.9,7.79,7.68,247.09,264.92,2505.18,464,619,311,0,92353
throughput,16 streams,16,49,200,stop,true,false,288,409.08,522.89,7.9,7.85,261.08,288.87,2589.22,451,676,360,0,92926
throughput,16 streams,16,50,200,stop,true,false,322.03,516.3,634.9,8.03,8.51,347.38,366.16,2567.82,462,892,566,0,91652
throughput,16 streams,16,51,200,stop,true,false,271.13,408,513.98,7.79,7.99,240.63,258.48,2692.98,449,648,321,0,90692
throughput,16 streams,16,52,200,stop,true,false,365.75,520.89,633.2,7.25,7.22,257.11,278.61,2535.85,431,652,346,0,89001
throughput,16 streams,16,53,200,stop,true,false,257.69,412.96,501.11,7.96,7.56,241.68,259.22,2511.56,430,607,357,0,87288
throughput,16 streams,16,54,200,stop,true,false,567.44,653.74,760.04,7.68,8.56,261.78,289.71,2395.18,434,627,306,0,85122
throughput,16 streams,16,55,200,stop,true,false,389.03,510.35,579.92,7.97,8.52,196.82,221.1,2733.5,446,538,289,0,86826
throughput,16 streams,16,56,200,stop,true,false,363.89,456.57,575.87,8.02,8.05,245.52,266.21,2419.33,432,594,297,0,83430
throughput,16 streams,16,57,200,stop,true,false,561.4,721.93,831.59,7.76,9.2,263.29,378.57,2487.72,466,655,351,0,81722
throughput,16 streams,16,58,200,stop,true,false,404.05,595.59,757.75,7.85,8.31,319.31,346.74,2480.32,448,792,470,0,79102
throughput,16 streams,16,59,200,stop,true,false,295.38,445.76,508.96,13.31,8.47,215.76,241.06,2451.82,426,529,346,0,80824
throughput,16 streams,16,60,200,stop,true,false,458.93,611.4,720.95,8.24,9.1,254.71,292.51,2438.02,458,621,315,0,75669
throughput,16 streams,16,61,200,stop,true,false,254.32,471.86,730.57,7.95,9.23,330.52,354.54,2493.04,462,824,503,0,77392
throughput,16 streams,16,62,200,stop,true,false,276.27,437.34,542.99,7.76,8.29,262.23,290,2528.3,444,663,367,0,73969
throughput,16 streams,16,63,200,stop,true,false,388.49,573.83,682.57,7.82,8.92,265.1,294.05,2282.14,419,605,388,0,74773
throughput,32 streams,32,0,200,stop,true,false,625.57,792.93,929.89,277.77,11.11,300.79,593.61,2470.13,464,743,369,0,145431
throughput,32 streams,32,1,200,stop,true,false,400.97,552.79,663.67,139.54,9.06,252.17,413.37,2625.18,451,662,360,0,143724
throughput,32 streams,32,2,200,stop,true,false,321.47,505.55,643.19,8.11,7.93,353.23,373.75,2236.51,462,790,444,0,112929
throughput,32 streams,32,3,200,stop,true,false,406.1,595.09,703.86,8.14,8.42,326.91,351.21,2645.96,449,865,564,0,124929
throughput,32 streams,32,4,200,stop,true,false,544.68,630.7,716.04,135.76,9.36,301.76,452.83,2714.09,431,819,503,0,107799
throughput,32 streams,32,5,200,stop,true,false,476.6,650.4,762.59,15.42,9.64,269.12,314.23,2318.63,430,624,367,0,106086
throughput,32 streams,32,6,200,stop,true,false,517.59,645.97,756.8,199.47,13.18,229.37,450.79,2559.19,434,587,268,0,92454
throughput,32 streams,32,7,200,stop,true,false,350.24,493.44,573.72,8.1,7.83,213.35,234.49,2615.45,446,558,313,0,133468
throughput,32 streams,32,8,200,stop,true,false,251.53,528.76,625.38,7.93,7.06,303.69,323.99,1682.65,432,511,299,0,138617
throughput,32 streams,32,9,200,stop,true,false,650.13,846.67,971.34,306.39,11.3,320.56,643.07,2473.77,466,793,448,0,142016
throughput,32 streams,32,10,200,stop,true,false,556.44,786.32,957.48,223.1,11.2,335.64,578.4,2612.94,448,877,570,0,119797
throughput,32 streams,32,11,200,stop,true,false,292.24,457.11,532.18,8.4,8.24,232.8,254.88,2298.14,426,535,325,0,130064
throughput,32 streams,32,12,200,stop,true,false,420.6,562.7,663.05,143.55,10.6,236.46,398.38,2486.64,458,588,289,0,114654
throughput,32 streams,32,13,200,stop,true,false,301.78,494.24,623.28,16.89,9.04,338.6,371.61,2501.46,462,847,518,0,123219
throughput,32 streams,32,14,200,stop,true,false,393.42,569.02,654.98,131.65,8.41,249.44,399.96,2509.61,444,626,355,0,121519
throughput,32 streams,32,15,200,stop,true,false,346.69,501.1,587.52,8.16,8.51,275.87,295.3,2196.69,419,606,375,0,135201
throughput,32 streams,32,16,200,stop,true,false,328.69,574.76,668.12,21.28,9.85,335.03,368.02,2110.28,425,707,462,0,94158
throughput,32 streams,32,17,200,stop,true,false,365.5,520.3,608.62,52.72,10.62,236.19,303.04,2417.5,433,571,342,0,128348
throughput,32 streams,32,18,200,stop,true,false,252.94,397.63,542.84,7.76,7.57,285.15,303.12,2514.5,433,717,331,0,131758
throughput,32 streams,32,19,200,stop,true,false,511.76,878.12,936.02,18.69,7.76,266.46,481.98,2330.59,429,621,352,0,102669
throughput,32 streams,32,20,200,stop,true,false,286.45,456.41,545.06,8.48,7.6,254.29,274.38,2331.99,421,593,353,0,97557
throughput,32 streams,32,21,200,stop,true,false,302.88,415.12,504.39,11.08,7.83,242.18,263.24,2419.72,422,586,319,0,118090
throughput,32 streams,32,22,200,stop,true,false,569.28,721.89,831,262.2,9.56,251.41,535.13,2243.39,421,564,308,0,109490
throughput,32 streams,32,23,200,stop,true,false,473.74,652.67,748.67,9.12,9.23,266.63,289.04,2531.61,452,675,373,0,104374
throughput,32 streams,32,24,200,stop,true,false,347.11,495.01,744.57,13.27,9.76,284.73,311.66,2339.05,464,666,382,0,126635
throughput,32 streams,32,25,200,stop,true,false,260.1,422.67,528.62,7.95,7.38,263.65,281.7,2450.2,451,646,346,0,140309
throughput,32 streams,32,26,200,stop,true,false,392.45,628.73,719.87,132.16,8.26,329.33,473.33,2738.93,462,902,564,0,136892
throughput,32 streams,32,27,200,stop,true,false,426.99,555.08,670.12,147.67,11.26,237.71,403.45,2709.17,449,644,315,0,99259
throughput,32 streams,32,28,200,stop,true,false,338.53,474.69,601.33,69.06,9.48,255.74,340.05,2619.81,431,670,309,0,95866
throughput,32 streams,32,29,200,stop,true,false,546.79,725.7,833.16,230.55,9.58,278.63,526.46,2110.3,430,588,319,0,116377
throughput,32 streams,32,30,200,stop,true,false,516.45,657.57,933.37,9.05,10.22,242.32,458.36,2352.25,434,570,240,0,100965
throughput,32 streams,32,31,200,stop,true,false,396.81,522.64,637.41,9,8.76,216.84,240.39,2522.62,446,547,296,0,111196
throughput,32 streams,32,32,200,stop,true,false,310.47,430.9,643.82,7.78,6.63,237.09,254.2,2252.33,432,534,330,0,100325
throughput,32 streams,32,33,200,stop,true,false,250.52,459.96,535.98,7.68,8.49,261.26,285.05,2648.66,466,692,385,0,100464
throughput,32 streams,32,34,200,stop,true,false,264.47,433.15,542.43,7.79,7.86,272.77,292.79,2566.27,448,700,375,0,99355
throughput,32 streams,32,35,200,stop,true,false,242.9,403.64,477.5,7.8,7.84,233.01,250.67,2368.99,426,552,350,0,97661
throughput,32 streams,32,36,200,stop,true,false,256.28,440.04,489.96,10.55,8.49,231.15,252.33,2405.4,458,556,275,0,95938
throughput,32 streams,32,37,200,stop,true,false,329.28,633.02,737.38,60.98,9.46,435.19,510.22,2791.86,462,1215,862,0,94981
throughput,32 streams,32,38,200,stop,true,false,391.71,631.99,637.32,7.78,7.75,266.83,285.75,2451,444,654,354,0,92616
throughput,32 streams,32,39,200,stop,true,false,298.66,384.13,467.23,8.22,8.34,205.35,232.35,2522.58,419,518,307,0,94316
throughput,32 streams,32,40,200,stop,true,false,263.66,480.24,590.15,7.77,9.02,322.3,342.98,2302.22,425,742,447,0,91591
throughput,32 streams,32,41,200,stop,true,false,491.04,616.55,680.69,8.2,7.7,303.08,323.94,2474.63,433,750,466,0,89875
throughput,32 streams,32,42,200,stop,true,false,425.59,707.44,825.07,115.92,10.66,393.28,530.53,2621.53,433,1031,672,0,88165
throughput,32 streams,32,43,200,stop,true,false,425.72,634.33,709.65,122.62,10.65,282.85,418.64,2467.72,429,698,448,0,84758
throughput,32 streams,32,44,200,stop,true,false,276.06,397.89,500.63,8.9,10.49,210.48,239.84,2499.01,421,526,279,0,86463
throughput,32 streams,32,45,200,stop,true,false,257.3,391.49,464.21,8.18,9.55,205.26,225.75,2387.16,422,490,277,0,83051
throughput,32 streams,32,46,200,stop,true,false,289.45,422.87,495.11,7.85,8.5,246.25,264.35,2310.66,421,569,328,0,81345
throughput,32 streams,32,47,200,stop,true,false,301.44,449.05,531.54,31.04,10,236.32,292.09,2555.84,452,604,316,0,77920
throughput,32 streams,32,48,200,stop,true,false,355.92,503.28,620.65,106.24,11.54,256.52,385,2448.2,464,628,295,0,79632
throughput,32 streams,32,49,200,stop,true,false,260.11,456.84,557.6,8.28,9.44,285,316.12,2666.64,451,760,464,0,76908
throughput,32 streams,32,50,200,stop,true,false,256.63,523.51,620.62,7.69,10.78,352.85,378.98,2420.31,462,854,555,0,73477
throughput,32 streams,32,51,200,stop,true,false,262.18,390.43,497.48,7.73,8.44,240.8,262.84,2607.99,449,628,296,0,75202
throughput,32 streams,32,52,200,stop,true,false,468.36,591.44,686.67,7.96,8.04,272.66,294.15,2446.23,431,667,442,0,72507
throughput,32 streams,32,53,200,stop,true,false,266.47,464.18,552.38,8.1,7.67,286.09,307.16,2418.8,430,692,433,0,71850
throughput,32 streams,32,54,200,stop,true,false,380.27,511.24,646.69,8.4,10.07,242.11,264.6,2614.55,434,633,309,0,68413
throughput,32 streams,32,55,200,stop,true,false,514.61,528.24,601.3,14.43,8.88,196.2,223.61,2650.32,446,520,283,0,70117
throughput,32 streams,32,56,200,stop,true,false,282.41,414.45,502.47,8.28,7.84,249.5,273.69,2320.61,432,579,329,0,66721
throughput,32 streams,32,57,200,stop,true,false,368.2,572.56,700.33,14.63,10.69,314.95,353.36,2562.3,466,807,485,0,64946
throughput,32 streams,32,58,200,stop,true,false,367.08,562.92,666.61,8.12,9.54,291.12,319.78,2741.12,448,798,480,0,66654
throughput,32 streams,32,59,200,stop,true,false,293.25,437.25,517.02,10.33,8.2,256.49,277.99,2327.55,426,597,389,0,67281
throughput,32 streams,32,60,200,stop,true,false,383.52,516.79,625.76,7.73,10.35,217.77,241.08,2787.31,458,607,318,0,69503
throughput,32 streams,32,61,200,stop,true,false,268.92,448.16,539.68,7.73,9.18,272.46,291.68,2506.76,462,683,380,0,65571
throughput,32 streams,32,62,200,stop,true,false,297.61,427.99,522.29,9.4,7.64,255.34,274.31,2737.56,444,699,412,0,67803
throughput,32 streams,32,63,200,stop,true,false,380.43,479.17,582.57,7.72,8.94,181.51,201.98,2638.97,419,479,283,0,66112
modes,effort omitted (provider default),4,0,200,length,false,true,559.64,,1326.43,97.69,10.77,762.35,878.63,2014.83,476,1536,1536,0,148247
modes,effort omitted (provider default),4,1,200,stop,true,false,339.32,799.8,942.11,24.43,8.21,593.11,636.59,2577.93,463,1529,1065,0,143109
modes,effort omitted (provider default),4,2,200,stop,true,false,425.59,879.5,1032.43,23.86,9.42,604.71,641.94,2516.89,474,1522,1063,0,144816
modes,effort omitted (provider default),4,3,200,length,false,true,420.88,,1095.1,38.55,8.54,673.97,724.33,2279.05,461,1536,1536,0,146541
modes,effort omitted (provider default),4,4,200,length,false,true,273.35,,971.26,7.79,7.73,700.22,717.59,2193.6,443,1536,1536,0,140862
modes,effort omitted (provider default),4,5,200,length,false,true,371.71,,1132.68,7.76,10.63,755.13,780.1,2034.1,442,1536,1536,0,138858
modes,effort omitted (provider default),4,6,200,length,false,true,252.65,,992.12,7.83,10.73,737.27,757.83,2083.36,446,1536,1536,0,142154
modes,effort omitted (provider default),4,7,200,stop,true,false,379.89,606.1,749.92,7.68,11.12,353.03,375.81,2526.71,458,892,501,0,140122
modes,effort omitted (provider default),4,8,200,length,false,true,268.15,876.8,929.42,7.83,6.8,663.25,679.86,2315.86,444,1536,1338,0,138525
modes,effort omitted (provider default),4,9,200,length,false,true,676.18,,1339.07,7.8,10.14,640.62,662.17,2397.67,478,1536,1536,0,136274
modes,effort omitted (provider default),4,10,200,length,false,true,256.42,931.54,954.14,7.92,7.45,670.73,705.76,2290.03,460,1536,1458,0,134552
modes,effort omitted (provider default),4,11,200,length,false,true,259.73,,942.3,7.63,7.19,673.11,698.1,2281.94,438,1536,1536,0,132858
modes,effort none,4,0,200,stop,true,false,259.2,259.2,369.35,7.91,6.74,98.44,115.45,2742.66,440,270,0,0,134977
modes,effort none,4,1,200,stop,true,false,266.75,266.75,420.37,10,7.06,143.48,171.56,2690.3,427,386,0,0,133270
modes,effort none,4,2,200,stop,true,false,366.7,366.7,510.85,7.58,8.14,137.71,160.47,2810.34,438,387,0,0,131545
modes,effort none,4,3,200,stop,true,false,419.93,419.93,631.7,8.1,8.55,149.89,170.76,2815.36,425,422,0,0,129839
modes,effort none,4,4,200,stop,true,false,252.05,252.05,370.35,8.35,6.78,117.34,134.65,2752.61,407,323,0,0,130945
modes,effort none,4,5,200,stop,true,false,1510.72,1510.72,1626.07,1150.94,7.78,112.32,1274.28,2305.98,406,259,0,0,130091
modes,effort none,4,6,200,stop,true,false,255.69,255.69,365.43,9.49,6.81,115.4,133.71,2980.84,410,344,0,0,128387
modes,effort none,4,7,200,stop,true,false,1299.4,1299.4,1437.92,956.66,8.22,135.4,1104.15,2599.75,422,352,0,0,127615
modes,effort none,4,8,200,stop,true,false,255.05,255.05,358.49,7.93,6.32,101.47,117.96,2453.97,408,249,0,0,126873
modes,effort none,4,9,200,stop,true,false,1063.84,1063.84,1306.9,724.78,10.05,147.43,978.06,2936.9,442,433,0,0,125165
modes,effort none,4,10,200,stop,true,false,263.82,263.82,436.19,7.98,6.51,108.55,125.2,2579.56,424,280,0,0,124478
modes,effort none,4,11,200,stop,true,false,243.02,243.02,329.72,7.91,6.23,82.63,99.33,2371.89,402,196,0,0,128802
modes,effort low,4,0,200,stop,true,false,258.21,413.4,518.94,8.16,7.86,257.62,276.92,2701.6,464,696,370,0,131005
modes,effort low,4,1,200,stop,true,false,280.29,424.08,517.92,7.77,6.96,239.14,255.99,2672.03,451,639,345,0,127592
modes,effort low,4,2,200,stop,true,false,428.69,654.84,862.18,7.63,10.58,354.82,480.35,2291.31,462,813,487,0,125867
modes,effort low,4,3,200,stop,true,false,387.1,545.96,736.1,8.03,9.58,321.69,352.42,2374.99,449,764,382,0,129299
modes,effort low,4,4,200,stop,true,false,375.39,571.67,669.3,109.82,7.15,292.26,411.46,2111.13,431,617,348,0,123633
modes,effort low,4,5,200,stop,true,false,411.23,568.14,658.28,7.65,8,270.6,289.66,2280.14,430,617,379,0,125324
modes,effort low,4,6,200,stop,true,false,260.02,401.25,498.39,7.74,7.54,235.47,252.73,2607.52,434,614,305,0,122872
modes,effort low,4,7,200,stop,true,false,363.95,528.48,554.16,7.84,7.35,208.47,227.52,2738.94,446,571,314,0,121139
modes,effort low,4,8,200,stop,true,false,250.58,457.97,536.56,10.38,6.55,283.69,302.25,1991.59,432,565,353,0,126412
modes,effort low,4,9,200,stop,true,false,397.35,584.72,698.62,8.03,8.21,336.89,356.32,2840.67,466,957,584,0,124704
modes,effort low,4,10,200,stop,true,false,261.48,401.89,516.56,7.91,6.83,252.74,270.11,2457.03,448,621,322,0,122982
modes,effort low,4,11,200,stop,true,false,266.01,441.46,512.78,7.71,7.68,242.92,260.11,2412.31,426,586,381,0,122004
modes,effort medium,4,0,200,stop,true,false,295.56,624.61,740.39,38.01,7.57,447.33,494.94,2841.3,438,1271,902,0,119154
modes,effort medium,4,1,200,stop,true,false,442.93,596.29,746.12,104.17,7.3,290.7,414.95,2473.37,425,719,356,0,117447
modes,effort medium,4,2,200,stop,true,false,399.87,626.67,937.6,10.36,7.2,396.63,417.9,2738.07,436,1086,671,0,120867
modes,effort medium,4,3,200,stop,true,false,373.05,571.83,747.71,7.69,6.52,325.8,343.84,2633.55,423,858,550,0,122592
modes,effort medium,4,4,200,stop,true,false,259.42,690.64,763.15,7.72,8.06,499.24,518.97,2642.03,405,1319,933,0,116951
modes,effort medium,4,5,200,stop,true,false,402.6,574.95,714,7.73,6.27,290.41,307.33,2644.53,404,768,480,0,113534
modes,effort medium,4,6,200,stop,true,false,278.12,591.58,705.72,7.71,6.79,429.59,446.42,2653.67,408,1140,797,0,115247
modes,effort medium,4,7,200,stop,true,false,385.29,648.45,670.66,7.11,6.98,232.91,250.38,2880.88,420,671,392,0,116801
modes,effort medium,4,8,200,stop,true,false,280.32,553.16,638.06,8.29,7.05,347.05,372.61,2463.63,406,855,584,0,116415
modes,effort medium,4,9,200,stop,true,false,385.28,590.43,703.87,7.78,6.76,316.38,334.26,2822.53,440,893,536,0,114707
modes,effort medium,4,10,200,stop,true,false,248.25,404.88,537.12,7.83,6.47,287.06,303.71,2511.64,422,721,353,0,112985
modes,effort medium,4,11,200,stop,true,false,273.61,531.73,628.29,8.24,7.33,357.13,375.78,2416.48,400,863,579,0,111291
modes,effort high,4,0,200,stop,true,false,236.77,602.31,626.84,8.12,7.24,387.78,405.83,2692.25,476,1044,668,0,111374
modes,effort high,4,1,200,stop,true,false,263.91,517.38,649.73,7.73,8.09,384.31,404.05,2654.13,463,1020,609,0,107942
modes,effort high,4,2,200,length,false,true,368.25,,1033.72,7.84,7.15,683.64,701.83,2246.79,474,1536,1536,0,109649
modes,effort high,4,3,200,length,false,true,380.72,793.5,907.32,8.28,7.62,540.52,559.58,2841.72,461,1536,1096,0,106236
modes,effort high,4,4,200,stop,true,false,264.53,670.89,769.49,7.68,8.03,505.17,522.93,2420.97,443,1223,851,0,109962
modes,effort high,4,5,200,length,false,true,334.82,,1111,7.91,7.18,734,752.32,2092.64,442,1536,1536,0,108249
modes,effort high,4,6,200,stop,true,false,258.79,834.98,866.84,7.45,6.8,569.88,586.32,2456.64,446,1400,946,0,105969
modes,effort high,4,7,200,stop,true,false,347.99,565.24,733.9,7.8,7.51,381.44,400.17,2338.52,458,892,499,0,104236
modes,effort high,4,8,200,stop,true,false,248.79,653.35,744.16,7.69,7.53,485.81,510.93,2206.62,444,1072,812,0,102569
modes,effort high,4,9,200,length,false,true,353.94,,996.54,7.83,8.62,640.9,661.38,2396.62,478,1536,1536,0,100837
modes,effort high,4,10,200,stop,true,false,254.27,589.4,712.81,7.79,7.51,458.68,476.16,2618.4,460,1201,790,0,99115
modes,effort high,4,11,200,stop,true,false,278.07,785.07,814.41,7.66,8.17,537.24,556.91,2462.59,438,1323,1030,0,97421
roles,"Query expansion (none, 512)",4,0,200,stop,true,false,259.12,259.12,299.88,7.74,3.66,39.68,56.63,2343.52,199,93,0,0,139173
roles,"Query expansion (none, 512)",4,1,200,stop,true,false,301.09,301.09,352.64,7.8,3.72,48.43,61.91,2188.56,196,106,0,0,138031
roles,"Query expansion (none, 512)",4,2,200,stop,true,false,286.09,286.09,321.3,7.81,3.6,39.88,57.72,1981.19,190,79,0,0,138602
roles,"Query expansion (none, 512)",4,3,200,stop,true,false,400.02,400.02,569.94,8.22,3.36,43.32,58.47,2608.52,197,113,0,0,137459
roles,"Query expansion (none, 512)",4,4,200,stop,true,false,343.14,343.14,348.16,7.86,3.34,34.12,99.4,2930.44,193,100,0,0,138003
roles,"Query expansion (none, 512)",4,5,200,stop,true,false,373.22,373.22,419.08,7.88,3.17,31.09,45.87,2283.58,187,71,0,0,137433
roles,"Query expansion (none, 512)",4,6,200,stop,true,false,307.46,307.46,339.8,9.34,3.12,36.03,51.71,2165.13,186,78,0,0,136863
roles,"Query expansion (none, 512)",4,7,200,stop,true,false,307.11,307.11,312.81,27.93,3.55,25.04,76.65,1916.64,187,48,0,0,137188
roles,"Query expansion (none, 512)",4,8,200,stop,true,false,232.74,232.74,258.58,7.72,3.09,25.22,38.02,1982.52,187,50,0,0,136621
roles,"Query expansion (none, 512)",4,9,200,stop,true,false,377.74,377.74,395.38,7.91,3.31,37.78,52.11,2487.86,194,94,0,0,136051
roles,"Query expansion (none, 512)",4,10,200,stop,true,false,496.68,496.68,559.22,156.04,3.44,24.9,195.84,2570.57,188,64,0,0,135815
roles,"Query expansion (none, 512)",4,11,200,stop,true,false,390.32,390.32,441.44,7.76,3.61,26.92,49.99,2451.46,185,66,0,0,135580
roles,"Research planning (low, 2048)",4,0,200,stop,true,false,365,439.24,572.41,22.12,5.56,202.8,234.11,2317.52,330,470,159,0,139348
roles,"Research planning (low, 2048)",4,1,200,stop,true,false,364.9,546.3,689.03,14.85,6.14,316.57,341.53,2043.79,327,647,353,0,137224
roles,"Research planning (low, 2048)",4,2,200,stop,true,false,452.54,574.09,711.54,167.41,5.36,258.22,433.09,1951.84,321,504,219,0,135100
roles,"Research planning (low, 2048)",4,3,200,stop,true,false,276.33,416.55,541.01,7.75,5.9,261.93,288.67,2141.8,328,561,269,0,132974
roles,"Research planning (low, 2048)",4,4,200,stop,true,false,256.53,384.29,509.62,7.83,5.03,248.88,263.77,2097.38,324,522,221,0,133415
roles,"Research planning (low, 2048)",4,5,200,stop,true,false,353.72,492.65,602.1,7.77,4.97,245.96,262.37,2142.63,318,527,284,0,133740
roles,"Research planning (low, 2048)",4,6,200,stop,true,false,247.83,404.66,541.97,7.24,5.41,292.53,307.12,1849.4,317,541,277,0,131617
roles,"Research planning (low, 2048)",4,7,200,stop,true,false,245.15,317.43,526.2,7.73,5.25,175.61,190.78,2015.82,318,354,116,0,129494
roles,"Research planning (low, 2048)",4,8,200,stop,true,false,260.65,386.23,500.96,8.14,5.4,238.52,254.49,1794.38,318,428,197,0,131380
roles,"Research planning (low, 2048)",4,9,200,stop,true,false,421.94,519.73,705.52,190.22,5.66,276.61,474.5,1764.19,325,488,190,0,130521
roles,"Research planning (low, 2048)",4,10,200,stop,true,false,395.15,502.55,657.26,8.22,4.94,254.19,270.59,2069.34,319,526,289,0,128397
roles,"Research planning (low, 2048)",4,11,200,stop,true,false,363.48,521.34,620.19,116.42,5.81,255.65,380.02,1646.78,316,421,199,0,126278
roles,"Evidence extraction (none, 1536)",4,0,200,stop,true,false,308.34,308.34,411.13,59.8,7.72,99.19,171.01,2762.51,440,274,0,0,131460
roles,"Evidence extraction (none, 1536)",4,1,200,stop,true,false,279.99,279.99,666.23,8.2,7.75,147.57,166.38,2568.26,427,379,0,0,129753
roles,"Evidence extraction (none, 1536)",4,2,200,stop,true,false,368.87,368.87,479.22,7.69,7.27,105.25,124.2,2745.89,438,289,0,0,133173
roles,"Evidence extraction (none, 1536)",4,3,200,stop,true,false,359.89,359.89,522.08,8.08,6.57,158.04,176.41,2986.57,425,472,0,0,134898
roles,"Evidence extraction (none, 1536)",4,4,200,stop,true,false,258.88,258.88,380.26,7.93,7.03,120.3,137.52,2618.36,407,315,0,0,131769
roles,"Evidence extraction (none, 1536)",4,5,200,stop,true,false,355.22,355.22,470.32,7.95,6.29,114.49,132.2,2533.04,406,290,0,0,130056
roles,"Evidence extraction (none, 1536)",4,6,200,stop,true,false,239.41,239.41,360.12,8.05,6.36,118.12,136.21,2954.67,410,349,0,0,128352
roles,"Evidence extraction (none, 1536)",4,7,200,stop,true,false,366.86,366.86,487.13,7.96,6.53,117.93,136.67,2959.27,422,349,0,0,127588
roles,"Evidence extraction (none, 1536)",4,8,200,stop,true,false,276.09,276.09,380.09,8.11,7.21,104.64,126.27,1959.15,408,205,0,0,126841
roles,"Evidence extraction (none, 1536)",4,9,200,stop,true,false,374.92,374.92,507.63,7.95,6.82,117.03,135.51,3144.59,442,368,0,0,126150
roles,"Evidence extraction (none, 1536)",4,10,200,stop,true,false,238.55,238.55,345.58,7.97,6.93,99.96,117.78,2681.11,424,268,0,0,124428
roles,"Evidence extraction (none, 1536)",4,11,200,stop,true,false,271.99,271.99,341.51,7.93,6.86,84.57,111.89,2187.45,402,185,0,0,124775
roles,"Evidence extraction (low, 1536)",4,0,200,stop,true,false,377.75,517.4,624.96,7.78,7.57,238.03,261.17,2545.87,464,606,308,0,131077
roles,"Evidence extraction (low, 1536)",4,1,200,stop,true,false,341.33,554.44,670.84,9.87,7.68,327.61,346.99,2399.18,451,786,479,0,129370
roles,"Evidence extraction (low, 1536)",4,2,200,stop,true,false,448.47,618.92,724.12,7.74,7.61,273.55,293.03,2628.43,462,719,400,0,127645
roles,"Evidence extraction (low, 1536)",4,3,200,stop,true,false,384.24,530.62,704.29,7.82,6.88,278.51,297.15,2714.46,449,756,385,0,125939
roles,"Evidence extraction (low, 1536)",4,4,200,stop,true,false,319.05,553.38,652.62,8.79,7.89,328.88,352.55,2420.35,431,796,496,0,126406
roles,"Evidence extraction (low, 1536)",4,5,200,stop,true,false,345.84,503.43,599.52,7.82,6.65,244.84,262.47,2573.16,430,630,379,0,124693
roles,"Evidence extraction (low, 1536)",4,6,200,stop,true,false,309.65,459.72,560.15,10.1,7.18,242.62,269.08,2584.28,434,627,307,0,122989
roles,"Evidence extraction (low, 1536)",4,7,200,stop,true,false,365.51,504.2,563.88,7.77,7.41,195.99,215.16,2836.92,446,556,313,0,121256
roles,"Evidence extraction (low, 1536)",4,8,200,stop,true,false,320.96,538.95,649.51,8.35,7.15,326.13,343.64,2318.1,432,756,469,0,120333
roles,"Evidence extraction (low, 1536)",4,9,200,stop,true,false,369.14,567.05,662.25,11.73,7.12,287.55,309.9,2889.91,466,831,508,0,118625
roles,"Evidence extraction (low, 1536)",4,10,200,stop,true,false,265.22,518.61,604.25,30.13,8.09,300.92,341.5,2306.28,448,694,378,0,122025
roles,"Evidence extraction (low, 1536)",4,11,200,stop,true,false,299.53,446.05,509.62,7.66,7.42,207.55,224.35,2495.74,426,518,344,0,116931
roles,"Branch analysis (low, 2048)",4,0,200,stop,true,false,265.59,426.45,499.67,7.73,6.07,241.57,257.37,2189.83,364,529,361,0,121930
roles,"Branch analysis (low, 2048)",4,1,200,stop,true,false,290.27,605.07,747.93,9.35,7.26,452.62,484.25,2160.78,388,978,661,0,117490
roles,"Branch analysis (low, 2048)",4,2,200,stop,true,false,261.96,530.5,625.16,7.75,6.08,367.62,383.7,1942.2,327,714,528,0,119710
roles,"Branch analysis (low, 2048)",4,3,200,stop,true,false,269.82,513.76,682.51,8.11,6.28,321.92,338.16,2168.27,353,698,531,0,115263
roles,"Branch analysis (low, 2048)",4,4,200,stop,true,false,266.09,575.65,645.89,17.51,6.29,369.03,416.79,1479.57,356,546,424,0,116734
roles,"Branch analysis (low, 2048)",4,5,200,stop,true,false,408.01,582.63,690.97,7.62,5.73,281.98,298.89,2120.72,347,598,454,0,115356
roles,"Branch analysis (low, 2048)",4,6,200,stop,true,false,272.89,523.3,613.41,7.62,5.7,344.56,364.48,1982.26,324,683,501,0,113133
roles,"Branch analysis (low, 2048)",4,7,200,stop,true,false,266.59,469.32,531.1,8.03,6.08,269.94,286.93,2096.76,347,566,401,0,110900
roles,"Branch analysis (low, 2048)",4,8,200,stop,true,false,387.97,554.21,634.06,7.96,4.99,276.16,293.03,2092.99,319,578,398,0,112612
roles,"Branch analysis (low, 2048)",4,9,200,stop,true,false,348.83,433.27,497.74,7.7,6.47,228.87,245.2,2014.2,375,461,324,0,111606
roles,"Branch analysis (low, 2048)",4,10,200,stop,true,false,259.54,430.83,537.01,7.42,6.05,268.19,288.26,2065.69,338,554,352,0,109383
roles,"Branch analysis (low, 2048)",4,11,200,stop,true,false,242.48,370.15,455.3,7.66,6.95,207.34,227.98,1909.88,352,396,227,0,112155
roles,"Gap analysis (low, 2048)",4,0,200,stop,true,false,574.48,859.99,982.85,7.76,6.33,416.95,441.68,2000.24,320,834,585,0,109086
roles,"Gap analysis (low, 2048)",4,1,200,stop,true,false,365.68,593.56,670.2,7.61,6,300.38,317.31,2054.09,322,617,426,0,115504
roles,"Gap analysis (low, 2048)",4,2,200,stop,true,false,266.29,543.25,658.35,7.57,5.87,388.93,408.33,2044.07,313,795,510,0,113366
roles,"Gap analysis (low, 2048)",4,3,200,stop,true,false,328.78,509.09,631.28,7.85,6.39,306.75,333.53,2001.64,321,614,317,0,111226
roles,"Gap analysis (low, 2048)",4,4,200,stop,true,false,369.82,472.09,544.78,7.71,5.01,192.48,210.57,2363.89,318,455,238,0,110386
roles,"Gap analysis (low, 2048)",4,5,200,stop,true,false,346.25,681.24,734.61,96.71,5.18,394.59,499.89,1946.33,309,768,645,0,108247
roles,"Gap analysis (low, 2048)",4,6,200,stop,true,false,400.52,559.22,681.39,29.75,5.21,284.2,331.55,2047.83,307,582,322,0,106110
roles,"Gap analysis (low, 2048)",4,7,200,stop,true,false,265.42,424.31,560.54,8.23,5.73,296.01,311.9,1834.41,313,543,271,0,104957
roles,"Gap analysis (low, 2048)",4,8,200,stop,true,false,377.94,778.75,798.7,10.92,5.13,238.8,460.33,2106.4,310,503,282,0,104187
roles,"Gap analysis (low, 2048)",4,9,200,stop,true,false,560.95,607.35,692.75,7.23,5,190.87,211.68,2399.56,318,458,246,0,109359
roles,"Gap analysis (low, 2048)",4,10,200,stop,true,false,511.27,728.65,842.5,7.7,5.27,331.59,436.27,2104.99,313,698,447,0,108503
roles,"Gap analysis (low, 2048)",4,11,200,stop,true,false,371.38,526.32,645.41,8.23,5.81,267.71,286.57,2043.27,307,547,288,0,106369
roles,"Gap analysis (medium, 2048)",4,0,200,stop,true,false,305.47,839.9,972.8,9.16,5.19,696.14,723.39,1899.04,294,1322,1043,0,107160
roles,"Gap analysis (medium, 2048)",4,1,200,stop,true,false,382.63,732.21,918.89,7.61,5.73,544.75,561.7,1648.45,296,898,574,0,102881
roles,"Gap analysis (medium, 2048)",4,2,200,stop,true,false,380.78,584.02,773.13,9.63,5.37,434.62,459.75,1801.57,287,783,433,0,105022
roles,"Gap analysis (medium, 2048)",4,3,200,stop,true,false,259.87,645.62,791.24,7.64,5.28,514.53,542.74,2139.83,295,1101,739,0,109300
roles,"Gap analysis (medium, 2048)",4,4,200,stop,true,false,400.99,600.67,712.31,65.92,5.06,305.56,381.33,2267.99,292,693,405,0,108503
roles,"Gap analysis (medium, 2048)",4,5,200,stop,true,false,241.38,516.8,616.24,7.69,4.71,372.48,387.28,1983.98,283,739,510,0,106364
roles,"Gap analysis (medium, 2048)",4,6,200,stop,true,false,387.8,595.92,796.6,7.64,5.01,377.56,400.92,2116.2,281,799,438,0,104751
roles,"Gap analysis (medium, 2048)",4,7,200,stop,true,false,328.78,556.59,707.41,7.68,4.88,379.25,393.77,1909.01,287,724,405,0,102612
roles,"Gap analysis (medium, 2048)",4,8,200,stop,true,false,392.65,689.74,788.58,7.76,4.76,425.52,450.22,2011.67,284,856,656,0,102747
roles,"Gap analysis (medium, 2048)",4,9,200,stop,true,false,367.08,626.2,726.69,7.69,5.2,354.27,372.88,2170.65,292,769,491,0,100609
roles,"Gap analysis (medium, 2048)",4,10,200,stop,true,false,351.37,660.52,820.5,7.13,5.44,466.37,482.76,2002.7,287,934,599,0,100655
roles,"Gap analysis (medium, 2048)",4,11,200,stop,true,false,456.25,548.43,727.1,8.02,5.72,336.94,353.96,2092.35,281,705,356,0,98521
roles,"Contradiction resolution (medium, 4096)",4,0,200,stop,true,false,283.53,504.24,570.82,37.57,9.22,275.02,335.22,2559.81,370,704,553,0,94868
roles,"Contradiction resolution (medium, 4096)",4,1,200,stop,true,false,352.87,610.34,673.71,10.78,5.76,307.17,327.29,2210.48,343,679,553,0,103383
roles,"Contradiction resolution (medium, 4096)",4,2,200,stop,true,false,308.7,604.48,673.37,40,7.08,368.74,417.94,2248.2,319,829,668,0,90600
roles,"Contradiction resolution (medium, 4096)",4,3,200,stop,true,false,352.97,494.27,542.38,15,5.96,187.26,210.86,2557.89,334,479,342,0,99125
roles,"Contradiction resolution (medium, 4096)",4,4,200,stop,true,false,249.17,440.16,493.8,7.71,6.45,238.19,260.92,2296.45,323,547,407,0,99346
roles,"Contradiction resolution (medium, 4096)",4,5,200,stop,true,false,378.3,609.97,698.3,7.66,6.07,307.55,327.57,2412.6,342,742,576,0,95096
roles,"Contradiction resolution (medium, 4096)",4,6,200,stop,true,false,265.97,479.5,545.1,7.68,7.35,275.52,300.18,2537.06,370,699,538,0,90839
roles,"Contradiction resolution (medium, 4096)",4,7,200,stop,true,false,619.16,956.8,991.53,8.08,5.4,217.94,370.69,2266.68,343,494,334,0,89949
roles,"Contradiction resolution (medium, 4096)",4,8,200,stop,true,false,247.93,535.61,541.07,18.45,6.43,196.83,225.67,2453.88,319,483,365,0,85681
roles,"Contradiction resolution (medium, 4096)",4,9,200,stop,true,false,423.1,758.23,794.2,7.62,4.81,378.73,395.54,1177.63,334,446,331,0,87777
roles,"Contradiction resolution (medium, 4096)",4,10,200,stop,true,false,240.36,421.6,516.52,7.73,5.4,200.31,222.52,2441.27,323,489,362,0,83542
roles,"Contradiction resolution (medium, 4096)",4,11,200,stop,true,false,382.2,605.81,674.26,7.84,6.17,304.16,321.9,2331,342,709,542,0,89599
roles,"Exceptional hard reasoning (high, 8192)",4,0,200,stop,true,false,384.37,968.1,1003.09,8.93,5.46,631.48,649.66,2141,305,1352,1240,0,92961
roles,"Exceptional hard reasoning (high, 8192)",4,1,200,stop,true,false,357.13,511.2,557.06,9.44,5.24,192.47,215.65,2826.39,305,544,408,0,76383
roles,"Exceptional hard reasoning (high, 8192)",4,2,200,stop,true,false,429.26,3547.39,3583.86,142.79,5.5,3155.83,3306.67,1757.7,299,5547,5417,0,68092
roles,"Exceptional hard reasoning (high, 8192)",4,3,200,stop,true,false,357.91,478.1,499.1,7.99,4.69,143.9,159.98,2612.98,291,376,305,0,84676
roles,"Exceptional hard reasoning (high, 8192)",4,4,200,stop,true,false,236.38,1460.62,1497.76,7.74,4.93,1259.27,1275.16,2155.22,314,2714,2579,0,74858
roles,"Exceptional hard reasoning (high, 8192)",4,5,200,stop,true,false,362.53,487.3,507.8,7.59,4.98,160.19,176.87,2509.54,290,402,322,0,66577
roles,"Exceptional hard reasoning (high, 8192)",4,6,200,stop,true,false,355.27,969.44,1004.01,7.71,5.1,644.1,660.47,2178.22,305,1403,1282,0,72509
roles,"Exceptional hard reasoning (high, 8192)",4,7,200,stop,true,false,364.17,560.19,615.17,8.06,5.48,228.03,244.95,2697.07,305,615,495,0,64216
roles,"Exceptional hard reasoning (high, 8192)",4,8,200,stop,true,false,339.99,2387.71,2460.02,12.7,5.74,2120.82,2141.5,1842.68,299,3908,3780,0,68298
roles,"Exceptional hard reasoning (high, 8192)",4,9,200,stop,true,false,380.52,556.65,612.68,8.38,5.06,217.14,234.13,2256.65,291,490,419,0,71868
roles,"Exceptional hard reasoning (high, 8192)",4,10,200,stop,true,false,252.97,1429.88,1465.88,7.7,6.72,1217.76,1234.66,2212.27,314,2694,2564,0,63572
roles,"Exceptional hard reasoning (high, 8192)",4,11,200,stop,true,false,355.08,522.98,538.58,7.99,5.04,177.54,197.06,2145.94,290,381,304,0,62795
overload,"32 streams, no admission control",32,0,200,stop,true,false,895.44,1065.72,1190.19,517.18,8.23,297.31,830.16,2640.32,464,785,405,0,132385
overload,"32 streams, no admission control",32,1,200,stop,true,false,359.04,393.36,478.54,7.72,6.85,225.46,242.38,2843.11,451,641,341,0,146046
overload,"32 streams, no admission control",32,2,200,stop,true,false,661.4,880.87,1000.77,331.44,10.77,333.79,678.94,2255.91,462,753,446,0,94775
overload,"32 streams, no admission control",32,3,200,stop,true,false,411.18,585.43,721.44,7.68,6.87,297.03,316.77,2646.18,449,786,427,0,111832
overload,"32 streams, no admission control",32,4,200,stop,true,false,614.16,837.65,873.66,312.08,7.8,254.62,578.24,2364.35,431,602,378,0,127251
overload,"32 streams, no admission control",32,5,200,stop,true,false,583.68,717.55,834.87,8.09,9.18,234.21,268.18,2613,430,612,372,0,140925
overload,"32 streams, no admission control",32,6,200,stop,true,false,314.46,451.31,559.2,7.93,11.88,237.93,266.72,2614.2,434,622,302,0,139221
overload,"32 streams, no admission control",32,7,200,stop,true,false,558.57,692.99,760.79,16.33,10.21,198.88,232.11,2700.11,446,537,295,0,130652
overload,"32 streams, no admission control",32,8,200,stop,true,false,649.97,837.72,944.26,326.16,9.24,257.62,596.79,2088.32,432,538,340,0,110140
overload,"32 streams, no admission control",32,9,200,stop,true,false,328.2,513.34,694.88,23.4,11.24,268.74,305.54,2809.42,466,755,438,0,144338
overload,"32 streams, no admission control",32,10,200,stop,true,false,282.28,489.15,610.48,26.72,8.68,320.69,361.22,2401.09,448,770,436,0,118706
overload,"32 streams, no admission control",32,11,200,stop,true,false,637.9,978.03,1035.47,314.85,7.78,403.84,734,2280.63,426,921,718,0,134098
overload,"32 streams, no admission control",32,12,200,stop,true,false,287.42,430.35,498.79,15.08,7.82,207.46,232.38,2419.78,458,502,288,0,115250
overload,"32 streams, no admission control",32,13,200,stop,true,false,267.03,438.39,541.22,7.99,7.54,265.86,291.28,2595.4,462,690,387,0,128942
overload,"32 streams, no admission control",32,14,200,stop,true,false,637.71,899.44,1016.14,322,8.28,376.5,711.49,2350.62,444,885,555,0,142638
overload,"32 streams, no admission control",32,15,200,stop,true,false,316.51,484.02,582.76,30.13,7.53,268.78,311.14,2273.21,419,611,355,0,103331
overload,"32 streams, no admission control",32,16,200,stop,true,false,623.11,789.03,881.81,308.54,7.04,255.7,579.62,2201.81,425,563,314,0,125543
overload,"32 streams, no admission control",32,17,200,stop,true,false,273.72,450.47,540.55,14.45,7.51,256.83,289.53,2425.74,433,623,377,0,135792
overload,"32 streams, no admission control",32,18,200,stop,true,false,338.95,483.47,592.39,8,10.83,250.24,271.74,2649.43,433,663,321,0,93065
overload,"32 streams, no admission control",32,19,200,stop,true,false,499.21,673.92,803.6,8.15,8.41,285.42,307.2,2389.46,429,682,426,0,108435
overload,"32 streams, no admission control",32,20,200,stop,true,false,738.99,793.64,897.08,329.55,8.43,241.15,592.97,2255.82,421,544,281,0,122135
overload,"32 streams, no admission control",32,21,200,stop,true,false,302.04,417.87,508.1,21.22,7.69,226.13,257.07,2388.01,422,540,290,0,120428
overload,"32 streams, no admission control",32,22,200,stop,true,false,301.83,445.88,522.18,28.52,8.14,214.15,252.7,2582.33,421,553,328,0,106729
overload,"32 streams, no admission control",32,23,200,stop,true,false,428.23,649.71,750.24,24.14,8.36,331.82,369.61,2495.36,452,828,523,0,113538
overload,"32 streams, no admission control",32,24,200,stop,true,false,273.58,432.94,544.25,7.68,7.56,270.04,287.29,2725.51,464,736,362,0,137508
overload,"32 streams, no admission control",32,25,200,stop,true,false,316.09,468.91,568.88,24.99,9.86,251.01,288.29,2609.44,451,655,351,0,105022
overload,"32 streams, no admission control",32,26,200,stop,true,false,404.03,570.67,696.27,35.88,7.1,289.54,334.91,2358.88,462,683,373,0,99902
overload,"32 streams, no admission control",32,27,200,stop,true,false,294.91,519.72,614.71,22.1,8.19,316.49,350.75,2913.23,449,922,587,0,123837
overload,"32 streams, no admission control",32,28,200,stop,true,false,355.21,466.29,575.13,12.03,10.19,247.87,276.72,2598.12,431,644,298,0,98211
overload,"32 streams, no admission control",32,29,200,stop,true,false,415.24,551.9,652.67,40.76,7.52,236.25,288.91,2315.3,430,547,302,0,96500
overload,"32 streams, no admission control",32,30,200,stop,true,false,410.19,516.62,619.71,34.69,7.39,202.55,257.01,2636.4,434,534,230,0,101627
overload,"32 streams, no admission control",32,31,200,stop,true,false,571.51,714.6,784.87,18.97,11.08,203.79,247.6,2723.37,446,555,303,0,116973
overload,"32 streams, no admission control",32,32,200,stop,true,false,415.66,588.35,673.92,147.25,8.05,254.03,412.52,2157.2,432,548,345,0,100545
overload,"32 streams, no admission control",32,33,200,stop,true,false,619.51,796.89,906.42,185.41,11.71,289.77,496.84,2543.42,466,737,402,0,89161
overload,"32 streams, no admission control",32,34,200,stop,true,false,403.36,576.83,706.05,141.67,9.95,269.48,429.24,2382.35,448,642,357,0,99559
overload,"32 streams, no admission control",32,35,200,stop,true,false,260.64,475.64,572.2,7.92,7.87,305.23,325.61,2516.17,426,768,472,0,98481
overload,"32 streams, no admission control",32,36,200,stop,true,false,596.51,741.86,838.85,208.91,10.75,233.17,463.05,2513.2,458,586,302,0,97229
overload,"32 streams, no admission control",32,37,200,stop,true,false,308.89,443.14,535.2,8.26,9.07,249.95,278.6,2780.59,462,695,396,0,92708
overload,"32 streams, no admission control",32,38,200,stop,true,false,393.96,544.39,674.26,7.77,7.27,253.68,271.74,2621.38,444,665,373,0,95529
overload,"32 streams, no admission control",32,39,200,stop,true,false,357.28,551.92,596.99,117.79,8.17,229.87,367.32,2397.01,419,551,323,0,93838
overload,"32 streams, no admission control",32,40,200,stop,true,false,443.87,750.74,816.05,172.22,10.74,370.26,556.3,2411.84,425,893,667,0,94284
overload,"32 streams, no admission control",32,41,200,stop,true,false,376.82,581.42,696.66,8.16,7.6,292.4,313,2599.22,433,760,516,0,95992
overload,"32 streams, no admission control",32,42,200,stop,true,false,280.14,754.12,881.6,7.91,8.23,600.12,620.17,2331.19,433,1399,1025,0,92574
overload,"32 streams, no admission control",32,43,200,stop,true,false,310.76,557.05,653.57,8.1,9.19,347.4,367.43,2222.22,429,772,500,0,90869
overload,"32 streams, no admission control",32,44,200,stop,true,false,286.78,512.05,582.36,8.02,8.65,305.8,326.4,2318.51,421,709,482,0,86184
overload,"32 streams, no admission control",32,45,200,stop,true,false,316.84,591.04,681.1,8.18,10.53,359.51,390.08,2267.01,422,815,571,0,87886
overload,"32 streams, no admission control",32,46,200,stop,true,false,296.04,435.26,519.68,8.28,9.62,221.33,248.49,2290.66,421,507,283,0,85822
overload,"32 streams, no admission control",32,47,200,stop,true,false,274.42,395.59,485.55,7.9,9.19,215.32,241.95,2777.22,452,598,315,0,84110
overload,"32 streams, no admission control",32,48,200,stop,true,false,336.51,479.78,606.75,35.93,11.18,239.58,305.31,2441.74,464,585,299,0,80343
overload,"32 streams, no admission control",32,49,200,stop,true,false,257.65,413.06,531.64,8.03,8.38,266.1,289.37,2566.72,451,683,369,0,82403
overload,"32 streams, no admission control",32,50,200,stop,true,false,302.17,437.27,551.97,8.38,9.12,295.09,317.69,2582.25,462,762,404,0,80678
overload,"32 streams, no admission control",32,51,200,stop,true,false,292.52,422.99,531.97,37.93,10.84,232.51,290.69,2774.11,449,645,327,0,79374
overload,"32 streams, no admission control",32,52,200,stop,true,false,398.08,521.47,612.86,7.76,7.51,208.84,228.77,2523.42,431,527,333,0,78415
overload,"32 streams, no admission control",32,53,200,stop,true,false,297.57,456.15,552.49,7.77,8.45,246.94,274.51,2413.59,430,596,357,0,77424
overload,"32 streams, no admission control",32,54,200,stop,true,false,356.78,500.51,610.32,7.84,8.08,245.94,269.33,2703.95,434,665,335,0,75720
overload,"32 streams, no admission control",32,55,200,stop,true,false,376.86,498.88,585.46,7.8,8.3,189.89,209.53,2822.69,446,536,287,0,73987
overload,"32 streams, no admission control",32,56,200,stop,true,false,272.89,444.59,529.55,7.76,11,257.19,280.96,2367.94,432,609,362,0,71468
overload,"32 streams, no admission control",32,57,200,stop,true,false,349.17,493.06,620.05,7.74,9.09,264.58,286.85,2774.16,466,734,347,0,73160
overload,"32 streams, no admission control",32,58,200,stop,true,false,568.56,627.06,814.66,7.76,8.88,252.8,348.79,2571.15,448,650,315,0,69746
overload,"32 streams, no admission control",32,59,200,stop,true,false,262.76,602.6,616.7,7.9,8.66,254.36,277.33,2464.98,426,627,411,0,69623
overload,"32 streams, no admission control",32,60,200,stop,true,false,393.96,545.28,675.28,7.77,8.47,247.28,275.01,2479.01,458,613,330,0,68400
overload,"32 streams, no admission control",32,61,200,stop,true,false,276.48,455.12,546.12,8.13,8.97,271.9,290.61,2850.3,462,775,454,0,69417
overload,"32 streams, no admission control",32,62,200,stop,true,false,313.83,399.77,498.26,8.29,9.09,216.04,235.32,2499.57,444,540,239,0,68181
overload,"32 streams, no admission control",32,63,200,stop,true,false,489.58,624.24,671.18,17.14,8.45,194.35,279.49,2474.98,419,481,290,0,67841
overload,"32 streams, no admission control",32,64,200,stop,true,false,311.98,428.64,546.37,8.09,8.48,232.51,253.37,2262.29,425,526,242,0,67160
overload,"32 streams, no admission control",32,65,200,stop,true,false,256.93,470.47,543.86,7.92,7.55,281.39,299.17,2249.58,433,633,408,0,67108
overload,"32 streams, no admission control",32,66,200,stop,true,false,288.83,418.56,583.65,8.31,8.92,272.4,322.32,2723.92,433,742,373,0,66010
overload,"32 streams, no admission control",32,67,200,stop,true,false,264.34,455.52,537.58,13.89,8.8,274.51,298.94,2692.08,429,739,482,0,64969
overload,"32 streams, no admission control",32,68,200,stop,true,false,389.64,456.14,546.38,8.12,7.4,277.67,294.82,2398.52,421,666,392,0,63737
overload,"32 streams, no admission control",32,69,200,stop,true,false,276.35,440.93,545,7.83,9.8,191.43,212.04,2575.34,422,493,264,0,62763
overload,"32 streams, no admission control",32,70,200,stop,true,false,284.62,501.7,588.36,8.06,9.57,299.66,319.08,2582.93,421,774,516,0,61744
overload,"32 streams, no admission control",32,71,200,stop,true,false,344.84,528.24,618.17,8.29,8.91,274.08,294.88,2502.96,452,686,415,0,60032
overload,"32 streams, no admission control",32,72,200,stop,true,false,322.36,497.65,617.63,40.12,11.49,294.33,349.97,2684.03,464,790,415,0,57681
overload,"32 streams, no admission control",32,73,200,stop,true,false,283.97,425.24,524.15,7.9,11.7,245.38,266.89,2718.18,451,667,368,0,59004
overload,"32 streams, no admission control",32,74,200,stop,true,false,275.47,431.43,533.17,7.57,8.04,259.69,277.17,2560.77,462,665,375,0,56707
overload,"32 streams, no admission control",32,75,200,stop,true,false,385,525.15,643.09,7.8,8.84,256.23,282.27,2841.23,449,728,391,0,55071
overload,"32 streams, no admission control",32,76,200,stop,true,false,264.38,427.18,522.19,9.65,8.05,248.27,267.9,2589.9,431,643,330,0,56777
overload,"32 streams, no admission control",32,77,200,stop,true,false,362.2,521.9,604.82,15.38,8.59,238.88,267.33,2566.12,430,613,372,0,53358
overload,"32 streams, no admission control",32,78,200,stop,true,false,258.58,399.01,502.27,7.88,7.1,233.77,257.87,2639.39,434,617,294,0,51654
overload,"32 streams, no admission control",32,79,200,stop,true,false,378.2,563.37,659.45,9.16,9.6,203.99,226.52,2784.48,446,568,313,0,49921
overload,"32 streams, no admission control",32,80,200,stop,true,false,288.12,507.39,557.98,7.73,11.5,273.13,294.35,2409.08,432,658,488,0,48748
overload,"32 streams, no admission control",32,81,200,stop,true,false,265.07,447.86,604.17,7.67,9.28,285.82,350.95,2805.98,466,802,468,0,47548
overload,"32 streams, no admission control",32,82,200,stop,true,false,387.31,577.06,668.31,7.81,7.8,321.8,343.17,2548.2,448,820,553,0,36789
overload,"32 streams, no admission control",32,83,200,stop,true,false,334.43,472.34,539.1,8.42,8.92,199.31,219.18,2568.89,426,512,314,0,46570
overload,"32 streams, no admission control",32,84,200,stop,true,false,354.83,501.82,716.84,84.78,9.69,250.72,436.11,2213.65,458,555,266,0,44847
overload,"32 streams, no admission control",32,85,200,stop,true,false,253.92,498.98,609.34,7.69,7.64,285.23,303.28,2731.13,462,779,458,0,43137
overload,"32 streams, no admission control",32,86,200,stop,true,false,335.4,505.91,607.12,77.7,9.39,261.83,358.57,2459.59,444,644,368,0,41437
overload,"32 streams, no admission control",32,87,200,stop,true,false,306.3,420.62,496.96,8.08,8.75,223.72,242.22,2471.84,419,553,338,0,40219
overload,"32 streams, no admission control",32,88,200,stop,true,false,280.35,436.15,532.75,8.08,9.47,249.66,268.95,2138.91,425,534,299,0,38511
overload,"32 streams, no admission control",32,89,200,stop,true,false,248.74,429.37,531.92,8.02,7.98,277.57,296.75,2471.41,433,686,386,0,36482
overload,"32 streams, no admission control",32,90,200,stop,true,false,295.88,544.28,627.8,8.01,8.03,368.19,386.82,2172.8,433,800,433,0,36214
overload,"32 streams, no admission control",32,91,200,stop,true,false,389.19,803.28,824.01,7.78,7.05,244.49,469.39,2503.21,429,612,334,0,35659
overload,"32 streams, no admission control",32,92,200,stop,true,false,360.38,531.81,616.56,107.78,7.59,250.86,375.47,2375.86,421,596,358,0,33957
overload,"32 streams, no admission control",32,93,200,stop,true,false,242.08,429.69,530.2,7.76,8.98,224.8,247.25,2499.97,422,562,310,0,35128
overload,"32 streams, no admission control",32,94,200,stop,true,false,339.38,466.2,531.33,16.14,9.01,200.74,237.37,2660.14,421,534,308,0,34673
overload,"32 streams, no admission control",32,95,200,stop,true,false,353.02,557.93,639.79,7.79,7.9,281.93,301.66,2986.59,452,842,561,0,32961
overload,"32 streams, no admission control",32,96,200,stop,true,false,255.91,460.65,518.32,7.85,8,257.52,275.68,2551.29,464,657,381,0,32281
overload,"32 streams, no admission control",32,97,200,stop,true,false,291.25,426.64,563.35,7.95,8.93,273.03,303.22,2834.87,451,774,352,0,29640
overload,"32 streams, no admission control",32,98,200,stop,true,false,257.37,505.98,624.27,7.41,8.59,357.23,384.85,2712.55,462,969,619,0,31347
overload,"32 streams, no admission control",32,99,200,stop,true,false,265.4,442.08,527.25,8.17,8.18,259.85,278.14,2555.28,449,664,399,0,27934
overload,"32 streams, no admission control",32,100,200,stop,true,false,248.25,405.49,488.35,7.78,9.84,236.96,260.66,1979.2,431,469,259,0,26243
overload,"32 streams, no admission control",32,101,200,stop,true,false,275.88,466,553.22,7.81,8.19,280.94,299.33,2473.87,430,695,439,0,25802
overload,"32 streams, no admission control",32,102,200,stop,true,false,563.34,610.5,742.01,7.86,8.06,225.88,257.76,2550.05,434,576,227,0,24098
overload,"32 streams, no admission control",32,103,200,stop,true,false,362.88,494.85,563.49,8.11,8.92,199.08,221.45,2777.81,446,553,306,0,24369
overload,"32 streams, no admission control",32,104,200,stop,true,false,331.42,526.17,607.59,12.08,7.91,273.33,296.26,2220.78,432,607,401,0,22677
overload,"32 streams, no admission control",32,105,200,stop,true,false,296.36,528.09,656.06,8.08,9.03,372.27,393.27,2439.11,466,908,542,0,20969
overload,"32 streams, no admission control",32,106,200,stop,true,false,334.94,511.12,623.25,7.6,12.49,293.03,326.77,2375.18,448,696,374,0,19716
overload,"32 streams, no admission control",32,107,200,stop,true,false,335.73,526.26,628.7,38.95,7.95,294.87,345.88,2367.17,426,698,421,0,16739
overload,"32 streams, no admission control",32,108,200,stop,true,false,319.4,443.09,534.9,8.83,10.1,264.61,285.79,2380.88,458,630,334,0,18433
overload,"32 streams, no admission control",32,109,200,stop,true,false,471.71,643.97,765.03,7.75,8.49,289.67,309.81,2623.72,462,760,391,0,16987
overload,"32 streams, no admission control",32,110,200,stop,true,false,354.7,522.81,642.28,8,8.83,284.35,304.62,2387.93,444,679,357,0,16006
overload,"32 streams, no admission control",32,111,200,stop,true,false,268.65,446.24,519.74,7.75,10.58,249.17,271.19,2468.19,419,615,415,0,14769
overload,"32 streams, no admission control",32,112,200,stop,true,false,302.21,470.63,561.71,43.97,10.41,261.76,318.16,2338.01,425,612,378,0,11345
overload,"32 streams, no admission control",32,113,200,stop,true,false,415.58,586.46,675.73,19.1,9.38,260.55,292.92,2452.52,433,639,392,0,13053
overload,"32 streams, no admission control",32,114,200,stop,true,false,395.02,431.01,554.57,38.2,11.15,254.17,306.2,2600.57,433,661,310,0,10345
overload,"32 streams, no admission control",32,115,200,stop,true,false,449.51,665.13,761.17,117.47,12.32,306.85,440.58,2476.76,429,760,486,0,9363
overload,"32 streams, no admission control",32,116,200,stop,true,false,455.42,613.53,711.61,131.95,10.66,246.41,400.11,2739.3,421,675,389,0,7661
overload,"32 streams, no admission control",32,117,200,stop,true,false,286.81,443.77,527.2,37.93,10.75,233.17,289.47,2410.27,422,562,326,0,5954
overload,"32 streams, no admission control",32,118,200,stop,true,false,399.36,517.07,583.4,132.56,12.13,183.42,334.23,2698.72,421,495,276,0,4248
overload,"32 streams, no admission control",32,119,200,stop,true,false,253.29,403.09,489.17,7.86,7.88,232.19,251.27,2665.96,452,619,337,0,3013
overload,"32 streams, no admission control",32,120,200,stop,true,false,394.77,529.28,631.38,124.41,11.44,236.2,375.83,2586.81,464,611,309,0,1300
overload,"32 streams, no admission control",32,121,200,stop,true,false,269.48,404.31,491.87,8.13,8.8,225.6,246.37,2743.75,451,619,329,0,3487
overload,"32 streams, no admission control",32,122,200,stop,true,false,255.78,489.72,615.4,8.1,9.86,356.04,377.5,2510.95,462,894,520,0,2350
overload,"32 streams, no admission control",32,123,429,,false,false,,,216.52,,,,,,,,,,
overload,"32 streams, no admission control",32,124,200,stop,true,false,370.29,511.64,620.17,7.69,8.06,233,251.49,2613.73,431,609,353,0,1077
overload,"32 streams, no admission control",32,125,200,stop,true,false,324.47,428.41,519.7,27.24,10.49,221.02,266.63,2492.95,430,551,323,0,392
overload,"32 streams, no admission control",32,126,429,,false,false,,,179.13,,,,,,,,,,
overload,"32 streams, no admission control",32,127,429,,false,false,,,162.18,,,,,,,,,,
overload,"32 streams, no admission control",32,128,429,,false,false,,,171.37,,,,,,,,,,
overload,"32 streams, no admission control",32,129,429,,false,false,,,150.26,,,,,,,,,,
overload,"32 streams, no admission control",32,130,200,stop,true,false,381.75,576.79,703.71,7.83,7.82,278.39,297,2837.76,448,790,455,0,1527
overload,"32 streams, no admission control",32,131,200,stop,true,false,264.73,453.04,501.31,7.77,10.7,232.93,253.77,2618.76,426,610,445,0,403
overload,"32 streams, no admission control",32,132,429,,false,false,,,175.68,,,,,,,,,,
overload,"32 streams, no admission control",32,133,200,stop,true,false,290.54,475.36,590.56,8.34,7.11,292.6,315.8,2758.06,462,807,470,0,28
overload,"32 streams, no admission control",32,134,429,,false,false,,,158.48,,,,,,,,,,
overload,"32 streams, no admission control",32,135,429,,false,false,,,159.68,,,,,,,,,,
overload,"32 streams, no admission control",32,136,429,,false,false,,,153.41,,,,,,,,,,
overload,"32 streams, no admission control",32,137,429,,false,false,,,208.05,,,,,,,,,,
overload,"32 streams, no admission control",32,138,429,,false,false,,,175.85,,,,,,,,,,
overload,"32 streams, no admission control",32,139,200,stop,true,false,269.97,521.62,629.38,7.42,7.14,354.28,375.44,2427.48,429,860,557,0,157
overload,"32 streams, no admission control",32,140,429,,false,false,,,198.45,,,,,,,,,,
overload,"32 streams, no admission control",32,141,429,,false,false,,,166.12,,,,,,,,,,
overload,"32 streams, no admission control",32,142,429,,false,false,,,171.46,,,,,,,,,,
overload,"32 streams, no admission control",32,143,429,,false,false,,,158.1,,,,,,,,,,
overload,"32 streams, no admission control",32,144,429,,false,false,,,159.08,,,,,,,,,,
overload,"32 streams, no admission control",32,145,429,,false,false,,,194.35,,,,,,,,,,
overload,"32 streams, no admission control",32,146,200,stop,true,false,286.4,464.89,567.74,7.64,8.62,287.54,313.96,2775.23,462,798,502,0,582
overload,"32 streams, no admission control",32,147,429,,false,false,,,156.94,,,,,,,,,,
overload,"32 streams, no admission control",32,148,429,,false,false,,,155.58,,,,,,,,,,
overload,"32 streams, no admission control",32,149,429,,false,false,,,178.45,,,,,,,,,,
overload,"32 streams, no admission control",32,150,429,,false,false,,,167.45,,,,,,,,,,
overload,"32 streams, no admission control",32,151,429,,false,false,,,151.19,,,,,,,,,,
overload,"32 streams, no admission control",32,152,429,,false,false,,,312.79,,,,,,,,,,
overload,"32 streams, no admission control",32,153,429,,false,false,,,175.07,,,,,,,,,,
overload,"32 streams, no admission control",32,154,200,stop,true,false,245.59,502.06,610.53,7.93,7.74,365.13,382.84,2610.05,448,953,618,0,680
overload,"32 streams, no admission control",32,155,429,,false,false,,,171.47,,,,,,,,,,
overload,"32 streams, no admission control",32,156,200,stop,true,false,267.5,395.53,483.15,8.09,6.92,207.84,228.3,2771.36,458,576,288,0,5295
overload,"32 streams, no admission control",32,157,200,stop,true,false,251.23,448.94,548.81,7.71,8.56,294.1,312.62,2679.33,462,788,472,0,3585
overload,"32 streams, no admission control",32,158,200,stop,true,false,258.56,465.91,579.5,7.96,8.23,310.83,335.82,2380.74,444,740,463,0,1885
overload,"32 streams, no admission control",32,159,200,stop,true,false,313.9,445.32,535.95,7.77,6.78,218.87,237.33,2371.31,419,519,299,0,710
overload,"32 streams, no admission control",32,160,429,,false,false,,,162.47,,,,,,,,,,
overload,"32 streams, no admission control",32,161,429,,false,false,,,175.99,,,,,,,,,,
overload,"32 streams, no admission control",32,162,429,,false,false,,,208.49,,,,,,,,,,
overload,"32 streams, no admission control",32,163,429,,false,false,,,166.44,,,,,,,,,,
overload,"32 streams, no admission control",32,164,200,stop,true,false,362.9,451.26,536.45,7.75,7.2,229.93,253.32,2361.61,421,543,304,0,28
overload,"32 streams, no admission control",32,165,429,,false,false,,,210.8,,,,,,,,,,
overload,"32 streams, no admission control",32,166,429,,false,false,,,187.65,,,,,,,,,,
overload,"32 streams, no admission control",32,167,429,,false,false,,,149.09,,,,,,,,,,
overload,"32 streams, no admission control",32,168,429,,false,false,,,159.79,,,,,,,,,,
overload,"32 streams, no admission control",32,169,429,,false,false,,,161.12,,,,,,,,,,
overload,"32 streams, no admission control",32,170,429,,false,false,,,203.1,,,,,,,,,,
overload,"32 streams, no admission control",32,171,429,,false,false,,,192.36,,,,,,,,,,
overload,"32 streams, no admission control",32,172,429,,false,false,,,197.49,,,,,,,,,,
overload,"32 streams, no admission control",32,173,429,,false,false,,,180.08,,,,,,,,,,
overload,"32 streams, no admission control",32,174,429,,false,false,,,177.35,,,,,,,,,,
overload,"32 streams, no admission control",32,175,429,,false,false,,,168.24,,,,,,,,,,
overload,"32 streams, no admission control",32,176,429,,false,false,,,201.58,,,,,,,,,,
overload,"32 streams, no admission control",32,177,429,,false,false,,,211.56,,,,,,,,,,
overload,"32 streams, no admission control",32,178,429,,false,false,,,162.05,,,,,,,,,,
overload,"32 streams, no admission control",32,179,429,,false,false,,,158.91,,,,,,,,,,
overload,"32 streams, no admission control",32,180,429,,false,false,,,170.96,,,,,,,,,,
overload,"32 streams, no admission control",32,181,429,,false,false,,,163.58,,,,,,,,,,
overload,"32 streams, no admission control",32,182,429,,false,false,,,161.72,,,,,,,,,,
overload,"32 streams, no admission control",32,183,429,,false,false,,,164.76,,,,,,,,,,
overload,"32 streams, no admission control",32,184,200,stop,true,false,267.01,529.45,616.78,8.04,7.02,344.58,362.91,2298.45,425,792,533,0,547
overload,"32 streams, no admission control",32,185,429,,false,false,,,175.9,,,,,,,,,,
overload,"32 streams, no admission control",32,186,429,,false,false,,,198.81,,,,,,,,,,
overload,"32 streams, no admission control",32,187,429,,false,false,,,160.86,,,,,,,,,,
overload,"32 streams, no admission control",32,188,429,,false,false,,,162.69,,,,,,,,,,
overload,"32 streams, no admission control",32,189,429,,false,false,,,159.28,,,,,,,,,,
overload,"32 streams, no admission control",32,190,429,,false,false,,,172.09,,,,,,,,,,
overload,"32 streams, no admission control",32,191,429,,false,false,,,171.39,,,,,,,,,,
overload,"32 streams, no admission control",32,192,429,,false,false,,,166.14,,,,,,,,,,
overload,"32 streams, no admission control",32,193,429,,false,false,,,162.79,,,,,,,,,,
overload,"32 streams, no admission control",32,194,429,,false,false,,,160.51,,,,,,,,,,
overload,"32 streams, no admission control",32,195,429,,false,false,,,172.41,,,,,,,,,,
overload,"32 streams, no admission control",32,196,429,,false,false,,,162.69,,,,,,,,,,
overload,"32 streams, no admission control",32,197,429,,false,false,,,151.94,,,,,,,,,,
overload,"32 streams, no admission control",32,198,200,stop,true,false,345.56,514.95,612.81,7.64,7.23,256.28,281.79,2770.37,434,710,395,0,413
overload,"32 streams, no admission control",32,199,429,,false,false,,,163.36,,,,,,,,,,
overload,"32 streams, no admission control",32,200,429,,false,false,,,178.2,,,,,,,,,,
overload,"32 streams, no admission control",32,201,429,,false,false,,,203.62,,,,,,,,,,
overload,"32 streams, no admission control",32,202,429,,false,false,,,171.93,,,,,,,,,,
overload,"32 streams, no admission control",32,203,429,,false,false,,,171.87,,,,,,,,,,
overload,"32 streams, no admission control",32,204,429,,false,false,,,174.29,,,,,,,,,,
overload,"32 streams, no admission control",32,205,429,,false,false,,,174.78,,,,,,,,,,
overload,"32 streams, no admission control",32,206,429,,false,false,,,169.82,,,,,,,,,,
overload,"32 streams, no admission control",32,207,429,,false,false,,,214.46,,,,,,,,,,
overload,"32 streams, no admission control",32,208,429,,false,false,,,162.48,,,,,,,,,,
overload,"32 streams, no admission control",32,209,429,,false,false,,,154.52,,,,,,,,,,
overload,"32 streams, no admission control",32,210,429,,false,false,,,170.63,,,,,,,,,,
overload,"32 streams, no admission control",32,211,429,,false,false,,,203.88,,,,,,,,,,
overload,"32 streams, no admission control",32,212,429,,false,false,,,158.22,,,,,,,,,,
overload,"32 streams, no admission control",32,213,429,,false,false,,,166.49,,,,,,,,,,
overload,"32 streams, no admission control",32,214,429,,false,false,,,169.93,,,,,,,,,,
overload,"32 streams, no admission control",32,215,200,stop,true,false,380.63,551.79,665.18,7.92,7.88,272.53,292.25,2748.29,452,749,479,0,235
overload,"32 streams, no admission control",32,216,429,,false,false,,,167.94,,,,,,,,,,
overload,"32 streams, no admission control",32,217,429,,false,false,,,170.4,,,,,,,,,,
overload,"32 streams, no admission control",32,218,429,,false,false,,,161.37,,,,,,,,,,
overload,"32 streams, no admission control",32,219,429,,false,false,,,209.27,,,,,,,,,,
overload,"32 streams, no admission control",32,220,429,,false,false,,,170.47,,,,,,,,,,
overload,"32 streams, no admission control",32,221,429,,false,false,,,163.54,,,,,,,,,,
overload,"32 streams, no admission control",32,222,429,,false,false,,,177.14,,,,,,,,,,
overload,"32 streams, no admission control",32,223,429,,false,false,,,203.24,,,,,,,,,,
overload,"32 streams, no admission control",32,224,429,,false,false,,,204.27,,,,,,,,,,
overload,"32 streams, no admission control",32,225,429,,false,false,,,165.22,,,,,,,,,,
overload,"32 streams, no admission control",32,226,429,,false,false,,,176.35,,,,,,,,,,
overload,"32 streams, no admission control",32,227,429,,false,false,,,177.04,,,,,,,,,,
overload,"32 streams, no admission control",32,228,429,,false,false,,,191.8,,,,,,,,,,
overload,"32 streams, no admission control",32,229,429,,false,false,,,166.03,,,,,,,,,,
overload,"32 streams, no admission control",32,230,429,,false,false,,,264.19,,,,,,,,,,
overload,"32 streams, no admission control",32,231,429,,false,false,,,152.1,,,,,,,,,,
overload,"32 streams, no admission control",32,232,429,,false,false,,,178.42,,,,,,,,,,
overload,"32 streams, no admission control",32,233,429,,false,false,,,173.07,,,,,,,,,,
overload,"32 streams, no admission control",32,234,429,,false,false,,,169.99,,,,,,,,,,
overload,"32 streams, no admission control",32,235,429,,false,false,,,167.29,,,,,,,,,,
overload,"32 streams, no admission control",32,236,429,,false,false,,,164.95,,,,,,,,,,
overload,"32 streams, no admission control",32,237,429,,false,false,,,176.21,,,,,,,,,,
overload,"32 streams, no admission control",32,238,429,,false,false,,,154.4,,,,,,,,,,
overload,"32 streams, no admission control",32,239,429,,false,false,,,174.78,,,,,,,,,,
overload,"32 streams, no admission control",32,240,429,,false,false,,,171.33,,,,,,,,,,
overload,"32 streams, no admission control",32,241,429,,false,false,,,158.25,,,,,,,,,,
overload,"32 streams, no admission control",32,242,429,,false,false,,,167.25,,,,,,,,,,
overload,"32 streams, no admission control",32,243,429,,false,false,,,175.31,,,,,,,,,,
overload,"32 streams, no admission control",32,244,429,,false,false,,,157.84,,,,,,,,,,
overload,"32 streams, no admission control",32,245,429,,false,false,,,167.39,,,,,,,,,,
overload,"32 streams, no admission control",32,246,429,,false,false,,,158.38,,,,,,,,,,
overload,"32 streams, no admission control",32,247,429,,false,false,,,168.89,,,,,,,,,,
overload,"32 streams, no admission control",32,248,429,,false,false,,,174.33,,,,,,,,,,
overload,"32 streams, no admission control",32,249,429,,false,false,,,161.63,,,,,,,,,,
overload,"32 streams, no admission control",32,250,429,,false,false,,,160.62,,,,,,,,,,
overload,"32 streams, no admission control",32,251,429,,false,false,,,156.28,,,,,,,,,,
overload,"32 streams, no admission control",32,252,429,,false,false,,,158.97,,,,,,,,,,
overload,"32 streams, no admission control",32,253,429,,false,false,,,159.84,,,,,,,,,,
overload,"32 streams, no admission control",32,254,200,stop,true,false,377.52,502.84,601.13,7.8,7.33,259.21,277.77,2681.21,444,695,400,0,280
overload,"32 streams, no admission control",32,255,429,,false,false,,,159.61,,,,,,,,,,
```

### Quota requests (53 rows)

```csv

trial,role,i,at_utc,at_ms,ms,status,remaining_tokens_minute,retry_after_s,prompt_tokens,completion_tokens
"Limit 7,000, 20 requests at the same time, then 1 request",gate,0,2026-11-27T15:18:27.858Z,0,223,200,142975,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,0,2026-11-27T15:18:28.081Z,223,215,200,142955,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,2,2026-11-27T15:18:28.081Z,223,245,200,135950,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,10,2026-11-27T15:18:28.081Z,223,246,200,128945,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,1,2026-11-27T15:18:28.081Z,223,252,200,121940,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,9,2026-11-27T15:18:28.081Z,223,265,200,100925,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,5,2026-11-27T15:18:28.081Z,223,266,200,79910,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,3,2026-11-27T15:18:28.081Z,223,277,200,65900,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,17,2026-11-27T15:18:28.081Z,223,278,200,51870,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,16,2026-11-27T15:18:28.081Z,223,280,200,93920,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,14,2026-11-27T15:18:28.081Z,223,280,200,107930,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,8,2026-11-27T15:18:28.081Z,223,281,200,51890,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,12,2026-11-27T15:18:28.081Z,223,289,200,58895,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,6,2026-11-27T15:18:28.081Z,223,292,200,114935,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,4,2026-11-27T15:18:28.081Z,223,294,200,37860,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,18,2026-11-27T15:18:28.081Z,223,299,200,44865,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,15,2026-11-27T15:18:28.081Z,223,302,200,86915,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,13,2026-11-27T15:18:28.081Z,223,304,200,37840,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,11,2026-11-27T15:18:28.081Z,223,308,200,30835,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,19,2026-11-27T15:18:28.081Z,224,313,200,23830,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",burst,7,2026-11-27T15:18:28.081Z,223,322,200,72905,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",after,0,2026-11-27T15:18:28.403Z,545,217,200,142555,,18,2
"Limit 7,000, 20 requests at the same time, then 1 request",poll,0,2026-11-27T15:18:28.620Z,762,339,200,149519,,18,2
"Limit omitted, plain prompt",gate,0,2026-11-27T15:18:28.959Z,0,202,200,133611,,18,2
"Limit omitted, plain prompt",poll,0,2026-11-27T15:18:29.161Z,202,312,200,149959,,18,2
"Limit omitted, schema with bounded fields",gate,0,2026-11-27T15:18:29.473Z,0,365,200,133568,,187,16
"Limit omitted, schema with bounded fields",poll,0,2026-11-27T15:18:29.839Z,365,225,200,149736,,18,2
"Limit omitted, schema with string fields, 5 requests 2 seconds apart",gate,0,2026-11-27T15:18:30.064Z,0,378,200,133345,,163,26
"Limit omitted, schema with string fields, 5 requests 2 seconds apart",burst,1,2026-11-27T15:18:32.443Z,2379,373,200,133608,,163,25
"Limit omitted, schema with string fields, 5 requests 2 seconds apart",burst,2,2026-11-27T15:18:34.817Z,4753,384,200,133608,,163,30
"Limit omitted, schema with string fields, 5 requests 2 seconds apart",burst,3,2026-11-27T15:18:37.203Z,7139,344,200,133608,,163,26
"Limit omitted, schema with string fields, 5 requests 2 seconds apart",burst,4,2026-11-27T15:18:39.549Z,9485,363,200,133608,,163,26
"Limit omitted, schema with string fields, 5 requests 2 seconds apart",poll,0,2026-11-27T15:18:39.912Z,9848,215,200,149790,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",gate,0,2026-11-27T15:18:40.127Z,0,343,400,,,,
"Limit omitted, 3 requests with a schema that the API rejects",burst,1,2026-11-27T15:18:41.471Z,1344,305,400,,,,
"Limit omitted, 3 requests with a schema that the API rejects",burst,2,2026-11-27T15:18:42.777Z,2650,246,400,,,,
"Limit omitted, 3 requests with a schema that the API rejects",poll,0,2026-11-27T15:18:43.023Z,2896,213,200,110594,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,1,2026-11-27T15:18:45.238Z,5111,344,200,115574,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,2,2026-11-27T15:18:47.583Z,7456,216,200,120554,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,3,2026-11-27T15:18:49.799Z,9672,224,200,125534,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,4,2026-11-27T15:18:52.025Z,11898,215,200,133014,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,5,2026-11-27T15:18:54.244Z,14117,211,200,137994,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,6,2026-11-27T15:18:56.455Z,16329,213,200,142974,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,7,2026-11-27T15:18:58.669Z,18542,207,200,147954,,18,2
"Limit omitted, 3 requests with a schema that the API rejects",poll,8,2026-11-27T15:19:00.877Z,20750,255,200,149979,,18,2
"Limit 256, 3 requests with a schema that the API rejects",gate,0,2026-11-27T15:19:01.132Z,0,282,400,,,,
"Limit 256, 3 requests with a schema that the API rejects",burst,1,2026-11-27T15:19:02.415Z,1283,240,400,,,,
"Limit 256, 3 requests with a schema that the API rejects",burst,2,2026-11-27T15:19:03.656Z,2524,246,400,,,,
"Limit 256, 3 requests with a schema that the API rejects",poll,0,2026-11-27T15:19:03.902Z,2770,204,200,149451,,18,2
"Limit -1, plain prompt",gate,0,2026-11-27T15:19:04.107Z,0,225,200,133611,,18,2
"Limit -1, plain prompt",poll,0,2026-11-27T15:19:04.332Z,226,213,200,149959,,18,2
"Limit 40,961, plain prompt",gate,0,2026-11-27T15:19:04.546Z,0,218,200,133571,,18,2
"Limit 40,961, plain prompt",poll,0,2026-11-27T15:19:04.764Z,218,215,200,149919,,18,2

```

### Jev requests (566 rows)

```csv

shape,mode,streams,i,status,total_ms,input_tokens,output_tokens,model,answer
classify,sequential,1,0,200,181.02,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,1,200,200.7,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,2,200,158.02,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,3,200,174.59,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,4,200,155.57,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,5,200,154.73,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,6,200,188.28,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,7,200,159.47,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,8,200,202.43,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,9,200,175.97,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,10,200,179.05,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,11,200,175.7,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,12,200,165.8,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,13,200,184.53,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,14,200,178.32,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,15,200,175.85,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,16,200,170.93,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,17,200,172.87,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,18,200,200.69,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,19,200,170.3,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,20,200,158.04,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,21,200,197.85,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,22,200,171.62,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,23,200,213.9,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,24,200,178.29,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,25,200,194.19,405,49,jev-1.14.0,intent=lookup
classify,sequential,1,26,200,180.61,433,49,jev-1.14.0,intent=comparison
classify,sequential,1,27,200,182.32,408,49,jev-1.14.0,intent=lookup
classify,sequential,1,28,200,152.68,401,51,jev-1.14.0,intent=synthesis
classify,sequential,1,29,200,156.16,405,49,jev-1.14.0,intent=lookup
judge,sequential,1,0,200,201.84,429,20,jev-1.14.0,supported=0.77
judge,sequential,1,1,200,175.9,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,2,200,173.94,410,20,jev-1.14.0,supported=0.02
judge,sequential,1,3,200,198.93,395,20,jev-1.14.0,supported=0.02
judge,sequential,1,4,200,183.68,429,20,jev-1.14.0,supported=0.73
judge,sequential,1,5,200,153.42,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,6,200,203.26,410,20,jev-1.14.0,supported=0.02
judge,sequential,1,7,200,183.59,395,20,jev-1.14.0,supported=0.02
judge,sequential,1,8,200,184.57,429,20,jev-1.14.0,supported=0.77
judge,sequential,1,9,200,172.08,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,10,200,185.65,410,20,jev-1.14.0,supported=0.02
judge,sequential,1,11,200,170.78,395,20,jev-1.14.0,supported=0.03
judge,sequential,1,12,200,175.9,429,20,jev-1.14.0,supported=0.75
judge,sequential,1,13,200,172.85,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,14,200,176.67,410,20,jev-1.14.0,supported=0.02
judge,sequential,1,15,200,156.76,395,20,jev-1.14.0,supported=0.03
judge,sequential,1,16,200,158.2,429,20,jev-1.14.0,supported=0.76
judge,sequential,1,17,200,185.72,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,18,200,167.47,410,20,jev-1.14.0,supported=0.02
judge,sequential,1,19,200,169.61,395,20,jev-1.14.0,supported=0.03
judge,sequential,1,20,200,204.7,429,20,jev-1.14.0,supported=0.78
judge,sequential,1,21,200,174.56,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,22,200,177.67,410,20,jev-1.14.0,supported=0.02
judge,sequential,1,23,200,159.65,395,20,jev-1.14.0,supported=0.02
judge,sequential,1,24,200,171.86,429,20,jev-1.14.0,supported=0.74
judge,sequential,1,25,200,171.38,433,20,jev-1.14.0,supported=0.02
judge,sequential,1,26,200,167.94,410,20,jev-1.14.0,supported=0.01
judge,sequential,1,27,200,173.8,395,20,jev-1.14.0,supported=0.02
judge,sequential,1,28,200,172.35,429,20,jev-1.14.0,supported=0.79
judge,sequential,1,29,200,176.57,433,20,jev-1.14.0,supported=0.02
relation,sequential,1,0,200,169.1,464,43,jev-1.14.0,relation=supports
relation,sequential,1,1,200,178.75,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,2,200,159.98,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,3,200,205.7,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,4,200,166.12,464,43,jev-1.14.0,relation=supports
relation,sequential,1,5,200,175.37,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,6,200,174.97,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,7,200,175.25,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,8,200,177.29,464,43,jev-1.14.0,relation=supports
relation,sequential,1,9,200,161.22,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,10,200,186.89,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,11,200,155.77,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,12,200,180.52,464,43,jev-1.14.0,relation=supports
relation,sequential,1,13,200,175.94,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,14,200,171.28,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,15,200,190.86,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,16,200,172,464,43,jev-1.14.0,relation=supports
relation,sequential,1,17,200,177.03,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,18,200,171.42,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,19,200,188.8,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,20,200,169.24,464,43,jev-1.14.0,relation=supports
relation,sequential,1,21,200,176.96,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,22,200,178.87,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,23,200,180.63,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,24,200,176.03,464,43,jev-1.14.0,relation=supports
relation,sequential,1,25,200,154.37,468,45,jev-1.14.0,relation=contradicts
relation,sequential,1,26,200,197.48,445,45,jev-1.14.0,relation=contradicts
relation,sequential,1,27,200,172.08,430,45,jev-1.14.0,relation=contradicts
relation,sequential,1,28,200,154.87,464,43,jev-1.14.0,relation=supports
relation,sequential,1,29,200,180.22,468,45,jev-1.14.0,relation=contradicts
score,sequential,1,0,200,177.17,420,20,jev-1.14.0,gap_importance=3.00
score,sequential,1,1,200,188.52,416,20,jev-1.14.0,gap_importance=0.11
score,sequential,1,2,200,166.46,450,20,jev-1.14.0,gap_importance=0.32
score,sequential,1,3,200,186.7,420,20,jev-1.14.0,gap_importance=3.02
score,sequential,1,4,200,175.94,416,20,jev-1.14.0,gap_importance=0.11
score,sequential,1,5,200,187.45,450,20,jev-1.14.0,gap_importance=0.41
score,sequential,1,6,200,190.06,420,20,jev-1.14.0,gap_importance=3.02
score,sequential,1,7,200,202.75,416,20,jev-1.14.0,gap_importance=0.08
score,sequential,1,8,200,185.55,450,20,jev-1.14.0,gap_importance=0.41
score,sequential,1,9,200,157.91,420,20,jev-1.14.0,gap_importance=3.05
score,sequential,1,10,200,175.55,416,20,jev-1.14.0,gap_importance=0.11
score,sequential,1,11,200,183.47,450,20,jev-1.14.0,gap_importance=0.38
score,sequential,1,12,200,181.48,420,20,jev-1.14.0,gap_importance=2.98
score,sequential,1,13,200,168.44,416,20,jev-1.14.0,gap_importance=0.08
score,sequential,1,14,200,192.52,450,20,jev-1.14.0,gap_importance=0.35
score,sequential,1,15,200,217.21,420,20,jev-1.14.0,gap_importance=2.94
score,sequential,1,16,200,157.11,416,20,jev-1.14.0,gap_importance=0.08
score,sequential,1,17,200,180.91,450,20,jev-1.14.0,gap_importance=0.36
score,sequential,1,18,200,181.97,420,20,jev-1.14.0,gap_importance=2.97
score,sequential,1,19,200,198.84,416,20,jev-1.14.0,gap_importance=0.10
score,sequential,1,20,200,180.53,450,20,jev-1.14.0,gap_importance=0.41
score,sequential,1,21,200,172.71,420,20,jev-1.14.0,gap_importance=3.08
score,sequential,1,22,200,173.6,416,20,jev-1.14.0,gap_importance=0.08
score,sequential,1,23,200,201.73,450,20,jev-1.14.0,gap_importance=0.45
score,sequential,1,24,200,196.96,420,20,jev-1.14.0,gap_importance=3.04
score,sequential,1,25,200,158.44,416,20,jev-1.14.0,gap_importance=0.09
score,sequential,1,26,200,180.66,450,20,jev-1.14.0,gap_importance=0.37
score,sequential,1,27,200,161.18,420,20,jev-1.14.0,gap_importance=3.02
score,sequential,1,28,200,189.13,416,20,jev-1.14.0,gap_importance=0.10
score,sequential,1,29,200,177.7,450,20,jev-1.14.0,gap_importance=0.29
batch,sequential,1,0,200,164.05,707,84,jev-1.14.0,intent=synthesis supported=0.67 gap_importance=2.83
batch,sequential,1,1,200,174.66,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.26
batch,sequential,1,2,200,166.37,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.49
batch,sequential,1,3,200,199.65,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.86
batch,sequential,1,4,200,163.14,703,82,jev-1.14.0,intent=lookup supported=0.68 gap_importance=0.31
batch,sequential,1,5,200,205.49,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.47
batch,sequential,1,6,200,181.47,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.15
batch,sequential,1,7,200,173.04,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.52
batch,sequential,1,8,200,194.22,737,82,jev-1.14.0,intent=comparison supported=0.43 gap_importance=0.76
batch,sequential,1,9,200,205.08,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.69
batch,sequential,1,10,200,183.25,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.40
batch,sequential,1,11,200,172.48,703,82,jev-1.14.0,intent=comparison supported=0.04 gap_importance=0.39
batch,sequential,1,12,200,177.32,707,84,jev-1.14.0,intent=synthesis supported=0.70 gap_importance=2.66
batch,sequential,1,13,200,179.87,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.17
batch,sequential,1,14,200,300.34,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.51
batch,sequential,1,15,200,180.51,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.81
batch,sequential,1,16,200,194.79,703,82,jev-1.14.0,intent=lookup supported=0.70 gap_importance=0.32
batch,sequential,1,17,200,171.37,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.51
batch,sequential,1,18,200,198.4,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.16
batch,sequential,1,19,200,172.86,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.49
batch,sequential,1,20,200,214.1,737,82,jev-1.14.0,intent=comparison supported=0.38 gap_importance=0.65
batch,sequential,1,21,200,190.84,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.78
batch,sequential,1,22,200,157.19,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.39
batch,sequential,1,23,200,188.69,703,82,jev-1.14.0,intent=comparison supported=0.03 gap_importance=0.43
batch,sequential,1,24,200,176.98,707,84,jev-1.14.0,intent=synthesis supported=0.63 gap_importance=2.68
batch,sequential,1,25,200,182.23,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.22
batch,sequential,1,26,200,178.01,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.44
batch,sequential,1,27,200,183.84,673,84,jev-1.14.0,intent=synthesis supported=0.05 gap_importance=2.85
batch,sequential,1,28,200,178.49,703,82,jev-1.14.0,intent=lookup supported=0.80 gap_importance=0.32
batch,sequential,1,29,200,191.98,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.52
classify,concurrent,4,0,200,151.57,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,4,1,200,247.01,405,49,jev-1.14.0,intent=lookup
classify,concurrent,4,2,200,207.36,433,49,jev-1.14.0,intent=comparison
classify,concurrent,4,3,200,212.51,408,49,jev-1.14.0,intent=lookup
classify,concurrent,4,4,200,163.68,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,4,5,200,176.44,405,49,jev-1.14.0,intent=lookup
classify,concurrent,4,6,200,180.52,433,49,jev-1.14.0,intent=comparison
classify,concurrent,4,7,200,165.14,408,49,jev-1.14.0,intent=lookup
judge,concurrent,4,0,200,167.91,429,20,jev-1.14.0,supported=0.74
judge,concurrent,4,1,200,178.68,433,20,jev-1.14.0,supported=0.02
judge,concurrent,4,2,200,202.76,410,20,jev-1.14.0,supported=0.02
judge,concurrent,4,3,200,195.31,395,20,jev-1.14.0,supported=0.02
judge,concurrent,4,4,200,168.06,429,20,jev-1.14.0,supported=0.72
judge,concurrent,4,5,200,172.34,433,20,jev-1.14.0,supported=0.02
judge,concurrent,4,6,200,173.84,410,20,jev-1.14.0,supported=0.02
judge,concurrent,4,7,200,151.88,395,20,jev-1.14.0,supported=0.02
score,concurrent,4,0,200,155.54,420,20,jev-1.14.0,gap_importance=3.06
score,concurrent,4,1,200,168.7,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,4,2,200,178.43,450,20,jev-1.14.0,gap_importance=0.29
score,concurrent,4,3,200,175.14,420,20,jev-1.14.0,gap_importance=2.99
score,concurrent,4,4,200,180.76,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,4,5,200,161.07,450,20,jev-1.14.0,gap_importance=0.38
score,concurrent,4,6,200,165.54,420,20,jev-1.14.0,gap_importance=3.04
score,concurrent,4,7,200,151.86,416,20,jev-1.14.0,gap_importance=0.08
batch,concurrent,4,0,200,178.72,707,84,jev-1.14.0,intent=synthesis supported=0.68 gap_importance=2.72
batch,concurrent,4,1,200,162.41,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.38
batch,concurrent,4,2,200,188.63,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.45
batch,concurrent,4,3,200,204.14,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.77
batch,concurrent,4,4,200,177.12,703,82,jev-1.14.0,intent=lookup supported=0.72 gap_importance=0.30
batch,concurrent,4,5,200,180,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.53
batch,concurrent,4,6,200,172.25,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.10
batch,concurrent,4,7,200,164.81,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.60
classify,concurrent,16,0,200,172.71,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,1,200,180.16,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,2,200,163.89,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,3,200,168.11,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,4,200,219.99,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,5,200,225.09,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,6,200,309.96,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,7,200,235.01,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,8,200,186.61,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,9,200,241.86,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,10,200,227.43,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,11,200,226.96,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,12,200,215.21,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,13,200,215.34,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,14,200,200.06,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,15,200,225.3,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,16,200,172.61,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,17,200,166.55,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,18,200,173.88,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,19,200,171.05,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,20,200,180.67,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,21,200,185.22,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,22,200,176.46,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,23,200,175.74,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,24,200,167.51,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,25,200,173.08,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,26,200,175.72,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,27,200,160.11,408,49,jev-1.14.0,intent=lookup
classify,concurrent,16,28,200,176.72,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,16,29,200,161.64,405,49,jev-1.14.0,intent=lookup
classify,concurrent,16,30,200,206.17,433,49,jev-1.14.0,intent=comparison
classify,concurrent,16,31,200,172.74,408,49,jev-1.14.0,intent=lookup
judge,concurrent,16,0,200,169.25,429,20,jev-1.14.0,supported=0.75
judge,concurrent,16,1,200,175.9,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,2,200,162.22,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,3,200,172.17,395,20,jev-1.14.0,supported=0.02
judge,concurrent,16,4,200,182.4,429,20,jev-1.14.0,supported=0.73
judge,concurrent,16,5,200,182.48,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,6,200,168.45,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,7,200,186.45,395,20,jev-1.14.0,supported=0.02
judge,concurrent,16,8,200,182.49,429,20,jev-1.14.0,supported=0.76
judge,concurrent,16,9,200,169.3,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,10,200,190.36,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,11,200,179.93,395,20,jev-1.14.0,supported=0.02
judge,concurrent,16,12,200,204.3,429,20,jev-1.14.0,supported=0.74
judge,concurrent,16,13,200,172.23,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,14,200,186.2,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,15,200,186.41,395,20,jev-1.14.0,supported=0.03
judge,concurrent,16,16,200,157.43,429,20,jev-1.14.0,supported=0.78
judge,concurrent,16,17,200,187.52,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,18,200,180.1,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,19,200,213.87,395,20,jev-1.14.0,supported=0.02
judge,concurrent,16,20,200,169.49,429,20,jev-1.14.0,supported=0.75
judge,concurrent,16,21,200,163.96,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,22,200,158.6,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,23,200,190.78,395,20,jev-1.14.0,supported=0.03
judge,concurrent,16,24,200,280.93,429,20,jev-1.14.0,supported=0.76
judge,concurrent,16,25,200,175.97,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,26,200,176.28,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,27,200,178.11,395,20,jev-1.14.0,supported=0.03
judge,concurrent,16,28,200,173.31,429,20,jev-1.14.0,supported=0.80
judge,concurrent,16,29,200,172.76,433,20,jev-1.14.0,supported=0.02
judge,concurrent,16,30,200,206.49,410,20,jev-1.14.0,supported=0.02
judge,concurrent,16,31,200,168.49,395,20,jev-1.14.0,supported=0.03
score,concurrent,16,0,200,167.8,420,20,jev-1.14.0,gap_importance=3.01
score,concurrent,16,1,200,195.72,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,16,2,200,176.65,450,20,jev-1.14.0,gap_importance=0.34
score,concurrent,16,3,200,164.74,420,20,jev-1.14.0,gap_importance=3.05
score,concurrent,16,4,200,180.74,416,20,jev-1.14.0,gap_importance=0.09
score,concurrent,16,5,200,191.98,450,20,jev-1.14.0,gap_importance=0.31
score,concurrent,16,6,200,182.56,420,20,jev-1.14.0,gap_importance=3.01
score,concurrent,16,7,200,180.48,416,20,jev-1.14.0,gap_importance=0.13
score,concurrent,16,8,200,164.96,450,20,jev-1.14.0,gap_importance=0.31
score,concurrent,16,9,200,182.99,420,20,jev-1.14.0,gap_importance=3.04
score,concurrent,16,10,200,184.03,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,16,11,200,183.55,450,20,jev-1.14.0,gap_importance=0.39
score,concurrent,16,12,200,194.86,420,20,jev-1.14.0,gap_importance=3.05
score,concurrent,16,13,200,196.4,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,16,14,200,175.66,450,20,jev-1.14.0,gap_importance=0.43
score,concurrent,16,15,200,192.74,420,20,jev-1.14.0,gap_importance=3.09
score,concurrent,16,16,200,157.89,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,16,17,200,182.42,450,20,jev-1.14.0,gap_importance=0.29
score,concurrent,16,18,200,169.31,420,20,jev-1.14.0,gap_importance=3.00
score,concurrent,16,19,200,160.16,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,16,20,200,185.55,450,20,jev-1.14.0,gap_importance=0.37
score,concurrent,16,21,200,148.31,420,20,jev-1.14.0,gap_importance=3.09
score,concurrent,16,22,200,202.21,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,16,23,200,203.37,450,20,jev-1.14.0,gap_importance=0.39
score,concurrent,16,24,200,174.32,420,20,jev-1.14.0,gap_importance=3.02
score,concurrent,16,25,200,171.96,416,20,jev-1.14.0,gap_importance=0.07
score,concurrent,16,26,200,193.66,450,20,jev-1.14.0,gap_importance=0.31
score,concurrent,16,27,200,173.58,420,20,jev-1.14.0,gap_importance=3.04
score,concurrent,16,28,200,170.25,416,20,jev-1.14.0,gap_importance=0.09
score,concurrent,16,29,200,156.44,450,20,jev-1.14.0,gap_importance=0.39
score,concurrent,16,30,200,164.53,420,20,jev-1.14.0,gap_importance=2.99
score,concurrent,16,31,200,161.26,416,20,jev-1.14.0,gap_importance=0.08
batch,concurrent,16,0,200,164.04,707,84,jev-1.14.0,intent=synthesis supported=0.63 gap_importance=2.69
batch,concurrent,16,1,200,187.84,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.23
batch,concurrent,16,2,200,164.13,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.52
batch,concurrent,16,3,200,176.54,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.82
batch,concurrent,16,4,200,182.35,703,82,jev-1.14.0,intent=lookup supported=0.72 gap_importance=0.29
batch,concurrent,16,5,200,176.11,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.66
batch,concurrent,16,6,200,174.15,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.08
batch,concurrent,16,7,200,201.26,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.49
batch,concurrent,16,8,200,197.35,737,82,jev-1.14.0,intent=comparison supported=0.41 gap_importance=0.63
batch,concurrent,16,9,200,176.37,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.66
batch,concurrent,16,10,200,198.91,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.32
batch,concurrent,16,11,200,182.36,703,82,jev-1.14.0,intent=comparison supported=0.03 gap_importance=0.38
batch,concurrent,16,12,200,203,707,84,jev-1.14.0,intent=synthesis supported=0.65 gap_importance=2.68
batch,concurrent,16,13,200,182.03,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.29
batch,concurrent,16,14,200,182.36,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.51
batch,concurrent,16,15,200,194.1,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.75
batch,concurrent,16,16,200,168.27,703,82,jev-1.14.0,intent=lookup supported=0.79 gap_importance=0.34
batch,concurrent,16,17,200,196.84,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.54
batch,concurrent,16,18,200,170.65,688,84,jev-1.14.0,intent=synthesis supported=0.01 gap_importance=3.23
batch,concurrent,16,19,200,184.86,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.50
batch,concurrent,16,20,200,176.56,737,82,jev-1.14.0,intent=comparison supported=0.40 gap_importance=0.61
batch,concurrent,16,21,200,217.53,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.65
batch,concurrent,16,22,200,211.84,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.43
batch,concurrent,16,23,200,175.57,703,82,jev-1.14.0,intent=comparison supported=0.03 gap_importance=0.45
batch,concurrent,16,24,200,175.63,707,84,jev-1.14.0,intent=synthesis supported=0.70 gap_importance=2.67
batch,concurrent,16,25,200,165.45,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.31
batch,concurrent,16,26,200,161.8,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.51
batch,concurrent,16,27,200,173.8,673,84,jev-1.14.0,intent=synthesis supported=0.05 gap_importance=2.74
batch,concurrent,16,28,200,189.05,703,82,jev-1.14.0,intent=lookup supported=0.71 gap_importance=0.30
batch,concurrent,16,29,200,173.94,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.48
batch,concurrent,16,30,200,158.07,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.06
batch,concurrent,16,31,200,151.15,669,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.51
classify,concurrent,32,0,200,176.26,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,1,200,176.5,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,2,200,196.74,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,3,200,186.98,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,4,200,163.23,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,5,200,192.06,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,6,200,204.58,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,7,200,184.64,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,8,200,183.62,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,9,200,187.44,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,10,200,185.1,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,11,200,184.32,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,12,200,180.03,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,13,200,191.26,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,14,200,192.32,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,15,200,175.38,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,16,200,246.87,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,17,200,242.77,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,18,200,274.26,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,19,200,241.61,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,20,200,232.08,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,21,200,249.9,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,22,200,229.03,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,23,200,235.3,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,24,200,255.81,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,25,200,248,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,26,200,224.35,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,27,200,223.63,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,28,200,228.31,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,29,200,237.13,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,30,200,233.26,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,31,200,241.94,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,32,200,147.05,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,33,200,191.41,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,34,200,173.57,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,35,200,193.75,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,36,200,185.7,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,37,200,162.37,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,38,200,155.84,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,39,200,169.22,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,40,200,256.04,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,41,200,164.84,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,42,200,171.22,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,43,200,175.53,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,44,200,178.65,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,45,200,168.73,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,46,200,170.61,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,47,200,174.66,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,48,200,173.17,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,49,200,172.15,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,50,200,195.48,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,51,200,226.17,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,52,200,156.68,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,53,200,206.32,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,54,200,177.93,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,55,200,173,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,56,200,166.26,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,57,200,156.46,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,58,200,162.36,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,59,200,177.45,408,49,jev-1.14.0,intent=lookup
classify,concurrent,32,60,200,179.25,401,51,jev-1.14.0,intent=synthesis
classify,concurrent,32,61,200,176.77,405,49,jev-1.14.0,intent=lookup
classify,concurrent,32,62,200,180.97,433,49,jev-1.14.0,intent=comparison
classify,concurrent,32,63,200,175.19,408,49,jev-1.14.0,intent=lookup
judge,concurrent,32,0,200,182.4,429,20,jev-1.14.0,supported=0.77
judge,concurrent,32,1,200,175.59,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,2,200,176.07,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,3,200,172.06,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,4,200,160.01,429,20,jev-1.14.0,supported=0.75
judge,concurrent,32,5,200,175.06,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,6,200,194.66,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,7,200,204.05,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,8,200,194.16,429,20,jev-1.14.0,supported=0.78
judge,concurrent,32,9,200,182.98,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,10,200,176.44,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,11,200,174.29,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,12,200,174.72,429,20,jev-1.14.0,supported=0.77
judge,concurrent,32,13,200,181.74,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,14,200,191.85,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,15,200,184.52,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,16,200,183.84,429,20,jev-1.14.0,supported=0.74
judge,concurrent,32,17,200,165.34,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,18,200,179.83,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,19,200,184.81,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,20,200,183.52,429,20,jev-1.14.0,supported=0.72
judge,concurrent,32,21,200,188.5,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,22,200,177.47,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,23,200,192.98,395,20,jev-1.14.0,supported=0.03
judge,concurrent,32,24,200,169.34,429,20,jev-1.14.0,supported=0.74
judge,concurrent,32,25,200,165.77,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,26,200,221.89,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,27,200,195.63,395,20,jev-1.14.0,supported=0.03
judge,concurrent,32,28,200,185.21,429,20,jev-1.14.0,supported=0.74
judge,concurrent,32,29,200,450.99,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,30,200,162.44,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,31,200,179.33,395,20,jev-1.14.0,supported=0.03
judge,concurrent,32,32,200,176.11,429,20,jev-1.14.0,supported=0.74
judge,concurrent,32,33,200,177.07,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,34,200,188.03,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,35,200,178.4,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,36,200,196.02,429,20,jev-1.14.0,supported=0.70
judge,concurrent,32,37,200,183.89,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,38,200,201.96,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,39,200,185.97,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,40,200,201.65,429,20,jev-1.14.0,supported=0.74
judge,concurrent,32,41,200,202.66,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,42,200,178.03,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,43,200,170.63,395,20,jev-1.14.0,supported=0.03
judge,concurrent,32,44,200,171.53,429,20,jev-1.14.0,supported=0.72
judge,concurrent,32,45,200,184.25,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,46,200,183.87,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,47,200,158,395,20,jev-1.14.0,supported=0.03
judge,concurrent,32,48,200,175.54,429,20,jev-1.14.0,supported=0.72
judge,concurrent,32,49,200,258.29,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,50,200,158.74,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,51,200,171.75,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,52,200,177.32,429,20,jev-1.14.0,supported=0.80
judge,concurrent,32,53,200,185.19,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,54,200,174.48,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,55,200,175.11,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,56,200,185.4,429,20,jev-1.14.0,supported=0.75
judge,concurrent,32,57,200,179.75,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,58,200,183.58,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,59,200,157.04,395,20,jev-1.14.0,supported=0.02
judge,concurrent,32,60,200,159.25,429,20,jev-1.14.0,supported=0.72
judge,concurrent,32,61,200,169.4,433,20,jev-1.14.0,supported=0.02
judge,concurrent,32,62,200,191.87,410,20,jev-1.14.0,supported=0.02
judge,concurrent,32,63,200,172.71,395,20,jev-1.14.0,supported=0.02
score,concurrent,32,0,200,196.36,420,20,jev-1.14.0,gap_importance=3.00
score,concurrent,32,1,200,192.85,416,20,jev-1.14.0,gap_importance=0.08
score,concurrent,32,2,200,179.79,450,20,jev-1.14.0,gap_importance=0.34
score,concurrent,32,3,200,196.42,420,20,jev-1.14.0,gap_importance=3.02
score,concurrent,32,4,200,227.66,416,20,jev-1.14.0,gap_importance=0.13
score,concurrent,32,5,200,199.32,450,20,jev-1.14.0,gap_importance=0.35
score,concurrent,32,6,200,172.12,420,20,jev-1.14.0,gap_importance=2.98
score,concurrent,32,7,200,194.98,416,20,jev-1.14.0,gap_importance=0.14
score,concurrent,32,8,200,180.7,450,20,jev-1.14.0,gap_importance=0.43
score,concurrent,32,9,200,168.7,420,20,jev-1.14.0,gap_importance=3.01
score,concurrent,32,10,200,170.58,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,11,200,205.71,450,20,jev-1.14.0,gap_importance=0.24
score,concurrent,32,12,200,185.04,420,20,jev-1.14.0,gap_importance=3.04
score,concurrent,32,13,200,183.6,416,20,jev-1.14.0,gap_importance=0.08
score,concurrent,32,14,200,166.66,450,20,jev-1.14.0,gap_importance=0.37
score,concurrent,32,15,200,190.92,420,20,jev-1.14.0,gap_importance=3.00
score,concurrent,32,16,200,168.17,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,17,200,164.43,450,20,jev-1.14.0,gap_importance=0.37
score,concurrent,32,18,200,184.08,420,20,jev-1.14.0,gap_importance=2.94
score,concurrent,32,19,200,219.98,416,20,jev-1.14.0,gap_importance=0.09
score,concurrent,32,20,200,187.74,450,20,jev-1.14.0,gap_importance=0.42
score,concurrent,32,21,200,187.34,420,20,jev-1.14.0,gap_importance=3.05
score,concurrent,32,22,200,190.99,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,23,200,160.5,450,20,jev-1.14.0,gap_importance=0.38
score,concurrent,32,24,200,185.94,420,20,jev-1.14.0,gap_importance=3.03
score,concurrent,32,25,200,163.15,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,26,200,196.73,450,20,jev-1.14.0,gap_importance=0.34
score,concurrent,32,27,200,203.83,420,20,jev-1.14.0,gap_importance=3.00
score,concurrent,32,28,200,194.69,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,32,29,200,194.78,450,20,jev-1.14.0,gap_importance=0.32
score,concurrent,32,30,200,167.68,420,20,jev-1.14.0,gap_importance=3.08
score,concurrent,32,31,200,188.33,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,32,32,200,175.18,450,20,jev-1.14.0,gap_importance=0.33
score,concurrent,32,33,200,198.71,420,20,jev-1.14.0,gap_importance=3.09
score,concurrent,32,34,200,174.79,416,20,jev-1.14.0,gap_importance=0.12
score,concurrent,32,35,200,192.22,450,20,jev-1.14.0,gap_importance=0.38
score,concurrent,32,36,200,197.51,420,20,jev-1.14.0,gap_importance=3.00
score,concurrent,32,37,200,198.81,416,20,jev-1.14.0,gap_importance=0.12
score,concurrent,32,38,200,185.9,450,20,jev-1.14.0,gap_importance=0.34
score,concurrent,32,39,200,250.51,420,20,jev-1.14.0,gap_importance=3.04
score,concurrent,32,40,200,178.7,416,20,jev-1.14.0,gap_importance=0.12
score,concurrent,32,41,200,186.8,450,20,jev-1.14.0,gap_importance=0.32
score,concurrent,32,42,200,175.36,420,20,jev-1.14.0,gap_importance=3.02
score,concurrent,32,43,200,170.89,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,32,44,200,181.34,450,20,jev-1.14.0,gap_importance=0.36
score,concurrent,32,45,200,212.05,420,20,jev-1.14.0,gap_importance=3.14
score,concurrent,32,46,200,179.41,416,20,jev-1.14.0,gap_importance=0.09
score,concurrent,32,47,200,178.04,450,20,jev-1.14.0,gap_importance=0.40
score,concurrent,32,48,200,196.3,420,20,jev-1.14.0,gap_importance=3.01
score,concurrent,32,49,200,177.79,416,20,jev-1.14.0,gap_importance=0.11
score,concurrent,32,50,200,178.25,450,20,jev-1.14.0,gap_importance=0.40
score,concurrent,32,51,200,217.76,420,20,jev-1.14.0,gap_importance=3.07
score,concurrent,32,52,200,173.07,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,53,200,182.76,450,20,jev-1.14.0,gap_importance=0.39
score,concurrent,32,54,200,218.33,420,20,jev-1.14.0,gap_importance=3.06
score,concurrent,32,55,200,173.02,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,56,200,182.97,450,20,jev-1.14.0,gap_importance=0.50
score,concurrent,32,57,200,171.24,420,20,jev-1.14.0,gap_importance=3.02
score,concurrent,32,58,200,197.11,416,20,jev-1.14.0,gap_importance=0.10
score,concurrent,32,59,200,195.32,450,20,jev-1.14.0,gap_importance=0.34
score,concurrent,32,60,200,181.5,420,20,jev-1.14.0,gap_importance=2.99
score,concurrent,32,61,200,193.13,416,20,jev-1.14.0,gap_importance=0.13
score,concurrent,32,62,200,183.89,450,20,jev-1.14.0,gap_importance=0.48
score,concurrent,32,63,200,171.8,420,20,jev-1.14.0,gap_importance=3.03
batch,concurrent,32,0,200,178.03,707,84,jev-1.14.0,intent=synthesis supported=0.71 gap_importance=2.71
batch,concurrent,32,1,200,174.66,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.30
batch,concurrent,32,2,200,174.49,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.48
batch,concurrent,32,3,200,236.31,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.67
batch,concurrent,32,4,200,206.39,703,82,jev-1.14.0,intent=lookup supported=0.77 gap_importance=0.29
batch,concurrent,32,5,200,220.06,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.46
batch,concurrent,32,6,200,189.67,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.10
batch,concurrent,32,7,200,176.99,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.48
batch,concurrent,32,8,200,189.71,737,82,jev-1.14.0,intent=comparison supported=0.43 gap_importance=0.61
batch,concurrent,32,9,200,170.22,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.70
batch,concurrent,32,10,200,213.6,684,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.29
batch,concurrent,32,11,200,232.95,703,82,jev-1.14.0,intent=comparison supported=0.04 gap_importance=0.49
batch,concurrent,32,12,200,181.82,707,84,jev-1.14.0,intent=synthesis supported=0.71 gap_importance=2.78
batch,concurrent,32,13,200,195.45,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.26
batch,concurrent,32,14,200,189.64,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.52
batch,concurrent,32,15,200,179.34,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.80
batch,concurrent,32,16,200,184.73,703,82,jev-1.14.0,intent=lookup supported=0.79 gap_importance=0.31
batch,concurrent,32,17,200,200.29,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.54
batch,concurrent,32,18,200,204.58,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.18
batch,concurrent,32,19,200,194.17,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.53
batch,concurrent,32,20,200,199.34,737,82,jev-1.14.0,intent=comparison supported=0.43 gap_importance=0.72
batch,concurrent,32,21,200,197.49,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.81
batch,concurrent,32,22,200,224.14,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.36
batch,concurrent,32,23,200,221.47,703,82,jev-1.14.0,intent=comparison supported=0.04 gap_importance=0.47
batch,concurrent,32,24,200,184.48,707,84,jev-1.14.0,intent=synthesis supported=0.62 gap_importance=2.77
batch,concurrent,32,25,200,189.58,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.27
batch,concurrent,32,26,200,189.39,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.41
batch,concurrent,32,27,200,170.44,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.75
batch,concurrent,32,28,200,223.71,703,82,jev-1.14.0,intent=lookup supported=0.78 gap_importance=0.34
batch,concurrent,32,29,200,204.29,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.48
batch,concurrent,32,30,200,169.92,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.06
batch,concurrent,32,31,200,199.74,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.44
batch,concurrent,32,32,200,174.14,737,82,jev-1.14.0,intent=comparison supported=0.39 gap_importance=0.64
batch,concurrent,32,33,200,190.92,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.90
batch,concurrent,32,34,200,180.2,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.32
batch,concurrent,32,35,200,210.93,703,82,jev-1.14.0,intent=comparison supported=0.04 gap_importance=0.45
batch,concurrent,32,36,200,186.12,707,84,jev-1.14.0,intent=synthesis supported=0.70 gap_importance=2.72
batch,concurrent,32,37,200,190.99,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.33
batch,concurrent,32,38,200,181.74,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.49
batch,concurrent,32,39,200,195.45,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.81
batch,concurrent,32,40,200,174.32,703,82,jev-1.14.0,intent=lookup supported=0.66 gap_importance=0.33
batch,concurrent,32,41,200,196.37,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.49
batch,concurrent,32,42,200,181.61,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.09
batch,concurrent,32,43,200,186.65,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.54
batch,concurrent,32,44,200,183.67,737,82,jev-1.14.0,intent=comparison supported=0.43 gap_importance=0.60
batch,concurrent,32,45,200,174.71,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.74
batch,concurrent,32,46,200,204.47,684,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.35
batch,concurrent,32,47,200,185.67,703,82,jev-1.14.0,intent=comparison supported=0.03 gap_importance=0.47
batch,concurrent,32,48,200,162.24,707,84,jev-1.14.0,intent=synthesis supported=0.68 gap_importance=2.64
batch,concurrent,32,49,200,176.84,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.22
batch,concurrent,32,50,200,182.88,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.37
batch,concurrent,32,51,200,172.25,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.72
batch,concurrent,32,52,200,185.8,703,82,jev-1.14.0,intent=lookup supported=0.69 gap_importance=0.39
batch,concurrent,32,53,200,198.54,741,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.54
batch,concurrent,32,54,200,155.73,688,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=3.15
batch,concurrent,32,55,200,166.43,669,82,jev-1.14.0,intent=lookup supported=0.04 gap_importance=0.53
batch,concurrent,32,56,200,187.83,737,82,jev-1.14.0,intent=comparison supported=0.39 gap_importance=0.45
batch,concurrent,32,57,200,175.94,711,84,jev-1.14.0,intent=synthesis supported=0.02 gap_importance=2.69
batch,concurrent,32,58,200,166.75,684,82,jev-1.14.0,intent=lookup supported=0.03 gap_importance=0.38
batch,concurrent,32,59,200,176.02,703,82,jev-1.14.0,intent=comparison supported=0.03 gap_importance=0.46
batch,concurrent,32,60,200,165.73,707,84,jev-1.14.0,intent=synthesis supported=0.71 gap_importance=2.58
batch,concurrent,32,61,200,170,707,82,jev-1.14.0,intent=lookup supported=0.02 gap_importance=0.24
batch,concurrent,32,62,200,162.24,718,82,jev-1.14.0,intent=comparison supported=0.02 gap_importance=0.51
batch,concurrent,32,63,200,160.74,673,84,jev-1.14.0,intent=synthesis supported=0.04 gap_importance=2.92

```

<!-- generated:end -->
